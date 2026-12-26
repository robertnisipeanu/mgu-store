#ifndef RGB_CRC_H
#define RGB_CRC_H

#include <stddef.h>
#include <stdint.h>

static uint32_t crc_table[256];

static void crc32_rgb_init(void)
{
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
        crc_table[i] = c;
    }
}

static uint32_t crc32_rgb(const uint8_t *p, int w, int h, uint32_t stride)
{
    uint32_t c = 0xffffffffu;
    for (int y = 0; y < h; y++)
        for (int x = 0; x < w; x++)
            for (int k = 0; k < 3; k++)
                c = crc_table[(c ^ p[(size_t)y * stride + (size_t)x * 4 + k]) & 0xff] ^ (c >> 8);
    return c ^ 0xffffffffu;
}

#endif
