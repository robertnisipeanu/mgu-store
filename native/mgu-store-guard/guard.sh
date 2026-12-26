#!/bin/sh
# Run at each start before the updater. An updater or deploy tool of another
# Store in place of this one's leaves this Store without the updater's secret
# and without updates (README.md): this one's go back in, from the copies
# beside this script. Without the Store installed nothing is done.
OPT=${GUARD_OPT:-/var/opt}
RUN=${GUARD_RUN:-/run}
LIB=${GUARD_LIB:-/usr/lib}
HERE=$(cd "$(dirname "$0")" && pwd)
conf=$OPT/mgu-updater/current/updater.conf
deploy=$OPT/mgu-deploy/current/mgu-deploy.js

# Use the same whitespace as Go's \s in readConf and take the last assignment.
ws=$(printf '[ \t\r\f]')
value() {
    sed -n "s/$ws*$//; s/^$ws*$1$ws*=$ws*//p" "$conf" 2>/dev/null | tail -n 1
}
ours() {
    [ "$(value store_app)" = robertn_store ] && [ "$(value builtin_repo)" = robertnisipeanu/mgu-store ] &&
        [ -z "$(value builtin_url)" ] && grep -q "^var STORE_APP = 'robertn_store';" "$deploy" 2>/dev/null
}

ours && exit 0
[ -e "$OPT/mgu-updater/current" ] || exit 0
# the app manager's registry may not be mounted yet: the deploy tool's record of
# the Store (iDrive 7) or the package the app manager installs it from (iDrive 8)
set -- "$LIB"/oap-mainapp*/preinstalled_apps/robertn_store@*.tgz
[ -e "$1" ] || grep -q '"robertn_store": *{' "$OPT/mgu-deploy/state.json" 2>/dev/null || exit 0

echo "another Store's updater or deploy tool is in place ($(value store_app)): this Store's go back in"
work=$RUN/mgu-store-guard
rm -rf "$work" && mkdir -p "$work" && tar xzf "$HERE/mgu-deploy.tgz" -C "$work" || exit 1
sh "$work/files/mgu-deploy.sh" install --artifact "$HERE/mgu-deploy.tgz" --artifact "$HERE/mgu-updater.tgz" --repair --keep-safe-mode --yes
code=$?
rm -rf "$work"
exit $code
