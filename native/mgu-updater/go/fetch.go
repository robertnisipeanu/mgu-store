package main

// One HTTPS download, or a set of them, run by the updater as a child
// process under the fetch uid: the only identity the apps-only uplink lets
// out, and one that can write nothing but its download folder.
//
// stdin: one JSON job; with the argument serve, any number of them, each a
// line { id, job }, { id, remove: "<folder>" } or { id, stop: true }, run side by side
//   { url, headers, dest, maxBytes, dns: ["1.2.3.4", ...], lease, ca, method, body, keep,
//     connectMs, idleMs, retryMs, proxy, immutable, fresh, gunzip, files, parallel }
//   files: GETs of several files, [{ url, dest, maxBytes }, ...], each with
//   the job's other settings, at most parallel (4) at a time over
//   connections kept open for the next file of the same host. Each file's
//   events carry its index as file; after its done the next starts. A
//   file's error ends the job with that error (and its file); { done: true }
//   ends it once every file is done.
//   dns: resolve host names through these servers (the uplink lease's);
//   empty: the system resolver. lease: the uplink's lease file, read again
//   for each try: its dns servers replace dns, and a try without one fails
//   as having no connection. ca: PEM roots to trust instead of the built-in
//   ones. method: GET (default) or POST, with body sent as it is. keep: the
//   response headers (lower case) to report with done. connectMs: how long
//   the name lookup, the TCP connection and the TLS handshake may take
//   together (15 s); idleMs: how long the answer's headers, and then each
//   part of its body, may take to come (30 s); retryMs: the first wait
//   before trying again (1 s). proxy: the updater's proxy setting
//   (tunnel.go); every connection, a redirect's too, goes through it, dns
//   then looks up only the proxy's own name, and its connection and answer
//   count in connectMs. immutable: the URL's bytes never change and the
//   caller checks them, so a cut download goes on from where it stopped
//   even without a validator. fresh: each try starts over. gunzip: a gzip
//   answer is written unpacked.
// stdout: one JSON line per event
//   { progress: <bytes>, total: <bytes|null> }  while downloading
//   { done: true, bytes, status, headers, resumed }  dest complete
//   { notModified: true, status: 304, headers } a conditional request's answer
//   { retry: <try>, error, from, after }        try <try> failed; the next starts
//                                               in <after> ms, at byte <from>
//   { certDates: "<host>", error: "<code>" }   host's certificate checked out but
//                                               for its dates, which were ignored
//   { error: "<reason>", status, rateLimited, tooBig }  nothing usable at dest
// Exactly one of done, notModified and error ends the output.
//
// serve: each of a job's events carries its id (certDates none), and
// exactly one of done and notModified (without file) and error ends that
// job. A remove empties the folder, following no link, and answers
// { id, removed: true }. A stop ends the job of that id, with an error.
// Jobs with matching connection settings share
// connections. The process ends once stdin closes and no job is under way.
//
// A GET whose connection fails (cut mid-download, no data for idleMs, a
// reset, no connection within connectMs) or that gets a 500, 502, 503 or
// 504 is tried again, after 1, 2, 4 and 8 s: up to 4 times in a row
// without getting the file further than it has been; a try that does
// starts the count and the wait over. When the server takes byte ranges,
// the next try asks for the rest (Range) and appends it: with the answer's
// strong ETag, else its Last-Modified, in If-Range; with neither, only for
// an immutable job. A server that answers with the whole file instead, or
// the rest in another Content-Encoding, starts it over. A POST, a refused
// certificate, a name the DNS server does not know, any other HTTP answer
// and a size over maxBytes are not tried again.
//
// Redirects of a GET are followed (up to 5, https only); the request
// headers go to the first host only: only User-Agent, If-None-Match,
// If-Modified-Since, Range, If-Range and Accept-Encoding go along.
//
// Certificates: the head unit's clock may be days off, so a certificate's
// validity dates are not held against it. Each connection is checked as
// usual; when its only complaint can be the dates, the presented chain is
// checked again without them (certs.go) with the host name. Nothing is sent
// before that passes.

import (
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxRedirects    = 5
	defConnectMs    = 15000
	defIdleMs       = 30000
	maxRetries      = 4
	defRetryMs      = 1000
	defParallel     = 4
	maxPoolEntries  = 4
	progressEveryMs = 250
)

type fileSpec struct {
	URL      string  `json:"url"`
	Dest     string  `json:"dest"`
	MaxBytes float64 `json:"maxBytes"`
}

type fetchJob struct {
	URL         string            `json:"url"`
	Headers     map[string]string `json:"headers"`
	Dest        string            `json:"dest"`
	MaxBytes    float64           `json:"maxBytes"`
	DNS         []string          `json:"dns"`
	ProbeSource string            `json:"probeSource"`
	Lease       string            `json:"lease"`
	CA          string            `json:"ca"`
	Method      string            `json:"method"`
	Body        *string           `json:"body"`
	Keep        []string          `json:"keep"`
	ConnectMs   float64           `json:"connectMs"`
	IdleMs      float64           `json:"idleMs"`
	RetryMs     float64           `json:"retryMs"`
	Proxy       string            `json:"proxy"`
	Immutable   bool              `json:"immutable"`
	Fresh       bool              `json:"fresh"`
	Gunzip      bool              `json:"gunzip"`
	Files       []fileSpec        `json:"files"`
	Parallel    float64           `json:"parallel"`

	hasDNS bool
	file   int // -1: not part of a set
	emit   func(map[string]any)
	pool   *transportPool
	halt   *haltCtx
}

