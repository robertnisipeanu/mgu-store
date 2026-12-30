package main

// Several ready packages installed by one run of the deploy tool
// (install-batch; deploy/README.md, "Several components in one run").
//
// The install at its turn takes along the queued installs whose packages
// are ready, as far as the order allows (gather); it waits for none, and
// what is not ready goes with the next run. Each stays in the queue, and
// can be cancelled, until the deploy tool begins it: a file beside its
// package, <package>.queued, is taken away by whichever of the two comes
// first. The run reports each one's phase and outcome as they happen, and
// each has its own row, error and origin as if installed alone.
//
// Installed on their own: the deploy tool, the updater, the uplink and the
// Store, which the updater checks itself, and an install the run has no
// option for (another source's, an older app).

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// batchMark: how a line of the run's report starts; a JSON object follows.
const batchMark = "@batch "

// batchItem: one install of a run.
type batchItem struct {
	item, entry O
	pkg         *preparedPackage
	prep        *prep // nil for the one at its turn
	had         bool
	before      string // what current pointed at
	begun       bool
	ended       bool
	cancelled   bool
	later       bool // the run left it for another
}

type batch struct{ items []*batchItem }

func (it *batchItem) mark() string { return it.pkg.g.file + ".queued" }

// at: the install of request id the run has not ended yet, or nil.
func (b *batch) at(id string) *batchItem {
	if b != nil {
		for _, it := range b.items {
			if !it.ended && str(it.item, "id") == id {
				return it
			}
		}
	}
	return nil
}

// requests: those the run has not ended yet.
func (b *batch) requests() []O {
	var out []O
	if b != nil {
		for _, it := range b.items {
			if !it.ended {
				out = append(out, it.item)
			}
		}
	}
	return out
}

// cancel: whether queued request q can go: one of the run only while the
// deploy tool has not begun it. Its package stays until the run ends, which
// may be reading it.
func (b *batch) cancel(q O) bool {
	it := b.at(str(q, "id"))
	if it == nil {
		return true
	}
	if os.Remove(it.mark()) != nil {
		return false
	}
	it.cancelled, it.ended = true, true
	return true
}

// showAnother: busy names one the run has not ended, in place of one that
// was cancelled before the run began any; none when none is left.
func (b *batch) showAnother(busy O) {
	busy["id"] = nil
	if left := b.requests(); len(left) > 0 {
		busy["id"] = left[0]["id"]
	}
}

// batchable: whether item can go with others in one run. Locked.
func (u *updater) batchable(item, entry O) bool {
	id := itemUnit(item)
	return id != u.conf["deploy_tool"] && id != self && id != u.conf["uplink_tool"] && id != u.conf["store_app"] &&
		item["recorderInstall"] != true && !u.sharedRecorder(id) && !u.moved(item, entry) && !u.older(item, entry)
}

// gather: the run lead goes with, the ready installs after it taken along;
// nil when it goes alone. Locked.
func (u *updater) gather(lead *batchItem) *batch {
	alone := u.alone == str(lead.item, "id")
	u.alone = ""
	if alone || !u.canBatch || !u.batchable(lead.item, lead.entry) {
		return nil
	}
	b := &batch{items: []*batchItem{lead}}
	brings := map[string]O{itemUnit(lead.item): lead.entry}
	for _, q := range u.upcoming() {
		id, unit := str(q, "id"), itemUnit(q)
		// what the order puts last, or a removal: the installs after it wait for it
		if q["op"] != "install" || unit == self || unit == u.conf["uplink_tool"] || unit == u.conf["store_app"] {
			break
		}
		p := u.ahead[id]
		if p == nil || !p.ended() || p.pkg == nil || truthy(q["auto"]) != truthy(lead.item["auto"]) || unit == pythonTool {
			continue // a build may be running on the Python
		}
		rt, own := u.listed(q)
		if own == nil || rt != p.rt || toJSON(asInstalled(q, own)) != p.made || !u.batchable(q, p.entry) ||
			u.incompatible(p.entry) != "" || u.notAnothers(q, unit) != nil || !u.metWith(p.entry, brings) {
			continue
		}
		if !u.scratch.claim(p.pkg.spare) {
			continue // it gave its RAM to another
		}
		delete(u.ahead, id)
		b.items = append(b.items, &batchItem{item: q, entry: p.entry, pkg: p.pkg, prep: p,
			had: u.installedVersion(unit, str(p.entry, "kind")) != ""})
		brings[unit] = p.entry
	}
	if len(b.items) == 1 {
		return nil
	}
	return b
}

// metWith: entry's requirements are met, or brought by the ones before it in
// its run, which installs tools before apps. Locked.
func (u *updater) metWith(entry O, brings map[string]O) bool {
	req := obj(entry["requires"])
	for _, dep := range sortedKeys(req) {
		min := jsStr(req[dep])
		if u.requirementMet(dep, min) {
			continue
		}
		e := brings[dep]
		if e == nil || compareVersions(str(e, "version"), min) < 0 || entry["kind"] == "tool" && e["kind"] != "tool" {
			return false
		}
	}
	return true
}

// needsInRun: the --needs options: which of b needs which other of it, where
// what is installed does not do. Locked.
func (u *updater) needsInRun(b *batch) []string {
	var out []string
	for _, it := range b.items {
		req := obj(it.entry["requires"])
		for _, dep := range sortedKeys(req) {
			for _, o := range b.items {
				if o != it && itemUnit(o.item) == dep && !u.requirementMet(dep, jsStr(req[dep])) {
					out = append(out, "--needs", itemUnit(it.item)+"="+dep)
				}
			}
		}
	}
	return out
}

