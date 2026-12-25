package main

// The phone page's server (README.md, "Phone page"): `mgu-updaterd
// web-serve`, which the daemon starts as web_uid:web_gid with no other
// groups while the page is on (webctl.go). It exits when its stdin closes.
//
//   stdin:  {"token","port","socket","secret","logFile","logUid"} first,
//           then {"addr":"<ipv4>"|null,"uplink":{"addr","from"}|null}
//           whenever either changes (uplink: served to from alone)
//   stdout: {"listening":["127.0.0.1",...],"error":null|"<reason>"},
//           {"log":"<line>"}
//
// HTTP: GET / is the page (web/page.html with web/page.js); /api/* needs
// "Authorization: Bearer <token>":
//   GET  /api/state            the updater's last state
//   GET  /api/logs?src=<s>     {text}; s: "updater" (log_file), one of
//                              webUnits, or one of webLogs (sysreport.go)
//   GET  /api/saved?name=<n> a saved log archive (application/gzip): one the
//                              updater's last state lists in savedLogs
//   GET  /api/icon?id=<id>     the component's icon (its state's "icon", a PNG
//                              the web uid may read, 1 MiB at most)
//   POST /api/op               {op,...}: one of webOps, sent to the updater
//                              with the web secret (update-all: an install of
//                              each of its ids); {ok:true}, the probe's
//                              answer (source-probe), or {error}
// A client with 10 wrong tokens in a minute gets 429 for the rest of it.
//
// Updater socket requests carry "rid"; the updater's direct reply to a
// request (state, error or logs) carries the same rid.

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf16"
)

//go:embed web/page.html
var pageHTML string

//go:embed web/page.js
var pageScript string

const (
	webBodyMax    = 16 * 1024
	webLogTail    = 64 * 1024
	webIconMax    = 1 << 20
	webFailMax    = 10
	webFailWindow = 60 * time.Second
	webRetry      = 5 * time.Second
	webConnMax    = 32
	// longer than the Store waits for a repository's check (its PROBE_MS)
	webAskWait = 35 * time.Second
)

var (
	pngMagic   = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	bearerRe   = regexp.MustCompile(`^Bearer ([0-9a-f]{1,128})$`)
	apiPathRe  = regexp.MustCompile(`^/api/(state|logs|op|icon|saved)$`)
	jsonTypeRe = regexp.MustCompile(`^application/json\b`)
	notHostRe  = regexp.MustCompile(`^(?:0|22[4-9]|2[3-5]\d)\.`)
)

// webPage: the page with its log choices and script; webPageCSP lets in that script alone.
var webPage, webPageCSP = func() (string, string) {
	opts := `<option value="updater">mgu-updater.log</option>`
	for _, u := range append(append([]string{}, webUnits...), webLogs...) {
		opts += fmt.Sprintf(`<option value="%s">%s</option>`, html.EscapeString(u), html.EscapeString(u))
	}
	page := strings.Replace(strings.Replace(pageHTML, "{{logs}}", opts, 1), "{{script}}", pageScript, 1)
	sum := sha256.Sum256([]byte(pageScript))
	csp := "default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) +
		"'; connect-src 'self'; img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
	return page, csp
}()

// jsLen: a string's length as JavaScript counts it (UTF-16 units).
func jsLen(s string) int { return len(utf16.Encode([]rune(s))) }

func webStr(v any, max int) bool {
	s, ok := v.(string)
	return ok && s != "" && jsLen(s) <= max
}

func isBool(v any) bool { _, ok := v.(bool); return ok }

// sourceFields: where a source is read, as source-add and source-edit take it.
func sourceFields(b O) O {
	if b["type"] == "github" && webStr(b["repo"], 256) {
		if _, has := b["channel"]; has && !webStr(b["channel"], 256) {
			return nil
		}
		o := O{"type": "github", "repo": b["repo"]}
		if webStr(b["channel"], 256) {
			o["channel"] = b["channel"]
		}
		return o
	}
	if b["type"] == "https" && webStr(b["url"], 2048) {
		return O{"type": "https", "url": b["url"]}
	}
	return nil
}

