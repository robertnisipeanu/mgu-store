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
 * Conf keys (defaults): web_uid and web_gid (the updater's own, uids.js;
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
    let rid = 0;
    const pending = new Map();
    const connectUpdater = () => {
        let buf = '';
        const sock = net.connect(cfg.socket);
        sock.setEncoding('utf8');
        sock.on('connect', () => { upd = sock; });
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
        "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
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
        if (!/^\/api\/(state|logs|op)$/.test(u.pathname)) {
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
var TAB_KEY = 'mgu-web-tab';
var $ = function (id) { return document.getElementById(id); };
var m = /^#t=([0-9a-f]+)$/.exec(location.hash);
var token = m ? m[1] : null;
try {
  if (m) { sessionStorage.setItem(KEY, m[1]); } else { token = sessionStorage.getItem(KEY); }
} catch (e) { /* private mode: the token lives in this page only */ }
if (m) { history.replaceState(null, '', location.pathname); }
// a code scanned again in a tab showing the page changes only the fragment
window.addEventListener('hashchange', function () {
  if (/^#t=[0-9a-f]+$/.test(location.hash)) { location.reload(); }
});
var SOURCE_STATE = { ok: 'OK', checking: 'Checking', error: 'Error', 'auth-needed': 'Sign-in needed', offline: 'Offline' };
var PHASE = { download: 'Downloading', verify: 'Verifying', install: 'Installing', check: 'Checking', build: 'Building' };
var st = null;

/* ---- plumbing ---- */

function locked() {
  try { sessionStorage.removeItem(KEY); } catch (e) { /* none */ }
  token = null;
  $('app').hidden = true;
  $('locked').hidden = false;
}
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
  if (text !== undefined && text !== null) { e.textContent = String(text); }
  return e;
}
function button(label, fn, cls) {
  var b = el('button', cls || null, label);
  b.type = 'button';
  b.onclick = fn;
  return b;
}
function showError(msg) {
  var box = $('dlg').hidden ? $('err') : $('dlgErr');
  box.textContent = msg;
  box.hidden = !msg;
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

/* A confirm step: title, text, buttons [{ label, cls, run(input) -> promise of truthy to close }], input (placeholder) for a password. */
function ask(o) {
  $('dlgTitle').textContent = o.title;
  $('dlgText').textContent = o.text || '';
  $('dlgText').hidden = !o.text;
  var input = $('dlgInput');
  input.value = '';
  input.hidden = !o.input;
  input.placeholder = o.input || '';
  $('dlgErr').hidden = true;
  var box = $('dlgBtns');
  box.textContent = '';
  var close = function () { $('dlg').hidden = true; };
  var first = null;
  o.buttons.forEach(function (b) {
    var btn = button(b.label, function () {
      btn.disabled = true;
      Promise.resolve(b.run(input.value)).then(function (ok) {
        btn.disabled = false;
        if (ok) { close(); }
      });
    }, b.cls);
    first = first || btn;
    box.appendChild(btn);
  });
  $('dlgForm').onsubmit = function (ev) {
    ev.preventDefault();
    if (o.input && !first.disabled) { first.onclick(); }
  };
  box.appendChild(button('Cancel', close));
  $('dlg').hidden = false;
  if (o.input) { input.focus(); }
}

/* A control shows what was asked of it until the state says so (or for
 * 10 s), then what the state says; a refused request shows the state. */
var asked = {};
function shown(id, value) {
  var a = asked[id];
  if (a && (a.value === value || Date.now() > a.until)) { delete asked[id]; }
  return asked[id] ? asked[id].value : value;
}
function setSwitch(id, on) { $(id).checked = shown(id, !!on); }
function send(id, value, request) {
  asked[id] = { value: value, until: Date.now() + 10000 };
  $(id).disabled = true;
  op(request).then(function (j) {
    $(id).disabled = false;
    if (!j) { delete asked[id]; }
    if (st) { render(st); }
  });
}
function bindSwitch(id, request) {
  $(id).onchange = function () { send(id, $(id).checked, request($(id).checked)); };
}

/* ---- tabs ---- */

var TABS = ['apps', 'sources', 'settings', 'logs'];
function showTab(name) {
  TABS.forEach(function (t) {
    $('tab-' + t).hidden = t !== name;
    $('nav-' + t).className = t === name ? 'on' : '';
  });
  try { sessionStorage.setItem(TAB_KEY, name); } catch (e) { /* none */ }
}
TABS.forEach(function (t) { $('nav-' + t).onclick = function () { showTab(t); }; });

/* ---- apps and tools (as the Store's store_view.js) ---- */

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
function rowState(c, busy) {
  if (isBusy(c, busy)) { return busy.phase === 'download' ? percent(busy) + '%' : PHASE[busy.phase] || 'Installing'; }
  if (c.queued) { return 'Waiting'; }
  if (notForUnit(c)) { return 'Not for this head unit'; }
  if (c.blocked) { return c.installed ? 'Installed ' + c.installed : 'Not installable'; }
  if (c.error) { return 'Failed'; }
  if (startPending(c)) { return 'Restart pending'; }
  if (c.installed && c.repair && c.status !== 'update') { return 'Not working'; }
  if (setupable(c, busy)) { return 'Needs setup'; }
  if (c.status === 'update') { return 'Update ' + (c.revision && c.version === c.installed ? c.revision : c.version); }
  if (c.status === 'available') { return 'Available ' + c.version; }
  return c.pendingReboot ? 'Restart pending' : 'Installed ' + c.installed;
}
function titleOf(c) { return c.title || c.id; }
function sourceName(c, sources) {
  var s = (sources || []).filter(function (x) { return x.id === c.source; })[0];
  return c.from || (s ? s.label || s.id : c.source || '');
}
function confirmRemove(c, all) {
  var tools = (Array.isArray(c.requiredAlone) ? c.requiredAlone : []).map(function (id) {
    return all.filter(function (x) { return x.id === id && x.installed; })[0];
  }).filter(Boolean);
  var buttons = [{ label: 'Remove', cls: 'bad-btn', run: function () { return op({ op: 'uninstall', id: c.id }); } }];
  if (tools.length) {
    buttons.push({ label: 'Remove all', run: function () { return op({ op: 'uninstall', id: c.id, tools: tools.map(function (t) { return t.id; }) }); } });
  }
  ask({ title: 'Remove ' + titleOf(c) + (c.installed ? ' ' + c.installed : '') + '?', buttons: buttons,
    text: tools.length ? 'Tools only it uses: ' + tools.map(function (t) { return titleOf(t) + ' ' + t.installed; }).join(', ') : '' });
}
function confirmUndo(c) {
  ask({ title: 'Back to ' + titleOf(c) + ' ' + c.previous + '?', buttons: [{ label: 'Undo update', run: function () { return op({ op: 'rollback', id: c.id }); } }] });
}
function componentRow(c, busy, all, sources) {
  var row = el('div', 'row');
  var main = el('div', 'grow');
  main.appendChild(el('div', null, titleOf(c)));
  main.appendChild(el('div', 'mut', [rowState(c, busy), sourceName(c, sources)].filter(Boolean).join(' · ')));
  if (c.blocked) { main.appendChild(el('div', 'bad', c.blocked)); }
  if (c.error) { main.appendChild(el('div', 'bad', c.error)); }
  row.appendChild(main);
  var acts = el('div', 'acts');
  var act = rowAction(c, busy);
  if (act === 'install') {
    acts.appendChild(button(c.error ? 'Retry' : c.installed ? 'Update' : 'Install', function () { op({ op: 'install', id: c.id }); }, 'pri'));
  } else if (act === 'setup') {
    acts.appendChild(button('Set up', function () { op({ op: 'setup', id: c.id }); }, 'pri'));
  }
  if (undoable(c, busy)) { acts.appendChild(button('Undo update', function () { confirmUndo(c); })); }
  if (removable(c, busy)) { acts.appendChild(button('Remove', function () { confirmRemove(c, all); })); }
  if (acts.firstChild) { row.appendChild(acts); }
  return row;
}
function renderComponents(s) {
  var all = s.components || [];
  var rows = all.filter(listed);
  [['apps', function (c) { return c.kind === 'app'; }], ['tools', function (c) { return c.kind !== 'app'; }]].forEach(function (g) {
    var box = $(g[0]);
    box.textContent = '';
    rows.filter(g[1]).forEach(function (c) { box.appendChild(componentRow(c, s.busy, all, s.sources)); });
    if (!box.firstChild) { box.appendChild(el('div', 'row mut', 'None')); }
  });
}
function statusLine(s) {
  if (s.rebooting) { return 'Restarting'; }
  if (s.safeMode) { return 'Safe mode'; }
  var c = s.catalog || {};
  if (c.checking) { return 'Checking for updates'; }
  var checked = c.checkedAt ? 'checked ' + clock(c.checkedAt) : 'not checked yet';
  if (!s.online) { return 'Offline, ' + checked; }
  if (c.error) { return 'Check failed: ' + c.error; }
  var n = (s.components || []).filter(function (x) { return x.status === 'update' && !notForUnit(x) && !x.blocked && !startPending(x); }).length;
  return (n ? n + (n > 1 ? ' updates' : ' update') : 'Up to date') + ', ' + checked;
}

/* ---- sources and accounts ---- */

function channelLabel(c) {
  if (c === 'releases') { return 'Releases'; }
  if (c === 'tags') { return 'Tags'; }
  if (c === 'branch') { return 'Branch'; }
  return /^branch:/.test(c) ? 'Branch ' + c.slice(7) : c;
}
function tokenName(t) { return t.label || t.login || t.id; }
function renderSources(sources) {
  var box = $('sources');
  box.textContent = '';
  sources.forEach(function (s) {
    var row = el('div', 'row');
    var main = el('div', 'grow');
    main.appendChild(el('div', null, s.label || s.id));
    var meta = [s.type];
    if (s.channel) { meta.push(channelLabel(s.channel)); }
    meta.push(SOURCE_STATE[s.status] || s.status);
    if (s.auth) { meta.push(s.auth.login || s.auth.token); }
    if (s.components !== undefined && s.components !== null) { meta.push(s.components + ' components'); }
    main.appendChild(el('div', 'mut', meta.join(' · ')));
    if (s.error) { main.appendChild(el('div', 'bad', s.error)); }
    row.appendChild(main);
    if (!s.builtin && !s.usb) {
      row.appendChild(button('Remove', function () {
        ask({ title: 'Remove source?', text: s.label || s.id, buttons: [{ label: 'Remove', cls: 'bad-btn',
          run: function () { return op({ op: 'source-remove', id: s.id }); } }] });
      }));
    }
    box.appendChild(row);
  });
}
function renderTokens(tokens, sources) {
  var box = $('tokens');
  box.textContent = '';
  tokens.forEach(function (t) {
    var row = el('div', 'row');
    var main = el('div', 'grow');
    main.appendChild(el('div', null, tokenName(t)));
    var meta = [t.id];
    if (t.login && t.login !== t.label) { meta.push(t.login); }
    var used = (t.usedBy || []).map(function (id) {
      var s = sources.filter(function (x) { return x.id === id; })[0];
      return s ? (s.label || s.id) : id;
    });
    meta.push(used.length ? used.join(', ') : 'Unused');
    main.appendChild(el('div', 'mut', meta.join(' · ')));
    if (t.rejected) { main.appendChild(el('div', 'bad', 'Rejected by GitHub')); }
    row.appendChild(main);
    row.appendChild(button('Remove', function () {
      ask({ title: 'Remove account?', text: tokenName(t), buttons: [{ label: 'Remove', cls: 'bad-btn',
        run: function () { return op({ op: 'token-remove', id: t.id }); } }] });
    }));
    box.appendChild(row);
  });
}
function renderLogin(l) {
  $('login').hidden = !l;
  if (!l) { return; }
  $('loginCode').textContent = l.code || '';
  var a = $('loginUrl');
  var href = /^https:\\/\\//.test(l.url || '') ? l.url : '';
  a.textContent = href;
  if (href) { a.href = href; } else { a.removeAttribute('href'); }
  var s = { pending: 'Waiting', done: 'Signed in', error: 'Failed', expired: 'Expired' }[l.status] || l.status;
  $('loginStatus').textContent = s + (l.error ? ': ' + l.error : '');
  $('loginCancel').hidden = l.status !== 'pending';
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
  var list = [];
  if (p.releases) { list.push(['releases', 'Releases']); }
  if (p.tags) { list.push(['tags', 'Tags']); }
  (p.branches || []).forEach(function (b) {
    if (branchName(b) === b) { list.push(['branch:' + b, b === p.defaultBranch ? b + ' (default branch)' : b]); }
  });
  return list;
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
    opts.forEach(function (o) { box.appendChild(button(o[1], function () { addOn(name, o[0]); })); });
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
$('addValue').oninput = function () {
  var s = parseSource($('addValue').value);
  if (!s || s.type !== 'github' || s.channel || s.repo !== adding.repo) { resetAdd(); }
};
$('addValue').onchange = function () {
  var s = parseSource($('addValue').value);
  if (s && s.type === 'github' && !s.channel) { probeRepo(s.repo, false); }
};
$('addForm').onsubmit = function (ev) {
  ev.preventDefault();
  var v = $('addValue').value.trim();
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
$('pickSignIn').onclick = function () { op({ op: 'login-start' }); };
$('pickToken').onclick = function () { $('tokenValue').focus(); };
$('tokenForm').onsubmit = function (ev) {
  ev.preventDefault();
  var v = $('tokenValue').value.trim();
  if (!v) { return; }
  op({ op: 'token-add', token: v }).then(function (j) { if (j) { $('tokenValue').value = ''; } });
};
$('loginStart').onclick = function () { op({ op: 'login-start' }); };
$('loginCancel').onclick = function () { op({ op: 'login-cancel' }); };

/* ---- Wi-Fi and the connection (as the Store's store_ui.js) ---- */

var PROJECTION = { carplay: 'CarPlay', 'android-auto': 'Android Auto' };
var GROUPS = [['', 'Automatic', []], ['wifi', 'Wi-Fi', ['wifi']], ['usb', 'USB', ['usb', 'usbecm']], ['phone', 'Phone', ['rndis', 'ncm', 'iphone']]];
function groupOf(kind) {
  var g = GROUPS.filter(function (x) { return x[2].indexOf(kind) >= 0; })[0];
  return g ? g[1] : kind;
}
function wifiState(w) {
  var at = w.ssid ? ' · ' + w.ssid : '';
  if (w.link === 'unavailable') { return 'Unavailable'; }
  if (w.link === 'failed') { return 'Failed'; }
  if (w.error && ['online', 'connected', 'connecting'].indexOf(w.link) < 0) { return 'Error'; }
  return { online: 'Online' + at, connected: 'Connected' + at, connecting: 'Connecting' + at, off: 'Not used' }[w.link] || 'Not connected';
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
function strength(dbm) { return typeof dbm !== 'number' ? '' : dbm >= -60 ? 'Strong' : dbm >= -72 ? 'Good' : 'Weak'; }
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
  ask({ title: n.ssid, input: 'Password', buttons: [{ label: 'Join', cls: 'pri', run: function (psk) {
    if (!/^[\\x20-\\x7e]{8,63}$/.test(psk)) {
      showError('A Wi-Fi password is 8 to 63 letters, digits and symbols');
      return false;
    }
    return op({ op: 'wifi-connect', ssid: n.ssid, psk: psk });
  } }] });
}
function netRow(w, n) {
  var joined = n.current && joinedLink(w);
  var status = n.away ? 'Saved · not in range' : n.current ? { online: 'Online', connected: 'Connected', connecting: 'Connecting' }[w.link] || 'Saved'
    : n.saved ? 'Saved' : n.secure ? 'Secured' : 'Open';
  var row = el('div', 'row');
  var main = el('div', 'grow');
  main.appendChild(el('div', null, n.ssid));
  main.appendChild(el('div', 'mut', [status, strength(n.signal), joined && bandOf(w)].filter(Boolean).join(' · ')));
  row.appendChild(main);
  var acts = el('div', 'acts');
  if (!n.away && !joined) { acts.appendChild(button('Join', function () { join(n); }, 'pri')); }
  if (n.saved) {
    acts.appendChild(button('Forget', function () {
      ask({ title: 'Forget network?', text: n.ssid, buttons: [{ label: 'Forget', cls: 'bad-btn',
        run: function () { return op({ op: 'wifi-forget', ssid: n.ssid }); } }] });
    }));
  }
  if (acts.firstChild) { row.appendChild(acts); }
  return row;
}
function renderUplink(u) {
  var w = u && u.wifi && typeof u.wifi === 'object' ? u.wifi : null;
  $('wifiBox').hidden = !w;
  if (w) {
    var scanning = !!(w.scanning || w.link === 'scanning');
    $('wifiState').textContent = wifiState(w);
    $('wifiInfo').textContent = [w.ip && 'IP ' + w.ip, typeof w.signal === 'number' ? w.signal + ' dBm' : ''].filter(Boolean).join(' · ');
    $('wifiNote').textContent = wifiNote(w);
    $('wifiNote').hidden = !wifiNote(w);
    setSwitch('wifiOn', w.enabled);
    $('wifi5Row').hidden = !(w.enabled && typeof w.allow5ghz === 'boolean');
    setSwitch('wifi5', w.allow5ghz);
    var scan = $('wifiScan');
    scan.textContent = scanning ? 'Scanning' : 'Scan';
    scan.disabled = !w.enabled || scanning || w.link === 'unavailable' || w.link === 'failed';
    if (changed('nets', [w.link, w.ssid, w.freq, wifiNets(w)])) {
      var box = $('nets');
      box.textContent = '';
      wifiNets(w).forEach(function (n) { box.appendChild(netRow(w, n)); });
    }
  }
  $('connBox').hidden = !u;
  if (u) {
    $('prefer').value = shown('prefer', u.preferred || '');
    $('connState').textContent = u.device ? (u.state === 'online' ? 'Online' : 'Connecting') + ' through ' + groupOf(u.device.kind) : 'Offline';
    $('usbPhoneRow').hidden = typeof u.usbPhone !== 'boolean';
    setSwitch('usbPhone', u.usbPhone);
  }
}
bindSwitch('wifiOn', function (on) { return { op: 'wifi-enable', on: on }; });
bindSwitch('wifi5', function (on) { return { op: 'wifi-5ghz', on: on }; });
bindSwitch('usbPhone', function (on) { return { op: 'usb-phone', on: on }; });
bindSwitch('stats', function (on) { return { op: 'stats', on: on }; });
$('wifiScan').onclick = function () { op({ op: 'wifi-scan' }); };
$('prefer').onchange = function () { send('prefer', $('prefer').value, { op: 'uplink-prefer', kind: $('prefer').value }); };
$('proxyForm').onsubmit = function (ev) {
  ev.preventDefault();
  var v = $('proxyValue').value.trim();
  if (!v) { return; }
  op({ op: 'proxy-set', url: v }).then(function (j) { if (j) { $('proxyValue').value = ''; } });
};
$('proxyOff').onclick = function () { op({ op: 'proxy-set', url: '' }); };

/* ---- the page ---- */

function render(s) {
  st = s;
  $('locked').hidden = true;
  $('app').hidden = false;
  $('status').textContent = statusLine(s);
  $('version').textContent = 'Updater ' + ((s.updater && s.updater.version) || '?');
  $('check').disabled = !!(s.catalog && s.catalog.checking) || !s.online;
  $('stateErr').textContent = s.rebootError || '';
  $('stateErr').hidden = !s.rebootError;
  $('safe').hidden = !s.safeMode;
  $('safeOff').hidden = !!s.busy;
  var b = s.busy;
  $('busy').hidden = !b;
  if (b) {
    var c = (s.components || []).filter(function (x) { return x.id === b.id; })[0];
    $('busyText').textContent = (PHASE[b.phase] || b.phase) + ' ' + (c ? titleOf(c) : b.id);
    var bar = $('busyBar');
    if (b.total) { bar.max = b.total; bar.value = b.progress || 0; } else { bar.removeAttribute('value'); }
  }
  if (changed('components', [s.components || [], s.busy || null, s.sources || []])) { renderComponents(s); }
  $('loginStart').hidden = !s.signin;
  $('pickSignIn').hidden = !s.signin;
  if (changed('sources', s.sources || [])) { renderSources(s.sources || []); }
  if (changed('tokens', [s.tokens || [], s.sources || []])) { renderTokens(s.tokens || [], s.sources || []); }
  // a token added for a repository no account reached: ask again
  var toks = (s.tokens || []).map(function (t) { return t.id; }).join(',');
  if (toks !== adding.tokens) {
    var again = adding.probe && adding.probe.status === 'auth-needed' ? adding.repo : null;
    adding.tokens = toks;
    if (again) {
      var repo = again;
      resetAdd();
      probeRepo(repo, false);
    }
  }
  renderLogin(s.login);
  renderUplink(s.uplink);
  var px = s.proxy;
  $('proxyBox').hidden = !px;
  if (px) {
    $('proxyState').textContent = px.on ? (px.kind || '') + (px.address ? ' · ' + px.address : '') : 'Off';
    $('proxyErr').textContent = px.error || '';
    $('proxyErr').hidden = !px.error;
    $('proxyOff').hidden = !px.on;
  }
  $('statsBox').hidden = !(s.stats && typeof s.stats.on === 'boolean');
  if (s.stats) { setSwitch('stats', s.stats.on); }
}

var inflight = false;
function poll() {
  if (!token || inflight) { return; }
  inflight = true;
  api('GET', '/api/state').then(function (s) {
    inflight = false;
    $('down').hidden = true;
    render(s);
  }, function (e) {
    inflight = false;
    if (e.message) { $('down').textContent = e.message; $('down').hidden = false; $('app').hidden = false; }
  });
}
$('check').onclick = function () { op({ op: 'check' }); };
$('safeOff').onclick = function () { op({ op: 'safe-mode-off' }); };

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
  var t = el('textarea');
  t.value = text;
  t.setAttribute('readonly', '');
  t.className = 'offscreen';
  document.body.appendChild(t);
  t.select();
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { /* none */ }
  document.body.removeChild(t);
  showError(ok ? '' : 'Copy failed: use Download');
}
var logShown = { src: null, text: '' };
$('logForm').onsubmit = function (ev) {
  ev.preventDefault();
  var src = $('logSrc').value;
  var pre = $('log');
  pre.hidden = false;
  pre.textContent = '…';
  $('logTools').hidden = true;
  api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) {
    logShown = { src: src, text: j.text || '' };
    pre.textContent = logShown.text || '(empty)';
    pre.scrollTop = pre.scrollHeight;
    $('logTools').hidden = !logShown.text;
  }, function (e) { pre.textContent = e.message; });
};
$('logCopy').onclick = function () { copy(logShown.text); };
$('logSave').onclick = function () { save(logName(logShown.src), logShown.text); };
$('logAll').onclick = function () {
  var btn = $('logAll');
  btn.disabled = true;
  var srcs = [];
  for (var i = 0; i < $('logSrc').options.length; i++) { srcs.push($('logSrc').options[i].value); }
  var parts = ['==== state ====\\n' + JSON.stringify(st, null, 1)];
  srcs.reduce(function (p, src) {
    return p.then(function () {
      return api('GET', '/api/logs?src=' + encodeURIComponent(src)).then(function (j) { return j.text || ''; }, function (e) { return e.message; })
        .then(function (text) { parts.push('==== ' + logName(src) + ' ====\\n' + text); });
    });
  }, Promise.resolve()).then(function () {
    btn.disabled = false;
    var d = new Date();
    var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
    save('mgu-logs-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + '.txt', parts.join('\\n\\n'));
  });
};

if (!token) { locked(); return; }
var tab = null;
try { tab = sessionStorage.getItem(TAB_KEY); } catch (e) { /* none */ }
showTab(TABS.indexOf(tab) >= 0 ? tab : 'apps');
poll();
setInterval(poll, 2000);
})();
`;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Store</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#151515;--mut:#666;--line:#e2e2e2;--card:#f4f4f5;--acc:#1c64f2;--bad:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#111113;--fg:#ececec;--mut:#9a9a9a;--line:#2c2c30;--card:#1c1c1f;--acc:#6ea8fe;--bad:#ff7070}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:720px;margin:0 auto;padding:12px 16px 48px}
h1{font-size:22px;margin:8px 0 2px}
h2{font-size:15px;margin:24px 0 4px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
.top{display:flex;gap:8px;align-items:flex-start;justify-content:space-between}
nav{position:sticky;top:0;z-index:1;display:flex;gap:4px;background:var(--bg);padding:8px 0;margin:8px 0 0;border-bottom:1px solid var(--line)}
nav button{flex:1;padding:8px 4px;border:0;background:none;color:var(--mut);font-weight:600}
nav button.on{color:var(--acc);box-shadow:inset 0 -2px 0 var(--acc);border-radius:0}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 0;border-top:1px solid var(--line)}
.grow{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}
.acts{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;margin-left:auto}
.mut{color:var(--mut);font-size:13px}
.bad{color:var(--bad);font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere}
button,input,select{font:inherit;padding:8px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg)}
button{cursor:pointer}
button:disabled{opacity:.5;cursor:default}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}
button.bad-btn{background:var(--bad);border-color:var(--bad);color:#fff}
input{flex:1 1 160px;min-width:0}
form{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.btns{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.sw{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 0;border-top:1px solid var(--line)}
.sw input{flex:none;width:22px;height:22px;accent-color:var(--acc)}
.code{font:600 30px/1.2 ui-monospace,Menlo,monospace;letter-spacing:3px;margin:6px 0}
.card{background:var(--card);border-radius:12px;padding:12px;margin:12px 0}
.card button{background:var(--bg)}
.card button.pri{background:var(--acc)}
progress{width:100%;height:8px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.4 ui-monospace,Menlo,monospace;background:var(--card);padding:10px;border-radius:8px;max-height:60vh;overflow:auto}
a{color:var(--acc)}
.dlg{position:fixed;inset:0;z-index:2;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px}
.dlg .box{background:var(--bg);border-radius:14px;padding:16px;width:100%;max-width:420px}
.dlg .ttl{font-weight:600;font-size:17px;overflow-wrap:anywhere}
.dlg form{display:block}
.dlg input{width:100%;margin:8px 0}
.offscreen{position:fixed;left:-9999px;top:0}
[hidden]{display:none!important}
</style></head><body><main>
<section id="locked" hidden><h1>Store</h1><p>Scan the code in the Store.</p></section>
<section id="app" hidden>
<div class="top"><div><h1>Store</h1><div id="status" class="mut"></div><div id="version" class="mut"></div></div><button id="check" type="button">Check for updates</button></div>
<p id="down" class="bad" hidden></p>
<p id="stateErr" class="bad" hidden></p>
<p id="err" class="bad" hidden></p>
<div id="safe" class="card" hidden><div>Safe mode</div><div class="btns"><button id="safeOff" type="button" class="pri">Leave safe mode</button></div></div>
<div id="busy" class="card" hidden><div id="busyText"></div><progress id="busyBar"></progress></div>
<div id="login" class="card" hidden>
<div>GitHub sign-in</div>
<div class="code" id="loginCode"></div>
<div><a id="loginUrl" target="_blank" rel="noreferrer noopener"></a></div>
<div id="loginStatus" class="mut"></div>
<button id="loginCancel" type="button">Cancel</button>
</div>
<nav><button id="nav-apps" type="button">Apps</button><button id="nav-sources" type="button">Sources</button><button id="nav-settings" type="button">Settings</button><button id="nav-logs" type="button">Logs</button></nav>
<div id="tab-apps">
<h2>Apps</h2>
<div id="apps"></div>
<h2>Head-unit tools</h2>
<div id="tools"></div>
</div>
<div id="tab-sources" hidden>
<h2>Sources</h2>
<div id="sources"></div>
<form id="addForm"><input id="addValue" aria-label="Source" placeholder="owner/repo or https://…" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"><button id="addSubmit" class="pri">Add</button></form>
<p id="addNote" class="mut" hidden></p>
<div id="pick" class="card" hidden><div id="pickTitle"></div><div id="pickList" class="btns"></div></div>
<div id="pickAuth" class="btns" hidden><button id="pickSignIn" type="button">Sign in with GitHub</button><button id="pickToken" type="button">Add token</button></div>
<h2>Accounts</h2>
<div id="tokens"></div>
<form id="tokenForm"><input id="tokenValue" type="password" aria-label="Token" placeholder="Token" autocomplete="off"><button class="pri">Add token</button><button id="loginStart" type="button" hidden>Sign in with GitHub</button></form>
</div>
<div id="tab-settings" hidden>
<div id="wifiBox" hidden>
<h2>Wi-Fi</h2>
<div id="wifiState"></div>
<div id="wifiInfo" class="mut"></div>
<p id="wifiNote" class="bad" hidden></p>
<label class="sw"><span>Use Wi-Fi</span><input id="wifiOn" type="checkbox"></label>
<label id="wifi5Row" class="sw" hidden><span>Allow 5 GHz</span><input id="wifi5" type="checkbox"></label>
<div class="btns"><button id="wifiScan" type="button">Scan</button></div>
<div id="nets"></div>
</div>
<div id="connBox" hidden>
<h2>Connection</h2>
<div id="connState" class="mut"></div>
<label class="sw"><span>Preferred</span><select id="prefer"><option value="">Automatic</option><option value="wifi">Wi-Fi</option><option value="usb">USB</option><option value="phone">Phone</option></select></label>
<label id="usbPhoneRow" class="sw" hidden><span>Phone over USB</span><input id="usbPhone" type="checkbox"></label>
</div>
<div id="proxyBox" hidden>
<h2>Proxy</h2>
<div id="proxyState" class="mut"></div>
<p id="proxyErr" class="bad" hidden></p>
<form id="proxyForm"><input id="proxyValue" aria-label="Proxy" placeholder="socks5://192.168.8.1:7891" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"><button class="pri">Save</button><button id="proxyOff" type="button" hidden>Turn off</button></form>
</div>
<div id="statsBox" hidden>
<h2>Privacy</h2>
<label class="sw"><span>Share anonymous usage statistics</span><input id="stats" type="checkbox"></label>
</div>
</div>
<div id="tab-logs" hidden>
<h2>Logs</h2>
<form id="logForm"><select id="logSrc" aria-label="Log"><option value="updater">mgu-updater.log</option>${
    UNITS.map((u) => `<option value="${u}">${u} journal</option>`).join('')}</select><button>Show</button></form>
<div class="btns"><button id="logAll" type="button">Download all logs</button></div>
<div id="logTools" class="btns" hidden><button id="logCopy" type="button">Copy</button><button id="logSave" type="button">Download</button></div>
<pre id="log" hidden></pre>
</div>
</section></main>
<div id="dlg" class="dlg" hidden><div class="box"><div id="dlgTitle" class="ttl"></div><div id="dlgText" class="mut"></div><form id="dlgForm"><input id="dlgInput" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" hidden><p id="dlgErr" class="bad" hidden></p><div id="dlgBtns" class="btns"></div></form></div></div>
<script>${PAGE_SCRIPT}</script>
</body></html>
`;

module.exports = { setEnabled, state, accessUrls, journal, UNITS, _interfaces: () => os.networkInterfaces() };

if (require.main === module && process.argv[2] === 'serve') {
    serve();
}
