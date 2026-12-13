package main

// The internet for one repo build that declares it (mgu-repo.json
// "network"; README.md, "Building on the unit"): an HTTP proxy on
// 127.0.0.1, run by the updater as a child process under the fetch uid,
// the one identity the apps-only uplink lets out. The build itself, as the
// build uid, has no route out but this.
//
// stdin: one JSON job
//   { token, uid, dns: ["1.2.3.4", ...], lease, maxBytes, connectMs, idleMs, open, proxy }
//   token: the password every request carries (Proxy-Authorization: Basic,
//   any user name); uid: the only uid whose connections are served (read
//   from /proc/net/tcp; not checked where that file is missing); dns: the
//   uplink lease's servers (empty: the system resolver); lease: the
//   uplink's lease file, read again for each connection: its dns servers
//   replace dns, and without one the connection is refused; maxBytes: the
//   most that may pass, both ways, in all; connectMs: how long the name
//   lookup and the TCP connection may take together (15 s); idleMs: how
//   long a connection may go without data; open (the tests only): any port
//   and address; proxy: the updater's proxy setting, which every connection
//   goes through.
// stdout: one JSON line per event
//   { listening: <port> }
//   { request: "CONNECT host:443" | "GET http://host/..." }
//   { refused: "<why>" }
//
// Served: CONNECT to port 443, and plain http GET/HEAD to port 80, to host
// names that resolve to public IPv4 addresses (no address literal, nothing
// private, loopback, link-local or shared); through a proxy, also to names
// the lease's servers cannot look up. It runs until the updater stops it.

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var hostRe = regexp.MustCompile(`(?i)^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$`)
var connectRe = regexp.MustCompile(`^([^:\s]+):(\d+)$`)

type proxyJob struct {
	Token     any      `json:"token"`
	UID       *float64 `json:"uid"`
	DNS       []string `json:"dns"`
	Lease     string   `json:"lease"`
	MaxBytes  float64  `json:"maxBytes"`
	ConnectMs float64  `json:"connectMs"`
	IdleMs    float64  `json:"idleMs"`
	Open      bool     `json:"open"`
	Proxy     string   `json:"proxy"`
}

type refusal struct{ msg string }

func (r *refusal) Error() string { return r.msg }

// isPublic: whether a dotted IPv4 address is a public one.
func isPublic(ip string) bool {
	parts := strings.Split(ip, ".")
	if len(parts) != 4 {
		return false
	}
	var p [4]int
	for i, s := range parts {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 || n > 255 {
			return false
		}
		p[i] = n
	}
	a, b := p[0], p[1]
	return !(a == 0 || a == 10 || a == 127 || a >= 224 || (a == 100 && b >= 64 && b <= 127) ||
		(a == 169 && b == 254) || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) ||
		(a == 192 && b == 0) || (a == 198 && (b == 18 || b == 19)))
}

type buildProxy struct {
	job       proxyJob
	token     []byte
	connectMs int
	idle      time.Duration
	passed    atomic.Int64
	port      int
}

func (p *buildProxy) emit(obj map[string]any) { emitLine(obj) }

// count: whether n more bytes stay within maxBytes.
func (p *buildProxy) count(n int) bool {
	return p.passed.Add(int64(n)) <= int64(p.job.MaxBytes)
}

