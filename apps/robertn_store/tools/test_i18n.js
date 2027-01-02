'use strict';
/**
 * Offline check of the Store's languages (src/i18n.js, locales/*.json and
 * src/locales.js written from them): every translation has the same
 * {n} placeholders as its English; every word the Store shows (the
 * src/*.js tr() calls, the layouts' own words, the widget screens' string
 * ids, the phases, source states, connection groups and counted words) has
 * a translation, and every translation is one of them; src/locales.js and
 * the RHMI text files are as the tools write them; the HMI's display
 * language picks the locale (every HMI language English or one locale's,
 * with the oap-sdk's text file names), English for any other; a word a
 * language lacks is its English; the drawn screens show English for a
 * language they cannot lay out; a component's catalog texts in the
 * language, else its base language's, else English; each language's
 * characters, its words' and catalog texts', can be drawn; the language
 * follows a change. Node 8+.
 *
 *   node tools/test_i18n.js
 */
const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const HERE = path.join(__dirname, '..');
const SRC = path.join(HERE, 'src');
const FONT_TOOL = path.resolve(HERE, '../../native/mgu-store-fonts');
const TREE = path.join(HERE, require('../mgu-app.json').tree);
const i18n = require(path.join(SRC, 'i18n.js'));
const { texts, sid } = require('./gen_rhmi.js');
const locales = require('./gen_locales.js');

let checks = 0;
const ok = (cond, msg) => { checks += 1; assert(cond, msg); };
const eq = (got, want, msg) => { checks += 1; assert.deepStrictEqual(got, want, msg); };

/* ---- the words the Store shows ---- */
const sources = fs.readdirSync(SRC).filter((n) => /\.js$/.test(n) && n !== 'locales.js')
    .map((n) => fs.readFileSync(path.join(SRC, n), 'utf8'));
