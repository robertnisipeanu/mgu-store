'use strict';
/**
 * mgu-updater: installs, updates and removes apps and head-unit tools from
 * its sources, and serves the Store app and the phone page. Node 8, as root.
 *
 *   node updater.js daemon              the service (started by the mgu-updater supervisor)
 *   node updater.js status [--json]     installed versions against the sources
 *   node updater.js check               read every source now
 *   node updater.js install <id>        install <id>, or update it to its source's version
 *
 * The daemon reads its sources (sources.json, USB media; sources.js),
 * compares what they list with what is installed (apps: MainApp's
 * registry; tools: /var/opt/<id>/current/component.json), downloads through
 * an unprivileged child (fetch.js), builds what a repo builds on the unit
 * (build.js) and installs with the deploy tool's `install --artifact`, the
 * same path every install takes. Updating itself, it hands over to the new
 * version through the supervisor, which returns to the previous one if the
 * new one does not come up (README.md). On the Store's request it restarts
 * the head unit with the `reboot` command.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const util = require('util');
const { URL } = require('url');
const catalogLib = require('./catalog');
const sourcesLib = require('./sources');
const { DeviceLogin } = require('./login');
const { Tokens, TOKEN } = require('./tokens');
const { Codes, MAX: CODES_MAX } = require('./codes');
const { runBuild, cleanBuilds } = require('./build');
const { ServiceUids, retireOld } = require('./uids');
const { UpdaterClient } = require('./client');
const tunnel = require('./tunnel');
const { Stats } = require('./stats');

const ID = catalogLib.ID;

const HERE = __dirname;
const SELF = 'mgu-updater';
// the tools the Store's setup installs: the updater never removes them (the computer's uninstall does)
const STORE_TOOLS = ['mgu-deploy', 'app-privacy', 'mgu-updater', 'mgu-python', 'mgu-render', 'mgu-uplink'];
// the deploy tool's exit status when its MainApp guard stopped the run: what it changed stays
const GUARD_STOPPED = 3;
const HANDOVER_EXIT = 75;
// How long a version on trial keeps trying to reach the catalog. The last
// attempt, its refresh and the deploy tool's answer take up to about 3 min
// more, within the supervisor's TRIAL_S (360 s, bin/mgu-updater).
const TRIAL_WAIT_MS = Number(process.env.MGU_UPDATER_TRIAL_WAIT_MS || 120000);
// A restart the unit has not carried out by then is reported as failed.
const REBOOT_WAIT_MS = Number(process.env.MGU_UPDATER_REBOOT_WAIT_MS || 180000);
// The limits on restarts the updater asks for without someone's tap
// (README.md, "Restarting the head unit"): none before the unit has been up REBOOT_MIN_UPTIME_S, so one
// asked for at every start cannot restart it in a loop; at most one per
// REBOOT_SPACING_MS and REBOOT_HOUR_MAX an hour, kept across restarts in
// state_dir/reboots.json.
const REBOOT_MIN_UPTIME_S = Number(process.env.MGU_UPDATER_REBOOT_MIN_UPTIME_S || 240);
const REBOOT_SPACING_MS = 10 * 60 * 1000;
const REBOOT_HOUR_MAX = 3;
const HOUR_MS = 60 * 60 * 1000;
// a check the updater starts itself asks the deploy tool again only when its last answer is older
const REFRESH_FRESH_MS = 120000;
// the head unit's uptime before which the updater's first ask of the deploy tool waits: the start of the unit has settled
const BOOT_SETTLED_S = 60;
// how long a new connection's state waits for the client's hello, which names the language of its texts
const HELLO_WAIT_MS = 1000;
// how long after the start that put an app in place (iDrive 8) MainApp may take to list it
const PLACED_GRACE_MS = 5 * 60 * 1000;
// A Store this new or newer says hello when it connects; its update stands once it has (storeTrial).
const STORE_HELLO_SINCE = '0.9.14';
// A Store this new or newer sends the secret with its restart request; while
// an older one is installed, a restart is asked for without it.
const STORE_REBOOT_SECRET_SINCE = '0.9.16';
// How long a started Store has to say hello before its update counts as failed.
const STORE_HELLO_MS = Number(process.env.MGU_UPDATER_STORE_HELLO_MS || 120000);
// The uplink takes up a new fetch uid within its 5 s rescan of uids.d.
const UPLINK_RESCAN_MS = Number(process.env.MGU_UPDATER_UPLINK_RESCAN_MS || 6000);

/* ---- configuration ------------------------------------------------------ */

function readConf(file, into) {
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
}

/* The install page of the GitHub App at url (https://github.com/apps/<slug>), or null. */
function appInstall(url) {
    const m = /^(https:\/\/[^/\s?#]+\/apps\/[A-Za-z0-9-]+)\/?$/.exec(String(url || '').trim());
    return m ? { installUrl: `${m[1]}/installations/new` } : null;
}

/* The unit's own overrides (updater.local.conf). */
function localConfFile(conf) {
    return process.env.MGU_UPDATER_CONF || conf.local_conf || '/var/opt/mgu-updater/updater.local.conf';
}

/* Sets key = value in file (removed when value is empty), the rest kept;
 * root's alone, as it can hold a proxy's password, and on disk before it
 * returns. */
function setLocalConf(file, key, value) {
    let lines = [];
    try {
        lines = fs.readFileSync(file, 'utf8').split('\n');
    } catch (e) { /* none yet */ }
    lines = lines.filter((l) => !(new RegExp(`^\\s*${key}\\s*=`).test(l)));
    while (lines.length && !lines[lines.length - 1].trim()) {
        lines.pop();
    }
    if (value) {
        lines.push(`${key} = ${value}`);
    }
    mkdirp(path.dirname(file), 0o755);
    const tmp = `${file}.tmp`;
    rmIfThere(tmp);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
        fs.writeSync(fd, lines.length ? `${lines.join('\n')}\n` : '');
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
}

/* What the state shows of the proxy setting: { on, kind, address (host:port),
 * auth (it has a user name or password), error }; never the user name or
 * password. error: the setting's fault, else the last download's failure
 * at the proxy until one gets through. */
function proxyState(text, lastError) {
    if (!text) {
        return { on: false, kind: null, address: null, auth: false, error: null };
    }
    try {
        const p = tunnel.parse(text);
        return { on: true, kind: p.kind, address: p.label, auth: !!(p.user || p.pass), error: lastError || null };
    } catch (e) {
        return { on: true, kind: null, address: null, auth: false, error: `proxy setting: ${e.message}` };
    }
}

/* updater.conf next to this file (in the repo: one folder up), then the
 * unit's own overrides. */
function loadConf() {
    const own = path.join(HERE, 'updater.conf');
    const file = fs.existsSync(own) ? own : path.join(HERE, '..', 'updater.conf');
    const conf = readConf(file, {});
    readConf(localConfFile(conf), conf);
    // relative paths in either file are relative to updater.conf
    ['ca_file'].forEach((k) => {
        if (conf[k]) {
            conf[k] = path.resolve(path.dirname(file), conf[k]);
        }
    });
    return conf;
}

function selfComponent() {
    try {
        return JSON.parse(fs.readFileSync(path.join(HERE, 'component.json'), 'utf8'));
    } catch (e) {
        return {};
    }
}

function selfVersion() {
    return selfComponent().version || 'dev';
}

/* ---- log file ------------------------------------------------------------ */

/* The daemon's journal is root's alone. Every line it logs also goes to
 * log_file with its time, readable by others, for diagnostics that read
 * up to about 192 KiB from a file's start, so the file is renamed to
 * <log_file>.1 past 128 KiB. /tmp is everyone's: the
 * file is opened without following a link or blocking on a FIFO and used
 * only while it is root's own regular file; anything else at that name but
 * a folder is removed first (a folder there leaves the journal alone). */
const LOG_MAX_BYTES = 128 * 1024;

function fileLog(file) {
    let fd = null;
    let bytes = 0;
    const own = (st) => st.isFile() && st.uid === process.getuid() && st.nlink === 1;
    const open = () => {
        let st = null;
        try {
            st = fs.lstatSync(file);
        } catch (e) { /* none yet */ }
        if (st && !own(st)) {
            fs.unlinkSync(file);
        }
        const umask = process.umask(0o022);
        try {
            // O_NONBLOCK: a FIFO put there fails the open instead of blocking it
            fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
                fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o644);
        } finally {
            process.umask(umask);
        }
        st = fs.fstatSync(fd);
        if (!own(st)) {
            fs.closeSync(fd);
            fd = null;
            throw new Error(`${file} is not root's own file`);
        }
        bytes = st.size;
    };
    return (line) => {
        try {
            if (fd === null) {
                open();
            }
            if (bytes > LOG_MAX_BYTES) {
                try {
                    fs.renameSync(file, `${file}.1`);
                    fs.closeSync(fd);
                    fd = null;
                    open();
                } catch (e) {
                    if (fd === null) {
                        throw e; // renamed, not reopened: the next line opens it
                    }
                    // something at <log_file>.1 that a file cannot replace: start the file over
                    fs.ftruncateSync(fd, 0);
                    bytes = 0;
                }
            }
            const text = `${new Date().toISOString()} ${line}\n`;
            fs.writeSync(fd, text);
            bytes += Buffer.byteLength(text);
        } catch (e) {
            if (fd !== null) {
                try { fs.closeSync(fd); } catch (e2) { /* gone */ }
            }
            fd = null; // the next line tries again
        }
    };
}

/* console.log and console.error, each line also to log_file */
function logToFile(file) {
    if (!file) {
        return;
    }
    const write = fileLog(file);
    ['log', 'error'].forEach((k) => {
        const orig = console[k].bind(console);
        console[k] = (...args) => {
            orig(...args);
            util.format(...args).split('\n').forEach(write);
        };
    });
}

/* ---- small helpers (Node 8) --------------------------------------------- */

/* Creates dir with mode, and any missing parents 0755. */
function mkdirp(dir, mode) {
    if (fs.existsSync(dir)) {
        return;
    }
    mkdirp(path.dirname(dir), 0o755);
    fs.mkdirSync(dir, mode);
    fs.chmodSync(dir, mode);
}

function isLink(p) {
    try {
        return fs.lstatSync(p).isSymbolicLink();
    } catch (e) {
        return false;
    }
}

/* Points /var/opt/<id>/current at versions/<v> by rename, as the deploy
 * tool and the supervisor do. */
function switchCurrent(toolDir, target) {
    const tmp = path.join(toolDir, 'current.switch');
    try {
        fs.unlinkSync(tmp);
    } catch (e) { /* none left */ }
    fs.symlinkSync(target, tmp);
    fs.renameSync(tmp, path.join(toolDir, 'current'));
}

function rmIfThere(file) {
    try {
        fs.unlinkSync(file);
    } catch (e) { /* not there */ }
}

/* file replaced by rename; one that holds text already is left as it is */
function writeAtomic(file, text) {
    try {
        if (fs.readFileSync(file).equals(Buffer.from(text))) {
            return;
        }
    } catch (e) { /* not there yet */ }
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
}

/* writeAtomic, on disk before it returns: the file and its folder synced. */
function writeDurable(file, text) {
    try {
        if (fs.readFileSync(file).equals(Buffer.from(text))) {
            return;
        }
    } catch (e) { /* not there yet */ }
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o644);
    try {
        fs.writeSync(fd, text);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    const dir = fs.openSync(path.dirname(file), 'r');
    try {
        fs.fsyncSync(dir);
    } finally {
        fs.closeSync(dir);
    }
}

/* Seconds since this start of the head unit, or null when unknown. */
function uptimeS(conf) {
    try {
        const s = Number(fs.readFileSync(path.join(conf.proc || '/proc', 'uptime'), 'utf8').split(' ')[0]);
        return Number.isFinite(s) ? s : null;
    } catch (e) {
        return null;
    }
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// a language code a client's hello may name (the catalog texts' keys: de, pt-BR, zh-TW)
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/* What a client's hello says: the language of its texts, and whether it takes a download's progress on its own. */
function saidOf(req) {
    return { language: typeof req.language === 'string' && LANGUAGE.test(req.language) ? req.language : null, progress: req.progress === true };
}

/* st with each component's texts cut to language and its base language
 * (pt for pt-BR), null where it has neither; st itself without a language. */
function textsIn(st, language) {
    if (!language) {
        return st;
    }
    const keys = [language, language.split('-')[0]];
    const cut = (c) => {
        if (!c.texts) {
            return c;
        }
        const texts = keys.filter((k) => Object.prototype.hasOwnProperty.call(c.texts, k))
            .reduce((o, k) => Object.assign(o, { [k]: c.texts[k] }), {});
        return Object.assign({}, c, { texts: Object.keys(texts).length ? texts : null });
    };
    return Object.assign({}, st, { components: st.components.map(cut) }, st.offers ? { offers: st.offers.map(cut) } : {});
}

/* A listing's kept answers to its source's codes: by code id, nothing else. */
function answersKept(a) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
        return null;
    }
    return Object.keys(a).filter((id) => /^[0-9a-f]{8}$/.test(id) && a[id] && typeof a[id].ok === 'boolean')
        .reduce((o, id) => Object.assign(o, { [id]: { ok: a[id].ok, status: typeof a[id].status === 'string' ? a[id].status : null } }), {});
}

/* Which of several sources' offers of one id shows (smaller first): one
 * for this head unit, one with a status (its owner has a code for it), one
 * from a source whose last finished read did not fail (no internet is no
 * failure), one from an https source (codes can be added there), then the
 * sources' order. */
function offerRank(o, def, rt, unitHmi, order) {
    return [catalogLib.compat(o.mguHmi, unitHmi) === 'no' ? 1 : 0, o.status ? 0 : 1, rt.failed ? 1 : 0, def.type === 'https' ? 0 : 1, order];
}

function compareRank(a, b) {
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) {
            return a[i] - b[i];
        }
    }
    return 0;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function groupId(name) {
    if (/^\d+$/.test(name)) {
        return Number(name);
    }
    const line = fs.readFileSync('/etc/group', 'utf8').split('\n').find((l) => l.split(':')[0] === name);
    if (!line) {
        throw new Error(`no group ${name}`);
    }
    return Number(line.split(':')[2]);
}

/* ---- what is installed -------------------------------------------------- */

/* A small file of an app's own tree (at most max bytes), read without following a link. */
function readAppFile(file, max) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > max) {
            throw new Error(`${file}: not a small file`);
        }
        const buf = Buffer.alloc(st.size);
        let off = 0;
        while (off < st.size) {
            const n = fs.readSync(fd, buf, off, st.size - off, off);
            if (!n) {
                break;
            }
            off += n;
        }
        return off === st.size ? buf : buf.slice(0, off);
    } finally {
        fs.closeSync(fd);
    }
}

function readAppJson(file) {
    return JSON.parse(readAppFile(file, 262144).toString('utf8'));
}

/* The en_GB text of an installed app's first entry point, or null. */
function appTitle(home) {
    try {
        // MainApp keeps an installed app's RHMI in its home, the texts as strings/<language>.json
        const app = readAppJson(path.join(home, 'rhmiData', 'application.json')).application;
        const textId = app.entryPoints && app.entryPoints[0] && app.entryPoints[0].textId;
        const text = textId && readAppJson(path.join(home, 'rhmiData', 'strings', 'en_GB.json'))[textId];
        return typeof text === 'string' && text ? text : null;
    } catch (e) {
        return null;
    }
}

/* An app's home, from the uid MainApp's registry names for it; throws without one. */
function appHome(conf, id) {
    const entry = readJson(path.join(conf.oap_root, `oap_${conf.mainapp_uid}`, 'data', 'apps', `${id}.json`));
    return path.join(conf.oap_root, `oap_${entry.userId}`);
}

/* An app is installed when MainApp's registry names its uid and that uid's
 * source tree holds its package.json. wantTitle: also its entry point's
 * en_GB text, for a source that names none. */
function installedApp(conf, id, wantTitle) {
    try {
        const home = appHome(conf, id);
        const pkg = readAppJson(path.join(home, 'source', 'package.json'));
        if (pkg.name !== id) {
            return null;
        }
        const title = wantTitle ? appTitle(home) : null;
        return Object.assign({ id, kind: 'app', version: pkg.version }, title ? { title } : {});
    } catch (e) {
        return null;
    }
}

/* What the deploy tool installed (status --json): its tools, and the apps
 * it marked local (mguLocalOnly), not the firmware's own. */
function ownInstalled(conf, st) {
    return ((st && st.components) || []).filter((c) => c && typeof c.id === 'string' && ID.test(c.id) && (c.kind === 'tool' ||
        (c.kind === 'app' && (() => {
            try {
                const entry = readJson(path.join(conf.oap_root, `oap_${conf.mainapp_uid}`, 'data', 'apps', `${c.id}.json`));
                return readAppJson(path.join(conf.oap_root, `oap_${entry.userId}`, 'source', 'package.json')).mguLocalOnly === true;
            } catch (e) {
                return false;
            }
        })()))).map((c) => c.id);
}

function installedTool(conf, id) {
    try {
        const c = readJson(path.join(conf.tool_root, id, 'current', 'component.json'));
        return c.id === id ? Object.assign({ id, kind: 'tool', version: c.version }, typeof c.title === 'string' && c.title ? { title: c.title } : {}) : null;
    } catch (e) {
        return null;
    }
}

/* What an installed tool says is wrong, one line from its status.json
 * ({ "problem": "..." }, mgu-render's page template), else null. */
function toolProblem(conf, id) {
    try {
        const p = readJson(path.join(conf.tool_root, id, 'status.json')).problem;
        return typeof p === 'string' && p ? p.slice(0, 200) : null;
    } catch (e) {
        return null;
    }
}

/* The deploy tool's status --json, or null when it does not answer with it. */
function deployStatus(conf) {
    return new Promise((resolve) => {
        cp.execFile(conf.deploy, ['status', '--json'], { timeout: 60000, maxBuffer: 1 << 20 }, (err, stdout) => {
            try {
                resolve(err ? null : JSON.parse(stdout));
            } catch (e) {
                resolve(null);
            }
        });
    });
}

/* The deploy tool's list of components waiting for a reboot. */
function pendingReboot(conf) {
    return deployStatus(conf).then((st) => pendingOf(st));
}

/* The components the deploy tool says are not working (status --json's
 * stale), by id: { why, kept: whether it sets them up again itself, kind }. */
function staleOf(st) {
    const out = {};
    ((st && st.components) || []).forEach((c) => {
        if (c && typeof c.id === 'string' && typeof c.stale === 'string' && c.stale) {
            out[c.id] = { why: c.stale.slice(0, 200), kept: c.kept === true, kind: c.kind };
        }
    });
    return out;
}

/* The tools whose install step the deploy tool left for their next install
 * or Set up (status --json needs_setup), by id: why. */
function setupOf(st) {
    const out = {};
    ((st && st.components) || []).forEach((c) => {
        if (c && typeof c.id === 'string' && c.kind === 'tool' && typeof c.needs_setup === 'string' && c.needs_setup) {
            out[c.id] = c.needs_setup.slice(0, 200);
        }
    });
    return out;
}

/* The deploy tool's safe mode (status --json safe_mode): { at, reason }
 * while it is on, else null. */
function safeModeOf(st) {
    const s = st && st.safe_mode;
    if (!s || typeof s !== 'object') {
        return null;
    }
    return { at: typeof s.at === 'string' ? s.at : null, reason: typeof s.reason === 'string' ? s.reason.slice(0, 200) : null };
}

/* Before a restart the updater asks for: this start's boot id in the
 * deploy tool's restart-requested, so its safe mode never counts that
 * restart as a failed start (deploy/README.md, "Safe mode"). */
function markRestart(conf) {
    const dir = conf.tool_root ? path.join(conf.tool_root, 'mgu-deploy') : null;
    const boot = bootId(conf);
    if (!dir || !boot || !fs.existsSync(dir)) {
        return;
    }
    try {
        writeAtomic(path.join(dir, 'restart-requested'), `${boot}\n`);
    } catch (e) {
        console.log(`restart-requested: ${e.message}`);
    }
}

function pendingOf(st) {
    return ((st && st.pending_reboot) || []).map((p) => (p && p.id) || p);
}

/* Apps of ours MainApp's registry lost while the deploy tool keeps their
 * package (status --json lost_apps): [{ id, version, package }]. */
function lostOf(st) {
    return ((st && Array.isArray(st.lost_apps)) ? st.lost_apps : []).filter((a) => a && typeof a.id === 'string' && ID.test(a.id) &&
        catalogLib.SEMVER.test(a.version) && typeof a.package === 'string' && path.isAbsolute(a.package));
}

/* This start of the head unit's id, '' when unreadable. */
function bootId(conf) {
    try {
        return fs.readFileSync(conf.boot_id || '/proc/sys/kernel/random/boot_id', 'utf8').trim();
    } catch (e) {
        return '';
    }
}

/* iDrive 8's app changes queued for the next start, by id: 'install' or
 * 'remove' (the deploy tool's pending_reboot reasons). */
const NEXT_START = { 'installs at the next start': 'install', 'removed at the next start': 'remove' };
function nextStartOf(st) {
    const out = {};
    ((st && st.pending_reboot) || []).forEach((p) => {
        if (p && NEXT_START[p.reason]) {
            out[p.id] = NEXT_START[p.reason];
        }
    });
    return out;
}

/* What the last start applied (the deploy tool's last_apply, iDrive 8):
 * { at, failed: { <id>: { op: 'install'|'remove', why } }, installed: [ids] }. */
function lastApplyOf(st) {
    const la = st && st.last_apply;
    const failed = {};
    const installed = [];
    ((la && Array.isArray(la.results)) ? la.results : []).forEach((r) => {
        if (!r || typeof r.id !== 'string') {
            return;
        }
        const op = r.action === 'remove' ? 'remove' : 'install';
        if (!r.ok) {
            failed[r.id] = { op, why: `${op === 'remove' ? 'the removal' : 'the install'} at the start of the head unit failed` +
                `${r.error ? `: ${r.error}` : ''}` };
        } else if (op === 'install') {
            installed.push(r.id);
        }
    });
    return { at: (la && la.at) || null, failed, installed };
}

/* The version each installed component would go back to (the deploy
 * tool's rollback), by id. */
function previousOf(st) {
    const out = {};
    ((st && st.components) || []).forEach((c) => {
        if (c && typeof c.id === 'string' && typeof c.previous === 'string' && catalogLib.SEMVER.test(c.previous)) {
            out[c.id] = c.previous;
        }
    });
    return out;
}

/* The tools the last start's check found not working (the deploy tool's
 * last_verify), by id: { version, previous, rolledBack, why }. */
function lastVerifyOf(st) {
    const lv = st && st.last_verify;
    const out = {};
    ((lv && Array.isArray(lv.results)) ? lv.results : []).forEach((r) => {
        if (r && typeof r.id === 'string' && r.ok === false && typeof r.version === 'string') {
            out[r.id] = { version: r.version, previous: typeof r.previous === 'string' ? r.previous : null,
                rolledBack: r.rolledBack === true, why: String(r.error || 'its check failed') };
        }
    });
    return out;
}

/* The head unit (deploy tool's status: { hmi: "ID7"|"ID8"|null, firmware }),
 * null when the deploy tool does not say. */
function unitOf(st) {
    const u = st && st.unit;
    return u && typeof u === 'object' ? { hmi: catalogLib.HMIS.indexOf(u.hmi) >= 0 ? u.hmi : null,
        firmware: typeof u.firmware === 'string' ? u.firmware : null } : null;
}

/* The installed tools providing each capability: { <capability>: [{ id, version }, ...] }. */
function providersOf(st) {
    const out = {};
    ((st && st.components) || []).forEach((c) => {
        if (c && c.kind === 'tool' && typeof c.provides === 'string' && c.provides) {
            (out[c.provides] = out[c.provides] || []).push({ id: c.id, version: c.version });
        }
    });
    return out;
}

/* app-privacy's check: { state, files }, or null without the tool. state:
 * the patch's (native/app-privacy/INTEGRATION.md §5), patched (in effect),
 * restart-needed (patched, but the running MainApp started before the
 * bundles were written), unpatched, mismatch or unknown (the tool gave no
 * answer); files: the bundles it read. */
function privacyState(conf) {
    if (!conf.privacy_tool || !fs.existsSync(conf.privacy_tool)) {
        return Promise.resolve(null);
    }
    return new Promise((resolve) => {
        cp.execFile(process.execPath, [conf.privacy_tool, 'check', '--json'], { timeout: 60000, maxBuffer: 1 << 20 },
            (err, stdout) => {
                try {
                    const r = JSON.parse(String(stdout).trim().split('\n').pop());
                    resolve({ state: r.state === 'patched' && r.restartNeeded ? 'restart-needed' : r.state || 'unknown',
                        files: Array.isArray(r.files) && r.files.every((f) => f && typeof f.path === 'string') ? r.files.map((f) => f.path) : null });
                } catch (e) {
                    resolve({ state: 'unknown', files: null });
                }
            });
    });
}

/* ---- downloads ------------------------------------------------------------ */

/* The uplink publishes its lease while it is up; without one there is no
 * internet. With `lease` empty the system resolver and routes are used. */
function readLease(conf) {
    if (!conf.lease) {
        return { online: true, dns: [] };
    }
    try {
        const lease = readJson(conf.lease);
        return { online: true, dns: lease.dns || [] };
    } catch (e) {
        return { online: false, dns: [] };
    }
}

const CACHE_BYTES = 2 << 20;
const CACHE_ONE = 256 << 10;

// what the RAM scratch leaves free on its file system; amounts up to SCRATCH_SMALL need no df
const SCRATCH_RESERVE = 64 << 20;
const SCRATCH_SMALL = 4 << 20;
const SCRATCH_DF_MS = 5000;

function memAvailable() {
    try {
        return Number(/^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) * 1024;
    } catch (e) {
        return 0;
    }
}

