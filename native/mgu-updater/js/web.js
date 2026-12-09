'use strict';
/**
 * The phone page: the updater's sources, components and logs, served by the
 * car to a phone on its hotspot (README.md, "Phone page"). Node 8.
 *
 * In the updater (root):
 *
 *   const web = require('./web');
 *   web.setEnabled(conf, enabled, log, onChange)
 *       Once at start with the persisted flag (false too: it removes a
 *       firewall rule an earlier run left), then on each {"op":"web"}.
 *       true: a new access token, the server (re)started, the firewall rule
 *       put in; false: the server stopped and the rule removed. log(line)
 *       logs; onChange() (optional) runs whenever state() changes. Returns a
 *       promise for the firewall work (it never rejects; errors go to state).
 *   web.state()      -> { enabled, urls, error }, for the state stream. urls:
 *                       the addresses being served other than 127.0.0.1
 *                       ("http://172.16.222.97:8470/"), without the token,
 *                       the one a phone most likely reaches first (below).
 *   web.accessUrls() -> the same URLs with "#t=<token>", for the Store's QR
 *                       code: the updater writes the first to the Store's
 *                       data folder (web-url). Every OAP app reads the state
 *                       stream and can reach 127.0.0.1:8470, so the token is
 *                       never in it.
 *   web.journal(unit, lines, cb) -> cb(err, text): `journalctl -u <unit> -n
 *                       <lines> --no-pager`, for the privileged `logs` op;
 *                       unit one of web.UNITS, lines clamped to 1..1000.
 *
 * Conf keys (defaults): web_uid and web_gid (the updater's own, go/uids.go;
 * the gid the group that may use the updater socket), web_port (8470), web_iface
 * (wlan_bridge), web_secret (/run/mgu-updater/web-secret), and the updater's
 * socket, log_file, lease and uplink_status.
 *
 * Where it is served: 127.0.0.1; web_iface's IPv4 address (the car's Wi-Fi,
 * which wireless CarPlay and Android Auto join) while it has one; and the
 * uplink's lease address (native/mgu-uplink) to the lease's router alone
 * while the uplink's status.json says its firewall lets the router in on
 * web_port (pagePort). On a phone's hotspot or USB tethering the router is
 * the phone, which reaches the car there whatever CarPlay or Android Auto do
 * with the car's Wi-Fi, so with a phone or Wi-Fi uplink that address comes
 * first in urls; with any other uplink, the car's Wi-Fi comes first.
 *
 * The server is a child process, `node web.js serve`, as web_uid:web_gid,
 * with no other groups. It exits when its stdin closes (the updater went
 * away). The token reaches it on stdin, never argv or env.
 *   stdin:  {"token","port","socket","secret","logFile","logUid"} first,
 *           then {"addr":"<ipv4>"|null,"uplink":{"addr","from"}|null}
 *           whenever either changes (uplink: served to from alone)
 *   stdout: {"listening":["127.0.0.1",...],"error":null|"<reason>"},
 *           {"log":"<line>"}
 *
 * The unit's firewall (table ip filter, loaded by firewalldz) drops what
 * its input chain does not accept, so while enabled rules at the top of
 * that chain accept web_port from web_iface and from the uplink's router
 * on the uplink's interface, tagged with a comment. Every setEnabled
 * removes tagged rules first; they are checked every 30 s, and whenever
 * the addresses change, and put back if a ruleset load (firewalldz at
 * boot) removed them. Replies leave through the output chain's established
 * accept.
 *
 * HTTP: GET / is the page; /api/* needs "Authorization: Bearer <token>":
 *   GET  /api/state            the updater's last state
 *   GET  /api/logs?src=<s>     {text}; s: "updater" (log_file) or one of UNITS
 *   GET  /api/icon?id=<id>     the component's icon (its state's "icon", a PNG
 *                              the web uid may read, 1 MiB at most)
 *   POST /api/op               {op,...}: one of OPS, sent to the updater with
 *                              the web secret; {ok:true}, the probe's answer
 *                              (source-probe), or {error}
 * A client with 10 wrong tokens in a minute gets 429 for the rest of it.
 *
 * Updater socket requests carry "rid"; the updater's direct reply to a
 * request (state, error or logs) carries the same rid.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const url = require('url');
const http = require('http');
const crypto = require('crypto');
const cp = require('child_process');

const DEFAULTS = {
    web_port: 8470,
    web_iface: 'wlan_bridge',
    web_secret: '/run/mgu-updater/web-secret'
};
const NFT_COMMENT = 'mgu-updater-web';
const UNITS = ['mgu-updater', 'mgu-uplink', 'mgu-app-fallback', 'mgu-render', 'mgu-render-hmi', 'mgu-deploy-verify'];
const POLL_MS = Number(process.env.MGU_WEB_POLL_MS || 5000);
const RULE_MS = Number(process.env.MGU_WEB_RULE_MS || 30000);
const RESTART_MS = Number(process.env.MGU_WEB_RESTART_MS || 5000);

/* ---- in the updater ------------------------------------------------------- */

let run = null;
let status = { enabled: false, urls: [], error: null };
let nftQueue = Promise.resolve();

function setting(conf, key) {
    return conf[key] !== undefined && conf[key] !== '' ? conf[key] : DEFAULTS[key];
}

function nft(args) {
    return new Promise((resolve, reject) => {
        cp.execFile('nft', args, { timeout: 15000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
            if (err) {
                reject(new Error(`nft ${args.join(' ')}: ${(stderr || err.message).trim()}`));
            } else {
                resolve(stdout);
            }
        });
    });
}

/* What a rule lets in: "<iface>" or "<iface> <from>". */
const ruleKey = (iface, from) => (from ? `${iface} ${from}` : iface);

/* The tagged rules in ip filter input, [{ handle, key }]; null without that chain. */
function taggedRules() {
    return nft(['-a', 'list', 'chain', 'ip', 'filter', 'input']).then((out) => out.split('\n')
        .filter((line) => line.indexOf(`comment "${NFT_COMMENT}"`) >= 0)
        .map((line) => {
            const h = /# handle (\d+)\s*$/.exec(line);
            const i = /iifname "([^"]+)"/.exec(line);
            const s = /ip saddr (\d+\.\d+\.\d+\.\d+)/.exec(line);
            return h ? { handle: h[1], key: ruleKey(i ? i[1] : '', s ? s[1] : null) } : null;
        })
        .filter(Boolean), () => null);
}

function deleteRules(rules) {
    return rules.reduce((p, r) => p.then(() => nft(['delete', 'rule', 'ip', 'filter', 'input', 'handle', r.handle])), Promise.resolve());
}

function removeRules() {
    return taggedRules().then((rules) => deleteRules(rules || []));
}

/* The tagged rules made exactly want ([{ iface, from }]: web_port from
 * iface, from that address alone when there is one). */
function ensureRules(want, port) {
    return taggedRules().then((have) => {
        const keys = (list) => list.slice().sort().join(',');
        if (!have || keys(have.map((r) => r.key)) === keys(want.map((w) => ruleKey(w.iface, w.from)))) {
            return undefined; // no unit firewall here, or the rules are in
        }
        return deleteRules(have).then(() => want.reduce((p, w) => p.then(() => nft(['insert', 'rule', 'ip', 'filter', 'input',
            'iifname', `"${w.iface}"`].concat(w.from ? ['ip', 'saddr', w.from] : [],
            ['tcp', 'dport', String(port), 'accept', 'comment', `"${NFT_COMMENT}"`]))), Promise.resolve()));
    });
}

const PHONE_KINDS = ['wifi', 'rndis', 'ncm', 'iphone'];
const IFNAME = /^[A-Za-z0-9_.-]{1,15}$/;

/* The uplink's link the page may be served on, while its status.json says
 * the lease's router may reach port there: { iface, addr, from, phone
 * (a phone or Wi-Fi uplink) }, else null. */
function uplinkLink(conf, port) {
    if (!conf.lease || !conf.uplink_status) {
        return null;
    }
    let st;
    let lease;
    try {
        st = JSON.parse(fs.readFileSync(conf.uplink_status, 'utf8'));
        lease = JSON.parse(fs.readFileSync(conf.lease, 'utf8'));
    } catch (e) {
        return null;
    }
    if (!st || st.pagePort !== port || !lease || !IFNAME.test(String(lease.interface)) || !net.isIPv4(String(lease.ip)) ||
        !net.isIPv4(String(lease.router))) {
        return null;
    }
    return { iface: lease.interface, addr: lease.ip, from: lease.router, phone: !!(st.device && PHONE_KINDS.indexOf(st.device.kind) >= 0) };
}

/* Firewall changes one at a time, in the order asked. */
function queued(fn) {
    nftQueue = nftQueue.then(fn, fn);
    return nftQueue;
}

function ifaceAddr(name) {
    const list = module.exports._interfaces()[name] || [];
    const a = list.filter((x) => x.family === 'IPv4' && !x.internal)[0];
    return a ? a.address : null;
}

function update(r, patch) {
    if (r !== run) {
        return;
    }
    Object.assign(r, patch);
    const up = r.uplink && r.uplink.addr;
    const order = r.uplink && r.uplink.phone ? [up, r.addr] : [r.addr, up];
    const urls = order.filter((a, i) => a && a !== '127.0.0.1' && order.indexOf(a) === i && r.listening.indexOf(a) >= 0)
        .map((a) => `http://${a}:${r.port}/`);
    const next = { enabled: true, urls, error: r.serveError || r.ruleError || null };
    if (JSON.stringify(next) !== JSON.stringify(status)) {
        status = next;
        r.onChange();
    }
}

function send(r, msg) {
    if (r.child && r.child.stdin.writable) {
        r.child.stdin.write(JSON.stringify(msg) + '\n');
    }
}

function links(r) {
    return { addr: r.addr, uplink: r.uplink ? { addr: r.uplink.addr, from: r.uplink.from } : null };
}

function spawnChild(r) {
    const opts = { stdio: ['pipe', 'pipe', 'inherit'], cwd: '/', env: {} };
    if (process.getuid() === 0) {
        Object.assign(opts, { uid: r.uid, gid: r.gid });
    }
    const child = cp.spawn(process.execPath, [__filename, 'serve'], opts);
    r.child = child;
    child.stdin.on('error', () => { /* the child is gone: 'exit' follows */ });
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            let msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                continue;
            }
            if (msg.log !== undefined) {
                r.log(`web: ${msg.log}`);
            } else if (Array.isArray(msg.listening)) {
                update(r, { listening: msg.listening, serveError: msg.error || null });
            }
        }
    });
    const gone = (why) => {
        if (r.child !== child) {
            return;
        }
        r.child = null;
        if (r !== run) {
            return;
        }
        r.log(`web: the server stopped (${why}); starting it again`);
        update(r, { listening: [], serveError: `the server stopped (${why})` });
        r.restart = setTimeout(() => {
            if (r === run) {
                spawnChild(r);
            }
        }, RESTART_MS);
    };
    child.on('error', (err) => gone(err.message));
    child.on('exit', (code, signal) => gone(signal || `exit ${code}`));
    send(r, {
        token: r.token,
        port: r.port,
        socket: r.conf.socket,
        secret: setting(r.conf, 'web_secret'),
        logFile: r.conf.log_file || null,
        logUid: process.getuid()
    });
    send(r, links(r));
}

function stop() {
    const r = run;
    run = null;
    if (!r) {
        return;
    }
    r.timers.forEach(clearInterval);
    clearTimeout(r.restart);
    if (r.child) {
        r.child.stdin.end();
        r.child.kill('SIGTERM');
    }
}

