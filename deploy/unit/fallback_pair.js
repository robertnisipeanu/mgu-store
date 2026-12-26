#!/usr/bin/env node
'use strict';
/**
 * The pair of files iDrive 7's app manager (MainApp) runs from: the
 * fallback copy of main.js (fallback_build.js, with app-privacy's patch),
 * bound over main.js, and AppManagement.js, which app-privacy patches where
 * it is. The two belong together, so they change together, at a start of
 * the head unit, before MainApp runs:
 *
 *   node fallback_pair.js boot <dir> <run> <main.js> <AppManagement.js> <copy> <app-privacy's script or ''> <boot unit file>
 *   node fallback_pair.js settle <the same>
 *   node fallback_pair.js build <options as JSON>
 *
 * boot (mgu-app-fallback.service, when anything the pair is made from
 * changed since the last start) builds and checks both files as temporary
 * copies in <run> and only then puts both in place. A build that is refused,
 * or a step that fails, leaves the pair before it in place. Exit 0: the
 * copy is to be bound over main.js; exit 4: main.js stays as it is.
 *
 * The first start on a new pair is a trial. oapcontroller wipes every app
 * at the third death of MainApp before its first heartbeat, so the pair
 * before comes back after the first: the MainApp oapcontroller starts next
 * finds, as it loads the copy (fallback_build.js trialSource), that another
 * one started on the pair less than WATCH_S before, asks for the pair before
 * (<run>/trial/again), waits for it and runs it. settle, started by boot in
 * the background, puts it in place (back), or, once the first MainApp has
 * been up WATCH_S, ends the trial (commit). A pair that failed is kept out
 * until either tool has another version (failed).
 *
 * <dir>/pair/ holds pair.json and, during a trial, the pair before:
 *   base     md5 of the main.js under the copy that the pair was built from:
 *            another one means other firmware, and a pair before that fits no more
 *   applied  { main, app }: sha256 of the pair MainApp runs from
 *   written  { boot, up }: when the files were written, or, at a start, found
 *            as they are to be: the boot id and the uptime, which no change of
 *            the clock moves. A MainApp started later runs them
 *   failed   [{ base, build, privacy, versions, why, at }]: each deploy tool
 *            and app-privacy (their keyOf) whose pair did not work on this
 *            firmware, and why, the last FAILED_MAX. While the installed two
 *            are one of them the pair in place is kept, whatever else was
 *            tried, worked or was installed since. Another version of either
 *            is tried, and so are they themselves when there is no copy to
 *            keep; the entry goes once they work
 *   trial    { base, key, prev, next, starts, failed, stamp }: a new pair not
 *            proven yet; key its keyOf, prev and next as applied, prev.main
 *            null when there was no copy that fits this main.js
 *   error    { why, at }: a start that kept the pair before because of a
 *            failure that says nothing about the new one; the next start tries again
 * and beside it main.js and AppManagement.js (prev), patcher.js and
 * next-patcher.js (the app-privacy script that made the pair applied, and
 * the trial's), and the file held, while which app-privacy.service does not
 * run (its version would write its own edits over the pair kept). The same
 * file as <run>/pair-held, in RAM, holds it for a start that finds no room.
 *
 * pair.json is written before the files change and again once they have, so
 * a power cut at any moment leaves a start that finishes or undoes the
 * change before MainApp runs. The deploy tool uses the same functions
 * (mgu-deploy.js, "the pair"). Runs under the head unit's Node 8 as root.
 */
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var cp = require('child_process');

/* A MainApp that dies within this time of its start died early: it covers
 * the 75 s oapcontroller gives it for its first heartbeat, after a slow
 * start-up on a head unit that has just started. The same as
 * fallback_build.js's TRIAL_WATCH_S. */
var WATCH_S = 180;
/* Starts a trial may take without an end (each cut short before it) before the pair before comes back. */
var MAX_STARTS = 4;
var STEP_MS = 60000;
var FAILED_MAX = 10;

