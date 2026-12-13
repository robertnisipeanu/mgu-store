package main

// eMMC wear for the usage statistics (README.md, "Usage statistics"):
// once a minute while they are on, the eMMC's sectors written
// (/proc/diskstats) and each process's write_bytes (/proc/<pid>/io), with
// what was written since the minute before added to stats.json's storage:
//
//	{ boot, disk (the eMMC's sectors written at the last sample, this boot;
//	  -1 when it was not read),
//	  mono (CLOCK_MONOTONIC seconds then), written (bytes) and secs (the
//	  time awake they cover) since the last ping that got through,
//	  writes: [{ id, src, bytes }], other (bytes) }
//
// A process counts for the component whose app uid it runs as or whose
// systemd unit it runs in, among those the ping may name (statsNamed);
// any other, BMW's included, for other. The kernel adds a child's
// write_bytes to the parent that waits for it, so a process gone since
// the last sample has what was counted for it taken off its parent's
// next count: the rest it wrote counts for the parent. Counting starts at
// the first sample after the statistics are on; at a restart within the
// same boot the eMMC's bytes go on, the processes' start again from that
// sample. Kept in memory and written with stats.json every
// storageSaveEvery samples and with the rest of stats.json.

import (
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

const (
	storageSampleS   = 60
	storageSaveEvery = 5
	storageDevice    = "mmcblk0"
	storageMaxKept   = 100
	storageMaxWrites = 50
)

type wearRef struct{ id, src string }

type storageWrite struct {
	ID    string  `json:"id"`
	Src   string  `json:"src"`
	Bytes float64 `json:"bytes"`
}

type statsStorage struct {
	Boot    string         `json:"boot"`
	Disk    float64        `json:"disk"`
	Mono    float64        `json:"mono"`
	Written float64        `json:"written"`
	Secs    float64        `json:"secs"`
	Writes  []storageWrite `json:"writes"`
	Other   float64        `json:"other"`
}

func (st *statsStorage) clone() *statsStorage {
	c := *st
	c.Writes = append([]storageWrite{}, st.Writes...)
	return &c
}

// wearProc: a process as a sample saw it.
type wearProc struct {
	start     string
	ppid, uid int
	unit      string
	bytes     float64
}

// wearRead: one sample, read without the lock.
type wearRead struct {
	boot  string
	mono  float64
	disk  float64 // -1: not read
	procs map[int]wearProc
}

// readWear: the eMMC's sectors written and each process's write_bytes.
// uid and unit are read only for a process known does not hold (pid ->
// start time).
func readWear(conf map[string]string, mono float64, known map[int]string) wearRead {
	proc := confOr(conf, "proc_dir", "/proc")
	r := wearRead{boot: bootID(conf), mono: mono, disk: -1, procs: map[int]wearProc{}}
	for _, l := range fileLines(filepath.Join(proc, "diskstats")) {
		if f := strings.Fields(l); len(f) > 9 && f[2] == storageDevice {
			if n, err := strconv.ParseFloat(f[9], 64); err == nil {
				r.disk = n
			}
		}
	}
	for _, name := range listDir(proc) {
		if !digitsRe.MatchString(name) {
			continue
		}
		pid, _ := strconv.Atoi(name)
		dir := filepath.Join(proc, name)
		bytes := -1.0
		for _, l := range fileLines(filepath.Join(dir, "io")) {
			if v, ok := strings.CutPrefix(l, "write_bytes: "); ok {
				if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					bytes = n
				}
			}
		}
		b, err := os.ReadFile(filepath.Join(dir, "stat"))
		if bytes < 0 || err != nil {
			continue
		}
		// the fields after the name, which may hold spaces and ')': ppid is the 4th, starttime the 22nd
		s := string(b)
		f := strings.Fields(s[strings.LastIndexByte(s, ')')+1:])
		if len(f) < 20 {
			continue
		}
		p := wearProc{start: f[19], uid: -1, bytes: bytes}
		p.ppid, _ = strconv.Atoi(f[1])
		if known[pid] != p.start {
			for _, l := range fileLines(filepath.Join(dir, "status")) {
				if v, ok := strings.CutPrefix(l, "Uid:"); ok {
					if w := strings.Fields(v); len(w) > 0 {
						p.uid, _ = strconv.Atoi(w[0])
					}
				}
			}
			p.unit = cgroupUnit(fileLines(filepath.Join(dir, "cgroup")))
		}
		r.procs[pid] = p
	}
	return r
}

// cgroupUnit: the systemd service a process runs in, from its
// /proc/<pid>/cgroup: the systemd hierarchy's path (cgroup v1's
// name=systemd, else v2's), its innermost .service; "" for none.
func cgroupUnit(lines []string) string {
	path := ""
	for _, l := range lines {
		f := strings.SplitN(l, ":", 3)
		if len(f) < 3 {
			continue
		}
		if f[1] == "name=systemd" {
			path = f[2]
			break
		}
		if f[0] == "0" && f[1] == "" {
			path = f[2]
		}
	}
	parts := strings.Split(path, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if strings.HasSuffix(parts[i], ".service") {
			return parts[i]
		}
	}
	return ""
}

