package main

// A GitHub repo on its channel:
//
//	releases       the `catalog` release's catalog.json, else the packages
//	               attached to its releases (releases layout);
//	branch:<name>  mgu-repo.json at the branch's head commit;
//	branch         the same, on the repo's default branch;
//	tags           mgu-repo.json at the highest x.y.z tag (v1.2.3, 1.2.3, <id>@1.2.3).
//
// No channel: releases when the repo has a release, else its default branch.
//
// With a token it is read through the REST API at github_api. Without one
// it is read from GitHub's web hosts, which the API's rate limit for an
// address without a token does not count: the catalog release's
// catalog.json from github.com's release download, a branch's or tag's
// commit from the refs github.com advertises to git, files from
// raw.githubusercontent.com and the commit's tarball from
// codeload.github.com. A repo those do not reach (not there, or private)
// is read through the API. A listing's public is the repo's own word
// (`private: false`), or that it was read without a token.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const (
	probePages = 3
	rateLimit  = "GitHub limit reached. Try later or sign in."
)

var (
	semverTagRe = regexp.MustCompile(`^(?:v|[a-z0-9][a-z0-9_-]{0,63}@)?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$`)
	refLineRe   = regexp.MustCompile(`^([0-9a-f]{40}) (\S+)$`)
	symrefRe    = regexp.MustCompile(`(?:^| )symref=HEAD:(\S+)`)
	tagRefRe    = regexp.MustCompile(`^refs/tags/([^^]+)$`)
)

// orderBranches: main and master (those there are), the default branch, then the others as listed.
func orderBranches(names []string, def string) []string {
	var first []string
	for _, n := range []string{"main", "master"} {
		if contains(names, n) {
			first = append(first, n)
		}
	}
	if def != "" && !contains(first, def) {
		first = append(first, def)
	}
	out := append([]string(nil), first...)
	for _, n := range names {
		if !contains(first, n) {
			out = append(out, n)
		}
	}
	return out
}

type refs struct {
	refs map[string]string
	head string
}

// parseRefs: the refs a repo's smart HTTP advertisement lists.
func parseRefs(buf []byte) (*refs, error) {
	bad := errors.New("not a git ref advertisement")
	if len(buf) < 30 || string(buf[:30]) != "001e# service=git-upload-pack\n" {
		return nil, bad
	}
	out := &refs{refs: map[string]string{}}
	i := 0
	for i < len(buf) {
		l := -1
		if i+4 <= len(buf) {
			if n, err := strconv.ParseUint(string(buf[i:i+4]), 16, 32); err == nil && regexp.MustCompile(`^[0-9a-f]{4}$`).Match(buf[i:i+4]) {
				l = int(n)
			}
		}
		if l == 0 {
			i += 4
			continue
		}
		if l < 4 || i+l > len(buf) {
			return nil, bad
		}
		line := strings.TrimSuffix(string(buf[i+4:i+l]), "\n")
		i += l
		if nul := strings.IndexByte(line, 0); nul >= 0 {
			if m := symrefRe.FindStringSubmatch(line[nul+1:]); m != nil {
				out.head = m[1]
			}
			line = line[:nul]
		}
		if m := refLineRe.FindStringSubmatch(line); m != nil {
			out.refs[m[2]] = m[1]
		}
	}
	return out, nil
}

func tokenRefused(err error) bool {
	fe := asFetchErr(err)
	return fe.status == 401 || (fe.status == 403 && !fe.rateLimited)
}

func refusedErr(err error) bool { return asFetchErr(err).status == 404 || tokenRefused(err) }

func missingAnswer(err error) bool {
	fe := asFetchErr(err)
	return fe.status == 404 || fe.code == "ENOENT" || fe.missing
}

func encodeRel(rel string) string {
	parts := strings.Split(rel, "/")
	for i, p := range parts {
		parts[i] = encodeURIComponent(p)
	}
	return strings.Join(parts, "/")
}

// encodeURIComponent as JavaScript writes it.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

type githubReader struct {
	s        O
	ctx      *sourceCtx
	api      string
	repoURL  string
	apiHost  string
	web      string
	rawHost  string
	codeload string
	mu       sync.Mutex
	requests int
}

func newGithubReader(s O, ctx *sourceCtx) *githubReader {
	api := strings.TrimRight(ctx.githubAPI, "/")
	r := &githubReader{s: s, ctx: ctx, api: api, repoURL: api + "/repos/" + str(s, "repo"), apiHost: hostOf(api),
		web:      strings.TrimRight(orStr(ctx.githubWeb, "https://github.com"), "/"),
		rawHost:  strings.TrimRight(orStr(ctx.githubRaw, "https://raw.githubusercontent.com"), "/"),
		codeload: strings.TrimRight(orStr(ctx.githubCodeload, "https://codeload.github.com"), "/")}
	return r
}

func (r *githubReader) isNetwork() bool { return true }

func (r *githubReader) apiRequests() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.requests
}

