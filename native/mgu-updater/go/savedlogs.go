package main

// Saved logs (README.md, "Saved logs"): on the owner's request (the Store's
// Save logs) one gzip archive of what the phone page's Download all logs
// holds, written to saved_logs, the newest savedLogsKeep kept. The unit's
// clock can be wrong, so archives are ordered by the sequence number in
// their names, never by time.

import (
	"compress/gzip"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	savedLogsKeep = 5
	// the most a saved archive is read for the phone page: its base64 fits the
	// page server's line from the updater (readLine's 8 MiB)
	savedLogMax = 5<<20 + 512<<10
)

var savedLogRe = regexp.MustCompile(`^mgu-logs-([0-9]{4,9})-([0-9]{8}T[0-9]{6}Z)\.txt\.gz$`)

// logPart: one section of the archive, its title and its text (or why not).
type logPart struct {
	title string
	text  func() string
}

type savedLog struct {
	name string
	seq  int
	size int64
}

// savedLogs: the archives in dir, newest (highest sequence) first.
func savedLogs(dir string) []savedLog {
	var out []savedLog
	for _, name := range listDir(dir) {
		m := savedLogRe.FindStringSubmatch(name)
		if m == nil {
			continue
		}
		st, err := os.Lstat(filepath.Join(dir, name))
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		seq, _ := strconv.Atoi(m[1])
		out = append(out, savedLog{name, seq, st.Size()})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].seq > out[j].seq })
	return out
}

func savedLogsState(list []savedLog) []any {
	out := make([]any, 0, len(list))
	for _, l := range list {
		out = append(out, O{"name": l.name, "size": float64(l.size)})
	}
	return out
}

// saveLogs: parts written as one archive in dir (0600), named with the next
// sequence number and now's UTC time; then all but the newest
// savedLogsKeep archives removed. The archive's name.
func saveLogs(dir string, parts []logPart, now time.Time) (string, error) {
	if dir == "" {
		return "", errors.New("no folder for saved logs")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	seq := 1
	if list := savedLogs(dir); len(list) > 0 {
		seq = list[0].seq + 1
	}
	name := fmt.Sprintf("mgu-logs-%04d-%s.txt.gz", seq, now.UTC().Format("20060102T150405Z"))
	tmp := filepath.Join(dir, ".saving.tmp")
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return "", err
	}
	err = writeLogParts(f, parts)
	if err == nil {
		err = f.Chmod(0o600)
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, filepath.Join(dir, name))
	}
	if err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	if list := savedLogs(dir); len(list) > savedLogsKeep {
		for _, old := range list[savedLogsKeep:] {
			_ = os.Remove(filepath.Join(dir, old.name))
		}
	}
	return name, nil
}

// writeLogParts: the parts gzipped to w as the phone page's Download all
// logs joins them: "==== <title> ====", the text, a blank line between.
func writeLogParts(w io.Writer, parts []logPart) error {
	z := gzip.NewWriter(w)
	for i, p := range parts {
		sep := ""
		if i > 0 {
			sep = "\n\n"
		}
		if _, err := io.WriteString(z, sep+"==== "+p.title+" ====\n"+p.text()); err != nil {
			return err
		}
	}
	return z.Close()
}

// readSavedLog: an archive savedLogs lists in dir, base64, at most savedLogMax bytes.
func readSavedLog(dir, name string) (string, error) {
	listed := false
	for _, l := range savedLogs(dir) {
		listed = listed || l.name == name
	}
	if !listed {
		return "", errors.New("no saved log " + jsStr(name))
	}
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil {
		return "", err
	}
	if !st.Mode().IsRegular() || st.Size() > savedLogMax {
		return "", errors.New(name + " is too large to send")
	}
	b, err := io.ReadAll(io.LimitReader(f, savedLogMax+1))
	if err != nil {
		return "", err
	}
	if len(b) > savedLogMax {
		return "", errors.New(name + " is too large to send")
	}
	return base64.StdEncoding.EncodeToString(b), nil
}