function env(name, dflt) { return process.env[name] ? process.env[name] : dflt; }
var NODE = env('MGU_DEPLOY_NODE', process.execPath);
var MOUNT = env('MGU_DEPLOY_MOUNT', 'mount');
var UMOUNT = env('MGU_DEPLOY_UMOUNT', 'umount');
var SYNC = env('MGU_DEPLOY_SYNC', 'sync');
var PROC_MOUNTS = env('MGU_DEPLOY_PROC_MOUNTS', '/proc/mounts');
var UPTIME = path.join(env('MGU_DEPLOY_PROC', '/proc'), 'uptime');
var BOOT_ID = env('MGU_DEPLOY_BOOT_ID', '/proc/sys/kernel/random/boot_id');
var MGR_UID = Number(env('MGU_DEPLOY_MAINAPP_UID', '12201'));
var OAP = env('MGU_DEPLOY_OAP', '/var/opt/public/oap');
var FAKE = process.env.MGU_DEPLOY_FAKE_ROOT === '1' && process.env.MGU_DEPLOY_FAKE_CHOWN !== '1';

function say(m) { process.stdout.write(m + '\n'); }
function hash(alg, file) { return crypto.createHash(alg).update(fs.readFileSync(file)).digest('hex'); }
function shaOf(file) { try { return hash('sha256', file); } catch (e) { return null; } }
function md5Of(file) { try { return hash('md5', file); } catch (e) { return null; } }
function rm(file) { try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
function rmTree(dir) {
    var names;
    try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    names.forEach(function (n) {
        var p = path.join(dir, n);
        if (fs.lstatSync(p).isDirectory()) rmTree(p); else fs.unlinkSync(p);
    });
    fs.rmdirSync(dir);
}
function mkdirs(dir) {
    if (fs.existsSync(dir)) return;
    mkdirs(path.dirname(dir));
    fs.mkdirSync(dir, 0o755);
}
function fsyncDir(dir) {
    var fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
/* file holds data, whole and on disk, or stays as it was. like: the stat its mode and owner come from. */
function put(file, data, like) {
    var tmp = file + '.mgu-pair.tmp', fd;
    try {
        fd = fs.openSync(tmp, 'w', 0o644);
        try {
            fs.writeFileSync(fd, data);
            fs.fchmodSync(fd, like ? like.mode & 0o7777 : 0o644);
            if (like && !FAKE) fs.fchownSync(fd, like.uid, like.gid);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, file);
    } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* not made */ } throw e; }
    fsyncDir(path.dirname(file));
}
function run(cmd, args) {
    var r = cp.spawnSync(cmd, args, { encoding: 'utf8', timeout: STEP_MS, killSignal: 'SIGKILL', maxBuffer: 16 << 20 });
    return { status: r.status, signal: r.signal, error: r.error || null, out: r.stdout || '', err: (r.stderr || '').trim() };
}
function runOk(cmd, args) {
    var r = run(cmd, args);
    if (r.status !== 0) throw new Error(cmd + ' ' + args.join(' ') + ': ' + (r.error ? r.error.message : r.err || 'exited ' + r.status));
}

/* ---- the record ------------------------------------------------------------ */

