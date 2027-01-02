'use strict';
/*
 * Tests for patch_mainapp.js. Run on the head unit's Node with
 * `sh test/run.sh`, or on any Node with `node test/test_patch_mainapp.js`.
 *
 * The firmware cases run when a decoded oap-mainapp is available
 * (FIRMWARE_MAINAPP_DIR names iDrive 7's folder, FIRMWARE_MAINAPP21_DIR
 * iDrive 8's MainApp-21, 9.3.4 or 9.2.15, FIRMWARE_MAINAPP_8_1_1_DIR
 * iDrive 7's MainApp 8.1.1, FIRMWARE_MAINAPP_8_2_10_DIR its 8.2.10,
 * FIRMWARE_MAINAPP_8_2_0_DIR its 8.2.0, FIRMWARE_MAINAPP_6_5_5_DIR its 6.5.5,
 * FIRMWARE_MAINAPP_6_4_8_DIR its 6.4.8); each is skipped otherwise.
 */
const assert = require('assert');
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const zlib = require('zlib');
const packer = require('../../../tools/oap_pack');

const TOOL = path.join(__dirname, '..', 'patch_mainapp.js');
const patcher = require(TOOL);

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

function tmpdir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'app-privacy-'));
}

function rmrf(dir) {
    fs.readdirSync(dir).forEach((name) => {
        const p = path.join(dir, name);
        if (fs.lstatSync(p).isDirectory()) {
            rmrf(p);
        } else {
            fs.unlinkSync(p);
        }
    });
    fs.rmdirSync(dir);
}

function syntheticBundle(patches) {
    const parts = [];
    patches.forEach((p, index) => {
        for (let copy = 0; copy < p[2]; copy += 1) {
            parts.push('filler' + index + '(' + copy + ');\n' + p[0]);
        }
    });
    return parts.join('\n');
}

function runTool(args) {
    const r = childProcess.spawnSync(process.execPath, [TOOL].concat(args), { encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function lastJson(stdout) {
    const lines = stdout.split('\n').filter((l) => l.trim());
    return JSON.parse(lines[lines.length - 1]);
}

function withBundles(fn) {
    withReleaseBundles(null, patcher.PATCH_SETS, fn);
}

test('--version names the component version', () => {
    const r = runTool(['--version']);
    assert.strictEqual(r.code, 0);
    const component = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8'));
    assert.strictEqual(r.stdout.trim(), 'app-privacy ' + component.version);
    assert.strictEqual(patcher.VERSION, component.version);
});

test('component.json: versionFiles names the one VERSION line; restart is empty', () => {
    const component = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8'));
    assert.deepStrictEqual(component.versionFiles, ['patch_mainapp.js']);
    const source = fs.readFileSync(path.join(__dirname, '..', 'patch_mainapp.js'), 'utf8');
    assert.strictEqual(source.split("VERSION = '" + component.version + "'").length, 2);
    assert.deepStrictEqual(component.restart, []);
});

test('check, apply, apply again, revert round trip', () => withBundles((b) => {
    const original = { main: b.read('main'), appmanagement: b.read('appmanagement') };
    let r = runTool(b.args('check').concat('--json'));
    assert.strictEqual(r.code, 1, r.stdout);
    assert.strictEqual(lastJson(r.stdout).state, 'unpatched');

    r = runTool(b.args('apply').concat('--json'));
    assert.strictEqual(r.code, 0, r.stdout);
    let result = lastJson(r.stdout);
    assert.strictEqual(result.state, 'patched');
    assert.strictEqual(result.changed, true);
    Object.keys(b.paths).forEach((kind) => {
        assert.strictEqual(patcher.classify(b.read(kind), patcher.PATCH_SETS[kind]), 'patched');
    });

    r = runTool(b.args('apply').concat('--json'));
    assert.strictEqual(r.code, 0, r.stdout);
    result = lastJson(r.stdout);
    assert.strictEqual(result.changed, false);
    assert.strictEqual(result.state, 'patched');

    r = runTool(b.args('check'));
    assert.strictEqual(r.code, 0, r.stdout);

    r = runTool(b.args('revert').concat('--json'));
    assert.strictEqual(r.code, 0, r.stdout);
    assert.strictEqual(lastJson(r.stdout).changed, true);
    assert.strictEqual(b.read('main'), original.main);
    assert.strictEqual(b.read('appmanagement'), original.appmanagement);

    r = runTool(b.args('revert').concat('--json'));
    assert.strictEqual(r.code, 0, r.stdout);
    assert.strictEqual(lastJson(r.stdout).changed, false);
    assert.deepStrictEqual(fs.readdirSync(b.dir).sort(), ['appmanagement.js', 'main.js']);
}));

test('a missing required anchor refuses without writing', () => withBundles((b) => {
    const broken = b.read('main').replace(
        'appCorruptInfo.recoveryAttemptsSinceCorruption++,app.updateStartableCouncil(', 'app.updateStartableCouncil(');
    fs.writeFileSync(b.paths.main, broken);
    const r = runTool(b.args('apply').concat('--json'));
    assert.strictEqual(r.code, 2, r.stdout);
    assert.strictEqual(lastJson(r.stdout).state, 'mismatch');
    assert.strictEqual(b.read('main'), broken);
    assert.strictEqual(runTool(b.args('check')).code, 2);
}));

test('a problem in the second file writes neither file', () => withBundles((b) => {
    const mainBefore = b.read('main');
    const broken = b.read('appmanagement').replace('class AppManager{', 'class RenamedManager{');
    fs.writeFileSync(b.paths.appmanagement, broken);
    const r = runTool(b.args('apply'));
    assert.strictEqual(r.code, 2, r.stdout);
    assert.strictEqual(b.read('main'), mainBefore);
    assert.strictEqual(b.read('appmanagement'), broken);
}));

test('an unreadable file is a mismatch', () => withBundles((b) => {
    fs.unlinkSync(b.paths.appmanagement);
    const r = runTool(b.args('apply').concat('--json'));
    assert.strictEqual(r.code, 2, r.stdout);
    assert.strictEqual(lastJson(r.stdout).state, 'mismatch');
}));

test('a half-applied pair is completed by apply', () => withBundles((b) => {
    const patched = patcher.applyPatches(b.read('main'), patcher.PATCH_SETS.main);
    fs.writeFileSync(b.paths.main, patched);
    let r = runTool(b.args('check').concat('--json'));
    assert.strictEqual(r.code, 1);
    r = runTool(b.args('apply').concat('--json'));
    assert.strictEqual(r.code, 0, r.stdout);
    assert.strictEqual(b.read('main'), patched);
    assert.strictEqual(patcher.classify(b.read('appmanagement'), patcher.PATCH_SETS.appmanagement), 'patched');
}));

test('revert keeps edits made by other patches', () => withBundles((b) => {
    const foreign = (text) => text.replace('filler0(0);', 'filler0(0);otherPatch();') + '\n/*other*/';
    fs.writeFileSync(b.paths.main, foreign(b.read('main')));
    const before = b.read('main');
    assert.strictEqual(runTool(b.args('apply')).code, 0);
    // Another tool edits the patched file afterwards, away from our sites.
    fs.writeFileSync(b.paths.main, b.read('main') + '\n/*later*/');
    assert.strictEqual(runTool(b.args('revert')).code, 0);
    assert.strictEqual(b.read('main'), before + '\n/*later*/');
}));

test('revert refuses an altered patch site', () => withBundles((b) => {
    assert.strictEqual(runTool(b.args('apply')).code, 0);
    const altered = b.read('main').replace(
        '.filter(app=>!global.__mguLocalOnly(app.getAppId()));', '.filter(app=>!global.__mguLocalOnly(app.id));');
    fs.writeFileSync(b.paths.main, altered);
    const r = runTool(b.args('revert'));
    assert.strictEqual(r.code, 2, r.stdout);
    assert.strictEqual(b.read('main'), altered);
}));

test('apply keeps the file mode', () => withBundles((b) => {
    fs.chmodSync(b.paths.main, 0o755);
    assert.strictEqual(runTool(b.args('apply')).code, 0);
    assert.strictEqual(fs.statSync(b.paths.main).mode & 0o777, 0o755);
}));

test('boot exits 0 on a mismatch and leaves the files', () => withBundles((b) => {
    fs.writeFileSync(b.paths.main, 'not a bundle');
    const r = runTool(b.args('boot'));
    assert.strictEqual(r.code, 0, r.stdout);
    assert.ok(/app-privacy: mismatch/.test(r.stdout), r.stdout);
    assert.strictEqual(b.read('main'), 'not a bundle');
}));

// sha256 of JSON.stringify(PATCH_SETS) and of the earlier entries of
// EARLIER_PATCH_SETS (1.7.6 through 1.1.0).
const PATCH_SETS_SHA256 = 'bf95c0c5f8571045a1c7ffa12f7b03ced1d20b78e0fc8dd7baa39cf72a8676cd';
const EARLIER_SETS_SHA256 = {
    '1.7.6': 'bcb09960503856f066eebc7e1dc651ef38a3e6bfa64e3d1505da8edfb3f4eca9',
    '1.7.5': '6598d28199d4003fed2494ff6381c777206a85a1f3d7cdcd865196e2f8912ce0',
    '1.4.0': 'a83ed0b557ee2ab52871388768f6e06bad255fbcb08c947e378db2872a310eed',
    '1.2.2': 'd494bf13326a07a6275f762b25d0639efb6eb12258718289000bb05ecbca5d8c',
    '1.1.0': '65fdf5a71cb95d465b37811cb2f326495686d4edcbd33566c07bad6c3ddc484e'
};
// What check names as the release whose edits a bundle carries, for each
// earlier release's edits: edits several releases shipped are named by
// the newest of them (1.4.0's main.js edits are 1.7.5's; 1.2.2's
// AppManagement.js edits are 1.4.0's).
const PATCHED_BY = {
    '1.7.6': { main: '1.7.6', appmanagement: '1.7.6' },
    '1.7.5': { main: '1.7.5', appmanagement: '1.7.5' },
    '1.4.0': { main: '1.7.5', appmanagement: '1.4.0' },
    '1.2.2': { main: '1.2.2', appmanagement: '1.4.0' },
    '1.1.0': { main: '1.1.0', appmanagement: '1.1.0' }
};
// sha256 of the reference firmware bundles as each release patches them:
// 1.7.5's (through 1.5.0), 1.4.0's (and 1.3.0's), 1.2.2's (and 1.2.0's,
// 1.2.1's) and 1.1.0's (and 1.0.0's).
const PATCHED_SHA256 = {
    '1.7.5': {
        main: '51d714ea0cd3e1127924fd1779b3cac82938715ee89c9e89e83351c80f347c8e',
        appmanagement: 'fbd85004e927f2ff28f33bef15540fb677026dda53e85cc4a07a98ab284bbc2a'
    },
    '1.4.0': {
        main: '51d714ea0cd3e1127924fd1779b3cac82938715ee89c9e89e83351c80f347c8e',
        appmanagement: '4582ab2a6a674a9fb6e1d544dd10674f9785d0906d4478b1dae625734d609997'
    },
    '1.2.2': {
        main: '67419d74a77fa17ec4d13bef88c9deb3fb70c7bd8ba893ba62ad5129b12ff8ad',
        appmanagement: '4582ab2a6a674a9fb6e1d544dd10674f9785d0906d4478b1dae625734d609997'
    },
    '1.1.0': {
        main: 'd10c2fe2c0f67e73bb099e7363bc9155a825791f586df43e97db700a56077fda',
        appmanagement: '4475f13d50922965796cb43ce52b33c57378c890a01136fdce75f8ffb27e2c18'
    }
};

function sha256(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

// Apply the pinned edits one at a time, independently of the patcher's batch replacement.
function assertPatchedFile(file, stock, patches) {
    const expected = patches.reduce((text, [from, to]) => text.split(from).join(to), stock);
    assert.strictEqual(sha256(fs.readFileSync(file)), sha256(expected), file + ': unexpected patched bytes');
}

function setsSha(sets) {
    return crypto.createHash('sha256')
        .update(JSON.stringify({ main: sets.main, appmanagement: sets.appmanagement })).digest('hex');
}

test('the patch set is recorded', () => {
    const sha = setsSha(patcher.PATCH_SETS);
    assert.strictEqual(sha, PATCH_SETS_SHA256,
        'PATCH_SETS differs from the released one: when the text an edit writes or HELPER_JS changes, add the ' +
        'released sets to EARLIER_PATCH_SETS under the last version that shipped them; ' +
        'then record ' + sha + ' here (the reference firmware case checks the edits\' output)');
});

// sha256 of JSON.stringify(PATCH_SETS_21), and of MainApp-21's reference
// bundles (I-step 036.010.004) as 1.7.5 patched them.
const PATCH_SETS_21_SHA256 = 'e6baec680faea63da2fa1764eb9bcab97cea18a8c150cdf282be2fb068197019';
const PATCH_SETS_21_1_7_6_SHA256 = '45207ee45a05be455f0430bb3b3d6af077f482c8ba34606a84c0bb9e233e11c8';
const PATCH_SETS_21_1_7_5_SHA256 = '44b92e5de169297798163bd2b9a31728027f78b3db793f08de810c9d911b0f5a';
const PATCHED_21_1_7_5_SHA256 = {
    main: '10c59be5b5e75bfa21f5d5fae806e6c85ffa4ed8b5b83f980a178f1cec64bba3',
    appmanagement: 'b8ad9c0d6acce898f783a0bfa7bf51c363754b4b4c92c3a7680c0feb59a1ceb8'
};

// sha256 of JSON.stringify(PATCH_SETS_8_1_1) for MainApp 8.1.1 and 6.5.5.
const PATCH_SETS_8_1_1_SHA256 = '2953e80026865072a51608622b3b1ec6449e3c7e855358a23431d8e41df877c2';
const PATCH_SETS_8_1_1_1_7_6_SHA256 = '868bbe7dc2eed0a9c49459cbd8ae8cd968def370dc031944bea6fe7c1b426f9d';
const PATCH_SETS_8_1_1_1_7_5_SHA256 = '7e7423729624348add147bd7ba7c17782cd8b0561dacd493e10dcac3ad67c18f';

// sha256 of JSON.stringify(PATCH_SETS_8_2_10).
const PATCH_SETS_8_2_10_SHA256 = '71cad78b558d96c3c3e73a8dc25e523cbfa80e21e6997c528fd99ca1271fb1e1';
const PATCH_SETS_8_2_10_1_7_6_SHA256 = '071ed8140ae992465ff55d466e236ed717267bd97380d00c28d8fcaf7bbbd470';
const PATCH_SETS_8_2_10_1_7_5_SHA256 = '2b4e63cebdc4dbb4c86f1f1330177f51f58de6bfab9f17931ea2c9ce4fd5ec22';

// sha256 of JSON.stringify(PATCH_SETS_6_4_8).
const PATCH_SETS_6_4_8_SHA256 = '84677210f41c107fae6286ec7b8ce09b03bf4c28366e3d13f6df876bb8b22828';
const PATCH_SETS_6_4_8_1_7_6_SHA256 = '402fc35632e2d652c4b1e62045a25ee8b590002ae5a0e017886bfb2869cd5d7d';
const PATCH_SETS_6_4_8_1_7_5_SHA256 = '7e62e1e555f44d89f4da24c1828ee23e7ea0477af130015aa5368d47f701964a';

// sha256 of JSON.stringify(PATCH_SETS_8_2_0).
const PATCH_SETS_8_2_0_SHA256 = 'a101a3b67b6265b81589b1f3adcc9d18f637dbdb9b1c9053e8baafbcaf4c3686';
const PATCH_SETS_8_2_0_1_7_6_SHA256 = 'fadf0e03cde4007c95ab2db87b2aea5c1aa2fc429f7b7475b8e8e8444d21a85b';
const PATCH_SETS_8_2_0_1_7_5_SHA256 = '060a699c20e2fdd7d95584aad7a547560bc30a2625e2ce22830a1a19e9fc0050';

// sha256 of JSON.stringify(PATCH_SETS_21_9_2_15).
const PATCH_SETS_21_9_2_15_SHA256 = '6c3c101b73ee3ec684d604f96fabf679daa550c4350ee83dc9f808cf49391a5c';
const PATCH_SETS_21_9_2_15_1_7_6_SHA256 = '13194629b6603f40c8210051e6883ea2e1626d1781734a02dfeab26fa996a95f';
const PATCH_SETS_21_9_2_15_1_7_5_SHA256 = '9ada4eaecdba9320ee00d699758d84960e59bee09a1b37aca29c0cb1d4cdc03f';
const PATCHED_21_9_2_15_1_7_5_SHA256 = {
    main: '223d7e196c9821651b2744b92b18643c46b7abb91683749712fd57ae031d230c',
    appmanagement: '75f24a41ce95219e44e0bf913343302c90d3e2bba011a7201df83c0f65139f04'
};

[
    ['ID8', '9.3.4', patcher.PATCH_SETS_21, PATCH_SETS_21_SHA256,
        PATCH_SETS_21_1_7_6_SHA256, PATCH_SETS_21_1_7_5_SHA256],
    ['ID7', '8.1.1', patcher.PATCH_SETS_8_1_1, PATCH_SETS_8_1_1_SHA256,
        PATCH_SETS_8_1_1_1_7_6_SHA256, PATCH_SETS_8_1_1_1_7_5_SHA256],
    ['ID7', '6.4.8', patcher.PATCH_SETS_6_4_8, PATCH_SETS_6_4_8_SHA256,
        PATCH_SETS_6_4_8_1_7_6_SHA256, PATCH_SETS_6_4_8_1_7_5_SHA256],
    ['ID7', '8.2.10', patcher.PATCH_SETS_8_2_10, PATCH_SETS_8_2_10_SHA256,
        PATCH_SETS_8_2_10_1_7_6_SHA256, PATCH_SETS_8_2_10_1_7_5_SHA256],
    ['ID7', '8.2.0', patcher.PATCH_SETS_8_2_0, PATCH_SETS_8_2_0_SHA256,
        PATCH_SETS_8_2_0_1_7_6_SHA256, PATCH_SETS_8_2_0_1_7_5_SHA256],
    ['ID8', '9.2.15', patcher.PATCH_SETS_21_9_2_15, PATCH_SETS_21_9_2_15_SHA256,
        PATCH_SETS_21_9_2_15_1_7_6_SHA256, PATCH_SETS_21_9_2_15_1_7_5_SHA256]
].forEach(([unit, version, sets, expected, v176, v175]) => {
    test('the MainApp ' + version + ' patch set is recorded', () => {
        const release = patcher.UNITS[unit].mainapps.find((m) => m.version === version);
        assert.strictEqual(release.sets.current, sets);
        const sha = setsSha(sets);
        assert.strictEqual(sha, expected, version + ': preserve the released edits before recording ' + sha);
        assert.strictEqual(setsSha(release.sets.earlier[0]), v176, version + ' 1.7.6');
        assert.strictEqual(setsSha(release.sets.earlier[1]), v175, version + ' 1.7.5');
    });
});

/* Synthetic bundles of one release's anchors as the given MainApp release. */
function withReleaseBundles(unit, sets, fn) {
    const dir = tmpdir();
    const paths = {};
    Object.keys(sets).forEach((kind) => {
        paths[kind] = path.join(dir, kind + '.js');
        fs.writeFileSync(paths[kind], syntheticBundle(sets[kind]));
    });
    const args = (command) => [command].concat(unit ? ['--json', '--unit', unit] : [],
        ['--main', paths.main, '--appmanagement', paths.appmanagement]);
    const read = (kind) => fs.readFileSync(paths[kind], 'utf8');
    try {
        fn({ dir, paths, args, read });
    } finally {
        rmrf(dir);
    }
}

test('bundles take the edits of the MainApp release they fit', () => {
    assert.deepStrictEqual(patcher.UNITS.ID7.mainapps.map((m) => m.version), ['8.3.2', '8.2.10', '8.2.0', '8.1.1', '6.5.5', '6.4.8']);
    assert.deepStrictEqual(patcher.UNITS.ID8.mainapps.map((m) => m.version), ['9.3.4', '9.2.15']);
    [['ID7', patcher.PATCH_SETS, '8.3.2'], ['ID7', patcher.PATCH_SETS_8_2_10, '8.2.10'],
        ['ID7', patcher.PATCH_SETS_8_2_0, '8.2.0'], ['ID7', patcher.PATCH_SETS_8_1_1, '8.1.1'], ['ID7', patcher.PATCH_SETS_6_4_8, '6.4.8'],
        ['ID8', patcher.PATCH_SETS_21, '9.3.4'],
        ['ID8', patcher.PATCH_SETS_21_9_2_15, '9.2.15']].forEach((release) => withReleaseBundles(release[0], release[1], (b) => {
        const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
        let r = runTool(b.args('check'));
        assert.strictEqual(r.code, 1, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, release[2]);
        assert.strictEqual(lastJson(r.stdout).unit, release[0]);
        r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, release[2]);
        const assertPatched = () => Object.keys(stock).forEach((kind) =>
            assertPatchedFile(b.paths[kind], stock[kind], release[1][kind]));
        assertPatched();
        if (release[2] === '9.3.4') {
            r = runTool(['apply', '--unit', 'ID7', '--main', b.paths.main, '--appmanagement', b.paths.appmanagement]);
            assert.strictEqual(r.code, 2, r.stdout);
            assertPatched();
        }
        r = runTool(b.args('check'));
        assert.strictEqual(r.code, 0, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, release[2]);
        assert.strictEqual(runTool(b.args('revert')).code, 0);
        Object.keys(stock).forEach((kind) => assert.strictEqual(b.read(kind), stock[kind]));
    }));
});

// 6.5.5 takes 8.1.1's edits: its stock fingerprint names it, patched or not.
test('bundles with 6.5.5\'s stock fingerprint are named 6.5.5, others with its edits 8.1.1', () =>
    withReleaseBundles('ID7', patcher.PATCH_SETS_8_1_1, (b) => {
        const entry = patcher.UNITS.ID7.mainapps.filter((m) => m.version === '6.5.5')[0];
        const known = entry.known;
        const proc = path.join(b.dir, 'proc');
        fs.mkdirSync(proc);
        const run = (command) => patcher.run(command, b.paths, () => {}, proc, null, 'ID7');
        try {
            assert.strictEqual(run('check').result.mainapp, '8.1.1');
            entry.known = { main: crypto.createHash('sha256').update(b.read('main')).digest('hex'),
                appmanagement: crypto.createHash('sha256').update(b.read('appmanagement')).digest('hex') };
            let r = run('check');
            assert.strictEqual(r.result.mainapp, '6.5.5');
            assert.ok(r.result.files.every((f) => f.reference));
            r = run('apply');
            assert.strictEqual(r.code, 0);
            assert.strictEqual(r.result.mainapp, '6.5.5');
            r = run('check');
            assert.strictEqual(r.result.state, 'patched');
            assert.strictEqual(r.result.mainapp, '6.5.5');
            assert.strictEqual(run('revert').result.mainapp, '6.5.5');
            assert.strictEqual(crypto.createHash('sha256').update(b.read('main')).digest('hex'), entry.known.main);
        } finally {
            entry.known = known;
        }
    }));

// 8.2.10's and 8.2.0's AppManagement.js edits are 8.3.2's: their main.js
// tells them apart.
test('each iDrive 7 release\'s edits fit only its own bundles', () => {
    const sets = { '8.3.2': patcher.PATCH_SETS, '8.2.10': patcher.PATCH_SETS_8_2_10,
        '8.2.0': patcher.PATCH_SETS_8_2_0, '8.1.1': patcher.PATCH_SETS_8_1_1, '6.4.8': patcher.PATCH_SETS_6_4_8 };
    Object.keys(sets).forEach((mine) => Object.keys(sets).filter((other) => other !== mine).forEach((other) => {
        [false, true].forEach((patched) => {
            const refused = ['main', 'appmanagement'].filter((kind) => {
                const stock = syntheticBundle(sets[mine][kind]);
                return Array.isArray(patcher.classify(patched ? patcher.applyPatches(stock, sets[mine][kind]) : stock,
                    sets[other][kind]));
            });
            assert.ok(refused.indexOf('main') >= 0, mine + (patched ? ' patched' : '') + ' main.js fits ' + other);
            if (JSON.stringify(sets[mine].appmanagement) !== JSON.stringify(sets[other].appmanagement)) {
                assert.ok(refused.indexOf('appmanagement') >= 0,
                    mine + (patched ? ' patched' : '') + ' AppManagement.js fits ' + other);
            }
        });
    }));
});

test('bundles of two MainApp releases are refused, nothing written', () => withBundles((b) => {
    fs.writeFileSync(b.paths.appmanagement, syntheticBundle(patcher.PATCH_SETS_8_1_1.appmanagement));
    const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
    const r = runTool(['apply', '--json', '--main', b.paths.main, '--appmanagement', b.paths.appmanagement]);
    assert.strictEqual(r.code, 2, r.stdout);
    const res = lastJson(r.stdout);
    assert.strictEqual(res.state, 'mismatch');
    assert.strictEqual(res.mainapp, null);
    assert.deepStrictEqual(res.files.map((f) => f.problems.length), [1, 0]);
    assert.ok(/occurrence/.test(res.files[0].problems[0]), res.files[0].problems[0]);
    Object.keys(stock).forEach((kind) => assert.strictEqual(b.read(kind), stock[kind]));
}));

function overrideFs(localOnly, state = {}) {
    function readFileSync(file) {
        if (file !== patcher.OVERRIDE_FILE || state.unreadable) {
            throw Object.assign(new Error('ENOENT: ' + file), { code: 'ENOENT' });
        }
        return JSON.stringify(localOnly);
    }
    return {
        readFileSync,
        statSync: (file) => ({ size: readFileSync(file).length, mtimeMs: 1, mtime: new Date(1), ino: 1 }),
        readdirSync: () => []
    };
}

/* A CorruptAppsHandler in MainApp 8.1.1's shape (no analytics event after
 * the recovery counter; the recovery ladder bound with let), written for
 * this test around the edits' anchors, patched and run: crashes(ids)
 * returns what each crash did, in order. */
function crashHandler811(localOnly) {
    const patches = patcher.PATCH_SETS_8_1_1.main.filter((p) =>
        p[0] === 'class CorruptAppsHandler{' || p[0].indexOf('recoveryAttemptsSinceCorruption') >= 0);
    assert.strictEqual(patches.length, 3);
    const stock = 'const _={defaults:(o,d)=>(Object.keys(d).forEach(k=>{void 0===o[k]&&(o[k]=d[k])}),o)};' +
        'class CorruptAppsHandler{constructor(){this._appIdToCorruptAppInfo={},this.done=[]}' +
        '_tryRecoverApp(app){const appId=app.getAppId();' +
        '_.defaults(this._appIdToCorruptAppInfo,{[appId]:{}});' +
        'const appCorruptInfo=_.defaults(this._appIdToCorruptAppInfo[appId],{recoveryAttemptsSinceCorruption:0});' +
        'let recoveryAction={0:()=>"restart",1:()=>"wipe",2:()=>"reinstall"}[appCorruptInfo.recoveryAttemptsSinceCorruption];' +
        'if(!recoveryAction)return appCorruptInfo.recoveryAttemptsSinceCorruption=0,this.done.push([appId,"irrecoverable"]),Promise.resolve();' +
        'return appCorruptInfo.recoveryAttemptsSinceCorruption++,app.updateStartableCouncil("CorruptAppsHandler",!1),' +
        'this.done.push([appId,recoveryAction()]),Promise.resolve()}}module.exports=CorruptAppsHandler;';
    const source = patcher.applyPatches(stock, patches);
    assert.strictEqual(patcher.classify(source, patches), 'patched');
    const warnings = [];
    const module = { exports: null };
    const fakeFs = overrideFs(localOnly);
    const sandbox = { require: (name) => { assert.strictEqual(name, 'fs'); return fakeFs; }, module,
        logger: { warn: (m) => warnings.push(m) }, Date, Promise, Object, Array, JSON };
    sandbox.global = sandbox;
    vm.runInNewContext(source, sandbox);
    const handler = new module.exports();
    const app = (id) => ({ getAppId: () => id, updateStartableCouncil() {} });
    return {
        warnings,
        crashes: (ids) => ids.reduce((p, id) => p.then(() => handler._tryRecoverApp(app(id))), Promise.resolve())
            .then(() => JSON.parse(JSON.stringify(handler.done)))
    };
}

test('MainApp 8.1.1 shape: a local-only app is only restarted, a stock app keeps its recovery', () => {
    const h = crashHandler811(['ours']);
    return h.crashes(['ours', 'ours', 'ours', 'ours', 'ours', 'stock', 'stock', 'stock', 'stock', 'ours']).then((done) => {
        assert.deepStrictEqual(done, [['ours', 'restart'], ['ours', 'restart'], ['ours', 'restart'], ['ours', 'restart'],
            ['ours', 'restart'], ['stock', 'restart'], ['stock', 'wipe'], ['stock', 'reinstall'], ['stock', 'irrecoverable']]);
        assert.deepStrictEqual(h.warnings, ['CorruptAppsHandler::_tryRecoverApp ours is local-only and was restarted ' +
            '5 times in 10 minutes; left stopped until it is started again.']);
    });
});

test('the kernel command line picks the MainApp', () => {
    assert.strictEqual(patcher.unitOf('root=/dev/x hwtype=MGU hwgen=21 hwvariant=HIGH'), 'ID8');
    assert.strictEqual(patcher.unitOf('hwgen=22'), 'ID8');
    assert.strictEqual(patcher.unitOf('hwgen=18 quiet'), 'ID7');
    assert.strictEqual(patcher.unitOf('xhwgen=21'), 'ID7');
    assert.strictEqual(patcher.unitOf(''), 'ID7');
    assert.strictEqual(patcher.UNITS.ID8.paths.main, '/usr/lib/oap-mainapp21/src/main.js');
    assert.strictEqual(patcher.UNITS.ID7.paths.main, '/usr/lib/oap-mainapp/src/main.js');
});

test('bundlePathFor and resolveBundlePaths prefer a sibling .bundle.js when present', () => {
    const dir = tmpdir();
    try {
        const paths = {
            main: path.join(dir, 'main.js'),
            appmanagement: path.join(dir, 'AppManagement.js')
        };
        fs.writeFileSync(paths.main, '// stub\n');
        fs.writeFileSync(paths.appmanagement, '// bundle\n');
        assert.strictEqual(patcher.bundlePathFor(paths.main), paths.main);
        assert.deepStrictEqual(patcher.resolveBundlePaths(paths), paths);

        const mainBundle = path.join(dir, 'main.bundle.js');
        fs.writeFileSync(mainBundle, '// real bundle\n');
        assert.strictEqual(patcher.bundlePathFor(paths.main), mainBundle);
        assert.strictEqual(patcher.bundlePathFor(mainBundle), mainBundle);
        assert.deepStrictEqual(patcher.resolveBundlePaths(paths), {
            main: mainBundle,
            appmanagement: paths.appmanagement
        });
    } finally {
        rmrf(dir);
    }
});

test('the earlier releases\' patch sets are recorded', () => {
    assert.deepStrictEqual(patcher.EARLIER_PATCH_SETS.map((s) => s.version), Object.keys(EARLIER_SETS_SHA256));
    patcher.EARLIER_PATCH_SETS.forEach((s) => assert.strictEqual(setsSha(s), EARLIER_SETS_SHA256[s.version], s.version));
});

/* A later release whose helper and inventory filter differ from this
 * one's, with this one's sets as its earlier release; AppManagement.js
 * keeps the same edits. */
const NEXT_HELPER = patcher.HELPER_JS.replace('(function(){', '(function(){/*next*/');
const NEXT_SETS = {
    current: {
        main: patcher.PATCH_SETS.main.map((p) => [p[0], p[0] === 'installedApps=this._appRegistry.getAll();' ?
            'installedApps=this._appRegistry.getAll().filter(app=>!global.__mguLocalOnly(app.getAppId())&&!0);' :
            p[1].split(patcher.HELPER_JS).join(NEXT_HELPER), p[2]]),
        appmanagement: patcher.PATCH_SETS.appmanagement
    },
    earlier: [{ version: patcher.VERSION, main: patcher.PATCH_SETS.main,
        appmanagement: patcher.PATCH_SETS.appmanagement }]
};
const NO_PROC = '/nonexistent-proc';
const quiet = () => {};

const SETS_1_8_2_SHA256 = {
    '8.3.2': '36d1feb18cea21c0c3dfb781c01070ed1af0e46faa59e7ffa56a18927082a6fb',
    '8.2.10': 'a597fc001a636c6045a28c1f6d412e29a59b54b19b2f879b53227871c382859d',
    '8.2.0': 'c55b8fa563c9f88eab3b4ee1a220b47dd1f52c2b838eb98d1a9d0e4fa0af7821',
    '8.1.1': '56603016d3f2d4befbfc9a69793fd1bc9ad32daa92c97829e29a70ccc044b2a1',
    '9.3.4': '75e208e9088a2362e3bf4cfd095a3c7371f3ca56a70c45908b56222478a00a03'
};

test('the released registry writer upgrades and reverts even with another optional edit absent', () => {
    Object.keys(SETS_1_8_2_SHA256).forEach((version) => {
        const unit = version === '9.3.4' ? 'ID8' : 'ID7';
        const sets = patcher.UNITS[unit].mainapps.find((m) => m.version === version).sets.current;
        const released = sets.main.map((p) => infoOf(p).id === 'atomic-registry-write' ? patcher.ATOMIC_WRITE_EDIT_1_8_2 : p);
        assert.strictEqual(setsSha({ main: released, appmanagement: sets.appmanagement }), SETS_1_8_2_SHA256[version], version);
        withReleaseBundles(unit, sets, (b) => {
            const run = (command) => patcher.run(command, b.paths, quiet, NO_PROC, null, unit);
            const stock = b.read('main').replace(sets.main.find((p) => infoOf(p).id === 'pkg-folder-retry')[0], '');
            const earlier = patcher.applyPatches(stock, released);
            fs.writeFileSync(b.paths.main, earlier);
            fs.writeFileSync(b.paths.appmanagement, patcher.applyPatches(b.read('appmanagement'), sets.appmanagement));
            const checked = run('check');
            assert.strictEqual(checked.code, 1, version);
            assert.strictEqual(checked.result.files[0].patchedBy, '1.8.2');
            assert.strictEqual(checked.result.files[0].stockSha256, sha256(stock));
            assert.strictEqual(run('apply').code, 0);
            assert.strictEqual(b.read('main'), patcher.applyPatches(stock, sets.main));
            assert.strictEqual(run('check').code, 0);
            fs.writeFileSync(b.paths.main, earlier);
            assert.strictEqual(run('revert').code, 0);
            assert.strictEqual(b.read('main'), stock);
        });
    });
});

test('a bundle carrying two versions of the registry writer is refused', () => withBundles((b) => {
    const mixed = patcher.applyPatches(b.read('main'), patcher.PATCH_SETS.main) + patcher.ATOMIC_WRITE_EDIT_1_8_2[1];
    fs.writeFileSync(b.paths.main, mixed);
    assert.strictEqual(patcher.run('apply', b.paths, quiet, NO_PROC).code, 2);
    assert.strictEqual(b.read('main'), mixed);
}));

test('apply replaces an earlier release\'s edits, revert removes them', () => withBundles((b) => {
    const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
    assert.strictEqual(patcher.run('apply', b.paths, quiet, NO_PROC).code, 0);
    const earlier = { main: b.read('main'), appmanagement: b.read('appmanagement') };

    let r = patcher.run('check', b.paths, quiet, NO_PROC, NEXT_SETS);
    assert.strictEqual(r.code, 1);
    assert.strictEqual(r.result.state, 'unpatched');
    assert.deepStrictEqual(r.result.files.map((f) => [f.state, f.patchedBy]),
        [['unpatched', patcher.VERSION], ['patched', null]]);

    r = patcher.run('apply', b.paths, quiet, NO_PROC, NEXT_SETS);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.result.state, 'patched');
    assert.strictEqual(r.result.changed, true);
    assert.deepStrictEqual(r.result.files.map((f) => f.patchedBy), [null, null]);
    assert.strictEqual(b.read('main'), patcher.applyPatches(stock.main, NEXT_SETS.current.main));
    assert.strictEqual(b.read('appmanagement'), earlier.appmanagement);

    r = patcher.run('apply', b.paths, quiet, NO_PROC, NEXT_SETS);
    assert.strictEqual(r.result.changed, false);

    assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC, NEXT_SETS).code, 0);
    assert.strictEqual(b.read('main'), stock.main);
    assert.strictEqual(b.read('appmanagement'), stock.appmanagement);

    // Straight from the earlier release's edits back to stock.
    fs.writeFileSync(b.paths.main, earlier.main);
    fs.writeFileSync(b.paths.appmanagement, earlier.appmanagement);
    r = patcher.run('revert', b.paths, quiet, NO_PROC, NEXT_SETS);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.result.changed, true);
    assert.strictEqual(b.read('main'), stock.main);
    assert.strictEqual(b.read('appmanagement'), stock.appmanagement);
}));

