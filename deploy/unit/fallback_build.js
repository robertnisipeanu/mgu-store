#!/usr/bin/env node
'use strict';
/**
 * Builds the provisioning-fallback copy of the app manager's main.js
 * from the stock file as it stands now:
 *
 *   node fallback_build.js <stock main.js> <copy out> [custom_apps.json [in-place request file [run folder]]]
 *
 * The copy carries one fallback in ProvisioningNotifier, from
 * custom_apps.json, a map of appId to its provisioning flags
 * ("-enabled", "-allowed", "-appStartType", "-userLoginRequired",
 * "-updateMechanism"; one it leaves out is "true" for "-enabled" and
 * "-allowed", else as mgu-deploy writes it):
 *  - an app with no entry in MainApp's installable_apps list takes one
 *    ({"#text": appId, ...flags}, the shape modifyInstallableApps handles);
 *  - an app whose own provisioning section is missing or empty takes its
 *    flags as that section, which gives it its tile and start type.
 * An app provisioning names keeps its provisioned entry and section; an
 * app in neither list is unchanged.
 *
 * It also carries the in-place install hook (inplaceSource): once MainApp
 * has initialized, the running manager installs or updates one app from
 * its preinstalled package, or uninstalls one, on request, through its own
 * install(), update() or uninstall(), so only that app stops and starts
 * (or stops and goes, its tile with it). The request file defaults
 * to /var/opt/mgu-deploy/inplace/request.json; the manager answers in
 * mgu-deploy-inplace.json beside custom_apps.json. On iDrive 7 it also
 * takes several updates in one request and makes BATCH_AT_ONCE of them at
 * a time, one more while their permissions go through one helper process (batchHook, aclHelper).
 *
 * Both fallback anchors must occur exactly once in the stock file. Any
 * other count refuses the build: exit 3, nothing written, so the boot unit
 * logs the refusal and leaves the stock file in effect. The hook's anchor
 * (INPLACE_ANCHOR, or INPLACE_ANCHOR_6_4_8) is optional: unless exactly one
 * of them occurs exactly once, the copy is built without the hook, and
 * says so on stdout. Exit 2 is a usage error, exit
 * 1 any other failure. Runs under Node 8.
 *
 * iDrive 8's MainApp-21 (its provisioning anchor ID8.hookAnchor) takes
 * its own variant, which gives our apps what their das lines give them
 * (mgu-deploy's dasAppLine and dasEnableLine) whatever provisioning
 * Telematics serves:
 *  - a listed app whose own section is missing or empty takes its flags
 *    as that section (MainApp-21 asks provisioning for the section of
 *    every app it has registered);
 *  - a listed app with its package in MainApp-21's preinstalled_apps
 *    (<id>@<version>.tgz) and no entry in main_app's installable_apps
 *    takes one ({"#text": appId, "-supportedECUs": "HU",
 *    "-initialPreferPreinstalled": "true"}), so MainApp-21 installs it from
 *    that package, never from the backend, whenever it is not registered:
 *    after oapcontroller's wipe, a registry entry lost, or an update
 *    applied at the start.
 * Neither waits on the guard: the das files give the same to MainApp-21
 * with no guard at all. The hook calls install(app, {requestSource:
 * "PREINSTALLED"}) and update(app, {updateType: "PLATFORM", requestSource:
 * "PREINSTALLED"}), so neither asks the backend. Every edit runs inside
 * try/catch, and all three anchors must occur exactly once (exit 3
 * otherwise).
 *
 * On iDrive 7 the copy also puts our apps first in MainApp's install queue
 * (firstSources): an install or update of an app custom_apps.json lists
 * goes right behind the one running, ahead of the others waiting, and
 * starts without the network-retry delay others left. Without
 * ConnectedDrive, MainApp tries each of BMW's online apps again at every
 * start; each fails after its network retries and goes back to the end of
 * the queue, and the delay between tries doubles from 40 s for every app
 * behind them. Its two anchors are
 * optional, as the hook's: when either does not occur exactly once, the
 * copy is built without it, and says so on stdout.
 *
 * On iDrive 7 the copy first looks whether it is the second MainApp on a
 * new copy whose first one died early, and then runs the one before
 * (trialSource; fallback_pair.js, which builds and changes the copy).
 *
 * Every edit of the iDrive 7 copy also waits on its guard (guardSource7):
 * when a manager mgu-deploy restarted died within the watch after its
 * start, the copy runs as the stock file for the rest of the boot. On
 * iDrive 8 the hook alone waits on its guard (guardSource), which is off
 * for the rest of the boot once a MainApp-21 died during an in-place
 * change of the hook or within the watch after it.
 */
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var MARK = '/* mgu-deploy provisioning fallback */';
var CLASS_ANCHOR = 'class ProvisioningNotifier ';
var HOOK_ANCHOR = 'isMainapp&&section===mainAppSection&&(newProvisioning.';
var INPLACE_MARK = '/* mgu-deploy in-place install */';
var INPLACE_ANCHOR = 'mainApp.init()}).then(()=>{';
/* MainApp 6.4.8 initializes its bookmark controller beside MainApp */
var INPLACE_ANCHOR_6_4_8 = 'Promise.all([mainApp.init(),bookmarkController.init()])}).then(()=>{';
var TRIAL_MARK = '/* mgu-deploy first start */';
var FIRST_MARK = '/* mgu-deploy apps first */';
/* the end of MainApp's own makeMethodQueued module (utils/makeMethodQueued, the one the
 * controller requires; oap-sdk's copy of it is another module), where its queues are in scope */
var QUEUE_ANCHOR = 'module.exports={makeMethodQueued:makeMethodQueued,unqueueMethodCall:unqueueMethodCall,' +
    'getCurrentOperationPromise:getCurrentOperationPromise,onQueueIdle:onQueueIdle,configureQueue:configureQueue};';
/* AppManagementController's constructor, which queues its installs and updates */
var CONTROLLER_ANCHOR = 'this.queuedRecursiveRetry=makeMethodQueued_1.makeMethodQueued(this,this.queuedRecursiveRetry,!0)';

/* The flags an entry does not name: idrive7-apps' installer lists its apps
 * in the same file with "-appStartType" and "-userLoginRequired" alone. */
var DEFAULT_FLAGS = { '-enabled': 'true', '-allowed': 'true', '-appStartType': 'manually',
    '-userLoginRequired': 'false', '-updateMechanism': 'PLATFORM' };

/* oapcontroller wipes every app at the third MainApp death inside its alive
 * window, and a bounce by mgu-deploy is the first. mgu-deploy records each
 * bounce in the guard file ({boot, bounce: {at, pid, watchMs}}, and the
 * manager it watches after it as watch: {pid, start}); the first load after
 * the bounce claims it (first: {pid, start}). A later load whose process
 * started within watchMs of that claimed or watched manager's start means
 * it died there: the guard, evaluated once as the copy loads, is off and
 * says so in the file (off), and the copy runs as the stock file for the
 * rest of the boot. Times are the uptimes (up) both sides record, or, where
 * one has none, the clock's, which the head unit sets some time after its start. Without a bounce in this boot, or when the guard
 * cannot read or write its file, it is on. */
