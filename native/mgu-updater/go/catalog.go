package main

// Catalogs (release/README.md) and what they mean for this head unit:
// parse and check a catalog (schema 1, or 2 with build / requires /
// optional / uninstallable / mguHmi / mguProvides / author / icon /
// highest / withdrawn, and the offers and codes of docs/PUBLISHING.md), and
// compare the components every
// source lists with what is installed. A `signature` is ignored: trust is
// HTTPS (and a token that reaches it) to the source the owner added, and
// every download is checked against the size and sha256 it lists.

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

var (
	catalogKinds = []string{"app", "tool"}
	hmis         = []string{"ID7", "ID8"}
	providesRe   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	codeRe       = regexp.MustCompile(`^[A-Za-z0-9-]{4,64}$`)
	textCodeRe   = regexp.MustCompile(`^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$`)
	buyURLRe     = regexp.MustCompile(`^https://[^/\s]+\S*$`)
	spacesRe     = regexp.MustCompile(`\s+`)
)

const offersMax = 200

// hmiList: the head units a component is for, sorted; nil when it does not say.
func hmiList(v any) ([]string, error) {
	if v == nil {
		return nil, nil
	}
	a, ok := v.([]any)
	bad := errors.New(`mguHmi must list "ID7" and/or "ID8"`)
	if !ok || len(a) == 0 {
		return nil, bad
	}
	var out []string
	for _, h := range a {
		s, ok := h.(string)
		if !ok || !contains(hmis, s) || contains(out, s) {
			return nil, bad
		}
		out = append(out, s)
	}
	sort.Strings(out)
	return out, nil
}

func hmiAny(l []string) any {
	if l == nil {
		return nil
	}
	a := make([]any, len(l))
	for i, s := range l {
		a[i] = s
	}
	return a
}

// compat: whether a component is for the unit: yes, no or unknown.
func compat(h any, unitHmi string) string {
	l := strList(h)
	if h == nil || unitHmi == "" {
		return "unknown"
	}
	if contains(l, unitHmi) {
		return "yes"
	}
	return "no"
}

func oneLineText(v string, max int) string {
	return jsSlice(strings.TrimSpace(spacesRe.ReplaceAllString(v, " ")), max)
}

