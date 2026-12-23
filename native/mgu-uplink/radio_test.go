package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// onPhy gives the interface name in sys the wiphy phy (a folder under
// sys/../phys), as the kernel's phy80211 link.
func onPhy(t *testing.T, sys, name, phy string) {
	t.Helper()
	dir := filepath.Join(filepath.Dir(sys), "phys", phy)
	os.MkdirAll(dir, 0755)
	os.MkdirAll(filepath.Join(sys, name), 0755)
	os.Remove(filepath.Join(sys, name, "phy80211"))
	if err := os.Symlink(dir, filepath.Join(sys, name, "phy80211")); err != nil {
		t.Fatal(err)
	}
}

func TestRadioHelpers(t *testing.T) {
	sys := filepath.Join(t.TempDir(), "net")
	onPhy(t, sys, "wlan0", "phy0")
	onPhy(t, sys, "p2p-wlan0-0", "phy0")
	onPhy(t, sys, "p2p-dev-wlan0", "phy0")
	onPhy(t, sys, "wlan1", "phy1")
	onPhy(t, sys, "p2p-wfd0-0", "phy2")
	os.MkdirAll(filepath.Join(sys, "p2p-x-0"), 0755) // no phy80211

	if !sharesRadio(sys, "wlan0", []string{"p2p-wlan0-0"}, nil) || sharesRadio(sys, "wlan1", []string{"p2p-wfd0-0"}, nil) {
		t.Fatal("sharesRadio: same and other radio")
	}
	if !sharesRadio(sys, "wlan1", []string{"p2p-x-0"}, nil) || !sharesRadio(sys, "gone", []string{"p2p-wfd0-0"}, nil) || !sharesRadio(sys, "wlan1", nil, nil) {
		t.Fatal("sharesRadio: a radio not known is shared")
	}
	// a group gone keeps the radio it was seen on; one never seen is shared
	onPhy(t, sys, "p2p-wfd0-1", "phy2")
	seen := map[string]string{}
	if sharesRadio(sys, "wlan1", []string{"p2p-wfd0-1"}, seen) {
		t.Fatal("sharesRadio: another radio, seen")
	}
	os.RemoveAll(filepath.Join(sys, "p2p-wfd0-1"))
	if sharesRadio(sys, "wlan1", []string{"p2p-wfd0-1"}, seen) || !sharesRadio(sys, "wlan1", []string{"p2p-wfd0-1"}, nil) {
		t.Fatal("sharesRadio: a group gone")
	}
	if m := radioMates(sys, "wlan0"); strings.Join(m, ",") != "p2p-dev-wlan0,p2p-wlan0-0" {
		t.Fatalf("radioMates(wlan0) = %v", m)
	}
	if m := radioMates(sys, "wlan1"); len(m) != 0 {
		t.Fatalf("radioMates(wlan1) = %v", m)
	}
	// the NXP driver's access point and P2P interfaces on wlan1's radio,
	// switched down, and one of them up
	onPhy(t, sys, "muap0", "phy1")
	onPhy(t, sys, "mwfd0", "phy1")
	writeFile(t, filepath.Join(sys, "muap0", "flags"), "0x1002\n")
	writeFile(t, filepath.Join(sys, "mwfd0", "flags"), "0x1002\n")
	if m := radioMates(sys, "wlan1"); len(m) != 0 {
		t.Fatalf("radioMates(wlan1) with its mates down = %v", m)
	}
	writeFile(t, filepath.Join(sys, "mwfd0", "flags"), "0x1003\n")
	if m := radioMates(sys, "wlan1"); strings.Join(m, ",") != "mwfd0" {
		t.Fatalf("radioMates(wlan1) with mwfd0 up = %v", m)
	}
	if g := carGroup(sys, "wlan0"); g != "p2p-wlan0-0" {
		t.Fatalf("carGroup(wlan0) = %q", g)
	}
	if g := carGroup(sys, "wlan1"); g != "" {
		t.Fatalf("carGroup(wlan1) = %q", g)
	}
	// a radio that can't be read: a group named after the interface
	os.MkdirAll(filepath.Join(sys, "wlan9"), 0755)
	os.MkdirAll(filepath.Join(sys, "p2p-wlan9-0"), 0755)
	if g := carGroup(sys, "wlan9"); g != "p2p-wlan9-0" {
		t.Fatalf("carGroup(wlan9) = %q", g)
	}

	proc := t.TempDir()
	writeFile(t, filepath.Join(proc, "uptime"), "251.37 900.00\n")
	if up, err := uptimeOf(proc); err != nil || up != 251370*time.Millisecond {
		t.Fatalf("uptime %v %v", up, err)
	}
}

