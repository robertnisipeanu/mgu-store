/* unpack.c: PNG files of every colour type and depth it takes, each filter, the box filter, and files it refuses;
   zlib streams of the wrong size. The files are made here with zlib from known pixels. */
#include "unpack.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>

static int failed;
#define CHECK(c, ...) do { if (!(c)) { failed = 1; printf("FAIL  %s:%d ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)

static uint8_t file[1 << 20];
static size_t flen;

static void put32(uint32_t v) { file[flen++] = v >> 24; file[flen++] = v >> 16; file[flen++] = v >> 8; file[flen++] = v; }
static void chunk(const char *type, const uint8_t *d, size_t n) {
    put32((uint32_t)n);
    memcpy(file + flen, type, 4); flen += 4;
    if (n) memcpy(file + flen, d, n);
    flen += n;
    put32((uint32_t)crc32(crc32(0, (const Bytef *)type, 4), d, (uInt)n));
}

/* a PNG of w x h, colour type, depth, rows (unfiltered, stride bytes each) filtered with filter (0..4, 5: row y gets
   y % 5), the zlib stream cut into idats pieces */
static void make(int w, int h, int type, int depth, const uint8_t *rows, size_t stride, int filter,
                 const uint8_t *plte, size_t plte_n, const uint8_t *trns, size_t trns_n, int idats, int interlace) {
    static const uint8_t sig[8] = { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };
    memcpy(file, sig, 8); flen = 8;
    uint8_t ihdr[13] = { 0 };
    ihdr[0] = w >> 24; ihdr[1] = w >> 16; ihdr[2] = w >> 8; ihdr[3] = w;
    ihdr[4] = h >> 24; ihdr[5] = h >> 16; ihdr[6] = h >> 8; ihdr[7] = h;
    ihdr[8] = depth; ihdr[9] = type; ihdr[12] = interlace;
    chunk("IHDR", ihdr, 13);
    if (plte) chunk("PLTE", plte, plte_n);
    if (trns) chunk("tRNS", trns, trns_n);
    int ch = type == 2 ? 3 : type == 4 ? 2 : type == 6 ? 4 : 1;
    size_t bpp = (size_t)ch * depth >= 8 ? (size_t)ch * depth / 8 : 1;
    size_t rawn = (size_t)h * (stride + 1);
    uint8_t *raw = malloc(rawn);
    for (int y = 0; y < h; y++) {
        const uint8_t *cur = rows + y * stride, *prev = y ? rows + (y - 1) * stride : NULL;
        int ft = filter == 5 ? y % 5 : filter;
        uint8_t *o = raw + y * (stride + 1);
        o[0] = (uint8_t)ft;
        for (size_t i = 0; i < stride; i++) {
            int a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0, v = 0;
            if (ft == 1) v = a;
            else if (ft == 2) v = b;
            else if (ft == 3) v = (a + b) >> 1;
            else if (ft == 4) {
                int q = a + b - c, pa = abs(q - a), pb = abs(q - b), pc = abs(q - c);
                v = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            }
            o[1 + i] = (uint8_t)(cur[i] - v);
        }
    }
    uLongf zn = compressBound(rawn);
    uint8_t *z = malloc(zn);
    compress2(z, &zn, raw, rawn, 9);
    size_t at = 0, piece = (zn + idats - 1) / idats;
    for (int i = 0; i < idats; i++) {
        size_t n = at + piece > zn ? zn - at : piece;
        chunk("IDAT", z + at, n);
        at += n;
    }
    chunk("IEND", NULL, 0);
    free(raw); free(z);
}

static uint8_t pm(int c, int a) { return a == 255 ? (uint8_t)c : a ? (uint8_t)((c * a + 127) / 255) : 0; }

/* decodes file and compares it with want (straight RGBA, w x h) premultiplied */
static void same(const char *what, int w, int h, const uint8_t *want) {
    uint8_t *px; int ow, oh; char err[160];
    if (unpack_png(file, flen, 1024, &px, &ow, &oh, err, sizeof err) < 0) { CHECK(0, "%s: %s", what, err); return; }
    CHECK(ow == w && oh == h, "%s: %dx%d", what, ow, oh);
    for (int i = 0; i < w * h && ow == w && oh == h; i++) {
        const uint8_t *s = want + i * 4, *g = px + i * 4;
        uint8_t e[4] = { pm(s[0], s[3]), pm(s[1], s[3]), pm(s[2], s[3]), s[3] };
        if (memcmp(e, g, 4)) { CHECK(0, "%s: pixel %d is %d %d %d %d, not %d %d %d %d", what, i, g[0], g[1], g[2], g[3], e[0], e[1], e[2], e[3]); break; }
    }
    unpack_free(px, (size_t)ow * oh * 4);
}

