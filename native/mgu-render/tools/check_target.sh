#!/bin/sh
# Checks that each BINARY loads on the head unit: ELF64 x86-64, loader /lib/ld-linux-x86-64.so.2 (the
# unit has no /lib64), only the unit's graphics libraries, libstdc++ and glibc, no glibc symbol newer than
# 2.22 (the oldest software's glibc) and no libstdc++ one newer than GCC 5's 6.0.21 (GLIBCXX_3.4.21,
# CXXABI_1.3.9): the oldest libstdc++ the units' vsomeip libraries are built for (theirs need GLIBCXX_3.4.21 too).
set -eu
fail=0
newest() {
    printf '%s\n' "$symbols" | grep -o "$1_[0-9.]*" | sort -uV | tail -1
}
# newest $2 version B needs is at most $3
newest_ok() {
    v=$(newest "$2")
    [ -z "$v" ] || [ "$(printf '%s\n%s\n' "$v" "$3" | sort -V | tail -1)" = "$3" ] || { echo "FAIL  $1 needs $v"; fail=1; }
}
for B in "$@"; do
    readelf -h "$B" | grep -q 'Class:.*ELF64' && readelf -h "$B" | grep -q 'Machine:.*X86-64' || { echo "FAIL  $B: not ELF64 x86-64"; fail=1; }
    interp=$(readelf -l "$B" | sed -n 's/.*Requesting program interpreter: \(.*\)]/\1/p')
    [ "$interp" = /lib/ld-linux-x86-64.so.2 ] || { echo "FAIL  $B: interpreter '$interp'"; fail=1; }
    needed=$(readelf -d "$B" | sed -n 's/.*Shared library: \[\(.*\)\]/\1/p' | sort | tr '\n' ' ')
    for n in $needed; do
        case $n in
        libwayland-client.so.0|libwayland-egl.so.1|libEGL.so.1|libGLESv2.so.2|libm.so.6|libdl.so.2|libc.so.6|libpthread.so.0) ;;
        libstdc++.so.6|libgcc_s.so.1) ;;
        *) echo "FAIL  $B needs $n"; fail=1 ;;
        esac
    done
    symbols=$(objdump -T "$B") || { echo "FAIL  $B: cannot dump dynamic symbols"; fail=1; continue; }
    newest_ok "$B" GLIBC GLIBC_2.22
    newest_ok "$B" GLIBCXX GLIBCXX_3.4.21
    newest_ok "$B" CXXABI CXXABI_1.3.9
    [ $fail = 0 ] && echo "OK    $B: x86-64, $interp, needs $needed, glibc up to $(newest GLIBC) ($(wc -c < "$B") bytes)"
done
exit $fail