test('an earlier release\'s edits with an altered site are refused', () => withBundles((b) => {
    assert.strictEqual(patcher.run('apply', b.paths, quiet, NO_PROC).code, 0);
    const altered = b.read('main').replace(
        'entries.filter(_e=>!global.__mguLocalOnly(_e.appId))', 'entries');
    fs.writeFileSync(b.paths.main, altered);
    const r = patcher.run('apply', b.paths, quiet, NO_PROC, NEXT_SETS);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(r.result.state, 'mismatch');
    assert.strictEqual(b.read('main'), altered);
    assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC, NEXT_SETS).code, 2);
    assert.strictEqual(b.read('main'), altered);
}));

/* An earlier release with one more site than this one, in a module whose
 * helper this release keeps. */
const EXTRA_SITE = ['filler3(0);', 'filler3(0);global.__mguLocalOnly(null);', 1];
const WITH_EXTRA = { version: '0.9.0', main: patcher.PATCH_SETS.main.concat([EXTRA_SITE]),
    appmanagement: patcher.PATCH_SETS.appmanagement };

test('apply and revert remove a site the current release dropped', () => withBundles((b) => {
    const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
    const sets = { current: patcher.PATCH_SETS, earlier: [WITH_EXTRA] };
    const earlier = patcher.applyPatches(stock.main, WITH_EXTRA.main);
    fs.writeFileSync(b.paths.main, earlier);

    let r = patcher.run('check', b.paths, quiet, NO_PROC, sets);
    assert.strictEqual(r.code, 1);
    assert.deepStrictEqual(r.result.files.map((f) => f.patchedBy), ['0.9.0', null]);

    r = patcher.run('apply', b.paths, quiet, NO_PROC, sets);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(b.read('main'), patcher.applyPatches(stock.main, patcher.PATCH_SETS.main));

    fs.writeFileSync(b.paths.main, earlier);
    assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC, sets).code, 0);
    assert.strictEqual(b.read('main'), stock.main);

    // Without the earlier set, the extra site is refused, not left behind.
    fs.writeFileSync(b.paths.main, earlier);
    r = patcher.run('revert', b.paths, quiet, NO_PROC);
    assert.strictEqual(r.code, 2);
    assert.strictEqual(b.read('main'), earlier);
}));

test('a bundle is matched to the earlier release that wrote all its edits', () => withBundles((b) => {
    const stock = b.read('main');
    const sets = { current: NEXT_SETS.current, earlier: [NEXT_SETS.earlier[0], WITH_EXTRA] };
    fs.writeFileSync(b.paths.main, patcher.applyPatches(stock, WITH_EXTRA.main));
    const r = patcher.run('apply', b.paths, quiet, NO_PROC, sets);
    assert.strictEqual(r.code, 0);
    assert.strictEqual(b.read('main'), patcher.applyPatches(stock, NEXT_SETS.current.main));
}));

test('revert removes an earlier release\'s edits where the current ones do not fit', () => withBundles((b) => {
    const dropped = 'appCorruptInfo.recoveryAttemptsSinceCorruption++,app.updateStartableCouncil(';
    const older = { version: '0.9.0', main: patcher.PATCH_SETS.main.filter((p) => p[0] !== dropped),
        appmanagement: patcher.PATCH_SETS.appmanagement };
    const sets = { current: patcher.PATCH_SETS, earlier: [older] };
    const firmware = b.read('main').replace(dropped, '');
    const earlier = patcher.applyPatches(firmware, older.main);
    fs.writeFileSync(b.paths.main, earlier);
    assert.strictEqual(patcher.run('apply', b.paths, quiet, NO_PROC, sets).code, 2);
    assert.strictEqual(b.read('main'), earlier);
    assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC, sets).code, 0);
    assert.strictEqual(b.read('main'), firmware);
}));

test('a predicate call without its helper is a mismatch', () => withBundles((b) => {
    const stray = b.read('main') + '\nisLocalOnlyApp(null);';
    fs.writeFileSync(b.paths.main, stray);
    assert.strictEqual(runTool(b.args('check')).code, 2);
    assert.strictEqual(runTool(b.args('apply')).code, 2);
    assert.strictEqual(b.read('main'), stray);
}));

/* A /proc with MainApp started secondsAgo (as a test unit starts it,
 * relative to its folder, or with a node option, as given), and a process
 * that only names main.js in its arguments. */
function fakeProc(dir, secondsAgo, mainapp) {
    const proc = path.join(dir, 'proc');
    const uptime = 1000;
    const addProcess = (pid, argv, startedAgo, cwd) => {
        fs.mkdirSync(path.join(proc, pid));
        fs.symlinkSync(cwd, path.join(proc, pid, 'cwd'));
        fs.writeFileSync(path.join(proc, pid, 'cmdline'), argv.join('\0') + '\0');
        const zeros = new Array(18).fill('0').join(' ');
        fs.writeFileSync(path.join(proc, pid, 'stat'),
            pid + ' (node) S ' + zeros + ' ' + (uptime - startedAgo) * 100 + ' 0 0\n');
    };
    fs.mkdirSync(proc);
    fs.writeFileSync(path.join(proc, 'uptime'), uptime + '.00 1500.00\n');
    addProcess('4242', mainapp.argv, secondsAgo, mainapp.cwd);
    addProcess('4343', ['node', 'patch_mainapp.js', 'apply', '--main', '/usr/lib/oap-mainapp/src/main.js'],
        3600, '/usr/lib/oap-mainapp/src');
    addProcess('4444', ['node', 'src/main.js'], 3600, '/var/opt/other');
    return proc;
}

const MAINAPP_RELATIVE = { argv: ['node', 'src/main.js'], cwd: '/usr/lib/oap-mainapp' };
const MAINAPP21 = { argv: ['/usr/bin/node', '--expose-gc', '/usr/lib/oap-mainapp21/src/main.js'], cwd: '/' };
// as a test unit starts it: a module preloaded with -r
const MAINAPP21_PRELOAD = { argv: ['/usr/bin/node', '-r', '/usr/local/libexec/dlt-print.js', '--expose-gc',
    '/usr/lib/oap-mainapp21/src/main.js'], cwd: '/' };
const MAINAPP_OPTS = { argv: ['/usr/bin/node', '--max-old-space-size=256', '/usr/lib/oap-mainapp/src/main.js'], cwd: '/' };

