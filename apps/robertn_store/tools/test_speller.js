'use strict';
/**
 * Offline check of src/speller.js against a fake use case factory that
 * behaves as the HMI's speller did on a test unit: notify parameters as a
 * Map-like object (not a Map of this realm), 101 states, 102 with every
 * keystroke, 105 on OK. Node 8+.
 *
 *   node tools/test_speller.js
 */
const assert = require('assert');
const { spell } = require('../src/speller.js');

function params(entries) {
    const m = new Map(entries);
    return { has: (k) => m.has(k), get: (k) => m.get(k) };
}

/* A fake factory; `script(emit)` runs after start and drives notify. */
function fakeApp(script, opts) {
    const o = opts || {};
    const log = { created: [], started: null, unsubscribed: [], aborted: [] };
    const proxy = {
        init: () => Promise.resolve(),
        waitUntilAvailable: () => Promise.resolve(),
        notify: {
            subscribe: (cb) => {
                log.cb = cb;
                return Promise.resolve(7);
            },
            unsubscribe: (id) => {
                log.unsubscribed.push(id);
                return Promise.resolve();
            }
        },
        interactionState: { getValue: () => Promise.resolve(o.state || 'READY') },
        abort: (args) => {
            log.aborted.push(args.token);
            return o.abortHangs ? new Promise(() => {}) : Promise.resolve({ UseCaseError: 'STATUS_OK' });
        },
        start: (args) => {
            log.started = args;
            setTimeout(() => script((state, entries) => log.cb({ interactionState: state, interactionParameters: params(entries) })), 1);
            return Promise.resolve({ UseCaseError: 'STATUS_OK' });
        }
    };
    const app = {
        getUseCaseFactory: () => (o.noFactory ? new Promise(() => {}) : Promise.resolve({
            create: (id) => {
                log.created.push(id);
                return Promise.resolve({ proxy, token: 'tok-1' });
            }
        }))
    };
    return { app, log };
}

const cases = [];

// OK after typing: the text of the last 102, resolved on 105
cases.push((() => {
    const f = fakeApp((emit) => {
        emit('AWAITING_RESPONSE', [[101, 'Started']]);
        emit('AWAITING_RESPONSE', [[102, 'o'], [104, '1']]);
        emit('AWAITING_RESPONSE', [[102, 'owner/repo '], [104, '11']]);
        emit('COMPLETED', [[105, true]]);
    });
    return spell(f.app, 'Add source').then((text) => {
        assert.strictEqual(text, 'owner/repo ');
        assert.deepStrictEqual(f.log.created, ['02076b22-d19b-4aef-9e8c-0d7305d8b88c']);
        assert.strictEqual(f.log.started.token, 'tok-1');
        assert.strictEqual(f.log.started.startParameters.get(4), 'Add source');
        assert.deepStrictEqual(f.log.unsubscribed, [7]);
        assert.deepStrictEqual(f.log.aborted, []);
    });
})());

// 105 with 102 in the same notify
cases.push((() => {
    const f = fakeApp((emit) => emit('AWAITING_RESPONSE', [[102, 'main'], [105, true]]));
    return spell(f.app, 'Branch').then((text) => assert.strictEqual(text, 'main'));
})());

// opened with a text: OK at once gives it back; emptied, OK gives ''
[[[], 'owner/repo'], [[[102, '']], '']].forEach(([typed, want]) => cases.push((() => {
    const f = fakeApp((emit) => { typed.forEach((e) => emit('AWAITING_RESPONSE', [e])); emit('COMPLETED', [[105, true]]); });
    return spell(f.app, 'Address', 'ID7', 'owner/repo').then((text) => {
        assert.strictEqual(text, want);
        assert.strictEqual(f.log.started.startParameters.get(0), 'owner/repo');
    });
})()));

