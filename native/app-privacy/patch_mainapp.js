#!/usr/bin/env node
'use strict';
/*
 * Keeps local-only apps out of oap-mainapp's off-car reporting and its
 * crash recovery.
 *
 * oap-mainapp (the Online Apps Platform manager) reports the installed-app
 * inventory and per-app events to BMW's backend and queries BMW's app
 * repository by app name. This tool patches its two bundles so that every
 * such path skips local-only apps; genuine backend-delivered apps are
 * reported exactly as before. A crashed local-only app is only restarted
 * (CRASH_GATE_JS), never wiped, reinstalled or disabled. iDrive 7 runs
 * /usr/lib/oap-mainapp, iDrive 8 MainApp-21 (/usr/lib/oap-mainapp21), each
 * with its own edits (UNITS); the unit is the one the kernel command line
 * names (unitOf). A unit's MainApp releases each have their edits; the
 * bundles take those of the release whose edits fit both of them.
 *
 * An app is local-only when its installed package.json carries
 * "mguLocalOnly": true (stamped by this repository's packaging, see
 * stampPackage), or when its appId is in the optional override list
 * OVERRIDE_FILE. An app MainApp has not registered yet (one it is about
 * to install) is local-only when its package in PREINSTALLED_DIR carries
 * the marker. The patched bundles decide at runtime, per app.
 *
 * Runs on the head unit as root with its Node 8; no dependencies.
 *
 *   patch_mainapp.js --version
 *   patch_mainapp.js check  [--json] [--unit ID7|ID8] [--main PATH] [--appmanagement PATH] [--record PATH]
 *   patch_mainapp.js apply  [--json] [--unit ID7|ID8] [--main PATH] [--appmanagement PATH] [--record PATH]
 *   patch_mainapp.js revert [--json] [--unit ID7|ID8] [--main PATH] [--appmanagement PATH] [--record PATH]
 *   patch_mainapp.js boot
 *   patch_mainapp.js check-apps APPS_DIR [APPS_DIR ...]
 *
 * A bundle carrying an earlier version's edits (EARLIER_PATCH_SETS) is
 * unpatched for this version: apply replaces those edits with this
 * version's, and revert removes them.
 *
 * check exits 0 patched, 1 unpatched, 2 mismatch. apply and revert exit 0
 * when the files end in the requested state (changed or not), 2 when they
 * refuse (mismatch; nothing written) and 1 on an error while writing.
 * boot is apply for the boot unit and always exits 0; while the record's
 * latest entry is this release's, patched, and each bundle still has the
 * sha256 it gives, it reads nothing else and writes nothing but the boot
 * stamp, when it is missing or out of date (bootStampText). With --json the last
 * stdout line is one JSON object: {version, command, state, changed,
 * restartNeeded, files, edits, skipped, unit, mainapp, mainappVersion,
 * fingerprint}, for check also record; restartNeeded is true while a
 * running MainApp started before the bundles were last written, and
 * mainapp names the MainApp release whose edits the bundles take (null on
 * a mismatch). On iDrive 7 check reports patched with nextStart true while
 * this release waits for the next start (waitsForStart). Runs on the unit's own bundles write the record
 * (RECORD_FILE); --record PATH writes it there for any bundles.
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VERSION = '1.8.2';
const MARKER_KEY = 'mguLocalOnly';
const OAP_ROOT = '/var/opt/public/oap/';
const OVERRIDE_FILE = OAP_ROOT + 'oap_12201/data/local-only-apps.json';
// MainApp's localPackageSource: the packages it installs from offline.
const PREINSTALLED_DIR = '/usr/lib/oap-mainapp/preinstalled_apps/';
const DEFAULT_PATHS = bundlePaths('/usr/lib/oap-mainapp');

const PREDICATE = '__mguLocalOnly';
const LEGACY_PREDICATE = 'isLocalOnlyApp';
const PREDICATES = [PREDICATE, LEGACY_PREDICATE];
const HELPER_DEF = 'global.' + PREDICATE + '=';
const LEGACY_HELPER_DEF = 'function ' + LEGACY_PREDICATE + '(';
const CALL_EXPR = 'global.' + PREDICATE;

// Runs inside oap-mainapp (uid 12201), which owns its registry and every
// app folder. Initialized once on global.__mguLocalOnly by whichever patched
// module evaluates first and reused by the rest; caches OVERRIDE_FILE,
// registry entries, installed package.json markers, absent-file misses
// (keyed by parent directory stat), and preinstalled_apps/ indexed by appId
// so repeated calls avoid synchronous flash reads, ENOENT exceptions and
// gunzipSync. Any read or parse failure means "not local-only", so an
// unmarked app is reported as before.
function helperJs(preinstalledDir) {
    return HELPER_DEF + 'global.' + PREDICATE + '||(function(){' +
        'var fs=require("fs"),root=' + JSON.stringify(OAP_ROOT) +
        ',dataDir=' + JSON.stringify(OAP_ROOT + 'oap_12201/data') +
        ',ov=' + JSON.stringify(OVERRIDE_FILE) +
        ',regDir=' + JSON.stringify(OAP_ROOT + 'oap_12201/data/apps') +
        ',dir=' + JSON.stringify(preinstalledDir) +
        ',cache=Object.create(null);' +
        'function mt(st){return typeof st.mtimeMs==="number"?st.mtimeMs:st.mtime.getTime()}' +
        'function sig(st){return st.size+":"+mt(st)+":"+(st.ino||0)}' +
        'function dirKey(d){try{var st=fs.statSync(d);return mt(st)+":"+(typeof st.ctimeMs==="number"?st.ctimeMs:0)+":"+(st.ino||0)}catch(e){return null}}' +
        'function cached(file,load){var k=sig(fs.statSync(file)),c=cache[file];' +
        'if(c&&!c.miss&&c.k===k)return c.v;var v=load(file);cache[file]={k:k,v:v};return v}' +
        'function readJson(file){return JSON.parse(fs.readFileSync(file,"utf8"))}' +
        'function indexDir(d){var idx=Object.create(null),list=fs.readdirSync(d);' +
        'for(var i=0;i<list.length;i++){var f=list[i],m=/^(.+)[@-](\\d+\\..+)\\.tgz$/.exec(f);' +
        'if(m){(idx[m[1]]||(idx[m[1]]=[])).push(f)}}return idx}' +
        'function packageMarked(file){var t,o=0;' +
        'try{t=require("zlib").gunzipSync(fs.readFileSync(file));' +
        'while(o+512<=t.length&&t[o]!==0){' +
        'var name=field(o,100).replace(/^\\.\\//,""),size=parseInt(field(o+124,12).trim(),8)||0;' +
        'if(name==="package.json"||name==="package/package.json")' +
        'return JSON.parse(t.toString("utf8",o+512,o+512+size)).' + MARKER_KEY + '===!0;' +
        'o+=512+Math.ceil(size/512)*512}}catch(e){}return!1;' +
        'function field(at,len){var s=t.toString("latin1",at,at+len),' +
        'end=s.indexOf(String.fromCharCode(0));return end<0?s:s.slice(0,end)}}' +
        'return function(appId){' +
        'var oc=cache[ov],odk=oc&&oc.miss?dirKey(dataDir):null;' +
        'if(!oc||!oc.miss||odk===null||odk!==oc.dk){' +
        'try{var listed=cached(ov,function(f){var l=readJson(f);return Array.isArray(l)?l:null});' +
        'if(listed&&listed.indexOf(appId)>=0)return!0}' +
        'catch(e){if(e&&e.code==="ENOENT"){var dk=dirKey(dataDir);if(dk!==null)cache[ov]={miss:!0,dk:dk};else delete cache[ov]}else delete cache[ov]}}' +
        'if(typeof appId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId))return!1;' +
        'var regFile=regDir+"/"+appId+".json",uid=null,missing=!1,rc=cache[regFile],rdk=rc&&rc.miss?dirKey(regDir):null;' +
        'if(rc&&rc.miss&&rdk!==null&&rdk===rc.dk){missing=!0}' +
        'else{try{uid=cached(regFile,function(f){var u=readJson(f).userId;return typeof u==="number"&&u%1===0?u:null})}' +
        'catch(e){if(e&&e.code==="ENOENT"){missing=!0;var dk2=dirKey(regDir);if(dk2!==null)cache[regFile]={miss:!0,dk:dk2};else delete cache[regFile]}else{delete cache[regFile];return!1}}}' +
        'if(!missing){if(uid===null)return!1;' +
        'var pkgFile=root+"oap_"+uid+"/source/package.json";' +
        'try{return cached(pkgFile,function(f){return readJson(f).' + MARKER_KEY + '===!0})}' +
        'catch(e){delete cache[pkgFile];return!1}}' +
        'try{var idx;try{idx=cached(dir,indexDir)}' +
        'catch(e){delete cache[dir];idx=indexDir(dir)}' +
        'var matches=idx[appId];return!!matches&&matches.some(function(file){return cached(dir+file,packageMarked)})}catch(e){return!1}}})();';
}
const HELPER_JS = helperJs(PREINSTALLED_DIR);

// Single-helper predicate shipped by 1.7.6 (for EARLIER_PATCH_SETS).
function helperJs176(preinstalledDir) {
    return HELPER_DEF + '(function(){' +
        'var fs=require("fs"),root=' + JSON.stringify(OAP_ROOT) +
        ',ov=' + JSON.stringify(OVERRIDE_FILE) +
        ',dir=' + JSON.stringify(preinstalledDir) +
        ',cache=Object.create(null);' +
        'function sig(st){return st.size+":"+(typeof st.mtimeMs==="number"?st.mtimeMs:st.mtime.getTime())+":"+(st.ino||0)}' +
        'function cached(file,load){var k=sig(fs.statSync(file)),c=cache[file];' +
        'if(c&&c.k===k)return c.v;var v=load(file);cache[file]={k:k,v:v};return v}' +
        'function readJson(file){return JSON.parse(fs.readFileSync(file,"utf8"))}' +
        'function packageMarked(file){var t,o=0;' +
        'try{t=require("zlib").gunzipSync(fs.readFileSync(file));' +
        'while(o+512<=t.length&&t[o]!==0){' +
        'var name=field(o,100).replace(/^\\.\\//,""),size=parseInt(field(o+124,12).trim(),8)||0;' +
        'if(name==="package.json"||name==="package/package.json")' +
        'return JSON.parse(t.toString("utf8",o+512,o+512+size)).' + MARKER_KEY + '===!0;' +
        'o+=512+Math.ceil(size/512)*512}}catch(e){}return!1;' +
        'function field(at,len){var s=t.toString("latin1",at,at+len),' +
        'end=s.indexOf(String.fromCharCode(0));return end<0?s:s.slice(0,end)}}' +
        'return function(appId){' +
        'try{var listed=cached(ov,function(f){var l=readJson(f);return Array.isArray(l)?l:null});' +
        'if(listed&&listed.indexOf(appId)>=0)return!0}catch(e){delete cache[ov]}' +
        'if(typeof appId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId))return!1;' +
        'var regFile=root+"oap_12201/data/apps/"+appId+".json",uid=null,missing=!1;' +
        'try{uid=cached(regFile,function(f){var u=readJson(f).userId;return typeof u==="number"&&u%1===0?u:null})}' +
        'catch(e){delete cache[regFile];if(e&&e.code==="ENOENT")missing=!0;else return!1}' +
        'if(!missing){if(uid===null)return!1;' +
        'var pkgFile=root+"oap_"+uid+"/source/package.json";' +
        'try{return cached(pkgFile,function(f){return readJson(f).' + MARKER_KEY + '===!0})}' +
        'catch(e){delete cache[pkgFile];return!1}}' +
        'try{var files;try{files=cached(dir,function(d){return fs.readdirSync(d)})}' +
        'catch(e){delete cache[dir];files=fs.readdirSync(dir)}' +
        'return files.some(function(file){' +
        'var m=/^(.+)[@-](\\d+\\..+)\\.tgz$/.exec(file);if(!m||m[1]!==appId)return!1;' +
        'return cached(dir+file,packageMarked)})}catch(e){return!1}}})();';
}
const HELPER_JS_1_7_6 = helperJs176(PREINSTALLED_DIR);

// Inline per-module predicate shipped by 1.2.0 through 1.7.5 (for EARLIER_PATCH_SETS).
function helperJs175(preinstalledDir) {
    return 'function isLocalOnlyApp(appId){' +
        'var fs=require("fs"),root=' + JSON.stringify(OAP_ROOT) + ',entry=null;' +
        'try{var listed=JSON.parse(fs.readFileSync(' + JSON.stringify(OVERRIDE_FILE) +
        ',"utf8"));if(Array.isArray(listed)&&listed.indexOf(appId)>=0)return!0}catch(e){}' +
        'if(typeof appId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId))return!1;' +
        'try{entry=fs.readFileSync(root+"oap_12201/data/apps/"+appId+".json","utf8")}' +
        'catch(e){if(e.code!=="ENOENT")return!1}' +
        'if(entry!==null){try{var uid=JSON.parse(entry).userId;' +
        'if(typeof uid!=="number"||uid%1!==0)return!1;' +
        'return JSON.parse(fs.readFileSync(root+"oap_"+uid+"/source/package.json","utf8"))' +
        '.' + MARKER_KEY + '===!0}catch(e){return!1}}' +
        'var dir=' + JSON.stringify(preinstalledDir) + ',' +
        'read=isLocalOnlyApp.read||(isLocalOnlyApp.read={});' +
        'try{return fs.readdirSync(dir).some(function(file){' +
        'var m=/^(.+)[@-](\\d+\\..+)\\.tgz$/.exec(file);if(!m||m[1]!==appId)return!1;' +
        'var st=fs.statSync(dir+file),key=file+":"+st.size+":"+st.mtime.getTime();' +
        'if(!(key in read))read[key]=packageMarked(dir+file);return read[key]})}catch(e){return!1}' +
        'function packageMarked(file){var t,o=0;' +
        'try{t=require("zlib").gunzipSync(fs.readFileSync(file));' +
        'while(o+512<=t.length&&t[o]!==0){' +
        'var name=field(o,100).replace(/^\\.\\//,""),size=parseInt(field(o+124,12).trim(),8)||0;' +
        'if(name==="package.json"||name==="package/package.json")' +
        'return JSON.parse(t.toString("utf8",o+512,o+512+size)).' + MARKER_KEY + '===!0;' +
        'o+=512+Math.ceil(size/512)*512}}catch(e){}return!1;' +
        'function field(at,len){var s=t.toString("latin1",at,at+len),' +
        'end=s.indexOf(String.fromCharCode(0));return end<0?s:s.slice(0,end)}}}';
}
const HELPER_JS_1_7_5 = helperJs175(PREINSTALLED_DIR);

// The predicate as 1.0.0 and 1.1.0 shipped it: registered apps only.
const HELPER_JS_1_1_0 =
    'function isLocalOnlyApp(appId){' +
    'var fs=require("fs"),root=' + JSON.stringify(OAP_ROOT) + ';' +
    'try{var listed=JSON.parse(fs.readFileSync(' + JSON.stringify(OVERRIDE_FILE) +
    ',"utf8"));if(Array.isArray(listed)&&listed.indexOf(appId)>=0)return!0}catch(e){}' +
    'try{if(typeof appId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId))return!1;' +
    'var uid=JSON.parse(fs.readFileSync(root+"oap_12201/data/apps/"+appId+".json","utf8")).userId;' +
    'if(typeof uid!=="number"||uid%1!==0)return!1;' +
    'return JSON.parse(fs.readFileSync(root+"oap_"+uid+"/source/package.json","utf8"))' +
    '.' + MARKER_KEY + '===!0}catch(e){}return!1}';

// Firmware fingerprints the anchors were derived from (oap-mainapp
// 8.3.2-pr-847.1, HU software P18_23w44.2-1-3). A mismatch is a note; the
// per-anchor occurrence checks decide whether patching is safe.
const KNOWN_SHA256 = {
    main: '7981d717124b927aa9ebd9bf95c29238f7e475fb5770d52e60e9a866efa046ca',
    appmanagement: '73a4645586d4e1e67d2d477e6276207134246dfc5dfaa555f64644197d9fdc71'
};

/* Each edit's identity, as --json and the record name it: id, the same
 * for an edit's counterpart in every MainApp release; helper, the id of
 * the predicate copy its code calls (a predicate copy has none). The
 * patch arrays themselves stay [anchor, replacement, expected anchor
 * occurrences]. An edit without an entry is required and needs every
 * predicate copy of its file (plan). */
