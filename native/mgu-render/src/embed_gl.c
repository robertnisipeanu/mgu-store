/*
 * Embed mode's GL side (embed_gl.h).
 *
 * Zero-copy buffers are GBM buffer objects (libgbm, loaded when first needed: without it, or without a DRM device,
 * embed reads back), linear XRGB8888, so the compositor imports them by fd, stride and format alone (wl_drm's
 * create_prime_buffer has no modifiers). Each is imported into our own EGL display as an EGLImage, the texture of an
 * FBO. A frame's GL commands are flushed before it is committed; the GPU driver's implicit sync orders the
 * compositor's reads after them. With embed_finish the frame waits for the GPU (glFinish) instead, for a driver
 * whose buffers carry no implicit fence.
 *
 * Built with -DMGU_FAKE_DMABUF (test/test_embed.c), a "dmabuf" is a memfd that the frame is read into unturned, so
 * a mock compositor sees the bytes a GPU would have written there.
 */
#define _GNU_SOURCE
#include "embed_gl.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <GLES2/gl2ext.h>

#include "gfx.h"
#include "log.h"
#include "proto.h"

#define MAXBUF 4
#define NGSETS 2                               /* buffer sets kept, one per size (embed.c's sets) */
#define FOURCC_XRGB8888 0x34325258u            /* 'X' 'R' '2' '4' */
#ifndef GL_PIXEL_PACK_BUFFER
#define GL_PIXEL_PACK_BUFFER 0x88EB
#define GL_STREAM_READ 0x88E1
#define GL_MAP_READ_BIT 0x0001
#endif

static EGLDisplay dpy;
static EGLSurface surf;
static EGLContext ctx;
static int want_pbo, want_finish, read_bgra, inited;

/* readback */
static GLuint rb_tex, rb_fbo, pbo;
static uint8_t *rb_px;                          /* sync readback's rows, when not read as BGRA */
static uint8_t *pend_px;                        /* a started pixel-buffer readback's destination */
static int pend_w, pend_h;
static void *(*map_range)(GLenum, GLintptr, GLsizeiptr, GLbitfield);
static GLboolean (*unmap)(GLenum);

/* zero-copy: a set of buffers for each size, made once and kept for later connections */
#ifndef MGU_FAKE_DMABUF
struct gbm_device;
struct gbm_bo;
#endif
struct gbuf {
    int fd; uint32_t stride; GLuint tex, fbo; EGLImageKHR img; uint8_t *map;
#ifndef MGU_FAKE_DMABUF
    struct gbm_bo *bo;
#endif
};
static struct gset { int n, w, h; struct gbuf B[MAXBUF]; } G[NGSETS];
static int g_last;                              /* the set asked for last */
static char failed[160];                        /* making buffers of fail_w x fail_h failed: why (not tried again) */
static int fail_w, fail_h;

static struct gset *gset_of(int w, int h)
{
    for (int k = 0; k < NGSETS; k++) if (G[k].n && G[k].w == w && G[k].h == h) return &G[k];
    return NULL;
}

static void current(void) { eglMakeCurrent(dpy, surf, surf, ctx); }

static void setup(void)
{
    if (inited) return;
    inited = 1;
    const char *ext = (const char *)glGetString(GL_EXTENSIONS);
    const char *ver = (const char *)glGetString(GL_VERSION);
    read_bgra = ext && strstr(ext, "GL_EXT_read_format_bgra") != NULL;
    if (want_pbo && ver && !strncmp(ver, "OpenGL ES 3", 11)) {
        map_range = (void *(*)(GLenum, GLintptr, GLsizeiptr, GLbitfield))eglGetProcAddress("glMapBufferRange");
        unmap = (GLboolean (*)(GLenum))eglGetProcAddress("glUnmapBuffer");
    }
}

void embed_gl_init(EGLDisplay d, EGLSurface s, EGLContext c, int use_pbo, int finish)
{
    dpy = d; surf = s; ctx = c; want_pbo = use_pbo; want_finish = finish;
    current();
    setup();
}

