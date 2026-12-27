package main

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// wearUnit: a /proc and /sys tree as the head unit has them, and its boot id.
type wearUnit struct {
	t    *testing.T
	dir  string
	conf map[string]string
}

func newWearUnit(t *testing.T) *wearUnit {
	w := &wearUnit{t: t, dir: t.TempDir()}
	w.conf = map[string]string{"proc_dir": filepath.Join(w.dir, "proc"), "sys_dir": filepath.Join(w.dir, "sys"),
		"boot_id": filepath.Join(w.dir, "boot_id")}
	w.file("boot_id", "boot-1\n")
	return w
}

func (w *wearUnit) file(rel, text string) {
	w.t.Helper()
	writeFiles(w.t, w.dir, map[string]string{rel: text})
}

// disk: /proc/diskstats with the eMMC's sectors written (a 2026-11-24 head unit's lines otherwise).
func (w *wearUnit) disk(sectors int) {
	w.file("proc/diskstats", fmt.Sprintf(" 179       0 mmcblk0 36078 4850 4297530 59494 17317 90797 %d 263184 0 41841 322654\n", sectors)+
		" 179      10 mmcblk0p10 13102 1681 1240554 17482 16509 90717 2014656 262141 0 29129 279603\n"+
		"   8       0 sda 2328 188 464284 35798 1687 162150 1475728 120828 0 44146 156496\n")
}

// proc: a process: its stat (start time), status (uid), cgroup (unit) and io (write_bytes).
func (w *wearUnit) proc(pid int, comm string, start, uid int, cgroup string, written float64) {
	w.child(pid, 1, comm, start, uid, cgroup, written)
}

func (w *wearUnit) child(pid, ppid int, comm string, start, uid int, cgroup string, written float64) {
	d := fmt.Sprintf("proc/%d/", pid)
	w.file(d+"stat", fmt.Sprintf("%d (%s) S %d %d %d 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 4 0 %d 12345678 900 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 1 0 0 0 0 0\n", pid, comm, ppid, pid, pid, start))
	w.file(d+"status", fmt.Sprintf("Name:\t%s\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t%d\nPid:\t%d\nPPid:\t1\nUid:\t%d\t%d\t%d\t%d\nGid:\t%d\t%d\t%d\t%d\n", comm, pid, pid, uid, uid, uid, uid, uid, uid, uid, uid))
	w.file(d+"cgroup", cgroup)
	w.file(d+"io", fmt.Sprintf("rchar: 1\nwchar: 2\nsyscr: 3\nsyscw: 4\nread_bytes: 5\nwrite_bytes: %.0f\ncancelled_write_bytes: 0\n", written))
}

func (w *wearUnit) gone(pid int) { os.RemoveAll(filepath.Join(w.dir, fmt.Sprintf("proc/%d", pid))) }

func (w *wearUnit) link(rel, target string) {
	w.t.Helper()
	p := filepath.Join(w.dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		w.t.Fatal(err)
	}
	os.Remove(p)
	if err := os.Symlink(target, p); err != nil {
		w.t.Fatal(err)
	}
}

// the sysfs paths of the head unit's eMMC, its HDD on the ATA bus and a USB drive
var busPath = map[string]string{
	"mmc": "devices/pci0000:00/0000:00:1c.0/mmc_host/mmc0/mmc0:0001/block/",
	"ata": "devices/pci0000:00/0000:00:12.0/ata1/host0/target0:0:0/0:0:0:0/block/",
	"usb": "devices/pci0000:00/0000:00:15.0/usb1/1-2/1-2:1.0/host2/target2:0:0/2:0:0:0/block/",
}

// block: a disk's /sys/block link and its partitions' /sys/dev/block links (major:minor -> partition).
func (w *wearUnit) block(disk, bus string, parts map[string]string) {
	w.link("sys/block/"+disk, "../"+busPath[bus]+disk)
	for dev, part := range parts {
		w.link("sys/dev/block/"+dev, "../../"+busPath[bus]+disk+"/"+part)
	}
}

// disks: /proc/diskstats with each disk's sectors written, a partition of each too.
func (w *wearUnit) disks(sectors map[string]int) {
	text := ""
	for _, d := range sortedKeys(sectors) {
		text += fmt.Sprintf("   8       0 %s 2328 188 464284 35798 1687 162150 %d 120828 0 44146 156496\n", d, sectors[d])
		text += fmt.Sprintf("   8       1 %s1 2328 188 464284 35798 1687 162150 %d 120828 0 44146 156496\n", d, sectors[d]/2)
	}
	w.file("proc/diskstats", text)
}

// fd: a file a process holds open: what it points to, its position, flags (octal) and mount id.
func (w *wearUnit) fd(pid, fd int, target string, pos float64, flags string, mnt int) {
	w.link(fmt.Sprintf("proc/%d/fd/%d", pid, fd), target)
	w.file(fmt.Sprintf("proc/%d/fdinfo/%d", pid, fd), fmt.Sprintf("pos:\t%.0f\nflags:\t%s\nmnt_id:\t%d\n", pos, flags, mnt))
}

// mounts: the head unit's mounts (the updater's mountinfo) and the disks under them.
func (w *wearUnit) mounts() {
	w.file("proc/self/mountinfo", strings.Join([]string{
		"25 1 179:3 / / ro,relatime shared:1 - ext4 /dev/root ro",
		"30 25 179:10 / /var/opt rw,noatime shared:5 - ext4 /dev/mmcblk0p10 rw,data=ordered",
		"31 30 0:40 / /var/opt/public rw,relatime shared:6 - ecryptfs /var/opt/.public rw,ecryptfs_sig=0123",
		"40 25 8:1 / /mnt/data ro,noatime shared:9 - ext4 /dev/sda1 ro",
		"41 25 8:2 / /mnt/share rw,noatime shared:10 master:3 - ext4 /dev/sda2 rw",
		"50 25 8:17 / /media/usb0 rw,nosuid shared:11 - texfat /dev/sdb1 rw",
		"60 25 0:22 / /tmp rw shared:2 - tmpfs tmpfs rw",
	}, "\n")+"\n")
	w.block("mmcblk0", "mmc", map[string]string{"179:3": "mmcblk0p3", "179:10": "mmcblk0p10"})
	w.block("sda", "ata", map[string]string{"8:1": "sda1", "8:2": "sda2"})
	w.block("sdb", "usb", map[string]string{"8:17": "sdb1"})
}