const EDIT_INFO = new Map();
function edit(id, helper, patch) {
    EDIT_INFO.set(patch, { id, helper });
    return patch;
}

/* A copy of the predicate at the head of the bundle module that anchor
 * opens; id names the module. */
function helperInjection(id, anchor, helper) {
    return edit('helper:' + id, null, [anchor, (helper || HELPER_JS) + anchor, 1]);
}

/* Edits our apps cannot install, run or keep their data safely without:
 * every other edit only keeps them out of a backend report or query. A
 * required edit must fit exactly, an optional one whose anchor MainApp
 * lacks is left out (README.md, "Required and optional edits"). */
const REQUIRED_EDITS = ['crash-gate', 'crash-count', 'package-source', 'keychain-time'];
const EDIT_TITLES = {
    'backend-inventory': 'backend app inventory',
    'backend-update-all': 'backend update of every app',
    'provider-inventory': 'backend app inventory (AppManagement)',
    'provider-update-all': 'backend update of every app (AppManagement)',
    'update-availability-sweep': 'update-availability sweep',
    'analytics-install': 'install analytics',
    'analytics-install-failed': 'failed-install analytics',
    'analytics-start': 'app start analytics',
    'analytics-stop': 'app stop analytics',
    'crash-gate': 'crash recovery',
    'crash-count': 'crash restart count',
    'corrupt-app-report': 'corrupt-app report',
    'corrupt-package-report': 'corrupt-package report',
    'autoupdate-all': 'automatic update of every app',
    'user-update-all': 'user update of every app',
    'release-notes': 'release notes request',
    'repository-version-query': 'repository version query',
    'repository-version-info': 'repository version info query',
    'package-source': 'package source',
    'keychain-time': 'keychain time limit',
    'diag-app-list': 'diagnostic app list',
    'diag-crash-status': 'diagnostic crash status',
    'diag-entries': 'diagnostic entries',
    'diag-entry-values': 'diagnostic entry values',
    'atomic-registry-write': 'atomic registry write',
    'pkg-folder-retry': 'app folder removal after deleting as the app',
    'fresh-install-cleanup': 'failed fresh install cleanup'
};

/* An edit that inserts `insert` between the stock text `before` and
 * `after`, as [anchor, replacement, expected anchor occurrences]. Each
 * anchor is the shortest readable stock text that pins its insertion point
 * in the reference bundles and names the stock bindings the inserted code
 * assigns or reads beyond the function's appId. */
function ins(before, insert, after, n) {
    return [before + after, before + insert + after, n];
}

// MainApp's CorruptAppsHandler restarts a crashed app, then wipes its data,
// then uninstalls and reinstalls it, then blocks it and disables its tile.
// For a local-only app every crash takes the first step, a plain restart:
// the handler's counter stays at 0 between crashes. An app found local-only
// once stays so for that MainApp's life (its localOnlyRestarts list), so a
// failed read of its files cannot send its next crash down the ladder.
// Only restarts MainApp goes on to make count (not a death while the head
// unit shuts down, except on 6.4.8, which restarts an app then too; a
// failed restart does count): after CRASH_RESTARTS of
// them within CRASH_WINDOW_MS, the next crash leaves the app stopped,
// installed, its data kept and its tile enabled. Starting it again (its
// tile, MainApp's own start of an app it keeps running, a reboot) runs it,
// and a crash loop ends after a few starts. The gate logs through MainApp's
// logger when that binding is there, else the console.
const CRASH_RESTARTS = 5;
const CRASH_WINDOW_MS = 10 * 60 * 1000;
const CRASH_GATE_BEFORE =
    'appCorruptInfo=_.defaults(this._appIdToCorruptAppInfo[appId],{recoveryAttemptsSinceCorruption:0});';
/* giveUp: MainApp code run just before the app is left stopped. The gate
 * ends in `else `, so a local-only app skips the stock statement it
 * precedes (the APP_CRASH analytics event); after replaces that ending
 * where the gate precedes nothing to skip. */
function crashGateJs(logPrefix, giveUp, after) {
    return 'if(appCorruptInfo.localOnlyRestarts||' + CALL_EXPR + '(appId)){const now=Date.now(),' +
        'restarts=appCorruptInfo.localOnlyRestarts=(appCorruptInfo.localOnlyRestarts||[])' +
        '.filter(at=>now-at<' + CRASH_WINDOW_MS + ');' +
        'if(restarts.length>=' + CRASH_RESTARTS + '){' + (giveUp || '') +
        'const log=typeof logger==="object"&&logger&&typeof logger.warn==="function"?logger:console;' +
        'return log.warn(`' + logPrefix + ' ${appId} is local-only ' +
        'and was restarted ' + CRASH_RESTARTS + ' times in ' + CRASH_WINDOW_MS / 60000 + ' minutes; ' +
        'left stopped until it is started again.`),Promise.resolve()}' +
        'appCorruptInfo.recoveryAttemptsSinceCorruption=0}' + (after === undefined ? 'else ' : after);
}
const CRASH_GATE_JS = crashGateJs('CorruptAppsHandler::_tryRecoverApp');
// At the restart, after MainApp's head-unit-shutdown check (6.4.8 has none).
const CRASH_COUNT_JS = 'appCorruptInfo.localOnlyRestarts&&(appCorruptInfo.recoveryAttemptsSinceCorruption=0,' +
    'appCorruptInfo.localOnlyRestarts.push(Date.now())),';
const CRASH_EDITS = [
    edit('crash-gate', 'helper:CorruptAppsHandler', ins(CRASH_GATE_BEFORE, CRASH_GATE_JS, 'buildAnalyticsService()', 1)),
    edit('crash-count', 'helper:CorruptAppsHandler',
        ins('appCorruptInfo.recoveryAttemptsSinceCorruption++,', CRASH_COUNT_JS, 'app.updateStartableCouncil(', 1))
];

const KEEP_APP = '.filter(app=>!' + CALL_EXPR + '(app.getAppId()))';
const KEEP_APP_ID = '.filter(appId=>!' + CALL_EXPR + '(appId))';

/* Builds an earlier 1.7.6 patch set (single helper in one module,
 * global.__mguLocalOnly calls) from a current per-module patch set. */
function v176Set(patches, helperAnchor, helper) {
    return [[helperAnchor, helper + helperAnchor, 1]].concat(
        patches.filter((p) => p[1].indexOf(HELPER_DEF) !== 0)
            .map((p) => [p[0], p[1], p[2]])
    );
}

/* Builds an earlier 1.7.5-era patch set (per-module inline helper and
 * isLocalOnlyApp calls) from a current patch set. */
function legacySet(patches, helperAnchors, helper) {
    return helperAnchors.map((a) => [a, helper + a, 1]).concat(
        patches.filter((p) => p[1].indexOf(HELPER_DEF) !== 0)
            .map((p) => [p[0], p[1].split(CALL_EXPR).join(LEGACY_PREDICATE), p[2]])
    );
}

const MAIN_PATCHES = [
    // Shared predicate on global.__mguLocalOnly, initialized lazily by whichever module evaluates first.
    helperInjection('AppManagementFfProviderImpl', 'var AppManagementFfProviderImplOptions;'),
    helperInjection('AppManagementController', 'class AppManagementController{'),
    helperInjection('CorruptAppsHandler', 'class CorruptAppsHandler{'),
    helperInjection('AppsAutoupdater', 'class AppsAutoupdater{'),
    helperInjection('MainApp', 'class MainApp{'),
    helperInjection('DiagOapProvider', 'class DiagOapProvider{'),
    // Backend inventory (AppManagement_ff.getAllInstalledApps) and the
    // backend-triggered update of every app (updateAllApps).
    edit('backend-inventory', 'helper:AppManagementFfProviderImpl',
        ins('installedApps=this._appRegistry.getAll()', KEEP_APP, ';', 1)),
    edit('backend-update-all', 'helper:AppManagementFfProviderImpl', ins('getAllAppIds()', KEEP_APP_ID, ',resultArgs=', 1)),
    // Update-availability sweep against the app repository.
    edit('update-availability-sweep', 'helper:AppManagementController',
        ins('this.appRegistry.getAll()', KEEP_APP, ',app=>{const appId', 1)),
    // Platform analytics APP_INSTALL events, success and failure.
    edit('analytics-install', 'helper:AppManagementController',
        ins('appId&&', '!' + CALL_EXPR + '(appId)&&', 'AnalyticsServiceBuilders_1', 2)),
    // Crash recovery, and no APP_CRASH analytics event for local-only apps.
    CRASH_EDITS[0],
    CRASH_EDITS[1],
    // The corrupt-app report.
    edit('corrupt-app-report', 'helper:CorruptAppsHandler', ins('()=>', CALL_EXPR + '(appId)?Promise.resolve():',
        'this._backendTransport.reportCorruptApp(appId,version', 1)),
    // Periodic autonomous update of every app, and the user-triggered
    // update of every app.
    edit('autoupdate-all', 'helper:AppsAutoupdater', ins('!appsUpdated.includes(entry)', '&&!' + CALL_EXPR + '(entry)', ')', 1)),
    edit('user-update-all', 'helper:MainApp',
        ins('getAllAppIds()', KEEP_APP_ID, ';return logger.info(`${logPrefix} Trying', 1)),
    // Diagnostic readout (DiagOap StatusOap).
    edit('diag-app-list', 'helper:DiagOapProvider', ins('getAllAppIds())', KEEP_APP_ID, ';', 2)),
    edit('diag-crash-status', 'helper:DiagOapProvider',
        ins('data){const logPrefix=`${this.CLASS_NAME}::persistCrashedStartingRunning`;',
            'if(' + CALL_EXPR + '(data.name))return Promise.resolve();', '', 1)),
    edit('diag-entries', 'helper:DiagOapProvider',
        ins('for(const entry of entries', '.filter(_e=>!' + CALL_EXPR + '(_e.name))', ')', 1)),
    edit('diag-entry-values', 'helper:DiagOapProvider',
        ins('entryValue=entries', '.filter(_e=>!' + CALL_EXPR + '(_e.appId))', '.map(', 1))
];

const APPMANAGEMENT_PATCHES = [
    helperInjection('AppManager', 'class AppManager{'),
    helperInjection('NpmPackageManager', 'class NpmPackageManager{'),
    // Repository version query: local-only apps resolve from ./preinstalled.
    edit('repository-version-query', 'helper:NpmPackageManager', ins('logPrefix),', CALL_EXPR + '(appId)?' +
        'Promise.reject(new OAPError(`${logPrefix} ${appId} is local-only; ' +
        'the app repository is not queried.`,"LOCAL_ONLY_APP")):', 'this._npmClient.view(appId)', 1)),
    // Package download: local-only apps never use the repository, so a
    // package missing from the preinstalled folder is never replaced by
    // one the repository serves under the app's name.
    edit('package-source', 'helper:NpmPackageManager',
        ins('ignoreNpmRegistry=!1){const logPrefix="NpmPackageManager::download";',
            CALL_EXPR + '(appId)&&(ignoreNpmRegistry=!0);', '', 1)),
    // Corrupt-app report on package verification failure.
    edit('corrupt-package-report', 'helper:AppManager',
        ins('vin=>{', CALL_EXPR + '(appId)||', 'this._backendTransport.reportCorruptApp(', 1))
];
// MainApp kills CertificateManager.js, which has the head unit's
// certificate service create an app's keychain, after 35 s. A local-only
// app's gets CERT_KILL_S: the deploy tool's copy of the script waits up to
// 120 s and, when it gives up, says why on stderr, which MainApp puts in
// the install's error.
const CERT_KILL_S = 125;
function certEdit(n) {
    return edit('keychain-time', 'helper:AppManager',
        ins('config.get("certificateManagerGids")),', CALL_EXPR + '(appId)?' + CERT_KILL_S + ':', '35)', n));
}
const APPMANAGEMENT_PATCHES_BASE = APPMANAGEMENT_PATCHES.slice();
APPMANAGEMENT_PATCHES.push(certEdit(2));

/* ---- MainApp's own fixes ----------------------------------------------
 * Optional edits that fix how MainApp keeps its registry and frees an
 * app's uid, for every app. Each falls back to MainApp's stock code on any
 * exception. Like every optional edit, each goes in wherever its anchor
 * fits exactly. */

/* FileStorage._writeDataToFile writes a registry entry (data/apps/<appId>.json)
 * or a metadata file (data/metadata/, data/) in place: a power cut or a
 * kill mid-write leaves it empty or partial, and MainApp then drops the app
 * and installs it again under a new uid. Below MAINAPP_DATA_DIR
 * the write goes to a new <file>.mgu-tmp in the same folder, is fsynced,
 * renamed over the file, and the folder fsynced. The temporary file takes the
 * file's owner and mode; created in the same folder, it takes the folder's
 * default ACL as the file did when MainApp created it, so the renamed file
 * ends as a stock write leaves it. A file that is not a regular file with
 * one link, an owner MainApp cannot give, any other error before the
 * rename: the stock write. The first write in a folder in each MainApp
 * process removes the .mgu-tmp files a cut-short write left there. MainApp
 * and our tools read only *.json from these folders. Writes elsewhere
 * (the per-user storage) are stock. */
