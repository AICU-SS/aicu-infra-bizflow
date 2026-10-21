package mqtt

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
	"testing"
	"time"
)

const testSecret = "device-secret-abc"

// signOf 按约定 raw 串算 HMAC-SHA256 hex（镜像 signPayload，避免测试自证）
func signOf(p Payload, secret string) string {
	raw := strings.Join([]string{p.BizFlowID, p.ClientReqID, p.DeviceID, strconv.FormatInt(p.Ts, 10), p.Nonce}, "")
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(raw))
	return hex.EncodeToString(mac.Sum(nil))
}

func mkPayload(ts int64) Payload {
	return Payload{
		BizFlowID:   "BF20261022001",
		ClientReqID: "CR-1",
		DeviceID:    "DEV_A",
		Ts:          ts,
		Nonce:       "nonce-xyz",
	}
}

func TestVerify_OK(t *testing.T) {
	p := mkPayload(time.Now().Unix())
	p.Sign = signOf(p, testSecret)
	if err := Verify(p, testSecret); err != nil {
		t.Fatalf("want pass, got %v", err)
	}
}

func TestVerify_TamperedSign(t *testing.T) {
	p := mkPayload(time.Now().Unix())
	p.Sign = signOf(p, testSecret)
	p.Sign = "00" + p.Sign[2:] // 篡改签名
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("want error for tampered sign")
	}
}

func TestVerify_WrongSecret(t *testing.T) {
	p := mkPayload(time.Now().Unix())
	p.Sign = signOf(p, "other-secret") // 用错密钥签
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("want error for wrong secret")
	}
}

func TestVerify_EmptySign(t *testing.T) {
	p := mkPayload(time.Now().Unix())
	p.Sign = ""
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("want error for empty sign")
	}
}

func TestVerify_TsOutOfWindow(t *testing.T) {
	// 超出 ±300s 窗口（红线 #8：ts 时间窗防旧报文重放）
	old := time.Now().Add(-600 * time.Second).Unix()
	p := mkPayload(old)
	p.Sign = signOf(p, testSecret)
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("want error for ts out of window")
	}
}

func TestVerify_TsFutureOutOfWindow(t *testing.T) {
	future := time.Now().Add(600 * time.Second).Unix()
	p := mkPayload(future)
	p.Sign = signOf(p, testSecret)
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("want error for future ts out of window")
	}
}

func TestVerify_TsWithinWindowBoundaries(t *testing.T) {
	// 窗口内（±299s）应通过
	for _, d := range []time.Duration{-299 * time.Second, 299 * time.Second} {
		p := mkPayload(time.Now().Add(d).Unix())
		p.Sign = signOf(p, testSecret)
		if err := Verify(p, testSecret); err != nil {
			t.Fatalf("want pass at ts offset %v, got %v", d, err)
		}
	}
}

func TestVerify_TamperedSignedField(t *testing.T) {
	// 签名后篡改任一"入签字段" → 必须失败
	for name, mutate := range map[string]func(p *Payload){
		"biz_flow_id":   func(p *Payload) { p.BizFlowID = "BF_TAMPERED" },
		"client_req_id": func(p *Payload) { p.ClientReqID = "CR_TAMPERED" },
		"device_id":     func(p *Payload) { p.DeviceID = "DEV_TAMPERED" },
		"nonce":         func(p *Payload) { p.Nonce = "nonce_tampered" },
	} {
		p := mkPayload(time.Now().Unix())
		p.Sign = signOf(p, testSecret)
		mutate(&p)
		if err := Verify(p, testSecret); err == nil {
			t.Fatalf("want error after tampering %s", name)
		}
	}
}

func TestVerify_DataNotSigned(t *testing.T) {
	// 记录语义：Data 字段不进签名域（signPayload 仅含 biz_flow_id/client_req_id/device_id/ts/nonce）
	p := mkPayload(time.Now().Unix())
	p.Sign = signOf(p, testSecret)
	p.Data = map[string]any{"amount_fen": 999}
	if err := Verify(p, testSecret); err != nil {
		t.Fatalf("Data 不入签名域，改动不应影响验签：%v", err)
	}
}
