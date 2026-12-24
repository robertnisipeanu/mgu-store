package main

// The packages of the queued installs, fetched and built while another
// component installs.
//
// Every install gets its package from a preparation (prep): started ahead
// while it waits in the queue, or at its turn. The install at its turn
// waits for its own and shows its progress as busy; what is prepared ahead
// shows nowhere: its row stays queued. One that failed ahead (no room, the
// internet gone, a build that broke) is done again at its turn, so an error
// the row shows is always the turn's own.
//
// prepareAhead keeps the preparations in step with the queue: it starts the
// next ones in the order the installs will run (upcoming), and stops those
// whose request was cancelled or whose source changed, went away or lists
// something else by now. Ahead work takes RAM only (scratch), and waits for
// room where there is none (withRoom); at most aheadParallel downloads and
// as many builds are under way.
//
// Builds run side by side in the queue's order, each as a uid of its own
// (buildRoles), all of them while nothing installs. An install leaves the
// head unit little idle CPU: while one runs, a build starts only once no
// other is under way; those started before it finish. A build ahead waits
// for the tools it runs on that install before it, and an install waits for
// the ahead work that it would break (clearFor): a tool's for the builds running on it, the
// uplink's, which restarts the internet, for every download and network
// build that need not come after it.

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	aheadParallel      = 3
	buildsBesideAnItem = 1        // under way for another to start beside an install: fewer than this
	buildExtra         = 16 << 20 // what a build is given beside its repo's files
)

// prep: the package of one install in the making. Its fields are the state lock's.
type prep struct {
	id      string // the request's
	rt      *runtime
	entry   O // as it installs
	own     O // as its source lists it
	made    string
	ahead   bool
	turn    bool          // its install has begun and waits for it
	at      O             // what busy shows of it: phase, progress, total
	stop    chan struct{} // closed: given up
	done    *future
	net     bool // it downloads, or its build does
	waiting bool // for a build slot
	starved bool // for room in RAM
	slot    string
	pkg     *preparedPackage
	err     error
}

// preparedPackage: a verified package file, in a folder of its own.
type preparedPackage struct {
	g     *got
	dir   string
	room  room
	spare *spareFile // made ahead, until its install claims it
}

func (p *preparedPackage) remove() {
	os.RemoveAll(p.dir)
	p.room.release()
}

func (p *prep) work() work {
	if p.ahead {
		return work{aheadWork, p.stop}
	}
	return work{turnWork, p.stop}
}

func (p *prep) stopped() bool { return p.work().stopped() }

func (p *prep) ended() bool {
	select {
	case <-p.done.done:
		return true
	default:
		return false
	}
}

func (p *prep) scripted() bool { return p.entry["script"] != nil }

// uses: whether its build runs on tool unit.
func (p *prep) uses(unit string, conf map[string]string) bool {
	return p.scripted() && (unit == conf["deploy_tool"] || truthy(obj(p.entry["script"])["python"]) && unit == pythonTool)
}

// itemUnit: the component a request is about, as it is or would be installed.
func itemUnit(q O) string {
	if u := str(q, "unit"); u != "" {
		return u
	}
	return str(q, "id")
}

// listed: the source of install item and what it lists for it now; nil when it does not. Locked.
func (u *updater) listed(item O) (*runtime, O) {
	rt := u.src[str(item, "source")]
	want := str(item, "listed")
	if want == "" {
		want = str(item, "id")
	}
	if rt != nil {
		for _, c := range rt.components {
			if c["id"] == want {
				return rt, c
			}
		}
	}
	return rt, nil
}

// asInstalled: a listed component as item installs it.
func asInstalled(item, own O) O {
	if unit := itemUnit(item); str(own, "id") != unit {
		return under(own, unit)
	}
	return own
}

/* ---- in step with the queue ---- */

