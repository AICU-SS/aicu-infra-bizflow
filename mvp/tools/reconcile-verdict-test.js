'use strict';
/**
 * reconcile-verdict-test.js — Go reconcile_test.go 黄金向量对齐测试
 *
 * 覆盖：
 *   - Go 全部 6 个三类结论场景 + 1 个 EvidencePass
 *   - buildProof 断链 / stale / 空链边界
 *   - decideVerdict verifyResult 所有值边界
 *   - module 常量一致性
 *
 * 运行：node mvp/tools/reconcile-verdict-test.js
 */

const assert = require('assert');
const path = require('path');
const {
  CONFIRMED, ABSENT, PENDING, CLOCK_TRUST_STALE, TRACE_FLOW_DONE,
  buildProof, decideVerdict,
} = require('../lib/reconcile-verdict.js');

// 复用 ledger-hash 构造和 Go 一致的哈希链
const { computeRecordHash, genesisHash } = require('../lib/ledger-hash.js');

// ---------- test harness ----------
let passed = 0;
let failed = 0;
function t(name, fn) {
  try {
    fn();
    console.log('  ✅ ' + name);
    passed++;
  } catch (e) {
    console.log('  ❌ ' + name);
    console.log('     ' + (e.message || e));
    failed++;
  }
}

function runGroup(title, fn) {
  console.log('\n📦 ' + title);
  fn();
}

// ---------- helpers ----------

/**
 * mkRec — 模拟 Go mkLedgerRec（reconcile_test.go L195-203）
 * 生成一条带正确 hash 的记录（用于构造合法链）
 */
function mkRec(deviceID, bizFlowID, clientReqID, seq, prevHash, clockTrust) {
  const tsUptimeMs = Number(seq) * 1000;
  const r = {
    deviceID, bizFlowID, clientReqID,
    seq, version: 1, tsUptimeMs, clockTrust,
    prevHash, len: 0, implID: 2, implBuildTag: '', configHash: '',
    amountFen: 1000, payType: 'wechat', flowState: 'paid', txnResult: 'ok',
  };
  r.hash = computeRecordHash(
    r.prevHash, r.version, r.seq, r.tsUptimeMs, 0,
    r.clockTrust, r.len, r.implID, r.implBuildTag, r.configHash,
    r.bizFlowID, r.clientReqID, r.amountFen, r.payType, r.flowState, r.txnResult
  );
  return r;
}

/** seedChain — 两笔连续记录（与 Go reconcile_test.go seedChain 同构） */
function seedChain() {
  const genesis = genesisHash('DEV_A');
  const r1 = mkRec('DEV_A', 'BF1', 'CR1', 1, genesis, 1);
  const r2 = mkRec('DEV_A', 'BF2', 'CR2', 2, r1.hash, 1);
  return { genesis, recs: [r1, r2], target: r2 };
}

// ====================================================================
// 模块常量检查
// ====================================================================
runGroup('模块常量', () => {
  t('CONFIRMED', () => assert.strictEqual(CONFIRMED, 'CONFIRMED'));
  t('ABSENT', () => assert.strictEqual(ABSENT, 'ABSENT'));
  t('PENDING', () => assert.strictEqual(PENDING, 'PENDING'));
  t('CLOCK_TRUST_STALE = 0', () => assert.strictEqual(CLOCK_TRUST_STALE, 0));
  t('TRACE_FLOW_DONE = "done"', () => assert.strictEqual(TRACE_FLOW_DONE, 'done'));
});