const MAINAPP_DATA_DIR = OAP_ROOT + 'oap_12201/data/';
const ATOMIC_WRITE_SUFFIX = '.mgu-tmp';
const ATOMIC_WRITE_JS_1_8_2 = '(global.__mguAtomicWrite||(global.__mguAtomicWrite=function(){' +
    'var fs=require("fs"),path=require("path"),root=' + JSON.stringify(MAINAPP_DATA_DIR) +
    ',sfx=' + JSON.stringify(ATOMIC_WRITE_SUFFIX) + ',swept=Object.create(null),busy=Object.create(null);' +
    'function sweep(dir,cb){if(swept[dir])return cb();swept[dir]=!0;fs.readdir(dir,function(e,names){' +
    'var old=e?[]:names.filter(function(n){return n.slice(-sfx.length)===sfx&&!busy[dir+"/"+n]}),left=old.length;' +
    'if(!left)return cb();old.forEach(function(n){fs.unlink(dir+"/"+n,function(){--left||cb()})})})}' +
    'return function(stock,file,data,opts){return new Promise(function(resolve,reject){' +
    'var tmp=null,fd=null,over=!1,dir,buf,st=null;' +
    'function fallback(){if(over)return;over=!0;var t=tmp,f=fd;fd=null;' +
    'function go(){if(t!==null)delete busy[t];try{resolve(stock(file,data,opts))}catch(e){reject(e)}}' +
    'function rm(){t===null?go():fs.unlink(t,go)}f===null?rm():fs.close(f,rm)}' +
    'function step(fn){return function(e,v){if(over)return;if(e)return fallback();try{fn(v)}catch(x){fallback()}}}' +
    'function write(at){if(at>=buf.length)return fs.fsync(fd,step(function(){var f=fd;fd=null;' +
    'fs.close(f,step(function(){fs.rename(tmp,file,step(function(){over=!0;delete busy[tmp];' +
    'fs.open(dir,"r",function(e,d){if(e)return resolve();fs.fsync(d,function(){fs.close(d,function(){resolve()})})})}))}))}));' +
    'fs.write(fd,buf,at,buf.length-at,at,step(function(n){if(!(n>0))return fallback();write(at+n)}))}' +
    'function owned(t){var own=t.uid!==st.uid||t.gid!==st.gid,mod=(t.mode&4095)!==(st.mode&4095);' +
    '(own?function(cb){fs.fchown(fd,st.uid,st.gid,cb)}:function(cb){cb(null)})(step(function(){' +
    '(mod?function(cb){fs.fchmod(fd,st.mode&4095,cb)}:function(cb){cb(null)})(step(function(){write(0)}))}))}' +
    'try{if(typeof file!=="string"||file.indexOf(root)!==0||!/\\.json$/.test(file))return fallback();' +
    'dir=path.dirname(file);buf=Buffer.from(String(data),opts&&opts.encoding||"utf8");' +
    'fs.lstat(file,function(e,s){if(over)return;' +
    'if(e&&e.code!=="ENOENT"||s&&(!s.isFile()||s.nlink!==1))return fallback();st=s||null;' +
    'sweep(dir,function(){if(over)return;try{tmp=file+sfx;busy[tmp]=!0;fs.unlink(tmp,function(){if(over)return;' +
    'fs.open(tmp,"wx",st?st.mode&4095:opts.mode,step(function(f){fd=f;' +
    'st?fs.fstat(fd,step(owned)):write(0)}))})}catch(x){fallback()}})})}catch(x){fallback()}})}}()))';
// Keep each destination's temporary file exclusive through cleanup and any stock fallback.
function queueRegistryWrites(write, root) {
    const pending = new Map();
    return function (stock, file, data, opts) {
        const start = () => write(stock, file, data, opts);
        if (typeof file !== 'string' || file.indexOf(root) !== 0 || !/\.json$/.test(file)) return start();
        const key = require('path').normalize(file);
        const previous = pending.get(key);
        const next = previous ? previous.then(start, start) : start();
        pending.set(key, next);
        function done() {
            if (pending.get(key) === next) pending.delete(key);
        }
        next.then(done, done);
        return next;
    };
}
const ATOMIC_WRITE_JS = '(global.__mguQueuedWrite||(global.__mguQueuedWrite=(' +
    queueRegistryWrites.toString() + ')(' + ATOMIC_WRITE_JS_1_8_2 + ',' + JSON.stringify(MAINAPP_DATA_DIR) + ')))';
function atomicWriteEdit(source) {
    return edit('atomic-registry-write', null,
        ['writeFileAsync(absolutePath,data,{', source + '(writeFileAsync,absolutePath,data,{', 1]);
}
const ATOMIC_WRITE_EDIT = atomicWriteEdit(ATOMIC_WRITE_JS);
const ATOMIC_WRITE_EDIT_1_8_2 = atomicWriteEdit(ATOMIC_WRITE_JS_1_8_2);

/* AppFolderControl.removeAppPackageFolder removes oap_<uid> as MainApp;
 * when that fails (an app-owned folder MainApp cannot enter), it deletes
 * as the app's user and rejects whatever happened, so the uninstall stops
 * before it frees the uid. Deleting as the app's user leaves what it may
 * not remove (entries of MainApp's 0750 folders), so MainApp removes the
 * folder again: resolved when that succeeds, rejected with its error. */
const PKG_FOLDER_RETRY_JS = '(()=>{try{return this.removeFolder(packageFolderPath).then(r=>(logger.info(' +
    '`${logPrefix} removed once the app\'s own files were deleted as appUser.`),r))}catch(e){}})()||';
function pkgFolderRetry(open, close) {
    return edit('pkg-folder-retry', null, ins('.then(' + open + '()=>', PKG_FOLDER_RETRY_JS,
        'Promise.reject(err))))' + close + '}createAppDataFolder(', 1));
}
const PKG_FOLDER_RETRY_EDIT = pkgFolderRetry('', '');

/* AppManager.install's cleanup of a failed fresh install removes oap_<uid>
 * with removeFolder only and releases the uid once it is gone; through
 * removeAppPackageFolder it takes the same deletion as the app's user and
 * removal again. */
function freshInstallCleanup(control) {
    return edit('fresh-install-cleanup', null, ins('appPackageFolder=_appPackageFolder,',
        '(()=>{try{return ' + control + '.removeAppPackageFolder(userId)}catch(e){}})()||',
        control + '.removeFolder(appPackageFolder)', 1));
}
const FRESH_INSTALL_CLEANUP_EDIT = freshInstallCleanup('this._appFolderControl');

/* Included in the worker as source. MainApp's parent may start a new
 * worker immediately after a stop, before any boot service can intervene.
 * Only the worker that saw the live registration can authorize a retry. */