// upcoming: the queue in the order it will run, up to the updater's own
// update: the new version does the rest. Locked.
func (u *updater) upcoming() []O {
	if u.reads == nil {
		u.reads = map[string]any{}
		defer func() { u.reads = nil }()
	}
	var out []O
	queue := append([]O(nil), u.queue...)
	for len(queue) > 0 {
		i := u.pick(queue)
		q := queue[i]
		out = append(out, q)
		if q["id"] == self {
			break
		}
		queue = append(queue[:i:i], queue[i+1:]...)
	}
	return out
}

// prepareAhead: preparations stopped and started as the queue and its sources now are. Locked.
func (u *updater) prepareAhead() {
	u.wake.Broadcast()
	if len(u.queue) == 0 && len(u.ahead) == 0 {
		return
	}
	order := u.upcoming()
	u.runOrder = order
	wanted := map[string]bool{}
	for _, q := range order {
		id := str(q, "id")
		if p := u.ahead[id]; p != nil && q["op"] == "install" {
			rt, own := u.listed(q)
			wanted[id] = own != nil && rt == p.rt && toJSON(asInstalled(q, own)) == p.made &&
				!(p.pkg != nil && u.scratch.gaveWay(p.pkg.spare))
		}
	}
	for id, p := range u.ahead {
		if !wanted[id] {
			delete(u.ahead, id)
			u.giveUp(p)
		}
	}
	// a busy without an op is this version's own trial, which may still end it
	if u.handingOver || u.uidsPending || u.holds == u.conf["uplink_tool"] || u.busy == nil || u.busy["op"] == nil || u.stub.install != nil {
		return
	}
	builds, downloads := 0, 0
	for _, p := range u.ahead {
		if !p.ended() {
			if p.scripted() {
				builds++
			} else {
				downloads++
			}
		}
	}
	online := readLeaseOnline(u.conf)
	for i, q := range order {
		id := str(q, "id")
		if q["op"] != "install" || u.ahead[id] != nil || u.sharedRecorder(itemUnit(q)) || u.sharedRecorder(str(q, "listed")) {
			continue
		}
		rt, own := u.listed(q)
		if own == nil || (rt.reader.isNetwork() && !online) || !u.willHave(obj(own["requires"]), append([]O{u.underWay}, order[:i]...)) {
			continue
		}
		entry := asInstalled(q, own)
		n := &downloads
		if entry["script"] != nil {
			n = &builds
		}
		if *n >= aheadParallel {
			continue
		}
		*n++
		u.ahead[id] = u.startPrep(q, rt, entry, own, true)
	}
}

// willHave: every requirement is met, or an install of before brings it. Locked.
func (u *updater) willHave(requires O, before []O) bool {
	for _, dep := range sortedKeys(requires) {
		if u.requirementMet(dep, jsStr(requires[dep])) {
			continue
		}
		comes := false
		for _, q := range before {
			comes = comes || (q["op"] == "install" && itemUnit(q) == dep)
		}
		if !comes {
			return false
		}
	}
	return true
}

// giveUp: p stopped, and what it made or still makes removed. Locked.
func (u *updater) giveUp(p *prep) {
	if !p.stopped() {
		close(p.stop)
	}
	u.wake.Broadcast()
	if p.ended() && p.pkg != nil {
		if u.scratch.claim(p.pkg.spare) {
			p.pkg.remove()
		}
		p.pkg = nil
	}
}

// stopAhead: all ahead work ended, before the process does. Locked.
func (u *updater) stopAhead() {
	left := u.ahead
	u.ahead = map[string]*prep{}
	for _, p := range left {
		u.giveUp(p)
	}
	limit := time.Now().Add(10 * time.Second)
	for _, p := range left {
		u.unlocked(func() {
			select {
			case <-p.done.done:
			case <-time.After(time.Until(limit)):
			}
		})
	}
}

/* ---- an install's turn ---- */

// beginTurn: what is prepared for item, now its install's. Locked.
func (u *updater) beginTurn(item O) {
	id := str(item, "id")
	u.underWay = item
	if p := u.ahead[id]; p != nil && item["op"] == "install" {
		delete(u.ahead, id)
		u.atTurn, p.turn = p, true
	}
}

