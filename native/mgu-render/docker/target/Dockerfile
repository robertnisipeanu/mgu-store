# The head unit's userland: glibc 2.27, loader /lib/ld-linux-x86-64.so.2 (also in Ubuntu 18.04),
# libwayland-client/-egl, libEGL, libGLESv2 from the system; zlib linked in (libz.a).
FROM ubuntu:18.04
RUN set -e; \
    for i in 1 2 3; do \
        apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            gcc libc6-dev make binutils zlib1g-dev libwayland-dev libegl1-mesa-dev libgles2-mesa-dev \
            && break; \
        [ "$i" -eq 3 ] && exit 1; \
        sleep 5; \
    done; \
    rm -rf /var/lib/apt/lists/*