static void refused(const char *what, const char *why) {
    uint8_t *px = (uint8_t *)1; int ow, oh; char err[160] = "";
    int r = unpack_png(file, flen, 1024, &px, &ow, &oh, err, sizeof err);
    CHECK(r < 0 && !px, "%s: decoded", what);
    CHECK(r >= 0 || strstr(err, why), "%s: '%s', not '%s'", what, err, why);
}

int main(void) {
    enum { W = 37, H = 23 };
    static uint8_t rgba[W * H * 4], rows[W * H * 4], want[W * H * 4];
    srand(7);
    for (int i = 0; i < W * H * 4; i++) rgba[i] = (uint8_t)rand();
    for (int i = 0; i < W * H; i++) if (i % 7 == 0) rgba[i * 4 + 3] = 0; else if (i % 5 == 0) rgba[i * 4 + 3] = 255;

    for (int f = 0; f <= 5; f++) {                       /* RGBA, each filter and all of them */
        char what[32]; snprintf(what, sizeof what, "rgba filter %d", f);
        make(W, H, 6, 8, rgba, W * 4, f, NULL, 0, NULL, 0, f + 1, 0);
        same(what, W, H, rgba);
    }
    for (int i = 0; i < W * H; i++) { memcpy(rows + i * 3, rgba + i * 4, 3); memcpy(want + i * 4, rgba + i * 4, 3); want[i * 4 + 3] = 255; }
    uint8_t trns_rgb[6] = { 0, rows[0], 0, rows[1], 0, rows[2] };   /* the first pixel's colour is see-through */
    for (int i = 0; i < W * H; i++) if (!memcmp(rows + i * 3, rows, 3)) want[i * 4 + 3] = 0;
    make(W, H, 2, 8, rows, W * 3, 5, NULL, 0, trns_rgb, 6, 3, 0);
    same("rgb + tRNS", W, H, want);
    for (int i = 0; i < W * H; i++) { rows[i * 2] = rgba[i * 4]; rows[i * 2 + 1] = rgba[i * 4 + 3]; }
    for (int i = 0; i < W * H; i++) { want[i * 4] = want[i * 4 + 1] = want[i * 4 + 2] = rows[i * 2]; want[i * 4 + 3] = rows[i * 2 + 1]; }
    make(W, H, 4, 8, rows, W * 2, 5, NULL, 0, NULL, 0, 1, 0);
    same("grey + alpha", W, H, want);
    uint8_t trns_g[2] = { 0, rgba[0] };
    for (int i = 0; i < W * H; i++) { rows[i] = rgba[i * 4]; memset(want + i * 4, rows[i], 3); want[i * 4 + 3] = rows[i] == rgba[0] ? 0 : 255; }
    make(W, H, 0, 8, rows, W, 5, NULL, 0, trns_g, 2, 1, 0);
    same("grey + tRNS", W, H, want);

    uint8_t plte[256 * 3], trns[200];
    for (int i = 0; i < 256 * 3; i++) plte[i] = (uint8_t)(i * 7 + 3);
    for (int i = 0; i < 200; i++) trns[i] = (uint8_t)(255 - i);
    for (int depth = 1; depth <= 8; depth *= 2) {        /* palette at 1, 2, 4, 8 bits, packed rows */
        size_t stride = ((size_t)W * depth + 7) / 8;
        int n = 1 << depth;
        memset(rows, 0, sizeof rows);
        for (int y = 0; y < H; y++) {
            for (int x = 0; x < W; x++) {
                int idx = (x * 3 + y) % n, bit = x * depth;
                rows[y * stride + bit / 8] |= (uint8_t)(idx << (8 - depth - bit % 8));
                uint8_t *o = want + (y * W + x) * 4;
                memcpy(o, plte + idx * 3, 3);
                o[3] = idx < 3 ? trns[idx] : 255;
            }
        }
        char what[32]; snprintf(what, sizeof what, "palette %d bit", depth);
        make(W, H, 3, depth, rows, stride, 5, plte, (size_t)n * 3, trns, 3, 2, 0);
        same(what, W, H, want);
    }

    /* the box filter: 4 x 2 -> 2 x 1, colour weighted by alpha, alpha the mean */
    uint8_t q[4 * 2 * 4] = { 255, 0, 0, 255,  0, 0, 255, 0,    10, 10, 10, 255,  20, 20, 20, 255,
                              0, 255, 0, 255,  0, 0, 255, 0,    30, 30, 30, 255,  40, 40, 40, 255 };
    make(4, 2, 6, 8, q, 16, 0, NULL, 0, NULL, 0, 1, 0);
    uint8_t *px; int ow, oh; char err[160];
    CHECK(unpack_png(file, flen, 2, &px, &ow, &oh, err, sizeof err) == 0 && ow == 2 && oh == 1, "fit: %s", err);
    if (ow == 2 && oh == 1) {
        uint8_t e[8] = { 64, 64, 0, 128,  25, 25, 25, 255 };   /* red and green, half each, at 50 %, premultiplied */
        CHECK(!memcmp(px, e, 8), "fit: %d %d %d %d  %d %d %d %d", px[0], px[1], px[2], px[3], px[4], px[5], px[6], px[7]);
        unpack_free(px, 8);
    }
    static uint8_t blank[140 * 100 * 4];
    make(140, 100, 6, 8, blank, 140 * 4, 0, NULL, 0, NULL, 0, 1, 0);
    CHECK(unpack_png(file, flen, 128, &px, &ow, &oh, err, sizeof err) == 0 && ow == 128 && oh == 91, "fit 140x100 to 128: %dx%d", ow, oh);
    unpack_free(px, (size_t)ow * oh * 4);
    int sw = 0, sh = 0;
    CHECK(unpack_png(file, flen, 128, NULL, &sw, &sh, err, sizeof err) == 0 && sw == 128 && sh == 91, "size only: %dx%d", sw, sh);

    /* refused */
    make(W, H, 6, 8, rgba, W * 4, 0, NULL, 0, NULL, 0, 1, 0);
    size_t good = flen;
    flen = good - 20;
    refused("cut off", "cut off");
    flen = good;
    memcpy(file + good - 8, "IENX", 4);
    refused("no IEND", "missing");
    make(W, H, 6, 8, rgba, W * 4, 0, NULL, 0, NULL, 0, 1, 1);
    refused("interlaced", "interlaced");
    make(W, H, 6, 16, rgba, W * 8, 0, NULL, 0, NULL, 0, 1, 0);
    refused("16 bit", "colour type");
    make(1025, 1, 0, 8, rgba, 1025, 0, NULL, 0, NULL, 0, 1, 0);
    refused("too wide", "a side");
    make(W, H, 6, 8, rgba, W * 4, 0, NULL, 0, NULL, 0, 1, 0);
    file[20 + 3] = H - 1;                                /* the header promises a row less than the data has */
    refused("more data than the header", "not the size");
    make(W, H, 6, 8, rgba, W * 4, 0, NULL, 0, NULL, 0, 1, 0);
    file[20 + 3] = H + 1;
    refused("less data than the header", "not the size");
    {                                                    /* filter type 5 */
        uint8_t raw[1 + 4] = { 5, 0, 0, 0, 0 };
        static uint8_t z[64];
        uLongf zn = sizeof z;
        compress2(z, &zn, raw, sizeof raw, 9);
        static const uint8_t sig[8] = { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };
        memcpy(file, sig, 8); flen = 8;
        uint8_t ihdr[13] = { 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0 };
        chunk("IHDR", ihdr, 13); chunk("IDAT", z, zn); chunk("IEND", NULL, 0);
        refused("filter 5", "filter");
    }
    for (int i = 0; i < W * H; i++) rows[i] = 9;
    make(W, H, 3, 8, rows, W, 0, plte, 9 * 3, NULL, 0, 1, 0);   /* colour 9 of a palette of 9 */
    refused("colour outside the palette", "palette");
    make(W, H, 6, 8, rgba, W * 4, 0, NULL, 0, NULL, 0, 1, 0);
    for (size_t i = 41; i < 60; i++) file[i] ^= 0x5a;    /* inside the zlib stream */
    refused("bad data", "data");
    memcpy(file, "GIF89a..", 8);
    refused("not a PNG", "not a PNG");

    /* zlib streams */
    uint8_t src[5000], z[6000], *out;
    for (size_t i = 0; i < sizeof src; i++) src[i] = (uint8_t)(i * 13);
    uLongf zn = sizeof z;
    compress2(z, &zn, src, sizeof src, 9);
    CHECK(unpack_zlib(z, zn, sizeof src, &out, err, sizeof err) == 0 && !memcmp(out, src, sizeof src), "zlib: %s", err);
    unpack_free(out, sizeof src);
    CHECK(unpack_zlib(z, zn, sizeof src - 1, &out, err, sizeof err) < 0 && !out, "zlib: a byte more than asked");
    CHECK(unpack_zlib(z, zn, sizeof src + 1, &out, err, sizeof err) < 0 && !out, "zlib: a byte less than asked");
    CHECK(unpack_zlib(z, zn - 6, sizeof src, &out, err, sizeof err) < 0 && !out, "zlib: cut off");
    CHECK(unpack_zlib(src, 100, 100, &out, err, sizeof err) < 0 && !out, "zlib: not a stream");

    if (!failed) printf("OK    unpack: PNG colour types, depths, filters, box filter, refusals; zlib sizes\n");
    return failed;
}
