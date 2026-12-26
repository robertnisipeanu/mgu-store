'use strict';
/**
 * The app manager's node child with the in-place hook, for the deploy
 * tests: node fake_inplace.js <fallback copy>. It becomes the running
 * manager (its pid in $FAKE_MGR_PIDFILE and $FAKE_MGR_PIDFILE.inplace,
 * /proc/<pid>/stat started now) and runs the copy's start() with an
 * appManager whose install, update and uninstall are fake_manager.js's, an
 * appRegistry that reads the registry entries, and a logger writing to
 * $FAKE_MGR_LOG. It runs until killed (a bounce kills it).
 *
 * $FAKE_INPLACE: "fail" rejects every install, update and uninstall (with
 * $FAKE_INPLACE_ERROR as the error's text when set, and a reason,
 * $FAKE_INPLACE_REASON, else FAKE_FAILURE without $FAKE_INPLACE_ERROR), "hang"
 * never settles them, "refuse" has the registry name every app (an install is
 * refused), "self" starts installing an app custom_apps.json lists by
 * itself when the hook first looks it up, registered but without its
 * installationSource, which it sets 1.5 s later (the hook refuses the
 * install meanwhile), "failafter" installs or updates and then rejects
 * with $FAKE_INPLACE_REASON, "reject" has the installer reject each
 * install and update as MainApp's does when generateSomeipInterfaces
 * refuses the manifest: an update after it unregistered the app and
 * removed its folders (fake_manager.js rejectedUpdate), an install with
 * nothing left, both with $FAKE_INPLACE_REASON or UPDATE_FAILED, "blink"
 * leaves the pid file empty for 400 ms at the start of each install or
 * update (no manager in ps), "respawn" puts another pid in the pid file at
 * the start of each install or update (oapcontroller respawned the
 * manager) and never settles it, "deaf" announces the hook but never reads
 * a request, "late" announces it 1.5 s after the start.
 * $FAKE_MGR_PASS_MS: the start-up provisioning pass that many ms after the
 * start (fake_manager.js startupPass).
 * $FAKE_INPLACE_FOR: the methods (install, update, uninstall) the mode
 * applies to, comma-separated; all without it. $FAKE_INPLACE_DEAF_FOR: the
 * hook does not see a request for those methods (comma-separated), which it
 * then never takes. $FAKE_INPLACE_GONE_AFTER: once
 * an operation of that method has run, the manager is gone (no manager runs).
 * $FAKE_INPLACE_PROVISIONED: an update of an app that neither
 * custom_apps.json nor $FAKE_MGR_SECTIONS listed at this start is refused
 * as MainApp refuses a disabled app's.
 *
 * Several updates in one request (the hook's batch; iDrive 7) need the stub's
 * registry, IPC layer and child, which are here unless $FAKE_INPLACE_NO_BATCH
 * is set. With $FAKE_INPLACE_STEP_MS an update goes in MainApp's steps, that
 * long apart: "before", its permissions taken away, "gone", the app unregistered
 * with its folders gone and uids.txt written, "half", its permissions given,
 * the new version in place and registered, uids.txt written, "after". $FAKE_INPLACE_BAD: ids whose update is rejected
 * before the app is unregistered; $FAKE_INPLACE_REJECT: after it;
 * $FAKE_INPLACE_HANG: ids that hang there. $FAKE_INPLACE_UNKNOWN_MS: how long
 * after the first request provisioning has not reached $FAKE_INPLACE_UNKNOWN (all
 * without it), whose updates are refused as disabled until then; with
 * $FAKE_INPLACE_PROVISIONED an app not listed at this start is disabled.
 * $FAKE_INPLACE_NO_TRS: trigger_service is not registered. $FAKE_INPLACE_QUEUE_MS:
 * how long something else holds the installer's queue from the start. $FAKE_INPLACE_CUT,
 * "<what>:<id>:<step>": what stops at that step of that app's update, once:
 * "power" (the deploy tool that asked and the manager), "manager" (it dies
 * and oapcontroller, fake_manager.js, starts another), "child" (the
 * AppManagement child: the updates under way are rejected), "tool" (the
 * deploy tool alone). $FAKE_LOAD: what /proc
 * says is busy, whatever the host does: "none", or "cpu", "manager" or
 * "memory". The hook's seconds pass 20 times as fast with those, or with
 * $FAKE_INPLACE_FAST.
 * $FAKE_ACL: a folder. The child starts the manager's src/scripts/aclManager.js
 * (fake_acl.js, whose permissions are kept there) for each app's uninstall and install, as MainApp's
 * does: an uninstall's failure is ignored, an install's fails the update with
 * the app unregistered. It asks for the scripts' folder before each, and for the
 * certificate script as well, which only the manager's own folder may answer. The helper's client
 * runs in BusyBox's sh, as on the head unit.
 * $FAKE_ACL_LATE, "<ms>:own" or "<ms>:child": as the child stops, the
 * manager's aclManager.js is still taking that app's permissions away, for ms
 * more; left alone, or waited for by a child that lives.
 * $FAKE_INPLACE_TICK_MS: what the hook's every second takes. The log
 * says when an update begins and ends, each ping, each check of
 * trigger_service, writes of uids.txt that overlap, and what goes to the
 * installation status file.
 *
 * On a fake iDrive 8 ($FAKE_MGR_DIR oap-mainapp21) it is MainApp-21: the
 * stub's members have no underscore, and the controller takes install(id,
 * {requestSource}) and update(id, {updateType, requestSource}), failing
 * any call that does not ask for the preinstalled package.
 */
