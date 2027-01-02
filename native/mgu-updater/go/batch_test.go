package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// batchUnit: an ahead unit whose deploy tool takes several packages in one
// run; play answers such a run, given its packages by id, in place of
// installing them all.
type batchUnit struct {
	*aheadUnit
	installed map[string]string
	runs      [][]string // each run's ids, in order
	args      []string   // of the last one
	refreshes int
	play      func(files map[string]string) int
}

func newBatchUnit(t *testing.T, r reader, comps ...O) *batchUnit {
	t.Helper()
	b := &batchUnit{aheadUnit: newAheadUnit(t, r, nil, comps...), installed: map[string]string{}}
	b.canBatch = true
	b.stub.installedVersion = func(id string) string { return b.installed[id] }
	b.stub.refresh = func(bool) { b.refreshes++ }
	one := b.stub.deployTool
	b.stub.deployTool = func(args []string) int {
		b.deployError = ""
		if args[0] != "install-batch" {
			id := strings.Split(filepath.Base(args[2]), "@")[0]
			b.runs = append(b.runs, []string{id})
			code := one(args)
			if code == 0 {
				b.installed[id] = strings.TrimSuffix(strings.Split(filepath.Base(args[2]), "@")[1], ".tgz")
			}
			return code
		}
		files, ids := map[string]string{}, []string{}
		for i, a := range args {
			if a == "--artifact" {
				id := strings.Split(filepath.Base(args[i+1]), "@")[0]
				files[id], ids = args[i+1], append(ids, id)
			}
		}
		b.args, b.runs = args, append(b.runs, ids)
		if b.play != nil {
			return b.play(files)
		}
		for _, id := range ids {
			b.begin(files[id])
			b.done(files[id])
		}
		return 0
	}
	return b
}

func (b *batchUnit) checkScratch(t *testing.T) {
	t.Helper()
	if n := b.scratch.usedNow(); n != 0 {
		t.Errorf("%d bytes of RAM not given back", n)
	}
}

func (b *batchUnit) checkResult(t *testing.T, id, version string) {
	t.Helper()
	want(t, id+" version", b.installed[id], version)
	want(t, id+" error", b.errors[id], "")
	if version != "" {
		want(t, id+" source", str(obj(b.origins[id]), "source"), "s")
	} else if b.origins[id] != nil {
		t.Errorf("cancelled %s has origin %v", id, b.origins[id])
	}
}

func (b *batchUnit) row(id string) O {
	for _, x := range arr(b.state()["components"]) {
		if obj(x)["id"] == id {
			return obj(x)
		}
	}
	return O{}
}

func (b *batchUnit) say(format string, a ...any) { b.batchSaid(batchMark + fmt.Sprintf(format, a...)) }

// begin: as the deploy tool, whether it began the package: its mark was there.
func (b *batchUnit) begin(file string) bool {
	if os.Remove(file+".queued") != nil {
		b.say(`{"cancelled":%q}`, file)
		return false
	}
	b.say(`{"at":%q,"phase":"install"}`, file)
	return true
}

func (b *batchUnit) done(file string) {
	id, v, _ := strings.Cut(strings.TrimSuffix(filepath.Base(file), ".tgz"), "@")
	b.installed[id] = v
	b.say(`{"done":%q}`, file)
}

// together: first installs alone, held until the rest is ready, which then goes in one run.
func (b *batchUnit) together(t *testing.T, first string, rest ...string) {
	t.Helper()
	gate := make(chan struct{})
	b.gate[first] = gate
	b.start(first)
	<-b.began
	b.start(rest...)
	for _, id := range rest {
		b.until(t, id+" is ready", func() bool { p := b.ahead[id]; return p != nil && p.ended() })
	}
	close(gate)
}

func (b *batchUnit) order(t *testing.T) string {
	t.Helper()
	b.idle(t)
	var out []string
	b.locked(func() {
		for _, r := range b.runs {
			out = append(out, strings.Join(r, "+"))
		}
	})
	return strings.Join(out, " ")
}