// endTurn: nothing kept of the request that ended. Locked.
func (u *updater) endTurn() {
	if u.atTurn != nil {
		u.giveUp(u.atTurn)
		u.atTurn = nil
	}
	u.underWay, u.holds = nil, ""
}

// packageFor: the package install item needs: the one prepared ahead, when
// it is still what the source lists, else made now. Locked.
//
// Between here and the deploy tool's run is where several packages can go to
// it in one: u.ahead holds the ready ones of the next installs (upcoming).
func (u *updater) packageFor(item O, rt *runtime, entry, own O) (*preparedPackage, error) {
	show := func(p *prep) {
		u.atTurn, p.turn = p, true
		u.busy = merged(O{"id": item["id"], "op": "install"}, p.at)
		u.changed()
		u.wake.Broadcast()
		u.await(p.done)
	}
	if p := u.atTurn; p != nil {
		if p.rt == rt && p.made == toJSON(entry) {
			show(p)
			if p.pkg != nil && u.scratch.claim(p.pkg.spare) {
				pkg := p.pkg
				p.pkg = nil
				return pkg, nil
			}
			why := "its package gave its RAM to another install"
			if p.err != nil {
				why = p.err.Error()
			}
			u.log(fmt.Sprintf("%s: prepared ahead: %s; again", itemUnit(item), why))
			p.pkg = nil
		} else {
			u.giveUp(p)
		}
	}
	p := u.startPrep(item, rt, entry, own, false)
	show(p)
	pkg := p.pkg
	p.pkg = nil
	return pkg, p.err
}

// clearFor: waits for the ahead work that installing or removing unit would
// break, and holds back more of it until the request ends. Locked.
func (u *updater) clearFor(unit string) {
	uplink := unit == u.conf["uplink_tool"]
	for {
		if uplink {
			u.prepareAhead() // the downloads that can still go first
		}
		wait := false
		for _, p := range u.ahead {
			if p.ended() || p.waiting && !u.toolsReady(p) {
				continue
			}
			// one that waits for room gets it only from a build that ends, or an install
			wait = wait || uplink && p.net && (!p.starved || len(u.building) > 0) || p.slot != "" && p.uses(unit, u.conf)
		}
		if !wait {
			break
		}
		if !uplink {
			u.holds = unit
		}
		u.wake.Wait()
	}
	u.holds = unit
}

/* ---- one package ---- */

func (u *updater) startPrep(item O, rt *runtime, entry, own O, ahead bool) *prep {
	size, _ := num(obj(entry["artifact"]), "size")
	var total any
	if size != 0 {
		total = size
	}
	p := &prep{id: str(item, "id"), rt: rt, entry: entry, own: own, made: toJSON(entry), ahead: ahead,
		at: O{"phase": "download", "progress": 0, "total": total}, stop: make(chan struct{}), done: newFuture(), net: true}
	at, sz := "", ""
	if truthy(entry["revision"]) {
		at = " at " + jsStr(entry["revision"])
	}
	if size != 0 {
		sz = fmt.Sprintf(" (%s bytes)", jsNum(size))
	}
	u.log(fmt.Sprintf("%s@%s: download from %s%s%s", str(entry, "id"), str(entry, "version"), str(item, "source"), at, sz))
	go u.locked(func() {
		p.err = safeCall("package of "+str(entry, "id"), func() (err error) {
			p.pkg, err = u.makePackage(p)
			return err
		})
		p.net = false
		if p.pkg != nil && p.ahead {
			if p.stopped() {
				p.pkg.remove()
				p.pkg = nil
			} else {
				p.pkg.spare = u.scratch.keepSpare(p.pkg.dir, p.pkg.room.release)
			}
		}
		p.done.resolve()
		if u.uidsPending {
			u.checkUids()
		}
		u.prepareAhead()
	})
	return p
}

