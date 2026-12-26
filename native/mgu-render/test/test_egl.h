#pragma once
#include <EGL/egl.h>
#include <stdio.h>
#include <stdlib.h>
#include "gfx.h"

struct test_egl { EGLDisplay display; EGLSurface surface; EGLContext context; };

static struct test_egl setup_egl(int side, int rgb_bits)
{
    EGLDisplay d = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    EGLint ca[] = { EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                    EGL_RED_SIZE, rgb_bits, EGL_GREEN_SIZE, rgb_bits, EGL_BLUE_SIZE, rgb_bits, EGL_NONE }, n;
    EGLint xa[] = { EGL_CONTEXT_CLIENT_VERSION, 2, EGL_NONE }, pa[] = { EGL_WIDTH, side, EGL_HEIGHT, side, EGL_NONE };
    EGLConfig cfg;
    if (!eglInitialize(d, NULL, NULL) || !eglChooseConfig(d, ca, &cfg, 1, &n) || n < 1 || !eglBindAPI(EGL_OPENGL_ES_API)) {
        puts("FAIL no EGL");
        exit(1);
    }
    EGLContext ctx = eglCreateContext(d, cfg, EGL_NO_CONTEXT, xa);
    EGLSurface pb = eglCreatePbufferSurface(d, cfg, pa);
    if (!ctx || !pb || !eglMakeCurrent(d, pb, pb, ctx) || gfx_init() < 0) {
        puts("FAIL no GL context");
        exit(1);
    }
    return (struct test_egl){ d, pb, ctx };
}
