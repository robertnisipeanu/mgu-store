/* The pools all apps share (glyph atlases, ramp rows, images, cached layers) on Mesa EGL. The app on screen gets
 * everything it sends whatever other apps hold: the apps ranked lowest below it have all they hold freed and are
 * marked dropped; an app whose pixels exist nowhere else is never freed. What the app on screen draws is compared over
 * whole 64x64 regions of patterned content at several places of each texture.
 */
#include <EGL/egl.h>
#include <GLES2/gl2.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "gfx.h"
#include "pools.h"
#include "proto.h"

static int fails;
#define CHECK(c, msg) do { printf("%s %s\n", (c) ? "ok" : (fails++, "FAIL"), msg); } while (0)
static uint32_t fp(float f) { uint32_t n; memcpy(&n, &f, sizeof n); return n; }
#define S 64                                              /* the frame: S x S */
#define P GFX_PROTECTED
#define MiB (1u << 20)

static uint8_t pa(int x, int y, int seed) { return (uint8_t)(x * 7 + y * 13 + seed * 31 + ((x * y) >> 3)); }
static void prgba(uint8_t *o, int x, int y, int seed) { o[0] = (uint8_t)(x + seed * 17); o[1] = (uint8_t)(y * 3 + seed); o[2] = (uint8_t)(x ^ y); o[3] = 255; }
static uint8_t *alpha_pat(int w, int h, int seed) {
    uint8_t *b = malloc((size_t)w * h);
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) b[(size_t)y * w + x] = pa(x, y, seed);
    return b;
}
static uint8_t *rgba_pat(int w, int h, int seed) {
    uint8_t *b = malloc((size_t)w * h * 4);
    for (int y = 0; y < h; y++) for (int x = 0; x < w; x++) prgba(b + ((size_t)y * w + x) * 4, x, y, seed);
    return b;
}
static int atlas(gfx_client *c, uint32_t id, int w, int h, int seed) { uint8_t *a = alpha_pat(w, h, seed); int r = gfx_atlas(c, id, w, h, a); free(a); return r; }
static int picture(gfx_client *c, uint32_t id, int seed) { uint8_t *b = rgba_pat(1024, 1024, seed); int r = gfx_image_def(c, id, 1024, 1024, b); free(b); return r; }

static uint8_t px[S * S * 4];
static void draw(gfx_client *c, const uint32_t *cmd, size_t n) {
    gfx_xf xf = { 1, 0, 0 };
    gfx_draw(c, &xf, S, S, cmd, n, GFX_CLEAR);
    glReadPixels(0, 0, S, S, GL_RGBA, GL_UNSIGNED_BYTE, px);
}
static const uint8_t *at(int x, int y) { return px + ((size_t)(S - 1 - y) * S + x) * 4; }    /* logical y down */