// lookup: host's first public IPv4 address through the lease's servers as
// they are now, else job.dns; the servers used. A *refusal: host is not to
// be reached at all.
func (p *buildProxy) lookup(ctx context.Context, host string) (string, dnsConfig, error) {
	if len(host) > 253 || !hostRe.MatchString(host) {
		return "", dnsConfig{}, &refusal{host + ": not a host name"}
	}
	dns := dnsConfig{Servers: p.job.DNS}
	if p.job.Lease != "" {
		dns = leaseDNS(p.job.Lease)
	} else if dns.Servers == nil {
		dns.Servers = []string{}
	}
	if dns.Servers == nil {
		return "", dns, &refusal{"no internet (the uplink is down)"}
	}
	var addrs []string
	var err error
	if len(dns.Servers) > 0 {
		addrs, err = resolve4(ctx, dns, host)
	} else {
		var ips []net.IP
		ips, err = net.DefaultResolver.LookupIP(ctx, "ip4", host)
		for _, ip := range ips {
			addrs = append(addrs, ip.String())
		}
		if err != nil {
			err = &dnsError{code: errCode(err), host: host}
		}
	}
	if err != nil {
		return "", dns, err
	}
	for _, a := range addrs {
		if p.job.Open || isPublic(a) {
			return a, dns, nil
		}
	}
	return "", dns, &refusal{host + ": no public address"}
}

// connectTo: a connection to host:port within connectMs, through the
// proxy setting when there is one (which looks host up itself: a name the
// lease's servers give only addresses that are not public is refused all
// the same, one they cannot look up is left to the proxy).
func (p *buildProxy) connectTo(host string, port int) (net.Conn, error) {
	deadline := time.Now().Add(time.Duration(p.connectMs) * time.Millisecond)
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	defer cancel()
	// past the deadline, whether or not the context has said so yet (a dial checks the time itself)
	late := func() bool { return ctx.Err() != nil || !time.Now().Before(deadline) }
	why := fmt.Sprintf("no connection in %d s", (p.connectMs+500)/1000)
	ip, dns, err := p.lookup(ctx, host)
	if late() {
		return nil, fmt.Errorf("%s: %s", host, why)
	}
	if _, refused := err.(*refusal); err != nil && (refused || p.job.Proxy == "") {
		return nil, err
	}
	if p.job.Proxy == "" {
		var d net.Dialer
		addr := net.JoinHostPort(ip, strconv.Itoa(port))
		c, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			if late() {
				return nil, fmt.Errorf("%s: %s", host, why)
			}
			code := errCode(err)
			if code == "" {
				code = err.Error()
			}
			return nil, fmt.Errorf("connect %s %s", code, addr)
		}
		return c, nil
	}
	spec, perr := parseProxy(p.job.Proxy)
	if perr != nil {
		return nil, fmt.Errorf("proxy setting: %s", perr.Error())
	}
	c, err := openTunnel(ctx, spec, host, port, lookupVia(dns))
	if err != nil {
		if late() {
			return nil, proxyFailure(spec, why, false)
		}
		return nil, err
	}
	return c, nil
}

// peerUID: the uid owning the local end 127.0.0.1:port of a connection to
// us, from /proc/net/tcp; -2 where that cannot be read, -1 when not found.
func peerUID(port, ourPort int) int {
	b, err := os.ReadFile("/proc/net/tcp")
	if err != nil {
		return -2
	}
	local := fmt.Sprintf("0100007F:%04X", port)
	remote := fmt.Sprintf("0100007F:%04X", ourPort)
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) > 7 && f[1] == local && f[2] == remote {
			n, _ := strconv.Atoi(f[7])
			return n
		}
	}
	return -1
}

func (p *buildProxy) allowed(req *http.Request, c net.Conn) string {
	auth := req.Header.Get("Proxy-Authorization")
	m := regexp.MustCompile(`^Basic (.+)$`).FindStringSubmatch(auth)
	given := []byte{}
	if m != nil {
		up, _ := base64.StdEncoding.DecodeString(m[1])
		s := string(up)
		given = []byte(s[strings.Index(s, ":")+1:])
	}
	if m == nil || len(given) != len(p.token) || subtle.ConstantTimeCompare(given, p.token) != 1 {
		return "no or wrong proxy password"
	}
	if addr, ok := c.RemoteAddr().(*net.TCPAddr); ok {
		uid := peerUID(addr.Port, p.port)
		want := -3
		if p.job.UID != nil {
			want = int(*p.job.UID)
		}
		if uid != -2 && uid != want {
			return fmt.Sprintf("connection from uid %d", uid)
		}
	}
	return ""
}