// The car's wlan0, while the unit starts: not taken (nothing added to the
// car's supplicant) until the car has a P2P group on the radio; then joined,
// with the car's interface left up or down as the car has it.
func TestCarWiFiWaitsForCarGroup(t *testing.T) {
	p, c, f := carProvider(t)
	f.do(func() { f.starting = true })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "waiting for the car", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiStarting
	})
	time.Sleep(6 * wifiEvery)
	if n := f.called("AddNetwork") + f.called("Reassociate") + f.called("Scan"); n != 0 || p.guarding() {
		t.Fatalf("used the car's radio while it starts: %d calls", n)
	}
	// the car's group on the same radio (the sysfs folder is its wiphy)
	if err := os.Symlink(filepath.Join(p.sys, "wlanc0", "phy80211"), filepath.Join(p.sys, "p2p-wlanc0-0", "phy80211")); err != nil {
		os.MkdirAll(filepath.Join(p.sys, "p2p-wlanc0-0"), 0755)
		if err := os.Symlink(filepath.Join(p.sys, "wlanc0", "phy80211"), filepath.Join(p.sys, "p2p-wlanc0-0", "phy80211")); err != nil {
			t.Fatal(err)
		}
	}
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" && st.SSID == "Robert’s iPhone" })
	var rec wifiRecord
	if b, err := os.ReadFile(c.wifiFile()); err != nil || json.Unmarshal(b, &rec) != nil || !rec.KeepAdmin || rec.Link.Index != 26 {
		t.Fatalf("record %+v (%v)", rec, err)
	}
	// once taken, never held back again
	p.reqMu.Lock()
	started := p.started
	p.reqMu.Unlock()
	if !started {
		t.Fatal("not marked started")
	}
}

// No group (wireless CarPlay off in the car): the end of the unit's
// start-up lets the radio be taken.
func TestCarWiFiWaitsForBoot(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.starting = true })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "waiting for the car", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiStarting
	})
	f.do(func() { f.starting = false })
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
}

// A check that fails, or a unit up for wifiStartMax, holds nothing back.
func TestWiFiStartNeverStuck(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.starting = true })
	p.booted = func() (bool, error) { return false, errors.New("no systemd") }
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	waitWiFi(t, p, "joined though systemd can't be asked", func(st wifiStatus) bool { return st.Link == "connected" })
	p.stop()

	p2, _, f2 := carProvider(t)
	f2.do(func() { f2.starting = true })
	writeFile(t, filepath.Join(p2.proc, "uptime"), "240.5 10.0\n")
	p2.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p2.setEnabled(true)
	p2.start()
	defer p2.stop()
	waitWiFi(t, p2, "joined after wifiStartMax", func(st wifiStatus) bool { return st.Link == "connected" })
}

// Our own radio: held back while the unit starts only when an interface of
// the car's is on the same radio.
func TestWiFiStartOwnRadio(t *testing.T) {
	fastWiFi(t)
	scan := filepath.Join(t.TempDir(), "scan")
	writeScan(t, scan, "40:d6:3c:68:0c:b7\t2462\t-60\t[ESS]\tCafe\t")
	p, _, _ := testProvider(t, scan)
	p.booted = func() (bool, error) { return false, nil }
	p.setEnabled(true)
	p.start()
	waitWiFi(t, p, "taken at once: a radio of its own", func(st wifiStatus) bool { return st.Link == "idle" || st.Link == "scanning" })
	p.stop()

	p2, _, _ := testProvider(t, scan)
	p2.booted = func() (bool, error) { return false, nil }
	// an interface of the car's on wlant0's radio
	os.MkdirAll(filepath.Join(p2.sys, "uap0"), 0755)
	if err := os.Symlink(filepath.Join(p2.sys, "wlant0", "phy80211"), filepath.Join(p2.sys, "uap0", "phy80211")); err != nil {
		t.Fatal(err)
	}
	p2.setEnabled(true)
	p2.start()
	waitWiFi(t, p2, "waiting on a shared radio", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiStarting
	})
	if p2.guarding() {
		t.Fatal("took a shared radio while the unit starts")
	}
	p2.reqMu.Lock()
	p2.booted = func() (bool, error) { return true, nil }
	p2.reqMu.Unlock()
	waitWiFi(t, p2, "taken once started", func(st wifiStatus) bool { return st.Link == "idle" || st.Link == "scanning" })
	p2.stop()

	// the car's interfaces on wlant0's radio switched down: a radio of its
	// own, and connman is not asked about P2P
	p3, _, _ := testProvider(t, scan)
	p3.booted = func() (bool, error) { return false, nil }
	p3.p2pPowered = func() (bool, error) { t.Error("asked connman about P2P"); return false, nil }
	for _, n := range []string{"muap0", "mwfd0"} {
		os.MkdirAll(filepath.Join(p3.sys, n), 0755)
		if err := os.Symlink(filepath.Join(p3.sys, "wlant0", "phy80211"), filepath.Join(p3.sys, n, "phy80211")); err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(p3.sys, n, "flags"), "0x1002\n")
	}
	p3.setEnabled(true)
	p3.start()
	defer p3.stop()
	waitWiFi(t, p3, "taken at once: the car's interfaces are down", func(st wifiStatus) bool { return st.Link == "idle" || st.Link == "scanning" })
}

// The car's supplicant starts again (another unique bus name, the same
// interface object): our networks, gone with it, are added again and the
// saved network joined; nothing is sent to the new one for the old ones.
func TestCarWiFiSupplicantRestarted(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	removes := f.called("RemoveNetwork")
	f.do(func() {
		f.owner, f.nets, f.current, f.next = ":1.99", map[objPath]map[string]string{}, "", 0
	})
	waitWiFi(t, p, "joined again", func(st wifiStatus) bool {
		ours, _ := f.count()
		return st.Link == "connected" && ours == 1
	})
	if n := f.called("RemoveNetwork"); n != removes {
		t.Fatalf("%d RemoveNetwork calls to the new supplicant", n-removes)
	}
}

