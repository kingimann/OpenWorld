package main

import (
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"fmt"
	"github.com/google/go-attestation/attest"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
	"unsafe"
)

// Some Intel firmware stores the intermediate EICA chain separately.
// Supply only issuers of this EK, never add them as server trust anchors.
func issuers(leaf *x509.Certificate) [][]byte {
	k, e := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services\TPM\WMI\Endorsement\IntermediateCACertStore`, registry.READ)
	if e != nil {
		return nil
	}
	defer k.Close()
	st, e := windows.CertOpenStore(windows.CERT_STORE_PROV_REG, 0, 0, windows.CERT_STORE_READONLY_FLAG|windows.CERT_STORE_OPEN_EXISTING_FLAG, uintptr(k))
	if e != nil {
		return nil
	}
	defer windows.CertCloseStore(st, 0)
	var ctx *windows.CertContext
	var ca []*x509.Certificate
	for {
		ctx, e = windows.CertEnumCertificatesInStore(st, ctx)
		if e != nil || ctx == nil {
			break
		}
		if ctx.Length > 8192 {
			continue
		}
		der := append([]byte(nil), unsafe.Slice(ctx.EncodedCert, ctx.Length)...)
		if c, e := x509.ParseCertificate(der); e == nil && c.IsCA {
			ca = append(ca, c)
		}
	}
	var chain [][]byte
	for len(chain) < 12 {
		var next *x509.Certificate
		for _, c := range ca {
			if string(leaf.RawIssuer) == string(c.RawSubject) && leaf.CheckSignatureFrom(c) == nil {
				next = c
				break
			}
		}
		if next == nil || next == leaf {
			break
		}
		chain = append(chain, next.Raw)
		leaf = next
	}
	return chain
}

// PCP keeps named keys after Close. Remove only the random AK just created
// by this process. Names are never read from the command line or network.
func cleanup(name string) error {
	dll := windows.NewLazySystemDLL("ncrypt.dll")
	var prov, key uintptr
	p, _ := windows.UTF16PtrFromString("Microsoft Platform Crypto Provider")
	n, _ := windows.UTF16PtrFromString(name)
	rc, _, _ := dll.NewProc("NCryptOpenStorageProvider").Call(uintptr(unsafe.Pointer(&prov)), uintptr(unsafe.Pointer(p)), 0)
	if rc != 0 {
		return fmt.Errorf("cleanup provider %x", rc)
	}
	defer dll.NewProc("NCryptFreeObject").Call(prov)
	rc, _, _ = dll.NewProc("NCryptOpenKey").Call(prov, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(n)), 0, 0x40)
	if rc != 0 {
		return fmt.Errorf("cleanup key %x", rc)
	}
	rc, _, _ = dll.NewProc("NCryptDeleteKey").Call(key, 0)
	if rc != 0 {
		return fmt.Errorf("remove temporary AK %x", rc)
	}
	return nil
}
func collect() (err error) {
	t, e := attest.OpenTPM(nil)
	if e != nil {
		return e
	}
	defer t.Close()
	keys, e := t.EKCertificates()
	if e != nil {
		return e
	}
	var cert *x509.Certificate
	for _, k := range keys {
		if k.Certificate != nil && k.Certificate.PublicKeyAlgorithm == x509.RSA {
			cert = k.Certificate
			break
		}
	}
	if cert == nil {
		return rejected
	}
	id := make([]byte, 16)
	if _, e = rand.Read(id); e != nil {
		return e
	}
	name := "OpenWorld-Session-" + hex.EncodeToString(id)
	ak, e := t.NewAK(&attest.AKConfig{Name: name})
	if e != nil {
		return e
	}
	defer func() {
		ak.Close(t)
		if e := cleanup(name); e != nil {
			err = e
		}
	}()
	if e = write(offer{cert.Raw, issuers(cert), ak.AttestationParameters()}); e != nil {
		return e
	}
	var c challenge
	if read(&c) != nil || len(c.Nonce) != 32 || len(c.Credential.Duplicate) > 1024 || len(c.Credential.InSymSeed) > 1024 {
		return rejected
	}
	proof, e := ak.CertifyWithDecryptionEk(t, &attest.EK{Public: cert.PublicKey, Certificate: cert}, c.Credential)
	if e != nil {
		return e
	}
	q, e := ak.QuotePCRs(t, c.Nonce, attest.HashSHA256, []int{7})
	if e != nil {
		return e
	}
	pcrs, e := t.PCRs(attest.HashSHA256)
	if e != nil {
		return e
	}
	a := answer{Activation: *proof, Quote: *q}
	for _, v := range pcrs {
		if v.Index == 7 {
			a.PCR = v.Digest
		}
	}
	if len(a.PCR) != 32 {
		return rejected
	}
	if b, e := t.MeasurementLog(); e == nil {
		if log, e := attest.ParseEventLog(b); e == nil {
			if events, e := log.Verify(pcr7(a.PCR)); e == nil {
				for _, v := range events {
					if v.Index == 7 {
						a.Events = append(a.Events, record{uint32(v.Type), v.Digest, v.Data})
					}
				}
			}
		}
	}
	return write(a)
}