const fs = require('fs');
const path = require('path');
const fake = require('./fake_manager.js');

const env = process.env;
const cp = require('child_process');
const allMode = env.FAKE_INPLACE || '';
const modeFor = (m) => (!env.FAKE_INPLACE_FOR || env.FAKE_INPLACE_FOR.split(',').indexOf(m) >= 0 ? allMode : '');
let mode = allMode;
const btime = Number(/btime (\d+)/.exec(fs.readFileSync(env.MGU_DEPLOY_PROC_STAT, 'utf8'))[1]);
const stat = path.join(env.MGU_DEPLOY_PROC, String(process.pid), 'stat');
fs.mkdirSync(path.dirname(stat), { recursive: true });
// by the unit's uptime when it has one, as the kernel counts both; else from the boot time, a whole second
let ticks = Math.round((Date.now() / 1000 - btime) * 100);
try { ticks = Math.floor(parseFloat(fs.readFileSync(path.join(env.MGU_DEPLOY_PROC, 'uptime'), 'utf8')) * 100) || ticks; } catch (e) { /* none */ }
fs.writeFileSync(stat, `${process.pid} (node) S 1 ${process.pid} ${process.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${ticks} 0 0\n`);
fake.asManager(process.pid);
fs.writeFileSync(`${env.FAKE_MGR_PIDFILE}.inplace`, String(process.pid));
fs.writeFileSync(env.FAKE_MGR_PIDFILE, String(process.pid));

