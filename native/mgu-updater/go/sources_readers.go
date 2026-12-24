package main

// The source readers: how each layout is listed and a component fetched.
//
// Every reader has: isNetwork (it needs the internet); catalog() -> a
// listing; artifact(entry) -> a catalog or releases entry's bytes; icon(entry)
// -> its icon's bytes (at most iconBytes); files(commit, under, paths) ->
// the repo's files for a repo-tree entry, those under the folder `under`
// when it is given; paths (partPaths), when given, lets a reader read only
// the files under them (a GitHub reader says so with partial: a build that
// fails with only those runs again with the whole repo). artifact and files
// end early once their work is stopped.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

type sourceCtx struct {
	net            *fetcher
	tokenFor       func(id string) string
	codesFor       func(id string) []string
	version        string
	githubAPI      string
	githubWeb      string
	githubRaw      string
	githubCodeload string
	maxRepoBytes   int64
	maxBuildBytes  int64
	cacheDir       string
	batch          *batchCache
	needContent    func() bool
	reuse          func(key string) *listing
	log            func(string)
}

type artOpts struct {
	fresh bool
	work  work
	to    func(int64) (string, error)
}

type progressFn func(bytes int64, total any)

type reader interface {
	isNetwork() bool
	catalog(codes []string) (*listing, error)
	artifact(entry O, onProgress progressFn, opts artOpts) (*got, error)
	icon(entry O) ([]byte, error)
	files(commit string, onProgress progressFn, under string, paths []string, w work) ([]tarFile, bool, error)
}

func ua(version string) map[string]string {
	return map[string]string{"User-Agent": "mgu-updater/" + version}
}

func withHeaders(h map[string]string, extra map[string]string) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		out[k] = v
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}

func gzipHeaders(h map[string]string) map[string]string {
	return withHeaders(map[string]string{"Accept-Encoding": "gzip"}, h)
}

// isIcon: a PNG of at most iconBytes.
func isIcon(b []byte) bool {
	return len(b) <= iconBytes && len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
}

var iconNameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$`)

// entryIcons: the places the icon an app's first entry point names can be.
func entryIcons(app O, rhmi string) []string {
	var name string
	if eps := arr(app["entryPoints"]); len(eps) > 0 {
		name, _ = obj(eps[0])["icon"].(string)
	}
	if !iconNameRe.MatchString(name) {
		return nil
	}
	var dirs []string
	for _, x := range arr(app["variantGroups"]) {
		g := obj(x)
		d := ""
		if s, ok := g["resourcesPath"].(string); ok {
			d = strings.TrimRight(strings.TrimPrefix(s, "./"), "/")
		}
		if safeRel(d) {
			dirs = append(dirs, d)
		}
	}
	dirs = append(dirs, "resources")
	var out []string
	for _, d := range dirs {
		r := rhmi + d + "/" + name
		if !contains(out, r) {
			out = append(out, r)
		}
	}
	return out
}

// iconOf: a repo-tree entry's icon bytes through readFile.
func iconOf(entry O, readFile func(rel string, max int64) ([]byte, error)) ([]byte, error) {
	icon := obj(entry["icon"])
	ref := str(icon, "ref")
	if !truthy(icon["entryPoint"]) {
		return readFile(ref, iconBytes)
	}
	rhmi := strings.TrimSuffix(ref, "application.json")
	b, err := readFile(ref, smallBytes)
	if err != nil {
		return nil, err
	}
	v, err := parseJSONAs(b, "application.json")
	if err != nil {
		return nil, err
	}
	var last error = &fetchErr{msg: "its entry point names no icon", missing: true}
	for _, r := range entryIcons(obj(obj(v)["application"]), rhmi) {
		data, err := readFile(r, iconBytes)
		if err == nil {
			return data, nil
		}
		fe := asFetchErr(err)
		if !fe.missing && fe.status != 404 && !isNotExist(err) {
			return nil, err
		}
		last = err
	}
	return nil, last
}

/* ---- folders ---- */

type folderReader struct {
	root string
	ctx  *sourceCtx
}

func missingErr(err error) error {
	if err == nil {
		return nil
	}
	if isNotExist(err) {
		var pe *os.PathError
		msg := err.Error()
		if errors.As(err, &pe) {
			msg = fmt.Sprintf("ENOENT: no such file or directory, open '%s'", pe.Path)
		}
		return &fetchErr{msg: msg, missing: true, code: "ENOENT"}
	}
	return err
}

func (r *folderReader) isNetwork() bool { return false }

func (r *folderReader) readFile(rel string) ([]byte, error) {
	b, err := readInside(r.root, rel, smallBytes)
	return b, missingErr(err)
}

func (r *folderReader) listDir(rel string) ([]string, error) {
	dir := r.root
	if rel != "" {
		var err error
		dir, err = safePath(r.root, rel)
		if err != nil {
			return nil, missingErr(err)
		}
	}
	st, err := os.Lstat(dir)
	if err != nil {
		return nil, missingErr(err)
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("%s: not a folder", rel)
	}
	var out []string
	for _, n := range listDir(dir) {
		if skipName(n) {
			continue
		}
		if st, err := os.Lstat(filepath.Join(dir, n)); err == nil && st.IsDir() {
			out = append(out, n)
		}
		if len(out) >= 1000 {
			break
		}
	}
	return out, nil
}

func (r *folderReader) catalog(codes []string) (*listing, error) {
	st, err := os.Lstat(r.root)
	if err != nil {
		return nil, missingErr(err)
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("%s is not a folder", r.root)
	}
	var copyOf any
	if isFileInside(r.root, "mgu-copy.json") {
		if b, err := r.readFile("mgu-copy.json"); err == nil {
			if v, err := parseJSON(b); err == nil {
				if s, ok := obj(v)["copyOf"].(string); ok {
					copyOf = s
				}
			}
		}
	}
	if isFileInside(r.root, "catalog.json") {
		b, err := r.readFile("catalog.json")
		if err != nil {
			return nil, err
		}
		p, err := parseCatalog(b)
		if err != nil {
			return nil, err
		}
		l := catalogListing(p)
		l.CopyOf = copyOf
		return l, nil
	}
	if isFileInside(r.root, "mgu-repo.json") {
		l, err := repoCatalog(r.readFile, "", "", r.listDir, nil)
		if err != nil {
			return nil, err
		}
		l.CopyOf = copyOf
		return l, nil
	}
	return nil, errors.New("no catalog.json or mgu-repo.json")
}

func catalogListing(p *parsedCatalog) *listing {
	comps := p.components
	if comps == nil {
		comps = []O{}
	}
	offers := p.offers
	if offers == nil {
		offers = []O{}
	}
	return &listing{Mode: "catalog", Commit: p.commit, Components: comps, Offers: offers, Codes: p.codes, Skipped: orSkips(p.skipped)}
}

func (r *folderReader) artifact(entry O, onProgress progressFn, opts artOpts) (*got, error) {
	a := obj(entry["artifact"])
	u := str(a, "url")
	if u == "" {
		u = str(a, "name")
	}
	size, _ := num(a, "size")
	if strings.HasPrefix(u, "https://") {
		return r.ctx.net.get(req{url: u, headers: ua(r.ctx.version), name: str(a, "name"), maxBytes: int64(size), onProgress: onProgress, fresh: opts.fresh, work: opts.work, to: opts.to})
	}
	rel := strings.TrimPrefix(u, "./")
	if opts.to != nil {
		src, err := safePath(r.root, rel)
		if err != nil {
			return nil, err
		}
		return copyFileHashed(src, opts.to, int64(size), false, "")
	}
	max := int64(size)
	if max <= 0 {
		max = 1 << 62
	}
	b, err := readInside(r.root, rel, max)
	if err != nil {
		return nil, err
	}
	return &got{data: b, inMemory: true, headers: O{}}, nil
}

func (r *folderReader) files(commit string, onProgress progressFn, under string, paths []string, _ work) ([]tarFile, bool, error) {
	if paths == nil {
		fs, err := walkInside(r.root, under, r.ctx.maxBuildBytes)
		if err != nil {
			return nil, false, err
		}
		if under != "" {
			for i := range fs {
				fs[i].name = under + "/" + fs[i].name
			}
		}
		return fs, false, nil
	}
	max := r.ctx.maxBuildBytes
	seen := map[string]bool{}
	var total int64
	var out []tarFile
	for i, p := range paths {
		sp, err := safePath(r.root, p)
		var st os.FileInfo
		if err == nil {
			st, err = os.Lstat(sp)
		}
		if err != nil {
			if i > 0 && isNotExist(err) {
				continue
			}
			return nil, false, err
		}
		var gotFiles []tarFile
		if st.IsDir() {
			fs, err := walkInside(r.root, p, max-total)
			if err != nil {
				fe := asFetchErr(err)
				if i > 0 && fe.tooBig && !fe.files {
					return nil, false, &fetchErr{msg: fmt.Sprintf("%s hold more than %d bytes", strings.Join(paths, ", "), max), tooBig: true}
				}
				return nil, false, err
			}
			for _, f := range fs {
				f.name = p + "/" + f.name
				gotFiles = append(gotFiles, f)
			}
		} else if st.Mode().IsRegular() {
			b, err := readInside(r.root, p, max-total)
			if err != nil {
				fe := asFetchErr(err)
				if i > 0 && fe.tooBig && !fe.files {
					return nil, false, &fetchErr{msg: fmt.Sprintf("%s hold more than %d bytes", strings.Join(paths, ", "), max), tooBig: true}
				}
				return nil, false, err
			}
			gotFiles = []tarFile{{p, b, int(st.Mode().Perm())}}
		}
		for _, f := range gotFiles {
			if seen[f.name] {
				continue
			}
			seen[f.name] = true
			total += int64(len(f.data))
			out = append(out, f)
		}
	}
	return out, false, nil
}

func (r *folderReader) icon(entry O) ([]byte, error) {
	ref := str(obj(entry["icon"]), "ref")
	if strings.HasPrefix(ref, "https://") {
		g, err := r.ctx.net.get(req{url: ref, headers: ua(r.ctx.version), name: "icon.png", maxBytes: iconBytes})
		if err != nil {
			return nil, err
		}
		return g.data, nil
	}
	return iconOf(entry, func(rel string, max int64) ([]byte, error) {
		if !safeRel(rel) {
			return nil, errors.New("an icon path stays inside the folder")
		}
		b, err := readInside(r.root, rel, max)
		return b, missingErr(err)
	})
}

/* ---- https sources ---- */

const (
	indexPackages     = 50
	indexPackageBytes = 32 << 20
	indexCacheBytes   = 128 << 20
)

var indexKinds = []string{"app", "renderer", "tether"}

func textMax(v any, max int) any {
	if s, ok := v.(string); ok {
		return jsSlice(s, max)
	}
	return nil
}

// indexEntry: an index version 2 package's catalog entry, from the index alone.
func indexEntry(item O, u string) (O, error) {
	kind := str(item, "kind")
	if !isID(item["id"]) || !isSemver(item["version"]) {
		return nil, errors.New("needs an id and an x.y.z version")
	}
	if !contains(indexKinds, kind) {
		return nil, fmt.Errorf("unknown kind %s", jsSlice(jsStr(item["kind"]), 40))
	}
	size, _ := num(item, "size")
	if !(size > 0 && size <= indexPackageBytes) {
		return nil, fmt.Errorf("needs a size of at most %d bytes", indexPackageBytes)
	}
	var service any
	if kind != "app" {
		service = kind
	}
	e := O{"id": item["id"], "version": item["version"], "service": service, "uninstallable": true,
		"artifact": O{"name": fmt.Sprintf("%s@%s.tgz", str(item, "id"), str(item, "version")), "size": size,
			"sha256": strings.ToLower(jsStr(item["sha256"])), "url": u, "index": 2.0}}
	if service != nil {
		e["kind"], e["mguProvides"], e["requires"] = "tool", service, O{"mgu-deploy": "0.4.0"}
	} else {
		e["kind"] = "app"
	}
	for _, k := range [][2]any{{"title", 80}, {"description", 1000}, {"author", 80}} {
		if v := textMax(item[k[0].(string)], k[1].(int)); v != nil {
			e[k[0].(string)] = v
		}
	}
	if _, has := item["mguHmi"]; has {
		e["mguHmi"] = item["mguHmi"]
	} else if service == nil {
		e["mguHmi"] = []any{"ID8"}
	}
	if v, ok := item["icon"]; ok {
		e["icon"] = v
	}
	if v, ok := item["iconSha256"]; ok {
		e["iconSha256"] = v
	}
	return checkExtras(e)
}

func keptBytes(dir string) int64 {
	var n int64
	for _, d := range listDir(dir) {
		for _, f := range listDir(filepath.Join(dir, d)) {
			if st, err := os.Stat(filepath.Join(dir, d, f)); err == nil {
				n += st.Size()
			}
		}
	}
	return n
}

type httpsReader struct {
	s   O
	ctx *sourceCtx
}

func (r *httpsReader) isNetwork() bool { return true }

func (r *httpsReader) cache() string {
	if r.ctx.cacheDir == "" {
		return ""
	}
	return filepath.Join(r.ctx.cacheDir, str(r.s, "id"))
}

func (r *httpsReader) resolve(ref string) string {
	base, err := url.Parse(str(r.s, "url"))
	if err != nil {
		return ""
	}
	u, err := base.Parse(ref)
	if err != nil {
		return ""
	}
	return u.String()
}

// badEscape: s has a % not followed by two hex digits.
func badEscape(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && (i+2 >= len(s) || !isHex(s[i+1]) || !isHex(s[i+2])) {
			return true
		}
	}
	return false
}

func isHex(c byte) bool { return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F' }

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Host
}

func (r *httpsReader) headersFor(u string, codes []string) map[string]string {
	list := codes
	if list == nil && r.ctx.codesFor != nil {
		list = r.ctx.codesFor(str(r.s, "id"))
	}
	host := ""
	if len(list) > 0 && strings.HasPrefix(u, "https://") {
		host = hostOf(u)
	}
	if host != "" && host == hostOf(str(r.s, "url")) {
		return withHeaders(ua(r.ctx.version), map[string]string{"MGU-Codes": strings.Join(list, ", ")})
	}
	return ua(r.ctx.version)
}

func (r *httpsReader) cached(sha string) string {
	if c := r.cache(); c != "" {
		return filepath.Join(c, sha+".tgz")
	}
	return ""
}

func (r *httpsReader) keep(sha string, b []byte) {
	if c := r.cache(); c != "" && keptBytes(r.ctx.cacheDir)+int64(len(b)) <= indexCacheBytes {
		if err := mkdirPrivate(c); err == nil {
			if checkSpace(c, int64(len(b)), 1) != nil {
				return
			}
			err = writePrivate(r.cached(sha), b, true)
			if err != nil {
				r.ctx.log(fmt.Sprintf("source %s: %s.tgz not kept: %s", str(r.s, "id"), sha, err.Error()))
			}
		} else {
			r.ctx.log(fmt.Sprintf("source %s: %s.tgz not kept: %s", str(r.s, "id"), sha, err.Error()))
		}
	}
}

func (r *httpsReader) drop(sha string) {
	if f := r.cached(sha); f != "" {
		os.Remove(f)
	}
}

func (r *httpsReader) prune(newest map[string]O, names []string) {
	stay := append([]string(nil), names...)
	for _, e := range newest {
		stay = append(stay, str(obj(e["artifact"]), "sha256")+".tgz")
	}
	if c := r.cache(); c != "" && exists(c) {
		for _, n := range listDir(c) {
			if !contains(stay, n) {
				os.Remove(filepath.Join(c, n))
			}
		}
	}
}

func sortedByID(m map[string]O) []O {
	out := make([]O, 0, len(m))
	for _, e := range m {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return str(out[i], "id") < str(out[j], "id") })
	return out
}

func (r *httpsReader) fromIndex2(doc O) *listing {
	var skipped []string
	newest := map[string]O{}
	pk := arr(doc["packages"])
	if len(pk) > indexPackages {
		pk = pk[:indexPackages]
	}
	for _, x := range pk {
		item := obj(x)
		name := "?"
		if item != nil {
			if truthy(item["id"]) {
				name = jsStr(item["id"])
			} else if truthy(item["url"]) {
				name = jsStr(item["url"])
			}
		}
		name = jsSlice(name, 100)
		err := func() error {
			ref := ""
			if item != nil && truthy(item["url"]) {
				ref = jsStr(item["url"])
			}
			u := r.resolve(ref)
			if u == "" {
				return errors.New("Invalid URL")
			}
			if !strings.HasPrefix(u, "https://") || !sha256Re.MatchString(strings.ToLower(jsStr(item["sha256"]))) {
				return errors.New("needs an https url and a sha256")
			}
			e, err := indexEntry(item, u)
			if err != nil {
				return err
			}
			if have := newest[str(e, "id")]; have == nil || compareVersions(str(e, "version"), str(have, "version")) > 0 {
				newest[str(e, "id")] = e
			}
			return nil
		}()
		if err != nil {
			skipped = append(skipped, fmt.Sprintf("%s: %s", name, err.Error()))
		}
	}
	r.prune(newest, nil)
	return &listing{Mode: "index", Commit: nil, Skipped: orSkips(skipped), Components: sortedByID(newest), Offers: []O{}}
}

func (r *httpsReader) fromIndex(doc O) *listing {
	var skipped []string
	newest := map[string]O{}
	seen := O{}
	if c := r.cache(); c != "" {
		if s, err := readJSONObj(filepath.Join(c, "index.json")); err == nil {
			seen = s
		}
	}
	memo := O{}
	pk := arr(doc["packages"])
	if len(pk) > indexPackages {
		pk = pk[:indexPackages]
	}
	for _, x := range pk {
		item := obj(x)
		sha := ""
		if item != nil && truthy(item["sha256"]) {
			sha = strings.ToLower(jsStr(item["sha256"]))
		}
		ref := ""
		if item != nil && truthy(item["url"]) {
			ref = jsStr(item["url"])
		}
		u := r.resolve(ref)
		name := "?"
		// a name with a % that is no escape: refused as Node's decodeURIComponent refuses it
		segs := strings.Split(strings.Split(ref, "?")[0], "/")
		malformed := u == "" && badEscape(segs[len(segs)-1])
		if u != "" {
			last := strings.Split(strings.Split(u, "?")[0], "/")
			if dec, err := url.PathUnescape(last[len(last)-1]); err == nil {
				name = jsSlice(dec, 100)
			} else {
				name = jsSlice(last[len(last)-1], 100)
			}
		}
		err := func() error {
			if malformed {
				return errors.New("URI malformed")
			}
			if !sha256Re.MatchString(sha) || u == "" || !strings.HasPrefix(u, "https://") {
				return errors.New("needs an https url and a sha256")
			}
			was := obj(seen[sha])
			cf := r.cached(sha)
			kept := cf != "" && exists(cf)
			var m O
			var fresh []byte
			if was != nil && (was["updater"] == r.ctx.version || (!kept && was["entry"] != nil)) {
				m = was
			} else {
				var data []byte
				if kept {
					data, _ = os.ReadFile(cf)
				} else {
					g, err := r.ctx.net.get(req{url: u, headers: r.headersFor(u, nil), name: name, maxBytes: indexPackageBytes})
					if err != nil {
						return err
					}
					if sha256hex(g.data) != sha {
						return errors.New("does not match the sha256 in the index")
					}
					data, fresh = g.data, g.data
				}
				members, err := untgz(bytes.NewReader(data), r.ctx.maxBuildBytes)
				if err == nil {
					var e O
					e, err = packageEntry(members, data, O{"url": u, "index": 1.0}, "tgz")
					if err == nil {
						m = O{"updater": r.ctx.version, "entry": e}
					}
				}
				if err != nil {
					m = O{"updater": r.ctx.version, "error": err.Error()}
				}
			}
			memo[sha] = m
			if e, ok := m["error"].(string); ok {
				return errors.New(e)
			}
			entry := merged(obj(m["entry"]))
			entry["artifact"] = merged(obj(entry["artifact"]), O{"url": u})
			have := newest[str(entry, "id")]
			if have == nil || compareVersions(str(entry, "version"), str(have, "version")) > 0 {
				newest[str(entry, "id")] = entry
				if have != nil {
					r.drop(str(obj(have["artifact"]), "sha256"))
				}
				if fresh != nil {
					r.keep(sha, fresh)
				}
			} else if fresh == nil {
				inUse := false
				for _, e := range newest {
					inUse = inUse || str(obj(e["artifact"]), "sha256") == sha
				}
				if !inUse {
					r.drop(sha)
				}
			}
			return nil
		}()
		if err != nil {
			skipped = append(skipped, fmt.Sprintf("%s: %s", name, err.Error()))
		}
	}
	r.prune(newest, []string{"index.json"})
	if c := r.cache(); c != "" {
		err := mkdirPrivate(c)
		if err == nil {
			data := []byte(toJSON(memo))
			if err = checkSpace(c, int64(len(data)), 1); err == nil {
				err = writePrivate(filepath.Join(c, "index.json"), data, true)
			}
		}
		if err != nil {
			r.ctx.log(fmt.Sprintf("source %s: index.json not written: %s", str(r.s, "id"), err.Error()))
		}
	}
	return &listing{Mode: "index", Commit: nil, Skipped: orSkips(skipped), Components: sortedByID(newest), Offers: []O{}}
}

func (r *httpsReader) catalog(codes []string) (*listing, error) {
	h := gzipHeaders(r.headersFor(str(r.s, "url"), codes))
	rq := req{url: str(r.s, "url"), headers: h, name: "catalog.json", maxBytes: 4 << 20, gunzip: true}
	var g *got
	var err error
	if _, withCodes := h["MGU-Codes"]; withCodes {
		g, err = r.ctx.net.get(rq)
	} else {
		g, err = r.ctx.net.cached(rq)
	}
	if err != nil {
		return nil, err
	}
	if v, err := parseJSON(g.data); err == nil {
		if doc := obj(v); doc != nil {
			if _, hasSchema := doc["schema"]; !hasSchema {
				if _, ok := doc["packages"].([]any); ok {
					if ver, _ := num(doc, "version"); ver == 2 {
						return r.fromIndex2(doc), nil
					}
					return r.fromIndex(doc), nil
				}
			}
		}
	}
	p, err := parseCatalog(g.data)
	if err != nil {
		return nil, err
	}
	return catalogListing(p), nil
}

func (r *httpsReader) artifact(entry O, onProgress progressFn, opts artOpts) (*got, error) {
	a := obj(entry["artifact"])
	index, _ := num(a, "index")
	sha := str(a, "sha256")
	own := func(b []byte) ([]byte, error) {
		if index != 2 {
			return b, nil
		}
		members, err := untgz(bytes.NewReader(b), r.ctx.maxBuildBytes)
		if err != nil {
			return nil, err
		}
		p, err := packageEntry(members, b, O{}, "tgz")
		if err != nil {
			return nil, err
		}
		if p["id"] != entry["id"] || p["version"] != entry["version"] || p["service"] != entry["service"] {
			svc := ""
			if truthy(p["service"]) {
				svc = fmt.Sprintf(" (%s)", jsStr(p["service"]))
			}
			return nil, fmt.Errorf("the package is %s@%s%s, not what the index says", jsStr(p["id"]), jsStr(p["version"]), svc)
		}
		return b, nil
	}
	if index != 0 {
		if f := r.cached(sha); f != "" {
			if b, err := os.ReadFile(f); err == nil && sha256hex(b) == sha {
				d, err := own(b)
				if err != nil {
					return nil, err
				}
				return &got{data: d, inMemory: true, headers: O{}}, nil
			}
		}
	}
	ref := str(a, "url")
	if ref == "" {
		ref = str(a, "name")
	}
	u := r.resolve(ref)
	if u == "" {
		return nil, fmt.Errorf("%s: not a usable address", str(a, "name"))
	}
	size, _ := num(a, "size")
	rq := req{url: u, headers: r.headersFor(u, nil), name: str(a, "name"), maxBytes: int64(size), onProgress: onProgress, work: opts.work}
	if index == 0 {
		rq.fresh, rq.to = opts.fresh, opts.to
		return r.ctx.net.get(rq)
	}
	rq.fresh = opts.fresh
	g, err := r.ctx.net.get(rq)
	if err != nil {
		return nil, err
	}
	if sha256hex(g.data) != sha {
		return nil, errors.New("download does not match the catalog (size or sha256)")
	}
	if _, err := own(g.data); err != nil {
		return nil, err
	}
	r.keep(sha, g.data)
	return g, nil
}

func (r *httpsReader) icon(entry O) ([]byte, error) {
	icon := obj(entry["icon"])
	if truthy(icon["packaged"]) {
		g, err := r.artifact(entry, nil, artOpts{})
		if err != nil {
			return nil, err
		}
		return packagedIcon(g.data, entry, r.ctx.maxBuildBytes)
	}
	u := r.resolve(str(icon, "ref"))
	if u == "" || !strings.HasPrefix(u, "https://") {
		return nil, errors.New("an icon needs an https url")
	}
	g, err := r.ctx.net.get(req{url: u, headers: r.headersFor(u, nil), name: "icon.png", maxBytes: iconBytes})
	if err != nil {
		return nil, err
	}
	return g.data, nil
}

func (r *httpsReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	return nil, false, errors.New("an https source has no repo tree")
}

/* ---- loose packages (a stick's oap/) ---- */

type pkgInfo struct {
	pkg   O
	title any
	hmi   []string
	icon  any
}

// packageInfo: an app package's package.json, en_GB entry-point text, HMIs and icon.
func packageInfo(members []tarFile) (*pkgInfo, error) {
	by := map[string][]byte{}
	for _, m := range members {
		by[strings.TrimPrefix(m.name, "./")] = m.data
	}
	base := ""
	found := false
	for _, b := range []string{"package/", "", "source/"} {
		if _, ok := by[b+"package.json"]; ok {
			base, found = b, true
			break
		}
	}
	if !found {
		return nil, errors.New("no package.json")
	}
	pv, err := parseJSONAs(by[base+"package.json"], "package.json")
	if err != nil {
		return nil, err
	}
	info := &pkgInfo{pkg: obj(pv)}
	if info.pkg == nil {
		info.pkg = O{}
	}
	rhmi := base + "rhmiData/"
	if base == "source/" {
		rhmi = "rhmiData/"
	}
	var app O
	if b, ok := by[rhmi+"application.json"]; ok {
		if v, err := parseJSON(b); err == nil {
			app = obj(obj(v)["application"])
		}
	}
	var hmi []string
	for _, x := range arr(app["uiDescriptions"]) {
		for _, h := range strList(obj(x)["hmi"]) {
			if contains(hmis, h) && !contains(hmi, h) {
				hmi = append(hmi, h)
			}
		}
	}
	if len(hmi) == 0 {
		re := regexp.MustCompile(`^uiDescriptions/([^/]+)/`)
		names := make([]string, 0, len(by))
		for n := range by {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, n := range names {
			if strings.HasPrefix(n, rhmi) {
				if m := re.FindStringSubmatch(n[len(rhmi):]); m != nil && contains(hmis, m[1]) && !contains(hmi, m[1]) {
					hmi = append(hmi, m[1])
				}
			}
		}
	}
	if app != nil {
		var textID any
		if eps := arr(app["entryPoints"]); len(eps) > 0 {
			textID = obj(eps[0])["textId"]
		}
		dirs := []string{"variantGroups/Common/texts"}
		for _, g := range arr(app["variantGroups"]) {
			dirs = append(dirs, strings.TrimPrefix(jsStr(orEmptyStr(obj(g)["stringsPath"])), "./"))
		}
		for _, d := range dirs {
			t, ok := by[rhmi+d+"/en_GB.json"]
			if !ok || !truthy(textID) {
				continue
			}
			v, err := parseJSON(t)
			if err != nil {
				break
			}
			if s, ok := obj(v)[jsStr(textID)].(string); ok && s != "" {
				info.title = s
				break
			}
		}
	}
	ref := base + "icon.png"
	if _, ok := by[ref]; !ok {
		ref = ""
		if app != nil {
			for _, r := range entryIcons(app, rhmi) {
				if _, ok := by[r]; ok {
					ref = r
					break
				}
			}
		}
	}
	if ref != "" {
		if ib := by[ref]; isIcon(ib) {
			info.icon = O{"ref": ref, "sha256": sha256hex(ib), "packaged": true}
		}
	}
	sort.Strings(hmi)
	info.hmi = hmi
	return info, nil
}

func orEmptyStr(v any) any {
	if v == nil {
		return ""
	}
	return v
}

// packageEntry: a package's catalog entry from its own members.
func packageEntry(members []tarFile, data []byte, artifact O, ext string) (O, error) {
	info, err := packageInfo(members)
	if err != nil {
		return nil, err
	}
	pkg := info.pkg
	if !isID(pkg["name"]) || !isSemver(pkg["version"]) {
		return nil, errors.New("package.json needs a lower-case name and an x.y.z version")
	}
	var service any
	if v, has := pkg["mguService"]; has {
		service = v
	}
	if service != nil && !contains(serviceKinds, jsStr(service)) {
		return nil, fmt.Errorf("unknown mguService %s", jsSlice(jsStr(service), 40))
	}
	name, version := str(pkg, "name"), str(pkg, "version")
	title := info.title
	if !truthy(title) {
		if s, ok := pkg["productName"].(string); ok && s != "" {
			title = s
		} else {
			title = name
		}
	}
	desc := ""
	if st := obj(pkg["store"]); st != nil && isStr(st["description"]) && str(st, "description") != "" {
		desc = str(st, "description")
	} else if s, ok := pkg["description"].(string); ok {
		desc = s
	}
	var author any = pkg["author"]
	if a := obj(pkg["author"]); a != nil {
		author = a["name"]
	}
	e := O{"id": name, "version": version, "title": title, "description": desc, "service": service, "uninstallable": true,
		"artifact": merged(O{"name": fmt.Sprintf("%s@%s.%s", name, version, ext), "size": float64(len(data)), "sha256": sha256hex(data)}, artifact)}
	if author != nil {
		e["author"] = author
	}
	if service != nil {
		e["kind"], e["mguProvides"], e["requires"] = "tool", service, O{"mgu-deploy": "0.4.0"}
	} else {
		e["kind"] = "app"
	}
	if v, has := pkg["mguHmi"]; has {
		e["mguHmi"] = v
	} else if service == nil {
		e["mguHmi"] = hmiAny(info.hmi)
	}
	e, err = checkExtras(e)
	if err != nil {
		return nil, err
	}
	e["icon"] = info.icon
	return e, nil
}

// packagedIcon: a package's own icon, from its bytes.
func packagedIcon(data []byte, entry O, max int64) ([]byte, error) {
	members, err := untgz(bytes.NewReader(data), max)
	if err != nil {
		return nil, err
	}
	ref := str(obj(entry["icon"]), "ref")
	var last []byte
	found := false
	for _, m := range members {
		if strings.TrimPrefix(m.name, "./") == ref {
			last, found = m.data, true
		}
	}
	if !found {
		return nil, fmt.Errorf("no %s in the package", ref)
	}
	return last, nil
}

type looseReader struct {
	root   string
	ctx    *sourceCtx
	folder *folderReader
}

func (r *looseReader) isNetwork() bool { return false }

func (r *looseReader) catalog([]string) (*listing, error) {
	var skipped []string
	newest := map[string]O{}
	var names []string
	for _, n := range listDir(r.root) {
		if looseRe.MatchString(n) && isFileInside(r.root, n) {
			names = append(names, n)
		}
	}
	sort.Strings(names)
	if len(names) > 256 {
		names = names[:256]
	}
	for _, name := range names {
		err := func() error {
			data, err := readInside(r.root, name, r.ctx.maxRepoBytes)
			if err != nil {
				return err
			}
			members, err := untgz(bytes.NewReader(data), r.ctx.maxBuildBytes)
			if err != nil {
				return err
			}
			ext := "tgz"
			if strings.HasSuffix(strings.ToLower(name), ".mgu") {
				ext = "mgu"
			}
			e, err := packageEntry(members, data, O{"url": name}, ext)
			if err != nil {
				return err
			}
			if have := newest[str(e, "id")]; have == nil || compareVersions(str(e, "version"), str(have, "version")) > 0 {
				newest[str(e, "id")] = e
			}
			return nil
		}()
		if err != nil {
			skipped = append(skipped, fmt.Sprintf("%s: %s", name, err.Error()))
		}
	}
	return &listing{Mode: "catalog", Commit: nil, Skipped: orSkips(skipped), Components: sortedByID(newest), Offers: []O{}}, nil
}

func (r *looseReader) artifact(entry O, p progressFn, o artOpts) (*got, error) {
	return r.folder.artifact(entry, p, o)
}

func (r *looseReader) files(c string, p progressFn, u string, paths []string, w work) ([]tarFile, bool, error) {
	return r.folder.files(c, p, u, paths, w)
}

func (r *looseReader) icon(entry O) ([]byte, error) {
	data, err := readInside(r.root, str(obj(entry["artifact"]), "url"), r.ctx.maxRepoBytes)
	if err != nil {
		return nil, err
	}
	return packagedIcon(data, entry, r.ctx.maxBuildBytes)
}

/* ---- the batch cache ---- */

// batchCache: what the installs of one run of the updater's queue keep for
// each other: commits' trees (by repo and commit), repo files by their git
// id, at most batchBytes, and the whole repos read, at most wholeRoom
// unpacked in all. A file or repo several installs want at the same time is
// read once. With dir, the repo files also stay there by their git
// id for the next runs, at most diskBlobBytes: before a file is written,
// the least recently used ones the current install does not use go first.
// drop() empties dir.
type batchCache struct {
	mu        sync.Mutex
	dir       string
	cap       int64
	trees     map[string]*treeFuture
	blobs     map[string][]byte
	bytes     int64
	reading   map[string]*blobFuture // the repo files being read, by git id
	whole     map[string]*wholeRepo  // by repo and commit
	disk      map[string]*diskBlob
	diskBytes int64
}

type treeFuture struct {
	done chan struct{}
	tree *gitTree
	err  error
}

type blobFuture struct {
	done chan struct{}
	data []byte // nil: not read
}

// wholeRepo: a repo's files at a commit, read by whoever holds mu; files
// stays nil when they are more than wholeRoom (tooBig).
type wholeRepo struct {
	mu     sync.Mutex
	files  []tarFile
	bytes  int64
	tooBig bool
}

type diskBlob struct {
	size int64
	t    time.Time
}

func newBatchCache(dir string) *batchCache {
	return &batchCache{dir: dir, cap: diskBlobBytes, trees: map[string]*treeFuture{}, blobs: map[string][]byte{},
		reading: map[string]*blobFuture{}, whole: map[string]*wholeRepo{}}
}

func (b *batchCache) file(id string) string {
	if b.dir != "" && gitIDRe.MatchString(id) {
		return filepath.Join(b.dir, id)
	}
	return ""
}

func (b *batchCache) onDisk() map[string]*diskBlob {
	if b.disk == nil {
		b.disk = map[string]*diskBlob{}
		b.diskBytes = 0
		for _, n := range listDir(b.dir) {
			id, tmp := strings.CutSuffix(n, ".tmp")
			path := filepath.Join(b.dir, n)
			st, err := os.Lstat(path)
			if err != nil || !st.Mode().IsRegular() || !gitIDRe.MatchString(id) {
				continue
			}
			if tmp {
				os.Remove(path)
				continue
			}
			b.disk[n] = &diskBlob{size: st.Size(), t: st.ModTime()}
			b.diskBytes += st.Size()
		}
	}
	return b.disk
}

func (b *batchCache) forget(n string) {
	os.Remove(filepath.Join(b.dir, n))
	b.diskBytes -= b.disk[n].size
	delete(b.disk, n)
}

func (b *batchCache) room(n int64, inUse map[string]bool) bool {
	kept := b.onDisk()
	if b.diskBytes+n <= b.cap {
		return true
	}
	var spare []string
	var spareBytes int64
	for k := range kept {
		if !inUse[k] {
			spare = append(spare, k)
			spareBytes += kept[k].size
		}
	}
	sort.Slice(spare, func(i, j int) bool { return kept[spare[i]].t.Before(kept[spare[j]].t) })
	if b.diskBytes-spareBytes+n > b.cap {
		return false
	}
	for b.diskBytes+n > b.cap && len(spare) > 0 {
		b.forget(spare[0])
		spare = spare[1:]
	}
	return true
}

func (b *batchCache) keep(id string, data []byte, inUse map[string]bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, ok := b.blobs[id]; !ok && b.bytes+int64(len(data)) <= batchBytes {
		b.blobs[id] = data
		b.bytes += int64(len(data))
	}
	if f := b.file(id); f != "" {
		if _, have := b.onDisk()[id]; !have && b.room(int64(len(data)), inUse) {
			if mkdirPrivate(b.dir) == nil && checkSpace(b.dir, int64(len(data)), 1) == nil && writePrivate(f, data, false) == nil {
				b.disk[id] = &diskBlob{size: int64(len(data)), t: time.Now()}
				b.diskBytes += int64(len(data))
			}
		}
	}
}

func (b *batchCache) blob(id string) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	if d, ok := b.blobs[id]; ok {
		return d
	}
	f := b.file(id)
	if f == "" {
		return nil
	}
	data, err := os.ReadFile(f)
	if err != nil {
		return nil
	}
	kept := b.onDisk()[id]
	if gitBlobID(data) != id {
		if kept != nil {
			b.forget(id)
		} else {
			os.Remove(f)
		}
		return nil
	}
	if kept != nil {
		kept.t = time.Now()
	}
	return data
}

// claim: the files of ids for the caller to read, and those someone else is
// reading; settle ends the caller's.
func (b *batchCache) claim(ids []string) (mine map[string]*blobFuture, others map[string]*blobFuture) {
	b.mu.Lock()
	defer b.mu.Unlock()
	mine, others = map[string]*blobFuture{}, map[string]*blobFuture{}
	for _, id := range ids {
		if f := b.reading[id]; f != nil && mine[id] == nil {
			others[id] = f
		} else if f == nil {
			f = &blobFuture{done: make(chan struct{})}
			b.reading[id], mine[id] = f, f
		}
	}
	return mine, others
}

func (b *batchCache) settle(mine map[string]*blobFuture) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, f := range mine {
		delete(b.reading, id)
		close(f.done)
	}
}

// wholeOf: the whole repo of key, locked: the caller reads it, or finds it read.
func (b *batchCache) wholeOf(key string) *wholeRepo {
	b.mu.Lock()
	w := b.whole[key]
	if w == nil {
		w = &wholeRepo{}
		b.whole[key] = w
	}
	b.mu.Unlock()
	w.mu.Lock()
	return w
}

// wholeRoom: what the whole repos kept may take: wholeBytes, or an eighth of the memory available.
func wholeRoom() int64 { return min(wholeBytes, memAvailable()/8) }

// keepWhole: files kept in w while all the whole repos kept fit. With w.mu.
func (b *batchCache) keepWhole(w *wholeRepo, files []tarFile, total int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var kept int64
	for _, x := range b.whole {
		kept += x.bytes
	}
	if kept+total <= wholeRoom() {
		w.files, w.bytes = files, total
	}
}

// releaseMem: what no install still to come reads given back: wanted holds
// the repos and commits they are made from.
func (b *batchCache) releaseMem(wanted map[string]bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if len(wanted) == 0 {
		b.blobs = map[string][]byte{}
		b.bytes = 0
	}
	for key := range b.whole {
		if !wanted[key] {
			delete(b.whole, key)
		}
	}
}

func (b *batchCache) clear() {
	b.releaseMem(nil)
	b.mu.Lock()
	b.trees = map[string]*treeFuture{}
	b.disk = nil
	b.mu.Unlock()
}

func (b *batchCache) trim() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.dir == "" {
		return
	}
	for id := range b.onDisk() {
		b.forget(id)
	}
}

func (b *batchCache) drop() {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, n := range listDir(b.dir) {
		os.Remove(filepath.Join(b.dir, n))
	}
	b.disk = nil
}

var _ = hex.EncodeToString
var _ = sha256.New
var _ = path.Join
