package main

// Reading the sources, their icons, the deploy tool's and app-privacy's
// answers, and what the updater does with them on its own: repairs, lost
// apps put back, and taking over from IterioDev's App Manager.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"
)

// freshTokens: tokens that have run out get new ones from their refresh
// tokens; one renewal at a time serves every source read meanwhile. Locked.
func (u *updater) freshTokens() {
	if u.renewing == nil {
		var due []O
		for _, t := range u.tokens.all() {
			if e, ok := num(t, "expiresAt"); ok && e != 0 && e <= nowMs()+60000 && truthy(t["refreshToken"]) {
				due = append(due, cloneO(t))
			}
		}
		f := newFuture()
		u.renewing = f
		go u.locked(func() {
			defer u.recovered("token renewal", func(string) { u.renewing = nil; f.resolve() })
			for _, t := range due {
				var token string
				var meta O
				u.unlocked(func() { token, meta = u.login.refresh(t) })
				if token != "" {
					if err := u.tokens.setText(str(t, "id"), token, merged(meta, O{"rejected": false})); err != nil {
						u.log(fmt.Sprintf("token %s: not renewed: %s", str(t, "id"), err.Error()))
					} else {
						u.log(fmt.Sprintf("token %s: renewed", str(t, "id")))
					}
				}
			}
			u.renewing = nil
			f.resolve()
		})
	}
	u.await(u.renewing)
}

// candidates: the tokens to read a GitHub source with, in order (nil: none).
func (u *updater) candidates(tokenID any, public bool) []any {
	var ids []string
	for _, t := range u.tokens.all() {
		ids = append(ids, str(t, "id"))
	}
	var order []string
	if s, ok := tokenID.(string); ok && contains(ids, s) {
		order = append(order, s)
	}
	for _, id := range ids {
		if id != tokenID {
			order = append(order, id)
		}
	}
	var good, rejected []any
	for _, id := range order {
		if u.tokens.get(id)["rejected"] == true {
			rejected = append(rejected, id)
		} else {
			good = append(good, id)
		}
	}
	if public {
		return append(append(good, nil), rejected...)
	}
	return append(append(good, rejected...), nil)
}

// readSource: a source's listing; a GitHub source is read with each
// candidate token in turn until one reaches the repo. Locked; unlocks to read.
func (u *updater) readSource(rt *runtime) (*listing, error) {
	if rt.def["type"] != "github" {
		var l *listing
		var err error
		u.unlocked(func() { l, err = rt.reader.catalog(nil) })
		return l, err
	}
	cands := u.candidates(rt.tokenID, rt.public)
	requests := 0
	origin := u.originOf(str(rt.def, "id"))
	need := false
	for _, k := range sortedKeys(u.origins) {
		o := obj(u.origins[k])
		if o["source"] == origin && truthy(o["commit"]) {
			need = true
		}
	}
	m := rt.memo
	for i := 0; i < len(cands); i++ {
		text := ""
		if s, ok := cands[i].(string); ok {
			text = u.tokens.text(s)
		}
		ctx := *u.ctx
		ctx.tokenFor = func(string) string { return text }
		ctx.needContent = func() bool { return need }
		ctx.reuse = func(key string) *listing {
			if m != nil && m.key == key {
				return m.cat.clone()
			}
			return nil
		}
		r := newGithubReader(rt.def, &ctx)
		var l *listing
		var err error
		u.unlocked(func() { l, err = r.catalog(nil) })
		if err == nil {
			u.setTokenID(rt, cands[i])
			rt.public = l.Public
			l.apiRequests, l.hasAPI = requests+r.apiRequests(), true
			return l, nil
		}
		requests += r.apiRequests()
		fe := asFetchErr(err)
		if fe.auth && i+1 < len(cands) {
			continue
		}
		if fe.auth {
			u.setTokenID(rt, nil)
		}
		return nil, &apiErr{err: err, requests: requests}
	}
	return nil, errors.New("no candidates")
}

// apiErr: a failed read, with the GitHub API requests it made.
type apiErr struct {
	err      error
	requests int
}

func (e *apiErr) Error() string { return e.err.Error() }
func (e *apiErr) Unwrap() error { return e.err }

func (u *updater) codesKey(def O) string {
	if def["type"] != "https" {
		return ""
	}
	return strings.Join(u.codeTexts(str(def, "id")), "\n")
}

type readWith struct {
	cat   *listing
	codes string
}

// checkSource: reads one source; a source that cannot be read keeps what
// it listed last. Locked; returns what to wait for.
func (u *updater) checkSource(id string, read *readWith) *future {
	rt := u.src[id]
	if rt == nil {
		return resolvedFuture()
	}
	if rt.checking != nil {
		if read == nil {
			return rt.checking
		}
		f := newFuture()
		w := rt.checking
		go u.locked(func() {
			defer u.recovered("source "+id, func(string) { f.resolve() })
			u.await(w)
			u.await(u.checkSource(id, read))
			f.resolve()
		})
		return f
	}
	if rt.reader.isNetwork() && !readLeaseOnline(u.conf) {
		rt.status = "offline"
		rt.answered = false
		u.changed()
		return resolvedFuture()
	}
	rt.status = "checking"
	u.changed()
	f := newFuture()
	rt.checking = f
	go u.locked(func() {
		defer u.recovered("source "+id, func(why string) {
			rt.checking, rt.status, rt.failed, rt.err = nil, "error", true, why
			u.changed()
			f.resolve()
		})
		u.freshTokens()
		used := u.codesKey(rt.def)
		var cat *listing
		var err error
		if read != nil && read.codes == used {
			cat = read.cat
		} else {
			// what the source holds is untrusted: a fault reading it is a failed read
			err = safeCall("source "+id, func() error {
				var e error
				cat, e = u.readSource(rt)
				return e
			})
		}
		if u.src[id] != rt {
			// removed, or its address changed, while it was read
			rt.checking = nil
			f.resolve()
			return
		}
		if err == nil {
			u.sourceRead(id, rt, cat, used)
		} else {
			fe := asFetchErr(err)
			if fe.auth {
				rt.status = "auth-needed"
			} else {
				rt.status = "error"
			}
			rt.failed = true
			rt.err = err.Error()
			rt.answered = fe.status != 0 || fe.auth
			extra := ""
			var ae *apiErr
			if errors.As(err, &ae) && rt.def["type"] == "github" {
				extra = fmt.Sprintf("; %d GitHub API requests", ae.requests)
			}
			u.log(fmt.Sprintf("source %s: %s: %s%s", id, rt.status, err.Error(), extra))
		}
		rt.checking = nil
		u.changed()
		if rt.tokensChanged {
			rt.tokensChanged = false
			tid, _ := rt.tokenID.(string)
			if rt.status == "auth-needed" || (tid != "" && u.tokens.get(tid) == nil) {
				if tid != "" && u.tokens.get(tid) == nil {
					u.setTokenID(rt, nil)
				}
				u.checkSource(id, nil)
			}
		}
		if u.src[id] == rt && u.codesKey(rt.def) != used {
			u.await(u.checkSource(id, nil))
		}
		f.resolve()
	})
	return f
}

