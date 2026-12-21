'use strict';
/**
 * Offline check of src/store.js's flows against stand-ins: the oap-sdk
 * (OnlineApp, logging), the RHMI (components from the generated
 * uiDescription.json), the updater client (records what is sent), the HMI
 * speller (a fake use case factory answering with scripted text, Back or
 * OK) and mgu-render's client (records placement, frames, claims). The
 * widget screens first, then the drawn ones: the renderer coming and
 * going, proxies and focus, presses, touch, BACK, the confirm steps, the
 * drawn keyboard (iDrive 8's text entry, typed by touch), Wi-Fi (its page,
 * a network's password, exactly as typed and never logged, Forget, the
 * preferred connection). The
 * app runs from a copy of src/ in a temp folder, whose data/ holds
 * updater-secret and web-url. STORE_HMI=ID8 runs it on iDrive 8's
 * description. Node 8+.
 *
 *   node tools/gen_rhmi.js && node tools/test_store.js && STORE_HMI=ID8 node tools/test_store.js
 */
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const { ID7, ID8 } = require('./gen_rhmi.js');
const HMI = process.env.STORE_HMI === 'ID8' ? 'ID8' : 'ID7';

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
const ROOT = path.join(repo, 'store');
fs.mkdirSync(ROOT);
const SRC = path.join(ROOT, 'app', 'src');
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(path.join(ROOT, 'app'));
fs.mkdirSync(SRC);
fs.mkdirSync(DATA);
fs.readdirSync(path.join(__dirname, '..', 'src')).forEach((n) =>
    fs.copyFileSync(path.join(__dirname, '..', 'src', n), path.join(SRC, n)));
fs.copyFileSync(path.join(__dirname, '..', 'lib', 'mgu_render_client.js'), path.join(SRC, 'mgu_render_client.js'));
const TREE_SRC = path.join(__dirname, '..', require('../mgu-app.json').tree);
const LOCALE_SRC = path.join(TREE_SRC, 'locales');
const LOCALE_DST = path.join(ROOT, 'app', 'locales');
fs.mkdirSync(LOCALE_DST);
fs.readdirSync(LOCALE_SRC).forEach((n) => fs.copyFileSync(path.join(LOCALE_SRC, n), path.join(LOCALE_DST, n)));
const FONT_SRC = path.join(TREE_SRC, 'fonts');
const FONT_DST = path.join(ROOT, 'app', 'fonts');
fs.mkdirSync(FONT_DST);
fs.readdirSync(FONT_SRC).forEach((n) => fs.copyFileSync(path.join(FONT_SRC, n), path.join(FONT_DST, n)));

const languageModule = path.join(SRC, 'i18n.js');
const standalone = require(languageModule);
standalone.setHmiLanguage('DEUTSCH');
standalone.useDrawn(true);
assert.strictEqual(standalone.language(), 'en', 'standalone Store can draw English without the font tool');
standalone.useDrawn(false);
assert.strictEqual(standalone.language(), 'de', 'native widgets still use the car language');
delete require.cache[languageModule];
fs.symlinkSync(path.resolve(__dirname, '../../../native'), path.join(repo, 'native'));
const withFonts = require(languageModule);
withFonts.setHmiLanguage('TUERKISCH');
withFonts.useDrawn(true);
assert.strictEqual(withFonts.language(), 'tr', 'the drawn Store loads Turkish with the font tool');
withFonts.setHmiLanguage(null);
withFonts.useDrawn(false);
const writes = [];                     // cell writes, under iDrive 7's cell names
const rawWrites = [];                  // as written
const states = [];
const sent = [];
const spellerAnswers = [];              // per speller: text (OK), null (Back), Error, or { ms, text } (that late)
const spellerTitles = [];
const spellerUseCases = [];
const spellerEnds = [];                 // the tokens of the spellers the Store ended (abort)

/* iDrive 8's cells under iDrive 7's names, so one set of checks reads both. */
const ID7_CELL = { FrequencyText: 'Text2ndCol' };
class Comp extends EventEmitter {
    constructor(name, id, row) {
        super();
        this.name = name;
        this.id = id;
        this.twoCols = !!(row && row.FrequencyVisible && row.FrequencyVisible.value);
    }
    getId() { return this.id; }
    setValue(r, c, v) {
        rawWrites.push(`${this.name}.${r}.${c}=${v}`);
        const c7 = c === 'PrimaryText' ? (this.twoCols ? 'Text1stCol' : 'Text') : ID7_CELL[c] || c;
        writes.push(`${this.name}.${r}.${c7}=${v}`);
        return Promise.resolve();
    }
    setProperty(p, v) { writes.push(`${this.name}.${p}=${v}`); return Promise.resolve(); }
    setRowCount(n) { writes.push(`${this.name}.rows=${n}`); return Promise.resolve(); }
    updateResources() { return Promise.resolve(); }
}
const ui = JSON.parse(fs.readFileSync(path.join(HMI === 'ID8' ? ID8 : ID7, 'uiDescription.json'), 'utf8'));
const byName = {};
const components = {};      // as the SDK keeps them: by id, with their description
Object.keys(ui.containers).forEach((cid) => {
    const c = ui.containers[cid];
    byName[c.name] = new Comp(c.name, cid);
    // a state's starting values: recorded among the states opened and closed
    byName[c.name]._uiDescription = { components: c.components };
    byName[c.name].updateResources = () => { states.push(`values ${c.name}`); return Promise.resolve(); };
    components[cid] = { uiDescription: { name: c.name }, instance: byName[c.name] };
    Object.keys(c.components).forEach((id) => {
        const comp = c.components[id];
        byName[comp.name] = new Comp(comp.name, id, comp.rows && comp.rows[0]);
        components[id] = { uiDescription: { name: comp.name }, instance: byName[comp.name] };
    });
});
let nameLookups = 0;

class Rhmi extends EventEmitter {
    constructor() {
        super();
        this.components = components;
    }
    getByName(n) { nameLookups += 1; return byName[n]; }
    getById(id) { return components[id] && components[id].instance; }
    openState(n) { states.push(`open ${typeof n === 'string' ? n : n.name}`); return Promise.resolve(); }
    closeState(n) { states.push(`close ${typeof n === 'string' ? n : n.name}`); return Promise.resolve(); }
    mapEntryState(uuid, st) { states.push(`map ${st.name}`); return Promise.resolve(); }
    openEntryState() { states.push('open entry'); return Promise.resolve(); }
    getResourceBundle() {
        return { createResourceHandles: () => Promise.resolve(), destroyResourceHandles: () => Promise.resolve() };
    }
    flush() { return Promise.resolve(); }
}

function fakeFactory() {
    return {
        create: (useCase) => {
            spellerUseCases.push(useCase);
            let cb = null;
            const proxy = {
                init: () => Promise.resolve(),
                waitUntilAvailable: () => Promise.resolve(),
                notify: { subscribe: (f) => { cb = f; return Promise.resolve(1); }, unsubscribe: () => Promise.resolve() },
                interactionState: { getValue: () => Promise.resolve('READY') },
                abort: (args) => { spellerEnds.push(args.token); return Promise.resolve({}); },
                start: (args) => {
                    spellerTitles.push(args.startParameters.get(4));
                    let answer = spellerAnswers.shift();
                    const ms = answer && typeof answer === 'object' && !(answer instanceof Error) ? answer.ms : 1;
                    if (ms !== 1) answer = answer.text;
                    setTimeout(() => {
                        const m = new Map(answer === null ? [[101, 'Hidden']] : [[102, answer], [105, true]]);
                        cb({ interactionState: answer === null ? 'ABORTED' : 'AWAITING_RESPONSE',
                            interactionParameters: { has: (k) => m.has(k), get: (k) => m.get(k) } });
                    }, ms);
                    return Promise.resolve({});
                }
            };
            return Promise.resolve({ proxy, token: 't' });
        }
    };
}

let app = null;
class OnlineApp extends EventEmitter {
    constructor() {
        super();
        app = this;
        this.rhmiApplication = new Rhmi();
        // where the oap-sdk keeps package.json on that HMI
        this[HMI === 'ID8' ? 'packageJson' : '_packageJson'] = { version: 'test' };
    }
    getAppId() { return 'robertn_store'; }
    start() { return Promise.resolve(); }
    getUseCaseFactory() {
        return spellerAnswers[0] instanceof Error ? Promise.reject(spellerAnswers.shift()) : Promise.resolve(fakeFactory());
    }
}
let socketUp = true;
class Client extends EventEmitter {
    connect() {}
    close() {}
    send(req) {
        if (socketUp) {
            sent.push(req);
        }
        return socketUp;
    }
}
const logged = [];                      // what the app logged
const quiet = { info(l) { logged.push(String(l)); }, warn(l) { logged.push(String(l)); }, error(l) { logged.push(String(l)); } };
const WIFI_PSK = 'p@ss "w0rd\\ {x}';
// the uplink's Wi-Fi: a secured network not saved, an open one
const WIFI = { enabled: true, link: 'idle', saved: [], scanning: false, error: null, allow5ghz: false,
    networks: [{ ssid: 'Home', signal: -50, secure: true, saved: false, current: false }, { ssid: 'Cafe', signal: -70, secure: false }] };
/* mgu-render's client: what the Store asks of it. */
const gpuLog = [];
let fpsAsked = null;
const frames = [];
const dropped = [];                     // layers the Store dropped
class RenderClient extends EventEmitter {
    constructor() {
        super();
        this.ready = false;
        this.visible = false;
        this.waiting = false;
        this.claims = [];
        this.grabbing = false;
    }
    connect() { gpuLog.push('connect'); }
    close() { gpuLog.push('close'); this.emit('close'); }
    mode(m) { if (m) { gpuLog.push(`mode ${m}`); this.wantMode = m; } return this.wantMode; }
    place(p) { gpuLog.push(`place ${p.x},${p.y} ${p.w}x${p.h} ${p.scale.toFixed(3)}`); this.placement = p; }
    show(on) { this.visible = on; gpuLog.push(`show ${on}`); }
    claim(r) { this.claims = r; }
    fps(n) { fpsAsked = n; }
    grab(on) { this.grabbing = on; }
    alive() {}
    frame(rec) { frames.push(rec); return true; }
    dropLayer(id) { dropped.push(id); }
    dropImage(img) { gpuLog.push(`drop image ${img.imageId}`); }
}
// FrontCCU: the sample callback the app subscribes with; HMIContext: the display language's, and its proxy's instance
let frontCcu = null;
let displayLanguage = null;
// KombiIF: the cluster's display time callback, and the value its getter answers
let clusterTime = null;
let clusterTimeNow = null;
const hmiContext = [];
// the HMI context of this iDrive's HMI, and the other one
const CONTEXTS = ['de.bmw.infotainment.hmi.hmicontext.HMIContext HMI_CID', 'de.bmw.infotainment.hmi.hmicontext2.HMIContext2 1'];
const [OWN_CONTEXT, OTHER_CONTEXT] = HMI === 'ID8' ? CONTEXTS.slice().reverse() : CONTEXTS;
// interfaces the head unit lacks: building their proxy fails
const absent = new Set();
const someipBuilders = {
    buildTypedProxy: (iface, instance) => absent.has(iface) ? Promise.reject(new Error(`no ${iface}`)) : Promise.resolve({
        iface, instance,
        init: () => Promise.resolve(),
        waitUntilAvailable: () => Promise.resolve(),
        statusRotaryEncoderState: { subscribe: (cb) => { frontCcu = cb; return Promise.resolve(); } },
        statusShowTimeDate: {
            subscribe: (cb) => { clusterTime = cb; return Promise.resolve(); },
            getValue: () => Promise.resolve(clusterTimeNow)
        },
        currentDisplayLanguage: {
            subscribe: (cb) => { displayLanguage = cb; hmiContext.push(`${iface} ${instance}`); return Promise.resolve(); },
            getValue: () => Promise.resolve('ENGLISCH__UK')
        }
    })
};
const stubs = {
    'oap-sdk/src/core/OnlineApp.js': OnlineApp,
    'oap-sdk/src/someip/someipBuilders': someipBuilders,
    'oap-sdk/src/logging/logging': { getSDKLogger: () => quiet },
    './client.js': { UpdaterClient: Client },
    './mgu_render_client.js': { RenderClient }
};
const load = Module._load;
Module._load = function (req) {
    return stubs[req] || load.apply(this, arguments);
};
require(path.join(SRC, 'store.js'));
Module._load = load;

const tick = (ms) => new Promise((r) => setTimeout(r, ms || 15));
const HIDE_MS = 800;                    // src/store.js HIDE_SETTLE_MS
const comp = (o) => Object.assign({ id: 'doom', kind: 'app', title: 'DOOM', version: '1.0.1', installed: '1.0.1',
    status: 'installed', queued: false, error: null, uninstallable: true }, o);
const LONG = 'the build failed (exit 1): no oap-sdk donor among the installed apps carries OnlineApp.js, ' +
    'so robertn_doom@1.0.1 cannot be linked; install any stock app again, or another app that ships the SDK';
const base = { type: 'state', online: true, busy: null, rebooting: false, catalog: { checking: false, checkedAt: 1 } };
const ST = Object.assign({}, base, {
    components: [comp({})],
    sources: [
        { id: 'mgu-store', type: 'github', label: 'robertnisipeanu/mgu-store', builtin: true, usb: false, status: 'ok',
            auth: { kind: 'github', token: '3f9a01c2', login: 'rn' }, components: 5, channel: 'releases' },
        { id: 'idrive7-apps', type: 'github', label: 'someone/idrive7-apps', builtin: false, usb: false,
            status: 'auth-needed', error: 'sign in', auth: null, components: 0 }],
    tokens: [{ id: '3f9a01c2', kind: 'github', label: 'rn', login: 'rn', addedAt: 0, rejected: false, usedBy: ['mgu-store'] },
        { id: '0badc0de', kind: 'github', label: null, login: null, addedAt: 0, rejected: true, usedBy: [] }],
    login: null,
    web: { enabled: false, urls: [], error: null }
});
const last = (re) => writes.filter((w) => re.test(w)).pop();
/* A row's name and state as written (row: a list's row, 0 for a row of its own), null for what was not written
 * since the last reset: on iDrive 8 the state follows the name. */
const listRow = (name, row) => {
    const cell = (re) => { const w = last(re); return w === undefined ? null : w.replace(/^[^=]*=/, ''); };
    if (HMI !== 'ID8') {
        return [cell(new RegExp(`^${name}\\.${row}\\.Text1stCol=`)), cell(new RegExp(`^${name}\\.${row}\\.Text2ndCol=`))];
    }
    const t = cell(new RegExp(`^${name}\\.${row}\\.Text(1stCol)?=`));
    if (t === null) return [null, null];
    const i = t.indexOf(' · ');
    return i < 0 ? [t, ''] : [t.slice(0, i), t.slice(i + 3)];
};
const reset = () => { writes.length = 0; states.length = 0; sent.length = 0; spellerTitles.length = 0; spellerUseCases.length = 0; spellerEnds.length = 0; };
const secretless = (req) => { const r = Object.assign({}, req); delete r.secret; return r; };
let checks = 0;
const eq = (got, want, msg) => { checks += 1; assert.deepStrictEqual(got, want, msg); };

