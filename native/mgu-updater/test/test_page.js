'use strict';
/**
 * The phone page's script (go/web/page.js) against a fake DOM and
 * API: the tabs and the pages pushed on them; Add source asks about a
 * repository on leaving the box or on the first Add, never per keystroke,
 * waits for the answer and adds the repository on the one thing it has,
 * or lists what it has to pick from (a tap adds it on that), adds nothing
 * it could not ask about and asks again after a failure; a /tree/ address
 * and a catalog URL are added at once; an app's page sends its actions,
 * Remove through its confirm step; a switch shows what was asked until the
 * state says so; an icon is fetched once; Logs lists the archives the Store
 * saved, each downloaded by its name; a source's page edits its name,
 * address and channel, sending only what was changed. Node 8+.
 *
 *   node test/test_page.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const js = fs.readFileSync(path.join(__dirname, '..', 'go', 'web', 'page.js'), 'utf8');

const els = {};
class Node {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.value = '';
        this.hidden = false;
        this.disabled = false;
        this.checked = false;
        this.className = '';
        this.attrs = {};
        this.style = {};
        this.options = [];
        this._text = '';
        this._id = '';
    }
    get id() { return this._id; }
    set id(v) { this._id = v; els[v] = this; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children.forEach((c) => { c.parentNode = null; }); this.children = []; }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children[this.children.length - 1] || null; }
    appendChild(c) {
        if (c.parentNode) { c.parentNode.removeChild(c); }
        c.parentNode = this;
        this.children.push(c);
        return c;
    }
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; }
    removeAttribute(k) { delete this.attrs[k]; }
    focus() {}
    select() {}
    click() { if (this.onclick && !this.disabled) { this.onclick({ stopPropagation() {}, preventDefault() {} }); } }
}
const byId = (id) => els[id] || (() => { const n = new Node('div'); n.id = id; return n; })();
global.document = { getElementById: byId, createElement: (t) => new Node(t), createElementNS: (ns, t) => new Node(t), body: new Node('body'),
    execCommand: () => true };
global.location = { hash: '', pathname: '/', reload() {} };
const pushedStates = [];
global.history = { replaceState() {}, pushState(s) { pushedStates.push(s); }, back() {} };
global.sessionStorage = { setItem() {}, getItem: (k) => (k === 'mgu-web-token' ? 'abc' : null), removeItem() {} };
global.window = { addEventListener() {}, scrollTo() {} };
let ticker = null;
global.setInterval = (fn) => { ticker = fn; return 0; };
const blobs = [];
global.URL = { createObjectURL: (b) => { blobs.push(b); return 'blob:x'; }, revokeObjectURL() {} };
byId('sheet').hidden = true;
byId('logSrc').options = [{ value: 'updater' }];
['back', 'logPick', 'logForm'].forEach(byId);

const sent = [];
let queued = false;
const pending = [];
let iconFetches = 0;
let iconFailure = null;
const archives = [];
let state = { updater: { version: 'x' }, online: true, catalog: {}, sources: [], tokens: [], components: [] };
global.fetch = (p, o) => {
    if (/^\/api\/icon/.test(p)) {
        iconFetches++;
        if (iconFailure) { return iconFailure(); }
        return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve({}) });
    }
    if (/^\/api\/saved/.test(p)) {
        archives.push([p, o.headers.Authorization]);
        return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve({ archive: p }) });
    }
    const body = o && o.body ? JSON.parse(o.body) : null;
    if (body) { sent.push(body); }
    if (body && body.op === 'home-queue') { queued = true; }
    if (body && body.op === 'home-cancel') { queued = false; }
    const reply = body && body.op === 'home-list' ? Promise.resolve(queued ? { pending: 'Scheduled', key: 'ticket' } :
        { held: [{ uid: 12448, name: 'stock' }] }) :
        body && body.op === 'home-preview' ? Promise.resolve({ preview: 'Archive stock', key: 'ticket' }) :
        body && body.op === 'source-probe' ? new Promise((r, j) => pending.push({ r, j })) :
        Promise.resolve(body ? { ok: true } : state);
    return reply.then((j) => ({ status: 200, ok: true, json: () => Promise.resolve(j) }),
        (e) => ({ status: 502, ok: false, json: () => Promise.resolve({ error: e.message }) }));
};
new Function(js)();

const tick = () => new Promise((r) => setTimeout(r, 5));
const settle = () => tick().then(tick).then(tick);
const all = (n) => [n].concat(...n.children.map(all));
const byText = (text, root) => all(root || els.view).filter((n) => n.onclick && n.textContent.indexOf(text) >= 0)
    .sort((a, b) => a.textContent.length - b.textContent.length)[0];
const tap = (text, root) => {
    const n = byText(text, root);
    assert(n, `nothing to tap with "${text}"`);
    n.click();
};
// the page's poll, as its timer runs it
const pollNow = () => { ticker(); return settle(); };
const submit = () => els.addForm.onsubmit({ preventDefault() {} });
const type = (v) => { els.addValue.value = v; els.addValue.oninput(); };
const adds = () => sent.filter((b) => b.op === 'source-add');
const picks = () => els.pickList.children.map((r) => r.textContent);

(async () => {
    await settle();
    // the first page: the Store tab
    assert.strictEqual(els['tab-store'].className, 'tab on');
    assert.strictEqual(els.bar.hidden, true);
    // Settings, then Sources, pushed on it
    els['tab-settings'].onclick();
    await settle();
    tap('Sources');
    await settle();
    assert.deepStrictEqual(pushedStates.map((s) => s.name), ['sources']);
    assert.strictEqual(els.bar.hidden, false);
    assert.strictEqual(els.barTitle.textContent, 'Sources');

    // pasted and Add tapped at once: asks first, adds nothing yet
    sent.length = 0;
    type('O/R');
    submit();
    await tick();
    assert.deepStrictEqual(sent.map((b) => b.op), ['source-probe'], 'first Add asks');
    assert.strictEqual(els.addSubmit.disabled, true, 'Add waits');
    submit();
    await tick();
    assert.strictEqual(sent.length, 1, 'nothing added while checking');
    // more than one thing to add it on: listed, a tap adds it on that, as GitHub spells it
    pending.shift().r({ repo: 'O/R', name: 'o/r', status: 'ok', releases: false, tags: true, defaultBranch: 'main', branches: ['main', 'dev'] });
    await tick();
    assert.strictEqual(els.addSubmit.disabled, false);
    assert.strictEqual(els.pick.hidden, false);
    assert.deepStrictEqual(picks(), ['Tags', 'main (default branch)', 'dev']);
    assert.strictEqual(adds().length, 0, 'nothing added until picked');
    tap('dev', els.pickList);
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'o/r', channel: 'branch:dev' }]);
    assert.strictEqual(els.addValue.value, '', 'cleared once added');
    assert.strictEqual(els.pick.hidden, true);

    // typing: no probe per keystroke; leaving the box asks once
    sent.length = 0;
    for (const v of ['a', 'a/', 'a/b', 'a/bc']) { type(v); }
    await tick();
    assert.strictEqual(sent.length, 0, 'no probe while typing');
    els.addValue.onchange();
    els.addValue.onchange();
    await tick();
    assert.deepStrictEqual(sent, [{ op: 'source-probe', repo: 'a/bc' }], 'once on leaving the box');
    // nothing listed: Add adds it as typed, and the updater picks
    pending.shift().r({ repo: 'a/bc', status: 'ok', releases: false, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.strictEqual(els.addNote.hidden, true);
    assert.strictEqual(adds().length, 0, 'leaving the box adds nothing');
    submit();
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'a/bc' }]);

    // one thing to add it on, Add tapped while asking: added on it once answered
    sent.length = 0;
    type('github.com/k/one');
    submit();
    await tick();
    pending.shift().r({ repo: 'k/one', name: 'K/one', status: 'ok', releases: true, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'K/one', channel: 'releases' }]);

    // not reachable: why, Sign in and Add a token offered, nothing added; a new account asks again
    sent.length = 0;
    state = Object.assign({}, state, { signin: true });
    type('p/private');
    submit();
    await tick();
    pending.shift().r({ repo: 'p/private', status: 'auth-needed' });
    await tick();
    assert.strictEqual(els.addNote.textContent, 'Not found or private');
    assert.strictEqual(els.pickAuth.hidden, false);
    submit();
    await tick();
    assert.strictEqual(adds().length, 0, 'not added while no account reaches it');
    // Add a token, from right there: the repository is asked about again with it
    tap('Add a token', els.pickAuth);
    assert.strictEqual(els.sheet.hidden, false);
    els.sheetInput.value = ' ghp_new ';
    state = Object.assign({}, state, { tokens: [{ id: 't1', label: 'me', usedBy: [] }] });
    tap('Add', els.sheetBtns);
    await settle();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'token-add'), [{ op: 'token-add', token: 'ghp_new' }]);
    assert.strictEqual(els.sheet.hidden, true);
    assert.deepStrictEqual(sent.filter((b) => b.op === 'source-probe').map((b) => b.repo), ['p/private', 'p/private'], 'asked again');
    pending.shift().r({ repo: 'p/private', status: 'ok', releases: false, tags: false, defaultBranch: 'main', branches: ['main'] });
    await tick();
    assert.strictEqual(adds().length, 0, 'asked again: added only on Add');
    submit();
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 'p/private', channel: 'branch:main' }]);

    // the updater not answering: why, nothing added; Add asks again
    sent.length = 0;
    type('s/slow');
    submit();
    await tick();
    pending.shift().j(new Error('the updater did not answer'));
    await tick();
    assert.strictEqual(els.addNote.textContent, 'the updater did not answer');
    assert.strictEqual(els.addSubmit.disabled, false);
    assert.strictEqual(adds().length, 0);
    submit();
    await tick();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'source-probe').map((b) => b.repo), ['s/slow', 's/slow'], 'asked again');
    pending.shift().r({ repo: 's/slow', status: 'ok', releases: true, tags: false, defaultBranch: null, branches: [] });
    await tick();
    assert.deepStrictEqual(adds(), [{ op: 'source-add', type: 'github', repo: 's/slow', channel: 'releases' }]);

    // a /tree/ address adds that branch on the first Add, no probe
    sent.length = 0;
    type('https://github.com/x/y/tree/dev');
    submit();
    await tick();
    assert.deepStrictEqual(sent, [{ op: 'source-add', type: 'github', repo: 'x/y', channel: 'branch:dev' }]);
    // a catalog URL, and host/path without https://, are added at once
    for (const [v, url] of [['https://example.org/catalog.json', 'https://example.org/catalog.json'], ['example.org/k7q2m9', 'https://example.org/k7q2m9']]) {
        sent.length = 0;
        type(v);
        els.addValue.onchange();
        submit();
        await tick();
        assert.deepStrictEqual(sent, [{ op: 'source-add', type: 'https', url }], v);
    }
    // anything else: why, nothing sent
    sent.length = 0;
    type('not a source');
    submit();
    await tick();
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(els.addNote.textContent, 'Not owner/repo or https://host/path');

    // Edit source: a name alone leaves the address out, whatever the repository could be asked about
    const edits = () => sent.filter((b) => b.op === 'source-edit');
    const save = () => els.srcForm.onsubmit({ preventDefault() {} });
    const open = async (text) => {
        els['tab-settings'].onclick();
        tap('Sources');
        await settle();
        sent.length = 0;
        tap(text);
        await settle();
    };
    state = Object.assign({}, state, { sources: [
        { id: 'mgu-store', type: 'github', label: 'r/store', name: null, builtin: true, usb: false, channel: 'releases', status: 'ok' },
        { id: 'o_r', type: 'github', label: 'o/r', name: null, builtin: false, usb: false, channel: 'branch:main', status: 'ok' },
        { id: 's-1', type: 'https', label: 'https://example.org/catalog.json', name: 'Shop', builtin: false, usb: false, channel: null, status: 'ok' }] });
    await pollNow();
    await open('o/r');
    assert.strictEqual(els.barTitle.textContent, 'Edit source');
    assert.strictEqual(els['tab-settings'].className, 'tab on');
    assert.deepStrictEqual(sent, [{ op: 'source-probe', repo: 'o/r', id: 'o_r' }]);
    assert.deepStrictEqual([els.srcName.value, els.srcAddress.value, els.srcChannel.value], ['', 'o/r', 'branch:main']);
    pending.shift().j(new Error('offline'));
    await settle();
    els.srcName.value = ' Mine ';
    save();
    await settle();
    assert.deepStrictEqual(edits(), [{ op: 'source-edit', id: 'o_r', name: 'Mine' }]);
    // its channel, once picked
    await open('o/r');
    pending.shift().r({ repo: 'o/r', name: 'o/r', status: 'ok', releases: true, tags: false, defaultBranch: 'main', branches: ['main', 'dev'] });
    await settle();
    assert.deepStrictEqual(els.srcChannel.children.map((o) => o.value), ['releases', 'branch:main', 'branch:dev']);
    assert.strictEqual(els.srcChannel.value, 'branch:main');
    els.srcChannel.value = 'releases';
    els.srcChannel.onchange();
    save();
    await settle();
    assert.deepStrictEqual(edits(), [{ op: 'source-edit', id: 'o_r', name: '', type: 'github', repo: 'o/r', channel: 'releases' }]);
    // another repository: asked about, saved once the answer is in; one that cannot be read is not saved
    await open('o/r');
    pending.shift().r({ repo: 'o/r', name: 'o/r', status: 'ok', releases: true, branches: [] });
    await settle();
    els.srcAddress.value = 'o/gone';
    els.srcAddress.oninput();
    save();
    await settle();
    pending.shift().r({ repo: 'o/gone', status: 'auth-needed' });
    await settle();
    assert.deepStrictEqual([edits(), els.srcNote.textContent], [[], 'Not found or private']);
    els.srcAddress.value = 'o/new';
    els.srcAddress.oninput();
    els.srcAddress.onchange();
    save();
    await settle();
    assert.strictEqual(edits().length, 0);
    pending.shift().r({ repo: 'o/new', name: 'O/new', status: 'ok', releases: false, tags: true, defaultBranch: 'main', branches: ['main'] });
    await settle();
    assert.deepStrictEqual(edits(), [{ op: 'source-edit', id: 'o_r', name: '', type: 'github', repo: 'O/new', channel: 'branch:main' }], 'the channel stays');
    // one without its channel: chosen here before it is saved
    await open('o/r');
    pending.shift().r({ repo: 'o/r', name: 'o/r', status: 'ok', releases: true, branches: [] });
    await settle();
    els.srcAddress.value = 'o/other';
    els.srcAddress.oninput();
    save();
    await settle();
    pending.shift().r({ repo: 'o/other', name: 'o/other', status: 'ok', releases: true, tags: true, defaultBranch: 'dev', branches: ['dev'] });
    await settle();
    save();
    await settle();
    assert.deepStrictEqual([edits(), els.srcNote.textContent], [[], 'Choose a channel']);
    els.srcChannel.value = 'tags';
    els.srcChannel.onchange();
    save();
    await settle();
    assert.deepStrictEqual(edits(), [{ op: 'source-edit', id: 'o_r', name: '', type: 'github', repo: 'o/other', channel: 'tags' }]);
    // a catalog: no channel, its address saved without asking
    await open('Shop');
    assert.deepStrictEqual([sent, els.srcChannelRow.hidden, els.srcName.value], [[], true, 'Shop']);
    els.srcAddress.value = 'https://example.org/v2.json';
    els.srcAddress.oninput();
    els.srcAddress.onchange();
    save();
    await settle();
    assert.deepStrictEqual(edits(), [{ op: 'source-edit', id: 's-1', name: 'Shop', type: 'https', url: 'https://example.org/v2.json' }]);
    // a repository for it: sent without asking what it has, for the updater to refuse
    await open('Shop');
    els.srcAddress.value = 'o/r';
    els.srcAddress.oninput();
    els.srcAddress.onchange();
    save();
    await settle();
    assert.deepStrictEqual(sent, [{ op: 'source-edit', id: 's-1', name: 'Shop', type: 'github', repo: 'o/r' }]);
    // Remove, through its confirm step, which names both
    await open('Shop');
    tap('Remove');
    assert.strictEqual(els.sheetText.textContent, 'https://example.org/catalog.json\nShop');
    tap('Remove', els.sheetBtns);
    await settle();
    assert.deepStrictEqual(sent, [{ op: 'source-remove', id: 's-1' }]);
    // the Store's own source opens nothing
    els['tab-settings'].onclick();
    tap('Sources');
    await settle();
    assert(!byText('r/store'));

    els['tab-settings'].onclick();
    tap('App slots');
    await settle();
    sent.length = 0;
    tap('Preview');
    await settle();
    assert.deepStrictEqual(sent, [{ op: 'home-preview', uid: '12448' }]);
    assert.strictEqual(els.sheetText.textContent, 'Archive stock');
    tap('Schedule recovery', els.sheetBtns);
    await settle();
    assert.deepStrictEqual(sent[1], { op: 'home-queue', uid: '12448', key: 'ticket' });
    assert.strictEqual(els.sheet.hidden, true);
    tap('Cancel recovery');
    await settle();
    assert.deepStrictEqual(sent[3], { op: 'home-cancel', key: 'ticket' });
    assert(byText('Preview'));

    // Installed: an app's row opens its page; Update, and Remove through its confirm step with the tools only it uses
    sent.length = 0;
    state = Object.assign({}, state, { components: [
        { id: 'doom', kind: 'app', title: 'DOOM', installed: '1.0.0', version: '1.0.1', status: 'update', uninstallable: true, requiredAlone: ['r'],
            icon: '/x/doom.png' },
        { id: 'r', kind: 'tool', title: 'Renderer', installed: '0.1.0', version: '0.1.0', status: 'installed', uninstallable: true }] });
    await pollNow();
    els['tab-installed'].onclick();
    await settle();
    assert.strictEqual(els.badge.textContent, '1', 'the tab counts the updates');
    tap('DOOM1.0.0');
    await settle();
    assert.deepStrictEqual(pushedStates[pushedStates.length - 1], { name: 'app', id: 'doom', from: 'installed' });
    tap('Update 1.0.1');
    tap('Remove');
    assert.strictEqual(els.sheet.hidden, false);
    assert.strictEqual(els.sheetTitle.textContent, 'Remove DOOM 1.0.0?');
    assert.strictEqual(els.sheetText.textContent, 'Tools only it uses: Renderer 0.1.0');
    tap('Remove all', els.sheetBtns);
    await settle();
    assert.strictEqual(els.sheet.hidden, true, 'closed once sent');
    assert.deepStrictEqual(sent.filter((b) => b.op === 'install' || b.op === 'uninstall'), [{ op: 'install', id: 'doom' }, { op: 'uninstall', id: 'doom', tools: ['r'] }]);
    assert.strictEqual(iconFetches, 1, 'the icon is fetched once, however often it is drawn');

    iconFetches = 0;
    const image = () => all(els.view).find((n) => n.tagName === 'IMG');
    const failed = [];
    els['tab-settings'].onclick();
    state.components[0].icon = '/x/doom2.png';
    await pollNow();
    for (const [reason, fail] of [
        ['HTTP error', () => Promise.resolve({ ok: false, status: 503 })],
        ['fetch rejection', () => Promise.reject(new Error('offline'))],
        ['blob rejection', () => Promise.resolve({ ok: true, status: 200, blob: () => Promise.reject(new Error('interrupted')) })]
    ]) {
        iconFailure = fail;
        els['tab-installed'].onclick();
        failed.push(image());
        els['tab-store'].onclick();
        await new Promise(setImmediate);
        assert.strictEqual(iconFetches, failed.length, 'share the pending request on ' + reason);
        assert(!image().src, 'keep the letter on ' + reason);
    }
    iconFailure = null;
    els['tab-installed'].onclick();
    await new Promise(setImmediate);
    assert.strictEqual(image().src, 'blob:x', 'a later render retries the same icon');
    failed.forEach((img) => assert(!img.src, 'a retry leaves detached images alone'));
    tap('DOOM1.0.0');
    await new Promise(setImmediate);
    assert.strictEqual(iconFetches, 4, 'the successful retry is cached');
    assert.strictEqual(image().src, 'blob:x', 'the app page uses the cached icon');

    // a waiting update: Cancel on its page, Cancel all on Installed; neither from an updater that cannot cancel
    sent.length = 0;
    state = Object.assign({}, state, { components: [
        { id: 'q1', kind: 'app', title: 'Waiting one', installed: '1.0.0', version: '1.0.1', status: 'update', queued: true, cancellable: true, icon: null },
        { id: 'q2', kind: 'app', title: 'Old one', installed: '1.0.0', version: '1.0.1', status: 'update', queued: true, icon: null }] });
    els['tab-installed'].onclick();
    await pollNow();
    tap('Cancel all');
    tap('Waiting one');
    await settle();
    tap('Cancel');
    await settle();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'cancel'), [{ op: 'cancel', all: true }, { op: 'cancel', id: 'q1' }]);
    state = Object.assign({}, state, { components: state.components.slice(1) });
    els['tab-installed'].onclick();
    await pollNow();
    assert(!byText('Cancel all'));
    tap('Old one');
    await settle();
    assert(!byText('Cancel'));

    // Update all: one request, the Store's own update last
    sent.length = 0;
    const up = (id) => ({ id, kind: 'app', title: id, installed: '1.0.0', version: '1.0.1', status: 'update', icon: null });
    state = Object.assign({}, state, { components: [up('robertn_store'), up('u1'), up('u2')] });
    els['tab-installed'].onclick();
    await pollNow();
    tap('Update all (3)');
    await settle();
    assert.deepStrictEqual(sent, [{ op: 'update-all', ids: ['u1', 'u2', 'robertn_store'] }]);

    // a switch shows what was asked until the state says so
    sent.length = 0;
    state = Object.assign({}, state, { stats: { on: true } });
    await pollNow();
    els['tab-settings'].onclick();
    await settle();
    assert.strictEqual(els.stats.checked, true);
    els.stats.checked = false;
    els.stats.onchange();
    await settle();
    assert.deepStrictEqual(sent.filter((b) => b.op === 'stats'), [{ op: 'stats', on: false }]);
    assert.strictEqual(els.stats.checked, false, 'not back to the state from before');
    await pollNow();
    assert.strictEqual(els.stats.checked, false, 'nor after a poll from before');
    state = Object.assign({}, state, { stats: { on: false } });
    await pollNow();
    assert.strictEqual(els.stats.checked, false);
    assert(!byText('DNS'));
    state.uplink = { dns: 'network', wifi: { enabled: true, link: 'idle', error: null } };
    await pollNow();
    assert.strictEqual(byText('Wi-Fi').textContent, 'Wi-FiNot connected');
    state.uplink.wifi.error = 'Scan failed';
    await pollNow();
    assert.strictEqual(byText('Wi-Fi').textContent, 'Wi-FiError');
    state.uplink.wifi.error = null;
    await pollNow();
    assert.strictEqual(byText('Wi-Fi').textContent, 'Wi-FiNot connected');
    sent.length = 0;
    tap('DNS');
    tap('Google');
    await settle();
    state.uplink.dns = 'google';
    await pollNow();
    assert.strictEqual(byText('Google').getAttribute('aria-pressed'), 'true');
    const custom = els.dnsValue;
    custom.value = 'network';
    custom.parentNode.onsubmit({ preventDefault() {} });
    assert.strictEqual(els.err.textContent, 'Enter a valid IPv4 address');
    custom.value = '192.168.1.1';
    custom.parentNode.onsubmit({ preventDefault() {} });
    await settle();
    tap('Test connection');
    await settle();
    state.online = false;
    await pollNow();
    tap('Network (recommended)');
    assert.deepStrictEqual(sent, [{ op: 'dns-set', server: 'google' }, { op: 'dns-set', server: '192.168.1.1' },
        { op: 'dns-test' }, { op: 'dns-set', server: 'network' }]);

    // Logs: the saved archives, as the state lists them (newest first), each downloaded with the token
    els['tab-settings'].onclick();
    await settle();
    tap('Logs');
    await settle();
    assert(!byText('mgu-logs-'), 'no archives: no list');
    state = Object.assign({}, state, { savedLogs: [{ name: 'mgu-logs-0012-20261217T081500Z.txt.gz', size: 412345 },
        { name: 'mgu-logs-0011-20261216T070000Z.txt.gz', size: 2048 }] });
    await pollNow();
    const rows = all(els.view).filter((n) => n.onclick && /^mgu-logs-/.test(n.textContent)).map((n) => n.textContent);
    assert.deepStrictEqual(rows, ['mgu-logs-0012-20261217T081500Z.txt.gz403 KB', 'mgu-logs-0011-20261216T070000Z.txt.gz2 KB']);
    blobs.length = 0;
    tap('mgu-logs-0011-');
    await settle();
    assert.deepStrictEqual(archives, [['/api/saved?name=mgu-logs-0011-20261216T070000Z.txt.gz', 'Bearer abc']]);
    assert.deepStrictEqual(blobs, [{ archive: '/api/saved?name=mgu-logs-0011-20261216T070000Z.txt.gz' }], 'saved as a file');
    console.log('page: all pass');
})().catch((e) => { console.error(e); process.exit(1); });
