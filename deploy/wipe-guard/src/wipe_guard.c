/* libmgu-wipe-guard.so: the deploy tool's crash wipe guard, preloaded into iDrive 8's oapcontroller
 * (deploy/README.md, "Crash wipe guard").
 *
 * oapcontroller wipes every app when MainApp-21 crashes three times in a
 * row. This library interposes the functions of libOapControllerLib.so that
 * pick what each delete step removes, so the first wipe of a crash row skips
 * our apps (the Store's apps: wipe_guard.js list) and removes everything
 * else as stock. A factory reset, a second wipe of the same row and every
 * other command run stock.
 *
 * Every symbol is resolved by name when the library loads. When one is
 * missing, or the process is not oapcontroller, every hook only calls the
 * function it interposes. Before it reads or changes a command's data, a
 * hook checks that the data looks as expected; when it does not, the wipe
 * runs stock from there on.
 *
 * Object layouts are those of oapcontroller's commands and Qt 5.6's QString
 * (QArrayData), QStringList (QListData) and QMap<QString, QString> on x86-64.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define EXPORT __attribute__((visibility("default")))

#define MAINAPP_UID "12201"
#define UIDRUN "/usr/bin/uidrun"
#define NODE "/usr/bin/node"
/* the list helper's answer; with REAP_MS after it, well within oapcontroller's 60 s watchdog */
#define LIST_TIMEOUT_MS 15000
#define REAP_MS 1000
#define MAX_APPS (12700 - 12203 + 1) /* one per eligible uid in wipe_guard.js */
#define LOG_MAX 65536

/* The symbols this library defines, each also in libOapControllerLib.so */
#define S_CORRUPT_FLAG "_ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb"
#define S_RESET_FLAG "_ZN19CommandFactoryReset19emitSetDeletionFlagEb"
#define S_ALL_FLAG "_ZN20CommandDeleteAllData19emitSetDeletionFlagEb"
#define S_ACL_EXECUTE "_ZN23CommandDeleteAclAppData7executeEv"
#define S_PERSONAL_NEXT "_ZN29CommandDeletePersonalAppsData15removeNextEntryEv"
#define S_PUBLIC_NEXT "_ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv"
#define S_MAINAPP_RM "_ZN30CommandDeletePublicMainAppData7startRmEv"
#define S_WRAPPER_START "_ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE"

/* Command fields */
#define CORRUPT_WIPE_ITERATION 0x32 /* uint8: 1 at the first wipe of a crash row */
#define ACL_UIDS 0x30               /* QMap<QString, QString>: uid -> app id, from uids.txt */
#define ENTRIES 0x58                /* QStringList the personal and public steps take from the end */
#define VT_FINISH 0xb0              /* vtable slot: CommandBase::finishCommand() */

typedef struct { int ref; int size; unsigned alloc; int pad; long offset; } qdata;      /* QArrayData */
typedef struct { int ref; int alloc; int begin; int end; void *array[]; } qlistdata;    /* QListData::Data */

struct app { unsigned uid; char id[128]; };

static struct app apps[MAX_APPS];
static int napps;
static int ready;           /* everything resolved, in oapcontroller */
static int armed;           /* our apps are kept by the delete steps */
static int in_mainapp_rm;   /* 1 inside CommandDeletePublicMainAppData::startRm, 2 once its rm is replaced */
static char helper[PATH_MAX];
static char marker[PATH_MAX];
static char logfile[PATH_MAX];  /* <state>/log, the last one as log.1 */
static char oldlog[PATH_MAX];

static void (*real_corrupt_flag)(void *, _Bool);
static void (*real_reset_flag)(void *, _Bool);
static void (*real_all_flag)(void *, _Bool);
static void (*real_acl_execute)(void *);
static void (*real_personal_next)(void *);
static void (*real_public_next)(void *);
static void (*real_mainapp_rm)(void *);
static long (*real_wrapper_start)(void *, unsigned, void **, void **, int);

static int (*map_remove)(void *, void **);                  /* QMap<QString, QString>::remove(const QString &) */
static void (*list_detach)(void *, int);                    /* QList<QString>::detach_helper(int) */
static void (*list_append)(void *, void **);                /* QList<QString>::append(const QString &) */
static void (*list_free)(void *);                           /* QList<QString>::~QList() */
static void **(*listdata_erase)(void *, void **);           /* QListData::erase(void **) */
static void *(*string_from_ascii)(const char *, int);       /* QString::fromAscii_helper(const char *, int) */
static void (*arraydata_free)(void *, size_t, size_t);      /* QArrayData::deallocate(QArrayData *, size_t, size_t) */
static void *list_shared_null;                              /* QListData::shared_null */

