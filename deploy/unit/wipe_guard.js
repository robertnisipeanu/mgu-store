'use strict';
/* wipe_guard.js: the deploy tool's crash wipe guard on iDrive 8: its boot check and helper
 * (deploy/README.md, "Crash wipe guard").
 *
 *   node wipe_guard.js boot                  as root before oapcontroller (mgu-deploy-wipe-guard.service):
 *                                            checks that the library fits this head unit; writes the
 *                                            env file oapcontroller's drop-in reads only when it does,
 *                                            and the result for status in either case
 *   node wipe_guard.js list                  as MainApp-21's uid: our apps, "<uid> <id>" lines, then "end"
 *   node wipe_guard.js clean-mainapp <path>  as MainApp-21's uid, in place of `rm -rf <path>`:
 *                                            removes MainApp-21's home but what our apps need
 *
 * MGU_WIPE_GUARD_ROOT prefixes every absolute path (tests).
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const ROOT = process.env.MGU_WIPE_GUARD_ROOT || '';
const OAP = ROOT + '/var/opt/public/oap';
const MAINAPP_UID = 12201;
const MGR = path.join(OAP, 'oap_' + MAINAPP_UID);
const APP_ID = /^[A-Za-z0-9_.@-]{1,120}$/;
const LIB = 'libmgu-wipe-guard.so';
const STATE = ROOT + '/var/opt/mgu-deploy/wipe-guard';
const RUN_DIR = ROOT + '/run/mgu-deploy';
const ENV_FILE = RUN_DIR + '/wipe-guard.env';
/* the boot check's result at this start: { active, reason, at } (status reads it) */
const RESULT_FILE = RUN_DIR + '/wipe-guard.json';
const SAFE_MODE = ROOT + '/var/opt/mgu-deploy/safe-mode';

/* The functions the library interposes: each must be defined by
 * libOapControllerLib.so, reached only through a relocation (PLT, GOT or a
 * vtable), and not defined by oapcontroller itself. */
const HOOKED = [
    '_ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb',
    '_ZN19CommandFactoryReset19emitSetDeletionFlagEb',
    '_ZN20CommandDeleteAllData19emitSetDeletionFlagEb',
    '_ZN23CommandDeleteAclAppData7executeEv',
    '_ZN29CommandDeletePersonalAppsData15removeNextEntryEv',
    '_ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv',
    '_ZN30CommandDeletePublicMainAppData7startRmEv',
    '_ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE'
];
/* Qt's template code the library calls, instantiated in libOapControllerLib.so */
const CALLED = [
    '_ZN4QMapI7QStringS0_E6removeERKS0_',
    '_ZN5QListI7QStringE13detach_helperEi',
    '_ZN5QListI7QStringE6appendERKS0_',
    '_ZN5QListI7QStringED1Ev'
];
const QT_CALLED = [
    '_ZN9QListData5eraseEPPv',
    '_ZN7QString16fromAscii_helperEPKci',
    '_ZN10QArrayData10deallocateEPS_mm',
    '_ZN9QListData11shared_nullE'
];

function readJson(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function entries(dir) {
    try { return fs.readdirSync(dir).sort(); } catch (e) { return []; }
}

/* Our apps: registry entries that parse, whose installed package carries
 * the "mguLocalOnly" mark the Store's installer puts in every app it installs. */
function ourApps() {
    const out = [];
    entries(path.join(MGR, 'data', 'apps')).forEach((f) => {
        const id = f.replace(/\.json$/, '');
        if (id === f || !APP_ID.test(id)) return;
        const entry = readJson(path.join(MGR, 'data', 'apps', f));
        const uid = entry && entry.userId;
        if (!Number.isInteger(uid) || uid < 12203 || uid > 12700) return;
        const pkg = readJson(path.join(OAP, 'oap_' + uid, 'source', 'package.json'));
        if (pkg && pkg.mguLocalOnly === true) out.push({ uid: uid, id: id });
    });
    return out;
}

const failed = [];
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) {
        entries(p).forEach((n) => rmrf(path.join(p, n)));
        try { fs.rmdirSync(p); } catch (e) { failed.push(p + ': ' + e.code); }
    } else {
        try { fs.unlinkSync(p); } catch (e) { failed.push(p + ': ' + e.code); }
    }
}

/* What `rm -rf <MainApp-21's home>` would remove, but data/version.json
 * (without it MainApp-21 takes its next start for one after a firmware
 * update and disables every app), our apps' registry entries, the Store's
 * files in data (custom_apps.json, local-only-apps.json, mgu-*) and our
 * apps' lines of security/uids.txt, rewritten in place to keep its ACL. */