test('restartNeeded while MainApp runs code older than the bundles', () => withBundles((b) => {
    let r = patcher.run('apply', b.paths, quiet, fakeProc(b.dir, 60, MAINAPP_RELATIVE));
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.result.restartNeeded, true);
    // Without a write, a MainApp started before the last write still needs it.
    r = patcher.run('check', b.paths, quiet, path.join(b.dir, 'proc'));
    assert.strictEqual(r.result.restartNeeded, true);
    rmrf(path.join(b.dir, 'proc'));
    const past = (Date.now() - 120 * 1000) / 1000;
    Object.keys(b.paths).forEach((kind) => fs.utimesSync(b.paths[kind], past, past));
    r = patcher.run('apply', b.paths, quiet, fakeProc(b.dir, 60, MAINAPP_OPTS));
    assert.strictEqual(r.result.changed, false);
    assert.strictEqual(r.result.restartNeeded, false);
    rmrf(path.join(b.dir, 'proc'));
    assert.strictEqual(patcher.run('check', b.paths, quiet, fakeProc(b.dir, 600, MAINAPP_OPTS))
        .result.restartNeeded, true);
    assert.strictEqual(patcher.run('check', b.paths, quiet, path.join(b.dir, 'none')).result.restartNeeded, false);
    rmrf(path.join(b.dir, 'proc'));
    // The head unit's clock starts each start years back: files an earlier start wrote are later than it, and no
    // reason to restart; one written since MainApp's start still is.
    const later = Date.now() / 1000 + 3 * 365 * 86400;
    Object.keys(b.paths).forEach((kind) => fs.utimesSync(b.paths[kind], later, later));
    assert.strictEqual(patcher.run('check', b.paths, quiet, fakeProc(b.dir, 600, MAINAPP_OPTS)).result.restartNeeded, false);
    fs.utimesSync(b.paths.appmanagement, past, past);
    assert.strictEqual(patcher.run('check', b.paths, quiet, path.join(b.dir, 'proc')).result.restartNeeded, true);
    rmrf(path.join(b.dir, 'proc'));
    // MainApp-21 counts for iDrive 8 only
    assert.strictEqual(patcher.run('check', b.paths, quiet, fakeProc(b.dir, 600, MAINAPP21)).result.restartNeeded, false);
    assert.strictEqual(patcher.run('check', b.paths, quiet, path.join(b.dir, 'proc'), patcher.UNITS.ID7.mainapps[0].sets, 'ID8')
        .result.nextStart, true);
}));

/* The helper as injected into oap-mainapp, evaluated against a fake
 * unit filesystem: files maps a path to its content (a string, or a
 * Buffer for a package); reads collects every path read; stats optionally
 * maps a path to { mtimeMs, ino } overrides. Returns the appIds reported,
 * or with no appIds the helper itself. */
function evaluateHelper(files, appIds, reads, helper, stats, statCalls) {
    const enoent = (file) => {
        const e = new Error('ENOENT: ' + file);
        e.code = 'ENOENT';
        return e;
    };
    const has = (file) => Object.prototype.hasOwnProperty.call(files, file);
    const fakeFs = {
        readFileSync: (file, encoding) => {
            if (!has(file)) {
                throw enoent(file);
            }
            if (reads) {
                reads.push(file);
            }
            const data = files[file];
            return Buffer.isBuffer(data) && encoding ? data.toString(encoding) : data;
        },
        readdirSync: (dir) => {
            if (reads) {
                reads.push('readdir:' + dir);
            }
            const names = Object.keys(files).filter((f) => f.indexOf(dir) === 0 &&
                f.slice(dir.length).indexOf('/') < 0).map((f) => f.slice(dir.length));
            if (!names.length) {
                throw enoent(dir);
            }
            return names;
        },
        statSync: (file) => {
            if (statCalls) statCalls.push(file);
            if (stats && Object.prototype.hasOwnProperty.call(stats, file)) {
                const s = stats[file];
                const size = has(file) ? files[file].length : (s.size || 0);
                return { size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs !== undefined ? s.ctimeMs : s.mtimeMs,
                    mtime: new Date(s.mtimeMs), ino: s.ino || 0 };
            }
            if (!has(file)) {
                throw enoent(file);
            }
            return { size: files[file].length, mtimeMs: 0, ctimeMs: 0, mtime: new Date(0), ino: 0 };
        }
    };
    const modules = { fs: fakeFs, zlib: zlib };
    const sandbox = { Buffer: Buffer, require: (name) => {
        assert.ok(modules[name], 'helper requires ' + name);
        return modules[name];
    } };
    sandbox.global = sandbox;
    const src = helper || patcher.HELPER_JS;
    vm.runInNewContext(src, sandbox);
    const fn = sandbox.global.__mguLocalOnly || sandbox.isLocalOnlyApp;
    return appIds ? appIds.filter((id) => !fn(id)) : fn;
}

/* A gzipped ustar archive of { name: content } entries. */
function tgz(entries) {
    return packer.tgz(Object.keys(entries).map((name) =>
        ({ name, data: Buffer.from(entries[name]), mode: 0o644 })), 0, { level: 6 });
}

const ROOT = '/var/opt/public/oap/';
function installed(files, appId, uid, pkg) {
    files[ROOT + 'oap_12201/data/apps/' + appId + '.json'] = JSON.stringify({ userId: uid });
    if (pkg) {
        files[ROOT + 'oap_' + uid + '/source/package.json'] = JSON.stringify(pkg);
    }
    return files;
}

test('marked apps are filtered, genuine apps are reported', () => {
    const files = {};
    installed(files, 'doom', 12225, { name: 'doom', mguLocalOnly: true });
    installed(files, 'renamed_app', 12230, { name: 'renamed_app', mguLocalOnly: true });
    installed(files, 'news', 12210, { name: 'news', version: '3.1.0' });
    installed(files, 'trigger_service', 12211, { name: 'trigger_service' });
    const reported = evaluateHelper(files, ['doom', 'renamed_app', 'news', 'trigger_service']);
    assert.deepStrictEqual(reported, ['news', 'trigger_service']);
});

test('the marker must be exactly true', () => {
    const files = {};
    installed(files, 'a', 12230, { mguLocalOnly: 'true' });
    installed(files, 'b', 12231, { mguLocalOnly: 1 });
    installed(files, 'c', 12232, { mguLocalOnly: true });
    assert.deepStrictEqual(evaluateHelper(files, ['a', 'b', 'c']), ['a', 'b']);
});

test('the override list marks an app without its marker', () => {
    const files = {};
    files[patcher.OVERRIDE_FILE] = JSON.stringify(['legacy_app']);
    installed(files, 'legacy_app', 12224, { name: 'legacy_app' });
    installed(files, 'news', 12210, { name: 'news' });
    assert.deepStrictEqual(evaluateHelper(files, ['legacy_app', 'news', 'not_installed']),
        ['news', 'not_installed']);
});

test('unreadable, malformed or unsafe lookups report the app', () => {
    const files = {};
    files[patcher.OVERRIDE_FILE] = '{"not":"a list"}';
    installed(files, 'no_source', 12240);
    files[ROOT + 'oap_12201/data/apps/bad_json.json'] = '{';
    installed(files, 'string_uid', '12241', { mguLocalOnly: true });
    installed(files, 'float_uid', 12242.5, { mguLocalOnly: true });
    // A path in the appId never reaches the filesystem.
    files[ROOT + 'oap_12201/data/apps/../apps/x.json'] = JSON.stringify({ userId: 12243 });
    files[ROOT + 'oap_12243/source/package.json'] = JSON.stringify({ mguLocalOnly: true });
    const ids = ['no_source', 'bad_json', 'string_uid', 'float_uid', '../apps/x', '', null];
    assert.deepStrictEqual(evaluateHelper(files, ids), ids);
});

const PRE = patcher.PREINSTALLED_DIR;

test('an app being installed is decided by its preinstalled package', () => {
    const files = {};
    files[PRE + 'ours@1.0.0.tgz'] = tgz({ 'CHANGELOG.md': 'x'.repeat(700),
        'package.json': JSON.stringify({ name: 'ours', mguLocalOnly: true }) });
    files[PRE + 'ours_npm-2.0.0.tgz'] = tgz({ 'package/package.json':
        JSON.stringify({ name: 'ours_npm', mguLocalOnly: true }) });
    files[PRE + 'genuine-4.25.3.tgz'] = tgz({ 'package/package.json': JSON.stringify({ name: 'genuine' }) });
    files[PRE + 'string_marker@1.0.0.tgz'] = tgz({ 'package.json': JSON.stringify({ mguLocalOnly: 'true' }) });
    assert.deepStrictEqual(evaluateHelper(files, ['ours', 'ours_npm', 'genuine', 'string_marker', 'absent']),
        ['genuine', 'string_marker', 'absent']);
});

test('MainApp-21 decides an app being installed by its own preinstalled package', () => {
    const PRE21 = patcher.PREINSTALLED_DIR_21;
    const files = {};
    files[PRE21 + 'ours@1.0.0.tgz'] = tgz({ 'package/package.json': JSON.stringify({ name: 'ours', mguLocalOnly: true }) });
    files[PRE + 'other@1.0.0.tgz'] = tgz({ 'package/package.json': JSON.stringify({ name: 'other', mguLocalOnly: true }) });
    installed(files, 'registered', 12230, { name: 'registered', mguLocalOnly: true });
    assert.deepStrictEqual(evaluateHelper(files, ['ours', 'other', 'registered', 'genuine'], null, patcher.HELPER_JS_21),
        ['other', 'genuine']);
});

test('an installed app is decided by its installed package, not the preinstalled one', () => {
    const files = {};
    installed(files, 'ours', 12230, { name: 'ours' });
    files[PRE + 'ours@1.0.0.tgz'] = tgz({ 'package.json': JSON.stringify({ name: 'ours', mguLocalOnly: true }) });
    installed(files, 'theirs', 12231, { name: 'theirs', mguLocalOnly: true });
    files[PRE + 'theirs@1.0.0.tgz'] = tgz({ 'package.json': JSON.stringify({ name: 'theirs' }) });
    assert.deepStrictEqual(evaluateHelper(files, ['ours', 'theirs']), ['ours']);
});

test('another app\'s, a misnamed or a corrupt package reports the app', () => {
    const files = {};
    const marked = tgz({ 'package.json': JSON.stringify({ mguLocalOnly: true }) });
    files[PRE + 'ours_extra@1.0.0.tgz'] = marked;
    files[PRE + 'beta@next.tgz'] = marked;
    files[PRE + 'garbage@1.0.0.tgz'] = Buffer.from('not a gzip');
    files[PRE + 'nojson@1.0.0.tgz'] = tgz({ 'package.json': '{' });
    files[PRE + 'nopkg@1.0.0.tgz'] = tgz({ 'manifest.json': '{}' });
    const ids = ['ours', 'beta', 'garbage', 'nojson', 'nopkg'];
    assert.deepStrictEqual(evaluateHelper(files, ids), ids);
});

test('a preinstalled package is read once per size and mtime', () => {
    const files = {}, reads = [];
    const file = PRE + 'ours@1.0.0.tgz';
    files[file] = tgz({ 'package.json': JSON.stringify({ mguLocalOnly: true }) });
    const isLocalOnlyApp = evaluateHelper(files, null, reads);
    assert.strictEqual(isLocalOnlyApp('ours'), true);
    assert.strictEqual(isLocalOnlyApp('ours'), true);
    assert.strictEqual(reads.filter((f) => f === file).length, 1);
    files[file] = tgz({ 'package.json': JSON.stringify({ name: 'ours', version: '1.0.1' }) });
    assert.strictEqual(isLocalOnlyApp('ours'), false);
    assert.strictEqual(reads.filter((f) => f === file).length, 2);
});

function stage(root, appId, pkgExtra, script) {
    const dir = path.join(root, 'apps', appId, appId + '@1.0.0');
    if (!fs.existsSync(path.join(root, 'apps'))) {
        fs.mkdirSync(path.join(root, 'apps'));
    }
    fs.mkdirSync(path.join(root, 'apps', appId));
    fs.mkdirSync(dir);
    fs.mkdirSync(path.join(dir, 'javascript'));
    fs.writeFileSync(path.join(dir, 'javascript', 'app.js'), script || "console.log('x');");
    fs.writeFileSync(path.join(dir, 'package.json'),
        JSON.stringify(Object.assign({ name: appId, version: '1.0.0' }, pkgExtra), null, 2) + '\n');
    return dir;
}

function withRoot(fn) {
    const root = tmpdir();
    try {
        fn(root);
    } finally {
        rmrf(root);
    }
}

test('stampPackage adds the marker once and keeps the rest', () => withRoot((root) => {
    const dir = stage(root, 'sample', { files: ['javascript'] });
    assert.strictEqual(patcher.stampPackage(dir), true);
    const text = fs.readFileSync(path.join(dir, 'package.json'), 'utf8');
    assert.deepStrictEqual(JSON.parse(text),
        { name: 'sample', version: '1.0.0', files: ['javascript'], mguLocalOnly: true });
    assert.ok(text.endsWith('}\n'));
    assert.strictEqual(patcher.stampPackage(dir), false);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), text);
}));

test('check-apps passes a marked clean app', () => withRoot((root) => {
    stage(root, 'sample', { mguLocalOnly: true });
    assert.strictEqual(runTool(['check-apps', path.join(root, 'apps')]).code, 0);
}));

test('check-apps fails an unmarked app', () => withRoot((root) => {
    stage(root, 'sample', {});
    const r = runTool(['check-apps', path.join(root, 'apps')]);
    assert.strictEqual(r.code, 1);
    assert.ok(/mguLocalOnly/.test(r.stdout), r.stdout);
}));

test('check-apps fails SDK analytics and an analytics key', () => withRoot((root) => {
    stage(root, 'one', { mguLocalOnly: true }, "require('countly');");
    stage(root, 'two', { mguLocalOnly: true, oapAnalytics: { appKeys: {} } });
    const r = runTool(['check-apps', path.join(root, 'apps')]);
    assert.strictEqual(r.code, 1);
    assert.ok(/countly/.test(r.stdout) && /oapAnalytics/.test(r.stdout), r.stdout);
}));

test('every app in this repository is marked and clean', () => {
    const r = runTool(['check-apps', path.join(__dirname, '..', '..', '..', 'apps')]);
    assert.strictEqual(r.code, 0, r.stdout);
});

function firmwareDir() {
    const dir = process.env.FIRMWARE_MAINAPP_DIR;
    return dir && fs.existsSync(path.join(dir, 'src', 'main.js')) &&
        fs.existsSync(path.join(dir, 'src', 'AppManagement', 'AppManagement.js')) ? dir : undefined;
}

test('reference firmware bundles patch, upgrade, parse and revert exactly', () => {
    const root = firmwareDir();
    if (!root) {
        return 'skipped: decoded oap-mainapp not available';
    }
    const dir = tmpdir();
    try {
        const paths = {
            main: path.join(dir, 'main.js'),
            appmanagement: path.join(dir, 'AppManagement.js')
        };
        const stock = {
            main: fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8'),
            appmanagement: fs.readFileSync(path.join(root, 'src', 'AppManagement', 'AppManagement.js'), 'utf8')
        };
        Object.keys(paths).forEach((kind) => {
            fs.writeFileSync(paths[kind], stock[kind]);
            patcher.EARLIER_PATCH_SETS.forEach((earlier) => {
                if (PATCHED_SHA256[earlier.version]) {
                    assert.strictEqual(
                        sha256(patcher.applyPatches(stock[kind], earlier[kind])), PATCHED_SHA256[earlier.version][kind],
                        kind + ': ' + earlier.version + '\'s edits differ from the released ones');
                }
            });
        });
        const args = ['--main', paths.main, '--appmanagement', paths.appmanagement];
        let r = runTool(['check', '--json'].concat(args));
        assert.strictEqual(r.code, 1, r.stdout);
        lastJson(r.stdout).files.forEach((f) => assert.strictEqual(f.reference, true));
        r = runTool(['apply'].concat(args));
        assert.strictEqual(r.code, 0, r.stdout);
        Object.keys(paths).forEach((kind) => {
            assertPatchedFile(paths[kind], stock[kind], patcher.PATCH_SETS[kind]);
            const check = childProcess.spawnSync(process.execPath, ['--check', paths[kind]], { encoding: 'utf8' });
            assert.strictEqual(check.status, 0, check.stderr);
        });
        r = runTool(['revert'].concat(args));
        assert.strictEqual(r.code, 0, r.stdout);
        Object.keys(paths).forEach((kind) => {
            assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]);
        });

        // Each earlier release's edits: apply replaces them, revert restores stock.
        patcher.EARLIER_PATCH_SETS.forEach((earlier) => {
            Object.keys(paths).forEach((kind) =>
                fs.writeFileSync(paths[kind], patcher.applyPatches(stock[kind], earlier[kind])));
            r = runTool(['check', '--json'].concat(args));
            assert.strictEqual(r.code, 1, r.stdout);
            // A bundle whose edits this release keeps is patched already; edits
            // several releases shipped are named by the newest of them.
            lastJson(r.stdout).files.forEach((f) => assert.strictEqual(f.patchedBy,
                PATCHED_BY[earlier.version][f.kind], earlier.version + ' ' + f.kind));
            r = runTool(['apply'].concat(args));
            assert.strictEqual(r.code, 0, r.stdout);
            Object.keys(paths).forEach((kind) => assertPatchedFile(paths[kind], stock[kind], patcher.PATCH_SETS[kind]));
            assert.strictEqual(runTool(['revert'].concat(args)).code, 0);
            Object.keys(paths).forEach((kind) => {
                assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]);
            });
        });

        // A later release's apply over this release's edits, then its revert.
        assert.strictEqual(runTool(['apply'].concat(args)).code, 0);
        const upgraded = patcher.run('apply', paths, quiet, NO_PROC, NEXT_SETS);
        assert.strictEqual(upgraded.code, 0);
        assert.strictEqual(upgraded.result.changed, true);
        Object.keys(paths).forEach((kind) => {
            const check = childProcess.spawnSync(process.execPath, ['--check', paths[kind]], { encoding: 'utf8' });
            assert.strictEqual(check.status, 0, check.stderr);
        });
        assert.strictEqual(patcher.run('revert', paths, quiet, NO_PROC, NEXT_SETS).code, 0);
        Object.keys(paths).forEach((kind) => {
            assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]);
        });
    } finally {
        rmrf(dir);
    }
    return null;
});

/* An iDrive 7 MainApp's CorruptAppsHandler module, patched with sets (the
 * reference firmware's PATCH_SETS when not given), run against fake
 * collaborators. apps maps appId to { start } (start(args) returns a
 * promise); local-only apps are named by the override list, which reads
 * as missing while state.unreadable is set. Returns the handler, what it
 * did (events), the clock and state (shuttingDown: the head unit shuts
 * down). */
function crashHandler(root, apps, localOnly, sets) {
    const main = patcher.applyPatches(fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8'),
        (sets || patcher.PATCH_SETS).main);
    const source = main.split('\n').filter((l) => l.indexOf('class CorruptAppsHandler{') >= 0)[0];
    const events = [];
    const clock = { now: 1e12 };
    const state = { unreadable: false, shuttingDown: false };
    const log = (kind) => (id) => { events.push([kind, id]); return Promise.resolve(); };
    const fakeFs = overrideFs(localOnly, state);
    const logger = { info() {}, debug() {}, warn(m) { events.push(['warn', m.split(' ')[1], m]); } };
    const modules = {
        util: require('util'),
        fs: fakeFs,
        'oap-sdk/src/analytics/AnalyticsServiceBuilders': { buildAnalyticsService: () => ({
            sendPlatformEvent: (e) => events.push(['analytics', e.payload.appName]) }) },
        'oap-sdk/src/analytics/interface/analyticsservice': {
            AnalyticsPlatformEventType: { APP_CRASH: 'APP_CRASH' }, AnalyticsPlatformLogLevel: { ERROR: 'ERROR' } },
        'oap-sdk/src/errors/OAPError': Error,
        'oap-sdk/src/logging/logging': { getLogger: () => logger, logMarker() {} },
        'lodash/defaults': (o, d) => { Object.keys(d).forEach((k) => { if (o[k] === undefined) o[k] = d[k]; }); return o; },
        './StartableCouncil': { NOT_CORRUPTED: 'NOT_CORRUPTED' }
    };
    const registry = {};
    Object.keys(apps).forEach((id) => {
        registry[id] = {
            getAppId: () => id, getSettings: () => ({ version: '1.0.0' }), getUserId: () => Promise.resolve(id),
            unregisterAllParticipantIds: () => Promise.resolve(), isHeadUnitShuttingDown: () => state.shuttingDown,
            council: {}, updateStartableCouncil(k, v) { this.council[k] = v; },
            isStartable() { return Object.keys(this.council).every((k) => this.council[k]); },
            getLastStartArguments: () => [], on() {},
            start: (args) => { events.push(['start', id]); return apps[id].start(args); },
            disableAllEntryPoints: () => log('disable')(id)
        };
    });
    const module = { exports: null };
    const sandbox = { require: (name) => {
        assert.ok(name in modules, 'module requires ' + name);
        return modules[name];
    }, module, Date: { now: () => clock.now }, Promise, Object, Array, JSON, String };
    sandbox.global = sandbox;
    vm.runInNewContext(source, sandbox);
    const Handler = module.exports;
    const handler = new Handler({
        backendTransport: { reportCorruptApp: log('report') },
        appFolderControl: { removeAppPersonalDataFolder: log('wipe'), removeAppDataFolder: log('wipe'),
            removeAppShareFolder: log('wipe'), removeAppKeyValueStorageFolder: log('wipe'),
            createAppDataFolder: log('create'), initializeAppSharedFolders: log('create'),
            createAppKeyValueStorageFolder: log('create') },
        getVin: () => Promise.resolve('VIN'),
        appManager: { uninstall: log('uninstall'), install: log('install') },
        appRegistry: { getAll: () => Object.keys(registry).map((id) => registry[id]), on() {},
            getById: (id) => registry[id] },
        appsRuntimeController: { updateEntryPointStartArguments: (id, args) => args }
    });
    const crash = (id) => handler._handleAppTerminated(registry[id]);
    const kinds = (id) => events.filter((e) => e[1] === id).map((e) => e[0]);
    return { events, clock, state, crash, kinds, registry, handler };
}

