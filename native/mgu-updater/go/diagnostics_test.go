package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRegistryApps(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"oap-cdc-2018.json": `{"userId":12221}`,
		"one.json":          `{"userId":"12222"}`,
		"two.json":          `{"userId":12222}`,
		"invalid.json":      "{",
		"root.json":         `{"userId":0}`,
	})
	if err := os.Symlink(filepath.Join(dir, "oap-cdc-2018.json"), filepath.Join(dir, "link.json")); err != nil {
		t.Fatal(err)
	}
	names := registryApps(dir)
	if len(names) != 2 || names["12221"] != "[oap-cdc-2018] " || names["12222"] != "[ambiguous app] " {
		t.Fatal(names)
	}
}

func TestThreadReport(t *testing.T) {
	a := threadSample{times: map[threadKey]threadTimes{{1, 1, 1}: {"old", 4, 6}, {1, 2, 2}: {"reset", 5, 0}}}
	b := threadSample{times: map[threadKey]threadTimes{{1, 1, 3}: {"new", 5, 9}, {1, 2, 2}: {"reset", 4, 6}}, partial: true}
	if got := threadReport(a, b, nil, nil); !strings.Contains(got, "partial results") || !strings.Contains(got, "no matching schedstat") {
		t.Fatal(got)
	}
	for i := 3; i <= 64; i++ {
		k := threadKey{1, i, 1}
		a.times[k] = threadTimes{}
		b.times[k] = threadTimes{fmt.Sprintf("worker-%03d", i), uint64(65-i) * 1000000, uint64(i) * 1000000}
	}
	got := threadReport(a, b, nil, nil)
	if !strings.Contains(got, "62 matched") || strings.Contains(got, "worker-004") || strings.Count(got, "worker-") != 60 || strings.Index(got, "worker-064") > strings.Index(got, "worker-005") {
		t.Fatal(got)
	}
}

func TestRadioHistory(t *testing.T) {
	old := sysRoot
	defer func() { sysRoot = old }()
	sysRoot = t.TempDir()
	writeFiles(t, sysRoot, map[string]string{"class/net/p2p-wfd0-0/ifindex": "7\n", "class/net/p2p-wfd0-0/operstate": "up\n", "class/net/eth0/operstate": "up", "mwiphy0/index": "0"})
	if err := os.Symlink(filepath.Join(sysRoot, "mwiphy0"), filepath.Join(sysRoot, "class/net/p2p-wfd0-0/phy80211")); err != nil {
		t.Fatal(err)
	}
	links := wirelessLinks()
	if links != "p2p-wfd0-0#7=up/mwiphy0" {
		t.Fatal(links)
	}
	var h history
	s := linkSampler{slept: -1}
	now := time.Unix(100, 0)
	for i, total := range []float64{10, 10, 354.5, 354.5} {
		s.sample(&h, now.Add(time.Duration(i)*time.Second), links, total)
	}
	s.sample(&h, now.Add(4*time.Second), "wlan1#9=up/mwiphy1", 354.5)
	s.sample(&h, now.Add(34*time.Second), "wlan1#9=up/mwiphy1", 354.5)
	got := h.text()
	if strings.Count(got, "resumed") != 1 || !strings.Contains(got, "344.5 s asleep") || strings.Count(got, links) != 2 || strings.Count(got, "wlan1") != 2 {
		t.Fatal(got)
	}
}

func TestConnectionLines(t *testing.T) {
	var h history
	readConnectionLines(strings.NewReader("-- boot\ncar kernel: unrelated\ncar kernel: PM: suspend entry\ncar connmand: "+strings.Repeat("x", 9000)+"\ncar kernel: woal resume\n"), &h)
	got := h.text()
	if strings.Contains(got, "unrelated") || strings.Count(got, "\n") != 3 || !strings.Contains(got, "suspend entry") || !strings.Contains(got, "woal resume") || len(got) > 900 {
		t.Fatal(got)
	}
	for i := 1; i <= 514; i++ {
		h.add(fmt.Sprint(i))
	}
	if got := h.text(); !strings.HasPrefix(got, "3\n4\n") || !strings.HasSuffix(got, "513\n514\n") || strings.Count(got, "\n") != 512 {
		t.Fatal(got)
	}
}
