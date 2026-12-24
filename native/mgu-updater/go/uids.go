package main

// The uids the updater runs its parts as: build (a repo's build script;
// build2 and build3 for those that run beside it),
// fetch (downloads; the one the uplink lets out) and web (the phone page).
// None has an account; each is a number nothing else on the unit holds,
// picked on the unit and kept in <state_dir>/uids.json.
//
// Taken: every uid and gid in /etc/passwd and /etc/group, every OAP app's
// (oap_<uid> folders, MainApp's registry and uids.txt), the uids other
// components gave the uplink (its uids.d), MainApp's own (mainAppUids) and,
// when picking, those of running processes. MainApp gives apps the uids of
// the ranges its config/base.json names (usableUidsAndGids, and
// usableUidsAndGidsRse for the rear-seat screens), so a pick is the lowest
// free number above them, never inside one. The config is that of the
// MainApp the unit runs: the one folder of /usr/lib/oap-mainapp (iDrive 7)
// and oap-mainapp21 (iDrive 8) that has one, else the running HMI's.
// Without it nothing is picked: kept uids stay in use, a role without one
// has none until the config can be read or updater.conf names one.
//
// A kept uid that is taken since is picked again (ensure() names the roles
// that changed and their old uids, for the caller to retire). updater.conf's
// build_uid, fetch_uid and web_uid are used as they are. The build and
// fetch gids are their uids' numbers, the web gid socket_group's;
// build_gid, fetch_gid and web_gid override them.
//
// The fetch uid is also written to <state_dir>/internet-uids, which the
// deploy tool copies into the uplink's uids.d/mgu-updater on its installs,
// and straight into that drop-in while the uplink is installed. An uplink
// older than 0.4.0 reads no uids.d and lets out only 12990: while one runs,
// downloads run as 12990.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

var uidRoles = []string{"build", "fetch", "web", "build2", "build3"}

// buildRoles: one build runs as each; without a uid for the later ones fewer run at once.
var buildRoles = []string{"build", "build2", "build3"}

const (
	maxUID      = 60000
	legacyFetch = 12990
)

var mainapps = []struct{ root, hmi string }{{"/usr/lib/oap-mainapp", "HmiMain3D"}, {"/usr/lib/oap-mainapp21", "Hmi8"}}

func fileLines(file string) []string {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	return strings.Split(string(b), "\n")
}

func listDir(dir string) []string {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(ents))
	for _, e := range ents {
		out = append(out, e.Name())
	}
	return out
}

func isIDNum(n float64) bool { return n > 0 && n == float64(int64(n)) }

func confOr(conf map[string]string, k, def string) string {
	if v, ok := conf[k]; ok && v != "" {
		return v
	}
	return def
}

var digitsRe = regexp.MustCompile(`^\d+$`)

func mainappFile(conf map[string]string) string {
	if v := conf["mainapp_config"]; v != "" {
		return v
	}
	roots := mainapps
	if v := conf["mainapp_roots"]; v != "" {
		roots = nil
		for i, r := range strings.Fields(v) {
			if i < len(mainapps) {
				roots = append(roots, struct{ root, hmi string }{r, mainapps[i].hmi})
			}
		}
	}
	var have []struct{ root, hmi string }
	for _, m := range roots {
		if exists(filepath.Join(m.root, "config", "base.json")) {
			have = append(have, m)
		}
	}
	if len(have) > 1 {
		proc := confOr(conf, "proc_dir", "/proc")
		var running []string
		for _, n := range listDir(proc) {
			if digitsRe.MatchString(n) {
				l := fileLines(filepath.Join(proc, n, "comm"))
				if len(l) > 0 {
					running = append(running, strings.TrimSpace(l[0]))
				}
			}
		}
		var which []string
		for _, m := range have {
			if contains(running, m.hmi) {
				which = append(which, m.root)
			}
		}
		if len(which) == 1 {
			return filepath.Join(which[0], "config", "base.json")
		}
		return ""
	}
	if len(have) == 1 {
		return filepath.Join(have[0].root, "config", "base.json")
	}
	return ""
}

type uidRange struct{ min, max int }

type mainappCfg struct {
	ranges []uidRange
	own    []int
}