/* The files of the pair under dir (/var/opt/mgu-deploy) and runDir (/run/mgu-deploy). */
function layout(dir, runDir) {
    var p = path.join(dir, 'pair');
    return { dir: p, record: path.join(p, 'pair.json'), main: path.join(p, 'main.js'), app: path.join(p, 'AppManagement.js'),
        patcher: path.join(p, 'patcher.js'), nextPatcher: path.join(p, 'next-patcher.js'), heldMark: path.join(p, 'held'), heldNow: path.join(runDir, 'pair-held'),
        run: runDir, trial: path.join(runDir, 'trial'), back: path.join(runDir, 'trial-back') };
}
function readRecord(L) {
    try {
        var r = JSON.parse(fs.readFileSync(L.record, 'utf8'));
        if (r && typeof r === 'object' && !Array.isArray(r)) return r;
    } catch (e) { /* none yet, or unreadable: nothing is known */ }
    return {};
}
function writeRecord(L, rec) {
    mkdirs(L.dir);
    put(L.record, JSON.stringify(rec, null, 1) + '\n');
}
function mark(L, on) {
    if (!on) { rm(L.heldNow); rm(L.heldMark); return; }
    fs.writeFileSync(L.heldNow, '');
    if (fs.existsSync(L.heldMark)) return;
    mkdirs(L.dir);
    put(L.heldMark, '');
}
/* The pair before, saved for a trial, is not needed any more. */
function dropPrevious(L) { [L.main, L.app, L.nextPatcher].forEach(rm); }
/* fn(), true; false, said, when it fails: a step the start can do without. */
function attempt(fn) { try { fn(); return true; } catch (e) { say(e.message); return false; } }
/* The pair made from key did not work on the firmware whose main.js has md5 base. */
function noteFailed(rec, base, key, why, at) {
    rec.failed = (rec.failed || []).filter(function (f) { return !sameKey(f, key); })
        .concat([Object.assign({ base: base, why: why, at: at }, key)]).slice(-FAILED_MAX);
}
/* What rec.failed has on key, or null. */
function failedAs(rec, key) { return (rec.failed || []).filter(function (f) { return sameKey(f, key); })[0] || null; }

/* ---- the build ------------------------------------------------------------- */

/* what said no to the new pair itself; any other error may be gone at the next start */
function refusal(m) { var e = new Error(m); e.refused = true; return e; }
/* r: a step's run. Its own exit is a refusal, a step that could not run is not. */
function stepFailed(what, r) {
    var why = r.err.split('\n').slice(-1)[0];
    if (r.error || r.signal || r.status === null) return new Error(what + ' did not run: ' + (r.error ? r.error.message : 'killed (' + r.signal + ')'));
    return (r.status === 2 || r.status === 3 ? refusal : Error)(what + ' exited ' + r.status + (why ? ': ' + why : ''));
}
function lastJson(out) {
    var lines = out.split('\n').filter(function (l) { return l.trim(); });
    try { return JSON.parse(lines[lines.length - 1]); } catch (e) { return null; }
}
function checkSyntax(file, what) {
    var body = fs.readFileSync(file, 'utf8');
    if (body.slice(0, 2) === '#!') body = '//' + body;
    try { new (require('vm').Script)(require('module').wrap(body.replace(/^\uFEFF/, '')), { filename: what }); }
    catch (e) { throw refusal(what + ' does not parse (' + e.name + ': ' + e.message + ')'); }
}
/* Both files built in o.out from o.mainIn (the main.js under the copy) and
 * o.appIn (AppManagement.js): { main, app }, their sha256. o.patcher, the
 * app-privacy script whose edits the two carry, takes them out first, so an
 * older app-privacy, which does not know a newer one's edits, starts from
 * the same files as any other; where it cannot, app-privacy's own rules for
 * an earlier version's edits apply. Without o.privacy AppManagement.js stays
 * as it is. Throws, .refused when a file does not fit or parse. */
