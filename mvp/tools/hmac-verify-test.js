/**
 * HMAC 验签模块测试（对拍 Go internal/mqtt/verify_test.go）。
 *
 * 不引入任何测试框架（jest/mocha），纯 Node 内置 assert，
 * `node mvp/tools/hmac-verify-test.js` 直接跑。
 */

const assert = require('node:assert');
const {
  signPayload,
  verifyTS,
  verify,
  recordsDigestFrom,
  buildRaw,
  TS_WINDOW_SECONDS,
} = require('../lib/hmac-verify.js');

const testSecret = 'device-secret-abc';

/** 固定时间基准，避免 ts 窗口测试因 time.Now() 漂移而 flaky */
const NOW_SEC = 1_700_000_000; // 随便一个大整数，所有 ts 相对它算

/** 与 Go mkPayload 对齐的 payload 工厂 */
function mkPayload(ts) {
  return {
    biz_flow_id:   'BF20261022001',
    client_req_id: 'CR-1',
    device_id:     'DEV_A',
    ts:            ts,
    nonce:         'nonce-xyz',
    sign:          '',
    records_digest: '',
    data:          null,
  };
}

/** 构造不带 records_digest 的 5 字段签名（镜像 Go signOf） */
function signOf(p, secret) {
  return signPayload({ ...p, records_digest: '' }, secret);
}

/** 构造带 records_digest 的签名（镜像 Go signWithDigest） */
function signWithDigest(p, digest, secret) {
  return signPayload({ ...p, records_digest: digest }, secret);
}

/* ================================================================
 *  util
 * ================================================================ */

let passed = 0;
let failed = 0;

function run(name, fn) {
  try {
    fn();
    passed++;
    console.log('  \x1b[32mPASS\x1b[0m  ' + name);
  } catch (e) {
    failed++;
    console.error('  \x1b[31mFAIL\x1b[0m  ' + name);
    console.error('      ' + (e.message || String(e)));
    if (e.stack) console.error(e.stack.split('\n').slice(1, 4).join('\n'));
  }
}

function assertError(fn, msg) {
  let ok = false;
  try { fn(); } catch { ok = true; }
  if (!ok) throw new Error(msg || '预期抛错但未抛');
}

function assertIsNull(v, msg) {
  if (v !== null) throw new Error(msg || ('预期 null，实际: ' + JSON.stringify(v)));
}

function assertIsNotNull(v, msg) {
  if (v === null) throw new Error(msg || '预期非 null');
}

/* ================================================================
 *  TS_WINDOW_SECONDS 常量对拍
 * ================================================================ */

run('TS_WINDOW_SECONDS = 300', () => {
  assert.strictEqual(TS_WINDOW_SECONDS, 300);
});

/* ================================================================
 *  buildRaw — 与 Go strings.Join([]string{...}, "") 无分隔符对齐
 * ================================================================ */

run('buildRaw 五字段无分隔符拼接', () => {
  const p = mkPayload(1700000000);
  p.records_digest = '';
  assert.strictEqual(
    buildRaw(p),
    'BF20261022001' + 'CR-1' + 'DEV_A' + '1700000000' + 'nonce-xyz'
  );
});

run('buildRaw 追加 records_digest 时带域标签', () => {
  const p = mkPayload(1700000000);
  p.records_digest = 'abcdef';
  assert.strictEqual(
    buildRaw(p),
    'BF20261022001' + 'CR-1' + 'DEV_A' + '1700000000' + 'nonce-xyz' + '|rec=abcdef'
  );
});

/* ================================================================
 *  TestVerify_OK — 正常验签通过
 * ================================================================ */

