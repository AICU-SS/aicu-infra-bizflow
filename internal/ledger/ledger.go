// Package ledger 实现见证内核记录封套的链式哈希原语（T6 对齐主仓 specs/aicu_witness_record.h，v0.9 正式规范；原方向 A 草案已升 specs）。
//
// 算法：SHA-256 占位（specs v0.9 §3.4；真机 SM2/SM3 国密合规后替换）。
// 哈希输入域（specs v0.9 §3.4）：prev_hash ‖ 固定头(version..len)
//
//	‖ 判决核状态段（支付域置 null、长度 0，序列化省略）‖ 算力归因(impl_id..config_hash)
//	‖ payload(biz_flow_id..txn_result) ‖ clock_trust
//
// clock_trust 显式入参：翻标记 = 断链（specs v0.9 §3.4）。
package ledger

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

// 算力归因：实现标识（specs v0.9 §3.3 枚举；AIC_IMPL_*）
const (
	ImplSSSim     uint8 = 0 // tools/ss-sim (ss_neuron.c)      — AIC_IMPL_SS_SIM
	ImplFirmware  uint8 = 1 // firmware (neuron_lif.c)         — AIC_IMPL_FIRMWARE
	ImplCaneCloud uint8 = 2 // cane 云端                       — AIC_IMPL_CANE_CLOUD
	ImplBizflow   uint8 = 3 // bizflow 云端                    — AIC_IMPL_BIZFLOW_CLOUD
	// 注：草案级曾误将 ImplBizflow 与 ImplCaneCloud 同置 2（"云端=2"含糊），违背枚举唯一性；
	// 定稿据 specs v0.9 唯一枚举修正为 3。
)

// ---- 定长写入辅助（避免 binary.Write 的 error 返回值噪音）----

func putU8(b *[]byte, v uint8) { *b = append(*b, v) }
func putU32(b *[]byte, v uint32) {
	var t [4]byte
	binary.BigEndian.PutUint32(t[:], v)
	*b = append(*b, t[:]...)
}
func putU64(b *[]byte, v uint64) {
	var t [8]byte
	binary.BigEndian.PutUint64(t[:], v)
	*b = append(*b, t[:]...)
}
func putI64(b *[]byte, v int64)  { putU64(b, uint64(v)) }
func putStr(b *[]byte, s string) { *b = append(*b, s...) }
func putHash(b *[]byte, s string) {
	if s == "" {
		return
	}
	if d, err := hex.DecodeString(s); err == nil {
		*b = append(*b, d...)
	}
}

// ComputeRecordHash 计算一条 LedgerRecord 的哈希（方向 A §3.4）。
//
// 参数顺序对应 model.LedgerRecord 字段；clockTrust 单独列出以强调其进入哈希输入。
func ComputeRecordHash(
	prevHash string, version uint8, seq uint32, tsUptimeMs uint64, tsUtc int64,
	clockTrust uint8, recLen uint32, implID uint8, implBuildTag, configHash string,
	bizFlowID, clientReqID string, amountFen int64, payType, flowState, txnResult string,
) string {
	var buf []byte
	putHash(&buf, prevHash)
	putU8(&buf, version)
	putU32(&buf, seq)
	putU64(&buf, tsUptimeMs)
	putI64(&buf, tsUtc)
	putU8(&buf, clockTrust)
	putU32(&buf, recLen)
	putU8(&buf, implID)
	putStr(&buf, implBuildTag)
	putHash(&buf, configHash)
	putStr(&buf, bizFlowID)
	putStr(&buf, clientReqID)
	putI64(&buf, amountFen)
	putStr(&buf, payType)
	putStr(&buf, flowState)
	putStr(&buf, txnResult)
	sum := sha256.Sum256(buf)
	return hex.EncodeToString(sum[:])
}

// VerifyContinuity 续链判定（方向 A §3.4 / T4 §4.2）。
//
// prev_hash 必须等于链尾哈希 且 seq == chain_tail_seq+1；任一不符 → 断链。
// 断链返回 error（调用方据 T4 §4.2 判"污染/断裂"，进入 PENDING 绝不放行）。
func VerifyContinuity(recHash, prevHash, tailHash string, seq, tailSeq uint32) error {
	if recHash == "" {
		return errors.New("ledger: empty record hash")
	}
	if prevHash != tailHash {
		return errors.New("ledger: chain broken — prev_hash != chain_tail_hash")
	}
	if seq != tailSeq+1 {
		return errors.New("ledger: chain broken — seq != chain_tail_seq+1")
	}
	return nil
}

// GenesisHash 创世哈希（T4 §4.2）：SHA256(device_id || "genesis")。
// 用于初始化 device_ledger_anchor.chain_tail_hash。
// 首条记录的 prev_hash 必须填本值（非空串）才能通过 VerifyContinuity——
// 与 cane 域首条 prev_hash 填 CaneGenesisHash() 同理（T12 实测确认）。
func GenesisHash(deviceID string) string {
	sum := sha256.Sum256([]byte(deviceID + "genesis"))
	return hex.EncodeToString(sum[:])
}

// CaneGenesisHash cane 域创世哈希（路线 A：对齐 cane-sdk lightapp_witness.c:180）：
// SHA256("AICU-CANE-WITNESS-GENESIS/2")——固定域分离标签，与设备无关。
// cane 真机首条记录 prev_hash 即此值；bizflow 摄入 cane 源记录且锚点为空时，
// 链路尾须用此值（而非 GenesisHash(deviceID)），否则首条必断链。
func CaneGenesisHash() string {
	sum := sha256.Sum256([]byte("AICU-CANE-WITNESS-GENESIS/2"))
	return hex.EncodeToString(sum[:])
}

// ComputeCaneRecordHash 复刻 cane 设备侧链式哈希输入域（路线 A 云端验算用）。
//
// 精确对齐 lightapp_witness.c:wit_build_input 的字节布局：
//
//	prev(32) ‖ seq(4 BE) ‖ ts_uptime_ms(8 BE) ‖ clock_trust(4 BE) ‖ len(4 BE) ‖ payload
//
// 仅用于云端复现 cane 真机记录的哈希自洽校验；不改动 cane-sdk / specs。
// 注意：cane 的 clock_trust 为 4B（uint32），与 bizflow 封套的 1B 不同（T7 断裂点 #3）。
func ComputeCaneRecordHash(prevHash string, seq uint32, tsUptimeMs uint64,
	clockTrust uint32, payload []byte) string {
	var buf []byte
	putHash(&buf, prevHash)
	putU32(&buf, seq)
	putU64(&buf, tsUptimeMs)
	putU32(&buf, clockTrust)
	putU32(&buf, uint32(len(payload)))
	buf = append(buf, payload...)
	sum := sha256.Sum256(buf)
	return hex.EncodeToString(sum[:])
}

// CaneTxnSize 是 cane_txn_t 定长 payload 字节数（对齐 cane-sdk CANE_TXN_SIZE=16）。
// 见 docs/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md §3（cane_txn_t 16B 布局）。
const CaneTxnSize = 16