/* Bytes free on the file system holding dir, or 0 when df cannot tell. */
function freeBytes(dir) {
    try {
        const f = cp.execFileSync('df', ['-Pk', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop().split(/\s+/);
        return Number(f[3]) * 1024 || 0;
    } catch (e) {
        return 0;
    }
}

/* Room in RAM (conf scratch_dir) for what the updater writes only to read
 * it back and remove it: downloads, the checked package it hands the
 * deploy tool, builds. As root the folder is a tmpfs of its own, of
 * scratch_max_bytes, so nothing written there can fill /run. take(bytes)
 * gives { dir, ram, release() }: the scratch folder while bytes fit (at most
 * scratch_max_bytes taken at once, a quarter of the memory available, and
 * free on its file system, SCRATCH_RESERVE more when that is /run's), else
 * state_dir; release() gives the room back. */
class Scratch {
    constructor(conf) {
        this.conf = conf;
        this.used = 0;
        this.own = null;
        // the last free-space reading (free)
        this.read = null;
    }

    get dir() {
        return this.conf.scratch_dir || '/run/mgu-updater/scratch';
    }

    get max() {
        return Number(this.conf.scratch_max_bytes) || 128 << 20;
    }

    /* The folder, mounted as its own tmpfs when root can; whether it is one. */
    ready() {
        mkdirp(this.dir, 0o755);
        if (this.own === null) {
            const mounted = () => {
                try {
                    return fs.readFileSync(this.conf.mounts || '/proc/mounts', 'utf8').split('\n')
                        .some((l) => l.split(' ')[1] === this.dir && l.split(' ')[2] === 'tmpfs');
                } catch (e) {
                    return false;
                }
            };
            if (process.getuid() === 0 && !mounted()) {
                try {
                    cp.execFileSync('mount', ['-t', 'tmpfs', '-o', `size=${this.max},mode=0755`, 'mgu-scratch', this.dir], { stdio: 'ignore' });
                } catch (e) {
                    console.log(`${this.dir}: not a tmpfs of its own (${e.message.split('\n')[0]}); RAM is used while /run has room`);
                }
            }
            this.own = mounted();
        }
        return this.own;
    }

    fits(bytes) {
        const total = this.used + bytes;
        if (!(bytes > 0) || total > this.max) {
            return false;
        }
        let own;
        try {
            own = this.ready();
        } catch (e) {
            return false;
        }
        if (bytes <= SCRATCH_SMALL) {
            return true;
        }
        return total <= memAvailable() / 4 && bytes <= this.free(own ? this.dir : path.dirname(this.dir)) - (own ? 0 : SCRATCH_RESERVE);
    }

    /* freeBytes(dir), read at most every SCRATCH_DF_MS: a download burst
     * takes its room from one reading, less what it has taken since. */
    free(dir) {
        const now = Date.now();
        const r = this.read;
        if (!r || r.dir !== dir || now - r.at >= SCRATCH_DF_MS || now < r.at) {
            this.read = { dir, at: now, bytes: freeBytes(dir), used: this.used };
            return this.read.bytes;
        }
        return r.bytes - Math.max(0, this.used - r.used);
    }

    take(bytes) {
        if (this.fits(bytes)) {
            this.used += bytes;
            let held = true;
            return { dir: this.dir, ram: true, release: () => {
                if (held) {
                    held = false;
                    this.used -= bytes;
                }
            } };
        }
        mkdirp(this.conf.state_dir, 0o755);
        return { dir: this.conf.state_dir, ram: false, release: () => {} };
    }
}

/* The fetch child (fetch.js serve) the downloads of a burst share, as one
 * uid: started for the first, ended FETCH_IDLE_MS after the last.
 * run(msg, onEvent, onEnd): onEvent(ev) for each of the job's events
 * until onEnd(final event); onEnd(null, error or null) when the child
 * ends first. */
const FETCH_IDLE_MS = 90000;
const ICON_PARALLEL = 4;
class FetchWorker {
    constructor(opts) {
        this.uid = opts.uid;
        this.jobs = new Map();
        this.n = 0;
        this.ended = false;
        this.idle = null;
        this.onOther = () => {};
        this.child = cp.spawn(process.execPath, [path.join(HERE, 'fetch.js'), 'serve'],
            Object.assign({ stdio: ['pipe', 'pipe', 'inherit'], cwd: '/', env: {} }, opts));
        let buf = '';
        this.child.stdout.setEncoding('utf8');
        this.child.stdout.on('data', (d) => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let ev;
                try {
                    ev = JSON.parse(line);
                } catch (e) {
                    continue;
                }
                const job = this.jobs.get(ev.id);
                if (!job) {
                    this.onOther(ev);
                } else if (!ev.retry && (ev.error || ev.removed || ((ev.done || ev.notModified) && ev.file === undefined))) {
                    this.drop(ev.id);
                    job.onEnd(ev);
                } else {
                    job.onEvent(ev);
                }
            }
        });
        const gone = (err) => {
            this.ended = true;
            clearTimeout(this.idle);
            const left = Array.from(this.jobs.values());
            this.jobs.clear();
            left.forEach((j) => j.onEnd(null, err instanceof Error ? err : null));
        };
        this.child.on('error', gone);
        this.child.on('close', gone);
        this.child.stdin.on('error', () => {});
    }

    run(msg, onEvent, onEnd) {
        const id = ++this.n;
        clearTimeout(this.idle);
        this.jobs.set(id, { onEvent, onEnd });
        this.child.stdin.write(JSON.stringify(Object.assign({ id }, msg)) + '\n');
        return id;
    }

    /* Stops waiting for job id (its events are no longer read). */
    drop(id) {
        this.jobs.delete(id);
        if (!this.jobs.size && !this.ended) {
            clearTimeout(this.idle);
            this.idle = setTimeout(() => this.end(), FETCH_IDLE_MS);
        }
    }

    end() {
        clearTimeout(this.idle);
        this.ended = true;
        this.child.stdin.end();
    }

    /* Stops the child and every job in it. */
    kill() {
        this.ended = true;
        this.child.kill('SIGKILL');
    }
}

/* Downloads run in a child as the fetch uid (FetchWorker: one for the
 * downloads close together), each into a folder of its own that root makes
 * in state_dir and hands to that uid. Root reads the result
 * only through a descriptor opened without following links and checked to
 * be a regular file of bounded size, and removes the folder's contents as
 * the fetch uid, so nothing that uid plants there leads root anywhere. */
class Fetcher {
    constructor(conf, scratch) {
        this.conf = conf;
        this.state = conf.state_dir;
        this.scratch = scratch || new Scratch(conf);
        this.ca = conf.ca_file ? fs.readFileSync(conf.ca_file, 'utf8') : null;
        // url -> { etag, body }: the answers cached() asks for again, oldest first
        this.etags = new Map();
        this.etagBytes = 0;
        // hosts whose certificate dates fetch.js has ignored, logged once each
        this.datesLogged = new Set();
        // the last download's failure at the proxy (tunnel.js), until one gets through; onProxy() on a change
        this.proxyError = null;
        this.onProxy = () => {};
    }

    noteProxy(error) {
        if (error !== this.proxyError) {
            this.proxyError = error;
            this.onProxy();
        }
    }

    datesIgnored(host, error) {
        if (!this.datesLogged.has(host)) {
            this.datesLogged.add(host);
            console.log(`fetch: ${host}: ${error} ignored; chain, signatures and host name verified (the clock may be off)`);
            if (!this.rootsCached && process.getuid() === 0) {
                this.rootsCached = true;
                try {
                    mkdirp('/run/mgu-updater', 0o755);
                    require('./certs').nodeRoots();
                } catch (e) { /* worker scans on its own */ }
            }
        }
    }

    // the conf's: a re-picked fetch uid applies to the next download
    get uid() {
        return Number(this.conf.fetch_uid);
    }

    get gid() {
        return Number(this.conf.fetch_gid);
    }

    asFetchUid(opts) {
        return process.getuid() === 0 ? Object.assign(opts, { uid: this.uid, gid: this.gid }) : opts;
    }

    /* Removes a download folder as the fetch uid; done() once it is gone, or failed to go. */
    retire(dir, done) {
        const end = done || (() => {});
        const removed = () => {
            try {
                fs.rmdirSync(dir);
            } catch (e) { /* gone, or refilled since: the next start retries */ }
            end();
        };
        const rm = () => cp.spawn('rm', ['-rf', dir], this.asFetchUid({ stdio: 'ignore' }))
            .on('error', () => end())
            .on('close', removed);
        const w = this.w;
        if (w && !w.ended && w.uid === this.asFetchUid({}).uid) {
            // a child that ends first leaves it to rm
            w.run({ remove: dir }, () => {}, (ev) => (ev ? removed() : rm()));
            return;
        }
        rm();
    }

    /* Ends the fetch child, with whatever still runs in it. */
    stop() {
        if (this.w && !this.w.ended) {
            this.w.kill();
        }
    }

    /* The fetch child for the next download: the one running, while it
     * runs as the fetch uid, else a new one. */
    worker() {
        const opts = this.asFetchUid({});
        if (!this.w || this.w.ended || this.w.uid !== opts.uid) {
            if (this.w && !this.w.ended) {
                this.w.end();
            }
            this.w = new FetchWorker(opts);
            this.w.onOther = (ev) => {
                if (ev.certDates) {
                    this.datesIgnored(ev.certDates, ev.error);
                }
            };
        }
        return this.w;
    }

    /* Download folders an earlier run left. */
    clean() {
        mkdirp(this.state, 0o755);
        [this.state, this.scratch.dir].forEach((d) => {
            try {
                fs.readdirSync(d).filter((n) => /^dl-/.test(n)).forEach((n) => this.retire(path.join(d, n)));
            } catch (e) { /* no scratch folder yet */ }
        });
    }

    /* The downloaded file's bytes: a regular file of at most maxBytes. */
    collect(file, maxBytes) {
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
            const st = fs.fstatSync(fd);
            if (!st.isFile() || st.size > maxBytes) {
                throw new Error('download is not a file of the expected size');
            }
            const buf = Buffer.alloc(st.size);
            let off = 0;
            while (off < st.size) {
                const n = fs.readSync(fd, buf, off, st.size - off, off);
                if (!n) {
                    break;
                }
                off += n;
            }
            return buf.slice(0, off);
        } finally {
            fs.closeSync(fd);
        }
    }

    /* keep: the response headers (lower case) to give as the bytes' .headers;
     * opts: { immutable, fresh } (fetch.js). The bytes' .resumed says a cut
     * download went on from where it stopped. */
    get(url, headers, name, maxBytes, onProgress, keep, opts) {
        return this.request(Object.assign({ url, headers, name, maxBytes, onProgress, keep }, opts || {}));
    }

    /* get() of several files at once, in one child: files [{ url, name,
     * maxBytes }], each with headers and opts; resolves with their bytes in
     * files' order (each with .headers, keep's, and .resumed). onProgress(i,
     * bytes, total) as file i comes, and when it is done. Fails with the
     * first file that fails. */
    getAll(files, headers, opts, onProgress, keep) {
        return this.request(Object.assign({ files, headers, onProgress, keep }, opts || {}));
    }

    /* get() for an answer that carries an ETag: asked for again with
     * If-None-Match, a 304 (unchanged; GitHub does not count it against a
     * token's rate limit) gives the body kept from before. Bodies of at most
     * CACHE_ONE are kept, CACHE_BYTES in all, the least recently used going
     * first. */
    cached(url, headers, name, maxBytes, opts) {
        const have = this.etags.get(url);
        const ask = have ? Object.assign({}, headers, { 'If-None-Match': have.etag }) : headers;
        return this.request(Object.assign({ url, headers: ask, name, maxBytes, keep: ['etag'] }, opts || {})).then((b) => {
            if (b.notModified && !have) {
                throw new Error(`${name}: 304 with nothing kept`);
            }
            const keep = b.notModified ? have : b.headers.etag && b.length <= CACHE_ONE ? { etag: b.headers.etag, body: b } : null;
            if (this.etags.get(url)) {
                this.etagBytes -= this.etags.get(url).body.length;
                this.etags.delete(url);
            }
            if (keep) {
                this.etags.set(url, keep);
                this.etagBytes += keep.body.length;
                while (this.etagBytes > CACHE_BYTES) {
                    const oldest = this.etags.keys().next().value;
                    this.etagBytes -= this.etags.get(oldest).body.length;
                    this.etags.delete(oldest);
                }
            }
            return b.notModified ? have.body : b;
        });
    }

    /* Downloads url (method GET, or POST with body); resolves with its bytes,
     * the response headers named in job.keep as their .headers. A failure
     * carries the HTTP status as err.status when the server answered. */
    /* Downloads wait for notBefore (a new fetch uid the uplink has not
     * read yet); active counts those under way. */
    request(job) {
        this.active = (this.active || 0) + 1;
        const done = () => {
            this.active--;
        };
        return new Promise((resolve) => setTimeout(resolve, Math.max(0, (this.notBefore || 0) - Date.now())))
            .then(() => this.requestNow(job))
            .then((bytes) => {
                done();
                return bytes;
            }, (err) => {
                done();
                throw err;
            });
    }

    requestNow(job) {
        const { url, headers, name, maxBytes, onProgress } = job;
        if (process.getuid() === 0 && !(this.uid > 0)) {
            return Promise.reject(new Error('no fetch uid (the log says why)'));
        }
        const lease = readLease(this.conf);
        if (!lease.online) {
            return Promise.reject(new Error('no internet (the uplink is down)'));
        }
        // in RAM when the most it may be fits there
        const most = job.files ? job.files.reduce((n, f) => n + (Number(f.maxBytes) || Infinity), 0) : Number(maxBytes) || Infinity;
        const room = this.scratch.take(most);
        const dir = path.join(room.dir, `dl-${crypto.randomBytes(6).toString('hex')}`);
        try {
            fs.mkdirSync(dir, 0o700);
        } catch (e) {
            room.release();
            return Promise.reject(e);
        }
        if (process.getuid() === 0) {
            fs.chownSync(dir, this.uid, this.gid);
        }
        const dest = path.join(dir, name || 'download');
        // a set's files by their index: names alone may repeat
        const files = job.files && job.files.map((f, i) => Object.assign({}, f, { dest: path.join(dir, String(i)) }));
        const got = files && [];
        return new Promise((resolve, reject) => {
            const w = this.worker();
            let result = null;
            let settled = false;
            let id = null;
            const settle = (err) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (err) {
                    reject(err);
                } else if (result && result.notModified) {
                    resolve(Object.assign(Buffer.alloc(0), { headers: result.headers || {}, notModified: true }));
                } else if (result && result.done && files) {
                    resolve(got);
                } else if (result && result.done && job.to) {
                    sourcesLib.copyFileHashed(dest, job.to, maxBytes).then((info) => {
                        resolve(Object.assign(info, { headers: result.headers || {}, resumed: !!result.resumed }));
                    }, reject);
                } else if (result && result.done) {
                    try {
                        resolve(Object.assign(this.collect(dest, maxBytes), { headers: result.headers || {}, resumed: !!result.resumed }));
                    } catch (e) {
                        reject(e);
                    }
                } else {
                    reject(Object.assign(new Error(result && result.error || 'download failed'),
                        result && result.status ? { status: result.status } : {}, result && result.rateLimited ? { rateLimited: true } : {},
                        result && result.tooBig ? { tooBig: true } : {}));
                }
            };
            const onEvent = (ev) => {
                if (files && ev.file !== undefined && ev.done) {
                    // read as it comes: what a later failure leaves is not needed
                    try {
                        got[ev.file] = Object.assign(this.collect(files[ev.file].dest, files[ev.file].maxBytes),
                            { headers: ev.headers || {}, resumed: !!ev.resumed });
                        if (onProgress) {
                            onProgress(ev.file, ev.bytes, ev.bytes);
                        }
                    } catch (e) {
                        // nothing more of what that uid wrote is read: the child goes, with the downloads beside it
                        result = { error: e.message };
                        w.drop(id);
                        w.kill();
                        settle();
                    }
                } else if (ev.progress !== undefined && onProgress) {
                    if (files) {
                        onProgress(ev.file, ev.progress, ev.total || null);
                    } else {
                        onProgress(ev.progress, ev.total || maxBytes || null);
                    }
                } else if (ev.retry) {
                    console.log(`fetch: ${files && ev.file !== undefined && files[ev.file] ? files[ev.file].name : name}: ${ev.error}; trying again in ${ev.after / 1000} s` +
                        `${ev.from ? ` from byte ${ev.from}` : ''}`);
                }
            };
            const onEnd = (ev, err) => {
                if (ev) {
                    result = ev;
                    if (this.conf.proxy && !job.quiet) {
                        this.noteProxy(ev.error && /^proxy /.test(ev.error) ? ev.error : ev.error ? this.proxyError : null);
                    }
                }
                settle(err);
            };
            id = w.run({ job: { url, headers, dest, maxBytes, dns: lease.dns, lease: this.conf.lease || undefined, ca: this.ca,
                method: job.method || 'GET', body: job.body, keep: job.keep || [], proxy: this.conf.proxy || undefined,
                connectMs: job.connectMs, idleMs: job.idleMs,
                immutable: !!job.immutable, fresh: !!job.fresh, gunzip: !!job.gunzip,
                files: files ? files.map((f) => ({ url: f.url, dest: f.dest, maxBytes: f.maxBytes })) : undefined, parallel: job.parallel } },
            onEvent, onEnd);
        }).then((bytes) => {
            this.retire(dir, room.release);
            return bytes;
        }, (err) => {
            this.retire(dir, room.release);
            throw err;
        });
    }
}

/* ---- the daemon ----------------------------------------------------------- */

const SELF_SOURCE_ID = 'mgu-store';

/* IterioDev's App Manager and its iPhone tether: the Store and mgu-uplink
 * replace them, so whichever source lists them, they are not installed
 * (README.md, "IterioDev's App Manager"). */
const APP_MANAGER = 'oap-appmanager';
const REPLACED = { [APP_MANAGER]: 'Replaced by Store', 'ipheth-tether': 'Replaced by mgu-uplink' };
// the origin of an app the App Manager installed from no source the updater reads
const IMPORTED = 'imported';
// the repository whose own installer (deploy/mgu-app-install.sh) the deploy tool recognises
const IDRIVE7_REPO = 'cauliflowermossgrape/idrive7-apps';

/* A GitHub repo's source id: <owner>_<repo>, lowercased, any other
 * character an id has not as - (a GitHub owner has no _). */
function repoId(repo) {
    return String(repo).toLowerCase().replace('/', '_').replace(/[^a-z0-9_-]/g, '-');
}

/* entry as it installs under id, its own id as listedId (Updater.place). */
function under(entry, id) {
    return Object.assign({}, entry, { id, listedId: entry.id, artifact: Object.assign({}, entry.artifact, { name: `${id}@${entry.version}.tgz` }) });
}
// Requests only the Store and the phone page may make (they hold the secret);
// the phone page offers no restart (web.js).
const PRIVILEGED = ['reboot', 'safe-mode-off', 'uninstall', 'rollback', 'setup', 'source-add', 'source-probe', 'source-remove', 'login-start', 'login-cancel', 'token-add', 'token-remove', 'web', 'logs',
    'code-add', 'code-remove',
    'uplink-prefer', 'usb-phone', 'wifi-enable', 'wifi-5ghz', 'wifi-scan', 'wifi-connect', 'wifi-forget', 'proxy-set', 'stats'];
// requests that change what is installed
const CHANGES = ['install', 'uninstall', 'rollback', 'setup'];

/* The uplink's requests (native/mgu-uplink ctl.sock) the Store makes through
 * the updater (README.md, "The uplink"): each one's ctl.sock request, built
 * from the Store's fields only (never the secret), or why it is refused. */
const SSID_OK = (s) => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s) <= 32;
const UPLINK_OPS = {
    'uplink-prefer': (r) => (typeof r.kind === 'string' && /^[a-z]{0,16}$/.test(r.kind) ? { op: 'prefer', kind: r.kind }
        : 'uplink-prefer needs a kind ("" for none)'),
    'wifi-enable': (r) => (typeof r.on === 'boolean' ? { op: 'wifi-enable', on: r.on } : 'wifi-enable needs on: true or false'),
    'wifi-5ghz': (r) => (typeof r.on === 'boolean' ? { op: 'wifi-5ghz', on: r.on } : 'wifi-5ghz needs on: true or false'),
    'usb-phone': (r) => (typeof r.on === 'boolean' ? { op: 'usb-phone', on: r.on } : 'usb-phone needs on: true or false'),
    'wifi-scan': () => ({ op: 'wifi-scan' }),
    'wifi-connect': (r) => (!SSID_OK(r.ssid) ? 'a network name is 1 to 32 bytes'
        // a WPA passphrase: 8 to 63 printable ASCII characters; none for a saved or an open network
        : r.psk !== undefined && r.psk !== '' && !(typeof r.psk === 'string' && /^[\x20-\x7e]{8,63}$/.test(r.psk))
            ? 'a Wi-Fi password is 8 to 63 letters, digits and symbols'
            : Object.assign({ op: 'wifi-connect', ssid: r.ssid }, r.psk ? { psk: r.psk } : {})),
    'wifi-forget': (r) => (SSID_OK(r.ssid) ? { op: 'wifi-forget', ssid: r.ssid } : 'a network name is 1 to 32 bytes')
};
const UPLINK_WAIT_MS = 12000;           // the uplink answers within its own 10 s deadline

/* The phone page (web.js, README.md "Phone page"), loaded only when enabled or requested. */
const hasWebFile = fs.existsSync(path.join(HERE, 'web.js'));
let webOverride;
let webMod;
function hasWeb() {
    return webOverride !== undefined ? !!webOverride : hasWebFile;
}
function loadWeb() {
    if (webOverride !== undefined) {
        return webOverride;
    }
    if (webMod === undefined) {
        webMod = hasWebFile ? require('./web') : null;
    }
    return webMod;
}

/* The Store's uid, from MainApp's registry, or null while it is not installed. */
function storeUid(conf) {
    try {
        const uid = readJson(path.join(conf.oap_root, `oap_${conf.mainapp_uid}`, 'data', 'apps', `${conf.store_app}.json`)).userId;
        return Number.isInteger(uid) && uid > 0 ? uid : null;
    } catch (e) {
        return null;
    }
}

/* The Store's tile shows: its registry entry's provisioning flags enable
 * and allow it (as the deploy tool reads them). */
function storeTileShows(conf) {
    try {
        const cache = readJson(path.join(conf.oap_root, `oap_${conf.mainapp_uid}`, 'data', 'apps', `${conf.store_app}.json`)).provisioningCache || {};
        return cache['-enabled'] === 'true' && cache['-allowed'] === 'true';
    } catch (e) {
        return false;
    }
}

/* The app manager runs on its own home: its data folder is there and its
 * own (it creates it at its first start after a factory reset), and node
 * runs its main.js (oap-mainapp on iDrive 7, oap-mainapp21 on iDrive 8). */
function mainappReady(conf) {
    try {
        return fs.statSync(path.join(conf.oap_root, `oap_${conf.mainapp_uid}`, 'data')).uid === Number(conf.mainapp_uid) &&
            mainappProcess(conf) !== '-';
    } catch (e) {
        return false;
    }
}

const mainappPidCache = new Map();

function probeMainapp(proc, pid) {
    try {
        const argv = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0');
        let i = 1;
        for (; i < argv.length && argv[i].charAt(0) === '-'; i++) {
            if (argv[i] === '-r' || argv[i] === '--require') {
                i++;
            }
        }
        const script = argv[i] || '';
        if (/(^|\/)node$/.test(argv[0]) && /\/oap-mainapp(21)?\/src\/main\.js$/.test(script)) {
            let start = '';
            try {
                const stat = fs.readFileSync(path.join(proc, pid, 'stat'), 'utf8');
                start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || '';
            } catch (e) { /* the cmdline alone */ }
            return `${pid}:${start}`;
        }
    } catch (e) { /* gone meanwhile */ }
    return null;
}

/* The app manager's process (node running its main.js) as "<pid>:<start
 * time>", '-' without one. Verifies the cached PID directly before scanning proc. */
function mainappProcess(conf) {
    const proc = conf.proc || '/proc';
    const cached = mainappPidCache.get(proc);
    if (cached) {
        const hit = probeMainapp(proc, cached);
        if (hit) {
            return hit;
        }
        mainappPidCache.delete(proc);
    }
    let names = [];
    try {
        names = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n));
    } catch (e) {
        return '-';
    }
    for (const pid of names) {
        const hit = probeMainapp(proc, pid);
        if (hit) {
            if (mainappPidCache.size >= 16) {
                mainappPidCache.clear();
            }
            mainappPidCache.set(proc, pid);
            return hit;
        }
    }
    return '-';
}

/* A file's stamp as the deploy tool's status inputs give it (deploy/README.md,
 * "status"): size:mtime:ctime:inode (ms) as lstat gives them, for a link
 * followed by '>' and its target's ('>-' when it leads nowhere), '-' when
 * absent; /proc/mounts the sha256 of its text. */
function inputStamp(p) {
    const one = (st) => `${st.size}:${st.mtime.getTime()}:${st.ctime.getTime()}:${st.ino}`;
    try {
        if (p === '/proc/mounts') {
            return sha256(fs.readFileSync(p)).slice(0, 16);
        }
        const st = fs.lstatSync(p);
        if (!st.isSymbolicLink()) {
            return one(st);
        }
        try {
            return `${one(st)}>${one(fs.statSync(p))}`;
        } catch (e) {
            return `${one(st)}>-`;
        }
    } catch (e) {
        return '-';
    }
}

/* A process of the Store runs: one whose command line names its home's source. */
function storeRunning(conf) {
    const uid = storeUid(conf);
    const proc = conf.proc || '/proc';
    if (!uid) {
        return false;
    }
    const mark = `/oap_${uid}/source`;
    let pids = [];
    try {
        pids = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n));
    } catch (e) {
        return false;
    }
    return pids.some((pid) => {
        try {
            return fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').indexOf(mark) >= 0;
        } catch (e) {
            return false;
        }
    });
}

/* Writes text to file as uid:gid with groups as its only other groups, 0400,
 * by rename, in a child that takes those ids before it touches the file (no
 * text: removes file): a link in a folder the uid owns leads the write
 * nowhere it could not write itself. spawn's own uid option would leave the
 * child no supplementary groups. */
const WRITE_AS = 'const fs = require("fs"); const f = process.argv[1]; const ids = process.argv[2] && JSON.parse(process.argv[2]);' +
    'if (ids) { process.setgroups(ids.groups); process.setgid(ids.gid); process.setuid(ids.uid); } let s = "";' +
    'process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {' +
    'if (!s) { try { fs.unlinkSync(f); } catch (e) { if (e.code !== "ENOENT") throw e; } return; }' +
    'const t = `${f}.${process.pid}`; try { fs.unlinkSync(t); } catch (e) {}' +
    'const fd = fs.openSync(t, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o400);' +
    'fs.writeSync(fd, s); fs.closeSync(fd); fs.renameSync(t, f); });';

function writeAs(file, text, uid, gid, groups) {
    return new Promise((resolve, reject) => {
        const ids = process.getuid() === 0 ? [JSON.stringify({ uid, gid, groups: groups || [gid] })] : [];
        const child = cp.spawn(process.execPath, ['-e', WRITE_AS, file].concat(ids), { stdio: ['pipe', 'ignore', 'pipe'], env: {} });
        let err = '';
        child.stderr.on('data', (d) => { err += d; });
        child.on('error', reject);
        // the thrown error's own line, not the stack under it
        child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.split('\n').find((l) => /^\w*Error\b/.test(l)) || `exit ${code}`))));
        child.stdin.end(text);
    });
}