// The new supplicant has a network of the car's at the object path one of
// ours had: it is never removed, and the car's use of wlan0 is seen.
func TestCarWiFiSupplicantRestartedCarNetwork(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	f.do(func() {
		f.owner, f.nets, f.current, f.next = ":1.99", map[objPath]map[string]string{}, "", 0
		f.add(map[string]any{"ssid": dbusVariant{"ay", []byte("CarNet")}})
	})
	waitWiFi(t, p, "the car's own network", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && strings.Contains(*st.Error, "network of its own")
	})
	time.Sleep(6 * wifiEvery)
	if _, theirs := f.count(); theirs != 1 {
		t.Fatalf("the car's network was removed")
	}
}

// Wireless CarPlay or Android Auto on another radio than ours: no scan is
// held back for it (no DISCONNECT, nothing paused); on the same radio they
// are.
func TestWiFiSessionOtherRadio(t *testing.T) {
	fastWiFi(t)
	shown := scanShown
	scanShown = 300 * time.Millisecond
	t.Cleanup(func() { scanShown = shown })
	dir := t.TempDir()
	scan, log := filepath.Join(dir, "scan"), filepath.Join(dir, "log")
	t.Setenv(fakeLogEnv, log)
	p, c, _ := testProvider(t, scan)
	os.MkdirAll(filepath.Dir(c.wpaConf()), 0700)
	// Home saved, out of range
	writeScan(t, scan)
	writeFile(t, c.wpaConf(), "ctrl_interface="+c.wpaCtrl()+"\nupdate_config=1\n\nnetwork={\n\tssid=\"Home\"\n\tpsk=\"homepass1\"\n\tkey_mgmt=WPA-PSK\n\tpriority=5\n}\n")
	onPhy(t, p.sys, "p2p-wfd0-0", "phy0") // wlant0's radio is its own folder
	rx := map[string]uint64{"p2p-wfd0-0": 1}
	fakeProc(t, p.proc, rx)
	p.groupFreq = func(string) (int, error) { return 5745, nil }
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "scanning for Home", func(st wifiStatus) bool { return st.Link == "scanning" && !st.Scanning })
	for i := 0; i < 3; i++ {
		rx["p2p-wfd0-0"] += 100
		fakeProc(t, p.proc, rx, tcpRow{"192.168.50.1", "192.168.50.3", "01", uidCarPlay})
		time.Sleep(2 * wifiEvery)
	}
	b, _ := os.ReadFile(log)
	if st := p.status(); st.Paused != "" || st.Link != "scanning" || strings.Contains(string(b), "DISCONNECT") {
		t.Fatalf("held back for a session on another radio: %+v", st)
	}
	// the same session on our radio: held back
	os.Remove(filepath.Join(p.sys, "p2p-wfd0-0", "phy80211"))
	if err := os.Symlink(filepath.Join(p.sys, "wlant0", "phy80211"), filepath.Join(p.sys, "p2p-wfd0-0", "phy80211")); err != nil {
		t.Fatal(err)
	}
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end) && p.status().Paused == ""; time.Sleep(2 * wifiEvery) {
		rx["p2p-wfd0-0"] += 100
		fakeProc(t, p.proc, rx, tcpRow{"192.168.50.1", "192.168.50.3", "01", uidCarPlay})
	}
	if st := p.status(); st.Paused != projCarPlay {
		t.Fatalf("not held back on the same radio: %+v", st)
	}
}

// The interface lost under the supplicant, again and again: waits as a
// failure does, never "failed" for good. A failure to take it does lock
// out after wifiMaxFails, and a wake ends the lockout.
func TestWiFiFailuresAndWake(t *testing.T) {
	fastWiFi(t)
	p, _, _ := testProvider(t, filepath.Join(t.TempDir(), "scan"))
	p.reqMu.Lock()
	defer p.reqMu.Unlock()
	var st wifiStatus
	for i := 0; i < 3*wifiMaxFails; i++ {
		p.failed(&st, errors.New("wlant0 is down or its radio is blocked"), false)
	}
	if p.fails != wifiMaxFails-1 || strings.Contains(*st.Error, "not trying again") {
		t.Fatalf("lost interface: %d fails, %q", p.fails, *st.Error)
	}
	p.failed(&st, errors.New("set wlant0 up: busy"), true)
	if p.fails != wifiMaxFails {
		t.Fatalf("lockout: %d fails", p.fails)
	}
	p.retakeAt, p.usedAt = time.Now().Add(time.Hour), time.Now()
	p.woke()
	if p.fails != 0 || !p.retryAt.IsZero() || !p.retakeAt.IsZero() || !p.usedAt.IsZero() || !p.wakeScan {
		t.Fatalf("after waking: %d fails, retry %v, retake %v", p.fails, p.retryAt, p.retakeAt)
	}
}

