package ledger

import "testing"

func sampleRecord(prevHash string, seq uint32) string {
	return ComputeRecordHash(
		prevHash,
		1,                       // version
		seq,                     // seq
		1000*uint64(seq),        // ts_uptime_ms
		1700000000000+int64(seq), // ts_utc
		1,                       // clock_trust in-window
		0,                       // len (不参与判定)
		ImplBizflow,             // impl_id
		"v0.1",                  // impl_build_tag
		"",                      // config_hash
		"BF-0001",               // biz_flow_id
		"cr-001",                // client_req_id
		1000,                    // amount_fen
		"wechat",                // pay_type
		"PAID",                  // flow_state
		"SUCCESS",               // txn_result
	)
}

func TestComputeRecordHash_Deterministic(t *testing.T) {
	a := sampleRecord("", 1)
	b := sampleRecord("", 1)
	if a != b {
		t.Fatalf("hash not deterministic: %s != %s", a, b)
	}
	if len(a) != 64 {
		t.Fatalf("sha256 hex length = %d, want 64", len(a))
	}
}

func TestComputeRecordHash_ChainLinks(t *testing.T) {
	genesis := sampleRecord("", 1)          // 首条：prev_hash 创世空
	r2 := sampleRecord(genesis, 2)           // 第二条：prev = 第一条 hash
	r2Again := sampleRecord(genesis, 2)
	if r2 != r2Again {
		t.Fatal("same prev+seq must produce same hash")
	}
	// 改变 prev 必须改变 hash（链式依赖）
	r2Broken := sampleRecord("deadbeef", 2)
	if r2Broken == r2 {
		t.Fatal("changing prev_hash must change hash")
	}
	_ = r2
}

func TestVerifyContinuity_OK(t *testing.T) {
	genesis := sampleRecord("", 1)
	r2 := sampleRecord(genesis, 2)
	if err := VerifyContinuity(r2, genesis, genesis, 2, 1); err != nil {
		t.Fatalf("valid chain rejected: %v", err)
	}
}

func TestVerifyContinuity_Broken(t *testing.T) {
	genesis := sampleRecord("", 1)
	r2 := sampleRecord(genesis, 2)
	// prev_hash 不符链尾
	if err := VerifyContinuity(r2, "wrong", genesis, 2, 1); err == nil {
		t.Fatal("expected break on prev_hash mismatch")
	}
	// seq 不连续
	if err := VerifyContinuity(r2, genesis, genesis, 3, 1); err == nil {
		t.Fatal("expected break on seq gap")
	}
	// 空 hash
	if err := VerifyContinuity("", genesis, genesis, 2, 1); err == nil {
		t.Fatal("expected break on empty hash")
	}
}

func TestGenesisHash(t *testing.T) {
	a := GenesisHash("DEV_001")
	b := GenesisHash("DEV_001")
	if a != b {
		t.Fatal("genesis hash not deterministic")
	}
	if GenesisHash("DEV_001") == GenesisHash("DEV_002") {
		t.Fatal("different device must yield different genesis")
	}
	if len(a) != 64 {
		t.Fatalf("genesis length = %d, want 64", len(a))
	}
}