class Updater {
    constructor(conf) {
        this.conf = conf;
        this.version = selfVersion();
        this.uids = new ServiceUids(conf, (l) => console.log(l));
        const picked = this.uids.ensure();
        this.scratch = new Scratch(conf);
        this.fetcher = new Fetcher(conf, this.scratch);
        this.fetcher.onProxy = () => this.changed();
        if (conf.proxy) {
            const p = proxyState(conf.proxy);
            console.log(p.address ? `proxy: ${p.kind} ${p.address}` : p.error);
        }
        if (picked.some((c) => c.role === 'fetch')) {
            this.fetcher.notBefore = Date.now() + UPLINK_RESCAN_MS;
        }
        this.tokens = new Tokens(conf.credentials_dir || path.join(conf.state_dir, 'credentials'));
        this.codes = new Codes(conf.credentials_dir || path.join(conf.state_dir, 'credentials'));
        this.ctx = {
            net: this.fetcher,
            // the token picked for a source (checkSource), its text read when used
            tokenFor: (id) => {
                const rt = this.src.get(id);
                return rt && rt.tokenId ? this.tokens.text(rt.tokenId) : '';
            },
            codesFor: (id) => {
                const rt = this.src.get(id);
                return rt && rt.def.type === 'https' ? this.codes.of(id).map((c) => c.code) : [];
            },
            version: this.version,
            githubApi: conf.github_api || 'https://api.github.com',
            // a public repo without a token is read from these (sources.js githubReader)
            githubWeb: conf.github_web || 'https://github.com',
            githubRaw: conf.github_raw || 'https://raw.githubusercontent.com',
            githubCodeload: conf.github_codeload || 'https://codeload.github.com',
            maxRepoBytes: Number(conf.repo_max_bytes) || 64 << 20,
            maxBuildBytes: Number(conf.build_max_bytes) || 200 << 20,
            // an index source's packages, kept by their sha256
            cacheDir: path.join(conf.state_dir, 'index'),
            // what the installs of one run of the queue keep for each other (next() clears it), repo files also on disk
            batch: sourcesLib.batchCache(path.join(conf.state_dir, 'blobs'))
        };
        this.stored = [];
        this.usb = [];
        this.src = new Map();
        this.origins = {};
        this.busy = null;
        this.queue = [];
        this.errors = {};
        this.pending = [];
        // iDrive 8: the app changes the deploy tool queued for the next start, by id ('install' or 'remove')
        this.nextStart = {};
        // the deploy tool's last start's apply (last_apply, lastApplyOf); and, by id, the apply whose
        // failure an install or removal asked for since put aside (apply-seen.json)
        this.lastApply = { at: null, failed: {}, installed: [] };
        this.applySeen = {};
        // by id: the version the deploy tool's rollback returns to (status --json previous)
        this.previous = {};
        // by id: what the last start's check found not working (last_verify)
        this.lastVerify = {};
        // the Store update waiting for the new Store to say hello: { version, tileBefore, seenAt, since, auto (a repair's update) } (store-trial.json)
        this.storeTrial = null;
        this.storeTrialTimer = null;
        this.running = false;
        this.lastSentState = null;
        this.fullSend = false;
        this.lostCheckedStamp = null;
        this.unit = null;
        this.providers = {};
        // the deploy tool's word on IterioDev's App Manager (status --json appmanager)
        this.appmanager = null;
        // the deploy tool's appmanager adopt runs once per start
        this.adoptTried = false;
        this.privacy = null;
        this.clients = new Set();
        // what each client said in its hello: { language, progress }
        this.said = new WeakMap();
        this.checking = null;
        // a check asked for, or a forced one, came while one was under way: that one refreshes
        this.checkAsked = false;
        this.checkForced = false;
        this.checkFull = false;
        // when refresh() last had the deploy tool's answer (epoch ms), and the start's first refresh while it runs
        this.refreshedAt = 0;
        this.bootRefreshing = null;
        // the deploy tool's and app-privacy's answers as kept (answers)
        this.answersKept = { status: null, privacy: null };
        this.sendTimer = null;
        this.progressTimer = null;
        // the files read while one state is made, each read once (state)
        this.reads = null;
        this.rebooting = false;
        this.rebootError = null;
        this.rebootErrorTimer = null;
        // the deploy tool's safe mode: { at, reason } while on (status --json safe_mode)
        this.safeMode = null;
        this.secret = crypto.randomBytes(32).toString('hex');
        // the uplink's status.json as read last (readUplink)
        this.uplinkText = null;
        this.uplink = null;
        this.readUplink();
        this.storeSecretUid = null;
        this.webUrl = null;
        this.webEnabled = false;
        this.login = new DeviceLogin({
            net: this.fetcher,
            clientId: conf.github_client_id || '',
            web: conf.github_web || 'https://github.com',
            api: this.ctx.githubApi,
            version: this.version,
            changed: () => this.changed(),
            log: (l) => console.log(l),
            done: (token, meta) => this.signedIn(token, meta)
        });
        try {
            this.origins = readJson(path.join(conf.state_dir, 'origins.json'));
        } catch (e) { /* none yet */ }
        try {
            const trial = readJson(path.join(conf.state_dir, 'store-trial.json'));
            this.storeTrial = catalogLib.SEMVER.test(trial.version) ? { version: trial.version, tileBefore: trial.tileBefore === true,
                seenAt: 0, since: 0, auto: trial.auto === true } : null;
        } catch (e) { /* no Store update on trial */ }
        // { "<origin>:<id its source lists>": "<id it is installed under>" } (README.md, "Ids")
        this.aliases = {};
        try {
            this.aliases = readJson(path.join(conf.state_dir, 'aliases.json'));
        } catch (e) { /* none yet */ }
        // what was taken over from IterioDev's App Manager: { at, imported: [ids] }
        this.adopted = { at: null, imported: [] };
        try {
            this.adopted = Object.assign(this.adopted, readJson(path.join(conf.state_dir, 'appmanager.json')));
        } catch (e) { /* none */ }
        try {
            this.webEnabled = readJson(path.join(conf.state_dir, 'web.json')).enabled === true;
        } catch (e) { /* off */ }
        // usage statistics (README.md, "Usage statistics"): on unless turned off; the ping under way
        this.stats = new Stats(path.join(conf.state_dir, 'stats.json'), (file, text) => {
            mkdirp(path.dirname(file), 0o755);
            writeDurable(file, text);
        });
        this.pinging = null;
        // the components the deploy tool says are not working, by id: { why, kept }
        this.stale = {};
        // the tools whose install step waits for their next install or Set up, by id: why
        this.setup = {};
        // the stale tools whose update from their source falls back to laying their files again
        this.relayOnFail = {};
        // the newer versions of stale or needs-setup tools asked of their source, by <id>@<version>
        this.tried = {};
        // the reinstalls of them asked of a source since the updater started, by id: the why each was asked for
        this.repairs = {};
        // apps of ours MainApp's registry lost, their package kept (lostOf); the deploy tool's
        // MainApp guard (why app changes wait for the next start, or null); its last bounce (epoch s);
        // our installed apps, and those whose tile does not show
        this.lost = [];
        this.guard = null;
        this.lastBounceAt = null;
        this.ownApps = [];
        this.tilesHidden = [];
        // this start of the head unit: the apps installed again from their kept package, and those
        // whose tile an install that restarted the app manager left hidden (state/boot.json)
        this.boot = { boot: bootId(conf), restored: [], hidden: [] };
        try {
            const b = readJson(path.join(conf.state_dir, 'boot.json'));
            if (b.boot === this.boot.boot && Array.isArray(b.restored) && Array.isArray(b.hidden)) {
                this.boot = b;
            }
        } catch (e) { /* none for this start */ }
        try {
            const seen = readJson(path.join(conf.state_dir, 'apply-seen.json'));
            this.applySeen = seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {};
        } catch (e) { /* none */ }
        if (conf.sources) {
            this.loadSources();
            this.addDefaultSources();
            // the per-source tokens of an earlier version, as tokens
            const was = this.tokens.convert(this.stored, (l) => console.log(l));
            Object.keys(was).forEach((id) => {
                const rt = this.src.get(id);
                if (rt && !rt.tokenId) {
                    rt.tokenId = was[id];
                }
            });
        }
    }

    builtin() {
        return { id: SELF_SOURCE_ID, type: 'github', repo: this.conf.builtin_repo || 'robertnisipeanu/mgu-store', builtin: true };
    }

    /* sources.json (seeded by the installers, then written by the updater);
     * without it, the built-in source alone. The built-in source is always
     * there. A file that cannot be read leaves the built-in source alone and
     * says why. */
    loadSources() {
        let list;
        try {
            list = sourcesLib.load(this.conf.sources) || [];
        } catch (e) {
            console.log(`sources: ${e.message}`);
            this.sourcesError = e.message;
            list = [];
        }
        if (!list.some((s) => s.builtin)) {
            list.unshift(this.builtin());
        }
        this.stored = list;
        list.forEach((def) => this.addRuntime(def));
    }

    /* A source's id: the id a removed source of the same repo or URL (from)
     * had, so what it installed is its own again; else want when no source
     * and no installed component's origin has it; else s-<random>. */
    freeSourceId(want, from) {
        const same = String(from).toLowerCase();
        const was = Object.keys(this.origins).map((c) => this.origins[c])
            .find((o) => typeof o.removed === 'string' && o.removed.toLowerCase() === same && !this.stored.some((s) => s.id === o.source));
        if (was) {
            return was.source;
        }
        const taken = (id) => this.stored.some((s) => s.id === id) || Object.keys(this.origins).some((c) => this.origins[c].source === id);
        return want && ID.test(want) && !taken(want) ? want : `s-${crypto.randomBytes(2).toString('hex')}`;
    }

    /* The origins kept from a removed source of def's id are def's again. */
    reclaimOrigins(def) {
        const kept = Object.keys(this.origins).filter((c) => this.origins[c].source === def.id && this.origins[c].removed);
        kept.forEach((c) => delete this.origins[c].removed);
        if (kept.length) {
            this.saveOrigins();
        }
    }

    /* The default sources (default_sources: <owner>/<repo>[:<channel>] ...),
     * each added once: on the first start of an updater that names it,
     * unless a source of that repo is there. state/default-sources.json
     * records each one, so one the owner removes stays removed. */
    addDefaultSources() {
        const want = String(this.conf.default_sources || '').split(/\s+/).filter(Boolean);
        if (!want.length || this.sourcesError) {
            return;
        }
        const file = path.join(this.conf.state_dir, 'default-sources.json');
        let added = [];
        try {
            added = readJson(file).added || [];
        } catch (e) { /* none yet */ }
        const fresh = want.filter((w) => added.indexOf(w.split(':')[0].toLowerCase()) < 0);
        if (!fresh.length) {
            return;
        }
        let list = this.stored;
        const defs = [];
        fresh.forEach((w) => {
            const i = w.indexOf(':');
            const repo = i < 0 ? w : w.slice(0, i);
            if (!list.some((s) => s.type === 'github' && s.repo.toLowerCase() === repo.toLowerCase())) {
                const def = { id: this.freeSourceId(repoId(repo), repo), type: 'github', repo };
                if (i >= 0) {
                    def.channel = w.slice(i + 1);
                }
                try {
                    sourcesLib.checkStored(def);
                } catch (e) {
                    console.log(`default_sources: ${w}: ${e.message}`);
                    return;
                }
                list = list.concat([def]);
                defs.push(def);
            }
            added.push(repo.toLowerCase());
        });
        try {
            if (defs.length) {
                this.saveSources(list);
            }
        } catch (e) {
            console.log(`default sources: ${e.message}`);
            return;
        }
        defs.forEach((def) => {
            this.reclaimOrigins(def);
            this.addRuntime(def);
            console.log(`source ${def.id}: added as a default source (${sourcesLib.label(def)}${def.channel ? `, ${def.channel}` : ''})`);
        });
        try {
            mkdirp(this.conf.state_dir, 0o755);
            writeAtomic(file, JSON.stringify({ added }, null, 1));
        } catch (e) {
            console.log(`default sources: ${e.message}`);
        }
    }

    /* When the source was last read, beside its listing. */
    checkedFile(id) {
        return path.join(this.conf.state_dir, 'sources', `${id}.checked`);
    }

    cacheFile(id) {
        return path.join(this.conf.state_dir, 'sources', `${id}.json`);
    }

    /* A source's runtime state, with the components it listed when last read,
     * the token that read it (tokenId), whether its repo said it is public,
     * and what the listing was made from (memo: a commit, a catalog.json or
     * release assets, as the GitHub reader keys it), so an unchanged one is
     * not read again; one an earlier updater version made is not used. */
    addRuntime(def) {
        const rt = { def, reader: sourcesLib.reader(def, this.ctx), status: 'ok', error: null, checkedAt: null,
            channel: def.channel || null, mode: null, commit: null, components: [], offers: [], codeAnswers: null, checking: null, answered: false, failed: false,
            tokenId: null, public: false, memo: null };
        if (def.type !== 'usb') {
            try {
                const c = readJson(this.cacheFile(def.id));
                let checked = 0;
                try {
                    checked = Number(fs.readFileSync(this.checkedFile(def.id), 'utf8')) || 0;
                } catch (e) { /* none yet */ }
                Object.assign(rt, { mode: c.mode, channel: c.channel || rt.channel, commit: c.commit, components: c.components,
                    offers: Array.isArray(c.offers) ? c.offers : [], codeAnswers: answersKept(c.codes),
                    checkedAt: Math.max(c.checkedAt || 0, checked) || null, tokenId: c.token || null, public: c.public === true });
                if (c.memo && typeof c.memo.key === 'string' && c.memo.version === this.version) {
                    rt.memo = { key: c.memo.key, cat: { mode: c.mode, commit: c.commit, components: c.components, offers: rt.offers,
                        skipped: c.memo.skipped || [], memoKey: c.memo.key } };
                }
            } catch (e) { /* not read yet */ }
        }
        this.src.set(def.id, rt);
        return rt;
    }

    defs() {
        return this.stored.concat(this.usb);
    }

    /* The source the installed component of id came from (origins.json),
     * else null. */
    holder(id) {
        const o = this.origins[id];
        return o && this.installedOf(id) ? o.source : null;
    }

    /* The origin a source stands for: a stick folder mgu-install.js
     * usb-repo wrote from a stored source (its copyOf, mgu-copy.json:
     * github:<owner>/<repo> or the catalog's URL) stands for that source;
     * a folder mgu-repo/<name> without one for the stored source <name>, or
     * the only stored GitHub source of repo <name>; any other source for
     * itself. */
    originOf(id) {
        const rt = this.src.get(id);
        const copy = rt && rt.def.type === 'usb' && rt.copyOf ? rt.copyOf.toLowerCase() : null;
        const def = copy && this.stored.find((d) => (d.type === 'github' ? `github:${d.repo}` : d.url || '').toLowerCase() === copy);
        const folder = !copy && /^usb:[^/]*\/mgu-repo\/([^/]+)$/.exec(id);
        const named = folder ? this.stored.filter((d) => d.type === 'github' && d.repo.split('/')[1].toLowerCase() === folder[1]) : [];
        return def ? def.id : folder && this.stored.some((d) => d.id === folder[1]) ? folder[1] : named.length === 1 ? named[0].id : id;
    }

    /* A source's repo or URL, also once it is removed (its id when unknown). */
    sourceLabel(id) {
        const def = this.defs().find((d) => d.id === id);
        const gone = !def && Object.keys(this.origins).map((c) => this.origins[c]).find((o) => o.source === id && typeof o.removed === 'string');
        return def ? sourcesLib.label(def) : gone ? gone.removed : id;
    }

    /* The origin that updates an installed id whose own origin lists it no
     * more, or that has none (installed from outside the updater, imported),
     * of the origins listing it that hold no other id for it (aside): the
     * one whose listing has the installed one's title (an app's en_GB
     * entry-point text, a tool's component.json title), of several the
     * built-in source (the installers install from it), or, for one with
     * no recorded origin, the only one listing it. Else none: two of that
     * title and neither built in, or none of it. */
    openLead(id, origins, recorded) {
        const have = installedApp(this.conf, id, true) || installedTool(this.conf, id);
        const titled = origins.filter((g) => have.title && g.best.entry.title === have.title);
        const builtin = titled.filter((g) => this.stored.some((d) => d.builtin && d.id === g.origin));
        return !recorded && origins.length === 1 ? origins[0] : titled.length === 1 ? titled[0] : builtin.length === 1 ? builtin[0] : null;
    }

    /* Why another origin's listing of installed id cannot install, given
     * the id's row (resolved): the source it came from, else the one that
     * updates it. */
    installedWhy(id, lead) {
        const holder = this.holder(id);
        const from = holder ? ` from ${this.sourceLabel(holder)}` : !lead.entry.unlisted ?
            `; its updates come from ${this.sourceLabel(lead.source)}` : '';
        return `${id} is already installed${from}`;
    }

    /* Of one origin's listings of an id, the one it offers: the highest
     * version; of equal versions the source that installed it, then USB
     * media, then sources.json order. Without internet, a network source's
     * last listing counts only when no reachable source of the origin
     * lists the id. */
    best(list) {
        const o = this.origins[list[0].entry.id];
        const rank = (c) => (o && o.source === c.source ? 0 : c.usb ? 1 : 2);
        const pool = list.some((c) => c.reachable) ? list.filter((c) => c.reachable) : list;
        return pool.reduce((a, c) => {
            const cmp = catalogLib.compareVersions(c.entry.version, a.entry.version);
            return cmp > 0 || (cmp === 0 && (rank(c) < rank(a) || (rank(c) === rank(a) && c.order < a.order))) ? c : a;
        });
    }

    /* The ids the updater never removes nor takes back to their version
     * before: itself, the deploy tool, the Store and what the updater
     * requires. */
    kept() {
        return this.once('kept', () => [SELF, this.conf.deploy_tool, this.conf.store_app].concat(Object.keys(selfComponent().requires || {})));
    }

    /* The ids the updater never removes: kept, and the other tools the
     * Store's setup installs. */
    unremovable() {
        return this.kept().concat(STORE_TOOLS);
    }

    /* The row of an installed component no listing stands for: its id
     * belongs to no origin that lists it (source: its origin, imported, or
     * null). It is shown, and can be removed (what the updater never removes
     * not, nor a tool whose own component.json does not say it can be), but nothing
     * installs over it. A tool's requirements are its component.json's. */
    originless(id, source) {
        const i = installedApp(this.conf, id, true) || installedTool(this.conf, id);
        let c = {};
        try {
            c = i.kind === 'tool' ? readJson(path.join(this.conf.tool_root, id, 'current', 'component.json')) : {};
        } catch (e) { /* none */ }
        const kept = this.unremovable();
        const requires = c.requires && typeof c.requires === 'object' && !Array.isArray(c.requires) ?
            Object.keys(c.requires).filter((k) => ID.test(k) && k !== id && catalogLib.SEMVER.test(c.requires[k]))
                .reduce((o, k) => Object.assign(o, { [k]: c.requires[k] }), {}) : {};
        return { entry: catalogLib.checkExtras({ id, kind: i.kind, version: i.version, title: i.title || id, requires,
            uninstallable: kept.indexOf(id) < 0 && (i.kind !== 'tool' || c.uninstallable === true),
            mguProvides: i.kind === 'tool' && typeof c.mguProvides === 'string' ? c.mguProvides : null,
            artifact: { name: '', size: null, sha256: null }, unlisted: true }),
        source: source || (this.adopted.imported.indexOf(id) >= 0 ? IMPORTED : null) };
    }

    /* Every component each origin lists, once per origin (README.md,
     * "Ids"), keyed by the row's id. An installed id is its origin's: that
     * origin's listing is the row of that id, and only it updates it; an
     * id that is not installed goes to the first origin listing a package it
     * cannot build under another id (a package built elsewhere, a tool),
     * else to the first. Each other origin's listing is beside it: one the
     * updater builds under the id it was installed under before
     * (aliases.json), else the first free <id>2, <id>3, ... (the entry as
     * that id, its own as listedId); any other keyed <id>@<source>,
     * installing as <id> (installAs), blocked while another origin's <id> is
     * installed. An installed id without an origin, or whose origin lists it
     * no more, is a row of its own (unlisted). */
    resolved() {
        return this.once('resolved', () => this.resolveNow());
    }

    resolveNow() {
        const online = readLease(this.conf).online;
        const groups = new Map();
        const taken = new Set(Object.keys(this.aliases).map((k) => this.aliases[k]));
        this.defs().forEach((def, order) => {
            const rt = this.src.get(def.id);
            (rt ? rt.components : []).forEach((entry) => {
                taken.add(entry.id);
                const list = groups.get(entry.id) || [];
                list.push({ entry, source: def.id, origin: this.originOf(def.id), order, usb: def.type === 'usb', reachable: online || !rt.reader.network });
                groups.set(entry.id, list);
            });
        });
        const free = (id) => {
            for (let n = 2; n < 100; n += 1) {
                const alias = `${id}${n}`;
                if (ID.test(alias) && !taken.has(alias) && !this.installedOf(alias)) {
                    taken.add(alias);
                    return alias;
                }
            }
            return null;
        };
        const map = new Map();
        groups.forEach((list, id) => {
            const holder = this.holder(id);
            const installed = !!this.installedOf(id);
            const origins = [];
            list.forEach((c) => {
                const g = origins.find((x) => x.origin === c.origin) || origins[origins.push({ origin: c.origin, list: [] }) - 1];
                g.list.push(c);
            });
            origins.forEach((g) => {
                g.best = this.best(g.list);
                g.aside = sourcesLib.renameable(g.best.entry) && !!this.aliases[`${g.origin}:${id}`];
            });
            const lead = installed ? origins.find((g) => holder && g.origin === this.originOf(holder)) || this.openLead(id, origins.filter((g) => !g.aside), !!holder) :
                origins.find((g) => !g.aside && !sourcesLib.renameable(g.best.entry)) || origins.find((g) => !g.aside);
            if (lead) {
                map.set(id, { entry: lead.best.entry, source: lead.best.source });
            } else if (installed) {
                map.set(id, this.originless(id, holder));
            }
            origins.filter((g) => g !== lead).forEach((g) => {
                const { entry, source } = g.best;
                const alias = sourcesLib.renameable(entry) && (this.aliases[`${g.origin}:${id}`] || free(id));
                if (alias && !map.has(alias)) {
                    map.set(alias, { entry: under(entry, alias), source });
                    return;
                }
                const key = `${id}@${source}`;
                map.set(key, { entry: Object.assign({}, entry, { id: key, listedId: id, installAs: id,
                    blocked: installed ? this.installedWhy(id, map.get(id)) : null }), source });
            });
        });
        this.unlisted().forEach((r) => {
            if (!map.has(r.entry.id)) {
                map.set(r.entry.id, r);
            }
        });
        // installed, ours, and no source lists its id: kept for its Remove
        Object.keys(this.origins).concat(this.own || []).forEach((id) => {
            if (!map.has(id) && this.installedOf(id)) {
                map.set(id, this.originless(id, this.origins[id] ? this.origins[id].source : null));
            }
        });
        // what the Store and mgu-uplink replace is never installed, from whichever source; an app can
        // be removed whatever its source says, and what the updater never removes cannot
        const kept = this.unremovable();
        map.forEach((r, key) => {
            const why = REPLACED[r.entry.installAs || r.entry.listedId || r.entry.id];
            const uninstallable = kept.indexOf(r.entry.installAs || r.entry.id) < 0 && (r.entry.kind === 'app' || r.entry.uninstallable === true);
            if (why || uninstallable !== r.entry.uninstallable) {
                map.set(key, { entry: Object.assign({}, r.entry, why ? { blocked: why } : {}, { uninstallable }), source: r.source });
            }
        });
        return map;
    }

    amPresent() {
        return !!(this.appmanager && this.appmanager.present);
    }

    /* Rows for what no source lists: the App Manager's app while it is on
     * the unit (for its Remove), and the installed apps it put there from
     * no source the updater reads (origin imported). */
    unlisted() {
        const row = (id, title, extra) => ({ source: IMPORTED, entry: Object.assign({ id, kind: 'app', title, version: null,
            requires: {}, artifact: {}, uninstallable: true }, extra) });
        const out = [];
        const am = this.appmanager;
        const mine = installedApp(this.conf, APP_MANAGER);
        if (mine || this.amPresent()) {
            out.push(row(APP_MANAGER, 'App Manager', { version: mine ? mine.version : am.app || am.version, author: 'IterioDev',
                blocked: REPLACED[APP_MANAGER] }));
        }
        this.adopted.imported.forEach((id) => {
            const i = installedApp(this.conf, id, true);
            if (i) {
                out.push(row(id, i.title || id, { version: i.version }));
            }
        });
        return out;
    }

    /* The last start's failed apply of id ({ op, why, unlisted }), until an
     * install or removal of id is asked for (or a newer start applies), else
     * null. An app it put in place that MainApp has not listed by the end of
     * PLACED_GRACE_MS counts as a failed install (unlisted). */
    applyError(id) {
        const unlisted = this.lastApply.installed.indexOf(id) >= 0 && !this.placed(id, 'app') && !this.installedOf(id);
        const f = this.lastApply.failed[id] ||
            (unlisted ? { op: 'install', why: 'put in place at the last start but not registered', unlisted } : null);
        return f && this.applySeen[id] !== this.lastApply.at ? f : null;
    }

    /* When this start of the head unit began (ms). */
    bootAt() {
        try {
            return Date.now() - Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000;
        } catch (e) {
            return 0;
        }
    }

    /* An app this start put in place (iDrive 8) that MainApp does not list
     * yet, within PLACED_GRACE_MS of it. */
    placed(id, kind) {
        const at = Date.parse(this.lastApply.at || '');
        return kind === 'app' && this.lastApply.installed.indexOf(id) >= 0 && at >= this.bootAt() &&
            Date.now() - at < PLACED_GRACE_MS && !this.installedOf(id, kind);
    }

    /* The state goes out again when an app the last start put in place is
     * listed by MainApp, or its time to be listed runs out. */
    watchPlaced() {
        const now = this.lastApply.installed.map((id) => `${id}:${!!this.installedOf(id, 'app')}:${this.placed(id, 'app')}`).join();
        if (now !== this.placedSeen) {
            this.placedSeen = now;
            this.changed();
        }
    }

    /* The installed tools and apps, ids and versions as one line, read
     * from their files (tools' current/component.json, MainApp's registry
     * and each app's package.json). */
    installedNow() {
        const names = (dir) => {
            try {
                return fs.readdirSync(dir).sort();
            } catch (e) {
                return [];
            }
        };
        const tools = names(this.conf.tool_root).map((id) => installedTool(this.conf, id));
        const apps = names(path.join(this.conf.oap_root, `oap_${this.conf.mainapp_uid}`, 'data', 'apps'))
            .filter((f) => /\.json$/.test(f)).map((f) => installedApp(this.conf, f.slice(0, -5)));
        return tools.concat(apps).filter(Boolean).map((c) => `${c.kind}:${c.id}@${c.version}`).join();
    }

    /* The files installedNow reads, as one line of their size, times and
     * inode (the change time also for a file written in place with its
     * archive's time): it moves whenever what they say can. An app's
     * registry file is read again only when it moves (it names the app's
     * home). */
    installedStamp() {
        const stamp = (file) => {
            try {
                const st = fs.statSync(file);
                return `${st.size}:${st.mtime.getTime()}:${st.ctime.getTime()}:${st.ino}`;
            } catch (e) {
                return '-';
            }
        };
        const names = (dir) => {
            try {
                return fs.readdirSync(dir).sort();
            } catch (e) {
                return [];
            }
        };
        const registry = path.join(this.conf.oap_root, `oap_${this.conf.mainapp_uid}`, 'data', 'apps');
        const kept = this.appPackages || new Map();
        this.appPackages = new Map();
        const tools = names(this.conf.tool_root).map((id) => `${id}=${stamp(path.join(this.conf.tool_root, id, 'current', 'component.json'))}`);
        const apps = names(registry).filter((f) => /\.json$/.test(f)).map((f) => {
            const entry = stamp(path.join(registry, f));
            let pkg = kept.get(f);
            if (!pkg || pkg.entry !== entry) {
                let file = null;
                try {
                    file = path.join(appHome(this.conf, f.slice(0, -5)), 'source', 'package.json');
                } catch (e) { /* no home named */ }
                pkg = { entry, file };
            }
            this.appPackages.set(f, pkg);
            return `${f}=${entry}:${pkg.file ? stamp(pkg.file) : '-'}`;
        });
        return tools.concat(apps).join();
    }

    /* A change to what is installed made outside the updater (the deploy
     * tool run by hand): the deploy tool asked again and the state sent.
     * Changes while the updater works go out with its own state. What is
     * installed is read only when its files moved (installedStamp). */
    watchInstalled() {
        if (this.watchingInstalled) {
            return;
        }
        const stamp = this.installedStamp();
        if (stamp === this.installedStamped) {
            return;
        }
        this.installedStamped = stamp;
        const now = this.installedNow();
        const seen = this.installedSeen;
        this.installedSeen = now;
        if (seen === undefined || now === seen || this.busy) {
            return;
        }
        this.watchingInstalled = true;
        this.refresh().then(() => {
            this.watchingInstalled = false;
            this.changed();
        });
    }

    /* Puts aside the last start's failed apply of id, also across restarts. */
    putAside(id) {
        if (!this.applyError(id)) {
            return;
        }
        const at = this.lastApply.at;
        this.applySeen = Object.keys(this.applySeen).filter((k) => this.applySeen[k] === at)
            .reduce((o, k) => Object.assign(o, { [k]: at }), { [id]: at });
        mkdirp(this.conf.state_dir, 0o755);
        writeDurable(path.join(this.conf.state_dir, 'apply-seen.json'), JSON.stringify(this.applySeen));
    }

    /* Why installed component id does not work, as the deploy tool says, or null. */
    repairWhy(id, ours) {
        const s = ours && this.stale[id];
        return s ? `Not working: ${s.why}` : null;
    }

    installedOf(id, kind, wantTitle) {
        return this.once(`installed\0${id}\0${kind}\0${!!wantTitle}`, () => {
            if (kind === 'app') {
                return installedApp(this.conf, id, wantTitle);
            }
            if (kind === 'tool') {
                return installedTool(this.conf, id);
            }
            return installedApp(this.conf, id) || installedTool(this.conf, id);
        });
    }

    /* fn's value, made once per key while a state is made (state), else each time. */
    once(key, fn) {
        if (!this.reads) {
            return fn();
        }
        if (!this.reads.has(key)) {
            this.reads.set(key, fn());
        }
        return this.reads.get(key);
    }

    sourceState(def) {
        const rt = this.src.get(def.id);
        const token = rt.tokenId && rt.status !== 'auth-needed' ? this.tokens.get(rt.tokenId) : null;
        return {
            id: def.id,
            type: def.type,
            label: sourcesLib.label(def),
            builtin: !!def.builtin,
            usb: def.type === 'usb',
            channel: def.type === 'github' ? rt.channel || def.channel || null : null,
            status: rt.status,
            error: rt.error,
            auth: token ? { kind: 'github', token: token.id, login: token.login || null } : null,
            checkedAt: rt.checkedAt,
            components: rt.components.length,
            // never a code itself: its last 4 characters and the source's answer
            codes: def.type === 'https' ? this.codes.of(def.id).map((c) => {
                const a = rt.codeAnswers ? rt.codeAnswers[c.id] : { ok: true, status: null };
                return { id: c.id, last4: c.code.slice(-4), ok: a ? a.ok : true, status: (a && a.status) || null };
            }) : null
        };
    }

