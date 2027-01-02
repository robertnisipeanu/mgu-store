package main

// Storage writes for the usage statistics (README.md, "Usage statistics"):
// once a minute while they are on, the sectors written to each disk
// (/proc/diskstats: the eMMC, the HDD and USB drives) and each process's
// write_bytes (/proc/<pid>/io), with what was written since the minute
// before added to stats.json's storage:
//
//	{ boot, disk (the eMMC's sectors written at the last sample, this boot;
//	  -1 when it was not read), devs (the same for each HDD and USB disk),
//	  sects (every disk's sectors written; left out when not read), pgout
//	  (the sectors of data written, /proc/vmstat's pgpgout; -1 when not
//	  read),
//	  mono (CLOCK_MONOTONIC seconds then), written (the eMMC's bytes),
//	  trim (the bytes of written that were trims), trim_gaps (samples that
//	  counted the eMMC's bytes but not its trims), hdd, usb (bytes) and
//	  secs (the time awake they cover) since the last ping that got
//	  through, hdd_seen and usb_seen (such a disk was there),
//	  writes: [{ id, src, bytes, emmc, hdd, usb }], other (bytes) }
//
// The head units' kernel (4.14) counts a trim (discard: the blocks of a
// file deleted or cut short on a filesystem mounted with discard, as
// /var/opt is) as sectors written in /proc/diskstats, and leaves it out of
// pgpgout, which counts only sectors of data. What every disk counted
// beyond pgpgout is trims, and they go to the eMMC, the one disk that
// takes them. A disk counts a write when it is done and pgpgout when it is
// sent, so a sample's difference may fall below 0 while writes are under
// way: it is added as it is, and the sum sent between 0 and the eMMC's
// bytes. Left out of every disk's count: a disk on top of others (dm, md:
// one with slaves), as what it writes is counted again on those under it,
// and one in memory (zram, ram), whose swap writes pgpgout does not count.
//
// A process counts for the component whose app uid it runs as or whose
// systemd unit it runs in, among those the ping may name (statsNamed);
// any other, BMW's included, for other. The kernel adds a child's
// write_bytes to the parent that waits for it, so a process gone since
// the last sample has what was counted for it taken off its parent's
// next count: the rest it wrote counts for the parent. Counting starts at
// the first sample after the statistics are on; at a restart within the
// same boot the disks' bytes go on, the processes' start again from that
// sample. Kept in memory and written with stats.json every
// storageSaveEvery samples and with the rest of stats.json.
//
// write_bytes does not say which disk a process wrote to. A named
// component's process that wrote since the last sample has the files it
// holds open for writing looked at (/proc/<pid>/fd and fdinfo): its
// bytes go to the one kind of disk they are on, or, on more than one,
// by how far each kind's files moved since the last sample (a file not
// seen then by its position, at most what the process wrote); with none
// open, to the kind the component last wrote to alone; else to a disk
// not known. Only those processes are looked at, so a sample stays cheap.

