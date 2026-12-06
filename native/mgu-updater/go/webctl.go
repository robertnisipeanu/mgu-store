package main

// The phone page's side in the daemon (README.md, "Phone page"): its
// server, a child as the web uid, started while it is on; the firewall
// rules that let a phone reach it; and its state.
//
// Where it is served: 127.0.0.1; web_iface's IPv4 address (the car's
// Wi-Fi) while it has one; and the uplink's lease address to the lease's
// router alone while the uplink's status.json says its firewall lets the
// router in on web_port (pagePort). With a phone or Wi-Fi uplink that
// address comes first in urls; with any other uplink, the car's Wi-Fi.
//
// The server child: stdin {"token","port","socket","secret","logFile","logUid"}
// first, then {"addr","uplink":{"addr","from"}|null} whenever either
// changes; stdout {"listening":[...],"error"} and {"log"}. It exits when its
// stdin closes.
//
// The unit's firewall (table ip filter) drops what its input chain does not
// accept, so while enabled rules at the top of that chain accept web_port
// from web_iface and from the uplink's router on the uplink's interface,
// tagged with a comment. Every change removes tagged rules first; they are
// checked every webRuleMs, and whenever the addresses change.

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const nftComment = "mgu-updater-web"

var (
	webUnits     = []string{"mgu-updater", "mgu-uplink", "mgu-app-fallback", "mgu-render", "mgu-render-hmi", "mgu-deploy-verify"}
	webPollMs    = envMs("MGU_WEB_POLL_MS", 5000)
	webRuleMs    = envMs("MGU_WEB_RULE_MS", 30000)
	webRestartMs = envMs("MGU_WEB_RESTART_MS", 5000)
	ifnameRe     = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,15}$`)
	phoneKinds   = []string{"wifi", "rndis", "ncm", "iphone"}
)

var webDefaults = map[string]string{"web_port": "8470", "web_iface": "wlan_bridge", "web_secret": "/run/mgu-updater/web-secret"}

func webSetting(conf map[string]string, k string) string {
	if v := conf[k]; v != "" {
		return v
	}
	return webDefaults[k]
}

type uplinkLinkT struct {
	iface, addr, from string
	phone             bool
}

type webRun struct {
	token      string
	uid, gid   int
	port       int
	iface      string
	addr       string
	uplink     *uplinkLinkT
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	listening  []string
	serveError string
	ruleError  string
	stop       chan struct{}
	restart    *time.Timer
}

// webCtl: guarded by the daemon's lock, but for the firewall queue.
type webCtl struct {
	u      *updater
	run    *webRun
	status O
	nftMu  sync.Mutex // the queue of firewall changes
	nftQ   []func()
	nftRun bool
	stub   *webStub // the test build's stand-in page, else nil
}

// webStub: a stand-in for the page (the test build sets one): it records
// each switch and serves the URLs it is given.
type webStub struct {
	urls    []string
	units   []string
	enabled bool
	calls   []O
}

func newWebCtl(u *updater) *webCtl {
	return &webCtl{u: u, status: O{"enabled": false, "urls": []any{}, "error": nil}}
}

func (w *webCtl) jsFile() string { return filepath.Join(jsDir(), "web.js") }

// has: this updater has a phone page.
func (w *webCtl) has() bool { return w.stub != nil || exists(w.jsFile()) }

var urlTokenRe = regexp.MustCompile(`#.*`)

func (w *webCtl) state() O {
	if st := w.stub; st != nil {
		urls := []any{}
		for _, x := range st.urls {
			urls = append(urls, urlTokenRe.ReplaceAllString(x, ""))
		}
		return O{"enabled": st.enabled, "urls": urls, "error": nil}
	}
	return O{"enabled": w.status["enabled"], "urls": append([]any{}, arr(w.status["urls"])...), "error": w.status["error"]}
}

// accessURLs: the URLs with the token, for the Store's QR code.
func (w *webCtl) accessURLs() []string {
	if st := w.stub; st != nil {
		if st.enabled {
			return st.urls
		}
		return nil
	}
	if w.run == nil {
		return nil
	}
	var out []string
	for _, x := range strList(w.status["urls"]) {
		out = append(out, x+"#t="+w.run.token)
	}
	return out
}

func nft(args ...string) (string, error) {
	out, errOut, err := runCapture(15*time.Second, "nft", args...)
	if err != nil {
		why := strings.TrimSpace(errOut)
		if why == "" {
			why = strings.TrimSpace(err.Error())
		}
		return "", fmt.Errorf("nft %s: %s", strings.Join(args, " "), why)
	}
	return out, nil
}