func (j *fetchJob) connectMs() int {
	if j.ConnectMs > 0 {
		return int(j.ConnectMs)
	}
	return defConnectMs
}

func (j *fetchJob) idle() time.Duration {
	if j.IdleMs > 0 {
		return time.Duration(j.IdleMs) * time.Millisecond
	}
	return defIdleMs * time.Millisecond
}

// a job's or a set's stop: once on, nothing of it goes further
type haltCtx struct {
	ctx    context.Context
	cancel context.CancelFunc
}

func (h *haltCtx) on() bool { return h != nil && h.ctx.Err() != nil }

/* ---- output ------------------------------------------------------------- */

var outMu sync.Mutex

func emitLine(obj map[string]any) {
	b, _ := json.Marshal(obj)
	outMu.Lock()
	defer outMu.Unlock()
	if _, err := os.Stdout.Write(append(b, '\n')); err != nil {
		// the updater has exited (a handover to its new version can leave fetches under way)
		os.Exit(1)
	}
}

// tell: an event of job's, of its file in a set of files.
func (j *fetchJob) tell(obj map[string]any) {
	if j.file >= 0 {
		obj["file"] = j.file
	}
	if j.emit != nil {
		j.emit(obj)
	} else {
		emitLine(obj)
	}
}

/* ---- connections ---------------------------------------------------------- */

// netErr: a connection that could not be made (connect), or a request's failure.
type netErr struct {
	msg     string
	code    string
	proxy   bool
	refused bool
	connect bool
}

func (e *netErr) Error() string { return e.msg }

// errCode: the system's name for a network error, as Node reports it.
func errCode(err error) string {
	var de *dnsError
	if errors.As(err, &de) {
		return de.code
	}
	var ne *netErr
	if errors.As(err, &ne) && ne.code != "" {
		return ne.code
	}
	var dns *net.DNSError
	if errors.As(err, &dns) {
		if dns.IsNotFound {
			return "ENOTFOUND"
		}
		if dns.IsTimeout {
			return "ETIMEOUT"
		}
		return "EAI_AGAIN"
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		switch errno {
		case syscall.ECONNREFUSED:
			return "ECONNREFUSED"
		case syscall.ECONNRESET:
			return "ECONNRESET"
		case syscall.EHOSTUNREACH:
			return "EHOSTUNREACH"
		case syscall.ENETUNREACH:
			return "ENETUNREACH"
		case syscall.ETIMEDOUT:
			return "ETIMEDOUT"
		case syscall.EPIPE:
			return "EPIPE"
		case syscall.EADDRNOTAVAIL:
			return "EADDRNOTAVAIL"
		}
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return "ECONNRESET"
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return "ETIMEDOUT"
	}
	return ""
}

type connSettings struct {
	probe     bool
	proxy     string
	dns       dnsConfig
	ca        string
	connectMs int
}

var anchorCache = struct {
	sync.Mutex
	pem string
	idx *anchors
}{}

func (s *connSettings) anchors() *anchors {
	if s.ca == "" {
		return defaultAnchors()
	}
	anchorCache.Lock()
	defer anchorCache.Unlock()
	if anchorCache.pem != s.ca {
		anchorCache.pem = s.ca
		anchorCache.idx = indexAnchors(pemCerts([]byte(s.ca)))
	}
	return anchorCache.idx
}

func (a *anchors) pool() *x509.CertPool {
	a.poolOnce.Do(func() {
		a.certPool = x509.NewCertPool()
		for _, list := range a.bySubject {
			for _, c := range list {
				if f := a.constraint[string(c.Raw)]; f != nil {
					a.certPool.AddCertWithConstraint(c.Certificate, f)
				} else {
					a.certPool.AddCert(c.Certificate)
				}
			}
		}
	})
	return a.certPool
}

// constrained: why the anchor at path's end does not take that chain (its
// distrust after a date); nil when it does.
func (a *anchors) constrained(path []*parsedCert) error {
	f := a.constraint[string(path[len(path)-1].Raw)]
	if f == nil {
		return nil
	}
	chain := make([]*x509.Certificate, len(path))
	for i, p := range path {
		chain[i] = p.Certificate
	}
	return f(chain)
}

// dateCode: why the path's dates do not fit the clock, top first; "" when they do.
func dateCode(path []*parsedCert, now time.Time) string {
	for i := len(path) - 1; i >= 0; i-- {
		if now.Before(path[i].NotBefore) {
			return "CERT_NOT_YET_VALID"
		}
		if now.After(path[i].NotAfter) {
			return "CERT_HAS_EXPIRED"
		}
	}
	return ""
}

