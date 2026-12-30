package main

// Installs, removals, Undo update and Set up, one at a time from the
// queue, through the deploy tool; and the Store's update on trial.

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// conflict: why item cannot be queued (the other operation on that id is queued or running), or "".
func (u *updater) conflict(item O) string {
	var same O
	for _, q := range u.queue {
		if q["id"] == item["id"] {
			same = q
			break
		}
	}
	if same == nil {
		if it := u.batch.at(str(item, "id")); it != nil {
			same = it.item
		}
	}
	if same == nil && u.busy != nil && u.busy["id"] == item["id"] {
		op := u.busy["op"]
		if !truthy(op) {
			op = "install"
		}
		same = O{"op": op}
	}
	what := map[string]string{"uninstall": "a removal", "rollback": "a return to the version before"}
	if same != nil && same["op"] != item["op"] {
		w, ok := what[str(same, "op")]
		if !ok {
			w = "an install"
		}
		return fmt.Sprintf("%s: %s is queued or running", str(item, "id"), w)
	}
	return ""
}

// enqueue: item queued unless the same is queued or running; why it cannot be, or "".
func (u *updater) enqueue(item O) string {
	refused := u.conflict(item)
	if refused != "" || u.asked(str(item, "id")) {
		return refused
	}
	delete(u.errors, str(item, "id"))
	unit := itemUnit(item)
	u.putAside(unit)
	u.queue = append(u.queue, item)
	return ""
}

func hmiName(h string) string {
	switch h {
	case "ID7":
		return "iDrive 7"
	case "ID8":
		return "iDrive 8"
	}
	return h
}

// incompatible: why entry is not for this head unit, or "".
func (u *updater) incompatible(entry O) string {
	h := u.unitHmi()
	if compat(entry["mguHmi"], h) != "no" {
		return ""
	}
	var names []string
	for _, x := range strList(entry["mguHmi"]) {
		names = append(names, hmiName(x))
	}
	return fmt.Sprintf("%s is for %s; this head unit is %s", jsStr(entry["title"]), strings.Join(names, " and "), hmiName(h))
}

// request: an install of id queued, after the requirements it lacks; nil when queued (or the error kept on its row).
func (u *updater) request(id string, auto bool) any {
	if u.rebooting {
		return "the head unit is restarting"
	}
	r, ok := u.resolved().get(id)
	if !ok {
		return id + " is not in any source"
	}
	if truthy(r.entry["blocked"]) {
		return jsStr(r.entry["blocked"])
	}
	if truthy(r.entry["unlisted"]) {
		return id + " is installed, and no source of its own lists it"
	}
	if u.src[jsStr(r.source)] == nil {
		return id + " is in no source"
	}
	if bad := u.incompatible(r.entry); bad != "" {
		u.errors[id] = bad
		u.changed()
		return bad
	}
	for _, cap := range strList(r.entry["mguNeeds"]) {
		if len(u.providerIDs(cap)) > 0 {
			continue
		}
		var offer []string
		for _, o := range u.resolved().values() {
			if o.entry["mguProvides"] == cap {
				offer = append(offer, jsStr(o.entry["title"]))
			}
		}
		what := "one"
		if len(offer) > 0 {
			what = strings.Join(offer, " or ")
		}
		why := fmt.Sprintf("%s needs a %s: install %s first", jsStr(r.entry["title"]), cap, what)
		u.errors[id] = why
		u.changed()
		return why
	}
	explicit := u.sharedRecorder(unitOr(r.entry)) && !u.localRecorder()
	if explicit && (auto || id != recorderID+"@"+jsStr(r.source)) {
		return "select Install on IterioDev Drive Recorder"
	}
	steps, err := u.installPlan(r, nil)
	if err != nil {
		u.errors[id] = err.Error()
		u.changed()
		return nil
	}
	var items []O
	for _, s := range steps {
		it := O{"op": "install", "id": s.id, "source": s.source}
		if explicit && s.id == id {
			it["recorderInstall"] = true
		}
		if s.listed != "" {
			it["listed"] = s.listed
		}
		if s.unit != "" {
			it["unit"] = s.unit
		}
		if auto {
			it["auto"] = true
		}
		items = append(items, it)
	}
	for _, it := range items {
		if c := u.conflict(it); c != "" {
			return c
		}
	}
	for _, it := range items {
		u.enqueue(it)
	}
	if !auto {
		for _, q := range u.queue {
			for _, it := range items {
				if q["op"] == "install" && q["id"] == it["id"] {
					delete(q, "auto")
				}
			}
		}
	}
	u.changed()
	if u.busy == nil {
		u.next()
	} else {
		u.prepareAhead()
	}
	return nil
}

func (u *updater) providerIDs(cap string) []string {
	var out []string
	for _, p := range u.providers[cap] {
		out = append(out, jsStr(p["id"]))
	}
	return out
}

// undoTo: the version id goes back to with Undo update, or "" where it is not offered.
func (u *updater) undoTo(id string) string {
	prev := u.previous[id]
	if prev == "" || contains(u.kept(), id) {
		return ""
	}
	for _, o := range u.resolved().values() {
		min := str(obj(o.entry["requires"]), id)
		if min != "" && o.entry["id"] != id && u.installedVersion(unitOr(o.entry), str(o.entry, "kind")) != "" && compareVersions(prev, min) < 0 {
			return ""
		}
	}
	return prev
}

func (u *updater) requestSetup(id string) any {
	if u.rebooting {
		return "the head unit is restarting"
	}
	unit := id
	if r, ok := u.resolved().get(id); ok {
		unit = unitOr(r.entry)
	}
	if _, ok := u.setup[unit]; !ok {
		return id + " needs no setup"
	}
	return u.queueAction("setup", id, unit)
}

// setUpTool: the deploy tool's relay or setup. Locked; returns when done.
func (u *updater) setUpTool(item O) bool {
	id := itemUnit(item)
	u.busy = O{"id": item["id"], "op": item["op"], "phase": "install"}
	u.changed()
	what := "its files laid again"
	if item["op"] == "setup" {
		what = "set up from the copy the deploy tool keeps"
	}
	logLine(fmt.Sprintf("%s: %s", id, what))
	args := []string{str(item, "op"), id, "--yes"}
	if item["op"] == "relay" {
		args = append(args, "--keep-safe-mode")
	}
	code := u.deployTool(args)
	if code != 0 && code != guardStopped {
		w := "laying it again"
		if item["op"] == "setup" {
			w = "setup"
		}
		msg := w + " failed"
		if u.deployError != "" {
			msg += ": " + u.deployError
		}
		logLine(fmt.Sprintf("%s: %s", id, msg))
		u.errors[str(item, "id")] = msg
	}
	return u.finishAction()
}

func (u *updater) finishAction() bool {
	u.refresh(false)
	u.busy = nil
	u.changed()
	return false
}

