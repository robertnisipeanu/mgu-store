#!/usr/bin/env node
/*
 * Writes the HMI page templates that show mgu-render's embed surfaces, for the
 * HmiMain3D it is given.
 *
 *   node hmi_template.js [--hmi /usr/bin/HmiMain3D] [--surface-id 0x500] [--widgets DIR[:DIR...]] [--own DIR] --out DIR
 *
 * HmiMain3D builds its pages from widget definitions it reads from the *.pbw
 * files of its widget directories (protobuf; every name is an index into an
 * identifier table compiled into the binary, so the numbers belong to one
 * build). The binary names seven page templates that no file defines; this
 * defines four of them, one for each layout an app's page can have (LAYOUTS):
 * a state with the stock title bar and, below it, an embedded-surface widget
 * that samples an ivi surface from the HMI's embedded compositor (wayland-1),
 * stretched to the layout's box. The page lays the box out against the
 * screen's bottom edge: its height sets its top row (y = 720 - h).
 *
 * - page: LT_State_A4A_WelcomeApp, the HMI's regular app page (PlayerBasic), the
 *   box 104,88 1796x632 right of the back column, surface `surface id`. Every
 *   in-page app's page and the Store's.
 * - wide: the same page with the box 0,88 1920x632: the whole width under the
 *   title bar, the HMI's back arrow over the app's left edge.
 * - wide-noback: an overlay page (OverlayBasic), box 0,88 1920x632: the
 *   title bar over the app and nothing else of the HMI's, no back arrow. Not
 *   FullScreenBasic: the HMI keeps a FullScreenBasic page drawn under the screen
 *   that opens over it (the header menu's Notifications, a page of the HMI's
 *   own), so the app showed through that screen's transparent background; an
 *   OverlayBasic page is not drawn under it.
 * - wide-noback-tall: the same overlay page, box 0,76 1920x644: from the
 *   title bar's bottom edge, the HMI's tab under its Home icon over the app's
 *   top-left corner (x 0-95, y 76-85).
 *
 * wide and wide-noback sample one surface, `surface id` + 1: they have one size.
 * wide-noback-tall, of another size, samples `surface id` + 2.
 * A wide layout's template is left out, with a line on stderr, when this
 * HmiMain3D lacks a name it needs, or when a *.pbw file of the --widgets
 * directories defines its name already (files named as these templates in --own,
 * mgu-render-hmi.sh's own mount over a widget directory, are ours and skipped).
 * Writes DIR/<widget>.pbw for each layout, and DIR/layouts, a line each:
 * "<layout> <surface id> <x> <y> <w> <h> <file>" (mgu-render-hmi.sh puts the lines
 * of the templates it mounts in the marker, and mgu-render takes each box from
 * there). systemd/mgu-render-hmi.sh --build runs it on the unit's Node 8 when
 * mgu-render is installed. An error is one line on stderr, the last: exit status 1
 * when this HmiMain3D lacks what the page layout's template needs, 3 for anything
 * else (memory, disk), which may pass on another try.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const TYPE = 'eGfxIdWidgetType_';
// Each layout's template: its name, the HMI's prototype for the page, the box on the 1920x720 centre display (x and
// size are the template's; the page puts its bottom edge at the screen's, so y is 720 - h) and its surface (an offset
// from --surface-id). An app's page names `widget` as its state's widget.
const LAYOUTS = {
    page: { widget: 'LT_State_A4A_WelcomeApp', page: 'eWidgetType_PlayerBasic', box: { x: 104, y: 88, w: 1796, h: 632 }, surface: 0 },
    wide: { widget: 'LT_State_A4A_StockExchange', page: 'eWidgetType_PlayerBasic', box: { x: 0, y: 88, w: 1920, h: 632 }, surface: 1 },
    'wide-noback': { widget: 'LT_State_A4A_NewsDetailsPlayer', page: 'eWidgetType_OverlayBasic',
        box: { x: 0, y: 88, w: 1920, h: 632 }, surface: 1 },
    'wide-noback-tall': { widget: 'LT_State_A4A_WeatherOverviewPlayer', page: 'eWidgetType_OverlayBasic',
        box: { x: 0, y: 76, w: 1920, h: 644 }, surface: 2 },
};
const TEMPLATE = TYPE + LAYOUTS.page.widget;

/* Identifier name -> number from HmiMain3D's table of pointers to names. */
function identifiers(data) {
    const u64 = (off) => data.readUInt32LE(off) + data.readUInt32LE(off + 4) * 0x100000000;
    const phoff = u64(0x20);
    const phentsize = data.readUInt16LE(0x36);
    const phnum = data.readUInt16LE(0x38);
    const loads = [];
    for (let i = 0; i < phnum; i++) {
        const h = phoff + i * phentsize;
        if (data.readUInt32LE(h) === 1) {
            loads.push({ off: u64(h + 8), vaddr: u64(h + 16), size: u64(h + 32) });
        }
    }
    const toOff = (va) => {
        const l = loads.find((s) => va >= s.vaddr && va < s.vaddr + s.size);
        return l ? va - l.vaddr + l.off : -1;
    };
    const toVaddr = (off) => {
        const l = loads.find((s) => off >= s.off && off < s.off + s.size);
        return l ? off - l.off + l.vaddr : -1;
    };
    const nameAt = (ptrOff) => {
        if (ptrOff < 0 || ptrOff + 8 > data.length) {
            return null;
        }
        const off = toOff(u64(ptrOff));
        if (off < 0) {
            return null;
        }
        const end = data.indexOf(0, off);
        if (end <= off || end - off > 1024 || data.toString('latin1', off, off + 6) !== 'eGfxId') {
            return null;
        }
        return data.toString('latin1', off, end);
    };
    const table = (entry) => {
        let start = entry;
        while (nameAt(start - 8)) {
            start -= 8;
        }
        const ids = new Map();
        for (let off = start, name; (name = nameAt(off)); off += 8) {
            if (!ids.has(name)) {
                ids.set(name, (off - start) / 8 + 1);
            }
        }
        return ids;
    };
    // The names are pointed to from several tables; the identifier table is
    // the long run of consecutive pointers.
    const anchor = data.indexOf('\0eGfxIdWidgetType_eWidgetType_EmbeddedSurface\0', 0, 'latin1') + 1;
    let best = new Map();
    if (anchor > 0) {
        const va = toVaddr(anchor);
        const ptr = Buffer.alloc(8);
        ptr.writeUInt32LE(va % 0x100000000, 0);
        ptr.writeUInt32LE(Math.floor(va / 0x100000000), 4);
        for (let e = data.indexOf(ptr); e >= 0; e = data.indexOf(ptr, e + 1)) {
            const ids = table(e);
            if (ids.size > best.size) {
                best = ids;
            }
        }
    }
    if (best.size < 1000) {
        throw Object.assign(new Error('no identifier table in HmiMain3D'), { hmi: true });
    }
    return best;
}

