'use strict';
/**
 * A repo's own app build on the unit (mgu-repo.json `"build": {"node" or
 * "python": "<script>", "args": [...]}`; README.md, "Building on the unit").
 * Node 8.
 *
 * The repo's files are written to a folder of their own (in opts.base,
 * else state_dir) and handed to the build uid (uids.js: no account, not in the uplink's
 * lists, so no network); the script runs there as that uid, under this Node
 * or conf `python` (the mgu-python tool), cwd = the repo copy, with
 *   MGU_SDK_DONOR  the SDK donor bundle the deploy tool names (read-only)
 *   MGU_OUT        an empty folder, where it leaves <id>@<version>.tgz,
 *                  unless the build names its `output` in the repo
 * HOME and TMPDIR point into its folder too, and this Node's and Python's
 * folders are on PATH. Python's TLS takes no account of certificate dates
 * (py/sitecustomize.py). A build with `sdk` finds the oap-sdk module the
 * deploy tool generates from the donor (index.js, package.json) in that
 * folder of the repo copy. A build with `network` gets the internet through
 * an HTTP proxy the fetch uid runs for it alone (mgu-updater-fetch proxy; http_proxy and
 * https_proxy), and fails without the uplink. It is stopped past
 * build_timeout_s, or once its folder holds more than build_max_bytes
 * (opts.maxBytes when given: a build stopped for that, or failing with
 * its file system full, fails with err.overRoom, for the caller to run it
 * again with more room).
 * Every process of the build uid is killed before a build starts (and
 * before root hands it the repo copy) and after it ends, so nothing a
 * script left running, in its process group or not, reaches the next
 * build. Root reads the result only as a regular file inside MGU_OUT,
 * bounded, and removes the folder (removeBuild).
 * At most MAX_LOG_LINES lines and MAX_LOG_BYTES of a build's output and its
 * proxy's requests go to the log.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const { copyFileHashed } = require('./sources');

// The native downloads and build proxy (go/): beside this file once
// installed, built into build/target in the repo.
const NATIVE = fs.existsSync(path.join(__dirname, 'mgu-updater-fetch')) ? path.join(__dirname, 'mgu-updater-fetch')
    : path.join(__dirname, '..', 'build', 'target', 'mgu-updaterd');

const MAX_LOG_LINES = 2000;
const MAX_LOG_BYTES = 256 << 10;

/* node -e COPY_OUTPUT <from> <to> <max bytes>: copies a regular file of at
 * most that size, opened without following a link and without blocking (a
 * FIFO is no file), to a new file beside <to> that then replaces whatever
 * the build left at <to>. */
const COPY_OUTPUT = `
const fs = require('fs');
const path = require('path');
const [from, to, max] = process.argv.slice(1);
const part = path.join(path.dirname(to), '.' + path.basename(to) + '.' + process.pid + '.part');
let fd;
try {
    fd = fs.openSync(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
} catch (e) {
    process.stderr.write(e.code === 'ENOENT' ? 'the build left no such file' : 'not a file the build left (' + e.code + ')');
    process.exit(1);
}
const st = fs.fstatSync(fd);
if (!st.isFile() || st.size > Number(max)) {
    process.stderr.write(st.isFile() ? 'more than ' + max + ' bytes' : 'not a regular file');
    process.exit(1);
}
try {
    const outFd = fs.openSync(part, 'wx', 0o644);
    const buf = Buffer.alloc(1 << 20);
    let total = 0;
    for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (!n) break;
        total += n;
        if (total > Number(max)) { process.stderr.write('more than ' + max + ' bytes'); process.exit(1); }
        for (let off = 0; off < n;) off += fs.writeSync(outFd, buf, off, n - off);
    }
    fs.closeSync(outFd);
    fs.renameSync(part, to);
} catch (e) {
    process.stderr.write('cannot copy it (' + (e.code || e.message) + ')');
    process.exit(1);
}
`;