const char *embed_gl_readback_mode(void) { return map_range && unmap ? "pixel buffer" : "glReadPixels"; }

/* ---------------- zero-copy buffers ---------------- */
#ifndef MGU_FAKE_DMABUF
static struct {
    struct gbm_device *(*create_device)(int);
    struct gbm_bo *(*bo_create)(struct gbm_device *, uint32_t, uint32_t, uint32_t, uint32_t);
    void (*bo_destroy)(struct gbm_bo *);
    int (*bo_get_fd)(struct gbm_bo *);
    uint32_t (*bo_get_stride)(struct gbm_bo *);
} gbm;
static PFNEGLDESTROYIMAGEKHRPROC destroy_image;
#define GBM_BO_USE_RENDERING (1 << 2)
#define GBM_BO_USE_LINEAR (1 << 4)

static int alloc_bo(struct gbuf *b, int w, int h, char *why, size_t len)
{
    static struct gbm_device *dev;
    if (!dev) {
        void *lib = dlopen("libgbm.so.1", RTLD_NOW | RTLD_LOCAL);
        if (!lib) { snprintf(why, len, "no libgbm: %s", dlerror()); return -1; }
        gbm.create_device = (struct gbm_device *(*)(int))dlsym(lib, "gbm_create_device");
        gbm.bo_create = (struct gbm_bo *(*)(struct gbm_device *, uint32_t, uint32_t, uint32_t, uint32_t))dlsym(lib, "gbm_bo_create");
        gbm.bo_destroy = (void (*)(struct gbm_bo *))dlsym(lib, "gbm_bo_destroy");
        gbm.bo_get_fd = (int (*)(struct gbm_bo *))dlsym(lib, "gbm_bo_get_fd");
        gbm.bo_get_stride = (uint32_t (*)(struct gbm_bo *))dlsym(lib, "gbm_bo_get_stride");
        if (!gbm.create_device || !gbm.bo_create || !gbm.bo_get_fd || !gbm.bo_get_stride) {
            dlclose(lib);
            snprintf(why, len, "libgbm lacks gbm_bo_get_fd / gbm_bo_get_stride");
            return -1;
        }
        const char *node = "/dev/dri/renderD128";
        int fd = open(node, O_RDWR | O_CLOEXEC);
        if (fd < 0) { node = "/dev/dri/card0"; fd = open(node, O_RDWR | O_CLOEXEC); }
        if (fd < 0) { snprintf(why, len, "no DRM device: %s", strerror(errno)); return -1; }
        dev = gbm.create_device(fd);
        if (!dev) { close(fd); snprintf(why, len, "gbm_create_device(%s) failed", node); return -1; }
        log_info("embed: buffers from %s", node);
    }
    struct gbm_bo *bo = gbm.bo_create(dev, (uint32_t)w, (uint32_t)h, FOURCC_XRGB8888, GBM_BO_USE_RENDERING | GBM_BO_USE_LINEAR);
    if (!bo) { snprintf(why, len, "gbm_bo_create %dx%d XRGB8888 linear failed", w, h); return -1; }
    b->bo = bo;
    b->fd = gbm.bo_get_fd(bo);                 /* kept, with the bo and the image, for later connections */
    b->stride = gbm.bo_get_stride(bo);
    if (b->fd < 0) { snprintf(why, len, "gbm_bo_get_fd failed"); return -1; }
    static PFNEGLCREATEIMAGEKHRPROC create_image;
    static PFNGLEGLIMAGETARGETTEXTURE2DOESPROC target_tex;
    if (!create_image) {
        const char *ext = eglQueryString(dpy, EGL_EXTENSIONS);
        if (!ext || !strstr(ext, "EGL_EXT_image_dma_buf_import")) { snprintf(why, len, "EGL lacks EGL_EXT_image_dma_buf_import"); return -1; }
        create_image = (PFNEGLCREATEIMAGEKHRPROC)eglGetProcAddress("eglCreateImageKHR");
        destroy_image = (PFNEGLDESTROYIMAGEKHRPROC)eglGetProcAddress("eglDestroyImageKHR");
        target_tex = (PFNGLEGLIMAGETARGETTEXTURE2DOESPROC)eglGetProcAddress("glEGLImageTargetTexture2DOES");
        if (!create_image || !target_tex) { create_image = NULL; snprintf(why, len, "no eglCreateImageKHR / glEGLImageTargetTexture2DOES"); return -1; }
    }
    EGLint a[] = { EGL_WIDTH, w, EGL_HEIGHT, h, EGL_LINUX_DRM_FOURCC_EXT, (EGLint)FOURCC_XRGB8888,
                   EGL_DMA_BUF_PLANE0_FD_EXT, b->fd, EGL_DMA_BUF_PLANE0_OFFSET_EXT, 0,
                   EGL_DMA_BUF_PLANE0_PITCH_EXT, (EGLint)b->stride, EGL_NONE };
    b->img = create_image(dpy, EGL_NO_CONTEXT, EGL_LINUX_DMA_BUF_EXT, NULL, a);
    if (b->img == EGL_NO_IMAGE_KHR) { snprintf(why, len, "eglCreateImageKHR(dmabuf) failed 0x%x", eglGetError()); return -1; }
    glGenTextures(1, &b->tex);
    glBindTexture(GL_TEXTURE_2D, b->tex);
    target_tex(GL_TEXTURE_2D, (GLeglImageOES)b->img);
    return 0;
}
#else
static int alloc_bo(struct gbuf *b, int w, int h, char *why, size_t len)
{
    b->stride = (uint32_t)w * 4;
    b->fd = (int)syscall(SYS_memfd_create, "fake-dmabuf", 1u);
    if (b->fd < 0 || ftruncate(b->fd, (off_t)b->stride * h) < 0 ||
        (b->map = mmap(NULL, (size_t)b->stride * h, PROT_READ | PROT_WRITE, MAP_SHARED, b->fd, 0)) == MAP_FAILED) {
        b->map = NULL;
        snprintf(why, len, "memfd: %s", strerror(errno));
        return -1;
    }
    glGenTextures(1, &b->tex);
    glBindTexture(GL_TEXTURE_2D, b->tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    return 0;
}
#endif

static void free_bo(struct gbuf *b, int h)
{
    if (b->fbo) { glDeleteFramebuffers(1, &b->fbo); b->fbo = 0; }
    if (b->tex) { glDeleteTextures(1, &b->tex); b->tex = 0; }
#ifndef MGU_FAKE_DMABUF
    if (b->img != EGL_NO_IMAGE_KHR && destroy_image) destroy_image(dpy, b->img);
    b->img = EGL_NO_IMAGE_KHR;
    if (b->bo && gbm.bo_destroy) gbm.bo_destroy(b->bo);
    b->bo = NULL;
#else
    if (b->map) { munmap(b->map, (size_t)b->stride * h); b->map = NULL; }
#endif
    if (b->fd >= 0) { close(b->fd); b->fd = -1; }
    b->stride = 0;
}

static void free_set(struct gset *g, int upto)
{
    for (int i = 0; i < upto; i++) free_bo(&g->B[i], g->h);
    g->n = 0; g->w = 0; g->h = 0;
}

int embed_gl_buffers(int n, int w, int h, int fd[], uint32_t stride[], char *why, size_t len)
{
    if (n > MAXBUF) n = MAXBUF;
    if (failed[0] && w == fail_w && h == fail_h) { snprintf(why, len, "%s", failed); return -1; }
    struct gset *g = gset_of(w, h);
    if (!g) {                                   /* a new size: a free set, else the one not asked for last */
        for (int k = 0; k < NGSETS && !g; k++) if (!G[k].n) g = &G[k];
        if (!g) {
            g = &G[(g_last + 1) % NGSETS];
            current();
            glFinish();
            log_info("embed: the %d GPU buffers %dx%d freed", g->n, g->w, g->h);
            free_set(g, g->n);
        }
    }
    g_last = (int)(g - G);
    current();
    setup();
    for (int i = g->n; i < n; i++) {
        struct gbuf *b = &g->B[i];
        b->fd = -1;
        b->img = EGL_NO_IMAGE_KHR;
        if (alloc_bo(b, w, h, why, len) < 0) goto fail;
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
        glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
        glGenFramebuffers(1, &b->fbo);
        glBindFramebuffer(GL_FRAMEBUFFER, b->fbo);
        glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, b->tex, 0);
        GLenum st = glCheckFramebufferStatus(GL_FRAMEBUFFER);
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        if (st != GL_FRAMEBUFFER_COMPLETE) { snprintf(why, len, "dmabuf framebuffer incomplete 0x%x", st); goto fail; }
        g->n = i + 1; g->w = w; g->h = h;
    }
    for (int i = 0; i < n; i++) { fd[i] = g->B[i].fd; stride[i] = g->B[i].stride; }
    return 0;
fail:
    g->h = h;
    free_set(g, g->n + 1);
    snprintf(failed, sizeof failed, "%s", why);
    fail_w = w; fail_h = h;
    return -1;
}