func (u *updater) requestRollback(id string) any {
	if u.rebooting {
		return "the head unit is restarting"
	}
	r, ok := u.resolved().get(id)
	if !ok {
		return id + " is not in any source"
	}
	unit := unitOr(r.entry)
	if u.installedVersion(unit, str(r.entry, "kind")) == "" || u.undoTo(unit) == "" {
		return id + " cannot go back to an earlier version"
	}
	return u.queueAction("rollback", id, unit)
}

func (u *updater) queueAction(op, id, unit string) any {
	item := O{"op": op, "id": id}
	if unit != id {
		item["unit"] = unit
	}
	if refused := u.enqueue(item); refused != "" {
		return refused
	}
	u.changed()
	if u.busy == nil {
		u.next()
	}
	return nil
}

// rollback: the deploy tool's rollback of a component to its version before. Locked.
func (u *updater) rollback(item O) bool {
	if u.stub.rollback != nil {
		return u.stub.rollback(item)
	}
	key := str(item, "id")
	id := itemUnit(item)
	from := u.installedVersion(id, "")
	to := u.previous[id]
	u.busy = O{"id": key, "op": "rollback", "phase": "install"}
	u.changed()
	back := to
	if back == "" {
		back = "its version before"
	}
	logLine(fmt.Sprintf("%s: back to %s", id, back))
	args := []string{"rollback", id, "--yes"}
	if truthy(item["auto"]) {
		args = append(args, "--keep-safe-mode")
	}
	code := u.deployTool(args)
	why := str(item, "why")
	var err error
	switch {
	case code != 0 && code != guardStopped:
		if code == 2 {
			w := u.deployError
			if w == "" {
				w = "refused by the deploy tool"
			}
			err = fmt.Errorf("%s; nothing changed", w)
		} else {
			msg := "going back failed"
			if u.deployError != "" {
				msg += ": " + u.deployError
			}
			err = errors.New(msg)
		}
	case code == guardStopped:
		b := to
		if b == "" {
			b = "the version before"
		}
		logLine(fmt.Sprintf("%s: the deploy tool's MainApp guard stopped going back; %s comes back at the next start", id, b))
		if why != "" {
			u.errors[key] = fmt.Sprintf("%s; %s comes back at the next start", why, b)
		}
	default:
		now := u.installedVersion(id, "")
		logLine(fmt.Sprintf("%s: %s -> %s", id, from, now))
		if why != "" {
			u.errors[key] = fmt.Sprintf("%s; %s is back", why, now)
		}
	}
	if err != nil {
		logLine(fmt.Sprintf("%s: %s", id, err.Error()))
		if why != "" {
			u.errors[key] = why + "; " + err.Error()
		} else {
			u.errors[key] = err.Error()
		}
	}
	u.refresh(false)
	u.writeSecrets()
	u.busy = nil
	u.changed()
	return false
}

// reportStartFailures: what the deploy tool's installs and checks at the
// head unit's start (its status st) failed, to the statistics, once.
func (u *updater) reportStartFailures(st O) {
	if u.conf["stats_url"] == "" || !u.stats.d.On {
		return
	}
	if at := str(obj(st["last_apply"]), "at"); at != u.stats.d.ApplyAt {
		u.stats.d.ApplyAt = at
		for id, f := range u.lastApply.failed {
			u.statsFailed(id, u.statsRepo(id), str(f, "why"), false)
		}
	}
	if at := str(obj(st["last_verify"]), "at"); at != u.stats.d.VerifyAt {
		u.stats.d.VerifyAt = at
		for id := range u.lastVerify {
			if why := u.verifyError(id); why != "" {
				u.statsFailed(id, u.statsRepo(id), why, false)
			}
		}
	}
}

// verifyError: what the last start's check found wrong with id, while that is still so.
func (u *updater) verifyError(id string) string {
	v := u.lastVerify[id]
	if v == nil {
		return ""
	}
	have := u.installedVersion(id, "")
	if have == "" {
		return ""
	}
	if v["rolledBack"] == true && have == jsStr(v["previous"]) {
		return fmt.Sprintf("%s did not work after the restart (%s); %s is back", jsStr(v["version"]), jsStr(v["why"]), jsStr(v["previous"]))
	}
	if v["rolledBack"] != true && have == jsStr(v["version"]) {
		return fmt.Sprintf("%s did not work after the restart: %s", jsStr(v["version"]), jsStr(v["why"]))
	}
	return ""
}

/* ---- the Store's update stands once the new Store starts ---- */

func (u *updater) armStoreTrial() {
	if u.running && u.storeTrial != nil && u.storeTrialT == nil {
		t := time.NewTicker(time.Second)
		stop := make(chan struct{})
		u.storeTrialT, u.storeTrialStop = t, stop
		go func() {
			defer t.Stop()
			for {
				select {
				case <-t.C:
					u.locked(u.watchStoreTrial)
				case <-stop:
					return
				}
			}
		}()
	}
}

func (u *updater) disarmStoreTrial() {
	if u.storeTrialT != nil {
		close(u.storeTrialStop)
		u.storeTrialT, u.storeTrialStop = nil, nil
	}
}

func (u *updater) startStoreTrial(version string, auto bool) {
	u.storeTrial = &storeTrial{version: version, tileBefore: storeTileShows(u.conf), auto: auto}
	text := fmt.Sprintf(`{"version":%s,"tileBefore":%v}`, jsQuote(version), u.storeTrial.tileBefore)
	if auto {
		text = fmt.Sprintf(`{"version":%s,"tileBefore":%v,"auto":true}`, jsQuote(version), u.storeTrial.tileBefore)
	}
	u.save(filepath.Join(u.conf["state_dir"], "store-trial.json"), text, true)
	u.armStoreTrial()
}

func (u *updater) endStoreTrial() {
	u.storeTrial = nil
	u.disarmStoreTrial()
	os.Remove(filepath.Join(u.conf["state_dir"], "store-trial.json"))
}

func (u *updater) storeHello(req O) {
	t := u.storeTrial
	if t != nil && req["id"] == u.conf["store_app"] && req["version"] == t.version {
		logLine(fmt.Sprintf("%s@%s: started and connected", jsStr(req["id"]), t.version))
		u.endStoreTrial()
	}
}

func (u *updater) watchStoreTrial() {
	t := u.storeTrial
	id := u.conf["store_app"]
	if t == nil || u.busy != nil || len(u.queue) > 0 || u.installedVersion(id, "app") != t.version {
		return
	}
	if t.since == 0 {
		t.since = nowMs()
	}
	why := ""
	switch {
	case t.tileBefore && !storeTileShows(u.conf) && nowMs()-t.since >= storeHelloMs:
		why = t.version + "'s tile does not show"
	case t.seenAt == 0:
		if storeRunning(u.conf) {
			t.seenAt = nowMs()
			logLine(fmt.Sprintf("%s@%s: started; waiting for it to connect", id, t.version))
		}
		return
	case nowMs()-t.seenAt >= storeHelloMs:
		why = t.version + " did not start"
	}
	if why == "" {
		return
	}
	logLine(fmt.Sprintf("%s@%s: %s", id, t.version, why))
	u.statsFailed(id, u.statsRepo(id), why, false)
	auto := t.auto
	u.endStoreTrial()
	if u.previous[id] == "" {
		u.errors[id] = why
		u.changed()
		return
	}
	item := O{"op": "rollback", "id": id, "why": why}
	if auto {
		item["auto"] = true
	}
	u.enqueue(item)
	u.errors[id] = why
	u.changed()
	u.next()
}

