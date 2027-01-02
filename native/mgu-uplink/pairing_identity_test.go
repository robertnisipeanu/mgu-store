package main

import (
	"crypto/tls"
	"errors"
	"os"
	"syscall"
	"testing"
)

func TestLoadDamagedHostKey(t *testing.T) {
	dir := t.TempDir()
	id, err := loadHostIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	damaged := *id
	damaged.HostPrivateKey = id.RootPrivateKey
	if damaged.valid() {
		t.Fatal("accepted a host certificate with another key")
	}
	damaged.HostPrivateKey = ""
	if err := writeJSON(hostIdentityFile(dir), damaged, 0600); err != nil {
		t.Fatal(err)
	}
	recovered, err := loadHostIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tls.X509KeyPair([]byte(recovered.HostCertificate), []byte(recovered.HostPrivateKey)); err != nil {
		t.Fatal(err)
	}
	if again, err := loadHostIdentity(dir); err != nil || *again != *recovered {
		t.Fatalf("recovered identity did not persist: %v", err)
	}
}

func TestHostReadErrorPreservesFile(t *testing.T) {
	dir := t.TempDir()
	path := hostIdentityFile(dir)
	// A symlink loop fails even as root, while a rename could replace it.
	if err := os.Symlink("host.json", path); err != nil {
		t.Fatal(err)
	}
	if _, err := loadHostIdentity(dir); !errors.Is(err, syscall.ELOOP) {
		t.Fatalf("identity read error: %v", err)
	}
	if _, err := os.Readlink(path); err != nil {
		t.Fatalf("replaced unreadable file: %v", err)
	}
}
