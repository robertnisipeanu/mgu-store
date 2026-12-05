/* When an app whose resources were freed connects anew (pools.c): once in each stretch on screen, protected from its
 * first message when it comes back (by its uid), and never in a loop, two apps on screen over the pools included. */
#include <stdio.h>
#include <string.h>
#include "gfx.h"
#include "pools.h"

static int fails;
#define CHECK(c, msg) do { printf("%s %s\n", (c) ? "ok" : (fails++, "FAIL"), msg); } while (0)
#define SEC 1000000ull

int main(void) {
    struct pools p;
    struct pools_app a, b;
    memset(&p, 0, sizeof p);
    uint64_t t = 100 * SEC;

    /* an app in the background is freed; shown, it is disconnected once and comes back protected before it shows */
    pools_connect(&p, &a, 1000, t);
    CHECK(pools_update(&a, 0, t + SEC) < GFX_PROTECTED, "an app in the background is not protected");
    CHECK(!pools_reconnect(&p, &a, 1000, 1, 0, t + SEC), "freed in the background: not disconnected while hidden");
    pools_update(&a, 1, t + 2 * SEC);
    CHECK(pools_reconnect(&p, &a, 1000, 1, 0, t + 2 * SEC), "shown without what was freed: disconnected");
    CHECK(!pools_connect(&p, &b, 2000, t + 3 * SEC) && pools_update(&b, 0, t + 3 * SEC) < GFX_PROTECTED,
          "another uid gets nothing of it");
    uint64_t rb = pools_update(&b, 1, t + 4 * SEC);       /* another app shown after it came on screen */
    struct pools_app bg;
    pools_connect(&p, &bg, 3000, t + 4 * SEC);
    pools_connect(&p, &a, 1000, t + 5 * SEC);
    uint64_t r = pools_update(&a, 0, t + 5 * SEC);
    CHECK(r > pools_update(&bg, 0, t + 5 * SEC) && r >= GFX_PROTECTED && r < rb,
          "its uid connecting again is protected from its first message, ranked from when it came on screen");
    CHECK(pools_update(&a, 1, t + 5 * SEC + 1) == r, "showing again in that stretch keeps that rank");
    CHECK(!pools_reconnect(&p, &a, 1000, 1, 0, t + 6 * SEC) && (pools_update(&a, 1, t + 6 * SEC), !pools_reconnect(&p, &a, 1000, 1, 1, t + 6 * SEC)),
          "freed again in the same stretch on screen: not disconnected again");
    pools_update(&a, 0, t + 7 * SEC);
    pools_update(&a, 1, t + 8 * SEC);
    CHECK(pools_reconnect(&p, &a, 1000, 1, 1, t + 8 * SEC), "hidden and shown again: it may come back once more");
    CHECK(pools_connect(&p, &a, 1000, t + 9 * SEC) == 1, "it found no room (starved): everything below it is freed first");

    /* came back but never shown: protected for POOLS_BACK_US only; a grant not taken in time lapses */
    pools_update(&a, 0, t + 9 * SEC);
    CHECK(pools_update(&a, 0, t + 9 * SEC + POOLS_BACK_US) < GFX_PROTECTED, "came back, never shown: protected for 30 s only");
    pools_update(&a, 1, t + 50 * SEC);
    pools_reconnect(&p, &a, 1000, 1, 0, t + 50 * SEC);
    pools_connect(&p, &a, 1000, t + 50 * SEC + POOLS_BACK_US);
    CHECK(pools_update(&a, 0, t + 50 * SEC + POOLS_BACK_US) < GFX_PROTECTED, "a connection after 30 s is a new app");

    /* ranks: on screen later ranks higher; in the background, seen more recently ranks higher */
    struct pools_app x, y, z, w;
    pools_connect(&p, &x, 1, t); pools_connect(&p, &y, 2, t); pools_connect(&p, &z, 3, t); pools_connect(&p, &w, 4, t);
    uint64_t rx = pools_update(&x, 1, t + SEC), ry = pools_update(&y, 1, t + 2 * SEC);
    pools_update(&z, 1, t + SEC);
    uint64_t rz = pools_update(&z, 0, t + 3 * SEC), rbg = pools_update(&w, 0, t + 3 * SEC);
    CHECK(ry > rx && rx > rz && rz > rbg, "the app shown later ranks above; a hidden one by when it was last shown");
    CHECK(pools_update(&x, 1, t + 9 * SEC) == rx, "an app's rank holds while it stays on screen");

    /* two apps on screen over the pools (room for one): whoever ranks higher takes it all. Each pass an app shown
       without what was freed is disconnected (pools_reconnect) and comes back; no loop */
    struct { struct pools_app a; uint32_t uid; int dropped, starved, holds, conns; } app[2];
    memset(app, 0, sizeof app);
    app[0].uid = 11; app[1].uid = 12;
    uint64_t now = 1000 * SEC;
    for (int i = 0; i < 2; i++) pools_connect(&p, &app[i].a, app[i].uid, now), app[i].conns = 1;
    for (int pass = 0; pass < 400; pass++, now += SEC / 10) {
        uint64_t rk[2];
        for (int i = 0; i < 2; i++) rk[i] = pools_update(&app[i].a, pass >= 3 * i, now);    /* app 1 shows later */
        for (int i = 0; i < 2; i++) {
            if (!app[i].holds && !app[i].dropped && app[i].a.shown) {          /* it sends its resources */
                int o = 1 - i;
                if (!app[o].holds) app[i].holds = 1;
                else if (rk[o] < rk[i]) { app[o].holds = 0; app[o].dropped = 1; app[i].holds = 1; }
                else { app[i].dropped = 1; app[i].starved = 1; }
            }
        }
        for (int i = 0; i < 2; i++)
            if (pools_reconnect(&p, &app[i].a, app[i].uid, app[i].dropped, app[i].starved, now)) {
                int clean = pools_connect(&p, &app[i].a, app[i].uid, now + SEC / 20);
                app[i].dropped = app[i].starved = app[i].holds = 0; app[i].conns++;
                if (clean) { app[1 - i].holds = 0; app[1 - i].dropped = 1; }
            }
    }
    CHECK(app[0].conns + app[1].conns <= 4 && app[1].holds && !app[0].holds,
          "two apps on screen over the pools: at most one reconnect each, then the one shown later holds the room, no loop");
    return fails ? 1 : 0;
}
