package main

// A server's certificate chain checked as the head unit's TLS checks it,
// except for the validity dates, for a head unit whose clock may be days
// off.
//
// verifyChain(chain, anchors) returns the path from the server's
// certificate to a trusted anchor, or why there is none: every signature
// checks out, every issuer is a CA allowed to issue at its depth (basic
// constraints, path length, key usage), every certificate is fit for a TLS
// server (extended key usage; the server's own also key usage and Netscape
// cert type) and none below the anchor has a critical extension left
// unchecked. Only self-issued anchors count. A path with name constraints
// is refused, and so is a chain that takes more than maxSignatures
// signature checks to settle. The host name is the caller's to check.

import (
	"bytes"
	"crypto/x509"
	"encoding/asn1"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"slices"
	"sync"

	"golang.org/x/crypto/x509roots/fallback/bundle"
)

const (
	maxDepth      = 8
	maxSignatures = 64
)

var (
	oidBasicConstraints       = asn1.ObjectIdentifier{2, 5, 29, 19}
	oidKeyUsage               = asn1.ObjectIdentifier{2, 5, 29, 15}
	oidExtKeyUsage            = asn1.ObjectIdentifier{2, 5, 29, 37}
	oidSubjectAltName         = asn1.ObjectIdentifier{2, 5, 29, 17}
	oidCertificatePolicy      = asn1.ObjectIdentifier{2, 5, 29, 32}
	oidNameConstraints        = asn1.ObjectIdentifier{2, 5, 29, 30}
	oidNetscapeCertType       = asn1.ObjectIdentifier{2, 16, 840, 1, 113730, 1, 1}
	checkedCriticalExts       = []asn1.ObjectIdentifier{oidBasicConstraints, oidKeyUsage, oidExtKeyUsage, oidSubjectAltName, oidCertificatePolicy}
	errNoTrustedChain         = errors.New("no trusted chain with valid signatures")
	nsSSLServer          byte = 0x40
)

type parsedCert struct {
	*x509.Certificate
	ns    *byte // the first byte of the Netscape cert type, nil when absent
	nc    bool  // has name constraints
	unchk string
}

func parseCert(der []byte) (*parsedCert, error) {
	c, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	p := &parsedCert{Certificate: c}
	for _, e := range c.Extensions {
		switch {
		case e.Id.Equal(oidNameConstraints):
			p.nc = true
		case e.Id.Equal(oidNetscapeCertType):
			var bits asn1.BitString
			if _, err := asn1.Unmarshal(e.Value, &bits); err != nil {
				return nil, fmt.Errorf("bad Netscape cert type")
			}
			var b byte
			if len(bits.Bytes) > 0 {
				b = bits.Bytes[0]
			}
			p.ns = &b
		}
		if e.Critical && p.unchk == "" {
			known := false
			for _, id := range checkedCriticalExts {
				if e.Id.Equal(id) {
					known = true
				}
			}
			if !known {
				p.unchk = e.Id.String()
			}
		}
	}
	return p, nil
}

func (c *parsedCert) hasEKU() bool {
	return len(c.ExtKeyUsage) > 0 || len(c.UnknownExtKeyUsage) > 0
}

func (c *parsedCert) serverAuth() bool {
	for _, u := range c.ExtKeyUsage {
		if u == x509.ExtKeyUsageServerAuth {
			return true
		}
	}
	return false
}

func (c *parsedCert) hasKeyUsage() bool {
	for _, e := range c.Extensions {
		if e.Id.Equal(oidKeyUsage) {
			return true
		}
	}
	return false
}

// unfit: why c, below its anchor, is not fit for a TLS server's chain; "" if it is.
func unfit(c *parsedCert) string {
	if c.nc {
		return "name constraints"
	}
	if c.unchk != "" {
		return "critical extension " + c.unchk
	}
	if c.hasEKU() && !c.serverAuth() {
		return "not for TLS servers"
	}
	return ""
}

// mayIssue: whether issuer may sign a certificate with depth intermediates
// below it (0: it signs the server's own). Anchors are trusted as they are,
// but for being a CA and its constraints.
func mayIssue(issuer *parsedCert, depth int, anchor bool) bool {
	if issuer.Version == 3 {
		if !issuer.BasicConstraintsValid || !issuer.IsCA {
			return false
		}
	} else if !(anchor && bytes.Equal(issuer.RawSubject, issuer.RawIssuer)) {
		return false
	}
	// MaxPathLen is -1 without a path length
	if issuer.BasicConstraintsValid && issuer.MaxPathLen >= 0 && issuer.MaxPathLen < depth {
		return false
	}
	if issuer.hasKeyUsage() && issuer.KeyUsage&x509.KeyUsageCertSign == 0 {
		return false
	}
	if anchor {
		return !issuer.nc && !(issuer.hasEKU() && !issuer.serverAuth())
	}
	return unfit(issuer) == ""
}

// signedAlgs: the signatures a chain may carry when its dates are not
// checked, as the updater on Node took them: RSA PKCS#1 v1.5 and ECDSA,
// with SHA-256, SHA-384 or SHA-512.
var signedAlgs = []x509.SignatureAlgorithm{x509.SHA256WithRSA, x509.SHA384WithRSA, x509.SHA512WithRSA,
	x509.ECDSAWithSHA256, x509.ECDSAWithSHA384, x509.ECDSAWithSHA512}

