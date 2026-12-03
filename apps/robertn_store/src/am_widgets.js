'use strict';
/*
 * App-style widgets and text/picture helpers for renderer screens, drawn with the kit's
 * Recorder API. Every widget takes (cv, t, b, o): surface, kit theme, box { x, y, w, h }, options.
 */
const { withAlpha, mix } = require('./kit_canvas.js');
const png = require('./kit_png.js');
const { makeImage, dropImage } = require('./kit_record.js');

const C = (t, c, d) => (c ? t[c] || c : d);
const isNum = (x) => typeof x === 'number' && isFinite(x);
const list = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
const frac = (o) => {
    const lo = isNum(o.min) ? o.min : 0, hi = isNum(o.max) ? o.max : 100;
    return hi > lo && isNum(o.value) ? Math.max(0, Math.min(1, (o.value - lo) / (hi - lo))) : 0;
};
const mid = (cv, s, x, cy, size, c, opts) => cv.text(String(s), x, cy + size * 0.36, size, c, opts);   // text centred on cy

/** Chevron centred on (cx, cy), s across; dir right | left | up | down. */
function chevron(cv, cx, cy, s, dir, width, c) {
    const d = { right: [1, 0], left: [-1, 0], down: [0, 1], up: [0, -1] }[dir] || [1, 0];
    const h = s / 2, q = s / 4, tx = cx + d[0] * q, ty = cy + d[1] * q, bx = cx - d[0] * q, by = cy - d[1] * q;
    cv.line(bx - d[1] * h, by + d[0] * h, tx, ty, width, c);
    cv.line(bx + d[1] * h, by - d[0] * h, tx, ty, width, c);
}

/** s as it is when it fits w, else cut with … (text never runs out of its box) */
function fit(cv, s, w, size, font) {
    s = String(s);
    const opts = font ? { font } : undefined;
    if (cv.textWidth(s, size, opts) <= w) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (cv.textWidth(s.slice(0, m) + '…', size, opts) <= w) lo = m; else hi = m - 1; }
    return s.slice(0, lo).replace(/\s+$/, '') + '…';
}

/** The size s takes to fit w, down to least (a share of size, three quarters unless given). */
function shrink(cv, s, w, size, font, least) {
    const tw = cv.textWidth(String(s), size, { font });
    return tw > w ? Math.max(Math.round(size * (least || 0.75)), Math.floor(size * w / tw)) : size;
}

/** Words wrapped into w, from top y; at most max lines (the last one cut with …). Returns the lines drawn. */
function wrap(cv, s, x, y, w, size, c, max, font) {
    let line = '', n = 0;
    const put = (l) => cv.text(fit(cv, l, w, size, font), x, y + size * 0.95 + n++ * size * 1.25, size, c, { font });
    for (const word of String(s || '').split(/\s+/).filter(Boolean)) {
        const next = line ? line + ' ' + word : word;
        if (line && cv.textWidth(next, size, { font }) > w) { if (n === max - 1) { put(line + '…'); return n; } put(line); line = word; } else line = next;
    }
    if (line) put(line);
    return n;
}

/** Tab cells: count, gap between them, cell width. */
function tabCells(b, o) {
    const n = list(o.items).length || 1, gap = o.style === 'chips' ? Math.round(b.h * 0.25) : 0;
    return { n, gap, cw: (b.w - gap * (n - 1)) / n };
}

function tabs(cv, t, b, o) {
    const items = list(o.items), acc = C(t, o.color, t.accent), sz = o.size || Math.round(b.h * 0.34);
    const style = o.style || 'joined', { gap, cw } = tabCells(b, o), r = Math.min(12, b.h / 2);
    if (style === 'joined') { cv.roundRect(b.x, b.y, b.w, b.h, r, withAlpha(t.panelBottom, 0.92)); cv.strokeRoundRect(b.x, b.y, b.w, b.h, r, 1.5, t.panelEdge); }
    if (style === 'underline') cv.fillRect(b.x, b.y + b.h - 2, b.w, 2, t.panelEdge);
    items.forEach((s, i) => {
        const x = b.x + i * (cw + gap), on = i === (o.sel | 0);
        if (style === 'chips' && !on) { cv.roundRect(x, b.y, cw, b.h, r, withAlpha(t.panelTop, 0.9)); cv.strokeRoundRect(x, b.y, cw, b.h, r, 1.5, t.panelEdge); }
        if (on && style === 'underline') cv.roundRect(x + cw * 0.15, b.y + b.h - 5, cw * 0.7, 5, 2.5, acc);
        else if (on) { cv.card(x, b.y, cw, b.h, r, [[0, withAlpha(acc, 0.32)], [1, withAlpha(acc, 0.12)]]); cv.strokeRoundRect(x, b.y, cw, b.h, r, 2, acc); }
        else if (style === 'joined' && i) cv.fillRect(x, b.y + b.h * 0.22, 1.5, b.h * 0.56, t.panelEdge);
        const font = on ? 'bold' : 'label';
        const ts = shrink(cv, s, cw - 16, sz, font);
        mid(cv, fit(cv, s, cw - 16, ts, font), x + cw / 2, b.y + b.h / 2, ts, on ? t.text : t.dim, { align: 'center', font });
    });
}