import (
	"math"
	"os"
	"path/filepath"
	"regexp"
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

// a whole SCSI disk: a USB drive (on the USB bus) or the HDD (any other)
var sdRe = regexp.MustCompile(`^sd[a-z]+$`)

// a /sys/block name
var diskNameRe = regexp.MustCompile(`^[a-z][a-z0-9]{0,31}$`)

type wearRef struct{ id, src string }

type storageWrite struct {
	ID    string  `json:"id"`
	Src   string  `json:"src"`
	Bytes float64 `json:"bytes"`
	// of Bytes, what went to each kind of disk; the rest to one not known
	Emmc float64 `json:"emmc,omitempty"`
	Hdd  float64 `json:"hdd,omitempty"`
	Usb  float64 `json:"usb,omitempty"`
}

// on: the bytes counted for a kind of disk ("emmc", "hdd", "usb").
func (w *storageWrite) on(kind string) *float64 {
	switch kind {
	case "emmc":
		return &w.Emmc
	case "hdd":
		return &w.Hdd
	case "usb":
		return &w.Usb
	}
	return nil
}

type statsStorage struct {
	Boot    string             `json:"boot"`
	Disk    float64            `json:"disk"`
	Devs    map[string]float64 `json:"devs"`
	Mono    float64            `json:"mono"`
	Sects   map[string]float64 `json:"sects,omitempty"`
	Pgout   float64            `json:"pgout"`
	Written float64            `json:"written"`
	Trim    float64            `json:"trim"`
	Gaps    int                `json:"trim_gaps,omitempty"`
	Hdd     float64            `json:"hdd"`
	Usb     float64            `json:"usb"`
	HddSeen bool               `json:"hdd_seen,omitempty"`
	UsbSeen bool               `json:"usb_seen,omitempty"`
	Secs    float64            `json:"secs"`
	Writes  []storageWrite     `json:"writes"`
	Other   float64            `json:"other"`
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
	// for a named component's process: the kinds of disk it holds files
	// open for writing on, each with how far they moved since the last
	// look (on: only when looked at this sample); where each such file
	// was then (fds: "fd path" -> position)
	on  map[string]float64
	fds map[string]float64
}

// wearDev: an HDD or USB disk as a sample saw it.
type wearDev struct {
	kind    string
	sectors float64
}

// wearRead: one sample, read without the lock.
type wearRead struct {
	boot string
	mono float64
	disk float64 // -1: not read
	devs map[string]wearDev
	// every disk's sectors written (nil: not read) and the sectors of data written (-1: not read)
	sects map[string]float64
	pgout float64
	procs map[int]wearProc
}

// readWear: the disks' sectors written and each process's write_bytes.
// uid and unit are read only for a process known does not hold (pid ->
// the process the last sample saw, by its start time); the open files
// only of one named says counts for a component and that wrote since.
func readWear(conf map[string]string, mono float64, known map[int]wearProc, named func(uid int, unit string) bool) wearRead {
	proc := confOr(conf, "proc_dir", "/proc")
	sys := confOr(conf, "sys_dir", "/sys")
	r := wearRead{boot: bootID(conf), mono: mono, disk: -1, devs: map[string]wearDev{}, procs: map[int]wearProc{}, pgout: -1}
	disks := map[string]bool{}
	for _, name := range listDir(filepath.Join(sys, "block")) {
		disks[name] = !strings.HasPrefix(name, "zram") && !strings.HasPrefix(name, "ram") &&
			len(listDir(filepath.Join(sys, "block", name, "slaves"))) == 0
	}
	for _, l := range fileLines(filepath.Join(proc, "diskstats")) {
		f := strings.Fields(l)
		if len(f) <= 9 {
			continue
		}
		n, err := strconv.ParseFloat(f[9], 64)
		if err != nil {
			continue
		}
		if disks[f[2]] {
			if r.sects == nil {
				r.sects = map[string]float64{}
			}
			r.sects[f[2]] = n
		}
		if f[2] == storageDevice {
			r.disk = n
		} else if sdRe.MatchString(f[2]) {
			if t, err := os.Readlink(filepath.Join(sys, "block", f[2])); err == nil {
				if k := diskKind(t); k == "hdd" || k == "usb" {
					r.devs[f[2]] = wearDev{k, n}
				}
			}
		}
	}
	for _, l := range fileLines(filepath.Join(proc, "vmstat")) {
		if v, ok := strings.CutPrefix(l, "pgpgout "); ok {
			// in KB: two sectors each
			if n, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
				r.pgout = n * 2
			}
		}
	}
	mounts := &mountTable{proc: proc, sys: sys}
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
		prev, same := known[pid]
		same = same && prev.start == p.start
		if same {
			p.uid, p.unit, p.fds = prev.uid, prev.unit, prev.fds
		} else {
			for _, l := range fileLines(filepath.Join(dir, "status")) {
				if v, ok := strings.CutPrefix(l, "Uid:"); ok {
					if w := strings.Fields(v); len(w) > 0 {
						p.uid, _ = strconv.Atoi(w[0])
					}
				}
			}
			p.unit = cgroupUnit(fileLines(filepath.Join(dir, "cgroup")))
		}
		grew := bytes
		if same {
			grew = bytes - prev.bytes
		}
		if named != nil && grew > 0 && named(p.uid, p.unit) {
			p.on, p.fds = openForWriting(dir, name, p.fds, grew, mounts)
		}
		r.procs[pid] = p
	}
	return r
}

