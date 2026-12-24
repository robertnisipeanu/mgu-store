/* The pools' policy (pools.c): which apps are on screen and protected, how they rank, when one whose resources were
 * freed is disconnected to send them again, and what its next connection gets. Apps here are what main.c tells
 * pools.c of each client; the pools' own freeing (gfx.c) is stood in for by setting dropped, dropped_protected and
 * dropped_for as gfx.c sets them. */
#include <stdio.h>
#include <string.h>
#include "gfx.h"
#include "pools.h"

static int fails;
#define CHECK(c, msg) do { printf("%s %s\n", (c) ? "ok" : (fails++, "FAIL"), msg); } while (0)
#define SEC 1000000ull

static struct pools p;
static gfx_client g[6];
static struct pools_app a[6];
static struct pools_app *v[6];
static int n;
static uint64_t now = 100 * SEC;

static void connect_(int i) { memset(&g[i], 0, sizeof g[i]); pools_connect(&p, &a[i], &g[i]); a[i].known = 1; a[i].in_front = 1; }
static void refresh(void) { pools_refresh(&p, v, n, now); }
static void pass(void) { now += SEC; refresh(); }
static int recover(int i) { return pools_recover(&p, v, n, i, now); }
/* i frees j for its room, as gfx.c does */
static void frees(int i, int j) { g[j].dropped = 1; g[j].dropped_protected = g[j].rank >= GFX_PROTECTED; g[j].dropped_for = g[i].rank; }
/* i disconnects to recover and its next connection says HELLO after `after` */
static void comes_back(int i, uint32_t uid, const char *app, uint64_t after) {
    pools_left(&p, &a[i], uid, app, now);
    int gate = a[i].gate, front = a[i].in_front, vis = a[i].visible, dbr = a[i].dbr;
    now += after;
    connect_(i);
    a[i].gate = gate; a[i].in_front = front; a[i].visible = vis; a[i].dbr = dbr;
    pools_hello(&p, &a[i], uid, app, now);
}
static void reset(int count) {
    memset(&p, 0, sizeof p);
    n = count;
    for (int i = 0; i < n; i++) { v[i] = &a[i]; connect_(i); }
}