// runBatch: b through one run of the deploy tool. Its first is as the others
// from here on: queued until it is begun, and again when the run ends before
// that. Locked; unlocks while it runs.
func (u *updater) runBatch(b *batch) {
	lead := b.items[0]
	args := []string{"install-batch"}
	var ids []string
	for _, it := range b.items {
		it.before, _ = os.Readlink(filepath.Join(u.conf["tool_root"], itemUnit(it.item), "current"))
		if err := os.WriteFile(it.mark(), nil, 0o600); err != nil {
			logLine(fmt.Sprintf("%s: %s", itemUnit(it.item), err.Error())) // the run leaves it out
		}
		args = append(args, "--artifact", it.pkg.g.file)
		ids = append(ids, itemUnit(it.item)+"@"+str(it.entry, "version"))
	}
	args = append(append(args, u.needsInRun(b)...), "--cancellable")
	if truthy(lead.item["auto"]) {
		args = append(args, "--keep-safe-mode")
	}
	logLine("one run for " + strings.Join(ids, ", "))
	u.batch = b
	u.queue = append([]O{lead.item}, u.queue...)
	u.busy = O{"id": lead.item["id"], "op": "install", "phase": "install"}
	u.changed()
	defer func() { u.batch, u.batchSaid = nil, nil }()
	u.batchSaid = func(line string) { u.batchReport(b, line) }
	code := u.deployTool(append(args, "--yes"))
	why := u.deployError
	u.checkUids()

	// got: the run got to some, so what it did not begin has not failed
	begun, known, got := false, false, false
	for _, it := range b.items {
		begun = begun || it.begun
		known = known || it.ended && !it.cancelled
		got = got || it.begun || it.ended || it.later
	}
	if code == 2 && !got && strings.HasPrefix(why, "unknown command") {
		// another deploy tool than the one that said it could took its place
		u.canBatch, got = false, true
	}
	if known && code != 0 && why != "" {
		logLine("the run ended with: " + why)
	}
	for _, it := range b.items {
		if it.ended {
			continue
		}
		switch {
		case it.begun && code == guardStopped:
			u.batchEnded(it, nil, true)
		case it.begun && code == 0 && u.tookOver(it.entry, it.before):
			// a run in which one failed exits with another status
			u.batchEnded(it, nil, false)
		case it.begun || !got && code != guardStopped:
			if code == 0 {
				why = "the deploy tool did not say what became of it"
			}
			u.batchEnded(it, u.installFailure(it.entry, it.before, why, code == 2 && !it.begun), false)
		}
	}
	if !begun && !known {
		u.alone = str(lead.item, "id") // the next run would do no more: this one ends either way
	}
	for _, it := range b.items {
		if it.ended {
			it.pkg.remove() // twice does nothing
			continue
		}
		// still queued: its package waits for the next run
		os.Remove(it.mark())
		if it.prep == nil {
			it.prep, u.atTurn = u.atTurn, nil
			it.prep.turn, it.prep.pkg = false, it.pkg
		}
		it.pkg.spare = u.scratch.keepSpare(it.pkg.dir, it.pkg.room.release)
		u.ahead[str(it.item, "id")] = it.prep
	}
}

// batchReport: a line of the run's report. Locked.
func (u *updater) batchReport(b *batch, line string) {
	v, _ := parseJSON([]byte(strings.TrimPrefix(line, batchMark)))
	r := obj(v)
	for _, how := range []string{"at", "done", "failed", "cancelled", "later"} {
		file := str(r, how)
		if file == "" {
			continue
		}
		for _, it := range b.items {
			if it.ended || it.pkg.g.file != file {
				continue
			}
			switch how {
			case "at":
				u.batchBegun(it, str(r, "phase"))
			case "done":
				u.batchEnded(it, nil, false)
			case "failed":
				u.batchEnded(it, u.installFailure(it.entry, it.before, str(r, "why"), r["refused"] == true), false)
			case "cancelled":
				// not by a request (cancel ends it): its mark could not be made
				u.batchEnded(it, errors.New("install failed: the deploy tool left it out"), false)
			case "later":
				it.later = true
			}
		}
		return
	}
}

// batchBegun: it is under way, in phase. Locked.
func (u *updater) batchBegun(it *batchItem, phase string) {
	if !it.begun {
		it.begun = true
		u.unqueue(it.item)
		logLine(fmt.Sprintf("%s@%s: install (sha256 %s)", itemUnit(it.item), str(it.entry, "version"), it.pkg.g.sha256()[:12]))
	}
	if phase != "check" {
		phase = "install"
	}
	u.busy = O{"id": it.item["id"], "op": "install", "phase": phase}
	u.changed()
}

// batchEnded: it is installed, or not (err); its row says so at once, and
// its package gives its RAM back. Locked.
func (u *updater) batchEnded(it *batchItem, err error, stopped bool) {
	it.ended = true
	if err == nil {
		u.recordInstalled(it.item, it.entry, stopped)
	}
	u.unqueue(it.item)
	it.pkg.remove()
	u.installEnded(it.item, it.entry, u.publicRepo(u.originOf(str(it.item, "source"))), it.had, err)
	u.changed()
}

func (u *updater) unqueue(item O) {
	for i, q := range u.queue {
		if sameObj(q, item) {
			u.queue = append(u.queue[:i:i], u.queue[i+1:]...)
			return
		}
	}
}