// shows: busy brought up to date while p's install waits for it. Locked.
func (u *updater) shows(p *prep, fields O) bool {
	assign(p.at, fields)
	if !p.turn || p != u.atTurn || u.busy == nil {
		return false
	}
	assign(u.busy, fields)
	return true
}

func (u *updater) showPhase(p *prep, fields O) {
	if u.shows(p, fields) {
		u.changed()
	}
}

// makePackage: p's component fetched (or built) and verified. Locked; unlocks for the work.
func (u *updater) makePackage(p *prep) (*preparedPackage, error) {
	id, version, a := str(p.entry, "id"), str(p.entry, "version"), obj(p.entry["artifact"])
	size, _ := num(a, "size")
	matches := func(g *got) bool {
		return !((size != 0 && float64(g.length()) != size) || (truthy(a["sha256"]) && g.sha256() != str(a, "sha256")))
	}
	if !p.ahead {
		if err := u.scratch.diskRoom(u.conf["state_dir"], int64(size), 1); err != nil {
			return nil, err
		}
	}
	var vmu sync.Mutex
	var pkg *preparedPackage
	drop := func() {
		if pkg != nil {
			pkg.remove()
			pkg = nil
		}
	}
	// where the package goes; the daemon's lock is not held
	to := func(sz int64) (string, error) {
		vmu.Lock()
		defer vmu.Unlock()
		drop()
		kind := turnWork
		if p.ahead {
			kind = aheadPackage
		}
		r, err := u.scratch.take(kind, sz, sz, 3)
		if err != nil {
			return "", err
		}
		pkg = &preparedPackage{dir: filepath.Join(r.dir, "verified", randHex(4)), room: r}
		return filepath.Join(pkg.dir, str(a, "name")), mkdirp(pkg.dir, 0o700)
	}
	kept := false
	defer func() {
		if !kept {
			vmu.Lock()
			defer vmu.Unlock()
			drop()
		}
	}()
	g, err := u.artifact(p, artOpts{work: p.work(), to: to})
	if err != nil {
		return nil, err
	}
	if g.resumed && !matches(g) {
		u.log(fmt.Sprintf("%s@%s: the resumed download does not match the catalog; downloading it again whole", id, version))
		vmu.Lock()
		drop()
		vmu.Unlock()
		if g, err = u.artifact(p, artOpts{fresh: true, work: p.work(), to: to}); err != nil {
			return nil, err
		}
	}
	u.showPhase(p, O{"phase": "verify"})
	u.log(fmt.Sprintf("%s@%s: verify", id, version))
	if !matches(g) {
		return nil, errors.New("download does not match the catalog (size or sha256)")
	}
	if g.inMemory {
		var f string
		if err := u.withRoom(p, func() (err error) {
			u.unlocked(func() {
				if f, err = to(int64(len(g.data))); err == nil {
					err = os.WriteFile(f, g.data, 0o600)
				}
			})
			return err
		}); err != nil {
			return nil, err
		}
		g = &got{file: f, size: int64(len(g.data)), sha: g.sha256()}
	}
	kept = true
	pkg.g = g
	return pkg, nil
}

