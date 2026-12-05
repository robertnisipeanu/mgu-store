package main

// Repo-tree components packed from their files: an app as its source
// package, a tool as a tool kit in the deploy tool's layout (component.json
// with each file's sha256, files/, units/), a service tool's and a preload
// tool's kit made from their mgu-repo.json entry; and an app made over to
// install under another id.

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var fileModeRe = regexp.MustCompile(`^[0-7]{3,4}$`)

func jsonData(v any) []byte { return []byte(toJSONIndent(v, 2) + "\n") }

// manifestData: a kit's component.json, its keys in the order Node's packer writes them.
func manifestData(m ordObj) []byte { return []byte(jsStringifyIndent(ordOf(m), "  ") + "\n") }

// ordOf: v as an ordered value, an O's keys in sorted order.
func ordOf(v any) any {
	switch x := v.(type) {
	case O:
		out := ordObj{}
		for _, k := range sortedKeys(x) {
			out = append(out, kv{k, ordOf(x[k])})
		}
		return out.order()
	case ordObj:
		out := make(ordObj, len(x))
		for i, e := range x {
			out[i] = kv{e.k, ordOf(e.v)}
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = ordOf(e)
		}
		return out
	case []string:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = e
		}
		return out
	}
	return v
}

// packComponent: a repo-tree component packed from its folder's files (names relative to it).
func packComponent(entry O, files []tarFile) ([]byte, error) {
	byPath := map[string]tarFile{}
	for _, f := range files {
		byPath[f.name] = f
	}
	id, version := str(entry, "id"), str(entry, "version")
	if entry["kind"] == "app" {
		own, ok := byPath["mgu-app.json"]
		var c O
		if ok {
			v, err := parseJSONAs(own.data, "mgu-app.json")
			if err != nil {
				return nil, err
			}
			c = obj(v)
		}
		if c == nil || c["id"] != id || c["version"] != version {
			return nil, fmt.Errorf("%s/mgu-app.json does not name %s@%s", str(entry, "path"), id, version)
		}
		out := make([]tarFile, 0, len(files))
		for _, f := range files {
			mode := 0o644
			if f.mode&0o111 != 0 {
				mode = 0o755
			}
			out = append(out, tarFile{f.name, f.data, mode})
		}
		return tgz(byName(out), packMtime)
	}
	if entry["daemon"] != nil {
		return packService(entry, byPath)
	}
	if entry["preload"] != nil {
		return packPreload(entry, byPath)
	}
	own, ok := byPath["component.json"]
	var c O
	if ok {
		v, err := parseJSONAs(own.data, "component.json")
		if err != nil {
			return nil, err
		}
		c = obj(v)
	}
	if c == nil || c["id"] != id || c["version"] != version || c["kind"] != "tool" || truthy(c["build"]) {
		return nil, fmt.Errorf("%s/component.json does not name %s@%s, a tool without a build step", str(entry, "path"), id, version)
	}
	var entries []tarFile
	take := func(from any, what string) ([]byte, error) {
		f, ok := byPath[jsStr(from)]
		if !safeRel(from) || !ok {
			return nil, fmt.Errorf("%s: %s %s is missing", id, what, jsStr(from))
		}
		return f.data, nil
	}
	mo, _ := parseOrdered(own.data)
	manifest := mo.(ordObj).copy()
	var fl []any
	for _, x := range arr(c["files"]) {
		f := obj(x)
		if f == nil || !safeRel(f["path"]) || !fileModeRe.MatchString(str(f, "mode")) {
			return nil, fmt.Errorf("%s: bad files[] entry %s", id, toJSON(x))
		}
		from := f["from"]
		if !truthy(from) {
			from = f["path"]
		}
		data, err := take(from, "file")
		if err != nil {
			return nil, err
		}
		mode, _ := strconv.ParseInt(str(f, "mode"), 8, 32)
		entries = append(entries, tarFile{"files/" + str(f, "path"), data, int(mode)})
		fl = append(fl, ordObj{{"path", f["path"]}, {"mode", f["mode"]}, {"sha256", sha256hex(data)}})
	}
	if fl == nil {
		fl = []any{}
	}
	manifest = manifest.set("files", fl)
	var ul []any
	for _, x := range arr(c["units"]) {
		u := obj(x)
		name := str(u, "name")
		if !safeRel(u["name"]) || strings.Contains(name, "/") {
			return nil, fmt.Errorf("%s: bad unit name %s", id, jsStr(u["name"]))
		}
		from := u["from"]
		if !truthy(from) {
			from = u["name"]
		}
		data, err := take(from, "unit")
		if err != nil {
			return nil, err
		}
		entries = append(entries, tarFile{"units/" + name, data, 0o644})
		if u["runsInSafeMode"] == true {
			ul = append(ul, ordObj{{"name", name}, {"runsInSafeMode", true}})
		} else {
			ul = append(ul, ordObj{{"name", name}})
		}
	}
	if ul == nil {
		ul = []any{}
	}
	manifest = manifest.set("units", ul)
	if d, has := c["dropins"]; has {
		list, isL := d.([]any)
		if !isL {
			list = []any{nil}
		}
		var dl []any
		for _, x := range list {
			o := obj(x)
			if o == nil || !dropinUnitRe.MatchString(str(o, "unit")) || !dropinNameRe.MatchString(str(o, "name")) {
				return nil, fmt.Errorf("%s: bad dropins entry %s", id, toJSON(x))
			}
			from := o["from"]
			if !truthy(from) {
				from = o["name"]
			}
			data, err := take(from, "drop-in")
			if err != nil {
				return nil, err
			}
			entries = append(entries, tarFile{"dropins/" + str(o, "unit") + ".d/" + str(o, "name"), data, 0o644})
			dl = append(dl, ordObj{{"unit", o["unit"]}, {"name", o["name"]}})
		}
		manifest = manifest.set("dropins", dl)
	}
	manifest = manifest.del("build")
	entries = append(entries, tarFile{"component.json", manifestData(manifest), 0o644})
	return tgz(byName(entries), packMtime)
}