function guardSource7(guardPath) {
    return 'const __mguDeployGuard=(()=>{try{const fs=require("fs"),G=' + JSON.stringify(guardPath) +
        ',boot=fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim(),' +
        'start=Date.now()-Math.round(1e3*process.uptime()),up=require("os").uptime()-process.uptime(),N=v=>"number"==typeof v;let g=null;' +
        'try{g=JSON.parse(fs.readFileSync(G,"utf8"))}catch(e){}' +
        'if(!g||g.boot!==boot)return{on:!0,why:null};' +
        'const b=g.bounce,save=()=>{fs.writeFileSync(G+".tmp",JSON.stringify(g)+"\\n"),fs.renameSync(G+".tmp",G)},' +
        'gone=[g.first,g.watch].filter(m=>m&&m.pid!==process.pid&&b&&(N(m.up)?up<m.up+b.watchMs/1e3:start<m.start+b.watchMs))[0];' +
        'let why=g.off||(gone?`MainApp restarted ${Math.round(N(gone.up)?up-gone.up:(start-gone.start)/1e3)}s after mgu-deploy restarted it`:null);' +
        'why?g.off||(g.off=why,save()):b&&!g.first&&(N(b.up)?up>=b.up-2:start>=b.at-2e3)&&(g.first={pid:process.pid,start:start,up:up},save());' +
        'return{on:!why,why:why}}catch(e){return{on:!0,why:null}}})();global.__mguDeployGuard=__mguDeployGuard;';
}
function helperSource(listPath) {
    return MARK + guardSource7(path.join(path.dirname(listPath), 'mgu-deploy-guard.json')) +
        'let __mguListKey=null,__mguListVal={};' +
        'const __mguDeployFallbackList=()=>{try{' +
        'const fs=require("fs"),F=' + JSON.stringify(listPath) + ',st=fs.statSync(F),' +
        'k=st.size+":"+(typeof st.mtimeMs==="number"?st.mtimeMs:st.mtime.getTime())+":"+(st.ino||0);' +
        'if(k===__mguListKey)return __mguListVal;' +
        'const c=JSON.parse(fs.readFileSync(F,"utf8"));' +
        '__mguListVal=c&&typeof c==="object"?Object.keys(c).reduce((o,id)=>(o[id]=Object.assign({},' +
        JSON.stringify(DEFAULT_FLAGS) + ',c[id]),o),{}):{};' +
        '__mguListKey=k;return __mguListVal}catch(e){__mguListKey=null;__mguListVal={};return{}}};' +
        'const __mguDeployFallbackApps=()=>{const c=__mguDeployFallbackList();' +
        'return Object.keys(c).map(id=>Object.assign({"#text":id,"-supportedECUs":"HU,RSE_LEFT,RSE_RIGHT"},c[id]))};';
}
var HOOK = 'if(!__mguDeployGuard.on);else if(isMainapp&&section===mainAppSection){' +
    'const __have=((newProvisioning.installable_apps||{}).app||[]);' +
    'const __haveList=Array.isArray(__have)?__have:[__have];' +
    'const __missing=__mguDeployFallbackApps().filter(a=>!__haveList.some(h=>h["#text"]===a["#text"]));' +
    '__missing.length&&(newProvisioning.installable_apps={app:__haveList.concat(__missing)})}' +
    'else if(isMainapp&&(!newProvisioning||typeof newProvisioning!=="object"||!Object.keys(newProvisioning).length)){' +
    'const __own=__mguDeployFallbackList()[section];' +
    '__own&&typeof __own==="object"&&(newProvisioning=Object.assign({},__own))}' +
    MARK + ';';

/* Runs in the app manager once MainApp has initialized, with main.js's own
 * appManager (AppManagementController; on MainApp 6.5.5 and 6.4.8, which have none,
 * the AppManagerStub itself), appRegistry and logger. It writes
 * the status file {pid, start, at, boot, up, state: "ready"} (boot, up: the
 * boot id and the uptime as it is written, which name the process whatever
 * the clock does) and reads the request
 * file as its folder changes (a watch on the folder, or on the folder above
 * it until the folder is there), and, once a watch could not be made or
 * failed (no inotify instance left for the user, say), every 5 s until it
 * watches the folder, trying again to watch each time. A request,
 * {id, app, action: "install"|"update"|"uninstall", notAfter}, counts only
 * in a folder and file owned by root (or the manager) that no group or
 * other user can write. One runs at a time:
 * the status file answers it with its id, "running" and then "done" or
 * "failed"; "refused" when it is past notAfter, malformed, or the app's
 * registration does not match the action. A failure's error is the
 * manager's reason code (UPDATE_FAILED, APP_ALREADY_UPDATED, ...), else its
 * message; with a reason code, cause carries the message, which names what
 * failed inside the installer. It runs the manager's own
 * install(app), update(app, "PLATFORM"), which takes a newer package from
 * preinstalled_apps, or uninstall(app), which stops the app, unregisters
 * it (its tile goes) and removes its folders; each touches only that app.
 * Nothing in it throws into the manager.
 *
 * It also traces the manager's installer (AppManagerStub: appManager's
 * own appManager, or appManager itself): each install, update or uninstall it queues ("q") and
 * each call it runs in its AppManagement child ("run", with
 * getLatestAvailableVersion), with app, start, end and error: the last 12
 * of the requested app's and of the others' each; and when it started
 * that child (early: a start already under way when the hook came up). While a request runs, the status file
 * carries that trace each second, with the manager's network-retry count
 * and whether a retry delay or an NSM resume is pending.
 *
 * A request that says when it was written (boot, up: the boot id and the
 * uptime) is refused by a manager that started after it: the one it was for
 * is gone. On iDrive 7 an update waits until MainApp's provisioning has
 * reached the app (batchHook's enabled), which MainApp refuses before as that
 * of a disabled app, and fails as NOT_PROVISIONED after ENABLE_WAIT_S.
 *
 * On iDrive 7 the status file's batch says that the hook takes several updates
 * in one request (0: it takes none): how many it makes at once by itself, one
 * more while its permissions helper works. The request is {id, action: "batch",
 * apps: [...], pid, notAfter, boot, up} of registered apps, whose own answer
 * is under apps in the status file (batchHook). */
/* iDrive 7: the AppManagerStub is the controller's appManager, or on
 * MainApp 6.5.5 and 6.4.8, which have no controller (ID7_NO_CONTROLLER), the hook's
 * appManager itself. */
var ID7 = { batch: true, start: 'const g=global.__mguDeployGuard;if(g&&!g.on)return void put({state:"off",why:g.why});', stub: '_',
    stamp: ',boot:(()=>{try{return fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim()}catch(e){return null}})(),up:require("os").uptime()', installer: 'mgr&&mgr.appManager', run: '"update"===r.action?B.reached(r.app).then(()=>mgr.update(r.app,"PLATFORM")):' +
    '"uninstall"===r.action?mgr.uninstall(r.app):mgr.install(r.app)', args: '(appManager,appRegistry,logger)' };
var ID7_NO_CONTROLLER = Object.assign({}, ID7, { installer: 'mgr&&(mgr.appManager||mgr)' });
/* MainApp-21: its provisioning handler's anchor, the hook's (the start-up's
 * init, whose resolution the hook follows), the AppManagerStub's member
 * names without the underscore, the controller's calls with their options,
 * and its appManager and appRegistry from MainApp itself. The hook comes up
 * only while the guard (guardSource) lets it, else it writes the status
 * file {state: "off", why} and takes no request. Its status file also
 * carries the boot id and the system's uptime at each write (boot, up), so
 * the guard of a later load judges by them, whatever the clock does. */
var ID8 = { hookAnchor: 'this.isMainapp&&section===this.mainappSection&&(newProvisioning.',
    inplaceAnchor: 'Promise.all([mainApp.init()])', stub: '', installer: 'mgr&&mgr.appManager',
    start: 'const g=global.__mguDeployGuard;if(!g||!g.on)return void put({state:"off",why:g?g.why:"no guard"});',
    stamp: ',boot:global.__mguDeployGuard&&global.__mguDeployGuard.boot,up:require("os").uptime()',
    run: '"update"===r.action?mgr.update(r.app,{updateType:"PLATFORM",requestSource:"PREINSTALLED"}):' +
        '"uninstall"===r.action?mgr.uninstall(r.app):mgr.install(r.app,{requestSource:"PREINSTALLED"})',
    args: '(mainApp.appManager,mainApp.appRegistry,logger)' };
/* In the copy's text once MainApp-21's variant lists our apps in
 * installable_apps: mgu-deploy reads from it whether the copy bound lists
 * them. */
var INSTALLABLE_MARK = '/* mgu-deploy installable */';
var HOOK_21 = 'try{if(this.isMainapp&&section===this.mainappSection){' +
    'if(newProvisioning&&typeof newProvisioning==="object"){' +
    'const __have=[].concat((newProvisioning.installable_apps||{}).app||[]),' +
    '__missing=__mguDeployInstallable().filter(a=>!__have.some(h=>h&&h["#text"]===a["#text"]));' +
    '__missing.length&&(newProvisioning.installable_apps=Object.assign({},newProvisioning.installable_apps,' +
    '{app:__have.concat(__missing)}))}}' +
    'else if(this.isMainapp&&(!newProvisioning||typeof newProvisioning!=="object"||!Object.keys(newProvisioning).length)){' +
    'const __own=__mguDeployFallbackList()[section];' +
    '__own&&typeof __own==="object"&&(newProvisioning=Object.assign({},__own),__mguDeployFilled(section))}}catch(__e){}' +
    INSTALLABLE_MARK + MARK + ';';
/* How long after an in-place change ended a MainApp-21 death still counts
 * as one the change may have caused (iDrive 7's guardWatchS). */
