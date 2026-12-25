package main

// mgu-updater's daemon: installs, updates and removes apps and head-unit
// tools from its sources, and serves the Store app and the phone page.
//
// It reads its sources (sources.json, USB media), compares what they list
// with what is installed (apps: MainApp's registry; tools:
// /var/opt/<id>/current/component.json), downloads through an
// unprivileged child (fetch.go), builds what a repo builds on the unit
// (build.go) and installs with the deploy tool's `install --artifact`, the
// same path every install takes. Updating itself, it hands over to the new
// version through the supervisor, which returns to the previous one if the
// new one does not come up (README.md). On the Store's request it restarts
// the head unit with the `reboot` command.
//
// Its state is guarded by one lock, held by every event (a request, a
// timer, a finished download) and released around whatever blocks (a
// download, the deploy tool), as Node's event loop interleaves its work
// across awaits.

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	self                   = "mgu-updater"
	selfSourceID           = "mgu-store"
	guardStopped           = 3
	handoverExit           = 75
	appManager             = "oap-appmanager"
	imported               = "imported"
	idrive7Repo            = "cauliflowermossgrape/idrive7-apps"
	storeHelloSince        = "0.9.14"
	storeRebootSecretSince = "0.9.16"
	refreshFreshMs         = 120000
	bootSettledS           = 60
	helloWaitMs            = 1000
	placedGraceMs          = 5 * 60 * 1000
	rebootSpacingMs        = 10 * 60 * 1000
	rebootHourMax          = 3
	hourMs                 = 60 * 60 * 1000
	uplinkWaitMs           = 12000
)

var storeTools = []string{"mgu-deploy", "app-privacy", "mgu-updater", "mgu-python", "mgu-render", "mgu-uplink", "mgu-store-guard"}

var replaced = map[string]string{appManager: "Replaced by Store", "ipheth-tether": "Replaced by mgu-uplink"}

func envMs(name string, def float64) float64 {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			return n
		}
	}
	return def
}

var (
	trialWaitMs      = envMs("MGU_UPDATER_TRIAL_WAIT_MS", 120000)
	rebootWaitMs     = envMs("MGU_UPDATER_REBOOT_WAIT_MS", 180000)
	rebootMinUptimeS = envMs("MGU_UPDATER_REBOOT_MIN_UPTIME_S", 240)
	storeHelloMs     = envMs("MGU_UPDATER_STORE_HELLO_MS", 120000)
	uplinkRescanMs   = envMs("MGU_UPDATER_UPLINK_RESCAN_MS", 6000)
	languageRe       = regexp.MustCompile(`^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$`)
	appInstallRe     = regexp.MustCompile(`^(https://[^/\s?#]+/apps/[A-Za-z0-9-]+)/?$`)
	repoIDCharsRe    = regexp.MustCompile(`[^a-z0-9_-]`)
	answerIDRe       = regexp.MustCompile(`^[0-9a-f]{8}$`)
)

// future: something under way others can wait for.
type future struct{ done chan struct{} }

func newFuture() *future { return &future{done: make(chan struct{})} }
func (f *future) resolve() {
	select {
	case <-f.done:
	default:
		close(f.done)
	}
}

func resolvedFuture() *future { f := newFuture(); f.resolve(); return f }

// runtime: a source's state, with the components it listed when last read.
type runtime struct {
	def           O
	reader        reader
	status        string
	err           any
	checkedAt     any
	channel       any
	mode          any
	commit        any
	components    []O
	offers        []O
	codeAnswers   O
	checking      *future
	answered      bool
	failed        bool
	tokenID       any
	public        bool
	memo          *memo
	copyOf        any
	tokensChanged bool
	icons         *future
	iconsAgain    bool
}

type memo struct {
	key string
	cat *listing
}

type storeTrial struct {
	version    string
	tileBefore bool
	seenAt     float64
	since      float64
	auto       bool
}

type client struct {
	conn     net.Conn
	wmu      sync.Mutex
	queue    [][]byte
	closing  bool
	closed   bool
	language any
	progress bool
	said     bool
	greeted  bool
	first    *time.Timer
	close    func()
}

type updater struct {
	mu   sync.Mutex
	conf map[string]string

	version  string
	uids     *serviceUids
	scratch  *scratch
	fetcher  *fetcher
	tokens   *tokens
	codes    *codes
	ctx      *sourceCtx
	login    *deviceLogin
	stats    *stats
	tokenIDs sync.Map // source id -> token id, for the readers

	stored            []O
	usb               []O
	src               map[string]*runtime
	origins           O
	aliases           O
	stores            []string // others' Stores installed (declaredStores)
	published         O        // repository key -> id -> the highest version any of its listings held (publishedUpTo)
	busy              O
	queue             []O
	errors            map[string]string
	pending           []string
	nextStart         map[string]string
	lastApply         applyInfo
	applySeen         O
	previous          map[string]string
	lastVerify        map[string]O
	storeTrial        *storeTrial
	storeTrialT       *time.Ticker
	storeTrialStop    chan struct{}
	running           bool
	lastSent          O
	fullSend          bool
	unit              any
	recorder          string
	providers         map[string][]O
	appmanager        O
	idrive7           []any
	adoptTried        bool
	adopted           O
	privacy           any
	privacyCheck      O
	appUIDs           any
	clients           map[*client]bool
	checking          *future
	checkAsked        bool
	checkForced       bool
	checkFull         bool
	refreshedAt       float64
	bootRefresh_      *future
	answersKept       struct{ status, privacy *keptAnswer }
	sendTimer         *time.Timer
	progressT         *time.Timer
	reads             map[string]any
	rebooting         bool
	rebootError       any
	rebootErrT        *time.Timer
	safeMode          any
	secret            string
	dnsTest           string
	logsSaving        bool
	logsSaveState     any
	savedLogList      []savedLog
	uplinkText        *string
	uplink            any
	storeSecretUs     []int // the Store uids this start's secret went to (storeUIDs)
	webURL            string
	webEnabled        bool
	stale             map[string]O
	setup             map[string]string
	relayOnFail       map[string]bool
	tried             map[string]bool
	repairs           map[string]string
	lost              []O
	fallbackLost      bool
	guard             any
	lastBounceAt      any
	ownApps           []string
	tilesHidden       []string
	own               []string
	boot              O
	sourcesError      string
	pinging           bool
	renewing          *future
	building          map[string]bool  // the build roles in use
	ahead             map[string]*prep // by request id: what is prepared for the queued installs
	runOrder          []O              // the queue as it will run, when prepareAhead last looked
	atTurn            *prep            // the running install's
	underWay          O                // the request of busy
	holds             string           // the component whose change keeps ahead work back (clearFor)
	donor             *donorAnswer     // being asked for
	wake              *sync.Cond       // on mu: ahead work, the queue or a build slot changed
	uidsPending       bool
	deployError       string
	canBatch          bool              // the installed deploy tool says it takes several packages in one run
	batch             *batch            // that run, while it lasts
	batchSaid         func(line string) // takes the lines of its report. Locked
	alone             string            // the request that led a run which began nothing: it goes alone next
	leavingSafe       bool
	iconFailed        O
	appIcons          map[string]*appIcon
	appPackages       map[string]appPkg
	installedStamped  string
	installedSeen     *string
	watchingInstalled bool
	watchingLost      bool
	mainappWasReady   *bool
	lostCheckedStamp  string
	placedSeen        string
	server            *socketServer
	order             arrival
	greetOrder        arrival
	web               *webCtl
	webURLQueue       sync.Mutex
	handingOver       bool
	secretWrites      sync.WaitGroup
	stub              stubs
}

// stubs: stand-ins the unit tests put in for what reads the unit, runs
// its tools or installs; all nil in the daemon.
type stubs struct {
	installedVersion func(id string) string
	installedOf      func(id string) *installedComp
	removable        func(id string) bool
	deployTool       func(args []string) int
	state            func() O
	refresh          func(force bool)
	checkUids        func()
	check            func(auto, force, light bool)
	bootAt           func() float64
	onChanged        func()
	install          func(item O) bool
	rollback         func(item O) bool
	handover         func()
}

type keptAnswer struct {
	key    string
	answer any
	inputs map[string]string
	until  float64
}

type appIcon struct {
	app, ref, from, file string
}

type appPkg struct {
	entry, file string
}

