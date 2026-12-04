package main

// The search for the saved networks on the car's wlan0 (carwpa.go). The
// car's wpa_supplicant makes no station scans of its own while a P2P
// operation is in progress ("Delay station mode scan while P2P operation
// is in progress"), and the car keeps its P2P device busy for wireless
// CarPlay and Android Auto, so its own scans may never find a saved
// network in range. While Wi-Fi is not joined, the provider asks for the
// scans itself (the D-Bus Scan, which the supplicant runs at once) and
// selects the first saved network a scan finds (SelectNetwork), so that the
// supplicant joins it from that scan. A scan request's results (the Store's
// Wi-Fi page, switching Wi-Fi on) are looked at the same way. While the
// car's Wi-Fi is in use (wireless CarPlay or Android Auto, a phone joining
// it, a device on its hotspot) every scan takes time from the car's groups,
// so the search only looks, off the band the groups are on, on the channels
// the saved networks were last joined on and, with the groups on 5 GHz, on
// 2.4 GHz channels 1, 6 and 11, where most access points and phones'
// hotspots are: one short scan each time, never a whole band.

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"time"
)

// Replaced by tests.
var (
	autoScanPoll   = 500 * time.Millisecond // a scan under way is looked at this often
	autoScanSettle = 6 * time.Second        // a scan never seen under way is over after this
	autoScanMax    = 30 * time.Second       // any scan is over after this
	autoScanSlept  = 30 * time.Second       // the wall clock moving this much more between looks: the unit slept
	autoScanFirst  = 10 * time.Second       // the wait before the second scan; doubles up to autoScanEvery
	autoScanEvery  = 2 * time.Minute
)

// autoScanWait is the wait before the search's scan number step (0: the
// first).
func autoScanWait(step int) time.Duration {
	if step <= 0 {
		return 0
	}
	if step > 4 {
		return autoScanEvery
	}
	return min(autoScanFirst<<(step-1), autoScanEvery)
}

// common24 are 2.4 GHz channels 1, 6 and 11.
var common24 = []int{2412, 2437, 2462}

// autoScanPlan is what the search scans, with the car's Wi-Fi in use
// (inUse) on band (2, 5; 0 not known), given the frequencies the saved
// networks were last joined on: probe, those of them it may scan (none
// when none); sweep, a scan of every channel follows it. ok false: no scan
// may be made. In use, only the probe is made: the last channels off the
// groups' band, and channels 1, 6 and 11 with the groups on 5 GHz.
func autoScanPlan(inUse bool, band int, last []int) (probe []int, sweep, ok bool) {
	var allowed []int
	if inUse {
		if allowed = otherBand(band); allowed == nil {
			return nil, false, false
		}
		if band == 5 {
			last = append(slices.Clone(last), common24...)
		}
	}
	for _, f := range last {
		if f > 0 && (allowed == nil || slices.Contains(allowed, f)) && !slices.Contains(probe, f) {
			probe = append(probe, f)
		}
	}
	slices.Sort(probe)
	if inUse {
		return probe, false, len(probe) > 0
	}
	return probe, true, true
}

// autoScan is the search's state, with reqMu held.
type autoScan struct {
	step  int       // scans since the search started (probes only while in use)
	next  time.Time // the next scan; zero: at once
	at    time.Time // the scan under way was asked for then; zero: none
	probe bool      // it covers the last channels only
	busy  bool      // the supplicant reported it under way
	key   string    // the car's Wi-Fi in use and the band it runs for
	wall  time.Time // the wall clock at the last look
	poll  bool      // a look is due within autoScanPoll
	freqs map[string]int
	file  string // freqs, kept across a restart of the service
}

func newAutoScan(file string) autoScan {
	a := autoScan{freqs: map[string]int{}, file: file}
	if b, err := os.ReadFile(file); err == nil {
		json.Unmarshal(b, &a.freqs)
	}
	return a
}

// restart has the next look scan at once; a scan under way goes on.
func (a *autoScan) restart(key string) {
	a.step, a.next, a.key = 0, time.Time{}, key
}

// tick restarts the search when the wall clock moved on more than the
// provider's ticks did (the unit slept), and reports that it did. Each
// provider tick, with reqMu held.
func (a *autoScan) tick() bool {
	wall := time.Now().Round(0)
	slept := !a.wall.IsZero() && wall.Sub(a.wall) > wifiEvery+autoScanSlept
	if slept {
		a.restart(a.key)
	}
	a.wall = wall
	return slept
}

