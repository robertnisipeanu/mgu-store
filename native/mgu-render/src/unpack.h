/*
 * Pictures and glyph atlases an app sends compressed (X_PNG, X_ATLAS_Z): unpacked by zlib into buffers of exactly the
 * size their headers give, so a file can't make the renderer write or keep more than that. The buffers are mapped
 * for the one message and unmapped after it (unpack_free): nothing of them stays in the renderer's heap.
 */
#ifndef MGU_UNPACK_H
#define MGU_UNPACK_H
#include <stddef.h>
#include <stdint.h>

#define UNPACK_PNG_SIDE 1024    /* a PNG's sides: 1..this */

/* A PNG file (8-bit grey, grey + alpha, RGB, RGBA; palette at 1, 2, 4 or 8 bits, with tRNS; not interlaced; sides
   1..UNPACK_PNG_SIDE) -> premultiplied RGBA, rows top-down, box-filtered down so neither side is over max (1..1024)
   with each pixel weighted by its alpha. *out is freed with unpack_free(*out, *w * *h * 4). -1 with err set when the
   file is none of those. out NULL: only the size, from the file's headers (its pixel data neither read nor checked). */
int unpack_png(const uint8_t *p, size_t len, int max, uint8_t **out, int *w, int *h, char *err, size_t errlen);

/* A zlib stream of exactly n bytes -> *out (freed with unpack_free(*out, n)). */
int unpack_zlib(const uint8_t *p, size_t len, size_t n, uint8_t **out, char *err, size_t errlen);

void unpack_free(void *p, size_t n);

#endif
