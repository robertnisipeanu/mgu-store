/* The renderer's side of the foreground gate: its reports, the covered apps, its end, and "unavailable". */
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>

#include "gate.h"

static int fails, checks;
#define CHECK(c, ...) do { checks++; if (!(c)) { fails++; printf("FAIL "); printf(__VA_ARGS__); printf("\n"); } } while (0)

/* reads until the gate ends */
static void drain(void)
{
    for (int i = 0; i < 100 && gate_fd() >= 0; i++) {
        struct pollfd p = { gate_fd(), POLLIN, 0 };
        poll(&p, 1, 100);
        gate_read();
    }
}

int main(void)
{
    /* Leave room for just the first pipe. Both descriptors must be free for a retry. */
    struct rlimit limit;
    int fd[2];
    if (getrlimit(RLIMIT_NOFILE, &limit) || pipe(fd)) return 1;
    close(fd[0]); close(fd[1]);
    struct rlimit tight = { fd[1] + 1, limit.rlim_max };
    if (setrlimit(RLIMIT_NOFILE, &tight)) return 1;
    CHECK(gate_start("true") < 0 && gate_fd() < 0, "cannot start with only one pipe");
    int retry = pipe(fd);
    CHECK(retry == 0, "failed gate start released both descriptors");
    if (!retry) { close(fd[0]); close(fd[1]); }
    if (setrlimit(RLIMIT_NOFILE, &limit)) return 1;

    gate_start("printf 'foreground 12204 12205\\ncovered 12204\\n' >&3; sleep 0.5");
    for (int i = 0; i < 20 && !gate_covered(12204); i++) {
        struct pollfd p = { gate_fd(), POLLIN, 0 };
        poll(&p, 1, 100);
        gate_read();
    }
    CHECK(gate_front(12204) && gate_front(12205), "in front");
    CHECK(gate_covered(12204) && !gate_covered(12205), "12204 covered, 12205 not");
    drain();
    CHECK(gate_fd() < 0, "the gate ended");
    CHECK(!gate_covered(12204) && !gate_front(12204), "an ended gate: nothing in front or covered");
    CHECK(!gate_unavailable(), "a gate that reported is not unavailable");

    /* a gate program that cannot run (127, nothing said): as unavailable, not started again (in a child, as
     * unavailable stays for the process) */
    pid_t child = fork();
    if (child == 0) {
        gate_start("exit 127");
        drain();
        _exit(gate_unavailable() && !gate_any_front() ? 0 : 1);
    }
    int st = 0;
    CHECK(child > 0 && waitpid(child, &st, 0) == child && WIFEXITED(st) && WEXITSTATUS(st) == 0,
          "a gate that cannot run: unavailable");
    CHECK(!gate_unavailable(), "not yet here");

    gate_start("printf 'unavailable\\n' >&3");
    drain();
    CHECK(gate_unavailable(), "unavailable");
    CHECK(!gate_reported() && !gate_any_front() && !gate_front(12204), "no app in front");
    printf("test_gate: %d checks, %d failed\n", checks, fails);
    return fails != 0;
}