var GUARD_WATCH_MS = 60000;
/* MainApp-21's crash handling (oapcontroller) wipes every app's ACLs and
 * data on the third crash in a row (a MainApp-21 up 30 s ends the row).
 * The in-place hook is the only thing of the copy that acts on MainApp-21
 * by itself, so, as iDrive 7's guard does after its bounce, a MainApp-21
 * that died during one of its changes, or within GUARD_WATCH_MS after one
 * ended, runs the hook no more for the rest of the boot: the guard,
 * evaluated once as the copy loads, is off when the status file holds a
 * change of another pid written in this boot (its boot id; from a copy
 * that writes none, written since the boot by the clock), still
 * "running", or "done" or "failed" less than GUARD_WATCH_MS before this
 * process started (by the uptime it carries, else the clock). The
 * guard file (beside the status file, {boot, off}) keeps it off until the
 * next boot. A MainApp-21 that restarts for any other reason (head unit
 * sleep, a crash of its own, its init timeout) leaves it on. A guard that
 * cannot read the boot id, or its files, is on, as iDrive 7's is. */
function guardSource(guardPath, statusPath) {
    return 'const __mguDeployGuard=(()=>{try{const fs=require("fs"),G=' + JSON.stringify(guardPath) +
        ',boot=fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim(),' +
        'start=Date.now()-Math.round(1e3*process.uptime()),booted=Date.now()-1e3*require("os").uptime();let g=null,st=null;' +
        'try{g=JSON.parse(fs.readFileSync(G,"utf8"))}catch(e){}' +
        'g&&g.boot===boot||(g={boot:boot});' +
        'try{st=JSON.parse(fs.readFileSync(' + JSON.stringify(statusPath) + ',"utf8"))}catch(e){}' +
        'const up=require("os").uptime()-process.uptime(),' +
        'theirs=!!st&&st.pid!==process.pid&&("string"==typeof st.boot?st.boot===boot:st.at>booted),' +
        'after=theirs?"number"==typeof st.up?up-st.up:(start-st.at)/1e3:1/0,' +
        'why=g.off||(theirs&&"running"===st.state?`MainApp-21 restarted during the in-place ${st.action} of ${st.app}`:' +
        'theirs&&("done"===st.state||"failed"===st.state)&&after<' + GUARD_WATCH_MS / 1000 + '?' +
        '`MainApp-21 restarted ${Math.max(0,Math.round(after))}s after the in-place ${st.action} of ${st.app}`:null);' +
        'if(why&&!g.off)try{g.off=why,fs.writeFileSync(G+".tmp",JSON.stringify(g)+"\\n"),fs.renameSync(G+".tmp",G)}catch(e){}' +
        'return{on:!why,why:why,boot:boot}}catch(e){return{on:!0,why:null}}})();' +
        'global.__mguDeployGuard=__mguDeployGuard;';
}
/* Our apps for main_app's installable_apps, as their das lines list them:
 * each custom_apps.json lists whose package is in preinstalled_apps. */
function installableSource(preDir) {
    return 'const __mguDeployInstallable=()=>{try{const c=__mguDeployFallbackList(),' +
        'names=require("fs").readdirSync(' + JSON.stringify(preDir) + ');' +
        'return Object.keys(c).filter(id=>names.some(n=>n.indexOf(id+"@")===0&&/^\\d+\\.\\d+\\.\\d+\\.tgz$/.test(n.slice(id.length+1))))' +
        '.map(id=>({"#text":id,"-supportedECUs":"HU","-initialPreferPreinstalled":"true"}))}catch(e){return[]}};';
}
/* The sections the fallback filled in this MainApp-21, each once, in
 * mgu-deploy-listed.json beside custom_apps.json ({pid, apps}): status
 * reads from it whether an app the provisioning has no section for has
 * its tile. */
function filledSource(recordPath) {
    return 'const __mguDeployFilledApps=[],__mguDeployFilled=s=>{try{if(__mguDeployFilledApps.indexOf(s)>=0)return;' +
        '__mguDeployFilledApps.push(s);const fs=require("fs"),F=' + JSON.stringify(recordPath) + ';' +
        'fs.writeFileSync(F+".tmp",JSON.stringify({pid:process.pid,apps:__mguDeployFilledApps})+"\\n"),fs.renameSync(F+".tmp",F)}catch(e){}};';
}
function helperSource21(listPath, guardPath, statusPath, preDir) {
    return MARK + guardSource(guardPath, statusPath) + filledSource(path.join(path.dirname(listPath), 'mgu-deploy-listed.json')) +
        installableSource(preDir) +
        'let __mguListKey=null,__mguListVal={};' +
        'const __mguDeployFallbackList=()=>{try{' +
        'const fs=require("fs"),F=' + JSON.stringify(listPath) + ',st=fs.statSync(F),' +
        'k=st.size+":"+(typeof st.mtimeMs==="number"?st.mtimeMs:st.mtime.getTime())+":"+(st.ino||0);' +
        'if(k===__mguListKey)return __mguListVal;' +
        'const c=JSON.parse(fs.readFileSync(F,"utf8"));' +
        '__mguListVal=c&&typeof c==="object"?Object.keys(c).reduce((o,id)=>(c[id]&&typeof c[id]==="object"&&' +
        '(o[id]=Object.assign({},' + JSON.stringify(DEFAULT_FLAGS) + ',c[id])),o),{}):{};' +
        '__mguListKey=k;return __mguListVal}catch(e){__mguListKey=null;__mguListVal={};return{}}};';
}

/* The tracing of the manager's installer (AppManagerStub's members with
 * the prefix s): each install, update or uninstall it queues and each call
 * it runs, and its child's start. */
function tracerSource(s) {
    return '' +
        'if(stub&&"function"==typeof stub.' + s + 'callMethod){' +
        '["install","update","uninstall"].forEach(m=>{const f=stub[m];"function"==typeof f&&(stub[m]=' +
        'function(app){return end(add({k:"q",m:m,app:String(app),t:Date.now()}),f.apply(this,arguments))})});' +
        'const cm=stub.' + s + 'callMethod;stub.' + s + 'callMethod=function(m,app){' +
        'return end(add({k:"run",m:String(m),app:String(app),t:Date.now()}),cm.apply(this,arguments))};' +
        'const fk=stub.' + s + 'fork;"function"==typeof fk&&(stub.' + s + 'fork=function(){' +
        'const fresh=!this.' + s + 'forkPromise&&!this.' + s + 'childProcess,p=fk.apply(this,arguments);' +
        'return fresh?end(tr.fork={t:Date.now()},p):p});' +
        'stub.' + s + 'forkPromise&&(tr.fork={t:Date.now(),early:!0},end(tr.fork,stub.' + s + 'forkPromise))}';
}

/* How many apps the hook updates at once (iDrive 7); one more while its permissions helper works (aclHelper). */
var BATCH_AT_ONCE = 2;

/* For each app it updates, MainApp's AppManagement child starts BMW's
 * scripts/aclManager.js twice (uninstall, install), each time a new Node
 * process that loads 1 MB of code to send the app's joynr and then its
 * SOME/IP permissions. While several updates run, this program does it: one
 * process that keeps BMW's script loaded and runs the whole of it for each
 * call, with the arguments, user, folder and CPU group the child's own start
 * would give it.
 *   node helper.js <aclManager.js> <folder> [<oapcontrollergrouphelper.sh>]
 * It starts in MainApp's CPU group, the foreground's. With the third argument
 * it first moves itself to the background's with that script, as the child of
 * MainApp 8.1.1 and later does at its start, and ends when it cannot.
 * Each run has its own process.argv and process.exit, whose code is the
 * answer, and its own global, so calls for several apps go side by side. A
 * run's "exit" listeners are left out: the script has shut joynr down by then.
 * It says "acl ready" and "acl <code> <ms>" for each call on stdout, takes
 * "<pid> <action> <app> <uid>" from the FIFO req and answers in the FIFO
 * a.<pid> (ACL_CLIENT). Once stdin ends (the updates are over, or MainApp is
 * gone) it ends with the calls under way. */
