#!/bin/sh
# fake_mount.sh for a root file system that cannot be made read-write.
[ "$2" = remount,rw ] && { echo 'mount: / is write-protected' >&2; exit 32; }
exec "$(dirname "$0")/fake_mount.sh" "$@"
