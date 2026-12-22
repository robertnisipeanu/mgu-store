#!/bin/sh
# Packs this commit's updater and deploy tool for the guard to put back.
set -e
cd "$(dirname "$0")"
rm -rf build && mkdir build
for id in mgu-updater mgu-deploy; do
    [ "$id" = mgu-deploy ] && dir=../../deploy || dir=../$id
    ../../deploy/hu artifact "$dir" --out build
    mv build/"$id"@*.tgz "build/$id.tgz"
done