function aclHelper(script, dir, group) {
    if (group && 0 !== require("child_process").spawnSync("uidrun", ["-u", "0", "-g", "0", "-c", group, "--", String(process.pid), "background.slice"],
        { stdio: "ignore" }).status) process.exit(1);
    const fs = require("fs"), path = require("path"), Module = require("module"), LAST_MS = 10e3;
    const load = new (require("vm").Script)("(function (exports, require, module, __filename, __dirname, process, global) { " +
        fs.readFileSync(script, "utf8").replace(/^#!.*/, "") + "\n})", { filename: script }).runInThisContext();
    const call = args => new Promise(resolve => {
        const own = new Proxy(process, { get: (p, k) => "exit" === k ? resolve : "argv" === k ? [p.execPath, script].concat(args) :
            "on" === k ? (e, f) => { "exit" === e || p.on(e, f); return own; } : "function" === typeof p[k] ? p[k].bind(p) : p[k] });
        const scope = Object.create(global), m = new Module(script, null);
        const give = (k, value) => Object.defineProperty(scope, k, { value: value, writable: true, enumerable: true, configurable: true });
        Object.keys(global).forEach(k => give(k, global[k]));
        give("process", own);
        give("global", scope);
        m.filename = script;
        m.paths = Module._nodeModulePaths(path.dirname(script));
        load.call(m.exports, m.exports, id => m.require(id), m, script, path.dirname(script), own, scope);
    }).catch(() => 1);
    let active = 0, over = false, rest = "";
    const gone = () => process.kill(process.pid, "SIGKILL");
    const take = line => {
        const args = line.split(" "), to = args.shift(), from = Date.now();
        active++;
        ("check" === args[0] ? Promise.resolve(0) : call(args)).then(code => {
            /* "r+": opened for reading too, it does not wait for a client that is gone */
            try { const fd = fs.openSync(path.join(dir, "a." + to), "r+"); fs.writeSync(fd, code + "\n"); fs.closeSync(fd); } catch (e) { /* gone */ }
            "check" === args[0] || console.log("acl " + code + " " + (Date.now() - from));
            active--;
            if (over && !active) gone();
        });
    };
    process.stdout.on("error", () => {});
    process.stdin.on("error", () => {}).on("end", () => { over = true; active ? setTimeout(gone, LAST_MS) : gone(); }).resume();
    new (require("net").Socket)({ fd: fs.openSync(path.join(dir, "req"), "r+") }).on("data", d => {
        const lines = (rest + d).split("\n");
        rest = lines.pop();
        lines.forEach(take);
    });
    fs.writeFileSync(path.join(dir, "pid"), process.pid + "\n");
    console.log("acl ready");
}
/* What the child starts instead of BMW's script while the helper runs, with
 * the same arguments: asks the helper and exits 0 once it answers 0. In every
 * other case it becomes BMW's script, and notes that in bmw.<pid>. A helper
 * that has not answered in ACL_WAIT_S (BMW's script takes about 1 s, a few on
 * a busy head unit) is killed first, so it cannot take an app's permissions
 * away after BMW's script gave them. "check" asks for an answer alone. When
 * the child that asked is gone, BMW's script is not started: nobody waits for
 * it, and the deploy tool gives the app its permissions as it puts it back. A
 * process that ended and is not collected yet has an empty command line.
 * SCRIPT: BMW's script. A redirection that fails in exec or ":" would end the
 * shell before it gets there, so there is none. */
var ACL_WAIT_S = 10;
var ACL_CLIENT = ['#!/bin/sh', 'd=${0%/src/scripts/*} r=', 'ours() { grep -qF "$d" "/proc/$p/cmdline"; }',
    '{', 'if read p <"$d/pid" && ours && mkfifo -m 600 "$d/a.$$"; then', '{',
    'echo "$$ $*" 1<>"$d/req"', 'n=0', 'while ! read -t 1 r <&3; do n=$((n+1)); [ $n -lt ' + ACL_WAIT_S + ' ] && ours || break; done',
    '} 3<>"$d/a.$$"', 'rm -f "$d/a.$$"', '[ -n "$r" ] || { ours && kill -9 "$p"; }', 'fi',
    '[ "$r" = 0 ] && exit 0', '[ "$1" = check ] && exit 1', 'grep -q . "/proc/$PPID/cmdline" || exit 1', 'echo "$*" >"$d/bmw.$$"', '} 2>/dev/null',
    "exec 'SCRIPT' \"$@\"", ''].join('\n');
/* Several updates in one slot of the AppManagerStub's own queue (iDrive 7).
 * In the copy as its source text, called with the stub, the _callMethod its
 * queue runs, the registry, the hook's manager and its log. size: how many
 * at once, 0 where MainApp has not all it needs; run(r, wanted, said)
 * settles once every app of r.apps has ended or is left ("left": not begun;
 * with alone, for a request of its own).
 *
 * BMW's own installs and an owner's uninstall wait behind the slot, as
 * behind any single update. Only updates: a fresh install takes the lowest
 * free uid, which two at once would share. What the updates share:
 *  - uids.txt, which each writes twice from the registry: the writes go one
 *    after another, and once more at the end;
 *  - trigger_service, which MainApp 8.2.0 and later updates first whenever
 *    it installs an app: checked once before, then the AppManagement child
 *    is told it is disabled, which ends its own checks;
 *  - the installation status file: one write at the end.
 * The ping before each call would replace a child that is busy for 3 s with
 * a second one: answered here while the updates run.
 *
 * oapcontroller looks at MainApp and its child every second, and treats
 * them as crashed at 25 % of all cores for 30 s or at a memory limit, which
 * restarts every app: load() measures as it does (utime and stime; the
 * private memory, RssAnon and VmSwap in kB). The memory limit is the
 * provisioned hu_ma_memory_out, which oapcontroller also gives MainApp at its
 * start as --max_old_space_size, divided by 1024. It measures from the
 * request on, and no app begins before there are figures; MainApp found at
 * 25 % may have been so for long, and counts as hot until it is not. An app
 * begins only when there is room, else after WAIT_S one at a time.
 *
 * An app MainApp has as disabled is not begun but left alone, one its
 * provisioning has not reached after WAIT_S with no other to begin.
 *
 * Once the child is gone, no other app begins: those it was updating failed.
 * wanted(): whether the deploy tool still waits for the rest.
 *
 * aclHelp ({helper, client}: aclHelper's program, ACL_CLIENT): the child asks
 * MainApp for the folder its scripts are in before each start of one. While the
 * helper works, the answer for aclManager.js is the helper's folder, where that
 * name is the client. For CertificateManager.js, asked for right after the
 * app's security folder, it is always MainApp's: uidrun runs that script from
 * there alone. A child whose code asks in any other way gets no helper. The
 * helper is not MainApp's own child, whose CPU and memory oapcontroller adds to
 * MainApp's: a shell starts it and ends. After the second call BMW's script
 * had to make in its place it is not asked again. */
function batchHook(stub, callMethod, registry, mgr, log, atOnce, aclHelp) {
    const fs = require("fs"), path = require("path"), TRS = "trigger_service", WAIT_S = 30, ENABLE_WAIT_S = 300;
    const fn = (o, m) => !!o && "function" === typeof o[m];
    const text = f => fs.readFileSync(f, "latin1");
    /* true, false, or null while provisioning has not reached app id: since MainApp's start, or since
     * the app's last update, which registers it anew. MainApp takes it in through the queue of its app
     * starts and entry points, which can take minutes. */
    const enabled = id => {
        try {
            const app = registry.getById(id), on = fn(app, "isEnabled") ? app.isEnabled() : true;
            return null === on ? null : !!on && (!fn(app, "isAllowed") || !!app.isAllowed());
        } catch (e) { return true; }
    };
    const size = fn(stub, "update") && fn(stub, "_fork") && "function" === typeof callMethod && stub._appRegistry === registry &&
        fn(registry, "getById") && fn(registry, "writeUidAppNameMappingFile") ? atOnce : 0;
    /* puts o[k] in place of what is there; returns what takes it out again */
    const put = (o, k, v) => {
        const own = Object.prototype.hasOwnProperty.call(o, k), was = o[k];
        o[k] = v;
        return () => { own ? o[k] = was : delete o[k]; };
    };
    /* the child's code; null when it cannot be read */
    const childCode = () => {
        try {
            const dir = path.join(path.dirname(process.argv[1]), "AppManagement");
            return fs.readdirSync(dir).filter(n => /\.js$/.test(n)).map(n => text(path.join(dir, n))).join("\n");
        } catch (e) { return null; }
    };
    /* the permissions helper, started; null where the child's code or MainApp has not what it needs */
    const startHelper = code => {
        const has = s => code.split(s).length - 1, folders = stub._appFolderControl;
        const h = { works: false, calls: 0, bmw: 0, slowestMs: 0 };
        let dir = null, over = false, rest = "";
        if (!code || !fn(folders, "getMainAppFolder") || has('path.join(mainappPath,"src/scripts/aclManager.js"),aclManager=spawn(scriptPath,[action,appId,userId],') !== 1 ||
            has("getMainAppFolder()") !== 1 + has("getValidAppSecurityFolder(userId),this._appFolderControl.getMainAppFolder()])")) return null;
        /* the child's move to the background's CPU group, which its scripts start in; MainApp 6.4.8's makes none */
        const moves = has("oapcontrollergrouphelper");
        if (moves && (moves !== 1 || has('"src/scripts/oapcontrollergrouphelper.sh"),[`${process.pid}`,"background.slice"],0,[0])') !== 1)) return null;
        try {
            const cp = require("child_process"), script = path.join(folders.getMainAppFolder(), "src/scripts/aclManager.js");
            if (!/^[\w./-]+$/.test(script)) return null;
            fs.accessSync(script, fs.constants.X_OK);
            dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "mgu-acl-"));
            const client = path.join(dir, "src/scripts/aclManager.js");
            fs.mkdirSync(path.join(dir, "src"));
            fs.mkdirSync(path.dirname(client));
            fs.writeFileSync(client, aclHelp.client.replace("SCRIPT", script), { mode: 0o700 });
            fs.writeFileSync(path.join(dir, "helper.js"), aclHelp.helper);
            /* pipe 3 ends the helper; at the end of pipe 4 the shell left in the background removes the folder, which the child
             * may use until then. A pipe each: the helper makes its own non-blocking, on which cat fails. Not stdin: Node closes a
             * child's as the child exits, and this shell does at once. MainApp may be gone when it says so, hence the trap */
            const sh = cp.spawn("/bin/sh", ["-c", 'mkfifo -m 600 "$1/req"; { "$0" "$1/helper.js" "$2" "$1" "$3" <&3 3<&- 4<&-; trap "" PIPE; echo "acl gone"; ' +
                'cat <&4 >/dev/null && rm -rf "$1"; } &', process.execPath, dir, script,
                moves ? path.join(path.dirname(script), "oapcontrollergrouphelper.sh") : ""], { stdio: ["ignore", "pipe", "ignore", "pipe", "pipe"] }), life = sh.stdio.slice(3);
            const bmws = () => fs.readdirSync(dir).filter(n => /^bmw\./.test(n)).length;
            sh.on("error", () => {});
            life.forEach(p => p.on("error", () => {}));
            sh.stdout.on("error", () => {}).on("data", d => {
                const lines = (rest + d).split("\n");
                rest = lines.pop();
                lines.forEach(l => {
                    const c = /^acl 0 (\d+)$/.exec(l);
                    if (c) { h.calls++; h.slowestMs = Math.max(h.slowestMs, Number(c[1])); }
                    else if ("acl gone" === l) { over = true; h.works = false; }
                    /* the way there, as the child will go it */
                    else if ("acl ready" === l) cp.execFile(client, ["check"], e => { h.works = !e && !over; });
                });
            });
            h.usable = () => {
                try { if (h.works && bmws() > 1) h.works = false; if (h.works) fs.accessSync(client, fs.constants.X_OK); } catch (e) { h.works = false; }
                return h.works;
            };
            let last = null;
            h.folders = own => new Proxy(own, { get: (o, k) => "function" !== typeof o[k] ? o[k] : (...a) => {
                const forCert = "getValidAppSecurityFolder" === last;
                last = k;
                if ("getMainAppFolder" !== k || forCert) return o[k](...a);
                if (h.usable()) return dir;
                h.bmw++;
                return o[k](...a);
            } });
            h.end = () => {
                over = true;
                h.works = false;
                try { h.bmw += bmws(); } catch (e) { /* the folder is gone */ }
                life.forEach(p => p.end());
            };
            return h;
        } catch (e) {
            if (dir) try { require("child_process").execFile("rm", ["-rf", dir], () => {}); } catch (e2) { /* RAM */ }
            return null;
        }
    };
    const load = () => {
        const heap = /--max_old_space_size=(\d+)/.exec(process.execArgv.join(" ")), limitKb = heap ? 1024 * heap[1] : 0;
        const seen = [], top = { cpu: 0, hotS: 0, memKb: 0, idle: 100, limitKb: limitKb };
        let hotS = 0, hotBefore = true, idle = null, memKb = 0, tries = 0;
        const sample = () => {
            tries++;
            try {
                const cpu = text("/proc/stat").split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number);
                const now = { at: process.uptime(), all: cpu.reduce((a, b) => a + b, 0), idle: cpu[3] + (cpu[4] || 0), ours: {} };
                memKb = 0;
                [process.pid, stub._childProcess && stub._childProcess.pid].forEach(pid => {
                    if (!pid) return;
                    try {
                        const st = text(`/proc/${pid}/stat`), f = st.slice(st.lastIndexOf(")") + 2).split(" ");
                        now.ours[pid] = Number(f[11]) + Number(f[12]);
                        text(`/proc/${pid}/status`).replace(/^(?:RssAnon|VmSwap):\s*(\d+)/gm, (m, kb) => { memKb += Number(kb); });
                    } catch (e) { /* gone */ }
                });
                const last = seen[seen.length - 1];
                if (last && now.all > last.all) {
                    const used = Object.keys(now.ours).reduce((n, p) => n + (p in last.ours ? now.ours[p] - last.ours[p] : 0), 0);
                    const share = 100 * used / (now.all - last.all);
                    hotS = share >= 25 ? hotS + now.at - last.at : 0;
                    hotBefore = hotBefore && share >= 25;
                    top.cpu = Math.max(top.cpu, share);
                    top.hotS = Math.max(top.hotS, hotS);
                }
                top.memKb = Math.max(top.memKb, memKb);
                seen.push(now);
                if (seen.length > 3) seen.shift();
                if (seen.length === 3 && now.all > seen[0].all) {
                    idle = 100 * (now.idle - seen[0].idle) / (now.all - seen[0].all);
                    top.idle = Math.min(top.idle, idle);
                }
            } catch (e) { /* no /proc to read: no rule */ }
        };
        sample();
        /* figures: there are some, or none can be read */
        return { sample: sample, top: top, figures: () => idle !== null || tries > 5, why: () => idle !== null && idle < 15 ? "the CPU is busy" :
            idle !== null && (hotS >= 10 || hotBefore) ? "the app manager is busy" : limitKb && memKb > .75 * limitKb ? "the app manager's memory" : null };
    };
    const run = (r, wanted, said, at) => new Promise(resolve => {
        const left = r.apps.slice(), apps = {}, undo = [];
        /* MainApp 8.2.0's child and later look at trigger_service at each install; so does one whose code cannot be read */
        const code = childCode(), trs = null === code || code.indexOf("_updateTriggerServiceIfNecessary") >= 0;
        const acl = size > 1 ? startHelper(code) : null;
        const state = { apps: apps, atOnce: 0, waitedS: 0, enabledS: null, slow: null, stopped: null, load: at.top, acl: null };
        let most = size, running = 0, ready = false, over = false, since = null, idleSince = null, armed = null, uids = Promise.resolve();
        left.forEach(a => { apps[a] = { state: "waiting" }; });
        const oneByOne = why => { most = 1; state.slow = state.slow || why; };
        const write = registry.writeUidAppNameMappingFile;
        const writeUids = function () {
            const p = uids.then(() => write.apply(registry, arguments));
            uids = p.catch(() => {});
            return p;
        };
        undo.push(put(registry, "writeUidAppNameMappingFile", writeUids));
        /* the child that is there, before each app: a new one after a sleep of the head unit */
        const arm = () => (stub._resumePromise || Promise.resolve()).then(() => stub._fork()).then(() => {
            const ipc = stub._ipc, app = ipc && ipc._instances && ipc._instances.app;
            if (ipc && ipc === armed) return;
            armed = ipc;
            if (fn(ipc, "ping")) undo.push(put(ipc, "ping", () => Promise.resolve()));
            else oneByOne("no ping to answer");
            if (acl && app && ipc._instances.appFolderControl) undo.push(put(ipc._instances, "appFolderControl", acl.folders(ipc._instances.appFolderControl)));
            if (!trs) return;
            if (!fn(app, "isEnabled")) return oneByOne("trigger_service is not settled");
            const was = app.isEnabled;
            undo.push(put(app, "isEnabled", function (id) { return id === TRS ? Promise.resolve(false) : was.apply(app, arguments); }));
        });
        const begin = id => {
            const a = apps[id];
            let child = null;
            running++;
            state.atOnce = Math.max(state.atOnce, running);
            const from = process.uptime(); // the clock can be set meanwhile
            a.state = "running";
            said("running", state);
            arm().then(() => { child = stub._childProcess; return callMethod.call(stub, "update", id, "PLATFORM"); }).then(() => { a.state = "done"; }, e => {
                Object.assign(a, { state: "failed", error: String(e && (e.reason || e.message) || e),
                    cause: e && e.reason && e.message ? String(e.message).slice(0, 4e3) : null });
                if (!child || child !== stub._childProcess) state.stopped = "the app manager's installer stopped";
            }).then(() => {
                a.s = process.uptime() - from;
                running--;
                said("running", state);
                step();
            });
        };
        const end = () => {
            over = true;
            clearInterval(timer);
            if (acl) { acl.end(); state.acl = { calls: acl.calls, slowestMs: acl.slowestMs, bmw: acl.bmw }; }
            left.forEach(id => { apps[id].state = "left"; });
            const status = {}, ended = r.apps.filter(id => "left" !== apps[id].state);
            Promise.all(ended.map(id => Promise.resolve().then(() => registry.getById(id).getSettings()).then(s => s.version, () => undefined).then(version => {
                status[id] = { installationStatus: "done" === apps[id].state ? "succeeded" : "failed", version: version, timestamp: Date.now() };
            }))).then(() => fn(mgr, "persistInstallationStatus") && mgr.persistInstallationStatus(status)).catch(() => {})
                .then(() => ended.reduce((p, id) => p.then(() => "done" === apps[id].state && mgr && fn(mgr.appUpdateCache, "removeEntry") &&
                    mgr.appUpdateCache.removeEntry(id)).catch(() => {}), Promise.resolve()))
                .then(() => writeUids()).catch(() => {})
                .then(() => { undo.reverse().forEach(f => { try { f(); } catch (e) { /* as it is */ } }); resolve(state); });
        };
        const aside = id => { left.splice(left.indexOf(id), 1); Object.assign(apps[id], { state: "left", alone: true }); };
        /* one app begins at a time: what it takes shows in the next second's sample */
        const step = () => {
            const now = process.uptime();
            if (over) return;
            if (null === state.enabledS && r.apps.every(id => "waiting" === apps[id].state ? enabled(id) : "left" !== apps[id].state)) state.enabledS = Math.round(now);
            if (!ready || !at.figures()) return;
            if (left.length && !state.stopped && !wanted()) state.stopped = "the deploy tool does not wait for the rest";
            if (!state.stopped) left.filter(id => false === enabled(id)).forEach(aside);
            const next = left.find(id => enabled(id));
            if (left.length && !next && !state.stopped) {
                idleSince = null === idleSince ? now : idleSince;
                if (now - idleSince < WAIT_S) return;
                left.slice().forEach(aside);
            }
            if (!left.length || state.stopped) { running || end(); return; }
            idleSince = null;
            const room = () => running < (most > 1 && acl && acl.usable() ? most + 1 : most);
            if (!room()) return;
            const why = most > 1 ? at.why() : null;
            if (why) {
                since = since === null ? now : since;
                if (now - since < WAIT_S) return;
                oneByOne(why);
            }
            if (since !== null) { state.waitedS += now - since; since = null; }
            if (room()) { left.splice(left.indexOf(next), 1); begin(next); }
        };
        const timer = setInterval(() => { at.sample(); step(); }, 1e3);
        /* pinged as ever: an idle child that does not answer is replaced before the updates. What
         * makes them go one at a time is known before the first. */
        Promise.resolve().then(() => trs && registry.getById(TRS) && callMethod.call(stub, "update", TRS, "PLATFORM")).catch(() => {})
            .then(() => { if (trs && !registry.getById(TRS)) oneByOne("trigger_service is not settled"); return arm(); })
            .catch(() => {}).then(() => { ready = true; step(); });
    });
    const mark = { toString: () => "several apps" };
    let job = null;
    return { size: size, mark: mark, take: () => { const j = job; job = null; return j ? j() : Promise.reject(new Error("no batch")); },
        run: (r, wanted, said) => {
            const at = load(), early = setInterval(at.sample, 1e3);
            job = () => { clearInterval(early); return run(r, wanted, said, at); };
            return stub.update(mark);
        },
        reached: id => new Promise((resolve, reject) => {
            const until = process.uptime() + ENABLE_WAIT_S;
            const look = () => {
                if (null !== enabled(id)) return resolve();
                if (process.uptime() < until) return void setTimeout(look, 1e3);
                reject(Object.assign(new Error(`provisioning has not reached ${id}`), { reason: "NOT_PROVISIONED" }));
            };
            look();
        }) };
}