// After the unit sleeps, our wpa_supplicant, only searching, scans once.
func TestWiFiWakeScans(t *testing.T) {
	fastWiFi(t)
	dir := t.TempDir()
	scan, log := filepath.Join(dir, "scan"), filepath.Join(dir, "log")
	writeScan(t, scan)
	t.Setenv(fakeLogEnv, log)
	p, _, _ := testProvider(t, scan)
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "started", func(st wifiStatus) bool { return st.Link == "idle" || st.Link == "scanning" })
	time.Sleep(4 * wifiEvery)
	scans := func() int {
		b, _ := os.ReadFile(log)
		return strings.Count(string(b), "SCAN\n") - strings.Count(string(b), "_SCAN\n")
	}
	before := scans()
	p.reqMu.Lock()
	p.auto.boot -= time.Hour
	p.reqMu.Unlock()
	for end := time.Now().Add(3 * time.Second); scans() == before && time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
	}
	if scans() != before+1 {
		t.Fatalf("scans after waking: %d, want %d", scans(), before+1)
	}
}

// A wpa_supplicant whose control socket stops answering is started again.
func TestSupplicantNoAnswer(t *testing.T) {
	fastWiFi(t)
	oldTimeout, oldN := wpaRequestTimeout, wpaNoAnswer
	wpaRequestTimeout, wpaNoAnswer = 400*time.Millisecond, 3
	t.Cleanup(func() { wpaRequestTimeout, wpaNoAnswer = oldTimeout, oldN })
	dir := t.TempDir()
	scan, mute := filepath.Join(dir, "scan"), filepath.Join(dir, "mute")
	// an open network's row ends in a tab: not the file's last row
	writeScan(t, scan, "40:d6:3c:68:0c:b7\t2462\t-60\t[ESS]\tCafe\t", "bb:bb:bb:bb:bb:bb\t2412\t-70\t[WPA2-PSK-CCMP][ESS]\tOther\tx12345678")
	t.Setenv(fakeMuteEnv, mute)
	p, _, _ := testProvider(t, scan)
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "Cafe in range", func(st wifiStatus) bool { return len(st.Networks) > 0 })
	if err := waitConnect(p, "Cafe"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	p.mgu.mu.Lock()
	first := p.mgu.startedAt
	p.mgu.mu.Unlock()
	writeFile(t, mute, "")
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		p.mgu.mu.Lock()
		again := p.mgu.startedAt != first && p.mgu.running()
		p.mgu.mu.Unlock()
		if again {
			os.Remove(mute)
			waitWiFi(t, p, "answering again", func(st wifiStatus) bool { return st.Link == "idle" || st.Link == "scanning" || st.Link == "connected" })
			return
		}
	}
	t.Fatal("an unanswering wpa_supplicant was not started again")
}

// waitConnect asks to join ssid once the supplicant takes requests.
func waitConnect(p *wifiProvider, ssid string) error {
	var err error
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if err = p.connect(ssid, ""); err == nil {
			return nil
		}
	}
	return err
}

// Wi-Fi switched off (stop) right after the car's supplicant started again,
// before a tick saw it: nothing is removed from the new one.
func TestCarWiFiStopAfterSupplicantRestart(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	p.reqMu.Lock()
	f.do(func() {
		f.owner, f.nets, f.current, f.next = ":1.99", map[objPath]map[string]string{}, "", 0
		// at the object path our network had in the old supplicant
		f.add(map[string]any{"ssid": dbusVariant{"ay", []byte("CarNet")}})
	})
	p.car.stop()
	p.reqMu.Unlock()
	p.stop()
	if ours, theirs := f.count(); theirs != 1 || ours != 0 {
		t.Fatalf("after stop: %d ours, %d of the car's (want 0, 1)", ours, theirs)
	}
}

// A systemd check that fails lets the radio be taken that time only; the
// next time, systemd's answer holds it back again. With the uptime
// unreadable, the time the provider has waited is the ceiling.
func TestCarStartingChecks(t *testing.T) {
	p, _, _ := carProvider(t)
	p.reqMu.Lock()
	defer p.reqMu.Unlock()
	p.pick()
	p.booted = func() (bool, error) { return false, errors.New("no bus yet") }
	if why := p.carStarting(); why != "" || p.started {
		t.Fatalf("a failed check: %q, started %v", why, p.started)
	}
	p.booted = func() (bool, error) { return false, nil }
	if why := p.carStarting(); why != carWiFiStarting || p.started {
		t.Fatalf("starting: %q, started %v", why, p.started)
	}
	p.created = time.Now().Add(-wifiStartMax - time.Second) // no proc/uptime in the test
	if why := p.carStarting(); why != "" || !p.started {
		t.Fatalf("past the ceiling: %q, started %v", why, p.started)
	}
	p.booted = func() (bool, error) { t.Error("asked again once started"); return false, nil }
	if why := p.carStarting(); why != "" {
		t.Fatalf("once started: %q", why)
	}
}