// sourceRead: what a read of a source gave, kept. Locked.
func (u *updater) sourceRead(id string, rt *runtime, cat *listing, used string) {
	rt.components = cat.Components
	rt.mode = cat.Mode
	if truthy(cat.Channel) {
		rt.channel = cat.Channel
	}
	rt.commit = orNull(cat.Commit)
	rt.offers = cat.Offers
	if rt.offers == nil {
		rt.offers = []O{}
	}
	rt.codeAnswers = u.answersByID(rt.def, cat.Codes, used, rt.codeAnswers)
	rt.copyOf = nil
	if s, ok := cat.CopyOf.(string); ok {
		rt.copyOf = s
	}
	rt.memo = nil
	if cat.MemoKey != "" {
		rt.memo = &memo{key: cat.MemoKey, cat: cat.clone()}
	}
	rt.status = "ok"
	rt.err = nil
	if len(cat.Skipped) > 0 {
		rt.err = "left out: " + strings.Join(cat.Skipped, "; ")
	}
	rt.checkedAt = nowMs()
	rt.answered, rt.failed = true, false
	if rt.def["type"] != "usb" {
		listingText := func(at any) string {
			var m any
			if rt.memo != nil {
				m = O{"key": rt.memo.key, "skipped": orSkips(cat.Skipped), "version": u.version}
			}
			return toJSON(O{"mode": rt.mode, "channel": rt.channel, "commit": rt.commit, "components": rt.components, "offers": rt.offers,
				"codes": nilO(rt.codeAnswers), "checkedAt": at, "token": rt.tokenID, "public": rt.public, "memo": m, "from": defKey(rt.def)})
		}
		var was any
		prevText := ""
		if b, err := os.ReadFile(u.cacheFile(id)); err == nil {
			prevText = string(b)
			if v, err := parseJSON(b); err == nil {
				was = obj(v)["checkedAt"]
			}
		}
		if err := mkdirp(filepath.Dir(u.cacheFile(id)), 0o700); err != nil {
			u.log(fmt.Sprintf("source %s: listing not kept: %s", id, err.Error()))
		} else {
			if !truthy(was) || prevText != listingText(was) {
				u.save(u.cacheFile(id), listingText(rt.checkedAt), false)
			}
			u.save(u.checkedFile(id), fmt.Sprintf("%s\n", jsNum(rt.checkedAt.(float64))), false)
		}
	}
	var what []string
	for _, c := range cat.Components {
		what = append(what, str(c, "id")+"@"+str(c, "version"))
	}
	listed := strings.Join(what, " ")
	if listed == "" {
		listed = "nothing"
	}
	ch, tok, commit, errText, api := "", "", "", "", ""
	if truthy(rt.channel) {
		ch = fmt.Sprintf(" (%s)", jsStr(rt.channel))
	}
	if truthy(rt.tokenID) {
		tok = " with token " + jsStr(rt.tokenID)
	}
	if c, ok := rt.commit.(string); ok && c != "" {
		commit = " " + c[:min(7, len(c))]
	}
	if rt.err != nil {
		errText = "; " + jsStr(rt.err)
	}
	if cat.hasAPI {
		api = fmt.Sprintf("; %d GitHub API requests", cat.apiRequests)
	}
	u.log(fmt.Sprintf("source %s%s%s: %s%s, %s%s%s", id, ch, tok, jsStr(rt.mode), commit, listed, errText, api))
	u.fetchIcons(rt)
	u.recordRequires(id, rt)
	u.recordPublished(id, rt)
	u.recordContents(id, rt)
	u.prepareAhead()
}

// answersByID: a source's answers to its codes, by code id; nil when it answers none.
func (u *updater) answersByID(def O, codes O, used string, before O) O {
	if def["type"] != "https" || codes == nil {
		return nil
	}
	sent := strings.Split(used, "\n")
	out := O{}
	for _, c := range u.codes.of(str(def, "id")) {
		var a any
		if contains(sent, c.Code) {
			a = codeAnswer(codes, c.Code)
		} else if before != nil {
			a = before[c.ID]
		}
		if a != nil {
			out[c.ID] = a
		}
	}
	return out
}

