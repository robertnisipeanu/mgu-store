package main

// The daemon's parts that rest on what the unit and its tools answer, with
// stand-ins (stubs) for those: the cases of the updater's suite for them.

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func testUpdater(t *testing.T, conf map[string]string) *updater {
	t.Helper()
	if conf["state_dir"] == "" {
		conf["state_dir"] = filepath.Join(t.TempDir(), "state")
	}
	u := newUpdater(conf)
	t.Cleanup(func() {
		u.mu.Lock()
		if u.sendTimer != nil {
			u.sendTimer.Stop()
		}
		if u.server != nil {
			u.server.l.Close()
		}
		u.mu.Unlock()
	})
	return u
}

func rowsOf(rows ...[]any) *resolvedMap {
	m := &resolvedMap{m: map[string]resolvedRow{}}
	for _, r := range rows {
		e := O{"id": r[0], "kind": r[1], "title": r[0], "requires": r[2]}
		if len(r) > 3 {
			e["mguProvides"] = r[3]
		}
		m.set(r[0].(string), resolvedRow{entry: e})
	}
	return m
}

func asJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestRequiredAlone(t *testing.T) {
	all := rowsOf(
		[]any{"app", "app", O{"mid": "1.0.0", "low": "1.0.0", "shared": "1.0.0", "fixed": "1.0.0"}},
		[]any{"mid", "tool", O{"low": "1.0.0"}},
		[]any{"low", "tool", O{}},
		[]any{"shared", "tool", O{}},
		[]any{"fixed", "tool", O{}},
		[]any{"other", "app", O{"shared": "1.0.0"}},
		[]any{"renderer", "tool", O{}, "gpu"},
		[]any{"viewer", "app", O{"renderer": "1.0.0"}})
	u := testUpdater(t, map[string]string{})
	u.stub.installedVersion = func(id string) string {
		if id == "viewer" {
			return ""
		}
		return "1.0.0"
	}
	u.stub.removable = func(id string) bool { return id != "fixed" }
	u.providers = map[string][]O{"gpu": {{"id": "renderer"}}}
	if got := asJSON(u.requiredAlone("app", all)); got != `["mid","low"]` {
		t.Errorf("required alone: the tools only the app needs, a tool before those it requires; shared, unremovable ones stay: %s", got)
	}
	app, _ := all.get("app")
	obj(app.entry["requires"])["renderer"] = "1.0.0"
	viewer, _ := all.get("viewer")
	viewer.entry["requires"] = O{}
	viewer.entry["mguNeeds"] = []any{"gpu"}
	u.stub.installedVersion = func(string) string { return "1.0.0" }
	if got := u.requiredAlone("app", all); contains(got, "renderer") || len(u.requiredAlone("other", all)) != 0 {
		t.Errorf("required alone: the last provider of a capability another installed app needs stays: %v", got)
	}
	u.nextStart = map[string]string{"other": "remove"}
	if k, m := u.keptBy("shared", all, []string{"shared", "app"}), u.keptBy("mid", all, []string{"mid"}); k != "" || m != "app needs mid" {
		t.Errorf("required alone: an app whose removal waits for the next start (iDrive 8) keeps none of its tools: %q %q", k, m)
	}

	// an installed app no source lists any more: what its install recorded keeps its tools
	gone := rowsOf([]any{"a", "app", O{"shared": "1.0.0"}}, []any{"b", "app", O{}}, []any{"shared", "tool", O{}})
	g := testUpdater(t, map[string]string{})
	g.stub.installedVersion = func(string) string { return "1.0.0" }
	g.stub.removable = func(string) bool { return true }
	if got := asJSON(g.requiredAlone("a", gone)); got != `["shared"]` {
		t.Errorf("required alone: without a record, an unlisted app keeps nothing: %s", got)
	}
	g.origins = O{"b": O{"source": "stick", "requires": O{"shared": "1.0.0"}}}
	if got, k := g.requiredAlone("a", gone), g.keptBy("shared", gone, []string{"shared", "a"}); len(got) != 0 || k != "b needs shared" {
		t.Errorf("required alone: a tool an installed app required at its install stays, though no source lists that app: %v %q", got, k)
	}
	// recorded from a source listing the version installed, once
	g.origins = O{"a": O{"source": "src"}, "b": O{"source": "src", "requires": O{"old": "1.0.0"}}, "c": O{"source": "other"}}
	g.stub.installedVersion = func(id string) string {
		if id == "d" {
			return ""
		}
		return "1.0.0"
	}
	g.recordRequires("src", &runtime{components: []O{
		{"id": "a", "kind": "app", "version": "1.0.0", "requires": O{"shared": "1.0.0"}},
		{"id": "b", "kind": "app", "version": "1.0.0", "requires": O{}},
		{"id": "c", "kind": "app", "version": "1.0.0", "requires": O{"x": "1.0.0"}},
		{"id": "d", "kind": "app", "version": "1.0.0", "requires": O{"x": "1.0.0"}}}})
	want := O{"a": O{"source": "src", "requires": O{"shared": "1.0.0"}}, "b": O{"source": "src", "requires": O{"old": "1.0.0"}}, "c": O{"source": "other"}}
	saved, _ := readJSONObj(filepath.Join(g.conf["state_dir"], "origins.json"))
	if !reflect.DeepEqual(g.origins, want) || !reflect.DeepEqual(saved, want) {
		t.Errorf("required alone: a source listing the installed version records what it requires where its origin has no record: %s", asJSON(g.origins))
	}

	// the Store's own tools stay, even where a source marks them uninstallable
	store := rowsOf([]any{"tunnel_app", "app", O{"tunnel": "1.0.0"}}, []any{"tunnel", "tool", O{"mgu-uplink": "1.0.0"}},
		[]any{"mgu-uplink", "tool", O{}}, []any{"mgu-render", "tool", O{}}, []any{"app-privacy", "tool", O{}})
	for _, r := range store.values() {
		r.entry["uninstallable"] = true
	}
	s := testUpdater(t, map[string]string{"deploy_tool": "mgu-deploy", "store_app": "robertn_store", "uplink_tool": "mgu-uplink"})
	s.stub.installedOf = func(id string) *installedComp { return &installedComp{id: id, version: "1.0.0"} }
	s.stub.installedVersion = func(string) string { return "1.0.0" }
	removable := func(id string) bool { r, _ := store.get(id); return s.removableRow(id, r, store) }
	if got := asJSON(s.requiredAlone("tunnel_app", store)); got != `["tunnel"]` || removable("mgu-uplink") || removable("mgu-render") ||
		removable("app-privacy") || !removable("tunnel") {
		t.Errorf("required alone: an app's removal never takes the Store's tools along, nor can they be removed: %s", got)
	}
	// as one a version before queued (handover)
	ran := 0
	s.stub.deployTool = func([]string) int { ran++; return 0 }
	s.mu.Lock()
	done := s.uninstall(O{"op": "uninstall", "id": "mgu-uplink", "along": "tunnel_app"})
	s.mu.Unlock()
	if done || ran != 0 {
		t.Errorf("uninstall: a queued removal of the Store's tool does not run: %v %d", done, ran)
	}
}

// lines: what a client of the socket reads, one JSON object a line.
type lines struct {
	mu  sync.Mutex
	got []O
}

func (l *lines) read(c net.Conn) {
	br := bufio.NewReader(c)
	for {
		s, err := br.ReadString('\n')
		if err != nil {
			return
		}
		var o O
		json.Unmarshal([]byte(s), &o)
		l.mu.Lock()
		l.got = append(l.got, o)
		l.mu.Unlock()
	}
}

func (l *lines) all() []O {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]O(nil), l.got...)
}

func dial(t *testing.T, sock string) (net.Conn, *lines) {
	t.Helper()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	l := &lines{}
	go l.read(c)
	return c, l
}

func say(c net.Conn, req O) { c.Write([]byte(asJSON(req) + "\n")) }

func texts(st O, i int) string { return asJSON(obj(arr(st["components"])[i])["texts"]) }

// serving: an updater on a socket in a fresh folder, its state the given components.
func serving(t *testing.T, comps func(u *updater) []any) (*updater, string) {
	dir := filepath.Join(t.TempDir(), "run")
	sock := filepath.Join(dir, "updater.sock")
	u := testUpdater(t, map[string]string{"store_app": "robertn_store", "socket": sock})
	u.stub.state = func() O { return O{"type": "state", "busy": u.busy, "components": comps(u)} }
	u.mu.Lock()
	err := u.serve()
	u.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	return u, sock
}