func oneLineTitle(t any) string { return ctlRe.ReplaceAllString(jsStr(t), " ") }

// serviceUnit: the systemd unit of a service tool.
func serviceUnit(entry O) string {
	sv := obj(entry["daemon"])
	title := oneLineTitle(entry["title"])
	id := str(entry, "id")
	lines := []string{fmt.Sprintf("# %s (%s): a service from its repository's mgu-repo.json, installed by mgu-deploy.", title, id),
		"[Unit]", fmt.Sprintf("Description=%s (%s)", title, id), "RequiresMountsFor=/var/opt"}
	if after := strList(sv["after"]); len(after) > 0 {
		lines = append(lines, "After="+strings.Join(after, " "))
	}
	lines = append(lines, "StartLimitIntervalSec=0", "", "[Service]")
	if sv["user"] == "dynamic" {
		lines = append(lines, "DynamicUser=yes")
	}
	if g := strList(sv["groups"]); len(g) > 0 {
		lines = append(lines, "SupplementaryGroups="+strings.Join(g, " "))
	}
	env := obj(sv["environment"])
	for _, k := range sortedKeys(env) {
		lines = append(lines, fmt.Sprintf("Environment=%s=%s", k, jsStr(env[k])))
	}
	if rd := str(sv, "runtimeDirectory"); rd != "" {
		lines = append(lines, "RuntimeDirectory="+rd, "RuntimeDirectoryMode=0755")
	}
	args := ""
	for _, a := range strList(sv["args"]) {
		args += " " + a
	}
	lines = append(lines, fmt.Sprintf("ExecStart=/var/opt/%s/current/%s%s", id, str(sv, "exec"), args),
		"Restart=always", "RestartSec=3", "", "[Install]", "WantedBy="+str(sv, "wantedBy"), "")
	return strings.Join(lines, "\n")
}