/* In the hook: its batchHook (B), which the wrapped _callMethod (SLOT_SOURCE) hands the slot to; off: a MainApp of
 * this boot died during a batch, so none is taken until the next start; born: this one's start by the
 * uptime. The deploy tool wants the rest while its request is there and it runs. */
var BATCH_SOURCE = 'const boot=(()=>{try{return fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8").trim()}catch(e){return null}})(),' +
    'born=(()=>{try{const s=fs.readFileSync("/proc/self/stat","latin1");return Number(s.slice(s.lastIndexOf(")")+2).split(" ")[19])/100}catch(e){return 0}})(),' +
    'off=(()=>{try{const s=JSON.parse(fs.readFileSync(OUT,"utf8"));return s.boot===boot&&s.pid!==process.pid&&!!(s.batchOff||"batch"===s.action&&"running"===s.state)}catch(e){return!1}})(),' +
    'B=(' + batchHook + ')(stub,stub&&stub._callMethod,registry,mgr,log,off?0:' + BATCH_AT_ONCE + ',' +
    JSON.stringify({ helper: '(' + aclHelper + ')(process.argv[2], process.argv[3], process.argv[4]);\n', client: ACL_CLIENT }) + ');';
var SLOT_SOURCE = 'if(B.size){const run=stub._callMethod;stub._callMethod=function(m,app){return app===B.mark?B.take():run.apply(this,arguments)}}';
var SEVERAL_SOURCE = 'several=r=>{const bad=a=>"string"!=typeof a||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a)||"trigger_service"===a,' +
    'why=!B.size?"no batch":!Array.isArray(r.apps)||!r.apps.length||r.apps.some(bad)||new Set(r.apps).size!==r.apps.length?"malformed":' +
    'r.apps.some(a=>!registry.getById(a))?"not registered":null;' +
    'if(why)return tell(r,"refused",why);' +
    'const said=(state,s)=>put(Object.assign({request:r.id,action:"batch",state:state},s)),' +
    'wanted=()=>{try{if(!own(REQ,!1)||JSON.parse(fs.readFileSync(REQ,"utf8")).id!==r.id)return!1}catch(e){return!1}' +
    'try{process.kill(r.pid,0)}catch(e){return"ESRCH"!==e.code}return!0},' +
    'note=t=>{try{log.info(`mgu-deploy in-place batch ${r.apps.join(", ")}: ${t}`)}catch(e){}};' +
    'busy=!0,note("running"),said("running",{apps:r.apps.reduce((o,a)=>(o[a]={state:"waiting"},o),{})});' +
    'const ended=(state,s)=>{busy=!1,said(state,s),note(state);try{poll()}catch(e){}};' +
    'B.run(r,wanted,said).then(s=>ended("done",s),e=>ended("failed",{error:String(e&&e.message||e),apps:{}}))},';

