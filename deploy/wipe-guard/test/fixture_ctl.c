/* A stand-in for libOapControllerLib.so (and, with -DQT, libQt5Core.so.5):
 * the symbols wipe_guard.js checks, by their mangled names. */
#ifdef QT
void a(void) __asm__("_ZN9QListData5eraseEPPv");
void b(void) __asm__("_ZN7QString16fromAscii_helperEPKci");
void c(void) __asm__("_ZN10QArrayData10deallocateEPS_mm");
int shared_null __asm__("_ZN9QListData11shared_nullE") = 1;
void a(void) {}
void b(void) {}
void c(void) {}
#else
#define HOOK(fn, name) void fn(void) __asm__(name); void fn(void) {}
HOOK(h1, "_ZN29CommandCorruptMainAppHandling19emitSetDeletionFlagEb")
HOOK(h2, "_ZN19CommandFactoryReset19emitSetDeletionFlagEb")
HOOK(h3, "_ZN20CommandDeleteAllData19emitSetDeletionFlagEb")
#ifndef WITHOUT_ACL
HOOK(h4, "_ZN23CommandDeleteAclAppData7executeEv")
#endif
HOOK(h5, "_ZN29CommandDeletePersonalAppsData15removeNextEntryEv")
HOOK(h7, "_ZN30CommandDeletePublicAppsFolders28removePublicApplicationsDataEv")
HOOK(h8, "_ZN30CommandDeletePublicMainAppData7startRmEv")
HOOK(h9, "_ZN15QProcessWrapper5startEjRK7QStringRK11QStringList6QFlagsIN9QIODevice12OpenModeFlagEE")
HOOK(t1, "_ZN4QMapI7QStringS0_E6removeERKS0_")
HOOK(t2, "_ZN5QListI7QStringE13detach_helperEi")
HOOK(t3, "_ZN5QListI7QStringE6appendERKS0_")
HOOK(t4, "_ZN5QListI7QStringED1Ev")

/* calls through the PLT, and pointers as a vtable holds them */
void callers(void)
{
    h1(); h2(); h3(); h5(); h7(); h8();
}
#ifndef WITHOUT_ACL
void (*vtable[])(void) = { h4, h9 };
#else
void (*vtable[])(void) = { h9 };
#endif
#endif