// artifact: p's bytes, for the deploy tool. Locked; unlocks for the work.
func (u *updater) artifact(p *prep, opts artOpts) (*got, error) {
	entry, own, reader := p.entry, p.own, p.rt.reader
	progress := func(bytes int64, total any) {
		u.locked(func() {
			f := O{"progress": bytes}
			if truthy(total) {
				f["total"] = total
			}
			if u.shows(p, f) {
				u.progressed()
			}
		})
	}
	if !truthy(entry["path"]) {
		var g *got
		err := u.withRoom(p, func() (err error) {
			u.unlocked(func() { g, err = reader.artifact(entry, progress, opts) })
			return err
		})
		return g, err
	}
	commit := str(entry, "commit")
	scripted := p.scripted()
	underDir := ""
	if !scripted {
		underDir = str(entry, "path")
	}
	files := func(paths []string) ([]tarFile, bool, error) {
		var f []tarFile
		var partial bool
		err := u.withRoom(p, func() (err error) {
			u.unlocked(func() { f, partial, err = reader.files(commit, progress, underDir, paths, opts.work) })
			return err
		})
		return f, partial, err
	}
	var donor *donorAnswer
	if scripted && !p.ahead {
		donor = u.askDonor() // beside the download; ahead, once the deploy tool is settled
	}
	var firstPaths []string
	if p.rt.public {
		firstPaths = partPaths(entry)
	}
	first, partial, err := files(firstPaths)
	narrowed := ""
	if err != nil {
		fe := asFetchErr(err)
		if fe.tooBig && scripted && !reader.isNetwork() {
			narrowed = fmt.Sprintf("%s; the build gets %s", err.Error(), strings.Join(buildPaths(own), ", "))
			u.log(fmt.Sprintf("%s: %s", str(entry, "id"), narrowed))
			first, partial, err = files(buildPaths(own))
		}
	}
	if err != nil {
		return nil, err
	}
	prepare := func(got []tarFile) (*madeOver, error) {
		job := &madeOver{entry: own, files: got}
		if !scripted {
			job.files = subtree(got, str(entry, "path"))
		}
		if own["id"] == entry["id"] {
			return job, nil
		}
		return renameApp(own, job.files, str(entry, "id"))
	}
	if !scripted {
		made, err := prepare(first)
		if err != nil {
			return nil, err
		}
		var b []byte
		u.unlocked(func() { b, err = packComponent(made.entry, made.files) })
		if err != nil {
			return nil, err
		}
		return &got{data: b, inMemory: true}, nil
	}
	p.net = truthy(obj(entry["script"])["network"])
	u.showPhase(p, O{"phase": "build"})
	build := func(got []tarFile) (*got, error) {
		made, err := prepare(got)
		if err != nil {
			return nil, err
		}
		size := roomOf(made, u.ctx.maxBuildBytes)
		var rm room
		if err := u.takeSlot(p, func() (err error) {
			if p.ahead {
				rm, err = u.scratch.take(aheadWork, size.usual, 0, size.files)
			}
			return err
		}); err != nil {
			return nil, err
		}
		defer u.leaveSlot(p)
		if p.ahead {
			defer rm.release()
		}
		if donor == nil {
			donor = u.askDonor()
		}
		u.await(donor.done)
		if donor.err != nil {
			return nil, donor.err
		}
		if wait := time.Until(u.fetcher.notBefore); wait > 0 {
			u.unlocked(func() { time.Sleep(wait) })
		}
		return u.buildIn(p, rm, size, made, donor.info, opts.to)
	}
	built := func(files []tarFile) (g *got, err error) {
		err = u.withRoom(p, func() (err error) { g, err = build(files); return err })
		return g, err
	}
	res, err := built(first)
	if err != nil && !p.stopped() && !errors.Is(err, errNoRoom) && !errors.Is(err, errAtTurn) {
		if narrowed != "" {
			err = fmt.Errorf("%s (%s)", err.Error(), narrowed)
		}
		if partial {
			u.log(fmt.Sprintf("%s: the build failed with its own and its shared files (%s); again with the whole repo", str(entry, "id"), err.Error()))
			p.net = true
			u.showPhase(p, O{"phase": "download", "progress": 0, "total": nil})
			var whole []tarFile
			whole, _, err = files(nil)
			if err == nil {
				p.net = truthy(obj(entry["script"])["network"])
				u.showPhase(p, O{"phase": "build"})
				res, err = built(whole)
			}
		}
	}
	if err != nil {
		return nil, err
	}
	if own["id"] == entry["id"] {
		return res, nil
	}
	data := res.data
	if !res.inMemory {
		data, err = os.ReadFile(res.file)
		if err != nil {
			return nil, err
		}
	}
	out, err := packageID(data, u.ctx.maxBuildBytes)
	if err != nil {
		return nil, err
	}
	if out != str(entry, "id") {
		return nil, fmt.Errorf("the build of %s as %s made %s: it cannot install beside %s", str(own, "id"), str(entry, "id"), out, str(own, "id"))
	}
	return res, nil
}

