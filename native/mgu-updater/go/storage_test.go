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
	p := filepath.Join(w.dir, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		w.t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
		w.t.Fatal(err)
	}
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
	r := readWear(w.conf, 42.5, map[int]string{620: "10", 3901: "1"})
	if r.boot != "boot-1" || r.mono != 42.5 || r.disk != 2045544 {
		t.Errorf("readWear: boot, mono, disk: %q %v %v", r.boot, r.mono, r.disk)
	}
	want := map[int]wearProc{
		3901: {start: "700", ppid: 1, uid: 12239, unit: "oapcontroller.service", bytes: 24723456},
		9673: {start: "900", ppid: 1, uid: 0, unit: "robertn-ampel.service", bytes: 948404224},
		620:  {start: "10", ppid: 1, uid: -1, bytes: 17575936},
		77:   {start: "50", ppid: 3901, uid: 0, unit: "odd.service", bytes: 1},
	}
	if !reflect.DeepEqual(r.procs, want) {
		t.Errorf("readWear: the processes (uid and unit read only for one not known by its start):\n%+v\nwant\n%+v", r.procs, want)
	}
	os.Remove(filepath.Join(w.dir, "proc/diskstats"))
	if r := readWear(w.conf, 1, nil); r.disk != -1 || len(r.procs) != 4 {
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
		s.wear(readWear(w.conf, mono, nil), uids, units)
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
		s.wear(readWear(w.conf, mono, nil), nil, units)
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
		Writes: []storageWrite{{"doom", "owner/games", 948.4e6}, {"hidden", "owner/games", 50e6}, {"mgu-updater", "installer", 0.4e6}}}
	for i := 0; i < 60; i++ {
		s.d.Storage.Writes = append(s.d.Storage.Writes, storageWrite{fmt.Sprintf("app%02d", i), "owner/many", float64(100-i) * 1e6})
		named = append(named, O{"id": fmt.Sprintf("app%02d", i), "src": "owner/many"})
	}
	got := s.storageBody(O{"life_a": 2.0, "life_b": 1.0, "pre_eol": 1.0}, named)
	list := got["writes"].([]any)
	if len(list) != storageMaxWrites || !reflect.DeepEqual(list[0], O{"id": "doom", "src": "owner/games", "mb": 948.0}) ||
		!reflect.DeepEqual(list[1], O{"id": "app00", "src": "owner/many", "mb": 100.0}) {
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
		s.d.Storage.Writes = append(s.d.Storage.Writes, storageWrite{id, src, float64(200-i) * 1e6})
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
	s.d.Storage = &statsStorage{Boot: "b", Disk: 10, Mono: 100, Written: 100e6, Secs: 3600, Other: 5e6,
		Writes: []storageWrite{{"doom", "owner/games", 20e6}}}
	body := s.body(O{"named": []any{O{"id": "doom", "src": "owner/games"}}}, 1764504000000)
	if !reflect.DeepEqual(body["storage"], O{"written_mb": 100.0, "hours": 1.0, "writes": []any{O{"id": "doom", "src": "owner/games", "mb": 20.0}}, "other_mb": 5.0}) {
		t.Errorf("storage in the ping: %v", body["storage"])
	}
	// while it is on its way: another minute
	st := s.d.Storage
	st.Written += 3e6
	st.Secs += 60
	st.add(&wearRef{"doom", "owner/games"}, 1e6)
	st.add(&wearRef{"other", "owner/games"}, 2e6)
	st.add(nil, 1e6)
	s.sent(body, 1764504000000)
	if st := s.d.Storage; st.Written != 3e6 || st.Secs != 60 || st.Other != 1e6 ||
		!reflect.DeepEqual(st.Writes, []storageWrite{{"doom", "owner/games", 1e6}, {"other", "owner/games", 2e6}}) {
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
	if bad.Disk != -1 || bad.Written != 0 || bad.Secs != 0 || !reflect.DeepEqual(bad.Writes, []storageWrite{{"ok", "installer", 1}}) {
		t.Errorf("readStorage: checked: %+v", bad)
	}
}

func TestWearNames(t *testing.T) {
	dir := t.TempDir()
	conf := map[string]string{"oap_root": filepath.Join(dir, "oap"), "mainapp_uid": "12201", "tool_root": filepath.Join(dir, "opt"),
		"store_app": "robertn_store"}
	put := func(rel, text string) {
		p := filepath.Join(dir, rel)
		os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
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
