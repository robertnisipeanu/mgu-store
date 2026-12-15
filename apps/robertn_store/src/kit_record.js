'use strict';
/**
 * record.js - drawing surface that records draw calls as compact 32-bit command words
 * for mgu-render (GPU rendering without JS pixel rasterisation).
 */
const { rgba } = require('./kit_canvas.js');
const fonts = require('./kit_fonts.js');

const OP = {
    CLEAR: 1, RECT: 2, RRECT: 4, RSTROKE: 5, CARD: 6, RAMPRECT: 7, ARC: 8, LINE: 9,
    GLYPHS: 11, LAYER: 12, CLIP: 13, NOCLIP: 14, QUAD: 15, IMAGE: 18,
};

/* ---------- colours: 0xRRGGBBAA ---------- */
const packCache = new Map();
function pack(c) {
    if (typeof c === 'number') return c >>> 0;
    if (typeof c === 'string') {
        let v = packCache.get(c);
        if (v === undefined) { const a = rgba(c); v = (((a[0] & 255) << 24) | ((a[1] & 255) << 16) | ((a[2] & 255) << 8) | (a[3] & 255)) >>> 0; packCache.set(c, v); }
        return v;
    }
    const a = rgba(c);
    return ((((Math.round(a[0]) & 255) << 24) | ((Math.round(a[1]) & 255) << 16) | ((Math.round(a[2]) & 255) << 8) | (Math.round(a[3]) & 255)) >>> 0);
}

/* ---------- registries shared by recorders and the transports ---------- */
// colour ramps: stops array -> id
const rampIds = new Map(), rampList = [];
function rampId(stops) {
    const key = stops.join(',');
    let id = rampIds.get(key);
    if (id === undefined) { id = rampList.length + 1; rampIds.set(key, id); rampList[id] = stops.map((s) => (typeof s === 'string' ? s : rgba(s))); }
    return id;
}
// glyph atlases: font object (family+size) -> id
const atlasIds = new Map(), atlasList = [];
function atlasId(f, family) {
    let id = atlasIds.get(f);
    if (id === undefined) {
        // stable across runs and apps (the daemon shares atlases by id): its key, else family + size
        id = 0;
        const k = f.key || family + '@' + f.size;
        for (let i = 0; i < k.length; i++) id = (Math.imul(id, 31) + k.charCodeAt(i)) >>> 0;
        id = (id | 1) >>> 0;
        atlasIds.set(f, id); atlasList.push({ id, f });
    }
    return id;
}
function atlasById(id) { const a = atlasList.find((x) => x.id === id); return a ? a.f : null; }
/** Forgets atlases no longer drawn with (a language font let go); one drawn with again gets its id back. */
function dropAtlases(fs) {
    fs.forEach((f) => {
        atlasIds.delete(f);
        const i = atlasList.findIndex((x) => x.f === f);
        if (i >= 0) atlasList.splice(i, 1);
    });
}

// cached layers (static parts of widgets): drawn once, used by id
let layerSeq = 0;
const layerById = new Map();

// pictures (png.js decode): kept here as straight RGBA, uploaded by the transport when a frame uses them
let imageSeq = 0;
const imageById = new Map();
function makeImage(w, h, data) {
    // the renderer drops an app that sends a bad picture: refuse it here instead
    if (!(Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 && w <= 1024 && h <= 1024 && data && data.length === w * h * 4)) throw new Error(`makeImage: ${w} x ${h} px (1..1024) with ${data && data.length} bytes`);
    const img = { imageId: ++imageSeq, w, h, data };
    imageById.set(img.imageId, img);
    return img;
}
/* A picture the renderer decodes itself (mgu_render_client.js, info.packed): the PNG file's bytes, w x h as it
   comes out fitted to max px (kit_png.js size()); only the file's path is kept once they are sent. */
function makePng(file, png, w, h, max) {
    const img = { imageId: ++imageSeq, w, h, file, png, max };
    imageById.set(img.imageId, img);
    return img;
}
function dropImage(img) { imageById.delete(img.imageId); }

const EMPTY_U32 = new Uint32Array(0);

/* The width of s at size in logical px, drawn with the atlases of fonts.runs(), sp apart. */
function width(parts, s, size, sp) {
    let w = 0, from = 0;
    parts.forEach(({ f, end }) => { w += fonts.measure(f, s.slice(from, end)) * (size / f.size); from = end; });
    return w + sp * Math.max(0, s.length - 1);
}