func v1(unit string) string {
	return "3:cpu,cpuacct:/\n2:memory:/\n1:name=systemd:" + unit + "\n0::/\n"
}

func TestCgroupUnit(t *testing.T) {
	for _, c := range []struct{ text, want string }{
		{v1("/system.slice/robertn-ampel.service"), "robertn-ampel.service"},
		{v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), "oapcontroller.service"},
		{v1("/system.slice/acme.service/worker"), "acme.service"},
		{v1("/init.scope"), ""},
		{v1("/"), ""},
		{"0::/system.slice/mgu-uplink.service\n", "mgu-uplink.service"},
		{"", ""},
	} {
		if got := cgroupUnit(strings.Split(c.text, "\n")); got != c.want {
			t.Errorf("cgroupUnit(%q) = %q, want %q", c.text, got, c.want)
		}
	}
}

func TestReadWear(t *testing.T) {
	w := newWearUnit(t)
	w.disk(2045544)
	w.proc(3901, "node", 700, 12239, v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), 24723456)
	w.proc(9673, "robertn-ampel", 900, 0, v1("/system.slice/robertn-ampel.service"), 948404224)
	w.proc(620, "jbd2/mmcblk0p10", 10, 0, v1("/"), 17575936)
	w.child(77, 3901, "a) b", 50, 0, v1("/system.slice/odd.service"), 1)
	w.file("proc/78/stat", "78 (gone) S 1")
	w.file("proc/self/io", "write_bytes: 1\n")
	r := readWear(w.conf, 42.5, map[int]wearProc{620: {start: "10", uid: 7, unit: "jbd.service"}, 3901: {start: "1"}}, nil)
	if r.boot != "boot-1" || r.mono != 42.5 || r.disk != 2045544 {
		t.Errorf("readWear: boot, mono, disk: %q %v %v", r.boot, r.mono, r.disk)
	}
	want := map[int]wearProc{
		3901: {start: "700", ppid: 1, uid: 12239, unit: "oapcontroller.service", bytes: 24723456},
		9673: {start: "900", ppid: 1, uid: 0, unit: "robertn-ampel.service", bytes: 948404224},
		620:  {start: "10", ppid: 1, uid: 7, unit: "jbd.service", bytes: 17575936},
		77:   {start: "50", ppid: 3901, uid: 0, unit: "odd.service", bytes: 1},
	}
	if !reflect.DeepEqual(r.procs, want) {
		t.Errorf("readWear: the processes (uid and unit read only for one not known by its start):\n%+v\nwant\n%+v", r.procs, want)
	}
	if len(r.devs) != 0 {
		t.Errorf("readWear: a disk whose bus is not known is not counted: %v", r.devs)
	}
	// the HDD and a USB drive, by the bus they are on; the eMMC; partitions and other disks passed over
	w.block("sda", "ata", nil)
	w.block("sdb", "usb", nil)
	w.disks(map[string]int{"mmcblk0": 900, "sda": 1475728, "sdb": 64, "loop0": 5})
	if r := readWear(w.conf, 1, nil, nil); r.disk != 900 || !reflect.DeepEqual(r.devs, map[string]wearDev{"sda": {"hdd", 1475728}, "sdb": {"usb", 64}}) {
		t.Errorf("readWear: the disks: %v %v", r.disk, r.devs)
	}
	os.Remove(filepath.Join(w.dir, "proc/diskstats"))
	if r := readWear(w.conf, 1, nil, nil); r.disk != -1 || len(r.devs) != 0 || len(r.procs) != 4 {
		t.Errorf("readWear: no diskstats: %v %d", r.disk, len(r.procs))
	}
}

func TestEmmcLife(t *testing.T) {
	w := newWearUnit(t)
	if got := emmcLife(w.conf); len(got) != 0 {
		t.Errorf("emmcLife: none without the files: %v", got)
	}
	w.file("sys/block/mmcblk0/device/life_time", "0x01 0x02\n")
	w.file("sys/block/mmcblk0/device/pre_eol_info", "0x01\n")
	if got := emmcLife(w.conf); !reflect.DeepEqual(got, O{"life_a": 1.0, "life_b": 2.0, "pre_eol": 1.0}) {
		t.Errorf("emmcLife: %v", got)
	}
	w.file("sys/block/mmcblk0/device/life_time", "0x0b zz\n")
	w.file("sys/block/mmcblk0/device/pre_eol_info", "0x100\n")
	if got := emmcLife(w.conf); !reflect.DeepEqual(got, O{"life_a": 11.0}) {
		t.Errorf("emmcLife: a value that is not a byte is left out: %v", got)
	}
}

