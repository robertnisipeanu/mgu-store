#!/usr/bin/env node
'use strict';
/**
 * The app manager's scripts/aclManager.js for the deploy tests, in its shape:
 * aclManager.js <install|uninstall> <app> <uid> gives the app its
 * permissions (fake_manager.js givePermissions' file), or takes them away (an
 * error when it has none), and ends the process with 0 or 1. Each call is a
 * line in $FAKE_ACL/log: action, app, uid, and "own" or "helper", whether it
 * is a process of its own.
 * $FAKE_ACL/fail, lines "<how>:<action>:<app>": what that call does, once:
 * when it is not a process of its own "fail" (it does nothing and ends with
 * 1), "die" (the process is killed) or "hang" (it never ends, but does what
 * it was asked late, after 12 s); in either "slow<ms>" (it does so after
 * that time, and ends).
 */
const fs = require('fs');
const path = require('path');

const dir = process.env.FAKE_ACL;
const own = require.main === module;
const [, , action, app, uid] = process.argv;
const file = path.join(`${process.env.FAKE_MGR_PIDFILE}.permissions`, app);
const change = () => {
    if (action === 'install') fs.writeFileSync(file, '');
    else fs.unlinkSync(file);
};
fs.appendFileSync(path.join(dir, 'log'), `${action} ${app} ${uid} ${own ? 'own' : 'helper'}\n`);
let how = null;
const asked = fs.existsSync(path.join(dir, 'fail')) ? fs.readFileSync(path.join(dir, 'fail'), 'utf8').split('\n') : [];
const i = asked.findIndex((l) => l.endsWith(`:${action}:${app}`) && (!own || l.startsWith('slow')));
if (i >= 0) {
    how = asked.splice(i, 1)[0].split(':')[0];
    fs.writeFileSync(path.join(dir, 'fail'), asked.join('\n'));
}
if (how === 'die') process.kill(process.pid, 'SIGKILL');
setTimeout(() => {
    if (how === 'fail') return process.exit(1);
    try { change(); } catch (e) { return process.exit(1); }
    return how === 'hang' ? null : process.exit(0);
}, how === 'hang' ? 12000 : Number((/^slow(\d+)$/.exec(how) || [])[1] || 60));
