'use strict';
/**
 * The kit's fonts API (get, measure, glyph) over the Store's own glyph atlases:
 * Inter (SIL OFL 1.1, src/LICENSE-Inter.txt), baked by tools/bake_fonts.py
 * into the package's fonts/inter.json and fonts/inter.bin and inflated
 * per size on demand. The kit's family names map onto them: label and light
 * the regular face, bold, num and gear the semibold one.
 *
 * While the display language has a font of its own (src/i18n.js font()),
 * text with a character Inter does not have is drawn with it:
 *  - "latin", "greek", "cyrillic", "vietnamese": Inter with those letters,
 *    in the regular and semibold faces as above (tools/bake_inter.py);
 *  - "chinese", "chinese-tc", "japanese", "korean": Noto Sans SC, TC, JP
 *    and KR (SIL OFL 1.1, src/LICENSE-NotoSans*.txt), every family alike
 *    (tools/bake_cjk.py).
 * They are mgu-store-fonts' fonts/<name>.json (glyph metadata) and
 * fonts/<name>.bin (zlib-compressed alpha slices), outside the app's bundle. Each is
 * loaded when first used, and let go when another language is in use.
 *
 * Text that neither Inter nor the language's font draws whole (a Slovak
 * network's name while the display is in English or Russian) is drawn with
 * the first of the Inter language fonts (OTHER) that has all its letters;
 * text no one font draws whole (a name in two scripts), a part with each
 * (runs()). Those in use are kept, beside the language's, until the
 * language changes.
 *
 * An atlas whose pixels are one compressed slice also has packed(): that
 * slice for a renderer that inflates it itself
 * (mgu_render_client.js), while the atlas has not been inflated here.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const i18n = require('./i18n.js');

const FAMILY = { label: 'regular', light: 'regular', bold: 'semibold', num: 'semibold', gear: 'semibold' };
const OWN = ['latin', 'greek', 'cyrillic', 'vietnamese', 'chinese', 'chinese-tc', 'japanese', 'korean'];
const OTHER = i18n.languageFonts ? ['latin', 'cyrillic', 'greek', 'vietnamese'] : [];
// Drawn with the plain character when an atlas lacks them: ‘ ’ “ ” and the no-break space.
const PLAIN = { 0x2018: 0x27, 0x2019: 0x27, 0x201c: 0x22, 0x201d: 0x22, 0xa0: 0x20 };
let baseFaces = null;                   // Inter regular/semibold atlases, loaded lazily from fonts/inter.{json,bin}
let owned = null;                       // the language font in use: its name and atlases ({ all } or by face)
let others = Object.create(null);       // the OTHER fonts in use for text neither Inter nor the language's font draws: name -> atlases
let othersLang = null;                  // the display language's font (i18n.font()) they are in use with
const letters = Object.create(null);    // an OTHER font's name -> the characters it adds to Inter's (a Set)

/* An embedded Inter atlas; its pixels are inflated on first access and its
 * compressed base64 string is released once inflated. */
function atlas(s) {
    const raw = s.alpha;
    s.alpha = null;
    const f = { size: s.size, ascent: s.ascent, descent: s.descent, atlasW: s.atlasW, atlasH: s.atlasH,
        glyphs: s.glyphs, glyphCount: Object.keys(s.glyphs).length, key: s.key, _alpha: raw, _pixels: null };
    Object.defineProperty(f, 'alpha', {
        get() {
            if (!this._pixels) {
                this._pixels = zlib.inflateSync(Buffer.from(this._alpha, 'base64'));
                this._alpha = null;
            }
            return this._pixels;
        }
    });
    f.packed = function () { return this._pixels ? null : Buffer.from(this._alpha, 'base64'); };
    // its pixels, without keeping them
    f.pixels = function () { return this._pixels || zlib.inflateSync(Buffer.from(this._alpha, 'base64')); };
    return f;
}

function slice(bin, s) {
    const end = s.offset + (s.length || s.atlasW * s.atlasH);
    if (end > bin.length) throw new Error('incomplete font atlas');
    return bin.slice(s.offset, end);
}

