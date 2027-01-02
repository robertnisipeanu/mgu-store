/* Failed pixel-buffer reads on Mesa, including the RGBA fallback that needs a row conversion. */
#include "../src/embed_gl.c"
#include "test_egl.h"
#include <assert.h>

static int unmaps;
static GLboolean (*driver_unmap)(GLenum);

static void *fail_map(GLenum target, GLintptr offset, GLsizeiptr len, GLbitfield flags)
{
    return NULL;
}

static GLboolean fail_unmap(GLenum target)
{
    unmaps++;
    driver_unmap(target);
    return GL_FALSE;
}

static void draw_red(uint8_t *px)
{
    assert(embed_gl_begin(-1, 16, 16) >= 0);
    glClearColor(1, 0, 0, 1);
    glClear(GL_COLOR_BUFFER_BIT);
    embed_gl_end(-1, px, 16, 16);
}

int main(void)
{
    struct test_egl egl = setup_egl(16, 0);
    for (int fail_on_map = 0; fail_on_map <= 1; fail_on_map++) {
        embed_gl_init(egl.display, egl.surface, egl.context, 1, 0);
        assert(map_range && unmap);
        read_bgra = 0;
        unmaps = 0;
        driver_unmap = unmap;
        unmap = fail_unmap;
        if (fail_on_map) map_range = fail_map;
        uint8_t px[16 * 16 * 4];
        draw_red(px);
        assert(embed_gl_resolve() < 0);
        assert(unmaps == !fail_on_map);
        assert(!strcmp(embed_gl_readback_mode(), "glReadPixels"));
        memset(px, 0, sizeof px);
        draw_red(px);
        assert(!embed_gl_resolve());
        for (size_t i = 0; i < sizeof px; i += 4)
            assert(px[i] == 0 && px[i + 1] == 0 && px[i + 2] == 255);
        assert(glGetError() == GL_NO_ERROR);
        embed_gl_release();
    }
    puts("ok   failed map and unmap reject the frame and retry with glReadPixels");
    return 0;
}