func tool(id, version string, requires O) O {
	c := listedApp(id, version)
	c["kind"], c["requires"] = "tool", requires
	return c
}

func want(t *testing.T, what, got, exp string) {
	t.Helper()
	if got != exp {
		t.Fatalf("%s: %q, not %q", what, got, exp)
	}
}

func TestBatch(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), tool("c", "1.0.0", nil), listedApp("d", "1.0.0"))
	b.together(t, "a", "b", "c", "d")
	want(t, "runs", b.order(t), "a b+c+d")
	b.locked(func() {
		if b.refreshes != 2 {
			t.Errorf("%d refreshes for two runs", b.refreshes)
		}
		for _, id := range []string{"a", "b", "c", "d"} {
			if obj(b.origins[id])["source"] == nil || b.errors[id] != "" {
				t.Errorf("%s: origin %v, error %q", id, b.origins[id], b.errors[id])
			}
		}
		if b.batch != nil || len(b.ahead) != 0 {
			t.Errorf("left: %v, %v", b.batch, b.ahead)
		}
	})
	b.checkScratch(t)
}

// A deploy tool that does not say it can gets one package a run.
func TestBatchOldTool(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.canBatch = false
	b.together(t, "a", "b", "c")
	want(t, "runs", b.order(t), "a b c")
	if canBatch(O{"version": "0.8.51"}) || canBatch(nil) || !canBatch(O{"can": []any{"install-batch"}}) {
		t.Error("what a status says it can")
	}

	// one put in its place since refuses the run: each alone, once more
	b = newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.play = func(map[string]string) int { b.deployError = "unknown command install-batch"; return 2 }
	b.together(t, "a", "b", "c")
	want(t, "runs", b.order(t), "a b+c b c")
	b.locked(func() {
		if len(b.errors) != 0 {
			t.Errorf("errors: %v", b.errors)
		}
	})
}

func TestBatchKeepsApart(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("robertn_store", "1.0.0"),
		tool("mgu-uplink", "1.0.0", nil), listedApp("c", "1.0.0"))
	b.together(t, "a", "b", "robertn_store", "mgu-uplink", "c")
	want(t, "runs", b.order(t), "a b+c mgu-uplink robertn_store")

	b = newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), tool("mgu-deploy", "1.0.0", nil), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.together(t, "a", "mgu-deploy", "b", "c")
	want(t, "the deploy tool first, alone", b.order(t), "a mgu-deploy b+c")

	// a tool that came from another source needs an option of its own
	b = newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), tool("c", "2.0.0", nil), listedApp("d", "1.0.0"))
	b.installed["c"], b.origins["c"] = "1.0.0", O{"source": "elsewhere"}
	b.together(t, "a", "b", "c", "d")
	want(t, "another source's", b.order(t), "a b+d c")
}

// What is not ready goes with the next run; what needs it waits for it.
func TestBatchReadyOnly(t *testing.T) {
	hold := make(chan struct{})
	r := &stepReader{hold: map[string]chan struct{}{"slow": hold}}
	b := newBatchUnit(t, r, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), tool("slow", "1.0.0", nil), listedApp("c", "1.0.0"),
		func() O { c := listedApp("needs", "1.0.0"); c["requires"] = O{"slow": "1.0.0"}; return c }())
	gate := make(chan struct{})
	b.gate["a"] = gate
	b.start("a")
	<-b.began
	b.start("b", "slow", "c", "needs")
	b.until(t, "b and c are ready", func() bool { return b.ready("b")() && b.ready("c")() })
	b.play = func(f map[string]string) int {
		for _, id := range []string{"b", "c"} {
			b.begin(f[id])
			b.done(f[id])
		}
		b.play = nil
		close(hold)
		return 0
	}
	close(gate)
	got := b.order(t)
	if got != "a b+c slow+needs" && got != "a b+c slow needs" {
		t.Fatalf("runs: %q", got)
	}
}

