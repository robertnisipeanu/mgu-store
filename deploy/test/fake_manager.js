'use strict';
/**
 * The app manager for the deploy tests, run as the deploy tool's kill
 * command: node fake_manager.js <pid>. It kills the node child named in
 * $FAKE_MGR_PIDFILE and respawns it (next pid, /proc/<pid>/stat started
 * now), then does what the manager does at start:
 *
 * - App::init for every registry entry: an app whose someipInterfaces/
 *   acl.json is missing fails to start and its entry is unpersisted;
 * - provisioning, with the fallback active (its copy and unit present):
 *   every app in custom_apps.json without a registry entry gets a fresh
 *   install from its preinstalled package, as the lowest uid in base.json's
 *   range with no registry entry (getFreeUserId; with $FAKE_MGR_HOMES_HELD
 *   set, none with a home either, as repquota lists it): source, acl.json,
 *   keychain, a uids.txt line, then the entry; an app listed without a
 *   package is asked of the backend;
 * - update: an entry whose installationSource is null takes a newer
 *   preinstalled package.
 *
 * When the killed child is fake_inplace.js (its pid in
 * $FAKE_MGR_PIDFILE.inplace), that process is killed too, and the
 * respawned child's pid is 900000 above it rather than the next one,
 * which the deploy tool's own process often has.
 * With $FAKE_MGR_HOOK set, the respawned child is fake_inplace.js on the
 * fallback copy when the fallback is active and its copy has the hook, and
 * $FAKE_MGR_PASS_MS (default 300) after its start it runs the start-up
 * provisioning pass (startupPass) on its own, as MainApp does once
 * provisioning reaches it.
 * With $FAKE_MGR_STAY_DOWN_AT set to n, the n-th kill respawns nothing.
 * With $FAKE_MGR_CRASH_MS set, the child the first kill respawns (the
 * $FAKE_MGR_CRASH_AT-th kill, counted from the first, when set) dies that
 * many ms after its start and oapcontroller starts another (the next pid),
 * logged as "crash <pid> <time in ms>".
 * With $FAKE_MGR_REJECT set ("1", or the ids it is for, comma-separated), a
 * fresh install is rejected (a manifest naming an interface the unit does
 * not have) and leaves nothing.
 * With $FAKE_MGR_DROP set to an app id, every update first deletes that
 * app's registry entry, as MainApp drops an app whose start fails.
 * With $FAKE_MGR_REUSE_UID set to an app id, an uninstall hands the freed
 * uid straight to that app, as MainApp installing one of its own apps then.
 * With $FAKE_MGR_UID_ONLY set, a fresh install stops after its uids.txt
 * line, with no registry entry.
 * With $FAKE_MGR_NO_KEYCHAIN set, a fresh install writes no keychain. With
 * $FAKE_MGR_NO_SOURCE set it is MainApp 8.1.1: an install or update records
 * no installationSource. The
 * JSON object in $FAKE_MGR_SECTIONS, when that file exists, holds
 * provisioning's own sections by app id: such an app's provisioningCache
 * is that section, not the fallback's flags.
 *
 * When the JSON array in $FAKE_MGR_RETIRED exists, it names the apps the
 * retired installer's edit lists while main.js carries that edit ("retired
 * edit" in it), with their flags forced, and the manager provisions every
 * registered app: an app listed by nothing (no section, not in the active
 * fallback's list, not in the edit) loses its tile (-enabled and -allowed
 * "false"), and a hidden app listed again gets that listing's flags back.
 * Every step is appended to $FAKE_MGR_LOG, one line each, the kill with
 * its time in ms and the app homes present at that moment.
 *
 * install(id), update(id) and uninstall(id) are the manager's install,
 * update and uninstall of one app, and rejectedUpdate(id) what its
 * rejected update leaves, for fake_inplace.js.
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const env = process.env;
const log = (line) => fs.appendFileSync(env.FAKE_MGR_LOG, `${line}\n`);
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } };
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };

const oap = env.MGU_DEPLOY_OAP;
const mgr = path.join(oap, 'oap_12201');
const appsDir = path.join(mgr, 'data', 'apps');
// MainApp's folder: MainApp-21's on a fake iDrive 8 ($FAKE_MGR_DIR oap-mainapp21)
const mainapp = env.FAKE_MGR_DIR === 'oap-mainapp21' ? env.MGU_DEPLOY_MAINAPP21 : env.MGU_DEPLOY_MAINAPP;
const pre = path.join(mainapp, 'preinstalled_apps');
const entries = () => (fs.existsSync(appsDir) ? fs.readdirSync(appsDir) : [])
    .filter((n) => n.endsWith('.json')).map((n) => ({ id: n.slice(0, -5), file: path.join(appsDir, n), entry: readJson(path.join(appsDir, n)) }));
const home = (uid) => path.join(oap, `oap_${uid}`);
const packageOf = (id) => fs.readdirSync(pre).filter((n) => n.startsWith(`${id}@`) && n.endsWith('.tgz'))
    .map((n) => ({ file: path.join(pre, n), version: n.slice(id.length + 1, -4) }))[0] || null;
const newer = (a, b) => {
    const x = a.split('.').map(Number);
    const y = b.split('.').map(Number);
    for (let i = 0; i < 3; i += 1) {
        if (x[i] !== y[i]) return x[i] > y[i];
    }
    return false;
};
function unpack(file, source) {
    fs.rmSync(source, { recursive: true, force: true });
    fs.mkdirSync(source, { recursive: true });
    cp.execFileSync('tar', ['-xzf', file, '-C', source]);
    // an npm-format package (files under package/), as MainApp-21 installs it
    const npm = path.join(source, 'package');
    if (fs.existsSync(path.join(npm, 'package.json')) && !fs.existsSync(path.join(source, 'package.json'))) {
        fs.readdirSync(npm).forEach((n) => fs.renameSync(path.join(npm, n), path.join(source, n)));
        fs.rmdirSync(npm);
    }
}
const fallbackActive = () => fs.existsSync(path.join(env.MGU_DEPLOY_VAR_OPT, 'mgu-deploy', 'main.js')) &&
    fs.existsSync(path.join(env.MGU_DEPLOY_SYSTEMD, 'mgu-app-fallback.service'));
const customApps = () => (fallbackActive() ? (readJson(path.join(mgr, 'data', 'custom_apps.json')) || {}) : {});
const sectionsOf = () => (env.FAKE_MGR_SECTIONS && readJson(env.FAKE_MGR_SECTIONS)) || {};

/* What MainApp does to an app whose start fails, done to $FAKE_MGR_DROP's
 * app during another app's update. */