func TestWear(t *testing.T) {
	w := newWearUnit(t)
	file := filepath.Join(w.dir, "state", "stats.json")
	writes := 0
	write := func(f, text string) error {
		writes++
		return writeDurable(f, text)
	}
	os.MkdirAll(filepath.Dir(file), 0o755)
	s := newStats(file, write, func(string) {})
	game := wearRef{"doom", "owner/games"}
	updater := wearRef{"mgu-updater", "robertnisipeanu/mgu-store"}
	uids := map[int]wearRef{12239: game}
	units := map[string]wearRef{"mgu-updater.service": updater}
	sample := func(s *stats, mono float64) {
		s.wear(readWear(w.conf, mono, nil, nil), uids, units)
	}
	counts := func(s *stats) (written, secs, other float64, by map[string]float64) {
		st := s.d.Storage
		by = map[string]float64{}
		for _, x := range st.Writes {
			by[x.ID+" "+x.Src] = x.Bytes
		}
		return st.Written, st.Secs, st.Other, by
	}
	const M = 1e6

	w.disk(1000)
	w.proc(10, "node", 100, 12239, v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), 5*M)
	w.proc(11, "mgu-updaterd", 90, 0, v1("/system.slice/mgu-updater.service"), 1*M)
	w.proc(12, "robertn-ampel", 95, 0, v1("/system.slice/robertn-ampel.service"), 100*M)
	sample(s, 600)
	if wr, secs, other, by := counts(s); wr != 0 || secs != 0 || other != 0 || len(by) != 0 || writes != 1 {
		t.Errorf("wear: the first sample counts nothing and is written: %v %v %v %v (%d writes)", wr, secs, other, by, writes)
	}

	// a minute later: what each wrote since; a new process all it wrote; one gone, nothing
	w.disk(1000 + 20000)
	w.proc(10, "node", 100, 12239, v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), 7*M)
	w.proc(11, "mgu-updaterd", 90, 0, v1("/system.slice/mgu-updater.service"), 1.5*M)
	w.gone(12)
	w.proc(13, "sh", 650, 0, v1("/system.slice/mgu-updater.service"), 0.25*M)
	w.proc(14, "jbd2/mmcblk0p10", 2, 0, v1("/"), 3*M)
	sample(s, 660)
	wr, secs, other, by := counts(s)
	if wr != 20000*512 || secs != 60 || other != 3*M ||
		!reflect.DeepEqual(by, map[string]float64{"doom owner/games": 2 * M, "mgu-updater robertnisipeanu/mgu-store": 0.75 * M}) {
		t.Errorf("wear: a minute's writes: %v %v %v %v", wr, secs, other, by)
	}
	if writes != 1 {
		t.Errorf("wear: not written each sample: %d", writes)
	}

	// a pid used again: the new process counts from nothing, for whom it is now
	w.proc(10, "robertn-ampel", 700, 0, v1("/system.slice/robertn-ampel.service"), 4*M)
	sample(s, 720)
	if _, _, other, by := counts(s); other != 7*M || by["doom owner/games"] != 2*M {
		t.Errorf("wear: a pid used again: %v %v", other, by)
	}
	for i := 0; i < storageSaveEvery-3; i++ {
		sample(s, 780+float64(i))
	}
	if writes != 2 {
		t.Errorf("wear: written every %d samples: %d writes", storageSaveEvery, writes)
	}

	// a restart within the boot: the eMMC goes on from what was written; the processes start again
	w.proc(10, "robertn-ampel", 700, 0, v1("/system.slice/robertn-ampel.service"), 9*M)
	w.proc(11, "mgu-updaterd", 90, 0, v1("/system.slice/mgu-updater.service"), 2*M)
	sample(s, 800)
	if writes != 2 {
		t.Fatalf("wear: %d writes", writes)
	}
	w.disk(21000 + 2000)
	s2 := newStats(file, write, func(string) {})
	sample(s2, 900)
	wr, secs, other, by = counts(s2)
	if wr != 22000*512 || secs != 300 || other != 7*M || by["mgu-updater robertnisipeanu/mgu-store"] != 0.75*M {
		t.Errorf("wear: after a restart: %v %v %v %v", wr, secs, other, by)
	}
	w.proc(11, "mgu-updaterd", 90, 0, v1("/system.slice/mgu-updater.service"), 3*M)
	sample(s2, 960)
	if _, _, _, by := counts(s2); by["mgu-updater robertnisipeanu/mgu-store"] != 1.75*M {
		t.Errorf("wear: after a restart, from its first sample: %v", by)
	}
	s2.save() // the daemon stops

	// a new boot: everything since it, the processes' too
	w.file("boot_id", "boot-2\n")
	w.disk(500)
	for _, pid := range []int{10, 11, 13, 14} {
		w.gone(pid)
	}
	w.proc(20, "node", 30, 12239, v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), 1*M)
	s3 := newStats(file, write, func(string) {})
	sample(s3, 40)
	wr, secs, _, by = counts(s3)
	if wr != (22000+500)*512 || secs != 360+40 || by["doom owner/games"] != 3*M {
		t.Errorf("wear: a new boot: %v %v %v", wr, secs, by)
	}

	// off: dropped, and nothing taken until it is on again; then counting starts at the next sample
	if err := s3.set(false); err != nil {
		t.Fatal(err)
	}
	sample(s3, 100)
	if s3.d.Storage != nil || strings.Contains(fileText(t, file), "storage") {
		t.Errorf("wear: off: %+v", s3.d.Storage)
	}
	if err := s3.set(true); err != nil {
		t.Fatal(err)
	}
	w.disk(900)
	sample(s3, 160)
	w.disk(1000)
	w.proc(20, "node", 30, 12239, v1("/oap.slice/oap-foreground.slice/oapcontroller.service"), 1.5*M)
	sample(s3, 220)
	wr, secs, _, by = counts(s3)
	if wr != 100*512 || secs != 60 || by["doom owner/games"] != 0.5*M {
		t.Errorf("wear: on again: %v %v %v", wr, secs, by)
	}
}

// TestWearReaped: a child's writes counted once when its parent waits for
// it; a component named after its process started counts from then.
func TestWearReaped(t *testing.T) {
	w := newWearUnit(t)
	s := newStats(filepath.Join(w.dir, "stats.json"), func(string, string) error { return nil }, func(string) {})
	updater := wearRef{"mgu-updater", "installer"}
	units := map[string]wearRef{"mgu-updater.service": updater}
	sample := func(mono float64) map[string]float64 {
		s.wear(readWear(w.conf, mono, nil, nil), nil, units)
		by := map[string]float64{"other": s.d.Storage.Other}
		for _, x := range s.d.Storage.Writes {
			by[x.ID] = x.Bytes
		}
		return by
	}
	const M = 1e6
	cg := v1("/system.slice/mgu-updater.service")
	w.disk(0)
	w.proc(50, "mgu-updaterd", 10, 0, cg, 10*M)
	w.child(51, 50, "mgu-deploy.sh", 20, 0, cg, 2*M)
	w.proc(60, "pub-tool", 30, 0, v1("/system.slice/pub-tool.service"), 1*M)
	sample(100)
	w.child(51, 50, "mgu-deploy.sh", 20, 0, cg, 3*M)
	w.proc(60, "pub-tool", 30, 0, v1("/system.slice/pub-tool.service"), 2*M)
	if by := sample(160); by["mgu-updater"] != 1*M || by["other"] != 1*M {
		t.Errorf("wear: a child while it runs: %v", by)
	}
	// the child ends, having written 1 MB more, and the updater waits for it: its 4 MB join the updater's 0.5 MB
	w.gone(51)
	w.proc(50, "mgu-updaterd", 10, 0, cg, 10*M+4*M+0.5*M)
	units["pub-tool.service"] = wearRef{"pub-tool", "owner/games"}
	w.proc(60, "pub-tool", 30, 0, v1("/system.slice/pub-tool.service"), 5*M)
	if by := sample(220); by["mgu-updater"] != 2.5*M || by["other"] != 1*M || by["pub-tool"] != 3*M {
		t.Errorf("wear: a child the updater waited for counts once; a tool named since counts from then: %v", by)
	}
}

