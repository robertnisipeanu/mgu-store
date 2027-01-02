package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func gunzipFile(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	z, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	text, err := io.ReadAll(z)
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

func savedNames(dir string) []string {
	var names []string
	for _, l := range savedLogs(dir) {
		names = append(names, l.name)
	}
	return names
}

func TestSaveLogs(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	parts := []logPart{{"state", func() string { return "{}" }}, {"journal.log", func() string { return "line 1\nline 2\n" }}}
	at := time.Date(2026, 12, 17, 9, 8, 7, 0, time.FixedZone("CET", 3600))
	name, err := saveLogs(dir, parts, at)
	if err != nil || name != "mgu-logs-0001-20261217T080807Z.txt.gz" {
		t.Fatalf("%q, %v", name, err)
	}
	if got := gunzipFile(t, filepath.Join(dir, name)); got != "==== state ====\n{}\n\n==== journal.log ====\nline 1\nline 2\n" {
		t.Errorf("archive: %q", got)
	}
	for _, p := range []string{dir, filepath.Join(dir, name)} {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if want := map[bool]os.FileMode{true: 0o700, false: 0o600}[p == dir]; st.Mode().Perm() != want {
			t.Errorf("%s: mode %o, want %o", p, st.Mode().Perm(), want)
		}
	}

	// the sequence goes on from the highest kept, whatever the clock says
	// and whatever else is in the folder
	writeFiles(t, dir, map[string]string{"mgu-logs-0041-20300101T000000Z.txt.gz": "x", "mgu-logs-12-20300101T000000Z.txt.gz": "x",
		"notes.txt": "x", "mgu-logs-0099-2030.txt.gz": "x"})
	if err := os.Mkdir(filepath.Join(dir, "mgu-logs-0500-20300101T000000Z.txt.gz"), 0o700); err != nil {
		t.Fatal(err)
	}
	if name, err = saveLogs(dir, parts, at.Add(-48*time.Hour)); err != nil || name != "mgu-logs-0042-20261215T080807Z.txt.gz" {
		t.Fatalf("%q, %v", name, err)
	}
	// the newest 5 kept, by sequence
	for i := 0; i < 5; i++ {
		if _, err := saveLogs(dir, parts, at); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"mgu-logs-0047-20261217T080807Z.txt.gz", "mgu-logs-0046-20261217T080807Z.txt.gz", "mgu-logs-0045-20261217T080807Z.txt.gz",
		"mgu-logs-0044-20261217T080807Z.txt.gz", "mgu-logs-0043-20261217T080807Z.txt.gz"}
	if got := savedNames(dir); strings.Join(got, " ") != strings.Join(want, " ") {
		t.Errorf("kept %q", got)
	}
	for _, other := range []string{"notes.txt", "mgu-logs-12-20300101T000000Z.txt.gz", "mgu-logs-0500-20300101T000000Z.txt.gz"} {
		if _, err := os.Lstat(filepath.Join(dir, other)); err != nil {
			t.Errorf("%s removed", other)
		}
	}
	if _, err := os.Lstat(filepath.Join(dir, ".saving.tmp")); err == nil {
		t.Error("the temporary file is left")
	}
	// sequence numbers past 4 digits still order
	writeFiles(t, dir, map[string]string{"mgu-logs-9999-20261217T080807Z.txt.gz": "x"})
	if name, _ = saveLogs(dir, parts, at); name != "mgu-logs-10000-20261217T080807Z.txt.gz" || savedNames(dir)[0] != name {
		t.Errorf("%q, %q", name, savedNames(dir))
	}
	if _, err := saveLogs("", parts, at); err == nil {
		t.Error("saved without a folder")
	}
}

func TestReadSavedLog(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "logs")
	name, err := saveLogs(dir, []logPart{{"a", func() string { return "A" }}}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	data, err := readSavedLog(dir, name)
	b, _ := base64.StdEncoding.DecodeString(data)
	if want, _ := os.ReadFile(filepath.Join(dir, name)); err != nil || !bytes.Equal(b, want) {
		t.Fatalf("%v", err)
	}
	writeFiles(t, root, map[string]string{"secret.txt.gz": "s", "logs/mgu-logs-0003-20261217T080807Z.txt.gz.part": "x"})
	if err := os.Symlink(filepath.Join(root, "secret.txt.gz"), filepath.Join(dir, "mgu-logs-0009-20261217T080807Z.txt.gz")); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "../secret.txt.gz", "mgu-logs-0002-20261217T080807Z.txt.gz", "mgu-logs-0009-20261217T080807Z.txt.gz",
		"mgu-logs-0003-20261217T080807Z.txt.gz.part", "/" + filepath.Join(dir, name), "./" + name} {
		if _, err := readSavedLog(dir, bad); err == nil {
			t.Errorf("%q read", bad)
		}
	}
	big := filepath.Join(dir, "mgu-logs-0010-20261217T080807Z.txt.gz")
	if err := os.WriteFile(big, make([]byte, savedLogMax+1), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readSavedLog(dir, filepath.Base(big)); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Errorf("a file past savedLogMax: %v", err)
	}
}