    /* Every source's offers (docs/PUBLISHING.md): apps they list without a
     * download, each with its source and kept icon. One per id: the best by
     * offerRank. None for an id that is installed, from whichever source, or
     * that a row the Store lists names (rows: the state's components). */
    offersState(rows) {
        const unitHmi = this.unit && this.unit.hmi;
        const taken = new Set(rows.filter((r) => r.installed || r.compat !== 'no').map((r) => r.listedId || r.id));
        const best = new Map();
        this.defs().forEach((def, order) => {
            const rt = this.src.get(def.id);
            (rt ? rt.offers || [] : []).forEach((o, i) => {
                if (taken.has(o.id) || this.installedOf(o.id, o.kind)) {
                    return;
                }
                const c = { o, def, compat: catalogLib.compat(o.mguHmi, unitHmi), rank: offerRank(o, def, rt, unitHmi, order), at: [order, i] };
                const have = best.get(o.id);
                if (!have || compareRank(c.rank, have.rank) < 0) {
                    best.set(o.id, c);
                }
            });
        });
        return Array.from(best.values()).sort((a, b) => compareRank(a.at, b.at)).map(({ o, def, compat }) => {
            const icon = o.icon ? this.iconFile(def.id, o) : null;
            return { id: o.id, kind: o.kind, title: o.title, description: o.description, texts: o.texts, author: o.author,
                icon: icon && this.once(`icon\0${icon}`, () => fs.existsSync(icon)) ? icon : null,
                mguHmi: o.mguHmi, compat, buyUrl: o.buyUrl, status: o.status, source: def.id, from: sourcesLib.label(def) };
        });
    }

    /* The state every client gets (README.md, "The socket"). The files it
     * reads are read once while it is made. */
    state() {
        this.reads = new Map();
        try {
            const st = this.makeState();
            this.lastSentState = st;
            return st;
        } finally {
            this.reads = null;
        }
    }

    makeState() {
        const all = this.resolved();
        const resolved = Array.from(all.values());
        const installed = resolved.map((r) => this.installedOf(r.entry.id, r.entry.kind, r.entry.title === r.entry.id)).filter(Boolean);
        const rows = catalogLib.plan(resolved, installed).map((row, i) => {
            const entry = resolved[i].entry;
            const unit = entry.installAs || entry.id;
            const failed = this.applyError(unit);
            // not installed: only the row of the origin that queued it (or put it in place) is pending
            const rec = this.origins[unit];
            const ours = !!row.installed || (rec ? rec.source === this.originOf(resolved[i].source) : row.id === unit);
            const placed = ours && !row.installed && this.placed(unit, entry.kind);
            const o = this.origins[row.id];
            // a branch's new commit of the same version that changed what the component is made of
            // (its content; the commit when either content is unknown)
            if (row.status === 'installed' && entry.revision && o && o.source === row.source && o.commit && o.commit !== entry.commit &&
                !(entry.content && o.content === entry.content)) {
                row.status = 'update';
            }
            const icon = entry.icon ? this.iconFile(resolved[i].source, entry) : null;
            // an installed app shows the icon of the package it runs, as the car's app list does
            const own = row.installed && entry.kind === 'app' ? this.installedIcon(entry.installAs || entry.id) : null;
            // the App Manager's service alone is enough for its Remove
            if (row.id === APP_MANAGER && !row.installed && this.amPresent()) {
                row.installed = this.appmanager.version;
            }
            return Object.assign(row, {
                // the kept icon (a PNG anyone may read), null without one
                icon: own || (icon && this.once(`icon\0${icon}`, () => fs.existsSync(icon)) ? icon : null),
                compat: catalogLib.compat(row.mguHmi, this.unit && this.unit.hmi),
                revision: entry.revision || null,
                // the id its source lists, when the row's id is another
                listedId: entry.listedId || null,
                // its source's repo or URL, also once that source is removed
                from: row.source ? this.sourceLabel(row.source) : null,
                // the id it is, or would be, installed under
                installAs: entry.installAs || entry.id,
                // why it cannot be installed: another origin's component has its id
                blocked: entry.blocked || null,
                // also an install queued for the next start (iDrive 8), not installed until then
                pendingReboot: placed || (ours && this.pending.indexOf(unit) >= 0),
                problem: row.installed ? (entry.kind === 'tool' && this.once(`problem\0${unit}`, () => toolProblem(this.conf, unit))) ||
                    this.repairWhy(unit, ours) : null,
                // why the installed component does not work until it is set up again (the deploy tool's stale)
                repair: row.installed && ours && this.stale[unit] ? this.stale[unit].why : null,
                // why the installed tool's install step waits for its next install or Set up
                needsSetup: row.installed && ours && this.setup[unit] ? this.setup[unit] : null,
                nextStart: (ours && this.nextStart[unit]) || (placed ? 'install' : null),
                queued: this.queue.some((q) => q.id === row.id),
                // the version Undo update returns to, only where it is offered
                previous: row.installed && ours ? this.undoTo(unit) : null,
                // the installed tools only this app requires, which its removal may take along
                requiredAlone: row.installed && ours && entry.kind === 'app' ? this.requiredAlone(row.id, all) : [],
                // an app of ours whose tile an install that restarted the app manager left hidden, until the next start
                tileHidden: !!row.installed && ours && entry.kind === 'app' && this.boot.hidden.indexOf(unit) >= 0,
                error: this.errors[row.id] || (failed && failed.why) || this.verifyError(unit) || null,
                // what the last start failed to apply, while its error shows
                applyFailed: !this.errors[row.id] && failed ? failed.op : null
            });
        });
        const sources = this.defs().map((d) => this.sourceState(d));
        const tokens = this.tokens.all().map((t) => ({ id: t.id, kind: t.kind, label: t.label || null, login: t.login || null,
            addedAt: t.addedAt || null, rejected: t.rejected === true,
            usedBy: sources.filter((x) => x.auth && x.auth.token === t.id).map((x) => x.id) }));
        const st = {
            type: 'state',
            updater: { version: this.version },
            unit: this.unit,
            // the installed tools providing each capability
            allProviders: this.providers,
            // one of them each, for clients that know a single provider (the Store 0.7)
            providers: Object.keys(this.providers).reduce((o, cap) => Object.assign(o, { [cap]: this.providers[cap][0] }), {}),
            online: readLease(this.conf).online,
            // the uplink's device, preferred group and Wi-Fi (its status.json), null while it does not run
            uplink: this.uplink,
            privacy: this.privacy,
            // usage statistics: { on }, null without a stats_url
            stats: this.conf.stats_url ? this.stats.state() : null,
            // the proxy downloads go through (README.md, "Through a proxy"): its host:port, never its user name or password
            proxy: proxyState(this.conf.proxy, this.fetcher.proxyError),
            // why app changes wait for the next start of the head unit (the deploy tool's MainApp guard), or null
            mainappGuard: this.guard,
            // one line for clients that know a single catalog (the Store 0.3)
            catalog: {
                commit: (this.src.get(SELF_SOURCE_ID) || {}).commit || null,
                checkedAt: sources.reduce((m, s) => Math.max(m, s.checkedAt || 0), 0) || null,
                checking: !!this.checking || sources.some((s) => s.status === 'checking'),
                error: this.catalogError()
            },
            sources,
            tokens,
            // GitHub sign-in is offered only with a GitHub App client id configured
            signin: !!this.conf.github_client_id,
            // the App's install page, for a repo its sign-in does not reach yet
            signinApp: appInstall(this.conf.github_app_url),
            login: this.login.state(),
            busy: this.busy,
            rebooting: this.rebooting,
            rebootError: this.rebootError,
            safeMode: this.safeMode,
            components: rows,
            offers: this.offersState(rows)
        };
        if (hasWeb()) {
            const w = webOverride !== undefined ? webOverride : webMod;
            st.web = w ? w.state() : { enabled: false, urls: [], error: null };
        }
        return st;
    }

    /* The first source that could not be read, as one line. */
    catalogError() {
        if (this.sourcesError) {
            return `sources.json: ${this.sourcesError}`;
        }
        const bad = this.defs().map((d) => this.src.get(d.id)).find((rt) => rt.status === 'error' || rt.status === 'auth-needed');
        return bad ? `${sourcesLib.label(bad.def)}: ${bad.error}` : null;
    }

    /* Sends the state to every client, at most every 250 ms. */
    changed() {
        this.fullSend = true;
        this.lastSentState = null;
        if (this.sendTimer) {
            return;
        }
        // the state carries the progress too
        clearTimeout(this.progressTimer);
        this.progressTimer = null;
        this.sendTimer = setTimeout(() => {
            const full = this.fullSend;
            this.fullSend = false;
            this.sendTimer = null;
            if (!full && this.lastSentState) {
                const st = Object.assign({}, this.lastSentState, { uplink: this.uplink, online: readLease(this.conf).online });
                this.lastSentState = st;
                this.sendState(Array.from(this.clients), st);
                return;
            }
            this.send(Array.from(this.clients));
        }, 250);
    }

    /* Sends updated uplink status without rebuilding installed disk state. */
    uplinkChanged() {
        if (this.sendTimer) {
            return;
        }
        clearTimeout(this.progressTimer);
        this.progressTimer = null;
        this.sendTimer = setTimeout(() => {
            const full = this.fullSend;
            this.fullSend = false;
            this.sendTimer = null;
            if (!full && this.lastSentState) {
                const st = Object.assign({}, this.lastSentState, { uplink: this.uplink, online: readLease(this.conf).online });
                this.lastSentState = st;
                this.sendState(Array.from(this.clients), st);
                return;
            }
            this.send(Array.from(this.clients));
        }, 250);
    }

    /* The state to clients, each with the texts of the language its hello named. */
    send(clients) {
        if (!clients.length) {
            return;
        }
        this.sendState(clients, this.state());
    }

    sendState(clients, st) {
        if (!clients.length) {
            return;
        }
        const lines = new Map();
        clients.forEach((s) => {
            const language = (this.said.get(s) || {}).language || null;
            if (!lines.has(language)) {
                lines.set(language, JSON.stringify(textsIn(st, language)) + '\n');
            }
            s.write(lines.get(language));
        });
    }

    /* A download's progress, at most every 250 ms: {type:"progress", busy}
     * to the clients whose hello asked for it, the state to the others. */
    progressed() {
        if (this.sendTimer || this.progressTimer) {
            return;
        }
        this.progressTimer = setTimeout(() => {
            this.progressTimer = null;
            const full = [];
            const line = JSON.stringify({ type: 'progress', busy: this.busy }) + '\n';
            this.clients.forEach((s) => {
                if ((this.said.get(s) || {}).progress) {
                    // a download that has ended: the state that says so is on its way
                    if (this.busy) {
                        s.write(line);
                    }
                } else {
                    full.push(s);
                }
            });
            this.send(full);
        }, 250);
    }

    /* Tokens that have run out get new ones from their refresh tokens; one
     * renewal at a time serves every source read meanwhile. */
    freshTokens() {
        if (!this.renewing) {
            const due = this.tokens.all().filter((t) => t.expiresAt && t.expiresAt <= Date.now() + 60000 && t.refreshToken);
            this.renewing = due.reduce((p, t) => p.then(() => this.login.refresh(t)).then((r) => {
                if (r) {
                    this.tokens.setText(t.id, r.token, Object.assign({}, r.meta, { rejected: false }));
                    console.log(`token ${t.id}: renewed`);
                }
            }), Promise.resolve()).catch((e) => console.log(`tokens: ${e.message}`)).then(() => {
                this.renewing = null;
            });
        }
        return this.renewing;
    }

    /* The tokens to read a GitHub source with, in order: the one that read it
     * last, then the others GitHub accepts, and no token (null) after them,
     * for a public repo too (GitHub allows a token 5000 requests an hour, an
     * address without one 60). Tokens GitHub rejects come before no token,
     * or after it for a repo known to be public. */
    candidates(rt) {
        const ids = this.tokens.all().map((t) => t.id);
        const order = (ids.indexOf(rt.tokenId) >= 0 ? [rt.tokenId] : []).concat(ids.filter((id) => id !== rt.tokenId));
        const good = order.filter((id) => !this.tokens.get(id).rejected);
        const rejected = order.filter((id) => this.tokens.get(id).rejected);
        return rt.public ? good.concat([null], rejected) : good.concat(rejected, [null]);
    }

    /* A source's listing. A GitHub source is read with each candidate token
     * in turn (a reader of its own per token) until one reaches the repo;
     * that one is kept for it (rt.tokenId), and its downloads use it. The
     * listing, or the error, carries apiRequests: the GitHub API requests
     * the read made. */
    readSource(rt) {
        if (rt.def.type !== 'github') {
            return rt.reader.catalog();
        }
        const cands = this.candidates(rt);
        let requests = 0;
        const attempt = (i) => {
            const text = cands[i] ? this.tokens.text(cands[i]) : '';
            const reader = sourcesLib.reader(rt.def, Object.assign({}, this.ctx, { tokenFor: () => text,
                needContent: () => Object.keys(this.origins).some((k) => this.origins[k].source === this.originOf(rt.def.id) && !!this.origins[k].commit),
                reuse: (key) => (rt.memo && rt.memo.key === key ? JSON.parse(JSON.stringify(rt.memo.cat)) : null) }));
            return reader.catalog().then((cat) => {
                rt.tokenId = cands[i];
                rt.public = cat.public === true;
                return Object.assign(cat, { apiRequests: requests + reader.apiRequests() });
            }, (err) => {
                requests += reader.apiRequests();
                if (err.auth && i + 1 < cands.length) {
                    return attempt(i + 1);
                }
                if (err.auth) {
                    rt.tokenId = null;
                }
                throw Object.assign(err, { apiRequests: requests });
            });
        };
        return attempt(0);
    }

    /* The codes an https source is read with, as one text (in memory only). */
    codesKey(def) {
        return def.type === 'https' ? this.codes.of(def.id).map((c) => c.code).join('\n') : '';
    }

    /* Reads one source: ok, auth-needed (a GitHub repo no stored token
     * reaches: it answers 401/404), offline (no uplink), or error. A source
     * that cannot be read keeps the components it listed last. */

    /* read: { cat, codes }, a listing already read with those codes (a code
     * being added), used while they are still the source's; else it is read
     * here. A read whose codes changed while it ran (a code added or removed)
     * is followed by another. */
    checkSource(id, read) {
        const rt = this.src.get(id);
        if (!rt) {
            return Promise.resolve();
        }
        if (rt.checking) {
            return read ? rt.checking.then(() => this.checkSource(id, read)) : rt.checking;
        }
        if (rt.reader.network && !readLease(this.conf).online) {
            rt.status = 'offline';
            rt.answered = false;
            this.changed();
            return Promise.resolve();
        }
        rt.status = 'checking';
        this.changed();
        let used = null;
        rt.checking = this.freshTokens()
            .then(() => {
                used = this.codesKey(rt.def);
                return read && read.codes === used ? read.cat : this.readSource(rt);
            })
            .then((cat) => {
                Object.assign(rt, { components: cat.components, mode: cat.mode, channel: cat.channel || rt.channel, commit: cat.commit || null,
                    offers: cat.offers || [], codeAnswers: this.answersById(rt.def, cat.codes, used, rt.codeAnswers),
                    copyOf: typeof cat.copyOf === 'string' ? cat.copyOf : null,
                    memo: cat.memoKey ? { key: cat.memoKey, cat: JSON.parse(JSON.stringify(cat)) } : null,
                    status: 'ok', error: cat.skipped && cat.skipped.length ? `left out: ${cat.skipped.join('; ')}` : null,
                    checkedAt: Date.now(), answered: true, failed: false });
                if (rt.def.type !== 'usb') {
                    // the listing is written when what it lists changed; the time of each check, small, beside it
                    const listing = (at) => JSON.stringify({ mode: rt.mode, channel: rt.channel, commit: rt.commit,
                        components: rt.components, offers: rt.offers, codes: rt.codeAnswers, checkedAt: at, token: rt.tokenId, public: rt.public,
                        memo: rt.memo && { key: rt.memo.key, skipped: cat.skipped || [], version: this.version } });
                    let was = null;
                    let prevText = null;
                    try {
                        prevText = fs.readFileSync(this.cacheFile(id), 'utf8');
                        was = JSON.parse(prevText).checkedAt;
                    } catch (e) { /* not written yet */ }
                    mkdirp(path.dirname(this.cacheFile(id)), 0o700);
                    if (!was || prevText !== listing(was)) {
                        writeAtomic(this.cacheFile(id), listing(rt.checkedAt));
                    }
                    writeAtomic(this.checkedFile(id), `${rt.checkedAt}\n`);
                }
                console.log(`source ${id}${rt.channel ? ` (${rt.channel})` : ''}${rt.tokenId ? ` with token ${rt.tokenId}` : ''}: ` +
                    `${rt.mode}${rt.commit ? ` ${rt.commit.slice(0, 7)}` : ''}, ` +
                    `${cat.components.map((c) => `${c.id}@${c.version}`).join(' ') || 'nothing'}${rt.error ? `; ${rt.error}` : ''}` +
                    `${cat.apiRequests !== undefined ? `; ${cat.apiRequests} GitHub API requests` : ''}`);
                // in the background: a slow icon host holds up no check
                this.fetchIcons(rt);
                this.recordRequires(id, rt);
                return this.recordContents(id, rt);
            }, (err) => {
                rt.status = err.auth ? 'auth-needed' : 'error';
                rt.failed = true;
                rt.error = err.message;
                rt.answered = err.status !== undefined || !!err.auth;
                console.log(`source ${id}: ${rt.status}: ${err.message}` +
                    `${err.apiRequests !== undefined ? `; ${err.apiRequests} GitHub API requests` : ''}`);
            })
            .then(() => {
                rt.checking = null;
                this.changed();
                if (rt.tokensChanged) {
                    rt.tokensChanged = false;
                    if (rt.status === 'auth-needed' || (rt.tokenId && !this.tokens.get(rt.tokenId))) {
                        rt.tokenId = this.tokens.get(rt.tokenId) ? rt.tokenId : null;
                        this.checkSource(id);
                    }
                }
                if (this.src.get(id) === rt && this.codesKey(rt.def) !== used) {
                    return this.checkSource(id);
                }
                return undefined;
            });
        return rt.checking;
    }

    /* A source's answers to its codes, by code id (codes.json alone holds a
     * code), or null when it answers none (catalogLib.codeAnswer). */
    answersById(def, codes, used, before) {
        if (def.type !== 'https' || !codes) {
            return null;
        }
        // a code added while the read ran keeps the answer it had: this read did not send it
        const sent = (used || '').split('\n');
        return this.codes.of(def.id).reduce((o, c) => {
            const a = sent.indexOf(c.code) >= 0 ? catalogLib.codeAnswer(codes, c.code) : before && before[c.id];
            return a ? Object.assign(o, { [c.id]: a }) : o;
        }, {});
    }

    /* What each component installed from this source requires, recorded in
     * its origin when the source lists the version installed and the
     * origin has no record of it: so it keeps its requirements once no
     * source lists it. */
    recordRequires(id, rt) {
        const origin = this.originOf(id);
        let changed = false;
        rt.components.forEach((c) => {
            const unit = this.aliases[`${origin}:${c.id}`] || c.id;
            const o = this.origins[unit];
            if (o && o.source === origin && !o.requires && this.installedVersion(unit, c.kind) === c.version) {
                o.requires = c.requires || {};
                changed = true;
            }
        });
        if (changed) {
            this.saveOrigins();
        }
    }

    /* The content (sourcesLib.contentThen) of each component installed from
     * this source's branch at a commit whose content its origin does not
     * record, from that commit's tree (read once for all of them). One that
     * cannot be read is tried at the next check, and compared by commit
     * until then; a commit GitHub does not have gets '-'. */
    recordContents(id, rt) {
        const origin = this.originOf(id);
        const trees = {};
        const todo = rt.components.filter((c) => c.contentSpec && c.content).map((c) => {
            const o = this.origins[this.aliases[`${origin}:${c.id}`] || c.id];
            return o && o.source === origin && o.commit && !o.content ? { c, o } : null;
        }).filter(Boolean);
        return todo.reduce((p, t) => p.then(() => {
            if (t.o.commit === t.c.commit) {
                return t.c.content;
            }
            trees[t.o.commit] = trees[t.o.commit] || rt.reader.treeAt(t.o.commit);
            return trees[t.o.commit].then((tree) => sourcesLib.contentThen(tree, t.c.contentSpec), (err) => {
                if (err.status === 404 || err.status === 422 || err.permanent) {
                    return '-';
                }
                throw err;
            });
        }).then((content) => {
            t.o.content = content;
            this.saveOrigins();
        }, (err) => console.log(`source ${id}: ${t.c.id} at ${t.o.commit.slice(0, 7)}: no content: ${err.message}`)), Promise.resolve());
    }

    /* Where an entry's icon is kept: <state_dir>/icons/<sha256>.png, named by
     * the sha256 its source gives, else by source, id, version and URL. */
    iconFile(source, entry) {
        const key = entry.icon.sha256 || sha256(`${source}\0${entry.listedId || entry.id}\0${entry.version}\0${entry.icon.ref}`);
        return path.join(this.conf.state_dir, 'icons', `${key}.png`);
    }

    /* What a failed fetch of an entry's icon is recorded under: source, id,
     * version, URL and sha256, so a new version or a new icon is asked for. */
    iconFailureKey(source, entry) {
        return sha256(`${source}\0${entry.listedId || entry.id}\0${entry.version}\0${entry.icon.ref}\0${entry.icon.sha256 || ''}`);
    }

    /* Writes a checked icon's bytes as file (world-readable, by rename). */
    keepIcon(file, b) {
        mkdirp(path.dirname(file), 0o755);
        fs.writeFileSync(`${file}.tmp`, b, { mode: 0o644 });
        fs.chmodSync(`${file}.tmp`, 0o644);
        fs.renameSync(`${file}.tmp`, file);
    }

    /* Fetches the icons a source's components name that are not kept yet,
     * one source's at a time: a PNG of at most ICON_BYTES, matching its
     * sha256 when the source gives one, kept world-readable for the Store.
     * An installed app's source icon is fetched too: its row shows the
     * installed package's icon (installedIcon), and the source's once the
     * app is removed. An icon that is missing, too big, not a PNG or not its sha256 is not
     * asked for again for that version of the component (and that icon);
     * one that could not be fetched is asked for again a day later; both are
     * kept in state/icon-failures.json across restarts. The component is
     * listed without it. */
    fetchIcons(rt) {
        if (rt.icons) {
            rt.iconsAgain = true;
            return rt.icons;
        }
        const failed = this.iconFailures();
        const due = (c) => {
            const f = failed[this.iconFailureKey(rt.def.id, c)];
            return !fs.existsSync(this.iconFile(rt.def.id, c)) && !(f && (f.missing || f.at > Date.now() - 86400000));
        };
        const todo = rt.components.concat(rt.offers || []).filter((c) => c.icon && due(c));
        if (!todo.length) {
            return Promise.resolve();
        }
        let anyFetched = false;
        let anyFailed = false;
        rt.iconsAgain = false;
        rt.icons = sourcesLib.mapLimit(todo, ICON_PARALLEL, (c) => rt.reader.icon(c)
            .then((b) => {
                if (!sourcesLib.isIcon(b)) {
                    throw Object.assign(new Error(`not a PNG of at most ${sourcesLib.ICON_BYTES} bytes`), { missing: true });
                }
                if (c.icon.sha256 && sha256(b) !== c.icon.sha256) {
                    throw Object.assign(new Error('does not match its sha256'), { missing: true });
                }
                this.keepIcon(this.iconFile(rt.def.id, c), b);
                anyFetched = true;
            })
            .catch((err) => {
                failed[this.iconFailureKey(rt.def.id, c)] = { at: Date.now(),
                    missing: !!(err.missing || err.tooBig || err.status === 404 || err.code === 'ENOENT') };
                anyFailed = true;
                console.log(`source ${rt.def.id}: icon of ${c.id}: ${err.message}`);
            })).then(() => {
            if (anyFailed) {
                this.saveIconFailures();
            }
            if (anyFetched) {
                this.changed();
            }
            const again = rt.iconsAgain;
            rt.icons = null;
            rt.iconsAgain = false;
            if (again) {
                return this.fetchIcons(rt);
            }
            return undefined;
        });
        return rt.icons;
    }

    /* The icons that could not be fetched, by iconFailureKey: { at, missing }. */
    iconFailures() {
        if (!this.iconFailed) {
            try {
                this.iconFailed = readJson(path.join(this.conf.state_dir, 'icon-failures.json'));
            } catch (e) {
                this.iconFailed = {};
            }
        }
        return this.iconFailed;
    }

    saveIconFailures() {
        try {
            mkdirp(this.conf.state_dir, 0o755);
            writeAtomic(path.join(this.conf.state_dir, 'icon-failures.json'), JSON.stringify(this.iconFailed));
        } catch (e) {
            console.log(`icon-failures.json: ${e.message}`);
        }
    }

    /* The icon an installed app's package shows on the car's app list (its
     * rhmiData's first entry point's, sourcesLib.entryIcons), kept as
     * <state_dir>/icons/<sha256>.png for the Store; null without a PNG of
     * at most ICON_BYTES. Every folder on the way is a folder, not a link,
     * and no file is read through one. Read again only when its
     * application.json or the icon file changes. */
    installedIcon(id) {
        this.appIcons = this.appIcons || new Map();
        try {
            const home = appHome(this.conf, id);
            const inside = (rel) => sourcesLib.safePath(home, `rhmiData/${rel}`);
            const stamp = (f) => {
                const st = fs.lstatSync(f);
                return `${st.size}:${st.mtime.getTime()}:${st.ino}`;
            };
            const app = inside('application.json');
            const appStamp = `${app}:${stamp(app)}`;
            const kept = this.appIcons.get(id);
            if (kept && kept.app === appStamp && (!kept.ref || kept.from === `${kept.ref}:${stamp(kept.ref)}`) &&
                (!kept.file || fs.existsSync(kept.file))) {
                return kept.file;
            }
            const ref = sourcesLib.entryIcons(readAppJson(app).application, '').map((r) => {
                try {
                    const f = inside(r);
                    return fs.lstatSync(f).isFile() ? f : null;
                } catch (e) {
                    return null;
                }
            }).find(Boolean) || null;
            const from = ref ? `${ref}:${stamp(ref)}` : null;
            const b = ref ? readAppFile(ref, sourcesLib.ICON_BYTES) : null;
            let file = null;
            if (b && sourcesLib.isIcon(b)) {
                file = path.join(this.conf.state_dir, 'icons', `${sha256(b)}.png`);
                if (!fs.existsSync(file)) {
                    this.keepIcon(file, b);
                }
            }
            this.appIcons.set(id, { app: appStamp, ref, from, file });
            return file;
        } catch (e) {
            this.appIcons.delete(id);
            return null;
        }
    }

    /* Removes the kept icons no source's components name and no installed
     * app shows, and the failures of icons no component names. */
    pruneIcons() {
        const dir = path.join(this.conf.state_dir, 'icons');
        (this.appIcons || new Map()).forEach((k, id) => {
            if (!installedApp(this.conf, id)) {
                this.appIcons.delete(id);
            }
        });
        const keep = Array.from((this.appIcons || new Map()).values()).filter((k) => k.file).map((k) => path.basename(k.file));
        const keys = [];
        this.defs().forEach((d) => {
            const rt = this.src.get(d.id);
            (rt ? rt.components.concat(rt.offers || []) : []).filter((c) => c.icon).forEach((c) => {
                keep.push(path.basename(this.iconFile(d.id, c)));
                keys.push(this.iconFailureKey(d.id, c));
            });
        });
        try {
            fs.readdirSync(dir).filter((n) => keep.indexOf(n) < 0).forEach((n) => rmIfThere(path.join(dir, n)));
        } catch (e) { /* none yet */ }
        const failed = this.iconFailures();
        const gone = Object.keys(failed).filter((k) => keys.indexOf(k) < 0);
        if (gone.length) {
            gone.forEach((k) => delete failed[k]);
            this.saveIconFailures();
        }
    }

    /* The USB media mounted now (README.md, "USB media"). Returns true when
     * the list changed; new ones are read. */
    scanUsb() {
        const found = sourcesLib.usbSources(this.conf.mounts || '/proc/mounts', String(this.conf.usb_roots || '/media').split(/[\s,]+/).filter(Boolean))
            .map((u) => Object.assign({ id: u.id, type: 'usb', label: u.label, root: u.root }, u.loose ? { loose: true } : {}));
        const key = (l) => l.map((u) => `${u.id}\0${u.root}\0${!!u.loose}`).join('\n');
        if (key(found) === key(this.usb)) {
            return false;
        }
        this.usb.forEach((u) => this.src.delete(u.id));
        this.usb = found;
        found.forEach((u) => {
            this.addRuntime(u);
            console.log(`usb: ${u.id} at ${u.root}`);
            this.checkSource(u.id);
        });
        this.changed();
        return true;
    }