func TestBatchRequirements(t *testing.T) {
	app := listedApp("app", "1.0.0")
	app["requires"] = O{"lib": "1.0.0"}
	comps := []O{listedApp("a", "1.0.0"), tool("lib", "1.0.0", nil), app, listedApp("b", "1.0.0")}
	b := newBatchUnit(t, &stepReader{}, comps...)
	b.together(t, "a", "lib", "app", "b")
	want(t, "runs", b.order(t), "a lib+app+b")
	if s := strings.Join(b.args, " "); !strings.Contains(s, "--needs app=lib") || !strings.Contains(s, "--cancellable --yes") {
		t.Errorf("args: %s", s)
	}

	// it fails: what needs it says so on its own row, the rest is installed
	b = newBatchUnit(t, &stepReader{}, comps...)
	b.play = func(f map[string]string) int {
		b.begin(f["lib"])
		b.say(`{"failed":%q,"why":"lib.service is not healthy","refused":false}`, f["lib"])
		b.say(`{"later":%q}`, f["app"])
		b.begin(f["b"])
		b.done(f["b"])
		return 1
	}
	b.together(t, "a", "lib", "app", "b")
	want(t, "runs", b.order(t), "a lib+app+b")
	b.locked(func() {
		want(t, "lib", b.errors["lib"], "install failed: lib.service is not healthy; nothing is installed")
		want(t, "b", b.errors["b"], "")
		if !strings.HasPrefix(b.errors["app"], "needs lib 1.0.0 or newer") {
			t.Errorf("app: %q", b.errors["app"])
		}
	})
}

// One fails, at each place, the one at its turn included.
func TestBatchFailures(t *testing.T) {
	for _, bad := range []string{"b", "c", "d"} {
		b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"), listedApp("d", "1.0.0"))
		b.installed[bad] = "0.9.0"
		b.play = func(f map[string]string) int {
			for _, id := range []string{"b", "c", "d"} {
				if id == bad {
					b.say(`{"failed":%q,"why":"not for this unit","refused":true}`, f[id])
					continue
				}
				b.begin(f[id])
				b.done(f[id])
			}
			return 1
		}
		b.together(t, "a", "b", "c", "d")
		want(t, "runs", b.order(t), "a b+c+d")
		b.locked(func() {
			for _, id := range []string{"b", "c", "d"} {
				exp := ""
				if id == bad {
					exp = "not for this unit; nothing changed"
				}
				want(t, bad+" bad: "+id, b.errors[id], exp)
				if (b.origins[id] == nil) != (id == bad) {
					t.Errorf("%s bad: origin of %s: %v", bad, id, b.origins[id])
				}
			}
		})
		b.checkScratch(t)
	}
}

// A run cut short: what it ended stands, what it had begun failed, the rest
// is installed by the next one.
func TestBatchCut(t *testing.T) {
	for _, c := range []struct {
		code int
		why  string
		errC string
		runs string
	}{
		{1, "the deploy tool did not finish within 90 min and was stopped", "install failed: the deploy tool did not finish within 90 min and was stopped; nothing is installed", "a b+c+d d"},
		{guardStopped, "MainApp stopped", "", "a b+c+d d"},
	} {
		b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"), listedApp("d", "1.0.0"))
		b.play = func(f map[string]string) int {
			b.begin(f["b"])
			b.done(f["b"])
			b.begin(f["c"])
			b.deployError = c.why
			return c.code
		}
		b.together(t, "a", "b", "c", "d")
		want(t, "runs", b.order(t), c.runs)
		b.locked(func() {
			want(t, "c", b.errors["c"], c.errC)
			want(t, "b and d", b.errors["b"]+b.errors["d"], "")
		})
	}

	// nothing begun: the reason is each one's, and nothing runs again
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.play = func(map[string]string) int { b.deployError = "Data partition (/var/opt): full"; return 1 }
	b.together(t, "a", "b", "c")
	want(t, "runs", b.order(t), "a b+c")
	b.locked(func() {
		for _, id := range []string{"b", "c"} {
			want(t, id, b.errors[id], "install failed: Data partition (/var/opt): full; nothing is installed")
		}
	})
}

