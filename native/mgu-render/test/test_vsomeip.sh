#!/bin/sh
# test_vsomeip.sh GATE VARIANT: the foreground gate program GATE against COVESA vsomeip built from source
# (docker/vsomeip): test/hmi_service.cpp, on the same vsomeip, offers test/RemoteHmiApplication.json's
# instances, and the gate gives the same reports on vsomeip 2.10.17 and 2.14.16 (its vsomeip 2 calls),
# 3.1.37.1 (its vsomeip 3.1 calls), and 3.1.37.1's vsomeip 2 layer, libvsomeip.so.2.99.99, under a
# libvsomeip3 it does not take for 3.1 (its vsomeip 2 calls). Without a vsomeip it reports "unavailable".
set -eu
# vsomeip uses fixed socket paths in /tmp. Each variant gets its own container and temporary filesystem.
[ "${VSOMEIP_TEST_CONTAINER:-}" = 1 ] || { echo "Run make check-vsomeip" >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
GATE=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
T=$(mktemp -d)
trap 'kill $(jobs -p) 2>/dev/null || true; rm -rf "$T"' EXIT
pass=0
fail() { echo "FAIL: $*"; for f in "$T"/*.err "$T"/svc.out "$T"/reports; do [ -f "$f" ] && { echo "--- $f"; tail -20 "$f"; }; done; exit 1; }
# wait until FILE has a line matching the fixed string S
wait_line() { for _ in $(seq 100); do grep -qxF "$2" "$1" 2>/dev/null && return 0; sleep 0.1; done; fail "no '$2' in $1"; }
# wait until the reports have N lines, the last one LINE
report() {
    for _ in $(seq 100); do [ "$(wc -l < "$T/reports")" -ge "$1" ] && break; sleep 0.1; done
    got=$(sed -n "$1p" "$T/reports")
    [ "$got" = "$2" ] || fail "$name: report $1 is '$got', not '$2'"
    pass=$((pass + 1))
}
cmd() { echo "$*" >&7; n=$((n + 1)); for _ in $(seq 100); do [ "$(grep -cx ok "$T/svc.out")" -ge $n ] && return 0; sleep 0.1; done; fail "$name: '$*' not done"; }

mkdir -p "$T/oap/oap_12246/rhmiData"
echo '{"application":{"uuid":"store"}}' > "$T/oap/oap_12246/rhmiData/application.json"
cat > "$T/vsomeip.json" <<JSON
{ "unicast": "127.0.0.1", "logging": { "level": "warning", "console": "true" },
  "applications": [ { "name": "hmi", "id": "0x1001" }, { "name": "oap-app", "id": "0x1002" } ],
  "routing": "hmi", "service-discovery": { "enable": "false" } }
JSON
export VSOMEIP_CONFIGURATION="$T/vsomeip.json" MGU_RENDER_REPORT_FD=3

# case NAME LIBRARY_PATH VSOMEIP_VERSION_BUILT_AGAINST LIBRARY: the reports, and the vsomeip 2 LIBRARY in the
# gate's log (none: its vsomeip 3.1 calls)
case_() {
    name=$1 libs=$2 v=$3 log=$4 n=0
    if [ "${v#3}" != "$v" ]; then def=-DVSOMEIP_V3 lib=vsomeip3; else def= lib=vsomeip; fi
    g++ -std=c++14 $def -I"/opt/vsomeip/$v/include" -o "$T/hmi-$v" "$HERE/hmi_service.cpp" \
        -L"/opt/vsomeip/$v/lib" -l$lib -pthread
    mkfifo "$T/cmd" "$T/in"
    : > "$T/reports"; : > "$T/svc.out"
    LD_LIBRARY_PATH=$libs "$T/hmi-$v" < "$T/cmd" > "$T/svc.out" 2> "$T/svc.err" &
    service=$!
    exec 7> "$T/cmd"
    LD_LIBRARY_PATH=$libs "$GATE" --interface "$HERE/RemoteHmiApplication.json" --apps "$T/oap" \
        < "$T/in" 3> "$T/reports" > "$T/gate.out" 2> "$T/gate.err" &
    gate=$!
    exec 8> "$T/in"
    report 1 "foreground"
    cmd uuid 137 store
    cmd uuid 128 no-such-app
    for i in 128 137; do for g in 1 3; do wait_line "$T/svc.out" "subscribed $i $g"; done; done
    cmd event 137 3 54 1              # VISIBLE 54
    cmd event 137 1 54 1              # FOCUS 54
    cmd stack 137 54
    report 2 "foreground 12246"
    cmd event 137 1 54 0              # a popup takes the focus
    report 3 "covered 12246"
    cmd event 137 1 54 1
    report 4 "covered"
    cmd stack 128 54                  # an app without a folder
    cmd stack 137
    report 5 "foreground"
    cmd stack 137 54
    report 6 "foreground 12246"
    cmd stop 137
    report 7 "foreground"
    exec 8>&-
    wait "$gate" || fail "$name: the gate exits with $? when its input closes"
    exec 7>&-
    wait "$service" || fail "$name: the HMI service exits with $? when its input closes"
    [ "$(wc -l < "$T/reports")" -eq 7 ] || fail "$name: more reports than expected"
    if [ "$log" = none ]; then
        if grep "vsomeip: /" "$T/gate.err"; then fail "$name: vsomeip 2 calls"
        elif [ "$?" != 1 ]; then fail "$name: cannot check gate log"; fi
    else
        grep -xF "foreground gate: vsomeip: $log" "$T/gate.err" >/dev/null || fail "$name: not on $log"
    fi
    pass=$((pass + 1))
    echo "ok    $name"
}

case $2 in
    2.10.17|2.14.16) case_ "vsomeip $2" "/opt/vsomeip/$2/lib" "$2" "/opt/vsomeip/$2/lib/libvsomeip.so.$2" ;;
    3.1.37.1) case_ "vsomeip $2" "/opt/vsomeip/$2/lib" "$2" none ;;
    compat)
        mkdir "$T/v3"
        cp /opt/vsomeip/3.1.37.1/lib/libvsomeip3.so.3.1.37 "$T/v3/libvsomeip3.so.3"
        case_ "vsomeip 3.1.37.1's libvsomeip.so.2.99.99" "$T/v3:/opt/vsomeip/3.1.37.1/lib" 3.1.37.1 \
            /opt/vsomeip/3.1.37.1/lib/libvsomeip.so.2.99.99 ;;
    none)
        mkdir "$T/none"
        LD_LIBRARY_PATH="$T/none" "$GATE" --interface "$HERE/RemoteHmiApplication.json" --apps "$T/oap" \
            3> "$T/reports" 2> "$T/gate.err" < /dev/null || fail "no vsomeip: the gate exits with $?"
        [ "$(cat "$T/reports")" = unavailable ] || fail "no vsomeip: '$(cat "$T/reports")', not 'unavailable'"
        pass=$((pass + 1)) ;;
    *) fail "unknown variant $2" ;;
esac
echo "test_vsomeip ($2): $pass checks passed"
