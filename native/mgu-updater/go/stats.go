package main

// Anonymous usage statistics (README.md, "Usage statistics"): at most one
// ping a UTC day to stats_url, after a check that read a network source.
// One HTTPS POST through the fetch uid, 10 s at most, never tried again;
// whatever happens to it changes nothing else.
//
// state/stats.json, written only when it changes:
//
//	{ on, day: "YYYY-MM-DD" | null (the last ping that got through),
//	  month: "YYYY-MM" | null, known: [repo, ...] | null (the sources that
//	  ping named), events: { installed: [{ id, src }], failed: [{ id, reason }] },
//	  storage (storage.go; left out until the first sample) }
//
// A failure is written only with what else changes the file, or at once
// for an updater version not kept (the version that runs reports it).
// Off drops the events, known and storage; nothing is sent or sampled while off.

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	statsMaxEvents  = 50
	statsMaxFailed  = 10
	statsMaxReason  = 400 // a failure's
	statsMaxWhy     = 160 // an edit's not applied
	statsMaxApps    = 100
	statsMaxSources = 50
	statsMaxBytes   = 8192
	statsMaxEdits   = 40
	statsMaxUIDs    = 100000
	statsMaxPatches = 8  // patch report targets a ping carries
	statsMaxTargets = 4  // targets of one tool's report
	statsMaxPatched = 16 // edits of one target
)

var (
	statsIDRe      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)
	statsVersionRe = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$`)
	repoRe         = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$`)
	trainRe        = regexp.MustCompile(`^([A-Z][0-9]{2}[A-Z]?_)?[0-9]{2}w[0-9]{2}(\.[0-9]{1,2})?$`)
	variantRe      = regexp.MustCompile(`^mgu-[a-z0-9]{1,16}$`)
	trainTrimRe    = regexp.MustCompile(`^[A-Z]_|-[0-9]+-[0-9]+$`) // D_19w31.3-1-3: 19w31.3
	// what a failure's reason leaves out (statsReason)
	reasonProxy = regexp.MustCompile(`proxy \S+:[0-9]+`)
	reasonEmail = regexp.MustCompile(`\S+@\S+`)
	reasonToken = regexp.MustCompile(`\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+`)
	reasonMAC   = regexp.MustCompile(`\b[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}\b`)
	reasonIP    = regexp.MustCompile(`\b[0-9]{1,3}(\.[0-9]{1,3}){3}(:[0-9]+)?\b`)
	reasonIP6   = regexp.MustCompile(`(^|[^0-9A-Za-z_:])\[?(([0-9A-Fa-f]{1,4}:){7}[0-9A-Fa-f]{1,4}|([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4})*)?::([0-9A-Fa-f]{1,4}(:[0-9A-Fa-f]{1,4})*)?)(%[0-9A-Za-z_.-]+)?\]?(:[0-9]+)?`)
	reasonSaved = regexp.MustCompile(`^[\x20-\x7e]{1,400}$`)
	whyRe       = regexp.MustCompile(`^[\x20-\x7e]{1,160}$`)
	reasonVIN   = regexp.MustCompile(`\b[A-HJ-NPR-Z0-9]{17}\b`)
	reasonStick = regexp.MustCompile(`(/media/|\busb:)[^/\s]+`)
	reasonQuery = regexp.MustCompile(`\?[^\s)"']*`)
	// a failure of the car's connection, the first to go from a full list (add)
	reasonNetwork = regexp.MustCompile(`(internet( to build)? \(the uplink is down\)|no (connection in|data for) [0-9]+ s|: E[A-Z_]+|GitHub limit reached\. Try later or sign in\.)( \([0-9]+ tries\))?$`)
)