function build(o) {
    var base = path.join(o.out, 'base.js'), main = path.join(o.out, 'main.js'), app = path.join(o.out, 'AppManagement.js'), r;
    var copyIn = function () { fs.writeFileSync(base, fs.readFileSync(o.mainIn)); fs.writeFileSync(app, fs.readFileSync(o.appIn)); };
    rmTree(o.out);
    mkdirs(o.out);
    copyIn();
    if (o.privacy && o.patcher && fs.existsSync(o.patcher) && shaOf(o.patcher) !== shaOf(o.privacy)) {
        r = run(NODE, [o.patcher, 'revert', '--json', '--main', base, '--appmanagement', app]);
        if (r.status !== 0) copyIn();
    }
    r = run(NODE, [o.build, base, main].concat(o.buildArgs || []));
    if (r.status !== 0) throw stepFailed('the fallback build', r);
    if (o.privacy) {
        r = run(NODE, [o.privacy, 'apply', '--json', '--main', main, '--appmanagement', app]);
        var res = lastJson(r.out);
        if (r.status !== 0) {
            var problems = [];
            ((res && res.files) || []).forEach(function (f) { problems = problems.concat(f.problems || []); });
            if (problems.length && !r.err) r.err = problems.join('; ');
            throw stepFailed('app-privacy', r);
        }
        if (!res || res.state !== 'patched') throw refusal('app-privacy did not patch both files');
    }
    checkSyntax(main, 'the copy of main.js');
    checkSyntax(app, 'AppManagement.js');
    rm(base);
    return { main: shaOf(main), app: shaOf(app) };
}
function samePair(a, b) { return !!a && !!b && a.main === b.main && a.app === b.app; }
/* The app-privacy script that made the AppManagement.js with sha256 app. */
function patcherOf(L, rec, app) {
    return rec.trial && rec.trial.next && rec.trial.next.app === app && fs.existsSync(L.nextPatcher) ? L.nextPatcher : L.patcher;
}
/* What a pair is made from: the builder's and app-privacy's scripts, and the versions of the two tools. */
function keyOf(buildJs, privacy) {
    return { build: shaOf(buildJs), privacy: privacy ? shaOf(privacy) : null, versions: versionOf(buildJs) + ' ' + (privacy ? versionOf(privacy) : null) };
}
function keyText(k) { return [k.build, k.privacy, k.versions].join(' '); }
function sameKey(a, b) { return !!a && !!b && keyText(a) === keyText(b); }
/* The version of the tool a script belongs to: its component.json's, beside it once installed, above files/ in an artifact. */
function versionOf(script) {
    var dir = path.dirname(script), i, dirs = [dir, path.dirname(dir)];
    for (i = 0; i < dirs.length; i++) {
        try { return JSON.parse(fs.readFileSync(path.join(dirs[i], 'component.json'), 'utf8')).version || null; } catch (e) { /* not there */ }
    }
    return null;
}

/* ---- in place -------------------------------------------------------------- */

function rootIsReadOnly() {
    var ro = false;
    fs.readFileSync(PROC_MOUNTS, 'utf8').split('\n').forEach(function (l) {
        var f = l.split(' ');
        if (f[1] === '/') ro = f[3].split(',').indexOf('ro') >= 0;
    });
    return ro;
}
/* AppManagement.js at file (on the root file system) as in from; / is
 * read-write for the write only, unless it was. */
function putApp(file, from) {
    var want = shaOf(from), ro, left;
    if (shaOf(file) === want) return;
    ro = rootIsReadOnly();
    if (ro) runOk(MOUNT, ['-o', 'remount,rw', '/']);
    try { put(file, fs.readFileSync(from), fs.statSync(file)); }
    finally {
        for (left = 5; ro && left; left--) {
            run(SYNC, []);
            run(MOUNT, ['-o', 'remount,ro', '/']);
            if (rootIsReadOnly()) break;
            if (left === 1) throw new Error('/ is not read-only after writing ' + file);
            sleepMs(200);
        }
    }
    if (shaOf(file) !== want) throw new Error(file + ' does not read back as written');
}
function putCopy(file, from) {
    var want = shaOf(from);
    if (shaOf(file) === want) return;
    put(file, fs.readFileSync(from));
    if (shaOf(file) !== want) throw new Error(file + ' does not read back as written');
}
function sleepMs(ms) { cp.spawnSync('sleep', [String(Math.ceil(ms / 1000))], { timeout: ms, stdio: 'ignore' }); }
/* The copy of the pair before in place: written, or, with no room for that, moved there. */
function putPreviousCopy(L, t, o) {
    if (!t.prev.main || shaOf(o.copy) === t.prev.main) return;
    try { putCopy(o.copy, L.main); } catch (e) { say(e.message); fs.renameSync(L.main, o.copy); }
}
/* The pair before (L.main, L.app) in place of whatever is there. Where / takes
 * no write, AppManagement.js is bound over until the next start: false, and
 * the trial stays on record, so that start does it again. */
