package service

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"testing"

	"bizflow/internal/ledger"
)

// mkCanePayload 构造一条合法的 cane_txn_t（16B，BE），对齐 lightapp.h:381
func mkCanePayload(t *testing.T, bizType, payType, result uint8, amountFen, reqID uint32) []byte {
	t.Helper()
	p := make([]byte, ledger.CaneTxnSize)
	binary.BigEndian.PutUint16(p[0:], 0x5443) // magic "TC"
	p[2] = bizType
	p[3] = payType
	p[4] = result
	p[5] = 0 // rsv
	binary.BigEndian.PutUint32(p[6:], amountFen)
	binary.BigEndian.PutUint16(p[10:], 0) // err_code
	binary.BigEndian.PutUint32(p[12:], reqID)
	return p
}

func mkCaneIngest(seq uint32, prevHash string, tsUptimeMs uint64, trust uint8, payload []byte) IngestRecord {
	h := ledger.ComputeCaneRecordHash(prevHash, seq, tsUptimeMs, uint32(trust), payload)
	return IngestRecord{
		Origin:      "cane",
		Seq:         seq,
		TsUptimeMs:  tsUptimeMs,
		ClockTrust:  trust,
		PrevHash:    prevHash,
		Hash:        h,
		PayloadHex:  hex.EncodeToString(payload),
	}
}

// TestIngestCane_GenesisThenChain 路线 A：cane 真机记录首条（cane genesis）+ 续链，全链路摄入成功
func TestIngestCane_GenesisThenChain(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	const dev = "DEV_CANE"

	genesis := ledger.CaneGenesisHash()
	p1 := mkCanePayload(t, 1, 1, 0, 500, 12345)
	r1 := mkCaneIngest(1, genesis, 1000, 1, p1)
	if err := svc.IngestCane(context.Background(), r1, dev); err != nil {
		t.Fatalf("ingest cane rec1: %v", err)
	}

	// 第二条：prev = 第一条的 cane 哈希
	r2 := mkCaneIngest(2, r1.Hash, 2000, 1, mkCanePayload(t, 1, 1, 2, 0, 999))
	if err := svc.IngestCane(context.Background(), r2, dev); err != nil {
		t.Fatalf("ingest cane rec2: %v", err)
	}

	// 锚点 seq=2，尾值 = rec2 的 cane 哈希
	if a, _ := s.GetAnchor(context.Background(), dev); a == nil || a.ChainTailSeq != 2 {
		t.Fatalf("want anchor seq 2")
	}
	// 首条业务字段映射正确
	recs, _ := s.RangeByDevice(context.Background(), dev, 1, 1)
	if len(recs) != 1 {
		t.Fatalf("want 1 record, got %d", len(recs))
	}
	rec := recs[0]
	if rec.BizFlowID != "DEV_CANE-1" {
		t.Fatalf("biz_flow_id = %q, want DEV_CANE-1", rec.BizFlowID)
	}
	if rec.ClientReqID != "12345" {
		t.Fatalf("client_req_id = %q, want 12345", rec.ClientReqID)
	}
	if rec.AmountFen != 500 {
		t.Fatalf("amount_fen = %d, want 500", rec.AmountFen)
	}
	if rec.TxnResult != "success" || rec.FlowState != "paid" {
		t.Fatalf("txn_result/flow_state = %q/%q, want success/paid", rec.TxnResult, rec.FlowState)
	}
	if rec.PayType != "nfc_tap" {
		t.Fatalf("pay_type = %q, want nfc_tap", rec.PayType)
	}
	if rec.ImplID != ledger.ImplCaneCloud {
		t.Fatalf("impl_id = %d, want %d (cane cloud)", rec.ImplID, ledger.ImplCaneCloud)
	}
	// 第二条 UNKNOWN 映射
	recs2, _ := s.RangeByDevice(context.Background(), dev, 2, 2)
	if recs2[0].TxnResult != "unknown" || recs2[0].FlowState != "pending_unknown" {
		t.Fatalf("rec2 txn/flow = %q/%q, want unknown/pending_unknown", recs2[0].TxnResult, recs2[0].FlowState)
	}
	if len(s.orders) != 0 {
		t.Fatalf("want 0 work orders, got %d", len(s.orders))
	}
}

