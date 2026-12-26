package main

// The socket's requests (README.md, "The socket"): installs and removals,
// sources, tokens, codes, sign-in, the proxy, usage statistics, the phone
// page, the uplink's requests relayed, and restarting the head unit.

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

var privileged = []string{"home-list", "home-preview", "home-queue", "home-cancel", "reboot", "safe-mode-off", "uninstall", "rollback", "setup", "cancel", "source-add", "source-probe", "source-edit", "source-remove", "login-start",
	"login-cancel", "token-add", "token-remove", "web", "logs", "logs-save", "logs-read", "code-add", "code-remove", "uplink-prefer", "usb-phone", "wifi-enable", "wifi-5ghz",
	"wifi-scan", "wifi-connect", "wifi-forget", "proxy-set", "dns-set", "dns-test", "stats"}

var changes = []string{"install", "uninstall", "rollback", "setup"}

var (
	kindRe  = regexp.MustCompile(`^[a-z]{0,16}$`)
	pskRe   = regexp.MustCompile(`^[\x20-\x7e]{8,63}$`)
	labelRe = regexp.MustCompile(`^[^\x00-\x1f\x7f]{0,64}$`)
	// a source's name cannot read as a repository or an address: no slash or one that looks like it, nothing unseen
	sourceNameRe = regexp.MustCompile(`^[^\p{C}/\\⁄∕⧸／]{0,64}$`)
)

func ssidOK(v any) bool {
	s, ok := v.(string)
	return ok && len(s) > 0 && len(s) <= 32
}

// uplinkOp: a request's ctl.sock request, built from the Store's fields only, or why it is refused.
func uplinkOp(r O) (O, string) {
	switch r["op"] {
	case "dns-test":
		return O{"op": "dns-test"}, ""
	case "dns-set":
		server := dnsAddress(str(r, "server"))
		if server == "" {
			return nil, "Enter a valid IPv4 address"
		}
		return O{"op": "dns-set", "server": server}, ""
	case "uplink-prefer":
		if k, ok := r["kind"].(string); ok && kindRe.MatchString(k) {
			return O{"op": "prefer", "kind": k}, ""
		}
		return nil, `uplink-prefer needs a kind ("" for none)`
	case "wifi-enable", "wifi-5ghz", "usb-phone":
		if b, ok := r["on"].(bool); ok {
			return O{"op": r["op"], "on": b}, ""
		}
		return nil, fmt.Sprintf("%s needs on: true or false", jsStr(r["op"]))
	case "wifi-scan":
		return O{"op": "wifi-scan"}, ""
	case "wifi-connect":
		if !ssidOK(r["ssid"]) {
			return nil, "a network name is 1 to 32 bytes"
		}
		psk, has := r["psk"]
		if has && psk != "" {
			if s, ok := psk.(string); !ok || !pskRe.MatchString(s) {
				return nil, "a Wi-Fi password is 8 to 63 letters, digits and symbols"
			}
		}
		m := O{"op": "wifi-connect", "ssid": r["ssid"]}
		if truthy(psk) {
			m["psk"] = psk
		}
		return m, ""
	case "wifi-forget":
		if ssidOK(r["ssid"]) {
			return O{"op": "wifi-forget", "ssid": r["ssid"]}, ""
		}
		return nil, "a network name is 1 to 32 bytes"
	}
	return nil, "unknown op"
}

func (u *updater) authorized(secret any) bool {
	s, _ := secret.(string)
	return len(s) == len(u.secret) && subtle.ConstantTimeCompare([]byte(s), []byte(u.secret)) == 1
}

func (u *updater) storeRebootsWithoutSecret() bool {
	v := u.installedVersion(u.conf["store_app"], "app")
	return v != "" && compareVersions(v, storeRebootSecretSince) < 0
}

type replyFn func(O)

// handle: one request; the reason it is refused, nil when the state
// answers it, or answeredLater when it answers later through reply. Locked.
func (u *updater) handle(req O, reply replyFn, c *client) any {
	op := str(req, "op")
	if contains(privileged, op) && !u.authorized(req["secret"]) && !(op == "reboot" && u.storeRebootsWithoutSecret()) {
		return "forbidden"
	}
	idOr := func(need string, f func(string) any) any {
		if id, ok := req["id"].(string); ok {
			return f(id)
		}
		return need
	}
	switch op {
	case "status":
		return nil
	case "check":
		u.check(false, false, req["open"] == true)
		return nil
	case "install":
		return idOr("install needs an id", func(id string) any { return u.request(id, false) })
	case "reboot":
		return u.reboot(u.authorized(req["secret"]))
	case "safe-mode-off":
		return u.leaveSafeMode()
	case "uninstall":
		return idOr("uninstall needs an id", func(id string) any { return u.requestUninstall(id, req["tools"]) })
	case "rollback":
		return idOr("rollback needs an id", func(id string) any { return u.requestRollback(id) })
	case "setup":
		return idOr("setup needs an id", func(id string) any { return u.requestSetup(id) })
	case "cancel":
		if req["all"] == true {
			return u.requestCancel("", true)
		}
		return idOr("cancel needs an id", func(id string) any { return u.requestCancel(id, false) })
	case "hello":
		u.hello(req, c)
		return answeredLater
	case "source-add":
		return u.sourceAdd(req, "")
	case "source-probe":
		return u.sourceProbe(req, reply)
	case "source-edit":
		return u.sourceEdit(req)
	case "source-remove":
		return u.sourceRemove(jsStr(req["id"]))
	case "login-start":
		return u.login.start()
	case "login-cancel":
		u.login.cancel()
		return nil
	case "token-add":
		return u.tokenAdd(req, reply)
	case "token-remove":
		return u.tokenRemove(req["id"])
	case "code-add":
		return u.codeAdd(req, reply)
	case "code-remove":
		return u.codeRemove(req)
	case "web":
		return u.setWeb(req["enable"] == true)
	case "proxy-set":
		return u.setProxy(req["url"])
	case "stats":
		return u.setStats(req)
	case "home-list", "home-preview", "home-queue", "home-cancel":
		return u.homes(req, reply)
	case "logs":
		return u.logs(req, reply)
	case "logs-save":
		return u.logsSave()
	case "logs-read":
		return u.logsRead(req, reply)
	case "dns-set", "dns-test", "uplink-prefer", "wifi-enable", "wifi-5ghz", "usb-phone", "wifi-scan", "wifi-connect", "wifi-forget":
		return u.uplinkRequest(req, reply)
	}
	return "unknown op " + jsStr(req["op"])
}

