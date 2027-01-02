#!/usr/bin/env node
'use strict';
/**
 * Stand-in for the deploy tool's on-unit script in the updater tests:
 *   fake_deploy.js install --artifact <file> --yes [--older]
 *   fake_deploy.js uninstall <id> --yes
 *   fake_deploy.js rollback <id> --yes
 *   fake_deploy.js status --json
 *   fake_deploy.js sdk-donor --json       { path: $FAKE_DONOR, module: $FAKE_SDK_MODULE }
 *   fake_deploy.js appmanager adopt --yes
 *   fake_deploy.js fallback relist        removes $FAKE_DEPLOY_LOG.fallbacklost (status --json's fallback.lost while it exists)
 * $FAKE_DEPLOY_LOG.appmanager holds what status --json says of IterioDev's
 * App Manager (appmanager), and $FAKE_DEPLOY_LOG.idrive7 the apps
 * idrive7-apps' own installer put there (idrive7.apps); adopt sets its
 * record to the JSON in $FAKE_DEPLOY_LOG.amrecord, and uninstall
 * oap-appmanager marks it removed.
 * A tool artifact (component.json at the root) lands in
 * $TOOL_ROOT/<id>/versions/<version>/ with `current` switched by rename,
 * and only the new version and the one `current` pointed to before remain;
 * an app (package.json at the root or under package/, a source package's
 * mgu-app.json, an .mgu's meta.json) is recorded the way MainApp records
 * one: an $OAP_ROOT/oap_12201 registry entry naming its uid (one per app)
 * and that uid's source/package.json; an app older than the one installed
 * only with --older. Every call is logged
 * to $FAKE_DEPLOY_LOG; while $FAKE_DEPLOY_LOG.fail exists, install exits
 * with the status it holds, giving "test failure <status>" as its reason;
 * while $FAKE_DEPLOY_LOG.failafter exists, a tool install exits 1 once the
 * new version is current.
 * $FAKE_DEPLOY_LOG.pending lists ids (one per line) reported under
 * pending_reboot, whose service counts as not restarted; $FAKE_PENDING
 * more, comma-separated, each `id` or `id=reason`; $FAKE_LAST_APPLY is
 * the JSON status --json gives as last_apply;
 * while $FAKE_DEPLOY_LOG.rollbackfail exists, rollback exits 1, and while
 * $FAKE_DEPLOY_LOG.rollbackexit exists, with the status it holds.
 * $FAKE_DEPLOY_LOG.previous holds { <app id>: <version> }: the app's kept
 * older package, status --json's previous, which its rollback installs (a
 * tool's previous is its other version kept); $FAKE_LAST_VERIFY is the
 * JSON status --json gives as last_verify.
 * $FAKE_DEPLOY_LOG.stale holds { <id>: { why, kept } }: status --json's
 * stale and kept of that component, until an install of it.
 * status --json says the head unit is $FAKE_UNIT_HMI (ID7 without it) and
 * lists every installed tool with what it provides (component.json
 * mguProvides) and every app MainApp's registry names. A root-service package (package.json with mguService) is
 * installed as the tool of its name, providing its kind; providers of one
 * capability install side by side.
 * $FAKE_DEPLOY_LOG.lost holds [{ id, version, package }]: the apps MainApp's
 * registry lost while their package is kept, status --json's lost_apps
 * while the app is not registered; $FAKE_DEPLOY_LOG.guard the MainApp
 * guard's reason (mainapp_guard); while $FAKE_DEPLOY_LOG.bounces exists an
 * app install restarts the app manager (last_bounce_at), and
 * $FAKE_DEPLOY_LOG.tiles ({ <app id>: false | "withheld" }) names the apps
 * whose tile does not show (tile_visible), "withheld" by provisioning's own
 * section (tile_withheld).
 * $FAKE_DEPLOY_LOG.appuids holds status --json's app_uids (left out without it).
 * $FAKE_DEPLOY_LOG.setup holds { <id>: why }: status --json's needs_setup
 * of that tool; relay <id> --yes moves a kept stale tool there, and setup
 * <id> --yes and an install of it clear it; while $FAKE_DEPLOY_LOG.setupfail
 * exists, setup exits 1.
 * mgu-uplink stands for the internet: once its current version runs, the
 * lease at $FAKE_LEASE exists ($FAKE_LEASE.good copied) unless that
 * version's component.json says "test_broken": true.
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const mkdirp = require('./mkdirp');

const [cmd, , file] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DEPLOY_LOG, `${process.argv.slice(2).join(' ')}\n`);

function pendingIds() {
    try {
        return fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.pending`, 'utf8').split('\n').filter(Boolean);
    } catch (e) {
        return [];
    }
}

/* The internet as the running mgu-uplink version gives it. */
function uplinkRuns(root) {
    if (path.basename(root) !== 'mgu-uplink' || pendingIds().indexOf('mgu-uplink') >= 0 || !process.env.FAKE_LEASE) {
        return;
    }
    const c = JSON.parse(fs.readFileSync(path.join(root, 'current', 'component.json'), 'utf8'));
    if (c.test_broken) {
        try {
            fs.unlinkSync(process.env.FAKE_LEASE);
        } catch (e) { /* already offline */ }
    } else {
        fs.copyFileSync(`${process.env.FAKE_LEASE}.good`, process.env.FAKE_LEASE);
    }
}