func closeWrite(c net.Conn) {
	if pc, ok := c.(*prefixConn); ok {
		c = pc.Conn
	}
	if tc, ok := c.(*net.TCPConn); ok {
		_ = tc.CloseWrite() // the other direction ends the tunnel all the same
	} else {
		c.Close()
	}
}

func (p *buildProxy) serveConn(c net.Conn) {
	defer c.Close()
	br := bufio.NewReader(c)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if req.Method == "CONNECT" {
		p.serveConnect(c, br, req)
		return
	}
	p.serveGet(c, req)
}

func (p *buildProxy) serveConnect(c net.Conn, br *bufio.Reader, req *http.Request) {
	refuse := func(code int, text string) {
		p.emit(map[string]any{"refused": text})
		fmt.Fprintf(c, "HTTP/1.1 %d %s\r\n\r\n", code, strings.NewReplacer("\r", " ", "\n", " ").Replace(text))
	}
	if why := p.allowed(req, c); why != "" {
		refuse(407, why)
		return
	}
	m := connectRe.FindStringSubmatch(req.RequestURI)
	if m == nil || (!p.job.Open && m[2] != "443") {
		refuse(403, "CONNECT only to port 443: "+req.RequestURI)
		return
	}
	p.emit(map[string]any{"request": "CONNECT " + m[1] + ":" + m[2]})
	port, _ := strconv.Atoi(m[2])
	up, err := p.connectTo(m[1], port)
	if err != nil {
		refuse(502, err.Error())
		return
	}
	defer up.Close()
	if _, err := io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	// no data either way for idleMs ends the tunnel
	var once sync.Once
	kill := func() { once.Do(func() { up.Close(); c.Close() }) }
	wd := time.AfterFunc(p.idle, kill)
	defer wd.Stop()
	pipe := func(dst net.Conn, src io.Reader, done chan<- struct{}) {
		defer close(done)
		buf := make([]byte, 32<<10)
		for {
			n, err := src.Read(buf)
			if n > 0 {
				wd.Reset(p.idle)
				if !p.count(n) {
					p.emit(map[string]any{"refused": fmt.Sprintf("more than %d bytes", int64(p.job.MaxBytes))})
					kill()
					return
				}
				if _, werr := dst.Write(buf[:n]); werr != nil {
					kill()
					return
				}
				wd.Reset(p.idle)
			}
			if err != nil {
				if err == io.EOF {
					closeWrite(dst)
				} else {
					kill()
				}
				return
			}
		}
	}
	d1, d2 := make(chan struct{}), make(chan struct{})
	go pipe(c, up, d1)
	// what the client sent after its CONNECT is the upstream's first bytes
	go pipe(up, io.MultiReader(io.LimitReader(br, int64(br.Buffered())), c), d2)
	<-d1
	<-d2
}