type laterT struct{}

// answeredLater: a request answered through reply, or not at all.
var answeredLater = laterT{}

func (u *updater) saveSources(list []O) error {
	if u.sourcesError != "" {
		return fmt.Errorf("sources.json cannot be read (%s); it is left as it is", u.sourcesError)
	}
	if err := saveSources(u.conf["sources"], list); err != nil {
		return err
	}
	u.stored = list
	return nil
}

// sourceAddress: where a request's source is read (type, repo and channel, or
// url), or why it is refused. except: the source being edited, which may keep
// its own.
func (u *updater) sourceAddress(req O, except string) (O, string) {
	switch req["type"] {
	case "github":
		repo, _ := req["repo"].(string)
		if !sourceRepoRe.MatchString(repo) {
			return nil, "repo must be <owner>/<repo>"
		}
		if ch := req["channel"]; ch != nil && !(isStr(ch) && channelRe.MatchString(ch.(string))) {
			return nil, "channel must be releases, tags, branch or branch:<name>"
		}
		for _, s := range u.stored {
			if s["id"] != except && s["type"] == "github" && strings.EqualFold(str(s, "repo"), repo) {
				return nil, repo + " is already a source"
			}
		}
		def := O{"type": "github", "repo": repo}
		if truthy(req["channel"]) {
			def["channel"] = req["channel"]
		}
		return def, ""
	case "https":
		def := O{"type": "https", "url": req["url"]}
		if _, err := checkStored(merged(def, O{"id": "new"})); err != nil {
			return nil, "url must be https://"
		}
		if b := blockedHost(def); b != "" {
			return nil, b + " is blocked"
		}
		for _, s := range u.stored {
			if s["id"] != except && s["url"] == req["url"] {
				return nil, jsStr(req["url"]) + " is already a source"
			}
		}
		return def, ""
	}
	return nil, "type must be github or https"
}

// sourceAdd: want: the id to give it when that is free (else a random one).
func (u *updater) sourceAdd(req O, want string) any {
	def, why := u.sourceAddress(req, "")
	if why != "" {
		return why
	}
	if def["type"] == "github" {
		want = repoID(str(def, "repo"))
	}
	def["id"] = u.freeSourceID(want, sourceLabel(def))
	if err := u.saveSources(append(append([]O(nil), u.stored...), def)); err != nil {
		return err.Error()
	}
	u.reclaimOrigins(def)
	u.addRuntime(def)
	ch := ""
	if c := str(def, "channel"); c != "" {
		ch = ", " + c
	}
	logLine(fmt.Sprintf("source %s: added (%s%s)", str(def, "id"), sourceLabel(def), ch))
	u.checkSource(str(def, "id"), nil)
	return nil
}

// sourceEdit: a stored source's display name (name, "" for none), and with its
// type where it is read. It keeps its id, so what is installed from it stays
// its own.
func (u *updater) sourceEdit(req O) any {
	id := jsStr(req["id"])
	at := -1
	for i, s := range u.stored {
		if s["id"] == id {
			at = i
		}
	}
	if at < 0 {
		return "no source " + id
	}
	def := u.stored[at]
	if truthy(def["builtin"]) {
		return "the Store's own source cannot be edited"
	}
	next := merged(def)
	if v, has := req["name"]; has {
		name, ok := v.(string)
		if name = strings.TrimSpace(name); !ok || !sourceNameRe.MatchString(name) {
			return "a name is up to 64 characters, without a /"
		}
		next["name"] = name
	}
	if req["type"] != nil {
		if req["type"] != def["type"] {
			return "this is another source: add it instead"
		}
		address, why := u.sourceAddress(req, id)
		if why != "" {
			return why
		}
		next = merged(address, O{"id": id, "name": next["name"]})
	}
	next, err := checkStored(next)
	if err != nil {
		return err.Error()
	}
	// what is installed shows the address it came from, which no edit changes
	same := sourceLabel(next) == sourceLabel(def) || next["type"] == "github" && strings.EqualFold(sourceLabel(next), sourceLabel(def))
	if !same && u.installsFrom(id) {
		return "apps are installed from it: add the other address as a new source"
	}
	// a code goes only to the server it was entered for
	if len(u.codes.of(id)) > 0 && sourceHost(next) != sourceHost(def) {
		return "Remove its licence codes before changing its server"
	}
	list := append([]O(nil), u.stored...)
	list[at] = next
	if err := u.saveSources(list); err != nil {
		return err.Error()
	}
	if sourceLabel(next) == sourceLabel(def) && next["channel"] == def["channel"] {
		u.src[id].def = next
		u.changed()
		return nil
	}
	u.dropListing(id)
	u.adoptOrigins(next)
	u.addRuntime(next)
	ch := ""
	if c := str(next, "channel"); c != "" {
		ch = ", " + c
	}
	logLine(fmt.Sprintf("source %s: %s is %s%s", id, sourceLabel(def), sourceLabel(next), ch))
	u.checkSource(id, nil)
	u.prepareAhead()
	return nil
}