// webOps: the requests the page may send, each reduced to the fields it may
// carry (nil: refused); the updater checks their values.
var webOps = map[string]func(b O) O{
	"home-list":    noFields,
	"home-preview": idField("uid", 5),
	"home-cancel":  idField("key", 64),
	"home-queue": func(b O) O {
		if !webStr(b["uid"], 5) || !webStr(b["key"], 64) {
			return nil
		}
		return O{"uid": b["uid"], "key": b["key"]}
	},
	"source-add": sourceFields,
	"source-edit": func(b O) O {
		if !webStr(b["id"], 256) {
			return nil
		}
		o := O{"id": b["id"]}
		if name, has := b["name"]; has {
			if name != "" && !webStr(name, 64) {
				return nil
			}
			o["name"] = name
		}
		if _, has := b["type"]; has {
			address := sourceFields(b)
			if address == nil {
				return nil
			}
			o = merged(o, address)
		}
		return o
	},
	"source-probe": func(b O) O {
		if !webStr(b["repo"], 256) {
			return nil
		}
		o := O{"repo": b["repo"]}
		if webStr(b["id"], 256) {
			o["id"] = b["id"]
		}
		return o
	},
	"source-remove": idField("id", 256),
	"login-start":   noFields,
	"login-cancel":  noFields,
	"token-add": func(b O) O {
		if !webStr(b["token"], 4096) {
			return nil
		}
		if _, has := b["label"]; has && !webStr(b["label"], 64) {
			return nil
		}
		o := O{"token": strings.TrimSpace(b["token"].(string))}
		if webStr(b["label"], 64) {
			o["label"] = strings.TrimSpace(b["label"].(string))
		}
		return o
	},
	"token-remove": idField("id", 64),
	"dns-set":      idField("server", 15),
	"dns-test":     noFields,
	"proxy-set": func(b O) O {
		if s, ok := b["url"].(string); ok && jsLen(s) <= 2048 {
			return O{"url": strings.TrimSpace(s)}
		}
		return nil
	},
	"check":   noFields,
	"install": idField("id", 128),
	// an install of each, asked together
	"update-all": func(b O) O {
		list, ok := b["ids"].([]any)
		if !ok || len(list) == 0 || len(list) > 128 {
			return nil
		}
		for _, x := range list {
			if !webStr(x, 128) {
				return nil
			}
		}
		return O{"ids": list}
	},
	// tools: the ones only it requires, removed with it
	"uninstall": func(b O) O {
		if !webStr(b["id"], 128) {
			return nil
		}
		o := O{"id": b["id"]}
		if t, has := b["tools"]; has {
			list, ok := t.([]any)
			if !ok || len(list) > 32 {
				return nil
			}
			for _, x := range list {
				if !webStr(x, 128) {
					return nil
				}
			}
			if len(list) > 0 {
				o["tools"] = list
			}
		}
		return o
	},
	"rollback": idField("id", 128),
	"setup":    idField("id", 128),
	"cancel": func(b O) O {
		if b["all"] == true {
			return O{"all": true}
		}
		return idField("id", 128)(b)
	},
	"safe-mode-off": noFields,
	"stats":         boolField("on"),
	"wifi-enable":   boolField("on"),
	"wifi-5ghz":     boolField("on"),
	"wifi-scan":     noFields,
	"wifi-connect": func(b O) O {
		if !webStr(b["ssid"], 64) {
			return nil
		}
		if _, has := b["psk"]; has && !webStr(b["psk"], 63) {
			return nil
		}
		o := O{"ssid": b["ssid"]}
		if webStr(b["psk"], 63) {
			o["psk"] = b["psk"]
		}
		return o
	},
	"wifi-forget": idField("ssid", 64),
	"uplink-prefer": func(b O) O {
		if s, ok := b["kind"].(string); ok && jsLen(s) <= 16 {
			return O{"kind": s}
		}
		return nil
	},
	"usb-phone": boolField("on"),
}