static void say(const char *fmt, ...)
{
    va_list ap;
    char line[512];
    va_start(ap, fmt);
    vsnprintf(line, sizeof line, fmt, ap);
    va_end(ap);
    fprintf(stderr, "mgu-wipe-guard: %s\n", line);
    if (*logfile) {
        struct stat st;
        time_t now = time(NULL);
        struct tm tm;
        char stamp[32];
        int fd;
        if (stat(logfile, &st) == 0 && st.st_size > LOG_MAX) rename(logfile, oldlog);
        fd = open(logfile, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0600);
        if (fd < 0) return;
        gmtime_r(&now, &tm);
        strftime(stamp, sizeof stamp, "%Y-%m-%dT%H:%M:%SZ", &tm);
        dprintf(fd, "%s %s\n", stamp, line);
        close(fd);
    }
}

/* ---- Qt values ---- */

/* Whether d looks like a QString's data: a sane count, size and text offset. */
static int qstr_ok(const void *d)
{
    const qdata *a = d;
    return a && a->ref >= -1 && a->size >= 0 && a->size <= 4096 && a->offset >= (long)sizeof(qdata) && a->offset <= 65536;
}

/* Whether d looks like a QStringList's data: shared or owned, 0 <= begin <= end <= alloc. */
static int qlist_ok(const qlistdata *d)
{
    return d && d->ref >= -1 && d->ref != 0 && d->alloc >= 0 && d->alloc <= (1 << 20) &&
        d->begin >= 0 && d->begin <= d->end && d->end <= d->alloc;
}

/* Whether map looks like a QMap<QString, QString>'s data (QMapData: ref @0,
 * size @4, header node {p @8, left @0x10, right @0x18}, mostLeftNode @0x20;
 * a node: {p @0 with its colour in the low bits, left @8, right @0x10}):
 * empty with no root, or a root whose parent is the header and a leftmost
 * node with no left child. */
static int qmap_ok(const char *map)
{
    int ref, size;
    const char *root, *left;
    if (!map) return 0;
    ref = *(const int *)map;
    size = *(const int *)(map + 4);
    root = *(const char *const *)(map + 0x10);
    left = *(const char *const *)(map + 0x20);
    if (ref < -1 || ref == 0 || size < 0 || size > (1 << 20)) return 0;
    if (!root) return size == 0;
    return size > 0 && left && (*(const uintptr_t *)root & ~(uintptr_t)3) == (uintptr_t)(map + 8) &&
        *(const char *const *)(left + 8) == NULL;
}

/* The text of QString d as ASCII into out; -1 when it is not ASCII or too long. */
static int qstr_ascii(const void *d, char *out, size_t n)
{
    const qdata *a = d;
    const uint16_t *s;
    int i;
    if (!qstr_ok(a) || (size_t)a->size >= n) return -1;
    s = (const uint16_t *)((const char *)a + a->offset);
    for (i = 0; i < a->size; i++) {
        if (!s[i] || s[i] > 0x7e) return -1;
        out[i] = (char)s[i];
    }
    out[i] = 0;
    return 0;
}

/* QArrayData::ref(): 0 when the string cannot be shared (unsharable). */
static int qstr_ref(void *d)
{
    qdata *a = d;
    int c = __atomic_load_n(&a->ref, __ATOMIC_RELAXED);
    if (c == 0) return 0;
    if (c != -1) __atomic_add_fetch(&a->ref, 1, __ATOMIC_RELAXED);
    return 1;
}

/* QString's destructor on d. */
static void qstr_release(void *d)
{
    qdata *a = d;
    int c = __atomic_load_n(&a->ref, __ATOMIC_RELAXED);
    if (c == -1) return;
    if (c == 0 || __atomic_sub_fetch(&a->ref, 1, __ATOMIC_ACQ_REL) == 0) arraydata_free(a, 2, 8);
}

/* ---- our apps ---- */

static const struct app *app_by_uid(const char *uid)
{
    char *end;
    unsigned long u;
    int i;
    errno = 0;
    u = strtoul(uid, &end, 10);
    if (errno || end == uid || *end) return NULL;
    for (i = 0; i < napps; i++)
        if (apps[i].uid == u) return &apps[i];
    return NULL;
}