function dropOther() {
    const f = env.FAKE_MGR_DROP ? path.join(appsDir, `${env.FAKE_MGR_DROP}.json`) : null;
    if (f && fs.existsSync(f)) {
        fs.unlinkSync(f);
        log(`dropped ${env.FAKE_MGR_DROP}`);
    }
}
/* A fresh install of id from its preinstalled package, as the lowest free
 * uid; the uid, or null when there is no package (a backend query). The
 * entry's installationSource is source when given (null: the install has
 * not set it yet). */
function install(id, how, source) {
    const pkg = packageOf(id);
    if (!pkg) {
        log(`backend-query ${id}`);
        return null;
    }
    const range = readJson(path.join(mainapp, 'config', 'base.json')).usableUidsAndGids;
    const used = new Set(entries().map((e) => e.entry && e.entry.userId));
    let uid = range.min;
    // $FAKE_MGR_HOMES_HELD: a uid whose home is there is held (repquota lists it)
    // $FAKE_MGR_SKIP_UIDS: uids it gives no app (comma-separated)
    const skip = (env.FAKE_MGR_SKIP_UIDS || '').split(',').map(Number);
    while (used.has(uid) || skip.indexOf(uid) >= 0 || (env.FAKE_MGR_HOMES_HELD && fs.existsSync(home(uid)))) uid += 1;
    if (uid > range.max) {
        log(`no free uid for ${id}`);
        return null;
    }
    const h = home(uid);
    if (env.FAKE_MGR_REJECT && (env.FAKE_MGR_REJECT === '1' || env.FAKE_MGR_REJECT.split(',').indexOf(id) >= 0)) {
        log(`rejected install ${id} ${pkg.version}`);
        return null;
    }
    unpack(pkg.file, path.join(h, 'source'));
    givePermissions(id);
    write(path.join(h, 'someipInterfaces', 'acl.json'), '{}\n');
    // $FAKE_MGR_MAKES_DATA: the app writes its data folder as it starts
    if (env.FAKE_MGR_MAKES_DATA) write(path.join(h, 'data', 'made.json'), '{}\n');
    if (!env.FAKE_MGR_NO_KEYCHAIN) {
        write(path.join(h, 'security', 'joynrKeyChain.json'), '{"fake":true}\n');
    }
    const uids = path.join(mgr, 'security', 'uids.txt'), had = fs.readFileSync(uids, 'utf8');
    fs.appendFileSync(uids, `${had && !had.endsWith('\n') ? '\n' : ''}${uid}=${id}\n`);
    if (env.FAKE_MGR_UID_ONLY) {
        log(`install ${id} ${pkg.version} stopped before its entry`);
        return null;
    }
    const e = { userId: uid, installationSource: source === undefined ? 'PREINSTALLED' : source,
        provisioningCache: sectionsOf()[id] || customApps()[id], configStateQueueIndex: null };
    if (env.FAKE_MGR_NO_SOURCE) delete e.installationSource;
    write(path.join(appsDir, `${id}.json`), JSON.stringify(e));
    log(`install ${id} ${pkg.version} uid ${uid}${how || ''}`);
    return uid;
}