function mkdirp(dir, mode) {
    if (!fs.existsSync(dir)) {
        mkdirp(path.dirname(dir), mode);
        fs.mkdirSync(dir, mode);
    }
}

/* Bytes under dir (du -sk), or 0 when du cannot tell. */
function usage(dir, cb) {
    cp.execFile('du', ['-sk', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }, (err, stdout) => {
        cb(err ? 0 : (Number(String(stdout).split(/\s/)[0]) * 1024) || 0);
    });
}

/* Bytes free on the file system holding dir (df), or Infinity when df cannot tell. */
function freeBytes(dir) {
    try {
        const f = cp.execFileSync('df', ['-Pk', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop().split(/\s+/);
        return Number(f[3]) >= 0 ? Number(f[3]) * 1024 : Infinity;
    } catch (e) {
        return Infinity;
    }
}

/* Whether a process whose real uid is uid still runs (not a zombie). */
function anyRunning(uid) {
    let pids;
    try {
        pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
    } catch (e) {
        return true;
    }
    return pids.some((pid) => {
        let text;
        try {
            text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        } catch (e) {
            return false; // gone
        }
        const real = /^Uid:\s+(\d+)/m.exec(text);
        return !!real && Number(real[1]) === uid && !/^State:\s+[ZX]/m.test(text);
    });
}

/* Kills every process of the build uid (kill(-1) as that uid, which spares
 * only the caller): the system's kill, which starts far faster than a Node;
 * a Node's when there is no kill or something of the uid still runs after
 * it. Not as root (tests): there is no build uid then. */
function killAll(uid, gid) {
    if (process.getuid() !== 0) {
        return Promise.resolve();
    }
    const as = (cmd, args) => new Promise((resolve) => {
        const k = cp.spawn(cmd, args, { uid, gid, stdio: 'ignore', env: {} });
        k.on('error', () => resolve(false));
        k.on('close', () => resolve(true));
    });
    return as('/bin/kill', ['-KILL', '--', '-1']).then((ran) => (ran && !anyRunning(uid) ? null :
        as(process.execPath, ['-e', 'try { process.kill(-1, "SIGKILL"); } catch (e) { /* none */ }'])));
}

/* The proxy for a network build, as the fetch uid: resolves with
 * { url, stop() } once it listens. lease: { online, dns }. */
function startProxy(conf, lease, log, id) {
    if (!lease.online) {
        return Promise.reject(new Error('needs internet to build (the uplink is down)'));
    }
    const token = crypto.randomBytes(16).toString('hex');
    const asRoot = process.getuid() === 0;
    return new Promise((resolve, reject) => {
        const child = cp.spawn(NATIVE, ['proxy'], Object.assign({
            stdio: ['pipe', 'pipe', 'inherit'], env: {}
        }, asRoot ? { uid: Number(conf.fetch_uid), gid: Number(conf.fetch_gid) } : {}));
        let buf = '';
        let up = false;
        const stop = () => {
            try {
                child.kill('SIGKILL');
            } catch (e) { /* gone */ }
        };
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => {
            buf += d;
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let ev;
                try {
                    ev = JSON.parse(line);
                } catch (e) {
                    continue;
                }
                if (ev.listening && !up) {
                    up = true;
                    resolve({ url: `http://mgu:${token}@127.0.0.1:${ev.listening}`, stop });
                } else if (ev.request) {
                    log(`build ${id}: internet: ${ev.request}`);
                } else if (ev.refused) {
                    log(`build ${id}: internet refused: ${ev.refused}`);
                }
            }
        });
        child.on('error', reject);
        child.on('exit', () => {
            if (!up) {
                reject(new Error('the build\'s proxy did not start'));
            }
        });
        child.stdin.end(JSON.stringify({ token, uid: asRoot ? Number(conf.build_uid) : process.getuid(), dns: lease.dns,
            lease: conf.lease || undefined, maxBytes: Number(conf.build_max_bytes), idleMs: 60000, open: process.env.MGU_TEST_PROXY_OPEN === '1',
            proxy: conf.proxy || undefined }));
    });
}

