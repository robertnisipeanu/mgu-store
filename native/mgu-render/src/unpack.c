/* unpack.h. The PNG subset and the box filter follow the kit's png.js (the Store's src/kit_png.js; idrive7-apps kit,
   MIT, Copyright (c) 2026 cauliflowermossgrape, LICENSE.mgu-renderd), so a picture comes out the same whichever side
   decodes it. */
#include "unpack.h"
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <zlib.h>

static void *map(size_t n) {
    void *p = mmap(NULL, n ? n : 1, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    return p == MAP_FAILED ? NULL : p;
}

void unpack_free(void *p, size_t n) {
    if (p) munmap(p, n ? n : 1);
}

static int fail(char *err, size_t errlen, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(err, errlen, fmt, ap);
    va_end(ap);
    return -1;
}

static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }

/* a zlib stream inflated piece by piece into out, exactly n bytes */
typedef struct { z_stream z; int r; } inflater;

static int inflater_init(inflater *f, uint8_t *out, size_t n) {
    memset(f, 0, sizeof *f);
    if (inflateInit(&f->z) != Z_OK) return -1;
    f->z.next_out = out;
    f->z.avail_out = (uInt)n;
    f->r = Z_OK;
    return 0;
}

/* 0 more wanted or the stream ended, -1 the stream is bad, -2 it holds more than n bytes */
static int inflater_feed(inflater *f, const uint8_t *p, size_t len) {
    f->z.next_in = (Bytef *)p;
    f->z.avail_in = (uInt)len;
    while (f->z.avail_in && f->r != Z_STREAM_END) {
        f->r = inflate(&f->z, Z_NO_FLUSH);
        if (f->r == Z_BUF_ERROR && !f->z.avail_out) return -2;
        if (f->r != Z_OK && f->r != Z_STREAM_END) return -1;
    }
    return 0;
}

/* 0 the stream ended with exactly n bytes, -1 it is bad or cut off, -2 it holds another size */
static int inflater_end(inflater *f, int fed, size_t n) {
    size_t got = f->z.total_out;
    inflateEnd(&f->z);
    if (fed < 0) return fed;
    if (f->r != Z_STREAM_END) return got == n ? -1 : -2;
    return got == n ? 0 : -2;
}

int unpack_zlib(const uint8_t *p, size_t len, size_t n, uint8_t **out, char *err, size_t errlen) {
    *out = NULL;
    if (len > UINT32_MAX || n > UINT32_MAX) return fail(err, errlen, "compressed data too large");
    uint8_t *b = map(n);
    if (!b) return fail(err, errlen, "out of memory");
    inflater f;
    int r = inflater_init(&f, b, n) < 0 ? -1 : inflater_end(&f, inflater_feed(&f, p, len), n);
    if (r < 0) {
        unpack_free(b, n);
        return fail(err, errlen, r == -2 ? "compressed data is not %zu bytes" : "bad compressed data", n);
    }
    *out = b;
    return 0;
}

static const uint8_t SIG[8] = { 0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a };

/* scaled down, never up, to max a side (at least 1 px); max outside 1..UNPACK_PNG_SIDE is UNPACK_PNG_SIDE */
static void png_fit(uint32_t w, uint32_t h, int max, uint32_t *nw, uint32_t *nh) {
    if (max < 1 || max > UNPACK_PNG_SIDE) max = UNPACK_PNG_SIDE;
    double k = (double)max / (double)(w > h ? w : h);
    *nw = w; *nh = h;
    if (k >= 1) return;
    *nw = (uint32_t)floor(w * k + 0.5); *nh = (uint32_t)floor(h * k + 0.5);
    if (*nw < 1) *nw = 1;
    if (*nh < 1) *nh = 1;
}