// A connect request finds the car's supplicant started again, with a
// network of the car's: none of ours goes in before the car's use is seen.
func TestCarWiFiRequestFindsRestart(t *testing.T) {
	p, _, f := carProvider(t)
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	p.reqMu.Lock()
	p.usedAt = time.Now() // the car's use was looked at just now
	p.reqMu.Unlock()
	f.do(func() {
		f.owner, f.nets, f.current, f.next = ":1.99", map[objPath]map[string]string{}, "", 0
		f.add(map[string]any{"ssid": dbusVariant{"ay", []byte("CarNet")}})
	})
	p.connect("Cafe", "")
	for end := time.Now().Add(20 * wifiEvery); time.Now().Before(end); time.Sleep(wifiEvery / 5) {
		if ours, theirs := f.count(); ours != 0 || theirs != 1 {
			t.Fatalf("%d of ours beside the car's network (%d)", ours, theirs)
		}
	}
	waitWiFi(t, p, "the car's own network", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && strings.Contains(*st.Error, "network of its own")
	})
}

// A short sleep with the radio blocked again. The control reply must
// follow release, and no tick may unblock the station early.
func TestWiFiSleep(t *testing.T) {
	fastWiFi(t)
	scan := filepath.Join(t.TempDir(), "scan")
	writeScan(t, scan, "0a:3c:ff:5b:bc:a7\t2437\t-40\t[WPA2-PSK-CCMP][ESS]\tHome\trightpass1")
	p, c, soft := testProvider(t, scan)
	s := service{wifi: p}
	ln, err := listenCtl(c.ctlSocket(), s.request)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "ready", func(st wifiStatus) bool { return len(st.Networks) > 0 })
	if err := p.connect("Home", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	joined := func(st wifiStatus) bool { return st.Link == "connected" && st.SSID == "Home" }
	waitWiFi(t, p, "joined", joined)
	l := p.openLink("Home")
	defer l.Close()
	if err := os.Mkdir(p.sleepDir, 0700); err != nil {
		t.Fatal(err)
	}
	// Keep the link open as if DHCP were slow to exit.
	if err := prepareSleep(c.ctlSocket()); err != nil {
		t.Fatal(err)
	}
	if p.guarding() || p.mgu.isRunning() || exists(c.wifiFile()) || !p.status().Enabled {
		t.Fatalf("sleep reply before release or Wi-Fi turned off: %+v", p.status())
	}
	if err := l.Err(); err == nil || err.Error() != "preparing for sleep" {
		t.Fatalf("link ended: %v", err)
	}
	l.Close()
	writeFile(t, soft, "1\n")
	p.tick()
	if v, _ := readSysctl(soft); v != "1" || p.guarding() || p.mgu.isRunning() {
		t.Fatal("took the radio during sleep")
	}
	if err := os.Remove(p.sleepDir); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "rejoined saved network", joined)
	// A late request cannot release a station taken after resume.
	if err := prepareSleep(c.ctlSocket()); err != nil {
		t.Fatal(err)
	}
	if !p.guarding() || !p.mgu.isRunning() {
		t.Fatal("late sleep request released the station")
	}
}

func TestNXPWiFiPower(t *testing.T) {
	p, c, station := testProvider(t, filepath.Join(t.TempDir(), "scan"))
	statusInit(c.statusFile())
	defer statusInit("")
	defer p.release(errors.New("test done"), false)
	car := filepath.Join(p.sys, "wfd0", "phy80211", "rfkill6", "soft")
	writeFile(t, car, "1\n")
	p.setEnabled(true)
	held := func() {
		t.Helper()
		p.tick()
		if v, _ := readSysctl(station); v != "1" || p.guarding() || p.mgu.isRunning() || p.status().Link != "unavailable" {
			t.Fatalf("station taken before wfd0: %q %+v", v, p.status())
		}
	}
	held()
	if err := p.scan(); err == nil {
		t.Fatal("scan accepted during power-up")
	}
	writeFile(t, car, "0\n")
	p.tick()
	if v, _ := readSysctl(station); v != "0" || !p.guarding() {
		t.Fatal("station not taken when the car powered wfd0")
	}
	if err := os.Mkdir(p.sleepDir, 0700); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if err := os.Remove(p.sleepDir); err != nil {
		t.Fatal(err)
	}
	writeFile(t, car, "1\n")
	writeFile(t, station, "1\n")
	p.nxpStart = time.Now().Add(-time.Minute)
	held()
	p.nxpStart = time.Now().Add(-16 * time.Second)
	p.tick()
	if v, _ := readSysctl(station); v != "0" || !p.guarding() {
		t.Fatal("Wi-Fi saved off blocked the Store beyond the startup window")
	}
	if v, _ := readSysctl(car); v != "1" {
		t.Fatal("changed the car's radio")
	}
}

func TestWiFiSleepAtStart(t *testing.T) {
	p, _, soft := testProvider(t, filepath.Join(t.TempDir(), "scan"))
	if err := os.Mkdir(p.sleepDir, 0700); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if p.status().Link != "off" {
		t.Fatal("sleep changed Wi-Fi off")
	}
	p.setEnabled(true)
	p.tick()
	if v, _ := readSysctl(soft); v != "1" || p.guarding() || p.mgu.isRunning() {
		t.Fatal("took the radio while starting during sleep")
	}
}

func TestWiFiSleepLeavesCarSupplicant(t *testing.T) {
	p, _, _ := carProvider(t)
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "car supplicant", func(st wifiStatus) bool { return st.Backend == p.car.name() && len(st.Networks) > 0 })
	if err := os.Mkdir(p.sleepDir, 0700); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if !p.guarding() || !p.car.isRunning() {
		t.Fatal("released the car's station")
	}
}