func (r *githubReader) token() string { return r.ctx.tokenFor(str(r.s, "id")) }

func (r *githubReader) anonymous() bool { return r.token() == "" }

func (r *githubReader) headers(u, accept string, anon bool) map[string]string {
	token := ""
	if !anon {
		token = r.token()
	}
	h := withHeaders(map[string]string{"Accept": accept}, ua(r.ctx.version))
	if p, err := url.Parse(u); token != "" && err == nil && p.Hostname() == "api.github.com" {
		h["Authorization"] = "Bearer " + token
	}
	return h
}

// counted: every request: the API host's counted, a rate limit's refusal said as such.
func (r *githubReader) counted(u string, run func() (*got, error)) (*got, error) {
	if hostOf(u) == r.apiHost {
		r.mu.Lock()
		r.requests++
		r.mu.Unlock()
	}
	g, err := run()
	if err != nil {
		if fe := asFetchErr(err); fe.rateLimited {
			return nil, &fetchErr{msg: rateLimit, status: fe.status, rateLimited: true}
		}
		return nil, err
	}
	return g, nil
}

func (r *githubReader) json(u, name string) (any, error) {
	g, err := r.counted(u, func() (*got, error) {
		return r.ctx.net.cached(req{url: u, headers: gzipHeaders(r.headers(u, "application/vnd.github+json", false)), name: name, maxBytes: 4 << 20, gunzip: true})
	})
	if err != nil {
		return nil, err
	}
	v, err := parseJSON(g.data)
	if err != nil {
		return nil, fmt.Errorf("%s is not JSON", u)
	}
	return v, nil
}

func (r *githubReader) reuse(key string) *listing {
	if r.ctx.reuse != nil {
		return r.ctx.reuse(key)
	}
	return nil
}

func (r *githubReader) raw(u, name string, max int64, onProgress progressFn, anon, gunzip bool, opts artOpts) (*got, error) {
	h := r.headers(u, "application/octet-stream", anon)
	if gunzip {
		h = gzipHeaders(h)
	}
	return r.counted(u, func() (*got, error) {
		return r.ctx.net.request(req{url: u, headers: h, name: name, maxBytes: max, onProgress: onProgress, gunzip: gunzip, fresh: opts.fresh, work: opts.work, to: opts.to})
	})
}

func (r *githubReader) tarball(commit string, onProgress progressFn, anon bool, w work) (*got, error) {
	u := r.repoURL + "/tarball/" + commit
	if anon || r.anonymous() {
		u = r.codeload + "/" + str(r.s, "repo") + "/tar.gz/" + commit
	}
	return r.counted(u, func() (*got, error) {
		return r.ctx.net.request(req{url: u, headers: r.headers(u, "application/vnd.github+json", anon),
			name: strings.Replace(str(r.s, "repo"), "/", "-", 1) + ".tgz", maxBytes: r.ctx.maxRepoBytes, onProgress: onProgress, work: w})
	})
}

// tokenOrNone: run with the token and, when GitHub refuses the token there, again without it.
func (r *githubReader) tokenOrNone(run func(anon bool) (*got, error)) (*got, error) {
	g, err := run(false)
	if err == nil {
		return g, nil
	}
	if r.anonymous() || !tokenRefused(err) {
		return nil, err
	}
	g2, again := run(true)
	if again == nil {
		return g2, nil
	}
	if asFetchErr(again).rateLimited {
		return nil, again
	}
	return nil, err
}

func (r *githubReader) content(u, name string, max int64) (*got, error) {
	return r.counted(u, func() (*got, error) {
		return r.ctx.net.request(req{url: u, headers: gzipHeaders(r.headers(u, "application/vnd.github.raw+json", false)), name: name, maxBytes: max, gunzip: true})
	})
}

func (r *githubReader) fileAt(sha, rel string, max int64, anon bool) (*got, error) {
	if anon || r.anonymous() {
		return r.raw(r.rawHost+"/"+str(r.s, "repo")+"/"+sha+"/"+encodeRel(rel), path.Base(rel), max, nil, anon, true, artOpts{})
	}
	return r.content(r.repoURL+"/contents/"+encodeRel(rel)+"?ref="+sha, path.Base(rel), max)
}

func (r *githubReader) download(tag, name string) string {
	return r.web + "/" + str(r.s, "repo") + "/releases/download/" + encodeURIComponent(tag) + "/" + encodeURIComponent(name)
}

func (r *githubReader) refs() (*refs, error) {
	u := r.web + "/" + str(r.s, "repo") + ".git/info/refs?service=git-upload-pack"
	g, err := r.counted(u, func() (*got, error) {
		return r.ctx.net.cached(req{url: u, headers: gzipHeaders(ua(r.ctx.version)), name: "refs", maxBytes: 4 << 20, gunzip: true})
	})
	if err != nil {
		return nil, err
	}
	return parseRefs(g.data)
}

