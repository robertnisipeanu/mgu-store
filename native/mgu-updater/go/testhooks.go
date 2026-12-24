//go:build testhooks

package main

// The test build's hooks (make test-target; never shipped): the suite in
// test/ drives one daemon per test the way it drove the Node updater in
// its own process, reading and setting its fields and calling its methods
// through a control socket.
//
//	mgu-updaterd test-serve <ctl>        an updater (conf from
//	                                     MGU_UPDATER_BASE_CONF) that waits for calls,
//	                                     its timers and socket started by them
//	mgu-updaterd test-call <ctl> <json>  one call, its answer on stdout

import (
	"bufio"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var envMu sync.Mutex

var replies = struct {
	sync.Mutex
	n int
	m map[int]chan O
}{m: map[int]chan O{}}

func init() {
	extraCommands["test-serve"] = testServeMain
	extraCommands["test-call"] = testCallMain
	extraCommands["test-uids"] = testUidsMain
	extraCommands["test-retire"] = testRetireMain
	extraCommands["test-build"] = testBuildMain
	extraCommands["test-clean-builds"] = testCleanBuildsMain
	extraCommands["test-proxy"] = testProxyMain
	extraCommands["test-lib"] = testLibMain
}

func testCallMain(args []string) int {
	if len(args) != 2 {
		return 2
	}
	c, err := net.Dial("unix", args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer c.Close()
	c.Write([]byte(args[1] + "\n"))
	sc := bufio.NewScanner(c)
	sc.Buffer(make([]byte, 64<<10), 256<<20)
	if sc.Scan() {
		os.Stdout.Write(append(sc.Bytes(), '\n'))
		return 0
	}
	return 1
}

func testServeMain(args []string) int {
	if len(args) != 1 {
		return 2
	}
	conf := loadConf()
	if conf["log_file"] != "" {
		logFile = &fileLog{file: conf["log_file"]}
	}
	// the unit's overrides from here on are the test's (its environment, else local_conf)
	os.Unsetenv("MGU_UPDATER_CONF")
	u := newUpdater(conf)
	u.stub.onChanged = func() { changedCount++ }
	os.Remove(args[0])
	l, err := net.Listen("unix", args[0])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	for {
		c, err := l.Accept()
		if err != nil {
			return 1
		}
		go func() {
			defer c.Close()
			sc := bufio.NewScanner(c)
			sc.Buffer(make([]byte, 64<<10), 64<<20)
			if !sc.Scan() {
				return
			}
			v, _ := parseJSON(sc.Bytes())
			req := obj(v)
			if e := obj(req["env"]); e != nil {
				// only what changed: a child starting meanwhile sees the rest as it was
				envMu.Lock()
				for _, kv := range os.Environ() {
					k := strings.SplitN(kv, "=", 2)[0]
					if _, ok := e[k]; !ok && k != "MGU_UPDATER_BASE_CONF" {
						os.Unsetenv(k)
					}
				}
				for k, x := range e {
					if os.Getenv(k) != jsStr(x) {
						os.Setenv(k, jsStr(x))
					}
				}
				envMu.Unlock()
			}
			out := func() (res any) {
				defer func() {
					if p := recover(); p != nil {
						res = O{"error": fmt.Sprint(p)}
					}
				}()
				return testCall(u, req)
			}()
			c.Write([]byte(toJSON(out) + "\n"))
		}()
	}
}

func rtJSON(u *updater, rt *runtime) O {
	var m any
	if rt.memo != nil {
		m = O{"key": rt.memo.key}
	}
	return O{"def": rt.def, "status": rt.status, "error": rt.err, "checkedAt": rt.checkedAt, "channel": rt.channel, "mode": rt.mode,
		"commit": rt.commit, "components": rt.components, "offers": rt.offers, "codeAnswers": nilO(rt.codeAnswers), "answered": rt.answered,
		"failed": rt.failed, "tokenId": rt.tokenID, "public": rt.public, "memo": m, "copyOf": rt.copyOf, "checking": rt.checking != nil,
		"reader": O{"network": rt.reader.isNetwork()}}
}

func anyStrings(l []string) []any {
	out := []any{}
	for _, s := range l {
		out = append(out, s)
	}
	return out
}

func storeTrialJSON(t *storeTrial) any {
	if t == nil {
		return nil
	}
	return O{"version": t.version, "tileBefore": t.tileBefore, "seenAt": t.seenAt, "since": t.since, "auto": t.auto}
}

// testGet: a field as JSON. Locked.
func testGet(u *updater, name string) any {
	switch name {
	case "origins":
		return u.origins
	case "aliases":
		return u.aliases
	case "stored":
		return orOList(u.stored)
	case "usb":
		return orOList(u.usb)
	case "queue":
		return orOList(u.queue)
	case "busy":
		return nilO(u.busy)
	case "errors":
		o := O{}
		for k, v := range u.errors {
			o[k] = v
		}
		return o
	case "src":
		o := O{}
		for id, rt := range u.src {
			o[id] = rtJSON(u, rt)
		}
		return o
	case "rebooting":
		return u.rebooting
	case "rebootError":
		return u.rebootError
	case "secret":
		return u.secret
	case "conf":
		o := O{}
		for k, v := range u.conf {
			o[k] = v
		}
		return o
	case "adopted":
		return u.adopted
	case "storeTrial":
		return storeTrialJSON(u.storeTrial)
	case "unit":
		return u.unit
	case "providers":
		o := O{}
		for k, v := range u.providers {
			o[k] = v
		}
		return o
	case "nextStart":
		o := O{}
		for k, v := range u.nextStart {
			o[k] = v
		}
		return o
	case "pending":
		return anyStrings(u.pending)
	case "previous":
		o := O{}
		for k, v := range u.previous {
			o[k] = v
		}
		return o
	case "stale":
		return mapOfO(u.stale)
	case "setup":
		o := O{}
		for k, v := range u.setup {
			o[k] = v
		}
		return o
	case "lost":
		return orOList(u.lost)
	case "own":
		return anyStrings(u.own)
	case "ownApps":
		return anyStrings(u.ownApps)
	case "boot":
		return u.boot
	case "guard":
		return u.guard
	case "safeMode":
		return u.safeMode
	case "privacy":
		return u.privacy
	case "refreshedAt":
		return u.refreshedAt
	case "iconFailed":
		return nilO(u.iconFailed)
	case "webEnabled":
		return u.webEnabled
	case "uplink":
		return u.uplink
	case "storeSecretUids":
		return u.storeSecretUs
	case "version":
		return u.version
	case "tokens":
		return orOList(u.tokens.all())
	case "tried":
		o := O{}
		for k, v := range u.tried {
			o[k] = v
		}
		return o
	case "repairs":
		o := O{}
		for k, v := range u.repairs {
			o[k] = v
		}
		return o
	case "relayOnFail":
		o := O{}
		for k, v := range u.relayOnFail {
			o[k] = v
		}
		return o
	case "lastApply":
		f := O{}
		for k, v := range u.lastApply.failed {
			f[k] = v
		}
		return O{"at": u.lastApply.at, "failed": f, "installed": anyStrings(u.lastApply.installed)}
	case "applySeen":
		return u.applySeen
	case "stats":
		return O{"d": toJSONValue(u.stats.d), "written": u.stats.written}
	case "fetcher":
		u.fetcher.mu.Lock()
		defer u.fetcher.mu.Unlock()
		return O{"active": u.fetcher.active, "notBefore": float64(u.fetcher.notBefore.UnixMilli()), "proxyError": u.fetcher.proxyError,
			"datesLogged": len(u.fetcher.datesSeen), "etags": len(u.fetcher.etags), "etagBytes": u.fetcher.etagBytes}
	case "building":
		return len(u.building) > 0
	case "uidsPending":
		return u.uidsPending
	case "checking":
		return u.checking != nil
	case "lastSentState":
		return nilO(u.lastSent)
	case "clients":
		return len(u.clients)
	case "running":
		return u.running
	case "deployError":
		return u.deployError
	case "changedCount":
		return changedCount
	case "appmanager":
		return nilO(u.appmanager)
	case "appIcons":
		ids := []any{}
		for id := range u.appIcons {
			ids = append(ids, id)
		}
		return ids
	case "login":
		return u.login.state()
	case "webStubCalls":
		if u.web.stub == nil {
			return []O{}
		}
		return orOList(u.web.stub.calls)
	case "ctx":
		b := u.ctx.batch
		b.mu.Lock()
		defer b.mu.Unlock()
		var whole any
		for key, w := range b.whole {
			if w.bytes > 0 {
				whole = O{"key": key, "files": len(w.files)}
			}
		}
		return O{"cacheDir": u.ctx.cacheDir, "batch": O{"trees": len(b.trees), "blobs": len(b.blobs), "bytes": b.bytes, "whole": whole}}
	}
	panic("no field " + name)
}

func toJSONValue(v any) any {
	x, _ := parseJSON([]byte(toJSON(v)))
	return x
}

func objMapS(v any) map[string]string {
	out := map[string]string{}
	for k, x := range obj(v) {
		out[k] = jsStr(x)
	}
	return out
}

// testSet: a field from JSON. Locked.
func testSet(u *updater, name string, v any) {
	switch name {
	case "origins":
		u.origins = orEmpty(obj(v))
	case "aliases":
		u.aliases = orEmpty(obj(v))
	case "stored":
		u.stored = objList(v)
	case "queue":
		u.queue = nil
		for _, x := range arr(v) {
			if o := obj(x); o != nil {
				u.queue = append(u.queue, o)
			} else {
				u.queue = append(u.queue, O{"id": x})
			}
		}
	case "busy":
		u.busy = obj(v)
	case "errors":
		u.errors = objMapS(v)
	case "conf":
		c := cloneConf(u.conf)
		for k, x := range obj(v) {
			if x == nil {
				delete(c, k)
			} else {
				c[k] = jsStr(x)
			}
		}
		u.setConf(c)
	case "adopted":
		u.adopted = obj(v)
	case "storeTrial":
		if o := obj(v); o != nil {
			u.storeTrial = &storeTrial{version: str(o, "version"), tileBefore: o["tileBefore"] == true, seenAt: numOf(o["seenAt"]),
				since: numOf(o["since"]), auto: o["auto"] == true}
		} else {
			u.storeTrial = nil
		}
	case "unit":
		u.unit = v
	case "providers":
		u.providers = map[string][]O{}
		for k, x := range obj(v) {
			u.providers[k] = objList(x)
		}
	case "nextStart":
		u.nextStart = objMapS(v)
	case "refreshedAt":
		u.refreshedAt = numOf(v)
	case "iconFailed":
		u.iconFailed = obj(v)
	case "webEnabled":
		u.webEnabled = v == true
	case "secret":
		u.secret = jsStr(v)
	case "rebooting":
		u.rebooting = v == true
	case "rebootError":
		u.rebootError = v
	case "building":
		u.building = map[string]bool{}
		if v == true {
			u.building["build"] = true
		}
	case "fetcherActive":
		u.fetcher.mu.Lock()
		u.fetcher.active = int(numOf(v))
		u.fetcher.mu.Unlock()
	case "fetcherNotBefore":
		u.fetcher.mu.Lock()
		u.fetcher.notBefore = time.UnixMilli(int64(numOf(v)))
		u.fetcher.mu.Unlock()
	case "statsDay":
		u.stats.d.Day = v
	case "previous":
		u.previous = objMapS(v)
	case "lost":
		u.lost = objList(v)
	case "guard":
		u.guard = v
	case "own":
		u.own = strList(v)
	case "srcStatus":
		o := obj(v)
		if rt := u.src[str(o, "id")]; rt != nil {
			rt.status = str(o, "status")
		}
	case "src":
		next := map[string]*runtime{}
		for id, x := range obj(v) {
			o := obj(x)
			rt := &runtime{def: obj(o["def"]), status: str(o, "status"), err: o["error"], checkedAt: o["checkedAt"], channel: o["channel"],
				mode: o["mode"], commit: o["commit"], components: objList(o["components"]), offers: objList(o["offers"]),
				answered: o["answered"] == true, failed: o["failed"] == true, tokenID: o["tokenId"], public: o["public"] == true, copyOf: o["copyOf"]}
			if have := u.src[id]; have != nil {
				rt.reader = have.reader
			} else {
				rt.reader = heldReader{network: obj(o["reader"])["network"] == true}
			}
			next[id] = rt
		}
		u.src = next
	case "statsWriteFails":
		u.stats.write = func(string, string) error { return errors.New("ENOSPC: no space left on device") }
	case "bootAgoMs":
		ago := numOf(v)
		u.stub.bootAt = func() float64 { return nowMs() - ago }
	case "installedNone":
		if v == true {
			u.stub.installedOf = func(string) *installedComp { return nil }
		} else {
			u.stub.installedOf = nil
		}
	case "srcComponents":
		o := obj(v)
		if rt := u.src[str(o, "id")]; rt != nil {
			rt.components = objList(o["components"])
		}
	case "srcRuntime":
		o := obj(v)
		if rt := u.src[str(o, "id")]; rt != nil {
			for k, x := range obj(o["fields"]) {
				switch k {
				case "status":
					rt.status = jsStr(x)
				case "components":
					rt.components = objList(x)
				case "offers":
					rt.offers = objList(x)
				case "checkedAt":
					rt.checkedAt = x
				case "error":
					rt.err = x
				case "failed":
					rt.failed = x == true
				case "answered":
					rt.answered = x == true
				case "tokenId":
					u.setTokenID(rt, x)
				case "public":
					rt.public = x == true
				case "copyOf":
					rt.copyOf = x
				}
			}
		}
	case "stale":
		u.stale = map[string]O{}
		for k, x := range obj(v) {
			u.stale[k] = obj(x)
		}
	case "setup":
		u.setup = objMapS(v)
	case "boot":
		u.boot = obj(v)
	case "webStub":
		if o := obj(v); o != nil {
			if u.web.stub == nil {
				u.web.stub = &webStub{}
			}
			u.web.stub.urls, u.web.stub.units = strList(o["urls"]), strList(o["units"])
		} else {
			u.web.stub = nil
		}
	case "lastApply":
		o := obj(v)
		u.lastApply = applyInfo{at: o["at"], failed: map[string]O{}, installed: strList(o["installed"])}
		for k, x := range obj(o["failed"]) {
			u.lastApply.failed[k] = obj(x)
		}
	default:
		panic("cannot set " + name)
	}
}

// testCall: one call. Locks itself; waits for what the method started.
func testCall(u *updater, req O) any {
	args := arr(req["args"])
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	s := func(i int) string { return jsStr(arg(i)) }
	b := func(i int) bool { return arg(i) == true }
	if g, ok := req["get"].(string); ok {
		var out any
		u.locked(func() { out = testGet(u, g) })
		return O{"value": out}
	}
	if sv, ok := req["set"].(string); ok {
		u.locked(func() { testSet(u, sv, req["value"]) })
		return O{"value": nil}
	}
	name := str(req, "call")
	var out any
	var wait *future
	switch name {
	case "state":
		u.locked(func() { out = u.state() })
	case "handle":
		// a reply that comes later is kept for "reply" to wait for (the caller may serve what it waits on)
		got := make(chan O, 4)
		var res any
		var st O
		u.locked(func() {
			res = u.handle(obj(arg(0)), func(m O) { got <- m }, nil)
			if res == nil {
				st = u.state()
			}
		})
		if res == answeredLater {
			if r := obj(arg(0)); r["op"] == "hello" {
				return O{"value": nil, "later": true}
			}
			replies.Lock()
			replies.n++
			n := replies.n
			replies.m[n] = got
			replies.Unlock()
			return O{"later": true, "ticket": n}
		}
		if res == nil {
			return O{"value": nil, "state": st}
		}
		return O{"value": res}
	case "serve":
		u.locked(func() {
			if err := u.serve(); err != nil {
				out = O{"error": err.Error()}
			}
		})
		if out != nil {
			return out
		}
	case "run":
		u.locked(func() {
			if err := u.run(); err != nil {
				out = O{"error": err.Error()}
			}
		})
		if out != nil {
			return out
		}
	case "check":
		u.locked(func() { wait = u.check(b(0), b(1), b(2)) })
	case "refresh":
		u.locked(func() { u.refresh(b(0)) })
	case "checkSource":
		u.locked(func() { wait = u.checkSource(s(0), nil) })
	case "checkSourceNoWait":
		u.locked(func() { u.checkSource(s(0), nil) })
	case "scanUsb":
		u.locked(func() { out = u.scanUsb() })
	case "scanTokens":
		u.locked(func() { out = u.scanTokens() })
	case "validateTokens":
		u.locked(func() { u.validateTokens(nil) })
	case "writeSecrets":
		u.locked(func() { u.writeSecrets() })
		// the Store's copy is written in the background
		time.Sleep(300 * time.Millisecond)
		u.webURLQueue.Lock()
		u.webURLQueue.Unlock()
		time.Sleep(100 * time.Millisecond)
	case "storeSecretGone":
		u.locked(func() {
			uid := storeUID(u.conf)
			if arg(0) != nil {
				uid = int(numOf(arg(0)))
			}
			out = u.storeSecretGone(uid)
		})
	case "reboot":
		var st O
		u.locked(func() { out = u.reboot(b(0)); st = u.state() })
		return O{"value": out, "state": st}
	case "watchStoreTrial":
		u.locked(func() { u.watchStoreTrial() })
	case "watchLost":
		u.locked(func() { u.watchLost() })
	case "watchInstalled":
		u.locked(func() { u.watchInstalled() })
	case "watchPlaced":
		u.locked(func() { u.watchPlaced() })
	case "readUplink":
		u.locked(func() { out = u.readUplink() })
	case "freeSourceId":
		u.locked(func() { out = u.freeSourceID(s(0), s(1)) })
	case "requiredAlone":
		u.locked(func() { out = anyStrings(u.requiredAlone(s(0), u.resolved())) })
	case "installedStamp":
		u.locked(func() { out = u.installedStamp() })
	case "installedNow":
		u.locked(func() { out = u.installedNow() })
	case "repairStale":
		u.locked(func() { u.repairStale() })
	case "repairLost":
		u.locked(func() { u.repairLost() })
	case "takeOver":
		u.locked(func() { u.takeOver() })
	case "takeQueue":
		u.locked(func() { u.takeQueue() })
	case "next":
		u.locked(func() { u.next() })
	case "changed":
		u.locked(func() { u.changed() })
	case "keptBy":
		u.locked(func() { out = u.keptBy(s(0), u.resolved(), strList(arg(1))) })
	case "undoTo":
		u.locked(func() { out = u.undoTo(s(0)) })
	case "pruneIcons":
		u.locked(func() { u.pruneIcons() })
	case "fetchIcons":
		u.locked(func() {
			if rt := u.src[s(0)]; rt != nil {
				wait = u.fetchIcons(rt)
			}
		})
	case "iconFile":
		u.locked(func() { out = u.iconFile(s(0), obj(arg(1))) })
	case "installedIcon":
		u.locked(func() { out = u.installedIcon(s(0)) })
	case "requirementMet":
		u.locked(func() { out = u.requirementMet(s(0), s(1)) })
	case "statsInfo":
		u.locked(func() { out = u.statsInfo() })
	case "ping", "pinged":
		if name == "ping" {
			u.locked(func() { u.ping() })
		}
		for i := 0; i < 200; i++ {
			done := false
			u.locked(func() { done = !u.pinging })
			if done {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	case "setProxy":
		u.locked(func() { out = u.setProxy(arg(0)) })
	case "setWeb":
		u.locked(func() { out = u.setWeb(b(0)) })
	case "resolved":
		u.locked(func() {
			o := O{}
			order := []any{}
			for _, k := range u.resolved().keys {
				r := u.resolved().m[k]
				o[k] = O{"entry": r.entry, "source": r.source}
				order = append(order, k)
			}
			out = O{"rows": o, "order": order}
		})
	case "sourceAdd":
		u.locked(func() { out = u.sourceAdd(obj(arg(0)), s(1)) })
	case "sourceRemove":
		u.locked(func() { out = u.sourceRemove(s(0)) })
	case "tokensUpdate":
		u.locked(func() { u.tokens.update(s(0), obj(arg(1))) })
	case "tokensAdd":
		u.locked(func() {
			id, added, err := u.tokens.add(s(0), orEmpty(obj(arg(1))))
			if err != nil {
				out = O{"error": err.Error()}
			} else {
				out = O{"id": id, "added": added}
			}
		})
	case "tokensScan":
		u.locked(func() { out = u.tokens.scan() })
	case "tokensText":
		u.locked(func() { out = u.tokens.text(s(0)) })
	case "commitTrial":
		u.locked(func() { u.commitTrial(s(0)) })
	case "armStoreTrial":
		u.locked(func() { u.running = true; u.armStoreTrial() })
	case "startStoreTrial":
		u.locked(func() { u.startStoreTrial(s(0), b(1)) })
	case "hello":
		u.locked(func() { u.hello(obj(arg(0)), nil) })
	case "setLocalConf":
		if err := setLocalConf(s(0), s(1), s(2)); err != nil {
			return O{"error": err.Error()}
		}
	case "idle":
		// until nothing runs: no install, no queue, no source read, no check
		deadline := time.Now().Add(time.Duration(numOf(arg(0))) * time.Millisecond)
		for time.Now().Before(deadline) {
			idle := false
			u.locked(func() {
				idle = u.busy == nil && len(u.queue) == 0 && u.checking == nil
				for _, rt := range u.src {
					idle = idle && rt.checking == nil && rt.icons == nil
				}
			})
			if idle {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
	case "exit":
		go func() { time.Sleep(50 * time.Millisecond); os.Exit(0) }()
	case "pid":
		out = os.Getpid()
	case "cacheFile":
		out = u.cacheFile(s(0))
	case "checkedFile":
		out = u.checkedFile(s(0))
	case "uidsEnsure":
		u.locked(func() {
			var l []any
			for _, c := range u.uids.ensure() {
				l = append(l, O{"role": c.role, "from": c.from})
			}
			u.setConf(u.uids.conf)
			out = l
		})
	case "checkUids":
		u.locked(func() { u.checkUids() })
	case "offersScenario":
		// sources in order, each { def, status, failed, offers }; the offers of rows
		u.locked(func() {
			u.stored, u.usb, u.src = nil, nil, map[string]*runtime{}
			for _, x := range arr(arg(0)) {
				o := obj(x)
				rt := u.addRuntime(obj(o["def"]))
				rt.status = orStr(str(o, "status"), "ok")
				rt.failed = o["failed"] == true
				rt.offers = objList(o["offers"])
				u.stored = append(u.stored, rt.def)
			}
			u.reads = map[string]any{}
			out = u.offersState(objList(arg(1)))
			u.reads = nil
		})
	case "saveSources":
		u.locked(func() {
			if err := u.saveSources(objList(arg(0))); err != nil {
				out = O{"error": err.Error()}
			}
		})
	case "tokensRemoveLegacy":
		u.locked(func() { u.tokens.removeLegacy(u.log) })
	case "answers":
		u.locked(func() {
			st, pr := u.answers(b(0))
			var p any
			if pr != nil {
				p = O{"state": pr.state, "files": anyStrings(pr.files)}
			}
			out = []any{nilO(st), p}
		})
	case "reply":
		replies.Lock()
		ch := replies.m[int(numOf(arg(0)))]
		delete(replies.m, int(numOf(arg(0))))
		replies.Unlock()
		if ch == nil {
			return O{"value": nil}
		}
		select {
		case m := <-ch:
			return O{"value": m}
		case <-time.After(120 * time.Second):
			return O{"value": nil}
		}
	case "statsBody":
		u.locked(func() { out = u.stats.body(obj(arg(0)), numOf(arg(1))) })
	case "tokensChanged":
		u.locked(u.tokensChanged)
	case "addRuntime":
		u.locked(func() { u.addRuntime(obj(arg(0))) })
	case "storeHello":
		u.locked(func() { u.storeHello(obj(arg(0))) })
	case "providerIds":
		u.locked(func() { out = anyStrings(u.providerIDs(s(0))) })
	case "tokensRemove":
		u.locked(func() { u.tokens.remove(s(0)) })
	case "readArtifact":
		var rd reader
		u.locked(func() {
			if rt := u.src[s(0)]; rt != nil {
				rd = rt.reader
			}
		})
		if rd == nil {
			return O{"error": "no such source"}
		}
		dir, _ := os.MkdirTemp("", "artifact-")
		defer os.RemoveAll(dir)
		g, err := rd.artifact(obj(arg(1)), nil, artOpts{to: func(int64) (string, error) { return filepath.Join(dir, "a"), nil }})
		if err != nil {
			return O{"error": err.Error()}
		}
		out = O{"size": float64(g.size)}
	case "fetchRequest":
		r := obj(arg(0))
		if _, err := u.fetcher.request(fetchReq{url: str(r, "url"), name: str(r, "name"), maxBytes: int64(numOf(r["maxBytes"]))}); err != nil {
			return O{"error": err.Error()}
		}
	case "closeServer":
		u.locked(func() {
			if u.server != nil {
				u.server.l.Close()
			}
		})
	case "webStubChanged":
		u.locked(func() { u.changed(); u.syncWebURL() })
	case "install":
		u.locked(func() { out = u.install(obj(arg(0))) })
	case "uninstall":
		u.locked(func() { out = u.uninstall(obj(arg(0))) })
	case "rollback":
		u.locked(func() { out = u.rollback(obj(arg(0))) })
	case "setUpTool":
		u.locked(func() { out = u.setUpTool(obj(arg(0))) })
	case "restore":
		u.locked(func() { out = u.restore(obj(arg(0))) })
	case "adopt":
		u.locked(func() { out = u.adopt() })
	case "request":
		u.locked(func() { out = u.request(s(0), b(1)) })
	case "requestUninstall":
		u.locked(func() { out = u.requestUninstall(s(0), arg(1)) })
	case "requestRollback":
		u.locked(func() { out = u.requestRollback(s(0)) })
	case "requestSetup":
		u.locked(func() { out = u.requestSetup(s(0)) })
	case "enqueue":
		u.locked(func() { out = u.enqueue(obj(arg(0))) })
	case "deployTool":
		u.locked(func() { out = u.deployTool(strList(arg(0))) })
	case "installPlan":
		u.locked(func() {
			r, ok := u.resolved().get(s(0))
			if !ok {
				out = O{"error": "no row"}
				return
			}
			steps, err := u.installPlan(r, nil)
			if err != nil {
				out = O{"error": err.Error()}
				return
			}
			l := []any{}
			for _, st := range steps {
				l = append(l, O{"id": st.id, "source": st.source})
			}
			out = l
		})
	case "online":
		u.locked(func() { out = u.online(numOf(arg(0))) })
	case "leaveSafeMode":
		u.locked(func() { out = u.leaveSafeMode() })
	case "noteHiddenTiles":
		u.locked(func() { u.noteHiddenTiles(arg(0)) })
	case "putAside":
		u.locked(func() { u.putAside(s(0)) })
	case "applyError":
		u.locked(func() { out = nilO(u.applyError(s(0))) })
	case "verifyError":
		u.locked(func() { out = u.verifyError(s(0)) })
	case "placed":
		u.locked(func() { out = u.placed(s(0), s(1)) })
	case "uplinkRequest":
		got := make(chan O, 2)
		var res any
		u.locked(func() { res = u.uplinkRequest(obj(arg(0)), func(m O) { got <- m }) })
		if res != answeredLater {
			return O{"value": res}
		}
		return O{"value": nil, "reply": <-got}
	default:
		return O{"error": "no method " + name}
	}
	if wait != nil {
		<-wait.done
	}
	return O{"value": out}
}

var _ = filepath.Join
var _ = strconv.Itoa
var _ = strings.Join

func orOList(l []O) []O {
	if l == nil {
		return []O{}
	}
	return l
}

// fetchReq: a download request (the calls name theirs req).
type fetchReq = req

// heldReader: the reader of a source set from the tests that this updater has not read.
type heldReader struct{ network bool }

func (h heldReader) isNetwork() bool                    { return h.network }
func (h heldReader) catalog([]string) (*listing, error) { return nil, errors.New("not read here") }
func (h heldReader) icon(O) ([]byte, error)             { return nil, errors.New("not read here") }
func (h heldReader) artifact(O, progressFn, artOpts) (*got, error) {
	return nil, errors.New("not read here")
}
func (h heldReader) files(string, progressFn, string, []string, work) ([]tarFile, bool, error) {
	return nil, false, errors.New("not read here")
}

// changedCount: the times the state was marked changed (with the state lock).
var changedCount int

func confOf(v any) map[string]string {
	c := map[string]string{}
	for k, x := range obj(v) {
		if x != nil {
			c[k] = jsStr(x)
		}
	}
	return c
}

// testUidsMain: test-uids <json {init, conf, started}>: the uids picked for
// conf by an updater started with init (started: one that picked them
// before): {conf, changed, said}.
func testUidsMain(args []string) int {
	v, _ := parseJSON([]byte(args[0]))
	in := obj(v)
	var said []any
	s := newServiceUids(confOf(in["init"]), func(l string) { said = append(said, l) })
	s.conf = confOf(in["conf"])
	s.started = in["started"] == true
	changed := []any{}
	for _, c := range s.ensure() {
		changed = append(changed, O{"role": c.role, "from": float64(c.from)})
	}
	conf := O{}
	for k, x := range s.conf {
		conf[k] = x
	}
	if said == nil {
		said = []any{}
	}
	fmt.Println(toJSON(O{"conf": conf, "changed": changed, "said": said}))
	return 0
}

// testRetireMain: test-retire <json {conf, role, free: [uid]}>: retireOld.
func testRetireMain(args []string) int {
	v, _ := parseJSON([]byte(args[0]))
	in := obj(v)
	free := map[int]bool{}
	for _, x := range arr(in["free"]) {
		free[int(numOf(x))] = true
	}
	retireOld(confOf(in["conf"]), str(in, "role"), func(uid int) bool { return free[uid] })
	return 0
}

// testBuildMain: test-build, stdin {conf, entry, files: [{name, data (base64), mode}], donor}:
// runBuild, its log lines and then {data (base64)} or {error} on stdout, one JSON line each.
func testBuildMain(args []string) int {
	b, _ := io.ReadAll(os.Stdin)
	v, _ := parseJSON(b)
	in := obj(v)
	var files []tarFile
	for _, x := range arr(in["files"]) {
		f := obj(x)
		data, _ := base64.StdEncoding.DecodeString(str(f, "data"))
		files = append(files, tarFile{name: str(f, "name"), data: data, mode: int(numOf(f["mode"]))})
	}
	dir, _ := os.MkdirTemp("", "built-")
	defer os.RemoveAll(dir)
	out := filepath.Join(dir, "out")
	var mu sync.Mutex
	say := func(o O) {
		mu.Lock()
		fmt.Println(toJSON(o))
		mu.Unlock()
	}
	g, err := runBuild(buildOpts{conf: confOf(in["conf"]), entry: obj(in["entry"]), files: files, donor: str(in, "donor"),
		log: func(l string) { say(O{"log": l}) }, to: func(int64) (string, error) { return out, nil }})
	if err != nil {
		say(O{"error": err.Error()})
		return 0
	}
	data := g.data
	if data == nil {
		data, _ = os.ReadFile(g.file)
	}
	say(O{"data": base64.StdEncoding.EncodeToString(data)})
	return 0
}

// testCleanBuildsMain: test-clean-builds <json conf>: removes leftBuilds.
func testCleanBuildsMain(args []string) int {
	v, _ := parseJSON([]byte(args[0]))
	for _, b := range leftBuilds(confOf(v), nil) {
		removeBuild(b)
	}
	return 0
}

// testProxyMain: test-proxy <json {conf, lease: {online, dns}, id}>: a build's
// proxy: {url} then its log lines on stdout, one JSON line each, until stdin closes.
func testProxyMain(args []string) int {
	v, _ := parseJSON([]byte(args[0]))
	in := obj(v)
	l := obj(in["lease"])
	var mu sync.Mutex
	say := func(o O) {
		mu.Lock()
		fmt.Println(toJSON(o))
		mu.Unlock()
	}
	p, err := startBuildProxy(confOf(in["conf"]), lease{online: l["online"] == true, dns: strList(l["dns"])}, func(s string) { say(O{"log": s}) }, str(in, "id"))
	if err != nil {
		say(O{"error": err.Error()})
		return 0
	}
	say(O{"url": p.url})
	io.Copy(io.Discard, os.Stdin)
	p.stop()
	return 0
}

// treeOf: a tree as the tests give it: {sha, entries: [{path, sha, type, mode, size}]}.
func treeOf(v any) *gitTree {
	o := obj(v)
	t := &gitTree{sha: str(o, "sha")}
	for _, x := range arr(o["entries"]) {
		e := obj(x)
		t.entries = append(t.entries, treeEntry{path: str(e, "path"), sha: str(e, "sha"), typ: str(e, "type"), mode: str(e, "mode"), size: numOf(e["size"])})
	}
	return t
}

// testLibMain: test-lib <name> <json args>: one of the source library's
// functions, its value as JSON on stdout ({error} when it fails).
func testLibMain(args []string) int {
	v, _ := parseJSON([]byte(args[1]))
	a := arr(v)
	at := func(i int) any {
		if i < len(a) {
			return a[i]
		}
		return nil
	}
	var out any
	var err error
	switch args[0] {
	case "contentOf":
		c := contentOf(treeOf(at(0)), obj(at(1)))
		if c != "" {
			out = c
		}
	case "contentThen":
		out = contentThen(treeOf(at(0)), obj(at(1)))
	case "contentSpec":
		// the entry as its JSON text, for its keys' order
		ov, _ := parseOrdered([]byte(jsStr(at(0))))
		ord, _ := ov.(ordObj)
		var script O
		if at(1) != nil {
			script = obj(at(1))
		}
		out = contentSpec(obj(generic(ov)), ord, script)
	case "repoCatalog":
		files := obj(at(0))
		read := func(rel string) ([]byte, error) {
			if x, ok := files[rel]; ok {
				return []byte(jsStr(x)), nil
			}
			return nil, &fetchErr{msg: "no", missing: true}
		}
		tree := treeOf(at(3))
		var l *listing
		l, err = repoCatalog(read, jsStr(at(1)), jsStr(at(2)), nil, func() *gitTree { return tree })
		if err == nil {
			out = O{"components": l.Components}
		}
	case "serviceUnit":
		out = serviceUnit(obj(at(0)))
	case "preloadFiles":
		f := preloadFiles(obj(at(0)))
		out = O{"guardSh": f.guardSh, "guard": f.guard, "guardUnit": f.guardUnit, "check": f.check, "checkUnit": f.checkUnit,
			"dropinName": f.dropinName, "dropin": f.dropin}
	default:
		err = fmt.Errorf("no %s", args[0])
	}
	if err != nil {
		fmt.Println(toJSON(O{"error": err.Error()}))
		return 0
	}
	fmt.Println(toJSON(O{"value": out}))
	return 0
}