/* n crashes of appId, one after the other. */
function crashes(h, id, n) {
    let p = Promise.resolve();
    for (let i = 0; i < n; i += 1) {
        p = p.then(() => h.crash(id));
    }
    return p;
}

/* Five crashes of a local-only app, then four of a stock one, whose
 * recovery (data wipes and their folders aside) is stockLadder with
 * stockWipes folder removals; then a sixth crash of ours, and one ten
 * minutes on. */
function onlyRestarted(root, sets, stockLadder, stockWipes) {
    const ok = () => Promise.resolve();
    const h = crashHandler(root, { ours: { start: ok }, stock: { start: ok } }, ['ours'], sets);
    return crashes(h, 'ours', 5).then(() => crashes(h, 'stock', 4)).then(() => {
        assert.deepStrictEqual(h.kinds('ours'), ['start', 'start', 'start', 'start', 'start']);
        assert.strictEqual(h.registry.ours.isStartable(), true);
        const stock = h.kinds('stock');
        assert.deepStrictEqual(stock.filter((k) => k !== 'wipe' && k !== 'create'), stockLadder);
        assert.strictEqual(stock.filter((k) => k === 'wipe').length, stockWipes);
        assert.strictEqual(h.registry.stock.isStartable(), false);
        // A sixth crash within ten minutes leaves it stopped, still startable.
        return h.crash('ours');
    }).then(() => {
        assert.strictEqual(h.kinds('ours').filter((k) => k === 'start').length, 5);
        assert.deepStrictEqual(h.events.filter((e) => e[0] === 'warn').map((e) => e[2]), [
            'CorruptAppsHandler::_tryRecoverApp ours is local-only and was restarted 5 times in 10 minutes; ' +
            'left stopped until it is started again.']);
        assert.strictEqual(h.registry.ours.isStartable(), true);
        // Ten minutes after the first restart, a crash is restarted again.
        h.clock.now += 10 * 60 * 1000;
        return h.crash('ours');
    }).then(() => {
        assert.strictEqual(h.kinds('ours').filter((k) => k === 'start').length, 6);
        assert.deepStrictEqual(h.kinds('ours').filter((k) => k !== 'start' && k !== 'warn'), []);
    });
}

function failedRestartTriedFiveTimes(makeHandler, root, sets) {
    const h = makeHandler(root, { ours: { start: () => Promise.reject(new Error('no start')) } }, ['ours'], sets);
    return h.crash('ours').then(() => {
        assert.deepStrictEqual(h.kinds('ours'), ['start', 'start', 'start', 'start', 'start', 'warn']);
        assert.strictEqual(h.registry.ours.isStartable(), true);
    });
}

function staysLocalOnly(makeHandler, root, sets) {
    const ok = () => Promise.resolve();
    const h = makeHandler(root, { ours: { start: ok } }, ['ours'], sets);
    const starts = () => h.kinds('ours').filter((k) => k === 'start').length;
    return h.crash('ours').then(() => {
        if (makeHandler === crashHandler) assert.strictEqual(h.handler.getRecoveryAttempt('ours'), 0);
        h.state.unreadable = true;
        return crashes(h, 'ours', 2);
    }).then(() => {
        assert.strictEqual(starts(), 3);
        h.state.unreadable = false;
        h.state.shuttingDown = true;
        return crashes(h, 'ours', 4);
    }).then(() => {
        assert.strictEqual(starts(), 3);
        h.state.shuttingDown = false;
        return crashes(h, 'ours', 3);
    }).then(() => {
        assert.strictEqual(starts(), 5);
        assert.deepStrictEqual(h.kinds('ours').filter((k) => k !== 'start'), ['warn']);
    });
}

test('reference firmware: a local-only app is only restarted, a stock app keeps its recovery', () => {
    const root = firmwareDir();
    return root ? onlyRestarted(root, patcher.PATCH_SETS, [
        'analytics', 'start', 'analytics', 'start', 'analytics', 'uninstall', 'install', 'start',
        'analytics', 'disable', 'report'], 8) : 'skipped: decoded oap-mainapp not available';
});

test('reference firmware: a local-only app whose restart fails is tried 5 times', () => {
    const root = firmwareDir();
    return root ? failedRestartTriedFiveTimes(crashHandler, root, patcher.PATCH_SETS) : 'skipped: decoded oap-mainapp not available';
});

test('reference firmware: a local-only app stays so through a failed read, and shutdown deaths do not count', () => {
    const root = firmwareDir();
    return root ? staysLocalOnly(crashHandler, root, patcher.PATCH_SETS) : 'skipped: decoded oap-mainapp not available';
});

function firmware820Dir() {
    const dir = process.env.FIRMWARE_MAINAPP_8_2_0_DIR;
    return dir && fs.existsSync(path.join(dir, 'src', 'main.js')) ? dir : null;
}

test('MainApp 8.2.0: a local-only app is only restarted, a stock app keeps its recovery', () => {
    const root = firmware820Dir();
    return root ? onlyRestarted(root, patcher.PATCH_SETS_8_2_0,
        ['start', 'start', 'uninstall', 'install', 'start', 'disable', 'report'], 8) :
        'skipped: decoded oap-mainapp 8.2.0 not available';
});

test('MainApp 8.2.0: a local-only app whose restart fails is tried 5 times', () => {
    const root = firmware820Dir();
    return root ? failedRestartTriedFiveTimes(crashHandler, root, patcher.PATCH_SETS_8_2_0) : 'skipped: decoded oap-mainapp 8.2.0 not available';
});

test('MainApp 8.2.0: a local-only app stays so through a failed read, and shutdown deaths do not count', () => {
    const root = firmware820Dir();
    return root ? staysLocalOnly(crashHandler, root, patcher.PATCH_SETS_8_2_0) : 'skipped: decoded oap-mainapp 8.2.0 not available';
});

/* MainApp-21's CorruptAppsHandler module (its browserify module, patched),
 * run against fake collaborators as crashHandler runs iDrive 7's. A crash
 * goes the way AppLauncher reports one: the app is held unstartable
 * (NOT_IN_CORRUPT_APPS_HANDLING false), then terminated reaches the
 * handler. The forced update ('update') and the 48 h reset timer are
 * recorded, not waited for. */
function crashHandler21(root, apps, localOnly) {
    const stock = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
    const release = patcher.UNITS.ID8.mainapps.filter((m) => patcher.classify(stock, m.sets.current.main) === 'unpatched')[0];
    const main = patcher.applyPatches(stock, (release ? release.sets.current : patcher.PATCH_SETS_21).main);
    const at = main.indexOf('let CorruptAppsHandler=class');
    const start = main.lastIndexOf('function(require,module,exports){', at) + 'function(require,module,exports){'.length;
    const source = main.slice(start, main.indexOf('\n},{', at));
    const events = [];
    const clock = { now: 1e12 };
    const state = { unreadable: false, shuttingDown: false };
    const log = (kind) => (id) => { events.push([kind, id]); return Promise.resolve(); };
    const fakeFs = overrideFs(localOnly, state);
    const logger = { info() {}, debug() {}, error() {}, warn(m) { events.push(['warn', m.split(' ')[1], m]); } };
    const decorator = () => () => undefined;
    const modules = {
        events: require('events'),
        util: require('util'),
        fs: fakeFs,
        inversify: { inject: decorator, injectable: decorator, named: decorator },
        'lodash/defaults': (o, d) => { Object.keys(d).forEach((k) => { if (o[k] === undefined) o[k] = d[k]; }); return o; },
        'lodash/forIn': (o, f) => Object.keys(o).forEach((k) => f(o[k], k)),
        'oap-sdk/src/analytics/AnalyticsServiceBuilders': { buildAnalyticsService: () => ({
            sendPlatformEvent: (e) => events.push(['analytics', e.payload.appName]) }) },
        'oap-sdk/src/analytics/interface/analyticsservice': {
            AnalyticsPlatformEventType: { APP_CRASH: 'APP_CRASH' }, AnalyticsPlatformLogLevel: { ERROR: 'ERROR' } },
        'oap-sdk/src/config/config': { get: (k) => (k === 'corruptAppsHandler.waitForAppStartable' ? 0 : 172800000) },
        'oap-sdk/src/errors/OAPError': Error,
        'oap-sdk/src/internal/StartReason': { CONFIG_STATE: 'CONFIG_STATE' },
        'oap-sdk/src/logging/logging': { getLogger: () => logger, logMarker() {} },
        'oap-sdk/src/utils/getVin': () => Promise.resolve('VIN'),
        semver: { gt: () => false },
        './AppFolderControl': {}, './AppManagementController': {}, './AppRegistry': {},
        './AppRuntime/AppStartQueue': {}, './AppRuntime/AppsRuntimeController': {}, './BackendTransport': {},
        './StartableCouncil': { NOT_CORRUPTED: 'NOT_CORRUPTED', NOT_IN_CORRUPT_APPS_HANDLING: 'NOT_IN_CORRUPT_APPS_HANDLING' },
        './event/EventBroker': { EventBroker: {} },
        './inversify/types': { TYPES: {}, NAMES: {} }
    };
    const registry = {};
    Object.keys(apps).forEach((id) => {
        registry[id] = {
            getAppId: () => id, getSettings: () => ({ version: '1.0.0' }), getUserId: () => Promise.resolve(id),
            unregisterAllParticipantIds: () => Promise.resolve(), isHeadUnitShuttingDown: () => state.shuttingDown,
            council: {}, updateStartableCouncil(k, v) { this.council[k] = v; },
            isStartable() { return Object.keys(this.council).every((k) => this.council[k]); },
            getLastStartArguments: () => [], getStartReason: () => 'AUTOSTART', getUpdateMechanism: () => 'PLATFORM',
            getAppVariant: () => undefined, on() {}, addListener() {}, removeListener() {},
            disableAllEntryPoints: () => log('disable')(id),
            // 9.2.15 restarts the app itself, 9.3.4 through the start queue
            start: () => { events.push(['start', id]); return apps[id].start(); }, stop: () => Promise.resolve(),
            appControl: { appEvents: { restoreEntryPoints: { next: () => events.push(['restore', id]) } } }
        };
    });
    const module = { exports: {} };
    const sandbox = { require: (name) => {
        assert.ok(name in modules, 'module requires ' + name);
        return modules[name];
    }, module, exports: module.exports, Date: { now: () => clock.now }, Promise, Object, Array, JSON, String,
    Reflect: {}, console,
    setTimeout: (fn, ms) => (ms > 60000 ? (events.push(['timer', ms]), 0) : setTimeout(fn, ms)), clearTimeout() {} };
    sandbox.global = sandbox;
    vm.runInNewContext('(function(){' + source + '\n}).call(this)', sandbox);
    const Handler = module.exports;
    const handler = new Handler();
    Object.assign(handler, {
        backendTransport: { reportCorruptApp: log('report') },
        appFolderControl: { removeAppPersonalDataFolder: log('wipe'), removeAppDataFolder: log('wipe'),
            removeAppShareFolder: log('wipe'), removeAppKeyValueStorageFolder: log('wipe'),
            createAppDataFolder: log('create'), initializeAppSharedFolders: log('create'),
            createAppKeyValueStorageFolder: log('create') },
        appManager: { update: log('update') },
        appRegistry: { getAll: () => Object.keys(registry).map((id) => registry[id]), on() {},
            getById: (id) => registry[id] },
        appsRuntimeController: { updateEntryPointStartArguments: (id, args) => args },
        appStartQueue: { queuedAppStart: (app) => { events.push(['start', app.getAppId()]);
            return apps[app.getAppId()].start(); } },
        provisioningBroker: { callMethod: () => ({ app_management: {} }) },
        initTimeout: 10000
    });
    const crash = (id) => {
        registry[id].updateStartableCouncil('NOT_IN_CORRUPT_APPS_HANDLING', false);
        return handler.handleAppTerminated(registry[id]);
    };
    const kinds = (id) => events.filter((e) => e[1] === id).map((e) => e[0]);
    return { events, clock, state, crash, kinds, registry, handler, mainapp: release ? release.version : null };
}

function firmware21Dir() {
    const dir = process.env.FIRMWARE_MAINAPP21_DIR;
    return dir && fs.existsSync(path.join(dir, 'src', 'main.js')) ? dir : undefined;
}

test('on iDrive 8 MainApp-21 is never to be bounced: nextStart instead of changed and restartNeeded', () => {
    withReleaseBundles('ID8', patcher.PATCH_SETS_21, ({ dir, paths }) => {
        const running = fakeProc(dir, 60, MAINAPP21_PRELOAD);
        let r = patcher.run('apply', paths, quiet, running, null, 'ID8');
        assert.strictEqual(r.code, 0);
        assert.strictEqual(r.written, true);
        assert.strictEqual(fs.readFileSync(paths.main, 'utf8').indexOf('global.__mguLocalOnly=') >= 0, true);
        assert.deepStrictEqual([r.result.changed, r.result.restartNeeded, r.result.nextStart], [false, false, true]);
        r = patcher.run('check', paths, quiet, running, null, 'ID8');
        assert.deepStrictEqual([r.result.restartNeeded, r.result.nextStart], [false, true]);
        r = patcher.run('revert', paths, quiet, running, null, 'ID8');
        assert.deepStrictEqual([r.written, r.result.changed, r.result.nextStart], [true, false, true]);
        assert.strictEqual(patcher.run('apply', paths, quiet, path.join(dir, 'none'), null, 'ID8').result.nextStart, false);
    });
});

test('MainApp-21: a local-only app is only restarted, a stock app keeps its recovery', () => {
    const root = firmware21Dir();
    if (!root) {
        return 'skipped: decoded MainApp-21 not available';
    }
    const ok = () => Promise.resolve();
    const h = crashHandler21(root, { ours: { start: ok }, stock: { start: ok } }, ['ours']);
    return crashes(h, 'ours', 5).then(() => crashes(h, 'stock', 4)).then(() => {
        assert.deepStrictEqual(h.kinds('ours'), ['start', 'start', 'start', 'start', 'start']);
        assert.strictEqual(h.registry.ours.isStartable(), true);
        assert.strictEqual(h.handler.getRecoveryAttempt('ours'), 0);
        // the stock ladder: restart; forced update (its second rung refuses); data wipe; disable and report
        const stock = h.kinds('stock');
        assert.deepStrictEqual(stock.filter((k) => k !== 'wipe' && k !== 'create'), [
            'analytics', 'start', 'analytics', 'analytics', 'update', 'start', 'analytics', 'start',
            'analytics', 'disable', 'report']);
        // 9.2.15 wipes the data again when it gives the app up
        assert.strictEqual(stock.filter((k) => k === 'wipe').length, h.mainapp === '9.2.15' ? 8 : 4);
        assert.strictEqual(h.registry.stock.isStartable(), false);
        return h.crash('ours');
    }).then(() => {
        assert.strictEqual(h.kinds('ours').filter((k) => k === 'start').length, 5);
        assert.deepStrictEqual(h.events.filter((e) => e[0] === 'warn').map((e) => e[2]), [
            'CorruptAppsHandler::tryRecoverApp ours is local-only and was restarted 5 times in 10 minutes; ' +
            'left stopped until it is started again.']);
        assert.strictEqual(h.registry.ours.isStartable(), true);
        // The 48 h reset rehabilitates the stock app; the local-only window stays.
        h.handler.resetRecoveryAttemptsSinceCorruption();
        return new Promise((resolve) => setTimeout(resolve, 10));
    }).then(() => {
        // 9.2.15's reset leaves a given-up stock app as it is
        if (h.mainapp !== '9.2.15') {
            assert.strictEqual(h.registry.stock.isStartable(), true);
            assert.deepStrictEqual(h.kinds('stock').slice(-1), ['restore']);
        }
        return h.crash('ours');
    }).then(() => {
        assert.strictEqual(h.kinds('ours').filter((k) => k === 'start').length, 5);
        h.clock.now += 10 * 60 * 1000;
        return h.crash('ours');
    }).then(() => {
        assert.strictEqual(h.kinds('ours').filter((k) => k === 'start').length, 6);
        assert.deepStrictEqual(h.kinds('ours').filter((k) => k !== 'start' && k !== 'warn'), []);
    });
});

test('MainApp-21: a local-only app whose restart fails is tried 5 times', () => {
    const root = firmware21Dir();
    if (!root) {
        return 'skipped: decoded MainApp-21 not available';
    }
    return failedRestartTriedFiveTimes(crashHandler21, root);
});

test('MainApp-21: a local-only app stays so through a failed read, and shutdown deaths do not count', () => {
    const root = firmware21Dir();
    if (!root) {
        return 'skipped: decoded MainApp-21 not available';
    }
    return staysLocalOnly(crashHandler21, root);
});

function singleGlobalHelper(text) {
    assert.ok(text.indexOf('global.__mguLocalOnly=global.__mguLocalOnly||') >= 0,
        'bundle must lazily initialize global.__mguLocalOnly');
}

test('MainApp-21 reference bundles patch, parse and revert exactly', () => {
    const root = process.env.FIRMWARE_MAINAPP21_DIR;
    if (!root || !fs.existsSync(path.join(root, 'src', 'main.js'))) {
        return 'skipped: decoded MainApp-21 not available';
    }
    const dir = tmpdir();
    try {
        const paths = { main: path.join(dir, 'main.js'), appmanagement: path.join(dir, 'AppManagement.js') };
        const stock = {
            main: fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8'),
            appmanagement: fs.readFileSync(path.join(root, 'src', 'AppManagement', 'AppManagement.js'), 'utf8')
        };
        // FIRMWARE_MAINAPP21_DIR may hold any MainApp-21 release app-privacy knows
        const release = patcher.UNITS.ID8.mainapps.filter((m) => sha256(stock.main) === m.known.main)[0];
        assert.ok(release, 'MainApp-21 bundles of no known release');
        const expected175 = { '9.3.4': PATCHED_21_1_7_5_SHA256, '9.2.15': PATCHED_21_9_2_15_1_7_5_SHA256 }[release.version];
        Object.keys(paths).forEach((kind) => {
            fs.writeFileSync(paths[kind], stock[kind]);
            const patched = patcher.applyPatches(stock[kind], release.sets.current[kind]);
            const earlier175 = release.sets.earlier.filter((e) => e.version === '1.7.5')[0];
            assert.strictEqual(sha256(patcher.applyPatches(stock[kind], earlier175[kind])),
                expected175[kind], kind + ': 1.7.5 edits differ from released');
            singleGlobalHelper(patched);
        });
        const args = ['--unit', 'ID8', '--main', paths.main, '--appmanagement', paths.appmanagement];
        let r = runTool(['check', '--json'].concat(args));
        assert.strictEqual(r.code, 1, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, release.version);
        lastJson(r.stdout).files.forEach((f) => assert.strictEqual(f.reference, true));
        assert.strictEqual(runTool(['check'].concat(args.slice(2))).code, 2, 'iDrive 7\'s edits must not fit');
        r = runTool(['apply'].concat(args));
        assert.strictEqual(r.code, 0, r.stdout);
        Object.keys(paths).forEach((kind) => {
            assertPatchedFile(paths[kind], stock[kind], release.sets.current[kind]);
            const check = childProcess.spawnSync(process.execPath, ['--check', paths[kind]], { encoding: 'utf8' });
            assert.strictEqual(check.status, 0, check.stderr);
        });
        assert.strictEqual(runTool(['revert'].concat(args)).code, 0);
        Object.keys(paths).forEach((kind) => assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]));
    } finally {
        rmrf(dir);
    }
    return null;
});

/* A decoded iDrive 7 MainApp release's bundles take its edits, parse and revert exactly. */
function releaseFirmware(root, version, sets) {
    if (!root || !fs.existsSync(path.join(root, 'src'))) {
        return 'skipped: decoded oap-mainapp ' + version + ' not available';
    }
    const dir = tmpdir();
    try {
        const paths = { main: path.join(dir, 'main.js'), appmanagement: path.join(dir, 'AppManagement.js') };
        const stockPaths = patcher.resolveBundlePaths({
            main: path.join(root, 'src', 'main.js'),
            appmanagement: path.join(root, 'src', 'AppManagement', 'AppManagement.js')
        });
        const stock = {
            main: fs.readFileSync(stockPaths.main, 'utf8'),
            appmanagement: fs.readFileSync(stockPaths.appmanagement, 'utf8')
        };
        Object.keys(paths).forEach((kind) => {
            fs.writeFileSync(paths[kind], stock[kind]);
            const patched = patcher.applyPatches(stock[kind], sets[kind]);
            singleGlobalHelper(patched);
        });
        const args = ['--json', '--unit', 'ID7', '--main', paths.main, '--appmanagement', paths.appmanagement];
        let r = runTool(['check'].concat(args));
        assert.strictEqual(r.code, 1, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, version);
        lastJson(r.stdout).files.forEach((f) => assert.strictEqual(f.reference, true));
        r = runTool(['apply'].concat(args));
        assert.strictEqual(r.code, 0, r.stdout);
        Object.keys(paths).forEach((kind) => {
            assertPatchedFile(paths[kind], stock[kind], sets[kind]);
            const check = childProcess.spawnSync(process.execPath, ['--check', paths[kind]], { encoding: 'utf8' });
            assert.strictEqual(check.status, 0, check.stderr);
        });
        assert.strictEqual(runTool(['revert'].concat(args)).code, 0);
        Object.keys(paths).forEach((kind) => assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]));
    } finally {
        rmrf(dir);
    }
    return null;
}

test('MainApp 8.1.1 bundles patch, parse and revert exactly', () =>
    releaseFirmware(process.env.FIRMWARE_MAINAPP_8_1_1_DIR, '8.1.1', patcher.PATCH_SETS_8_1_1));

test('MainApp 8.2.10 bundles patch, parse and revert exactly', () =>
    releaseFirmware(process.env.FIRMWARE_MAINAPP_8_2_10_DIR, '8.2.10', patcher.PATCH_SETS_8_2_10));

test('MainApp 8.2.0 bundles patch, parse and revert exactly', () =>
    releaseFirmware(process.env.FIRMWARE_MAINAPP_8_2_0_DIR, '8.2.0', patcher.PATCH_SETS_8_2_0));

