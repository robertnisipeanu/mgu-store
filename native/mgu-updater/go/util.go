package main

// Helpers the daemon's parts share: JSON values as the files and the
// socket carry them, files written whole, small file reads.

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// O is a JSON object as read (catalog entries, state files): fields the
// updater does not know stay as they are.
type O = map[string]any

func str(o O, k string) string {
	if s, ok := o[k].(string); ok {
		return s
	}
	return ""
}

func isStr(v any) bool {
	_, ok := v.(string)
	return ok
}

func num(o O, k string) (float64, bool) {
	f, ok := o[k].(float64)
	return f, ok
}

// truthy: JavaScript's truthiness of a JSON value.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case float64:
		return x != 0
	case string:
		return x != ""
	default:
		return true
	}
}

func obj(v any) O {
	if o, ok := v.(map[string]any); ok {
		return o
	}
	return nil
}

// arr: v as a list: a JSON array, or a list of objects or strings built here.
func arr(v any) []any {
	switch a := v.(type) {
	case []any:
		return a
	case []O:
		out := make([]any, len(a))
		for i, x := range a {
			out[i] = x
		}
		return out
	case []string:
		out := make([]any, len(a))
		for i, x := range a {
			out[i] = x
		}
		return out
	}
	return nil
}

func strList(v any) []string {
	var out []string
	for _, x := range arr(v) {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

// clone: a deep copy of a JSON value.
func clone(v any) any {
	switch x := v.(type) {
	case map[string]any:
		o := make(map[string]any, len(x))
		for k, e := range x {
			o[k] = clone(e)
		}
		return o
	case []any:
		a := make([]any, len(x))
		for i, e := range x {
			a[i] = clone(e)
		}
		return a
	default:
		return v
	}
}

func cloneO(o O) O {
	if o == nil {
		return nil
	}
	return clone(o).(map[string]any)
}

// assign: Object.assign(dst, srcs...).
func assign(dst O, srcs ...O) O {
	for _, s := range srcs {
		for k, v := range s {
			dst[k] = v
		}
	}
	return dst
}

// merged: Object.assign({}, srcs...).
func merged(srcs ...O) O {
	return assign(O{}, srcs...)
}

// publishMs: a version's publish time as Unix milliseconds (a catalog's
// publishedAt, a release's published_at and the like). Accepts RFC3339
// text, numeric text or a number (seconds before 2001-09, milliseconds
// after); nil when it names no time.
func publishMs(v any) any {
	switch x := v.(type) {
	case string:
		if x == "" {
			return nil
		}
		if t, err := time.Parse(time.RFC3339, x); err == nil {
			return float64(t.UnixMilli())
		}
		if f, err := strconv.ParseFloat(x, 64); err == nil && f > 0 && !math.IsInf(f, 0) && !math.IsNaN(f) {
			if f < 1e11 {
				return f * 1000
			}
			return f
		}
	case float64:
		if x > 0 && !math.IsInf(x, 0) && !math.IsNaN(x) {
			if x < 1e11 {
				return x * 1000
			}
			return x
		}
	case int:
		if x > 0 {
			return publishMs(float64(x))
		}
	case int64:
		if x > 0 {
			return publishMs(float64(x))
		}
	}
	return nil
}

// toJSON: JSON.stringify of v (no HTML escaping, as JavaScript writes it).
func toJSON(v any) string { return encodeJSON(v, "") }

// toJSONIndent: JSON.stringify(v, null, n).
func toJSONIndent(v any, n int) string { return encodeJSON(v, strings.Repeat(" ", n)) }

// encodeJSON: v as JSON; a number that is not finite is null, as
// JavaScript writes it. A value JSON cannot hold is a fault of the caller.
func encodeJSON(v any, indent string) string {
	enc := func(v any) (string, error) {
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false)
		e.SetIndent("", indent)
		err := e.Encode(v)
		return strings.TrimSuffix(b.String(), "\n"), err
	}
	s, err := enc(v)
	if err != nil {
		if s, err = enc(finite(v)); err != nil {
			panic("JSON: " + err.Error())
		}
	}
	return s
}

// finite: v with every number that is not finite as null.
func finite(v any) any {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil
		}
	case O:
		out := O{}
		for k, e := range x {
			out[k] = finite(e)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = finite(e)
		}
		return out
	case []O:
		out := make([]any, len(x))
		for i, e := range x {
			out[i] = finite(e)
		}
		return out
	}
	return v
}