func numOf(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil || strings.TrimSpace(x) == "" {
			if strings.TrimSpace(x) == "" {
				return 0
			}
			return -1
		}
		return f
	case bool:
		if x {
			return 1
		}
		return 0
	case nil:
		return 0
	}
	return -1
}

func mainappConfig(conf map[string]string) *mainappCfg {
	file := mainappFile(conf)
	if file == "" {
		return nil
	}
	c, err := readJSONObj(file)
	if err != nil {
		return nil
	}
	cands := []any{c["usableUidsAndGids"]}
	rse := obj(c["usableUidsAndGidsRse"])
	for _, k := range jsKeys(rse) {
		cands = append(cands, rse[k])
	}
	cfg := &mainappCfg{}
	for _, x := range cands {
		r := obj(x)
		if r == nil {
			continue
		}
		mn, mx := numOf(r["min"]), numOf(r["max"])
		if isIDNum(mn) && mx >= mn {
			cfg.ranges = append(cfg.ranges, uidRange{int(mn), int(mx)})
		}
	}
	if len(cfg.ranges) == 0 {
		return nil
	}
	for _, x := range arr(c["mainAppUids"]) {
		if n := numOf(x); isIDNum(n) {
			cfg.own = append(cfg.own, int(n))
		}
	}
	return cfg
}

func takenIDs(conf map[string]string, cfg *mainappCfg, withProcs bool) map[int]bool {
	ids := map[int]bool{}
	add := func(s string) {
		if strings.TrimSpace(s) == "" {
			return
		}
		if n, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil && isIDNum(n) {
			ids[int(n)] = true
		}
	}
	etc := confOr(conf, "etc_dir", "/etc")
	for _, l := range fileLines(filepath.Join(etc, "passwd")) {
		f := strings.Split(l, ":")
		if len(f) > 2 {
			add(f[2])
		}
		if len(f) > 3 {
			add(f[3])
		}
	}
	for _, l := range fileLines(filepath.Join(etc, "group")) {
		if f := strings.Split(l, ":"); len(f) > 2 {
			add(f[2])
		}
	}
	oap := confOr(conf, "oap_root", "/var/opt/public/oap")
	re := regexp.MustCompile(`^oap_(\d+)$`)
	for _, n := range listDir(oap) {
		if m := re.FindStringSubmatch(n); m != nil {
			add(m[1])
		}
	}
	mgr := filepath.Join(oap, "oap_"+confOr(conf, "mainapp_uid", "12201"))
	for _, n := range listDir(filepath.Join(mgr, "data", "apps")) {
		if e, err := readJSONObj(filepath.Join(mgr, "data", "apps", n)); err == nil {
			if v, ok := e["userId"]; ok {
				add(jsStr(v))
			}
		}
	}
	for _, l := range fileLines(filepath.Join(mgr, "security", "uids.txt")) {
		add(strings.Split(l, "=")[0])
	}
	dropins := filepath.Join(confOr(conf, "tool_root", "/var/opt"), confOr(conf, "uplink_tool", "mgu-uplink"), "uids.d")
	sep := regexp.MustCompile(`[\s,]+`)
	for _, n := range listDir(dropins) {
		if n == "mgu-updater" || strings.HasPrefix(n, ".") {
			continue
		}
		for _, l := range fileLines(filepath.Join(dropins, n)) {
			for _, w := range sep.Split(strings.Split(l, "#")[0], -1) {
				add(w)
			}
		}
	}
	if cfg != nil {
		for _, u := range cfg.own {
			ids[u] = true
		}
	}
	if withProcs {
		proc := confOr(conf, "proc_dir", "/proc")
		ug := regexp.MustCompile(`^[UG]id:\s+(.*)$`)
		for _, pid := range listDir(proc) {
			if !digitsRe.MatchString(pid) {
				continue
			}
			for _, l := range fileLines(filepath.Join(proc, pid, "status")) {
				if m := ug.FindStringSubmatch(l); m != nil {
					for _, w := range strings.Fields(m[1]) {
						add(w)
					}
				}
			}
		}
	}
	return ids
}

func groupGid(conf map[string]string, name string) (int, bool) {
	for _, l := range fileLines(filepath.Join(confOr(conf, "etc_dir", "/etc"), "group")) {
		f := strings.Split(l, ":")
		if f[0] == name && len(f) > 2 {
			if n, err := strconv.Atoi(f[2]); err == nil && n > 0 {
				return n, true
			}
			return 0, false
		}
	}
	return 0, false
}