// waitP2P checks that the provider holds the car's radio, adding nothing to
// the car's supplicant and asking for no scan, while connman's P2P is off.
func waitP2P(t *testing.T, p *wifiProvider, f *fakeCar, what string) {
	t.Helper()
	waitWiFi(t, p, what, func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiStarting
	})
	adds, scans := f.called("AddNetwork"), f.called("Scan")
	time.Sleep(10 * wifiEvery)
	if p.guarding() || f.called("AddNetwork") != adds || f.called("Scan") != scans {
		t.Fatalf("%s: took the radio (%v), %d AddNetwork, %d Scan", what, p.guarding(), f.called("AddNetwork")-adds, f.called("Scan")-scans)
	}
}

// The car's Wi-Fi switched off and on again, as around the unit's sleep:
// the radio is taken again once connman reports P2P powered.
func TestCarWiFiBackWaitsForP2P(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.p2p = "on" })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	f.do(func() { f.has, f.p2p = false, "absent" })
	waitWiFi(t, p, "the car's Wi-Fi off", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiOff
	})
	f.do(func() { f.has = true })
	waitP2P(t, p, f, "the car's Wi-Fi on, no P2P yet")
	f.do(func() { f.p2p = "off" })
	waitP2P(t, p, f, "the car's Wi-Fi on, P2P off")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined once P2P is powered", func(st wifiStatus) bool { return st.Link == "connected" })
}

// A wake that finds the car's interface gone holds the radio until
// connman reports P2P powered. A live connection survives the wait.
func TestCarWiFiWakeWaitsForP2P(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.p2p = "on" })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })

	f.do(func() { f.p2p = "off" })
	p.reqMu.Lock()
	p.auto.boot -= time.Hour
	p.reqMu.Unlock()
	time.Sleep(10 * wifiEvery)
	if st := p.status(); st.Link != "connected" || !p.guarding() {
		t.Fatalf("a wake with the car's Wi-Fi kept: %s", st.Link)
	}

	// the car's supplicant let wlan0 go and took it again between two
	// looks, with no wake seen
	f.do(func() { f.path = "/fi/w1/wpa_supplicant1/Interfaces/14" })
	waitP2P(t, p, f, "the interface lost, P2P off")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined once P2P is powered", func(st wifiStatus) bool { return st.Link == "connected" })

	// the same while asleep
	f.do(func() { f.path, f.p2p = "/fi/w1/wpa_supplicant1/Interfaces/15", "off" })
	p.reqMu.Lock()
	p.auto.boot -= time.Hour
	p.reqMu.Unlock()
	waitP2P(t, p, f, "woke, P2P off")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined once P2P is powered", func(st wifiStatus) bool { return st.Link == "connected" })
}

// A hotspot can vanish before the first wake tick or just after it, while
// wlan0 and the car's supplicant both survive. A missing 2.4 GHz network
// also prompts a band scan independently of the saved-network search.
func TestCarWiFiWakeSearch(t *testing.T) {
	for _, tc := range []struct {
		name         string
		band24, late bool
	}{
		{"search", false, false},
		{"band scan", true, false},
		{"late disconnect", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _, f := carProvider(t)
			defer p.release(errors.New("stopped"), false)
			f.do(func() { f.p2p = "on" })
			if err := p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", band24: tc.band24}}); err != nil {
				t.Fatal(err)
			}
			p.enabled = true
			p.tick()
			if p.status().Link != "connected" {
				t.Fatal("hotspot not joined")
			}
			scans := f.called("Scan")
			f.do(func() { f.p2p = "absent" })
			p.auto.boot -= time.Hour
			if tc.late {
				p.tick()
				if p.status().Link != "connected" || f.called("Disconnect") != 0 {
					t.Fatal("dropped a live connection")
				}
			}
			f.do(func() { f.bss = nil })
			if tc.band24 {
				p.proj.last = time.Time{} // the search waits for a second look
			}
			p.tick()
			f.do(func() { f.p2p = "off" })
			p.tick()
			if n := f.called("Scan") - scans; n != 0 {
				t.Fatalf("%d scans before P2P powered", n)
			}
			if on, _ := f.enabledOurs(); on != 0 {
				t.Fatal("the supplicant can scan for the hotspot")
			}
			if err := p.scan(); err == nil {
				t.Fatal("accepted a scan request before P2P powered")
			}
			f.do(func() { f.p2p = "on" })
			p.tick()
			if f.called("Scan") == scans {
				t.Fatal("no scan once P2P powered")
			}
			f.do(func() { f.bss = []fakeBSS{{"Robert’s iPhone", -44, "rightpass1", 2437}} })
			p.tick()
			if p.status().Link != "connected" {
				t.Fatal("hotspot not rejoined")
			}
		})
	}
}