// ====================================================================
// buildProof — 正常链（Go seedChain + anchor=null，从 genesis 回溯）
// ====================================================================
runGroup('buildProof 正常链（anchor=null，从 genesis 开始）', () => {
  const { genesis, recs } = seedChain();
  const chain = recs.map(r => ({
    prevHash: r.prevHash, hash: r.hash, clockTrust: r.clockTrust, seq: r.seq,
  }));

  const { chainOK, proof } = buildProof(chain, null, genesis, 0, 'none');

  t('chainOK = true', () => assert.strictEqual(chainOK, true));
  t('hashChain 长度 = 2', () => assert.strictEqual(proof.hashChain.length, 2));
  t('hashChain[0] = rec1.hash', () => assert.strictEqual(proof.hashChain[0], recs[0].hash));
  t('hashChain[1] = rec2.hash', () => assert.strictEqual(proof.hashChain[1], recs[1].hash));
  t('seqRange = [1, 2]', () => assert.deepStrictEqual(proof.seqRange, [1, 2]));
  t('chainTailHash = rec2.hash', () => assert.strictEqual(proof.chainTailHash, recs[1].hash));
  t('clockTrustBreak = []', () => assert.deepStrictEqual(proof.clockTrustBreak, []));
  t('staleRecords = []', () => assert.deepStrictEqual(proof.staleRecords, []));
  t('verifyIdx = 0', () => assert.strictEqual(proof.verifyIdx, 0));
  t('verifyResult = "none"', () => assert.strictEqual(proof.verifyResult, 'none'));
});

// ====================================================================
// buildProof — 带 anchor（从 anchor.chainTailHash 开始，只回溯新段）
// ====================================================================
runGroup('buildProof 带 anchor（从 anchor 开始回溯）', () => {
  const { recs } = seedChain();
  // 假设 anchor 已经到 seq1
  const anchor = { chainTailSeq: 1, chainTailHash: recs[0].hash };
  // chain 只有 seq2 一条（从 anchor 之后）
  const chain = [
    { prevHash: recs[1].prevHash, hash: recs[1].hash, clockTrust: recs[1].clockTrust, seq: recs[1].seq },
  ];

  const { chainOK, proof } = buildProof(chain, anchor, 'unused-genesis', 0, 'pass');

  t('chainOK = true', () => assert.strictEqual(chainOK, true));
  t('hashChain 长度 = 1', () => assert.strictEqual(proof.hashChain.length, 1));
  t('seqRange = [2, 2]', () => assert.deepStrictEqual(proof.seqRange, [2, 2]));
  t('chainTailHash = rec2.hash', () => assert.strictEqual(proof.chainTailHash, recs[1].hash));
});

// ====================================================================
// buildProof — 断链检测（prevHash != expectPrev）
// ====================================================================
runGroup('buildProof 断链检测（prevHash 被篡改）', () => {
  const { genesis, recs } = seedChain();
  const brokenHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const chain = [
    { prevHash: recs[0].prevHash, hash: recs[0].hash, clockTrust: recs[0].clockTrust, seq: recs[0].seq },
    // seq2 的 prevHash 被篡改成 deadbeef（与 Go TestReconcile_Absent_BrokenChain 同构）
    { prevHash: brokenHash, hash: recs[1].hash, clockTrust: recs[1].clockTrust, seq: recs[1].seq },
  ];

  const { chainOK, proof } = buildProof(chain, null, genesis, 0, 'none');

  t('chainOK = false', () => assert.strictEqual(chainOK, false));
  t('clockTrustBreak = [2]', () => assert.deepStrictEqual(proof.clockTrustBreak, [2]));
  t('hashChain 仍然完整', () => assert.strictEqual(proof.hashChain.length, 2));
});

// ====================================================================
// buildProof — stale 检测（clockTrust === 0）
// ====================================================================
runGroup('buildProof stale 检测（clockTrust = 0）', () => {
  const { genesis, recs } = seedChain();
  // 把 seq2 设为 stale（与 Go TestReconcile_Pending_Stale 同构）
  recs[1].clockTrust = 0;
  const chain = recs.map(r => ({
    prevHash: r.prevHash, hash: r.hash, clockTrust: r.clockTrust, seq: r.seq,
  }));

  const { chainOK, proof } = buildProof(chain, null, genesis, 0, 'none');

  t('chainOK = true（stale 不等于断链）', () => assert.strictEqual(chainOK, true));
  t('staleRecords = [2]', () => assert.deepStrictEqual(proof.staleRecords, [2]));
  t('hashChain 完整', () => assert.strictEqual(proof.hashChain.length, 2));
});

