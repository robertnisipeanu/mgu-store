package main

// Catalogs (parse, checkExtras, plan, offers and codes), the codes kept for
// https sources, and gzipped tar: the cases of the updater's suite for these
// parts, against the native code.

import (
	"bytes"
	"compress/gzip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func goodCatalog() O {
	return O{"schema": 1.0, "commit": "c", "components": []any{
		O{"id": "doom", "kind": "app", "title": "DOOM", "version": "1.0.1", "artifact": O{"name": "doom@1.0.1.tgz", "size": 3.0, "sha256": strings.Repeat("a", 64)}},
		O{"id": "mgu-uplink", "kind": "tool", "title": "Uplink", "version": "0.2.0", "artifact": O{"name": "mgu-uplink@0.2.0.tgz", "size": 3.0, "sha256": strings.Repeat("b", 64)}},
	}}
}

func parses(mut func(O)) *parsedCatalog {
	c := cloneO(goodCatalog())
	mut(c)
	p, err := parseCatalog([]byte(toJSON(c)))
	if err != nil {
		return nil
	}
	return p
}

func comp(c O, i int) O { return obj(arr(c["components"])[i]) }

func TestCatalog(t *testing.T) {
	if p := parses(func(O) {}); p == nil || len(p.components) != 2 {
		t.Error("a well-formed catalog parses")
	}
	bad := map[string]func(O){
		"an unknown schema":            func(c O) { c["schema"] = 3.0 },
		"a non-semver version":         func(c O) { comp(c, 0)["version"] = "1.0" },
		"a bad artifact name":          func(c O) { obj(comp(c, 0)["artifact"])["name"] = "../../etc/passwd" },
		"a malformed sha256":           func(c O) { obj(comp(c, 0)["artifact"])["sha256"] = "zz" },
		"a duplicate id":               func(c O) { comp(c, 1)["id"] = "doom" },
		"an unknown kind":              func(c O) { comp(c, 0)["kind"] = "firmware" },
		"an id with a path":            func(c O) { comp(c, 0)["id"] = "../x" },
		"a requirement not x.y.z":      func(c O) { c["schema"] = 2.0; comp(c, 0)["requires"] = O{"mgu-uplink": "1.0"} },
		"a component requiring itself": func(c O) { c["schema"] = 2.0; comp(c, 0)["requires"] = O{"doom": "1.0.0"} },
		"a tool built on the unit":     func(c O) { c["schema"] = 2.0; comp(c, 1)["build"] = "unit" },
		"optional not a boolean":       func(c O) { c["schema"] = 2.0; comp(c, 0)["optional"] = "yes" },
	}
	for name, mut := range bad {
		if parses(mut) != nil {
			t.Errorf("rejects %s", name)
		}
	}
	two := parses(func(c O) {
		c["schema"] = 2.0
		assign(comp(c, 0), O{"build": "unit", "requires": O{"mgu-uplink": "0.2.0"}, "uninstallable": true})
		comp(c, 1)["optional"] = true
	})
	if two == nil || two.components[0]["build"] != "unit" || obj(two.components[0]["requires"])["mgu-uplink"] != "0.2.0" ||
		two.components[0]["uninstallable"] != true || two.components[0]["optional"] != false || two.components[1]["optional"] != true ||
		two.components[1]["build"] != nil {
		t.Error("schema 2 carries build, requires, optional and uninstallable")
	}
	if parses(func(c O) { c["signature"] = O{"alg": "x", "value": "y"} }) == nil {
		t.Error("a signature field is ignored")
	}
	r := func(c O) resolvedRow {
		e, _ := checkExtras(cloneO(c))
		return resolvedRow{entry: e, source: "s"}
	}
	good := goodCatalog()
	rows := plan([]resolvedRow{r(comp(good, 0)), r(comp(good, 1))}, []*installedComp{{id: "doom", kind: "app", version: "1.0.0"}})
	described := plan([]resolvedRow{r(merged(comp(good, 0), O{"description": "Plays DOOM"}))}, nil)[0]
	if described["description"] != "Plays DOOM" || rows[0]["description"] != "" {
		t.Error("a row carries the catalog's description")
	}
	texted := plan([]resolvedRow{r(merged(comp(good, 0), O{"texts": O{
		"de": O{"title": "  DOOM\n(de) ", "description": "Spielt DOOM"}, "pt-BR": O{"title": "DOOM"}, "zh-TW": O{"description": strings.Repeat("x", 1200)},
		"fr": O{"title": ""}, "it": "no", "EN": O{"title": "x"}, "de-DE-x-y-z": O{"title": "x"}, "es": O{"title": 7.0}}}))}, nil)[0]
	want := O{"de": O{"title": "DOOM (de)", "description": "Spielt DOOM"}, "pt-BR": O{"title": "DOOM"}, "zh-TW": O{"description": strings.Repeat("x", 1000)}}
	if toJSON(texted["texts"]) != toJSON(want) {
		t.Errorf("texts: %s", toJSON(texted["texts"]))
	}
	if rows[0]["texts"] != nil || plan([]resolvedRow{r(merged(comp(good, 0), O{"texts": []any{"de"}}))}, nil)[0]["texts"] != nil ||
		plan([]resolvedRow{r(merged(comp(good, 0), O{"texts": O{"de": O{}}}))}, nil)[0]["texts"] != nil {
		t.Error("no texts, or none usable: null")
	}
	if rows[0]["status"] != "update" || rows[0]["installed"] != "1.0.0" || rows[1]["status"] != "available" || rows[1]["installed"] != nil {
		t.Error("an older installed version is an update; a missing one available")
	}
	if rows[0]["source"] != "s" || rows[0]["build"] != nil || rows[0]["optional"] != false {
		t.Error("a row names its source")
	}
	if plan([]resolvedRow{r(comp(good, 0))}, []*installedComp{{id: "doom", version: "1.0.1"}})[0]["status"] != "installed" ||
		plan([]resolvedRow{r(comp(good, 0))}, []*installedComp{{id: "doom", version: "1.2.0"}})[0]["status"] != "newer" {
		t.Error("same version installed, a local build ahead newer")
	}
	if compareVersions("1.10.0", "1.9.9") != 1 {
		t.Error("versions compare numerically")
	}
	offered := parses(func(c O) {
		c["schema"] = 2.0
		c["offers"] = []any{
			O{"id": "gauges", "kind": "app", "title": " Gauges\n", "description": "Dials", "buyUrl": "https://example.com/buy/gauges", "status": "Preparing  build",
				"texts": O{"de": O{"title": "Anzeigen", "status": "Build wird vorbereitet"}}, "icon": "gauges.png", "iconSha256": strings.Repeat("c", 64), "mguHmi": []any{"ID7"}},
			O{"id": "doom", "kind": "app", "title": "DOOM offer"}, O{"id": "nokind", "title": "No kind"},
			O{"id": "plainbuy", "kind": "app", "title": "Plain", "buyUrl": "http://example.com/buy"}, O{"id": "badhmi", "kind": "app", "title": "Bad", "mguHmi": []any{"ID9"}},
			O{"id": 123.0, "kind": "app", "title": "Numbered"}, O{"id": nil, "kind": "app", "title": "Null"}, "not an offer", O{"id": "bare", "kind": "tool", "title": "Bare"}}
		c["codes"] = []any{O{"code": "K7QF-3MXR-9TDA", "ok": true, "status": "Gauges"}, O{"code": "NOPE-0000", "ok": false, "status": "Unknown code"},
			O{"code": "x", "ok": true}, O{"code": "NOOK-1111", "status": "no ok"}}
	})
	if offered == nil || len(offered.components) != 2 || len(offered.offers) != 2 || offered.offers[0]["id"] != "gauges" || offered.offers[1]["id"] != "bare" {
		t.Fatal("offers parse beside the components")
	}
	g := offered.offers[0]
	if g["title"] != "Gauges" || g["status"] != "Preparing build" || g["buyUrl"] != "https://example.com/buy/gauges" || g["description"] != "Dials" ||
		obj(obj(g["texts"])["de"])["status"] != "Build wird vorbereitet" || obj(g["icon"])["ref"] != "gauges.png" || toJSON(g["mguHmi"]) != `["ID7"]` {
		t.Errorf("an offer keeps its fields: %s", toJSON(g))
	}
	if len(offered.skipped) != 6 {
		t.Errorf("a malformed offer is left out alone and named: %v", offered.skipped)
	}
	for _, s := range offered.skipped {
		if !strings.HasPrefix(s, "offer ") {
			t.Error(s)
		}
	}
	if toJSON(offered.codes) != toJSON(O{"k7qf-3mxr-9tda": O{"ok": true, "status": "Gauges"}, "nope-0000": O{"ok": false, "status": "Unknown code"}}) {
		t.Errorf("codes: %s", toJSON(offered.codes))
	}
	none := parses(func(O) {})
	if none == nil || len(none.offers) != 0 || none.codes != nil || codeAnswer(nil, "ANY-1")["ok"] != true {
		t.Error("without offers or codes: none, and every code taken")
	}
	if codeAnswer(offered.codes, "k7QF-3mxr-9tda")["status"] != "Gauges" || codeAnswer(offered.codes, "OTHER-1")["ok"] != false {
		t.Error("a code is matched whatever its case")
	}
	if parses(func(c O) { c["offers"] = O{"id": "x"} }) == nil {
		t.Error("offers that are not a list do not fail the catalog")
	}
}

