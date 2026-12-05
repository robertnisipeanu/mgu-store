/* The pools' policy (pools.c): which apps are on screen, how they rank, when one whose resources were freed is
 * disconnected to send them again, and what its next connection gets. */
#include <stdio.h>
#include <string.h>
#include "gfx.h"
#include "pools.h"

static int fails;
#define CHECK(c, msg) do { printf("%s %s\n", (c) ? "ok" : (fails++, "FAIL"), msg); } while (0)
#define SEC 1000000ull

int main(void) {
    /* --- on screen. A legacy layer app (a kit app in the upstream dialect) is on screen only while it asks to show and
       the gate does not hide it: with no app in front (home, navigation, before the gate's first report) the gate
       hides nothing, and a hidden app stays hidden. An app the gate decides for is on screen while in front, from
       its first message. Nothing is on screen before its HELLO */
    CHECK(!pools_on_screen(1, 0, 1, 0), "a legacy app hidden with no app in front is not on screen");
    CHECK(pools_on_screen(1, 0, 1, 1) && !pools_on_screen(1, 0, 0, 1), "a legacy app is on screen while it shows and the gate does not hide it");
    CHECK(pools_on_screen(1, 1, 1, 0) && !pools_on_screen(1, 1, 0, 1), "an app the gate decides for is on screen while in front, before it shows");
    CHECK(!pools_on_screen(0, 0, 1, 1) && !pools_on_screen(0, 1, 1, 1), "nothing is on screen before its HELLO");

    /* --- ranks: on screen later ranks higher; equal times are told apart by the tie; hidden ones by when last shown */
    struct pools p;
    memset(&p, 0, sizeof p);
    uint64_t t = 100 * SEC;
    struct pools_app a, b, c, d;
    pools_connect(&a, t); pools_connect(&b, t); pools_connect(&c, t); pools_connect(&d, t);
    uint64_t ra = pools_update(&a, 1, 3, t + SEC), rb = pools_update(&b, 1, 5, t + SEC);
    CHECK(ra >= GFX_PROTECTED && rb >= GFX_PROTECTED && ra != rb && rb > ra, "two apps shown in the same pass rank apart (by their tie)");
    uint64_t rc = pools_update(&c, 1, 1, t + 2 * SEC);
    CHECK(rc > rb, "the app shown later ranks above");
    pools_update(&d, 1, 2, t + SEC / 2);
    uint64_t rd = pools_update(&d, 0, 2, t + 3 * SEC);
    struct pools_app e; pools_connect(&e, t);
    CHECK(rd < GFX_PROTECTED && rd > pools_update(&e, 0, 4, t + 3 * SEC), "hidden apps rank by when they were last shown");
    CHECK(pools_update(&a, 1, 3, t + 9 * SEC) == ra, "an app's rank holds while it stays on screen");

    /* --- recovery. Freed while not protected: disconnected as soon as it is on screen. Freed while protected (an
       app on screen later took the room): disconnected once it ranks highest on screen */
    CHECK(!pools_recover(&d, 1, 0, rd, rc), "freed in the background: not disconnected while hidden");
    uint64_t rd2 = pools_update(&d, 1, 2, t + 4 * SEC);
    CHECK(pools_recover(&d, 1, 0, rd2, rd2), "freed in the background, then shown: disconnected at once");
    CHECK(pools_recover(&a, 1, 0, ra, rc), "...even when another app on screen ranks above it");
    CHECK(!pools_recover(&a, 1, 1, ra, rc), "freed by an app on screen later: not while that app ranks above it");
    CHECK(pools_recover(&a, 1, 1, ra, ra), "...but once it ranks highest on screen (the later app left)");
    CHECK(!pools_recover(&a, 0, 0, ra, ra), "nothing freed: nothing to do");

    /* --- coming back. The grant is the same uid's and app id's, within 30 s: protected from HELLO, ranked from when it
       came on screen, until it shows (then on screen from that time) or 10 s pass */
    pools_left(&p, &a, 0, "game", t + 10 * SEC);
    struct pools_app probe, other, back;
    pools_connect(&probe, t + 11 * SEC);
    pools_hello(&p, &probe, 0, "mgu-render-check", t + 11 * SEC);
    CHECK(pools_update(&probe, 0, 7, t + 11 * SEC) < GFX_PROTECTED, "another app of the same uid takes nothing of it");
    pools_connect(&other, t + 11 * SEC);
    pools_hello(&p, &other, 1000, "game", t + 11 * SEC);
    CHECK(pools_update(&other, 0, 8, t + 11 * SEC) < GFX_PROTECTED, "the same app id from another uid takes nothing of it");
    pools_connect(&back, t + 13 * SEC);
    pools_hello(&p, &back, 0, "game", t + 13 * SEC);
    uint64_t rback = pools_update(&back, 0, 3, t + 13 * SEC);
    CHECK(rback == ra && rback < rc, "its own next connection is protected from HELLO, ranked from when it came on screen");
    CHECK(pools_update(&back, 1, 3, t + 14 * SEC) == ra, "it shows: the same stretch on screen, the same rank");
    struct pools_app late;
    pools_left(&p, &a, 0, "game", t + 20 * SEC);
    pools_connect(&late, t + 51 * SEC);
    pools_hello(&p, &late, 0, "game", t + 51 * SEC);
    CHECK(pools_update(&late, 0, 3, t + 51 * SEC) < GFX_PROTECTED, "a connection after 30 s is a new app");
    struct pools_app slow;
    pools_left(&p, &a, 0, "game", t + 60 * SEC);
    pools_connect(&slow, t + 61 * SEC);
    pools_hello(&p, &slow, 0, "game", t + 61 * SEC);
    CHECK(pools_update(&slow, 0, 3, t + 61 * SEC + POOLS_HOLD_US) < GFX_PROTECTED, "back but never shown: protected for 10 s only");

    /* --- leaving during the reconnect and coming back: the app is disconnected on screen, the user goes to another app
       before it is back; its new connection comes in hidden and is freed by the app in front (while its grant still
       protects it, or after); the user comes back to it: it is disconnected again, to send everything */
    struct pools_app st, y;
    pools_connect(&y, t + 70 * SEC);
    pools_left(&p, &a, 0, "game", t + 70 * SEC);
    pools_connect(&st, t + 73 * SEC);
    pools_hello(&p, &st, 0, "game", t + 73 * SEC);
    uint64_t rst = pools_update(&st, 0, 1, t + 73 * SEC), ry = pools_update(&y, 1, 2, t + 73 * SEC);
    CHECK(rst >= GFX_PROTECTED && rst < ry && !pools_recover(&st, 1, 1, rst, ry), "it comes back hidden and is freed by the app in front: nothing while hidden");
    pools_update(&y, 0, 2, t + 80 * SEC);                 /* the user leaves that app */
    rst = pools_update(&st, 1, 1, t + 80 * SEC);
    CHECK(pools_recover(&st, 1, 1, rst, rst), "the user comes back to it: disconnected again");
    struct pools_app st2;
    pools_left(&p, &st, 0, "game", t + 90 * SEC);
    pools_connect(&st2, t + 93 * SEC);
    pools_hello(&p, &st2, 0, "game", t + 93 * SEC);
    uint64_t r2 = pools_update(&st2, 0, 1, t + 93 * SEC + POOLS_HOLD_US);        /* its grant over: freed unprotected */
    CHECK(r2 < GFX_PROTECTED && !pools_recover(&st2, 1, 0, r2, ry), "freed after its grant ended: nothing while hidden");
    r2 = pools_update(&st2, 1, 1, t + 120 * SEC);
    CHECK(pools_recover(&st2, 1, 0, r2, ry), "shown again: disconnected again at once");
    return fails ? 1 : 0;
}
