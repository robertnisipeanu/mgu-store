#!/usr/bin/env node
'use strict';
/**
 * mgu-install: sets up the Store on a head unit over SSH, and makes USB
 * sticks the Store installs and updates from without internet. One file,
 * no dependencies: Node 18 or newer and the system's OpenSSH client, on
 * Windows, macOS or Linux (deploy/README.md, "mgu-install").
 *
 *   node mgu-install.js first-install [--from <folder>] [--no-renderer] [--no-uplink] [--token] [--no-restart] [--no-restart-prompt] [<ssh options>]
 *   node mgu-install.js token [--list [--json] | --remove <id>] [<ssh options>]
 *   node mgu-install.js uninstall [--yes] [--from <folder>] [--no-restart-prompt] [<ssh options>]
 *   node mgu-install.js status [<ssh options>]
 *   node mgu-install.js usb-repo <stick folder> [<input>...]
 *
 * first-install downloads the newest published mgu-store release (the
 * deploy tool, app-privacy, the updater, the Store's source package, the
 * renderer the Store draws its screens with and the internet uplink;
 * --no-renderer and --no-uplink leave those two out, and one the deploy tool
 * refuses is left out), checks each file against the
 * catalog's size and sha256, sends them to the unit and installs them with
 * the release's own deploy tool, which builds the Store on the unit. Newer
 * installed components are kept; running it again is safe. --token adds a
 * GitHub token for the updater afterwards. When the head unit needs a
 * restart to finish, it asks at a terminal whether to restart it now
 * (not under CI, nor with --no-restart-prompt).
 *
 * first-install --from <folder> installs from a folder usb-repo wrote
 * (<folder>/mgu-repo/mgu-store) instead of GitHub, each file checked
 * against its catalog the same way: download at home, install at the car
 * without internet.
 *
 * uninstall removes everything the Store setup put on the head unit: the
 * apps and tools the deploy tool installed, the app manager patch, the
 * provisioning fallback, the updater's sources and tokens, and last the
 * deploy tool with its backups. It lists them and asks first (--yes: no
 * question). What could not be removed is named, and running it again
 * finishes the job. When the head unit needs a restart to finish, it asks
 * as first-install does.
 *
 * status prints what the deploy tool on the head unit reports: each tool
 * and app, each app's tile, what waits for a restart. It changes nothing on
 * the unit; with a deploy tool older than its read-only status, that
 * status may also repair things, as the updater's does at its start.
 *
 * token adds a GitHub token for the updater (no option), lists the tokens
 * (--list: id, label, account; --json as JSON) or removes one (--remove
 * <id>, an id --list names). A token is read from a hidden
 * prompt, or from stdin when stdin is not a terminal; it is never an
 * argument, never printed.
 *
 * usb-repo writes a local repository onto a stick: one folder
 * mgu-repo/<name>/ per input, which the updater reads as a source while the
 * stick is in. Inputs: github:<owner>/<repo>, an https:// catalog.json URL,
 * a folder holding catalog.json or mgu-repo.json, or package files (*.tgz,
 * *.mgu: apps, source packages, tool kits; together in mgu-repo/local/).
 * Without inputs: github:robertnisipeanu/mgu-store. Each app icon a
 * catalog lists is copied beside its catalog.json; one that cannot be
 * read or does not match its iconSha256 is left out.
 *
 * Without --host or --port it finds the head unit itself: the
 * car's hotspot (172.16.222.97) when its SSH answers, else over ENET (an
 * interface with a 169.254.x.x address) the address the vehicle gateway
 * reports for the head unit (DID 22 17 2A, read without changing any
 * session), or the last ENET address that answered. ssh then binds to
 * that interface's address (ssh -b), except on Windows. --ssh-opt options
 * apply either way.
 * A head unit found whose SSH does not answer is named as such.
 *
 * A step that takes over 30 s prints a line about every 30 s; Ctrl+C
 * prints how to finish. Every run keeps a log on this computer, named on
 * its first line ("Log:") and again when the run fails. A head unit that
 * stops answering during first-install's install is waited for and the
 * run says whether it restarted; an install still running on the unit is
 * waited for before anything is sent; a download that fails is tried
 * again.
 *
 * SSH options: --host <address>, --port <n> (22), --user <name> (root),
 * --identity <key file>, and --ssh-opt <option> (repeatable, passed as
 * ssh -o <option>). At a terminal, when the head unit refuses the keys
 * ssh offers by itself (or --identity names no file), it asks for the SSH
 * root tool (idrive7-8-ssh-root) or root's key: Windows' file dialog,
 * elsewhere a path dragged onto the terminal.
 *
 * It also runs from stdin: curl -fsSL <url> | node - first-install ...
 *
 * Downloads from a private GitHub repository take a token: the one given
 * with --token, else `gh auth token` when the GitHub CLI is signed in, else
 * a hidden prompt. Exit status: 0 done, 1 failed, 2 refused or bad usage.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const cp = require('child_process');
const net = require('net');
const dgram = require('dgram');
const tty = require('tty');

const STORE_REPO = 'robertnisipeanu/mgu-store';
const GITHUB_API = process.env.MGU_INSTALL_GITHUB_API || 'https://api.github.com';
const HOTSPOT_IP = '172.16.222.97';
/* the hotspot address detection tries first (<host>[:<port>]; the tests point it elsewhere) */
const HOTSPOT = process.env.MGU_INSTALL_HOTSPOT || HOTSPOT_IP;
/* HSFZ (diagnostics over IP) to the ENET gateway: identification on UDP
 * 6811, UDS on TCP 6801, from tester 0xF4 to the head unit 0x63 */
const HSFZ_IDENT_PORT = 6811;
const HSFZ_DIAG_PORT = 6801;
const TESTER = 0xf4;
const HEAD_UNIT = 0x63;
/* the head unit's last ENET address that answered (deploy/transport keeps the same file) */
const LAST_ENET = path.join(os.homedir(), '.cache', 'mgu-store', 'last_hu_enet_ip');
/* run as `node -` with the script on stdin */
const FROM_STDIN = __filename === '[stdin]';
/* the updater's sources first-install seeds when it has none (deploy/sources.json) */
const SOURCES = { schema: 1, sources: [{ id: 'mgu-store', type: 'github', repo: STORE_REPO, builtin: true },
    { id: 'cauliflowermossgrape_idrive7-apps', type: 'github', repo: 'cauliflowermossgrape/idrive7-apps', channel: 'branch' },
    { id: 'robertnisipeanu_idrive-apps', type: 'github', repo: 'robertnisipeanu/idrive-apps', channel: 'releases' },
    { id: 'iteriodev_car-apps', type: 'github', repo: 'IterioDev/car-apps', channel: 'tags' },
    { id: 'hexlay_idrive7-system-monitor', type: 'github', repo: 'hexlay/idrive7-system-monitor', channel: 'branch' }] };
/* the installed deploy tool */
const DEPLOY = '/var/opt/mgu-deploy/mgu-deploy.sh';
const UPDATER_JS = '/var/opt/mgu-updater/current/updater.js';
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const ASSET = /^([a-z0-9][a-z0-9_-]{0,63})@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.(tgz|mgu)$/;
const TOKEN = /^[\x21-\x7e]{1,512}$/;
const MAX_ARTIFACT = 512 << 20;
/* what the updater reads from a stick (native/mgu-updater/js/sources.js) */
const STICK_JSON_MAX = 1 << 20;
const STICK_REPO_MAX = 200 << 20;
const STICK_REPO_FILES = 20000;
/* an app's icon, as the updater reads it (native/mgu-updater/js/sources.js) */
const ICON_MAX = 128 << 10;
const PROGRESS_MS = 30000;

class Usage extends Error {}

/* ---- the run's log ------------------------------------------------------------- */

/* Every run writes what it prints, and how each step on the unit ended, to
 * a file of its own on this computer, so it can be sent after the terminal
 * is closed: %LOCALAPPDATA%\mgu-store\logs on Windows, ~/.cache/mgu-store/logs
 * elsewhere (MGU_INSTALL_LOG_DIR: another folder). The newest LOGS_KEPT
 * are kept. A log that cannot be written leaves the run as it is. */
const LOGS_KEPT = 20;
const LOG = { file: null };

function logDir() {
    if (process.env.MGU_INSTALL_LOG_DIR) {
        return process.env.MGU_INSTALL_LOG_DIR;
    }
    return process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'mgu-store', 'logs') :
        path.join(os.homedir(), '.cache', 'mgu-store', 'logs');
}

function logLine(text) {
    if (!LOG.file) {
        return;
    }
    try {
        fs.appendFileSync(LOG.file, text);
    } catch (e) {
        LOG.file = null;
    }
}

/* Starts the run's log: a header, then a copy of everything written to
 * stdout and stderr. Returns its path, or null when it cannot be written. */
function startLog(command, argv) {
    const dir = logDir();
    const pad = (v) => String(v).padStart(2, '0');
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        let file = path.join(dir, `mgu-install-${stamp}-${command}.log`);
        for (let i = 2; fs.existsSync(file); i += 1) {
            file = path.join(dir, `mgu-install-${stamp}-${command}-${i}.log`);
        }
        fs.writeFileSync(file, `mgu-install ${argv.join(' ')}\nstarted ${d.toISOString()}; Node ${process.version}, ` +
            `${os.platform()} ${os.release()} ${os.arch()}\n\n`, { mode: 0o600 });
        LOG.file = file;
    } catch (e) {
        return null;
    }
    [process.stdout, process.stderr].forEach((stream) => {
        const write = stream.write.bind(stream);
        stream.write = (chunk, ...rest) => {
            logLine(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
            return write(chunk, ...rest);
        };
    });
    try {
        fs.readdirSync(dir).filter((n) => /^mgu-install-\d{8}-\d{6}-.*\.log$/.test(n)).sort().reverse().slice(LOGS_KEPT)
            .forEach((n) => fs.rmSync(path.join(dir, n), { force: true }));
    } catch (e) {
        // an old log that cannot be removed stays
    }
    return LOG.file;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function say(line) {
    process.stdout.write(`${line}\n`);
}

/* A wait's length for its progress line: "30 s", "1 min", "1 min 30 s". */
function elapsed(ms) {
    const s = Math.round(ms / 30000) * 30;
    const m = Math.floor(s / 60);
    return m ? `${m} min${s % 60 ? ` ${s % 60} s` : ''}` : `${s} s`;
}

/* fn()'s result; while it runs, about every 30 s one line on stderr:
 * "<what> (<time so far>)". */
async function waiting(what, fn) {
    const start = Date.now();
    const tick = setInterval(() => process.stderr.write(`${what} (${elapsed(Date.now() - start)})\n`), PROGRESS_MS);
    try {
        return await fn();
    } finally {
        clearInterval(tick);
    }
}

function pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function compareVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i += 1) {
        if (pa[i] !== pb[i]) {
            return pa[i] < pb[i] ? -1 : 1;
        }
    }
    return 0;
}

/* ---- tar ------------------------------------------------------------------------- */

/* A gzipped ustar archive of entries { name, data, mode }, owner 0:0.
 * Uses fast level 1 compression since uploaded kits mostly carry
 * already-gzipped .tgz artifacts. */
function tgz(entries, mtime) {
    const blocks = [];
    entries.forEach((e) => {
        const name = Buffer.from(e.name);
        if (name.length > 100) {
            throw new Error(`tar: name over 100 bytes: ${e.name}`);
        }
        const h = Buffer.alloc(512);
        name.copy(h, 0);
        const num = (v, off, len) => h.write(`${v.toString(8).padStart(len - 1, '0')}\0`, off, len, 'ascii');
        num(e.mode & 0o7777, 100, 8);
        num(0, 108, 8);
        num(0, 116, 8);
        num(e.data.length, 124, 12);
        num(mtime, 136, 12);
        h.fill(' ', 148, 156);
        h.write('0', 156, 1, 'ascii');
        h.write('ustar\0', 257, 6, 'ascii');
        h.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (let i = 0; i < 512; i += 1) {
            sum += h[i];
        }
        h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
        blocks.push(h, e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
    });
    blocks.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(blocks), { level: 1 });
}

/* The regular files of gzipped tar bytes: [{ name, data, mode }] (ustar,
 * pax and GNU long names; "./" prefixes dropped). */
function untgz(buf, max) {
    const tar = zlib.gunzipSync(buf, { maxOutputLength: max || MAX_ARTIFACT });
    const out = [];
    const str = (b) => b.toString('utf8').replace(/\0.*$/s, '');
    let off = 0;
    let longName = null;
    while (off + 512 <= tar.length) {
        const h = tar.slice(off, off + 512);
        if (h.every((x) => x === 0)) {
            break;
        }
        const size = parseInt(str(h.slice(124, 136)).trim() || '0', 8);
        const type = String.fromCharCode(h[156] || 48);
        const data = tar.slice(off + 512, off + 512 + size);
        off += 512 + Math.ceil(size / 512) * 512;
        if (type === 'x') {
            const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
            longName = m ? m[1] : longName;
            continue;
        }
        if (type === 'L') {
            longName = str(data);
            continue;
        }
        const prefix = str(h.slice(345, 500));
        let name = longName || (prefix ? `${prefix}/${str(h.slice(0, 100))}` : str(h.slice(0, 100)));
        longName = null;
        name = name.replace(/^(\.\/)+/, '');
        if ((type === '0' || type === '\0') && name) {
            out.push({ name, data: Buffer.from(data), mode: parseInt(str(h.slice(100, 108)).trim() || '644', 8) });
        }
    }
    return out;
}