// asked: a scan request is under way; its results are looked at as a
// search scan's.
func (a *autoScan) asked() {
	a.at, a.probe, a.busy = time.Now(), false, false
}

// joinedOn keeps the frequency ssid is joined on.
func (a *autoScan) joinedOn(ssid string, freq int) {
	if freq <= 0 || a.freqs[ssid] == freq {
		return
	}
	a.freqs[ssid] = freq
	if b, err := json.Marshal(a.freqs); err == nil {
		os.WriteFile(a.file, b, 0600)
	}
}

// search runs the search while Wi-Fi is not joined: idle, the supplicant is
// not joining or joined; h, what its own scans are held to. Reports
// whether the search may scan. With reqMu held.
func (p *wifiProvider) search(st *wifiStatus, idle bool, h scanHold) bool {
	a := &p.auto
	now := time.Now()
	// it starts over as the car's Wi-Fi comes into use or changes band, and
	// keeps its spacing as it goes out of use: a device that sends now and
	// then never makes it sweep more often
	key := fmt.Sprintf("%t/%d", h.inUse, h.band)
	switch {
	case st.Link == "connected" || len(st.Saved) == 0 || key != a.key && h.inUse:
		a.restart(key)
	case key != a.key:
		a.key = key
	}
	if !idle || len(st.Saved) == 0 {
		a.at, a.probe = time.Time{}, false
		return false
	}
	last := make([]int, 0, len(st.Saved))
	for _, ssid := range st.Saved {
		last = append(last, a.freqs[ssid])
	}
	probe, sweep, ok := autoScanPlan(h.inUse, h.band, last)
	if !a.at.IsZero() {
		ssid, scanning := p.car.seen(now.Sub(a.at) + time.Second)
		if ssid != "" {
			a.at = time.Time{}
			p.autoJoin(ssid)
			return ok
		}
		a.busy = a.busy || scanning
		if d := now.Sub(a.at); d < autoScanMax && (scanning || !a.busy && d < autoScanSettle) {
			p.autoPoll()
			return ok
		}
		a.at = time.Time{}
		if !a.probe || !sweep {
			a.probe = false
			a.step++
			a.next = now.Add(autoScanWait(a.step))
		}
	}
	// the car's Wi-Fi in use not known yet may be on any band
	if !ok || !a.probe && now.Before(a.next) || !p.proj.known {
		return ok
	}
	var freqs []int // every channel
	// the last channels first, then (after them, when not in use) the others
	a.probe = !a.probe && len(probe) > 0
	if a.probe {
		freqs = probe
	}
	if a.step == 0 && (a.probe || len(probe) == 0) {
		where := "every channel"
		if !sweep {
			where = fmt.Sprintf("%s only, %s", freqList(probe), during(h.session))
		}
		logf("wifi: looking for the saved networks on %s (%s)", p.iface, where)
	}
	if err := p.car.scanFor(freqs, true); err != nil {
		logf("wifi: %v", err)
		a.probe = false
		a.step++
		a.next = now.Add(autoScanWait(a.step))
		return true
	}
	a.at, a.busy = now, false
	p.autoPoll()
	return true
}

// autoPoll has the provider look again within autoScanPoll. With reqMu
// held.
func (p *wifiProvider) autoPoll() {
	if p.auto.poll {
		return
	}
	p.auto.poll = true
	time.AfterFunc(autoScanPoll, func() {
		p.reqMu.Lock()
		p.auto.poll = false
		p.reqMu.Unlock()
		p.poke()
	})
}

// autoJoin selects the saved network a scan found, as a connect request
// does, without saving anything. A join that does not work is tried again
// at the search's next scan. With reqMu held.
func (p *wifiProvider) autoJoin(ssid string) {
	p.auto.step++
	p.auto.next = time.Now().Add(autoScanWait(p.auto.step))
	if err := p.car.pick(ssid); err != nil {
		logf("wifi: join %q: %v", ssid, err)
		return
	}
	p.mu.Lock()
	p.joining, p.joinNew, p.joinedAt, p.joinLimit, p.joinAuto = ssid, false, time.Now(), false, true
	p.mu.Unlock()
	logf("wifi: found %q: joining", ssid)
}