function updateHomes(fs, root, local) {
    const data = root + 'oap_12201/data/';
    const keep = { preservePackageFolder: true, preserveAppData: true, preserveUserData: true,
        preserveSecurityData: true, preserveAppShareFolder: true };
    function file(id) { return data + '.mgu-update-' + id; }
    function json(name) {
        try { return JSON.parse(fs.readFileSync(name, 'utf8')); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    function sync(dir) {
        const fd = fs.openSync(dir, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    function forget(id) {
        if (!/^[\w.-]+$/.test(id)) return;
        try { fs.unlinkSync(file(id)); sync(data); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    // A failure here must not send a registered app through failed-install cleanup.
    function complete(id) {
        try { forget(id); } catch (e) { /* the live registration takes precedence */ }
    }
    function identity(id, uid, first) {
        const home = root + 'oap_' + uid;
        // eCryptfs can get a different device number on each mount.
        const device = fs.lstatSync(data).dev;
        const dirs = ['', '/data', '/kvs', '/security'].map(s => {
            const st = fs.lstatSync(home + s);
            if (!st.isDirectory() || st.dev !== device || st.uid !== 12201 || st.gid !== uid) throw Error('App home ownership');
            return st.ino;
        });
        for (const dir of ['source', 'source_tmp']) {
            let st;
            try { st = fs.lstatSync(home + '/' + dir); }
            catch (e) { if (e.code === 'ENOENT' && !(first && dir === 'source')) continue; throw e; }
            const pkg = json(home + '/' + dir + '/package.json');
            if (!st.isDirectory() || st.dev !== device || st.uid !== 12201 || st.gid !== uid ||
                (pkg ? pkg.name !== id || pkg.mguLocalOnly : first && dir === 'source')) throw Error('App source identity');
        }
        return { id, uid, dirs };
    }
    function before(id, options, uid) {
        if (!/^[\w.-]+$/.test(id)) return;
        if (!options || !options.preserveUserId) return forget(id);
        if (local(id)) return;
        const app = json(data + 'apps/' + id + '.json');
        if (!app || app.userId !== uid || !Number.isSafeInteger(uid)) throw Error('App registration changed');
        save(id, identity(id, uid, true));
    }
    function save(id, record) {
        const tmp = file(id) + '.new';
        try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 384 });
        sync(tmp);
        fs.renameSync(tmp, file(id));
        sync(data);
    }
    // A worker-local marker bounds the extra install even if the attempt
    // counter could not be saved. Only staging proves the home unusable.
    const retry = Symbol();
    function reinstall(manager, id, options, stageFailed) {
        if (retry in options) return;
        return manager.install(id, Object.assign({}, options, { [retry]: stageFailed, ignoreCurrentlyInstalled: false }));
    }
    // A home can exist without any files charged to its UID. The fresh
    // installer clears its destination, so skip such homes too.
    async function vacant(ids, old) {
        const skipped = [];
        try {
            for (;;) {
                const uid = await ids.getFreeUserId();
                if (uid === old) throw Error('Reserved update UID');
                try { fs.lstatSync(root + 'oap_' + uid); }
                catch (e) {
                    if (e.code === 'ENOENT') return uid;
                    ids.releaseUserId(uid);
                    throw e;
                }
                skipped.push(uid);
            }
        } finally { skipped.forEach(uid => ids.releaseUserId(uid)); }
    }
    // Count before staging so a power cut counts too. Network and package
    // size errors give no reason to switch homes and reset the count.
    function attempts(record, tries) {
        try { save(record.id, Object.assign({}, record, { tries })); }
        catch (e) { /* the original record still allows a safe retry */ }
    }
    async function choose(id, ids, options) {
        const record = /^[\w.-]+$/.test(id) && json(file(id));
        if (!record) return { uid: await ids.getFreeUserId() };
        const uid = record.uid;
        if (record.id !== id || local(id) || !Number.isSafeInteger(uid) ||
            uid < ids._lowestUserId || uid > ids._highestUserId) throw Error('Unsafe update home');
        for (const name of fs.readdirSync(data + 'apps')) {
            if (!/\.json$/.test(name)) continue;
            const app = json(data + 'apps/' + name);
            if (!app || !Number.isSafeInteger(app.userId) || app.userId === uid || name === id + '.json') {
                throw Error('Conflicting app registration');
            }
        }
        const mappings = fs.readFileSync(root + 'oap_12201/security/uids.txt', 'utf8');
        for (const line of mappings.trim().split('\n')) {
            if (line.indexOf(uid + '=') === 0 && line !== uid + '=' + id) throw Error('Conflicting app mapping');
        }
        if (ids._usedUserIds.indexOf(uid) < 0) ids._usedUserIds.push(uid);
        const tries = record.tries || 0;
        delete record.tries;
        let safe = false;
        try { safe = JSON.stringify(identity(id, uid, false)) === JSON.stringify(record); }
        catch (e) { /* an incomplete home must stay untouched */ }
        if (!safe || options[retry] || tries >= 2) {
            // A second interruption may be another power cut. Prefer a new
            // slot, but a full pool still allows an intact home to resume.
            try {
                return { uid: await vacant(ids, uid) };
            } catch (e) {
                if (!safe || options[retry]) throw e;
            }
        } else {
            attempts(record, tries + 1);
        }
        return { uid, resetAttempts: () => attempts(record, 0) };
    }
    return { before, choose, keep, complete, reinstall };
}

// These edits form one operation. In particular a retry must never reach
// the fresh-install failure handler, which deletes the entire home.
const UPDATE_EDITS = [
    ['journal', ins('', 'const mguHomes=(' + updateHomes.toString() + ')(require("fs"),' +
        JSON.stringify(OAP_ROOT) + ',' + CALL_EXPR + ');', 'module.exports=AppManager;', 1)],
    ['save', ins('uninstall(appId,uninstallOptions,appUserId){',
        'mguHomes.before(appId,uninstallOptions,appUserId);', 'uninstallOptions=', 1)],
    ['attempt', ins('install(appId,options){', 'let mguRetry,mguRegistered,mguStageFailed;', 'options=', 1)],
    ['reserve', ['updatedApp?updatedApp.getUserId():this._userIdManager.getFreeUserId()',
        'updatedApp?updatedApp.getUserId():mguHomes.choose(appId,this._userIdManager,options)' +
        '.then(r=>(mguRetry=r.resetAttempts,r.uid))', 1]],
    ['stage', ins('', '(()=>{if(updatedApp||mguRetry){mguStageFailed=true;throw err}})(),', 'updatedApp=void 0,this.uninstall', 1)],
    ['preserve', ins('this._cleanUpAppFolders(userId,', 'mguRetry?mguHomes.keep:', '{preservePackageFolder:!0})', 1)],
    ['data', ins('updatedApp||', 'mguRetry||', 'this._appFolderControl.createApp', 3)],
    ['registered', ['.then(()=>updatedApp||this._appRegistry.getByIdAsync(appId))',
        '.then(()=>(mguRegistered=true,updatedApp||this._appRegistry.getByIdAsync(appId)))', 1]],
    ['failure', ['if(userId&&!updatedApp&&"E_APP_MANAGER_MAX_DISK_USAGE_EXCEEDED"!==err.code)',
        'if(mguRegistered)throw err;if(userId&&!updatedApp&&!mguRetry)', 1]],
    ['fallback', ins('this._appDiskSpaceManager.free(allocatedDiskSpace)}).then(()=>{',
        'if(mguRetry){if(Object.values(ERROR_CODES).includes(err.code)||err.code==="E_APP_MANAGER_MAX_DISK_USAGE_EXCEEDED")' +
        'mguRetry();else{const next=mguHomes.reinstall(this,appId,options,mguStageFailed);if(next)return next}}',
        'const e=new OAPError(', 1)],
    ['complete', ins('this._appRegistry.register(appId)', '.then(r=>(mguHomes.complete(appId),r))', ').then(', 2)]
].map(([id, patch]) => edit('update-home-' + id, 'helper:AppManager', patch));
UPDATE_EDITS.forEach(p => { EDIT_TITLES[EDIT_INFO.get(p).id] = 'interrupted app update'; });

const FIX_EDITS = {
    main: [ATOMIC_WRITE_EDIT, PKG_FOLDER_RETRY_EDIT],
    appmanagement: [FRESH_INSTALL_CLEANUP_EDIT]
};
function withFixes(sets, fixes) {
    return { main: sets.main.concat(fixes.main), appmanagement: sets.appmanagement.concat(fixes.appmanagement) };
}

const UPDATE_FIXES = { main: FIX_EDITS.main, appmanagement: FIX_EDITS.appmanagement.concat(UPDATE_EDITS) };
const PATCH_SETS = withFixes({ main: MAIN_PATCHES, appmanagement: APPMANAGEMENT_PATCHES }, UPDATE_FIXES);

// Patch sets of earlier releases whose edits differ from PATCH_SETS, as
// { version, main, appmanagement }, newest first. A release that changes the
// text an edit writes or HELPER_JS moves the outgoing sets here under the
// last version that shipped them; an anchor that pins the same insertion
// point needs no entry (tests: "the patch set is recorded", and the
// reference firmware case). 1.7.6 shipped a single global.__mguLocalOnly
// helper per bundle; 1.7.5 (through 1.5.0) shipped per-module inline
// helpers; 1.4.0 (and 1.3.0) also lacked the CertificateManager kill time;
// 1.2.2 (and 1.2.0, 1.2.1) also differed in the crash-recovery edit;
// 1.1.0 (and 1.0.0) in those and the helper.
function withHelper(patches, helper) {
    return patches.map((p) => [p[0], p[1].split(HELPER_JS_1_7_5).join(helper), p[2]]);
}
const HELPERS_8_3_2 = [
    'var AppManagementFfProviderImplOptions;', 'class AppManagementController{',
    'class CorruptAppsHandler{', 'class AppsAutoupdater{', 'class MainApp{', 'class DiagOapProvider{'
];
const HELPERS_APPMGMT = ['class AppManager{', 'class NpmPackageManager{'];
const MAIN_PATCHES_1_7_6 = v176Set(MAIN_PATCHES, 'class CorruptAppsHandler{', HELPER_JS_1_7_6);
const APPMANAGEMENT_PATCHES_1_7_6 = v176Set(APPMANAGEMENT_PATCHES, 'class AppManager{', HELPER_JS_1_7_6);
const MAIN_PATCHES_1_7_5 = legacySet(MAIN_PATCHES, HELPERS_8_3_2, HELPER_JS_1_7_5);
const APPMANAGEMENT_PATCHES_1_7_5 = legacySet(APPMANAGEMENT_PATCHES, HELPERS_APPMGMT, HELPER_JS_1_7_5);
const APPMANAGEMENT_PATCHES_1_4_0 = legacySet(APPMANAGEMENT_PATCHES_BASE, HELPERS_APPMGMT, HELPER_JS_1_7_5);
const MAIN_PATCHES_1_2_2 = MAIN_PATCHES_1_7_5.filter((p) => p[0] !== CRASH_EDITS[1][0]).map((p) => p[0] === CRASH_EDITS[0][0] ?
    ins('Corruption:0});', 'isLocalOnlyApp(appId)||', 'buildAnalyticsService()', 1) : p);
const EARLIER_PATCH_SETS = [
    { version: '1.7.6', main: MAIN_PATCHES_1_7_6, appmanagement: APPMANAGEMENT_PATCHES_1_7_6 },
    { version: '1.7.5', main: MAIN_PATCHES_1_7_5, appmanagement: APPMANAGEMENT_PATCHES_1_7_5 },
    { version: '1.4.0', main: MAIN_PATCHES_1_7_5, appmanagement: APPMANAGEMENT_PATCHES_1_4_0 },
    { version: '1.2.2', main: MAIN_PATCHES_1_2_2, appmanagement: APPMANAGEMENT_PATCHES_1_4_0 },
    { version: '1.1.0', main: withHelper(MAIN_PATCHES_1_2_2, HELPER_JS_1_1_0),
        appmanagement: withHelper(APPMANAGEMENT_PATCHES_1_4_0, HELPER_JS_1_1_0) }
];

// oap-mainapp 8.1.1 (HU software 16.20.4). It has no platform analytics, no
// update-availability sweep and no DiagOap provider, so those edits have no
// counterpart. Its updateAllApps, its autonomous update of every app and its
// crash recovery read differently around the same insertion points; the crash
// gate precedes no analytics event. Its install and update share one
// CertificateManager call.
const KNOWN_SHA256_8_1_1 = {
    main: '23d24905391f87bd81036aba39aec16d4dd577fef5dfc6bc310db5216d18391b',
    appmanagement: '93b3df8b7dd00e5ae7529b2409d7a7afb062e6f18c2ab3c0344bb9efa06accf0'
};
const MAIN_PATCHES_8_1_1 = [
    helperInjection('AppManagementFfProviderImpl', 'class AppManagementFfProviderImpl{'),
    helperInjection('CorruptAppsHandler', 'class CorruptAppsHandler{'),
    helperInjection('AppsAutoupdater', 'class AppsAutoupdater{'),
    helperInjection('MainApp', 'class MainApp{'),
    edit('backend-inventory', 'helper:AppManagementFfProviderImpl',
        ins('installedApps=this._appRegistry.getAll()', KEEP_APP, ';', 1)),
    edit('backend-update-all', 'helper:AppManagementFfProviderImpl',
        ins('getAllAppIds()', KEEP_APP_ID, ';const resultArgs=', 1)),
    edit('crash-gate', 'helper:CorruptAppsHandler',
        ins(CRASH_GATE_BEFORE, crashGateJs('CorruptAppsHandler::_tryRecoverApp', '', ''), 'let recoveryAction=', 1)),
    CRASH_EDITS[1],
    edit('corrupt-app-report', 'helper:CorruptAppsHandler', ins('()=>', CALL_EXPR + '(appId)?Promise.resolve():',
        'this._backendTransport.reportCorruptApp(appId,version', 1)),
    edit('autoupdate-all', 'helper:AppsAutoupdater',
        ins('getAllAppIds()', KEEP_APP_ID, '.forEach(appId=>{this._appManager.update(appId,', 1)),
    edit('user-update-all', 'helper:MainApp',
        ins('getAllAppIds()', KEEP_APP_ID, ';return logger.info(`${logPrefix} Trying', 1))
];
const APPMANAGEMENT_PATCHES_8_1_1 = APPMANAGEMENT_PATCHES_BASE.concat([certEdit(1)]);
const PATCH_SETS_8_1_1 = withFixes({ main: MAIN_PATCHES_8_1_1, appmanagement: APPMANAGEMENT_PATCHES_8_1_1 }, FIX_EDITS);
const HELPERS_8_1_1 = ['class AppManagementFfProviderImpl{', 'class CorruptAppsHandler{', 'class AppsAutoupdater{', 'class MainApp{'];
const EARLIER_PATCH_SETS_8_1_1 = [
    {
        version: '1.7.6',
        main: v176Set(MAIN_PATCHES_8_1_1, 'class CorruptAppsHandler{', HELPER_JS_1_7_6),
        appmanagement: v176Set(APPMANAGEMENT_PATCHES_8_1_1, 'class AppManager{', HELPER_JS_1_7_6)
    },
    {
        version: '1.7.5',
        main: legacySet(MAIN_PATCHES_8_1_1, HELPERS_8_1_1, HELPER_JS_1_7_5),
        appmanagement: legacySet(APPMANAGEMENT_PATCHES_8_1_1, HELPERS_APPMGMT, HELPER_JS_1_7_5)
    }
];

// oap-mainapp 6.5.5. Its main.js and AppManagement.js are bytecode-loader
// stubs that run main.bundle.js and AppManagement.bundle.js; its bundles
// take 8.1.1's edits.
const KNOWN_SHA256_6_5_5 = {
    main: '78a37fcafdb780771226e9710de9911ffc9608e3be2a394360874f0ec16faa25',
    appmanagement: 'f53e7e8a9775c36a136f38de89cebd8eec58cb88e079ce3ca5d4f1b1447b8200'
};

// oap-mainapp 6.4.8. Laid out as 6.5.5 (bytecode-loader stubs, edits in
// main.bundle.js and AppManagement.bundle.js); its AppManagement bundle takes
// 8.1.1's edits. Its main bundle differs from 8.1.1's in three places:
// - besides AppManagementFfProviderImpl it has AppManagementProviderImpl,
//   also a joynr provider registered out-car (outCarProviderQos), with its
//   own getAllInstalledApps and updateAllApps: both are filtered as the
//   AppManagement_ff ones are, so the backend inventory anchor is pinned to
//   the _ff one by what follows it;
// - its crash recovery has no StartableCouncil: the restart counted is the
//   one after app.disableStart();
// - its autonomous update of every app calls update(appId) alone.
const KNOWN_SHA256_6_4_8 = {
    main: '44f1fe1e0ff589984b9812d3cbff25671e01d2e21fd3ff9d4f8d9d193962738c',
    appmanagement: '68df36d7b37ee7180c7863331f9616e5e6641e056c982374167f42fc2916c00c'
};
const MAIN_PATCHES_6_4_8 = [
    helperInjection('AppManagementFfProviderImpl', 'class AppManagementFfProviderImpl{'),
    helperInjection('AppManagementProviderImpl', 'class AppManagementProviderImpl{'),
    helperInjection('CorruptAppsHandler', 'class CorruptAppsHandler{'),
    helperInjection('AppsAutoupdater', 'class AppsAutoupdater{'),
    helperInjection('MainApp', 'class MainApp{'),
    edit('backend-inventory', 'helper:AppManagementFfProviderImpl',
        ins('installedApps=this._appRegistry.getAll()', KEEP_APP, ';logger.debug(`${logPrefix} retrieved', 1)),
    edit('backend-update-all', 'helper:AppManagementFfProviderImpl',
        ins('getAllAppIds()', KEEP_APP_ID, ';const resultArgs=', 1)),
    edit('provider-inventory', 'helper:AppManagementProviderImpl',
        ins('installedApps=this._appRegistry.getAll()', KEEP_APP, ';return logger.debug(`${logPrefix} retrieved', 1)),
    edit('provider-update-all', 'helper:AppManagementProviderImpl',
        ins('getAllAppIds()', KEEP_APP_ID, ';return Promise.mapSeries(installedAppIds,appId=>this.updateApp(', 1)),
    edit('crash-gate', 'helper:CorruptAppsHandler',
        ins(CRASH_GATE_BEFORE, crashGateJs('CorruptAppsHandler::_tryRecoverApp', '', ''), 'let recoveryAction=', 1)),
    edit('crash-count', 'helper:CorruptAppsHandler',
        ins('appCorruptInfo.recoveryAttemptsSinceCorruption++,', CRASH_COUNT_JS, 'app.disableStart();', 1)),
    edit('corrupt-app-report', 'helper:CorruptAppsHandler', ins('()=>', CALL_EXPR + '(appId)?Promise.resolve():',
        'this._backendTransport.reportCorruptApp(appId,version', 1)),
    edit('autoupdate-all', 'helper:AppsAutoupdater',
        ins('getAllAppIds()', KEEP_APP_ID, '.forEach(appId=>{this._appManager.update(appId)})', 1)),
    edit('user-update-all', 'helper:MainApp',
        ins('getAllAppIds()', KEEP_APP_ID, ';return logger.info(`${logPrefix} Trying', 1))
];
// Of MainApp's own fixes its main bundle takes pkg-folder-retry (its
// FileStorage writes through its own fs.writeFile call).
const PATCH_SETS_6_4_8 = { main: MAIN_PATCHES_6_4_8.concat([PKG_FOLDER_RETRY_EDIT]), appmanagement: PATCH_SETS_8_1_1.appmanagement };
const HELPERS_6_4_8 = ['class AppManagementFfProviderImpl{', 'class AppManagementProviderImpl{',
    'class CorruptAppsHandler{', 'class AppsAutoupdater{', 'class MainApp{'];
const EARLIER_PATCH_SETS_6_4_8 = [
    {
        version: '1.7.6',
        main: v176Set(MAIN_PATCHES_6_4_8, 'class CorruptAppsHandler{', HELPER_JS_1_7_6),
        appmanagement: EARLIER_PATCH_SETS_8_1_1[0].appmanagement
    },
    {
        version: '1.7.5',
        main: legacySet(MAIN_PATCHES_6_4_8, HELPERS_6_4_8, HELPER_JS_1_7_5),
        appmanagement: EARLIER_PATCH_SETS_8_1_1[1].appmanagement
    }
];

// oap-mainapp 8.2.10. Its update-availability sweep is
// AppsAutoupdater._areUpdatesAvailable, which reads the registry as
// this._appRegistry; its other edits are 8.3.2's.
const KNOWN_SHA256_8_2_10 = {
    main: 'b56f499d944ff1f9cab5a81f9af8bfb641d1e710fca007f0f7c3a63c2c5af12f',
    appmanagement: '21d8d9a9054860e5e3ec4b2233e73e84bba7b7526c1b654c1f86b8e98cd4884e'
};
const MAIN_PATCHES_8_2_10 = MAIN_PATCHES.map((p) => p[0] === 'this.appRegistry.getAll(),app=>{const appId' ?
    edit('update-availability-sweep', 'helper:AppsAutoupdater',
        ins('this._appRegistry.getAll()', KEEP_APP, ',app=>{const appId', 1)) : p);
const PATCH_SETS_8_2_10 = withFixes({ main: MAIN_PATCHES_8_2_10, appmanagement: APPMANAGEMENT_PATCHES }, UPDATE_FIXES);
const EARLIER_PATCH_SETS_8_2_10 = [
    {
        version: '1.7.6',
        main: v176Set(MAIN_PATCHES_8_2_10, 'class CorruptAppsHandler{', HELPER_JS_1_7_6),
        appmanagement: APPMANAGEMENT_PATCHES_1_7_6
    },
    {
        version: '1.7.5',
        main: legacySet(MAIN_PATCHES_8_2_10, HELPERS_8_3_2, HELPER_JS_1_7_5),
        appmanagement: APPMANAGEMENT_PATCHES_1_7_5
    }
];

// oap-mainapp 8.2.0. It has no platform analytics and no
// AppManagementController sweep; its update-availability sweep is
// AppsAutoupdater._areUpdatesAvailable, a forEach over the registry. Its
// crash recovery declares appCorruptInfo and recoveryAction in one const
// list, so the gate ends that list after appCorruptInfo and recoveryAction
// is picked after the gate, by the counter the gate leaves; the gate
// precedes no analytics event. Its other edits are 8.3.2's.
const KNOWN_SHA256_8_2_0 = {
    main: '1b18dc65dfa79352e0fb4baa0f06960831207f81775c75c77764af8bec5f34ca',
    appmanagement: 'd354b0f7fd4d4c396df62fce4d90495a0335ffb1c2225a27ac9178882dc6115c'
};
const CRASH_GATE_AFTER_8_2_0 = 'recoveryAction={0:';
const MAIN_EDITS_8_2_0 = {
    'update-availability-sweep': edit('update-availability-sweep', 'helper:AppsAutoupdater',
        ins('return this._appRegistry.getAll()', KEEP_APP, '.forEach(app=>{checkUpdateAvailablePromises', 1)),
    'crash-gate': edit('crash-gate', 'helper:CorruptAppsHandler', [
        CRASH_GATE_BEFORE.slice(0, -1) + ',' + CRASH_GATE_AFTER_8_2_0,
        CRASH_GATE_BEFORE + crashGateJs('CorruptAppsHandler::_tryRecoverApp', '', '') + 'const ' + CRASH_GATE_AFTER_8_2_0, 1])
};
const MAIN_PATCHES_8_2_0 = MAIN_PATCHES.filter((p) => ['analytics-install', 'helper:AppManagementController'].indexOf(EDIT_INFO.get(p).id) < 0)
    .map((p) => MAIN_EDITS_8_2_0[EDIT_INFO.get(p).id] || p);
const PATCH_SETS_8_2_0 = withFixes({ main: MAIN_PATCHES_8_2_0, appmanagement: APPMANAGEMENT_PATCHES }, UPDATE_FIXES);
const HELPERS_8_2_0 = HELPERS_8_3_2.filter((h) => h !== 'class AppManagementController{');
const EARLIER_PATCH_SETS_8_2_0 = [
    {
        version: '1.7.6',
        main: v176Set(MAIN_PATCHES_8_2_0, 'class CorruptAppsHandler{', HELPER_JS_1_7_6),
        appmanagement: APPMANAGEMENT_PATCHES_1_7_6
    },
    {
        version: '1.7.5',
        main: legacySet(MAIN_PATCHES_8_2_0, HELPERS_8_2_0, HELPER_JS_1_7_5),
        appmanagement: APPMANAGEMENT_PATCHES_1_7_5
    }
];

// MainApp-21 (iDrive 8). Its predicate decides an app MainApp-21 is
// installing by MainApp-21's own preinstalled_apps; registry, app folders
// and override list are where iDrive 7 has them.
const PREINSTALLED_DIR_21 = '/usr/lib/oap-mainapp21/preinstalled_apps/';
const HELPER_JS_21 = helperJs(PREINSTALLED_DIR_21);
const HELPER_JS_21_1_7_6 = helperJs176(PREINSTALLED_DIR_21);
const HELPER_JS_21_1_7_5 = helperJs175(PREINSTALLED_DIR_21);

// oap-mainapp 9.3.4-pr-1052.3, HU I-step 036.010.004.
const KNOWN_SHA256_21 = {
    main: 'c96c81653952fd9b24e2718cead75b18c1a1d5be7b336f6f7053ce3c23490b33',
    appmanagement: 'fb9a9b5326264bf68e39db577b6d123b5f7e657b1c8d3abf996511799c1e517a'
};

/* A NpmPackageManager method's first statement: a local-only app's
 * request is refused before it reaches the app repository. */
function refuseLocalOnly(method) {
    return 'if(params&&' + CALL_EXPR + '(params.packageName))return PromiseExt_1.default.reject(' +
        'new OAPError_1.default(`NpmPackageManager::' + method + ' ${params.packageName} is local-only; ' +
        'the app repository is not queried.`,"LOCAL_ONLY_APP"));';
}

const MAIN_PATCHES_21 = [
    // Shared predicate on global.__mguLocalOnly, initialized lazily by whichever module evaluates first.
    helperInjection('AppManagementFfProviderImpl', 'class AppManagementFfProviderImpl{', HELPER_JS_21),
    helperInjection('AppManagementController', 'let AppManagementController=AppManagementController_1=class', HELPER_JS_21),
    helperInjection('CorruptAppsHandler', 'let CorruptAppsHandler=class', HELPER_JS_21),
    helperInjection('AppsAutoupdater', 'let AppsAutoupdater=class', HELPER_JS_21),
    helperInjection('MainApp', 'let MainApp=class', HELPER_JS_21),
    helperInjection('DiagOapProvider', 'class DiagOapProvider21{', HELPER_JS_21),
    helperInjection('NpmPackageManager', 'class NpmPackageManager{', HELPER_JS_21),
    helperInjection('AnalyticsAppStartStopEvents', 'let AnalyticsAppStartStopEvents=class', HELPER_JS_21),
    helperInjection('AppReleaseNotesControl', 'let AppReleaseNotesControl=class', HELPER_JS_21),
    // Backend inventory (AppManagement_ff.getAllInstalledApps) and the
    // backend-triggered update of every app (updateAllApps).
    edit('backend-inventory', 'helper:AppManagementFfProviderImpl',
        ins('installedApps=this._appRegistry.getAll()', KEEP_APP, ';', 1)),
    edit('backend-update-all', 'helper:AppManagementFfProviderImpl', ins('getAllAppIds()', KEEP_APP_ID, ',resultArgs=', 1)),
    // Update-availability sweep against the app repository.
    edit('update-availability-sweep', 'helper:AppManagementController',
        ins('this.appRegistry.getAll()', KEEP_APP, ',(app=>{const appId', 1)),
    // Platform analytics APP_INSTALL events, success and failure.
    edit('analytics-install', 'helper:AppManagementController', ins('const settings=app.getSettings();',
        CALL_EXPR + '(entry.appId)||', '(0,AnalyticsServiceBuilders_1', 1)),
    edit('analytics-install-failed', 'helper:AppManagementController',
        ins('entry.appId&&', '!' + CALL_EXPR + '(entry.appId)&&', '(0,AnalyticsServiceBuilders_1', 1)),
    // Crash recovery (after MainApp-21's head-unit-shutdown check), and no
    // APP_CRASH analytics event for local-only apps. A local-only app never
    // reaches MainApp-21's later rungs (the forced update, the data wipe,
    // the disable); its 48 h reset clears the stock counters only.
    // MainApp-21 holds a crashed app unstartable (NOT_IN_CORRUPT_APPS_HANDLING)
    // until its recovery ends; an app left stopped is released, so its tile
    // starts it again.
    edit('crash-gate', 'helper:CorruptAppsHandler', ins('Promise.resolve();', crashGateJs('CorruptAppsHandler::tryRecoverApp',
        'app.updateStartableCouncil(StartableCouncil_1.default.NOT_IN_CORRUPT_APPS_HANDLING,!0);'),
    '(0,AnalyticsServiceBuilders_1', 1)),
    edit('crash-count', 'helper:CorruptAppsHandler',
        ins('appCorruptInfo.recoveryAttemptsSinceCorruption++,', CRASH_COUNT_JS, 'app.updateStartableCouncil(', 1)),
    // The corrupt-app report.
    edit('corrupt-app-report', 'helper:CorruptAppsHandler', ins('return ', CALL_EXPR + '(appId)?Promise.resolve():',
        'this.backendTransport.reportCorruptApp(appId,version', 1)),
    // Platform analytics APP_START and APP_STOP events.
    edit('analytics-stop', 'helper:AnalyticsAppStartStopEvents',
        ins('sendStopEvent(payload){', 'if(' + CALL_EXPR + '(payload.appName))return;', 'const logPrefix=', 1)),
    edit('analytics-start', 'helper:AnalyticsAppStartStopEvents',
        ins('sendStartEvent(payload){', 'if(' + CALL_EXPR + '(payload.appName))return;', 'const logPrefix=', 1)),
    // Periodic autonomous update of every app, and the user-triggered
    // update of every app.
    edit('autoupdate-all', 'helper:AppsAutoupdater', ins('!appsUpdated.includes(entry)', '&&!' + CALL_EXPR + '(entry)', ')', 1)),
    edit('user-update-all', 'helper:MainApp', ins('getAllAppIds()', KEEP_APP_ID, ',reSortedList=', 1)),
    // Release notes request for updated apps.
    edit('release-notes', 'helper:AppReleaseNotesControl',
        ins('apps:updatedAppsMetadata', '.filter(metadata=>!' + CALL_EXPR + '(metadata.appId))', '.map(', 1)),
    // App-repository package downloads (also the predownload before a
    // software update): a package missing from the preinstalled folder is
    // never replaced by one the repository serves under the app's name.
    // And the repository version queries.
    edit('package-source', 'helper:NpmPackageManager', ins('download(params){', refuseLocalOnly('download'),
        'const logPrefix="NpmPackageManager::download";', 1)),
    edit('repository-version-query', 'helper:NpmPackageManager',
        ins('getLatestAppVersion(params){', refuseLocalOnly('getLatestAppVersion'), 'const logPrefix=', 1)),
    edit('repository-version-info', 'helper:NpmPackageManager',
        ins('getLatestAppVersionInfo(params){', refuseLocalOnly('getLatestAppVersionInfo'), 'const logPrefix=', 1)),
    // Diagnostic readout (DiagOap StatusOap); provisioning lists our apps
    // as installable too.
    edit('diag-app-list', 'helper:DiagOapProvider',
        ins('_.union(this.installableApps,this.appRegistry.getAllAppIds())', KEEP_APP_ID, ';', 2)),
    edit('diag-crash-status', 'helper:DiagOapProvider',
        ins('data){const logPrefix=`${this.CLASS_NAME}::persistCrashedStartingRunning`;',
            'if(' + CALL_EXPR + '(data.name))return Promise.resolve();', '', 1)),
    edit('diag-entries', 'helper:DiagOapProvider',
        ins('for(const entry of entries', '.filter(_e=>!' + CALL_EXPR + '(_e.name))', ')', 1)),
    edit('diag-entry-values', 'helper:DiagOapProvider',
        ins('entryValue=entries', '.filter(_e=>!' + CALL_EXPR + '(_e.appId))', '.map(', 1))
];

const APPMANAGEMENT_PATCHES_21 = [
    helperInjection('AppManager', 'class AppManager{', HELPER_JS_21),
    // Corrupt-app report on package verification failure.
    edit('corrupt-package-report', 'helper:AppManager',
        ins('vin=>{', CALL_EXPR + '(appId)||', 'this.backendTransport.reportCorruptApp(', 1))
];

// MainApp-21 9.3.4 carries AppFolderControl in both bundles.
const FIX_EDITS_21 = {
    main: [ATOMIC_WRITE_EDIT, pkgFolderRetry('(', '))')],
    appmanagement: [pkgFolderRetry('(', '))'), freshInstallCleanup('this.appFolderControl')]
};
const PATCH_SETS_21 = withFixes({ main: MAIN_PATCHES_21, appmanagement: APPMANAGEMENT_PATCHES_21 }, FIX_EDITS_21);
const HELPERS_21 = [
    'class AppManagementFfProviderImpl{', 'let AppManagementController=AppManagementController_1=class',
    'let CorruptAppsHandler=class', 'let AppsAutoupdater=class', 'let MainApp=class',
    'class DiagOapProvider21{', 'class NpmPackageManager{',
    'let AnalyticsAppStartStopEvents=class', 'let AppReleaseNotesControl=class'
];
const HELPERS_APPMGMT_21 = ['class AppManager{'];
const EARLIER_PATCH_SETS_21 = [
    {
        version: '1.7.6',
        main: v176Set(MAIN_PATCHES_21, 'let CorruptAppsHandler=class', HELPER_JS_21_1_7_6),
        appmanagement: v176Set(APPMANAGEMENT_PATCHES_21, 'class AppManager{', HELPER_JS_21_1_7_6)
    },
    {
        version: '1.7.5',
        main: legacySet(MAIN_PATCHES_21, HELPERS_21, HELPER_JS_21_1_7_5),
        appmanagement: legacySet(APPMANAGEMENT_PATCHES_21, HELPERS_APPMGMT_21, HELPER_JS_21_1_7_5)
    }
];

// oap-mainapp 9.2.15-pr-867.1, an earlier iDrive 8 release. Its bundles are
// minified without parentheses around a lone arrow parameter; its crash
// recovery marks the app recovering and sends APP_CRASH first and checks
// for a head-unit shutdown further down, so the gate goes before that mark
// (a local-only app skips only the event); its corrupt-app report and
// release-notes request read differently around the same insertion points.
// Its other edits are 9.3.4's.
const KNOWN_SHA256_21_9_2_15 = {
    main: 'd5bb67a997a8c1e3f4bee9716356c2f0fa07b4788418d35d420425812aa43581',
    appmanagement: 'd73a7e7a38c21eeba2ba0402090f39b43ccdc7d0279b05773b1928a542c95a16'
};
const CRASH_GATE_BEFORE_9_2_15 = '{recoveryAttemptsSinceCorruption:0});';
const CRASH_EVENT_9_2_15 = 'appCorruptInfo.isRecovering=!0,';
const MAIN_EDITS_21_9_2_15 = {
    'this.appRegistry.getAll(),(app=>{const appId': ins('this.appRegistry.getAll()', KEEP_APP, ',app=>{const appId', 1),
    'Promise.resolve();(0,AnalyticsServiceBuilders_1': [
        CRASH_GATE_BEFORE_9_2_15 + CRASH_EVENT_9_2_15 + '(0,AnalyticsServiceBuilders_1',
        CRASH_GATE_BEFORE_9_2_15 + crashGateJs('CorruptAppsHandler::tryRecoverApp',
            'app.updateStartableCouncil(StartableCouncil_1.default.NOT_IN_CORRUPT_APPS_HANDLING,!0);', '') +
        CRASH_EVENT_9_2_15 + 'appCorruptInfo.localOnlyRestarts||(0,AnalyticsServiceBuilders_1', 1],
    'return this.backendTransport.reportCorruptApp(appId,version':
        ins('then(()=>', CALL_EXPR + '(appId)?Promise.resolve():', 'this.backendTransport.reportCorruptApp(appId,version', 1),
    'apps:updatedAppsMetadata.map(':
        ins('apps:metadataAboutUpdates', '.filter(metadata=>!' + CALL_EXPR + '(metadata.appId))', '.map(', 1)
};
const PATCH_SETS_21_9_2_15 = {
    main: MAIN_PATCHES_21.map((p) => (MAIN_EDITS_21_9_2_15[p[0]] ?
        edit(EDIT_INFO.get(p).id, EDIT_INFO.get(p).helper, MAIN_EDITS_21_9_2_15[p[0]]) : p)),
    appmanagement: APPMANAGEMENT_PATCHES_21
};
const EARLIER_PATCH_SETS_21_9_2_15 = [
    {
        version: '1.7.6',
        main: v176Set(PATCH_SETS_21_9_2_15.main, 'let CorruptAppsHandler=class', HELPER_JS_21_1_7_6),
        appmanagement: EARLIER_PATCH_SETS_21[0].appmanagement
    },
    {
        version: '1.7.5',
        main: legacySet(PATCH_SETS_21_9_2_15.main, HELPERS_21, HELPER_JS_21_1_7_5),
        appmanagement: EARLIER_PATCH_SETS_21[1].appmanagement
    }
];

function bundlePaths(root) {
    return { main: root + '/src/main.js', appmanagement: root + '/src/AppManagement/AppManagement.js' };
}
/* MainApp 6.5.5 ships <name>.js as a bytecode-loader stub that reads and
 * runs <name>.bundle.js; 8.x and MainApp-21 ship the bundle in <name>.js.
 * The .bundle.js.bytecode cache is left in place: Node 8's V8 rejects
 * cached data made for a source of another length, which every edit
 * changes, and compiles the source; revert restores the bundle byte for
 * byte so the original cache applies again. */
function bundlePathFor(file) {
    const bundle = file.replace(/\.js$/, '.bundle.js');
    return bundle !== file && fs.existsSync(bundle) ? bundle : file;
}
function resolveBundlePaths(paths) {
    const out = {};
    Object.keys(paths).forEach((k) => {
        out[k] = bundlePathFor(paths[k]);
    });
    return out;
}
/* Each unit's MainApp releases, as { version, sets: { current, earlier },
 * known }, the first the one problems are reported for when no release's
 * edits fit. */
const UNITS = {
    ID7: { paths: DEFAULT_PATHS, mainapps: [
        { version: '8.3.2', sets: { current: PATCH_SETS, earlier: EARLIER_PATCH_SETS }, known: KNOWN_SHA256 },
        { version: '8.2.10', sets: { current: PATCH_SETS_8_2_10, earlier: EARLIER_PATCH_SETS_8_2_10 }, known: KNOWN_SHA256_8_2_10 },
        { version: '8.2.0', sets: { current: PATCH_SETS_8_2_0, earlier: EARLIER_PATCH_SETS_8_2_0 }, known: KNOWN_SHA256_8_2_0 },
        { version: '8.1.1', sets: { current: PATCH_SETS_8_1_1, earlier: EARLIER_PATCH_SETS_8_1_1 }, known: KNOWN_SHA256_8_1_1 },
        { version: '6.5.5', sets: { current: PATCH_SETS_8_1_1, earlier: EARLIER_PATCH_SETS_8_1_1 }, known: KNOWN_SHA256_6_5_5 },
        { version: '6.4.8', sets: { current: PATCH_SETS_6_4_8, earlier: EARLIER_PATCH_SETS_6_4_8 }, known: KNOWN_SHA256_6_4_8 }
    ] },
    ID8: { paths: bundlePaths('/usr/lib/oap-mainapp21'), mainapps: [
        { version: '9.3.4', sets: { current: PATCH_SETS_21, earlier: EARLIER_PATCH_SETS_21 }, known: KNOWN_SHA256_21 },
        { version: '9.2.15', sets: { current: PATCH_SETS_21_9_2_15, earlier: EARLIER_PATCH_SETS_21_9_2_15 }, known: KNOWN_SHA256_21_9_2_15 }
    ] }
};

/* The head unit whose MainApp oapcontroller starts: iDrive 8's MainApp-21
 * when the kernel command line names hardware generation 21 or later
 * (hwgen=21), else iDrive 7's. */
function unitOf(cmdline) {
    const m = /(?:^|\s)hwgen=(\d+)(?:\s|$)/.exec(cmdline || '');
    return m && Number(m[1]) >= 21 ? 'ID8' : 'ID7';
}

function detectUnit() {
    try {
        return unitOf(fs.readFileSync('/proc/cmdline', 'utf8'));
    } catch (e) {
        return 'ID7';
    }
}

function helperDefOf(patches) {
    return patches.some((p) => p[1].indexOf(HELPER_DEF) === 0) ? HELPER_DEF : LEGACY_HELPER_DEF;
}

function strayPredicates(text) {
    return PREDICATES.reduce((n, name) => n + count(text, name), 0);
}

/* The bundle code takes either a string or a Buffer (a bundle as read
 * from its file) for text; anchors and replacements are ASCII strings,
 * which match a bundle's bytes as they match its decoded text. */
function count(text, sub) {
    let n = 0;
    for (let i = text.indexOf(sub); i >= 0; i = text.indexOf(sub, i + sub.length)) {
        n += 1;
    }
    return n;
}

/* Every non-overlapping occurrence of from, left to right; text itself
 * when there is none. */
function replaceAll(text, from, to) {
    let i = text.indexOf(from);
    if (i < 0) {
        return text;
    }
    const parts = [];
    let last = 0;
    for (; i >= 0; i = text.indexOf(from, last)) {
        parts.push(text.slice(last, i));
        last = i + from.length;
    }
    parts.push(text.slice(last));
    if (!Buffer.isBuffer(text)) {
        return parts.join(to);
    }
    const sep = Buffer.from(to, 'latin1');
    return Buffer.concat(parts.reduce((all, part, k) => (k ? all.concat([sep, part]) : [part]), []));
}

function same(a, b) {
    return a === b || (Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b));
}

function sha256(text) {
    return crypto.createHash('sha256').update(text, Buffer.isBuffer(text) ? undefined : 'utf8').digest('hex');
}

function md5(data) {
    return crypto.createHash('md5').update(data).digest('hex');
}

function short(anchor) {
    return JSON.stringify(anchor.slice(0, 60) + '...');
}

/* 'patched', 'unpatched', or a list of problems. Stock bundles never name
 * the predicate: patched means every occurrence of it is one of these
 * edits, unpatched means there is none. */
function classify(text, patches) {
    const helperDef = helperDefOf(patches);
    const helpersExpected = patches.filter((p) => p[1].indexOf(helperDef) === 0)
        .reduce((n, p) => n + p[2], 0);
    const helpers = count(text, helperDef);
    const problems = [];
    if (helpers === helpersExpected) {
        patches.forEach((p) => {
            const n = count(text, p[1]);
            if (n !== p[2]) {
                problems.push('replacement for ' + short(p[0]) + ': ' + n +
                    ' occurrence(s), expected ' + p[2]);
            }
        });
        const stray = problems.length ? 0 : strayPredicates(removePatches(text, patches));
        if (stray) {
            problems.push(stray + ' occurrence(s) of ' + PREDICATE + ' outside these edits');
        }
        return problems.length ? problems : 'patched';
    }
    if (helpers === 0) {
        patches.forEach((p) => {
            const n = count(text, p[0]);
            if (n !== p[2]) {
                problems.push('anchor ' + short(p[0]) + ': ' + n +
                    ' occurrence(s), expected ' + p[2]);
            }
        });
        const stray = strayPredicates(text);
        if (stray) {
            problems.push(stray + ' occurrence(s) of ' + PREDICATE + ' without its helper');
        }
        return problems.length ? problems : 'unpatched';
    }
    return ['helper defined ' + helpers + ' time(s), expected 0 or ' + helpersExpected];
}

/* Applies pairs of [from, to] in a single concat pass when matches are
 * non-overlapping, falling back to sequential replaceAll otherwise. */
function replaceBatch(text, pairs) {
    const edits = [];
    for (let k = 0; k < pairs.length; k += 1) {
        const from = pairs[k][0];
        const to = pairs[k][1];
        for (let i = text.indexOf(from); i >= 0; i = text.indexOf(from, i + from.length)) {
            edits.push({ start: i, end: i + from.length, to });
        }
    }
    if (!edits.length) {
        return text;
    }
    edits.sort((a, b) => a.start - b.start);
    for (let i = 1; i < edits.length; i += 1) {
        if (edits[i].start < edits[i - 1].end) {
            pairs.forEach((p) => {
                text = replaceAll(text, p[0], p[1]);
            });
            return text;
        }
    }
    const isBuf = Buffer.isBuffer(text);
    const parts = [];
    let pos = 0;
    for (let i = 0; i < edits.length; i += 1) {
        const e = edits[i];
        if (e.start > pos) {
            parts.push(text.slice(pos, e.start));
        }
        parts.push(isBuf ? Buffer.from(e.to, 'latin1') : e.to);
        pos = e.end;
    }
    if (pos < text.length) {
        parts.push(text.slice(pos));
    }
    return isBuf ? Buffer.concat(parts) : parts.join('');
}

function applyPatches(text, patches) {
    return replaceBatch(text, patches.map((p) => [p[0], p[1]]));
}

/* Removes exactly this tool's edits, leaving any other change to the file
 * in place; the result must patch back to the input byte for byte. */
function removePatches(text, patches) {
    const pairs = [];
    for (let i = patches.length - 1; i >= 0; i -= 1) {
        pairs.push([patches[i][1], patches[i][0]]);
    }
    return replaceBatch(text, pairs);
}

/* Where one patch set's edits stand in text: base, the text with every
 * edit of the set taken out (the stock bundle), and per edit its anchor's
 * occurrences in base (found) and whether text carries the edit. problems:
 * an edit text carries only in part, an edit without its predicate copy,
 * the predicate outside these edits, or edits that do not come off
 * exactly. */
function survey(text, patches) {
    const base = removePatches(text, patches);
    const untouchedBuffer = Buffer.isBuffer(text) && base === text;
    const problems = [];
    const edits = patches.map((p) => {
        const info = EDIT_INFO.get(p) || { id: 'untagged:' + p[0].slice(0, 40), helper: null, untagged: true };
        const carried = untouchedBuffer ? 0 : count(text, p[1]);
        if (carried !== 0 && carried !== p[2]) {
            problems.push('replacement for ' + short(p[0]) + ': ' + carried +
                ' occurrence(s), expected ' + p[2]);
        }
        return { patch: p, id: info.id, helper: info.helper, untagged: !!info.untagged,
            found: count(base, p[0]), carried: carried === p[2] };
    });
    if (!problems.length) {
        edits.forEach((e) => {
            const h = edits.filter((x) => x.id === e.helper)[0];
            if (e.carried && h && !h.carried) {
                problems.push(e.id + ' without its predicate copy ' + h.id);
            }
        });
        const stray = strayPredicates(base);
        if (stray) {
            problems.push(stray + ' occurrence(s) of ' + PREDICATE + ' outside these edits');
        } else if (!same(applyPatches(base, edits.filter((e) => e.carried).map((e) => e.patch)), text)) {
            problems.push('the edits cannot be removed exactly');
        }
    }
    return { base, edits, problems };
}

function isHelper(e) {
    return e.id.indexOf('helper:') === 0;
}

/* Sets each edit's plan by the rules (README.md, "Required and optional
 * edits"): 'apply' when its anchor occurs as expected; with no occurrence
 * 'skipped-not-found', or 'refused-not-found' for a required edit; any
 * other count 'refused-ambiguous'. An edit goes with its predicate copy:
 * one whose copy's anchor is missing is missing too, and a copy no
 * applied edit calls is 'not-applicable'. A copy is required when a
 * required edit calls it. */
function plan(edits) {
    edits.forEach((e) => {
        e.plan = e.found === e.patch[2] ? 'apply' : e.found === 0 ? 'missing' : 'refused-ambiguous';
        e.required = e.untagged || REQUIRED_EDITS.indexOf(e.id) >= 0;
    });
    const update = edits.filter(e => UPDATE_EDITS.indexOf(e.patch) >= 0);
    if (update.some(e => e.plan !== 'apply') || edits.some(e => e.id === 'helper:AppManager' && e.plan !== 'apply')) {
        update.forEach(e => { if (e.plan === 'apply') e.plan = 'missing'; });
    }
    const untagged = edits.filter((e) => e.untagged);
    const helpers = edits.filter(isHelper);
    edits.filter((e) => !isHelper(e)).forEach((e) => {
        const h = helpers.filter((x) => x.id === e.helper)[0];
        if (e.plan === 'apply' && h && h.plan === 'missing') {
            e.plan = 'missing';
        }
        if (e.plan === 'missing') {
            e.plan = e.required ? 'refused-not-found' : 'skipped-not-found';
        }
    });
    helpers.forEach((h) => {
        const users = edits.filter((e) => e.helper === h.id).concat(untagged);
        h.required = users.some((e) => e.required);
        if (h.plan === 'missing') {
            h.plan = h.required ? 'refused-not-found' : 'skipped-not-found';
        } else if (h.plan === 'apply' && !users.some((e) => e.plan === 'apply')) {
            h.plan = 'not-applicable';
        }
    });
}

function refusal(e) {
    return 'anchor ' + short(e.patch[0]) + ': ' + e.found + ' occurrence(s), expected ' + e.patch[2] +
        ' (' + (e.required ? 'required ' : '') + e.id + ')';
}

/* One bundle's survey for sets = { current, earlier }, planned. A bundle
 * that carries all of an earlier release's edits and not all of this
 * one's (patchedBy) is surveyed without them. */
function examine(text, kind, sets) {
    const current = sets.current[kind];
    // 1.8.x fixes are optional, so a released writer can coexist with missing edits.
    const writer = current.indexOf(ATOMIC_WRITE_EDIT);
    if (writer >= 0 && text.indexOf(ATOMIC_WRITE_EDIT_1_8_2[1]) >= 0) {
        const released = current.slice();
        released[writer] = ATOMIC_WRITE_EDIT_1_8_2;
        const found = survey(text, released);
        if (text.indexOf(ATOMIC_WRITE_EDIT[1]) >= 0) {
            found.problems.push('multiple versions of atomic-registry-write');
        }
        found.edits[writer].patch = ATOMIC_WRITE_EDIT;
        found.edits[writer].carried = false;
        found.patchedBy = '1.8.2';
        plan(found.edits);
        return found;
    }
    let found = survey(text, current);
    let patchedBy = null;
    if (sets.earlier.length && (found.problems.length || found.edits.some((e) => !e.carried))) {
        for (let i = 0; !patchedBy && i < sets.earlier.length; i += 1) {
            const patches = sets.earlier[i][kind];
            if (text.indexOf(helperDefOf(patches)) < 0 || classify(text, patches) !== 'patched') {
                continue;
            }
            const base = removePatches(text, patches);
            if (classify(base, patches) === 'unpatched' && same(applyPatches(base, patches), text)) {
                const s = survey(base, current);
                if (!s.problems.length) {
                    found = s;
                    patchedBy = sets.earlier[i].version;
                }
            }
        }
    }
    plan(found.edits);
    found.patchedBy = patchedBy;
    return found;
}

/* A file bind-mounted over the bundle path sits on another device than
 * its directory; it is written in place, the mount stays. */
function isMountedFile(file) {
    return fs.statSync(file).dev !== fs.statSync(path.dirname(file)).dev;
}

/* True when file is a mountpoint (cross-device or same-device bind mount). */
function isMountpoint(file) {
    if (isMountedFile(file)) {
        return true;
    }
    try {
        const resolved = fs.realpathSync(file);
        return fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((line) => {
            const fields = line.split(' ');
            if (fields.length < 5) {
                return false;
            }
            return fields[4].replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8))) === resolved;
        });
    } catch (e) {
        return false;
    }
}