function run() {
    return app._setupRhmi().then(() => app._setupController()).then(() => {
        eq(nameLookups, 1, 'components found by id: only a name the description lacks is searched for');
        app._setVisible(true);
        // no updater yet, and it has not run since this Store was installed: no secret
        app._client.emit('down');
        return tick();
    }).then(() => {
        eq(writes.length, 0, 'the widgets wait for their starting values');
        return app._startingValues(['ST_OnlineApps_Store']);
    }).then(() => {
        const main = Object.keys(ui.containers).map((k) => ui.containers[k]).find((c) => c.name === 'ST_OnlineApps_Store');
        const onMain = new Set(Object.keys(main.components).map((id) => main.components[id].name));
        eq(states, ['values ST_OnlineApps_Store'], 'the first screen\'s starting values only');
        eq(writes.filter((w) => !onMain.has(w.split('.')[0])), [], 'the other states\' widgets wait for theirs');
        states.length = 0;
        return app._openState('ST_OnlineApps_StoreSources');
    }).then(() => {
        eq(states, ['values ST_OnlineApps_StoreSources', 'open ST_OnlineApps_StoreSources'], 'a state opens with its starting values in');
        eq(writes.some((w) => /^storeSourceAdd\./.test(w)), true, 'and then its widgets are written');
        states.length = 0;
        return app._openState('ST_OnlineApps_StoreSources');
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreSources'], 'once');
        return app._startingValues(app._stateNames);
    }).then(() => {
        states.length = 0;
        eq(last(/storeStatus\.\d*\.?Text/).split('=')[1], 'Restart the head unit to finish setup');
        // an updater without sources or web
        app._client.emit('state', Object.assign({}, base, { components: [comp({})] }));
        return tick();
    }).then(() => {
        const hello = { op: 'hello', id: 'robertn_store', version: 'test', language: 'en', progress: true };
        eq(sent.filter((r) => r.op === 'hello'), [hello], 'a connection says which Store this is');
        app._client.emit('state', Object.assign({}, base, { components: [comp({})] }));
        eq(sent.filter((r) => r.op === 'hello'), [hello], 'once per connection');
        app._client.emit('down');
        app._client.emit('connect');
        eq(sent.filter((r) => r.op === 'hello'), [hello, hello], 'and again first on a reconnect');
        app._client.emit('state', Object.assign({}, base, { components: [comp({})] }));
        eq(sent.filter((r) => r.op === 'hello'), [hello, hello], 'not again with its state');
        eq(last(/storeNavSources\.Visible/), 'storeNavSources.Visible=0', 'Sources hidden');
        eq(last(/storeNavPhone\.Visible/), 'storeNavPhone.Visible=0', 'Phone access hidden');
        eq(last(/storeSourceAccounts\.Visible/), 'storeSourceAccounts.Visible=0', 'Accounts hidden');
        app._client.emit('state', Object.assign({}, ST, { catalog: { checking: true } }));
        eq(last(/storeCheck\.Enabled/), 'storeCheck.Enabled=0');
        byName.storeCheck.emit('action', {});
        eq(sent.filter((r) => r.op === 'check'), [], 'a late press during a check is ignored');
        app._client.emit('state', ST);
        eq(last(/storeCheck\.Enabled/), 'storeCheck.Enabled=1');
        app._lastPress = {};
        byName.storeCheck.emit('action', {});
        eq(sent.filter((r) => r.op === 'check'), [{ op: 'check' }]);
        // the updater restarting with an install queued (its own update): the last list stays up until it is back
        app._client.emit('state', Object.assign({}, ST, { components: [comp({}), comp({ id: 'quake', title: 'Quake', status: 'update', queued: true })] }));
        return tick();
    }).then(() => {
        const at = writes.length;
        const sentAt = sent.length;
        app._client.emit('down');
        app._client.emit('down');
        return tick().then(() => {
            eq(writes.slice(at).filter((w) => /storeStatus|storeAppList/.test(w)), [], 'the updater away: the last list stays up');
            app._client.emit('connect');
            app._client.emit('state', Object.assign({}, ST, { components: [comp({}), comp({ id: 'quake', title: 'Quake', status: 'update', queued: true })] }));
            return tick();
        }).then(() => {
            const hello = { op: 'hello', id: 'robertn_store', version: 'test', language: 'en', progress: true };
            eq(sent.slice(sentAt).filter((r) => r.op === 'hello'), [hello], 'and the hello again once it is back');
            eq(writes.slice(at).filter((w) => /storeStatus|storeAppList/.test(w)), [], 'and the same list once it is back');
            eq(app._awayTimer, null);
        });
    }).then(() => {
        app._client.emit('state', ST);
        return tick();
    }).then(() => {
        eq(last(/storeSourceAdd\.Visible/), 'storeSourceAdd.Visible=1', 'Add source shown');
        eq(last(/storeSourcePhone\.Visible/), 'storeSourcePhone.Visible=1', 'Phone access linked from Sources');
        eq(last(/storeSourcesStatus\.Visible/), 'storeSourcesStatus.Visible=0', 'no Sources status');
        // each source with the account that reads it, or what it needs
        eq([listRow('storeSourceList', 0)[1], listRow('storeSourceList', 1)[1]], ['rn', 'Sign in']);
        // Accounts: one row per token, with the sources it reads
        eq(last(/storeSourceAccounts\.Visible/), 'storeSourceAccounts.Visible=1');
        eq(listRow('storeSourceAccounts', 0)[1], '2 accounts');
        eq([listRow('storeAccountList', 0), listRow('storeAccountList', 1)], [['rn', '1 source'], ['0badc0de', 'Rejected']]);
        eq(writes.filter((w) => /storeSrcSignIn/.test(w)), [], 'no sign-in on a source');
        // each app's row titled with its source's author; one author's two DOOMs with owner/repo
        app._client.emit('state', Object.assign({}, ST, { components: [comp({ source: 'mgu-store' }), comp({ id: 'quake', title: 'Quake', source: 'idrive7-apps' })] }));
        return tick();
    }).then(() => {
        eq([listRow('storeAppList', 0)[0], listRow('storeAppList', 1)[0]], ['DOOM (robertnisipeanu)', 'Quake (someone)']);
        app._client.emit('state', Object.assign({}, ST, { sources: ST.sources.concat([Object.assign({}, ST.sources[0], { id: 'more', label: 'robertnisipeanu/more' })]),
            components: [comp({ source: 'mgu-store' }), comp({ id: 'doom2', source: 'more' })] }));
        return tick();
    }).then(() => {
        eq([listRow('storeAppList', 0)[0], listRow('storeAppList', 1)[0]], ['DOOM (robertnisipeanu/mgu-store)', 'DOOM (robertnisipeanu/more)']);
        app._client.emit('state', ST);
        return tick();
    }).then(() => {

        // without the secret nothing is sent
        reset();
        spellerAnswers.push('https://example.org/c.json');
        app._addSource();
        return tick();
    }).then(() => {
        eq(sent, [], 'nothing sent without the secret');
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: no updater secret');
        // Restart head unit without the secret: nothing sent, and why
        app._restart();
        eq([sent, app._drawnModel().restartNote], [[], 'no updater secret'], 'a restart not sent says why');
        app._components.storeRestart.emit('action', {});
        eq(app._drawnModel().restartNote, null, 'until Restart head unit opens again');
        app._components.storeRestartCancel.emit('action', {});
        fs.writeFileSync(path.join(DATA, 'updater-secret'), 'deadbeef\n');
        // the updater has run and is unreachable now
        app._client.emit('down');
        return tick();
    }).then(() => {
        eq(last(/storeStatus\.\d*\.?Text/).split('=')[1], 'Updater not running');
        // Restart head unit carries the secret
        reset();
        app._restart();
        eq(sent.map(secretless), [{ op: 'reboot' }]);
        eq(sent[0].secret, 'deadbeef');
        eq(app._drawnModel().restartNote, null, 'a restart sent clears the reason');
        // refused: the updater's reason, until the confirm step opens again
        app._client.emit('reply-error', 'forbidden', 'reboot');
        eq(app._drawnModel().restartNote, 'forbidden', 'a refused restart keeps the reason');
        app._act({ do: 'open', page: { name: 'confirm', kind: 'restart' } });
        eq(app._drawnModel().restartNote, null, 'opening Restart head unit again clears it');
        app._back();
        // a refusal rebootError carries is the updater's: it goes with rebootError
        app._client.emit('reply-error', 'forbidden', 'reboot');
        app._client.emit('state', Object.assign({}, ST, { rebootError: 'too soon after start-up, possible in 3 min' }));
        eq(app._drawnModel().restartNote, null, 'rebootError replaces the Store\'s reason');
        app._client.emit('reply-error', 'too soon after start-up, possible in 3 min', 'reboot');
        eq(app._drawnModel().restartNote, null, 'and the same refusal is not kept beside it');
        // while an install runs or waits: Restart head unit and its confirm step's Restart greyed out, and a press sends nothing
        app._client.emit('state', ST);
        return tick();
    }).then(() => {
        app._client.emit('state', Object.assign({}, ST, { busy: { id: 'doom', op: 'install', phase: 'download', progress: 0, total: 10 } }));
        return tick();
    }).then(() => {
        app._client.emit('progress', { type: 'progress', busy: { id: 'doom', op: 'install', phase: 'download', progress: 5, total: 10 } });
        app._client.emit('progress', { type: 'progress', busy: { id: 'quake', op: 'install', phase: 'download', progress: 9, total: 10 } });
        eq(app._st.busy.progress, 5, 'a download\'s progress between states; another component\'s is left to the next state');
        // as last written: [Restart head unit shown, it can be pressed, its confirm step's Restart can be pressed]
        const restartWidgets = () => ['storeRestart.visible', 'storeRestart.enabled', 'storeRestartConfirm.enabled'].map((k) => app._written[k]);
        eq(restartWidgets(), [true, false, false], 'greyed out while an install runs');
        reset();
        app._restart();
        eq(sent, [], 'no restart asked for while an install runs');
        // a press on a greyed-out Restart now (its item has no act) does nothing
        app._act(null);
        eq([sent, app._drawn.stack.length], [[], 1], 'a greyed-out Restart now: nothing sent, no page opened');
        app._client.emit('state', Object.assign({}, ST, { components: [comp({ queued: true })] }));
        return tick().then(() => {
            eq(restartWidgets(), [true, false, false], 'and while one waits');
            app._client.emit('state', ST);
            return tick();
        }).then(() => {
            eq(restartWidgets(), [true, true, true], 'pressable again after');
            app._client.emit('state', Object.assign({}, ST, { rebooting: true }));
            return tick();
        }).then(() => eq(restartWidgets()[0], false, 'hidden while the unit restarts'));
    }).then(() => {
        app._client.emit('state', ST);
        return tick();
    }).then(() => {
        // safe mode: the status line says so, Leave safe mode is shown, and it sends safe-mode-off with the secret
        app._client.emit('state', Object.assign({}, ST, { safeMode: { at: '2026-11-09T10:00:00Z', reason: 'test' } }));
        return tick();
    }).then(() => {
        eq(last(/storeStatus\.\d*\.?Text/).split('=')[1], 'Safe mode');
        eq(last(/storeSafeModeOff\.Visible/), 'storeSafeModeOff.Visible=1', 'Leave safe mode shown in safe mode');
        reset();
        app._components.storeSafeModeOff.emit('action', {});
        eq(sent.map(secretless), [{ op: 'safe-mode-off' }]);
        eq(sent[0].secret, 'deadbeef');
        // not while an install runs
        app._client.emit('state', Object.assign({}, ST, { safeMode: { at: null, reason: null }, busy: { id: 'doom', op: 'install', phase: 'download' } }));
        return tick();
    }).then(() => {
        eq(last(/storeSafeModeOff\.Visible/), 'storeSafeModeOff.Visible=0', 'Leave safe mode hidden while an install runs');
        app._client.emit('state', ST);
        return tick();
    }).then(() => {
        eq(last(/storeSafeModeOff\.Visible/), 'storeSafeModeOff.Visible=0', 'Leave safe mode hidden out of safe mode');
        eq(last(/storeStatus\.\d*\.?Text/).split('=')[1] !== 'Safe mode', true, 'no safe mode in the status line');
        // an error of any length is written whole: the status line and a source's error wrap over their rows
        app._sourceId = 'idrive7-apps';
        app._client.emit('state', Object.assign({}, ST, { components: [comp({ error: LONG })],
            sources: ST.sources.map((s) => (s.id === 'idrive7-apps' ? Object.assign({}, s, { status: 'error', error: LONG }) : s)) }));
        return tick();
    }).then(() => {
        eq(last(/storeStatus\.\d*\.?Text/).split('=').slice(1).join('='), `DOOM: ${LONG}`);
        eq(last(/storeSrcError\.\d*\.?Text/).split('=').slice(1).join('='), LONG);
        app._sourceId = null;
        app._client.emit('state', ST);
        return tick();
    }).then(() => {

        // owner/repo: the updater says what it has; its page opens once the focus is back from the speller
        reset();
        spellerAnswers.push(' robertnisipeanu/new-repo ');
        app._addSource();
        return tick();
    }).then(() => {
        eq(spellerTitles, ['Add source']);
        eq(spellerUseCases, [HMI === 'ID8' ? 'b67efc08-54bd-48e4-8e4b-4af3dc46b636' : '02076b22-d19b-4aef-9e8c-0d7305d8b88c']);
        eq(spellerEnds, HMI === 'ID8' ? ['t'] : [], 'iDrive 8\'s speller is ended after OK; iDrive 7\'s closes by itself');
        eq([app._spelling, app._drawn.suspended], [false, false], 'and the renderer\'s layer is back');
        eq(sent.map(secretless), [{ op: 'source-probe', repo: 'robertnisipeanu/new-repo' }]);
        eq(sent[0].secret, 'deadbeef');
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Checking robertnisipeanu/new-repo');
        app._client.emit('probe', { type: 'probe', repo: 'robertnisipeanu/new-repo', status: 'ok', releases: true, tags: false,
            defaultBranch: 'dev', branches: ['main', 'dev', 'feature'], more: false });
        return tick();
    }).then(() => {
        eq(states, [], 'no page before the focus is back');
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreSourcePick'], 'then the picker');
        eq(last(/storeSourcesStatus\.Visible/), 'storeSourcesStatus.Visible=0', 'status cleared');
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=robertnisipeanu/new-repo');
        eq(last(/storePickList\.rows/), 'storePickList.rows=2');
        eq([0, 1].map((i) => listRow('storePickList', i).join('|')), ['Releases|', 'Branch|']);
        app._components.storePickList.emit('action', { row: 1 });
        return tick();
    }).then(() => {
        eq(last(/storePickList\.rows/), 'storePickList.rows=4');
        eq([0, 1, 2, 3].map((i) => listRow('storePickList', i).join('|')), ['Cancel|', 'main|Branch', 'dev|Default branch', 'feature|Branch']);
        eq(['storePickSignIn', 'storePickAddToken', 'storePickRetry'].map((n) => app._written[`${n}.visible`]), [false, false, false]);
        reset();
        app._components.storePickList.emit('action', { row: 2 });
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-add', type: 'github', repo: 'robertnisipeanu/new-repo', channel: 'branch:dev' }]);
        eq(states, ['close ST_OnlineApps_StoreSourcePick'], 'a pick adds it and closes the page');
        eq(app._pick, null);
        // the updater's refusal shows in the status line
        app._client.emit('reply-error', 'robertnisipeanu/new-repo is already a source', 'source-add');
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: robertnisipeanu/new-repo is already a source');

        // a github.com address, with a branch
        reset();
        spellerAnswers.push('https://github.com/o/r/tree/dev');
        app._addSource();
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-add', type: 'github', repo: 'o/r', channel: 'branch:dev' }], '.../tree/<branch>: added at once');

        reset();
        spellerAnswers.push('o/one');
        app._addSource();
        return tick();
    }).then(() => {
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        app._client.emit('probe', { type: 'probe', repo: 'o/one', status: 'ok', releases: false, tags: false, defaultBranch: 'trunk',
            branches: ['trunk'], more: false });
        return tick();
    }).then(() => {
        eq(listRow('storePickList', 0).join('|'), 'Branch|');
        app._components.storePickList.emit('action', { row: 0 });
        return tick();
    }).then(() => {
        eq(listRow('storePickList', 1).join('|'), 'trunk|Default branch');
        app._lastPress = {};
        app._components.storePickList.emit('action', { row: 0 });
        return tick();
    }).then(() => {
        eq(listRow('storePickList', 0).join('|'), 'Branch|', 'Cancel returns to channels');
        eq(sent.map((m) => m.op), ['source-probe']);
        app._lastPress = {};
        app._components.storePickList.emit('action', { row: 0 });
        return tick();
    }).then(() => {
        app._lastPress = {};
        app._components.storePickList.emit('action', { row: 1 });
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-add', type: 'github', repo: 'o/one', channel: 'branch:trunk' }]);
        eq(states, ['open ST_OnlineApps_StoreSourcePick', 'close ST_OnlineApps_StoreSourcePick']);

        // offline: the status line says so; an answer for another repo is not this one's
        reset();
        spellerAnswers.push('o/off');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('probe', { type: 'probe', repo: 'o/other', status: 'ok', releases: true, branches: ['main'] });
        app._client.emit('probe', { type: 'probe', repo: 'o/off', status: 'offline' });
        // no focus event: the page waits FOCUS_BACK_MS at most
        app._pick.timer._onTimeout();
        return tick();
    }).then(() => {
        eq(states, []);
        eq(sent.map(secretless), [{ op: 'source-probe', repo: 'o/off' }]);
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: Offline');
        // an updater without source-probe: added as typed
        reset();
        spellerAnswers.push('o/old');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('reply-error', 'unknown op source-probe', 'source-probe');
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-probe', repo: 'o/old' }, { op: 'source-add', type: 'github', repo: 'o/old' }]);
        eq([states, app._pick], [[], null]);
        // already a source: the updater refuses the probe
        reset();
        spellerAnswers.push('someone/idrive7-apps');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('reply-error', 'someone/idrive7-apps is already a source', 'source-probe');
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: someone/idrive7-apps is already a source');
        eq(states, []);

        // a private repo no account reaches: its page offers Sign in and Add token; a token added asks again
        reset();
        spellerAnswers.push('https://github.com/o/priv');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('probe', { type: 'probe', repo: 'o/priv', status: 'auth-needed' });
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreSourcePick']);
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/priv: Not found or private');
        eq(['storePickAddToken', 'storePickRetry', 'storePickList'].map((n) => app._written[`${n}.visible`]), [true, false, false]);
        app._states.ST_OnlineApps_StoreSourcePick.emit('visible', { visible: true });
        app._states.ST_OnlineApps_StoreSourcePick.emit('focus', { focus: true });
        reset();
        spellerAnswers.push('ghp_priv');
        app._components.storePickAddToken.emit('action', {});
        return tick();
    }).then(() => {
        eq(spellerTitles, ['GitHub token']);
        eq(sent.map(secretless), [{ op: 'token-add', token: 'ghp_priv' }]);
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/priv: Checking token');
        // the speller closed: the focus back on the picker, which stays
        app._states.ST_OnlineApps_StoreSourcePick.emit('focus', { focus: true });
        app._client.emit('state', Object.assign({}, ST, { tokens: ST.tokens.concat([{ id: 'cc33dd44', kind: 'github', label: 'priv',
            login: 'priv', addedAt: 1, rejected: false, usedBy: [] }]) }));
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-probe', repo: 'o/priv' }], 'asked again with the new account');
        eq(states.filter((x) => /StoreSourcePick/.test(x)), [], 'the picker stays open');
        app._client.emit('probe', { type: 'probe', repo: 'o/priv', status: 'ok', releases: false, tags: true, defaultBranch: 'main',
            branches: ['main'], more: false });
        return tick();
    }).then(() => {
        eq(last(/storePickList\.rows/), 'storePickList.rows=2', 'Tags and Branch');
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/priv');
        reset();
        app._components.storePickList.emit('action', { row: 0 });
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-add', type: 'github', repo: 'o/priv', channel: 'tags' }]);
        eq(states, ['close ST_OnlineApps_StoreSourcePick']);
        app._client.emit('state', ST);
        app._endTokenAdd(null);

        // Add token's status from elsewhere does not show on a repo's page; one from the page shows until the next answer
        reset();
        app._accountNote({ kind: 'added', label: 'earlier' });
        spellerAnswers.push('o/stale');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('probe', { type: 'probe', repo: 'o/stale', status: 'auth-needed' });
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/stale: Not found or private', 'no stale Add token status');
        app._states.ST_OnlineApps_StoreSourcePick.emit('visible', { visible: true });
        reset();
        spellerAnswers.push('ghp_other');
        // the handler itself: a second press of the same button within 400 ms counts once
        app._pickAddToken();
        return tick();
    }).then(() => {
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/stale: Checking token', 'Add token from the page: its status there');
        app._client.emit('state', Object.assign({}, ST, { tokens: ST.tokens.concat([{ id: 'ab12cd34', kind: 'github', label: 'other',
            login: 'other', addedAt: 1, rejected: false, usedBy: [] }]) }));
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-probe', repo: 'o/stale' }]);
        app._client.emit('probe', { type: 'probe', repo: 'o/stale', status: 'auth-needed' });
        return tick();
    }).then(() => {
        eq(last(/storePickStatus\.0\.Text/), 'storePickStatus.0.Text=o/stale: Not found or private', 'an account that does not reach it');
        // BACK leaves the page: the repo is no longer being added, and an account change asks nothing
        reset();
        app._states.ST_OnlineApps_StoreSourcePick.emit('visible', { visible: false });
        app._states.ST_OnlineApps_StoreSources.emit('visible', { visible: true });
        return tick(HIDE_MS + 100);
    }).then(() => {
        eq(app._pick, null, 'BACK ends it');
        app._client.emit('state', ST);
        return tick();
    }).then(() => {
        eq(sent.filter((r) => r.op === 'source-probe'), [], 'nothing asked after BACK');
        app._endTokenAdd(null);

        // nothing a channel takes (a branch named so no channel takes it): added as typed
        reset();
        spellerAnswers.push('o/odd');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('probe', { type: 'probe', repo: 'o/odd', name: 'O/odd', status: 'ok', releases: false, tags: false,
            defaultBranch: null, branches: [], more: false });
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-add', type: 'github', repo: 'O/odd' }]);
        eq(states, []);

        // no answer: the status line says so after PROBE_MS; the updater going away says so at once
        reset();
        spellerAnswers.push('o/slow');
        app._addSource();
        return tick();
    }).then(() => {
        app._pick.answerTimer._onTimeout();
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: the updater did not answer');
        eq(app._pick, null);
        reset();
        spellerAnswers.push('o/gone');
        app._addSource();
        return tick();
    }).then(() => {
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        app._client.emit('down');
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: updater not running');
        app._client.emit('state', ST);
        // on an open page: Try again
        reset();
        spellerAnswers.push('o/page');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('probe', { type: 'probe', repo: 'o/page', status: 'auth-needed' });
        app._states.ST_OnlineApps_StoreSources.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        app._states.ST_OnlineApps_StoreSourcePick.emit('visible', { visible: true });
        app._client.emit('state', Object.assign({}, ST, { tokens: ST.tokens.slice(0, 1) }));
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-probe', repo: 'o/page' }]);
        app._client.emit('down');
        return tick();
    }).then(() => {
        eq([last(/storePickStatus\.0\.Text/), app._written['storePickRetry.visible']], ['storePickStatus.0.Text=o/page: updater not running', true]);
        app._client.emit('state', ST);
        reset();
        app._components.storePickRetry.emit('action', {});
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-probe', repo: 'o/page' }], 'Try again asks again');
        app._client.emit('probe', { type: 'probe', repo: 'o/page', status: 'ok', releases: false, tags: false, defaultBranch: null,
            branches: [], more: false });
        return tick();
    }).then(() => {
        eq(sent.map(secretless).slice(-1), [{ op: 'source-add', type: 'github', repo: 'o/page' }], 'nothing listed on the page: added as typed');
        eq(states.slice(-1), ['close ST_OnlineApps_StoreSourcePick']);
        app._states.ST_OnlineApps_StoreSourcePick.emit('visible', { visible: false });

        // what is neither: the status line says so
        reset();
        spellerAnswers.push('https://github.com/o');
        app._addSource();
        return tick();
    }).then(() => {
        eq(sent, []);
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Not owner/repo or https://host/path: https://github.com/o');

        // Add token: the speller, token-add, Checking token, then the account it added
        reset();
        spellerAnswers.push(' ghp_x1 ');
        app._addToken();
        return tick();
    }).then(() => {
        eq(spellerTitles, ['GitHub token']);
        eq(sent.map(secretless), [{ op: 'token-add', token: 'ghp_x1' }]);
        eq(last(/storeAccountsStatus\.0\.Text/), 'storeAccountsStatus.0.Text=Checking token');
        app._client.emit('state', Object.assign({}, ST, { tokens: ST.tokens.concat([{ id: 'aa11bb22', kind: 'github', label: 'octo',
            login: 'octo', addedAt: 1, rejected: false, usedBy: [] }]) }));
        return tick();
    }).then(() => {
        eq(last(/storeAccountsStatus\.0\.Text/), 'storeAccountsStatus.0.Text=Added octo');
        eq(app._tokenAdding, null);
        app._client.emit('state', ST);
        // one GitHub refuses
        reset();
        spellerAnswers.push('bad');
        app._addToken();
        return tick();
    }).then(() => {
        app._client.emit('reply-error', 'GitHub does not accept this token', 'token-add');
        return tick();
    }).then(() => {
        eq(last(/storeAccountsStatus\.0\.Text/), 'storeAccountsStatus.0.Text=Add token failed: GitHub does not accept this token');
        eq(app._tokenAdding, null);
        // left without OK: nothing sent
        reset();
        spellerAnswers.push(null);
        app._addToken();
        return tick();
    }).then(() => {
        eq(sent, []);
        eq(spellerEnds, [], 'a speller left without OK is not ended: it has closed');
        // a speller that closes while a newer one is up leaves the renderer's layer suspended
        spellerAnswers.push(null, { ms: 80, text: null });
        app._addToken();
        app._addToken();
        return tick(30);
    }).then(() => {
        eq([app._spelling, app._drawn.suspended], [true, true], 'the newer speller still up: the layer stays suspended');
        return tick(120);
    }).then(() => {
        eq([app._spelling, app._drawn.suspended], [false, false], 'the newer speller closed: the layer is back');
        eq(last(/storeAccountsStatus\.Visible/), 'storeAccountsStatus.Visible=0', 'status cleared');
        // a token the updater had already: no new account; the timeout clears the line, a visibility change in between or not
        reset();
        spellerAnswers.push('ghp_known');
        app._addToken();
        return tick();
    }).then(() => {
        eq(last(/storeAccountsStatus\.0\.Text/), 'storeAccountsStatus.0.Text=Checking token');
        app._client.emit('state', ST);
        app._setVisible(false);
        app._setVisible(true);
        eq(app._tokenAdding.timer._destroyed, false, 'the timeout still runs');
        app._tokenAdding.timer._onTimeout();
        return tick();
    }).then(() => {
        eq([app._tokenAdding, last(/storeAccountsStatus\.Visible/)], [null, 'storeAccountsStatus.Visible=0']);
        // the updater down: nothing sent, the line says so
        app._client.emit('down');
        reset();
        spellerAnswers.push('ghp_x2');
        app._addToken();
        return tick();
    }).then(() => {
        eq(sent, []);
        eq(last(/storeAccountsStatus\.0\.Text/), 'storeAccountsStatus.0.Text=Add token failed: updater not running');
        eq(app._tokenAdding, null);
        app._client.emit('state', ST);

        // an https address is added as it is
        reset();
        spellerAnswers.push('https://example.org/repo/catalog.json');
        app._addSource();
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-add', type: 'https', url: 'https://example.org/repo/catalog.json' }]);
        eq(states, [], 'no chooser for https');

        // the updater went away while the speller was up
        reset();
        socketUp = false;
        spellerAnswers.push('https://example.org/c.json');
        app._addSource();
        return tick();
    }).then(() => {
        socketUp = true;
        eq(sent, []);
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Add source failed: updater not running');

        // Back in the first speller, OK with nothing typed
        reset();
        spellerAnswers.push(null, '  ');
        app._addSource();
        return tick().then(() => {
            app._addSource();
            return tick();
        });
    }).then(() => {
        eq(sent, []);
        eq(states, []);

        // invalid input
        reset();
        spellerAnswers.push('foo bar');
        app._addSource();
        return tick();
    }).then(() => {
        eq(sent, []);
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Not owner/repo or https://host/path: foo bar');
        eq(last(/storeSourcesStatus\.Visible/), 'storeSourcesStatus.Visible=1');

        // the speller cannot be opened
        reset();
        spellerAnswers.push(new Error('use case factory timed out'));
        app._addSource();
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Text entry failed: use case factory timed out');

        // the updater's refusal, with and without the op in the reply
        reset();
        spellerAnswers.push('https://example.org/c.json');
        app._addSource();
        return tick();
    }).then(() => {
        app._client.emit('reply-error', 'https://example.org/c.json is already a source', 'source-add');
        return tick();
    }).then(() => {
        eq(last(/storeSourcesStatus\.0\.Text/),
            'storeSourcesStatus.0.Text=Add source failed: https://example.org/c.json is already a source');
        reset();
        app._sourceId = 'idrive7-apps';
        app._removeSource();
        app._client.emit('reply-error', 'forbidden');
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-remove', id: 'idrive7-apps' }]);
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Remove failed: forbidden');
        eq(states, ['close ST_OnlineApps_StoreSourceRemove'], 'only the confirm closes');
        // the refused source's page closes once the confirm step gives it the focus back: Sources has the message
        app._states.ST_OnlineApps_StoreSource.emit('visible', { visible: true });
        app._states.ST_OnlineApps_StoreSource.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, ['close ST_OnlineApps_StoreSourceRemove', 'close ST_OnlineApps_StoreSource'], 'refused: back to Sources');
        // removed: the page closes once the updater's state no longer lists the source
        reset();
        app._sourceId = 'idrive7-apps';
        app._client.emit('state', ST);
        app._states.ST_OnlineApps_StoreSource.emit('visible', { visible: true });
        app._states.ST_OnlineApps_StoreSourceRemove.emit('focus', { focus: true });
        app._removeSource();
        app._client.emit('state', Object.assign({}, ST, { sources: ST.sources.slice(0, 1) }));
        return tick();
    }).then(() => {
        eq(states, ['close ST_OnlineApps_StoreSourceRemove'], 'removed while the confirm step still closes: the page waits');
        app._states.ST_OnlineApps_StoreSource.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, ['close ST_OnlineApps_StoreSourceRemove', 'close ST_OnlineApps_StoreSource'], 'removed: back to Sources once the page has the focus');
        // removed after the page has the focus back
        reset();
        app._client.emit('state', ST);
        app._states.ST_OnlineApps_StoreSource.emit('visible', { visible: true });
        app._removeSource();
        app._states.ST_OnlineApps_StoreSource.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, ['close ST_OnlineApps_StoreSourceRemove'], 'open while the source is listed');
        app._client.emit('state', Object.assign({}, ST, { sources: ST.sources.slice(0, 1) }));
        return tick(300);
    }).then(() => {
        eq(states, ['close ST_OnlineApps_StoreSourceRemove', 'close ST_OnlineApps_StoreSource'], 'removed: back to Sources');
        // a source missing from a state for another reason (a restarted updater has not looked at the sticks yet)
        reset();
        app._sourceId = 'usb:STICK';
        app._states.ST_OnlineApps_StoreSource.emit('visible', { visible: true });
        app._states.ST_OnlineApps_StoreSource.emit('focus', { focus: true });
        app._client.emit('state', ST);
        return tick(300);
    }).then(() => {
        eq(states, [], 'a page this Store did not remove stays open');
        // not sent without the secret: back to Sources, which says why
        reset();
        app._sourceId = 'idrive7-apps';
        const secretFile = path.join(DATA, 'updater-secret');
        const secretText = fs.readFileSync(secretFile, 'utf8');
        fs.unlinkSync(secretFile);
        app._removeSource();
        fs.writeFileSync(secretFile, secretText);
        app._states.ST_OnlineApps_StoreSource.emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(sent, [], 'nothing sent');
        eq(last(/storeSourcesStatus\.0\.Text/), 'storeSourcesStatus.0.Text=Remove failed: no updater secret');
        eq(states, ['close ST_OnlineApps_StoreSourceRemove', 'close ST_OnlineApps_StoreSource'], 'unsent: back to Sources');
        // opening a source's page again forgets an earlier removal
        reset();
        app._removingSource = 'idrive7-apps';
        app._removalRefused = true;
        app._onSource(1);
        eq([app._removingSource, app._removalRefused], [null, false]);
        app._client.emit('state', ST);
        // a refusal answering an unprivileged request does not land on Sources
        reset();
        app._onRow('app', 0);
        app._remove();
        app._send({ op: 'check' });
        app._client.emit('reply-error', 'busy');
        return tick();
    }).then(() => {
        eq(writes.filter((w) => /storeSourcesStatus/.test(w)), []);

        // an account: its row opens the confirm step naming it and its sources; Remove sends token-remove
        reset();
        app._onAccount(0);
        return tick();
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreAccountRemove']);
        eq(last(/storeAccountName\.0\.Text/), 'storeAccountName.0.Text=rn');
        eq(last(/storeAccountSources\.0\.Text/), 'storeAccountSources.0.Text=robertnisipeanu/mgu-store');
        app._removeAccount();
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'token-remove', id: '3f9a01c2' }]);
        eq(states.slice(1), ['close ST_OnlineApps_StoreAccountRemove']);
        // an unused account names no sources
        reset();
        app._onAccount(1);
        return tick();
    }).then(() => {
        eq(last(/storeAccountSources\.Visible/), 'storeAccountSources.Visible=0');
        app._closeState('ST_OnlineApps_StoreAccountRemove');

        // sign-in (Accounts): a refusal shows; an earlier done does not close a new page
        reset();
        app._signIn();
        app._client.emit('reply-error', 'forbidden');
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'login-start' }], 'a sign-in names no source');
        eq(last(/storeLoginStatus/), 'storeLoginStatus.0.Text=Sign-in failed: forbidden');
        reset();
        app._signIn();
        app._visibleStates.add('ST_OnlineApps_StoreLogin');
        app._client.emit('state', Object.assign({}, ST, { login: { status: 'done' } }));
        return tick();
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreLogin'], 'stale done ignored');
        app._client.emit('state', Object.assign({}, ST, { login: { url: 'https://github.com/login/device',
            code: 'WXYZ-0000', status: 'pending' } }));
        return tick();
    }).then(() => {
        eq(last(/storeLoginCode\.0\.Text/), 'storeLoginCode.0.Text=WXYZ-0000');
        app._client.emit('state', Object.assign({}, ST, { login: { status: 'done' } }));
        return tick();
    }).then(() => {
        eq(states, ['open ST_OnlineApps_StoreLogin', 'close ST_OnlineApps_StoreLogin'], 'closes once done');

        // Phone access: token-free text only, then the web-url file's QR code
        reset();
        const on = Object.assign({}, ST, { web: { enabled: true, urls: ['http://172.16.222.97:8470/'], error: null } });
        app._client.emit('state', on);
        return tick().then(() => {
            eq(last(/storePhoneUrl\.0\.Text/), 'storePhoneUrl.0.Text=http://172.16.222.97:8470/');
            eq(last(/storePhoneQr\.Visible/), undefined, 'no QR without web-url');
            app._states.ST_OnlineApps_StorePhone.emit('visible', { visible: true });
            fs.writeFileSync(path.join(DATA, 'web-url'), 'http://172.16.222.97:8470/#t=tok\n');
            return tick(1200);
        }).then(() => {
            eq(last(/storePhoneUrl\.0\.Text/), 'storePhoneUrl.0.Text=http://172.16.222.97:8470/#t=tok', 'web-url picked up');
            eq(last(/storePhoneQr\.Visible/), 'storePhoneQr.Visible=1');
            app._states.ST_OnlineApps_StorePhone.emit('visible', { visible: false });
            fs.unlinkSync(path.join(DATA, 'web-url'));
            app._client.emit('state', ST);
            return tick();
        }).then(() => {
            eq(last(/storePhoneQr\.Visible/), 'storePhoneQr.Visible=0');
            eq(app._webUrlTimer, null, 'web-url re-read stopped');
        });
    });
}

