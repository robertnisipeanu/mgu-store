package main

// Repo trees: mgu-repo.json's components, what each is made of at a commit
// (its content), and a component packed from its files.

import (
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
)

const (
	pythonTool        = "mgu-python"
	pythonMin         = "1.0.2"
	deploySdkMin      = "0.3.2"
	deployProvidesMin = "0.4.0"
	appGid            = 12202
)

var (
	fileNameRe   = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$`)
	wordRe       = regexp.MustCompile(`^[A-Za-z0-9_.@:/=,+%-]{1,200}$`)
	unitRe       = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,100}\.(service|target|socket|mount|path)$`)
	dropinUnitRe = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,100}\.(service|socket|target|mount|path|timer)$`)
	dropinNameRe = regexp.MustCompile(`^[A-Za-z0-9_.@-]{1,100}\.conf$`)
	fillRe       = regexp.MustCompile(`\{(id|version|dir)\}`)
	groupNameRe  = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)
	envKeyRe     = regexp.MustCompile(`^[A-Z_][A-Z0-9_]{0,63}$`)
	runtimeDirRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,63}$`)
	processRe    = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,15}$`)
	manifestRe   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	patternRe    = regexp.MustCompile(`^((?:[^*{}]+/)?)\*$`)
	ctlRe        = regexp.MustCompile(`[\x00-\x1f\x7f%]`)
)

func parseJSONAs(b []byte, what string) (any, error) {
	v, err := parseJSON(b)
	if err != nil {
		return nil, fmt.Errorf("%s is not JSON", what)
	}
	return v, nil
}

// fill: {id}, {version} and {dir} in a build's strings; any other brace refused.
func fill(text string, vars map[string]string) (string, error) {
	out := fillRe.ReplaceAllStringFunc(text, func(m string) string { return vars[m[1:len(m)-1]] })
	if strings.ContainsAny(out, "{}") {
		return "", fmt.Errorf("%s: only {id}, {version} and {dir} can be filled in", text)
	}
	return out, nil
}

func isStrings(a any, max int) bool {
	if a == nil {
		return true
	}
	l, ok := a.([]any)
	if !ok || len(l) > max {
		return false
	}
	for _, x := range l {
		if !isStr(x) {
			return false
		}
	}
	return true
}

// checkScript: a build entry, its strings filled in for one app.
func checkScript(b any, vars map[string]string) (O, error) {
	bo := obj(b)
	bad := errors.New(`build must be {"node" or "python": "<script in the repo>", "args": [...], "output", "sdk", "network"}`)
	if bo == nil {
		return nil, bad
	}
	_, hasNode := bo["node"]
	_, hasPy := bo["python"]
	network := false
	switch n := bo["network"].(type) {
	case nil, bool:
		network = true
	case []any:
		network = true
		for _, x := range n {
			network = network && isStr(x)
		}
	}
	if _, has := bo["network"]; !has {
		network = true
	}
	script := bo["node"]
	if !hasNode {
		script = bo["python"]
	}
	if hasNode == hasPy || !safeRel(script) || !isStrings(bo["args"], 64) || !network ||
		(bo["output"] != nil && !isStr(bo["output"])) || (bo["sdk"] != nil && !safeRel(bo["sdk"])) {
		return nil, bad
	}
	if _, has := bo["output"]; has && bo["output"] == nil {
		return nil, bad
	}
	var output any
	if s, ok := bo["output"].(string); ok {
		f, err := fill(s, vars)
		if err != nil {
			return nil, err
		}
		if !safeRel(f) {
			return nil, fmt.Errorf("build output %s is not a path in the repo", f)
		}
		output = f
	}
	args := []any{}
	for _, a := range strList(bo["args"]) {
		f, err := fill(a, vars)
		if err != nil {
			return nil, err
		}
		args = append(args, f)
	}
	var net bool
	if l, ok := bo["network"].([]any); ok {
		for _, x := range l {
			if x == vars["id"] {
				net = true
			}
		}
	} else {
		net = truthy(bo["network"])
	}
	out := O{"args": args, "output": output, "sdk": orNull(bo["sdk"]), "network": net}
	if hasNode {
		out["node"] = bo["node"]
	} else {
		out["python"] = bo["python"]
	}
	return out, nil
}

func wordsOK(a any, re *regexp.Regexp) bool {
	if a == nil {
		return true
	}
	l, ok := a.([]any)
	if !ok || len(l) > 32 {
		return false
	}
	for _, x := range l {
		s, ok := x.(string)
		if !ok || !re.MatchString(s) {
			return false
		}
	}
	return true
}

// checkService: a service tool of mgu-repo.json.
func checkService(v any) (O, error) {
	sv := obj(v)
	bad := errors.New(`service must be {"exec": "<file in its path>", "args", "user": "root" or "dynamic", "groups", "environment", "runtimeDirectory", "after", "wantedBy"}, each value one plain word`)
	if sv == nil {
		return nil, bad
	}
	var args []any
	if a, ok := sv["args"]; ok && a != nil {
		l, isL := a.([]any)
		if !isL {
			return nil, bad
		}
		for _, x := range l {
			s, isS := x.(string)
			if !isS {
				return nil, bad
			}
			args = append(args, strings.ReplaceAll(s, "{app_gid}", fmt.Sprint(appGid)))
		}
	}
	env := sv["environment"]
	envOK := env == nil
	if e := obj(env); e != nil {
		envOK = true
		for k, x := range e {
			s, isS := x.(string)
			envOK = envOK && envKeyRe.MatchString(k) && isS && wordRe.MatchString(s)
		}
	}
	user := sv["user"]
	if !fileNameRe.MatchString(str(sv, "exec")) || !wordsOK(anyList(args, sv["args"] != nil), wordRe) ||
		!(user == nil || user == "root" || user == "dynamic") || !wordsOK(sv["groups"], groupNameRe) || !envOK ||
		(sv["runtimeDirectory"] != nil && !runtimeDirRe.MatchString(str(sv, "runtimeDirectory"))) ||
		!wordsOK(sv["after"], unitRe) || (sv["wantedBy"] != nil && !unitRe.MatchString(str(sv, "wantedBy"))) {
		return nil, bad
	}
	if user == nil {
		user = "root"
	}
	if args == nil {
		args = []any{}
	}
	groups := sv["groups"]
	if groups == nil {
		groups = []any{}
	}
	if env == nil {
		env = O{}
	}
	after := sv["after"]
	if after == nil {
		after = []any{}
	}
	wanted := sv["wantedBy"]
	if wanted == nil {
		wanted = "multi-user.target"
	}
	return O{"exec": sv["exec"], "args": args, "user": user, "groups": groups, "environment": env,
		"runtimeDirectory": orNull(sv["runtimeDirectory"]), "after": after, "wantedBy": wanted}, nil
}

func anyList(l []any, present bool) any {
	if !present {
		return nil
	}
	if l == nil {
		return []any{}
	}
	return l
}

// checkPreload: a preload tool of mgu-repo.json.
func checkPreload(v any) (O, error) {
	pl := obj(v)
	bad := errors.New(`preload must be {"library": "<file.so in its path>", "unit": "<unit>", "process": "<name>", "strikes", "checkAfterSeconds", "healthySeconds" (less than checkAfterSeconds)}`)
	if pl == nil {
		return nil, bad
	}
	numIn := func(k string, d, lo, hi float64) (float64, bool) {
		x, has := pl[k]
		if !has {
			return d, true
		}
		n, ok := x.(float64)
		if !ok || n != float64(int64(n)) || n < lo || n > hi {
			return 0, false
		}
		return n, true
	}
	strikes, ok1 := numIn("strikes", 2, 1, 10)
	after, ok2 := numIn("checkAfterSeconds", 120, 10, 3600)
	healthy, ok3 := numIn("healthySeconds", 60, 1, 3600)
	lib := str(pl, "library")
	if !fileNameRe.MatchString(lib) || !strings.HasSuffix(lib, ".so") || !dropinUnitRe.MatchString(str(pl, "unit")) ||
		!processRe.MatchString(str(pl, "process")) || !ok1 || !ok2 || !ok3 || healthy >= after {
		return nil, bad
	}
	return O{"library": pl["library"], "unit": pl["unit"], "process": pl["process"], "strikes": strikes,
		"checkAfterSeconds": after, "healthySeconds": healthy}, nil
}

type repoReadFile func(rel string) ([]byte, error)
type repoListDir func(rel string) ([]string, error)

func isMissing(err error) bool {
	var fe *fetchErr
	if errors.As(err, &fe) {
		return fe.missing || fe.status == 404
	}
	return isNotExist(err)
}

func isRateLimited(err error) bool {
	var fe *fetchErr
	return errors.As(err, &fe) && fe.rateLimited
}

// repoEntry: one component mgu-repo.json lists, also as JSON.stringify
// orders it (its listing's hash, contentSpec).
type repoEntry struct {
	rc  O
	ord ordObj
}

// repoEntries: the repo's components as mgu-repo.json lists them, its patterns expanded.
func repoEntries(doc ordObj, list repoListDir) ([]repoEntry, []string, error) {
	var entries []repoEntry
	field := func(k string) any { v, _ := doc.get(k); return v }
	for _, x := range arr(field("components")) {
		if o, ok := x.(ordObj); ok {
			entries = append(entries, repoEntry{rc: generic(o).(O), ord: o})
		} else {
			entries = append(entries, repoEntry{})
		}
	}
	var patterns []any
	if p, ok := doc.get("apps"); ok {
		if l, isL := p.([]any); isL {
			patterns = l
		} else {
			patterns = []any{p}
		}
	}
	for _, x := range arr(field("tools")) {
		o, _ := x.(ordObj)
		ord := o.copy().set("kind", "tool")
		entries = append(entries, repoEntry{rc: generic(ord).(O), ord: ord})
	}
	var skipped []string
	for _, x := range patterns {
		patOrd, _ := x.(ordObj)
		pat := obj(generic(x))
		var m []string
		if pat != nil {
			if p, ok := pat["path"].(string); ok {
				m = patternRe.FindStringSubmatch(p)
			}
		}
		if m == nil || (m[1] != "" && !safeRel(strings.TrimSuffix(m[1], "/"))) {
			p := "undefined"
			if pat != nil {
				p = jsStr(pat["path"])
			} else if x == nil {
				p = "null"
			}
			skipped = append(skipped, fmt.Sprintf(`apps %s: path must be "<folder>/*"`, p))
			continue
		}
		exclude := strList(pat["exclude"])
		names, err := list(strings.TrimSuffix(m[1], "/"))
		if err != nil {
			if isRateLimited(err) {
				return nil, nil, err
			}
			why := err.Error()
			if isMissing(err) {
				why = "no such folder"
			}
			skipped = append(skipped, fmt.Sprintf("apps %s: %s", str(pat, "path"), why))
			continue
		}
		sort.Strings(names)
		for _, name := range names {
			if !contains(exclude, name) && !contains(exclude, m[1]+name) {
				ord := patOrd.copy().set("id", name).set("kind", "app").set("path", m[1]+name).set("pattern", true)
				entries = append(entries, repoEntry{rc: generic(ord).(O), ord: ord})
			}
		}
	}
	return entries, skipped, nil
}

type listing struct {
	Mode        string   `json:"mode"`
	Channel     any      `json:"channel,omitempty"`
	Commit      any      `json:"commit"`
	Components  []O      `json:"components"`
	Offers      []O      `json:"offers"`
	Codes       O        `json:"codes,omitempty"`
	Skipped     []string `json:"skipped"`
	CopyOf      any      `json:"copyOf,omitempty"`
	Public      bool     `json:"public,omitempty"`
	MemoKey     string   `json:"memoKey,omitempty"`
	apiRequests int
	hasAPI      bool
}

func (l *listing) clone() *listing {
	c := *l
	c.Components = make([]O, len(l.Components))
	for i, x := range l.Components {
		c.Components[i] = cloneO(x)
	}
	c.Offers = make([]O, len(l.Offers))
	for i, x := range l.Offers {
		c.Offers[i] = cloneO(x)
	}
	c.Codes = cloneO(l.Codes)
	c.Skipped = append([]string(nil), l.Skipped...)
	return &c
}

type gitTree struct {
	sha     string
	entries []treeEntry
	once    sync.Once
	shaOf   map[string]string
	kids    map[string][]string
}

type treeEntry struct {
	path, sha, typ, mode string
	size                 float64
}

// repoCatalog: the components of a repo tree at commit ("" for a folder).
func repoCatalog(readFile repoReadFile, commit, revision string, list repoListDir, treeOf func() *gitTree) (*listing, error) {
	buf, err := readFile("mgu-repo.json")
	if err != nil {
		return nil, err
	}
	ov, err := parseOrdered(buf)
	if err != nil {
		return nil, errors.New("mgu-repo.json is not JSON")
	}
	docOrd, _ := ov.(ordObj)
	doc := obj(generic(ov))
	schema, _ := num(doc, "schema")
	_, compsArr := doc["components"].([]any)
	_, toolsArr := doc["tools"].([]any)
	_, hasApps := doc["apps"]
	if doc == nil || schema != 1 || !(compsArr || hasApps || toolsArr) {
		return nil, errors.New("mgu-repo.json: schema is not 1")
	}
	if list == nil {
		list = func(string) ([]string, error) { return nil, errors.New("cannot list folders here") }
	}
	entries, skipped, err := repoEntries(docOrd, list)
	if err != nil {
		return nil, err
	}
	type slot struct {
		rc   O
		ord  ordObj
		skip string
		comp O
	}
	seen := map[string]bool{}
	slots := make([]*slot, len(entries))
	var work []*slot
	for i, en := range entries {
		rc := en.rc
		if rc == nil || !isID(rc["id"]) || !contains([]string{"app", "tool"}, str(rc, "kind")) || !safeRel(rc["path"]) || seen[str(rc, "id")] {
			id := "undefined"
			if rc != nil {
				id = jsStr(rc["id"])
			} else {
				id = "null"
			}
			slots[i] = &slot{skip: fmt.Sprintf("%s: needs a unique id, kind app or tool and a path", id)}
			continue
		}
		seen[str(rc, "id")] = true
		slots[i] = &slot{rc: rc, ord: en.ord}
		work = append(work, slots[i])
	}
	var mu sync.Mutex
	// a rate limit fails the read; anything else leaves that component out
	err = mapLimit(len(work), manifestParallel, func(k int) error {
		s := work[k]
		rc := s.rc
		id, kind, rpath := str(rc, "id"), str(rc, "kind"), str(rc, "path")
		_, hasBuild := rc["build"]
		scripted := kind == "app" && hasBuild && rc["build"] != "unit"
		var names []string
		switch {
		case kind == "tool":
			names = []string{"component.json"}
		case isStr(rc["manifest"]) && manifestRe.MatchString(str(rc, "manifest")):
			names = []string{str(rc, "manifest")}
		case scripted:
			names = []string{"app.json", "package.json"}
		default:
			names = []string{"mgu-app.json"}
		}
		_, hasService := rc["service"]
		_, hasPreload := rc["preload"]
		service := kind == "tool" && (hasService || hasPreload)
		comp, err := func() (O, error) {
			if kind == "tool" && hasBuild {
				return nil, errors.New("a tool in a repo tree needs no build step")
			}
			if truthy(rc["pattern"]) && !scripted {
				return nil, errors.New("an apps pattern needs a build script")
			}
			var oname string
			var odata []byte
			if service {
				oname, odata = "mgu-repo.json", []byte(toJSON(rc))
			} else {
				var lastErr error = &fetchErr{msg: "none", missing: true}
				for _, n := range names {
					b, err := readFile(rpath + "/" + n)
					if err == nil {
						oname, odata, lastErr = rpath+"/"+n, b, nil
						break
					}
					if !isMissing(err) {
						return nil, err
					}
					lastErr = err
				}
				if lastErr != nil {
					return nil, lastErr
				}
			}
			cv, err := parseJSONAs(odata, oname)
			if err != nil {
				return nil, err
			}
			c := obj(cv)
			_, cHasID := c["id"]
			if c == nil || (cHasID && c["id"] != rc["id"]) || (!scripted && !service && c["id"] != rc["id"]) || !isSemver(c["version"]) {
				return nil, fmt.Errorf("%s needs id %s and an x.y.z version", oname, id)
			}
			if kind == "tool" && !service && (c["kind"] != "tool" || truthy(c["build"])) {
				return nil, errors.New(`a tool in a repo tree is kind "tool" and needs no build step`)
			}
			pick := func(k string) any {
				if v, ok := rc[k]; ok {
					return v
				}
				return c[k]
			}
			pickHas := func(k string) bool {
				_, a := rc[k]
				_, b := c[k]
				return a || b
			}
			var provides any
			if kind == "tool" {
				if truthy(pick("provides")) {
					provides = pick("provides")
				} else if truthy(pick("mguProvides")) {
					provides = pick("mguProvides")
				}
			}
			version := str(c, "version")
			var script O
			if scripted {
				script, err = checkScript(rc["build"], map[string]string{"id": id, "version": version, "dir": rpath})
				if err != nil {
					return nil, err
				}
			}
			needs := O{}
			if script != nil && truthy(script["python"]) {
				needs[pythonTool] = pythonMin
			}
			_, cDropins := c["dropins"]
			if provides != nil {
				needs["mgu-deploy"] = deployProvidesMin
			} else if script != nil && truthy(script["sdk"]) {
				needs["mgu-deploy"] = deploySdkMin
			} else if kind == "tool" && (hasPreload || (!service && cDropins)) {
				needs["mgu-deploy"] = deploySdkMin
			}
			if r := obj(pick("requires")); r != nil {
				for k, x := range r {
					needs[k] = x
				}
			} else if pick("requires") != nil && truthy(pick("requires")) {
				// checkExtras refuses it
				needs = nil
			}
			var rhmi string
			if !scripted && kind == "app" && safeRel(c["tree"]) {
				rhmi = rpath + "/" + str(c, "tree") + "/rhmiData/"
			}
			var iconRef any
			if kind == "app" {
				if scripted {
					ic := "icon.png"
					if safeRel(rc["icon"]) {
						ic = str(rc, "icon")
					}
					iconRef = rpath + "/" + ic
				} else if rhmi != "" {
					iconRef = rhmi + "application.json"
				}
			}
			e := O{"id": rc["id"], "kind": rc["kind"], "version": c["version"], "artifact": O{"name": fmt.Sprintf("%s@%s.tgz", id, version), "size": nil, "sha256": nil},
				"path": rc["path"], "script": nilO(script), "commit": orNull(commit), "revision": orNull(revision)}
			for _, k := range []string{"title", "description", "texts", "mguHmi"} {
				if pickHas(k) {
					e[k] = pick(k)
				}
			}
			if kind == "app" {
				e["build"] = "unit"
			} else {
				e["build"] = nil
			}
			if needs == nil {
				e["requires"] = pick("requires")
			} else if len(needs) > 0 {
				e["requires"] = needs
			}
			if pickHas("optional") {
				e["optional"] = pick("optional")
			} else if service {
				e["optional"] = true
			}
			if pickHas("uninstallable") {
				e["uninstallable"] = pick("uninstallable")
			} else if service {
				e["uninstallable"] = true
			}
			if provides != nil {
				e["mguProvides"] = provides
			}
			if kind == "tool" && hasService {
				d, err := checkService(rc["service"])
				if err != nil {
					return nil, err
				}
				e["daemon"] = d
			} else {
				e["daemon"] = nil
			}
			if script != nil {
				e["buildSpec"], e["manifest"] = rc["build"], oname
			} else {
				e["buildSpec"], e["manifest"] = nil, nil
			}
			if kind == "tool" && hasPreload {
				p, err := checkPreload(rc["preload"])
				if err != nil {
					return nil, err
				}
				e["preload"] = p
			} else {
				e["preload"] = nil
			}
			if pickHas("needs") {
				e["mguNeeds"] = pick("needs")
			} else if pickHas("mguNeeds") {
				e["mguNeeds"] = pick("mguNeeds")
			}
			if iconRef != nil {
				e["icon"] = iconRef
			}
			if revision != "" {
				e["contentSpec"] = contentSpec(rc, s.ord, script)
			} else {
				e["contentSpec"] = nil
			}
			e, err = checkExtras(e)
			if err != nil {
				return nil, err
			}
			if rhmi != "" {
				e["icon"] = O{"ref": iconRef, "sha256": nil, "entryPoint": true}
			}
			return e, nil
		}()
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if isRateLimited(err) {
				return err
			}
			if !(truthy(rc["pattern"]) && isMissing(err)) {
				why := err.Error()
				if isMissing(err) {
					var paths []string
					for _, n := range names {
						paths = append(paths, rpath+"/"+n)
					}
					why = strings.Join(paths, " or ") + " is missing"
				}
				s.skip = fmt.Sprintf("%s: %s", id, why)
			}
			return nil
		}
		s.comp = comp
		return nil
	})
	if err != nil {
		return nil, err
	}
	var components []O
	for _, s := range slots {
		if s.comp != nil {
			components = append(components, s.comp)
		} else if s.skip != "" {
			skipped = append(skipped, s.skip)
		}
	}
	// a folder leaves out what other components inside it are made of; a build script that names
	// no shared files reads the whole repo but the other apps' folders
	var specs []O
	for _, c := range components {
		if c["contentSpec"] != nil {
			specs = append(specs, c)
		}
	}
	for _, c := range specs {
		cs := obj(c["contentSpec"])
		own := strList(cs["paths"])[0]
		skip := []any{}
		for _, o := range specs {
			if o == nil || sameObj(o, c) {
				continue
			}
			op := strList(obj(o["contentSpec"])["paths"])[0]
			if own == "" {
				if o["kind"] == "app" {
					skip = append(skip, o["path"])
				}
			} else if strings.HasPrefix(op, own+"/") {
				skip = append(skip, op)
			}
		}
		cs["skip"] = skip
	}
	var tree *gitTree
	if treeOf != nil && revision != "" {
		tree = treeOf()
	}
	for _, c := range specs {
		cs := obj(c["contentSpec"])
		if tree != nil {
			c["content"] = orNullStr(contentOf(tree, cs))
			cs["repoId"] = orNullStr(repoIDOf(tree))
		} else {
			c["content"] = nil
			cs["repoId"] = nil
		}
	}
	if components == nil {
		components = []O{}
	}
	return &listing{Mode: "repo", Commit: orNullStr(commit), Components: components, Offers: []O{}, Skipped: orSkips(skipped)}, nil
}

func orSkips(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func orNullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nilO(o O) any {
	if o == nil {
		return nil
	}
	return o
}

func sameObj(a, b O) bool {
	return fmt.Sprintf("%p", a) == fmt.Sprintf("%p", b)
}

// mapLimit: fn(i) for i < n, at most limit at once; stops starting new ones after an error.
func mapLimit(n, limit int, fn func(i int) error) error {
	if n == 0 {
		return nil
	}
	if limit > n {
		limit = n
	}
	var mu sync.Mutex
	next := 0
	var first error
	var wg sync.WaitGroup
	for w := 0; w < limit; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if first != nil || next >= n {
					mu.Unlock()
					return
				}
				i := next
				next++
				mu.Unlock()
				if err := safeCall("parallel step", func() error { return fn(i) }); err != nil {
					mu.Lock()
					if first == nil {
						first = err
					}
					mu.Unlock()
					return
				}
			}
		}()
	}
	wg.Wait()
	return first
}

// contentSpec: where a repo-tree component's content is read from; its
// listing the hash of its mgu-repo.json entry as JSON.stringify writes it.
func contentSpec(rc O, ord ordObj, script O) O {
	text := "undefined"
	if ord != nil {
		text = jsStringify(ord)
	}
	sum := sha256.Sum256([]byte(text))
	listingHash := hex.EncodeToString(sum[:])
	var one string
	if rc["kind"] == "tool" {
		if s := obj(rc["service"]); s != nil && truthy(s["exec"]) {
			one = jsStr(s["exec"])
		} else if p := obj(rc["preload"]); p != nil && truthy(p["library"]) {
			one = jsStr(p["library"])
		}
	}
	rpath := str(rc, "path")
	if one != "" {
		return O{"paths": []any{rpath + "/" + one}, "skip": []any{}, "listing": listingHash}
	}
	if script == nil {
		return O{"paths": []any{rpath}, "skip": []any{}, "listing": listingHash}
	}
	b := obj(rc["build"])
	shared := arr(b["shared"])
	ok := len(shared) > 0
	for _, p := range shared {
		ok = ok && safeRel(p)
	}
	var run []any
	for _, p := range []any{b["python"], b["node"]} {
		if safeRel(p) {
			run = append(run, p)
		}
	}
	if ok {
		paths := append(append([]any{rpath}, shared...), run...)
		return O{"paths": paths, "skip": []any{}, "listing": listingHash}
	}
	return O{"paths": []any{""}, "skip": []any{}, "listing": listingHash}
}

func (t *gitTree) index() {
	t.once.Do(func() {
		t.shaOf = map[string]string{}
		t.kids = map[string][]string{}
		for _, e := range t.entries {
			parent := ""
			if i := strings.LastIndex(e.path, "/"); i >= 0 {
				parent = e.path[:i]
			}
			t.kids[parent] = append(t.kids[parent], e.path)
			t.shaOf[e.path] = e.sha
		}
	})
}

// contentOf: what a repo-tree component is made of at a commit; "" when its own path is not there.
func contentOf(t *gitTree, spec O) string {
	t.index()
	skip := strList(spec["skip"])
	paths := strList(spec["paths"])
	holds := func(p string) bool {
		for _, s := range skip {
			if p == "" || strings.HasPrefix(s, p+"/") {
				return true
			}
		}
		return false
	}
	var ids []string
	var walk func(p string)
	walk = func(p string) {
		if contains(skip, p) {
			return
		}
		if _, ok := t.shaOf[p]; p != "" && !ok {
			ids = append(ids, p+" -")
		} else if holds(p) {
			k := append([]string(nil), t.kids[p]...)
			sort.Strings(k)
			for _, c := range k {
				walk(c)
			}
		} else if p == "" {
			ids = append(ids, " "+t.sha)
		} else {
			ids = append(ids, p+" "+t.shaOf[p])
		}
	}
	if len(paths) == 0 {
		return ""
	}
	if _, ok := t.shaOf[paths[0]]; paths[0] != "" && !ok {
		return ""
	}
	for _, p := range paths {
		walk(p)
	}
	sum := sha256.Sum256([]byte(str(spec, "listing") + "\n" + strings.Join(ids, "\n")))
	return hex.EncodeToString(sum[:])
}

func repoIDOf(t *gitTree) string {
	for _, e := range t.entries {
		if e.path == "mgu-repo.json" {
			return e.sha
		}
	}
	return ""
}

// contentThen: a component's content at another commit's tree, or "-".
func contentThen(t *gitTree, spec O) string {
	if r := str(spec, "repoId"); r != "" && repoIDOf(t) == r {
		if c := contentOf(t, spec); c != "" {
			return c
		}
	}
	return "-"
}

func gitBlobID(data []byte) string {
	h := sha1.New()
	_, _ = fmt.Fprintf(h, "blob %d\x00", len(data)) // a hash takes every write
	h.Write(data)
	return hex.EncodeToString(h.Sum(nil))
}

func byName(files []tarFile) []tarFile {
	sort.SliceStable(files, func(i, j int) bool { return files[i].name < files[j].name })
	return files
}