func ruleKey(iface, from string) string {
	if from != "" {
		return iface + " " + from
	}
	return iface
}

type nftRule struct{ handle, key string }

var (
	handleRe = regexp.MustCompile(`# handle (\d+)\s*$`)
	iifRe    = regexp.MustCompile(`iifname "([^"]+)"`)
	saddrRe  = regexp.MustCompile(`ip saddr (\d+\.\d+\.\d+\.\d+)`)
)

// taggedRules: nil without that chain.
func taggedRules() []nftRule {
	out, err := nft("-a", "list", "chain", "ip", "filter", "input")
	if err != nil {
		return nil
	}
	rules := []nftRule{}
	for _, line := range strings.Split(out, "\n") {
		if !strings.Contains(line, `comment "`+nftComment+`"`) {
			continue
		}
		h := handleRe.FindStringSubmatch(line)
		if h == nil {
			continue
		}
		iface, from := "", ""
		if m := iifRe.FindStringSubmatch(line); m != nil {
			iface = m[1]
		}
		if m := saddrRe.FindStringSubmatch(line); m != nil {
			from = m[1]
		}
		rules = append(rules, nftRule{h[1], ruleKey(iface, from)})
	}
	return rules
}

func deleteRules(rules []nftRule) error {
	for _, r := range rules {
		if _, err := nft("delete", "rule", "ip", "filter", "input", "handle", r.handle); err != nil {
			return err
		}
	}
	return nil
}

type ruleWant struct{ iface, from string }

func ensureRules(want []ruleWant, port int) error {
	have := taggedRules()
	if have == nil {
		return nil
	}
	var hk, wk []string
	for _, r := range have {
		hk = append(hk, r.key)
	}
	for _, x := range want {
		wk = append(wk, ruleKey(x.iface, x.from))
	}
	sort.Strings(hk)
	sort.Strings(wk)
	if strings.Join(hk, ",") == strings.Join(wk, ",") {
		return nil
	}
	if err := deleteRules(have); err != nil {
		return err
	}
	for _, x := range want {
		args := []string{"insert", "rule", "ip", "filter", "input", "iifname", `"` + x.iface + `"`}
		if x.from != "" {
			args = append(args, "ip", "saddr", x.from)
		}
		args = append(args, "tcp", "dport", strconv.Itoa(port), "accept", "comment", `"`+nftComment+`"`)
		if _, err := nft(args...); err != nil {
			return err
		}
	}
	return nil
}

func isIPv4(s string) bool {
	ip := net.ParseIP(s)
	return ip != nil && ip.To4() != nil && !strings.Contains(s, ":")
}

func uplinkLinkOf(conf map[string]string, port int) *uplinkLinkT {
	if conf["lease"] == "" || conf["uplink_status"] == "" {
		return nil
	}
	st, err1 := readJSONObj(conf["uplink_status"])
	l, err2 := readJSONObj(conf["lease"])
	if err1 != nil || err2 != nil {
		return nil
	}
	pp, _ := num(st, "pagePort")
	iface, ip, router := jsStr(l["interface"]), jsStr(l["ip"]), jsStr(l["router"])
	if int(pp) != port || !ifnameRe.MatchString(iface) || !isIPv4(ip) || !isIPv4(router) {
		return nil
	}
	return &uplinkLinkT{iface: iface, addr: ip, from: router, phone: contains(phoneKinds, str(obj(st["device"]), "kind"))}
}

func ifaceAddr(name string) string {
	i, err := net.InterfaceByName(name)
	if err != nil {
		return ""
	}
	addrs, _ := i.Addrs()
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil && !n.IP.IsLoopback() {
			return n.IP.String()
		}
	}
	return ""
}

func (w *webCtl) update(r *webRun) {
	if r != w.run {
		return
	}
	up := ""
	if r.uplink != nil {
		up = r.uplink.addr
	}
	order := []string{r.addr, up}
	if r.uplink != nil && r.uplink.phone {
		order = []string{up, r.addr}
	}
	urls := []any{}
	var seen []string
	for _, a := range order {
		if a != "" && a != "127.0.0.1" && !contains(seen, a) && contains(r.listening, a) {
			seen = append(seen, a)
			urls = append(urls, fmt.Sprintf("http://%s:%d/", a, r.port))
		}
	}
	var e any
	if r.serveError != "" {
		e = r.serveError
	} else if r.ruleError != "" {
		e = r.ruleError
	}
	next := O{"enabled": true, "urls": urls, "error": e}
	if toJSON(next) != toJSON(w.status) {
		w.status = next
		w.u.changed()
		w.u.syncWebURL(false)
	}
}

