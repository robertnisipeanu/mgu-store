package main

// A connection to host:port through the proxy the updater's `proxy` setting
// names (README.md, "Through a proxy"): http://[user:pass@]host[:port] asks
// it with HTTP CONNECT, socks5://[user:pass@]host[:port] (or socks5h://)
// with SOCKS5. The target's name goes to the proxy as it is, and the proxy
// looks it up. Only the proxy's own user name and password go to it; what
// passes through the tunnel (TLS, the request's headers) is the caller's.
// Errors name the proxy by host:port alone.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

type proxySpec struct {
	Kind  string `json:"kind"`
	Host  string `json:"host"`
	Port  int    `json:"port"`
	User  string `json:"user"`
	Pass  string `json:"pass"`
	Label string `json:"label"`
}

var proxyKinds = map[string]string{"http": "http", "socks5": "socks5", "socks5h": "socks5"}
var proxyDefaultPort = map[string]int{"http": 80, "socks5": 1080}
var socksReplies = []string{"", "general failure", "not allowed by its rules", "network unreachable", "host unreachable",
	"connection refused", "TTL expired", "command not supported", "address type not supported"}

var schemeRe = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*):`)

const notProxy = "not a proxy address (http://host:port or socks5://host:port)"

// parseProxy: the proxy a setting names, or an error saying what is wrong with it.
func parseProxy(text string) (*proxySpec, error) {
	t := strings.TrimSpace(text)
	for _, r := range t {
		if r <= 0x20 || r == 0x7f {
			return nil, errors.New(notProxy)
		}
	}
	m := schemeRe.FindStringSubmatch(t)
	if m == nil {
		return nil, errors.New(notProxy)
	}
	scheme := strings.ToLower(m[1])
	kind, known := proxyKinds[scheme]
	rest := t[len(m[0]):]
	if !known {
		return nil, errors.New("a proxy address starts with http:// or socks5://")
	}
	if !strings.HasPrefix(rest, "//") {
		if kind == "http" {
			rest = strings.TrimLeft(rest, "/")
		} else {
			return nil, errors.New("a proxy address names a host")
		}
	} else {
		rest = rest[2:]
	}
	auth := rest
	tail := ""
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		auth, tail = rest[:i], rest[i:]
	}
	if tail != "" && tail != "/" && tail != "?" && tail != "#" {
		return nil, errors.New("a proxy address is host and port only")
	}
	user, pass, hostport := "", "", auth
	if i := strings.LastIndex(auth, "@"); i >= 0 {
		info := auth[:i]
		hostport = auth[i+1:]
		u, p := info, ""
		if j := strings.Index(info, ":"); j >= 0 {
			u, p = info[:j], info[j+1:]
		}
		var err1, err2 error
		user, err1 = url.PathUnescape(u)
		pass, err2 = url.PathUnescape(p)
		if err1 != nil || err2 != nil {
			return nil, errors.New("a % in a user name or password is written %25")
		}
	}
	host, portText := hostport, ""
	if strings.HasPrefix(hostport, "[") {
		end := strings.Index(hostport, "]")
		if end < 0 {
			return nil, errors.New(notProxy)
		}
		host = hostport[1:end]
		after := hostport[end+1:]
		if after != "" {
			if !strings.HasPrefix(after, ":") {
				return nil, errors.New(notProxy)
			}
			portText = after[1:]
		}
		if net.ParseIP(host) == nil {
			return nil, errors.New(notProxy)
		}
	} else if i := strings.LastIndex(hostport, ":"); i >= 0 {
		host, portText = hostport[:i], hostport[i+1:]
	}
	if kind == "http" {
		host = strings.ToLower(host)
		if host == "" {
			return nil, errors.New(notProxy)
		}
	}
	if host == "" || strings.ContainsAny(host, " \t\r\n/@") {
		return nil, errors.New("a proxy address names a host")
	}
	port := proxyDefaultPort[kind]
	if portText != "" {
		n, err := strconv.Atoi(portText)
		if err != nil || n < 0 || n > 65535 || strings.HasPrefix(portText, "+") {
			return nil, errors.New(notProxy)
		}
		port = n
	}
	if port <= 0 || port >= 65536 {
		return nil, errors.New("a proxy port is 1 to 65535")
	}
	if kind == "socks5" && (len(user) > 255 || len(pass) > 255) {
		return nil, errors.New("a SOCKS5 user name or password is at most 255 bytes")
	}
	label := fmt.Sprintf("%s:%d", host, port)
	if strings.Contains(host, ":") {
		label = fmt.Sprintf("[%s]:%d", host, port)
	}
	return &proxySpec{Kind: kind, Host: host, Port: port, User: user, Pass: pass, Label: label}, nil
}

// proxyFailure: "proxy <host:port>: <why>"; refused: not worth another try.
func proxyFailure(p *proxySpec, why string, refused bool) *netErr {
	return &netErr{msg: fmt.Sprintf("proxy %s: %s", p.Label, why), proxy: true, refused: refused, connect: true}
}

var netWhy = map[string]string{"ECONNREFUSED": "connection refused", "ECONNRESET": "connection reset", "EHOSTUNREACH": "host unreachable",
	"ENETUNREACH": "network unreachable", "ETIMEDOUT": "timed out", "ENOTFOUND": "name not found", "EPIPE": "connection closed"}

// openTunnel: a connection through p to host:port, its data not yet read.
// lookup resolves the proxy's own name.
func openTunnel(ctx context.Context, p *proxySpec, host string, port int, lookup lookupFunc) (net.Conn, error) {
	addr, err := lookup(ctx, p.Host)
	if err != nil {
		return nil, proxyFailure(p, whyOf(err), false)
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(addr, strconv.Itoa(p.Port)))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, proxyFailure(p, whyOf(err), false)
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	br := bufio.NewReaderSize(conn, 512)
	if p.Kind == "http" {
		err = viaHTTP(p, conn, br, host, port)
	} else {
		err = viaSocks(p, conn, br, host, port)
	}
	if !stop() {
		conn.Close()
		return nil, ctx.Err()
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	// what came after the answer is the target's first bytes
	if br.Buffered() > 0 {
		rest, _ := br.Peek(br.Buffered())
		return &prefixConn{Conn: conn, pre: append([]byte(nil), rest...)}, nil
	}
	return conn, nil
}

// whyOf: a network error as the proxy's failure says it.
func whyOf(err error) string {
	code := errCode(err)
	if w, ok := netWhy[code]; ok {
		return w
	}
	if code != "" {
		return code
	}
	return err.Error()
}

type prefixConn struct {
	net.Conn
	pre []byte
}

func (c *prefixConn) Read(b []byte) (int, error) {
	if len(c.pre) > 0 {
		n := copy(b, c.pre)
		c.pre = c.pre[n:]
		return n, nil
	}
	return c.Conn.Read(b)
}

// readFailure: a failed read of the proxy's answer, as its failure.
func readFailure(p *proxySpec, err error) error {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return proxyFailure(p, "closed the connection", false)
	}
	return proxyFailure(p, whyOf(err), false)
}

func viaHTTP(p *proxySpec, conn net.Conn, br *bufio.Reader, host string, port int) error {
	target := net.JoinHostPort(host, strconv.Itoa(port))
	auth := ""
	if p.User != "" || p.Pass != "" {
		auth = "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(p.User+":"+p.Pass)) + "\r\n"
	}
	if _, err := io.WriteString(conn, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n"+auth+"\r\n"); err != nil {
		return readFailure(p, err)
	}
	var head []byte
	for !bytes.HasSuffix(head, []byte("\r\n\r\n")) {
		b, err := br.ReadByte()
		if err != nil {
			return readFailure(p, err)
		}
		head = append(head, b)
		if len(head) > 8192 {
			return proxyFailure(p, "answered with too much", false)
		}
	}
	m := regexp.MustCompile(`^HTTP/1\.[01] (\d{3})`).FindSubmatch(head)
	if m == nil {
		return proxyFailure(p, "not an HTTP proxy", false)
	}
	status, _ := strconv.Atoi(string(m[1]))
	if status >= 200 && status < 300 {
		return nil
	}
	// 407: its user name and password; 403, 405: it does not tunnel there; both stay so
	return proxyFailure(p, fmt.Sprintf("refused CONNECT (%d)", status), status == 401 || status == 403 || status == 405 || status == 407)
}

func viaSocks(p *proxySpec, conn net.Conn, br *bufio.Reader, host string, port int) error {
	creds := p.User != "" || p.Pass != ""
	hello := []byte{5, 1, 0}
	if creds {
		hello = []byte{5, 2, 0, 2}
	}
	if _, err := conn.Write(hello); err != nil {
		return readFailure(p, err)
	}
	read := func(n int) ([]byte, error) {
		b := make([]byte, n)
		if _, err := io.ReadFull(br, b); err != nil {
			return nil, readFailure(p, err)
		}
		return b, nil
	}
	m, err := read(2)
	if err != nil {
		return err
	}
	switch {
	case m[0] != 5:
		return proxyFailure(p, "not a SOCKS5 proxy", false)
	case m[1] == 0:
	case m[1] == 2 && creds:
		msg := append([]byte{1, byte(len(p.User))}, p.User...)
		msg = append(append(msg, byte(len(p.Pass))), p.Pass...)
		if _, err := conn.Write(msg); err != nil {
			return readFailure(p, err)
		}
		a, err := read(2)
		if err != nil {
			return err
		}
		if a[1] != 0 {
			return proxyFailure(p, "refused the user name and password", true)
		}
	default:
		if creds {
			return proxyFailure(p, "refused the user name and password", true)
		}
		return proxyFailure(p, "asks for a user name and password", true)
	}
	// an IPv4 address as one, anything else as a name for the proxy to look up
	req := []byte{5, 1, 0}
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil && !strings.Contains(host, ":") {
		req = append(append(req, 1), ip.To4()...)
	} else {
		if len(host) > 255 {
			return proxyFailure(p, "cannot take a host name longer than 255 bytes", true)
		}
		req = append(append(req, 3, byte(len(host))), host...)
	}
	req = append(req, byte(port>>8), byte(port&255))
	if _, err := conn.Write(req); err != nil {
		return readFailure(p, err)
	}
	h, err := read(5)
	if err != nil {
		return err
	}
	n := 6 + 1 + int(h[4])
	switch h[3] {
	case 1:
		n = 6 + 4
	case 4:
		n = 6 + 16
	}
	if _, err := read(n - 5); err != nil {
		return err
	}
	if h[0] != 5 {
		return proxyFailure(p, "not a SOCKS5 proxy", false)
	}
	if h[1] != 0 {
		why := fmt.Sprintf("reply %d", h[1])
		if int(h[1]) < len(socksReplies) && h[1] > 0 {
			why = socksReplies[h[1]]
		}
		return proxyFailure(p, fmt.Sprintf("could not reach %s:%d: %s", host, port, why), h[1] == 2)
	}
	return nil
}