    /* auto: one the updater starts itself (at start, its interval, the
     * uplink coming up), which takes the deploy tool's word from a refresh
     * just made; one asked for refreshes. force (its interval): the deploy
     * tool and app-privacy are asked again, whatever answers are kept.
     * light (the Store opening): the sources only, with the deploy tool's
     * last word once this run has had one. */
    check(auto, force, light) {
        // one under way refreshes as forced, or as asked, when such a one comes meanwhile
        this.checkForced = this.checkForced || !!force;
        this.checkAsked = this.checkAsked || (!auto && !light);
        this.checkFull = this.checkFull || !light;
        if (this.checking) {
            return this.checking;
        }
        this.changed();
        this.rebootError = null;
        const uids = this.checkUids();
        this.scanUsb();
        this.scanTokens();
        this.validateTokens();
        this.checking = uids.then(() => Promise.all(this.defs().map((d) => this.checkSource(d.id))))
            .then(() => {
                const rts = this.defs().map((d) => this.src.get(d.id)).filter((rt) => rt && rt.status === 'ok');
                this.iconPass = Promise.all(rts.map((rt) => rt.icons));
                return this.pruneIcons();
            })
            // with or without a refresh: the apps the sources list are taken over and lost ones put back
            .then(() => {
                const forced = this.checkForced;
                const asked = this.checkAsked;
                const full = this.checkFull;
                this.checkForced = false;
                this.checkAsked = false;
                this.checkFull = false;
                if (forced || asked) {
                    return this.refresh(forced);
                }
                // an automatic one takes the start's first refresh while it runs; a light one
                // refreshes too while this run has had none (the unit, providers, previous versions)
                if ((full || !this.refreshedAt) && Date.now() - this.refreshedAt >= REFRESH_FRESH_MS) {
                    return this.bootRefreshing || this.refresh();
                }
                this.takeOver();
                this.repairLost();
                return undefined;
            })
            .then(() => {
                this.checking = null;
                this.repairStale();
                this.changed();
                this.ping();
            });
        return this.checking;
    }

    /* The version installed of id, or null. */
    installedVersion(id, kind) {
        const i = this.installedOf(id, kind);
        return i ? i.version : null;
    }

    /* dep at least min is installed, or dep provides a capability that
     * another installed tool provides: the owner's choice of that provider
     * stands (a component that needs the renderer installs beside another
     * renderer). */
    requirementMet(dep, min) {
        const have = this.installedVersion(dep);
        if (have && catalogLib.compareVersions(have, min) >= 0) {
            return true;
        }
        const r = this.resolved().get(dep);
        const cap = r && r.entry.mguProvides;
        return !!cap && this.providerIds(cap).some((p) => p !== dep);
    }

    /* The row of dep at least min: of source first, else of any source in
     * order. An installed dep only from its own row, the origin that
     * updates it (resolved). */
    findRequirement(dep, min, source) {
        const installed = !!this.installedOf(dep);
        const rows = Array.from(this.resolved().values()).filter((r) => (installed ? r.entry.id === dep : (r.entry.installAs || r.entry.id) === dep) &&
            !r.entry.unlisted && !r.entry.blocked && this.src.get(r.source) && catalogLib.compareVersions(r.entry.version, min) >= 0);
        const order = [source].concat(this.defs().map((d) => d.id));
        return order.map((id) => rows.find((r) => r.source === id)).filter(Boolean)[0] || null;
    }

    /* What installing r takes, requirements first: [{ id, source }]. */
    installPlan(r, chain) {
        const steps = [];
        Object.keys(r.entry.requires).forEach((dep) => {
            const min = r.entry.requires[dep];
            if (chain.indexOf(dep) >= 0) {
                throw new Error(`${r.entry.id} and ${dep} require each other`);
            }
            if (this.requirementMet(dep, min)) {
                return;
            }
            const found = this.findRequirement(dep, min, r.source);
            if (!found) {
                throw new Error(`needs ${dep} ${min} or newer, which no source has`);
            }
            const bad = this.incompatible(found.entry);
            if (bad) {
                throw new Error(`needs ${dep}, but ${bad}`);
            }
            this.installPlan(found, chain.concat([r.entry.id])).forEach((s) => {
                if (!steps.some((x) => x.id === s.id)) {
                    steps.push(s);
                }
            });
        });
        steps.push(Object.assign({ id: r.entry.id, source: r.source }, r.entry.listedId ? { listed: r.entry.listedId } : {},
            r.entry.installAs ? { unit: r.entry.installAs } : {}));
        return steps;
    }

    /* Why item cannot be queued (the other operation on that id is queued
     * or running), or null. */
    conflict(item) {
        const same = this.queue.find((q) => q.id === item.id) || (this.busy && this.busy.id === item.id ? { op: this.busy.op || 'install' } : null);
        const what = { uninstall: 'a removal', rollback: 'a return to the version before' };
        return same && same.op !== item.op ? `${item.id}: ${what[same.op] || 'an install'} is queued or running` : null;
    }

    /* Queues item unless the same is queued or running; returns why it
     * cannot be queued, or null. */
    enqueue(item) {
        const refused = this.conflict(item);
        if (refused || this.queue.some((q) => q.id === item.id) || (this.busy && this.busy.id === item.id)) {
            return refused;
        }
        delete this.errors[item.id];
        this.putAside(item.unit || item.id);
        this.queue.push(item);
        return null;
    }

    /* Why entry is not for this head unit (its mguHmi), or null. */
    incompatible(entry) {
        const hmi = this.unit && this.unit.hmi;
        if (catalogLib.compat(entry.mguHmi, hmi) !== 'no') {
            return null;
        }
        const name = (h) => (h === 'ID7' ? 'iDrive 7' : h === 'ID8' ? 'iDrive 8' : h);
        return `${entry.title} is for ${entry.mguHmi.map(name).join(' and ')}; this head unit is ${name(hmi)}`;
    }

    /* Queues an install of id, after the requirements it lacks. One that
     * is not for this head unit is refused. auto: the updater's own repair
     * (repairStale), which leaves the deploy tool's safe mode on; an install
     * asked for (the Store, the phone page) of one queued so leaves it. */
    request(id, auto) {
        if (this.rebooting) {
            return 'the head unit is restarting';
        }
        const r = this.resolved().get(id);
        if (!r) {
            return `${id} is not in any source`;
        }
        if (r.entry.blocked) {
            return r.entry.blocked;
        }
        if (r.entry.unlisted) {
            return `${id} is installed, and no source of its own lists it`;
        }
        if (!this.src.get(r.source)) {
            return `${id} is in no source`;
        }
        const bad = this.incompatible(r.entry);
        if (bad) {
            this.errors[id] = bad;
            this.changed();
            return bad;
        }
        // a capability it needs: some installed tool provides it
        const lacking = (r.entry.mguNeeds || []).filter((cap) => !this.providerIds(cap).length)[0];
        if (lacking) {
            const offer = Array.from(this.resolved().values()).filter((o) => o.entry.mguProvides === lacking).map((o) => o.entry.title);
            const why = `${r.entry.title} needs a ${lacking}: install ${offer.length ? offer.join(' or ') : 'one'} first`;
            this.errors[id] = why;
            this.changed();
            return why;
        }
        let steps;
        try {
            steps = this.installPlan(r, []);
        } catch (e) {
            this.errors[id] = e.message;
            this.changed();
            return null;
        }
        const items = steps.map((s) => Object.assign({ op: 'install', id: s.id, source: s.source }, s.listed ? { listed: s.listed } : {},
            s.unit ? { unit: s.unit } : {}, auto ? { auto: true } : {}));
        const refused = items.map((i) => this.conflict(i)).filter(Boolean)[0];
        if (refused) {
            return refused;
        }
        items.forEach((i) => this.enqueue(i));
        if (!auto) {
            this.queue.filter((q) => q.op === 'install' && items.some((i) => i.id === q.id)).forEach((q) => delete q.auto);
        }
        this.changed();
        if (!this.busy) {
            this.next();
        }
        return null;
    }

    /* Whether an install of id is queued or running. */
    asked(id) {
        return (!!this.busy && this.busy.id === id) || this.queue.some((q) => q.id === id);
    }

    /* The ids of the installed tools providing cap. */
    providerIds(cap) {
        return (this.providers[cap] || []).map((x) => x.id);
    }

    /* The version id goes back to with Undo update, or null where it is not
     * offered: the deploy tool keeps one, and going back strands nothing.
     * The updater, the deploy tool and the Store never go back this way
     * (the Store goes back by itself when its update does not start), nor
     * a version below what an installed component or the updater requires. */
    undoTo(id) {
        const prev = this.previous[id];
        if (!prev || this.kept().indexOf(id) >= 0) {
            return null;
        }
        const needed = Array.from(this.resolved().values()).some((o) => {
            const min = (o.entry.requires || {})[id];
            return min && o.entry.id !== id && this.installedVersion(o.entry.installAs || o.entry.id, o.entry.kind) &&
                catalogLib.compareVersions(prev, min) < 0;
        });
        return needed ? null : prev;
    }

    /* Set up: the deploy tool lays the tool again from its kept copy with
     * its install step (setup), for a tool that needs it. */
    requestSetup(id) {
        if (this.rebooting) {
            return 'the head unit is restarting';
        }
        const r = this.resolved().get(id);
        const unit = r ? r.entry.installAs || id : id;
        if (!this.setup[unit]) {
            return `${id} needs no setup`;
        }
        const refused = this.enqueue(Object.assign({ op: 'setup', id }, unit !== id ? { unit } : {}));
        if (refused) {
            return refused;
        }
        this.changed();
        if (!this.busy) {
            this.next();
        }
        return null;
    }

    /* The deploy tool's relay (a stale tool's files laid again, its install
     * step left) or setup (laid again with it). */
    setUpTool(item) {
        const id = item.unit || item.id;
        this.busy = { id: item.id, op: item.op, phase: 'install' };
        this.changed();
        console.log(`${id}: ${item.op === 'setup' ? 'set up from the copy the deploy tool keeps' : 'its files laid again'}`);
        return this.deployTool([item.op, id, '--yes'].concat(item.op === 'relay' ? ['--keep-safe-mode'] : []))
            .then((code) => {
                if (code !== 0 && code !== GUARD_STOPPED) {
                    throw new Error(`${item.op === 'setup' ? 'setup' : 'laying it again'} failed${this.deployError ? ': ' + this.deployError : ''}`);
                }
            })
            .catch((err) => {
                console.log(`${id}: ${err.message}`);
                this.errors[item.id] = err.message;
            })
            .then(() => this.refresh())
            .then(() => {
                this.busy = null;
                this.changed();
                return false;
            });
    }

    /* Queues id's return to its version before (undoTo). */
    requestRollback(id) {
        if (this.rebooting) {
            return 'the head unit is restarting';
        }
        const r = this.resolved().get(id);
        if (!r) {
            return `${id} is not in any source`;
        }
        const unit = r.entry.installAs || id;
        if (!this.installedVersion(unit, r.entry.kind) || !this.undoTo(unit)) {
            return `${id} cannot go back to an earlier version`;
        }
        const refused = this.enqueue(Object.assign({ op: 'rollback', id }, unit !== id ? { unit } : {}));
        if (refused) {
            return refused;
        }
        this.changed();
        if (!this.busy) {
            this.next();
        }
        return null;
    }

    /* The deploy tool's rollback of a component to its version before. why:
     * the reason it goes back (the Store's update that did not start), kept
     * as its error with the outcome. */
    rollback(item) {
        const key = item.id;
        const id = item.unit || item.id;
        const from = this.installedVersion(id);
        const to = this.previous[id] || null;
        this.busy = { id: key, op: 'rollback', phase: 'install' };
        this.changed();
        console.log(`${id}: back to ${this.previous[id] || 'its version before'}`);
        return this.deployTool(['rollback', id, '--yes'].concat(item.auto ? ['--keep-safe-mode'] : []))
            .then((code) => {
                if (code !== 0 && code !== GUARD_STOPPED) {
                    const why = this.deployError;
                    throw new Error(code === 2 ? `${why || 'refused by the deploy tool'}; nothing changed` :
                        `going back failed${why ? ': ' + why : ''}`);
                }
                if (code === GUARD_STOPPED) {
                    // the deploy tool keeps the version it goes back to for the next start
                    const back = to || 'the version before';
                    console.log(`${id}: the deploy tool's MainApp guard stopped going back; ${back} comes back at the next start`);
                    if (item.why) {
                        this.errors[key] = `${item.why}; ${back} comes back at the next start`;
                    }
                    return;
                }
                const now = this.installedVersion(id);
                console.log(`${id}: ${from} -> ${now}`);
                if (item.why) {
                    this.errors[key] = `${item.why}; ${now} is back`;
                }
            })
            .catch((err) => {
                console.log(`${id}: ${err.message}`);
                this.errors[key] = item.why ? `${item.why}; ${err.message}` : err.message;
            })
            .then(() => this.refresh())
            .then(() => {
                this.writeSecrets();
                this.busy = null;
                this.changed();
                return false;
            });
    }

    /* What the last start's check found wrong with id, while that is still
     * so: the version rolled back to, or the one that failed, installed. */
    verifyError(id) {
        const v = this.lastVerify[id];
        const have = v && this.installedVersion(id);
        if (!have) {
            return null;
        }
        if (v.rolledBack && have === v.previous) {
            return `${v.version} did not work after the restart (${v.why}); ${v.previous} is back`;
        }
        return !v.rolledBack && have === v.version ? `${v.version} did not work after the restart: ${v.why}` : null;
    }

    /* ---- the Store's update stands once the new Store starts ---- */

    /* A new Store version installs: once it is installed, its tile must
     * show if it did before, and the Store must say hello once it runs. */
    armStoreTrial() {
        if (this.running && this.storeTrial && !this.storeTrialTimer) {
            this.storeTrialTimer = setInterval(() => this.watchStoreTrial(), 1000);
        }
    }

    disarmStoreTrial() {
        if (this.storeTrialTimer) {
            clearInterval(this.storeTrialTimer);
            this.storeTrialTimer = null;
        }
    }

    startStoreTrial(version, auto) {
        this.storeTrial = { version, tileBefore: storeTileShows(this.conf), seenAt: 0, since: 0, auto: !!auto };
        mkdirp(this.conf.state_dir, 0o755);
        writeDurable(path.join(this.conf.state_dir, 'store-trial.json'), JSON.stringify(Object.assign({ version, tileBefore: this.storeTrial.tileBefore },
            auto ? { auto: true } : {})));
        this.armStoreTrial();
    }

    endStoreTrial() {
        this.storeTrial = null;
        this.disarmStoreTrial();
        rmIfThere(path.join(this.conf.state_dir, 'store-trial.json'));
    }

    /* {op: "hello", id, version, language, progress}: a client says what it
     * is. The Store on trial saying it ends the trial. Nothing is answered;
     * a client that names another language than before gets the state again
     * with that language's texts (textsIn). */
    hello(req, s) {
        this.storeHello(req);
        if (!s) {
            return;
        }
        const was = this.said.get(s);
        const said = saidOf(req);
        this.said.set(s, said);
        if (said.language !== ((was && was.language) || null)) {
            this.send([s]);
        }
    }

    storeHello(req) {
        const t = this.storeTrial;
        if (t && req.id === this.conf.store_app && req.version === t.version) {
            console.log(`${req.id}@${t.version}: started and connected`);
            this.endStoreTrial();
        }
    }

    /* While the Store's update is on trial and that version is installed:
     * a tile that showed before must show again within STORE_HELLO_MS, and
     * once a process of the Store runs, it has STORE_HELLO_MS to say hello;
     * else it goes back to its version before (or, with none kept, says why). */
    watchStoreTrial() {
        const t = this.storeTrial;
        const id = this.conf.store_app;
        if (!t || this.busy || this.queue.length || this.installedVersion(id, 'app') !== t.version) {
            return;
        }
        t.since = t.since || Date.now();
        let why = null;
        if (t.tileBefore && !storeTileShows(this.conf) && Date.now() - t.since >= STORE_HELLO_MS) {
            why = `${t.version}'s tile does not show`;
        } else if (!t.seenAt) {
            if (storeRunning(this.conf)) {
                t.seenAt = Date.now();
                console.log(`${id}@${t.version}: started; waiting for it to connect`);
            }
            return;
        } else if (Date.now() - t.seenAt >= STORE_HELLO_MS) {
            why = `${t.version} did not start`;
        }
        if (!why) {
            return;
        }
        console.log(`${id}@${t.version}: ${why}`);
        this.endStoreTrial();
        if (!this.previous[id]) {
            this.errors[id] = why;
            this.changed();
            return;
        }
        // the rollback of a repair's update keeps the deploy tool's safe mode, as that update did
        this.enqueue(Object.assign({ op: 'rollback', id, why }, t.auto ? { auto: true } : {}));
        this.errors[id] = why;
        this.changed();
        this.next();
    }

    /* Whether row r of id (in all, this.resolved()) may remove it: the row
     * of the origin that installed (or queued) it, marked uninstallable,
     * and id none the updater never removes (unremovable). */
    removableRow(id, r, all) {
        const unit = r.entry.installAs || id;
        const rec = this.origins[unit];
        const owner = this.installedOf(unit, r.entry.kind) ? all.get(unit) || r :
            rec ? Array.from(all.values()).find((o) => (o.entry.installAs || o.entry.id) === unit && this.originOf(o.source) === rec.source) || r : r;
        return owner === r && r.entry.uninstallable && this.unremovable().indexOf(r.entry.installAs || id) < 0;
    }

    /* What the component of row o requires: its row's requirements and,
     * for an installed one, those its origin recorded at its install, which
     * stand when no source lists it any more. */
    needs(o) {
        const rec = this.origins && this.origins[o.entry.installAs || o.entry.id];
        return rec && rec.requires && typeof rec.requires === 'object' ? Object.assign({}, rec.requires, o.entry.requires) : o.entry.requires;
    }

    /* Why installed id stays when it and the ids in along are removed: an
     * installed component besides them, its removal not queued for the next
     * start (iDrive 8), requires it, or needs a capability only they
     * provide; null when nothing keeps it. */
    keptBy(id, all, along) {
        const besides = (o) => along.indexOf(o.entry.id) < 0 && this.installedVersion(o.entry.id, o.entry.kind) &&
            this.nextStart[o.entry.installAs || o.entry.id] !== 'remove';
        const needs = Array.from(all.values()).find((o) => this.needs(o)[id] && besides(o));
        if (needs) {
            return `${needs.entry.title} needs ${id}`;
        }
        const r = all.get(id);
        const cap = r && r.entry.mguProvides;
        const needer = cap && !this.providerIds(cap).some((p) => along.indexOf(p) < 0) &&
            Array.from(all.values()).find((o) => (o.entry.mguNeeds || []).indexOf(cap) >= 0 && besides(o));
        return needer ? `${needer.entry.title} needs a ${cap}: remove it first, or install another ${cap}` : null;
    }

    /* Installed active component dependency index for requiredAlone(). */
    depGraph(all) {
        return this.once('depGraph', () => {
            const requirers = new Map();
            const capNeeders = new Map();
            const add = (map, k, v) => {
                let s = map.get(k);
                if (!s) {
                    s = [];
                    map.set(k, s);
                }
                s.push(v);
            };
            all.forEach((o) => {
                if (!this.installedVersion(o.entry.id, o.entry.kind) || this.nextStart[o.entry.installAs || o.entry.id] === 'remove') {
                    return;
                }
                const n = this.needs(o) || {};
                Object.keys(n).forEach((dep) => {
                    if (n[dep]) {
                        add(requirers, dep, o.entry.id);
                    }
                });
                (o.entry.mguNeeds || []).forEach((cap) => add(capNeeders, cap, o.entry.id));
            });
            return { requirers, capNeeders };
        });
    }

    /* The installed tools that only installed app id requires, itself or
     * through them, which its removal may take along: each one its row may
     * remove and nothing else installed keeps, a tool before those it
     * requires. */
    requiredAlone(id, all) {
        const app = all.get(id);
        if (!app || app.entry.kind !== 'app' || !this.installedVersion(app.entry.installAs || id, 'app')) {
            return [];
        }
        const firstNeeds = this.needs(app) || {};
        const seed = Object.keys(firstNeeds).filter((tid) => firstNeeds[tid] && tid !== id);
        if (!seed.length) {
            return [];
        }
        const { requirers, capNeeders } = this.depGraph(all);
        const set = new Set([id]);
        const candidates = new Set(seed);
        const keptOutside = (tid, t) => {
            const reqs = requirers.get(tid);
            if (reqs && reqs.some((rId) => rId !== tid && !set.has(rId))) {
                return true;
            }
            const cap = t.entry.mguProvides;
            if (cap && !this.providerIds(cap).some((p) => p !== tid && !set.has(p))) {
                const needers = capNeeders.get(cap);
                if (needers && needers.some((nId) => nId !== tid && !set.has(nId))) {
                    return true;
                }
            }
            return false;
        };
        let grew = true;
        while (grew) {
            grew = false;
            candidates.forEach((tid) => {
                if (set.has(tid)) {
                    return;
                }
                const t = all.get(tid);
                if (!t || t.entry.kind !== 'tool' || !this.installedVersion(t.entry.installAs || tid, 'tool') ||
                    !this.removableRow(tid, t, all) || keptOutside(tid, t)) {
                    return;
                }
                set.add(tid);
                grew = true;
                const tn = this.needs(t) || {};
                Object.keys(tn).forEach((d) => {
                    if (tn[d] && !set.has(d)) {
                        candidates.add(d);
                    }
                });
            });
        }
        const left = Array.from(set).slice(1);
        const out = [];
        while (left.length) {
            const i = left.findIndex((t) => !left.some((o) => this.needs(all.get(o))[t]));
            out.push(left.splice(Math.max(i, 0), 1)[0]);
        }
        return out;
    }

    /* Queues a removal of id: one its row marks uninstallable, installed
     * (or its install queued for the next start), that nothing installed,
     * nor the updater itself, requires; then of each of tools, which must
     * be among the tools only id requires (requiredAlone). Of one not
     * installed whose change the last start failed to apply, it puts the
     * failure aside. */
    requestUninstall(id, tools) {
        if (this.rebooting) {
            return 'the head unit is restarting';
        }
        const all = this.resolved();
        const r = all.get(id);
        if (!r) {
            return `${id} is not in any source`;
        }
        const unit = r.entry.installAs || id;
        // the row of the origin that installed (or queued) the id decides
        if (!this.removableRow(id, r, all)) {
            return `${id} cannot be removed`;
        }
        // an install queued for the next start (iDrive 8) is dropped from the deploy tool's queue
        if (!this.installedVersion(unit, r.entry.kind) && !(id === APP_MANAGER && this.amPresent()) && this.nextStart[unit] !== 'install' &&
            !this.placed(unit, r.entry.kind)) {
            const failed = this.applyError(unit);
            if (failed && !failed.unlisted && !this.queue.some((q) => q.id === id) && !(this.busy && this.busy.id === id)) {
                console.log(`${unit}: the failed ${failed.op} at the start put aside`);
                this.putAside(unit);
                this.changed();
                return null;
            }
            if (!failed || !failed.unlisted) {
                return `${id} is not installed`;
            }
        }
        // nothing installed requires it or needs a capability only it provides
        const kept = this.keptBy(id, all, [id]);
        if (kept) {
            return kept;
        }
        const along = Array.isArray(tools) ? tools.filter((t, i) => tools.indexOf(t) === i) : [];
        const alone = along.length ? this.requiredAlone(id, all) : [];
        const stray = along.filter((t) => alone.indexOf(t) < 0 || this.keptBy(t, all, [id].concat(along)))[0];
        if (stray) {
            return `${stray} cannot be removed with ${id}`;
        }
        const items = [{ op: 'uninstall', id }].concat(alone.filter((t) => along.indexOf(t) >= 0).map((t) => ({ op: 'uninstall', id: t, along: id })))
            .map((q) => {
                const as = all.get(q.id).entry.installAs || q.id;
                return Object.assign(q, as !== q.id ? { unit: as } : {});
            });
        const refused = items.map((q) => this.conflict(q)).filter(Boolean)[0];
        if (refused) {
            return refused;
        }
        items.forEach((q) => this.enqueue(q));
        this.changed();
        if (!this.busy) {
            this.next();
        }
        return null;
    }

    /* The restarts asked for within the last hour (ms), from reboots.json;
     * times ahead of the clock (set back since) are left out. */
    rebootTimes(now) {
        let at = [];
        try {
            at = readJson(path.join(this.conf.state_dir, 'reboots.json')).at;
        } catch (e) { /* none yet */ }
        return (Array.isArray(at) ? at : []).filter((t) => Number.isFinite(t) && t <= now && now - t < HOUR_MS);
    }

    /* Why a restart cannot be asked for yet and in how many ms it can (the
     * longest of the limits that hold it back), or null when it can
     * (REBOOT_MIN_UPTIME_S, REBOOT_SPACING_MS, REBOOT_HOUR_MAX). */
    rebootWait(now) {
        const up = uptimeS(this.conf);
        if (up === null) {
            return { why: 'the head unit\'s uptime is unknown', ms: 0 };
        }
        const times = this.rebootTimes(now);
        const waits = [];
        if (up < REBOOT_MIN_UPTIME_S) {
            waits.push({ why: 'too soon after start-up', ms: (REBOOT_MIN_UPTIME_S - up) * 1000 });
        }
        const last = Math.max.apply(null, [-Infinity].concat(times));
        if (now - last < REBOOT_SPACING_MS) {
            waits.push({ why: 'too soon after the last restart', ms: last + REBOOT_SPACING_MS - now });
        }
        if (times.length >= REBOOT_HOUR_MAX) {
            waits.push({ why: `${times.length} restarts in the last hour`, ms: Math.min.apply(null, times) + HOUR_MS - now });
        }
        return waits.reduce((a, w) => (!a || w.ms > a.ms ? w : a), null);
    }