class Recorder {
    /**
     * w, h: logical size. opts.textScale: device pixels per logical pixel (text then uses the
     * glyph size it will really be shown at, so scaled-up text stays sharp).
     */
    constructor(w, h, opts) {
        this.w = w | 0; this.h = h | 0;
        this.textScale = (opts && opts.textScale) || 1;
        this.buf = null;
        this.f = null;
        this.u = null;
        this.n = 0;
        this.layersUsed = null;      // Set of layer ids this recording draws
        this.atlases = new Set();    // glyph atlases and colour ramps it uses (uploaded once by the transport)
        this.ramps = new Set();
        this.images = null;          // Set of picture ids it draws, and the word index of each OP.IMAGE
        this.imageAt = null;
        this.recording = true;
    }
    reset() {
        this.n = 0; if (this.layersUsed) this.layersUsed.clear(); this.atlases.clear(); this.ramps.clear();
        this.images = this.imageAt = null;
        return this;
    }
    _grow(k) {
        if (this.u && this.n + k <= this.u.length) return;
        let len = this.u ? this.u.length * 2 : 16384;
        while (len < this.n + k) len *= 2;
        const nb = new ArrayBuffer(len * 4);
        if (this.n) new Uint32Array(nb).set(this.u.subarray(0, this.n));
        this.buf = nb; this.f = new Float32Array(nb); this.u = new Uint32Array(nb);
    }
    /** the recorded words (a view, valid until the next draw call) */
    words() { return this.u ? this.u.subarray(0, this.n) : EMPTY_U32; }

    clear(c) { this._grow(2); this.u[this.n++] = OP.CLEAR; this.u[this.n++] = pack(c || [0, 0, 0, 0]); return this; }