func packService(entry O, byPath map[string]tarFile) ([]byte, error) {
	sv := obj(entry["daemon"])
	exec := str(sv, "exec")
	bin, ok := byPath[exec]
	id := str(entry, "id")
	if !ok {
		return nil, fmt.Errorf("%s: %s/%s is missing", id, str(entry, "path"), exec)
	}
	unit := id + ".service"
	manifest := ordObj{{"id", id}, {"kind", "tool"}, {"version", entry["version"]}, {"title", entry["title"]}, {"description", entry["description"]},
		{"files", []any{ordObj{{"path", exec}, {"mode", "0755"}, {"sha256", sha256hex(bin.data)}}}}, {"units", []any{ordObj{{"name", unit}}}},
		{"enable", []any{ordObj{{"unit", unit}, {"target", sv["wantedBy"]}}}}, {"recmgr", []any{id}}, {"restart", []any{unit}}}
	if truthy(entry["mguProvides"]) {
		manifest = manifest.set("mguProvides", entry["mguProvides"])
	}
	if entry["mguProvides"] == "renderer" {
		manifest = manifest.set("keepRunning", true)
	}
	if truthy(entry["mguHmi"]) {
		manifest = manifest.set("mguHmi", entry["mguHmi"])
	}
	return tgz(byName([]tarFile{{"component.json", manifestData(manifest), 0o644}, {"files/" + exec, bin.data, 0o755},
		{"units/" + unit, []byte(serviceUnit(entry)), 0o644}}), packMtime)
}

type preloadFileSet struct {
	guardSh, guard, guardUnit, check, checkUnit, dropinName, dropin string
}

func preloadFiles(entry O) preloadFileSet {
	pl := obj(entry["preload"])
	id := str(entry, "id")
	title := oneLineTitle(entry["title"])
	D := "/var/opt/" + id
	guard, check := id+"-guard.service", id+"-check.service"
	lib, unit, process := str(pl, "library"), str(pl, "unit"), str(pl, "process")
	n := func(k string) string { return jsNum(numOf(pl[k])) }
	guardSh := `#!/bin/sh
# ` + title + ` (` + id + `): boot guard for ` + lib + ` in ` + unit + `, from its repository's
# mgu-repo.json, installed by mgu-deploy (after idrive7-apps' deploy/mgu-app-install.sh inputgate).
D=` + D + `; SO=$D/current/` + lib + `; RUN=/run/` + id + `.env; N=$D/strikes; MAX=` + n("strikes") + `
n=$(cat "$N" 2>/dev/null); case "$n" in ''|*[!0-9]*) n=0;; esac
# a version installed since the count was kept starts it again
v=$(readlink "$D/current" 2>/dev/null)
if [ "$(cat "$D/strikes.version" 2>/dev/null)" != "$v" ]; then n=0; echo 0 > "$N"; echo "$v" > "$D/strikes.version"; fi
other_preload() {   # the unit's LD_PRELOAD without ours; the last assignment wins, as in systemd
    systemctl cat ` + unit + ` --no-pager 2>/dev/null | awk '
        /^# \// { ours = index($0, "` + id + `") > 0; next }
        ours { next }
        /^[ \t]*Environment=/ && index($0, "LD_PRELOAD=") {
            v = substr($0, index($0, "LD_PRELOAD=") + 11)
            q = index(v, "\""); if (q) v = substr(v, 1, q - 1)
            last = v
        }
        END { print last }' | tr ':' ' ' | tr ' ' '\n' | grep -v '^$' | grep -v '` + id + `' | tr '\n' ' ' | sed 's/ $//'
}
case "${1:-}" in
boot)
    rm -f "$RUN"
    [ -f "$SO" ] || exit 0
    if [ "$n" -ge $MAX ]; then
        echo "` + id + ` left out: ` + process + ` did not come up healthy with it $n times in a row (remove and install it again to retry)"
        exit 0
    fi
    echo $((n + 1)) > "$N"; sync
    other=$(other_preload)
    echo "LD_PRELOAD=${other:+$other }$SO" > "$RUN"
    ;;
check)   # (` + check + `, after ` + unit + `) the process has run with the library long enough
    sleep ` + n("checkAfterSeconds") + `
    p=$(pidof ` + process + ` 2>/dev/null | cut -d' ' -f1)
    if [ -n "$p" ] && grep -q "` + lib + `" "/proc/$p/maps" 2>/dev/null && systemctl is-active -q ` + unit + `; then
        up=$(cut -d. -f1 /proc/uptime); st=$(cut -d')' -f2 "/proc/$p/stat" | awk '{print $20}')
        if [ $((up - st / 100)) -ge ` + n("healthySeconds") + ` ]; then echo 0 > "$N"; sync; echo "` + id + `: ` + process + ` healthy with it"; fi
    fi
    # never exit: the head unit's lifecycle reboots the unit when a service stops
    while :; do sleep 86400; done
    ;;
esac
exit 0
`
	guardUnit := `# ` + title + ` (` + id + `): decides at boot whether ` + unit + ` loads ` + lib + `
[Unit]
Description=` + id + ` boot guard
DefaultDependencies=no
RequiresMountsFor=` + D + `
Before=` + unit + `

[Service]
Type=oneshot
# stays "active" after it ran: a service that stops makes the head unit's lifecycle reboot the unit
RemainAfterExit=yes
TimeoutStartSec=10
ExecStart=/bin/sh ` + D + `/current/guard.sh boot
`
	checkUnit := `# ` + title + ` (` + id + `): ` + process + ` came up healthy with ` + lib + `: reset the guard
[Unit]
Description=` + id + ` check
After=` + unit + `
RequiresMountsFor=` + D + `

[Service]
# runs on after the check (never exits): a service that stops makes the head unit reboot
Type=simple
ExecStart=/bin/sh ` + D + `/current/guard.sh check
`
	dropin := `# ` + title + ` (` + id + `): ` + lib + ` in ` + unit + `, loaded only if ` + guard + ` puts /run/` + id + `.env there
[Unit]
Wants=` + guard + ` ` + check + `
After=` + guard + `

[Service]
EnvironmentFile=-/run/` + id + `.env
`
	return preloadFileSet{guardSh, guard, guardUnit, check, checkUnit, "zz-" + id + ".conf", dropin}
}

