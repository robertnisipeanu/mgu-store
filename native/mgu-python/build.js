#!/usr/bin/env node
'use strict';
/**
 * mgu-python's build (component.json "build"): a CPython for the head unit,
 * for repositories whose apps build with Python (README.md).
 *
 *   node build.js        -> build/python/ (the files component.json lists)
 *
 * Takes one pinned python-build-standalone release (x86_64-unknown-linux-gnu,
 * install_only_stripped: an interpreter with libpython and its libraries
 * built in, which needs the system's glibc 2.17 or newer; the unit has
 * 2.27), checked by sha256, and keeps:
 *   bin/python3                          the interpreter, its loader set to
 *                                        the unit's /lib/ld-linux-x86-64.so.2
 *                                        (the unit has no /lib64)
 *   lib/python312.zip                    the standard library's .py and .pyc files,
 *                                        without the GUI, test, packaging and
 *                                        IDE parts (Python imports from it)
 *   lib/python3.12/lib-dynload/.empty    the folder Python looks for its
 *                                        extension modules in (all built in)
 *   ssl/cacert.pem                       certifi's CA bundle, for builds that
 *                                        download (SSL_CERT_FILE)
 *   LICENSES.txt                         the licences of CPython, of every
 *                                        library built into it (vendored in
 *                                        licenses/ for this release) and of
 *                                        certifi
 * The download is kept in MGU_PYTHON_CACHE (default build/download/) and
 * reused while its sha256 matches. Node 10 or newer and tar; on a machine
 * other than x86-64 Linux also a Python 3.12, which compiles the .pyc
 * (compilerPython).
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const https = require('https');
const crypto = require('crypto');
const cp = require('child_process');

const RELEASE = '20261003';
const NAME = 'cpython-3.12.15+20261003-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz';
const SHA256 = '731af898886c5f821890dc901eca3c651cca8e51fa7308c159d12a1194aeac91';
const url = (name) => `https://github.com/astral-sh/python-build-standalone/releases/download/${RELEASE}/${encodeURIComponent(name)}`;
const HTTP_TIMEOUT_MS = 60000;
const STDLIB = 'python3.12';
const ZIP = 'python312.zip';
const LOADER = '/lib/ld-linux-x86-64.so.2';
const ZIP_ON_UNIT = `/var/opt/mgu-python/current/lib/${ZIP}`;

/* Left out of the zip: the standard library's top-level entries a build
 * script has no use for (GUI, IDE, tests, pip, 2to3), and every test folder. */
const DROP = ['site-packages', 'idlelib', 'tkinter', 'turtledemo', 'turtle.py', 'ensurepip', 'lib2to3', 'pydoc_data',
    `config-3.12-x86_64-linux-gnu`, 'venv', 'lib-dynload', 'test', '__phello__', 'antigravity.py', 'this.py', 'LICENSE.txt'];
const DROP_DIRS = ['test', 'tests', 'idle_test'];

const HERE = __dirname;
const BUILD = path.join(HERE, 'build');
const OUT = path.join(BUILD, 'python');
const LICENSES_DIR = path.join(HERE, 'licenses');

function sha256(file) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(file);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', reject);
    });
}

function rmrf(p) {
    let st;
    try {
        st = fs.lstatSync(p);
    } catch (e) {
        return;
    }
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n)));
        fs.rmdirSync(p);
    } else {
        fs.unlinkSync(p);
    }
}

function mkdirp(dir) {
    if (!fs.existsSync(dir)) {
        mkdirp(path.dirname(dir));
        fs.mkdirSync(dir);
    }
}

function get(reqUrl, file, redirects) {
    return new Promise((resolve, reject) => {
        let done = false;
        const fail = (err) => {
            if (done) {
                return;
            }
            done = true;
            reject(err);
        };
        const req = https.get(reqUrl, { headers: { 'User-Agent': 'mgu-python-build' }, timeout: HTTP_TIMEOUT_MS }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
                res.resume();
                done = true;
                resolve(get(new (require('url').URL)(res.headers.location, reqUrl).toString(), file, redirects + 1));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                fail(new Error(`${reqUrl}: HTTP ${res.statusCode}`));
                return;
            }
            const out = fs.createWriteStream(file);
            res.on('error', (err) => {
                out.destroy();
                fail(err);
            });
            out.on('error', (err) => {
                res.destroy();
                fail(err);
            });
            out.on('finish', () => {
                if (!done) {
                    done = true;
                    resolve();
                }
            });
            res.pipe(out);
        });
        req.on('timeout', () => {
            req.destroy(new Error(`${reqUrl}: timed out after ${HTTP_TIMEOUT_MS} ms`));
        });
        req.on('error', fail);
    });
}