func (u *updater) log(l string) { logLine(l) }

// save: text to file, by rename (durable: on disk before it returns); a
// file that cannot be written is logged. Whether it was written.
func (u *updater) save(file, text string, durable bool) bool {
	err := mkdirp(filepath.Dir(file), 0o755)
	if err == nil {
		if durable {
			err = writeDurable(file, text)
		} else {
			err = writeAtomic(file, text)
		}
	}
	if err != nil {
		u.log(fmt.Sprintf("%s not written: %s", file, err.Error()))
	}
	return err == nil
}

// unlocked: f run without the state lock.
func (u *updater) unlocked(f func()) {
	u.mu.Unlock()
	defer u.mu.Lock()
	f()
}

func (u *updater) await(f *future) {
	if f == nil {
		return
	}
	select {
	case <-f.done:
		return
	default:
	}
	u.unlocked(func() { <-f.done })
}

// locked: f run with the state lock (from a goroutine, a timer). A fault
// in it is logged and the daemon goes on, as a failed promise does in Node.
func (u *updater) locked(f func()) {
	u.mu.Lock()
	defer u.mu.Unlock()
	defer func() {
		if p := recover(); p != nil {
			logFault("event", p)
		}
	}()
	f()
}

// saveQueue: what is queued, for the next version (queue.json).
func (u *updater) saveQueue() {
	u.save(filepath.Join(u.conf["state_dir"], "queue.json"), toJSON(u.queue), true)
}

// saveAdopted: what was taken over from IterioDev's App Manager (appmanager.json).
func (u *updater) saveAdopted() {
	u.save(filepath.Join(u.conf["state_dir"], "appmanager.json"), toJSONIndent(u.adopted, 1), false)
}

// saveApplySeen: the start's failures put aside (apply-seen.json).
func (u *updater) saveApplySeen() {
	u.save(filepath.Join(u.conf["state_dir"], "apply-seen.json"), toJSON(u.applySeen), true)
}

// setConf: conf with these keys changed, as a new map: one handed out
// before is never changed, so whoever reads it without the lock (a
// download, a child's start) sees one whole setting. Locked.
func (u *updater) setConf(c map[string]string) {
	u.conf = c
	u.uids.conf = c
	u.scratch.confV.Store(&c)
	u.fetcher.confV.Store(&c)
}

// recovered: deferred in a locked section others wait on: a fault in it is
// logged, and release (given what to show for it) puts back the state it
// held (a future, checking, busy), so nothing waits on it for ever.
func (u *updater) recovered(what string, release func(why string)) {
	if p := recover(); p != nil {
		logFault(what, p)
		release(internalError)
	}
}

// after: f with the lock after d.
func (u *updater) after(d time.Duration, f func()) *time.Timer {
	return time.AfterFunc(d, func() { u.locked(f) })
}

func readLeaseOnline(conf map[string]string) bool { return readLease(conf).online }

func newUpdater(conf map[string]string) *updater {
	u := &updater{conf: conf, version: selfVersion(), src: map[string]*runtime{}, origins: O{}, aliases: O{}, published: O{}, errors: map[string]string{},
		nextStart: map[string]string{}, applySeen: O{}, previous: map[string]string{}, lastVerify: map[string]O{}, providers: map[string][]O{},
		clients: map[*client]bool{}, stale: map[string]O{}, setup: map[string]string{}, relayOnFail: map[string]bool{}, tried: map[string]bool{},
		repairs: map[string]string{}, adopted: O{"at": nil, "imported": []any{}}}
	u.building, u.ahead, u.wake = map[string]bool{}, map[string]*prep{}, sync.NewCond(&u.mu)
	u.lastApply = applyInfo{failed: map[string]O{}, installed: []string{}}
	u.uids = newServiceUids(conf, u.log)
	picked := u.uids.ensure()
	conf = u.uids.conf
	u.conf = conf
	u.scratch = newScratch(conf, u.log)
	u.fetcher = newFetcher(conf, u.scratch, u.log)
	u.fetcher.onProxy = func() { go u.locked(u.changed) }
	if conf["proxy"] != "" {
		p := proxyState(conf["proxy"], nil)
		if a, ok := p["address"].(string); ok {
			u.log(fmt.Sprintf("proxy: %s %s", jsStr(p["kind"]), a))
		} else {
			u.log(jsStr(p["error"]))
		}
	}
	for _, c := range picked {
		if c.role == "fetch" {
			u.fetcher.notBefore = time.Now().Add(time.Duration(uplinkRescanMs) * time.Millisecond)
		}
	}
	cred := confOr(conf, "credentials_dir", filepath.Join(conf["state_dir"], "credentials"))
	u.tokens = newTokens(cred)
	u.codes = newCodes(cred)
	maxRepo, _ := strconv.ParseInt(conf["repo_max_bytes"], 10, 64)
	if maxRepo <= 0 {
		maxRepo = 64 << 20
	}
	maxBuild, _ := strconv.ParseInt(conf["build_max_bytes"], 10, 64)
	if maxBuild <= 0 {
		maxBuild = 200 << 20
	}
	u.ctx = &sourceCtx{net: u.fetcher, version: u.version, log: u.log,
		tokenFor: func(id string) string {
			if t, ok := u.tokenIDs.Load(id); ok {
				return u.tokens.text(t.(string))
			}
			return ""
		},
		codesFor:       func(id string) []string { return u.codeTexts(id) },
		githubAPI:      confOr(conf, "github_api", "https://api.github.com"),
		githubWeb:      confOr(conf, "github_web", "https://github.com"),
		githubRaw:      confOr(conf, "github_raw", "https://raw.githubusercontent.com"),
		githubCodeload: confOr(conf, "github_codeload", "https://codeload.github.com"),
		maxRepoBytes:   maxRepo, maxBuildBytes: maxBuild,
		cacheDir: filepath.Join(conf["state_dir"], "index"),
		batch:    newBatchCache(filepath.Join(conf["state_dir"], "blobs"))}
	u.scratch.cache = u.ctx.batch
	u.scratch.onFree = func() { go u.locked(u.wake.Broadcast) }
	b := make([]byte, 32)
	rand.Read(b)
	u.secret = hex.EncodeToString(b)
	u.readUplink()
	u.login = &deviceLogin{net: u.fetcher, clientID: conf["github_client_id"], web: confOr(conf, "github_web", "https://github.com"),
		api: u.ctx.githubAPI, version: u.version, changed: u.changed, log: u.log, lock: u.mu.Lock, unlock: u.mu.Unlock,
		done: func(token string, meta O) { u.signedIn(token, meta) }}
	if o, err := readJSONObj(filepath.Join(conf["state_dir"], "origins.json")); err == nil {
		u.origins = o
	}
	if t, err := readJSONObj(filepath.Join(conf["state_dir"], "store-trial.json")); err == nil && isSemver(t["version"]) {
		u.storeTrial = &storeTrial{version: str(t, "version"), tileBefore: t["tileBefore"] == true, auto: t["auto"] == true}
	}
	if a, err := readJSONObj(filepath.Join(conf["state_dir"], "aliases.json")); err == nil {
		u.aliases = a
	}
	if p, err := readJSONObj(filepath.Join(conf["state_dir"], "published.json")); err == nil {
		u.published = p
	}
	if a, err := readJSONObj(filepath.Join(conf["state_dir"], "appmanager.json")); err == nil {
		assign(u.adopted, a)
	}
	if w, err := readJSONObj(filepath.Join(conf["state_dir"], "web.json")); err == nil {
		u.webEnabled = w["enabled"] == true
	}
	u.stats = newStats(filepath.Join(conf["state_dir"], "stats.json"), func(file, text string) error {
		if err := mkdirp(filepath.Dir(file), 0o755); err != nil {
			return err
		}
		return writeDurable(file, text)
	}, u.log)
	u.boot = O{"boot": bootID(conf), "restored": []any{}, "hidden": []any{}}
	if bo, err := readJSONObj(filepath.Join(conf["state_dir"], "boot.json")); err == nil {
		_, r := bo["restored"].([]any)
		_, h := bo["hidden"].([]any)
		if bo["boot"] == u.boot["boot"] && r && h {
			u.boot = bo
		}
	}
	if seen, err := readJSONObj(filepath.Join(conf["state_dir"], "apply-seen.json")); err == nil {
		u.applySeen = seen
	}
	u.web = newWebCtl(u)
	if conf["sources"] != "" {
		u.loadSources()
		u.dropBlockedSources()
		u.addDefaultSources()
		was := u.tokens.convert(u.stored, u.log)
		for id, tok := range was {
			if rt := u.src[id]; rt != nil && rt.tokenID == nil {
				u.setTokenID(rt, tok)
			}
		}
	}
	return u
}