// installsFrom: whether something from a source is installed, at the next start
// too, or an install from it runs or waits.
func (u *updater) installsFrom(id string) bool {
	for c, v := range u.origins {
		if obj(v)["source"] == id && (contains(u.pending, c) || u.installedOf(c, "", false) != nil) {
			return true
		}
	}
	items := append([]O(nil), u.queue...)
	if u.busy != nil {
		items = append(items, u.underWay)
	}
	if u.batch != nil {
		for _, it := range u.batch.items {
			items = append(items, it.item)
		}
	}
	for _, it := range items {
		if it["source"] == id {
			return true
		}
	}
	return false
}

// adoptOrigins: what is installed from a removed source of def's repo or URL
// is def's.
func (u *updater) adoptOrigins(def O) {
	changed := false
	for _, c := range u.origins {
		o := obj(c)
		if r, ok := o["removed"].(string); ok && strings.EqualFold(r, sourceLabel(def)) {
			o["source"] = def["id"]
			delete(o, "removed")
			changed = true
		}
	}
	if changed {
		u.saveOrigins()
	}
}

// sourceHost: the server an https source is read from, or "".
func sourceHost(def O) string {
	p, err := url.Parse(str(def, "url"))
	if err != nil {
		return ""
	}
	return strings.ToLower(p.Host)
}

// sourceProbe: what a GitHub repo offers to be added on, or, with the id of
// the source being edited, changed to.
func (u *updater) sourceProbe(req O, reply replyFn) any {
	repo, _ := req["repo"].(string)
	if !sourceRepoRe.MatchString(repo) {
		return "repo must be <owner>/<repo>"
	}
	for _, s := range u.stored {
		if s["id"] != req["id"] && s["type"] == "github" && strings.EqualFold(str(s, "repo"), repo) {
			return repo + " is already a source"
		}
	}
	answer := func(fields O) { reply(merged(O{"type": "probe", "repo": repo}, fields)) }
	if !readLeaseOnline(u.conf) {
		answer(O{"status": "offline"})
		return answeredLater
	}
	go u.locked(func() {
		defer u.recovered("probe "+repo, func(why string) { reply(O{"type": "error", "op": "source-probe", "error": why}) })
		u.freshTokens()
		cands := u.candidates(nil, false)
		def := O{"id": nil, "type": "github", "repo": repo}
		var p O
		var err error
		for i := range cands {
			text := ""
			if s, ok := cands[i].(string); ok {
				text = u.tokens.text(s)
			}
			ctx := *u.ctx
			ctx.tokenFor = func(string) string { return text }
			r := newGithubReader(def, &ctx)
			u.unlocked(func() { p, err = r.probe() })
			if err == nil || !(asFetchErr(err).auth && i+1 < len(cands)) {
				break
			}
		}
		if err == nil {
			answer(merged(O{"status": "ok"}, p))
			return
		}
		logLine(fmt.Sprintf("probe %s: %s", repo, err.Error()))
		fe := asFetchErr(err)
		switch {
		case fe.auth:
			answer(O{"status": "auth-needed"})
		case fe.rateLimited:
			answer(O{"status": "rate-limited"})
		default:
			answer(O{"status": "error", "error": err.Error()})
		}
	})
	return answeredLater
}

func (u *updater) sourceRemove(id string) any {
	var def O
	for _, s := range u.stored {
		if s["id"] == id {
			def = s
		}
	}
	if def == nil {
		return "no source " + id
	}
	if truthy(def["builtin"]) {
		return "the Store's own source cannot be removed"
	}
	var list []O
	for _, s := range u.stored {
		if s["id"] != id {
			list = append(list, s)
		}
	}
	if err := u.saveSources(list); err != nil {
		return err.Error()
	}
	u.forgetSource(def)
	logLine(fmt.Sprintf("source %s: removed", id))
	u.changed()
	return nil
}

// dropListing: a source's runtime and what was read from its address.
func (u *updater) dropListing(id string) {
	delete(u.src, id)
	u.tokenIDs.Delete(id)
	os.Remove(u.cacheFile(id))
	os.Remove(u.checkedFile(id))
	_ = exec.Command("rm", "-rf", filepath.Join(u.ctx.cacheDir, id)).Run() // a cache left behind is read again by no source
	u.ctx.batch.drop()
}

// forgetSource: what the updater keeps for a source no longer stored: its
// runtime, codes, cached listing and files, and the origins it gave. An
// installed component stays, its origin marked removed.
func (u *updater) forgetSource(def O) {
	id := str(def, "id")
	u.dropListing(id)
	u.withCodes(func() {
		if err := u.codes.removeSource(id); err != nil {
			logLine(fmt.Sprintf("source %s: codes not removed: %s", id, err.Error()))
		}
	})
	for c, v := range u.origins {
		o := obj(v)
		if o["source"] == id && u.installedOf(c, "", false) == nil {
			delete(u.origins, c)
		} else if o["source"] == id {
			o["removed"] = sourceLabel(def)
		}
	}
	u.saveOrigins()
	u.prepareAhead()
}

// dropBlockedSources: stored sources on a blocked host are removed at start.
func (u *updater) dropBlockedSources() {
	var keep, gone []O
	for _, s := range u.stored {
		if blockedHost(s) != "" {
			gone = append(gone, s)
		} else {
			keep = append(keep, s)
		}
	}
	if len(gone) == 0 {
		return
	}
	if err := u.saveSources(keep); err != nil {
		logLine("sources: " + err.Error())
		u.stored = keep
	}
	for _, def := range gone {
		u.forgetSource(def)
		logLine(fmt.Sprintf("source %s: removed (%s is blocked)", str(def, "id"), blockedHost(def)))
	}
}

