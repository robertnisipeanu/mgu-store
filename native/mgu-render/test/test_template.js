'use strict';
// js/hmi_template.js against a stand-in identifier table (each name's number from its hash): the page layout's
// template pinned byte for byte (mgu-render 0.6.26's), the wide ones pinned (wide: mgu-render 0.7.0's; the noback ones are OverlayBasic pages)
// and checked field by field, and
// write(): every layout and its line, a layout left out when HmiMain3D lacks a name it needs or a stock widget file
// defines its name (or a widget file cannot be read), never the page layout's.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const t = require('../js/hmi_template.js');
const { LAYOUTS: CLIENT_LAYOUTS } = require('../js/mgu_render_client.js');

const number = (n) => {
    let h = 2166136261;
    for (const ch of n) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    return h % 100000 + 1;
};
const ids = (lacking) => ({ has: (n) => n !== lacking, get: number });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let pass = 0;
const ok = (what, f) => { f(); pass++; console.log(`ok   ${what}`); };

// sha-256 of the template mgu-render 0.6.26's js/hmi_template.js wrote for surface 0x500
const PAGE = '997d4a7b95bc023e5f7e555e405f3f19d62f1ca8477146b0c85a9d520209150a';
const WIDE = '25388ed99bc8a996efc0471ed25e1dc51a70f629809ee0f8e69f4e82de5fad13';
const WIDE_NOBACK = '5d08a774259f5a30b9a5326736ef62b0a1b3193b37300286c0e1d263bc1adc9b';
const WIDE_NOBACK_TALL = 'b973195cec58d7e930084537bf21b707c768acdb9442d0e4fd240a7176ea4c4e';

/* protobuf: the fields of b[s..e) */
function fields(b, s, e) {
    const out = [];
    let i = s;
    const vi = () => { let r = 0, m = 1, c; do { c = b[i++]; r += (c & 127) * m; m *= 128; } while (c & 128); return r; };
    while (i < e) {
        const k = vi(), f = Math.floor(k / 8), w = k % 8;
        if (w === 0) out.push({ f, v: vi() });
        else if (w === 2) { const l = vi(); out.push({ f, s: i, e: i + l }); i += l; }
        else if (w === 5) { out.push({ f, x: b.readFloatLE(i) }); i += 4; }
        else throw new Error(`wire type ${w}`);
    }
    return out;
}
/* the number in a message { 1: n } */
const num = (b, fl) => fields(b, fl.s, fl.e).find((g) => g.f === 1).v;
/* every float and every varint in the message, depth first */
function leaves(b, s, e, out) {
    for (const g of fields(b, s, e)) {
        if (g.x !== undefined) out.floats.push(g.x);
        else if (g.v !== undefined) out.ints.push(g.v);
        else { try { leaves(b, g.s, g.e, out); } catch (x) { /* a string */ } }
    }
    return out;
}

ok('page: the template 0.6.26 wrote, byte for byte', () => assert.strictEqual(sha(t.template(ids(), 0x500, 'page')), PAGE));
ok('page: the default when no layout is named', () => assert.strictEqual(sha(t.template(ids(), 0x500)), PAGE));
ok('wide: the template 0.7.0 wrote, byte for byte; wide-noback and wide-noback-tall (OverlayBasic pages) pinned', () => {
    assert.strictEqual(sha(t.template(ids(), 0x501, 'wide')), WIDE);
    assert.strictEqual(sha(t.template(ids(), 0x501, 'wide-noback')), WIDE_NOBACK);
    assert.strictEqual(sha(t.template(ids(), 0x502, 'wide-noback-tall')), WIDE_NOBACK_TALL);
});
for (const [layout, widget, page, box, y, sid] of [
    ['page', 'LT_State_A4A_WelcomeApp', 'eWidgetType_PlayerBasic', [104, 1796, 632], 88, 0x500],
    ['wide', 'LT_State_A4A_StockExchange', 'eWidgetType_PlayerBasic', [0, 1920, 632], 88, 0x501],
    ['wide-noback', 'LT_State_A4A_NewsDetailsPlayer', 'eWidgetType_OverlayBasic', [0, 1920, 632], 88, 0x501],
    ['wide-noback-tall', 'LT_State_A4A_WeatherOverviewPlayer', 'eWidgetType_OverlayBasic', [0, 1920, 644], 76, 0x502]]) {
    ok(`${layout}: ${widget} on ${page}, its box and surface`, () => {
        const b = t.template(ids(), sid, layout);
        const def = fields(b, 0, b.length)[0];
        const top = fields(b, def.s, def.e);
        assert.strictEqual(num(b, top.find((g) => g.f === 1)), number(`eGfxIdWidgetType_${widget}`));
        assert.strictEqual(num(b, top.find((g) => g.f === 2)), number(`eGfxIdWidgetType_${page}`));
        const l = leaves(b, def.s, def.e, { floats: [], ints: [] });
        assert.ok(l.ints.indexOf(sid) >= 0, 'the surface id');
        box.forEach((x) => assert.ok(l.floats.indexOf(x) >= 0, `box value ${x}`));
        assert.deepStrictEqual(t.LAYOUTS[layout].box, { x: box[0], y, w: box[1], h: box[2] });
        assert.strictEqual(y + box[2], 720, 'the box ends at the screen\'s bottom edge');
        assert.strictEqual(0x500 + t.LAYOUTS[layout].surface, sid);
    });
}
ok('the client names the same widget for each layout', () =>
    Object.keys(t.LAYOUTS).forEach((l) => assert.strictEqual(CLIENT_LAYOUTS[l].widget, t.LAYOUTS[l].widget)));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hmi-template-'));
