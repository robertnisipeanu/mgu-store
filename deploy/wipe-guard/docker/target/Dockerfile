# The head unit's userland: glibc 2.22 or newer (the library uses no newer symbols).
FROM ubuntu:18.04
RUN set -e; \
    for i in 1 2 3; do \
        apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gcc libc6-dev make binutils \
            && break; \
        [ "$i" -eq 3 ] && exit 1; \
        sleep 5; \
    done; \
    rm -rf /var/lib/apt/lists/*