func noFields(O) O { return O{} }

func idField(k string, max int) func(O) O {
	return func(b O) O {
		if webStr(b[k], max) {
			return O{k: b[k]}
		}
		return nil
	}
}

func boolField(k string) func(O) O {
	return func(b O) O {
		if isBool(b[k]) {
			return O{k: b[k]}
		}
		return nil
	}
}

type webServeConf struct {
	Token   string  `json:"token"`
	Port    int     `json:"port"`
	Socket  string  `json:"socket"`
	Secret  string  `json:"secret"`
	LogFile *string `json:"logFile"`
	LogUID  int     `json:"logUid"`
}

type webLinks struct {
	Addr   *string `json:"addr"`
	Uplink *struct {
		Addr string `json:"addr"`
		From string `json:"from"`
	} `json:"uplink"`
}

type webServer struct {
	cfg       webServeConf
	tokenHash [32]byte
	outMu     sync.Mutex

	// only: host -> the one client address it serves; its own lock, as
	// Accept reads it while sync, holding mu, waits in Close for Accept
	onlyMu sync.Mutex
	only   map[string]string

	updMu     sync.Mutex // one write to upd at a time, its deadline with it
	mu        sync.Mutex // guards what follows
	upd       net.Conn
	lastState []byte
	icons     map[string]string // component id -> its icon file, from the last state
	rid       int
	pending   map[string]chan O
	fails     map[string]*webFail
	want      []string // the hosts served: 127.0.0.1 always, the hotspot's and uplink's addresses while there are
	servers   map[string]*http.Server
	bindError string
	retry     *time.Timer
}

type webFail struct {
	n     int
	since time.Time
}

func webServeMain() int {
	s := &webServer{icons: map[string]string{}, pending: map[string]chan O{}, fails: map[string]*webFail{},
		want: []string{"127.0.0.1"}, only: map[string]string{}, servers: map[string]*http.Server{}}
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 64<<10), 1<<20)
	started := false
	for in.Scan() {
		line := in.Bytes()
		if !started {
			if json.Unmarshal(line, &s.cfg) != nil {
				continue
			}
			started = true
			s.tokenHash = sha256.Sum256([]byte(s.cfg.Token))
			go s.connectUpdater()
			s.mu.Lock()
			s.sync()
			s.mu.Unlock()
			continue
		}
		var probe map[string]json.RawMessage
		var l webLinks
		if json.Unmarshal(line, &probe) != nil || probe["addr"] == nil || json.Unmarshal(line, &l) != nil {
			continue
		}
		s.mu.Lock()
		s.setLinks(l)
		s.sync()
		s.mu.Unlock()
	}
	return 0
}

func (s *webServer) emit(o O) {
	s.outMu.Lock()
	defer s.outMu.Unlock()
	if _, err := os.Stdout.WriteString(toJSON(o) + "\n"); err != nil {
		os.Exit(0) // the updater has exited
	}
}

func (s *webServer) say(line string) { s.emit(O{"log": line}) }

func isIPv4Text(a string) bool {
	ip := net.ParseIP(a)
	return ip != nil && ip.To4() != nil && !strings.Contains(a, ":")
}

// setLinks: an uplink address that is no host's own (0.x, multicast,
// broadcast) or is another one served (a lease's mistake) is left out.
func (s *webServer) setLinks(l webLinks) {
	addr := ""
	if l.Addr != nil {
		addr = *l.Addr
	}
	up := l.Uplink
	if up != nil && (!isIPv4Text(up.Addr) || !isIPv4Text(up.From) || notHostRe.MatchString(up.Addr) || up.Addr == addr || up.Addr == "127.0.0.1") {
		up = nil
	}
	only := map[string]string{}
	s.want = []string{"127.0.0.1"}
	if addr != "" {
		s.want = append(s.want, addr)
	}
	if up != nil {
		s.want = append(s.want, up.Addr)
		only[up.Addr] = up.From
	}
	s.onlyMu.Lock()
	s.only = only
	s.onlyMu.Unlock()
}