// closeWritten: f closed; err, else the close's error (a write the disk refused at the end).
func closeWritten(f *os.File, err error) error {
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// closeRead: a file or stream only read closed; nothing follows from its failure.
func closeRead(c interface{ Close() error }) { _ = c.Close() }

func parseJSON(b []byte) (any, error) {
	var v any
	d := json.NewDecoder(bytes.NewReader(b))
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	if d.More() {
		return nil, errors.New("trailing data")
	}
	return v, nil
}

func readJSONFile(file string) (any, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	return parseJSON(b)
}

func readJSONObj(file string) (O, error) {
	v, err := readJSONFile(file)
	if err != nil {
		return nil, err
	}
	if o := obj(v); o != nil {
		return o, nil
	}
	return nil, errors.New("not an object")
}

func sha256hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func randHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func nowMs() float64 { return float64(time.Now().UnixMilli()) }

// mkdirp: dir with mode, and any missing parents 0755.
func mkdirp(dir string, mode os.FileMode) error {
	if _, err := os.Stat(dir); err == nil {
		return nil
	}
	if err := mkdirp(filepath.Dir(dir), 0o755); err != nil {
		return err
	}
	if err := os.Mkdir(dir, mode); err != nil && !os.IsExist(err) {
		return err
	}
	return os.Chmod(dir, mode)
}

// mkdirPrivate: dir and its missing parents, 0700.
func mkdirPrivate(dir string) error {
	if _, err := os.Stat(dir); err == nil {
		return nil
	}
	if err := mkdirPrivate(filepath.Dir(dir)); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	return os.Chmod(dir, 0o700)
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func lexists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

func sameContent(file string, data []byte) bool {
	b, err := os.ReadFile(file)
	return err == nil && bytes.Equal(b, data)
}

// writeAtomic: file replaced by rename; one that holds text already is left as it is.
func writeAtomic(file, text string) error {
	if sameContent(file, []byte(text)) {
		return nil
	}
	if err := os.WriteFile(file+".tmp", []byte(text), 0o644); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// writeDurable: writeAtomic, on disk before it returns: the file and its folder synced.
func writeDurable(file, text string) error {
	if sameContent(file, []byte(text)) {
		return nil
	}
	tmp := file + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	_, err = f.WriteString(text)
	if err == nil {
		err = f.Sync()
	}
	if err := closeWritten(f, err); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		return err
	}
	// the rename on disk: a folder that cannot be synced leaves the file written all the same
	if d, err := os.Open(filepath.Dir(file)); err == nil {
		_ = d.Sync()
		closeRead(d)
	}
	return nil
}

// writePrivate: a root-only file by rename; sync false skips fsync (cache
// entries checked on read).
func writePrivate(file string, data []byte, sync bool) error {
	if sameContent(file, data) {
		return nil
	}
	tmp := file + ".tmp"
	os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	_, err = f.Write(data)
	if err == nil && sync {
		err = f.Sync()
	}
	if err := closeWritten(f, err); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

// readSmall: a regular file of at most max bytes, read without following a link.
func readSmall(file string, max int64) ([]byte, error) {
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer closeRead(f)
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > max {
		return nil, fmt.Errorf("%s: not a small file", file)
	}
	buf := make([]byte, st.Size())
	n := 0
	for n < len(buf) {
		k, err := f.ReadAt(buf[n:], int64(n))
		n += k
		if err != nil || k == 0 {
			break
		}
	}
	return buf[:n], nil
}

func readAppJSON(file string) (any, error) {
	b, err := readSmall(file, 262144)
	if err != nil {
		return nil, err
	}
	return parseJSON(b)
}

/* ---- versions and ids ---- */

var (
	semverRe = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`)
	idRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	sha256Re = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func isSemver(v any) bool {
	s, ok := v.(string)
	return ok && semverRe.MatchString(s)
}

func isID(v any) bool {
	s, ok := v.(string)
	return ok && idRe.MatchString(s)
}

func compareVersions(a, b string) int {
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < 3; i++ {
		x, y := 0, 0
		if i < len(pa) {
			x, _ = strconv.Atoi(pa[i])
		}
		if i < len(pb) {
			y, _ = strconv.Atoi(pb[i])
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func sortedKeys(o O) []string {
	keys := make([]string, 0, len(o))
	for k := range o {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// jsSlice: s cut to at most n UTF-16 units, as JavaScript's slice(0, n) (by runes here).
func jsSlice(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndexByte(s, '\n'); i >= 0 {
		return s[i+1:]
	}
	return s
}

func errorsAs(err error, target any) bool { return errors.As(err, target) }

// fileMs: a file time in ms as Node's fs.Stats gives it (Date of the time
// plus half a ms), so stamps match the ones Node's tools wrote and read.
func fileMs(t time.Time) int64 {
	return int64(math.Trunc(float64(t.Unix())*1e3 + float64(t.Nanosecond())/1e6 + 0.5))
}

// internalError: what a fault shows where the Store reads it; the log has
// the fault and its stack (logFault).
const internalError = "internal error (the log says why)"

// logFault: a fault (a recovered panic) and its stack, to the log.
func logFault(what string, p any) {
	logLine(fmt.Sprintf("internal error (%s): %v\n%s", what, p, debug.Stack()))
}

// logPanic: deferred first in a goroutine: a fault in it is logged and the
// daemon goes on; the goroutine's other deferred calls still run.
func logPanic(what string) {
	if p := recover(); p != nil {
		logFault(what, p)
	}
}

// safeCall: f's error; a fault in f is one too (internalError), logged.
func safeCall(what string, f func() error) (err error) {
	defer func() {
		if p := recover(); p != nil {
			logFault(what, p)
			err = errors.New(internalError)
		}
	}()
	return f()
}

// procGroup: a child's process group, signalled from timers until the child
// has exited; from then on its pid and group may be another's.
type procGroup struct {
	mu     sync.Mutex
	pid    int
	exited bool
	kill   func(pid int, sig syscall.Signal) error
}

func newProcGroup(pid int) *procGroup { return &procGroup{pid: pid, kill: syscall.Kill} }

// send: sig to the group and then also (both under its lock), unless the child has exited.
func (g *procGroup) send(sig syscall.Signal, also func()) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.exited {
		return false
	}
	_ = g.kill(-g.pid, sig)
	if also != nil {
		also()
	}
	return true
}

// exit: no signal from now on; what send's also wrote is the caller's to read.
func (g *procGroup) exit() {
	g.mu.Lock()
	g.exited = true
	g.mu.Unlock()
}
