package main

import (
	"bytes"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestMain: the test program is also the updater's download and file-writing child.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "fetch" {
		os.Exit(fetchMain(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "write-as" {
		os.Exit(writeAsMain(os.Args[2:]))
	}
	os.Exit(m.Run())
}

// aheadUnit: an updater whose source "s" lists comps, read by r; every
// deploy tool run is recorded as "<id>@<version>" and waits for gate when
// it names it.
type aheadUnit struct {
	*updater
	rt    *runtime
	mu    sync.Mutex
	ran   []string
	began chan string
	gate  map[string]chan struct{}
}

func newAheadUnit(t *testing.T, r reader, conf map[string]string, comps ...O) *aheadUnit {
	t.Helper()
	dir := t.TempDir()
	deploy := filepath.Join(dir, "deploy")
	if err := os.WriteFile(deploy, []byte("#!/bin/sh\necho '{\"path\":\"/donor\",\"module\":\"/donor\"}'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	c := map[string]string{"tool_root": filepath.Join(dir, "opt"), "scratch_dir": filepath.Join(dir, "scratch"), "deploy": deploy,
		"deploy_tool": "mgu-deploy", "uplink_tool": "mgu-uplink", "store_app": "robertn_store", "sources": filepath.Join(dir, "sources.json")}
	for k, v := range conf {
		c[k] = v
	}
	a := &aheadUnit{updater: testUpdater(t, c), began: make(chan string, 64), gate: map[string]chan struct{}{}}
	a.stub.installedVersion = func(string) string { return "" }
	a.stub.checkUids = func() {}
	a.stub.refresh = func(bool) {}
	a.stub.deployTool = func(args []string) int {
		b, _ := os.ReadFile(args[2])
		name := strings.TrimSuffix(filepath.Base(args[2]), ".tgz")
		a.mu.Lock()
		a.ran = append(a.ran, name+"="+string(b))
		gate := a.gate[strings.Split(name, "@")[0]]
		a.mu.Unlock()
		a.began <- name
		if gate != nil {
			a.unlocked(func() { <-gate })
		}
		return 0
	}
	a.rt = &runtime{def: O{"id": "s", "type": "file", "path": "/x"}, reader: r, status: "ok", components: comps}
	a.locked(func() {
		a.stored = []O{a.rt.def}
		a.src = map[string]*runtime{"s": a.rt}
	})
	t.Cleanup(func() { a.locked(a.stopAhead) })
	return a
}

func (a *aheadUnit) start(ids ...string) {
	a.locked(func() {
		for _, id := range ids {
			a.queue = append(a.queue, O{"op": "install", "id": id, "source": "s"})
		}
		if a.busy == nil {
			a.next()
		} else {
			a.prepareAhead()
		}
	})
}

// until: cond, looked at with the lock, holds within 10 s.
func (a *aheadUnit) until(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		ok := false
		a.locked(func() { ok = cond() })
		if ok {
			return
		}
		if time.Now().After(end) {
			a.locked(func() {
				for id, p := range a.ahead {
					t.Logf("%s: slot %q, waiting %v, starved %v, ended %v, %v", id, p.slot, p.waiting, p.starved, p.ended(), p.err)
				}
				t.Fatalf("never: %s; busy %v, building %v, errors %v", what, a.busy, a.building, a.errors)
			})
		}
	}
}

func (a *aheadUnit) idle(t *testing.T) string {
	t.Helper()
	a.until(t, "the queue runs dry", func() bool { return a.busy == nil && len(a.queue) == 0 })
	a.mu.Lock()
	defer a.mu.Unlock()
	return strings.Join(a.ran, " ")
}

func (a *aheadUnit) ready(id string) func() bool {
	return func() bool { p := a.ahead[id]; return p != nil && p.ended() && p.pkg != nil }
}

func listedApp(id, version string) O {
	return O{"id": id, "kind": "app", "title": id, "version": version, "artifact": O{"name": id + "@" + version + ".tgz"}}
}

// stepReader: packages "<id>-<version>"; a read of an id in hold waits until
// it is let go or stopped, one in fail fails as often as it says.
type stepReader struct {
	faultyReader
	net   bool
	mu    sync.Mutex
	hold  map[string]chan struct{}
	fail  map[string]int
	reads []string
	stops []string
}

func (r *stepReader) isNetwork() bool { return r.net }
func (r *stepReader) artifact(e O, _ progressFn, o artOpts) (*got, error) {
	id := str(e, "id")
	r.mu.Lock()
	r.reads = append(r.reads, id)
	hold, fails := r.hold[id], r.fail[id] > 0
	if fails {
		r.fail[id]--
	}
	r.mu.Unlock()
	if fails {
		return nil, errors.New("cut off")
	}
	select {
	case <-hold:
	default:
		if hold == nil {
			break
		}
		select {
		case <-hold:
		case <-o.work.stop:
			r.mu.Lock()
			r.stops = append(r.stops, id)
			r.mu.Unlock()
			return nil, errStopped
		}
	}
	return &got{data: []byte(id + "-" + str(e, "version")), inMemory: true}, nil
}
func (r *stepReader) seen(id string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, x := range r.reads {
		if x == id {
			n++
		}
	}
	return n
}

// TestAheadWhileInstalling: the next packages, whose requirements the installs
// before them bring, are made while one installs, and stay queued rows; installs run one at a time, in order; the queue
// leaves no room taken.
func TestAheadWhileInstalling(t *testing.T) {
	r := &stepReader{}
	two, three := listedApp("two", "1.0.0"), listedApp("three", "1.0.0")
	two["requires"], three["requires"] = O{"one": "1.0.0"}, O{"two": "1.0.0"}
	a := newAheadUnit(t, r, nil, listedApp("one", "1.0.0"), two, three)
	a.stub.installedVersion = func(id string) string {
		if strings.Contains(strings.Join(a.ran, " "), id+"@") && (a.underWay == nil || a.underWay["id"] != id) {
			return "1.0.0"
		}
		return ""
	}
	a.gate["one"] = make(chan struct{})
	a.start("one", "two", "three")
	<-a.began
	a.until(t, "both packages made", func() bool { return a.ready("two")() && a.ready("three")() })
	a.locked(func() {
		st := asJSON(a.state()["busy"])
		if !strings.Contains(st, `"id":"one"`) || !strings.Contains(st, `"phase":"install"`) || len(a.queue) != 2 {
			t.Errorf("busy is the install under way: %s, queue %v", st, a.queue)
		}
	})
	a.mu.Lock()
	if len(a.ran) != 1 {
		t.Errorf("installs side by side: %v", a.ran)
	}
	a.mu.Unlock()
	close(a.gate["one"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0 two@1.0.0=two-1.0.0 three@1.0.0=three-1.0.0" {
		t.Errorf("installed: %s", ran)
	}
	if len(r.reads) != 3 || a.scratch.usedNow() != 0 || len(listDir(filepath.Join(a.scratch.dir(), "verified"))) != 0 {
		t.Errorf("read %v; room left taken %d, files %v", r.reads, a.scratch.usedNow(), listDir(filepath.Join(a.scratch.dir(), "verified")))
	}
}

// TestAheadCancelled: a cancelled request's download ends and gives its room back.
func TestAheadCancelled(t *testing.T) {
	r := &stepReader{hold: map[string]chan struct{}{"two": make(chan struct{})}}
	a := newAheadUnit(t, r, nil, listedApp("one", "1.0.0"), listedApp("two", "1.0.0"), listedApp("three", "1.0.0"))
	a.gate["one"] = make(chan struct{})
	a.start("one", "two", "three")
	<-a.began
	a.until(t, "two under way, three made", func() bool { return a.ready("three")() && r.seen("two") == 1 })
	a.locked(func() { a.requestCancel("", true) })
	a.until(t, "all of it given back", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return len(a.ahead) == 0 && len(r.stops) > 0 && a.scratch.usedNow() == int64(len("one-1.0.0"))
	})
	r.mu.Lock()
	if strings.Join(r.stops, " ") != "two" {
		t.Errorf("stopped: %v", r.stops)
	}
	r.mu.Unlock()
	close(a.gate["one"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0" || len(a.errors) != 0 {
		t.Errorf("installed %s, errors %v", ran, a.errors)
	}
}

func (s *scratch) usedNow() int64 { s.mu.Lock(); defer s.mu.Unlock(); return s.used }

// TestAheadSourceChanges: what is installed is what the source lists at the
// turn; a source that is gone by then says so on its rows.
func TestAheadSourceChanges(t *testing.T) {
	r := &stepReader{}
	a := newAheadUnit(t, r, nil, listedApp("one", "1.0.0"), listedApp("two", "1.0.0"))
	a.src["stick"] = &runtime{def: O{"id": "stick", "type": "usb"}, reader: r, status: "ok", components: []O{listedApp("three", "1.0.0")}}
	a.gate["one"] = make(chan struct{})
	a.locked(func() { a.queue = []O{{"op": "install", "id": "three", "source": "stick"}} })
	a.locked(func() {
		a.queue = append([]O{{"op": "install", "id": "one", "source": "s"}, {"op": "install", "id": "two", "source": "s"}}, a.queue...)
		a.next()
	})
	<-a.began
	a.until(t, "packages made", func() bool { return a.ready("two")() && a.ready("three")() })
	a.locked(func() {
		a.rt.components = []O{listedApp("one", "1.0.0"), listedApp("two", "1.1.0")}
		delete(a.src, "stick")
		a.prepareAhead()
		if a.ahead["three"] != nil {
			t.Error("a package of a source that is gone is kept")
		}
	})
	a.until(t, "the new version made", a.ready("two"))
	close(a.gate["one"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0 two@1.1.0=two-1.1.0" || a.errors["three"] != "no longer in its source" || len(a.errors) != 1 {
		t.Errorf("installed %s, errors %v", ran, a.errors)
	}
	if n := a.scratch.usedNow(); n != 0 {
		t.Errorf("room left taken: %d", n)
	}
}

// TestAheadFailure: a failure ahead shows nowhere and is tried again at the
// turn, whose own failure is the row's.
func TestAheadFailure(t *testing.T) {
	r := &stepReader{fail: map[string]int{"two": 1, "three": 2}}
	a := newAheadUnit(t, r, nil, listedApp("one", "1.0.0"), listedApp("two", "1.0.0"), listedApp("three", "1.0.0"))
	a.gate["one"] = make(chan struct{})
	a.start("one", "two", "three")
	<-a.began
	a.until(t, "both failed", func() bool { return a.ahead["two"].ended() && a.ahead["three"].ended() })
	a.locked(func() {
		if len(a.errors) != 0 {
			t.Errorf("shown before the turn: %v", a.errors)
		}
	})
	close(a.gate["one"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0 two@1.0.0=two-1.0.0" || asJSON(a.errors) != `{"three":"cut off"}` {
		t.Errorf("installed %s, errors %v", ran, a.errors)
	}
}

// TestUplinkLast: the uplink's install follows those that do not need it,
// and waits for the downloads that need not come after it.
func TestUplinkLast(t *testing.T) {
	r := &stepReader{net: true, hold: map[string]chan struct{}{"robertn_store": make(chan struct{})}}
	needs := listedApp("needs", "1.0.0")
	needs["requires"] = O{"mgu-uplink": "2.0.0"}
	up := O{"id": "mgu-uplink", "kind": "tool", "title": "U", "version": "2.0.0", "artifact": O{"name": "mgu-uplink@2.0.0.tgz"}}
	a := newAheadUnit(t, r, nil, up, needs, listedApp("one", "1.0.0"), listedApp("robertn_store", "1.0.0"))
	have := ""
	a.stub.installedVersion = func(id string) string {
		if id == "mgu-uplink" {
			return have
		}
		return ""
	}
	a.start("mgu-uplink", "needs", "robertn_store", "one")
	if first := <-a.began; first != "one@1.0.0" {
		t.Errorf("first: %s", first)
	}
	a.until(t, "the uplink waits at its turn", func() bool { return a.busy != nil && a.busy["id"] == "mgu-uplink" && a.busy["phase"] == "verify" })
	time.Sleep(100 * time.Millisecond)
	select {
	case x := <-a.began:
		t.Errorf("%s installed with a download under way", x)
	default:
	}
	a.locked(func() { have = "2.0.0" })
	close(r.hold["robertn_store"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0 mgu-uplink@2.0.0=mgu-uplink-2.0.0 needs@1.0.0=needs-1.0.0 robertn_store@1.0.0=robertn_store-1.0.0" {
		t.Errorf("installed: %s", ran)
	}
}

// TestHandoverEndsAhead: the updater's own update leaves no work of the rest behind, which stays queued.
func TestHandoverEndsAhead(t *testing.T) {
	r := &stepReader{hold: map[string]chan struct{}{"two": make(chan struct{})}}
	a := newAheadUnit(t, r, nil, listedApp("one", "1.0.0"), listedApp("two", "1.0.0"))
	a.gate["one"] = make(chan struct{})
	a.start("one", "two")
	<-a.began
	a.until(t, "two under way", func() bool { return r.seen("two") == 1 })
	a.locked(func() {
		a.handingOver = true
		a.stopAhead()
		a.prepareAhead()
		if len(a.ahead) != 0 || len(a.queue) != 1 || len(r.stops) != 1 {
			t.Errorf("left: %v, queued %v, stopped %v", a.ahead, a.queue, r.stops)
		}
	})
	close(a.gate["one"])
	a.until(t, "the install ends", func() bool { return a.atTurn == nil })
}

// TestAheadRoom: ahead work gets RAM only, and gives it up to the item being installed.
func TestAheadRoom(t *testing.T) {
	dir := t.TempDir()
	const mb = 1 << 20
	s := newScratch(map[string]string{"state_dir": filepath.Join(dir, "state"), "scratch_dir": filepath.Join(dir, "scratch"),
		"scratch_max_bytes": strconv.Itoa(40 * mb), "mounts": "/dev/null"}, func(string) {})
	if !s.fits(40 * mb) {
		t.Skip("too little memory")
	}
	take := func(k workKind, n int64) room {
		t.Helper()
		r, err := s.take(k, n, n, 1)
		if err != nil || !r.ram {
			t.Fatalf("%d bytes: %v, in RAM %v", n, err, r.ram)
		}
		return r
	}
	a, b := take(aheadWork, 10*mb), take(aheadWork, 10*mb)
	if _, err := s.take(aheadWork, 10*mb, 10*mb, 1); !errors.Is(err, errNoRoom) {
		t.Errorf("ahead past its share: %v", err)
	}
	if _, err := s.take(aheadWork, 30*mb, 30*mb, 1); !errors.Is(err, errAtTurn) {
		t.Errorf("ahead for more than there ever is: %v", err)
	}
	first, last := s.keepSpare(filepath.Join(dir, "a"), a.release), s.keepSpare(filepath.Join(dir, "b"), b.release)
	turn := take(turnWork, 25*mb)
	if !s.claim(first) || s.claim(last) {
		t.Error("the last package made ahead gives way, the first stays")
	}
	turn.release()
	a.release()
	// a package made while the turn waits for room gives way too
	c := take(aheadWork, 20*mb)
	time.AfterFunc(50*time.Millisecond, func() { s.keepSpare(filepath.Join(dir, "c"), c.release) })
	take(turnWork, 30*mb).release()
	if n := s.usedNow(); n != 0 || s.ahead != 0 || s.diskBytes != 0 {
		t.Errorf("left taken: %d, ahead %d, on disk %d", n, s.ahead, s.diskBytes)
	}
}

// TestAheadWaitsForRoom: without room in RAM the next package waits, writes
// nothing to disk, and is made once room is given back; one that gave way is
// made again.
func TestAheadWaitsForRoom(t *testing.T) {
	r := &stepReader{}
	a := newAheadUnit(t, r, map[string]string{"scratch_max_bytes": strconv.Itoa(1 << 20)}, listedApp("one", "1.0.0"), listedApp("two", "1.0.0"))
	a.gate["one"] = make(chan struct{})
	a.start("one")
	<-a.began
	full, err := a.scratch.take(otherWork, 1<<20-9, 0, 1)
	if err != nil || !full.ram {
		t.Fatal(err)
	}
	a.start("two")
	a.until(t, "two waits for room", func() bool { p := a.ahead["two"]; return p != nil && p.starved && !p.ended() })
	if exists(filepath.Join(a.conf["state_dir"], "verified")) {
		t.Error("ahead work went to disk")
	}
	full.release()
	a.until(t, "two made", a.ready("two"))
	turn, err := a.scratch.take(turnWork, 1<<20-9, 0, 1)
	if err != nil || !turn.ram {
		t.Fatalf("a package made ahead keeps the running install from RAM: %v", err)
	}
	turn.release()
	a.locked(a.prepareAhead)
	a.until(t, "two made again", a.ready("two"))
	close(a.gate["one"])
	if ran := a.idle(t); ran != "one@1.0.0=one-1.0.0 two@1.0.0=two-1.0.0" || r.seen("two") != 2 || a.scratch.usedNow() != 0 {
		t.Errorf("installed %s after %d reads, room %d", ran, r.seen("two"), a.scratch.usedNow())
	}
}

// TestDownloadOnceWithoutRoom: a package that fits in RAM only while it is
// downloaded, not beside its checked copy, is not asked for until both fit,
// and then once.
func TestDownloadOnceWithoutRoom(t *testing.T) {
	const mb = 1 << 20
	pkg := bytes.Repeat([]byte("package "), 18*mb/8)
	var asked atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		asked.Add(1)
		_, _ = w.Write(pkg)
	}))
	defer srv.Close()
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}), 0o644); err != nil {
		t.Fatal(err)
	}
	a := newAheadUnit(t, &stepReader{}, map[string]string{"scratch_max_bytes": strconv.Itoa(60 * mb), "ca_file": ca}, listedApp("one", "1.0.0"))
	big := listedApp("big", "1.0.0")
	big["artifact"] = O{"name": "big@1.0.0.tgz", "size": float64(len(pkg)), "sha256": sha256hex(pkg)}
	a.locked(func() {
		a.src["web"] = &runtime{def: O{"id": "web", "type": "https"}, status: "ok", components: []O{big},
			reader: &httpsReader{s: O{"id": "web", "url": srv.URL + "/catalog.json"}, ctx: a.ctx}}
	})
	other, err := a.scratch.take(otherWork, 25*mb, 0, 1)
	if err != nil || !other.ram {
		t.Skip("too little memory")
	}
	a.gate["one"] = make(chan struct{})
	a.locked(func() {
		a.queue = []O{{"op": "install", "id": "one", "source": "s"}, {"op": "install", "id": "big", "source": "web"}}
		a.next()
	})
	<-a.began
	a.until(t, "it waits for room", func() bool { p := a.ahead["big"]; return p != nil && p.starved })
	time.Sleep(200 * time.Millisecond)
	if n := asked.Load(); n != 0 {
		t.Errorf("asked for %d times without room for it", n)
	}
	other.release()
	a.until(t, "it is made", a.ready("big"))
	close(a.gate["one"])
	a.idle(t)
	if n := asked.Load(); n != 1 || len(a.ran) != 2 || a.ran[1] != "big@1.0.0="+string(pkg) || len(a.errors) != 0 {
		t.Errorf("asked for %d times, %d installed, errors %v", n, len(a.ran), a.errors)
	}
	a.until(t, "all room given back", func() bool { return a.scratch.usedNow() == 0 })
}