func (u *updater) codeTexts(id string) []string {
	u.codesMu().Lock()
	defer u.codesMu().Unlock()
	var out []string
	for _, c := range u.codes.of(id) {
		out = append(out, c.Code)
	}
	return out
}

var codesLock sync.Mutex

func (u *updater) codesMu() *sync.Mutex { return &codesLock }

func (u *updater) withCodes(f func()) {
	u.codesMu().Lock()
	defer u.codesMu().Unlock()
	f()
}

func (u *updater) setTokenID(rt *runtime, id any) {
	rt.tokenID = id
	if now := u.src[str(rt.def, "id")]; now != nil && now != rt {
		return // a read of the address the source had
	}
	if s, ok := id.(string); ok && s != "" {
		u.tokenIDs.Store(str(rt.def, "id"), s)
	} else {
		u.tokenIDs.Delete(str(rt.def, "id"))
	}
}

func repoID(repo string) string {
	return repoIDCharsRe.ReplaceAllString(strings.Replace(strings.ToLower(repo), "/", "_", 1), "-")
}

// under: entry as it installs under id, its own id as listedId.
func under(entry O, id string) O {
	e := merged(entry)
	e["id"], e["listedId"] = id, entry["id"]
	e["artifact"] = merged(obj(entry["artifact"]), O{"name": fmt.Sprintf("%s@%s.tgz", id, str(entry, "version"))})
	return e
}

func (u *updater) builtin() O {
	return O{"id": selfSourceID, "type": "github", "repo": confOr(u.conf, "builtin_repo", "robertnisipeanu/mgu-store"), "builtin": true}
}

// withBuiltin: list with the built-in source in it once, this updater's. One
// stored as built-in that is another repository or address (another Store's
// updater names its own) is put right in its place, and the same repository
// added beside it goes; a local folder, for tests, stays. moved says what it
// was.
func (u *updater) withBuiltin(list []O) (out []O, moved string) {
	b := u.builtin()
	has := false
	for _, s := range list {
		switch {
		case !truthy(s["builtin"]) && defKey(s) == defKey(b):
			if moved == "" {
				moved = "listed twice"
			}
		case !truthy(s["builtin"]):
			out = append(out, s)
		case (defKey(s) == defKey(b) || s["type"] == "file") && !has:
			out = append(out, s)
			has = true
		default:
			moved = sourceLabel(s)
			if !has {
				out = append(out, b)
				has = true
			}
		}
	}
	if !has {
		out = append([]O{b}, out...)
	}
	return out, moved
}

func (u *updater) loadSources() {
	list, err := loadSources(u.conf["sources"])
	if err != nil {
		u.log("sources: " + err.Error())
		u.sourcesError = err.Error()
		list = nil
	}
	list, moved := u.withBuiltin(list)
	u.stored = list
	if moved != "" {
		u.log(fmt.Sprintf("the built-in source was %s: %s again", moved, sourceLabel(u.builtin())))
		if err := u.saveSources(list); err != nil {
			u.log("sources: " + err.Error())
		}
	}
	for _, def := range list {
		u.addRuntime(def)
	}
}

// freeSourceID: the id a removed source of the same repo or URL had, else
// want when nothing has it, else s-<random>.
func (u *updater) freeSourceID(want, from string) string {
	same := strings.ToLower(from)
	for _, c := range sortedKeys(u.origins) {
		o := obj(u.origins[c])
		if r, ok := o["removed"].(string); ok && strings.ToLower(r) == same {
			taken := false
			for _, s := range u.stored {
				taken = taken || s["id"] == o["source"]
			}
			if !taken {
				return str(o, "source")
			}
		}
	}
	taken := func(id string) bool {
		for _, s := range u.stored {
			if s["id"] == id {
				return true
			}
		}
		for _, c := range u.origins {
			if obj(c)["source"] == id {
				return true
			}
		}
		return false
	}
	if want != "" && idRe.MatchString(want) && !taken(want) {
		return want
	}
	return "s-" + randHex(2)
}

func (u *updater) reclaimOrigins(def O) {
	changed := false
	for _, c := range u.origins {
		o := obj(c)
		if o["source"] == def["id"] && truthy(o["removed"]) {
			delete(o, "removed")
			changed = true
		}
	}
	if changed {
		u.saveOrigins()
	}
}

func (u *updater) addDefaultSources() {
	want := strings.Fields(u.conf["default_sources"])
	if len(want) == 0 || u.sourcesError != "" {
		return
	}
	file := filepath.Join(u.conf["state_dir"], "default-sources.json")
	var added []string
	if d, err := readJSONObj(file); err == nil {
		added = strList(d["added"])
	}
	var fresh []string
	for _, w := range want {
		if !contains(added, strings.ToLower(strings.SplitN(w, ":", 2)[0])) {
			fresh = append(fresh, w)
		}
	}
	if len(fresh) == 0 {
		return
	}
	list := u.stored
	var defs []O
	for _, w := range fresh {
		repo, channel, hasChannel := strings.Cut(w, ":")
		have := false
		for _, s := range list {
			have = have || (s["type"] == "github" && strings.EqualFold(str(s, "repo"), repo))
		}
		if !have {
			def := O{"id": u.freeSourceID(repoID(repo), repo), "type": "github", "repo": repo}
			if hasChannel {
				def["channel"] = channel
			}
			if _, err := checkStored(def); err != nil {
				u.log(fmt.Sprintf("default_sources: %s: %s", w, err.Error()))
				continue
			}
			list = append(append([]O(nil), list...), def)
			defs = append(defs, def)
		}
		added = append(added, strings.ToLower(repo))
	}
	if len(defs) > 0 {
		if err := u.saveSources(list); err != nil {
			u.log("default sources: " + err.Error())
			return
		}
	}
	for _, def := range defs {
		u.reclaimOrigins(def)
		u.addRuntime(def)
		ch := ""
		if c := str(def, "channel"); c != "" {
			ch = ", " + c
		}
		u.log(fmt.Sprintf("source %s: added as a default source (%s%s)", str(def, "id"), sourceLabel(def), ch))
	}
	_ = mkdirp(u.conf["state_dir"], 0o755) // the write says why it fails
	al := make([]any, len(added))
	for i, a := range added {
		al[i] = a
	}
	if err := writeAtomic(file, toJSONIndent(O{"added": al}, 1)); err != nil {
		u.log("default sources: " + err.Error())
	}
}

func (u *updater) checkedFile(id string) string {
	return filepath.Join(u.conf["state_dir"], "sources", id+".checked")
}

func (u *updater) cacheFile(id string) string {
	return filepath.Join(u.conf["state_dir"], "sources", id+".json")
}

// answersKept: a listing's kept answers to its source's codes, by code id.
func answersKept(a any) O {
	o := obj(a)
	if o == nil {
		return nil
	}
	out := O{}
	for id, v := range o {
		x := obj(v)
		okv, isB := x["ok"].(bool)
		if answerIDRe.MatchString(id) && x != nil && isB {
			var st any
			if s, ok := x["status"].(string); ok {
				st = s
			}
			out[id] = O{"ok": okv, "status": st}
		}
	}
	return out
}

func listingFrom(c O, offers []O) *listing {
	l := &listing{Mode: str(c, "mode"), Commit: c["commit"], Offers: offers, Skipped: []string{}}
	for _, x := range arr(c["components"]) {
		if o := obj(x); o != nil {
			l.Components = append(l.Components, o)
		}
	}
	if l.Components == nil {
		l.Components = []O{}
	}
	return l
}

func objList(v any) []O {
	var out []O
	for _, x := range arr(v) {
		if o := obj(x); o != nil {
			out = append(out, o)
		}
	}
	if out == nil {
		out = []O{}
	}
	return out
}