/* The widget screens: compatibility, a second renderer, Sign in with GitHub, the GitHub App's install page. */
function runWidgetsExtra() {
    const renderer = comp({ id: 'mgu-render', kind: 'tool', title: 'Renderer', version: '0.1.0', installed: null, status: 'available',
        provides: 'renderer' });
    const held = comp({ id: 'mgu-renderd', kind: 'tool', title: 'GPU renderer', version: '1.1.0', installed: '1.1.0', provides: 'renderer' });
    const id8only = comp({ id: 'cardash', title: 'Car Data', version: '1.1.4', installed: null, status: 'available', mguHmi: ['ID8'],
        compat: 'no' });
    const id8installed = comp({ id: 'vitals', title: 'M Vitals', version: '2.1.0', installed: '2.0.0', status: 'update', mguHmi: ['ID8'],
        compat: 'no' });
    const st = Object.assign({}, ST, { unit: { hmi: 'ID7' }, components: [comp({}), id8only, id8installed, renderer, held], signin: false,
        signinApp: { installUrl: 'https://github.com/apps/mgu-store/installations/new' } });
    reset();
    app._forgetWritten();
    app._client.emit('state', st);
    return tick().then(() => {
        eq(app._rows.app, ['doom', 'vitals'], 'one for another head unit only is listed only while installed');
        eq(listRow('storeAppList', 1)[1], 'Not for this head unit', 'installed, not for this unit: says so');
        eq(listRow('storeNavApps', 0), [HMI === 'ID8' ? 'Apps' : null, ''], 'and not counted as an update');
        app._onRow('app', 1);
        eq([sent, states.length], [[], 1], 'and is not updated: its Remove? opens');
        eq(last(/storeAccountSignIn\.Visible/), 'storeAccountSignIn.Visible=0', 'no Sign in with GitHub without state.signin');
        reset();
        app._onRow('tool', 0);
        return tick();
    }).then(() => {
        eq([states, sent], [[], [{ op: 'install', id: 'mgu-render' }]], 'a second renderer installs beside the first, no confirm step');
        // an install or removal of id running, then ending with its row changed by o
        const ends = (id, o, op) => {
            const done = Object.assign({}, st, { components: [comp({}), id8only, id8installed, renderer, held]
                .map((c) => (c.id === id ? Object.assign({}, c, o) : c)) });
            app._client.emit('state', Object.assign({}, st, { busy: { id, op: op || 'install', phase: 'install' } }));
            app._client.emit('state', done);
            app._client.emit('state', done);
        };
        // a tool pending a restart, an app install queued for the next start: nothing opens by itself
        reset();
        ends('mgu-render', { installed: '0.1.0', status: 'installed', pendingReboot: true });
        app._client.emit('state', Object.assign({}, st, { components: [comp({ installed: '1.0.0', status: 'update' }), id8only, id8installed,
            renderer, held] }));
        app._install('doom');
        reset();
        ends('doom', { pendingReboot: true, nextStart: 'install' });
        eq(states, [], 'no restart step opens by itself');
        app._client.emit('state', st);
        // a queued first install (the updater's nextStart): its row asks to remove it, and Remove drops it
        reset();
        app._client.emit('state', Object.assign({}, st, { components: [comp({ installed: null, status: 'available', pendingReboot: true,
            nextStart: 'install' }), id8only, id8installed, renderer, held] }));
        return tick();
    }).then(() => {
        eq(listRow('storeAppList', 0)[1], 'Restart pending');
        app._onRow('app', 0);
        return tick();
    }).then(() => {
        eq([states, last(/storeRemoveName\.0\.Text=/)], [['open ST_OnlineApps_StoreRemove'], 'storeRemoveName.0.Text=DOOM']);
        reset();
        app._remove();
        eq(sent.map(secretless), [{ op: 'uninstall', id: 'doom' }]);
        // an app with a tool only it requires: the step lists it, and Remove all takes it along
        reset();
        app._client.emit('state', Object.assign({}, st, { components: [comp({ installed: '1.0.0', status: 'installed', requiredAlone: ['mgu-renderd'] }),
            id8only, id8installed, renderer, held] }));
        return tick();
    }).then(() => {
        eq([last(/storeRemoveTools\.0\.Text=/), last(/storeRemoveAll\.Visible/)],
            ['storeRemoveTools.0.Text=Tools only it uses: GPU renderer 1.1.0', 'storeRemoveAll.Visible=1'], 'the tools only it uses, and Remove all');
        reset();
        app._components.storeRemoveAll.emit('action', {});
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'uninstall', id: 'doom', tools: ['mgu-renderd'] }], 'Remove all sends the tools with the app');
        reset();
        app._act({ do: 'remove', id: 'doom', tools: ['mgu-renderd'] });
        eq(sent.map(secretless), [{ op: 'uninstall', id: 'doom', tools: ['mgu-renderd'] }], 'as the drawn Remove all does');
        // a refused Remove: the updater's reason, for that component's page, until its page or Remove opens again
        app._client.emit('reply-error', 'Waze on cluster needs doom', 'uninstall');
        eq(app._drawnModel().actionNote, { id: 'doom', op: 'uninstall', error: 'Waze on cluster needs doom', by: null }, 'a refused Remove keeps the reason');
        app._client.emit('reply-error', `${st.components[0].title} needs doom`, 'uninstall');
        eq(app._drawnModel().actionNote.by, st.components[0].id, 'and the component that needs it, by its title');
        app._act({ do: 'open', page: { name: 'confirm', kind: 'remove', id: 'doom' } });
        eq(app._drawnModel().actionNote, null, 'a new Remove clears it');
        app._client.emit('reply-error', 'Waze on cluster needs doom', 'uninstall');
        app._act({ do: 'open', page: { name: 'app', id: 'doom' } });
        eq(app._drawnModel().actionNote, null, 'so does opening a component\'s page');
        // a refused Undo update: its reason, for that component's page, until Undo update opens again
        app._act({ do: 'open', page: { name: 'confirm', kind: 'undo', id: 'doom' } });
        app._client.emit('reply-error', 'forbidden', 'rollback');
        eq(app._drawnModel().actionNote, { id: 'doom', op: 'rollback', error: 'forbidden', by: null }, 'a refused Undo update keeps the reason');
        app._act({ do: 'open', page: { name: 'confirm', kind: 'undo', id: 'doom' } });
        eq(app._drawnModel().actionNote, null, 'a new Undo update clears it');
        app._back();
        // a Remove not sent (no secret): why, on its page
        const secret = path.join(DATA, 'updater-secret');
        const kept = fs.readFileSync(secret);
        fs.unlinkSync(secret);
        reset();
        app._act({ do: 'remove', id: 'doom' });
        eq([sent, app._drawnModel().actionNote], [[], { id: 'doom', op: 'uninstall', error: 'no updater secret', by: null }], 'a Remove not sent says why');
        fs.writeFileSync(secret, kept);
        return tick();
    }).then(() => {
        eq(listRow('storeAppList', 0)[1], 'Remove failed: no updater secret', 'and so does its row on the widget screens');
        app._back();
        app._back();
        reset();
        app._client.emit('state', st);
        return tick();
    }).then(() => {
        eq(last(/storeRemoveAll\.Visible/), 'storeRemoveAll.Visible=0', 'none without such tools');
        reset();
        app._client.emit('state', Object.assign({}, st, { signin: true }));
        return tick();
    }).then(() => {
        eq(last(/storeAccountSignIn\.Visible/), 'storeAccountSignIn.Visible=1', 'Sign in with GitHub with state.signin');
        // a private source no account reaches, with an account signed in: the App's install page
        reset();
        app._sourceId = 'idrive7-apps';
        app._forgetWritten();
        app._client.emit('state', st);
        return tick(50);
    }).then(() => {
        eq(last(/storeSrcAppLabel\.Visible/), 'storeSrcAppLabel.Visible=1');
        eq(last(/storeSrcAppUrl\.0\.Text/), 'storeSrcAppUrl.0.Text=https://github.com/apps/mgu-store/installations/new');
        eq(last(/storeSrcAppQr\.Visible/), 'storeSrcAppQr.Visible=1');
        reset();
        app._client.emit('state', Object.assign({}, st, { signinApp: null }));
        return tick(50);
    }).then(() => {
        eq(last(/storeSrcAppLabel\.Visible/), 'storeSrcAppLabel.Visible=0', 'none without the App');
        app._sourceId = null;
        if (HMI === 'ID8') {
            eq(rawWrites.some((w) => /^storeSourceList\.0\.FrequencyText=/.test(w)) &&
                !rawWrites.some((w) => /Text[12](st|nd)Col/.test(w)), true, 'iDrive 8: MediaEntry cells');
        }
    }).then(runWidgetsUplink);
}