// openForWriting: the kinds of disk a process holds files open for
// writing on, with how far they moved since was ("fd path" ->
// position), and where they are now. A file not in was (opened since)
// or back before its position then (written again from the start)
// moved its position, at most grew (what the process wrote since).
// Sockets, pipes and files under /dev, /proc and /sys are passed over
// before their fdinfo is read.
func openForWriting(dir, pid string, was map[string]float64, grew float64, mounts *mountTable) (on, now map[string]float64) {
	fdDir := filepath.Join(dir, "fd")
	for _, fd := range listDir(fdDir) {
		target, err := os.Readlink(filepath.Join(fdDir, fd))
		if err != nil || !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "/dev/") ||
			strings.HasPrefix(target, "/proc/") || strings.HasPrefix(target, "/sys/") {
			continue
		}
		pos, flags, mnt := -1.0, int64(0), ""
		for _, l := range fileLines(filepath.Join(dir, "fdinfo", fd)) {
			k, v, _ := strings.Cut(l, ":")
			v = strings.TrimSpace(v)
			switch k {
			case "pos":
				pos, _ = strconv.ParseFloat(v, 64)
			case "flags":
				flags, _ = strconv.ParseInt(v, 8, 64)
			case "mnt_id":
				mnt = v
			}
		}
		// O_WRONLY or O_RDWR
		if mnt == "" || pos < 0 || flags&3 == 0 {
			continue
		}
		kind := mounts.kind(pid, mnt)
		if kind == "" {
			continue
		}
		if on == nil {
			on, now = map[string]float64{}, map[string]float64{}
		}
		key := fd + " " + target
		now[key] = pos
		moved := math.Min(pos, grew)
		if p, ok := was[key]; ok && pos >= p {
			moved = pos - p
		}
		on[kind] += moved
	}
	return on, now
}

// diskKind: the kind of disk ("emmc", "hdd", "usb", "" for another) a
// /sys/block or /sys/dev/block link points into: the eMMC; a USB drive,
// an sd disk on the USB bus; the HDD, any other sd disk.
func diskKind(target string) string {
	i := strings.Index(target, "/block/")
	if i < 0 {
		return ""
	}
	disk, _, _ := strings.Cut(target[i+len("/block/"):], "/")
	switch {
	case disk == storageDevice:
		return "emmc"
	case !sdRe.MatchString(disk):
		return ""
	case strings.Contains(target, "/usb"):
		return "usb"
	}
	return "hdd"
}

// mountTable: the kind of disk each mount is on, from mountinfo, read
// only once a file asks for it and kept for the sample.
type mountTable struct {
	proc, sys string
	mounts    map[string]wearMount // mount id -> the mount
	kinds     map[string]string    // mount id -> its kind, once known
	read      map[string]bool      // whose mountinfo was read ("self", a pid)
}

type wearMount struct {
	from, dev, point, fstype, source string
}

// kind: the kind of disk the mount id a file of pid is on.
func (m *mountTable) kind(pid, id string) string {
	if k, ok := m.kinds[id]; ok {
		return k
	}
	m.load("self")
	if _, ok := m.mounts[id]; !ok {
		m.load(pid)
	}
	k := m.resolve(id, true)
	m.kinds[id] = k
	return k
}

// load: the mounts of a mountinfo (the updater's own, then a process's
// when it has a mount the updater does not).
func (m *mountTable) load(who string) {
	if m.read == nil {
		m.read, m.mounts, m.kinds = map[string]bool{}, map[string]wearMount{}, map[string]string{}
	}
	if m.read[who] {
		return
	}
	m.read[who] = true
	// id parent major:minor root point options [optional...] - fstype source superoptions
	for _, l := range fileLines(filepath.Join(m.proc, who, "mountinfo")) {
		f := strings.Fields(l)
		sep := -1
		for i := 6; i < len(f); i++ {
			if f[i] == "-" {
				sep = i
				break
			}
		}
		if sep < 0 || sep+2 >= len(f) {
			continue
		}
		if _, ok := m.mounts[f[0]]; !ok {
			m.mounts[f[0]] = wearMount{from: who, dev: f[2], point: f[4], fstype: f[sep+1], source: f[sep+2]}
		}
	}
}