function copyRows(src, srcW, srcH, dst, dstW, dstY) {
    if (srcW === dstW) {
        src.copy(dst, dstY * dstW);
        return;
    }
    for (let r = 0; r < srcH; r++) {
        src.copy(dst, (dstY + r) * dstW, r * srcW, (r + 1) * srcW);
    }
}

function readAtlasBin(bin, s) {
    const raw = slice(bin, s);
    return s.length ? zlib.inflateSync(raw) : raw;
}

/* An external language atlas backed by compressed alpha slices in bin; when base
 * is given (Inter language fonts), the bundled Inter glyphs of the same face
 * and size sit in the top rows and the language's own glyphs sit below them. */
function binAtlas(s, bin, base) {
    if (!base) {
        const f = { size: s.size, ascent: s.ascent, descent: s.descent, atlasW: s.atlasW, atlasH: s.atlasH,
            glyphs: s.glyphs, glyphCount: Object.keys(s.glyphs).length, key: s.key, _pixels: null };
        Object.defineProperty(f, 'alpha', {
            get() {
                if (!this._pixels) {
                    this._pixels = readAtlasBin(bin, s);
                }
                return this._pixels;
            }
        });
        if (s.length) {
            f.packed = function () { return this._pixels ? null : slice(bin, s); };
        }
        // its pixels, without keeping them
        f.pixels = function () { return this._pixels || readAtlasBin(bin, s); };
        return f;
    }
    const atlasW = Math.max(base.atlasW, s.atlasW);
    const atlasH = base.atlasH + s.atlasH;
    const glyphs = Object.create(null);
    Object.keys(base.glyphs).forEach((cp) => { glyphs[cp] = base.glyphs[cp]; });
    Object.keys(s.glyphs).forEach((cp) => {
        const g = s.glyphs[cp];
        glyphs[cp] = [g[0], g[1] + base.atlasH, g[2], g[3], g[4], g[5], g[6]];
    });
    const f = { size: s.size, ascent: s.ascent, descent: s.descent, atlasW, atlasH,
        glyphs, glyphCount: Object.keys(glyphs).length, key: s.key };
    // put together on each read (when it is sent to the renderer), so neither its pixels nor Inter's stay in memory
    Object.defineProperty(f, 'alpha', {
        get() {
            const out = Buffer.alloc(atlasW * atlasH);
            copyRows(base.pixels(), base.atlasW, base.atlasH, out, atlasW, 0);
            copyRows(readAtlasBin(bin, s), s.atlasW, s.atlasH, out, atlasW, base.atlasH);
            return out;
        }
    });
    return f;
}

function faceAtlases(face) {
    if (!baseFaces) {
        baseFaces = load('inter');
    }
    return baseFaces[face];
}

function family(name) {
    return faceAtlases(FAMILY[name] || 'regular');
}

/* The package's fonts folder: beside javascript/ in the installed app, in
 * the staged tree mgu-app.json names in this repository. */
let cachedFontDir = null;
function fontDir() {
    if (cachedFontDir) {
        return cachedFontDir;
    }
    const up = path.join(__dirname, '..');
    if (fs.existsSync(path.join(up, 'fonts'))) {
        cachedFontDir = path.join(up, 'fonts');
    } else {
        cachedFontDir = path.join(up, JSON.parse(fs.readFileSync(path.join(up, 'mgu-app.json'), 'utf8')).tree, 'fonts');
    }
    return cachedFontDir;
}

/* A language font's atlases (fonts/<name>.json + fonts/<name>.bin): every
 * face's, or "all" for a font with one set. Read as data, so nothing of it
 * stays once its atlases are let go. */