func assetIcon(c O, assets []any) O {
	icon := obj(c["icon"])
	if icon != nil && !strings.HasPrefix(str(icon, "ref"), "https://") {
		var found O
		for _, x := range assets {
			a := obj(x)
			if a != nil && a["name"] == icon["ref"] && isStr(a["url"]) {
				found = a
				break
			}
		}
		if found != nil {
			icon["ref"] = found["url"]
		} else {
			c["icon"] = nil
		}
	}
	return c
}

func (r *githubReader) fromCatalog(release O) (*listing, error) {
	assets := arr(release["assets"])
	var asset O
	for _, x := range assets {
		if a := obj(x); a != nil && a["name"] == "catalog.json" {
			asset = a
			break
		}
	}
	if asset == nil {
		return nil, errors.New("the catalog release has no catalog.json")
	}
	var lines []string
	for _, x := range assets {
		a := obj(x)
		lines = append(lines, fmt.Sprintf("%s %s %s %s %s", jsStr(a["name"]), jsStr(a["url"]), jsStr(a["size"]), orEmptyText(a["updated_at"]), orEmptyText(a["digest"])))
	}
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	key := "catalog " + hex.EncodeToString(sum[:])
	if known := r.reuse(key); known != nil {
		return known, nil
	}
	g, err := r.raw(str(asset, "url"), "catalog.json", 4<<20, nil, false, true, artOpts{})
	if err != nil {
		return nil, err
	}
	p, err := parseCatalog(g.data)
	if err != nil {
		return nil, err
	}
	l := catalogListing(p)
	l.MemoKey = key
	for _, c := range append(append([]O{}, l.Components...), l.Offers...) {
		assetIcon(c, assets)
	}
	return l, nil
}

func orEmptyText(v any) string {
	if !truthy(v) {
		return ""
	}
	return jsStr(v)
}

// webCatalog: the catalog release's catalog.json from github.com; nil when it is not there or no catalog.
func (r *githubReader) webCatalog() (*listing, error) {
	u := r.download("catalog", "catalog.json")
	g, err := r.counted(u, func() (*got, error) {
		return r.ctx.net.cached(req{url: u, headers: gzipHeaders(r.headers(u, "application/octet-stream", false)), name: "catalog.json", maxBytes: 4 << 20, gunzip: true})
	})
	if err != nil {
		if errStatus(err) == 404 {
			return nil, nil
		}
		return nil, err
	}
	p, err := parseCatalog(g.data)
	if err != nil {
		return nil, nil
	}
	l := catalogListing(p)
	for _, c := range append(append([]O{}, l.Components...), l.Offers...) {
		if icon := obj(c["icon"]); icon != nil && !strings.HasPrefix(str(icon, "ref"), "https://") {
			icon["ref"] = r.download("catalog", str(icon, "ref"))
		}
	}
	return l, nil
}

