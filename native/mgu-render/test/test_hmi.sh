#!/bin/sh
# systemd/mgu-render-hmi.sh with a stand-in HmiMain3D, generator (node), widget folder and mount:
# the boot run only mounts a template made for this stamp and never generates; --build makes it
# (an earlier install stuck without one included), records a real failure and does not try again
# until the stamp changes, and tries again after a timeout, a signal, or a memory or disk error; under
# umask 077 the template and the boot's copy are readable by the HMI's user. The wide layouts' templates come
# with the page layout's when the generator made them and no stock widget file has their file name; the
# marker names the layouts mounted (wide-noback-tall's left out alone: the other lines as mgu-render 0.7.0's).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT=$HERE/../systemd/mgu-render-hmi.sh
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0
ok() { if eval "$2"; then pass=$((pass + 1)); else echo "FAIL: $1"; exit 1; fi; }

ROOT=$T/opt/mgu-render
CUR=$ROOT/current
mkdir -p "$ROOT/versions/1" "$T/bin" "$T/widget" "$T/run"
ln -s versions/1 "$CUR"
cp "$SCRIPT" "$CUR/mgu-render-hmi.sh"
echo 'generator 1' > "$CUR/hmi_template.js"
echo 'embed_surface_id = 0x500' > "$CUR/mgu-render.conf"
head -c 4096 /dev/zero > "$T/HmiMain3D"
echo stock > "$T/widget/stock.pbw"
# node: records each run, then does what $T/mode says
PAGE='page 0x500 104 88 1796 632 LT_State_A4A_WelcomeApp.pbw'
WIDE='wide 0x501 0 88 1920 632 LT_State_A4A_StockExchange.pbw'
NOBACK='wide-noback 0x501 0 88 1920 632 LT_State_A4A_NewsDetailsPlayer.pbw'
TALL='wide-noback-tall 0x502 0 76 1920 644 LT_State_A4A_WeatherOverviewPlayer.pbw'
LAYOUTS="$PAGE\\n$WIDE\\n$NOBACK\\n$TALL"
cat > "$T/bin/node" <<EOF
#!/bin/sh
echo run >> "$T/gen.log"
echo "\$*" > "$T/gen.args"
while [ \$# -gt 1 ]; do [ "\$1" = --out ] && out=\$2; shift; done
case \$(cat "$T/mode") in
ok) echo template > "\$out/LT_State_A4A_WelcomeApp.pbw"; echo wide > "\$out/LT_State_A4A_StockExchange.pbw"
	echo noback > "\$out/LT_State_A4A_NewsDetailsPlayer.pbw"; echo tall > "\$out/LT_State_A4A_WeatherOverviewPlayer.pbw"
	printf '$LAYOUTS\n' > "\$out/layouts" ;;
page) echo template > "\$out/LT_State_A4A_WelcomeApp.pbw"; printf '$PAGE\n' > "\$out/layouts"
	echo 'no wide layout: $T/widget/x.pbw defines LT_State_A4A_StockExchange' >&2 ;;
fail) echo 'no eGfxIdParameter_titlebarH_ID7 in HmiMain3D' >&2; exit 1 ;;
sleep) sleep 30 ;;
kill) kill -9 \$\$ ;;
disk) echo 'ENOSPC: no space left on device, write' >&2; exit 3 ;;
esac
EOF
cat > "$T/bin/mount" <<EOF
#!/bin/sh
echo "mount \$*" >> "$T/mount.log"
EOF
chmod +x "$T/bin/node" "$T/bin/mount"
mkdir -p "$T/hmidata/bmw/widget" "$T/hmidata/common/widget" "$T/hmidata/bmw/x"
export MGU_RENDER_HMI_DATA=$T/hmidata MGU_RENDER_HMI=$T/HmiMain3D MGU_RENDER_WIDGETS=$T/widget MGU_RENDER_RUN=$T/run/hmi-widget \
	MGU_RENDER_MARKER=$T/run/hmi-template MGU_RENDER_NODE=$T/bin/node MGU_RENDER_BOOT=$T/run/boot MGU_RENDER_WAIT_S=0 \
	MGU_RENDER_SIN=$T/sin PATH=$T/bin:$PATH
runs() { cat "$T/gen.log" 2>/dev/null | wc -l | tr -d ' '; }
boot() { sh "$CUR/mgu-render-hmi.sh" "$CUR" "$ROOT/hmi"; }
build() { sh "$CUR/mgu-render-hmi.sh" --build; }
field() { sed -n "s/^\"$1\": //p" "$ROOT/status.json" | sed 's/,$//; s/^"//; s/"$//'; }