func TestCodesStore(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "codes-cred")
	c := newCodes(dir)
	for _, bad := range []string{"abc", strings.Repeat("A", 65), "AB CD", "AB_CD"} {
		if _, err := c.add("s1", bad); err == nil {
			t.Errorf("%q taken", bad)
		}
	}
	if exists(filepath.Join(dir, "codes.json")) {
		t.Error("nothing written for refused codes")
	}
	id, err := c.add("s1", "K7QF-3MXR-9TDA")
	if err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(filepath.Join(dir, "codes.json"))
	dst, _ := os.Stat(dir)
	if st.Mode().Perm() != 0o600 || dst.Mode().Perm() != 0o700 {
		t.Error("kept root-only (0600, in a 0700 folder)")
	}
	if _, err := c.add("s1", "K7QF-3MXR-9TDA"); err == nil {
		t.Error("the same code twice")
	}
	if _, err := c.add("s1", "k7qf-3mxr-9tda"); err == nil {
		t.Error("the same code in another case")
	}
	for i := 1; i < codesMax; i++ {
		c.add("s1", "CODE-"+strings.Repeat("1", i))
	}
	if len(c.of("s1")) != 16 {
		t.Error("16 per source")
	}
	if _, err := c.add("s1", "ONE-MORE"); err == nil {
		t.Error("at most 16 per source")
	}
	if _, err := c.add("s2", "ONE-MORE"); err != nil {
		t.Error("another source has its own")
	}
	if n := newCodes(dir).of("s1"); len(n) != 16 || n[0].Code != "K7QF-3MXR-9TDA" {
		t.Error("read back as stored")
	}
	first, _ := c.remove("s1", id)
	again, _ := c.remove("s1", id)
	if !first || again || len(c.of("s1")) != 15 {
		t.Error("removed by id; an unknown id removes nothing")
	}
	c.removeSource("s1")
	if len(newCodes(dir).of("s1")) != 0 || len(newCodes(dir).of("s2")) != 1 {
		t.Error("a source's codes go with it")
	}
}