func packPreload(entry O, byPath map[string]tarFile) ([]byte, error) {
	pl := obj(entry["preload"])
	libName := str(pl, "library")
	lib, ok := byPath[libName]
	id := str(entry, "id")
	if !ok {
		return nil, fmt.Errorf("%s: %s/%s is missing", id, str(entry, "path"), libName)
	}
	f := preloadFiles(entry)
	guardSh := []byte(f.guardSh)
	manifest := ordObj{{"id", id}, {"kind", "tool"}, {"version", entry["version"]}, {"title", entry["title"]}, {"description", entry["description"]},
		{"files", []any{ordObj{{"path", libName}, {"mode", "0755"}, {"sha256", sha256hex(lib.data)}},
			ordObj{{"path", "guard.sh"}, {"mode", "0755"}, {"sha256", sha256hex(guardSh)}}}},
		{"units", []any{ordObj{{"name", f.guard}}, ordObj{{"name", f.check}}}}, {"dropins", []any{ordObj{{"unit", pl["unit"]}, {"name", f.dropinName}}}},
		{"enable", []any{}}, {"recmgr", []any{}}, {"restart", []any{}}}
	if truthy(entry["mguHmi"]) {
		manifest = manifest.set("mguHmi", entry["mguHmi"])
	}
	if truthy(entry["mguNeeds"]) {
		manifest = manifest.set("mguNeeds", entry["mguNeeds"])
	}
	return tgz(byName([]tarFile{{"component.json", manifestData(manifest), 0o644}, {"files/" + libName, lib.data, 0o755},
		{"files/guard.sh", guardSh, 0o755}, {"units/" + f.guard, []byte(f.guardUnit), 0o644}, {"units/" + f.check, []byte(f.checkUnit), 0o644},
		{"dropins/" + str(pl, "unit") + ".d/" + f.dropinName, []byte(f.dropin), 0o644}}), packMtime)
}

/* ---- an app built under another id ---- */

// renameable: a repo-tree app that can be built under another id.
func renameable(entry O) bool {
	if entry["kind"] != "app" || !truthy(entry["path"]) {
		return false
	}
	if entry["script"] == nil {
		return true
	}
	p := strings.Split(str(entry, "path"), "/")
	return p[len(p)-1] == str(entry, "id") && truthy(entry["buildSpec"]) && truthy(entry["manifest"])
}

var (
	renameNS = func() []byte { b, _ := hex.DecodeString("3f6c8e1a2b7d4c5e9a0b1c2d3e4f5a6b"); return b }()
	uuidRe   = regexp.MustCompile(`[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}`)
	pkgJSON  = regexp.MustCompile(`(^|/)package\.json$`)
	textExt  = regexp.MustCompile(`\.(json|js|xml)$`)
)

