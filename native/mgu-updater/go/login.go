package main

// GitHub sign-in by GitHub's device flow (a GitHub App's user token;
// README.md, "Signing in to GitHub"). The Store shows the code and the
// address; the owner enters the code on a phone; the token the flow ends
// with becomes one of the updater's tokens. Every request goes through the
// fetcher (as the fetch uid). github.com gets the client id with the device
// code, or with the refresh token when an expired token is renewed; a token
// goes to the API host only (/user, which also checks a pasted one).

import (
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
)

const grantDevice = "urn:ietf:params:oauth:grant-type:device_code"

func form(fields map[string]string) string {
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var parts []string
	for _, k := range keys {
		parts = append(parts, url.QueryEscape(k)+"="+url.QueryEscape(fields[k]))
	}
	return strings.Join(parts, "&")
}

type account struct {
	status string // ok, rejected, unknown
	login  any
	scopes any
}

// deviceLogin: its state is the daemon's (u.mu held), its requests run without the lock.
type deviceLogin struct {
	net      *fetcher
	clientID string
	web      string
	api      string
	version  string
	changed  func()
	done     func(token string, meta O)
	log      func(string)
	lock     func()
	unlock   func()
	current  O
	run      int
	timer    *time.Timer
}

func (d *deviceLogin) headers() map[string]string {
	return map[string]string{"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "mgu-updater/" + d.version}
}

// post: without the lock.
func (d *deviceLogin) post(path string, fields map[string]string) (O, error) {
	body := form(fields)
	b, err := d.net.request(req{url: strings.TrimRight(d.web, "/") + path, headers: d.headers(), name: "login.json", maxBytes: 65536, method: "POST", body: &body})
	if err != nil {
		return nil, err
	}
	v, err := parseJSON(b.data)
	if err != nil {
		return nil, &syntaxErr{err.Error()}
	}
	if o := obj(v); o != nil {
		return o, nil
	}
	return O{}, nil
}

type syntaxErr struct{ msg string }

func (e *syntaxErr) Error() string { return e.msg }

// account: what GitHub says of token (/user); without the lock.
func (d *deviceLogin) account(token string) account {
	u := strings.TrimRight(d.api, "/") + "/user"
	p, err := url.Parse(u)
	if err != nil || p.Hostname() != "api.github.com" {
		return account{status: "unknown"}
	}
	b, err := d.net.request(req{url: u, name: "user.json", maxBytes: 1 << 20, keep: []string{"x-oauth-scopes"},
		headers: map[string]string{"Accept": "application/vnd.github+json", "Authorization": "Bearer " + token, "User-Agent": "mgu-updater/" + d.version}})
	if err != nil {
		if errStatus(err) == 401 {
			return account{status: "rejected"}
		}
		return account{status: "unknown"}
	}
	v, err := parseJSON(b.data)
	if err != nil {
		return account{status: "unknown"}
	}
	a := account{status: "ok"}
	if l, ok := obj(v)["login"].(string); ok {
		a.login = l
	}
	if s, ok := b.headers["x-oauth-scopes"].(string); ok {
		a.scopes = s
	}
	return a
}

func loginMeta(answer O, login any, now float64) O {
	m := O{"login": orNull(login), "expiresAt": nil, "refreshToken": orNull(answer["refresh_token"]), "refreshExpiresAt": nil}
	if e, ok := num(answer, "expires_in"); ok && e != 0 {
		m["expiresAt"] = now + e*1000
	}
	if e, ok := num(answer, "refresh_token_expires_in"); ok && e != 0 {
		m["refreshExpiresAt"] = now + e*1000
	}
	return m
}

func (d *deviceLogin) state() any {
	if d.current == nil {
		return nil
	}
	return d.current
}

func (d *deviceLogin) set(fields O) {
	d.current = merged(d.current, fields)
	d.changed()
}

// start: a sign-in; a reason it cannot. With the lock.
func (d *deviceLogin) start() any {
	if d.clientID == "" {
		return "no GitHub App client id configured (github_client_id)"
	}
	d.cancel()
	d.run++
	run := d.run
	d.current = O{"url": nil, "code": nil, "expiresAt": nil, "status": "pending", "error": nil}
	d.changed()
	d.log("login: requesting a device code")
	go func() {
		defer logPanic("sign-in")
		a, err := d.post("/login/device/code", map[string]string{"client_id": d.clientID})
		d.lock()
		defer d.unlock()
		if run != d.run {
			return
		}
		if err == nil && (!truthy(a["device_code"]) || !truthy(a["user_code"]) || !truthy(a["verification_uri"])) {
			why := "GitHub gave no device code"
			if truthy(a["error_description"]) {
				why = jsStr(a["error_description"])
			} else if truthy(a["error"]) {
				why = jsStr(a["error"])
			}
			err = errString(why)
		}
		if err != nil {
			d.log("login: " + err.Error())
			d.set(O{"status": "error", "error": err.Error()})
			return
		}
		exp := 900.0
		if e := numOf(a["expires_in"]); e > 0 {
			exp = e
		}
		expiresAt := nowMs() + exp*1000
		d.set(O{"url": a["verification_uri"], "code": a["user_code"], "expiresAt": expiresAt})
		interval := numOf(a["interval"])
		if !(interval > 0) {
			interval = 5
		}
		if interval < 1 {
			interval = 1
		}
		d.poll(run, jsStr(a["device_code"]), interval, expiresAt)
	}()
	return nil
}

var loginWordRe = regexp.MustCompile(`sign-in|no token|^[a-z_]+$`)

// poll: with the lock.
func (d *deviceLogin) poll(run int, deviceCode string, interval float64, expiresAt float64) {
	d.timer = time.AfterFunc(time.Duration(interval*1000)*time.Millisecond, func() {
		d.lock()
		if run != d.run {
			d.unlock()
			return
		}
		if nowMs() >= expiresAt {
			d.set(O{"status": "expired"})
			d.unlock()
			return
		}
		now := nowMs()
		d.unlock()
		a, err := d.post("/login/oauth/access_token", map[string]string{"client_id": d.clientID, "device_code": deviceCode, "grant_type": grantDevice})
		if err == nil && truthy(a["access_token"]) {
			acct := d.account(jsStr(a["access_token"]))
			d.lock()
			defer d.unlock()
			if run != d.run {
				return
			}
			meta := loginMeta(a, acct.login, now)
			meta["scopes"] = orNull(acct.scopes)
			d.done(jsStr(a["access_token"]), meta)
			who := ""
			if acct.login != nil {
				who = fmt.Sprintf(" as %s", acct.login)
			}
			d.log("login: signed in" + who)
			d.set(O{"status": "done"})
			return
		}
		d.lock()
		defer d.unlock()
		if run != d.run {
			return
		}
		if err == nil {
			switch a["error"] {
			case "authorization_pending":
				d.poll(run, deviceCode, interval, expiresAt)
				return
			case "slow_down":
				next := numOf(a["interval"])
				if !(next > 0) {
					next = interval + 5
				}
				d.poll(run, deviceCode, next, expiresAt)
				return
			case "expired_token":
				d.set(O{"status": "expired"})
				return
			}
			why := "no token"
			if a["error"] == "access_denied" {
				why = "sign-in cancelled on GitHub"
			} else if truthy(a["error_description"]) {
				why = jsStr(a["error_description"])
			} else if truthy(a["error"]) {
				why = jsStr(a["error"])
			}
			err = errString(why)
		} else {
			_, syntax := err.(*syntaxErr)
			// a network error between polls: try again until the code expires
			if errStatus(err) == 0 && !syntax && !loginWordRe.MatchString(err.Error()) {
				d.poll(run, deviceCode, interval, expiresAt)
				return
			}
		}
		d.log("login: " + err.Error())
		d.set(O{"status": "error", "error": err.Error()})
	})
}

// cancel: with the lock.
func (d *deviceLogin) cancel() {
	d.run++
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	if d.current != nil {
		d.current = nil
		d.changed()
	}
}

// refresh: a new token for one that has expired, from its refresh token;
// nil when there is none to use. Without the lock.
func (d *deviceLogin) refresh(meta O) (string, O) {
	if meta == nil || !truthy(meta["refreshToken"]) || d.clientID == "" {
		return "", nil
	}
	if r, ok := num(meta, "refreshExpiresAt"); ok && r != 0 && r <= nowMs() {
		return "", nil
	}
	now := nowMs()
	a, err := d.post("/login/oauth/access_token", map[string]string{"client_id": d.clientID, "grant_type": "refresh_token", "refresh_token": jsStr(meta["refreshToken"])})
	if err != nil || !truthy(a["access_token"]) {
		return "", nil
	}
	return jsStr(a["access_token"]), loginMeta(a, meta["login"], now)
}