func TestTar(t *testing.T) {
	long := strings.Repeat("d/", 70) + "file.txt"
	packed, err := tgz([]tarFile{{"a.txt", []byte("A"), 0o644}, {long, []byte("L"), 0o755}}, 1)
	if err != nil {
		t.Fatal(err)
	}
	m, err := untgz(bytes.NewReader(packed), 1<<20)
	if err != nil || len(m) != 2 || m[0].name != "a.txt" || m[1].name != long || m[1].mode != 0o755 || string(m[1].data) != "L" {
		t.Errorf("reads back what it packs, long names and modes too: %v %v", m, err)
	}
	if _, err := exec.LookPath("tar"); err == nil {
		dir := t.TempDir()
		os.MkdirAll(filepath.Join(dir, "x"), 0o755)
		os.WriteFile(filepath.Join(dir, "x", "f"), []byte("F"), 0o644)
		os.Symlink("/etc/passwd", filepath.Join(dir, "x", "l"))
		c := exec.Command("tar", "-czf", dir+".tgz", "-C", dir, "x")
		// macOS's tar leaves out its ._ files only so
		c.Env = append(os.Environ(), "COPYFILE_DISABLE=1")
		if err := c.Run(); err == nil {
			b, _ := os.ReadFile(dir + ".tgz")
			if m, err := untgz(bytes.NewReader(b), 1<<20); err != nil || len(m) != 1 || m[0].name != "x/f" {
				t.Errorf("a system tar's archive reads; links are left out: %v %v", m, err)
			}
		}
	}
	dotdot, _ := tgz([]tarFile{{"x/../../evil", []byte("E"), 0o644}}, 1)
	if _, err := untgz(bytes.NewReader(dotdot), 1<<20); err == nil || !strings.Contains(err.Error(), "names") {
		t.Error("a member naming .. is refused")
	}
	var big bytes.Buffer
	z := gzip.NewWriter(&big)
	z.Write(make([]byte, 4<<20))
	z.Close()
	if _, err := untgz(bytes.NewReader(big.Bytes()), 1<<20); err == nil || !strings.Contains(err.Error(), "more than") {
		t.Error("an archive that unpacks past the limit is refused")
	}
	if _, err := tgz([]tarFile{{strings.Repeat("x", 160) + "/" + strings.Repeat("y", 20), []byte("z"), 0o644}}, 1); err == nil || !strings.Contains(err.Error(), "too long") {
		t.Error("a name ustar cannot hold is refused, not cut short")
	}
}