func uuid5(name string) string {
	h := sha1.New()
	h.Write(renameNS)
	h.Write([]byte(name))
	s := h.Sum(nil)
	s[6] = (s[6] & 0x0f) | 0x50
	s[8] = (s[8] & 0x3f) | 0x80
	x := hex.EncodeToString(s[:16])
	return x[0:8] + "-" + x[8:12] + "-" + x[12:16] + "-" + x[16:20] + "-" + x[20:]
}

// editJSON: a JSON file's object edited in place, written back as
// JSON.stringify(doc, null, 2) writes it, its keys in their order.
func editJSON(data []byte, what string, edit func(ordObj) ordObj) ([]byte, error) {
	v, err := parseOrdered(data)
	if err != nil {
		return nil, fmt.Errorf("%s is not JSON", what)
	}
	o, ok := v.(ordObj)
	if !ok {
		return nil, fmt.Errorf("%s is not JSON", what)
	}
	return []byte(jsStringifyIndent(edit(o), "  ") + "\n"), nil
}

type madeOver struct {
	entry O
	files []tarFile
}

// renameApp: a repo-tree app made over to install as unitID beside another app of its own id.
func renameApp(entry O, files []tarFile, unitID string) (*madeOver, error) {
	id, version := str(entry, "id"), str(entry, "version")
	if !renameable(entry) {
		return nil, fmt.Errorf("%s cannot be built under another id", id)
	}
	artifact := merged(obj(entry["artifact"]), O{"name": fmt.Sprintf("%s@%s.tgz", unitID, version)})
	if script := obj(entry["script"]); script != nil {
		dir := str(entry, "path")
		to := dir[:len(dir)-len(id)] + unitID
		for _, f := range files {
			if strings.HasPrefix(f.name, to+"/") {
				return nil, fmt.Errorf("%s is already in the repo", to)
			}
		}
		man := str(entry, "manifest")
		manifest := to + man[len(dir):]
		var copies []tarFile
		for _, f := range files {
			if !strings.HasPrefix(f.name, dir+"/") {
				continue
			}
			data := f.data
			if f.name == man {
				key := "id"
				if pkgJSON.MatchString(man) {
					key = "name"
				}
				d, err := editJSON(f.data, man, func(doc ordObj) ordObj { return doc.set(key, unitID) })
				if err != nil {
					return nil, err
				}
				data = d
			}
			copies = append(copies, tarFile{to + f.name[len(dir):], data, f.mode})
		}
		sc, err := checkScript(entry["buildSpec"], map[string]string{"id": unitID, "version": version, "dir": to})
		if err != nil {
			return nil, err
		}
		sc["network"] = script["network"]
		e := merged(entry, O{"id": unitID, "path": to, "manifest": manifest, "script": sc, "artifact": artifact})
		return &madeOver{entry: e, files: append(append([]tarFile(nil), files...), copies...)}, nil
	}
	var m O
	for _, f := range files {
		if f.name == "mgu-app.json" {
			v, err := parseJSONAs(f.data, "mgu-app.json")
			if err != nil {
				return nil, err
			}
			m = obj(v)
		}
	}
	if m == nil || m["id"] != id || !safeRel(m["tree"]) {
		return nil, fmt.Errorf("%s/mgu-app.json does not name %s", str(entry, "path"), id)
	}
	mt := str(m, "tree")
	tree := mt
	if mt == id+"@"+version {
		tree = unitID + "@" + version
	}
	inTree := func(name string) string {
		if strings.HasPrefix(name, mt+"/") {
			return tree + name[len(mt):]
		}
		return name
	}
	uuids := map[string]string{}
	for _, f := range files {
		if f.name == mt+"/rhmiData/application.json" {
			for _, u := range uuidRe.FindAllString(string(f.data), -1) {
				l := strings.ToLower(u)
				uuids[l] = uuid5(unitID + ":" + l)
			}
		}
	}
	edits := map[string]func(ordObj) ordObj{
		"mgu-app.json": func(doc ordObj) ordObj {
			mods := []any{}
			m, _ := doc.get("modules")
			for _, x := range arr(m) {
				if s, ok := x.(string); ok {
					mods = append(mods, inTree(s))
				} else {
					mods = append(mods, x)
				}
			}
			return doc.set("id", unitID).set("tree", tree).set("modules", mods)
		},
		mt + "/package.json": func(doc ordObj) ordObj { return doc.set("name", unitID) },
		mt + "/npm-shrinkwrap.json": func(doc ordObj) ordObj {
			if n, _ := doc.get("name"); n == id {
				return doc.set("name", unitID)
			}
			return doc
		},
		mt + "/config/base.json": func(doc ordObj) ordObj {
			sv, _ := doc.get("settings")
			if st, ok := sv.(ordObj); ok {
				if v, has := st.get(id); has {
					return doc.set("settings", st.set(unitID, v).del(id))
				}
			}
			return doc
		},
		mt + "/rhmiData/application.json": func(doc ordObj) ordObj {
			av, _ := doc.get("application")
			app, ok := av.(ordObj)
			if !ok {
				return doc
			}
			if n, _ := app.get("name"); n == id {
				app = app.set("name", unitID)
			}
			eps, _ := app.get("entryPoints")
			for i, x := range arr(eps) {
				if ep, ok := x.(ordObj); ok {
					if n, _ := ep.get("name"); n == id {
						arr(eps)[i] = ep.set("name", unitID)
					}
				}
			}
			return doc.set("application", app)
		},
	}
	out := make([]tarFile, 0, len(files))
	for _, f := range files {
		data := f.data
		if ed, ok := edits[f.name]; ok {
			d, err := editJSON(f.data, f.name, ed)
			if err != nil {
				return nil, err
			}
			data = d
		}
		if len(uuids) > 0 && textExt.MatchString(f.name) {
			data = []byte(uuidRe.ReplaceAllStringFunc(string(data), func(u string) string {
				if n, ok := uuids[strings.ToLower(u)]; ok {
					return n
				}
				return u
			}))
		}
		out = append(out, tarFile{inTree(f.name), data, f.mode})
	}
	return &madeOver{entry: merged(entry, O{"id": unitID, "artifact": artifact}), files: out}, nil
}