// wear: a sample added to the storage counters. uids and units: the
// components the ping may name, by app uid and by systemd unit.
func (s *stats) wear(r wearRead, uids map[int]wearRef, units map[string]wearRef) {
	if !s.d.On {
		return
	}
	st := s.d.Storage
	baseline := st == nil
	if baseline {
		st = &statsStorage{Writes: []storageWrite{}}
		s.d.Storage = st
	}
	newBoot := !baseline && (r.boot != st.Boot || (r.disk >= 0 && r.disk < st.Disk) || r.mono < st.Mono)
	if !baseline {
		was, from := st.Disk, st.Mono
		if newBoot {
			was, from = 0, 0
		}
		if r.disk >= 0 && (was >= 0 || newBoot) {
			st.Written += math.Max(0, r.disk-math.Max(0, was)) * 512
		}
		st.Secs += math.Max(0, r.mono-from)
	}
	countProcs := !baseline && (newBoot || s.pids != nil)
	reaped := map[int]float64{}
	for pid, prev := range s.pids {
		if p, ok := r.procs[pid]; !ok || p.start != prev.start {
			reaped[prev.ppid] += prev.bytes
		}
	}
	for pid, p := range r.procs {
		delta := p.bytes
		if prev, ok := s.pids[pid]; ok && prev.start == p.start {
			p.uid, p.unit = prev.uid, prev.unit
			delta = p.bytes - prev.bytes - reaped[pid]
		}
		var ref *wearRef
		if c, ok := uids[p.uid]; ok && p.uid > 0 {
			ref = &c
		} else if c, ok := units[p.unit]; ok && p.unit != "" {
			ref = &c
		}
		r.procs[pid] = p
		if countProcs && delta > 0 {
			st.add(ref, delta)
		}
	}
	s.pids = r.procs
	st.Boot, st.Disk, st.Mono = r.boot, r.disk, r.mono
	s.samples++
	if baseline || s.samples%storageSaveEvery == 0 {
		s.save()
	}
}

func (st *statsStorage) add(ref *wearRef, bytes float64) {
	if ref == nil {
		st.Other += bytes
		return
	}
	for i := range st.Writes {
		if st.Writes[i].ID == ref.id && st.Writes[i].Src == ref.src {
			st.Writes[i].Bytes += bytes
			return
		}
	}
	st.Writes = append(st.Writes, storageWrite{ID: ref.id, Src: ref.src, Bytes: bytes})
	if len(st.Writes) > storageMaxKept {
		sort.SliceStable(st.Writes, func(i, j int) bool { return st.Writes[i].Bytes > st.Writes[j].Bytes })
		for _, w := range st.Writes[storageMaxKept:] {
			st.Other += w.Bytes
		}
		st.Writes = st.Writes[:storageMaxKept]
	}
}

// readStorage: the storage counters stats.json keeps, checked.
func readStorage(v any) *statsStorage {
	o := obj(v)
	if o == nil {
		return nil
	}
	num := func(k string) float64 {
		n, ok := o[k].(float64)
		if !ok || n < 0 || math.IsInf(n, 0) || math.IsNaN(n) {
			return 0
		}
		return n
	}
	disk := num("disk")
	if o["disk"] == -1.0 {
		disk = -1
	}
	st := &statsStorage{Boot: str(o, "boot"), Disk: disk, Mono: num("mono"), Written: num("written"), Secs: num("secs"),
		Other: num("other"), Writes: []storageWrite{}}
	for _, x := range arr(o["writes"]) {
		w := obj(x)
		b, _ := w["bytes"].(float64)
		if w != nil && statsIDRe.MatchString(str(w, "id")) && (w["src"] == "installer" || repoRe.MatchString(str(w, "src"))) && b > 0 &&
			len(st.Writes) < storageMaxKept {
			st.Writes = append(st.Writes, storageWrite{ID: str(w, "id"), Src: str(w, "src"), Bytes: b})
		}
	}
	return st
}

// emmcLife: the eMMC's life-time estimates as the device reports them
// (EXT_CSD's DEVICE_LIFE_TIME_EST_TYP_A and _B, PRE_EOL_INFO), each left
// out when its file is missing or holds no number.
func emmcLife(conf map[string]string) O {
	dev := filepath.Join(confOr(conf, "sys_dir", "/sys"), "block", storageDevice, "device")
	out := O{}
	hex := func(w string) (float64, bool) {
		n, err := strconv.ParseUint(strings.TrimPrefix(strings.ToLower(w), "0x"), 16, 8)
		return float64(n), err == nil
	}
	if b, err := os.ReadFile(filepath.Join(dev, "life_time")); err == nil {
		if f := strings.Fields(string(b)); len(f) == 2 {
			if a, ok := hex(f[0]); ok {
				out["life_a"] = a
			}
			if b, ok := hex(f[1]); ok {
				out["life_b"] = b
			}
		}
	}
	if b, err := os.ReadFile(filepath.Join(dev, "pre_eol_info")); err == nil {
		if f := strings.Fields(string(b)); len(f) == 1 {
			if n, ok := hex(f[0]); ok {
				out["pre_eol"] = n
			}
		}
	}
	return out
}

