/* The library preloaded into a process that is not oapcontroller: each hook calls the
 * function it interposes when one exists (test/fixture_fwd.c defines four) and never a
 * missing one. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
extern int fwd_calls;
static const char *hooks[] = {
    "_ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb", "_ZN19CommandFactoryReset19emitSetDeletionFlagEb",
    "_ZN20CommandDeleteAllData19emitSetDeletionFlagEb", "_ZN23CommandDeleteAclAppData7executeEv",
    "_ZN29CommandDeletePersonalAppsData15removeNextEntryEv", "_ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv",
    "_ZN30CommandDeletePublicMainAppData7startRmEv",
    "_ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE",
};
int main(int argc, char **argv)
{
    char cmd[512] = { 0 };
    unsigned i;
    if (argc != 2) return 1;
    for (i = 0; i < sizeof hooks / sizeof hooks[0]; i++) {
        long (*f)(void *, long, void *, void *, int) = (long (*)(void *, long, void *, void *, int))dlsym(RTLD_DEFAULT, hooks[i]);
        Dl_info info;
        if (!f || !dladdr((void *)f, &info) || !info.dli_fname) { printf("%s: no definition\n", hooks[i]); return 1; }
        if (strcmp(info.dli_fname, argv[1])) { printf("%s: resolved in %s\n", hooks[i], info.dli_fname); return 1; }
        f(cmd, 1, NULL, NULL, 0);
    }
    printf("%d\n", fwd_calls);
    return fwd_calls == 4 ? 0 : 1;
}
