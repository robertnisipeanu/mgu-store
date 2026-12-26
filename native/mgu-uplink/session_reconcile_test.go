package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"

	"github.com/vishvananda/netlink"
)

func TestRetryUnreadableUIDs(t *testing.T) {
	c := defaults()
	c.StateDir, c.OAPDir = t.TempDir(), t.TempDir()
	c.UIDs, c.Apps = []int{12990}, []string{"store"}
	writeFile(t, filepath.Join(c.uidsDir(), "vpn"), "12993")
	s := service{cfg: c}
	if _, _, err := s.refreshUIDs(false); err != nil || !slices.Equal(s.missing, c.Apps) || s.uidStamp == "" {
		t.Fatalf("missing file: apps %v, stamp %q, err %v", s.missing, s.uidStamp, err)
	}
	if err := os.MkdirAll(c.uidsFile(), 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if _, _, err := s.refreshUIDs(false); !errors.Is(err, syscall.EISDIR) || !slices.Equal(s.uids, []int{12990, 12993}) {
			t.Fatalf("read %d: uids %v, err %v", i, s.uids, err)
		}
	}
	if err := os.Remove(c.uidsFile()); err != nil {
		t.Fatal(err)
	}
	writeFile(t, c.uidsFile(), "12205=store\n")
	if _, changed, err := s.refreshUIDs(false); err != nil || !changed || s.byApp["store"] != 12205 {
		t.Fatalf("recovery: apps %v, err %v", s.byApp, err)
	}
}

func TestLeasePrefixDrift(t *testing.T) {
	link, err := netlink.LinkByName("lo")
	if err != nil {
		t.Fatal(err)
	}
	addrs, err := netlink.AddrList(link, netlink.FAMILY_V4)
	if err != nil || len(addrs) == 0 {
		t.Skipf("no IPv4 loopback address: %v", err)
	}
	prefix, _ := addrs[0].Mask.Size()
	lease := Lease{IP: addrs[0].IP.String(), Prefix: prefix}
	if !hasAddress(link, &lease) {
		t.Fatal("correct address and prefix not found")
	}
	lease.Prefix = (prefix + 1) % 33
	if hasAddress(link, &lease) {
		t.Fatal("same address with the wrong prefix accepted")
	}
}

func TestRestoreUsesRecordedIndex(t *testing.T) {
	link, err := netlink.LinkByName("lo")
	if err != nil {
		t.Fatal(err)
	}
	st := linkState{Index: link.Attrs().Index, Name: "lo", OrigName: "usb0"}
	if current := st.currentLink(); current == nil || current.Attrs().Name != "lo" {
		t.Fatal("lost the attached name after a failed rename")
	}
	st.Name = "attached"
	if st.currentLink() != nil {
		t.Fatal("accepted an unrelated interface at the recorded index")
	}
}