/* protobuf encoding */
function varint(n) {
    const out = [];
    do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n) {
            b |= 0x80;
        }
        out.push(b);
    } while (n);
    return Buffer.from(out);
}

function template(ids, surfaceId, name) {
    const L = LAYOUTS[name || 'page'];
    const v = (f, n) => Buffer.concat([varint(f * 8), varint(n)]);
    const f32 = (f, x) => {
        const b = Buffer.alloc(4);
        b.writeFloatLE(x, 0);
        return Buffer.concat([varint(f * 8 + 5), b]);
    };
    const m = (f, ...parts) => {
        const body = Buffer.concat(parts);
        return Buffer.concat([varint(f * 8 + 2), varint(body.length), body]);
    };
    const id = (f, name) => {
        if (!ids.has(name)) {
            throw Object.assign(new Error(`no ${name} in HmiMain3D`), { hmi: true });
        }
        return m(f, v(1, ids.get(name)));
    };
    // a child's parameter bound to the page's `source`, or set to a value
    const bind = (param, source, mode) => m(3, id(1, param), m(2, id(1, source), m(2, v(4, mode))));
    const set = (param, value) => m(3, id(1, param), m(2, m(2, m(1, value))));
    const float = (x) => m(5, f32(3, x));
    const int = (n) => m(5, v(2, n));
    const ident = (name) => Buffer.concat([v(6, 16), id(7, name)]);
    const ref = (param) => m(3, id(1, param), m(2, v(4, 4)));
    const val = (x) => m(3, m(2, m(1, float(x))));
    const vec3 = (a, b, c) => m(2, m(5, v(1, 21), v(2, 2), v(2, 2), v(2, 2), a, b, c));
    const zero = m(2, m(1, float(0)));
    const flow = m(6, m(2, m(1, m(20, v(1, 0), v(2, 5), v(3, 2)))));
    const P = (s) => `eGfxIdParameter_${s}`;

    const titlebar = m(3, id(1, 'eGfxIdWidget_Titlebar'), id(2, 'eGfxIdWidgetType_eWidgetType_TitlebarProxy'),
        ...['eParam_CursorAvailable', 'eParam_CursorTouchScrollingActive', 'eParam_DayTime',
            'eParam_DomainSelf', 'eParam_InputModality', 'eParam_IsSelectionOpened'].map((p) => bind(P(p), P(p), 0)),
        set(P('eParam_Location'), ident('eGfxIdParameterValue_Title')),
        bind(P('eParam_TabletFocused'), P('eParam_TabletFocused'), 0),
        bind(P('eParam_UsrModality'), P('eParam_UsrModality'), 0),
        bind(P('eParam_Visible'), P('eParam_ContentVisible'), 1),
        m(5));
    const stream = m(3, id(1, 'eGfxIdWidget_layer'), id(2, 'eGfxIdWidgetType_eWidgetType_EmbeddedSurface'),
        set(P('eParam_SurfaceId'), int(surfaceId)),
        set(P('eParam_FallbackType'), ident('eGfxIdParameterValue_disabled')),
        bind(P('eParam_TextureRectangle'), P('TextureRectangle'), 0),
        bind(P('eParam_Visible'), P('eParam_ContentVisible'), 1),
        m(5));
    const params = [
        m(4, id(1, P('eParam_Raster')), m(3, m(2, m(1, float(0))))),
        m(4, id(1, P('TextureRectangle')), m(2, m(5, m(6, f32(1, 0), f32(2, 0), f32(3, 1), f32(4, 1)))))
    ];
    const margins = [2, 3, 4, 5, 6, 7].map((k) => m(k, zero));
    const titlebarBox = m(1,
        m(2, id(1, 'eGfxIdLayout_Layout_2'),
            m(3,
                m(1, m(1, m(2, m(1, v(40, 0)))), ...margins),
                m(2, m(1, id(1, 'eGfxIdWidget_Titlebar'),
                    m(3, id(1, P('titlebarRegularW_ID7')), m(2, v(4, 4))),
                    m(4, m(2, m(1, float(1)))),
                    m(5, m(2, m(1, v(41, 1)))),
                    flow)))),
        m(3, vec3(ref(P('titlebarRegularDynTextW_ID7')), ref(P('defaultD_ID7')), ref(P('titlebarH_ID7')))),
        m(5, vec3(ref(P('titlebarX_ID7')), m(3, zero), ref(P('titlebarMB_ID7')))),
        flow,
        m(7, m(2, m(1, v(41, 0)))));
    const streamBox = m(1, id(1, 'eGfxIdWidget_layer'),
        m(3, vec3(val(L.box.w), ref(P('defaultD_ID7')), val(L.box.h))),
        m(5, vec3(val(L.box.x), val(0), val(0))),
        flow,
        m(7, m(2, m(1, v(41, 0)))));
    const layout = m(9, id(1, 'eGfxIdLayout_content'),
        m(2, m(1, m(2, id(1, 'eGfxIdLayout_spec'), m(2, titlebarBox, streamBox)))));
    return m(1, id(1, TYPE + L.widget), id(2, TYPE + L.page),
        titlebar, stream, ...params, layout,
        id(14, 'eGfxIdImportDefinition_WID_State_Generic'),
        id(14, 'eGfxIdImportDefinition_StatesWithTitlebarImport'),
        m(20, id(1, 'eGfxIdLayout_default')));
}