    /* Restarts the head unit with the `reboot` command (updater.conf), on the
     * Store's request. Refused while an install runs or waits, so a restart
     * never cuts one short. A restart someone tapped (tapped: the Store's,
     * with the secret) runs at once; any other is held to the limits
     * (rebootWait), with rebootError saying why and when a restart can be
     * asked for, until then, and is in reboots.json, on disk, before the
     * command runs. Installs asked for afterwards are refused. A command that
     * cannot run, exits non-zero or prints nsm_control's "[Error. <why>]" (it
     * exits 0 then too) does not count against the limits; it, or a unit
     * still up after REBOOT_WAIT_MS, ends the restart with rebootError until
     * the next check. */
    reboot(tapped) {
        if (this.busy || this.queue.length) {
            return 'an install is running';
        }
        if (this.rebooting) {
            return null;
        }
        const argv = String(this.conf.reboot || '').split(/\s+/).filter(Boolean);
        if (!argv.length) {
            return 'no reboot command configured';
        }
        const now = Date.now();
        const record = (times) => writeDurable(path.join(this.conf.state_dir, 'reboots.json'), JSON.stringify({ at: times }));
        if (!tapped) {
            const wait = this.rebootWait(now);
            if (wait) {
                return this.rebootRefused(wait.ms > 0 ? `${wait.why}, possible in ${Math.max(1, Math.ceil(wait.ms / 60000))} min` : wait.why, wait.ms);
            }
            try {
                mkdirp(this.conf.state_dir, 0o755);
                record(this.rebootTimes(now).concat(now));
            } catch (e) {
                return this.rebootRefused(`cannot record the restart: ${e.message}`, 0);
            }
        }
        const failed = (why, counts) => {
            if (!this.rebooting) {
                return;
            }
            clearTimeout(timer);
            this.rebooting = false;
            this.rebootError = why;
            console.log(`restart failed: ${why}`);
            if (!counts && !tapped) {
                try {
                    record(this.rebootTimes(Date.now()).filter((t) => t !== now));
                } catch (e) {
                    console.log(`restart record: ${e.message}`);
                }
            }
            this.changed();
        };
        clearTimeout(this.rebootErrorTimer);
        this.rebooting = true;
        this.rebootError = null;
        this.changed();
        console.log(`restarting the head unit: ${argv.join(' ')}`);
        markRestart(this.conf);
        const timer = setTimeout(() => failed('the head unit did not restart', true), REBOOT_WAIT_MS);
        cp.execFile(argv[0], argv.slice(1), { timeout: 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
            const refused = /\[Error\.\s*([^\]]*)\]/.exec(stdout);
            if (err || refused) {
                failed(refused ? refused[1] : String(stderr).trim().split('\n').pop() || err.message.split('\n')[0], false);
            }
        });
        return null;
    }

    /* The Store's Leave safe mode: the deploy tool's safe-mode off, then its
     * state again. Refused while an install runs or waits (the next install
     * that goes through leaves it too). */
    leaveSafeMode() {
        if (this.busy || this.queue.length) {
            return 'an install is running';
        }
        if (!this.safeMode || this.leavingSafeMode) {
            return null;
        }
        this.leavingSafeMode = true;
        console.log('leaving safe mode');
        cp.execFile(this.conf.deploy, ['safe-mode', 'off', '--yes'], { timeout: 120000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
            if (err) {
                console.log(`safe mode not left: ${String(stderr).trim().split('\n').pop() || err.message}`);
            }
            this.refresh().then(() => {
                this.leavingSafeMode = false;
                this.changed();
            });
        });
        return null;
    }

    /* A restart refused for why: rebootError says so for ms (until the next
     * check without ms), and the request is answered with it. */
    rebootRefused(why, ms) {
        console.log(`restart refused: ${why}`);
        clearTimeout(this.rebootErrorTimer);
        this.rebootError = why;
        if (ms > 0) {
            this.rebootErrorTimer = setTimeout(() => {
                if (this.rebootError === why) {
                    this.rebootError = null;
                    this.changed();
                }
            }, ms);
            if (this.rebootErrorTimer.unref) {
                this.rebootErrorTimer.unref();
            }
        }
        this.changed();
        return why;
    }

    /* Takes the next request: the deploy tool's own install first, since
     * every other install goes through it; then the first that does not
     * need a newer updater than this one; when only requests that need one
     * are left, the updater's own update (the rest of the queue is kept for
     * the new version, queue.json), else last, since it restarts the
     * daemon; the Store's own install after all of them, since it closes
     * the Store. */
    next() {
        const entryNeedsSelf = (entry, source, seen) => {
            if (!entry || !entry.requires) {
                return false;
            }
            return Object.keys(entry.requires).some((dep) => {
                const min = entry.requires[dep];
                if (this.requirementMet(dep, min)) {
                    return false;
                }
                if (dep === SELF) {
                    return true;
                }
                if (seen.has(dep)) {
                    return false;
                }
                seen.add(dep);
                const queued = this.queue.find((x) => x.op === 'install' && (x.unit || x.id) === dep);
                if (queued) {
                    return needsSelf(queued, seen);
                }
                const found = this.findRequirement(dep, min, source);
                return !!found && entryNeedsSelf(found.entry, found.source, seen);
            });
        };
        const needsSelf = (q, seen) => {
            const rt = q.op === 'install' && q.id !== SELF && this.src.get(q.source);
            const own = rt && rt.components.find((c) => c.id === (q.listed || q.id));
            return entryNeedsSelf(own, q.source, seen || new Set([q.unit || q.id]));
        };
        const store = (q) => q.op === 'install' && (q.unit || q.id) === this.conf.store_app;
        let i = this.queue.findIndex((q) => q.op === 'install' && q.id === this.conf.deploy_tool && !needsSelf(q));
        if (i < 0) {
            i = this.queue.findIndex((q) => q.id !== SELF && !needsSelf(q) && !store(q));
        }
        if (i < 0) {
            i = this.queue.findIndex((q) => q.id === SELF);
        }
        if (i < 0) {
            i = Math.max(0, this.queue.findIndex((q) => !needsSelf(q)));
        }
        const item = this.queue.splice(i, 1)[0];
        if (!item) {
            this.ctx.batch.clear();
            this.busy = null;
            this.changed();
            return;
        }
        (item.op === 'uninstall' ? this.uninstall(item) : item.op === 'rollback' ? this.rollback(item) :
            item.op === 'relay' || item.op === 'setup' ? this.setUpTool(item) :
            item.op === 'adopt' ? this.adopt() : item.op === 'restore' ? this.restore(item) : this.install(item)).then((handover) => {
            if (handover) {
                this.handover();
                return;
            }
            this.next();
        });
    }

    saveOrigins() {
        mkdirp(this.conf.state_dir, 0o755);
        writeDurable(path.join(this.conf.state_dir, 'origins.json'), JSON.stringify(this.origins, null, 1));
    }

    saveAliases() {
        mkdirp(this.conf.state_dir, 0o755);
        writeDurable(path.join(this.conf.state_dir, 'aliases.json'), JSON.stringify(this.aliases, null, 1));
    }

    /* The deploy tool's SDK donor (`sdk-donor --json`: { path, module }), for
     * a repo's build script: the donor bundle, and the folder of the oap-sdk
     * module generated from it (mgu-deploy 0.3.2 and newer; else null). */
    sdkDonor() {
        return new Promise((resolve, reject) => {
            cp.execFile(this.conf.deploy, ['sdk-donor', '--json'], { timeout: 300000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
                let d = null;
                try {
                    d = JSON.parse(String(stdout).trim().split('\n').pop());
                } catch (e) { /* no answer */ }
                if (err || !d || typeof d.path !== 'string' || !d.path) {
                    const why = /mgu-deploy: (.+)/.exec(String(stderr)) || /mgu-deploy: (.+)/.exec(String(stdout));
                    reject(new Error(`no SDK donor for the build${why ? `: ${why[1]}` : ''}`));
                    return;
                }
                resolve({ path: d.path, module: typeof d.module === 'string' && d.module ? d.module : null });
            });
        });
    }

    /* The bytes to hand the deploy tool for entry: the file a catalog or a
     * release lists, or a repo-tree component packed from the repo's files
     * at its commit (a source package or tool kit), or the package the
     * repo's build script makes. own: the entry as its source lists it;
     * entry: the same under the id it installs as, which for an app placed
     * beside another one's id (place) is built from a copy made over to
     * that id (sourcesLib.renameApp), and must come out as that id. */
    artifact(rt, entry, own, opts) {
        // a download's own total: a whole repo read after some of its files has another
        const progress = (bytes, total) => {
            this.busy.progress = bytes;
            if (total) {
                this.busy.total = total;
            }
            this.progressed();
        };
        if (!entry.path) {
            return rt.reader.artifact(entry, progress, opts);
        }
        // a build script needs the whole repo, or its folder and the shared files it names; packing, the
        // component's folder. A public repo's are read file by file (sources.js partFiles)
        const files = (paths) => rt.reader.files(entry.commit, progress, entry.script ? null : entry.path, paths);
        // a build's donor is looked up while its files download
        const donorLookup = entry.script ? this.sdkDonor() : null;
        if (donorLookup) {
            donorLookup.catch(() => { /* the build reports it */ });
        }
        const firstPaths = rt.public ? sourcesLib.partPaths(entry) : null;
        // a folder too big to hand a build whole (a stick that holds more than the repo): the app's own
        // folder, its shared files and the script
        const read = files(firstPaths).catch((err) => {
            if (!(err.tooBig && entry.script && !rt.reader.network)) {
                throw err;
            }
            const why = `${err.message}; the build gets ${sourcesLib.buildPaths(own).join(', ')}`;
            console.log(`${entry.id}: ${why}`);
            return files(sourcesLib.buildPaths(own)).then((got) => Object.assign(got, { narrowed: why }));
        });
        return read.then((first) => {
            const prepare = (got) => {
                const job = { entry: own, files: entry.script ? got : sourcesLib.subtree(got, entry.path) };
                return own.id === entry.id ? job : sourcesLib.renameApp(own, job.files, entry.id);
            };
            if (!entry.script) {
                const made = prepare(first);
                return sourcesLib.packComponent(made.entry, made.files);
            }
            this.busy.phase = 'build';
            this.changed();
            this.building = true;
            const built = () => {
                this.building = false;
                if (this.uidsPending) {
                    this.checkUids();
                }
            };
            const build = (got, lookup) => Promise.resolve().then(() => prepare(got)).then((made) => lookup()
                    // a network build's proxy runs as the fetch uid: once the uplink lets it out
                    .then((donor) => new Promise((resolve) => setTimeout(resolve, Math.max(0, (this.fetcher.notBefore || 0) - Date.now())))
                        .then(() => donor))
                    .then((donor) => this.buildIn(made, donor, opts && opts.to)));
            // a build that fails with only the files it names is run again with the whole repo
            return build(first, () => donorLookup)
                .catch((err) => {
                    if (first.narrowed) {
                        err.message = `${err.message} (${first.narrowed})`;
                    }
                    if (!first.partial) {
                        throw err;
                    }
                    console.log(`${entry.id}: the build failed with its own and its shared files (${err.message}); again with the whole repo`);
                    Object.assign(this.busy, { phase: 'download', progress: 0, total: null });
                    this.changed();
                    return files(null).then((whole) => {
                        this.busy.phase = 'build';
                        this.changed();
                        return build(whole, () => donorLookup);
                    });
                })
                .then((bytes) => {
                    built();
                    return bytes;
                }, (err) => {
                    built();
                    throw err;
                })
                .then((bytes) => (own.id === entry.id ? bytes : sourcesLib.packageId(Buffer.isBuffer(bytes) ? bytes : bytes.file, Number(this.conf.build_max_bytes) || 200 << 20)
                    .then((out) => {
                        if (out !== entry.id) {
                            throw new Error(`the build of ${own.id} as ${entry.id} made ${out}: it cannot install beside ${own.id}`);
                        }
                        return bytes;
                    })));
        }, (err) => {
            // a failed download ends once the donor lookup it started has
            const rethrow = () => {
                throw err;
            };
            return donorLookup ? donorLookup.then(rethrow, rethrow) : Promise.reject(err);
        });
    }

    /* A build of made ({ entry, files }) with donor: in RAM with three times
     * its repo's size as its room when that fits, run again in state_dir
     * when it needs more. */
    buildIn(made, donor, to) {
        if (this.ctx.batch && this.ctx.batch.releaseMem) {
            this.ctx.batch.releaseMem();
        }
        const repo = made.files.reduce((n, f) => n + f.data.length, 0);
        const need = Math.min(3 * repo, Number(this.conf.build_max_bytes) || Infinity);
        const room = this.scratch.take(need);
        const run = (r) => runBuild({ conf: this.conf, entry: made.entry, files: made.files, donor: donor.path, sdk: donor.module,
            lease: readLease(this.conf), log: (l) => console.log(l), base: r.dir, maxBytes: r.ram ? need : 0, to });
        return run(room).then((bytes) => {
            room.release();
            return bytes;
        }, (err) => {
            room.release();
            if (!err.overRoom) {
                throw err;
            }
            console.log(`build ${made.entry.id}: ${err.message} in RAM; again in ${this.conf.state_dir}`);
            return run({ dir: this.conf.state_dir, ram: false });
        });
    }

    /* Downloads (or builds), verifies and installs one component. Resolves
     * true when the updater installed a new version of itself. */
    install(item) {
        // the row's id; the id it installs as
        const key = item.id;
        const sizeOf = (got) => (Buffer.isBuffer(got) ? got.length : got.size);
        const hashOf = (got) => {
            if (!Buffer.isBuffer(got)) {
                return got.sha256;
            }
            if (!got._sha256) {
                got._sha256 = sha256(got);
            }
            return got._sha256;
        };
        const matches = (got) => !((entry.artifact.size && sizeOf(got) !== entry.artifact.size) ||
            (entry.artifact.sha256 && hashOf(got) !== entry.artifact.sha256));
        const id = item.unit || item.id;
        const rt = this.src.get(item.source);
        const own = rt && rt.components.find((c) => c.id === (item.listed || key));
        if (!own) {
            this.errors[key] = 'no longer in its source';
            return Promise.resolve(false);
        }
        const entry = own.id !== id ? under(own, id) : own;
        // for usage statistics: a first install, from a public repo (null otherwise)
        const had = !!this.installedVersion(id, entry.kind);
        const repo = this.publicRepo(this.originOf(item.source));
        // an uplink installed without internet (from a stick) has none to give back
        const wasOnline = readLease(this.conf).online;
        this.busy = { id: key, op: 'install', phase: 'download', progress: 0, total: entry.artifact.size || null };
        this.changed();
        console.log(`${id}@${entry.version}: download from ${item.source}${entry.revision ? ` at ${entry.revision}` : ''}` +
            `${entry.artifact.size ? ` (${entry.artifact.size} bytes)` : ''}`);
        // the checked bytes, root's alone, are what the deploy tool reads: in RAM when they fit
        let room = null;
        let verified = null;
        const releaseVerified = () => {
            if (verified) {
                rmIfThere(verified);
                verified = null;
            }
            if (room) {
                room.release();
                room = null;
            }
        };
        const allocVerified = (size) => {
            releaseVerified();
            room = this.scratch.take(size);
            verified = path.join(room.dir, 'verified', entry.artifact.name);
            mkdirp(path.dirname(verified), 0o700);
            return verified;
        };
        const trial = path.join(this.conf.tool_root, SELF, 'trial');
        const self = id === SELF;
        const toolDir = path.join(this.conf.tool_root, id);
        const bounceBefore = this.lastBounceAt;
        let before = null;
        return Promise.resolve()
            .then(() => {
                Object.keys(entry.requires).forEach((dep) => {
                    if (!this.requirementMet(dep, entry.requires[dep])) {
                        // the row installPlan queued for it, when its install failed: where from and why
                        const found = dep !== SELF && this.findRequirement(dep, entry.requires[dep], item.source);
                        const failed = found && this.errors[found.entry.id];
                        const why = dep === SELF ? ': update the updater first' :
                            failed ? `, which did not install from ${this.sourceLabel(found.source)}: ${failed}` : '';
                        throw new Error(`needs ${dep} ${entry.requires[dep]} or newer${why}`);
                    }
                });
                // installed (since this was asked for): only the origin that updates it (resolved)
                const lead = this.installedOf(id) ? this.resolved().get(id) : null;
                if (lead && (lead.entry.unlisted || this.originOf(lead.source) !== this.originOf(item.source))) {
                    throw new Error(this.installedWhy(id, lead));
                }
                return this.artifact(rt, entry, own, { to: allocVerified });
            })
            .then((got) => {
                if (!got.resumed || matches(got)) {
                    return got;
                }
                console.log(`${id}@${entry.version}: the resumed download does not match the catalog; downloading it again whole`);
                releaseVerified();
                return this.artifact(rt, entry, own, { fresh: true, to: allocVerified });
            })
            .then((got) => {
                this.busy.phase = 'verify';
                this.changed();
                console.log(`${id}@${entry.version}: verify`);
                if (!matches(got)) {
                    throw new Error('download does not match the catalog (size or sha256)');
                }
                if (Buffer.isBuffer(got)) {
                    fs.writeFileSync(allocVerified(got.length), got, { mode: 0o600 });
                } else {
                    verified = got.file;
                }
                if (!fs.existsSync(this.conf.deploy)) {
                    throw new Error(`deploy tool missing (${this.conf.deploy})`);
                }
                // a source package is built by the deploy tool, then installed
                this.busy.phase = entry.build === 'unit' && !entry.script ? 'build' : 'install';
                this.changed();
                console.log(`${id}@${entry.version}: install (sha256 ${hashOf(got).slice(0, 12)})`);
                try {
                    before = fs.readlinkSync(path.join(toolDir, 'current'));
                } catch (e) { /* not installed yet */ }
                if (self) {
                    // the version to return to if the new one does not come up; one from
                    // a stick or a folder needs no internet to be kept (commitTrial)
                    const local = path.join(this.conf.tool_root, SELF, 'trial-local');
                    if (rt.reader.network) {
                        rmIfThere(local);
                    } else {
                        writeAtomic(local, '');
                    }
                    writeAtomic(trial, fs.readlinkSync(path.join(this.conf.tool_root, SELF, 'current')) + '\n');
                }
                // a new Store version: on trial from before the install, so a hello as soon as it runs counts
                if (id === this.conf.store_app && entry.kind === 'app' && catalogLib.compareVersions(entry.version, STORE_HELLO_SINCE) >= 0 &&
                    this.installedVersion(id, 'app') !== entry.version) {
                    this.startStoreTrial(entry.version, !!item.auto);
                }
                // a tool installed from another origin: the version it replaces is deactivated first
                const rec = this.origins[id];
                const moved = entry.kind === 'tool' && !!this.installedVersion(id, 'tool') && !!rec && rec.source !== this.originOf(item.source);
                return this.deploy(verified, moved, !!item.auto);
            })
            .then((code) => {
                const stopped = code === GUARD_STOPPED;
                if (code !== 0 && !stopped) {
                    const why = this.deployError;
                    const now = this.installedVersion(id, entry.kind);
                    const left = !now ? 'nothing is installed' : now === entry.version && path.basename(before || '') !== entry.version ?
                        `${entry.version} stays current` : 'the previous version was kept';
                    throw new Error(code === 2 ? `${why || 'refused by the deploy tool'}; nothing changed` : `install failed${why ? ': ' + why : ''}; ${left}`);
                }
                console.log(stopped ? `${id}@${entry.version}: the deploy tool's MainApp guard stopped it; what it did stays until the next start`
                    : `installed ${id}@${entry.version}`);
                // installed from a stick's copy of a source: that source is its origin
                this.origins[id] = { source: this.originOf(item.source), commit: entry.commit || null, content: entry.content || null,
                    requires: entry.requires || {} };
                this.saveOrigins();
                if (entry.listedId) {
                    this.aliases[`${this.originOf(item.source)}:${entry.listedId}`] = id;
                    this.saveAliases();
                }
                if (stopped) {
                    // nothing is checked or rolled back: the next start takes it up
                    if (this.storeTrial && id === this.conf.store_app) {
                        this.endStoreTrial();
                    }
                    return undefined;
                }
                return this.bootstrapCheck(entry, toolDir, before, wasOnline);
            })
            .then(() => {
                if (!had && this.conf.stats_url) {
                    this.stats.installed(id, repo);
                }
                return self;
            })
            .catch((err) => {
                console.log(`${id}@${entry.version}: ${err.message}`);
                this.errors[key] = err.message;
                if (this.conf.stats_url) {
                    this.stats.failed(id, repo, err.message);
                }
                if (this.storeTrial && id === this.conf.store_app && this.storeTrial.version === entry.version) {
                    this.endStoreTrial();
                }
                if (self && fs.existsSync(trial)) {
                    fs.unlinkSync(trial);
                }
                return false;
            })
            .then((handover) => {
                if (verified && fs.existsSync(verified)) {
                    fs.unlinkSync(verified);
                }
                if (room) {
                    room.release();
                }
                if (this.relayOnFail[id] && this.errors[key]) {
                    this.queue.push({ op: 'relay', id });
                }
                delete this.relayOnFail[id];
                return this.refresh().then(() => {
                    this.noteHiddenTiles(bounceBefore);
                    this.writeSecrets();
                    console.log(`${id}@${entry.version}: done`);
                    this.busy = null;
                    this.changed();
                    return handover;
                });
            });
    }

    /* Removes a component through the deploy tool's uninstall. One the
     * updater never removes stays, as one a version before queued; a tool
     * removed along with an app (item.along) stays while anything installed
     * still keeps it, as when the app's removal failed. */
    uninstall(item) {
        // the row's id; the id it is installed (or queued) under
        const key = item.id;
        const id = item.unit || item.id;
        if (this.unremovable().indexOf(id) >= 0) {
            console.log(`${id}: not removed: the Store's setup installs it`);
            this.changed();
            return Promise.resolve(false);
        }
        const kept = item.along && this.keptBy(key, this.resolved(), [key]);
        if (kept) {
            console.log(`${id}: not removed with ${item.along}: ${kept}`);
            this.changed();
            return Promise.resolve(false);
        }
        this.busy = { id: key, op: 'uninstall', phase: 'uninstall' };
        this.changed();
        console.log(`${id}: uninstall`);
        return this.deployTool(['uninstall', id, '--yes'])
            .then((code) => {
                if (code !== 0 && code !== GUARD_STOPPED) {
                    const why = this.deployError;
                    throw new Error(code === 2 ? `${why || 'refused by the deploy tool'}; nothing changed` :
                        `uninstall failed${why ? ': ' + why : ''}`);
                }
                console.log(`uninstalled ${id}`);
                delete this.origins[id];
                this.saveOrigins();
                // the id it was installed under is given again only while it is free
                Object.keys(this.aliases).filter((k) => this.aliases[k] === id).forEach((k) => delete this.aliases[k]);
                this.saveAliases();
            })
            .catch((err) => {
                console.log(`${id}: ${err.message}`);
                this.errors[key] = err.message;
            })
            .then(() => this.refresh())
            .then(() => {
                this.busy = null;
                this.changed();
                return false;
            });
    }

    /* The tools the updater itself runs on: the deploy tool (every install
     * goes through it) and the uplink (every download goes through it). A
     * new version of either must work before the updater relies on it: the
     * deploy tool must answer status, the uplink must give internet again
     * (when there was internet before it).
     * Otherwise the version installed before is put back. The updater
     * itself is checked by commitTrial and its supervisor (bin/mgu-updater). */
    bootstrapCheck(entry, toolDir, before, wasOnline) {
        const kept = before && path.basename(before) !== entry.version ? path.basename(before) : null;
        const failed = (what) => new Error(`${entry.version} ${what}` +
            (kept ? `; ${kept} kept` : '; no earlier version to return to'));
        if (entry.id === this.conf.deploy_tool) {
            this.busy.phase = 'check';
            this.changed();
            return deployStatus(this.conf).then((ok) => {
                if (ok) {
                    return;
                }
                if (kept) {
                    switchCurrent(toolDir, before);
                    // so no later rollback can pick the version that does not run
                    cp.execFileSync('rm', ['-rf', path.join(toolDir, 'versions', entry.version)]);
                }
                throw failed('does not run');
            });
        }
        if (entry.id === this.conf.uplink_tool && wasOnline) {
            return pendingReboot(this.conf).then((pending) => {
                if (pending.indexOf(entry.id) >= 0) {
                    return undefined; // not restarted: the running version is untouched
                }
                this.busy.phase = 'check';
                this.changed();
                return this.online(Number(this.conf.bootstrap_check_s) * 1000).then((ok) => {
                    if (ok) {
                        return undefined;
                    }
                    if (!kept) {
                        throw failed('gives no internet');
                    }
                    return this.deployTool(['rollback', entry.id, '--yes']).then((code) => {
                        if (code !== 0) {
                            throw new Error(`${entry.version} gives no internet; going back to ${kept} failed (exit ${code})`);
                        }
                        return this.online(Number(this.conf.bootstrap_check_s) * 1000).then((back) => {
                            throw new Error(`${entry.version} gives no internet; ${kept} kept` +
                                (back ? '' : ', and gives none either'));
                        });
                    });
                });
            });
        }
        return Promise.resolve();
    }

    /* A network source answers within ms (or there is none): the internet works. */
    online(ms) {
        const deadline = Date.now() + ms;
        const net = this.stored.map((d) => this.src.get(d.id)).filter((rt) => rt.reader.network);
        const attempt = () => Promise.resolve()
            .then(() => {
                if (!readLease(this.conf).online) {
                    throw new Error('no lease');
                }
                if (!net.length) {
                    return undefined;
                }
                return net[0].reader.catalog().catch((err) => {
                    if (err.status === undefined && !err.auth) {
                        throw err;
                    }
                });
            })
            .then(() => true, () => {
                if (Date.now() >= deadline) {
                    return false;
                }
                return new Promise((r) => setTimeout(r, 3000)).then(attempt);
            });
        return attempt();
    }

    /* The deploy tool's status and app-privacy's check, each answer kept
     * while what it rests on holds: this start of the head unit, the app
     * manager's process and the stamps of the files it read (the deploy
     * tool's inputs, until its inputs_until; the tool and the bundles the
     * check names, unchanged while it ran). force: both asked again. */
    answers(force) {
        const key = `${bootId(this.conf)}\0${mainappProcess(this.conf)}`;
        const holds = (k) => !force && !!k && k.key === key && Date.now() < k.until &&
            Object.keys(k.inputs).every((p) => inputStamp(p) === k.inputs[p]);
        const stamps = (files) => files.reduce((o, f) => Object.assign(o, { [f]: inputStamp(f) }), {});
        const kept = this.answersKept;
        const status = holds(kept.status) ? Promise.resolve(kept.status.answer) : deployStatus(this.conf).then((st) => {
            const inputs = st && st.inputs;
            this.answersKept.status = inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? { key, answer: st, inputs,
                until: typeof st.inputs_until === 'number' ? st.inputs_until : Infinity } : null;
            return st;
        });
        let privacy;
        if (holds(kept.privacy)) {
            privacy = Promise.resolve(kept.privacy.answer);
        } else {
            // kept only when none of the files it read changed in the second before it ran or since
            const tool = this.conf.privacy_tool;
            const since = Date.now() - 1000;
            privacy = privacyState(this.conf).then((r) => {
                const files = r && r.files ? [tool].concat(r.files) : null;
                const settled = !!files && files.every((f) => {
                    try {
                        return fs.statSync(f).ctime.getTime() < since;
                    } catch (e) {
                        return false;
                    }
                });
                this.answersKept.privacy = settled ? { key, answer: r, inputs: stamps(files), until: Infinity } : null;
                return r;
            });
        }
        return Promise.all([status, privacy]);
    }

    /* What only the unit's tools can tell: pending reboots, the head unit,
     * the installed providers, the privacy patch. */
    refresh(force) {
        return this.answers(force).then(([st, checked]) => {
            const privacy = checked ? checked.state : null;
            this.refreshedAt = st ? Date.now() : 0;
            this.pending = pendingOf(st);
            this.nextStart = nextStartOf(st);
            if (st) {
                this.lastApply = lastApplyOf(st);
                this.previous = previousOf(st);
                this.lastVerify = lastVerifyOf(st);
                this.unit = unitOf(st);
                this.providers = providersOf(st);
                this.appmanager = st.appmanager && typeof st.appmanager === 'object' ? st.appmanager : null;
                this.idrive7 = st.idrive7 && Array.isArray(st.idrive7.apps) ? st.idrive7.apps : [];
                this.stale = staleOf(st);
                this.setup = setupOf(st);
                this.own = ownInstalled(this.conf, st);
                this.lost = lostOf(st);
                this.guard = typeof st.mainapp_guard === 'string' && st.mainapp_guard ? st.mainapp_guard : null;
                this.safeMode = safeModeOf(st);
                this.lastBounceAt = typeof st.last_bounce_at === 'number' ? st.last_bounce_at : null;
                const apps = (st.components || []).filter((c) => c && c.kind === 'app' && this.own.indexOf(c.id) >= 0);
                this.ownApps = apps.map((c) => c.id);
                this.lostCheckedStamp = null;
                // not one provisioning's own section hides: a restart does not show it
                this.tilesHidden = apps.filter((c) => c.tile_visible === false && c.tile_withheld !== true).map((c) => c.id);
            }
            this.privacy = privacy;
            this.takeOver();
            this.repairLost();
        });
    }

    /* The deploy tool's and app-privacy's first answers of this run, once
     * the head unit has been up BOOT_SETTLED_S (at once when its uptime is
     * unknown); none when a refresh has had them meanwhile. */
    bootRefresh() {
        const up = uptimeS(this.conf);
        const wait = up === null ? 0 : Math.max(0, BOOT_SETTLED_S - up) * 1000;
        const refresh = () => {
            if (!this.refreshedAt) {
                this.bootRefreshing = this.refresh()
                    .catch((err) => console.log(`boot refresh failed: ${err && err.message}`))
                    .then(() => {
                        this.bootRefreshing = null;
                        this.changed();
                    });
            }
        };
        if (wait) {
            setTimeout(refresh, wait);
        } else {
            refresh();
        }
    }

    saveBoot() {
        mkdirp(this.conf.state_dir, 0o755);
        writeAtomic(path.join(this.conf.state_dir, 'boot.json'), JSON.stringify(this.boot));
    }

    /* After an install that restarted the app manager (the deploy tool's
     * last bounce moved since bounceBefore): our apps whose tile does not
     * show, kept until the next start. */
    noteHiddenTiles(bounceBefore) {
        const add = this.tilesHidden.filter((id) => this.boot.hidden.indexOf(id) < 0);
        if (!this.lastBounceAt || this.lastBounceAt === bounceBefore || !add.length) {
            return;
        }
        console.log(`tile not showing after the app manager's restart: ${add.join(', ')}; shows after the next start`);
        this.boot.hidden = this.boot.hidden.concat(add);
        this.saveBoot();
    }

    /* Apps of ours oapcontroller's wipe took (lost: not registered any
     * more, their package still kept; one removed on purpose has none):
     * each installed again from that package, once per start of the head
     * unit, the Store first. Not while the deploy tool's guard holds app
     * changes back, nor while the app manager does not run on its own home
     * (after a factory reset): the next refresh looks again. */
    repairLost() {
        if (this.guard || !this.lost.length || !mainappReady(this.conf)) {
            return;
        }
        const busy = (id) => (this.busy && this.busy.id === id) || this.queue.some((q) => q.id === id);
        const todo = this.lost.filter((l) => this.boot.restored.indexOf(l.id) < 0 && !busy(l.id))
            .sort((a, b) => Number(b.id === this.conf.store_app) - Number(a.id === this.conf.store_app));
        if (!todo.length) {
            return;
        }
        // on disk before the install: a start never repeats one
        this.boot.restored = this.boot.restored.concat(todo.map((l) => l.id));
        this.saveBoot();
        todo.forEach((l) => {
            console.log(`${l.id}: not registered any more; installed again from its kept package (${l.version})`);
            this.enqueue({ op: 'restore', id: l.id, version: l.version, package: l.package });
        });
        this.changed();
        if (!this.busy) {
            this.next();
        }
    }

    /* Installs a lost app again from the package the deploy tool keeps for
     * it, when it is still lost and the app manager runs on its own home. */
    restore(item) {
        this.busy = { id: item.id, op: 'install', phase: 'install', progress: 0, total: null };
        this.changed();
        let room = null;
        let verified = null;
        const bounceBefore = this.lastBounceAt;
        return this.refresh()
            .then(() => {
                if (this.guard || !this.lost.some((l) => l.id === item.id && l.version === item.version)) {
                    return 0;
                }
                if (!mainappReady(this.conf)) {
                    // looked at again once the app manager runs (watchLost)
                    this.boot.restored = this.boot.restored.filter((id) => id !== item.id);
                    this.saveBoot();
                    return 0;
                }
                return sourcesLib.copyFileHashed(item.package, (size) => {
                    room = this.scratch.take(size);
                    verified = path.join(room.dir, 'verified', path.basename(item.package));
                    mkdirp(path.dirname(verified), 0o700);
                    return verified;
                }).then(() => {
                    console.log(`${item.id}@${item.version}: install from its kept package`);
                    return this.deploy(verified, false, true, true).then((code) => {
                        if (code !== 0 && code !== GUARD_STOPPED) {
                            throw new Error(`${this.deployError || 'install failed'}; ${item.id} stays removed until it is installed again`);
                        }
                        console.log(code === GUARD_STOPPED ? `${item.id}@${item.version}: the deploy tool's MainApp guard stopped it; ` +
                            'what it did stays until the next start' : `installed ${item.id}@${item.version} again`);
                    });
                });
            })
            .catch((err) => {
                console.log(`${item.id}@${item.version}: ${err.message}`);
                this.errors[item.id] = err.message;
            })
            .then(() => {
                if (verified) {
                    rmIfThere(verified);
                }
                if (room) {
                    room.release();
                }
                return this.refresh();
            })
            .then(() => {
                this.noteHiddenTiles(bounceBefore);
                this.writeSecrets();
                this.busy = null;
                this.changed();
                return false;
            });
    }

    /* Our installed apps looked at between checks: one gone from MainApp's
     * registry, the app manager coming up on its own home (after a factory
     * reset), or a lost app waiting while it runs, has the deploy tool asked
     * at once, so a lost one is installed again without waiting for the next
     * check. */
    watchLost() {
        if (this.watchingLost) {
            return;
        }
        const ready = mainappReady(this.conf);
        const cameUp = ready && this.mainappWasReady === false;
        const waiting = ready && this.lost.some((l) => this.boot.restored.indexOf(l.id) < 0);
        this.mainappWasReady = ready;
        let missingOwn = false;
        if (!cameUp && !waiting && this.ownApps.length) {
            const stamp = this.installedStamp();
            if (stamp !== this.lostCheckedStamp) {
                missingOwn = this.ownApps.some((id) => !this.installedOf(id, 'app'));
                if (!missingOwn) {
                    this.lostCheckedStamp = stamp;
                }
            }
        }
        if (!(cameUp || waiting || missingOwn)) {
            return;
        }
        this.watchingLost = true;
        this.refresh().then(() => {
            this.watchingLost = false;
            this.changed();
        });
    }

    /* A component the deploy tool says is not working (a firmware update
     * took what it set up outside /var/opt), or a tool whose install step
     * waits (needs setup), at each check. A tool its source lists newer,
     * while online, is updated from it, which runs the step of that version:
     * each newer version once while the updater runs (tried), its failure
     * leaving a stale tool's files laid again. Otherwise, once for each
     * reason: a stale tool with a copy kept has its files laid again (relay;
     * its step, when it has one, left for its next install or Set up), and
     * one without has its source install it again (its version there). Not
     * the updater itself (its reinstall restarts it, and first-install
     * installs it), nor an app on iDrive 8, whose deploy tool installs no
     * current app afresh. */
    repairStale() {
        const online = readLease(this.conf).online;
        const ids = Object.keys(this.stale).concat(Object.keys(this.setup).filter((id) => !this.stale[id]));
        ids.forEach((id) => {
            const s = this.stale[id] || { kept: true, kind: 'tool', setup: true };
            if (id === SELF || (this.own || []).indexOf(id) < 0 || (s.kind === 'app' && this.unit && this.unit.hmi === 'ID8')) {
                return;
            }
            const r = this.resolved().get(id);
            const have = this.installedVersion(id, s.kind);
            const newer = !!r && online && s.kind === 'tool' && !r.entry.blocked && !r.entry.unlisted && !!have &&
                catalogLib.compareVersions(r.entry.version, have) > 0 && catalogLib.compat(r.entry.mguHmi, this.unit && this.unit.hmi) !== 'no';
            const key = newer ? `${id}@${r.entry.version}` : null;
            if (newer && !this.tried[key]) {
                this.tried[key] = true;
                this.relayOnFail[id] = !!s.kept && !s.setup;
                const refused = this.request(id, true);
                if (refused === null && this.asked(id)) {
                    console.log(`${id}: ${s.setup ? 'needs setup' : `not working (${s.why})`}: updated to ${r.entry.version} from its source`);
                    return;
                }
                delete this.relayOnFail[id];
                // refused for now (another change of it under way): asked again at the next check
                if (refused !== null) {
                    delete this.tried[key];
                }
            }
            if (s.setup || this.repairs[id] === s.why) {
                return;
            }
            if (s.kind === 'tool' && s.kept) {
                console.log(`${id}: not working (${s.why}): its files laid again from the copy the deploy tool keeps`);
                this.repairs[id] = s.why;
                this.enqueue({ op: 'relay', id });
                if (!this.busy) {
                    this.next();
                }
            } else if (r && this.request(id, true) === null) {
                console.log(`${id}: not working (${s.why}): installed again from its source`);
                this.repairs[id] = s.why;
            }
        });
    }

    /* IterioDev's App Manager on the unit: the deploy tool adopts it once
     * (its daemon stopped, its renderer our tool, its tether retired);
     * then each app it installed gets as origin the source of the
     * repository it came from (a public index, added as a source when
     * none reads it), else imported. Nothing is reinstalled. */
    takeOver() {
        this.takeOverIdrive7();
        const am = this.appmanager;
        if (am && am.present && (!am.record || am.record.removed) && !this.adoptTried) {
            this.adoptTried = true;
            this.queue.unshift({ op: 'adopt', id: APP_MANAGER });
            if (!this.busy) {
                this.next();
            }
            return;
        }
        const rec = am && am.record;
        if (!rec || rec.at === this.adopted.at || this.sourcesError) {
            return;
        }
        const repos = Array.isArray(rec.repos) ? rec.repos : [];
        const imported = [];
        (Array.isArray(rec.apps) ? rec.apps : []).forEach((app) => {
            if (!app || !ID.test(app.id || '') || this.origins[app.id]) {
                return;
            }
            // as the App Manager had it: an app it recorded no repository for updates from its default one
            const url = app.from || (repos.find((r) => r.isDefault && r.enabled && (r.lists || []).indexOf(app.id) >= 0) || {}).url;
            const repo = repos.find((r) => r.url === url);
            const source = repo && !repo.private ? this.indexSource(repo) : null;
            if (source) {
                this.origins[app.id] = { source, commit: null };
            } else {
                imported.push(app.id);
            }
            console.log(`appmanager: ${app.id}${app.version ? `@${app.version}` : ''} adopted, origin ${source || IMPORTED}`);
        });
        this.saveOrigins();
        this.adopted = { at: rec.at, imported: this.adopted.imported.filter((id) => imported.indexOf(id) < 0).concat(imported) };
        mkdirp(this.conf.state_dir, 0o755);
        writeAtomic(path.join(this.conf.state_dir, 'appmanager.json'), JSON.stringify(this.adopted, null, 1));
        this.changed();
    }

    /* The apps idrive7-apps' own installer put on the unit (the deploy
     * tool's status idrive7): each gets as origin the source that reads
     * that repository (a default source, default_sources) once it has read
     * it and lists the app, else imported; with no such source (the owner
     * removed it) each is imported. Nothing is reinstalled. */
    takeOverIdrive7() {
        const apps = (this.idrive7 || []).filter((a) => a && ID.test(a.id || '') && !this.origins[a.id] &&
            this.adopted.imported.indexOf(a.id) < 0);
        if (!apps.length || this.sourcesError) {
            return;
        }
        const def = this.stored.find((d) => d.type === 'github' && d.repo.toLowerCase() === IDRIVE7_REPO);
        const rt = def ? this.src.get(def.id) : null;
        // its listing decides: not read yet, or not readable, a later check does
        if (rt && (!rt.checkedAt || rt.status !== 'ok')) {
            return;
        }
        const imported = [];
        apps.forEach((app) => {
            const listed = rt && rt.components.some((c) => c.kind === 'app' && c.id === app.id);
            if (listed) {
                this.origins[app.id] = { source: def.id, commit: null };
            } else if (rt && rt.error) {
                // a listing that left something out may have left this app out
                return;
            } else {
                imported.push(app.id);
            }
            console.log(`idrive7-apps: ${app.id}${app.version ? `@${app.version}` : ''} adopted, origin ${listed ? def.id : IMPORTED}`);
        });
        this.saveOrigins();
        this.adopted = Object.assign({}, this.adopted, { imported: this.adopted.imported.concat(imported) });
        mkdirp(this.conf.state_dir, 0o755);
        writeAtomic(path.join(this.conf.state_dir, 'appmanager.json'), JSON.stringify(this.adopted, null, 1));
        this.changed();
    }

    /* The source that reads an App Manager repository's index: the stored
     * https source of that URL, else one added for it; null when it is not
     * an https URL. */
    indexSource(repo) {
        const have = this.stored.find((d) => d.type === 'https' && d.url === repo.index);
        if (have) {
            return have.id;
        }
        const want = String(repo.url).split('/').filter(Boolean).pop() || '';
        const err = this.sourceAdd({ type: 'https', url: repo.index }, want.toLowerCase());
        const added = this.stored.find((d) => d.type === 'https' && d.url === repo.index);
        if (err || !added) {
            console.log(`appmanager: ${repo.url} not added as a source${err ? `: ${err}` : ''}`);
            return null;
        }
        return added.id;
    }

    adopt() {
        this.busy = { id: APP_MANAGER, op: 'adopt', phase: 'check' };
        this.changed();
        console.log("appmanager: adopting IterioDev's App Manager");
        return this.deployTool(['appmanager', 'adopt', '--yes'])
            .then((code) => {
                if (code !== 0) {
                    this.errors[APP_MANAGER] = `taking over the App Manager failed${this.deployError ? `: ${this.deployError}` : ''}`;
                    console.log(`appmanager: ${this.errors[APP_MANAGER]}`);
                }
                return this.refresh();
            })
            .then(() => {
                this.busy = null;
                this.changed();
                return false;
            });
    }

    /* otherSource: the artifact replaces an installed tool another origin
     * installed. keep: the updater's own repair, which leaves the deploy
     * tool's safe mode on (a deploy tool before it ignores the option). */
    deploy(file, otherSource, keep, repair) {
        return this.deployTool(['install', '--artifact', file, '--yes'].concat(otherSource ? ['--other-source'] : [], keep ? ['--keep-safe-mode'] : [],
            repair ? ['--repair'] : []))
            .then((code) => this.checkUids().then(() => code));
    }

    /* Picks a uid again that something else holds now (an install, an
     * account), and moves what used the one before: what it left in its
     * download and build folders is removed as it, new downloads wait for
     * the uplink to read the new fetch uid, the phone page restarts as the
     * new web uid. Not while a download or a build runs as the old one:
     * then it is done once they are over (pending). Resolves when done. */
    checkUids() {
        if (this.fetcher.active || this.building) {
            this.uidsPending = true;
            return Promise.resolve();
        }
        this.uidsPending = false;
        let changed;
        try {
            changed = this.uids.ensure();
        } catch (e) {
            console.log(`uids: ${e.message}`);
            return Promise.resolve();
        }
        const roles = changed.map((c) => c.role);
        if (roles.indexOf('fetch') >= 0) {
            this.fetcher.notBefore = Date.now() + UPLINK_RESCAN_MS;
            // nothing keeps running as the uid given up
            this.fetcher.stop();
        }
        if (roles.indexOf('web') >= 0) {
            this.writeSecrets();
            if (hasWeb() && this.webEnabled) {
                this.applyWeb();
            }
        }
        return this.retireUids();
    }

    /* Removes what earlier build and fetch uids left (retireOld). */
    retireUids() {
        const free = (uid) => this.uids.free(uid);
        return retireOld(this.conf, 'fetch', free).then(() => retireOld(this.conf, 'build', free))
            .catch((e) => console.log(`uids: ${e.message}`));
    }

    /* Runs the deploy tool; resolves with its exit status. deployError keeps
     * the reason it gave for its last failure ("mgu-deploy: <reason>"). It
     * runs in a process group of its own: one still running after
     * deploy_timeout_s is stopped with everything it started (SIGTERM, then
     * SIGKILL 10 s later) and counts as failed. */
    deployTool(args) {
        this.deployError = null;
        // what it changes is asked again
        this.answersKept = { status: null, privacy: null };
        const limitS = Number(this.conf.deploy_timeout_s) || 5400;
        const limit = limitS >= 120 ? `${Math.round(limitS / 60)} min` : `${limitS} s`;
        return new Promise((resolve) => {
            const child = cp.spawn(this.conf.deploy, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
            let timedOut = false;
            let kill = null;
            const group = (sig) => {
                try {
                    process.kill(-child.pid, sig);
                } catch (e) { /* gone */ }
            };
            const timer = setTimeout(() => {
                timedOut = true;
                console.log(`deploy: still running after ${limit}; stopping it`);
                group('SIGTERM');
                kill = setTimeout(() => group('SIGKILL'), 10000);
            }, limitS * 1000);
            const feed = (stream) => {
                let buf = '';
                const handle = (l) => {
                    if (!l) {
                        return;
                    }
                    console.log(`deploy: ${l}`);
                    const m = /^mgu-deploy: (.+)/.exec(l);
                    if (m) {
                        this.deployError = m[1];
                    }
                };
                stream.setEncoding('utf8');
                stream.on('data', (d) => {
                    buf += d;
                    let nl;
                    while ((nl = buf.indexOf('\n')) >= 0) {
                        handle(buf.slice(0, nl).replace(/\r$/, ''));
                        buf = buf.slice(nl + 1);
                    }
                });
                return () => {
                    if (buf) {
                        handle(buf.replace(/\r$/, ''));
                        buf = '';
                    }
                };
            };
            const flushOut = feed(child.stdout);
            const flushErr = feed(child.stderr);
            const done = (code) => {
                flushOut();
                flushErr();
                clearTimeout(timer);
                if (kill) {
                    clearTimeout(kill);
                    group('SIGKILL');
                }
                if (timedOut) {
                    this.deployError = `the deploy tool did not finish within ${limit} and was stopped`;
                    resolve(1);
                    return;
                }
                resolve(code);
            };
            child.on('error', () => done(1));
            child.on('close', (code) => done(code));
        });
    }

    /* ---- privileged requests ---- */

    /* The per-start secret, for the Store (in its own data folder, its uid's,
     * 0400) and the phone page (web_secret, web_uid's, 0400). Only they can
     * make the privileged requests. */
    writeSecrets() {
        const conf = this.conf;
        if (conf.web_secret) {
            try {
                const dir = path.dirname(conf.web_secret);
                mkdirp(dir, 0o755);
                const st = fs.lstatSync(dir);
                if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) {
                    throw new Error(`${dir} is not root's own folder`);
                }
                const tmp = `${conf.web_secret}.tmp`;
                rmIfThere(tmp);
                const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o400);
                fs.writeSync(fd, this.secret);
                if (process.getuid() === 0) {
                    fs.fchownSync(fd, Number(conf.web_uid), Number(conf.web_gid));
                }
                fs.fchmodSync(fd, 0o400);
                fs.closeSync(fd);
                fs.renameSync(tmp, conf.web_secret);
            } catch (e) {
                console.log(`web secret: ${e.message}`);
            }
        }
        const store = this.storeData();
        if (!store) {
            this.storeSecretUid = null;
            return Promise.resolve();
        }
        this.storeSecretUid = store.uid;
        return writeAs(path.join(store.data, 'updater-secret'), this.secret, store.uid, store.gid, store.groups)
            .catch((e) => {
                this.storeSecretUid = null;
                console.log(`store secret: ${e.message}`);
            })
            .then(() => this.syncWebUrl(true));
    }

    /* The Store has a data folder without the secret in it. */
    storeSecretGone(givenUid) {
        const uid = givenUid !== undefined ? givenUid : storeUid(this.conf);
        if (!uid) {
            return false;
        }
        const data = path.join(this.conf.oap_root, `oap_${uid}`, 'data');
        try {
            fs.lstatSync(path.join(data, 'updater-secret'));
            return false;
        } catch (e) {
            return e.code === 'ENOENT' && fs.existsSync(data);
        }
    }

    /* The Store's uid and data folder, or null while it has none. groups:
     * the folder's group, and the groups of oap_root and the folder above
     * it, through which every app reaches its home (mgu_persist, 0710 and
     * 0770 on the unit); root's group never. */
    storeData() {
        const uid = storeUid(this.conf);
        if (!uid) {
            return null;
        }
        const data = path.join(this.conf.oap_root, `oap_${uid}`, 'data');
        try {
            const gid = fs.statSync(data).gid;
            const groups = [path.dirname(this.conf.oap_root), this.conf.oap_root].map((d) => fs.statSync(d).gid).concat(gid)
                .filter((g, i, all) => g !== 0 && all.indexOf(g) === i);
            return { uid, gid, groups, data };
        } catch (e) {
            return null; // the Store has no data folder yet
        }
    }

    /* While the phone page is on, the Store's data folder holds its address
     * on the hotspot with the access token (web-url, the Store's own 0400
     * file), for the QR code; otherwise there is none. force: write it
     * again even when the address is the same (the Store's uid changed). */
    syncWebUrl(force) {
        // one write at a time, each with the address as it is when it runs
        this.webUrlQueue = (this.webUrlQueue || Promise.resolve()).then(() => {
            const w = this.webEnabled ? loadWeb() : null;
            const url = w ? w.accessUrls().find((u) => !/^https?:\/\/(127\.|localhost)/.test(u)) || null : null;
            if (url === this.webUrl && !force) {
                return undefined;
            }
            this.webUrl = url;
            const store = this.storeData();
            if (!store || (!url && !fs.existsSync(path.join(store.data, 'web-url')))) {
                return undefined;
            }
            // the Store reads the file when a state arrives: one goes out once it is written
            return writeAs(path.join(store.data, 'web-url'), url ? `${url}\n` : '', store.uid, store.gid, store.groups)
                .then(() => this.changed());
        }).catch((e) => console.log(`web-url: ${e.message}`));
        return this.webUrlQueue;
    }

    /* The phone page on or off (web.js); its changes re-send the state. */
    applyWeb() {
        const w = loadWeb();
        return w.setEnabled(this.conf, this.webEnabled, (l) => console.log(l), () => {
            this.changed();
            this.syncWebUrl();
        });
    }

    authorized(secret) {
        const a = Buffer.from(String(secret || ''));
        const b = Buffer.from(this.secret);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }

    /* Writes the stored sources; refused while sources.json could not be
     * read, so the sources in it are not lost (a newer version's file). */
    saveSources(list) {
        if (this.sourcesError) {
            throw new Error(`sources.json cannot be read (${this.sourcesError}); it is left as it is`);
        }
        sourcesLib.save(this.conf.sources, list);
        this.stored = list;
    }

    /* want: the id to give it when that is free (else a random one). */
    sourceAdd(req, want) {
        let def;
        if (req.type === 'github') {
            if (!sourcesLib.REPO.test(req.repo || '')) {
                return 'repo must be <owner>/<repo>';
            }
            if (req.channel !== undefined && req.channel !== null && !sourcesLib.CHANNEL.test(req.channel)) {
                return 'channel must be releases, tags, branch or branch:<name>';
            }
            if (this.stored.some((s) => s.type === 'github' && s.repo.toLowerCase() === req.repo.toLowerCase())) {
                return `${req.repo} is already a source`;
            }
            def = { id: this.freeSourceId(repoId(req.repo), req.repo), type: 'github', repo: req.repo };
            if (req.channel) {
                def.channel = req.channel;
            }
        } else if (req.type === 'https') {
            try {
                def = sourcesLib.checkStored({ id: this.freeSourceId(want || null, req.url), type: 'https', url: req.url });
            } catch (e) {
                return 'url must be https://';
            }
            if (this.stored.some((s) => s.url === req.url)) {
                return `${req.url} is already a source`;
            }
        } else {
            return 'type must be github or https';
        }
        this.saveSources(this.stored.concat([def]));
        this.reclaimOrigins(def);
        this.addRuntime(def);
        console.log(`source ${def.id}: added (${sourcesLib.label(def)}${def.channel ? `, ${def.channel}` : ''})`);
        this.checkSource(def.id);
        return null;
    }

    /* What a GitHub repo offers to be added on, read with each token in
     * turn (as a source is, readSource), then without one:
     * {type:"probe", repo, status} with status ok (and name, releases, tags,
     * defaultBranch, branches, more), auth-needed (no token reaches it, or it
     * is not there), offline, rate-limited or error (and error). */
    sourceProbe(req, reply) {
        if (!sourcesLib.REPO.test(req.repo || '')) {
            return 'repo must be <owner>/<repo>';
        }
        if (this.stored.some((s) => s.type === 'github' && s.repo.toLowerCase() === req.repo.toLowerCase())) {
            return `${req.repo} is already a source`;
        }
        const answer = (fields) => reply(Object.assign({ type: 'probe', repo: req.repo }, fields));
        if (!readLease(this.conf).online) {
            answer({ status: 'offline' });
            return undefined;
        }
        const def = { id: null, type: 'github', repo: req.repo };
        const attempt = (cands, i) => {
            const text = cands[i] ? this.tokens.text(cands[i]) : '';
            return sourcesLib.reader(def, Object.assign({}, this.ctx, { tokenFor: () => text })).probe()
                .catch((err) => (err.auth && i + 1 < cands.length ? attempt(cands, i + 1) : Promise.reject(err)));
        };
        this.freshTokens()
            .then(() => attempt(this.candidates({ tokenId: null, public: false }), 0))
            .then((p) => answer(Object.assign({ status: 'ok' }, p)), (err) => {
                console.log(`probe ${req.repo}: ${err.message}`);
                answer(err.auth ? { status: 'auth-needed' } : err.rateLimited ? { status: 'rate-limited' }
                    : { status: 'error', error: err.message });
            });
        return undefined;
    }

    sourceRemove(id) {
        const def = this.stored.find((s) => s.id === id);
        if (!def) {
            return `no source ${id}`;
        }
        if (def.builtin) {
            return 'the Store\'s own source cannot be removed';
        }
        this.saveSources(this.stored.filter((s) => s.id !== id));
        this.src.delete(id);
        this.codes.removeSource(id);
        rmIfThere(this.cacheFile(id));
        rmIfThere(this.checkedFile(id));
        cp.execFileSync('rm', ['-rf', path.join(this.ctx.cacheDir, id)]);
        // repo files are kept by git id, shared by every source
        this.ctx.batch.drop();
        // what it installed keeps it as its origin, with the repo or URL it was (removed): no other source updates that
        Object.keys(this.origins).forEach((c) => {
            if (this.origins[c].source === id && !this.installedOf(c)) {
                delete this.origins[c];
            } else if (this.origins[c].source === id) {
                this.origins[c].removed = sourcesLib.label(def);
            }
        });
        this.saveOrigins();
        console.log(`source ${id}: removed`);
        this.changed();
        return null;
    }

    /* What GitHub says of each token (login, scopes, rejected), once the
     * expired ones are renewed; quietly nothing without an answer. only:
     * those ids alone. */
    validateTokens(only) {
        if (!readLease(this.conf).online) {
            return Promise.resolve();
        }
        return this.freshTokens().then(() => Promise.all(this.tokens.all().filter((t) => !only || only.indexOf(t.id) >= 0).map((t) => this.login.account(this.tokens.text(t.id)).then((a) => {
            if (a.status === 'unknown' || !this.tokens.get(t.id)) {
                return;
            }
            const fields = a.status === 'ok' ? { login: a.login, scopes: a.scopes, rejected: false } : { rejected: true };
            if (t.checkedAt && Object.keys(fields).every((k) => t[k] === fields[k])) {
                return;
            }
            this.tokens.update(t.id, Object.assign(fields, { checkedAt: Date.now() }));
            console.log(`token ${t.id}: ${fields.rejected ? 'GitHub does not accept it' : `${a.login}${a.scopes ? ` (${a.scopes})` : ''}`}`);
            this.changed();
        })))).catch((e) => console.log(`tokens: ${e.message}`));
    }

    /* Reads the token files again (the deploy tool adds and removes tokens
     * too); on a change, checks what is new and reads the GitHub sources
     * that need a token or lost theirs. */
    scanTokens() {
        if (!this.tokens.scan()) {
            return false;
        }
        this.tokensChanged();
        this.validateTokens(this.tokens.all().filter((t) => !t.checkedAt).map((t) => t.id));
        return true;
    }

    /* A source being read meanwhile tried the tokens as they were: it is
     * read again once done, if it then needs one or lost its own. */
    tokensChanged() {
        this.stored.filter((d) => d.type === 'github').forEach((d) => {
            const rt = this.src.get(d.id);
            if (rt.checking) {
                rt.tokensChanged = true;
                return;
            }
            const gone = rt.tokenId && !this.tokens.get(rt.tokenId);
            if (gone) {
                rt.tokenId = null;
            }
            if (gone || rt.status === 'auth-needed') {
                this.checkSource(d.id);
            }
        });
        this.changed();
    }

    /* Stores a pasted token once GitHub has said whose it is (one GitHub
     * rejects is refused; without an answer it is stored and checked on the
     * next check), then reads the sources that need a token. */
    tokenAdd(req, reply) {
        const text = typeof req.token === 'string' ? req.token.trim() : '';
        if (!TOKEN.test(text)) {
            return 'a token is 1 to 1024 printable characters without spaces';
        }
        if (req.label !== undefined && req.label !== null && !(typeof req.label === 'string' && /^[^\x00-\x1f\x7f]{0,64}$/.test(req.label))) {
            return 'a label is at most 64 characters';
        }
        const label = req.label ? req.label.trim() : '';
        this.login.account(text).then((a) => {
            if (a.status === 'rejected') {
                reply({ type: 'error', op: 'token-add', error: 'GitHub does not accept this token' });
                return;
            }
            let r;
            try {
                const fields = a.status === 'ok' ? { login: a.login, scopes: a.scopes, rejected: false, checkedAt: Date.now() } : {};
                if (label || a.login) {
                    fields.label = label || a.login;
                }
                r = this.tokens.add(text, fields);
            } catch (e) {
                reply({ type: 'error', op: 'token-add', error: e.message });
                return;
            }
            console.log(`token ${r.id}: ${r.added ? 'added' : 'already stored'}${a.login ? ` (${a.login})` : ''}`);
            this.tokensChanged();
            reply(this.state());
        });
        return undefined;
    }

    tokenRemove(id) {
        this.scanTokens();
        if (typeof id !== 'string' || !this.tokens.get(id)) {
            return `no token ${id}`;
        }
        this.tokens.remove(id);
        console.log(`token ${id}: removed`);
        this.tokensChanged();
        return null;
    }

    /* An https source's stored source, or why a code cannot be added to or
     * removed from it. */
    codeSource(id) {
        const def = this.stored.find((d) => d.id === id);
        return !def ? `no source ${id}` : def.type !== 'https' ? 'only an https source takes codes' : def;
    }

    /* Adds a code to an https source (README.md, "Codes"): the source is read
     * with it first, and the code is kept unless the source refuses it
     * (ok: false: the error is the source's status for it). The listing read
     * is the source's new one. */
    codeAdd(req, reply) {
        const def = this.codeSource(req.source);
        if (typeof def === 'string') {
            return def;
        }
        const code = typeof req.code === 'string' ? req.code.trim() : '';
        if (!catalogLib.CODE.test(code)) {
            return 'a code is 4 to 64 letters, digits or -';
        }
        const have = this.codes.of(def.id);
        if (have.some((c) => c.code.toLowerCase() === code.toLowerCase())) {
            return 'this code is already added';
        }
        if (have.length >= CODES_MAX) {
            return `a source takes at most ${CODES_MAX} codes`;
        }
        if (!readLease(this.conf).online) {
            return 'no internet (the uplink is down)';
        }
        const rt = this.src.get(def.id);
        const fail = (error) => reply({ type: 'error', op: 'code-add', source: def.id, error });
        console.log(`source ${def.id}: adding a code`);
        rt.reader.catalog({ codes: have.map((c) => c.code).concat([code]) }).then((cat) => {
            const answer = catalogLib.codeAnswer(cat.codes, code);
            if (!answer.ok) {
                console.log(`source ${def.id}: the code was not accepted`);
                fail(answer.status || 'Not accepted');
                return;
            }
            // the source may have changed meanwhile
            if (!this.stored.some((d) => d.id === def.id)) {
                fail(`no source ${def.id}`);
                return;
            }
            try {
                this.codes.add(def.id, code);
            } catch (e) {
                fail(e.message);
                return;
            }
            console.log(`source ${def.id}: code added`);
            // the listing read applies while the codes are still those it was read with (catalog() sent them in this order)
            this.checkSource(def.id, { cat, codes: have.map((c) => c.code).concat([code]).join('\n') }).then(() => reply(this.state()));
        }, (err) => {
            console.log(`source ${def.id}: adding a code: ${err.message}`);
            fail(err.message);
        });
        return undefined;
    }

    /* Removes a code ({ source, id }) and reads the source again. */
    codeRemove(req) {
        const def = this.codeSource(req.source);
        if (typeof def === 'string') {
            return def;
        }
        if (typeof req.id !== 'string' || !this.codes.remove(def.id, req.id)) {
            return `no code ${req.id}`;
        }
        console.log(`source ${def.id}: code removed`);
        const rt = this.src.get(def.id);
        if (rt && rt.codeAnswers) {
            delete rt.codeAnswers[req.id];
        }
        // a read under way with the code is followed by one without it (checkSource)
        this.checkSource(def.id);
        return null;
    }

    /* A device sign-in's token: it replaces the earlier sign-in's token of
     * the same account, else it is a new one. */
    signedIn(token, meta) {
        const fields = Object.assign({}, meta, { label: meta.login, device: true, rejected: false, checkedAt: Date.now() });
        const earlier = meta.login && this.tokens.all().find((t) => t.device && t.login === meta.login);
        if (earlier && this.tokens.text(earlier.id) !== token) {
            this.tokens.setText(earlier.id, token, fields);
            console.log(`token ${earlier.id}: renewed by sign-in`);
        } else {
            const r = this.tokens.add(token, fields);
            console.log(`token ${r.id}: added by sign-in`);
        }
        this.tokensChanged();
    }

    /* The Store's usage statistics switch (on: true or false). Off drops
     * what waits to be sent. */
    setStats(req) {
        if (!this.conf.stats_url) {
            return 'this updater sends no usage statistics';
        }
        if (typeof req.on !== 'boolean') {
            return 'stats needs on: true or false';
        }
        this.stats.set(req.on);
        console.log(`stats: ${req.on ? 'on' : 'off'}`);
        this.changed();
        return null;
    }

    /* The repo of a GitHub source that said it is public when read, else
     * null: a source that needs a sign-in, an https catalog, a folder or a
     * stick is never named. */
    publicRepo(sourceId) {
        const def = this.stored.find((d) => d.id === sourceId);
        const rt = def && this.src.get(def.id);
        return def && def.type === 'github' && rt && rt.public ? def.repo : null;
    }

    /* Whether source id's last listing has installed component unit (under
     * the id it lists, or the one the updater installed it as). */
    lists(id, unit) {
        const rt = this.src.get(id);
        return !!rt && rt.components.some((c) => (this.aliases[`${id}:${c.id}`] || c.id) === unit);
    }

    /* What a ping names: the head unit, the Store's tools' versions, the
     * components installed from public repos that list them, and those
     * repos. */
    statsInfo() {
        const own = STORE_TOOLS.concat([this.conf.store_app]);
        const apps = Object.keys(this.origins).filter((id) => own.indexOf(id) < 0).map((id) => {
            const o = this.origins[id].source;
            const src = this.lists(o, id) ? this.publicRepo(o) : null;
            const v = src && this.installedVersion(id);
            return v ? { id, v, src } : null;
        }).filter(Boolean);
        // where a Store tool came from: "installer" with no origin (put there by an installer), its public
        // repo, or null for a private source, whose version is never sent
        const from = (id) => (!this.origins[id] ? 'installer' : this.publicRepo(this.origins[id].source));
        const entry = (id, v) => {
            const src = from(id);
            return src && v ? { v, src } : null;
        };
        const version = (id, kind) => entry(id, this.installedVersion(id, kind));
        return {
            hmi: this.unit && this.unit.hmi,
            firmware: this.unit && this.unit.firmware,
            versions: { store: version(this.conf.store_app, 'app'), updater: entry(SELF, this.version),
                deploy: version(this.conf.deploy_tool || 'mgu-deploy', 'tool'), render: version('mgu-render', 'tool'),
                uplink: version(this.conf.uplink_tool || 'mgu-uplink', 'tool') },
            apps,
            sources: this.stored.map((d) => this.publicRepo(d.id)).filter(Boolean)
        };
    }

    /* The day's ping, once a check has read a network source: sent in the
     * background, its outcome changes nothing but the day it was sent. */
    ping() {
        const url = this.conf.stats_url;
        const now = Date.now();
        if (!url || this.pinging || !this.stats.due(now)) {
            return;
        }
        const read = this.defs().some((d) => {
            const rt = this.src.get(d.id);
            return rt && rt.reader.network && rt.status === 'ok';
        });
        if (!read) {
            return;
        }
        const body = this.stats.body(this.statsInfo(), now);
        this.pinging = Promise.resolve()
            .then(() => Stats.send(this.fetcher, url, body, this.version))
            .catch(() => false)
            .then((ok) => {
                this.pinging = null;
                if (ok && this.stats.on) {
                    this.stats.sent(body, now);
                }
                console.log(`stats: ${ok ? 'sent' : 'not sent'}`);
            });
    }

    setWeb(enabled) {
        if (!hasWeb()) {
            return 'this updater has no phone page';
        }
        this.webEnabled = enabled;
        mkdirp(this.conf.state_dir, 0o755);
        writeDurable(path.join(this.conf.state_dir, 'web.json'), JSON.stringify({ enabled }));
        Promise.resolve(this.applyWeb()).then(() => this.syncWebUrl());
        this.syncWebUrl();
        this.changed();
        return null;
    }

    /* The proxy downloads go through: url (http:// or socks5://, with a user
     * name and password if it takes them), '' for none; kept in
     * updater.local.conf. Sources are read again through it. */
    setProxy(url) {
        const text = typeof url === 'string' ? url.trim() : '';
        let p = null;
        if (text) {
            try {
                p = tunnel.parse(text);
            } catch (e) {
                return e.message;
            }
        }
        try {
            setLocalConf(localConfFile(this.conf), 'proxy', text);
        } catch (e) {
            return `cannot save the proxy: ${e.message}`;
        }
        this.conf.proxy = text;
        this.fetcher.proxyError = null;
        console.log(p ? `proxy: ${p.kind} ${p.label}` : 'proxy: none');
        this.changed();
        this.check();
        return null;
    }

    /* A unit's journal for the phone page: {type:"logs", unit, text}. */
    logs(req, reply) {
        const w = loadWeb();
        if (!w) {
            return 'this updater has no phone page';
        }
        if (w.UNITS.indexOf(req.unit) < 0) {
            return `no journal for ${req.unit}`;
        }
        w.journal(req.unit, req.lines, (err, text) => reply(err ? { type: 'error', op: 'logs', error: err.message } :
            { type: 'logs', unit: req.unit, text }));
        return undefined;
    }

    /* Reads the uplink's status.json (uplink_status): { device, state, error,
     * preferred, usbPhone (mgu-uplink 0.7.7; left out before), wifi }, null without one. True when it changed. One that
     * does not parse is read again next time. */
    readUplink() {
        let text = '';
        try {
            text = this.conf.uplink_status ? fs.readFileSync(this.conf.uplink_status, 'utf8') : '';
        } catch (e) { /* the uplink does not run */ }
        if (text === this.uplinkText) {
            return false;
        }
        let st = null;
        try {
            st = text ? JSON.parse(text) : null;
        } catch (e) {
            return false;
        }
        this.uplinkText = text;
        this.uplink = st && typeof st === 'object' ? { device: st.device || null, state: st.state || null, error: st.error || null,
            preferred: st.preferred || '', wifi: st.wifi && typeof st.wifi === 'object' ? st.wifi : null } : null;
        if (this.uplink && typeof st.usbPhone === 'boolean') {
            this.uplink.usbPhone = st.usbPhone;
        }
        return true;
    }

    /* A request for the uplink, relayed to its ctl.sock (uplink_ctl, root
     * only): the state once the uplink took it, else its refusal. A Wi-Fi
     * password goes on to the uplink only: never into a log line or a reply. */
    uplinkRequest(req, reply) {
        const msg = UPLINK_OPS[req.op](req);
        if (typeof msg === 'string') {
            return msg;
        }
        console.log(`uplink: ${req.op}${msg.ssid ? ` ${JSON.stringify(msg.ssid)}` : ''}${msg.kind !== undefined ? ` ${JSON.stringify(msg.kind)}` : ''}`);
        let finished = false;
        let buf = '';
        const sock = net.connect(this.conf.uplink_ctl || '/run/mgu-uplink/ctl.sock');
        const done = (error) => {
            if (finished) {
                return;
            }
            finished = true;
            clearTimeout(timer);
            sock.destroy();
            if (error) {
                console.log(`uplink: ${req.op} refused: ${error}`);
                reply({ type: 'error', op: req.op, error });
                return;
            }
            if (this.readUplink()) {
                this.changed();
            }
            reply(this.state());
        };
        const timer = setTimeout(() => done('the uplink gave no answer'), UPLINK_WAIT_MS);
        sock.setEncoding('utf8');
        sock.on('connect', () => sock.write(JSON.stringify(msg) + '\n'));
        sock.on('data', (d) => {
            buf += d;
            const nl = buf.indexOf('\n');
            if (nl < 0) {
                if (buf.length > 4096) {
                    done('the uplink gave no answer');
                }
                return;
            }
            let a = null;
            try {
                a = JSON.parse(buf.slice(0, nl));
            } catch (e) { /* not an answer */ }
            done(a && a.ok === true ? null : String((a && a.error) || 'the uplink gave no answer'));
        });
        sock.on('error', (e) => done(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? 'needs mgu-uplink 0.7.0 or newer, running' : e.message));
        sock.on('close', () => done('the uplink gave no answer'));
        return undefined;
    }

    /* The installed Store is one that asks for a restart without the secret. */
    storeRebootsWithoutSecret() {
        const v = this.installedVersion(this.conf.store_app, 'app');
        return !!v && catalogLib.compareVersions(v, STORE_REBOOT_SECRET_SINCE) < 0;
    }

    /* One request of client (its socket); returns the reason it is refused,
     * null when the state answers it, or undefined when it answers later
     * through reply(msg). */
    handle(req, reply, client) {
        if (PRIVILEGED.indexOf(req.op) >= 0 && !this.authorized(req.secret) && !(req.op === 'reboot' && this.storeRebootsWithoutSecret())) {
            return 'forbidden';
        }
        switch (req.op) {
        case 'status': return null;
        case 'check': this.check(false, false, req.open === true); return null;
        case 'install': return typeof req.id === 'string' ? this.request(req.id) : 'install needs an id';
        case 'reboot': return this.reboot(this.authorized(req.secret));
        case 'safe-mode-off': return this.leaveSafeMode();
        case 'uninstall': return typeof req.id === 'string' ? this.requestUninstall(req.id, req.tools) : 'uninstall needs an id';
        case 'rollback': return typeof req.id === 'string' ? this.requestRollback(req.id) : 'rollback needs an id';
        case 'setup': return typeof req.id === 'string' ? this.requestSetup(req.id) : 'setup needs an id';
        case 'hello': this.hello(req, client); return undefined;
        case 'source-add': return this.sourceAdd(req);
        case 'source-probe': return this.sourceProbe(req, reply);
        case 'source-remove': return this.sourceRemove(req.id);
        case 'login-start': return this.login.start();
        case 'login-cancel': this.login.cancel(); return null;
        case 'token-add': return this.tokenAdd(req, reply);
        case 'token-remove': return this.tokenRemove(req.id);
        case 'code-add': return this.codeAdd(req, reply);
        case 'code-remove': return this.codeRemove(req);
        case 'web': return this.setWeb(req.enable === true);
        case 'proxy-set': return this.setProxy(req.url);
        case 'stats': return this.setStats(req);
        case 'logs': return this.logs(req, reply);
        case 'uplink-prefer':
        case 'wifi-enable':
        case 'wifi-5ghz':
        case 'usb-phone':
        case 'wifi-scan':
        case 'wifi-connect':
        case 'wifi-forget': return this.uplinkRequest(req, reply);
        default: return `unknown op ${req.op}`;
        }
    }

    /* Queues what the version before left queued (handover). */
    takeQueue() {
        const file = path.join(this.conf.state_dir, 'queue.json');
        let items = [];
        try {
            items = readJson(file);
        } catch (e) { /* none */ }
        rmIfThere(file);
        const validId = (s) => {
            if (ID.test(s)) {
                return true;
            }
            const at = s.indexOf('@');
            return at > 0 && ID.test(s.slice(0, at)) && (ID.test(s.slice(at + 1)) || /^usb:[^\0\r\n]+$/.test(s.slice(at + 1)));
        };
        (Array.isArray(items) ? items : []).filter((q) => q && typeof q.id === 'string' && validId(q.id) &&
            ['install', 'uninstall', 'rollback', 'adopt', 'restore', 'relay', 'setup'].indexOf(q.op) >= 0)
            .forEach((q) => this.enqueue(q));
    }

    /* The new version is in place: the supervisor starts it once we exit. */
    handover() {
        console.log('handing over to the new version');
        // the new version takes up what is still queued, and starts it once it is kept
        if (this.queue.length) {
            mkdirp(this.conf.state_dir, 0o755);
            writeAtomic(path.join(this.conf.state_dir, 'queue.json'), JSON.stringify(this.queue));
        }
        this.clients.forEach((s) => s.end());
        this.server.close();
        try {
            fs.unlinkSync(this.conf.socket);
        } catch (e) { /* already gone */ }
        process.exit(HANDOVER_EXIT);
    }

    serve() {
        const sock = this.conf.socket;
        // The socket's folder may sit in world-writable, sticky /dev/shm. One
        // someone else made or can write to could swap the socket for a link
        // that the chown/chmod below would follow: it is renamed aside and the
        // folder made afresh, and used only once it is root's alone.
        const dir = path.dirname(sock);
        const safe = () => {
            const st = fs.lstatSync(dir);
            return st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o022);
        };
        if (fs.existsSync(dir) || isLink(dir)) {
            if (!safe()) {
                fs.renameSync(dir, `${dir}.untrusted-${Date.now()}`);
            }
        }
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, 0o755);
            fs.chmodSync(dir, 0o755);
        }
        if (!safe()) {
            throw new Error(`${dir} is not a folder only root can write to`);
        }
        try {
            fs.unlinkSync(sock);
        } catch (e) { /* none left */ }
        this.server = net.createServer((s) => this.accept(s));
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(sock, () => {
                if (process.getuid() === 0 && this.conf.socket_group) {
                    fs.chownSync(sock, 0, groupId(this.conf.socket_group));
                }
                fs.chmodSync(sock, 0o660);
                resolve();
            });
        });
    }

    /* One JSON request per line (README.md, "The socket"). Every client gets
     * the state on connect and whenever it changes (with only the texts of
     * the language its hello names, and download progress on its own when
     * its hello asks for it); a refused request
     * gets {type:"error", op, error}. The direct answer to a request carries
     * its "rid". */
    accept(s) {
        this.readUplink();
        // the first state goes out with the client's first request, a hello naming its language, or after HELLO_WAIT_MS
        let first = setTimeout(() => greet(), HELLO_WAIT_MS);
        const greet = () => {
            if (first && !s.destroyed) {
                clearTimeout(first);
                first = null;
                this.clients.add(s);
                this.send([s]);
            }
        };
        s.on('close', () => { clearTimeout(first); this.clients.delete(s); });
        s.on('error', () => { clearTimeout(first); this.clients.delete(s); });
        let buf = '';
        s.setEncoding('utf8');
        s.on('data', (d) => {
            buf += d;
            if (buf.length > 65536) {
                s.destroy();
                return;
            }
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let req;
                try {
                    req = JSON.parse(line);
                } catch (e) {
                    continue;
                }
                if (!req || typeof req !== 'object') {
                    continue;
                }
                if (first) {
                    if (req.op === 'hello') {
                        this.said.set(s, saidOf(req));
                    }
                    greet();
                }
                const rid = (typeof req.rid === 'string' && req.rid.length <= 64) || Number.isInteger(req.rid) ? { rid: req.rid } : {};
                const reply = (msg) => {
                    if (!s.destroyed) {
                        const out = msg.type === 'state' ? textsIn(msg, (this.said.get(s) || {}).language || null) : msg;
                        s.write(JSON.stringify(Object.assign({}, out, rid)) + '\n');
                    }
                };
                let error;
                try {
                    error = this.handle(req, reply, s);
                } catch (e) {
                    error = e.message;
                }
                if (error !== undefined) {
                    reply(error ? { type: 'error', op: req.op, error } : this.state());
                }
                // a change refused: the client's view may be out of date
                if (error && CHANGES.indexOf(req.op) >= 0) {
                    this.changed();
                }
            }
        });
    }

    /* Some network source was reached on the last check (a listing, or an
     * HTTP answer from its server), or there is none. */
    reached() {
        const net = this.stored.map((d) => this.src.get(d.id)).filter((rt) => rt.reader.network);
        return !net.length || net.some((rt) => rt.answered);
    }

    /* A version on trial is kept once it has done its job end to end: a
     * source read through the uplink (a listing, or an HTTP answer from its
     * server: its network path works), and a deploy tool that answers.
     * It keeps trying until TRIAL_WAIT_MS, so a start before the uplink is
     * up (a boot) or a passing network error is not taken for a broken
     * version. Otherwise it exits and the supervisor goes back to the version
     * on record in trial; the reason is left for the version that runs next.
     * The built-in source is read first, and every source only when it does
     * not answer: one answer shows the network path works, and the other
     * sources are read at the first check. A version the local installer put
     * there (trial-local) needs only the deploy tool: the car may have no
     * internet while it is set up. What the version before left queued, and
     * installs asked for meanwhile, wait for the trial's end. */
    commitTrial(trial) {
        const local = path.join(this.conf.tool_root, SELF, 'trial-local');
        const needsCatalog = !fs.existsSync(local);
        const deadline = Date.now() + TRIAL_WAIT_MS;
        const fetched = () => !needsCatalog || (readLease(this.conf).online && this.reached());
        // a local one: the sticks are read before the queue it takes up starts, which may install from them
        const sticks = () => {
            this.scanUsb();
            return Promise.all(this.usb.map((u) => this.checkSource(u.id)));
        };
        const builtin = this.stored.find((d) => d.builtin);
        const read = () => this.checkSource(builtin.id).then(() => (fetched() ? undefined : this.check()));
        const attempt = () => (!needsCatalog ? sticks() : (readLease(this.conf).online ? read() : Promise.resolve())
            .then(() => fetched() || Date.now() >= deadline ? undefined
                : new Promise((r) => setTimeout(r, 3000)).then(attempt)));
        this.busy = { id: SELF, phase: 'check' };
        this.takeQueue();
        this.changed();
        return attempt()
            .then(() => deployStatus(this.conf))
            .then((deploy) => {
                if (fetched() && deploy) {
                    fs.unlinkSync(trial);
                    rmIfThere(local);
                    console.log(`running ${this.version}: update committed`);
                    this.tokens.removeLegacy((l) => console.log(l));
                    this.busy = null;
                    this.next();
                    return;
                }
                const reason = fetched() ? 'the deploy tool does not answer it' :
                    !readLease(this.conf).online ? 'there was no internet to check it with' :
                        `it cannot fetch the catalog (${this.catalogError()})`;
                console.log(`${this.version} not kept: ${reason}`);
                rmIfThere(path.join(this.conf.state_dir, 'queue.json'));
                writeAtomic(path.join(this.conf.tool_root, SELF, 'trial-reason'), `${reason}\n`);
                process.exit(1);
            });
    }

    run() {
        return this.serve().then(() => {
            // folders earlier uids of theirs left, then their own
            this.retireUids().then(() => {
                this.fetcher.clean();
                cleanBuilds(this.conf, [this.scratch.dir]);
            });
            // what an install cut short handed the deploy tool: no install resumes from it
            try {
                cp.execFileSync('rm', ['-rf', path.join(this.conf.state_dir, 'verified'), path.join(this.scratch.dir, 'verified')], { stdio: 'ignore' });
            } catch (e) {
                console.log(`state/verified not removed: ${e.message}; the next start retries`);
            }
            this.running = true;
            this.writeSecrets();
            if (hasWeb()) {
                // also with false: removes any firewall rule or stale web-url an earlier run left
                Promise.resolve(this.applyWeb()).then(() => this.syncWebUrl());
            }
            const trial = path.join(this.conf.tool_root, SELF, 'trial');
            if (fs.existsSync(trial)) {
                this.commitTrial(trial);
            } else {
                rmIfThere(path.join(this.conf.tool_root, SELF, 'trial-local'));
                // a queue a version that was not kept left
                rmIfThere(path.join(this.conf.state_dir, 'queue.json'));
                console.log(`running ${this.version}`);
                // a version on trial keeps them for the one it may go back to
                this.tokens.removeLegacy((l) => console.log(l));
            }
            // written by the supervisor when a new version did not come up
            const rolledBack = path.join(this.conf.tool_root, SELF, 'rolled-back');
            const why = path.join(this.conf.tool_root, SELF, 'trial-reason');
            if (fs.existsSync(rolledBack)) {
                const failed = fs.readFileSync(rolledBack, 'utf8').trim();
                this.errors[SELF] = fs.existsSync(why) ?
                    `${failed} not kept: ${fs.readFileSync(why, 'utf8').trim()}; ${this.version} kept` :
                    `${failed} did not start; ${this.version} kept`;
                fs.unlinkSync(rolledBack);
            }
            if (fs.existsSync(why)) {
                fs.unlinkSync(why);
            }
            this.bootRefresh();
            let wasOnline = readLease(this.conf).online;
            // the first check also reads what an uplink that comes up before it brings
            let firstDue = true;
            setTimeout(() => {
                firstDue = false;
                this.check(true);
            }, Number(this.conf.first_check_s) * 1000);
            setInterval(() => this.check(true, true), Number(this.conf.check_interval_s) * 1000);
            // a Store update on trial: its process looked for each second while a trial is active
            this.armStoreTrial();
            // USB media: nothing announces a stick, so the mounts are looked
            // at; the token files too (the deploy tool changes them)
            setInterval(() => {
                this.scanUsb();
                this.scanTokens();
                this.watchPlaced();
                this.watchInstalled();
                if (this.uidsPending) {
                    this.checkUids();
                }
            }, (Number(this.conf.usb_poll_s) || 5) * 1000);
            // A version installed from outside (the deploy tool run from the
            // Mac) is taken up on trial too, with this one to return to; it
            // commits without the catalog (trial-local, commitTrial).
            const current = path.join(this.conf.tool_root, SELF, 'current');
            const here = fs.realpathSync(HERE);
            setInterval(() => {
                const online = readLease(this.conf).online;
                if (online !== wasOnline) {
                    wasOnline = online;
                    this.changed();
                    if (online && !firstDue) {
                        this.check(true);
                    }
                }
                // the Store installed or reinstalled gets the secret: under another
                // uid, or emptied by MainApp (its crash recovery reinstalls an app)
                const uid = storeUid(this.conf);
                if (uid !== this.storeSecretUid || this.storeSecretGone(uid)) {
                    this.writeSecrets();
                }
                this.watchLost();
                let target;
                try {
                    target = fs.realpathSync(current);
                } catch (e) {
                    return;
                }
                if (!this.busy && target !== here) {
                    let prev = here;
                    try {
                        const rel = path.relative(fs.realpathSync(path.join(this.conf.tool_root, SELF)), here);
                        if (/^versions\/[^/]+$/.test(rel)) {
                            prev = rel;
                        }
                    } catch (e) { /* outside tool_root */ }
                    writeAtomic(path.join(this.conf.tool_root, SELF, 'trial-local'), '');
                    writeAtomic(trial, `${prev}\n`);
                    this.handover();
                }
            }, 15000);
            // the uplink's status.json (its Wi-Fi scans and links), for connected clients
            setInterval(() => {
                if (this.clients.size && this.readUplink()) {
                    this.uplinkChanged();
                }
            }, (Number(this.conf.uplink_poll_s) || 2) * 1000);
        });
    }
}

