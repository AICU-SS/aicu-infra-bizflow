package service

import (
	"context"

	"gorm.io/gorm"

	"bizflow/internal/model"
)

// IngestRecord 摄入记录（JSON 绑定用，承载 model.LedgerRecord 的可写字段）
// 设备/底座上送的 CRITICAL 记录逐字段映射；DeviceID 由外层 ingest 请求统一填充。
type IngestRecord struct {
	Version      uint8  `json:"version"`
	Seq          uint32 `json:"seq"`
	TsUptimeMs   uint64 `json:"ts_uptime_ms"`
	TsUtc        int64  `json:"ts_utc"`
	ClockTrust   uint8  `json:"clock_trust"`
	Len          uint32 `json:"len"`
	PrevHash     string `json:"prev_hash"`
	Hash         string `json:"hash"`
	ImplID       uint8  `json:"impl_id"`
	ImplBuildTag string `json:"impl_build_tag"`
	ConfigHash   string `json:"config_hash"`
	BizFlowID    string `json:"biz_flow_id"`
	ClientReqID  string `json:"client_req_id"`
	AmountFen    int64  `json:"amount_fen"`
	PayType      string `json:"pay_type"`
	FlowState    string `json:"flow_state"`
	TxnResult    string `json:"txn_result"`
}

// ToModel 映射为 model.LedgerRecord（DeviceID 由外层统一注入）
func (r IngestRecord) ToModel(deviceID string) model.LedgerRecord {
	return model.LedgerRecord{
		DeviceID:      deviceID,
		Version:       r.Version,
		Seq:           r.Seq,
		TsUptimeMs:    r.TsUptimeMs,
		TsUtc:         r.TsUtc,
		ClockTrust:    r.ClockTrust,
		Len:           r.Len,
		PrevHash:      r.PrevHash,
		Hash:          r.Hash,
		ImplID:        r.ImplID,
		ImplBuildTag:  r.ImplBuildTag,
		ConfigHash:    r.ConfigHash,
		BizFlowID:     r.BizFlowID,
		ClientReqID:   r.ClientReqID,
		AmountFen:     r.AmountFen,
		PayType:       r.PayType,
		FlowState:     r.FlowState,
		TxnResult:     r.TxnResult,
	}
}

// LedgerIngestService 链路摄入（T4 §4）：委托 LedgerStore.IngestAtomic
// 红线：只增不改 ledger_record、不动 trace_flow 历史；断链进 PENDING 绝不放行。
type LedgerIngestService struct {
	store LedgerStore
}

func NewLedgerIngestService(db *gorm.DB) *LedgerIngestService {
	return &LedgerIngestService{store: NewLedgerRecordRepo(db)}
}

// Ingest 单条摄入：委托存储层原子续链；断链/篡改返回 ErrLedgerBroken（调用方据 T4 §5.2 判 PENDING）。
func (s *LedgerIngestService) Ingest(ctx context.Context, rec model.LedgerRecord) error {
	return s.store.IngestAtomic(ctx, rec)
}