// storageBody: the ping's storage, nil when it has nothing. named: the
// components the ping may name now; any other's bytes count as other.
func (s *stats) storageBody(life O, named []any) O {
	out := O{}
	for _, k := range []string{"life_a", "life_b", "pre_eol"} {
		if n, ok := life[k].(float64); ok && n >= 0 && n <= 255 && n == math.Trunc(n) {
			out[k] = n
		}
	}
	s.wearSent = nil
	if st := s.d.Storage; st != nil && st.Secs > 0 {
		s.wearSent = st.clone()
		other := st.Other
		may := map[string]bool{}
		for _, x := range named {
			may[str(obj(x), "id")+"\x00"+str(obj(x), "src")] = true
		}
		var list []storageWrite
		for _, w := range st.Writes {
			if may[w.ID+"\x00"+w.Src] {
				list = append(list, w)
			} else {
				other += w.Bytes
			}
		}
		sort.SliceStable(list, func(i, j int) bool { return list[i].Bytes > list[j].Bytes })
		writes := []any{}
		for _, w := range list {
			if mb := math.Round(w.Bytes / 1e6); mb >= 1 && len(writes) < storageMaxWrites {
				writes = append(writes, O{"id": w.ID, "src": w.Src, "mb": mb})
			} else {
				other += w.Bytes
			}
		}
		assign(out, O{"hours": math.Round(st.Secs/360) / 10, "writes": writes, "other_mb": math.Round(other / 1e6)})
		if st.Disk >= 0 {
			out["written_mb"] = math.Round(st.Written / 1e6)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// wearSentOff: what the ping that got through counted, taken off the counters.
func (s *stats) wearSentOff() {
	st, sent := s.d.Storage, s.wearSent
	s.wearSent = nil
	if st == nil || sent == nil {
		return
	}
	st.Written = math.Max(0, st.Written-sent.Written)
	st.Secs = math.Max(0, st.Secs-sent.Secs)
	st.Other = math.Max(0, st.Other-sent.Other)
	left := []storageWrite{}
	for _, w := range st.Writes {
		for _, g := range sent.Writes {
			if g.ID == w.ID && g.Src == w.Src {
				w.Bytes -= g.Bytes
			}
		}
		if w.Bytes > 0 {
			left = append(left, w)
		}
	}
	st.Writes = left
}

// statsNamed: the components the ping may name, with their source: the
// Store's own (versions' rule) and those of public sources that list them
// (apps' rule). Locked.
func (u *updater) statsNamed() []wearRef {
	own := append(append([]string(nil), storeTools...), u.conf["store_app"])
	var out []wearRef
	for _, id := range own {
		src := "installer"
		if u.origins[id] != nil {
			src = u.publicRepo(str(obj(u.origins[id]), "source"))
		}
		if src != "" {
			out = append(out, wearRef{id, src})
		}
	}
	for _, id := range sortedKeys(u.origins) {
		if contains(own, id) {
			continue
		}
		o := str(obj(u.origins[id]), "source")
		if u.lists(o, id) {
			if src := u.publicRepo(o); src != "" {
				out = append(out, wearRef{id, src})
			}
		}
	}
	return out
}

// wearNames: the components the ping may name by the uid MainApp's
// registry gives each app and by each tool's systemd units. Locked.
func (u *updater) wearNames() (map[int]wearRef, map[string]wearRef) {
	uids, units := map[int]wearRef{}, map[string]wearRef{}
	for _, r := range u.statsNamed() {
		if e, err := readJSONObj(filepath.Join(registryDir(u.conf), r.id+".json")); err == nil {
			if n, err := strconv.Atoi(jsStr(e["userId"])); err == nil && n > 0 {
				uids[n] = r
			}
		}
		if c, err := readJSONObj(filepath.Join(u.conf["tool_root"], r.id, "current", "component.json")); err == nil && c["id"] == r.id {
			for _, x := range arr(c["units"]) {
				if n := str(obj(x), "name"); strings.HasSuffix(n, ".service") {
					units[n] = r
				}
			}
		}
	}
	return uids, units
}

// sampleWear: one sample, while the statistics are on. Locked; reads unlocked.
func (u *updater) sampleWear() {
	if u.conf["stats_url"] == "" || !u.stats.d.On {
		u.stats.pids = nil
		return
	}
	uids, units := u.wearNames()
	known := make(map[int]string, len(u.stats.pids))
	for pid, p := range u.stats.pids {
		known[pid] = p.start
	}
	conf := u.conf
	var r wearRead
	u.unlocked(func() { r = readWear(conf, monoSeconds(), known) })
	if r.mono > 0 {
		u.stats.wear(r, uids, units)
	}
}
