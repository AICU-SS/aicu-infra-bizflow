package ledger

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func TestVerifySignature_Pass(t *testing.T) {
	keyHex := "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	msg := "ledger-append:BF1:SEQ2"
	mac := hmac.New(sha256.New, mustDecode(t, keyHex))
	mac.Write([]byte(msg))
	sig := hex.EncodeToString(mac.Sum(nil))
	ok, err := VerifySignature(keyHex, msg, sig)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if !ok {
		t.Fatal("expected pass")
	}
}

func TestVerifySignature_Fail(t *testing.T) {
	keyHex := "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	msg := "ledger-append:BF1:SEQ2"
	ok, err := VerifySignature(keyHex, msg, "deadbeef")
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if ok {
		t.Fatal("expected fail for wrong sig")
	}
}

func TestVerifySignature_BadKey(t *testing.T) {
	if _, err := VerifySignature("zzzz", "msg", "sig"); err == nil {
		t.Fatal("expected error for bad pubkey hex")
	}
}

func mustDecode(t *testing.T, s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	return b
}
