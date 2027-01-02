package main

// The updater's sources (README.md, "Sources"): the stored list
// (sources.json), the USB media mounted now, and for each one how to read
// its components and fetch one of them.
//
// A source reads as one of these layouts:
//   - catalog   a published catalog.json (release/README.md): a GitHub
//     release `catalog`, an https URL, or catalog.json in a folder;
//   - repo      mgu-repo.json at a repo's or folder's root, naming component
//     folders; a component is packed from its folder on install (an app as a
//     source package, a tool as a tool kit);
//   - releases  a GitHub repo with neither: its releases' assets named
//     <id>@<x.y.z>.tgz or .mgu, the newest version of each id;
//   - loose     a USB stick's oap/ folder of packages under any name (the
//     community App Manager's), each read for its own package.json;
//   - index     an https URL serving IterioDev's App Manager index (version
//     2 lists each package as it is; version 1 has each package downloaded
//     once, kept by its sha256, and read like a loose one).
//
// Network reads go through the fetcher, as the fetch uid. A GitHub source is
// read with the token the updater picked for it, which goes to the API host
// only, and the fetch child drops on a redirect; an https source is read
// without one, with its codes in an MGU-Codes header to its catalog's own
// host only. Folders (a `file` source, a USB stick) are read without
// following links, regular files only, every size bounded, never written.

import (
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/net/idna"
)

var (
	sourceRepoRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$`)
	packageRe    = regexp.MustCompile(`^([a-z0-9][a-z0-9_-]{0,63})@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.(tgz|mgu)$`)
	channelRe    = regexp.MustCompile(`^(releases|tags|branch|branch:[A-Za-z0-9._][A-Za-z0-9._/-]{0,199})$`)
	httpsURLRe   = regexp.MustCompile(`^https://[^/\s]+/\S*$`)
	gitIDRe      = regexp.MustCompile(`^[0-9a-f]{40}$`)
)

const (
	smallBytes       = 1 << 20
	iconBytes        = 128 << 10
	partFilesMax     = 400
	partParallel     = 6
	manifestParallel = 6
	batchBytes       = 32 << 20
	wholeBytes       = 64 << 20
	diskBlobBytes    = 160 << 20
	walkFiles        = 20000
)

var serviceKinds = []string{"renderer", "tether"}

// packMtime: packed components carry one fixed mtime: the same tree gives the same bytes.
const packMtime = 1792281600 // 2026-10-18

func authError(msg string) *fetchErr { return &fetchErr{msg: msg, auth: true} }

/* ---- sources.json ---- */

// blockedHosts: catalog hosts no https source may read, each with its subdomains.
var blockedHosts = []string{"mgu-store.com"}