/** Text box: o.label = small label inside, top; caret = typing cursor; focus = accent edge. */
function field(cv, t, b, o) {
    const acc = C(t, o.color, t.accent), r = Math.min(14, b.h / 2), sz = o.size || Math.round(b.h * (o.label ? 0.3 : 0.36)), p = Math.round(b.h * 0.25);
    cv.roundRect(b.x, b.y, b.w, b.h, r, withAlpha(t.panelBottom, 0.92));
    cv.strokeRoundRect(b.x, b.y, b.w, b.h, r, o.focus ? 2 : 1.5, o.focus ? acc : t.panelEdge);
    const al = o.align === 'center' ? 'center' : 'left', ax = al === 'center' ? b.x + b.w / 2 : b.x + p;
    let base = b.y + b.h / 2 + sz * 0.36;
    if (o.label) { const ls = Math.max(16, Math.round(sz * 0.62)); cv.text(o.label, ax, b.y + p * 0.5 + ls, ls, t.dim, { align: al }); base = b.y + b.h - p * 0.7; }
    const w = cv.text(String(o.text || ''), ax, base, sz, t.text, { align: al });
    if (o.caret) cv.fillRect((al === 'center' ? ax + w / 2 : ax + w) + 4, base - sz * 0.8, 2.5, sz * 0.95, acc);
}

/** Labelled progress bar: label, right text, small line, bar, percent. */
function progress(cv, t, b, o) {
    const acc = C(t, o.color, t.accent), sz = o.size || Math.round(b.h * 0.24), f = frac(o);
    cv.text(String(o.label || ''), b.x, b.y + sz, sz, t.text);
    if (o.right) cv.text(o.right, b.x + b.w, b.y + sz, Math.round(sz * 0.9), t.dim, { align: 'right' });
    if (o.sub) cv.text(o.sub, b.x, b.y + sz * 2.3, Math.round(sz * 0.8), t.dim);
    const bh = Math.max(6, Math.round(b.h * 0.1)), by = b.y + b.h - bh - sz * 0.2, ps = Math.round(sz * 0.9);
    const w = b.w - (o.percent ? cv.textWidth('100%', ps) + 24 : 0);
    cv.roundRect(b.x, by, w, bh, bh / 2, t.track);
    if (f > 0) cv.rampRect(b.x, by, Math.max(bh, w * f), bh, bh / 2, [mix(acc, '#000000', 0.35), acc], b.x, w);
    if (o.percent) mid(cv, Math.round(f * 100) + '%', b.x + b.w, by + bh / 2, ps, t.text, { align: 'right' });
}

// pictures (element image): decoded once per src; the 32 most recent srcs are kept, older ones dropped
const pictures = new Map();          // src -> record.js picture, or null (unreadable)
// pictures an app hands over at run time (e.g. store icons): elements name them 'key:<name>'; one not handed over yet is
// asked of the app's source (setPictureSource) as the frame is built
const keyed = new Map();
let source = null;
function setPicture(key, img) { if (img) keyed.set(key, img); else keyed.delete(key); }
function setPictureSource(fn) { source = fn; }
function picture(src) {
    if (/^key:/.test(src)) return keyed.get(src.slice(4)) || (source && source(src.slice(4))) || null;
    let img = pictures.get(src);
    if (img !== undefined) return img;
    try {
        const m = /^data:image\/png;base64,(.+)$/.exec(src);
        const p = m && png.decode(Buffer.from(m[1], 'base64'));
        img = p ? makeImage(p.w, p.h, p.data) : null;
    } catch (e) { img = null; }
    pictures.set(src, img);
    if (pictures.size > 32) { const [k, old] = pictures.entries().next().value; pictures.delete(k); if (old) dropImage(old); }
    return img;
}

const DRAW = { tabs, field, progress };

module.exports = { DRAW, chevron, wrap, fit, shrink, picture, setPicture, setPictureSource, tabCells };
