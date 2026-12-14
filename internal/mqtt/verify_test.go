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

// signWithDigest 镜像修复后的签名域：旧五字段 + "|rec=" + records 摘要。
// 独立于实现计算，避免"实现与测试同时错"的自证。
func signWithDigest(p Payload, digest, secret string) string {
	raw := strings.Join([]string{p.BizFlowID, p.ClientReqID, p.DeviceID, strconv.FormatInt(p.Ts, 10), p.Nonce}, "")
	if digest != "" {
		raw += "|rec=" + digest
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(raw))
	return hex.EncodeToString(mac.Sum(nil))
}

// TestVerify_RecordsDigestBinding H-03（P0 三件套之一）：
// records 摘要进签名域才防"验签只覆盖信封、批量载荷可被中间人替换"。
func TestVerify_RecordsDigestBinding(t *testing.T) {
	const digest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" // 64 hex

	// ① 带摘要请求 + 旧签名（不含摘要）→ 必须拒
	p := mkPayload(time.Now().Unix())
	p.RecordsDigest = digest
	p.Sign = signOf(p, testSecret)
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("H-03: 带摘要请求用旧签名（签名域不含摘要）必须通过失败")
	}

	// ② 带摘要 + 正确签名 → 通过
	p.Sign = signWithDigest(p, digest, testSecret)
	if err := Verify(p, testSecret); err != nil {
		t.Fatalf("H-03: 含正确摘要签名应通过: %v", err)
	}

	// ③ 摘要被替换（载荷篡改）→ 必须拒
	p.RecordsDigest = "b" + digest[1:]
	if err := Verify(p, testSecret); err == nil {
		t.Fatal("H-03: 摘要被替换后必须拒签")
	}

	// ④ 声称无摘要但签名含摘要 → 必须拒（防绕过签名域）
	p2 := mkPayload(time.Now().Unix())
	p2.Sign = signWithDigest(p2, digest, testSecret)
	if err := Verify(p2, testSecret); err == nil {
		t.Fatal("H-03: 签名含摘要但请求不带摘要字段必须拒")
	}
}

// TestVerify_LegacyBackwardCompatible：MQTT 真机签名格式不动——不带摘要的
// 旧格式签名必须继续通过，否则真机早餐机/手杖全部退回草案外。
func TestVerify_LegacyBackwardCompatible(t *testing.T) {
	p := mkPayload(time.Now().Unix())
	p.Sign = signOf(p, testSecret)
	if err := Verify(p, testSecret); err != nil {
		t.Fatalf("旧格式签名必须兼容: %v", err)
	}
}