run('TestVerify_OK — 正常验签通过', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  assertIsNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_TamperedSign — 篡改签名失败
 * ================================================================ */

run('TestVerify_TamperedSign — 篡改签名失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.sign = '00' + p.sign.slice(2);
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_WrongSecret — 错 secret 失败
 * ================================================================ */

run('TestVerify_WrongSecret — 错 secret 失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, 'other-secret');
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_EmptySign — 空 sign 失败
 * ================================================================ */

run('TestVerify_EmptySign — 空 sign 失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = '';
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_TsOutOfWindow / TestVerify_TsFutureOutOfWindow
 *  ts 窗口边界 — 固定 NOW_SEC=1700000000 精确对拍
 * ================================================================ */

run('TestVerify_TsOutOfWindow — 过去 600s 拒签', () => {
  const old = NOW_SEC - 600;
  const p = mkPayload(old);
  p.sign = signOf(p, testSecret);
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('TestVerify_TsFutureOutOfWindow — 未来 600s 拒签', () => {
  const future = NOW_SEC + 600;
  const p = mkPayload(future);
  p.sign = signOf(p, testSecret);
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('TestVerify_TsWindow_Exactly300s — 边界刚好过（delta=300 ≤ 300）', () => {
  // Go: if delta > 300 → fail，所以 delta==300 应通过
  for (const ts of [NOW_SEC - 300, NOW_SEC + 300]) {
    const p = mkPayload(ts);
    p.sign = signOf(p, testSecret);
    const err = verify(p, testSecret, NOW_SEC);
    assertIsNull(err, `ts=${ts} (delta=300s) 应通过，实际: ${err}`);
  }
});

run('TestVerify_TsWindow_Over300s — 301s 刚超限拒签', () => {
  for (const ts of [NOW_SEC - 301, NOW_SEC + 301]) {
    const p = mkPayload(ts);
    p.sign = signOf(p, testSecret);
    const err = verify(p, testSecret, NOW_SEC);
    assertIsNotNull(err, `ts=${ts} (delta=301s) 应拒签`);
  }
});

run('TestVerify_TsWithinWindowBoundaries — ±299s 通过（镜像 Go）', () => {
  for (const offset of [-299, 299]) {
    const p = mkPayload(NOW_SEC + offset);
    p.sign = signOf(p, testSecret);
    const err = verify(p, testSecret, NOW_SEC);
    assertIsNull(err, `offset=${offset}s 应通过，实际: ${err}`);
  }
});

run('verifyTS 直接返回错误字符串格式', () => {
  const err = verifyTS(NOW_SEC - 600, NOW_SEC);
  assertIsNotNull(err);
  assert.ok(err.includes('ts out of window'));
});

/* ================================================================
 *  TestVerify_TamperedSignedField — 各入签字段篡改都失败
 * ================================================================ */

run('TestVerify_TamperedSignedField — biz_flow_id 篡改失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.biz_flow_id = 'BF_TAMPERED';
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('TestVerify_TamperedSignedField — client_req_id 篡改失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.client_req_id = 'CR_TAMPERED';
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('TestVerify_TamperedSignedField — device_id 篡改失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.device_id = 'DEV_TAMPERED';
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('TestVerify_TamperedSignedField — nonce 篡改失败', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.nonce = 'nonce_tampered';
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_DataNotSigned — Data 不入签名域（改 Data 不影响）
 * ================================================================ */

run('TestVerify_DataNotSigned — Data 不入签名域', () => {
  const p = mkPayload(NOW_SEC);
  p.sign = signOf(p, testSecret);
  p.data = { amount_fen: 999 };
  assertIsNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_LegacyBackwardCompatible — RecordsDigest 空时旧签名仍通过
 * ================================================================ */

run('TestVerify_LegacyBackwardCompatible — 旧五字段签名向后兼容', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = '';
  p.sign = signOf(p, testSecret);
  assertIsNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  TestVerify_RecordsDigestBinding — H-03 四象限
 * ================================================================ */

const H03_DIGEST = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

run('H-03 ① 带摘要请求 + 旧签名（不含摘要）→ 拒', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = H03_DIGEST;
  p.sign = signOf(p, testSecret); // 不含 digest
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('H-03 ② 带摘要 + 正确签名 → 通过', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = H03_DIGEST;
  p.sign = signWithDigest(p, H03_DIGEST, testSecret);
  assertIsNull(verify(p, testSecret, NOW_SEC));
});

run('H-03 ③ 摘要被替换（载荷篡改）→ 拒', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = H03_DIGEST;
  p.sign = signWithDigest(p, H03_DIGEST, testSecret);
  p.records_digest = 'b' + H03_DIGEST.slice(1);
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

run('H-03 ④ 声称无摘要但签名含摘要 → 拒（防绕过）', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = ''; // 声称无
  p.sign = signWithDigest(p, H03_DIGEST, testSecret); // 但签名用了 digest
  assertIsNotNull(verify(p, testSecret, NOW_SEC));
});

/* ================================================================
 *  signPayload 对拍 — 用固定输入算一次 raw 串，验证 HMAC 输出
 *  （这里只验证函数能算出一致值，具体 hex 对拍依赖上面所有用例）
 * ================================================================ */

run('signPayload 同一输入两次调用结果相同', () => {
  const p = mkPayload(NOW_SEC);
  p.records_digest = H03_DIGEST;
  const s1 = signPayload(p, testSecret);
  const s2 = signPayload(p, testSecret);
  assert.strictEqual(s1, s2);
  assert.strictEqual(s1.length, 64);
});

run('signPayload 空 digest 与省略字段等价', () => {
  const p1 = mkPayload(NOW_SEC);
  p1.records_digest = '';
  const p2 = mkPayload(NOW_SEC);
  // p2 没有 records_digest 字段
  assert.strictEqual(signPayload(p1, testSecret), signPayload(p2, testSecret));
});

/* ================================================================
 *  recordsDigestFrom — JSON → SHA-256 → hex
 *  验证：对象键排序（Go encoding/json 字典序）、数组保序、基本类型正确
 * ================================================================ */

run('recordsDigestFrom — 相同输入两次输出一致', () => {
  const records = [{ amount: 100, user: 'A' }, { amount: 200, user: 'B' }];
  const d1 = recordsDigestFrom(records);
  const d2 = recordsDigestFrom(records);
  assert.strictEqual(d1, d2);
  assert.strictEqual(d1.length, 64);
});

run('recordsDigestFrom — 键序不同的对象应产出相同 digest（Go 字典序语义）', () => {
  const a = recordsDigestFrom([{ b: 2, a: 1 }]);
  const b = recordsDigestFrom([{ a: 1, b: 2 }]);
  assert.strictEqual(a, b);
});

run('recordsDigestFrom — 数组顺序不同应产出不同 digest', () => {
  const a = recordsDigestFrom([1, 2, 3]);
  const b = recordsDigestFrom([3, 2, 1]);
  assert.notStrictEqual(a, b);
});

run('recordsDigestFrom — 空数组固定输出（sortedStringify 产出 "[]"）', () => {
  const d = recordsDigestFrom([]);
  assert.strictEqual(d, '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
});

run('recordsDigestFrom — null 固定输出（sortedStringify 产出 "null"）', () => {
  const d = recordsDigestFrom(null);
  assert.strictEqual(d, '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b');
});

run('recordsDigestFrom — 简单标量字符串', () => {
  const d = recordsDigestFrom('hello');
  assert.strictEqual(d, cryptoHash('"hello"'));
});

run('recordsDigestFrom — 嵌套对象键排序', () => {
  const a = recordsDigestFrom({ z: { b: 2, a: 1 } });
  const b = recordsDigestFrom({ z: { a: 1, b: 2 } });
  assert.strictEqual(a, b);
});

/* 辅助：直接算 SHA-256（无 hex 对拍风险） */
function cryptoHash(str) {
  return require('node:crypto').createHash('sha256').update(str, 'utf8').digest('hex');
}

/* ================================================================
 *  汇总
 * ================================================================ */

console.log();
console.log(`\x1b[1m结果：${passed} passed, ${failed} failed\x1b[0m`);
if (failed > 0) {
  process.exit(1);
}
