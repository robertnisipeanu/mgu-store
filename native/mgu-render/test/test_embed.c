/*
 * Embed's buffer paths (embed.c, embed_gl.c built with -DMGU_FAKE_DMABUF) against test/mock_hmi, on Mesa's surfaceless
 * EGL. Each scenario draws the same frames; the mock reports what each commit holds (CRC of B G R, rows top-down),
 * and every path must give the same bytes: the frame as GL draws it top-down (GFX_TOP_DOWN). That frame must also
 * match the frame drawn the usual way up and turned on the CPU, up to the rounding of anti-aliased edges (a few
 * levels on under 1% of the pixels: a triangle rasterised the other way up).
 * Layout changes: the surface and buffers made again for another surface id and size on the same connection, back and
 * forth while shown (the first and last frame at each size as drawn, a frame drawn and not committed and one whose
 * callback is outstanding dropped; the buffers of the size before freed, the GPU ones checked destroyed only once
 * their surface is gone, so each surface is made with one set of buffers and the descriptors stay as before the first
 * change), asked for while the connection's events are dispatched (made before the next poll), refused GPU buffers at
 * one size reading back at that size only, and the compositor gone after a change. Between the wide-noback layout
 * (1920x632, surface 0x501) and wide-noback-tall (1920x644, 0x502) the same: one set of buffers at a time.
 *   EGL_PLATFORM=surfaceless build/host/test_embed build/host/mock_hmi
 */
#define _GNU_SOURCE
#include <EGL/egl.h>
#include <GLES2/gl2.h>
#include <GLES2/gl2ext.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "embed.h"
#include "embed_gl.h"
#include "gfx.h"
#include "proto.h"

#include <dirent.h>

#define W 1796
#define H 632
#define FW 1920                   /* the wide layouts' size */
#define TH 644                    /* wide-noback-tall's height */
#define FRAMES 5

static int fails, ready_seen, frames_done, changed, want_in_cb, want_ret = -2;
#define CHECK(cond, ...) do { if (cond) { printf("ok   "); printf(__VA_ARGS__); puts(""); } \
                              else { printf("FAIL "); printf(__VA_ARGS__); puts(""); fails++; } } while (0)

void embed_frame_done(void) { frames_done++; }
void embed_changed(void)
{
    changed++;
    if (embed_connected()) ready_seen = 1;
    if (want_in_cb && embed_connected() && want_ret == -2) want_ret = embed_want(0x501, FW, H);
}

static uint32_t crc_table[256];
static uint32_t crc32_rgb(const uint8_t *p, int w, int h)
{
    uint32_t c = 0xffffffffu;
    for (size_t i = 0; i < (size_t)w * h; i++)
        for (int k = 0; k < 3; k++) c = crc_table[(c ^ p[i * 4 + k]) & 0xff] ^ (c >> 8);
    return c ^ 0xffffffffu;
}

static uint32_t fbits(float f) { uint32_t u; memcpy(&u, &f, 4); return u; }

/* frame k: shapes near every edge, a clip, a line and a cached layer, so a frame turned or shifted shows */
static size_t frame_ops(int k, uint32_t *o)
{
    size_t n = 0;
#define F(v) (o[n++] = fbits((float)(v)))
#define U(v) (o[n++] = (uint32_t)(v))
    U(OP_CLEAR); U(0x202830ffu + (uint32_t)k * 0x01000000u);
    U(OP_RECT); F(10 + k * 7); F(5); F(200); F(40); U(0xff0000ffu);
    U(OP_RRECT); F(300); F(400 + k); F(500); F(120); F(24); U(0x30c060ffu);
    U(OP_GRAD); F(900); F(50); F(300); F(500); U(2); F(0); U(0x0000ffffu); F(1); U(0xffff00ffu);
    U(OP_CLIP); F(1000); F(100); F(200); F(100);
    U(OP_RECT); F(950); F(50); F(400); F(400); U(0xffffff80u);
    U(OP_NOCLIP);
    U(OP_LINE); F(50); F(600); F(1700); F(30 + k * 10); F(3); U(0xffffffffu);
    U(OP_LAYER); U(1); F(1400); F(300 + k * 3);
#undef F
#undef U
    return n;
}

