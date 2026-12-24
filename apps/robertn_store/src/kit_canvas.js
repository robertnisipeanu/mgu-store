'use strict';
/**
 * Colour helpers for kit recordings (RGBA tuples and CSS hex strings).
 */
const cache = Object.create(null);

function rgba(c) {
    if (Array.isArray(c)) return c.length === 4 ? c : [c[0], c[1], c[2], 255];
    if (cache[c]) return cache[c];
    let s = String(c).replace('#', '');
    if (s.length === 3) s = s.split('').map((x) => x + x).join('');
    const v = [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16),
        s.length >= 8 ? parseInt(s.slice(6, 8), 16) : 255];
    cache[c] = v;
    return v;
}

function mix(a, b, t) {
    a = rgba(a); b = rgba(b);
    return [
        Math.round(a[0] + (b[0] - a[0]) * t),
        Math.round(a[1] + (b[1] - a[1]) * t),
        Math.round(a[2] + (b[2] - a[2]) * t),
        Math.round(a[3] + (b[3] - a[3]) * t)
    ];
}

function withAlpha(c, a) { const v = rgba(c); return [v[0], v[1], v[2], Math.round(a * 255)]; }

module.exports = { rgba, mix, withAlpha };