// validateTokens: what GitHub says of each token. Locked.
func (u *updater) validateTokens(only []string) {
	if !readLeaseOnline(u.conf) {
		return
	}
	u.freshTokens()
	for _, t := range u.tokens.all() {
		id := str(t, "id")
		if only != nil && !contains(only, id) {
			continue
		}
		text := u.tokens.text(id)
		var a account
		u.unlocked(func() { a = u.login.account(text) })
		cur := u.tokens.get(id)
		if a.status == "unknown" || cur == nil {
			continue
		}
		fields := O{"rejected": true}
		if a.status == "ok" {
			fields = O{"login": a.login, "scopes": a.scopes, "rejected": false}
		}
		if truthy(cur["checkedAt"]) {
			same := true
			for k, v := range fields {
				same = same && cur[k] == v
			}
			if same {
				continue
			}
		}
		if err := u.tokens.update(id, merged(fields, O{"checkedAt": nowMs()})); err != nil {
			logLine(fmt.Sprintf("token %s: not updated: %s", id, err.Error()))
		}
		what := "GitHub does not accept it"
		if fields["rejected"] != true {
			what = jsStr(a.login)
			if a.scopes != nil {
				what += fmt.Sprintf(" (%s)", jsStr(a.scopes))
			}
		}
		logLine(fmt.Sprintf("token %s: %s", id, what))
		u.changed()
	}
}

// scanTokens: the token files read again; on a change the sources that need one read. Locked.
func (u *updater) scanTokens() bool {
	if !u.tokens.scan() {
		return false
	}
	u.tokensChanged()
	fresh := []string{}
	for _, t := range u.tokens.all() {
		if !truthy(t["checkedAt"]) {
			fresh = append(fresh, str(t, "id"))
		}
	}
	go u.locked(func() { u.validateTokens(fresh) })
	return true
}

func (u *updater) tokensChanged() {
	for _, d := range u.stored {
		if d["type"] != "github" {
			continue
		}
		rt := u.src[str(d, "id")]
		if rt.checking != nil {
			rt.tokensChanged = true
			continue
		}
		tid, _ := rt.tokenID.(string)
		gone := tid != "" && u.tokens.get(tid) == nil
		if gone {
			u.setTokenID(rt, nil)
		}
		if gone || rt.status == "auth-needed" {
			u.checkSource(str(d, "id"), nil)
		}
	}
	u.changed()
}

func (u *updater) tokenAdd(req O, reply replyFn) any {
	text := strings.TrimSpace(str(req, "token"))
	if !tokenRe.MatchString(text) {
		return "a token is 1 to 1024 printable characters without spaces"
	}
	if l, has := req["label"]; has && l != nil {
		if s, ok := l.(string); !ok || !labelRe.MatchString(s) {
			return "a label is at most 64 characters"
		}
	}
	label := strings.TrimSpace(str(req, "label"))
	go u.locked(func() {
		defer u.recovered("token-add", func(why string) { reply(O{"type": "error", "op": "token-add", "error": why}) })
		var a account
		u.unlocked(func() { a = u.login.account(text) })
		if a.status == "rejected" {
			reply(O{"type": "error", "op": "token-add", "error": "GitHub does not accept this token"})
			return
		}
		fields := O{}
		if a.status == "ok" {
			fields = O{"login": a.login, "scopes": a.scopes, "rejected": false, "checkedAt": nowMs()}
		}
		if label != "" {
			fields["label"] = label
		} else if a.login != nil {
			fields["label"] = a.login
		}
		id, added, err := u.tokens.add(text, fields)
		if err != nil {
			reply(O{"type": "error", "op": "token-add", "error": err.Error()})
			return
		}
		what := "already stored"
		if added {
			what = "added"
		}
		who := ""
		if a.login != nil {
			who = fmt.Sprintf(" (%s)", jsStr(a.login))
		}
		logLine(fmt.Sprintf("token %s: %s%s", id, what, who))
		u.tokensChanged()
		reply(u.state())
	})
	return answeredLater
}

func (u *updater) tokenRemove(idv any) any {
	u.scanTokens()
	id, ok := idv.(string)
	if !ok || u.tokens.get(id) == nil {
		return "no token " + jsStr(idv)
	}
	if err := u.tokens.remove(id); err != nil {
		return "the token cannot be removed: " + err.Error()
	}
	logLine(fmt.Sprintf("token %s: removed", id))
	u.tokensChanged()
	return nil
}

func (u *updater) codeSource(id any) (O, string) {
	for _, d := range u.stored {
		if d["id"] == id {
			if d["type"] != "https" {
				return nil, "only an https source takes codes"
			}
			return d, ""
		}
	}
	return nil, "no source " + jsStr(id)
}