// buildReader: the files of apps built by a node script, which notes its
// start and end in log and waits for a file named after it in go.
type buildReader struct {
	faultyReader
	script string
}

func (r *buildReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	return []tarFile{{"build.js", []byte(r.script), 0o644}}, false, nil
}

func builtApp(id string) O {
	e := listedApp(id, "1.0.0")
	assign(e, O{"path": "apps/" + id, "script": O{"node": "build.js", "args": []any{id}}})
	return e
}

func buildNode(t *testing.T) string {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("no node to build with")
	}
	return node
}

func TestAheadBuildTurn(t *testing.T) {
	turn := &prep{id: "one", entry: builtApp("one"), turn: true, done: newFuture()}
	next := &prep{id: "two", entry: builtApp("two"), ahead: true}
	u := &updater{atTurn: turn}
	if u.mayBuild(next) {
		t.Error("a build ahead before the running install takes its build slot")
	}
	turn.slot = "build"
	u.building = map[string]bool{turn.slot: true}
	if !u.mayBuild(next) {
		t.Error("a build ahead cannot start beside the running build")
	}
}

// TestAheadBuilds: builds run side by side, each as a uid of its own; beside
// an install a new one starts only when no other is under way. A cancelled one
// ends alone, and the deploy tool's own install waits for those that use it.
func TestAheadBuilds(t *testing.T) {
	node := buildNode(t)
	dir := t.TempDir()
	pkg := func(id string) string {
		b, _ := tgz([]tarFile{{"package/package.json", []byte(`{"name":"` + id + `","version":"1.0.0"}`), 0o644}}, 1)
		return base64.StdEncoding.EncodeToString(b)
	}
	script := "const fs = require('fs'), id = process.argv[2], dir = " + strconv.Quote(dir) + ";\n" +
		"const pkgs = {one: '" + pkg("one") + "', two: '" + pkg("two") + "', three: '" + pkg("three") + "'};\n" +
		"fs.writeFileSync(dir + '/on-' + id, '');\n" +
		"const t = setInterval(() => { if (!fs.existsSync(dir + '/go-' + id)) return; clearInterval(t);\n" +
		"  fs.writeFileSync(process.env.MGU_OUT + '/' + id + '@1.0.0.tgz', Buffer.from(pkgs[id], 'base64')); }, 10);\n"
	on := func(id string) bool { return exists(filepath.Join(dir, "on-"+id)) }
	finish := func(id string) { os.WriteFile(filepath.Join(dir, "go-"+id), nil, 0o644) }
	uids := map[string]string{"node": node, "build_uid": "12995", "build2_uid": "12997", "build3_uid": "12998", "fetch_uid": "12990", "web_uid": "12996",
		"build_timeout_s": "20"}
	a := newAheadUnit(t, &buildReader{script: script}, uids, builtApp("one"), builtApp("two"), builtApp("three"), listedApp("mgu-deploy", "1.0.0"))
	a.gate["one"] = make(chan struct{})
	a.start("one", "two", "three")
	a.until(t, "all three build while nothing installs", func() bool { return on("one") && on("two") && on("three") })
	a.locked(func() {
		roles := map[string]bool{a.atTurn.slot: true, a.ahead["two"].slot: true, a.ahead["three"].slot: true}
		if len(roles) != 3 || len(a.building) != 3 {
			t.Errorf("build roles: %v, in use %v", roles, a.building)
		}
		a.requestCancel("three", false)
	})
	a.until(t, "the cancelled build ends", func() bool { return len(a.building) == 2 })
	finish("one")
	if x := <-a.began; x != "one@1.0.0" {
		t.Errorf("first: %s", x)
	}
	// beside the install: two's goes on, three's waits for it
	os.Remove(filepath.Join(dir, "on-three"))
	a.start("three")
	a.until(t, "three waits for its build", func() bool { p := a.ahead["three"]; return p != nil && p.waiting })
	time.Sleep(50 * time.Millisecond)
	if on("three") {
		t.Error("a second build beside an install")
	}
	finish("two")
	a.until(t, "three builds", func() bool { return on("three") })
	// the deploy tool's own update is next, and waits for three's build
	a.locked(func() {
		a.src["t"] = &runtime{def: O{"id": "t", "type": "file", "path": "/y"}, reader: &stepReader{}, status: "ok", components: []O{listedApp("mgu-deploy", "1.0.0")}}
		a.queue = append(a.queue, O{"op": "install", "id": "mgu-deploy", "source": "t"})
	})
	close(a.gate["one"])
	a.until(t, "the deploy tool's turn", func() bool { return a.busy["id"] == "mgu-deploy" && a.busy["phase"] == "verify" })
	time.Sleep(50 * time.Millisecond)
	a.mu.Lock()
	n := len(a.ran)
	a.mu.Unlock()
	if n != 1 {
		t.Error("the deploy tool changed under a build")
	}
	finish("three")
	a.idle(t)
	var order []string
	for _, x := range a.ran {
		order = append(order, strings.Split(x, "@")[0])
	}
	if strings.Join(order, " ") != "one mgu-deploy two three" || len(a.building) != 0 || a.scratch.usedNow() != 0 {
		t.Errorf("installed %v, building %v, room %d, errors %v", order, a.building, a.scratch.usedNow(), a.errors)
	}
}