/* ---- command line ----------------------------------------------------------- */

function printState(st) {
    const age = st.catalog.checkedAt ? `${Math.round((Date.now() - st.catalog.checkedAt) / 60000)} min ago` : 'never';
    console.log(`updater ${st.updater.version}, ${st.online ? 'online' : 'offline'}, catalog checked ${age}` +
        `${st.catalog.error ? ` (last check: ${st.catalog.error})` : ''}`);
    st.components.forEach((c) => {
        const what = {
            installed: `${c.installed}`,
            update: `${c.installed} -> ${c.version}`,
            available: `not installed (${c.version})`,
            newer: `${c.installed} (catalog has ${c.version})`
        }[c.status];
        const flags = [c.pendingReboot ? 'takes effect after reboot' : '', c.queued ? 'queued' : '',
            st.busy && st.busy.id === c.id ? st.busy.phase : '', c.error ? `error: ${c.error}` : ''].filter(Boolean);
        console.log(`  ${c.id.padEnd(22)} ${c.kind.padEnd(5)} ${what}${flags.length ? `  [${flags.join(', ')}]` : ''}`);
    });
}

function cli(argv) {
    const conf = loadConf();
    const [cmd, arg] = argv;
    if (cmd === 'daemon') {
        logToFile(conf.log_file);
        new Updater(conf).run().catch((err) => {
            console.error(`cannot start: ${err.message}`);
            process.exit(1);
        });
        return;
    }
    if (['status', 'check', 'install'].indexOf(cmd) < 0 || (cmd === 'install' && !arg)) {
        console.log('usage: updater.js daemon | status [--json] | check | install <id>');
        process.exitCode = 2;
        return;
    }
    const client = new UpdaterClient(conf.socket);
    let sent = false;
    let started = false;
    const done = (code, st) => {
        if (st) {
            if (arg === '--json') {
                console.log(JSON.stringify(st, null, 2));
            } else {
                printState(st);
            }
        }
        client.close();
        process.exitCode = code;
    };
    client.on('error', (err) => {
        console.error(`updater not reachable at ${conf.socket}: ${err.message}`);
        done(1);
    });
    client.on('reply-error', (err) => {
        console.error(err);
        done(1);
    });
    client.on('close', () => {
        // the updater closes every session when it hands over to a new version of itself
        console.log(cmd === 'install' && arg === SELF ? 'installed; the updater restarted into the new version' :
            'the updater closed the connection');
        done(cmd === 'install' && arg === SELF ? 0 : 1);
    });
    // the state at once, with every language's texts
    client.on('connect', () => client.send({ op: 'hello' }));
    client.on('state', (st) => {
        if (cmd === 'status') {
            done(0, st);
        } else if (!sent) {
            sent = true;
            client.send(cmd === 'check' ? { op: 'check' } : { op: 'install', id: arg });
        } else if (cmd === 'check' && !st.catalog.checking) {
            done(st.catalog.error ? 1 : 0, st);
        } else if (cmd === 'install') {
            const row = st.components.find((c) => c.id === arg);
            const active = (st.busy && st.busy.id === arg) || (row && row.queued);
            started = started || active;
            if (started && !active) {
                done(row && row.error ? 1 : 0, st);
            }
        }
    });
    client.connect();
}

if (require.main === module) {
    cli(process.argv.slice(2));
}

module.exports = { Updater, repoId, Fetcher, loadConf, installedApp, installedTool, fileLog, mainappProcess,
    // tests: a stand-in phone page
    _setWeb: (w) => { webOverride = w; } };
