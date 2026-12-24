/*
 * Who may take whose room in the pools all apps share (gfx.c), and when an app whose resources were freed connects
 * anew (pools.c).
 *
 * Ranks come from one sequence, so no two are equal. Apps on screen rank highest, the later they came on screen the
 * higher; the rest rank by how recently they were on screen. An app on screen is protected (it takes room from apps
 * ranked below it); a display-bridge app on screen is also never freed.
 *
 * An app on screen that misses freed resources is disconnected, so it sends them all again on its next connection, as
 * every client does: at once when they were freed while it was not protected; otherwise when the app that took the
 * room is neither on screen above it (a display-bridge app on screen is above every app) nor coming back to it. It
 * stays frozen while that app is there, even if room frees up meanwhile: a recovery only for room that may be gone again
 * would cost a reconnect each time. Its next connection, from the same uid and app id within POOLS_BACK_US, keeps the
 * rank of when it came on screen: on screen at once, or, before it asks to show, while nothing hides it, for up to
 * POOLS_HOLD_US.
 */
#ifndef MGU_POOLS_H
#define MGU_POOLS_H
#include <stdint.h>
#include "gfx.h"

#define POOLS_BACK_US 30000000ull
#define POOLS_HOLD_US 10000000ull
#define POOLS_GRANTS 64          /* a grant for each app connected at once (main.c MAX_CLIENTS) */
#define POOLS_ON_SCREEN (GFX_PROTECTED + (1ull << 60))   /* ranks of apps on screen: this and above */

struct pools_app {
    gfx_client *g;
    /* set by the caller before each pools_refresh: a message has come (its HELLO); the foreground gate decides
       whether it is on screen (native, display-bridge and embed apps it covers); the gate has it in front, or (an
       app it does not decide for) does not hide it; it asks to show; a display-bridge app */
    int known, gate, in_front, visible, dbr;
    int shown;              /* on screen at the last pools_refresh */
    uint64_t since;         /* the sequence number its stretch on screen began with */
    uint64_t last;          /* ...it was last protected, or connected, with */
    uint64_t from, until;   /* came back: its stretch's number; its place kept before it shows until then (us) */
};
struct pools {
    uint64_t seq;
    struct { uint32_t uid; char app[64]; uint64_t at, from; } grant[POOLS_GRANTS];
};

void pools_connect(struct pools *p, struct pools_app *a, gfx_client *g);
/* its HELLO (uid from the socket, app its id, empty or not): it takes the grant pools_left made for both */
void pools_hello(struct pools *p, struct pools_app *a, uint32_t uid, const char *app, uint64_t now);
/* every app's rank and keep (gfx_client), from the caller's fields */
void pools_refresh(struct pools *p, struct pools_app *const *apps, int n, uint64_t now);
/* 1: disconnect apps[i] now, so it sends its resources again (then pools_left) */
int pools_recover(const struct pools *p, struct pools_app *const *apps, int n, int i, uint64_t now);
void pools_left(struct pools *p, const struct pools_app *a, uint32_t uid, const char *app, uint64_t now);
/* a dropped app keeps what it shows and takes nothing new on screen (the HMI's box): 1 when g may */
int pools_may_take_screen(const gfx_client *g);

#endif