var legacyVersionRe = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)`)

func isLegacyVersion(version string) bool {
	m := legacyVersionRe.FindStringSubmatch(version)
	if m == nil {
		return false
	}
	since := []int{0, 4, 0}
	for i := 0; i < 3; i++ {
		n, _ := strconv.Atoi(m[i+1])
		if n != since[i] {
			return n < since[i]
		}
	}
	return false
}

// legacyUplink: the uplink in use reads no uids.d.
func legacyUplink(conf map[string]string) bool {
	dir := filepath.Join(confOr(conf, "tool_root", "/var/opt"), confOr(conf, "uplink_tool", "mgu-uplink"))
	installed := ""
	if c, err := readJSONObj(filepath.Join(dir, "current", "component.json")); err == nil {
		installed = str(c, "version")
	}
	if installed != "" && !isLegacyVersion(installed) && !exists(filepath.Join(dir, "pending-reboot")) {
		anyLegacy := false
		for _, v := range listDir(filepath.Join(dir, "versions")) {
			anyLegacy = anyLegacy || isLegacyVersion(v)
		}
		if !anyLegacy {
			return false
		}
	}
	proc := confOr(conf, "proc_dir", "/proc")
	version := ""
	prefix := dir + "/versions/"
	vre := regexp.MustCompile(`^([^/]+)/[^/]+$`)
	for _, n := range listDir(proc) {
		if !digitsRe.MatchString(n) {
			continue
		}
		exe, err := os.Readlink(filepath.Join(proc, n, "exe"))
		if err != nil || !strings.HasPrefix(exe, prefix) {
			continue
		}
		if m := vre.FindStringSubmatch(exe[len(prefix):]); m != nil {
			version = m[1]
			break
		}
	}
	if version == "" {
		version = installed
	}
	return isLegacyVersion(version)
}

func writeIfChanged(file, text string) error { return writeDurable(file, text) }

type serviceUids struct {
	conf      map[string]string
	log       func(string)
	overrides map[string]int
	said      map[string]bool
	started   bool
}

type uidChange struct {
	role string
	from int
}

func newServiceUids(conf map[string]string, log func(string)) *serviceUids {
	s := &serviceUids{conf: conf, log: log, overrides: map[string]int{}, said: map[string]bool{}}
	for _, r := range uidRoles {
		for _, k := range []string{"uid", "gid"} {
			if v, ok := conf[r+"_"+k]; ok && strings.TrimSpace(v) != "" {
				n, _ := strconv.Atoi(strings.TrimSpace(v))
				s.overrides[r+"_"+k] = n
			}
		}
	}
	return s
}

// ensure: keeps or picks a uid for every role; the roles whose uid differs from the one in use before.
// conf: a new map with the uids in it (one handed out is never changed).
func (s *serviceUids) ensure() []uidChange {
	conf := cloneConf(s.conf)
	file := filepath.Join(conf["state_dir"], "uids.json")
	kept, _ := readJSONObj(file)
	if kept == nil {
		kept = O{}
	}
	cfg := mainappConfig(conf)
	inRange := func(u int) bool {
		if cfg == nil {
			return false
		}
		for _, r := range cfg.ranges {
			if u >= r.min && u <= r.max {
				return true
			}
		}
		return false
	}
	now := takenIDs(conf, cfg, false)
	legacy := legacyUplink(conf)
	chosen := map[string]int{}
	var need []string
	for _, role := range uidRoles {
		own, hasOwn := s.overrides[role+"_uid"]
		kn := numOf(kept[role])
		k := int(kn)
		switch {
		case hasOwn:
			chosen[role] = own
		case role == "fetch" && legacy:
			chosen[role] = legacyFetch
		case isIDNum(kn) && !now[k] && !inRange(k) && !func() bool {
			for _, o := range uidRoles {
				if c, ok := chosen[o]; ok && c == k {
					return true
				}
			}
			return false
		}():
			chosen[role] = k
		default:
			need = append(need, role)
		}
	}
	if len(need) > 0 && cfg == nil {
		for _, role := range need {
			if !s.said[role] && (role == "build" || !contains(buildRoles, role)) {
				s.said[role] = true
				s.log(fmt.Sprintf("uids: no %s uid: MainApp's config/base.json (its app uid ranges) cannot be read, "+
					"so none is picked; set %s_uid in updater.local.conf to use one", role, role))
			}
		}
	} else if len(need) > 0 {
		all := takenIDs(conf, cfg, true)
		for _, c := range chosen {
			all[c] = true
		}
		u := 0
		for _, r := range cfg.ranges {
			if r.max > u {
				u = r.max
			}
		}
		u++
		for _, role := range need {
			for u <= maxUID && (all[u] || inRange(u)) {
				u++
			}
			if u > maxUID {
				s.log(fmt.Sprintf("uids: no free uid for %s below %d", role, maxUID))
				continue
			}
			chosen[role] = u
			all[u] = true
			s.said[role] = false
			was := ""
			if isIDNum(numOf(kept[role])) {
				was = fmt.Sprintf(" (%s is taken)", jsStr(kept[role]))
			}
			s.log(fmt.Sprintf("uids: %s is %d%s", role, u, was))
		}
	}
	var changed []uidChange
	for _, r := range uidRoles {
		var from float64
		if s.started {
			from = numOf(conf[r+"_uid"])
			if _, ok := conf[r+"_uid"]; !ok {
				from = 0
			}
		} else {
			from = numOf(kept[r])
		}
		c, ok := chosen[r]
		if isIDNum(from) && (!ok || int(from) != c) {
			changed = append(changed, uidChange{r, int(from)})
		}
	}
	save := O{}
	saveKeys := []string{}
	for _, r := range uidRoles {
		var v float64
		if _, own := s.overrides["fetch_uid"]; r == "fetch" && legacy && !own {
			v = numOf(kept["fetch"])
		} else if c, ok := chosen[r]; ok {
			v = float64(c)
		}
		if isIDNum(v) {
			save[r] = v
			saveKeys = append(saveKeys, r)
		}
	}
	// in the roles' order
	parts := make([]string, 0, len(saveKeys))
	for _, k := range saveKeys {
		parts = append(parts, fmt.Sprintf("%q:%d", k, int64(save[k].(float64))))
	}
	if !sameUids(save, kept) {
		err := mkdirp(conf["state_dir"], 0o755)
		if err == nil {
			err = writeIfChanged(file, "{"+strings.Join(parts, ",")+"}\n")
		}
		if err != nil {
			s.log("uids: not kept: " + err.Error())
		}
	}
	web, haveWeb := groupGid(conf, confOr(conf, "socket_group", "tm_oap_app"))
	gids := map[string]int{}
	for r, c := range chosen {
		gids[r] = c
	}
	if haveWeb {
		gids["web"] = web
	}
	for _, r := range uidRoles {
		if c, ok := chosen[r]; ok {
			conf[r+"_uid"] = strconv.Itoa(c)
		} else {
			delete(conf, r+"_uid")
		}
		if own, ok := s.overrides[r+"_gid"]; ok {
			conf[r+"_gid"] = strconv.Itoa(own)
		} else if g, ok := gids[r]; ok {
			conf[r+"_gid"] = strconv.Itoa(g)
		} else {
			delete(conf, r+"_gid")
		}
	}
	s.started = true
	s.conf = conf
	s.internet()
	return changed
}

func sameUids(a, b O) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if bv, ok := b[k].(float64); !ok || bv != v {
			return false
		}
	}
	return true
}

// settled: nothing else took a uid in use, so ensure() would keep them all.
func (s *serviceUids) settled() bool {
	cfg := mainappConfig(s.conf)
	now := takenIDs(s.conf, cfg, false)
	for _, r := range uidRoles {
		if _, own := s.overrides[r+"_uid"]; own {
			continue
		}
		uid, err := strconv.Atoi(s.conf[r+"_uid"])
		if err != nil {
			if cfg != nil {
				return false
			}
			continue
		}
		if r == "fetch" {
			if legacy := legacyUplink(s.conf); legacy || uid == legacyFetch {
				if legacy != (uid == legacyFetch) {
					return false
				}
				continue
			}
		}
		if now[uid] {
			return false
		}
		if cfg != nil {
			for _, g := range cfg.ranges {
				if uid >= g.min && uid <= g.max {
					return false
				}
			}
		}
	}
	return true
}

// free: nothing else on the unit holds uid.
func (s *serviceUids) free(uid int) bool {
	if takenIDs(s.conf, mainappConfig(s.conf), false)[uid] {
		return false
	}
	for _, r := range uidRoles {
		if n, err := strconv.Atoi(s.conf[r+"_uid"]); err == nil && n == uid {
			return false
		}
	}
	return true
}

// internet: the fetch uid for the uplink: <state_dir>/internet-uids, and its drop-in while the uplink is installed.
func (s *serviceUids) internet() {
	conf := s.conf
	fu, ok := conf["fetch_uid"]
	if !ok {
		return
	}
	text := fu + "\n"
	_ = mkdirp(conf["state_dir"], 0o755) // the write says why it fails
	if err := writeIfChanged(filepath.Join(conf["state_dir"], "internet-uids"), text); err != nil {
		s.log("uids: the uplink drop-in: " + err.Error())
		return
	}
	uplink := filepath.Join(confOr(conf, "tool_root", "/var/opt"), confOr(conf, "uplink_tool", "mgu-uplink"))
	if lexists(filepath.Join(uplink, "current")) {
		_ = mkdirp(filepath.Join(uplink, "uids.d"), 0o755) // the write says why it fails
		if err := writeIfChanged(filepath.Join(uplink, "uids.d", "mgu-updater"), text); err != nil {
			s.log("uids: the uplink drop-in: " + err.Error())
		}
	}
}

// runAs: a command as uid:uid, no other groups, no environment; returns when it ends.
func runAs(uid int, args ...string) {
	c := exec.Command(args[0], args[1:]...)
	c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(uid), Gid: uint32(uid), Groups: []uint32{}}}
	c.Env = []string{}
	c.Dir = "/"
	_ = c.Run() // what it ends is looked at again by the caller
}

// killAllAs: every process of uid killed, from a child running as uid.
func killAllAs(uid int) {
	self, err := selfBinary()
	if err != nil {
		return
	}
	runAs(uid, self, "kill-all")
}

// killAllMain: `mgu-updaterd kill-all`, run as the uid whose processes go:
// one of the updater's own (a build's, a download's), never root or a
// system account.
func killAllMain() int {
	if uid := os.Geteuid(); uid < 1000 {
		fmt.Fprintf(os.Stderr, "kill-all runs as a service uid of the updater, not uid %d\n", uid)
		return 2
	}
	syscall.Kill(-1, syscall.SIGKILL)
	return 0
}

// retireOld: what another uid of role left in state_dir (dl-* for fetch,
// build-* for build), removed as that uid; root follows no link. When
// free(uid) says nothing else holds it now, its processes are killed first.
func retireOld(conf map[string]string, role string, free func(int) bool) {
	prefix := map[string]string{"fetch": "dl-", "build": "build-"}[role]
	if prefix == "" || os.Getuid() != 0 {
		return
	}
	own := map[string]bool{"0": true, conf[role+"_uid"]: true}
	if role == "build" {
		for _, r := range buildRoles {
			own[conf[r+"_uid"]] = true
		}
	}
	byUID := map[int][]string{}
	var order []int
	note := func(p string) {
		st, err := os.Lstat(p)
		if err != nil || !st.IsDir() {
			return
		}
		uid := int(st.Sys().(*syscall.Stat_t).Uid)
		if !own[strconv.Itoa(uid)] {
			if _, ok := byUID[uid]; !ok {
				order = append(order, uid)
			}
			byUID[uid] = append(byUID[uid], p)
		}
	}
	for _, n := range listDir(conf["state_dir"]) {
		if !strings.HasPrefix(n, prefix) {
			continue
		}
		dir := filepath.Join(conf["state_dir"], n)
		st, err := os.Lstat(dir)
		if err == nil && st.IsDir() && st.Sys().(*syscall.Stat_t).Uid == 0 {
			for _, m := range listDir(dir) {
				note(filepath.Join(dir, m))
			}
		} else {
			note(dir)
		}
	}
	for _, uid := range order {
		dirs := byUID[uid]
		if free(uid) {
			killAllAs(uid)
		}
		runAs(uid, append([]string{"rm", "-rf"}, dirs...)...)
		for _, d := range dirs {
			for _, x := range []string{d, filepath.Dir(d)} {
				if x != conf["state_dir"] {
					syscall.Rmdir(x)
				}
			}
		}
	}
}
