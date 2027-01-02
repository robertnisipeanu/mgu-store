/*
 * Video frame files (gfx.c) on Mesa's surfaceless EGL: a file shorter than its header says is not pending until seq
 * changes, the owner check, the video limits (12 MiB an app, 32 MiB all apps; pictures keep their own), and an NV12
 * frame drawn with the same pixels as the same frame in I420.
 *   EGL_PLATFORM=surfaceless build/host/test_video
 */
#include <GLES2/gl2.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "test_egl.h"
#include "proto.h"

static int fails;
#define CHECK(cond, what) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s\n", what); fails++; } } while (0)

static char PATH[] = "/dev/shm/mgu-video-XXXXXX", P2[] = "/dev/shm/mgu-video-XXXXXX";
static int first = -1, second = -1;

static void cleanup(void) {
    if (first >= 0) { close(first); unlink(PATH); }
    if (second >= 0) { close(second); unlink(P2); }
}

/* The renderer keeps an open descriptor across frame changes. */
static void write_header(int fd, const struct mgu_video_head *hd) {
    if (ftruncate(fd, 0) < 0 || pwrite(fd, hd, sizeof *hd, 0) != sizeof *hd) { perror("video header"); exit(1); }
}

/* the header (seq) and `frames` whole frames of w x h */
static void write_frames(int fd, uint32_t w, uint32_t h, uint32_t seq, int frames) {
    struct mgu_video_head hd = { MGU_VIDEO_MAGIC, 1, w, h, seq, 0, 1, 0, 0, 0, { 0 } };
    write_header(fd, &hd);
    size_t fsz = (size_t)w * h * 3 / 2;
    if (ftruncate(fd, (off_t)(sizeof hd + frames * fsz)) < 0) { perror("video size"); exit(1); }
}

static void write_file(uint32_t w, uint32_t h, uint32_t seq, int frames) {
    write_frames(first, w, h, seq, frames);
}

/* a 16x16 frame of four quadrants (Y, U, V), I420 or NV12, as the file's only slot */
static void write_quads(uint32_t seq, uint32_t format) {
    static const uint8_t q[4][3] = { { 235, 128, 128 }, { 81, 90, 240 }, { 145, 54, 34 }, { 110, 200, 60 } };
    struct mgu_video_head hd = { MGU_VIDEO_MAGIC, 1, 16, 16, seq, 0, 1, 1, 0, format, { 0 } };
    uint8_t fr[16 * 16 * 3 / 2], *u = fr + 256, *v = u + 64;
    for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) fr[y * 16 + x] = q[(y >= 8) * 2 + (x >= 8)][0];
    for (int y = 0; y < 8; y++) for (int x = 0; x < 8; x++) {
        const uint8_t *c = q[(y >= 4) * 2 + (x >= 4)];
        if (format == MGU_VIDEO_NV12) { u[(y * 8 + x) * 2] = c[1]; u[(y * 8 + x) * 2 + 1] = c[2]; }
        else { u[y * 8 + x] = c[1]; v[y * 8 + x] = c[2]; }
    }
    write_header(first, &hd);
    if (pwrite(first, fr, sizeof fr, sizeof hd) != sizeof fr) { perror(PATH); exit(1); }
}

static uint32_t fp(float f) { uint32_t u; memcpy(&u, &f, 4); return u; }

/* video 1 over the whole 16x16 pbuffer, read back */
static void draw_read(gfx_client *c, uint8_t *px) {
    gfx_xf xf = { 1, 0, 0 };
    uint32_t cmd[] = { OP_VIDEO, fp(0), fp(0), fp(16), fp(16), fp(0), 1 };
    gfx_draw(c, &xf, 16, 16, cmd, sizeof cmd / 4, GFX_CLEAR);
    glReadPixels(0, 0, 16, 16, GL_RGBA, GL_UNSIGNED_BYTE, px);
}