static gfx_client g;
static gfx_xf xf = { 1, 0, 0 };

static void define_layer(void)
{
    uint32_t o[32]; size_t n = 0;
#define F(v) (o[n++] = fbits((float)(v)))
#define U(v) (o[n++] = (uint32_t)(v))
    U(OP_RRECT); F(0); F(0); F(200); F(100); F(16); U(0xff8000ffu);
    U(OP_RECT); F(10); F(10); F(50); F(20); U(0x000000ffu);
#undef F
#undef U
    if (gfx_layer_def(&g, 1, 200, 100, 1, o, n) < 0) { printf("FAIL layer: %s\n", gfx_error()); exit(1); }
}

/* each frame drawn top-down at w x h and read unturned: crc, the bytes every path must commit. Checked against the frame drawn
   the usual way up and turned on the CPU: at most 1% of the pixels differ, each channel by at most 16. */
static void reference(uint32_t crc[FRAMES], int w, int h, int check)
{
    GLuint tex, fbo;
    glGenTextures(1, &tex); glBindTexture(GL_TEXTURE_2D, tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glGenFramebuffers(1, &fbo); glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
    size_t np = (size_t)w * h;
    uint8_t *td = malloc(np * 4), *up = malloc(np * 4), *x = malloc(np * 4);
    uint32_t ops[256];
    for (int k = 0; k < FRAMES; k++) {
        gfx_draw(&g, &xf, w, h, ops, frame_ops(k, ops), GFX_CLEAR | GFX_TOP_DOWN);
        glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, td);
        for (size_t i = 0; i < np; i++) { x[i * 4] = td[i * 4 + 2]; x[i * 4 + 1] = td[i * 4 + 1]; x[i * 4 + 2] = td[i * 4]; }
        crc[k] = crc32_rgb(x, w, h);
        if (!check) continue;
        gfx_draw(&g, &xf, w, h, ops, frame_ops(k, ops), GFX_CLEAR);
        glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, up);
        size_t nd = 0; int md = 0;
        for (int y = 0; y < h; y++)
            for (int i = 0; i < w; i++) {
                const uint8_t *a = td + ((size_t)y * w + i) * 4, *b = up + ((size_t)(h - 1 - y) * w + i) * 4;
                int d = 0;
                for (int c = 0; c < 3; c++) if (abs(a[c] - b[c]) > d) d = abs(a[c] - b[c]);
                if (d) { nd++; if (d > md) md = d; }
            }
        CHECK(nd <= np / 100 && md <= 16, "frame %d top-down = the usual way up turned (%zu px differ, by up to %d)", k, nd, md);
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glDeleteFramebuffers(1, &fbo); glDeleteTextures(1, &tex);
    free(td); free(up); free(x);
}

static void pump(int ms)
{
    struct pollfd p;
    embed_prepare(&p);
    poll(&p, p.fd >= 0 ? 1 : 0, ms);
    embed_dispatch(&p);
}

/* the commits expected, in order */
static struct { char kind[4]; int w, h; uint32_t crc; } expect[64];
static int nexpect;
static void expected(int w, int h, uint32_t crc)
{
    if (nexpect == 64) return;
    snprintf(expect[nexpect].kind, sizeof expect[nexpect].kind, "%s", embed_zero_copy() ? "drm" : "shm");
    expect[nexpect].w = w; expect[nexpect].h = h; expect[nexpect].crc = crc;
    nexpect++;
}

