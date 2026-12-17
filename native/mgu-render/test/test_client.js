'use strict';
// js/mgu_render_client.js and the embed layouts: what X_READY offers (this renderer's 22 words, an older one's 13),
// X_MODE for each layout, a layout not offered never asked for and nothing of the app sent or shown meanwhile (first
// connection, reconnection, a renderer without the layout), the layout in `state`. With MGU_PUBLISHED_CLIENT (an older
// client: the one the Store ships), that client against this renderer's X_READY and X_STATE.
const assert = require('assert');
const { RenderClient, LAYOUTS } = require('../js/mgu_render_client');

let pass = 0;
const ok = (what, f) => { f(); pass++; console.log(`ok   ${what}`); };
const X_MODE = 0x4d520001, X_READY = 0x4d520101, X_STATE = 0x4d520102, E_READY = 101;
const PLACE = 2, SHOW = 3, CLAIM = 9, FRAME = 7, PIXMAP = 0x4d520003;
const PAGE = [104, 88, 1796, 632], WIDE = [0, 88, 1920, 632];
const u32 = (w) => { const b = Buffer.alloc(w.length * 4); w.forEach((v, i) => b.writeUInt32LE(v >>> 0, i * 4)); return b; };
/* X_READY: this renderer's (layouts: bits of LAYOUT_*), or an older one's 13 words (layouts null) */
const ready = (caps, layouts, modes) => {
    const w = [1, modes === undefined ? 3 : modes, caps].concat(PAGE, [108, 82, 1790, 638, 4096, 60000]);
    if (layouts === null) return u32(w);
    return u32(w.concat([layouts], layouts & 2 ? WIDE : [0, 0, 0, 0], layouts & 4 ? WIDE : [0, 0, 0, 0]));
};
const E_READY_MSG = u32([1, 1920, 720, 1]);
const client = (opts) => {
    const c = new RenderClient('test_app', { warn() {}, info() {}, error() {} }, opts);
    c.out = [];
    c._write = (b) => { c.out.push(b); return true; };
    c._send = (type) => { c.out.push(u32([type, 0])); return true; };
    return c;
};
const types = (c) => c.out.map((b) => b.readUInt32LE(0));
const modeMsgs = (c) => c.out.filter((b) => b.readUInt32LE(0) === X_MODE)
    .map((b) => Array.from({ length: b.readUInt32LE(4) / 4 }, (_, i) => b.readUInt32LE(8 + i * 4)));
/* a connection: X_READY, then E_READY, the app's ready handler run */
const connect = (c, x, onReady) => {
    c.out = [];
    c.ready = false; c.native = false;
    if (onReady) c.once('ready', onReady);
    c._event(X_READY, x);
    c._event(E_READY, E_READY_MSG);
};
const app = (c) => { c.place({ x: 0, y: 88, w: 1920, h: 632, scale: 1 }); c.claim([{ x: 0, y: 0, w: 10, h: 10 }]); c.show(true); };

ok('the layouts and the widget each one\'s page names', () => assert.deepStrictEqual(
    Object.keys(LAYOUTS).map((l) => [l, LAYOUTS[l].id, LAYOUTS[l].widget]),
    [['page', 0, 'LT_State_A4A_WelcomeApp'], ['wide', 1, 'LT_State_A4A_StockExchange'],
        ['wide-noback', 2, 'LT_State_A4A_NewsDetailsPlayer']]));

ok('X_READY: the layouts offered and their boxes', () => {
    const c = client();
    connect(c, ready(8 | 512, 7));
    assert.deepStrictEqual(c.info.modes, ['layer', 'embed']);
    assert.deepStrictEqual(c.info.layouts, ['page', 'wide', 'wide-noback']);
    assert.deepStrictEqual(c.info.boxes, { page: { x: 104, y: 88, w: 1796, h: 632 },
        wide: { x: 0, y: 88, w: 1920, h: 632 }, 'wide-noback': { x: 0, y: 88, w: 1920, h: 632 } });
    assert.deepStrictEqual(c.info.embedBox, c.info.boxes.page);
    assert.strictEqual(c.info.packed, true);
    connect(c, ready(8, 1 | 4));
    assert.deepStrictEqual(c.info.layouts, ['page', 'wide-noback']);
    assert.strictEqual(c.info.boxes.wide, undefined);
});
ok('X_READY of an older renderer (13 words): the page layout alone', () => {
    const c = client();
    connect(c, ready(8, null));
    assert.deepStrictEqual(c.info.layouts, ['page']);
    assert.deepStrictEqual(Object.keys(c.info.boxes), ['page']);
});
ok('X_READY without embed: no layout', () => {
    const c = client();
    connect(c, ready(8, 7, 1));
    assert.deepStrictEqual(c.info.modes, ['layer']);
    assert.deepStrictEqual(c.info.layouts, []);
});

ok('X_MODE: each layout\'s words; layer and the page layout one word', () => {
    const c = client();
    connect(c, ready(8, 7));
    c.mode('embed', 'wide'); c.mode('embed', 'wide-noback'); c.mode('embed'); c.mode('layer'); c.mode('embed', 'page');
    assert.deepStrictEqual(modeMsgs(c), [[1], [2, 1], [2, 2], [2], [1], [2]]);
    assert.throws(() => c.mode('full'), /mode: layer or embed/);
    assert.throws(() => c.mode('embed', 'full'), /layout: page, wide, wide-noback/);
    c.mode('layer', 'wide');
    assert.strictEqual(c.layout(), 'page');
    assert.throws(() => client({ layout: 'whole' }), /layout/);
});