// The rows while a run lasts, and Cancel: what is begun goes on, the rest can go.
func TestBatchCancel(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"), listedApp("d", "1.0.0"), listedApp("e", "1.0.0"))
	shows := func(id string, queued, can bool) {
		t.Helper()
		if r := b.row(id); r["queued"] != queued || r["cancellable"] != can {
			t.Errorf("%s: queued %v, cancellable %v", id, r["queued"], r["cancellable"])
		}
	}
	b.play = func(f map[string]string) int {
		shows("c", true, true)
		b.begin(f["b"])
		b.begin(f["c"]) // both under way, c shown
		want(t, "busy", str(b.busy, "id"), "c")
		shows("b", true, false)
		shows("c", false, false)
		shows("d", true, true)
		b.requestCancel("d", false)
		shows("d", false, false)
		b.requestCancel("c", false)
		if b.enqueue(O{"op": "uninstall", "id": "b"}) == "" {
			t.Error("b can be removed while it installs")
		}
		b.enqueue(O{"op": "install", "id": "b", "source": "s"})
		if len(b.queue) != 1 {
			t.Errorf("queued: %v", b.queue)
		}
		b.done(f["b"])
		b.done(f["c"])
		if b.begin(f["d"]) {
			t.Error("d begun after its cancel")
		}
		b.begin(f["e"])
		b.done(f["e"])
		return 0
	}
	b.together(t, "a", "b", "c", "d", "e")
	want(t, "runs", b.order(t), "a b+c+d+e")
	b.locked(func() {
		b.checkResult(t, "d", "")
		for _, id := range []string{"b", "c", "e"} {
			b.checkResult(t, id, "1.0.0")
		}
	})
	b.checkScratch(t)
}

// What the run leaves for another has not failed: no error (installEnded, which counts failures too),
// its package kept; and a run that begins nothing is followed by one that does.
func TestBatchLater(t *testing.T) {
	r := &stepReader{}
	b := newBatchUnit(t, r, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"), listedApp("d", "1.0.0"))
	b.play = func(f map[string]string) int {
		if len(b.runs) > 4 {
			t.Error("runs without an end")
			b.play = nil
		}
		for _, id := range []string{"b", "c", "d"} {
			if f[id] != "" {
				b.say(`{"later":%q}`, f[id])
			}
		}
		return 0
	}
	b.together(t, "a", "b", "c", "d")
	// each time the first goes alone next; the last has no other beside it
	want(t, "runs", b.order(t), "a b+c+d b c+d c d")
	b.locked(func() {
		if len(b.errors) != 0 {
			t.Errorf("errors %v", b.errors)
		}
	})
	for _, id := range []string{"b", "c", "d"} {
		if n := r.seen(id); n != 1 {
			t.Errorf("%s: read %d times", id, n)
		}
	}
	b.checkScratch(t)

	// all of it later or cancelled, the one that led too
	b = newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.play = func(f map[string]string) int {
		b.requestCancel("b", false)
		b.say(`{"cancelled":%q}`, f["b"])
		b.say(`{"later":%q}`, f["c"])
		return 0
	}
	b.together(t, "a", "b", "c")
	want(t, "runs", b.order(t), "a b+c c")
	b.locked(func() {
		b.checkResult(t, "b", "")
		b.checkResult(t, "c", "1.0.0")
		if len(b.errors) != 0 {
			t.Errorf("errors %v", b.errors)
		}
	})
}

// The one at its turn whose package was made then, not ahead, is kept too.
func TestBatchLeadKept(t *testing.T) {
	r := &stepReader{hold: map[string]chan struct{}{}}
	hold := make(chan struct{})
	r.hold["b"] = hold
	b := newBatchUnit(t, r, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.play = func(f map[string]string) int {
		b.play = nil
		b.begin(f["c"])
		b.done(f["c"])
		b.say(`{"later":%q}`, f["b"])
		return 0
	}
	b.start("a")
	b.until(t, "a is installed", func() bool { return b.busy == nil })
	b.start("b")
	b.start("c")
	b.until(t, "c is ready", b.ready("c"))
	close(hold)
	want(t, "runs", b.order(t), "a b+c b")
	if n := r.seen("b"); n != 1 {
		t.Errorf("b: read %d times", n)
	}
	b.checkScratch(t)
}

// --needs only where what is installed does not do.
func TestBatchNeedsUnmet(t *testing.T) {
	app := listedApp("app", "1.0.0")
	app["requires"] = O{"lib": "1.0.0"}
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), tool("lib", "1.2.0", nil), app)
	b.installed["lib"] = "1.1.0"
	b.together(t, "a", "lib", "app")
	want(t, "runs", b.order(t), "a lib+app")
	if s := strings.Join(b.args, " "); strings.Contains(s, "--needs") {
		t.Errorf("args: %s", s)
	}
}