function fsyncDir(dir) {
    const fd = fs.openSync(dir, 'r');
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
}

/* Writes all of data at position 0 and syncs; a short write continues
 * until every byte is written or the write throws (e.g. ENOSPC). */
function writeAll(fd, data, touched) {
    let done = 0;
    while (done < data.length) {
        const n = fs.writeSync(fd, data, done, data.length - done, done);
        if (!n) throw new Error('write made no progress');
        if (!done && touched) touched();
        done += n;
    }
    fs.fsyncSync(fd);
}

function writeText(file, text, touched) {
    const data = Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8');
    if (isMountedFile(file)) {
        writeInPlace(file, data, touched);
        return;
    }
    const tmp = file + '.app-privacy.tmp';
    const st = fs.statSync(file);
    let renamed = false;
    try {
        const fd = fs.openSync(tmp, 'w', st.mode & 0o7777);
        try {
            fs.fchmodSync(fd, st.mode & 0o7777);
            if (process.getuid() === 0) {
                fs.fchownSync(fd, st.uid, st.gid);
            }
            writeAll(fd, data);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
        renamed = true;
        if (touched) touched();
        fsyncDir(path.dirname(file));
    } catch (e) {
        if (!renamed) {
            try {
                fs.unlinkSync(tmp);
            } catch (ignored) {
                // no temporary file to remove
            }
            if (e.code === 'EBUSY' && isMountpoint(file)) {
                writeInPlace(file, data, touched);
                return;
            }
        }
        throw e;
    }
}

/* Last-resort write for bind-mounted files whose mountpoint cannot be
 * replaced by renameSync. Writes from offset 0 before truncating so an
 * interrupted write never leaves a 0-byte file. */
function writeInPlace(file, data, touched) {
    const fd = fs.openSync(file, 'r+');
    try {
        const prevSize = fs.fstatSync(fd).size;
        writeAll(fd, data, touched);
        if (prevSize > data.length) {
            fs.ftruncateSync(fd, data.length);
            if (!data.length && touched) touched();
            fs.fsyncSync(fd);
        }
    } finally {
        fs.closeSync(fd);
    }
}

const USER_HZ = 100;

/* Whether argv runs MainApp: node with mainJs as its script (the first
 * argument that is not a node option or a module -r preloads), relative
 * to cwd. */
function runsMainapp(argv, cwd, mainJs) {
    let script;
    for (let i = 1; i < argv.length && script === undefined; i += 1) {
        if (argv[i] === '-r' || argv[i] === '--require') {
            i += 1;
        } else if (argv[i] && argv[i][0] !== '-') {
            script = argv[i];
        }
    }
    return script !== undefined && path.resolve(cwd, script) === mainJs;
}

/* Start times (ms since the epoch) of running MainApp processes. */
function mainappStarts(procRoot, mainJs) {
    const uptime = parseFloat(fs.readFileSync(path.join(procRoot, 'uptime'), 'utf8').split(' ')[0]);
    const now = Date.now();
    const starts = [];
    fs.readdirSync(procRoot).forEach((pid) => {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) {
            return;
        }
        try {
            const argv = fs.readFileSync(path.join(procRoot, pid, 'cmdline'), 'utf8').split('\0');
            if (!/(^|\/)node$/.test(argv[0]) || !runsMainapp(argv, fs.readlinkSync(path.join(procRoot, pid, 'cwd')), mainJs)) {
                return;
            }
            const stat = fs.readFileSync(path.join(procRoot, pid, 'stat'), 'utf8');
            const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
            starts.push(now - (uptime - ticks / USER_HZ) * 1000);
        } catch (e) {
            // exited while it was read, or not readable by this user
        }
    });
    return starts;
}