/* ---- downloads --------------------------------------------------------------------- */

/* https only; plain http to this machine for tests. */
function checkUrl(u) {
    const url = new URL(u);
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
        return url;
    }
    throw new Usage(`not an https URL: ${u}`);
}

/* A download that gets no data for this long fails, and one that fails for
 * the network or the server's sake is tried again, up to GET_TRIES in all. */
const GET_IDLE_MS = Number(process.env.MGU_INSTALL_GET_IDLE_MS || 30000);
const GET_TRIES = 3;
const GET_RETRY_MS = Number(process.env.MGU_INSTALL_GET_RETRY_MS || 3000);

/* GET url's body, at most max bytes. A token goes to the GitHub API host
 * only, never to a host a redirect leads to. */
async function get(url, opts = {}) {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await getOnce(url, opts);
        } catch (e) {
            if (!e.retry || attempt >= GET_TRIES) {
                throw e;
            }
            process.stderr.write(`${e.message}; trying again (${attempt + 1} of ${GET_TRIES})\n`);
            await pause(GET_RETRY_MS * attempt);
        }
    }
}

async function getOnce(url, { token, accept, max } = {}) {
    const apiHost = new URL(GITHUB_API).host;
    let u = checkUrl(url);
    for (let hop = 0; hop < 8; hop += 1) {
        const headers = { 'User-Agent': 'mgu-install', Accept: accept || '*/*' };
        if (token && u.host === apiHost) {
            headers.Authorization = `Bearer ${token}`;
        }
        const where = `${u.origin}${u.pathname}`;
        const abort = new AbortController();
        let timer = null;
        const idle = () => {
            clearTimeout(timer);
            timer = setTimeout(() => abort.abort(), GET_IDLE_MS);
        };
        const failed = (e) => Object.assign(new Error(`${where}: ${abort.signal.aborted ? `no answer for ${Math.round(GET_IDLE_MS / 1000)} s` :
            e.cause ? e.cause.message : e.message}`), { retry: true });
        idle();
        try {
            let res;
            try {
                res = await fetch(u, { headers, redirect: 'manual', signal: abort.signal });
            } catch (e) {
                throw failed(e);
            }
            if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
                abort.abort();
                u = checkUrl(new URL(res.headers.get('location'), u));
                continue;
            }
            if (!res.ok) {
                abort.abort();
                throw Object.assign(new Error(`${where}: HTTP ${res.status}`), { status: res.status, retry: res.status === 429 || res.status >= 500 });
            }
            const chunks = [];
            let total = 0;
            try {
                for await (const chunk of res.body) {
                    idle();
                    total += chunk.length;
                    if (total > (max || MAX_ARTIFACT)) {
                        abort.abort();
                        throw Object.assign(new Error(`${where}: more than ${max || MAX_ARTIFACT} bytes`), { final: true });
                    }
                    chunks.push(Buffer.from(chunk));
                }
            } catch (e) {
                throw e.final ? e : failed(e);
            }
            return Buffer.concat(chunks);
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error(`${url}: too many redirects`);
}

/* An artifact's bytes, checked against the size and sha256 its catalog
 * lists (or that the release asset states). */
function checked(name, data, size, hash) {
    if (data.length !== size) {
        throw new Error(`${name}: ${data.length} bytes, the source lists ${size}; not used`);
    }
    if (hash && sha256(data) !== hash) {
        throw new Error(`${name}: sha256 does not match the source's; not used`);
    }
    return data;
}

/* ---- tokens -------------------------------------------------------------------------- */

function readAll(stream) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(Buffer.from(c)));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });
}

/* The terminal to prompt at: stdin, or the terminal device when the
 * script itself came on stdin; null when there is none. */
function terminal() {
    if (process.stdin.isTTY) {
        return process.stdin;
    }
    if (!FROM_STDIN || process.platform === 'win32') {
        return null;
    }
    try {
        return new tty.ReadStream(fs.openSync('/dev/tty', 'r'));
    } catch (e) {
        return null;
    }
}

/* A line typed at the terminal, not echoed. */
function promptHidden(question, input) {
    return new Promise((resolve, reject) => {
        process.stderr.write(question);
        input.setRawMode(true);
        input.setEncoding('utf8');
        input.resume();
        let text = '';
        const end = (err) => {
            input.removeListener('data', onData);
            input.setRawMode(false);
            input.pause();
            if (input !== process.stdin) {
                input.destroy();
            }
            process.stderr.write(os.EOL);
            if (err) {
                reject(err);
            } else {
                resolve(text);
            }
        };
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') {
                    end(null);
                    return;
                }
                if (ch === '\u0003' || ch === '\u0004') {
                    end(new Usage('cancelled'));
                    return;
                }
                if (ch === '\u007f' || ch === '\b') {
                    text = text.slice(0, -1);
                } else if (ch >= ' ') {
                    text += ch;
                }
            }
        };
        input.on('data', onData);
    });
}

let stdinTaken = false;

/* A GitHub token: a hidden prompt at a terminal, else stdin (once). */
async function readToken(question, term = terminal()) {
    let text;
    if (term) {
        text = await promptHidden(question, term);
    } else if (FROM_STDIN) {
        throw new Usage('a token is needed and there is no terminal to type it at; run the downloaded file with node instead');
    } else if (!stdinTaken) {
        stdinTaken = true;
        text = (await readAll(process.stdin)).toString('utf8');
    } else {
        throw new Usage('a token is needed and stdin was read already; run it at a terminal');
    }
    text = text.trim();
    if (!TOKEN.test(text)) {
        throw new Usage(text ? 'a token is 1 to 512 printable characters without spaces' : 'no token given');
    }
    return text;
}

/* The GitHub CLI's token, when it is installed and signed in. */
function ghToken() {
    const r = cp.spawnSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const t = r.status === 0 ? String(r.stdout).trim() : '';
    return TOKEN.test(t) ? t : null;
}

/* ---- GitHub ---------------------------------------------------------------------------- */

/* A repo through the REST API, read with the first of: no token, the
 * given one, the GitHub CLI's, a prompted one, that reaches it. */
async function githubRepo(repo, given) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) {
        throw new Usage(`not a GitHub repository: ${repo}`);
    }
    const base = `${GITHUB_API.replace(/\/+$/, '')}/repos/${repo}`;
    const tries = [() => null, () => given || null, ghToken,
        () => {
            const term = terminal();
            return term ? readToken(`GitHub token for ${repo} (input hidden): `, term) : null;
        }];
    let token = null;
    let reached = false;
    let last = null;
    for (let i = 0; i < tries.length; i += 1) {
        const t = await tries[i]();
        if (i > 0 && !t) {
            continue;
        }
        try {
            await get(base, { token: t, accept: 'application/vnd.github+json', max: 1 << 20 });
            token = t;
            reached = true;
            break;
        } catch (e) {
            last = e;
            if (![401, 403, 404].includes(e.status)) {
                throw e;
            }
        }
    }
    if (!reached) {
        throw new Error(`${repo}: no access (${last && last.message}); give a token with access to it`);
    }
    const json = async (rel) => JSON.parse((await get(`${base}${rel}`, { token, accept: 'application/vnd.github+json', max: 8 << 20 })).toString('utf8'));
    const asset = (a, max) => get(a.url, { token, accept: 'application/octet-stream', max });
    return { repo, json, asset };
}

/* A GitHub repo's published components: its `catalog` release's
 * catalog.json, else the newest <id>@<x.y.z>.tgz (or .mgu) asset of each
 * id in its releases. [{ entry, fetch() }] */
async function githubComponents(gh) {
    let release = null;
    try {
        release = await gh.json('/releases/tags/catalog');
    } catch (e) {
        if (e.status !== 404) {
            throw e;
        }
    }
    if (release) {
        const a = (release.assets || []).find((x) => x.name === 'catalog.json');
        if (!a) {
            throw new Error(`${gh.repo}: the catalog release has no catalog.json`);
        }
        const catalog = parseCatalog((await gh.asset(a, 4 << 20)).toString('utf8'), `${gh.repo} catalog.json`);
        const icon = (ref) => {
            if (/^https:\/\//.test(ref)) {
                return get(ref, { max: ICON_MAX });
            }
            const x = (release.assets || []).find((y) => y.name === ref);
            return x ? gh.asset(x, ICON_MAX) : Promise.reject(new Error(`the catalog release has no ${ref}`));
        };
        return { commit: catalog.commit, components: catalog.components.map((entry) => ({
            entry, fetch: () => gh.asset({ url: entry.artifact.url }, entry.artifact.size)
                .then((d) => checked(entry.artifact.name, d, entry.artifact.size, entry.artifact.sha256)),
            icon: () => icon(entry.icon)
        })) };
    }
    const releases = await gh.json('/releases?per_page=100');
    const newest = new Map();
    let meta = null;
    (Array.isArray(releases) ? releases : []).filter((r) => r && !r.draft && !r.prerelease).forEach((r) => {
        (r.assets || []).forEach((a) => {
            if (a.name === 'mgu-store.json' && !meta) {
                meta = a;
            }
            const m = ASSET.exec(a.name || '');
            if (!m || !(a.size > 0)) {
                return;
            }
            const have = newest.get(m[1]);
            const cmp = have ? compareVersions(m[2], have.version) : 1;
            if (cmp > 0 || (cmp === 0 && m[3] === 'tgz' && have.ext !== 'tgz')) {
                newest.set(m[1], { id: m[1], version: m[2], ext: m[3], asset: a });
            }
        });
    });
    if (!newest.size) {
        throw new Error(`${gh.repo}: no catalog release and no <id>@<x.y.z>.tgz or .mgu in its releases`);
    }
    let titles = {};
    if (meta) {
        try {
            titles = JSON.parse((await gh.asset(meta, 1 << 20)).toString('utf8')).apps || {};
        } catch (e) { /* titles are optional */ }
    }
    return { commit: null, components: Array.from(newest.values()).sort((a, b) => (a.id < b.id ? -1 : 1)).map((n) => {
        const t = titles && typeof titles[n.id] === 'object' && titles[n.id] ? titles[n.id] : {};
        const entry = { id: n.id, kind: 'app', version: n.version,
            title: typeof t.title === 'string' ? t.title : n.id, description: typeof t.description === 'string' ? t.description : '',
            artifact: { name: `${n.id}@${n.version}.tgz`, size: n.asset.size, sha256: null }, uninstallable: true };
        return { entry, file: n.asset.name, fetch: () => gh.asset(n.asset, n.asset.size).then((d) => checked(n.asset.name, d, n.asset.size, null)) };
    }) };
}

/* Checks a catalog (schema 1 or 2, release/README.md) as the updater does. */
function parseCatalog(text, what) {
    let c;
    try {
        c = JSON.parse(text);
    } catch (e) {
        throw new Error(`${what} is not JSON`);
    }
    if (!c || (c.schema !== 1 && c.schema !== 2) || !Array.isArray(c.components)) {
        throw new Error(`${what}: schema is not 1 or 2`);
    }
    const seen = new Set();
    c.components.forEach((e) => {
        const a = e && e.artifact;
        if (!e || !ID.test(e.id) || !['app', 'tool'].includes(e.kind) || !SEMVER.test(e.version) || !a ||
            a.name !== `${e.id}@${e.version}.tgz` || !/^[0-9a-f]{64}$/.test(a.sha256) || !(a.size > 0) || seen.has(e.id)) {
            throw new Error(`${what}: entry ${e && e.id} is malformed`);
        }
        seen.add(e.id);
    });
    return { commit: typeof c.commit === 'string' ? c.commit : null, components: c.components };
}

/* ---- SSH ------------------------------------------------------------------------------- */

function shQuote(s) {
    return `'${String(s).split("'").join("'\\''")}'`;
}

let sshVersion = null;

/* OpenSSH 8.8 and newer leave ssh-rsa out, which the unit's sshd uses. */
function rsaOpts() {
    if (sshVersion === null) {
        const r = cp.spawnSync('ssh', ['-V'], { encoding: 'utf8', windowsHide: true });
        const m = /OpenSSH[^\d]*(\d+)\.(\d+)/.exec(`${r.stderr || ''}${r.stdout || ''}`);
        sshVersion = m ? Number(m[1]) + Number(m[2]) / 100 : 0;
    }
    return sshVersion >= 8.08 ? ['-o', 'HostKeyAlgorithms=+ssh-rsa', '-o', 'PubkeyAcceptedAlgorithms=+ssh-rsa'] : [];
}

/* The unit's host key is neither asked about nor kept: every car's hotspot
 * has the same address, and a unit's key can change. */
const HOST_KEY_OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR'];
/* A head unit that stops answering (it restarted, the cable came out)
 * ends the connection within about a minute, as does one that never answers. */
const ALIVE_OPTS = ['-o', 'ConnectTimeout=20', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];

/* ssh's arguments for one remote command: the owner's -o options first
 * (ssh takes the first value of an option). */
function sshArgs(o, remote) {
    const args = ['-p', String(o.port)].concat(o.bind ? ['-b', o.bind] : []);
    o.sshOpts.forEach((x) => args.push('-o', x));
    if (o.identity) {
        args.push('-i', o.identity, '-o', 'IdentitiesOnly=yes');
    }
    return args.concat(HOST_KEY_OPTS, ALIVE_OPTS, rsaOpts(), [`${o.user}@${o.host}`, remote]);
}

