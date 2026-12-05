/* pools.c - see pools.h */
#include "pools.h"
#include "gfx.h"
#include <string.h>

int pools_connect(struct pools *p, struct pools_app *a, uint32_t uid, uint64_t now) {
    memset(a, 0, sizeof *a);
    a->last = now;
    for (int i = 0; i < POOLS_GRANTS; i++) {
        if (!p->grant[i].at || p->grant[i].uid != uid) continue;
        int fresh = now - p->grant[i].at < POOLS_BACK_US, clean = p->grant[i].clean;
        uint64_t from = p->grant[i].from;
        memset(&p->grant[i], 0, sizeof p->grant[i]);
        if (!fresh) return 0;
        a->back = now;
        a->from = from;
        a->returned = 1;
        return clean;
    }
    return 0;
}

uint64_t pools_update(struct pools_app *a, int shown, uint64_t now) {
    if (shown && !a->shown) a->since = now;
    if (!shown && a->shown) a->returned = 0, a->back = 0;           /* its stretch on screen ended */
    if (!shown && a->back && now - a->back >= POOLS_BACK_US) a->returned = 0, a->back = 0;   /* came back, never shown */
    a->shown = shown;
    if (!shown && !a->back) return a->last;
    a->last = now;
    return GFX_PROTECTED + (a->back ? a->from : a->since);
}

int pools_reconnect(struct pools *p, struct pools_app *a, uint32_t uid, int dropped, int starved, uint64_t now) {
    if (!dropped || !a->shown || a->returned) return 0;
    int k = 0;
    for (int i = 0; i < POOLS_GRANTS; i++) {
        if (p->grant[i].at && p->grant[i].uid == uid) { k = i; break; }
        if (p->grant[i].at < p->grant[k].at) k = i;
    }
    p->grant[k].uid = uid; p->grant[k].at = now; p->grant[k].from = a->since; p->grant[k].clean = starved;
    return 1;
}