const data = path.join(env.MGU_DEPLOY_OAP, 'oap_12201', 'data');
const entry = (id) => path.join(data, 'apps', `${id}.json`);
const listed = (id) => {
    try { return id in JSON.parse(fs.readFileSync(path.join(data, 'custom_apps.json'), 'utf8')); } catch (e) { return false; }
};
const listedAtStart = (() => {
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch (e) { return {}; } };
    return Object.assign({}, env.FAKE_MGR_SECTIONS ? read(env.FAKE_MGR_SECTIONS) : {}, read(path.join(data, 'custom_apps.json')));
})();
const batch = env.FAKE_MGR_DIR !== 'oap-mainapp21' && !env.FAKE_INPLACE_NO_BATCH;
let writing = 0;
let asked = 0;
const unknown = (id) => {
    asked = asked || Date.now();
    if (env.FAKE_INPLACE_UNKNOWN && env.FAKE_INPLACE_UNKNOWN.split(',').indexOf(id) < 0) return false;
    return Date.now() - asked < Number(env.FAKE_INPLACE_UNKNOWN_MS || 0);
};
const appRegistry = {
    // as MainApp's: the lines are those registered as the write begins, the file is written later
    writeUidAppNameMappingFile: () => {
        const lines = fake.uidLines();
        writing += 1;
        if (writing > 1) fake.log('uids.txt written twice at once');
        return delay(15).then(() => {
            writing -= 1;
            fs.writeFileSync(path.join(data, '..', 'security', 'uids.txt'), lines.join('\n'));
        });
    },
    getById: (id) => {
        if (batch && id === 'trigger_service') return env.FAKE_INPLACE_NO_TRS ? null : { id };
        if (modeFor('install') === 'self' && !fs.existsSync(entry(id)) && listed(id) && fake.install(id, ' on its own', null)) {
            setTimeout(() => {
                const e = JSON.parse(fs.readFileSync(entry(id), 'utf8'));
                fs.writeFileSync(entry(id), JSON.stringify(Object.assign(e, { installationSource: 'PREINSTALLED' })));
                fake.log(`finished ${id} on its own`);
            }, 1500);
        }
        return modeFor('install') === 'refuse' || fs.existsSync(entry(id)) ? { id, isEnabled: () => (unknown(id) ? null : enabledAtStart(id)) } : null;
    }
};
const enabledAtStart = (id) => !env.FAKE_INPLACE_PROVISIONED || id in listedAtStart;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = (fn) => {
    if (mode === 'fail') {
        const e = new Error(env.FAKE_INPLACE_ERROR || 'fake failure');
        if (env.FAKE_INPLACE_REASON || !env.FAKE_INPLACE_ERROR) e.reason = env.FAKE_INPLACE_REASON || 'FAKE_FAILURE';
        return Promise.reject(e);
    }
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'respawn') {
        const pid = process.pid + 900000;
        fs.mkdirSync(path.join(env.MGU_DEPLOY_PROC, String(pid)), { recursive: true });
        fs.writeFileSync(path.join(env.MGU_DEPLOY_PROC, String(pid), 'stat'), `${pid} (node) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ` +
            `${Math.round((Date.now() / 1000 - btime) * 100)} 0 0\n`);
        fs.writeFileSync(env.FAKE_MGR_PIDFILE, String(pid));
        return new Promise(() => {});
    }
    if (mode === 'reject') {
        return delay(100).then(fn).then(() => {
            throw Object.assign(new Error('fake rejection'), { reason: env.FAKE_INPLACE_REASON || 'UPDATE_FAILED' });
        });
    }
    if (mode === 'blink') {
        fs.writeFileSync(env.FAKE_MGR_PIDFILE, '');
        return delay(400).then(() => fs.writeFileSync(env.FAKE_MGR_PIDFILE, String(process.pid))).then(fn);
    }
    if (mode === 'failafter') {
        return delay(100).then(fn).then(() => {
            throw Object.assign(new Error('fake failure after the install'), { reason: env.FAKE_INPLACE_REASON });
        });
    }
    return delay(100).then(fn);
};
/* The installer, as MainApp's AppManagerStub: install, update and
 * uninstall are queued, and run through _callMethod in an AppManagement child that
 * _fork starts ($FAKE_INPLACE_FORK_MS). */
const id8 = env.FAKE_MGR_DIR === 'oap-mainapp21';
const u = id8 ? '' : '_';
const preinstalled = (opts) => !id8 || (opts && opts.requestSource === 'PREINSTALLED');
let stubQueue = Promise.resolve();
const ids = (v) => (env[v] || '').split(',').filter(Boolean);
const trs = () => {
    fake.log('trigger_service checked');
    return Promise.reject(Object.assign(new Error('no newer trigger_service'), { reason: 'APP_ALREADY_UPDATED' }));
};
let active = [];
let cutDone = false;
/* $FAKE_ACL_LATE's aclManager.js, which takes id's permissions away: a process of its own, or of an
 * AppManagement child, by its command line, that waits for it. */
