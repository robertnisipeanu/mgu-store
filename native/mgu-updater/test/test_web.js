'use strict';
/**
 * The phone page's server (go/webserve.go: `mgu-updaterd web-serve`, make
 * target), on the unit's Node (8.16.2), as root:
 *   docker run --rm -v "$PWD:/w:ro" -w /w node:8.16.2-stretch node test/test_web.js
 * The server runs as the web uid, as the daemon starts it, with this script
 * in the daemon's place on its stdin and stdout; a fake updater socket; the
 * container's eth0 address standing in for the hotspot's.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const http = require('http');
const assert = require('assert');
const cp = require('child_process');

const WEB_UID = 12996;
const WEB_GID = 12202;
const PORT = 8470;
const BIN = path.join(__dirname, '..', 'build', 'target', 'mgu-updaterd');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webtest-'));
fs.chmodSync(tmp, 0o755);

/* The updater's side: socket, web secret, log file. */
const sockPath = path.join(tmp, 'updater.sock');
const secretFile = path.join(tmp, 'web-secret');
fs.writeFileSync(secretFile, 'websecret123\n', { mode: 0o400 });
fs.chownSync(secretFile, WEB_UID, WEB_GID);
const logFile = path.join(tmp, 'mgu-updater.log');
fs.writeFileSync(`${logFile}.1`, 'older line\n', { mode: 0o644 });
fs.writeFileSync(logFile, 'newest line\n', { mode: 0o644 });

/* Icons: a PNG, a file that is no PNG; the web uid reads both. */
const PNG_ICON = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const pngFile = path.join(tmp, 'doom.png');
const notPng = path.join(tmp, 'bad.png');
fs.writeFileSync(pngFile, PNG_ICON, { mode: 0o644 });
fs.writeFileSync(notPng, 'GIF89a not a png', { mode: 0o644 });

const STATE = {
    type: 'state', updater: { version: '9.9.9' }, online: true, busy: null,
    sources: [{ id: 'mgu-store', type: 'github', label: 'o/r', builtin: true, status: 'ok', channel: 'releases' }],
    components: [{ id: 'doom', title: 'DOOM <b>', version: '1.0.1', installed: '1.0.0', status: 'update', revision: 'abc1234', icon: pngFile },
        { id: 'bad', title: 'Bad', version: '1.0.0', installed: null, status: 'available', icon: notPng },
        { id: 'gone', title: 'Gone', version: '1.0.0', installed: null, status: 'available', icon: path.join(tmp, 'gone.png') },
        { id: 'rel', title: 'Relative', version: '1.0.0', installed: null, status: 'available', icon: 'doom.png' }]
};
const received = [];
let held = null;    // install answers held back until called
let clients = [];
const fake = net.createServer((s) => {
    clients.push(s);
    s.on('close', () => { clients = clients.filter((c) => c !== s); });
    s.on('error', () => {});
    s.write(JSON.stringify(STATE) + '\n');
    let buf = '';
    s.setEncoding('utf8');
    s.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            const req = JSON.parse(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            received.push(req);
            // a state push before the direct reply, as the updater may send one
            s.write(JSON.stringify(STATE) + '\n');
            let msg;
            if (req.secret !== 'websecret123') {
                msg = { type: 'error', op: req.op, error: 'forbidden' };
            } else if (req.op === 'logs') {
                msg = { type: 'logs', unit: req.unit, text: `log of ${req.unit}` };
            } else if (req.op === 'source-probe') {
                msg = { type: 'probe', repo: req.repo, name: req.repo, status: 'ok', releases: false, tags: true, defaultBranch: 'dev',
                    branches: ['main', 'dev'], more: false };
            } else if (req.op === 'install' && req.id === 'nope') {
                msg = { type: 'error', op: req.op, error: 'nope is not in any source' };
            } else if (req.op === 'install' && held) {
                held.push(() => s.write(JSON.stringify(Object.assign({}, STATE, { rid: req.rid })) + '\n'));
                continue;
            } else if (req.op === 'source-remove' && req.id === 'mgu-store') {
                msg = { type: 'error', op: req.op, error: 'built in' };
            } else {
                msg = Object.assign({}, STATE);
            }
            s.write(JSON.stringify(Object.assign(msg, { rid: req.rid })) + '\n');
        }
    });
});

/* the container's eth0 address stands in for the hotspot's */
const eth0 = (os.networkInterfaces().eth0 || []).filter((a) => a.family === 'IPv4')[0];
assert(eth0, 'the container has an eth0 IPv4 address');
const HOT = eth0.address;
const UP = '127.0.0.2'; // the uplink's address
const ROUTER = '127.0.0.3'; // its router