/* -- the updater socket: one connection, state cached, replies by rid -- */

func (s *webServer) connectUpdater() {
	for {
		c, err := net.Dial("unix", s.cfg.Socket)
		if err == nil {
			s.mu.Lock()
			s.upd = c
			s.mu.Unlock()
			// the state at once, with every language's texts
			if _, err = io.WriteString(c, toJSON(O{"op": "hello"})+"\n"); err == nil {
				s.readUpdater(c)
			}
			c.Close()
			s.mu.Lock()
			s.upd, s.lastState, s.icons = nil, nil, map[string]string{}
			for id, ch := range s.pending {
				delete(s.pending, id)
				close(ch)
			}
			s.mu.Unlock()
		}
		time.Sleep(2 * time.Second)
	}
}

func (s *webServer) readUpdater(c net.Conn) {
	r := bufio.NewReaderSize(c, 64<<10)
	for {
		line, err := readLine(r, 8<<20)
		if err != nil {
			return
		}
		v, err := parseJSON(line)
		msg := obj(v)
		if err != nil || msg == nil {
			continue
		}
		s.mu.Lock()
		if msg["type"] == "state" {
			s.lastState = line
			s.icons = map[string]string{}
			comps, _ := msg["components"].([]any)
			for _, x := range comps {
				c, _ := x.(map[string]any)
				id, _ := c["id"].(string)
				icon, _ := c["icon"].(string)
				if id != "" && strings.HasPrefix(icon, "/") {
					s.icons[id] = icon
				}
			}
		}
		if id, ok := msg["rid"].(string); ok {
			if ch := s.pending[id]; ch != nil {
				delete(s.pending, id)
				ch <- msg
			}
		}
		s.mu.Unlock()
	}
}

// readLine: one line without its newline; an error past max bytes.
func readLine(r *bufio.Reader, max int) ([]byte, error) {
	var buf []byte
	for {
		part, err := r.ReadSlice('\n')
		buf = append(buf, part...)
		if len(buf) > max {
			return nil, errors.New("line too long")
		}
		if err == nil {
			return bytes.TrimSuffix(buf, []byte("\n")), nil
		}
		if err != bufio.ErrBufferFull {
			return nil, err
		}
	}
}

func (s *webServer) ask(req O) (O, error) {
	msgs, err := s.askAll([]O{req})
	if err != nil {
		return nil, err
	}
	return msgs[0], nil
}

// askAll: the updater's direct replies to reqs, written to it in one write,
// so that a request asked after them reaches it after all of them.
func (s *webServer) askAll(reqs []O) ([]O, error) {
	secret, err := os.ReadFile(s.cfg.Secret)
	s.mu.Lock()
	c := s.upd
	if c == nil {
		s.mu.Unlock()
		return nil, errors.New("the updater is not running")
	}
	if err != nil {
		s.mu.Unlock()
		return nil, errors.New("no web secret from the updater")
	}
	ids := make([]string, len(reqs))
	chs := make([]chan O, len(reqs))
	var lines strings.Builder
	for i, req := range reqs {
		s.rid++
		ids[i], chs[i] = "w"+strconv.Itoa(s.rid), make(chan O, 1)
		s.pending[ids[i]] = chs[i]
		msg := O{}
		for k, v := range req {
			msg[k] = v
		}
		msg["secret"], msg["rid"] = strings.TrimSpace(string(secret)), ids[i]
		lines.WriteString(toJSON(msg) + "\n")
	}
	s.mu.Unlock()
	s.updMu.Lock()
	_ = c.SetWriteDeadline(time.Now().Add(webAskWait))
	if _, err := io.WriteString(c, lines.String()); err != nil {
		c.Close() // the reader sees it and lets every pending request go
	}
	s.updMu.Unlock()
	t := time.NewTimer(webAskWait)
	defer t.Stop()
	msgs := make([]O, len(reqs))
	for i, ch := range chs {
		select {
		case m, ok := <-ch:
			if !ok {
				return nil, errors.New("the updater went away")
			}
			msgs[i] = m
		case <-t.C:
			s.mu.Lock()
			for _, id := range ids {
				delete(s.pending, id)
			}
			s.mu.Unlock()
			return nil, errors.New("the updater did not answer")
		}
	}
	return msgs, nil
}