function setEnabled(conf, enabled, log, onChange) {
    stop();
    log = log || (() => {});
    const port = Number(setting(conf, 'web_port'));
    const iface = String(setting(conf, 'web_iface'));
    status = { enabled: !!enabled, urls: [], error: null };
    if (!enabled) {
        if (onChange) {
            onChange();
        }
        return queued(removeRules).catch((err) => log(`web: ${err.message}`));
    }
    const r = {
        conf,
        log,
        onChange: onChange || (() => {}),
        token: crypto.randomBytes(16).toString('hex'),
        uid: Number(setting(conf, 'web_uid')),
        gid: Number(setting(conf, 'web_gid')),
        port,
        iface,
        addr: null,
        uplink: null,
        child: null,
        restart: null,
        listening: [],
        serveError: null,
        ruleError: null,
        timers: []
    };
    run = r;
    r.onChange();
    if (!IFNAME.test(iface) || !(port > 0 && port < 65536)) {
        update(r, { ruleError: `web_iface ${iface} or web_port ${port} is not valid` });
        return Promise.resolve();
    }
    if (process.getuid() === 0 && !(r.uid > 0 && r.gid > 0)) {
        update(r, { serveError: 'no web uid (the updater log says why)' });
        return Promise.resolve();
    }
    r.addr = ifaceAddr(iface);
    r.uplink = uplinkLink(conf, port);
    spawnChild(r);
    const rules = () => [{ iface }].concat(r.uplink ? [{ iface: r.uplink.iface, from: r.uplink.from }] : []);
    const rule = () => queued(() => (r === run ? ensureRules(rules(), port) : undefined))
        .then(() => update(r, { ruleError: null }), (err) => {
            if (r.ruleError !== err.message) {
                r.log(`web: ${err.message}`);
            }
            update(r, { ruleError: err.message });
        });
    r.timers.push(setInterval(rule, RULE_MS));
    r.timers.push(setInterval(() => {
        const was = JSON.stringify([r.addr, r.uplink]);
        r.addr = ifaceAddr(iface);
        r.uplink = uplinkLink(conf, port);
        if (JSON.stringify([r.addr, r.uplink]) !== was) {
            send(r, links(r));
            update(r, {});
            rule();
        }
    }, POLL_MS));
    return queued(removeRules).catch((err) => log(`web: ${err.message}`)).then(rule);
}

function state() {
    return { enabled: status.enabled, urls: status.urls.slice(), error: status.error };
}

function accessUrls() {
    return run ? status.urls.map((u) => `${u}#t=${run.token}`) : [];
}

function journal(unit, lines, cb) {
    if (UNITS.indexOf(unit) < 0) {
        cb(new Error(`no journal for ${unit}`));
        return;
    }
    const n = Math.max(1, Math.min(1000, Math.floor(Number(lines)) || 300));
    cp.execFile('journalctl', ['-u', unit, '-n', String(n), '--no-pager'],
        { timeout: 15000, maxBuffer: 2 << 20 }, (err, stdout, stderr) => {
            if (err) {
                cb(new Error((stderr || err.message).trim()));
            } else {
                cb(null, stdout);
            }
        });
}

/* ---- the server (child) ---------------------------------------------------- */

const BODY_MAX = 16 * 1024;
const LOG_TAIL = 64 * 1024;
const ICON_MAX = 1 << 20;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAIL_MAX = 10;
const FAIL_WINDOW_MS = 60000;
const RETRY_MS = 5000;
// longer than the Store waits for a repository's check (its PROBE_MS)
const ASK_MS = 35000;

/* Requests the page may send, each reduced to the fields it may carry; the
 * updater checks their values. */
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const OPS = {
    'source-add': (b) => {
        if (b.type === 'github' && str(b.repo, 256) && (b.channel === undefined || str(b.channel, 256))) {
            return Object.assign({ type: 'github', repo: b.repo }, b.channel ? { channel: b.channel } : {});
        }
        if (b.type === 'https' && str(b.url, 2048)) {
            return { type: 'https', url: b.url };
        }
        return null;
    },
    'source-probe': (b) => (str(b.repo, 256) ? { repo: b.repo } : null),
    'source-remove': (b) => (str(b.id, 256) ? { id: b.id } : null),
    'login-start': () => ({}),
    'login-cancel': () => ({}),
    'token-add': (b) => (str(b.token, 4096) && (b.label === undefined || str(b.label, 64)) ?
        Object.assign({ token: b.token.trim() }, b.label ? { label: b.label.trim() } : {}) : null),
    'token-remove': (b) => (str(b.id, 64) ? { id: b.id } : null),
    'proxy-set': (b) => (typeof b.url === 'string' && b.url.length <= 2048 ? { url: b.url.trim() } : null),
    'check': () => ({}),
    'install': (b) => (str(b.id, 128) ? { id: b.id } : null),
    // tools: the ones only it requires, removed with it
    'uninstall': (b) => (str(b.id, 128) && (b.tools === undefined || (Array.isArray(b.tools) && b.tools.length <= 32 && b.tools.every((t) => str(t, 128)))) ?
        Object.assign({ id: b.id }, b.tools && b.tools.length ? { tools: b.tools } : {}) : null),
    'rollback': (b) => (str(b.id, 128) ? { id: b.id } : null),
    'setup': (b) => (str(b.id, 128) ? { id: b.id } : null),
    'cancel': (b) => (str(b.id, 128) ? { id: b.id } : null),
    'safe-mode-off': () => ({}),
    'stats': (b) => (typeof b.on === 'boolean' ? { on: b.on } : null),
    'wifi-enable': (b) => (typeof b.on === 'boolean' ? { on: b.on } : null),
    'wifi-5ghz': (b) => (typeof b.on === 'boolean' ? { on: b.on } : null),
    'wifi-scan': () => ({}),
    'wifi-connect': (b) => (str(b.ssid, 64) && (b.psk === undefined || str(b.psk, 63)) ? Object.assign({ ssid: b.ssid }, b.psk ? { psk: b.psk } : {}) : null),
    'wifi-forget': (b) => (str(b.ssid, 64) ? { ssid: b.ssid } : null),
    'uplink-prefer': (b) => (typeof b.kind === 'string' && b.kind.length <= 16 ? { kind: b.kind } : null),
    'usb-phone': (b) => (typeof b.on === 'boolean' ? { on: b.on } : null)
};

function serve() {
    const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
    const say = (line) => emit({ log: line });
    let cfg = null;
    let tokenHash = null;
    const hash = (s) => crypto.createHash('sha256').update(s).digest();

    /* -- updater socket: one connection, state cached, replies by rid -- */
    let upd = null;
    let lastState = null;
    let icons = new Map(); // component id -> its icon file, from the last state
    let rid = 0;
    const pending = new Map();
    const connectUpdater = () => {
        let buf = '';
        const sock = net.connect(cfg.socket);
        sock.setEncoding('utf8');
        sock.on('connect', () => {
            upd = sock;
            // the state at once, with every language's texts
            sock.write(`${JSON.stringify({ op: 'hello' })}\n`);
        });
        sock.on('data', (d) => {
            buf += d;
            if (buf.length > (8 << 20)) {
                sock.destroy();
                return;
            }
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                let msg;
                try {
                    msg = JSON.parse(line);
                } catch (e) {
                    continue;
                }
                if (msg.type === 'state') {
                    lastState = Buffer.from(line);
                    icons = new Map((Array.isArray(msg.components) ? msg.components : [])
                        .filter((c) => c && typeof c.id === 'string' && typeof c.icon === 'string' && c.icon.charAt(0) === '/')
                        .map((c) => [c.id, c.icon]));
                }
                const p = msg.rid !== undefined && pending.get(msg.rid);
                if (p) {
                    pending.delete(msg.rid);
                    clearTimeout(p.timer);
                    p.resolve(msg);
                }
            }
        });
        sock.on('error', () => { /* 'close' follows */ });
        sock.on('close', () => {
            upd = null;
            lastState = null;
            icons = new Map();
            pending.forEach((p) => {
                clearTimeout(p.timer);
                p.reject(new Error('the updater went away'));
            });
            pending.clear();
            setTimeout(connectUpdater, 2000);
        });
    };
    const ask = (req) => new Promise((resolve, reject) => {
        if (!upd) {
            reject(new Error('the updater is not running'));
            return;
        }
        let secret;
        try {
            secret = fs.readFileSync(cfg.secret, 'utf8').trim();
        } catch (e) {
            reject(new Error('no web secret from the updater'));
            return;
        }
        const id = `w${++rid}`;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('the updater did not answer'));
        }, ASK_MS);
        pending.set(id, { resolve, reject, timer });
        upd.write(JSON.stringify(Object.assign({}, req, { secret, rid: id })) + '\n');
    });

    /* -- the updater's log file, root's own regular file only -- */
    const tail = (file, max) => {
        let fd;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        } catch (e) {
            return '';
        }
        try {
            const st = fs.fstatSync(fd);
            if (!st.isFile() || st.uid !== cfg.logUid) {
                return '';
            }
            const n = Math.min(st.size, max);
            const b = Buffer.alloc(n);
            const start = st.size - n;
            let got = 0;
            while (got < n) {
                const r = fs.readSync(fd, b, got, n - got, start + got);
                if (!r) {
                    break;
                }
                got += r;
            }
            return b.slice(0, got).toString('utf8');
        } finally {
            fs.closeSync(fd);
        }
    };
    const icon = (id) => {
        const file = icons.get(id);
        let fd;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        } catch (e) {
            return null;
        }
        try {
            const st = fs.fstatSync(fd);
            if (!st.isFile() || st.size < PNG.length || st.size > ICON_MAX) {
                return null;
            }
            const b = Buffer.alloc(st.size);
            let got = 0;
            while (got < st.size) {
                const n = fs.readSync(fd, b, got, st.size - got, got);
                if (!n) {
                    break;
                }
                got += n;
            }
            return got === st.size && b.slice(0, PNG.length).equals(PNG) ? b : null;
        } catch (e) {
            return null;
        } finally {
            fs.closeSync(fd);
        }
    };
    const updaterLog = () => {
        if (!cfg.logFile) {
            return '';
        }
        const now = tail(cfg.logFile, LOG_TAIL);
        const before = now.length < LOG_TAIL ? tail(`${cfg.logFile}.1`, LOG_TAIL - now.length) : '';
        return before + now;
    };

    /* -- HTTP -- */
    const fails = new Map();
    const limited = (ip) => {
        const f = fails.get(ip);
        return !!f && Date.now() - f.since < FAIL_WINDOW_MS && f.n >= FAIL_MAX;
    };
    const failed = (ip) => {
        let f = fails.get(ip);
        if (!f || Date.now() - f.since >= FAIL_WINDOW_MS) {
            if (fails.size >= 1024) {
                fails.clear();
            }
            f = { n: 0, since: Date.now() };
            fails.set(ip, f);
        }
        f.n++;
    };
    const authorised = (req) => {
        const m = /^Bearer ([0-9a-f]{1,128})$/.exec(req.headers.authorization || '');
        return !!m && crypto.timingSafeEqual(hash(m[1]), tokenHash);
    };
    const pageCsp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${
        crypto.createHash('sha256').update(PAGE_SCRIPT).digest('base64')}'; connect-src 'self'; ` +
        "img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    const reply = (res, code, type, body, extra) => {
        res.writeHead(code, Object.assign({
            'Content-Type': type,
            'Content-Length': Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Referrer-Policy': 'no-referrer'
        }, extra || {}));
        res.end(body);
    };
    const json = (res, code, obj) => reply(res, code, 'application/json; charset=utf-8', JSON.stringify(obj));
    const readBody = (req, cb) => {
        let size = 0;
        const parts = [];
        let done = false;
        req.on('data', (c) => {
            size += c.length;
            if (size > BODY_MAX && !done) {
                done = true;
                cb(new Error('too large'));
                req.destroy();
                return;
            }
            parts.push(c);
        });
        req.on('end', () => {
            if (!done) {
                done = true;
                cb(null, Buffer.concat(parts).toString('utf8'));
            }
        });
    };

    const handle = (req, res) => {
        const u = url.parse(req.url, true);
        if (u.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
            reply(res, 200, 'text/html; charset=utf-8', PAGE, { 'Content-Security-Policy': pageCsp });
            return;
        }
        if (!/^\/api\/(state|logs|op|icon)$/.test(u.pathname)) {
            json(res, 404, { error: 'not found' });
            return;
        }
        const ip = req.socket.remoteAddress;
        if (limited(ip)) {
            json(res, 429, { error: 'too many attempts' });
            return;
        }
        if (!authorised(req)) {
            if (req.headers.authorization) {
                failed(ip); // a wrong token; a request without one guesses nothing
            }
            json(res, 401, { error: 'scan the code in the Store' });
            return;
        }
        const fail = (err) => json(res, 502, { error: err.message });
        if (u.pathname === '/api/state' && req.method === 'GET') {
            if (lastState !== null) {
                reply(res, 200, 'application/json; charset=utf-8', lastState);
            } else {
                json(res, 503, { error: 'the updater is not running' });
            }
        } else if (u.pathname === '/api/icon' && req.method === 'GET') {
            const png = icons.has(String(u.query.id || '')) ? icon(String(u.query.id)) : null;
            if (png) {
                reply(res, 200, 'image/png', png);
            } else {
                json(res, 404, { error: 'no icon' });
            }
        } else if (u.pathname === '/api/logs' && req.method === 'GET') {
            const src = String(u.query.src || '');
            if (src === 'updater') {
                json(res, 200, { text: updaterLog() });
            } else if (UNITS.indexOf(src) >= 0) {
                ask({ op: 'logs', unit: src, lines: 300 }).then((msg) => (msg.type === 'logs' ?
                    json(res, 200, { text: String(msg.text || '') }) : json(res, 502, { error: msg.error || 'no log' })), fail);
            } else {
                json(res, 400, { error: 'unknown log' });
            }
        } else if (u.pathname === '/api/op' && req.method === 'POST') {
            if (!/^application\/json\b/.test(req.headers['content-type'] || '')) {
                json(res, 415, { error: 'JSON only' });
                return;
            }
            readBody(req, (err, text) => {
                if (err) {
                    json(res, 413, { error: 'request too large' });
                    return;
                }
                let body;
                try {
                    body = JSON.parse(text);
                } catch (e) {
                    body = null;
                }
                const shape = body && typeof body === 'object' && OPS.hasOwnProperty(body.op) ? OPS[body.op] : null;
                const fields = shape && shape(body);
                if (!fields) {
                    json(res, 400, { error: 'not a request the page can make' });
                    return;
                }
                ask(Object.assign({ op: body.op }, fields)).then((msg) => {
                    if (msg.type === 'error') {
                        json(res, 422, { error: msg.error || 'refused' });
                    } else if (msg.type === 'probe') {
                        json(res, 200, { repo: msg.repo, name: msg.name, status: msg.status, error: msg.error, releases: msg.releases, tags: msg.tags,
                            defaultBranch: msg.defaultBranch, branches: msg.branches, more: msg.more });
                    } else {
                        json(res, 200, { ok: true });
                    }
                }, fail);
            });
        } else {
            json(res, 405, { error: 'method not allowed' });
        }
    };

    /* -- listening: 127.0.0.1 always, the hotspot and uplink addresses while there are -- */
    const servers = new Map(); // host -> { server, up }
    let want = ['127.0.0.1'];
    let only = new Map(); // host -> the one client address it serves
    let bindError = null;
    let retry = null;
    const report = () => emit({
        listening: want.filter((h) => servers.has(h) && servers.get(h).up),
        error: bindError
    });
    const sync = () => {
        clearTimeout(retry);
        retry = null;
        servers.forEach((s, host) => {
            if (want.indexOf(host) < 0) {
                servers.delete(host);
                s.server.close();
            }
        });
        bindError = null;
        want.forEach((host) => {
            if (servers.has(host)) {
                return;
            }
            const server = http.createServer(handle);
            const entry = { server, up: false };
            servers.set(host, entry);
            server.on('connection', (s) => {
                const from = only.get(host);
                if (from && s.remoteAddress !== from) {
                    s.destroy();
                }
            });
            server.maxConnections = 32;
            server.keepAliveTimeout = 5000;
            // longer than a request may wait for the updater (ASK_MS)
            server.setTimeout(ASK_MS + 10000);
            server.on('clientError', (err, s) => s.destroy());
            server.on('error', (err) => {
                if (servers.get(host) === entry) {
                    servers.delete(host);
                }
                bindError = `cannot listen on ${host}:${cfg.port}: ${err.code || err.message}`;
                say(bindError);
                report();
                if (!retry) {
                    retry = setTimeout(sync, RETRY_MS);
                }
            });
            server.listen({ host, port: cfg.port }, () => {
                entry.up = true;
                say(`listening on ${host}:${cfg.port}`);
                report();
            });
        });
        report();
    };

    // the updater has exited
    process.stdout.on('error', () => process.exit(0));
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
        input += d;
        let nl;
        while ((nl = input.indexOf('\n')) >= 0) {
            const line = input.slice(0, nl);
            input = input.slice(nl + 1);
            let msg;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                continue;
            }
            if (!cfg) {
                cfg = msg;
                tokenHash = hash(cfg.token);
                connectUpdater();
                sync();
            } else if (msg.addr !== undefined) {
                // an uplink address that is no host's own (0.x, multicast, broadcast) or is another
                // one served (a lease's mistake) is left out
                const up = msg.uplink && net.isIPv4(String(msg.uplink.addr)) && net.isIPv4(String(msg.uplink.from)) &&
                    !/^(?:0|22[4-9]|2[3-5]\d)\./.test(msg.uplink.addr) && [msg.addr, '127.0.0.1'].indexOf(msg.uplink.addr) < 0 ? msg.uplink : null;
                only = new Map(up ? [[up.addr, up.from]] : []);
                want = ['127.0.0.1'].concat(msg.addr ? [msg.addr] : [], up ? [up.addr] : []);
                sync();
            }
        }
    });
    process.stdin.on('end', () => process.exit(0));
}