// hostMatches: Node's check of the server's name: its DNS names, else (none
// and no addresses) its common name, unless a certificate of chain
// constrains names (they hold for the names a certificate lists, as OpenSSL
// checks them).
func hostMatches(leaf *x509.Certificate, host string, chain []*x509.Certificate) error {
	if len(leaf.DNSNames) == 0 && len(leaf.IPAddresses) == 0 && net.ParseIP(host) == nil {
		for _, c := range chain {
			if hasNameConstraints(c) {
				return fmt.Errorf("Hostname/IP doesn't match certificate's altnames: \"Host: %s. is not in the cert's altnames, and a name-constrained chain takes no common name\"", host)
			}
		}
		if matchName(leaf.Subject.CommonName, host) {
			return nil
		}
		return fmt.Errorf("Hostname/IP doesn't match certificate's altnames: \"Host: %s. is not cert's CN: %s\"", host, leaf.Subject.CommonName)
	}
	if err := leaf.VerifyHostname(host); err != nil {
		return fmt.Errorf("Hostname/IP doesn't match certificate's altnames: %v", strings.TrimPrefix(err.Error(), "x509: "))
	}
	return nil
}

func hasNameConstraints(c *x509.Certificate) bool {
	return len(c.PermittedDNSDomains)+len(c.ExcludedDNSDomains)+len(c.PermittedIPRanges)+len(c.ExcludedIPRanges)+
		len(c.PermittedEmailAddresses)+len(c.ExcludedEmailAddresses)+len(c.PermittedURIDomains)+len(c.ExcludedURIDomains) > 0
}

func matchName(pattern, host string) bool {
	p, h := strings.ToLower(strings.TrimSuffix(pattern, ".")), strings.ToLower(strings.TrimSuffix(host, "."))
	if p == h {
		return true
	}
	if strings.HasPrefix(p, "*.") && strings.Count(p, ".") >= 2 {
		if i := strings.Index(h, "."); i > 0 && h[i:] == p[1:] {
			return true
		}
	}
	return false
}

// verifyServer: the presented chain checked for host; refused with why.
func (s *connSettings) verifyServer(host string, cs tls.ConnectionState) error {
	certs := cs.PeerCertificates
	var ders [][]byte
	for _, c := range certs {
		dup := false
		for _, d := range ders {
			if string(d) == string(c.Raw) {
				dup = true
			}
		}
		if dup {
			continue
		}
		ders = append(ders, c.Raw)
	}
	if len(ders) == 0 {
		return &netErr{msg: host + ": no certificate", refused: true, connect: true}
	}
	idx := s.anchors()
	inter := x509.NewCertPool()
	for _, c := range certs[1:] {
		inter.AddCert(c)
	}
	refuse := func(why string) error {
		return &netErr{msg: host + ": " + why, refused: true, connect: true}
	}
	opts := x509.VerifyOptions{Roots: idx.pool(), Intermediates: inter, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	chains, err := certs[0].Verify(opts)
	if err == nil {
		if err := hostMatches(certs[0], host, chains[0]); err != nil {
			return refuse(err.Error())
		}
		// the server's own key usage and Netscape cert type, as the unit's TLS checks them
		leaf, perr := parseCert(certs[0].Raw)
		if perr != nil {
			return refuse(perr.Error())
		}
		if leaf.hasKeyUsage() && leaf.KeyUsage&(x509.KeyUsageDigitalSignature|x509.KeyUsageKeyEncipherment|x509.KeyUsageKeyAgreement) == 0 {
			return refuse("server certificate: key usage")
		}
		if leaf.ns != nil && *leaf.ns&nsSSLServer == 0 {
			return refuse("server certificate: Netscape cert type")
		}
		return nil
	}
	// a certificate out of date, the server's (Expired) or one above it
	// (no chain then): the chain again without the dates, as the updater on
	// Node checked one OpenSSL refused for them alone
	var inv x509.CertificateInvalidError
	var ua x509.UnknownAuthorityError
	leafDates := errors.As(err, &inv) && inv.Reason == x509.Expired
	if !leafDates && !errors.As(err, &ua) {
		return refuse(strings.TrimPrefix(err.Error(), "x509: "))
	}
	path, why := verifyChain(ders, idx)
	code := ""
	if why == nil {
		code = dateCode(path, time.Now())
	}
	if !leafDates && code == "" {
		// the dates fit: the chain fails for something else
		return refuse(strings.TrimPrefix(err.Error(), "x509: "))
	}
	if code == "" {
		code = "CERT_HAS_EXPIRED"
		if certs[0].NotBefore.After(time.Now()) {
			code = "CERT_NOT_YET_VALID"
		}
	}
	if why != nil {
		return refuse(code + ", and " + why.Error())
	}
	if cerr := idx.constrained(path); cerr != nil {
		return refuse(code + ", and " + cerr.Error())
	}
	// the chain without dates holds no name-constrained CA (verifyChain refuses one)
	if herr := hostMatches(certs[0], host, nil); herr != nil {
		return refuse(code + ", and " + herr.Error())
	}
	emitLine(map[string]any{"certDates": host, "error": code})
	return nil
}

// dial: a TLS connection to addr whose certificate checks out (dates
// aside), through the proxy when there is one; within connectMs.
func (s *connSettings) dial(ctx context.Context, addr string) (net.Conn, error) {
	host, portText, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, &netErr{msg: err.Error(), connect: true}
	}
	port, _ := strconv.Atoi(portText)
	connectMs := s.connectMs
	deadline := time.Now().Add(time.Duration(connectMs) * time.Millisecond)
	cctx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	// past the deadline, whether or not the context has said so yet (a dial checks the time itself)
	late := func() bool {
		return cctx.Err() == context.DeadlineExceeded || (ctx.Err() == nil && !time.Now().Before(deadline))
	}
	timeout := fmt.Sprintf("no connection in %d s", (connectMs+500)/1000)
	lookup := lookupVia(s.dns)
	if s.probe {
		lookup = func(ctx context.Context, host string) (string, error) {
			// A cached hit or an already open TLS connection proves nothing about the candidate.
			const budget = 4 * time.Second
			ctx, cancel := context.WithTimeout(ctx, budget)
			defer cancel()
			dns := s.dns
			// Give each DHCP server a turn if the first drops queries.
			dns.tryWait = budget / time.Duration(max(1, len(dns.Servers)))
			ips, err := resolve4(ctx, dns, host)
			if err != nil {
				return "", err
			}
			if !isPublic(ips[0]) {
				return "", errors.New("no public address")
			}
			return ips[0], nil
		}
	}
	var raw net.Conn
	var proxy *proxySpec
	if s.proxy != "" {
		proxy, err = parseProxy(s.proxy)
		if err != nil {
			return nil, &netErr{msg: "proxy setting: " + err.Error(), proxy: true, refused: true, connect: true}
		}
		raw, err = openTunnel(cctx, proxy, host, port, lookup)
		if err != nil {
			if late() {
				return nil, proxyFailure(proxy, timeout, false)
			}
			var ne *netErr
			if errors.As(err, &ne) {
				return nil, ne
			}
			return nil, &netErr{msg: err.Error(), connect: true}
		}
	} else {
		ip, err := lookup(cctx, host)
		if err != nil {
			if late() {
				return nil, &netErr{msg: timeout, connect: true}
			}
			code := errCode(err)
			if code == "" {
				code = err.Error()
			}
			return nil, &netErr{msg: code, code: errCode(err), connect: true}
		}
		var d net.Dialer
		raw, err = d.DialContext(cctx, "tcp", net.JoinHostPort(ip, portText))
		if err != nil {
			if late() {
				return nil, &netErr{msg: timeout, connect: true}
			}
			code := errCode(err)
			if code == "" {
				code = err.Error()
			}
			return nil, &netErr{msg: code, code: errCode(err), connect: true}
		}
	}
	cfg := &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS10}
	if net.ParseIP(host) == nil {
		cfg.ServerName = host
	}
	cfg.VerifyConnection = func(cs tls.ConnectionState) error { return s.verifyServer(host, cs) }
	tc := tls.Client(raw, cfg)
	if err := tc.HandshakeContext(cctx); err != nil {
		raw.Close()
		var ne *netErr
		if errors.As(err, &ne) {
			return nil, ne
		}
		if late() {
			return nil, &netErr{msg: timeout, connect: true}
		}
		code := errCode(err)
		if code == "" {
			code = err.Error()
		}
		return nil, &netErr{msg: code, code: errCode(err), connect: true}
	}
	return tc, nil
}