/* The widget screens' Wi-Fi and preferred connection: the uplink's through the updater, as on the drawn screens. */
function runWidgetsUplink() {
    // a press each time, however soon after the last
    const press = (name, row) => { app._lastPress = {}; app._components[name].emit('action', { row: row || 0 }); };
    const uplink = (u) => app._client.emit('state', Object.assign({}, ST, { uplink: u }));
    const UPLINK = { device: null, state: 'searching', error: null, preferred: '', usbPhone: false, wifi: WIFI };
    // a list row's name and state as written: on iDrive 8 the state follows the name in its one column
    const cols = (name, row, first, second) => (HMI === 'ID8'
        ? [`${name}.${row}.Text=${[first, second].filter(Boolean).join(' · ')}`, `${name}.${row}.Text2ndCol=`]
        : [`${name}.${row}.Text1stCol=${first}`, `${name}.${row}.Text2ndCol=${second}`]);
    // a row's name and state as written: a list row's name too; on iDrive 7 a row of its own keeps the label it has
    const stateOf = (name, label, state) => JSON.stringify(listRow(name, 0)) ===
        JSON.stringify([HMI !== 'ID8' && !/List$/.test(name) ? null : label, state]);
    reset();
    app._forgetWritten();
    app._client.emit('state', ST);
    return tick().then(() => {
        eq([last(/storeNavWifi\.Visible/), last(/storeNavPrefer\.Visible/)], ['storeNavWifi.Visible=0', 'storeNavPrefer.Visible=0'],
            'an updater without the uplink\'s state: no Wi-Fi or Preferred connection');
        uplink({ device: { kind: 'netdev', name: 'eth9' }, state: 'online', error: null });
        return tick();
    }).then(() => {
        eq(last(/storeNavWifi\.Visible/), 'storeNavWifi.Visible=0', 'nor with an uplink that has no Wi-Fi');
        eq(last(/storeNavDNS\.Visible/), 'storeNavDNS.Visible=0');
        uplink({ dns: 'cloudflare', state: 'searching' });
        return tick();
    }).then(() => {
        eq(last(/storeNavDNS\.Visible/), 'storeNavDNS.Visible=1');
        reset();
        press('storeNavDNS');
        press('storeDNSList', 0);
        press('storeDNSList', 5);
        eq(sent.map(secretless), [{ op: 'dns-set', server: 'network' }, { op: 'dns-test' }]);
        eq(sent.every((r) => !!r.secret), true);
        reset();
        uplink(UPLINK);
        return tick();
    }).then(() => {
        eq([last(/storeNavWifi\.Visible/), stateOf('storeNavWifi', 'Wi-Fi', 'Not connected'), last(/storeNavPrefer\.Visible/),
            stateOf('storeNavPrefer', 'Preferred connection', 'Automatic')], ['storeNavWifi.Visible=1', true, 'storeNavPrefer.Visible=1', true],
        'the start screen: Wi-Fi and Preferred connection, each with its state');
        app._client.emit('reply-error', 'old refusal', 'wifi-scan');
        reset();
        app._forgetWritten();
        press('storeNavWifi');
        return tick();
    }).then(() => {
        eq([states.filter((x) => /^open/.test(x)), sent.map(secretless), !!sent[0].secret], [['open ST_OnlineApps_StoreWifi'], [{ op: 'wifi-scan' }], true],
            'Wi-Fi: its page, a scan asked for, with the updater secret');
        eq([last(/storeWifiStatus\.0\.Text/), last(/storeWifiNote\.Visible/), listRow('storeWifiPower', 0)[1], listRow('storeWifi5', 0)[1],
            last(/storeWifiScan\.0\.Text=/), last(/storeWifiList\.rows/)],
        ['storeWifiStatus.0.Text=Not connected', 'storeWifiNote.Visible=0', 'On', 'Off',
            'storeWifiScan.0.Text=Scan', 'storeWifiList.rows=2'], 'its state, without the last refusal; Use Wi-Fi, Allow 5 GHz, Scan, the networks');
        eq(writes.filter((w) => /^storeWifiList\.\d\.Text/.test(w)), cols('storeWifiList', 0, 'Home', 'Secured · Strong')
            .concat(cols('storeWifiList', 1, 'Cafe', 'Open · Good')), 'a row per network: its name, state and signal');
        reset();
        press('storeWifiList', 1);
        eq(sent.map(secretless), [{ op: 'wifi-connect', ssid: 'Cafe' }], 'an open network: joined at once');
        // a secured one: its password in the HMI's speller, refused here when too short
        reset();
        logged.length = 0;
        spellerAnswers.push('short');
        press('storeWifiList', 0);
        return tick();
    }).then(() => {
        uplink(Object.assign({}, UPLINK, { wifi: Object.assign({}, WIFI, { link: 'connecting' }) }));
        return tick();
    }).then(() => {
        eq(last(/storeWifiNote\.Visible/), 'storeWifiNote.Visible=1', 'a link change keeps the local password error');
        eq([spellerTitles, sent, last(/storeWifiNote\.0\.Text/)], [['Home'], [], 'storeWifiNote.0.Text=A Wi-Fi password is 8 to 63 letters, digits and symbols']);
        reset();
        spellerAnswers.push(WIFI_PSK);
        press('storeWifiList', 0);
        return tick();
    }).then(() => {
        eq([spellerTitles, sent.map(secretless), !!sent[0].secret], [['Home'], [{ op: 'wifi-connect', ssid: 'Home', psk: WIFI_PSK }], true],
            'the password, exactly as typed, to the updater');
        eq(logged.filter((l) => l.indexOf('w0rd') >= 0), [], 'no password in the log');
        // the uplink's refusal shows on the page
        app._client.emit('reply-error', 'could not join Home (wrong password, or out of range)', 'wifi-connect');
        return tick();
    }).then(() => {
        eq(last(/storeWifiNote\.0\.Text/), 'storeWifiNote.0.Text=could not join Home (wrong password, or out of range)');
        // joined: its row takes no press; Use Wi-Fi, Allow 5 GHz and Scan (every cell written again)
        app._forgetWritten();
        uplink(Object.assign({}, UPLINK, { device: { kind: 'wifi', name: 'Home' }, state: 'online', wifi: Object.assign({}, WIFI, { link: 'online',
            ssid: 'Home', freq: 2437, saved: ['Home'], scanning: true, networks: [Object.assign({}, WIFI.networks[0], { saved: true, current: true }), WIFI.networks[1]] }) }));
        return tick();
    }).then(() => {
        eq(last(/storeWifiNote\.Visible/), 'storeWifiNote.Visible=0', 'joining clears the Wi-Fi refusal');
        eq([last(/storeWifiStatus\.0\.Text/), stateOf('storeWifiList', 'Home', 'Online · Strong'), stateOf('storeNavWifi', 'Wi-Fi', 'Online · Home'),
            last(/storeWifiScan\.0\.Text=/), last(/storeWifiScan\.Enabled/)],
        ['storeWifiStatus.0.Text=Online · Home · 2.4 GHz', true, true, 'storeWifiScan.0.Text=Scanning', 'storeWifiScan.Enabled=0'],
        'joined: the band on the page\'s status line only, not in the rows');
        reset();
        press('storeWifiList', 0);
        ['storeWifiPower', 'storeWifi5', 'storeWifiScan'].forEach((n) => press(n));
        eq(sent.map(secretless), [{ op: 'wifi-enable', on: false }, { op: 'wifi-5ghz', on: true }, { op: 'wifi-scan' }]);
        // switched off: no networks, Allow 5 GHz or Scan
        uplink(Object.assign({}, UPLINK, { wifi: Object.assign({}, WIFI, { enabled: false, link: 'off' }) }));
        return tick();
    }).then(() => {
        eq([listRow('storeWifiPower', 0)[1], last(/storeWifi5\.Visible/), last(/storeWifiScan\.Visible/), last(/storeWifiList\.Visible/),
            last(/storeWifiStatus\.0\.Text/)],
        ['Off', 'storeWifi5.Visible=0', 'storeWifiScan.Visible=0', 'storeWifiList.Visible=0', 'storeWifiStatus.0.Text=Not used']);
        // an uplink without Allow 5 GHz
        uplink(Object.assign({}, UPLINK, { wifi: Object.assign({}, WIFI, { allow5ghz: undefined }) }));
        return tick();
    }).then(() => {
        eq(last(/storeWifi5\.Visible/), 'storeWifi5.Visible=0', 'no Allow 5 GHz with an uplink without it');
        // the uplink restarting: the page waits
        uplink(null);
        return tick();
    }).then(() => {
        eq([last(/storeWifiStatus\.0\.Text/), last(/storeWifiPower\.Visible/), last(/storeNavWifi\.Visible/)],
            ['storeWifiStatus.0.Text=Waiting', 'storeWifiPower.Visible=0', 'storeNavWifi.Visible=0']);
        uplink(Object.assign({}, UPLINK, { device: { kind: 'rndis', name: 'Pixel' }, state: 'connecting', preferred: 'wifi' }));
        app._client.emit('reply-error', 'old refusal', 'wifi-scan');
        reset();
        app._forgetWritten();
        press('storeNavPrefer');
        return tick();
    }).then(() => {
        eq([states.filter((x) => /^open/.test(x)), sent], [['open ST_OnlineApps_StorePrefer'], []], 'Preferred connection: its page');
        eq([last(/storePreferStatus\.0\.Text/), listRow('storePreferUsbPhone', 0)[1]],
            ['storePreferStatus.0.Text=Connecting through Phone', 'Off'], 'what the uplink uses, without the last refusal');
        eq(writes.filter((w) => /^storePreferList\.\d\.Text/.test(w)), cols('storePreferList', 0, 'Automatic', '')
            .concat(cols('storePreferList', 1, 'Wi-Fi', 'Preferred'), cols('storePreferList', 2, 'USB', ''), cols('storePreferList', 3, 'Phone', 'In use')),
        'a row per group: Preferred, In use');
        reset();
        press('storePreferList', 1);
        press('storePreferList', 2);
        press('storePreferUsbPhone');
        eq(sent.map(secretless), [{ op: 'uplink-prefer', kind: 'usb' }, { op: 'usb-phone', on: true }], 'the preferred one takes no press');
        app._client.emit('reply-error', 'unknown op', 'usb-phone');
        uplink(Object.assign({}, UPLINK, { wifi: Object.assign({}, WIFI, { link: 'off' }) }));
        return tick();
    }).then(() => {
        eq(last(/storePreferStatus\.0\.Text/), 'storePreferStatus.0.Text=unknown op', 'the refusal on the page');
        // an uplink without Phone over USB
        uplink(Object.assign({}, UPLINK, { usbPhone: undefined }));
        return tick();
    }).then(() => {
        eq(last(/storePreferUsbPhone\.Visible/), 'storePreferUsbPhone.Visible=0', 'no Phone over USB with an uplink without it');
        app._uplinkNote = null;
        app._client.emit('state', ST);
        return tick();
    });
}

