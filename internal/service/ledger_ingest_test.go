package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"testing"

	"bizflow/internal/ledger"
)

// signHex 计算 HMAC-SHA256(keyHex, msg) 的 hex（测试用，对应占位验签算法）
func signHex(t *testing.T, keyHex, msg string) string {
	t.Helper()
	key, err := hex.DecodeString(keyHex)
	if err != nil {
		t.Fatalf("decode key: %v", err)
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(msg))
	return hex.EncodeToString(mac.Sum(nil))
}

func TestIngest_GenesisThenChain(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}

	genesis := ledger.GenesisHash("DEV_B")
	rec1 := mkLedgerRec("DEV_B", "BF1", "CR1", 1, genesis, 1)
	rec2 := mkLedgerRec("DEV_B", "BF2", "CR2", 2, rec1.Hash, 1)
	if err := svc.Ingest(context.Background(), rec1); err != nil {
		t.Fatalf("ingest rec1: %v", err)
	}
	if err := svc.Ingest(context.Background(), rec2); err != nil {
		t.Fatalf("ingest rec2: %v", err)
	}
	if a, _ := s.GetAnchor(context.Background(), "DEV_B"); a == nil || a.ChainTailSeq != 2 {
		t.Fatalf("want anchor seq 2")
	}
	if len(s.orders) != 0 {
		t.Fatalf("want 0 work orders, got %d", len(s.orders))
	}
}

func TestIngest_Broken(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	genesis := ledger.GenesisHash("DEV_B")
	rec1 := mkLedgerRec("DEV_B", "BF1", "CR1", 1, genesis, 1)
	if err := svc.Ingest(context.Background(), rec1); err != nil {
		t.Fatalf("ingest rec1: %v", err)
	}
	// 断链：seq=3 但 prev 故意错
	bad := mkLedgerRec("DEV_B", "BF3", "CR3", 3, "deadbeef", 1)
	if err := svc.Ingest(context.Background(), bad); err == nil {
		t.Fatal("want ErrLedgerBroken")
	} else if err != ErrLedgerBroken {
		t.Fatalf("want ErrLedgerBroken, got %v", err)
	}
	if len(s.orders) != 1 || s.orders[0].OrderType != "abnormal_ledger" {
		t.Fatalf("want 1 abnormal_ledger work order, got %d", len(s.orders))
	}
	// 回滚校验：失败摄入不得留下任何记录/锚点变更（mock 已建模 gorm 事务语义）
	if a, _ := s.GetAnchor(context.Background(), "DEV_B"); a == nil || a.ChainTailSeq != 1 {
		t.Fatalf("断链后锚点应仍为 seq 1，实际 %+v", a)
	}
	if len(s.records) != 1 {
		t.Fatalf("断链后 records 应仍为 1，实际 %d", len(s.records))
	}
}

func TestIngest_HashMismatch(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	genesis := ledger.GenesisHash("DEV_B")
	rec1 := mkLedgerRec("DEV_B", "BF1", "CR1", 1, genesis, 1)
	rec1.Hash = "00" // 篡改 hash，使其与字段算出的 hash 不符
	if err := svc.Ingest(context.Background(), rec1); err == nil {
		t.Fatal("want ErrLedgerBroken for hash mismatch")
	} else if err != ErrLedgerBroken {
		t.Fatalf("want ErrLedgerBroken, got %v", err)
	}
}

// TestToModel_ClockTrustWidthGuard T10-A3：bizflow 源 wire 升宽 uint32 后，
// 封套 1B 投影守卫——255 放行 / 256 拒载（不静默截断）。
func TestToModel_ClockTrustWidthGuard(t *testing.T) {
	base := IngestRecord{
		Seq: 1, ClockTrust: 255, BizFlowID: "BF_W", ClientReqID: "CR_W",
		PrevHash: ledger.GenesisHash("DEV_W"), Hash: "h",
	}
	m, err := base.ToModel("DEV_W")
	if err != nil {
		t.Fatalf("trust=255 应放行: %v", err)
	}
	if m.ClockTrust != 255 {
		t.Fatalf("trust=255 投影应为 255, got %d", m.ClockTrust)
	}
	base.ClockTrust = 256
	if _, err := base.ToModel("DEV_W"); err == nil {
		t.Fatal("trust=256 应拒载（封套 1B）")
	}
}