func (p *buildProxy) serveGet(c net.Conn, req *http.Request) {
	refused := false
	headersSent := false
	refuse := func(code int, text string) {
		if refused {
			return
		}
		refused = true
		p.emit(map[string]any{"refused": text})
		if headersSent {
			c.Close()
			return
		}
		body := text + "\n"
		fmt.Fprintf(c, "HTTP/1.1 %d %s\r\nContent-Type: text/plain\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			code, http.StatusText(code), len(body), body)
	}
	if why := p.allowed(req, c); why != "" {
		refuse(407, why)
		return
	}
	target, err := url.Parse(req.RequestURI)
	if err != nil || target.Scheme != "http" || target.Host == "" || (!p.job.Open && target.Port() != "" && target.Port() != "80") ||
		(req.Method != "GET" && req.Method != "HEAD") {
		refuse(403, fmt.Sprintf("only http GET and HEAD to port 80, and CONNECT to port 443: %s %s", req.Method, req.RequestURI))
		return
	}
	p.emit(map[string]any{"request": fmt.Sprintf("%s http://%s%s", req.Method, target.Hostname(), target.EscapedPath())})
	port := 80
	if target.Port() != "" {
		port, _ = strconv.Atoi(target.Port())
	}
	up, err := p.connectTo(target.Hostname(), port)
	if err != nil {
		refuse(502, err.Error())
		return
	}
	defer up.Close()
	out := &http.Request{Method: req.Method, URL: &url.URL{Path: target.Path, RawPath: target.RawPath, RawQuery: target.RawQuery},
		Host: target.Host, Header: req.Header.Clone(), ProtoMajor: 1, ProtoMinor: 1}
	out.Header.Del("Proxy-Authorization")
	out.Header.Del("Proxy-Connection")
	if _, ok := out.Header["User-Agent"]; !ok {
		out.Header["User-Agent"] = []string{""}
	}
	// one request a connection: nothing reuses the upstream socket
	out.Close = true
	up.SetDeadline(time.Now().Add(p.idle))
	if err := out.Write(up); err != nil {
		refuse(502, fmt.Sprintf("%s: %s", target.Hostname(), codeOr(err)))
		return
	}
	res, err := http.ReadResponse(bufio.NewReader(&idleConn{Conn: up, idle: p.idle}), out)
	if err != nil {
		refuse(502, fmt.Sprintf("%s: %s", target.Hostname(), codeOr(err)))
		return
	}
	defer res.Body.Close()
	res.Close = true
	res.Body = &meteredBody{r: res.Body, p: p, onOver: func() { c.Close(); up.Close() }}
	headersSent = true
	_ = res.Write(c) // the client gone: nothing to tell
}

func codeOr(err error) string {
	if c := errCode(err); c != "" {
		return c
	}
	return err.Error()
}

// idleConn: reads that wait at most idle each.
type idleConn struct {
	net.Conn
	idle time.Duration
}

func (c *idleConn) Read(b []byte) (int, error) {
	c.Conn.SetReadDeadline(time.Now().Add(c.idle))
	return c.Conn.Read(b)
}

type meteredBody struct {
	r      io.ReadCloser
	p      *buildProxy
	onOver func()
	over   bool
}

func (m *meteredBody) Read(b []byte) (int, error) {
	if m.over {
		return 0, io.ErrUnexpectedEOF
	}
	n, err := m.r.Read(b)
	if n > 0 && !m.p.count(n) {
		m.over = true
		m.p.emit(map[string]any{"refused": fmt.Sprintf("more than %d bytes", int64(m.p.job.MaxBytes))})
		m.onOver()
		return 0, io.ErrUnexpectedEOF
	}
	return n, err
}

func (m *meteredBody) Close() error { return m.r.Close() }

func proxyMain() int {
	input, _ := io.ReadAll(os.Stdin)
	var job proxyJob
	if err := json.Unmarshal(input, &job); err != nil {
		emitLine(map[string]any{"refused": "bad job"})
		return 2
	}
	p := &buildProxy{job: job, connectMs: defConnectMs, idle: 60 * time.Second}
	switch t := job.Token.(type) {
	case string:
		p.token = []byte(t)
	case nil:
		p.token = []byte("undefined")
	default:
		b, _ := json.Marshal(t)
		p.token = b
	}
	if job.ConnectMs > 0 {
		p.connectMs = int(job.ConnectMs)
	}
	if job.IdleMs > 0 {
		p.idle = time.Duration(job.IdleMs) * time.Millisecond
	}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		emitLine(map[string]any{"refused": err.Error()})
		return 1
	}
	p.port = l.Addr().(*net.TCPAddr).Port
	p.emit(map[string]any{"listening": p.port})
	for {
		c, err := l.Accept()
		if err != nil {
			return 1
		}
		go p.serveConn(c)
	}
}