/* frame k drawn at w x h and committed (crc: what the compositor must get); 0, or -1 when there was no buffer */
static int draw(int k, int w, int h, uint32_t crc)
{
    uint32_t ops[256];
    int b = -1;
    for (int t = 0; t < 100 && (b = embed_buffer(embed_zero_copy())) < 0; t++) pump(20);
    if (b < 0) return -1;
    int gpu = embed_gpu_index(b), fl = embed_gl_begin(gpu, w, h);
    gfx_draw(&g, &xf, w, h, ops, frame_ops(k, ops), fl);
    embed_gl_end(gpu, embed_pixels(b), w, h);
    embed_filled();
    for (int t = 0; t < 100 && !embed_can_commit(); t++) pump(20);
    embed_gl_resolve();
    embed_commit();
    expected(w, h, crc);
    return 0;
}

static int nfds(void)
{
    int n = 0;
    DIR *d = opendir("/proc/self/fd");
    for (struct dirent *e; d && (e = readdir(d));) n += e->d_name[0] != '.';
    if (d) closedir(d);
    return n;
}

/* relayout: RELAYOUT_SWITCH switches to the wide size and back three times while shown, then the compositor goes;
   RELAYOUT_IN_CALLBACK asks for the wide size while the first connection's setup is dispatched; RELAYOUT_REFUSED
   switches to a size whose GPU buffers the compositor refuses, then back; RELAYOUT_TALL switches to wide-noback, then
   to wide-noback-tall and back three times while shown */
enum { RELAYOUT_NONE, RELAYOUT_SWITCH, RELAYOUT_IN_CALLBACK, RELAYOUT_REFUSED, RELAYOUT_TALL };
struct scenario { const char *name, *mock_flags; int zero_copy, pbo; const char *path; int check, relayout; };