function inplaceSource(requestPath, statusPath, v) {
    var s = v.stub, dir = path.dirname(requestPath), pdir = path.dirname(dir), base = path.basename(dir);
    return INPLACE_MARK + 'try{(function(mgr,registry,log){' +
        'const fs=require("fs"),REQ=' + JSON.stringify(requestPath) +
        ',DIR=' + JSON.stringify(dir) + ',PDIR=' + JSON.stringify(pdir) + ',BASE=' + JSON.stringify(base) +
        ',OUT=' + JSON.stringify(statusPath) +
        ',start=Date.now()-Math.round(1e3*process.uptime());let last=null,busy=!1,cur=null,lastPut=null,w=null,pw=null,fb=null,bt=null;' +
        'const stub=' + v.installer + ',ops=[],reqOps=[],tr={fork:null},' +
        'cap=a=>{if(a.length>12){const i=a.findIndex(x=>x.end);a.splice(i<0?0:i,1)}},' +
        'add=o=>{const a=busy&&cur&&o.app===cur.app?reqOps:ops;return a.push(o),cap(a),o},' +
        'end=(o,p)=>(Promise.resolve(p).then(()=>{o.end=Date.now()},e=>{o.end=Date.now(),' +
        'o.err=String(e&&(e.reason||e.message)||e)}),p),' +
        'trace=()=>({ops:reqOps.concat(ops).sort((a,b)=>a.t-b.t),fork:tr.fork,child:!!(stub&&stub.' + s + 'childProcess),retries:mgr&&mgr.retries,' +
        'backoff:!!(mgr&&mgr.clearBackOff),resuming:!!(stub&&stub.' + s + 'resumePromise)});' +
        (v.start ? '' : tracerSource(s)) +
        (v.batch ? BATCH_SOURCE : '') +
        'const put=o=>{try{const k=JSON.stringify(o);if(k===lastPut)return;' +
        'fs.writeFileSync(OUT+".tmp",JSON.stringify(Object.assign(' +
        '{pid:process.pid,start:start,at:Date.now()' + (v.stamp || '') + (v.batch ? ',batch:B.size,batchOff:off||void 0' : '') +
        '},o))+"\\n");fs.renameSync(OUT+".tmp",OUT);lastPut=k}catch(e){}},' +
        'own=(p,dir)=>{const s=fs.lstatSync(p);return(dir?s.isDirectory():s.isFile())&&' +
        '(0===s.uid||s.uid===process.getuid())&&!(18&s.mode)},' +
        'tell=(r,state,why,cause)=>{cur={request:r.id,app:r.app,action:r.action,state:state,error:why||null,cause:cause||null,' +
        'taken:"running"===state?Date.now():cur&&cur.request===r.id?cur.taken:null};' +
        'put(Object.assign({trace:trace()},cur));' +
        'try{log.info(`mgu-deploy in-place ${r.action} ${r.app}: ${state}${why?" ("+why+")":""}`)}catch(e){}},' +
        'done=(r,state,why,cause)=>{clearInterval(bt),bt=null,busy=!1,tell(r,state,why,cause);try{poll()}catch(e){}},' +
        'poll=()=>{if(busy)return;let r;try{if(!own(DIR,!0)||!own(REQ,!1))return;' +
        'r=JSON.parse(fs.readFileSync(REQ,"utf8"))}catch(e){return}' +
        'if(!r||"string"!=typeof r.id||r.id===last)return;last=r.id;' +
        'if(!(Date.now()<=r.notAfter))return tell(r,"refused","expired");' +
        (v.batch ? 'if("number"==typeof r.up&&(r.boot!==boot||r.up<born))return tell(r,"refused","written before the app manager started");' +
            'if("batch"===r.action)return several(r);' : '') +
        'if("string"!=typeof r.app||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r.app)||' +
        '"install"!==r.action&&"update"!==r.action&&"uninstall"!==r.action)return tell(r,"refused","malformed");' +
        'if(!registry.getById(r.app)!==("install"===r.action))' +
        'return tell(r,"refused","install"===r.action?"already registered":"not registered");' +
        'busy=!0,reqOps.length=0,tell(r,"running");' +
        'bt=setInterval(()=>{try{busy&&cur&&put(Object.assign({trace:trace()},cur))}catch(e){}},1e3);' +
        'bt&&bt.unref&&bt.unref();' +
        'Promise.resolve().then(()=>' + v.run + ')' +
        '.then(()=>{done(r,"done")},e=>{done(r,"failed",String(e&&(e.reason||e.message)||e),' +
        'e&&e.reason&&e.message?String(e.message).slice(0,4e3):null)})},' +
        (v.batch ? SEVERAL_SOURCE : '') +
        'unwatch=()=>{if(w){try{w.close()}catch(e){}w=null}if(pw){try{pw.close()}catch(e){}pw=null}},' +
        'arm=()=>{if(!w&&!fb){fb=setInterval(()=>{try{watch(),poll()}catch(e){}},5e3);fb&&fb.unref&&fb.unref()}},' +
        'watch=()=>{if(w)return;try{w=fs.watch(DIR,{persistent:!1},ev=>{try{poll();if("rename"===ev&&!fs.existsSync(DIR))unwatch(),watch()}catch(e){}});' +
        'w.on("error",()=>{unwatch(),arm()});if(pw){try{pw.close()}catch(e){}pw=null}if(fb){clearInterval(fb);fb=null}poll();return}catch(e){w=null}' +
        'if(!pw){try{pw=fs.watch(PDIR,{persistent:!1},(ev,fn)=>{if(!fn||fn===BASE)try{watch()}catch(e){}});' +
        'pw.on("error",()=>{if(pw){try{pw.close()}catch(e){}pw=null}arm()});' +
        'try{fs.lstatSync(DIR),watch()}catch(e){}}catch(e){pw=null}}if(!w&&!pw)arm()};' +
        (v.start ? v.start + (v.batch ? SLOT_SOURCE : '') + tracerSource(s) : '') + 'put({state:"ready"}),watch()' +
        '})' + v.args + '}catch(e){}' + INPLACE_MARK + ';';
}

