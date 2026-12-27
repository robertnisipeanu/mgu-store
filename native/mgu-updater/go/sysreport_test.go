package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func writeFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for p, text := range files {
		full := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCgroupService(t *testing.T) {
	for text, want := range map[string]string{
		"12:pids:/\n1:name=systemd:/system.slice/mgu-uplink.service\n": "mgu-uplink.service",
		"0::/system.slice/oap.slice/oap-12201.service/sub\n":           "oap-12201.service",
		"0::/user.slice/user-0.slice/session-c1.scope\n":               "session-c1.scope",
		"1:name=systemd:/\n0::/init.scope\n":                           "-",
		"0::/system.slice\n":                                           "system.slice",
		"":                                                             "-",
		"3:memory:/foo.service\n1:name=systemd:/system.slice/bar.service\n0::/x\n": "bar.service",
	} {
		if got := cgroupService(text); got != want {
			t.Errorf("cgroupService(%q) = %q, want %q", text, got, want)
		}
	}
}

// procStatLine: a /proc/<pid>/stat with the given CPU ticks and start time, 4
// threads and 10 MiB of RSS.
func procStatLine(pid int, comm string, ticks, start int) string {
	return fmt.Sprintf("%d (%s) S 1 1 1 0 -1 0 0 0 0 0 %d 0 0 0 20 0 4 0 %d 1000 %d 0\n", pid, comm, ticks, start, 10*mib/os.Getpagesize())
}

func cpuStat(user, system, idle int) string {
	return fmt.Sprintf("cpu  %d 0 %d %d 0 0 0 0 0 0\ncpu0 1 0 1 1 0 0 0 0\ncpu1 1 0 1 1 0 0 0 0\n", user, system, idle)
}

func rowOf(out, suffix string) []string {
	for _, l := range strings.Split(out, "\n") {
		if strings.HasSuffix(l, suffix) {
			return strings.Fields(l)
		}
	}
	return nil
}

func TestProcCPUReusedPID(t *testing.T) {
	old := procRoot
	procRoot = t.TempDir()
	defer func() { procRoot = old }()
	writeFiles(t, procRoot, map[string]string{
		"10/stat":    procStatLine(10, "worker", 10, 100),
		"10/cmdline": "worker",
		"10/cgroup":  "0::/system.slice/worker.service\n",
	})
	before := readProcs()
	writeFiles(t, procRoot, map[string]string{"10/stat": procStatLine(10, "worker", 15, 200)})
	ps := procCPU(before, readProcs(), 1)
	if row := rowOf(procTable(ps, nil), " worker"); len(row) < 2 || row[1] != "15.0" {
		t.Errorf("replacement process CPU: %q", row)
	}
	if row := rowOf(serviceTable(ps), " worker.service"); len(row) == 0 || row[0] != "15.0" {
		t.Errorf("replacement service CPU: %q", row)
	}
}

func TestSystemReport(t *testing.T) {
	root := t.TempDir()
	proc, sys := filepath.Join(root, "proc"), filepath.Join(root, "sys")
	writeFiles(t, proc, map[string]string{
		"stat":                 cpuStat(100, 50, 1000),
		"uptime":               "125.50 200.00\n",
		"loadavg":              "3.10 2.00 1.00 2/300 999\n",
		"version":              "Linux version 4.14.0-test\n",
		"meminfo":              "MemTotal: 4000000 kB\nMemAvailable: 1000000 kB\n",
		"10/stat":              procStatLine(10, "Main App (x)", 100, 100),
		"10/task/12/stat":      procStatLine(12, "render ) loop", 1, 100),
		"10/task/12/schedstat": "1000000 45000000 2",
		"10/cmdline":           "/opt/mainapp\x00--flag\x00",
		"10/status":            "Name:\tMainApp\nUid:\t1000\t1000\t1000\t1000\nVmSwap:\t2048 kB\n",
		"10/cgroup":            "1:name=systemd:/system.slice/mainapp.service\n",
		"11/stat":              procStatLine(11, "helper", 5, 100),
		"11/cmdline":           "helper\x00",
		"11/status":            "Uid:\t0\t0\t0\t0\n",
		"11/cgroup":            "1:name=systemd:/system.slice/mainapp.service\n",
		"2/stat":               procStatLine(2, "kthreadd", 0, 100),
		"2/cmdline":            "",
		"2/status":             "Uid:\t0\n",
		"2/cgroup":             "1:name=systemd:/\n",
		"3/stat":               procStatLine(3, "ksoftirqd/0", 0, 100),
		"3/cmdline":            "",
		"3/cgroup":             "1:name=systemd:/\n",
		"net/wireless":         "Inter-| sta-|   Quality\n wlan1: 0000   60.  -50.  -256\n",
	})
	writeFiles(t, sys, map[string]string{"class/net/lo/operstate": "unknown\n"})
	uplink := filepath.Join(root, "status.json")
	writeFiles(t, root, map[string]string{"com.BMW.app.json": `{"userId":1000}`, "status.json": `{"wifi":{"state":"joined"}}`})

	oldProc, oldSys, oldWait := procRoot, sysRoot, sysWait
	defer func() { procRoot, sysRoot, sysWait = oldProc, oldSys, oldWait }()
	procRoot, sysRoot = proc, sys
	// between the samples: MainApp uses 20 ticks, ksoftirqd 3; the CPUs 30
	// user, 10 system, 60 idle
	sysWait = func() {
		writeFiles(t, proc, map[string]string{"stat": cpuStat(130, 60, 1060),
			"10/task/12/schedstat": "6500000 180000000 3", "10/stat": procStatLine(10, "Main App (x)", 120, 100), "3/stat": procStatLine(3, "ksoftirqd/0", 3, 100)})
		time.Sleep(200 * time.Millisecond)
	}
	out := systemReport(uplink, root, parsed(t, `{"min":12203,"max":12450,"free":247,"held":[]}`))

	for _, want := range []string{
		"247 free of 248, 0 held without a registration", "up 2m5s\n", "load 3.10 2.00 1.00", "kernel Linux version 4.14.0-test", "CPUs 2\n",
		"user 30%, system 10%, irq 0%, iowait 0%, idle 60%, steal 0%",
		"MemAvailable: 1000000 kB", "wlan1: 0000", `{"wifi":{"state":"joined"}}` + "\n",
		"\nlo ", "==== Wi-Fi power (this boot's journal) ====\n-- connman: ", "==== out-of-memory kills",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("report lacks %q:\n%s", want, out)
		}
	}
	if row := rowOf(out, "mainapp.service [com.BMW.app]"); strings.Join(row, " ") != "10 12 5.5 135.0 render ) loop mainapp.service [com.BMW.app]" {
		t.Errorf("thread row: %q", row)
	}
	if strings.Contains(out, "[kthreadd]") || !strings.Contains(out, "[ksoftirqd/0]") {
		t.Errorf("kernel threads: only those that used CPU:\n%s", out)
	}

	// PID CPU% RSS SWAP THR S UID SERVICE COMMAND...
	m := rowOf(out, "/opt/mainapp --flag")
	if len(m) != 11 || m[8] != "[com.BMW.app]" || m[0] != "10" || m[2] != "10.0" || m[3] != "2.0" || m[4] != "4" || m[5] != "S" || m[6] != "1000" || m[7] != "mainapp.service" {
		t.Errorf("MainApp's row: %q", m)
	} else if cpu, _ := strconv.ParseFloat(m[1], 64); cpu < 50 || cpu > 100 {
		t.Errorf("MainApp's CPU over ~0.2 s with 20 ticks: %q", m[1])
	}
	if h := rowOf(out, " helper"); len(h) < 2 || h[1] != "0.0" {
		t.Errorf("helper's row: %q", h)
	}
	if strings.Index(out, "/opt/mainapp --flag") > strings.Index(out, " helper\n") {
		t.Errorf("processes not by CPU:\n%s", out)
	}
	// CPU% RSS SWAP PROCS SERVICE: kernel threads in none
	if s := rowOf(out, " mainapp.service"); len(s) != 5 || s[1] != "20.0" || s[2] != "2.0" || s[3] != "2" {
		t.Errorf("the service's row: %q", s)
	}
	if rowOf(out, " -") != nil {
		t.Errorf("kernel threads summed as a service:\n%s", out)
	}
}