// TestUplinkPastFullRAM: builds that find no room, one of them with
// downloads of its own behind another, do not keep the uplink's install waiting.
func TestUplinkPastFullRAM(t *testing.T) {
	uids := map[string]string{"build_uid": "12995", "build2_uid": "12997", "build3_uid": "12998", "fetch_uid": "12990", "web_uid": "12996"}
	net := builtApp("two")
	obj(net["script"])["network"] = true
	a := newAheadUnit(t, &buildReader{script: strings.Repeat(" ", 1<<20)}, uids, builtApp("one"), net)
	a.locked(func() {
		a.src["t"] = &runtime{def: O{"id": "t", "type": "file", "path": "/y"}, reader: &stepReader{}, status: "ok",
			components: []O{listedApp("mgu-uplink", "1.0.0"), listedApp("first", "1.0.0")}}
	})
	full, err := a.scratch.take(otherWork, a.scratch.max()-aheadSpare-(1<<20), 0, 1)
	if err != nil || !full.ram {
		t.Skip("too little memory")
	}
	a.gate["first"] = make(chan struct{})
	a.locked(func() {
		a.queue = []O{{"op": "install", "id": "first", "source": "t"}, {"op": "install", "id": "one", "source": "s", "auto": true},
			{"op": "install", "id": "two", "source": "s"}}
		a.next()
	})
	<-a.began
	a.until(t, "both builds find no room", func() bool {
		x, y := a.ahead["one"], a.ahead["two"]
		return x != nil && y != nil && x.starved && y.starved
	})
	done := make(chan struct{})
	go a.locked(func() { a.clearFor("mgu-uplink"); a.holds = ""; close(done) })
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Error("the uplink waits for a build that cannot start")
	}
	a.locked(func() { a.requestCancel("", true); a.queue = nil; a.prepareAhead() })
	full.release()
	close(a.gate["first"])
	a.idle(t)
}