/* Our apps first in AppManagementController's queue (iDrive 7). MainApp's
 * own queue module gets global.__mguDeployFirst(controller, queued): it wraps the
 * controller's queued queuedRecursiveRetry, which every install and update
 * goes through (start-up, provisioning, the in-place hook, a failed try
 * queued again). A call for an app custom_apps.json lists (read at each
 * call) has its queue entry moved from the end to right behind the entry
 * running and the ones of ours moved before it (ours keep their order);
 * the entry running is never touched. When it runs, the controller's
 * network-retry count is 0, so it does not wait out the delay another
 * app's failures left (install() and update() clear only a delay already
 * under way). A call that lands first in an empty queue is already
 * started, and reads the count on the next tick, so the count is reset at
 * once. Only a call's first entry moves: one of ours that fails and
 * is queued again (the same options) goes to the end with MainApp's own
 * delay, so it cannot keep the others waiting. Nothing in it throws into the manager: on any error the
 * call stays where MainApp put it. */
function firstSources(listPath) {
    return { queue: 'try{global.__mguDeployFirst=(()=>{let lk=null,lv=null;return(ctl,queued)=>function(resolve,reject,options){' +
        'const p=queued.apply(this,arguments);' +
        'try{const app=options&&options.appId,g=global.__mguDeployGuard;if("string"!=typeof app||options.__mguDeployFirst||g&&!g.on)return p;' +
        'let ours;try{const fs=require("fs"),F=' + JSON.stringify(listPath) + ',st=fs.statSync(F),' +
        'k=st.size+":"+(typeof st.mtimeMs==="number"?st.mtimeMs:st.mtime.getTime())+":"+(st.ino||0);' +
        'ours=k===lk?lv:(lv=JSON.parse(fs.readFileSync(F,"utf8")),lk=k,lv)}catch(e){lk=null;lv=null;return p}' +
        'if(!ours||"object"!=typeof ours||!Object.prototype.hasOwnProperty.call(ours,app))return p;' +
        'const q=getQueueDataForContext(ctl).queue,i=q.findIndex(x=>x.promise===p);if(i<0)return p;' +
        'const it=q[i],fn=it.fn;let at=1;for(;at<i&&q[at].__mguDeployFirst;)at++;' +
        'options.__mguDeployFirst=!0,it.__mguDeployFirst=!0,it.fn=()=>(ctl.retries=0,fn()),i||(ctl.retries=0),' +
        'at<i&&(q.splice(i,1),q.splice(at,0,it),' +
        'logger.info(`mgu-deploy: ${options.method} ${app} queued ahead of ${i-at} other install(s)`))' +
        '}catch(e){}return p}})()}catch(e){}' + FIRST_MARK + ';',
        controller: ',global.__mguDeployFirst&&(this.queuedRecursiveRetry=' +
            'global.__mguDeployFirst(this,this.queuedRecursiveRetry))' + FIRST_MARK };
}

/* The first start on a new copy (fallback_pair.js, "trial"), iDrive 7: while
 * runDir/trial is there, the first MainApp that loads the copy leaves its
 * pid and its start in it (claim, by the system's uptime, which no clock
 * change moves). Another one that started less than TRIAL_WATCH_S after it
 * means the first died early, a file cut short by its death included: it asks for the pair before (again),
 * waits for it to be in place (runDir/trial-back, root's, naming the file)
 * and runs that file in this process, so oapcontroller counts one death. With no answer within
 * TRIAL_WAIT_S it runs the main.js saved for that, when there is one. The
 * whole bundle is the other branch: a block, not a return, since MainApp's
 * bytecode loader (up to 6.x) runs it outside a module, in a context of its
 * own with require, process, exports and module, which the bundle itself
 * takes Node's modules from; the file before runs in Node's own context, so
 * process says it runs. The wait is a spawned sleep: the
 * 2019 head units' Node 8.9.4 has no SharedArrayBuffer to wait on. On any error the copy runs as it is. */