// packageID: the id a built package installs as, in the deploy tool's order;
// "" for a tool kit or anything else.
func packageID(data []byte, maxBytes int64) (string, error) {
	members, err := untgz(bytes.NewReader(data), maxBytes)
	if err != nil {
		return "", err
	}
	by := map[string][]byte{}
	for _, m := range members {
		by[strings.TrimPrefix(m.name, "./")] = m.data
	}
	if _, ok := by["component.json"]; ok {
		return "", nil
	}
	if b, ok := by["mgu-app.json"]; ok {
		v, err := parseJSONAs(b, "mgu-app.json")
		if err != nil {
			return "", err
		}
		return jsStr(obj(v)["id"]), nil
	}
	for _, n := range []string{"package.json", "package/package.json", "source/package.json"} {
		if b, ok := by[n]; ok {
			v, err := parseJSONAs(b, n)
			if err != nil {
				return "", err
			}
			return jsStr(obj(v)["name"]), nil
		}
	}
	return "", nil
}

// subtree: the files under rel, named relative to it.
func subtree(files []tarFile, rel string) []tarFile {
	prefix := rel + "/"
	var out []tarFile
	for _, f := range files {
		if strings.HasPrefix(f.name, prefix) {
			out = append(out, tarFile{f.name[len(prefix):], f.data, f.mode})
		}
	}
	return out
}

// partPaths: the paths a repo-tree entry is made from; nil when its build names no shared files.
func partPaths(entry O) []string {
	p := str(entry, "path")
	if p == "" {
		return nil
	}
	if d := obj(entry["daemon"]); d != nil && truthy(d["exec"]) {
		return []string{p + "/" + str(d, "exec")}
	}
	if pl := obj(entry["preload"]); pl != nil && truthy(pl["library"]) {
		return []string{p + "/" + str(pl, "library")}
	}
	if entry["script"] == nil {
		return []string{p}
	}
	spec := contentSpec(O{"kind": "app", "path": p, "build": entry["buildSpec"]}, nil, obj(entry["script"]))
	paths := strList(spec["paths"])
	if paths[0] == "" {
		return nil
	}
	return paths
}

// buildPaths: an app's folder, its build's shared files and the script.
func buildPaths(entry O) []string {
	b := obj(entry["buildSpec"])
	cands := append([]any{entry["path"]}, arr(b["shared"])...)
	cands = append(cands, b["python"], b["node"])
	var out []string
	for _, x := range cands {
		if safeRel(x) {
			out = append(out, x.(string))
		}
	}
	return out
}

var _ = errors.New
var _ = sort.Strings
