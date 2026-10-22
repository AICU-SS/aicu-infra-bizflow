package handler

import "testing"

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