// signedBy: whether issuer's key signed cert; false once the budget is spent.
func signedBy(cert, issuer *parsedCert, budget *int) bool {
	if !slices.Contains(signedAlgs, cert.SignatureAlgorithm) || *budget <= 0 {
		return false
	}
	*budget--
	return issuer.Certificate.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature) == nil
}

type anchors struct {
	bySubject map[string][]*parsedCert
	n         int
	// what holds of a chain up to an anchor besides its signatures (Mozilla's
	// distrust after a date), by the anchor's DER
	constraint map[string]func([]*x509.Certificate) error
	poolOnce   sync.Once
	certPool   *x509.CertPool
}

// indexAnchors: the self-issued ones of ders, by subject.
func indexAnchors(ders [][]byte) *anchors {
	a := &anchors{bySubject: map[string][]*parsedCert{}}
	for _, d := range ders {
		p, err := parseCert(d)
		if err != nil || !bytes.Equal(p.RawSubject, p.RawIssuer) {
			continue
		}
		a.bySubject[string(p.RawSubject)] = append(a.bySubject[string(p.RawSubject)], p)
		a.n++
	}
	return a
}

// reaches: the path from cert (depth certificates above the server's) up to
// an anchor through the certificates in pool, cert first; nil when none.
func reaches(cert *parsedCert, depth int, pool []*parsedCert, idx *anchors, budget *int) []*parsedCert {
	if depth > 0 {
		for _, a := range idx.bySubject[string(cert.RawSubject)] {
			if bytes.Equal(a.Raw, cert.Raw) {
				return []*parsedCert{cert}
			}
		}
	}
	if depth >= maxDepth {
		return nil
	}
	for _, a := range idx.bySubject[string(cert.RawIssuer)] {
		if mayIssue(a, depth, true) && signedBy(cert, a, budget) {
			return []*parsedCert{cert, a}
		}
	}
	for i, c := range pool {
		if !bytes.Equal(c.RawSubject, cert.RawIssuer) || !mayIssue(c, depth, false) || !signedBy(cert, c, budget) {
			continue
		}
		rest := make([]*parsedCert, 0, len(pool)-1)
		rest = append(rest, pool[:i]...)
		rest = append(rest, pool[i+1:]...)
		if up := reaches(c, depth+1, rest, idx, budget); up != nil {
			return append([]*parsedCert{cert}, up...)
		}
	}
	return nil
}

// verifyChain: the path from chain[0] to an anchor (chain[0] first), or why there is none.
func verifyChain(chain [][]byte, idx *anchors) ([]*parsedCert, error) {
	certs := make([]*parsedCert, 0, len(chain))
	for _, d := range chain {
		p, err := parseCert(d)
		if err != nil {
			return nil, fmt.Errorf("unreadable certificate (%v)", err)
		}
		certs = append(certs, p)
	}
	if len(certs) == 0 {
		return nil, errors.New("no certificate")
	}
	leaf := certs[0]
	if why := unfit(leaf); why != "" {
		return nil, fmt.Errorf("server certificate: %s", why)
	}
	if leaf.hasKeyUsage() && leaf.KeyUsage&(x509.KeyUsageDigitalSignature|x509.KeyUsageKeyEncipherment|x509.KeyUsageKeyAgreement) == 0 {
		return nil, errors.New("server certificate: key usage")
	}
	if leaf.ns != nil && *leaf.ns&nsSSLServer == 0 {
		return nil, errors.New("server certificate: Netscape cert type")
	}
	budget := maxSignatures
	path := reaches(leaf, 0, certs[1:], idx, &budget)
	if path == nil {
		return nil, errNoTrustedChain
	}
	return path, nil
}

// pemCerts: the DER certificates of a PEM text.
func pemCerts(text []byte) [][]byte {
	var out [][]byte
	for {
		var b *pem.Block
		b, text = pem.Decode(text)
		if b == nil {
			return out
		}
		if b.Type == "CERTIFICATE" {
			out = append(out, b.Bytes)
		}
	}
}

var (
	rootsOnce sync.Once
	rootIdx   *anchors
)

// defaultAnchors: the trusted roots built in (Mozilla's, as Go's x509roots bundle carries them).
func defaultAnchors() *anchors {
	rootsOnce.Do(func() {
		var ders [][]byte
		constraint := map[string]func([]*x509.Certificate) error{}
		for r := range bundle.Roots() {
			ders = append(ders, r.Certificate)
			if r.Constraint != nil {
				constraint[string(r.Certificate)] = r.Constraint
			}
		}
		rootIdx = indexAnchors(ders)
		rootIdx.constraint = constraint
	})
	return rootIdx
}

// verifyChainMain (the tests' check of verifyChain): stdin { chain: [base64
// DER], anchors: [base64 DER] (absent: the built-in roots) }; stdout
// { why: null | "<why not>", anchors: <how many count> }.
func verifyChainMain() int {
	var in struct {
		Chain   [][]byte  `json:"chain"`
		Anchors *[][]byte `json:"anchors"`
	}
	if err := json.NewDecoder(os.Stdin).Decode(&in); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 2
	}
	idx := defaultAnchors()
	if in.Anchors != nil {
		idx = indexAnchors(*in.Anchors)
	}
	out := map[string]any{"why": nil, "anchors": idx.n}
	if _, err := verifyChain(in.Chain, idx); err != nil {
		out["why"] = err.Error()
	}
	_ = json.NewEncoder(os.Stdout).Encode(out) // the caller reads no answer as a failed check
	return 0
}
