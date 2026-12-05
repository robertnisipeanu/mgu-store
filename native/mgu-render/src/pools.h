/*
 * Who may take whose room in the pools all apps share (gfx.c), and when an app whose resources were freed connects
 * anew (pools.c).
 *
 * An app is protected while it is on screen; the later it came on screen, the higher it ranks (ties broken by the
 * caller's tie, so no two ranks are equal). An app on screen that misses freed resources is disconnected, so it sends
 * them all again on its next connection, as every client does:
 * - at once, when they were freed while it was not protected;
 * - when it ranks highest on screen, when they were freed while it was protected (an app on screen later took the
 *   room): nothing ranks above it then, so nothing frees it again.
 * An app whose being on screen is its own SHOW gets its next connection, from the same uid and app id within
 * POOLS_BACK_US, protected from HELLO, ranked from when it came on screen, until it shows or POOLS_HOLD_US pass.
 */
#ifndef MGU_POOLS_H
#define MGU_POOLS_H
#include <stdint.h>

#define POOLS_BACK_US 30000000ull
#define POOLS_HOLD_US 10000000ull
#define POOLS_GRANTS 16

struct pools_app {
    int shown;              /* on screen at the last update */
    uint64_t since;         /* when it came on screen */
    uint64_t last;          /* when it was last protected (or connected) */
    uint64_t from, until;   /* came back: ranked from then, protected until then while not shown (0: no) */
};
struct pools {
    struct { uint32_t uid; char app[64]; uint64_t at, from; } grant[POOLS_GRANTS];
};

/* on screen for the pools. gate: the foreground gate decides for this app (in_front: its report, from the app's
   first message on); otherwise while the app asks to show (visible) and nothing hides it (in_front) */
int pools_on_screen(int known, int gate, int in_front, int visible);
/* a new connection */
void pools_connect(struct pools_app *a, uint64_t now);
/* its HELLO (uid from the socket, app its id): it takes a grant pools_left made for both */
void pools_hello(struct pools *p, struct pools_app *a, uint32_t uid, const char *app, uint64_t now);
/* on screen or not now: its rank (gfx_client.rank); tie (0..15) tells equal times apart */
uint64_t pools_update(struct pools_app *a, int shown, unsigned tie, uint64_t now);
/* 1: disconnect it now. top: the highest rank of an app protected now */
int pools_recover(const struct pools_app *a, int dropped, int dropped_protected, uint64_t rank, uint64_t top);
/* it is disconnected to send its resources again: its next connection is protected (by pools_hello) */
void pools_left(struct pools *p, const struct pools_app *a, uint32_t uid, const char *app, uint64_t now);

#endif
