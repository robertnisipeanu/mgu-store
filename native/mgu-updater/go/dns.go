package main

// Name lookups for downloads: A records from the uplink lease's name
// servers (a network joined since a download started has its own), else
// the system's resolver. Answers are kept dnsTTL.

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"net"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	dnsTTL        = 30 * time.Second
	dnsCacheMax   = 128
	dnsTryWait    = 5 * time.Second
	dnsTries      = 4
	leaseCacheMax = 16
)

type dnsConfig struct {
	Servers []string
	Source  string
	tryWait time.Duration
}

type lookupFunc func(ctx context.Context, host string) (string, error)

type dnsError struct {
	code string
	host string
}

func (e *dnsError) Error() string { return fmt.Sprintf("query%s %s %s", "A", e.code, e.host) }

var dnsCache = struct {
	sync.Mutex
	m map[string]dnsHit
}{m: map[string]dnsHit{}}

type dnsHit struct {
	ip string
	at time.Time
}

// lookupVia: a lookup through servers ("1.2.3.4" or "1.2.3.4:5300"); the
// system resolver when there are none.
func lookupVia(dns dnsConfig) lookupFunc {
	return func(ctx context.Context, host string) (string, error) {
		if ip := net.ParseIP(host); ip != nil {
			return host, nil
		}
		if len(dns.Servers) == 0 {
			addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return "", err
			}
			for _, a := range addrs {
				if a.IP.To4() != nil {
					return a.IP.String(), nil
				}
			}
			if len(addrs) == 0 {
				return "", &dnsError{code: "ENOTFOUND", host: host}
			}
			return addrs[0].IP.String(), nil
		}
		key := dns.Source + "\x00" + strings.Join(dns.Servers, ",") + "\x00" + host
		dnsCache.Lock()
		hit, ok := dnsCache.m[key]
		dnsCache.Unlock()
		if ok && time.Since(hit.at) < dnsTTL && time.Since(hit.at) >= 0 {
			return hit.ip, nil
		}
		ips, err := resolve4(ctx, dns, host)
		if err != nil {
			return "", err
		}
		ip := ips[0]
		dnsCache.Lock()
		if len(dnsCache.m) >= dnsCacheMax {
			dnsCache.m = map[string]dnsHit{}
		}
		dnsCache.m[key] = dnsHit{ip: ip, at: time.Now()}
		dnsCache.Unlock()
		return ip, nil
	}
}

func serverAddr(s string) string {
	if _, _, err := net.SplitHostPort(s); err == nil {
		return s
	}
	return net.JoinHostPort(strings.Trim(s, "[]"), "53")
}

// resolve4: host's A records from servers, each asked in turn.
func resolve4(ctx context.Context, dns dnsConfig, host string) ([]string, error) {
	name := strings.TrimSuffix(host, ".")
	q := make([]byte, 12, 512)
	id := uint16(rand.Uint32())
	binary.BigEndian.PutUint16(q[0:], id)
	q[2] = 1 // recursion desired
	q[5] = 1 // one question
	for _, label := range strings.Split(name, ".") {
		if len(label) == 0 || len(label) > 63 {
			return nil, &dnsError{code: "EBADNAME", host: host}
		}
		q = append(q, byte(len(label)))
		q = append(q, label...)
	}
	q = append(q, 0, 0, 1, 0, 1)
	var last error = &dnsError{code: "ETIMEOUT", host: host}
	wait := dns.tryWait
	if wait == 0 {
		wait = dnsTryWait
	}
	for try := 0; try < dnsTries; try++ {
		for _, s := range dns.Servers {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			ips, err, final := askServer(ctx, serverAddr(s), dns.Source, q, id, host, wait)
			if final {
				return ips, err
			}
			last = err
		}
	}
	return nil, last
}