func TestBuildRefusals(t *testing.T) {
	dir := t.TempDir()
	_, err := runBuild(buildOpts{conf: map[string]string{"build_uid": "12990", "build_gid": "12990", "fetch_uid": "12990", "web_uid": "12996",
		"state_dir": filepath.Join(dir, "nobuild")}, entry: O{"id": "x", "version": "1.0.0", "script": O{"node": "b.js", "args": []any{}}}, log: func(string) {}})
	if err == nil || !strings.Contains(err.Error(), "not a uid of the builds' own") || exists(filepath.Join(dir, "nobuild")) {
		t.Errorf("refused with a build_uid another part uses: %v", err)
	}
	py := filepath.Join(dir, "badpy", "python3")
	os.MkdirAll(filepath.Dir(py), 0o755)
	os.WriteFile(py, []byte("#!/nonexistent/loader\n"), 0o755)
	_, err = runBuild(buildOpts{conf: map[string]string{"build_uid": "12990", "build_gid": "12990", "fetch_uid": "12991", "web_uid": "12996",
		"state_dir": filepath.Join(dir, "badpy", "state"), "python": py, "build_max_bytes": "1048576", "build_timeout_s": "20"},
		entry: O{"id": "x", "version": "1.0.0", "script": O{"python": "b.py", "args": []any{}}},
		files: []tarFile{{"b.py", []byte("print(1)\n"), 0o644}}, log: func(string) {}})
	if err == nil || !strings.HasPrefix(err.Error(), "Python (") || !strings.HasSuffix(err.Error(), "cannot start (ENOENT): update mgu-python") {
		t.Errorf("a Python that cannot start says so and names mgu-python: %v", err)
	}
}