function download(name, want) {
    const dir = process.env.MGU_PYTHON_CACHE ? path.resolve(process.env.MGU_PYTHON_CACHE) : path.join(BUILD, 'download');
    const file = path.join(dir, name);
    const part = `${file}.part`;
    const check = fs.existsSync(file) ? sha256(file).then((got) => got === want) : Promise.resolve(false);
    return check.then((ok) => {
        if (ok) {
            return file;
        }
        mkdirp(dir);
        rmrf(part);
        process.stderr.write(`mgu-python: downloading ${url(name)}\n`);
        return get(url(name), part, 0)
            .then(() => sha256(part))
            .then((got) => {
                if (got !== want) {
                    throw new Error(`${name}: sha256 ${got}, expected ${want}`);
                }
                fs.renameSync(part, file);
                return file;
            })
            .catch((err) => {
                rmrf(part);
                throw err;
            });
    });
}

/* An x86-64 ELF executable's loader (its PT_INTERP) set to `loader`, in
 * place: the segment keeps its size, the rest of it zeros. */
function setLoader(buf, loader) {
    if (buf.readUInt32BE(0) !== 0x7f454c46 || buf[4] !== 2 || buf[5] !== 1 || buf.readUInt16LE(18) !== 62) {
        throw new Error('not an x86-64 ELF');
    }
    const u64 = (at) => buf.readUInt32LE(at) + buf.readUInt32LE(at + 4) * 0x100000000;
    const phoff = u64(32);
    const phentsize = buf.readUInt16LE(54);
    for (let i = 0; i < buf.readUInt16LE(56); i += 1) {
        const ph = phoff + i * phentsize;
        if (buf.readUInt32LE(ph) === 3) { // PT_INTERP
            const off = u64(ph + 8);
            const size = u64(ph + 32);
            if (Buffer.byteLength(loader) + 1 > size) {
                throw new Error(`${loader} does not fit the ${size}-byte loader path`);
            }
            buf.fill(0, off, off + size);
            buf.write(loader, off);
            return buf;
        }
    }
    throw new Error('no loader path (PT_INTERP)');
}

/* ---- a zip of stored paths (deflate, fixed times: the same input, the same bytes) ---- */
const CRC_TABLE = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        t[n] = c;
    }
    return t;
})();

function crc32(buf) {
    let c = -1;
    for (let i = 0; i < buf.length; i += 1) {
        c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ -1) >>> 0;
}