/* ---- connection pools ------------------------------------------------------ */

type poolEntry struct {
	key    string
	netKey string
	tr     *http.Transport
	refs   int
	stale  bool
}

// transportPool: connections shared by jobs with the same settings (proxy,
// DNS, CA, connectMs); those of an older proxy or DNS set are closed.
type transportPool struct {
	mu      sync.Mutex
	entries []*poolEntry // oldest first
}

func (p *transportPool) acquire(j *fetchJob, dns dnsConfig) *poolEntry {
	nk, _ := json.Marshal([]any{j.Proxy, dns})
	netKey := string(nk)
	caKey := ""
	if j.CA != "" {
		sum := sha256.Sum256([]byte(j.CA))
		caKey = fmt.Sprintf("%x", sum)
	}
	key := fmt.Sprintf("%s\x00%d\x00%s", netKey, j.connectMs(), caKey)
	p.mu.Lock()
	defer p.mu.Unlock()
	for i, e := range p.entries {
		if e.key == key {
			p.entries = append(append(p.entries[:i:i], p.entries[i+1:]...), e)
			e.refs++
			return e
		}
	}
	kept := p.entries[:0]
	for _, e := range p.entries {
		if e.netKey != netKey {
			e.stale = true
			if e.refs == 0 {
				e.tr.CloseIdleConnections()
				continue
			}
		}
		kept = append(kept, e)
	}
	p.entries = kept
	for len(p.entries) >= maxPoolEntries {
		idle := -1
		for i, e := range p.entries {
			if e.refs == 0 {
				idle = i
				break
			}
		}
		if idle < 0 {
			break
		}
		p.entries[idle].tr.CloseIdleConnections()
		p.entries = append(p.entries[:idle:idle], p.entries[idle+1:]...)
	}
	s := &connSettings{proxy: j.Proxy, dns: dns, ca: j.CA, connectMs: j.connectMs()}
	e := &poolEntry{key: key, netKey: netKey, refs: 1, tr: &http.Transport{
		DialTLSContext:      func(ctx context.Context, _, addr string) (net.Conn, error) { return s.dial(ctx, addr) },
		DisableCompression:  true,
		MaxIdleConns:        8,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     90 * time.Second,
	}}
	p.entries = append(p.entries, e)
	return e
}

func (p *transportPool) release(e *poolEntry) {
	if e == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	e.refs--
	if e.refs == 0 && e.stale {
		e.tr.CloseIdleConnections()
		for i, x := range p.entries {
			if x == e {
				p.entries = append(p.entries[:i:i], p.entries[i+1:]...)
				break
			}
		}
	}
}