/* ---- removals ---- */

func (u *updater) removableRow(id string, r resolvedRow, all *resolvedMap) bool {
	if u.stub.removable != nil {
		return u.stub.removable(id)
	}
	unit := unitOr(r.entry)
	rec := obj(u.origins[unit])
	owner := r
	ownerSet := false
	if u.installedOf(unit, str(r.entry, "kind"), false) != nil {
		if o, ok := all.get(unit); ok {
			owner, ownerSet = o, true
		}
	} else if rec != nil {
		for _, o := range all.values() {
			if unitOr(o.entry) == unit && u.originOf(jsStr(o.source)) == rec["source"] {
				owner, ownerSet = o, true
				break
			}
		}
	}
	same := !ownerSet || sameObj(owner.entry, r.entry)
	return same && r.entry["uninstallable"] == true && !contains(u.unremovable(), unit)
}

// needs: what the component of row o requires.
func (u *updater) needs(o resolvedRow) O {
	rec := obj(u.origins[unitOr(o.entry)])
	req := obj(o.entry["requires"])
	if rec != nil && obj(rec["requires"]) != nil {
		return merged(obj(rec["requires"]), req)
	}
	if req == nil {
		return O{}
	}
	return req
}

// keptBy: why installed id stays when it and along are removed; "" when nothing keeps it.
func (u *updater) keptBy(id string, all *resolvedMap, along []string) string {
	besides := func(o resolvedRow) bool {
		return !contains(along, str(o.entry, "id")) && u.installedVersion(str(o.entry, "id"), str(o.entry, "kind")) != "" &&
			u.nextStart[unitOr(o.entry)] != "remove"
	}
	for _, o := range all.values() {
		if truthy(u.needs(o)[id]) && besides(o) {
			return fmt.Sprintf("%s needs %s", jsStr(o.entry["title"]), id)
		}
	}
	r, ok := all.get(id)
	if !ok {
		return ""
	}
	cap := str(r.entry, "mguProvides")
	if cap == "" {
		return ""
	}
	for _, p := range u.providerIDs(cap) {
		if !contains(along, p) {
			return ""
		}
	}
	for _, o := range all.values() {
		if contains(strList(o.entry["mguNeeds"]), cap) && besides(o) {
			return fmt.Sprintf("%s needs a %s: remove it first, or install another %s", jsStr(o.entry["title"]), cap, cap)
		}
	}
	return ""
}

type depGraph struct {
	requirers  map[string][]string
	capNeeders map[string][]string
}

func (u *updater) depGraph(all *resolvedMap) *depGraph {
	return u.once("depGraph", func() any {
		g := &depGraph{requirers: map[string][]string{}, capNeeders: map[string][]string{}}
		for _, o := range all.values() {
			if u.installedVersion(str(o.entry, "id"), str(o.entry, "kind")) == "" || u.nextStart[unitOr(o.entry)] == "remove" {
				continue
			}
			n := u.needs(o)
			for _, dep := range sortedKeys(n) {
				if truthy(n[dep]) {
					g.requirers[dep] = append(g.requirers[dep], str(o.entry, "id"))
				}
			}
			for _, cap := range strList(o.entry["mguNeeds"]) {
				g.capNeeders[cap] = append(g.capNeeders[cap], str(o.entry, "id"))
			}
		}
		return g
	}).(*depGraph)
}

// requiredAlone: the installed tools only installed app id requires.
func (u *updater) requiredAlone(id string, all *resolvedMap) []string {
	app, ok := all.get(id)
	if !ok || app.entry["kind"] != "app" || u.installedVersion(unitOr(app.entry), "app") == "" {
		return nil
	}
	first := u.needs(app)
	var seed []string
	for _, t := range sortedKeys(first) {
		if truthy(first[t]) && t != id {
			seed = append(seed, t)
		}
	}
	if len(seed) == 0 {
		return nil
	}
	g := u.depGraph(all)
	set := []string{id}
	in := func(x string) bool { return contains(set, x) }
	candidates := append([]string(nil), seed...)
	keptOutside := func(tid string, t resolvedRow) bool {
		for _, r := range g.requirers[tid] {
			if r != tid && !in(r) {
				return true
			}
		}
		cap := str(t.entry, "mguProvides")
		if cap != "" {
			other := false
			for _, p := range u.providerIDs(cap) {
				other = other || (p != tid && !in(p))
			}
			if !other {
				for _, n := range g.capNeeders[cap] {
					if n != tid && !in(n) {
						return true
					}
				}
			}
		}
		return false
	}
	grew := true
	for grew {
		grew = false
		for i := 0; i < len(candidates); i++ {
			tid := candidates[i]
			if in(tid) {
				continue
			}
			t, ok := all.get(tid)
			if !ok || t.entry["kind"] != "tool" || u.installedVersion(unitOr(t.entry), "tool") == "" || !u.removableRow(tid, t, all) || keptOutside(tid, t) {
				continue
			}
			set = append(set, tid)
			grew = true
			tn := u.needs(t)
			for _, d := range sortedKeys(tn) {
				if truthy(tn[d]) && !in(d) && !contains(candidates, d) {
					candidates = append(candidates, d)
				}
			}
		}
	}
	left := append([]string(nil), set[1:]...)
	var out []string
	for len(left) > 0 {
		pick := 0
		for i, t := range left {
			needed := false
			for _, o := range left {
				if r, ok := all.get(o); ok && truthy(u.needs(r)[t]) {
					needed = true
				}
			}
			if !needed {
				pick = i
				break
			}
		}
		out = append(out, left[pick])
		left = append(left[:pick], left[pick+1:]...)
	}
	return out
}