func (u *updater) codeAdd(req O, reply replyFn) any {
	def, why := u.codeSource(req["source"])
	if def == nil {
		return why
	}
	code := strings.TrimSpace(str(req, "code"))
	if !codeRe.MatchString(code) {
		return "a code is 4 to 64 letters, digits or -"
	}
	sid := str(def, "id")
	have := u.codeTexts(sid)
	for _, c := range have {
		if strings.EqualFold(c, code) {
			return "this code is already added"
		}
	}
	if len(have) >= codesMax {
		return fmt.Sprintf("a source takes at most %d codes", codesMax)
	}
	if !readLeaseOnline(u.conf) {
		return "no internet (the uplink is down)"
	}
	rt := u.src[sid]
	fail := func(e string) { reply(O{"type": "error", "op": "code-add", "source": sid, "error": e}) }
	logLine(fmt.Sprintf("source %s: adding a code", sid))
	with := append(append([]string(nil), have...), code)
	go u.locked(func() {
		defer u.recovered("code-add "+sid, func(why string) { fail(why) })
		var cat *listing
		var err error
		r := rt.reader
		u.unlocked(func() { cat, err = r.catalog(with) })
		if err != nil {
			logLine(fmt.Sprintf("source %s: adding a code: %s", sid, err.Error()))
			fail(err.Error())
			return
		}
		ans := codeAnswer(cat.Codes, code)
		if ans["ok"] != true {
			logLine(fmt.Sprintf("source %s: the code was not accepted", sid))
			if truthy(ans["status"]) {
				fail(jsStr(ans["status"]))
			} else {
				fail("Not accepted")
			}
			return
		}
		// the answer is from the address the source had: a code goes to no other
		if u.src[sid] != rt {
			fail("the source was changed or removed")
			return
		}
		u.withCodes(func() { _, err = u.codes.add(sid, code) })
		if err != nil {
			fail(err.Error())
			return
		}
		logLine(fmt.Sprintf("source %s: code added", sid))
		u.await(u.checkSource(sid, &readWith{cat: cat, codes: strings.Join(with, "\n")}))
		reply(u.state())
	})
	return answeredLater
}

func (u *updater) codeRemove(req O) any {
	def, why := u.codeSource(req["source"])
	if def == nil {
		return why
	}
	sid := str(def, "id")
	id, ok := req["id"].(string)
	removed := false
	var err error
	if ok {
		u.withCodes(func() { removed, err = u.codes.remove(sid, id) })
	}
	if err != nil {
		return "the code cannot be removed: " + err.Error()
	}
	if !removed {
		return "no code " + jsStr(req["id"])
	}
	logLine(fmt.Sprintf("source %s: code removed", sid))
	if rt := u.src[sid]; rt != nil && rt.codeAnswers != nil {
		delete(rt.codeAnswers, id)
	}
	u.checkSource(sid, nil)
	return nil
}

// signedIn: a device sign-in's token replaces the earlier sign-in's token of the same account. Locked.
func (u *updater) signedIn(token string, meta O) {
	fields := merged(meta, O{"label": meta["login"], "device": true, "rejected": false, "checkedAt": nowMs()})
	var earlier O
	if truthy(meta["login"]) {
		for _, t := range u.tokens.all() {
			if t["device"] == true && t["login"] == meta["login"] {
				earlier = t
				break
			}
		}
	}
	if earlier != nil && u.tokens.text(str(earlier, "id")) != token {
		if err := u.tokens.setText(str(earlier, "id"), token, fields); err != nil {
			logLine(fmt.Sprintf("token %s: not renewed: %s", str(earlier, "id"), err.Error()))
		} else {
			logLine(fmt.Sprintf("token %s: renewed by sign-in", str(earlier, "id")))
		}
	} else if id, _, err := u.tokens.add(token, fields); err != nil {
		logLine("token not added: " + err.Error())
	} else {
		logLine(fmt.Sprintf("token %s: added by sign-in", id))
	}
	u.tokensChanged()
}

func (u *updater) setStats(req O) any {
	if u.conf["stats_url"] == "" {
		return "this updater sends no usage statistics"
	}
	on, ok := req["on"].(bool)
	if !ok {
		return "stats needs on: true or false"
	}
	if err := u.stats.set(on); err != nil {
		return err.Error()
	}
	w := "off"
	if on {
		w = "on"
	}
	logLine("stats: " + w)
	u.changed()
	return nil
}

// statsRepo: the public repo installed component id came from, "" for any other source.
func (u *updater) statsRepo(id string) string {
	return u.publicRepo(str(obj(u.origins[id]), "source"))
}

// statsFailed: a failure of component id from public repo repo for the
// statistics, the names of every other source (removed ones too) taken out.
func (u *updater) statsFailed(id, repo, message string, save bool) {
	if u.conf["stats_url"] == "" || repo == "" {
		return
	}
	// longest first, so a shorter name (a host, a stick's root) leaves nothing of a
	// longer one; names under 3 bytes stay, as they would take letters out of words
	names := map[string]bool{}
	add := func(label string) {
		names[label] = true
		if l, err := url.Parse(label); err == nil {
			names[l.Hostname()] = true
		}
	}
	for _, d := range u.defs() {
		if u.publicRepo(str(d, "id")) == "" {
			add(sourceLabel(d))
		}
	}
	for _, o := range u.origins {
		add(str(obj(o), "removed"))
	}
	var sorted []string
	for n := range names {
		if len(n) >= 3 {
			sorted = append(sorted, n)
		}
	}
	sort.Slice(sorted, func(i, j int) bool { return len(sorted[i]) > len(sorted[j]) })
	for _, n := range sorted {
		message = strings.ReplaceAll(message, n, "<source>")
	}
	u.stats.failed(id, repo, message, save)
}

func (u *updater) publicRepo(sourceID string) string {
	for _, d := range u.stored {
		if d["id"] == sourceID {
			rt := u.src[sourceID]
			if d["type"] == "github" && rt != nil && rt.public {
				return str(d, "repo")
			}
			return ""
		}
	}
	return ""
}

func (u *updater) lists(id, unit string) bool {
	rt := u.src[id]
	if rt == nil {
		return false
	}
	for _, c := range rt.components {
		k := str(c, "id")
		if a := u.aliases[id+":"+k]; truthy(a) {
			k = jsStr(a)
		}
		if k == unit {
			return true
		}
	}
	return false
}