// The ping's MainApp and app uid parts (mainappOf, uidsOf).
var (
	releaseRe     = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){1,3}$`)
	fingerprintRe = regexp.MustCompile(`^[0-9a-f]{16}$`)
	privacyVerRe  = regexp.MustCompile(`^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$`)
	editIDRe      = regexp.MustCompile(`^[a-z][a-z0-9-]{0,47}$`)
	privacyStates = []string{"patched", "unpatched", "mismatch"}
	// app-privacy's edit results as the ping's codes, the worst last
	editCodes = []string{"applied", "unapplied", "skipped", "other", "refused"}
	editCode  = map[string]string{"applied": "applied", "not-applied": "unapplied", "skipped-not-found": "skipped",
		"refused-not-found": "refused", "refused-ambiguous": "refused"}
)

// The ping's patch reports (patchesOf).
var (
	targetRe     = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	targetVerRe  = regexp.MustCompile(`^[0-9]{1,6}(\.[0-9]{1,6}){0,3}$`)
	patchResults = []string{"applied", "skipped", "refused", "other"}
)

// statsReason: a failure's message, or an edit's reason, for the ping, without the proxy's
// name, e-mail addresses and URL credentials, GitHub tokens, MAC and IP
// addresses, anything shaped like a VIN, a stick's name or a URL's query;
// printable ASCII, at most limit bytes.
func statsReason(m string, limit int) string {
	m = reasonProxy.ReplaceAllString(m, "proxy <proxy>")
	m = reasonEmail.ReplaceAllString(m, "<email>")
	m = reasonToken.ReplaceAllString(m, "<token>")
	m = reasonIP.ReplaceAllString(m, "<ip>")
	m = reasonIP6.ReplaceAllString(m, "${1}<ip>")
	m = reasonMAC.ReplaceAllString(m, "<mac>")
	m = reasonVIN.ReplaceAllString(m, "<vin>")
	m = reasonStick.ReplaceAllString(m, "${1}<stick>")
	m = reasonQuery.ReplaceAllString(m, "")
	b := []byte(strings.Join(strings.Fields(m), " "))
	for i, c := range b {
		if c < 0x20 || c > 0x7e {
			b[i] = '_'
		}
	}
	if len(b) > limit {
		b = b[:limit]
	}
	return strings.TrimSpace(string(b))
}

func utcDay(now float64) string   { return time.UnixMilli(int64(now)).UTC().Format("2006-01-02") }
func utcMonth(now float64) string { return time.UnixMilli(int64(now)).UTC().Format("2006-01") }

// unitParts: the I-Step train and hardware variant of the firmware string.
func unitParts(firmware string) (istep, hw string) {
	for _, w := range strings.Fields(firmware) {
		t := trainTrimRe.ReplaceAllString(w, "")
		if istep == "" && trainRe.MatchString(t) {
			istep = t
		}
		l := strings.ToLower(w)
		if hw == "" && variantRe.MatchString(l) {
			hw = l
		}
	}
	return
}

// setUpAt: when the updater was set up on this unit (ms): the oldest
// modification time among its state folder's entries; 0 when none.
func setUpAt(dir string) float64 {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	var oldest float64
	for _, e := range ents {
		if st, err := os.Lstat(filepath.Join(dir, e.Name())); err == nil {
			t := float64(fileMs(st.ModTime()))
			if oldest == 0 || t < oldest {
				oldest = t
			}
		}
	}
	return oldest
}

type statsData struct {
	On    bool     `json:"on"`
	Day   any      `json:"day"`
	Month any      `json:"month"`
	Known []string `json:"known"`
	// the times of the deploy tool's last apply and verify at the head
	// unit's start whose failures were taken (updater.reportStartFailures)
	ApplyAt  string `json:"apply_at,omitempty"`
	VerifyAt string `json:"verify_at,omitempty"`
	Events   struct {
		Installed []O `json:"installed"`
		Failed    []O `json:"failed"`
	} `json:"events"`
	Storage *statsStorage `json:"storage,omitempty"`
}

type stats struct {
	file    string
	write   func(file, text string) error
	d       statsData
	written string
	log     func(string)

	pids     map[int]wearProc   // the processes the last sample saw (storage.go)
	lastKind map[wearRef]string // the kind of disk each component last wrote to alone (storage.go)
	samples  int
	wearSent *statsStorage // the storage counters the ping in flight counted
}

func newStats(file string, write func(file, text string) error, log func(string)) *stats {
	s := &stats{file: file, write: write, log: log}
	s.d.On = true
	s.d.Events.Installed, s.d.Events.Failed = []O{}, []O{}
	b, err := os.ReadFile(file)
	if err != nil {
		return s
	}
	s.written = string(b)
	v, err := parseJSON(b)
	r := obj(v)
	if err != nil || r == nil {
		return s
	}
	s.d.On = r["on"] != false
	if d, ok := r["day"].(string); ok && regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`).MatchString(d) {
		s.d.Day = d
	}
	if m, ok := r["month"].(string); ok && regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`).MatchString(m) {
		s.d.Month = m
	}
	s.d.ApplyAt, s.d.VerifyAt = str(r, "apply_at"), str(r, "verify_at")
	if k, ok := r["known"].([]any); ok {
		s.d.Known = []string{}
		for _, x := range k {
			if t, ok := x.(string); ok && repoRe.MatchString(t) {
				s.d.Known = append(s.d.Known, t)
			}
		}
	}
	ev := obj(r["events"])
	list := func(a any, limit int, ok func(O) bool) []O {
		out := []O{}
		for _, x := range arr(a) {
			if e := obj(x); e != nil && ok(e) {
				out = append(out, e)
			}
		}
		if len(out) > limit {
			out = out[len(out)-limit:]
		}
		return out
	}
	s.d.Events.Installed = list(ev["installed"], statsMaxEvents, func(e O) bool { return statsIDRe.MatchString(str(e, "id")) && repoRe.MatchString(str(e, "src")) })
	s.d.Events.Failed = list(ev["failed"], statsMaxFailed, func(e O) bool {
		return statsIDRe.MatchString(str(e, "id")) && reasonSaved.MatchString(str(e, "reason"))
	})
	if s.d.On {
		s.d.Storage = readStorage(r["storage"])
	}
	return s
}

func (s *stats) state() O { return O{"on": s.d.On} }

func (s *stats) save() bool {
	text := toJSON(s.d)
	if text != s.written {
		if err := s.write(s.file, text); err != nil {
			s.log("stats: " + err.Error())
			return false
		}
		s.written = text
	}
	return true
}

// set: a setting that cannot be saved is not taken.
func (s *stats) set(on bool) error {
	was := s.d
	s.d.On = on
	if !on {
		s.d.Events.Installed, s.d.Events.Failed = []O{}, []O{}
		s.d.Known = nil
		s.d.Storage = nil
		s.d.ApplyAt, s.d.VerifyAt = "", ""
	}
	if !s.save() {
		s.d = was
		return errString("the setting could not be saved")
	}
	if !on {
		s.pids, s.wearSent, s.lastKind = nil, nil, nil
	}
	return nil
}

type errString string

func (e errString) Error() string { return string(e) }

// add: whether entry was taken (statistics on, no same entry there). Past
// limit the oldest network failure goes, or else the oldest entry.
func (s *stats) add(list *[]O, limit int, entry O, same func(O) bool) bool {
	if !s.d.On {
		return false
	}
	for _, e := range *list {
		if same(e) {
			return false
		}
	}
	*list = append(*list, entry)
	if len(*list) > limit {
		i := slices.IndexFunc(*list, func(e O) bool { return reasonNetwork.MatchString(str(e, "reason")) })
		*list = slices.Delete(*list, max(i, 0), max(i, 0)+1)
	}
	return true
}

func (s *stats) installed(id, src string) {
	if statsIDRe.MatchString(id) && repoRe.MatchString(src) &&
		s.add(&s.d.Events.Installed, statsMaxEvents, O{"id": id, "src": src}, func(e O) bool { return e["id"] == id && e["src"] == src }) {
		s.save()
	}
}

// failed: why an update or install of a public source's component failed;
// saved at once with save, else with the file's next write.
func (s *stats) failed(id, src, message string, save bool) {
	reason := statsReason(message, statsMaxReason)
	if statsIDRe.MatchString(id) && repoRe.MatchString(src) && reason != "" &&
		s.add(&s.d.Events.Failed, statsMaxFailed, O{"id": id, "reason": reason}, func(e O) bool { return e["id"] == id && e["reason"] == reason }) && save {
		s.save()
	}
}

func (s *stats) due(now float64) bool { return s.d.On && s.d.Day != utcDay(now) }

// body: the ping. info's versions, apps and sources: public ones only.
func (s *stats) body(info O, now float64) O {
	sources := []any{}
	var have []string
	for _, x := range strList(info["sources"]) {
		if repoRe.MatchString(x) && len(sources) < statsMaxSources {
			sources = append(sources, x)
			have = append(have, strings.ToLower(x))
		}
	}
	versions := O{}
	vs := obj(info["versions"])
	for _, k := range []string{"store", "updater", "deploy", "render", "uplink"} {
		e := obj(vs[k])
		if e != nil && statsVersionRe.MatchString(str(e, "v")) && (e["src"] == "installer" || repoRe.MatchString(str(e, "src"))) {
			versions[k] = O{"v": e["v"], "src": e["src"]}
		}
	}
	out := O{"v": 1}
	if h := str(info, "hmi"); h == "ID7" || h == "ID8" {
		out["hmi"] = h
	}
	istep, hw := unitParts(str(info, "firmware"))
	if hw != "" {
		out["hw"] = hw
	}
	if istep != "" {
		out["istep"] = istep
	}
	apps := []any{}
	for _, x := range arr(info["apps"]) {
		a := obj(x)
		if a != nil && statsIDRe.MatchString(str(a, "id")) && statsVersionRe.MatchString(str(a, "v")) && repoRe.MatchString(str(a, "src")) && len(apps) < statsMaxApps {
			apps = append(apps, O{"id": a["id"], "v": a["v"], "src": a["src"]})
		}
	}
	added, removed := []any{}, []any{}
	if s.d.Known != nil {
		known := map[string]bool{}
		for _, k := range s.d.Known {
			known[strings.ToLower(k)] = true
		}
		for i, x := range sources {
			if !known[have[i]] {
				added = append(added, x)
			}
		}
		for _, k := range s.d.Known {
			if !contains(have, strings.ToLower(k)) {
				removed = append(removed, k)
			}
		}
	}
	setUp := 0.0
	if s.d.Day == nil {
		setUp = setUpAt(filepath.Dir(s.file))
	}
	inst := append([]O{}, s.d.Events.Installed...)
	fail := append([]O{}, s.d.Events.Failed...)
	assign(out, O{"versions": versions, "apps": apps, "sources": sources,
		"events":           O{"installed": inst, "failed": fail, "sources_added": added, "sources_removed": removed},
		"first_this_month": s.d.Month != utcMonth(now), "first_ever": s.d.Day == nil,
		"new_install": s.d.Day == nil && setUp != 0 && now-setUp < 86400000})
	if m := mainappOf(obj(info["mainapp"])); m != nil {
		out["mainapp"] = m
	}
	if u := uidsOf(info["uids"]); u != nil {
		out["uids"] = u
	}
	if p := patchesOf(info["patches"]); len(p) > 0 {
		out["patches"] = p
	}
	if st := s.storageBody(obj(info["emmc"]), arr(info["named"])); st != nil {
		out["storage"] = st
	}
	fit(out)
	return out
}

// mainappOf: app-privacy's check of MainApp (its release, stock
// fingerprint, own version, state, and a fixed code per edit id); nil
// without a valid state. Each other part is left out when missing.
func mainappOf(c O) O {
	if c == nil || !contains(privacyStates, str(c, "state")) {
		return nil
	}
	out := O{"state": c["state"]}
	if r, ok := c["mainapp"]; ok && r == nil || releaseRe.MatchString(str(c, "mainapp")) {
		out["release"] = r
	}
	if fingerprintRe.MatchString(str(c, "fingerprint")) {
		out["fingerprint"] = c["fingerprint"]
	}
	if privacyVerRe.MatchString(str(c, "version")) {
		out["app_privacy"] = c["version"]
	}
	if list, ok := c["edits"].([]any); ok {
		edits := O{}
		rank := func(code any) int {
			for i, x := range editCodes {
				if x == code {
					return i
				}
			}
			return -1
		}
		for _, x := range list {
			e := obj(x)
			id := str(e, "id")
			if e == nil || !editIDRe.MatchString(id) {
				continue
			}
			code, known := editCode[str(e, "result")]
			if !known {
				code = "other"
			}
			if _, seen := edits[id]; !seen && len(edits) >= statsMaxEdits {
				continue
			}
			if rank(code) > rank(edits[id]) {
				edits[id] = code
			}
		}
		if len(edits) > 0 {
			out["edits"] = edits
		}
	}
	return out
}

// patchesOf: each target of the tools' patch reports, as {tool, v, src,
// target, target_v, build, patchable, edits, reasons}, at most
// statsMaxPatches. A report is taken only for the tool's installed version
// (v) from a public source (src); a target only when each of its fields
// is valid and every edit not applied has a reason, which statsReason
// cleans; whatever else either holds is left out.
func patchesOf(v any) []any {
	out := []any{}
	for _, x := range arr(v) {
		p := obj(x)
		rep := obj(p["report"])
		tool, ver := str(p, "tool"), str(p, "v")
		if rep == nil || !statsIDRe.MatchString(tool) || !statsVersionRe.MatchString(ver) || !repoRe.MatchString(str(p, "src")) ||
			rep["tool"] != tool || rep["v"] != ver {
			continue
		}
		targets, ok := rep["targets"].([]any)
		if !ok || len(targets) > statsMaxTargets {
			continue
		}
		for _, t := range targets {
			if e := patchTarget(obj(t)); e != nil && len(out) < statsMaxPatches {
				out = append(out, assign(O{"tool": tool, "v": ver, "src": p["src"]}, e))
			}
		}
	}
	return out
}

// patchTarget: one target of a patch report, nil when any part is off its
// schema.
func patchTarget(t O) O {
	target, build := str(t, "target"), str(t, "build")
	tv, tvOK := t["target_v"]
	patchable, pOK := t["patchable"].(bool)
	edits, reasons := obj(t["edits"]), obj(t["reasons"])
	if t == nil || !targetRe.MatchString(target) || !fingerprintRe.MatchString(build) || !pOK || edits == nil || reasons == nil ||
		len(edits) == 0 || len(edits) > statsMaxPatched || (tvOK && tv != nil && !targetVerRe.MatchString(str(t, "target_v"))) {
		return nil
	}
	outEdits, outReasons := O{}, O{}
	for id, r := range edits {
		code, _ := r.(string)
		if !editIDRe.MatchString(id) || !contains(patchResults, code) {
			return nil
		}
		outEdits[id] = code
		if code == "applied" {
			continue
		}
		why, _ := reasons[id].(string)
		if !whyRe.MatchString(why) {
			return nil
		}
		if outReasons[id] = statsReason(why, statsMaxWhy); outReasons[id] == "" {
			return nil
		}
	}
	if len(reasons) != len(outReasons) {
		return nil
	}
	out := O{"target": target, "build": build, "patchable": patchable, "edits": outEdits, "reasons": outReasons}
	if tv != nil && tvOK {
		out["target_v"] = tv
	}
	return out
}

// uidsOf: the app uid pool of the deploy tool's app_uids: its size, the
// free uids, those held by no app and of those the homes of ours; nil
// without a valid range and free count.
func uidsOf(v any) O {
	u := obj(v)
	lo, ok1 := num(u, "min")
	hi, ok2 := num(u, "max")
	free, ok3 := num(u, "free")
	if !ok1 || !ok2 || !ok3 || !isIDNum(lo) || !isIDNum(hi) || hi < lo || hi-lo >= statsMaxUIDs {
		return nil
	}
	size := hi - lo + 1
	if free != float64(int64(free)) || free < 0 || free > size {
		return nil
	}
	out := O{"size": size, "free": free}
	if held, ok := u["held"].([]any); ok && float64(len(held)) <= size-free {
		ours := 0
		for _, h := range held {
			if obj(h)["ours"] == true {
				ours++
			}
		}
		out["held"], out["held_ours"] = len(held), ours
	}
	return out
}

// fit: the body within statsMaxBytes, counting the smallest writes as
// other, then leaving out the patch reports' targets (the last first),
// the edits, MainApp, then the uid pool while it is over.
func fit(out O) {
	st := obj(out["storage"])
	for w := arr(st["writes"]); len(w) > 0 && len(toJSON(out)) > statsMaxBytes; w = arr(st["writes"]) {
		st["writes"] = w[:len(w)-1]
		st["other_mb"] = numOf(st["other_mb"]) + numOf(obj(w[len(w)-1])["mb"])
	}
	for p := arr(out["patches"]); len(p) > 0 && len(toJSON(out)) > statsMaxBytes; p = arr(out["patches"]) {
		if len(p) == 1 {
			delete(out, "patches")
		} else {
			out["patches"] = p[:len(p)-1]
		}
	}
	if len(toJSON(out)) <= statsMaxBytes {
		return
	}
	if m := obj(out["mainapp"]); m != nil {
		delete(m, "edits")
		if len(toJSON(out)) <= statsMaxBytes {
			return
		}
	}
	delete(out, "mainapp")
	if len(toJSON(out)) <= statsMaxBytes {
		return
	}
	delete(out, "uids")
	// the newest failures last: the oldest go first, the rest wait for the next ping
	ev := obj(out["events"])
	for f := arr(ev["failed"]); len(f) > 0 && len(toJSON(out)) > statsMaxBytes; f = arr(ev["failed"]) {
		ev["failed"] = f[1:]
	}
}

func (s *stats) sent(body O, now float64) {
	ev := obj(body["events"])
	gone := func(list []O, sent any, key string) []O {
		out := []O{}
		for _, e := range list {
			drop := false
			for _, g := range arr(sent) {
				if go_ := obj(g); go_ != nil && go_["id"] == e["id"] && go_[key] == e[key] {
					drop = true
				}
			}
			if !drop {
				out = append(out, e)
			}
		}
		return out
	}
	s.d.Events.Installed = gone(s.d.Events.Installed, ev["installed"], "src")
	s.d.Events.Failed = gone(s.d.Events.Failed, ev["failed"], "reason")
	s.d.Day = utcDay(now)
	s.d.Month = utcMonth(now)
	s.d.Known = strList(body["sources"])
	if s.d.Known == nil {
		s.d.Known = []string{}
	}
	s.wearSentOff()
	s.save()
}
