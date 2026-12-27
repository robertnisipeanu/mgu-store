package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

// fakeLogs: journalctl and dmesg as scripts on PATH, printing the files
// connman, kernel, uplink and dmesg in dir/data; journalctl fails on any other
// arguments than the section's.
func fakeLogs(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"journalctl": "#!/bin/sh\nD=" + dir + "/data\ncase \"$*\" in\n" +
			"'-b -o short-precise --no-pager -u connman') cat \"$D/connman\" ;;\n" +
			"'-b -o short-precise --no-pager -k') [ -f \"$D/kernel\" ] || { echo 'No journal files were found.' >&2; exit 1; }; cat \"$D/kernel\" ;;\n" +
			"'-b -o short-precise --no-pager -u mgu-uplink') cat \"$D/uplink\" ;;\n" +
			"*) echo \"unexpected: $*\" >&2; exit 2 ;;\nesac\n",
		"dmesg":        "#!/bin/sh\n[ -f " + dir + "/data/dmesg ] || { echo 'dmesg: read kernel buffer failed' >&2; exit 1; }\ncat " + dir + "/data/dmesg\n",
		"data/connman": "", "data/kernel": "", "data/uplink": "", "data/dmesg": "",
	})
	for _, f := range []string{"journalctl", "dmesg"} {
		if err := os.Chmod(filepath.Join(dir, f), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return dir
}

func writeLines(t *testing.T, file string, lines []string) {
	t.Helper()
	if err := os.WriteFile(file, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// wifiSections: the section's three parts, each its lines without the heading.
func wifiSections(t *testing.T) [][]string {
	t.Helper()
	out := wifiPower(context.Background())
	parts := regexp.MustCompile(`(?m)^-- `).Split(out, -1)[1:]
	if len(parts) != 3 {
		t.Fatalf("not three parts:\n%s", out)
	}
	var s [][]string
	for _, p := range parts {
		lines := strings.Split(strings.TrimSuffix(p, "\n"), "\n")
		s = append(s, lines[1:])
	}
	return s
}

func strip(lines []string, re string) []string {
	r := regexp.MustCompile(re)
	out := make([]string, len(lines))
	for i, l := range lines {
		out[i] = r.ReplaceAllString(l, "")
	}
	return out
}

func TestWifiPower(t *testing.T) {
	dir := fakeLogs(t)
	if got := wifiPower(context.Background()); got != "-- connman: Wi-Fi and P2P powered on and off, P2P failures (the last 300)\n(none)\n"+
		"-- kernel: Wi-Fi driver failures (the first 50 and the last 50)\n(none)\n"+
		"-- mgu-uplink: the car's Wi-Fi taken and given back (the last 200)\n(none)\n" {
		t.Errorf("nothing to report:\n%s", got)
	}

	// connman: the technology and P2P lines, matched from the message's start; the last 300
	var cm []string
	for i := 0; i < 310; i++ {
		cm = append(cm, fmt.Sprintf("Dec 16 07:10:00.%06d mgu connmand[808]: src/technology.c:technology_enable() technology 0x1 enable %d", i, i))
	}
	cm = append(cm,
		"Dec 16 07:10:01.000000 mgu connmand[808]: plugins/wifi.c:network_connect() network 0x2 ssid Home Net",
		"Dec 16 07:10:01.100000 mgu connmand[808]: plugins/wifi.c:network_connect() ssid x]: src/technology.c:technology_enable() Home Net",
		"Dec 16 07:10:01.200000 mgu connmand[808]: src/technology.c:technology_get() technology 0x1 P2P",
		"Dec 16 07:10:01.300000 mgu connmand_nxp[808]: src/technology.c:powered_changed() technology 0x1 enabled=0",
		"Dec 16 07:10:01.500000 mgu connmand[808]: src/technology.c:enable_tethering() Cannot enable tethering yet for Car Hotspot (0/none)",
		"Dec 16 07:10:01.600000 mgu connmand[808]: src/technology.c:disable_autogo() Cannot stop AUTOGO for DIRECT-Car Hotspot (0/none)",
		"Dec 16 07:10:01.700000 mgu connmand[808]: src/technology.c:__connman_technology_update_rfkill() index 1 soft 1 hard 0",
		"Dec 16 07:10:01.800000 mgu connmand[808]: src/technology.c:enable_autogo() Cannot set P2PDeviceConfig yet for DIRECT-Car Hotspot (-16/busy)",
		"Dec 16 07:10:01.810000 mgu connmand[808]: gsupplicant/supplicant.c:g_supplicant_interface_p2p_group_add() Unable to start p2p group",
		"Dec 16 07:10:01.820000 mgu connmand[808]: gsupplicant/supplicant.c:interface_p2p_group_add_result() P2P group add failure fi.w1.wpa_supplicant1.UnknownError",
		"Dec 16 07:10:01.830000 mgu connmand[808]: gsupplicant/supplicant.c:p2p_device_config_result() Unable to set P2P Device configuration: fi.w1.wpa_supplicant1.InvalidArgs",
		"Dec 16 07:10:01.840000 mgu connmand[808]: gsupplicant/supplicant.c:interface_p2p_group_add_result() ssid Car Hotspot P2P group add failure x",
		"Dec 16 07:10:02.000000 mgu connmand[808]: src/technology.c:technology_disable() technology 0x1 disable")
	writeLines(t, filepath.Join(dir, "data", "connman"), cm)

	// the drivers' failures, kept; lines that only look like them, dropped
	drv := []string{"dhd_os_send_hang_message: Event HANG sent up", "dhdpcie_bus_isr: Event HANG send up due to PCIe linkdown",
		"dhd_prot_ioctl: HANG was sent up earlier. Not talking to the chip", "dhdpcie_checkdied: TRAP occurred!!",
		"dhd_bus_cmn_readshared : FW TRAP has occurred, cannot proceed", "dhd_wl_ioctl: dongle is not up",
		"dhd_bus_txctl : bus is down. we have nothing to do", "dhd_check_hang, dhd_bus_init failed -5",
		"dhdpcie_bus_rxctl: resumed on timeout rxcnt_timeout 1 ioctl_cmd 262 trans_id 9 state 0 busstate=2 ioctl_received=0",
		"_dhdpcie_download_firmware: failed to download firmware /lib/firmware/bcm/4359/rtecdc.bin",
		"p2p_ifdel failed, error -110, sent HANG event to wlan0", "Set P2P in firmware failed, ret=-23",
		"woal_request_ioctl fail when driver hang", "EVENT: EVENT_FW_HANG_REPORT reasoncode=3", "==== FW DUMP END: 4096 bytes ====",
		"WLAN: request_firmware() failed, error code = -2", "FW download failure @ 2, over max retry count",
		"Timeout cmd id = 0xa1, act = 0x1", "wlan: IOCTL timeout 00000000a1b2c3d4 id=0x20001, sub_id=0x20004, wait_option=2, action=1",
		"dhd_bus_rxctl: Resumed on timeout for previous IOVAR, cannot proceed", "dhdpcie_bus_isr: BUS is down, not processing the interrupt"}
	drvDropped := []string{"wl_cfg80211_connect: SSID Home Net", "dhd_bus_start: firmware path=/lib/firmware/bcm/4359/rtecdc.bin",
		"DHCP[p2p-wlan0-1] - REQUEST [TX] 1", "wlan: SSID Home Net HANG", "wl_cfg80211: SSID Home Net kernel: dongle is not up",
		"[dhd] Home Net dongle is not up"}
	var kl []string
	for n, m := range append(append([]string{}, drv...), drvDropped...) {
		kl = append(kl, fmt.Sprintf("Dec 16 07:10:%02d.000000 mgu kernel: %s", n, m))
	}
	writeLines(t, filepath.Join(dir, "data", "kernel"), kl)

	// the uplink's lines about the car's Wi-Fi, never one that names a network
	kept := []string{"the unit woke", "giving wlan0 back: the car's Wi-Fi is off", "wlan0 off", "the car's Wi-Fi is off",
		"waiting for the car's Wi-Fi to start: waiting for connman to power P2P", "keeping wlan0: can't read wlan0's mode: no such device",
		"unblocked wlan1's radio (rfkill2)", "switched on", "using the car's wpa_supplicant on wlan0",
		"the car's wpa_supplicant started again (:1.99, was :1.7): our networks went with it", "preparing for sleep",
		"taking wlan0: the car's P2P is powered", "wlan0 on"}
	dropped := []string{`joined "Home Net"`, "connected off", "connected Home Net", "could not join Home Net (timed out)", "wlan0 on 2462 MHz",
		"the car's Wi-Fi is off Home Net", "connected x]: wifi: taking Home Net",
		"the car's wpa_supplicant: AddNetwork: fi.w1.wpa_supplicant1.InvalidArgs: Home Net"}
	var up []string
	for n, m := range append(append([]string{}, kept...), dropped...) {
		up = append(up, fmt.Sprintf("Dec 16 07:10:%02d.000000 mgu mgu-uplink[900]: wifi: %s", n, m))
	}
	writeLines(t, filepath.Join(dir, "data", "uplink"), up)

	s := wifiSections(t)
	if len(s[0]) != 300 {
		t.Fatalf("connman: got %d lines, want 300", len(s[0]))
	}
	if !strings.HasSuffix(s[0][0], " enable 17") {
		t.Errorf("connman: the last 300: %d lines from %q", len(s[0]), s[0][0])
	}
	if got := strip(s[0][293:], `^[^\]]*\]: (src/technology|gsupplicant/supplicant)\.c:`); strings.Join(got, "|") != strings.Join([]string{
		"technology_get() technology 0x1 P2P", "powered_changed() technology 0x1 enabled=0", "__connman_technology_update_rfkill() index 1 soft 1 hard 0",
		"g_supplicant_interface_p2p_group_add() Unable to start p2p group",
		"interface_p2p_group_add_result() P2P group add failure fi.w1.wpa_supplicant1.UnknownError",
		"p2p_device_config_result() Unable to set P2P Device configuration: fi.w1.wpa_supplicant1.InvalidArgs",
		"technology_disable() technology 0x1 disable"}, "|") {
		t.Errorf("connman's lines: %q", got)
	}
	if got := strip(s[1], `^.* kernel: `); strings.Join(got, "|") != strings.Join(drv, "|") {
		t.Errorf("driver lines: %q", got)
	}
	if got := strip(s[2], `^[^\]]*\]: wifi: `); strings.Join(got, "|") != strings.Join(kept, "|") {
		t.Errorf("uplink lines: %q", got)
	}
	if all := wifiPower(context.Background()); strings.Contains(all, "Home Net") || strings.Contains(all, "Car Hotspot") {
		t.Errorf("a network name:\n%s", all)
	}

	// the uplink's last 200
	up = nil
	for i := 0; i < 205; i++ {
		up = append(up, fmt.Sprintf("Dec 16 07:11:00.%06d mgu mgu-uplink[900]: wifi: taking wlan0: %d", i, i))
	}
	writeLines(t, filepath.Join(dir, "data", "uplink"), up)
	u := wifiSections(t)[2]
	if len(u) != 200 {
		t.Fatalf("uplink: got %d lines, want 200", len(u))
	}
	if !strings.HasSuffix(u[0], " 5") || !strings.HasSuffix(u[199], " 204") {
		t.Errorf("the uplink's last 200: %d lines, %q … %q", len(u), u[0], u[len(u)-1])
	}

	// none in the journal: dmesg's, the first 50, the count and the last 50
	for _, f := range []string{"connman", "uplink", "kernel"} {
		writeLines(t, filepath.Join(dir, "data", f), nil)
	}
	var dl []string
	for i := 0; i < 105; i++ {
		dl = append(dl, fmt.Sprintf("[ %d.000000] dhd_wl_ioctl: dongle is not up %d", 100+i, i))
	}
	writeLines(t, filepath.Join(dir, "data", "dmesg"), dl)
	dk := wifiSections(t)[1]
	if len(dk) != 101 {
		t.Fatalf("dmesg: got %d lines, want 101", len(dk))
	}
	if !strings.HasSuffix(dk[0], " up 0") || !strings.HasSuffix(dk[49], " up 49") || dk[50] != "(5 lines left out)" ||
		!strings.HasSuffix(dk[51], " up 55") || !strings.HasSuffix(dk[100], " up 104") {
		t.Errorf("the first 50, a count, the last 50: %d lines, %q", len(dk), dk[48:52])
	}
	writeLines(t, filepath.Join(dir, "data", "dmesg"), dl[:80])
	if dk = wifiSections(t)[1]; len(dk) != 80 || !strings.HasSuffix(dk[0], " up 0") || !strings.HasSuffix(dk[79], " up 79") {
		t.Errorf("up to 100: every line, in order: %d", len(dk))
	}
	writeLines(t, filepath.Join(dir, "data", "dmesg"), dl[:100])
	if dk = wifiSections(t)[1]; len(dk) != 100 || strings.Contains(strings.Join(dk, "\n"), "left out") {
		t.Errorf("exactly 100: no count: %d", len(dk))
	}

	// the journal's lines when it has any, dmesg not read
	writeLines(t, filepath.Join(dir, "data", "kernel"), kl[:1])
	if dk = wifiSections(t)[1]; len(dk) != 1 || !strings.Contains(dk[0], " kernel: dhd_os_send_hang_message") {
		t.Errorf("the journal first: %q", dk)
	}

	// no kernel journal: dmesg's; neither: both reasons
	if err := os.Remove(filepath.Join(dir, "data", "kernel")); err != nil {
		t.Fatal(err)
	}
	if dk = wifiSections(t)[1]; len(dk) != 100 {
		t.Errorf("no kernel journal, dmesg's lines: %d", len(dk))
	}
	writeLines(t, filepath.Join(dir, "data", "dmesg"), []string{"[ 1.0] something else"})
	if dk = wifiSections(t)[1]; strings.Join(dk, "|") != "(none)" {
		t.Errorf("no journal, nothing in dmesg: %q", dk)
	}
	if err := os.Remove(filepath.Join(dir, "data", "dmesg")); err != nil {
		t.Fatal(err)
	}
	if dk = wifiSections(t)[1]; strings.Join(dk, "|") != "(journalctl: exit status 1 No journal files were found.)|(dmesg: exit status 1 dmesg: read kernel buffer failed)" {
		t.Errorf("neither: %q", dk)
	}

	// a journal that cannot be read says why, after what it gave
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\necho 'Dec 16 07:10:02.000000 mgu connmand[808]: src/technology.c:technology_disable() x'\necho 'journal corrupted' >&2\nexit 1\n"})
	if c := wifiSections(t)[0]; len(c) != 2 || c[1] != "(journalctl: exit status 1 journal corrupted)" {
		t.Errorf("a failing journal: %q", c)
	}
}

// The report's time is up: what was read, and why the rest is not there.
func TestWifiPowerTimeUp(t *testing.T) {
	dir := fakeLogs(t)
	writeFiles(t, dir, map[string]string{"journalctl": "#!/bin/sh\nexec sleep 5\n"})
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	out := wifiPower(ctx)
	if time.Since(start) > 3*time.Second || strings.Count(out, "(journalctl: stopped, the report took too long)") != 3 {
		t.Errorf("%s:\n%s", time.Since(start), out)
	}
}

func TestDriverEventKeepsBroadcom(t *testing.T) {
	for _, l := range []string{"Dec 16 07:10:00 mgu kernel: dhd_wl_ioctl: dongle is not up", "Dec 16 07:10:00 mgu kernel: dhdpcie_bus_isr: BUS is down"} {
		if !keepConnection(l) {
			t.Errorf("dropped %q", l)
		}
	}
}