func fileText(t *testing.T, file string) string {
	t.Helper()
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestStorageBody(t *testing.T) {
	dir := t.TempDir()
	s := newStats(filepath.Join(dir, "stats.json"), func(string, string) error { return nil }, func(string) {})
	named := []any{O{"id": "doom", "src": "owner/games"}, O{"id": "mgu-updater", "src": "installer"}}
	if got := s.storageBody(O{}, named); got != nil {
		t.Errorf("storage: nothing known, none: %v", got)
	}
	if got := s.storageBody(O{"life_a": 1.0, "life_b": 300.0, "pre_eol": 1.5}, named); !reflect.DeepEqual(got, O{"life_a": 1.0}) {
		t.Errorf("storage: only the life values that are bytes: %v", got)
	}
	s.d.Storage = &statsStorage{Boot: "b", Disk: 10, Mono: 100, Written: 1234.6e6, Secs: 5*3600 + 200, Other: 10e6,
		Writes: []storageWrite{{ID: "doom", Src: "owner/games", Bytes: 948.4e6}, {ID: "hidden", Src: "owner/games", Bytes: 50e6}, {ID: "mgu-updater", Src: "installer", Bytes: 0.4e6}}}
	for i := 0; i < 60; i++ {
		s.d.Storage.Writes = append(s.d.Storage.Writes, storageWrite{ID: fmt.Sprintf("app%02d", i), Src: "owner/many", Bytes: float64(100-i) * 1e6})
		named = append(named, O{"id": fmt.Sprintf("app%02d", i), "src": "owner/many"})
	}
	got := s.storageBody(O{"life_a": 2.0, "life_b": 1.0, "pre_eol": 1.0}, named)
	list := got["writes"].([]any)
	if len(list) != storageMaxWrites || !reflect.DeepEqual(list[0], O{"id": "doom", "src": "owner/games", "mb": 948.0, "emmc": 0.0, "hdd": 0.0, "usb": 0.0}) ||
		!reflect.DeepEqual(list[1], O{"id": "app00", "src": "owner/many", "mb": 100.0, "emmc": 0.0, "hdd": 0.0, "usb": 0.0}) {
		t.Errorf("storage: the largest %d, in MB: %v", storageMaxWrites, list)
	}
	// other: its own, one not named now (50), one under 1 MB (0.4), the 11 past the 50th (51..41 MB)
	if got["written_mb"] != 1235.0 || got["hours"] != 5.1 || got["other_mb"] != 566.0 || got["life_a"] != 2.0 || got["pre_eol"] != 1.0 {
		t.Errorf("storage: %v", got)
	}
	if len(toJSON(O{"storage": got})) > 4096 {
		t.Errorf("storage: at its most, it stays small: %d bytes", len(toJSON(got)))
	}
	// a ping over its size: the smallest writes go to other_mb until it fits
	long := strings.Repeat("x", 60)
	named = nil
	s.d.Storage.Writes = nil
	for i := 0; i < 50; i++ {
		id, src := fmt.Sprintf("%s%02d", long, i), "owner/"+strings.Repeat("r", 90)
		s.d.Storage.Writes = append(s.d.Storage.Writes, storageWrite{ID: id, Src: src, Bytes: float64(200-i) * 1e6})
		named = append(named, O{"id": id, "src": src})
	}
	s.d.Storage.Other = 0
	priv := parsed(t, `{"state":"patched","mainapp":"8.3.2","fingerprint":"0123456789abcdef","version":"1.7.7","edits":[{"id":"crash-gate","result":"applied"}]}`)
	ping := s.body(O{"named": named, "mainapp": priv}, 1764504000000)
	big := obj(ping["storage"])
	n := len(arr(big["writes"]))
	if size := len(toJSON(ping)); size > statsMaxBytes || n == 0 || n == 50 || obj(obj(ping["mainapp"])["edits"]) == nil {
		t.Errorf("storage: a ping over its size: %d bytes, %d writes, mainapp %v", size, n, ping["mainapp"])
	}
	kept := 0.0
	for _, x := range arr(big["writes"]) {
		kept += numOf(obj(x)["mb"])
	}
	if kept+numOf(big["other_mb"]) != (200+151)*50/2 {
		t.Errorf("storage: what is left out counts as other: %v + %v", kept, big["other_mb"])
	}
	s.d.Storage.Disk = -1
	if _, ok := s.storageBody(O{}, named)["written_mb"]; ok {
		t.Error("storage: no written_mb when the eMMC's count was not read")
	}
}

func TestStorageSent(t *testing.T) {
	dir := t.TempDir()
	s := newStats(filepath.Join(dir, "stats.json"), writeDurable, func(string) {})
	s.d.Storage = &statsStorage{Boot: "b", Disk: 10, Mono: 100, Written: 100e6, Trim: 40e6, Secs: 3600, Other: 5e6,
		Writes: []storageWrite{{ID: "doom", Src: "owner/games", Bytes: 20e6}}}
	body := s.body(O{"named": []any{O{"id": "doom", "src": "owner/games"}}}, 1764504000000)
	if !reflect.DeepEqual(body["storage"], O{"written_mb": 100.0, "trim_mb": 40.0, "hours": 1.0, "writes": []any{O{"id": "doom", "src": "owner/games", "mb": 20.0, "emmc": 0.0, "hdd": 0.0, "usb": 0.0}}, "other_mb": 5.0}) {
		t.Errorf("storage in the ping: %v", body["storage"])
	}
	// while it is on its way: another minute
	st := s.d.Storage
	st.Written += 3e6
	st.Trim += 1e6
	st.Secs += 60
	st.add(&wearRef{"doom", "owner/games"}, 1e6, nil)
	st.add(&wearRef{"other", "owner/games"}, 2e6, nil)
	st.add(nil, 1e6, nil)
	s.sent(body, 1764504000000)
	if st := s.d.Storage; st.Written != 3e6 || st.Trim != 1e6 || st.Secs != 60 || st.Other != 1e6 ||
		!reflect.DeepEqual(st.Writes, []storageWrite{{ID: "doom", Src: "owner/games", Bytes: 1e6}, {ID: "other", Src: "owner/games", Bytes: 2e6}}) {
		t.Errorf("storage: what got through taken off, what came after kept: %+v", st)
	}
	// kept as written, read back the same
	again := newStats(filepath.Join(dir, "stats.json"), writeDurable, func(string) {})
	if !reflect.DeepEqual(again.d.Storage, s.d.Storage) {
		t.Errorf("storage read back: %+v\n%+v", again.d.Storage, s.d.Storage)
	}
	bad := readStorage(map[string]any{"disk": -1.0, "written": -5.0, "secs": "x", "writes": []any{
		map[string]any{"id": "ok", "src": "installer", "bytes": 1.0}, map[string]any{"id": "../x", "src": "a/b", "bytes": 1.0},
		map[string]any{"id": "x", "src": "https://example.com", "bytes": 1.0}, map[string]any{"id": "y", "src": "a/b", "bytes": -1.0}}})
	if bad.Disk != -1 || bad.Written != 0 || bad.Secs != 0 || !reflect.DeepEqual(bad.Writes, []storageWrite{{ID: "ok", Src: "installer", Bytes: 1}}) {
		t.Errorf("readStorage: checked: %+v", bad)
	}
}

func TestWearNames(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"oap_root": filepath.Join(dir, "oap"), "mainapp_uid": "12201", "tool_root": filepath.Join(dir, "opt"),
		"store_app": "robertn_store"}
	put := func(rel, text string) {
		t.Helper()
		writeFiles(t, dir, map[string]string{rel: text})
	}
	put("oap/oap_12201/data/apps/robertn_store.json", `{"userId":12210}`)
	put("oap/oap_12201/data/apps/doom.json", `{"userId":"12239"}`)
	put("oap/oap_12201/data/apps/secret-app.json", `{"userId":12240}`)
	put("opt/mgu-updater/current/component.json", `{"id":"mgu-updater","units":[{"name":"mgu-updater.service"}]}`)
	put("opt/mgu-render/current/component.json", `{"id":"mgu-render","units":[{"name":"mgu-render.socket"},{"name":"mgu-render.service"}]}`)
	put("opt/pub-tool/current/component.json", `{"id":"pub-tool","units":[{"name":"pub-tool.service"}]}`)
	put("opt/hidden-tool/current/component.json", `{"id":"hidden-tool","units":[{"name":"hidden-tool.service"}]}`)
	u := &updater{conf: conf, src: map[string]*runtime{
		"mgu-store": {public: true, components: []O{{"id": "mgu-render"}, {"id": "robertn_store"}}},
		"games":     {public: true, components: []O{{"id": "doom"}, {"id": "pub-tool"}}},
		"sec":       {public: false, components: []O{{"id": "secret-app"}, {"id": "hidden-tool"}}}},
		stored: []O{{"id": "mgu-store", "type": "github", "repo": "robertnisipeanu/mgu-store"}, {"id": "games", "type": "github", "repo": "owner/games"},
			{"id": "sec", "type": "github", "repo": "owner/secret"}},
		origins: O{"mgu-render": O{"source": "mgu-store"}, "robertn_store": O{"source": "mgu-store"}, "doom": O{"source": "games"},
			"pub-tool": O{"source": "games"}, "secret-app": O{"source": "sec"}, "hidden-tool": O{"source": "sec"}}, aliases: O{}}
	uids, units := u.wearNames()
	store := wearRef{"robertn_store", "robertnisipeanu/mgu-store"}
	if !reflect.DeepEqual(uids, map[int]wearRef{12210: store, 12239: {"doom", "owner/games"}}) {
		t.Errorf("wearNames: app uids: %v", uids)
	}
	if !reflect.DeepEqual(units, map[string]wearRef{"mgu-updater.service": {"mgu-updater", "installer"},
		"mgu-render.service": {"mgu-render", "robertnisipeanu/mgu-store"}, "pub-tool.service": {"pub-tool", "owner/games"}}) {
		t.Errorf("wearNames: tool units (none of a private source's): %v", units)
	}
}