func (u *updater) requestUninstall(id string, tools any) any {
	if u.rebooting {
		return "the head unit is restarting"
	}
	all := u.resolved()
	r, ok := all.get(id)
	if !ok {
		return id + " is not in any source"
	}
	unit := unitOr(r.entry)
	if !u.removableRow(id, r, all) {
		return id + " cannot be removed"
	}
	if u.installedVersion(unit, str(r.entry, "kind")) == "" && !(id == appManager && u.amPresent()) && u.nextStart[unit] != "install" &&
		!u.placed(unit, str(r.entry, "kind")) {
		failed := u.applyError(unit)
		if failed != nil && !truthy(failed["unlisted"]) && !u.asked(id) {
			logLine(fmt.Sprintf("%s: the failed %s at the start put aside", unit, jsStr(failed["op"])))
			u.putAside(unit)
			u.changed()
			return nil
		}
		if failed == nil || !truthy(failed["unlisted"]) {
			return id + " is not installed"
		}
	}
	if k := u.keptBy(id, all, []string{id}); k != "" {
		return k
	}
	var along []string
	for _, t := range strList(tools) {
		if !contains(along, t) {
			along = append(along, t)
		}
	}
	var alone []string
	if len(along) > 0 {
		alone = u.requiredAlone(id, all)
	}
	for _, t := range along {
		if !contains(alone, t) || u.keptBy(t, all, append([]string{id}, along...)) != "" {
			return fmt.Sprintf("%s cannot be removed with %s", t, id)
		}
	}
	items := []O{{"op": "uninstall", "id": id}}
	for _, t := range alone {
		if contains(along, t) {
			items = append(items, O{"op": "uninstall", "id": t, "along": id})
		}
	}
	for _, q := range items {
		if r, ok := all.get(str(q, "id")); ok {
			if as := unitOr(r.entry); as != str(q, "id") {
				q["unit"] = as
			}
		}
	}
	for _, q := range items {
		if c := u.conflict(q); c != "" {
			return c
		}
	}
	for _, q := range items {
		u.enqueue(q)
	}
	u.changed()
	if u.busy == nil {
		u.next()
	}
	return nil
}

// cancellable: whether the owner can take queued request q off the queue:
// the installs, removals, rollbacks and Set ups asked for, not the
// updater's own repairs, restores and the Store's return from a failed update.
func cancellable(q O) bool {
	return !truthy(q["auto"]) && !truthy(q["why"]) && contains([]string{"install", "uninstall", "rollback", "setup"}, str(q, "op"))
}

// requestCancel: the cancellable requests for id (every one with all) taken
// off the queue, with the queued installs that need one of them and the tool
// removals queued with one. The running one goes on. Locked.
func (u *updater) requestCancel(id string, all bool) any {
	rows := u.resolved()
	gone := map[string]bool{}
	drop := func(q O) bool {
		if !cancellable(q) {
			return false
		}
		if all || q["id"] == id || gone[str(q, "along")] {
			return true
		}
		if r, ok := rows.get(str(q, "id")); ok && q["op"] == "install" {
			req := obj(r.entry["requires"])
			for _, dep := range sortedKeys(req) {
				if gone[dep] && !u.requirementMet(dep, jsStr(req[dep])) {
					return true
				}
			}
		}
		return false
	}
	for again := true; again; {
		again = false
		var kept []O
		for _, q := range u.queue {
			if !drop(q) || !u.batch.cancel(q) {
				kept = append(kept, q)
				continue
			}
			unit := itemUnit(q)
			gone[str(q, "id")], gone[unit], again = true, true, true
			logLine(fmt.Sprintf("%s: the queued %s cancelled", unit, str(q, "op")))
			if u.busy != nil && u.busy["id"] == q["id"] {
				u.batch.showAnother(u.busy)
			}
		}
		u.queue = kept
	}
	if len(gone) > 0 {
		u.prepareAhead()
		u.changed()
	}
	return nil
}

/* ---- the queue ---- */

// pick: which request of queue (not empty) runs next: the deploy tool's own
// install first; then the first that does not need a newer updater than this
// one, the uplink's install, which restarts the internet, after those that do
// not need it; when only those that need a newer updater are left, the
// updater's own update (the rest kept for the new version, queue.json); the
// Store's own install after all of them. Locked.
func (u *updater) pick(queue []O) int {
	var needsSelf func(q O, seen map[string]bool) bool
	var entryNeedsSelf func(entry O, source string, seen map[string]bool) bool
	entryNeedsSelf = func(entry O, source string, seen map[string]bool) bool {
		req := obj(entry["requires"])
		if entry == nil || req == nil {
			return false
		}
		for _, dep := range sortedKeys(req) {
			min := jsStr(req[dep])
			if u.requirementMet(dep, min) {
				continue
			}
			if dep == self {
				return true
			}
			if seen[dep] {
				continue
			}
			seen[dep] = true
			var queued O
			for _, x := range queue {
				unit := itemUnit(x)
				if x["op"] == "install" && unit == dep {
					queued = x
					break
				}
			}
			if queued != nil {
				if needsSelf(queued, seen) {
					return true
				}
				continue
			}
			if found := u.findRequirement(dep, min, source); found != nil && entryNeedsSelf(found.entry, jsStr(found.source), seen) {
				return true
			}
		}
		return false
	}
	needsSelf = func(q O, seen map[string]bool) bool {
		if q["op"] != "install" || q["id"] == self {
			return false
		}
		_, own := u.listed(q)
		if seen == nil {
			unit := itemUnit(q)
			seen = map[string]bool{unit: true}
		}
		return entryNeedsSelf(own, str(q, "source"), seen)
	}
	isStore := func(q O) bool { return q["op"] == "install" && itemUnit(q) == u.conf["store_app"] }
	for k, q := range queue {
		if q["op"] == "install" && q["id"] == u.conf["deploy_tool"] && !needsSelf(q, nil) {
			return k
		}
	}
	uplink := -1
	for k, q := range queue {
		if q["id"] == self || needsSelf(q, nil) || isStore(q) {
			continue
		}
		if uplink < 0 && q["op"] == "install" && itemUnit(q) == u.conf["uplink_tool"] {
			uplink = k
		} else if uplink < 0 || !u.needsQueued(q, queue) {
			return k
		}
	}
	if uplink >= 0 {
		return uplink
	}
	for k, q := range queue {
		if q["id"] == self {
			return k
		}
	}
	for k, q := range queue {
		if !needsSelf(q, nil) {
			return k
		}
	}
	return 0
}

// needsQueued: install q requires what an install of queue still brings. Locked.
func (u *updater) needsQueued(q O, queue []O) bool {
	_, own := u.listed(q)
	if q["op"] != "install" || own == nil {
		return false
	}
	req := obj(own["requires"])
	for _, x := range queue {
		if x["op"] == "install" && truthy(req[itemUnit(x)]) && !u.requirementMet(itemUnit(x), jsStr(req[itemUnit(x)])) {
			return true
		}
	}
	return false
}

