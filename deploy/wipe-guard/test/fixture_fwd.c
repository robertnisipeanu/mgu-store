/* The interposed functions for test/hooks.c: half of them, each counting its calls. */
int fwd_calls;
#define REAL(fn, name) void fn(void) __asm__(name); void fn(void) { fwd_calls++; }
REAL(r1, "_ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb")
REAL(r2, "_ZN23CommandDeleteAclAppData7executeEv")
REAL(r3, "_ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv")
REAL(r4, "_ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE")
