'use strict';
/**
 * ledger-hash.js — Go 账本纯函数翻译（bizflow/internal/ledger/ledger.go v0.9）
 *
 * 零 npm 依赖，只用 Node.js 内置 node:crypto。
 * 所有函数均为纯函数（无 DB/IO/全局状态）。
 */
const crypto = require('crypto');

// ---------- 定长写入辅助（与 Go putU8/putU32/putU64/putI64/putStr/putHash 逐字节对齐）----------

/** uint8 追加 */
function putU8(buf, v) {
  buf.push(v & 0xff);
}

/** uint32 BigEndian 追加 */
function putU32(buf, v) {
  const n = Number(v) >>> 0;
  buf.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

/** uint64 BigEndian 追加（接收 number 或 BigInt） */
function putU64(buf, v) {
  const b = BigInt(v);
  const hi = Number((b >> 32n) & 0xffffffffn) >>> 0;
  const lo = Number(b & 0xffffffffn) >>> 0;
  buf.push(
    (hi >>> 24) & 0xff, (hi >>> 16) & 0xff, (hi >>> 8) & 0xff, hi & 0xff,
    (lo >>> 24) & 0xff, (lo >>> 16) & 0xff, (lo >>> 8) & 0xff, lo & 0xff
  );
}

/** int64 BigEndian 追加（按 Go putI64 → putU64(uint64(v)) 语义，补码同 uint64 写入） */
function putI64(buf, v) {
  // Go 中 int64 直接转 uint64 再大端写入；Node.js BigInt 的补码表示就是同样的位模式
  let b = BigInt(v);
  if (b < 0n) b = b + (1n << 64n); // 转成无符号 64 位补码
  putU64(buf, b);
}

/** UTF-8 字符串直接追加（Go putStr：无长度前缀！） */
function putStr(buf, s) {
  const bytes = Buffer.from(String(s == null ? '' : s), 'utf8');
  for (let i = 0; i < bytes.length; i++) buf.push(bytes[i]);
}

/**
 * hex 哈希字段追加（Go putHash）：
 *   空字符串 → 追加 0 字节（不做任何事）
 *   合法 hex  → 解码后逐字节追加
 */
function putHash(buf, hexStr) {
  if (!hexStr) return;
  const d = Buffer.from(hexStr, 'hex');
  for (let i = 0; i < d.length; i++) buf.push(d[i]);
}

/** 把字节数组转 hex 字符串（SHA-256 输出） */
function sha256Hex(byteArr) {
  const h = crypto.createHash('sha256');
  h.update(Buffer.from(byteArr));
  return h.digest('hex');
}

// ---------- 对外纯函数 ----------

/**
 * ComputeRecordHash — bizflow 域记录哈希（specs v0.9 §3.4）
 * 字节顺序（与 ledger.go:56-80 逐字节一致）：
 *   prev_hash(hex raw) ‖ version(1) ‖ seq(4 BE) ‖ ts_uptime_ms(8 BE u64)
 *   ‖ ts_utc(8 BE i64) ‖ clock_trust(1) ‖ rec_len(4 BE) ‖ impl_id(1)
 *   ‖ impl_build_tag(UTF-8) ‖ config_hash(hex raw)
 *   ‖ biz_flow_id(UTF-8) ‖ client_req_id(UTF-8)
 *   ‖ amount_fen(8 BE i64) ‖ pay_type(UTF-8) ‖ flow_state(UTF-8) ‖ txn_result(UTF-8)
 */
function computeRecordHash(
  prevHash, version, seq, tsUptimeMs, tsUtc,
  clockTrust, recLen, implID, implBuildTag, configHash,
  bizFlowID, clientReqID, amountFen, payType, flowState, txnResult
) {
  const buf = [];
  putHash(buf, prevHash);
  putU8(buf, version);
  putU32(buf, seq);
  putU64(buf, tsUptimeMs);
  putI64(buf, tsUtc);
  putU8(buf, clockTrust);
  putU32(buf, recLen);
  putU8(buf, implID);
  putStr(buf, implBuildTag);
  putHash(buf, configHash);
  putStr(buf, bizFlowID);
  putStr(buf, clientReqID);
  putI64(buf, amountFen);
  putStr(buf, payType);
  putStr(buf, flowState);
  putStr(buf, txnResult);
  return sha256Hex(buf);
}

/**
 * VerifyContinuity — 续链判定（ledger.go:86-97）
 * prevHash === tailHash && seq === tailSeq + 1
 * recHash 为空也算断链。
 * 返回 { ok: true } 或 { ok: false, reason: string }（不抛错，与 Go error 返回值等价语义）
 */
function verifyContinuity(recHash, prevHash, tailHash, seq, tailSeq) {
  if (!recHash) return { ok: false, reason: 'empty record hash' };
  if (prevHash !== tailHash) return { ok: false, reason: 'prev_hash != chain_tail_hash' };
  if (Number(seq) !== Number(tailSeq) + 1) return { ok: false, reason: 'seq != chain_tail_seq+1' };
  return { ok: true };
}

/** GenesisHash — bizflow 域创世哈希：SHA256(deviceID + "genesis") */
function genesisHash(deviceID) {
  return crypto.createHash('sha256').update(Buffer.from(String(deviceID) + 'genesis', 'utf8')).digest('hex');
}

/** CaneGenesisHash — cane 域创世哈希（固定标签，与设备无关） */
function caneGenesisHash() {
  return crypto.createHash('sha256').update(Buffer.from('AICU-CANE-WITNESS-GENESIS/2', 'utf8')).digest('hex');
}

/**
 * ComputeCaneRecordHash — cane 设备侧链式哈希（ledger.go:125-136，对齐 lightapp_witness.c）
 * 字节顺序：prev(32 raw) ‖ seq(4 BE u32) ‖ ts_uptime_ms(8 BE u64) ‖ clock_trust(4 BE u32!) ‖ len(4 BE) ‖ payload
 * 注意：cane 的 clock_trust 为 4 字节 uint32，与 bizflow 封套的 1 字节不同（T7 断裂点 #3）。
 * @param {string} prevHash  hex 字符串（或空）
 * @param {number} seq       uint32
 * @param {number|bigint} tsUptimeMs  uint64
 * @param {number} clockTrustUint32   cane 域是 4B！
 * @param {Buffer|Uint8Array|number[]|string} payloadBytes  cane_txn_t 等原始字节
 */
function computeCaneRecordHash(prevHash, seq, tsUptimeMs, clockTrustUint32, payloadBytes) {
  let payload;
  if (typeof payloadBytes === 'string') payload = Buffer.from(payloadBytes, 'utf8');
  else if (payloadBytes instanceof Buffer) payload = payloadBytes;
  else if (payloadBytes instanceof Uint8Array) payload = Buffer.from(payloadBytes);
  else if (Array.isArray(payloadBytes)) payload = Buffer.from(payloadBytes);
  else payload = Buffer.alloc(0);

  const buf = [];
  putHash(buf, prevHash);
  putU32(buf, seq);
  putU64(buf, tsUptimeMs);
  putU32(buf, clockTrustUint32); // 4B uint32，不是 1B！
  putU32(buf, payload.length);
  for (let i = 0; i < payload.length; i++) buf.push(payload[i]);
  return sha256Hex(buf);
}

module.exports = {
  computeRecordHash,
  verifyContinuity,
  genesisHash,
  caneGenesisHash,
  computeCaneRecordHash,
};