/* Whether folder name n is oap_<uid> of an app of ours. */
static int is_our_home(const char *n)
{
    return strncmp(n, "oap_", 4) == 0 && app_by_uid(n + 4) != NULL;
}

/* Our apps, from `wipe_guard.js list` run as MainApp-21's uid through
 * uidrun (the stock policy lets oapcontroller run node as that uid): lines
 * "<uid> <app id>", then "end". 0 when the list arrived whole. */
static int load_apps(char *uidrun, int timeout_ms)
{
    char *argv[] = { uidrun, "-u", MAINAPP_UID, "-g", MAINAPP_UID, "12202", "903", "905", "-c", NODE, "--",
                     helper, "list", NULL };
    char *envp[] = { "HOME=/var/opt/public/oap/", NULL };
    static char buf[MAX_APPS * 160];
    char *line, *next;
    posix_spawn_file_actions_t fa;
    struct timespec t0, t, nap = { 0, 20 * 1000000 };
    size_t len = 0;
    int fd[2], st, complete = 0, waited, reaped = 0;
    pid_t pid;

    napps = 0;
    if (pipe2(fd, O_CLOEXEC) < 0) return -1;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, fd[1], 1);
    if (posix_spawn(&pid, uidrun, &fa, NULL, argv, envp) != 0) {
        posix_spawn_file_actions_destroy(&fa);
        close(fd[0]);
        close(fd[1]);
        return -1;
    }
    posix_spawn_file_actions_destroy(&fa);
    close(fd[1]);
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (;;) {
        struct pollfd p = { fd[0], POLLIN, 0 };
        long left;
        int events;
        ssize_t r;
        clock_gettime(CLOCK_MONOTONIC, &t);
        left = timeout_ms - ((t.tv_sec - t0.tv_sec) * 1000 + (t.tv_nsec - t0.tv_nsec) / 1000000);
        if (left <= 0 || len >= sizeof buf - 1) break;
        events = poll(&p, 1, (int)left);
        if (events <= 0) {
            if (events < 0 && errno == EINTR) continue;
            break;
        }
        r = read(fd[0], buf + len, sizeof buf - 1 - len);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        len += (size_t)r;
    }
    close(fd[0]);
    /* never a blocking wait: a helper that already runs as MainApp-21's uid
     * cannot be killed from here, and a wait for it could hold oapcontroller
     * past its watchdog */
    kill(pid, SIGKILL);
    for (waited = 0; waited <= REAP_MS; waited += 20) {
        pid_t w = waitpid(pid, &st, WNOHANG);
        if (w == pid || (w < 0 && errno != EINTR)) { reaped = 1; break; }
        nanosleep(&nap, NULL);
    }
    if (!reaped) say("the list helper (pid %d) did not end; left running", (int)pid);
    buf[len] = 0;
    for (line = buf; line && *line; line = next) {
        unsigned uid;
        char id[128];
        next = strchr(line, '\n');
        if (!next) break; /* a cut line */
        *next++ = 0;
        if (strcmp(line, "end") == 0) { complete = 1; break; }
        if (sscanf(line, "%u %127s", &uid, id) == 2) {
            if (napps == MAX_APPS) break;
            apps[napps].uid = uid;
            strcpy(apps[napps].id, id);
            napps++;
        }
    }
    if (!complete) napps = 0;
    return complete ? 0 : -1;
}

/* ---- arming ---- */

static void sync_dir_of(const char *file)
{
    char dir[PATH_MAX], *slash;
    int fd;
    snprintf(dir, sizeof dir, "%s", file);
    slash = strrchr(dir, '/');
    if (!slash) return;
    *slash = 0;
    fd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd >= 0) { fsync(fd); close(fd); }
}

/* The marker says a protected crash wipe runs: it decides whether the
 * delete-all oapcontroller runs at its next start after an interrupted wipe
 * keeps our apps. Kept until the wipe ends. */