function load(name) {
    // Resolve current once per font so an update cannot mix glyph
    // offsets with a different version's pixels.
    const dir = name === 'inter' ? fontDir() : fs.realpathSync(i18n.languageFonts);
    // A running Store can outlive the tool version. Keep its compressed
    // slices with their metadata and inflate only the sizes being drawn.
    const bin = fs.readFileSync(path.join(dir, `${name}.bin`));
    const m = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));
    const build = (s, face) => {
        if (s.alpha) {
            return atlas(s);
        }
        const base = s.base && face ? faceAtlases(face).find((b) => b.size === s.size) : null;
        return binAtlas(s, bin, base);
    };
    if (m.sizes) {
        return { all: m.sizes.map((s) => build(s, null)) };
    }
    const faces = {};
    Object.keys(m.faces).forEach((face) => { faces[face] = m.faces[face].sizes.map((s) => build(s, face)); });
    return faces;
}

/* The atlases of the display language's own font for the family when
 * wanted, else null. One no longer the language's is let go whole. */
function ownSizes(wanted, fam) {
    const name = i18n.font();
    if (owned && owned.name !== name) {
        drop(owned.faces);
        owned = null;
    }
    if (!wanted || !i18n.languageFonts || OWN.indexOf(name) < 0) {
        return null;
    }
    owned = owned || { name, faces: load(name) };
    return owned.faces.all || owned.faces[FAMILY[fam] || 'regular'];
}

function drop(faces) {
    require('./kit_record.js').dropAtlases([].concat(...Object.keys(faces).map((k) => faces[k])));
}

/* The characters an OTHER font adds to Inter's, read from its glyph metadata once. */
function lettersOf(name) {
    if (!letters[name]) {
        const m = JSON.parse(fs.readFileSync(path.join(i18n.languageFonts, `${name}.json`), 'utf8'));
        const sizes = m.sizes || [].concat(...Object.keys(m.faces).map((k) => m.faces[k].sizes));
        letters[name] = new Set([].concat(...sizes.map((s) => Object.keys(s.glyphs).map(Number))));
    }
    return letters[name];
}

/* The atlases of the first OTHER font, not the language's, that draws every
 * character of s that Inter's atlas f lacks, for the family; else null.
 * Characters with a plain stand-in, and ones neither an OTHER font nor the
 * language's (own: its atlases, or null) has (an emoji), are left out: they
 * are drawn plain or as "?" in any of them. */
function otherSizes(f, s, fam, own) {
    const lacking = [];
    for (let i = 0; i < s.length; i++) {
        const c = s.codePointAt(i);
        if (c > 0xffff) {
            i++;
        }
        if (!f.glyphs[c] && PLAIN[c] === undefined
            && (OTHER.some((n) => lettersOf(n).has(c)) || (own && own.some((a) => a.glyphs[c])))) {
            lacking.push(c);
        }
    }
    const lang = i18n.font();
    const name = lacking.length ? OTHER.find((n) => n !== lang && lacking.every((c) => lettersOf(n).has(c))) : null;
    return name ? otherFaces(name, fam) : null;
}

/* The OTHER font name's atlases for the family, kept in use until the language changes. */
function otherFaces(name, fam) {
    others[name] = others[name] || load(name);
    return others[name][FAMILY[fam] || 'regular'];
}

/* Once the display language changes: the OTHER fonts in use are let go, one
 * that is the new language's own font kept as that. */
function settle() {
    const lang = i18n.font();
    if (lang === othersLang) {
        return;
    }
    Object.keys(others).forEach((n) => {
        if (n === lang) {
            if (owned) {
                drop(owned.faces);
            }
            owned = { name: n, faces: others[n] };
        } else {
            drop(others[n]);
        }
    });
    others = Object.create(null);
    othersLang = lang;
}

/* Of the atlases that draw all of s: the smallest size >= size, else the largest; null if none does. */
function covering(sizes, s, size) {
    let best = null;
    let largest = null;
    for (let i = 0; i < sizes.length; i++) {
        const f = sizes[i];
        if (has(f, s)) {
            if (f.size >= size && (!best || f.size < best.size)) best = f;
            if (!largest || f.size > largest.size) largest = f;
        }
    }
    return best || largest;
}

/* Smallest baked size >= requested (downscaling looks better), else largest. */
function pick(fam, size) {
    let best = null;
    let largest = fam[0];
    for (let i = 0; i < fam.length; i++) {
        const f = fam[i];
        if (f.size >= size && (!best || f.size < best.size)) {
            best = f;
        }
        if (f.size > largest.size) {
            largest = f;
        }
    }
    return best || largest;
}