/* The ssh processes running, stopped with this one (stopOn). */
const sshRunning = new Set();

/* Runs remote on the unit; input on its stdin; capture: its stdout
 * returned; wait: the progress line's text while it takes long; lost:
 * a connection that fails or ends without the command's exit status
 * resolves as { status: 255 } instead of failing. What the unit prints
 * goes through this process, so the run's log has it. */
function ssh(o, remote, { input, capture, wait, lost } = {}) {
    return waiting(wait || 'still waiting for the head unit', () => new Promise((resolve, reject) => {
        const child = cp.spawn('ssh', sshArgs(o, remote), {
            windowsHide: true, stdio: [input !== undefined ? 'pipe' : 'inherit', 'pipe', 'pipe']
        });
        sshRunning.add(child);
        const out = [];
        const end = (err, value) => {
            sshRunning.delete(child);
            logLine(`[ssh: ${remote.length > 60 ? `${remote.slice(0, 60)}...` : remote}: ${err ? err.message : `exit ${value.status}`}]\n`);
            if (err) {
                reject(err);
            } else {
                resolve(value);
            }
        };
        child.stdout.on('data', (d) => (capture ? out.push(d) : process.stdout.write(d)));
        child.stderr.on('data', (d) => process.stderr.write(d));
        if (input !== undefined) {
            child.stdin.on('error', () => {});
            child.stdin.end(input);
        }
        child.on('error', (e) => end(new Error(e.code === 'ENOENT' ? 'no ssh command found; install the OpenSSH client' : `ssh: ${e.message}`)));
        child.on('close', (code) => (code === 255 && !lost ? end(new Error(`ssh to ${o.user}@${o.host}:${o.port} failed`)) :
            end(null, { status: code === null ? 1 : code, stdout: capture ? Buffer.concat(out).toString() : '' })));
    }));
}

/* ---- finding the head unit ------------------------------------------------------------- */

/* The SSH banner host:port serves (connecting from local when given);
 * false when host answers there without SSH (refuses the connection, or
 * closes it or greets otherwise); null when nothing answers. */
function sshBanner(host, port, local, timeout = 4000) {
    return new Promise((resolve) => {
        const s = net.connect(Object.assign({ host, port: Number(port), timeout }, local ? { localAddress: local } : {}));
        let got = Buffer.alloc(0);
        const done = (v) => {
            s.destroy();
            resolve(v);
        };
        s.on('data', (d) => {
            got = Buffer.concat([got, d]);
            const nl = got.indexOf(10);
            if (nl >= 0 || got.length >= 255) {
                const line = got.slice(0, nl >= 0 ? nl : got.length).toString('latin1').trim();
                done(line.startsWith('SSH-') ? line : false);
            }
        });
        s.on('timeout', () => done(null));
        s.on('error', (e) => done(e.code === 'ECONNREFUSED' ? false : null));
        s.on('end', () => done(false));
    });
}

/* The interfaces with a link-local (169.254.x.x) IPv4 address, the ENET
 * adapter among them: [{ name, address }]. */
function enetInterfaces(ifaces) {
    const out = [];
    Object.entries(ifaces || os.networkInterfaces()).forEach(([name, addrs]) => (addrs || []).forEach((a) => {
        if ((a.family === 'IPv4' || a.family === 4) && !a.internal && /^169\.254\./.test(a.address)) {
            out.push({ name, address: a.address });
        }
    }));
    return out;
}

/* One HSFZ diagnostic frame: length, control 0x0001, tester, head unit, UDS. */
function hsfzFrame(uds) {
    const h = Buffer.alloc(8);
    h.writeUInt32BE(2 + uds.length, 0);
    h.writeUInt16BE(0x0001, 4);
    h[6] = TESTER;
    h[7] = HEAD_UNIT;
    return Buffer.concat([h, uds]);
}

/* The complete HSFZ frames at the start of buf: { frames: [{ control,
 * payload }] (payload without the two address bytes), rest }. */
function hsfzFrames(buf) {
    const frames = [];
    let off = 0;
    while (buf.length - off >= 6 && buf.length - off >= 6 + buf.readUInt32BE(off)) {
        const len = buf.readUInt32BE(off);
        frames.push({ control: buf.readUInt16BE(off + 4), payload: buf.slice(off + 8, off + 6 + len) });
        off += 6 + len;
    }
    return { frames, rest: buf.slice(off) };
}

/* The head unit's address in a response to 22 17 2A (62 17 2A 00, then its
 * address, subnet mask and gateway, 4 bytes each), else null. */
function didAddress(uds) {
    return uds.length >= 8 && uds[0] === 0x62 && uds[1] === 0x17 && uds[2] === 0x2a ? Array.from(uds.slice(4, 8)).join('.') : null;
}

/* Whether ip can be a link-local host other than local: 169.254.1.0 to
 * 169.254.254.255 (RFC 3927; any last byte, .0 and .255 included). */
function linkLocalHost(ip, local) {
    const m = /^169\.254\.(\d{1,3})\.(\d{1,3})$/.exec(ip || '');
    return Boolean(m) && Number(m[1]) >= 1 && Number(m[1]) <= 254 && Number(m[2]) <= 255 && ip !== local;
}

/* The ENET gateway's address: HSFZ identification (00 00 00 00 00 11)
 * broadcast from local (from the gateway's port when it is free), answers
 * heard on that socket and on the gateway's port on all addresses (a
 * gateway may answer by broadcast); the first answer that is not the
 * request itself. null when nothing answers. */
const IDENT = Buffer.from([0, 0, 0, 0, 0, 0x11]);

function hsfzGateway(local, { to = ['169.254.255.255', '255.255.255.255'], port = HSFZ_IDENT_PORT, from = HSFZ_IDENT_PORT,
    listen = HSFZ_IDENT_PORT, timeout = 6000 } = {}) {
    const bind = (address, ports) => new Promise((resolve) => {
        const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        s.once('error', () => {
            s.close();
            resolve(ports.length > 1 ? bind(address, ports.slice(1)) : null);
        });
        s.bind({ address, port: ports[0] }, () => {
            s.removeAllListeners('error');
            s.on('error', () => {});
            resolve(s);
        });
    });
    return Promise.all([bind(local, [from, 0]), bind('0.0.0.0', [listen])]).then(([send, all]) => new Promise((resolve) => {
        const socks = [send, all].filter(Boolean);
        let tick = null;
        let timer = null;
        const done = (v) => {
            clearTimeout(timer);
            clearInterval(tick);
            socks.forEach((x) => x.close());
            resolve(v);
        };
        if (!send) {
            done(null);
            return;
        }
        socks.forEach((x) => x.on('message', (m, r) => {
            if (!m.equals(IDENT)) {
                socks.forEach((y) => y.removeAllListeners('message'));
                done(r.address);
            }
        }));
        const out = () => to.forEach((dst) => send.send(IDENT, port, dst, () => {}));
        send.setBroadcast(true);
        timer = setTimeout(() => done(null), timeout);
        tick = setInterval(out, 1000);
        out();
    }));
}

/* The head unit's address from the gateway: DID 22 17 2A, sent alone (no
 * session change, no routine). null on a negative, odd or missing answer. */
function hsfzHuAddress(gw, local, { port = HSFZ_DIAG_PORT, timeout = 8000 } = {}) {
    return new Promise((resolve) => {
        const s = net.connect(Object.assign({ host: gw, port, timeout }, local ? { localAddress: local } : {}));
        let buf = Buffer.alloc(0);
        const timer = setTimeout(() => done(null), timeout);
        function done(v) {
            clearTimeout(timer);
            s.destroy();
            resolve(v);
        }
        s.on('connect', () => s.write(hsfzFrame(Buffer.from([0x22, 0x17, 0x2a]))));
        s.on('data', (d) => {
            const r = hsfzFrames(Buffer.concat([buf, d]));
            buf = r.rest;
            for (const f of r.frames) {
                const p = f.payload;
                // acks (control 0x0002), empty frames and "response pending" (7F xx 78) are not the answer
                if (f.control !== 0x0001 || !p.length || (p.length >= 3 && p[0] === 0x7f && p[2] === 0x78)) {
                    continue;
                }
                done(didAddress(p));
                return;
            }
        });
        s.on('timeout', () => done(null));
        s.on('error', () => done(null));
        s.on('end', () => done(null));
    });
}

function readLast() {
    try {
        const ip = fs.readFileSync(LAST_ENET, 'utf8').trim();
        return /^169\.254\.\d+\.\d+$/.test(ip) ? ip : null;
    } catch (e) {
        return null;
    }
}

function saveLast(ip) {
    try {
        fs.mkdirSync(path.dirname(LAST_ENET), { recursive: true });
        fs.writeFileSync(LAST_ENET, `${ip}\n`);
    } catch (e) { /* only a hint for next time */ }
}

const NET = { banner: sshBanner, interfaces: () => enetInterfaces(), gateway: (local) => hsfzGateway(local),
    huAddress: (gw, local) => hsfzHuAddress(gw, local), last: readLast, save: saveLast, platform: process.platform };

/* Where the head unit's sshd answers: the hotspot; else, on each ENET
 * interface, the address the gateway reports, then the last one that
 * answered. { host, port, bind, via }; else { closed: <address> } when a
 * head unit was found without SSH (the hotspot's address answered
 * without it, or the gateway reported an address whose SSH does not
 * answer); else null. tried collects the ENET addresses asked. */
async function findUnit(d = NET, tried = []) {
    const [hhost, hport] = HOTSPOT.split(':');
    const hotspot = await d.banner(hhost, hport || '22', null);
    if (hotspot) {
        return { host: hhost, port: hport || '22', bind: null, via: `the car's hotspot (${hhost})` };
    }
    let closed = hotspot === false ? (hport ? `${hhost}:${hport}` : hhost) : null;
    const last = d.last();
    // one interface at a time: an answer on the gateway's port names the interface asked
    for (const i of d.interfaces()) {
        const gw = await d.gateway(i.address);
        const reported = gw ? await d.huAddress(gw, i.address) : null;
        const ip = linkLocalHost(reported, i.address) ? reported : null;
        for (const c of [ip, last].filter((x, k, a) => linkLocalHost(x, i.address) && a.indexOf(x) === k)) {
            if (!tried.includes(c)) {
                tried.push(c);
            }
            if (await d.banner(c, '22', i.address)) {
                d.save(c);
                return { host: c, port: '22', bind: i.address, via: `ENET on ${i.name} (head unit ${c}${c === ip ? '' : ', the last that answered'})` };
            }
        }
        closed = closed || ip;
    }
    return closed ? { closed } : null;
}

/* What to check when no head unit answered (tried: the ENET addresses asked). */
function notFound(d, tried = []) {
    const lines = ['no head unit answered SSH. Join the car\'s Wi-Fi hotspot or connect the ENET cable, with the car awake, ' +
        'and run it again;', 'for another route, give --host <address> (and --port).'];
    if (tried.length) {
        lines.push(`Tried over ENET: ${tried.join(', ')}.`);
    }
    const ifs = d.interfaces();
    if (d.platform === 'linux' && !ifs.length) {
        lines.push('On Linux the ENET adapter needs a link-local address: nmcli con mod <its connection> ipv4.method link-local, then reconnect it.');
    } else if (d.platform === 'linux' && ifs.length > 1) {
        lines.push(`Linux reaches only one of the link-local interfaces ${ifs.map((i) => i.name).join(', ')}: unplug the others, or give --host.`);
    }
    return lines.join('\n');
}

/* Sets the SSH target: as given, or the head unit findUnit finds; which
 * one on stderr (stdout may be token --list --json). */
async function reach(o, d = NET) {
    if (o.given) {
        o.host = o.host || HOTSPOT_IP;
        process.stderr.write(`connecting to ${o.host}:${o.port} as given\n`);
        return;
    }
    const tried = [];
    const u = await waiting('still looking for the head unit', () => findUnit(d, tried));
    if (!u) {
        throw new Error(notFound(d, tried));
    }
    if (u.closed) {
        throw new Error(`found the head unit at ${u.closed}, but its SSH is closed: enable root SSH first, then run this again` +
            (tried.length ? `\nTried over ENET: ${tried.join(', ')}. Another address can be given with --host <address>.` : ''));
    }
    // Windows' own OpenSSH (before 9.x) fails every connection made with -b
    // ("Invalid argument"); there the link-local route picks the adapter.
    Object.assign(o, { host: u.host, port: u.port, bind: d.platform === 'win32' ? null : u.bind });
    process.stderr.write(`connecting over ${u.via}\n`);
}

/* ---- root's SSH key -------------------------------------------------------------------- */

/* Whether the unit lets this computer in with key (ssh's own keys when
 * null), by key only (a key's passphrase and a jump host's password are
 * still asked): { ok: true }; ok false when it refuses the key, null when
 * ssh fails otherwise; said: what ssh printed. */