// ====================================================================
// buildProof — 空链边界
// ====================================================================
runGroup('buildProof 空链边界', () => {
  const { chainOK, proof } = buildProof([], null, 'whatever', 0, 'none');

  t('chainOK = true（无链即无断）', () => assert.strictEqual(chainOK, true));
  t('hashChain = []', () => assert.deepStrictEqual(proof.hashChain, []));
  t('seqRange = null', () => assert.strictEqual(proof.seqRange, null));
  t('chainTailHash = ""', () => assert.strictEqual(proof.chainTailHash, ''));
  t('clockTrustBreak = []', () => assert.deepStrictEqual(proof.clockTrustBreak, []));
  t('staleRecords = []', () => assert.deepStrictEqual(proof.staleRecords, []));
});

// ====================================================================
// decideVerdict — 6 个 switch case 优先级
// ====================================================================
runGroup('decideVerdict case1: !recFound → ABSENT', () => {
  t('recFound=false → ABSENT（忽略其他所有字段）', () => {
    assert.strictEqual(decideVerdict({
      recFound: false, complete: true, chainOK: false,
      verifyResult: 'pass', staleRecords: [1, 2, 3],
    }), ABSENT);
  });
});

runGroup('decideVerdict case2: !chainOK → ABSENT', () => {
  t('chainOK=false → ABSENT（优先级高于 verifyResult / stale / complete）', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: false,
      verifyResult: 'pass', staleRecords: [],
    }), ABSENT);
  });
});

runGroup('decideVerdict case3: verifyResult=="fail" → ABSENT', () => {
  t('verifyResult="fail" → ABSENT', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'fail', staleRecords: [],
    }), ABSENT);
  });
});

runGroup('decideVerdict case3b: verifyResult=="bad_key" → ABSENT', () => {
  t('verifyResult="bad_key" → ABSENT', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'bad_key', staleRecords: [],
    }), ABSENT);
  });
});

runGroup('decideVerdict case4: staleRecords 非空 → PENDING', () => {
  t('staleRecords=[2] → PENDING（优先级高于 complete）', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'pass', staleRecords: [2],
    }), PENDING);
  });
  t('staleRecords=[] → 不触发 PENDING（继续往下）', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'pass', staleRecords: [],
    }), CONFIRMED);
  });
});

runGroup('decideVerdict case5: complete → CONFIRMED', () => {
  t('complete=true, verifyResult="none" → CONFIRMED', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'none', staleRecords: [],
    }), CONFIRMED);
  });
  t('complete=true, verifyResult="pass" → CONFIRMED', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'pass', staleRecords: [],
    }), CONFIRMED);
  });
  t('complete=true, verifyResult="no_key" → CONFIRMED（no_key 既不是 fail 也不是 bad_key）', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: true, chainOK: true,
      verifyResult: 'no_key', staleRecords: [],
    }), CONFIRMED);
  });
});

runGroup('decideVerdict case6 default: 未到 Complete → PENDING', () => {
  t('complete=false → PENDING', () => {
    assert.strictEqual(decideVerdict({
      recFound: true, complete: false, chainOK: true,
      verifyResult: 'pass', staleRecords: [],
    }), PENDING);
  });
});