func TestDiskKind(t *testing.T) {
	for _, c := range []struct{ target, want string }{
		{"../" + busPath["mmc"] + "mmcblk0", "emmc"},
		{"../../" + busPath["mmc"] + "mmcblk0/mmcblk0p10", "emmc"},
		{"../" + busPath["ata"] + "sda", "hdd"},
		{"../../" + busPath["ata"] + "sda/sda2", "hdd"},
		{"../../" + busPath["usb"] + "sdb/sdb1", "usb"},
		{"../" + busPath["mmc"] + "mmcblk1", ""},
		{"../devices/virtual/block/loop0", ""},
		{"../devices/platform/scsi/host9/target9:0:0/9:0:0:0/block/sdc", "hdd"},
		{"", ""},
	} {
		if got := diskKind(c.target); got != c.want {
			t.Errorf("diskKind(%q) = %q, want %q", c.target, got, c.want)
		}
	}
}

// TestReadWearOpenFiles: the files a named component's process holds
// open for writing, each on its kind of disk, looked at only when it wrote.
func TestReadWearOpenFiles(t *testing.T) {
	w := newWearUnit(t)
	w.mounts()
	app := v1("/oap.slice/oap-foreground.slice/oapcontroller.service")
	named := func(uid int, unit string) bool { return uid == 12239 || unit == "pub-tool.service" }
	// a recorder: its clip on the USB drive, a log under /var/opt/public (ecryptfs over the eMMC), a file only read,
	// one in /tmp (not a disk), a socket and a pipe
	w.proc(100, "node", 700, 12239, app, 30e6)
	w.fd(100, 3, "/media/usb0/BimmerVision/clip.mp4", 21e6, "0101001", 50)
	w.fd(100, 4, "/var/opt/public/oap/x/db.sqlite", 4096, "0100000", 31)
	w.fd(100, 6, "/var/opt/public/oap/x/log.txt", 300, "02102001", 31)
	w.fd(100, 7, "/tmp/x", 10, "01", 60)
	w.link("proc/100/fd/8", "socket:[1234]")
	w.link("proc/100/fd/9", "pipe:[99]")
	// another process of no named component that wrote: not looked at
	w.proc(101, "Telematics", 50, 0, v1("/system.slice/telematics.service"), 9e6)
	w.fd(101, 3, "/mnt/share/tm/dumm/x", 10, "01", 41)
	// a named one that wrote nothing since: not looked at, what it had kept
	w.proc(102, "pub-tool", 60, 0, v1("/system.slice/pub-tool.service"), 2e6)
	w.fd(102, 3, "/mnt/share/x", 10, "01", 41)
	// one in its own mount namespace: a mount the updater does not have
	w.proc(103, "pub-tool", 61, 0, v1("/system.slice/pub-tool.service"), 1e6)
	w.fd(103, 3, "/data/rec.ts", 500, "02", 70)
	w.file("proc/103/mountinfo", "70 1 8:2 /rec /data rw shared:1 - ext4 /dev/sda2 rw\n")
	known := map[int]wearProc{
		100: {start: "700", uid: 12239, unit: "oapcontroller.service", bytes: 10e6,
			fds: map[string]float64{"3 /media/usb0/BimmerVision/clip.mp4": 1e6, "6 /var/opt/public/oap/x/log.txt": 100}},
		102: {start: "60", unit: "pub-tool.service", bytes: 2e6, fds: map[string]float64{"3 /mnt/share/x": 5}},
	}
	r := readWear(w.conf, 1, known, named)
	if p := r.procs[100]; !reflect.DeepEqual(p.on, map[string]float64{"usb": 20e6, "emmc": 200}) ||
		!reflect.DeepEqual(p.fds, map[string]float64{"3 /media/usb0/BimmerVision/clip.mp4": 21e6, "6 /var/opt/public/oap/x/log.txt": 300}) {
		t.Errorf("readWear: the recorder's files open for writing: %v %v", p.on, p.fds)
	}
	if p := r.procs[101]; p.on != nil || p.fds != nil {
		t.Errorf("readWear: a process of no named component is not looked at: %v", p.on)
	}
	if p := r.procs[102]; p.on != nil || !reflect.DeepEqual(p.fds, known[102].fds) {
		t.Errorf("readWear: one that wrote nothing is not looked at: %v %v", p.on, p.fds)
	}
	if p := r.procs[103]; !reflect.DeepEqual(p.on, map[string]float64{"hdd": 500}) {
		t.Errorf("readWear: a mount of its own namespace; a file not seen before moved its position: %v", p.on)
	}
}

