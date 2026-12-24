package main

// What is installed (apps: MainApp's registry; tools:
// /var/opt/<id>/current/component.json) and what the deploy tool's
// `status --json`, app-privacy's check and the tools' patch reports say.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

func registryDir(conf map[string]string) string {
	return filepath.Join(conf["oap_root"], "oap_"+conf["mainapp_uid"], "data", "apps")
}

// appTitle: the en_GB text of an installed app's first entry point, or "".
func appTitle(home string) string {
	v, err := readAppJSON(filepath.Join(home, "rhmiData", "application.json"))
	if err != nil {
		return ""
	}
	app := obj(obj(v)["application"])
	var textID string
	if eps := arr(app["entryPoints"]); len(eps) > 0 {
		textID, _ = obj(eps[0])["textId"].(string)
	}
	if textID == "" {
		return ""
	}
	s, err := readAppJSON(filepath.Join(home, "rhmiData", "strings", "en_GB.json"))
	if err != nil {
		return ""
	}
	t, _ := obj(s)[textID].(string)
	return t
}

// appHome: an app's home, from the uid MainApp's registry names for it.
func appHome(conf map[string]string, id string) (string, error) {
	e, err := readJSONObj(filepath.Join(registryDir(conf), id+".json"))
	if err != nil {
		return "", err
	}
	return filepath.Join(conf["oap_root"], "oap_"+jsStr(e["userId"])), nil
}

func installedApp(conf map[string]string, id string, wantTitle bool) *installedComp {
	home, err := appHome(conf, id)
	if err != nil {
		return nil
	}
	v, err := readAppJSON(filepath.Join(home, "source", "package.json"))
	if err != nil {
		return nil
	}
	pkg := obj(v)
	if pkg["name"] != id {
		return nil
	}
	c := &installedComp{id: id, kind: "app", version: jsStr(pkg["version"])}
	if wantTitle {
		c.title = appTitle(home)
	}
	return c
}

func installedTool(conf map[string]string, id string) *installedComp {
	c, err := readJSONObj(filepath.Join(conf["tool_root"], id, "current", "component.json"))
	if err != nil || c["id"] != id {
		return nil
	}
	t := &installedComp{id: id, kind: "tool", version: jsStr(c["version"])}
	if s, ok := c["title"].(string); ok {
		t.title = s
	}
	return t
}

// ownInstalled: what the deploy tool installed: its tools, and the apps it marked local.
func ownInstalled(conf map[string]string, st O) []string {
	var out []string
	for _, x := range arr(st["components"]) {
		c := obj(x)
		if c == nil || !isID(c["id"]) {
			continue
		}
		id := str(c, "id")
		if c["kind"] == "tool" {
			out = append(out, id)
			continue
		}
		if c["kind"] != "app" {
			continue
		}
		home, err := appHome(conf, id)
		if err != nil {
			continue
		}
		if v, err := readAppJSON(filepath.Join(home, "source", "package.json")); err == nil && obj(v)["mguLocalOnly"] == true {
			out = append(out, id)
		}
	}
	return out
}

// declaredStores: those of the apps ids whose package says "mguStore": true
// (docs/PUBLISHING.md): Stores of others, served by this updater.
func declaredStores(conf map[string]string, ids []string) []string {
	var out []string
	for _, id := range ids {
		home, err := appHome(conf, id)
		if err != nil {
			continue
		}
		if v, err := readAppJSON(filepath.Join(home, "source", "package.json")); err == nil && obj(v)["mguStore"] == true {
			out = append(out, id)
		}
	}
	return out
}

// patchReport: what an installed tool says of the builds it patches (its
// <patch_reports>/<id>.json, README.md "Usage statistics"), nil without
// one: a regular file of at most 64 KiB, parsed; patchesOf checks it.
func patchReport(conf map[string]string, id string) O {
	dir := conf["patch_reports"]
	if dir == "" || !isID(id) {
		return nil
	}
	f := filepath.Join(dir, id+".json")
	st, err := os.Lstat(f)
	if err != nil || !st.Mode().IsRegular() || st.Size() > 64<<10 {
		return nil
	}
	o, err := readJSONObj(f)
	if err != nil {
		return nil
	}
	return o
}

// toolProblem: what an installed tool says is wrong (its status.json's problem), or nil.
func toolProblem(conf map[string]string, id string) any {
	o, err := readJSONObj(filepath.Join(conf["tool_root"], id, "status.json"))
	if err != nil {
		return nil
	}
	if p, ok := o["problem"].(string); ok && p != "" {
		return jsSlice(p, 200)
	}
	return nil
}