/* Removes a build folder, each part as the uid that owns it: a build uid's
 * as that uid, so root follows nothing it planted; root's (a build that
 * failed before root handed it over) as root. */
function removeBuild(dir) {
    const parts = ['repo', 'out', 'tmp'].map((p) => path.join(dir, p));
    return parts.reduce((p, part) => p.then(() => new Promise((resolve) => {
        let st;
        try {
            st = fs.lstatSync(part);
        } catch (e) {
            resolve();
            return;
        }
        const rm = cp.spawn('rm', ['-rf', part], Object.assign({ stdio: 'ignore' },
            process.getuid() === 0 ? { uid: st.uid, gid: st.gid } : {}));
        rm.on('error', () => resolve());
        rm.on('close', () => resolve());
    })), Promise.resolve()).then(() => parts.concat([dir]).forEach((d) => {
        try {
            fs.rmdirSync(d);
        } catch (e) { /* gone, or not empty: the next start retries */ }
    }));
}

/* opts: { conf, entry, files: [{ name, data, mode }] (the repo, relative to
 * its root), donor, sdk (the folder holding the generated oap-sdk module,
 * for a build with `sdk`), lease ({ online, dns }, for a network build),
 * log, base (the folder to build in), maxBytes }. Resolves with the
 * package's bytes. */