func (w *webCtl) send(r *webRun, msg O) {
	if r.stdin != nil {
		_, _ = io.WriteString(r.stdin, toJSON(msg)+"\n") // a page that ended is started again by apply
	}
}

func (w *webCtl) links(r *webRun) O {
	var up any
	if r.uplink != nil {
		up = O{"addr": r.uplink.addr, "from": r.uplink.from}
	}
	return O{"addr": orNullStr(r.addr), "uplink": up}
}

func (w *webCtl) spawn(r *webRun) {
	c := exec.Command(nodePath(w.u.conf), w.jsFile(), "serve")
	c.Dir = "/"
	c.Env = []string{}
	c.Stderr = os.Stderr
	if os.Getuid() == 0 {
		c.SysProcAttr = &syscall.SysProcAttr{Credential: &syscall.Credential{Uid: uint32(r.uid), Gid: uint32(r.gid), Groups: []uint32{}}}
	}
	stdin, _ := c.StdinPipe()
	stdout, _ := c.StdoutPipe()
	gone := func(why string) {
		if r.cmd != c {
			return
		}
		r.cmd, r.stdin = nil, nil
		if r != w.run {
			return
		}
		w.u.log(fmt.Sprintf("web: the server stopped (%s); starting it again", why))
		r.listening, r.serveError = nil, fmt.Sprintf("the server stopped (%s)", why)
		w.update(r)
		r.restart = w.u.after(time.Duration(webRestartMs)*time.Millisecond, func() {
			if r == w.run {
				w.spawn(r)
			}
		})
	}
	if err := c.Start(); err != nil {
		r.cmd = c
		gone(err.Error())
		return
	}
	r.cmd, r.stdin = c, stdin
	go func() {
		defer logPanic("phone page output")
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64<<10), 4<<20)
		for sc.Scan() {
			v, err := parseJSON(sc.Bytes())
			msg := obj(v)
			if err != nil || msg == nil {
				continue
			}
			w.u.locked(func() {
				if l, ok := msg["log"]; ok {
					w.u.log("web: " + jsStr(l))
				} else if l, ok := msg["listening"].([]any); ok {
					r.listening = strList(l)
					r.serveError = ""
					if truthy(msg["error"]) {
						r.serveError = jsStr(msg["error"])
					}
					w.update(r)
				}
			})
		}
		werr := c.Wait()
		why := "exit 0"
		if c.ProcessState != nil {
			if ws, ok := c.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				why = sigName(ws.Signal())
			} else {
				why = fmt.Sprintf("exit %d", c.ProcessState.ExitCode())
			}
		} else if werr != nil {
			why = werr.Error()
		}
		w.u.locked(func() { gone(why) })
	}()
	logFile := any(nil)
	if f := w.u.conf["log_file"]; f != "" {
		logFile = f
	}
	w.send(r, O{"token": r.token, "port": r.port, "socket": w.u.conf["socket"], "secret": webSetting(w.u.conf, "web_secret"),
		"logFile": logFile, "logUid": os.Getuid()})
	w.send(r, w.links(r))
}

func (w *webCtl) stopRun() {
	r := w.run
	w.run = nil
	if r == nil {
		return
	}
	close(r.stop)
	if r.restart != nil {
		r.restart.Stop()
	}
	if r.cmd != nil {
		if r.stdin != nil {
			r.stdin.Close()
		}
		if r.cmd.Process != nil {
			r.cmd.Process.Signal(syscall.SIGTERM)
		}
	}
}

// queued: firewall changes one at a time, in the order asked (without the daemon's lock).
// queued: f run after the firewall changes queued before it, one at a time, in order.
func (w *webCtl) queued(f func()) {
	w.nftMu.Lock()
	defer w.nftMu.Unlock()
	w.nftQ = append(w.nftQ, f)
	if !w.nftRun {
		w.nftRun = true
		go w.drainNft()
	}
}

func (w *webCtl) drainNft() {
	for {
		w.nftMu.Lock()
		if len(w.nftQ) == 0 {
			w.nftRun = false
			w.nftMu.Unlock()
			return
		}
		f := w.nftQ[0]
		w.nftQ = w.nftQ[1:]
		w.nftMu.Unlock()
		_ = safeCall("phone page rules", func() error { f(); return nil })
	}
}