static int run(const struct scenario *sc, const char *mock)
{
    char dir[] = "/tmp/test-embed-XXXXXX";
    if (!mkdtemp(dir)) { perror("mkdtemp"); return 1; }
    setenv("XDG_RUNTIME_DIR", dir, 1);
    int out[2];
    if (pipe(out) < 0) return 1;
    pid_t pid = fork();
    if (pid == 0) {
        dup2(out[1], 1); close(out[0]);
        char flags[64]; snprintf(flags, sizeof flags, "%s", sc->mock_flags);
        char *argv[8] = { (char *)mock, "hmi" }; int a = 2;
        for (char *t = strtok(flags, " "); t && a < 7; t = strtok(NULL, " ")) argv[a++] = t;
        argv[a] = NULL;
        execv(mock, argv);
        _exit(127);
    }
    close(out[1]);
    FILE *mo = fdopen(out[0], "r");
    char line[256];
    if (!fgets(line, sizeof line, mo)) { printf("FAIL %s: mock did not start\n", sc->name); return 1; }

    EGLDisplay d = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLint ca[] = { EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT, EGL_NONE }, n;
    EGLint xa[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE }, pa[] = { EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE };
    EGLConfig cfg;
    if (!eglInitialize(d, NULL, NULL) || !eglChooseConfig(d, ca, &cfg, 1, &n) || n < 1) { puts("FAIL no EGL"); return 1; }
    eglBindAPI(EGL_OPENGL_ES_API);
    EGLContext ctx = eglCreateContext(d, cfg, EGL_NO_CONTEXT, xa);
    EGLSurface pb = eglCreatePbufferSurface(d, cfg, pa);
    if (!eglMakeCurrent(d, pb, pb, ctx) || gfx_init() < 0) { puts("FAIL no GL context"); return 1; }
    define_layer();
    uint32_t ref[FRAMES], wref[FRAMES], tref[FRAMES];
    reference(ref, W, H, sc->check);
    reference(wref, FW, H, 0);
    if (sc->relayout == RELAYOUT_TALL) reference(tref, FW, TH, 0);
    embed_gl_init(d, pb, ctx, sc->pbo, 0);

    want_in_cb = sc->relayout == RELAYOUT_IN_CALLBACK;
    embed_connect("hmi", 0x500, W, H, sc->zero_copy);
    for (int t = 0; t < 100 && !ready_seen; t++) pump(50);
    CHECK(ready_seen, "%s: connected", sc->name);
    int surfaces_expected[16], buffers_expected[16], nsurf = 0;
    /* each surface is made with the one set of buffers of its size: 3 GPU ones (zero-copy) or 4 shared-memory ones */
#define SURFACE(id, zc) do { buffers_expected[nsurf] = (zc) ? 3 : 4; surfaces_expected[nsurf++] = (id); } while (0)
    int primes_page = 0, primes_wide = 0, primes_tall = 0;   /* the dmabufs the compositor is to get, by size */
    int clients_expected = strstr(sc->mock_flags, "--refuse") && !strstr(sc->mock_flags, "--refuse-w") ? 2 : 1;
    if (sc->relayout == RELAYOUT_IN_CALLBACK) {
        CHECK(want_ret == 0, "%s: asked for while dispatched: not at once", sc->name);
        for (int t = 0; t < 20 && !embed_for(0x501, FW, H); t++) pump(20);
        CHECK(embed_for(0x501, FW, H) && changed >= 2, "%s: made for it before the next poll, embed_changed again", sc->name);
        embed_show(1);
        SURFACE(0x501, 1);
        CHECK(draw(0, FW, H, wref[0]) == 0, "%s: a frame at the wide size", sc->name);
        for (int t = 0; t < 10; t++) pump(20);
        embed_disconnect();
        goto done;
    }
    CHECK(strncmp(embed_path(), sc->path, strlen(sc->path)) == 0, "%s: path \"%s\"", sc->name, embed_path());
    CHECK((embed_pixels(0) == NULL) == embed_zero_copy(), "%s: shared memory allocated only for readback", sc->name);
    embed_show(1);
    int zc = embed_zero_copy();
    SURFACE(0x500, zc);
    uint32_t ops[256];
    int drawn = 0;
    for (int k = 0; k < FRAMES; k++) {
        if (draw(k, W, H, ref[k]) < 0) { printf("FAIL %s: no free buffer\n", sc->name); fails++; break; }
        drawn++;
        pump(0);
    }
    /* zero-copy: a picture made on the CPU (a display-bridge app's pixels) goes into a GPU buffer too, scaled by GL
       to the nearest pixel into its place (twice its size here), black around it */
    uint32_t pix_crc = 0;
    if (embed_zero_copy()) {
        enum { PW = W / 4, PH = H / 4 };
        int img[4] = { (W - 2 * PW) / 2, (H - 2 * PH) / 2, 2 * PW, 2 * PH };
        uint8_t *pic = malloc((size_t)PW * PH * 4), *px = calloc((size_t)W * H, 4);
        for (size_t i = 0; i < (size_t)PW * PH; i++) { pic[i * 4] = (uint8_t)i; pic[i * 4 + 1] = (uint8_t)(i >> 8); pic[i * 4 + 2] = (uint8_t)(i / PW); pic[i * 4 + 3] = 255; }
        for (int y = 0; y < img[3]; y++)                 /* the frame expected, as the compositor reads it: b, g, r, x */
            for (int x = 0; x < img[2]; x++) {
                const uint8_t *s = pic + ((size_t)(y / 2) * PW + x / 2) * 4;
                uint8_t *d = px + ((size_t)(img[1] + y) * W + img[0] + x) * 4;
                d[0] = s[2]; d[1] = s[1]; d[2] = s[0]; d[3] = 255;
            }
        pix_crc = crc32_rgb(px, W, H);
        int b = -1;
        gfx_client pg = {0};
        pg.rank = GFX_PROTECTED;
        for (int t = 0; t < 100 && (b = embed_buffer(1)) < 0; t++) pump(20);
        CHECK(b >= 0 && embed_gl_picture(&pg, embed_gpu_index(b), pic, PW, PH, img, W, H) == 0, "%s: a picture drawn into a GPU buffer", sc->name);
        free(pic);
        gfx_client_free(&pg);
        embed_filled();
        for (int t = 0; t < 100 && !embed_can_commit(); t++) pump(20);
        embed_commit();
        expected(W, H, pix_crc);
        drawn++;
        free(px);
    }
    for (int t = 0; t < 100 && frames_done < drawn; t++) pump(20);
    CHECK(frames_done == drawn, "%s: %d frame callbacks for %d commits", sc->name, frames_done, drawn);
    if (!strcmp(sc->path, "zero-copy")) primes_page = 3;
    if (sc->relayout == RELAYOUT_SWITCH) {
        int fd0 = nfds(), fds_same = 1, ok_all = 1;
        if (!strcmp(sc->path, "zero-copy")) { primes_page = 3 * (1 + 3); primes_wide = 3 * 3; }
        for (int r = 0; r < 3; r++) {
            int b = -1;                                   /* drawn, not committed: goes with its buffers */
            for (int t = 0; t < 100 && (b = embed_buffer(embed_zero_copy())) < 0; t++) pump(20);
            int gpu = embed_gpu_index(b), fl = embed_gl_begin(gpu, W, H);
            gfx_draw(&g, &xf, W, H, ops, frame_ops(r, ops), fl);
            embed_gl_end(gpu, embed_pixels(b), W, H);
            embed_filled();
            int to_wide = embed_want(0x501, FW, H);
            SURFACE(0x501, zc);
            ok_all &= to_wide == 1 && embed_for(0x501, FW, H) && !embed_for(0x500, W, H) && embed_ready() < 0;
            ok_all &= draw(0, FW, H, wref[0]) == 0 && draw(FRAMES - 1, FW, H, wref[FRAMES - 1]) == 0;
            fds_same &= nfds() == fd0;
            int to_page = embed_want(0x500, W, H);       /* its last frame's callback still outstanding */
            SURFACE(0x500, zc);
            ok_all &= to_page == 1 && embed_for(0x500, W, H);
            ok_all &= draw(0, W, H, ref[0]) == 0 && draw(FRAMES - 1, W, H, ref[FRAMES - 1]) == 0;
            fds_same &= nfds() == fd0;
        }
        CHECK(ok_all, "%s: three switches each way on the connection, first and last frame at each size", sc->name);
        CHECK(fds_same, "%s: %d descriptors at each size after each switch, as at the start", sc->name, fd0);
        CHECK(embed_want(0x500, W, H) == 0, "%s: the same surface and size again: nothing made again", sc->name);
        embed_show(0);                                  /* hidden and shown again: the same buffers */
        for (int t = 0; t < 10; t++) pump(20);
        embed_show(1);
        SURFACE(0x500, zc);
        CHECK(draw(1, W, H, ref[1]) == 0, "%s: shown again, drawn into the buffers kept", sc->name);
        for (int t = 0; t < 10; t++) pump(20);
        kill(pid, SIGTERM);
        for (int t = 0; t < 50 && embed_connected(); t++) pump(20);
        int w = 0, h = 0;
        CHECK(!embed_connected() && !embed_size(&w, &h) && embed_want(0x501, FW, H) == 0 && !embed_for(0x501, FW, H),
              "%s: the compositor gone: not connected, nothing to make again", sc->name);
    } else if (sc->relayout == RELAYOUT_TALL) {
        int ok_all = 1, fds_same = 1, fd0 = nfds();
        if (!strcmp(sc->path, "zero-copy")) { primes_page = 3; primes_wide = 3 * (1 + 3); primes_tall = 3 * 3; }
        ok_all &= embed_want(0x501, FW, H) == 1;
        SURFACE(0x501, zc);
        ok_all &= draw(0, FW, H, wref[0]) == 0;
        for (int r = 0; r < 3; r++) {
            int to_tall = embed_want(0x502, FW, TH);
            SURFACE(0x502, zc);
            ok_all &= to_tall == 1 && embed_for(0x502, FW, TH) && !embed_for(0x501, FW, H);
            ok_all &= draw(0, FW, TH, tref[0]) == 0 && draw(FRAMES - 1, FW, TH, tref[FRAMES - 1]) == 0;
            fds_same &= nfds() == fd0;
            int w = 0, h = 0;
            ok_all &= embed_size(&w, &h) && w == FW && h == TH;
            int to_wide = embed_want(0x501, FW, H);
            SURFACE(0x501, zc);
            ok_all &= to_wide == 1 && embed_for(0x501, FW, H) && !embed_for(0x502, FW, TH);
            ok_all &= draw(0, FW, H, wref[0]) == 0 && draw(FRAMES - 1, FW, H, wref[FRAMES - 1]) == 0;
            fds_same &= nfds() == fd0;
        }
        CHECK(ok_all, "%s: wide-noback (1920x632) and wide-noback-tall (1920x644), three switches each way, first and last "
              "frame at each size", sc->name);
        CHECK(fds_same, "%s: %d descriptors after each switch, as at the start", sc->name, fd0);
        for (int t = 0; t < 10; t++) pump(20);
    } else if (sc->relayout == RELAYOUT_REFUSED) {
        /* the compositor ends the connection at the first GPU buffer: the surface asked for after it never comes */
        CHECK(embed_want(0x501, FW, H) == 1, "%s: the wide surface asked for", sc->name);
        ready_seen = 0;
        for (int t = 0; t < 100 && !(ready_seen && embed_for(0x501, FW, H)); t++) pump(20);
        clients_expected = 2;
        CHECK(embed_for(0x501, FW, H) && !embed_zero_copy() &&
              !strncmp(embed_path(), "readback (the compositor refused", 32),
              "%s: refused at that size: connected again for it, reading back (%s)", sc->name, embed_path());
        embed_show(1);
        SURFACE(0x501, 0);
        CHECK(draw(FRAMES - 1, FW, H, wref[FRAMES - 1]) == 0, "%s: a frame at the wide size, read back", sc->name);
        CHECK(embed_want(0x500, W, H) == 1, "%s: back to the page surface", sc->name);
        SURFACE(0x500, 1);
        for (int t = 0; t < 20; t++) pump(20);
        CHECK(embed_zero_copy() && !strcmp(embed_path(), "zero-copy"), "%s: the page size zero-copy again (%s)", sc->name, embed_path());
        CHECK(draw(0, W, H, ref[0]) == 0, "%s: a frame at the page size, zero-copy", sc->name);
        for (int t = 0; t < 10; t++) pump(20);
    }
    embed_disconnect();
done:
    kill(pid, SIGTERM);
    waitpid(pid, NULL, 0);

    int k = 0, bad = 0, viol = 0, clients = 0, surfaces[16], buffers[16], ns = 0, pp = 0, pw = 0, pt = 0;
    while (fgets(line, sizeof line, mo)) {
        char what[8]; int w, h; unsigned crc;
        if (!strncmp(line, "VIOLATION", 9)) { printf("     %s", line); viol++; continue; }
        if (sscanf(line, "prime %d %d", &w, &h) == 2) { if (w == W) pp++; else if (h == TH) pt++; else pw++; continue; }
        if (!strncmp(line, "client", 6)) { clients++; continue; }
        if (sscanf(line, "surface %x buffers %d", &crc, &w) == 2) {
            if (ns < 16) { surfaces[ns] = (int)crc; buffers[ns++] = w; }
            continue;
        }
        if (sscanf(line, "commit %7s %d %d %x", what, &w, &h, &crc) != 4) continue;
        if (k >= nexpect || strcmp(what, expect[k].kind) || w != expect[k].w || h != expect[k].h || crc != expect[k].crc) {
            printf("     commit %d: %s %dx%d %08x, expected %s %dx%d %08x\n", k, what, w, h, crc,
                   k < nexpect ? expect[k].kind : "-", k < nexpect ? expect[k].w : 0, k < nexpect ? expect[k].h : 0,
                   k < nexpect ? expect[k].crc : 0);
            bad++;
        }
        k++;
    }
    CHECK(k == nexpect && !bad, "%s: %d frames, each as drawn", sc->name, k);
    CHECK(!viol, "%s: buffers attached only when free, dmabufs fit", sc->name);
    CHECK(clients == clients_expected, "%s: %d connection(s) to the compositor", sc->name, clients);
    if (sc->relayout == RELAYOUT_SWITCH || sc->relayout == RELAYOUT_NONE || sc->relayout == RELAYOUT_TALL)
        CHECK(pp == primes_page && pw == primes_wide && pt == primes_tall,
              "%s: %d dmabufs at the page size, %d at the wide size, %d at wide-noback-tall's", sc->name, pp, pw, pt);
    int same = ns == nsurf && !memcmp(surfaces, surfaces_expected, sizeof *surfaces * (size_t)ns) &&
               !memcmp(buffers, buffers_expected, sizeof *buffers * (size_t)ns);
    CHECK(same, "%s: %d surfaces made, each with its id and only its own size's buffers", sc->name, ns);
    if (!same)
        for (int i = 0; i < ns || i < nsurf; i++)
            printf("     surface %d: %#x with %d buffers, expected %#x with %d\n", i, i < ns ? surfaces[i] : 0,
                   i < ns ? buffers[i] : 0, i < nsurf ? surfaces_expected[i] : 0, i < nsurf ? buffers_expected[i] : 0);
    fclose(mo);
    rmdir(dir);
    return fails ? 1 : 0;
}