/* protobuf fields of b[s..e): { f, wire, v (varint), s, e (length-delimited) } */
function* fields(b, s, e) {
    let i = s;
    const vi = () => {
        let r = 0, mul = 1, c;
        do {
            if (i >= e) throw new Error('truncated');
            c = b[i++];
            r += (c & 127) * mul;
            mul *= 128;
        } while (c & 128);
        return r;
    };
    while (i < e) {
        const k = vi(), f = Math.floor(k / 8), w = k % 8;
        if (w === 0) yield { f, w, v: vi() };
        else if (w === 2) {
            const l = vi();
            if (i + l > e) throw new Error('truncated');
            yield { f, w, s: i, e: i + l };
            i += l;
        } else if (w === 5 || w === 1) i += w === 5 ? 4 : 8;
        else throw new Error(`wire type ${w}`);
    }
}

/*
 * The widget types the *.pbw files of dirs (and of their generated/ folders) define: number -> file. A definition is
 * a top-level message 1 whose message 1 holds the type's number, as template() writes one. Files are read one at a
 * time. In own, a file named as one of these templates is ours and skipped. unreadable: a file that is no such list.
 */
function definedTypes(dirs, own) {
    const types = new Map(), ours = new Set(Object.keys(LAYOUTS).map((l) => `${LAYOUTS[l].widget}.pbw`));
    let unreadable = null;
    const read = (d) => {
        let names;
        try { names = fs.readdirSync(d); } catch (e) { return; }
        for (const n of names) {
            const p = path.join(d, n);
            if (n === 'generated') { read(p); continue; }
            if (!/\.pbw$/.test(n) || (own && path.resolve(d) === path.resolve(own) && ours.has(n))) continue;
            try {
                const b = fs.readFileSync(p);
                for (const top of fields(b, 0, b.length)) {
                    if (top.f !== 1 || top.w !== 2) continue;
                    for (const g of fields(b, top.s, top.e)) {
                        if (g.f !== 1 || g.w !== 2) continue;
                        for (const h of fields(b, g.s, g.e)) if (h.f === 1 && h.w === 0 && !types.has(h.v)) types.set(h.v, p);
                        break;
                    }
                }
            } catch (e) {
                unreadable = unreadable || `${p}: ${e.message}`;
            }
        }
    };
    dirs.forEach(read);
    return { types, unreadable };
}