/* Whether a running MainApp started before a bundle was last written, so
 * it still runs the older code: bounce it. */
function restartNeeded(files, procRoot, mainJs) {
    let starts;
    try {
        starts = mainappStarts(procRoot, mainJs);
    } catch (e) {
        return false;
    }
    let newest = 0;
    const now = Date.now();
    files.forEach((f) => {
        try {
            const t = fs.statSync(f).mtimeMs;
            // later than the clock: written before this start of the head unit, whose clock is not set yet
            newest = t > now + 1000 ? newest : Math.max(newest, t);
        } catch (e) {
            // reported as a problem by the caller
        }
    });
    return starts.some((s) => s < newest);
}

/* Whether writing file needs / remounted read-write: a rename in a
 * directory of the read-only root filesystem. */
function needsRootRemount(file) {
    if (isMountedFile(file)) {
        return false;
    }
    try {
        fs.accessSync(path.dirname(file), fs.constants.W_OK);
        return false;
    } catch (e) {
        if (e.code !== 'EROFS') {
            throw e;
        }
    }
    if (fs.statSync(path.dirname(file)).dev !== fs.statSync('/').dev) {
        throw new Error(path.dirname(file) + ' is on a read-only filesystem other than /');
    }
    return true;
}

function remountRoot(mode) {
    if (mode === 'ro') {
        childProcess.execFileSync('sync');
    }
    childProcess.execFileSync('mount', ['-o', 'remount,' + mode, '/'], { stdio: 'pipe' });
}

