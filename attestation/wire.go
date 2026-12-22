package main

import (
	"bufio"
	"bytes"
	"crypto"
	"encoding/binary"
	"encoding/json"
	"errors"
	"github.com/google/go-attestation/attest"
	"os"
)

// One verifier process belongs to one authenticated connection and a single attempt.
// No raw event log, session token, username or persistent device record is needed.
type offer struct {
	Cert  []byte
	Chain [][]byte
	AK    attest.AttestationParameters
}
type challenge struct {
	Credential attest.DecryptionEkChallenge
	Nonce      []byte
}
type record struct {
	Type         uint32
	Digest, Data []byte
}
type answer struct {
	Activation attest.CertificationParameters
	Quote      attest.Quote
	PCR        []byte
	Events     []record
}
type verdict struct{ TPM2, SecureBoot bool }

var input = bufio.NewScanner(os.Stdin)

func init() { input.Buffer(make([]byte, 4096), 256*1024) }
func read(v any) error {
	if !input.Scan() || len(input.Bytes()) > 252*1024 {
		return errors.New("invalid input")
	}
	return json.Unmarshal(input.Bytes(), v)
}
func write(v any) error { return json.NewEncoder(os.Stdout).Encode(v) }
func pcr7(digest []byte) []attest.PCR {
	return []attest.PCR{{Index: 7, DigestAlg: crypto.SHA256, Digest: digest}}
}

// Re-encode just PCR 7 as a single-bank TCG EFI log. The server replays these
// events against the actual quoted digest before interpreting any UEFI setting.
func secureBoot(events []record, pcrs []attest.PCR) bool {
	if len(events) == 0 || len(events) > 128 || len(pcrs) != 1 || !pcrs[0].QuoteVerified() {
		return false
	}
	var log bytes.Buffer
	put := func(x any) { binary.Write(&log, binary.LittleEndian, x) }
	put(uint32(0))
	put(uint32(3))
	put([20]byte{})
	put(uint32(33))
	log.WriteString("Spec ID Event03\x00")
	put(uint32(0))
	put([4]byte{0, 2, 0, 2})
	put(uint32(1))
	put(uint16(11))
	put(uint16(32))
	put(uint8(0))
	for _, v := range events {
		if len(v.Digest) != 32 || len(v.Data) > 128*1024 {
			return false
		}
		put(uint32(7))
		put(v.Type)
		put(uint32(1))
		put(uint16(11))
		log.Write(v.Digest)
		put(uint32(len(v.Data)))
		log.Write(v.Data)
	}
	l, e := attest.ParseEventLog(log.Bytes())
	if e != nil {
		return false
	}
	verified, e := l.Verify(pcrs)
	if e != nil || len(verified) != len(events) {
		return false
	}
	// Some legacy UEFI signature databases contain negative serial numbers.
	// Isolate compatibility to already measured firmware data after EK validation.
	os.Setenv("GODEBUG", "x509negativeserial=1")
	defer os.Unsetenv("GODEBUG")
	sb, e := attest.ParseSecurebootState(verified)
	return e == nil && sb.Enabled
}