func TestClientHello(t *testing.T) {
	tx := O{"de": O{"title": "D"}, "pt": O{"title": "P"}, "pt-BR": O{"title": "B"}, "fr": O{"title": "F"}}
	u, sock := serving(t, func(*updater) []any {
		return []any{O{"id": "a", "texts": tx}, O{"id": "b", "texts": nil}, O{"id": "c", "texts": O{"fr": O{}}}}
	})
	store, sl := dial(t, sock)
	_, pl := dial(t, sock)
	old, ol := dial(t, sock)
	say(store, O{"op": "hello", "id": "robertn_store", "version": "1.0.0", "language": "pt-BR", "progress": true})
	say(old, O{"op": "hello", "id": "robertn_store", "version": "0.9.0"})
	time.Sleep(200 * time.Millisecond)
	if g := sl.all(); len(g) != 1 || asJSON([]any{obj(arr(g[0]["components"])[0])["texts"], obj(arr(g[0]["components"])[1])["texts"],
		obj(arr(g[0]["components"])[2])["texts"]}) != `[{"pt":{"title":"P"},"pt-BR":{"title":"B"}},null,null]` {
		t.Errorf("hello: a new language gets the state at once, with its texts and its base language's: %s", asJSON(g))
	}
	time.Sleep(1200 * time.Millisecond) // every client has had its first state
	n := len(sl.all())
	np, no := len(pl.all()), len(ol.all())
	u.mu.Lock()
	u.busy = O{"id": "a", "phase": "download", "progress": 1.0, "total": 10.0}
	u.progressed()
	u.mu.Unlock()
	time.Sleep(400 * time.Millisecond)
	g, p, o := sl.all(), pl.all(), ol.all()
	if len(g) != n+1 || asJSON(g[n]) != asJSON(O{"type": "progress", "busy": O{"id": "a", "phase": "download", "progress": 1.0, "total": 10.0}}) ||
		len(p) != np+1 || len(o) != no+1 || p[np]["type"] != "state" || obj(p[np]["busy"])["progress"] != 1.0 || texts(p[np], 0) != asJSON(tx) {
		t.Errorf("progress: on its own to a client that asked for it, the state to the others: %s %s", asJSON(g), asJSON(p))
	}
	u.mu.Lock()
	u.progressed()
	u.changed()
	u.mu.Unlock()
	time.Sleep(400 * time.Millisecond)
	g, p = sl.all(), pl.all()
	if len(g) != n+2 || g[n+1]["type"] != "state" || len(p) != np+2 {
		t.Errorf("progress: a state on its way carries it: %s", asJSON(g[n:]))
	}
	say(store, O{"op": "hello", "id": "robertn_store", "version": "1.0.0", "language": "pt-BR", "progress": true})
	say(store, O{"op": "hello", "id": "robertn_store", "version": "1.0.0", "language": "de", "progress": true})
	time.Sleep(200 * time.Millisecond)
	if g = sl.all()[n+2:]; len(g) != 1 || texts(g[0], 0) != `{"de":{"title":"D"}}` {
		t.Errorf("hello: the same language again sends nothing, another one the state with its texts: %s", asJSON(g))
	}
}

func TestSelfInstallConnection(t *testing.T) {
	const ready = `{"type":"state"}` + "\n"
	const busy = `"busy":{"id":"mgu-updater","op":"install","phase":"install"}}` + "\n"
	const legacy = `{"type":"state",` + busy
	const installing = `{"type":"state","notifyHandover":true,` + busy
	for _, tc := range []struct {
		stop, replies string
		want          int
	}{
		{"hello", "", 1},
		{"install", ready, 1},
		{"queued", ready + `{"type":"state","components":[{"id":"mgu-updater","queued":true}]}`, 1},
		{"legacy", ready + legacy, 0},
		{"legacy partial", ready + legacy + `{"type":"sta`, 1},
		{"interrupted", ready + installing, 1},
		{"partial", ready + installing + `{"type":"hand`, 1},
		{"handover", ready + installing + `{"type":"handover"}`, 0},
	} {
		t.Run(tc.stop, func(t *testing.T) {
			var requests bytes.Buffer
			conn := struct {
				io.Reader
				io.Writer
			}{strings.NewReader(tc.replies), &requests}
			if got := cliRequest(conn, "install", self); got != tc.want {
				t.Errorf("exit %d, want %d", got, tc.want)
			}
			if tc.replies != "" && !strings.Contains(requests.String(), `"notifyHandover":true`) {
				t.Error("did not ask for handover confirmation")
			}
		})
	}
}

func TestSelfInstallHandover(t *testing.T) {
	u, sock := serving(t, func(*updater) []any { return nil })
	handed := newFuture()
	u.locked(func() {
		u.stored = []O{u.builtin()}
		rt := u.addRuntime(u.stored[0])
		rt.components = []O{tool(self, "99.0.0", O{})}
		u.stub.install = func(item O) bool { return item["id"] == self }
		u.stub.handover = handed.resolve
	})
	conn, err := net.DialTimeout("unix", sock, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	if got := cliRequest(conn, "install", self); got != 0 {
		t.Fatalf("exit %d", got)
	}
	select {
	case <-handed.done:
	case <-time.After(5 * time.Second):
		t.Fatal("self install did not hand over")
	}
}

func TestConnectHello(t *testing.T) {
	tx := O{"de": O{"title": "D"}, "fr": O{"title": "F"}}
	u, sock := serving(t, func(*updater) []any { return []any{O{"id": "a", "texts": tx}} })
	store, sl := dial(t, sock)
	_, ql := dial(t, sock)
	time.Sleep(100 * time.Millisecond)
	none := len(sl.all()) + len(ql.all())
	say(store, O{"op": "hello", "id": "robertn_store", "version": "1.0.0", "language": "de", "progress": true})
	time.Sleep(100 * time.Millisecond)
	if g := sl.all(); none != 0 || len(g) < 1 || texts(g[0], 0) != `{"de":{"title":"D"}}` {
		t.Errorf("connect: nothing before the client speaks; a hello first gets the state, in its language: %d %s", none, asJSON(g))
	}
	n := len(sl.all())
	time.Sleep(1200 * time.Millisecond)
	if g, q := sl.all(), ql.all(); len(g) != n || len(q) != 1 || texts(q[0], 0) != asJSON(tx) {
		t.Errorf("connect: a client that says nothing gets it after a second, with every language: %s", asJSON(q))
	}
	u.mu.Lock()
	u.changed()
	u.mu.Unlock()
	time.Sleep(400 * time.Millisecond)
	if len(sl.all()) != n+1 || len(ql.all()) != 2 {
		t.Errorf("connect: then both get each change")
	}
}

func TestPendingWebURL(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	store := &storeDataT{data: t.TempDir(), uid: os.Getuid(), gid: os.Getgid()}
	file := filepath.Join(store.data, "web-url")
	changed := make(chan struct{}, 1)
	u.stub.onChanged = func() { changed <- struct{}{} }
	wait := func() {
		t.Helper()
		select {
		case <-changed:
		case <-time.After(5 * time.Second):
			t.Fatal("web-url update did not finish")
		}
	}

	// The desired address changes while a writer is waiting for its turn.
	u.mu.Lock()
	u.webURL = "http://192.0.2.1/#t=old"
	u.writeWebURL(store)
	u.webURL = "http://192.0.2.2/#t=new"
	u.mu.Unlock()
	wait()
	if b, err := os.ReadFile(file); err != nil || string(b) != "http://192.0.2.2/#t=new\n" {
		t.Fatalf("web-url after address change: %q, %v", b, err)
	}

	// A write already in progress creates the file after access is disabled.
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	u.webURLQueue.Lock()
	u.mu.Lock()
	u.webURL = ""
	u.writeWebURL(store)
	u.mu.Unlock()
	err := os.WriteFile(file, []byte("http://192.0.2.2/#t=new\n"), 0o400)
	u.webURLQueue.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	wait()
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Errorf("web-url after disabling access: %v", err)
	}
}