# an install stuck before: a template folder without a stamp (the boot generator timed out)
mkdir -p "$ROOT/hmi"
echo ok > "$T/mode"
boot
ok 'boot: no template for this stamp: nothing generated, nothing mounted, no marker' \
	'[ "$(runs)" = 0 ] && [ ! -e "$T/mount.log" ] && [ ! -e "$T/run/hmi-template" ]'
build
ok 'build: an install without a template makes it, status ok' \
	'[ "$(runs)" = 1 ] && [ -s "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw" ] && [ -s "$ROOT/hmi/stamp" ] && [ "$(field template)" = ok ] && [ "$(field problem)" = "" ]'
ok 'build: nothing left beside the template' '[ ! -e "$ROOT/hmi.new" ] && [ ! -e "$ROOT/hmi/log" ]'
boot
ok 'boot: the template for this stamp is mounted with the stock widgets, marker set' \
	'[ "$(runs)" = 1 ] && grep -q "mount --bind $T/run/hmi-widget $T/widget" "$T/mount.log" && [ -e "$T/run/hmi-template" ] &&
	 [ -e "$T/run/hmi-widget/stock.pbw" ] && [ -e "$T/run/hmi-widget/LT_State_A4A_WelcomeApp.pbw" ] &&
	 [ -e "$T/run/hmi-widget/LT_State_A4A_StockExchange.pbw" ] && [ -e "$T/run/hmi-widget/LT_State_A4A_NewsDetailsPlayer.pbw" ] &&
	 [ -e "$T/run/hmi-widget/LT_State_A4A_WeatherOverviewPlayer.pbw" ]'
ok 'build: the generator gets the surface id and the HMI'"'"'s widget folders' \
	'grep -Fq -e "--surface-id 0x500 --widgets $T/hmidata/bmw/widget:$T/hmidata/common/widget: --own  --out " \
	          -e "--surface-id 0x500 --widgets $T/hmidata/common/widget:$T/hmidata/bmw/widget: --own  --out " "$T/gen.args"'
ok 'boot: the marker names each layout with its surface, box and file' \
	'[ "$(cat "$T/run/hmi-template")" = "$(printf "$LAYOUTS")" ]'
build
ok 'build: a template in place for this stamp is not made again' '[ "$(runs)" = 1 ]'

# a real failure: recorded with the stamp and the reason, not retried until the stamp changes
echo 'generator 2' > "$CUR/hmi_template.js"
echo fail > "$T/mode"
build
ok 'build: a generator error is recorded with its reason, no retry' \
	'[ "$(runs)" = 2 ] && [ "$(field template)" = failed ] && [ "$(field retry)" = false ] &&
	 [ "$(field reason)" = "no eGfxIdParameter_titlebarH_ID7 in HmiMain3D" ] &&
	 [ "$(field problem)" = "In-page drawing unavailable: no eGfxIdParameter_titlebarH_ID7 in HmiMain3D" ] &&
	 [ "$(field stamp)" = "4096 $(stat -c %Y "$T/HmiMain3D") $(md5sum < "$CUR/hmi_template.js" | cut -d" " -f1) 0x500" ]'
ok 'build: a failed build leaves the earlier template in place' '[ -s "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw" ] && [ ! -e "$ROOT/hmi.new" ]'
rm -f "$T/mount.log" "$T/run/hmi-template"
boot
ok 'boot: the earlier template is for another stamp: not mounted, nothing generated' \
	'[ "$(runs)" = 2 ] && [ ! -e "$T/mount.log" ] && [ ! -e "$T/run/hmi-template" ]'
build
ok 'build: the same stamp after a real failure is not tried again' '[ "$(runs)" = 2 ] && [ "$(field template)" = failed ]'
echo 'embed_surface_id = 0x510' > "$CUR/mgu-render.conf"
build
ok 'build: another id is tried, and passed to the generator' \
	'[ "$(runs)" = 3 ] && grep -q -- "--surface-id 0x510 " "$T/gen.args" && case "$(field stamp)" in *" 0x510") true ;; *) false ;; esac'

# a timeout, a signal (out of memory) and a memory or disk error are tried again
echo 'generator 2b' > "$CUR/hmi_template.js"
echo sleep > "$T/mode"
MGU_RENDER_LIMIT=1 build
ok 'build: a timeout is recorded for a retry' \
	'[ "$(runs)" = 4 ] && [ "$(field template)" = failed ] && [ "$(field retry)" = true ] &&
	 [ "$(field reason)" = "the page template took longer than 1 s" ]'
