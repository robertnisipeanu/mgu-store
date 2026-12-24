package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestDNSSelection(t *testing.T) {
	dir := t.TempDir()
	conf := filepath.Join(dir, "service.conf")
	settings := filepath.Join(dir, "settings.conf")
	writeFile(t, conf, "settings_conf = "+settings+"\n")
	writeFile(t, settings, "wifi = on\n")
	c, err := loadConfig(conf)
	if err != nil || c.DNS != "network" {
		t.Fatalf("default: %+v %v", c, err)
	}
	c.RunDir, c.OAPDir = dir, dir
	s := service{cfg: c, resolver: c.DNS, networkDNS: []string{"192.168.8.1"}, lease: &Lease{IP: "192.168.8.2", Updated: "a", DNSSource: "192.168.8.2"}}
	for _, bad := range []string{"", "google", "::ffff:8.8.8.8", "0.1.2.3", "127.0.0.1", "224.1.1.1", "8.8.8.8\nwifi = off"} {
		if s.changeDNS(ctlRequest{Server: bad, Lease: "a"}) == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	if err := s.changeDNS(ctlRequest{Server: "1.1.1.1", Lease: "a"}); err != nil {
		t.Fatal(err)
	}
	check := func(server string, want ...string) {
		t.Helper()
		saved, err := loadConfig(conf)
		if err != nil || saved.DNS != server || !saved.WiFi {
			t.Fatalf("settings: %+v %v", saved, err)
		}
		if l := readLease(c.leaseFile()); l == nil || !slices.Equal(l.DNS, want) || l.DNSSource != "192.168.8.2" {
			t.Fatalf("published lease: %+v", l)
		}
	}
	check("1.1.1.1", "1.1.1.1")
	s.lease.Updated = "b"
	s.networkDNS = []string{"192.168.8.9", "192.168.8.10"}
	if s.changeDNS(ctlRequest{Server: "8.8.8.8", Lease: "a"}) == nil {
		t.Fatal("accepted a probe from another lease")
	}
	s.cfg.Settings = dir
	if s.changeDNS(ctlRequest{Server: "8.8.8.8", Lease: "b"}) == nil {
		t.Fatal("saved to directory")
	}
	check("1.1.1.1", "1.1.1.1")
	s.cfg.Settings = settings
	if err := s.changeDNS(ctlRequest{Server: "network"}); err != nil {
		t.Fatal(err)
	}
	check("network", "192.168.8.9", "192.168.8.10")
	s.lease = nil
	writeFile(t, settings, "dns = 8.8.8.8\n")
	if err := s.changeDNS(ctlRequest{Server: "network"}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(settings); string(b) != "dns = network\n" {
		t.Errorf("offline reset: %s", b)
	}
}