// OK with nothing typed
cases.push((() => {
    const f = fakeApp((emit) => emit('COMPLETED', [[105, true]]));
    return spell(f.app, 'Add source').then((text) => assert.strictEqual(text, ''));
})());

// left without OK: ABORTED (Back) and FAILED resolve null, typing or not
['ABORTED', 'FAILED', 'COMPLETED'].forEach((final) => cases.push((() => {
    const f = fakeApp((emit) => {
        emit('AWAITING_RESPONSE', [[102, 'half']]);
        emit(final, [[101, 'Hidden']]);
    });
    return spell(f.app, 'Add source').then((text) => {
        assert.strictEqual(text, null, final);
        assert.deepStrictEqual(f.log.unsubscribed, [7]);
    });
})()));

// iDrive 8: Hmi8's free text speller, the same parameters; it stays open after OK, so it is ended
cases.push((() => {
    const f = fakeApp((emit) => emit('AWAITING_RESPONSE', [[102, 'o/r'], [105, true]]));
    return spell(f.app, 'Add source', 'ID8').then((text) => {
        assert.strictEqual(text, 'o/r');
        assert.deepStrictEqual(f.log.created, ['b67efc08-54bd-48e4-8e4b-4af3dc46b636']);
        assert.strictEqual(f.log.started.startParameters.get(4), 'Add source');
        assert.deepStrictEqual(f.log.aborted, ['tok-1']);
        assert.deepStrictEqual(f.log.unsubscribed, [7]);
    });
})());

// iDrive 8, BACK: nothing to end
cases.push((() => {
    const f = fakeApp((emit) => emit('ABORTED', [[101, 'Hidden']]));
    return spell(f.app, 'Add source', 'ID8').then((text) => {
        assert.strictEqual(text, null);
        assert.deepStrictEqual(f.log.aborted, []);
    });
})());

// a speller that is not READY is not started
cases.push((() => {
    const f = fakeApp(() => assert.fail('started'), { state: 'BUSY' });
    return spell(f.app, 'Add source').then(() => assert.fail('resolved'), (err) => {
        assert(/BUSY/.test(err.message));
        assert.strictEqual(f.log.started, null);
        assert.deepStrictEqual(f.log.unsubscribed, [7]);
    });
})());

/* Cases on a fake clock, each run alone after the others, the clock its
 * own from its start until its end: ms at least long gives fn at 5 ms. */
const realSetTimeout = setTimeout;
const clocked = (long, run) => () => {
    global.setTimeout = (fn, ms) => realSetTimeout(fn, ms >= long ? 5 : ms);
    return Promise.resolve().then(run).then((v) => { global.setTimeout = realSetTimeout; return v; },
        (err) => { global.setTimeout = realSetTimeout; throw err; });
};
const alone = [];

// iDrive 8: an end that does not answer is waited for a bounded time
alone.push(clocked(3000, () => {
    const f = fakeApp((emit) => emit('AWAITING_RESPONSE', [[102, 'o/r'], [105, true]]), { abortHangs: true });
    return spell(f.app, 'Add source', 'ID8').then((text) => {
        assert.strictEqual(text, 'o/r');
        assert.deepStrictEqual(f.log.aborted, ['tok-1']);
        assert.deepStrictEqual(f.log.unsubscribed, [7]);
    });
}));

// no factory: rejects after the timeout
alone.push(clocked(10000, () => {
    const f = fakeApp(() => {}, { noFactory: true });
    return spell(f.app, 'Add source').then(() => assert.fail('resolved'), (err) => assert(/timed out/.test(err.message)));
}));

// An unresolved promise alone cannot keep Node alive if a timeout is missing.
process.exitCode = 1;
Promise.all(cases).then(() => alone.reduce((p, c) => p.then(c), Promise.resolve()))
    .then(() => {
        console.log(`speller: ${cases.length + alone.length} cases pass`);
        process.exitCode = 0;
    }, (err) => {
        console.error(err);
        process.exit(1);
    });
