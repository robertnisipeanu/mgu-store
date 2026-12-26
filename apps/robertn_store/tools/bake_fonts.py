#!/usr/bin/env python3
"""Bakes the base Inter glyph atlases the Store draws its renderer screens with
(package/fonts/inter.json, package/fonts/inter.bin) from Inter, SIL Open Font
License 1.1 (src/LICENSE-Inter.txt). The renderer has no font rasteriser:
an app uploads each atlas once (8-bit alpha) and draws text as glyph quads.

    python3 tools/bake_fonts.py <folder with Inter-Regular.ttf and Inter-SemiBold.ttf>

Inter 4.1 (https://github.com/rsms/inter/releases, extras/ttf/). Needs Pillow.
Outputs fonts/inter.json ({ family, faces: { regular, semibold: { sizes:
[{ size, ascent, descent, atlasW, atlasH, glyphs, offset, length }] } } })
and fonts/inter.bin (concatenated zlib-compressed alpha slices), ox/oy the
bitmap's offset from the pen position on the baseline.
"""
import base64, glob, json, os, sys, zlib
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(HERE, '..')
FONT_DIR = os.path.join(APP, json.load(open(os.path.join(APP, 'mgu-app.json')))['tree'], 'fonts')
LANGUAGE_DIR = os.path.join(APP, '..', '..', 'native', 'mgu-store-fonts', 'fonts')
TEXT = ''.join(chr(c) for c in range(32, 127)) + '·…→–—°×'
# Sizes in device px, a 4:3 step (the kit picks the smallest at least the
# size asked and scales it down): the screens' regular text is 26 to 48
# design px, their semibold 30 to 120, shown at 0.65 (iDrive 7) to 1.01
# (iDrive 8). Each atlas is at most 1024 px wide (mgu-render's limit), and
# all apps share the renderer's glyph texture: no size more than needed.
FACES = {'regular': ('Inter-Regular.ttf', [17, 23, 31, 41, 50]),
         'semibold': ('Inter-SemiBold.ttf', [19, 25, 33, 44, 58, 77, 103])}
PAD = 1


def locale_text(font):
    text = ''
    for path in sorted(glob.glob(os.path.join(APP, 'locales', '*.json'))):
        with open(path, encoding='utf-8') as f:
            locale = json.load(f)
        if locale.get('font') == font:
            text += ''.join(locale['words'].values())
            # the catalog's titles and descriptions in that language (release/texts)
            texts = os.path.join(APP, '..', '..', 'release', 'texts', os.path.basename(path))
            if os.path.exists(texts):
                with open(texts, encoding='utf-8') as f:
                    text += ''.join(v for c in json.load(f).values() for v in c.values())
    return text


def append_slice(blobs, meta, pixels):
    packed = zlib.compress(pixels, 9)
    meta['offset'] = len(blobs)
    meta['length'] = len(packed)
    blobs.extend(packed)


def bake(path, size, weight=None, width=None, raw=False, chars=None):
    if chars is None:
        chars = TEXT
    f = ImageFont.truetype(path, size)
    if weight is not None:
        f.set_variation_by_axes([weight])
    ascent, descent = f.getmetrics()
    glyphs, boxes = {}, []
    for ch in chars:
        l, t, r, b = f.getbbox(ch, anchor='ls')
        boxes.append((ch, l, t, max(0, r - l), max(0, b - t), f.getlength(ch)))
    width = width or (512 if size <= 24 else 1024)
    x = y = PAD
    row = 0
    placed = []
    for ch, l, t, w, h, adv in boxes:
        if x + w + PAD > width:
            x, y, row = PAD, y + row + PAD, 0
        placed.append((ch, x, y, l, t, w, h, adv))
        x += w + PAD
        row = max(row, h)
    height = y + row + PAD
    img = Image.new('L', (width, height), 0)
    d = ImageDraw.Draw(img)
    for ch, gx, gy, l, t, w, h, adv in placed:
        if w and h:
            d.text((gx - l, gy - t), ch, font=f, fill=255, anchor='ls')
        glyphs[str(ord(ch))] = [gx, gy, w, h, l, t, round(adv, 3)]
    pixels = img.tobytes()
    meta = {'size': size, 'ascent': ascent, 'descent': descent, 'atlasW': width, 'atlasH': height, 'glyphs': glyphs}
    if raw:
        return meta, pixels
    meta['alpha'] = base64.b64encode(zlib.compress(pixels, 9)).decode('ascii')
    return meta


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    faces = {}
    blobs = bytearray()
    for name, (file, sizes) in FACES.items():
        path = os.path.join(sys.argv[1], file)
        faces[name] = {'sizes': []}
        for s in sizes:
            a, pixels = bake(path, s, raw=True)
            append_slice(blobs, a, pixels)
            faces[name]['sizes'].append(a)
    out_json = os.path.join(FONT_DIR, 'inter.json')
    out_bin = os.path.join(FONT_DIR, 'inter.bin')
    with open(out_json, 'w', encoding='utf-8', newline='\n') as o:
        json.dump({'family': 'Inter', 'source': 'Inter-Regular.ttf, Inter-SemiBold.ttf (Inter 4.1), tools/bake_fonts.py',
                   'copyright': 'Copyright 2016 The Inter Project Authors', 'license': 'SIL Open Font License 1.1 (LICENSES.txt)',
                   'faces': faces}, o, separators=(',', ':'))
    with open(out_bin, 'wb') as o:
        o.write(blobs)
    print('%s: %d + %d bytes' % (os.path.relpath(out_json), os.path.getsize(out_json), os.path.getsize(out_bin)))


if __name__ == '__main__':
    main()