/* -- files the web uid reads -- */

// ownedTail: the last max bytes of file, when it is a regular file of uid.
func ownedTail(file string, max int64, uid int) string {
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil {
		return ""
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); !ok || !st.Mode().IsRegular() || int(sys.Uid) != uid {
		return ""
	}
	n := min(st.Size(), max)
	b := make([]byte, n)
	got, _ := f.ReadAt(b, st.Size()-n)
	return string(b[:got])
}

// updaterLogTail: the end of the updater's log file, with the end of its .1
// before it, each read only when uid owns it.
func updaterLogTail(file string, uid int) string {
	if file == "" {
		return ""
	}
	now := ownedTail(file, webLogTail, uid)
	before := ""
	if len(now) < webLogTail {
		before = ownedTail(file+".1", int64(webLogTail-len(now)), uid)
	}
	return before + now
}

func (s *webServer) updaterLog() string {
	if s.cfg.LogFile == nil {
		return ""
	}
	return updaterLogTail(*s.cfg.LogFile, s.cfg.LogUID)
}

func readIcon(file string) []byte {
	f, err := os.OpenFile(file, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil
	}
	defer func() { _ = f.Close() }()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() < int64(len(pngMagic)) || st.Size() > webIconMax {
		return nil
	}
	b := make([]byte, st.Size())
	if n, _ := f.ReadAt(b, 0); int64(n) != st.Size() {
		return nil
	}
	if !bytes.HasPrefix(b, pngMagic) {
		return nil
	}
	return b
}

/* -- HTTP -- */

func (s *webServer) limited(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.fails[ip]
	return f != nil && time.Since(f.since) < webFailWindow && f.n >= webFailMax
}

func (s *webServer) failed(ip string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.fails[ip]
	if f == nil || time.Since(f.since) >= webFailWindow {
		if len(s.fails) >= 1024 {
			s.fails = map[string]*webFail{}
		}
		f = &webFail{since: time.Now()}
		s.fails[ip] = f
	}
	f.n++
}

func (s *webServer) authorised(r *http.Request) bool {
	m := bearerRe.FindStringSubmatch(r.Header.Get("Authorization"))
	if m == nil {
		return false
	}
	h := sha256.Sum256([]byte(m[1]))
	return subtle.ConstantTimeCompare(h[:], s.tokenHash[:]) == 1
}

func reply(w http.ResponseWriter, code int, typ string, body []byte, extra map[string]string) {
	h := w.Header()
	h.Set("Content-Type", typ)
	h.Set("Content-Length", strconv.Itoa(len(body)))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	for k, v := range extra {
		h.Set(k, v)
	}
	w.WriteHeader(code)
	_, _ = w.Write(body)
}

func replyJSON(w http.ResponseWriter, code int, o O) {
	reply(w, code, "application/json; charset=utf-8", []byte(toJSON(o)), nil)
}