const rm = (d) => {
    for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        if (fs.statSync(p).isDirectory()) rm(p); else fs.unlinkSync(p);
    }
    fs.rmdirSync(d);
};
const fresh = (name) => { const d = path.join(tmp, name); fs.mkdirSync(d); return d; };
const LINES = ['page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw',
    'wide 0x501 0 88 1920 632 LT_State_A4A_StockExchange.pbw',
    'wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw',
    'wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw'];
const files = (d) => fs.readdirSync(d).sort();
try {
    const stock = fresh('stock');
    fs.mkdirSync(path.join(stock, 'generated'));
    fs.writeFileSync(path.join(stock, 'a.pbw'), Buffer.alloc(0));   // empty: no definition
    // a stock file defining another widget type
    const other = Buffer.concat([Buffer.from([0x0a, 4, 0x0a, 2, 0x08, 5])]);
    fs.writeFileSync(path.join(stock, 'generated', 'b.pbw'), other);

    let out = fresh('out1');
    let r = t.write(ids(), out, 0x500, [stock]);
    ok('write: every layout, and its line in layouts', () => {
        assert.deepStrictEqual(files(out), ['LT_State_A4A_NewsDetailsPlayer.pbw', 'LT_State_A4A_StockExchange.pbw',
            'LT_State_A4A_WeatherOverviewPlayer.pbw', 'LT_State_A4A_WelcomeApp.pbw', 'layouts']);
        assert.strictEqual(sha(fs.readFileSync(path.join(out, 'LT_State_A4A_WelcomeApp.pbw'))), PAGE);
        assert.strictEqual(sha(fs.readFileSync(path.join(out, 'LT_State_A4A_StockExchange.pbw'))), WIDE);
        assert.strictEqual(sha(fs.readFileSync(path.join(out, 'LT_State_A4A_NewsDetailsPlayer.pbw'))), WIDE_NOBACK);
        assert.strictEqual(sha(fs.readFileSync(path.join(out, 'LT_State_A4A_WeatherOverviewPlayer.pbw'))), WIDE_NOBACK_TALL);
        assert.deepStrictEqual(r.lines, LINES);
        assert.deepStrictEqual(r.notes, []);
        assert.strictEqual(fs.readFileSync(path.join(out, 'layouts'), 'utf8'), LINES.join('\n') + '\n');
    });

    out = fresh('out2');
    r = t.write(ids('eGfxIdWidgetType_eWidgetType_OverlayBasic'), out, 0x500, [stock]);
    ok('write: a HmiMain3D without a name only the full-screen layouts need: the other two', () => {
        assert.deepStrictEqual(r.lines, [LINES[0], LINES[1]]);
        assert.ok(!fs.existsSync(path.join(out, 'LT_State_A4A_NewsDetailsPlayer.pbw')));
        assert.ok(!fs.existsSync(path.join(out, 'LT_State_A4A_WeatherOverviewPlayer.pbw')));
        assert.ok(/^no wide-noback layout: no eGfxIdWidgetType_eWidgetType_OverlayBasic in HmiMain3D$/.test(r.notes[0]));
        assert.ok(/^no wide-noback-tall layout: no eGfxIdWidgetType_eWidgetType_OverlayBasic in HmiMain3D$/.test(r.notes[1]));
    });
    out = fresh('out2b');
    r = t.write(ids('eGfxIdWidgetType_LT_State_A4A_WeatherOverviewPlayer'), out, 0x500, [stock]);
    ok('write: a HmiMain3D without wide-noback-tall\'s name: the other three, as 0.7.0 wrote them', () => {
        assert.deepStrictEqual(r.lines, LINES.slice(0, 3));
        assert.deepStrictEqual(r.notes, ['no wide-noback-tall layout: no eGfxIdWidgetType_LT_State_A4A_WeatherOverviewPlayer in HmiMain3D']);
        assert.strictEqual(sha(fs.readFileSync(path.join(out, 'LT_State_A4A_NewsDetailsPlayer.pbw'))), WIDE_NOBACK);
    });

    ok('write: a HmiMain3D without a name the page layout needs fails, exit status 1\'s error', () =>
        assert.throws(() => t.write(ids('eGfxIdParameter_titlebarH_ID7'), fresh('out3'), 0x500, [stock]),
            (e) => e.hmi === true));

    // a stock file (in a generated/ folder) that defines the wide layout's name
    const taken = fresh('taken');
    fs.mkdirSync(path.join(taken, 'generated'));
    fs.writeFileSync(path.join(taken, 'generated', 'Spec.pbw'),
        Buffer.concat([other, t.template(ids(), 0x900, 'wide')]));
    out = fresh('out4');
    r = t.write(ids(), out, 0x500, [stock, taken]);
    ok('write: a name a stock widget file defines: that layout left out, the others written', () => {
        assert.deepStrictEqual(r.lines, [LINES[0], LINES[2], LINES[3]]);
        assert.ok(!fs.existsSync(path.join(out, 'LT_State_A4A_StockExchange.pbw')));
        assert.strictEqual(r.notes.length, 1);
        assert.ok(r.notes[0].indexOf('Spec.pbw defines LT_State_A4A_StockExchange') > 0, r.notes[0]);
    });

    const takenTall = fresh('taken-tall');
    fs.writeFileSync(path.join(takenTall, 'Weather.pbw'), t.template(ids(), 0x900, 'wide-noback-tall'));
    out = fresh('out4b');
    r = t.write(ids(), out, 0x500, [stock, takenTall]);
    ok('write: a stock widget file defining wide-noback-tall\'s name: it alone left out', () => {
        assert.deepStrictEqual(r.lines, LINES.slice(0, 3));
        assert.ok(!fs.existsSync(path.join(out, 'LT_State_A4A_WeatherOverviewPlayer.pbw')));
        assert.strictEqual(r.notes.length, 1);
        assert.ok(r.notes[0].indexOf('Weather.pbw defines LT_State_A4A_WeatherOverviewPlayer') > 0, r.notes[0]);
    });

    // our own mount over a widget folder: our templates there are not stock ones
    const own = fresh('own');
    fs.writeFileSync(path.join(own, 'LT_State_A4A_StockExchange.pbw'), t.template(ids(), 0x501, 'wide'));
    fs.writeFileSync(path.join(own, 'LT_State_A4A_NewsDetailsPlayer.pbw'), t.template(ids(), 0x501, 'wide-noback'));
    fs.writeFileSync(path.join(own, 'LT_State_A4A_WeatherOverviewPlayer.pbw'), t.template(ids(), 0x502, 'wide-noback-tall'));
    out = fresh('out5');
    r = t.write(ids(), out, 0x500, [stock, own], own);
    ok('write: our own templates in our own mount are skipped', () => assert.deepStrictEqual(r.lines, LINES));
    out = fresh('out6');
    r = t.write(ids(), out, 0x500, [stock, own]);
    ok('write: the same files in a stock folder count', () => assert.deepStrictEqual(r.lines, [LINES[0]]));

    const bad = fresh('bad');
    fs.writeFileSync(path.join(bad, 'cut.pbw'), t.template(ids(), 0x500, 'page').slice(0, 40));
    out = fresh('out7');
    r = t.write(ids(), out, 0x500, [bad]);
    ok('write: a widget file that cannot be read: no wide layout (its name could be there), the page layout\'s', () => {
        assert.deepStrictEqual(r.lines, [LINES[0]]);
        assert.deepStrictEqual(files(out), ['LT_State_A4A_WelcomeApp.pbw', 'layouts']);
        assert.ok(r.notes.every((n) => n.indexOf('cut.pbw') > 0));
    });
    const odd = fresh('odd');
    fs.mkdirSync(path.join(odd, 'folder.pbw'));
    fs.symlinkSync(path.join(odd, 'gone'), path.join(odd, 'dangling.pbw'));
    out = fresh('out9');
    r = t.write(ids(), out, 0x500, [odd]);
    fs.unlinkSync(path.join(odd, 'dangling.pbw'));   // rm() stats what it removes
    ok('write: a folder or a dangling link named *.pbw: no wide layout, the page layout\'s', () => {
        assert.deepStrictEqual(r.lines, [LINES[0]]);
        assert.deepStrictEqual(files(out), ['LT_State_A4A_WelcomeApp.pbw', 'layouts']);
    });
    out = fresh('out8');
    r = t.write(ids(), out, 0x500, [path.join(tmp, 'missing')]);
    ok('write: a widget folder that is not there has nothing defined', () => assert.deepStrictEqual(r.lines, LINES));
} finally {
    rm(tmp);
}
console.log(`test_template: ${pass} checks pass`);
