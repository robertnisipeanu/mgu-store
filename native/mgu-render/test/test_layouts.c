/* main.c's embed layouts with embed.c stood in for (its connection and surface as these stubs say) and the test
 * process as the HMI: what X_READY offers (its first 22 words as mgu-render 0.7.0's), X_MODE's layouts granted,
 * switched and refused, X_STATE with the layout,
 * the surface and size asked of embed.c for the app shown, and the marker's templates published only once the HMI
 * started after it (an existing app's box kept while a marker the HMI did not load is there). Also when a yield
 * surface hides the layer apps. */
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

static client *socket_app(void)
{
    int sv[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
    client *c = calloc(1, sizeof *c);
    c->fd = sv[0]; c->slot = 0; c->xf.s = 1; c->es = EGL_NO_SURFACE; c->mode = MODE_LAYER; c->uid = 0; c->g.name = c->app;
    clients[0] = c;
    peer = sv[1];
    return c;
}
static client *connect_app(const char *name)
{
    client *c = socket_app();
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
    free(c->in);
    free(c->out);
    free(c);
}

static void test_framing(void)
{
    client *c = socket_app();
    uint8_t hello[] = "ab\0proto=mgu-render/1";
    uint32_t head[] = { M_HELLO, sizeof hello - 1 }, fps[] = { MI_FPS, 4, 25 };
    uint8_t batch[sizeof head + sizeof hello - 1 + sizeof fps], copy[sizeof batch];
    memcpy(batch, head, sizeof head);
    memcpy(batch + sizeof head, hello, sizeof hello - 1);
    memcpy(batch + sizeof batch - sizeof fps, fps, sizeof fps);
    c->rec = tmpfile();
    assert(c->rec);
    assert(write(peer, batch, sizeof batch) == sizeof batch);
    CHECK(client_read(c) == 0 && c->dialect == DIALECT_NATIVE && c->min_us == 40000 && !c->inlen,
          "HELLO and unaligned FPS in one read");
    rewind(c->rec);
    CHECK(fread(copy, 1, sizeof copy, c->rec) == sizeof copy && !memcmp(copy, batch, sizeof copy), "record the exact bytes");
    fclose(c->rec);
    drop_app(c);

    c = socket_app();
    uint8_t dbr[DBR_HEADER + DBR_HELLO_SIZE + DBR_HEADER + 1] = { 0 };
    dbr_put_header(dbr, DBR_HELLO, DBR_HELLO_SIZE, 0);
    uint16_t params[] = { DBR_VERSION, DBR_FMT_INDEX8, 1, 1 };
    memcpy(dbr + DBR_HEADER, params, sizeof params);
    dbr_put_header(dbr + DBR_HEADER + DBR_HELLO_SIZE, DBR_FRAME, 1, 42);
    dbr[sizeof dbr - 1] = 77;
    assert(write(peer, dbr, 3) == 3);
    CHECK(client_read(c) == 0 && !c->started, "wait for the rest of the magic");
    assert(write(peer, dbr + 3, sizeof dbr - 4) == sizeof dbr - 4);
    CHECK(client_read(c) == 0 && c->dialect == DIALECT_DBR && c->inlen == DBR_HEADER && !c->dbr.pending,
          "DBR HELLO followed by a partial frame");
    assert(write(peer, dbr + sizeof dbr - 1, 1) == 1);
    CHECK(client_read(c) == 0 && !c->inlen && c->dbr.pending_seq == 42 && c->dbr.px && c->dbr.px[0] == 77,
          "completed DBR frame keeps its sequence and pixels");
    dbr[0] = 0;
    assert(write(peer, dbr, DBR_HEADER) == DBR_HEADER);
    CHECK(client_read(c) < 0, "bad magic in a later DBR header");
    free(c->dbr.px);
    free(c->frame);
    drop_app(c);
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
    client *c = connect_app("a");
    drain();
    drop_app(c);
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

static void test_displays(void)
{
    write_marker(ALL, 1);
    o_mode((void *)1, NULL, WL_OUTPUT_MODE_CURRENT, 1440, 540, 60000);
    client *c = connect_app("retrofit");
    drain();
    const uint32_t *ready = got(E_READY, 0, NULL), *x = got(X_READY, 0, NULL);
    CHECK(ready && ready[1] == 1920 && ready[2] == 720 && x && x[1] == 1 && x[7] == 108 && x[8] == 82 &&
          x[9] == 1790 && x[10] == 638, "smaller output alone: layer with the design-size screen and app area");
    c->x = 108; c->y = 82; c->w = 1790; c->h = 638;
    struct rect r = destination(c);
    CHECK(r.x == 81 && r.y == 62 && r.w == 1343 && r.h == 478, "layer: rounded edges, flush with the output bottom");
    o_mode((void *)1, NULL, WL_OUTPUT_MODE_CURRENT, 1280, 480, 60000);
    r = destination(c);
    CHECK(r.x == 72 && r.y == 55 && r.w == 1193 && r.h == 425, "1280x480: the app keeps its margins");
    cfg.app_area[2] = 1000;
    c->w = 1000;
    r = destination(c);
    CHECK(r.x == 108 && r.w == 1000, "an explicit layer area stays in output pixels");
    cfg.app_area[2] = 0;
    c->w = 1790;

    o_mode((void *)1, NULL, WL_OUTPUT_MODE_CURRENT, 1920, 720, 60000);
    struct candidate p = {0};
    hmi_dst(&p, NULL, 240, 90, 1440, 540);
    hmi_config(&p, NULL, 1920, 720);
    CHECK(destination(c).x == 108, "a surface that has not identified itself cannot move an app");
    hmi_stats(&p, NULL, 0, 0, 0, 1, "/usr/bin/layouts-hmi");
    hmi_dst(&p, NULL, 0, 0, 0, 0);
    r = destination(c);
    CHECK(r.x == 321 && r.y == 152 && r.w == 1343 && r.h == 478, "HMI inset on a stock output, through a transient empty event");
    c->visible = c->frames_shown = c->nclaim = 1;
    c->claim[0][2] = 1790; c->claim[0][3] = 638;
    c->cl = (struct ivi_controller_layer *)1;  /* shown, no compositor requests */
    CHECK(touch_owner_at(321, 152, 1) == 0 && touch_owner_at(1663, 629, 1) == 0 &&
          touch_owner_at(320, 152, 1) < 0 && touch_owner_at(321, 151, 1) < 0 && touch_owner_at(1664, 629, 1) < 0 &&
          touch_owner_at(1663, 630, 1) < 0, "layer: first and last pixels, excluding the margins");
    c->cl = NULL;
    c->xf.s = 2; c->xf.ox = 10; c->xf.oy = 4;
    touch_send(0, 2, 396, 182);
    c->fingers = 1;
    touch_finger(0, 2, 7, 396, 182);
    drain();
    const uint32_t *t = got(EI_TOUCH, 0, NULL), *f = got(X_FINGER, 0, NULL);
    float tx = 0, ty = 0;
    if (t) { memcpy(&tx, t + 1, 4); memcpy(&ty, t + 2, 4); }
    CHECK(t && f && f[1] == 7 && t[1] == f[2] && t[2] == f[3] && fabsf(tx - 45) < 0.1 && fabsf(ty - 18) < 0.1,
          "touch and finger invert the layer destination, then the app's scale and offsets");
    drop_app(c);

    c = connect_app("in-page");
    drain();
    x = got(X_READY, 0, NULL);
    CHECK(x && x[1] == 3 && x[3] == 104 && x[4] == 88 && x[5] == 1796 && x[6] == 632, "full HMI buffer: original embed box");
    set_mode(c, MODE_EMBED, LAYOUT_PAGE);
    shows(c);
    c->nclaim = 1; c->claim[0][2] = 100; c->claim[0][3] = 100;
    CHECK(touch_owner_at(318, 156, 1) == 0 && touch_owner_at(317, 156, 1) < 0 &&
          touch_owner_at(392, 230, 1) == 0 && touch_owner_at(393, 231, 1) < 0, "embed: claim follows the scaled page in its inset");
    drop_app(c);
    update_all();
    hmi_config(&p, NULL, 1440, 540);
    CHECK(!embed_available(), "small HMI buffer: a fixed-size template would clip");
    centre = NULL;
    o_mode((void *)1, NULL, WL_OUTPUT_MODE_CURRENT, 2880, 960, 60000);
    c = connect_app("id8");
    drain();
    ready = got(E_READY, 0, NULL); x = got(X_READY, 0, NULL);
    CHECK(ready && ready[1] == 2880 && ready[2] == 960 && x && x[7] == 0 && x[8] == 76 && x[9] == 2880 && x[10] == 764,
          "iDrive 8 keeps the title and climate strips");

    c->nclaim = 1;
    c->uid = 12205;
    CHECK(close_on_hmi_touch(c, 812, 894), "a layer without a foreground gate closes on the climate bar");
    strcpy(cfg.foreground_gate, "gate");
    CHECK(!close_on_hmi_touch(c, 0, 840) && !close_on_hmi_touch(c, 2879, 959),
          "the climate bar leaves a native layer to the foreground gate");
    CHECK(close_on_hmi_touch(c, 140, 38) && close_on_hmi_touch(c, 812, 839),
          "Home and unclaimed content dismiss the layer");
    CHECK(close_on_hmi_touch(c, 2880, 894) && close_on_hmi_touch(c, 812, 960),
          "off-screen coordinates do not count as climate controls");
    c->dialect = DIALECT_ITERIO;
    CHECK(close_on_hmi_touch(c, 1440, 895), "a legacy layer closes even with a foreground gate");
    c->dialect = DIALECT_NATIVE;
    c->uid = 0;
    CHECK(close_on_hmi_touch(c, 1440, 895), "root layers bypass the foreground gate");
    c->uid = 12205;
    o_mode((void *)1, NULL, WL_OUTPUT_MODE_CURRENT, 1920, 720, 60000);
    CHECK(close_on_hmi_touch(c, 812, 719) && close_on_hmi_touch(c, 812, 894), "iDrive 7 has no climate bar");
    cfg.foreground_gate[0] = 0;
    drop_app(c);
}

static int layer_shown(client *c)
{
    c->cl = (struct ivi_controller_layer *)1;  /* only while no compositor requests are made */
    int on = shown(c);
    c->cl = NULL;
    return on;
}

static void test_yield(void)
{
    static const struct { int w, h; const char *app; int exempt; } cases[] = {
        { 1920, 720, "app", 0 }, { 1920, 720, "overlay", 0 },
        { 2880, 960, "app", 0 }, { 2880, 960, "overlay", 1 }
    };
    int w = screen_w, h = screen_h;
    strcpy(cfg.overlay_apps, "overlay");
    nyield = 2;
    yield[0].id = 0x198; yield[1].id = 0x197;
    for (size_t i = 0; i < sizeof cases / sizeof cases[0]; i++) {
        screen_w = cases[i].w; screen_h = cases[i].h;
        client *c = connect_app(cases[i].app);
        c->visible = c->frames_shown = 1;
        y_visibility((void *)0, NULL, 1);
        CHECK(!yielding && layer_shown(c), "a yield surface visible with no buffer: layer apps stay");
        y_config((void *)0, NULL, 1280, 480);
        CHECK(yielding && layer_shown(c) == cases[i].exempt, "its buffer arrives: only an iDrive 8 overlay stays visible");
        y_visibility((void *)1, NULL, 1);
        CHECK(yielding && layer_shown(c) == cases[i].exempt, "another one visible with no buffer: still yielding");
        y_config((void *)0, NULL, 0, 0);
        CHECK(!yielding && layer_shown(c), "the buffer gone: they show");
        y_visibility((void *)0, NULL, 0);
        y_config((void *)0, NULL, 1280, 480);
        CHECK(!yielding && layer_shown(c), "a buffer on a hidden surface: they stay");
        y_config((void *)0, NULL, 0, 0);
        y_visibility((void *)1, NULL, 0);
        drop_app(c);
    }
    nyield = 0;
    cfg.overlay_apps[0] = 0;
    screen_w = w; screen_h = h;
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
    test_framing();
    CHECK(ready_is(3, 15, page, wide, wide, tall), "X_READY: every layout the HMI loaded, each box; word 13 as 0.7.0's");
    write_marker(ALL3, 1);
    CHECK(ready_is(3, 7, page, wide, wide, none), "X_READY: 0.7.0's templates: its 22 words, then 7 and no tall box");
    write_marker(PAGE "wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw\n", 1);
    CHECK(ready_is(3, 9, page, none, none, tall), "X_READY: the page layout and wide-noback-tall: word 13 1, word 22 9");
    write_marker(PAGE, 1);
    CHECK(ready_is(3, 1, page, none, none, none), "X_READY: the page layout alone, no wide box");
    write_marker("", 1);
    CHECK(ready_is(3, 1, page, none, none, none), "X_READY: an empty marker (an older mgu-render-hmi.sh): the page layout, the conf's box");
    test_displays();
    unlink(marker);
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: no marker (no templates, iDrive 8): no embed, no layout");
    write_marker(ALL, 1);
    cfg.embed = 0;
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: embed off: no layout");
    cfg.embed = 1;
    st_connected = 0;
    CHECK(ready_is(1, 0, none, none, none, none), "X_READY: the compositor not connected: no layout");
    st_connected = 1;

    /* X_MODE and X_STATE */
    client *c = connect_app("a");
    drain();
    uint32_t mode[2] = { MODE_EMBED, LAYOUT_WIDE };
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    shows(c);
    drain();
    CHECK(c->mode == MODE_EMBED && c->layout == LAYOUT_WIDE && embed_owner == c && st_id == 0x501 && st_w == 1920 &&
          st_h == 632, "X_MODE 2 1: the wide layout, its surface and size asked of embed.c");
    CHECK(state_is(count(X_STATE) - 1, MODE_EMBED, LAYOUT_WIDE), "X_STATE: embed, the wide layout");
    struct rect dest;
    dest = destination(c);
    CHECK(dest.x == 0 && dest.y == 88, "the app's origin: the wide box's");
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
    dest = destination(c);
    CHECK(dest.x == 0 && dest.y == 76, "the app's origin: the tall box's, row 76");
    CHECK(touch_owner_at(10, 78, 1) == 0 && touch_owner_at(10, 75, 1) < 0 && touch_owner_at(10, 125, 1) == 0 &&
          touch_owner_at(10, 127, 1) < 0, "touch: in the tall box from row 76, the claim from its top");
    mode[1] = LAYOUT_WIDE_NOBACK;
    handle(c, X_MODE, (const uint8_t *)mode, 8);
    drain();
    CHECK(c->layout == LAYOUT_WIDE_NOBACK && embed_owner == c && st_wants == wants + 2 && st_id == 0x501 &&
          st_h == 632 && state_is(0, MODE_EMBED, LAYOUT_WIDE_NOBACK), "back to wide-noback: its surface and size again");
    wants = st_wants;

    c->dirty = 0;
    handle(c, X_MODE, (const uint8_t *)mode, 4);
    drain();
    CHECK(c->layout == LAYOUT_PAGE && embed_owner == c && st_id == 0x500 && st_w == 1796 && st_wants == wants + 1 &&
          c->dirty, "X_MODE 2 (one word, as older clients send): the page layout, its surface again, the frame drawn again");
    CHECK(state_is(0, MODE_EMBED, LAYOUT_PAGE) && count(E_TICK) == 1, "X_STATE: the page layout, and a TICK");
    dest = destination(c);
    CHECK(dest.x == 104 && dest.y == 88 && touch_owner_at(50, 100, 1) < 0, "the page box's origin, nothing claimed left of it");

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
    st_id = st_w = st_h = 0;
    embed_changed();
    CHECK(embed_owner == NULL, "the compositor gone: not drawn");
    st_connected = 1;
    embed_open();
    CHECK(st_id == 0x501 && st_w == 1920 && st_h == 632, "connecting again: for the shown app's layout");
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

    test_yield();
    unlink(marker);
    printf("test_layouts: %d checks pass\n", pass);
    return fails != 0;
}