function cleanMainApp(target) {
    const apps = ourApps();
    if (path.resolve(target) !== MGR || !apps.length) {
        rmrf(target);
        return;
    }
    const keepEntries = apps.map((a) => a.id + '.json');
    entries(target).forEach((n) => {
        const p = path.join(target, n);
        if (n === 'data') {
            entries(p).forEach((d) => {
                const q = path.join(p, d);
                if (d === 'apps') {
                    entries(q).forEach((e) => { if (keepEntries.indexOf(e) < 0) rmrf(path.join(q, e)); });
                } else if (['version.json', 'custom_apps.json', 'local-only-apps.json'].indexOf(d) < 0 && !/^mgu-/.test(d)) {
                    rmrf(q);
                }
            });
        } else if (n === 'security') {
            entries(p).forEach((s) => { if (s !== 'uids.txt') rmrf(path.join(p, s)); });
            keepUids(path.join(p, 'uids.txt'), apps);
        } else {
            rmrf(p);
        }
    });
    console.log('kept ' + apps.map((a) => a.id + ' (' + a.uid + ')').join(', ') + ' in ' + target);
}

/* uids.txt ("<uid>=<id>" lines) with only our apps' lines, written over the
 * same file. */
function keepUids(file, apps) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }
    const kept = text.split('\n').filter((l) => {
        const m = /^\s*(\d+)\s*=\s*(\S+)\s*$/.exec(l);
        return m && apps.some((a) => String(a.uid) === m[1] && a.id === m[2]);
    }).join('\n');
    if (kept === text) return;
    try { fs.writeFileSync(file, kept); } catch (e) { failed.push(file + ': ' + e.code); }
}

/* ---- boot check ---- */

function u64(b, o) { return b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 0x100000000; }

/* An x86-64 ELF's dynamic symbols: defined ones, those a relocation
 * (R_X86_64_64, GLOB_DAT, JUMP_SLOT) refers to, and whether it binds its own
 * symbols first (DT_SYMBOLIC, DF_SYMBOLIC). Throws on anything else. */
function readElf(file) {
    const b = fs.readFileSync(file);
    if (b.length < 64 || b.readUInt32BE(0) !== 0x7f454c46 || b[4] !== 2 || b[5] !== 1 || b.readUInt16LE(18) !== 62) {
        throw new Error(file + ' is not an x86-64 ELF');
    }
    const shoff = u64(b, 0x28), shentsize = b.readUInt16LE(0x3a), shnum = b.readUInt16LE(0x3c);
    const sh = [];
    for (let i = 0; i < shnum; i++) {
        const o = shoff + i * shentsize;
        if (o + 64 > b.length) throw new Error(file + ': section headers cut short');
        sh.push({ type: b.readUInt32LE(o + 4), offset: u64(b, o + 0x18), size: u64(b, o + 0x20),
            link: b.readUInt32LE(o + 0x28), entsize: u64(b, o + 0x38) });
    }
    const dynsymIndex = sh.findIndex((s) => s.type === 11);
    if (dynsymIndex < 0) throw new Error(file + ': no dynamic symbols');
    const dynsym = sh[dynsymIndex], strtab = sh[dynsym.link];
    const names = [], defined = new Set(), referenced = new Set();
    for (let o = dynsym.offset; o + 24 <= dynsym.offset + dynsym.size; o += 24) {
        const start = strtab.offset + b.readUInt32LE(o);
        const name = b.toString('latin1', start, b.indexOf(0, start));
        names.push(name);
        if (b.readUInt16LE(o + 6) !== 0) defined.add(name);
    }
    let symbolic = false;
    sh.forEach((s) => {
        if (s.type === 4 && s.link === dynsymIndex) {
            for (let o = s.offset; o + 24 <= s.offset + s.size; o += 24) {
                const type = b.readUInt32LE(o + 8), sym = b.readUInt32LE(o + 12);
                if ((type === 1 || type === 6 || type === 7) && sym) referenced.add(names[sym]);
            }
        } else if (s.type === 6) {
            for (let o = s.offset; o + 16 <= s.offset + s.size; o += 16) {
                const tag = u64(b, o), val = u64(b, o + 8);
                if (tag === 16 || (tag === 30 && (val & 2))) symbolic = true;
            }
        }
    });
    return { defined: defined, referenced: referenced, symbolic: symbolic };
}

