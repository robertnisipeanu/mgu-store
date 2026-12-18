/* main.c's embed layouts with embed.c stood in for (its connection and surface as these stubs say) and the test
 * process as the HMI: what X_READY offers (its first 22 words as mgu-render 0.7.0's), X_MODE's layouts granted,
 * switched and refused, X_STATE with the layout,
 * the surface and size asked of embed.c for the app shown, and the marker's templates published only once the HMI
 * started after it (an existing app's box kept while a marker the HMI did not load is there). */
#define main renderer_main
#include "../src/main.c"
#undef main
#include <assert.h>
#include <sys/prctl.h>

/* ---- embed.c, stood in for ---- */
static int st_connected = 1, st_visible, st_wants;
static uint32_t st_id;
static int st_w, st_h;
int embed_connect(const char *display, uint32_t id, int w, int h, int zero_copy)
{
    (void)display, (void)zero_copy;
    st_id = id; st_w = w; st_h = h;
    return 0;
}
int embed_want(uint32_t id, int w, int h)
{
    if (!st_connected || (id == st_id && w == st_w && h == st_h)) return 0;
    st_id = id; st_w = w; st_h = h; st_wants++;
    return 1;
}
int embed_for(uint32_t id, int w, int h) { return st_connected && id == st_id && w == st_w && h == st_h; }
int embed_size(int *w, int *h) { if (!st_connected) return 0; *w = st_w; *h = st_h; return 1; }
int embed_connected(void) { return st_connected; }
int embed_connecting(void) { return 0; }
int embed_zero_copy(void) { return 0; }
static char st_path[32] = "readback (stood in for)";
const char *embed_path(void) { return st_path; }
void embed_readback(const char *why) { (void)why; }
void embed_disconnect(void) {}
void embed_show(int on) { st_visible = st_connected && on; }
int embed_visible(void) { return st_visible; }
int embed_buffer(int gpu) { (void)gpu; return -1; }
uint8_t *embed_pixels(int b) { (void)b; return NULL; }
int embed_gpu_index(int b) { (void)b; return -1; }
void embed_filled(void) {}
int embed_can_commit(void) { return 0; }
int embed_ready(void) { return -1; }
void embed_commit(void) {}
void embed_discard(void) {}
int embed_waiting(void) { return 0; }
void embed_callbacks(unsigned *n, unsigned *a, unsigned *m) { *n = 0; *a = 0; *m = 0; }
void embed_prepare(struct pollfd *p) { p->fd = -1; }
int embed_dispatch(const struct pollfd *p) { (void)p; return 0; }

/* ---- the app's end ---- */
static int fails, pass;
#define CHECK(cond, what) do { if (cond) { pass++; printf("ok   %s\n", what); } else { fails++; printf("FAIL %s\n", what); } } while (0)

static int peer;
static uint8_t msgs[1 << 16];
static size_t nmsgs;
/* the messages sent since the last call */
static void drain(void)
{
    ssize_t r;
    nmsgs = 0;
    while ((r = recv(peer, msgs + nmsgs, sizeof msgs - nmsgs, MSG_DONTWAIT)) > 0) nmsgs += (size_t)r;
}
/* the k-th message of that type among them (payload, its length in *len), NULL when none */
static const uint32_t *got(uint32_t type, int k, uint32_t *len)
{
    for (size_t i = 0; i + 8 <= nmsgs;) {
        uint32_t t, l;
        memcpy(&t, msgs + i, 4); memcpy(&l, msgs + i + 4, 4);
        if (t == type && k-- == 0) { if (len) *len = l; return (const uint32_t *)(msgs + i + 8); }
        i += 8 + l;
    }
    return NULL;
}
static int count(uint32_t type) { int n = 0; while (got(type, n, NULL)) n++; return n; }
static int state_is(int k, uint32_t mode, uint32_t layout)
{
    uint32_t l = 0;
    const uint32_t *s = got(X_STATE, k, &l);
    return s && l == 16 && s[0] == mode && s[3] == layout;
}
static int error_is(const char *text)
{
    uint32_t l = 0;
    const uint32_t *e = got(E_ERROR, 0, &l);
    return e && l == strlen(text) && !memcmp(e, text, l);
}

