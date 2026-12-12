package main

import (
	"slices"
	"testing"
	"time"
)

// The search tries the last channels first, then every channel; while the
// car's Wi-Fi is in use it scans only the last channels off the groups'
// band (with the groups on 5 GHz, channels 1, 6 and 11 too), and nothing
// with the band not known; its scans space out to every 2 min.
func TestAutoScanPlanAndWait(t *testing.T) {
	for _, c := range []struct {
		name      string
		inUse     bool
		band      int
		last      []int
		probe     []int
		sweep, ok bool
	}{
		{"not in use", false, 0, []int{2437, 0, 5180, 2437}, []int{2437, 5180}, true, true},
		{"not in use, nothing joined yet", false, 0, []int{0}, nil, true, true},
		{"CarPlay on 5 GHz", true, 5, []int{5785, 2437, 2427}, []int{2412, 2427, 2437, 2462}, false, true},
		{"CarPlay on 5 GHz, last on 5 GHz", true, 5, []int{5785}, common24, false, true},
		{"CarPlay on 5 GHz, nothing joined yet", true, 5, []int{0}, common24, false, true},
		{"Android Auto on 2.4 GHz", true, 2, []int{2437, 5180}, []int{5180}, false, true},
		{"Android Auto on 2.4 GHz, last on 2.4 GHz", true, 2, []int{2437}, nil, false, false},
		{"band not known", true, 0, []int{2437}, nil, false, false},
	} {
		probe, sweep, ok := autoScanPlan(c.inUse, c.band, c.last)
		if !slices.Equal(probe, c.probe) || sweep != c.sweep || ok != c.ok {
			t.Errorf("%s: probe %v, sweep %v, ok %v; want %v, %v, %v", c.name, probe, sweep, ok, c.probe, c.sweep, c.ok)
		}
		if c.band != 0 {
			for _, f := range probe {
				if band(f) == c.band {
					t.Errorf("%s: %d MHz scanned with the car's Wi-Fi in use on that band", c.name, f)
				}
			}
		}
	}
	want := []time.Duration{0, 10 * time.Second, 20 * time.Second, 40 * time.Second, 80 * time.Second, 2 * time.Minute, 2 * time.Minute}
	for step, w := range want {
		if got := autoScanWait(step); got != w {
			t.Errorf("wait before scan %d: %s, want %s", step, got, w)
		}
	}
	if got := autoScanWait(100); got != 2*time.Minute {
		t.Errorf("wait before scan 100: %s", got)
	}
}