// apply: on or off (once at start with the persisted flag: false also removes rules an earlier run left). Locked.
func (w *webCtl) apply(enabled bool) {
	u := w.u
	if st := w.stub; st != nil {
		st.calls = append(st.calls, O{"on": enabled, "uid": u.conf["web_uid"], "gid": u.conf["web_gid"]})
		st.enabled = enabled
		u.changed()
		u.syncWebURL(false)
		return
	}
	w.stopRun()
	port, _ := strconv.Atoi(webSetting(u.conf, "web_port"))
	iface := webSetting(u.conf, "web_iface")
	w.status = O{"enabled": enabled, "urls": []any{}, "error": nil}
	if !enabled {
		u.changed()
		w.queued(func() {
			if err := deleteRules(orRules(taggedRules())); err != nil {
				u.log("web: " + err.Error())
			}
		})
		u.syncWebURL(false)
		return
	}
	tb := make([]byte, 16)
	rand.Read(tb)
	uid, _ := strconv.Atoi(webSetting(u.conf, "web_uid"))
	gid, _ := strconv.Atoi(webSetting(u.conf, "web_gid"))
	r := &webRun{token: hex.EncodeToString(tb), uid: uid, gid: gid, port: port, iface: iface, stop: make(chan struct{})}
	w.run = r
	u.changed()
	if !ifnameRe.MatchString(iface) || !(port > 0 && port < 65536) {
		r.ruleError = fmt.Sprintf("web_iface %s or web_port %d is not valid", iface, port)
		w.update(r)
		return
	}
	if os.Getuid() == 0 && !(r.uid > 0 && r.gid > 0) {
		r.serveError = "no web uid (the updater log says why)"
		w.update(r)
		return
	}
	r.addr = ifaceAddr(iface)
	r.uplink = uplinkLinkOf(u.conf, port)
	w.spawn(r)
	rules := func() []ruleWant {
		out := []ruleWant{{iface: iface}}
		if r.uplink != nil {
			out = append(out, ruleWant{iface: r.uplink.iface, from: r.uplink.from})
		}
		return out
	}
	rule := func() {
		want := rules()
		w.queued(func() {
			var err error
			live := false
			u.locked(func() { live = r == w.run })
			if live {
				err = ensureRules(want, port)
			}
			u.locked(func() {
				if err != nil {
					if r.ruleError != err.Error() {
						u.log("web: " + err.Error())
					}
					r.ruleError = err.Error()
				} else {
					r.ruleError = ""
				}
				w.update(r)
			})
		})
	}
	w.queued(func() {
		if err := deleteRules(orRules(taggedRules())); err != nil {
			u.log("web: " + err.Error())
		}
	})
	rule()
	go func() {
		defer logPanic("phone page rules")
		ruleT := time.NewTicker(time.Duration(webRuleMs) * time.Millisecond)
		pollT := time.NewTicker(time.Duration(webPollMs) * time.Millisecond)
		defer ruleT.Stop()
		defer pollT.Stop()
		for {
			select {
			case <-r.stop:
				return
			case <-ruleT.C:
				u.locked(rule)
			case <-pollT.C:
				u.locked(func() {
					was := linkKey(r)
					r.addr = ifaceAddr(iface)
					r.uplink = uplinkLinkOf(u.conf, port)
					if linkKey(r) != was {
						w.send(r, w.links(r))
						w.update(r)
						rule()
					}
				})
			}
		}
	}()
}

func orRules(r []nftRule) []nftRule {
	if r == nil {
		return []nftRule{}
	}
	return r
}

// journal: `journalctl -u <unit> -n <lines> --no-pager`, lines clamped to 1..1000.
func journal(unit string, lines float64) (string, error) {
	if !contains(webUnits, unit) {
		return "", fmt.Errorf("no journal for %s", unit)
	}
	n := int(lines)
	if n == 0 || lines != lines {
		n = 300
	}
	if n < 1 {
		n = 1
	}
	if n > 1000 {
		n = 1000
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	c := exec.CommandContext(ctx, "journalctl", "-u", unit, "-n", strconv.Itoa(n), "--no-pager")
	var out, errb strings.Builder
	c.Stdout, c.Stderr = &out, &errb
	if err := c.Run(); err != nil {
		why := strings.TrimSpace(errb.String())
		if why == "" {
			why = strings.TrimSpace(err.Error())
		}
		return "", fmt.Errorf("%s", why)
	}
	return out.String(), nil
}

func linkKey(r *webRun) string {
	if r.uplink == nil {
		return r.addr + "|-"
	}
	return fmt.Sprintf("%s|%+v", r.addr, *r.uplink)
}