/*
 * Writes the templates into dir: the page layout's (an error when this HmiMain3D lacks what it needs), then each wide
 * one this HmiMain3D and the stock widgets of widgets (directories) allow. Returns the lines of DIR/layouts and the
 * notes on each layout left out.
 */
function write(ids, dir, surfaceId, widgets, own) {
    const lines = [], notes = [];
    let defined = null;
    for (const layout of Object.keys(LAYOUTS)) {
        const L = LAYOUTS[layout], file = `${L.widget}.pbw`, sid = surfaceId + L.surface;
        let bytes;
        if (layout === 'page') {
            bytes = template(ids, sid, layout);
        } else {
            try {
                bytes = template(ids, sid, layout);
            } catch (e) {
                if (!e.hmi) throw e;
                notes.push(`no ${layout} layout: ${e.message}`);
                continue;
            }
            defined = defined || definedTypes(widgets || [], own);
            const at = defined.types.get(ids.get(TYPE + L.widget));
            if (defined.unreadable || at) {
                notes.push(`no ${layout} layout: ${at ? `${at} defines ${L.widget}` : `${defined.unreadable}, so ${L.widget} may be defined there`}`);
                continue;
            }
        }
        fs.writeFileSync(path.join(dir, file), bytes);
        lines.push(`${layout} 0x${sid.toString(16)} ${L.box.x} ${L.box.y} ${L.box.w} ${L.box.h} ${file}`);
    }
    fs.writeFileSync(path.join(dir, 'layouts'), lines.join('\n') + '\n');
    return { lines, notes };
}

if (require.main === module) {
    const opt = { hmi: '/usr/bin/HmiMain3D', 'surface-id': '0x500' };
    for (let i = 2; i + 1 < process.argv.length; i += 2) {
        opt[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
    }
    const surfaceId = Number(opt['surface-id']);
    if (!opt.out || !Number.isInteger(surfaceId) || surfaceId < 0) {
        console.error('usage: node hmi_template.js [--hmi FILE] [--surface-id ID] [--widgets DIR[:DIR...]] [--own DIR] --out DIR');
        process.exit(2);
    }
    try {
        const r = write(identifiers(fs.readFileSync(opt.hmi)), opt.out, surfaceId,
            opt.widgets ? opt.widgets.split(':').filter(Boolean) : [], opt.own);
        r.notes.forEach((n) => console.error(n));
        r.lines.forEach((l) => console.log(path.join(opt.out, l.split(' ').pop()) + ': ' + l));
    } catch (e) {
        console.error(e.message);
        process.exit(e.hmi ? 1 : 3);
    }
}

module.exports = { identifiers, template, write, definedTypes, LAYOUTS, TEMPLATE };
