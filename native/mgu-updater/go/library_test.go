package main

// The source library's parts the updater's suite checks on their own: an
// app made over to another id, package ids, git ref advertisements, a
// repo tree under a rate limit and the branch order.

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"
)

func TestRenameApp(t *testing.T) {
	files := []tarFile{
		{"mgu-app.json", []byte(`{"schema":1,"id":"shared","version":"1.0.0","tree":"shared@1.0.0","modules":["src/main.js"]}`), 0o644},
		{"src/main.js", []byte("const ENTRY = '8fe6023a-c19a-498a-8f2a-818806578b4f';\n"), 0o644},
		{"shared@1.0.0/package.json", []byte(`{"name":"shared","version":"1.0.0"}`), 0o644},
		{"shared@1.0.0/npm-shrinkwrap.json", []byte(`{"name":"shared","version":"1.0.0"}`), 0o644},
		{"shared@1.0.0/config/base.json", []byte(`{"settings":{"shared":{"a":1}}}`), 0o644},
		{"shared@1.0.0/rhmiData/application.json", []byte(`{"application":{"uuid":"3dadae8f-1b43-46d8-be8a-f1f99ad601e9","name":"shared",` +
			`"stringBundleUuid":"3f03953a-a173-4653-94ec-e1f97cae5c76","entryPoints":[{"name":"shared","uuid":"8FE6023A-C19A-498A-8F2A-818806578B4F"}]}}`), 0o644},
	}
	made, err := renameApp(O{"id": "shared", "kind": "app", "version": "1.0.0", "path": "pkgs/shared", "artifact": O{"name": "shared@1.0.0.tgz"}}, files, "shared2")
	if err != nil {
		t.Fatal(err)
	}
	at := func(name string) O {
		for _, f := range made.files {
			if f.name == name {
				var o O
				json.Unmarshal(f.data, &o)
				return o
			}
		}
		return O{}
	}
	text := func(name string) string {
		for _, f := range made.files {
			if f.name == name {
				return string(f.data)
			}
		}
		return ""
	}
	app := obj(at("shared2@1.0.0/rhmiData/application.json")["application"])
	entryUUID := uuid5("shared2:8fe6023a-c19a-498a-8f2a-818806578b4f")
	ep := obj(arr(app["entryPoints"])[0])
	oldLeft := false
	for _, f := range made.files {
		oldLeft = oldLeft || regexp.MustCompile(`^shared@`).MatchString(f.name)
	}
	if made.entry["id"] != "shared2" || obj(made.entry["artifact"])["name"] != "shared2@1.0.0.tgz" || at("mgu-app.json")["id"] != "shared2" ||
		at("mgu-app.json")["tree"] != "shared2@1.0.0" || at("shared2@1.0.0/package.json")["name"] != "shared2" ||
		at("shared2@1.0.0/npm-shrinkwrap.json")["name"] != "shared2" || asJSON(at("shared2@1.0.0/config/base.json")) != `{"settings":{"shared2":{"a":1}}}` ||
		app["name"] != "shared2" || ep["name"] != "shared2" || ep["uuid"] != entryUUID ||
		app["uuid"] != uuid5("shared2:3dadae8f-1b43-46d8-be8a-f1f99ad601e9") || app["stringBundleUuid"] == "3f03953a-a173-4653-94ec-e1f97cae5c76" ||
		!regexp.MustCompile(entryUUID).MatchString(text("src/main.js")) || oldLeft {
		t.Errorf("rename, source package: id, tree, package and shrinkwrap names, settings key, RHMI names and every UUID, in the code too: %+v", made)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(entryUUID) ||
		entryUUID == uuid5("shared3:8fe6023a-c19a-498a-8f2a-818806578b4f") {
		t.Errorf("uuid5: the name-based UUID form, one per name: %s", entryUUID)
	}
}

func TestPackageID(t *testing.T) {
	pj := func(name string) []byte { return []byte(`{"name":"` + name + `","version":"1.0.0"}`) }
	flat, _ := tgz([]tarFile{{"package.json", pj("doom"), 0o644}, {"package/package.json", pj("doom2"), 0o644}}, 0)
	kit, _ := tgz([]tarFile{{"component.json", pj("doom2"), 0o644}, {"package/package.json", pj("doom2"), 0o644}}, 0)
	a, e1 := packageID(flat, 1<<20)
	b, e2 := packageID(kit, 1<<20)
	if a != "doom" || b != "" || e1 != nil || e2 != nil {
		t.Errorf("package id: read in the deploy tool's order (a flat package.json first; a tool kit is no app): %q %q", a, b)
	}
}

func TestParseRefs(t *testing.T) {
	if _, err := parseRefs([]byte("<!DOCTYPE html>")); err == nil || err.Error() != "not a git ref advertisement" {
		t.Errorf("refs: an answer that is no git ref advertisement is refused: %v", err)
	}
}

func TestRepoRateLimit(t *testing.T) {
	limited := &fetchErr{msg: "GitHub limit reached. Try later or sign in.", status: 403, rateLimited: true}
	read := func(doc string) repoReadFile {
		return func(rel string) ([]byte, error) {
			if rel == "mgu-repo.json" {
				return []byte(doc), nil
			}
			return nil, limited
		}
	}
	list := func(string) ([]string, error) { return nil, limited }
	for _, doc := range []string{`{"schema":1,"apps":{"path":"apps/*","build":{"node":"b.js"}}}`, `{"schema":1,"components":[{"id":"x_tool","kind":"tool","path":"x"}]}`} {
		if _, err := repoCatalog(read(doc), "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "", list, nil); err == nil || err.Error() != limited.msg {
			t.Errorf("rate limit: a repo tree whose folders or manifests the limit refuses is not listed without them: %s: %v", doc, err)
		}
	}
}

func TestGithubArtifactLink(t *testing.T) {
	const link = "https://github.com/o/r/releases/download/a%401.0.0/a%401.0.0.tgz"
	var asked []string
	f := newFetcher(map[string]string{}, newScratch(map[string]string{}, nil), func(string) {})
	f.stub = func(r req) (*got, error) {
		asked = append(asked, r.url)
		return &got{inMemory: true, headers: O{}}, nil
	}
	r := newGithubReader(O{"id": "s", "repo": "o/r"}, &sourceCtx{net: f, tokenFor: func(string) string { return "" }})
	for _, u := range []any{nil, "", "a@1.0.0.tgz", "github.com/o/r/a.tgz", "http://github.com/a.tgz", "https:///a.tgz", "https://[", link} {
		_, err := r.artifact(O{"artifact": O{"name": "a@1.0.0.tgz", "size": 1.0, "url": u}}, nil, artOpts{})
		if u == link {
			if err != nil {
				t.Errorf("%v: %v", u, err)
			}
		} else if err == nil || err.Error() != "the catalog has no valid download link for this app" {
			t.Errorf("%v: %v", u, err)
		}
	}
	if len(asked) != 1 || asked[0] != link {
		t.Errorf("asked for %v", asked)
	}
}

func TestOrderBranches(t *testing.T) {
	if a, b := asJSON(orderBranches([]string{"a", "master", "trunk"}, "trunk")), asJSON(orderBranches([]string{"x"}, "")); a != `["master","trunk","a"]` || b != `["x"]` {
		t.Errorf("source-probe: ordering: %s %s", a, b)
	}
}

// TestIndexV1Cache: a version 1 index read again and again (a reader with a
// stand-in network that counts downloads): only the newest package of each
// id is kept, what each listed package is is remembered, and the kept
// packages stay within their cap.
func TestIndexV1Cache(t *testing.T) {
	T := t.TempDir()
	cacheDir := filepath.Join(T, "v1cache")
	files := map[string][]byte{}
	type ref struct{ url, sha string }
	pkg := func(name, version string, extra ...tarFile) ref {
		b, _ := tgz(append([]tarFile{{"package/package.json", []byte(`{"name":"` + name + `","version":"` + version + `","mguHmi":["ID7"]}`), 0o644}}, extra...), 1)
		files[name+"@"+version+".tgz"] = b
		return ref{name + "@" + version + ".tgz", sha256hex(b)}
	}
	var many []ref
	for _, v := range []string{"1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"} {
		many = append(many, pkg("v1many", v))
	}
	other := pkg("v1other", "2.0.0")
	bad := pkg("v1bad", "latest")
	var gets []string
	f := newFetcher(map[string]string{"state_dir": T}, nil, func(string) {})
	f.stub = func(r req) (*got, error) {
		segs := strings.Split(r.url, "/")
		name := segs[len(segs)-1]
		gets = append(gets, name)
		b, ok := files[name]
		if !ok {
			return nil, &fetchErr{msg: name + ": 404", status: 404}
		}
		if r.to != nil {
			dst, err := r.to(int64(len(b)))
			if err != nil {
				return nil, err
			}
			os.MkdirAll(filepath.Dir(dst), 0o700)
			os.WriteFile(dst, b, 0o600)
			return &got{file: dst, size: int64(len(b)), sha: sha256hex(b)}, nil
		}
		return &got{data: b, size: int64(len(b)), sha: sha256hex(b), inMemory: true}, nil
	}
	index := func(list []ref) {
		var p []any
		for _, x := range list {
			p = append(p, O{"url": x.url, "sha256": x.sha})
		}
		files["index.json"] = []byte(asJSON(O{"packages": p}))
	}
	readerAt := func(id, dir, version string) reader {
		return newReader(O{"id": id, "type": "https", "url": "https://updates.test/index.json"},
			&sourceCtx{net: f, version: version, cacheDir: dir, maxBuildBytes: 8 << 20, log: func(string) {}})
	}
	read := func(version string) *listing {
		gets = nil
		l, err := readerAt("v1", cacheDir, version).catalog(nil)
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	keptIn := func(dir string) string { return strings.Join(listDir(dir), " ") }
	kept := func() string { return keptIn(filepath.Join(cacheDir, "v1")) }
	want := func(names ...string) string {
		sort.Strings(names)
		return strings.Join(names, " ")
	}
	tz := func(r ref) string { return r.sha + ".tgz" }
	listed := func(l *listing) string {
		var out []string
		for _, c := range l.Components {
			out = append(out, str(c, "id")+"@"+str(c, "version"))
		}
		return strings.Join(out, " ")
	}
	downloads := func() int {
		n := 0
		for _, g := range gets {
			if g != "index.json" {
				n++
			}
		}
		return n
	}

	index(append(append([]ref{}, many...), other, bad))
	first := read("0.7.2")
	if listed(first) != "v1many@1.5.0 v1other@2.0.0" || !regexp.MustCompile(`v1bad@latest\.tgz: package\.json needs`).MatchString(strings.Join(first.Skipped, ",")) {
		t.Errorf("index v1: the newest of each id is listed, a package that does not read is said why: %v", first.Skipped)
	}
	if downloads() != 8 || kept() != want(tz(many[5]), tz(other), "index.json") {
		t.Errorf("index v1: each package downloaded once; only the newest of each id kept, with what each one is: %v %s", gets, kept())
	}
	again := read("0.7.2")
	if asJSON(gets) != `["index.json"]` {
		t.Errorf("index v1: read again, no package is downloaded, the one that does not read included: %v", gets)
	}
	if toJSON(again) != toJSON(first) {
		t.Errorf("index v1: read again, the listing is the same")
	}
	index(append(append([]ref{}, many[:5]...), other))
	l := read("0.7.2")
	top := l.Components[0]
	art := obj(top["artifact"])
	if listed(l) != "v1many@1.4.0 v1other@2.0.0" || asJSON(gets) != `["index.json"]` || kept() != want(tz(other), "index.json") ||
		art["sha256"] != many[4].sha || !strings.HasSuffix(str(art, "url"), "v1many@1.4.0.tgz") {
		t.Errorf("index v1: with the newest gone from the index, the one before it is listed without a download, and none of v1many is kept: %v %s %v", gets, kept(), art)
	}
	gets = nil
	dl := filepath.Join(T, "dl", "a.tgz")
	g, err := readerAt("v1", cacheDir, "0.7.2").artifact(top, nil, artOpts{to: func(int64) (string, error) { return dl, nil }})
	if err != nil || g.sha != many[4].sha || asJSON(gets) != `["v1many@1.4.0.tgz"]` || !strings.Contains(kept(), tz(many[4])) {
		t.Errorf("index v1: its install downloads it, checked, and keeps it: %v %v %s", err, gets, kept())
	}
	index(append(append([]ref{}, many...), other, bad))
	l = read("0.7.3")
	if listed(l) != "v1many@1.5.0 v1other@2.0.0" || asJSON(gets) != `["index.json","v1many@1.5.0.tgz","v1bad@latest.tgz"]` ||
		kept() != want(tz(many[5]), tz(other), "index.json") {
		t.Errorf("index v1: another updater version downloads again what did not read and what the index lists again; what it knows, kept or not, it does not: %v %s", gets, kept())
	}
	// other sources' kept packages fill the cap (a sparse file)
	os.MkdirAll(filepath.Join(cacheDir, "full"), 0o755)
	os.WriteFile(filepath.Join(cacheDir, "full", "x.tgz"), nil, 0o644)
	os.Truncate(filepath.Join(cacheDir, "full", "x.tgz"), 128<<20)
	index(append(append([]ref{}, many...), other, pkg("v1many", "1.6.0")))
	l = read("0.7.3")
	if listed(l) != "v1many@1.6.0 v1other@2.0.0" || kept() != want(tz(other), "index.json") {
		t.Errorf("index v1: past the cap a new package is listed, not kept: %s", kept())
	}
	// room for 100 KiB under the cap; four older versions of 30 KiB come before the newest
	capDir := filepath.Join(T, "v1cap")
	os.MkdirAll(filepath.Join(capDir, "full"), 0o755)
	os.WriteFile(filepath.Join(capDir, "full", "x.tgz"), nil, 0o644)
	os.Truncate(filepath.Join(capDir, "full", "x.tgz"), (128<<20)-(100<<10))
	var big []ref
	for _, v := range []string{"1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"} {
		blob := make([]byte, 30<<10)
		rand.Read(blob)
		big = append(big, pkg("v1big", v, tarFile{"package/blob", blob, 0o644}))
	}
	index(append(append([]ref{}, big...), other))
	capRead := func() (*listing, error) {
		gets = nil
		return readerAt("cap", capDir, "0.7.3").catalog(nil)
	}
	capKept := func() string { return keptIn(filepath.Join(capDir, "cap")) }
	l, _ = capRead()
	if l == nil || listed(l) != "v1big@1.4.0 v1other@2.0.0" || capKept() != want(tz(big[4]), tz(other), "index.json") {
		t.Errorf("index v1: older versions take no room under the cap: the newest of each id is kept: %s", capKept())
	}
	// index.json cannot be written (a folder at its name)
	os.Remove(filepath.Join(capDir, "cap", "index.json"))
	os.Mkdir(filepath.Join(capDir, "cap", "index.json"), 0o755)
	if l, err := capRead(); err != nil || listed(l) != "v1big@1.4.0 v1other@2.0.0" {
		t.Errorf("index v1: an index.json that cannot be written still lists the components: %v", err)
	}
	b3 := []ref{big[2], big[3], big[4]}
	twice := func(id string) (string, string, []string) {
		dir := filepath.Join(T, "v1"+id)
		r := func() { gets = nil; readerAt(id, dir, "0.7.3").catalog(nil) }
		r()
		a := keptIn(filepath.Join(dir, id))
		r()
		return a, keptIn(filepath.Join(dir, id)), append([]string(nil), gets...)
	}
	w := want(tz(b3[2]), tz(other), "index.json")
	// one package under two URLs
	index([]ref{b3[2], {"copy/v1big@1.4.0.tgz", b3[2].sha}, other})
	if a, b, _ := twice("dup"); a != w || b != w {
		t.Errorf("index v1: a package the index lists twice stays kept, read after read: %s / %s", a, b)
	}
	index([]ref{b3[2], b3[1], b3[0], other})
	if a, b, g := twice("ooo"); a != w || b != w || asJSON(g) != `["index.json"]` {
		t.Errorf("index v1: the newest listed first is kept, the older ones after it are not, read after read: %s / %s / %v", a, b, g)
	}
}

// TestBlobCap: the repo files kept on disk stay under their cap before each
// write: the least recently used go first, never one the current install
// uses; a file that cannot fit is kept for the run only.
func TestBlobCap(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "blobcap")
	data := func(c string) []byte { return []byte(strings.Repeat(c, 40)) }
	a, b, c, d := data("a"), data("b"), data("c"), data("d")
	kept := func() string { return strings.Join(listDir(dir), ",") }
	names := func(l ...[]byte) string {
		var n []string
		for _, x := range l {
			n = append(n, gitBlobID(x))
		}
		sort.Strings(n)
		return strings.Join(n, ",")
	}
	uses := func(l ...[]byte) map[string]bool {
		m := map[string]bool{}
		for _, x := range l {
			m[gitBlobID(x)] = true
		}
		return m
	}
	capped := func() *batchCache { bc := newBatchCache(dir); bc.cap = 100; return bc }
	old := capped()
	old.keep(gitBlobID(a), a, uses(a))
	old.keep(gitBlobID(b), b, uses(b))
	os.Chtimes(filepath.Join(dir, gitBlobID(a)), time.UnixMilli(1000), time.UnixMilli(1000))
	os.Chtimes(filepath.Join(dir, gitBlobID(b)), time.UnixMilli(2000), time.UnixMilli(2000))
	batch := capped()
	batch.keep(gitBlobID(c), c, uses(c))
	if kept() != names(b, c) {
		t.Errorf("blob cap: a write past the cap evicts the least recently used first: %s", kept())
	}
	batch.keep(gitBlobID(d), d, uses(b, d))
	if kept() != names(b, d) {
		t.Errorf("blob cap: a file the current install uses is not evicted, older or not: %s", kept())
	}
	batch.keep(gitBlobID(a), a, uses(a, b, d))
	if kept() != names(b, d) || string(batch.blob(gitBlobID(a))) != string(a) {
		t.Errorf("blob cap: a file that cannot fit beside the current install's is kept for the run only: %s", kept())
	}
	batch.drop()
	if kept() != "" {
		t.Errorf("blob cap: drop empties the folder: %s", kept())
	}
}