// TestBuildOutgrowsRAM: a build that writes more than its room in RAM is left
// for its turn, and runs again in state_dir there.
func TestBuildOutgrowsRAM(t *testing.T) {
	node := buildNode(t)
	dir := t.TempDir()
	script := "const fs = require('fs'); fs.appendFileSync(" + strconv.Quote(dir+"/ran") + ", process.cwd() + '\\n');\n" +
		"fs.writeFileSync(process.env.TMPDIR + '/big', Buffer.alloc(18 << 20));\n" +
		"setTimeout(() => fs.writeFileSync(process.env.MGU_OUT + '/big@1.0.0.tgz', 'built'), 2500);\n"
	a := newAheadUnit(t, &buildReader{script: script}, map[string]string{"node": node, "build_uid": "12995", "fetch_uid": "12990", "web_uid": "12996",
		"build_timeout_s": "20", "build_max_bytes": strconv.Itoa(32 << 20)}, builtApp("big"), listedApp("one", "1.0.0"))
	a.locked(func() {
		a.src["t"] = &runtime{def: O{"id": "t", "type": "file", "path": "/y"}, reader: &stepReader{}, status: "ok", components: []O{listedApp("one", "1.0.0")}}
	})
	a.gate["one"] = make(chan struct{})
	a.locked(func() {
		a.queue = []O{{"op": "install", "id": "one", "source": "t"}, {"op": "install", "id": "big", "source": "s"}}
		a.next()
	})
	<-a.began
	a.until(t, "the build ahead gives up", func() bool { return a.ahead["big"].ended() })
	a.locked(func() {
		if err := a.ahead["big"].err; !errors.Is(err, errAtTurn) {
			t.Errorf("ahead: %v", err)
		}
	})
	close(a.gate["one"])
	ran := a.idle(t)
	b, _ := os.ReadFile(filepath.Join(dir, "ran"))
	where := strings.Fields(string(b))
	if ran != "one@1.0.0=one-1.0.0 big@1.0.0=built" || len(where) != 3 || !strings.HasPrefix(where[0], a.scratch.dir()) ||
		!strings.HasPrefix(where[1], a.scratch.dir()) || !strings.HasPrefix(where[2], a.conf["state_dir"]) {
		t.Errorf("installed %s, built in %v, errors %v", ran, where, a.errors)
	}
}

