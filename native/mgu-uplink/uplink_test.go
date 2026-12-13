package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0644); err != nil {
		t.Fatal(err)
	}
}

func TestLoadConfig(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "c.conf")
	writeFile(t, p, "# comment\napps = store, voice # trailing\nuids = 12990,12991\nuplink = netdev:vethuplink\n")
	c, err := loadConfig(p)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.Apps, []string{"store", "voice"}) || !reflect.DeepEqual(c.UIDs, []int{12990, 12991}) ||
		c.Uplink != "netdev:vethuplink" || c.Table != 110 || c.Pref != 1100 || c.Ignored != nil {
		t.Fatalf("parsed %+v", c)
	}
	for _, bad := range []string{"uids = 0\n", "uids = x\n", "nope = 1\n", "table = 254\n", "uplink = ppp\n",
		"apps = a/b\n", "uplink = netdev:\n", "rule_pref = 32765\n",
		"uids = 4294967296\n", "uids = -1\n", "run_dir = /tmp\n"} {
		writeFile(t, p, bad)
		if _, err := loadConfig(p); err == nil {
			t.Errorf("%q: accepted", bad)
		}
	}
}

func TestLocalConf(t *testing.T) {
	dir := t.TempDir()
	p, local := filepath.Join(dir, "c.conf"), filepath.Join(dir, "local.conf")
	writeFile(t, p, "local_conf = "+local+"\napps = store\nuids = 12990\nuplink = auto\n")
	c, err := loadConfig(p)
	if err != nil || !reflect.DeepEqual(c.Apps, []string{"store"}) || c.Uplink != "auto" {
		t.Fatalf("without a local file: %+v %v", c, err)
	}
	writeFile(t, local, "apps = voice, store\nuplink = netdev:vethuplink\n")
	c, err = loadConfig(p)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.Apps, []string{"voice", "store"}) || c.Uplink != "netdev:vethuplink" ||
		!reflect.DeepEqual(c.UIDs, []int{12990}) {
		t.Fatalf("with a local file: %+v", c)
	}
	for _, bad := range []string{"local_conf = /elsewhere\n", "uids = 0\n", "nope = 1\n"} {
		writeFile(t, local, bad)
		if _, err := loadConfig(p); err == nil {
			t.Errorf("local %q: accepted", bad)
		}
	}
}

// A device kind or adapter left in a unit's local conf (a stick-only
// "uplink = usbecm", a usb_device) is ignored: the uplink stays on auto and
// takes whatever is plugged in, and the other settings still apply.
func TestDeviceChoiceIgnored(t *testing.T) {
	dir := t.TempDir()
	p, local := filepath.Join(dir, "c.conf"), filepath.Join(dir, "local.conf")
	writeFile(t, p, "local_conf = "+local+"\napps = store\nuplink = auto\n")
	for _, kind := range []string{"usb", "usbecm", "rndis", "ncm", "iphone"} {
		writeFile(t, local, "# This unit: the stick\nuplink = "+kind+"\nusb_device = 12d1:14dc\napps = voice\n")
		c, err := loadConfig(p)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		if c.Uplink != "auto" || !reflect.DeepEqual(c.Apps, []string{"voice"}) ||
			!reflect.DeepEqual(c.Ignored, []string{"uplink = " + kind, "usb_device = 12d1:14dc"}) {
			t.Fatalf("%s: %+v", kind, c)
		}
		if up, err := parseUplink(c); err != nil || up.String() != "auto" {
			t.Fatalf("%s: uplink %v %v", kind, up, err)
		}
	}
}

// A local uids adds to the shipped ones: an override written for an older
// shipped list (12990, 12991) keeps the shipped 12993.
func TestLocalUIDsAddToShipped(t *testing.T) {
	dir := t.TempDir()
	p, local := filepath.Join(dir, "c.conf"), filepath.Join(dir, "local.conf")
	writeFile(t, p, "local_conf = "+local+"\nuids = 12990, 12993\n")
	writeFile(t, local, "uids = 12990, 12991\n")
	c, err := loadConfig(p)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.UIDs, []int{12990, 12993, 12991}) {
		t.Fatalf("uids %v, want [12990 12993 12991]", c.UIDs)
	}
}

