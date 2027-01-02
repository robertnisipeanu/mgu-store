'use strict';
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const cli = path.resolve(__dirname, '../release.js');
process.env.MGU_PUBLISH = 'github:example/test';
process.env.MGU_PUBLISH_VISIBILITY = 'any';
for (const args of [['publish', '--dryrun'], ['publish', 'a', '--stamped'], ['build', '--dry-run'], ['stamp', '--dry-run']]) {
    const run = cp.spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.strictEqual(run.status, 1);
    assert.match(run.stderr, /unknown option|choose component IDs/);
}

const { unmetRequires } = require(cli);
const entry = (id, dep) => ({ id, version: '1.0.0', requires: dep ? { [dep]: '1.0.0' } : {} });
const kept = new Map([['a', entry('a', 'b')]]);
const updates = [entry('b', 'c'), entry('c', 'a')];
assert.match(unmetRequires(updates, kept).join(), /a -> b -> c -> a/);
assert.deepStrictEqual(unmetRequires([...updates, entry('a')], kept), []);

const target = require('../publish.js');
const pkg = entry('a');
pkg.artifact = { size: 4, sha256: require('crypto').createHash('sha256').update('good').digest('hex') };
const changes = [];
const asset = { id: 1, size: 4, browser_download_url: 'url' };
let downloaded;
cp.execFileSync = (cmd, args) => {
    assert.strictEqual(cmd, 'gh');
    if (args[0] === 'api' && args[1] === '-X') changes.push(args[2]);
    else if (args[0] === 'api') return JSON.stringify({ assets: [asset], private: false });
    else if (args[1] === 'upload') changes.push('upload');
    else {
        assert.strictEqual(args[1], 'download');
        if (downloaded === undefined) throw new Error('network error');
        fs.writeFileSync(args[args.indexOf('-O') + 1], downloaded);
    }
};
const resume = () => target.uploadArtifact(pkg, 'a.tgz');
assert.throws(resume, /network error/);
downloaded = 'go';
assert.throws(resume, /incomplete download/);
downloaded = 'good';
assert.strictEqual(resume(), 'url');
assert.deepStrictEqual(changes, []);
downloaded = 'bad!';
assert.strictEqual(resume(), 'url');
assert.deepStrictEqual(changes, ['DELETE', 'upload']);

const other = Array(100).fill({ context: 'other' });
const newest = { context: 'build', state: 'failure' };
let pages = [other, [newest, { context: 'build', state: 'success' }]];
cp.execFileSync = (cmd, args) => {
    const page = new URL(args[1], 'https://api.github.com/').searchParams.get('page');
    if (!pages[page - 1]) throw new Error('page unavailable');
    return JSON.stringify(pages[page - 1]);
};
assert.deepStrictEqual(target.commitStatus('abc', 'build'), newest);
assert.strictEqual(target.commitStatus('abc', 'missing'), null);
pages = [other];
assert.throws(() => target.commitStatus('abc', 'build'), /page unavailable/);