// askServer: one server's answer; final when it settles the lookup.
func askServer(ctx context.Context, addr, source string, q []byte, id uint16, host string, wait time.Duration) ([]string, error, bool) {
	var d net.Dialer
	if ip := net.ParseIP(source).To4(); ip != nil {
		d.LocalAddr = &net.UDPAddr{IP: ip}
	}
	conn, err := d.DialContext(ctx, "udp", addr)
	if err != nil {
		return nil, &dnsError{code: "ECONNREFUSED", host: host}, false
	}
	defer conn.Close()
	deadline := time.Now().Add(wait)
	if dl, ok := ctx.Deadline(); ok && dl.Before(deadline) {
		deadline = dl
	}
	conn.SetDeadline(deadline)
	stop := context.AfterFunc(ctx, func() { conn.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	if _, err := conn.Write(q); err != nil {
		return nil, &dnsError{code: "ECONNREFUSED", host: host}, false
	}
	buf := make([]byte, 1500)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			if errors.Is(err, syscall.ECONNREFUSED) {
				return nil, &dnsError{code: "ECONNREFUSED", host: host}, false
			}
			return nil, &dnsError{code: "ETIMEOUT", host: host}, false
		}
		r := buf[:n]
		if n < 12 || binary.BigEndian.Uint16(r[0:]) != id || r[2]&0x80 == 0 {
			continue
		}
		switch r[3] & 0x0f {
		case 0:
		case 3:
			return nil, &dnsError{code: "ENOTFOUND", host: host}, true
		case 2:
			return nil, &dnsError{code: "ESERVFAIL", host: host}, false
		case 5:
			return nil, &dnsError{code: "EREFUSED", host: host}, false
		default:
			return nil, &dnsError{code: "EBADRESP", host: host}, false
		}
		ips := answersA(r)
		if len(ips) == 0 {
			return nil, &dnsError{code: "ENODATA", host: host}, true
		}
		return ips, nil, true
	}
}

func dnsSkipName(r []byte, i int) int {
	for i < len(r) {
		l := int(r[i])
		if l == 0 {
			return i + 1
		}
		if l&0xc0 == 0xc0 {
			return i + 2
		}
		i += l + 1
	}
	return -1
}

// answersA: the A records of a DNS answer.
func answersA(r []byte) []string {
	var out []string
	qd := int(binary.BigEndian.Uint16(r[4:]))
	an := int(binary.BigEndian.Uint16(r[6:]))
	i := 12
	for k := 0; k < qd; k++ {
		if i = dnsSkipName(r, i); i < 0 || i+4 > len(r) {
			return out
		}
		i += 4
	}
	for k := 0; k < an; k++ {
		if i = dnsSkipName(r, i); i < 0 || i+10 > len(r) {
			return out
		}
		typ := binary.BigEndian.Uint16(r[i:])
		class := binary.BigEndian.Uint16(r[i+2:])
		l := int(binary.BigEndian.Uint16(r[i+8:]))
		i += 10
		if i+l > len(r) {
			return out
		}
		if typ == 1 && class == 1 && l == 4 {
			out = append(out, net.IP(r[i:i+4]).String())
		}
		i += l
	}
	return out
}

var leaseCache = struct {
	sync.Mutex
	m map[string]leaseHit
}{m: map[string]leaseHit{}}

type leaseHit struct {
	stamp string
	dns   dnsConfig
}

// A nil server list means the uplink is down. An empty list selects the system resolver.
func leaseDNS(file string) dnsConfig {
	st, err := os.Stat(file)
	leaseCache.Lock()
	defer leaseCache.Unlock()
	if err != nil {
		delete(leaseCache.m, file)
		return dnsConfig{}
	}
	stamp := fmt.Sprintf("%d:%d:%v", st.Size(), st.ModTime().UnixNano(), statStamp(st))
	if hit, ok := leaseCache.m[file]; ok && hit.stamp == stamp {
		return hit.dns
	}
	b, err := os.ReadFile(file)
	var lease struct {
		DNS    any    `json:"dns"`
		Source string `json:"dnsSource"`
	}
	if err != nil || json.Unmarshal(b, &lease) != nil {
		delete(leaseCache.m, file)
		return dnsConfig{}
	}
	dns := dnsConfig{Servers: []string{}, Source: lease.Source}
	if list, ok := lease.DNS.([]any); ok {
		for _, s := range list {
			if t, ok := s.(string); ok {
				dns.Servers = append(dns.Servers, t)
			}
		}
	}
	if len(leaseCache.m) >= leaseCacheMax {
		leaseCache.m = map[string]leaseHit{}
	}
	leaseCache.m[file] = leaseHit{stamp: stamp, dns: dns}
	return dns
}

func statStamp(st os.FileInfo) string {
	if s, ok := st.Sys().(*syscall.Stat_t); ok {
		return fmt.Sprintf("%d", s.Ino)
	}
	return ""
}
