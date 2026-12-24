package main

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDNSControls(t *testing.T) {
	status := filepath.Join(t.TempDir(), "status.json")
	u := testUpdater(t, map[string]string{"uplink_status": status})
	u.secret = "store"
	for _, op := range []string{"dns-set", "dns-test"} {
		req := O{"op": op, "server": "cloudflare"}
		if got := u.handle(req, nil, nil); got != "forbidden" {
			t.Fatalf("%s without a secret: %v", op, got)
		}
		req["secret"] = "store"
		if got := u.handle(req, nil, nil); got != "DNS settings unavailable" {
			t.Fatalf("%s with an older uplink: %v", op, got)
		}
	}
	if err := os.WriteFile(status, []byte(`{"state":"online","dns":"9.9.9.9"}`), 0600); err != nil {
		t.Fatal(err)
	}
	u.readUplink()
	if str(obj(u.uplink), "dns") != "quad9" {
		t.Fatalf("status: %v", u.uplink)
	}
	u.dnsTest = "checking"
	if got := u.handle(O{"op": "dns-set", "secret": "store", "server": "google"}, nil, nil); got != "Check in progress" {
		t.Fatalf("concurrent change: %v", got)
	}
	for name, ip := range map[string]string{"google": "8.8.8.8", "cloudflare": "1.1.1.1", "quad9": "9.9.9.9", "network": "network", "192.168.1.1": "192.168.1.1"} {
		msg, why := uplinkOp(O{"op": "dns-set", "server": name, "lease": "forged"})
		if why != "" || msg["server"] != ip || msg["lease"] != nil {
			t.Errorf("%s: %v %q", name, msg, why)
		}
	}
	for _, bad := range []string{"localhost", "::1", "0.0.0.0", "127.0.0.1", "169.254.1.1", "8.8.8.8:53", "224.0.0.1", "999.1.1.1"} {
		if msg, _ := uplinkOp(O{"op": "dns-set", "server": bad}); msg != nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestDNSProbe(t *testing.T) {
	listen := func() *net.UDPConn {
		c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	silent, server := listen(), listen()
	job := fetchJob{ProbeSource: "127.0.0.2", DNS: []string{silent.LocalAddr().String(), server.LocalAddr().String()}}
	done := make(chan map[string]any, 1)
	go func() { done <- runJob(&job) }()
	server.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 512)
	n, addr, err := server.ReadFromUDP(buf)
	if err != nil {
		t.Fatal(err)
	}
	if addr.IP.String() != job.ProbeSource || string(buf[12:n]) != "\x06github\x03com\x00\x00\x01\x00\x01" {
		t.Fatalf("probe from %v: %q", addr, buf[:n])
	}
	// A captive portal's private answer must not become the TLS destination.
	buf[2], buf[7] = 0x81, 1
	answer := append(buf[:n], 0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 192, 168, 1, 1)
	if _, err := server.WriteToUDP(answer, addr); err != nil {
		t.Fatal(err)
	}
	if got := <-done; got["error"] != "no public address" {
		t.Fatalf("private answer: %v", got)
	}
}