func TestStoreSessions(t *testing.T) {
	tx := O{"de": O{"title": "D"}, "fr": O{"title": "F"}}
	u, sock := serving(t, func(*updater) []any { return []any{O{"id": "a", "texts": tx}} })
	checks := make(chan [3]bool, 2)
	u.stub.check = func(auto, force, light bool) {
		select {
		case checks <- [3]bool{auto, force, light}:
		default:
			t.Error("unexpected extra check")
		}
	}
	waitCheck := func(light bool) {
		t.Helper()
		select {
		case got := <-checks:
			if got != [3]bool{false, false, light} {
				t.Errorf("check: got %v, want auto=false force=false light=%v", got, light)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("no check with light=%v", light)
		}
	}
	trial := func(v string) {
		u.mu.Lock()
		u.storeTrial = &storeTrial{version: v}
		u.mu.Unlock()
	}
	trialOf := func() string {
		u.mu.Lock()
		defer u.mu.Unlock()
		if u.storeTrial == nil {
			return ""
		}
		return u.storeTrial.version
	}
	trial("0.9.50")
	// this Store: hello on connect
	store, sl := dial(t, sock)
	t0 := time.Now()
	say(store, O{"op": "hello", "id": "robertn_store", "version": "0.9.50", "language": "de", "progress": true})
	time.Sleep(300 * time.Millisecond)
	if g := sl.all(); len(g) != 1 || time.Since(t0) > time.Second || texts(g[0], 0) != `{"de":{"title":"D"}}` || trialOf() != "" {
		t.Errorf("this Store: its hello on connect ends its trial and gets one state at once, in its language: %s %q", asJSON(g), trialOf())
	}
	say(store, O{"op": "check", "open": true})
	waitCheck(true)
	// a published Store: nothing until its first state
	trial("0.9.49")
	pub, pl := dial(t, sock)
	time.Sleep(1300 * time.Millisecond)
	if g := pl.all(); len(g) != 1 || texts(g[0], 0) != asJSON(tx) {
		t.Errorf("a published Store, silent until its state: it gets the state, every language: %s", asJSON(g))
	}
	say(pub, O{"op": "hello", "id": "robertn_store", "version": "0.9.49", "language": "fr", "progress": true})
	say(pub, O{"op": "check"})
	waitCheck(false)
	time.Sleep(300 * time.Millisecond)
	if g := pl.all(); trialOf() != "" || len(g) < 2 || texts(g[1], 0) != `{"fr":{"title":"F"}}` {
		t.Errorf("a published Store: its hello after the state ends its trial and gets the state again, in its language: %s", asJSON(g))
	}
	if len(checks) != 0 {
		t.Error("unexpected extra check")
	}
}

func TestOpenCheck(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	var mu sync.Mutex
	refreshes := 0
	release := make(chan struct{}, 8)
	u.stub.checkUids = func() { u.unlocked(func() { <-release }) }
	u.stub.refresh = func(bool) {
		mu.Lock()
		refreshes++
		mu.Unlock()
	}
	count := func() int { mu.Lock(); defer mu.Unlock(); return refreshes }
	wait := func(f *future) {
		if f != nil {
			<-f.done
		}
	}
	run := func(req O) {
		u.mu.Lock()
		u.handle(req, nil, nil)
		f := u.checking
		u.mu.Unlock()
		release <- struct{}{}
		wait(f)
	}
	u.refreshedAt = 1
	run(O{"op": "check", "open": true})
	if count() != 0 {
		t.Errorf("open check: the sources only, without the deploy tool, however old its word: %d", count())
	}
	run(O{"op": "check"})
	if count() != 1 {
		t.Errorf("Check for updates: the deploy tool asked again: %d", count())
	}
	u.mu.Lock()
	u.handle(O{"op": "check", "open": true}, nil, nil)
	u.handle(O{"op": "check"}, nil, nil)
	f := u.checking
	u.mu.Unlock()
	release <- struct{}{}
	wait(f)
	if count() != 2 {
		t.Errorf("Check for updates while an open check is under way: that one asks it: %d", count())
	}
	boot := newFuture()
	boot.resolve()
	u.mu.Lock()
	u.refreshedAt = 0
	u.bootRefresh_ = boot
	f = u.check(true, false, false)
	u.mu.Unlock()
	release <- struct{}{}
	wait(f)
	if count() != 2 {
		t.Errorf("an automatic check while the start's first refresh runs: that one answers it: %d", count())
	}
	u.mu.Lock()
	u.bootRefresh_ = nil
	u.mu.Unlock()
	run(O{"op": "check", "open": true})
	if count() != 3 {
		t.Errorf("open check before this run has had the deploy tool's word: it asks it: %d", count())
	}
	u.mu.Lock()
	u.refreshedAt = 1
	u.handle(O{"op": "check", "open": true}, nil, nil)
	f = u.check(true, false, false)
	u.mu.Unlock()
	release <- struct{}{}
	wait(f)
	if count() != 4 {
		t.Errorf("an automatic check while an open check is under way: that one asks the deploy tool: %d", count())
	}
}

func TestBootRefresh(t *testing.T) {
	d := t.TempDir()
	var mu sync.Mutex
	refreshes := 0
	at := func(up string) *updater {
		os.WriteFile(filepath.Join(d, "uptime"), []byte(up+" 1.00\n"), 0o644)
		u := testUpdater(t, map[string]string{"proc": d})
		u.stub.refresh = func(bool) {
			mu.Lock()
			refreshes++
			mu.Unlock()
			u.refreshedAt = nowMs()
		}
		return u
	}
	count := func() int { mu.Lock(); defer mu.Unlock(); return refreshes }
	start := func(u *updater) {
		u.mu.Lock()
		u.bootRefreshStart()
		u.mu.Unlock()
	}
	start(at("120"))
	time.Sleep(50 * time.Millisecond)
	settled := count()
	start(at("59.7"))
	time.Sleep(50 * time.Millisecond)
	before := count()
	other := at("59.7")
	start(other)
	other.mu.Lock()
	other.refreshedAt = 1
	other.mu.Unlock()
	time.Sleep(500 * time.Millisecond)
	if settled != 1 || before != 1 || count() != 2 {
		t.Errorf("boot refresh: at once on a unit up for a while; on one just started, once it has been up 60 s; none after another refresh: %d %d %d",
			settled, before, count())
	}
}

func TestTakeQueue(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	mkdirp(u.conf["state_dir"], 0o755)
	os.WriteFile(filepath.Join(u.conf["state_dir"], "queue.json"), []byte(asJSON([]O{
		{"op": "install", "id": "app@other-src", "source": "other-src", "listed": "app", "unit": "app"},
		{"op": "install", "id": "app@usb:MY STICK/mgu-repo", "source": "usb:MY STICK/mgu-repo", "listed": "app", "unit": "app"},
		{"op": "install", "id": "../evil", "source": "other-src"},
		{"op": "install", "id": "app@", "source": "other-src"}})), 0o644)
	u.mu.Lock()
	u.takeQueue()
	var ids []string
	for _, q := range u.queue {
		ids = append(ids, str(q, "id"))
	}
	u.mu.Unlock()
	if asJSON(ids) != `["app@other-src","app@usb:MY STICK/mgu-repo"]` {
		t.Errorf("takeQueue: keeps <id>@<source> (stored and USB) and rejects malformed ids: %v", ids)
	}
}

func TestMainappProcess(t *testing.T) {
	proc := t.TempDir()
	put := func(pid, cmd, start string) {
		os.MkdirAll(filepath.Join(proc, pid), 0o755)
		os.WriteFile(filepath.Join(proc, pid, "cmdline"), []byte(cmd), 0o644)
		os.WriteFile(filepath.Join(proc, pid, "stat"), []byte(pid+" (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 "+start+" 0 0"), 0o644)
	}
	conf := map[string]string{"proc": proc}
	put("4201", "/usr/bin/node\x00/usr/lib/oap-mainapp/src/main.js\x00", "111")
	a, b := mainappProcess(conf), mainappProcess(conf)
	os.RemoveAll(filepath.Join(proc, "4201"))
	put("4209", "/usr/bin/node\x00/usr/lib/oap-mainapp21/src/main.js\x00", "222")
	c := mainappProcess(conf)
	if a != "4201:111" || b != a || c != "4209:222" {
		t.Errorf("mainappProcess: the app manager's process, found again once it has gone: %q %q %q", a, b, c)
	}
}

func TestDeployToolLines(t *testing.T) {
	d := t.TempDir()
	tool := filepath.Join(d, "split-deploy.sh")
	os.WriteFile(tool, []byte("#!/bin/sh\nprintf 'mgu-deploy: split ' >&2\nsleep 0.05\nprintf 'reason across chunks' >&2\nexit 1\n"), 0o755)
	u := testUpdater(t, map[string]string{"deploy": tool, "deploy_timeout_s": "10"})
	u.mu.Lock()
	code := u.deployTool(nil)
	why := u.deployError
	u.mu.Unlock()
	if code != 1 || why != "split reason across chunks" {
		t.Errorf("deployTool: a line written in parts, its last without a newline, is its reason: %d %q", code, why)
	}
}

// The whole report is taken before the run counts as over, however long each
// line takes; a process left holding the output does not keep the run.
func TestDeployToolReportSlow(t *testing.T) {
	tool := filepath.Join(t.TempDir(), "report-deploy.sh")
	os.WriteFile(tool, []byte("#!/bin/sh\nsleep 30 &\nfor i in 1 2 3 4 5 6 7 8; do echo \"@batch {\\\"done\\\":\\\"$i\\\"}\"; done\n"), 0o755)
	u := testUpdater(t, map[string]string{"deploy": tool, "deploy_timeout_s": "20"})
	var got []string
	u.mu.Lock()
	u.batchSaid = func(line string) {
		time.Sleep(500 * time.Millisecond)
		got = append(got, line)
	}
	start := time.Now()
	code := u.deployTool(nil)
	n, took := len(got), time.Since(start)
	u.mu.Unlock()
	if code != 0 || n != 8 || took > 15*time.Second {
		t.Errorf("deployTool: %d of 8 report lines taken when it ended with %d after %s", n, code, took)
	}
}

func TestSourceParts(t *testing.T) {
	d := t.TempDir()
	// a blob read back is checked without its time on disk rewritten
	data := []byte("hello-blob-no-utimes")
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(data))
	h.Write(data)
	id := hex.EncodeToString(h.Sum(nil))
	blobs := filepath.Join(d, "blobs")
	newBatchCache(blobs).keep(id, data, map[string]bool{id: true})
	os.Chtimes(filepath.Join(blobs, id), time.UnixMilli(5000), time.UnixMilli(5000))
	back := newBatchCache(blobs).blob(id)
	st, _ := os.Stat(filepath.Join(blobs, id))
	if !bytes.Equal(back, data) || st.ModTime().UnixMilli() != 5000 {
		t.Errorf("batchCache: blob() verifies without rewriting mtime on disk: %q %d", back, st.ModTime().UnixMilli())
	}

	// an app package's HMIs, title and entry-point icon
	icon := append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{1}, 16)...)
	pi, err := packageInfo([]tarFile{
		{name: "package/package.json", data: []byte(`{"name":"demo","version":"1.0.0"}`)},
		{name: "package/rhmiData/application.json", data: []byte(`{"application":{"uiDescriptions":[{"hmi":["ID7"]}],` +
			`"entryPoints":[{"textId":"TITLE","icon":"app.png"}],"variantGroups":[{"stringsPath":"./variantGroups/Common/texts",` +
			`"resourcesPath":"./variantGroups/Common/resources"}]}}`)},
		{name: "package/rhmiData/variantGroups/Common/texts/en_GB.json", data: []byte(`{"TITLE":"Demo Title"}`)},
		{name: "package/rhmiData/variantGroups/Common/resources/app.png", data: icon}})
	sum := sha256.Sum256(icon)
	if err != nil || pi.title != "Demo Title" || asJSON(pi.hmi) != `["ID7"]` || obj(pi.icon)["sha256"] != hex.EncodeToString(sum[:]) {
		t.Errorf("packageInfo: extracts hmi, title and entry-point icon: %+v %v", pi, err)
	}

	// a file copied with its hash; links, FIFOs and oversize files refused
	src := filepath.Join(d, "src.bin")
	body := bytes.Repeat([]byte("0123456789"), 30000)
	os.WriteFile(src, body, 0o644)
	os.Symlink(src, filepath.Join(d, "src.link"))
	syscall.Mkfifo(filepath.Join(d, "src.fifo"), 0o644)
	to := func(name string) func(int64) (string, error) {
		return func(int64) (string, error) { return filepath.Join(d, name), nil }
	}
	g, err := copyFileHashed(src, to("dst.bin"), int64(len(body)), false, "")
	out, _ := os.ReadFile(filepath.Join(d, "dst.bin"))
	sum = sha256.Sum256(body)
	if err != nil || g.size != int64(len(body)) || g.sha != hex.EncodeToString(sum[:]) || !bytes.Equal(out, body) {
		t.Errorf("copyFileHashed: copies the file and its sha256: %v", err)
	}
	_, e1 := copyFileHashed(filepath.Join(d, "src.link"), to("bad1"), 1<<20, false, "")
	_, e2 := copyFileHashed(filepath.Join(d, "src.fifo"), to("bad2"), 1<<20, false, "")
	_, e3 := copyFileHashed(src, to("bad3"), 100, false, "")
	if e1 == nil || e2 == nil || e3 == nil || exists(filepath.Join(d, "bad3")) {
		t.Errorf("copyFileHashed: refuses symlinks, FIFOs and oversize files: %v %v %v", e1, e2, e3)
	}

	// a repo's manifests read side by side, at most manifestParallel, in their order
	var ids []any
	for i := 0; i < 10; i++ {
		ids = append(ids, O{"id": fmt.Sprintf("app%d", i), "kind": "app", "path": fmt.Sprintf("app%d", i)})
	}
	var mu sync.Mutex
	in, most := 0, 0
	read := func(rel string) ([]byte, error) {
		if rel == "mgu-repo.json" {
			return []byte(asJSON(O{"schema": 1, "components": ids})), nil
		}
		mu.Lock()
		in++
		if in > most {
			most = in
		}
		mu.Unlock()
		time.Sleep(25 * time.Millisecond)
		mu.Lock()
		in--
		mu.Unlock()
		if !strings.HasSuffix(rel, "/mgu-app.json") {
			return nil, os.ErrNotExist
		}
		return []byte(asJSON(O{"id": strings.Split(rel, "/")[0], "version": "1.0.0"})), nil
	}
	cat, err := repoCatalog(read, "", "", nil, nil)
	var got []string
	if cat != nil {
		for _, c := range cat.Components {
			got = append(got, str(c, "id"))
		}
	}
	if err != nil || most < 2 || most > manifestParallel || len(got) != 10 || got[0] != "app0" || got[9] != "app9" {
		t.Errorf("repoCatalog: reads manifests in bounded parallel while preserving order: %d %v %v", most, got, err)
	}
}

