package model

import "time"

// LedgerRecord CRITICAL 记录落库（见证内核记录封套 + 支付 payload）
//
// 对齐主仓 specs/aicu_witness_record.h（v0.9 正式规范，方向 A 草案升 specs）：固定头 + 算力归因 + payload。
// 仅承接 CRITICAL 子集，不碰既有基础冻结表 trace_flow（T4 草案 §6 红线）。
// 哈希算法：SHA-256 占位（specs v0.9 §3.4），真机 SM2/SM3 国密合规后启用。
type LedgerRecord struct {
	ID         int64  `gorm:"column:id;primaryKey;autoIncrement" json:"id"`
	DeviceID   string `gorm:"column:device_id;size:64;index:idx_lr_device,unique:idx_lr_dev_seq" json:"device_id"`
	Seq        uint32 `gorm:"column:seq;unique:idx_lr_dev_seq" json:"seq"`          // 设备内单调序号
	Version    uint8  `gorm:"column:version;default:1" json:"version"`              // 记录格式版本（方向 A=1）
	TsUptimeMs uint64 `gorm:"column:ts_uptime_ms" json:"ts_uptime_ms"`              // 设备开机时长（单调，抗墙钟回拨）
	TsUtc      int64  `gorm:"column:ts_utc;default:0" json:"ts_utc"`                // 墙钟 UTC 毫秒（未校时=0）
	ClockTrust uint8  `gorm:"column:clock_trust;default:0" json:"clock_trust"`      // 0=stale 1=in-window 2=over-threshold
	Len        uint32 `gorm:"column:len" json:"len"`                                // 本条总长
	PrevHash   string `gorm:"column:prev_hash;size:64;default:''" json:"prev_hash"` // 链尾哈希 hex（创世=空）
	Hash       string `gorm:"column:hash;size:64;index" json:"hash"`                // 本条哈希 hex
	// 算力归因（方向 A §3.3）：年检精度链最小归因键
	ImplID       uint8  `gorm:"column:impl_id;default:3" json:"impl_id"` // 3=bizflow 云端（AIC_IMPL_BIZFLOW_CLOUD，specs v0.9）
	ImplBuildTag string `gorm:"column:impl_build_tag;size:16;default:''" json:"impl_build_tag"`
	ConfigHash   string `gorm:"column:config_hash;size:16;default:''" json:"config_hash"`
	// payload（各域自有；本仓=支付域，cane §1.4）
	BizFlowID   string    `gorm:"column:biz_flow_id;size:64;index" json:"biz_flow_id"`
	ClientReqID string    `gorm:"column:client_req_id;size:64" json:"client_req_id"`
	AmountFen   int64     `gorm:"column:amount_fen;default:0" json:"amount_fen"`
	PayType     string    `gorm:"column:pay_type;size:32;default:''" json:"pay_type"`
	FlowState   string    `gorm:"column:flow_state;size:32;default:''" json:"flow_state"`
	TxnResult   string    `gorm:"column:txn_result;size:32;default:''" json:"txn_result"`
	ReceivedAt  time.Time `gorm:"column:received_at;autoCreateTime" json:"received_at"`
}

func (LedgerRecord) TableName() string { return "ledger_record" }

// DeviceLedgerAnchor 云端链锚点（方向 A §3.5；T4 草案 §4.2）
//
// 与 cane C2 本地 FRAM 锚点语义对等：cane 掉电续写从本地锚点起，bizflow 续验从
// chain_tail 起，两侧锚点语义一致。断链判定 verdict<0 → 对账终止绝不放行。
type DeviceLedgerAnchor struct {
	DeviceID      string    `gorm:"column:device_id;primaryKey;size:64" json:"device_id"`
	ChainTailHash string    `gorm:"column:chain_tail_hash;size:64;default:''" json:"chain_tail_hash"` // 创世=SHA256(device_id||"genesis")
	ChainTailSeq  uint32    `gorm:"column:chain_tail_seq;default:0" json:"chain_tail_seq"`
	UpdatedAt     time.Time `gorm:"column:updated_at;autoUpdateTime" json:"updated_at"`
}

func (DeviceLedgerAnchor) TableName() string { return "device_ledger_anchor" }