echo kill > "$T/mode"
build
ok 'build: after a timeout it is tried again; a signal is recorded for a retry' \
	'[ "$(runs)" = 5 ] && [ "$(field retry)" = true ] && [ "$(field reason)" = "the page template generator stopped (signal 9)" ]'
echo disk > "$T/mode"
build
ok 'build: after a signal it is tried again; a memory or disk error is recorded for a retry' \
	'[ "$(runs)" = 6 ] && [ "$(field retry)" = true ] && [ "$(field reason)" = "ENOSPC: no space left on device, write" ]'
echo ok > "$T/mode"
build
ok 'build: after a memory or disk error it is tried again, and made' '[ "$(runs)" = 7 ] && [ "$(field template)" = ok ]'
# a build stopped with the install (status building) is tried again
printf '{\n"template": "building",\n"stamp": "x",\n"reason": "",\n"retry": true,\n"problem": ""\n}\n' > "$ROOT/status.json"
echo 'generator 3' > "$CUR/hmi_template.js"
build
ok 'build: a build left at building is made again' '[ "$(runs)" = 8 ] && [ "$(field template)" = ok ]'
# the generator left the wide layouts out (HmiMain3D or the stock widgets): the page layout's template alone, the
# generator's reason in the journal, the marker names the page layout alone
echo 'generator 3b' > "$CUR/hmi_template.js"
echo page > "$T/mode"
out=$(build 2>&1)
rm -f "$T/run/hmi-template"
boot
ok 'build and boot: the page layout'"'"'s template alone, why in the log, the marker names only it' \
	'[ "$(runs)" = 9 ] && [ "$(field template)" = ok ] && [ ! -e "$ROOT/hmi/LT_State_A4A_StockExchange.pbw" ] &&
	 echo "$out" | grep -q "mgu-render-hmi: no wide layout: .* defines LT_State_A4A_StockExchange" &&
	 [ ! -e "$T/run/hmi-widget/LT_State_A4A_StockExchange.pbw" ] && [ "$(cat "$T/run/hmi-template")" = "$PAGE" ]'
echo ok > "$T/mode"

# an install and a boot under umask 077: the template, its folder and the copy readable by the HMI's user
mode() { stat -c %a "$1"; }
echo 'generator 4' > "$CUR/hmi_template.js"
(umask 077 && build)
ok 'build under umask 077: the template readable, its folder searchable' \
	'[ "$(runs)" = 10 ] && [ "$(mode "$ROOT/hmi")" = 755 ] && [ "$(mode "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw")" = 644 ] &&
	 [ "$(mode "$ROOT/hmi/stamp")" = 644 ] && [ "$(mode "$ROOT/hmi/layouts")" = 644 ]'
# a stock folder the copy would take 0700 from, and a stock widget with a mode of its own
chmod 0700 "$T/widget"; chmod 0640 "$T/widget/stock.pbw"
(umask 077 && boot)
ok 'boot under umask 077: the copy and its template readable, the stock widgets as they were' \
	'[ "$(mode "$T/run/hmi-widget")" = 755 ] && [ "$(mode "$T/run/hmi-widget/LT_State_A4A_WelcomeApp.pbw")" = 644 ] &&
	 [ "$(mode "$T/run/hmi-widget/stock.pbw")" = 640 ]'
chmod 0755 "$T/widget"; chmod 0644 "$T/widget/stock.pbw"
# a template an earlier install left unreadable: made readable by the next install, not made again
chmod 0700 "$ROOT/hmi"; chmod 0600 "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw" "$ROOT/hmi/stamp"
(umask 077 && build)
ok 'build: an unreadable template in place for this stamp is made readable, not made again' \
	'[ "$(runs)" = 10 ] && [ "$(mode "$ROOT/hmi")" = 755 ] && [ "$(mode "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw")" = 644 ]'
chmod 0600 "$ROOT/hmi/LT_State_A4A_WelcomeApp.pbw"
(umask 077 && boot)
ok 'boot: an unreadable template is copied readable' '[ "$(mode "$T/run/hmi-widget/LT_State_A4A_WelcomeApp.pbw")" = 644 ]'