func TestQueueOrder(t *testing.T) {
	run := func(comps []O, queue []O) (string, string) {
		u := testUpdater(t, map[string]string{"deploy_tool": "mgu-deploy", "store_app": "robertn_store"})
		u.stub.installedVersion = func(string) string { return "" }
		var order, handed []string
		finished := newFuture()
		u.stub.install = func(item O) bool {
			order = append(order, str(item, "id"))
			return item["id"] == self
		}
		u.stub.rollback = func(item O) bool {
			order = append(order, "rollback:"+str(item, "id"))
			return false
		}
		u.stub.handover = func() {
			for _, q := range u.queue {
				handed = append(handed, str(q, "id"))
			}
			finished.resolve()
		}
		u.stub.onChanged = func() {
			if u.busy == nil && len(u.queue) == 0 {
				finished.resolve()
			}
		}
		u.src = map[string]*runtime{"s": {def: O{"id": "s"}, components: comps}}
		u.queue = queue
		u.locked(u.next)
		select {
		case <-finished.done:
			return strings.Join(order, ","), strings.Join(handed, ",")
		case <-time.After(5 * time.Second):
			t.Fatal("queue neither emptied nor handed over")
			return "", ""
		}
	}
	in := func(id string) O { return O{"op": "install", "id": id, "source": "s"} }
	c := func(id string, req O) O { return O{"id": id, "requires": req} }

	o, h := run([]O{c("mgu-uplink", O{"mgu-updater": "99.0.0"}), c("mgu-updater", O{}), c("other", O{})},
		[]O{in("mgu-uplink"), in("other"), in("mgu-updater")})
	if o != "other,mgu-updater" || h != "mgu-uplink" {
		t.Errorf("queue: others first, then the updater before what needs it: %s / %s", o, h)
	}
	o, h = run([]O{c(self, O{}), c("toolB", O{self: "0.9.0"}), c("appA", O{"toolB": "2.0.0"}), c("plain", O{})},
		[]O{in("appA"), in("toolB"), in(self), in("plain")})
	if o != "plain,mgu-updater" || h != "appA,toolB" {
		t.Errorf("queue: hand over both the direct and transitive dependents: %s / %s", o, h)
	}
	o, _ = run([]O{c("kit_app", O{}), c("mgu-deploy", O{})}, []O{in("kit_app"), in("mgu-deploy")})
	if o != "mgu-deploy,kit_app" {
		t.Errorf("queue: the deploy tool first, then the app: %s", o)
	}
	comps := []O{c("robertn_store", O{}), c("mgu-updater", O{}), c("app_a", O{}), c("app_b", O{}), c("mgu-uplink", O{"mgu-updater": "99.0.0"})}
	o, h = run(comps, []O{in("robertn_store"), in("mgu-updater"), in("app_a"), {"op": "rollback", "id": "robertn_store"}, in("app_b"), in("mgu-uplink")})
	if o != "app_a,rollback:robertn_store,app_b,mgu-updater" || h != "robertn_store,mgu-uplink" {
		t.Errorf("queue: the Store's own install after the others and the updater's own update: %s / %s", o, h)
	}
	// the new version: what needed it, then the Store
	comps[4]["requires"] = O{}
	o, _ = run(comps, []O{in("robertn_store"), in("mgu-uplink")})
	if o != "mgu-uplink,robertn_store" {
		t.Errorf("queue: after the handover, what needed the new updater, then the Store: %s", o)
	}
}

func TestLoadConfStoreApp(t *testing.T) {
	dir := t.TempDir()
	base, local := filepath.Join(dir, "updater.conf"), filepath.Join(dir, "updater.local.conf")
	os.WriteFile(base, []byte("store_app = robertn_store\nfirst_check_s = 60\n"), 0o644)
	os.WriteFile(local, []byte("store_app = dzooky_store\nfirst_check_s = 5\n"), 0o644)
	t.Setenv("MGU_UPDATER_BASE_CONF", base)
	t.Setenv("MGU_UPDATER_CONF", local)
	conf := loadConf()
	if conf["store_app"] != "robertn_store" || conf["first_check_s"] != "5" {
		t.Errorf("the local conf changes other keys, never the Store's id: %v %v", conf["store_app"], conf["first_check_s"])
	}
}