func (r *githubReader) fromReleases(releases []any) (*listing, error) {
	type pick struct {
		id, version, ext string
		asset            O
	}
	newest := map[string]*pick{}
	var meta O
	var assets []any
	anon := r.anonymous()
	for _, x := range releases {
		rel := obj(x)
		if rel == nil || truthy(rel["draft"]) || truthy(rel["prerelease"]) {
			continue
		}
		for _, y := range arr(rel["assets"]) {
			listed := obj(y)
			a := listed
			if anon && isStr(rel["tag_name"]) && listed != nil && isStr(listed["name"]) {
				a = merged(listed, O{"url": r.download(str(rel, "tag_name"), str(listed, "name"))})
			}
			assets = append(assets, a)
			if a != nil && a["name"] == "mgu-store.json" && meta == nil {
				meta = a
			}
			m := packageRe.FindStringSubmatch(str(a, "name"))
			size, _ := num(a, "size")
			if m == nil || !(size > 0) || !isStr(a["url"]) {
				continue
			}
			have := newest[m[1]]
			cmp := 1
			if have != nil {
				cmp = compareVersions(m[2], have.version)
			}
			if cmp > 0 || (cmp == 0 && m[3] == "tgz" && have.ext != "tgz") {
				newest[m[1]] = &pick{m[1], m[2], m[3], a}
			}
		}
	}
	if len(newest) == 0 {
		return nil, errors.New("no catalog release and no <id>@<x.y.z>.tgz or .mgu in its releases")
	}
	var lines []string
	for _, x := range assets {
		a := obj(x)
		lines = append(lines, fmt.Sprintf("%s %s %s %s", jsStr(a["name"]), jsStr(a["url"]), jsStr(a["size"]), orEmptyText(a["updated_at"])))
	}
	sum := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	key := "releases " + hex.EncodeToString(sum[:])
	if known := r.reuse(key); known != nil {
		return known, nil
	}
	apps := O{}
	titlesOK := true
	if meta != nil {
		g, err := r.raw(str(meta, "url"), "mgu-store.json", smallBytes, nil, false, true, artOpts{})
		if err == nil {
			if v, err := parseJSON(g.data); err == nil {
				if a := obj(obj(v)["apps"]); a != nil {
					apps = a
				}
			} else {
				titlesOK = false
			}
		} else {
			titlesOK = false
		}
	}
	ids := make([]string, 0, len(newest))
	for id := range newest {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var comps []O
	for _, id := range ids {
		n := newest[id]
		t := obj(apps[id])
		if t == nil {
			t = O{}
		}
		size, _ := num(n.asset, "size")
		e := O{"id": n.id, "kind": "app", "version": n.version, "artifact": O{"name": n.asset["name"], "size": size, "sha256": nil, "url": n.asset["url"]},
			"uninstallable": true}
		if s, ok := t["title"].(string); ok {
			e["title"] = s
		}
		if s, ok := t["description"].(string); ok {
			e["description"] = s
		}
		for _, k := range []string{"texts", "author", "icon", "iconSha256"} {
			if v, ok := t[k]; ok {
				e[k] = v
			}
		}
		e, err := checkExtras(e)
		if err != nil {
			return nil, err
		}
		comps = append(comps, assetIcon(e, assets))
	}
	l := &listing{Mode: "releases", Commit: nil, Components: comps, Offers: []O{}, Skipped: []string{}}
	if titlesOK {
		l.MemoKey = key
	}
	return l, nil
}

func (r *githubReader) releasesList(n int) ([]any, error) {
	v, err := r.json(fmt.Sprintf("%s/releases?per_page=%d", r.repoURL, n), "releases.json")
	if err != nil {
		return nil, err
	}
	if a, ok := v.([]any); ok {
		return a, nil
	}
	return []any{}, nil
}

// treeAt: a commit's tree, through the API.
func (r *githubReader) treeAt(sha string) (*gitTree, error) {
	v, err := r.json(r.repoURL+"/git/trees/"+sha+"?recursive=1", "tree.json")
	if err != nil {
		return nil, err
	}
	t := obj(v)
	list, isL := t["tree"].([]any)
	if t == nil || truthy(t["truncated"]) || !isStr(t["sha"]) || !isL {
		why := "not a tree"
		if t != nil && truthy(t["truncated"]) {
			why = "the tree is too large to list"
		}
		return nil, &fetchErr{msg: why, permanent: true}
	}
	tree := &gitTree{sha: str(t, "sha")}
	for _, x := range list {
		e := obj(x)
		if e == nil || !isStr(e["path"]) || !isStr(e["sha"]) {
			continue
		}
		size, _ := num(e, "size")
		tree.entries = append(tree.entries, treeEntry{path: str(e, "path"), sha: str(e, "sha"), typ: str(e, "type"), mode: str(e, "mode"), size: size})
	}
	return tree, nil
}

func (r *githubReader) atCommit(sha string, revision bool) (*listing, error) {
	if !gitIDRe.MatchString(sha) {
		return nil, errors.New("no commit to read")
	}
	key := "repo " + sha + " "
	if revision {
		key += "revision"
	}
	if known := r.reuse(key); known != nil {
		return known, nil
	}
	var mu sync.Mutex
	unsure := false
	failed := func(err error) error {
		fe := asFetchErr(err)
		mu.Lock()
		unsure = unsure || fe.status != 404
		mu.Unlock()
		c := *fe
		c.missing = fe.status == 404
		return &c
	}
	readFile := func(rel string) ([]byte, error) {
		g, err := r.fileAt(sha, rel, smallBytes, false)
		if err != nil {
			return nil, failed(err)
		}
		return g.data, nil
	}
	listDirFn := func(rel string) ([]string, error) {
		v, err := r.json(r.repoURL+"/contents/"+encodeRel(rel)+"?ref="+sha, "contents.json")
		if err != nil {
			return nil, failed(err)
		}
		items, ok := v.([]any)
		if !ok {
			return nil, fmt.Errorf("%s: not a folder", rel)
		}
		var out []string
		for _, x := range items {
			i := obj(x)
			if i != nil && i["type"] == "dir" && isStr(i["name"]) {
				out = append(out, str(i, "name"))
			}
		}
		return out, nil
	}
	treeOf := func() *gitTree {
		if r.ctx.needContent == nil || !r.ctx.needContent() {
			return nil
		}
		t, err := r.treeAt(sha)
		if err != nil {
			mu.Lock()
			unsure = unsure || !asFetchErr(err).permanent
			mu.Unlock()
			r.ctx.log(fmt.Sprintf("source %s: no tree at %s: %s", str(r.s, "id"), sha[:7], err.Error()))
			return nil
		}
		return t
	}
	rev := ""
	if revision {
		rev = sha[:7]
	}
	l, err := repoCatalog(readFile, sha, rev, listDirFn, treeOf)
	if err != nil {
		if isMissing(err) {
			return nil, fmt.Errorf("no mgu-repo.json at %s", sha[:7])
		}
		return nil, err
	}
	if !unsure {
		l.MemoKey = key
	}
	return l, nil
}

func (r *githubReader) fromRefs(channel string, rf *refs) (*listing, error) {
	if channel == "tags" {
		var bestV, bestSha string
		names := make([]string, 0, len(rf.refs))
		for n := range rf.refs {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, name := range names {
			m := tagRefRe.FindStringSubmatch(name)
			if m == nil {
				continue
			}
			v := semverTagRe.FindStringSubmatch(m[1])
			if v != nil && (bestV == "" || compareVersions(v[1], bestV) > 0) {
				bestV = v[1]
				if p, ok := rf.refs[name+"^{}"]; ok {
					bestSha = p
				} else {
					bestSha = rf.refs[name]
				}
			}
		}
		if bestV == "" {
			return nil, errors.New("no x.y.z tag")
		}
		return r.atCommit(bestSha, false)
	}
	branch := strings.TrimPrefix(channel, "branch:")
	sha, ok := rf.refs["refs/heads/"+branch]
	if !ok {
		return nil, fmt.Errorf("no branch %s", branch)
	}
	return r.atCommit(sha, true)
}

func (r *githubReader) onChannel(channel string) (*listing, error) {
	if channel == "releases" {
		v, err := r.json(r.repoURL+"/releases/tags/catalog", "release.json")
		if err == nil {
			return r.fromCatalog(obj(v))
		}
		if !missingAnswer(err) {
			return nil, err
		}
		list, err := r.releasesList(100)
		if err != nil {
			return nil, err
		}
		return r.fromReleases(list)
	}
	if r.anonymous() {
		rf, err := r.refs()
		if err != nil {
			return nil, err
		}
		return r.fromRefs(channel, rf)
	}
	if channel == "tags" {
		v, err := r.json(r.repoURL+"/tags?per_page=100", "tags.json")
		if err != nil {
			return nil, err
		}
		var bestV, bestSha string
		for _, x := range arr(v) {
			t := obj(x)
			m := semverTagRe.FindStringSubmatch(str(t, "name"))
			if m != nil && t["commit"] != nil && (bestV == "" || compareVersions(m[1], bestV) > 0) {
				bestV, bestSha = m[1], str(obj(t["commit"]), "sha")
			}
		}
		if bestV == "" {
			return nil, errors.New("no x.y.z tag")
		}
		return r.atCommit(bestSha, false)
	}
	branch := strings.TrimPrefix(channel, "branch:")
	u := r.repoURL + "/commits/" + encodeURIComponent(branch)
	g, err := r.counted(u, func() (*got, error) {
		return r.ctx.net.cached(req{url: u, headers: gzipHeaders(r.headers(u, "application/vnd.github.sha", false)), name: "commit.sha", maxBytes: 1024, gunzip: true})
	})
	if err != nil {
		if st := errStatus(err); st == 404 || st == 422 {
			return nil, fmt.Errorf("no branch %s", branch)
		}
		return nil, err
	}
	return r.atCommit(strings.TrimSpace(string(g.data)), true)
}

func (r *githubReader) branchList(page int, names []string) ([]string, bool, error) {
	v, err := r.json(fmt.Sprintf("%s/branches?per_page=100&page=%d", r.repoURL, page), "branches.json")
	if err != nil {
		return nil, false, err
	}
	list := arr(v)
	all := append([]string(nil), names...)
	for _, x := range list {
		if n, ok := obj(x)["name"].(string); ok && channelRe.MatchString("branch:"+n) {
			all = append(all, n)
		}
	}
	if len(list) == 100 && page < probePages {
		return r.branchList(page+1, all)
	}
	return all, len(list) == 100, nil
}

func (r *githubReader) wholeRepo(commit string, onProgress progressFn, wk work) ([]tarFile, error) {
	b := r.ctx.batch
	var w *wholeRepo
	if b != nil {
		w = b.wholeOf(r.at(commit))
		defer w.mu.Unlock()
		if w.files != nil {
			return w.files, nil
		}
		// too big to keep: read at each install's turn, not to fill the memory ahead of it
		if w.tooBig && wk.kind == aheadWork {
			return nil, errAtTurn
		}
	}
	g, err := r.tokenOrNone(func(anon bool) (*got, error) { return r.tarball(commit, onProgress, anon, wk) })
	if err != nil {
		return nil, err
	}
	limit := r.ctx.maxBuildBytes
	if wk.kind == aheadWork {
		limit = wholeRoom()
	}
	members, err := untgz(bytes.NewReader(g.data), limit)
	if errors.Is(err, errUnpacksOver) && limit < r.ctx.maxBuildBytes {
		w.tooBig = true
		return nil, errAtTurn
	}
	if err != nil {
		return nil, err
	}
	var files []tarFile
	var total int64
	for _, m := range members {
		name := m.name[strings.IndexByte(m.name, '/')+1:]
		skip := name == ""
		for _, p := range strings.Split(name, "/") {
			skip = skip || skipName(p)
		}
		if !skip {
			files = append(files, tarFile{name, m.data, m.mode})
			total += int64(len(m.data))
		}
	}
	if w != nil {
		w.tooBig = total > wholeRoom()
		if !w.tooBig {
			// kept on their own: the whole unpacked tarball goes once this read is done
			kept := make([]tarFile, len(files))
			for i, f := range files {
				kept[i] = tarFile{f.name, append([]byte(nil), f.data...), f.mode}
			}
			files = kept
			b.keepWhole(w, files, total)
		}
	}
	return files, nil
}

// at: the repo at commit, as the batch cache names it.
func (r *githubReader) at(commit string) string { return str(r.s, "repo") + " " + commit }

// partFiles: the files under paths at commit, by the commit's tree, read file by file.
func (r *githubReader) partFiles(commit string, paths []string, onProgress progressFn, w work) ([]tarFile, error) {
	b := r.ctx.batch
	key := r.at(commit)
	var t *gitTree
	var terr error
	if b != nil {
		b.mu.Lock()
		f := b.trees[key]
		mine := f == nil
		if mine {
			f = &treeFuture{done: make(chan struct{})}
			b.trees[key] = f
		}
		b.mu.Unlock()
		if mine {
			f.tree, f.err = r.treeAt(commit)
			if fe := asFetchErr(f.err); f.err != nil && fe.status == 0 && !fe.permanent {
				// a connection that failed: the next install asks again
				b.mu.Lock()
				delete(b.trees, key)
				b.mu.Unlock()
			}
			close(f.done)
		}
		<-f.done
		t, terr = f.tree, f.err
	} else {
		t, terr = r.treeAt(commit)
	}
	if terr != nil {
		return nil, terr
	}
	inside := func(rel, p string) bool { return rel == p || strings.HasPrefix(rel, p+"/") }
	var want []treeEntry
	for _, e := range t.entries {
		if e.typ != "blob" || e.mode == "120000" {
			continue
		}
		skip := false
		for _, p := range strings.Split(e.path, "/") {
			skip = skip || skipName(p)
		}
		if skip {
			continue
		}
		for _, p := range paths {
			if inside(e.path, p) {
				want = append(want, e)
				break
			}
		}
	}
	firstThere := false
	for _, e := range want {
		firstThere = firstThere || inside(e.path, paths[0])
	}
	if !firstThere {
		return nil, fmt.Errorf("no %s", paths[0])
	}
	if len(want) > partFilesMax {
		return nil, fmt.Errorf("%d files", len(want))
	}
	var total int64
	for _, e := range want {
		total += int64(e.size)
	}
	gotData := map[int][]byte{}
	share := map[int]int64{}
	var smu sync.Mutex
	for i, e := range want {
		if b != nil {
			if d := b.blob(e.sha); d != nil {
				gotData[i] = d
				share[i] = int64(e.size)
			}
		}
	}
	show := func() {
		if onProgress != nil {
			smu.Lock()
			var n int64
			for _, s := range share {
				n += s
			}
			smu.Unlock()
			onProgress(n, float64(total))
		}
	}
	show()
	var read func(list []int, fresh bool) error
	read = func(list []int, fresh bool) error {
		urls := make([]setFile, len(list))
		for k, i := range list {
			e := want[i]
			sz := int64(e.size)
			urls[k] = setFile{url: r.rawHost + "/" + str(r.s, "repo") + "/" + commit + "/" + encodeRel(e.path), name: path.Base(e.path), maxBytes: sz + 65536 + (sz >> 3)}
		}
		g, err := r.counted(urls[0].url, func() (*got, error) {
			return r.ctx.net.request(req{files: urls, headers: withHeaders(map[string]string{"Accept": "application/octet-stream", "Accept-Encoding": "gzip"}, ua(r.ctx.version)),
				immutable: true, fresh: fresh, work: w, parallel: partParallel, keep: []string{"content-encoding"},
				onFile: func(k int, bytes int64, wire any) {
					w, _ := wire.(float64)
					if w > 0 && k >= 0 && k < len(list) {
						e := want[list[k]]
						frac := float64(bytes) / w
						if frac > 1 {
							frac = 1
						}
						smu.Lock()
						if v := int64(float64(e.size) * frac); v > share[list[k]] {
							share[list[k]] = v
						}
						smu.Unlock()
						show()
					}
				}})
		})
		if err != nil {
			return err
		}
		var again []int
		for k, fg := range g.files {
			i := list[k]
			e := want[i]
			data := fg.data
			if regexp.MustCompile(`(?i)^gzip$`).MatchString(str(fg.headers, "content-encoding")) {
				d, err := gunzipBounded(bytes.NewReader(fg.data), int64(e.size))
				if err != nil {
					data = nil
				} else {
					data = d
				}
			}
			if data != nil && gitBlobID(data) == e.sha {
				gotData[i] = data
				smu.Lock()
				share[i] = int64(e.size)
				smu.Unlock()
				continue
			}
			if fg.resumed && !fresh {
				again = append(again, i)
				continue
			}
			return fmt.Errorf("%s is not the file the tree lists", e.path)
		}
		show()
		if len(again) > 0 {
			return read(again, true)
		}
		return nil
	}
	var missing []int
	for i := range want {
		if _, ok := gotData[i]; !ok {
			missing = append(missing, i)
		}
	}
	inUse := map[string]bool{}
	for _, e := range want {
		inUse[e.sha] = true
	}
	bySize := func(l []int) {
		sort.SliceStable(l, func(a, c int) bool { return want[l[a]].size > want[l[c]].size })
	}
	if b != nil && len(missing) > 0 {
		ids := make([]string, len(missing))
		for k, i := range missing {
			ids[k] = want[i].sha
		}
		mine, others := b.claim(ids)
		var own, theirs []int
		for _, i := range missing {
			f := mine[want[i].sha]
			if f == nil {
				theirs = append(theirs, i)
			} else if f.data = b.blob(want[i].sha); f.data != nil { // read since
				gotData[i], share[i] = f.data, int64(want[i].size)
			} else {
				own = append(own, i)
			}
		}
		err := func() error {
			defer b.settle(mine)
			bySize(own)
			if len(own) > 0 {
				if err := read(own, false); err != nil {
					return err
				}
			}
			for _, i := range own {
				mine[want[i].sha].data = gotData[i]
				b.keep(want[i].sha, gotData[i], inUse)
			}
			return nil
		}()
		if err != nil {
			return nil, err
		}
		// what another install reads now, unless its read fails
		missing = nil
		for _, i := range theirs {
			f := others[want[i].sha]
			select {
			case <-f.done:
			case <-w.stop:
				return nil, errStopped
			}
			if f.data == nil {
				missing = append(missing, i)
				continue
			}
			gotData[i] = f.data
			smu.Lock()
			share[i] = int64(want[i].size)
			smu.Unlock()
		}
		show()
	}
	bySize(missing)
	if len(missing) > 0 {
		if err := read(missing, false); err != nil {
			return nil, err
		}
	}
	out := make([]tarFile, len(want))
	for i, e := range want {
		if b != nil {
			b.keep(e.sha, gotData[i], inUse)
		}
		mode := 0o644
		if e.mode == "100755" {
			mode = 0o755
		}
		out[i] = tarFile{e.path, gotData[i], mode}
	}
	return out, nil
}

// probe: what the repo can be added on.
func (r *githubReader) probe() (O, error) {
	v, err := r.json(r.repoURL, "repo.json")
	if err != nil {
		if refusedErr(err) {
			return nil, authError(err.Error())
		}
		return nil, err
	}
	repo := obj(v)
	var wg sync.WaitGroup
	var releases, tags []any
	var names []string
	var more bool
	var e1, e2, e3 error
	wg.Add(3)
	go func() {
		defer wg.Done()
		e1 = safeCall("probe releases", func() (e error) { releases, e = r.releasesList(1); return })
	}()
	go func() {
		defer wg.Done()
		e2 = safeCall("probe tags", func() error {
			tv, e := r.json(r.repoURL+"/tags?per_page=100", "tags.json")
			tags = arr(tv)
			return e
		})
	}()
	go func() {
		defer wg.Done()
		e3 = safeCall("probe branches", func() (e error) { names, more, e = r.branchList(1, nil); return })
	}()
	wg.Wait()
	for _, e := range []error{e1, e2, e3} {
		if e != nil {
			return nil, e
		}
	}
	def := ""
	if d, ok := repo["default_branch"].(string); ok && channelRe.MatchString("branch:"+d) {
		def = d
	}
	name := str(r.s, "repo")
	if sourceRepoRe.MatchString(str(repo, "full_name")) {
		name = str(repo, "full_name")
	}
	hasTag := false
	for _, x := range tags {
		hasTag = hasTag || semverTagRe.MatchString(str(obj(x), "name"))
	}
	br := orderBranches(names, def)
	brAny := make([]any, len(br))
	for i, x := range br {
		brAny[i] = x
	}
	return O{"name": name, "releases": len(releases) > 0, "tags": hasTag, "defaultBranch": nilIfEmpty(def), "branches": brAny, "more": more}, nil
}

func (r *githubReader) viaAPI() (*listing, error) {
	v, err := r.json(r.repoURL, "repo.json")
	if err != nil {
		if refusedErr(err) {
			return nil, authError(err.Error())
		}
		return nil, err
	}
	repo := obj(v)
	branch := "branch:" + orStr(str(repo, "default_branch"), "main")
	done := func(l *listing, channel string) *listing {
		l.Channel = channel
		l.Public = repo["private"] == false
		return l
	}
	if ch := str(r.s, "channel"); ch != "" {
		channel := ch
		if ch == "branch" {
			channel = branch
		}
		l, err := r.onChannel(channel)
		if err != nil {
			return nil, err
		}
		return done(l, channel), nil
	}
	rv, err := r.json(r.repoURL+"/releases/tags/catalog", "release.json")
	if err == nil {
		l, err := r.fromCatalog(obj(rv))
		if err != nil {
			return nil, err
		}
		return done(l, "releases"), nil
	}
	if !missingAnswer(err) {
		return nil, err
	}
	list, err := r.releasesList(100)
	if err != nil {
		return nil, err
	}
	if len(list) > 0 {
		l, err := r.fromReleases(list)
		if err != nil {
			return nil, err
		}
		return done(l, "releases"), nil
	}
	l, err := r.onChannel(branch)
	if err != nil {
		return nil, err
	}
	return done(l, branch), nil
}

func (r *githubReader) catalog([]string) (*listing, error) {
	if !r.anonymous() {
		l, err := r.viaAPI()
		if err != nil {
			if fe := asFetchErr(err); !fe.auth && tokenRefused(err) {
				return nil, authError(err.Error())
			}
			return nil, err
		}
		return l, nil
	}
	ch := str(r.s, "channel")
	if ch == "" || ch == "releases" {
		l, err := r.webCatalog()
		if err != nil {
			return nil, err
		}
		if l != nil {
			l.Channel, l.Public = "releases", true
			return l, nil
		}
		return r.viaAPI()
	}
	rf, err := r.refs()
	if err != nil {
		if refusedErr(err) {
			return r.viaAPI()
		}
		return nil, err
	}
	channel := ch
	if ch == "branch" {
		head := "main"
		if strings.HasPrefix(rf.head, "refs/heads/") {
			head = strings.TrimPrefix(rf.head, "refs/heads/")
		}
		channel = "branch:" + head
	}
	l, err := r.fromRefs(channel, rf)
	if err != nil {
		return nil, err
	}
	l.Channel, l.Public = channel, true
	return l, nil
}

func (r *githubReader) artifact(entry O, onProgress progressFn, opts artOpts) (*got, error) {
	a := obj(entry["artifact"])
	size, _ := num(a, "size")
	if u, err := url.Parse(str(a, "url")); err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, errors.New("the catalog has no valid download link for this app")
	}
	return r.tokenOrNone(func(anon bool) (*got, error) {
		return r.raw(str(a, "url"), str(a, "name"), int64(size), onProgress, anon, false, opts)
	})
}

func (r *githubReader) icon(entry O) ([]byte, error) {
	ref := str(obj(entry["icon"]), "ref")
	if strings.HasPrefix(ref, "https://") {
		g, err := r.tokenOrNone(func(anon bool) (*got, error) { return r.raw(ref, "icon.png", iconBytes, nil, anon, false, artOpts{}) })
		if err != nil {
			return nil, err
		}
		return g.data, nil
	}
	commit := str(entry, "commit")
	if commit != "" && safeRel(ref) {
		return iconOf(entry, func(rel string, max int64) ([]byte, error) {
			if !safeRel(rel) {
				return nil, errors.New("an icon path stays inside the repo")
			}
			g, err := r.tokenOrNone(func(anon bool) (*got, error) { return r.fileAt(commit, rel, max, anon) })
			if err != nil {
				return nil, err
			}
			return g.data, nil
		})
	}
	return nil, errors.New("an icon is a release asset, an https url or a file of the repo tree")
}

func (r *githubReader) files(commit string, onProgress progressFn, under string, paths []string, w work) ([]tarFile, bool, error) {
	whole := func() ([]tarFile, bool, error) {
		fs, err := r.wholeRepo(commit, onProgress, w)
		if err != nil {
			return nil, false, err
		}
		if under == "" {
			return fs, false, nil
		}
		var out []tarFile
		for _, f := range fs {
			if strings.HasPrefix(f.name, under+"/") {
				out = append(out, f)
			}
		}
		return out, false, nil
	}
	if paths == nil {
		return whole()
	}
	fs, err := r.partFiles(commit, paths, onProgress, w)
	if errors.Is(err, errStopped) || errors.Is(err, errNoRoom) || errors.Is(err, errAtTurn) {
		return nil, false, err
	}
	if err != nil {
		r.ctx.log(fmt.Sprintf("source %s: %s at %s: the whole repo (%s)", str(r.s, "id"), paths[0], commit[:7], err.Error()))
		return whole()
	}
	return fs, true, nil
}

// newReader: a reader for a stored source or a USB folder.
func newReader(s O, ctx *sourceCtx) reader {
	switch str(s, "type") {
	case "github":
		return newGithubReader(s, ctx)
	case "https":
		return &httpsReader{s: s, ctx: ctx}
	case "usb":
		if truthy(s["loose"]) {
			root := str(s, "root")
			return &looseReader{&folderReader{root: root, ctx: ctx}}
		}
		return &folderReader{root: str(s, "root"), ctx: ctx}
	}
	return &folderReader{root: str(s, "path"), ctx: ctx}
}