/* atlas id's region (ax, ay) drawn 1:1 over the frame: its alpha in the red channel, compared with seed's pattern */
static int atlas_is(gfx_client *c, uint32_t id, int ax, int ay, int seed) {
    uint32_t f[] = { OP_GLYPHS, id, 0xffffffffu, 1, fp(0), fp(0), fp(S), fp(S), fp(ax), fp(ay), fp(ax + S), fp(ay + S) };
    draw(c, f, 12);
    for (int y = 0; y < S; y++) for (int x = 0; x < S; x++) if (at(x, y)[0] != pa(ax + x, ay + y, seed)) return 0;
    return 1;
}
static int atlas_whole(gfx_client *c, uint32_t id, int w, int h, int seed) {
    return atlas_is(c, id, 0, 0, seed) && atlas_is(c, id, w - S, h - S, seed) && atlas_is(c, id, (w - S) / 2, (h - S) / 2 + 1, seed) &&
           atlas_is(c, id, 0, h - S, seed) && atlas_is(c, id, w - S, 0, seed);
}
/* image id's region (ix, iy) drawn 1:1 (native layout; upstream: id ver x y w h), compared with seed's pattern */
static int image_region(gfx_client *c, uint32_t id, int w, int h, int ix, int iy, int seed) {
    uint32_t f[7];
    if (c->upstream_ops) { uint32_t u[] = { OP_IMAGE, id, 0, fp(-ix), fp(-iy), fp(w), fp(h) }; memcpy(f, u, sizeof f); }
    else { uint32_t u[] = { OP_IMAGE, fp(-ix), fp(-iy), fp(w), fp(h), fp(0), id }; memcpy(f, u, sizeof f); }
    draw(c, f, 7);
    uint8_t e[4];
    for (int y = 0; y < S; y++) for (int x = 0; x < S; x++) {
        prgba(e, ix + x, iy + y, seed);
        const uint8_t *p = at(x, y);
        if (abs(p[0] - e[0]) > 1 || abs(p[1] - e[1]) > 1 || abs(p[2] - e[2]) > 1) return 0;
    }
    return 1;
}
static int image_whole(gfx_client *c, uint32_t id, int w, int h, int seed) {
    return image_region(c, id, w, h, 0, 0, seed) && image_region(c, id, w, h, w - S, h - S, seed) &&
           image_region(c, id, w, h, (w - S) / 2, (h - S) / 2 + 1, seed);
}
/* ramp id drawn over the frame: its one colour at the centre */
static int ramp_is(gfx_client *c, uint32_t id, uint32_t col) {
    uint32_t f[] = { OP_RAMPRECT, fp(0), fp(0), fp(S), fp(S), fp(0), id, fp(0), fp(S) };
    draw(c, f, 9);
    const uint8_t *p = at(S / 2, S / 2);
    return p[0] == col >> 24 && p[1] == ((col >> 16) & 255) && p[2] == ((col >> 8) & 255);
}

/* apps as main.c keeps them for the pools: on screen (the gate's say), ranked by pools.c each pass and before the
   pools free anything; sim_pass disconnects (connects anew) what pools_recover says, and counts them */
static gfx_client sim_g[3];
static struct pools_app sim_a[3], *sim_v[3] = { &sim_a[0], &sim_a[1], &sim_a[2] };
static struct pools sim_p;
static int sim_on[3];
static uint64_t sim_now = 1000000000ull;
static void sim_refresh(void) {
    for (int i = 0; i < 3; i++) { sim_a[i].known = 1; sim_a[i].gate = 1; sim_a[i].in_front = sim_on[i]; }
    pools_refresh(&sim_p, sim_v, 3, sim_now);
}
static void sim_connect(int i) { pools_connect(&sim_p, &sim_a[i], &sim_g[i]); gfx_rank_hook(sim_refresh); }
static int sim_pass(void) {
    int n = 0;
    sim_now += 100000;
    sim_refresh();
    for (int i = 0; i < 3; i++)
        if (pools_recover(&sim_p, sim_v, 3, i, sim_now)) {
            char app[8]; snprintf(app, sizeof app, "app%d", i);
            pools_left(&sim_p, &sim_a[i], 0, app, sim_now);
            gfx_client_free(&sim_g[i]);                   /* it connects anew */
            pools_connect(&sim_p, &sim_a[i], &sim_g[i]);
            pools_hello(&sim_p, &sim_a[i], 0, app, sim_now);
            n++;
        }
    sim_refresh();
    return n;
}

