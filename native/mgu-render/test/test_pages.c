/* pages.c: the marker's lines, by layout; the page layout's from the conf when it names none */
#include <stdio.h>
#include <string.h>

#include "pages.h"

static int fails, pass;
#define CHECK(cond, what) do { if (cond) { pass++; printf("ok   %s\n", what); } else { fails++; printf("FAIL %s\n", what); } } while (0)

static int is(const struct page *p, int on, uint32_t id, int x, int y, int w, int h)
{
    return p->on == on && (!on || (p->id == id && p->box[0] == x && p->box[1] == y && p->box[2] == w && p->box[3] == h));
}

int main(void)
{
    static const int conf[4] = { 104, 88, 1796, 632 };
    struct page pg[LAYOUTS];
    pages_parse("page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw\n"
                "wide 0x501 0 88 1920 632 LT_State_A4A_StockExchange.pbw\n"
                "wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw\n"
                "wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw\n", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632) && is(&pg[LAYOUT_WIDE], 1, 0x501, 0, 88, 1920, 632) &&
          is(&pg[LAYOUT_WIDE_NOBACK], 1, 0x501, 0, 88, 1920, 632) &&
          is(&pg[LAYOUT_WIDE_NOBACK_TALL], 1, 0x502, 0, 76, 1920, 644), "every layout: its surface and box");
    pages_parse("page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw\n"
                "wide 0x501 0 88 1920 632 LT_State_A4A_StockExchange.pbw\n"
                "wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw\n", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_WIDE_NOBACK], 1, 0x501, 0, 88, 1920, 632) && !pg[LAYOUT_WIDE_NOBACK_TALL].on,
          "mgu-render 0.7.0's marker: its three layouts, no wide-noback-tall");
    pages_parse("wide-noback-tallx 0x502 0 76 1920 644 a.pbw\nwide-noback-tal 0x502 0 76 1920 644 a.pbw\n", 0x500, conf, pg);
    CHECK(!pg[LAYOUT_WIDE_NOBACK_TALL].on && !pg[LAYOUT_WIDE_NOBACK].on, "names that only begin or end like a layout's");
    pages_parse("page 0x510 100 90 1700 600 LT_State_A4A_WelcomeApp.pbw\n", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x510, 100, 90, 1700, 600) && !pg[LAYOUT_WIDE].on && !pg[LAYOUT_WIDE_NOBACK].on,
          "the page layout alone: its box from the marker, not the conf; no wide layout");
    pages_parse("wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw\n"
                "page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632) && !pg[LAYOUT_WIDE].on &&
          is(&pg[LAYOUT_WIDE_NOBACK], 1, 0x501, 0, 88, 1920, 632), "one wide layout, any order, no newline at the end");
    pages_parse("", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632) && !pg[LAYOUT_WIDE].on && !pg[LAYOUT_WIDE_NOBACK].on,
          "an empty marker (an older mgu-render-hmi.sh): the page layout from the conf");
    pages_parse(NULL, 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632) && !pg[LAYOUT_WIDE].on, "no marker text: the same");
    pages_parse("page 0x500 104 88 1796 632\n", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632), "a line without its file");
    pages_parse("wide 0x501 0 88 0 632 a.pbw\nfull 0x502 0 0 10 10 b.pbw\npage 0x500 1 2 3\n"
                "wide 0x501 0 88 1920 632 a.pbw x\nwide-noback 0x501 0 88 99999 632 c.pbw\n", 0x500, conf, pg);
    CHECK(is(&pg[LAYOUT_PAGE], 1, 0x500, 104, 88, 1796, 632) && !pg[LAYOUT_WIDE].on && !pg[LAYOUT_WIDE_NOBACK].on,
          "lines with no size, too big a size, another name, too few or too many fields are left out");
    pages_parse("page 0x500 104 88 1796 632 a.pbw\nwide 0x500 0 88 1920 632 b.pbw\n", 0x500, conf, pg);
    CHECK(!pg[LAYOUT_WIDE].on, "a wide layout on the page layout's surface is left out");
    CHECK(!strcmp(pages_name(LAYOUT_PAGE), "page") && !strcmp(pages_name(LAYOUT_WIDE), "wide") &&
          !strcmp(pages_name(LAYOUT_WIDE_NOBACK), "wide-noback") &&
          !strcmp(pages_name(LAYOUT_WIDE_NOBACK_TALL), "wide-noback-tall") && !strcmp(pages_name(LAYOUTS), ""),
          "the layouts' names");
    printf("test_pages: %d checks pass\n", pass);
    return fails != 0;
}
