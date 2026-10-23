package service

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"strconv"

	"gorm.io/gorm"

	"bizflow/internal/ledger"
	"bizflow/internal/model"
)

// IngestRecord 摄入记录（JSON 绑定用，承载 model.LedgerRecord 的可写字段）
// 设备/底座上送的 CRITICAL 记录逐字段映射；DeviceID 由外层 ingest 请求统一填充。
//
// origin 区分记录来源（路线 A）：
//   - "bizflow"（默认，缺省）：按 bizflow 封套自洽校验（既有行为，向后兼容）；
//   - "cane"：按 cane 设备侧输入域自洽校验 + cane_txn_t 映射（见 docs/T7-...）。
type IngestRecord struct {
	Version    uint8  `json:"version"`
	Seq        uint32 `json:"seq"`
	TsUptimeMs uint64 `json:"ts_uptime_ms"`
	TsUtc      int64  `json:"ts_utc"`
	// ClockTrust 设备声明的时钟信任值。宽度取两域之宽：cane 设备侧为 4B
	// （lightapp_clock_trust 返回 uint32_t，T10-A3 修复前误窄为 uint8），
	// bizflow 封套列 1B。超宽值进入封套投影前由守卫显式拒载——
	// 绝不做静默截断（截断 = 哈希重算与设备不符的造假温床）。
	ClockTrust   uint32 `json:"clock_trust"`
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
	// 路线 A：cane 源专用
	Origin     string `json:"origin"`      // "cane" | "bizflow"（缺省视为 bizflow）
	PayloadHex string `json:"payload_hex"` // cane 真机 payload 原始字节（cane_txn_t 16B）hex
}

// ToModel 映射为 model.LedgerRecord（DeviceID 由外层统一注入）。
// clock_trust 宽域守卫：bizflow 封套列 1B，超宽值拒载（调用方按 malformed
// 记 broken）——修复前 wire 为 uint8 时 JSON 门卫会先 400（loud 但摄不进），
// 升宽后必须在此显式守住投影，不能把大门让给静默截断。
func (r IngestRecord) ToModel(deviceID string) (model.LedgerRecord, error) {
	if r.ClockTrust > math.MaxUint8 {
		return model.LedgerRecord{}, fmt.Errorf(
			"clock_trust %d exceeds bizflow envelope width 1B", r.ClockTrust)
	}
	return model.LedgerRecord{
		DeviceID:     deviceID,
		Version:      r.Version,
		Seq:          r.Seq,
		TsUptimeMs:   r.TsUptimeMs,
		TsUtc:        r.TsUtc,
		ClockTrust:   uint8(r.ClockTrust),
		Len:          r.Len,
		PrevHash:     r.PrevHash,
		Hash:         r.Hash,
		ImplID:       r.ImplID,
		ImplBuildTag: r.ImplBuildTag,
		ConfigHash:   r.ConfigHash,
		BizFlowID:    r.BizFlowID,
		ClientReqID:  r.ClientReqID,
		AmountFen:    r.AmountFen,
		PayType:      r.PayType,
		FlowState:    r.FlowState,
		TxnResult:    r.TxnResult,
	}, nil
}

// LedgerIngestService 链路摄入（T4 §4 / 路线 A）：委托 LedgerStore.IngestAtomic
// 红线：只增不改 ledger_record、不动 trace_flow 历史；断链进 PENDING 绝不放行。
type LedgerIngestService struct {
	store LedgerStore
}

func NewLedgerIngestService(db *gorm.DB) *LedgerIngestService {
	return &LedgerIngestService{store: NewLedgerRecordRepo(db)}
}

// Ingest 单条摄入（bizflow 源，默认）：委托存储层原子续链；
// 断链/篡改返回 ErrLedgerBroken（调用方据 T4 §5.2 判 PENDING）。
func (s *LedgerIngestService) Ingest(ctx context.Context, rec model.LedgerRecord) error {
	return s.store.IngestAtomic(ctx, rec, "bizflow")
}

// IngestCane 单条摄入（cane 源，路线 A）：复现 cane 设备侧哈希自洽校验 +
// cane_txn_t 字段映射为 bizflow 封套后落库。断链/篡改/格式错返回 ErrLedgerBroken。
//
// 设计：cane 域自洽校验在此完成（设备侧哈希 ComputeCaneRecordHash == r.Hash）；
// 存储层 IngestAtomic 对 cane 源仅做续链判定 + 落库（不再重算 bizflow 域哈希）。
func (s *LedgerIngestService) IngestCane(ctx context.Context, r IngestRecord, deviceID string) error {
	payload, err := hex.DecodeString(r.PayloadHex)
	if err != nil || len(payload) != ledger.CaneTxnSize {
		// 格式错：malformed，按断链处理（写工单、绝不放行）
		if werr := s.store.CreateWorkOrder(ctx, brokenWO(model.LedgerRecord{DeviceID: deviceID, BizFlowID: r.BizFlowID}, "cane payload malformed")); werr != nil {
			return werr
		}
		return ErrLedgerBroken
	}
	// cane 设备侧自洽校验（对齐 lightapp_witness.c:wit_build_input）。
	// trust 原样 4B 传入——修复前在此做 uint32(uint8) 窄化（T10-A3），
	// wire 升宽后转换消除，设备声明值与重算值逐字节一致。
	caneHash := ledger.ComputeCaneRecordHash(r.PrevHash, r.Seq, r.TsUptimeMs,
		r.ClockTrust, payload)
	if caneHash != r.Hash {
		if werr := s.store.CreateWorkOrder(ctx, brokenWO(model.LedgerRecord{DeviceID: deviceID, BizFlowID: r.BizFlowID}, "cane hash mismatch")); werr != nil {
			return werr
		}
		return ErrLedgerBroken
	}
	// 解析 cane_txn_t 并映射为 bizflow 封套字段（Hash 保留 cane 域哈希）
	mapped, perr := mapCaneTxnToLedger(r, deviceID, payload)
	if perr != nil {
		if werr := s.store.CreateWorkOrder(ctx, brokenWO(model.LedgerRecord{DeviceID: deviceID, BizFlowID: r.BizFlowID}, perr.Error())); werr != nil {
			return werr
		}
		return ErrLedgerBroken
	}
	return s.store.IngestAtomic(ctx, mapped, "cane")
}