func (p *transportPool) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, e := range p.entries {
		e.tr.CloseIdleConnections()
	}
	p.entries = nil
}

/* ---- one request ----------------------------------------------------------- */

// validator: what lets a cut download ask for the rest.
type validator struct {
	ifRange  string
	encoding string
}

type result struct {
	out        map[string]any
	retry      bool
	restart    bool
	resumeWith *validator
}

func fail(msg string) *result { return &result{out: map[string]any{"error": msg}} }

// Node's single-valued response headers: duplicates keep the first
var firstOnly = map[string]bool{"age": true, "authorization": true, "content-length": true, "content-type": true, "etag": true,
	"expires": true, "from": true, "host": true, "if-modified-since": true, "if-unmodified-since": true, "last-modified": true,
	"location": true, "max-forwards": true, "proxy-authorization": true, "referer": true, "retry-after": true, "user-agent": true}

func header(res *http.Response, name string) (string, bool) {
	vs := res.Header.Values(name)
	if len(vs) == 0 {
		return "", false
	}
	if name == "set-cookie" {
		return "", false
	}
	if firstOnly[name] {
		return vs[0], true
	}
	return strings.Join(vs, ", "), true
}

func kept(j *fetchJob, res *http.Response) map[string]any {
	out := map[string]any{}
	for _, h := range j.Keep {
		if v, ok := header(res, h); ok {
			out[h] = v
		}
	}
	return out
}

func validatorOf(j *fetchJob, res *http.Response) *validator {
	if ar, _ := header(res, "accept-ranges"); j.Fresh || j.Gunzip || ar != "bytes" {
		return nil
	}
	etag, _ := header(res, "etag")
	ifRange := ""
	if etag != "" && !strings.HasPrefix(etag, "W/") {
		ifRange = etag
	} else {
		ifRange, _ = header(res, "last-modified")
	}
	if ifRange != "" || j.Immutable {
		enc, _ := header(res, "content-encoding")
		return &validator{ifRange: ifRange, encoding: enc}
	}
	return nil
}

var redirects = map[int]bool{301: true, 302: true, 303: true, 307: true, 308: true}
var rangeRe = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)
var gzipRe = regexp.MustCompile(`(?i)^gzip$`)

// watchdog: cancels its request when no data came for its time.
type watchdog struct {
	mu    sync.Mutex
	t     *time.Timer
	d     time.Duration
	fired bool
}

func newWatchdog(d time.Duration, cancel context.CancelFunc) *watchdog {
	w := &watchdog{d: d}
	w.t = time.AfterFunc(time.Hour, func() {
		w.mu.Lock()
		w.fired = true
		w.mu.Unlock()
		cancel()
	})
	w.t.Stop()
	return w
}

func (w *watchdog) reset() { w.t.Reset(w.d) }
func (w *watchdog) stop()  { w.t.Stop() }
func (w *watchdog) didFire() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.fired
}

func get(j *fetchJob, tr *http.Transport, rawURL string, headers map[string]string, hops int, from int64, v *validator) *result {
	target, err := url.Parse(rawURL)
	if err != nil || target.Host == "" && target.Scheme == "https" {
		u := rawURL
		if len(u) > 200 {
			u = u[:200]
		}
		return fail("a malformed URL: " + u)
	}
	if target.Scheme != "https" {
		return fail(fmt.Sprintf("refusing %s: URL", target.Scheme))
	}
	return request(j, tr, rawURL, target, headers, hops, from, v)
}