/* The update of a registered app to a newer preinstalled package, its uid
 * kept; whether it updated. */
function update(id, how) {
    dropOther();
    const e = entries().find((x) => x.id === id);
    const pkg = packageOf(id);
    if (!e || !e.entry || !pkg) return false;
    const source = path.join(home(e.entry.userId), 'source');
    const have = readJson(path.join(source, 'package.json'));
    if (!have || !newer(pkg.version, have.version)) return false;
    unpack(pkg.file, source);
    givePermissions(id);
    if (!env.FAKE_MGR_NO_SOURCE) fs.writeFileSync(e.file, JSON.stringify(Object.assign(e.entry, { installationSource: 'PREINSTALLED' })));
    log(`update ${id} ${pkg.version} uid ${e.entry.userId}${how || ''}`);
    return true;
}

/* What MainApp's update leaves when its installer rejects the new version
 * at generateSomeipInterfaces: the app unregistered and its entry
 * deleted, its source/, rhmiData/ and rhmiDataStartWidget/ removed and
 * someipInterfaces/ made again, empty; its data, keychain and uid stay. */
function rejectedUpdate(id) {
    const e = entries().find((x) => x.id === id);
    if (!e || !e.entry || !e.entry.userId) return;
    const h = home(e.entry.userId);
    fs.unlinkSync(e.file);
    ['source', 'rhmiData', 'rhmiDataStartWidget', 'someipInterfaces'].forEach((n) => fs.rmSync(path.join(h, n), { recursive: true, force: true }));
    fs.mkdirSync(path.join(h, 'someipInterfaces'));
    log(`rejected update ${id} uid ${e.entry.userId}`);
}

/* The permissions the head unit's services hold for an app, which aclManager.js
 * (the stand-in fakeRoot writes) gives: a file for each app that has them. */
/* Process pid as the kernel shows MainApp's: its user and groups, a child of oapcontroller. */
const asManager = (pid) => {
    const dir = (p) => path.join(env.MGU_DEPLOY_PROC, String(p));
    write(path.join(dir(pid), 'status'), 'Name:\tnode\nPPid:\t800000\nUid:\t12201\t12201\t12201\t12201\nGid:\t12201\t12201\t12201\t12201\nGroups:\t903 905 12201 12202 \n');
    fs.mkdirSync(dir(800000), { recursive: true });
    try { fs.symlinkSync('/usr/bin/oapcontroller', path.join(dir(800000), 'exe')); } catch (e) { if (e.code !== 'EEXIST') throw e; }
};
const permissionFile = (id) => path.join(`${env.FAKE_MGR_PIDFILE}.permissions`, id);
const givePermissions = (id) => write(permissionFile(id), '');
const takePermissions = (id) => fs.rmSync(permissionFile(id), { force: true });

/* An update in steps: the app unregistered as by rejectedUpdate, then back
 * from its newer package under its uid. */
function unregister(id) {
    const e = entries().find((x) => x.id === id);
    rejectedUpdate(id);
    return e.entry;
}
function registerAgain(id, entry) {
    const pkg = packageOf(id), h = home(entry.userId);
    unpack(pkg.file, path.join(h, 'source'));
    write(path.join(h, 'someipInterfaces', 'acl.json'), '{}\n');
    write(path.join(appsDir, `${id}.json`), JSON.stringify(Object.assign({}, entry, { installationSource: 'PREINSTALLED' })));
    log(`update ${id} ${pkg.version} uid ${entry.userId} in place`);
}
/* uids.txt's lines, as MainApp writes them from its registry. */
const uidLines = () => entries().filter((e) => e.entry && e.entry.userId).map((e) => `${e.entry.userId}=${e.id}`);