// resolve: a mount's kind of disk: its block device's, or for ecryptfs
// (the head unit's /var/opt/public and /var/opt/personal) that of the
// mount its lower directory is on.
func (m *mountTable) resolve(id string, lower bool) string {
	e, ok := m.mounts[id]
	if !ok {
		return ""
	}
	if t, err := os.Readlink(filepath.Join(m.sys, "dev", "block", e.dev)); err == nil {
		return diskKind(t)
	}
	if !lower || e.fstype != "ecryptfs" || !strings.HasPrefix(e.source, "/") {
		return ""
	}
	best := ""
	for oid, o := range m.mounts {
		if oid == id || o.from != e.from || !(e.source == o.point || strings.HasPrefix(e.source, strings.TrimSuffix(o.point, "/")+"/")) {
			continue
		}
		if best == "" || len(o.point) > len(m.mounts[best].point) {
			best = oid
		}
	}
	return m.resolve(best, false)
}

func cgroupPath(lines []string) string {
	path := ""
	for _, l := range lines {
		f := strings.SplitN(l, ":", 3)
		if len(f) < 3 {
			continue
		}
		if f[1] == "name=systemd" {
			return f[2]
		}
		if f[0] == "0" && f[1] == "" {
			path = f[2]
		}
	}
	return path
}

// cgroupUnit: the systemd service a process runs in, from its
// /proc/<pid>/cgroup: the systemd hierarchy's path (cgroup v1's
// name=systemd, else v2's), its innermost .service; "" for none.
func cgroupUnit(lines []string) string {
	path := cgroupPath(lines)
	parts := strings.Split(path, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if strings.HasSuffix(parts[i], ".service") {
			return parts[i]
		}
	}
	return ""
}

// shares: how a process's write is shared among the kinds of disk: all
// to the one it holds files open for writing on; on more than one, by
// how far each moved; nil when it holds none or none moved.
func (p wearProc) shares() map[string]float64 {
	if len(p.on) == 1 {
		for k := range p.on {
			return map[string]float64{k: 1}
		}
	}
	total := 0.0
	for _, n := range p.on {
		total += n
	}
	if total <= 0 {
		return nil
	}
	out := map[string]float64{}
	for k, n := range p.on {
		out[k] = n / total
	}
	return out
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
			emmc := math.Max(0, r.disk-math.Max(0, was))
			st.Written += emmc * 512
			// the trims: what every disk counted beyond the data written (a disk not
			// there at the last sample, or counting less, counts from nothing)
			sects, pgout := st.Sects, st.Pgout
			if newBoot {
				sects, pgout = map[string]float64{}, 0
			}
			if r.sects != nil && r.pgout >= 0 && sects != nil && pgout >= 0 {
				grew := 0.0
				for d, n := range r.sects {
					if prev, ok := sects[d]; ok && n >= prev {
						n -= prev
					}
					grew += n
				}
				st.Trim += (grew - (r.pgout - pgout)) * 512
			} else if emmc > 0 {
				st.Gaps++
			}
		}
		st.Secs += math.Max(0, r.mono-from)
	}
	// the HDD and USB disks: a disk not there at the last sample counts
	// from nothing (plugged in since), one that counts less than then
	// too (another in its place); none counts at the first sample, nor
	// when the stored counters have no disks yet
	devBase := baseline || (st.Devs == nil && !newBoot)
	devs := map[string]float64{}
	for name, d := range r.devs {
		devs[name] = d.sectors
		if d.kind == "hdd" {
			st.HddSeen = true
		} else {
			st.UsbSeen = true
		}
		if devBase {
			continue
		}
		was := st.Devs[name]
		if newBoot || d.sectors < was {
			was = 0
		}
		if d.kind == "hdd" {
			st.Hdd += (d.sectors - was) * 512
		} else {
			st.Usb += (d.sectors - was) * 512
		}
	}
	st.Devs = devs
	countProcs := !baseline && (newBoot || s.pids != nil)
	if s.lastKind == nil {
		s.lastKind = map[wearRef]string{}
	}
	alone := map[wearRef]string{}
	reaped := map[int]float64{}
	for pid, prev := range s.pids {
		if p, ok := r.procs[pid]; !ok || p.start != prev.start {
			reaped[prev.ppid] += prev.bytes
		}
	}
	for pid, p := range r.procs {
		delta := p.bytes
		if prev, ok := s.pids[pid]; ok && prev.start == p.start {
			delta = p.bytes - prev.bytes - reaped[pid]
		}
		var ref *wearRef
		if c, ok := uids[p.uid]; ok && p.uid > 0 {
			ref = &c
		} else if c, ok := units[p.unit]; ok && p.unit != "" {
			ref = &c
		}
		if countProcs && delta > 0 {
			// with no file to place it, the kind the component wrote to alone
			// at an earlier sample (this sample's noted after, whatever the order)
			shares := p.shares()
			if ref != nil && shares != nil {
				for k := range shares {
					if prev, seen := alone[*ref]; seen && prev != k {
						alone[*ref] = "" // mixed across files or processes
					} else {
						alone[*ref] = k
					}
				}
			} else if ref != nil && s.lastKind[*ref] != "" {
				shares = map[string]float64{s.lastKind[*ref]: 1}
			}
			st.add(ref, delta, shares)
		}
	}
	for ref, k := range alone {
		if k != "" {
			s.lastKind[ref] = k
		}
	}
	s.pids = r.procs
	st.Boot, st.Disk, st.Mono, st.Sects, st.Pgout = r.boot, r.disk, r.mono, r.sects, r.pgout
	s.samples++
	if baseline || s.samples%storageSaveEvery == 0 {
		s.save()
	}
}