static client *connect_app(const char *name)
{
    int sv[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    client *c = calloc(1, sizeof *c);
    c->fd = sv[0]; c->slot = 0; c->xf.s = 1; c->es = EGL_NO_SURFACE; c->mode = MODE_LAYER; c->uid = 0; c->g.name = c->app;
    clients[0] = c;
    peer = sv[1];
    uint8_t h[96];
    size_t n = (size_t)snprintf((char *)h, sizeof h, "%s", name) + 1;
    n += (size_t)snprintf((char *)h + n, sizeof h - n, "proto=mgu-render/1");
    hello(c, h, (uint32_t)n);
    return c;
}
static void drop_app(client *c)
{
    clients[0] = NULL;
    if (embed_owner == c) embed_owner = NULL;
    close(c->fd); close(peer);
    free(c->out);
    free(c);
}

static char marker[] = "/tmp/mgu-layouts-XXXXXX";
/* the marker's text, written as mgu-render-hmi.sh writes it (a new file renamed over it); loaded: before the HMI
   started (it loaded those templates), else now (an HMI that did not) */
static void write_marker(const char *text, int loaded)
{
    char tmp[64];
    snprintf(tmp, sizeof tmp, "%s.tmp", marker);
    FILE *f = fopen(tmp, "w");
    assert(f);
    fputs(text, f);
    fclose(f);
    if (loaded) {
        struct timespec old[2] = { { 1, 0 }, { 1, 0 } };
        assert(utimensat(AT_FDCWD, tmp, old, 0) == 0);
    } else {
        struct timespec later[2] = { { time(NULL) + 5, 0 }, { time(NULL) + 5, 0 } };
        assert(utimensat(AT_FDCWD, tmp, later, 0) == 0);
    }
    assert(rename(tmp, marker) == 0);
}

/* mgu-render 0.7.0's templates (its marker), and with wide-noback-tall's */
#define ALL3 "page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw\n" \
             "wide 0x501 0 88 1920 632 LT_State_A4A_StockExchange.pbw\n" \
             "wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw\n"
#define ALL ALL3 "wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw\n"
#define PAGE "page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw\n"

/* X_READY: 27 words; the first 22 as mgu-render 0.7.0 sends them (word 13: the layouts it knows), then every layout
   and wide-noback-tall's box */
static int ready_is(uint32_t modes, uint32_t layouts, const int page[4], const int wide[4], const int noback[4],
                    const int tall[4])
{
    uint32_t l = 0;
    const uint32_t *x = got(X_READY, 0, &l);
    if (!x || l != 27 * 4 || x[0] != 1 || x[1] != modes || x[13] != (layouts & 7) || x[22] != layouts ||
        (x[2] & ~0x3ffu) || x[11] != GFX_PIXMAP_SIDE)
        return 0;
    for (int k = 0; k < 4; k++)
        if ((int)x[3 + k] != page[k] || (int)x[14 + k] != wide[k] || (int)x[18 + k] != noback[k] ||
            (int)x[23 + k] != tall[k])
            return 0;
    return 1;
}

/* the app drawn: shown with a frame */
static void shows(client *c)
{
    c->visible = 1; c->frame_words = 1; c->show_seq = ++show_counter; c->placed = 1;
    update_all();
    c->frames_shown = 1;
    send_state(c);
}

int main(void)
{
    static const int page[4] = { 104, 88, 1796, 632 }, wide[4] = { 0, 88, 1920, 632 }, tall[4] = { 0, 76, 1920, 644 },
                     none[4] = { 0 };
    int fd = mkstemp(marker);
    assert(fd >= 0);
    close(fd);
    cfg_defaults(&cfg);
    cfg.embed = 1;
    cfg.controller_lib[0] = 0;
    strcpy(cfg.hmi_process, "layouts-hmi");
    strcpy(cfg.embed_marker, marker);
    assert(prctl(PR_SET_NAME, "layouts-hmi") == 0);
    pages_parse(NULL, cfg.embed_surface_id, cfg.embed_area, pages);
    st_id = 0x500; st_w = 1796; st_h = 632;

    /* X_READY */
    write_marker(ALL, 1);
    client *c = connect_app("a");
    drain();
    CHECK(ready_is(3, 15, page, wide, wide, tall), "X_READY: every layout the HMI loaded, each box; word 13 as 0.7.0's");
    drop_app(c);
    write_marker(ALL3, 1);
    c = connect_app("a");
    drain();
    CHECK(ready_is(3, 7, page, wide, wide, none), "X_READY: 0.7.0's templates: its 22 words, then 7 and no tall box");
    drop_app(c);
    write_marker(PAGE "wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw\n", 1);
    c = connect_app("a");
    drain();
    CHECK(ready_is(3, 9, page, none, none, tall), "X_READY: the page layout and wide-noback-tall: word 13 1, word 22 9");
    drop_app(c);
    write_marker(PAGE, 1);
    c = connect_app("a");
    drain();
    CHECK(ready_is(3, 1, page, none, none, none), "X_READY: the page layout alone, no wide box");
    drop_app(c);
    write_marker("", 1);
    c = connect_app("a");
    drain();
    CHECK(ready_is(3, 1, page, none, none, none), "X_READY: an empty marker (an older mgu-render-hmi.sh): the page layout, the conf's box");
    drop_app(c);
    unlink(marker);
    c = connect_app("a");
    drain();
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: no marker (no templates, iDrive 8): no embed, no layout");
    drop_app(c);
    write_marker(ALL, 1);
    cfg.embed = 0;
    c = connect_app("a");
    drain();
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: embed off: no layout");
    drop_app(c);
    cfg.embed = 1;
    st_connected = 0;
    c = connect_app("a");
    drain();
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: the compositor not connected: no layout");
    drop_app(c);
    st_connected = 1;

    /* X_MODE and X_STATE */
    c = connect_app("a");
    drain();
    uint32_t mode[2] = { MODE_EMBED, LAYOUT_WIDE };
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    shows(c);
    drain();
    CHECK(c->mode == MODE_EMBED && c->layout == LAYOUT_WIDE && embed_owner == c && st_id == 0x501 && st_w == 1920 &&
          st_h == 632, "X_MODE 2 1: the wide layout, its surface and size asked of embed.c");
    CHECK(state_is(count(X_STATE) - 1, MODE_EMBED, LAYOUT_WIDE), "X_STATE: embed, the wide layout");
    float bx, by;
    origin(c, &bx, &by);
    CHECK(bx == 0 && by == 88, "the app's origin: the wide box's");
    c->nclaim = 1; c->claim[0][0] = 0; c->claim[0][1] = 0; c->claim[0][2] = 50; c->claim[0][3] = 50;
    CHECK(touch_owner_at(10, 100, 1) == 0 && touch_owner_at(10, 50, 1) < 0, "touch: in the wide box from x 0, not above it");

    int wants = st_wants;
    mode[1] = LAYOUT_WIDE_NOBACK;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(c->layout == LAYOUT_WIDE_NOBACK && embed_owner == c && st_wants == wants && st_id == 0x501,
          "X_MODE 2 2: wide-noback on the same surface: nothing made again, still shown");
    CHECK(state_is(0, MODE_EMBED, LAYOUT_WIDE_NOBACK) && count(E_TICK) == 1, "X_STATE with the new layout, and a TICK");

    /* wide-noback (632 rows, 0x501) and wide-noback-tall (644, 0x502): one surface and size at a time */
    mode[1] = LAYOUT_WIDE_NOBACK_TALL;
    c->dirty = 0;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(c->layout == LAYOUT_WIDE_NOBACK_TALL && embed_owner == c && st_wants == wants + 1 && st_id == 0x502 &&
          st_w == 1920 && st_h == 644 && c->dirty, "X_MODE 2 3: wide-noback-tall, its own surface and size, the frame drawn again");
    CHECK(state_is(0, MODE_EMBED, LAYOUT_WIDE_NOBACK_TALL) && count(E_TICK) == 1, "X_STATE: wide-noback-tall (3), and a TICK");
    origin(c, &bx, &by);
    CHECK(bx == 0 && by == 76, "the app's origin: the tall box's, row 76");
    CHECK(touch_owner_at(10, 78, 1) == 0 && touch_owner_at(10, 75, 1) < 0 && touch_owner_at(10, 125, 1) == 0 &&
          touch_owner_at(10, 127, 1) < 0, "touch: in the tall box from row 76, the claim from its top");
    mode[1] = LAYOUT_WIDE_NOBACK;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(c->layout == LAYOUT_WIDE_NOBACK && embed_owner == c && st_wants == wants + 2 && st_id == 0x501 &&
          st_h == 632 && state_is(0, MODE_EMBED, LAYOUT_WIDE_NOBACK), "back to wide-noback: its surface and size again");
    wants = st_wants;

    handle(c, X_MODE, (const uint8_t *)mode, 4);
    drain();
    CHECK(c->layout == LAYOUT_PAGE && embed_owner == c && st_id == 0x500 && st_w == 1796 && st_wants == wants + 1 &&
          c->dirty, "X_MODE 2 (one word, as older clients send): the page layout, its surface again, the frame drawn again");
    CHECK(state_is(0, MODE_EMBED, LAYOUT_PAGE) && count(E_TICK) == 1, "X_STATE: the page layout, and a TICK");
    origin(c, &bx, &by);
    CHECK(bx == 104 && by == 88 && touch_owner_at(50, 100, 1) < 0, "the page box's origin, nothing claimed left of it");

    handle(c, X_MODE, (const uint8_t *)mode, 4);
    drain();
    CHECK(nmsgs == 0, "the same mode and layout again: nothing sent");

    mode[1] = 9;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(error_is("embed: no such layout") && state_is(0, MODE_EMBED, LAYOUT_PAGE) && c->layout == LAYOUT_PAGE,
          "an unknown layout: ERROR, X_STATE as it is, nothing changed");
    mode[1] = LAYOUTS;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(error_is("embed: no such layout") && c->layout == LAYOUT_PAGE, "the layout after wide-noback-tall: no such layout");

    write_marker(PAGE, 1);
    template_loaded();
    mode[1] = LAYOUT_WIDE;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(error_is("embed: the wide layout is not available (its page template is not loaded)") &&
          state_is(0, MODE_EMBED, LAYOUT_PAGE) && c->layout == LAYOUT_PAGE && st_id == 0x500,
          "a layout the HMI did not load: ERROR, X_STATE as it is, nothing changed");
    write_marker(ALL3, 1);
    template_loaded();
    mode[1] = LAYOUT_WIDE_NOBACK_TALL;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(error_is("embed: the wide-noback-tall layout is not available (its page template is not loaded)") &&
          state_is(0, MODE_EMBED, LAYOUT_PAGE) && c->layout == LAYOUT_PAGE && st_id == 0x500,
          "wide-noback-tall where the HMI loaded 0.7.0's templates: ERROR, X_STATE as it is, nothing changed");
    write_marker(PAGE, 1);
    template_loaded();
    mode[1] = LAYOUT_WIDE;
    uint32_t layer = MODE_LAYER;
    handle(c, X_MODE, (const uint8_t *)&layer, 4);
    drain();
    CHECK(c->mode == MODE_LAYER && state_is(0, MODE_LAYER, LAYOUT_PAGE) && embed_owner == NULL,
          "layer mode: X_STATE layout word 0, out of the HMI's box");
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(c->mode == MODE_LAYER && error_is("embed: the wide layout is not available (its page template is not loaded)") &&
          state_is(0, MODE_LAYER, LAYOUT_PAGE), "from layer, a layout not loaded: refused, still a layer");

    /* the templates published only for an HMI that loaded them */
    write_marker(ALL, 1);
    template_loaded();
    mode[1] = LAYOUT_WIDE;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    shows(c);
    drain();
    CHECK(embed_owner == c && c->layout == LAYOUT_WIDE && st_id == 0x501, "the wide layout again once the HMI loaded it");
    write_marker(PAGE, 0);
    update_all();
    drain();
    CHECK(!template_loaded() && embed_owner == c && st_id == 0x501 && pages[LAYOUT_WIDE].on,
          "a marker the HMI started before: not loaded, the templates kept, the shown app keeps its box");
    CHECK(got(X_STATE, 0, NULL) == NULL, "nothing changes for the shown app");
    write_marker(PAGE, 1);
    embed_changed();
    drain();
    CHECK(!pages[LAYOUT_WIDE].on && embed_owner == NULL && st_id == 0x500 && state_is(0, MODE_EMBED, LAYOUT_WIDE),
          "an HMI run without the wide templates: the wide app not drawn, the page surface asked for");

    /* the compositor gone and back */
    write_marker(ALL, 1);
    template_loaded();
    update_all();
    CHECK(embed_owner == c && st_id == 0x501, "drawn again once the HMI has the wide template");
    st_connected = 0;
    embed_changed();
    CHECK(embed_owner == NULL, "the compositor gone: not drawn");
    st_connected = 1;
    embed_open();
    CHECK(st_id == 0x501 && st_w == 1920, "connecting again: for the shown app's layout");
    embed_changed();
    CHECK(embed_owner == c, "connected: drawn");
    int before = st_wants;
    drop_app(c);
    update_all();
    CHECK(st_id == 0x501 && st_w == 1920 && st_wants == before,
          "no app shown: the last layout's surface and size kept, nothing made again");
    write_marker(PAGE, 1);
    template_loaded();
    update_all();
    CHECK(st_id == 0x500 && st_w == 1796, "no app shown and the wide template gone: the page layout's");

    unlink(marker);
    printf("test_layouts: %d checks pass\n", pass);
    return fails != 0;
}