/* ---------------- drawing ---------------- */
static int rb_w, rb_h;                          /* the readback target's size */
static void free_readback(void)
{
    pend_px = NULL;                             /* a started readback was for the target going */
    if (rb_fbo) glDeleteFramebuffers(1, &rb_fbo);
    if (rb_tex) glDeleteTextures(1, &rb_tex);
    if (pbo) glDeleteBuffers(1, &pbo);
    free(rb_px);
    rb_fbo = 0; rb_tex = 0; pbo = 0; rb_px = NULL; rb_w = 0; rb_h = 0;
}

/* the readback target: made for the size drawn at, made again for another */
static int readback_target(int w, int h)
{
    if (rb_fbo && (w != rb_w || h != rb_h)) free_readback();
    if (rb_fbo) { glBindFramebuffer(GL_FRAMEBUFFER, rb_fbo); return 0; }
    rb_w = w; rb_h = h;
    if (!read_bgra && !(map_range && unmap) && !(rb_px = malloc((size_t)w * h * 4))) return -1;
    glGenTextures(1, &rb_tex); glBindTexture(GL_TEXTURE_2D, rb_tex);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, NULL);
    glGenFramebuffers(1, &rb_fbo); glBindFramebuffer(GL_FRAMEBUFFER, rb_fbo);
    glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, rb_tex, 0);
    if (glCheckFramebufferStatus(GL_FRAMEBUFFER) != GL_FRAMEBUFFER_COMPLETE) {
        log_error("embed: framebuffer incomplete");
        glBindFramebuffer(GL_FRAMEBUFFER, 0);
        glDeleteFramebuffers(1, &rb_fbo); rb_fbo = 0;
        glDeleteTextures(1, &rb_tex); rb_tex = 0;
        free(rb_px); rb_px = NULL;
        return -1;
    }
    if (map_range && unmap) {
        glGenBuffers(1, &pbo);
        glBindBuffer(GL_PIXEL_PACK_BUFFER, pbo);
        glBufferData(GL_PIXEL_PACK_BUFFER, (GLsizeiptr)w * h * 4, NULL, GL_STREAM_READ);
        glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
    }
    return 0;
}

