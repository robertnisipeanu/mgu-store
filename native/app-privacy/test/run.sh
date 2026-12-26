#!/bin/sh
# Runs the app-privacy tests on the head unit's Node (8.16.2;
# MGU_TEST_NODE_VERSION=8.9.4: the 2019 MGU's), in Docker,
# with the repository's apps and, when present, the decoded oap-mainapp
# (iDrive 7, 8.3.2, 8.2.10, 8.2.0, 8.1.1, 6.5.5 and 6.4.8) and MainApp-21 (iDrive 8, 9.3.4 or 9.2.15).
set -e
cd "$(dirname "$0")/../../.."
FIRMWARE=${FIRMWARE_MAINAPP_DIR:-}
if [ -n "$FIRMWARE" ] && [ -d "$FIRMWARE/src" ]; then
    set -- -v "$FIRMWARE:/firmware:ro" -e FIRMWARE_MAINAPP_DIR=/firmware
fi
for mapping in \
    FIRMWARE_MAINAPP21_DIR:/firmware21 \
    FIRMWARE_MAINAPP_8_1_1_DIR:/firmware811 \
    FIRMWARE_MAINAPP_8_2_10_DIR:/firmware8210 \
    FIRMWARE_MAINAPP_8_2_0_DIR:/firmware820 \
    FIRMWARE_MAINAPP_6_5_5_DIR:/firmware655 \
    FIRMWARE_MAINAPP_6_4_8_DIR:/firmware648
do
    name=${mapping%:*}
    dest=${mapping#*:}
    source_dir=$(printenv "$name") || continue
    if [ -n "$source_dir" ] && [ -d "$source_dir/src" ]; then
        set -- "$@" -v "$source_dir:$dest:ro" -e "$name=$dest"
    fi
done
docker run --rm -v "$PWD:/w:ro" -w /w "$@" "node:${MGU_TEST_NODE_VERSION:-8.16.2}-stretch" \
    node native/app-privacy/test/test_patch_mainapp.js