// next: the next request (pick) started. Nothing starts while the updater
// hands over: what is queued then is kept for the new version. Locked.
func (u *updater) next() {
	u.endTurn()
	if u.handingOver {
		return
	}
	if len(u.queue) == 0 {
		u.prepareAhead()
		u.ctx.batch.clear()
		go debug.FreeOSMemory() // what the queue kept, and its garbage
		u.busy = nil
		u.changed()
		return
	}
	i := u.pick(u.queue)
	item := u.queue[i]
	u.queue = append(u.queue[:i:i], u.queue[i+1:]...)
	// the item runs on its own: the caller (a request, a timer) returns at once, the item busy meanwhile
	phase := map[string]string{"uninstall": "uninstall", "adopt": "check", "install": "download"}[str(item, "op")]
	if phase == "" {
		phase = "install"
	}
	op := str(item, "op")
	if op == "restore" || op == "relist" || op == "" {
		op = "install"
	}
	u.busy = O{"id": item["id"], "op": op, "phase": phase}
	u.beginTurn(item)
	u.prepareAhead()
	go u.locked(func() {
		defer u.recovered(op+" "+str(item, "id"), func(why string) {
			u.errors[str(item, "id")] = why
			u.busy = nil
			u.changed()
			u.next()
		})
		unit := itemUnit(item)
		renamed := u.sharedRecorder(str(item, "listed")) && unit != recorderID
		explicit := item["op"] == "install" && item["recorderInstall"] == true && !truthy(item["auto"]) &&
			item["id"] == recorderID+"@"+str(item, "source") && (u.recorder == "backend" || u.recorder == "absent")
		if renamed || u.sharedRecorder(unit) && !u.localRecorder() && !explicit {
			u.errors[str(item, "id")] = "select Install on IterioDev Drive Recorder"
			u.busy = nil
			u.changed()
			u.next()
			return
		}
		if item["op"] != "install" {
			u.clearFor(unit)
		}
		var handover bool
		switch item["op"] {
		case "uninstall":
			handover = u.uninstall(item)
		case "rollback":
			handover = u.rollback(item)
		case "relay", "setup":
			handover = u.setUpTool(item)
		case "adopt":
			handover = u.adopt()
		case "restore":
			handover = u.restore(item)
		case "relist":
			handover = u.relist()
		default:
			handover = u.install(item)
		}
		if handover {
			if op == "install" {
				for c := range u.clients {
					if c.handover {
						c.write([]byte(`{"type":"handover"}` + "\n"))
					}
				}
			}
			u.handover()
			return
		}
		u.next()
	})
}

func (u *updater) saveOrigins() {
	u.save(filepath.Join(u.conf["state_dir"], "origins.json"), toJSONIndent(u.origins, 1), true)
}

func (u *updater) saveAliases() {
	u.save(filepath.Join(u.conf["state_dir"], "aliases.json"), toJSONIndent(u.aliases, 1), true)
}

type donorInfo struct{ path, module string }

var mguDeployRe = regexp.MustCompile(`mgu-deploy: (.+)`)

// sdkDonor: the deploy tool's SDK donor, for a repo's build script. Blocks.
func sdkDonor(conf map[string]string) (*donorInfo, error) {
	out, errOut, err := runCapture(300*time.Second, conf["deploy"], "sdk-donor", "--json")
	v, perr := parseJSON([]byte(lastLine(out)))
	d := obj(v)
	if err != nil || perr != nil || d == nil || str(d, "path") == "" {
		why := ""
		if m := mguDeployRe.FindStringSubmatch(errOut); m != nil {
			why = ": " + m[1]
		} else if m := mguDeployRe.FindStringSubmatch(out); m != nil {
			why = ": " + m[1]
		}
		return nil, fmt.Errorf("no SDK donor for the build%s", why)
	}
	return &donorInfo{path: str(d, "path"), module: str(d, "module")}, nil
}

func cloneConf(c map[string]string) map[string]string {
	out := make(map[string]string, len(c))
	for k, v := range c {
		out[k] = v
	}
	return out
}

// install: downloads (or builds), verifies and installs one component;
// true when the updater installed a new version of itself. Locked.
func (u *updater) install(item O) bool {
	if u.stub.install != nil {
		return u.stub.install(item)
	}
	key := str(item, "id")
	id := itemUnit(item)
	rt, own := u.listed(item)
	if own == nil {
		u.errors[key] = "no longer in its source"
		u.busy = nil
		return false
	}
	entry := asInstalled(item, own)
	had := u.installedVersion(id, str(entry, "kind")) != ""
	repo := u.publicRepo(u.originOf(str(item, "source")))
	wasOnline := readLeaseOnline(u.conf)
	var pkg *preparedPackage
	trial := filepath.Join(u.conf["tool_root"], self, "trial")
	isSelf := id == self
	toolDir := filepath.Join(u.conf["tool_root"], id)
	bounceBefore := u.lastBounceAt
	before, inRun := "", false
	// a fault is a failed install: its trial, download and room are put back below
	err := safeCall("install "+id, func() error {
		if err := u.requirementsMet(item, entry); err != nil {
			return err
		}
		if err := u.notAnothers(item, id); err != nil {
			return err
		}
		var err error
		if pkg, err = u.packageFor(item, rt, entry, own); err != nil {
			return err
		}
		if err := u.scratch.diskRoom(u.conf["state_dir"], pkg.g.length(), 1); err != nil {
			return err
		}
		if !exists(u.conf["deploy"]) {
			return fmt.Errorf("deploy tool missing (%s)", u.conf["deploy"])
		}
		u.clearFor(id)
		if run := u.gather(&batchItem{item: item, entry: entry, pkg: pkg, had: had}); run != nil {
			inRun = true
			u.runBatch(run) // its outcome and package too
			pkg = nil
			return nil
		}
		if entry["build"] == "unit" && entry["script"] == nil {
			u.busy["phase"] = "build"
		} else {
			u.busy["phase"] = "install"
		}
		u.changed()
		logLine(fmt.Sprintf("%s@%s: install (sha256 %s)", id, str(entry, "version"), pkg.g.sha256()[:12]))
		before, _ = os.Readlink(filepath.Join(toolDir, "current"))
		if isSelf {
			local := filepath.Join(u.conf["tool_root"], self, "trial-local")
			if rt.reader.isNetwork() {
				os.Remove(local)
			} else if !u.save(local, "", false) {
				return fmt.Errorf("its trial cannot be set up (the log says why)")
			}
			cur, _ := os.Readlink(filepath.Join(u.conf["tool_root"], self, "current"))
			// without it, a new version that does not come up is not put back
			if !u.save(trial, cur+"\n", false) {
				return fmt.Errorf("its trial cannot be set up (the log says why)")
			}
		}
		if id == u.conf["store_app"] && entry["kind"] == "app" && compareVersions(str(entry, "version"), storeHelloSince) >= 0 &&
			u.installedVersion(id, "app") != str(entry, "version") {
			u.startStoreTrial(str(entry, "version"), truthy(item["auto"]))
		}
		moved, older := u.moved(item, entry), u.older(item, entry)
		code := u.deploy(pkg.g.file, moved, truthy(item["auto"]), false, older, item["recorderInstall"] == true)
		stopped := code == guardStopped
		if code != 0 && !stopped {
			return u.installFailure(entry, before, u.deployError, code == 2)
		}
		if stopped {
			if u.storeTrial != nil && id == u.conf["store_app"] {
				u.endStoreTrial()
			}
		} else {
			err = u.bootstrapCheck(entry, toolDir, before, wasOnline)
			if err != nil && before != "" && filepath.Base(before) != str(entry, "version") {
				// A failed check can leave either version installed. Keep the
				// prior origin only if the previous version is current again.
				if current, readErr := os.Readlink(filepath.Join(toolDir, "current")); readErr == nil && filepath.Base(current) == filepath.Base(before) {
					return err
				}
			}
		}
		u.recordInstalled(item, entry, stopped)
		return err
	})
	handover := false
	if !inRun || err != nil {
		u.unqueue(item) // a fault in the run
		u.installEnded(item, entry, repo, had, err)
	}
	if err == nil {
		handover = isSelf
	} else {
		if u.storeTrial != nil && id == u.conf["store_app"] && u.storeTrial.version == str(entry, "version") {
			u.endStoreTrial()
		}
		if isSelf && exists(trial) {
			os.Remove(trial)
		}
	}
	if pkg != nil {
		pkg.remove()
	}
	u.refresh(false)
	u.noteHiddenTiles(bounceBefore)
	u.writeSecrets()
	logLine(fmt.Sprintf("%s@%s: done", id, str(entry, "version")))
	u.busy = nil
	u.changed()
	return handover
}