/* ---- builds ---- */

// donorAnswer: the deploy tool's SDK donor, asked for once by the builds that want it together.
type donorAnswer struct {
	done *future
	info *donorInfo
	err  error
}

func (u *updater) askDonor() *donorAnswer {
	if d := u.donor; d != nil {
		return d
	}
	d := &donorAnswer{done: newFuture(), err: errors.New(internalError)}
	u.donor = d
	conf := u.conf
	go func() {
		var info *donorInfo
		err := safeCall("SDK donor", func() (e error) { info, e = sdkDonor(conf); return })
		u.locked(func() {
			d.info, d.err = info, err
			u.donor = nil
			d.done.resolve()
		})
	}()
	return d
}

// toolsReady: what p's build runs on is there, and no request before p, the
// one under way included, changes it. Locked.
func (u *updater) toolsReady(p *prep) bool {
	if u.holds != "" && p.uses(u.holds, u.conf) {
		return false
	}
	if u.underWay != nil && u.underWay["id"] != p.id && p.uses(itemUnit(u.underWay), u.conf) {
		return false
	}
	for _, q := range u.runOrder {
		if q["id"] == p.id {
			break
		}
		if p.uses(itemUnit(q), u.conf) {
			return false
		}
	}
	req := obj(p.entry["requires"])
	for _, dep := range sortedKeys(req) {
		if p.uses(dep, u.conf) && !u.requirementMet(dep, jsStr(req[dep])) {
			return false
		}
	}
	return true
}

// mayBuild: whether p's build can start as things are. Locked.
func (u *updater) mayBuild(p *prep) bool {
	if p.turn {
		return true
	}
	if u.uidsPending || p.net && u.holds == u.conf["uplink_tool"] || !u.toolsReady(p) {
		return false
	}
	limit := len(buildRoles)
	if t := u.atTurn; t == nil || t.ended() {
		limit = buildsBesideAnItem
	} else if t.scripted() && t.slot == "" {
		return false // its build comes first, and finds its room free
	}
	for _, q := range u.runOrder {
		if q["id"] == p.id {
			break
		}
		// one short of room does not hold back what may fit
		if x := u.ahead[str(q, "id")]; x != nil && x.waiting && !x.starved && u.toolsReady(x) {
			return false
		}
	}
	return len(u.building) < limit
}

// takeSlot: waits until p's build may run and gets its room: p.slot is the
// build role it runs as. Locked.
func (u *updater) takeSlot(p *prep, takeRoom func() error) error {
	p.waiting = true
	defer func() {
		p.waiting, p.starved = false, false
		u.wake.Broadcast() // those behind it look again
	}()
	u.wake.Broadcast()
	for {
		if p.stopped() {
			return errStopped
		}
		if role := u.freeRole(); role != "" && u.mayBuild(p) {
			err := takeRoom()
			if err == nil {
				u.building[role] = true
				p.slot = role
				return nil
			}
			if !errors.Is(err, errNoRoom) || p.turn {
				return err
			}
			if !p.starved {
				p.starved = true
				u.wake.Broadcast()
			}
		}
		u.wake.Wait()
	}
}

func (u *updater) freeRole() string {
	for _, role := range buildRoles {
		if !u.building[role] && (role == buildRoles[0] || u.conf[role+"_uid"] != "") {
			return role
		}
	}
	return ""
}

// withRoom: f, again each time RAM is given back while it finds none and p
// is not at its turn. f takes its room before it does anything (errNoRoom
// comes from nowhere else), so no download or build is repeated. Locked.
func (u *updater) withRoom(p *prep, f func() error) error {
	for {
		seen := u.scratch.freeCount()
		err := f()
		if !p.ahead || !errors.Is(err, errNoRoom) {
			return err
		}
		p.starved = true
		u.wake.Broadcast()
		for !p.turn && !p.stopped() && u.scratch.freeCount() == seen {
			u.wake.Wait()
		}
		p.starved = false
		if p.turn {
			return err
		}
		if p.stopped() {
			return errStopped
		}
	}
}