// addRuntime: a source's runtime, with what it listed when last read.
func (u *updater) addRuntime(def O) *runtime {
	rt := &runtime{def: def, reader: newReader(def, u.ctx), status: "ok", channel: orNull(def["channel"]), components: []O{}, offers: []O{}}
	if def["type"] != "usb" {
		// a listing kept from another repository under this id (the builtin moved) is not this source's
		if c, err := readJSONObj(u.cacheFile(str(def, "id"))); err == nil && !foreignListing(def, c) {
			checked := 0.0
			if b, err := os.ReadFile(u.checkedFile(str(def, "id"))); err == nil {
				checked, _ = strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
			}
			rt.mode, rt.commit, rt.components = c["mode"], c["commit"], objList(c["components"])
			if truthy(c["channel"]) {
				rt.channel = c["channel"]
			}
			rt.offers = objList(c["offers"])
			rt.codeAnswers = answersKept(c["codes"])
			at, _ := num(c, "checkedAt")
			if checked > at {
				at = checked
			}
			if at != 0 {
				rt.checkedAt = at
			}
			if truthy(c["token"]) {
				u.setTokenID(rt, c["token"])
			}
			rt.public = c["public"] == true
			if m := obj(c["memo"]); m != nil && isStr(m["key"]) && m["version"] == u.version {
				l := listingFrom(c, rt.offers)
				l.Skipped = strList(m["skipped"])
				if l.Skipped == nil {
					l.Skipped = []string{}
				}
				l.MemoKey = str(m, "key")
				rt.memo = &memo{key: str(m, "key"), cat: l}
			}
		}
	}
	u.src[str(def, "id")] = rt
	return rt
}

func (u *updater) defs() []O {
	return append(append([]O(nil), u.stored...), u.usb...)
}

// holder: the source the installed component of id came from, else "".
func (u *updater) holder(id string) string {
	o := obj(u.origins[id])
	if o != nil && u.installedOf(id, "", false) != nil {
		return str(o, "source")
	}
	return ""
}

// originOf: the origin a source stands for.
func (u *updater) originOf(id string) string {
	rt := u.src[id]
	copy := ""
	if rt != nil && rt.def["type"] == "usb" && truthy(rt.copyOf) {
		copy = strings.ToLower(jsStr(rt.copyOf))
	}
	if copy != "" {
		for _, d := range u.stored {
			k := str(d, "url")
			if d["type"] == "github" {
				k = "github:" + str(d, "repo")
			}
			if strings.ToLower(k) == copy {
				return str(d, "id")
			}
		}
	}
	if copy == "" {
		if m := regexp.MustCompile(`^usb:[^/]*/mgu-repo/([^/]+)$`).FindStringSubmatch(id); m != nil {
			for _, d := range u.stored {
				if d["id"] == m[1] {
					return m[1]
				}
			}
			var named []O
			for _, d := range u.stored {
				if d["type"] == "github" && strings.ToLower(strings.SplitN(str(d, "repo"), "/", 2)[1]) == m[1] {
					named = append(named, d)
				}
			}
			if len(named) == 1 {
				return str(named[0], "id")
			}
		}
	}
	return id
}

// sourceLabel: a source's repo or URL, also once it is removed.
func (u *updater) sourceLabelOf(id string) string {
	for _, d := range u.defs() {
		if d["id"] == id {
			return sourceLabel(d)
		}
	}
	for _, c := range sortedKeys(u.origins) {
		o := obj(u.origins[c])
		if o["source"] == id && isStr(o["removed"]) {
			return str(o, "removed")
		}
	}
	return id
}

type originGroup struct {
	origin string
	list   []cand
	best   cand
	aside  bool
}

type cand struct {
	entry     O
	source    string
	origin    string
	order     int
	usb       bool
	reachable bool
}

func (u *updater) openLead(id string, origins []*originGroup, recorded bool) *originGroup {
	have := installedApp(u.conf, id, true)
	if have == nil {
		have = installedTool(u.conf, id)
	}
	var titled, builtin []*originGroup
	for _, g := range origins {
		if have != nil && have.title != "" && g.best.entry["title"] == have.title {
			titled = append(titled, g)
		}
	}
	for _, g := range titled {
		for _, d := range u.stored {
			if truthy(d["builtin"]) && d["id"] == g.origin {
				builtin = append(builtin, g)
				break
			}
		}
	}
	switch {
	case !recorded && len(origins) == 1:
		return origins[0]
	case len(titled) == 1:
		return titled[0]
	case len(builtin) == 1:
		return builtin[0]
	}
	return nil
}

func (u *updater) installedWhy(id string, lead *resolvedRow) string {
	from := ""
	if h := u.holder(id); h != "" {
		from = " from " + u.sourceLabelOf(h)
	} else if lead != nil && !truthy(lead.entry["unlisted"]) {
		from = "; its updates come from " + u.sourceLabelOf(jsStr(lead.source))
	}
	return fmt.Sprintf("%s is already installed%s", id, from)
}

func (u *updater) best(list []cand) cand {
	o := obj(u.origins[str(list[0].entry, "id")])
	rank := func(c cand) int {
		if o != nil && o["source"] == c.source {
			return 0
		}
		if c.usb {
			return 1
		}
		return 2
	}
	pool := list
	var reach []cand
	for _, c := range list {
		if c.reachable {
			reach = append(reach, c)
		}
	}
	if len(reach) > 0 {
		pool = reach
	}
	a := pool[0]
	for _, c := range pool[1:] {
		cmp := compareVersions(str(c.entry, "version"), str(a.entry, "version"))
		if cmp > 0 || (cmp == 0 && (rank(c) < rank(a) || (rank(c) == rank(a) && c.order < a.order))) {
			a = c
		}
	}
	return a
}

func (u *updater) kept() []string {
	return u.once("kept", func() any {
		out := []string{self, u.conf["deploy_tool"], u.conf["store_app"]}
		out = append(out, sortedKeys(obj(selfComponent()["requires"]))...)
		return out
	}).([]string)
}

func (u *updater) unremovable() []string {
	return append(append([]string(nil), u.kept()...), storeTools...)
}

func cleanRequires(r any, id string) O {
	out := O{}
	for k, v := range obj(r) {
		if idRe.MatchString(k) && k != id && isSemver(v) {
			out[k] = v
		}
	}
	return out
}

// originless: the row of an installed component no listing stands for.
func (u *updater) originless(id string, source any) resolvedRow {
	i := installedApp(u.conf, id, true)
	if i == nil {
		i = installedTool(u.conf, id)
	}
	c := O{}
	if i != nil && i.kind == "tool" {
		if cc, err := readJSONObj(filepath.Join(u.conf["tool_root"], id, "current", "component.json")); err == nil {
			c = cc
		}
	}
	keptIDs := u.unremovable()
	kind, version, title := "app", "", id
	if i != nil {
		kind, version = i.kind, i.version
		if i.title != "" {
			title = i.title
		}
	}
	var provides any
	if kind == "tool" && isStr(c["mguProvides"]) {
		provides = c["mguProvides"]
	}
	e := O{"id": id, "kind": kind, "version": version, "title": title, "requires": cleanRequires(c["requires"], id),
		"uninstallable": !contains(keptIDs, id) && (kind != "tool" || c["uninstallable"] == true),
		"mguProvides":   provides, "artifact": O{"name": "", "size": nil, "sha256": nil}, "unlisted": true}
	e, _ = checkExtras(e)
	if source == nil || source == "" {
		source = nil
		if contains(strList(u.adopted["imported"]), id) {
			source = imported
		}
	}
	return resolvedRow{entry: e, source: source}
}

// resolvedMap: every component each origin lists, once per origin, keyed by the row's id, in order.
type resolvedMap struct {
	keys []string
	m    map[string]resolvedRow
}

func (r *resolvedMap) get(k string) (resolvedRow, bool) { v, ok := r.m[k]; return v, ok }
func (r *resolvedMap) set(k string, v resolvedRow) {
	if _, ok := r.m[k]; !ok {
		r.keys = append(r.keys, k)
	}
	r.m[k] = v
}
func (r *resolvedMap) has(k string) bool { _, ok := r.m[k]; return ok }
func (r *resolvedMap) values() []resolvedRow {
	out := make([]resolvedRow, len(r.keys))
	for i, k := range r.keys {
		out[i] = r.m[k]
	}
	return out
}

