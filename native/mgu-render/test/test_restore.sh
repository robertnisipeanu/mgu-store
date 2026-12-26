#!/usr/bin/env bash
# Exercise the car-test restore guard with a mock unit. Refusals must precede even clearing test settings.
set -euo pipefail
work=$(mktemp -d "$1/restore.XXXXXX")
trap 'rm -f "$work/token" "$work/plan.json" "$work/commands"; rmdir "$work"' EXIT
# shellcheck source=tools/car-test/install-test.sh
source "$(dirname "$0")/../tools/car-test/install-test.sh" help >/dev/null
TEST=$work
token=0123456789abcdef0123456789abcdef
echo "$token" >"$TEST/token"
echo '{"before":{"mgu-deploy":"1","mgu-render":"1","robertn_store":"1"},
       "install":[{"id":"mgu-render","version":"2"},{"id":"robertn_store","version":"2"}],
       "restore":[{"id":"mgu-render","version":"1"},{"id":"robertn_store","version":"1"}]}' >"$TEST/plan.json"

open_link() { :; }
on_unit() {
	case "$1" in
		"test -f $MARKER-$unit") return 0 ;;
		"test -f "*) return 1 ;;
		"sh $DEPLOY status --read-only --json")
			printf '{"components":[{"id":"mgu-deploy","version":"1"},{"id":"mgu-render","version":"%s"}%s]}\n' "$render" "$store" ;;
		*) echo "$1" >>"$work/commands"; exit 1 ;;
	esac
}

refused() {
	if (cmd_restore) >/dev/null 2>&1 || [ -s "$work/commands" ]; then
		echo "FAIL restore: $1"; exit 1
	fi
}
render=2
store=',{"id":"robertn_store","version":"2"}'
unit=other
refused "wrong unit"
unit=$token
render=3
refused "updated renderer"
render=2
store=',{"id":"robertn_store","version":"3"}'
refused "updated Store"
store=',{"id":"robertn_store","version":"2"}'
remove=$(check_restore "$token")
[ "$remove" = 2 ]
store=
remove=$(check_restore "$token")
[ -z "$remove" ]
store=',{"id":"robertn_store","version":"1"}'
render=1
remove=$(check_restore "$token")
[ -z "$remove" ]
echo "ok   restore: unit, versions, interrupted and repeated restore"