// TestIngestCane_CaneGenesisSeed 路线 A 关键：首条 cane 记录 prev_hash 必须等于 cane genesis，
// 不能用 bizflow 的 GenesisHash(deviceID)（T7 断裂点 #2）
func TestIngestCane_CaneGenesisSeed(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	// 用 bizflow genesis 当 prev → 必断链（因为锚点空时尾值应为 cane genesis）
	bad := mkCaneIngest(1, ledger.GenesisHash("DEV_CANE"), 1000, 1, mkCanePayload(t, 1, 1, 0, 1, 1))
	if err := svc.IngestCane(context.Background(), bad, "DEV_CANE"); err == nil {
		t.Fatal("want ErrLedgerBroken：cane 首条 prev 用 bizflow genesis 应断链")
	}
}

// TestIngestCane_TamperedHash cane 自洽校验：篡改上送 hash → 断链+工单
func TestIngestCane_TamperedHash(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	r := mkCaneIngest(1, ledger.CaneGenesisHash(), 1000, 1, mkCanePayload(t, 1, 1, 0, 1, 1))
	r.Hash = "00" // 篡改
	if err := svc.IngestCane(context.Background(), r, "DEV_CANE"); err == nil {
		t.Fatal("want ErrLedgerBroken for tampered cane hash")
	} else if err != ErrLedgerBroken {
		t.Fatalf("want ErrLedgerBroken, got %v", err)
	}
	if len(s.orders) != 1 || s.orders[0].OrderType != "abnormal_ledger" {
		t.Fatalf("want 1 abnormal_ledger work order")
	}
}

// TestIngestCane_MalformedPayload payload 非 16B / 解码失败 → 断链（malformed）
func TestIngestCane_MalformedPayload(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	r := mkCaneIngest(1, ledger.CaneGenesisHash(), 1000, 1, mkCanePayload(t, 1, 1, 0, 1, 1))
	r.PayloadHex = "abcd" // 2 字节，非 16B
	if err := svc.IngestCane(context.Background(), r, "DEV_CANE"); err == nil {
		t.Fatal("want ErrLedgerBroken for malformed payload")
	}
}

// TestIngestCane_BrokenChain 续链判定：seq 跳过 / prev 错 → 断链
func TestIngestCane_BrokenChain(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	// 先正常摄入首条
	genesis := ledger.CaneGenesisHash()
	r1 := mkCaneIngest(1, genesis, 1000, 1, mkCanePayload(t, 1, 1, 0, 1, 1))
	if err := svc.IngestCane(context.Background(), r1, "DEV_CANE"); err != nil {
		t.Fatalf("ingest rec1: %v", err)
	}
	// 第二条 seq=3（跳过 2）→ 断链
	r3 := mkCaneIngest(3, r1.Hash, 3000, 1, mkCanePayload(t, 1, 1, 0, 2, 2))
	if err := svc.IngestCane(context.Background(), r3, "DEV_CANE"); err == nil {
		t.Fatal("want ErrLedgerBroken for seq jump")
	}
}

// TestIngestCane_MagicGuard payload 非 cane_txn_t（magic 不符）→ 断链
func TestIngestCane_MagicGuard(t *testing.T) {
	s := newMockLedgerStore()
	svc := &LedgerIngestService{store: s}
	bad := make([]byte, ledger.CaneTxnSize) // 全 0，magic=0 不符
	r := mkCaneIngest(1, ledger.CaneGenesisHash(), 1000, 1, bad)
	if err := svc.IngestCane(context.Background(), r, "DEV_CANE"); err == nil {
		t.Fatal("want ErrLedgerBroken for bad magic")
	}
}