function overallState(files) {
    if (files.some((f) => f.problems.length)) {
        return 'mismatch';
    }
    return files.every((f) => f.state === 'patched') ? 'patched' : 'unpatched';
}

function readFiles(paths) {
    const out = {};
    Object.keys(paths).forEach((kind) => {
        const file = paths[kind];
        try {
            const text = fs.readFileSync(file);
            out[kind] = { kind, path: file, text, sha256: sha256(text), error: null };
        } catch (e) {
            out[kind] = { kind, path: file, text: null, sha256: null, error: e.message };
        }
    });
    return out;
}

/* Every file's job for one MainApp release's edits. A check or apply
 * refuses a file with a refused edit; a revert only needs the edits to
 * come off exactly. */
function prepare(command, files, sets, known) {
    return Object.keys(files).map((kind) => {
        const f = files[kind];
        const job = { kind, path: f.path, sha256: f.sha256, stockSha256: null, reference: false,
            state: null, patchedBy: null, problems: [], target: null, edits: [], refused: 0, wrote: null,
            _base: null, _text: f.text, _patched: null };
        if (f.error !== null) {
            job.problems.push('cannot read: ' + f.error);
            return job;
        }
        job.reference = job.sha256 === known[kind];
        const found = examine(f.text, kind, sets);
        job.edits = found.edits;
        if (found.problems.length) {
            job.problems = found.problems;
            return job;
        }
        job._base = found.base;
        job.stockSha256 = found.base === f.text ? job.sha256 : sha256(found.base);
        job.patchedBy = found.patchedBy;
        const refused = found.edits.filter((e) => e.plan.indexOf('refused') === 0);
        job.refused = refused.length;
        const alreadyPatched = !found.patchedBy && found.edits.every((e) => e.carried === (e.plan === 'apply'));
        let patched = alreadyPatched ? f.text : null;
        if (found.patchedBy && !refused.length) {
            patched = applyPatches(found.base, found.edits.filter((e) => e.plan === 'apply').map((e) => e.patch));
        }
        job.state = !refused.length && (alreadyPatched || (patched !== null && same(f.text, patched))) ? 'patched' : 'unpatched';
        if (command !== 'revert' && refused.length) {
            job.problems = refused.map(refusal);
            job.state = null;
        } else if (command === 'apply' && job.state === 'unpatched') {
            job._patched = patched;
        } else if (command === 'revert' && !same(f.text, found.base)) {
            job.target = found.base;
        }
        return job;
    });
}

/* An edit the chosen release's anchor does not find, whose counterpart
 * in another release's edits occurs more often than expected (or less but
 * at least once), is ambiguous: it refuses everything as its own anchor
 * would. */
function refuseAmbiguousElsewhere(jobs, others) {
    jobs.forEach((job, k) => skippedEdits([job]).forEach((e) => {
        const elsewhere = others.map((o) => ({ version: o.version, e: o.jobs[k].edits.filter((x) =>
            x.id === e.id && x.plan === 'refused-ambiguous')[0] })).filter((o) => o.e)[0];
        if (elsewhere) {
            e.plan = 'refused-ambiguous';
            e.found = elsewhere.e.found;
            e.patch = elsewhere.e.patch;
            job.refused += 1;
            job.problems.push(refusal(e) + ' as MainApp ' + elsewhere.version + ' has it');
            job.state = null;
            job.target = null;
        }
    }));
}

function skippedEdits(jobs) {
    return [].concat.apply([], jobs.map((j) => j.edits))
        .filter((e) => !isHelper(e) && e.plan === 'skipped-not-found');
}

function fitKey(jobs) {
    return [jobs.reduce((n, j) => n + j.problems.length, 0), jobs.reduce((n, j) => n + j.refused, 0),
        skippedEdits(jobs).length];
}

function digestsOf(jobs) {
    const out = {};
    jobs.forEach((j) => {
        const data = j.wrote ? j.target : j._text;
        if (data !== null && j.sha256) {
            out[j.path] = { data, sha256: j.sha256 };
        }
    });
    return out;
}

/* Prepares every file before writing any: a problem in one file leaves
 * both untouched. The files take the edits of the MainApp release whose
 * edits fit both with the fewest skipped, the first (newest) on a tie
 * (when releases share edits, the one whose fingerprint the bundles
 * carry), so a MainApp release this tool does not know takes the newest
 * edits that fit it; when none fit, the problems reported are those of
 * the release with the fewest, the first of them on a tie. */
function runCommand(command, paths, log, mainapps) {
    const files = readFiles(paths);
    const kinds = Object.keys(files);
    const triedByIndex = {};
    let chosen = null;
    let jobs = null;
    let best = null;
    let matched = false;
    const others = [];
    const knownIndex = mainapps.findIndex((m) =>
        kinds.every((k) => files[k].sha256 && files[k].sha256 === m.known[k]));
    if (knownIndex >= 0) {
        const tried = prepare(command, files, mainapps[knownIndex].sets, mainapps[knownIndex].known);
        triedByIndex[knownIndex] = tried;
        const key = fitKey(tried);
        if (!key[0] && !key[1] && !key[2]) {
            chosen = mainapps[knownIndex];
            jobs = tried;
            matched = true;
        }
    }
    for (let i = 0; !matched && i < mainapps.length; i += 1) {
        const tried = triedByIndex[i] || prepare(command, files, mainapps[i].sets, mainapps[i].known);
        const key = fitKey(tried);
        others.push({ version: mainapps[i].version, jobs: tried });
        if (!best || (key[0] - best[0] || key[1] - best[1] || key[2] - best[2]) < 0) {
            chosen = mainapps[i];
            jobs = tried;
            best = key;
        }
        if (!key[0] && !key[1] && !key[2]) {
            // A later release with the same edits (6.5.5 takes 8.1.1's)
            // names the bundles when they carry its stock fingerprint,
            // patched or not.
            const twin = mainapps.slice(i + 1).filter((m) => m.sets.current === chosen.sets.current &&
                tried.every((j) => j.stockSha256 === m.known[j.kind]))[0];
            if (twin) {
                chosen = twin;
                jobs.forEach((j) => {
                    j.reference = j.sha256 === twin.known[j.kind];
                });
            }
            break;
        }
    }
    if (command !== 'revert') {
        refuseAmbiguousElsewhere(jobs, others.filter((o) => o.jobs !== jobs));
    }
    if (command === 'apply' && overallState(jobs) === 'unpatched') {
        jobs.forEach((job) => {
            if (job.state !== 'unpatched') {
                return;
            }
            const patched = job._patched || applyPatches(job._base,
                job.edits.filter((e) => e.plan === 'apply').map((e) => e.patch));
            const s = survey(patched, chosen.sets.current[job.kind]);
            if (s.problems.length || s.edits.some((e, idx) => e.carried !== (job.edits[idx].plan === 'apply'))) {
                job.problems.push('patched output does not verify');
                job.state = null;
            } else {
                job.target = patched;
            }
        });
    }
    const known = chosen.known;

    jobs.forEach((job) => {
        log(job.path + ' (' + job.kind + '): ' +
            (job.sha256 ? 'sha256 ' + job.sha256 +
                (job.reference ? '' : ' (not the reference fingerprint)') : 'unreadable'));
        job.problems.forEach((p) => log('  PROBLEM: ' + p));
        if (!job.problems.length) {
            skippedEdits([job]).forEach((e) => log('  skipped, anchor not found: ' + e.id + ' (' + EDIT_TITLES[e.id] + ')'));
        }
        if (job.state) {
            log('  state: ' + job.state + (job.patchedBy ? ' (patched by ' + job.patchedBy + ')' : ''));
        }
    });

    const result = { version: VERSION, command, state: overallState(jobs), changed: false,
        mainapp: jobs.some((j) => j.problems.length) ? null : chosen.version, mainappVersion: mainappVersion(paths.main),
        fingerprint: sha256(jobs.map((j) => j.kind + ':' + (j.stockSha256 || j.sha256)).join('\n')).slice(0, 16),
        files: jobs.map((j) => ({ kind: j.kind, path: j.path, sha256: j.sha256, stockSha256: j.stockSha256,
            reference: j.reference, state: j.state, patchedBy: j.patchedBy, problems: j.problems })) };
    if (command === 'check') {
        return { result: refresh(result, jobs, known), code: { patched: 0, unpatched: 1, mismatch: 2 }[result.state],
            digests: digestsOf(jobs) };
    }
    if (result.state === 'mismatch') {
        log('refused; nothing written');
        return { result: refresh(result, jobs, known), code: 2, digests: digestsOf(jobs) };
    }
    const writes = jobs.filter((j) => j.target !== null);
    if (!writes.length) {
        log('already ' + (command === 'apply' ? 'patched' : 'unpatched') + '; nothing written');
        return { result: refresh(result, jobs, known), code: 0, digests: digestsOf(jobs) };
    }
    let remounted = false;
    try {
        if (writes.some((j) => needsRootRemount(j.path))) {
            remountRoot('rw');
            remounted = true;
        }
        writes.forEach((j) => {
            writeText(j.path, j.target, () => { j.touched = true; });
        });
        writes.forEach((j) => {
            j.sha256 = sha256(j.target);
            j.state = command === 'apply' ? 'patched' : 'unpatched';
            j.patchedBy = null;
            j.wrote = command;
            result.changed = true;
            log('  ' + (command === 'apply' ? 'patched ' : 'reverted ') + j.path +
                '; sha256 ' + j.sha256);
        });
    } catch (e) {
        log('ERROR: ' + e.message);
        result.error = e.message;
        // Both bundles or neither: MainApp and its installer run edits that belong together.
        let rollbackError = false;
        writes.filter((j) => j.touched).forEach((j) => {
            try {
                writeText(j.path, j._text);
                log('  put back ' + j.path);
            } catch (err) {
                rollbackError = true;
                log('ERROR: restoring ' + j.path + ': ' + err.message);
            }
        });
        if (rollbackError) {
            // A failed sync can leave either complete version on disk, a short write neither.
            const actual = runCommand('check', paths, log, mainapps);
            const changed = actual.result.files.some((f, i) => f.sha256 !== jobs[i].sha256);
            Object.assign(result, actual.result, { command, changed });
            return { result, code: 1, digests: actual.digests };
        }
        return { result: refresh(result, jobs, known), code: 1, digests: digestsOf(jobs) };
    } finally {
        if (remounted) {
            try {
                remountRoot('ro');
            } catch (e) {
                log('ERROR: / did not return to read-only: ' + e.message);
                result.error = (result.error ? result.error + '; ' : '') +
                    '/ did not return to read-only';
            }
        }
    }
    if (result.error) {
        return { result: refresh(result, jobs, known), code: 1, digests: digestsOf(jobs) };
    }
    return { result: refresh(result, jobs, known), code: 0, digests: digestsOf(jobs) };
}

/* MainApp-21 is never bounced for this patch, whoever calls the tool: on
 * iDrive 8 changed and restartNeeded stay false, and nextStart says the
 * running MainApp-21 has not loaded the files as they are now (it does at
 * its next start). r.written: this call wrote the files. */
function run(command, paths, log, procRoot, sets, unit) {
    const u = UNITS[unit || 'ID7'];
    const r = runCommand(command, paths, log, sets ? [{ version: null, sets, known: u.mainapps[0].known }] : u.mainapps);
    const stale = restartNeeded(r.result.files.map((f) => f.path), procRoot || '/proc', u.paths.main);
    r.written = r.result.changed;
    r.result.unit = unit || 'ID7';
    if (r.result.unit === 'ID8') {
        r.result.changed = false;
        r.result.restartNeeded = false;
        r.result.nextStart = stale;
        if (stale) {
            log('MainApp-21 loads the bundles as they are now at its next start');
        }
        return r;
    }
    r.result.restartNeeded = stale;
    if (stale) {
        log('MainApp started before the bundles were last written; bounce its node child');
    }
    return r;
}

/* Whether this release waits for the head unit's next start, on iDrive 7:
 * the deploy tool (DEPLOY_DIR) made it current and has it pending in this
 * boot, and both bundles are the ones it recorded in place, which carry the
 * release MainApp runs with. That is no fault of the bundles, though they
 * lack this release's edits, or have a later one's it does not know. */
const DEPLOY_DIR = '/var/opt/mgu-deploy';
const BOOT_ID = '/proc/sys/kernel/random/boot_id';

function waitsForStart(files, deployDir, bootId) {
    try {
        const json = (name) => JSON.parse(fs.readFileSync(path.join(deployDir, name), 'utf8'));
        const applied = json('pair/pair.json').applied;
        const sums = {};
        files.forEach((f) => {
            sums[f.kind] = f.sha256;
        });
        return sums.main === applied.main && sums.appmanagement === applied.app &&
            json('state.json').pending_reboot.some((p) => p.id === 'app-privacy' && p.boot === bootId);
    } catch (e) {
        return false;
    }
}

/* The result as the files now are: each edit as { id, title, file,
 * required, result, found, expected, anchor }, result one of 'applied' (the bundle
 * carries it), 'not-applied' (it fits, the bundle does not carry it),
 * 'skipped-not-found', 'refused-not-found', 'refused-ambiguous' or
 * 'not-applicable'; skipped, the optional edits left out. */
function refresh(result, jobs, known) {
    jobs.forEach((j, i) => {
        result.files[i].sha256 = j.sha256;
        result.files[i].reference = j.sha256 === known[j.kind];
        result.files[i].state = j.state;
        result.files[i].patchedBy = j.patchedBy;
    });
    result.state = overallState(jobs);
    result.edits = [].concat.apply([], jobs.map((j) => j.edits.map((e) => {
        const carried = j.wrote === 'apply' ? e.plan === 'apply' : j.wrote === 'revert' ? false : e.carried;
        return { id: e.id, title: EDIT_TITLES[e.id] || (isHelper(e) ? 'predicate copy in ' + e.id.slice('helper:'.length) : e.id),
            file: j.kind, required: e.required,
            result: carried ? 'applied' : e.plan === 'apply' ? 'not-applied' : e.plan,
            found: e.found, expected: e.patch[2], anchor: e.patch[0].slice(0, 60) };
    })));
    result.skipped = skippedEdits(jobs).map((e) => e.id);
    return result;
}