// fileTail: the last max bytes of file, else "".
func fileTail(file string, max int64) string {
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		return ""
	}
	n := min(st.Size(), max)
	b := make([]byte, n)
	got, _ := f.ReadAt(b, st.Size()-n)
	return string(b[:got])
}

// updaterLogTail: the end of log_file, with the end of its .1 before it, as
// the phone page shows it.
func updaterLogTail(file string) string {
	if file == "" {
		return ""
	}
	now := fileTail(file, webLogTail)
	before := ""
	if len(now) < webLogTail {
		before = fileTail(file+".1", int64(webLogTail-len(now)))
	}
	return before + now
}

// logsSave: the Store's Save logs: an archive with the updater's state, its
// log, each unit's journal and the phone page's journal and system logs.
// The state's logsSave says how it went. Locked.
func (u *updater) logsSave() any {
	if u.logsSaving {
		return nil
	}
	dir := u.conf["saved_logs"]
	if dir == "" {
		return "no folder for saved logs"
	}
	units := webUnits
	if u.web.stub != nil {
		units = u.web.stub.units
	}
	state := toJSONIndent(u.state(), 1)
	logFile, uplinkStatus, registry, uids, stub := u.conf["log_file"], u.conf["uplink_status"], registryDir(u.conf), u.appUIDs, u.web.stub != nil
	parts := []logPart{{"state", func() string { return state }}, {"mgu-updater.log", func() string { return updaterLogTail(logFile) }}}
	for _, unit := range append(append([]string{}, units...), webLogs...) {
		parts = append(parts, logPart{unit + ".log", func() string {
			if stub {
				return unit + " log"
			}
			var text string
			var err error
			switch unit {
			case sysReportUnit:
				text = systemReport(uplinkStatus, registry, uids)
			case bootJournalUnit:
				text, err = bootJournal()
			default:
				text, err = journal(unit, 300)
			}
			if err != nil {
				return err.Error()
			}
			return text
		}})
	}
	u.logsSaving = true
	u.logsSaveState = O{"status": "saving"}
	u.changed()
	go func() {
		defer logPanic("logs-save")
		var name string
		err := safeCall("logs-save", func() (err error) {
			webLogMu.Lock()
			defer webLogMu.Unlock()
			name, err = saveLogs(dir, parts, time.Now())
			return err
		})
		u.locked(func() {
			u.logsSaving = false
			u.savedLogList = savedLogs(dir)
			if err != nil {
				u.log("logs not saved: " + err.Error())
				u.logsSaveState = O{"status": "error", "error": err.Error()}
			} else {
				u.log("logs saved: " + filepath.Join(dir, name))
				u.logsSaveState = O{"status": "saved", "name": name}
			}
			u.changed()
		})
	}()
	return nil
}

// logsRead: a saved archive for the phone page, as {"type":"logs-file","name","data"} (base64).
func (u *updater) logsRead(req O, reply replyFn) any {
	name, _ := req["name"].(string)
	if !savedLogRe.MatchString(name) || strings.ContainsAny(name, "/\x00") {
		return "no saved log " + jsStr(req["name"])
	}
	dir := u.conf["saved_logs"]
	go func() {
		defer logPanic("logs-read")
		data, err := readSavedLog(dir, name)
		u.locked(func() {
			if err != nil {
				reply(O{"type": "error", "op": "logs-read", "error": err.Error()})
			} else {
				reply(O{"type": "logs-file", "name": name, "data": data})
			}
		})
	}()
	return answeredLater
}

// savedLogsNow: the archives the state lists, read from saved_logs once. Locked.
func (u *updater) savedLogsNow() []any {
	if u.savedLogList == nil {
		u.savedLogList = savedLogs(u.conf["saved_logs"])
		if u.savedLogList == nil {
			u.savedLogList = []savedLog{}
		}
	}
	return savedLogsState(u.savedLogList)
}