func (u *updater) statsInfo() O {
	own := append(append([]string(nil), storeTools...), u.conf["store_app"])
	src := map[string]string{}
	apps, named, patches := []any{}, []any{}, []any{}
	for _, r := range u.statsNamed() {
		src[r.id] = r.src
		named = append(named, O{"id": r.id, "src": r.src})
		if v := u.installedVersion(r.id, ""); v != "" && !contains(own, r.id) {
			apps = append(apps, O{"id": r.id, "v": v, "src": r.src})
		}
		if v := u.installedVersion(r.id, "tool"); v != "" {
			if rep := patchReport(u.conf, r.id); rep != nil {
				patches = append(patches, O{"tool": r.id, "v": v, "src": r.src, "report": rep})
			}
		}
	}
	entry := func(id, v string) any {
		if src[id] != "" && v != "" {
			return O{"v": v, "src": src[id]}
		}
		return nil
	}
	version := func(id, kind string) any { return entry(id, u.installedVersion(id, kind)) }
	var sources []any
	for _, d := range u.stored {
		if r := u.publicRepo(str(d, "id")); r != "" {
			sources = append(sources, r)
		}
	}
	u_ := obj(u.unit)
	return O{"hmi": u_["hmi"], "firmware": u_["firmware"], "emmc": emmcLife(u.conf), "named": named,
		"versions": O{"store": version(u.conf["store_app"], "app"), "updater": entry(self, u.version),
			"deploy": version(confOr(u.conf, "deploy_tool", "mgu-deploy"), "tool"), "render": version("mgu-render", "tool"),
			"uplink": version(confOr(u.conf, "uplink_tool", "mgu-uplink"), "tool")},
		"apps": apps, "sources": sources, "mainapp": u.privacyCheck, "uids": u.appUIDs, "patches": patches}
}

// ping: the day's ping, once a check has read a network source. Locked.
func (u *updater) ping() {
	url := u.conf["stats_url"]
	now := nowMs()
	if url == "" || u.pinging || !u.stats.due(now) {
		return
	}
	read := false
	for _, d := range u.defs() {
		rt := u.src[str(d, "id")]
		read = read || (rt != nil && rt.reader.isNetwork() && rt.status == "ok")
	}
	if !read {
		return
	}
	body := u.stats.body(u.statsInfo(), now)
	u.pinging = true
	go func() {
		defer logPanic("usage ping")
		ok := false
		// a fault is a ping not sent: the next check pings again
		_ = safeCall("usage ping", func() error {
			text := toJSON(body)
			if len(text) <= statsMaxBytes {
				_, err := u.fetcher.request(req{url: url, method: "POST", body: &text, name: "stats.txt", maxBytes: 4096, connectMs: 5000, idleMs: 5000,
					quiet: true, headers: map[string]string{"Content-Type": "application/json", "User-Agent": "mgu-updater/" + u.version}})
				st := errStatus(err)
				ok = err == nil || (st >= 200 && st < 300)
			}
			return nil
		})
		u.locked(func() {
			defer func() { u.pinging = false }()
			if ok && u.stats.d.On {
				u.stats.sent(body, now)
			}
			if ok {
				logLine("stats: sent")
			} else {
				logLine("stats: not sent")
			}
		})
	}()
}

func (u *updater) setWeb(enabled bool) any {
	u.webEnabled = enabled
	u.web.saveError = ""
	if !u.save(filepath.Join(u.conf["state_dir"], "web.json"), fmt.Sprintf(`{"enabled":%v}`, enabled), true) {
		u.web.saveError = "Phone access setting could not be saved for the next restart"
	}
	u.web.apply(enabled)
	u.syncWebURL()
	u.changed()
	return nilIfEmpty(u.web.saveError)
}

// setProxy: the proxy downloads go through, kept in updater.local.conf. Locked.
func (u *updater) setProxy(v any) any {
	text := ""
	if s, ok := v.(string); ok {
		text = strings.TrimSpace(s)
	}
	var p *proxySpec
	if text != "" {
		var err error
		if p, err = parseProxy(text); err != nil {
			return err.Error()
		}
	}
	if err := setLocalConf(localConfFile(u.conf), "proxy", text); err != nil {
		return "cannot save the proxy: " + err.Error()
	}
	c := cloneConf(u.conf)
	c["proxy"] = text
	// with the proxy's state, which only requests through the proxy set change (noteProxy)
	u.fetcher.mu.Lock()
	u.setConf(c)
	u.fetcher.proxyError = nil
	u.fetcher.mu.Unlock()
	if p != nil {
		logLine(fmt.Sprintf("proxy: %s %s", p.Kind, p.Label))
	} else {
		logLine("proxy: none")
	}
	u.changed()
	u.check(false, false, false)
	return nil
}

func (u *updater) logs(req O, reply replyFn) any {
	unit, _ := req["unit"].(string)
	units := webUnits
	if u.web.stub != nil {
		units = u.web.stub.units
	}
	if !contains(webLogs, unit) && !contains(units, unit) {
		return "no journal for " + jsStr(req["unit"])
	}
	lines := numOf(req["lines"])
	if u.web.stub != nil {
		text := fmt.Sprintf("journal of %s, %s lines", unit, jsNum(lines))
		if contains(webLogs, unit) {
			text = unit + " log"
		}
		reply(O{"type": "logs", "unit": unit, "text": text})
		return answeredLater
	}
	uplinkStatus, registry, uids := u.conf["uplink_status"], registryDir(u.conf), u.appUIDs
	go func() {
		defer logPanic("logs")
		var text string
		err := safeCall("logs", func() (err error) {
			if contains(webLogs, unit) {
				// one at a time: each holds megabytes while it is made
				webLogMu.Lock()
				defer webLogMu.Unlock()
			}
			switch unit {
			case sysReportUnit:
				text = systemReport(uplinkStatus, registry, uids)
			case bootJournalUnit:
				text, err = bootJournal()
			default:
				text, err = journal(unit, lines)
			}
			return err
		})
		u.locked(func() {
			if err != nil {
				reply(O{"type": "error", "op": "logs", "error": err.Error()})
			} else {
				reply(O{"type": "logs", "unit": unit, "text": text})
			}
		})
	}()
	return answeredLater
}