// blockedHost: the blocked host an https source's URL is on, or "".
func blockedHost(def O) string {
	if str(def, "type") != "https" {
		return ""
	}
	p, err := url.Parse(str(def, "url"))
	if err != nil {
		return ""
	}
	// the name the fetcher dials: net/http maps a host to ASCII this way, and
	// dials it unmapped when the mapping fails
	host := p.Hostname()
	if a, err := idna.Lookup.ToASCII(host); err == nil {
		host = a
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	for _, b := range blockedHosts {
		if host == b || strings.HasSuffix(host, "."+b) {
			return b
		}
	}
	return ""
}

// checkStored: one stored source, or the reason it is unusable.
func checkStored(s O) (O, error) {
	t := str(s, "type")
	if s == nil || !isID(s["id"]) || !contains([]string{"github", "https", "file"}, t) {
		id := "undefined"
		if s != nil {
			id = jsStr(s["id"])
		}
		return nil, fmt.Errorf("source %s: needs an id and a type github, https or file", id)
	}
	id := str(s, "id")
	if t == "github" && !sourceRepoRe.MatchString(str(s, "repo")) {
		return nil, fmt.Errorf("source %s: repo must be <owner>/<repo>", id)
	}
	if ch, ok := s["channel"]; ok && !(t == "github" && isStr(ch) && channelRe.MatchString(ch.(string))) {
		return nil, fmt.Errorf("source %s: channel must be releases, tags, branch or branch:<name>, for a github source", id)
	}
	if t == "https" && !httpsURLRe.MatchString(str(s, "url")) {
		return nil, fmt.Errorf("source %s: url must be https://", id)
	}
	if t == "file" && !(isStr(s["path"]) && filepath.IsAbs(str(s, "path"))) {
		return nil, fmt.Errorf("source %s: path must be an absolute folder", id)
	}
	out := O{"id": id, "type": t}
	for _, k := range []string{"repo", "channel", "url", "path"} {
		if v, ok := s[k]; ok {
			out[k] = v
		}
	}
	if n := str(s, "name"); n != "" && sourceNameRe.MatchString(n) {
		out["name"] = n
	}
	if truthy(s["builtin"]) {
		out["builtin"] = true
	}
	return out, nil
}

// loadSources: the stored sources, in order; nil (no error) when sources.json does not exist.
func loadSources(file string) ([]O, error) {
	if !exists(file) {
		return nil, nil
	}
	v, err := readJSONFile(file)
	if err != nil {
		return nil, fmt.Errorf("Unexpected token in JSON (%s)", err.Error())
	}
	doc := obj(v)
	schema, _ := num(doc, "schema")
	list, ok := doc["sources"].([]any)
	if doc == nil || schema != 1 || !ok {
		return nil, fmt.Errorf("%s: schema is not 1", file)
	}
	seen := map[string]bool{}
	var out []O
	for _, x := range list {
		s, err := checkStored(obj(x))
		if err != nil {
			return nil, err
		}
		if !seen[str(s, "id")] {
			seen[str(s, "id")] = true
			out = append(out, s)
		}
	}
	return out, nil
}

// saveSources: the stored sources, written root-only.
func saveSources(file string, list []O) error {
	if err := mkdirPrivate(filepath.Dir(file)); err != nil {
		return err
	}
	out := make([]O, 0, len(list))
	for _, s := range list {
		c, err := checkStored(s)
		if err != nil {
			return err
		}
		out = append(out, c)
	}
	return writePrivate(file, []byte(storedJSON(out)+"\n"), true)
}

// storedJSON: the sources file in its fields' order (id, type, repo, channel, url, path, name, builtin).
func storedJSON(list []O) string {
	var b strings.Builder
	b.WriteString("{\n  \"schema\": 1,\n  \"sources\": [")
	for i, s := range list {
		if i > 0 {
			b.WriteString(",")
		}
		b.WriteString("\n    {")
		first := true
		for _, k := range []string{"id", "type", "repo", "channel", "url", "path", "name", "builtin"} {
			v, ok := s[k]
			if !ok {
				continue
			}
			if !first {
				b.WriteString(",")
			}
			first = false
			fmt.Fprintf(&b, "\n      %s: %s", toJSON(k), toJSON(v))
		}
		b.WriteString("\n    }")
	}
	if len(list) > 0 {
		b.WriteString("\n  ")
	}
	b.WriteString("]\n}")
	return b.String()
}

func sourceLabel(s O) string {
	switch str(s, "type") {
	case "github":
		return str(s, "repo")
	case "https":
		return str(s, "url")
	case "file":
		return str(s, "path")
	}
	return str(s, "label")
}

/* ---- folders ---- */

func safeRel(p any) bool {
	s, ok := p.(string)
	if !ok || s == "" || s[0] == '/' || strings.Contains(s, "\\") {
		return false
	}
	for _, x := range strings.Split(s, "/") {
		if x == ".." || x == "." || x == "" {
			return false
		}
	}
	return true
}

// safePath: rel under root, each folder on the way a folder, not a link.
func safePath(root, rel string) (string, error) {
	var parts []string
	for _, p := range strings.Split(rel, "/") {
		if p != "" {
			parts = append(parts, p)
		}
	}
	for _, p := range parts {
		if p == ".." || p == "." {
			return "", fmt.Errorf("%s: not a path inside the source", rel)
		}
	}
	if strings.HasPrefix(rel, "/") || strings.Contains(rel, "\\") {
		return "", fmt.Errorf("%s: not a path inside the source", rel)
	}
	at := root
	dirs := []string{""}
	if len(parts) > 1 {
		dirs = append(dirs, parts[:len(parts)-1]...)
	}
	for _, p := range dirs {
		if p != "" {
			at = filepath.Join(at, p)
		}
		st, err := os.Lstat(at)
		if err != nil {
			return "", err
		}
		if !st.IsDir() {
			r, _ := filepath.Rel(root, at)
			if r == "" {
				r = "."
			}
			return "", fmt.Errorf("%s: not a folder", r)
		}
	}
	return filepath.Join(append([]string{root}, parts...)...), nil
}

func isNotExist(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT)
}

// readInside: a regular file inside root, at most max bytes, read without following a link.
func readInside(root, rel string, max int64) ([]byte, error) {
	file, err := safePath(root, rel)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer closeRead(f)
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s: not a file", rel)
	}
	if st.Size() > max {
		return nil, &fetchErr{msg: fmt.Sprintf("%s: more than %d bytes", rel, max), tooBig: true}
	}
	buf := make([]byte, st.Size())
	if _, err := io.ReadFull(f, buf); err != nil {
		return nil, fmt.Errorf("%s: %w", rel, err)
	}
	return buf, nil
}