// The one at its turn waits behind the run's tools: Cancel and Cancel all work on it until it is begun.
func TestBatchCancelLead(t *testing.T) {
	for _, all := range []bool{false, true} {
		b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("lead", "1.0.0"), tool("t", "1.0.0", nil), listedApp("d", "1.0.0"))
		b.play = func(f map[string]string) int {
			if r := b.row("lead"); r["cancellable"] != true {
				t.Errorf("before anything is begun: %v", r["cancellable"])
			}
			b.begin(f["t"])
			if r := b.row("lead"); r["queued"] != true || r["cancellable"] != true || b.busy["id"] != "t" {
				t.Errorf("behind a tool: queued %v, cancellable %v, busy %v", r["queued"], r["cancellable"], b.busy)
			}
			if all {
				b.requestCancel("", true)
			} else {
				b.requestCancel("lead", false)
			}
			if r := b.row("lead"); r["queued"] != false || r["cancellable"] != false {
				t.Errorf("cancelled: queued %v, cancellable %v", r["queued"], r["cancellable"])
			}
			b.done(f["t"])
			for _, id := range []string{"lead", "d"} {
				if b.begin(f[id]) {
					b.done(f[id])
				}
			}
			return 0
		}
		b.together(t, "a", "lead", "t", "d")
		want(t, "runs", b.order(t), "a lead+t+d")
		exp := "1.0.0"
		if all {
			exp = ""
		}
		b.locked(func() {
			b.checkResult(t, "lead", "")
			b.checkResult(t, "t", "1.0.0")
			b.checkResult(t, "d", exp)
		})
		b.checkScratch(t)
	}

	// before the run began any: busy shows another; once begun it goes on
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("lead", "1.0.0"), listedApp("d", "1.0.0"))
	b.play = func(f map[string]string) int {
		want(t, "busy", str(b.busy, "id"), "lead")
		b.requestCancel("lead", false)
		want(t, "busy after", str(b.busy, "id"), "d")
		b.begin(f["d"])
		b.requestCancel("d", false)
		b.done(f["d"])
		return 0
	}
	b.together(t, "a", "lead", "d")
	want(t, "runs", b.order(t), "a lead+d")
	b.locked(func() {
		b.checkResult(t, "lead", "")
		b.checkResult(t, "d", "1.0.0")
	})
}

// All of a run cancelled before it began any: no row is busy, and one of them asked for again is queued and installed.
func TestBatchCancelAllEarly(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("lead", "1.0.0"), listedApp("d", "1.0.0"))
	b.play = func(f map[string]string) int {
		b.play = nil
		b.requestCancel("", true)
		if b.busy == nil || b.busy["id"] != nil {
			t.Errorf("busy after Cancel all: %v", b.busy)
		}
		if why := b.request("lead", false); why != nil {
			t.Errorf("asked for again: %v", why)
		}
		if len(b.queue) != 1 || b.queue[0]["id"] != "lead" {
			t.Errorf("queued: %v", b.queue)
		}
		b.say(`{"cancelled":%q}`, f["lead"])
		b.say(`{"cancelled":%q}`, f["d"])
		return 0
	}
	b.together(t, "a", "lead", "d")
	want(t, "runs", b.order(t), "a lead+d lead")
	b.locked(func() {
		b.checkResult(t, "lead", "1.0.0")
		b.checkResult(t, "d", "")
		if len(b.errors) != 0 {
			t.Errorf("errors: %v", b.errors)
		}
	})
	b.checkScratch(t)
}