// ====================================================================
// decideVerdict — verifyResult 所有值完整边界
// ====================================================================
runGroup('decideVerdict verifyResult 5 种值 × 不同前置条件', () => {
  const baseOK = { recFound: true, chainOK: true, staleRecords: [] };

  t('"none" + complete=true → CONFIRMED', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: true, verifyResult: 'none' }), CONFIRMED));
  t('"none" + complete=false → PENDING', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: false, verifyResult: 'none' }), PENDING));
  t('"pass" + complete=true → CONFIRMED', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: true, verifyResult: 'pass' }), CONFIRMED));
  t('"pass" + complete=false → PENDING', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: false, verifyResult: 'pass' }), PENDING));
  t('"fail" 无论 complete → ABSENT', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: true, verifyResult: 'fail' }), ABSENT));
  t('"bad_key" 无论 complete → ABSENT', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: true, verifyResult: 'bad_key' }), ABSENT));
  t('"no_key" + complete=true → CONFIRMED', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: true, verifyResult: 'no_key' }), CONFIRMED));
  t('"no_key" + complete=false → PENDING', () =>
    assert.strictEqual(decideVerdict({ ...baseOK, complete: false, verifyResult: 'no_key' }), PENDING));
});

// ====================================================================
// Go 黄金向量端到端（reconcile_test.go 7 例）
// ====================================================================

/**
 * 从 Go reconcile_test.go 提取的黄金向量：
 *   输入上下文（recFound/complete/chain/verifyResult）+ 期望 verdict
 *   其中 chain 的 hash 由 computeRecordHash 保证与 Go 一致
 */

function extractContextFromSeed(seed, opts = {}) {
  const { genesis, recs } = seed;
  // 默认 chain 包含所有 recs，从 genesis 开始回溯
  let chain = recs.map(r => ({
    prevHash: r.prevHash, hash: r.hash, clockTrust: r.clockTrust, seq: r.seq,
  }));
  // anchor 默认 null（与 Go seedChain 一致："模拟已摄入；锚点由 reconcile 从创世起回溯"）
  let anchor = null;

  if (opts.breakChainAt != null) {
    // 把指定 seq 的 prevHash 改成死值
    const idx = chain.findIndex(c => c.seq === opts.breakChainAt);
    if (idx >= 0) chain[idx].prevHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  }
  if (opts.setStaleAt != null) {
    const idx = chain.findIndex(c => c.seq === opts.setStaleAt);
    if (idx >= 0) chain[idx].clockTrust = 0;
  }

  return { genesis, chain, anchor };
}

runGroup('Go 黄金向量 #1: TestReconcile_Confirmed', () => {
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed);
  // recFound=true (BF2 存在)，complete=true，chainOK=true，verifyResult="none"
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'none');
  const verdict = decideVerdict({
    recFound: true, complete: true, chainOK,
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });

  t('verdict = CONFIRMED', () => assert.strictEqual(verdict, CONFIRMED));
  t('hashChain.length = 2', () => assert.strictEqual(proof.hashChain.length, 2));
});

runGroup('Go 黄金向量 #2: TestReconcile_Absent_NoRecord', () => {
  // recFound=false 直接走 case1，不需要 buildProof
  const verdict = decideVerdict({
    recFound: false, complete: false, chainOK: true,
    verifyResult: 'none', staleRecords: [],
  });
  t('verdict = ABSENT', () => assert.strictEqual(verdict, ABSENT));
});

runGroup('Go 黄金向量 #3: TestReconcile_Pending_NotComplete', () => {
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed);
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'none');
  const verdict = decideVerdict({
    recFound: true, complete: false, chainOK, // complete=false（status="paid" 而非 "done"）
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });
  t('verdict = PENDING（未到 Complete）', () => assert.strictEqual(verdict, PENDING));
});

runGroup('Go 黄金向量 #4: TestReconcile_Pending_Stale', () => {
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed, { setStaleAt: 2 }); // seq2 被改成 stale
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'none');
  const verdict = decideVerdict({
    recFound: true, complete: true, chainOK,
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });

  t('verdict = PENDING（staleRecords 非空）', () => assert.strictEqual(verdict, PENDING));
  t('staleRecords 长度 > 0', () => assert.ok(proof.staleRecords.length > 0));
  t('staleRecords = [2]', () => assert.deepStrictEqual(proof.staleRecords, [2]));
});