// recordRequires: what each component installed from this source requires, recorded in its origin.
func (u *updater) recordRequires(id string, rt *runtime) {
	origin := u.originOf(id)
	changed := false
	for _, c := range rt.components {
		unit := jsStr(u.aliases[origin+":"+str(c, "id")])
		if !truthy(u.aliases[origin+":"+str(c, "id")]) {
			unit = str(c, "id")
		}
		o := obj(u.origins[unit])
		if o != nil && o["source"] == origin && !truthy(o["requires"]) && u.installedVersion(unit, str(c, "kind")) == str(c, "version") {
			r := c["requires"]
			if !truthy(r) {
				r = O{}
			}
			o["requires"] = r
			changed = true
		}
	}
	if changed {
		u.saveOrigins()
	}
}

// recordContents: the content of each component installed from this source's branch at a commit whose content its origin does not record.
func (u *updater) recordContents(id string, rt *runtime) {
	origin := u.originOf(id)
	type todo struct {
		c, o O
	}
	var list []todo
	for _, c := range rt.components {
		if c["contentSpec"] == nil || !truthy(c["content"]) {
			continue
		}
		key := str(c, "id")
		if a := u.aliases[origin+":"+key]; truthy(a) {
			key = jsStr(a)
		}
		o := obj(u.origins[key])
		if o != nil && o["source"] == origin && truthy(o["commit"]) && !truthy(o["content"]) {
			list = append(list, todo{c, o})
		}
	}
	if len(list) == 0 {
		return
	}
	gr, isGH := rt.reader.(*githubReader)
	trees := map[string]*gitTree{}
	treeErrs := map[string]error{}
	for _, t := range list {
		var content string
		commit := jsStr(t.o["commit"])
		if commit == jsStr(t.c["commit"]) {
			content = jsStr(t.c["content"])
		} else {
			if !isGH {
				continue
			}
			tree, ok := trees[commit]
			terr := treeErrs[commit]
			if !ok && terr == nil {
				u.unlocked(func() { tree, terr = gr.treeAt(commit) })
				trees[commit], treeErrs[commit] = tree, terr
			}
			if terr != nil {
				fe := asFetchErr(terr)
				if fe.status == 404 || fe.status == 422 || fe.permanent {
					content = "-"
				} else {
					u.log(fmt.Sprintf("source %s: %s at %s: no content: %s", id, str(t.c, "id"), commit[:min(7, len(commit))], terr.Error()))
					continue
				}
			} else {
				content = contentThen(tree, obj(t.c["contentSpec"]))
			}
		}
		t.o["content"] = content
		u.saveOrigins()
	}
}

