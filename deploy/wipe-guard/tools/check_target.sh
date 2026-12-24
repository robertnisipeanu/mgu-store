#!/bin/sh
# check_target.sh <lib>: an x86-64 shared object needing only glibc 2.22 or older symbols,
# libc and libdl, exporting nothing but its hooks.
set -e
lib=$1
readelf -h "$lib" | grep -q 'Advanced Micro Devices X86-64' || { echo "$lib: not x86-64"; exit 1; }
readelf -h "$lib" | grep -q 'DYN' || { echo "$lib: not a shared object"; exit 1; }
needed=$(readelf -d "$lib" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | sort | tr '\n' ' ')
for n in $needed; do
    case "$n" in libc.so.6|libdl.so.2) ;; *) echo "$lib: needs $n"; exit 1 ;; esac
done
newest=$(objdump -T "$lib" | grep -o 'GLIBC_[0-9.]*' | sed 's/GLIBC_//' | sort -t. -k1,1n -k2,2n | tail -n 1)
case "$newest" in
    2.[0-9]|2.1[0-9]|2.2[0-2]|2.[0-9].*|2.1[0-9].*|2.2[0-2].*) ;;
    *) echo "$lib: needs glibc $newest"; exit 1 ;;
esac
exports=$(nm -D --defined-only "$lib" | awk '$2 == "T" && $3 != "_init" && $3 != "_fini" { print $3 }' | sort)
count=$(echo "$exports" | grep -c .)
[ "$count" = 8 ] || { echo "$lib: exports $count functions, expected the 8 hooks:"; echo "$exports"; exit 1; }
echo "$lib: x86-64, needs $needed glibc $newest; exports the 8 hooks"