function zip(entries) {
    const parts = [];
    const central = [];
    let offset = 0;
    const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
    entries.forEach((e) => {
        const name = Buffer.from(e.name);
        const data = zlib.deflateRawSync(e.data, { level: 9 });
        const crc = crc32(e.data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(8, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(DOS_DATE, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(e.data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        const head = Buffer.alloc(46);
        head.writeUInt32LE(0x02014b50, 0);
        head.writeUInt16LE(0x0314, 4); // made by: Unix
        head.writeUInt16LE(20, 6);
        head.writeUInt16LE(0, 8);
        head.writeUInt16LE(8, 10);
        head.writeUInt16LE(0, 12);
        head.writeUInt16LE(DOS_DATE, 14);
        head.writeUInt32LE(crc, 16);
        head.writeUInt32LE(data.length, 20);
        head.writeUInt32LE(e.data.length, 24);
        head.writeUInt16LE(name.length, 28);
        head.writeUInt32LE(((0o100644 << 16) >>> 0), 38);
        head.writeUInt32LE(offset, 42);
        parts.push(local, name, data);
        central.push(head, name);
        offset += local.length + name.length + data.length;
    });
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat(parts.concat([cd, end]));
}

/* The .py files under dir (relative names, sorted), the dropped parts left out. */
function stdlibFiles(dir) {
    const out = [];
    const walk = (rel) => {
        fs.readdirSync(path.join(dir, rel)).sort().forEach((n) => {
            const r = rel ? `${rel}/${n}` : n;
            const st = fs.lstatSync(path.join(dir, r));
            if ((!rel && DROP.indexOf(n) >= 0) || n === '__pycache__') {
                return;
            }
            if (st.isDirectory()) {
                if (DROP_DIRS.indexOf(n) < 0) {
                    walk(r);
                }
            } else if (st.isFile() && /\.py$/.test(n)) {
                out.push(r);
            }
        });
    };
    walk('');
    return out;
}

/* The Python that compiles the .pyc: the downloaded release's own (in py), so
 * every x86-64 Linux machine writes the same bytes; where that cannot run, a
 * Python 3.12 of the machine's ($PY312, else uv's, else python3.12 on PATH),
 * whose bytecode the unit runs as well but whose bytes can differ. */
function compilerPython(py) {
    if (process.platform === 'linux' && process.arch === 'x64') {
        return path.join(py, 'bin', STDLIB);
    }
    const cands = [process.env.PY312];
    try {
        cands.push(cp.execFileSync('uv', ['python', 'find', '3.12'], { encoding: 'utf8' }).trim());
    } catch (e) { /* no uv */ }
    cands.push(STDLIB);
    const found = cands.filter(Boolean).find((c) => {
        try {
            return cp.execFileSync(c, ['-c', 'import sys; print(sys.version_info[:2] == (3, 12))'], { encoding: 'utf8' }).trim() === 'True';
        } catch (e) {
            return false;
        }
    });
    if (!found) {
        throw new Error('a Python 3.12 is needed to compile the standard library (set PY312)');
    }
    return found;
}

function main() {
    return download(NAME, SHA256).then((tgz) => {
        const stage = path.join(BUILD, 'stage');
        rmrf(stage);
        rmrf(OUT);
        mkdirp(stage);
        cp.execFileSync('tar', ['-xzf', tgz, '-C', stage]);
        const py = path.join(stage, 'python');
        const lib = path.join(py, 'lib', STDLIB);
        const copy = (from, to, mode) => {
            mkdirp(path.dirname(path.join(OUT, to)));
            fs.writeFileSync(path.join(OUT, to), fs.readFileSync(path.join(py, from)), { mode });
        };
        mkdirp(path.join(OUT, 'bin'));
        fs.writeFileSync(path.join(OUT, 'bin', 'python3'), setLoader(fs.readFileSync(path.join(py, 'bin', STDLIB)), LOADER), { mode: 0o755 });
        const files = stdlibFiles(lib);
        /* A .pyc beside each .py, where zipimport looks for it: without them the
         * unit compiles every module it imports at each start. Unchecked hash:
         * the zip's fixed times match no source. The names in tracebacks are the
         * modules' paths on the unit. */
        cp.execFileSync(compilerPython(py), ['-I', '-m', 'compileall', '-q', '-b', '--invalidation-mode', 'unchecked-hash',
            '-s', lib, '-p', ZIP_ON_UNIT].concat(files.map((f) => path.join(lib, f))), { stdio: ['ignore', 'ignore', 'inherit'] });
        const entries = files.reduce((all, f) => all.concat([f, `${f}c`]), [])
            .map((name) => ({ name, data: fs.readFileSync(path.join(lib, name)) }));
        mkdirp(path.join(OUT, 'lib'));
        fs.writeFileSync(path.join(OUT, 'lib', ZIP), zip(entries));
        mkdirp(path.join(OUT, 'lib', STDLIB, 'lib-dynload'));
        fs.writeFileSync(path.join(OUT, 'lib', STDLIB, 'lib-dynload', '.empty'), '');
        const certifi = `lib/${STDLIB}/site-packages/pip/_vendor/certifi`;
        copy(`${certifi}/cacert.pem`, 'ssl/cacert.pem', 0o644);
        const texts = fs.readdirSync(LICENSES_DIR).sort().map((n) => [n, fs.readFileSync(path.join(LICENSES_DIR, n))])
            .concat([['LICENSE.certifi.txt (ssl/cacert.pem)', fs.readFileSync(path.join(py, certifi, 'LICENSE'))]]);
        fs.writeFileSync(path.join(OUT, 'LICENSES.txt'), Buffer.concat(texts.map(([n, t]) =>
            Buffer.concat([Buffer.from(`==== ${n} ====\n\n`), t, Buffer.from('\n\n')]))));
        rmrf(stage);
        process.stderr.write(`mgu-python: ${NAME}: ${files.length} stdlib modules in lib/${ZIP}\n`);
    });
}

main().catch((err) => {
    process.stderr.write(`mgu-python: ${err.message}\n`);
    process.exit(1);
});