func TestCarWiFiWakePendingJoin(t *testing.T) {
	p, _, f := carProvider(t)
	defer p.release(errors.New("stopped"), false)
	f.do(func() { f.p2p = "on" })
	if err := p.car.writeSaved([]savedNet{{ssid: "Cafe", open: true}}); err != nil {
		t.Fatal(err)
	}
	p.enabled = true
	p.tick()
	if err := p.connect("Robert’s iPhone", "rightpass1"); err != nil {
		t.Fatal(err)
	}
	if on, _ := f.enabledOurs(); on != 1 || f.called("SelectNetwork") != 1 {
		t.Fatal("expected a pending join")
	}
	f.do(func() { f.p2p, f.bss = "off", nil })
	p.auto.boot -= time.Hour
	p.tick()
	p.tick()
	if on, _ := f.enabledOurs(); on != 0 || f.called("Scan") != 0 || f.called("SelectNetwork") != 1 {
		t.Fatal("kept trying to join during P2P power-up")
	}
	f.do(func() { f.p2p, f.bss = "on", []fakeBSS{{"Cafe", -44, "", 2437}} })
	p.tick()
	if st := p.status(); st.Link != "connected" || st.SSID != "Cafe" || len(st.Saved) != 1 || st.Saved[0] != "Cafe" {
		t.Fatalf("expected only the saved network after wake: %+v", st)
	}
}

func TestCarWiFiWakeSearchTimeout(t *testing.T) {
	p, _, f := carProvider(t)
	defer p.release(errors.New("stopped"), false)
	f.do(func() { f.p2p = "on" })
	if err := p.car.writeSaved([]savedNet{{ssid: "Cafe", open: true}}); err != nil {
		t.Fatal(err)
	}
	p.enabled = true
	p.tick()
	if err := p.scan(); err != nil {
		t.Fatal(err)
	}
	// The hotspot is still in the scan results but the station disconnected.
	f.do(func() { f.p2p, f.current, f.disconnected = "off", "", true })
	p.auto.boot -= time.Hour
	p.tick()
	if f.called("SelectNetwork") != 0 || f.called("Scan") != 1 {
		t.Fatal("joined or scanned while waiting for P2P")
	}
	p.backAt = time.Now().Add(-wifiBackMax)
	p.tick()
	if f.called("SelectNetwork") != 0 || f.called("Scan") != 2 {
		t.Fatal("expected a fresh scan after the timeout")
	}
	p.tick()
	if f.called("SelectNetwork") != 1 {
		t.Fatal("did not join from the fresh scan")
	}
}

// At start-up the radio is held for P2P too, and P2P that connman never
// powers holds it for wifiBackMax at most, counted from a hold that ran
// tick after tick.
func TestCarWiFiP2PNeverStuck(t *testing.T) {
	old := wifiBackMax
	t.Cleanup(func() { wifiBackMax = old })
	wifiBackMax = time.Hour
	p, _, f := carProvider(t)
	f.do(func() { f.p2p = "off" })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitP2P(t, p, f, "started, P2P off")
	// the car's Wi-Fi off past the ceiling: the hold starts over
	p.reqMu.Lock()
	wifiBackMax = 60 * wifiEvery
	p.reqMu.Unlock()
	f.do(func() { f.has = false })
	waitWiFi(t, p, "the car's Wi-Fi off", func(st wifiStatus) bool {
		return st.Link == "unavailable" && st.Error != nil && *st.Error == carWiFiOff
	})
	time.Sleep(80 * wifiEvery)
	f.do(func() { f.has = true })
	waitP2P(t, p, f, "the car's Wi-Fi on again, P2P off")
	p.reqMu.Lock()
	wifiBackMax = 0
	p.reqMu.Unlock()
	waitWiFi(t, p, "joined after wifiBackMax", func(st wifiStatus) bool { return st.Link == "connected" })
}

// The car's supplicant starting again, and wlan0 gone and back: the radio
// is taken again once connman reports P2P powered.
func TestCarWiFiRestartWaitsForP2P(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.p2p = "on" })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitWiFi(t, p, "joined", func(st wifiStatus) bool { return st.Link == "connected" })
	f.do(func() {
		f.owner, f.nets, f.current, f.next, f.p2p = ":1.99", map[objPath]map[string]string{}, "", 0, "off"
	})
	waitP2P(t, p, f, "the supplicant started again, P2P off")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined again", func(st wifiStatus) bool { ours, _ := f.count(); return st.Link == "connected" && ours == 1 })

	f.do(func() { f.p2p = "off" })
	dev := filepath.Join(p.sys, "wlanc0")
	if err := os.Rename(dev, dev+".gone"); err != nil {
		t.Fatal(err)
	}
	waitWiFi(t, p, "wlan0 gone", func(st wifiStatus) bool { return st.Link == "unavailable" && !p.guarding() })
	if err := os.Rename(dev+".gone", dev); err != nil {
		t.Fatal(err)
	}
	waitP2P(t, p, f, "wlan0 back, P2P off")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined once P2P is powered", func(st wifiStatus) bool { return st.Link == "connected" })
}