function signsIn(o, key) {
    return new Promise((resolve) => {
        const child = cp.spawn('ssh', sshArgs(Object.assign({}, o, { identity: key, sshOpts: o.sshOpts.concat('PreferredAuthentications=publickey') }), 'true'),
            { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        sshRunning.add(child);
        const err = [];
        const end = (code) => {
            sshRunning.delete(child);
            const said = Buffer.concat(err).toString().trim();
            logLine(`[ssh sign-in${key ? ` with ${key}` : ''}: exit ${code}]\n${said ? `${said}\n` : ''}`);
            resolve({ ok: code === 0 ? true : /Permission denied/.test(said) ? false : null, said });
        };
        child.stderr.on('data', (d) => err.push(d));
        child.on('error', () => end(null));
        child.on('close', end);
    });
}

function isPrivateKey(file) {
    let fd = null;
    try {
        fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(100);
        return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(head.toString('latin1', 0, fs.readSync(fd, head, 0, head.length, 0)));
    } catch (e) {
        return false;
    } finally {
        if (fd !== null) {
            fs.closeSync(fd);
        }
    }
}

function subfolders(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
    } catch (e) {
        return [];
    }
}

/* The private keys at picked: picked itself when it is one; else the key
 * the SSH root tool (idrive7-8-ssh-root) keeps for each car,
 * data/enrollments/<VIN>/id_rsa in its folder, looked for in the folder
 * picked (or holding the file picked), the folders in it, and the four
 * folders above it. */
function keysAt(picked) {
    let stat;
    try {
        stat = fs.statSync(picked);
    } catch (e) {
        return [];
    }
    if (stat.isFile() && isPrivateKey(picked)) {
        return [picked];
    }
    const dir = stat.isDirectory() ? picked : path.dirname(picked);
    const dirs = [dir].concat(subfolders(dir));
    for (let d = dir, i = 0; i < 4 && path.dirname(d) !== d; i += 1) {
        d = path.dirname(d);
        dirs.push(d);
    }
    const keys = [];
    dirs.forEach((d) => subfolders(path.join(d, 'data', 'enrollments')).forEach((car) => {
        const key = path.join(car, 'id_rsa');
        if (!keys.includes(key) && isPrivateKey(key)) {
            keys.push(key);
        }
    }));
    return keys;
}

/* A path as a terminal pastes a file dragged onto it: in quotes, with
 * backslash-escaped characters (macOS), or as a file:// URL. */
function droppedPath(text) {
    let p = text.trim();
    if (/^file:\/\//.test(p)) {
        try {
            return require('url').fileURLToPath(p);
        } catch (e) {
            return p;
        }
    }
    if (/^(['"]).*\1$/.test(p)) {
        p = p.slice(1, -1);
    } else if (process.platform !== 'win32') {
        p = p.replace(/\\(.)/g, '$1');
    }
    return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/* Windows' file dialog, in front of the console window, opening in Downloads. */
const PICK_FILE = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; " +
    '$d = New-Object System.Windows.Forms.OpenFileDialog; ' +
    "$d.Title = 'Select the SSH root tool (MGU-SSH.exe) or its id_rsa key'; " +
    "$d.InitialDirectory = Join-Path $HOME 'Downloads'; " +
    '$w = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }; ' +
    "if ($d.ShowDialog($w) -eq 'OK') { [Console]::Out.Write($d.FileName) }";

/* The file or folder the owner picks: Windows' file dialog, else a path
 * dragged onto the terminal. '' when they pick nothing. */
async function pickKey() {
    if (process.platform === 'win32') {
        // no windowsHide: a hidden start hides the first window shown, the dialog;
        // stdin ended, as PowerShell can wait for its end before it exits
        const picked = await new Promise((resolve) => cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', PICK_FILE],
            { encoding: 'utf8' }, (e, out) => resolve(e ? null : out.trim())).stdin.end());
        if (picked !== null) {
            return picked;
        }
    }
    const term = terminal();
    return term ? droppedPath(await promptLine('Drag the SSH root tool\'s folder or its id_rsa key here and press Enter: ', term)) : '';
}

/* Without a key that works, at a terminal: when the unit refuses this
 * computer's own keys (or --identity names no file), asks for the SSH root
 * tool or root's key and signs in with the key found there. */
async function chooseKey(o) {
    // ~ as ssh reads it in -i
    if (o.identity && fs.existsSync(o.identity.replace(/^~(?=$|[\\/])/, os.homedir()))) {
        return;
    }
    const term = terminal();
    if (!term) {
        return;
    }
    if (term !== process.stdin) {
        term.destroy();
    }
    // stdout may be token --list --json
    const tell = (line) => process.stderr.write(`${line}\n`);
    if (o.identity) {
        tell(`no file at ${o.identity}`);
        o.identity = null;
    } else if ((await signsIn(o, null)).ok !== false) {
        return;
    }
    tell('The head unit needs root\'s SSH key. Select the SSH root tool (idrive7-8-ssh-root) or the id_rsa key it saved.');
    for (;;) {
        const picked = await pickKey();
        if (!picked) {
            throw new Error('no SSH key selected; give root\'s key with --identity <key file>');
        }
        const keys = keysAt(picked);
        if (!keys.length) {
            tell(`no SSH key at ${picked}: run Flash + Enable in the SSH root tool first, then select it again.`);
            continue;
        }
        for (const key of keys) {
            const r = await signsIn(o, key);
            if (r.ok) {
                o.identity = key;
                tell(`signing in with ${key}; next time add --identity "${key}"`);
                return;
            }
            // what ssh said beside the refusal names a key it would not use (its file's permissions)
            const why = r.said.split('\n').filter((l) => l.trim() && !/Permission denied/.test(l)).join('\n');
            tell(r.ok === false ? `the head unit refused ${key}${why ? `:\n${why}` : ''}` : `could not sign in with ${key}: ${r.said}`);
        }
    }
}

/* ---- first-install ---------------------------------------------------------------------- */

/* On the unit, the deploy tool's lock ("<pid> <boot id>") read into $P and
 * $I and this start's boot id into $B; LOCK_HELD is true while a deploy
 * tool run of this boot holds it. Remote commands carry no double quote or
 * backslash: Windows passes them through its own quoting. */
const LOCK_READ = 'set -f; L=/var/opt/mgu-deploy/lock; B=; { read B _ < /proc/sys/kernel/random/boot_id; } 2>/dev/null || :; ' +
    'P=; I=; { read P I _ < $L; } 2>/dev/null || :; ';
const LOCK_HELD = 'if [ x$B != x ] && [ x$I = x$B ]; then case $P in \'\'|*[!0-9]*) false;; *) kill -0 $P 2>/dev/null;; esac; else false; fi';
/* The head unit's restart, as the Store's Restart head unit makes it
 * (native/mgu-updater/updater.conf, reboot): the Node State Manager's
 * normal restart, this start's boot id in the deploy tool's
 * restart-requested first, so its safe mode never counts it as a failed
 * start (deploy/README.md, "Safe mode"). Refused (exit 3) while a deploy
 * tool run of this boot holds its lock ("<pid> <boot id>"). nsm_control
 * exits 0 on a refusal too, printing "[Error. <why>]". */
const RESTART = LOCK_READ + `${LOCK_HELD} && exit 3; ` +
    'R=/var/opt/mgu-deploy/restart-requested; ' +
    '[ -d /var/opt/mgu-deploy ] && [ x$B != x ] && echo $B > $R.tmp.$$ && mv -f $R.tmp.$$ $R; ' +
    '/usr/bin/nsm_control --requestRestart 7 --normal 2>&1';

/* A line typed at the terminal, which echoes it. */
function promptLine(question, input) {
    return new Promise((resolve) => {
        process.stderr.write(question);
        const rl = require('readline').createInterface({ input, terminal: false });
        let answer = '';
        rl.on('line', (line) => {
            answer = line;
            rl.close();
        });
        rl.on('close', () => {
            if (input !== process.stdin) {
                input.destroy();
            }
            resolve(answer);
        });
    });
}

/* Shared contract with bimmer-remote's tools/mgu_root/hu_ip.py: the HU's
 * primary SSH IP is DID 22 17 2A on logical address 0x63, no retry storm
 * on no answer. hsfzHuAddress above is this installer's side of the same
 * contract. huIpLookup is a thin named re-export so external callers (and
 * the bench harness) can refer to the same function by its shared name.
 * On no answer this returns null; callers decide whether to retry. */
async function huIpLookup(gw, local, opts = {}) {
    return hsfzHuAddress(gw, local, opts);
}

/* ECUReset hard (UDS 0x11 subfunction 0x01) over HSFZ to HU at 0x63. On a
 * positive response (51 01 ...) returns true; on no answer or any negative
 * response returns false. Does not retry. The unit will drop the TCP
 * session as part of the reset, which is normal. */
async function hsfzEcuReset(gw, local, { port = HSFZ_DIAG_PORT, timeout = 8000 } = {}) {
    return new Promise((resolve) => {
        const s = net.connect(Object.assign({ host: gw, port, timeout }, local ? { localAddress: local } : {}));
        let buf = Buffer.alloc(0);
        let settled = false;
        const timer = setTimeout(() => done(false), timeout);
        function done(v) {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            s.destroy();
            resolve(v);
        }
        s.on('error', () => done(false));
        s.on('close', () => done(false));
        s.on('connect', () => s.write(hsfzFrame(Buffer.from([0x11, 0x01]))));
        s.on('data', (d) => {
            const r = hsfzFrames(Buffer.concat([buf, d]));
            buf = r.rest;
            for (const f of r.frames) {
                const p = f.payload;
                if (f.control !== 0x0001 || !p.length) continue;
                if (p.length >= 3 && p[0] === 0x7f && p[2] === 0x78) continue; // response pending
                done(p[0] === 0x51 && p[1] === 0x01);
                return;
            }
        });
    });
}

/* Wait for the HU to answer 22 17 2A again, re-probing every interval.
 * Mirrors the upstream post-flash wait in mgu7/ (one probe at a time, no
 * flood). Returns the IP it answered with, or null on timeout. */
async function waitHuAnswersAgain(gw, local, { totalMs = 120000, intervalMs = 5000 } = {}) {
    const start = Date.now();
    while (Date.now() - start < totalMs) {
        const ip = await hsfzHuAddress(gw, local, { timeout: Math.max(500, Math.min(4000, intervalMs - 500)) });
        if (ip) return ip;
        await pause(intervalMs);
    }
    return null;
}

/* Restart the head unit over UDS: ECUReset hard (11 01) via HSFZ, then
 * wait for it to answer 22 17 2A again. Preferred over the SSH + NSM
 * path: it does not need an SSH session to the unit (works during a
 * fresh flash cycle) and matches the upstream mgu7 post-flash wait.
 *
 * Returns { ok, ip, reason }. On ok=true, ip is the HU's primary IP
 * once it answered again. Honours o.noRestart (returns ok=true with
 * reason='skipped'). */
async function restartViaUds(o) {
    if (o && o.noRestart) {
        return { ok: true, ip: null, reason: 'skipped' };
    }
    const gw = o && o.unit && o.unit.gw;
    const local = o && o.unit && o.unit.local;
    if (!gw) {
        return { ok: false, ip: null, reason: 'no cached ENET gateway; discover first' };
    }
    const sent = await hsfzEcuReset(gw, local);
    if (!sent) {
        return { ok: false, ip: null, reason: 'HU did not accept 11 01 ECUReset' };
    }
    const ip = await waitHuAnswersAgain(gw, local);
    if (!ip) {
        return { ok: false, ip: null, reason: 'HU did not answer 22 17 2A again within the wait window' };
    }
    return { ok: true, ip, reason: 'uds' };
}

/* Asks whether to restart the head unit now, at a terminal only; on yes
 * restarts it. Its exit status. */
async function offerRestart(o, later = 'restart it from the Store') {
    const term = o.noRestartPrompt || process.env.CI ? null : terminal();
    if (!term || !/^y(es)?$/i.test((await promptLine('Restart the head unit now? [y/N] ', term)).trim())) {
        return 0;
    }
    const r = await ssh(o, RESTART, { input: Buffer.alloc(0), capture: true });
    const refused = /\[Error\.\s*([^\]]*)\]/.exec(r.stdout);
    if (r.status === 3) {
        say(`An install is running on the head unit: ${later} once it is done.`);
        return 1;
    }
    if (r.status !== 0 || refused) {
        say(`The head unit did not take the restart${refused ? `: ${refused[1].trim()}` : ''}. ${later[0].toUpperCase()}${later.slice(1)}.`);
        return 1;
    }
    say('Restarting the head unit.');
    return 0;
}

/* Read-only, on the unit: what holds an install running, when something
 * does: the pid of a deploy tool run of this boot that holds its lock, else
 * "slot" while a first-install's kit holds its slot in /run (from its upload
 * to the end of its run.sh, the gaps between deploy tool runs included);
 * then the boot id. */
const RUN_HELD = LOCK_READ + `{ ${LOCK_HELD} && echo $P; } || { [ -d /run/mgu-first-install ] && echo slot; }; echo $B`;
/* how long first-install waits for an earlier install still running on the
 * unit (as long as the deploy tool waits for its own lock), and for the unit
 * to answer again when it does not */
const EARLIER_RUN_MS = Number(process.env.MGU_INSTALL_EARLIER_RUN_MS || 60 * 60000);
const ANSWER_AGAIN_MS = Number(process.env.MGU_INSTALL_ANSWER_AGAIN_MS || 3 * 60000);
const POLL_MS = Number(process.env.MGU_INSTALL_POLL_MS || 10000);

/* { pid, boot } from RUN_HELD's output (pid: the lock holder's, or "slot"); null when the unit did not answer. */
async function runHeld(o) {
    const r = await ssh(o, RUN_HELD, { input: Buffer.alloc(0), capture: true, lost: true });
    if (r.status !== 0) {
        return null;
    }
    const lines = r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    return { pid: lines.length > 1 ? lines[0] : null, boot: lines[lines.length - 1] || null };
}

/* Waits while an earlier install (another first-install, the Store's
 * updater) runs on the unit (RUN_HELD), saying so. The boot
 * id once it is free; false when it is still running after EARLIER_RUN_MS
 * or the unit stopped answering, said. */
async function waitForEarlierRun(o) {
    const start = Date.now();
    let held = await runHeld(o);
    if (held && held.pid) {
        say('An earlier install is still running on the head unit; waiting for it to finish.');
        held = await waiting('still waiting for the earlier install to finish', async () => {
            let silentSince = null;
            while (Date.now() - start < EARLIER_RUN_MS) {
                await pause(POLL_MS);
                const now = await runHeld(o);
                if (now) {
                    held = now;
                    silentSince = null;
                    if (!held.pid) {
                        break;
                    }
                } else if (silentSince === null) {
                    silentSince = Date.now();
                } else if (Date.now() - silentSince >= ANSWER_AGAIN_MS) {
                    return null;
                }
            }
            return held;
        });
    }
    if (!held) {
        say('The head unit stopped answering. Check that it starts normally and is still connected, then run the same command again.');
        return false;
    }
    if (held.pid) {
        say(`An earlier install has been running on the head unit for over ${elapsed(EARLIER_RUN_MS)}. ` +
            'Restart the head unit, then run the same command again.');
        return false;
    }
    return held.boot || '';
}

/* After the connection to the unit was lost during an install: waits up to
 * ANSWER_AGAIN_MS for the unit to answer, then says whether it restarted
 * (its boot id is not boot), still installs by itself (RUN_HELD names an
 * install running), may not have finished, or does not answer. Exit
 * status 1. */
async function lostDuringInstall(o, boot) {
    say('The connection to the head unit was lost during the install.');
    const start = Date.now();
    const now = await waiting('waiting for the head unit to answer again', async () => {
        for (;;) {
            const r = await runHeld(o);
            if (r && r.boot) {
                return r;
            }
            if (Date.now() - start >= ANSWER_AGAIN_MS) {
                return null;
            }
            await pause(POLL_MS);
        }
    });
    if (now === null) {
        say(`The head unit has not answered for ${elapsed(ANSWER_AGAIN_MS)}. Check that it starts normally and is still connected, ` +
            'then run the same command again.');
    } else if (boot && now.boot !== boot) {
        say('The head unit restarted during the install. Check that it starts normally, then run the same command again to finish.');
    } else if (now.pid) {
        say('The install continues on the head unit by itself. Run the same command again to finish setup; it waits for that install first.');
    } else {
        say('The install on the head unit may not have finished. Run the same command again to finish setup.');
    }
    return 1;
}

/* The optional components first-install puts on too, unless told not to:
 * each one's flag and the unit that runs it. */
const WITH = [
    { id: 'mgu-render', skip: 'noRenderer', unit: 'mgu-render.socket' },
    { id: 'mgu-uplink', skip: 'noUplink', unit: 'mgu-uplink.service' }
];

/* On the unit, in the staging folder: the release's deploy tool installs
 * every artifact (itself among them; newer installed ones kept), leaving
 * WITH's tools, installed after, to their own install, and seeds the
 * updater's sources when it has none; then each of WITH on its own, so
 * one it refuses (exit 2) is left out and the
 * rest stays; one that fails fails the run. */
const RUN_SH = `set -e
S=$(cd "$(dirname "$0")" && pwd)
set --
for f in "$S"/artifacts/*.tgz; do set -- "$@" --artifact "$f"; done
for f in "$S"/with/*.tgz; do [ -e "$f" ] && set -- "$@" --leave "$(basename "$f" | sed 's/@.*//')"; done
sh "$S/mgu-deploy.sh" install "$@" --skip-older --yes
sh "$S/mgu-deploy.sh" updater-sources < "$S/sources.json"
for f in "$S"/with/*.tgz; do
    [ -e "$f" ] || continue
    sh "$S/mgu-deploy.sh" install --artifact "$f" --skip-older --yes || { st=$?; [ $st -eq 2 ] || exit $st; echo "first-install: $(basename "$f") left out" >&2; }
done
`;

/* Read-only, on the unit: oapcontroller starts no app manager when the
 * head unit's coding (/dev/shm/rawcodingdata, 0x1030 bytes; status flags in
 * byte 0x28: 0x08 header valid, 0x02 and 0x04 default values) is not valid
 * or is the default values. Prints "invalid" or "default" when the coding
 * says so and no app manager (node running MainApp's src/main.js) runs, else
 * "ok". One line with no double quote or backslash: Windows passes the
 * remote command through its own quoting. */
const CODING_CHECK = '/usr/bin/node -e \'var fs = require(`fs`), b = null, f, why = null, nul = String.fromCharCode(0);' +
    ' try { b = fs.readFileSync(`/dev/shm/rawcodingdata`); } catch (e) {}' +
    ' if (b && b.length === 0x1030) { f = b[0x28]; why = !(f & 8) ? `invalid` : f & 6 ? `default` : null; }' +
    ' var manager = why && fs.readdirSync(`/proc`).some(function (p) {' +
    ' var a; try { a = fs.readFileSync(`/proc/` + p + `/cmdline`, `utf8`).split(nul); } catch (e) { return false; }' +
    ' return (a[0] === `node` || a[0].slice(-5) === `/node`) && a.slice(1).some(function (s) {' +
    ' return [`oap-mainapp/src/main.js`, `oap-mainapp/src/main.bundle.js`, `oap-mainapp21/src/main.js`, `oap-mainapp21/src/main.bundle.js`]' +
    '.some(function (m) { return s.slice(-m.length - 1) === `/` + m; }); }); });' +
    ' console.log(why && !manager ? why : `ok`);\'';

const CODING_MISSING = {
    default: 'it holds default values',
    invalid: 'it is not valid'
};

/* Stops (exit 2) before anything reaches the unit when its coding keeps
 * MainApp from starting; a check that cannot run lets the install go on. */
async function checkCoding(o) {
    const r = await ssh(o, CODING_CHECK, { input: Buffer.alloc(0), capture: true });
    const why = r.status === 0 ? CODING_MISSING[r.stdout.trim()] : null;
    if (why) {
        say(`The head unit's coding is missing: ${why}. This often happens after enabling SSH or flashing. ` +
            'Restore the head unit\'s coding from a backup (BimmerCode, E-Sys or ISTA) or have HU_MGU coded to the car, ' +
            'restart the head unit, then run the install again.');
    }
    return !why;
}

/* The deploy tool's own files, from its published artifact: component.json
 * (its manifest) and files/<path>, each checked against the manifest. */
function deployToolFiles(artifact) {
    const members = new Map(untgz(artifact).map((m) => [m.name, m]));
    const c = JSON.parse(members.get('component.json').data.toString('utf8'));
    if (c.id !== 'mgu-deploy' || !Array.isArray(c.files)) {
        throw new Error('the mgu-deploy artifact has no deploy tool manifest');
    }
    return c.files.map((f) => {
        const m = members.get(`files/${f.path}`);
        if (!m || sha256(m.data) !== f.sha256 || f.path.includes('/')) {
            throw new Error(`the mgu-deploy artifact's ${f.path} does not match its manifest`);
        }
        return { name: f.path, data: m.data, mode: parseInt(f.mode, 8) };
    }).concat([{ name: 'component.json', data: members.get('component.json').data, mode: 0o644 }]);
}

/* first-install --from: a folder usb-repo wrote (<folder>/mgu-repo/mgu-store). */
function fromFolder(dir) {
    const d = path.resolve(dir);
    if (!fs.existsSync(path.join(d, 'catalog.json'))) {
        const inner = path.join(d, 'mgu-repo', 'mgu-store');
        throw new Usage(fs.existsSync(path.join(inner, 'catalog.json')) ? `--from: no catalog.json in ${d}; use --from ${inner}` :
            `--from: no catalog.json in ${d}; give the folder usb-repo wrote, <folder>/mgu-repo/mgu-store`);
    }
    return d;
}

/* Staging precedes the deploy lock. The installer holds a separate slot
 * in /run through extraction and installation. The slot expires on reboot
 * even if power goes off. Neither cleanup relies on the PC staying up. */
function kitUpload(entries, stage, install, listingMarker) {
    const bytes = entries.reduce((sum, e) => sum + e.data.length + 4096, 0);
    // Allow for the extracted packages in staging and in their final locations.
    const expanded = install ? entries.filter((e) => e.name.endsWith('.tgz')).reduce((n, e) =>
        n + zlib.gunzipSync(e.data, { maxOutputLength: MAX_ARTIFACT }).length, 0) : 0;
    const mib = Math.ceil((bytes + 2 * expanded) / 1048576) + (install ? 512 : 8);
    const mounted = 'stop() { echo $* >&2; exit 2; }; ' +
        'grep -q \' /var/opt [^ ]* rw[, ]\' /proc/mounts || stop /var/opt is not mounted writable; ';
    const guard = 'set -f; ' +
        'set -- $(stat -f -c \'%a %s %d\' /var/opt); ' +
        'case $1$2$3 in *[!0-9]*) stop Cannot measure /var/opt;; esac; ' +
        '[ $# = 3 ] && [ $2 -gt 0 ] || stop Cannot measure /var/opt; ' +
        'M=$(($1 * $2 / 1048576)); ' +
        `[ $M -ge ${mib} ] || stop /var/opt has $M MiB available, ${mib} MiB required including reserve; ` +
        '[ $3 -ge 2048 ] || stop /var/opt has only $3 free inodes; ';
    const lock = 'B=; read B _ < /proc/sys/kernel/random/boot_id || stop Cannot read boot id; ' +
        'P=; I=; { read P I _ < /var/opt/mgu-deploy/lock; } 2>/dev/null || :; ' +
        'case $P in \'\'|*[!0-9]*) ;; *) if [ x$I = x$B ] && kill -0 $P 2>/dev/null; then stop Another deployment is running; fi;; esac; ' +
        'mkdir -m 700 /run/mgu-first-install || stop Another installation may still be running; ' +
        'trap \'rmdir /run/mgu-first-install\' EXIT; trap \'exit 1\' HUP INT TERM; ' +
        'for D in /var/opt/mgu-deploy-kit-[0-9]*; do ' +
        'case ${D#/var/opt/mgu-deploy-kit-} in *[!0-9]*) continue;; esac; ' +
        '[ -d $D ] && [ ! -L $D ] && [ -f $D/.install-boot ] && [ ! -L $D/.install-boot ] || continue; ' +
        'if [ ! -s $D/.install-boot ] || { read I < $D/.install-boot && [ x$I != x$B ]; }; then rm -rf $D; fi; done; ';
    const release = install ? '; rmdir /run/mgu-first-install' : '';
    return mounted + (install ? lock : '') + guard +
        `K=${shQuote(stage)}; umask 022; mkdir -m 700 $K || exit 1; ` +
        `trap 'rm -rf $K${release}' EXIT; trap 'exit 1' HUP INT TERM; ` +
        (install ? 'echo $B > $K/.install-boot || exit 1; ' : '') +
        (listingMarker ? `touch $K/${listingMarker} || exit 1; ` : '') +
        'tar -xzf - -C $K || exit 1; ' +
        (listingMarker ? 'sh $K/mgu-deploy.sh remove-all --json 2>/dev/null || exit 1; ' : '') +
        (install ? 'sh $K/run.sh' : 'trap - EXIT');
}

function kitPath() {
    return `/var/opt/mgu-deploy-kit-${crypto.randomInt(1000000000, 1000000000000)}`;
}

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    async function worker() {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i], i);
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

async function firstInstall(o) {
    // --from: its catalog is read first, so a missing or bad one stops before the token prompt and the unit search
    const from = o.from ? fromFolder(o.from) : null;
    const local = from ? dirComponents(from) : null;
    const label = from || STORE_REPO;
    const token = o.token ? await readToken('GitHub token for the updater (input hidden): ') : null;
    await reach(o);
    await chooseKey(o);
    if (!(await checkCoding(o))) {
        return 2;
    }
    const { components } = local || await githubComponents(await githubRepo(STORE_REPO, token));
    const wanted = WITH.filter((w) => !o[w.skip]);
    const chosen = components.filter((c) => !c.entry.optional || wanted.some((w) => w.id === c.entry.id));
    const withs = wanted.filter((w) => chosen.some((c) => c.entry.id === w.id));
    wanted.filter((w) => withs.indexOf(w) < 0).forEach((w) => say(`${label}: the catalog has no ${w.id}; installing without it`));
    if (!chosen.some((c) => c.entry.id === 'mgu-deploy')) {
        throw new Error(`${label}: the catalog has no mgu-deploy`);
    }
    const artifacts = await waiting('still downloading', () => mapLimit(chosen, 4, async (c) => {
        const data = await c.fetch();
        say(`  ${sha256(data)}  ${c.entry.artifact.name}`);
        return { entry: c.entry, data };
    }));
    const deploy = artifacts.find((a) => a.entry.id === 'mgu-deploy');
    const entries = deployToolFiles(deploy.data)
        .concat(artifacts.map((a) => ({ name: `${withs.some((w) => w.id === a.entry.id) ? 'with' : 'artifacts'}/${a.entry.artifact.name}`,
            data: a.data, mode: 0o644 })))
        .concat([{ name: 'run.sh', data: Buffer.from(RUN_SH), mode: 0o755 },
            { name: 'sources.json', data: Buffer.from(`${JSON.stringify(SOURCES, null, 2)}\n`), mode: 0o644 }]);
    const boot = await waitForEarlierRun(o);
    if (boot === false) {
        return 1;
    }
    say(`installing on ${o.host}:${o.port}`);
    const run = await ssh(o, kitUpload(entries, kitPath(), true),
        { input: tgz(entries, Math.floor(Date.now() / 1000)), wait: 'the head unit is still installing', lost: true });
    if (run.status === 255) {
        return lostDuringInstall(o, boot);
    }
    if (run.status !== 0) {
        say(`first-install: the install on the unit ended with status ${run.status}`);
        return run.status === 2 ? 2 : 1;
    }
    if (token) {
        const t = await addToken(o, token);
        if (t !== 0) {
            return t;
        }
    }
    const services = [{ id: 'mgu-updater', unit: 'mgu-updater.service' }].concat(withs);
    // which services run on stdout (absent: not installed), then the status as JSON
    const st = await ssh(o, services.map((s) =>
        `if [ -e /var/opt/${s.id}/current ]; then systemctl is-active ${s.unit} 2>/dev/null || true; else echo absent; fi`)
        .concat([`sh ${DEPLOY} status --json 2>/dev/null | tail -n 1`]).join('; '), { capture: true });
    const lines = st.stdout.split('\n');
    const tiles = tilesShow(lines[services.length]);
    const running = services.every((s, i) => ['active', 'absent'].indexOf((lines[i] || '').trim()) >= 0);
    if (tiles.why) {
        say(`The Store's tile cannot show: ${tiles.why}`);
        if (running) {
            return 1;
        }
    } else if (tiles.shown && running) {
        say('Setup is done: the Store installs and updates everything from here on.');
        return 0;
    }
    say('Restart the head unit to finish setup.');
    if (o.noRestart) {
        say('Restart skipped (--no-restart). The Store finishes setting up at the next head-unit restart.');
        return 0;
    }
    /* Default: UDS 11 01 ECUReset via HSFZ, then wait for the HU to
     * answer 22 17 2A again. This matches the upstream mgu7/ post-flash
     * wait and does not depend on the install's SSH session surviving.
     * If the UDS path cannot run (no ENET cache) or fails, fall back to
     * the terminal prompt + NSM restart over SSH. */
    const r = await restartViaUds(o);
    if (r.ok) {
        if (r.reason === 'skipped') return 0;
        say(`Head unit restarted and answered at ${r.ip}.`);
        return 0;
    }
    say(`UDS restart did not complete (${r.reason}); falling back to the terminal restart prompt.`);
    return offerRestart(o);
}

/* From the deploy tool's status --json, whether our apps' tiles show on an
 * iDrive 7 unit: they do once the running app manager runs the fallback
 * copy, and a restart brings that while the fallback is on. why: the
 * deploy tool's reason it could not turn the fallback on. A status
 * without manager_runs_copy (an older deploy tool, no status), no app
 * listed, or the retired installer's leftovers (which list the apps
 * themselves) count as shown. On iDrive 8 the Store and every app listed
 * in custom_apps.json show once the status reports their tiles visible
 * (from the provisioning MainApp-21 gets, or the sections the running
 * MainApp-21's fallback filled); a Store not yet registered does not.
 * why: the deploy tool's reason the fallback is off (live_installs). A
 * status without listed_by_manager (an older deploy tool) counts as
 * shown. */
function tilesShow(line) {
    let s = null;
    try {
        s = JSON.parse(line);
    } catch (e) {
        return { shown: true };
    }
    const fb = s && s.fallback;
    if (fb && (s.unit || {}).hmi === 'ID8' && 'listed_by_manager' in fb) {
        const apps = (s.components || []).filter((c) => c.kind === 'app');
        const ours = ['robertn_store'].concat(fb.apps || []);
        const shown = ours.every((id, i) => (i > 0 && !apps.some((c) => c.id === id)) ||
            apps.some((c) => c.id === id && c.tile_visible === true));
        const off = !shown && !fb.active && /^off: /.test((s.live_installs || {}).reason || '') ? s.live_installs.reason.slice(5) : null;
        return off ? { shown, why: off } : { shown };
    }
    if (!fb || !('manager_runs_copy' in fb) || (s.unit || {}).hmi === 'ID8' || !(fb.apps || []).length ||
        (s.retired_leftovers || []).length) {
        return { shown: true };
    }
    if (fb.manager_runs_copy === true) {
        return { shown: true };
    }
    return fb.refused ? { shown: false, why: fb.refused } : { shown: false };
}

/* ---- token -------------------------------------------------------------------------------- */

/* Adds a token through the deploy tool (on stdin); a running updater reads
 * its sources again with it. */
async function addToken(o, token) {
    const r = await ssh(o, `sh ${DEPLOY} updater-token && if systemctl is-active mgu-updater.service >/dev/null 2>&1; then ` +
        `{ /usr/bin/node ${UPDATER_JS} check >/dev/null 2>&1 && echo 'the updater read its sources with it' || ` +
        `echo 'the updater uses it from its next check'; }; else echo 'the updater uses it once it runs'; fi`,
    { input: Buffer.from(`${token}\n`) });
    return r.status;
}

/* --list and --remove need a deploy tool that keeps tokens as their own
 * entries (0.2.3): an older one lists nothing and removes its single token
 * whatever id it is given. */
const TOKENS_DEPLOY = `/usr/bin/node -e "var v=require('/var/opt/mgu-deploy/current/component.json').version.split('.').map(Number);` +
    `process.exit(v[0]>0||v[1]>2||(v[1]===2&&v[2]>=3)?0:3)" || ` +
    `{ echo 'the deploy tool on the unit is older than 0.2.3: install its update from the Store first' >&2; exit 2; }; `;

async function tokenCommand(o) {
    // no stdin: these read no token
    if (o.remove !== null && !/^[0-9a-f]{8}$/.test(o.remove)) {
        throw new Usage(`not a token id: ${o.remove}`);
    }
    const token = o.list || o.remove !== null ? null : await readToken('GitHub token for the updater (input hidden): ');
    await reach(o);
    await chooseKey(o);
    if (o.list) {
        return (await ssh(o, `${TOKENS_DEPLOY}sh ${DEPLOY} updater-token --list${o.json ? ' --json' : ''}`, { input: Buffer.alloc(0) })).status;
    }
    if (o.remove !== null) {
        return (await ssh(o, `${TOKENS_DEPLOY}sh ${DEPLOY} updater-token --remove ${shQuote(o.remove)}`, { input: Buffer.alloc(0) })).status;
    }
    return addToken(o, token);
}

/* ---- uninstall ------------------------------------------------------------------------------ */

/* Which deploy tool removes the setup, read on the unit: "installed" when
 * the unit's own has remove-all, "old" when it has none, "absent" without
 * a deploy tool. */
const DEPLOY_HAS = `if [ ! -e ${DEPLOY} ]; then echo absent; elif sh ${DEPLOY} help 2>/dev/null | grep -q remove-all; then echo installed; ` +
    'else echo old; fi';

/* Runs the deploy tool's remove-all with args: the unit's own, or kit (the
 * published deploy tool's files) unpacked into q on the first call and
 * removed after --yes (or in uninstall's cleanup). */
function removeAllRun(o, kit, args, stage, marker) {
    const q = stage && shQuote(stage);
    const wait = args === '--yes' ? 'the head unit is still removing the setup' : undefined;
    if (!kit) {
        return ssh(o, `sh ${DEPLOY} remove-all ${args}`, { input: Buffer.alloc(0), capture: true, wait });
    }
    if (args === '--json') {
        // a published deploy tool without remove-all answers the listing with its whole usage
        return ssh(o, kitUpload(kit, stage, false, marker),
            { input: tgz(kit, Math.floor(Date.now() / 1000)), capture: true, wait });
    }
    return ssh(o, `K=${q}; [ ! -L $K ] && [ -f $K/${marker} ] || exit 1; trap 'rm -rf $K' EXIT; trap 'exit 1' HUP INT TERM; sh $K/mgu-deploy.sh remove-all ${args}`,
        { input: Buffer.alloc(0), capture: true, wait });
}

/* The last line of a remove-all's stdout as JSON, or null. */
function lastJson(stdout) {
    try {
        return JSON.parse(stdout.trim().split('\n').pop());
    } catch (e) {
        return null;
    }
}

function versioned(list) {
    return list.map((x) => (x.version ? `${x.id} ${x.version}` : x.id)).join(', ');
}

function showPlan(plan) {
    const rest = [];
    const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
    const updater = [plan.sources && count(plan.sources, 'source'), plan.tokens && count(plan.tokens, 'token')].filter(Boolean);
    if (updater.length) {
        rest.push(`the updater's ${updater.join(' and ')}`);
    }
    if (plan.fallback) {
        rest.push('the provisioning fallback');
    }
    rest.push(`the deploy tool ${plan.deploy_tool} with its backups`);
    say('Uninstall removes what the Store setup put on the head unit:');
    say(`  apps:  ${versioned(plan.apps) || 'none'}`);
    say(`  tools: ${versioned(plan.tools) || 'none'}`);
    say(`  and ${rest.join(', ')}`);
    if ((plan.kept || []).length) {
        say(`  It keeps what IterioDev's App Manager installed: ${plan.kept.join(', ')}`);
    }
}

/* Without the Store there is no Restart head unit to point at. */
const AFTER_UNINSTALL = 'restart the head unit later';

async function uninstall(o) {
    const from = o.from ? fromFolder(o.from) : null;
    await reach(o);
    await chooseKey(o);
    const has = await ssh(o, DEPLOY_HAS, { input: Buffer.alloc(0), capture: true });
    const which = has.status === 0 ? has.stdout.trim() : '';
    if (which === 'absent') {
        say('The Store setup is not on this head unit: nothing to remove.');
        return 0;
    }
    let kit = null;
    if (which !== 'installed') {
        // the deploy tool on the unit has no remove-all: the published one removes the setup
        const { components } = from ? dirComponents(from) : await githubComponents(await githubRepo(STORE_REPO, null));
        const c = components.find((x) => x.entry.id === 'mgu-deploy');
        if (!c) {
            throw new Error(`${from || STORE_REPO}: the catalog has no mgu-deploy`);
        }
        kit = deployToolFiles(await c.fetch());
    }
    const stage = kit && kitPath();
    const q = stage && shQuote(stage);
    // During the listing the PC may be interrupted before it learns
    // whether the remote mkdir succeeded. Only this upload owns the marker.
    const marker = kit && '.listing-' + crypto.randomBytes(12).toString('hex');
    const cleanup = q && `if [ ! -L ${q} ] && [ -f ${q}/${marker} ]; then rm -rf ${q}; fi`;
    let kitStaged = !!q;
    let run;
    const cleanListing = () => {
        if (!kitStaged) {
            return;
        }
        kitStaged = false;
        cp.spawnSync('ssh', sshArgs(o, cleanup), { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    };
    if (q) {
        process.prependOnceListener('SIGINT', cleanListing);
        process.prependOnceListener('SIGTERM', cleanListing);
    }
    try {
        const listing = await removeAllRun(o, kit, '--json', stage, marker);
        if (listing.status !== 0) {
            say(`Could not list the installed setup (exit ${listing.status}). Nothing was removed.`);
            return listing.status === 2 ? 2 : 1;
        }
        const plan = lastJson(listing.stdout);
        if (!plan || !Array.isArray(plan.apps) || !Array.isArray(plan.tools)) {
            say(kit ? 'The published deploy tool has no uninstall yet; nothing was removed.' :
                'The deploy tool on the head unit did not say what is installed; nothing was removed.');
            return 1;
        }
        showPlan(plan);
        if (!o.yes) {
            const term = process.env.CI ? null : terminal();
            if (!term) {
                say('Nothing was removed: run uninstall at a terminal to answer, or add --yes.');
                return 2;
            }
            if (!/^y(es)?$/i.test((await promptLine('Remove all of it? [y/N] ', term)).trim())) {
                say('Nothing was removed.');
                return 0;
            }
        }
        process.removeListener('SIGINT', cleanListing);
        process.removeListener('SIGTERM', cleanListing);
        run = await removeAllRun(o, kit, '--yes', stage, marker);
        kitStaged = false;
    } finally {
        process.removeListener('SIGINT', cleanListing);
        process.removeListener('SIGTERM', cleanListing);
        if (kitStaged) {
            await ssh(o, cleanup, { input: Buffer.alloc(0), capture: true }).catch(() => {});
        }
    }
    const result = lastJson(run.stdout);
    if (!result || !Array.isArray(result.left)) {
        say(`The uninstall on the head unit ended with status ${run.status}. Run uninstall again to finish.`);
        return 1;
    }
    if (result.left.length) {
        const still = `Not finished: ${result.left.join(', ')} ${result.left.length === 1 ? 'is' : 'are'} still on the head unit. `;
        if (!result.restart) {
            say(still + 'Run uninstall again to finish.');
            return 1;
        }
        say(still + 'Restart the head unit, then run uninstall again to finish.');
        await offerRestart(o, AFTER_UNINSTALL);
        return 1;
    }
    if (result.self === 'next-start') {
        const going = (result.next_start || []).concat(['the deploy tool']);
        say(`Restart the head unit to finish: ${going.slice(0, -1).join(', ')} and ${going[going.length - 1]} go at its next start.`);
        return offerRestart(o, AFTER_UNINSTALL);
    }
    if (result.restart) {
        say('Removed. Restart the head unit to finish.');
        return offerRestart(o, AFTER_UNINSTALL);
    }
    say('Removed: nothing of the Store setup is left on the head unit.');
    return 0;
}

/* ---- status --------------------------------------------------------------------------------- */

/* Which status the unit's deploy tool gives: "read-only" when it has
 * status --read-only, "plain" when not, "absent" without a deploy tool. */
const STATUS_HAS = `if [ ! -e ${DEPLOY} ]; then echo absent; elif sh ${DEPLOY} help 2>/dev/null | grep -q -e --read-only; then echo read-only; ` +
    'else echo plain; fi';

/* Text to paste anywhere: printable ASCII, tabs and newlines; anything else a "?". */
function plainText(s) {
    return s.replace(/\r\n?/g, '\n').replace(/[^\x20-\x7e\t\n]/g, '?');
}

/* The deploy tool's status on the unit, its stderr with it, on stdout;
 * its exit status. */
async function statusCommand(o) {
    await reach(o);
    await chooseKey(o);
    const has = await ssh(o, STATUS_HAS, { input: Buffer.alloc(0), capture: true });
    const which = has.status === 0 ? has.stdout.trim() : '';
    if (which === 'absent') {
        say('The Store is not installed on this head unit: it has no deploy tool.');
        const disk = await ssh(o, 'df -Pk /var/opt', { input: Buffer.alloc(0), capture: true });
        if (disk.status === 0) process.stdout.write(plainText(disk.stdout));
        return 1;
    }
    if (which !== 'read-only' && which !== 'plain') {
        say(`The head unit did not say which deploy tool it has (exit ${has.status}); nothing was run.`);
        return 1;
    }
    const r = await ssh(o, `sh ${DEPLOY} status${which === 'read-only' ? ' --read-only' : ''} 2>&1`, { input: Buffer.alloc(0), capture: true });
    process.stdout.write(plainText(r.stdout));
    if (which !== 'read-only') {
        say('(This deploy tool has no read-only status: it may have repaired things, as the updater does at its start.)');
    }
    return r.status;
}

/* ---- usb-repo ------------------------------------------------------------------------------ */

/* A folder name under mgu-repo/: safe on FAT, exFAT and NTFS. */
function folderName(s) {
    const n = String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 64) || 'repo';
    // names Windows reserves for devices
    return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(n) ? `${n}-repo` : n;
}

/* A file name a catalog gives: one plain name, no folder. */
function plainName(s) {
    return typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,200}$/.test(s) && !s.includes('..');
}

function title(members, base) {
    const get = (n) => {
        const m = members.find((x) => x.name === n);
        return m ? JSON.parse(m.data.toString('utf8')) : null;
    };
    try {
        const rhmi = base === 'source/' ? 'rhmiData/' : `${base}rhmiData/`;
        const app = get(`${rhmi}application.json`).application;
        const textId = app.entryPoints && app.entryPoints[0] && app.entryPoints[0].textId;
        const dirs = ['variantGroups/Common/texts'].concat((app.variantGroups || []).map((g) => String(g.stringsPath || '').replace(/^\.\//, '')));
        for (const d of dirs) {
            const t = get(`${rhmi}${d}/en_GB.json`);
            if (t && textId && typeof t[textId] === 'string' && t[textId]) {
                return t[textId];
            }
        }
    } catch (e) { /* no entry-point text */ }
    return null;
}

/* What a package file is, from its content: a tool kit (component.json),
 * a source package (mgu-app.json), or an app (package.json flat, under
 * package/, or a .mgu's source/). */
function describePackage(file, data) {
    let members;
    try {
        members = untgz(data);
    } catch (e) {
        throw new Usage(`${file}: not a gzipped tar`);
    }
    const json = (n) => {
        const m = members.find((x) => x.name === n);
        return m ? JSON.parse(m.data.toString('utf8')) : null;
    };
    const tool = json('component.json');
    if (tool) {
        if (tool.kind !== 'tool' || !/^[a-z0-9][a-z0-9-]*$/.test(tool.id || '') || !SEMVER.test(tool.version || '')) {
            throw new Usage(`${file}: component.json is not a tool kit's`);
        }
        return { id: tool.id, kind: 'tool', version: tool.version, title: tool.title || tool.id, description: tool.description || '',
            mguHmi: tool.mguHmi, mguProvides: tool.mguProvides };
    }
    const src = json('mgu-app.json');
    if (src) {
        if (!ID.test(src.id || '') || !SEMVER.test(src.version || '')) {
            throw new Usage(`${file}: mgu-app.json needs an id and an x.y.z version`);
        }
        const pkg = json(`${src.tree}/package.json`) || {};
        return { id: src.id, kind: 'app', version: src.version, title: title(members, `${src.tree}/`) || pkg.productName || src.id,
            description: typeof pkg.description === 'string' ? pkg.description : '', build: 'unit', mguHmi: src.mguHmi || pkg.mguHmi };
    }
    const base = ['package/', '', 'source/'].find((b) => members.some((m) => m.name === `${b}package.json`));
    if (base === undefined) {
        throw new Usage(`${file}: no component.json, mgu-app.json or package.json`);
    }
    const pkg = json(`${base}package.json`);
    // a root-service package (renderer, tether) installs as the tool of its name, providing its kind
    if (pkg.mguService !== undefined && ['renderer', 'tether'].indexOf(pkg.mguService) < 0) {
        throw new Usage(`${file}: a root-service package of an unknown kind (mguService renderer or tether)`);
    }
    if (!ID.test(pkg.name || '') || !SEMVER.test(pkg.version || '')) {
        throw new Usage(`${file}: package.json needs a lower-case name and an x.y.z version`);
    }
    return { id: pkg.name, kind: pkg.mguService ? 'tool' : 'app', version: pkg.version,
        title: title(members, base) || pkg.productName || pkg.name,
        description: typeof pkg.description === 'string' ? pkg.description : '', mgu: base === 'source/',
        mguHmi: pkg.mguHmi, mguProvides: pkg.mguService, service: !!pkg.mguService };
}

/* A catalog entry as the stick lists it: the source's fields, the artifact
 * at `file` beside catalog.json. */
function stickEntry(entry, file, data) {
    const e = Object.assign({}, entry, { artifact: { name: `${entry.id}@${entry.version}.tgz`, size: data.length, sha256: sha256(data), url: file } });
    Object.keys(e).forEach((k) => (e[k] === undefined || e[k] === null) && delete e[k]);
    return e;
}

/* Writes one source folder: files (name -> bytes) and catalog.json last,
 * at the stick's root (where the updater looks for no source), then in
 * the old folder's place. */
function writeFolder(dest, files, catalog) {
    const stick = path.dirname(path.dirname(dest));
    const tmp = path.join(stick, `.mgu-repo-${path.basename(dest)}.partial`);
    const old = path.join(stick, `.mgu-repo-${path.basename(dest)}.old`);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(old, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    files.forEach((f) => {
        const to = path.join(tmp, ...f.name.split('/'));
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, f.data);
    });
    if (catalog) {
        const text = `${JSON.stringify(catalog, null, 2)}\n`;
        if (Buffer.byteLength(text) > STICK_JSON_MAX) {
            throw new Error(`${path.basename(dest)}: catalog.json over ${STICK_JSON_MAX} bytes, which the updater does not read`);
        }
        fs.writeFileSync(path.join(tmp, 'catalog.json'), text);
    }
    if (fs.existsSync(dest)) {
        fs.renameSync(dest, old);
    }
    fs.renameSync(tmp, dest);
    fs.rmSync(old, { recursive: true, force: true });
}

/* The icon a component's catalog entry names, for the stick: { name:
 * <id>.png, data } when it reads and matches its iconSha256, else null
 * (said, never failing the stick). */
async function stickIcon(c) {
    const e = c.entry;
    if (typeof e.icon !== 'string' || !e.icon) {
        return null;
    }
    try {
        const data = await c.icon();
        if (typeof e.iconSha256 === 'string' && sha256(data) !== e.iconSha256.toLowerCase()) {
            throw new Error('its sha256 does not match the catalog\'s');
        }
        return { name: `${e.id}.png`, data };
    } catch (err) {
        say(`  ${e.id}: icon left out (${err.message})`);
        return null;
    }
}

/* A published source (GitHub repo or catalog URL) as a stick folder. Each
 * icon is copied beside catalog.json; one that is not keeps an https URL,
 * which the updater fetches when it is online, and leaves out any other. */
async function publishedFolder(components, commit, label) {
    const results = await waiting('still downloading', () => mapLimit(components, 4, async (c) => {
        const file = c.file || c.entry.artifact.name;
        if (!plainName(file)) {
            throw new Error(`${label}: unusable artifact name ${file}`);
        }
        const data = await c.fetch();
        say(`  ${c.entry.id} ${c.entry.version}  ${file}`);
        const icon = await stickIcon(c);
        const entry = Object.assign({}, c.entry);
        const itemFiles = [{ name: file, data }];
        if (icon) {
            itemFiles.push(icon);
            Object.assign(entry, { icon: icon.name, iconSha256: sha256(icon.data) });
        } else if (!/^https:\/\//.test(entry.icon || '')) {
            delete entry.icon;
            delete entry.iconSha256;
        }
        return { files: itemFiles, entry: stickEntry(entry, file, data) };
    }));
    const files = results.reduce((all, r) => all.concat(r.files), []);
    const entries = results.map((r) => r.entry);
    return { files, catalog: Object.assign({ schema: 2 }, commit ? { commit } : {}, { components: entries }) };
}

/* A catalog.json at a URL, artifacts absolute or relative to it. */
async function urlComponents(url) {
    const catalog = parseCatalog((await get(url, { max: 4 << 20 })).toString('utf8'), url);
    return { commit: catalog.commit, components: catalog.components.map((entry) => ({ entry,
        fetch: () => get(new URL(entry.artifact.url || entry.artifact.name, url).toString(), { max: entry.artifact.size })
            .then((d) => checked(entry.artifact.name, d, entry.artifact.size, entry.artifact.sha256)),
        icon: () => get(new URL(entry.icon, url).toString(), { max: ICON_MAX }) })) };
}

/* An icon a folder's catalog names: an https URL, or a file inside the folder. */
function dirIcon(dir, ref) {
    if (/^https:\/\//.test(ref)) {
        return get(ref, { max: ICON_MAX });
    }
    return Promise.resolve().then(() => {
        const rel = ref.replace(/^\.\//, '');
        if (!plainName(path.posix.basename(rel)) || rel.split('/').some((x) => !x || x === '..')) {
            throw new Error(`unusable icon path ${ref}`);
        }
        const file = path.join(dir, ...rel.split('/'));
        if (fs.statSync(file).size > ICON_MAX) {
            throw new Error(`more than ${ICON_MAX} bytes`);
        }
        return fs.readFileSync(file);
    });
}

/* A folder with catalog.json (a dir: publish): its artifacts read beside it. */
function dirComponents(dir) {
    const catalog = parseCatalog(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'), path.join(dir, 'catalog.json'));
    return { commit: catalog.commit, components: catalog.components.map((entry) => {
        const rel = (entry.artifact.url || entry.artifact.name).replace(/^\.\//, '');
        if (/^https?:/.test(rel)) {
            return { entry, fetch: () => get(rel, { max: entry.artifact.size }).then((d) => checked(entry.artifact.name, d, entry.artifact.size, entry.artifact.sha256)),
                icon: () => dirIcon(dir, entry.icon) };
        }
        if (!plainName(path.posix.basename(rel)) || rel.split('/').includes('..')) {
            throw new Error(`${dir}: unusable artifact path ${rel}`);
        }
        const read = () => checked(entry.artifact.name, fs.readFileSync(path.join(dir, ...rel.split('/'))), entry.artifact.size, entry.artifact.sha256);
        return { entry, file: path.posix.basename(rel), read, fetch: () => Promise.resolve().then(read), icon: () => dirIcon(dir, entry.icon) };
    }) };
}

/* A checkout with mgu-repo.json: its files as they are in the repository
 * (git's tracked files when git is there), links and .git left out. */
function checkoutFiles(dir) {
    let names = null;
    if (fs.existsSync(path.join(dir, '.git'))) {
        const r = cp.spawnSync('git', ['-C', dir, 'ls-files', '-z'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 });
        names = r.status === 0 ? r.stdout.split('\0').filter(Boolean) : null;
    }
    if (!names) {
        names = [];
        (function walk(rel) {
            fs.readdirSync(path.join(dir, ...rel.split('/').filter(Boolean))).sort().forEach((n) => {
                if (n === '.git' || n === 'node_modules' || n === '.DS_Store' || n.startsWith('._')) {
                    return;
                }
                const r2 = rel ? `${rel}/${n}` : n;
                const st = fs.lstatSync(path.join(dir, ...r2.split('/')));
                if (st.isDirectory()) {
                    walk(r2);
                } else if (st.isFile()) {
                    names.push(r2);
                }
            });
        }(''));
    }
    let total = 0;
    const files = names.filter((n) => {
        const st = fs.lstatSync(path.join(dir, ...n.split('/')), { throwIfNoEntry: false });
        return st && st.isFile() && !n.split('/').some((s) => s === '.DS_Store' || s.startsWith('._'));
    }).map((n) => {
        const data = fs.readFileSync(path.join(dir, ...n.split('/')));
        total += data.length;
        return { name: n, data };
    });
    if (total > STICK_REPO_MAX || files.length > STICK_REPO_FILES) {
        throw new Error(`${dir}: over ${STICK_REPO_MAX} bytes or ${STICK_REPO_FILES} files, more than the updater reads from a folder`);
    }
    return files;
}

/* The stick's mgu-repo/local/ catalog with the given package files added:
 * per id the higher version stays. */
function localFolder(dest, inputs) {
    const byId = new Map();
    if (fs.existsSync(path.join(dest, 'catalog.json'))) {
        try {
            dirComponents(dest).components.forEach((c) => {
                try {
                    byId.set(c.entry.id, { entry: c.entry, file: c.file, data: c.read() });
                } catch (e) {
                    say(`  ${c.entry.id} ${c.entry.version} left out: ${e.message}`);
                }
            });
        } catch (e) {
            say(`  ${path.join(dest, 'catalog.json')}: ${e.message}; written anew`);
        }
    }
    inputs.forEach(({ file, data }) => {
        const d = describePackage(file, data);
        const have = byId.get(d.id);
        if (have && compareVersions(have.entry.version, d.version) > 0) {
            say(`  ${d.id} ${have.entry.version} stays (${path.basename(file)} is ${d.version})`);
            return;
        }
        if (d.mguHmi !== undefined && (!Array.isArray(d.mguHmi) || !d.mguHmi.length ||
            d.mguHmi.some((h, i) => ['ID7', 'ID8'].indexOf(h) < 0 || d.mguHmi.indexOf(h) !== i))) {
            throw new Usage(`${file}: mguHmi must list "ID7" and/or "ID8"`);
        }
        if (d.mguProvides !== undefined && !(d.kind === 'tool' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(d.mguProvides))) {
            throw new Usage(`${file}: mguProvides is one lower-case name, for a tool`);
        }
        const entry = { id: d.id, kind: d.kind, title: d.title, description: d.description, version: d.version,
            build: d.build, uninstallable: d.kind === 'app' || d.service ? true : undefined, mguHmi: d.mguHmi, mguProvides: d.mguProvides,
            // the deploy tool that installs a service package as a tool
            requires: d.service ? { 'mgu-deploy': '0.4.0' } : undefined };
        byId.set(d.id, { entry, file: `${d.id}@${d.version}.${d.mgu ? 'mgu' : 'tgz'}`, data });
        say(`  ${d.id} ${d.version}  ${path.basename(file)}`);
    });
    const rows = Array.from(byId.values()).sort((a, b) => (a.entry.id < b.entry.id ? -1 : 1));
    return { files: rows.map((x) => ({ name: x.file, data: x.data })),
        catalog: { schema: 2, components: rows.map((x) => stickEntry(x.entry, x.file, x.data)) } };
}

/* The marker the updater reads a stick folder's source from: it updates
 * what that source installed (native/mgu-updater/README.md, "Ids"). */
function copyOf(source) {
    return { name: 'mgu-copy.json', data: Buffer.from(`${JSON.stringify({ copyOf: source })}\n`) };
}

/* The GitHub repository a checkout's origin remote names (owner/repo), or null. */
function githubOrigin(dir) {
    const r = cp.spawnSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true });
    const m = r.status === 0 && /github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?\s*$/.exec(r.stdout);
    return m ? m[1] : null;
}

async function usbRepo(o) {
    const stick = path.resolve(o.stick);
    if (!fs.existsSync(stick) || !fs.statSync(stick).isDirectory()) {
        throw new Usage(`not a folder: ${o.stick}`);
    }
    const inputs = o.inputs.length ? o.inputs : [`github:${STORE_REPO}`];
    const repoDir = path.join(stick, 'mgu-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const names = new Set();
    const unique = (n) => {
        let name = n;
        for (let i = 2; names.has(name) || name === 'local'; i += 1) {
            name = `${n}-${i}`;
        }
        names.add(name);
        return name;
    };
    const packages = [];
    for (const input of inputs) {
        if (input.startsWith('github:')) {
            const repo = input.slice('github:'.length);
            const name = unique(folderName(repo.split('/')[1] || repo));
            say(`${input} -> mgu-repo/${name}/`);
            const gh = await githubRepo(repo, null);
            const { commit, components } = await githubComponents(gh);
            const out = await publishedFolder(components, commit, input);
            writeFolder(path.join(repoDir, name), out.files.concat([copyOf(input)]), out.catalog);
        } else if (/^https?:\/\//.test(input)) {
            const u = checkUrl(input);
            const name = unique(folderName(`${u.hostname}-${path.posix.basename(path.posix.dirname(u.pathname)) || 'catalog'}`));
            say(`${input} -> mgu-repo/${name}/`);
            const { commit, components } = await urlComponents(u.toString());
            const out = await publishedFolder(components, commit, input);
            writeFolder(path.join(repoDir, name), out.files.concat([copyOf(u.toString())]), out.catalog);
        } else if (fs.existsSync(input) && fs.statSync(input).isDirectory()) {
            const dir = path.resolve(input);
            if (dir === stick || dir.startsWith(repoDir + path.sep)) {
                throw new Usage(`${input}: a folder on the stick itself`);
            }
            const name = unique(folderName(path.basename(dir)));
            say(`${input} -> mgu-repo/${name}/`);
            if (fs.existsSync(path.join(dir, 'catalog.json'))) {
                const { commit, components } = dirComponents(dir);
                const out = await publishedFolder(components, commit, input);
                writeFolder(path.join(repoDir, name), out.files, out.catalog);
            } else if (fs.existsSync(path.join(dir, 'mgu-repo.json'))) {
                const gh = githubOrigin(dir);
                writeFolder(path.join(repoDir, name), checkoutFiles(dir).concat(gh ? [copyOf(`github:${gh}`)] : []), null);
                say(`  a repository checkout${gh ? ` of ${gh}` : ''}: the unit builds its components`);
            } else {
                throw new Usage(`${input}: no catalog.json or mgu-repo.json`);
            }
        } else if (fs.existsSync(input) && fs.statSync(input).isFile()) {
            packages.push({ file: input, data: fs.readFileSync(input) });
        } else {
            throw new Usage(`not a github:<owner>/<repo>, an https:// catalog URL, a folder or a package file: ${input}`);
        }
    }
    if (packages.length) {
        say('package files -> mgu-repo/local/');
        const dest = path.join(repoDir, 'local');
        const out = localFolder(dest, packages);
        writeFolder(dest, out.files, out.catalog);
    }
    const folders = fs.readdirSync(repoDir).filter((n) => !n.startsWith('.') && fs.statSync(path.join(repoDir, n)).isDirectory());
    if (folders.length > 64) {
        say(`mgu-repo/ holds ${folders.length} folders; the updater reads the first 64 by name`);
    }
    say(`${stick}: the Store lists these while the stick is in the car`);
    return 0;
}

/* ---- command line ---------------------------------------------------------------------------- */

/* This script's text: the file, the copy a standalone executable carries
 * (deploy/installer), or null from stdin. */
function ownSource() {
    if (FROM_STDIN) {
        return null;
    }
    try {
        const sea = require('node:sea');
        if (sea.isSea()) {
            return sea.getAsset('mgu-install.js', 'utf8');
        }
    } catch (e) {
        // a Node without node:sea runs the file
    }
    return fs.readFileSync(__filename, 'utf8');
}

/* The header comment; from stdin there is no file to read it from. */
const SOURCE = ownSource();
const USAGE = SOURCE === null ? 'usage: deploy/README.md, "mgu-install"' : SOURCE.split('*/')[0].split('\n').slice(3)
    .map((l) => l.replace(/^ \* ?/, '')).join('\n').trimEnd();

function parse(argv) {
    const o = { command: argv[0], host: null, port: '22', bind: null, given: false, user: 'root', identity: null, sshOpts: [],
        noRenderer: false, noUplink: false, token: false, noRestartPrompt: false, noRestart: false, yes: false, list: false, json: false, remove: null, from: null, rest: [], split: null };
    const value = (i, flag) => {
        if (i >= argv.length) {
            throw new Usage(`${flag} needs a value`);
        }
        return argv[i];
    };
    // a path flag whose value the argument before this one was (or continued)
    let pathOf = null;
    for (let i = 1; i < argv.length; i += 1) {
        const a = argv[i];
        const after = pathOf;
        pathOf = null;
        if (a === '--host') o.host = value(++i, a);
        else if (a === '--port') o.port = value(++i, a);
        else if (a === '--user') o.user = value(++i, a);
        else if (a === '--identity') pathOf = { flag: a, words: [o.identity = value(++i, a)] };
        else if (a === '--ssh-opt') o.sshOpts.push(value(++i, a));
        else if (a === '--no-renderer' && o.command === 'first-install') o.noRenderer = true;
        else if (a === '--no-uplink' && o.command === 'first-install') o.noUplink = true;
        else if (a === '--token' && o.command === 'first-install') o.token = true;
        else if (a === '--no-restart-prompt' && ['first-install', 'uninstall'].includes(o.command)) o.noRestartPrompt = true;
        else if (a === '--no-restart' && ['first-install', 'uninstall'].includes(o.command)) o.noRestart = true;
        else if (a === '--from' && ['first-install', 'uninstall'].includes(o.command)) pathOf = { flag: a, words: [o.from = value(++i, a)] };
        else if (a === '--yes' && o.command === 'uninstall') o.yes = true;
        else if (a === '--list' && o.command === 'token') o.list = true;
        else if (a === '--json' && o.command === 'token') o.json = true;
        else if (a === '--remove' && o.command === 'token') o.remove = value(++i, a);
        else if (a.startsWith('--')) throw new Usage(`unknown option ${a} for ${o.command}\n${USAGE}`);
        else {
            o.rest.push(a);
            if (after) {
                after.words.push(a);
                pathOf = after;
                o.split = o.split || after;
            }
        }
    }
    // a target named: no detection
    o.given = argv.slice(1).some((a) => ['--host', '--port'].includes(a));
    if (!/^\d+$/.test(o.port)) {
        throw new Usage(`--port needs a number: ${o.port}`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(o.user) || (o.host !== null && !/^[A-Za-z0-9.:%_[\]-]+$/.test(o.host))) {
        throw new Usage('--user and --host take a plain name or address');
    }
    if (o.list && o.remove !== null) {
        throw new Usage('token takes --list or --remove, not both');
    }
    if (o.json && !o.list) {
        throw new Usage('--json goes with token --list');
    }
    return o;
}

/* On Ctrl+C (SIGINT) or SIGTERM: one line saying how to finish, the ssh
 * processes stopped, then the exit the signal would have made. */
function stopOn(signal) {
    process.once(signal, () => {
        process.stderr.write(`${process.stderr.isTTY ? os.EOL : ''}stopped; run the same command again to finish${os.EOL}`);
        logFailure();
        sshRunning.forEach((c) => c.kill(signal));
        if (process.platform === 'win32') {
            // STATUS_CONTROL_C_EXIT, as a console's Ctrl+C ends a program
            process.exit(-1073741510);
        }
        process.kill(process.pid, signal);
    });
}

async function main(argv) {
    const o = parse(argv);
    if (!o.command || o.command === 'help' || o.command === '--help') {
        say(USAGE);
        return 0;
    }
    stopOn('SIGINT');
    stopOn('SIGTERM');
    const log = startLog(o.command, argv);
    if (log) {
        process.stderr.write(`Log: ${log}\n`);
    }
    if (Number(process.versions.node.split('.')[0]) < 18) {
        throw new Usage(`Node 18 or newer is needed (this is ${process.version})`);
    }
    if (['first-install', 'token', 'uninstall', 'status'].includes(o.command)) {
        if (o.rest.length) {
            throw new Usage(`${o.command} takes no ${o.rest[0]}` + (o.split && o.split.words[1] === o.rest[0] ?
                `; the ${o.split.flag} path has a space: put it in quotes, ${o.split.flag} "${o.split.words.join(' ').replace(/\\+$/, '')}"` : ''));
        }
        return { 'first-install': firstInstall, token: tokenCommand, uninstall, status: statusCommand }[o.command](o);
    }
    if (o.command === 'usb-repo') {
        if (!o.rest.length) {
            throw new Usage('usage: node mgu-install.js usb-repo <stick folder> [<input>...]');
        }
        return usbRepo(Object.assign(o, { stick: o.rest[0], inputs: o.rest.slice(1) }));
    }
    throw new Usage(`unknown command ${o.command}\n${USAGE}`);
}

function logFailure() {
    if (LOG.file) {
        process.stderr.write(`Send this log when you report the problem: ${LOG.file}\n`);
    }
}

if (require.main === module || FROM_STDIN) {
    main(process.argv.slice(2)).then((code) => {
        if (code) {
            logFailure();
        }
        process.exitCode = code;
    }, (e) => {
        process.stderr.write(`mgu-install: ${e.message}\n`);
        if (!(e instanceof Usage)) {
            logFailure();
        }
        process.exitCode = e instanceof Usage ? 2 : 1;
    });
}

module.exports = { kitPath, kitUpload, tgz, untgz, sshArgs, folderName, plainName, parse, SOURCES, sshBanner, enetInterfaces, hsfzFrame, hsfzFrames,
    didAddress, linkLocalHost, hsfzGateway, hsfzHuAddress, huIpLookup, hsfzEcuReset, waitHuAnswersAgain, restartViaUds, findUnit, reach, tilesShow, STATUS_HAS };
