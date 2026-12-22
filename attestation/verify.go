package main

import (
	"crypto/rand"
	"crypto/rsa"

	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"fmt"
	"github.com/google/go-attestation/attest"

	"os"
	"path/filepath"
)

var rejected = errors.New("unverified platform")

// Critical directoryName in TPM SAN represents manufacturer, model and version.
// Go's x509 parser does not consume this SAN form. Reject all other unknown fields.
func tpmName(cert *x509.Certificate) bool {
	for _, ext := range cert.Extensions {
		if ext.Id.String() != "2.5.29.17" {
			continue
		}
		var names []asn1.RawValue
		if rest, e := asn1.Unmarshal(ext.Value, &names); e != nil || len(rest) != 0 || len(names) != 1 || names[0].Class != 2 || names[0].Tag != 4 {
			return false
		}
		var fields pkix.RDNSequence
		if rest, e := asn1.Unmarshal(names[0].Bytes, &fields); e != nil || len(rest) != 0 {
			return false
		}
		got := map[string]bool{}
		for _, set := range fields {
			for _, field := range set {
				if v, ok := field.Value.(string); ok && len(v) > 0 {
					got[field.Type.String()] = true
				}
			}
		}
		return got["2.23.133.2.1"] && got["2.23.133.2.2"] && got["2.23.133.2.3"]
	}
	return false
}
func trustedKey(o offer, dir string) (*rsa.PublicKey, error) {
	c, e := x509.ParseCertificate(o.Cert)
	if e != nil || c.IsCA || c.KeyUsage&x509.KeyUsageKeyEncipherment == 0 || !tpmName(c) || len(o.Chain) > 12 {
		return nil, rejected
	}
	pub, ok := c.PublicKey.(*rsa.PublicKey)
	if !ok || pub.N.BitLen() != 2048 || pub.E != 65537 {
		return nil, rejected
	}
	ek := false
	for _, oid := range c.UnknownExtKeyUsage {
		if oid.String() == "2.23.133.8.1" {
			ek = true
		}
	}
	if !ek {
		return nil, rejected
	}
	for _, oid := range c.UnhandledCriticalExtensions {
		if oid.String() != "2.5.29.17" {
			return nil, rejected
		}
	}
	c.UnhandledCriticalExtensions = nil
	roots, inter := x509.NewCertPool(), x509.NewCertPool()
	for name, pool := range map[string]*x509.CertPool{"roots": roots, "issuing": inter} {
		b, err := os.ReadFile(filepath.Join(dir, name+".pem"))
		if err != nil || !pool.AppendCertsFromPEM(b) {
			return nil, rejected
		}
	}
	// Clients can supply intermediate certificates only. Never trust web PKI.
	for _, b := range o.Chain {
		if len(b) > 8192 {
			return nil, rejected
		}
		x, err := x509.ParseCertificate(b)
		if err != nil || !x.IsCA {
			return nil, rejected
		}
		inter.AddCert(x)
	}
	_, e = c.Verify(x509.VerifyOptions{Roots: roots, Intermediates: inter, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
	if e != nil {
		return nil, e
	}
	return pub, nil
}

func verify(dir string) error {
	var o offer
	if read(&o) != nil || o.AK.UseTCSDActivationFormat {
		return rejected
	}
	k, e := trustedKey(o, dir)
	if e != nil {
		return fmt.Errorf("trust: %w", e)
	}
	p := attest.ActivationParameters{EK: k, AK: o.AK}
	if e = p.CheckAKParameters(); e != nil {
		return fmt.Errorf("activation: %w", e)
	}
	cred, secret, e := attest.GenerateEkChallenge(k)
	if e != nil {
		return e
	}
	ak, e := attest.ParseAKPublic(o.AK.Public)
	if e != nil {
		return rejected
	}
	nonce := make([]byte, 32)
	if _, e = rand.Read(nonce); e != nil {
		return e
	}
	if write(challenge{*cred, nonce}) != nil {
		return rejected
	}
	var a answer
	if read(&a) != nil || attest.VerifySolvedDecryptionEkChallenge(o.AK.Public, &a.Activation, *secret) != nil || len(a.PCR) != 32 {
		return rejected
	}
	pcrs := pcr7(a.PCR)
	if err := ak.VerifyAll([]attest.Quote{a.Quote}, pcrs, nonce); err != nil || !pcrs[0].QuoteVerified() {
		return rejected
	}
	return write(verdict{true, secureBoot(a.Events, pcrs)})
}

// Used only by the offline packager with Microsoft's signed and pinned CAB.
func bundle(base, out string) error {
	var roots, issuing []byte
	for _, vendor := range []string{"Intel", "AMD", "Infineon", "STMicro", "Nuvoton", "Atmel", "NationZ", "QC"} {
		for _, sub := range []string{"RootCA", "IntermediateCA"} {
			paths, _ := filepath.Glob(filepath.Join(base, vendor, sub, "*"))
			for _, f := range paths {
				b, e := os.ReadFile(f)
				if e != nil {
					continue
				}
				if block, _ := pem.Decode(b); block != nil {
					b = block.Bytes
				}
				c, e := x509.ParseCertificate(b)
				if e != nil || !c.IsCA || c.KeyUsage&x509.KeyUsageCertSign == 0 {
					continue
				}
				dst := &issuing
				if sub == "RootCA" && c.CheckSignatureFrom(c) == nil {
					dst = &roots
				}
				*dst = append(*dst, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: c.Raw})...)
			}
		}
	}
	if len(roots) == 0 || len(issuing) == 0 {
		return rejected
	}
	if e := os.WriteFile(filepath.Join(out, "roots.pem"), roots, 0644); e != nil {
		return e
	}
	return os.WriteFile(filepath.Join(out, "issuing.pem"), issuing, 0644)
}
func main() {
	var err error
	switch {
	case len(os.Args) == 2 && os.Args[1] == "client":
		err = collect()
	case len(os.Args) == 3 && os.Args[1] == "verify":
		err = verify(os.Args[2])
	case len(os.Args) == 4 && os.Args[1] == "bundle":
		err = bundle(os.Args[2], os.Args[3])
	default:
		err = rejected
	}
	if err != nil {
		if os.Getenv("OW_ATTEST_OFFLINE_TEST") == "1" {
			fmt.Fprintln(os.Stderr, err)
		}
		os.Exit(1)
	}
}
