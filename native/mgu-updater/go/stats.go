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
//	  ping named), events: { installed: [{ id, src }], failed: [{ id, code }] } }
//
// Off drops the events and known; nothing is sent while off.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	statsMaxEvents  = 50
	statsMaxApps    = 100
	statsMaxSources = 50
	statsMaxBytes   = 8192
)

var (
	statsIDRe      = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`)
	statsVersionRe = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$`)
	repoRe         = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$`)
	trainRe        = regexp.MustCompile(`^([A-Z][0-9]{2}[A-Z]?_)?[0-9]{2}w[0-9]{2}(\.[0-9]{1,2})?$`)
	variantRe      = regexp.MustCompile(`^mgu-[a-z0-9]{1,16}$`)
	trainTailRe    = regexp.MustCompile(`-[0-9]+-[0-9]+$`)
	failCodes      = []string{"requires", "checksum", "check", "refused", "deploy", "build", "download", "other"}
	failReq        = regexp.MustCompile(`^needs `)
	failSum        = regexp.MustCompile(`does not match the catalog`)
	failCheck      = regexp.MustCompile(` does not run| gives no internet`)
	failRefused    = regexp.MustCompile(`nothing changed$|already installed from`)
	failDeploy     = regexp.MustCompile(`^install failed|deploy tool missing`)
	failBuild      = regexp.MustCompile(`(?i)build|SDK donor`)
	failDownload   = regexp.MustCompile(`(?i)HTTP [0-9]{3}|download|connection|no data for|no internet|GitHub limit|proxy`)
)

// failCode: why an install failed, as a fixed code: never the message itself.
func failCode(m string) string {
	switch {
	case failReq.MatchString(m):
		return "requires"
	case failSum.MatchString(m):
		return "checksum"
	case failCheck.MatchString(m):
		return "check"
	case failRefused.MatchString(m):
		return "refused"
	case failDeploy.MatchString(m):
		return "deploy"
	case failBuild.MatchString(m):
		return "build"
	case failDownload.MatchString(m):
		return "download"
	}
	return "other"
}

func utcDay(now float64) string   { return time.UnixMilli(int64(now)).UTC().Format("2006-01-02") }
func utcMonth(now float64) string { return time.UnixMilli(int64(now)).UTC().Format("2006-01") }

// unitParts: the I-Step train and hardware variant of the firmware string.
func unitParts(firmware string) (istep, hw string) {
	for _, w := range strings.Fields(firmware) {
		t := trainTailRe.ReplaceAllString(w, "")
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
	On     bool     `json:"on"`
	Day    any      `json:"day"`
	Month  any      `json:"month"`
	Known  []string `json:"known"`
	Events struct {
		Installed []O `json:"installed"`
		Failed    []O `json:"failed"`
	} `json:"events"`
}

type stats struct {
	file    string
	write   func(file, text string) error
	d       statsData
	written string
	log     func(string)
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
	if k, ok := r["known"].([]any); ok {
		s.d.Known = []string{}
		for _, x := range k {
			if t, ok := x.(string); ok && repoRe.MatchString(t) {
				s.d.Known = append(s.d.Known, t)
			}
		}
	}
	ev := obj(r["events"])
	list := func(a any, ok func(O) bool) []O {
		out := []O{}
		for _, x := range arr(a) {
			if e := obj(x); e != nil && ok(e) {
				out = append(out, e)
			}
		}
		if len(out) > statsMaxEvents {
			out = out[len(out)-statsMaxEvents:]
		}
		return out
	}
	s.d.Events.Installed = list(ev["installed"], func(e O) bool { return statsIDRe.MatchString(str(e, "id")) && repoRe.MatchString(str(e, "src")) })
	s.d.Events.Failed = list(ev["failed"], func(e O) bool { return statsIDRe.MatchString(str(e, "id")) && contains(failCodes, str(e, "code")) })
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
	}
	if !s.save() {
		s.d = was
		return errString("the setting could not be saved")
	}
	return nil
}

type errString string

func (e errString) Error() string { return string(e) }

func (s *stats) add(list *[]O, entry O, same func(O) bool) {
	if !s.d.On {
		return
	}
	for _, e := range *list {
		if same(e) {
			return
		}
	}
	*list = append(*list, entry)
	if len(*list) > statsMaxEvents {
		*list = (*list)[1:]
	}
	s.save()
}

func (s *stats) installed(id, src string) {
	if statsIDRe.MatchString(id) && repoRe.MatchString(src) {
		s.add(&s.d.Events.Installed, O{"id": id, "src": src}, func(e O) bool { return e["id"] == id && e["src"] == src })
	}
}

func (s *stats) failed(id, src, message string) {
	if statsIDRe.MatchString(id) && repoRe.MatchString(src) {
		code := failCode(message)
		s.add(&s.d.Events.Failed, O{"id": id, "code": code}, func(e O) bool { return e["id"] == id && e["code"] == code })
	}
}

func (s *stats) due(now float64) bool { return s.d.On && s.d.Day != utcDay(now) }

// body: the ping. info's versions, apps and sources: public ones only.
func (s *stats) body(info O, now float64) O {
	var sources []any
	var have []string
	for _, x := range strList(info["sources"]) {
		if repoRe.MatchString(x) && len(sources) < statsMaxSources {
			sources = append(sources, x)
			have = append(have, strings.ToLower(x))
		}
	}
	if sources == nil {
		sources = []any{}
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
	return out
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
	s.d.Events.Failed = gone(s.d.Events.Failed, ev["failed"], "code")
	s.d.Day = utcDay(now)
	s.d.Month = utcMonth(now)
	s.d.Known = strList(body["sources"])
	if s.d.Known == nil {
		s.d.Known = []string{}
	}
	s.save()
}
