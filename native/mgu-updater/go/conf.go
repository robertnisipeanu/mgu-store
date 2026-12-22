package main

// Configuration (updater.conf beside the binary, then the unit's
// updater.local.conf) and the log (the journal, and with its UTC time
// log_file, renamed to <log_file>.1 past logMaxBytes).

import (
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

var confLineRe = regexp.MustCompile(`^\s*([a-z_]+)\s*=\s*(.*?)\s*$`)

func readConf(file string, into map[string]string) map[string]string {
	b, err := os.ReadFile(file)
	if err != nil {
		return into
	}
	for _, line := range strings.Split(string(b), "\n") {
		if m := confLineRe.FindStringSubmatch(line); m != nil && !strings.HasPrefix(strings.TrimSpace(line), "#") {
			into[m[1]] = m[2]
		}
	}
	return into
}

// here: the folder of this version (updater.conf, component.json, py/,
// updater.js beside the binary once installed; the repo's when built there).
func here() string {
	self, err := os.Executable()
	if err != nil {
		return "."
	}
	if r, err := filepath.EvalSymlinks(self); err == nil {
		self = r
	}
	return filepath.Dir(self)
}

// versionDir: where this version's files are: beside the binary once
// installed; in the repo (build/target/..), the component's folder.
func versionDir() string {
	h := here()
	if exists(filepath.Join(h, "updater.conf")) {
		return h
	}
	repo := filepath.Join(h, "..", "..")
	if exists(filepath.Join(repo, "updater.conf")) {
		return filepath.Clean(repo)
	}
	return h
}

// jsDir: the JavaScript files of this version (updater.js, py/).
func jsDir() string {
	d := versionDir()
	if exists(filepath.Join(d, "js")) && !exists(filepath.Join(d, "updater.js")) {
		return filepath.Join(d, "js")
	}
	return d
}

func localConfFile(conf map[string]string) string {
	if v := os.Getenv("MGU_UPDATER_CONF"); v != "" {
		return v
	}
	return confOr(conf, "local_conf", "/var/opt/mgu-updater/updater.local.conf")
}

// withLocal: base, then the local conf over it, but for the Store this
// version is made for (store_app) and the repository its updates come from
// (builtin_repo). A copy of the Store built beside it from another source, a
// fork's, gets the secret too (storeUIDs).
func withLocal(base map[string]string) map[string]string {
	conf := readConf(localConfFile(base), maps.Clone(base))
	for _, k := range []string{"store_app", "builtin_repo"} {
		if v, ok := base[k]; ok {
			conf[k] = v
		}
	}
	return conf
}

func loadConf() map[string]string {
	if v := os.Getenv("MGU_UPDATER_BASE_CONF"); v != "" {
		return withLocal(readConf(v, map[string]string{}))
	}
	file := filepath.Join(versionDir(), "updater.conf")
	conf := withLocal(readConf(file, map[string]string{}))
	if c := conf["ca_file"]; c != "" && !filepath.IsAbs(c) {
		conf["ca_file"] = filepath.Join(filepath.Dir(file), c)
	}
	return conf
}

// setLocalConf: key = value in file (removed when value is empty), the rest
// kept; root's alone, on disk before it returns.
func setLocalConf(file, key, value string) error {
	var lines []string
	if b, err := os.ReadFile(file); err == nil {
		lines = strings.Split(string(b), "\n")
	}
	re := regexp.MustCompile(`^\s*` + regexp.QuoteMeta(key) + `\s*=`)
	var kept []string
	for _, l := range lines {
		if !re.MatchString(l) {
			kept = append(kept, l)
		}
	}
	for len(kept) > 0 && strings.TrimSpace(kept[len(kept)-1]) == "" {
		kept = kept[:len(kept)-1]
	}
	if value != "" {
		kept = append(kept, fmt.Sprintf("%s = %s", key, value))
	}
	if err := mkdirp(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	tmp := file + ".tmp"
	os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	text := ""
	if len(kept) > 0 {
		text = strings.Join(kept, "\n") + "\n"
	}
	_, err = f.WriteString(text)
	if err == nil {
		err = f.Sync()
	}
	if err := closeWritten(f, err); err != nil {
		return err
	}
	return os.Rename(tmp, file)
}

func selfComponent() O {
	o, err := readJSONObj(filepath.Join(versionDir(), "component.json"))
	if err != nil {
		return O{}
	}
	return o
}

func selfVersion() string {
	if v := str(selfComponent(), "version"); v != "" {
		return v
	}
	return "dev"
}

/* ---- the log ---- */

const logMaxBytes = 128 * 1024

// fileLog: lines with their time to file, root's own regular file, opened
// without following a link or blocking on a FIFO.
type fileLog struct {
	mu    sync.Mutex
	file  string
	f     *os.File
	bytes int64
}

func (l *fileLog) own(st os.FileInfo) bool {
	s, ok := st.Sys().(*syscall.Stat_t)
	return st.Mode().IsRegular() && ok && int(s.Uid) == os.Getuid() && s.Nlink == 1
}

func (l *fileLog) open() error {
	if st, err := os.Lstat(l.file); err == nil && !l.own(st) {
		os.Remove(l.file)
	}
	f, err := os.OpenFile(l.file, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o644)
	if err != nil {
		return err
	}
	st, err := f.Stat()
	if err == nil && l.own(st) && st.Mode().Perm() != 0o644 {
		err = f.Chmod(0o644) // readable by all, whatever the umask
	}
	if err != nil || !l.own(st) {
		closeRead(f)
		return fmt.Errorf("%s is not root's own file", l.file)
	}
	l.f, l.bytes = f, st.Size()
	return nil
}

func (l *fileLog) write(line string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.f == nil {
		if l.open() != nil {
			return
		}
	}
	if l.bytes > logMaxBytes {
		if err := os.Rename(l.file, l.file+".1"); err == nil {
			closeRead(l.f) // what it held is in <log>.1
			l.f = nil
			if l.open() != nil {
				return
			}
		} else {
			if l.f.Truncate(0) != nil {
				closeRead(l.f)
				l.f = nil
				return
			}
			l.bytes = 0
		}
	}
	text := time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + " " + line + "\n"
	if _, err := l.f.WriteString(text); err != nil {
		closeRead(l.f) // opened again for the next line
		l.f = nil
		return
	}
	l.bytes += int64(len(text))
}

var logMu sync.Mutex
var logFile *fileLog

// logLine: a line to the journal (stdout) and log_file.
func logLine(line string) {
	logMu.Lock()
	fmt.Println(line)
	lf := logFile
	logMu.Unlock()
	if lf != nil {
		for _, l := range strings.Split(line, "\n") {
			lf.write(l)
		}
	}
}

// nodePath: the Node that runs a "node" build and app-privacy's check:
// conf node, else the one on PATH (/usr/bin/node on the unit).
func nodePath(conf map[string]string) string {
	if v := conf["node"]; v != "" {
		return v
	}
	if p, err := exec.LookPath("node"); err == nil {
		return p
	}
	return "/usr/bin/node"
}

// selfBinary: the binary the daemon runs its children with: its version
// folder's mgu-updaterd.
func selfBinary() (string, error) {
	p := filepath.Join(here(), "mgu-updaterd")
	if exists(p) {
		return p, nil
	}
	return os.Executable()
}