// A download can spill to /var/opt. Keep it open only while writing so a
// network wait cannot prevent the head unit from remounting it read-only.
func writeDownload(path string, original os.FileInfo, offset int64, chunk []byte) (os.FileInfo, error) {
	flags := os.O_WRONLY | os.O_APPEND | syscall.O_NOFOLLOW | syscall.O_NONBLOCK
	if original == nil && offset == 0 {
		flags |= os.O_CREATE | os.O_TRUNC
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil {
		switch {
		case !info.Mode().IsRegular() || original != nil && !os.SameFile(info, original):
			err = errors.New("download file replaced")
		case info.Size() != offset:
			err = fmt.Errorf("download file has %d bytes, expected %d", info.Size(), offset)
		case len(chunk) > 0:
			_, err = f.Write(chunk)
		}
	}
	return info, closeWritten(f, err)
}

func request(j *fetchJob, tr *http.Transport, rawURL string, target *url.URL, headers map[string]string, hops int, from int64, v *validator) *result {
	host := target.Hostname()
	post := hops == 0 && j.Method == "POST"
	parent := context.Background()
	if j.halt != nil {
		parent = j.halt.ctx
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	idle := j.idle()
	wd := newWatchdog(idle, cancel)
	defer wd.stop()
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { wd.reset() }})
	method := "GET"
	var body io.Reader
	if post {
		method = "POST"
		b := ""
		if j.Body != nil {
			b = *j.Body
		}
		body = strings.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, target.String(), body)
	if err != nil {
		return fail("a malformed URL: " + rawURL)
	}
	req.Header["User-Agent"] = []string{""}
	for k, val := range headers {
		req.Header.Set(k, val)
	}
	noData := func() *result {
		return &result{out: map[string]any{"error": fmt.Sprintf("%s: no data for %d s", host, int(idle.Seconds()+0.5))}, retry: true}
	}
	res, err := tr.RoundTrip(req)
	if err != nil {
		if j.halt.on() {
			return fail("stopped")
		}
		var ne *netErr
		if errors.As(err, &ne) && ne.connect {
			msg := host + ": " + ne.msg
			if ne.proxy {
				msg = ne.msg
			}
			return &result{out: map[string]any{"error": msg}, retry: !ne.refused && ne.code != "ENOTFOUND" && ne.code != "ENODATA"}
		}
		if wd.didFire() {
			return noData()
		}
		code := errCode(err)
		if code == "" {
			code = err.Error()
		}
		return &result{out: map[string]any{"error": host + ": " + code}, retry: true}
	}
	wd.reset()
	defer res.Body.Close()
	status := res.StatusCode
	if loc := res.Header.Get("Location"); !post && redirects[status] && loc != "" {
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10)) // the connection kept for the next request when it reads
		res.Body.Close()
		wd.stop()
		if hops >= maxRedirects {
			return fail("too many redirects")
		}
		// first-host headers stay behind; only a user agent, a conditional request's
		// validators and a resume's range go along
		along := map[string]string{}
		for _, h := range []string{"User-Agent", "If-None-Match", "If-Modified-Since", "Range", "If-Range", "Accept-Encoding"} {
			for k, val := range headers {
				if http.CanonicalHeaderKey(k) == h {
					along[h] = val
				}
			}
		}
		ref, err := url.Parse(loc)
		if err != nil {
			return fail(host + ": a redirect to a malformed URL")
		}
		next := target.ResolveReference(ref).String()
		return get(j, tr, next, along, hops+1, from, v)
	}
	if status == 304 {
		return &result{out: map[string]any{"notModified": true, "status": 304, "headers": kept(j, res)}}
	}
	partial := from > 0 && status == 206
	if status != 200 && !partial {
		rem, _ := header(res, "x-ratelimit-remaining")
		_, retryAfter := header(res, "retry-after")
		limited := status == 429 || (status == 403 && (rem == "0" || retryAfter))
		out := map[string]any{"error": fmt.Sprintf("HTTP %d from %s", status, host), "status": status}
		if limited {
			out["rateLimited"] = true
		}
		retry := status == 500 || status == 502 || status == 503 || status == 504 || (from > 0 && status == 416)
		return &result{out: out, retry: retry, restart: status == 416}
	}
	enc, _ := header(res, "content-encoding")
	gunzip := j.Gunzip && !partial && gzipRe.MatchString(enc)
	var wireTotal *int64
	if cl, ok := header(res, "content-length"); ok {
		if n, err := strconv.ParseInt(strings.TrimSpace(cl), 10, 64); err == nil && n != 0 {
			wireTotal = &n
		}
	}
	var total *int64
	if !gunzip {
		total = wireTotal
	}
	var bytes, wireBytes int64
	if partial {
		cr, _ := header(res, "content-range")
		m := rangeRe.FindStringSubmatch(cr)
		ok := m != nil
		if ok {
			a, _ := strconv.ParseInt(m[1], 10, 64)
			b, _ := strconv.ParseInt(m[2], 10, 64)
			c, _ := strconv.ParseInt(m[3], 10, 64)
			ok = a == from && b+1 == c && enc == v.encoding
			total = &c
		}
		if !ok {
			return &result{out: map[string]any{"error": host + ": not the rest of the file asked for"}, retry: true, restart: true}
		}
		bytes = from
	}
	max := int64(j.MaxBytes)
	if max > 0 && ((!gunzip && total != nil && *total > max) || (gunzip && wireTotal != nil && *wireTotal > max+65536)) {
		n := total
		if wireTotal != nil {
			n = wireTotal
		}
		return &result{out: map[string]any{"error": fmt.Sprintf("%d bytes is more than the expected %d", *n, max), "tooBig": true}}
	}
	resumeWith := v
	if !partial {
		resumeWith = validatorOf(j, res)
	}
	original, err := writeDownload(j.Dest, nil, bytes, nil)
	if err != nil {
		return fail(fmt.Sprintf("cannot write %s: %v", j.Dest, err))
	}
	var failure *result
	retryable := func(msg string) *result { return &result{out: map[string]any{"error": msg}, retry: true} }
	raw := &countingReader{r: res.Body, wd: wd}
	var src io.Reader = raw
	if gunzip {
		z, err := gzip.NewReader(raw)
		if err != nil {
			if raw.err != nil && !errors.Is(raw.err, io.EOF) || !raw.eof {
				failure = retryable("connection closed mid-download")
			} else {
				failure = fail(fmt.Sprintf("not a gzip response (%v)", err))
			}
		} else {
			z.Multistream(true)
			src = z
		}
	}
	last := time.Time{}
	buf := make([]byte, 32<<10)
	for failure == nil {
		n, rerr := src.Read(buf)
		if gunzip {
			wireBytes = raw.n
			if max > 0 && wireBytes > max+65536 {
				failure = &result{out: map[string]any{"error": fmt.Sprintf("more than the expected %d bytes", max), "tooBig": true}}
				break
			}
		}
		if n > 0 {
			if _, werr := writeDownload(j.Dest, original, bytes, buf[:n]); werr != nil {
				failure = fail(fmt.Sprintf("cannot write %s: %v", j.Dest, werr))
				break
			}
			bytes += int64(n)
			if max > 0 && bytes > max {
				failure = &result{out: map[string]any{"error": fmt.Sprintf("more than the expected %d bytes", max), "tooBig": true}}
				break
			}
			if time.Since(last) > progressEveryMs*time.Millisecond {
				last = time.Now()
				p := map[string]any{"progress": bytes, "total": nil}
				if total != nil {
					p["total"] = *total
				}
				j.tell(p)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			switch {
			case wd.didFire():
				failure = noData()
			case j.halt.on():
				failure = fail("stopped")
			case gunzip && raw.err == nil && raw.eof:
				failure = fail(fmt.Sprintf("not a gzip response (%v)", strings.TrimPrefix(rerr.Error(), "gzip: ")))
			default:
				failure = retryable("connection closed mid-download")
			}
		}
	}
	wd.stop()
	if failure == nil && ((gunzip && wireTotal != nil && raw.n != *wireTotal) || (!gunzip && total != nil && bytes != *total)) {
		failure = retryable("connection closed mid-download")
	}
	if failure != nil {
		if failure.retry {
			if resumeWith != nil {
				failure.resumeWith = resumeWith
			} else {
				failure.restart = true
			}
		}
		return failure
	}
	done := map[string]any{"done": true, "bytes": bytes, "status": status, "headers": kept(j, res)}
	if partial {
		done["resumed"] = true
	}
	return &result{out: done}
}