// TestBuiltinSource: another Store's updater leaves its own built-in source
// behind; the updater's own takes its place and the owner's sources stay.
func TestBuiltinSource(t *testing.T) {
	const ours = `{"id":"mgu-store","type":"github","repo":"robertnisipeanu/mgu-store","builtin":true}`
	const other = `{"id":"games","type":"github","repo":"owner/games"}`
	const byURL = `{"id":"mgu-store","type":"https","url":"https://example.com/catalog.json","builtin":true}`
	const byRepo = `{"id":"mgu-store","type":"github","repo":"other/mgu-store","builtin":true}`
	for _, c := range []struct{ name, stored, want string }{
		{"its own", ours + "," + other, `robertnisipeanu/mgu-store owner/games`},
		{"an address", other + "," + byURL, `owner/games robertnisipeanu/mgu-store`},
		{"another repository", byRepo + "," + other, `robertnisipeanu/mgu-store owner/games`},
		{"a local folder", `{"id":"mgu-store","type":"file","path":"/tmp/store","builtin":true},` + other, `/tmp/store owner/games`},
		{"none", other, `robertnisipeanu/mgu-store owner/games`},
		{"its own added beside another", byURL + "," + other + `,{"id":"x","type":"github","repo":"robertnisipeanu/mgu-store","channel":"releases"}`, `robertnisipeanu/mgu-store owner/games`},
		{"both", byURL + "," + ours, `robertnisipeanu/mgu-store`},
	} {
		dir := t.TempDir()
		file := filepath.Join(dir, "sources.json")
		os.WriteFile(file, []byte(`{"schema":1,"sources":[`+c.stored+`]}`), 0o600)
		u := testUpdater(t, map[string]string{"sources": file, "state_dir": filepath.Join(dir, "state"), "builtin_repo": "robertnisipeanu/mgu-store"})
		var got []string
		builtin := 0
		for _, s := range u.stored {
			got = append(got, sourceLabel(s))
			if truthy(s["builtin"]) {
				builtin++
			}
		}
		if strings.Join(got, " ") != c.want || builtin != 1 {
			t.Errorf("%s: %v, %d built in", c.name, got, builtin)
		}
		if saved, err := loadSources(file); c.name != "none" && (err != nil || toJSON(saved) != toJSON(u.stored)) {
			t.Errorf("%s: sources.json: %v %v", c.name, saved, err)
		}
	}
}

func TestStoreUIDs(t *testing.T) {
	oap := t.TempDir()
	u := testUpdater(t, map[string]string{"oap_root": oap, "mainapp_uid": "12201", "store_app": "robertn_store"})
	reg := filepath.Join(oap, "oap_12201", "data", "apps")
	os.MkdirAll(reg, 0o755)
	app := func(id string, uid int) {
		os.WriteFile(filepath.Join(reg, id+".json"), []byte(fmt.Sprintf(`{"userId": %d}`, uid)), 0o644)
		os.MkdirAll(filepath.Join(oap, fmt.Sprintf("oap_%d", uid), "data"), 0o755)
	}
	app("robertn_store", 12204)
	u.aliases = O{"github:fork/mgu-store:robertn_store": "robertn_store2", "github:a/b:robertn_store_x": "robertn_store_x2",
		"github:other/store:robertn_store": "robertn_store3"}
	if got := u.storeUIDs(); !reflect.DeepEqual(got, []int{12204}) {
		t.Errorf("only the installed: %v", got)
	}
	app("robertn_store2", 12210)
	app("robertn_store_x2", 12211)
	if got := u.storeUIDs(); !reflect.DeepEqual(got, []int{12204, 12210}) {
		t.Errorf("the Store and its copy built beside it, not another app's: %v", got)
	}
	app("other_store", 12213)
	app("game", 12214)
	pkg := func(uid int, text string) {
		os.MkdirAll(filepath.Join(oap, fmt.Sprintf("oap_%d", uid), "source"), 0o755)
		os.WriteFile(filepath.Join(oap, fmt.Sprintf("oap_%d", uid), "source", "package.json"), []byte(text), 0o644)
	}
	pkg(12213, `{"name": "other_store", "mguStore": true}`)
	pkg(12214, `{"name": "game", "mguStore": "yes"}`)
	u.stores = declaredStores(u.conf, []string{"game", "other_store", "gone"})
	if got := u.storeUIDs(); !reflect.DeepEqual(got, []int{12204, 12210, 12213}) {
		t.Errorf("another Store that says so gets the secret, another app does not: %v", got)
	}
	u.stores = nil
	u.storeSecretUs = []int{12204}
	os.WriteFile(filepath.Join(oap, "oap_12204", "data", "updater-secret"), []byte(u.secret), 0o400)
	if !u.storeSecretsStale() {
		t.Errorf("a new copy of the Store makes the secrets stale")
	}
	u.storeSecretUs = []int{12204, 12210}
	os.WriteFile(filepath.Join(oap, "oap_12210", "data", "updater-secret"), []byte(u.secret), 0o400)
	if u.storeSecretsStale() {
		t.Errorf("each with this start's secret: not stale")
	}
	os.Remove(filepath.Join(oap, "oap_12210", "data", "updater-secret"))
	if !u.storeSecretsStale() {
		t.Errorf("a copy's secret gone: stale")
	}
	os.WriteFile(filepath.Join(oap, "oap_12210", "data", "updater-secret"), []byte(u.secret), 0o400)
	u.aliases["github:third/store:robertn_store"] = "robertn_store4"
	os.WriteFile(filepath.Join(reg, "robertn_store4.json"), []byte(`{"userId": 12212}`), 0o644)
	if u.storeSecretsStale() {
		t.Errorf("a copy without a data folder yet waits for it")
	}
}

func TestStoreSecretOther(t *testing.T) {
	oap := t.TempDir()
	u := testUpdater(t, map[string]string{"oap_root": oap})
	data := filepath.Join(oap, "oap_12204", "data")
	os.MkdirAll(data, 0o755)
	file := filepath.Join(data, "updater-secret")
	none := u.storeSecretOther(12204)
	os.WriteFile(file, []byte(strings.Repeat("a", 64)), 0o400)
	other := u.storeSecretOther(12204)
	os.Remove(file)
	os.WriteFile(file, []byte(u.secret), 0o400)
	own := u.storeSecretOther(12204)
	if none || !other || own {
		t.Errorf("secret: rewritten when the Store's file holds another updater's secret, not when it holds this one's or none: %v %v %v", none, other, own)
	}
}

// TestOverwriteFile: with no room for a second file, the Store's secret goes
// over the one an earlier start left.
func TestOverwriteFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "updater-secret")
	for _, old := range []string{strings.Repeat("a", 64), strings.Repeat("a", 100), "a"} {
		os.Remove(file)
		os.WriteFile(file, []byte(old), 0o400)
		secret := strings.Repeat("b", 64)
		if err := overwriteFile(file, []byte(secret)); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(file)
		st, _ := os.Stat(file)
		if string(b) != secret || st.Mode().Perm() != 0o400 {
			t.Errorf("over %d bytes: %q, mode %o", len(old), b, st.Mode().Perm())
		}
	}
	other := filepath.Join(dir, "other")
	os.WriteFile(other, []byte("kept"), 0o600)
	link := filepath.Join(dir, "link")
	os.Symlink(other, link)
	if err := overwriteFile(link, []byte("x")); err == nil {
		t.Error("a link is not followed")
	}
	if b, _ := os.ReadFile(other); string(b) != "kept" {
		t.Errorf("the link's target was written: %q", b)
	}
	if err := overwriteFile(filepath.Join(dir, "none"), []byte("x")); err == nil {
		t.Error("nothing to write over")
	}
}

// TestProxyDuringDownloads: the proxy set while downloads and an icon fetch
// read the settings (run with -race: no read of a setting being written).
func TestProxyDuringDownloads(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"lease": filepath.Join(dir, "no-lease.json"), "local_conf": filepath.Join(dir, "local.conf")})
	rt := &runtime{def: O{"id": "shop", "type": "https", "url": "https://updates.example/catalog.json"}, status: "ok",
		components: []O{{"id": "a", "version": "1.0.0", "icon": O{"ref": "a.png", "sha256": nil}}}}
	rt.reader = newReader(rt.def, u.ctx)
	u.mu.Lock()
	u.src["shop"] = rt
	u.mu.Unlock()
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				if _, err := u.fetcher.request(req{url: "https://updates.example/a", name: "a", maxBytes: 10}); err == nil {
					t.Error("a download without internet got through")
				}
			}
		}()
	}
	u.mu.Lock()
	icons := u.fetchIcons(rt)
	u.mu.Unlock()
	for i := 0; i < 20; i++ {
		u.mu.Lock()
		proxy := "http://127.0.0.1:3128"
		if i%2 == 1 {
			proxy = ""
		}
		if why := u.setProxy(proxy); why != nil {
			t.Errorf("proxy %q: %v", proxy, why)
		}
		u.mu.Unlock()
	}
	wg.Wait()
	<-icons.done
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.conf["proxy"] != "" {
		t.Errorf("the last proxy setting: %q", u.conf["proxy"])
	}
}

// faultyReader: a source whose every read faults (a parser that breaks on what it reads).
type faultyReader struct{}

func (faultyReader) isNetwork() bool                               { return false }
func (faultyReader) catalog([]string) (*listing, error)            { panic("bad header") }
func (faultyReader) icon(O) ([]byte, error)                        { panic("bad icon") }
func (faultyReader) artifact(O, progressFn, artOpts) (*got, error) { panic("bad artifact") }
func (faultyReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	panic("bad files")
}

