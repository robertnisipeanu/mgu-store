'use strict';
/**
 * node updater.js <args>: the native updater (mgu-updaterd, beside this file)
 * run with the same arguments, for whatever starts the updater with Node: a
 * supervisor of an earlier version still running after the update (until
 * the next start of the head unit) and installers that run
 * `node updater.js check`. Signals go on to it; its exit status (75: hand
 * over to the next version) is this one's.
 */
const path = require('path');
const cp = require('child_process');

const child = cp.spawn(path.join(__dirname, 'mgu-updaterd'), process.argv.slice(2), { stdio: 'inherit' });
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((sig) => process.on(sig, () => child.kill(sig)));
child.on('error', (err) => {
    console.error(`mgu-updaterd: ${err.message}`);
    process.exit(1);
});
child.on('exit', (code, signal) => process.exit(signal ? 1 : code));
