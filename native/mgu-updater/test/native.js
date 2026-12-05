'use strict';
/**
 * The native updater for the tests, in the shape the suite has always used
 * (`new Updater(conf)`, its fields and methods): each instance is a daemon
 * of the test build (make test-target: build/test/mgu-updaterd, the shipped
 * code with go/testhooks.go) started with conf alone, that waits for calls
 * on a control socket. Reading a field asks the daemon for it; setting one
 * sets it there; a method that ends later returns a promise. The daemon gets
 * this process's environment with every call (the stand-in deploy tool and
 * the timings read it). Every daemon is stopped when this process exits.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'build', 'test', 'mgu-updaterd');
const daemons = [];
// the phone page the tests put in (_setWeb): a stand-in object, or the real web.js (null: none set)
const realWeb = fs.existsSync(path.join(ROOT, 'js', 'web.js')) ? require('../js/web') : null;
let webStub = null;
const instances = [];

process.on('exit', () => daemons.forEach((c) => {
    try {
        c.kill('SIGKILL');
    } catch (e) { /* gone */ }
}));

function confText(conf) {
    return Object.keys(conf).filter((k) => conf[k] !== undefined && conf[k] !== null)
        .map((k) => `${k} = ${String(conf[k]).replace(/\n/g, ' ')}`).join('\n') + '\n';
}

/* An object read from the daemon whose changes, at any depth, are set there whole. */
function live(value, save) {
    if (!value || typeof value !== 'object') {
        return value;
    }
    const wrap = (o) => new Proxy(o, {
        get(t, k) {
            const v = t[k];
            return v && typeof v === 'object' ? wrap(v) : v;
        },
        set(t, k, v) {
            t[k] = v;
            save(value);
            return true;
        },
        deleteProperty(t, k) {
            delete t[k];
            save(value);
            return true;
        }
    });
    return wrap(value);
}

const FIELDS = ['origins', 'aliases', 'stored', 'usb', 'queue', 'busy', 'errors', 'rebooting', 'rebootError', 'secret', 'adopted',
    'storeTrial', 'unit', 'providers', 'nextStart', 'pending', 'previous', 'stale', 'setup', 'lost', 'own', 'ownApps', 'boot', 'guard',
    'safeMode', 'privacy', 'refreshedAt', 'iconFailed', 'webEnabled', 'uplink', 'version', 'tried', 'repairs', 'relayOnFail',
    'lastApply', 'applySeen', 'building', 'uidsPending', 'lastSentState', 'running', 'deployError', 'appmanager'];

