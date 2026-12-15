'use strict';
/**
 * ledger-hash-test.js — Node.js 实现与 Go 账本测试（ledger_test.go / ledger_cane_test.go）对拍
 * 运行：node mvp/tools/ledger-hash-test.js
 */
const L = require('../lib/ledger-hash');

let pass = 0, fail = 0;
const failLog = [];

function check(label, cond) {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; failLog.push(label); console.log('  FAIL', label); }
}
function eq(label, got, want) {
  const ok = got === want;
  if (ok) { pass++; console.log('  PASS', label); }
  else {
    fail++;
    failLog.push(`${label}: got=${got} want=${want}`);
    console.log('  FAIL', label);
    console.log('       got  =', got);
    console.log('       want =', want);
  }
}

// ---------- 复刻 Go sampleRecord（ledger_test.go:5-24）----------
function sampleRecord(prevHash, seq) {
  return L.computeRecordHash(
    prevHash,
    1,                          // version
    seq,                        // seq
    1000 * seq,                 // ts_uptime_ms
    1700000000000 + seq,        // ts_utc (int64)
    1,                          // clock_trust in-window
    0,                          // len
    3,                          // impl_id = ImplBizflow
    'v0.1',                     // impl_build_tag
    '',                         // config_hash (空 → 0 字节)
    'BF-0001',                  // biz_flow_id
    'cr-001',                   // client_req_id
    1000,                       // amount_fen
    'wechat',                   // pay_type
    'PAID',                     // flow_state
    'SUCCESS',                  // txn_result
  );
}

// ============================================================
// 1. CaneGenesisHash — 固定黄金向量（ledger_cane_test.go:9-13）
// ============================================================
console.log('\n[1] CaneGenesisHash 固定黄金向量');
eq('cane genesis hash', L.caneGenesisHash(), '1d42e3f3c4aa8c92d5e1c0c8f54342a02e5ec1e1c6c56022bb1e063551edd509');
check('length=64', L.caneGenesisHash().length === 64);
check('deterministic', L.caneGenesisHash() === L.caneGenesisHash());

// ============================================================
// 2. ComputeCaneRecordHash — 固定黄金向量（ledger_cane_test.go:18-28）
// 输入：prev=cane genesis, seq=1, ts_uptime_ms=1000, trust=1, payload=bytes(range(16))
// ============================================================
console.log('\n[2] ComputeCaneRecordHash 固定黄金向量');
const canePrev = L.caneGenesisHash();
const canePayload = Buffer.alloc(16);
for (let i = 0; i < 16; i++) canePayload[i] = i;
const caneHash = L.computeCaneRecordHash(canePrev, 1, 1000, 1, canePayload);
eq('cane record hash', caneHash, '743d0546c62e49aeaea802182ddcfaa71af36719e9dc7fb36d3a083e6d0c0dee');

// ============================================================
// 3. bizflow 域 sampleRecord 确定性 + 链式
// ============================================================
console.log('\n[3] bizflow 域 sampleRecord 确定性 + 链式哈希');

// TestComputeRecordHash_Deterministic（ledger_test.go:26-35）
const a = sampleRecord('', 1);
const b = sampleRecord('', 1);
eq('sampleRecord 确定性', a, b);
check('sha256 hex length', a.length === 64);
console.log('  [info] sampleRecord("",1) hash =', a);

// TestComputeRecordHash_ChainLinks（ledger_test.go:37-50）
const genesis = sampleRecord('', 1);       // 首条
const r2 = sampleRecord(genesis, 2);       // 第二条 prev = genesis
const r2Again = sampleRecord(genesis, 2);
eq('同 prev+seq 产出相同 hash', r2, r2Again);
console.log('  [info] sampleRecord(genesis,2) hash =', r2);

// 改变 prev 必须改变 hash（链式依赖）
const r2Broken = sampleRecord('deadbeef', 2);
check('改变 prev_hash 必须改变 hash', r2Broken !== r2);

// 改变 seq 必须改变 hash
const rSeq3 = sampleRecord(genesis, 3);
check('改变 seq 必须改变 hash', rSeq3 !== r2);

// ============================================================
// 4. VerifyContinuity（ledger_test.go:52-75）
// ============================================================
console.log('\n[4] VerifyContinuity 续链判定');

// TestVerifyContinuity_OK
const okRes = L.verifyContinuity(r2, genesis, genesis, 2, 1);
check('有效链通过', okRes.ok === true);

// TestVerifyContinuity_Broken
const break1 = L.verifyContinuity(r2, 'wrong', genesis, 2, 1);
check('prev 不符链尾 → 断链', break1.ok === false);
const break2 = L.verifyContinuity(r2, genesis, genesis, 3, 1);
check('seq 不连续 → 断链', break2.ok === false);
const break3 = L.verifyContinuity('', genesis, genesis, 2, 1);
check('空 hash → 断链', break3.ok === false);