// TestBuildOnceWithoutRoom: a build ahead that ends with RAM full puts its
// package in the room it had; when that is too little it is built again only
// at its turn.
func TestBuildOnceWithoutRoom(t *testing.T) {
	node := buildNode(t)
	for name, c := range map[string]struct {
		junk, builds int
	}{"its own room is enough": {1, 1}, "too little left": {13, 2}} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			script := "const fs = require('fs'), dir = " + strconv.Quote(dir) + ";\n" +
				"fs.appendFileSync(dir + '/ran', 'x');\n" +
				"fs.writeFileSync(process.env.TMPDIR + '/junk', Buffer.alloc(" + strconv.Itoa(c.junk) + " << 20));\n" +
				"const t = setInterval(() => { if (!fs.existsSync(dir + '/go')) return; clearInterval(t);\n" +
				"  fs.writeFileSync(process.env.MGU_OUT + '/big@1.0.0.tgz', Buffer.alloc(2 << 20, 'b')); }, 10);\n"
			a := newAheadUnit(t, &buildReader{script: script}, map[string]string{"node": node, "build_uid": "12995", "fetch_uid": "12990",
				"web_uid": "12996", "build_timeout_s": "20"}, builtApp("big"))
			a.locked(func() {
				a.src["t"] = &runtime{def: O{"id": "t", "type": "file", "path": "/y"}, reader: &stepReader{}, status: "ok", components: []O{listedApp("one", "1.0.0")}}
			})
			ran := func() int { b, _ := os.ReadFile(filepath.Join(dir, "ran")); return len(b) }
			a.gate["one"] = make(chan struct{})
			a.locked(func() {
				a.queue = []O{{"op": "install", "id": "one", "source": "t"}, {"op": "install", "id": "big", "source": "s"}}
				a.next()
			})
			<-a.began
			a.until(t, "it builds", func() bool { return exists(filepath.Join(dir, "ran")) })
			full, err := a.scratch.take(otherWork, a.scratch.max()-a.scratch.usedNow(), 0, 1)
			if err != nil || !full.ram {
				t.Skip("too little memory")
			}
			os.WriteFile(filepath.Join(dir, "go"), nil, 0o644)
			a.until(t, "the build ahead ends", func() bool { return a.ahead["big"].ended() })
			a.locked(func() {
				if p := a.ahead["big"]; (p.pkg != nil) != (c.builds == 1) || c.builds == 2 && !errors.Is(p.err, errAtTurn) {
					t.Errorf("ahead: made %v, %v", p.pkg != nil, p.err)
				}
			})
			full.release()
			time.Sleep(100 * time.Millisecond)
			if n := ran(); n != 1 {
				t.Errorf("built %d times ahead", n)
			}
			close(a.gate["one"])
			a.idle(t)
			if n := ran(); n != c.builds || len(a.ran) != 2 || len(a.errors) != 0 {
				t.Errorf("built %d times, %d installed, errors %v", n, len(a.ran), a.errors)
			}
		})
	}
}