class Updater {
    constructor(conf) {
        this._dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-'));
        fs.chmodSync(this._dir, 0o755);
        const file = path.join(this._dir, 'updater.conf');
        fs.writeFileSync(file, confText(conf));
        this._ctl = path.join(this._dir, 'ctl.sock');
        const env = Object.assign({}, process.env, { MGU_UPDATER_BASE_CONF: file, MGU_UPDATER_CONF: path.join(this._dir, 'none.conf') });
        // its log lines through console.log, where a test may be listening
        this._child = cp.spawn(BIN, ['test-serve', this._ctl], { env, stdio: ['ignore', 'pipe', 'inherit'] });
        let buf = '';
        this._child.stdout.setEncoding('utf8');
        this._child.stdout.on('data', (d) => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                console.log(buf.slice(0, nl));
                buf = buf.slice(nl + 1);
            }
        });
        daemons.push(this._child);
        cp.execFileSync('sh', ['-c', `i=0; while [ ! -S '${this._ctl}' ] && [ $i -lt 400 ]; do sleep 0.025; i=$((i+1)); done`]);
        this._conf = conf;
        this._syncUids();
        this._stubKey = null;
        this._stubCalls = 0;
        instances.push(this);
        FIELDS.forEach((f) => Object.defineProperty(this, f, {
            get: () => live(this._get(f), (v) => this._set(f, v)),
            set: (v) => this._set(f, v),
            configurable: true
        }));
    }

    /* the uids the updater picked go into conf, as the updater in this process wrote them there */
    _syncUids() {
        const picked = this._call({ get: 'conf' }).value;
        ['build', 'fetch', 'web'].forEach((r) => ['uid', 'gid'].forEach((k) => {
            const key = `${r}_${k}`;
            if (picked[key] === undefined) {
                delete this._conf[key];
            } else {
                this._conf[key] = picked[key];
            }
        }));
    }

    _req(obj) {
        return JSON.stringify(Object.assign({ env: process.env }, obj));
    }

    /* The stand-in page (_setWeb) as the daemon's: its URLs and units sent
     * when they change, the daemon's switches of it replayed on it. */
    _syncWeb() {
        if (this._syncing) {
            return;
        }
        this._syncing = true;
        try {
            const want = webStub ? JSON.stringify({ urls: webStub.urls || [], units: webStub.UNITS || [] }) : null;
            if (want !== this._stubKey) {
                this._stubKey = want;
                this._set('webStub', want && JSON.parse(want));
                this._stubCalls = 0;
            }
            if (webStub) {
                webStub.onChange = () => instances.forEach((i) => {
                    try {
                        i._call({ call: 'webStubChanged' });
                    } catch (e) { /* stopped */ }
                });
                const calls = this._call({ get: 'webStubCalls' }).value;
                calls.slice(this._stubCalls).forEach((c) => webStub.setEnabled({ web_uid: c.uid, web_gid: c.gid }, c.on, () => {}, webStub.onChange));
                this._stubCalls = calls.length;
            }
        } finally {
            this._syncing = false;
        }
    }

    _call(obj) {
        if (!obj.get) {
            this._cache = null;
            this._tickState = null;
            if (webStub || this._stubKey) {
                this._syncWeb();
            }
        }
        const out = cp.execFileSync(BIN, ['test-call', this._ctl, this._req(obj)], { encoding: 'utf8', maxBuffer: 256 << 20 });
        const r = JSON.parse(out);
        if (r.error) {
            throw new Error(r.error);
        }
        return r;
    }

    _async(obj) {
        this._cache = null;
        this._tickState = null;
        if (webStub || this._stubKey) {
            this._syncWeb();
        }
        return new Promise((resolve, reject) => {
            cp.execFile(BIN, ['test-call', this._ctl, this._req(obj)], { encoding: 'utf8', maxBuffer: 256 << 20 }, (err, out) => {
                if (err) {
                    reject(err);
                    return;
                }
                const r = JSON.parse(out);
                if (webStub || this._stubKey) {
                    this._syncWeb();
                }
                if (r.error) {
                    reject(new Error(r.error));
                } else {
                    resolve(r.value);
                }
            });
        });
    }

    /* A field as read in this turn of the event loop: one synchronous run of
     * the test reads one value, as it did of the updater in its process. */
    _get(name) {
        if (!this._cache) {
            this._cache = new Map();
            setImmediate(() => {
                this._cache = null;
            });
        }
        if (!this._cache.has(name)) {
            this._cache.set(name, this._call({ get: name }).value);
        }
        return JSON.parse(JSON.stringify(this._cache.get(name) === undefined ? null : this._cache.get(name)));
    }

    _set(name, value) {
        this._cache = null;
        this._call({ set: name, value: value === undefined ? null : value });
    }

    get conf() {
        return live(this._get('conf'), (v) => this._set('conf', v));
    }

    /* conf replaced whole: the keys it lacks go */
    set conf(v) {
        const now = this._get('conf');
        const next = Object.assign({}, v);
        Object.keys(now).forEach((k) => {
            if (!(k in next)) {
                next[k] = null;
            }
        });
        this._set('conf', next);
    }

    /* the sources as read: id -> { def, status, components, ... }; a source's
     * reader reads its artifacts in the daemon */
    get src() {
        const self = this;
        const all = this._get('src');
        const m = new Map();
        Object.keys(all).forEach((k) => {
            const rt = all[k];
            rt.reader = Object.assign({}, rt.reader, {
                artifact: (entry) => self._async({ call: 'readArtifact', args: [k, entry] }).then((r) => ({ length: r.size }))
            });
            // a field set is set there
            m.set(k, new Proxy(rt, {
                set(t, f, v) {
                    t[f] = v;
                    self._set('srcRuntime', { id: k, fields: { [f]: v } });
                    return true;
                }
            }));
        });
        return m;
    }

    /* the sources of another updater, as it read them */
    set src(m) {
        const o = {};
        m.forEach((v, k) => {
            o[k] = Object.assign({}, v, { reader: { network: !!(v.reader && v.reader.network) } });
        });
        this._set('src', o);
    }

    /* installedOf replaced: one that finds nothing installed */
    set installedOf(fn) {
        this._set('installedNone', fn('', '') === null);
    }

    /* the times the state was marked changed */
    get changedCount() {
        return this._call({ get: 'changedCount' }).value;
    }

    /* bootAt replaced: the start of the head unit as long ago as fn gives it now */
    set bootAt(fn) {
        this._set('bootAgoMs', Date.now() - fn());
    }

    get appIcons() {
        return new Set(this._get('appIcons'));
    }

    get tokens() {
        const self = this;
        return {
            all: () => self._get('tokens'),
            get: (id) => self._get('tokens').find((t) => t.id === id) || null,
            update: (id, fields) => self._call({ call: 'tokensUpdate', args: [id, fields] }),
            add: (text, fields) => self._call({ call: 'tokensAdd', args: [text, fields] }).value,
            scan: () => self._call({ call: 'tokensScan' }).value,
            text: (id) => self._call({ call: 'tokensText', args: [id] }).value,
            remove: (id) => self._call({ call: 'tokensRemove', args: [id] }),
            removeLegacy: () => self._call({ call: 'tokensRemoveLegacy' })
        };
    }

    get server() {
        return { close: () => this._call({ call: 'closeServer' }) };
    }

    get ctx() {
        const c = this._get('ctx');
        const b = c.batch;
        return { cacheDir: c.cacheDir, batch: { trees: { size: b.trees }, blobs: { size: b.blobs }, bytes: b.bytes, whole: b.whole } };
    }

    get fetcher() {
        const self = this;
        const f = this._get('fetcher');
        return new Proxy(f, {
            get(t, k) {
                if (k === 'request') {
                    return (r) => self._async({ call: 'fetchRequest', args: [{ url: r.url, name: r.name, maxBytes: r.maxBytes }] });
                }
                return t[k];
            },
            set(t, k, v) {
                if (k === 'active') {
                    self._set('fetcherActive', v);
                } else if (k === 'notBefore') {
                    self._set('fetcherNotBefore', v);
                } else {
                    throw new Error(`fetcher.${String(k)} cannot be set in the native updater`);
                }
                return true;
            }
        });
    }

    get stats() {
        const self = this;
        const s = this._get('stats');
        const out = { d: new Proxy(s.d, {
            set(t, k, v) {
                if (k !== 'day') {
                    throw new Error(`stats.d.${String(k)} cannot be set`);
                }
                self._set('statsDay', v);
                return true;
            }
        }), written: s.written, on: s.d.on, body: (info, now) => self._call({ call: 'statsBody', args: [info, now] }).value };
        // write replaced: one that fails (a full disk)
        return new Proxy(out, {
            set(t, k) {
                if (k !== 'write') {
                    throw new Error(`stats.${String(k)} cannot be set`);
                }
                self._set('statsWriteFails', true);
                return true;
            }
        });
    }

    /* The state; right after a call that gave it (a request), the one it gave, as the
     * updater in this process had no other event between the two. */
    state() {
        if (this._tickState) {
            return JSON.parse(JSON.stringify(this._tickState));
        }
        return this._call({ call: 'state' }).value;
    }

    _keepState(st) {
        this._tickState = st;
        setImmediate(() => {
            this._tickState = null;
        });
    }

    /* handle(req, reply, client): the reason a request is refused, null when
     * the state answers it, undefined when reply gets the answer later. */
    handle(req, reply) {
        const r = this._call({ call: 'handle', args: [req] });
        if (r.later) {
            if (r.ticket) {
                this._async({ call: 'reply', args: [r.ticket] }).then((m) => {
                    if (m && reply) {
                        reply(m);
                    }
                });
            }
            return undefined;
        }
        if (r.state) {
            this._keepState(r.state);
        }
        return r.value === undefined ? null : r.value;
    }

    serve() { return this._async({ call: 'serve' }); }
    run() { return this._async({ call: 'run' }); }
    check(auto, force, light) { return this._async({ call: 'check', args: [!!auto, !!force, !!light] }); }
    refresh(force) { return this._async({ call: 'refresh', args: [!!force] }); }
    checkSource(id) { return this._async({ call: 'checkSource', args: [id] }); }
    scanUsb() { return this._call({ call: 'scanUsb' }).value; }
    scanTokens() { return this._call({ call: 'scanTokens' }).value; }
    validateTokens() { return this._async({ call: 'validateTokens' }); }
    writeSecrets() { return this._async({ call: 'writeSecrets' }); }
    storeSecretGone(uid) { return this._call({ call: 'storeSecretGone', args: [uid === undefined ? null : uid] }).value; }
    reboot(tapped) {
        const r = this._call({ call: 'reboot', args: [!!tapped] });
        this._keepState(r.state);
        return r.value === undefined ? null : r.value;
    }
    watchStoreTrial() { return this._call({ call: 'watchStoreTrial' }).value; }
    watchLost() { return this._call({ call: 'watchLost' }).value; }
    watchInstalled() { return this._call({ call: 'watchInstalled' }).value; }
    watchPlaced() { return this._call({ call: 'watchPlaced' }).value; }
    readUplink() { return this._call({ call: 'readUplink' }).value; }
    freeSourceId(want, from) { return this._call({ call: 'freeSourceId', args: [want, from] }).value; }
    requiredAlone(id) { return this._call({ call: 'requiredAlone', args: [id] }).value; }
    installedStamp() { return this._call({ call: 'installedStamp' }).value; }
    installedNow() { return this._call({ call: 'installedNow' }).value; }
    repairStale() { return this._call({ call: 'repairStale' }).value; }
    repairLost() { return this._call({ call: 'repairLost' }).value; }
    takeOver() { return this._call({ call: 'takeOver' }).value; }
    takeQueue() { return this._call({ call: 'takeQueue' }).value; }
    next() { return this._call({ call: 'next' }).value; }
    changed() { return this._call({ call: 'changed' }).value; }
    keptBy(id, all, along) { return this._call({ call: 'keptBy', args: [id, along] }).value || null; }
    undoTo(id) { return this._call({ call: 'undoTo', args: [id] }).value || null; }
    pruneIcons() { return this._call({ call: 'pruneIcons' }).value; }
    fetchIcons(id) { return this._async({ call: 'fetchIcons', args: [typeof id === 'string' ? id : id.def.id] }); }
    iconFile(source, entry) { return this._call({ call: 'iconFile', args: [source, entry] }).value; }
    installedIcon(id) { return this._call({ call: 'installedIcon', args: [id] }).value || null; }
    requirementMet(dep, min) { return this._call({ call: 'requirementMet', args: [dep, min] }).value; }
    statsInfo() { return this._call({ call: 'statsInfo' }).value; }
    ping() { return this._async({ call: 'ping' }); }
    /* a promise of the usage ping under way, if one is */
    get pinging() { return this._async({ call: 'pinged' }); }
    setProxy(url) { return this._call({ call: 'setProxy', args: [url] }).value; }
    setWeb(on) { return this._call({ call: 'setWeb', args: [!!on] }).value; }
    resolved() {
        const r = this._call({ call: 'resolved' }).value;
        const m = new Map();
        r.order.forEach((k) => m.set(k, r.rows[k]));
        return m;
    }
    /* the deploy tool's and app-privacy's answers, as kept: [status, { state, files }] */
    answers(force) { return this._async({ call: 'answers', args: [!!force] }); }
    /* offersState(rows) of the updater with just these sources: [{ def, status, failed, offers }] */
    offersScenario(sources, rows) { return this._call({ call: 'offersScenario', args: [sources, rows] }).value; }
    saveSources(list) {
        const r = this._call({ call: 'saveSources', args: [list] }).value;
        if (r && r.error) {
            throw new Error(r.error);
        }
    }
    sourceAdd(req, want) { return this._call({ call: 'sourceAdd', args: [req, want || ''] }).value; }
    sourceRemove(id) { return this._call({ call: 'sourceRemove', args: [id] }).value; }
    commitTrial(trial) { return this._call({ call: 'commitTrial', args: [trial] }).value; }
    armStoreTrial() { return this._call({ call: 'armStoreTrial' }).value; }
    startStoreTrial(version, auto) { return this._call({ call: 'startStoreTrial', args: [version, !!auto] }).value; }
    hello(req) { return this._call({ call: 'hello', args: [req] }).value; }
    tokensChanged() { return this._call({ call: 'tokensChanged' }).value; }
    addRuntime(def) { this._call({ call: 'addRuntime', args: [def] }); }
    storeHello(req) { return this._call({ call: 'storeHello', args: [req] }).value; }
    providerIds(cap) { return this._call({ call: 'providerIds', args: [cap] }).value; }
    cacheFile(id) { return this._call({ call: 'cacheFile', args: [id] }).value; }
    checkedFile(id) { return this._call({ call: 'checkedFile', args: [id] }).value; }
    checkUids() {
        return this._async({ call: 'checkUids' }).then((v) => {
            this._syncUids();
            return v;
        });
    }
    install(item) { return this._async({ call: 'install', args: [item] }); }
    uninstall(item) { return this._async({ call: 'uninstall', args: [item] }); }
    rollback(item) { return this._async({ call: 'rollback', args: [item] }); }
    setUpTool(item) { return this._async({ call: 'setUpTool', args: [item] }); }
    restore(item) { return this._async({ call: 'restore', args: [item] }); }
    adopt() { return this._async({ call: 'adopt' }); }
    request(id, auto) { const v = this._call({ call: 'request', args: [id, !!auto] }).value; return v === undefined ? null : v; }
    requestUninstall(id, tools) { const v = this._call({ call: 'requestUninstall', args: [id, tools === undefined ? null : tools] }).value; return v === undefined ? null : v; }
    requestRollback(id) { const v = this._call({ call: 'requestRollback', args: [id] }).value; return v === undefined ? null : v; }
    requestSetup(id) { const v = this._call({ call: 'requestSetup', args: [id] }).value; return v === undefined ? null : v; }
    enqueue(item) { return this._call({ call: 'enqueue', args: [item] }).value || null; }
    deployTool(args) { return this._async({ call: 'deployTool', args: [args] }); }
    installPlan(id) { return this._call({ call: 'installPlan', args: [id] }).value; }
    online(ms) { return this._async({ call: 'online', args: [ms] }); }
    leaveSafeMode() { const v = this._call({ call: 'leaveSafeMode' }).value; return v === undefined ? null : v; }
    noteHiddenTiles(b) { return this._call({ call: 'noteHiddenTiles', args: [b === undefined ? null : b] }).value; }
    putAside(id) { return this._call({ call: 'putAside', args: [id] }).value; }
    applyError(id) { return this._call({ call: 'applyError', args: [id] }).value; }
    verifyError(id) { return this._call({ call: 'verifyError', args: [id] }).value || null; }
    placed(id, kind) { return this._call({ call: 'placed', args: [id, kind] }).value; }
    uplinkRequest(req, reply) {
        const r = this._call({ call: 'uplinkRequest', args: [req] });
        if (r.reply) {
            setImmediate(() => reply(r.reply));
            return undefined;
        }
        return r.value;
    }
    /* until nothing is under way: no install or queue, no check or source read */
    idle(ms) { return this._async({ call: 'idle', args: [ms || 60000] }); }
    get pid() { return this._call({ call: 'pid' }).value; }
    stop() {
        try {
            this._child.kill('SIGKILL');
        } catch (e) { /* gone */ }
    }
}

