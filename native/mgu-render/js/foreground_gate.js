#!/usr/bin/env node
/*
 * The foreground gate for a renderer that names it on Node (an mgu-render.conf
 * or mgu-render.local.conf of a release that ran the Node gate): runs the
 * native gate beside it with the same arguments, its reports on the same
 * descriptor, and ends as it ends.
 */
'use strict';
const path = require('path');
const cp = require('child_process');
const gate = cp.spawn(path.join(__dirname, 'foreground_gate'), process.argv.slice(2), { stdio: [0, 1, 2, 3] });
gate.on('error', (e) => { process.stderr.write(`foreground gate: ${e.message}\n`); process.exit(127); });
gate.on('exit', (code, signal) => process.exit(signal ? 1 : code));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => gate.kill(s));