test('MainApp 6.5.5 bundles patch, parse and revert exactly', () =>
    releaseFirmware(process.env.FIRMWARE_MAINAPP_6_5_5_DIR, '6.5.5', patcher.PATCH_SETS_8_1_1));

test('MainApp 6.4.8 bundles patch, parse and revert exactly', () =>
    releaseFirmware(process.env.FIRMWARE_MAINAPP_6_4_8_DIR, '6.4.8', patcher.PATCH_SETS_6_4_8));

/* ---- required and optional edits, the record -------------------------- */

// Each unit's MainApp releases, with the edits our apps need there.
// MainApp's own fixes: optional, in no predicate copy's care.
const FIX_IDS = ['atomic-registry-write', 'pkg-folder-retry', 'fresh-install-cleanup'];

const RELEASES = [
    ['ID7', '8.3.2', () => patcher.PATCH_SETS, ['crash-gate', 'crash-count', 'package-source', 'keychain-time']],
    ['ID7', '8.2.10', () => patcher.PATCH_SETS_8_2_10, ['crash-gate', 'crash-count', 'package-source', 'keychain-time']],
    ['ID7', '8.2.0', () => patcher.PATCH_SETS_8_2_0, ['crash-gate', 'crash-count', 'package-source', 'keychain-time']],
    ['ID7', '8.1.1', () => patcher.PATCH_SETS_8_1_1, ['crash-gate', 'crash-count', 'package-source', 'keychain-time']],
    ['ID7', '6.4.8', () => patcher.PATCH_SETS_6_4_8, ['crash-gate', 'crash-count', 'package-source', 'keychain-time']],
    ['ID8', '9.3.4', () => patcher.PATCH_SETS_21, ['crash-gate', 'crash-count', 'package-source']],
    ['ID8', '9.2.15', () => patcher.PATCH_SETS_21_9_2_15, ['crash-gate', 'crash-count', 'package-source']]
];

function infoOf(p) {
    return patcher.EDIT_INFO.get(p);
}

function anchorOf(sets, id) {
    let found = null;
    Object.keys(sets).forEach((kind) => sets[kind].forEach((p) => {
        if (infoOf(p).id === id) {
            found = { kind, patch: p };
        }
    }));
    assert.ok(found, id);
    return found;
}

/* Synthetic bundles of a release's anchors laid out as MainApp is
 * (<root>/package.json, <root>/src/...), with a record file beside them. */
function withMainapp(unit, sets, version, fn) {
    const dir = tmpdir();
    const root = path.join(dir, 'oap-mainapp');
    const paths = { main: path.join(root, 'src', 'main.js'),
        appmanagement: path.join(root, 'src', 'AppManagement', 'AppManagement.js') };
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(root, 'src'));
    fs.mkdirSync(path.join(root, 'src', 'AppManagement'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'oap-mainapp', version }));
    Object.keys(paths).forEach((kind) => fs.writeFileSync(paths[kind], syntheticBundle(sets[kind])));
    const record = path.join(dir, 'edit-record.json');
    const args = (command) => [command, '--json', '--unit', unit, '--main', paths.main,
        '--appmanagement', paths.appmanagement, '--record', record];
    const read = (kind) => fs.readFileSync(paths[kind], 'utf8');
    const edit = (kind, from, to) => fs.writeFileSync(paths[kind], read(kind).split(from).join(to));
    try {
        fn({ dir, paths, args, read, edit, record, readRecord: () => JSON.parse(fs.readFileSync(record, 'utf8')) });
    } finally {
        rmrf(dir);
    }
}

function resultOf(json, id) {
    return json.edits.filter((e) => e.id === id)[0];
}

test('every edit has an id, a title and its predicate copy in its own file', () => {
    const all = [];
    Object.keys(patcher.UNITS).forEach((unit) => patcher.UNITS[unit].mainapps.forEach((m) =>
        all.push([unit, m.version, () => m.sets.current])));
    assert.ok(all.length >= RELEASES.length);
    all.forEach((release) => {
        const sets = release[2]();
        const ids = [];
        Object.keys(sets).forEach((kind) => sets[kind].forEach((p) => {
            const info = infoOf(p);
            assert.ok(info, release[1] + ' ' + kind + ': ' + p[0]);
            if (info.id.indexOf('helper:') === 0) {
                assert.strictEqual(info.helper, null);
                assert.strictEqual(p[1].indexOf('global.__mguLocalOnly='), 0);
            } else if (info.helper === null) {
                // MainApp's own fixes call no predicate
                assert.ok(patcher.EDIT_TITLES[info.id], info.id);
                assert.strictEqual(p[1].indexOf('__mguLocalOnly'), -1, info.id);
            } else {
                assert.ok(patcher.EDIT_TITLES[info.id], info.id);
                assert.ok(sets[kind].some((h) => infoOf(h).id === info.helper), release[1] + ' ' + info.id);
            }
            ids.push(kind + ':' + info.id);
        }));
        assert.strictEqual(new Set(ids).size, ids.length, release[1] + ': ids are unique in each file');
        // every predicate copy has a caller
        ids.map((id) => id.slice(id.indexOf(':') + 1)).filter((id) => id.indexOf('helper:') === 0)
            .forEach((h) => assert.ok(Object.keys(sets).some((kind) =>
                sets[kind].some((p) => infoOf(p).helper === h)), release[1] + ' ' + h));
    });
});

test('required edits: the crash recovery, the package source and (iDrive 7) the keychain time limit', () => {
    assert.deepStrictEqual(patcher.REQUIRED_EDITS.slice().sort(),
        ['crash-count', 'crash-gate', 'keychain-time', 'package-source']);
    RELEASES.forEach((release) => withMainapp(release[0], release[2](), release[1], (b) => {
        const json = lastJson(runTool(b.args('check')).stdout);
        assert.deepStrictEqual(json.edits.filter((e) => e.required && e.id.indexOf('helper:') < 0).map((e) => e.id).sort(),
            release[3].slice().sort(), release[1]);
        // a predicate copy is required when a required edit calls it
        json.edits.filter((e) => e.id.indexOf('helper:') === 0).forEach((h) => {
            const callers = [].concat.apply([], Object.keys(release[2]()).map((kind) => release[2]()[kind]))
                .filter((p) => infoOf(p).helper === h.id).map((p) => infoOf(p).id);
            assert.strictEqual(h.required, callers.some((id) => release[3].indexOf(id) >= 0), release[1] + ' ' + h.id);
        });
    }));
});

test('an optional anchor with no occurrence is skipped and the rest applied, on every release', () => {
    RELEASES.forEach((release) => {
        const sets = release[2]();
        const optional = [].concat.apply([], Object.keys(sets).map((kind) => sets[kind].map((p) => ({ kind, patch: p }))))
            .filter((site) => infoOf(site.patch).id.indexOf('helper:') < 0 && release[3].indexOf(infoOf(site.patch).id) < 0);
        optional.forEach((site) => withMainapp(release[0], sets, release[1], (b) => {
            const id = infoOf(site.patch).id;
            const own = (json) => json.edits.filter((e) => e.id === id && e.file === site.kind)[0];
            const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
            b.edit(site.kind, site.patch[0], 'gone()');
            const firmware = b.read(site.kind);
            let r = runTool(b.args('apply'));
            assert.strictEqual(r.code, 0, release[1] + ' ' + id + ': ' + r.stdout);
            let json = lastJson(r.stdout);
            assert.strictEqual(json.state, 'patched');
            // without its sweep anchor an 8.2.10 bundle fits 8.3.2's edits as
            // well, the same ones; the newer release is named
            assert.strictEqual(json.mainapp, release[1] === '8.2.10' && id === 'update-availability-sweep' ? '8.3.2' : release[1]);
            const skipped = patcher.UPDATE_EDITS.indexOf(site.patch) >= 0 ?
                patcher.UPDATE_EDITS.map(p => infoOf(p).id) : [id];
            assert.deepStrictEqual(json.skipped, skipped);
            assert.strictEqual(own(json).result, 'skipped-not-found');
            assert.strictEqual(own(json).found, 0);
            json.edits.filter((e) => skipped.indexOf(e.id) < 0 && e.id.indexOf('helper:') < 0)
                .forEach((e) => assert.strictEqual(e.result, 'applied', release[1] + ' ' + e.id));
            // check agrees and apply again changes nothing
            r = runTool(b.args('check'));
            assert.strictEqual(r.code, 0, r.stdout);
            assert.deepStrictEqual(lastJson(r.stdout).skipped, skipped);
            const patched = b.read(site.kind);
            r = runTool(b.args('apply'));
            assert.strictEqual(lastJson(r.stdout).changed, false);
            assert.strictEqual(b.read(site.kind), patched);
            assert.strictEqual(patcher.removePatches(patched, sets[site.kind]), firmware);
            // revert removes exactly what was applied
            r = runTool(b.args('revert'));
            assert.strictEqual(r.code, 0, r.stdout);
            assert.strictEqual(b.read(site.kind), firmware);
            const other = site.kind === 'main' ? 'appmanagement' : 'main';
            assert.strictEqual(b.read(other), stock[other]);
            assert.strictEqual(runTool(b.args('revert')).code, 0);
            assert.strictEqual(b.read(site.kind), firmware);
        }));
    });
});

test('a required anchor with no occurrence refuses everything, on every release', () => {
    RELEASES.forEach((release) => release[3].forEach((id) => withMainapp(release[0], release[2](), release[1], (b) => {
        const site = anchorOf(release[2](), id);
        b.edit(site.kind, site.patch[0], 'gone()');
        const before = { main: b.read('main'), appmanagement: b.read('appmanagement') };
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 2, release[1] + ' ' + id + ': ' + r.stdout);
        const json = lastJson(r.stdout);
        assert.strictEqual(json.state, 'mismatch');
        assert.strictEqual(json.mainapp, null);
        assert.deepStrictEqual(before, { main: b.read('main'), appmanagement: b.read('appmanagement') });
        assert.strictEqual(runTool(b.args('check')).code, 2);
        assert.strictEqual(runTool(b.args('boot')).code, 0);
        assert.deepStrictEqual(before, { main: b.read('main'), appmanagement: b.read('appmanagement') });
    })));
});

test('more occurrences than expected, or fewer but some, refuse everything', () => {
    // anchors every release of the unit shares: no release's edits fit
    [['ID7', patcher.PATCH_SETS, '8.3.2', 'backend-inventory'], ['ID7', patcher.PATCH_SETS, '8.3.2', 'package-source'],
        ['ID8', patcher.PATCH_SETS_21, '9.3.4', 'analytics-start'], ['ID8', patcher.PATCH_SETS_21, '9.3.4', 'package-source']]
        .forEach((c) => withMainapp(c[0], c[1], c[2], (b) => {
            const site = anchorOf(c[1], c[3]);
            fs.appendFileSync(b.paths[site.kind], '\nextra();' + site.patch[0]);
            const before = b.read(site.kind);
            let r = runTool(b.args('apply'));
            assert.strictEqual(r.code, 2, c[3] + ': ' + r.stdout);
            assert.strictEqual(resultOf(lastJson(r.stdout), c[3]).result, 'refused-ambiguous');
            assert.strictEqual(b.read(site.kind), before);
            assert.ok(lastJson(r.stdout).files.some((f) => f.problems.some((p) => p.indexOf(c[3]) >= 0)));
            r = runTool(b.args('check'));
            assert.strictEqual(r.code, 2);
        }));
    // one release's anchor doubled where another release's edit for the
    // same site is not found: refused all the same
    withMainapp('ID7', patcher.PATCH_SETS, '8.3.2', (b) => {
        const site = anchorOf(patcher.PATCH_SETS, 'update-availability-sweep');
        fs.appendFileSync(b.paths.main, '\nextra();' + site.patch[0]);
        const before = b.read('main');
        let r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 2, r.stdout);
        const json = lastJson(r.stdout);
        assert.strictEqual(json.mainapp, null);
        assert.deepStrictEqual([resultOf(json, 'update-availability-sweep').result, resultOf(json, 'update-availability-sweep').found],
            ['refused-ambiguous', 2]);
        assert.strictEqual(b.read('main'), before);
        assert.strictEqual(runTool(b.args('check')).code, 2);
        // revert needs only the edits to come off
        assert.strictEqual(runTool(b.args('revert')).code, 0);
    });
    // an anchor expected twice and found once
    withMainapp('ID7', patcher.PATCH_SETS, '8.3.2', (b) => {
        const site = anchorOf(patcher.PATCH_SETS, 'diag-app-list');
        b.edit('main', 'filler' + patcher.PATCH_SETS.main.indexOf(site.patch) + '(1);\n' + site.patch[0],
            'filler(1);\nother();');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 2, r.stdout);
        assert.strictEqual(resultOf(lastJson(r.stdout), 'diag-app-list').result, 'refused-ambiguous');
    });
});

test('a predicate copy goes in only with an edit that calls it', () => {
    // every caller of ID8 AppManagement.js's helper missing: the helper is left out
    withMainapp('ID8', patcher.PATCH_SETS_21, '9.3.4', (b) => {
        b.edit('appmanagement', anchorOf(patcher.PATCH_SETS_21, 'corrupt-package-report').patch[0], 'gone()');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        const json = lastJson(r.stdout);
        assert.strictEqual(resultOf(json, 'helper:AppManager').result, 'not-applicable');
        assert.deepStrictEqual(json.skipped, ['corrupt-package-report']);
        assert.strictEqual(b.read('appmanagement').indexOf('global.__mguLocalOnly='), -1);
        assert.strictEqual(runTool(b.args('check')).code, 0);
    });
    // an optional helper's anchor missing: its optional caller is skipped with it
    withMainapp('ID8', patcher.PATCH_SETS_21, '9.3.4', (b) => {
        b.edit('appmanagement', 'class AppManager{', 'class Renamed{');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        const json = lastJson(r.stdout);
        assert.strictEqual(resultOf(json, 'helper:AppManager').result, 'skipped-not-found');
        assert.strictEqual(resultOf(json, 'corrupt-package-report').result, 'skipped-not-found');
        assert.strictEqual(resultOf(json, 'corrupt-package-report').found, 1);
        assert.deepStrictEqual(json.skipped, ['corrupt-package-report']);
        assert.ok(b.read('appmanagement').indexOf('vin=>{this.backendTransport.reportCorruptApp(') >= 0);
    });
    // a copy a required edit calls: refused
    [['ID7', patcher.PATCH_SETS, '8.3.2', 'appmanagement', 'class AppManager{'],
        ['ID8', patcher.PATCH_SETS_21, '9.3.4', 'main', 'let CorruptAppsHandler=class']].forEach((c) =>
        withMainapp(c[0], c[1], c[2], (b) => {
            b.edit(c[3], c[4], 'class Renamed{');
            const r = runTool(b.args('apply'));
            assert.strictEqual(r.code, 2, r.stdout);
            assert.ok(lastJson(r.stdout).edits.some((e) => e.id.indexOf('helper:') === 0 &&
                e.result === 'refused-not-found' && e.required));
        }));
});

test('an optional site taken by another change reads as missing; a site keeping the predicate is refused', () =>
    withMainapp('ID7', patcher.PATCH_SETS, '8.3.2', (b) => {
        assert.strictEqual(runTool(b.args('apply')).code, 0);
        b.edit('main', 'installedApps=this._appRegistry.getAll().filter(app=>!global.__mguLocalOnly(app.getAppId()));',
            'installedApps=this._appRegistry.getAll().filter(Boolean);');
        let r = runTool(b.args('check'));
        assert.strictEqual(r.code, 0, r.stdout);
        assert.deepStrictEqual(lastJson(r.stdout).skipped, ['backend-inventory']);
        b.edit('main', 'getAllAppIds().filter(appId=>!global.__mguLocalOnly(appId)),resultArgs=',
            'getAllAppIds().filter(id=>!global.__mguLocalOnly(id)),resultArgs=');
        const altered = b.read('main');
        r = runTool(b.args('revert'));
        assert.strictEqual(r.code, 2, r.stdout);
        assert.strictEqual(b.read('main'), altered);
    }));

test('an edit without an id is required and keeps every predicate copy of its file', () => {
    const extra = ['untaggedSite();', 'untaggedSite()&&global.__mguLocalOnly(x);', 1];
    const sets = { main: patcher.PATCH_SETS_21.main, appmanagement: patcher.PATCH_SETS_21.appmanagement.concat([extra]) };
    withMainapp('ID8', sets, '9.3.4', (b) => {
        b.edit('appmanagement', anchorOf(patcher.PATCH_SETS_21, 'corrupt-package-report').patch[0], 'gone()');
        const both = { current: sets, earlier: [] };
        let r = patcher.run('apply', b.paths, quiet, NO_PROC, both, 'ID8');
        assert.strictEqual(r.code, 0, JSON.stringify(r.result));
        assert.strictEqual(resultOf(r.result, 'helper:AppManager').result, 'applied');
        assert.ok(r.result.edits.some((e) => e.id.indexOf('untagged:') === 0 && e.required && e.result === 'applied'));
        assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC, both, 'ID8').code, 0);
        b.edit('appmanagement', 'untaggedSite();', 'other();');
        r = patcher.run('apply', b.paths, quiet, NO_PROC, both, 'ID8');
        assert.strictEqual(r.code, 2);
    });
});

test('a MainApp release this tool does not know takes the newest edits that fit it', () => {
    // 8.2.10-like: 8.3.2's anchors without the update-availability sweep
    withMainapp('ID7', patcher.PATCH_SETS, '8.2.10-pr-1.1', (b) => {
        b.edit('main', 'this.appRegistry.getAll(),app=>{const appId', 'this.appRegistry.all(),app=>{const appId');
        let r = runTool(b.args('check'));
        assert.strictEqual(r.code, 1, r.stdout);
        let json = lastJson(r.stdout);
        assert.strictEqual(json.mainapp, '8.3.2');
        assert.strictEqual(json.mainappVersion, '8.2.10-pr-1.1');
        json.files.forEach((f) => assert.strictEqual(f.reference, false));
        r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        json = lastJson(r.stdout);
        assert.deepStrictEqual(json.skipped, ['update-availability-sweep']);
        assert.strictEqual(json.state, 'patched');
    });
    // a 9.2.15 bundle fits 9.2.15's edits whole and 9.3.4's not at all
    withMainapp('ID8', patcher.PATCH_SETS_21_9_2_15, '9.2.16', (b) => {
        const json = lastJson(runTool(b.args('apply')).stdout);
        assert.strictEqual(json.mainapp, '9.2.15');
        assert.deepStrictEqual(json.skipped, []);
    });
    // an unknown iDrive 8 release: 9.3.4's edits without the APP_START/APP_STOP events
    withMainapp('ID8', patcher.PATCH_SETS_21, '9.4.0', (b) => {
        b.edit('main', 'sendStopEvent(payload){', 'stop(payload){');
        b.edit('main', 'sendStartEvent(payload){', 'start(payload){');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        const json = lastJson(r.stdout);
        assert.strictEqual(json.mainapp, '9.3.4');
        assert.deepStrictEqual(json.skipped, ['analytics-stop', 'analytics-start']);
    });
    // nothing fits: refused, no release named
    withMainapp('ID8', patcher.PATCH_SETS_21, '9.4.0', (b) => {
        b.edit('main', 'download(params){', 'fetch(params){');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 2, r.stdout);
        assert.strictEqual(lastJson(r.stdout).mainapp, null);
    });
});

test('the record holds each run\'s result per edit, nothing of the car', () =>
    withMainapp('ID8', patcher.PATCH_SETS_21, '9.3.4-pr-1052.3', (b) => {
        b.edit('main', 'apps:updatedAppsMetadata', 'apps:metadata');
        const stockMain = crypto.createHash('sha256').update(b.read('main')).digest('hex');
        let r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 0, r.stdout);
        const record = b.readRecord();
        assert.deepStrictEqual(Object.keys(record).sort(), ['history', 'latest']);
        assert.strictEqual(record.latest.length, 1);
        const entry = record.latest[0];
        assert.deepStrictEqual(Object.keys(entry).sort(), ['appPrivacy', 'command', 'edits', 'files', 'fingerprint',
            'mainappVersion', 'patchSet', 'state', 'time', 'unit']);
        assert.strictEqual(entry.command, 'apply');
        assert.strictEqual(entry.appPrivacy, patcher.VERSION);
        assert.strictEqual(entry.unit, 'ID8');
        assert.strictEqual(entry.mainappVersion, '9.3.4-pr-1052.3');
        assert.strictEqual(entry.patchSet, '9.3.4');
        assert.strictEqual(entry.state, 'patched');
        assert.ok(!isNaN(Date.parse(entry.time)));
        assert.deepStrictEqual(entry.files.map((f) => [f.kind, f.path]), [['main', b.paths.main],
            ['appmanagement', b.paths.appmanagement]]);
        assert.strictEqual(entry.files[0].stockSha256, stockMain);
        assert.strictEqual(entry.files[0].sha256, crypto.createHash('sha256').update(b.read('main')).digest('hex'));
        const notes = entry.edits.filter((e) => e.id === 'release-notes')[0];
        assert.deepStrictEqual(notes, { id: 'release-notes', title: 'release notes request', file: 'main', required: false,
            result: 'skipped-not-found',
            found: 0, expected: 1, anchor: 'apps:updatedAppsMetadata.map(' });
        const gate = entry.edits.filter((e) => e.id === 'crash-gate')[0];
        assert.strictEqual(gate.result, 'applied');
        assert.strictEqual(gate.required, true);
        entry.edits.forEach((e) => assert.ok(e.anchor.length <= 60));
        assert.deepStrictEqual(record.history.map((h) => [h.command, h.state, h.skipped, h.refused]),
            [['apply', 'patched', ['release-notes'], []]]);
        // the fingerprint is the stock bundles': the same before and after
        r = runTool(b.args('check'));
        assert.strictEqual(r.code, 0);
        const json = lastJson(r.stdout);
        assert.strictEqual(json.fingerprint, entry.fingerprint);
        assert.deepStrictEqual(json.record, b.readRecord());
        assert.strictEqual(json.record.latest.length, 1);
        assert.strictEqual(json.record.latest[0].command, 'check');
        // an unchanged result adds no history line
        assert.strictEqual(json.record.history.length, 1);
        r = runTool(b.args('revert'));
        assert.strictEqual(r.code, 0);
        const after = b.readRecord();
        assert.strictEqual(after.latest[0].fingerprint, entry.fingerprint);
        assert.ok(after.latest[0].edits.every((e) => e.result !== 'applied'));
        assert.deepStrictEqual(after.history.map((h) => h.command), ['apply', 'revert']);
        // nothing that identifies the car: no VIN-like or token-like value
        const text = fs.readFileSync(b.record, 'utf8');
        assert.ok(!/\b[A-HJ-NPR-Z0-9]{17}\b/.test(text.replace(/[0-9a-f]{16,64}/g, '')), text);
        assert.ok(!/vin|token|secret|password/i.test(JSON.stringify(after.latest.map((e) =>
            Object.assign({}, e, { edits: e.edits.map((x) => x.id) })))));
    }));

