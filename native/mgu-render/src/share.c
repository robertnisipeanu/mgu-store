/*
 * The community renderers' socket (share.h).
 *
 * Ownership: the path is ours exactly when it is a symlink whose target is our own socket; anything else there
 * (another renderer's socket, a file) is not, and is never removed - except a stale socket while no
 * other renderer is installed, which only a renderer gone for good leaves (mgu-render before 0.2.0 listened there
 * itself, and its socket file outlives its socket unit's restart). The other renderers bind the path
 * themselves at their start (unlink, then bind), so one that starts takes it from us with no help; we make
 * the link only where nothing is (symlink() fails on anything present), and only while none of the other
 * renderers' unit files is installed, so we never take the path back from one that is installed but stopped
 * or restarting.
 *
 * Dropping our link or a stale socket races with another renderer's start: between our check and an unlink, its fresh socket
 * could be what we remove. So the entry is moved aside first (rename), checked there, and removed; when what
 * moved turns out to be another renderer's socket, it goes back with link(), which fails rather than replace
 * anything that took the path meanwhile.
 */
#define _GNU_SOURCE
#include "share.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include "log.h"

#ifndef SHARE_RACE_POINT
#define SHARE_RACE_POINT()                /* test/test_share.c: another renderer binds here */
#endif

int share_is_ours(const struct share *s, const char *path)
{
    struct stat st;
    char t[PATH_MAX];
    if (lstat(path, &st) < 0 || !S_ISLNK(st.st_mode)) return 0;
    ssize_t n = readlink(path, t, sizeof t - 1);
    if (n < 0) return 0;
    t[n] = 0;
    return !strcmp(t, s->own);
}

static int present(const char *p)
{
    struct stat st;
    return lstat(p, &st) == 0;
}

/* A socket between bind and listen still belongs to the service starting up. */
static unsigned long socket_inode(const char *p, int listener_only)
{
    FILE *f = fopen("/proc/net/unix", "r");
    if (!f) return SHARE_UNKNOWN;
    char line[PATH_MAX + 128];
    unsigned long ino = 0;
    while (!ino && fgets(line, sizeof line, f)) {
        unsigned flags;
        unsigned long i;
        int at = 0;
        if (sscanf(line, "%*s %*x %*x %x %*x %*x %lu %n", &flags, &i, &at) < 2 || !at) continue;
        line[strcspn(line, "\n")] = 0;
        if ((!listener_only || (flags & 0x10000)) && !strcmp(line + at, p)) ino = i;   /* __SO_ACCEPTCON */
    }
    if (ferror(f)) ino = SHARE_UNKNOWN;
    fclose(f);
    return ino;
}

unsigned long share_listener(const char *p)
{
    return socket_inode(p, 1);
}

/* A private directory keeps even an unrestorable replacement from being overwritten on the next pass. */
static int remove_checked(const struct share *s, const struct stat *stale)
{
    char dir[PATH_MAX - 2], aside[PATH_MAX];
    if (snprintf(dir, sizeof dir, "%s.aside-XXXXXX", s->shared) >= (int)sizeof dir || !mkdtemp(dir))
        return SHARE_OTHER;
    snprintf(aside, sizeof aside, "%s/s", dir);
    SHARE_RACE_POINT();
    if (rename(s->shared, aside) < 0) {
        rmdir(dir);
        return present(s->shared) ? SHARE_OTHER : SHARE_NONE;
    }
    int drop;
    if (stale) {
        struct stat moved;
        drop = lstat(aside, &moved) == 0 && moved.st_dev == stale->st_dev && moved.st_ino == stale->st_ino &&
               socket_inode(s->shared, 0) == 0;
    } else {
        drop = share_is_ours(s, aside);
    }
    if (!drop && link(aside, s->shared) < 0) {
        log_warn("%s: replacement moved to %s and could not go back (%s)", s->shared, aside, strerror(errno));
        return SHARE_OTHER;
    }
    unlink(aside);
    rmdir(dir);
    return drop ? SHARE_DROPPED : SHARE_OTHER;
}

int share_drop(const struct share *s)
{
    if (!share_is_ours(s, s->shared)) return present(s->shared) ? SHARE_OTHER : SHARE_NONE;
    return remove_checked(s, NULL);
}

/* Pin the inode so a replacement cannot reuse its number. Connecting to test it would start a socket unit. */
static int remove_stale(const struct share *s)
{
    int fd = open(s->shared, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return 0;
    struct stat st;
    int removed = fstat(fd, &st) == 0 && S_ISSOCK(st.st_mode) && socket_inode(s->shared, 0) == 0 &&
                  remove_checked(s, &st) == SHARE_DROPPED;
    close(fd);
    return removed;
}

int share_update(const struct share *s)
{
    for (int i = 0; i < s->n_yield; i++)
        if (present(s->yield[i])) return share_drop(s);
    if (share_is_ours(s, s->shared)) return SHARE_HELD;
    if (!present(s->own)) return present(s->shared) ? SHARE_OTHER : SHARE_NONE;   /* nothing to link to yet */
    if (present(s->shared) && !remove_stale(s)) return SHARE_OTHER;
    char dir[PATH_MAX];
    snprintf(dir, sizeof dir, "%s", s->shared);
    char *sl = strrchr(dir, '/');
    if (sl && sl != dir) { *sl = 0; mkdir(dir, 0755); }
    if (symlink(s->own, s->shared) == 0) return SHARE_TAKEN;
    return errno == EEXIST ? SHARE_OTHER : SHARE_NONE;
}

const char *share_name(int r)
{
    switch (r) {
    case SHARE_TAKEN: return "linked to ours";
    case SHARE_HELD: return "ours";
    case SHARE_DROPPED: return "our link removed";
    case SHARE_OTHER: return "another renderer's";
    default: return "free";
    }
}
