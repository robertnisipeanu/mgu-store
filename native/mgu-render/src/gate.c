/* The foreground gate (gate.h), from display-bridge's bridge.c. */
#define _GNU_SOURCE
#include "gate.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#include "log.h"

#define MAX_FRONT 16

static pid_t pid;
static int out = -1, in = -1, reported, unavailable;
/* A gate program that cannot run at all (127: it, or a library it needs such as a libstdc++ older than it
 * was built for, is missing) and said nothing: from then on the Node gate beside it, <program>.js. */
static int heard, node_gate;
static char program[470], node_cmd[500];
static uint32_t front[MAX_FRONT], covered[MAX_FRONT];
static int nfront, ncovered;
static char line[256];
static size_t len;

int gate_start(const char *command)
{
    int o[2], i[2];
    if (node_gate && !strcmp(command, program)) {
        command = node_cmd;
    } else {
        node_gate = 0;
        snprintf(program, sizeof program, "%s", !strchr(command, ' ') && strlen(command) < sizeof program ? command : "");
    }
    heard = 0;
    if (pipe2(o, O_CLOEXEC) || pipe2(i, O_CLOEXEC)) {
        log_error("foreground gate: pipe: %s", strerror(errno));
        return -1;
    }
    pid = fork();
    if (pid < 0) {
        log_error("foreground gate: fork: %s", strerror(errno));
        pid = 0;                /* no child: gate_stop must not signal pid -1 (every process) */
        close(o[0]); close(o[1]); close(i[0]); close(i[1]);
        return -1;
    }
    if (pid == 0) {
        /* Reports come on fd 3; the gate's stdout, where its libraries log, joins our log. Only the
         * renderer holds the write end of the gate's stdin: its exit, however it happens, closes the
         * gate's input. */
        int r = fcntl(i[0], F_DUPFD_CLOEXEC, 4), w = fcntl(o[1], F_DUPFD_CLOEXEC, 4);
        dup2(r, STDIN_FILENO);
        dup2(STDERR_FILENO, STDOUT_FILENO);
        dup2(w, 3);
        /* The unit's SOME/IP security matches a client's uid and gid together, and its policy for root
         * is uid 0 with gid 0: as root:mgu_wayland the gate's requests are refused. */
        if (geteuid() == 0 && getegid() != 0 && setgid(0))
            fprintf(stderr, "foreground gate: setgid 0: %s\n", strerror(errno));
        setenv("MGU_RENDER_REPORT_FD", "3", 1);
        /* A simple command replaces the shell: the gate is the only process left. */
        char cmd[512];
        snprintf(cmd, sizeof cmd, "%s%s", strpbrk(command, ";&|<>()$`\\\"'*?[]{}~#\n") ? "" : "exec ", command);
        execl("/bin/sh", "sh", "-c", cmd, (char *)NULL);
        _exit(127);
    }
    close(o[1]);
    close(i[0]);
    out = o[0];
    in = i[1];
    fcntl(out, F_SETFL, O_NONBLOCK);
    log_info("foreground gate: pid %d: %s", (int)pid, command);
    return 0;
}

int gate_fd(void) { return out; }
int gate_reported(void) { return reported; }
int gate_unavailable(void) { return unavailable; }

int gate_any_front(void) { return nfront > 0; }

static int listed(const uint32_t *set, int n, uint32_t uid)
{
    for (int i = 0; i < n; i++)
        if (set[i] == uid)
            return 1;
    return 0;
}

int gate_front(uint32_t uid) { return listed(front, nfront, uid); }
int gate_covered(uint32_t uid) { return listed(covered, ncovered, uid); }

/* the uids after a line's word, into set */
static int uids(const char *p, uint32_t *set)
{
    int n = 0;
    char *end;
    for (; n < MAX_FRONT; p = end) {
        unsigned long uid = strtoul(p, &end, 10);
        if (end == p)
            break;
        set[n++] = (uint32_t)uid;
    }
    return n;
}

static void report(const char *l)
{
    if (!strncmp(l, "covered", 7)) {
        ncovered = uids(l + 7, covered);
        log_info("covered by the HMI: %s", ncovered ? l + 8 : "no app");
        return;
    }
    nfront = 0;
    if (!strcmp(l, "unavailable")) {
        unavailable = 1;
        log_warn("foreground gate: it cannot tell which app is in front on this unit; it is not started again");
        return;
    }
    reported = 1;
    if (strncmp(l, "foreground", 10)) {
        log_warn("foreground gate: unexpected line '%s': no app in front", l);
        return;
    }
    nfront = uids(l + 10, front);
    log_info("in front: %s", nfront ? l + 11 : "no app");
}

int gate_read(void)
{
    int changed = 0;
    for (;;) {
        ssize_t n = read(out, line + len, sizeof line - 1 - len);
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR))
            return changed;
        if (n <= 0) {
            log_error("foreground gate ended: %s", n ? strerror(errno) : "end of output");
            gate_stop();
            nfront = ncovered = 0;
            reported = 0;
            len = 0;
            return -1;
        }
        len += (size_t)n;
        heard = 1;
        char *nl;
        while ((nl = memchr(line, '\n', len))) {
            *nl = 0;
            report(line);
            changed = 1;
            size_t used = (size_t)(nl + 1 - line);
            memmove(line, nl + 1, len - used);
            len -= used;
        }
        if (len == sizeof line - 1) {
            len = 0;
            report("(line too long)");
            changed = 1;
        }
    }
}

void gate_stop(void)
{
    if (!pid)
        return;
    if (in >= 0)
        close(in);
    if (out >= 0)
        close(out);
    in = out = -1;
    kill(pid, SIGTERM);
    int status = 0;
    char js[sizeof program + 3];
    snprintf(js, sizeof js, "%s.js", program);
    if (waitpid(pid, &status, 0) == pid && !heard && !node_gate && WIFEXITED(status) && WEXITSTATUS(status) == 127 &&
        program[0] && access(js, R_OK) == 0) {
        node_gate = 1;
        snprintf(node_cmd, sizeof node_cmd, "/usr/bin/node %s", js);
        log_warn("foreground gate: it cannot run on this unit (127); the Node gate from now on");
    }
    pid = 0;
}
