package main

// The updater's tokens (README.md, "Tokens"): GitHub tokens of their own,
// not of a source. credentials/tokens.json (root, 0600) lists what is
// known of each:
//
//	[{ "id": "3f9a01c2", "kind": "github", "label": "someone",
//	   "login": "someone", "scopes": "repo" | null, "addedAt": 0,
//	   "expiresAt": null, "checkedAt": 0, "rejected": false,
//	   "device": true, "refreshToken": "…", "refreshExpiresAt": 0 }]
//
// and credentials/token-<id> (root, 0600) holds each one's text. The deploy
// tool writes both too, so the files are what counts: a token-<id> file is
// a token whether or not tokens.json names it yet, an entry without its
// file is none, and tokens.json is read again before every change. scan()
// notices either changing, including a change made by someone else just
// before one of the updater's own.
//
// Per-source files of earlier versions (credentials/<source id>, with
// <source id>.json) are converted into tokens, one per distinct text;
// removeLegacy() removes them once this version is kept.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var (
	tokenIDRe    = regexp.MustCompile(`^[0-9a-f]{8}$`)
	tokenCharsRe = regexp.MustCompile(`^[\x21-\x7e]+$`)
	tokenFileRe  = regexp.MustCompile(`^token-([0-9a-f]{8})$`)
	tokenFields  = []string{"label", "login", "scopes", "addedAt", "expiresAt", "checkedAt", "rejected", "device", "refreshToken", "refreshExpiresAt"}
)

type tokens struct {
	dir      string
	key      string
	external bool
	list     []O
	retire   map[string]bool
}

// tokenRe: a token's text: 1 to 1024 printable characters without spaces.
var tokenRe = tokenText{}

type tokenText struct{}

func (tokenText) MatchString(s string) bool {
	return len(s) >= 1 && len(s) <= 1024 && tokenCharsRe.MatchString(s)
}

func newTokens(dir string) *tokens {
	t := &tokens{dir: dir, key: "\x00none"}
	t.scan()
	return t
}

func (t *tokens) file(id string) string { return filepath.Join(t.dir, "token-"+id) }

