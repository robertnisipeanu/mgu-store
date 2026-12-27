#!/bin/sh
# The boot check and helper tests (make test): Node 8 and gcc, as root in Docker
# (the boot check gives its state folder to oapcontroller's user).
set -e
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
# stand-ins for oapcontroller's library: every hook defined and called through the PLT
# or a vtable-style pointer; one that also binds its own symbols first; one without a hook
gcc -shared -fPIC -o "$work/ctl-ok.so" test/fixture_ctl.c
gcc -shared -fPIC -Wl,-Bsymbolic -o "$work/ctl-symbolic.so" test/fixture_ctl.c
gcc -shared -fPIC -DWITHOUT_ACL -o "$work/ctl-missing.so" test/fixture_ctl.c
gcc -shared -fPIC -DQT -o "$work/qt.so" test/fixture_ctl.c
gcc -fPIE -pie -o "$work/exe" test/fixture_exe.c
gcc -fPIE -pie -rdynamic -DDEFINES_HOOK -o "$work/exe-hook" test/fixture_exe.c
# the library itself, preloaded into a process that is not oapcontroller
gcc -shared -fPIC -fvisibility=hidden -O2 -Wall -Werror -o "$work/guard.so" src/wipe_guard.c -ldl
gcc -shared -fPIC -o "$work/libfwd.so" test/fixture_fwd.c
gcc -o "$work/hooks" test/hooks.c -L"$work" -lfwd -ldl -Wl,-rpath,"$work"
calls=$(LD_PRELOAD="$work/guard.so" "$work/hooks" "$work/guard.so") || { echo "FAIL hooks: $calls"; exit 1; }
echo "ok   hooks: outside oapcontroller each hook calls the function it interposes ($calls of 4), a missing one is never called"
gcc -O2 -Wall -Werror -o "$work/load_apps" test/load_apps.c -ldl
"$work/load_apps"
FIXTURES=$work node test/test_wipe_guard.js