// ============================================================
// 5. GenesisHash（ledger_test.go:77-89）
// ============================================================
console.log('\n[5] GenesisHash');
const g1 = L.genesisHash('DEV_001');
const g2 = L.genesisHash('DEV_001');
eq('同设备确定性', g1, g2);
check('不同设备不同 hash', L.genesisHash('DEV_001') !== L.genesisHash('DEV_002'));
check('sha256 hex 长度', g1.length === 64);
console.log('  [info] GenesisHash("DEV_001") =', g1);

// ============================================================
// 6. cane 域 vs bizflow 域不同输入产出不同 hash（T7 断裂点 #1，ledger_cane_test.go:31-47）
// ============================================================
console.log('\n[6] cane 域 vs bizflow 域 哈希必不同（T7 断裂点 #1）');
const canePrev2 = L.caneGenesisHash();
const canePayload2 = Buffer.alloc(16);
for (let i = 0; i < 16; i++) canePayload2[i] = i;
const caneH = L.computeCaneRecordHash(canePrev2, 1, 1000, 1, canePayload2);

const CaneTxnSize = 16;        // 对齐 ledger.go CaneTxnSize 常量
const ImplBizflow = 3;
const bfH = L.computeRecordHash(
  canePrev2, 1, 1, 1000, 1700000000000, 1,
  CaneTxnSize, ImplBizflow, '', '',
  '', '', 0, '', '', ''
);
check('cane hash != bizflow hash（T7 断裂点 #1）', caneH !== bfH);
console.log('  cane  =', caneH.slice(0, 20) + '...');
console.log('  bf    =', bfH.slice(0, 20) + '...');

// ============================================================
// 7. cane clock_trust 是 4B，不是 1B（T7 断裂点 #3）
//    验证：只改 clock_trust 值，必须产生不同 hash
// ============================================================
console.log('\n[7] cane clock_trust 4B 特性验证');
const hTrust1 = L.computeCaneRecordHash(canePrev, 1, 1000, 1, canePayload);
const hTrust256 = L.computeCaneRecordHash(canePrev, 1, 1000, 256, canePayload); // 超过 1B 范围
check('clock_trust=256 与 trust=1 产出不同 hash（证明是 4B，不是 1B 截断）', hTrust1 !== hTrust256);
const hTrustBig = L.computeCaneRecordHash(canePrev, 1, 1000, 0x80000001, canePayload); // 最高位 +1
check('clock_trust 4B 高位可置（0x80000001 vs 1 不同）', hTrust1 !== hTrustBig);

// ============================================================
// 8. 字节序列自检：手动构造 cane payload 验证长度前缀
// ============================================================
console.log('\n[8] cane payload 长度前缀验证');
// cane 输入域有 len(4 BE) ‖ payload；所以 payload 长度变化一定改 hash
const p16 = Buffer.alloc(16); for (let i = 0; i < 16; i++) p16[i] = i;
const p17 = Buffer.alloc(17); for (let i = 0; i < 17; i++) p17[i] = i;
const h16 = L.computeCaneRecordHash(canePrev, 1, 1000, 1, p16);
const h17 = L.computeCaneRecordHash(canePrev, 1, 1000, 1, p17);
check('payload 长度变化 → hash 变化（证明带长度前缀）', h16 !== h17);

// ============================================================
// 9. prevHash 空字符串 → 追加 0 字节（与 Go putHash 对齐）
// ============================================================
console.log('\n[9] 空 prevHash 追加 0 字节自检');
// 空 prev + 其余固定 → 首条 hash，与 sampleRecord('', 1) 同
const emptyPrevHash = sampleRecord('', 1);
console.log('  [info] 空 prev 首条 hash =', emptyPrevHash);
check('空 prev 首条 hash != 任意非空 prev', emptyPrevHash !== sampleRecord('00'.repeat(32), 1));

// ============================================================
// 10. 长链压力：5 条链环
// ============================================================
console.log('\n[10] 链式续链 5 条');
let curPrev = L.genesisHash('DEV-TEST');
let curHash, ok = true;
for (let i = 1; i <= 5; i++) {
  curHash = L.computeRecordHash(
    curPrev, 1, i, 1000 * i, 1700000000000 + i, 1, 0, 3, 'v0.1', '',
    'BF-TEST', `cr-${i}`, 100 * i, 'wx', 'PAID', 'SUCCESS'
  );
  const v = L.verifyContinuity(curHash, curPrev, curPrev, i, i - 1);
  if (!v.ok) ok = false;
  curPrev = curHash;
}
check('5 条链式续链全部通过 verifyContinuity', ok);

// ============================================================
// 汇总
// ============================================================
console.log('\n============================================================');
console.log(`结果：${pass} PASS / ${fail} FAIL`);
if (failLog.length) {
  console.log('失败项：');
  for (const f of failLog) console.log('  -', f);
  process.exit(1);
} else {
  console.log('全部通过 ✓');
  process.exit(0);
}