/* The uninstall of a registered app: its entry, its home and its
 * uids.txt line go; whether it was registered. */
function uninstall(id, how) {
    const e = entries().find((x) => x.id === id);
    if (!e || !e.entry || !e.entry.userId) return false;
    fs.rmSync(home(e.entry.userId), { recursive: true, force: true });
    takePermissions(id);
    fs.unlinkSync(e.file);
    const uids = path.join(mgr, 'security', 'uids.txt');
    fs.writeFileSync(uids, fs.readFileSync(uids, 'utf8').split('\n').filter((l) => l !== `${e.entry.userId}=${id}`).join('\n'));
    log(`uninstall ${id} uid ${e.entry.userId}${how || ''}`);
    const other = process.env.FAKE_MGR_REUSE_UID;
    if (other) {
        fs.mkdirSync(path.join(home(e.entry.userId), 'source'), { recursive: true });
        fs.writeFileSync(path.join(home(e.entry.userId), 'source', 'package.json'), JSON.stringify({ name: other, version: '1.0.0' }) + '\n');
        fs.writeFileSync(path.join(path.dirname(e.file), `${other}.json`), JSON.stringify({ userId: e.entry.userId, installationSource: 'PREINSTALLED' }));
        log(`install ${other} uid ${e.entry.userId} (reused)`);
    }
    return true;
}

/* MainApp's start-up provisioning pass: every app marked PREINSTALLED that
 * the fallback lists is updated from a newer preinstalled package. */
function startupPass() {
    log('start-up pass');
    const custom = customApps();
    entries().forEach(({ id, entry }) => {
        // as MainApp's: each app it registers writes the lines of all
        if (entry && entry.installationSource === 'PREINSTALLED' && id in custom && update(id, ' at start')) {
            fs.writeFileSync(path.join(mgr, 'security', 'uids.txt'), uidLines().join('\n'));
        }
    });
}

