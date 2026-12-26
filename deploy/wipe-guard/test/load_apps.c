/* Run this executable as the list helper so the tests exercise the pipe and deadline. */
#include "../src/wipe_guard.c"
#include <assert.h>

int main(int argc, char **argv)
{
    if (argc > 1) {
        const char *mode = argv[argc - 2];
        if (!strcmp(mode, "silent")) {
            sleep(5);
            return 0;
        }
        for (int uid = 12203; uid <= 12700; uid++)
            printf("%d app%0117d\n", uid, uid);
        if (!strcmp(mode, "overflow")) puts("12203 extra");
        puts("end");
        return 0;
    }

    strcpy(helper, "full");
    assert(load_apps("/proc/self/exe", 3000) == 0);
    assert(napps == 498 && app_by_uid("12203") && is_our_home("oap_12700"));
    assert(strlen(app_by_uid("12700")->id) == 120);

    strcpy(helper, "overflow");
    assert(load_apps("/proc/self/exe", 3000) < 0 && !napps);

    strcpy(helper, "silent");
    alarm(3);
    assert(load_apps("/proc/self/exe", 100) < 0 && !napps);
    alarm(0);
    assert(waitpid(-1, NULL, WNOHANG) == -1 && errno == ECHILD);
    puts("ok   list helper: full uid range, overflow and timeout");
    return 0;
}