func isFileInside(root, rel string) bool {
	p, err := safePath(root, rel)
	if err != nil {
		return false
	}
	st, err := os.Lstat(p)
	return err == nil && st.Mode().IsRegular()
}

func skipName(name string) bool {
	return name == ".git" || name == ".DS_Store" || strings.HasPrefix(name, "._")
}

// walkInside: the regular files under root/rel, named relative to rel;
// links left out, at most maxBytes and walkFiles files in all.
func walkInside(root, rel string, maxBytes int64) ([]tarFile, error) {
	var out []tarFile
	var total int64
	base, err := safePath(root, rel)
	if err != nil {
		return nil, err
	}
	st, err := os.Lstat(base)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("%s: not a folder", rel)
	}
	var walk func(dir, prefix string) error
	walk = func(dir, prefix string) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			name := entry.Name()
			if skipName(name) {
				continue
			}
			st, err := os.Lstat(filepath.Join(dir, name))
			if err != nil {
				return err
			}
			relName := name
			if prefix != "" {
				relName = prefix + "/" + name
			}
			if st.IsDir() {
				if err := walk(filepath.Join(dir, name), relName); err != nil {
					return err
				}
			} else if st.Mode().IsRegular() {
				total += st.Size()
				if total > maxBytes || len(out) >= walkFiles {
					filesHit := total <= maxBytes
					what := fmt.Sprintf("%d bytes", maxBytes)
					if filesHit {
						what = fmt.Sprintf("%d files", walkFiles)
					}
					where := "the source folder"
					if rel != "" {
						where = "the folder " + rel
					}
					return &fetchErr{msg: fmt.Sprintf("%s holds more than %s", where, what), tooBig: true, files: filesHit}
				}
				data, err := readInside(root, path.Join(rel, relName), st.Size())
				if err != nil {
					return err
				}
				if int64(len(data)) != st.Size() {
					return fmt.Errorf("%s: size changed while packing", relName)
				}
				out = append(out, tarFile{name: relName, data: data, mode: int(st.Mode().Perm())})
			}
		}
		return nil
	}
	if err := walk(base, ""); err != nil {
		return nil, err
	}
	return out, nil
}

/* ---- USB media ---- */

var mountEscRe = regexp.MustCompile(`\\([0-7]{3})`)

func unescapeMount(s string) string {
	return mountEscRe.ReplaceAllStringFunc(s, func(m string) string {
		n, _ := strconv.ParseInt(m[1:], 8, 32)
		return string(rune(n))
	})
}

// mountPoints: the mount points under one of roots.
func mountPoints(mountsFile string, roots []string) []string {
	var out []string
	for _, line := range fileLines(mountsFile) {
		f := strings.Split(line, " ")
		if len(f) < 3 {
			continue
		}
		mp := unescapeMount(f[1])
		for _, r := range roots {
			if filepath.Dir(mp) == strings.TrimRight(r, "/") && !contains(out, mp) {
				out = append(out, mp)
				break
			}
		}
	}
	sort.Strings(out)
	return out
}

var looseRe = regexp.MustCompile(`(?i)^[^.].*\.(tgz|tar\.gz|mgu)$`)

// usbSources: the folders on the mounted media that are sources.
func usbSources(mountsFile string, roots []string) []O {
	var out []O
	for _, mp := range mountPoints(mountsFile, roots) {
		label := filepath.Base(mp)
		isSource := func(rel string) bool {
			c, m := "catalog.json", "mgu-repo.json"
			if rel != "" {
				c, m = rel+"/"+c, rel+"/"+m
			}
			return isFileInside(mp, c) || isFileInside(mp, m)
		}
		add := func(rel string, loose bool) {
			s := O{"id": "usb:" + label, "label": label, "root": mp}
			if rel != "" {
				s = O{"id": "usb:" + label + "/" + rel, "label": label + "/" + rel, "root": filepath.Join(mp, rel)}
			}
			if loose {
				s["loose"] = true
			}
			out = append(out, s)
		}
		isDir := func(rel string) bool {
			st, err := os.Lstat(filepath.Join(mp, rel))
			return err == nil && st.IsDir()
		}
		if isSource("") {
			add("", false)
		}
		if isSource("mgu-repo") {
			add("mgu-repo", false)
		}
		if isDir("mgu-repo") {
			names := listDir(filepath.Join(mp, "mgu-repo"))
			if len(names) > 64 {
				names = names[:64]
			}
			for _, name := range names {
				if !skipName(name) && isSource("mgu-repo/"+name) {
					add("mgu-repo/"+name, false)
				}
			}
		}
		if isDir("oap") {
			for _, n := range listDir(filepath.Join(mp, "oap")) {
				if looseRe.MatchString(n) && isFileInside(mp, "oap/"+n) {
					add("oap", true)
					break
				}
			}
		}
	}
	return out
}
