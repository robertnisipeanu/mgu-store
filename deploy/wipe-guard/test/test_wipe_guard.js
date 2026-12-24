'use strict';
/* wipe_guard.js against fake roots: the boot check (FIXTURES: the ELF
 * stand-ins test/run.sh builds), list and clean-mainapp. Node 8. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

// a copy, so the library stand-in the boot check looks for beside it stays out of the tree
const SCRIPT = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wguard-js-')), 'wipe_guard.js');
fs.writeFileSync(SCRIPT, fs.readFileSync(path.join(__dirname, '..', '..', 'unit', 'wipe_guard.js')));
const FIX = process.env.FIXTURES;
let failures = 0;

function mkdirp(d) {
    if (fs.existsSync(d)) return;
    mkdirp(path.dirname(d));
    fs.mkdirSync(d);
}
function write(file, text, mode) {
    mkdirp(path.dirname(file));
    fs.writeFileSync(file, text);
    if (mode) fs.chmodSync(file, mode);
}
function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'wguard-')); }
function run(root, args, env) {
    const r = childProcess.spawnSync(process.execPath, [SCRIPT].concat(args),
        { encoding: 'utf8', env: Object.assign({ MGU_WIPE_GUARD_ROOT: root, MGU_WIPE_GUARD_UNIT_ENV: '' }, env || {}) });
    return { code: r.status, out: r.stdout, err: r.stderr };
}
function test(name, fn) {
    try { fn(); console.log('ok   ' + name); } catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + (e.stack || e)); }
}

const UIDRUN_CONF = JSON.stringify({ users: [
    { id: 12001, uids: [12001, 12201], uidrange: { minimum: 12203, maximum: 12700 }, gids: [903, 904, 905, 12001],
        gidrange: { minimum: 12201, maximum: 12700 }, commands: ['/bin/rm'] },
    { id: 12001, uids: [12001, 12201], uidrange: { minimum: 12203, maximum: 12700 }, gids: [903, 904, 905, 12001],
        gidrange: { minimum: 12201, maximum: 12700 }, commands: ['/usr/bin/node'], environment: ['HOME'] }
] });

/* A root the boot check passes on, with ctl as libOapControllerLib.so. */
function bootRoot(opts) {
    const o = Object.assign({ ctl: 'ctl-ok.so', exe: 'exe', conf: UIDRUN_CONF }, opts);
    const root = tmpRoot();
    write(root + '/usr/bin/oapcontroller', fs.readFileSync(path.join(FIX, o.exe)), 0o755);
    write(root + '/usr/lib/libOapControllerLib.so', fs.readFileSync(path.join(FIX, o.ctl)));
    write(root + '/usr/lib/libQt5Core.so.5', fs.readFileSync(path.join(FIX, 'qt.so')));
    write(root + '/usr/bin/uidrun', 'stand-in', 0o4755);
    write(root + '/usr/bin/node', 'stand-in', 0o755);
    write(root + '/etc/uidrun.conf', o.conf);
    write(root + '/etc/passwd', 'root:x:0:0::/root:/bin/sh\ntm_12001:x:12001:12001::/:/bin/false\n');
    mkdirp(root + '/var/opt/mgu-deploy');
    mkdirp(root + '/run');
    return root;
}
const ENV = '/run/mgu-deploy/wipe-guard.env';
const RESULT = '/run/mgu-deploy/wipe-guard.json';