// TestWearKinds: a component's writes shared among the kinds of disk.
func TestWearKinds(t *testing.T) {
	w := newWearUnit(t)
	w.mounts()
	s := newStats(filepath.Join(w.dir, "stats.json"), func(string, string) error { return nil }, func(string) {})
	game := wearRef{"rec", "owner/games"}
	uids := map[int]wearRef{12239: game}
	sample := func(mono float64) storageWrite {
		s.wear(readWear(w.conf, mono, s.pids, wearNamed(uids, nil)), uids, nil)
		for _, x := range s.d.Storage.Writes {
			if x.ID == "rec" {
				return x
			}
		}
		return storageWrite{}
	}
	const M = 1e6
	app := v1("/oap.slice/oap-foreground.slice/oapcontroller.service")
	w.disks(map[string]int{"mmcblk0": 0})
	w.proc(100, "node", 700, 12239, app, 10*M)
	w.fd(100, 3, "/media/usb0/clip1.mp4", 1*M, "0101001", 50)
	sample(60)
	// all to the USB drive, the only disk it holds a file open for writing on
	w.proc(100, "node", 700, 12239, app, 30*M)
	w.fd(100, 3, "/media/usb0/clip1.mp4", 21*M, "0101001", 50)
	if got := sample(120); got.Bytes != 20*M || got.Usb != 20*M || got.Emmc != 0 {
		t.Errorf("wear: one kind of disk: %+v", got)
	}
	// on two kinds: by how far each moved
	w.proc(100, "node", 700, 12239, app, 40*M)
	w.fd(100, 3, "/media/usb0/clip1.mp4", 27*M, "0101001", 50)
	w.fd(100, 6, "/var/opt/public/oap/x/log.txt", 2*M, "02102001", 31)
	if got := sample(180); got.Bytes != 30*M || got.Usb != 27.5*M || got.Emmc != 2.5*M {
		t.Errorf("wear: on two kinds, a file new since the last look by its position: %+v", got)
	}
	w.proc(100, "node", 700, 12239, app, 50*M)
	w.fd(100, 3, "/media/usb0/clip1.mp4", 33*M, "0101001", 50)
	w.fd(100, 6, "/var/opt/public/oap/x/log.txt", 4*M, "02102001", 31)
	if got := sample(240); got.Bytes != 40*M || got.Usb != 35*M || got.Emmc != 5*M {
		t.Errorf("wear: two kinds, by how far each moved: %+v", got)
	}
	// none open: the kind the component last wrote to alone, for any of its processes
	os.RemoveAll(filepath.Join(w.dir, "proc/100/fd"))
	w.proc(100, "node", 700, 12239, app, 55*M)
	if got := sample(300); got.Bytes != 45*M || got.Usb != 40*M {
		t.Errorf("wear: none open, the kind the component last wrote to alone: %+v", got)
	}
	w.proc(101, "node", 800, 12239, app, 3*M)
	if got := sample(360); got.Bytes != 48*M || got.Usb != 43*M || got.Emmc != 5*M {
		t.Errorf("wear: a new process holding none: %+v", got)
	}
	// a component that never wrote to one kind alone: a disk not known
	uids[12240] = wearRef{"tool", "owner/games"}
	w.proc(102, "node", 900, 12240, app, 2*M)
	sample(420)
	tool := storageWrite{}
	for _, x := range s.d.Storage.Writes {
		if x.ID == "tool" {
			tool = x
		}
	}
	if tool.Bytes != 2*M || tool.Emmc+tool.Hdd+tool.Usb != 0 {
		t.Errorf("wear: no disk known: %+v", tool)
	}
	// Two processes of the game write to different disks in one sample.
	w.proc(100, "node", 700, 12239, app, 56*M)
	w.fd(100, 4, "/mnt/share/game", M, "0101001", 41)
	w.proc(101, "node", 800, 12239, app, 4*M)
	w.fd(101, 5, "/var/opt/public/game", M, "0101001", 31)
	if got := sample(480); got.Hdd != M || got.Emmc != 6*M || got.Usb != 43*M {
		t.Fatalf("wear: separate writes to HDD and eMMC: %+v", got)
	}
	w.proc(103, "node", 950, 12239, app, 2*M)
	if got := sample(540); got.Hdd != M || got.Emmc != 6*M || got.Usb != 45*M {
		t.Errorf("wear: mixed writes should preserve the USB fallback: %+v", got)
	}
}