function runBuild(opts) {
    const { conf, entry, files, donor, sdk, log } = opts;
    const python = !!entry.script.python;
    const interpreter = python ? conf.python : process.execPath;
    let proxy = null;
    const uid = Number(conf.build_uid);
    const gid = Number(conf.build_gid);
    const room = Number(opts.maxBytes) || 0;
    const maxBytes = room || Number(conf.build_max_bytes);
    const timeoutMs = Number(conf.build_timeout_s) * 1000;
    const asRoot = process.getuid() === 0;
    // every process of the build uid is killed: it must be the builds' alone
    if (!(uid >= 1000) || [conf.fetch_uid, conf.web_uid].map(Number).indexOf(uid) >= 0) {
        return Promise.reject(new Error(`build_uid ${conf.build_uid} is not a uid of the builds' own`));
    }
    const base = opts.base || conf.state_dir;
    const dir = path.join(base, `build-${crypto.randomBytes(6).toString('hex')}`);
    const repo = path.join(dir, 'repo');
    const out = path.join(dir, 'out');
    const tmp = path.join(dir, 'tmp');
    const name = `${entry.id}@${entry.version}.tgz`;
    const retire = () => killAll(uid, gid).then(() => {
        if (proxy) {
            proxy.stop();
        }
        return removeBuild(dir);
    });
    let lines = 0;
    let bytes = 0;
    let cut = false;
    let over = false;
    const say = (l) => {
        lines += 1;
        bytes += Buffer.byteLength(l);
        if (lines <= MAX_LOG_LINES && bytes <= MAX_LOG_BYTES) {
            log(l);
        } else if (!cut) {
            cut = true;
            log(`build ${entry.id}: the rest of its output is left out of the log`);
        }
    };
    return killAll(uid, gid)
        .then(() => {
            const script = entry.script.node || entry.script.python;
            if (!files.some((f) => f.name === script)) {
                throw new Error(`the build script ${script} is not in the repo`);
            }
            if (python && !fs.existsSync(interpreter)) {
                throw new Error(`needs Python (${interpreter}): install mgu-python`);
            }
            let total = 0;
            mkdirp(base, 0o755);
            fs.mkdirSync(dir, 0o755);
            [repo, out, tmp].forEach((d) => fs.mkdirSync(d, 0o700));
            files.forEach((f) => {
                total += f.data.length;
                if (total > maxBytes) {
                    throw Object.assign(new Error(`the repo is more than ${maxBytes} bytes`), { overRoom: !!room });
                }
                const to = path.join(repo, f.name);
                mkdirp(path.dirname(to), 0o755);
                fs.writeFileSync(to, f.data, { mode: f.mode & 0o111 ? 0o755 : 0o644 });
            });
            if (entry.script.sdk) {
                if (!sdk) {
                    throw new Error('no oap-sdk module for the build (needs mgu-deploy 0.3.2 or newer)');
                }
                const to = path.join(repo, entry.script.sdk);
                mkdirp(to, 0o755);
                ['index.js', 'package.json'].forEach((n) => fs.writeFileSync(path.join(to, n), fs.readFileSync(path.join(sdk, n)), { mode: 0o644 }));
            }
            if (asRoot) {
                cp.execFileSync('chown', ['-R', `${uid}:${gid}`, repo, out, tmp]);
            }
            log(`build ${entry.id}@${entry.version}: ${python ? 'python' : 'node'} ${[script].concat(entry.script.args).join(' ')}` +
                `${entry.script.network ? ' (with internet)' : ''}`);
            return entry.script.network ? startProxy(conf, opts.lease || { online: false }, say, entry.id).then((p) => {
                proxy = p;
            }) : null;
        })
        .then(() => {
            const script = entry.script.node || entry.script.python;
            const env = { MGU_SDK_DONOR: donor, MGU_OUT: out, HOME: tmp, TMPDIR: tmp,
                PATH: [path.dirname(process.execPath)].concat(python ? [path.dirname(interpreter)] : [], ['/usr/bin', '/bin']).join(':') };
            if (python) {
                // the CA bundle mgu-python carries: the unit's own may be missing; py/sitecustomize.py:
                // certificates checked but for their dates, for a unit whose clock is off
                Object.assign(env, { PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1', PYTHONPATH: path.join(__dirname, 'py'),
                    SSL_CERT_FILE: path.join(path.dirname(path.dirname(interpreter)), 'ssl', 'cacert.pem') });
            }
            if (proxy) {
                Object.assign(env, { http_proxy: proxy.url, https_proxy: proxy.url, HTTP_PROXY: proxy.url, HTTPS_PROXY: proxy.url,
                    no_proxy: 'localhost,127.0.0.1', NO_PROXY: 'localhost,127.0.0.1' });
            }
            return new Promise((resolve, reject) => {
                const child = cp.spawn(interpreter, [script].concat(entry.script.args), Object.assign({
                    cwd: repo,
                    detached: true,
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env
                }, asRoot ? { uid, gid } : {}));
                let stopped = null;
                let exited = false;
                let checking = false;
                const feed = (stream) => {
                    let buf = '';
                    const emitLine = (l) => {
                        if (l) {
                            say(`build ${entry.id}: ${l}`);
                        }
                    };
                    stream.setEncoding('utf8');
                    stream.on('data', (d) => {
                        buf += d;
                        let nl;
                        while ((nl = buf.indexOf('\n')) >= 0) {
                            emitLine(buf.slice(0, nl).replace(/\r$/, ''));
                            buf = buf.slice(nl + 1);
                        }
                    });
                    const flush = () => {
                        if (buf) {
                            emitLine(buf.replace(/\r$/, ''));
                            buf = '';
                        }
                    };
                    stream.on('end', flush);
                    return flush;
                };
                const flushOut = feed(child.stdout);
                const flushErr = feed(child.stderr);
                const stop = (why) => {
                    if (!stopped) {
                        stopped = why;
                        try {
                            process.kill(-child.pid, 'SIGKILL');
                        } catch (e) { /* gone */ }
                        killAll(uid, gid);
                    }
                };
                const timer = setTimeout(() => stop(`took longer than ${conf.build_timeout_s} s`), timeoutMs);
                const watch = setInterval(() => {
                    if (checking || stopped || exited) {
                        return;
                    }
                    checking = true;
                    usage(dir, (used) => {
                        checking = false;
                        if (!stopped && !exited && used > maxBytes) {
                            over = !!room;
                            stop(`wrote more than ${maxBytes} bytes`);
                        }
                    });
                }, 2000);
                child.on('error', (err) => {
                    exited = true;
                    clearTimeout(timer);
                    clearInterval(watch);
                    flushOut();
                    flushErr();
                    reject(python ? new Error(`Python (${interpreter}) cannot start (${err.code || err.message})` +
                        (err.code === 'ENOENT' ? ': update mgu-python' : '')) : err);
                });
                // exit, not close: a process the script started may hold its output open
                child.on('exit', (code, signal) => {
                    exited = true;
                    clearTimeout(timer);
                    clearInterval(watch);
                    // whatever the script left running, before root reads MGU_OUT
                    try {
                        process.kill(-child.pid, 'SIGKILL');
                    } catch (e) { /* gone */ }
                    killAll(uid, gid).then(() => {
                        flushOut();
                        flushErr();
                        if (room && (stopped || code !== 0) && freeBytes(dir) < 1 << 20) {
                            over = true;
                        }
                        if (stopped) {
                            reject(Object.assign(new Error(`the build ${stopped}`), { overRoom: over }));
                        } else if (code !== 0) {
                            reject(Object.assign(new Error(`the build failed (${signal || `exit ${code}`})`), { overRoom: over }));
                        } else {
                            resolve();
                        }
                    });
                });
            });
        })
        .then(() => {
            if (!entry.script.output) {
                return null;
            }
            // the declared package, copied to MGU_OUT as the build uid (it can copy only what it
            // can read): a regular file, not reached through a link, bounded in size and time
            return new Promise((resolve, reject) => {
                const c = cp.spawn(process.execPath, ['-e', COPY_OUTPUT, path.join(repo, entry.script.output), path.join(out, name), String(maxBytes)],
                    Object.assign({ stdio: ['ignore', 'ignore', 'pipe'], env: {} }, asRoot ? { uid, gid } : {}));
                let why = '';
                c.stderr.on('data', (d) => { why += d; });
                const timer = setTimeout(() => c.kill('SIGKILL'), 60000);
                c.on('error', reject);
                c.on('close', (code) => {
                    clearTimeout(timer);
                    if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(`${entry.script.output}: ${why.trim() || 'not copied within 60 s'}`));
                    }
                });
            });
        })
        .then(() => {
            const left = fs.readdirSync(out);
            if (left.length !== 1 || left[0] !== name) {
                throw new Error(`the build left ${left.length ? left.join(', ') : 'nothing'} in MGU_OUT, not ${name} alone`);
            }
            const src = path.join(out, name);
            if (opts.to) {
                return copyFileHashed(src, opts.to, maxBytes, { nonEmpty: true, sizeError: `${name} is not a file of at most ${maxBytes} bytes` })
                    .then((res) => {
                        log(`build ${entry.id}@${entry.version}: ${name}, ${res.size} bytes`);
                        return res;
                    });
            }
            const fd = fs.openSync(src, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
                const st = fs.fstatSync(fd);
                if (!st.isFile() || st.size > maxBytes || st.size === 0) {
                    throw new Error(`${name} is not a file of at most ${maxBytes} bytes`);
                }
                const buf = Buffer.alloc(st.size);
                let off = 0;
                while (off < st.size) {
                    const n = fs.readSync(fd, buf, off, st.size - off, off);
                    if (!n) {
                        break;
                    }
                    off += n;
                }
                log(`build ${entry.id}@${entry.version}: ${name}, ${off} bytes`);
                return buf.slice(0, off);
            } finally {
                fs.closeSync(fd);
            }
        })
        .then((bytes) => retire().then(() => bytes), (err) => retire().then(() => {
            throw err;
        }));
}

/* Build folders an earlier run left, in state_dir and the dirs given. */
function cleanBuilds(conf, dirs) {
    const found = [];
    [conf.state_dir].concat(dirs || []).forEach((d) => {
        try {
            fs.readdirSync(d).filter((n) => /^build-/.test(n)).forEach((n) => found.push(path.join(d, n)));
        } catch (e) { /* no such folder yet */ }
    });
    return Promise.all(found.map(removeBuild));
}

module.exports = { runBuild, cleanBuilds, startProxy, NATIVE };