// textsOf: a component's title and description in other languages; an
// offer's also its status. nil when nothing is left.
func textsOf(t any, withStatus bool) any {
	o := obj(t)
	if o == nil {
		return nil
	}
	out := O{}
	keys := jsKeys(o)
	if len(keys) > 64 {
		keys = keys[:64]
	}
	for _, code := range keys {
		v := obj(o[code])
		if !textCodeRe.MatchString(code) || v == nil {
			continue
		}
		e := O{}
		if s, ok := v["title"].(string); ok && strings.TrimSpace(s) != "" {
			e["title"] = oneLineText(s, 80)
		}
		if s, ok := v["description"].(string); ok && strings.TrimSpace(s) != "" {
			e["description"] = jsSlice(s, 1000)
		}
		if withStatus {
			if s, ok := v["status"].(string); ok && strings.TrimSpace(s) != "" {
				e["status"] = oneLineText(s, 120)
			}
		}
		if len(e) > 0 {
			out[code] = e
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// jsKeys: an object's keys in the order JavaScript lists them as far as
// it matters here (integer-like first, then the rest sorted; JSON objects
// read in Go have no order of their own).
func jsKeys(o O) []string { return sortedKeys(o) }

// checkExtras: an entry's schema-2 fields checked and given their defaults.
func checkExtras(c O) (O, error) {
	where := fmt.Sprintf("catalog entry %v", jsStr(c["id"]))
	if b := c["build"]; b != nil && !(b == "unit" && c["kind"] == "app") {
		return nil, fmt.Errorf(`%s: build must be "unit", for an app`, where)
	}
	req := O{}
	if r := c["requires"]; r != nil {
		ro := obj(r)
		if ro == nil {
			return nil, fmt.Errorf("%s: requires must map other component ids to x.y.z versions", where)
		}
		for k, v := range ro {
			if !idRe.MatchString(k) || k == c["id"] || !isSemver(v) {
				return nil, fmt.Errorf("%s: requires must map other component ids to x.y.z versions", where)
			}
		}
		req = ro
	}
	for _, k := range []string{"optional", "uninstallable"} {
		if v, ok := c[k]; ok {
			if _, b := v.(bool); !b {
				return nil, fmt.Errorf("%s: %s must be true or false", where, k)
			}
		}
	}
	hmi, err := hmiList(c["mguHmi"])
	if err != nil {
		return nil, fmt.Errorf("%s: %s", where, err.Error())
	}
	if n := c["mguNeeds"]; n != nil {
		l := arr(n)
		ok := len(l) > 0
		for _, x := range l {
			s, isS := x.(string)
			ok = ok && isS && providesRe.MatchString(s)
		}
		if !ok {
			return nil, fmt.Errorf("%s: mguNeeds lists capabilities (lower-case names)", where)
		}
	}
	if p := c["mguProvides"]; p != nil {
		s, ok := p.(string)
		if !(c["kind"] == "tool" && ok && providesRe.MatchString(s)) {
			return nil, fmt.Errorf("%s: mguProvides is one lower-case name, for a tool", where)
		}
	}
	ref, _ := c["icon"].(string)
	isha := c["iconSha256"]
	delete(c, "iconSha256")
	var icon any
	if ref != "" && len(ref) <= 500 {
		if isha == nil {
			icon = O{"ref": ref, "sha256": nil}
		} else if s, ok := isha.(string); ok && sha256Re.MatchString(s) {
			icon = O{"ref": ref, "sha256": s}
		}
	}
	author := ""
	if s, ok := c["author"].(string); ok {
		author = jsSlice(s, 80)
	}
	title := c["id"]
	if s, ok := c["title"].(string); ok && s != "" {
		title = s
	}
	desc := ""
	if s, ok := c["description"].(string); ok {
		desc = s
	}
	orNil := func(v any) any {
		if truthy(v) {
			return v
		}
		return nil
	}
	c["icon"] = icon
	c["author"] = author
	c["mguHmi"] = hmiAny(hmi)
	c["mguProvides"] = orNil(c["mguProvides"])
	c["mguNeeds"] = orNil(c["mguNeeds"])
	c["service"] = orNil(c["service"])
	c["build"] = orNil(c["build"])
	c["requires"] = req
	c["optional"] = truthy(c["optional"])
	c["uninstallable"] = truthy(c["uninstallable"])
	c["title"] = title
	c["description"] = desc
	c["texts"] = textsOf(c["texts"], false)
	if !isSemver(c["highest"]) || compareVersions(str(c, "highest"), str(c, "version")) < 0 {
		delete(c, "highest")
	}
	var withdrawn []any
	for _, v := range strList(c["withdrawn"]) {
		if isSemver(v) && v != str(c, "version") {
			withdrawn = append(withdrawn, v)
		}
	}
	if withdrawn != nil {
		c["withdrawn"] = withdrawn
	} else {
		delete(c, "withdrawn")
	}
	return c, nil
}

// leftBehind: whether installed, a version above entry's, is one entry's
// source wants replaced by its listing: one it lists as withdrawn, or one
// above the highest it ever published (`highest`) that the updater did not
// install from it (rec, the installed component's origin record; origin,
// the source's). A source that lists no `highest` keeps every version above
// its listing.
func leftBehind(entry O, installed string, rec O, origin string) bool {
	if contains(strList(entry["withdrawn"]), installed) {
		return true
	}
	h := str(entry, "highest")
	if h == "" || compareVersions(installed, h) <= 0 {
		return false
	}
	return !(rec != nil && rec["source"] == origin && rec["version"] == installed)
}

// jsStr: a value as JavaScript's template string shows it.
func jsStr(v any) string {
	switch x := v.(type) {
	case nil:
		return "undefined"
	case string:
		return x
	case float64:
		return jsNumberText(x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	default:
		return toJSON(x)
	}
}

// offerOf: one offer, or why it is unusable.
func offerOf(v any) (O, error) {
	o := obj(v)
	if o == nil || !isID(o["id"]) || !contains(catalogKinds, str(o, "kind")) || strings.TrimSpace(str(o, "title")) == "" {
		return nil, errors.New("needs an id, a kind app or tool and a title")
	}
	hmi, err := hmiList(o["mguHmi"])
	if err != nil {
		return nil, err
	}
	if b := o["buyUrl"]; b != nil {
		s, ok := b.(string)
		if !(ok && buyURLRe.MatchString(s) && len(s) <= 500) {
			return nil, errors.New("buyUrl must be an https URL")
		}
	}
	var icon any
	if ref, ok := o["icon"].(string); ok && ref != "" && len(ref) <= 500 {
		switch isha := o["iconSha256"].(type) {
		case nil:
			icon = O{"ref": ref, "sha256": nil}
		case string:
			if sha256Re.MatchString(isha) {
				icon = O{"ref": ref, "sha256": isha}
			}
		}
	}
	desc := ""
	if s, ok := o["description"].(string); ok {
		desc = jsSlice(s, 1000)
	}
	author := ""
	if s, ok := o["author"].(string); ok {
		author = jsSlice(s, 80)
	}
	var status any
	if s, ok := o["status"].(string); ok && strings.TrimSpace(s) != "" {
		status = oneLineText(s, 120)
	}
	var buy any
	if truthy(o["buyUrl"]) {
		buy = o["buyUrl"]
	}
	return O{"id": o["id"], "kind": o["kind"], "title": oneLineText(str(o, "title"), 80), "description": desc,
		"texts": textsOf(o["texts"], true), "author": author, "icon": icon, "mguHmi": hmiAny(hmi), "buyUrl": buy,
		"status": status, "version": ""}, nil
}

// codesOf: a source's answer to the codes it was sent, by the code in
// lower case; nil when it sent none (it takes every code).
func codesOf(v any) O {
	list, ok := v.([]any)
	if !ok {
		return nil
	}
	out := O{}
	if len(list) > 64 {
		list = list[:64]
	}
	for _, x := range list {
		a := obj(x)
		if a == nil {
			continue
		}
		code, _ := a["code"].(string)
		okv, isB := a["ok"].(bool)
		if !codeRe.MatchString(code) || !isB {
			continue
		}
		key := strings.ToLower(code)
		if _, have := out[key]; have {
			continue
		}
		var status any
		if s, ok := a["status"].(string); ok && strings.TrimSpace(s) != "" {
			status = oneLineText(s, 120)
		}
		out[key] = O{"ok": okv, "status": status}
	}
	return out
}

// codeAnswer: the source's answer for code.
func codeAnswer(codes O, code string) O {
	if codes == nil {
		return O{"ok": true, "status": nil}
	}
	if a := obj(codes[strings.ToLower(code)]); a != nil {
		return a
	}
	return O{"ok": false, "status": nil}
}

type parsedCatalog struct {
	commit     any
	components []O
	offers     []O
	codes      O
	skipped    []string
}

// parseCatalog: catalog text, or why it is unusable.
func parseCatalog(text []byte) (*parsedCatalog, error) {
	v, err := parseJSON(text)
	if err != nil {
		return nil, errors.New("catalog is not JSON")
	}
	cat := obj(v)
	schema, _ := num(cat, "schema")
	comps, isArr := cat["components"].([]any)
	if cat == nil || (schema != 1 && schema != 2) || !isArr {
		return nil, errors.New("catalog schema is not 1 or 2")
	}
	seen := map[string]bool{}
	var out []O
	for _, x := range comps {
		c := obj(x)
		var a O
		if c != nil {
			a = obj(c["artifact"])
		}
		size, _ := num(a, "size")
		_, urlOK := a["url"].(string)
		if c == nil || !isID(c["id"]) || !contains(catalogKinds, str(c, "kind")) || !isSemver(c["version"]) ||
			a == nil || !isStr(a["name"]) || str(a, "name") != fmt.Sprintf("%s@%s.tgz", str(c, "id"), str(c, "version")) ||
			!sha256Re.MatchString(str(a, "sha256")) || !(size > 0) || (a["url"] != nil && !urlOK) {
			id := "undefined"
			if c != nil {
				id = jsStr(c["id"])
			} else if x == nil {
				id = "null"
			}
			return nil, fmt.Errorf("catalog entry %s is malformed", id)
		}
		id := str(c, "id")
		if seen[id] {
			return nil, fmt.Errorf("catalog lists %s twice", id)
		}
		seen[id] = true
		if _, err := checkExtras(c); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	var skipped []string
	var offers []O
	ol := arr(cat["offers"])
	if len(ol) > offersMax {
		ol = ol[:offersMax]
	}
	for _, x := range ol {
		offer, err := offerOf(x)
		if err != nil {
			id := "?"
			if o := obj(x); o != nil && truthy(o["id"]) {
				id = jsStr(o["id"])
			}
			skipped = append(skipped, fmt.Sprintf("offer %s: %s", jsSlice(id, 64), err.Error()))
			continue
		}
		if !seen[str(offer, "id")] {
			seen[str(offer, "id")] = true
			offers = append(offers, offer)
		}
	}
	var commit any
	if s, ok := cat["commit"].(string); ok {
		commit = s
	}
	return &parsedCatalog{commit: commit, components: out, offers: offers, codes: codesOf(cat["codes"]), skipped: skipped}, nil
}

// resolvedRow: the component an id resolves to and its source.
type resolvedRow struct {
	entry  O
	source any // a source id, or nil
}

type installedComp struct {
	id, kind, version, title string
}

// plan: one row per component, with what is installed of it.
func plan(entries []resolvedRow, installed []*installedComp) []O {
	have := map[string]*installedComp{}
	for _, i := range installed {
		have[i.id] = i
	}
	rows := make([]O, 0, len(entries))
	for _, r := range entries {
		c := r.entry
		i := have[str(c, "id")]
		status := "available"
		var inst any
		title := c["title"]
		if i != nil {
			switch compareVersions(i.version, str(c, "version")) {
			case 0:
				status = "installed"
			case -1:
				status = "update"
			default:
				status = "newer"
			}
			inst = i.version
			if i.title != "" && c["title"] == c["id"] {
				title = i.title
			}
		}
		var size any
		if s, ok := num(obj(c["artifact"]), "size"); ok && s != 0 {
			size = s
		}
		desc := c["description"]
		if !truthy(desc) {
			desc = ""
		}
		author := c["author"]
		if !truthy(author) {
			author = ""
		}
		var texts, needs any
		if truthy(c["texts"]) {
			texts = c["texts"]
		}
		if truthy(c["mguNeeds"]) {
			needs = c["mguNeeds"]
		}
		rows = append(rows, O{"id": c["id"], "kind": c["kind"], "title": title, "version": c["version"], "installed": inst,
			"size": size, "status": status, "source": r.source, "build": c["build"], "optional": c["optional"],
			"uninstallable": c["uninstallable"], "description": desc, "texts": texts, "author": author, "mguHmi": c["mguHmi"],
			"provides": c["mguProvides"], "needs": needs, "service": c["service"]})
	}
	return rows
}