static int rgb_at(const uint8_t *px, int x, int y, int r, int g, int b) {
    const uint8_t *p = px + ((15 - y) * 16 + x) * 4;   /* glReadPixels starts at the bottom */
    return abs(p[0] - r) <= 2 && abs(p[1] - g) <= 2 && abs(p[2] - b) <= 2;
}

static void draw(gfx_client *c) {
    gfx_xf xf = { 1, 0, 0 };
    gfx_draw(c, &xf, 16, 16, NULL, 0, 1);
}

static gfx_video *video(gfx_client *c, uint32_t id) {
    for (gfx_video *v = c->videos; v; v = v->next) if (v->id == id) return v;
    return NULL;
}

static int shown(gfx_client *c) {
    int n = 0;
    for (gfx_video *v = c->videos; v; v = v->next) n += v->w != 0;
    return n;
}

int main(void) {
    setup_egl(16, 8);
    if (atexit(cleanup)) return 1;
    first = mkstemp(PATH);
    if (first < 0) { perror("mkstemp"); return 1; }
    second = mkstemp(P2);
    if (second < 0) { perror("mkstemp"); return 1; }
    uint32_t me = (uint32_t)geteuid();

    /* short read: the header promises a 64x32 frame the file does not hold */
    gfx_client c; memset(&c, 0, sizeof c); c.name = "test";
    write_file(64, 32, 1, 0);
    CHECK(gfx_video_def(&c, 1, PATH, me) == 0, "the app's own frame file is opened");
    CHECK(gfx_video_pending(&c), "a new frame is pending");
    draw(&c);
    CHECK(!gfx_video_pending(&c), "a frame that cannot be read is not pending again");
    CHECK(video(&c, 1)->w == 0, "nothing shown for it");
    write_file(64, 32, 2, 1);
    CHECK(gfx_video_pending(&c), "the next frame is pending");
    draw(&c);
    CHECK(!gfx_video_pending(&c) && video(&c, 1)->w == 64, "the next frame is shown");
    write_file(64, 32, 1, 1);
    CHECK(gfx_video_pending(&c), "a player that starts again at the seq once refused is not skipped");
    write_file(16, 16, 3, 0);
    draw(&c);
    CHECK(video(&c, 1)->w == 64 && c.video_bytes == (64 * 32 + 16 * 16) * 3 / 2,
          "a short smaller frame leaves the larger textures charged alongside the smaller upload buffer");
    write_file(16, 16, 4, 1);
    draw(&c);
    CHECK(video(&c, 1)->w == 16 && c.video_bytes == 16 * 16 * 3, "a complete smaller frame releases the difference");
    gfx_client_free(&c);
    CHECK(c.video_bytes == 0, "dropping the video frees its bytes");

    /* owner */
    struct passwd *nobody = getpwnam("nobody");
    if (me == 0 || (nobody && me == nobody->pw_uid))
        CHECK(gfx_video_def(&c, 1, PATH, me + 1) == 0, "another uid can open frames owned by root or nobody");
    else
        CHECK(gfx_video_def(&c, 1, PATH, me + 1) < 0 && strstr(gfx_error(), "is not the app's"), "another uid's frame file is refused");
    CHECK(gfx_video_def(&c, 1, PATH, 0) == 0, "root (bring-up tools) opens any");
    gfx_client_free(&c);

    /* limits: a video counts w*h*3 (its frame in memory and on the GPU): 1080p 5.9 MiB, 2048x2048 12 MiB */
    write_frames(second, 1920, 1080, 1, 1);
    write_file(1920, 1080, 1, 1);
    gfx_video_def(&c, 1, PATH, me); gfx_video_def(&c, 2, P2, me);
    draw(&c);
    CHECK(shown(&c) == 2 && c.video_bytes == (size_t)2 * 1920 * 1080 * 3, "an app shows two 1080p videos");
    write_file(2048, 2048, 2, 1);
    draw(&c);
    CHECK(video(&c, 1)->w == 1920 && c.video_bytes == (size_t)2 * 1920 * 1080 * 3,
          "a size past the app's 12 MiB of video: the frame shown before stays");
    CHECK(!gfx_video_pending(&c), "the refused frame is not pending");
    for (uint32_t id = 1; id <= 8; id++) if (gfx_image_def(&c, 100 + id, 1024, 1024, NULL) < 0) printf("     %s\n", gfx_error());
    CHECK(c.image_bytes == (size_t)32 << 20, "the app's 32 MiB of pictures are its own");
    gfx_video_drop(&c, 2);
    draw(&c);
    CHECK(video(&c, 1)->w == 2048 && c.video_bytes == (size_t)2048 * 2048 * 3, "shown once the other video is dropped");
    gfx_client_free(&c);

    gfx_client k[3]; memset(k, 0, sizeof k);
    int all = 0;
    for (int i = 0; i < 3; i++) {
        k[i].name = "test";
        gfx_video_def(&k[i], 1, PATH, me);
        draw(&k[i]);
        all += shown(&k[i]);
    }
    CHECK(all == 2, "all apps show two 2048x2048 videos (32 MiB of video) and no third");
    write_file(1536, 1536, 3, 0);
    draw(&k[0]);
    write_file(2048, 2048, 4, 1);
    draw(&k[2]);
    CHECK(!shown(&k[2]), "retained textures after a short read count against the shared limit");
    gfx_client on = {0};                                  /* an app on screen: the room of one in the background */
    on.name = "test"; on.rank = GFX_PROTECTED;
    gfx_video_def(&on, 1, PATH, me);
    draw(&on);
    CHECK(shown(&on) == 1 && (k[0].dropped || k[1].dropped) && !(k[0].dropped && k[1].dropped),
          "an app on screen takes video room from one app in the background");
    gfx_client_free(&on);
    for (int i = 0; i < 3; i++) gfx_client_free(&k[i]);

    /* NV12: the same frame as I420 gives the same pixels (each on a video of its own: no I420 plane left on the GPU) */
    gfx_client nc; memset(&nc, 0, sizeof nc); nc.name = "test";
    uint8_t i420[16 * 16 * 4], nv12[16 * 16 * 4];
    write_quads(1, MGU_VIDEO_I420);
    gfx_video_def(&nc, 1, PATH, me);
    draw_read(&nc, i420);
    CHECK(rgb_at(i420, 4, 4, 255, 255, 255) && rgb_at(i420, 12, 4, 255, 24, 0) &&
          rgb_at(i420, 4, 12, 0, 216, 0) && rgb_at(i420, 12, 12, 0, 130, 255),
          "I420 draws all four quadrants in limited-range BT.709");
    gfx_video_drop(&nc, 1);
    write_quads(2, MGU_VIDEO_NV12);
    gfx_video_def(&nc, 1, PATH, me);
    draw_read(&nc, nv12);
    CHECK(video(&nc, 1)->nv12 && video(&nc, 1)->seq == 2, "the NV12 frame is read");
    CHECK(memcmp(i420, nv12, sizeof nv12) == 0, "an NV12 frame draws as the same frame in I420");
    write_quads(3, MGU_VIDEO_I420);
    draw_read(&nc, i420);
    GLuint plane = video(&nc, 1)->tex[2];
    CHECK(glIsTexture(plane), "switching to I420 allocates a V texture");
    write_quads(4, MGU_VIDEO_NV12);
    draw_read(&nc, nv12);
    CHECK(!video(&nc, 1)->tex[2] && !glIsTexture(plane), "switching to NV12 frees the V texture");
    CHECK(!memcmp(i420, nv12, sizeof i420), "switching formats in place keeps the pixels");
    gfx_client_free(&nc);

    printf("%s\n", fails ? "FAILURES" : "video: all ok");
    return fails != 0;
}