func readText(file string) string {
	b, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// read: tokens.json's entries whose file is there, then the files it does not name yet.
func (t *tokens) read() []O {
	var doc []any
	if v, err := readJSONFile(filepath.Join(t.dir, "tokens.json")); err == nil {
		doc = arr(v)
	}
	var files []string
	for _, n := range listDir(t.dir) {
		if m := tokenFileRe.FindStringSubmatch(n); m != nil {
			files = append(files, m[1])
		}
	}
	seen := map[string]bool{}
	var out []O
	for _, x := range doc {
		e := obj(x)
		id := str(e, "id")
		if e == nil || !tokenIDRe.MatchString(id) || !contains(files, id) || seen[id] {
			continue
		}
		seen[id] = true
		tk := O{"id": id, "kind": "github"}
		for _, k := range tokenFields {
			tk[k] = e[k]
		}
		out = append(out, tk)
	}
	for _, id := range files {
		if seen[id] {
			continue
		}
		tk := O{"id": id, "kind": "github"}
		for _, k := range tokenFields {
			tk[k] = nil
		}
		if st, err := os.Stat(t.file(id)); err == nil {
			tk["addedAt"] = float64(fileMs(st.ModTime()))
		}
		out = append(out, tk)
	}
	return out
}

func (t *tokens) diskKey() string {
	var parts []string
	for _, n := range listDir(t.dir) {
		if n == "tokens.json" || tokenFileRe.MatchString(n) {
			m := "-"
			if st, err := os.Stat(filepath.Join(t.dir, n)); err == nil {
				m = fmt.Sprintf("%d:%d", fileMs(st.ModTime()), st.Size())
			}
			parts = append(parts, n+"@"+m)
		}
	}
	return strings.Join(parts, "\n")
}

// scan: the list read again when the files changed since the last scan, by someone else; true when they did.
func (t *tokens) scan() bool {
	key := t.diskKey()
	if key == t.key && !t.external {
		return false
	}
	t.key = key
	t.external = false
	t.list = t.read()
	return true
}

func (t *tokens) noteExternal() {
	if t.diskKey() != t.key {
		t.external = true
	}
}

func (t *tokens) settle() {
	t.key = t.diskKey()
	t.list = t.read()
}

func (t *tokens) all() []O { return t.list }

func (t *tokens) get(id string) O {
	for _, x := range t.list {
		if x["id"] == id {
			return x
		}
	}
	return nil
}

func (t *tokens) text(id string) string {
	if !tokenIDRe.MatchString(id) {
		return ""
	}
	return readText(t.file(id))
}

func (t *tokens) byText(text string) O {
	for _, x := range t.list {
		if t.text(str(x, "id")) == text {
			return x
		}
	}
	return nil
}

func (t *tokens) save(list []O) error {
	out := make([]O, 0, len(list))
	for _, x := range list {
		e := O{"id": x["id"], "kind": "github"}
		for _, k := range tokenFields {
			if v, ok := x[k]; ok && v != nil {
				e[k] = v
			}
		}
		out = append(out, e)
	}
	err := writePrivate(filepath.Join(t.dir, "tokens.json"), []byte(toJSONIndent(out, 2)+"\n"), true)
	t.settle()
	return err
}

// add: stores text as a token, or merges fields into the one with that text.
func (t *tokens) add(text string, fields O) (string, bool, error) {
	if !tokenRe.MatchString(text) {
		return "", false, errors.New("a token is 1 to 1024 printable characters without spaces")
	}
	if err := mkdirPrivate(t.dir); err != nil {
		return "", false, err
	}
	if err := os.Chmod(t.dir, 0o700); err != nil {
		return "", false, err
	}
	t.noteExternal()
	t.list = t.read()
	if have := t.byText(text); have != nil {
		return str(have, "id"), false, t.update(str(have, "id"), fields)
	}
	var id string
	for {
		id = randHex(4)
		if !lexists(t.file(id)) {
			break
		}
	}
	if err := writePrivate(t.file(id), []byte(text+"\n"), true); err != nil {
		return "", false, err
	}
	var list []O
	for _, x := range t.read() {
		if x["id"] != id {
			list = append(list, x)
		}
	}
	list = append(list, assign(O{"id": id, "kind": "github", "addedAt": nowMs()}, fields))
	return id, true, t.save(list)
}

func (t *tokens) update(id string, fields O) error {
	t.noteExternal()
	return t.merge(id, fields)
}

// setText: a token renewed: the new text under the same id.
func (t *tokens) setText(id, text string, fields O) error {
	t.noteExternal()
	if err := writePrivate(t.file(id), []byte(text+"\n"), true); err != nil {
		return err
	}
	return t.merge(id, fields)
}

func (t *tokens) merge(id string, fields O) error {
	list := t.read()
	for _, x := range list {
		if x["id"] == id {
			assign(x, fields)
			return t.save(list)
		}
	}
	return nil
}

func (t *tokens) remove(id string) error {
	t.noteExternal()
	os.Remove(t.file(id))
	var list []O
	for _, x := range t.read() {
		if x["id"] != id {
			list = append(list, x)
		}
	}
	return t.save(list)
}

type legacyToken struct {
	source, file, text string
}

func (t *tokens) legacy() []legacyToken {
	var out []legacyToken
	for _, n := range listDir(t.dir) {
		if !idRe.MatchString(n) || n == "tokens.json" || strings.HasPrefix(n, "token-") {
			continue
		}
		l := legacyToken{source: n, file: filepath.Join(t.dir, n), text: readText(filepath.Join(t.dir, n))}
		if l.text != "" {
			out = append(out, l)
		}
	}
	return out
}

// convert: each distinct text of a GitHub source's per-source file becomes a token: { <source id>: <token id> }.
func (t *tokens) convert(stored []O, log func(string)) map[string]string {
	out := map[string]string{}
	t.retire = map[string]bool{}
	for _, l := range t.legacy() {
		var def O
		for _, s := range stored {
			if s["id"] == l.source {
				def = s
			}
		}
		m, err := readJSONObj(l.file + ".json")
		if err != nil && !os.IsNotExist(err) {
			log(fmt.Sprintf("tokens: could not read metadata for %s: %s", l.source, err))
			// A temporary read error may hide refresh data. With malformed JSON
			// only a configured GitHub source identifies the token as GitHub's.
			var pathErr *os.PathError
			if errors.As(err, &pathErr) || def == nil {
				continue
			}
		}
		kind := str(m, "kind")
		if (def != nil && def["type"] != "github") || (def == nil && kind != "" && kind != "github") {
			t.retire[l.source] = true
			continue
		}
		fields := O{}
		if truthy(m["login"]) {
			fields["login"], fields["label"] = m["login"], m["login"]
		}
		if truthy(m["expiresAt"]) {
			assign(fields, O{"expiresAt": m["expiresAt"], "refreshToken": orNull(m["refreshToken"]),
				"refreshExpiresAt": orNull(m["refreshExpiresAt"]), "device": truthy(m["refreshToken"])})
		}
		id, added, err := t.add(l.text, fields)
		if err != nil {
			log(fmt.Sprintf("tokens: could not convert %s: %s", l.source, err))
			continue
		}
		t.retire[l.source] = true
		out[l.source] = id
		if added {
			log(fmt.Sprintf("tokens: %s's token is token %s", l.source, id))
		} else {
			log(fmt.Sprintf("tokens: %s's token is the same as token %s", l.source, id))
		}
	}
	return out
}

// removeLegacy: the per-source files, once their tokens are stored.
func (t *tokens) removeLegacy(log func(string)) {
	for _, l := range t.legacy() {
		if !t.retire[l.source] {
			continue
		}
		os.Remove(l.file)
		os.Remove(l.file + ".json")
		log(fmt.Sprintf("tokens: removed %s's own token file", l.source))
	}
}
