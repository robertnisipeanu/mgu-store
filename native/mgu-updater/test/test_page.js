'use strict';
/**
 * The phone page's script (js/web.js PAGE_SCRIPT) against a fake DOM and
 * API: Add source asks about a repository on leaving the box or on the
 * first Add, never per keystroke; Add waits for the answer and adds the
 * repository on the one thing it has, or lists what it has to pick from (a
 * tap adds it on that), and adds nothing it could not ask about; a /tree/
 * address and a catalog URL are added at once. The rows' buttons send
 * their requests. Node 8+.
 *
 *   node test/test_page.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'web.js'), 'utf8');
const m = /const PAGE_SCRIPT = `([\s\S]*?)`;\n/.exec(src);
const js = eval('`' + m[1] + '`');

class Node {
    constructor(tag) {
        this.tagName = tag;
        this.children = [];
        this.value = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.className = '';
        this.attrs = {};
        this.options = [];
        this._text = '';
    }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get firstChild() { return this.children[0] || null; }
    appendChild(c) { this.children.push(c); return c; }
    removeChild(c) { this.children = this.children.filter((x) => x !== c); }
    setAttribute(k, v) { this.attrs[k] = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    focus() {}
    select() {}
    click() { if (this.onclick && !this.disabled) { this.onclick(); } }
}
const els = {};
const byId = (id) => els[id] || (els[id] = new Node('div'));
global.document = { getElementById: byId, createElement: (t) => new Node(t), body: new Node('body'), execCommand: () => true };
global.location = { hash: '#t=abc', pathname: '/', reload() {} };
global.history = { replaceState() {} };
global.sessionStorage = { setItem() {}, getItem: (k) => (k === 'mgu-web-token' ? 'abc' : null), removeItem() {} };
global.window = { addEventListener() {} };
global.setInterval = () => 0;
byId('dlg').hidden = true;

const sent = [];
const pending = [];
let state = { updater: { version: 'x' }, online: true, catalog: {}, sources: [], tokens: [], components: [] };
global.fetch = (p, o) => {
    const body = o && o.body ? JSON.parse(o.body) : null;
    if (body) { sent.push(body); }
    const reply = body && body.op === 'source-probe' ? new Promise((r, j) => pending.push({ r, j })) :
        Promise.resolve(body ? { ok: true } : state);
    return reply.then((j) => ({ status: 200, ok: true, json: () => Promise.resolve(j) }),
        (e) => ({ status: 502, ok: false, json: () => Promise.resolve({ error: e.message }) }));
};
new Function(js)();
const tick = () => new Promise((r) => setTimeout(r, 5));
const submit = () => els.addForm.onsubmit({ preventDefault() {} });
const type = (v) => { els.addValue.value = v; els.addValue.oninput(); };
const adds = () => sent.filter((b) => b.op === 'source-add');
const picks = () => els.pickList.children.map((b) => b.textContent);
const tap = (box, label) => box.children.find((b) => b.textContent === label).click();

(async () => {
    await tick();
    // pasted and Add tapped at once: asks first, adds nothing yet
    type('O/R');
    submit();
    await tick();
    assert.deepStrictEqual(sent.map((b) => b.op), ['source-probe'], 'first Add asks');
    assert.strictEqual(els.addSubmit.disabled, true, 'Add waits');
    submit();
    await tick();
    assert.strictEqual(sent.length, 1, 'nothing added while checking');
    // more than one thing to add it on: listed, a tap adds it on that, as GitHub spells it
    pending.shift().r({ repo: 'O/R', name: 'o/r', status: 'ok', releases: false, tags: true, defaultBranch: 'main', branches: ['main', 'dev'] });
    await tick();
    assert.strictEqual(els.addSubmit.disabled, false);
    assert.strictEqual(els.pick.hidden, false);
    assert.deepStrictEqual(picks(), ['Tags', 'main (default branch)', 'dev']);
    assert.strictEqual(adds().length, 0, 'nothing added until picked');
    tap(els.pickList, 'dev');
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'o/r', channel: 'branch:dev' }]);
    assert.strictEqual(els.addValue.value, '', 'cleared once added');
    assert.strictEqual(els.pick.hidden, true);

    // typing: no probe per keystroke; leaving the box asks once
    sent.length = 0;
    for (const v of ['a', 'a/', 'a/b', 'a/bc']) { type(v); }
    await tick();
    assert.strictEqual(sent.length, 0, 'no probe while typing');
    els.addValue.onchange();
    els.addValue.onchange();
    await tick();
    assert.deepStrictEqual(sent, [{ op: 'source-probe', repo: 'a/bc' }], 'once on leaving the box');
    // nothing listed: Add adds it as typed, and the updater picks
    pending.shift().r({ repo: 'a/bc', status: 'ok', releases: false, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.strictEqual(els.addNote.hidden, true);
    assert.strictEqual(adds().length, 0, 'leaving the box adds nothing');
    submit();
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'a/bc' }]);

    // one thing to add it on, Add tapped while asking: added on it once answered
    sent.length = 0;
    type('github.com/k/one');
    submit();
    await tick();
    pending.shift().r({ repo: 'k/one', name: 'K/one', status: 'ok', releases: true, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'K/one', channel: 'releases' }]);

    // not reachable: why, Sign in and Add token offered, nothing added; a new account asks again
    sent.length = 0;
    type('p/private');
    submit();
    await tick();
    pending.shift().r({ repo: 'p/private', status: 'auth-needed' });
    await tick();
    assert.strictEqual(els.addNote.textContent, 'Not found or private');
    assert.strictEqual(els.pickAuth.hidden, false);
    submit();
    await tick();
    assert.strictEqual(adds().length, 0, 'not added while no account reaches it');
    state = Object.assign({}, state, { tokens: [{ id: 't1', label: 'me', usedBy: [] }] });
    await new Promise((r) => { global.setTimeout(r, 5); });
    els.check.onclick(); // a request: the state is read again
    await tick();
    await tick();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'source-probe').map((b) => b.repo), ['p/private', 'p/private'], 'asked again');
    pending.shift().r({ repo: 'p/private', status: 'ok', releases: false, tags: false, defaultBranch: 'main', branches: ['main'] });
    await tick();
    assert.strictEqual(adds().length, 0, 'asked again: added only on Add');
    submit();
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'p/private', channel: 'branch:main' }]);

    // the updater not answering: why, and nothing added
    sent.length = 0;
    type('s/slow');
    submit();
    await tick();
    pending.shift().j(new Error('the updater did not answer'));
    await tick();
    assert.strictEqual(els.addNote.textContent, 'the updater did not answer');
    assert.strictEqual(els.addSubmit.disabled, false);
    assert.strictEqual(adds().length, 0);
    // Add asks again, and adds once answered
    submit();
    await tick();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'source-probe').map((b) => b.repo), ['s/slow', 's/slow'], 'asked again');
    pending.shift().r({ repo: 's/slow', status: 'ok', releases: true, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 's/slow', channel: 'releases' }]);

    // a /tree/ address adds that branch on the first Add, no probe
    sent.length = 0;
    type('https://github.com/x/y/tree/dev');
    submit();
    await tick();
    assert.deepStrictEqual(sent, [{ op: 'source-add', type: 'github', repo: 'x/y', channel: 'branch:dev' }]);
    // a catalog URL, and host/path without https://, are added at once
    for (const [v, url] of [['https://example.org/catalog.json', 'https://example.org/catalog.json'], ['example.org/k7q2m9', 'https://example.org/k7q2m9']]) {
        sent.length = 0;
        type(v);
        els.addValue.onchange();
        submit();
        await tick();
        assert.deepStrictEqual(sent, [{ op: 'source-add', type: 'https', url }], v);
    }
    // anything else: why, nothing sent
    sent.length = 0;
    type('not a source');
    submit();
    await tick();
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(els.addNote.textContent, 'Not owner/repo or https://host/path');

    // apps: Update, and Remove through its confirm step with the tools only it uses
    sent.length = 0;
    state = Object.assign({}, state, { components: [
        { id: 'doom', kind: 'app', title: 'DOOM', installed: '1.0.0', version: '1.0.1', status: 'update', uninstallable: true, requiredAlone: ['r'] },
        { id: 'r', kind: 'tool', title: 'Renderer', installed: '0.1.0', version: '0.1.0', status: 'installed', uninstallable: true }] });
    els.check.onclick();
    await tick();
    await tick();
    const doom = els.apps.children[0];
    const acts = doom.children[1];
    assert.deepStrictEqual(acts.children.map((b) => b.textContent), ['Update', 'Remove']);
    tap(acts, 'Update');
    tap(acts, 'Remove');
    assert.strictEqual(els.dlg.hidden, false);
    assert.strictEqual(els.dlgTitle.textContent, 'Remove DOOM 1.0.0?');
    assert.strictEqual(els.dlgText.textContent, 'Tools only it uses: Renderer 0.1.0');
    tap(els.dlgBtns, 'Remove all');
    await tick();
    assert.strictEqual(els.dlg.hidden, true, 'closed once sent');
    assert.deepStrictEqual(sent.filter((b) => b.op !== 'check'), [{ op: 'install', id: 'doom' }, { op: 'uninstall', id: 'doom', tools: ['r'] }]);
    // a switch shows what was asked until the state says so
    sent.length = 0;
    state = Object.assign({}, state, { stats: { on: true } });
    els.check.onclick();
    await tick();
    await tick();
    assert.strictEqual(els.stats.checked, true);
    els.stats.checked = false;
    els.stats.onchange();
    await tick();
    await tick();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'stats'), [{ op: 'stats', on: false }]);
    assert.strictEqual(els.stats.checked, false, 'not back to the state from before');
    state = Object.assign({}, state, { stats: { on: false } });
    els.check.onclick();
    await tick();
    await tick();
    assert.strictEqual(els.stats.checked, false);
    console.log('page: all pass');
})().catch((e) => { console.error(e); process.exit(1); });
