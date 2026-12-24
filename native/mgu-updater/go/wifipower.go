package main

// The system report's Wi-Fi power section (README.md, "Phone page"): why the
// car's own Wi-Fi did not come on. The car's devicemanager switches the car's
// Wi-Fi off, and keeps it off, when connman's Wi-Fi or P2P is not powered
// just after it powers them on. So: connman's lines about its technologies
// and about starting its P2P group, the Wi-Fi driver's failures, and the
// uplink's lines about taking and giving back the car's Wi-Fi, over this
// boot's journal (sleeps included), read as a stream. Each filter matches
// from the start of the message and keeps only lines that never name a
// network: connman's other lines may carry the car's hotspot name.

import (
	"bufio"
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"strings"
)

var (
	// connman's functions that name a technology, power it on and off or
	// follow its radio's block, and its P2P failures with their error
	connmanPowerRe = regexp.MustCompile(`^[^]]*\]: (src/technology\.c:set_property\(\) property (Powered|SecurityMode( [0-9]+)?)$|src/technology\.c:(technology_(get|enable|disable)|__connman_technology_(enabled|disabled)|powered_changed|[a-z_]*rfkill[a-z_]*)\(\)|gsupplicant/supplicant\.c:[a-z_]*p2p[a-z_]*\(\) (P2P group add failure|Unable to start p2p group|Unable to set P2P Device configuration))`)
	// the failure messages of the Broadcom (bcmdhd) and NXP (moal) drivers,
	// after the journal's or dmesg's prefix and the reporting function's name
	wifiDriverRe = regexp.MustCompile(`^([^ ]+ +[0-9]+ [0-9:.]+ [^ ]+ kernel:|\[[^]]*\]) ([A-Za-z0-9_]+( ?[:,])? *)?(Event HANG sen[dt] up|HANG was sent up earlier|TRAP occurred|FW TRAP has occurred|dongle is not up|(bus|BUS) is (down|DOWN)|'?[Rr]esumed on timeout|dhd_bus_init failed|failed to download firmware|p2p_ifdel failed|Set P2P in firmware failed|fail when driver hang|EVENT_FW_HANG_REPORT|==== FW DUMP|request_firmware(_nowait)?(\(\))? failed|FW download failure|Timeout cmd id|IOCTL timeout)`)
	// the uplink's lines about the car's Wi-Fi that never name a network
	uplinkWifiRe = regexp.MustCompile(`^[^]]*\]: wifi: (the unit woke|taking |giving |keeping |unblocked |waiting for the car|(wlan[0-9a-z]*|switched) (on|off)$|using the car|the car.s wpa_supplicant started again |the car.s Wi-Fi is off$|preparing for sleep)`)
)

// keptLines: the first `first` matching lines and the last `last`, with how
// many fell between.
type keptLines struct {
	first, last int
	head, tail  []string
	seen        int
}

func (k *keptLines) add(l string) {
	k.seen++
	if len(k.head) < k.first {
		k.head = append(k.head, l)
		return
	}
	if k.tail = append(k.tail, l); len(k.tail) > k.last {
		k.tail = k.tail[1:]
	}
}

func (k *keptLines) text() string {
	var b strings.Builder
	for _, l := range k.head {
		b.WriteString(l + "\n")
	}
	if left := k.seen - len(k.head) - len(k.tail); left > 0 && k.first > 0 {
		fmt.Fprintf(&b, "(%d lines left out)\n", left)
	}
	for _, l := range k.tail {
		b.WriteString(l + "\n")
	}
	return b.String()
}

// matchLines: the lines of a command's output re matches, into k, read as
// they come; the command's failure as an error.
func matchLines(ctx context.Context, re *regexp.Regexp, k *keptLines, name string, args ...string) error {
	if ctx.Err() != nil {
		return fmt.Errorf("%s: stopped, the report took too long", name)
	}
	c := exec.CommandContext(ctx, name, args...)
	var errb strings.Builder
	c.Stderr = &errb
	out, err := c.StdoutPipe()
	if err != nil {
		return err
	}
	if err := c.Start(); err != nil {
		return fmt.Errorf("%s: %v", name, err)
	}
	r := bufio.NewReaderSize(out, 64<<10)
	for {
		line, more, rerr := r.ReadLine()
		if rerr != nil {
			break
		}
		s := string(line)
		for more { // a line past the buffer: its start is matched, its rest dropped
			_, more, rerr = r.ReadLine()
			if rerr != nil {
				break
			}
		}
		if re.MatchString(s) {
			k.add(s)
		}
	}
	werr := c.Wait()
	if ctx.Err() != nil {
		return fmt.Errorf("%s: stopped, the report took too long", name)
	}
	if werr != nil {
		why := strings.TrimSpace(werr.Error() + " " + strings.TrimSpace(errb.String()))
		if len(why) > 300 {
			why = why[:300]
		}
		return fmt.Errorf("%s: %s", name, why)
	}
	return nil
}

// orNone: the lines kept, then why the rest could not be read; "(none)" when neither.
func orNone(k *keptLines, errs ...error) string {
	text := k.text()
	for _, err := range errs {
		if err != nil {
			text += "(" + err.Error() + ")\n"
		}
	}
	return orWhy(text, "none")
}

// wifiPower: the section's text.
func wifiPower(ctx context.Context) string {
	journal := func(args ...string) []string {
		return append([]string{"-b", "-o", "short-precise", "--no-pager"}, args...)
	}
	var b strings.Builder
	b.WriteString("-- connman: Wi-Fi and P2P powered on and off, P2P failures (the last 300)\n")
	cm := &keptLines{last: 300}
	err := matchLines(ctx, connmanPowerRe, cm, "journalctl", journal("-u", "connman")...)
	b.WriteString(orNone(cm, err))

	b.WriteString("-- kernel: Wi-Fi driver failures (the first 50 and the last 50)\n")
	drv := &keptLines{first: 50, last: 50}
	jerr := matchLines(ctx, wifiDriverRe, drv, "journalctl", journal("-k")...)
	var derr error
	if drv.seen == 0 && ctx.Err() == nil {
		// none in the journal (or no journal): dmesg's
		if derr = matchLines(ctx, wifiDriverRe, drv, "dmesg"); derr == nil {
			jerr = nil
		}
	}
	b.WriteString(orNone(drv, jerr, derr))

	b.WriteString("-- mgu-uplink: the car's Wi-Fi taken and given back (the last 200)\n")
	up := &keptLines{last: 200}
	err = matchLines(ctx, uplinkWifiRe, up, "journalctl", journal("-u", "mgu-uplink")...)
	b.WriteString(orNone(up, err))
	return b.String()
}