// readUplink: the uplink's status.json; true when it changed.
func (u *updater) readUplink() bool {
	text := ""
	if f := u.conf["uplink_status"]; f != "" {
		if b, err := os.ReadFile(f); err == nil {
			text = string(b)
		}
	}
	if u.uplinkText != nil && text == *u.uplinkText {
		return false
	}
	var st O
	if text != "" {
		v, err := parseJSON([]byte(text))
		if err != nil {
			return false
		}
		st = obj(v)
	}
	u.uplinkText = &text
	if st == nil {
		u.uplink = nil
		return true
	}
	var wifi any
	if obj(st["wifi"]) != nil {
		wifi = st["wifi"]
	}
	pref := st["preferred"]
	if !truthy(pref) {
		pref = ""
	}
	up := O{"device": orNull(st["device"]), "state": orNull(st["state"]), "error": orNull(st["error"]), "preferred": pref, "wifi": wifi}
	if server := str(st, "dns"); server != "" {
		up["dns"] = dnsName(server)
	}
	if b, ok := st["usbPhone"].(bool); ok {
		up["usbPhone"] = b
	}
	u.uplink = up
	return true
}

// uplinkRequest: a request relayed to the uplink's ctl.sock.
func (u *updater) uplinkRequest(req O, reply replyFn) any {
	msg, why := uplinkOp(req)
	if msg == nil {
		return why
	}
	extra := ""
	if s, ok := msg["ssid"].(string); ok {
		extra += " " + jsQuote(s)
	}
	if k, ok := msg["kind"]; ok {
		extra += " " + jsQuote(jsStr(k))
	}
	logLine(fmt.Sprintf("uplink: %s%s", jsStr(req["op"]), extra))
	path := confOr(u.conf, "uplink_ctl", "/run/mgu-uplink/ctl.sock")
	op := req["op"]
	dns := op == "dns-set" || op == "dns-test"
	lease := u.conf["lease"]
	if dns {
		if str(obj(u.uplink), "dns") == "" {
			return "DNS settings unavailable"
		}
		if u.dnsTest == "checking" {
			return "Check in progress"
		}
		u.dnsTest = "checking"
		u.changed()
	}
	go func() {
		defer logPanic("uplink request")
		e := func() (e string) {
			defer func() {
				if p := recover(); p != nil {
					logFault("uplink request", p)
					e = internalError
				}
			}()
			if dns && msg["server"] != "network" {
				stamp, err := u.fetcher.testDNS(lease, str(msg, "server"))
				if err != nil {
					logLine(fmt.Sprintf("DNS check: %v", err))
					return "Cannot connect to GitHub"
				}
				if op == "dns-test" {
					return ""
				}
				msg["lease"] = stamp
			}
			c, err := net.DialTimeout("unix", path, time.Duration(uplinkWaitMs)*time.Millisecond)
			if err != nil {
				if os.IsNotExist(err) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
					return "needs mgu-uplink 0.7.0 or newer, running"
				}
				return err.Error()
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(time.Duration(uplinkWaitMs) * time.Millisecond))
			b, _ := json.Marshal(msg)
			if _, err := c.Write(append(b, '\n')); err != nil {
				return "the uplink gave no answer"
			}
			buf := make([]byte, 0, 4096)
			tmp := make([]byte, 4096)
			for {
				n, err := c.Read(tmp)
				buf = append(buf, tmp[:n]...)
				if i := strings.IndexByte(string(buf), '\n'); i >= 0 {
					v, perr := parseJSON(buf[:i])
					a := obj(v)
					if perr == nil && a != nil && a["ok"] == true {
						return ""
					}
					if a != nil && truthy(a["error"]) {
						return jsStr(a["error"])
					}
					return "the uplink gave no answer"
				}
				if len(buf) > 4096 || err != nil {
					return "the uplink gave no answer"
				}
			}
		}()
		u.locked(func() {
			if dns {
				u.dnsTest = ""
				if op == "dns-test" && e == "" {
					u.dnsTest = "connected"
					u.after(5*time.Second, func() {
						if u.dnsTest == "connected" {
							u.dnsTest = ""
							u.changed()
						}
					})
				}
				u.changed()
			}
			if e != "" {
				logLine(fmt.Sprintf("uplink: %s refused: %s", jsStr(op), e))
				reply(O{"type": "error", "op": op, "error": e})
				return
			}
			if u.readUplink() {
				u.changed()
			}
			if op == "dns-set" {
				u.check(false, false, false)
			}
			reply(u.state())
		})
	}()
	return answeredLater
}

/* ---- restarting the head unit ---- */

func (u *updater) rebootTimes(now float64) []float64 {
	var out []float64
	o, err := readJSONObj(filepath.Join(u.conf["state_dir"], "reboots.json"))
	if err != nil {
		return out
	}
	for _, x := range arr(o["at"]) {
		if t, ok := x.(float64); ok && t <= now && now-t < hourMs {
			out = append(out, t)
		}
	}
	return out
}

type rebootHold struct {
	why string
	ms  float64
}

