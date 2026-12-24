package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestHomeClaims(t *testing.T) {
	dir := t.TempDir()
	write := func(id, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, id+".json"), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("stock", `{"userId":12203,"provisioningCache":{"-allowed":"true"}}`)
	write("other", `{"userId":12242}`)
	write("another", `{"userId":12242}`)
	if n, err := homeClaims(dir, 12448, "stock"); err != nil || n != 12203 {
		t.Fatal(n, err)
	}
	for _, claim := range []string{`{"userId":12203}`, `{"userId":12448}`, `{"userId":"12448"}`, `{}`, `{`} {
		write("other", claim)
		if _, err := homeClaims(dir, 12448, "stock"); err == nil {
			t.Fatal("accepted", claim)
		}
	}
}

func TestHomeProcessChecks(t *testing.T) {
	dir := t.TempDir()
	p := homePlan{UID: 12448}
	if err := os.Mkdir(dir+"/fd", 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, body string) {
		if err := os.WriteFile(dir+"/"+name, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("status", "Uid: 12201 12201 12201 12201\n")
	write("cmdline", "node\x00/usr/lib/oap-mainapp/src/main.js")
	write("maps", "")
	if p.usesHome(dir, false) || !p.usesHome(dir, true) {
		t.Fatal("main process allowed only for preview")
	}
	write("cmdline", "node\x00/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js")
	if !p.usesHome(dir, false) {
		t.Fatal("active worker")
	}
	write("cmdline", "other")
	write("maps", "0010-0040 r--p 0 00:01 4 /var/opt/public/oap/oap_12448/lib.so")
	if !p.usesHome(dir, false) {
		t.Fatal("mapped library")
	}
	write("maps", "")
	write("status", "Uid: 100 12448 100 100\n")
	if !p.usesHome(dir, false) {
		t.Fatal("effective UID")
	}
	write("status", "Uid: 100\n")
	if err := os.Symlink("/var/opt/personal/guest/oap/oap_12448/data/a", dir+"/fd/7"); err != nil {
		t.Fatal(err)
	}
	if !p.usesHome(dir, false) {
		t.Fatal("open profile data")
	}
}

func TestHomeScan(t *testing.T) {
	dir := t.TempDir()
	file := dir + "/data"
	if err := os.WriteFile(file, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := scanHome(dir, os.Getuid(), time.Now(), false); err == nil {
		t.Fatal("recent files")
	}
	if os.Getuid() != os.Getgid() {
		t.Skip("test needs matching uid and gid")
	}
	scan := func() (homeTree, error) { return scanHome(dir, os.Getuid(), time.Now().Add(48*time.Hour), false) }
	before, err := scan()
	if err != nil || len(before.Owned) != 2 || before.Owned[1] != "/data" {
		t.Fatal(before, err)
	}
	if err = os.WriteFile(file, []byte("updated data"), 0600); err != nil {
		t.Fatal(err)
	}
	if after, err := scan(); err != nil || after.Digest == before.Digest {
		t.Fatal("undetected change", err)
	}
	if err = os.Link(file, dir+"/alias"); err != nil {
		t.Fatal(err)
	}
	if _, err = scan(); err == nil {
		t.Fatal("hard link")
	}
	if err = os.Remove(dir + "/alias"); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink("data", dir+"/alias"); err != nil {
		t.Fatal(err)
	}
	if _, err = scan(); err == nil {
		t.Fatal("app-owned symlink")
	}
}

func TestRecoveryRequestsNeedSecret(t *testing.T) {
	u := updater{secret: "fixture"}
	for _, op := range []string{"home-list", "home-preview", "home-queue", "home-cancel"} {
		if got := u.handle(O{"op": op}, nil, nil); got != "forbidden" {
			t.Fatalf("%s: %v", op, got)
		}
	}
}

func TestDeferredHomeRecovery(t *testing.T) {
	dir := t.TempDir()
	file := dir + "/pending.json"
	tree := homeTree{Path: dir + "/oap_12448"}
	p := homePlan{UID: 12448, App: "stock", Boot: "earlier-boot", Trees: []homeTree{tree}}
	if err := savePlan(file, p); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(p.vault(tree)+"/home", 0700); err != nil {
		t.Fatal(err)
	}
	if err := finishRecovery(dir, p, os.ErrPermission); err != nil {
		t.Fatal(err)
	}
	list, err := pendingRequest(file, O{"op": "home-list"})
	if err != nil || str(list, "key") == "" {
		t.Fatal("lost the pending plan", err)
	}
	if _, err = pendingRequest(file, O{"op": "home-cancel", "key": "wrong"}); err == nil {
		t.Fatal("accepted a stale key")
	}
	if _, err = pendingRequest(file, O{"op": "home-cancel", "key": list["key"]}); err != nil {
		t.Fatal(err)
	}
	if !missing(file) || !realDir(p.vault(tree)+"/home") {
		t.Fatal("cancel must keep the archive and stop retries")
	}
}
