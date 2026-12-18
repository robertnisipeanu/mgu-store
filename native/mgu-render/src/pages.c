#include "pages.h"

#include <stdio.h>
#include <string.h>

static const char *const NAMES[LAYOUTS] = { "page", "wide", "wide-noback", "wide-noback-tall" };

const char *pages_name(int layout) { return layout >= 0 && layout < LAYOUTS ? NAMES[layout] : ""; }

void pages_parse(const char *text, uint32_t id, const int box[4], struct page pages[LAYOUTS])
{
    memset(pages, 0, LAYOUTS * sizeof *pages);
    for (const char *p = text; p && *p;) {
        const char *end = strchr(p, '\n');
        size_t n = end ? (size_t)(end - p) : strlen(p);
        char line[256], name[24], file[128], extra;
        unsigned sid;
        int b[4];
        if (n < sizeof line) {
            memcpy(line, p, n);
            line[n] = 0;
            int k = sscanf(line, "%23s %x %d %d %d %d %127s %c", name, &sid, &b[0], &b[1], &b[2], &b[3], file, &extra);
            if ((k == 6 || k == 7) && b[0] >= 0 && b[1] >= 0 && b[2] > 0 && b[3] > 0 && b[2] <= 4096 && b[3] <= 4096)
                for (int l = 0; l < LAYOUTS; l++)
                    if (!strcmp(name, NAMES[l])) { pages[l].on = 1; pages[l].id = sid; memcpy(pages[l].box, b, sizeof b); }
        }
        p = end ? end + 1 : NULL;
    }
    if (!pages[LAYOUT_PAGE].on) {
        pages[LAYOUT_PAGE].on = 1;
        pages[LAYOUT_PAGE].id = id;
        memcpy(pages[LAYOUT_PAGE].box, box, sizeof pages[LAYOUT_PAGE].box);
    }
    for (int l = 0; l < LAYOUTS; l++)
        if (l != LAYOUT_PAGE && pages[l].on && pages[l].id == pages[LAYOUT_PAGE].id) pages[l].on = 0;
}
