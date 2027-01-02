/* Renderer settings and local overrides. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "config.h"

static int fails, checks;
#define CHECK(c, ...) do { checks++; if (!(c)) { fails++; printf("FAIL "); printf(__VA_ARGS__); printf("\n"); } } while (0)

int main(void)
{
    struct cfg c;
    cfg_defaults(&c);
    CHECK(cfg_fps(&c, "robertn_store") == 0, "the default: each app its own rate");
    CHECK(cfg_set_pair(&c, "fps.robertn_store = 60") == 0 && cfg_fps(&c, "robertn_store") == 60, "an app's own");
    CHECK(cfg_fps(&c, "doom") == 0, "the others keep theirs");
    CHECK(cfg_set_pair(&c, "fps=30") == 0 && cfg_fps(&c, "doom") == 30 && cfg_fps(&c, "robertn_store") == 60, "the global one, an app's own over it");
    CHECK(cfg_set_pair(&c, "fps.robertn_store=30") == 0 && cfg_fps(&c, "robertn_store") == 30 && c.n_app_fps == 1, "set again, not added");
    CHECK(cfg_set_pair(&c, "fps=2000") < 0 && cfg_set_pair(&c, "fps.x=-1") < 0 && cfg_set_pair(&c, "fps.=60") < 0, "out of range refused");
    for (int i = 0; i < CFG_MAX_APP_FPS; i++) {
        char kv[32];
        snprintf(kv, sizeof kv, "fps.app%d=60", i);
        cfg_set_pair(&c, kv);
    }
    CHECK(c.n_app_fps == CFG_MAX_APP_FPS, "at most %d apps", CFG_MAX_APP_FPS);
    CHECK(cfg_set_pair(&c, "embed_area=1,2,3,4") == 0, "custom page box");
    CHECK(cfg_set_pair(&c, "embed_area=5,6,0,8") < 0 && cfg_set_pair(&c, "embed_area=5,6,7,0") < 0 &&
          !memcmp(c.embed_area, (int[]){1,2,3,4}, sizeof c.embed_area), "empty page box leaves fallback intact");
    CHECK(cfg_set_pair(&c, "app_area=0,0,0,0") == 0 && cfg_set_pair(&c, "touch_area=auto") == 0, "automatic rectangles");
    CHECK(cfg_set_pair(&c, "shared_yield=/one, /two") == 0, "two services");
    char long_path[160];
    snprintf(long_path, sizeof long_path, "/other, /%0127d", 0);
    CHECK(cfg_set(&c, "shared_yield", long_path) < 0 && cfg_set_pair(&c, "shared_yield=a,b,c,d,e,f,g,h,i") < 0 &&
          c.n_shared_yield == 2 && !strcmp(c.shared_yield[0], "/one") && !strcmp(c.shared_yield[1], "/two"),
          "long path or excess services leave the service list intact");
    CHECK(cfg_set_pair(&c, "shared_yield=") == 0 && !c.n_shared_yield, "empty service list");
    CHECK(cfg_set_pair(&c, "yield_surfaces=0x197, 408 0xffffffff") == 0, "mixed surface IDs");
    const char *bad[] = { "1, bad, 3", "2x", "1+2", "-1", "4294967296", "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17" };
    for (size_t i = 0; i < sizeof bad / sizeof *bad; i++)
        CHECK(cfg_set(&c, "yield_surfaces", bad[i]) < 0 && c.n_yield == 3 && c.yield_surfaces[0] == 0x197 &&
              c.yield_surfaces[1] == 408 && c.yield_surfaces[2] == UINT32_MAX, "bad surface list '%s' ignored", bad[i]);
    CHECK(cfg_set_pair(&c, "yield_surfaces= ") == 0 && !c.n_yield, "empty surface list");
    {
        char p[] = "/tmp/mgu-render-local-XXXXXX";
        int fd = mkstemp(p);
        FILE *f = fdopen(fd, "w");
        fprintf(f, "shared_yield=/other,%500s/%0127d\n", "", 0);
        fputs("touch_area = 84,0,1836,720\nnot a pair\nlocal_conf = /elsewhere\n", f);
        fclose(f);
        cfg_defaults(&c);
        snprintf(c.local_conf, sizeof c.local_conf, "%s", p);
        CHECK(cfg_load_local(&c) < 0 && c.touch_area[1] == 0 && c.touch_area[3] == 720, "local file: good lines applied, the bad one reported");
        CHECK(c.n_shared_yield == 3 && strcmp(c.shared_yield[0], "/other"), "long line does not install a list prefix");
        CHECK(!strcmp(c.local_conf, p), "local file cannot point elsewhere");
        unlink(p);
        CHECK(cfg_load_local(&c) == 0, "absent local file: nothing to do");
    }
    printf("test_config: %d checks, %d failed\n", checks, fails);
    return fails != 0;
}