function bounce() {
    const old = Number(fs.readFileSync(env.FAKE_MGR_PIDFILE, 'utf8'));
    const killsBefore = () => (fs.existsSync(env.FAKE_MGR_LOG) ? fs.readFileSync(env.FAKE_MGR_LOG, 'utf8') : '')
        .split('\n').filter((l) => l.startsWith('kill ')).length;
    if (Number(process.argv[2]) !== old) {
        log(`kill of an unknown pid ${process.argv[2]}`);
        process.exit(1);
    }
    const marker = `${env.FAKE_MGR_PIDFILE}.inplace`;
    const real = fs.existsSync(marker) && Number(fs.readFileSync(marker, 'utf8')) === old;
    if (real) {
        try { process.kill(old, 'SIGKILL'); } catch (e) { /* gone already */ }
        fs.unlinkSync(marker);
    }
    const homes = fs.readdirSync(oap).filter((n) => /^oap_\d+$/.test(n)).sort();
    const now = Date.now();
    log(`kill ${old} ${now} homes ${homes.join(',')}`);
    // $FAKE_MGR_STAY_DOWN_AT: the kill, counted from the first, after which no child comes back
    if (env.FAKE_MGR_STAY_DOWN_AT && killsBefore() === Number(env.FAKE_MGR_STAY_DOWN_AT)) {
        fs.writeFileSync(env.FAKE_MGR_PIDFILE, '');
        log('stays down');
        process.exit(0);
    }

    const btime = Number(/btime (\d+)/.exec(fs.readFileSync(env.MGU_DEPLOY_PROC_STAT, 'utf8'))[1]);
    // after a real process, not the next pid: the deploy tool's own may be that one
    const pid = real ? 900000 + old : old + 1;
    const ticks = Math.round((now / 1000 - btime) * 100);
    write(path.join(env.MGU_DEPLOY_PROC, String(pid), 'stat'),
        `${pid} (node) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0\n`);
    asManager(pid);
    fs.writeFileSync(env.FAKE_MGR_PIDFILE, String(pid));
    const crashed = `${env.FAKE_MGR_PIDFILE}.crashed`;
    if (env.FAKE_MGR_CRASH_MS && !fs.existsSync(crashed) && (!env.FAKE_MGR_CRASH_AT || killsBefore() === Number(env.FAKE_MGR_CRASH_AT))) {
        fs.writeFileSync(crashed, '');
        cp.spawn(process.execPath, [__filename, '--crash', String(pid)], { detached: true, stdio: 'ignore' }).unref();
    }

    entries().forEach(({ id, file, entry }) => {
        if (!entry || !entry.userId) return;
        const h = home(entry.userId);
        if (fs.existsSync(path.join(h, 'source', 'package.json')) && !fs.existsSync(path.join(h, 'someipInterfaces', 'acl.json'))) {
            fs.unlinkSync(file);
            log(`init-failed ${id}: no acl.json; entry unpersisted`);
        }
    });

    // $FAKE_MGR_NO_START_INSTALL: a start that installs no listed app (MainApp 6.5.5)
    const custom = customApps();
    Object.keys(custom).forEach((id) => {
        if (!env.FAKE_MGR_NO_START_INSTALL && !entries().some((e) => e.id === id)) install(id);
    });

    const retired = env.FAKE_MGR_RETIRED ? readJson(env.FAKE_MGR_RETIRED) : null;
    if (Array.isArray(retired)) {
        const sections = sectionsOf();
        const edit = fs.readFileSync(path.join(env.MGU_DEPLOY_MAINAPP, 'src', 'main.js'), 'utf8').includes('retired edit');
        const forced = { '-enabled': 'true', '-allowed': 'true', '-appStartType': 'manually',
            '-userLoginRequired': 'false', '-updateMechanism': 'PLATFORM' };
        const shows = (c) => !!c && c['-enabled'] === 'true' && c['-allowed'] === 'true';
        entries().forEach(({ id, file, entry }) => {
            if (!entry || !entry.userId) return;
            const listing = sections[id] || custom[id] || (edit && retired.includes(id) ? forced : null);
            if (!listing && shows(entry.provisioningCache)) {
                entry.provisioningCache = Object.assign({}, entry.provisioningCache, { '-enabled': 'false', '-allowed': 'false' });
                fs.writeFileSync(file, JSON.stringify(entry));
                log(`hidden ${id}: listed by nothing`);
            } else if (listing && !shows(entry.provisioningCache)) {
                entry.provisioningCache = listing;
                fs.writeFileSync(file, JSON.stringify(entry));
                log(`shown ${id}`);
            }
        });
    }

    entries().forEach(({ id, entry }) => {
        if (entry && entry.installationSource === null) update(id);
    });

    // $FAKE_MGR_HOOK: the respawned child runs the fallback copy's in-place hook, as on the unit
    const copy = path.join(env.MGU_DEPLOY_VAR_OPT, 'mgu-deploy', 'main.js');
    if (env.FAKE_MGR_HOOK && fallbackActive() && fs.readFileSync(copy, 'utf8').includes('mgu-deploy in-place install')) {
        cp.spawn(process.execPath, [path.join(__dirname, 'fake_inplace.js'), copy], { detached: true, stdio: 'ignore',
            env: Object.assign({}, env, { FAKE_MGR_PASS_MS: env.FAKE_MGR_PASS_MS || '300' }) }).unref();
        const t0 = Date.now();
        while (fs.readFileSync(env.FAKE_MGR_PIDFILE, 'utf8') === String(pid) && Date.now() - t0 < 10000) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        }
    }
}

module.exports = { install, update, uninstall, rejectedUpdate, unregister, registerAgain, givePermissions, takePermissions, uidLines, startupPass, asManager, log };
/* The child pid dies $FAKE_MGR_CRASH_MS after it started; the next pid is respawned. */
function crash(pid) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(env.FAKE_MGR_CRASH_MS));
    if (fs.readFileSync(env.FAKE_MGR_PIDFILE, 'utf8') !== String(pid)) {
        return;
    }
    const btime = Number(/btime (\d+)/.exec(fs.readFileSync(env.MGU_DEPLOY_PROC_STAT, 'utf8'))[1]);
    write(path.join(env.MGU_DEPLOY_PROC, String(pid + 1), 'stat'),
        `${pid + 1} (node) S 1 ${pid + 1} ${pid + 1} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${Math.round((Date.now() / 1000 - btime) * 100)} 0 0\n`);
    fs.writeFileSync(env.FAKE_MGR_PIDFILE, String(pid + 1));
    log(`crash ${pid} ${Date.now()}`);
}

if (require.main === module) {
    if (process.argv[2] === '--crash') crash(Number(process.argv[3]));
    else bounce();
}