func TestResolveUIDs(t *testing.T) {
	c := defaults()
	c.OAPDir = t.TempDir()
	c.Apps = []string{"store", "missing", "doom"}
	c.UIDs = []int{12990, 12207}
	writeFile(t, c.uidsFile(), "12203=trigger_service\n12205=store\n12207=doom")
	uids, byApp, missing := resolveUIDs(c)
	if !reflect.DeepEqual(uids, []int{12205, 12207, 12990}) ||
		!reflect.DeepEqual(byApp, map[string]int{"store": 12205, "doom": 12207}) ||
		!reflect.DeepEqual(missing, []string{"missing"}) {
		t.Fatalf("uids %v byApp %v missing %v", uids, byApp, missing)
	}
}

func TestHookLease(t *testing.T) {
	env := map[string]string{"ip": "192.168.8.100", "subnet": "255.255.255.0", "router": "192.168.8.1 192.168.8.2",
		"dns": "192.168.8.1 fe80::1", "lease": "43200"}
	e := eventFromEnv("bound", func(k string) string { return env[k] })
	l, err := e.lease("vethuplink", true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if l.IP != "192.168.8.100" || l.DNSSource != "" || l.Prefix != 24 || l.Router != "192.168.8.1" ||
		!reflect.DeepEqual(l.DNS, []string{"192.168.8.1"}) || l.LeaseSec != 43200 || l.Interface != "vethuplink" {
		t.Fatalf("lease %+v", l)
	}
	if l, err := e.lease("vethuplink", false, nil); err != nil || l.DNSSource != "192.168.8.100" {
		t.Fatalf("lease without port selectors: %+v, %v", l, err)
	}
	// the configured servers first, then the network's own not among them
	env["dns"] = "192.168.8.1 8.8.8.8"
	e = eventFromEnv("bound", func(k string) string { return env[k] })
	if l, err := e.lease("vethuplink", true, publicDNS); err != nil ||
		!reflect.DeepEqual(l.DNS, []string{"8.8.8.8", "8.8.4.4", "1.1.1.1", "9.9.9.9", "192.168.8.1"}) {
		t.Fatalf("lease dns with public servers first: %+v, %v", l, err)
	}
	if l, _ := e.lease("vethuplink", true, publicDNS); &l.DNS[0] == &publicDNS[0] {
		t.Fatal("lease dns shares the configured list")
	}
	env["router"] = ""
	if _, err := eventFromEnv("bound", func(k string) string { return env[k] }).lease("vethuplink", true, nil); err == nil {
		t.Fatal("lease without a router accepted")
	}
}

func TestNftRuleset(t *testing.T) {
	r := nftRuleset([]string{"vethuplink", "wlan1"}, []int{12205, 12990}, pageAccess{ifname: "vethuplink", from: "172.20.10.1", to: "172.20.10.2"})
	if strings.Count(r, "tcp dport") != 1 {
		t.Errorf("want one way in, the router's to the phone page:\n%s", r)
	}
	if n := nftRuleset([]string{"vethuplink"}, []int{12205}, pageAccess{ifname: "vethuplink", from: "1.2.3.4; drop", to: "172.20.10.2"}); strings.Contains(n, "tcp dport") {
		t.Errorf("a router that is no IPv4 address let in:\n%s", n)
	}
	for _, want := range []string{
		"\t\tiifname \"vethuplink\" udp sport 67 udp dport 68 accept\n\t\tiifname \"vethuplink\" ip saddr 172.20.10.1 ip daddr 172.20.10.2 tcp dport 8470 accept\n\t\tiifname \"vethuplink\" counter drop\n",
		"add table inet mgu_uplink\ndelete table inet mgu_uplink\n",
		`oifname "vethuplink" meta nfproto ipv4 meta skuid 12205 accept`,
		`oifname "vethuplink" meta nfproto ipv4 meta skuid 12990 accept`,
		`oifname "vethuplink" counter drop`,
		`iifname "vethuplink" counter drop`,
		`oifname "wlan1" meta nfproto ipv4 meta skuid 12205 accept`,
		`oifname "wlan1" counter drop`,
		`iifname "wlan1" counter drop`,
		"\t\tiifname \"wlan1\" drop\n\t\toifname \"wlan1\" drop\n\t}\n}\n",
	} {
		if !strings.Contains(r, want) {
			t.Errorf("ruleset lacks %q:\n%s", want, r)
		}
	}
}

func TestWantRules(t *testing.T) {
	c := defaults()
	want := wantRules(c, []int{12205, 12990}, nil, nil)
	if len(want) != 4 {
		t.Fatalf("%d rules, want 4 (2 per uid)", len(want))
	}
	for k, r := range want {
		switch k.pref {
		case c.Pref + prefMain:
			if r.Table != mainTable || r.SuppressPrefixlen != 0 {
				t.Errorf("main rule %+v", r)
			}
		case c.Pref + prefUplink:
			if r.Table != c.Table {
				t.Errorf("uplink rule %+v", r)
			}
		default:
			t.Errorf("unexpected rule %+v", k)
		}
	}
}

// fakeNetdev adds /sys/class/net/<name> with its USB interface and device.
func fakeNetdev(t *testing.T, sys, name, typ, driver, vid, pid string) {
	t.Helper()
	dev := filepath.Join(sys, "devices", name, "1-1")
	intf := filepath.Join(dev, "1-1:1.0")
	writeFile(t, filepath.Join(dev, "idVendor"), vid+"\n")
	writeFile(t, filepath.Join(dev, "idProduct"), pid+"\n")
	for _, d := range []string{filepath.Join(sys, "bus", "usb"), filepath.Join(sys, "drivers", driver)} {
		os.MkdirAll(d, 0755)
	}
	os.MkdirAll(intf, 0755)
	os.Symlink(filepath.Join(sys, "bus", "usb"), filepath.Join(intf, "subsystem"))
	os.Symlink(filepath.Join(sys, "drivers", driver), filepath.Join(intf, "driver"))
	net := filepath.Join(sys, "class", "net", name)
	writeFile(t, filepath.Join(net, "type"), typ+"\n")
	os.Symlink(intf, filepath.Join(net, "device"))
}

func TestUSBNetdevs(t *testing.T) {
	sys := t.TempDir()
	class := filepath.Join(sys, "class", "net")
	fakeNetdev(t, sys, "eth2", "1", "ax88179_178a", "0b95", "1790")
	fakeNetdev(t, sys, "eth1", "1", "asix", "0b95", "772b")
	fakeNetdev(t, sys, "wlan0", "1", "rndis_host", "1234", "0001")
	os.MkdirAll(filepath.Join(class, "wlan0", "wireless"), 0755)
	fakeNetdev(t, sys, "wwan0", "519", "qmi_wwan", "1199", "9071")
	fakeNetdev(t, sys, "eth3", "1", "unknown_drv", "abcd", "0001")
	writeFile(t, filepath.Join(class, "eth0", "type"), "1\n") // not USB

	if got := usbNetdevs(class); !reflect.DeepEqual(got, []string{"eth1", "eth2"}) {
		t.Errorf("any adapter: %v", got)
	}
	fakeNetdev(t, sys, Ifname, "1", "asix", "0b95", "7720")
	if got := usbNetdevs(class); len(got) == 0 || got[0] != Ifname {
		t.Errorf("leftover %s not first: %v", Ifname, got)
	}
}

func TestAppStateIgnoresPlantedLinks(t *testing.T) {
	if os.Getuid() != 0 {
		t.Skip("chown needs root")
	}
	c := defaults()
	c.OAPDir, c.RunDir = t.TempDir(), t.TempDir()
	data := filepath.Join(c.OAPDir, "oap_12205", "data")
	victim := filepath.Join(t.TempDir(), "victim")
	writeFile(t, victim, "keep\n")
	os.MkdirAll(data, 0770)
	os.Symlink(victim, filepath.Join(data, appStateName+".tmp"))
	os.Symlink(victim, filepath.Join(data, appStateName))
	// An app that is not allowed: its data dir is a link to elsewhere.
	elsewhere := t.TempDir()
	writeFile(t, filepath.Join(elsewhere, appStateName), "keep\n")
	os.MkdirAll(filepath.Join(c.OAPDir, "oap_12207"), 0770)
	os.Symlink(elsewhere, filepath.Join(c.OAPDir, "oap_12207", "data"))

	l := &Lease{Interface: Ifname, IP: "192.168.8.100", Prefix: 24, Router: "192.168.8.1"}
	if err := syncAppState(c, map[string]int{"store": 12205}, l); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{victim, filepath.Join(elsewhere, appStateName)} {
		if b, _ := os.ReadFile(p); string(b) != "keep\n" {
			t.Errorf("%s changed: %q", p, b)
		}
	}
	st, err := os.Lstat(filepath.Join(data, appStateName))
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm() != 0640 {
		t.Fatalf("uplink.json: %v %v", st, err)
	}
	if b, _ := os.ReadFile(filepath.Join(data, appStateName)); !strings.Contains(string(b), `"ip": "192.168.8.100"`) {
		t.Errorf("uplink.json holds %q", b)
	}
	if err := syncAppState(c, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(data, appStateName)); !os.IsNotExist(err) {
		t.Errorf("uplink.json left after going offline: %v", err)
	}
}

func TestSameLeaseIgnoresOnlyRenewTime(t *testing.T) {
	l := Lease{Interface: Ifname, IP: "192.168.8.100", Prefix: 24, Router: "192.168.8.1", DNS: []string{"192.168.8.1"}, LeaseSec: 3600, Updated: "2026-11-19T10:00:00Z"}
	renewed := l
	renewed.Updated = "2026-11-19T10:30:00Z"
	if !sameLease(marshalJSON(l), marshalJSON(renewed)) {
		t.Error("a renewal that changes only its time rewrites the apps' files")
	}
	moved := renewed
	moved.DNS = []string{"8.8.8.8"}
	if sameLease(marshalJSON(l), marshalJSON(moved)) {
		t.Error("new dns servers do not reach the apps")
	}
	if sameLease(nil, marshalJSON(l)) {
		t.Error("an app without the file does not get it")
	}
}

func TestEnsureUnitAcceptSingleCall(t *testing.T) {
	defer func(f func(string, ...string) (string, error)) { runNFT = f }(runNFT)
	c := defaults()

	// Chain absent: single nft invocation, no error.
	var calls [][]string
	runNFT = func(stdin string, args ...string) (string, error) {
		calls = append(calls, args)
		return "", errors.New("No such file or directory")
	}
	if err := ensureUnitAccept(c, []string{Ifname}); err != nil {
		t.Fatalf("chain absent: %v", err)
	}
	if len(calls) != 1 {
		t.Fatalf("chain absent made %d nft calls, want 1: %v", len(calls), calls)
	}

	// Chain present and already matching: single nft invocation.
	calls = nil
	runNFT = func(stdin string, args ...string) (string, error) {
		calls = append(calls, args)
		return "table ip filter {\n\tchain output {\n\t\toifname \"" + Ifname + "\" accept comment \"" + nftComment + "\" # handle 12\n\t}\n}\n", nil
	}
	if err := ensureUnitAccept(c, []string{Ifname}); err != nil {
		t.Fatalf("matching: %v", err)
	}
	if len(calls) != 1 {
		t.Fatalf("matching rules made %d nft calls, want 1: %v", len(calls), calls)
	}
}

func TestReconcileFirewallCadence(t *testing.T) {
	defer func(f func(string, ...string) (string, error), d time.Duration) { runNFT, fwCheckEvery = f, d }(runNFT, fwCheckEvery)
	fwCheckEvery = 60 * time.Millisecond
	c := defaults()
	s := &service{cfg: c, up: newScanUplink(c)}

	tablePresent := true
	var calls []string
	runNFT = func(stdin string, args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		calls = append(calls, cmd)
		switch cmd {
		case "list table inet " + nftTable:
			if !tablePresent {
				return "", errors.New("absent")
			}
			return "", nil
		case "-a list chain ip filter output":
			return "oifname \"" + Ifname + "\" accept comment \"" + nftComment + "\" # handle 5\n", nil
		}
		return "", nil
	}

	// Initial forced apply installs firewall.
	if err := s.reconcileFirewall(true, false, []int{12205}); err != nil {
		t.Fatal(err)
	}
	if len(calls) == 0 || calls[0] != "-f -" {
		t.Fatalf("initial apply: %v", calls)
	}

	// Idle ticks within fwCheckEvery invoke no nft subprocesses.
	calls = nil
	if err := s.reconcileFirewall(false, false, []int{12205}); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 0 {
		t.Fatalf("idle tick ran nft: %v", calls)
	}

	// UID change applies immediately without waiting for fwCheckEvery.
	if err := s.reconcileFirewall(false, true, []int{12205, 12990}); err != nil {
		t.Fatal(err)
	}
	if len(calls) == 0 || calls[0] != "-f -" {
		t.Fatalf("uid change did not apply immediately: %v", calls)
	}

	// After fwCheckEvery, periodic check verifies table and chain without re-applying.
	calls = nil
	time.Sleep(fwCheckEvery + 15*time.Millisecond)
	if err := s.reconcileFirewall(false, false, []int{12205, 12990}); err != nil {
		t.Fatal(err)
	}
	if want := []string{"list table inet " + nftTable, "-a list chain ip filter output"}; !reflect.DeepEqual(calls, want) {
		t.Fatalf("periodic check calls %v, want %v", calls, want)
	}

	// If table disappeared on next periodic check, applyFirewall restores it.
	calls = nil
	tablePresent = false
	time.Sleep(fwCheckEvery + 15*time.Millisecond)
	if err := s.reconcileFirewall(false, false, []int{12205, 12990}); err != nil {
		t.Fatal(err)
	}
	if len(calls) < 2 || calls[1] != "-f -" {
		t.Fatalf("missing table not restored: %v", calls)
	}
}

func TestReconcileAppStateSkipAndResync(t *testing.T) {
	defer func(d time.Duration) { appSyncEvery = d }(appSyncEvery)
	appSyncEvery = 60 * time.Millisecond
	c := defaults()
	c.OAPDir, c.RunDir = t.TempDir(), t.TempDir()
	l := &Lease{Interface: Ifname, IP: "192.168.8.100", Prefix: 24, Router: "192.168.8.1", DNS: []string{"1.1.1.1"}, Updated: "t1"}
	s := &service{cfg: c, lease: l}
	byApp := map[string]int{}

	if err := s.reconcileAppState(true, false, byApp); err != nil {
		t.Fatal(err)
	}
	if !exists(c.leaseFile()) {
		t.Fatal("lease.json not written")
	}

	// Unchanged state within appSyncEvery skips syncAppState.
	os.Remove(c.leaseFile())
	if err := s.reconcileAppState(false, false, byApp); err != nil {
		t.Fatal(err)
	}
	if exists(c.leaseFile()) {
		t.Fatal("syncAppState ran on unchanged idle tick")
	}

	// Lease change triggers immediate sync.
	l2 := *l
	l2.Updated = "t2"
	s.lease = &l2
	if err := s.reconcileAppState(false, false, byApp); err != nil {
		t.Fatal(err)
	}
	if !exists(c.leaseFile()) {
		t.Fatal("lease change did not sync")
	}

	// Periodic resync picks up external changes after appSyncEvery.
	os.Remove(c.leaseFile())
	time.Sleep(appSyncEvery + 15*time.Millisecond)
	if err := s.reconcileAppState(false, false, byApp); err != nil {
		t.Fatal(err)
	}
	if !exists(c.leaseFile()) {
		t.Fatal("periodic resync did not restore lease.json")
	}
}

func TestEnsureUnitAcceptDeleteErrorStillInserts(t *testing.T) {
	defer func(f func(string, ...string) (string, error)) { runNFT = f }(runNFT)
	c := defaults()
	var inserts [][]string
	runNFT = func(stdin string, args ...string) (string, error) {
		if len(args) > 0 && args[0] == "-a" {
			return "table ip filter {\n\tchain output {\n\t\toifname \"" + Ifname + "\" accept comment \"" + nftComment + "\" # handle 12\n\t}\n}\n", nil
		}
		if len(args) > 0 && args[0] == "delete" {
			return "", errors.New("stale handle")
		}
		if len(args) > 0 && args[0] == "insert" {
			inserts = append(inserts, args)
		}
		return "", nil
	}
	if err := ensureUnitAccept(c, []string{Ifname, "wlan0"}); err != nil {
		t.Fatalf("update: %v", err)
	}
	if len(inserts) != 2 {
		t.Fatalf("inserts=%v, want 2", inserts)
	}
}

func TestWiFiSignalHysteresis(t *testing.T) {
	p := newWiFiProvider(defaults(), "")
	sig := func(v int) *int { return &v }
	p.publish(wifiStatus{Enabled: true, Link: "connected", SSID: "Home", Signal: sig(-60)})
	if got := p.status().Signal; got == nil || *got != -60 {
		t.Fatalf("initial signal: %v", got)
	}
	// +/- 2 dBm jitter within signalRefresh is suppressed.
	p.publish(wifiStatus{Enabled: true, Link: "connected", SSID: "Home", Signal: sig(-58)})
	if got := p.status().Signal; got == nil || *got != -60 {
		t.Fatalf("jitter should be suppressed, got %v", *got)
	}
	// >= 3 dBm change publishes immediately.
	p.publish(wifiStatus{Enabled: true, Link: "connected", SSID: "Home", Signal: sig(-57)})
	if got := p.status().Signal; got == nil || *got != -57 {
		t.Fatalf("3 dBm change should publish, got %v", *got)
	}
}

func TestPhoneBandRetriesEachTick(t *testing.T) {
	p := newWiFiProvider(defaults(), "")
	calls := 0
	p.groupFreq = func(string) (int, error) {
		calls++
		return 0, errors.New("not ready")
	}
	sess := projSession{kind: projCarPlay, ifaces: []string{"p2p-wlan0-0"}}
	if b := p.phoneBand(sess); b != 0 || calls != 1 {
		t.Fatalf("first call: band=%d calls=%d", b, calls)
	}
	p.groupFreq = func(string) (int, error) {
		calls++
		return 5745, nil
	}
	if b := p.phoneBand(sess); b != 5 || calls != 2 {
		t.Fatalf("immediate retry: band=%d calls=%d", b, calls)
	}
}

// A group the car took down and set up again within its quiet has its
// frequency read again: it may be on another band.
func TestPhoneBandGroupBack(t *testing.T) {
	dir := t.TempDir()
	p := newWiFiProvider(defaults(), "")
	p.sys, p.proc = filepath.Join(dir, "sys"), filepath.Join(dir, "proc")
	group := filepath.Join(p.sys, "p2p-wlan0-0")
	os.MkdirAll(group, 0755)
	freq, calls := 5745, 0
	p.groupFreq = func(string) (int, error) {
		calls++
		if !exists(group) {
			return 0, errors.New("no such interface")
		}
		return freq, nil
	}
	rx := map[string]uint64{"p2p-wlan0-0": 100}
	look := func() projSession {
		rx["p2p-wlan0-0"] += 1500
		fakeProc(t, p.proc, rx)
		return p.session()
	}
	look()
	if s := look(); p.phoneBand(s) != 5 || p.phoneBand(look()) != 5 || calls != 1 {
		t.Fatalf("on 5 GHz: %d reads", calls)
	}
	os.RemoveAll(group)
	delete(rx, "p2p-wlan0-0")
	fakeProc(t, p.proc, rx)
	if s := p.session(); !s.inUse() || p.phoneBand(s) != 0 {
		t.Fatalf("gone: %+v", s)
	}
	os.MkdirAll(group, 0755)
	freq, rx["p2p-wlan0-0"] = 2437, 10
	if s := look(); p.phoneBand(s) != 2 {
		t.Fatalf("back on 2.4 GHz: %+v %v", s, p.freqs)
	}
}

func TestFramerTXBufReuse(t *testing.T) {
	par := ntbParams{formats: 1, outMax: 2048, outDiv: 4, outRem: 0, outAlign: 4}
	big := make([]byte, 200)
	for i := range big {
		big[i] = 0xee
	}
	small := []byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14}
	// NCM reuse from larger frame to smaller frame preserves zero terminator.
	buf := buildNTB16Into(nil, 1, big, par)
	buf = buildNTB16Into(buf, 2, small, par)
	var got [][]byte
	if err := parseNTB16(buf, func(f []byte) { got = append(got, append([]byte{}, f...)) }); err != nil {
		t.Fatalf("parseNTB16: %v", err)
	}
	if len(got) != 1 || string(got[0]) != string(small) {
		t.Fatalf("ncm reuse: got %x want %x", got, small)
	}
	// RNDIS reuse clears trailing pad byte after a larger frame.
	rbuf := rndisPacketInto(nil, make([]byte, 600), 512)
	rbuf[512] = 0xff
	rbuf = rndisPacketInto(rbuf, make([]byte, 468), 512)
	if len(rbuf) != 513 || rbuf[512] != 0 {
		t.Fatalf("rndis reuse pad byte: len=%d pad=%x", len(rbuf), rbuf[512])
	}
}

func TestDNSSetting(t *testing.T) {
	if c := defaults(); !reflect.DeepEqual(c.DNS, []string{"8.8.8.8", "8.8.4.4", "1.1.1.1", "9.9.9.9"}) {
		t.Fatalf("default dns %v", c.DNS)
	}
	c := defaults()
	if err := c.set("dns", "1.1.1.1, 9.9.9.9"); err != nil || !reflect.DeepEqual(c.DNS, []string{"1.1.1.1", "9.9.9.9"}) {
		t.Fatalf("dns list: %v %v", c.DNS, err)
	}
	if err := c.set("dns", "network"); err != nil || len(c.DNS) != 0 {
		t.Fatalf("dns network: %v %v", c.DNS, err)
	}
	for _, bad := range []string{"8.8.8", "192.168.0.300", "::1", "0.0.0.0", "127.0.0.1"} {
		if err := c.set("dns", bad); err == nil {
			t.Fatalf("dns %q accepted", bad)
		}
	}
}