// A scan request that finds the car's supplicant started again lets the
// radio go, so the next tick waits for P2P as well. The ticks are run here,
// one at a time.
func TestCarWiFiScanFindsRestart(t *testing.T) {
	p, _, f := carProvider(t)
	f.do(func() { f.p2p = "on" })
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	defer func() {
		p.reqMu.Lock()
		p.release(errors.New("Wi-Fi stopped"), false)
		p.reqMu.Unlock()
	}()
	tickUntil := func(what string, ok func(wifiStatus) bool) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(wifiEvery) {
			if p.tick(); ok(p.status()) {
				return
			}
		}
		t.Fatalf("%s: %+v", what, p.status())
	}
	tickUntil("joined", func(st wifiStatus) bool { return st.Link == "connected" })
	f.do(func() {
		f.owner, f.path, f.nets, f.current, f.next, f.p2p = ":1.99", "/fi/w1/wpa_supplicant1/Interfaces/20", map[objPath]map[string]string{}, "", 0, "off"
	})
	adds := f.called("AddNetwork")
	if err := p.scan(); err == nil || !strings.Contains(err.Error(), "taking it again") {
		t.Fatalf("a scan on the old supplicant: %v", err)
	}
	for i := 0; i < 10; i++ {
		p.tick()
	}
	if p.guarding() || f.called("AddNetwork") != adds {
		t.Fatalf("took the radio (%v), %d AddNetwork, with P2P off", p.guarding(), f.called("AddNetwork")-adds)
	}
	f.do(func() { f.p2p = "on" })
	tickUntil("joined again", func(st wifiStatus) bool { return st.Link == "connected" })
}

// Powered reads true from the start of connman's attempt: P2P counts as
// powered once the signal comes, or without one (it came before the
// subscription) after p2pStartMax.
func TestConnmanP2PPowered(t *testing.T) {
	_, _, f := carProvider(t)
	p2pStartMax = time.Hour
	c := &connmanP2P{}
	defer c.close()
	if _, err := c.powered(); err == nil {
		t.Fatal("no connman on the bus: no error")
	}
	check := func(p2p string, want bool) {
		t.Helper()
		f.do(func() { f.p2p = p2p })
		// a signal arrives with the answer to the next call at the latest
		c.powered()
		if on, err := c.powered(); err != nil || on != want {
			t.Fatalf("P2P %s: %v %v", p2p, on, err)
		}
	}
	check("absent", false)
	check("off", false)
	check("starting", false)
	check("on", true)
	check("off", false)
	check("starting", false) // the signal of the last attempt is not this one's
	check("on", true)
	c.close()
	check("on", false) // its signal came before the subscription
	p2pStartMax = 0
	check("on", true)
	f.do(func() {
		if len(f.autoStart) != 0 {
			t.Errorf("calls that could start a service: %v", f.autoStart)
		}
	})
}

// A bus that refuses the subscription: connman can't be asked.
func TestConnmanP2PNoSignals(t *testing.T) {
	_, _, f := carProvider(t)
	f.do(func() { f.p2p, f.refuseMatch = "on", true })
	c := &connmanP2P{}
	defer c.close()
	if on, err := c.powered(); on || err == nil {
		t.Fatalf("subscription refused: %v %v", on, err)
	}
	f.do(func() { f.refuseMatch = false })
	if on, err := c.powered(); !on || err != nil {
		t.Fatalf("subscribed: %v %v", on, err)
	}
}

// A connman too busy to answer is not one that can't be asked: P2P is not
// powered yet. It is asked again on a new connection.
func TestConnmanP2PBusy(t *testing.T) {
	_, _, f := carProvider(t)
	dbusTimeout = 100 * time.Millisecond
	f.do(func() { f.p2p = "busy" })
	c := &connmanP2P{}
	defer c.close()
	if on, err := c.powered(); on || err != nil {
		t.Fatalf("no answer: %v %v", on, err)
	}
	p2pStartMax = 0
	f.do(func() { f.p2p = "on" })
	if on, err := c.powered(); !on || err != nil {
		t.Fatalf("answering again: %v %v", on, err)
	}
}

// At start-up, with a P2P group of the car's up and connman still bringing
// up the other, the radio is not taken; it is once connman signals P2P
// powered, also when the car gave up and tried again in between.
func TestCarWiFiStartWaitsForP2PGroups(t *testing.T) {
	p, _, f := carProvider(t)
	p2pStartMax = time.Hour
	f.do(func() { f.p2p, f.starting = "off", true })
	p.booted = systemdBooted
	p.car.writeSaved([]savedNet{{ssid: "Robert’s iPhone", psk: "rightpass1", priority: 5}})
	p.setEnabled(true)
	p.start()
	defer p.stop()
	waitP2P(t, p, f, "started, P2P off")
	// the car's group on the same radio (the sysfs folder is its wiphy)
	os.MkdirAll(filepath.Join(p.sys, "p2p-wlanc0-0"), 0755)
	if err := os.Symlink(filepath.Join(p.sys, "wlanc0", "phy80211"), filepath.Join(p.sys, "p2p-wlanc0-0", "phy80211")); err != nil {
		t.Fatal(err)
	}
	f.do(func() { f.p2p = "starting" })
	waitP2P(t, p, f, "one group up")
	f.do(func() { f.p2p = "off" })
	waitP2P(t, p, f, "the car gave up")
	f.do(func() { f.p2p = "starting" })
	waitP2P(t, p, f, "the car's second try")
	f.do(func() { f.p2p = "on" })
	waitWiFi(t, p, "joined once every group is up", func(st wifiStatus) bool { return st.Link == "connected" })
}
