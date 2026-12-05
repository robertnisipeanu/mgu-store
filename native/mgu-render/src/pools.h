/*
 * Who may take whose room in the pools all apps share (gfx.c), and when an app whose resources were freed connects
 * anew (pools.c). An app is protected while it is on screen: the later it came on screen, the higher it ranks. One on
 * screen that misses freed resources is disconnected, at most once in each stretch on screen; every client sends all
 * its resources again on a new connection. Its uid (from the socket) connecting again within POOLS_BACK_US is
 * protected from its first message, ranked from when that stretch began, until it has been on screen and left it;
 * when it had found no room with nothing below it to free (starved), everything ranked below it is freed first.
 */
#ifndef MGU_POOLS_H
#define MGU_POOLS_H
#include <stdint.h>

#define POOLS_BACK_US 30000000ull
#define POOLS_GRANTS 16

struct pools_app {
    int shown;              /* on screen at the last update */
    uint64_t since;         /* when its stretch on screen began */
    uint64_t last;          /* when it was last protected (or connected) */
    uint64_t back;          /* connected again for freed resources: when (0: no, or that ended) */
    uint64_t from;          /* ...ranked from then: when its stretch on screen began */
    int returned;           /* came back in this stretch on screen (or before its first): not disconnected in it */
};
struct pools {
    struct { uint32_t uid; uint64_t at, from; int clean; } grant[POOLS_GRANTS];
};

/* a new connection from uid: 1 when everything ranked below it is to be freed first */
int pools_connect(struct pools *p, struct pools_app *a, uint32_t uid, uint64_t now);
/* the app on screen or not now: its rank (gfx_client.rank) */
uint64_t pools_update(struct pools_app *a, int shown, uint64_t now);
/* 1: disconnect it now (on screen, missing freed resources, not yet come back in this stretch); its uid comes back
   protected */
int pools_reconnect(struct pools *p, struct pools_app *a, uint32_t uid, int dropped, int starved, uint64_t now);

#endif