function isAsciiPrintable(s) {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c < 32 || c > 126) {
            return false;
        }
    }
    return true;
}

function has(f, s) {
    const g = f.glyphs;
    for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            c = s.codePointAt(i);
            i++;
        }
        if (!g[c]) {
            return false;
        }
    }
    return true;
}

/** The atlas for text at size: Inter's; for text Inter can't draw, while
 * the language has a font of its own, that font's atlases with all of its
 * characters; else an OTHER font's with all of them any OTHER font has;
 * else the sizes of the language font's largest set, or Inter's. */
function get(name, size, text) {
    const fam = family(name);
    const s = text === undefined || text === null ? '' : String(text);
    settle();
    const wanted = s !== '' && !isAsciiPrintable(s) && !has(fam[0], s);
    if (!wanted && !owned) {
        return pick(fam, size);
    }
    const sizes = ownSizes(wanted, name);
    const whole = sizes && covering(sizes, s, size);
    if (whole) {
        return whole;
    }
    // every size of an Inter language font has the same characters (tools/bake_inter.py)
    const other = wanted && otherSizes(fam[0], s, name, sizes);
    if (other) {
        return pick(other, size);
    }
    if (sizes) {
        let most = -1;
        for (let i = 0; i < sizes.length; i++) {
            if (sizes[i].glyphCount > most) most = sizes[i].glyphCount;
        }
        let fb = null;
        let fl = null;
        for (let i = 0; i < sizes.length; i++) {
            const f = sizes[i];
            if (f.glyphCount === most) {
                if (f.size >= size && (!fb || f.size < fb.size)) fb = f;
                if (!fl || f.size > fl.size) fl = f;
            }
        }
        return fb || fl;
    }
    return pick(fam, size);
}

/** The atlases that draw text at size, as [{ f, end }]: f draws its
 * characters up to the index end. get()'s atlas for all of it; a character
 * that one lacks (a name in two scripts) with Inter's, the language font's
 * or the first OTHER font's that has it. */
function runs(name, size, text) {
    const s = text === undefined || text === null ? '' : String(text);
    const f = get(name, size, s);
    if (has(f, s)) {
        return [{ f, end: s.length }];
    }
    const inter = pick(family(name), size);
    const own = owned && (owned.faces.all || owned.faces[FAMILY[name] || 'regular']);
    const lang = i18n.font();
    const out = [];
    let cur = null;
    for (let i = 0; i < s.length; i++) {
        const c = s.codePointAt(i);
        let a = f;
        if (!f.glyphs[c] && PLAIN[c] === undefined) {
            const n = OTHER.find((o) => o !== lang && lettersOf(o).has(c));
            a = (inter.glyphs[c] && inter) || (own && covering(own, String.fromCodePoint(c), size))
                || (n && pick(otherFaces(n, name), size)) || f;
        }
        if (cur && a !== cur) {
            out.push({ f: cur, end: i });
        }
        cur = a;
        if (c > 0xffff) {
            i++;
        }
    }
    out.push({ f: cur || f, end: s.length });
    return out;
}

/** The glyph that draws the codepoint cp in atlas f: its own, its plain
 * stand-in (PLAIN), else "?". */
function glyphCp(f, cp) {
    return f.glyphs[cp] || f.glyphs[PLAIN[cp]] || f.glyphs[63];
}

/** The glyph that draws the character ch in atlas f: its own, its plain
 * stand-in (PLAIN), else "?". */
function glyph(f, ch) {
    return glyphCp(f, ch.codePointAt(0));
}

function measure(f, s) {
    let w = 0;
    for (let i = 0; i < s.length; i++) {
        let c = s.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            c = s.codePointAt(i);
            i++;
        }
        const g = glyphCp(f, c);
        if (g) {
            w += g[6];
        }
    }
    return w;
}

module.exports = { get, runs, measure, glyph, glyphCp };