type countingReader struct {
	r   io.Reader
	n   int64
	err error
	eof bool
	wd  *watchdog
}

func (c *countingReader) Read(b []byte) (int, error) {
	n, err := c.r.Read(b)
	c.n += int64(n)
	if n > 0 {
		c.wd.reset()
	}
	if err == io.EOF {
		c.eof = true
	} else if err != nil {
		c.err = err
	}
	return n, err
}

/* ---- tries ------------------------------------------------------------------- */

// download: job, tried again while the connection fails, from where the
// last try stopped when the server takes byte ranges.
func download(j *fetchJob) map[string]any {
	retryMs := defRetryMs
	if j.RetryMs > 0 {
		retryMs = int(j.RetryMs)
	}
	tries, misses := 0, 0
	var from, best int64
	var v *validator
	var held *poolEntry
	finish := func(r *result) map[string]any {
		if held != nil {
			j.pool.release(held)
			held = nil
		}
		if e, ok := r.out["error"].(string); ok && tries > 1 {
			r.out["error"] = fmt.Sprintf("%s (%d tries)", e, tries)
		}
		return r.out
	}
	for {
		// its set has ended (another file failed): no further try
		if j.halt.on() {
			return finish(fail("stopped"))
		}
		tries++
		headers := map[string]string{}
		for k, val := range j.Headers {
			headers[k] = val
		}
		if from > 0 {
			// what came before the cut is the answer to a conditional request
			for k := range headers {
				if c := http.CanonicalHeaderKey(k); c == "If-None-Match" || c == "If-Modified-Since" {
					delete(headers, k)
				}
			}
			headers["Range"] = fmt.Sprintf("bytes=%d-", from)
			if v.ifRange != "" {
				headers["If-Range"] = v.ifRange
			}
		}
		// the network's servers now: a network joined since the job started has its own
		dns := dnsConfig{Servers: j.DNS}
		var r *result
		if j.Lease != "" {
			dns = leaseDNS(j.Lease)
		} else if !j.hasDNS {
			dns.Servers = []string{}
		}
		if dns.Servers == nil {
			r = &result{out: map[string]any{"error": "no internet (the uplink is down)"}, retry: true}
		} else {
			e := j.pool.acquire(j, dns)
			if held != nil {
				j.pool.release(held)
			}
			held = e
			vv := v
			if from == 0 {
				vv = nil
			}
			r = get(j, e.tr, j.URL, headers, 0, from, vv)
		}
		if j.halt.on() {
			return finish(fail("stopped"))
		}
		if !r.retry || j.Method == "POST" {
			return finish(r)
		}
		// a try that got no body leaves the next to ask for the same range
		if r.resumeWith != nil {
			if st, err := os.Stat(j.Dest); err == nil {
				from = st.Size()
				v = r.resumeWith
			} else {
				from = 0
			}
		} else if r.restart {
			from = 0
		}
		if from > best {
			misses = 0
		} else {
			misses++
		}
		if from > best {
			best = from
		}
		if misses > maxRetries {
			return finish(r)
		}
		shift := misses - 1
		if shift < 0 {
			shift = 0
		}
		after := retryMs << shift
		j.tell(map[string]any{"retry": tries, "error": r.out["error"], "from": from, "after": after})
		wait := time.NewTimer(time.Duration(after) * time.Millisecond)
		if j.halt != nil {
			select {
			case <-wait.C:
			case <-j.halt.ctx.Done():
				wait.Stop()
				return finish(fail("stopped"))
			}
		} else {
			<-wait.C
		}
	}
}