int main(void) {
    /* --- on screen. A legacy layer app (a kit app in the upstream dialect) is on screen only while it asks to show and
       the gate does not hide it: with no app in front the gate hides nothing, and a hidden app stays hidden. An app
       the gate decides for is on screen while in front, from its first message. Nothing is before its first message */
    reset(3);
    a[0].visible = 0;                                     /* legacy, hidden, no app in front */
    a[1].gate = 1; a[1].in_front = 1;                     /* native, in front, not yet asked to show */
    a[2].gate = 1; a[2].known = 0;                        /* nothing said yet */
    refresh();
    CHECK(g[0].rank < GFX_PROTECTED, "a hidden legacy app with no app in front is not protected");
    CHECK(g[1].rank >= POOLS_ON_SCREEN, "an app the gate has in front is on screen before it asks to show");
    CHECK(g[2].rank < GFX_PROTECTED, "nothing is on screen before its first message (its HELLO)");
    a[0].visible = 1; a[0].in_front = 0; pass();
    CHECK(g[0].rank < GFX_PROTECTED, "a legacy app the gate hides is not on screen though it asks to show");

    /* --- ranks: from one sequence, all apart; on screen later ranks higher; hidden ones by when last on screen */
    reset(4);
    a[0].gate = a[1].gate = 1;
    refresh();                                            /* both come on screen in one pass */
    CHECK(g[0].rank != g[1].rank && g[0].rank >= POOLS_ON_SCREEN && g[1].rank >= POOLS_ON_SCREEN, "apps on screen from one pass rank apart");
    a[2].gate = 1; pass();
    CHECK(g[2].rank > g[1].rank && g[2].rank > g[0].rank, "the app on screen later ranks above");
    uint64_t r0 = g[0].rank;
    pass(); pass();
    CHECK(g[0].rank == r0, "an app's rank holds while it stays on screen");
    a[1].in_front = 0; pass();
    CHECK(g[1].rank < GFX_PROTECTED && g[1].rank > g[3].rank, "one that left ranks above one never on screen");

    /* --- display-bridge: kept only while on screen; one freed before it ever showed (its HELLO pixmap, hidden) is not
       disconnected while hidden, and is, once on screen; its next connection is protected from HELLO */
    reset(2);
    a[0].dbr = 1; a[0].visible = 0;                       /* uid 0: no gate; HELLO came, SHOW not yet */
    a[1].gate = 1; refresh();
    CHECK(!g[0].keep && g[0].rank < GFX_PROTECTED, "a display-bridge app before its SHOW is neither kept nor protected");
    frees(1, 0); pass();
    CHECK(!recover(0), "its HELLO pixmap freed: nothing while hidden");
    a[0].visible = 1; pass();
    CHECK(g[0].keep && recover(0), "it shows: kept from now on, and disconnected to send everything again");
    uint64_t rd = g[0].rank;
    comes_back(0, 0, "display-bridge app (uid 0)", SEC);
    a[0].visible = 0; refresh();
    CHECK(g[0].rank == rd && !g[0].keep, "its next connection keeps its place from HELLO, before it shows again");

    /* --- recovery waits for the app that took the room, nothing else: another app ranked higher that stays on
       screen (an overlay, a tool holding nothing) does not hold it back once that one left */
    reset(3);
    a[0].gate = 1; refresh();                             /* X */
    a[1].gate = 1; pass();                                /* Y */
    a[2].gate = 1; pass();                                /* an overlay above both, holding nothing */
    frees(1, 0); pass();
    CHECK(!recover(0), "freed by an app on screen later: not while that app is on screen");
    a[1].in_front = 0; pass();
    CHECK(recover(0), "that app leaves: disconnected to recover, though the overlay ranks above");

    /* --- an app coming back keeps its place before it shows while nothing hides it; when the gate has another app in
       front (a legacy app it hides) it has none */
    reset(3);
    a[1].gate = 1; refresh();                             /* an app on screen first */
    a[0].visible = 1; pass();                             /* a legacy app shows after it */
    uint64_t rl = g[0].rank;
    comes_back(0, 0, "game", SEC);
    a[0].visible = 0; refresh();
    CHECK(g[0].rank == rl && g[0].rank > g[1].rank, "coming back, its place is kept before it shows (above the app shown before it)");
    a[0].in_front = 0; pass();
    CHECK(g[0].rank < GFX_PROTECTED, "the gate has another app in front: it has no place on screen");

    /* --- an app freed by another, shown again later than that one: it recovers though that one is still on screen */
    reset(2);
    a[0].gate = 1; refresh();
    a[1].gate = 1; pass();
    frees(1, 0);
    a[0].in_front = 0; pass();                            /* the user leaves it ... */
    a[0].in_front = 1; pass();                            /* ... and comes back: on screen after the other */
    CHECK(g[0].rank > g[1].rank && recover(0), "shown again after the app that freed it: disconnected to recover");

    /* --- no inversion: B, on screen after A, freed A, and is itself disconnected to recover (freed before it showed).
       A waits while B is coming back; B comes back with the rank of when it came on screen. Once B leaves, A recovers,
       and comes back (on screen at once, the gate deciding) with its own rank */
    reset(2);
    a[0].gate = 1; refresh();                             /* A */
    a[1].gate = 1; pass();                                /* B */
    uint64_t ra = g[0].rank, rb = g[1].rank;
    frees(1, 0);
    g[1].dropped = 1; g[1].dropped_protected = 0;
    pass();
    CHECK(recover(1), "B, freed before it showed, is disconnected at once");
    pools_left(&p, &a[1], 2000, "b", now);
    n = 1;                                                /* B is gone for now */
    pass();
    CHECK(!recover(0), "A does not recover while B is coming back");
    n = 2;
    connect_(1); a[1].gate = 1; pools_hello(&p, &a[1], 2000, "b", now);
    pass();
    CHECK(g[1].rank == rb && !recover(0), "B comes back with its rank, above A, which still waits");
    a[1].in_front = 0; pass();
    CHECK(recover(0), "B leaves: A recovers");
    comes_back(0, 1000, "a", SEC);
    refresh();
    CHECK(g[0].rank == ra, "A comes back on screen with the rank of when it came on screen");

    /* --- the room taken by a display-bridge app on screen (kept): recovery once it leaves, not before */
    reset(2);
    a[0].gate = 1; refresh();
    a[1].gate = 1; a[1].dbr = 1; pass();
    frees(1, 0); pass();
    CHECK(g[1].keep && !recover(0), "freed for a display-bridge app on screen: not while it is on screen");
    a[1].in_front = 0; pass();
    CHECK(!g[1].keep && recover(0), "it leaves: disconnected to recover");

    /* --- the same app id and uid only, within 30 s; protected hidden for 10 s; leaving during the reconnect */
    reset(3);
    a[0].visible = 1; refresh();
    uint64_t r = g[0].rank;
    pools_left(&p, &a[0], 0, "game", now);
    struct pools_app probe; gfx_client gp = {0};
    pools_connect(&p, &probe, &gp); probe.known = 1;
    pools_hello(&p, &probe, 0, "mgu-render-check", now + SEC);
    pools_hello(&p, &probe, 1000, "game", now + SEC);
    CHECK(!probe.until, "another app of the uid, or the app id from another uid, takes nothing of it");
    comes_back(0, 0, "game", 2 * SEC);
    a[0].visible = 0; refresh();
    CHECK(g[0].rank == r, "its own next connection: its place kept from HELLO");
    a[0].visible = 1; pass();
    CHECK(g[0].rank == r, "it shows: the same stretch on screen, the same rank");
    pools_left(&p, &a[0], 0, "game", now);
    comes_back(0, 0, "game", POOLS_BACK_US);
    a[0].visible = 0; refresh();
    CHECK(g[0].rank < GFX_PROTECTED, "a connection after 30 s is a new app");
    a[0].visible = 1; refresh();
    pools_left(&p, &a[0], 0, "game", now);
    comes_back(0, 0, "game", SEC);
    a[0].visible = 0; now += POOLS_HOLD_US; refresh();
    CHECK(g[0].rank < GFX_PROTECTED, "back but not shown: protected for 10 s only");
    frees(1, 0); now += 20 * SEC; a[0].visible = 1; refresh();
    CHECK(recover(0), "freed while hidden after that, the user comes back to it: disconnected again");

    /* --- a display-bridge app on screen first, then B; the display-bridge app's picture takes B's room (it is kept:
       above every rank): B waits while it is on screen, and recovers once it leaves */
    reset(2);
    a[0].gate = 1; a[0].dbr = 1; refresh();
    a[1].gate = 1; pass();
    frees(0, 1); pass();
    CHECK(g[0].keep && !recover(1), "freed for a display-bridge app on screen before it: B waits while it is there");
    a[0].in_front = 0; pass();
    CHECK(recover(1), "it leaves: B recovers");

    /* --- a display-bridge app with no gate, coming back: its HELLO pixmap (not yet kept) is freed for B, shown after
       it; once it shows again it is kept, and still waits while B is on screen */
    reset(2);
    a[0].dbr = 1; a[0].visible = 1; refresh();
    a[1].gate = 1; pass();
    comes_back(0, 0, "display-bridge app (uid 0)", SEC);
    a[0].visible = 0; refresh();
    frees(1, 0);
    a[0].visible = 1; pass();
    CHECK(g[0].keep && !recover(0), "kept once it shows: it waits while the app that took its room is on screen");
    a[1].in_front = 0; pass();
    CHECK(recover(0), "that app leaves: it recovers");

    /* --- disconnected to recover, the user goes to B; the app comes back hidden (the gate has B in front), and the
       user comes back to it within 10 s: on screen later than B, it ranks above B */
    reset(2);
    a[0].gate = 1; refresh();
    pools_left(&p, &a[0], 1000, "a", now);
    a[1].gate = 1; now += SEC; connect_(0); a[0].gate = 1; a[0].in_front = 0;
    pools_hello(&p, &a[0], 1000, "a", now);
    refresh();                                            /* B in front, A back but hidden */
    uint64_t rbf = g[1].rank;
    a[0].in_front = 1; a[1].in_front = 0; pass();
    CHECK(g[0].rank > rbf, "back on screen after B: it ranks above where B was");

    /* --- the app that took the room is freed in turn by a third, later app: it stays on screen (its frame held), so
       the first waits until it leaves */
    reset(3);
    a[0].gate = 1; refresh();
    a[1].gate = 1; pass();
    a[2].gate = 1; pass();
    frees(1, 0); frees(2, 1); pass();
    CHECK(!recover(0) && !recover(1), "the blocker freed by a third app: both wait while the third is on screen");
    a[2].in_front = 0; pass();
    CHECK(recover(1) && !recover(0), "the third leaves: the blocker recovers, the first still waits for it");

    /* --- the app that took the room goes away for good (no pools_left): the waiter recovers at once */
    reset(2);
    a[0].gate = 1; refresh();
    a[1].gate = 1; pass();
    frees(1, 0); pass();
    n = 1; pass();
    CHECK(recover(0), "the blocker closes: the waiter recovers");

    /* 20 apps (more than 16) disconnected in one pass each come back with the rank of when they came on screen */
    memset(&p, 0, sizeof p);
    struct pools_app gone[20], back;
    gfx_client gg;
    int kept = 0;
    for (int i = 0; i < 20; i++) {
        char app[8]; snprintf(app, sizeof app, "k%d", i);
        memset(&gone[i], 0, sizeof gone[i]);
        gone[i].since = 1000 + (uint64_t)i;
        pools_left(&p, &gone[i], 3000 + (uint32_t)i, app, now);
    }
    for (int i = 0; i < 20; i++) {
        char app[8]; snprintf(app, sizeof app, "k%d", i);
        pools_connect(&p, &back, &gg);
        pools_hello(&p, &back, 3000 + (uint32_t)i, app, now + SEC);
        kept += back.from == 1000 + (uint64_t)i && back.until > now;
    }
    CHECK(kept == 20, "20 apps disconnected in one pass all come back with their place");

    return fails ? 1 : 0;
}