// TestUidsSettledWakes: a build held back while a uid may be picked again
// goes on once a check says none is, whatever else runs or not.
func TestUidsSettledWakes(t *testing.T) {
	for _, active := range []int{0, 1} {
		conf := map[string]string{"build_uid": "12995", "fetch_uid": "12990", "web_uid": "12996", "etc_dir": "/none", "proc_dir": "/none", "oap_root": "/none"}
		a := newAheadUnit(t, &buildReader{}, conf, builtApp("one"))
		p := &prep{id: "one", entry: builtApp("one"), ahead: true, stop: make(chan struct{}), done: newFuture()}
		got := make(chan struct{})
		a.locked(func() { a.uidsPending = true })
		go a.locked(func() {
			if err := a.takeSlot(p, func() error { return nil }); err == nil {
				a.leaveSlot(p)
				close(got)
			}
		})
		a.until(t, "the build waits", func() bool { return p.waiting })
		a.fetcher.mu.Lock()
		a.fetcher.active = active
		a.fetcher.mu.Unlock()
		a.locked(func() { a.stub.checkUids = nil; a.checkUids() })
		select {
		case <-got:
		case <-time.After(3 * time.Second):
			t.Errorf("still asleep once the uids are settled (%d downloads under way)", active)
			a.locked(func() { a.giveUp(p) })
		}
		a.fetcher.mu.Lock()
		a.fetcher.active = 0
		a.fetcher.mu.Unlock()
	}
}