func (u *updater) resolved() *resolvedMap {
	return u.once("resolved", func() any { return u.resolveNow() }).(*resolvedMap)
}

func (u *updater) resolveNow() *resolvedMap {
	online := readLeaseOnline(u.conf)
	groups := map[string][]cand{}
	var groupOrder []string
	taken := map[string]bool{}
	for _, k := range u.aliases {
		taken[jsStr(k)] = true
	}
	for order, def := range u.defs() {
		rt := u.src[str(def, "id")]
		if rt == nil {
			continue
		}
		for _, entry := range rt.components {
			id := str(entry, "id")
			taken[id] = true
			if _, ok := groups[id]; !ok {
				groupOrder = append(groupOrder, id)
			}
			groups[id] = append(groups[id], cand{entry: entry, source: str(def, "id"), origin: u.originOf(str(def, "id")), order: order,
				usb: def["type"] == "usb", reachable: online || !rt.reader.isNetwork()})
		}
	}
	free := func(id string) string {
		for n := 2; n < 100; n++ {
			alias := fmt.Sprintf("%s%d", id, n)
			if idRe.MatchString(alias) && !taken[alias] && u.installedOf(alias, "", false) == nil {
				taken[alias] = true
				return alias
			}
		}
		return ""
	}
	m := &resolvedMap{m: map[string]resolvedRow{}}
	for _, id := range groupOrder {
		list := groups[id]
		holder := u.holder(id)
		installed := u.installedOf(id, "", false) != nil
		shared := u.sharedRecorder(id)
		var origins []*originGroup
		for _, c := range list {
			var g *originGroup
			for _, x := range origins {
				if x.origin == c.origin {
					g = x
				}
			}
			if g == nil {
				g = &originGroup{origin: c.origin}
				origins = append(origins, g)
			}
			g.list = append(g.list, c)
		}
		for _, g := range origins {
			g.best = u.best(g.list)
			g.aside = !shared && renameable(g.best.entry) && truthy(u.aliases[g.origin+":"+id])
		}
		var lead *originGroup
		if installed {
			for _, g := range origins {
				if holder != "" && g.origin == u.originOf(holder) {
					lead = g
					break
				}
			}
			if lead == nil {
				var notAside []*originGroup
				for _, g := range origins {
					if !g.aside {
						notAside = append(notAside, g)
					}
				}
				lead = u.openLead(id, notAside, holder != "")
			}
		} else if !shared {
			for _, g := range origins {
				if !g.aside && !renameable(g.best.entry) {
					lead = g
					break
				}
			}
			if lead == nil {
				for _, g := range origins {
					if !g.aside {
						lead = g
						break
					}
				}
			}
		}
		if lead != nil {
			m.set(id, resolvedRow{entry: lead.best.entry, source: lead.best.source})
		} else if installed {
			var src any
			if holder != "" {
				src = holder
			}
			m.set(id, u.originless(id, src))
		}
		for _, g := range origins {
			if g == lead {
				continue
			}
			entry, source := g.best.entry, g.best.source
			alias := ""
			// Only the shared ID can access the recorder cameras. Without
			// a local installation, use source-qualified Install rows so
			// stale Update all requests for the bare ID cannot match.
			if !shared && renameable(entry) {
				alias = jsStr(u.aliases[g.origin+":"+id])
				if !truthy(u.aliases[g.origin+":"+id]) {
					alias = free(id)
				}
			}
			if alias != "" && !m.has(alias) {
				m.set(alias, resolvedRow{entry: under(entry, alias), source: source})
				continue
			}
			key := id + "@" + source
			var blocked any
			if installed {
				r, _ := m.get(id)
				rp := &r
				if !m.has(id) {
					rp = nil
				}
				blocked = u.installedWhy(id, rp)
			} else if shared && u.recorder != "backend" && u.recorder != "absent" {
				blocked = "Drive Recorder ownership is unavailable"
			}
			m.set(key, resolvedRow{entry: merged(entry, O{"id": key, "listedId": id, "installAs": id, "blocked": blocked}), source: source})
		}
	}
	for _, r := range u.unlisted() {
		if !m.has(str(r.entry, "id")) {
			m.set(str(r.entry, "id"), r)
		}
	}
	ids := sortedKeys(u.origins)
	ids = append(ids, u.own...)
	for _, id := range ids {
		if !m.has(id) && u.installedOf(id, "", false) != nil {
			var src any
			if o := obj(u.origins[id]); o != nil {
				src = o["source"]
			}
			m.set(id, u.originless(id, src))
		}
	}
	keptIDs := u.unremovable()
	for _, key := range m.keys {
		r := m.m[key]
		as := str(r.entry, "installAs")
		if as == "" {
			as = str(r.entry, "listedId")
		}
		if as == "" {
			as = str(r.entry, "id")
		}
		why, isReplaced := replaced[as]
		unit := str(r.entry, "installAs")
		if unit == "" {
			unit = str(r.entry, "id")
		}
		uninstallable := (!u.sharedRecorder(unit) || u.localRecorder()) && !contains(keptIDs, unit) && (r.entry["kind"] == "app" || r.entry["uninstallable"] == true)
		if isReplaced || uninstallable != (r.entry["uninstallable"] == true) {
			e := merged(r.entry)
			if isReplaced {
				e["blocked"] = why
			}
			e["uninstallable"] = uninstallable
			m.m[key] = resolvedRow{entry: e, source: r.source}
		}
	}
	return m
}

func (u *updater) amPresent() bool { return u.appmanager != nil && truthy(u.appmanager["present"]) }

func (u *updater) unlisted() []resolvedRow {
	row := func(id, title string, extra O) resolvedRow {
		return resolvedRow{source: imported, entry: merged(O{"id": id, "kind": "app", "title": title, "version": nil, "requires": O{},
			"artifact": O{}, "uninstallable": true}, extra)}
	}
	var out []resolvedRow
	mine := installedApp(u.conf, appManager, false)
	if mine != nil || u.amPresent() {
		var v any
		if mine != nil {
			v = mine.version
		} else if truthy(u.appmanager["app"]) {
			v = u.appmanager["app"]
		} else {
			v = u.appmanager["version"]
		}
		out = append(out, row(appManager, "App Manager", O{"version": v, "author": "IterioDev", "blocked": replaced[appManager]}))
	}
	for _, id := range strList(u.adopted["imported"]) {
		if i := u.installedOf(id, "app", true); i != nil {
			t := i.title
			if t == "" {
				t = id
			}
			out = append(out, row(id, t, O{"version": i.version}))
		}
	}
	return out
}

func (u *updater) applyError(id string) O {
	unlisted := contains(u.lastApply.installed, id) && !u.placed(id, "app") && u.installedOf(id, "", false) == nil
	f := u.lastApply.failed[id]
	if f == nil && unlisted {
		f = O{"op": "install", "why": "put in place at the last start but not registered", "unlisted": true}
	}
	if f != nil && u.applySeen[id] != u.lastApply.at {
		return f
	}
	return nil
}

func (u *updater) bootAt() float64 {
	if u.stub.bootAt != nil {
		return u.stub.bootAt()
	}
	b, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	s, _ := strconv.ParseFloat(strings.Fields(string(b) + " 0")[0], 64)
	return nowMs() - s*1000
}

func parseISOms(v any) float64 {
	s, ok := v.(string)
	if !ok {
		return 0
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.000Z07:00"} {
		if t, err := time.Parse(layout, s); err == nil {
			return float64(t.UnixMilli())
		}
	}
	return 0
}

func (u *updater) placed(id, kind string) bool {
	at := parseISOms(u.lastApply.at)
	return kind == "app" && contains(u.lastApply.installed, id) && at != 0 && at >= u.bootAt() &&
		nowMs()-at < placedGraceMs && u.installedOf(id, kind, false) == nil
}

func (u *updater) watchPlaced() {
	var parts []string
	for _, id := range u.lastApply.installed {
		parts = append(parts, fmt.Sprintf("%s:%v:%v", id, u.installedOf(id, "app", false) != nil, u.placed(id, "app")))
	}
	now := strings.Join(parts, ",")
	if now != u.placedSeen {
		u.placedSeen = now
		u.changed()
	}
}