// requirementsMet: nil, or what the install of item lacks. Locked.
func (u *updater) requirementsMet(item, entry O) error {
	req := obj(entry["requires"])
	for _, dep := range sortedKeys(req) {
		min := jsStr(req[dep])
		if u.requirementMet(dep, min) {
			continue
		}
		why := ""
		if dep == self {
			why = ": update the updater first"
		} else if found := u.findRequirement(dep, min, str(item, "source")); found != nil {
			if f, ok := u.errors[str(found.entry, "id")]; ok {
				why = fmt.Sprintf(", which did not install from %s: %s", u.sourceLabelOf(jsStr(found.source)), f)
			}
		}
		return fmt.Errorf("needs %s %s or newer%s", dep, min, why)
	}
	return nil
}

// notAnothers: nil, or why id, installed from another source, is not item's to install. Locked.
func (u *updater) notAnothers(item O, id string) error {
	if u.installedOf(id, "", false) != nil {
		if lead, ok := u.resolved().get(id); ok && (truthy(lead.entry["unlisted"]) || u.originOf(jsStr(lead.source)) != u.originOf(str(item, "source"))) {
			return errors.New(u.installedWhy(id, &lead))
		}
	}
	return nil
}

// moved: the installed tool came from another source than item's. Locked.
func (u *updater) moved(item, entry O) bool {
	id := itemUnit(item)
	rec := obj(u.origins[id])
	return entry["kind"] == "tool" && u.installedVersion(id, "tool") != "" && rec != nil && rec["source"] != u.originOf(str(item, "source"))
}

// older: an app older than the installed one, only as asked, when this
// listing's source never published the installed one. Locked.
func (u *updater) older(item, entry O) bool {
	have := u.installedVersion(itemUnit(item), "app")
	return entry["kind"] == "app" && have != "" && compareVersions(str(entry, "version"), have) < 0 && !truthy(item["auto"]) &&
		u.goesBack(entry, str(item, "source"), have)
}

// installFailure: why the deploy tool did not install entry, and what is
// there now; before: what current pointed at. Locked.
func (u *updater) installFailure(entry O, before, why string, refused bool) error {
	if refused {
		if why == "" {
			why = "refused by the deploy tool"
		}
		return fmt.Errorf("%s; nothing changed", why)
	}
	left := "the previous version was kept"
	if u.installedVersion(str(entry, "id"), str(entry, "kind")) == "" {
		left = "nothing is installed"
	} else if u.tookOver(entry, before) {
		left = str(entry, "version") + " stays current"
	}
	if why != "" {
		return fmt.Errorf("install failed: %s; %s", why, left)
	}
	return fmt.Errorf("install failed; %s", left)
}

// tookOver: whether entry's version is current and was not before (what
// current pointed at). Locked.
func (u *updater) tookOver(entry O, before string) bool {
	version := str(entry, "version")
	return u.installedVersion(str(entry, "id"), str(entry, "kind")) == version && filepath.Base(before) != version
}

// recordInstalled: where the installed item came from; stopped: by the
// deploy tool's MainApp guard. Locked.
func (u *updater) recordInstalled(item, entry O, stopped bool) {
	id := itemUnit(item)
	if stopped {
		logLine(fmt.Sprintf("%s@%s: the deploy tool's MainApp guard stopped it; what it did stays until the next start", id, str(entry, "version")))
	} else {
		logLine(fmt.Sprintf("installed %s@%s", id, str(entry, "version")))
	}
	req := entry["requires"]
	if !truthy(req) {
		req = O{}
	}
	u.origins[id] = O{"source": u.originOf(str(item, "source")), "commit": orNull(entry["commit"]), "content": orNull(entry["content"]), "requires": req}
	u.saveOrigins()
	if truthy(entry["listedId"]) {
		u.aliases[u.originOf(str(item, "source"))+":"+str(entry, "listedId")] = id
		u.saveAliases()
	}
}

// installEnded: item's outcome on its row and in the statistics; had: a
// version of it was installed before. Locked.
func (u *updater) installEnded(item, entry O, repo string, had bool, err error) {
	id := itemUnit(item)
	if err == nil {
		if !had && u.conf["stats_url"] != "" {
			u.stats.installed(id, repo)
		}
	} else {
		logLine(fmt.Sprintf("%s@%s: %s", id, str(entry, "version"), err.Error()))
		u.errors[str(item, "id")] = err.Error()
		u.statsFailed(id, repo, err.Error(), false)
		if u.relayOnFail[id] {
			u.queue = append(u.queue, O{"op": "relay", "id": id})
		}
	}
	delete(u.relayOnFail, id)
}

// uninstall: a component removed through the deploy tool's uninstall. Locked.
func (u *updater) uninstall(item O) bool {
	key := str(item, "id")
	id := itemUnit(item)
	if contains(u.unremovable(), id) {
		logLine(fmt.Sprintf("%s: not removed: the Store's setup installs it", id))
		u.busy = nil
		u.changed()
		return false
	}
	if truthy(item["along"]) {
		if k := u.keptBy(key, u.resolved(), []string{key}); k != "" {
			logLine(fmt.Sprintf("%s: not removed with %s: %s", id, jsStr(item["along"]), k))
			u.busy = nil
			u.changed()
			return false
		}
	}
	u.busy = O{"id": key, "op": "uninstall", "phase": "uninstall"}
	u.changed()
	logLine(id + ": uninstall")
	code := u.deployTool([]string{"uninstall", id, "--yes"})
	if code != 0 && code != guardStopped {
		why := u.deployError
		var msg string
		if code == 2 {
			if why == "" {
				why = "refused by the deploy tool"
			}
			msg = why + "; nothing changed"
		} else {
			msg = "uninstall failed"
			if why != "" {
				msg += ": " + why
			}
		}
		logLine(fmt.Sprintf("%s: %s", id, msg))
		u.errors[key] = msg
	} else {
		logLine("uninstalled " + id)
		delete(u.origins, id)
		u.saveOrigins()
		for k, v := range u.aliases {
			if v == id {
				delete(u.aliases, k)
			}
		}
		u.saveAliases()
	}
	return u.finishAction()
}