static void marker_set(int on)
{
    if (!*marker) return;
    if (on) {
        int fd = open(marker, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
        if (fd < 0) { say("could not write %s: %s", marker, strerror(errno)); return; }
        if (write(fd, "crash wipe\n", 11) != 11) say("could not write %s", marker);
        fsync(fd);
        close(fd);
    } else if (unlink(marker) < 0) {
        return;
    }
    sync_dir_of(marker);
}

static int marker_present(void)
{
    return *marker && access(marker, F_OK) == 0;
}

/* Arms the guard for the wipe that starts now; 0 when it is armed. */
static int arm(const char *what)
{
    char names[400] = "";
    int i;
    armed = 0;
    if (load_apps(UIDRUN, LIST_TIMEOUT_MS) < 0) {
        say("%s: our apps could not be read; the wipe runs stock", what);
        return -1;
    }
    if (!napps) {
        say("%s: no app of ours is installed; the wipe runs stock", what);
        return -1;
    }
    for (i = 0; i < napps; i++) {
        size_t l = strlen(names);
        snprintf(names + l, sizeof names - l, "%s%s (%u)", i ? ", " : "", apps[i].id, apps[i].uid);
    }
    say("%s: keeping %s", what, names);
    armed = 1;
    return 0;
}

static void disarm(const char *what)
{
    if (armed) say("%s: done", what);
    armed = 0;
    napps = 0;
    marker_set(0);
}

/* Disarmed for something a hook did not find as expected: the wipe runs stock from here on. */
static void unexpected(const char *what)
{
    say("%s does not look as expected; the wipe runs stock", what);
    disarm("crash wipe guard");
}

EXPORT void _ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb(void *cmd, _Bool on)
{
    if (ready && cmd) {
        uint8_t iteration = *((uint8_t *)cmd + CORRUPT_WIPE_ITERATION);
        if (!on) {
            disarm("crash wipe");
        } else if (iteration == 1) {
            if (arm("first crash wipe of this crash row") == 0) marker_set(1); else marker_set(0);
        } else if (iteration == 2) {
            disarm("crash wipe");
            say("a later crash wipe of this crash row: it runs stock");
        } else {
            unexpected("the crash handling's wipe count");
        }
    }
    if (real_corrupt_flag) real_corrupt_flag(cmd, on);
}

EXPORT void _ZN19CommandFactoryReset19emitSetDeletionFlagEb(void *cmd, _Bool on)
{
    if (ready) {
        disarm("factory reset");
        if (on) say("factory reset: it runs stock");
    }
    if (real_reset_flag) real_reset_flag(cmd, on);
}

EXPORT void _ZN20CommandDeleteAllData19emitSetDeletionFlagEb(void *cmd, _Bool on)
{
    if (ready) {
        if (!on) {
            disarm("delete-all");
        } else if (marker_present()) {
            arm("delete-all after an interrupted crash wipe");
        } else {
            armed = 0;
            say("delete-all: no crash wipe was interrupted; it runs stock");
        }
    }
    if (real_all_flag) real_all_flag(cmd, on);
}

/* ---- delete steps ---- */

/* ACL step: one call handles the first entry of the uid map (or finishes
 * the step when it is empty); our leading entries leave the map first. */
EXPORT void _ZN23CommandDeleteAclAppData7executeEv(void *cmd)
{
    while (armed && cmd) {
        char *map = *(char **)((char *)cmd + ACL_UIDS), *node;
        void *key;
        char uid[16], id[128];
        const struct app *a;
        if (!qmap_ok(map)) { unexpected("the ACL step's app list"); break; }
        if (!*(void **)(map + 0x10)) break;               /* empty: no root */
        node = *(char **)(map + 0x20);                    /* mostLeftNode */
        key = *(void **)(node + 0x18);
        if (!qstr_ok(key) || !qstr_ok(*(void **)(node + 0x20))) { unexpected("the ACL step's app list"); break; }
        if (qstr_ascii(key, uid, sizeof uid) < 0 || qstr_ascii(*(void **)(node + 0x20), id, sizeof id) < 0) break;
        a = app_by_uid(uid);
        if (!a || strcmp(a->id, id) != 0 || !qstr_ref(key)) break;
        map_remove((char *)cmd + ACL_UIDS, &key);
        qstr_release(key);
        say("ACLs kept: %s (%s)", id, uid);
    }
    if (real_acl_execute) real_acl_execute(cmd);
}

/* The last entry of the step's list when it is an app home of ours, else
 * NULL; a list that does not look as expected disarms (what: the step). */
static const char *last_ours(void *cmd, char *name, size_t n, const char *what)
{
    qlistdata *d = cmd ? *(qlistdata **)((char *)cmd + ENTRIES) : NULL;
    if (!qlist_ok(d)) { unexpected(what); return NULL; }
    if (d->end <= d->begin) return NULL;
    if (!qstr_ok(d->array[d->end - 1])) { unexpected(what); return NULL; }
    if (qstr_ascii(d->array[d->end - 1], name, n) < 0 || !is_our_home(name)) return NULL;
    return name;
}

/* QStringList::removeLast() on the step's list. */
static void drop_last(void *cmd)
{
    void *list = (char *)cmd + ENTRIES;
    qlistdata *d = *(qlistdata **)list;
    void **last;
    if (d->ref != 1 && d->ref != 0) list_detach(list, d->alloc);
    d = *(qlistdata **)list;
    last = &d->array[d->end - 1];
    qstr_release(*last);
    listdata_erase(list, last);
}

static int list_empty(void *cmd)
{
    qlistdata *d = *(qlistdata **)((char *)cmd + ENTRIES);
    return !d || d->end <= d->begin;
}

/* Personal step: each call removes the last profile folder entry, then
 * asks persod to delete that app's data in every profile; an entry dropped
 * here never reaches either. */
EXPORT void _ZN29CommandDeletePersonalAppsData15removeNextEntryEv(void *cmd)
{
    char name[64];
    while (armed && last_ours(cmd, name, sizeof name, "the profile step's folder list")) {
        drop_last(cmd);
        say("profile data kept: %s", name);
    }
    if (real_personal_next) real_personal_next(cmd);
}

/* Public step: each call removes the last app home's data and security
 * folders, then the home. Its callers finish the step on an empty list. */
EXPORT void _ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv(void *cmd)
{
    char name[64];
    int dropped = 0;
    while (armed && last_ours(cmd, name, sizeof name, "the public step's home list")) {
        drop_last(cmd);
        dropped = 1;
        say("app home kept: %s", name);
    }
    if (dropped && list_empty(cmd)) {
        void (*finish)(void *) = *(void (**)(void *))(*(char **)cmd + VT_FINISH);
        finish(cmd);
        return;
    }
    if (real_public_next) real_public_next(cmd);
}

/* MainApp-21's public data step: rm -rf of its home, which holds the app
 * registry. While armed, its rm runs `wipe_guard.js clean-mainapp <path>`
 * instead, which keeps what our apps need. */
EXPORT void _ZN30CommandDeletePublicMainAppData7startRmEv(void *cmd)
{
    if (armed) in_mainapp_rm = 1;
    if (real_mainapp_rm) real_mainapp_rm(cmd);
    if (in_mainapp_rm == 1) say("MainApp-21's public data step started no rm");
    in_mainapp_rm = 0;
}

static void *qstr(const char *s)
{
    return string_from_ascii(s, (int)strlen(s));
}

EXPORT long _ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE(
    void *w, unsigned uid, void **program, void **args, int mode)
{
    char prog[64], a0[8], path[PATH_MAX];
    qlistdata *d;
    void *np, *list, *s[3];
    long r;
    int i;

    if (!real_wrapper_start) return 0;
    if (in_mainapp_rm != 1) return real_wrapper_start(w, uid, program, args, mode);
    in_mainapp_rm = 2;
    d = args ? *(qlistdata **)args : NULL;
    if (!program || !qstr_ok(*program) || !qlist_ok(d) || (d->end - d->begin == 2 &&
        (!qstr_ok(d->array[d->begin]) || !qstr_ok(d->array[d->begin + 1])))) {
        unexpected("MainApp-21's public data step");
        return real_wrapper_start(w, uid, program, args, mode);
    }
    if (qstr_ascii(*program, prog, sizeof prog) < 0 || d->end - d->begin != 2 ||
        qstr_ascii(d->array[d->begin], a0, sizeof a0) < 0 || strcmp(a0, "-rf") != 0 ||
        qstr_ascii(d->array[d->begin + 1], path, sizeof path) < 0) {
        say("MainApp-21's public data step runs stock: not the rm -rf it was expected to be");
        return real_wrapper_start(w, uid, program, args, mode);
    }
    say("MainApp-21's public data: %s %s %s through %s clean-mainapp", prog, a0, path, helper);
    np = qstr(NODE);
    s[0] = qstr(helper);
    s[1] = qstr("clean-mainapp");
    s[2] = qstr(path);
    list = list_shared_null;
    for (i = 0; i < 3; i++) list_append(&list, &s[i]);
    r = real_wrapper_start(w, uid, &np, &list, mode);
    list_free(&list);
    for (i = 0; i < 3; i++) qstr_release(s[i]);
    qstr_release(np);
    return r;
}

/* ---- loading ---- */

/* LD_PRELOAD without this library, so the processes oapcontroller starts
 * do not load it. */
static void strip_preload(void)
{
    const char *v = getenv("LD_PRELOAD");
    char out[PATH_MAX * 2] = "", tok[PATH_MAX];
    const char *p;
    if (!v) return;
    for (p = v; *p;) {
        size_t n = strcspn(p, ": ");
        if (n && n < sizeof tok) {
            memcpy(tok, p, n);
            tok[n] = 0;
            if (!strstr(tok, "libmgu-wipe-guard.so") && strlen(out) + n + 2 < sizeof out) {
                if (*out) strcat(out, ":");
                strcat(out, tok);
            }
        }
        p += n;
        if (*p) p++;
    }
    if (*out) setenv("LD_PRELOAD", out, 1); else unsetenv("LD_PRELOAD");
}

/* What the library resolves by name: the functions it interposes (the next
 * definition after its own), then what it calls. */
static const struct { void **slot; int next; const char *name; } symbols[] = {
    { (void **)&real_corrupt_flag, 1, S_CORRUPT_FLAG },
    { (void **)&real_reset_flag, 1, S_RESET_FLAG },
    { (void **)&real_all_flag, 1, S_ALL_FLAG },
    { (void **)&real_acl_execute, 1, S_ACL_EXECUTE },
    { (void **)&real_personal_next, 1, S_PERSONAL_NEXT },
    { (void **)&real_public_next, 1, S_PUBLIC_NEXT },
    { (void **)&real_mainapp_rm, 1, S_MAINAPP_RM },
    { (void **)&real_wrapper_start, 1, S_WRAPPER_START },
    { (void **)&map_remove, 0, "_ZN4QMapI7QStringS0_E6removeERKS0_" },
    { (void **)&list_detach, 0, "_ZN5QListI7QStringE13detach_helperEi" },
    { (void **)&list_append, 0, "_ZN5QListI7QStringE6appendERKS0_" },
    { (void **)&list_free, 0, "_ZN5QListI7QStringED1Ev" },
    { (void **)&listdata_erase, 0, "_ZN9QListData5eraseEPPv" },
    { (void **)&string_from_ascii, 0, "_ZN7QString16fromAscii_helperEPKci" },
    { (void **)&arraydata_free, 0, "_ZN10QArrayData10deallocateEPS_mm" },
    { (void **)&list_shared_null, 0, "_ZN9QListData11shared_nullE" },
};

__attribute__((constructor)) static void wipe_guard_init(void)
{
    char exe[PATH_MAX];
    const char *state, *slash;
    ssize_t n;
    size_t i;
    int missing = 0;
    Dl_info info;

    strip_preload();
    state = getenv("MGU_WIPE_GUARD_STATE");
    unsetenv("MGU_WIPE_GUARD_STATE");
    /* every hook calls the function it interposes, in any process */
    for (i = 0; i < sizeof symbols / sizeof symbols[0]; i++) *symbols[i].slot = dlsym(symbols[i].next ? RTLD_NEXT : RTLD_DEFAULT, symbols[i].name);
    n = readlink("/proc/self/exe", exe, sizeof exe - 1);
    exe[n > 0 ? n : 0] = 0;
    slash = strrchr(exe, '/');
    if (!slash || strcmp(slash + 1, "oapcontroller") != 0) return;

    if (state) {
        snprintf(marker, sizeof marker, "%s/crash-wipe", state);
        snprintf(logfile, sizeof logfile, "%s/log", state);
        snprintf(oldlog, sizeof oldlog, "%s/log.1", state);
    }
    for (i = 0; i < sizeof symbols / sizeof symbols[0]; i++) {
        if (!*symbols[i].slot) {
            say("not active: %s not found", symbols[i].name);
            missing = 1;
        }
    }
    if (!dladdr((void *)wipe_guard_init, &info) || !info.dli_fname || !(slash = strrchr(info.dli_fname, '/'))) {
        say("not active: its own path is unknown");
        return;
    }
    snprintf(helper, sizeof helper, "%.*s/wipe_guard.js", (int)(slash - info.dli_fname), info.dli_fname);
    if (missing || !*marker) {
        if (!*marker) say("not active: no state folder");
        return;
    }
    ready = 1;
    say("active (helper %s)", helper);
}
