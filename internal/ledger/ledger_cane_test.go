package ledger

import (
	"testing"
)

// TestCaneGenesisHash 锁定 cane 域创世哈希（对齐 lightapp_witness.c:180 与 tools/t7_verify.py）
func TestCaneGenesisHash(t *testing.T) {
	got := CaneGenesisHash()
	want := "1d42e3f3c4aa8c92d5e1c0c8f54342a02e5ec1e1c6c56022bb1e063551edd509"
	if got != want {
		t.Fatalf("CaneGenesisHash = %s, want %s", got, want)
	}
}

// TestComputeCaneRecordHash 锁定 cane 设备侧哈希（与 tools/t7_verify.py 实证向量一致）
// 输入：prev=cane genesis, seq=1, ts_uptime_ms=1000, trust=1, payload=bytes(range(16))
func TestComputeCaneRecordHash(t *testing.T) {
	prev := CaneGenesisHash()
	payload := make([]byte, 16)
	for i := range payload {
		payload[i] = byte(i)
	}
	got := ComputeCaneRecordHash(prev, 1, 1000, 1, payload)
	want := "743d0546c62e49aeaea802182ddcfaa71af36719e9dc7fb36d3a083e6d0c0dee"
	if got != want {
		t.Fatalf("ComputeCaneRecordHash = %s, want %s", got, want)
	}
}

// TestComputeCaneRecordHash_DiffersFromBizflow 锁定 T7 断裂点 #1：
// 同样的逻辑记录，bizflow 域哈希（ComputeRecordHash）与 cane 域必不同。
func TestComputeCaneRecordHash_DiffersFromBizflow(t *testing.T) {
	prev := CaneGenesisHash()
	payload := make([]byte, 16)
	for i := range payload {
		payload[i] = byte(i)
	}
	caneHash := ComputeCaneRecordHash(prev, 1, 1000, 1, payload)

	// 用 bizflow 域（ComputeRecordHash）重算同一条：版本/ts_utc/归因段 + 1B trust
	bfHash := ComputeRecordHash(prev, 1, 1, 1000, 1700000000000, 1, CaneTxnSize,
		ImplBizflow, "", "", "", "", 0, "", "", "")
	if caneHash == bfHash {
		t.Fatalf("cane 与 bizflow 域哈希不应相等（T7 断裂点 #1）: %s", caneHash)
	}
}