    fillRect(x, y, w, h, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(6); const f = this.f, i = this.n;
        this.u[i] = OP.RECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; this.u[i + 5] = pack(c);
        this.n += 6; return this;
    }
    card(x, y, w, h, r, stops) {
        const k = stops.length;
        this._grow(7 + k * 2); const f = this.f; let i = this.n;
        this.u[i++] = OP.CARD; f[i++] = x; f[i++] = y; f[i++] = w; f[i++] = h; f[i++] = r;
        this.u[i++] = k;
        for (const s of stops) { f[i++] = s[0]; this.u[i++] = pack(s[1]); }
        this.n = i; return this;
    }
    roundRect(x, y, w, h, r, c) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.RRECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r; this.u[i + 6] = pack(c);
        this.n += 7; return this;
    }
    strokeRoundRect(x, y, w, h, r, width, c) {
        this._grow(8); const f = this.f, i = this.n;
        this.u[i] = OP.RSTROKE; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r; f[i + 6] = width; this.u[i + 7] = pack(c);
        this.n += 8; return this;
    }
    rampRect(x, y, w, h, r, stops, spanX, spanW) {
        if (!(w > 0 && h > 0)) return this;
        this._grow(9); const f = this.f, i = this.n;
        this.u[i] = OP.RAMPRECT; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r;
        const rid = rampId(stops); this.ramps.add(rid);
        this.u[i + 6] = rid; f[i + 7] = spanX == null ? x : spanX; f[i + 8] = spanW == null ? w : spanW;
        this.n += 9; return this;
    }
    circle(cx, cy, r, c) { return this.arc(cx, cy, 0, r, 0, 360, c); }
    arc(cx, cy, r0, r1, a0, a1, c, opts) {
        this._grow(12); const f = this.f, i = this.n;
        const ramp = opts && opts.ramp;
        let flags = opts && opts.round ? 1 : 0, rf = 0, rt = 0, rid = 0;
        if (ramp) {
            flags |= 2; rid = rampId(ramp); this.ramps.add(rid);
            rf = opts.rampFrom == null ? Math.min(a0, a1) : opts.rampFrom;
            rt = opts.rampTo == null ? Math.max(a0, a1) : opts.rampTo;
        }
        this.u[i] = OP.ARC; f[i + 1] = cx; f[i + 2] = cy; f[i + 3] = r0; f[i + 4] = r1; f[i + 5] = a0; f[i + 6] = a1;
        this.u[i + 7] = pack(c || [0, 0, 0, 0]); this.u[i + 8] = flags; this.u[i + 9] = rid; f[i + 10] = rf; f[i + 11] = rt;
        this.n += 12; return this;
    }
    line(xa, ya, xb, yb, width, c) {
        this._grow(7); const f = this.f, i = this.n;
        this.u[i] = OP.LINE; f[i + 1] = xa; f[i + 2] = ya; f[i + 3] = xb; f[i + 4] = yb; f[i + 5] = width; this.u[i + 6] = pack(c);
        this.n += 7; return this;
    }
    polyline(pts, width, c) {
        const col = pack(c);
        for (let i = 1; i < pts.length; i++) this.line(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], width, col);
        return this;
    }
    /** Filled convex quad (anti-aliased), points in order: [[x,y] x4] */
    quad(pts, c) {
        this._grow(10); const f = this.f; let i = this.n;
        this.u[i++] = OP.QUAD;
        for (let k = 0; k < 4; k++) { f[i++] = pts[k][0]; f[i++] = pts[k][1]; }
        this.u[i++] = pack(c);
        this.n = i; return this;
    }
    /** Append another recording (its fonts, ramps and layers come along). */
    append(r) {
        const w = r.words(), at = this.n;
        if (w.length) { this._grow(w.length); this.u.set(w, this.n); this.n += w.length; }
        r.atlases.forEach((a) => this.atlases.add(a)); r.ramps.forEach((a) => this.ramps.add(a));
        if (r.layersUsed) r.layersUsed.forEach((id) => (this.layersUsed || (this.layersUsed = new Set())).add(id));
        if (r.images) {
            r.images.forEach((id) => (this.images || (this.images = new Set())).add(id));
            r.imageAt.forEach((i) => (this.imageAt || (this.imageAt = [])).push(at + i));
        }
        return this;
    }
    clip(x, y, w, h) { this._grow(5); const f = this.f, i = this.n; this.u[i] = OP.CLIP; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; this.n += 5; return this; }
    noclip() { this._grow(1); this.u[this.n++] = OP.NOCLIP; return this; }

    /** Text; y is the baseline. Returns the width in logical px. */
    text(str, x, y, size, c, opts) {
        const family = (opts && opts.font) || 'label';
        const s = String(str);
        const parts = fonts.runs(family, size * this.textScale, s);
        const sp = (opts && opts.spacing) || 0, align = opts && opts.align;
        let pen = x, w = 0;
        if (align === 'center' || align === 'right') {
            w = width(parts, s, size, sp);
            pen = align === 'center' ? x - w / 2 : x - w;
        }
        let adv = 0, k = 0;
        // one GLYPHS command for each atlas the text is drawn with
        parts.forEach(({ f, end }) => {
            const sc = size / f.size;
            let cnt = 0;
            const head = this.n;
            this._grow(4 + (end - k) * 8);
            const fl = this.f, u = this.u;
            let i = head + 4;
            for (; k < end; k++) {
                let cp = s.charCodeAt(k);
                if (cp >= 0xd800 && cp <= 0xdbff && k + 1 < s.length) {
                    cp = s.codePointAt(k);
                    k++;
                }
                const g = fonts.glyphCp(f, cp);
                if (!g) continue;
                const gx = g[0], gy = g[1], gw = g[2], gh = g[3];
                if (gw && gh) {
                    fl[i++] = pen + g[4] * sc; fl[i++] = y + g[5] * sc; fl[i++] = gw * sc; fl[i++] = gh * sc;
                    fl[i++] = gx; fl[i++] = gy; fl[i++] = gx + gw; fl[i++] = gy + gh;
                    cnt++;
                }
                pen += g[6] * sc + sp;
                adv += g[6] * sc;
            }
            if (cnt) {
                const aid = atlasId(f, family); this.atlases.add(aid);
                u[head] = OP.GLYPHS; u[head + 1] = aid; u[head + 2] = pack(c); u[head + 3] = cnt;
                this.n = i;
            }
        });
        return align === 'center' || align === 'right' ? w : adv + sp * Math.max(0, s.length - 1);
    }
    textWidth(str, size, opts) {
        const s = String(str);
        return width(fonts.runs((opts && opts.font) || 'label', size * this.textScale, s), s, size, (opts && opts.spacing) || 0);
    }

    /** Picture (makeImage) stretched over x, y, w, h; corner radius r (0 = square). Renderer protocol 3. */
    image(img, x, y, w, h, r) {
        if (!img || img.imageId === undefined || !(w > 0 && h > 0)) return this;
        this._grow(7); const f = this.f, i = this.n;
        // same layout as OP.RRECT (x y w h r colour): for an older renderer the transport swaps in a plain tile
        this.u[i] = OP.IMAGE; f[i + 1] = x; f[i + 2] = y; f[i + 3] = w; f[i + 4] = h; f[i + 5] = r || 0; this.u[i + 6] = img.imageId;
        this.n += 7;
        (this.images || (this.images = new Set())).add(img.imageId);
        (this.imageAt || (this.imageAt = [])).push(i);
        return this;
    }

    /** Draw a cached layer (see makeLayer()) at x, y. */
    blit(L, x, y) {
        if (!L || L.layerId === undefined) throw new Error('Recorder.blit: not a layer');
        this._grow(4); const i = this.n;
        this.u[i] = OP.LAYER; this.u[i + 1] = L.layerId; this.f[i + 2] = Math.round(x); this.f[i + 3] = Math.round(y);
        this.n += 4;
        (this.layersUsed || (this.layersUsed = new Set())).add(L.layerId);
        return this;
    }
}

/**
 * A cached layer: draw(recorder) once into a w x h recording. Returned object is passed to
 * Recorder.blit() and uploaded to the renderer (drawn into a texture there).
 */
function makeLayer(w, h, draw, textScale) {
    const r = new Recorder(Math.ceil(w), Math.ceil(h), { textScale });
    draw(r);
    const L = { layerId: ++layerSeq, w: r.w, h: r.h, words: r.words().slice(), sublayers: r.layersUsed, atlases: r.atlases, ramps: r.ramps,
        images: r.images, imageAt: r.imageAt };
    layerById.set(L.layerId, L);
    return L;
}
function dropLayer(L) { layerById.delete(L.layerId); }

module.exports = { Recorder, OP, pack, rampId, rampList, atlasId, atlasList, atlasById, dropAtlases, makeLayer, dropLayer, layerById,
    makeImage, makePng, dropImage, imageById };