int unpack_png(const uint8_t *p, size_t len, int max, uint8_t **out, int *ow, int *oh, char *err, size_t errlen) {
    if (out) *out = NULL;
    if (len < 8 || memcmp(p, SIG, 8)) return fail(err, errlen, "not a PNG file");
    const uint8_t *ihdr = NULL, *plte = NULL, *trns = NULL;
    size_t plte_n = 0, trns_n = 0, ihdr_n = 0;
    int nidat = 0, end = 0;
    size_t off = 8;
    while (off + 12 <= len) {
        size_t n = be32(p + off), d = off + 8;
        const uint8_t *type = p + off + 4;
        if (n > len - d || len - d - n < 4) return fail(err, errlen, "%.4s chunk cut off", (const char *)type);
        if (!memcmp(type, "IHDR", 4)) { ihdr = p + d; ihdr_n = n; }
        else if (!memcmp(type, "PLTE", 4)) { plte = p + d; plte_n = n; }
        else if (!memcmp(type, "tRNS", 4)) { trns = p + d; trns_n = n; }
        else if (!memcmp(type, "IDAT", 4)) nidat++;
        else if (!memcmp(type, "IEND", 4)) { end = 1; break; }
        off = d + n + 4;
    }
    if (!ihdr || ihdr_n < 13 || !nidat || !end) return fail(err, errlen, "IHDR, IDAT or IEND missing");
    uint32_t w = be32(ihdr), h = be32(ihdr + 4);
    int depth = ihdr[8], type = ihdr[9];
    int ch = type == 0 ? 1 : type == 2 ? 3 : type == 3 ? 1 : type == 4 ? 2 : type == 6 ? 4 : 0;
    if (w < 1 || w > UNPACK_PNG_SIDE || h < 1 || h > UNPACK_PNG_SIDE)
        return fail(err, errlen, "%u x %u px (1..%d a side)", w, h, UNPACK_PNG_SIDE);
    if (ihdr[12]) return fail(err, errlen, "interlaced");
    if (!ch || !(depth == 8 || (type == 3 && (depth == 1 || depth == 2 || depth == 4))))
        return fail(err, errlen, "colour type %d at %d bit", type, depth);
    if (type == 3 && plte_n < 3) return fail(err, errlen, "palette missing");
    if (!out) {                                          /* its size only */
        uint32_t nw, nh;
        png_fit(w, h, max, &nw, &nh);
        *ow = (int)nw; *oh = (int)nh;
        return 0;
    }
    size_t bits = (size_t)ch * depth, stride = (w * bits + 7) / 8, bpp = bits >= 8 ? bits / 8 : 1;
    size_t rawn = (size_t)h * (stride + 1), rgban = (size_t)w * h * 4;
    uint8_t *raw = map(rawn), *rgba = raw ? map(rgban) : NULL;
    if (!rgba) { unpack_free(raw, rawn); return fail(err, errlen, "out of memory"); }
    /* the IDAT chunks' data in turn: one zlib stream */
    inflater f;
    int r = inflater_init(&f, raw, rawn), fed = 0;
    for (off = 8; r == 0 && fed == 0 && off + 12 <= len;) {
        size_t n = be32(p + off);
        if (!memcmp(p + off + 4, "IEND", 4)) break;
        if (!memcmp(p + off + 4, "IDAT", 4)) fed = inflater_feed(&f, p + off + 8, n);
        off += 12 + n;
    }
    if (r == 0) r = inflater_end(&f, fed, rawn);
    if (r < 0) {
        unpack_free(raw, rawn); unpack_free(rgba, rgban);
        return fail(err, errlen, r == -2 ? "image data is not the size the header says" : "bad image data");
    }
    /* undo the filters in place, then each row to straight RGBA */
    for (uint32_t y = 0; y < h; y++) {
        uint8_t *row = raw + y * (stride + 1), *cur = row + 1;
        const uint8_t *prev = y ? cur - (stride + 1) : NULL;
        int ft = row[0];
        if (ft > 4) { unpack_free(raw, rawn); unpack_free(rgba, rgban); return fail(err, errlen, "filter %d", ft); }
        if (ft) {
            for (size_t i = 0; i < stride; i++) {
                int a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0, v;
                if (ft == 1) v = a;
                else if (ft == 2) v = b;
                else if (ft == 3) v = (a + b) >> 1;
                else {
                    int q = a + b - c, pa = abs(q - a), pb = abs(q - b), pc = abs(q - c);
                    v = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
                }
                cur[i] = (uint8_t)(cur[i] + v);
            }
        }
        uint8_t *o = rgba + (size_t)y * w * 4;
        for (uint32_t x = 0; x < w; x++, o += 4) {
            int R, G, B, A = 255;
            if (type == 6) { R = cur[x * 4]; G = cur[x * 4 + 1]; B = cur[x * 4 + 2]; A = cur[x * 4 + 3]; }
            else if (type == 2) {
                R = cur[x * 3]; G = cur[x * 3 + 1]; B = cur[x * 3 + 2];
                if (trns_n >= 6 && R == trns[1] && G == trns[3] && B == trns[5]) A = 0;
            } else if (type == 4) { R = G = B = cur[x * 2]; A = cur[x * 2 + 1]; }
            else if (type == 0) { R = G = B = cur[x]; if (trns_n >= 2 && R == trns[1]) A = 0; }
            else {
                size_t i = depth == 8 ? cur[x] : (cur[(x * depth) >> 3] >> (8 - depth - ((x * depth) & 7))) & ((1 << depth) - 1);
                if (i * 3 + 2 >= plte_n) {
                    unpack_free(raw, rawn); unpack_free(rgba, rgban);
                    return fail(err, errlen, "colour %zu not in the palette", i);
                }
                R = plte[i * 3]; G = plte[i * 3 + 1]; B = plte[i * 3 + 2];
                if (i < trns_n) A = trns[i];
            }
            o[0] = (uint8_t)R; o[1] = (uint8_t)G; o[2] = (uint8_t)B; o[3] = (uint8_t)A;
        }
    }
    unpack_free(raw, rawn);
    uint32_t nw, nh;
    png_fit(w, h, max, &nw, &nh);
    uint8_t *dst = rgba;
    size_t dstn = rgban;
    if (nw != w || nh != h) {
        /* whole-pixel boxes weighted by alpha (no dark fringes) */
        dstn = (size_t)nw * nh * 4;
        if (!(dst = map(dstn))) { unpack_free(rgba, rgban); return fail(err, errlen, "out of memory"); }
        for (uint32_t y = 0; y < nh; y++) {
            uint32_t y0 = (uint32_t)((uint64_t)y * h / nh), y1 = (uint32_t)((uint64_t)(y + 1) * h / nh);
            if (y1 < y0 + 1) y1 = y0 + 1;
            for (uint32_t x = 0; x < nw; x++) {
                uint32_t x0 = (uint32_t)((uint64_t)x * w / nw), x1 = (uint32_t)((uint64_t)(x + 1) * w / nw);
                if (x1 < x0 + 1) x1 = x0 + 1;
                uint64_t R = 0, G = 0, B = 0, A = 0, n = 0;
                for (uint32_t sy = y0; sy < y1; sy++) {
                    const uint8_t *s = rgba + ((size_t)sy * w + x0) * 4;
                    for (uint32_t sx = x0; sx < x1; sx++, s += 4, n++) {
                        R += (uint64_t)s[0] * s[3]; G += (uint64_t)s[1] * s[3]; B += (uint64_t)s[2] * s[3]; A += s[3];
                    }
                }
                uint8_t *o = dst + ((size_t)y * nw + x) * 4;
                o[0] = o[1] = o[2] = 0;
                if (A) { o[0] = (uint8_t)((2 * R + A) / (2 * A)); o[1] = (uint8_t)((2 * G + A) / (2 * A)); o[2] = (uint8_t)((2 * B + A) / (2 * A)); }
                o[3] = (uint8_t)((2 * A + n) / (2 * n));
            }
        }
        unpack_free(rgba, rgban);
    }
    for (size_t i = 0; i < dstn; i += 4) {             /* premultiplied, as MI_IMAGE takes it */
        unsigned a = dst[i + 3];
        if (a == 255) continue;
        for (int c = 0; c < 3; c++) dst[i + c] = a ? (uint8_t)((dst[i + c] * a + 127) / 255) : 0;
    }
    *out = dst; *ow = (int)nw; *oh = (int)nh;
    return 0;
}
