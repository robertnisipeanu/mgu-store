# The foreground gate against COVESA vsomeip built from source (make check-vsomeip): 2.10.17 and 2.14.16, the
# vsomeip 2 the units' oldest software carries, and 3.1.37.1 with its vsomeip 2 layer (libvsomeip.so.2.99.99), as
# current software carries. Ubuntu 18.04, as the target build, with Boost 1.65 as on the units.
FROM ubuntu:18.04
RUN set -e; \
    for i in 1 2 3; do \
        apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
            ca-certificates curl g++ make cmake binutils libboost-system-dev libboost-thread-dev libboost-log-dev \
            && break; \
        [ "$i" -eq 3 ] && exit 1; \
        sleep 5; \
    done; \
    rm -rf /var/lib/apt/lists/*
COPY build.sh /build.sh
RUN sh /build.sh 2.10.17 67451a59fd3587ed782d06bccb56438d602bd8b18c90b98b93c6fb5110694611
RUN sh /build.sh 2.14.16 e884eaef5a93a916c4a5de0e7caccb8222e40e05ef7d5899f04ae40cdacac558
RUN sh /build.sh 3.1.37.1 06ba7f5ba36ea9af77a5875a10ddaf6fd916b710d26bc1825f389605b9c58bd4 -DENABLE_COMPAT=1
# the head unit's loader path, which the target binaries name
RUN ln -s /lib64/ld-linux-x86-64.so.2 /lib/ld-linux-x86-64.so.2
