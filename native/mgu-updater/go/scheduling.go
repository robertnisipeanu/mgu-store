package main

import (
	"context"
	"fmt"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var registryID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)

// The registry filenames identify both stock and local apps. A uid may
// also run helpers whose command line has no app path.
func registryApps(dir string) map[string]string {
	names := map[string]string{}
	for _, file := range listDir(dir) {
		id, ok := strings.CutSuffix(file, ".json")
		if !ok || !registryID.MatchString(id) {
			continue
		}
		v, err := readAppJSON(filepath.Join(dir, file))
		if err != nil {
			continue
		}
		uid := jsStr(obj(v)["userId"])
		if n, err := strconv.Atoi(uid); err == nil && n > 0 {
			if _, exists := names[uid]; exists {
				names[uid] = "[ambiguous app] "
			} else {
				names[uid] = "[" + id + "] "
			}
		}
	}
	return names
}

type threadKey struct {
	pid, tid int
	start    uint64 // /proc stat field 22 distinguishes reused thread IDs
}
type threadTimes struct {
	name      string
	run, wait uint64
}
type threadSample struct {
	at      time.Time
	times   map[threadKey]threadTimes
	partial bool
}

func readThread(path string) (threadTimes, uint64, bool) {
	name, f := taskStat(path)
	if len(f) < 20 {
		return threadTimes{}, 0, false
	}
	start, err := strconv.ParseUint(f[19], 10, 64)
	fields := strings.Fields(sysFile(filepath.Join(path, "schedstat")))
	if err != nil || len(fields) < 2 {
		return threadTimes{}, 0, false
	}
	run, er := strconv.ParseUint(fields[0], 10, 64)
	wait, ew := strconv.ParseUint(fields[1], 10, 64)
	return threadTimes{name, run, wait}, start, er == nil && ew == nil
}

// Two passes around the CPU sample keep walking /proc/task out of the
// measured CPU interval. Only a requested system report pays for these.
func readThreads(ctx context.Context) threadSample {
	s := threadSample{at: time.Now(), times: make(map[threadKey]threadTimes)}
	for _, pid := range listDir(procRoot) {
		p, err := strconv.Atoi(pid)
		if err != nil {
			continue
		}
		dir := filepath.Join(procRoot, pid, "task")
		for _, tid := range listDir(dir) {
			if ctx.Err() != nil || time.Since(s.at) > 3*time.Second || len(s.times) >= 8192 {
				s.partial = true
				return s
			}
			t, err := strconv.Atoi(tid)
			if err != nil {
				continue
			}
			if ts, start, ok := readThread(filepath.Join(dir, tid)); ok {
				s.times[threadKey{p, t, start}] = ts
			}
		}
	}
	return s
}

func threadReport(a, b threadSample, procs map[int]*procSample, apps map[string]string) string {
	type row struct {
		threadKey
		threadTimes
	}
	var rows []row
	var matched int
	for k, y := range b.times {
		x, ok := a.times[k]
		if !ok || y.run < x.run || y.wait < x.wait {
			continue
		}
		matched++
		y.run -= x.run
		y.wait -= x.wait
		if y.run+y.wait > 0 {
			rows = append(rows, row{k, y})
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].wait != rows[j].wait {
			return rows[i].wait > rows[j].wait
		}
		if rows[i].run != rows[j].run {
			return rows[i].run > rows[j].run
		}
		return rows[i].tid < rows[j].tid
	})
	var out strings.Builder
	fmt.Fprintf(&out, "\n==== thread scheduling (%.1f s, %d matched, top 60 by runnable wait) ====\n", b.at.Sub(a.at).Seconds(), matched)
	if a.partial || b.partial {
		out.WriteString("(sampling limit reached, partial results)\n")
	}
	if matched == 0 {
		out.WriteString("(no matching schedstat samples)\n")
		return out.String()
	}
	if len(rows) == 0 || rows[0].wait == 0 {
		out.WriteString("(no wait recorded, kernel delay accounting may be off)\n")
	}
	out.WriteString("    PID     TID    RUN ms   WAIT ms THREAD           SERVICE / APP\n")
	for _, r := range rows[:min(60, len(rows))] {
		owner := "-"
		if p := procs[r.pid]; p != nil {
			owner = strings.TrimSpace(p.service + " " + apps[p.uid])
		}
		fmt.Fprintf(&out, "%7d %7d %9.1f %9.1f %-16s %s\n", r.pid, r.tid, float64(r.run)/1e6, float64(r.wait)/1e6, strings.Join(strings.Fields(r.name), " "), owner)
	}
	return out.String()
}