function lateUninstall(id) {
    const [, whose] = (env.FAKE_ACL_LATE || '').split(':');
    if (!whose) return;
    const args = [path.join(env.MGU_DEPLOY_MAINAPP, 'src/scripts/aclManager.js'), 'uninstall', id, String(JSON.parse(fs.readFileSync(entry(id), 'utf8')).userId)];
    const waits = "require('child_process').spawn(process.execPath, JSON.parse(process.env.ARGS), { stdio: 'ignore' }).on('exit', () => process.exit())";
    require('child_process').spawn(process.execPath, whose === 'child' ? ['-e', waits, '/AppManagement/AppManagement'] : args,
        { detached: true, stdio: 'ignore', env: Object.assign({}, env, { ARGS: JSON.stringify(args) }) }).unref();
}
function cutAt(id, step) {
    const [what, app, at] = (env.FAKE_INPLACE_CUT || '').split(':');
    if (cutDone || app !== id || at !== step) return null;
    cutDone = true;
    fake.log(`cut ${what} at ${id} ${step}`);
    if (what === 'power' || what === 'tool') {
        process.kill(Number(fs.readFileSync(path.join(env.MGU_DEPLOY_VAR_OPT, 'mgu-deploy/lock'), 'utf8').split(' ')[0]), 'SIGKILL');
        if (what === 'power') process.kill(process.pid, 'SIGKILL');
    } else if (what === 'manager') {
        require('child_process').spawn(process.execPath, [path.join(__dirname, 'fake_manager.js'), String(process.pid)],
            { detached: true, stdio: 'ignore', env: Object.assign({}, env, { FAKE_MGR_HOOK: '1', FAKE_MGR_HOMES_HELD: '1', FAKE_INPLACE_CUT: '' }) }).unref();
        // dead from here on: nothing goes on until fake_manager.js has killed it
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    } else if (what === 'child') {
        lateUninstall(id);
        stub._childProcess = null;
        stub._ipc = null;
        active.splice(0).forEach((reject) => reject(new Error('AppManagerStub::_callMethod appManager.update() failed due to Error: DISCONNECTED')));
    }
    return null;
}
/* The child's start of the permissions script, by the folder MainApp's side of the channel answers. */
const ACL_SCRIPT = 'src/scripts/aclManager.js';
const folders = { getMainAppFolder: () => env.MGU_DEPLOY_MAINAPP, getValidAppSecurityFolder: () => 'security' };
const inSh = (file, args) => (file.startsWith(env.MGU_DEPLOY_MAINAPP) ? [process.execPath, [file].concat(args)] : ['busybox', ['sh', file].concat(args)]);
if (env.FAKE_ACL) {
    process.argv[1] = path.join(env.MGU_DEPLOY_MAINAPP, 'src/main.js');
    const execFile = cp.execFile;
    cp.execFile = (file, args, ...more) => (file.endsWith(ACL_SCRIPT) ? execFile(...inSh(file, args), ...more) : execFile(file, args, ...more));
}
function permissions(action, id, uid) {
    if (!env.FAKE_ACL) return Promise.resolve();
    const ask = (m) => Promise.resolve().then(() => stub._ipc._instances.appFolderControl[m](uid));
    const cert = Promise.all([ask('getValidAppSecurityFolder'), ask('getMainAppFolder')])
        .then(([, dir]) => dir !== env.MGU_DEPLOY_MAINAPP && fake.log(`the certificate script from ${dir}`));
    return cert.then(() => ask('getMainAppFolder')).then((dir) => new Promise((resolve, reject) => {
        const child = cp.spawn(...inSh(path.join(dir, ACL_SCRIPT), [action, id, String(uid)]), { stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`_processPermissions ${action} permissions for ${id} failed. Exit code ${code}.`))));
    }));
}
/* An update in MainApp's steps; rejected with the child. */
function stepped(id) {
    const ms = Number(env.FAKE_INPLACE_STEP_MS);
    const rejected = (why) => Object.assign(new Error(why), { reason: 'UPDATE_FAILED' });
    let alive = true;
    const live = (v) => (alive ? v : new Promise(() => {}));
    fake.log(`begin ${id}`);
    return new Promise((resolve, reject) => {
        const gone = (e) => { alive = false; reject(e); };
        active.push(gone);
        const app = stub._ipc && stub._ipc._instances.app;
        (app ? app.isEnabled('trigger_service') : Promise.resolve(true)).then((on) => on && fake.log(`trigger_service checked by ${id}`))
            .then(() => delay(ms)).then(live).then(() => cutAt(id, 'before')).then(live).then(() => {
                if (unknown(id) || !enabledAtStart(id)) {
                    throw new Error(`AppManagerStub::_callMethod appManager.update(${id}, PLATFORM) failed due to Error: ` +
                        `AppManager::update (${id}, PLATFORM, false) ${id} has been disabled (enabled = null / allowed = false)..`);
                }
                if (ids('FAKE_INPLACE_BAD').indexOf(id) >= 0) throw rejected(`${id} has no main file`);
                const uid = JSON.parse(fs.readFileSync(entry(id), 'utf8')).userId;
                return (env.FAKE_ACL ? permissions('uninstall', id, uid).catch(() => {}) : Promise.resolve(fake.takePermissions(id)))
                    .then(live).then(() => cutAt(id, 'gone')).then(live).then(() => [uid, fake.unregister(id)]);
            }).then(([uid, was]) => {
                return appRegistry.writeUidAppNameMappingFile().then(() => delay(ms)).then(live).then(() => cutAt(id, 'half')).then(live).then(() => {
                    if (ids('FAKE_INPLACE_REJECT').indexOf(id) >= 0) throw rejected(`${id} asks for an unknown interface`);
                    if (ids('FAKE_INPLACE_HANG').indexOf(id) >= 0) return new Promise(() => {});
                    return env.FAKE_ACL ? permissions('install', id, uid) : fake.givePermissions(id);
                }).then(live).then(() => {
                    fake.registerAgain(id, was);
                    return appRegistry.writeUidAppNameMappingFile();
                });
            }).then(live).then(() => cutAt(id, 'after')).then(() => {
                active = active.filter((x) => x !== gone);
                fake.log(`end ${id}`);
                resolve();
            }, (e) => {
                active = active.filter((x) => x !== gone);
                fake.log(`end ${id}`);
                reject(e);
            });
    });
}
const work = {
    install: (id, opts) => settle(() => {
        if (mode === 'reject') return;
        if (!preinstalled(opts) || fake.install(id, ' in place') === null) throw new Error(`no package for ${id}`);
    }),
    update: (id, mechanism) => (batch && id === 'trigger_service' ? trs() : env.FAKE_INPLACE_STEP_MS ? stepped(id) : settle(() => {
        if (env.FAKE_INPLACE_PROVISIONED && !(id in listedAtStart)) {
            throw new Error(`AppManagerStub::_callMethod appManager.update(${id}, PLATFORM,) failed due to Error: ` +
                `AppManager::update (${id}, PLATFORM, null) ${id} has been disabled (enabled = false / allowed = false)..`);
        }
        if (mode === 'reject') {
            fake.rejectedUpdate(id);
            return;
        }
        const platform = id8 ? preinstalled(mechanism) && mechanism.updateType === 'PLATFORM' : mechanism === 'PLATFORM';
        if (!platform || !fake.update(id, ' in place')) throw new Error(`no update for ${id}`);
    })),
    uninstall: (id) => settle(() => {
        if (!fake.uninstall(id, ' in place')) throw Object.assign(new Error(`${id} not installed`), { reason: 'APP_NOT_INSTALLED' });
    }),
    other: () => delay(Number(env.FAKE_INPLACE_AHEAD_MS || 0))
};
const stub = {};
stub[`${u}childProcess`] = null;
stub[`${u}forkPromise`] = null;
stub[`${u}fork`] = function () {
    if (this[`${u}childProcess`]) return Promise.resolve();
    if (!this[`${u}forkPromise`]) {
        this[`${u}forkPromise`] = delay(Number(env.FAKE_INPLACE_FORK_MS || 0)).then(() => {
            this[`${u}childProcess`] = {};
            if (batch) {
                this._ipc = { ping() { fake.log('ping'); return Promise.resolve(); },
                    _instances: { app: { isEnabled: () => Promise.resolve(true) }, appFolderControl: folders } };
            }
            this[`${u}forkPromise`] = null;
        });
    }
    return this[`${u}forkPromise`];
};
stub[`${u}callMethod`] = function (m, id, ...args) {
    return this[`${u}fork`]().then(() => batch && this._ipc.ping()).then(() => {
        mode = modeFor(m);
        return work[m](id, ...args);
    }).then((v) => {
        if (env.FAKE_INPLACE_GONE_AFTER === m) {
            setTimeout(() => {
                fs.writeFileSync(env.FAKE_MGR_PIDFILE, '');
                process.exit(0);
            }, 300);
        }
        return v;
    });
};
['install', 'update', 'uninstall', 'other'].forEach((m) => {
    stub[m] = function (id, ...args) {
        const p = stubQueue.then(() => this[`${u}callMethod`](m, id, ...args));
        stubQueue = p.catch(() => {});
        return p;
    };
});
if (batch) stub._appRegistry = appRegistry;
if (env.FAKE_ACL) stub._appFolderControl = folders;
if (env.FAKE_INPLACE_QUEUE_MS) stubQueue = delay(Number(env.FAKE_INPLACE_QUEUE_MS));
/* The controller: $FAKE_INPLACE_AHEAD_MS puts another app's operation
 * ahead of the first request in the installer's queue. */