/* Why the library does not fit this head unit: [] when it does. */
function bootProblems(lib) {
    const problems = [];
    if (fs.existsSync(SAFE_MODE)) problems.push('safe mode is on');
    if (!fs.existsSync(lib)) problems.push(lib + ' is missing');
    try {
        const exe = readElf(ROOT + '/usr/bin/oapcontroller');
        HOOKED.forEach((s) => { if (exe.defined.has(s)) problems.push('oapcontroller defines ' + s); });
    } catch (e) { problems.push(e.message); }
    try {
        const ctl = readElf(ROOT + '/usr/lib/libOapControllerLib.so');
        if (ctl.symbolic) problems.push('libOapControllerLib.so binds its own symbols first');
        HOOKED.forEach((s) => {
            if (!ctl.defined.has(s)) problems.push('libOapControllerLib.so has no ' + s);
            else if (!ctl.referenced.has(s)) problems.push('libOapControllerLib.so calls ' + s + ' directly');
        });
        CALLED.forEach((s) => { if (!ctl.defined.has(s)) problems.push('libOapControllerLib.so has no ' + s); });
    } catch (e) { problems.push(e.message); }
    try {
        const qt = readElf(ROOT + '/usr/lib/libQt5Core.so.5');
        QT_CALLED.forEach((s) => { if (!qt.defined.has(s)) problems.push('libQt5Core.so.5 has no ' + s); });
    } catch (e) { problems.push(e.message); }
    try {
        const st = fs.statSync(ROOT + '/usr/bin/uidrun');
        if (!(st.mode & 0o4000) || st.uid !== 0) problems.push('uidrun is not setuid root');
    } catch (e) { problems.push('no uidrun'); }
    if (!fs.existsSync(ROOT + '/usr/bin/node')) problems.push('no /usr/bin/node');
    const conf = readJson(ROOT + '/etc/uidrun.conf');
    const inRange = (list, range, n) => (list || []).indexOf(n) >= 0 ||
        !!(range && range.minimum <= n && n <= range.maximum);
    const nodeAsMainApp = conf && Array.isArray(conf.users) && conf.users.some((u) => u && u.id === 12001 &&
        (u.commands || []).indexOf('/usr/bin/node') >= 0 && inRange(u.uids, u.uidrange, MAINAPP_UID) &&
        [12201, 12202, 903, 905].every((g) => inRange(u.gids, u.gidrange, g)));
    if (!nodeAsMainApp) problems.push('uidrun.conf does not let oapcontroller run node as MainApp-21');
    return problems;
}

/* oapcontroller's own LD_PRELOAD (its unit's Environment=), which the env
 * file would otherwise replace, or null: from `systemctl show -p Environment
 * --value`, space-separated assignments (with or without the property's
 * name in front). */
function unitPreload() {
    let out = process.env.MGU_WIPE_GUARD_UNIT_ENV;
    if (out === undefined) {
        out = childProcess.spawnSync('systemctl', ['show', '-p', 'Environment', '--value', 'oapcontroller.service'], { encoding: 'utf8' }).stdout || '';
    }
    const set = out.trim().replace(/^Environment=/, '').split(/\s+/).filter((a) => a.indexOf('LD_PRELOAD=') === 0).pop();
    return set && set.length > 'LD_PRELOAD='.length ? set.slice('LD_PRELOAD='.length) : null;
}

function oapcontrollerUid() {
    try {
        const line = fs.readFileSync(ROOT + '/etc/passwd', 'utf8').split('\n').filter((l) => l.split(':')[0] === 'tm_12001')[0];
        if (line) return { uid: Number(line.split(':')[2]), gid: Number(line.split(':')[3]) };
    } catch (e) { /* the stock ids */ }
    return { uid: 12001, gid: 12001 };
}

function boot() {
    /* the library by the path this script was started by (current/): the helper the library runs
     * from beside it is then always the current version's */
    const lib = path.join(path.dirname(path.resolve(process.argv[1])), LIB);
    try { fs.unlinkSync(ENV_FILE); } catch (e) { /* none */ }
    const problems = bootProblems(lib);
    const result = (active, reason) => {
        try { fs.mkdirSync(RUN_DIR, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        fs.writeFileSync(RESULT_FILE + '.tmp', JSON.stringify({ active: active, reason: reason, at: new Date().toISOString() }) + '\n');
        fs.renameSync(RESULT_FILE + '.tmp', RESULT_FILE);
    };
    if (problems.length) {
        result(false, problems.join('; '));
        console.log('not active: ' + problems.join('; '));
        return;
    }
    const owner = oapcontrollerUid();
    try { fs.mkdirSync(STATE, 0o700); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    fs.chownSync(STATE, owner.uid, owner.gid);
    fs.chmodSync(STATE, 0o700);
    const pre = unitPreload();
    try { fs.mkdirSync(RUN_DIR, 0o755); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    fs.writeFileSync(ENV_FILE + '.tmp', 'LD_PRELOAD=' + (pre ? pre + ':' : '') + lib + '\nMGU_WIPE_GUARD_STATE=' + STATE + '\n');
    fs.renameSync(ENV_FILE + '.tmp', ENV_FILE);
    result(true, null);
    console.log('active from oapcontroller\'s start: ' + lib);
}

function main(argv) {
    if (argv[0] === 'boot') {
        boot();
    } else if (argv[0] === 'list') {
        ourApps().forEach((a) => console.log(a.uid + ' ' + a.id));
        console.log('end');
    } else if (argv[0] === 'clean-mainapp' && argv[1]) {
        cleanMainApp(argv[1]);
        if (failed.length) {
            console.error('could not remove: ' + failed.join(', '));
            process.exitCode = 1;
        }
    } else {
        console.error('usage: wipe_guard.js boot | list | clean-mainapp <path>');
        process.exitCode = 2;
    }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { readElf: readElf, bootProblems: bootProblems, ourApps: ourApps, cleanMainApp: cleanMainApp };