// TestFaultsReleaseState: a fault reading a source, its icons or installing
// leaves nothing waiting: the source failed, its icons done, the queue moving.
func TestFaultsReleaseState(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	rt := &runtime{def: O{"id": "stick", "type": "file", "path": "/nowhere"}, reader: faultyReader{}, status: "ok",
		components: []O{{"id": "a", "version": "1.0.0", "icon": O{"ref": "a.png"}}}}
	u.mu.Lock()
	u.src["stick"] = rt
	read := u.checkSource("stick", nil)
	u.mu.Unlock()
	select {
	case <-read.done:
	case <-time.After(5 * time.Second):
		t.Fatal("a source whose read faults is never done")
	}
	u.mu.Lock()
	if rt.checking != nil || rt.status != "error" || !strings.Contains(jsStr(rt.err), "internal error") {
		t.Errorf("source: %q %v %v", rt.status, rt.err, rt.checking != nil)
	}
	icons := u.fetchIcons(rt)
	u.mu.Unlock()
	select {
	case <-icons.done:
	case <-time.After(5 * time.Second):
		t.Fatal("icons whose read faults are never done")
	}
	var mu sync.Mutex
	var ran []string
	u.stub.install = func(item O) bool {
		mu.Lock()
		ran = append(ran, str(item, "id"))
		mu.Unlock()
		if str(item, "id") == "bad" {
			panic("bad package")
		}
		return false
	}
	u.mu.Lock()
	u.queue = []O{{"op": "install", "id": "bad", "source": "stick"}, {"op": "install", "id": "good", "source": "stick"}}
	u.next()
	u.mu.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	for {
		u.mu.Lock()
		idle := u.busy == nil && len(u.queue) == 0
		why := u.errors["bad"]
		u.mu.Unlock()
		mu.Lock()
		n := len(ran)
		mu.Unlock()
		if idle && n == 2 {
			if !strings.Contains(why, "internal error") {
				t.Errorf("install: the failure recorded: %q", why)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("install: the queue stopped after a fault: ran %v", ran)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// slowIconReader: a source whose icons take a while, counting how many are read at once.
type slowIconReader struct {
	mu       sync.Mutex
	in, most int
	listing  *listing
}

func (r *slowIconReader) isNetwork() bool { return false }
func (r *slowIconReader) catalog([]string) (*listing, error) {
	return r.listing.clone(), nil
}
func (r *slowIconReader) icon(O) ([]byte, error) {
	r.mu.Lock()
	r.in++
	if r.in > r.most {
		r.most = r.in
	}
	r.mu.Unlock()
	time.Sleep(30 * time.Millisecond)
	r.mu.Lock()
	r.in--
	r.mu.Unlock()
	return append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{1}, 16)...), nil
}
func (r *slowIconReader) artifact(O, progressFn, artOpts) (*got, error) {
	return nil, errors.New("none")
}
func (r *slowIconReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	return nil, false, errors.New("none")
}

func TestIconsBoundedAndOnce(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	r := &slowIconReader{}
	rt := &runtime{def: O{"id": "isrc", "type": "file", "path": "/x"}, reader: r, status: "ok"}
	for i := 0; i < 8; i++ {
		rt.components = append(rt.components, O{"id": fmt.Sprintf("ic%d", i), "version": "1.0.0", "icon": O{"ref": fmt.Sprintf("ic%d.png", i)}})
	}
	var mu sync.Mutex
	changes := 0
	u.stub.onChanged = func() { mu.Lock(); changes++; mu.Unlock() }
	u.mu.Lock()
	u.src["isrc"] = rt
	f := u.fetchIcons(rt)
	u.mu.Unlock()
	<-f.done
	mu.Lock()
	defer mu.Unlock()
	if r.most < 2 || r.most > iconParallel || changes != 1 {
		t.Errorf("icons: read side by side, at most %d at once (%d), one change for all (%d)", iconParallel, r.most, changes)
	}
}

func TestCheckedKept(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	r := &slowIconReader{listing: &listing{Mode: "catalog", Components: []O{{"id": "x", "kind": "app", "version": "1.0.0",
		"artifact": O{"name": "x@1.0.0.tgz", "size": 1.0, "sha256": nil}}}, Offers: []O{}, Skipped: []string{}}}
	rt := &runtime{def: O{"id": "s1", "type": "file", "path": "/x"}, reader: r, status: "ok", components: []O{}, offers: []O{}}
	read := func() {
		u.mu.Lock()
		u.src["s1"] = rt
		f := u.checkSource("s1", nil)
		u.mu.Unlock()
		<-f.done
	}
	read()
	st1, err := os.Stat(u.cacheFile("s1"))
	if err != nil {
		t.Fatal(err)
	}
	u.mu.Lock()
	t1 := rt.checkedAt
	u.mu.Unlock()
	time.Sleep(30 * time.Millisecond)
	read()
	st2, _ := os.Stat(u.cacheFile("s1"))
	b, _ := os.ReadFile(u.checkedFile("s1"))
	u.mu.Lock()
	t2 := rt.checkedAt
	u.mu.Unlock()
	if !st1.ModTime().Equal(st2.ModTime()) || strings.TrimSpace(string(b)) != jsNum(t2.(float64)) || t2.(float64) <= t1.(float64) {
		t.Errorf("checkSource: .checked kept (%q, %v), the unchanged listing not written again (%v %v)", b, t2, st1.ModTime(), st2.ModTime())
	}
}

func TestBuildStreams(t *testing.T) {
	node := buildNode(t)
	dir := t.TempDir()
	pkg, _ := tgz([]tarFile{{"package/package.json", []byte(`{"name":"bapp","version":"1.0.0"}`), 0o644}}, 1)
	script := "const fs = require('fs'), path = require('path');\n" +
		"process.stderr.write('x'.repeat(2 << 20));\n" +
		"process.stdout.write('chunk-one');\n" +
		"setTimeout(() => { process.stdout.write('-chunk-two');\n" +
		"  fs.writeFileSync(path.join(process.env.MGU_OUT, 'bapp@1.0.0.tgz'), Buffer.from('" + base64.StdEncoding.EncodeToString(pkg) + "', 'base64'));\n" +
		"}, 30);\n"
	var mu sync.Mutex
	var logs []string
	dst := filepath.Join(dir, "built.tgz")
	g, err := runBuild(buildOpts{conf: map[string]string{"build_uid": "12995", "build_gid": "12995", "fetch_uid": "12991", "web_uid": "12996",
		"state_dir": filepath.Join(dir, "state"), "build_max_bytes": strconv.Itoa(8 << 20), "build_timeout_s": "20", "node": node},
		entry: O{"id": "bapp", "version": "1.0.0", "script": O{"node": "build.js", "args": []any{}}},
		files: []tarFile{{"build.js", []byte(script), 0o644}},
		log:   func(l string) { mu.Lock(); logs = append(logs, l); mu.Unlock() },
		to:    func(int64) (string, error) { return dst, nil }})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(dst)
	mu.Lock()
	defer mu.Unlock()
	if g.file != dst || !bytes.Equal(b, pkg) || g.sha != sha256hex(pkg) || !contains(logs, "build bapp: chunk-one-chunk-two") {
		t.Errorf("runBuild: output in whole lines, the package streamed to the file it names: %v %v", g, logs)
	}
}

// TestNothingStartsInHandover: what is queued while the updater hands over
// waits for the new version.
func TestNothingStartsInHandover(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	ran := 0
	u.stub.install = func(O) bool { ran++; return false }
	u.mu.Lock()
	u.handingOver = true
	u.queue = []O{{"op": "install", "id": "late", "source": "s"}}
	u.next()
	busy, left := u.busy, len(u.queue)
	u.mu.Unlock()
	time.Sleep(50 * time.Millisecond)
	if busy != nil || left != 1 || ran != 0 {
		t.Errorf("handover: nothing started (%v), the request kept (%d)", busy, left)
	}
}

// partlyFaultyReader: icons that take a while to read, but one whose read faults at once.
type partlyFaultyReader struct{ faultyReader }

func (partlyFaultyReader) icon(c O) ([]byte, error) {
	if c["id"] == "bad" {
		panic("bad icon")
	}
	time.Sleep(30 * time.Millisecond)
	return append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, bytes.Repeat([]byte{2}, 16)...), nil
}

// TestIconFaultAlone: an icon whose read faults fails alone; the icons after it are read.
func TestIconFaultAlone(t *testing.T) {
	u := testUpdater(t, map[string]string{})
	rt := &runtime{def: O{"id": "stick", "type": "file", "path": "/nowhere"}, reader: partlyFaultyReader{}, status: "ok"}
	ids := []string{"bad"}
	for i := 1; i <= 2*iconParallel; i++ {
		ids = append(ids, fmt.Sprintf("ok%d", i))
	}
	for _, id := range ids {
		rt.components = append(rt.components, O{"id": id, "version": "1.0.0", "icon": O{"ref": id + ".png"}})
	}
	u.mu.Lock()
	u.src["stick"] = rt
	f := u.fetchIcons(rt)
	u.mu.Unlock()
	<-f.done
	u.mu.Lock()
	defer u.mu.Unlock()
	var missed []string
	for _, c := range rt.components[1:] {
		if !exists(u.iconFile("stick", c)) {
			missed = append(missed, str(c, "id"))
		}
	}
	if len(missed) != 0 || obj(u.iconFailures()[u.iconFailureKey("stick", rt.components[0])]) == nil {
		t.Errorf("icons: not read after the faulting one: %v; its failure: %v", missed, u.iconFailures())
	}
}

// packageReader: a source whose artifact is pkg; and whose build files are
// first only part of the repo, and fault when asked for the whole.
type packageReader struct {
	faultyReader
	pkg   []byte
	mu    sync.Mutex
	reads int
}

func (r *packageReader) artifact(O, progressFn, artOpts) (*got, error) {
	return &got{data: r.pkg, inMemory: true}, nil
}
func (r *packageReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	r.mu.Lock()
	r.reads++
	n := r.reads
	r.mu.Unlock()
	if n > 1 {
		panic("bad repo")
	}
	return []tarFile{{"build.js", []byte("// builds"), 0o644}}, true, nil
}

// installed: waits for the queue to run dry; the failure recorded for id.
func installed(t *testing.T, u *updater, id string) string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		u.mu.Lock()
		idle, why := u.busy == nil && len(u.queue) == 0, u.errors[id]
		u.mu.Unlock()
		if idle && why != "" {
			return why
		}
		if time.Now().After(deadline) {
			t.Fatalf("install of %s: never ends", id)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestFaultsReleaseMore: a fault in an install once its trial, download and
// room are taken, or in its build, fails it as an install, and each of them
// is put back.
func TestFaultsReleaseMore(t *testing.T) {
	dir := t.TempDir()
	for _, d := range []string{"opt/" + self, "scratch"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	deploy := filepath.Join(dir, "deploy")
	if err := os.WriteFile(deploy, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	u := testUpdater(t, map[string]string{"tool_root": filepath.Join(dir, "opt"), "scratch_dir": filepath.Join(dir, "scratch"), "deploy": deploy})
	u.stub.checkUids = func() {}
	pkg := []byte("an updater package")
	r := &packageReader{pkg: pkg}
	rt := &runtime{def: O{"id": "stick", "type": "file", "path": "/nowhere"}, reader: r, status: "ok",
		components: []O{{"id": self, "kind": "tool", "title": "Updater", "version": "9.9.9",
			"artifact": O{"name": self + "@9.9.9.tgz", "size": float64(len(pkg)), "sha256": sha256hex(pkg)}}}}
	trial := filepath.Join(dir, "opt", self, "trial")
	var verified string
	var taken []bool
	u.stub.deployTool = func(args []string) int {
		verified = args[2]
		taken = []bool{exists(trial), exists(verified), u.scratch.usedNow() > 0}
		panic("bad deploy")
	}
	u.mu.Lock()
	u.src["stick"] = rt
	u.queue = []O{{"op": "install", "id": self, "source": "stick"}}
	u.next()
	u.mu.Unlock()
	why := installed(t, u, self)
	if why != internalError || !reflect.DeepEqual(taken, []bool{true, true, true}) || exists(trial) || exists(verified) || u.scratch.usedNow() != 0 {
		t.Errorf("install: fails as %q; trial, download and room taken %v, then put back: %v %v %d", why, taken, exists(trial), exists(verified), u.scratch.usedNow())
	}

	rt.components = []O{{"id": "bapp", "kind": "app", "title": "B", "version": "1.0.0", "path": "apps/bapp", "script": O{"node": "build.js"},
		"artifact": O{"name": "bapp@1.0.0.tgz", "size": 10.0, "sha256": strings.Repeat("a", 64)}}}
	u.mu.Lock()
	u.queue = []O{{"op": "install", "id": "bapp", "source": "stick"}}
	u.next()
	u.mu.Unlock()
	why = installed(t, u, "bapp")
	u.mu.Lock()
	building := len(u.building) > 0
	u.mu.Unlock()
	if why != internalError || building || r.reads != 2 || u.scratch.usedNow() != 0 {
		t.Errorf("build: fails as %q, building %v after %d reads, room %d", why, building, r.reads, u.scratch.usedNow())
	}
}

// TestBuildInRoom: a fault in a build gives its room back.
func TestBuildInRoom(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"scratch_dir": dir})
	u.mu.Lock()
	defer u.mu.Unlock()
	func() {
		defer func() { _ = recover() }()
		made := &madeOver{entry: O{"id": "x"}, files: []tarFile{{"build.js", []byte("x"), 0o644}}}
		_, _ = u.buildIn(&prep{slot: "build"}, room{}, roomOf(made, 1<<20), made, nil, nil)
		t.Error("buildIn: no fault without a donor")
	}()
	if n := u.scratch.usedNow(); n != 0 {
		t.Errorf("buildIn: room left taken after a fault: %d", n)
	}
}

// TestHandoverOnce: a handover under way is not started again, and the
// watcher hands over to the version current names only when nothing else
// runs and no handover is under way.
func TestHandoverOnce(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "opt", self)
	for _, v := range []string{"1.0.0", "2.0.0"} {
		if err := os.MkdirAll(filepath.Join(root, "versions", v), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("versions/2.0.0", filepath.Join(root, "current")); err != nil {
		t.Fatal(err)
	}
	here, _ := filepath.EvalSymlinks(filepath.Join(root, "versions", "1.0.0"))
	u := testUpdater(t, map[string]string{"tool_root": filepath.Join(dir, "opt")})
	u.mu.Lock()
	defer u.mu.Unlock()
	// a second handover returns at once (a real one ends the process)
	u.handingOver = true
	u.handover()
	handed := 0
	u.stub.handover = func() { handed++ }
	u.followCurrent(here)
	if handed != 0 || exists(filepath.Join(root, "trial")) {
		t.Errorf("watcher: handed over during a handover (%d)", handed)
	}
	u.handingOver = false
	u.busy = O{"id": "a", "op": "install"}
	u.followCurrent(here)
	if handed != 0 {
		t.Errorf("watcher: handed over while busy (%d)", handed)
	}
	u.busy = nil
	u.followCurrent(here)
	b, _ := os.ReadFile(filepath.Join(root, "trial"))
	if handed != 1 || string(b) != "versions/1.0.0\n" || !exists(filepath.Join(root, "trial-local")) {
		t.Errorf("watcher: one handover, on trial back to this version: %d %q", handed, b)
	}
}

// TestProcGroup: a child's group is signalled until it has exited, never after.
func TestProcGroup(t *testing.T) {
	var sent []string
	g := &procGroup{pid: 4242, kill: func(pid int, sig syscall.Signal) error {
		sent = append(sent, fmt.Sprintf("%d %d", pid, int(sig)))
		return nil
	}}
	also := 0
	if !g.send(syscall.SIGTERM, func() { also++ }) {
		t.Error("procGroup: a running child is signalled")
	}
	g.exit()
	if g.send(syscall.SIGKILL, func() { also++ }) {
		t.Error("procGroup: an exited child is not signalled")
	}
	if !reflect.DeepEqual(sent, []string{fmt.Sprintf("-4242 %d", int(syscall.SIGTERM))}) || also != 1 {
		t.Errorf("procGroup: sent %v, also %d", sent, also)
	}
}

// TestRunOnRetries: a job meets download children that end as they start a few times at most.
func TestRunOnRetries(t *testing.T) {
	ended := func() *fetchWorker { return &fetchWorker{ended: true, jobs: map[int]*fetchJobRun{}} }
	started := 0
	_, _, err := runOn(ended(), func() (*fetchWorker, error) { started++; return ended(), nil }, O{}, func(O) {}, func(O, error) {})
	if err == nil || started != 3 {
		t.Errorf("runOn: %v after %d new children", err, started)
	}
}

// TestProxyNoted: a request's result is the proxy's state only while that proxy is set.
func TestProxyNoted(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"local_conf": filepath.Join(dir, "local.conf"), "lease": filepath.Join(dir, "no-lease.json")})
	u.stub.check = func(bool, bool, bool) {}
	f := u.fetcher
	u.mu.Lock()
	defer u.mu.Unlock()
	if why := u.setProxy("http://127.0.0.1:3128"); why != nil {
		t.Fatal(why)
	}
	f.noteProxy("http://127.0.0.1:3128", "proxy refused")
	if f.proxyErr() != "proxy refused" {
		t.Errorf("proxy: a failure through it: %v", f.proxyErr())
	}
	if why := u.setProxy("http://127.0.0.1:3129"); why != nil {
		t.Fatal(why)
	}
	f.noteProxy("http://127.0.0.1:3128", "proxy refused")
	if f.proxyErr() != nil {
		t.Errorf("proxy: a failure through the one set before: %v", f.proxyErr())
	}
	f.noteProxy("http://127.0.0.1:3129", "proxy timed out")
	f.noteProxy("http://127.0.0.1:3128", nil)
	if f.proxyErr() != "proxy timed out" {
		t.Errorf("proxy: a success through the one set before: %v", f.proxyErr())
	}
}

// TestRequestFault: a request whose handling faults is answered with the
// generic error, and leaves the codes free for the next one.
func TestRequestFault(t *testing.T) {
	u, sock := serving(t, func(*updater) []any { return []any{} })
	u.mu.Lock()
	u.stored = []O{{"id": "shop", "type": "https", "url": "https://updates.example/catalog.json"}}
	u.codes = nil
	secret := u.secret
	u.mu.Unlock()
	c, l := dial(t, sock)
	say(c, O{"op": "code-remove", "source": "shop", "id": "c1", "secret": secret, "rid": 7.0})
	deadline := time.Now().Add(5 * time.Second)
	var got O
	for got == nil && time.Now().Before(deadline) {
		for _, m := range l.all() {
			if m["rid"] == 7.0 {
				got = m
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if got["type"] != "error" || got["error"] != internalError {
		t.Errorf("request: a fault answered as %v", got)
	}
	if !codesLock.TryLock() {
		t.Fatal("codes: left locked after a fault")
	}
	codesLock.Unlock()
}

// TestRestoreFault: a fault restoring a lost app once its copy and room are
// taken fails the restore, and puts both back.
func TestRestoreFault(t *testing.T) {
	dir := t.TempDir()
	uid := strconv.Itoa(os.Getuid())
	proc := filepath.Join(dir, "proc", "4201")
	for _, d := range []string{"oap/oap_" + uid + "/data", "proc/4201", "scratch"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	os.WriteFile(filepath.Join(proc, "cmdline"), []byte("/usr/bin/node\x00/usr/lib/oap-mainapp/src/main.js\x00"), 0o644)
	os.WriteFile(filepath.Join(proc, "stat"), []byte("4201 (node) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 111 0 0"), 0o644)
	pkg := filepath.Join(dir, "a@1.0.0.tgz")
	os.WriteFile(pkg, []byte("a kept package"), 0o600)
	u := testUpdater(t, map[string]string{"oap_root": filepath.Join(dir, "oap"), "mainapp_uid": uid, "proc": filepath.Join(dir, "proc"),
		"scratch_dir": filepath.Join(dir, "scratch")})
	u.stub.refresh = func(bool) {}
	u.stub.checkUids = func() {}
	var verified string
	var taken []bool
	u.stub.deployTool = func(args []string) int {
		verified = args[2]
		taken = []bool{exists(verified), u.scratch.usedNow() > 0}
		panic("bad deploy")
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.lost = []O{{"id": "a", "version": "1.0.0"}}
	func() {
		defer func() {
			if p := recover(); p != nil {
				t.Errorf("restore: the fault reached its caller: %v", p)
			}
		}()
		u.restore(O{"id": "a", "version": "1.0.0", "package": pkg})
	}()
	if !reflect.DeepEqual(taken, []bool{true, true}) || exists(verified) || u.scratch.usedNow() != 0 || u.errors["a"] != internalError || u.busy != nil {
		t.Errorf("restore: copy and room taken %v, then put back (%v %d); failure %q, busy %v", taken, exists(verified), u.scratch.usedNow(), u.errors["a"], u.busy)
	}
}

// The lost listing's turn leaves the deploy tool's own update free to queue, and is asked again until it ran.
func TestRelistLost(t *testing.T) {
	dir := t.TempDir()
	u := testUpdater(t, map[string]string{"deploy_tool": "mgu-deploy", "store_app": "robertn_store", "state_dir": dir,
		"oap_root": filepath.Join(dir, "oap"), "mainapp_uid": fmt.Sprint(os.Getuid()), "proc": filepath.Join(dir, "proc")})
	u.stub.refresh = func(bool) {}
	u.stub.checkUids = func() {}
	runs := 0
	u.stub.deployTool = func(args []string) int { runs++; return 0 }
	for _, d := range []string{filepath.Join(dir, "oap", "oap_"+u.conf["mainapp_uid"], "data"), filepath.Join(dir, "proc", "40")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "proc", "40", "cmdline"), []byte("/usr/bin/node\x00/usr/lib/oap-mainapp/src/main.js\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.busy = O{"id": self, "op": "install"}
	u.fallbackLost = true
	u.relistLost()
	u.relistLost()
	if len(u.queue) != 1 || truthy(u.boot["relisted"]) {
		t.Fatalf("queued %v, noted %v", u.queue, u.boot["relisted"])
	}
	if c := u.enqueue(O{"op": "install", "id": "mgu-deploy"}); c != "" || len(u.queue) != 2 {
		t.Fatalf("the deploy tool's update refused (%q), queue %v", c, u.queue)
	}
	u.queue = nil
	u.relistLost()
	if len(u.queue) != 1 {
		t.Fatal("not asked again after the queue was dropped")
	}
	u.queue = nil
	u.relist()
	u.relistLost()
	if runs != 1 || len(u.queue) != 0 {
		t.Fatalf("ran %d times, queue %v", runs, u.queue)
	}
}

func TestCancelQueued(t *testing.T) {
	u := testUpdater(t, map[string]string{"deploy_tool": "mgu-deploy", "store_app": "robertn_store"})
	u.stub.installedVersion = func(id string) string {
		if id == "app_uninst" || id == "tool_along" || id == "other_app" || id == "met" {
			return "1.0.0"
		}
		return ""
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.stored = []O{{"id": "s", "type": "github", "repo": "o/r"}}
	u.src = map[string]*runtime{"s": {def: O{"id": "s"}, components: []O{
		{"id": "busy_app", "kind": "app", "title": "Busy", "version": "1.0.0"},
		{"id": "queued_app", "kind": "app", "title": "Queued", "version": "1.0.0"},
		{"id": "auto_app", "kind": "app", "title": "Auto", "version": "1.0.0"},
		{"id": "dep", "kind": "tool", "title": "Dep", "version": "1.0.0"},
		{"id": "met", "kind": "tool", "title": "Met", "version": "1.0.0"},
		{"id": "need_dep", "kind": "app", "title": "NeedDep", "version": "1.0.0", "requires": O{"dep": "1.0.0"}},
		{"id": "need_met", "kind": "app", "title": "NeedMet", "version": "1.0.0", "requires": O{"met": "1.0.0"}},
		{"id": "other_app", "kind": "app", "title": "Other", "version": "1.0.0"},
		{"id": "app_uninst", "kind": "app", "title": "Uninst", "version": "1.0.0"},
		{"id": "tool_along", "kind": "tool", "title": "ToolAlong", "version": "1.0.0"},
	}}}
	u.busy = O{"id": "busy_app", "op": "install", "phase": "download"}
	queue := []O{
		{"op": "install", "id": "queued_app", "source": "s"},
		{"op": "install", "id": "auto_app", "source": "s", "auto": true},
		{"op": "relay", "id": "other_app"},
		{"op": "install", "id": "dep", "source": "s"},
		{"op": "install", "id": "need_dep", "source": "s"},
		{"op": "install", "id": "met", "source": "s"},
		{"op": "install", "id": "need_met", "source": "s"},
		{"op": "uninstall", "id": "app_uninst"},
		{"op": "uninstall", "id": "tool_along", "along": "app_uninst"},
	}
	u.queue = append([]O(nil), queue...)
	left := func() string {
		var ids []string
		for _, q := range u.queue {
			ids = append(ids, str(q, "id"))
		}
		return strings.Join(ids, " ")
	}
	cancel := func(req O) any {
		req["op"], req["secret"] = "cancel", u.secret
		return u.handle(req, nil, nil)
	}
	if got := u.handle(O{"op": "cancel", "id": "queued_app"}, nil, nil); got != "forbidden" {
		t.Fatalf("cancel without the secret: %v", got)
	}
	if got := cancel(O{}); got != "cancel needs an id" {
		t.Fatalf("cancel without an id: %v", got)
	}
	if cancel(O{"id": ""}); len(u.queue) != len(queue) {
		t.Fatalf("an empty id cancelled: %s", left())
	}
	// only what was asked for can be cancelled; the running install is not in the queue
	var can []string
	for _, x := range arr(u.state()["components"]) {
		if c := obj(x); c["cancellable"] == true {
			can = append(can, str(c, "id"))
		}
	}
	if sort.Strings(can); strings.Join(can, " ") != "app_uninst dep met need_dep need_met queued_app tool_along" {
		t.Errorf("cancellable rows: %v", can)
	}
	for _, id := range []string{"busy_app", "missing", "auto_app", "other_app"} {
		if got := cancel(O{"id": id}); got != nil {
			t.Fatalf("cancel %s: %v", id, got)
		}
	}
	if left() != "queued_app auto_app other_app dep need_dep met need_met app_uninst tool_along" || u.busy["id"] != "busy_app" {
		t.Fatalf("cancelling what cannot be cancelled changed the queue: %s, busy %v", left(), u.busy)
	}
	// an install with what needs it; a met requirement keeps its app; a removal with the tools queued along
	for _, id := range []string{"queued_app", "dep", "met", "app_uninst"} {
		cancel(O{"id": id})
	}
	if left() != "auto_app other_app need_met" {
		t.Errorf("after the cancels: %s", left())
	}
	u.queue = append([]O(nil), queue...)
	cancel(O{"all": true})
	if left() != "auto_app other_app" || u.busy["id"] != "busy_app" {
		t.Errorf("after Cancel all: %s, busy %v", left(), u.busy)
	}
}