function putPrevious(L, t, o) {
    putPreviousCopy(L, t, o);
    try { putApp(o.app, L.app); return true; }
    catch (e) { say(e.message); }
    runOk(MOUNT, ['--bind', L.app, o.app]);
    return false;
}

function bootId() { try { return fs.readFileSync(BOOT_ID, 'utf8').trim(); } catch (e) { return null; } }
/* written, for files written up to now (or up, an uptime). */
function writtenAt(up) {
    if (up === undefined) { try { up = parseFloat(fs.readFileSync(UPTIME, 'utf8')); } catch (e) { up = null; } }
    return { boot: bootId(), up: up };
}
/* The start of a trial, before a file changes: the pair in place is saved
 * as the one before, prev as applied (prev.main null without a copy that
 * fits). */
function begin(L, rec, base, prev, o) {
    mkdirs(L.dir);
    if (prev.main) put(L.main, fs.readFileSync(o.copy)); else rm(L.main);
    put(L.app, fs.readFileSync(o.app));
    rec.trial = { base: base, prev: prev, next: null, starts: 0 };
    writeRecord(L, rec);
}
/* The trial's pair works. */
function commit(L, rec) {
    rec.base = rec.trial.base;
    rec.applied = rec.trial.next;
    rec.written = rec.trial.written;
    rec.failed = (rec.failed || []).filter(function (f) { return !sameKey(f, rec.trial.key); });
    rec.trial = rec.error = null;
    writeRecord(L, rec);
    takePatcher(L);
    dropPrevious(L);
}
/* The script of a trial that worked is the one that made the pair in place. */
function takePatcher(L) { if (fs.existsSync(L.nextPatcher)) fs.renameSync(L.nextPatcher, L.patcher); }
/* The trial's pair does not: recorded as failed. Without a pair before there
 * is nothing to keep instead, so the next start tries again. */
function fail(L, rec, why) {
    var t = rec.trial, at = new Date().toISOString();
    t.failed = { why: why, at: at };
    if (t.prev.main) noteFailed(rec, t.base, t.key, why, at);
    rec.base = t.base;
    rec.applied = t.prev.main ? t.prev : null;
    writeRecord(L, rec);
}

/* ---- at the start ---------------------------------------------------------- */

/* Whether the copy there is one this tool built, whole (an earlier boot unit did not sync it). */
function wholeCopy(file) {
    try {
        if (fs.readFileSync(file, 'utf8').indexOf('/* mgu-deploy provisioning fallback */') < 0) return false;
        checkSyntax(file, file);
        return true;
    } catch (e) { return false; }
}

/* What the boot unit's shell compares at a start (its inputs function), as md5sum prints it. */
function inputs(o) {
    return [o.main, o.app, o.build].concat(o.privacy ? [o.privacy] : [], [o.unit])
        .map(function (f) { return md5Of(f) + '  ' + f + '\n'; }).join('');
}
function writeStamp(o, text) { put(o.stamp, text + md5Of(o.copy) + '  ' + o.copy + '\n'); }

/* boot, and should it fail where nothing is meant to: the copy is bound all
 * the same while it and AppManagement.js are, by the record, one pair that
 * MainApp ran before. */