/* The drawn screens: a fake renderer answering, the proxies, presses, touch, BACK, confirm steps, and going away. */
function runDrawn() {
    const drawn = app._drawn;
    const gpu = drawn.gpu;
    const mode = HMI === 'ID8' ? 'layer' : 'embed';
    const host = (d) => `ST_OnlineApps_Store${mode === 'embed' ? 'Embed' : 'Layer'}${d}`;
    const proxy = (d, i) => `store${mode === 'embed' ? 'Embed' : 'Layer'}${d}P${i}`;
    const lastText = (name) => (last(new RegExp(`^${name}\\.0\\.Text=`)) || '').split('=').slice(1).join('=');
    // a tap (down and up) on the drawn key showing label
    const tap = (label) => {
        const k = (label === 'Sources' ? drawn.items.slice(4) : drawn.items).find((i) => i.label === label);
        eq(!!k, true, `a key ${label}: ${drawn.items.map((i) => i.label)}`);
        gpu.emit('touch', 'down', k.x + 5, k.y + 5);
        gpu.emit('touch', 'up', k.x + 5, k.y + 5);
    };
    const st = Object.assign({}, ST, { unit: { hmi: HMI }, busy: null, signin: true, rebooting: false,
        components: [comp({ id: 'doom', title: 'DOOM', version: '1.0.1', installed: '1.0.0', status: 'update' }),
            comp({ id: 'gauges', title: 'Gauges', version: '1.2.0', installed: null, status: 'available' }),
            comp({ id: 'mgu-render', kind: 'tool', title: 'Renderer', version: '0.1.0', installed: null, status: 'available',
                provides: 'renderer' }),
            comp({ id: 'mgu-renderd', kind: 'tool', title: 'GPU renderer', version: '1.1.0', installed: '1.1.0', provides: 'renderer' })] });
    // an install of id running, then ending with its row changed by o
    const ends = (id, o) => {
        app._client.emit('state', Object.assign({}, st, { busy: { id, op: 'install', phase: 'install' } }));
        const done = Object.assign({}, st, { components: st.components.map((c) => (c.id === id ? Object.assign({}, c, o) : c)) });
        app._client.emit('state', done);
        app._client.emit('state', done);
    };
    app._entryUuid = 'entry';
    reset();
    gpuLog.length = 0;
    app._client.emit('state', st);
    gpu.ready = true;
    gpu.emit('ready', { w: 1920, h: 720 }, { version: 1, modes: ['layer', 'embed'], embedBox: { x: 104, y: 88, w: 1796, h: 632 },
        appArea: { x: 108, y: 82, w: 1790, h: 638 }, controller: false, touch: true, pixmap: true });
    return tick().then(() => {
        eq(app._ui, mode, `the renderer offering embed: ${mode} (the host states this HMI has)`);
        eq(fpsAsked, 60, 'at most 60 frames a second');
        eq(gpuLog.slice(0, 2), [`mode ${mode}`, mode === 'embed' ? 'place 104,88 1796x632 1.000' : 'place 108,82 1790x638 1.000'],
            'iDrive 7: the compact layout, at scale 1');
        eq(states.slice(0, 2), [`map ${host(1)}`, `open ${host(1)}`], 'the tile maps to the drawn screens; the Store on screen moves there');
        eq([frames.length, drawn.items.length], [0, 0], 'nothing built while the host state is not shown');
        const ownFrame = gpu.frame;
        gpu.frame = (rec) => { writes.push('frame'); return ownFrame.call(gpu, rec); };
        writes.length = 0;
        app._states[host(1)].emit('visible', { visible: true });
        gpu.frame = ownFrame;
        eq([writes.filter((w) => w === 'frame').length, writes[0]], [1, 'frame'], 'shown: one frame, before the proxies are written');
        eq(writes.some((w) => w.indexOf(proxy(1, 0)) === 0), true, 'and then the proxies');
        return tick();
    }).then(() => {
        eq(gpu.visible, true, 'shown with its host state');
        eq(!!drawn.timing.timer, true, 'timing interval runs while shown');
        // while drawn UI is active, RHMI widget updates are skipped
        const wBefore = writes.length;
        app._client.emit('state', Object.assign({}, st, { catalog: { checking: true, checkedAt: 2 } }));
        eq(writes.slice(wBefore).filter((w) => !/^store(Layer|Embed)/.test(w)), [], 'drawn UI skips RHMI widget updates');
        app._client.emit('state', st);
        eq(gpu.claims, [mode === 'embed' ? { x: 0, y: 0, w: 1796, h: 632 } : { x: 0, y: 0, w: 1790, h: 638 }], 'touch claimed: the box');
        eq(frames.length > 0 && drawn.items.some((i) => i.label === 'DOOM'), true, 'the Store tab drawn');
        eq(drawn.filter, 'app', 'the Store tab opens on Apps');
        eq(app._drawnModel().version, 'test', 'the Store\'s version, from where this HMI\'s oap-sdk keeps package.json');
        eq([lastText(proxy(1, 0)), lastText(proxy(1, 3)), lastText(proxy(1, 5)), lastText(proxy(1, 8)), lastText(proxy(1, 9)), lastText(proxy(1, 10))],
            ['Store', 'Settings', 'All', 'Sources', 'Sort', 'DOOM'], 'proxies in focus order: side menu, filters, sort, tiles');
        eq(last(new RegExp(`^${proxy(1, 13)}\\.Visible`)), `${proxy(1, 13)}.Visible=0`, 'unused proxies hidden');
        if (HMI === 'ID8') {
            gpu.emit('ready', { w: 2880, h: 960 }, { modes: ['layer'], appArea: { x: 0, y: 196, w: 2880, h: 764 }, controller: true });
        }
        const catalog = Object.assign({}, st, { sources: st.sources.concat({ id: 'more', label: 'Third' }), components: [
            comp({ source: 'mgu-store', status: 'update' }),
            comp({ source: 'idrive7-apps', id: 'quake', title: 'Quake', status: 'update' }),
            comp({ source: 'idrive7-apps', id: 'helper', title: 'Helper', kind: 'tool' })
        ], offers: [{ id: 'radar', title: 'Radar', kind: 'app', source: 'idrive7-apps' }] });
        const tiles = () => require(path.join(SRC, 'store_ui.js')).view(drawn._model()).values.grid.items.map((i) => i.title);
        const focus = (d, i) => app._components[proxy(d, i)].emit('focus', { value: true });
        const press = (d, i) => app._components[proxy(d, i)].emit('action', {});
        const label = () => drawn.items[drawn.focus].label;
        const back = () => app._states[host(1)].emit('focus', { focus: true });
        app._client.emit('state', catalog);
        reset();
        focus(1, 8);
        eq(label(), 'Sources');
        const tile = drawn.items.find((i) => i.label === 'DOOM');
        press(1, 8);
        eq(drawn.items.map((i) => i.label), ['All sources', 'robertnisipeanu/mgu-store', 'someone/idrive7-apps', 'Third',
            'All', 'Only installed', 'Only not installed', 'Updates only']);
        focus(2, 26);
        press(2, 26);
        eq([drawn.top().name, label(), tiles()], ['repositories', 'someone/idrive7-apps', ['Quake', 'Radar']]);
        tap('Third');
        eq(drawn.sourceFilter, ['idrive7-apps', 'more']);
        tap('robertnisipeanu/mgu-store');
        eq([drawn.sourceFilter, tiles()], [[], ['DOOM', 'Quake', 'Radar']], 'checking every source resets the filter');
        tap('Third');
        eq(tiles(), []);
        tap('Third');
        eq(drawn.sourceFilter, [], 'unchecking the last source resets the filter');
        tap('someone/idrive7-apps');
        tap('robertnisipeanu/mgu-store');
        eq(tiles(), ['DOOM', 'Quake', 'Radar'], 'the union updates behind the open list');
        tap('All sources');
        eq(drawn.sourceFilter, []);
        tap('Only installed');
        eq([drawn.installFilter, tiles()], ['installed', ['DOOM', 'Quake']], 'the install-state filter: Only installed');
        tap('Only not installed');
        eq([drawn.installFilter, tiles()], ['not-installed', []], 'the install-state filter: Only not installed');
        tap('Updates only');
        eq([drawn.installFilter, tiles()], ['updates', ['DOOM', 'Quake']], 'the install-state filter: Updates only');
        tap('All');
        eq([drawn.installFilter, tiles()], ['all', ['DOOM', 'Quake', 'Radar']], 'the install-state filter: All');
        tap('someone/idrive7-apps');
        for (const phase of ['down', 'up']) {
            gpu.emit('touch', phase, tile.x + 12, tile.y + 12);
        }
        eq([drawn.top().name, label(), tiles()], ['main', 'Sources', ['Quake', 'Radar']], 'outside tap does not open a tile');
        tap('All');
        eq(tiles(), ['Helper', 'Quake', 'Radar']);
        tap('Tools');
        eq(tiles(), ['Helper']);
        tap('Apps');
        tap('Sources');
        back();
        eq([label(), tiles()], ['Sources', ['Quake', 'Radar']], 'native Back keeps the choice');
        tap('Quake');
        drawn.proxyPress(2, 24);
        eq([drawn.top().id, sent], ['quake', []], 'a delayed chooser event cannot press Update');
        drawn.pop();
        tap('Installed');
        drawn.proxyPress(1, 8);
        eq(sent, [], 'the funnel has no action on Installed');
        tap('Update all (2)');
        eq(sent.map((r) => r.id), ['doom', 'quake'], 'updates include the other repository');
        tap('Store');
        tap('Sources');
        focus(2, 26);
        const sources = catalog.sources.concat({ id: 'extra', label: 'Extra' });
        app._client.emit('state', Object.assign({}, catalog, { sources, safeMode: {} }));
        eq([label(), drawn.items.some((i) => i.label === 'Extra')], ['someone/idrive7-apps', true], 'an appended source keeps focus');
        tap('Extra');
        app._client.emit('state', Object.assign({}, catalog, { sources: sources.slice(1), safeMode: {} }));
        drawn.proxyPress(2, 26);
        eq([drawn.top().name, label(), drawn.sourceFilter], ['main', 'Sources', ['idrive7-apps', 'extra']],
            'reordered rows dismiss the chooser and restore focus even when the header moves');
        tap('Sources');
        app._client.emit('state', Object.assign({}, catalog, { sources: sources.slice(2) }));
        eq([drawn.sourceFilter, tiles()], [['extra'], []], 'only the surviving choice stays checked');
        app._client.emit('state', Object.assign({}, catalog, { sources: sources.slice(3) }));
        drawn.proxyPress(1, 8);
        eq([drawn.sourceFilter, label(), tiles()], [[], 'Sort', ['DOOM', 'Quake', 'Radar']], 'one source hides the filter and restores all tiles');
        app._client.emit('state', Object.assign({}, catalog, { sources: [] }));
        eq(drawn.items.slice(4).some((i) => i.label === 'Sources'), false);
        focus(1, 10);
        eq(label(), 'DOOM');
        app._client.emit('state', catalog);
        eq(label(), 'DOOM', 'showing the funnel keeps the first tile focused');
        app._client.emit('state', Object.assign({}, catalog, { sources: [] }));
        eq(label(), 'DOOM', 'hiding the funnel keeps the first tile focused');
        const manySources = Array.from({ length: 51 }, (_, i) => ({ id: 'r' + i, label: 'Repo ' + i }));
        app._client.emit('state', Object.assign({}, catalog, { sources: manySources }));
        tap('Sources');
        const box = drawn.regions[0];
        const x = box.x + 40, y = box.y + box.h - 20;
        gpu.emit('touch', 'down', x, y);
        gpu.emit('touch', 'move', x, y - box.step * 2);
        gpu.emit('touch', 'up', x, y - box.step * 2);
        eq([drawn.scroll['store.sourceList'], drawn.sourceFilter], [2, []], 'a drag scrolls only the list');
        tap('Repo 2');
        eq(drawn.sourceFilter, ['r2']);
        focus(2, 46);
        eq([label(), !!drawn.items[drawn.focus].reveal], ['22–42 / 51', false]);
        drawn.proxyPress(2, 46);
        eq([label(), !!drawn.items[drawn.focus].reveal], ['Repo 41', false], 'paging keeps the native button highlighted');
        drawn.proxyPress(2, 46);
        eq(drawn.sourceFilter, ['r2', 'r41'], 'a second press selects the highlighted row');
        focus(2, 47);
        drawn.proxyPress(2, 47);
        drawn.proxyPress(2, 47);
        eq([label(), drawn.sourceFilter], ['All sources', ['r2', 'r41']], 'a hidden button cannot press another control');
        focus(2, 34);
        eq(label(), 'Repo 50');
        drawn.proxyPress(2, 34);
        eq(drawn.sourceFilter, ['r2', 'r41', 'r50']);
        focus(2, 25);
        tap('22–42 / 51');
        eq(drawn.items.find((i) => i.label === 'Repo 21') !== undefined, true, 'back one range');
        tap('All sources');
        back();
        app._client.emit('state', st);
        eq(tiles(), ['DOOM', 'Gauges']);
        const dial = (knob, seq, push) => gpu.emit('ccu', { knob, seq, press: push ? 1 : 0, tilt: 0 });
        dial(1, 0);
        dial(1, 1, true);
        dial(2, 1);
        eq(label(), 'robertnisipeanu/mgu-store');
        dial(2, 2, true);
        eq([drawn.top().name, tiles()], ['repositories', []]);
        tap('All sources');
        back();
        eq(label(), 'Sources');
        drawn.ccu = null;
        drawn.focus = 0;
        // The filter and sort panels, by real touches: opening one shows its bounds; choices inside apply at once
        // and keep the panel open; padding and gaps inside keep it open and change nothing; a touch outside closes
        // it, keeps what was chosen and presses nothing under it; reopening shows the active choices.
        eq(drawn.panel, null, 'no panel bounds on the Store page');
        const tapAt = (x, y) => {
            gpu.emit('touch', 'down', x, y);
            gpu.emit('touch', 'up', x, y);
        };
        const panelValues = () => require(path.join(SRC, 'store_ui.js')).view(drawn._model()).values;
        const itemByLabel = (l) => drawn.items.find((i) => i.label === l);
        const panelOutside = (p, vp) => [
            [vp.x + 20, vp.y + vp.h / 2],
            [vp.x + vp.w / 2, vp.y + 15],
            [vp.x + 20, vp.y + vp.h - 15],
            [p.x + p.w + 15 < vp.x + vp.w ? p.x + p.w + 15 : vp.x + vp.w - 10, p.y + p.h / 2],
            [p.x + p.w / 2, p.y + p.h + 15 < vp.y + vp.h ? p.y + p.h + 15 : vp.y + vp.h - 5]
        ];
        const notInPanel = (pts, p) => pts.every(([x, y]) => x < p.x || x >= p.x + p.w || y < p.y || y >= p.y + p.h);
        const pst = Object.assign({}, st, { sources: st.sources.concat({ id: 'third', label: 'Third', type: 'github', status: 'ok' }),
            components: [
                comp({ id: 'doom', title: 'DOOM', version: '1.0.1', installed: '1.0.0', status: 'update', source: 'mgu-store' }),
                comp({ id: 'gauges', title: 'Gauges', version: '1.2.0', installed: null, status: 'available', source: 'mgu-store' }),
                comp({ id: 'quake', title: 'Quake', version: '2.0.0', installed: '2.0.0', status: 'installed', source: 'idrive7-apps' })
            ] });
        app._client.emit('state', pst);
        eq(tiles(), ['DOOM', 'Gauges', 'Quake'], 'the panel tests: three apps from two repositories');
        // ---- the filter panel (sources and install-state tabs) ----
        tap('Sources');
        eq(drawn.top().name, 'repositories', 'the filter panel opens by touch');
        const fPanel = drawn.panel;
        eq(!!fPanel, true, 'the filter panel has bounds');
        eq(['All', 'Only installed', 'Only not installed', 'Updates only', 'All sources', 'robertnisipeanu/mgu-store', 'someone/idrive7-apps', 'Third']
            .every((l) => { const it = itemByLabel(l); return it && it.x >= fPanel.x && it.y >= fPanel.y &&
                it.x + it.w <= fPanel.x + fPanel.w && it.y + it.h <= fPanel.y + fPanel.h; }), true,
        'the filter panel bounds cover its tabs and its rows');
        tap('Only installed');
        eq([drawn.top().name, drawn.installFilter, tiles()], ['repositories', 'installed', ['DOOM', 'Quake']],
            'the install-state filter applies at once and the panel stays open');
        tap('Only not installed');
        eq([drawn.top().name, drawn.installFilter, tiles()], ['repositories', 'not-installed', ['Gauges']],
            'another filter applies again without closing');
        tap('Updates only');
        eq([drawn.top().name, drawn.installFilter, tiles()], ['repositories', 'updates', ['DOOM']], 'Updates only');
        tap('All');
        eq([drawn.top().name, drawn.installFilter, tiles()], ['repositories', 'all', ['DOOM', 'Gauges', 'Quake']], 'All');
        tap('robertnisipeanu/mgu-store');
        eq([drawn.top().name, drawn.sourceFilter, tiles()], ['repositories', ['mgu-store'], ['DOOM', 'Gauges']],
            'a repository choice applies at once and the panel stays open');
        tap('someone/idrive7-apps');
        eq([drawn.top().name, drawn.sourceFilter, tiles()], ['repositories', ['mgu-store', 'idrive7-apps'], ['DOOM', 'Gauges', 'Quake']],
            'multi-select checks another repository and the panel stays open');
        tap('robertnisipeanu/mgu-store');
        tap('someone/idrive7-apps');
        eq([drawn.top().name, drawn.sourceFilter, tiles()], ['repositories', [], ['DOOM', 'Gauges', 'Quake']], 'unchecking both again');
        // touches in the panel's padding and in the gap between tabs and rows: no close, nothing pressed
        tapAt(fPanel.x + 2, fPanel.y + fPanel.h / 2);
        tapAt(fPanel.x + fPanel.w / 2, fPanel.y + fPanel.h - 2);
        const ftab = itemByLabel('All'), frow = itemByLabel('All sources');
        tapAt(ftab.x + ftab.w / 2, (ftab.y + ftab.h + frow.y) / 2);
        eq([drawn.top().name, drawn.installFilter, drawn.sourceFilter, tiles()], ['repositories', 'all', [], ['DOOM', 'Gauges', 'Quake']],
            'padding and gaps inside the filter panel keep it open and change nothing');
        // setting a filter, then closing by a touch at each outside point
        tap('Only installed');
        eq([drawn.top().name, drawn.installFilter], ['repositories', 'installed']);
        const fv = drawn.viewport;
        const fOutside = panelOutside(fPanel, fv);
        eq(notInPanel(fOutside, fPanel), true, 'the filter outside points are outside the panel');
        eq(fOutside.every(([x, y]) => x >= fv.x && x < fv.x + fv.w && y >= fv.y && y < fv.y + fv.h), true,
            'the filter outside points are inside the claimed view');
        for (let i = 0; i < fOutside.length; i++) {
            const [x, y] = fOutside[i];
            const sentBefore = sent.length;
            tapAt(x, y);
            eq([drawn.top().name, drawn.installFilter, drawn.sourceFilter, tiles(), sent.length],
                ['main', 'installed', [], ['DOOM', 'Quake'], sentBefore],
                `outside touch ${i}: the filter panel closes, keeps the filter, presses nothing under it`);
            tap('Sources');
            eq([drawn.top().name, panelValues().stateFilter.sel], ['repositories', 1],
                `reopened filter panel ${i}: the active filter tab is shown`);
        }
        // an outside touch over a tile: closes the panel, does not open the tile
        const sentUnder = sent.length;
        tapAt(tile.x + 12, tile.y + 12);
        eq([drawn.top().name, sent.length], ['main', sentUnder],
            'outside tap over the grid closes the filter panel and does not open the tile under it');
        // reset to All and close by an outside touch; the choice survives the close
        tap('Sources');
        tap('All');
        eq([drawn.top().name, drawn.installFilter, tiles()], ['repositories', 'all', ['DOOM', 'Gauges', 'Quake']]);
        tapAt(fv.x + 20, fv.y + fv.h / 2);
        eq([drawn.top().name, drawn.installFilter, tiles()], ['main', 'all', ['DOOM', 'Gauges', 'Quake']],
            'closing the filter panel keeps the chosen filter');
        // ---- the sort panel ----
        tap('Sort');
        eq(drawn.top().name, 'sort', 'the sort panel opens by touch');
        const sPanel = drawn.panel;
        eq(!!sPanel, true, 'the sort panel has bounds');
        eq(['A-Z', 'Z-A', 'By name', 'By date', 'All repo', 'One repo']
            .every((l) => { const it = itemByLabel(l); return it && it.x >= sPanel.x && it.y >= sPanel.y &&
                it.x + it.w <= sPanel.x + sPanel.w && it.y + it.h <= sPanel.y + sPanel.h; }), true,
        'the sort panel bounds cover its tabs and rows');
        tap('Z-A');
        eq([drawn.top().name, drawn.sortDir, tiles()], ['sort', 'za', ['Quake', 'Gauges', 'DOOM']],
            'Z-A applies at once and the panel stays open');
        tap('A-Z');
        eq([drawn.top().name, drawn.sortDir, tiles()], ['sort', 'az', ['DOOM', 'Gauges', 'Quake']], 'A-Z again without closing');
        tap('By date');
        eq([drawn.top().name, drawn.sortBy], ['sort', 'date'], 'By date applies and the panel stays open');
        tap('By name');
        eq([drawn.top().name, drawn.sortBy], ['sort', 'name'], 'By name');
        tap('One repo');
        eq([drawn.top().name, drawn.sortScope], ['sort', 'repo'], 'One repo applies and the panel stays open');
        tap('All repo');
        eq([drawn.top().name, drawn.sortScope], ['sort', 'all'], 'All repo');
        // padding and gaps inside the sort panel
        tapAt(sPanel.x + 2, sPanel.y + sPanel.h / 2);
        tapAt(sPanel.x + sPanel.w / 2, sPanel.y + sPanel.h - 2);
        const stabs = ['A-Z', 'Z-A'].map(itemByLabel), srows = ['By name', 'By date'].map(itemByLabel);
        tapAt(stabs[0].x + stabs[0].w / 2, (stabs[0].y + stabs[0].h + srows[0].y) / 2);
        tapAt(srows[1].x + srows[1].w / 2, (srows[1].y + srows[1].h + itemByLabel('All repo').y) / 2);
        eq([drawn.top().name, drawn.sortDir, drawn.sortBy, drawn.sortScope], ['sort', 'az', 'name', 'all'],
            'padding and gaps inside the sort panel keep it open and change nothing');
        // choose a full non-default sort, then close at each outside point
        tap('Z-A');
        tap('By date');
        tap('One repo');
        eq([drawn.top().name, drawn.sortDir, drawn.sortBy, drawn.sortScope], ['sort', 'za', 'date', 'repo']);
        const sOutside = panelOutside(sPanel, fv);
        eq(notInPanel(sOutside, sPanel), true, 'the sort outside points are outside the panel');
        for (let i = 0; i < sOutside.length; i++) {
            const [x, y] = sOutside[i];
            const sentBefore = sent.length;
            tapAt(x, y);
            eq([drawn.top().name, drawn.sortDir, drawn.sortBy, drawn.sortScope, sent.length],
                ['main', 'za', 'date', 'repo', sentBefore],
                `outside touch ${i}: the sort panel closes, keeps the sort, presses nothing under it`);
            tap('Sort');
            const sv = panelValues();
            eq([drawn.top().name, sv.sortState.sel, sv.sortRows.map((r) => r.checked), sv.sortRepo.sel],
                ['sort', 1, [false, true], 1], `reopened sort panel ${i}: the active direction, By date and One repo are shown`);
        }
        // back to the defaults while open, then an outside touch over the grid: no tile opens, the sort stays
        tap('A-Z');
        tap('By name');
        tap('All repo');
        eq([drawn.sortDir, drawn.sortBy, drawn.sortScope], ['az', 'name', 'all']);
        const sentSort = sent.length;
        tapAt(tile.x + 12, tile.y + 12);
        eq([drawn.top().name, drawn.sortDir, drawn.sortBy, drawn.sortScope, sent.length, tiles()],
            ['main', 'az', 'name', 'all', sentSort, ['DOOM', 'Gauges', 'Quake']],
            'outside tap over the grid closes the sort panel, does not open the tile under it, keeps the sort');
        // the sort button again closes the open panel
        tap('Sort');
        tap('Sort');
        eq(drawn.top().name, 'main', 'the sort button closes the open sort panel');
        // an outside touch at the right of the panel also closes it, pressing nothing
        tap('Sort');
        tapAt(fv.x + fv.w - 5, sPanel.y + sPanel.h / 2);
        eq([drawn.top().name, drawn.sortDir, drawn.sortBy, drawn.sortScope], ['main', 'az', 'name', 'all'],
            'the sort panel closes from the right of it');
        app._client.emit('state', st);
        // a drag moves the grid's rows: each move one frame of two cached layers (the page as the drag started,
        // the rows); the release keeps them, and the next drag draws from them
        const many = Object.assign({}, st, { components: st.components.concat(Array.from({ length: 30 }, (_, i) =>
            comp({ id: `x${i}`, title: `Extra ${i}`, version: '1.0.0', installed: null, status: 'available' }))) });
        app._client.emit('state', many);
        const g = drawn.regions.find((r) => r.max > 0);
        eq(!!g, true, 'a grid that scrolls');
        const n0 = frames.length, x0 = g.x + 40, y0 = g.y + g.h - 20;
        gpu.emit('touch', 'down', x0, y0);
        [30, 80, 160, 400].forEach((dy) => gpu.emit('touch', 'move', x0, y0 - dy));
        const moves = frames.slice(n0);
        eq([moves.length, moves.every((f) => !!f.layersUsed && f.layersUsed.size === 2)], [4, true], 'a frame of two layers each move');
        eq(drawn.scroll[g.key] > 1, true, 'the rows scrolled');
        const layers = [...moves[0].layersUsed].sort();
        const d0 = dropped.length;
        gpu.emit('touch', 'up', x0, y0 - 400);
        const top = drawn.scroll[g.key], first = drawn.items.find((i) => i.label === 'DOOM');
        eq([frames.length - n0, dropped.length - d0, Math.round(first.y)], [4, 0, Math.round(g.y - top * g.step)],
            'the release: no frame built, the layers kept, items where the rows came to rest');
        gpu.emit('touch', 'down', x0, y0);
        gpu.emit('touch', 'move', x0, y0 + 60);
        eq([...frames[frames.length - 1].layersUsed].sort(), layers, 'the next drag: the same layers');
        // a release while a frame is pending: its last position drawn at the TICK, from the same layers
        gpu.waiting = true;
        gpu.emit('touch', 'move', x0, y0 + 100);
        const n4 = frames.length;
        gpu.emit('touch', 'up', x0, y0 + 100);
        gpu.waiting = false;
        gpu.emit('tick');
        eq([frames.length - n4, [...frames[frames.length - 1].layersUsed].sort()], [1, layers], 'the last position at the TICK');
        // a state change during a drag waits for its release: the drag frames keep their layers (a frame pending
        // at the renderer: drawn at its TICK); the release builds the page from the new state and drops them
        gpu.emit('touch', 'down', x0, y0);
        gpu.emit('touch', 'move', x0, y0 - 40);
        gpu.waiting = true;
        const n2 = frames.length, d1 = dropped.length;
        const fresh = Object.assign({}, many, { components: many.components.concat([comp({ id: 'fresh', title: 'Fresh', version: '1.0.0', installed: null, status: 'available' })]) });
        app._client.emit('state', fresh);
        gpu.emit('touch', 'move', x0, y0 - 80);
        eq(frames.length, n2, 'nothing sent while a frame is pending');
        gpu.waiting = false;
        gpu.emit('tick');
        eq([frames.length - n2, [...frames[frames.length - 1].layersUsed].sort(), dropped.length - d1], [1, layers, 0],
            'at the TICK: a drag frame of the same layers, none dropped');
        gpu.emit('touch', 'up', x0, y0 - 80);
        eq([dropped.slice(d1).sort(), drawn.items.some((i) => i.label === 'Fresh')], [layers, true],
            'the release: the page built from the new state, the drag\'s layers dropped');
        // a state the page was built from already: nothing built
        const n3 = frames.length;
        app._client.emit('state', fresh);
        eq(frames.length, n3, 'the same state: nothing built');
        // a drag the rows cannot follow (past the top) draws nothing
        drawn.scroll = {};
        drawn.render();
        const n1 = frames.length;
        gpu.emit('touch', 'down', x0, g.y + 20);
        [40, 80, 120].forEach((dy) => gpu.emit('touch', 'move', x0, g.y + 20 + dy));
        eq(frames.length - n1, 0, 'no drag frames where the rows cannot move');
        gpu.emit('touch', 'up', x0, g.y + 140);
        // the renderer's connection lost mid-drag: the gesture ends with it
        gpu.emit('touch', 'down', x0, y0);
        gpu.emit('touch', 'move', x0, y0 - 40);
        gpu.emit('close');
        eq([drawn.touch, drawn.drag], [null, null], 'a lost connection ends the drag');
        gpu.emit('ready', { w: 1920, h: 720 }, { version: 1, modes: ['layer', 'embed'], embedBox: { x: 104, y: 88, w: 1796, h: 632 },
            appArea: { x: 108, y: 82, w: 1790, h: 638 }, controller: false, touch: true, pixmap: true });
        app._states[host(1)].emit('visible', { visible: true });
        drawn.scroll = {};
        app._client.emit('state', many);
        return tick(400);
    }).then(() => {
        // dial-only idle does not prebuild drag layers; touch down builds them lazily for the first drag frame
        const g = drawn.regions.find((r) => r.max > 0), x0 = g.x + 40, y0 = g.y + g.h - 20;
        eq(drawn.drag, null, 'no drag layers built before touch');
        gpu.emit('touch', 'down', x0, y0);
        const d = drawn.drag;
        eq([!!d, d && d.gen === drawn.gen, d && d.key], [true, true, g.key], 'drag layers built lazily on touch down');
        const ahead = [d.baseLayer.layerId, d.rowsLayer.layerId].sort();
        gpu.emit('touch', 'move', x0, y0 - 40);
        eq([...frames[frames.length - 1].layersUsed].sort(), ahead, 'the first drag frame from them');
        gpu.emit('touch', 'up', x0, y0 - 40);
        // focus move within view keeps drag layers intact (gen does not bump)
        const genBefore = drawn.gen, dFocus = dropped.length;
        app._components[proxy(1, 1)].emit('focus', { value: true });
        eq([drawn.gen, drawn.drag === d, dropped.length - dFocus], [genBefore, true, 0], 'focus move in view keeps drag layers');
        // the host's cells forgotten (an HMI restore): the same state draws nothing but writes the proxies again
        const n7 = frames.length, w0 = writes.length;
        app._forgetWritten();
        app._client.emit('state', app._st);
        eq([frames.length - n7, writes.slice(w0).some((w) => w.startsWith(proxy(1, 0)))], [0, true], 'proxies written again, nothing drawn');
        // an unchanged state during a drag: the release keeps the layers, nothing built
        const n8 = frames.length, d3 = dropped.length;
        gpu.emit('touch', 'down', x0, y0);
        gpu.emit('touch', 'move', x0, y0 - 40);
        app._client.emit('state', app._st);
        gpu.emit('touch', 'up', x0, y0 - 40);
        eq([frames.length - n8, [...(frames[frames.length - 1].layersUsed || [])].sort(), dropped.length - d3], [1, ahead, 0],
            'an unchanged state during a drag: one drag frame, the layers kept');
        // hidden: the kept layers dropped at once and timing interval paused
        const d2 = dropped.length;
        drawn.suspend(true);
        eq([dropped.slice(d2).sort(), drawn.timing.timer], [ahead, null], 'hidden: the drag\'s layers dropped and timing paused');
        drawn.suspend(false);
        eq(!!drawn.timing.timer, true, 'shown again: timing restarted');
        // BACK (the HMI's focus back on the page below) ends a touch on the page left
        drawn.push({ name: 'app', id: 'doom' });
        gpu.emit('touch', 'down', 300, 300);
        app._states[host(1)].emit('focus', { focus: true });
        eq([drawn.stack.length, drawn.touch], [1, null], 'BACK: the touch on the page left ended');
        // another page during a drag, a frame pending: the frame at the TICK is the new page built whole, the
        // same as a build of it now (no drag frame of the page before)
        const whole = () => Array.from(require(path.join(SRC, 'store_frame.js')).frame(drawn._model(), { textScale: drawn.scale,
            focus: drawn.focus, scroll: Object.assign({}, drawn.scroll), layout: drawn.layout }).rec.words());
        gpu.emit('touch', 'down', x0, y0);
        gpu.emit('touch', 'move', x0, y0 - 40);
        gpu.waiting = true;
        gpu.emit('touch', 'move', x0, y0 - 80);
        const n5 = frames.length;
        drawn.push({ name: 'app', id: 'doom' });
        gpu.emit('touch', 'move', x0, y0 - 120);
        eq(frames.length, n5, 'nothing sent while a frame is pending');
        gpu.waiting = false;
        gpu.emit('tick');
        const shown = frames[frames.length - 1];
        eq([frames.length - n5, drawn.touch, !shown.layersUsed || !shown.layersUsed.size, Array.from(shown.words())],
            [1, null, true, whole()], 'the new page whole at the TICK; the drag ended with the page');
        gpu.emit('touch', 'up', x0, y0 - 120);
        drawn.pop();
        // a new page with a picture not decoded yet: its first frame waits for it
        const pic = path.join(__dirname, '..', require('../mgu-app.json').tree, 'rhmiData', 'variantGroups', 'Common', 'images', 'store_icon.png');
        const extra = Array.from({ length: 30 }, (_, i) => comp({ id: `x${i}`, title: `Extra ${i}`, version: '1.0.0', installed: null, status: 'available' }));
        app._client.emit('state', Object.assign({}, st, { components: st.components.concat(extra, [comp({ id: 'pictured', title: 'Pictured',
            version: '1.0.0', installed: null, status: 'available', icon: pic })]) }));
        const n6 = frames.length;
        drawn.push({ name: 'app', id: 'pictured' });
        eq(frames.length, n6, 'held while its picture is decoded');
        return tick(150).then(() => {
            const f = frames[frames.length - 1];
            eq([frames.length - n6, f.images && f.images.size > 0, Array.from(f.words())], [1, true, whole()],
                'then shown whole, with its picture');
            drawn.pop();
            drawn.scroll = {};
            app._client.emit('state', st);
        }).then(() => {
            // a renderer that decodes pictures itself (info.packed): the file is read as the page is built and handed over
            // as it is, in the page's first frame
            const info = (packed) => ({ version: 1, modes: ['layer', 'embed'], embedBox: { x: 104, y: 88, w: 1796, h: 632 },
                appArea: { x: 108, y: 82, w: 1790, h: 638 }, controller: false, touch: true, pixmap: true, packed });
            gpu.emit('ready', { w: 1920, h: 720 }, info(true));
            const file = path.join(ROOT, 'packed.png');
            fs.copyFileSync(pic, file);
            app._client.emit('state', Object.assign({}, st, { components: st.components.concat(extra, [comp({ id: 'packed', title: 'Packed',
                version: '1.0.0', installed: null, status: 'available', icon: file })]) }));
            const n = frames.length;
            drawn.push({ name: 'app', id: 'packed' });
            return tick(150).then(() => {
                const img = drawn.pics.get(file).img, page = frames.slice(n);
                eq([page.length > 0 && page.every((f) => !!f.images && f.images.has(img.imageId)), !!img && !img.data && img.file === file &&
                    img.max, img && [img.w, img.h], drawn.decoding.size], [true, 128, [128, 128], 0],
                'every frame of the page with the picture: the file for the renderer, at most 128 px a side; nothing decoded here');
                // the renderer could not make it: the letter tile
                const n2 = frames.length;
                logged.length = 0;
                gpu.emit('picture', img.imageId, 0, 0);
                return tick().then(() => {
                    const g = frames[frames.length - 1];
                    eq([frames.length - n2, drawn.pics.get(file).img, !g.images || !g.images.size, logged.some((l) => /not drawn/.test(l))],
                        [1, null, true, true], 'a picture the renderer could not make: built again with the letter tile');
                    // a renderer that does not decode pictures: those it was to decode are decoded here again
                    drawn.pics.get(file).img = img;
                    gpu.emit('ready', { w: 1920, h: 720 }, info(false));
                    eq([drawn.packed, drawn.pics.has(file)], [false, false], 'an older renderer: its pictures read again here');
                    drawn.pop();
                    drawn.scroll = {};
                    app._client.emit('state', st);
                });
            });
        });
    }).then(() => {
        // focus moves with the HMI's
        app._components[proxy(1, 10)].emit('focus', { value: true });
        eq(drawn.focus, 9);
        // a tile press opens its page at depth 2
        reset();
        app._components[proxy(1, 10)].emit('action', {});
        return tick();
    }).then(() => {
        eq(states, [`open ${host(2)}`], 'the app page is the next host state');
        eq({ name: drawn.top().name, id: drawn.top().id }, { name: 'app', id: 'doom' });
        // as the HMI reports it: the state below loses the focus but stays visible
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        const labels = drawn.items.map((i) => i.label);
        eq(labels.indexOf('Update to 1.0.1') >= 0 && labels.indexOf('Remove') >= 0, true, 'Update and Remove on the page');
        // a focus past the page's items (a button hidden under it): on its last item, so the ring and tilt carry on
        const was = drawn.focus;
        drawn.focus = drawn.items.length + 3;
        drawn.render();
        eq(drawn.focus, drawn.items.length - 1, 'a focus past the page\'s items lands on its last one');
        drawn.focus = was;
        eq(lastText(proxy(2, labels.indexOf('Update to 1.0.1'))), 'Update to 1.0.1');
        reset();
        app._components[proxy(2, labels.indexOf('Update to 1.0.1'))].emit('action', {});
        return tick();
    }).then(() => {
        eq(sent, [{ op: 'install', id: 'doom' }], 'the page installs');
        // Remove: the confirm dialog at depth 3, Cancel first
        reset();
        app._components[proxy(2, drawn.items.map((i) => i.label).indexOf('Remove'))].emit('action', {});
        return tick();
    }).then(() => {
        eq(states, [`open ${host(3)}`]);
        eq(drawn.items.map((i) => i.label), ['Cancel', 'Remove'], 'the dialog: Cancel, Remove');
        app._states[host(3)].emit('visible', { visible: true });
        reset();
        app._components[proxy(3, 1)].emit('action', {});
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'uninstall', id: 'doom' }], 'Remove removes it');
        eq(states, [`close ${host(3)}`], 'and the dialog closes');
        eq(drawn.stack.length, 2);
        // BACK: as the HMI reports it, the page's state loses the focus and hides, the one below gets the focus
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: false });
        app._states[host(1)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(drawn.stack.length, 1, 'BACK leaves the page');
        eq(gpu.visible, true, 'and the tabs show');
        eq(drawn.focus, 9, 'the focus back on the tile the page opened from');
        // touch: under Tools, a tap on Renderer's tile opens it; Install installs it beside the other renderer
        app._act({ do: 'filter', filter: 'tool' });
        reset();
        const tile = drawn.items.find((i) => i.label === 'Renderer');
        gpu.emit('touch', 'down', tile.x + 10, tile.y + 10);
        gpu.emit('touch', 'up', tile.x + 10, tile.y + 10);
        return tick();
    }).then(() => {
        eq({ name: drawn.top().name, id: drawn.top().id }, { name: 'app', id: 'mgu-render' }, 'a tap opens the tile');
        const install = drawn.items.find((i) => i.label === 'Install');
        eq(!!install && !drawn.items.some((i) => /Replace/.test(i.label || '')), true, 'Install on a second renderer\'s page, no Replace');
        reset();
        app._act(install.act);
        return tick();
    }).then(() => {
        eq(sent, [{ op: 'install', id: 'mgu-render' }]);
        app._act({ do: 'filter', filter: 'app' });
        // the install ends with the tool pending a restart: nothing opens; its page offers Restart head unit
        reset();
        ends('mgu-render', { installed: '0.1.0', status: 'installed', pendingReboot: true });
        return tick();
    }).then(() => {
        eq([states, drawn.top().name], [[], 'app'], 'none for a tool pending a restart');
        // an iDrive 8 app's update queued for the next start: the same
        app._client.emit('state', st);
        app._act({ do: 'install', id: 'doom' });
        drawn.pop();
        drawn.push({ name: 'app', id: 'doom' });
        reset();
        ends('doom', { pendingReboot: true, nextStart: 'install' });
        return tick();
    }).then(() => {
        eq([states, drawn.top().name, drawn.items.map((i) => i.label).indexOf('Restart head unit') >= 0], [[], 'app', true],
            'none for an app queued for the next start; its page offers Restart head unit');
        drawn.pop();
        // Update all: the Store's own update asked for last
        app._client.emit('state', Object.assign({}, st, { components: [
            comp({ id: 'robertn_store', title: 'Store', installed: '0.9.0', status: 'update', uninstallable: false }),
            comp({ installed: '1.0.0', status: 'update' }),
            comp({ id: 'mgu-render', kind: 'tool', title: 'Renderer', installed: '0.1.0', version: '0.1.1', status: 'update' })] }));
        reset();
        app._act({ do: 'update-all' });
        eq(sent.map((r) => r.id), ['doom', 'mgu-render', 'robertn_store'], 'Update all asks for the Store\'s own update last');
        // Undo update: on the page of a component the updater offers it for, after its confirm step
        app._client.emit('state', Object.assign({}, st, { components: st.components.map((c) => (c.id === 'doom' ?
            Object.assign({}, c, { installed: '1.0.1', status: 'installed', previous: '1.0.0', pendingReboot: false, nextStart: null }) : c)) }));
        drawn.push({ name: 'app', id: 'doom' });
        const undo = drawn.items.find((i) => i.label === 'Undo update');
        eq(undo && undo.act, { do: 'open', page: { name: 'confirm', kind: 'undo', id: 'doom' } }, 'Undo update on the page');
        app._act(undo.act);
        eq(drawn.items.map((i) => i.label), ['Cancel', 'Undo update'], 'its dialog: Cancel, Undo update');
        reset();
        app._act(drawn.items.find((i) => i.label === 'Undo update').act);
        eq([sent.map(secretless), drawn.top().name], [[{ op: 'rollback', id: 'doom' }], 'app'], 'it asks for the rollback; the dialog closes');
        drawn.pop();
        // a waiting update: Cancel takes it off the queue
        app._client.emit('state', Object.assign({}, st, { components: st.components.map((c) => (c.id === 'doom' ?
            Object.assign({}, c, { queued: true, cancellable: true }) : c)) }));
        drawn.push({ name: 'app', id: 'doom' });
        reset();
        app._act(drawn.items.find((i) => i.label === 'Cancel').act);
        eq(sent.map(secretless), [{ op: 'cancel', id: 'doom' }], 'Cancel asks for the waiting update to be cancelled');
        drawn.pop();
        app._client.emit('state', st);
        // a drag scrolls without pressing
        reset();
        app._act({ do: 'tab', tab: 'settings' });
        const checkIndex = drawn.items.findIndex((i) => i.label === 'Check now');
        app._client.emit('state', Object.assign({}, st, { catalog: { checking: true } }));
        const checking = drawn.items[checkIndex];
        eq([checking.label, checking.act], ['Checking', null], 'the controller keeps its place while checking');
        tap('Checking');
        eq(sent, []);
        app._client.emit('state', st);
        tap('Check now');
        eq(sent, [{ op: 'check' }], 'Check now is available again');
        const row = drawn.items.find((i) => i.label === 'Accounts');
        app._act(row.act);
        return tick();
    }).then(() => {
        eq(drawn.top(), { name: 'accounts' });
        eq(drawn.items.some((i) => i.label === 'Sign in with GitHub'), true, 'Sign in with GitHub with state.signin');
        eq(drawn.items.find((i) => i.label === 'Add token').act, { do: 'add-token' });
        // Add source: iDrive 7 types in the HMI's speller, which hides the renderer's picture while it is up; iDrive 8
        // on the drawn keyboard's page, the next host state
        drawn.setTab('sources');
        if (HMI === 'ID7') {
            spellerAnswers.push('o/r');
            tap('Add source');
            eq(gpu.visible, false, 'hidden under the speller');
            return tick();
        }
        reset();
        tap('Add source');
        eq([states, drawn.top().title, gpu.visible], [[`open ${host(2)}`], 'Add source', true], 'the keyboard\'s page over Sources');
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        ['o', '/', 'r'].forEach(tap);
        eq(drawn.top().text, 'o/r', 'a tap types one character');
        tap('OK');
        eq(states.slice(-1), [`close ${host(2)}`], 'OK closes the page');
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: false });
        return tick();
    }).then(() => {
        eq(gpu.visible, true, 'back after it');
        eq(sent.slice(-1).map(secretless), [{ op: 'source-probe', repo: 'o/r' }], 'owner/repo: what it has, asked');
        // as the HMI reports it: the updater answers while the speller still closes; then the focus comes back to Sources
        app._client.emit('probe', { type: 'probe', repo: 'o/r', status: 'auth-needed' });
        return tick();
    }).then(() => {
        eq(drawn.stack.length, 1, 'no page opened under the closing speller or keyboard page');
        reset();
        app._states[host(1)].emit('visible', { visible: true });
        app._states[host(1)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, [`open ${host(2)}`], 'the picker once the focus is back');
        eq(drawn.top(), { name: 'pick' });
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(drawn.items.map((i) => i.label).filter((l) => /Sign in|Add token|Try again/.test(l)), ['Sign in with GitHub', 'Add token'],
            'a repo no account reaches: Sign in, Add token');
        // Add token from the picker: the speller (iDrive 8: the keyboard's page, the token hidden but its last 4
        // characters), then the focus back on the picker, which stays
        reset();
        if (HMI === 'ID7') {
            spellerAnswers.push('ghp_drawn');
            app._act(drawn.items.find((i) => i.label === 'Add token').act);
            app._states[host(2)].emit('focus', { focus: false });
            return tick();
        }
        app._act(drawn.items.find((i) => i.label === 'Add token').act);
        eq([states, drawn.top().title, drawn.top().secret], [[`open ${host(3)}`], 'GitHub token', true]);
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: true });
        app._states[host(3)].emit('focus', { focus: true });
        ['g', 'h', 'p', '_', 'd', 'r', 'a', 'w', 'n', 'OK'].forEach(tap);
        eq(states.slice(-1), [`close ${host(3)}`]);
        app._states[host(3)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: false });
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'token-add', token: 'ghp_drawn' }]);
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        app._client.emit('state', Object.assign({}, st, { tokens: st.tokens.concat([{ id: 'ee55ff66', kind: 'github', label: 'drawn',
            login: 'drawn', addedAt: 1, rejected: false, usedBy: [] }]) }));
        return tick();
    }).then(() => {
        eq(drawn.top().name, 'pick', 'the picker survives the speller or keyboard page');
        eq(sent.map(secretless).slice(-1), [{ op: 'source-probe', repo: 'o/r' }], 'asked again with the new account');
        app._client.emit('probe', { type: 'probe', repo: 'o/r', name: 'Owner/R', status: 'ok', releases: true, tags: true, defaultBranch: 'main',
            branches: ['main', 'dev', 'feature/a', 'feature/b', 'feature/c', 'release', 'qa', 'next', 'test'], more: false });
        return tick();
    }).then(() => {
        const labels = drawn.items.map((i) => i.label);
        eq(labels.slice(0, -4), ['Releases', 'Tags', 'Branch', 'Back']);
        tap('Branch');
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: true });
        app._states[host(3)].emit('focus', { focus: true });
        eq(drawn.top().name, 'branches');
        tap('5–8 / 9');
        eq(drawn.items.length, 12, 'all branches and paging actions fit the third host');
        tap('9 / 9');
        eq(drawn.items.some((i) => i.label === 'test'), true);
        tap('5–8 / 9');
        if (HMI === 'ID7') {
            spellerAnswers.push(new Error('use case factory timed out'));
            tap('Find branch');
            return tick().then(() => {
                eq(app._drawnModel().pick.searchError, 'Text entry failed: use case factory timed out');
                spellerAnswers.push(null);
                tap('Find branch');
                return tick();
            }).then(() => {
                eq(app._drawnModel().pick.searchError, null, 'opening the keyboard again clears the old error even on Back');
                spellerAnswers.push('DE');
            });
        }
    }).then(() => {
        tap('Find branch');
        if (HMI === 'ID8') {
            ['d', 'e', 'OK'].forEach(tap);
        }
        return tick();
    }).then(() => {
        const labels = drawn.items.map((i) => i.label);
        eq(app._drawnModel().pick.searchError, null, 'a successful search clears keyboard errors');
        eq(labels.includes('main'), false, 'search filters branches on the picker');
        eq(labels.includes('dev'), true);
        reset();
        app._lastPress = {};
        app._components[proxy(3, labels.indexOf('dev'))].emit('action', {});
        return tick();
    }).then(() => {
        eq(sent.map(secretless), [{ op: 'source-add', type: 'github', repo: 'Owner/R', channel: 'branch:dev' }],
            'the pick adds it, as GitHub spells it');
        eq(app._drawnModel().pick.selected, 'dev', 'the selected branch stays visible until the picker gets focus');
        app._pickChannel('branch:dev');
        eq(sent.length, 1, 'a repeated press cannot add it twice');
        eq(states, [`close ${host(3)}`]);
        app._states[host(3)].emit('visible', { visible: false });
        app._states[host(2)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq(states, [`close ${host(3)}`, `close ${host(2)}`]);
        eq(app._pick, null);
        eq(drawn.stack.length, 1);
        // the drawn keyboard for any text (_type): Shift, the symbols page and back, Space, Delete; its Enter key
        // gives the text as typed
        reset();
        const typed = app._type({ title: 'Password', layout: 'text', symbols: true, go: 'Connect', max: 63 });
        eq(states, [`open ${host(2)}`]);
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        ['Shift', 'W', 'Shift', 'i', '#+=', '-', '\\', '"', '`', 'abc', 'Space', 'x', 'Delete', '!', 'Connect'].forEach(tap);
        return typed;
    }).then((text) => {
        eq(text, 'Wi-\\"` !', 'typed as shown');
        eq(states.slice(-1), [`close ${host(2)}`]);
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: false });
        app._states[host(1)].emit('focus', { focus: true });
        // BACK leaves it with nothing
        const left = app._type({ title: 'Password', layout: 'text', symbols: true, go: 'Connect' });
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        tap('a');
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: false });
        app._states[host(1)].emit('focus', { focus: true });
        return left;
    }).then((text) => {
        eq([text, drawn.stack.length, sent], [null, 1, []], 'BACK: no text, nothing sent');
        // Wi-Fi, the uplink's through the updater: Settings' row opens its page, which asks a scan
        app._client.emit('state', Object.assign({}, st, { uplink: { device: null, state: 'searching', error: null, preferred: '', wifi: WIFI } }));
        drawn.setTab('settings');
        reset();
        tap('Wi-Fi');
        eq([states, drawn.top().name, sent.map(secretless), !!sent[0].secret], [[`open ${host(2)}`], 'wifi', [{ op: 'wifi-scan' }], true],
            'Wi-Fi: its page, a scan asked for, with the updater secret');
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        reset();
        tap('Cafe');
        eq(sent.map(secretless), [{ op: 'wifi-connect', ssid: 'Cafe' }], 'an open network: joined at once');
        reset();
        logged.length = 0;
        if (HMI === 'ID7') {
            // iDrive 7: the HMI's speller; a password too short is refused here
            spellerAnswers.push('short');
            tap('Home');
            return tick().then(() => {
                eq([spellerTitles, sent, app._drawnModel().uplinkNote], [['Home'], [], 'A Wi-Fi password is 8 to 63 letters, digits and symbols']);
                spellerAnswers.push(WIFI_PSK);
                tap('Home');
                return tick();
            });
        }
        // iDrive 8: the keyboard's page, word keys and symbols, Connect from 8 characters
        tap('Home');
        eq([states, drawn.top().name, drawn.top().title, drawn.top().go], [[`open ${host(3)}`], 'type', 'Home', 'Connect']);
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: true });
        app._states[host(3)].emit('focus', { focus: true });
        ['p', '#+=', '@', 'Connect'].forEach(tap);
        eq([drawn.top().name, sent], ['type', []], 'Connect under 8 characters does nothing');
        ['abc', 's', 's', 'Space', '#+=', '"', 'abc', 'w', '0', 'r', 'd', '#+=', '\\', 'abc', 'Space', '#+=', '{', 'abc', 'x', '#+=', '}',
            'Connect'].forEach(tap);
        eq(states.slice(-1), [`close ${host(3)}`]);
        app._states[host(3)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: false });
        app._states[host(2)].emit('focus', { focus: true });
        return tick();
    }).then(() => {
        eq([sent.map(secretless), !!sent[0].secret, drawn.top().name], [[{ op: 'wifi-connect', ssid: 'Home', psk: WIFI_PSK }], true, 'wifi'],
            'the password, exactly as typed, to the updater; back on the Wi-Fi page');
        eq(logged.filter((l) => l.indexOf('w0rd') >= 0), [], 'no password in the log');
        // joined and saved: Forget asks first; Don't use Wi-Fi, Scan
        app._client.emit('state', Object.assign({}, st, { uplink: { device: { kind: 'wifi', name: 'Home' }, state: 'online', error: null, preferred: '',
            usbPhone: true, wifi: Object.assign({}, WIFI, { link: 'online', ssid: 'Home', ip: '172.20.10.2', saved: ['Home'],
                networks: [Object.assign({}, WIFI.networks[0], { saved: true, current: true }), WIFI.networks[1]] }) } }));
        reset();
        tap('Forget');
        eq([states, drawn.items.map((i) => i.label)], [[`open ${host(3)}`], ['Cancel', 'Forget']]);
        app._states[host(3)].emit('visible', { visible: true });
        tap('Forget');
        eq([sent.map(secretless), states.slice(-1)], [[{ op: 'wifi-forget', ssid: 'Home' }], [`close ${host(3)}`]], 'Forget, once confirmed');
        app._states[host(3)].emit('visible', { visible: false });
        app._states[host(2)].emit('focus', { focus: true });
        reset();
        ["Don't use Wi-Fi", 'Scan', 'Allow 5 GHz'].forEach(tap);
        eq(sent.map(secretless), [{ op: 'wifi-enable', on: false }, { op: 'wifi-scan' }, { op: 'wifi-5ghz', on: true }]);
        // the uplink's refusal shows on the page
        app._client.emit('reply-error', 'Wi-Fi needs uplink = auto', 'wifi-scan');
        eq(app._drawnModel().uplinkNote, 'Wi-Fi needs uplink = auto');
        const online = app._stRaw;
        const connecting = Object.assign({}, online, { uplink: Object.assign({}, online.uplink,
            { wifi: Object.assign({}, online.uplink.wifi, { link: 'connecting' }) }) });
        app._client.emit('state', Object.assign({}, online));
        eq(app._drawnModel().uplinkNote, 'Wi-Fi needs uplink = auto', 'the note stays on an unchanged link');
        app._client.emit('state', Object.assign({}, online, { uplink: null }));
        eq(app._drawnModel().uplinkNote, 'Wi-Fi needs uplink = auto', 'no link report during an uplink restart');
        app._client.emit('state', connecting);
        eq(app._drawnModel().uplinkNote, null, 'a stale refusal goes once the link changes');
        app._client.emit('state', online);
        app._client.emit('reply-error', 'scan failed', 'wifi-scan');
        // Back to Settings, then into Network options.
        drawn.pop();
        app._states[host(2)].emit('visible', { visible: false });
        app._states[host(1)].emit('focus', { focus: true });
        reset();
        tap('Network options');
        app._states[host(1)].emit('focus', { focus: false });
        app._states[host(2)].emit('visible', { visible: true });
        app._states[host(2)].emit('focus', { focus: true });
        reset();
        const row = drawn.items.find((i) => i.label === 'Preferred connection');
        eq(!row.reveal, true, 'Preferred connection: in view');
        tap('Preferred connection');
        eq([states, drawn.top().name, app._drawnModel().uplinkNote], [[`open ${host(3)}`], 'prefer', null],
            'the page opens without the Wi-Fi page\'s refusal');
        app._states[host(2)].emit('focus', { focus: false });
        app._states[host(3)].emit('visible', { visible: true });
        app._states[host(3)].emit('focus', { focus: true });
        tap('USB');
        tap('Phone over USB');
        eq(sent.map(secretless), [{ op: 'uplink-prefer', kind: 'usb' }, { op: 'usb-phone', on: false }]);
        app._client.emit('reply-error', 'could not save preference', 'uplink-prefer');
        app._client.emit('state', connecting);
        eq(app._drawnModel().uplinkNote, 'could not save preference', 'a Wi-Fi link change keeps the preference error');
        // back to Network options
        drawn.pop();
        app._states[host(3)].emit('visible', { visible: false });
        app._states[host(2)].emit('focus', { focus: true });
    }).then(() => {
        app._client.emit('state', Object.assign({}, st, { uplink: { dns: 'network' } }));
        reset();
        tap('DNS');
        tap('Google');
        eq(sent.map(secretless), [{ op: 'dns-set', server: 'google' }]);
        app._client.emit('reply-error', 'Cannot connect to GitHub', 'dns-set');
        eq(app._drawnModel().dnsNote, 'Cannot connect to GitHub');
        tap('Custom');
        if (HMI === 'ID7') spellerAnswers.push('192.168.1.1');
        return tick().then(() => {
            if (HMI === 'ID8') {
                drawn.top().text = '192.168.1.1';
                app._act({ do: 'key', key: 'OK' });
            }
            return tick();
        }).then(() => {
            eq(sent.map(secretless)[1], { op: 'dns-set', server: '192.168.1.1' });
            drawn.pop();
            drawn.pop();
        });
    }).then(() => {
        // the proxy: its address typed (iDrive 7: the speller; iDrive 8: the keyboard page), checked here, sent to the updater
        const proxied = (p) => app._client.emit('state', Object.assign({}, st, { proxy: Object.assign({ on: false, kind: null, address: null,
            auth: false, error: null }, p) }));
        const typeIn = (text) => {
            if (HMI === 'ID7') {
                spellerAnswers.push(text);
                return tick();
            }
            return tick().then(() => {
                drawn.top().text = text;
                app._act({ do: 'key', key: 'OK' });
                return tick();
            });
        };
        proxied({});
        reset();
        logged.length = 0;
        app._act({ do: 'proxy-toggle' });
        return typeIn('socks4://192.168.8.1:1080').then(() => {
            eq([sent, app._drawnModel().proxyNote], [[], 'Use http://host:port or socks5://host:port'], 'proxy: not an address, nothing sent');
            app._act({ do: 'proxy-edit' });
            return typeIn(' socks5://me:s3cret@192.168.8.1:7891 ');
        }).then(() => {
            eq([sent.map(secretless), !!(sent[0] || {}).secret, app._drawnModel().proxyNote],
                [[{ op: 'proxy-set', url: 'socks5://me:s3cret@192.168.8.1:7891' }], true, null], 'proxy: set, with the updater secret');
            eq(logged.filter((l) => l.indexOf('s3cret') >= 0), [], 'no proxy password in the log');
            app._client.emit('reply-error', 'cannot save the proxy: EROFS', 'proxy-set');
            eq(app._drawnModel().proxyNote, 'cannot save the proxy: EROFS', 'the updater\'s refusal shows on the page');
            proxied({ on: true, kind: 'socks5', address: '192.168.8.1:7891' });
            reset();
            app._act({ do: 'proxy-toggle' });
            eq(sent.map(secretless), [{ op: 'proxy-set', url: '' }], 'proxy: on, the switch turns it off');
            // Save logs: asked of the updater with the secret; its refusal under the row until the next press
            reset();
            app._act({ do: 'logs-save' });
            eq([sent.map(secretless), !!(sent[0] || {}).secret], [[{ op: 'logs-save' }], true], 'Save logs: asked of the updater, with its secret');
            app._client.emit('reply-error', 'unknown op logs-save', 'logs-save');
            eq(app._drawnModel().logsNote, 'unknown op logs-save', 'Save logs: the updater\'s refusal');
            app._act({ do: 'logs-save' });
            eq(app._drawnModel().logsNote, null, 'Save logs: pressed again, the refusal goes');
            if (HMI !== 'ID7') {
                // the keyboard opens on the address there is, unless it has a password, which is not shown
                app._act({ do: 'proxy-edit' });
                eq([drawn.top().name, drawn.top().text, drawn.top().layout, drawn.top().symbols], ['type', 'socks5://192.168.8.1:7891', 'text', true],
                    'the keyboard with every symbol, for a user name and password');
                app._back();
            }
        });
    }).then(() => {
        if (HMI === 'ID7') {
            return null;
        }
        // the HMI showing host state d over d - 1, and closing it back to d - 1
        const enter = (d) => {
            app._states[host(d - 1)].emit('focus', { focus: false });
            app._states[host(d)].emit('visible', { visible: true });
            app._states[host(d)].emit('focus', { focus: true });
        };
        const leave = (d) => {
            app._states[host(d)].emit('focus', { focus: false });
            app._states[host(d)].emit('visible', { visible: false });
            app._states[host(d - 1)].emit('focus', { focus: true });
        };
        const names = () => drawn.stack.map((p) => p.name);
        const tokensSent = () => sent.map(secretless).filter((m) => m.op === 'token-add');
        // the repo's page on the third level: the keyboard takes its place while the token is typed and gives it
        // back after OK, the repo still being added
        reset();
        app._act({ do: 'open', page: { name: 'accounts' } });
        enter(2);
        app._startPick('o/deep');
        app._client.emit('probe', { type: 'probe', repo: 'o/deep', status: 'auth-needed' });
        return tick().then(() => {
            eq([names(), states], [['main', 'accounts', 'pick'], [`open ${host(2)}`, `open ${host(3)}`]], 'the repo\'s page third');
            enter(3);
            app._act(drawn.items.find((i) => i.label === 'Add token').act);
            eq([names(), states.length], [['main', 'accounts', 'type'], 2], 'the keyboard in its place');
            return tick(HIDE_MS + 100);
        }).then(() => {
            eq(app._pick && app._pick.repo, 'o/deep', 'the repo still being added while the token is typed');
            ['g', 'h', 'p', '_', 'x', 'OK'].forEach(tap);
            eq([names(), states.length], [['main', 'accounts', 'pick'], 2], 'OK: the repo\'s page back');
            eq(drawn.items.some((i) => i.label === 'Add token'), true, 'its keys pressable again');
            return tick(HIDE_MS + 100);
        }).then(() => {
            eq([app._pick && app._pick.repo, tokensSent()], ['o/deep', [{ op: 'token-add', token: 'ghp_x' }]],
                'the token sent, the repo still being added');
            // the keyboard's back button: the same, nothing typed sent
            reset();
            app._act(drawn.items.find((i) => i.label === 'Add token').act);
            eq(names(), ['main', 'accounts', 'type']);
            ['a', 'Back'].forEach(tap);
            eq([names(), states], [['main', 'accounts', 'pick'], []], 'its back button: the repo\'s page back in its host state');
            eq(drawn.items.some((i) => i.label === 'Add token'), true, 'its keys pressable again');
            return tick(HIDE_MS + 100);
        }).then(() => {
            eq([app._pick && app._pick.repo, tokensSent()], ['o/deep', []], 'its back button: nothing sent, the repo still being added');
            // the HMI's BACK closes host state 3 with the keyboard's page: the repo's page opens there again once the
            // focus is back on Accounts
            app._act(drawn.items.find((i) => i.label === 'Add token').act);
            reset();
            leave(3);
            eq([names(), states], [['main', 'accounts', 'pick'], [`open ${host(3)}`]], 'BACK: the repo\'s page opens again');
            enter(3);
            return tick(HIDE_MS + 100);
        }).then(() => {
            eq([app._pick && app._pick.repo, names(), tokensSent()], ['o/deep', ['main', 'accounts', 'pick'], []],
                'BACK: nothing sent, the repo still being added');
            app._endPick();
            app._endTokenAdd(null);
            drawn.setTab('settings');
            leave(3);
            leave(2);
            // Add source again while the first repo is checked: its page waits for the keyboard's page; after BACK
            // there it opens, and Add token on it types over it
            reset();
            app._act({ do: 'add-source' });
            enter(2);
            ['o', '/', 'a', 'OK'].forEach(tap);
            leave(2);
            return tick();
        }).then(() => {
            eq(sent.map(secretless).slice(-1), [{ op: 'source-probe', repo: 'o/a' }]);
            app._act({ do: 'add-source' });
            enter(2);
            app._client.emit('probe', { type: 'probe', repo: 'o/a', status: 'auth-needed' });
            return tick();
        }).then(() => {
            eq(names(), ['main', 'type'], 'the repo\'s page waits for the keyboard');
            tap('Back');
            leave(2);
            return tick();
        }).then(() => {
            eq(names(), ['main', 'pick'], 'then opens');
            enter(2);
            app._act(drawn.items.find((i) => i.label === 'Add token').act);
            enter(3);
            ['g', 'h', 'p', '_', 'y', 'OK'].forEach(tap);
            leave(3);
            eq(names(), ['main', 'pick'], 'no keyboard page left behind');
            return tick();
        }).then(() => {
            eq([app._pick && app._pick.repo, tokensSent()], ['o/a', [{ op: 'token-add', token: 'ghp_y' }]]);
            app._endPick();
            drawn.setTab('settings');
            leave(2);
        });
    }).then(() => {
        reset();
        app._client.emit('state', st);
        app._endTokenAdd(null);
        // embed: FrontCCU's dial moves the focus and its push presses (the template's buttons get neither)
        eq(typeof frontCcu, mode === 'embed' ? 'function' : 'object', 'FrontCCU subscribed for embed only');
        if (mode === 'embed') {
            const ccu = (op, push, seq) => frontCcu({ frontRotaryEncoderOperation: op, frontSequenceNumberOperatingElement: seq || 0,
                frontRotaryEncoderPushButton: push || 'KEINE_BETAETIGUNG' });
            eq(drawn.embedProxies, true, 'the stand-in HMI pressed an embed proxy above');
            ccu(0);
            drawn.focus = 5;
            ccu(2);
            eq(drawn.focus, 5, 'FrontCCU stands down while the HMI drives the embed proxies');
            drawn.embedProxies = false;
            drawn.setTab('store');
            ccu(65534);
            drawn.focus = 5;
            ccu(1);
            eq(drawn.focus, 8, 'three detents over the counter\'s wrap');
            ccu(65535);
            ccu(0);
            eq(drawn.focus, 7, 'an invalid counter keeps the last valid one');
            ccu(100);
            eq(drawn.focus, 7, 'a jump past 24 detents is ignored');
            ccu(99);
            eq(drawn.focus, 6);
            drawn.focusLost = true;
            ccu(100);
            eq(drawn.focus, 6, 'nothing while an HMI popup has the focus');
            drawn.focusLost = false;
            ccu(101);
            eq(drawn.items[drawn.focus].label, 'Sources');
            ccu(102);
            ccu(103);
            reset();
            ccu(103, 'DREHGEBER_KURZ_GEDRUECKT');
            ccu(103, 'DREHGEBER_KURZ_GEDRUECKT');
            ccu(103, 'SIGNAL_UNGUELTIG', 5);
            ccu(103, 'DREHGEBER_KURZ_GEDRUECKT');
            eq({ name: drawn.top().name, id: drawn.top().id }, { name: 'app', id: 'doom' }, 'a push presses the focused tile (DOOM)');
            eq(states.length, 1, 'once while held, an invalid sample in between');
            ccu(103);
            drawn.pop();
            drawn.focus = 9;
            reset();
            ccu(103, 'DREHGEBER_KURZ_GEDRUECKT', 1);
            drawn.pop();
            drawn.focus = 9;
            ccu(103, 'DREHGEBER_KURZ_GEDRUECKT', 2);
            eq(states.filter((x) => x.indexOf('open') === 0).length, 2, 'a new sequence number while pushed is a new push');
            ccu(102);
            drawn.pop();
            drawn.focus = 5;
            drawn.controller = true;
            ccu(103);
            eq(drawn.focus, 5, 'with the controller gate the renderer\'s dial counts instead');
            drawn.controller = false;
        }
        // a tilt (the renderer's CCU with the controller gate, FrontCCU in embed without it): the focus to the nearest
        // item that way; left with nothing there closes the page, on the tabs it does nothing
        {
            drawn.setTab('store');
            const label = () => (drawn.items[drawn.focus] || {}).label;
            const tiles = drawn.items.filter((i) => i.box);
            const first = drawn.items.indexOf(tiles[0]);
            const tilt = (t) => { gpu.emit('ccu', { seq: 0, knob: 7, press: 0, tilt: t }); gpu.emit('ccu', { seq: 0, knob: 7, press: 0, tilt: 0 }); };
            drawn.ccu = null;
            drawn.focus = first;
            tilt(4);
            eq(label(), tiles[1].label, 'tilted right, the controller\'s first event: the next tile in the row');
            gpu.emit('ccu', { seq: 0, knob: 7, press: 0, tilt: 10 });
            gpu.emit('ccu', { seq: 0, knob: 7, press: 0, tilt: 15 });
            tilt(10);
            eq(label(), tiles[0].label, 'tilted left: back to the first tile, once while held, an invalid sample in between');
            tilt(11);
            eq(drawn.items.slice(0, 4).map((i) => i.label).indexOf(label()) >= 0, true, 'left of the grid: the side menu (' + label() + ')');
            tilt(10);
            eq(drawn.stack.length, 1, 'left of the side menu on the tabs: nothing');
            drawn.focus = first;
            drawn.host.act(drawn.items[first].act);
            eq(drawn.stack.length, 2, 'a tile\'s page');
            for (let k = 0; k < 8 && drawn.stack.length > 1; k++) {
                tilt(10);
            }
            eq(drawn.stack.length, 1, 'tilting left on a page ends on the tabs, as BACK does');
            if (mode === 'embed') {
                const fccu = (d) => frontCcu({ frontRotaryEncoderOperation: 7, frontSequenceNumberOperatingElement: 0,
                    frontRotaryEncoderPushButton: 'KEINE_BETAETIGUNG', frontRotaryEncoderDeflection: d });
                drawn.embedProxies = false;
                drawn.setTab('store');
                fccu('MITTELSTELLUNG');
                drawn.focus = first;
                fccu('OST_KURZ_GEDRUECKT');
                eq(label(), tiles[1].label, 'FrontCCU tilted east: the next tile');
                fccu('SIGNAL_UNGUELTIG');
                fccu('OST_KURZ_GEDRUECKT');
                eq(label(), tiles[1].label, 'held: once, an invalid sample in between');
                fccu('MITTELSTELLUNG');
                drawn.focus = 0;
                fccu(7);
                eq(label(), drawn.items[1].label, 'FrontCCU tilted south (as an ordinal): the next item down the side menu');
                const at = drawn.focus;
                ['WEST_KURZ_GEDRUECKT', 'NORD_KURZ_GEDRUECKT', 10, 1].forEach((d) => { fccu(0); fccu(d); });
                fccu(0);
                eq([drawn.focus, drawn.stack.length], [at, 1], 'FrontCCU west and north: the HMI\'s (BACK, its header menu), not the Store\'s');
            }
        }
        // the deploy tool's safe mode: Leave safe mode on Store after the side menu; a press asks the updater to leave it
        drawn.setTab('store');
        const safe = Object.assign({}, st, { safeMode: { at: '2026-11-09T10:00:00Z', reason: 'test' } });
        app._client.emit('state', safe);
        eq([drawn.items[4].label, lastText(proxy(1, 4)), drawn.items.some((i) => i.label === 'Restart now')], ['Leave safe mode', 'Leave safe mode', false],
            'safe mode: Leave safe mode after the side menu, in Restart now\'s place');
        reset();
        drawn.proxyPress(1, 4);
        eq(sent.map(secretless), [{ op: 'safe-mode-off' }], 'safe mode: Leave safe mode sends safe-mode-off');
        eq(sent[0].secret, 'deadbeef', 'with the secret');
        app._client.emit('state', Object.assign({}, safe, { busy: { id: 'doom', op: 'install', phase: 'download' } }));
        eq(drawn.items.some((i) => i.label === 'Leave safe mode'), false, 'safe mode: Leave safe mode hidden while an install runs');
        app._client.emit('state', st);
        eq(drawn.items.some((i) => i.label === 'Leave safe mode'), false, 'out of safe mode: no Leave safe mode');
        // Installed puts what runs or waits first; while the focus is on a row the rows stay where they are, so it stays on its row
        const inst = (doom) => Object.assign({}, st, { components: [
            comp({ id: 'alpha', title: 'Alpha', version: '1.0.0', installed: '1.0.0', status: 'installed' }),
            comp({ id: 'beta', title: 'Beta', version: '1.0.0', installed: '1.0.0', status: 'installed' }),
            comp(Object.assign({ id: 'doom', title: 'DOOM', version: '1.0.1', installed: '1.0.1', status: 'installed', pendingReboot: true }, doom))] });
        const done = { pendingReboot: false };
        const rows = () => drawn.items.map((i) => i.label).filter((l) => ['Alpha', 'Beta', 'DOOM'].indexOf(l) >= 0);
        const focused = () => (drawn.items[drawn.focus] || {}).label;
        drawn.setTab('installed');
        drawn.focus = 0;
        app._client.emit('state', inst({}));
        eq(rows(), ['DOOM', 'Alpha', 'Beta'], 'a restart pending first');
        eq(drawn.items.map((i) => i.label).slice(4, 5), ['Restart now'], 'a restart pending: Restart now');
        app._client.emit('state', inst(done));
        eq([rows(), focused()], [['Alpha', 'Beta', 'DOOM'], 'Store'], 'the focus on the side menu: restarted, DOOM last');
        eq(drawn.items.some((i) => i.label === 'Restart now'), false, 'the focus on the side menu: restarted, no Restart now');
        app._client.emit('state', inst({}));
        // the HMI's focus on Beta's proxy
        const beta = drawn.items.findIndex((i) => i.label === 'Beta');
        app._components[proxy(1, beta)].emit('focus', { value: true });
        app._client.emit('state', inst(done));
        eq([rows(), focused()], [['DOOM', 'Alpha', 'Beta'], 'Beta'], 'the focus on a row: the rows stay, the focus on Beta');
        eq(drawn.items.some((i) => i.label === 'Restart now'), true, 'the focus on a row: Restart now stays as drawn');
        app._client.emit('state', Object.assign(inst(done), { components: inst(done).components.concat([
            comp({ id: 'gamma', title: 'Gamma', version: '1.0.0', installed: '1.0.0', status: 'installed' })]) }));
        eq(drawn.items.map((i) => i.label).filter((l) => ['Alpha', 'Beta', 'DOOM', 'Gamma'].indexOf(l) >= 0), ['DOOM', 'Alpha', 'Beta', 'Gamma'],
            'a row installed meanwhile: after them');
        // a page opened from a row comes back to it
        const all4 = (o) => Object.assign(inst(o), { components: inst(o).components.concat([
            comp({ id: 'gamma', title: 'Gamma', version: '1.0.0', installed: '1.0.0', status: 'installed' })]) });
        app._client.emit('state', all4({}));
        const doomAt = drawn.items.findIndex((i) => i.label === 'DOOM');
        app._components[proxy(1, doomAt)].emit('focus', { value: true });
        drawn.proxyPress(1, doomAt);
        eq([drawn.top().name, drawn.top().id], ['app', 'doom'], 'DOOM\'s page');
        app._client.emit('state', all4(done));
        drawn.pop();
        eq([rows(), focused()], [['DOOM', 'Alpha', 'Beta'], 'DOOM'], 'back: the rows as they were, the focus on DOOM');
        // a drag from a row: the rows stay through it and after it, until the focus moves
        const box = drawn.items[drawn.focus];
        gpu.emit('touch', 'down', box.x + 40, box.y + 20);
        gpu.emit('touch', 'move', box.x + 40, box.y + 60);
        eq([drawn.focus, drawn._model().held && drawn._model().held.apps.slice(0, 3)], [-1, ['doom', 'alpha', 'beta']], 'a drag: the rows held');
        gpu.emit('touch', 'up', box.x + 40, box.y + 60);
        drawn.render();
        eq(rows(), ['DOOM', 'Alpha', 'Beta'], 'after the drag: as they were');
        app._components[proxy(1, 0)].emit('focus', { value: true });
        eq([rows(), focused()], [['Alpha', 'Beta', 'DOOM'], 'Store'], 'the focus off the rows: in order again');
        drawn.setTab('store');
        app._client.emit('state', st);
        // a popup over a layer page hides the layer
        if (mode === 'layer') {
            app._states[host(1)].emit('focus', { focus: false });
            eq(gpu.visible, false, 'layer: hidden under an HMI popup');
            app._states[host(1)].emit('focus', { focus: true });
            eq(gpu.visible, true);
        }
        // the renderer goes away (the Store updates it): the widget screens take over and render immediately
        reset();
        gpu.emit('close');
        return tick();
    }).then(() => {
        eq(app._ui, 'widgets');
        eq(writes.some((w) => /^storeStatus\.\d+\.Text=/.test(w)) && writes.some((w) => /^storeAppList\.rows=/.test(w)), true,
            'fallback to widget screens immediately renders RHMI widgets');
        eq(states.slice(0, 2), ['map ST_OnlineApps_Store', 'open ST_OnlineApps_Store'], 'the tile and the screen back on the widget screens');
        eq(states.slice(2).every((x) => /^close ST_OnlineApps_StoreLayer|^close ST_OnlineApps_StoreEmbed|^close ST_OnlineApps_Store[A-Z]/.test(x)), true,
            'the drawn screens\' states closed');
        eq(gpu.visible, false);
        // the renderer back, then shutting down with a page open: the connection ends, the screens stay
        gpu.emit('ready', { w: 1920, h: 720 }, { version: 1, modes: ['layer', 'embed'], embedBox: { x: 104, y: 88, w: 1796, h: 632 },
            appArea: { x: 108, y: 82, w: 1790, h: 638 }, controller: false });
        return tick();
    }).then(() => {
        eq(app._ui, mode, 'the drawn screens again once the renderer answers');
        drawn.stack.push({ name: 'app', id: 'doom' });
        gpuLog.length = 0;
        drawn.close();
        eq(gpuLog, ['close'], 'close() ends the connection whatever page is open');
        eq(app._ui, mode, 'without switching to the widget screens');
    });
}