// The Store's Save logs through the socket's request: the state says
// saving, then saved with the name; the archive holds the state, the
// updater's log and each log the phone page offers; the phone page's read
// takes only a saved archive's name.
func TestLogsSaveRequest(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "logs")
	logFile := filepath.Join(root, "mgu-updater.log")
	writeFiles(t, root, map[string]string{"mgu-updater.log.1": "older\n", "mgu-updater.log": "newer\n"})
	u := testUpdater(t, map[string]string{"saved_logs": dir, "log_file": logFile})
	u.web.stub = &webStub{units: []string{"mgu-uplink"}}
	if got := u.handle(O{"op": "logs-save"}, nil, nil); got != "forbidden" {
		t.Fatalf("without the secret: %v", got)
	}
	func() {
		u.mu.Lock()
		defer u.mu.Unlock()
		if got := u.handle(O{"op": "logs-save", "secret": u.secret}, nil, nil); got != nil {
			t.Fatalf("%v", got)
		}
		if st := u.state(); obj(st["logsSave"])["status"] != "saving" || len(arr(st["savedLogs"])) != 0 {
			t.Errorf("while saving: %v %v", st["logsSave"], st["savedLogs"])
		}
	}()
	var st O
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		u.mu.Lock()
		saving := u.logsSaving
		if !saving {
			st = u.state()
		}
		u.mu.Unlock()
		if !saving {
			break
		}
	}
	saved := obj(st["logsSave"])
	name := str(saved, "name")
	if saved["status"] != "saved" || !savedLogRe.MatchString(name) {
		t.Fatalf("logsSave %v", saved)
	}
	if l := arr(st["savedLogs"]); len(l) != 1 || obj(l[0])["name"] != name {
		t.Fatalf("savedLogs %v", l)
	}
	text := gunzipFile(t, filepath.Join(dir, name))
	for _, want := range []string{"==== state ====\n{\n", "\n \"type\": \"state\",\n", "\n\n==== mgu-updater.log ====\nolder\nnewer\n",
		"\n\n==== mgu-uplink.log ====\nmgu-uplink log", "\n\n==== journal.log ====\njournal log", "\n\n==== system.log ====\nsystem log"} {
		if !strings.Contains(text, want) {
			t.Errorf("archive lacks %q:\n%s", want, text)
		}
	}

	read := func(name any) O {
		got := make(chan O, 1)
		u.mu.Lock()
		res := u.handle(O{"op": "logs-read", "name": name, "secret": u.secret}, func(m O) { got <- m }, nil)
		u.mu.Unlock()
		if res != answeredLater {
			return O{"refused": res}
		}
		select {
		case m := <-got:
			return m
		case <-time.After(5 * time.Second):
			t.Fatal("no answer")
		}
		return nil
	}
	if m := read(name); m["type"] != "logs-file" || m["name"] != name || str(m, "data") == "" {
		t.Errorf("read %v", m["type"])
	}
	for _, bad := range []any{"../mgu-updater.log", "mgu-logs-0002-20261217T080807Z.txt.gz", 7, nil} {
		if m := read(bad); m["type"] == "logs-file" {
			t.Errorf("%v read", bad)
		}
	}
}

// The phone page serves a saved archive only when the last state lists it,
// without asking the updater for anything else.
func TestWebSavedRefusesUnlisted(t *testing.T) {
	s := &webServer{lastState: []byte(`{"type":"state","savedLogs":[{"name":"mgu-logs-0001-20261217T080807Z.txt.gz","size":10}]}`)}
	for _, name := range []string{"", "../x", "mgu-logs-0002-20261217T080807Z.txt.gz", "mgu-logs-0001-20261217T080807Z.txt.gz/../../x"} {
		w := httptest.NewRecorder()
		s.saved(w, name)
		if w.Code != 404 {
			t.Errorf("%q: %d", name, w.Code)
		}
	}
	// listed, with no updater: the updater is asked (and is not there)
	w := httptest.NewRecorder()
	s.saved(w, "mgu-logs-0001-20261217T080807Z.txt.gz")
	if w.Code != 502 || !strings.Contains(w.Body.String(), "not running") {
		t.Errorf("%d %s", w.Code, w.Body.String())
	}
}

func TestErrCauseDropsThePath(t *testing.T) {
	err := fmt.Errorf("save: %w", &os.PathError{Op: "write", Path: "/var/opt/mgu-updater/logs/.saving.tmp", Err: syscall.ENOSPC})
	if got := errCause(err); got != "no space left on device" {
		t.Fatalf("errCause = %q", got)
	}
	if got := errCause(errors.New("no folder for saved logs")); got != "no folder for saved logs" {
		t.Fatalf("errCause = %q", got)
	}
}

func TestUpdaterLogTailOnlyItsOwnFiles(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "mgu-updater.log")
	if err := os.WriteFile(log, []byte("now\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(log+".1", []byte("before\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := updaterLogTail(log, os.Getuid()); got != "before\nnow\n" {
		t.Fatalf("own files: %q", got)
	}
	if got := updaterLogTail(log, os.Getuid()+1); got != "" {
		t.Fatalf("another uid's files: %q", got)
	}
}