const used = new Set();
const literal = /\btr\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*[,)]/g;
sources.forEach((s) => {
    let m;
    while ((m = literal.exec(s))) {
        if (m[1] !== '`' || m[2].indexOf('${') < 0) {
            used.add(m[2].replace(/\\'/g, '\''));
        }
    }
});
// the values of the maps and lists tr() is given an element of
const ui = fs.readFileSync(path.join(SRC, 'store_ui.js'), 'utf8');
const view = fs.readFileSync(path.join(SRC, 'store_view.js'), 'utf8');
const mapValues = (src, name) => {
    const m = new RegExp(`const ${name} = ([^;]+);`).exec(src);
    ok(m, `${name} found`);
    return m[1].match(/'[^']*'/g).map((q) => q.slice(1, -1));
};
Object.values(require(path.join(SRC, 'store_view.js')).PHASE).concat(['Installing']).forEach((w) => used.add(w));
mapValues(view, 'SOURCE_STATE').filter((w) => !/^[a-z-]+$/.test(w)).forEach((w) => used.add(w));
(/const GROUPS = (\[.*\]);/.exec(ui)[1].match(/\['[a-z]*', '[^']+', \[/g) || []).forEach((g) => used.add(/, '([^']+)', \[$/.exec(g)[1]));
(ui.match(/plural\([^,]+, '([a-z]+)'\)/g) || []).forEach((p) => {
    const word = /'([a-z]+)'/.exec(p)[1];
    used.add(`{0} ${word}`);
    used.add(`{0} ${word}s`);
});
// the layouts' own words
const WORDS = ['text', 'title', 'label', 'empty', 'items'];
const layoutWords = (screens) => screens.forEach((s) => s.components.forEach((c) => WORDS.forEach((k) => {
    const v = c.opts && c.opts[k];
    if (typeof v === 'string' && v && !/\n/.test(v)) {
        used.add(v);
    }
})));
layoutWords(require(path.join(SRC, 'am_screens.js')).screens);
layoutWords(require(path.join(SRC, 'store_compact.js')).compact(1796, 632).screens);
// the widget screens' string ids
const generated = texts();
const en = generated['en_GB.json'];
Object.keys(en).filter((id) => en[id]).forEach((id) => used.add(en[id]));
// names, not words
['USB', 'Wi-Fi'].forEach((w) => used.delete(w));

/* ---- each locale ---- */
// the oap-sdk's text file of each HMI display language (CommonTypesConverters LANGUAGE_SOMEIP_TO_TS_MAP)
const SDK_TEXTS = {
    ARABISCH: 'ar_AE', CHINESISCH_SIMPLE: 'zh_CN', CHINESISCH_TRADITIONELL: 'zh_TW', DAENISCH: 'da_DK', DEUTSCH: 'de_DE',
    ENGLISCH__UK: 'en_GB', ENGLISCH__US: 'en_US', FINNISCH: 'fi_FI', FLAEMISCH: 'nl_BE', FRANZOESISCH: 'fr_FR',
    FRANZOESISCH__CA: 'fr_CA', GRIECHISCH: 'el_GR', HEBRAEISCH_IVRIT: 'he_IL', INDONESISCH: 'id_ID', ITALIENISCH: 'it_IT',
    JAPANISCH: 'ja_JP', KANTONESISCH_SIMPLE: 'zh_yue_Hans_CN', KANTONESISCH_TRADITIONELL: 'zh_yue_Hant_CN', KOREANISCH: 'ko_KR',
    NIEDERLAENDISCH: 'nl_NL', NORWEGISCH: 'no_NO', POLNISCH: 'pl_PL', PORTUGIESISCH: 'pt_PT', PORTUGIESISCH__BR: 'pt_BR',
    RUMAENISCH: 'ro_RO', RUSSISCH: 'ru_RU', SCHWEDISCH: 'sv_SE', SLOWAKISCH: 'sk_SK', SLOWENISCH: 'sl_SI', SPANISCH: 'es_ES',
    SPANISCH__US: 'es_MX', THAI: 'th_TH', TSCHECHISCH: 'cs_CZ', TUERKISCH: 'tr_TR', UKRAINISCH: 'uk_UA', UNGARISCH: 'hu_HU',
    VIETNAMESISCH: 'vi_VN'
};
const placeholders = (s) => (s.match(/\{\d+\}/g) || []).sort();
const all = locales.read();
ok(all.length > 0, 'a locale');
{
    const read = fs.readFileSync;
    const de = path.join(HERE, 'locales', 'de.json');
    try {
        fs.readFileSync = (file, enc) => file === de
            ? JSON.stringify(Object.assign(JSON.parse(read(file, enc)), { code: '../other' })) : read(file, enc);
        eq(locales.read(), all, 'the filename determines the package locale even with a conflicting code');
    } finally {
        fs.readFileSync = read;
    }
}
{
    const fit = (...codes) => spawnSync(process.execPath, [path.join(__dirname, 'test_fit.js'), ...codes], { encoding: 'utf8' });
    const single = fit('de');
    eq(single.status, 0, single.stderr);
    ok(single.stdout.includes('fit: 1 locale(s)'), 'fit counts only the requested locale');
    const mixed = fit('de', 'ar', 'bogus');
    ok(mixed.status !== 0 && mixed.stderr.includes('ar, bogus'), 'fit rejects every non-drawable or unknown code');
}
eq(fs.readFileSync(locales.OUT, 'utf8'), locales.source(), 'src/locales.js as tools/gen_locales.js writes it');
eq(i18n.codes(), all.map((l) => l.code), 'every locale in the Store');
const LOCALES = require(path.join(SRC, 'locales.js'));
ok(LOCALES.every((l) => l.words === undefined && l.rhmiTexts === undefined), 'src/locales.js holds index metadata only');
eq(fs.readdirSync(locales.PKG_DIR).filter((n) => /\.json$/.test(n)).sort(),
    all.map((l) => `${l.code}.json`).sort(), 'package/locales/ has one file per locale');
all.forEach((l) => {
    eq(fs.readFileSync(path.join(locales.PKG_DIR, `${l.code}.json`), 'utf8'), JSON.stringify(l.words),
        `package/locales/${l.code}.json matches locales/${l.code}.json words`);
});
all.forEach((l) => {
    const n = `${l.code}.json`;
    ok(Array.isArray(l.hmiLanguages) && l.hmiLanguages.length && l.hmiLanguages.every((h) => /^[A-Z_]+$/.test(h)), `${n}: hmiLanguages`);
    eq(l.rhmiTexts, l.hmiLanguages.map((h) => SDK_TEXTS[h]), `${n}: rhmiTexts, the oap-sdk's file of each of its HMI languages`);
    ok(l.drawn === undefined || l.drawn === false, `${n}: drawn`);
    Object.keys(l.words).forEach((k) => {
        ok(typeof l.words[k] === 'string' && l.words[k].trim() !== '', `${n}: "${k}" is translated`);
        eq(placeholders(l.words[k]), placeholders(k), `${n}: "${k}" has the placeholders of its English`);
        ok(!/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/.test(l.words[k]), `${n}: "${k}" has no hidden characters`);
        eq(l.words[k], l.words[k].normalize('NFC'), `${n}: "${k}" is NFC`);
        if (/^\s|\s$/.test(k)) {
            eq([/^\s/.test(l.words[k]), /\s$/.test(l.words[k])], [/^\s/.test(k), /\s$/.test(k)], `${n}: "${k}" keeps its outer spaces`);
        }
    });
    const orphans = Object.keys(l.words).filter((k) => !used.has(k));
    eq(orphans, [], `${n}: translations of words the Store does not show`);
    const missing = Array.from(used).filter((k) => !Object.prototype.hasOwnProperty.call(l.words, k));
    eq(missing, [], `${n}: words without a translation`);
    // its RHMI text files: the widget screens' words in them
    l.rhmiTexts.forEach((name) => {
        const file = path.join(TREE, 'rhmiData', 'variantGroups', 'Common', 'texts', `${name}.json`);
        const actual = JSON.parse(fs.readFileSync(file, 'utf8'));
        eq(actual, generated[`${name}.json`], `${file}: as tools/gen_rhmi.js writes it`);
        eq(Object.keys(actual), Object.keys(en), `${name}.json: the ids of en_GB.json`);
    });
});
['en_GB', 'en_US'].forEach((name) => eq(JSON.parse(fs.readFileSync(path.join(TREE, 'rhmiData', 'variantGroups', 'Common', 'texts', `${name}.json`), 'utf8')), en,
    `${name}.json: as tools/gen_rhmi.js writes it`));
// every HMI display language: English or one locale's
const covered = ['ENGLISCH__UK', 'ENGLISCH__US'].concat(...all.map((l) => l.hmiLanguages));
eq(covered.slice().sort(), Object.keys(SDK_TEXTS).sort(), 'every HMI display language, once');
eq(fs.readdirSync(path.join(TREE, 'rhmiData', 'variantGroups', 'Common', 'texts')).sort(),
    Object.keys(SDK_TEXTS).map((h) => `${SDK_TEXTS[h]}.json`).sort(), 'a text file for each HMI display language, no other');
eq(sid('Restart head unit?'), 'SID_STORE_RESTART_HEAD_UNIT_Q', 'string id of words');

/* ---- the display language ---- */
eq(i18n.language(), 'en', 'English at first');
eq(i18n.t('Update {0}', '1.0.1'), 'Update 1.0.1', 'English with its arguments');
ok(i18n.setHmiLanguage('CHINESISCH_SIMPLE'), 'Simplified Chinese: a change');
eq(i18n.language(), 'zh-CN', 'CHINESISCH_SIMPLE: zh-CN');
eq(i18n.font(), 'chinese', 'zh-CN draws with its own font');
eq(i18n.t('Update {0}', 'Store/{1}'), '更新 Store/{1}', 'arguments are data');
eq(i18n.t('Not a word the Store has'), 'Not a word the Store has', 'a word without a translation: its English');
ok(!i18n.setHmiLanguage('CHINESISCH_SIMPLE'), 'the same language: no change');
['ENGLISCH__UK', 'ENGLISCH__US', 'SIGNAL_UNGUELTIG', 'KEINE_SPRACHE', 'KLINGONISCH', 11, null, undefined, {}].forEach((v, i) => {
    i18n.setHmiLanguage('CHINESISCH_SIMPLE');
    ok(i18n.setHmiLanguage(v), `${JSON.stringify(v)}: a change`);
    eq([i18n.language(), i18n.font()], ['en', null], `${JSON.stringify(v)}: English`);
    eq(i18n.t('Store'), 'Store', `${JSON.stringify(v)}: English words (${i})`);
});

/* ---- a word a language lacks: its English ---- */
{
    const dePath = path.join(locales.PKG_DIR, 'de.json');
    const origRead = fs.readFileSync;
    fs.readFileSync = function (file, enc) {
        const out = origRead.apply(fs, arguments);
        if (path.resolve(String(file)) === path.resolve(dePath)) {
            const w = JSON.parse(out);
            delete w['Check now'];
            return JSON.stringify(w);
        }
        return out;
    };
    try {
        i18n.setHmiLanguage('ENGLISCH__UK');
        i18n.setHmiLanguage('DEUTSCH');
        eq([i18n.t('Check now'), i18n.t('Cancel')], ['Check now', 'Abbrechen'], 'a missing word: English, the others translated');
    } finally {
        fs.readFileSync = origRead;
        i18n.setHmiLanguage('ENGLISCH__UK');
    }
}

/* ---- variants and the languages the drawn screens cannot show ---- */
[['FLAEMISCH', 'nl'], ['KANTONESISCH_SIMPLE', 'zh-CN'], ['KANTONESISCH_TRADITIONELL', 'zh-TW'], ['PORTUGIESISCH__BR', 'pt-BR'],
    ['SPANISCH__US', 'es-US'], ['FRANZOESISCH__CA', 'fr-CA']].forEach(([h, code]) => {
    i18n.setHmiLanguage(h);
    eq(i18n.language(), code, `${h}: ${code}`);
});
i18n.setHmiLanguage('ARABISCH');
eq([i18n.language(), i18n.t('Cancel')], ['ar', 'إلغاء'], 'Arabic on the widget screens');
ok(i18n.useDrawn(true), 'the drawn screens: Arabic\'s words change');
eq([i18n.language(), i18n.font(), i18n.t('Cancel')], ['en', null, 'Cancel'], 'Arabic on the drawn screens: English');
ok(!i18n.useDrawn(true), 'still drawn: no change');
i18n.setHmiLanguage('DEUTSCH');
eq(i18n.t('Cancel'), 'Abbrechen', 'German on the drawn screens');
ok(!i18n.useDrawn(false), 'German: the same words on either set of screens');
i18n.setHmiLanguage('ARABISCH');
eq(i18n.t('Cancel'), 'إلغاء', 'Arabic on the widget screens again');

/* ---- the drawn keyboard: its keys say their words, and press what they are ---- */
{
    const { placement } = require(path.join(SRC, 'store_frame.js'));
    const fixture = require('./fixture.js');
    const [, over] = fixture.screens().find((x) => x[0] === 'type-text');
    const p = placement(1796, 632);
    i18n.setHmiLanguage('DEUTSCH');
    i18n.useDrawn(true);
    const { frame: f, texts: drawnTexts } = fixture.capture(fixture.model(over), p);
    const keys = f.items.filter((it) => it.act && it.act.do === 'key').map((it) => it.act.key);
    ok(['Space', 'Delete', 'Shift'].every((k) => keys.indexOf(k) >= 0), 'German keyboard: Space, Delete and Shift press themselves');
    ok(['Leerzeichen', 'Löschen', 'Umschalt'].every((w) => drawnTexts.indexOf(w) >= 0), 'German keyboard: their German words drawn');
    i18n.useDrawn(false);
}

/* ---- a component's title and description ---- */
const c = { id: 'x', title: 'Renderer', description: 'Draws', texts: { de: { title: 'Renderer-de', description: 'Zeichnet' },
    pt: { title: 'Renderizador' }, 'pt-BR': { description: 'Desenha' }, fr: { title: '' }, it: 'no', es: { title: 7 } } };
const shown = (h) => { i18n.setHmiLanguage(h); return [i18n.text(c, 'title'), i18n.text(c, 'description')]; };
eq(shown('DEUTSCH'), ['Renderer-de', 'Zeichnet'], 'the language\'s texts');
eq(shown('PORTUGIESISCH__BR'), ['Renderizador', 'Desenha'], 'a field the variant lacks: its base language\'s');
eq(shown('PORTUGIESISCH'), ['Renderizador', 'Draws'], 'a field the language lacks: English');
eq(shown('FRANZOESISCH'), ['Renderer', 'Draws'], 'an empty text: English');
eq(shown('ITALIENISCH'), ['Renderer', 'Draws'], 'texts not an object: English');
eq(shown('SPANISCH'), ['Renderer', 'Draws'], 'a title not a string: English');
eq(shown('ENGLISCH__US'), ['Renderer', 'Draws'], 'English');
i18n.setHmiLanguage('DEUTSCH');
eq([i18n.text({ title: 'T' }, 'title'), i18n.text({ title: 'T', texts: null }, 'title'), i18n.text(null, 'title')], ['T', 'T', ''],
    'without texts: its own');
i18n.useDrawn(false);

/* ---- the fonts ---- */
i18n.setHmiLanguage('CHINESISCH_SIMPLE');
const fonts = require(path.join(SRC, 'kit_fonts.js'));
const files = require(path.join(FONT_TOOL, 'component.json')).files;
eq(files.map((f) => f.path).sort(), ['LICENSES.txt'].concat(fs.readdirSync(path.join(FONT_TOOL, 'fonts')).map((n) => 'fonts/' + n)).sort(),
    'every font goes in the font tool');
eq(fs.readdirSync(path.join(TREE, 'fonts')).sort(), ['inter.bin', 'inter.json'], 'only the base font ships in the app');
const { atlasId } = require(path.join(SRC, 'kit_record.js'));
const inter = fonts.get('label', 28, 'Store');
all.filter((l) => l.drawn !== false).forEach((l) => {
    const n = `${l.code}.json`;
    i18n.setHmiLanguage(l.hmiLanguages[0]);
    Object.keys(l.words).forEach((k) => ['label', 'bold'].forEach((fam) => [20, 28, 50, 72].forEach((size) => {
        const f = fonts.get(fam, size, l.words[k]);
        const lost = Array.from(l.words[k]).filter((ch) => !f.glyphs[ch.codePointAt(0)]);
        eq(lost, [], `${n}: "${l.words[k]}" drawn whole at ${fam} ${size}`);
    })));
});
// the catalog's titles and descriptions in each language (release/texts)
all.filter((l) => l.drawn !== false).forEach((l) => {
    const file = path.join(HERE, '..', '..', 'release', 'texts', `${l.code}.json`);
    ok(fs.existsSync(file), `release/texts/${l.code}.json`);
    i18n.setHmiLanguage(l.hmiLanguages[0]);
    const texts = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.keys(texts).forEach((id) => ['title', 'description'].forEach((k) => ['label', 'bold'].forEach((fam) => {
        const v = texts[id][k];
        const f = fonts.get(fam, 22, v);
        eq(Array.from(v).filter((ch) => !f.glyphs[ch.codePointAt(0)]), [], `release/texts/${l.code}.json: ${id} ${k} drawn whole`);
    })));
});
// A two-column height budget for Inter and language switches, independent of how
// mgu-render packs atlases into pages at runtime.
const interMeta = JSON.parse(fs.readFileSync(path.join(TREE, 'fonts', 'inter.json'), 'utf8'));
const interByFace = {
    regular: interMeta.faces.regular.sizes,
    semibold: interMeta.faces.semibold.sizes
};
const rows = (m) => {
    if (m.sizes) {
        return m.sizes.map((a) => a.atlasH);
    }
    return [].concat(...Object.keys(m.faces).map((k) => m.faces[k].sizes.map((a) => {
        const base = a.base ? interByFace[k].find((b) => b.size === a.size) : null;
        return a.atlasH + (base ? base.atlasH : 0);
    })));
};
const shelves = (heights) => heights.reduce((col, h) => {
    const c = col[0] <= col[1] ? 0 : 1;
    col[c] += h + 1;
    return col;
}, [0, 0]);
const zlib = require('zlib');
const rowCache = new Map();
const ownRows = (name) => {
    if (rowCache.has(name)) {
        return rowCache.get(name);
    }
    const m = name === 'inter' ? interMeta : JSON.parse(fs.readFileSync(path.join(FONT_TOOL, 'fonts', `${name}.json`), 'utf8'));
    const bin = fs.readFileSync(path.join(name === 'inter' ? TREE : FONT_TOOL, 'fonts', `${name}.bin`));
    const atlases = m.sizes || [].concat(...Object.keys(m.faces).map((k) => m.faces[k].sizes));
    let end = 0;
    atlases.forEach((a) => {
        eq(a.offset, end, `${name}.bin slice offset`);
        ok(a.length > 0 && a.offset + a.length <= bin.length, `${name}.bin slice bounds`);
        eq(zlib.inflateSync(bin.slice(a.offset, a.offset + a.length)).length, a.atlasW * a.atlasH, `${name}.bin slice inflates to atlas size`);
        end += a.length;
    });
    eq(bin.length, end, `${name}.bin holds compressed alpha slices for every atlas`);
    const heights = rows(m);
    rowCache.set(name, heights);
    return heights;
};
const langFonts = Array.from(new Set(all.map((l) => l.font).filter(Boolean)));
const interRows = ownRows('inter');
const CJK = ['chinese', 'chinese-tc', 'japanese', 'korean'];
langFonts.forEach((a) => langFonts.filter((b) => b === a || (CJK.indexOf(a) >= 0 && CJK.indexOf(b) >= 0)).forEach((b) => {
    const col = shelves(interRows.concat(ownRows(a), a === b ? [] : ownRows(b)));
    ok(Math.max(...col) <= 4096, `${a} then ${b}: Inter's and their atlases within 4096 rows (${col})`);
    // Include fallback fonts for names in one or all of the other Inter scripts.
    const OTHER = ['latin', 'cyrillic', 'greek', 'vietnamese'].filter((o) => o !== a && o !== b);
    if (a === b) {
        OTHER.forEach((o) => {
            const one = shelves(interRows.concat(ownRows(a), ownRows(o)));
            ok(Math.max(...one) <= 4096, `${a} and ${o}: within 4096 rows (${one})`);
        });
    }
    const every = shelves(interRows.concat(ownRows(a), a === b ? [] : ownRows(b), ...OTHER.map(ownRows)));
    ok(Math.max(...every) <= 2 * 4096, `${a} then ${b}, and ${OTHER.join(', ')}: within 8192 rows (${every})`);
}));
// every character of a Chinese, Japanese or Korean language's words in its sharp 40 px set (tools/bake_cjk.py)
all.filter((l) => CJK.indexOf(l.font) >= 0).forEach((l) => {
    const sharp = JSON.parse(fs.readFileSync(path.join(FONT_TOOL, 'fonts', `${l.font}.json`), 'utf8')).sizes.find((a) => / ui@40@/.test(a.key));
    ok(sharp, `${l.font}: a ui@40 atlas`);
    Object.keys(l.words).forEach((k) => eq(Array.from(l.words[k]).filter((ch) => !sharp.glyphs[ch.codePointAt(0)]), [],
        `${l.code}.json: "${l.words[k]}" in ${sharp.key}`));
});
i18n.setHmiLanguage('CHINESISCH_SIMPLE');
const ui48 = fonts.get('bold', 50, '应用商店');
const common = fonts.get('label', 22, '这是一个应用的说明');
ok(ui48 !== common && ui48.size > common.size, 'the Store\'s words sharp, other text from the common set');
ok(ui48.atlasW <= 1024 && common.atlasW <= 1024 && ui48.atlasH <= 4096 && common.atlasH <= 4096, 'atlases within mgu-render\'s limits');
// the renderer shares atlases between apps by id: a key of its own, not family and size
const keyless = (f) => Object.assign({}, f, { key: undefined });
[ui48, common].forEach((f) => {
    ok(atlasId(Object.assign({}, f), 'bold') === atlasId(f, 'label'), `${f.key}: the same id whatever the family`);
    ok(atlasId(f, 'label') !== atlasId(keyless(f), 'label'), `${f.key}: not the id of label@${f.size}`);
});
eq(atlasId(Object.assign({}, inter), 'label'), atlasId(inter, 'label'), 'Inter: its id of family and size');
ok(atlasId(ui48, 'label') !== atlasId(common, 'label'), 'the two Chinese atlases apart');
eq(fonts.get('label', 28, 'Store'), inter, 'Latin text: Inter');
ok(ui48.alpha.length === ui48.atlasW * ui48.atlasH, 'pixels while Chinese is in use');
// accented Latin, Greek and Cyrillic: Inter's own faces with those letters
i18n.setHmiLanguage('DEUTSCH');
const deBold = fonts.get('bold', 44, 'Löschen');
const deLabel = fonts.get('label', 41, 'Löschen');
ok(/^Inter semibold latin@44@/.test(deBold.key) && /^Inter regular latin@41@/.test(deLabel.key), 'German: the semibold and regular faces with ö');
eq(fonts.get('bold', 44, 'Store'), fonts.get('bold', 44), 'German ASCII: Inter');
ok(fonts.get('bold', 44, 'Löschen') === deBold, 'German: its atlases kept while in use');
[['RUMAENISCH', 'ŐőȘșȚțİıĞğŁłŽžÅåØøÆæßÑñ'], ['TUERKISCH', 'İıĞğŞşÇçÖöÜü'], ['GRIECHISCH', 'ΆάΰΐΩωΣσς'],
    ['RUSSISCH', 'ЁёЙйЪъ'], ['UKRAINISCH', 'ЇїҐґЄєІі'], ['VIETNAMESISCH', 'ẠạỹƯưƠơĐđĂăỆệ']].forEach(([h, w]) => {
    i18n.setHmiLanguage(h);
    eq(Array.from(w).filter((ch) => !fonts.get('label', 30, w).glyphs[ch.codePointAt(0)]), [], `${h}: its alphabet's letters`);
});
// Japanese, Korean and Traditional Chinese: their own fonts, a name from a source in the common set
[['JAPANISCH', 'アップデート', '東京駅の案内'], ['KOREANISCH', '업데이트', '서울역 안내'], ['CHINESISCH_TRADITIONELL', '應用程式', '臺灣鐵路導航']].forEach(([h, ui, common]) => {
    i18n.setHmiLanguage(h);
    const f = fonts.get('label', 22, common);
    eq(Array.from(common).filter((ch) => !f.glyphs[ch.codePointAt(0)]), [], `${h}: a name drawn whole`);
    ok(fonts.get('bold', 50, ui).size === 40, `${h}: its words from the sharp set`);
});
i18n.setHmiLanguage('DEUTSCH');
ok(fonts.get('bold', 44, 'Löschen') !== deBold, 'a language font let go when another is in use, read again when needed');
i18n.setHmiLanguage('ENGLISCH__UK');
ok(fonts.get('label', 28, '应用商店') === inter, 'English: Inter');
ok(fonts.get('label', 28, 'Store') === inter, 'English: Inter');
// typographic quotes and the no-break space where the atlas lacks them: the plain character's glyph
const plain = (s) => Array.from(s).map((ch) => fonts.glyph(inter, ch));
eq(plain('‘’“” '), plain('\'\'"" '), 'English: ‘ ’ “ ” and the no-break space drawn plain');
ok(fonts.glyph(inter, '☃') === inter.glyphs[63], 'English: a character without a stand-in drawn "?"');
i18n.setHmiLanguage('DEUTSCH');
const deQuote = fonts.get('label', 28, 'Alex’s iPhone');
ok(/latin/.test(deQuote.key) && fonts.glyph(deQuote, '’') === deQuote.glyphs[0x2019], 'German: the language font\'s own ’');
// a name in letters neither Inter nor the language's font has (a network's, a source's): another Inter language font's
const whole = (h, s) => {
    i18n.setHmiLanguage(h);
    ['label', 'bold'].forEach((fam) => [22, 30, 44].forEach((size) => {
        const f = fonts.get(fam, size, s);
        eq(Array.from(s).filter((ch) => !f.glyphs[ch.codePointAt(0)]), [], `${h}: "${s}" drawn whole at ${fam} ${size}`);
    }));
};
whole('ENGLISCH__UK', 'Kaviareň Šťastie');
whole('ENGLISCH__UK', 'Ďumbier ľadová ŕ ĺ ô');
whole('ENGLISCH__UK', 'Кафе Wi-Fi');
whole('ENGLISCH__UK', 'Καφέ Wi-Fi');
whole('ENGLISCH__UK', 'Quán cà phê Đức');
whole('RUSSISCH', 'Kaviareň Šťastie');
whole('DEUTSCH', 'Кафе Wi-Fi');
whole('CHINESISCH_SIMPLE', 'Kaviareň Šťastie');
whole('JAPANISCH', 'Кафе Wi-Fi');
i18n.setHmiLanguage('RUSSISCH');
ok(/cyrillic/.test(fonts.get('label', 30, 'Обновить').key), 'Russian: its own words still in its own font');
// names in several scripts on one screen: each keeps its font while the others are drawn
const { atlasList } = require(path.join(SRC, 'kit_record.js'));
[['ENGLISCH__UK', ['Kaviareň Šťastie', 'Кафе Wi-Fi', 'Καφέ Wi-Fi', 'Quán cà phê Đức']],
    ['RUSSISCH', ['Kaviareň Šťastie', 'Обновить', 'Καφέ Wi-Fi']]].forEach(([h, names]) => {
    i18n.setHmiLanguage(h);
    const drawn = names.map((s) => {
        const f = fonts.get('label', 30, s);
        atlasId(f, 'label');
        return f;
    });
    names.forEach((s, i) => {
        ok(fonts.get('label', 30, s) === drawn[i], `${h}: "${s}" in the same atlas after the others`);
        ok(atlasList.some((a) => a.f === drawn[i]), `${h}: "${s}"'s atlas still drawn with after the others`);
    });
});
i18n.setHmiLanguage('ENGLISCH__UK');
const sk = fonts.get('label', 30, 'Kaviareň');
i18n.setHmiLanguage('SLOWAKISCH');
ok(fonts.get('label', 30, 'Kaviareň') === sk, 'Slovak: the Latin font already in use for a name taken as the language\'s');
i18n.setHmiLanguage('RUSSISCH');
const skRu = fonts.get('label', 30, 'Kaviareň');
i18n.setHmiLanguage('DEUTSCH');
ok(fonts.get('label', 30, 'Kaviareň') === skRu, 'Russian, then German: the Latin font in use for a name taken as the language\'s');
// a name with a character no font has (an emoji): its other letters still drawn
[['ENGLISCH__UK', 'Kaviareň 🏠'], ['ENGLISCH__UK', 'Кафе ♥'], ['RUSSISCH', 'Kaviareň 🏠']].forEach(([h, s]) => {
    i18n.setHmiLanguage(h);
    const f = fonts.get('label', 30, s);
    eq(Array.from(s).filter((ch) => !f.glyphs[ch.codePointAt(0)]), [Array.from(s).pop()], `${h}: "${s}" drawn but its last character`);
});
// a name in the language's own script with a letter only another font has: its own script kept
[['JAPANISCH', '東京 Škoda'], ['CHINESISCH_SIMPLE', '北京咖啡馆 Plzeň']].forEach(([h, s]) => {
    i18n.setHmiLanguage(h);
    const f = fonts.get('label', 30, s);
    ok(Array.from(s).filter((ch) => /\p{Script=Han}/u.test(ch)).every((ch) => f.glyphs[ch.codePointAt(0)]),
        `${h}: "${s}" keeps its own script`);
});
// a name no one font draws whole (two scripts): each part with a font that has it, all but what no font has
const inParts = (h, s, none) => {
    i18n.setHmiLanguage(h);
    ['label', 'bold'].forEach((fam) => [22, 30, 44].forEach((size) => {
        const rs = fonts.runs(fam, size, s);
        let from = 0;
        const lost = [];
        rs.forEach(({ f, end }) => {
            Array.from(s.slice(from, end)).forEach((ch) => { if (!f.glyphs[ch.codePointAt(0)]) lost.push(ch); });
            from = end;
        });
        eq(from, s.length, `${h}: all of "${s}" covered at ${fam} ${size}`);
        eq(lost, none, `${h}: "${s}" drawn in ${rs.length} part(s) at ${fam} ${size}`);
    }));
};
inParts('ENGLISCH__UK', 'Кафе Šťastie', []);
inParts('RUSSISCH', 'Кафе Šťastie', []);
inParts('DEUTSCH', 'Phở Кафе', []);
inParts('JAPANISCH', '東京 Škoda', []);
inParts('CHINESISCH_SIMPLE', '北京咖啡馆 Plzeň', []);
inParts('ENGLISCH__UK', 'Καφέ Кафе 🏠', ['🏠']);
i18n.setHmiLanguage('ENGLISCH__UK');
ok(fonts.runs('label', 30, 'Kaviareň Šťastie').length === 1, 'English: a name one font draws whole in one part');
ok(fonts.runs('label', 30, 'Store')[0].f === inter, 'English: Inter for a name in its letters');
ok(fonts.get('label', 28, 'Home 🏠') === inter, 'English: Inter for a name whose only other character no font has');
ok(fonts.get('label', 28, 'Alex’s iPhone') === inter, 'English: Inter for ’ (drawn plain)');
ok(fonts.get('label', 28, 'Store') === inter, 'English: Inter after a name in another font');

console.log(`i18n: ${all.length} locale(s), ${used.size} words, ${checks} checks pass`);