/* ---- the page ------------------------------------------------------------------- */

const PAGE_SCRIPT = `
(function () {
'use strict';
var KEY = 'mgu-web-token';
var $ = function (id) { return document.getElementById(id); };
var m = /^#t=([0-9a-f]+)$/.exec(location.hash);
var token = m ? m[1] : null;
try {
  if (m) { sessionStorage.setItem(KEY, m[1]); } else { token = sessionStorage.getItem(KEY); }
} catch (e) { /* private mode: the token lives in this page only */ }

var PHASE = { download: 'Downloading', verify: 'Verifying', install: 'Installing', check: 'Checking', build: 'Building' };
var SOURCE_STATE = { ok: 'Up to date', checking: 'Checking', error: 'Failed', 'auth-needed': 'Sign-in needed', offline: 'Offline' };
var PALETTE = [['#2d7fd6', '#16588e'], ['#ff4b55', '#a8101c'], ['#ffc24d', '#c77700'], ['#5fb4ff', '#1f5fd0'],
  ['#b48cff', '#6a3fd0'], ['#36e0c0', '#118c78'], ['#5be38e', '#1f9a52'], ['#ff8a4c', '#c4501a']];
var ICONS = {
  installed: 'M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4',
  next: 'M9 5l7 7-7 7',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4v4.5H15',
  wifi: 'M2.5 9a14 14 0 0 1 19 0M5.5 12.3a9.5 9.5 0 0 1 13 0M8.7 15.6a5 5 0 0 1 6.6 0M12 19h.01',
  source: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  account: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20a7.5 7.5 0 0 1 15 0',
  route: 'M6 20a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 8a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 16V10a4 4 0 0 1 4-4h6M18 8v6a4 4 0 0 1-4 4H8',
  proxy: 'M12 3l7.5 3v5.5c0 4.4-3.2 8.2-7.5 9.5-4.3-1.3-7.5-5.1-7.5-9.5V6z',
  logs: 'M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 17h6',
  stats: 'M5 20v-7M12 20V5M19 20v-10',
  globe: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.5 12h17M12 3c2.8 3.2 2.8 14.8 0 18M12 3c-2.8 3.2-2.8 14.8 0 18',
  usb: 'M9 2h6v5H9zM7 7h10v9a5 5 0 0 1-10 0zM12 21v1',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M5.5 11h13v10h-13z',
  phone: 'M8 2.5h8a1 1 0 0 1 1 1v17a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1zM11 18.5h2'
};
var st = null;

/* ---- plumbing ---- */

function api(method, path, body) {
  var headers = { Authorization: 'Bearer ' + token };
  if (body) { headers['Content-Type'] = 'application/json'; }
  return fetch(path, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
    .then(function (r) {
      if (r.status === 401) { locked(); throw new Error(''); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { throw new Error(j.error || ('HTTP ' + r.status)); }
        return j;
      });
    });
}
function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) { e.className = cls; }
  if (text !== undefined && text !== null && text !== '') { e.textContent = String(text); }
  return e;
}
function add(parent) {
  for (var i = 1; i < arguments.length; i++) { if (arguments[i]) { parent.appendChild(arguments[i]); } }
  return parent;
}
function svg(name, cls) {
  var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('class', 'i' + (cls ? ' ' + cls : ''));
  s.setAttribute('aria-hidden', 'true');
  var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  s.appendChild(p);
  return s;
}
function button(label, fn, cls) {
  var b = el('button', cls || 'btn', label);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
/* A request to the updater: its answer, or null once its refusal is shown. */
function op(body) {
  showError('');
  return api('POST', '/api/op', body).then(function (j) {
    poll();
    return j;
  }, function (e) {
    if (e.message) { showError(e.message); }
    return null;
  });
}
function showError(msg) {
  var box = $('sheet').hidden ? $('err') : $('sheetErr');
  box.textContent = msg;
  box.hidden = !msg;
}
var last = {};
function changed(key, value) {
  var s = JSON.stringify(value);
  if (last[key] === s) { return false; }
  last[key] = s;
  return true;
}
function clock(ms) {
  var d = new Date(ms);
  return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
}
function size(b) { return !b ? '' : b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB'; }
function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

/* ---- sheets: confirm steps and the Wi-Fi password ---- */

/* o: title, text, input (placeholder), buttons [{ label, cls, run(input) -> promise of truthy to close }]. */
function ask(o) {
  $('sheetTitle').textContent = o.title;
  $('sheetText').textContent = o.text || '';
  $('sheetText').hidden = !o.text;
  var input = $('sheetInput');
  input.value = '';
  input.hidden = !o.input;
  input.placeholder = o.input || '';
  $('sheetErr').hidden = true;
  var box = $('sheetBtns');
  box.textContent = '';
  var first = null;
  o.buttons.forEach(function (b) {
    var btn = button(b.label, function () {
      btn.disabled = true;
      Promise.resolve(b.run(input.value)).then(function (ok) {
        btn.disabled = false;
        if (ok) { closeSheet(); }
      });
    }, 'btn wide ' + (b.cls || 'primary'));
    first = first || btn;
    box.appendChild(btn);
  });
  $('sheetForm').onsubmit = function (ev) {
    ev.preventDefault();
    if (o.input && !first.disabled) { first.onclick(); }
  };
  box.appendChild(button('Cancel', closeSheet, 'btn wide plain'));
  $('sheet').hidden = false;
  $('sheet').className = 'sheet-wrap';
  setTimeout(function () { $('sheet').className = 'sheet-wrap open'; }, 10);
  if (o.input) { input.focus(); }
}
function closeSheet() { $('sheet').hidden = true; }
$('sheetShade').onclick = closeSheet;

/* A control shows what was asked of it until the state says so (or for
 * 10 s), then what the state says; a refused request shows the state. */
var asked = {};
function shown(id, value) {
  var a = asked[id];
  if (a && (a.value === value || Date.now() > a.until)) { delete asked[id]; }
  return asked[id] ? asked[id].value : value;
}
function send(id, value, request) {
  asked[id] = { value: value, until: Date.now() + 10000 };
  op(request).then(function (j) {
    if (!j) { delete asked[id]; }
    update();
  });
}
function switchRow(id, icon, label, sub, on, request) {
  var row = el('label', 'row');
  add(row, add(el('span', 'glyph'), svg(icon)));
  var input = el('input', 'switch');
  input.type = 'checkbox';
  input.id = id;
  input.checked = shown(id, !!on);
  input.onchange = function () { send(id, input.checked, request(input.checked)); };
  add(row, add(el('span', 'txt'), el('span', 't', label), sub ? el('span', 's', sub) : null), input);
  return row;
}

/* ---- the apps and tools (as the Store's store_view.js) ---- */

function notForUnit(c) { return c.compat === 'no' && (c.status === 'update' || c.status === 'available'); }
function listed(c) { return c.compat !== 'no' || !!c.installed; }
function startPending(c) {
  return c.nextStart !== undefined ? c.nextStart === 'install'
    : !!c.pendingReboot && c.kind === 'app' && (c.status === 'update' || c.status === 'available');
}
function isBusy(c, busy) { return !!(busy && busy.id === c.id); }
function setupable(c, busy) {
  return !!c.installed && !!c.needsSetup && c.status !== 'update' && !c.error && !c.queued && !c.blocked && c.compat !== 'no' && !isBusy(c, busy);
}
function removable(c, busy) {
  return c.uninstallable === true && (!!c.installed || c.nextStart === 'install' || !!c.applyFailed) &&
    c.nextStart !== 'remove' && !c.queued && !isBusy(c, busy);
}
function undoable(c, busy) {
  return typeof c.previous === 'string' && !!c.previous && !!c.installed && !c.queued && !c.pendingReboot && !c.nextStart && !isBusy(c, busy);
}
function cancellable(c, busy) { return !!c.queued && c.cancellable === true && !isBusy(c, busy); }
function rowAction(c, busy) {
  if (isBusy(c, busy) || c.queued) { return null; }
  if (c.error && c.applyFailed === 'remove') { return null; }
  var fresh = {};
  for (var k in c) { if (Object.prototype.hasOwnProperty.call(c, k)) { fresh[k] = c[k]; } }
  fresh.error = null;
  if (c.error && setupable(fresh, busy)) { return 'setup'; }
  if (!notForUnit(c) && !c.blocked && (((c.status === 'update' || c.status === 'available') && !startPending(c)) || c.error)) { return 'install'; }
  return setupable(c, busy) ? 'setup' : null;
}
function percent(b) { return b.total ? Math.min(100, Math.floor((100 * b.progress) / b.total)) : 0; }
function target(c) { return c.revision && c.version === c.installed ? c.revision : c.version; }
/* What the row says about the component: [text, tone]. */
function rowState(c, busy) {
  if (isBusy(c, busy)) { return [busy.phase === 'download' ? 'Downloading ' + percent(busy) + '%' : PHASE[busy.phase] || 'Installing', 'blue']; }
  if (c.queued) { return ['Waiting', 'amber']; }
  if (notForUnit(c)) { return ['Not for this head unit', 'amber']; }
  if (c.blocked) { return c.installed ? ['Installed ' + c.installed, ''] : ['Not installable', 'amber']; }
  if (c.error) { return ['Failed', 'red']; }
  if (startPending(c)) { return ['Restart pending', 'amber']; }
  if (c.installed && c.repair && c.status !== 'update') { return ['Not working', 'amber']; }
  if (setupable(c, busy)) { return ['Needs setup', 'amber']; }
  if (c.status === 'update') { return [c.installed + ' → ' + target(c), 'blue']; }
  if (c.status === 'available') { return [c.version, '']; }
  return [c.pendingReboot ? 'Restart pending' : c.installed, c.pendingReboot ? 'amber' : ''];
}
function actionLabel(c, act) {
  return act === 'setup' ? 'Set up' : c.error ? 'Retry' : c.installed ? 'Update' : 'Install';
}
function runAction(c, act) {
  return op(act === 'setup' ? { op: 'setup', id: c.id } : { op: 'install', id: c.id });
}
function titleOf(c) { return c.title || c.id; }
function isTool(c) { return c.kind !== 'app'; }
function sourceOf(c) { return ((st && st.sources) || []).filter(function (s) { return s.id === c.source; })[0] || null; }
/* Where a source's components come from, as the Store shows it: a repo's owner, an address's host, a stick's label. */
function sourceAuthor(s) {
  var label = String(s.label || s.id);
  if (s.usb || s.type === 'usb') { return label; }
  if (/^https:\\/\\//.test(label)) { return label.replace(/^https:\\/\\/([^\\/]+).*$/, '$1'); }
  return label.indexOf('/') > 0 ? label.slice(0, label.indexOf('/')) : label;
}
function byLine(c) {
  var s = sourceOf(c);
  return c.author || (s ? sourceAuthor(s) : c.from || c.source || '');
}
function comps() { return ((st && st.components) || []).filter(listed); }
function find(id) { return ((st && st.components) || []).filter(function (c) { return c.id === id; })[0] || null; }

/* Icons: the component's own picture (fetched once per file), else its letter on its colour. */
var pictures = {};
function picture(c, img) {
  var key = c.id + '\\n' + c.icon;
  var p = pictures[key];
  if (!p) {
    p = pictures[key] = { url: null, waiting: [] };
    fetch('/api/icon?id=' + encodeURIComponent(c.id), { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.blob() : null; })
      .then(function (b) {
        p.url = b ? URL.createObjectURL(b) : '';
        p.waiting.forEach(function (i) { paint(i); });
        p.waiting = [];
      }, function () { p.url = ''; });
  }
  var paint = function (i) {
    if (p.url) { i.src = p.url; }
  };
  if (p.url === null) { p.waiting.push(img); } else { paint(img); }
}
function colors(id) {
  var h = 0;
  for (var i = 0; i < String(id).length; i++) { h = (h * 31 + String(id).charCodeAt(i)) >>> 0; }
  return PALETTE[h % PALETTE.length];
}
/* The component's icon, size px, with the running install's progress around it. */
function iconEl(c, px, busy) {
  var box = el('span', 'ico' + (isTool(c) ? ' tool' : ''));
  box.style.width = box.style.height = px + 'px';
  var tile = el('span', 'tile');
  var col = colors(c.id);
  tile.style.background = 'linear-gradient(145deg,' + col[0] + ',' + col[1] + ')';
  tile.style.fontSize = Math.round(px * 0.42) + 'px';
  tile.textContent = String(titleOf(c)).charAt(0).toUpperCase();
  box.appendChild(tile);
  if (c.icon) {
    var img = el('img');
    img.alt = '';
    tile.appendChild(img);
    picture(c, img);
  }
  if (isBusy(c, busy) || c.queued) {
    // the ring follows the tile's shape, 5 px outside it; pathLength 100 makes the dash a percentage
    var k = 100 / (px + 10);
    var ns = 'http://www.w3.org/2000/svg';
    var ring = document.createElementNS(ns, 'svg');
    ring.setAttribute('viewBox', '0 0 100 100');
    var spin = !c.queued && !(busy.phase === 'download' && busy.total);
    ring.setAttribute('class', 'ring' + (c.queued ? ' queued' : spin ? ' spin' : ''));
    ring.setAttribute('stroke-width', (3 * k).toFixed(2));
    var shape = function (cls) {
      var e;
      if (isTool(c)) {
        e = document.createElementNS(ns, 'circle');
        e.setAttribute('cx', '50');
        e.setAttribute('cy', '50');
        e.setAttribute('r', (50 - 2.5 * k).toFixed(2));
        e.setAttribute('transform', 'rotate(-90 50 50)');
      } else {
        e = document.createElementNS(ns, 'rect');
        e.setAttribute('x', (2.5 * k).toFixed(2));
        e.setAttribute('y', (2.5 * k).toFixed(2));
        e.setAttribute('width', (100 - 5 * k).toFixed(2));
        e.setAttribute('height', (100 - 5 * k).toFixed(2));
        e.setAttribute('rx', ((0.23 * px + 2.5) * k).toFixed(2));
      }
      e.setAttribute('pathLength', '100');
      e.setAttribute('class', cls);
      return e;
    };
    var arc = shape('arc');
    var part = c.queued ? 0 : spin ? 25 : percent(busy);
    arc.setAttribute('stroke-dasharray', part + ' 100');
    add(ring, shape('track'), arc);
    box.appendChild(ring);
  }
  return box;
}

function confirmRemove(c) {
  var all = (st && st.components) || [];
  var tools = (Array.isArray(c.requiredAlone) ? c.requiredAlone : []).map(function (id) {
    return all.filter(function (x) { return x.id === id && x.installed; })[0];
  }).filter(Boolean);
  var buttons = [{ label: 'Remove', cls: 'danger', run: function () { return op({ op: 'uninstall', id: c.id }); } }];
  if (tools.length) {
    buttons.push({ label: 'Remove all', cls: 'quiet', run: function () {
      return op({ op: 'uninstall', id: c.id, tools: tools.map(function (t) { return t.id; }) });
    } });
  }
  ask({ title: 'Remove ' + titleOf(c) + (c.installed ? ' ' + c.installed : '') + '?', buttons: buttons,
    text: tools.length ? 'Tools only it uses: ' + tools.map(function (t) { return titleOf(t) + ' ' + t.installed; }).join(', ') : '' });
}
function confirmUndo(c) {
  ask({ title: 'Back to ' + titleOf(c) + ' ' + c.previous + '?', buttons: [{ label: 'Undo update', run: function () { return op({ op: 'rollback', id: c.id }); } }] });
}

/* A component's row: icon, name, state, and its one action. */
function compRow(c, busy) {
  var row = el('div', 'row link comp');
  row.onclick = function () { go('app', c.id); };
  var s = rowState(c, busy);
  add(row, iconEl(c, 48, busy),
    add(el('span', 'txt'), el('span', 't', titleOf(c)), add(el('span', 's'), s[1] ? el('span', 'tone ' + s[1], s[0]) : el('span', null, s[0]),
      byLine(c) ? el('span', null, ' · ' + byLine(c)) : null)));
  var act = rowAction(c, busy);
  if (act) {
    var b = button(actionLabel(c, act), function (ev) {
      ev.stopPropagation();
      runAction(c, act);
    }, 'pill' + (c.status === 'update' || c.error ? ' primary' : ''));
    row.appendChild(b);
  } else if (cancellable(c, busy)) {
    row.appendChild(button('Cancel', function (ev) {
      ev.stopPropagation();
      op({ op: 'cancel', id: c.id });
    }, 'pill'));
  } else {
    row.appendChild(svg('next', 'chev'));
  }
  return row;
}
function list(rows, empty) {
  var box = el('div', 'list');
  rows.forEach(function (r) { box.appendChild(r); });
  if (!rows.length) { box.appendChild(el('div', 'empty', empty)); }
  return box;
}

function statusLine(s) {
  if (s.rebooting) { return ['Restarting', 'amber']; }
  if (s.safeMode) { return ['Safe mode', 'amber']; }
  var c = s.catalog || {};
  if (c.checking) { return ['Checking for updates', 'blue']; }
  var checked = c.checkedAt ? 'checked ' + clock(c.checkedAt) : 'not checked yet';
  if (!s.online) { return ['Offline, ' + checked, 'amber']; }
  if (c.error) { return ['Check failed: ' + c.error, 'red']; }
  // counted as the Store counts them: the running and waiting ones too
  var n = comps().filter(function (x) { return x.status === 'update' && !notForUnit(x) && !x.blocked && !startPending(x); }).length;
  return [(n ? plural(n, 'update') : 'Up to date') + ', ' + checked, n ? 'blue' : ''];
}
function updates() {
  var busy = st && st.busy;
  return comps().filter(function (c) { return c.installed && c.status === 'update' && rowAction(c, busy) === 'install'; });
}

/* ---- pages ---- */

/* Each page builds its fixed parts when it opens (so its forms keep what is
 * typed while it is open) and fills its changing parts from the state. */
var pages = {};
var route = { name: 'store', id: null };
var page = null;

function header(title, withCheck) {
  var h = el('div', 'head');
  add(h, add(el('div', 'grow'), el('h1', null, title), withCheck ? el('div', 'status', '') : null));
  if (withCheck) {
    var b = button('', function () { op({ op: 'check' }); }, 'icon-btn check');
    b.setAttribute('aria-label', 'Check for updates');
    b.appendChild(svg('refresh'));
    h.appendChild(b);
  }
  return h;
}
function fillHeader(root) {
  var line = statusLine(st);
  var status = root.firstChild.firstChild.lastChild;
  status.textContent = line[0];
  status.className = 'status ' + line[1];
  var check = root.firstChild.lastChild;
  if (check && check.tagName === 'BUTTON') {
    check.disabled = !!(st.catalog && st.catalog.checking) || !st.online;
    check.className = 'icon-btn check' + (st.catalog && st.catalog.checking ? ' busy' : '');
  }
}

var filter = 'all';
pages.store = {
  title: 'Store',
  build: function (root) {
    root.appendChild(header('Store', true));
    var seg = el('div', 'seg');
    [['all', 'All'], ['app', 'Apps'], ['tool', 'Tools']].forEach(function (f) {
      var b = button(f[1], function () { filter = f[0]; last.store = null; update(); }, 'seg-btn');
      b.setAttribute('data-f', f[0]);
      seg.appendChild(b);
    });
    root.appendChild(seg);
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    fillHeader(root);
    var seg = root.children[1];
    for (var i = 0; i < seg.children.length; i++) {
      seg.children[i].className = 'seg-btn' + (seg.children[i].getAttribute('data-f') === filter ? ' on' : '');
    }
    if (!changed('store', [filter, comps(), st.busy || null, st.sources || []])) { return; }
    var busy = st.busy;
    var all = comps().filter(function (c) { return filter === 'all' || (filter === 'tool') === isTool(c); });
    var fresh = all.filter(function (c) { return !c.installed; });
    var have = all.filter(function (c) { return c.installed; });
    var slot = root.children[2];
    slot.textContent = '';
    add(slot, el('h2', null, 'Available'), list(fresh.map(function (c) { return compRow(c, busy); }), 'Everything here is installed'),
      el('h2', null, 'Installed'), list(have.map(function (c) { return compRow(c, busy); }), 'Nothing installed'));
  }
};
pages.installed = {
  title: 'Installed',
  build: function (root) {
    root.appendChild(header('Installed', true));
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    fillHeader(root);
    if (!changed('installed', [comps(), st.busy || null, st.sources || []])) { return; }
    var busy = st.busy;
    var have = comps().filter(function (c) { return c.installed; });
    var slot = root.children[1];
    slot.textContent = '';
    var ups = updates();
    if (ups.length) {
      slot.appendChild(button('Update all (' + ups.length + ')', function () {
        // the Store's own update last: it closes the Store
        ups.filter(function (c) { return c.id !== 'robertn_store'; }).concat(ups.filter(function (c) { return c.id === 'robertn_store'; }))
          .reduce(function (p, c) { return p.then(function () { return op({ op: 'install', id: c.id }); }); }, Promise.resolve());
      }, 'btn wide primary'));
    }
    add(slot, el('h2', null, 'Apps'), list(have.filter(function (c) { return !isTool(c); }).map(function (c) { return compRow(c, busy); }), 'No apps installed'),
      el('h2', null, 'Head-unit tools'), list(have.filter(isTool).map(function (c) { return compRow(c, busy); }), 'No tools installed'));
  }
};
pages.app = {
  title: '',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var c = find(route.id);
    var busy = st.busy;
    if (!changed('app', [c, busy && busy.id === route.id ? busy : null, st.sources || []])) { return; }
    var slot = root.firstChild;
    slot.textContent = '';
    if (!c) {
      slot.appendChild(el('div', 'empty', 'No longer listed'));
      return;
    }
    $('barTitle').textContent = titleOf(c);
    var s = sourceOf(c);
    var hero = add(el('div', 'hero'), iconEl(c, 96, busy),
      add(el('div', 'grow'), el('h1', null, titleOf(c)), el('div', 'by', [byLine(c), isTool(c) ? 'Head-unit tool' : 'App'].filter(Boolean).join(' · '))));
    slot.appendChild(hero);
    var acts = el('div', 'acts');
    var act = rowAction(c, busy);
    if (isBusy(c, busy)) {
      var bar = el('div', 'progress');
      var fill = el('span');
      fill.style.width = (busy.phase === 'download' && busy.total ? percent(busy) : 100) + '%';
      bar.appendChild(fill);
      add(acts, add(el('div', 'busyline'), el('span', null, PHASE[busy.phase] || 'Installing'),
        el('span', 'num', busy.phase === 'download' && busy.total ? size(busy.progress) + ' of ' + size(busy.total) : '')), bar);
    } else if (c.queued) {
      acts.appendChild(el('div', 'busyline', 'Waiting'));
    }
    if (act) { acts.appendChild(button(actionLabel(c, act) + (act === 'install' && !c.error ? ' ' + target(c) : ''), function () { runAction(c, act); }, 'btn wide primary')); }
    if (cancellable(c, busy)) { acts.appendChild(button('Cancel', function () { return op({ op: 'cancel', id: c.id }); }, 'btn wide quiet')); }
    if (undoable(c, busy)) { acts.appendChild(button('Undo update', function () { confirmUndo(c); }, 'btn wide quiet')); }
    if (removable(c, busy)) { acts.appendChild(button('Remove', function () { confirmRemove(c); }, 'btn wide quiet danger-text')); }
    if (acts.firstChild) { slot.appendChild(acts); }
    if (c.error && !isBusy(c, busy)) { slot.appendChild(el('div', 'note red', c.error)); }
    var notes = [];
    if (notForUnit(c)) { notes.push('Not for this head unit'); }
    if (c.blocked) { notes.push(c.blocked); }
    if (setupable(c, busy)) { notes.push('Needs setup'); } else if (c.pendingReboot) { notes.push('Restart the head unit to finish'); }
    if (c.problem) { notes.push(c.problem); }
    notes.forEach(function (n) { slot.appendChild(el('div', 'note amber', n)); });
    if (c.description) { slot.appendChild(el('p', 'desc', c.description)); }
    var facts = [['Installed', c.installed || 'No'], ['Available', c.status === 'update' || c.status === 'available' ? target(c) : ''],
      ['Size', size(c.size)], ['Source', s ? s.label || s.id : c.from || c.source || ''], ['Id', c.installAs || c.id]];
    var dl = el('div', 'list facts');
    facts.filter(function (f) { return f[1]; }).forEach(function (f) {
      dl.appendChild(add(el('div', 'row bare'), el('span', 'txt t', f[0]), el('span', 'val', f[1])));
    });
    add(slot, el('h2', null, 'Details'), dl);
  }
};

/* Settings: a row that opens a page. */
function navRow(icon, label, value, to) {
  var row = el('div', 'row link');
  row.onclick = function () { go(to); };
  add(row, add(el('span', 'glyph'), svg(icon)), add(el('span', 'txt'), el('span', 't', label)), value ? el('span', 'val', value) : null, svg('next', 'chev'));
  return row;
}
function wifiOf() { var u = st && st.uplink; return u && u.wifi && typeof u.wifi === 'object' ? u.wifi : null; }
pages.settings = {
  title: 'Settings',
  build: function (root) {
    root.appendChild(header('Settings', false));
    root.appendChild(el('div', 'slot'));
  },
  update: function (root) {
    var u = st.uplink;
    var w = wifiOf();
    var px = st.proxy;
    if (!changed('settings', [(st.sources || []).length, (st.tokens || []).length, u ? [u.device, u.state, w && w.link, w && w.ssid] : null,
      px || null, st.stats || null, st.updater || null, asked.stats || null])) { return; }
    var slot = root.children[1];
    slot.textContent = '';
    add(slot, el('h2', null, 'Where apps come from'), list([
      navRow('source', 'Sources', String((st.sources || []).length), 'sources'),
      navRow('account', 'GitHub accounts', String((st.tokens || []).length), 'accounts')]));
    var net = [];
    if (w) { net.push(navRow('wifi', 'Wi-Fi', wifiState(w)[0], 'wifi')); }
    if (u) { net.push(navRow('route', 'Connection', u.device ? groupOf(u.device.kind) : 'Offline', 'connection')); }
    if (px) { net.push(navRow('proxy', 'Proxy', px.on ? px.kind || 'On' : 'Off', 'proxy')); }
    if (net.length) { add(slot, el('h2', null, 'Internet'), list(net)); }
    if (st.stats && typeof st.stats.on === 'boolean') {
      add(slot, el('h2', null, 'Privacy'), list([switchRow('stats', 'stats', 'Share anonymous usage statistics', '', st.stats.on,
        function (on) { return { op: 'stats', on: on }; })]));
    }
    add(slot, el('h2', null, 'Troubleshooting'), list([navRow('logs', 'Logs', '', 'logs')]));
    slot.appendChild(el('p', 'foot', 'Updater ' + ((st.updater && st.updater.version) || '?')));
  }
};

/* ---- sources and accounts ---- */

function channelLabel(c) {
  if (c === 'releases') { return 'Releases'; }
  if (c === 'tags') { return 'Tags'; }
  if (c === 'branch') { return 'Default branch'; }
  return /^branch:/.test(c) ? 'Branch ' + c.slice(7) : c;
}
function tokenName(t) { return t.label || t.login || t.id; }
function sourceRow(s) {
  var row = el('div', 'row');
  var sub = [s.channel ? channelLabel(s.channel) : '', SOURCE_STATE[s.status] || s.status,
    s.components !== undefined && s.components !== null ? plural(s.components, 'component') : ''].filter(Boolean).join(' · ');
  add(row, add(el('span', 'glyph'), svg(s.usb || s.type === 'usb' ? 'usb' : s.type === 'https' ? 'globe' : 'source')),
    add(el('span', 'txt'), el('span', 't', s.label || s.id), el('span', 's' + (s.status === 'error' || s.status === 'auth-needed' ? ' amber' : ''), sub),
      s.error ? el('span', 's red', s.error) : null));
  if (!s.builtin && !s.usb) {
    row.appendChild(button('Remove', function () {
      ask({ title: 'Remove source?', text: s.label || s.id, buttons: [{ label: 'Remove', cls: 'danger',
        run: function () { return op({ op: 'source-remove', id: s.id }); } }] });
    }, 'pill quiet'));
  }
  return row;
}

/* What is typed in Add source, as the Store's store_view.js parseSource takes it:
 * { type: 'github', repo, channel? }, { type: 'https', url }, or null. */
var REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\\/[A-Za-z0-9._-]{1,100}$/;
var BRANCH = /^[A-Za-z0-9._][A-Za-z0-9._\\/-]{0,199}$/;
var HTTPS = /^https:\\/\\/[^\\/\\s]+\\/\\S*$/;
var BARE_HOST = /^[^\\/\\s:.]+(?:\\.[^\\/\\s:.]+)+(?::\\d+)?\\//;
var GITHUB_HOST = /^(?:https?:\\/\\/)?(?:www\\.)?github\\.com(?:\\/|$)/i;
var GITHUB_REPO = /^(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/([^\\/\\s]+\\/[^\\/\\s]+?)(?:\\.git)?(?:\\/tree\\/(\\S+?))?\\/?$/i;
function branchName(text) {
  var b;
  try { b = decodeURIComponent(String(text || '')).trim(); } catch (e) { return null; }
  return BRANCH.test(b) && b.indexOf('..') < 0 && !/\\/$|\\.lock$/.test(b) ? b : null;
}
function parseSource(text) {
  var t = String(text || '').trim();
  var gh = GITHUB_REPO.exec(t);
  if (gh) {
    var branch = gh[2] === undefined ? '' : branchName(gh[2]);
    if (!REPO.test(gh[1]) || branch === null) { return null; }
    return branch ? { type: 'github', repo: gh[1], channel: 'branch:' + branch } : { type: 'github', repo: gh[1] };
  }
  if (GITHUB_HOST.test(t)) { return null; }
  var repo = t.replace(/\\/$/, '').replace(/\\.git$/i, '');
  if (REPO.test(repo)) { return { type: 'github', repo: repo }; }
  var u = BARE_HOST.test(t) ? 'https://' + t : t.replace(/^https:\\/\\//i, 'https://');
  return HTTPS.test(u) && u.length <= 2048 ? { type: 'https', url: u } : null;
}
/* What a repository can be added on (the updater's source-probe answer): [[channel, label]]. */
function pickOptions(p) {
  if (!p || p.status !== 'ok') { return []; }
  var out = [];
  if (p.releases) { out.push(['releases', 'Releases']); }
  if (p.tags) { out.push(['tags', 'Tags']); }
  (p.branches || []).forEach(function (b) {
    if (branchName(b) === b) { out.push(['branch:' + b, b === p.defaultBranch ? b + ' (default branch)' : b]); }
  });
  return out;
}
var PROBE_NOTE = { 'auth-needed': 'Not found or private', offline: 'Offline', 'rate-limited': 'GitHub limit reached. Try later or sign in.' };

/* The repository being added: asked about on leaving the box or on Add; Add
 * adds it on the one thing it has, or lists what it has to pick from. */
var adding = { repo: null, seq: 0, probe: null, asking: false, wanted: false, tokens: '' };
function addNote(text) {
  $('addNote').textContent = text;
  $('addNote').hidden = !text;
}
function resetAdd() {
  adding = { repo: null, seq: adding.seq + 1, probe: null, asking: false, wanted: false, tokens: adding.tokens };
  $('pick').hidden = true;
  $('pickAuth').hidden = true;
  $('addSubmit').disabled = false;
  addNote('');
}
function addSource(body) {
  $('addSubmit').disabled = true;
  return op(body).then(function (j) {
    if (route.name !== 'sources') { return; }
    $('addSubmit').disabled = false;
    if (j) {
      $('addValue').value = '';
      resetAdd();
    }
  });
}
function addOn(repo, channel) {
  var body = { op: 'source-add', type: 'github', repo: repo };
  if (channel) { body.channel = channel; }
  return addSource(body);
}
/* The answer for the typed repository: added, its choices listed, or why not. */
function answered(wanted) {
  var p = adding.probe;
  var opts = pickOptions(p);
  var name = p.name || adding.repo;
  $('pick').hidden = true;
  $('pickAuth').hidden = p.status !== 'auth-needed';
  if (p.status === 'ok' && opts.length > 1) {
    var box = $('pickList');
    box.textContent = '';
    opts.forEach(function (o) {
      var row = el('div', 'row link');
      row.onclick = function () { addOn(name, o[0]); };
      add(row, add(el('span', 'glyph'), svg(o[0] === 'releases' || o[0] === 'tags' ? 'installed' : 'source')),
        add(el('span', 'txt'), el('span', 't', o[1])), svg('next', 'chev'));
      box.appendChild(row);
    });
    $('pickTitle').textContent = 'Add ' + name + ' from';
    $('pick').hidden = false;
    addNote('');
    return;
  }
  if (p.status === 'ok') {
    addNote('');
    if (wanted) { addOn(name, opts.length ? opts[0][0] : null); }
    return;
  }
  addNote(PROBE_NOTE[p.status] || p.error || p.status);
}
function probeRepo(repo, wanted) {
  // a check that failed (offline, no answer, the GitHub limit) is asked again
  var kept = adding.asking || (adding.probe && (adding.probe.status === 'ok' || adding.probe.status === 'auth-needed'));
  if (repo === adding.repo && kept) {
    adding.wanted = adding.wanted || wanted;
    if (adding.probe) { answered(adding.wanted); }
    return;
  }
  resetAdd();
  adding.repo = repo;
  adding.asking = true;
  adding.wanted = wanted;
  var seq = adding.seq;
  addNote('Checking');
  $('addSubmit').disabled = true;
  api('POST', '/api/op', { op: 'source-probe', repo: repo }).then(function (p) {
    if (seq !== adding.seq) { return; }
    adding.asking = false;
    adding.probe = p;
    $('addSubmit').disabled = false;
    answered(adding.wanted);
  }, function (e) {
    if (seq !== adding.seq) { return; }
    adding.asking = false;
    adding.probe = { status: 'error', error: e.message || 'Failed' };
    $('addSubmit').disabled = false;
    answered(false);
  });
}
pages.sources = {
  title: 'Sources',
  build: function (root) {
    var form = el('form', 'addbox');
    form.id = 'addForm';
    var input = el('input', 'field');
    input.id = 'addValue';
    input.setAttribute('aria-label', 'Source');
    input.placeholder = 'owner/repo or https://…';
    ['autocapitalize', 'autocorrect', 'autocomplete'].forEach(function (a) { input.setAttribute(a, 'off'); });
    input.setAttribute('spellcheck', 'false');
    var submit = el('button', 'btn primary', 'Add');
    submit.id = 'addSubmit';
    add(form, input, submit);
    var note = el('p', 'note-line');
    note.id = 'addNote';
    note.hidden = true;
    var pick = el('div', 'pick');
    pick.id = 'pick';
    pick.hidden = true;
    var pickTitle = el('h2');
    pickTitle.id = 'pickTitle';
    var pickList = el('div', 'list');
    pickList.id = 'pickList';
    add(pick, pickTitle, pickList);
    var auth = el('div', 'acts');
    auth.id = 'pickAuth';
    auth.hidden = true;
    var signIn = button('Sign in with GitHub', function () { op({ op: 'login-start' }); }, 'btn wide primary');
    signIn.id = 'pickSignIn';
    add(auth, signIn, button('Add a token', function () {
      ask({ title: 'Add a token', input: 'Paste a token', buttons: [{ label: 'Add', run: function (v) {
        return v.trim() ? op({ op: 'token-add', token: v.trim() }) : false;
      } }] });
    }, 'btn wide quiet'));
    add(root, form, note, pick, auth, el('h2', null, 'Sources'), el('div', 'slot'));
    resetAdd();
    input.oninput = function () {
      var s = parseSource(input.value);
      if (!s || s.type !== 'github' || s.channel || s.repo !== adding.repo) { resetAdd(); }
    };
    input.onchange = function () {
      var s = parseSource(input.value);
      if (s && s.type === 'github' && !s.channel) { probeRepo(s.repo, false); }
    };
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      var s = parseSource(v);
      if (!s) {
        addNote('Not owner/repo or https://host/path');
        return;
      }
      if (s.type === 'https') {
        addSource({ op: 'source-add', type: 'https', url: s.url });
      } else if (s.channel) {
        addOn(s.repo, s.channel);
      } else {
        probeRepo(s.repo, true);
      }
    };
  },
  // an answer that comes after leaving is dropped
  leave: function () { adding.seq++; },
  update: function (root) {
    $('pickSignIn').hidden = !st.signin;
    if (!changed('sources', st.sources || [])) { return; }
    var slot = root.lastChild;
    slot.textContent = '';
    slot.appendChild(list((st.sources || []).map(sourceRow), 'No sources'));
  }
};
pages.accounts = {
  title: 'GitHub accounts',
  build: function (root) {
    var form = el('form', 'addbox');
    var input = el('input', 'field');
    input.id = 'tokenValue';
    input.type = 'password';
    input.placeholder = 'Paste a token';
    input.setAttribute('aria-label', 'Token');
    input.setAttribute('autocomplete', 'off');
    add(form, input, el('button', 'btn primary', 'Add'));
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      op({ op: 'token-add', token: v }).then(function (j) { if (j) { input.value = ''; } });
    };
    var signIn = button('Sign in with GitHub', function () { op({ op: 'login-start' }); }, 'btn wide quiet');
    signIn.id = 'loginStart';
    add(root, form, signIn, el('h2', null, 'Accounts'), el('div', 'slot'));
  },
  update: function (root) {
    $('loginStart').hidden = !st.signin || !!st.login;
    if (!changed('accounts', [st.tokens || [], st.sources || []])) { return; }
    var sources = st.sources || [];
    var slot = root.lastChild;
    slot.textContent = '';
    slot.appendChild(list((st.tokens || []).map(function (t) {
      var used = (t.usedBy || []).map(function (id) {
        var s = sources.filter(function (x) { return x.id === id; })[0];
        return s ? (s.label || s.id) : id;
      });
      var row = el('div', 'row');
      add(row, add(el('span', 'glyph'), svg('account')), add(el('span', 'txt'), el('span', 't', tokenName(t)),
        el('span', 's', used.length ? 'Reads ' + used.join(', ') : 'Not used yet'), t.rejected ? el('span', 's red', 'Rejected by GitHub') : null),
        button('Remove', function () {
          ask({ title: 'Remove account?', text: tokenName(t), buttons: [{ label: 'Remove', cls: 'danger',
            run: function () { return op({ op: 'token-remove', id: t.id }); } }] });
        }, 'pill quiet'));
      return row;
    }), 'No accounts'));
  }
};

/* ---- Wi-Fi and the connection (as the Store's store_ui.js) ---- */

var PROJECTION = { carplay: 'CarPlay', 'android-auto': 'Android Auto' };
var GROUPS = [['', 'Automatic', [], 'route'], ['wifi', 'Wi-Fi', ['wifi'], 'wifi'], ['usb', 'USB', ['usb', 'usbecm'], 'usb'], ['phone', 'Phone', ['rndis', 'ncm', 'iphone'], 'phone']];
function groupOf(kind) {
  var g = GROUPS.filter(function (x) { return x[2].indexOf(kind) >= 0; })[0];
  return g ? g[1] : kind;
}
function wifiState(w) {
  var at = w.ssid ? ' · ' + w.ssid : '';
  if (w.link === 'unavailable') { return ['Unavailable', '']; }
  if (w.link === 'failed') { return ['Failed', 'amber']; }
  if (w.error && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) { return ['Error', 'amber']; }
  return { online: ['Online' + at, 'green'], connected: ['Connected' + at, 'blue'], connecting: ['Connecting' + at, 'blue'], off: ['Not used', ''] }[w.link] ||
    ['Not connected', ''];
}
function joinedLink(w) { return ['online', 'connected'].indexOf(w.link) >= 0; }
function bandOf(w) {
  var f = w.freq;
  if (!joinedLink(w) || typeof f !== 'number') { return ''; }
  return f >= 2400 && f < 2500 ? '2.4 GHz' : f >= 4900 && f < 5900 ? '5 GHz' : '';
}
function wifiNote(w) {
  if (w.error) { return w.error; }
  var name = w.enabled && PROJECTION[w.paused];
  if (name && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) { return 'Paused for wireless ' + name; }
  if (w.fiveOnly && joinedLink(w)) {
    return /iphone/i.test(w.ssid || '') ? 'On the iPhone, turn on Maximize Compatibility' : 'This network is 5 GHz only: CarPlay audio may drop';
  }
  return '';
}
function bars(dbm) { return typeof dbm !== 'number' ? 0 : dbm >= -60 ? 3 : dbm >= -72 ? 2 : 1; }
function wifiNets(w) {
  if (!w.enabled) { return []; }
  var scan = (Array.isArray(w.networks) ? w.networks : []).filter(function (n) { return n && n.ssid; });
  var away = (Array.isArray(w.saved) ? w.saved : []).filter(function (s) {
    return !scan.some(function (n) { return n.ssid === s; });
  }).map(function (ssid) { return { ssid: ssid, saved: true, away: true }; });
  return scan.filter(function (n) { return n.current; }).concat(scan.filter(function (n) { return !n.current; }), away);
}
function join(n) {
  if (n.saved || !n.secure) {
    op({ op: 'wifi-connect', ssid: n.ssid });
    return;
  }
  ask({ title: n.ssid, input: 'Password', buttons: [{ label: 'Join', run: function (psk) {
    if (!/^[\\x20-\\x7e]{8,63}$/.test(psk)) {
      showError('A Wi-Fi password is 8 to 63 letters, digits and symbols');
      return false;
    }
    return op({ op: 'wifi-connect', ssid: n.ssid, psk: psk });
  } }] });
}
function signal(n) {
  var s = el('span', 'bars b' + bars(n.signal));
  for (var i = 0; i < 3; i++) { s.appendChild(el('span')); }
  return s;
}
function netRow(w, n) {
  var joined = n.current && joinedLink(w);
  var status = n.away ? 'Saved, not in range' : n.current ? { online: 'Online', connected: 'Connected', connecting: 'Connecting' }[w.link] || 'Saved'
    : n.saved ? 'Saved' : n.secure ? 'Secured' : 'Open';
  var row = el('div', 'row' + (!n.away && !joined ? ' link' : ''));
  if (!n.away && !joined) { row.onclick = function () { join(n); }; }
  add(row, n.away ? add(el('span', 'glyph'), svg('wifi')) : signal(n),
    add(el('span', 'txt'), el('span', 't', n.ssid), el('span', 's' + (n.current ? ' green' : ''), [status, joined && bandOf(w)].filter(Boolean).join(' · '))),
    n.secure && !n.saved ? svg('lock', 'chev') : null);
  if (n.saved) {
    row.appendChild(button('Forget', function (ev) {
      ev.stopPropagation();
      ask({ title: 'Forget network?', text: n.ssid, buttons: [{ label: 'Forget', cls: 'danger',
        run: function () { return op({ op: 'wifi-forget', ssid: n.ssid }); } }] });
    }, 'pill quiet'));
  }
  return row;
}
pages.wifi = {
  title: 'Wi-Fi',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var w = wifiOf();
    var slot = root.firstChild;
    if (!changed('wifi', [w, asked.wifiOn || null, asked.wifi5 || null])) { return; }
    slot.textContent = '';
    if (!w) {
      slot.appendChild(el('div', 'empty', 'Wi-Fi is not available on this head unit'));
      return;
    }
    var s = wifiState(w);
    var scanning = !!(w.scanning || w.link === 'scanning');
    var card = add(el('div', 'card state'), add(el('span', 'glyph big ' + s[1]), svg('wifi')),
      add(el('div', 'txt'), el('span', 't', s[0]), el('span', 's', [w.ip && 'IP ' + w.ip, typeof w.signal === 'number' ? w.signal + ' dBm' : ''].filter(Boolean).join(' · '))));
    slot.appendChild(card);
    if (wifiNote(w)) { slot.appendChild(el('div', 'note amber', wifiNote(w))); }
    var toggles = [switchRow('wifiOn', 'wifi', 'Use Wi-Fi', '', w.enabled, function (on) { return { op: 'wifi-enable', on: on }; })];
    if (w.enabled && typeof w.allow5ghz === 'boolean') {
      toggles.push(switchRow('wifi5', 'wifi', 'Allow 5 GHz', 'May cause CarPlay issues', w.allow5ghz, function (on) { return { op: 'wifi-5ghz', on: on }; }));
    }
    slot.appendChild(list(toggles));
    if (!w.enabled) { return; }
    var head = add(el('div', 'h2row'), el('h2', null, 'Networks'));
    var scan = button(scanning ? 'Scanning' : 'Scan', function () { op({ op: 'wifi-scan' }); }, 'pill quiet' + (scanning ? ' busy' : ''));
    scan.disabled = scanning || w.link === 'unavailable' || w.link === 'failed';
    head.appendChild(scan);
    add(slot, head, list(wifiNets(w).map(function (n) { return netRow(w, n); }), scanning ? 'Scanning' : 'No networks found'));
  }
};
pages.connection = {
  title: 'Connection',
  build: function (root) { root.appendChild(el('div', 'slot')); },
  update: function (root) {
    var u = st.uplink;
    var slot = root.firstChild;
    if (!changed('connection', [u || null, asked.prefer || null, asked.usbPhone || null])) { return; }
    slot.textContent = '';
    if (!u) {
      slot.appendChild(el('div', 'empty', 'No internet driver on this head unit'));
      return;
    }
    var using = u.device ? groupOf(u.device.kind) : '';
    slot.appendChild(add(el('div', 'card state'), add(el('span', 'glyph big ' + (u.state === 'online' ? 'green' : u.device ? 'blue' : '')), svg('route')),
      add(el('div', 'txt'), el('span', 't', u.device ? (u.state === 'online' ? 'Online' : 'Connecting') + ' through ' + using : 'Offline'),
        el('span', 's', u.device && u.device.name ? u.device.name : ''))));
    var preferred = shown('prefer', u.preferred || '');
    add(slot, el('h2', null, 'Try first'), list(GROUPS.map(function (g) {
      var row = el('div', 'row link');
      row.onclick = function () { send('prefer', g[0], { op: 'uplink-prefer', kind: g[0] }); };
      add(row, add(el('span', 'glyph'), svg(g[3])), add(el('span', 'txt'), el('span', 't', g[1]), g[1] === using ? el('span', 's green', 'In use') : null),
        g[0] === preferred ? svg('check', 'chev on') : null);
      return row;
    })));
    if (typeof u.usbPhone === 'boolean') {
      slot.appendChild(list([switchRow('usbPhone', 'usb', 'Phone over USB', '', u.usbPhone, function (on) { return { op: 'usb-phone', on: on }; })]));
    }
  }
};
pages.proxy = {
  title: 'Proxy',
  build: function (root) {
    var form = el('form', 'addbox');
    var input = el('input', 'field');
    input.id = 'proxyValue';
    input.placeholder = 'socks5://192.168.8.1:7891';
    input.setAttribute('aria-label', 'Proxy');
    ['autocapitalize', 'autocorrect', 'autocomplete'].forEach(function (a) { input.setAttribute(a, 'off'); });
    input.setAttribute('spellcheck', 'false');
    add(form, input, el('button', 'btn primary', 'Save'));
    form.onsubmit = function (ev) {
      ev.preventDefault();
      var v = input.value.trim();
      if (!v) { return; }
      op({ op: 'proxy-set', url: v }).then(function (j) { if (j) { input.value = ''; } });
    };
    add(root, el('div', 'slot'), form);
  },
  update: function (root) {
    var px = st.proxy || { on: false };
    if (!changed('proxy', px)) { return; }
    var slot = root.firstChild;
    slot.textContent = '';
    var row = add(el('div', 'card state'), add(el('span', 'glyph big ' + (px.error ? 'amber' : px.on ? 'green' : '')), svg('proxy')),
      add(el('div', 'txt'), el('span', 't', px.on ? (px.kind || 'Proxy') + (px.address ? ' ' + px.address : '') : 'Off'), px.error ? el('span', 's amber', px.error) : null));
    if (px.on) { row.appendChild(button('Turn off', function () { op({ op: 'proxy-set', url: '' }); }, 'pill quiet')); }
    slot.appendChild(row);
  }
};

/* ---- logs ---- */

function logName(src) { return src === 'updater' ? 'mgu-updater.log' : src + '.log'; }
function save(name, text) {
  var a = el('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
}
function copy(text) {
  var t = el('textarea', 'offscreen');
  t.value = text;
  t.setAttribute('readonly', '');
  document.body.appendChild(t);
  t.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { /* none */ }
  document.body.removeChild(t);
  showError(ok ? '' : 'Copy failed: use Download');
}
var logShown = { src: null, text: '' };
pages.logs = {
  title: 'Logs',
  build: function (root) {
    var all = button('Download all logs', function () {
      all.disabled = true;
      var srcs = [];
      var opts = $('logSrc').options;
      for (var i = 0; i < opts.length; i++) { srcs.push(opts[i].value); }
      var parts = ['==== state ====\\n' + JSON.stringify(st, null, 1)];
      srcs.reduce(function (p, src) {
        return p.then(function () {
          return api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) { return j.text || ''; }, function (e) { return e.message; })
            .then(function (text) { parts.push('==== ' + logName(src) + ' ====\\n' + text); });
        });
      }, Promise.resolve()).then(function () {
        all.disabled = false;
        var d = new Date();
        var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
        save('mgu-logs-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.txt', parts.join('\\n\\n'));
      });
    }, 'btn wide primary');
    all.id = 'logAll';
    var pick = $('logPick');
    pick.hidden = false;
    var pre = el('pre', 'log');
    pre.hidden = true;
    var tools = add(el('div', 'acts row2'), button('Copy', function () { copy(logShown.text); }, 'btn quiet'),
      button('Download', function () { save(logName(logShown.src), logShown.text); }, 'btn quiet'));
    tools.hidden = true;
    $('logForm').onsubmit = function (ev) {
      ev.preventDefault();
      var src = $('logSrc').value;
      pre.hidden = false;
      pre.textContent = '…';
      tools.hidden = true;
      api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) {
        logShown = { src: src, text: j.text || '' };
        pre.textContent = logShown.text || '(empty)';
        pre.scrollTop = pre.scrollHeight;
        tools.hidden = !logShown.text;
      }, function (e) { pre.textContent = e.message; });
    };
    add(root, all, el('h2', null, 'One log'), pick, tools, pre);
  },
  update: function () {},
  leave: function () { var p = $('logPick'); p.hidden = true; document.body.appendChild(p); }
};

/* ---- navigation: tabs, pages pushed on them, the phone's Back ---- */

var TABS = ['store', 'installed', 'settings'];
var PARENT = { sources: 'settings', accounts: 'settings', wifi: 'settings', connection: 'settings', proxy: 'settings', logs: 'settings' };
var pushed = 0;
function hashOf(r) { return '#/' + r.name + (r.id ? '/' + encodeURIComponent(r.id) : ''); }
function fromHash() {
  var h = /^#\\/([a-z]+)(?:\\/(.+))?$/.exec(location.hash);
  if (!h || !pages[h[1]]) { return { name: 'store', id: null }; }
  try { return { name: h[1], id: h[2] ? decodeURIComponent(h[2]) : null, from: null }; } catch (e) { return { name: 'store', id: null }; }
}
function show(r) {
  if (page && page.leave) { page.leave(); }
  route = r;
  page = pages[r.name];
  last[r.name] = null;
  var view = $('view');
  view.textContent = '';
  var root = el('div', 'page');
  view.appendChild(root);
  var sub = TABS.indexOf(r.name) < 0;
  $('bar').hidden = !sub;
  $('barTitle').textContent = page.title;
  var tab = sub ? (r.name === 'app' ? r.from || 'store' : PARENT[r.name]) : r.name;
  TABS.forEach(function (t) { $('tab-' + t).className = 'tab' + (t === tab ? ' on' : ''); });
  page.build(root);
  window.scrollTo(0, 0);
  if (st) { update(); }
}
function go(name, id) {
  var r = { name: name, id: id || null, from: name === 'app' ? (TABS.indexOf(route.name) >= 0 ? route.name : route.from) : null };
  if (TABS.indexOf(name) >= 0) {
    pushed = 0;
    history.replaceState(r, '', hashOf(r));
  } else {
    pushed++;
    history.pushState(r, '', hashOf(r));
  }
  show(r);
}
window.addEventListener('popstate', function (ev) {
  pushed = Math.max(0, pushed - 1);
  closeSheet();
  show(ev.state && pages[ev.state.name] ? ev.state : fromHash());
});
// a code scanned again in a tab showing the page changes only the fragment
window.addEventListener('hashchange', function () {
  if (/^#t=[0-9a-f]+$/.test(location.hash)) { location.reload(); }
});
$('back').onclick = function () {
  if (pushed > 0) {
    history.back();
  } else {
    go(route.name === 'app' ? route.from || 'store' : PARENT[route.name] || 'store');
  }
};
TABS.forEach(function (t) { $('tab-' + t).onclick = function () { go(t); }; });

/* ---- what shows above every page ---- */

function renderTop(s) {
  var b = s.busy;
  var banner = $('busy');
  // its own page shows the progress itself
  banner.hidden = !b || (route.name === 'app' && route.id === b.id);
  if (b) {
    var c = find(b.id);
    $('busyText').textContent = (PHASE[b.phase] || b.phase) + ' ' + (c ? titleOf(c) : b.id);
    $('busyNum').textContent = b.phase === 'download' && b.total ? percent(b) + '%' : '';
    $('busyFill').style.width = (b.phase === 'download' && b.total ? percent(b) : 100) + '%';
    banner.onclick = function () { go('app', b.id); };
  }
  $('safe').hidden = !s.safeMode;
  $('safeOff').hidden = !!s.busy;
  $('stateErr').textContent = s.rebootError || '';
  $('stateErr').hidden = !s.rebootError;
  var l = s.login;
  $('login').hidden = !l;
  if (l) {
    $('loginCode').textContent = l.code || '';
    var a = $('loginUrl');
    var href = /^https:\\/\\//.test(l.url || '') ? l.url : '';
    a.textContent = href.replace(/^https:\\/\\//, '');
    if (href) { a.href = href; } else { a.removeAttribute('href'); }
    var ls = { pending: 'Waiting for GitHub', done: 'Signed in', error: 'Failed', expired: 'Expired' }[l.status] || l.status;
    $('loginStatus').textContent = ls + (l.error ? ': ' + l.error : '');
    $('loginCancel').hidden = l.status !== 'pending';
  }
  var n = updates().length;
  $('badge').textContent = n ? String(n) : '';
  $('badge').hidden = !n;
}
$('safeOff').onclick = function () { op({ op: 'safe-mode-off' }); };
$('loginCancel').onclick = function () { op({ op: 'login-cancel' }); };

function update() {
  if (!st) { return; }
  // an ask past its 10 s goes, and the page shows the state again
  Object.keys(asked).forEach(function (k) { if (Date.now() > asked[k].until) { delete asked[k]; } });
  renderTop(st);
  page.update($('view').firstChild);
  // a token added for a repository no account reached: ask again
  var toks = (st.tokens || []).map(function (t) { return t.id; }).join(',');
  if (toks !== adding.tokens) {
    var again = adding.probe && adding.probe.status === 'auth-needed' && route.name === 'sources' ? adding.repo : null;
    adding.tokens = toks;
    if (again) {
      resetAdd();
      probeRepo(again, false);
    }
  }
}
function locked() {
  try { sessionStorage.removeItem(KEY); } catch (e) { /* none */ }
  token = null;
  $('app').hidden = true;
  $('locked').hidden = false;
}
var inflight = false;
function poll() {
  if (!token || inflight) { return; }
  inflight = true;
  api('GET', '/api/state').then(function (s) {
    inflight = false;
    $('down').hidden = true;
    st = s;
    $('locked').hidden = true;
    $('app').hidden = false;
    update();
  }, function (e) {
    inflight = false;
    if (e.message) { $('down').textContent = e.message; $('down').hidden = false; $('app').hidden = false; }
  });
}

if (!token) { locked(); return; }
var start = m ? { name: 'store', id: null } : fromHash();
history.replaceState(start, '', hashOf(start));
show(start);
poll();
setInterval(poll, 2000);
})();
`;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" content="#04060a" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#eef1f5" media="(prefers-color-scheme: light)">
<title>Store</title>
<style>
:root{--bg:#eef1f5;--panel:#fff;--panel2:#f3f5f8;--edge:#dfe4eb;--text:#0c1420;--dim:#5d6878;--blue:#1f6fe0;--green:#13894a;--amber:#a86400;--red:#d6343a;--shade:rgba(8,12,20,.45);--blur:rgba(238,241,245,.86)}
@media (prefers-color-scheme:dark){:root{--bg:#04060a;--panel:#0d121a;--panel2:#161d28;--edge:#222b38;--text:#f4f7fb;--dim:#8a95a6;--blue:#3d9bff;--green:#35d07f;--amber:#ffb020;--red:#ff5a5f;--shade:rgba(0,0,0,.6);--blur:rgba(4,6,10,.82)}}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-feature-settings:"tnum" 1}
[hidden]{display:none!important}
button,input,select{font:inherit;color:inherit}
button{cursor:pointer;border:0;background:none;padding:0}
button:disabled{opacity:.45;cursor:default}
:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
a{color:var(--blue);text-decoration:none}
.i{width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none}
.chev{width:18px;height:18px;color:var(--dim)}
.chev.on{color:var(--blue);width:22px;height:22px;stroke-width:2.4}
main{max-width:560px;margin:0 auto;padding:0 16px calc(96px + env(safe-area-inset-bottom))}
.page{padding-top:8px}
.head{display:flex;align-items:flex-start;gap:12px;padding:20px 0 6px}
.grow{flex:1;min-width:0}
h1{font-size:32px;line-height:1.1;font-weight:750;letter-spacing:-.02em;margin:0}
h2{font-size:14px;font-weight:600;color:var(--dim);margin:26px 4px 8px}
.h2row{display:flex;align-items:flex-end;justify-content:space-between}
.h2row .pill{margin-bottom:6px}
.status{font-size:14px;color:var(--dim);margin-top:6px}
.blue{color:var(--blue)}.green{color:var(--green)}.amber{color:var(--amber)}.red{color:var(--red)}
.icon-btn{width:44px;height:44px;border-radius:22px;display:grid;place-items:center;background:var(--panel2);color:var(--blue)}
.check.busy .i{animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.bar{position:sticky;top:0;z-index:3;display:flex;align-items:center;height:52px;margin:0 -16px;padding:0 8px;background:var(--blur);-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);border-bottom:1px solid var(--edge)}
.bar .icon-btn{background:none}
.bar-title{flex:1;text-align:center;font-weight:650;font-size:17px;padding-right:44px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.seg{display:flex;gap:6px;margin:14px 0 0}
.seg-btn{height:34px;padding:0 16px;border-radius:17px;background:var(--panel2);color:var(--dim);font-weight:600;font-size:15px}
.seg-btn.on{background:var(--text);color:var(--bg)}
.list{background:var(--panel);border-radius:16px;overflow:hidden;border:1px solid var(--edge)}
.row{display:flex;align-items:center;gap:12px;min-height:56px;padding:10px 14px;position:relative}
.row+.row:before{content:"";position:absolute;top:0;left:58px;right:0;border-top:1px solid var(--edge)}
.comp+.comp:before{left:76px}
.bare+.bare:before{left:14px}
.list+.list,.card+.list,.note+.list,.acts+.list{margin-top:14px}
.row.link{cursor:pointer}
.row.link:active{background:var(--panel2)}
.txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.t{font-weight:560;overflow-wrap:anywhere}
.s{font-size:14px;color:var(--dim);overflow-wrap:anywhere}
.s .tone{font-weight:560}
.comp .s{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.page>.btn:first-child{margin-top:18px}
.val{color:var(--dim);font-size:15px;text-align:right;overflow-wrap:anywhere;max-width:60%}
.facts .t{font-weight:400;color:var(--dim)}.facts .val{color:var(--text)}
.empty{padding:18px 16px;color:var(--dim);font-size:15px}
.glyph{width:32px;height:32px;border-radius:9px;background:var(--panel2);display:grid;place-items:center;color:var(--blue);flex:none}
.glyph .i{width:19px;height:19px}
.glyph.big{width:48px;height:48px;border-radius:14px}
.glyph.big .i{width:26px;height:26px}
.glyph.big.green{color:var(--green)}.glyph.big.amber{color:var(--amber)}.glyph.big:not(.green):not(.amber):not(.blue){color:var(--dim)}
.ico{position:relative;flex:none}
.tile{position:absolute;inset:0;border-radius:23%;display:grid;place-items:center;color:#fff;font-weight:750;overflow:hidden;box-shadow:inset 0 0 0 1px rgba(255,255,255,.08)}
.tool .tile{border-radius:50%}
.tile img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.ring{position:absolute;inset:-5px;width:calc(100% + 10px);height:calc(100% + 10px);overflow:visible}
.ring .track,.ring .arc{fill:none;stroke-linecap:round}
.ring .track{stroke:var(--edge)}
.ring .arc{stroke:var(--blue);transition:stroke-dasharray .4s}
.ring.spin .arc{animation:dash 1.4s linear infinite}
@keyframes dash{to{stroke-dashoffset:-100}}
.ring.queued .track{stroke:var(--amber);stroke-dasharray:2 4}
.comp .ico{margin:2px 2px 2px 0}
.btn{height:46px;padding:0 18px;border-radius:13px;font-weight:620;background:var(--panel2);color:var(--text)}
.btn.wide{width:100%;display:block}
.btn.primary,.pill.primary{background:var(--blue);color:#fff}
.btn.danger{background:var(--red);color:#fff}
.btn.quiet{background:var(--panel2)}
.btn.plain{background:none;color:var(--blue)}
.danger-text{color:var(--red)!important}
.pill{height:32px;padding:0 15px;border-radius:16px;font-weight:650;font-size:14px;background:var(--panel2);color:var(--blue);flex:none}
.pill.quiet{color:var(--text)}
.pill.busy{color:var(--dim)}
.acts{display:flex;flex-direction:column;gap:10px;margin:18px 0 0}
.acts.row2{flex-direction:row}
.acts.row2 .btn{flex:1}
.hero{display:flex;align-items:center;gap:18px;padding:22px 0 4px}
.hero h1{font-size:26px}
.by{color:var(--dim);font-size:15px;margin-top:4px}
.busyline{display:flex;justify-content:space-between;font-size:14px;color:var(--blue);font-weight:600}
.num{color:var(--dim);font-weight:500}
.progress{height:6px;border-radius:3px;background:var(--panel2);overflow:hidden}
.progress span{display:block;height:100%;background:var(--blue);border-radius:3px;transition:width .4s}
.note{margin:14px 0 0;padding:12px 14px;border-radius:12px;font-size:15px;background:var(--panel);border:1px solid var(--edge);white-space:pre-wrap;overflow-wrap:anywhere}
.note.red{border-color:color-mix(in srgb,var(--red) 45%,var(--edge));color:var(--red)}
.note.amber{border-color:color-mix(in srgb,var(--amber) 45%,var(--edge));color:var(--amber)}
.desc{margin:18px 4px 0;line-height:1.55;max-width:62ch;white-space:pre-wrap}
.foot{color:var(--dim);font-size:13px;text-align:center;margin:28px 0 0}
.card.state{display:flex;align-items:center;gap:14px;background:var(--panel);border:1px solid var(--edge);border-radius:16px;padding:14px;margin:18px 0 0}
.card.state .t{font-size:17px}
.addbox{display:flex;gap:8px;margin:18px 0 0}
.field{flex:1;min-width:0;height:46px;padding:0 14px;border-radius:13px;border:1px solid var(--edge);background:var(--panel);font-size:16px}
.note-line{margin:10px 4px 0;font-size:14px;color:var(--dim)}
.pick h2{color:var(--text);font-size:15px}
.bars{display:flex;align-items:flex-end;gap:3px;width:32px;height:32px;padding:8px 6px;flex:none}
.bars span{flex:1;border-radius:2px;background:var(--edge)}
.bars span:nth-child(1){height:30%}.bars span:nth-child(2){height:62%}.bars span:nth-child(3){height:100%}
.b1 span:nth-child(-n+1),.b2 span:nth-child(-n+2),.b3 span{background:var(--blue)}
.switch{-webkit-appearance:none;appearance:none;width:51px;height:31px;border-radius:16px;background:var(--edge);position:relative;flex:none;margin:0;cursor:pointer;transition:background .2s}
.switch:before{content:"";position:absolute;top:2px;left:2px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .2s}
.switch:checked{background:var(--green)}
.switch:checked:before{transform:translateX(20px)}
label.row{cursor:pointer}
pre.log{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.45 ui-monospace,Menlo,Consolas,monospace;background:var(--panel);border:1px solid var(--edge);padding:12px;border-radius:12px;max-height:60vh;overflow:auto;margin:12px 0 0}
#logForm{display:flex;gap:8px}
#logSrc{flex:1;min-width:0;height:46px;padding:0 12px;border-radius:13px;border:1px solid var(--edge);background:var(--panel)}
.banner{display:flex;flex-direction:column;gap:8px;margin:10px 0 0;padding:12px 14px;border-radius:14px;background:var(--panel);border:1px solid var(--edge)}
#busy{cursor:pointer}
.banner .line{display:flex;justify-content:space-between;gap:10px;font-weight:600;font-size:15px}
.banner .line .num{font-weight:600;color:var(--blue)}
.code{font:700 30px/1.1 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.12em}
.msg{margin:10px 0 0;color:var(--red);font-size:15px;white-space:pre-wrap;overflow-wrap:anywhere}
nav.tabs{position:fixed;left:0;right:0;bottom:0;z-index:3;display:flex;justify-content:center;background:var(--blur);-webkit-backdrop-filter:blur(16px);backdrop-filter:blur(16px);border-top:1px solid var(--edge);padding:6px 8px calc(6px + env(safe-area-inset-bottom))}
.tab{flex:1;max-width:180px;display:flex;flex-direction:column;align-items:center;gap:3px;padding:4px 0;color:var(--dim);font-size:11.5px;font-weight:600;position:relative}
.tab.on{color:var(--blue)}
.tab .i{width:26px;height:26px}
#badge{position:absolute;top:0;left:calc(50% + 6px);min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--red);color:#fff;font-size:11px;line-height:18px;text-align:center}
.sheet-wrap{position:fixed;inset:0;z-index:5;display:flex;flex-direction:column;justify-content:flex-end}
.shade{position:absolute;inset:0;background:var(--shade);opacity:0;transition:opacity .2s}
.sheet{position:relative;background:var(--panel);border-radius:20px 20px 0 0;padding:10px 16px calc(16px + env(safe-area-inset-bottom));max-width:560px;width:100%;margin:0 auto;transform:translateY(100%);transition:transform .25s cubic-bezier(.2,.8,.2,1)}
.open .shade{opacity:1}.open .sheet{transform:none}
.grab{width:36px;height:5px;border-radius:3px;background:var(--edge);margin:0 auto 14px}
.sheet .ttl{font-size:19px;font-weight:700;overflow-wrap:anywhere}
.sheet .sub{color:var(--dim);margin-top:6px;font-size:15px;overflow-wrap:anywhere}
.sheet .field{width:100%;margin:14px 0 0}
.sheet .acts{margin-top:16px}
.locked{min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px}
.locked .mark{width:84px;height:84px;margin:0 auto 22px;border-radius:23%;display:grid;place-items:center;background:linear-gradient(145deg,#2d7fd6,#16588e);color:#fff}
.locked .mark .i{width:44px;height:44px}
.locked h1{font-size:26px}
.locked p{color:var(--dim);max-width:30ch;margin:10px auto 0}
.offscreen{position:fixed;left:-9999px;top:0}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style></head><body>
<div id="locked" class="locked" hidden><div><div class="mark"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg></div><h1>Scan the code in the Store</h1><p>On the car's screen: Store, Settings, Phone access.</p></div></div>
<div id="app" hidden><main>
<div id="bar" class="bar" hidden><button id="back" class="icon-btn" type="button" aria-label="Back"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button><div id="barTitle" class="bar-title"></div></div>
<p id="down" class="msg" hidden></p>
<p id="stateErr" class="msg" hidden></p>
<p id="err" class="msg" hidden></p>
<div id="busy" class="banner" hidden><div class="line"><span id="busyText"></span><span id="busyNum" class="num"></span></div><div class="progress"><span id="busyFill"></span></div></div>
<div id="safe" class="banner" hidden><div class="line"><span>Safe mode</span></div><button id="safeOff" type="button" class="btn wide primary">Leave safe mode</button></div>
<div id="login" class="banner" hidden><div class="line"><span>Sign in to GitHub</span></div><div class="code" id="loginCode"></div><a id="loginUrl" target="_blank" rel="noreferrer noopener"></a><div id="loginStatus" class="s"></div><button id="loginCancel" type="button" class="btn wide quiet">Cancel</button></div>
<div id="view"></div>
</main>
<nav class="tabs">
<button id="tab-store" class="tab" type="button"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg>Store</button>
<button id="tab-installed" class="tab" type="button"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v11m0 0l-4.5-4.5M12 14l4.5-4.5M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/></svg>Installed<span id="badge" hidden></span></button>
<button id="tab-settings" class="tab" type="button"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9M15 4.5v5M9 14.5v5"/></svg>Settings</button>
</nav></div>
<div id="logPick" hidden><form id="logForm"><select id="logSrc" aria-label="Log"><option value="updater">mgu-updater.log</option>${
    UNITS.map((u) => `<option value="${u}">${u}</option>`).join('')}</select><button class="btn quiet">Show</button></form></div>
<div id="sheet" class="sheet-wrap" hidden><div id="sheetShade" class="shade"></div><div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheetTitle"><div class="grab"></div><div id="sheetTitle" class="ttl"></div><div id="sheetText" class="sub"></div><form id="sheetForm"><input id="sheetInput" class="field" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" hidden><p id="sheetErr" class="msg" hidden></p><div id="sheetBtns" class="acts"></div></form></div></div>
<script>${PAGE_SCRIPT}</script>
</body></html>
`;

module.exports = { setEnabled, state, accessUrls, journal, UNITS, _interfaces: () => os.networkInterfaces() };

if (require.main === module && process.argv[2] === 'serve') {
    serve();
}