runGroup('Go 黄金向量 #5: TestReconcile_Absent_BrokenChain', () => {
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed, { breakChainAt: 2 }); // seq2 prevHash 被篡改成 deadbeef
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'none');
  const verdict = decideVerdict({
    recFound: true, complete: true, chainOK,
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });

  t('chainOK = false', () => assert.strictEqual(chainOK, false));
  t('verdict = ABSENT（链断裂）', () => assert.strictEqual(verdict, ABSENT));
});

runGroup('Go 黄金向量 #6: TestReconcile_EvidenceFail', () => {
  // Go 中：提供签名但签名错误 → ledger.VerifySignature 返回 ok=false, err=nil → verifyResult="fail"
  // 或者返回 err!=nil → verifyResult="bad_key"（看 hmac-sha256-sim 的实现）
  // 这里直接用 verifyResult="fail" 复现 case3
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed);
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'fail');
  const verdict = decideVerdict({
    recFound: true, complete: true, chainOK,
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });

  t('verifyResult = "fail"', () => assert.strictEqual(proof.verifyResult, 'fail'));
  t('verdict = ABSENT（验签失败）', () => assert.strictEqual(verdict, ABSENT));
});

runGroup('Go 黄金向量 #7: TestReconcile_EvidencePass', () => {
  const seed = seedChain();
  const ctx = extractContextFromSeed(seed);
  const { chainOK, proof } = buildProof(ctx.chain, ctx.anchor, ctx.genesis, 0, 'pass');
  const verdict = decideVerdict({
    recFound: true, complete: true, chainOK,
    verifyResult: proof.verifyResult, staleRecords: proof.staleRecords,
  });

  t('verifyResult = "pass"', () => assert.strictEqual(proof.verifyResult, 'pass'));
  t('verdict = CONFIRMED', () => assert.strictEqual(verdict, CONFIRMED));
});

// ====================================================================
// 优先级覆盖：所有可能的输入组合的裁决一览
// ====================================================================
runGroup('优先级覆盖矩阵（防回归）', () => {
  // 每个条目: { recFound, chainOK, verifyResult, staleRecords, complete } → verdict
  const cases = [
    // 优先级 1: recFound
    [{ recFound: false, chainOK: false, verifyResult: 'pass', staleRecords: [1], complete: true }, ABSENT],
    // 优先级 2: chainOK
    [{ recFound: true, chainOK: false, verifyResult: 'pass', staleRecords: [], complete: true }, ABSENT],
    // 优先级 3: verifyResult
    [{ recFound: true, chainOK: true, verifyResult: 'fail', staleRecords: [], complete: true }, ABSENT],
    [{ recFound: true, chainOK: true, verifyResult: 'bad_key', staleRecords: [], complete: true }, ABSENT],
    // 优先级 4: staleRecords
    [{ recFound: true, chainOK: true, verifyResult: 'pass', staleRecords: [1], complete: true }, PENDING],
    // 优先级 5: complete
    [{ recFound: true, chainOK: true, verifyResult: 'pass', staleRecords: [], complete: true }, CONFIRMED],
    [{ recFound: true, chainOK: true, verifyResult: 'none', staleRecords: [], complete: true }, CONFIRMED],
    [{ recFound: true, chainOK: true, verifyResult: 'no_key', staleRecords: [], complete: true }, CONFIRMED],
    // 优先级 6: default
    [{ recFound: true, chainOK: true, verifyResult: 'pass', staleRecords: [], complete: false }, PENDING],
    [{ recFound: true, chainOK: true, verifyResult: 'none', staleRecords: [], complete: false }, PENDING],
  ];

  for (const [input, expected] of cases) {
    const got = decideVerdict(input);
    t(JSON.stringify(input) + ' → ' + expected, () => assert.strictEqual(got, expected));
  }
});

// ====================================================================
// 汇总
// ====================================================================
console.log('\n========================================');
console.log(`📊 结果: ${passed} passed, ${failed} failed`);
console.log('========================================');

if (failed > 0) {
  process.exit(1);
} else {
  console.log('\n🎉 ALL TESTS PASSED');
}