int main(int argc, char **argv)
{
    if (argc < 2) { fprintf(stderr, "usage: %s MOCK_HMI\n", argv[0]); return 2; }
    for (uint32_t i = 0; i < 256; i++) {
        uint32_t c = i;
        for (int k = 0; k < 8; k++) c = c & 1 ? 0xedb88320u ^ (c >> 1) : c >> 1;
        crc_table[i] = c;
    }
    static const struct scenario S[] = {
        { "zero-copy", "--drm", 1, 1, "zero-copy", 1, 0 },
        { "zero-copy, layout changes", "--drm", 1, 1, "zero-copy", 0, RELAYOUT_SWITCH },
        { "readback, layout changes", "", 1, 1, "readback (the compositor offers no wl_drm)", 0, RELAYOUT_SWITCH },
        { "readback by glReadPixels, layout changes", "", 1, 0, "readback (the compositor offers no wl_drm)", 0, RELAYOUT_SWITCH },
        { "zero-copy, a layout asked for while dispatched", "--drm", 1, 1, "zero-copy", 0, RELAYOUT_IN_CALLBACK },
        { "zero-copy, refused at the wide size", "--drm --refuse-w 1920", 1, 1, "zero-copy", 0, RELAYOUT_REFUSED },
        { "zero-copy, wide-noback and wide-noback-tall", "--drm", 1, 1, "zero-copy", 0, RELAYOUT_TALL },
        { "readback, wide-noback and wide-noback-tall", "", 1, 1, "readback (the compositor offers no wl_drm)", 0, RELAYOUT_TALL },
        { "readback, off", "--drm", 0, 0, "readback (embed_zero_copy = 0)", 0, 0 },
        { "readback, pixel buffer", "", 1, 1, "readback (the compositor offers no wl_drm)", 0, 0 },
        { "readback, no PRIME", "--drm --no-prime", 1, 0, "readback (the compositor's wl_drm takes no dmabufs", 0, 0 },
        { "readback, refused", "--drm --refuse", 1, 1, "readback (the compositor refused the GPU buffers", 0, 0 },
    };
    int rc = 0;
    for (size_t i = 0; i < sizeof S / sizeof S[0]; i++) {
        fflush(stdout);
        pid_t p = fork();                     /* each scenario with its own GL context and embed state */
        if (p == 0) { int r = run(&S[i], argv[1]); fflush(stdout); _exit(r); }
        int st = 0;
        waitpid(p, &st, 0);
        if (!WIFEXITED(st) || WEXITSTATUS(st)) rc = 1;
    }
    puts(rc ? "test_embed: FAILED" : "test_embed: all passed");
    return rc;
}