let ahead = Number(env.FAKE_INPLACE_AHEAD_MS || 0) > 0;
const appManager = {
    appManager: stub,
    install: (id, opts) => stub.install(id, opts),
    update: (id, mechanism) => {
        if (ahead) {
            ahead = false;
            stub.other('stock_app');
        }
        return stub.update(id, mechanism);
    },
    uninstall: (id) => stub.uninstall(id),
    persistInstallationStatus: (s) => {
        fake.log(`installation status ${Object.keys(s).sort().map((id) => `${id}=${s[id].installationStatus}`).join(' ')}`);
        return Promise.resolve();
    }
};
const logger = { info: (m) => fake.log(`hook ${m}`) };
setInterval(() => {}, 1 << 30);
if (env.FAKE_MGR_PASS_MS) setTimeout(fake.startupPass, Number(env.FAKE_MGR_PASS_MS));
if (mode === 'deaf') { global.setInterval = () => null; fs.watch = () => ({ on() {}, close() {} }); }
if (env.FAKE_INPLACE_DEAF_FOR) {
    const read = fs.readFileSync, deaf = env.FAKE_INPLACE_DEAF_FOR.split(',');
    fs.readFileSync = function (f) {
        const out = read.apply(fs, arguments);
        if (typeof f === 'string' && /\/inplace\/request\.json$/.test(f)) {
            let action = null;
            try { action = JSON.parse(String(out)).action; } catch (e) { /* not a request */ }
            if (deaf.indexOf(action) >= 0) throw Object.assign(new Error(`ENOENT: ${f}`), { code: 'ENOENT' });
        }
        return out;
    };
}
if (env.FAKE_INPLACE_TICK_MS) {
    const every = global.setInterval;
    global.setInterval = (f, ms) => every(f, ms === 1e3 ? Number(env.FAKE_INPLACE_TICK_MS) : ms);
}
if (env.FAKE_LOAD) {
    const read = fs.readFileSync, up = process.uptime, from = up.call(process), KB = { none: 1000, cpu: 1000, manager: 1000, memory: 90000 };
    const fast = env.FAKE_LOAD === 'none' && !env.FAKE_INPLACE_FAST ? 1 : 20;
    process.uptime = () => from + (up.call(process) - from) * fast;
    process.execArgv = ['--max_old_space_size=100'];
    // 400 ticks a second over four cores
    const ticks = () => Math.round((process.uptime() - from) * 400);
    fs.readFileSync = function (f) {
        if (f === '/proc/stat') {
            const all = ticks(), idle = Math.round(all * (env.FAKE_LOAD === 'cpu' ? 0.05 : 0.5));
            return `cpu  ${all - idle} 0 0 ${idle} 0 0 0 0 0 0\n`;
        }
        if (f === `/proc/${process.pid}/stat`) return `1 (node) S ${'0 '.repeat(10)}${Math.round(ticks() * (env.FAKE_LOAD === 'manager' ? 0.3 : 0.1))} 0 0 0\n`;
        if (f === `/proc/${process.pid}/status`) return `RssAnon:\t${KB[env.FAKE_LOAD]} kB\nRssFile:\t95000 kB\nVmSwap:\t0 kB\n`;
        return read.apply(fs, arguments);
    };
}
setTimeout(() => require(path.resolve(process.argv[2])).start(appManager, appRegistry, logger),
    mode === 'late' ? 1500 : 0);