/* The server, started as the daemon starts it; its stdout's messages in out. */
let server = null;
let out = [];
const token = require('crypto').randomBytes(16).toString('hex');
function start() {
    const c = cp.spawn(BIN, ['web-serve'], { uid: WEB_UID, gid: WEB_GID, cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
    const msgs = [];
    let buf = '';
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
            msgs.push(JSON.parse(buf.slice(0, nl)));
            buf = buf.slice(nl + 1);
        }
    });
    c.stdin.write(JSON.stringify({ token, port: PORT, socket: sockPath, secret: secretFile, logFile, logUid: 0 }) + '\n');
    return { c, msgs };
}
const links = (addr, uplink) => server.c.stdin.write(JSON.stringify({ addr: addr || null, uplink: uplink || null }) + '\n');
const lastListening = () => {
    const l = server.msgs.filter((m) => m.listening).pop();
    return l ? l.listening : null;
};

function request(host, method, p, opts) {
    opts = opts || {};
    return new Promise((resolve, reject) => {
        const headers = Object.assign({}, opts.headers || {});
        if (opts.token) {
            headers.Authorization = `Bearer ${opts.token}`;
        }
        let body = opts.body;
        if (body !== undefined && typeof body !== 'string') {
            body = JSON.stringify(body);
            headers['Content-Type'] = 'application/json';
        }
        const req = http.request({ host, port: PORT, method, path: p, headers, agent: false, localAddress: opts.localAddress }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (d) => { text += d; });
            res.on('end', () => {
                let json = null;
                try {
                    json = JSON.parse(text);
                } catch (e) { /* html */ }
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}
const get = (p, opts, host) => request(host || '127.0.0.1', 'GET', p, opts);
const post = (p, opts, host) => request(host || '127.0.0.1', 'POST', p, opts);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function until(what, fn, ms) {
    const end = Date.now() + (ms || 5000);
    const loop = () => Promise.resolve().then(fn).catch(() => false).then((ok) => {
        if (ok) {
            return ok;
        }
        if (Date.now() > end) {
            throw new Error(`timed out waiting for ${what}`);
        }
        return delay(50).then(loop);
    });
    return loop();
}
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('start: listening on 127.0.0.1, as the web uid', () => {
    server = start();
    return until('the server on 127.0.0.1', () => get('/').then((r) => r.status === 200)).then(() => {
        assert.deepStrictEqual(lastListening(), ['127.0.0.1']);
        const status = fs.readFileSync(`/proc/${server.c.pid}/status`, 'utf8');
        assert(new RegExp(`\\nUid:\\s+${WEB_UID}\\s+${WEB_UID}\\s+${WEB_UID}\\s+${WEB_UID}\\n`).test(status), status);
        assert(server.msgs.some((m) => m.log === `listening on 127.0.0.1:${PORT}`), JSON.stringify(server.msgs));
    });
});

test('the hotspot address is served once given', () => {
    links(HOT);
    return until('the hotspot', () => JSON.stringify(lastListening()) === JSON.stringify(['127.0.0.1', HOT])).then(() => get('/', {}, HOT)).then((r) => {
        assert.strictEqual(r.status, 200);
        assert(/Scan the code in the Store/.test(r.text));
        assert(/script-src 'sha256-[A-Za-z0-9+/=]+'/.test(r.headers['content-security-policy']));
        assert.strictEqual(r.headers['cache-control'], 'no-store');
        assert.strictEqual(r.headers['x-frame-options'], 'DENY');
        assert(!/<(script|link|img|iframe)[^>]*\s(src|href)=|@import|\burl\(/i.test(r.text), 'no external resources');
        return request('127.0.0.1', 'HEAD', '/');
    }).then((r) => {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.text, '');
    });
});

test('the inline script matches its CSP hash and parses', () => get('/').then((r) => {
    const m = /<script>([\s\S]*)<\/script>/.exec(r.text);
    const h = require('crypto').createHash('sha256').update(m[1]).digest('base64');
    assert(r.headers['content-security-policy'].indexOf(`'sha256-${h}'`) >= 0);
    new Function(m[1]); // eslint-disable-line no-new-func
}));

test('the page: its tabs, the logs it offers, pictures only from blob: URLs', () => get('/').then((r) => {
    ['tab-store', 'tab-installed', 'tab-settings', 'sheet', 'locked'].forEach((id) => assert(r.text.indexOf(`id="${id}"`) >= 0, id));
    assert(/<select id="logSrc"[^>]*><option value="updater">mgu-updater\.log<\/option><option value="mgu-updater">/.test(r.text));
    assert(/<option value="mgu-deploy-verify">mgu-deploy-verify<\/option><option value="journal">journal<\/option><option value="system">system<\/option><\/select>/.test(r.text));
    assert(/img-src blob:;/.test(r.headers['content-security-policy']));
    assert(r.text.indexOf('tokenSource') < 0);
}));

test('icons: a component\'s PNG with the token; nothing else', () => get('/api/icon?id=doom').then((r) => {
    assert.strictEqual(r.status, 401);
    return new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: PORT, path: '/api/icon?id=doom', headers: { Authorization: `Bearer ${token}` }, agent: false }, (res) => {
            const parts = [];
            res.on('data', (d) => parts.push(d));
            res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(parts) }));
        }).on('error', reject);
    });
}).then((r) => {
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.type, 'image/png');
    assert(r.body.equals(PNG_ICON));
    return Promise.all(['bad', 'gone', 'rel', 'nope', ''].map((id) => get(`/api/icon?id=${id}`, { token })));
}).then((rs) => rs.forEach((r) => assert.strictEqual(r.status, 404, r.text))));