// ---- 路线 A：cane_txn_t（16B 定长，BE）解析与字段映射 ----
// 布局（对齐 cane-sdk lightapp.h:381）：magic(2)|biz_type(1)|pay_type(1)|result(1)|
// rsv(1)|amount_fen(4)|err_code(2)|req_id(4) = 16B。详见 docs/T7-... §3。
const (
	caneTxnMagic = 0x5443 // "TC"
)

// mapCaneTxnToLedger 把一条 cane 源摄入记录映射为 bizflow 落库封套。
// Hash 保留设备侧 cane 域哈希（自洽已在调用方校验）；业务字段取自 cane_txn_t。
// biz_flow_id 由云端生成（deviceID + "-" + seq，用户拍板方案），自有键空间。
func mapCaneTxnToLedger(r IngestRecord, deviceID string, payload []byte) (model.LedgerRecord, error) {
	if len(payload) != ledger.CaneTxnSize {
		return model.LedgerRecord{}, errors.New("cane payload size != 16")
	}
	magic := uint16(payload[0])<<8 | uint16(payload[1])
	if magic != caneTxnMagic {
		return model.LedgerRecord{}, errors.New("cane txn magic mismatch")
	}
	// 封套投影守卫：bizflow 封套 clock_trust 列 1B，cane 设备侧 4B。超宽值
	// 拒载并留痕（调用方写工单），绝不静默截断——截断后落库值与设备声明
	// 不符，且哈希虽仍自洽（cane 域）但封套投影已造假。cane 当前取值
	// {0,1}（FRESH/STALE）本不会触发，守卫锁的是未来信任域扩张的那天。
	if r.ClockTrust > math.MaxUint8 {
		return model.LedgerRecord{}, fmt.Errorf(
			"cane clock_trust %d exceeds bizflow envelope width 1B", r.ClockTrust)
	}
	payType := payload[3]
	result := payload[4]
	amountFen := uint32(payload[6])<<24 | uint32(payload[7])<<16 | uint32(payload[8])<<8 | uint32(payload[9])
	reqID := uint32(payload[12])<<24 | uint32(payload[13])<<16 | uint32(payload[14])<<8 | uint32(payload[15])

	rec := model.LedgerRecord{
		DeviceID:   deviceID,
		Seq:        r.Seq,
		Version:    1, // 本仓封套版本
		TsUptimeMs: r.TsUptimeMs,
		TsUtc:      0,                   // cane 设备侧无墙钟 UTC
		ClockTrust: uint8(r.ClockTrust), // 上方已守卫 ≤255
		Len:        uint32(len(payload)),
		PrevHash:   r.PrevHash,
		Hash:       r.Hash, // 保留 cane 域哈希
		ImplID:     ledger.ImplCaneCloud,
		// 算力归因：cane 设备侧无 build_tag/config_hash，留空（云端已知 impl_id=2）
		BizFlowID:   deviceID + "-" + strconv.Itoa(int(r.Seq)),
		ClientReqID: strconv.Itoa(int(reqID)),
		AmountFen:   int64(amountFen),
		PayType:     mapPayType(payType),
		FlowState:   mapFlowState(result),
		TxnResult:   mapTxnResult(result),
	}
	return rec, nil
}

// mapTxnResult cane result(u8) → bizflow 字符串终态
func mapTxnResult(result uint8) string {
	switch result {
	case 0:
		return "success"
	case 1:
		return "failed"
	case 2:
		return "unknown"
	default:
		return "unknown"
	}
}

// mapFlowState cane result(u8) → bizflow 流程状态（派生）
func mapFlowState(result uint8) string {
	switch result {
	case 0:
		return "paid"
	case 1:
		return "failed"
	case 2:
		return "pending_unknown"
	default:
		return "unknown"
	}
}

// mapPayType cane pay_type(u8) → bizflow 支付方式字符串（未知码落为十进制，不臆造语义）
func mapPayType(pt uint8) string {
	switch pt {
	case 1:
		return "nfc_tap"
	default:
		return strconv.Itoa(int(pt))
	}
}