int main(void) {
    EGLDisplay d = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLint ca[] = { EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT, EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8,
                    EGL_BLUE_SIZE, 8, EGL_NONE }, n;
    EGLint xa[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE }, pa_[] = { EGL_WIDTH, S, EGL_HEIGHT, S, EGL_NONE };
    EGLConfig cfg;
    if (!eglInitialize(d, NULL, NULL) || !eglChooseConfig(d, ca, &cfg, 1, &n) || n < 1) return 1;
    eglBindAPI(EGL_OPENGL_ES_API);
    EGLContext ctx = eglCreateContext(d, cfg, EGL_NO_CONTEXT, xa);
    EGLSurface pb = eglCreatePbufferSurface(d, cfg, pa_);
    if (!eglMakeCurrent(d, pb, pb, ctx) || gfx_init() < 0) return 1;
    int good;

    /* --- apps in the background fill the fonts (64 MiB), the ramp rows (256) and the images
       (96 MiB) before the app on screen sends its own: it gets all of them, and they draw whole. The background apps
       seen least recently go first, and only as many as it needs */
    gfx_client fo[2], ra[4], im[3], app = {0};
    memset(fo, 0, sizeof fo); memset(ra, 0, sizeof ra); memset(im, 0, sizeof im);
    good = 1;
    for (int i = 0; i < 2; i++) fo[i].rank = 10 + (uint64_t)i;
    for (int i = 0; i < 4; i++) ra[i].rank = 20 + (uint64_t)i;
    for (int i = 0; i < 3; i++) im[i].rank = 30 + (uint64_t)i;
    for (int i = 0; i < 16; i++) good &= !atlas(&fo[i / 8], 100 + (uint32_t)i, 1024, 4096, 100 + i);
    uint32_t grey = 0x808080ffu;
    for (int i = 0; i < 256; i++) good &= !gfx_ramp(&ra[i / 64], 1 + (uint32_t)(i % 64), 1, &grey);
    for (int i = 0; i < 24; i++) good &= !picture(&im[i / 8], 1 + (uint32_t)(i % 8), 50 + i);
    int none_dropped = !fo[0].dropped && !fo[1].dropped && !ra[0].dropped && !im[0].dropped;
    app.rank = P + 1;
    uint32_t red = 0xff0000ffu, green = 0x00ff00ffu;
    good &= !atlas(&app, 7, 1024, 1500, 7) && !atlas(&app, 8, 1024, 1500, 8);
    good &= !gfx_ramp(&app, 1, 1, &red) && !gfx_ramp(&app, 2, 1, &green);
    for (int i = 0; i < 4; i++) good &= !picture(&app, 1 + (uint32_t)i, 10 + i);
    CHECK(good && none_dropped && !app.dropped, "with the pools full the app on screen gets its fonts, ramps and pictures");
    good = atlas_whole(&app, 7, 1024, 1500, 7) && atlas_whole(&app, 8, 1024, 1500, 8) && ramp_is(&app, 1, red) && ramp_is(&app, 2, green);
    for (int i = 0; i < 4; i++) good &= image_whole(&app, 1 + (uint32_t)i, 1024, 1024, 10 + i);
    CHECK(good, "they draw whole");
    CHECK(fo[0].dropped && !fo[1].dropped && ra[0].dropped && !ra[1].dropped && im[0].dropped && !im[1].dropped && !im[2].dropped,
          "only the background apps seen least recently were freed, as many as it needed (each marked dropped)");
    CHECK(fo[0].natlas == 0 && ra[0].nramp == 0 && im[0].images == NULL && im[0].nimage == 0, "a freed app holds nothing");
    /* a dropped app's uploads are ignored: no error, nothing taken */
    good = !picture(&im[0], 1, 1) && !atlas(&fo[0], 200, 16, 16, 1) && !gfx_ramp(&ra[0], 1, 1, &grey);
    CHECK(good && !im[0].images && !fo[0].natlas && !ra[0].nramp, "a dropped app's uploads are ignored until it connects anew");
    /* a background app finds no room: it is marked dropped, nobody else is freed */
    gfx_client late = {0};
    late.rank = 40;
    good = !picture(&late, 1, 1);
    for (int i = 0; i < 6; i++) good &= !picture(&late, 2 + (uint32_t)i, 2 + i);
    CHECK(good && late.dropped && !late.dropped_protected && !im[1].dropped && !im[2].dropped && !app.dropped,
          "a background app that finds no room is marked dropped, and frees nothing");
    gfx_client_free(&late);
    for (int i = 0; i < 2; i++) gfx_client_free(&fo[i]);
    for (int i = 0; i < 4; i++) gfx_client_free(&ra[i]);
    for (int i = 0; i < 3; i++) gfx_client_free(&im[i]);
    gfx_client_free(&app);

    /* --- a font shared with an app that is freed stays for the app on screen */
    gfx_client sh_bg = {0}, sh_fg = {0}, filler = {0};
    sh_bg.rank = 1; filler.rank = 2;
    good = !atlas(&sh_bg, 60, 1024, 4096, 60);
    for (int i = 0; i < 15; i++) good &= !atlas(&filler, 300 + (uint32_t)i, 1024, 4096, 1);
    sh_fg.rank = P + 1;
    good &= !atlas(&sh_fg, 60, 1024, 4096, 60) && !atlas(&sh_fg, 61, 1024, 4096, 61);
    CHECK(good && sh_bg.dropped && atlas_whole(&sh_fg, 60, 1024, 4096, 60) && atlas_whole(&sh_fg, 61, 1024, 4096, 61),
          "a font the app on screen shares with a freed app stays, and its next font finds room");
    gfx_client_free(&sh_bg); gfx_client_free(&sh_fg); gfx_client_free(&filler);

    /* --- two apps on screen that need more than the pools: the later one gets everything; the earlier one is freed
       while protected, and so are its own uploads that find no room below the later one */
    gfx_client x = {0}, y = {0};
    x.rank = P + 1;
    good = 1;
    for (int i = 0; i < 6; i++) good &= !gfx_pixmap_def(&x, 1 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);   /* 96 MiB */
    y.rank = P + 2;
    for (int i = 0; i < 8; i++) good &= !picture(&y, 1 + (uint32_t)i, 20 + i);
    good &= x.dropped && !y.dropped && !x.images && x.dropped_for == y.rank;
    gfx_client_free(&x);                                  /* x connects anew */
    x.rank = P + 1;
    for (int i = 0; i < 5; i++) good &= !gfx_pixmap_def(&x, 1 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);   /* 80 MiB */
    good &= x.dropped && x.dropped_protected && !x.images && !y.dropped && x.dropped_for == y.rank;
    gfx_client_resize(&x);                                /* a new size: it stays dropped */
    good &= x.dropped && x.dropped_protected && x.dropped_for == y.rank;
    for (int i = 0; i < 8; i++) good &= image_region(&y, 1 + (uint32_t)i, 1024, 1024, 500, 300, 20 + i);
    CHECK(good, "two apps on screen over the pools: the later draws whole, the earlier is freed while protected");
    gfx_client_free(&x); gfx_client_free(&y);

    /* --- pixmaps: a background app's pixmap freed for the app on screen; what it writes after is ignored (no error)
       until it connects anew, and a new connection's pixmap is written and drawn */
    gfx_client bgp = {0}, fgp = {0};
    bgp.rank = 5;
    good = !gfx_pixmap_def(&bgp, 1, 2048, 2048, PIX_RGBA_PREMUL, 0);
    for (int i = 2; i <= 6; i++) good &= !gfx_pixmap_def(&bgp, (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);
    fgp.rank = P + 1;
    good &= !picture(&fgp, 1, 3);
    uint8_t *reg = rgba_pat(64, 64, 9);
    uint8_t rects[4 + 16 + 64 * 64 * 4];
    uint32_t one = 1, rc[4] = { 0, 0, 64, 64 };
    memcpy(rects, &one, 4); memcpy(rects + 4, rc, 16); memcpy(rects + 20, reg, 64 * 64 * 4);
    good &= bgp.dropped && gfx_pixmap_write(&bgp, 1, 0, 0, 64, 64, reg) == 0 && gfx_pixmap_pixels(&bgp, 1, rects, sizeof rects) == 0 &&
            !bgp.images;
    CHECK(good && image_whole(&fgp, 1, 1024, 1024, 3), "a freed pixmap's writes are ignored, without an error");
    uint8_t ix8[4 + 16 + 64 * 64];                        /* INDEX8 regions: a byte a pixel */
    memcpy(ix8, &one, 4); memcpy(ix8 + 4, rc, 16); memset(ix8 + 20, 7, 64 * 64);
    CHECK(gfx_pixmap_pixels(&bgp, 1, ix8, sizeof ix8) == 0, "an INDEX8 pixmap's regions after it was freed are ignored, not a protocol error");
    gfx_client_free(&bgp);
    bgp.rank = P + 2;                                     /* connected anew, on screen */
    good = !gfx_pixmap_def(&bgp, 1, 64, 64, PIX_RGBA_OPAQUE, 0) && !gfx_pixmap_write(&bgp, 1, 0, 0, 64, 64, reg);
    CHECK(good && image_region(&bgp, 1, 64, 64, 0, 0, 9), "its new connection's pixmap is written and drawn");
    free(reg);
    gfx_client_free(&bgp); gfx_client_free(&fgp);

    /* --- display-bridge apps on screen (keep): their pixmap is never freed, even for another app on screen, which is
       refused what would need it (as with the pools to itself); their own pixmap frees apps in the background. Hidden,
       a display-bridge app is like any other: freed for the app on screen, and its own pixmap takes free room only */
    gfx_client k = {0}, bgk = {0}, fgk = {0};
    bgk.rank = 3;
    good = 1;
    for (int i = 0; i < 6; i++) good &= !gfx_pixmap_def(&bgk, 1 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);
    k.keep = 1;
    uint8_t *kp = rgba_pat(1920, 720, 4);
    good &= !gfx_pixmap_def(&k, 1, 1920, 720, PIX_RGBA_OPAQUE, 0) && !gfx_pixmap_write(&k, 1, 0, 0, 1920, 720, kp);
    free(kp);
    CHECK(good && bgk.dropped && !k.dropped, "a display-bridge app's pixmap frees an app in the background");
    fgk.rank = P + 1;
    good = 1;
    for (int i = 0; i < 8; i++) good &= !picture(&fgk, 1 + (uint32_t)i, 30 + i);
    int px_left = 0;
    for (int i = 0; i < 9; i++) px_left += gfx_pixmap_def(&fgk, 20 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0) == 0;
    CHECK(good && px_left == 3 && !k.dropped && image_whole(&k, 1, 1920, 720, 4),
          "the app on screen is refused what would need the display-bridge app's room; that pixmap draws whole");
    k.keep = 0; k.rank = 4;                               /* its app hidden */
    good = !gfx_pixmap_def(&fgk, 40, 2048, 2048, PIX_RGBA_PREMUL, 0);
    CHECK(good && k.dropped && !k.dropped_protected && !k.images, "hidden, the display-bridge app's pixmap is freed for the app on screen");
    gfx_client hk = {0};
    hk.rank = 6;
    CHECK(!gfx_pixmap_def(&hk, 1, 1920, 720, PIX_RGBA_OPAQUE, 0) && hk.dropped && !fgk.dropped,
          "a hidden display-bridge app's pixmap takes free room only (dropped here, to connect again when shown)");
    gfx_client_free(&hk);
    gfx_client_free(&k); gfx_client_free(&bgk); gfx_client_free(&fgk);

    /* --- layers: the app on screen bakes its layer with the pools full of others: the layer has its font and picture.
       A dropped app's layer is not baked at all (never drawn without what was freed) */
    gfx_client lbg = {0}, lfg = {0};
    lbg.rank = 1;
    good = 1;
    for (int i = 0; i < 16; i++) good &= !atlas(&lbg, 400 + (uint32_t)i, 1024, 4096, 1);
    for (int i = 0; i < 8; i++) good &= !picture(&lbg, 1 + (uint32_t)i, 1);
    lfg.rank = P + 1;
    good &= !atlas(&lfg, 5, 1024, 1024, 5) && !picture(&lfg, 9, 12);
    uint32_t lay_ops[] = { OP_IMAGE, fp(0), fp(0), fp(1024), fp(1024), fp(0), 9,
                           OP_GLYPHS, 5, 0xffffffffu, 1, fp(0), fp(32), fp(S), fp(32), fp(0), fp(0), fp(S), fp(32) };
    good &= !gfx_layer_def(&lfg, 1, S, S, 1, lay_ops, sizeof lay_ops / 4);
    uint32_t use[] = { OP_LAYER, 1, fp(0), fp(0) };
    draw(&lfg, use, 4);
    uint8_t e[4];
    prgba(e, 10, 10, 12);
    int ok_img = abs(at(10, 10)[0] - e[0]) <= 1 && abs(at(10, 10)[1] - e[1]) <= 1;
    prgba(e, 10, 40, 12);                                 /* white glyph over the picture: a + (1 - a) * picture */
    int a = pa(10, 8, 5), want = a + (255 - a) * e[0] / 255;
    int ok_font = abs(at(10, 40)[0] - want) <= 2;
    CHECK(good && lbg.dropped && ok_img && ok_font, "a layer baked with the pools full of other apps has its picture and font");
    good = !gfx_layer_def(&lbg, 1, S, S, 1, lay_ops, sizeof lay_ops / 4);
    CHECK(good && !lbg.layers, "a dropped app's layer is not baked");
    gfx_client_free(&lbg); gfx_client_free(&lfg);

    /* --- cached layers share GFX_LAYER_ALL (128 MiB): an app in the background holding all of it is freed for the app on
       screen's layer; an app on screen with no other app's layers takes what it needs, past the room; a background app that
       finds no room is dropped and its layer not baked */
    gfx_client lb = {0}, lf = {0}, lx = {0};
    uint32_t clear_ops[] = { OP_CLEAR, 0x00000000u };
    lb.rank = 1;
    good = !gfx_layer_def(&lb, 1, 4096, 4096, 1, clear_ops, 2) && !gfx_layer_def(&lb, 2, 4096, 4096, 1, clear_ops, 2);
    lf.rank = P + 1;
    uint32_t red_ops[] = { OP_CLEAR, 0xff0000ffu };
    good &= !gfx_layer_def(&lf, 1, S, S, 1, red_ops, 2);
    draw(&lf, use, 4);
    CHECK(good && lb.dropped && !lb.layers && !lf.dropped && at(S / 2, S / 2)[0] == 255,
          "with the layers' room full the app on screen's layer frees an app in the background, and draws");
    gfx_client_free(&lb);
    gfx_layer_drop(&lf, 1);
    good = !gfx_layer_def(&lf, 1, 4096, 4096, 1, clear_ops, 2) && !gfx_layer_def(&lf, 2, 4096, 4096, 1, clear_ops, 2);
    good &= !gfx_layer_def(&lf, 3, 4096, 4096, 1, red_ops, 2);       /* 192 MiB, past the room */
    draw(&lf, (uint32_t[]){ OP_LAYER, 3, fp(0), fp(0) }, 4);
    CHECK(good && !lf.dropped && at(S / 2, S / 2)[0] == 255, "an app on screen with no other app's layers is never refused for its own (192 MiB)");
    gfx_client lq = {0};
    lq.rank = 3;
    CHECK(!gfx_layer_def(&lq, 1, S, S, 1, red_ops, 2) && lq.dropped && !lq.layers, "past the room, a background app gets no layer");
    gfx_client_free(&lq);
    gfx_layer_drop(&lf, 2); gfx_layer_drop(&lf, 3);
    good = !gfx_layer_def(&lf, 3, 2880, 2048, 1, red_ops, 2);
    lx.rank = 2;
    good &= !gfx_layer_def(&lx, 1, 4096, 4096, 1, red_ops, 2);
    CHECK(good && lx.dropped && !lx.layers && !lf.dropped, "a background app that finds no room for a layer is dropped, its layer not baked");
    gfx_client_free(&lx); gfx_client_free(&lf);

    /* --- the pools with their policy (pools.c), pass by pass. X comes on screen, then Y; together they need more than
       the pools. Y takes X's room; X waits while Y ranks above it, and recovers (connects anew) once Y leaves */
    good = 1;
    for (int i = 0; i < 3; i++) sim_connect(i);
    sim_on[0] = 1; sim_pass();
    for (int i = 0; i < 5; i++) good &= !gfx_pixmap_def(&sim_g[0], 1 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);   /* 80 MiB */
    sim_on[1] = 1; sim_pass();
    for (int i = 0; i < 8; i++) good &= !picture(&sim_g[1], 1 + (uint32_t)i, 40 + i);
    good &= sim_g[0].dropped && sim_g[0].dropped_protected && !sim_g[1].dropped;
    int early = 0;
    for (int n = 0; n < 50; n++) early += sim_pass() != 0;
    CHECK(good && !early, "the earlier app, freed by the later one, is not disconnected while the later one is on screen");
    sim_on[1] = 0;
    int rec = sim_pass();
    for (int i = 0; i < 5; i++) good &= !gfx_pixmap_def(&sim_g[0], 1 + (uint32_t)i, 2048, 2048, PIX_RGBA_PREMUL, 0);
    good &= !sim_g[0].dropped && sim_g[1].dropped;
    for (int n = 0; n < 50; n++) good &= sim_pass() == 0;
    CHECK(good && rec == 1, "the later one leaves: the earlier one connects anew once, and gets its room");
    /* two apps that come on screen in the same pass: the tie decides, the other is not disconnected while the winner
       is on screen, and nothing goes round */
    for (int i = 0; i < 3; i++) gfx_client_free(&sim_g[i]), sim_connect(i);
    sim_on[0] = sim_on[1] = 1; sim_on[2] = 0;
    sim_pass();
    int reconnects = 0;
    for (int n = 0; n < 100; n++) {
        for (int i = 0; i < 2; i++)
            if (!sim_g[i].dropped && !sim_g[i].images)
                for (int k2 = 0; k2 < 4; k2++) gfx_pixmap_def(&sim_g[i], 1 + (uint32_t)k2, 2048, 2048, PIX_RGBA_PREMUL, 0);   /* 64 MiB each */
        reconnects += sim_pass();
    }
    CHECK(reconnects == 0 && (sim_g[0].dropped ^ sim_g[1].dropped) && sim_g[1].images,
          "two apps on screen from the same pass: the tie decides, no reconnects go round");
    for (int i = 0; i < 3; i++) gfx_client_free(&sim_g[i]);

    /* an app's SHOW and LAYER in one read (no pass between them): the layer is judged by the rank of now. Shown with the
       layers' room full of its own: it gets the next one; hidden in the same way: it gets none past the room */
    uint32_t sim_ops[] = { OP_CLEAR, 0xff0000ffu };
    for (int i = 0; i < 3; i++) sim_connect(i);
    sim_on[0] = 1; sim_on[1] = sim_on[2] = 0; sim_pass();
    good = !gfx_layer_def(&sim_g[0], 1, 4096, 4096, 1, sim_ops, 2) && !gfx_layer_def(&sim_g[0], 2, 4096, 4096, 1, sim_ops, 2);
    sim_on[0] = 0; sim_pass();                            /* it leaves the screen */
    sim_on[0] = 1;                                        /* SHOW, then LAYER, before the next pass */
    good &= !gfx_layer_def(&sim_g[0], 3, 1024, 1024, 1, sim_ops, 2) && !sim_g[0].dropped && sim_g[0].layers && sim_g[0].layers->id == 3;
    CHECK(good, "SHOW and LAYER in one read: the app on screen alone gets its layer past the room");
    sim_on[0] = 0;                                        /* hidden, then LAYER, before the next pass */
    good = !gfx_layer_def(&sim_g[0], 4, 1024, 1024, 1, sim_ops, 2) && sim_g[0].dropped;
    CHECK(good, "hidden and LAYER in one read: no layer past the room");
    for (int i = 0; i < 3; i++) gfx_client_free(&sim_g[i]);
    gfx_rank_hook(NULL);

    CHECK(glGetError() == GL_NO_ERROR, "no GL errors");
    return fails ? 1 : 0;
}