// The report read from a real run's output, as it comes.
func TestBatchOutput(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	goOn, one := filepath.Join(t.TempDir(), "go"), b.stub.deployTool
	script := `#!/bin/sh
[ "$1" = install-batch ] || exit 0
rm "$3.queued"; echo "@batch {\"at\":\"$3\",\"phase\":\"install\"}"
while [ ! -e ` + goOn + ` ]; do sleep 0.02; done
echo "@batch {\"done\":\"$3\"}"
echo "mgu-deploy: last words" >&2
rm "$5.queued"; echo "@batch {\"failed\":\"$5\",\"why\":\"bad\",\"refused\":true}"
exit 1
`
	if err := os.WriteFile(b.conf["deploy"], []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	b.stub.deployTool = func(args []string) int {
		if args[0] != "install-batch" {
			return one(args)
		}
		b.stub.deployTool = nil
		return b.deployTool(args)
	}
	b.together(t, "a", "b", "c")
	b.until(t, "b is under way", func() bool { it := b.batch.at("b"); return it != nil && it.begun && b.busy["id"] == "b" })
	if err := os.WriteFile(goOn, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	b.idle(t)
	b.locked(func() {
		want(t, "c", b.errors["c"], "bad; nothing changed")
		if b.origins["b"] == nil || b.errors["b"] != "" {
			t.Errorf("b: %v %q", b.origins["b"], b.errors["b"])
		}
	})
}

// A run that went through without saying what became of one it began: it is
// installed when its version is the current one and was not before.
func TestBatchUnsaid(t *testing.T) {
	b := newBatchUnit(t, &stepReader{}, listedApp("a", "1.0.0"), listedApp("b", "1.0.0"), listedApp("c", "1.0.0"))
	b.play = func(files map[string]string) int {
		b.begin(files["b"])
		b.installed["b"] = "1.0.0"
		b.begin(files["c"])
		return 0
	}
	b.together(t, "a", "b", "c")
	b.idle(t)
	b.locked(func() {
		b.checkResult(t, "b", "1.0.0")
		want(t, "c", b.errors["c"], "install failed: the deploy tool did not say what became of it; nothing is installed")
		if b.origins["c"] != nil {
			t.Errorf("c has origin %v", b.origins["c"])
		}
	})
	b.checkScratch(t)
}

func TestPrivacyWaitsForStart(t *testing.T) {
	dir := t.TempDir()
	deploy, tool := filepath.Join(dir, "deploy"), filepath.Join(dir, "patch.js")
	node := filepath.Join(dir, "node")
	for f, text := range map[string]string{
		deploy: "#!/bin/sh\ncat " + dir + "/status\n", node: "#!/bin/sh\necho '{\"state\":\"mismatch\"}'\n", tool: ""} {
		if err := os.WriteFile(f, []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	u := testUpdater(t, map[string]string{"deploy": deploy, "privacy_tool": tool, "node": node})
	for reason, exp := range map[string]any{"the new version runs from its next start": nil, "starts at the next boot": "mismatch"} {
		st := fmt.Sprintf(`{"components":[],"can":["install-batch"],"pending_reboot":[{"id":"app-privacy","reason":%q}]}`, reason)
		if err := os.WriteFile(filepath.Join(dir, "status"), []byte(st), 0o600); err != nil {
			t.Fatal(err)
		}
		u.locked(func() { u.refresh(true) })
		if u.privacy != exp || !u.canBatch {
			t.Errorf("%s: privacy %v, canBatch %v", reason, u.privacy, u.canBatch)
		}
	}
}
