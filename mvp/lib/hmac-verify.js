/**
 * MQTT HMAC 验签模块（Go internal/mqtt/verify.go 的 Node.js 镜像）。
 *
 * 零 npm 依赖，仅用 node:crypto。
 * 签名域 = biz_flow_id + client_req_id + device_id + ts_str + nonce
 *         + (RecordsDigest 非空时 "|rec=" + RecordsDigest)
 */

const crypto = require('node:crypto');

/** ts 时间窗口（秒），超过 ±300s 的旧/未来报文拒签 */
const TS_WINDOW_SECONDS = 300;

/**
 * 拼接签名 raw 串。与 Go signPayload 完全对齐：
 *   raw = BizFlowID + ClientReqID + DeviceID + strconv.FormatInt(Ts,10) + Nonce
 *   + (RecordsDigest !== "" ? "|rec=" + RecordsDigest : "")
 */
function buildRaw(payload) {
  const raw =
    (payload.biz_flow_id || '') +
    (payload.client_req_id || '') +
    (payload.device_id || '') +
    String(payload.ts) +
    (payload.nonce || '');
  if (payload.records_digest && payload.records_digest !== '') {
    return raw + '|rec=' + payload.records_digest;
  }
  return raw;
}

/**
 * HMAC-SHA256 签名（hex 小写串）。
 * @param {object} payload  包含 biz_flow_id / client_req_id / device_id / ts / nonce / records_digest
 * @param {string} secret   device_secret
 * @returns {string} 64-char hex
 */
function signPayload(payload, secret) {
  const raw = buildRaw(payload);
  return crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');
}

/**
 * ts 窗口校验。
 * @param {number} ts      Unix 秒
 * @param {number} [nowSec] 可选，默认 Date.now()/1000（秒）
 * @returns {string|null}   null = 通过；错误字符串 = 拒
 */
function verifyTS(ts, nowSec) {
  const now = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
  let delta = now - ts;
  if (delta < 0) delta = -delta;
  if (delta > TS_WINDOW_SECONDS) {
    return 'ts out of window: ' + delta + 's';
  }
  return null;
}

/**
 * 完整验签：ts 窗口 → sign 对比。
 * @param {object} payload  含 sign 字段（hex）
 * @param {string} secret
 * @param {number} [nowSec]
 * @returns {string|null}   null = 通过
 */
function verify(payload, secret, nowSec) {
  const tsErr = verifyTS(payload.ts, nowSec);
  if (tsErr !== null) return tsErr;
  if (!payload.sign || payload.sign === '') return 'invalid sign';
  const want = signPayload(payload, secret);
  if (!constantTimeEqual(want, payload.sign)) return 'invalid sign';
  return null;
}

/** 常量时间字符串比较，对齐 Go hmac.Equal 语义 */
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

/* ------------------------------------------------------------------ */
/*  recordsDigestFrom：JSON → SHA-256 → hex                           */
/*  与 Go encoding/json 产出字节完全一致：对象键按字典序、数组保序、无空格  */
/* ------------------------------------------------------------------ */

/**
 * 确定性 JSON 序列化（递归排序对象/Map 的键）。
 * - 数组：保持原顺序，元素递归处理
 * - 普通对象 / Map：键按字典序排序后输出
 * - 基本类型：交给原生 JSON.stringify
 */
function sortedStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);

  if (Array.isArray(value)) {
    const items = value.map(sortedStringify);
    return '[' + items.join(',') + ']';
  }

  // Map 按 Go encoding/json 语义处理：键排序后输出 {k:v,...}
  if (value instanceof Map) {
    const keys = Array.from(value.keys()).map(String).sort();
    const pairs = keys.map(k => JSON.stringify(k) + ':' + sortedStringify(value.get(k)));
    return '{' + pairs.join(',') + '}';
  }

  // 普通对象：按字典序输出键
  const keys = Object.keys(value).sort();
  const pairs = keys.map(k => JSON.stringify(k) + ':' + sortedStringify(value[k]));
  return '{' + pairs.join(',') + '}';
}

/**
 * 计算批量记录的规范化摘要（H-03）。
 * @param {*} records 任意可 JSON 序列化的值（数组/对象/Map/标量）
 * @returns {string} 64-char hex（SHA-256 摘要）
 */
function recordsDigestFrom(records) {
  const jsonBytes = sortedStringify(records);
  return crypto.createHash('sha256').update(jsonBytes, 'utf8').digest('hex');
}

module.exports = {
  TS_WINDOW_SECONDS,
  signPayload,
  verifyTS,
  verify,
  recordsDigestFrom,
  // 导出供测试直接构造 raw 串（与 Go strings.Join 无分隔符语义对齐）
  buildRaw,
};