// A source's `highest`, and what any listing of its repository holds: a
// version above both the repository never published.
func TestLeftBehind(t *testing.T) {
	entry := func(extra O) O {
		e, _ := checkExtras(merged(O{"id": "mgu-render", "kind": "tool", "version": "0.6.33"}, extra))
		return e
	}
	ours := O{"source": "mgu-store"}
	cases := []struct {
		name      string
		entry     O
		installed string
		rec       O
		published string
		want      bool
	}{
		{"a version the repository never published, installed outside the updater", entry(O{"highest": "0.6.33"}), "0.6.34", nil, "0.6.33", true},
		{"a version never published, installed by this source (another repository's builtin under the same id)", entry(O{"highest": "0.6.33"}), "0.6.34", ours, "0.6.33", true},
		{"another source's component of the id", entry(O{"highest": "0.6.33"}), "0.6.34", O{"source": "fork"}, "0.6.33", false},
		{"a version the source lists as published", entry(O{"highest": "0.6.35"}), "0.6.34", nil, "0.6.35", false},
		{"a version another listing of the repository holds (an older copy on a stick)", entry(O{"highest": "0.6.33"}), "0.6.34", ours, "0.6.40", false},
		{"a source without highest (a catalog before it)", entry(nil), "0.6.34", nil, "0.6.33", false},
		{"a highest not x.y.z (a kept listing read unchecked)", entry(O{"highest": "0.6"}), "0.6.34", nil, "", false},
		{"a highest below the listing", entry(O{"highest": "0.6.30"}), "0.6.34", nil, "0.6.33", false},
	}
	for _, c := range cases {
		if got := leftBehind(c.entry, c.installed, c.rec, "mgu-store", c.published); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}

// A listing kept under a source's id from another repository (the builtin moved).
func TestForeignListing(t *testing.T) {
	ours := O{"id": "mgu-store", "type": "github", "repo": "robertnisipeanu/mgu-store"}
	at := func(url string) O { return O{"components": []any{O{"id": "x", "artifact": O{"url": url}}}} }
	cases := []struct {
		name string
		def  O
		kept O
		want bool
	}{
		{"one that names this repository", ours, O{"from": "github:robertnisipeanu/mgu-store"}, false},
		{"one that names another", ours, O{"from": "github:theonelt83/mgu-store"}, true},
		{"one kept without a name, its artifacts this repository's releases", ours, at("https://github.com/RobertNisipeanu/mgu-store/releases/download/x@1.0.0/x@1.0.0.tgz"), false},
		{"one kept without a name, its artifacts another repository's releases", ours, at("https://github.com/TheoneLT83/mgu-store/releases/download/x@1.0.0/x@1.0.0.tgz"), true},
		{"one kept without a name, its artifacts another repository's (API)", ours, at("https://api.github.com/repos/TheoneLT83/mgu-store/releases/assets/1"), true},
		{"one kept without a name, artifacts elsewhere", ours, at("https://example.org/x.tgz"), false},
		{"another kind of source without a name", O{"id": "s", "type": "https", "url": "https://example.org/catalog.json"}, at("https://github.com/a/b/releases/download/t/x.tgz"), false},
	}
	for _, c := range cases {
		if got := foreignListing(c.def, c.kept); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}

// Publish timestamps: RFC3339 text, milliseconds or seconds become milliseconds; a release uses
// published_at, else created_at; text that names no time is no date.
func TestPublishTime(t *testing.T) {
	cases := []struct {
		in   any
		want float64
	}{
		{"2026-01-02T03:04:05Z", 1767323045000},
		{"2026-01-02T03:04:05.500Z", 1767323045500},
		{1767323045000.0, 1767323045000},
		{"1767323045000", 1767323045000},
		{1767323045.0, 1767323045000},
		{"", 0},
		{"not a date", 0},
		{nil, 0},
	}
	for _, c := range cases {
		if got := timeMs(c.in); got != c.want {
			t.Errorf("timeMs(%v) = %v, want %v", c.in, got, c.want)
		}
	}
	if releasePublishedMs(O{"published_at": "2026-01-02T03:04:05Z", "created_at": "2020-01-01T00:00:00Z"}) != 1767323045000 {
		t.Error("release published_at wins over created_at")
	}
	if releasePublishedMs(O{"created_at": "2026-01-02T03:04:05Z"}) != 1767323045000 {
		t.Error("release created_at when published_at is absent")
	}
}

// The source's update date, when it gives one, stays on the component's row (the Store's By date):
// updatedAt (GitHub published_at and the like, RFC3339 or ms) or a catalog's publishedAt.
func TestPlanUpdatedAt(t *testing.T) {
	rows := plan([]resolvedRow{
		{entry: O{"id": "dated", "kind": "app", "title": "Dated", "version": "1.0.0", "updatedAt": 1766000000000.0}, source: "s"},
		{entry: O{"id": "undated", "kind": "app", "title": "Undated", "version": "1.0.0"}, source: "s"},
		{entry: O{"id": "catalog", "kind": "app", "title": "Catalog", "version": "1.0.0", "publishedAt": 1767323045000.0}, source: "s"},
		{entry: O{"id": "rfc", "kind": "app", "title": "Rfc", "version": "1.0.0", "publishedAt": "2026-01-02T03:04:05Z"}, source: "s"},
		{entry: O{"id": "secs", "kind": "app", "title": "Secs", "version": "1.0.0", "publishedAt": 1767323045.0}, source: "s"},
		{entry: O{"id": "both", "kind": "app", "title": "Both", "version": "1.0.0", "updatedAt": 1766000000000.0, "publishedAt": 1767323045000.0}, source: "s"},
		{entry: O{"id": "bad", "kind": "app", "title": "Bad", "version": "1.0.0", "updatedAt": "not a date"}, source: "s"},
	}, nil)
	want := []any{1766000000000.0, nil, 1767323045000.0, 1767323045000.0, 1767323045000.0, 1766000000000.0, nil}
	for i, w := range want {
		if rows[i]["updatedAt"] != w {
			t.Errorf("%s updatedAt = %v, want %v", str(rows[i], "id"), rows[i]["updatedAt"], w)
		}
	}
}