function rmrf(p) {
    if (fs.lstatSync(p).isDirectory()) {
        fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n)));
        fs.rmdirSync(p);
    } else {
        fs.unlinkSync(p);
    }
}

/* The temp folder, and the QR files the app wrote (src/store.js qrDir). */
function cleanUp() {
    rmrf(repo);
    const qr = path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), `robertn_store_qr_${process.getuid()}`);
    try {
        fs.readdirSync(qr).filter((n) => n.indexOf('qr_') === 0).forEach((n) => fs.unlinkSync(path.join(qr, n)));
    } catch (e) {
        /* none written */
    }
}

/* the Store's timing line: only while mgu-render's stats-log exists, and only from the second after it appeared */
function runTiming() {
    const { Timing } = require(path.join(SRC, 'store_drawn.js'));
    const file = path.join(ROOT, 'stats-log');
    const out = path.join(ROOT, 'store-stats.log');
    const traceOut = path.join(ROOT, 'store-trace.log');
    const lines = [];
    const t = new Timing(file, out, traceOut);
    const traced = () => { try { return fs.readFileSync(traceOut, 'utf8').split('\n').filter(Boolean); } catch (e) { return []; } };
    const read = () => { lines.length = 0; try { lines.push(...fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)); } catch (e) { /* none yet */ } };
    const second = () => new Promise((r) => { t._second(); setTimeout(() => { read(); r(); }, 50); });
    const busy = () => { Object.assign(t, { builds: 2, build: 3, buildMax: 2, model: 1, layout: 1.6, drags: 4, dragMs: 0.8, frames: 6, send: 1.2, touches: 5, touchMs: 4 }); };
    busy();
    t.trace('send', 1);
    return second().then(() => {
        eq([t.on, lines.length, traced().length], [false, 0, 0], 'no stats-log: off, nothing logged or traced');
        fs.writeFileSync(file, '');
        busy();
        return second();
    }).then(() => {
        eq([t.on, lines.length], [true, 0], 'stats-log appeared: on from the next second');
        busy();
        t.trace('build-start', 7, 'drag');
        t.trace('send', 7);
        return second();
    }).then(() => {
        eq(lines.length, 1);
        const tr = traced();
        eq([tr.length, /^\d+ S build-start 7 drag$/.test(tr[0]), /^\d+ S send 7 $/.test(tr[1]), Number(tr[1].split(' ')[0]) >= Number(tr[0].split(' ')[0])],
            [2, true, true, true], 'trace lines: monotonic microseconds, the step, its count');
        eq(/^\d{4}-\d\d-\d\dT[\d:.]+Z stats store: 2 builds avg 1\.5 ms max 2\.0 ms \(model 0\.5, layout 0\.8\), 4 drag frames avg 0\.2 ms, 6 frames sent avg 0\.2 ms, 5 touch events 4 ms, cpu \d+ %$/.test(lines[0]), true, lines[0]);
        fs.unlinkSync(file);
        busy();
        return second();
    }).then(() => {
        eq([t.on, lines.length], [false, 1], 'stats-log gone: off');
        t.close();
    });
}