func (u *updater) installedNow() string {
	var parts []string
	tools := listDir(u.conf["tool_root"])
	sort.Strings(tools)
	for _, id := range tools {
		if t := installedTool(u.conf, id); t != nil {
			parts = append(parts, fmt.Sprintf("tool:%s@%s", t.id, t.version))
		}
	}
	apps := listDir(registryDir(u.conf))
	sort.Strings(apps)
	for _, f := range apps {
		if strings.HasSuffix(f, ".json") {
			if a := installedApp(u.conf, strings.TrimSuffix(f, ".json"), false); a != nil {
				parts = append(parts, fmt.Sprintf("app:%s@%s", a.id, a.version))
				if u.sharedRecorder(a.id) {
					parts = append(parts, statOf(filepath.Join(registryDir(u.conf), f)))
				}
			}
		}
	}
	return strings.Join(parts, ",")
}

func statOf(file string) string {
	st, err := os.Stat(file)
	if err != nil {
		return "-"
	}
	return fileStamp(st)
}

func (u *updater) installedStamp() string {
	kept := u.appPackages
	if kept == nil {
		kept = map[string]appPkg{}
	}
	u.appPackages = map[string]appPkg{}
	var parts []string
	tools := listDir(u.conf["tool_root"])
	sort.Strings(tools)
	for _, id := range tools {
		parts = append(parts, id+"="+statOf(filepath.Join(u.conf["tool_root"], id, "current", "component.json")))
	}
	reg := registryDir(u.conf)
	apps := listDir(reg)
	sort.Strings(apps)
	for _, f := range apps {
		if !strings.HasSuffix(f, ".json") {
			continue
		}
		entry := statOf(filepath.Join(reg, f))
		pkg, ok := kept[f]
		if !ok || pkg.entry != entry {
			file := ""
			if home, err := appHome(u.conf, strings.TrimSuffix(f, ".json")); err == nil {
				file = filepath.Join(home, "source", "package.json")
			}
			pkg = appPkg{entry: entry, file: file}
		}
		u.appPackages[f] = pkg
		ps := "-"
		if pkg.file != "" {
			ps = statOf(pkg.file)
		}
		parts = append(parts, fmt.Sprintf("%s=%s:%s", f, entry, ps))
	}
	return strings.Join(parts, ",")
}

// watchInstalled: a change to what is installed made outside the updater.
func (u *updater) watchInstalled() {
	if u.watchingInstalled {
		return
	}
	stamp := u.installedStamp()
	if stamp == u.installedStamped {
		return
	}
	u.installedStamped = stamp
	now := u.installedNow()
	seen := u.installedSeen
	u.installedSeen = &now
	if seen == nil || now == *seen || u.busy != nil {
		return
	}
	u.watchingInstalled = true
	go u.locked(func() {
		defer func() { u.watchingInstalled = false }()
		u.refresh(false)
		u.changed()
	})
}

func (u *updater) putAside(id string) {
	if u.applyError(id) == nil {
		return
	}
	at := u.lastApply.at
	seen := O{id: at}
	for k, v := range u.applySeen {
		if v == at {
			seen[k] = at
		}
	}
	u.applySeen = seen
	u.saveApplySeen()
}

func (u *updater) repairWhy(id string, ours bool) any {
	if s := u.stale[id]; ours && s != nil {
		return "Not working: " + jsStr(s["why"])
	}
	return nil
}

const recorderID = "oap-driverecorder-next"

func (u *updater) sharedRecorder(id string) bool {
	return id == recorderID && u.unitHmi() != "ID7"
}

// The deploy tool checks the registration and the installed package. The
// registry can change between status calls, including a BMW reinstall at
// the same version. Never inherit ownership from origins.json.
func (u *updater) localRecorder() bool {
	if u.recorder != "local" {
		return false
	}
	e, err := readJSONObj(filepath.Join(registryDir(u.conf), recorderID+".json"))
	if err != nil || e["installationSource"] != "PREINSTALLED" {
		return false
	}
	v, err := readAppJSON(filepath.Join(u.conf["oap_root"], "oap_"+jsStr(e["userId"]), "source", "package.json"))
	pkg := obj(v)
	return err == nil && pkg["name"] == recorderID && pkg["author"] == "IterioDev" &&
		(pkg["mguLocalOnly"] == true || truthy(obj(pkg["mguRequires"])["iteriodev-drplay"]))
}

func (u *updater) installedOf(id, kind string, wantTitle bool) *installedComp {
	if u.sharedRecorder(id) && !u.localRecorder() {
		return nil
	}
	if u.stub.installedOf != nil {
		return u.stub.installedOf(id)
	}
	key := fmt.Sprintf("installed\x00%s\x00%s\x00%v", id, kind, wantTitle)
	v := u.once(key, func() any {
		var c *installedComp
		switch kind {
		case "app":
			c = installedApp(u.conf, id, wantTitle)
		case "tool":
			c = installedTool(u.conf, id)
		default:
			c = installedApp(u.conf, id, false)
			if c == nil {
				c = installedTool(u.conf, id)
			}
		}
		return c
	})
	c, _ := v.(*installedComp)
	return c
}

func (u *updater) installedVersion(id, kind string) string {
	if u.stub.installedVersion != nil {
		return u.stub.installedVersion(id)
	}
	if c := u.installedOf(id, kind, false); c != nil {
		return c.version
	}
	return ""
}

// once: fn's value, made once per key while a state is made, else each time.
func (u *updater) once(key string, fn func() any) any {
	if u.reads == nil {
		return fn()
	}
	if v, ok := u.reads[key]; ok {
		return v
	}
	v := fn()
	u.reads[key] = v
	return v
}

func (u *updater) sourceState(def O) O {
	rt := u.src[str(def, "id")]
	var token O
	if tid, ok := rt.tokenID.(string); ok && tid != "" && rt.status != "auth-needed" {
		token = u.tokens.get(tid)
	}
	var auth any
	if token != nil {
		auth = O{"kind": "github", "token": token["id"], "login": orNull(token["login"])}
	}
	var channel any
	if def["type"] == "github" {
		channel = orNull(rt.channel)
		if channel == nil {
			channel = orNull(def["channel"])
		}
	}
	var codesState any
	if def["type"] == "https" {
		list := []any{}
		for _, c := range u.codes.of(str(def, "id")) {
			a := O{"ok": true, "status": nil}
			if rt.codeAnswers != nil {
				a = obj(rt.codeAnswers[c.ID])
			}
			okv := true
			var status any
			if a != nil {
				okv, _ = a["ok"].(bool)
				status = orNull(a["status"])
			}
			list = append(list, O{"id": c.ID, "last4": lastN(c.Code, 4), "ok": okv, "status": status})
		}
		codesState = list
	}
	return O{"id": def["id"], "type": def["type"], "label": sourceLabel(def), "name": orNull(def["name"]), "builtin": truthy(def["builtin"]), "usb": def["type"] == "usb",
		"channel": channel, "status": rt.status, "error": rt.err, "auth": auth, "checkedAt": rt.checkedAt, "components": len(rt.components),
		"codes": codesState}
}

