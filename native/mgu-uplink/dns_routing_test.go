package main

import (
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"

	"github.com/vishvananda/netlink"
	"golang.org/x/sys/unix"
)

func TestLeaseDNSRules(t *testing.T) {
	c := defaults()
	dns := []string{"192.168.0.1", "1.1.1.1", "192.168.0.1", "bad", "::1", "127.0.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"}
	rules := wantRules(c, []int{12707, 12244}, net.ParseIP("192.168.0.25"), dns)
	if len(rules) != 13 {
		t.Fatalf("got %d rules, want two per uid and server, two per uid and one source rule", len(rules))
	}
	for k, r := range rules {
		if r.Dst == nil {
			continue
		}
		if r.Priority != c.Pref || r.Table != c.Table || r.Src.String() != "0.0.0.0/32" ||
			(k.uid != 12707 && k.uid != 12244) || (k.dst != "192.168.0.1/32" && k.dst != "1.1.1.1/32") ||
			(k.proto != unix.IPPROTO_UDP && k.proto != unix.IPPROTO_TCP) || k.dport.Start != 53 || k.dport.End != 53 {
			t.Errorf("unexpected DNS rule: %+v", k)
		}
		if s := ruleString(*r); !strings.Contains(s, " to "+k.dst) || !strings.Contains(s, " dport 53") {
			t.Errorf("incomplete DNS rule in status: %s", s)
		}
	}
}

func TestFallbackDNSRules(t *testing.T) {
	s := service{networkDNS: []string{"192.168.0.1"}}
	rules := wantRules(defaults(), []int{12707}, net.ParseIP("192.168.0.25"), s.servers("198.18.53.53, network"))
	dsts := map[string]int{}
	for k, r := range rules {
		if r.Dst != nil {
			dsts[k.dst]++
		}
	}
	if len(dsts) != 2 || dsts["198.18.53.53/32"] != 2 || dsts["192.168.0.1/32"] != 2 {
		t.Fatalf("DNS rules by server: %v", dsts)
	}
}

func TestOverlappingDNSNetwork(t *testing.T) {
	if os.Getenv("MGU_UPLINK_NETNS_TEST") != "1" {
		t.Skip("set MGU_UPLINK_NETNS_TEST=1 with CAP_SYS_ADMIN, CAP_NET_ADMIN and iproute2")
	}
	// The runtime discards this thread and its namespace when the test returns.
	runtime.LockOSThread()
	if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
		t.Fatal(err)
	}
	ip := func(args string) string {
		t.Helper()
		out, err := exec.Command("ip", strings.Fields(args)...).CombinedOutput()
		if err != nil {
			t.Fatalf("ip %s: %v: %s", args, err, out)
		}
		return string(out)
	}
	ip("link add socnet0 type dummy")
	ip("link set socnet0 up")
	ip("addr add 192.168.0.17/24 dev socnet0")
	ip("route add default via 192.168.0.11 dev socnet0")
	ip("link add wlan1 type dummy")
	ip("link set wlan1 up")
	wifi, err := netlink.LinkByName("wlan1")
	if err != nil {
		t.Fatal(err)
	}
	c := defaults()
	if !supportsDNSRules(c) || len(ownRules(c)) != 0 {
		t.Fatal("kernel lacks port selectors or probe left a rule")
	}
	lease := &Lease{IP: "192.168.0.25", Prefix: 24, Router: "192.168.0.1", DNS: []string{"192.168.0.1"}}
	setRoutes := func() {
		t.Helper()
		if err := setAddress(wifi, lease); err != nil {
			t.Fatal(err)
		}
		if _, err := syncRoutes(c, wifi.Attrs().Index, wifi.Attrs().MTU, lease); err != nil {
			t.Fatal(err)
		}
	}
	setRoutes()
	expect := func(flow, dev string) {
		t.Helper()
		if got := ip("route get " + flow); !strings.Contains(got, "dev "+dev+" ") {
			t.Fatalf("%s: want %s, got %s", flow, dev, got)
		}
	}
	const query = "192.168.0.1 uid 12707 ipproto udp dport 53"
	ip("rule add pref 1100 uidrange 12707-12707 lookup main suppress_prefixlength 0")
	ip("rule add pref 1101 uidrange 12707-12707 lookup 110")
	ip("rule add pref 1102 from 192.168.0.25 lookup 110")
	expect(query, "socnet0")
	sync := func(uid int, changed bool) {
		t.Helper()
		if got, err := syncRules(c, []int{uid}, net.ParseIP(lease.IP), lease.DNS); err != nil || got != changed {
			t.Fatalf("syncRules: changed %v, want %v, error %v", got, changed, err)
		}
	}
	sync(12707, true)
	sync(12707, false)
	expect(query, "wlan1")
	expect(query+" oif socnet0", "socnet0")
	expect("192.168.0.1 uid 12707 oif wlan1 ipproto tcp dport 6801", "wlan1")
	expect("192.168.0.1 uid 12707 ipproto tcp dport 53", "wlan1")
	expect("192.168.0.1 uid 12707 ipproto tcp dport 6801", "socnet0")
	expect("192.168.0.1 uid 12707 ipproto udp dport 54", "socnet0")
	expect("192.168.0.11 uid 12707 ipproto udp dport 53", "socnet0")
	expect("1.1.1.1 uid 12707", "wlan1")
	expect("192.168.0.1 from 192.168.0.17 uid 12707 ipproto udp dport 53", "socnet0")
	expect("192.168.0.11 from 192.168.0.25 uid 12707", "wlan1")
	expect("192.168.0.1 uid 0 ipproto udp dport 53", "socnet0")
	expect("192.168.0.1 uid 12244 ipproto udp dport 53", "socnet0")

	lease.DNS = []string{"192.168.0.2"}
	sync(12707, true)
	expect(query, "socnet0")
	expect("192.168.0.2 uid 12707 ipproto udp dport 53", "wlan1")
	lease.IP = "192.168.0.26"
	setRoutes()
	sync(12244, true)
	expect("192.168.0.2 uid 12707 ipproto udp dport 53", "socnet0")
	expect("192.168.0.2 uid 12244 ipproto tcp dport 53", "wlan1")
	expect("192.168.0.11 from 192.168.0.26 uid 12244", "wlan1")
	if strings.Contains(ip("rule list"), "192.168.0.25") {
		t.Fatal("stale lease source rule")
	}
	// A downgraded binary cleans only the three configured priorities.
	deleteRules(c)
	if strings.Contains(ip("rule list"), "lookup 110") {
		t.Fatal("lease rules survived cleanup")
	}
	sync(12244, true)
	if _, err := syncRules(c, []int{12244}, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := syncRoutes(c, 0, 0, nil); err != nil {
		t.Fatal(err)
	}
	expect("192.168.0.2 uid 12244 ipproto udp dport 53", "socnet0")
	uid := uint32(12244)
	if _, err := netlink.RouteGetWithOptions(net.ParseIP("1.1.1.1"), &netlink.RouteGetOptions{UID: &uid}); err != unix.EHOSTUNREACH {
		t.Fatalf("offline route: want EHOSTUNREACH, got %v", err)
	}
	if len(ownRules(c)) != 2 {
		t.Fatal("lease rules survived disconnect")
	}
}