int embed_gl_begin(int gpu, int w, int h)
{
    current();
    setup();
    struct gset *g = gset_of(w, h);
    if (g && gpu >= 0 && gpu < g->n) glBindFramebuffer(GL_FRAMEBUFFER, g->B[gpu].fbo);
    else if (readback_target(w, h) < 0) return -1;
    return GFX_CLEAR | GFX_TOP_DOWN;
}

/* rows as read (top-down, drawn so), RGBA or BGRA -> XRGB8888 (bytes B G R X) */
static void convert(uint8_t *dst, const uint8_t *s, int w, int h, int bgra)
{
    size_t n = (size_t)w * h;
    if (bgra) { memcpy(dst, s, n * 4); return; }
    for (size_t i = 0; i < n; i++) {                    /* (dst may be s) */
        uint8_t r = s[i * 4], g = s[i * 4 + 1], b = s[i * 4 + 2];
        dst[i * 4] = b; dst[i * 4 + 1] = g; dst[i * 4 + 2] = r; dst[i * 4 + 3] = 255;
    }
}

static void read_into(uint8_t *dst, int w, int h)
{
    if (read_bgra) { glReadPixels(0, 0, w, h, GL_BGRA_EXT, GL_UNSIGNED_BYTE, dst); return; }
    glReadPixels(0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, rb_px);
    convert(dst, rb_px, w, h, 0);
}