func (s *webServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.EscapedPath()
	if path == "/" && (r.Method == "GET" || r.Method == "HEAD") {
		reply(w, 200, "text/html; charset=utf-8", []byte(webPage), map[string]string{"Content-Security-Policy": webPageCSP})
		return
	}
	if !apiPathRe.MatchString(path) {
		replyJSON(w, 404, O{"error": "not found"})
		return
	}
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	if s.limited(ip) {
		replyJSON(w, 429, O{"error": "too many attempts"})
		return
	}
	if !s.authorised(r) {
		if r.Header.Get("Authorization") != "" {
			s.failed(ip) // a wrong token; a request without one guesses nothing
		}
		replyJSON(w, 401, O{"error": "scan the code in the Store"})
		return
	}
	q := r.URL.Query()
	switch {
	case path == "/api/state" && r.Method == "GET":
		s.mu.Lock()
		st := s.lastState
		s.mu.Unlock()
		if st != nil {
			reply(w, 200, "application/json; charset=utf-8", st, nil)
		} else {
			replyJSON(w, 503, O{"error": "the updater is not running"})
		}
	case path == "/api/icon" && r.Method == "GET":
		s.mu.Lock()
		file := s.icons[q.Get("id")]
		s.mu.Unlock()
		if png := readIcon(file); file != "" && png != nil {
			reply(w, 200, "image/png", png, nil)
		} else {
			replyJSON(w, 404, O{"error": "no icon"})
		}
	case path == "/api/logs" && r.Method == "GET":
		src := q.Get("src")
		switch {
		case src == "updater":
			replyJSON(w, 200, O{"text": s.updaterLog()})
		case contains(webUnits, src) || contains(webLogs, src):
			msg, err := s.ask(O{"op": "logs", "unit": src, "lines": 300})
			switch {
			case err != nil:
				replyJSON(w, 502, O{"error": err.Error()})
			case msg["type"] == "logs":
				replyJSON(w, 200, O{"text": jsStr(orDefault(msg["text"], ""))})
			default:
				replyJSON(w, 502, O{"error": jsStr(orDefault(msg["error"], "no log"))})
			}
		default:
			replyJSON(w, 400, O{"error": "unknown log"})
		}
	case path == "/api/saved" && r.Method == "GET":
		s.saved(w, q.Get("name"))
	case path == "/api/op" && r.Method == "POST":
		s.op(w, r)
	default:
		replyJSON(w, 405, O{"error": "method not allowed"})
	}
}

// saved: a saved log archive the last state lists, from the updater.
func (s *webServer) saved(w http.ResponseWriter, name string) {
	s.mu.Lock()
	st := s.lastState
	s.mu.Unlock()
	listed := false
	if v, err := parseJSON(st); err == nil && savedLogRe.MatchString(name) {
		for _, l := range arr(obj(v)["savedLogs"]) {
			listed = listed || obj(l)["name"] == name
		}
	}
	if !listed {
		replyJSON(w, 404, O{"error": "no saved log"})
		return
	}
	msg, err := s.ask(O{"op": "logs-read", "name": name})
	if err != nil {
		replyJSON(w, 502, O{"error": err.Error()})
		return
	}
	data, derr := base64.StdEncoding.DecodeString(str(msg, "data"))
	if msg["type"] != "logs-file" || msg["name"] != name || derr != nil {
		replyJSON(w, 502, O{"error": jsStr(orDefault(msg["error"], "no saved log"))})
		return
	}
	reply(w, 200, "application/gzip", data, map[string]string{"Content-Disposition": `attachment; filename="` + name + `"`})
}

func orDefault(v any, d string) any {
	if !truthy(v) {
		return d
	}
	return v
}

func (s *webServer) op(w http.ResponseWriter, r *http.Request) {
	if !jsonTypeRe.MatchString(r.Header.Get("Content-Type")) {
		replyJSON(w, 415, O{"error": "JSON only"})
		return
	}
	text, err := io.ReadAll(http.MaxBytesReader(w, r.Body, webBodyMax))
	if err != nil {
		replyJSON(w, 413, O{"error": "request too large"})
		return
	}
	v, _ := parseJSON(text)
	body := obj(v)
	name, _ := body["op"].(string)
	shape := webOps[name]
	var fields O
	if shape != nil {
		fields = shape(body)
	}
	if fields == nil {
		replyJSON(w, 400, O{"error": "not a request the page can make"})
		return
	}
	fields["op"] = name
	reqs := []O{fields}
	if name == "update-all" {
		reqs = nil
		for _, id := range fields["ids"].([]any) {
			if strings.HasPrefix(jsStr(id), recorderID+"@") {
				replyJSON(w, 400, O{"error": "Drive Recorder needs an individual install"})
				return
			}
			reqs = append(reqs, O{"op": "install", "id": id})
		}
	}
	msgs, err := s.askAll(reqs)
	var msg O
	for _, m := range msgs {
		if msg == nil || (m["type"] == "error" && msg["type"] != "error") {
			msg = m
		}
	}
	switch {
	case err != nil:
		replyJSON(w, 502, O{"error": err.Error()})
	case msg["type"] == "error":
		replyJSON(w, 422, O{"error": jsStr(orDefault(msg["error"], "refused"))})
	case msg["type"] == "homes":
		replyJSON(w, 200, msg)
	case msg["type"] == "probe":
		out := O{}
		for _, k := range []string{"repo", "name", "status", "error", "releases", "tags", "defaultBranch", "branches", "more"} {
			if v, ok := msg[k]; ok {
				out[k] = v
			}
		}
		replyJSON(w, 200, out)
	default:
		replyJSON(w, 200, O{"ok": true})
	}
}