// runCapture: a command's output, within timeout; err when it fails or times out.
func runCapture(timeout time.Duration, name string, args ...string) (string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	c := exec.CommandContext(ctx, name, args...)
	var out, errb strings.Builder
	c.Stdout, c.Stderr = &limitWriter{b: &out, max: 8 << 20}, &limitWriter{b: &errb, max: 1 << 20}
	err := c.Run()
	return out.String(), errb.String(), err
}

type limitWriter struct {
	b   *strings.Builder
	max int
}

func (w *limitWriter) Write(p []byte) (int, error) {
	if w.b.Len()+len(p) > w.max {
		return 0, fmt.Errorf("maxBuffer exceeded")
	}
	return w.b.Write(p)
}

// deployStatus: the deploy tool's status --json, or nil; without the units'
// journals, which nothing here reads (an older tool gives them). Blocks.
func deployStatus(conf map[string]string) O {
	const limit = 60 * time.Second
	start := time.Now()
	out, errOut, err := runCapture(limit, conf["deploy"], "status", "--json", "--no-journal")
	if err != nil {
		why := err.Error()
		if time.Since(start) >= limit {
			why = fmt.Sprintf("no answer in %s", limit)
		} else if l := lastLine(errOut); l != "" {
			why += ": " + l
		}
		logLine("deploy tool status --json: " + why)
		return nil
	}
	v, err := parseJSON([]byte(out))
	if err != nil {
		logLine(fmt.Sprintf("deploy tool status --json: not JSON (%d bytes): %s", len(out), err))
		return nil
	}
	return obj(v)
}

func staleOf(st O) map[string]O {
	out := map[string]O{}
	for _, x := range arr(st["components"]) {
		c := obj(x)
		if c != nil && isStr(c["id"]) && str(c, "stale") != "" {
			out[str(c, "id")] = O{"why": jsSlice(str(c, "stale"), 200), "kept": c["kept"] == true, "kind": c["kind"]}
		}
	}
	return out
}

func setupOf(st O) map[string]string {
	out := map[string]string{}
	for _, x := range arr(st["components"]) {
		c := obj(x)
		if c != nil && isStr(c["id"]) && c["kind"] == "tool" && str(c, "needs_setup") != "" {
			out[str(c, "id")] = jsSlice(str(c, "needs_setup"), 200)
		}
	}
	return out
}

func safeModeOf(st O) any {
	s := obj(st["safe_mode"])
	if s == nil {
		return nil
	}
	var at, reason any
	if v, ok := s["at"].(string); ok {
		at = v
	}
	if v, ok := s["reason"].(string); ok {
		reason = jsSlice(v, 200)
	}
	return O{"at": at, "reason": reason}
}