/* The installed MainApp's own version (its package.json beside src/),
 * null when there is none. */
function mainappVersion(mainJs) {
    try {
        const v = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(mainJs)), 'package.json'), 'utf8')).version;
        return typeof v === 'string' ? v.slice(0, 64) : null;
    } catch (e) {
        return null;
    }
}

/* The record: what the latest apply, check, boot or revert made of each
 * edit, per MainApp fingerprint (the stock bundles' sha256), for the
 * RECORD_FINGERPRINTS fingerprints seen last, and a history of the last
 * RECORD_HISTORY results that differ from the one before. It names
 * versions, paths, sha256s and anchors of MainApp's own code, nothing of
 * the car or its owner. */
const RECORD_FILE = '/var/opt/app-privacy/edit-record.json';
const RECORD_FINGERPRINTS = 8;
const RECORD_HISTORY = 20;

function readRecord(file) {
    try {
        const r = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (r && Array.isArray(r.latest) && Array.isArray(r.history)) {
            return r;
        }
    } catch (e) {
        // none yet, or unreadable: start again
    }
    return { latest: [], history: [] };
}

function writeAtomicFile(file, content, mode) {
    const tmp = file + '.' + process.pid + '.tmp';
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    try {
        const fd = fs.openSync(tmp, 'w', mode);
        try {
            writeAll(fd, data);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    } catch (e) {
        try {
            fs.unlinkSync(tmp);
        } catch (ignored) {
            // nothing written
        }
        throw e;
    }
}

function writeRecord(file, result, time) {
    const record = readRecord(file);
    const entry = { time, command: result.command, appPrivacy: VERSION, unit: result.unit,
        mainappVersion: result.mainappVersion, patchSet: result.mainapp, fingerprint: result.fingerprint,
        state: result.state, files: result.files.map((f) => ({ kind: f.kind, path: f.path, sha256: f.sha256,
            stockSha256: f.stockSha256 })), edits: result.edits };
    record.latest = record.latest.filter((e) => e && e.fingerprint !== entry.fingerprint)
        .concat([entry]).slice(-RECORD_FINGERPRINTS);
    const brief = { appPrivacy: VERSION, unit: result.unit, mainappVersion: result.mainappVersion,
        fingerprint: result.fingerprint, state: result.state, skipped: result.skipped,
        refused: result.edits.filter((e) => e.result.indexOf('refused') === 0).map((e) => e.id) };
    const last = record.history[record.history.length - 1];
    if (!last || JSON.stringify(Object.assign({}, last, { time: 0, command: 0 })) !==
            JSON.stringify(Object.assign({ time: 0, command: 0 }, brief))) {
        record.history = record.history.concat([Object.assign({ time, command: result.command }, brief)])
            .slice(-RECORD_HISTORY);
    }
    writeAtomicFile(file, JSON.stringify(record) + '\n', 0o644);
    return record;
}

/* The boot stamp, BOOT_STAMP beside the record: while the installed script
 * (current/patch_mainapp.js beside the record), the bundles and the record
 * have the md5 it lists, the boot unit's shell prints its first line and
 * starts no Node. Its text for the record's entry: that line, as boot
 * prints it for the entry, then md5sum's lines for the installed script,
 * each bundle in the order of paths, and the record. Null, and no stamp,
 * unless the installed script is this one and the entry is this release's,
 * found the bundles patched and gives each bundle the sha256 its bytes
 * have now. md5 is only a change check here, the cheapest the head unit's
 * shell has. */
const BOOT_STAMP = 'boot-stamp';

function asRecordedLine(entry) {
    const skipped = entry.edits.filter((e) => e.result === 'skipped-not-found' && e.id.indexOf('helper:') !== 0);
    return 'app-privacy: patched, as recorded' + (skipped.length ? '; skipped: ' + skipped.map((e) => e.id).join(', ') : '');
}

function bootStampText(recordFile, paths, entry, digests) {
    if (!entry || entry.appPrivacy !== VERSION || entry.state !== 'patched' || !Array.isArray(entry.edits) ||
            !Array.isArray(entry.files)) {
        return null;
    }
    const script = path.join(path.dirname(recordFile), 'current', 'patch_mainapp.js');
    if (fs.realpathSync(script) !== fs.realpathSync(__filename)) {
        return null;
    }
    const lines = [asRecordedLine(entry), md5(fs.readFileSync(script)) + '  ' + script];
    const kinds = Object.keys(paths);
    for (let i = 0; i < kinds.length; i += 1) {
        const file = paths[kinds[i]];
        const f = entry.files.filter((x) => x && x.kind === kinds[i])[0];
        const cached = digests && digests[file];
        const data = cached ? cached.data : fs.readFileSync(file);
        const sum = cached ? cached.sha256 : sha256(data);
        if (!f || f.path !== file || f.sha256 !== sum) {
            return null;
        }
        lines.push(md5(data) + '  ' + file);
    }
    lines.push(md5(fs.readFileSync(recordFile)) + '  ' + recordFile);
    return lines.join('\n') + '\n';
}

/* Writes the boot stamp for entry, or removes it when there is none; one
 * that is up to date is left as it is. */
function syncBootStamp(recordFile, paths, entry, digests) {
    const file = path.join(path.dirname(recordFile), BOOT_STAMP);
    let text = null;
    try {
        text = bootStampText(recordFile, paths, entry, digests);
    } catch (e) {
        text = null;
    }
    try {
        if (text === null) {
            fs.unlinkSync(file);
            return;
        }
        let now = null;
        try {
            now = fs.readFileSync(file, 'utf8');
        } catch (e) {
            // none yet
        }
        if (now === text) {
            return;
        }
        writeAtomicFile(file, text, 0o644);
    } catch (e) {
        // no stamp: the next start runs boot
        try {
            fs.unlinkSync(file);
        } catch (ignored) {
            // none there
        }
    }
}

/* The record's latest entry when this release found the bundles at paths
 * patched and each bundle still has the sha256 it recorded: the same bytes
 * give the same result, so a boot has nothing to do. Anything else (a
 * head-unit software update, a MainApp update or reset, a restored stock
 * bundle, another app-privacy release, no record) gets the full apply. */
function asRecorded(record, paths, unit, digests) {
    const e = record.latest[record.latest.length - 1];
    const kinds = Object.keys(paths);
    if (!e || e.appPrivacy !== VERSION || e.unit !== unit || e.state !== 'patched' || !Array.isArray(e.edits) ||
            !Array.isArray(e.files) || e.files.length !== kinds.length) {
        return null;
    }
    return kinds.every((kind) => {
        const file = paths[kind];
        const f = e.files.filter((x) => x && x.kind === kind)[0];
        if (!f || f.path !== file) {
            return false;
        }
        try {
            const data = fs.readFileSync(file);
            const sum = sha256(data);
            if (digests) {
                digests[file] = { data, sha256: sum };
            }
            return f.sha256 === sum;
        } catch (err) {
            return false;
        }
    }) ? e : null;
}

/* Build side: every app this repository packs carries the marker in its
 * package.json. Adds it to the staged tree's package.json when missing. */
function stampPackage(pkgDir) {
    const file = path.join(pkgDir, 'package.json');
    const raw = fs.readFileSync(file, 'utf8');
    const pkg = JSON.parse(raw);
    if (pkg[MARKER_KEY] === true) {
        return false;
    }
    pkg[MARKER_KEY] = true;
    fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    return true;
}

const ANALYTICS_MARKERS = ['analytics', 'countly'];

function walkFiles(dir, out) {
    fs.readdirSync(dir).sort().forEach((name) => {
        const p = path.join(dir, name);
        if (fs.statSync(p).isDirectory()) {
            walkFiles(p, out);
        } else {
            out.push(p);
        }
    });
    return out;
}

/* Staged app trees carry the marker, no SDK analytics and no analytics key. */
function checkApps(appsDirs, log) {
    let ok = true;
    let checked = 0;
    const scanScript = (script) => {
        const text = fs.readFileSync(script, 'utf8').toLowerCase();
        ANALYTICS_MARKERS.forEach((marker) => {
            if (text.indexOf(marker) >= 0) {
                ok = false;
                log(script + ': contains ' + JSON.stringify(marker));
            }
        });
    };
    appsDirs.forEach((appsDir) => {
        fs.readdirSync(appsDir).sort().forEach((app) => {
            const appDir = path.join(appsDir, app);
            if (!fs.statSync(appDir).isDirectory()) {
                return;
            }
            const manifestPath = path.join(appDir, 'mgu-app.json');
            let manifest = null;
            if (fs.existsSync(manifestPath)) {
                try {
                    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
                } catch (_) {
                    manifest = null;
                }
            }
            const manifestTree = manifest && typeof manifest.tree === 'string' ? manifest.tree : null;
            fs.readdirSync(appDir).sort().forEach((name) => {
                const staged = path.join(appDir, name);
                const isManifestTree = manifestTree !== null && name === manifestTree;
                if ((!isManifestTree && name.indexOf('@') < 0) || !fs.statSync(staged).isDirectory()) {
                    return;
                }
                checked += 1;
                walkFiles(staged, []).filter((f) => f.endsWith('.js')).forEach(scanScript);
                if (isManifestTree && Array.isArray(manifest.modules)) {
                    manifest.modules.forEach((rel) => {
                        const script = path.join(appDir, rel);
                        if (fs.existsSync(script) && script.endsWith('.js')) {
                            scanScript(script);
                        }
                    });
                }
                const packageJson = path.join(staged, 'package.json');
                if (!fs.existsSync(packageJson)) {
                    ok = false;
                    log(staged + ': missing package.json');
                    return;
                }
                const pkg = JSON.parse(fs.readFileSync(packageJson, 'utf8'));
                if ('oapAnalytics' in pkg) {
                    ok = false;
                    log(packageJson + ': declares oapAnalytics');
                }
                if (pkg[MARKER_KEY] !== true) {
                    ok = false;
                    log(packageJson + ': lacks "' + MARKER_KEY + '": true');
                }
            });
        });
    });
    log('checked ' + checked + ' staged app(s)');
    if (checked === 0) {
        log('no staged apps found under: ' + appsDirs.join(', '));
        return 1;
    }
    return ok ? 0 : 1;
}

function usage() {
    return 'usage: patch_mainapp.js --version | check|apply|revert [--json] [--unit ID7|ID8] ' +
        '[--main PATH] [--appmanagement PATH] [--record PATH] | boot | check-apps APPS_DIR...';
}

function main(argv) {
    const out = (line) => process.stdout.write(line + '\n');
    if (argv[0] === '--version') {
        out('app-privacy ' + VERSION);
        return 0;
    }
    const command = argv[0];
    if (command === 'check-apps') {
        if (argv.length < 2) {
            out(usage());
            return 2;
        }
        return checkApps(argv.slice(1), out);
    }
    if (['check', 'apply', 'revert', 'boot'].indexOf(command) < 0) {
        out(usage());
        return 2;
    }
    const given = {};
    let json = false;
    let unit = null;
    let recordFile = null;
    for (let i = 1; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--json') {
            json = true;
        } else if (arg === '--record' && i + 1 < argv.length) {
            recordFile = argv[i + 1];
            i += 1;
        } else if ((arg === '--main' || arg === '--appmanagement') && i + 1 < argv.length) {
            given[arg.slice(2)] = argv[i + 1];
            i += 1;
        } else if (arg === '--unit' && UNITS[argv[i + 1]]) {
            unit = argv[i + 1];
            i += 1;
        } else {
            out(usage());
            return 2;
        }
    }
    unit = unit || detectUnit();
    const paths = Object.assign({}, resolveBundlePaths(UNITS[unit].paths), given);
    // The unit's own bundles are recorded; others (a copy, a backup) only
    // with --record.
    recordFile = recordFile || (Object.keys(given).length ? null : RECORD_FILE);
    const record = (r, log) => {
        if (!recordFile) {
            return null;
        }
        let written = null;
        try {
            written = writeRecord(recordFile, Object.assign({}, r.result, { command }), new Date().toISOString());
        } catch (e) {
            log('record not written: ' + e.message);
        }
        syncBootStamp(recordFile, paths, written && written.latest[written.latest.length - 1], r.digests);
        return written;
    };
    if (command === 'boot') {
        const log = (line) => out('app-privacy: ' + line);
        let r;
        try {
            const digests = {};
            const recorded = recordFile && asRecorded(readRecord(recordFile), paths, unit, digests);
            if (recorded) {
                out(asRecordedLine(recorded));
                syncBootStamp(recordFile, paths, recorded, digests);
                return 0;
            }
            r = run('apply', paths, log, null, null, unit);
            record(r, log);
            out('app-privacy: ' + r.result.state + (r.written ? ' (applied)' : '') +
                (r.result.skipped.length ? '; skipped: ' + r.result.skipped.join(', ') : ''));
        } catch (e) {
            out('app-privacy: ERROR: ' + e.message);
        }
        return 0;
    }
    const log = json ? () => {} : out;
    const r = run(command, paths, log, null, null, unit);
    const waits = command === 'check' && recordFile === RECORD_FILE && unit === 'ID7' && r.result.state !== 'patched' &&
        waitsForStart(r.result.files, DEPLOY_DIR, fs.readFileSync(BOOT_ID, 'utf8').trim());
    if (waits) {
        r.result.state = 'patched';
        r.result.nextStart = true;
        r.result.restartNeeded = false;
        r.code = 0;
        log('patched by the release MainApp runs with; this one takes effect at the next start of the head unit');
    }
    // the record says what was made of the bundles: nothing by this release yet
    const written = waits ? null : record(r, log);
    if (command === 'check' && recordFile) {
        r.result.record = written || readRecord(recordFile);
    }
    if (json) {
        out(JSON.stringify(r.result));
    }
    return r.code;
}

module.exports = {
    VERSION, MARKER_KEY, OVERRIDE_FILE, PREINSTALLED_DIR, HELPER_JS, PATCH_SETS, EARLIER_PATCH_SETS, KNOWN_SHA256,
    PATCH_SETS_8_1_1, KNOWN_SHA256_8_1_1, KNOWN_SHA256_6_5_5, PATCH_SETS_6_4_8, KNOWN_SHA256_6_4_8, PATCH_SETS_8_2_10, KNOWN_SHA256_8_2_10,
    PATCH_SETS_8_2_0, KNOWN_SHA256_8_2_0,
    PREINSTALLED_DIR_21, HELPER_JS_21, PATCH_SETS_21, KNOWN_SHA256_21,
    PATCH_SETS_21_9_2_15, KNOWN_SHA256_21_9_2_15,
    UNITS, unitOf, bundlePathFor, resolveBundlePaths,
    updateHomes, UPDATE_EDITS, ATOMIC_WRITE_JS, ATOMIC_WRITE_EDIT_1_8_2, ATOMIC_WRITE_SUFFIX, MAINAPP_DATA_DIR, PKG_FOLDER_RETRY_JS, FIX_EDITS, FIX_EDITS_21,
    EDIT_INFO, REQUIRED_EDITS, EDIT_TITLES, RECORD_FILE, RECORD_FINGERPRINTS, RECORD_HISTORY, BOOT_STAMP,
    classify, applyPatches, removePatches, writeText, writeInPlace, run, waitsForStart, stampPackage, checkApps, main
};

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