test('the record keeps the last 8 fingerprints and 20 history lines; a refused run is recorded', () =>
    withMainapp('ID7', patcher.PATCH_SETS, '8.3.2', (b) => {
        for (let i = 0; i < 12; i += 1) {
            fs.appendFileSync(b.paths.main, '\nvariant(' + i + ');');
            assert.strictEqual(runTool(b.args('check')).code, 1);
        }
        let record = b.readRecord();
        assert.strictEqual(record.latest.length, patcher.RECORD_FINGERPRINTS);
        assert.strictEqual(new Set(record.latest.map((e) => e.fingerprint)).size, patcher.RECORD_FINGERPRINTS);
        for (let i = 12; i < 30; i += 1) {
            fs.appendFileSync(b.paths.main, '\nvariant(' + i + ');');
            runTool(b.args('check'));
        }
        record = b.readRecord();
        assert.strictEqual(record.history.length, patcher.RECORD_HISTORY);
        // a refused run is the latest entry
        b.edit('main', anchorOf(patcher.PATCH_SETS, 'crash-gate').patch[0], 'gone()');
        const r = runTool(b.args('apply'));
        assert.strictEqual(r.code, 2);
        record = b.readRecord();
        const last = record.latest[record.latest.length - 1];
        assert.strictEqual(last.state, 'mismatch');
        assert.strictEqual(last.edits.filter((e) => e.id === 'crash-gate')[0].result, 'refused-not-found');
        assert.deepStrictEqual(record.history[record.history.length - 1].refused, ['crash-gate']);
        assert.ok(fs.statSync(b.record).size < 200000);
    }));

test('the record: a corrupt file starts again, an unwritable one changes no exit code, bundles named by path are not recorded', () =>
    withMainapp('ID7', patcher.PATCH_SETS, '8.3.2', (b) => {
        fs.writeFileSync(b.record, '{not json');
        assert.strictEqual(runTool(b.args('check')).code, 1);
        assert.strictEqual(b.readRecord().latest.length, 1);
        const blocked = path.join(b.dir, 'no-such-dir', 'edit-record.json');
        const args = b.args('apply').map((a) => (a === b.record ? blocked : a));
        let r = runTool(args);
        assert.strictEqual(r.code, 0, r.stdout);
        assert.strictEqual(lastJson(r.stdout).state, 'patched');
        r = runTool(['check', '--json', '--main', b.paths.main, '--appmanagement', b.paths.appmanagement]);
        assert.strictEqual(lastJson(r.stdout).record, undefined);
    }));

test('boot applies with the same rules and records the run', () => {
    withMainapp('ID7', patcher.PATCH_SETS_8_1_1, '8.1.1', (b) => {
        b.edit('main', anchorOf(patcher.PATCH_SETS_8_1_1, 'user-update-all').patch[0], 'gone()');
        const r = runTool(b.args('boot').filter((a) => a !== '--json'));
        assert.strictEqual(r.code, 0, r.stdout);
        assert.ok(/app-privacy: patched \(applied\); skipped: user-update-all/.test(r.stdout), r.stdout);
        assert.strictEqual(b.readRecord().latest[0].command, 'boot');
        assert.strictEqual(runTool(b.args('check')).code, 0);
        // bundles as the last patched run recorded them: nothing read beyond their hashes, nothing written
        const boot = () => runTool(b.args('boot').filter((a) => a !== '--json'));
        const recorded = fs.readFileSync(b.record, 'utf8');
        let again = boot();
        assert.ok(/^app-privacy: patched, as recorded; skipped: user-update-all\n$/.test(again.stdout), again.stdout);
        assert.strictEqual(fs.readFileSync(b.record, 'utf8'), recorded);
        // a restored stock bundle is patched again
        const patched = b.read('main');
        fs.writeFileSync(b.paths.main, patcher.removePatches(patched, patcher.PATCH_SETS_8_1_1.main));
        again = boot();
        assert.ok(/app-privacy: patched \(applied\)/.test(again.stdout), again.stdout);
        assert.strictEqual(b.read('main'), patched);
        // a record another release wrote: the full apply
        const rec = b.readRecord();
        rec.latest[rec.latest.length - 1].appPrivacy = '0.0.1';
        fs.writeFileSync(b.record, JSON.stringify(rec));
        again = boot();
        assert.ok(/\napp-privacy: patched; skipped: user-update-all\n$/.test(again.stdout), again.stdout);
        assert.ok(/patched, as recorded/.test(boot().stdout));
    });
    withMainapp('ID8', patcher.PATCH_SETS_21_9_2_15, '9.2.15', (b) => {
        b.edit('main', anchorOf(patcher.PATCH_SETS_21_9_2_15, 'crash-count').patch[0], 'gone()');
        const before = b.read('main');
        const r = runTool(b.args('boot').filter((a) => a !== '--json'));
        assert.strictEqual(r.code, 0, r.stdout);
        assert.ok(/app-privacy: mismatch/.test(r.stdout), r.stdout);
        assert.strictEqual(b.read('main'), before);
        assert.strictEqual(b.readRecord().latest[0].state, 'mismatch');
    });
});

test('the boot unit starts no Node while the boot stamp holds, and boot runs on any change', () => {
    withMainapp('ID7', patcher.PATCH_SETS_8_1_1, '8.1.1', (b) => {
        b.edit('main', anchorOf(patcher.PATCH_SETS_8_1_1, 'user-update-all').patch[0], 'gone()');
        // the installed script beside the record, as on the unit
        fs.symlinkSync(path.dirname(TOOL), path.join(b.dir, 'current'));
        const unit = fs.readFileSync(path.join(__dirname, '..', 'systemd', 'app-privacy.service'), 'utf8')
            .match(/^ExecStart=\/bin\/sh -c '(.*)'$/m)[1].split('/var/opt/app-privacy').join(b.dir);
        // boot as the unit runs it, on the bundles the test names; or a marker for whether it ran
        const boot = [process.execPath, TOOL].concat(b.args('boot').filter((a) => a !== '--json')).join(' ');
        const shell = (as) => childProcess.spawnSync('sh', ['-c', unit.split('/usr/bin/node $D/current/patch_mainapp.js boot')
            .join(as === 'node' ? boot : 'echo NODE-RAN')], { encoding: 'utf8' }).stdout;
        const stamp = path.join(b.dir, patcher.BOOT_STAMP);
        assert.ok(/app-privacy: patched \(applied\)/.test(shell('node')));
        assert.ok(fs.existsSync(stamp));
        assert.strictEqual(shell('echo'), 'app-privacy: patched, as recorded; skipped: user-update-all\n');
        // a restored stock bundle: boot runs and patches it, and the stamp holds again
        const patched = b.read('main');
        fs.writeFileSync(b.paths.main, patcher.removePatches(patched, patcher.PATCH_SETS_8_1_1.main));
        assert.strictEqual(shell('echo'), 'NODE-RAN\n');
        assert.ok(/app-privacy: patched \(applied\)/.test(shell('node')));
        assert.strictEqual(b.read('main'), patched);
        assert.strictEqual(shell('echo'), 'app-privacy: patched, as recorded; skipped: user-update-all\n');
        // another installed script (an update of app-privacy), or no record: boot runs
        const other = path.join(b.dir, 'other');
        fs.mkdirSync(other);
        fs.writeFileSync(path.join(other, 'patch_mainapp.js'), fs.readFileSync(TOOL, 'utf8') + '\n');
        fs.unlinkSync(path.join(b.dir, 'current'));
        fs.symlinkSync(other, path.join(b.dir, 'current'));
        assert.strictEqual(shell('echo'), 'NODE-RAN\n');
        fs.unlinkSync(path.join(b.dir, 'current'));
        fs.symlinkSync(path.dirname(TOOL), path.join(b.dir, 'current'));
        assert.ok(shell('echo').indexOf('as recorded') > 0);
        fs.renameSync(b.record, b.record + '.away');
        assert.strictEqual(shell('echo'), 'NODE-RAN\n');
        fs.renameSync(b.record + '.away', b.record);
        // a record another release's run rewrote: boot runs
        fs.appendFileSync(b.record, ' ');
        assert.strictEqual(shell('echo'), 'NODE-RAN\n');
        assert.ok(/as recorded/.test(shell('node')));
        assert.ok(shell('echo').indexOf('as recorded') > 0);
        // a revert removes the stamp; a bundle that is not patched leaves none
        assert.strictEqual(runTool(b.args('revert')).code, 0);
        assert.ok(!fs.existsSync(stamp));
        assert.strictEqual(shell('echo'), 'NODE-RAN\n');
        // a stamp whose script is not the installed one is never written
        assert.strictEqual(runTool(b.args('apply')).code, 0);
        assert.ok(fs.existsSync(stamp));
        fs.unlinkSync(path.join(b.dir, 'current'));
        fs.symlinkSync(other, path.join(b.dir, 'current'));
        assert.strictEqual(runTool(b.args('check')).code, 0);
        assert.ok(!fs.existsSync(stamp));
    });
});

test('a bundle with all of an earlier release\'s edits is named as patched by it and upgraded', () => withBundles((b) => {
    const set175 = patcher.EARLIER_PATCH_SETS.filter((e) => e.version === '1.7.5')[0];
    const set122 = patcher.EARLIER_PATCH_SETS.filter((e) => e.version === '1.2.2')[0];
    const stockWithAll = syntheticBundle(set175.main);
    const earlier = patcher.applyPatches(stockWithAll, set122.main);
    fs.writeFileSync(b.paths.main, earlier);
    const r = patcher.run('check', b.paths, quiet, NO_PROC);
    assert.strictEqual(r.result.files[0].patchedBy, '1.2.2');
    assert.strictEqual(patcher.run('apply', b.paths, quiet, NO_PROC).code, 0);
    assert.strictEqual(b.read('main'), patcher.applyPatches(stockWithAll, patcher.PATCH_SETS.main));
    assert.strictEqual(patcher.run('revert', b.paths, quiet, NO_PROC).code, 0);
    assert.strictEqual(b.read('main'), stockWithAll);
}));

test('nested anchors apply in order and revert in reverse order for strings and bytes', () => {
    const patches = [['abc', 'bc', 2], ['bc', 'qbc', 2]];
    const stock = 'abc\xffabc';
    const patched = 'qbc\xffqbc';
    assert.strictEqual(patcher.applyPatches(stock, patches), patched);
    assert.strictEqual(patcher.removePatches(patched, patches), stock);
    const bytes = Buffer.from(stock, 'latin1');
    const changed = Buffer.from(patched, 'latin1');
    assert.deepStrictEqual(patcher.applyPatches(bytes, patches), changed);
    assert.deepStrictEqual(patcher.removePatches(changed, patches), bytes);
});

test('each release injects lazily-shared global.__mguLocalOnly per module and reuses one instance regardless of order', () => {
    Object.keys(patcher.UNITS).forEach((unit) => {
        patcher.UNITS[unit].mainapps.forEach((m) => {
            ['main', 'appmanagement'].forEach((kind) => {
                const stock = syntheticBundle(m.sets.current[kind]);
                const patched = patcher.applyPatches(stock, m.sets.current[kind]);
                const expectedHelpers = m.sets.current[kind].filter((p) => p[1].indexOf('global.__mguLocalOnly=') === 0).length;
                assert.strictEqual(patched.split('global.__mguLocalOnly=global.__mguLocalOnly||').length - 1, expectedHelpers,
                    unit + ' ' + m.version + ' ' + kind);
                assert.strictEqual(patcher.removePatches(patched, m.sets.current[kind]), stock);
                // Buffer round-trip via single-pass Buffer.concat
                const patchedBuf = patcher.applyPatches(Buffer.from(stock, 'utf8'), m.sets.current[kind]);
                assert.ok(Buffer.isBuffer(patchedBuf));
                assert.strictEqual(patchedBuf.toString('utf8'), patched);
                assert.strictEqual(patcher.removePatches(patchedBuf, m.sets.current[kind]).toString('utf8'), stock);
            });
        });
    });
    // Running the helper initializer twice in the same global shares the exact same function instance
    const sandbox = { Buffer, require: (name) => ({ fs, zlib }[name]) };
    sandbox.global = sandbox;
    vm.runInNewContext(patcher.HELPER_JS, sandbox);
    const first = sandbox.global.__mguLocalOnly;
    vm.runInNewContext(patcher.HELPER_JS, sandbox);
    assert.strictEqual(sandbox.global.__mguLocalOnly, first);
});

test('1.7.6 and 1.7.5 bundles upgrade cleanly and revert back to stock on every release', () => {
    Object.keys(patcher.UNITS).forEach((unit) => {
        patcher.UNITS[unit].mainapps.forEach((m) => {
            ['1.7.6', '1.7.5'].forEach((ver) => {
                const earlierSet = m.sets.earlier.filter((e) => e.version === ver)[0];
                assert.ok(earlierSet, unit + ' ' + m.version + ' has ' + ver + ' earlier set');
                // Use full set of anchors from current (which covers all modules)
                withReleaseBundles(unit, m.sets.current, (b) => {
                    const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
                    ['main', 'appmanagement'].forEach((kind) => {
                        fs.writeFileSync(b.paths[kind], patcher.applyPatches(stock[kind], earlierSet[kind]));
                    });
                    let r = patcher.run('check', b.paths, quiet, NO_PROC, null, unit);
                    assert.strictEqual(r.code, 1, unit + ' ' + m.version + ' ' + ver);
                    assert.strictEqual(r.result.state, 'unpatched');
                    assert.deepStrictEqual(r.result.files.map((f) => f.patchedBy), [ver, ver]);

                    // Revert directly from earlier version to stock
                    r = patcher.run('revert', b.paths, quiet, NO_PROC, null, unit);
                    assert.strictEqual(r.code, 0, unit + ' ' + m.version + ' ' + ver);
                    assert.strictEqual(b.read('main'), stock.main);
                    assert.strictEqual(b.read('appmanagement'), stock.appmanagement);

                    // Upgrade from earlier version to current
                    ['main', 'appmanagement'].forEach((kind) => {
                        fs.writeFileSync(b.paths[kind], patcher.applyPatches(stock[kind], earlierSet[kind]));
                    });
                    r = patcher.run('apply', b.paths, quiet, NO_PROC, null, unit);
                    assert.strictEqual(r.code, 0, unit + ' ' + m.version + ' ' + ver);
                    assert.strictEqual(r.result.state, 'patched');
                    ['main', 'appmanagement'].forEach((kind) => {
                        assert.strictEqual(b.read(kind), patcher.applyPatches(stock[kind], m.sets.current[kind]));
                    });
                });
            });
        });
    });
});

test('global.__mguLocalOnly negative-caches absent OVERRIDE_FILE and registry files by parent directory stat', () => {
    const dataDir = ROOT + 'oap_12201/data';
    const regDir = ROOT + 'oap_12201/data/apps';
    const ov = patcher.OVERRIDE_FILE;
    const regFile = regDir + '/unregistered.json';
    const tgzFile = PRE + 'unregistered@1.0.0.tgz';
    const files = {};
    files[tgzFile] = tgz({ 'package.json': JSON.stringify({ mguLocalOnly: true }) });
    const stats = {};
    stats[dataDir] = { mtimeMs: 100, ctimeMs: 100, ino: 1 };
    stats[regDir] = { mtimeMs: 200, ctimeMs: 200, ino: 2 };
    stats[PRE] = { mtimeMs: 300, ctimeMs: 300, ino: 3 };
    stats[tgzFile] = { mtimeMs: 400, ctimeMs: 400, ino: 4 };
    const statCalls = [];
    const check = evaluateHelper(files, null, null, null, stats, statCalls);

    assert.strictEqual(check('unregistered'), true);
    assert.strictEqual(statCalls.filter((p) => p === ov).length, 1);
    assert.strictEqual(statCalls.filter((p) => p === regFile).length, 1);

    // Subsequent calls must not stat absent OVERRIDE_FILE or absent regFile while parent dirs are unchanged
    assert.strictEqual(check('unregistered'), true);
    assert.strictEqual(check('unregistered'), true);
    assert.strictEqual(statCalls.filter((p) => p === ov).length, 1);
    assert.strictEqual(statCalls.filter((p) => p === regFile).length, 1);

    // Creating OVERRIDE_FILE bumps dataDir mtime/ctime and invalidates the negative cache
    files[ov] = JSON.stringify(['newly_listed']);
    stats[ov] = { mtimeMs: 105, ctimeMs: 105, ino: 10 };
    stats[dataDir] = { mtimeMs: 105, ctimeMs: 105, ino: 1 };
    assert.strictEqual(check('newly_listed'), true);
    assert.strictEqual(statCalls.filter((p) => p === ov).length, 2);

    // Registering unregistered.json bumps regDir mtime/ctime and invalidates its negative cache
    files[regFile] = JSON.stringify({ userId: 12230 });
    stats[regFile] = { mtimeMs: 205, ctimeMs: 205, ino: 20 };
    files[ROOT + 'oap_12230/source/package.json'] = JSON.stringify({ name: 'unregistered', mguLocalOnly: false });
    stats[ROOT + 'oap_12230/source/package.json'] = { mtimeMs: 205, ctimeMs: 205, ino: 21 };
    stats[regDir] = { mtimeMs: 205, ctimeMs: 205, ino: 2 };
    assert.strictEqual(check('unregistered'), false);
    assert.strictEqual(statCalls.filter((p) => p === regFile).length, 2);
});

test('global.__mguLocalOnly caches OVERRIDE_FILE, registry JSON, installed package.json and preinstalled listings', () => {
    const files = {}, reads = [], stats = {};
    const ov = patcher.OVERRIDE_FILE;
    const regFile = ROOT + 'oap_12201/data/apps/ours.json';
    const pkgFile = ROOT + 'oap_12225/source/package.json';
    const tgzFile = PRE + 'staging@1.0.0.tgz';
    files[ov] = JSON.stringify(['legacy']);
    stats[ov] = { mtimeMs: 100, ino: 10 };
    installed(files, 'ours', 12225, { name: 'ours', mguLocalOnly: true });
    stats[regFile] = { mtimeMs: 200, ino: 20 };
    stats[pkgFile] = { mtimeMs: 300, ino: 30 };
    files[tgzFile] = tgz({ 'package.json': JSON.stringify({ mguLocalOnly: true }) });
    stats[PRE] = { mtimeMs: 400, ino: 40 };
    stats[tgzFile] = { mtimeMs: 500, ino: 50 };

    const check = evaluateHelper(files, null, reads, null, stats);
    const countReads = (p) => reads.filter((r) => r === p).length;

    // First calls read each backing file once
    assert.strictEqual(check('legacy'), true);
    assert.strictEqual(check('ours'), true);
    assert.strictEqual(check('staging'), true);
    assert.strictEqual(countReads(ov), 1);
    assert.strictEqual(countReads(regFile), 1);
    assert.strictEqual(countReads(pkgFile), 1);
    assert.strictEqual(countReads('readdir:' + PRE), 1);
    assert.strictEqual(countReads(tgzFile), 1);

    // Repeated calls with unchanged stat perform zero additional reads
    assert.strictEqual(check('legacy'), true);
    assert.strictEqual(check('ours'), true);
    assert.strictEqual(check('staging'), true);
    assert.strictEqual(countReads(ov), 1);
    assert.strictEqual(countReads(regFile), 1);
    assert.strictEqual(countReads(pkgFile), 1);
    assert.strictEqual(countReads('readdir:' + PRE), 1);
    assert.strictEqual(countReads(tgzFile), 1);

    // Same-length atomic replacement (new inode/mtime) invalidates OVERRIDE_FILE
    files[ov] = JSON.stringify(['other!']);
    stats[ov] = { mtimeMs: 100, ino: 11 };
    assert.strictEqual(check('legacy'), false);
    assert.strictEqual(check('other!'), true);
    assert.strictEqual(countReads(ov), 2);

    // Deleting OVERRIDE_FILE clears cached list immediately
    delete files[ov];
    delete stats[ov];
    assert.strictEqual(check('other!'), false);

    // Updating installed package.json invalidates its cache entry
    files[pkgFile] = JSON.stringify({ name: 'ours', mguLocalOnly: false });
    stats[pkgFile] = { mtimeMs: 301, ino: 30 };
    assert.strictEqual(check('ours'), false);
    assert.strictEqual(countReads(pkgFile), 2);
    assert.strictEqual(countReads(regFile), 1);

    // Both reads have the same size, mtime and inode.
    const valid = JSON.stringify(['revived']);
    files[ov] = valid.slice(0, -1) + '}';
    stats[ov] = { mtimeMs: 102, ino: 12 };
    assert.strictEqual(check('revived'), false);
    assert.strictEqual(countReads(ov), 3);
    files[ov] = valid;
    assert.strictEqual(check('revived'), true);
    assert.strictEqual(countReads(ov), 4);
});