function bootSafely(o) {
    try { return boot(o); }
    catch (e) {
        say('the start could not look at the app manager\'s files: ' + e.message);
        var rec = readRecord(o.L), known = rec.trial ? rec.trial.prev : rec.applied, app = shaOf(o.app);
        if (!known || !known.main || shaOf(o.copy) !== known.main) return 1;
        if (app !== known.app && (shaOf(o.L.app) !== known.app || !attempt(function () { runOk(MOUNT, ['--bind', o.L.app, o.app]); }))) return 1;
        attempt(function () { mark(o.L, true); });
        attempt(function () { rm(o.stamp); });
        return 0;
    }
}
function boot(o) {
    var L = o.L, rec = readRecord(L), out = path.join(L.run, 'pair-boot'), base = md5Of(o.main), t = rec.trial, stampWas = null;
    try { stampWas = fs.readFileSync(o.stamp, 'utf8').split('  ')[0]; } catch (e) { /* none */ }
    rmTree(L.trial);
    rm(L.back);
    if (!t) attempt(function () { takePatcher(L); }); // a commit the power cut short
    if (t && (t.base !== base || shaOf(L.app) !== t.prev.app || (t.prev.main && [shaOf(L.main), shaOf(o.copy)].indexOf(t.prev.main) < 0))) {
        t = rec.trial = null;
        attempt(function () { dropPrevious(L); }); // another firmware's: never run on this one
    }
    /* what failed with other firmware says nothing about this one */
    rec.failed = (rec.failed || []).filter(function (f) { return f.base === base; });
    var fits = t ? !!t.prev.main : (rec.base === base || stampWas === base) &&
        ((!!rec.applied && shaOf(o.copy) === rec.applied.main) || wholeCopy(o.copy));
    var key = keyOf(o.build, o.privacy);
    /* AppManagement.js before is bound for this start only: the next puts it back */
    var keepBound = function () {
        attempt(function () { mark(L, true); });
        attempt(function () { rm(o.stamp); });
        return fits ? 0 : 4;
    };
    if (t && !t.failed && t.starts >= MAX_STARTS) {
        attempt(function () {
            fail(L, rec, 'the head unit started ' + t.starts + ' times on it without the app manager staying up ' + WATCH_S + 's');
        });
    }
    if (t && t.failed) {
        say('the pair before is back: ' + t.failed.why);
        if (!putPrevious(L, t, o)) return keepBound();
        t = rec.trial = null;
        rec.written = writtenAt();
        /* not written: the trial stays on record and the next start does this again */
        if (attempt(function () { writeRecord(L, rec); })) attempt(function () { dropPrevious(L); });
    }
    /* the pair to keep when the new one is not used: the copy bound with
     * app-privacy's boot unit off, or, without one that fits, main.js as it is.
     * None of its writes may fail the start: the copy in place is whole. */
    var keep = function (stamp) {
        if (!fits) { attempt(function () { mark(L, false); }); return 4; }
        /* the stamp has later starts bind the copy as it is, so not without the mark */
        if (!attempt(function () { mark(L, true); }) || !stamp || !attempt(function () { writeStamp(o, inputs(o)); })) attempt(function () { rm(o.stamp); });
        return 0;
    };
    var bad = failedAs(rec, key);
    if (bad && fits) {
        say('the installed versions\' pair is not used: ' + bad.why);
        return keep(true);
    }

    var next, stage = 'build', prev = t ? t.prev : { main: fits ? shaOf(o.copy) : null, app: shaOf(o.app) };
    try {
        next = build({ mainIn: o.main, appIn: t ? L.app : o.app, out: out, build: o.build, privacy: o.privacy,
            patcher: t ? L.patcher : patcherOf(L, rec, prev.app), buildArgs: o.buildArgs });
        stage = 'place';
        if (samePair(next, prev)) {
            if (t && !putPrevious(L, t, o)) throw new Error('AppManagement.js could not be put back');
            /* the same bytes: nothing to try */
            rec.trial = rec.error = null;
            rec.base = base;
            rec.applied = prev;
            rec.written = writtenAt();
            if (o.privacy && shaOf(L.patcher) !== key.privacy) { mkdirs(L.dir); put(L.patcher, fs.readFileSync(o.privacy)); }
            writeRecord(L, rec);
            dropPrevious(L);
            mark(L, false);
            writeStamp(o, inputs(o));
            return 0;
        }
        if (!t) { begin(L, rec, base, prev, o); t = rec.trial; }
        rm(o.stamp);
        if (o.privacy) put(L.nextPatcher, fs.readFileSync(o.privacy)); else rm(L.nextPatcher);
        t.next = next;
        t.key = key;
        t.starts += 1;
        rec.error = null;
        writeRecord(L, rec);
        putApp(o.app, path.join(out, 'AppManagement.js'));
        putCopy(o.copy, path.join(out, 'main.js'));
        t.stamp = inputs(o);
        t.written = writtenAt();
        writeRecord(L, rec);
        startTrial(o);
        mark(L, false);
        say('a new pair is in place; ' + (prev.main ? 'the one before comes back' : 'the stock files come back') +
            ' if the app manager stops within ' + WATCH_S + 's of its start');
        return 0;
    } catch (e) {
        say('the new pair is not used (' + stage + '): ' + e.message);
        rmTree(L.trial);
        if (t && !putPrevious(L, t, o)) return keepBound();
        rec.trial = null;
        rec.base = fits ? base : null;
        rec.applied = fits ? prev : null;
        rec.written = writtenAt();
        rec.error = { why: e.message, at: new Date().toISOString() };
        /* a refusal says the same at every start; without a copy to keep,
         * app-privacy's boot unit patches the files as they are */
        if (e.refused && fits) { noteFailed(rec, base, key, e.message, rec.error.at); rec.error = null; }
        /* a record that cannot be written stays as it was, with the trial: the next start takes it up */
        if (attempt(function () { writeRecord(L, rec); })) attempt(function () { dropPrevious(L); });
        return keep(!!e.refused);
    } finally {
        try { rmTree(out); } catch (e) { say(out + ' stays: ' + e.message); }
    }
}
/* <run>/trial is MainApp's to write (claim, again); what root answers goes
 * beside it. The shell that watches it costs no Node while it waits. */
