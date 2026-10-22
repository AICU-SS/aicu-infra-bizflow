package service

import (
	"context"
	"sort"
	"testing"

	"gorm.io/gorm"

	"bizflow/internal/ledger"
	"bizflow/internal/model"
)

// ---------- 内存 mock（同包测试用） ----------

type mockLedgerStore struct {
	anchors  map[string]*model.DeviceLedgerAnchor
	records  map[string]*model.LedgerRecord   // biz_flow_id -> rec
	byClient map[string]*model.LedgerRecord   // client_req_id|device_id -> rec
	bySeq    map[string][]*model.LedgerRecord // device_id -> recs (sorted)
	keys     map[int32]*model.CaneVerifyKey
	orders   []*model.WorkOrder
}

func newMockLedgerStore() *mockLedgerStore {
	return &mockLedgerStore{
		anchors:  map[string]*model.DeviceLedgerAnchor{},
		records:  map[string]*model.LedgerRecord{},
		byClient: map[string]*model.LedgerRecord{},
		bySeq:    map[string][]*model.LedgerRecord{},
		keys:     map[int32]*model.CaneVerifyKey{},
	}
}

func (m *mockLedgerStore) GetAnchor(_ context.Context, deviceID string) (*model.DeviceLedgerAnchor, error) {
	return m.anchors[deviceID], nil
}
func (m *mockLedgerStore) CreateRecord(_ context.Context, rec *model.LedgerRecord) error {
	m.records[rec.BizFlowID] = rec
	m.byClient[rec.ClientReqID+"|"+rec.DeviceID] = rec
	m.bySeq[rec.DeviceID] = append(m.bySeq[rec.DeviceID], rec)
	sort.Slice(m.bySeq[rec.DeviceID], func(i, j int) bool {
		return m.bySeq[rec.DeviceID][i].Seq < m.bySeq[rec.DeviceID][j].Seq
	})
	return nil
}
func (m *mockLedgerStore) UpsertAnchor(_ context.Context, a *model.DeviceLedgerAnchor) error {
	c := *a
	m.anchors[a.DeviceID] = &c
	return nil
}
func (m *mockLedgerStore) GetByBizFlowID(_ context.Context, bizFlowID string) (*model.LedgerRecord, error) {
	if r, ok := m.records[bizFlowID]; ok {
		return r, nil
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockLedgerStore) GetByClientReq(_ context.Context, clientReqID, deviceID string) (*model.LedgerRecord, error) {
	if r, ok := m.byClient[clientReqID+"|"+deviceID]; ok {
		return r, nil
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockLedgerStore) RangeByDevice(_ context.Context, deviceID string, fromSeq, toSeq uint32) ([]model.LedgerRecord, error) {
	var out []model.LedgerRecord
	for _, r := range m.bySeq[deviceID] {
		if r.Seq >= fromSeq && r.Seq <= toSeq {
			out = append(out, *r)
		}
	}
	return out, nil
}
func (m *mockLedgerStore) GetVerifyKey(_ context.Context, idx int32) (*model.CaneVerifyKey, error) {
	if k, ok := m.keys[idx]; ok {
		return k, nil
	}
	return nil, gorm.ErrRecordNotFound
}
func (m *mockLedgerStore) CreateWorkOrder(_ context.Context, wo *model.WorkOrder) error {
	w := *wo
	m.orders = append(m.orders, &w)
	return nil
}
func (m *mockLedgerStore) IngestAtomic(_ context.Context, rec model.LedgerRecord, origin string) error {
	// 模拟 gorm 事务语义：进入事务时快照，事务函数返回错误则整体回滚——
	// **包括事务内已经写入的工单**。T12 在真 PG 上发现的 bug 正是"异常工单写在
	// 主事务内、随 ErrLedgerBroken 的回滚一起丢失"；mock 若不建模回滚语义，
	// 这类缺陷在单测层完全不可见（旧 mock 即如此，故长期带病通过）。
	snap := m.snapshot()
	broken := func(reason string) error {
		m.restore(snap) // 主事务回滚：事务内的写入全部作废
		// 生产实现在回滚之后用独立事务补写异常工单（ledger_repo.go: writeBrokenWorkOrder），
		// 因此工单在回滚后仍然落库——这里如实建模该顺序。
		m.orders = append(m.orders, brokenWO(rec, reason))
		return ErrLedgerBroken
	}

	if origin != "cane" {
		computed := ledger.ComputeRecordHash(
			rec.PrevHash, rec.Version, rec.Seq, rec.TsUptimeMs, rec.TsUtc,
			rec.ClockTrust, rec.Len, rec.ImplID, rec.ImplBuildTag, rec.ConfigHash,
			rec.BizFlowID, rec.ClientReqID, rec.AmountFen, rec.PayType, rec.FlowState, rec.TxnResult,
		)
		if computed != rec.Hash {
			return broken("hash mismatch")
		}
	}
	var tailHash string
	var tailSeq uint32
	if a, ok := m.anchors[rec.DeviceID]; ok {
		tailHash = a.ChainTailHash
		tailSeq = a.ChainTailSeq
	} else {
		if origin == "cane" {
			tailHash = ledger.CaneGenesisHash()
		} else {
			tailHash = ledger.GenesisHash(rec.DeviceID)
		}
	}
	if err := ledger.VerifyContinuity(rec.Hash, rec.PrevHash, tailHash, rec.Seq, tailSeq); err != nil {
		return broken(err.Error())
	}
	cp := rec
	_ = m.CreateRecord(context.Background(), &cp)
	_ = m.UpsertAnchor(context.Background(), &model.DeviceLedgerAnchor{
		DeviceID: rec.DeviceID, ChainTailHash: rec.Hash, ChainTailSeq: rec.Seq,
	})
	return nil
}

// mockSnapshot mockLedgerStore 的可还原快照（浅拷贝足够：实现从不透过指针改值）
type mockSnapshot struct {
	anchors  map[string]*model.DeviceLedgerAnchor
	records  map[string]*model.LedgerRecord
	byClient map[string]*model.LedgerRecord
	bySeq    map[string][]*model.LedgerRecord
	keys     map[int32]*model.CaneVerifyKey
	orders   []*model.WorkOrder
}

func (m *mockLedgerStore) snapshot() mockSnapshot {
	cloneAnchors := make(map[string]*model.DeviceLedgerAnchor, len(m.anchors))
	for k, v := range m.anchors {
		cloneAnchors[k] = v
	}
	cloneRecords := make(map[string]*model.LedgerRecord, len(m.records))
	for k, v := range m.records {
		cloneRecords[k] = v
	}
	cloneByClient := make(map[string]*model.LedgerRecord, len(m.byClient))
	for k, v := range m.byClient {
		cloneByClient[k] = v
	}
	cloneKeys := make(map[int32]*model.CaneVerifyKey, len(m.keys))
	for k, v := range m.keys {
		cloneKeys[k] = v
	}
	bySeq := make(map[string][]*model.LedgerRecord, len(m.bySeq))
	for k, v := range m.bySeq {
		bySeq[k] = append([]*model.LedgerRecord(nil), v...)
	}
	return mockSnapshot{
		anchors:  cloneAnchors,
		records:  cloneRecords,
		byClient: cloneByClient,
		bySeq:    bySeq,
		keys:     cloneKeys,
		orders:   append([]*model.WorkOrder(nil), m.orders...),
	}
}

func (m *mockLedgerStore) restore(s mockSnapshot) {
	m.anchors = s.anchors
	m.records = s.records
	m.byClient = s.byClient
	m.bySeq = s.bySeq
	m.keys = s.keys
	m.orders = s.orders
}

type mockFlowStore struct {
	flows map[string]*model.TraceFlow
}

func newMockFlowStore() *mockFlowStore { return &mockFlowStore{flows: map[string]*model.TraceFlow{}} }
func (m *mockFlowStore) GetByBizFlowID(_ context.Context, bizFlowID string) (*model.TraceFlow, error) {
	if tf, ok := m.flows[bizFlowID]; ok {
		return tf, nil
	}
	return nil, gorm.ErrRecordNotFound
}

// ---------- helper：构造合法记录（自动算 hash） ----------

func mkLedgerRec(deviceID, bizFlowID, clientReqID string, seq uint32, prevHash string, clockTrust uint8) model.LedgerRecord {
	r := model.LedgerRecord{
		DeviceID: deviceID, BizFlowID: bizFlowID, ClientReqID: clientReqID,
		Seq: seq, Version: 1, TsUptimeMs: uint64(seq) * 1000, ClockTrust: clockTrust,
		PrevHash: prevHash, ImplID: 2, AmountFen: 1000, PayType: "wechat", FlowState: "paid", TxnResult: "ok",
	}
	r.Hash = ledger.ComputeRecordHash(r.PrevHash, r.Version, r.Seq, r.TsUptimeMs, r.TsUtc, r.ClockTrust, r.Len, r.ImplID, r.ImplBuildTag, r.ConfigHash, r.BizFlowID, r.ClientReqID, r.AmountFen, r.PayType, r.FlowState, r.TxnResult)
	return r
}

// seedChain 预置两笔连续记录（交易1 seq1, 交易2 seq2），返回 mock store
func seedChain() *mockLedgerStore {
	s := newMockLedgerStore()
	genesis := ledger.GenesisHash("DEV_A")
	rec1 := mkLedgerRec("DEV_A", "BF1", "CR1", 1, genesis, 1)
	rec2 := mkLedgerRec("DEV_A", "BF2", "CR2", 2, rec1.Hash, 1)
	_ = s.CreateRecord(context.Background(), &rec1)
	_ = s.CreateRecord(context.Background(), &rec2)
	return s // 模拟已摄入；锚点由 reconcile 从创世起回溯
}

// ---------- reconcile 三类结论测试 ----------

func TestReconcile_Confirmed(t *testing.T) {
	s := seedChain()
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: traceFlowDone}
	svc := &ReconcileService{store: s, flow: f}

	resp, err := svc.Query(context.Background(), ReconcileReq{DeviceID: "DEV_A", BizFlowID: "BF2"})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictConfirmed {
		t.Fatalf("want CONFIRMED, got %s (proof=%+v)", resp.Verdict, resp.Proof)
	}
	if len(resp.Proof.HashChain) != 2 {
		t.Fatalf("want hash_chain len 2, got %d", len(resp.Proof.HashChain))
	}
}

func TestReconcile_Absent_NoRecord(t *testing.T) {
	s := seedChain()
	f := newMockFlowStore()
	svc := &ReconcileService{store: s, flow: f}

	resp, err := svc.Query(context.Background(), ReconcileReq{DeviceID: "DEV_A", BizFlowID: "BF_MISSING"})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictAbsent {
		t.Fatalf("want ABSENT, got %s", resp.Verdict)
	}
}

func TestReconcile_Pending_NotComplete(t *testing.T) {
	s := seedChain()
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: "paid"} // 未到 done
	svc := &ReconcileService{store: s, flow: f}

	resp, err := svc.Query(context.Background(), ReconcileReq{DeviceID: "DEV_A", BizFlowID: "BF2"})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictPending {
		t.Fatalf("want PENDING (not complete), got %s", resp.Verdict)
	}
}