func (u *updater) rebootWait(now float64) *rebootHold {
	up, ok := uptimeS(u.conf)
	if !ok {
		return &rebootHold{why: "the head unit's uptime is unknown"}
	}
	times := u.rebootTimes(now)
	var waits []rebootHold
	if up < rebootMinUptimeS {
		waits = append(waits, rebootHold{"too soon after start-up", (rebootMinUptimeS - up) * 1000})
	}
	last := -1e300
	for _, t := range times {
		if t > last {
			last = t
		}
	}
	if now-last < rebootSpacingMs {
		waits = append(waits, rebootHold{"too soon after the last restart", last + rebootSpacingMs - now})
	}
	if len(times) >= rebootHourMax {
		first := times[0]
		for _, t := range times {
			if t < first {
				first = t
			}
		}
		waits = append(waits, rebootHold{fmt.Sprintf("%d restarts in the last hour", len(times)), first + hourMs - now})
	}
	var best *rebootHold
	for i := range waits {
		if best == nil || waits[i].ms > best.ms {
			best = &waits[i]
		}
	}
	return best
}

var nsmErrorRe = regexp.MustCompile(`\[Error\.\s*([^\]]*)\]`)

// reboot: the head unit restarted with the `reboot` command, on the Store's request.
func (u *updater) reboot(tapped bool) any {
	if u.busy != nil || len(u.queue) > 0 {
		return "an install is running"
	}
	if u.rebooting {
		return nil
	}
	argv := strings.Fields(u.conf["reboot"])
	if len(argv) == 0 {
		return "no reboot command configured"
	}
	now := nowMs()
	record := func(times []float64) error {
		parts := make([]string, len(times))
		for i, t := range times {
			parts[i] = jsNum(t)
		}
		return writeDurable(filepath.Join(u.conf["state_dir"], "reboots.json"), `{"at":[`+strings.Join(parts, ",")+`]}`)
	}
	if !tapped {
		if w := u.rebootWait(now); w != nil {
			if w.ms > 0 {
				mins := int((w.ms + 59999) / 60000)
				if mins < 1 {
					mins = 1
				}
				return u.rebootRefused(fmt.Sprintf("%s, possible in %d min", w.why, mins), w.ms)
			}
			return u.rebootRefused(w.why, w.ms)
		}
		_ = mkdirp(u.conf["state_dir"], 0o755) // record says why it fails
		if err := record(append(u.rebootTimes(now), now)); err != nil {
			return u.rebootRefused("cannot record the restart: "+err.Error(), 0)
		}
	}
	var timer *time.Timer
	failed := func(why string, counts bool) {
		if !u.rebooting {
			return
		}
		if timer != nil {
			timer.Stop()
		}
		u.rebooting = false
		u.rebootError = why
		logLine("restart failed: " + why)
		if !counts && !tapped {
			var keep []float64
			for _, t := range u.rebootTimes(nowMs()) {
				if t != now {
					keep = append(keep, t)
				}
			}
			if err := record(keep); err != nil {
				logLine("restart record: " + err.Error())
			}
		}
		u.changed()
	}
	if u.rebootErrT != nil {
		u.rebootErrT.Stop()
	}
	u.rebooting = true
	u.rebootError = nil
	u.changed()
	logLine("restarting the head unit: " + strings.Join(argv, " "))
	markRestart(u.conf)
	timer = u.after(time.Duration(rebootWaitMs)*time.Millisecond, func() { failed("the head unit did not restart", true) })
	go func() {
		defer logPanic("restart")
		out, errOut, err := runCapture(60*time.Second, argv[0], argv[1:]...)
		u.locked(func() {
			m := nsmErrorRe.FindStringSubmatch(out)
			if err != nil || m != nil {
				why := ""
				if m != nil {
					why = m[1]
				} else if l := lastLine(errOut); l != "" {
					why = l
				} else {
					why = firstLine(execErrText(err, argv[0]))
				}
				failed(why, false)
			}
		})
	}()
	return nil
}

// execErrText: an exec failure as Node's execFile says it.
func execErrText(err error, cmd string) string {
	if ee, ok := err.(*exec.ExitError); ok {
		return fmt.Sprintf("Command failed: %s", strings.TrimSpace(cmd+" exit "+strconv.Itoa(ee.ExitCode())))
	}
	if err != nil {
		if os.IsNotExist(err) || strings.Contains(err.Error(), "no such file") {
			return fmt.Sprintf("spawn %s ENOENT", cmd)
		}
		return err.Error()
	}
	return ""
}

func (u *updater) leaveSafeMode() any {
	if u.busy != nil || len(u.queue) > 0 {
		return "an install is running"
	}
	if u.safeMode == nil || u.leavingSafe {
		return nil
	}
	u.leavingSafe = true
	logLine("leaving safe mode")
	conf := u.conf
	go func() {
		defer logPanic("safe mode off")
		var errOut string
		err := safeCall("safe mode off", func() error {
			var e error
			_, errOut, e = runCapture(120*time.Second, conf["deploy"], "safe-mode", "off", "--yes")
			return e
		})
		u.locked(func() {
			defer func() { u.leavingSafe = false }()
			if err != nil {
				why := lastLine(errOut)
				if why == "" {
					why = err.Error()
				}
				logLine("safe mode not left: " + why)
			}
			u.refresh(false)
			u.changed()
		})
	}()
	return nil
}

// rebootRefused: rebootError says why for ms, and the request is answered with it.
func (u *updater) rebootRefused(why string, ms float64) any {
	logLine("restart refused: " + why)
	if u.rebootErrT != nil {
		u.rebootErrT.Stop()
	}
	u.rebootError = why
	if ms > 0 {
		u.rebootErrT = u.after(time.Duration(ms)*time.Millisecond, func() {
			if u.rebootError == why {
				u.rebootError = nil
				u.changed()
			}
		})
	}
	u.changed()
	return why
}
