/* pools.c - see pools.h */
#include "pools.h"
#include <stdio.h>
#include <string.h>

void pools_connect(struct pools *p, struct pools_app *a, gfx_client *g) {
    memset(a, 0, sizeof *a);
    a->g = g;
    a->last = ++p->seq;
}

void pools_hello(struct pools *p, struct pools_app *a, uint32_t uid, const char *app, uint64_t now) {
    for (int i = 0; i < POOLS_GRANTS; i++) {
        if (!p->grant[i].at || p->grant[i].uid != uid || strcmp(p->grant[i].app, app)) continue;
        if (now - p->grant[i].at < POOLS_BACK_US) { a->from = p->grant[i].from; a->until = now + POOLS_HOLD_US; }
        memset(&p->grant[i], 0, sizeof p->grant[i]);
        return;
    }
}

/* on screen: the gate's say for an app it decides for; any other while it asks to show and nothing hides it */
static int on_screen(const struct pools_app *a) {
    return a->known && (a->gate ? a->in_front : a->visible && a->in_front);
}

void pools_refresh(struct pools *p, struct pools_app *const *apps, int n, uint64_t now) {
    for (int i = 0; i < n; i++) {
        struct pools_app *a = apps[i];
        int shown = on_screen(a), back = !shown && a->until > now && a->in_front;   /* coming back, nothing hides it */
        if (shown && !a->shown) a->since = a->until > now ? a->from : ++p->seq;
        if (shown || !a->in_front || a->until <= now) a->until = 0;    /* shows, the gate hides it, or its time is up */
        if (!shown && a->shown) a->last = ++p->seq;                  /* it leaves the screen */
        a->shown = shown;
        a->g->rank = shown ? POOLS_ON_SCREEN + a->since : back ? POOLS_ON_SCREEN + a->from : a->last;
        a->g->keep = shown && a->dbr;
    }
}

/* the sequence number a rank carries */
static uint64_t number(uint64_t rank) { return rank >= POOLS_ON_SCREEN ? rank - POOLS_ON_SCREEN : rank; }

int pools_may_take_screen(const gfx_client *g) { return !g->dropped; }

int pools_recover(const struct pools *p, struct pools_app *const *apps, int n, int i, uint64_t now) {
    const struct pools_app *a = apps[i];
    if (!a->shown || !a->g->dropped) return 0;
    if (!a->g->dropped_protected) return 1;
    uint64_t took = number(a->g->dropped_for);      /* the app that took the room: above it on screen, or coming back */
    /* the waiter's own rank, not gfx_rank: it was dropped while not kept, and a kept one would rank above every app */
    for (int j = 0; j < n; j++)
        if (j != i && gfx_rank(apps[j]->g) > a->g->rank && number(apps[j]->g->rank) == took) return 0;
    for (int k = 0; k < POOLS_GRANTS; k++)
        if (p->grant[k].at && now - p->grant[k].at < POOLS_BACK_US && p->grant[k].from == took && took > number(a->g->rank)) return 0;
    return 1;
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
