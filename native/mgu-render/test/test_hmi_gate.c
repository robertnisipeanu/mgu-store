/* The test process and its child stand in for the two HMIs in /proc. */
#define main renderer_main
#include "../src/main.c"
#undef main
#include <assert.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/wait.h>

int main(void) {
    char path[] = "/tmp/mgu-inputgate-XXXXXX";
    int fd = mkstemp(path);
    assert(fd >= 0);
    strcpy(cfg.controller_lib, "mgu-inputgate");
    strcpy(cfg.hmi_process, "HmiMain3D");
    strcpy(cfg.embed_marker, path);
    struct timespec old[2] = { { 1, 0 }, { 1, 0 } };
    assert(futimens(fd, old) == 0);

    screen_w = 2880; screen_h = 960;
    assert(prctl(PR_SET_NAME, "Hmi8") == 0);
    assert(!template_loaded() && !ctl_gate_loaded());
    const char parts[] = "mgu-inputgate-hold: knob press tilt";
    assert(write(fd, parts, sizeof parts) == sizeof parts);
    void *lib = mmap(NULL, sizeof parts, PROT_READ, MAP_PRIVATE, fd, 0);
    assert(lib != MAP_FAILED);
    assert(ctl_gate_loaded() == 2 && !template_loaded());

    /* Leave the mapping in Hmi8 only, with an ungated HmiMain3D alongside it. */
    pid_t child = fork();
    assert(child >= 0);
    if (!child) { alarm(10); pause(); _exit(0); }
    assert(munmap(lib, sizeof parts) == 0);
    screen_w = 1920; screen_h = 720;
    assert(prctl(PR_SET_NAME, "HmiMain3D") == 0);
    assert(futimens(fd, old) == 0);
    assert(template_loaded() && ctl_gate_loaded() == 2);
    assert(kill(child, SIGTERM) == 0 && waitpid(child, NULL, 0) == child);
    assert(!ctl_gate_loaded() && template_loaded());

    /* A gate without the parts marker still offers the whole controller. */
    assert(ftruncate(fd, 1) == 0);
    lib = mmap(NULL, 1, PROT_READ, MAP_PRIVATE, fd, 0);
    assert(lib != MAP_FAILED && ctl_gate_loaded() == 1);
    cfg.controller_lib[0] = 0;
    assert(!ctl_gate_loaded());
    munmap(lib, 1);
    close(fd);
    unlink(path);
    puts("HMI controller gate: ok");
    return 0;
}