test('writeText fsyncs target directory, preserves mode and refuses EBUSY on non-mountpoints', () => withRoot((dir) => {
    const file = path.join(dir, 'bundle.js');
    fs.writeFileSync(file, 'original content', { mode: 0o755 });
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const origRename = fs.renameSync;
    const syncedPaths = [];
    const fdPath = new Map();
    fs.openSync = function (p) {
        const fd = origOpen.apply(fs, arguments);
        fdPath.set(fd, p);
        return fd;
    };
    fs.fsyncSync = function (fd) {
        syncedPaths.push(fdPath.get(fd));
        return origFsync.apply(fs, arguments);
    };
    try {
        patcher.writeText(file, 'updated content');
    } finally {
        fs.openSync = origOpen;
        fs.fsyncSync = origFsync;
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'updated content');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o755);
    assert.ok(syncedPaths.indexOf(file + '.app-privacy.tmp') >= 0, 'temp file must be fsynced');
    assert.ok(syncedPaths.indexOf(dir) >= 0, 'parent directory must be fsynced after rename');
    assert.deepStrictEqual(fs.readdirSync(dir), ['bundle.js']);

    // EBUSY on a regular non-mountpoint file must throw and leave the file untouched
    fs.renameSync = function () {
        const e = new Error('EBUSY: busy');
        e.code = 'EBUSY';
        throw e;
    };
    try {
        assert.throws(() => patcher.writeText(file, 'must not overwrite'), (e) => e.code === 'EBUSY');
    } finally {
        fs.renameSync = origRename;
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'updated content');
    assert.deepStrictEqual(fs.readdirSync(dir), ['bundle.js']);
}));

test('a bundle that cannot be written puts the other one back: both or neither', () => withBundles((b) => {
    const original = { main: b.read('main'), appmanagement: b.read('appmanagement') };
    const origRename = fs.renameSync;
    const failing = (command, before) => {
        const lines = [];
        fs.renameSync = function (from, to) {
            if (to === b.paths.appmanagement) {
                throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
            }
            return origRename.apply(fs, arguments);
        };
        let r;
        try {
            r = patcher.run(command, b.paths, (l) => lines.push(l), b.dir, null, 'ID7');
        } finally {
            fs.renameSync = origRename;
        }
        assert.strictEqual(r.code, 1, lines.join('\n'));
        assert.strictEqual(r.result.changed, false);
        assert.strictEqual(r.result.state, before.state);
        assert.ok(lines.some((l) => l.indexOf('put back ' + b.paths.main) >= 0), lines.join('\n'));
        assert.strictEqual(b.read('main'), before.main);
        assert.strictEqual(b.read('appmanagement'), before.appmanagement);
    };
    failing('apply', Object.assign({ state: 'unpatched' }, original));
    assert.strictEqual(patcher.run('apply', b.paths, () => {}, b.dir, null, 'ID7').code, 0);
    failing('revert', { state: 'patched', main: b.read('main'), appmanagement: b.read('appmanagement') });
}));

test('a directory sync failure rolls back the published bundle and checks a failed restore', () => {
    [false, true].forEach((blockRestore) => withBundles((b) => {
        const stock = b.read('main');
        const other = b.read('appmanagement');
        const sync = fs.fsyncSync;
        const rename = fs.renameSync;
        let renames = 0;
        fs.fsyncSync = (fd) => {
            if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
            sync(fd);
        };
        fs.renameSync = (from, to) => {
            renames++;
            if (blockRestore && renames === 2) throw new Error('restore failed');
            rename(from, to);
        };
        let r;
        try {
            r = patcher.run('apply', b.paths, quiet, NO_PROC);
        } finally {
            fs.fsyncSync = sync;
            fs.renameSync = rename;
        }
        assert.strictEqual(renames, 2);
        assert.strictEqual(r.code, 1);
        assert.strictEqual(r.result.command, 'apply');
        assert.strictEqual(r.result.error, 'directory sync failed');
        assert.strictEqual(r.result.changed, blockRestore);
        assert.strictEqual(b.read('main'), blockRestore ? patcher.applyPatches(stock, patcher.PATCH_SETS.main) : stock);
        assert.strictEqual(b.read('appmanagement'), other);
        assert.strictEqual(r.result.files[0].state, blockRestore ? 'patched' : 'unpatched');
        assert.strictEqual(r.result.files[0].sha256, sha256(b.read('main')));
        assert.strictEqual(r.digests[b.paths.main].data.toString(), b.read('main'));
    }));
});

test('a short in-place write rolls back both bundles and reports any mixed bytes left on disk', () => {
    ['ID7', 'ID8'].forEach((unit) => [false, true].forEach((blockRestore) =>
        withReleaseBundles(unit, patcher.UNITS[unit].mainapps[0].sets.current, (b) => {
            const stock = { main: b.read('main'), appmanagement: b.read('appmanagement') };
            const stat = fs.statSync;
            const write = fs.writeSync;
            const mounted = b.paths.appmanagement;
            const ino = stat(mounted).ino;
            fs.statSync = (file) => {
                const st = stat(file);
                if (file === mounted) st.dev++;
                return st;
            };
            let attempts = 0;
            fs.writeSync = (fd, buf, offset, length, position) => {
                if (fs.fstatSync(fd).ino === ino) {
                    attempts++;
                    if (attempts === 1) return write(fd, buf, offset, 128, position);
                    if (attempts === 2 || blockRestore) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
                }
                return write(fd, buf, offset, length, position);
            };
            let r;
            try {
                r = patcher.run('apply', b.paths, quiet, NO_PROC, null, unit);
            } finally {
                fs.statSync = stat;
                fs.writeSync = write;
            }
            assert.strictEqual(attempts, 3);
            assert.strictEqual(r.code, 1);
            assert.strictEqual(r.written, blockRestore);
            assert.strictEqual(r.result.changed, unit === 'ID7' && blockRestore);
            assert.strictEqual(b.read('main'), stock.main);
            assert.strictEqual(b.read('appmanagement') !== stock.appmanagement, blockRestore);
            assert.strictEqual(r.result.files[1].sha256, sha256(b.read('appmanagement')));
            assert.strictEqual(r.digests[mounted].data.toString(), b.read('appmanagement'));
            assert.strictEqual(r.result.state, blockRestore ? 'mismatch' : 'unpatched');
        })));
});

test('a release waits while the deploy tool has it pending in this boot over the bundles it recorded', () => withRoot((dir) => {
    const files = [{ kind: 'main', sha256: 'm' }, { kind: 'appmanagement', sha256: 'a' }];
    const put = (applied, pending) => {
        fs.writeFileSync(path.join(dir, 'pair', 'pair.json'), JSON.stringify({ applied }));
        fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ pending_reboot: pending }));
    };
    const pending = [{ id: 'app-privacy', reason: 'x', boot: 'b1' }];
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b1'), false, 'no deploy tool state');
    fs.mkdirSync(path.join(dir, 'pair'));
    put({ main: 'm', app: 'a' }, pending);
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b1'), true);
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b2'), false, 'after the start it is judged by its edits');
    put({ main: 'm', app: 'other' }, pending);
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b1'), false, 'a bundle that is not the one recorded');
    put({ main: 'm', app: 'a' }, [{ id: 'mgu-deploy', boot: 'b1' }]);
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b1'), false, 'another tool pending');
    put(null, pending);
    assert.strictEqual(patcher.waitsForStart(files, dir, 'b1'), false, 'no pair recorded');
}));

test('the component\'s check: 0 while both bundles carry this version\'s edits, else 1 naming the state', () => withBundles((b) => {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8'));
    assert.deepStrictEqual(c.check, ['patch_mainapp.js', 'check']);
    assert.ok(c.files.some((f) => f.path === c.check[0]));
    let r = runTool(b.args(c.check[1]));
    assert.strictEqual(r.code, 1);
    assert.ok(r.stdout.indexOf('state: unpatched') >= 0, r.stdout);
    assert.strictEqual(runTool(b.args('apply')).code, 0);
    r = runTool(b.args(c.check[1]));
    assert.strictEqual(r.code, 0, r.stdout);
}));

test('writeInPlace writes before truncating so shorter writes succeed and failed writes never zero the file', () => withRoot((dir) => {
    const file = path.join(dir, 'mounted.js');
    fs.writeFileSync(file, '0123456789abcdefghij');
    // Shorter write truncates to exact new length
    patcher.writeInPlace(file, Buffer.from('short'));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'short');
    // Longer write extends cleanly
    patcher.writeInPlace(file, Buffer.from('much longer replacement content'));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'much longer replacement content');

    // A write failure before any byte lands must not leave a 0-byte truncated file
    const origWrite = fs.writeSync;
    fs.writeSync = function () {
        const e = new Error('ENOSPC');
        e.code = 'ENOSPC';
        throw e;
    };
    try {
        assert.throws(() => patcher.writeInPlace(file, Buffer.from('x')), (e) => e.code === 'ENOSPC');
    } finally {
        fs.writeSync = origWrite;
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'much longer replacement content');
}));

test('run reads each bundle file once across multi-release probing', () =>
    withReleaseBundles('ID7', patcher.PATCH_SETS_6_4_8, (b) => {
        const origRead = fs.readFileSync;
        const reads = [];
        fs.readFileSync = function (p) {
            if (p === b.paths.main || p === b.paths.appmanagement) {
                reads.push(p);
            }
            return origRead.apply(fs, arguments);
        };
        try {
            const r = patcher.run('check', b.paths, quiet, NO_PROC, null, 'ID7');
            assert.strictEqual(r.code, 1);
            assert.strictEqual(r.result.mainapp, '6.4.8');
        } finally {
            fs.readFileSync = origRead;
        }
        assert.strictEqual(reads.filter((p) => p === b.paths.main).length, 1);
        assert.strictEqual(reads.filter((p) => p === b.paths.appmanagement).length, 1);
    }));

test('boot reuses bundle reads between asRecorded and boot-stamp sync', () =>
    withMainapp('ID7', patcher.PATCH_SETS_8_1_1, '8.1.1', (b) => {
        fs.symlinkSync(path.dirname(TOOL), path.join(b.dir, 'current'));
        assert.strictEqual(runTool(b.args('boot').filter((a) => a !== '--json')).code, 0);
        fs.unlinkSync(path.join(b.dir, patcher.BOOT_STAMP));
        const origRead = fs.readFileSync;
        const origWrite = process.stdout.write;
        const reads = [];
        fs.readFileSync = function (p) {
            if (p === b.paths.main || p === b.paths.appmanagement) {
                reads.push(p);
            }
            return origRead.apply(fs, arguments);
        };
        process.stdout.write = () => true;
        try {
            assert.strictEqual(patcher.main(b.args('boot').filter((a) => a !== '--json')), 0);
        } finally {
            fs.readFileSync = origRead;
            process.stdout.write = origWrite;
        }
        assert.ok(fs.existsSync(path.join(b.dir, patcher.BOOT_STAMP)));
        assert.strictEqual(reads.filter((p) => p === b.paths.main).length, 1);
        assert.strictEqual(reads.filter((p) => p === b.paths.appmanagement).length, 1);
    }));

/* ---- MainApp's own fixes ---------------------------------------------- */

test('MainApp\'s own fixes are in the edits of every release whose bundles have their anchors', () => {
    const fixIds = (sets) => [].concat.apply([], ['main', 'appmanagement'].map((kind) =>
        sets[kind].map(infoOf).filter((i) => i && FIX_IDS.indexOf(i.id) >= 0).map((i) => kind + ':' + i.id))).sort();
    const id7 = ['appmanagement:fresh-install-cleanup', 'main:atomic-registry-write', 'main:pkg-folder-retry'];
    const want = { '8.3.2': id7, '8.2.10': id7, '8.2.0': id7, '8.1.1': id7, '6.5.5': id7,
        '6.4.8': ['appmanagement:fresh-install-cleanup', 'main:pkg-folder-retry'],
        '9.3.4': ['appmanagement:fresh-install-cleanup', 'appmanagement:pkg-folder-retry', 'main:atomic-registry-write',
            'main:pkg-folder-retry'], '9.2.15': [] };
    Object.keys(patcher.UNITS).forEach((unit) => patcher.UNITS[unit].mainapps.forEach((m) => {
        assert.deepStrictEqual(fixIds(m.sets.current), want[m.version], m.version);
        m.sets.earlier.forEach((e) => assert.deepStrictEqual(fixIds(e), [], m.version + ' ' + e.version));
    }));
    FIX_IDS.forEach((id) => assert.ok(patcher.REQUIRED_EDITS.indexOf(id) < 0, id));
});

// Each decoded MainApp release this tool fixes, as the environment names it.
const FIX_FIRMWARE = [
    ['ID7', '8.3.2', 'FIRMWARE_MAINAPP_DIR'], ['ID7', '8.2.10', 'FIRMWARE_MAINAPP_8_2_10_DIR'],
    ['ID7', '8.2.0', 'FIRMWARE_MAINAPP_8_2_0_DIR'], ['ID7', '8.1.1', 'FIRMWARE_MAINAPP_8_1_1_DIR'],
    ['ID7', '6.5.5', 'FIRMWARE_MAINAPP_6_5_5_DIR'], ['ID7', '6.4.8', 'FIRMWARE_MAINAPP_6_4_8_DIR'],
    ['ID8', '9.3.4', 'FIRMWARE_MAINAPP21_DIR']
];

/* A release's stock bundles (6.5.5 and 6.4.8: the .bundle.js the stubs run). */
function stockBundles(root) {
    return patcher.resolveBundlePaths({ main: path.join(root, 'src', 'main.js'),
        appmanagement: path.join(root, 'src', 'AppManagement', 'AppManagement.js') });
}

function firmwareResult(releases, missing) {
    if (!missing.length) return null;
    const reason = 'missing fixtures for ' + missing.join(', ');
    if (missing.length === releases.length) return 'skipped: ' + reason;
    return { partial: (releases.length - missing.length) + '/' + releases.length + ' releases tested, ' + reason };
}

function compiles(file) {
    new vm.Script(require('module').wrap(fs.readFileSync(file, 'utf8')), { filename: file });
    const check = childProcess.spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.strictEqual(check.status, 0, check.stderr);
}

test('MainApp\'s own fixes: each anchor occurs once in the bundles, applies, compiles and reverts to stock', () => {
    const notes = [];
    FIX_FIRMWARE.forEach((c) => {
        const root = process.env[c[2]];
        if (!root || !fs.existsSync(path.join(root, 'src'))) {
            notes.push(c[1]);
            return;
        }
        const stockPaths = stockBundles(root);
        const stock = {
            main: fs.readFileSync(stockPaths.main, 'utf8'),
            appmanagement: fs.readFileSync(stockPaths.appmanagement, 'utf8')
        };
        if (c[1] === '9.3.4' && sha256(stock.main) !== patcher.KNOWN_SHA256_21.main) {
            notes.push(c[1]);
            return;
        }
        const release = patcher.UNITS[c[0]].mainapps.filter((m) => m.version === c[1])[0];
        Object.keys(stock).forEach((kind) => release.sets.current[kind].filter((p) => FIX_IDS.indexOf(infoOf(p).id) >= 0)
            .forEach((p) => assert.strictEqual(stock[kind].split(p[0]).length - 1, 1, c[1] + ' ' + kind + ' ' + infoOf(p).id)));
        const dir = tmpdir();
        try {
            const paths = { main: path.join(dir, 'main.js'), appmanagement: path.join(dir, 'AppManagement.js') };
            Object.keys(paths).forEach((kind) => fs.writeFileSync(paths[kind], stock[kind]));
            const args = ['--json', '--unit', c[0], '--main', paths.main, '--appmanagement', paths.appmanagement];
            const r = runTool(['apply'].concat(args));
            assert.strictEqual(r.code, 0, r.stdout);
            const json = lastJson(r.stdout);
            assert.strictEqual(json.mainapp, c[1]);
            const fixes = json.edits.filter((e) => FIX_IDS.indexOf(e.id) >= 0);
            assert.strictEqual(fixes.length, ['main', 'appmanagement'].reduce((n, kind) =>
                n + release.sets.current[kind].filter((p) => FIX_IDS.indexOf(infoOf(p).id) >= 0).length, 0));
            fixes.forEach((e) => assert.deepStrictEqual([e.result, e.found, e.expected, e.required],
                ['applied', 1, 1, false], c[1] + ' ' + e.file + ' ' + e.id));
            Object.keys(paths).forEach((kind) => compiles(paths[kind]));
            assert.strictEqual(runTool(['revert'].concat(args)).code, 0);
            Object.keys(paths).forEach((kind) => assert.strictEqual(fs.readFileSync(paths[kind], 'utf8'), stock[kind]));
        } finally {
            rmrf(dir);
        }
    });
    return firmwareResult(FIX_FIRMWARE, notes);
});

// iDrive 7's provisioning fallback builds a copy of main.js at boot and
// applies app-privacy to it (--main <copy>).
test('MainApp\'s own fixes go into iDrive 7\'s boot-built fallback copy of main.js', () => {
    const builder = path.join(__dirname, '..', '..', '..', 'deploy', 'unit', 'fallback_build.js');
    const notes = [];
    const releases = FIX_FIRMWARE.filter((c) => c[0] === 'ID7');
    releases.forEach((c) => {
        const root = process.env[c[2]];
        if (!root || !fs.existsSync(path.join(root, 'src')) || !fs.existsSync(builder)) {
            notes.push(c[1]);
            return;
        }
        const stockPaths = stockBundles(root);
        const dir = tmpdir();
        try {
            const copy = path.join(dir, 'main.fallback-boot.js');
            const built = childProcess.spawnSync(process.execPath, [builder, stockPaths.main, copy,
                path.join(dir, 'custom_apps.json'), path.join(dir, 'request.json')], { encoding: 'utf8' });
            assert.strictEqual(built.status, 0, built.stderr);
            const am = path.join(dir, 'AppManagement.js');
            fs.writeFileSync(am, fs.readFileSync(stockPaths.appmanagement));
            const r = runTool(['apply', '--json', '--unit', 'ID7', '--main', copy, '--appmanagement', am]);
            assert.strictEqual(r.code, 0, r.stdout);
            const json = lastJson(r.stdout);
            // a copy carries no stock fingerprint: 6.5.5, which shares 8.1.1's edits, takes 8.1.1's name
            assert.strictEqual(json.mainapp, c[1] === '6.5.5' ? '8.1.1' : c[1]);
            json.edits.filter((e) => FIX_IDS.indexOf(e.id) >= 0)
                .forEach((e) => assert.strictEqual(e.result, 'applied', c[1] + ' ' + e.id));
            compiles(copy);
        } finally {
            rmrf(dir);
        }
    });
    return firmwareResult(releases, notes);
});

/* The atomic write as patched into FileStorage, its root moved to root;
 * fsImpl stands in for fs. */
function atomicWriter(root, fsImpl) {
    const src = patcher.ATOMIC_WRITE_JS.split(JSON.stringify(patcher.MAINAPP_DATA_DIR)).join(JSON.stringify(root + '/'));
    assert.notStrictEqual(src, patcher.ATOMIC_WRITE_JS);
    return vm.runInNewContext(src, { global: {}, Buffer, Promise,
        require: (m) => (m === 'fs' && fsImpl ? fsImpl : require(m)) });
}

/* A FileStorage write through the edit: { stock: the stock calls, ... }. */
function withRegistry(fn) {
    const root = tmpdir();
    const apps = path.join(root, 'apps');
    fs.mkdirSync(apps);
    const calls = [];
    const writeFileAsync = (file, data, opts) => new Promise((resolve, reject) =>
        fs.writeFile(file, data, opts, (e) => (e ? reject(e) : resolve())));
    const stock = (file, data, opts) => {
        calls.push(file);
        return writeFileAsync(file, data, opts);
    };
    const opts = { encoding: 'utf-8', mode: 432, flag: 'w+' };
    return Promise.resolve().then(() => fn({ root, apps, calls, stock, opts,
        write: (writer, file, data) => writer(stock, file, data, opts) })).then(() => rmrf(root), (e) => {
        rmrf(root);
        throw e;
    });
}

test('atomic registry write: temporary file, fsync, rename, folder fsync; mode kept, inode replaced', () =>
    withRegistry((t) => {
        const synced = [];
        const fsSpy = Object.assign({}, fs, {
            fsync: (fd, cb) => {
                synced.push(fs.fstatSync(fd).isDirectory() ? 'dir' : 'file');
                fs.fsync(fd, cb);
            },
            rename: (from, to, cb) => {
                // the entry is whole until the rename, and the new text is synced
                assert.strictEqual(fs.readFileSync(to, 'utf8'), '{"userId":12210}');
                assert.strictEqual(fs.readFileSync(from, 'utf8'), '{"userId":12210,"quotaLimit":1}');
                assert.deepStrictEqual(synced, ['file']);
                assert.strictEqual(from, to + patcher.ATOMIC_WRITE_SUFFIX);
                fs.rename(from, to, cb);
            }
        });
        const w = atomicWriter(t.root, fsSpy);
        const entry = path.join(t.apps, 'app.json');
        const fresh = path.join(t.apps, 'fresh.json');
        fs.writeFileSync(entry, '{"userId":12210}', { mode: 0o600 });
        fs.chmodSync(entry, 0o640);
        const ino = fs.statSync(entry).ino;
        return t.write(w, entry, '{"userId":12210,"quotaLimit":1}').then(() => {
            assert.deepStrictEqual(synced, ['file', 'dir']);
            assert.strictEqual(fs.readFileSync(entry, 'utf8'), '{"userId":12210,"quotaLimit":1}');
            assert.strictEqual(fs.statSync(entry).mode & 0o7777, 0o640);
            assert.notStrictEqual(fs.statSync(entry).ino, ino);
            assert.deepStrictEqual(t.calls, []);
            assert.deepStrictEqual(fs.readdirSync(t.apps), ['app.json']);
            return t.write(atomicWriter(t.root), fresh, '{}');
        }).then(() => {
            // a new file takes the mode a stock write gives it
            const stockMade = path.join(t.root, 'stock.json');
            fs.writeFileSync(stockMade, '{}', t.opts);
            assert.strictEqual(fs.statSync(fresh).mode & 0o7777, fs.statSync(stockMade).mode & 0o7777);
            assert.strictEqual(fs.readFileSync(fresh, 'utf8'), '{}');
            assert.deepStrictEqual(t.calls, []);
        });
    }));