if (FIX) {
    test('boot: writes the env file when everything fits', () => {
        const root = bootRoot();
        // the library sits beside the script: a stand-in for the check
        const lib = path.join(path.dirname(SCRIPT), 'libmgu-wipe-guard.so');
        fs.writeFileSync(lib, 'stand-in');
        const r = run(root, ['boot'], { MGU_WIPE_GUARD_UNIT_ENV: 'INSTANCE_TYPE=HU LD_PRELOAD=/usr/lib/liboap-logs.so HOME=/x\n' });
        assert.strictEqual(r.code, 0, r.err);
        assert(/active from oapcontroller's start/.test(r.out), r.out);
        const env = fs.readFileSync(root + ENV, 'utf8');
        assert.strictEqual(env, 'LD_PRELOAD=/usr/lib/liboap-logs.so:' + lib +
            '\nMGU_WIPE_GUARD_STATE=' + root + '/var/opt/mgu-deploy/wipe-guard\n');
        const st = fs.statSync(root + '/var/opt/mgu-deploy/wipe-guard');
        assert.strictEqual(st.uid, 12001);
        assert.strictEqual(st.mode & 0o777, 0o700);
        const res = JSON.parse(fs.readFileSync(root + RESULT, 'utf8'));
        assert(res.active === true && res.reason === null && typeof res.at === 'string', JSON.stringify(res));
        // a later check that fails takes the file away
        write(root + '/var/opt/mgu-deploy/safe-mode', '{}');
        const r2 = run(root, ['boot']);
        assert(/not active: safe mode is on/.test(r2.out), r2.out);
        assert(!fs.existsSync(root + ENV));
        const res2 = JSON.parse(fs.readFileSync(root + RESULT, 'utf8'));
        assert(res2.active === false && res2.reason === 'safe mode is on', JSON.stringify(res2));
    });

    test('boot: keeps oapcontroller\'s own LD_PRELOAD wherever its unit sets it', () => {
        const lib = path.join(path.dirname(SCRIPT), 'libmgu-wipe-guard.so');
        fs.writeFileSync(lib, 'stand-in');
        [
            ['LD_PRELOAD=/usr/lib/a.so INSTANCE_TYPE=HU HOME=/var/opt/public/oap/\n', '/usr/lib/a.so:'],
            ['INSTANCE_TYPE=HU LD_PRELOAD=/usr/lib/a.so HOME=/x\n', '/usr/lib/a.so:'],
            ['Environment=LD_PRELOAD=/usr/lib/a.so INSTANCE_TYPE=HU\n', '/usr/lib/a.so:'],
            ['Environment=INSTANCE_TYPE=HU HOME=/var/opt/public/oap/\n', ''],
            ['INSTANCE_TYPE=HU LD_PRELOAD= HOME=/x\n', ''],
            ['', '']
        ].forEach((c) => {
            const root = bootRoot();
            const r = run(root, ['boot'], { MGU_WIPE_GUARD_UNIT_ENV: c[0] });
            assert.strictEqual(r.code, 0, r.err);
            const env = fs.readFileSync(root + ENV, 'utf8');
            assert.strictEqual(env.split('\n')[0], 'LD_PRELOAD=' + c[1] + lib, JSON.stringify(c[0]) + ' -> ' + env);
        });
    });

    [
        ['a hooked function missing', { ctl: 'ctl-missing.so' }, /libOapControllerLib\.so has no _ZN23CommandDeleteAclAppData7executeEv/],
        ['the library binds its own symbols first', { ctl: 'ctl-symbolic.so' }, /binds its own symbols first/],
        ['oapcontroller defines a hooked function', { exe: 'exe-hook' }, /oapcontroller defines _ZN23CommandDeleteAclAppData7executeEv/],
        ['uidrun.conf does not let oapcontroller run node as MainApp-21',
            { conf: JSON.stringify({ users: [JSON.parse(UIDRUN_CONF).users[0]] }) }, /uidrun\.conf does not let/],
        ['uidrun.conf unreadable', { conf: '{' }, /uidrun\.conf does not let/]
    ].forEach((c) => {
        test('boot: no env file when ' + c[0], () => {
            const root = bootRoot(c[1]);
            const r = run(root, ['boot']);
            assert.strictEqual(r.code, 0, r.err);
            assert(c[2].test(r.out), r.out);
            assert(!fs.existsSync(root + ENV));
            const res = JSON.parse(fs.readFileSync(root + RESULT, 'utf8'));
            assert(res.active === false && c[2].test(res.reason), JSON.stringify(res));
        });
    });

    test('boot: a function called only directly does not count', () => {
        const wg = require(SCRIPT);
        const ctl = wg.readElf(path.join(FIX, 'ctl-ok.so'));
        assert(ctl.referenced.has('_ZN23CommandDeleteAclAppData7executeEv'));
        assert(ctl.referenced.has('_ZN30CommandDeletePublicMainAppData7startRmEv'));
        assert(!ctl.referenced.has('_ZN4QMapI7QStringS0_E6removeERKS0_'));
        assert(!ctl.symbolic);
        assert(wg.readElf(path.join(FIX, 'ctl-symbolic.so')).symbolic);
    });
}

/* MainApp-21's home with apps: [id, uid, ours, entry text] */
function oapRoot(apps) {
    const root = tmpRoot();
    const oap = root + '/var/opt/public/oap', m = oap + '/oap_12201';
    write(m + '/data/version.json', '{"v":1}');
    write(m + '/data/custom_apps.json', '{}');
    write(m + '/data/local-only-apps.json', '[]');
    write(m + '/data/mgu-deploy-listed.json', '{}');
    write(m + '/data/diagOapInstallationStatus.json', '{}');
    write(m + '/data/metadata/x.json', '{}');
    write(m + '/keychain/k', 'k');
    write(m + '/security/joynrKeyChain.json', '{}');
    write(m + '/security/uids.txt', apps.map((a) => a[1] + '=' + a[0]).join('\n'));
    apps.forEach((a) => {
        write(m + '/data/apps/' + a[0] + '.json', a[3] !== undefined ? a[3] : JSON.stringify({ userId: a[1] }));
        const pkg = { name: a[0] };
        if (a[2]) pkg.mguLocalOnly = true;
        write(oap + '/oap_' + a[1] + '/source/package.json', JSON.stringify(pkg));
    });
    return { root: root, mgr: m };
}

test('list: our apps whose entries parse, then end', () => {
    const o = oapRoot([['robertn_store', 12205, true], ['oap-cdc-2018', 12204, false],
        ['robertn_logger', 12206, true, '{"userId":12206'], ['robertn_other', 12207, true]]);
    const r = run(o.root, ['list']);
    assert.strictEqual(r.code, 0, r.err);
    assert.strictEqual(r.out, '12207 robertn_other\n12205 robertn_store\nend\n');
});

test('list: nothing but end without a registry', () => {
    assert.strictEqual(run(tmpRoot(), ['list']).out, 'end\n');
});

test('clean-mainapp: keeps what our apps need, in place', () => {
    const o = oapRoot([['robertn_store', 12205, true], ['oap-cdc-2018', 12204, false],
        ['robertn_logger', 12206, true, 'not json'], ['trigger_service', 12454, false]]);
    const uids = o.mgr + '/security/uids.txt', ino = fs.statSync(uids).ino;
    const r = run(o.root, ['clean-mainapp', o.mgr]);
    assert.strictEqual(r.code, 0, r.err);
    const left = [];
    (function walk(d, rel) {
        fs.readdirSync(d).sort().forEach((n) => {
            const p = path.join(d, n);
            if (fs.statSync(p).isDirectory()) walk(p, rel + n + '/'); else left.push(rel + n);
        });
    })(o.mgr, '');
    assert.deepStrictEqual(left, ['data/apps/robertn_store.json', 'data/custom_apps.json', 'data/local-only-apps.json',
        'data/mgu-deploy-listed.json', 'data/version.json', 'security/uids.txt']);
    assert.strictEqual(fs.readFileSync(uids, 'utf8'), '12205=robertn_store');
    assert.strictEqual(fs.statSync(uids).ino, ino);
});

test('clean-mainapp: rm -rf without an app of ours, or for another path', () => {
    const o = oapRoot([['oap-cdc-2018', 12204, false]]);
    assert.strictEqual(run(o.root, ['clean-mainapp', o.mgr + '/']).code, 0);
    assert(!fs.existsSync(o.mgr));
    const p = oapRoot([['robertn_store', 12205, true]]);
    const other = p.root + '/var/opt/public/oap/oap_12205';
    run(p.root, ['clean-mainapp', other]);
    assert(!fs.existsSync(other));
    assert(fs.existsSync(p.mgr + '/data/apps/robertn_store.json'));
});

test('usage', () => {
    assert.strictEqual(run(tmpRoot(), []).code, 2);
    assert.strictEqual(run(tmpRoot(), ['clean-mainapp']).code, 2);
});

if (!FIX) console.log('(boot check tests skipped: run test/run.sh)');
if (failures) {
    console.log(failures + ' failed');
    process.exit(1);
}
console.log('all passed');