// journalctl as a script on PATH: this boot's journal larger than
// bootJournalMax, numbered lines; the newest kept, from a line's start.
func TestBootJournal(t *testing.T) {
	dir := t.TempDir()
	const pad = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\necho \"args: $*\"\n" +
		"awk 'BEGIN { for (i = 1; i <= 200000; i++) printf \"line %d " + pad + "\\n\", i }'\n"})
	if err := os.Chmod(filepath.Join(dir, "journalctl"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	out, err := bootJournal()
	if err != nil {
		t.Fatal(err)
	}
	if len(out) > bootJournalMax || len(out) < bootJournalMax-100 {
		t.Errorf("%d bytes kept", len(out))
	}
	if !strings.HasPrefix(out, "line ") || !strings.HasSuffix(out, "line 200000 "+pad+"\n") {
		t.Errorf("not whole lines up to the newest: %d bytes", len(out))
	}
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\necho \"args: $*\"\n"})
	if out, err = bootJournal(); err != nil || out != "args: -b -n 20000 --no-pager -o short-iso\n" {
		t.Errorf("%q, %v", out, err)
	}
	// a failure after some lines: the lines, then why
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\necho first\necho 'journal corrupted' >&2\nexit 1\n"})
	if out, err = bootJournal(); err != nil || out != "first\n(journalctl: exit status 1 journal corrupted)\n" {
		t.Errorf("%q, %v", out, err)
	}
	// cut off inside a line: why goes on a line of its own
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\nprintf 'whole\\npart'\nexit 2\n"})
	if out, err = bootJournal(); err != nil || out != "whole\npart\n(journalctl: exit status 2)\n" {
		t.Errorf("%q, %v", out, err)
	}
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\necho 'no journal' >&2\nexit 1\n"})
	if out, err = bootJournal(); err == nil || err.Error() != "journalctl: exit status 1 no journal" {
		t.Errorf("%q, %v", out, err)
	}
}