var TRIAL_WATCH_S = 180, TRIAL_WAIT_S = 15;
function trialSource(runDir, previous) {
    return 'let __mguPrevious=(()=>{try{const fs=require("fs"),os=require("os"),R=' + JSON.stringify(runDir) + ',T=R+"/trial";' +
        'if(process.__mguPreviousRuns||!fs.existsSync(T))return null;' +
        'const me={pid:process.pid,up:os.uptime()-process.uptime()};' +
        'try{fs.writeFileSync(T+"/claim",JSON.stringify(me),{flag:"wx"});return null}catch(e){if(e.code!=="EEXIST")return null}' +
        'let first;try{first=JSON.parse(fs.readFileSync(T+"/claim","utf8"))}catch(e){first={pid:0,up:me.up}}' +
        'if(first.pid===me.pid||me.up-first.up>=' + TRIAL_WATCH_S + ')return null;' +
        'try{fs.writeFileSync(T+"/again",JSON.stringify(me))}catch(e){}' +
        'let file=' + JSON.stringify(previous) + ';const cp=require("child_process"),end=os.uptime()+' + TRIAL_WAIT_S + ';' +
        'for(;;){try{file=JSON.parse(fs.readFileSync(R+"/trial-back","utf8")).file;break}catch(e){if(os.uptime()>=end)break;' +
        'const r=cp.spawnSync("sleep",["1"],{stdio:"ignore",timeout:200});if(r.error&&r.error.code!=="ETIMEDOUT")for(const t=os.uptime()+.2;os.uptime()<t;);}}' +
        'const text=fs.readFileSync(file,"utf8").replace(/^\uFEFF/,"").replace(/^#!/,"//");' +
        'return new(require("vm").Script)(require("module").wrap(text),{filename:file})}catch(e){return null}})();' +
        'if(__mguPrevious){process.__mguPreviousRuns=!0;__mguPrevious.runInThisContext()(' +
        '"undefined"==typeof exports?{}:exports,require,"undefined"==typeof module?void 0:module,' +
        '"undefined"==typeof __filename?void 0:__filename,"undefined"==typeof __dirname?void 0:__dirname)}else{' + TRIAL_MARK;
}
/* src with the first-start check around it, behind a #! line, a byte order mark and a "use strict". */
function withTrial(src, runDir, previous) {
    var head = /^(?:#![^\r\n]*[\r\n]+|\uFEFF)?(?:(?:"use strict"|'use strict');\s*)?/.exec(src)[0];
    return head + trialSource(runDir, previous) + src.slice(head.length) + '\n}';
}

function once(src, anchor, what) {
    var i = src.indexOf(anchor);
    if (i < 0 || src.indexOf(anchor, i + 1) >= 0) {
        process.stderr.write('fallback_build: anchor for ' + what +
            ' not found exactly once; refusing to build\n');
        process.exit(3);
    }
    return i;
}

function main() {
    var inFile = process.argv[2], outFile = process.argv[3];
    var listPath = process.argv[4] || '/var/opt/public/oap/oap_12201/data/custom_apps.json';
    var requestPath = process.argv[5] || '/var/opt/mgu-deploy/inplace/request.json';
    var runDir = process.argv[6] || '/run/mgu-deploy';
    if (!inFile || !outFile) {
        process.stderr.write('usage: node fallback_build.js <stock main.js> <copy out> ' +
            '[custom_apps.json [in-place request file [run folder]]]\n');
        return 2;
    }
    var src = fs.readFileSync(inFile, 'utf8');
    if (src.indexOf(MARK) >= 0 || src.indexOf(INPLACE_MARK) >= 0 || src.indexOf(FIRST_MARK) >= 0) {
        process.stderr.write('fallback_build: input already carries the fallback; refusing to build\n');
        return 3;
    }
    var statusPath = path.join(path.dirname(listPath), 'mgu-deploy-inplace.json'), hook = true, first = true;
    var id8 = src.indexOf(ID8.hookAnchor) >= 0;
    if (id8 && src.indexOf(HOOK_ANCHOR) >= 0) {
        process.stderr.write('fallback_build: both MainApp variants\' anchors occur; refusing to build\n');
        return 3;
    }
    if (id8) {
        var h8 = once(src, ID8.hookAnchor, 'the provisioning hook');
        once(src, CLASS_ANCHOR, 'the ProvisioningNotifier class');
        once(src, ID8.inplaceAnchor, 'the in-place install hook');
        src = src.slice(0, h8) + HOOK_21 + src.slice(h8);
        var c8 = src.indexOf(CLASS_ANCHOR);
        src = src.slice(0, c8) + helperSource21(listPath, path.join(path.dirname(listPath), 'mgu-deploy-guard.json'),
            statusPath, path.join(path.dirname(path.dirname(path.resolve(inFile))), 'preinstalled_apps')) + src.slice(c8);
        var p8 = src.indexOf(ID8.inplaceAnchor) + ID8.inplaceAnchor.length;
        src = src.slice(0, p8) + '.then(__mguInit=>{' + inplaceSource(requestPath, statusPath, ID8) +
            'return __mguInit})' + src.slice(p8);
    } else {
        var h = once(src, HOOK_ANCHOR, 'the installable_apps hook');
        src = src.slice(0, h) + HOOK + src.slice(h);
        var c = once(src, CLASS_ANCHOR, 'the ProvisioningNotifier class');
        src = src.slice(0, c) + helperSource(listPath) + src.slice(c);
        var anchor = [INPLACE_ANCHOR, INPLACE_ANCHOR_6_4_8].filter(function (a) {
            var i = src.indexOf(a);
            return i >= 0 && src.indexOf(a, i + 1) < 0;
        });
        hook = anchor.length === 1;
        var p = hook ? src.indexOf(anchor[0]) : -1;
        if (hook) {
            p += anchor[0].length;
            src = src.slice(0, p) + inplaceSource(requestPath, statusPath,
                src.indexOf('class AppManagementController{') >= 0 ? ID7 : ID7_NO_CONTROLLER) + src.slice(p);
        }
        var qa = src.indexOf(QUEUE_ANCHOR), ca = src.indexOf(CONTROLLER_ANCHOR);
        first = qa >= 0 && src.indexOf(QUEUE_ANCHOR, qa + 1) < 0 && ca >= 0 && src.indexOf(CONTROLLER_ANCHOR, ca + 1) < 0;
        if (first) {
            var fs7 = firstSources(listPath);
            /* the later anchor first, so the earlier one's offset holds */
            var edits = [{ at: qa + QUEUE_ANCHOR.length, text: fs7.queue }, { at: ca + CONTROLLER_ANCHOR.length, text: fs7.controller }]
                .sort(function (x, y) { return y.at - x.at; });
            edits.forEach(function (e) { src = src.slice(0, e.at) + e.text + src.slice(e.at); });
        }
        src = withTrial(src, runDir, path.join(path.dirname(path.dirname(requestPath)), 'pair', 'main.js'));
    }
    var body = src;
    if (body.charAt(0) === '#' && body.charAt(1) === '!') {
        var nl = body.slice(2).search(/[\r\n]/);
        body = nl < 0 ? '' : body.slice(nl + 2);
    }
    if (body.charCodeAt(0) === 0xFEFF) body = body.slice(1);
    try {
        new vm.Script(require('module').wrap(body), { filename: outFile, displayErrors: true });
    } catch (e) {
        process.stderr.write('fallback_build: the fallback copy of ' + inFile + ' does not parse (' +
            e.name + ': ' + e.message + '); not binding it\n');
        return 3;
    }
    var tmp = outFile + '.tmp-' + process.pid;
    var fd = fs.openSync(tmp, 'w');
    try {
        fs.writeFileSync(fd, src);
        fs.fsyncSync(fd);
    } catch (e) {
        try { fs.closeSync(fd); } catch (e2) { /* cleanup */ }
        try { fs.unlinkSync(tmp); } catch (e2) { /* cleanup */ }
        throw e;
    }
    fs.closeSync(fd);
    fs.renameSync(tmp, outFile);
    process.stdout.write('fallback copy built: ' + outFile + '\n');
    if (!hook) {
        process.stdout.write('fallback_build: anchor for the in-place install hook not found exactly once; ' +
            'the copy has no hook, so app installs bounce the manager\n');
    }
    if (!id8 && !first) {
        process.stdout.write('fallback_build: anchors for our apps first in the install queue not found exactly once; ' +
            'the copy leaves the queue as it is\n');
    }
    return 0;
}

try {
    process.exit(main());
} catch (e) {
    process.stderr.write('fallback_build: ' + e.message + '\n');
    process.exit(1);
}