// downloadAll: job's files, at most parallel at a time: the first file's
// error, else { done: true }.
func downloadAll(j *fetchJob) map[string]any {
	files := j.Files
	if len(files) == 0 {
		return map[string]any{"done": true}
	}
	parent := context.Background()
	if j.halt != nil {
		parent = j.halt.ctx
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	halt := &haltCtx{ctx: ctx, cancel: cancel}
	par := defParallel
	if j.Parallel > 0 {
		par = int(j.Parallel)
	}
	if par > len(files) {
		par = len(files)
	}
	if par < 1 {
		par = 1
	}
	var mu sync.Mutex
	next := 0
	var firstErr map[string]any
	var wg sync.WaitGroup
	for k := 0; k < par; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				mu.Lock()
				if firstErr != nil || next >= len(files) {
					mu.Unlock()
					return
				}
				i := next
				next++
				mu.Unlock()
				f := *j
				f.URL, f.Dest, f.MaxBytes = files[i].URL, files[i].Dest, files[i].MaxBytes
				f.Files = nil
				f.file = i
				f.halt = halt
				r := download(&f)
				mu.Lock()
				if firstErr != nil {
					mu.Unlock()
					return
				}
				if _, bad := r["error"]; bad {
					firstErr = map[string]any{"file": i}
					for k, val := range r {
						firstErr[k] = val
					}
					mu.Unlock()
					cancel()
					return
				}
				mu.Unlock()
				(&fetchJob{file: i, emit: j.emit}).tell(r)
			}
		}()
	}
	wg.Wait()
	if firstErr != nil {
		return firstErr
	}
	return map[string]any{"done": true}
}

func runJob(j *fetchJob) map[string]any {
	if j.ProbeSource != "" {
		s := connSettings{probe: true, dns: dnsConfig{Servers: j.DNS, Source: j.ProbeSource}, ca: j.CA, connectMs: 8000}
		c, err := s.dial(context.Background(), "github.com:443")
		if err != nil {
			return map[string]any{"error": err.Error()}
		}
		c.Close()
		return map[string]any{"done": true}
	}
	if j.Files != nil {
		return downloadAll(j)
	}
	return download(j)
}

/* ---- the process -------------------------------------------------------------- */

// removeTree: empties dir, folders' entries first, following no link.
func removeTree(dir string) {
	names, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, n := range names {
		p := filepath.Join(dir, n.Name())
		st, err := os.Lstat(p)
		if err != nil {
			continue
		}
		if st.IsDir() {
			removeTree(p)
			os.Remove(p)
		} else {
			os.Remove(p)
		}
	}
}

func decodeJob(raw json.RawMessage) (*fetchJob, error) {
	j := &fetchJob{file: -1}
	if err := json.Unmarshal(raw, j); err != nil {
		return nil, err
	}
	var probe map[string]json.RawMessage
	_ = json.Unmarshal(raw, &probe) // read whole just above
	_, j.hasDNS = probe["dns"]
	if string(probe["dns"]) == "null" {
		j.hasDNS = false
	}
	return j, nil
}

func fetchMain(args []string) int {
	pool := &transportPool{}
	if len(args) > 0 && args[0] == "serve" {
		return fetchServe(pool)
	}
	input, _ := io.ReadAll(os.Stdin)
	var raw json.RawMessage
	var j *fetchJob
	err := json.Unmarshal(input, &raw)
	if err == nil {
		j, err = decodeJob(raw)
	}
	if err != nil || j == nil || len(raw) == 0 || raw[0] != '{' {
		emitLine(map[string]any{"error": "bad job"})
		return 2
	}
	j.pool = pool
	r := runJob(j)
	emitLine(r)
	if _, bad := r["error"]; bad {
		return 1
	}
	return 0
}

func fetchServe(pool *transportPool) int {
	var wg sync.WaitGroup
	var mu sync.Mutex
	running := map[string]context.CancelFunc{} // by id
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 64<<10), 64<<20)
	for sc.Scan() {
		text := strings.TrimSpace(sc.Text())
		if text == "" {
			continue
		}
		var msg struct {
			ID     json.RawMessage `json:"id"`
			Remove *string         `json:"remove"`
			Stop   bool            `json:"stop"`
			Job    json.RawMessage `json:"job"`
		}
		if err := json.Unmarshal([]byte(text), &msg); err != nil {
			emitLine(map[string]any{"error": "bad job"})
			continue
		}
		var id any
		_ = json.Unmarshal(msg.ID, &id) // an id that is no JSON value answers as null
		say := func(obj map[string]any) {
			obj["id"] = id
			emitLine(obj)
		}
		if msg.Remove != nil {
			removeTree(*msg.Remove)
			say(map[string]any{"removed": true})
			continue
		}
		if msg.Stop {
			mu.Lock()
			stop := running[string(msg.ID)]
			mu.Unlock()
			if stop != nil {
				stop()
			}
			continue
		}
		if len(msg.Job) == 0 || msg.Job[0] != '{' {
			say(map[string]any{"error": "bad job"})
			continue
		}
		j, err := decodeJob(msg.Job)
		if err != nil {
			say(map[string]any{"error": "bad job"})
			continue
		}
		j.pool = pool
		j.emit = say
		ctx, cancel := context.WithCancel(context.Background())
		j.halt = &haltCtx{ctx: ctx, cancel: cancel}
		key := string(msg.ID)
		mu.Lock()
		running[key] = cancel
		mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := runJob(j)
			mu.Lock()
			delete(running, key)
			mu.Unlock()
			cancel()
			say(r)
		}()
	}
	wg.Wait()
	pool.closeAll()
	return 0
}