test('overlapping atomic registry writes publish complete entries in order without falling back', () =>
    withRegistry((t) => {
        const entry = path.join(t.apps, 'app.json');
        const first = '{"userId":1}';
        const second = '{"userId":2}';
        const events = [];
        let queued;
        const writer = atomicWriter(t.root, Object.assign({}, fs, {
            lstat(file, cb) {
                events.push('begin');
                fs.lstat(file, cb);
            },
            write(fd, buf, offset, length, position, cb) {
                if (!queued) queued = t.write(writer, entry, second);
                fs.write(fd, buf, offset, length, position, cb);
            },
            rename(from, to, cb) {
                fs.rename(from, to, (err) => {
                    if (!err) events.push(fs.readFileSync(to, 'utf8'));
                    cb(err);
                });
            }
        }));
        return t.write(writer, entry, first).then(() => queued).then(() => {
            assert.deepStrictEqual(events, ['begin', first, 'begin', second]);
            assert.deepStrictEqual(t.calls, []);
            assert.deepStrictEqual(fs.readdirSync(t.apps), ['app.json']);
        });
    }));

test('a rejected stock fallback releases the next queued registry write', () =>
    withRegistry((t) => {
        const entry = path.join(t.apps, 'app.json');
        let fail = true;
        const writer = atomicWriter(t.root, Object.assign({}, fs, {
            lstat(file, cb) {
                if (fail) {
                    fail = false;
                    return cb(new Error('read failed'));
                }
                fs.lstat(file, cb);
            }
        }));
        const first = writer(() => Promise.reject(new Error('stock failed')), entry, '{}', t.opts);
        const second = t.write(writer, entry, '{"userId":2}');
        return first.then(() => assert.fail('resolved'), (e) => assert.strictEqual(e.message, 'stock failed'))
            .then(() => second).then(() => {
                assert.strictEqual(fs.readFileSync(entry, 'utf8'), '{"userId":2}');
                assert.deepStrictEqual(t.calls, []);
            });
    }));

test('atomic registry write: the first write in a folder removes its leftover temporary files only', () =>
    withRegistry((t) => {
        const w = atomicWriter(t.root);
        const calls = [];
        fs.writeFileSync(path.join(t.apps, 'gone.json' + patcher.ATOMIC_WRITE_SUFFIX), '{"user');
        fs.writeFileSync(path.join(t.apps, 'other.json.tmp-123'), 'the deploy tool\'s');
        fs.writeFileSync(path.join(t.apps, 'other.json'), '{}');
        return t.write(w, path.join(t.apps, 'app.json'), '{"userId":1}').then(() => {
            assert.deepStrictEqual(fs.readdirSync(t.apps).sort(), ['app.json', 'other.json', 'other.json.tmp-123']);
            // once per folder in a process
            fs.writeFileSync(path.join(t.apps, 'later.json' + patcher.ATOMIC_WRITE_SUFFIX), '');
            return t.write(w, path.join(t.apps, 'app.json'), '{"userId":2}');
        }).then(() => {
            assert.ok(fs.existsSync(path.join(t.apps, 'later.json' + patcher.ATOMIC_WRITE_SUFFIX)));
            // a leftover of the file written goes; the write makes a new file
            fs.writeFileSync(path.join(t.apps, 'app.json' + patcher.ATOMIC_WRITE_SUFFIX), 'partial');
            return t.write(atomicWriter(t.root, Object.assign({}, fs, {
                unlink: (p, cb) => {
                    calls.push('unlink ' + path.basename(p));
                    fs.unlink(p, cb);
                },
                open: function (p, flags) {
                    calls.push('open ' + path.basename(p) + ' ' + flags);
                    fs.open.apply(fs, arguments);
                }
            })), path.join(t.apps, 'app.json'), '{"userId":3}');
        }).then(() => {
            assert.deepStrictEqual(calls.filter((c) => c.indexOf(' app.json') > 0).slice(-2),
                ['unlink app.json' + patcher.ATOMIC_WRITE_SUFFIX, 'open app.json' + patcher.ATOMIC_WRITE_SUFFIX + ' wx']);
            assert.strictEqual(fs.readFileSync(path.join(t.apps, 'app.json'), 'utf8'), '{"userId":3}');
            assert.ok(!fs.existsSync(path.join(t.apps, 'app.json' + patcher.ATOMIC_WRITE_SUFFIX)));
            assert.deepStrictEqual(t.calls, []);
        });
    }));

test('atomic registry write: outside the data folder, a link, or any error before the rename is the stock write', () =>
    withRegistry((t) => {
        const fail = (name, code) => function () {
            const cb = arguments[arguments.length - 1];
            const e = new Error(name + ' failed');
            e.code = code;
            setImmediate(() => cb(e));
        };
        const entry = path.join(t.apps, 'app.json');
        const cases = [
            ['outside the data folder', fs, path.join(path.dirname(t.root), path.basename(t.root) + '-other.json')],
            ['not a .json file', fs, path.join(t.apps, 'app.txt')],
            ['a symlink', fs, path.join(t.apps, 'link.json'), () => fs.symlinkSync(entry, path.join(t.apps, 'link.json'))],
            ['a hard link', fs, entry, () => fs.linkSync(entry, path.join(t.apps, 'second.json'))],
            ['ENOSPC on write', Object.assign({}, fs, { write: fail('write', 'ENOSPC') }), entry],
            ['EDQUOT on open', Object.assign({}, fs, { open: fail('open', 'EDQUOT') }), entry],
            ['an owner it cannot give', Object.assign({}, fs, {
                lstat: (f, cb) => fs.lstat(f, (e, s) => {
                    if (s) {
                        s.uid += 1;
                    }
                    cb(e, s);
                }),
                fchown: fail('fchown', 'EPERM')
            }), entry],
            ['fsync', Object.assign({}, fs, { fsync: fail('fsync', 'EIO') }), entry],
            ['rename', Object.assign({}, fs, { rename: fail('rename', 'EBUSY') }), entry],
            ['a throw', Object.assign({}, fs, { lstat: () => {
                throw new Error('boom');
            } }), entry]
        ];
        return cases.reduce((p, c) => p.then(() => {
            ['link.json', 'second.json'].forEach((n) => {
                try {
                    fs.unlinkSync(path.join(t.apps, n));
                } catch (e) {
                    // not there
                }
            });
            fs.writeFileSync(entry, '{"userId":1}', t.opts);
            if (c[3]) {
                c[3]();
            }
            const ino = fs.statSync(entry).ino;
            t.calls.length = 0;
            return t.write(atomicWriter(t.root, c[1]), c[2], '{"userId":2}').then(() => {
                assert.deepStrictEqual(t.calls, [c[2]], c[0]);
                assert.strictEqual(fs.readFileSync(c[2], 'utf8'), '{"userId":2}', c[0]);
                assert.strictEqual(fs.statSync(entry).ino, ino, c[0]);
                assert.deepStrictEqual(fs.readdirSync(t.apps).filter((n) => /mgu-tmp$/.test(n)), [], c[0]);
                if (path.dirname(c[2]) !== t.apps) {
                    fs.unlinkSync(c[2]);
                }
            });
        }), Promise.resolve()).then(() => {
            // a stock write that throws rejects, as the stock call would
            const w = atomicWriter(t.root, Object.assign({}, fs, { open: fail('open', 'EIO') }));
            return w(() => {
                throw new Error('stock threw');
            }, entry, '{}', t.opts).then(() => assert.fail('resolved'), (e) => assert.strictEqual(e.message, 'stock threw'));
        });
    }));

/* AppFolderControl.removeAppPackageFolder in MainApp's shape, written for
 * this test around the pkg-folder-retry anchor (open: the extra parentheses
 * MainApp-21 wraps arrow functions in), patched with patch and run with
 * removeFolder and deleteAsUser stand-ins. */
function folderControl(patch, open) {
    const text = 'return class AppFolderControl{removeAppPackageFolder(appUserId){' +
        'const logPrefix=`AppFolderControl::removeAppPackageFolder ${appUserId}`;' +
        'const packageFolderPath="/var/opt/public/oap/oap_"+appUserId;' +
        'return this.removeFolder(packageFolderPath).catch(' + open + 'err=>(logger.debug(`${logPrefix} failed`),' +
        'uidrun.deleteAsUser(packageFolderPath,appUserId).catch(' + open + 'e=>logger.warn(`${logPrefix} ${e}`))' +
        (open ? ')' : '') + patch[0] + '){}}';
    const patched = patcher.applyPatches(text, [patch]);
    assert.notStrictEqual(patched, text);
    new vm.Script('(function(){' + text + '})');
    new vm.Script('(function(){' + patched + '})');
    return (removals, deletion) => {
        const log = [];
        const logger = { debug: () => {}, info: (m) => log.push('info ' + m), warn: (m) => log.push('warn ' + m) };
        const uidrun = { deleteAsUser: (p, uid) => {
            log.push('deleteAsUser ' + p + ' ' + uid);
            return deletion();
        } };
        const Control = new Function('logger', 'uidrun', patched)(logger, uidrun);
        const c = new Control();
        c.removeFolder = (p) => {
            log.push('removeFolder ' + p);
            return removals.shift()();
        };
        return { log, run: () => c.removeAppPackageFolder(12210) };
    };
}

test('pkg-folder-retry: removeFolder, deleteAsUser, removeFolder again; rejected with the last error', () => {
    const ok = () => Promise.resolve();
    const no = (m) => () => Promise.reject(new Error(m));
    const shapes = [[patcher.FIX_EDITS.main[1], ''], [patcher.FIX_EDITS_21.main[1], '('], [patcher.FIX_EDITS_21.appmanagement[0], '(']];
    assert.ok(shapes.every((s) => infoOf(s[0]).id === 'pkg-folder-retry'));
    const P = '/var/opt/public/oap/oap_12210';
    return shapes.reduce((p, s) => p.then(() => {
        const make = folderControl(s[0], s[1]);
        let h = make([ok], ok);
        return h.run().then(() => {
            assert.deepStrictEqual(h.log, ['removeFolder ' + P]);
            // the app's own folder in the way: deleted as the app, then removed
            h = make([no('EACCES'), ok], ok);
            return h.run();
        }).then(() => {
            assert.deepStrictEqual(h.log.slice(0, 3), ['removeFolder ' + P, 'deleteAsUser ' + P + ' 12210', 'removeFolder ' + P]);
            assert.ok(/removed once/.test(h.log[3]), h.log[3]);
            // deleting as the app fails on MainApp's own entries: removed all the same
            h = make([no('EACCES'), ok], no('rm: cannot remove'));
            return h.run();
        }).then(() => {
            assert.deepStrictEqual(h.log.filter((l) => /^(removeFolder|deleteAsUser)/.test(l)),
                ['removeFolder ' + P, 'deleteAsUser ' + P + ' 12210', 'removeFolder ' + P]);
            // the second removal fails: rejected with its error
            h = make([no('first'), no('second')], ok);
            return h.run().then(() => assert.fail('resolved'), (e) => assert.strictEqual(e.message, 'second'));
        }).then(() => {
            h = make([no('first'), no('second')], no('rm'));
            return h.run().then(() => assert.fail('resolved'), (e) => assert.strictEqual(e.message, 'second'));
        }).then(() => {
            // a throw in the inserted code: the stock rejection
            h = make([no('first'), () => {
                throw new Error('thrown');
            }], ok);
            return h.run().then(() => assert.fail('resolved'), (e) => assert.strictEqual(e.message, 'first'));
        });
    }), Promise.resolve());
});

test('the worker never installs only part of update recovery', () => {
    const sets = patcher.PATCH_SETS;
    withMainapp('ID7', sets, '8.3.2', b => {
        b.edit('appmanagement', anchorOf(sets, 'update-home-failure').patch[0], 'gone()');
        const result = runTool(b.args('apply'));
        assert.strictEqual(result.code, 0, result.stdout);
        assert.strictEqual(b.read('appmanagement').indexOf('mguHomes'), -1);
        assert.strictEqual(b.read('appmanagement').indexOf('mguRetry'), -1);
    });
});

test('a paused download or network error stays with MainApp and resets the home attempts', async () => {
    const patch = anchorOf(patcher.PATCH_SETS, 'update-home-fallback').patch;
    const body = 'const allocatedDiskSpace=1,appId="stock",options={},mguStageFailed=false;' +
        'return Promise.resolve().then(()=>{' + patch[0] + 'err.code);throw e})';
    const run = new Function('err', 'mguRetry', 'ERROR_CODES', 'mguHomes', 'OAPError', patcher.applyPatches(body, [patch]));
    const network = { NETWORK_ERROR: 'NETWORK_ERROR', DOWNLOAD_PAUSE: 'DOWNLOAD_PAUSE', EAI_AGAIN: 'EAI_AGAIN' };
    const manager = { _appDiskSpaceManager: { free() {} } };
    const homes = { reinstall: () => Promise.resolve('retry') };
    let resets = 0;
    const fail = code => run.call(manager, { code }, () => resets++, network, homes, Error).catch(e => e.message);
    for (const code of ['DOWNLOAD_PAUSE', 'EAI_AGAIN', 'NETWORK_ERROR', 'E_APP_MANAGER_MAX_DISK_USAGE_EXCEEDED']) {
        assert.strictEqual(await fail(code), code);
    }
    assert.strictEqual(await fail('ETIMEDOUT'), 'retry');
    homes.reinstall = () => undefined;
    assert.strictEqual(await fail('EACCES'), 'EACCES');
    assert.strictEqual(resets, 4);
});

test('only the unchanged, unclaimed home of an interrupted update can be resumed', async () => {
    const root = tmpdir() + '/', mgr = root + 'oap_12201/', data = mgr + 'data/';
    const app = data + 'apps/stock.json', home = root + 'oap_12203/';
    const uid = 12203;
    const ids = {
        _lowestUserId: uid, _highestUserId: uid, _usedUserIds: [],
        getFreeUserId() {
            for (let n = uid; n <= this._highestUserId; n++) {
                if (this._usedUserIds.indexOf(n) < 0) { this._usedUserIds.push(n); return Promise.resolve(n); }
            }
            return Promise.reject(Error('pool full'));
        },
        releaseUserId(n) { this._usedUserIds.splice(this._usedUserIds.indexOf(n), 1); }
    };
    const owners = Object.create(fs);
    let device = 51;
    owners.lstatSync = file => Object.assign(fs.lstatSync(file), { uid: 12201, gid: uid, dev: device });
    const worker = local => patcher.updateHomes(owners, root, () => local);
    const choose = () => worker(false).choose('stock', ids, {});
    async function refuses(pattern) {
        const error = await choose().then(() => null, e => e);
        assert.ok(error && pattern.test(error.message), String(error));
    }
    try {
        [mgr, data, data + 'apps', mgr + 'security', home, home + 'source', home + 'data',
            home + 'kvs', home + 'security'].forEach(d => fs.mkdirSync(d));
        fs.writeFileSync(mgr + 'security/uids.txt', '12203=stock\n');
        fs.writeFileSync(home + 'source/package.json', '{"name":"stock"}');
        fs.writeFileSync(app, '{"userId":12203}');
        const keep = { preserveUserId: true };
        worker(true).before('stock', keep, uid);
        assert.deepStrictEqual(await choose(), { uid });
        ids.releaseUserId(uid);
        const fresh = { install(id, options) {
            assert.strictEqual(options.ignoreCurrentlyInstalled, false);
            return workerForRetry.choose(id, ids, options);
        } };
        const workerForRetry = worker(false);
        worker(false).before('stock', keep, uid);
        await refuses(/registration/);
        fs.unlinkSync(app);
        rmrf(home + 'source');
        fs.writeFileSync(data + 'apps/other.json', '{"userId":12203}');
        await refuses(/registration/);
        fs.writeFileSync(data + 'apps/other.json', '{"userId":"12203"}');
        await refuses(/registration/);
        fs.unlinkSync(data + 'apps/other.json');
        fs.writeFileSync(mgr + 'security/uids.txt', '12203=other');
        await refuses(/mapping/);
        fs.writeFileSync(mgr + 'security/uids.txt', '');
        device = 77;
        ids._highestUserId = 12204;
        assert.deepStrictEqual(await workerForRetry.reinstall(fresh, 'stock', { ignoreCurrentlyInstalled: true }, true), { uid: 12204 });
        ids.releaseUserId(12204);
        ids._highestUserId = uid;
        await workerForRetry.reinstall(fresh, 'stock', {}, true).then(() => assert.fail('must stop'), e => assert.ok(/pool full/.test(e.message)));
        ids._highestUserId = 12204;
        for (let n = 0; n < 3; n++) {
            const retry = await choose();
            assert.strictEqual(retry.uid, uid);
            retry.resetAttempts();
        }
        assert.strictEqual((await choose()).uid, uid);
        const transient = { install(id, options) {
            assert.strictEqual(workerForRetry.reinstall(fresh, id, options, true), undefined);
            return workerForRetry.choose(id, ids, options);
        } };
        const again = await workerForRetry.reinstall(transient, 'stock', {}, false);
        assert.strictEqual(again.uid, uid);
        ids._highestUserId = uid;
        assert.strictEqual((await choose()).uid, uid);
        assert.deepStrictEqual(ids._usedUserIds, [uid]);
        ids._highestUserId = 12205;
        fs.mkdirSync(root + 'oap_12204');
        assert.deepStrictEqual(await choose(), { uid: 12205 });
        assert.deepStrictEqual(ids._usedUserIds, [uid, 12205]);
        ids.releaseUserId(12205);
        ids._highestUserId = uid;
        const stat = owners.lstatSync;
        owners.lstatSync = file => Object.assign(stat(file), { dev: file === home + 'kvs' ? 78 : device });
        await refuses(/pool full/);
        owners.lstatSync = stat;
        owners.unlinkSync = () => { throw Error('read only'); };
        worker(false).complete('stock');
        assert.throws(() => worker(false).before('stock'), /read only/);
        delete owners.unlinkSync;
        fs.renameSync(home + 'data', home + 'old');
        fs.mkdirSync(home + 'data');
        await refuses(/pool full/);
        ids._highestUserId = 12205;
        ids._usedUserIds = [];
        assert.deepStrictEqual(await choose(), { uid: 12205 });
        assert.ok(fs.statSync(home + 'old').isDirectory());
        worker(false).before('stock');
        assert.ok(!fs.existsSync(data + '.mgu-update-stock'));
    } finally { rmrf(root); }
});

/* AppManager.install's failed-fresh-install cleanup in MainApp's shape,
 * written for this test around the fresh-install-cleanup anchor. */
function freshCleanup(patch, control) {
    const text = 'return function(userId){let appPackageFolder;return ' + control + '.getAppPackageFolderPathAsync(userId)' +
        '.then(_appPackageFolder=>(' + patch[0] + ')).then(()=>this.userIdManager.releaseUserId(userId))' +
        '.catch(()=>this.warned.push(appPackageFolder))}';
    const patched = patcher.applyPatches(text, [patch]);
    assert.notStrictEqual(patched, text);
    return (folders) => {
        const ctx = { released: [], warned: [], calls: [] };
        ctx.userIdManager = { releaseUserId: (u) => ctx.released.push(u) };
        const f = Object.assign({ getAppPackageFolderPathAsync: (u) => Promise.resolve('/oap_' + u),
            removeFolder: (p) => {
                ctx.calls.push('removeFolder ' + p);
                return Promise.resolve();
            } }, folders(ctx));
        ctx[control.split('.')[1]] = f;
        return new Function(patched)().call(ctx, 12210).then(() => ctx);
    };
}

test('fresh-install-cleanup: the uid is released once removeAppPackageFolder removed the folder', () =>
    [[patcher.FIX_EDITS.appmanagement[0], 'this._appFolderControl'],
        [patcher.FIX_EDITS_21.appmanagement[1], 'this.appFolderControl']].reduce((p, c) => p.then(() => {
        assert.strictEqual(infoOf(c[0]).id, 'fresh-install-cleanup');
        const run = freshCleanup(c[0], c[1]);
        return run((ctx) => ({ removeAppPackageFolder: (u) => {
            ctx.calls.push('removeAppPackageFolder ' + u);
            return Promise.resolve();
        } })).then((ctx) => {
            assert.deepStrictEqual([ctx.calls, ctx.released, ctx.warned], [['removeAppPackageFolder 12210'], [12210], []]);
            return run((ctx) => ({ removeAppPackageFolder: () => {
                ctx.calls.push('removeAppPackageFolder');
                return Promise.reject(new Error('EACCES'));
            } }));
        }).then((ctx) => {
            assert.deepStrictEqual([ctx.calls, ctx.released, ctx.warned], [['removeAppPackageFolder'], [], ['/oap_12210']]);
            // no removeAppPackageFolder to call: the stock removal
            return run(() => ({}));
        }).then((ctx) => {
            assert.deepStrictEqual([ctx.calls, ctx.released], [['removeFolder /oap_12210'], [12210]]);
        });
    }), Promise.resolve()));

let passed = 0, failed = 0, skipped = 0, partial = 0;
tests.reduce((p, t) => p.then(() => t.fn()).then((note) => {
    if (typeof note === 'string' && note.startsWith('skipped:')) {
        skipped += 1;
        console.log('skip ' + t.name + ' (' + note.slice(9) + ')');
    } else if (note && note.partial) {
        partial += 1;
        console.log('partial ' + t.name + ' (' + note.partial + ')');
    } else {
        passed += 1;
        console.log('ok   ' + t.name);
    }
}, (e) => {
    failed += 1;
    console.log('FAIL ' + t.name + '\n     ' + (e.stack || e).toString().split('\n').join('\n     '));
}), Promise.resolve()).then(() => {
    console.log(passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped, ' + partial + ' partial');
    process.exitCode = failed ? 1 : 0;
});
