#!/bin/sh
# Runs the updater tests on the head unit's Node (8.16.2; MGU_TEST_NODE_VERSION=8.9.4:
# the 2019 MGU's), as root, in Docker, against the native part built here first
# (make target and test-target: go/ for linux/amd64; its own unit tests with make test):
# test_certs.js, test_uids.js, test_proxy.js, test_updater.js, test_web.js and test_page.js (the phone page);
# with MGU_TEST_PYTHON naming a Python,
# test_certs.js again on this machine's node, its chains also through that Python.
set -e
cd "$(dirname "$0")/.."
image="node:${MGU_TEST_NODE_VERSION:-8.16.2}-stretch"
if [ "$#" -gt 0 ]; then
    if [ "$#" -ne 2 ] || [ "$1" != --only ] || [ -z "$2" ]; then
        echo "usage: sh test/run.sh [--only scenario,...]" >&2
        exit 2
    fi
    make -s target test-target
    exec docker run --rm --platform linux/amd64 -v "$PWD:/w:ro" -w /w -e MGU_TEST_ONLY="$2" "$image" node test/test_updater.js
fi
make -s target test-target test
docker run --rm --platform linux/amd64 -v "$PWD:/w:ro" -w /w "$image" sh -c \
    'node test/test_certs.js && node test/test_uids.js && node test/test_proxy.js && node test/test_updater.js && node test/test_web.js && node test/test_page.js'
if [ -n "$MGU_TEST_PYTHON" ]; then
    node test/test_certs.js
fi