test('api without, or with a wrong, token: 401', () => get('/api/state').then((r) => {
    assert.strictEqual(r.status, 401);
    return get('/api/state', { token: 'ab'.repeat(16) });
}).then((r) => {
    assert.strictEqual(r.status, 401);
    return get('/api/state', { headers: { Authorization: `Basic ${token}` } });
}).then((r) => assert.strictEqual(r.status, 401)));

test('state with the token, on both addresses', () => get('/api/state', { token }).then((r) => {
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.updater.version, '9.9.9');
    return get('/api/state', { token }, HOT);
}).then((r) => assert.strictEqual(r.status, 200)));

test('no paths beyond the fixed ones', () => Promise.all(
    ['/../../etc/passwd', '/index.html', '/api/../etc/passwd', '/api/state/x', '/%2e%2e/etc/passwd']
        .map((p) => get(p, { token }))).then((rs) => rs.forEach((r) => assert.strictEqual(r.status, 404, r.text))));

test('ops go to the updater with the web secret and only their own fields', () => {
    received.length = 0;
    return post('/api/op', { token, body: { op: 'source-add', type: 'github', repo: 'a/b', channel: 'branch:main', extra: 1 } })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[0];
            assert.strictEqual(q.secret, 'websecret123');
            assert(typeof q.rid === 'string');
            delete q.rid;
            delete q.secret;
            assert.deepStrictEqual(q, { op: 'source-add', type: 'github', repo: 'a/b', channel: 'branch:main' });
            return post('/api/op', { token, body: { op: 'source-add', type: 'github', repo: 'a/c' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[received.length - 1];
            assert(!('channel' in q), 'no channel: the updater picks');
            return post('/api/op', { token, body: { op: 'source-probe', repo: 'a/d', channel: 'x' } });
        })
        .then((r) => {
            // the probe's answer comes back as it is
            assert.deepStrictEqual(r.json, { repo: 'a/d', name: 'a/d', status: 'ok', releases: false, tags: true, defaultBranch: 'dev',
                branches: ['main', 'dev'], more: false });
            const q = received[received.length - 1];
            assert.deepStrictEqual([q.op, q.repo, 'channel' in q], ['source-probe', 'a/d', false]);
            return post('/api/op', { token, body: { op: 'source-probe', repo: 'a/d', id: 'a_d' } });
        })
        .then(() => {
            assert.strictEqual(received[received.length - 1].id, 'a_d');
            return post('/api/op', { token, body: { op: 'source-edit', id: 'a_d', name: '', url: 'https://x.org/other.json' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[received.length - 1];
            assert.deepStrictEqual([q.op, q.id, q.name, 'url' in q], ['source-edit', 'a_d', '', false], 'an address only with its type');
            return post('/api/op', { token, body: { op: 'source-edit', id: 'a_d', name: 'Mine', type: 'github', repo: 'a/e', channel: 'tags' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[received.length - 1];
            assert.deepStrictEqual([q.name, q.type, q.repo, q.channel], ['Mine', 'github', 'a/e', 'tags']);
            return post('/api/op', { token, body: { op: 'source-add', type: 'https', url: 'https://x.org/catalog.json' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            return post('/api/op', { token, body: { op: 'token-add', token: ' ghp_x \n', source: 'idrive7-apps' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[received.length - 1];
            assert.strictEqual(q.token, 'ghp_x');
            assert(!('source' in q), 'a token belongs to no source');
            return post('/api/op', { token, body: { op: 'token-remove', id: '3f9a01c2' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            assert.strictEqual(received[received.length - 1].id, '3f9a01c2');
            return post('/api/op', { token, body: { op: 'proxy-set', url: ' socks5://u:p@192.168.8.1:7891 \n', extra: 1 } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            const q = received[received.length - 1];
            assert.deepStrictEqual([q.op, q.url, 'extra' in q], ['proxy-set', 'socks5://u:p@192.168.8.1:7891', false]);
            return post('/api/op', { token, body: { op: 'login-start', source: 'idrive7-apps' } });
        })
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            assert(!('source' in received[received.length - 1]));
            return post('/api/op', { token, body: { op: 'source-remove', id: 'mgu-store' } });
        })
        .then((r) => {
            assert.strictEqual(r.status, 422);
            assert.strictEqual(r.json.error, 'built in');
        });
});

test('the Store\'s other requests: only their own fields', () => {
    const asks = [
        [{ op: 'dns-set', server: 'cloudflare', lease: 'old' }, { op: 'dns-set', server: 'cloudflare' }],
        [{ op: 'dns-test', server: '1.2.3.4' }, { op: 'dns-test' }],
        [{ op: 'check', id: 'x' }, { op: 'check' }],
        [{ op: 'install', id: 'doom', replace: true }, { op: 'install', id: 'doom' }],
        [{ op: 'uninstall', id: 'doom', tools: ['r'], all: true }, { op: 'uninstall', id: 'doom', tools: ['r'] }],
        [{ op: 'uninstall', id: 'doom', tools: [] }, { op: 'uninstall', id: 'doom' }],
        [{ op: 'rollback', id: 'doom' }, { op: 'rollback', id: 'doom' }],
        [{ op: 'setup', id: 'mgu-render' }, { op: 'setup', id: 'mgu-render' }],
        [{ op: 'cancel', id: 'doom', extra: 1 }, { op: 'cancel', id: 'doom' }],
        [{ op: 'cancel', all: true, id: 'doom' }, { op: 'cancel', all: true }],
        [{ op: 'safe-mode-off' }, { op: 'safe-mode-off' }],
        [{ op: 'stats', on: false }, { op: 'stats', on: false }],
        [{ op: 'wifi-enable', on: true }, { op: 'wifi-enable', on: true }],
        [{ op: 'wifi-5ghz', on: false }, { op: 'wifi-5ghz', on: false }],
        [{ op: 'wifi-scan' }, { op: 'wifi-scan' }],
        [{ op: 'wifi-connect', ssid: 'Home', psk: 'secret12' }, { op: 'wifi-connect', ssid: 'Home', psk: 'secret12' }],
        [{ op: 'wifi-connect', ssid: 'Cafe' }, { op: 'wifi-connect', ssid: 'Cafe' }],
        [{ op: 'wifi-forget', ssid: 'Home' }, { op: 'wifi-forget', ssid: 'Home' }],
        [{ op: 'uplink-prefer', kind: '' }, { op: 'uplink-prefer', kind: '' }],
        [{ op: 'usb-phone', on: false }, { op: 'usb-phone', on: false }]];
    return asks.reduce((p, a) => p.then(() => {
        received.length = 0;
        return post('/api/op', { token, body: a[0] }).then((r) => {
            assert.deepStrictEqual(r.json, { ok: true }, JSON.stringify(a[0]));
            const q = Object.assign({}, received[0]);
            assert.strictEqual(q.secret, 'websecret123');
            delete q.rid;
            delete q.secret;
            assert.deepStrictEqual(q, a[1]);
        });
    }), Promise.resolve());
});

test('Update all: an install of each written at once, none answered yet; a Cancel all then is written after them', () => {
    received.length = 0;
    held = [];
    const release = () => { (held || []).forEach((f) => f()); held = null; };
    const all = post('/api/op', { token, body: { op: 'update-all', ids: ['a', 'b', 'c'] } });
    return until('the three installs', () => received.length === 3)
        .then(() => post('/api/op', { token, body: { op: 'cancel', all: true } }))
        .then((r) => {
            assert.deepStrictEqual(r.json, { ok: true });
            assert.deepStrictEqual(received.map((q) => [q.op, q.id || q.all]), [['install', 'a'], ['install', 'b'], ['install', 'c'], ['cancel', true]]);
            release();
            return all;
        })
        .then((r) => assert.deepStrictEqual(r.json, { ok: true }), (e) => { release(); throw e; });
});

test('Update all with one refused: the others still go, the refusal comes back', () => {
    received.length = 0;
    return post('/api/op', { token, body: { op: 'update-all', ids: ['a', 'nope'] } }).then((r) => {
        assert.deepStrictEqual([r.status, r.json.error], [422, 'nope is not in any source']);
        assert.deepStrictEqual(received.map((q) => q.id), ['a', 'nope']);
    });
});

test('requests the page cannot make are refused before the updater', () => {
    received.length = 0;
    const bad = [
        { op: 'web', enable: false }, { op: 'reboot' }, { op: 'install' }, { op: 'install', id: 5 }, { op: 'uninstall', id: 'a', tools: 'b' },
        { op: 'uninstall', id: 'a', tools: [1] }, { op: 'wifi-connect', ssid: 5 }, { op: 'wifi-connect', ssid: 'n', psk: 'x'.repeat(64) },
        { op: 'wifi-enable' }, { op: 'stats', on: 'yes' }, { op: 'uplink-prefer', kind: 1 }, { op: 'logs', unit: 'mgu-uplink' },
        { op: 'source-probe' },
        { op: 'source-add', type: 'github', repo: 'a/b', channel: 3 },
        { op: 'source-add', type: 'https' },
        { op: 'source-add', type: 'file', path: '/' }, { op: 'token-set', source: 'x', token: 'y' }, { op: 'token-clear', source: 'x' },
        { op: 'update-all' }, { op: 'update-all', ids: [] }, { op: 'update-all', ids: [5] }, { op: 'update-all', ids: 'a' },
        { op: 'token-add' }, { op: 'token-add', token: 'y', label: 5 }, { op: 'token-remove' }, { op: 'proxy-set' }, { op: 'proxy-set', url: 5 }, { op: 'toString' }, ['x']];
    return Promise.all(bad.map((body) => post('/api/op', { token, body }))).then((rs) => {
        rs.forEach((r) => assert.strictEqual(r.status, 400, r.text));
        assert.strictEqual(received.length, 0);
        return post('/api/op', { token, body: 'op=check', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    }).then((r) => assert.strictEqual(r.status, 415));
});

test('source-edit without an id, with a bad name or type is refused before the updater', () => {
    received.length = 0;
    const bad = [{ op: 'source-edit', name: 'x' }, { op: 'source-edit', id: 'a', name: 5 }, { op: 'source-edit', id: 'a', name: 'x'.repeat(65) },
        { op: 'source-edit', id: 'a', type: 'file', path: '/' }];
    return Promise.all(bad.map((body) => post('/api/op', { token, body }))).then((rs) => {
        assert.deepStrictEqual([rs.map((r) => r.status), received.length], [[400, 400, 400, 400], 0]);
    });
});

test('a body over 16 KiB: 413', () => post('/api/op', { token, body: { op: 'token-add', token: 'a'.repeat(20000) } })
    .then((r) => assert.strictEqual(r.status, 413)).catch((e) => assert(/ECONNRESET|EPIPE/.test(e.code), e.message)));

test('logs: the log file tail and the journals through the updater', () => get('/api/logs?src=updater', { token })
    .then((r) => {
        assert.strictEqual(r.json.text, 'older line\nnewest line\n');
        return get('/api/logs?src=mgu-uplink', { token });
    })
    .then((r) => {
        assert.strictEqual(r.json.text, 'log of mgu-uplink');
        const q = received[received.length - 1];
        assert.strictEqual(q.op, 'logs');
        assert.strictEqual(q.lines, 300);
        return get('/api/logs?src=system', { token });
    })
    .then((r) => {
        assert.strictEqual(r.json.text, 'log of system');
        assert.strictEqual(received[received.length - 1].unit, 'system');
        return get('/api/logs?src=journal', { token });
    })
    .then((r) => {
        assert.strictEqual(r.json.text, 'log of journal');
        return get('/api/logs?src=../../etc/shadow', { token });
    })
    .then((r) => assert.strictEqual(r.status, 400)));

test('a log file that is not the updater\'s is not read', () => {
    fs.chownSync(logFile, WEB_UID, WEB_GID);
    return get('/api/logs?src=updater', { token }).then((r) => {
        assert.strictEqual(r.json.text, 'older line\n');
        fs.chownSync(logFile, 0, 0);
    });
});

test('the updater going away and coming back', () => {
    clients.forEach((c) => c.destroy());
    return until('503', () => get('/api/state', { token }).then((r) => r.status === 503))
        .then(() => until('state again', () => get('/api/state', { token }).then((r) => r.status === 200)));
});

test('the uplink address: served to its router alone', () => {
    links(HOT, { addr: UP, from: ROUTER });
    return until('the uplink', () => JSON.stringify(lastListening()) === JSON.stringify(['127.0.0.1', HOT, UP]))
        .then(() => request(UP, 'GET', '/api/state', { token, localAddress: ROUTER }))
        .then((r) => {
            assert.strictEqual(r.status, 200);
            return request(UP, 'GET', '/api/state', { token }).then(() => false, () => true);
        })
        .then((refused) => {
            assert(refused, 'no other client');
            // not a host's own address, or one already served: left out
            links(HOT, { addr: '224.0.0.1', from: ROUTER });
            return until('the uplink gone', () => JSON.stringify(lastListening()) === JSON.stringify(['127.0.0.1', HOT]));
        })
        .then(() => request(UP, 'GET', '/', {}).then(() => false, () => true))
        .then((refused) => {
            assert(refused, 'nothing on the uplink address');
            links(HOT, { addr: HOT, from: ROUTER });
            return delay(300);
        })
        .then(() => assert.deepStrictEqual(lastListening(), ['127.0.0.1', HOT]));
});

test('an address it cannot listen on: the error, tried again', () => {
    links(HOT);
    links('192.0.2.1'); // TEST-NET-1: no address of this host
    return until('the error', () => server.msgs.filter((m) => m.listening).pop().error).then(() => {
        const m = server.msgs.filter((x) => x.listening).pop();
        assert(/^cannot listen on 192\.0\.2\.1:8470: /.test(m.error), m.error);
        assert.deepStrictEqual(m.listening, ['127.0.0.1']);
        links(HOT);
        return until('served again', () => {
            const l = server.msgs.filter((x) => x.listening).pop();
            return l.error === null && JSON.stringify(l.listening) === JSON.stringify(['127.0.0.1', HOT]);
        });
    });
});

test('10 wrong tokens in a minute: 429, the right one too; requests without one do not count', () => {
    // the 2 wrong ones of 'api without, or with a wrong, token' were the first; the
    // server takes requests side by side, so those without a token go before the 10th
    const all = (n, opts) => Promise.all(Array.from({ length: n }, () => get('/api/state', opts)));
    return all(12, {}).then((none) => all(8, { token: 'cd'.repeat(16) }).then((wrong) => none.concat(wrong))).then((rs) => {
        rs.forEach((r) => assert.strictEqual(r.status, 401));
        return get('/api/state', { token });
    }).then((r) => {
        assert.strictEqual(r.status, 429);
        return get('/api/state');
    }).then((r) => {
        assert.strictEqual(r.status, 429);
        return get('/api/state', { token }, HOT); // another client address
    }).then((r) => assert.strictEqual(r.status, 200));
});

test('the hotspot address going away stops serving it', () => {
    links(null);
    return until('127.0.0.1 alone', () => JSON.stringify(lastListening()) === JSON.stringify(['127.0.0.1']))
        .then(() => get('/api/state', { token }, HOT).then(() => false, () => true))
        .then((refused) => assert(refused, 'nothing on the hotspot address'));
});

test('the server exits when its stdin closes (the updater went away)', () => {
    const c = server.c;
    c.stdin.end();
    return new Promise((resolve) => c.on('exit', (code) => resolve(code))).then((code) => {
        assert.strictEqual(code, 0);
        return get('/').then(() => false, () => true);
    }).then((refused) => assert(refused));
});

fake.listen(sockPath, () => {
    fs.chownSync(sockPath, 0, WEB_GID);
    fs.chmodSync(sockPath, 0o660);
    let failed = 0;
    tests.reduce((p, t) => p.then(() => t.fn()).then(() => console.log(`ok   ${t.name}`), (err) => {
        failed++;
        console.log(`FAIL ${t.name}\n     ${err.stack}`);
    }), Promise.resolve()).then(() => {
        console.log(failed ? `${failed} of ${tests.length} failed` : `all ${tests.length} passed`);
        if (failed && server) {
            console.log(server.msgs.map((m) => JSON.stringify(m)).join('\n'));
        }
        setTimeout(() => process.exit(failed ? 1 : 0), 300);
    });
});