# a stock file named as wide-noback-tall's template: it alone left out, the marker as mgu-render 0.7.0's
echo stock > "$T/widget/LT_State_A4A_WeatherOverviewPlayer.pbw"
rm -f "$T/run/hmi-template"
out=$(boot 2>&1)
ok 'boot: a stock file named as wide-noback-tall'"'"'s template: it alone left out, the other three mounted' \
	'[ "$(cat "$T/run/hmi-template")" = "$(printf "$PAGE\n$WIDE\n$NOBACK")" ] &&
	 [ "$(cat "$T/run/hmi-widget/LT_State_A4A_WeatherOverviewPlayer.pbw")" = stock ] &&
	 [ -e "$T/run/hmi-widget/LT_State_A4A_NewsDetailsPlayer.pbw" ] &&
	 echo "$out" | grep -q "has a file LT_State_A4A_WeatherOverviewPlayer.pbw; the wide-noback-tall layout"'
rm "$T/widget/LT_State_A4A_WeatherOverviewPlayer.pbw"

# a wide layout's file missing from the made set, and a stock file named as another: each left out, the page
# layout's and the rest mounted, the marker naming those mounted
rm "$ROOT/hmi/LT_State_A4A_StockExchange.pbw"
echo stock > "$T/widget/LT_State_A4A_NewsDetailsPlayer.pbw"
rm -f "$T/run/hmi-template"
out=$(boot 2>&1)
ok 'boot: a wide layout missing from the set and one a stock file names are left out, and logged' \
	'[ "$(cat "$T/run/hmi-template")" = "$(printf "$PAGE\n$TALL")" ] && [ -e "$T/run/hmi-widget/LT_State_A4A_WelcomeApp.pbw" ] &&
	 [ ! -e "$T/run/hmi-widget/LT_State_A4A_StockExchange.pbw" ] &&
	 [ "$(cat "$T/run/hmi-widget/LT_State_A4A_NewsDetailsPlayer.pbw")" = stock ] &&
	 echo "$out" | grep -q "the wide layout'"'"'s template is not in" && echo "$out" | grep -q "has a file LT_State_A4A_NewsDetailsPlayer.pbw"'
rm "$T/widget/LT_State_A4A_NewsDetailsPlayer.pbw"
rm -f "$T/run/hmi-template"
boot
ok 'boot: the other wide layout mounted once nothing stands in its way' \
	'[ "$(cat "$T/run/hmi-template")" = "$(printf "$PAGE\n$NOBACK\n$TALL")" ] && [ -e "$T/run/hmi-widget/LT_State_A4A_NewsDetailsPlayer.pbw" ]'
# a set without a layouts list: the page layout's template, an empty marker (the renderer takes the conf's box)
rm "$ROOT/hmi/layouts"
rm -f "$T/run/hmi-template"
boot
ok 'boot: no layouts list: the page layout'"'"'s template alone, an empty marker' \
	'[ -e "$T/run/hmi-template" ] && [ ! -s "$T/run/hmi-template" ] && [ ! -e "$T/run/hmi-widget/LT_State_A4A_NewsDetailsPlayer.pbw" ]'

# iDrive 8: no HmiMain3D
rm "$T/HmiMain3D"
build
ok 'build: no HmiMain3D, no template and no status' '[ "$(runs)" = 10 ] && [ ! -e "$ROOT/status.json" ]'
rm -f "$T/run/hmi-template" "$T/mount.log"
boot
ok 'boot: no HmiMain3D, nothing generated, nothing mounted, no marker' \
	'[ "$(runs)" = 10 ] && [ ! -e "$T/mount.log" ] && [ ! -e "$T/run/hmi-template" ]'

# the generator's error is one line: exit status 1 for HmiMain3D lacking identifiers, 3 for anything else
if PATH=${PATH#$T/bin:} command -v node >/dev/null 2>&1; then
	head -c 4096 /dev/zero > "$T/zero"
	rc=0
	msg=$(PATH=${PATH#$T/bin:} node "$HERE/../js/hmi_template.js" --hmi "$T/zero" --out "$T" 2>&1) || rc=$?
	ok 'generator: no identifiers in the binary is one line, exit status 1' '[ $rc = 1 ] && [ "$msg" = "no identifier table in HmiMain3D" ]'
	rc=0
	msg=$(PATH=${PATH#$T/bin:} node "$HERE/../js/hmi_template.js" --hmi "$T/missing" --out "$T" 2>&1) || rc=$?
	ok 'generator: any other error is one line, exit status 3' '[ $rc = 3 ] && [ "$(echo "$msg" | wc -l)" = 1 ]'
fi
echo "test_hmi: $pass checks pass"