function switchTo(root, version) {
    try {
        fs.unlinkSync(path.join(root, 'current.new'));
    } catch (e) { /* none */ }
    fs.symlinkSync(`versions/${version}`, path.join(root, 'current.new'));
    fs.renameSync(path.join(root, 'current.new'), path.join(root, 'current'));
}

if (cmd === 'rollback') {
    if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.rollbackfail`)) {
        process.exit(1);
    }
    if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.rollbackexit`)) {
        process.exit(Number(fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.rollbackexit`, 'utf8')));
    }
    const prev = readOr('previous', {});
    const reg = path.join(process.env.OAP_ROOT, 'oap_12201', 'data', 'apps', `${process.argv[3]}.json`);
    if (fs.existsSync(reg)) {
        if (!prev[process.argv[3]]) {
            process.stderr.write('mgu-deploy: no earlier version is kept to roll back to\n');
            process.exit(2);
        }
        const pkg = path.join(process.env.OAP_ROOT, `oap_${JSON.parse(fs.readFileSync(reg, 'utf8')).userId}`, 'source', 'package.json');
        fs.writeFileSync(pkg, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(pkg, 'utf8')), { version: prev[process.argv[3]] })));
        delete prev[process.argv[3]];
        fs.writeFileSync(`${process.env.FAKE_DEPLOY_LOG}.previous`, JSON.stringify(prev));
        process.exit(0);
    }
    const root = path.join(process.env.TOOL_ROOT, process.argv[3]);
    const now = path.basename(fs.readlinkSync(path.join(root, 'current')));
    const other = fs.readdirSync(path.join(root, 'versions')).find((v) => v !== now);
    if (!other) {
        process.exit(1);
    }
    switchTo(root, other);
    uplinkRuns(root);
    console.log(`${path.basename(root)} back to ${other}`);
    process.exit(0);
}
const AM_FILE = `${process.env.FAKE_DEPLOY_LOG}.appmanager`;
const readAm = () => (fs.existsSync(AM_FILE) ? JSON.parse(fs.readFileSync(AM_FILE, 'utf8')) : null);
if (cmd === 'fallback') {
    fs.unlinkSync(`${process.env.FAKE_DEPLOY_LOG}.fallbacklost`);
    process.exit(0);
}
if (cmd === 'appmanager') {
    const am = readAm();
    if (process.argv[3] !== 'adopt' || !am || !am.present) {
        process.stderr.write('mgu-deploy: IterioDev\'s App Manager is not on this head unit\n');
        process.exit(2);
    }
    am.record = JSON.parse(fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.amrecord`, 'utf8'));
    am.daemon = 'inactive';
    fs.writeFileSync(AM_FILE, JSON.stringify(am));
    console.log('adopted');
    process.exit(0);
}
if (cmd === 'sdk-donor') {
    if (!process.env.FAKE_DONOR) {
        process.stderr.write('mgu-deploy: no donor bundle on this unit\n');
        process.exit(1);
    }
    console.log(JSON.stringify(Object.assign({ path: process.env.FAKE_DONOR },
        process.env.FAKE_SDK_MODULE ? { module: process.env.FAKE_SDK_MODULE } : {})));
    process.exit(0);
}
if (cmd === 'uninstall') {
    const id = process.argv[3];
    const am = readAm();
    if (id === 'oap-appmanager' && am && am.present) {
        fs.writeFileSync(AM_FILE, JSON.stringify(Object.assign(am, { present: false, record: Object.assign(am.record || {}, { removed: 'now' }) })));
    }
    if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.fail`)) {
        process.stderr.write('mgu-deploy: test failure\n');
        process.exit(1);
    }
    const reg = path.join(process.env.OAP_ROOT, 'oap_12201', 'data', 'apps', `${id}.json`);
    if (fs.existsSync(reg)) {
        const uid = JSON.parse(fs.readFileSync(reg, 'utf8')).userId;
        fs.unlinkSync(reg);
        cp.execFileSync('rm', ['-rf', path.join(process.env.OAP_ROOT, `oap_${uid}`, 'source')]);
    } else {
        cp.execFileSync('rm', ['-rf', path.join(process.env.TOOL_ROOT, id)]);
    }
    console.log(`${id} removed`);
    process.exit(0);
}
function readOr(ext, dflt) {
    try {
        return JSON.parse(fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.${ext}`, 'utf8'));
    } catch (e) {
        return dflt;
    }
}
function registeredUids(dir) {
    return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((n) => /\.json$/.test(n)).map((n) => {
        try {
            return JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')).userId;
        } catch (e) {
            return null;
        }
    }).filter((uid) => uid != null);
}
function freeAppUid(dir) {
    const used = new Set(registeredUids(dir).map(Number));
    let uid = 13000;
    while (used.has(uid) || fs.existsSync(path.join(process.env.OAP_ROOT, `oap_${uid}`))) {
        uid++;
    }
    return uid;
}
function older(version, installed) {
    const valid = /^\d+\.\d+\.\d+$/;
    if (!valid.test(version) || !valid.test(installed)) return false;
    const a = version.split('.').map(Number), b = installed.split('.').map(Number);
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
}
/* Every app MainApp's registry names, as the deploy tool's status lists them. */
function apps() {
    const dir = path.join(process.env.OAP_ROOT, 'oap_12201', 'data', 'apps');
    return registeredUids(dir).map((uid) => {
        try {
            const p = JSON.parse(fs.readFileSync(path.join(process.env.OAP_ROOT, `oap_${uid}`, 'source', 'package.json'), 'utf8'));
            return { id: p.name, kind: 'app', version: p.version, uid, previous: readOr('previous', {})[p.name] || null,
                tile_visible: [false, 'withheld'].indexOf(readOr('tiles', {})[p.name]) < 0, tile_withheld: readOr('tiles', {})[p.name] === 'withheld' };
        } catch (e) {
            return null;
        }
    }).filter(Boolean);
}
function tools() {
    const root = process.env.TOOL_ROOT;
    return (fs.existsSync(root) ? fs.readdirSync(root) : []).map((id) => {
        try {
            return JSON.parse(fs.readFileSync(path.join(root, id, 'current', 'component.json'), 'utf8'));
        } catch (e) {
            return null;
        }
    }).filter((c) => c && c.id);
}
const SETUP_FILE = `${process.env.FAKE_DEPLOY_LOG}.setup`;
const readSetup = () => (fs.existsSync(SETUP_FILE) ? JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')) : {});
const setSetup = (id, why) => {
    const s = readSetup();
    if (why) s[id] = why; else delete s[id];
    fs.writeFileSync(SETUP_FILE, JSON.stringify(s));
};
const STALE_FILE = `${process.env.FAKE_DEPLOY_LOG}.stale`;
const readStale = () => (fs.existsSync(STALE_FILE) ? JSON.parse(fs.readFileSync(STALE_FILE, 'utf8')) : {});
const withStale = (c) => {
    const s = readStale()[c.id];
    const out = s ? Object.assign(c, { stale: s.why, kept: !!s.kept }) : Object.assign(c, { stale: null });
    return c.kind === 'tool' ? Object.assign(out, { needs_setup: readSetup()[c.id] || null }) : out;
};
const unstale = (id) => {
    const s = readStale();
    if (s[id]) {
        delete s[id];
        fs.writeFileSync(STALE_FILE, JSON.stringify(s));
    }
};
if (cmd === 'relay' || cmd === 'setup') {
    const id = process.argv[3], st = readStale()[id];
    if (cmd === 'relay' && st && st.kept) {
        unstale(id);
        setSetup(id, st.why);
    } else if (cmd === 'setup') {
        if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.setupfail`)) {
            process.stderr.write(`mgu-deploy: ${id}: activate exited 3\n`);
            process.exit(1);
        }
        if (!readSetup()[id]) {
            process.stderr.write(`mgu-deploy: ${id} needs no setup\n`);
            process.exit(2);
        }
        setSetup(id, null);
    }
    process.exit(0);
}
if (cmd === 'status') {
    const pending = (process.env.FAKE_PENDING || '').split(',').filter(Boolean).concat(pendingIds());
    console.log(JSON.stringify({ unit: { hmi: process.env.FAKE_UNIT_HMI || 'ID7', firmware: 'test firmware' },
        components: tools().map((c) => ({ id: c.id, kind: 'tool', version: c.version, provides: c.mguProvides || null,
            previous: fs.readdirSync(path.join(process.env.TOOL_ROOT, c.id, 'versions')).find((v) => older(v, c.version)) || null })).concat(apps()).map(withStale),
        pending_reboot: pending.map((p) => ({ id: p.split('=')[0], reason: p.split('=')[1] || 'test' })), appmanager: readAm(),
        last_apply: process.env.FAKE_LAST_APPLY ? JSON.parse(process.env.FAKE_LAST_APPLY) : null,
        last_verify: process.env.FAKE_LAST_VERIFY ? JSON.parse(process.env.FAKE_LAST_VERIFY) : null,
        idrive7: { apps: fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.idrive7`) ? JSON.parse(fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.idrive7`, 'utf8')) : [] },
        fallback: { lost: fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.fallbacklost`) },
        lost_apps: readOr('lost', []).filter((a) => !apps().some((x) => x.id === a.id)),
        mainapp_guard: fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.guard`) ? fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.guard`, 'utf8').trim() : null,
        last_bounce_at: readOr('bounce-at', null), app_uids: readOr('appuids', undefined) }));
    process.exit(0);
}
if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.fail`)) {
    const status = Number(fs.readFileSync(`${process.env.FAKE_DEPLOY_LOG}.fail`, 'utf8'));
    process.stderr.write(`mgu-deploy: test failure ${status}\n`);
    process.exit(status);
}
const tmp = fs.mkdtempSync('/tmp/fake-deploy-');
cp.execFileSync('tar', ['-xzf', file, '-C', tmp]);
const svc = (() => {
    try {
        const p = JSON.parse(fs.readFileSync(path.join(tmp, 'package', 'package.json'), 'utf8'));
        return p.mguService ? p : null;
    } catch (e) {
        return null;
    }
})();
if (svc) {
    mkdirp(path.join(tmp, 'files'));
    fs.writeFileSync(path.join(tmp, 'component.json'), JSON.stringify({ id: svc.name, kind: 'tool', version: svc.version, mguProvides: svc.mguService }));
}
if (fs.existsSync(path.join(tmp, 'component.json'))) {
    const c = JSON.parse(fs.readFileSync(path.join(tmp, 'component.json'), 'utf8'));
    const root = path.join(process.env.TOOL_ROOT, c.id);
    const dest = path.join(root, 'versions', c.version);
    mkdirp(dest);
    cp.execFileSync('cp', ['-a', `${path.join(tmp, 'files')}/.`, dest]);
    fs.copyFileSync(path.join(tmp, 'component.json'), path.join(dest, 'component.json'));
    let before = null;
    try {
        before = path.basename(fs.readlinkSync(path.join(root, 'current')));
    } catch (e) { /* first install */ }
    switchTo(root, c.version);
    fs.readdirSync(path.join(root, 'versions')).filter((v) => v !== c.version && v !== before)
        .forEach((v) => cp.execFileSync('rm', ['-rf', path.join(root, 'versions', v)]));
    uplinkRuns(root);
    unstale(c.id);
    setSetup(c.id, null);
    console.log(`${c.id} ${c.version} installed`);
    if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.failafter`)) {
        process.stderr.write(`mgu-deploy: ${c.id} ${c.version}: activate failed, and its deactivate too\n`);
        process.exit(1);
    }
} else {
    const read = (p) => JSON.parse(fs.readFileSync(path.join(tmp, p), 'utf8'));
    const own = ['package.json', 'package/package.json', 'mgu-app.json', 'meta.json'].find((p) => fs.existsSync(path.join(tmp, p)));
    const m = read(own);
    // the deploy tool marks every app it installs local
    const pkg = Object.assign({}, m, { name: m.name || m.id, version: m.version, built: own === 'mgu-app.json', from: own, mguLocalOnly: true });
    const oap = process.env.OAP_ROOT;
    const apps = path.join(oap, 'oap_12201', 'data', 'apps');
    mkdirp(apps);
    const reg = path.join(apps, `${pkg.name}.json`);
    const uid = fs.existsSync(reg) ? JSON.parse(fs.readFileSync(reg, 'utf8')).userId : freeAppUid(apps);
    // an older version only with --older, as the deploy tool
    const had = fs.existsSync(reg) && JSON.parse(fs.readFileSync(path.join(oap, `oap_${uid}`, 'source', 'package.json'), 'utf8')).version;
    if (had && older(pkg.version, had) && process.argv.indexOf('--older') < 0) {
        process.stderr.write(`mgu-deploy: ${pkg.name} ${had} is installed; ${pkg.version} is a downgrade, uninstall first\n`);
        process.exit(2);
    }
    mkdirp(path.join(oap, `oap_${uid}`, 'source'));
    fs.writeFileSync(reg, JSON.stringify({ userId: uid }));
    fs.writeFileSync(path.join(oap, `oap_${uid}`, 'source', 'package.json'), JSON.stringify(pkg));
    // MainApp's layout of the app's RHMI: rhmiData/ in its home, its texts as strings/<language>.json
    const rhmi = ['rhmiData', 'package/rhmiData', 'source/rhmiData'].map((d) => path.join(tmp, d))
        .find((d) => fs.existsSync(path.join(d, 'application.json')));
    if (rhmi) {
        const home = path.join(oap, `oap_${uid}`, 'rhmiData');
        mkdirp(path.join(home, 'strings'));
        fs.copyFileSync(path.join(rhmi, 'application.json'), path.join(home, 'application.json'));
        const texts = path.join(rhmi, 'variantGroups', 'Common', 'texts', 'en_GB.json');
        if (fs.existsSync(texts)) {
            fs.copyFileSync(texts, path.join(home, 'strings', 'en_GB.json'));
        }
    }
    unstale(pkg.name);
    if (fs.existsSync(`${process.env.FAKE_DEPLOY_LOG}.bounces`)) {
        fs.writeFileSync(`${process.env.FAKE_DEPLOY_LOG}.bounce-at`, String(Date.now() / 1000));
    }
    console.log(`${pkg.name} ${pkg.version} installed`);
}
