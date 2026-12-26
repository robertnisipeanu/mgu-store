package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestCollect(t *testing.T) {
	d := t.TempDir()
	os.WriteFile(filepath.Join(d, "ok"), []byte("abc"), 0o644)
	if err := syscall.Mkfifo(filepath.Join(d, "fifo"), 0o644); err != nil {
		t.Fatal(err)
	}
	os.Symlink(filepath.Join(d, "ok"), filepath.Join(d, "link"))
	if b, err := collect(filepath.Join(d, "ok"), 10); err != nil || string(b) != "abc" {
		t.Errorf("collect: reads a regular file: %q %v", b, err)
	}
	refused := func(name string, max int64) bool {
		done := make(chan error, 1)
		go func() {
			_, err := collect(filepath.Join(d, name), max)
			done <- err
		}()
		select {
		case err := <-done:
			return err != nil
		case <-time.After(2 * time.Second):
			return false
		}
	}
	if !refused("ok", 2) {
		t.Error("collect: refuses a file over the size")
	}
	if !refused("fifo", 10) {
		t.Error("collect: refuses a FIFO without blocking")
	}
	if !refused("link", 1<<20) {
		t.Error("collect: refuses a link")
	}
}

func TestCollectShortRead(t *testing.T) {
	// sysfs advertises a full page for a short value, like a file truncated after stat.
	const path = "/sys/devices/system/cpu/online"
	st, err := os.Stat(path)
	b, readErr := os.ReadFile(path)
	if err != nil || readErr != nil || st.Size() <= int64(len(b)) {
		t.Skip("no short sysfs file")
	}
	if data, err := collect(path, st.Size()); err == nil || data != nil {
		t.Errorf("accepted a partial download: %q, %v", data, err)
	}
}

func TestFileLog(t *testing.T) {
	d := t.TempDir()
	file := filepath.Join(d, "u.log")
	if err := syscall.Mkfifo(file, 0o644); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	(&fileLog{file: file}).write("one")
	st, err := os.Lstat(file)
	b, _ := os.ReadFile(file)
	if time.Since(t0) > 2*time.Second || err != nil || !st.Mode().IsRegular() || !regexp.MustCompile(`Z one\n$`).Match(b) {
		t.Errorf("log: a FIFO at its name is replaced by root's own file, without blocking: %q", b)
	}
	os.Mkdir(file+".1", 0o755)
	l := &fileLog{file: file}
	big := strings.Repeat("x", 1024)
	for i := 0; i < 140; i++ {
		l.write(big)
	}
	l.write("last")
	st, _ = os.Stat(file)
	b, _ = os.ReadFile(file)
	if st.Size() >= 64*1024 || !regexp.MustCompile(`Z last\n$`).Match(b) {
		t.Errorf("log: with a folder at <log>.1 it starts over past 128 KiB and keeps logging: size %d", st.Size())
	}
}

func TestDatesIgnoredOnce(t *testing.T) {
	var lines []string
	f := newFetcher(map[string]string{"state_dir": t.TempDir()}, nil, func(l string) { lines = append(lines, l) })
	f.datesIgnored("api.github.com", "CERT_NOT_YET_VALID")
	f.datesIgnored("api.github.com", "CERT_NOT_YET_VALID")
	f.datesIgnored("codeload.github.com", "CERT_HAS_EXPIRED")
	if len(lines) != 2 || !strings.Contains(lines[0], "api.github.com: CERT_NOT_YET_VALID ignored") ||
		!strings.Contains(lines[1], "codeload.github.com: CERT_HAS_EXPIRED ignored") {
		t.Errorf("log: once per host: %q", lines)
	}
}

func TestNewInstall(t *testing.T) {
	now := float64(time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC).UnixMilli())
	const H = 3600000.0
	at := func(day any, setUp float64) any {
		dir := t.TempDir()
		if setUp != 0 {
			f := filepath.Join(dir, "uids.json")
			os.WriteFile(f, []byte("{}"), 0o644)
			os.Chtimes(f, time.UnixMilli(int64(setUp)), time.UnixMilli(int64(setUp)))
		}
		s := newStats(filepath.Join(dir, "stats.json"), func(string, string) error { return nil }, func(string) {})
		s.d.Day = day
		return s.body(O{}, now)["new_install"]
	}
	if at(nil, now-H) != true {
		t.Error("new install: never pinged, set up an hour ago")
	}
	if at(nil, now-48*H) != false {
		t.Error("new install: never pinged, set up two days ago (an existing car on its first ping)")
	}
	if at("2026-11-22", now-H) != false {
		t.Error("new install: pinged before")
	}
	dir := t.TempDir()
	if setUpAt(dir) != 0 || setUpAt(filepath.Join(dir, "none")) != 0 {
		t.Error("new install: an empty state folder, or none, has no set-up time")
	}
	for _, f := range []string{"uids.json", "boot.json"} {
		os.WriteFile(filepath.Join(dir, f), []byte("{}"), 0o644)
	}
	old := time.UnixMilli(int64(now - 72*H))
	os.Chtimes(filepath.Join(dir, "uids.json"), old, old)
	if got := setUpAt(dir); got != now-72*H {
		t.Errorf("new install: the set-up time is the oldest entry's: %v", got)
	}
}