ok('mode(\'embed\') without a layout: the one the client was made for', () => {
    const c = client({ layout: 'wide' });
    connect(c, ready(8, 7));
    c.mode('embed'); c.mode('layer'); c.mode('embed');
    assert.deepStrictEqual(modeMsgs(c), [[1], [2, 1], [1], [2, 1]]);
    assert.strictEqual(c.layout(), 'wide');
});

ok('a layout offered, asked for in the ready handler: everything sent after it', () => {
    const c = client({ mode: 'embed', layout: 'wide' });
    app(c);
    connect(c, ready(8, 7));
    assert.deepStrictEqual(modeMsgs(c), [[2, 1]]);
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, CLAIM, SHOW]);
});

ok('first connection to a renderer without the layout: nothing asked for, nothing of the app sent, until it falls back', () => {
    const c = client({ mode: 'embed', layout: 'wide' });
    let held;
    connect(c, ready(8, 1), () => { held = c.out.length; app(c); c.pixmap(1, 2, 2, 'rgba'); });
    assert.strictEqual(held, 0);
    assert.deepStrictEqual(c.out, []);
    assert.strictEqual(c.frameWords(new Uint32Array([0])), false);
    c.mode('layer');
    assert.deepStrictEqual(modeMsgs(c), [[1]]);
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, PIXMAP, CLAIM, SHOW]);
    assert.strictEqual(c.frameWords(new Uint32Array([0])), true);
});

ok('a fallback in the ready handler to a renderer without the layout (an older one): only the fallback is asked for', () => {
    const c = client({ mode: 'embed', layout: 'wide' });
    connect(c, ready(8, null), (screen, info) => {
        c.mode(info.layouts.indexOf('wide') >= 0 ? 'embed' : 'layer', 'wide');
        app(c);
    });
    assert.deepStrictEqual(modeMsgs(c), [[1]]);
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, CLAIM, SHOW]);
});

ok('reconnecting after using a wide layout to a renderer without it: nothing sent again until the app picks', () => {
    const c = client();
    connect(c, ready(8, 7), () => { c.mode('embed', 'wide'); app(c); });
    assert.deepStrictEqual(modeMsgs(c), [[1], [2, 1]]);
    let first;
    connect(c, ready(8, 1), () => { first = c.out.slice(); });
    assert.deepStrictEqual(first, []);
    assert.deepStrictEqual(c.out, []);
    c.mode('embed', 'page');
    assert.deepStrictEqual(modeMsgs(c), [[2]]);
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, CLAIM, SHOW]);
});

ok('reconnecting to a renderer with the layout: sent again as it was', () => {
    const c = client();
    connect(c, ready(8, 7), () => { c.mode('embed', 'wide-noback'); app(c); });
    connect(c, ready(8, 7));
    assert.deepStrictEqual(modeMsgs(c), [[2, 2]]);
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, CLAIM, SHOW]);
});

ok('a layout asked for while held, then one offered: held while not offered, everything sent once', () => {
    const c = client({ mode: 'embed', layout: 'wide' });
    connect(c, ready(8, 1), () => { app(c); c.mode('embed', 'wide-noback'); });
    assert.deepStrictEqual(c.out, []);
    c.mode('embed', 'page');
    c.mode('embed', 'page');
    assert.deepStrictEqual(types(c), [X_MODE, PLACE, CLAIM, SHOW]);
});

ok('X_STATE: the mode and the layout; an older renderer\'s 3 words: embed is the page layout', () => {
    const c = client();
    const st = [];
    c.on('state', (s) => st.push(s));
    c._event(X_STATE, u32([2, 1, 1, 1]));
    c._event(X_STATE, u32([2, 1, 1, 2]));
    c._event(X_STATE, u32([2, 0, 1, 0]));
    c._event(X_STATE, u32([1, 1, 1, 0]));
    c._event(X_STATE, u32([2, 1, 0]));
    c._event(X_STATE, u32([1, 0, 0]));
    assert.deepStrictEqual(st, [
        { mode: 'embed', onScreen: true, front: true, layout: 'wide' },
        { mode: 'embed', onScreen: true, front: true, layout: 'wide-noback' },
        { mode: 'embed', onScreen: false, front: true, layout: 'page' },
        { mode: 'layer', onScreen: true, front: true, layout: null },
        { mode: 'embed', onScreen: true, front: false, layout: 'page' },
        { mode: 'layer', onScreen: false, front: false, layout: null }]);
});

if (process.env.MGU_PUBLISHED_CLIENT) {
    const Old = require(process.env.MGU_PUBLISHED_CLIENT).RenderClient;
    ok('the published client against this renderer: modes, boxes and caps as before (packed is 512)', () => {
        const c = new Old('store', { warn() {}, info() {}, error() {} }, { mode: 'embed' });
        c.out = [];
        c._write = (b) => { c.out.push(b); return true; };
        c._event(X_READY, ready(8 | 32 | 512, 7));
        c._event(E_READY, E_READY_MSG);
        assert.deepStrictEqual(c.info.modes, ['layer', 'embed']);
        assert.deepStrictEqual(c.info.embedBox, { x: 104, y: 88, w: 1796, h: 632 });
        assert.deepStrictEqual(c.info.appArea, { x: 108, y: 82, w: 1790, h: 638 });
        assert.strictEqual(c.info.packed, true);
        assert.strictEqual(c.info.zeroCopy, true);
        assert.strictEqual(c.info.pixmapSide, 4096);
        assert.strictEqual(c.info.refreshMhz, 60000);
        assert.deepStrictEqual(modeMsgs(c), [[2]]);
        const st = [];
        c.on('state', (s) => st.push(s));
        c._event(X_STATE, u32([2, 1, 1, 0]));
        assert.deepStrictEqual(st, [{ mode: 'embed', onScreen: true, front: true }]);
    });
}
console.log(`test_client: ${pass} checks pass`);