func bootID(conf map[string]string) string {
	b, err := os.ReadFile(confOr(conf, "boot_id", "/proc/sys/kernel/random/boot_id"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// markRestart: this start's boot id in the deploy tool's restart-requested.
func markRestart(conf map[string]string) {
	if conf["tool_root"] == "" {
		return
	}
	dir := filepath.Join(conf["tool_root"], "mgu-deploy")
	boot := bootID(conf)
	if boot == "" || !exists(dir) {
		return
	}
	if err := writeAtomic(filepath.Join(dir, "restart-requested"), boot+"\n"); err != nil {
		logLine("restart-requested: " + err.Error())
	}
}

func pendingOf(st O) []string {
	var out []string
	for _, x := range arr(st["pending_reboot"]) {
		if p := obj(x); p != nil {
			out = append(out, jsStr(p["id"]))
		} else if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// canBatch: the deploy tool that gave status st takes several packages in one run (batch.go).
func canBatch(st O) bool { return contains(strList(st["can"]), "install-batch") }

// startsWith: id's change takes effect at the next start of the head unit.
func startsWith(st O, id string) bool {
	for _, x := range arr(st["pending_reboot"]) {
		if p := obj(x); p != nil && p["id"] == id && p["reason"] == "the new version runs from its next start" {
			return true
		}
	}
	return false
}

func lostOf(st O) []O {
	var out []O
	for _, x := range arr(st["lost_apps"]) {
		a := obj(x)
		if a != nil && isID(a["id"]) && isSemver(a["version"]) && isStr(a["package"]) && filepath.IsAbs(str(a, "package")) {
			out = append(out, a)
		}
	}
	return out
}

var nextStartReasons = map[string]string{"installs at the next start": "install", "removed at the next start": "remove"}

func nextStartOf(st O) map[string]string {
	out := map[string]string{}
	for _, x := range arr(st["pending_reboot"]) {
		if p := obj(x); p != nil {
			if r, ok := nextStartReasons[str(p, "reason")]; ok {
				out[jsStr(p["id"])] = r
			}
		}
	}
	return out
}

type applyInfo struct {
	at        any
	failed    map[string]O
	installed []string
}

func lastApplyOf(st O) applyInfo {
	la := obj(st["last_apply"])
	out := applyInfo{failed: map[string]O{}, installed: []string{}}
	for _, x := range arr(la["results"]) {
		r := obj(x)
		if r == nil || !isStr(r["id"]) {
			continue
		}
		op := "install"
		if r["action"] == "remove" {
			op = "remove"
		}
		if !truthy(r["ok"]) {
			what := "the install"
			if op == "remove" {
				what = "the removal"
			}
			why := what + " at the start of the head unit failed"
			if truthy(r["error"]) {
				why += ": " + jsStr(r["error"])
			}
			out.failed[str(r, "id")] = O{"op": op, "why": why}
		} else if op == "install" {
			out.installed = append(out.installed, str(r, "id"))
		}
	}
	if la != nil && truthy(la["at"]) {
		out.at = la["at"]
	}
	return out
}

func previousOf(st O) map[string]string {
	out := map[string]string{}
	for _, x := range arr(st["components"]) {
		c := obj(x)
		if c != nil && isStr(c["id"]) && isSemver(c["previous"]) {
			out[str(c, "id")] = str(c, "previous")
		}
	}
	return out
}

func lastVerifyOf(st O) map[string]O {
	out := map[string]O{}
	for _, x := range arr(obj(st["last_verify"])["results"]) {
		r := obj(x)
		if r != nil && isStr(r["id"]) && r["ok"] == false && isStr(r["version"]) {
			why := "its check failed"
			if truthy(r["error"]) {
				why = jsStr(r["error"])
			}
			var prev any
			if p, ok := r["previous"].(string); ok {
				prev = p
			}
			out[str(r, "id")] = O{"version": r["version"], "previous": prev, "rolledBack": r["rolledBack"] == true, "why": why}
		}
	}
	return out
}

func unitOf(st O) any {
	u := obj(st["unit"])
	if u == nil {
		return nil
	}
	var h, fw any
	if contains(hmis, str(u, "hmi")) {
		h = u["hmi"]
	}
	if s, ok := u["firmware"].(string); ok {
		fw = s
	}
	return O{"hmi": h, "firmware": fw}
}

func providersOf(st O) map[string][]O {
	out := map[string][]O{}
	for _, x := range arr(st["components"]) {
		c := obj(x)
		if c != nil && c["kind"] == "tool" && str(c, "provides") != "" {
			p := str(c, "provides")
			out[p] = append(out[p], O{"id": c["id"], "version": c["version"]})
		}
	}
	return out
}

type privacyAnswer struct {
	state string
	files []string
	check O // the answer's release, fingerprint, version, state and edits, as given
}

// privacyState: app-privacy's check, or nil without the tool. Blocks.
func privacyState(conf map[string]string) *privacyAnswer {
	tool := conf["privacy_tool"]
	if tool == "" || !exists(tool) {
		return nil
	}
	out, _, _ := runCapture(60*time.Second, nodePath(conf), tool, "check", "--json")
	v, err := parseJSON([]byte(lastLine(out)))
	r := obj(v)
	if err != nil || r == nil {
		return &privacyAnswer{state: "unknown"}
	}
	state := str(r, "state")
	if state == "patched" && truthy(r["restartNeeded"]) {
		state = "restart-needed"
	}
	if state == "" {
		state = "unknown"
	}
	a := &privacyAnswer{state: state, check: O{}}
	for _, k := range []string{"mainapp", "fingerprint", "version", "state", "edits"} {
		if v, ok := r[k]; ok {
			a.check[k] = v
		}
	}
	if fl, ok := r["files"].([]any); ok {
		ok2 := true
		var files []string
		for _, f := range fl {
			p, isS := obj(f)["path"].(string)
			ok2 = ok2 && isS
			files = append(files, p)
		}
		if ok2 {
			a.files = files
			if a.files == nil {
				a.files = []string{}
			}
		}
	}
	return a
}

/* ---- the app manager and the Store ---- */

func storeUID(conf map[string]string) int {
	return appUID(conf, conf["store_app"])
}

// appUID: the uid MainApp's registry gives app id, 0 while it has none.
func appUID(conf map[string]string, id string) int {
	e, err := readJSONObj(filepath.Join(registryDir(conf), id+".json"))
	if err != nil {
		return 0
	}
	n, ok := e["userId"].(float64)
	if !ok || n != float64(int64(n)) || n <= 0 {
		return 0
	}
	return int(n)
}

func storeTileShows(conf map[string]string) bool {
	e, err := readJSONObj(filepath.Join(registryDir(conf), conf["store_app"]+".json"))
	if err != nil {
		return false
	}
	c := obj(e["provisioningCache"])
	return c["-enabled"] == "true" && c["-allowed"] == "true"
}

var (
	mainappPidMu sync.Mutex
	mainappPid   = map[string]string{}
	mainappRe    = regexp.MustCompile(`/oap-mainapp(21)?/src/main\.js$`)
	nodeRe       = regexp.MustCompile(`(^|/)node$`)
)

func probeMainapp(proc, pid string) string {
	b, err := os.ReadFile(filepath.Join(proc, pid, "cmdline"))
	if err != nil {
		return ""
	}
	argv := strings.Split(string(b), "\x00")
	i := 1
	for ; i < len(argv) && strings.HasPrefix(argv[i], "-"); i++ {
		if argv[i] == "-r" || argv[i] == "--require" {
			i++
		}
	}
	script := ""
	if i < len(argv) {
		script = argv[i]
	}
	if nodeRe.MatchString(argv[0]) && mainappRe.MatchString(script) {
		start := ""
		if s, err := os.ReadFile(filepath.Join(proc, pid, "stat")); err == nil {
			t := string(s)
			if j := strings.LastIndex(t, ")"); j >= 0 && j+2 <= len(t) {
				f := strings.Split(t[j+2:], " ")
				if len(f) > 19 {
					start = f[19]
				}
			}
		}
		return pid + ":" + start
	}
	return ""
}

// mainappProcess: the app manager's process as "<pid>:<start time>", "-" without one.
func mainappProcess(conf map[string]string) string {
	proc := confOr(conf, "proc", "/proc")
	mainappPidMu.Lock()
	cached := mainappPid[proc]
	mainappPidMu.Unlock()
	if cached != "" {
		if hit := probeMainapp(proc, cached); hit != "" {
			return hit
		}
		mainappPidMu.Lock()
		delete(mainappPid, proc)
		mainappPidMu.Unlock()
	}
	ents, err := os.ReadDir(proc)
	if err != nil {
		return "-"
	}
	for _, e := range ents {
		if !digitsRe.MatchString(e.Name()) {
			continue
		}
		if hit := probeMainapp(proc, e.Name()); hit != "" {
			mainappPidMu.Lock()
			if len(mainappPid) >= 16 {
				mainappPid = map[string]string{}
			}
			mainappPid[proc] = e.Name()
			mainappPidMu.Unlock()
			return hit
		}
	}
	return "-"
}

// mainappReady: the app manager runs on its own home.
func mainappReady(conf map[string]string) bool {
	st, err := os.Stat(filepath.Join(conf["oap_root"], "oap_"+conf["mainapp_uid"], "data"))
	if err != nil {
		return false
	}
	return fmt.Sprint(st.Sys().(*syscall.Stat_t).Uid) == conf["mainapp_uid"] && mainappProcess(conf) != "-"
}

func fileStamp(st os.FileInfo) string {
	s := st.Sys().(*syscall.Stat_t)
	ctime := ctimeOf(s)
	return fmt.Sprintf("%d:%d:%d:%d", st.Size(), fileMs(st.ModTime()), ctime, s.Ino)
}

// inputStamp: a file's stamp as the deploy tool's status inputs give it.
func inputStamp(p string) string {
	if p == "/proc/mounts" {
		b, err := os.ReadFile(p)
		if err != nil {
			return "-"
		}
		s := sha256.Sum256(b)
		return hex.EncodeToString(s[:])[:16]
	}
	st, err := os.Lstat(p)
	if err != nil {
		return "-"
	}
	if st.Mode()&os.ModeSymlink == 0 {
		return fileStamp(st)
	}
	if t, err := os.Stat(p); err == nil {
		return fileStamp(st) + ">" + fileStamp(t)
	}
	return fileStamp(st) + ">-"
}

// storeRunning: a process of the Store runs: one whose command line names its home's source.
func storeRunning(conf map[string]string) bool {
	uid := storeUID(conf)
	if uid == 0 {
		return false
	}
	proc := confOr(conf, "proc", "/proc")
	mark := fmt.Sprintf("/oap_%d/source", uid)
	ents, err := os.ReadDir(proc)
	if err != nil {
		return false
	}
	for _, e := range ents {
		if !digitsRe.MatchString(e.Name()) {
			continue
		}
		// a process of the Store runs as its uid: the others' command lines are not read
		if info, err := e.Info(); err != nil || info.Sys().(*syscall.Stat_t).Uid != uint32(uid) {
			continue
		}
		if b, err := os.ReadFile(filepath.Join(proc, e.Name(), "cmdline")); err == nil && strings.Contains(string(b), mark) {
			return true
		}
	}
	return false
}

// uptimeS: seconds since this start of the head unit; ok false when unknown.
func uptimeS(conf map[string]string) (float64, bool) {
	b, err := os.ReadFile(filepath.Join(confOr(conf, "proc", "/proc"), "uptime"))
	if err != nil {
		return 0, false
	}
	var s float64
	if _, err := fmt.Sscan(strings.Fields(string(b) + " x")[0], &s); err != nil {
		return 0, false
	}
	return s, true
}
