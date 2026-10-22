package service

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"

	"bizflow/internal/ledger"
	"bizflow/internal/model"
)

// 对账结论常量（T4 §5.2，与 cane C5 同构：PENDING 不猜）
const (
	VerdictConfirmed = "CONFIRMED"
	VerdictAbsent    = "ABSENT"
	VerdictPending   = "PENDING"
)

// clockTrustStale 时钟不可信（方向 A §3.1：0=stale）
const clockTrustStale = 0

// traceFlowDone 业务终态（cashier.go stepToStatus(StepDone)="done"）
const traceFlowDone = "done"

// ReconcileService 对账举证口（T4 §3 / §5）
type ReconcileService struct {
	store LedgerStore
	flow  FlowStore
}

func NewReconcileService(db *gorm.DB) *ReconcileService {
	return &ReconcileService{store: NewLedgerRecordRepo(db), flow: NewTraceFlowRepo(db)}
}

// ReconcileReq 对账请求（T4 §3.1）：定位交易 + 传输层 HMAC + 举证层验签材料
type ReconcileReq struct {
	DeviceID     string `json:"device_id" binding:"required,min=1,max=64"`
	BizFlowID    string `json:"biz_flow_id"`
	ClientReqID  string `json:"client_req_id"`
	PubkeyIdx    int32  `json:"pubkey_idx"`
	Ts           int64  `json:"ts"`            // 传输层 HMAC 时间窗
	Nonce        string `json:"nonce"`         // 传输层防重放
	Sign         string `json:"sign"`          // 传输层 HMAC（先过此验签，不降级）
	EvidenceSign string `json:"evidence_sign"` // 举证层：设备 Signing 签名（可选）
	EvidenceMsg  string `json:"evidence_msg"`  // 举证层：被签报文原文
}

// Proof 举证包（T4 §5.3）：供设备/审计方本地独立复核
type Proof struct {
	SeqRange        []int64  `json:"seq_range"`
	HashChain       []string `json:"hash_chain"`
	ChainTailHash   string   `json:"chain_tail_hash"`
	VerifyIdx       int32    `json:"verify_idx"`
	VerifyResult    string   `json:"verify_result"` // pass / fail / no_key / bad_key / none
	ClockTrustBreak []int64  `json:"clock_trust_break"`
	StaleRecords    []int64  `json:"stale_records"`
}

// ReconcileResp 对账响应（T4 §3.1 / §5）
type ReconcileResp struct {
	Verdict      string `json:"verdict"`
	BizFlowID    string `json:"biz_flow_id"`
	ChainTailSeq int64  `json:"chain_tail_seq"`
	Proof        Proof  `json:"proof"`
	TsCloud      int64  `json:"ts_cloud"`
}

// Query 对账判定：定位交易 → 查 trace_flow 终态 + ledger_record 链 → 出三类结论 + proof
// 判定规则严格遵循 T4 §5.2（CONFIRMED/ABSENT/PENDING，PENDING 不猜）。
func (s *ReconcileService) Query(ctx context.Context, req ReconcileReq) (*ReconcileResp, error) {
	if req.BizFlowID == "" && req.ClientReqID == "" {
		return nil, errors.New("reconcile: need biz_flow_id or client_req_id")
	}

	// 1. 定位 ledger_record
	var rec *model.LedgerRecord
	var recFound bool
	if req.BizFlowID != "" {
		r, err := s.store.GetByBizFlowID(ctx, req.BizFlowID)
		if err == nil {
			rec, recFound = r, true
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	} else {
		r, err := s.store.GetByClientReq(ctx, req.ClientReqID, req.DeviceID)
		if err == nil {
			rec, recFound = r, true
		} else if !errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, err
		}
	}

	// 2. 业务终态（trace_flow.status == "done" 即 Complete）
	complete := false
	if recFound {
		if tf, err := s.flow.GetByBizFlowID(ctx, rec.BizFlowID); err == nil && tf.Status == traceFlowDone {
			complete = true
		}
	}

	// 3. 链锚点（用于链回溯起点 + 响应链尾 seq）
	anchor, err := s.store.GetAnchor(ctx, req.DeviceID)
	if err != nil {
		return nil, err
	}

	// 4. 链连续性验证 + proof 回溯（T4 §5.3）
	proof := Proof{VerifyIdx: req.PubkeyIdx}
	chainOK := true
	var staleRecords, clockBreak []int64
	if recFound {
		fromSeq := uint32(1)
		expectPrev := ledger.GenesisHash(rec.DeviceID)
		if anchor != nil {
			fromSeq = anchor.ChainTailSeq
			expectPrev = anchor.ChainTailHash
		}
		chain, cerr := s.store.RangeByDevice(ctx, rec.DeviceID, fromSeq, rec.Seq)
		if cerr != nil {
			return nil, cerr
		}
		for _, c := range chain {
			if c.PrevHash != expectPrev {
				chainOK = false
				clockBreak = append(clockBreak, int64(c.Seq))
			}
			expectPrev = c.Hash
			proof.HashChain = append(proof.HashChain, c.Hash)
			if c.ClockTrust == clockTrustStale {
				staleRecords = append(staleRecords, int64(c.Seq))
			}
		}
		if len(chain) > 0 {
			proof.SeqRange = []int64{int64(chain[0].Seq), int64(chain[len(chain)-1].Seq)}
			proof.ChainTailHash = chain[len(chain)-1].Hash
		}
		proof.ClockTrustBreak = clockBreak
		proof.StaleRecords = staleRecords
	}

	// 5. 举证层验签（若提供签名，T4 §3.2 / §6）
	if req.EvidenceSign != "" && req.EvidenceMsg != "" {
		key, kerr := s.store.GetVerifyKey(ctx, req.PubkeyIdx)
		if kerr != nil {
			proof.VerifyResult = "no_key"
		} else if ok, verr := ledger.VerifySignature(key.VerifyKey, req.EvidenceMsg, req.EvidenceSign); verr != nil {
			proof.VerifyResult = "bad_key"
		} else if ok {
			proof.VerifyResult = "pass"
		} else {
			proof.VerifyResult = "fail"
		}
	} else {
		proof.VerifyResult = "none"
	}

	// 6. 三类结论判定（T4 §5.2）
	var verdict string
	switch {
	case !recFound:
		verdict = VerdictAbsent // 云端无记录：证据缺失
	case !chainOK:
		verdict = VerdictAbsent // 链断裂无法定态
	case proof.VerifyResult == "fail" || proof.VerifyResult == "bad_key":
		verdict = VerdictAbsent // 验签不通过：证据矛盾
	case len(staleRecords) > 0:
		verdict = VerdictPending // stale 超阈：信息不足，不猜
	case complete:
		verdict = VerdictConfirmed // 有 Complete 终态 + 链连续 + 验签通过/未验
	default:
		verdict = VerdictPending // 有记录、链连续、但未到 Complete：不猜
	}

	var tailSeq int64
	if anchor != nil {
		tailSeq = int64(anchor.ChainTailSeq)
	}

	bizFlowID := req.BizFlowID
	if recFound && bizFlowID == "" {
		bizFlowID = rec.BizFlowID
	}

	return &ReconcileResp{
		Verdict:      verdict,
		BizFlowID:    bizFlowID,
		ChainTailSeq: tailSeq,
		Proof:        proof,
		TsCloud:      time.Now().Unix(),
	}, nil
}