void embed_gl_end(int gpu, uint8_t *px, int w, int h)
{
    struct gset *g = gset_of(w, h);
    if (g && gpu >= 0 && gpu < g->n) {
#ifdef MGU_FAKE_DMABUF
        glReadPixels(0, 0, w, h, read_bgra ? GL_BGRA_EXT : GL_RGBA, GL_UNSIGNED_BYTE, g->B[gpu].map);
        if (!read_bgra) convert(g->B[gpu].map, g->B[gpu].map, w, h, 0);
#else
        if (want_finish) glFinish();
        else glFlush();
#endif
    } else if (pbo) {
        glBindBuffer(GL_PIXEL_PACK_BUFFER, pbo);
        glReadPixels(0, 0, w, h, read_bgra ? GL_BGRA_EXT : GL_RGBA, GL_UNSIGNED_BYTE, NULL);
        glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
        glFlush();
        pend_px = px; pend_w = w; pend_h = h;
    } else {
        read_into(px, w, h);
    }
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
}

/* the picture is image 1 of the app's (g), drawn to the nearest pixel over opaque black: the GL driver writes the
   dmabuf, so it need not be mappable, and the compositor gets a finished frame as from a GL draw */
int embed_gl_picture(gfx_client *g, int gpu, const uint8_t *rgba, int pw, int ph, const int img[4], int w, int h)
{
    struct gset *gs = gset_of(w, h);
    if (!gs || gpu < 0 || gpu >= gs->n) return -1;
    current();
    setup();
    for (int k = 0; k < 8 && glGetError() != GL_NO_ERROR; k++) {}   /* only this picture's errors count below */
    g->upstream_ops = 1;
    if (gfx_image_upstream(g, 1, pw, ph, rgba) < 0) { log_warn("embed: %s", gfx_error()); return -1; }
    float f[4] = { (float)img[0], (float)img[1], (float)img[2], (float)img[3] };
    uint32_t ops[9] = { OP_CLEAR, 0x000000ffu, OP_IMAGE, 1, 0 };
    memcpy(&ops[5], f, sizeof f);
    glBindFramebuffer(GL_FRAMEBUFFER, gs->B[gpu].fbo);
    gfx_xf xf = { 1, 0, 0 };
    gfx_draw(g, &xf, w, h, ops, 9, GFX_TOP_DOWN);
    embed_gl_end(gpu, NULL, w, h);
    GLenum e = glGetError();
    if (e != GL_NO_ERROR) log_warn("embed: drawing pixels into a GPU buffer: GL error 0x%x", e);
    return e == GL_NO_ERROR ? 0 : -1;
}

void embed_gl_resolve(void)
{
    if (!pend_px) return;
    current();
    glBindBuffer(GL_PIXEL_PACK_BUFFER, pbo);
    const uint8_t *s = map_range(GL_PIXEL_PACK_BUFFER, 0, (GLsizeiptr)pend_w * pend_h * 4, GL_MAP_READ_BIT);
    if (s) convert(pend_px, s, pend_w, pend_h, read_bgra);
    else log_warn("embed: mapping the pixel buffer failed 0x%x", glGetError());
    unmap(GL_PIXEL_PACK_BUFFER);
    glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
    pend_px = NULL;
}

void embed_gl_cancel(void) { pend_px = NULL; }
