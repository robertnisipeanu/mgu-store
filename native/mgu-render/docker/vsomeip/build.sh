#!/bin/sh
# build.sh VERSION SHA256 [CMAKE OPTION...]: COVESA vsomeip VERSION, from GitHub's archive of its tag, into
# /opt/vsomeip/VERSION (lib/, include/).
set -eu
v=$1 sum=$2
shift 2
cd /tmp
curl -fsSL -o vsomeip.tar.gz "https://github.com/COVESA/vsomeip/archive/refs/tags/$v.tar.gz"
echo "$sum  vsomeip.tar.gz" | sha256sum -c -
tar xzf vsomeip.tar.gz
mkdir "vsomeip-$v/build"
cd "vsomeip-$v/build"
cmake -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="/opt/vsomeip/$v" -DENABLE_SIGNAL_HANDLING=1 "$@" .. >/dev/null
make -j"$(nproc)" vsomeip vsomeip-cfg vsomeip-sd >/dev/null 2>&1 || make -j"$(nproc)" >/dev/null
make install >/dev/null
cd /tmp
rm -rf vsomeip.tar.gz "vsomeip-$v"
