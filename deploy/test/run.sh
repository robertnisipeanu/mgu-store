#!/bin/sh
# Runs the deploy tests in Docker with the unit's code (mgu-deploy.js,
# fallback_build.js, oap_link.js, the in-place hook) on the head unit's
# Node 8.16.2 (MGU_TEST_NODE_VERSION=8.9.4: the 2019 MGU's), and the harness
# and deploy/hu on a current Node; then, with CAP_SYS_ADMIN and no AppArmor profile (which would
# deny mount), the tests that mount filesystems (testId8Mounts).
set -e
cd "$(dirname "$0")/../.."
# the crash wipe guard's library, which the deploy tool's artifact carries: built here (Docker), where
# the containers below find it
make -s -C deploy/wipe-guard check-target
docker build -q -t mgu-deploy-test --build-arg UNIT_NODE="${MGU_TEST_NODE_VERSION:-8.16.2}" - >/dev/null <<'DOCKERFILE'
ARG UNIT_NODE
FROM node:${UNIT_NODE}-stretch AS unit
FROM node:22.12.0-bookworm
COPY --from=unit /usr/local/bin/node /usr/local/bin/node8
DOCKERFILE
# Tests build artifacts in their own writable tree. A local checkout can
# carry gigabytes of renderer frames and unrelated native builds.
run_tests() {
    docker run --rm -v "$PWD:/src:ro" -w /w -e MGU_TEST_UNIT_NODE=/usr/local/bin/node8 "$@" mgu-deploy-test \
        bash -eo pipefail -c '
            tar -C /src --exclude=./.git --exclude="./native/*/build" --exclude=./release/out --exclude=./release/published -cf - . | tar -xf -
            exec node deploy/test/run.js'
}

# Separate containers give each worker its own process table, mounts and fake unit.
if [ -z "${MGU_TEST_ONLY:-}" ]; then
    set --
    workers=4
    i=0
    while [ "$i" -lt "$workers" ]; do
        run_tests -e MGU_TEST_SHARD="$i/$workers" -e MGU_TEST_INSTALL_EXE &
        set -- "$@" "$!"
        i=$((i + 1))
    done
    failed=0
    for pid do
        wait "$pid" || failed=1
    done
    [ "$failed" = 0 ] || exit 1
elif [ "$MGU_TEST_ONLY" != testId8Mounts ]; then
    run_tests -e MGU_TEST_ONLY -e MGU_TEST_INSTALL_EXE
fi
case ,${MGU_TEST_ONLY:-}, in
    ,,|*,testId8Mounts,*) run_tests --cap-add SYS_ADMIN --security-opt apparmor=unconfined -e MGU_TEST_MOUNTS=1 ;;
esac
