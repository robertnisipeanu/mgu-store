package main

import (
	"bufio"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Separate RAM histories keep bursts of driver output from displacing
// power events and the samples leading up to a reconnect or a slow screen.
var linkHistory, connectionHistory, powerHistory, loadHistory history

type history struct {
	mu    sync.Mutex
	lines [512]string
	next  int
}

func (h *history) add(line string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(line) > 768 {
		line = line[:768] + "…"
	}
	h.lines[h.next] = strings.Clone(line)
	h.next = (h.next + 1) % len(h.lines)
}

func (h *history) text() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var b strings.Builder
	for i := range h.lines {
		if line := h.lines[(i+h.next)%len(h.lines)]; line != "" {
			b.WriteString(line)
			b.WriteByte('\n')
		}
	}
	return orWhy(b.String(), "no events recorded")
}

var wirelessName = regexp.MustCompile(`^(wlan|uap|muap|m?wfd|p2p-|wlp)`)

func radioName(dir string) string {
	if p, err := filepath.EvalSymlinks(filepath.Join(dir, "phy80211")); err == nil {
		return filepath.Base(p)
	}
	return "-"
}

func wirelessLinks() string {
	root := filepath.Join(sysRoot, "class", "net")
	var state, power []string
	seen := map[string]bool{}
	for _, name := range listDir(root) {
		if !wirelessName.MatchString(name) {
			continue
		}
		dir := filepath.Join(root, name)
		read := func(attr string) string { return strings.TrimSpace(sysFile(filepath.Join(dir, attr))) }
		radio := radioName(dir)
		state = append(state, fmt.Sprintf("%s#%s=%s/%s", name, read("ifindex"), read("operstate"), radio))
		if radio != "-" && !seen[radio] {
			seen[radio] = true
			for _, sw := range listDir(filepath.Join(dir, "phy80211")) {
				if strings.HasPrefix(sw, "rfkill") {
					power = append(power, fmt.Sprintf("%s/%s soft=%s hard=%s", radio, sw,
						read(filepath.Join("phy80211", sw, "soft")), read(filepath.Join("phy80211", sw, "hard"))))
				}
			}
		}
	}

	if len(state) == 0 {
		return "(no wireless interfaces seen)"
	}
	return strings.Join(append(state, power...), " ")
}

func asleepSeconds() float64 {
	f := strings.Fields(sysFile(filepath.Join(procRoot, "uptime")))
	if len(f) == 0 {
		return -1
	}
	up, err := strconv.ParseFloat(f[0], 64)
	mono := monoSeconds()
	if err != nil || mono <= 0 {
		return -1
	}
	return max(0, up-mono)
}

// The wall clock may change when the car gets a time fix. Linux uptime
// includes suspend, CLOCK_MONOTONIC excludes it.
func watchLinks() {
	defer logPanic("wireless history")
	s := linkSampler{slept: -1}
	var perf driveLoad
	for {
		now, asleep := time.Now(), asleepSeconds()
		perf.sample(&loadHistory, now, s.slept >= 0 && asleep-s.slept >= 1)
		s.sample(&linkHistory, now, wirelessLinks(), asleep)
		time.Sleep(2 * time.Second)
	}
}

type linkSampler struct {
	prev  string
	last  time.Time
	slept float64
}

func (s *linkSampler) sample(h *history, now time.Time, links string, total float64) {
	wake := ""
	if s.slept >= 0 && total-s.slept >= 1 {
		wake = fmt.Sprintf(" resumed after %.1f s asleep", total-s.slept)
	}
	if links != s.prev || wake != "" || now.Sub(s.last) >= 30*time.Second {
		load := strings.TrimSpace(sysFile(filepath.Join(procRoot, "loadavg")))
		h.add(fmt.Sprintf("%s%s load %s %s", now.UTC().Format(time.RFC3339), wake, load, links))
		s.prev, s.last = links, now
	}
	s.slept = total
}

var driverEvent = regexp.MustCompile(`(?i)wlan|wi-fi|wfd|p2p|moal|mlan|bcmdhd|dhd|dongle|80211|mwiphy|aw690|9098|woal|bluetooth|rfkill|suspend|resume|sleep|wakeup`)

func keepConnection(line string) bool {
	if strings.HasPrefix(line, "--") || strings.Contains(line, "Blocking unknown connection:") {
		return false
	}
	if strings.Contains(line, " kernel:") {
		return driverEvent.MatchString(line)
	}
	return line != ""
}

func readConnectionLines(out io.Reader, h, power *history) {
	r := bufio.NewReader(out)
	for {
		line, more, err := r.ReadLine()
		if err != nil {
			break
		}
		if s := string(line); keepConnection(s) {
			h.add(s)
			if connmanPowerRe.MatchString(s) || uplinkWifiRe.MatchString(s) {
				power.add(s)
			}
		}
		for more {
			_, more, _ = r.ReadLine()
		}
	}
}