// switchCurrent: /var/opt/<id>/current pointed at target by rename.
func switchCurrent(toolDir, target string) error {
	tmp := filepath.Join(toolDir, "current.switch")
	os.Remove(tmp)
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(toolDir, "current"))
}

// bootstrapCheck: a new deploy tool or uplink must work before the updater relies on it. Locked.
func (u *updater) bootstrapCheck(entry O, toolDir, before string, wasOnline bool) error {
	kept := ""
	if before != "" && filepath.Base(before) != str(entry, "version") {
		kept = filepath.Base(before)
	}
	failed := func(what string) error {
		if kept != "" {
			return fmt.Errorf("%s %s; %s kept", str(entry, "version"), what, kept)
		}
		return fmt.Errorf("%s %s; no earlier version to return to", str(entry, "version"), what)
	}
	switch {
	case entry["id"] == u.conf["deploy_tool"]:
		u.busy["phase"] = "check"
		u.changed()
		var ok O
		conf := u.conf
		u.unlocked(func() { ok = deployStatus(conf) })
		if ok != nil {
			return nil
		}
		if kept != "" {
			if err := switchCurrent(toolDir, before); err != nil {
				return fmt.Errorf("%s does not run; going back to %s failed: %w", str(entry, "version"), kept, err)
			}
			_ = exec.Command("rm", "-rf", filepath.Join(toolDir, "versions", str(entry, "version"))).Run()
		}
		return failed("does not run")
	case entry["id"] == u.conf["uplink_tool"] && wasOnline:
		var st O
		conf := u.conf
		u.unlocked(func() { st = deployStatus(conf) })
		if contains(pendingOf(st), str(entry, "id")) {
			return nil
		}
		u.busy["phase"] = "check"
		u.changed()
		secs, _ := strconv.ParseFloat(u.conf["bootstrap_check_s"], 64)
		if u.online(secs * 1000) {
			return nil
		}
		if kept == "" {
			return failed("gives no internet")
		}
		if code := u.deployTool([]string{"rollback", str(entry, "id"), "--yes"}); code != 0 {
			return fmt.Errorf("%s gives no internet; going back to %s failed (exit %d)", str(entry, "version"), kept, code)
		}
		back := u.online(secs * 1000)
		if back {
			return fmt.Errorf("%s gives no internet; %s kept", str(entry, "version"), kept)
		}
		return fmt.Errorf("%s gives no internet; %s kept, and gives none either", str(entry, "version"), kept)
	}
	return nil
}

// online: a network source answers within ms (or there is none). Locked.
func (u *updater) online(ms float64) bool {
	deadline := nowMs() + ms
	var netRts []*runtime
	for _, d := range u.stored {
		if rt := u.src[str(d, "id")]; rt != nil && rt.reader.isNetwork() {
			netRts = append(netRts, rt)
		}
	}
	for {
		ok := false
		if readLeaseOnline(u.conf) {
			if len(netRts) == 0 {
				ok = true
			} else {
				var err error
				r := netRts[0].reader
				u.unlocked(func() { _, err = r.catalog(nil) })
				fe := asFetchErr(err)
				ok = err == nil || fe.status != 0 || fe.auth
			}
		}
		if ok {
			return true
		}
		if nowMs() >= deadline {
			return false
		}
		u.unlocked(func() { time.Sleep(3 * time.Second) })
	}
}

// restore: a lost app installed again from the package the deploy tool keeps. Locked.
func (u *updater) restore(item O) bool {
	id := str(item, "id")
	u.busy = O{"id": id, "op": "install", "phase": "install", "progress": 0, "total": nil}
	u.changed()
	var rm *room
	verified := ""
	bounceBefore := u.lastBounceAt
	u.refresh(false)
	err := safeCall("restore "+id, func() error {
		still := false
		for _, l := range u.lost {
			still = still || (l["id"] == id && l["version"] == item["version"])
		}
		if u.guard != nil || !still {
			return nil
		}
		if !mainappReady(u.conf) {
			r := []any{}
			for _, x := range arr(u.boot["restored"]) {
				if x != id {
					r = append(r, x)
				}
			}
			u.boot["restored"] = r
			u.saveBoot()
			return nil
		}
		var cerr error
		pkg := str(item, "package")
		u.unlocked(func() {
			_, cerr = copyFileHashed(pkg, func(size int64) (string, error) {
				r, err := u.scratch.takeLeaving(turnWork, size, size, 2, repairSpare)
				if err != nil {
					return "", err
				}
				rm = &r
				verified = filepath.Join(r.dir, "verified", filepath.Base(pkg))
				return verified, mkdirp(filepath.Dir(verified), 0o700)
			}, 0, false, "")
		})
		if cerr != nil {
			return cerr
		}
		logLine(fmt.Sprintf("%s@%s: install from its kept package", id, str(item, "version")))
		code := u.deploy(verified, false, true, true, false, false)
		if code != 0 && code != guardStopped {
			why := u.deployError
			if why == "" {
				why = "install failed"
			}
			return fmt.Errorf("%s; %s stays removed until it is installed again", why, id)
		}
		if code == guardStopped {
			logLine(fmt.Sprintf("%s@%s: the deploy tool's MainApp guard stopped it; what it did stays until the next start", id, str(item, "version")))
		} else {
			logLine(fmt.Sprintf("installed %s@%s again", id, str(item, "version")))
		}
		return nil
	})
	if err != nil {
		logLine(fmt.Sprintf("%s@%s: %s", id, str(item, "version"), err.Error()))
		u.errors[id] = err.Error()
	}
	if verified != "" {
		os.Remove(verified)
	}
	if rm != nil {
		rm.release()
	}
	u.refresh(false)
	u.noteHiddenTiles(bounceBefore)
	u.writeSecrets()
	u.busy = nil
	u.changed()
	return false
}

// relistID: relist's id in the queue, no component's, so an install of the deploy tool queues beside it.
const relistID = "app-listing"

// relist: the deploy tool turns the provisioning fallback on again, so our apps' tiles show. Noted as it runs: a queue dropped at a handover asks again.
func (u *updater) relist() bool {
	u.boot["relisted"] = true
	u.saveBoot()
	if code := u.deployTool([]string{"fallback", "relist"}); code != 0 && code != guardStopped {
		msg := "listing our apps again failed"
		if u.deployError != "" {
			msg += ": " + u.deployError
		}
		logLine(msg)
	}
	return u.finishAction()
}

