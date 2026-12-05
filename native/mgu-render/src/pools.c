/* pools.c - see pools.h */
#include "pools.h"
#include "gfx.h"
#include <stdio.h>
#include <string.h>

int pools_on_screen(int known, int gate, int in_front, int visible) {
    if (!known) return 0;                                 /* before its HELLO */
    return gate ? in_front : visible && in_front;
}

void pools_connect(struct pools_app *a, uint64_t now) {
    memset(a, 0, sizeof *a);
    a->last = now;
}

void pools_hello(struct pools *p, struct pools_app *a, uint32_t uid, const char *app, uint64_t now) {
    for (int i = 0; i < POOLS_GRANTS; i++) {
        if (!p->grant[i].at || p->grant[i].uid != uid || strcmp(p->grant[i].app, app)) continue;
        if (now - p->grant[i].at < POOLS_BACK_US) { a->from = p->grant[i].from; a->until = now + POOLS_HOLD_US; }
        memset(&p->grant[i], 0, sizeof p->grant[i]);
        return;
    }
}

uint64_t pools_update(struct pools_app *a, int shown, unsigned tie, uint64_t now) {
    if (shown && !a->shown) a->since = a->until > now ? a->from : now;     /* came back: the same stretch on screen */
    if (shown || now >= a->until) a->until = 0;
    a->shown = shown;
    if (!shown && !a->until) return a->last * 16 + tie;
    a->last = now;
    return GFX_PROTECTED + (shown ? a->since : a->from) * 16 + tie;
}

int pools_recover(const struct pools_app *a, int dropped, int dropped_protected, uint64_t rank, uint64_t top) {
    return a->shown && dropped && (!dropped_protected || rank >= top);
}

void pools_left(struct pools *p, const struct pools_app *a, uint32_t uid, const char *app, uint64_t now) {
    int k = 0;
    for (int i = 0; i < POOLS_GRANTS; i++) {
        if (p->grant[i].at && p->grant[i].uid == uid && !strcmp(p->grant[i].app, app)) { k = i; break; }
        if (p->grant[i].at < p->grant[k].at) k = i;
    }
    p->grant[k].uid = uid; p->grant[k].at = now; p->grant[k].from = a->since;
    snprintf(p->grant[k].app, sizeof p->grant[k].app, "%s", app);
}
