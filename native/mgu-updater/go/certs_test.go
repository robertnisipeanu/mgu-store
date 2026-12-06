package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"math/big"
	"testing"
	"time"
)

// TestDistrustAfter: a root's constraint (Mozilla's distrust after a date)
// holds on the chain checked with its dates and without them.
func TestDistrustAfter(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "root"}, NotBefore: time.Now().Add(-time.Hour),
		NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	rootDER, err := x509.CreateCertificate(rand.Reader, root, root, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	rootCert, _ := x509.ParseCertificate(rootDER)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "localhost"}, DNSNames: []string{"localhost"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, rootCert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leafCert, _ := x509.ParseCertificate(leafDER)
	distrusted := errors.New("distrusted after a date")
	idx := indexAnchors([][]byte{rootDER})
	idx.constraint = map[string]func([]*x509.Certificate) error{string(rootDER): func([]*x509.Certificate) error { return distrusted }}
	if _, err := leafCert.Verify(x509.VerifyOptions{Roots: idx.pool(), DNSName: "localhost"}); err == nil {
		t.Error("with dates: a chain to a root distrusted for it is refused")
	}
	path, why := verifyChain([][]byte{leafDER}, idx)
	if why != nil {
		t.Fatalf("without dates: %v", why)
	}
	if err := idx.constrained(path); !errors.Is(err, distrusted) {
		t.Errorf("without dates: the root's constraint holds: %v", err)
	}
	plain := indexAnchors([][]byte{rootDER})
	if _, err := leafCert.Verify(x509.VerifyOptions{Roots: plain.pool(), DNSName: "localhost"}); err != nil || plain.constrained(path) != nil {
		t.Errorf("a root without a constraint takes the chain: %v", err)
	}
}
