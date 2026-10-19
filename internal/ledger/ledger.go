// Package ledger 实现方向 A 记录封套的链式哈希原语（T6 对齐主仓《记录格式规范草案》）。
//
// 算法：SHA-256 占位（方向 A §3.4；真机 SM2/SM3 国密合规后替换）。
// 哈希输入域：prev_hash ‖ 固定头(version..len) ‖ 算力归因(impl_id..config_hash)
//             ‖ payload(biz_flow_id..txn_result) ‖ clock_trust
// clock_trust 显式入参：翻标记 = 断链（方向 A §3.4）。
package ledger

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

// 算力归因：实现标识（方向 A §3.3）
const (
	ImplSSSim      uint8 = 0 // tools/ss-sim (ss_neuron.c)
	ImplFirmware   uint8 = 1 // firmware (neuron_lif.c)
	ImplCaneCloud  uint8 = 2 // cane 云端
	ImplBizflow    uint8 = 2 // bizflow 云端（与 cane 云端同值：均为云端落地）
)

// ---- 定长写入辅助（避免 binary.Write 的 error 返回值噪音）----

func putU8(b *[]byte, v uint8)  { *b = append(*b, v) }
func putU32(b *[]byte, v uint32) { var t [4]byte; binary.BigEndian.PutUint32(t[:], v); *b = append(*b, t[:]...) }
func putU64(b *[]byte, v uint64) { var t [8]byte; binary.BigEndian.PutUint64(t[:], v); *b = append(*b, t[:]...) }
func putI64(b *[]byte, v int64)  { putU64(b, uint64(v)) }
func putStr(b *[]byte, s string)  { *b = append(*b, s...) }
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
// 用于初始化 device_ledger_anchor.chain_tail_hash（首条记录 prev_hash 为空=创世）。
func GenesisHash(deviceID string) string {
	sum := sha256.Sum256([]byte(deviceID + "genesis"))
	return hex.EncodeToString(sum[:])
}