func TestReconcile_Pending_Stale(t *testing.T) {
	s := seedChain()
	// 把 seq2 记录改为 stale（clock_trust=0）
	r := s.records["BF2"]
	r.ClockTrust = 0
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: traceFlowDone}
	svc := &ReconcileService{store: s, flow: f}

	resp, err := svc.Query(context.Background(), ReconcileReq{DeviceID: "DEV_A", BizFlowID: "BF2"})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictPending {
		t.Fatalf("want PENDING (stale), got %s", resp.Verdict)
	}
	if len(resp.Proof.StaleRecords) == 0 {
		t.Fatal("want stale records recorded")
	}
}

func TestReconcile_Absent_BrokenChain(t *testing.T) {
	s := seedChain()
	// 篡改 seq2 的 prev_hash，使其与 seq1 的 hash 不符 → 链断裂
	s.records["BF2"].PrevHash = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: traceFlowDone}
	svc := &ReconcileService{store: s, flow: f}

	resp, err := svc.Query(context.Background(), ReconcileReq{DeviceID: "DEV_A", BizFlowID: "BF2"})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictAbsent {
		t.Fatalf("want ABSENT (broken chain), got %s", resp.Verdict)
	}
}

func TestReconcile_EvidenceFail(t *testing.T) {
	s := seedChain()
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: traceFlowDone}
	svc := &ReconcileService{store: s, flow: f}

	keyHex := "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	s.keys[0] = &model.CaneVerifyKey{PubkeyIdx: 0, VerifyKey: keyHex, Alg: "hmac-sha256-sim"}
	resp, err := svc.Query(context.Background(), ReconcileReq{
		DeviceID: "DEV_A", BizFlowID: "BF2",
		PubkeyIdx:    0,
		EvidenceSign: "deadbeef", EvidenceMsg: "x",
	})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Verdict != VerdictAbsent {
		t.Fatalf("want ABSENT (evidence fail), got %s", resp.Verdict)
	}
}

func TestReconcile_EvidencePass(t *testing.T) {
	s := seedChain()
	f := newMockFlowStore()
	f.flows["BF2"] = &model.TraceFlow{BizFlowID: "BF2", Status: traceFlowDone}
	// 预置公钥 idx=0
	keyHex := "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	s.keys[0] = &model.CaneVerifyKey{PubkeyIdx: 0, VerifyKey: keyHex, Alg: "hmac-sha256-sim"}
	svc := &ReconcileService{store: s, flow: f}

	// 构造合法 evidence 签名
	msg := "BF2:SEQ2"
	sig := signHex(t, keyHex, msg)
	resp, err := svc.Query(context.Background(), ReconcileReq{
		DeviceID: "DEV_A", BizFlowID: "BF2",
		PubkeyIdx: 0, EvidenceSign: sig, EvidenceMsg: msg,
	})
	if err != nil {
		t.Fatalf("query err: %v", err)
	}
	if resp.Proof.VerifyResult != "pass" {
		t.Fatalf("want verify pass, got %s", resp.Proof.VerifyResult)
	}
	if resp.Verdict != VerdictConfirmed {
		t.Fatalf("want CONFIRMED, got %s", resp.Verdict)
	}
}