var WATCH_SH = 'T="$1"; N="$2"; W="$3"; shift 3; n=0; ' +
    'while [ ! -e "$T/claim" ]; do [ -d "$T" ] && [ $n -lt 1800 ] || exit 0; sleep 1; n=$((n+1)); done; n=0; ' +
    'while [ ! -e "$T/again" ] && [ $n -lt "$W" ]; do sleep 1; n=$((n+1)); done; exec "$N" "$@"';
function startTrial(o) {
    fs.mkdirSync(o.L.trial, 0o755);
    if (!FAKE) fs.chownSync(o.L.trial, MGR_UID, MGR_UID);
    if (process.env.MGU_PAIR_NO_WATCH) return;
    cp.spawn('/bin/sh', ['-c', WATCH_SH, 'sh', o.L.trial, NODE, String(Number(env('MGU_PAIR_WATCH_S', WATCH_S)) + 5), __filename, 'settle'].concat(o.argv),
        { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
}

/* ---- the end of a trial ---------------------------------------------------- */

function settle(o) {
    var L = o.L, rec = readRecord(L), t = rec.trial, claim = null;
    if (!t || t.failed || !fs.existsSync(L.trial)) return 0;
    if (fs.existsSync(path.join(L.trial, 'again'))) return back(o, rec);
    try { claim = JSON.parse(fs.readFileSync(path.join(L.trial, 'claim'), 'utf8')); process.kill(claim.pid, 0); }
    catch (e) {
        if (e.code !== 'EPERM') { say('the app manager on the new pair is gone and none followed it: the next start tries the pair again'); return 0; }
    }
    if (shaOf(o.app) !== t.next.app || shaOf(o.copy) !== t.next.main) { say('the pair changed meanwhile: the next start looks at it again'); return 0; }
    commit(L, rec);
    rmTree(L.trial);
    writeStamp(o, t.stamp);
    say('the app manager works on the new pair');
    return 0;
}
/* The pair before, while the head unit runs: recorded first, then by binds
 * alone, which take no write to / and are in effect at once. The next start
 * puts AppManagement.js itself back (boot). */
function back(o, rec) {
    var L = o.L, t = rec.trial, why = 'the app manager stopped within ' + WATCH_S + 's of its first start on it', i;
    say('the new pair failed, ' + (t.prev.main ? 'the one before' : 'the stock files') + ' again: ' + why);
    /* the MainApp that asked runs the pair before from its start */
    try {
        var asked = JSON.parse(fs.readFileSync(path.join(L.trial, 'again'), 'utf8')), up = startOf(asked.pid);
        rec.written = writtenAt(up === null ? asked.up - 1 : up);
    } catch (e) { rec.written = null; }
    var tries = [function () { fail(L, rec, why); }, function () { mark(L, true); }, function () { putPreviousCopy(L, t, o); },
        function () { runOk(MOUNT, ['--bind', L.app, o.app]); }, function () { run(UMOUNT, [o.main]); }];
    if (t.prev.main) tries.push(function () { runOk(MOUNT, ['--bind', o.copy, o.main]); });
    else tries.push(function () { guardOff(why); });
    for (i = 0; i < tries.length; i++) { try { tries[i](); } catch (e) { say(e.message); } }
    put(L.back, JSON.stringify({ file: t.prev.main ? o.copy : o.main }) + '\n');
    return 0;
}
/* A process's start in seconds of the uptime, as mgu-deploy.js's startUp; null when unreadable. */
function startOf(pid) {
    try {
        var text = fs.readFileSync(path.join(path.dirname(UPTIME), String(pid), 'stat'), 'utf8');
        return Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[19]) / 100;
    } catch (e) { return null; }
}
/* On the stock files nothing lists our apps: no app change and no restart
 * of MainApp until the next start (mgu-deploy.js, "the MainApp guard"). */
function guardOff(why) {
    var file = path.join(OAP, 'oap_' + MGR_UID, 'data', 'mgu-deploy-guard.json');
    if (!fs.existsSync(path.dirname(file))) return;
    put(file, JSON.stringify({ boot: bootId(), off: why }) + '\n',
        { mode: 0o644, uid: MGR_UID, gid: MGR_UID });
}

function options(a) {
    var dir = a[0], custom = path.join(OAP, 'oap_' + MGR_UID, 'data', 'custom_apps.json');
    return { buildArgs: [custom, path.join(dir, 'inplace', 'request.json'), a[1]], argv: a, L: layout(dir, a[1]), main: a[2], app: a[3], copy: a[4], privacy: a[5] || null, unit: a[6], stamp: a[4] + '.stamp',
        build: path.join(dir, 'current', 'fallback_build.js') };
}
function main(argv) {
    if (argv[0] === 'boot' && argv.length === 8) return bootSafely(options(argv.slice(1)));
    if (argv[0] === 'settle' && argv.length === 8) return settle(options(argv.slice(1)));
    if (argv[0] === 'build' && argv.length === 2) {
        try { say(JSON.stringify(build(JSON.parse(argv[1])))); return 0; }
        catch (e) { process.stderr.write(e.message + '\n'); return e.refused ? 3 : 1; }
    }
    process.stderr.write('usage: node fallback_pair.js boot|settle <dir> <run> <main.js> <AppManagement.js> <copy> <app-privacy> <unit> | build <json>\n');
    return 2;
}

module.exports = { WATCH_S: WATCH_S, layout: layout, readRecord: readRecord, writeRecord: writeRecord, begin: begin, commit: commit, fail: fail,
    dropPrevious: dropPrevious, putPrevious: putPrevious, putApp: putApp, shaOf: shaOf, md5Of: md5Of, put: put, mark: mark, patcherOf: patcherOf, keyOf: keyOf, keyText: keyText, failedAs: failedAs, sameKey: sameKey, samePair: samePair, writtenAt: writtenAt };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
