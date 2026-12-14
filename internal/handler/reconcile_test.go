package handler

import (
	"errors"
	"testing"

	"gorm.io/gorm"
)

// TestHTTPNonceKey 锁定 nonce 去重键格式（T10 A1）。
// 前缀必须与 MQTT 侧 "mqtt:nonce:" 区分域——共键会令 HTTP 请求误杀 MQTT
// 消费（反之亦然）；deviceID/nonce 必须完整入键，否则跨设备共键误拒。
func TestHTTPNonceKey(t *testing.T) {
	got := httpNonceKey("DEV_MALL_001", "abc123")
	if want := "http:nonce:DEV_MALL_001:abc123"; got != want {
		t.Fatalf("key = %q, want %q", got, want)
	}
	// 同 nonce 不同设备必须不同键
	if httpNonceKey("DEV_A", "n") == httpNonceKey("DEV_B", "n") {
		t.Fatal("不同设备不得共键")
	}
	// 与 MQTT 侧前缀不共域
	const mqttPrefix = "mqtt:nonce:"
	if len(got) >= len(mqttPrefix) && got[:len(mqttPrefix)] == mqttPrefix {
		t.Fatalf("HTTP 侧键不得使用 MQTT 前缀: %q", got)
	}
}

// TestSecretLookupDecision H-01：密钥查询失败必须 fail-closed。
// 只有「明确未找到 + 显式开启草案豁免」才可跳过验签；
// DB 抖动、超时、连接断开一律不得跳过（OWASP ASVS V6/V8，NIST AC-6）。
func TestSecretLookupDecision(t *testing.T) {
	nf := gorm.ErrRecordNotFound

	cases := []struct {
		name        string
		err         error
		allowDraft  bool
		wantSkip    bool // true = 允许跳过验签
		wantFailCls bool // true = 必须 fail-closed（401/503）
	}{
		{"found key", nil, false, false, false},
		{"not found, draft disabled", nf, false, false, true},
		{"not found, draft enabled", nf, true, true, false},
		{"db unavailable", errors.New("dial tcp: connection refused"), false, false, true},
		{"db unavailable with draft enabled", errors.New("context deadline exceeded"), true, false, true},
		{"wrapped not found, draft disabled", errors.Join(nf), false, false, true},
		{"wrapped not found, draft enabled", errors.Join(nf), true, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := secretLookupDecision(tc.err, tc.allowDraft)
			if got.skip != tc.wantSkip {
				t.Fatalf("skip=%v, want %v", got.skip, tc.wantSkip)
			}
			if got.failClosed != tc.wantFailCls {
				t.Fatalf("failClosed=%v, want %v", got.failClosed, tc.wantFailCls)
			}
		})
	}
}

// TestRequireNonce H-02：nonce 空必须拒绝（防重放归零）。
func TestRequireNonce(t *testing.T) {
	cases := []struct {
		nonce      string
		dedupOn    bool
		wantReject bool
	}{
		{"valid-nonce", true, false},
		{"", true, true},    // 启用去重时空 nonce 必须拒
		{"", false, true},   // 未启用去重也不能放空 nonce 过签名域
		{"n", false, false}, // 无 Redis 场景保留非空 nonce 通过（草案兼容）
	}
	for _, tc := range cases {
		if got := nonceRejected(tc.nonce, tc.dedupOn); got != tc.wantReject {
			t.Fatalf("nonce=%q dedupOn=%v: reject=%v, want %v",
				tc.nonce, tc.dedupOn, got, tc.wantReject)
		}
	}
}
