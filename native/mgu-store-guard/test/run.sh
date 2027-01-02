#!/bin/sh
# guard.sh against plain folders: what it leaves alone and what it puts back.
set -e
cd "$(dirname "$0")/.."
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export GUARD_OPT="$T/opt" GUARD_RUN="$T/run" GUARD_LIB="$T/lib"
own='store_app = robertn_store
builtin_repo = robertnisipeanu/mgu-store'
n=0

# the guard as installed, its deploy tool one that notes how it was called
mkdir -p "$T/guard" "$T/pack/files" "$T/run"
cp guard.sh "$T/guard/"
printf '#!/bin/sh\necho "$@" > "%s/called"\nexit "${FAKE_EXIT:-0}"\n' "$T" > "$T/pack/files/mgu-deploy.sh"
tar czf "$T/guard/mgu-deploy.tgz" -C "$T/pack" files

unit() { # updater.conf, the deploy tool's STORE_APP line, the installed app's package, state.json
    rm -rf "$T/opt" "$T/lib" "$T/called"
    mkdir -p "$T/lib/oap-mainapp21/preinstalled_apps" "$T/opt/mgu-updater/current" "$T/opt/mgu-deploy/current"
    echo "$1" > "$T/opt/mgu-updater/current/updater.conf"
    echo "$2" > "$T/opt/mgu-deploy/current/mgu-deploy.js"
    : > "$T/lib/oap-mainapp21/preinstalled_apps/$3"
    echo "${4:-{\}}" > "$T/opt/mgu-deploy/state.json"
}
expect() { # name, called or left, exit code
    code=0
    sh "$T/guard/guard.sh" > "$T/out" 2>&1 || code=$?
    got=left
    [ -f "$T/called" ] && got=called
    if [ "$got" != "$2" ] || [ "$code" != "${3:-0}" ]; then
        echo "FAIL $1: $got, exit $code"; cat "$T/out"; exit 1
    fi
    [ ! -e "$T/run/mgu-store-guard" ] || { echo "FAIL $1: the unpacked deploy tool stays in /run"; exit 1; }
    n=$((n + 1))
}
deploy="var STORE_APP = 'robertn_store';"
store=robertn_store@1.0.0.tgz

unit "$own" "$deploy" "$store"; expect "the Store's own tools" left
padded=$(printf 'store_app = robertn_store \r\n\tbuiltin_repo\t=\trobertnisipeanu/mgu-store\r\n builtin_url = \t\r')
unit "$padded" "$deploy" "$store"
expect "the Store's own tools with whitespace and CRLF" left
unit "$own
    store_app = other_store" "$deploy" "$store"; expect "an indented final override" called
unit "$own
builtin_url = https://example.com/catalog.json
    builtin_url = " "$deploy" "$store"; expect "an indented empty override" left
unit "store_app = other_store
builtin_repo = robertnisipeanu/mgu-store" "$deploy" "$store"; expect "another Store's updater" called
for a in mgu-deploy mgu-updater; do
    grep -q -- "--artifact $T/guard/$a.tgz" "$T/called" || { echo "FAIL: $a is not put back"; exit 1; }
done
unit "store_app = robertn_store
builtin_repo = other/mgu-store" "$deploy" "$store"; expect "another repository's updater" called
unit "$own
builtin_url = https://example.com/catalog.json" "$deploy" "$store"; expect "another built-in address" called
unit "$own" "var STORE_APPS = ['other_store', 'robertn_store'];" "$store"; expect "another Store's deploy tool" called
unit "store_app = other_store" "$deploy" other_store@1.0.0.tgz; expect "without the Store" left
unit "store_app = other_store" "$deploy" other_store@1.0.0.tgz '{ "apps": { "robertn_store": { "uid": 12204 } } }'
expect "the Store in the deploy tool's record alone" called
unit "store_app = other_store" "$deploy" "$store"; rm -r "$T/opt/mgu-updater/current"; expect "without an updater" left
unit "store_app = other_store" "$deploy" "$store"; FAKE_EXIT=42; export FAKE_EXIT; expect "an install that fails" called 42
unit "store_app = other_store" "$deploy" "$store"
archive="$T/guard/mgu-deploy.tgz"
size=$(wc -c < "$archive")
dd if="$archive" of="$T/truncated" bs=1 count=$((size - 8)) 2>/dev/null
mv "$T/truncated" "$archive"
expect "a deploy archive missing its gzip trailer" left 1
echo "$n passed"