func TestLastLines(t *testing.T) {
	for _, c := range []struct {
		in   string
		max  int
		want string
	}{
		{"ab\ncd\n", 10, "ab\ncd\n"},
		{"ab\ncd\n", 3, "cd\n"},        // the cut on a line's start keeps it
		{"ab\ncde\n", 3, ""},           // only part of the last line fits
		{"abc\nde\nf\n", 6, "de\nf\n"}, // a cut inside a line drops its rest
	} {
		if got := string(lastLines([]byte(c.in), c.max)); got != c.want {
			t.Errorf("lastLines(%q, %d) = %q, want %q", c.in, c.max, got, c.want)
		}
	}
}

func TestUIDReport(t *testing.T) {
	pool := parsed(t, `{"sampled_at":"2026-12-13T04:05:06.789Z","min":12203,"max":12450,"free":0,
        "registered":{"12219":["data-collection"],"12240":["dyno","ts_servicecall"]},"registry_valid":false,
        "held":[{"uid":12214,"temporary":true,"id":"data-collection"},{"uid":12340,"id":"bad\nname"}]}`)
	report := uidReport(pool)
	for _, line := range []string{"sampled 2026-12-13T04:05:06Z", "0 free of 248, 2 held", "Counts may be incomplete",
		"12219 registered data-collection", "12240 duplicate dyno", "12240 duplicate ts_servicecall",
		"12214 held (source_tmp) data-collection", "12340 held ?"} {
		if !strings.Contains(report, line) {
			t.Errorf("missing %q in %s", line, report)
		}
	}
	if strings.Contains(report, "bad") || strings.Contains(toJSON(uidsOf(pool)), "data-collection") {
		t.Fatal("untrusted package name in report or app identity in statistics")
	}
	if got := uidReport(nil); got != "(unavailable)\n" {
		t.Fatal(got)
	}
	old := parsed(t, `{"min":13000,"max":13010,"free":8,"held":[{"uid":13002,"id":"old_app"}]}`)
	if got := uidReport(old); !strings.Contains(got, "13002 held old_app") || strings.Contains(got, "sampled") {
		t.Fatal(got)
	}
}