// TestWearDisks: what is written to the HDD and USB drives.
func TestWearDisks(t *testing.T) {
	w := newWearUnit(t)
	file := filepath.Join(w.dir, "stats.json")
	s := newStats(file, writeDurable, func(string) {})
	w.block("sda", "ata", nil)
	w.block("sdb", "usb", nil)
	w.block("sdc", "usb", nil)
	sample := func(s *stats, mono float64, sectors map[string]int) *statsStorage {
		w.disks(sectors)
		s.wear(readWear(w.conf, mono, nil, nil), nil, nil)
		return s.d.Storage
	}
	st := sample(s, 60, map[string]int{"mmcblk0": 1000, "sda": 100, "sdb": 50})
	if st.Hdd != 0 || st.Usb != 0 || !st.HddSeen || !st.UsbSeen {
		t.Errorf("wear: the first sample counts no disk, sees them: %+v", st)
	}
	// a USB drive plugged in since counts from nothing
	st = sample(s, 120, map[string]int{"mmcblk0": 1100, "sda": 300, "sdb": 70, "sdc": 10})
	if st.Written != 100*512 || st.Hdd != 200*512 || st.Usb != 30*512 {
		t.Errorf("wear: a minute's writes to each disk: %+v", st)
	}
	// one pulled out; another in sdc's place, counting less
	st = sample(s, 180, map[string]int{"mmcblk0": 1100, "sda": 300, "sdc": 5})
	if st.Usb != 35*512 || !reflect.DeepEqual(st.Devs, map[string]float64{"sda": 300, "sdc": 5}) {
		t.Errorf("wear: a drive pulled out and another in its place: %+v", st)
	}
	body := s.storageBody(O{}, nil)
	if body["written_mb"] != 0.0 || body["hdd_mb"] != 0.0 || body["usb_mb"] != 0.0 {
		t.Errorf("storage: the HDD and USB amounts: %v", body)
	}
	st.Hdd, st.Usb = 1234.6e6, 15e6
	body = s.storageBody(O{}, nil)
	if body["hdd_mb"] != 1235.0 || body["usb_mb"] != 15.0 {
		t.Errorf("storage: the HDD and USB amounts in MB: %v", body)
	}
	st.Hdd, st.Usb = st.Hdd+1e6, st.Usb+2e6
	s.wearSentOff()
	if st.Hdd != 1e6 || st.Usb != 2e6 || st.HddSeen || st.UsbSeen {
		t.Errorf("storage: what got through taken off; the disks seen again by the next sample: %+v", st)
	}
	sample(s, 240, map[string]int{"mmcblk0": 1100, "sda": 300})
	if body := s.storageBody(O{}, nil); body["hdd_mb"] != 1.0 || body["usb_mb"] != nil {
		t.Errorf("storage: no USB drive since: %v", body)
	}
	// kept as written, read back the same
	s.save()
	again := newStats(file, writeDurable, func(string) {})
	if !reflect.DeepEqual(again.d.Storage, s.d.Storage) {
		t.Errorf("storage read back:\n%+v\n%+v", again.d.Storage, s.d.Storage)
	}
	// counters an updater without the disks kept: none counted until the next sample
	again.d.Storage.Devs = nil
	st = sample(again, 300, map[string]int{"mmcblk0": 1100, "sda": 900})
	if st.Hdd != 1e6 || !reflect.DeepEqual(st.Devs, map[string]float64{"sda": 900}) {
		t.Errorf("wear: counters without the disks: %+v", st)
	}
	st = sample(again, 360, map[string]int{"mmcblk0": 1100, "sda": 1000})
	if st.Hdd != 1e6+100*512 {
		t.Errorf("wear: then counted: %+v", st)
	}
	// a new boot: everything since it
	w.file("boot_id", "boot-2\n")
	st = sample(again, 30, map[string]int{"mmcblk0": 10, "sda": 40, "sdb": 2})
	if st.Hdd != 1e6+140*512 || st.Usb != 2e6+2*512 {
		t.Errorf("wear: a new boot: %+v", st)
	}
}

func TestStorageBodyKinds(t *testing.T) {
	s := newStats(filepath.Join(t.TempDir(), "stats.json"), func(string, string) error { return nil }, func(string) {})
	s.d.Storage = &statsStorage{Disk: 10, Secs: 3600, Writes: []storageWrite{{"rec", "owner/games", 10.6e6, 5.5e6, 0, 5.1e6}}}
	got := arr(s.storageBody(O{}, []any{O{"id": "rec", "src": "owner/games"}})["writes"])
	if !reflect.DeepEqual(got, []any{O{"id": "rec", "src": "owner/games", "mb": 11.0, "emmc": 6.0, "hdd": 0.0, "usb": 5.0}}) {
		t.Errorf("storage: each kind rounded: %v", got)
	}
	s.d.Storage.Writes = []storageWrite{{"rec", "owner/games", 2.6e6, 0.9e6, 0.85e6, 0.85e6}}
	got = arr(s.storageBody(O{}, []any{O{"id": "rec", "src": "owner/games"}})["writes"])
	if !reflect.DeepEqual(got, []any{O{"id": "rec", "src": "owner/games", "mb": 3.0, "emmc": 1.0, "hdd": 1.0, "usb": 1.0}}) {
		t.Errorf("storage: the kinds rounded, together at most mb: %v", got)
	}
	s.d.Storage.Writes = []storageWrite{{"rec", "owner/games", 2.4e6, 0.8e6, 0.8e6, 0.8e6}}
	got = arr(s.storageBody(O{}, []any{O{"id": "rec", "src": "owner/games"}})["writes"])
	if k := obj(got[0]); k["emmc"].(float64)+k["hdd"].(float64)+k["usb"].(float64) != 2 {
		t.Errorf("storage: the largest kind gives way past mb: %v", got)
	}
	st := readStorage(map[string]any{"writes": []any{
		map[string]any{"id": "a", "src": "installer", "bytes": 10.0, "emmc": 4.0, "usb": 6.0},
		map[string]any{"id": "b", "src": "installer", "bytes": 10.0, "emmc": 8.0, "hdd": 8.0}}, "devs": map[string]any{"sda": 5.0, "../x": 1.0}})
	if !reflect.DeepEqual(st.Writes, []storageWrite{{"a", "installer", 10, 4, 0, 6}, {"b", "installer", 10, 5, 5, 0}}) ||
		!reflect.DeepEqual(st.Devs, map[string]float64{"sda": 5}) {
		t.Errorf("readStorage: the kinds, together at most the bytes: %+v %v", st.Writes, st.Devs)
	}
}