// TestBuildStopped: a build told to stop ends at once, with its folder.
func TestBuildStopped(t *testing.T) {
	node := buildNode(t)
	dir := t.TempDir()
	stop := make(chan struct{})
	time.AfterFunc(300*time.Millisecond, func() { close(stop) })
	t0 := time.Now()
	_, err := runBuild(buildOpts{conf: map[string]string{"build_uid": "12995", "build_gid": "12995", "fetch_uid": "12991", "web_uid": "12996",
		"state_dir": dir, "build_max_bytes": strconv.Itoa(8 << 20), "build_timeout_s": "20", "node": node},
		entry: O{"id": "x", "version": "1.0.0", "script": O{"node": "build.js", "args": []any{}}},
		files: []tarFile{{"build.js", []byte("setTimeout(() => {}, 15000)"), 0o644}}, log: func(string) {}, stop: stop})
	if !errors.Is(err, errStopped) || time.Since(t0) > 5*time.Second || len(listDir(dir)) != 0 {
		t.Errorf("after %v: %v, left %v", time.Since(t0), err, listDir(dir))
	}
}

// TestSharedFilesOnce: a file and a whole repo two installs read at the same time are fetched once.
func TestSharedFilesOnce(t *testing.T) {
	shared, own := []byte("shared"), []byte("own")
	var mu sync.Mutex
	asked := map[string]int{}
	tar, _ := tgz([]tarFile{{"r-1/a/f", own, 0o644}}, 1)
	f := newFetcher(map[string]string{}, newScratch(map[string]string{}, nil), func(string) {})
	f.stub = func(r req) (*got, error) {
		note := func(u string) { mu.Lock(); asked[u[strings.LastIndex(u, "/")+1:]]++; mu.Unlock() }
		if r.files == nil {
			if strings.Contains(r.url, "/git/trees/") {
				note("tree")
				return &got{inMemory: true, data: []byte(asJSON(O{"sha": strings.Repeat("a", 40), "tree": []any{
					O{"path": "kit", "type": "blob", "mode": "100644", "size": 6, "sha": gitBlobID(shared)},
					O{"path": "a", "type": "blob", "mode": "100644", "size": 3, "sha": gitBlobID(own)}}}))}, nil
			}
			note("tarball")
			time.Sleep(50 * time.Millisecond)
			return &got{inMemory: true, data: tar}, nil
		}
		out := &got{}
		for _, x := range r.files {
			note(x.url)
			d := own
			if strings.HasSuffix(x.url, "/kit") {
				d = shared
			}
			out.files = append(out.files, &got{inMemory: true, data: d, headers: O{}})
		}
		time.Sleep(50 * time.Millisecond)
		return out, nil
	}
	r := newGithubReader(O{"id": "s", "repo": "o/r"}, &sourceCtx{net: f, tokenFor: func(string) string { return "" }, log: func(string) {},
		maxBuildBytes: 1 << 20, batch: newBatchCache("")})
	var wg sync.WaitGroup
	commit := strings.Repeat("c", 40)
	for i := 0; i < 3; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if fs, part, err := r.files(commit, nil, "", []string{"a", "kit"}, work{}); err != nil || !part || len(fs) != 2 {
				t.Errorf("part of the repo: %v %v %v", fs, part, err)
			}
		}()
		go func() {
			defer wg.Done()
			if fs, _, err := r.files(commit, nil, "", nil, work{}); err != nil || len(fs) != 1 {
				t.Errorf("the whole repo: %v %v", fs, err)
			}
		}()
	}
	wg.Wait()
	if fmt.Sprint(asked) != "map[a:1 kit:1 tarball:1 tree:1]" {
		t.Errorf("fetched: %v", asked)
	}
}