func lastN(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

func (u *updater) unitHmi() string {
	return str(obj(u.unit), "hmi")
}

func offerRank(o, def O, rt *runtime, unitHmi string, order int) []int {
	r := []int{0, 1, 0, 1, order}
	if compat(o["mguHmi"], unitHmi) == "no" {
		r[0] = 1
	}
	if truthy(o["status"]) {
		r[1] = 0
	}
	if rt.failed {
		r[2] = 1
	}
	if def["type"] == "https" {
		r[3] = 0
	}
	return r
}

func compareRank(a, b []int) int {
	for i := range a {
		if a[i] != b[i] {
			return a[i] - b[i]
		}
	}
	return 0
}

func (u *updater) offersState(rows []O) []any {
	unitHmi := u.unitHmi()
	taken := map[string]bool{}
	for _, r := range rows {
		if truthy(r["installed"]) || r["compat"] != "no" {
			k := str(r, "listedId")
			if k == "" {
				k = str(r, "id")
			}
			taken[k] = true
		}
	}
	type offerC struct {
		o, def O
		compat string
		rank   []int
		at     []int
	}
	best := map[string]*offerC{}
	var order []string
	for i, def := range u.defs() {
		rt := u.src[str(def, "id")]
		if rt == nil {
			continue
		}
		for k, o := range rt.offers {
			id := str(o, "id")
			if taken[id] || u.installedOf(id, str(o, "kind"), false) != nil {
				continue
			}
			c := &offerC{o: o, def: def, compat: compat(o["mguHmi"], unitHmi), rank: offerRank(o, def, rt, unitHmi, i), at: []int{i, k}}
			have, ok := best[id]
			if !ok {
				order = append(order, id)
			}
			if !ok || compareRank(c.rank, have.rank) < 0 {
				best[id] = c
			}
		}
	}
	list := make([]*offerC, 0, len(best))
	for _, id := range order {
		list = append(list, best[id])
	}
	sort.SliceStable(list, func(i, j int) bool { return compareRank(list[i].at, list[j].at) < 0 })
	out := []any{}
	for _, c := range list {
		var icon any
		if truthy(c.o["icon"]) {
			f := u.iconFile(str(c.def, "id"), c.o)
			if u.once("icon\x00"+f, func() any { return exists(f) }).(bool) {
				icon = f
			}
		}
		out = append(out, O{"id": c.o["id"], "kind": c.o["kind"], "title": c.o["title"], "description": c.o["description"], "texts": c.o["texts"],
			"author": c.o["author"], "icon": icon, "mguHmi": c.o["mguHmi"], "compat": c.compat, "buyUrl": c.o["buyUrl"], "status": c.o["status"],
			"source": c.def["id"], "from": sourceLabel(c.def)})
	}
	return out
}

// state: the state every client gets (README.md, "The socket"); the files it reads are read once while it is made.
func (u *updater) state() O {
	if u.stub.state != nil {
		return u.stub.state()
	}
	u.reads = map[string]any{}
	defer func() { u.reads = nil }()
	st := u.makeState()
	u.lastSent = st
	return st
}

// repoKey: the repository or catalog a source reads: a stick's copy
// (mgu-copy.json) that of what it copies, else that of the source it
// stands for (originOf).
func (u *updater) repoKey(id string) string {
	if rt := u.src[id]; rt != nil && rt.def["type"] == "usb" && truthy(rt.copyOf) {
		return strings.ToLower(jsStr(rt.copyOf))
	}
	o := u.originOf(id)
	for _, d := range u.defs() {
		if d["id"] == o {
			return defKey(d)
		}
	}
	return o
}

var githubAssetRe = regexp.MustCompile(`^https://(?:github\.com|api\.github\.com/repos)/([^/]+/[^/]+)/releases/`)

// foreignListing: whether a kept listing is another repository's than def
// reads: it names another (from), or, kept without that, a GitHub source's
// listing whose artifacts are another repository's releases.
func foreignListing(def, c O) bool {
	if isStr(c["from"]) {
		return c["from"] != defKey(def)
	}
	if def["type"] != "github" {
		return false
	}
	for _, x := range objList(c["components"]) {
		if m := githubAssetRe.FindStringSubmatch(str(obj(x["artifact"]), "url")); m != nil && !strings.EqualFold(m[1], str(def, "repo")) {
			return true
		}
	}
	return false
}

// defKey: the repository or catalog a source definition reads, in lower
// case, as a stick's mgu-copy.json names it.
func defKey(d O) string {
	switch d["type"] {
	case "github":
		return "github:" + strings.ToLower(str(d, "repo"))
	case "https":
		return strings.ToLower(str(d, "url"))
	case "file":
		return "file:" + strings.ToLower(str(d, "path"))
	}
	return str(d, "id")
}

// listedUpTo: the highest version a listing holds of a component, as its
// version or its `highest`; "" when neither is x.y.z.
func listedUpTo(c O) string {
	v := str(c, "version")
	if !isSemver(v) {
		v = ""
	}
	if h := str(c, "highest"); isSemver(h) && v != "" && compareVersions(h, v) > 0 {
		v = h
	}
	return v
}

// recordPublished: what each installed component of a source's listing
// shows its repository published (listedUpTo), kept by repository so a
// copy that goes (a stick taken out) still counts; it only rises. Only the
// repositories of the unit's sources are kept, and a stick counts only as
// the copy of one of them its mgu-copy.json names.
func (u *updater) recordPublished(id string, rt *runtime) {
	if rt.def["type"] == "usb" && !truthy(rt.copyOf) {
		return
	}
	key := u.repoKey(id)
	ours := false
	for _, d := range u.defs() {
		ours = ours || (d["type"] != "usb" && defKey(d) == key)
	}
	if !ours {
		return
	}
	known := obj(u.published[key])
	if known == nil {
		known = O{}
	}
	changed := false
	for _, c := range rt.components {
		if !isID(c["id"]) || u.installedVersion(unitOr(c), str(c, "kind")) == "" {
			continue
		}
		if v := listedUpTo(c); v != "" && (!isSemver(known[str(c, "id")]) || compareVersions(v, str(known, str(c, "id"))) > 0) {
			known[str(c, "id")] = v
			changed = true
		}
	}
	if changed {
		u.published[key] = known
		u.save(filepath.Join(u.conf["state_dir"], "published.json"), toJSONIndent(u.published, 1), true)
	}
}

// publishedUpTo: the highest version of listed id that its repository (key)
// is known to have published: what any listing of it holds now, or held
// when read (recordPublished); "" when none does.
func (u *updater) publishedUpTo(listed, key string) string {
	best := str(obj(u.published[key]), listed)
	if !isSemver(best) {
		best = ""
	}
	raise := func(v string) {
		if isSemver(v) && (best == "" || compareVersions(v, best) > 0) {
			best = v
		}
	}
	for sid, rt := range u.src {
		if u.repoKey(sid) != key {
			continue
		}
		for _, c := range rt.components {
			if str(c, "id") == listed {
				raise(str(c, "version"))
				if compareVersions(str(c, "highest"), str(c, "version")) >= 0 {
					raise(str(c, "highest"))
				}
			}
		}
	}
	return best
}

// installedNeeds: what the installed component of row o requires: an
// installed tool's component.json, else its origin's record, else its listing.
func (u *updater) installedNeeds(o resolvedRow) O {
	if o.entry["kind"] == "tool" {
		if c, err := readJSONObj(filepath.Join(u.conf["tool_root"], unitOr(o.entry), "current", "component.json")); err == nil {
			return cleanRequires(c["requires"], unitOr(o.entry))
		}
	}
	if rec := obj(u.origins[unitOr(o.entry)]); rec != nil && obj(rec["requires"]) != nil {
		return obj(rec["requires"])
	}
	return obj(o.entry["requires"])
}

// goesBack: whether entry, from source, is offered over installed, a
// version above it its repository never published (leftBehind), once
// nothing installed requires it above entry's version.
func (u *updater) goesBack(entry O, source, installed string) bool {
	if u.sharedRecorder(unitOr(entry)) {
		return false
	}
	if truthy(entry["blocked"]) || truthy(entry["unlisted"]) || installed == "" || compareVersions(installed, str(entry, "version")) <= 0 {
		return false
	}
	id, listed := str(entry, "id"), str(entry, "id")
	if truthy(entry["listedId"]) {
		listed = str(entry, "listedId")
	}
	if !leftBehind(entry, installed, obj(u.origins[unitOr(entry)]), u.originOf(source), u.publishedUpTo(listed, u.repoKey(source))) {
		return false
	}
	for _, o := range u.resolved().values() {
		oid := str(o.entry, "id")
		if oid == id || u.installedVersion(oid, str(o.entry, "kind")) == "" {
			continue
		}
		if min := str(u.installedNeeds(o), id); min != "" && compareVersions(min, str(entry, "version")) > 0 {
			return false
		}
	}
	return true
}

func appInstall(raw string) any {
	if m := appInstallRe.FindStringSubmatch(strings.TrimSpace(raw)); m != nil {
		return O{"installUrl": m[1] + "/installations/new"}
	}
	return nil
}

func (u *updater) makeState() O {
	all := u.resolved()
	resolved := all.values()
	var installed []*installedComp
	for _, r := range resolved {
		if c := u.installedOf(str(r.entry, "id"), str(r.entry, "kind"), r.entry["title"] == r.entry["id"]); c != nil {
			installed = append(installed, c)
		}
	}
	rows := plan(resolved, installed)
	for i, row := range rows {
		entry := resolved[i].entry
		unit := str(entry, "installAs")
		if unit == "" {
			unit = str(entry, "id")
		}
		failed := u.applyError(unit)
		if u.sharedRecorder(unit) && !truthy(row["installed"]) {
			failed = nil
		}
		rec := obj(u.origins[unit])
		ours := truthy(row["installed"])
		if !ours && !u.sharedRecorder(unit) {
			if rec != nil {
				ours = rec["source"] == u.originOf(jsStr(resolved[i].source))
			} else {
				ours = row["id"] == unit
			}
		}
		placed := ours && !truthy(row["installed"]) && u.placed(unit, str(entry, "kind"))
		o := obj(u.origins[str(row, "id")])
		if row["status"] == "installed" && truthy(entry["revision"]) && o != nil && o["source"] == row["source"] && truthy(o["commit"]) &&
			o["commit"] != entry["commit"] && !(truthy(entry["content"]) && o["content"] == entry["content"]) {
			row["status"] = "update"
		}
		if row["status"] == "newer" && u.goesBack(entry, jsStr(resolved[i].source), jsStr(row["installed"])) {
			row["status"] = "update"
		}
		var icon any
		if truthy(entry["icon"]) {
			icon = u.iconFile(jsStr(resolved[i].source), entry)
		}
		var ownIcon any
		if truthy(row["installed"]) && entry["kind"] == "app" {
			if f := u.installedIcon(unitOr(entry)); f != "" {
				ownIcon = f
			}
		}
		if row["id"] == appManager && !truthy(row["installed"]) && u.amPresent() {
			row["installed"] = u.appmanager["version"]
		}
		var iconOut any = ownIcon
		if iconOut == nil && icon != nil {
			f := icon.(string)
			if u.once("icon\x00"+f, func() any { return exists(f) }).(bool) {
				iconOut = f
			}
		}
		var from any
		if row["source"] != nil {
			from = u.sourceLabelOf(jsStr(row["source"]))
		}
		var problem any
		if truthy(row["installed"]) {
			if entry["kind"] == "tool" {
				problem = u.once("problem\x00"+unit, func() any { return toolProblem(u.conf, unit) })
			}
			if problem == nil {
				problem = u.repairWhy(unit, ours)
			}
		}
		var repair, needsSetup, nextStart any
		if truthy(row["installed"]) && ours && u.stale[unit] != nil {
			repair = u.stale[unit]["why"]
		}
		if s, ok := u.setup[unit]; truthy(row["installed"]) && ours && ok {
			needsSetup = s
		}
		if ns, ok := u.nextStart[unit]; ours && ok {
			nextStart = ns
		} else if placed {
			nextStart = "install"
		}
		queued, canCancel := false, false
		for _, q := range u.queue {
			queued = queued || q["id"] == row["id"]
			canCancel = canCancel || (q["id"] == row["id"] && cancellable(q))
		}
		// begun with others in one run, while another of them shows as busy
		if u.batch.at(str(row, "id")) != nil {
			queued = u.busy["id"] != row["id"]
		}
		var previous any
		if truthy(row["installed"]) && ours {
			if p := u.undoTo(unit); p != "" {
				previous = p
			}
		}
		requiredAlone := []any{}
		if truthy(row["installed"]) && ours && entry["kind"] == "app" {
			for _, t := range u.requiredAlone(str(row, "id"), all) {
				requiredAlone = append(requiredAlone, t)
			}
		}
		var errv any
		if e, ok := u.errors[str(row, "id")]; ok {
			errv = e
		} else if failed != nil {
			errv = failed["why"]
		} else if v := u.verifyError(unit); v != "" {
			errv = v
		}
		var applyFailed any
		if _, ok := u.errors[str(row, "id")]; !ok && failed != nil {
			applyFailed = failed["op"]
		}
		assign(row, O{"icon": iconOut, "compat": compat(row["mguHmi"], u.unitHmi()), "revision": orNull(entry["revision"]),
			"listedId": orNull(entry["listedId"]), "from": from, "installAs": unit, "blocked": orNull(entry["blocked"]),
			"pendingReboot": placed || (ours && contains(u.pending, unit)), "problem": problem, "repair": repair, "needsSetup": needsSetup,
			"nextStart": nextStart, "queued": queued, "cancellable": canCancel, "previous": previous, "requiredAlone": requiredAlone,
			"tileHidden": truthy(row["installed"]) && ours && entry["kind"] == "app" && contains(strList(u.boot["hidden"]), unit),
			"error":      errv, "applyFailed": applyFailed})
	}
	sources := []any{}
	var sourceStates []O
	for _, d := range u.defs() {
		s := u.sourceState(d)
		sources = append(sources, s)
		sourceStates = append(sourceStates, s)
	}
	tokens := []any{}
	for _, t := range u.tokens.all() {
		used := []any{}
		for _, s := range sourceStates {
			if a := obj(s["auth"]); a != nil && a["token"] == t["id"] {
				used = append(used, s["id"])
			}
		}
		tokens = append(tokens, O{"id": t["id"], "kind": t["kind"], "label": orNull(t["label"]), "login": orNull(t["login"]),
			"addedAt": orNull(t["addedAt"]), "rejected": t["rejected"] == true, "usedBy": used})
	}
	providers := O{}
	allProviders := O{}
	for cap, list := range u.providers {
		l := make([]any, len(list))
		for i, p := range list {
			l[i] = p
		}
		allProviders[cap] = l
		providers[cap] = list[0]
	}
	var checkedAt float64
	checking := u.checking != nil
	for _, s := range sourceStates {
		if c, ok := num(s, "checkedAt"); ok && c > checkedAt {
			checkedAt = c
		}
		checking = checking || s["status"] == "checking"
	}
	var commit any
	if rt := u.src[selfSourceID]; rt != nil {
		commit = orNull(rt.commit)
	}
	var statsState any
	if u.conf["stats_url"] != "" {
		statsState = u.stats.state()
	}
	rowsAny := make([]any, len(rows))
	for i, r := range rows {
		rowsAny[i] = r
	}
	st := O{"type": "state", "updater": O{"version": u.version}, "unit": u.unit, "allProviders": allProviders, "providers": providers,
		"online": readLeaseOnline(u.conf), "uplink": u.uplink, "privacy": u.privacy, "stats": statsState,
		"proxy": proxyState(u.conf["proxy"], u.fetcher.proxyErr()), "mainappGuard": u.guard,
		"catalog": O{"commit": commit, "checkedAt": nilIfZeroF(checkedAt), "checking": checking, "error": u.catalogError()},
		"sources": sources, "tokens": tokens, "signin": u.conf["github_client_id"] != "", "signinApp": appInstall(u.conf["github_app_url"]),
		"login": u.login.state(), "busy": nilO(u.busy), "rebooting": u.rebooting, "rebootError": u.rebootError, "safeMode": u.safeMode,
		"components": rowsAny, "offers": u.offersState(rows)}
	if u.dnsTest != "" {
		st["dnsTest"] = u.dnsTest
	}
	st["capacity"] = capacity(u.conf["state_dir"], u.appUIDs)
	st["web"] = u.web.state()
	st["savedLogs"] = u.savedLogsNow()
	st["logsSave"] = u.logsSaveState
	return st
}

func unitOr(entry O) string {
	if s := str(entry, "installAs"); s != "" {
		return s
	}
	return str(entry, "id")
}

func nilIfZeroF(f float64) any {
	if f == 0 {
		return nil
	}
	return f
}

func (u *updater) catalogError() any {
	if u.sourcesError != "" {
		return "sources.json: " + u.sourcesError
	}
	for _, d := range u.defs() {
		rt := u.src[str(d, "id")]
		if rt != nil && (rt.status == "error" || rt.status == "auth-needed") {
			return sourceLabel(rt.def) + ": " + jsStr(rt.err)
		}
	}
	return nil
}

// proxyState: what the state shows of the proxy setting; never the user name or password.
func proxyState(text string, lastError any) O {
	if text == "" {
		return O{"on": false, "kind": nil, "address": nil, "auth": false, "error": nil}
	}
	p, err := parseProxy(text)
	if err != nil {
		return O{"on": true, "kind": nil, "address": nil, "auth": false, "error": "proxy setting: " + err.Error()}
	}
	return O{"on": true, "kind": p.Kind, "address": p.Label, "auth": p.User != "" || p.Pass != "", "error": orNull(lastError)}
}