/* The words follow the HMI's display language, English without a translation. */
function runLanguage() {
    const i18n = require(path.join(SRC, 'i18n.js'));
    const check = () => (last(/^storeCheck\.0\.(Text|PrimaryText)=/) || '').split('=')[1];
    const nav = () => listRow('storeNavApps', 0)[1];
    app._setupLanguage();
    app._setVisible(true);
    app._forgetWritten();
    app._client.emit('state', Object.assign({}, ST, { components: [comp({ status: 'update', version: '1.0.2' })] }));
    return tick().then(() => {
        eq(hmiContext, [OWN_CONTEXT], 'the HMI context of this iDrive only');
        eq([check(), nav()], ['Check for updates', '1 update'], 'English');
        sent.length = 0;
        displayLanguage('CHINESISCH_SIMPLE');
        return tick();
    }).then(() => {
        eq([check(), nav()], ['检查更新', '1 项更新'], 'Simplified Chinese: the widget screens follow');
        eq(sent.filter((r) => r.op === 'hello').map((r) => r.language), ['zh-CN'], 'the updater is told the language whose texts to send');
        displayLanguage('DEUTSCH');
        return tick();
    }).then(() => {
        eq([check(), nav()], ['Nach Updates suchen', '1 Update'], 'German');
        displayLanguage('KEINE_SPRACHE');
        return tick();
    }).then(() => {
        eq([check(), nav()], ['Check for updates', '1 update'], 'no language: English');
        displayLanguage('CHINESISCH_SIMPLE');
        displayLanguage(255);
        return tick();
    }).then(() => {
        eq(check(), 'Check for updates', 'an invalid value: English');
        i18n.setHmiLanguage(null);
    });
}