func TestWearTrims(t *testing.T) {
	w := newWearUnit(t)
	file := filepath.Join(w.dir, "stats.json")
	s := newStats(file, writeDurable, func(string) {})
	w.block("mmcblk0", "mmc", nil)
	w.block("sda", "ata", nil)
	w.block("sdb", "usb", nil)
	w.link("sys/block/dm-0", "../devices/virtual/block/dm-0")
	w.file("sys/devices/virtual/block/dm-0/slaves/sda", "")
	w.link("sys/block/zram0", "../devices/virtual/block/zram0")
	// sectors written by disk, and pgpgout's sectors of data (vmstat: KB; < 0: no vmstat)
	sample := func(s *stats, mono float64, sectors map[string]int, data int) *statsStorage {
		w.disks(sectors)
		if data >= 0 {
			w.file("proc/vmstat", fmt.Sprintf("nr_dirtied 1\npgpgin 4\npgpgout %d\npswpout 0\n", data/2))
		} else {
			os.Remove(filepath.Join(w.dir, "proc/vmstat"))
		}
		s.wear(readWear(w.conf, mono, nil, nil), nil, nil)
		return s.d.Storage
	}
	sample(s, 60, map[string]int{"mmcblk0": 1000, "sda": 100, "dm-0": 30, "zram0": 8}, 1000)
	// 300 on the eMMC, 50 on the HDD (40 of it through dm-0, counted again there),
	// swap to zram0 (not in pgpgout): 250 of data
	st := sample(s, 120, map[string]int{"mmcblk0": 1300, "sda": 150, "dm-0": 70, "zram0": 48}, 1250)
	if st.Written != 300*512 || st.Trim != 100*512 || st.Gaps != 0 {
		t.Errorf("wear: the eMMC's trims, disks on top of others and in memory left out: %+v", st)
	}
	// 30 sent but not yet done at the sample: counted at the next, the sum the same
	st = sample(s, 180, map[string]int{"mmcblk0": 1310, "sda": 150, "dm-0": 70, "zram0": 48}, 1290)
	if st.Trim != 70*512 {
		t.Errorf("wear: writes under way below 0 for a sample: %+v", st)
	}
	st = sample(s, 240, map[string]int{"mmcblk0": 1340, "sda": 150, "dm-0": 70, "zram0": 48}, 1290)
	if st.Written != 340*512 || st.Trim != 100*512 {
		t.Errorf("wear: then counted: %+v", st)
	}
	// a USB drive plugged in counts from nothing; pulled out, it takes nothing off
	sample(s, 300, map[string]int{"mmcblk0": 1340, "sda": 150, "sdb": 20, "dm-0": 70}, 1310)
	st = sample(s, 360, map[string]int{"mmcblk0": 1340, "sda": 150, "dm-0": 70}, 1310)
	if st.Trim != 100*512 {
		t.Errorf("wear: a USB drive plugged in and out: %+v", st)
	}
	if body := s.storageBody(O{}, nil); body["written_mb"] != 0.0 || body["trim_mb"] != 0.0 {
		t.Errorf("storage: the trims with the eMMC's MB: %v", body)
	}
	st.Written, st.Trim = 10e6, 12e6
	if body := s.storageBody(O{}, nil); body["trim_mb"] != 10.0 {
		t.Errorf("storage: trims at most the eMMC's MB: %v", body)
	}
	st.Trim = -1e6
	if body := s.storageBody(O{}, nil); body["trim_mb"] != 0.0 {
		t.Errorf("storage: trims at least 0: %v", body)
	}
	// what was sent taken off: a sum below 0 stays, trims past the eMMC's MB stay
	st.Trim -= 2e6
	s.wearSentOff()
	if st.Trim != -3e6 || st.Written != 0 {
		t.Errorf("storage: a sum below 0 kept past a ping: %+v", st)
	}
	st.Written, st.Trim, st.Secs = 10e6, 12e6, 60
	s.storageBody(O{}, nil)
	s.wearSentOff()
	if st.Trim != 2e6 {
		t.Errorf("storage: trims past the eMMC's MB kept past a ping: %+v", st)
	}
	// pgpgout not read: the eMMC's bytes without their trims, at that sample and the next
	st.Written, st.Trim = 0, 0
	sample(s, 420, map[string]int{"mmcblk0": 1350, "sda": 150}, -1)
	st = sample(s, 480, map[string]int{"mmcblk0": 1360, "sda": 150}, 1320)
	if st.Gaps != 2 || st.Trim != 0 {
		t.Errorf("wear: samples without the trims: %+v", st)
	}
	st.Written, st.Trim = 400e6, 150e6
	body := s.storageBody(O{}, nil)
	if _, ok := body["trim_mb"]; ok || body["written_mb"] != 400.0 {
		t.Errorf("storage: no trim_mb while they do not cover the eMMC's MB: %v", body)
	}
	st = sample(s, 540, map[string]int{"mmcblk0": 1370, "sda": 150}, 1326)
	s.wearSentOff()
	if st.Gaps != 0 || st.Written != 10*512 || st.Trim != 4*512 {
		t.Errorf("storage: what got through taken off: %+v", st)
	}
	if body := s.storageBody(O{}, nil); body["trim_mb"] != 0.0 {
		t.Errorf("storage: trims again once they cover the eMMC's MB: %v", body)
	}
	// kept as written, read back the same
	s.save()
	again := newStats(file, writeDurable, func(string) {})
	if !reflect.DeepEqual(again.d.Storage, s.d.Storage) {
		t.Errorf("storage read back:\n%+v\n%+v", again.d.Storage, s.d.Storage)
	}
	// a new boot: everything since it
	w.file("boot_id", "boot-2\n")
	st = sample(again, 30, map[string]int{"mmcblk0": 50, "sda": 10, "dm-0": 5, "zram0": 3}, 40)
	if st.Written != 60*512 || st.Trim != 24*512 {
		t.Errorf("wear: a new boot: %+v", st)
	}
	// counters an updater without the trims kept: the eMMC's bytes so far without them
	old := readStorage(map[string]any{"boot": "b", "disk": 10.0, "written": 5e6, "secs": 60.0})
	if old.Gaps != 1 || old.Sects != nil || old.Pgout != -1 {
		t.Errorf("readStorage: counters without the trims: %+v", old)
	}
	if none := readStorage(map[string]any{"boot": "b", "disk": 10.0, "written": 0.0, "secs": 0.0}); none.Gaps != 0 {
		t.Errorf("readStorage: nothing counted yet: %+v", none)
	}
	if odd := readStorage(map[string]any{"pgout": 7.0, "trim": -3.0, "sects": map[string]any{"mmcblk0": 5.0, "../x": 1.0}}); odd.Pgout != 7 ||
		odd.Trim != -3 || !reflect.DeepEqual(odd.Sects, map[string]float64{"mmcblk0": 5}) {
		t.Errorf("readStorage: the trims' counters checked: %+v", odd)
	}
}
