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

func TestDNSList(t *testing.T) {
	for val, want := range map[string]string{
		"1.1.1.1":                       "1.1.1.1",
		"network":                       "network",
		"198.18.53.53, network":         "198.18.53.53, network",
		"network,198.18.53.53":          "network, 198.18.53.53",
		" 1.1.1.1 ,network , 9.9.9.9 ":  "1.1.1.1, network, 9.9.9.9",
		"8.8.8.8, 1.1.1.1, 192.168.8.1": "8.8.8.8, 1.1.1.1, 192.168.8.1",
	} {
		c := defaults()
		if err := c.set("dns", val); err != nil || c.DNS != want {
			t.Errorf("%q: %q %v", val, c.DNS, err)
		}
	}
	for _, bad := range []string{"1.1.1.1, 8.8.8.8, 9.9.9.9, network", "1.1.1.1, 1.1.1.1", "network, network",
		"127.0.0.1, network", "1.1.1.1:53", "1.1.1.1,", ",network", "1.1.1.1,,network", "1.1.1.1 8.8.8.8"} {
		c := defaults()
		if c.set("dns", bad) == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	// settings_conf, read leniently, takes the same lists and skips a bad one.
	dir := t.TempDir()
	conf := filepath.Join(dir, "service.conf")
	settings := filepath.Join(dir, "settings.conf")
	writeFile(t, conf, "settings_conf = "+settings+"\n")
	writeFile(t, settings, "dns = 198.18.53.53, network\n")
	if c, err := loadConfig(conf); err != nil || c.DNS != "198.18.53.53, network" {
		t.Fatalf("list: %q %v", c.DNS, err)
	}
	writeFile(t, settings, "dns = network, network\n")
	if c, err := loadConfig(conf); err != nil || c.DNS != "network" || len(c.Skipped) != 1 {
		t.Fatalf("bad list: %q %v %v", c.DNS, c.Skipped, err)
	}
}

func TestDNSServers(t *testing.T) {
	s := service{networkDNS: []string{"192.168.8.1", "1.1.1.1"}}
	for server, want := range map[string][]string{
		"network":                   {"192.168.8.1", "1.1.1.1"},
		"8.8.8.8":                   {"8.8.8.8"},
		"198.18.53.53, network":     {"198.18.53.53", "192.168.8.1", "1.1.1.1"},
		"network, 198.18.53.53":     {"192.168.8.1", "1.1.1.1", "198.18.53.53"},
		"1.1.1.1, network":          {"1.1.1.1", "192.168.8.1"},
		"9.9.9.9, network, 8.8.8.8": {"9.9.9.9", "192.168.8.1", "1.1.1.1", "8.8.8.8"},
	} {
		if got := s.servers(server); !slices.Equal(got, want) {
			t.Errorf("%q: %v, want %v", server, got, want)
		}
	}
	s.networkDNS = nil
	if got := s.servers("198.18.53.53, network"); !slices.Equal(got, []string{"198.18.53.53"}) {
		t.Errorf("without network servers: %v", got)
	}
	if got := s.servers("network"); len(got) != 0 {
		t.Errorf("network without servers: %v", got)
	}
}

func TestDNSSelectionList(t *testing.T) {
	dir := t.TempDir()
	conf := filepath.Join(dir, "service.conf")
	settings := filepath.Join(dir, "settings.conf")
	writeFile(t, conf, "settings_conf = "+settings+"\n")
	c, err := loadConfig(conf)
	if err != nil {
		t.Fatal(err)
	}
	c.RunDir, c.OAPDir = dir, dir
	s := service{cfg: c, resolver: c.DNS, networkDNS: []string{"192.168.8.1"}, lease: &Lease{IP: "192.168.8.2", Updated: "a", DNSSource: "192.168.8.2"}}
	if s.changeDNS(ctlRequest{Server: "198.18.53.53,network"}) == nil {
		t.Fatal("accepted a list with an address without a tested lease")
	}
	if err := s.changeDNS(ctlRequest{Server: "198.18.53.53,network", Lease: "a"}); err != nil {
		t.Fatal(err)
	}
	saved, err := loadConfig(conf)
	if err != nil || saved.DNS != "198.18.53.53, network" || s.resolver != saved.DNS {
		t.Fatalf("settings: %q resolver %q %v", saved.DNS, s.resolver, err)
	}
	if l := readLease(c.leaseFile()); l == nil || !slices.Equal(l.DNS, []string{"198.18.53.53", "192.168.8.1"}) {
		t.Fatalf("published lease: %+v", l)
	}
}