// add: bytes written by a component (nil: by any other), shared among
// the kinds of disk as shares says.
func (st *statsStorage) add(ref *wearRef, bytes float64, shares map[string]float64) {
	if ref == nil {
		st.Other += bytes
		return
	}
	i := 0
	for i < len(st.Writes) && !(st.Writes[i].ID == ref.id && st.Writes[i].Src == ref.src) {
		i++
	}
	if i == len(st.Writes) {
		st.Writes = append(st.Writes, storageWrite{ID: ref.id, Src: ref.src})
	}
	w := &st.Writes[i]
	w.Bytes += bytes
	for k, f := range shares {
		if n := w.on(k); n != nil {
			*n += bytes * f
		}
	}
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
	pos := func(x any) float64 {
		n, ok := x.(float64)
		if !ok || n < 0 || math.IsInf(n, 0) || math.IsNaN(n) {
			return 0
		}
		return n
	}
	num := func(k string) float64 { return pos(o[k]) }
	disk := num("disk")
	if o["disk"] == -1.0 {
		disk = -1
	}
	gaps, _ := o["trim_gaps"].(float64)
	// an updater that kept no trims counted the eMMC's bytes without them
	if _, ok := o["pgout"]; !ok && num("written") > 0 {
		gaps = math.Max(gaps, 1)
	}
	st := &statsStorage{Boot: str(o, "boot"), Disk: disk, Mono: num("mono"), Written: num("written"), Secs: num("secs"),
		Pgout: -1, Gaps: int(math.Max(0, gaps)),
		Hdd: num("hdd"), Usb: num("usb"), HddSeen: o["hdd_seen"] == true, UsbSeen: o["usb_seen"] == true,
		Other: num("other"), Writes: []storageWrite{}}
	// pgout -1 or left out (not kept by an updater without it): not read; trim may be below 0
	if _, ok := o["pgout"].(float64); ok && o["pgout"] != -1.0 {
		st.Pgout = num("pgout")
	}
	if n, ok := o["trim"].(float64); ok && !math.IsInf(n, 0) && !math.IsNaN(n) {
		st.Trim = n
	}
	if d := obj(o["sects"]); d != nil {
		st.Sects = map[string]float64{}
		for name, n := range d {
			if diskNameRe.MatchString(name) {
				st.Sects[name] = pos(n)
			}
		}
	}
	if d := obj(o["devs"]); d != nil {
		st.Devs = map[string]float64{}
		for name, n := range d {
			if sdRe.MatchString(name) {
				st.Devs[name] = pos(n)
			}
		}
	}
	for _, x := range arr(o["writes"]) {
		w := obj(x)
		b, _ := w["bytes"].(float64)
		if w != nil && statsIDRe.MatchString(str(w, "id")) && (w["src"] == "installer" || repoRe.MatchString(str(w, "src"))) && b > 0 &&
			len(st.Writes) < storageMaxKept {
			sw := storageWrite{ID: str(w, "id"), Src: str(w, "src"), Bytes: b, Emmc: pos(w["emmc"]), Hdd: pos(w["hdd"]), Usb: pos(w["usb"])}
			// the kinds together at most bytes (shares add up to it within rounding)
			if k := sw.Emmc + sw.Hdd + sw.Usb; k > b {
				sw.Emmc, sw.Hdd, sw.Usb = sw.Emmc*b/k, sw.Hdd*b/k, sw.Usb*b/k
			}
			st.Writes = append(st.Writes, sw)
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
				// each kind rounded; together never past mb (the largest gives way)
				kinds := []float64{math.Round(w.Emmc / 1e6), math.Round(w.Hdd / 1e6), math.Round(w.Usb / 1e6)}
				for over := kinds[0] + kinds[1] + kinds[2] - mb; over > 0; over-- {
					i := 0
					for j := range kinds {
						if kinds[j] > kinds[i] {
							i = j
						}
					}
					kinds[i]--
				}
				writes = append(writes, O{"id": w.ID, "src": w.Src, "mb": mb, "emmc": kinds[0], "hdd": kinds[1], "usb": kinds[2]})
			} else {
				other += w.Bytes
			}
		}
		assign(out, O{"hours": math.Round(st.Secs/360) / 10, "writes": writes, "other_mb": math.Round(other / 1e6)})
		if st.Disk >= 0 {
			out["written_mb"] = math.Round(st.Written / 1e6)
			// only when the trims cover the same time; what is sent is taken off when it got
			// through, so a sum below 0 (writes under way) stays for the next ping
			if st.Gaps == 0 {
				s.wearSent.Trim = math.Max(0, math.Min(st.Trim, st.Written))
				out["trim_mb"] = math.Round(s.wearSent.Trim / 1e6)
			}
		}
		if st.HddSeen {
			out["hdd_mb"] = math.Round(st.Hdd / 1e6)
		}
		if st.UsbSeen {
			out["usb_mb"] = math.Round(st.Usb / 1e6)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// wearSentOff: what the ping that got through counted, taken off the
// counters. Whether an HDD or USB disk is there is seen again by the
// next sample.
func (s *stats) wearSentOff() {
	st, sent := s.d.Storage, s.wearSent
	s.wearSent = nil
	if st == nil || sent == nil {
		return
	}
	st.Written = math.Max(0, st.Written-sent.Written)
	st.Trim -= sent.Trim
	st.Gaps = max(0, st.Gaps-sent.Gaps)
	st.Hdd = math.Max(0, st.Hdd-sent.Hdd)
	st.Usb = math.Max(0, st.Usb-sent.Usb)
	st.HddSeen, st.UsbSeen = false, false
	st.Secs = math.Max(0, st.Secs-sent.Secs)
	st.Other = math.Max(0, st.Other-sent.Other)
	left := []storageWrite{}
	for _, w := range st.Writes {
		for _, g := range sent.Writes {
			if g.ID == w.ID && g.Src == w.Src {
				w.Bytes -= g.Bytes
				w.Emmc = math.Max(0, w.Emmc-g.Emmc)
				w.Hdd = math.Max(0, w.Hdd-g.Hdd)
				w.Usb = math.Max(0, w.Usb-g.Usb)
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

// wearNamed: whether a process counts for a component the ping may name.
func wearNamed(uids map[int]wearRef, units map[string]wearRef) func(uid int, unit string) bool {
	return func(uid int, unit string) bool {
		_, byUID := uids[uid]
		_, byUnit := units[unit]
		return (byUID && uid > 0) || (byUnit && unit != "")
	}
}

// sampleWear: one sample, while the statistics are on. Locked; reads unlocked.
func (u *updater) sampleWear() {
	if u.conf["stats_url"] == "" || !u.stats.d.On {
		u.stats.pids = nil
		return
	}
	uids, units := u.wearNames()
	known := make(map[int]wearProc, len(u.stats.pids))
	for pid, p := range u.stats.pids {
		known[pid] = p
	}
	conf := u.conf
	named := wearNamed(uids, units)
	var r wearRead
	u.unlocked(func() { r = readWear(conf, monoSeconds(), known, named) })
	if r.mono > 0 {
		u.stats.wear(r, uids, units)
	}
}