// iconFile: where an entry's icon is kept.
func (u *updater) iconFile(source string, entry O) string {
	icon := obj(entry["icon"])
	key := str(icon, "sha256")
	if key == "" {
		listed := str(entry, "listedId")
		if listed == "" {
			listed = str(entry, "id")
		}
		key = sha256hex([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%s", source, listed, str(entry, "version"), str(icon, "ref"))))
	}
	return filepath.Join(u.conf["state_dir"], "icons", key+".png")
}

func (u *updater) iconFailureKey(source string, entry O) string {
	icon := obj(entry["icon"])
	listed := str(entry, "listedId")
	if listed == "" {
		listed = str(entry, "id")
	}
	return sha256hex([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%s", source, listed, str(entry, "version"), str(icon, "ref"), str(icon, "sha256"))))
}

func keepIcon(file string, b []byte) error {
	if err := mkdirp(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	if err := checkSpace(filepath.Dir(file), int64(len(b)), 1); err != nil {
		return err
	}
	defer os.Remove(file + ".tmp")
	if err := os.WriteFile(file+".tmp", b, 0o644); err != nil {
		return err
	}
	if err := os.Chmod(file+".tmp", 0o644); err != nil {
		return err
	}
	return os.Rename(file+".tmp", file)
}

// fetchIcons: the icons a source's components name that are not kept yet, in the background. Locked.
func (u *updater) fetchIcons(rt *runtime) *future {
	if rt.icons != nil {
		rt.iconsAgain = true
		return rt.icons
	}
	failed := u.iconFailures()
	due := func(c O) bool {
		f := obj(failed[u.iconFailureKey(str(rt.def, "id"), c)])
		at, _ := num(f, "at")
		return !exists(u.iconFile(str(rt.def, "id"), c)) && !(f != nil && (truthy(f["missing"]) || at > nowMs()-86400000))
	}
	var todo []O
	for _, c := range append(append([]O(nil), rt.components...), rt.offers...) {
		if truthy(c["icon"]) && due(c) {
			todo = append(todo, c)
		}
	}
	if len(todo) == 0 {
		return resolvedFuture()
	}
	rt.iconsAgain = false
	f := newFuture()
	rt.icons = f
	reader := rt.reader
	sid := str(rt.def, "id")
	go func() {
		defer logPanic("icons of " + sid)
		type outcome struct {
			c       O
			b       []byte
			err     error
			missing bool
		}
		res := make([]outcome, len(todo))
		for i, c := range todo {
			res[i] = outcome{c: c, err: errors.New("not read")}
		}
		// each icon's outcome in res; a fault reading one fails that one, the others are read
		_ = mapLimit(len(todo), iconParallel, func(i int) error {
			c := todo[i]
			var b []byte
			err := safeCall("icon of "+str(c, "id"), func() error {
				var e error
				b, e = reader.icon(c)
				return e
			})
			missing := false
			if err == nil {
				if !isIcon(b) {
					err, missing = fmt.Errorf("not a PNG of at most %d bytes", iconBytes), true
				} else if s := str(obj(c["icon"]), "sha256"); s != "" && sha256hex(b) != s {
					err, missing = errors.New("does not match its sha256"), true
				}
			} else {
				fe := asFetchErr(err)
				missing = fe.missing || fe.tooBig || fe.status == 404 || fe.code == "ENOENT" || isNotExist(err)
			}
			res[i] = outcome{c, b, err, missing}
			return nil
		})
		u.locked(func() {
			defer u.recovered("icons of "+sid, func(string) { rt.icons = nil; f.resolve() })
			anyFetched, anyFailed := false, false
			for _, o := range res {
				if o.err == nil {
					if err := keepIcon(u.iconFile(sid, o.c), o.b); err == nil {
						anyFetched = true
						continue
					} else {
						o.err = err
					}
				}
				failed[u.iconFailureKey(sid, o.c)] = O{"at": nowMs(), "missing": o.missing}
				anyFailed = true
				u.log(fmt.Sprintf("source %s: icon of %s: %s", sid, str(o.c, "id"), o.err.Error()))
			}
			if anyFailed {
				u.saveIconFailures()
			}
			if anyFetched {
				u.changed()
			}
			again := rt.iconsAgain
			rt.icons = nil
			rt.iconsAgain = false
			if again {
				g := u.fetchIcons(rt)
				go func() { <-g.done; f.resolve() }()
				return
			}
			f.resolve()
		})
	}()
	return f
}

func (u *updater) iconFailures() O {
	if u.iconFailed == nil {
		if o, err := readJSONObj(filepath.Join(u.conf["state_dir"], "icon-failures.json")); err == nil {
			u.iconFailed = o
		} else {
			u.iconFailed = O{}
		}
	}
	return u.iconFailed
}

func (u *updater) saveIconFailures() {
	_ = mkdirp(u.conf["state_dir"], 0o755) // the write below says why it fails
	if err := writeAtomic(filepath.Join(u.conf["state_dir"], "icon-failures.json"), toJSON(u.iconFailures())); err != nil {
		u.log("icon-failures.json: " + err.Error())
	}
}

// installedIcon: the icon an installed app's package shows on the car's app list, kept for the Store; "" without one.
func (u *updater) installedIcon(id string) string {
	if u.appIcons == nil {
		u.appIcons = map[string]*appIcon{}
	}
	home, err := appHome(u.conf, id)
	if err != nil {
		delete(u.appIcons, id)
		return ""
	}
	inside := func(rel string) (string, error) { return safePath(home, "rhmiData/"+rel) }
	stamp := func(f string) (string, error) {
		st, err := os.Lstat(f)
		if err != nil {
			return "", err
		}
		return fmt.Sprintf("%d:%d:%d", st.Size(), fileMs(st.ModTime()), st.Sys().(*syscall.Stat_t).Ino), nil
	}
	app, err := inside("application.json")
	if err != nil {
		delete(u.appIcons, id)
		return ""
	}
	as, err := stamp(app)
	if err != nil {
		delete(u.appIcons, id)
		return ""
	}
	appStamp := app + ":" + as
	if k := u.appIcons[id]; k != nil && k.app == appStamp {
		fresh := k.ref == ""
		if !fresh {
			if s, err := stamp(k.ref); err == nil && k.from == k.ref+":"+s {
				fresh = true
			}
		}
		if fresh && (k.file == "" || exists(k.file)) {
			return k.file
		}
	}
	v, err := readAppJSON(app)
	if err != nil {
		delete(u.appIcons, id)
		return ""
	}
	ref := ""
	for _, r := range entryIcons(obj(obj(v)["application"]), "") {
		f, err := inside(r)
		if err != nil {
			continue
		}
		if st, err := os.Lstat(f); err == nil && st.Mode().IsRegular() {
			ref = f
			break
		}
	}
	from := ""
	var b []byte
	if ref != "" {
		s, _ := stamp(ref)
		from = ref + ":" + s
		b, _ = readSmall(ref, iconBytes)
	}
	file := ""
	if b != nil && isIcon(b) {
		file = filepath.Join(u.conf["state_dir"], "icons", sha256hex(b)+".png")
		if !exists(file) {
			if err := keepIcon(file, b); err != nil {
				u.log(fmt.Sprintf("icon of %s not kept: %s", id, err.Error()))
				file = ""
			}
		}
	}
	u.appIcons[id] = &appIcon{app: appStamp, ref: ref, from: from, file: file}
	return file
}

// pruneIcons: the kept icons no source's components name and no installed app shows.
func (u *updater) pruneIcons() {
	dir := filepath.Join(u.conf["state_dir"], "icons")
	for id := range u.appIcons {
		if installedApp(u.conf, id, false) == nil {
			delete(u.appIcons, id)
		}
	}
	var keep, keys []string
	for _, k := range u.appIcons {
		if k.file != "" {
			keep = append(keep, filepath.Base(k.file))
		}
	}
	for _, d := range u.defs() {
		rt := u.src[str(d, "id")]
		if rt == nil {
			continue
		}
		for _, c := range append(append([]O(nil), rt.components...), rt.offers...) {
			if truthy(c["icon"]) {
				keep = append(keep, filepath.Base(u.iconFile(str(d, "id"), c)))
				keys = append(keys, u.iconFailureKey(str(d, "id"), c))
			}
		}
	}
	for _, n := range listDir(dir) {
		if !contains(keep, n) {
			os.Remove(filepath.Join(dir, n))
		}
	}
	failed := u.iconFailures()
	gone := false
	for k := range failed {
		if !contains(keys, k) {
			delete(failed, k)
			gone = true
		}
	}
	if gone {
		u.saveIconFailures()
	}
}

// scanUsb: the USB media mounted now; true when the list changed (new ones are read).
func (u *updater) scanUsb() bool {
	roots := strings.FieldsFunc(confOr(u.conf, "usb_roots", "/media"), func(r rune) bool { return r == ' ' || r == ',' || r == '\t' || r == '\n' })
	var found []O
	for _, x := range usbSources(confOr(u.conf, "mounts", "/proc/mounts"), roots) {
		s := O{"id": x["id"], "type": "usb", "label": x["label"], "root": x["root"]}
		if truthy(x["loose"]) {
			s["loose"] = true
		}
		found = append(found, s)
	}
	key := func(l []O) string {
		var parts []string
		for _, s := range l {
			parts = append(parts, fmt.Sprintf("%s\x00%s\x00%v", str(s, "id"), str(s, "root"), truthy(s["loose"])))
		}
		return strings.Join(parts, "\n")
	}
	if key(found) == key(u.usb) {
		return false
	}
	for _, s := range u.usb {
		delete(u.src, str(s, "id"))
	}
	u.usb = found
	for _, s := range found {
		u.addRuntime(s)
		u.log(fmt.Sprintf("usb: %s at %s", str(s, "id"), str(s, "root")))
		u.checkSource(str(s, "id"), nil)
	}
	u.prepareAhead()
	u.changed()
	return true
}

// check: every source read. auto: one the updater starts itself; force:
// the deploy tool and app-privacy asked again; light (the Store opening):
// the sources only, with the deploy tool's last word once this run has had
// one. Locked; returns what to wait for.
func (u *updater) check(auto, force, light bool) *future {
	if u.stub.check != nil {
		u.stub.check(auto, force, light)
		return nil
	}
	u.checkForced = u.checkForced || force
	u.checkAsked = u.checkAsked || (!auto && !light)
	u.checkFull = u.checkFull || !light
	if u.checking != nil {
		return u.checking
	}
	u.changed()
	u.rebootError = nil
	f := newFuture()
	u.checking = f
	go u.locked(func() {
		defer u.recovered("check", func(string) { u.checking = nil; u.changed(); f.resolve() })
		u.checkUids()
		u.scanUsb()
		u.scanTokens()
		go u.locked(func() { u.validateTokens(nil) })
		var waits []*future
		for _, d := range u.defs() {
			waits = append(waits, u.checkSource(str(d, "id"), nil))
		}
		for _, w := range waits {
			u.await(w)
		}
		u.pruneIcons()
		forced, asked, full := u.checkForced, u.checkAsked, u.checkFull
		u.checkForced, u.checkAsked, u.checkFull = false, false, false
		switch {
		case forced || asked:
			u.refresh(forced)
		case (full || u.refreshedAt == 0) && nowMs()-u.refreshedAt >= refreshFreshMs:
			if u.bootRefresh_ != nil {
				u.await(u.bootRefresh_)
			} else {
				u.refresh(false)
			}
		default:
			u.takeOver()
			u.repairLost()
		}
		u.checking = nil
		u.repairStale()
		u.changed()
		u.ping()
		f.resolve()
	})
	return f
}

// requirementMet: dep at least min is installed, or dep provides a capability another installed tool provides.
func (u *updater) requirementMet(dep, min string) bool {
	if have := u.installedVersion(dep, ""); have != "" && compareVersions(have, min) >= 0 {
		return true
	}
	r, ok := u.resolved().get(dep)
	if !ok {
		return false
	}
	cap := str(r.entry, "mguProvides")
	if cap == "" {
		return false
	}
	for _, p := range u.providerIDs(cap) {
		if p != dep {
			return true
		}
	}
	return false
}

// findRequirement: the row of dep at least min: of source first, else of any source in order.
func (u *updater) findRequirement(dep, min, source string) *resolvedRow {
	installed := u.installedOf(dep, "", false) != nil
	var rows []resolvedRow
	for _, r := range u.resolved().values() {
		match := str(r.entry, "id") == dep
		if !installed {
			match = unitOr(r.entry) == dep
		}
		if match && !truthy(r.entry["unlisted"]) && !truthy(r.entry["blocked"]) && u.src[jsStr(r.source)] != nil &&
			compareVersions(str(r.entry, "version"), min) >= 0 {
			rows = append(rows, r)
		}
	}
	order := []string{source}
	for _, d := range u.defs() {
		order = append(order, str(d, "id"))
	}
	for _, id := range order {
		for _, r := range rows {
			if r.source == id {
				rr := r
				return &rr
			}
		}
	}
	return nil
}

type planStep struct {
	id, source, listed, unit string
}

// installPlan: what installing r takes, requirements first.
func (u *updater) installPlan(r resolvedRow, chain []string) ([]planStep, error) {
	var steps []planStep
	req := obj(r.entry["requires"])
	for _, dep := range sortedKeys(req) {
		min := jsStr(req[dep])
		if contains(chain, dep) {
			return nil, fmt.Errorf("%s and %s require each other", str(r.entry, "id"), dep)
		}
		if u.requirementMet(dep, min) {
			continue
		}
		if u.sharedRecorder(dep) && !u.localRecorder() {
			return nil, fmt.Errorf("install IterioDev Drive Recorder first")
		}
		found := u.findRequirement(dep, min, jsStr(r.source))
		if found == nil {
			return nil, fmt.Errorf("needs %s %s or newer, which no source has", dep, min)
		}
		if bad := u.incompatible(found.entry); bad != "" {
			return nil, fmt.Errorf("needs %s, but %s", dep, bad)
		}
		sub, err := u.installPlan(*found, append(append([]string(nil), chain...), str(r.entry, "id")))
		if err != nil {
			return nil, err
		}
		for _, s := range sub {
			dup := false
			for _, x := range steps {
				dup = dup || x.id == s.id
			}
			if !dup {
				steps = append(steps, s)
			}
		}
	}
	return append(steps, planStep{id: str(r.entry, "id"), source: jsStr(r.source), listed: str(r.entry, "listedId"), unit: str(r.entry, "installAs")}), nil
}

// answers: the deploy tool's status and app-privacy's check, each kept
// while what it rests on holds. Locked; unlocks to ask.
func (u *updater) answers(force bool) (O, *privacyAnswer) {
	key := bootID(u.conf) + "\x00" + mainappProcess(u.conf)
	holds := func(k *keptAnswer) bool {
		if force || k == nil || k.key != key || nowMs() >= k.until {
			return false
		}
		for p, s := range k.inputs {
			if inputStamp(p) != s {
				return false
			}
		}
		return true
	}
	var status O
	var privacy *privacyAnswer
	statusKept := holds(u.answersKept.status)
	privacyKept := holds(u.answersKept.privacy)
	if statusKept {
		status, _ = u.answersKept.status.answer.(O)
	}
	if privacyKept {
		privacy, _ = u.answersKept.privacy.answer.(*privacyAnswer)
	}
	tool := u.conf["privacy_tool"]
	since := nowMs() - 1000
	conf := u.conf // read while the lock is out (a conf map is never changed)
	u.unlocked(func() {
		done := make(chan struct{}, 2)
		if !statusKept {
			go func() {
				defer func() { done <- struct{}{} }()
				defer logPanic("deploy status")
				status = deployStatus(conf)
			}()
		} else {
			done <- struct{}{}
		}
		if !privacyKept {
			go func() {
				defer func() { done <- struct{}{} }()
				defer logPanic("app-privacy check")
				privacy = privacyState(conf)
			}()
		} else {
			done <- struct{}{}
		}
		<-done
		<-done
	})
	if !statusKept {
		u.answersKept.status = nil
		if in := obj(status["inputs"]); status != nil && in != nil {
			inputs := map[string]string{}
			for p, s := range in {
				inputs[p] = jsStr(s)
			}
			until := 1e300
			if n, ok := num(status, "inputs_until"); ok {
				until = n
			}
			u.answersKept.status = &keptAnswer{key: key, answer: status, inputs: inputs, until: until}
		}
	}
	if !privacyKept {
		u.answersKept.privacy = nil
		if privacy != nil && privacy.files != nil {
			files := append([]string{tool}, privacy.files...)
			settled := true
			for _, f := range files {
				st, err := os.Stat(f)
				if err != nil || float64(ctimeMs(st)) >= since {
					settled = false
				}
			}
			if settled {
				inputs := map[string]string{}
				for _, f := range files {
					inputs[f] = inputStamp(f)
				}
				u.answersKept.privacy = &keptAnswer{key: key, answer: privacy, inputs: inputs, until: 1e300}
			}
		}
	}
	return status, privacy
}

func ctimeMs(st os.FileInfo) int64 {
	return ctimeOf(st.Sys().(*syscall.Stat_t))
}

// refresh: what only the unit's tools can tell. Locked; unlocks to ask.
func (u *updater) refresh(force bool) {
	if u.stub.refresh != nil {
		u.stub.refresh(force)
		return
	}
	st, checked := u.answers(force)
	var privacy any
	u.privacyCheck = nil
	if checked != nil {
		privacy = checked.state
		if privacy != "patched" && startsWith(st, "app-privacy") {
			privacy = nil // in effect from the next start, which its row says
		}
		u.privacyCheck = checked.check
	}
	u.refreshedAt = 0
	if st != nil {
		u.refreshedAt = nowMs()
	}
	u.pending = pendingOf(st)
	u.nextStart = nextStartOf(st)
	if st != nil {
		u.lastApply = lastApplyOf(st)
		u.previous = previousOf(st)
		u.lastVerify = lastVerifyOf(st)
		u.reportStartFailures(st)
		u.unit = unitOf(st)
		u.recorder = str(st, "recorder")
		u.canBatch = canBatch(st)
		u.providers = providersOf(st)
		u.appmanager = obj(st["appmanager"])
		u.appUIDs = st["app_uids"]
		u.idrive7 = nil
		if a, ok := obj(st["idrive7"])["apps"].([]any); ok {
			u.idrive7 = a
		}
		u.stale = staleOf(st)
		u.setup = setupOf(st)
		u.own = ownInstalled(u.conf, st)
		u.stores = declaredStores(u.conf, u.own)
		u.lost = lostOf(st)
		u.fallbackLost = obj(st["fallback"])["lost"] == true
		if u.sharedRecorder(recorderID) {
			u.lost = slices.DeleteFunc(u.lost, func(a O) bool { return a["id"] == recorderID })
			if !u.localRecorder() {
				u.own = slices.DeleteFunc(u.own, func(id string) bool { return id == recorderID })
			}
		}
		u.guard = nil
		if g, ok := st["mainapp_guard"].(string); ok && g != "" {
			u.guard = g
		}
		u.safeMode = safeModeOf(st)
		u.lastBounceAt = nil
		if b, ok := st["last_bounce_at"].(float64); ok {
			u.lastBounceAt = b
		}
		u.ownApps, u.tilesHidden = nil, nil
		for _, x := range arr(st["components"]) {
			c := obj(x)
			if c != nil && c["kind"] == "app" && contains(u.own, str(c, "id")) {
				u.ownApps = append(u.ownApps, str(c, "id"))
				if c["tile_visible"] == false && c["tile_withheld"] != true {
					u.tilesHidden = append(u.tilesHidden, str(c, "id"))
				}
			}
		}
		u.lostCheckedStamp = ""
	}
	u.privacy = privacy
	u.takeOver()
	u.repairLost()
	u.relistLost()
}

// bootRefreshStart: the deploy tool's and app-privacy's first answers of
// this run, once the head unit has been up bootSettledS. Locked.
func (u *updater) bootRefreshStart() {
	wait := 0.0
	if up, ok := uptimeS(u.conf); ok && up < bootSettledS {
		wait = (bootSettledS - up) * 1000
	}
	run := func() {
		if u.refreshedAt == 0 {
			f := newFuture()
			u.bootRefresh_ = f
			go u.locked(func() {
				defer u.recovered("first refresh", func(string) { u.bootRefresh_ = nil; f.resolve() })
				u.refresh(false)
				u.bootRefresh_ = nil
				u.changed()
				f.resolve()
			})
		}
	}
	if wait > 0 {
		u.after(time.Duration(wait)*time.Millisecond, run)
	} else {
		run()
	}
}

func (u *updater) saveBoot() {
	u.save(filepath.Join(u.conf["state_dir"], "boot.json"), toJSON(u.boot), false)
}

func (u *updater) noteHiddenTiles(bounceBefore any) {
	hidden := strList(u.boot["hidden"])
	var add []string
	for _, id := range u.tilesHidden {
		if !contains(hidden, id) {
			add = append(add, id)
		}
	}
	if !truthy(u.lastBounceAt) || u.lastBounceAt == bounceBefore || len(add) == 0 {
		return
	}
	u.log(fmt.Sprintf("tile not showing after the app manager's restart: %s; shows after the next start", strings.Join(add, ", ")))
	h := arr(u.boot["hidden"])
	for _, a := range add {
		h = append(h, a)
	}
	u.boot["hidden"] = h
	u.saveBoot()
}

func (u *updater) asked(id string) bool {
	if u.busy != nil && u.busy["id"] == id || u.batch.at(id) != nil {
		return true
	}
	for _, q := range u.queue {
		if q["id"] == id {
			return true
		}
	}
	return false
}

// repairLost: apps of ours MainApp's registry lost each installed again from their kept package, once per start. Locked.
func (u *updater) repairLost() {
	if u.guard != nil || len(u.lost) == 0 || !mainappReady(u.conf) {
		return
	}
	restored := strList(u.boot["restored"])
	var todo []O
	for _, l := range u.lost {
		if !contains(restored, str(l, "id")) && !u.asked(str(l, "id")) {
			todo = append(todo, l)
		}
	}
	sort.SliceStable(todo, func(i, j int) bool {
		return todo[i]["id"] == u.conf["store_app"] && todo[j]["id"] != u.conf["store_app"]
	})
	if len(todo) == 0 {
		return
	}
	r := arr(u.boot["restored"])
	for _, l := range todo {
		r = append(r, l["id"])
	}
	u.boot["restored"] = r
	u.saveBoot()
	for _, l := range todo {
		u.log(fmt.Sprintf("%s: not registered any more; installed again from its kept package (%s)", str(l, "id"), str(l, "version")))
		u.enqueue(O{"op": "restore", "id": l["id"], "version": l["version"], "package": l["package"]})
	}
	u.changed()
	if u.busy == nil {
		u.next()
	}
}

// relistLost: the provisioning fallback, without which none of our apps has a tile, turned on again where it is lost (iDrive 7), once per start. Locked.
func (u *updater) relistLost() {
	if !u.fallbackLost || u.guard != nil || truthy(u.boot["relisted"]) || !mainappReady(u.conf) || u.asked(relistID) {
		return
	}
	u.log("our apps' tiles are hidden, the provisioning fallback is off: listed again")
	u.enqueue(O{"op": "relist", "id": relistID})
	u.changed()
	if u.busy == nil {
		u.next()
	}
}

// watchLost: our installed apps looked at between checks. Locked.
func (u *updater) watchLost() {
	if u.watchingLost {
		return
	}
	ready := mainappReady(u.conf)
	cameUp := ready && u.mainappWasReady != nil && !*u.mainappWasReady
	restored := strList(u.boot["restored"])
	waiting := false
	for _, l := range u.lost {
		waiting = waiting || (ready && !contains(restored, str(l, "id")))
	}
	u.mainappWasReady = &ready
	missingOwn := false
	if !cameUp && !waiting && len(u.ownApps) > 0 {
		stamp := u.installedStamp()
		if stamp != u.lostCheckedStamp {
			for _, id := range u.ownApps {
				missingOwn = missingOwn || u.installedOf(id, "app", false) == nil
			}
			if !missingOwn {
				u.lostCheckedStamp = stamp
			}
		}
	}
	if !(cameUp || waiting || missingOwn) {
		return
	}
	u.watchingLost = true
	go u.locked(func() {
		defer func() { u.watchingLost = false }()
		u.refresh(false)
		u.changed()
	})
}

// repairStale: a component the deploy tool says is not working, or a tool whose install step waits, at each check. Locked.
func (u *updater) repairStale() {
	online := readLeaseOnline(u.conf)
	ids := sortedKeys(mapOfO(u.stale))
	for _, id := range sortedKeysS(u.setup) {
		if u.stale[id] == nil {
			ids = append(ids, id)
		}
	}
	for _, id := range ids {
		s := u.stale[id]
		if s == nil {
			s = O{"kept": true, "kind": "tool", "setup": true}
		}
		if id == self || !contains(u.own, id) || (s["kind"] == "app" && u.unitHmi() == "ID8") {
			continue
		}
		r, has := u.resolved().get(id)
		have := u.installedVersion(id, jsStr(s["kind"]))
		newer := has && online && s["kind"] == "tool" && !truthy(r.entry["blocked"]) && !truthy(r.entry["unlisted"]) && have != "" &&
			compareVersions(str(r.entry, "version"), have) > 0 && compat(r.entry["mguHmi"], u.unitHmi()) != "no"
		key := ""
		if newer {
			key = id + "@" + str(r.entry, "version")
		}
		if newer && !u.tried[key] {
			u.tried[key] = true
			u.relayOnFail[id] = truthy(s["kept"]) && !truthy(s["setup"])
			refused := u.request(id, true)
			if refused == nil && u.asked(id) {
				what := "needs setup"
				if !truthy(s["setup"]) {
					what = fmt.Sprintf("not working (%s)", jsStr(s["why"]))
				}
				u.log(fmt.Sprintf("%s: %s: updated to %s from its source", id, what, str(r.entry, "version")))
				continue
			}
			delete(u.relayOnFail, id)
			if refused != nil {
				delete(u.tried, key)
			}
		}
		if truthy(s["setup"]) {
			continue
		}
		if r, done := u.repairs[id]; done && r == jsStr(s["why"]) {
			continue
		}
		if s["kind"] == "tool" && truthy(s["kept"]) {
			u.log(fmt.Sprintf("%s: not working (%s): its files laid again from the copy the deploy tool keeps", id, jsStr(s["why"])))
			u.repairs[id] = jsStr(s["why"])
			u.enqueue(O{"op": "relay", "id": id})
			if u.busy == nil {
				u.next()
			}
		} else if has && u.request(id, true) == nil {
			u.log(fmt.Sprintf("%s: not working (%s): installed again from its source", id, jsStr(s["why"])))
			u.repairs[id] = jsStr(s["why"])
		}
	}
}

func mapOfO(m map[string]O) O {
	o := O{}
	for k, v := range m {
		o[k] = v
	}
	return o
}

func sortedKeysS(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// takeOver: IterioDev's App Manager adopted once, then each app it installed given an origin. Locked.
func (u *updater) takeOver() {
	u.takeOverIdrive7()
	am := u.appmanager
	if am != nil && truthy(am["present"]) && (am["record"] == nil || truthy(obj(am["record"])["removed"])) && !u.adoptTried {
		u.adoptTried = true
		u.queue = append([]O{{"op": "adopt", "id": appManager}}, u.queue...)
		if u.busy == nil {
			u.next()
		}
		return
	}
	rec := obj(am["record"])
	if rec == nil || rec["at"] == u.adopted["at"] || u.sourcesError != "" {
		return
	}
	repos := objList(rec["repos"])
	var importedIDs []string
	for _, x := range arr(rec["apps"]) {
		app := obj(x)
		if app == nil || !isID(app["id"]) || u.origins[str(app, "id")] != nil {
			continue
		}
		url := app["from"]
		if !truthy(url) {
			url = nil
			for _, r := range repos {
				if truthy(r["isDefault"]) && truthy(r["enabled"]) && contains(strList(r["lists"]), str(app, "id")) {
					url = r["url"]
					break
				}
			}
		}
		var repo O
		for _, r := range repos {
			if r["url"] == url {
				repo = r
				break
			}
		}
		source := ""
		if repo != nil && !truthy(repo["private"]) {
			source = u.indexSource(repo)
		}
		if source != "" {
			u.origins[str(app, "id")] = O{"source": source, "commit": nil}
		} else {
			importedIDs = append(importedIDs, str(app, "id"))
		}
		v := ""
		if truthy(app["version"]) {
			v = "@" + jsStr(app["version"])
		}
		origin := source
		if origin == "" {
			origin = imported
		}
		u.log(fmt.Sprintf("appmanager: %s%s adopted, origin %s", str(app, "id"), v, origin))
	}
	u.saveOrigins()
	var keptIDs []any
	for _, id := range strList(u.adopted["imported"]) {
		if !contains(importedIDs, id) {
			keptIDs = append(keptIDs, id)
		}
	}
	for _, id := range importedIDs {
		keptIDs = append(keptIDs, id)
	}
	if keptIDs == nil {
		keptIDs = []any{}
	}
	u.adopted = O{"at": rec["at"], "imported": keptIDs}
	u.saveAdopted()
	u.changed()
}

func (u *updater) takeOverIdrive7() {
	var apps []O
	importedIDs := strList(u.adopted["imported"])
	for _, x := range u.idrive7 {
		a := obj(x)
		if a != nil && isID(a["id"]) && u.origins[str(a, "id")] == nil && !contains(importedIDs, str(a, "id")) {
			apps = append(apps, a)
		}
	}
	if len(apps) == 0 || u.sourcesError != "" {
		return
	}
	var def O
	for _, d := range u.stored {
		if d["type"] == "github" && strings.ToLower(str(d, "repo")) == idrive7Repo {
			def = d
			break
		}
	}
	var rt *runtime
	if def != nil {
		rt = u.src[str(def, "id")]
	}
	if rt != nil && (!truthy(rt.checkedAt) || rt.status != "ok") {
		return
	}
	var newImported []any
	for _, app := range apps {
		listed := false
		if rt != nil {
			for _, c := range rt.components {
				listed = listed || (c["kind"] == "app" && c["id"] == app["id"])
			}
		}
		if listed {
			u.origins[str(app, "id")] = O{"source": def["id"], "commit": nil}
		} else if rt != nil && rt.err != nil {
			continue
		} else {
			newImported = append(newImported, app["id"])
		}
		v := ""
		if truthy(app["version"]) {
			v = "@" + jsStr(app["version"])
		}
		origin := imported
		if listed {
			origin = str(def, "id")
		}
		u.log(fmt.Sprintf("idrive7-apps: %s%s adopted, origin %s", str(app, "id"), v, origin))
	}
	u.saveOrigins()
	u.adopted = merged(u.adopted, O{"imported": append(append([]any{}, arr(u.adopted["imported"])...), newImported...)})
	u.saveAdopted()
	u.changed()
}

// indexSource: the source that reads an App Manager repository's index, added when needed.
func (u *updater) indexSource(repo O) string {
	for _, d := range u.stored {
		if d["type"] == "https" && d["url"] == repo["index"] {
			return str(d, "id")
		}
	}
	parts := strings.Split(jsStr(repo["url"]), "/")
	want := ""
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i] != "" {
			want = parts[i]
			break
		}
	}
	err := u.sourceAdd(O{"type": "https", "url": repo["index"]}, strings.ToLower(want))
	for _, d := range u.stored {
		if d["type"] == "https" && d["url"] == repo["index"] && err == nil {
			return str(d, "id")
		}
	}
	why := ""
	if err != nil {
		why = ": " + jsStr(err)
	}
	u.log(fmt.Sprintf("appmanager: %s not added as a source%s", jsStr(repo["url"]), why))
	return ""
}

var _ = hex.EncodeToString
var _ = sha256.New