/* -- listening -- */

// sync: a server on each wanted host, none on the others; a host that
// cannot be listened on is tried again after webRetry. Called locked.
func (s *webServer) sync() {
	if s.retry != nil {
		s.retry.Stop()
		s.retry = nil
	}
	for host, srv := range s.servers {
		if !contains(s.want, host) {
			delete(s.servers, host)
			_ = srv.Close()
		}
	}
	s.bindError = ""
	for _, host := range s.want {
		if s.servers[host] != nil {
			continue
		}
		addr := net.JoinHostPort(host, strconv.Itoa(s.cfg.Port))
		ln, err := net.Listen("tcp4", addr)
		if err != nil {
			s.listenFailed(addr, err)
			continue
		}
		// a request may wait webAskWait for the updater
		srv := &http.Server{Handler: s, ReadHeaderTimeout: webAskWait + 10*time.Second, WriteTimeout: webAskWait + 10*time.Second,
			IdleTimeout: 5 * time.Second, MaxHeaderBytes: 16 << 10, ErrorLog: log.New(io.Discard, "", 0)}
		s.servers[host] = srv
		s.say("listening on " + addr)
		go func() {
			err := srv.Serve(&webLimitListener{Listener: ln, host: host, s: s, sem: make(chan struct{}, webConnMax)})
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.servers[host] == srv {
				delete(s.servers, host)
				s.listenFailed(addr, err)
				s.report()
			}
		}()
	}
	s.report()
}

// listenFailed: says why, and has sync try again after webRetry. Called locked.
func (s *webServer) listenFailed(addr string, err error) {
	s.bindError = fmt.Sprintf("cannot listen on %s: %s", addr, listenWhy(err))
	s.say(s.bindError)
	if s.retry == nil {
		s.retry = time.AfterFunc(webRetry, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.sync()
		})
	}
}

func listenWhy(err error) string {
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno.Error()
	}
	return err.Error()
}

// report: the hosts listened on, called locked.
func (s *webServer) report() {
	listening := []any{}
	for _, h := range s.want {
		if s.servers[h] != nil {
			listening = append(listening, h)
		}
	}
	var e any
	if s.bindError != "" {
		e = s.bindError
	}
	s.emit(O{"listening": listening, "error": e})
}

// webLimitListener: at most webConnMax connections at a time; on an
// uplink address, only from its router.
type webLimitListener struct {
	net.Listener
	host string
	s    *webServer
	sem  chan struct{}
}

func (l *webLimitListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		l.s.onlyMu.Lock()
		from := l.s.only[l.host]
		l.s.onlyMu.Unlock()
		if from != "" {
			if ip, _, _ := net.SplitHostPort(c.RemoteAddr().String()); ip != from {
				c.Close()
				continue
			}
		}
		select {
		case l.sem <- struct{}{}:
			return &webConn{Conn: c, release: func() { <-l.sem }}, nil
		default:
			c.Close()
		}
	}
}

type webConn struct {
	net.Conn
	once    sync.Once
	release func()
}

func (c *webConn) Close() error {
	c.once.Do(c.release)
	return c.Conn.Close()
}