func (u *updater) adopt() bool {
	u.busy = O{"id": appManager, "op": "adopt", "phase": "check"}
	u.changed()
	logLine("appmanager: adopting IterioDev's App Manager")
	if code := u.deployTool([]string{"appmanager", "adopt", "--yes"}); code != 0 {
		msg := "taking over the App Manager failed"
		if u.deployError != "" {
			msg += ": " + u.deployError
		}
		u.errors[appManager] = msg
		logLine("appmanager: " + msg)
	}
	return u.finishAction()
}

// deploy: the deploy tool's install of file; older: an app older than the
// installed one, which its source wants. Locked.
func (u *updater) deploy(file string, otherSource, keep, repair, older, recorderInstall bool) int {
	args := []string{"install", "--artifact", file, "--yes"}
	if recorderInstall {
		args[0] = "install-recorder"
	}
	if older {
		args = append(args, "--older")
	}
	if otherSource {
		args = append(args, "--other-source")
	}
	if keep {
		args = append(args, "--keep-safe-mode")
	}
	if repair {
		args = append(args, "--repair")
	}
	code := u.deployTool(args)
	u.checkUids()
	return code
}

// checkUids: a uid picked again that something else holds now. Locked.
func (u *updater) checkUids() {
	if u.stub.checkUids != nil {
		u.stub.checkUids()
		return
	}
	if u.fetcher.isActive() || len(u.building) > 0 {
		// nothing to pick again: what runs goes on, and more may start
		held := u.uidsPending
		u.uidsPending = !u.uids.settled()
		if !u.uidsPending {
			u.uids.internet()
			if held {
				u.prepareAhead() // what waited for it goes on
			}
		}
		return
	}
	held := u.uidsPending
	u.uidsPending = false
	changed := u.uids.ensure()
	u.setConf(u.uids.conf)
	var roles []string
	for _, c := range changed {
		roles = append(roles, c.role)
	}
	if contains(roles, "fetch") {
		u.fetcher.mu.Lock()
		u.fetcher.notBefore = time.Now().Add(time.Duration(uplinkRescanMs) * time.Millisecond)
		u.fetcher.mu.Unlock()
		u.fetcher.stop()
	}
	if contains(roles, "web") {
		u.writeSecrets()
		if u.webEnabled {
			u.web.apply(u.webEnabled)
		}
	}
	if held {
		u.prepareAhead() // what waited for it goes on
	}
	u.retireUids()
}

func (u *updater) retireUids() {
	conf := cloneConf(u.conf)
	free := func(uid int) bool {
		var f bool
		u.locked(func() { f = u.uids.free(uid) })
		return f
	}
	u.unlocked(func() {
		retireOld(conf, "fetch", free)
		retireOld(conf, "build", free)
	})
}

// deployTool: the deploy tool run; its exit status. deployError keeps the
// reason it gave for its last failure. It runs in a process group of its
// own: one still running after deploy_timeout_s is stopped with everything
// it started and counts as failed. Locked; unlocks while it runs.
func (u *updater) deployTool(args []string) int {
	if u.stub.deployTool != nil {
		return u.stub.deployTool(args)
	}
	u.deployError = ""
	u.answersKept.status, u.answersKept.privacy = nil, nil
	limitS, _ := strconv.ParseFloat(u.conf["deploy_timeout_s"], 64)
	if limitS <= 0 {
		limitS = 5400
	}
	limit := fmt.Sprintf("%s s", jsNum(limitS))
	if limitS >= 120 {
		limit = fmt.Sprintf("%d min", int(limitS/60+0.5))
	}
	deploy, said := u.conf["deploy"], u.batchSaid
	var deployErr string
	var mu sync.Mutex // deployErr, written by the readers of its output
	code := 1
	u.unlocked(func() {
		c := exec.Command(deploy, args...)
		c.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		// pipes of its own: its exit does not cut what it wrote last (its reason) from being read
		stdout, outW, err := os.Pipe()
		if err != nil {
			return
		}
		stderr, errW, err := os.Pipe()
		if err != nil {
			closeRead(stdout)
			closeRead(outW)
			return
		}
		c.Stdout, c.Stderr = outW, errW
		err = c.Start()
		closeRead(outW)
		closeRead(errW)
		if err != nil {
			closeRead(stdout)
			closeRead(stderr)
			code = 1
			return
		}
		handle := func(l string) {
			if l == "" {
				return
			}
			if strings.HasPrefix(l, batchMark) && said != nil {
				u.locked(func() { said(l) })
				return
			}
			logLine("deploy: " + l)
			if m := regexp.MustCompile(`^mgu-deploy: (.+)`).FindStringSubmatch(l); m != nil {
				mu.Lock()
				deployErr = m[1]
				mu.Unlock()
			}
		}
		// read apart from handling: a report line can wait long for the state lock
		var read, handled sync.WaitGroup
		feed := func(r io.Reader) {
			lines := make(chan string, 4096)
			read.Add(1)
			handled.Add(1)
			go func() {
				defer read.Done()
				defer close(lines)
				br := bufio.NewReader(r)
				for {
					line, err := br.ReadString('\n')
					if line != "" {
						lines <- strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
					}
					if err != nil {
						return
					}
				}
			}()
			go func() {
				defer handled.Done()
				for l := range lines {
					handle(l)
				}
			}()
		}
		feed(stdout)
		feed(stderr)
		g := newProcGroup(c.Process.Pid)
		timedOut := false // and kill: written under g's lock until g.exit()
		var kill *time.Timer
		timer := time.AfterFunc(time.Duration(limitS*1000)*time.Millisecond, func() {
			g.send(syscall.SIGTERM, func() {
				timedOut = true
				logLine(fmt.Sprintf("deploy: still running after %s; stopping it", limit))
				kill = time.AfterFunc(10*time.Second, func() { g.send(syscall.SIGKILL, nil) })
			})
		})
		// its exit, then its output: a process it started may hold the pipes open
		unreaped := untilExited(c.Process.Pid)
		if !unreaped {
			err = c.Wait()
		}
		timer.Stop()
		g.exit()
		stopped := timedOut
		if kill != nil {
			kill.Stop()
		}
		if stopped && unreaped {
			// what it started and left running, while its unreaped exit keeps the group its own
			syscall.Kill(-c.Process.Pid, syscall.SIGKILL)
		}
		if unreaped {
			err = c.Wait()
		}
		waitTimeout(&read, 2*time.Second)
		closeRead(stdout)
		closeRead(stderr)
		handled.Wait()
		if stopped {
			mu.Lock()
			deployErr = fmt.Sprintf("the deploy tool did not finish within %s and was stopped", limit)
			mu.Unlock()
			code = 1
			return
		}
		if err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
				if code < 0 {
					code = 1
				}
			} else {
				code = 1
			}
		} else {
			code = 0
		}
	})
	mu.Lock()
	u.deployError = deployErr
	mu.Unlock()
	return code
}