/* updater.conf, then the unit's overrides (MGU_UPDATER_CONF). */
function loadConf() {
    const read = (file, into) => {
        if (!fs.existsSync(file)) {
            return into;
        }
        fs.readFileSync(file, 'utf8').split('\n').forEach((line) => {
            const m = /^\s*([a-z_]+)\s*=\s*(.*?)\s*$/.exec(line);
            if (m && line.trim()[0] !== '#') {
                into[m[1]] = m[2];
            }
        });
        return into;
    };
    const conf = read(path.join(ROOT, 'updater.conf'), {});
    return read(process.env.MGU_UPDATER_CONF || conf.local_conf || '/var/opt/mgu-updater/updater.local.conf', conf);
}

/* The phone page every updater uses from now: a stand-in, or the real one (web.js). */
function setWeb(w) {
    webStub = w && w !== realWeb ? w : null;
    if (webStub) {
        // its URLs set later go to the daemons at once, as the updater in this process read them
        let urls = webStub.urls;
        Object.defineProperty(webStub, 'urls', { configurable: true, enumerable: true, get: () => urls, set: (v) => {
            urls = v;
            instances.forEach((i) => i._syncWeb());
        } });
    }
    instances.forEach((i) => i._syncWeb());
}

/* A GitHub repo's source id: <owner>_<repo>, lowercased, any other character an id has not as -. */
function repoId(repo) {
    return String(repo).toLowerCase().replace('/', '_').replace(/[^a-z0-9_-]/g, '-');
}