/* A head unit without its iDrive's HMI context, or without either: the other's language, else English. */
function runAbsentContext() {
    const i18n = require(path.join(SRC, 'i18n.js'));
    const check = () => (last(/^storeCheck\.0\.(Text|PrimaryText)=/) || '').split('=')[1];
    hmiContext.length = 0;
    displayLanguage = null;
    absent.add(OWN_CONTEXT.split(' ')[0]);
    app._setupLanguage();
    return tick().then(() => {
        eq(hmiContext, [OTHER_CONTEXT], 'the other HMI context');
        displayLanguage('CHINESISCH_SIMPLE');
        return tick();
    }).then(() => {
        eq(check(), '检查更新', 'the language follows the one HMI context');
        i18n.setHmiLanguage(null);
        app._forgetWritten();
        app._render();
        hmiContext.length = 0;
        absent.add(OTHER_CONTEXT.split(' ')[0]);
        app._setupLanguage();
        return tick();
    }).then(() => {
        eq([hmiContext.length, check()], [0, 'Check for updates'], 'no HMI context: English');
        absent.clear();
    });
}

/* The status line's time as the HMI's clock shows it: the cluster's display
 * time at start and on each change; the system's time zone without it. */
function runClusterClock() {
    const status = () => last(/storeStatus\.\d*\.?Text/).split('=')[1];
    const checkedAt = Date.now() - 60000;
    const show = (ms, status) => { const d = new Date(ms); return { displayHour: d.getUTCHours(), displayMinute: d.getUTCMinutes(),
        displaySecond: d.getUTCSeconds(), displayDateDay: d.getUTCDate(), displayDateWeekDay: 'MONTAG',
        displayDateMonth: d.getUTCMonth() + 1, displayDateYear: d.getUTCFullYear(), statusDisplayClockTimeDate: status }; };
    const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`; };
    const H = 3600000;
    clusterTimeNow = show(Date.now() + 5.75 * H, 1);
    app._setVisible(true);
    app._client.emit('state', Object.assign({}, ST, { catalog: { checking: false, checkedAt } }));
    app._setupClusterClock();
    return tick().then(() => {
        eq(status(), `Up to date, checked ${hhmm(checkedAt + 5.75 * H)}`, 'the cluster time at start: UTC+5:45');
        clusterTime(show(Date.now() - 5.5 * H, 1));
        return tick();
    }).then(() => {
        eq(status(), `Up to date, checked ${hhmm(checkedAt - 5.5 * H)}`, 'a change follows: UTC-5:30');
        clusterTime(show(Date.now(), 0));
        return tick();
    }).then(() => {
        const d = new Date(checkedAt);
        eq(status(), `Up to date, checked ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
            'no valid cluster time: the system time zone');
        absent.add('de.bmw.infotainment.KombiIF');
        app._setupClusterClock();
        return tick();
    }).then(() => {
        absent.clear();
        clusterTime = null;
    });
}

/* The tile keeps the name and icon the app manager gave it: the app maps its
 * state and enables it, and never points it at the app's own bundles. */
function runEntryPoint() {
    const calls = [];
    const record = (name) => (v) => { calls.push(v === undefined ? name : `${name} ${v}`); return Promise.resolve(); };
    const description = { name: 'robertn_store', uuid: 'tile-uuid', textId: 'SID_STORE_TITLE', icon: 'store_icon.png' };
    const tile = {
        getDescription: () => description,
        init: record('init'),
        setAvailability: record('availability'),
        entryPoint: { setText: record('text'), setIcon: record('icon') }
    };
    app.appDescription = { application: { entryPoints: [description] } };
    app.getEntryPoints = () => [tile];
    states.length = 0;
    return app._registerEntryPoints().then(() => {
        eq(calls, ['init', 'availability ENABLED'], 'the tile: enabled, its name and icon left to the app manager');
        eq(states.length, 1, 'the tile opens the root screen');
        eq(app._entryUuid, 'tile-uuid', 'the tile is remembered');
    });
}

/* A tap opens the entry state; one the HMI refuses (INVALID_UUID: its
 * "Loading app..." has ended) gets the root screen opened directly. */
function runEntryOpen() {
    const rhmi = app.rhmiApplication;
    let before = null;                  // the writes made when the entry state was asked for
    const own = rhmi.openEntryState;
    rhmi.openEntryState = () => {
        states.push('open entry');
        return Promise.reject(new Error("RemoteError: 'INVALID_UUID'"));
    };
    // each tap after the Store was hidden
    const tap = (fallback) => {
        app._setVisible(false);
        states.length = 0;
        return app._onEntryPointExecute('tile-uuid', fallback);
    };
    return tap().then(() => {
        const root = app._ui === 'widgets' ? 'ST_OnlineApps_Store' : app._hosts.find((h) => h.mode === app._ui && h.depth === 1).name;
        eq(states, ['open entry', `open ${root}`], 'refused: the root screen opens directly');
        states.length = 0;
        return app._onEntryPointExecute('tile-uuid');
    }).then(() => {
        eq(states, [], 'the same tap again (as the visibility change): nothing else opens');
        rhmi.openEntryState = () => Promise.reject(new Error('timeout'));
        return tap();
    }).then(() => {
        eq(states, [], 'another failure: nothing else opens');
        rhmi.openEntryState = () => {
            states.push('open entry');
            return Promise.reject(new Error("RemoteError: 'INVALID_COMPONENTID'"));
        };
        return tap();
    }).then(() => {
        eq(states, ['open entry'], 'INVALID_COMPONENTID: nothing else opens');
        rhmi.openEntryState = () => {
            states.push('open entry');
            return Promise.reject(new Error("RemoteError: 'INVALID_UUID'"));
        };
        return tap(false);
    }).then(() => {
        eq(states, ['open entry'], 'a start without a tap: a refused entry state opens nothing');
        // the updater's state changed while the Store was hidden: the open goes out before the changes
        rhmi.openEntryState = () => {
            before = writes.length;
            return Promise.resolve();
        };
        app._setVisible(false);
        app._client.emit('state', Object.assign({}, ST, { catalog: { checking: true, checkedAt: 1 } }));
        writes.length = 0;
        return app._onEntryPointExecute('tile-uuid');
    }).then(() => {
        eq([before, writes.length > 0], [0, true], 'a re-open: the entry state opens first, then what changed is written');
        app._client.emit('state', ST);
        rhmi.openEntryState = own;
    });
}

/* The renderer answering while the tile is being mapped: the tile follows it. */
function runEntryFollows() {
    const rhmi = app.rhmiApplication;
    const own = rhmi.mapEntryState;
    const ui = app._ui;
    const other = ui === 'widgets' ? app._hosts[0].mode : 'widgets';
    const description = { name: 'robertn_store', uuid: 'tile-uuid' };
    app.getEntryPoints = () => [{ getDescription: () => description, init: () => Promise.resolve(),
        setAvailability: () => Promise.resolve() }];
    app._entryUuid = null;
    let first = true;
    rhmi.mapEntryState = (uuid, st) => {
        states.push(`map ${st.name}`);
        if (first) {
            first = false;
            app._ui = other;
        }
        return Promise.resolve();
    };
    states.length = 0;
    return app._registerEntryPoints().then(() => {
        const root = (mode) => (mode === 'widgets' ? 'ST_OnlineApps_Store' : app._hosts.find((h) => h.mode === mode && h.depth === 1).name);
        eq(states, [`map ${root(ui)}`, `map ${root(other)}`], 'the tile maps again to the screens the renderer chose');
        rhmi.mapEntryState = own;
        app._ui = ui;
    });
}

/* A tap while the tile is being remapped to other screens (_useUi): the
 * entry state opens once the remap is done. */
function runEntryAfterRemap() {
    const rhmi = app.rhmiApplication;
    const ownMap = rhmi.mapEntryState;
    const ownOpen = rhmi.openEntryState;
    const order = [];
    let mapped;
    rhmi.mapEntryState = () => { order.push('map'); return new Promise((r) => { mapped = () => { order.push('mapped'); r(); }; }); };
    rhmi.openEntryState = () => { order.push('open'); return Promise.resolve(); };
    const ui = app._ui;
    app._entryOpen = null;
    app._useUi(ui === 'widgets' ? app._hosts[0].mode : 'widgets');
    const opened = app._onEntryPointExecute('tile-uuid');
    return tick().then(() => {
        eq(order, ['map'], 'no open while the remap is under way');
        mapped();
        return opened;
    }).then(() => {
        eq(order, ['map', 'mapped', 'open'], 'the open follows the remap');
        eq(app._entryMapping, null, 'nothing under way afterwards');
        rhmi.mapEntryState = ownMap;
        rhmi.openEntryState = ownOpen;
        app._useUi(ui);
        app._entryOpen = null;
        return tick();
    });
}

run().then(runWidgetsExtra).then(runLanguage).then(runAbsentContext).then(runClusterClock).then(runEntryPoint).then(runEntryOpen).then(runEntryFollows).then(runEntryAfterRemap).then(runDrawn).then(runTiming).then(() => {
    cleanUp();
    console.log(`store: ${checks} checks pass`);
    process.exit(0);
}, (err) => {
    cleanUp();
    console.error(err);
    process.exit(1);
});
