/* A stand-in for oapcontroller; with -DDEFINES_HOOK it defines (and exports) a hooked function. */
#ifdef DEFINES_HOOK
void hook(void) __asm__("_ZN23CommandDeleteAclAppData7executeEv");
__attribute__((visibility("default"))) void hook(void) {}
void (*keep)(void) = hook;
#endif
int main(void) { return 0; }