/* A child of the test build whose stdout is JSON lines: each to onLine. */
function lines(args, onLine) {
    const c = cp.spawn(BIN, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            onLine(JSON.parse(buf.slice(0, nl)));
            buf = buf.slice(nl + 1);
        }
    });
    return c;
}

/* runBuild({ conf, entry, files, donor, log }): the package the build made */
function runBuild(o) {
    return new Promise((resolve, reject) => {
        const files = (o.files || []).map((f) => ({ name: f.name, data: Buffer.from(f.data).toString('base64'), mode: f.mode }));
        const c = lines(['test-build', JSON.stringify({ conf: o.conf, entry: o.entry, files, donor: o.donor || '' })], (m) => {
            if (m.log !== undefined) {
                (o.log || (() => {}))(m.log);
            } else if (m.error !== undefined) {
                reject(new Error(m.error));
            } else {
                resolve(Buffer.from(m.data, 'base64'));
            }
        });
        c.stdin.end();
    });
}

/* cleanBuilds(conf): the build folders an earlier run left removed */
function cleanBuilds(conf) {
    cp.execFileSync(BIN, ['test-clean-builds', JSON.stringify(conf)]);
    return Promise.resolve();
}

/* startProxy(conf, lease, log, id): a build's proxy: { url, stop() } */
function startProxy(conf, lease, log, id) {
    return new Promise((resolve, reject) => {
        const c = lines(['test-proxy', JSON.stringify({ conf, lease, id })], (m) => {
            if (m.log !== undefined) {
                log(m.log);
            } else if (m.error !== undefined) {
                reject(new Error(m.error));
            } else {
                resolve({ url: m.url, stop: () => c.stdin.end() });
            }
        });
    });
}

/* The source library's functions of the native updater (test-lib). */
function call(name, args) {
    const r = JSON.parse(cp.execFileSync(BIN, ['test-lib', name, JSON.stringify(args)], { encoding: 'utf8', maxBuffer: 64 << 20 }));
    if (r.error !== undefined) {
        throw new Error(r.error);
    }
    return r.value === undefined ? null : r.value;
}
const lib = {
    contentOf: (tree, spec) => call('contentOf', [tree, spec]),
    contentThen: (tree, spec) => call('contentThen', [tree, spec]),
    contentSpec: (rc, script) => call('contentSpec', [JSON.stringify(rc), script === undefined ? null : script]),
    /* repoCatalog(files { rel: text }, commit, revision, tree) */
    repoCatalog: (files, commit, revision, tree) => new Promise((resolve) => resolve(call('repoCatalog', [files, commit, revision, tree]))),
    serviceUnit: (entry) => call('serviceUnit', [entry]),
    preloadFiles: (entry) => call('preloadFiles', [entry])
};

module.exports = { Updater, loadConf, repoId, BIN, runBuild, cleanBuilds, startProxy, lib, _setWeb: setWeb };