func (u *updater) leaveSlot(p *prep) {
	delete(u.building, p.slot)
	p.slot = ""
	u.wake.Broadcast()
}

// reposWanted: the repos and commits the queued installs and the one at its turn still read. Locked.
func (u *updater) reposWanted(but *prep) map[string]bool {
	wanted := map[string]bool{}
	add := func(rt *runtime, own O) {
		if own == nil || !truthy(own["path"]) {
			return
		}
		if r, ok := rt.reader.(*githubReader); ok {
			wanted[r.at(str(own, "commit"))] = true
		}
	}
	for _, q := range u.queue {
		if q["op"] == "install" && q["id"] != but.id {
			add(u.listed(q))
		}
	}
	if t := u.atTurn; t != nil && t != but && !t.ended() {
		add(t.rt, t.own)
	}
	return wanted
}

// buildRoom: the RAM a build gets: usual is enough for nearly every build,
// most for one that writes twice its repo's size.
type buildRoom struct{ usual, most, files int64 }

func roomOf(made *madeOver, limit int64) buildRoom {
	var repo int64
	for _, f := range made.files {
		repo += int64(len(f.data))
	}
	usual := min(repo+buildExtra, limit)
	return buildRoom{usual: usual, most: max(usual, min(3*repo, limit)), files: int64(len(made.files)) + 8}
}

// buildIn: a build in rm, the RAM taken for it ahead. At its turn it gets
// the most a build may need while that fits beside the packages made ahead,
// else the usual, then the most, then state_dir as each turns out too
// little. Locked.
func (u *updater) buildIn(p *prep, rm room, size buildRoom, made *madeOver, donor *donorInfo, to func(int64) (string, error)) (*got, error) {
	u.ctx.batch.releaseMem(u.reposWanted(p))
	conf := cloneConf(u.conf)
	conf["build_uid"], conf["build_gid"] = conf[p.slot+"_uid"], conf[p.slot+"_gid"]
	l := readLease(u.conf)
	run := func(slot room, bytes int64) (*got, error) {
		max := int64(0)
		if slot.ram {
			max = bytes
		}
		var g *got
		var err error
		u.unlocked(func() {
			g, err = runBuild(buildOpts{conf: conf, entry: made.entry, files: made.files, donor: donor.path, sdk: donor.module, lease: l,
				log: u.log, base: slot.dir, maxBytes: max, room: slot, to: to, pyDir: filepath.Join(jsDir(), "py"), stop: p.stop})
		})
		return g, err
	}
	small := func(err error) bool {
		var be *buildErr
		return errors.As(err, &be) && be.overRoom
	}
	if p.ahead {
		g, err := run(rm, size.usual)
		if small(err) {
			return nil, errAtTurn
		}
		return g, err
	}
	rooms := []int64{size.most, 0}
	if size.usual < size.most && !u.scratch.hasRoom(size.most) {
		rooms = []int64{size.usual, size.most, 0}
	}
	for i, bytes := range rooms {
		var slot room
		var err error
		u.unlocked(func() { slot, err = u.scratch.take(turnWork, bytes, u.ctx.maxBuildBytes, size.files) })
		if err != nil {
			return nil, err
		}
		g, err := func() (*got, error) {
			defer slot.release()
			return run(slot, bytes)
		}()
		if !small(err) {
			return g, err
		}
		next := "again with more"
		if i+1 < len(rooms) && rooms[i+1] == 0 {
			next = "again in " + u.conf["state_dir"]
		}
		u.log(fmt.Sprintf("build %s: %s in RAM; %s", str(made.entry, "id"), err.Error(), next))
	}
	return nil, errors.New(internalError) // a build in state_dir is never short of room
}
