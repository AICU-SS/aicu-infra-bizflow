'use strict';
/**
 * reconcile-verdict.js — Go reconcile.go 对账三态判定 + Proof 构造（纯逻辑翻译）
 *
 * 范围：reconcile.go 常量 + L111-142 Proof 构造 + L161-175 三态判定
 * DB 查询（定位 rec/chain/anchor/key）留在 Go 传输层。
 *
 * 零依赖；账本哈希已独立翻在 mvp/lib/ledger-hash.js，此文件不调账本模块。
 */

// ---------- 常量 ----------

// 对账三态（T4 §5.2，与 cane C5 同构：PENDING 不猜）
const CONFIRMED = 'CONFIRMED';
const ABSENT = 'ABSENT';
const PENDING = 'PENDING';

// clockTrustStale — 时钟不可信（方向 A §3.1：0=stale）
const CLOCK_TRUST_STALE = 0;

// traceFlowDone — 业务终态（cashier.go stepToStatus(StepDone)="done"）
const TRACE_FLOW_DONE = 'done';

// ---------- Proof 构造（go L111-142）----------

/**
 * buildProof — 遍历链 + stale 判定 + 断链检测
 *
 * 复现 Go reconcile.go L111-142 的纯逻辑部分：
 *   for each c in chain:
 *     if c.PrevHash != expectPrev → chainOK=false, clockBreak += c.Seq
 *     expectPrev = c.Hash
 *     proof.HashChain += c.Hash
 *     if c.ClockTrust == 0 → staleRecords += c.Seq
 *   proof.SeqRange = [first.Seq, last.Seq]
 *   proof.ChainTailHash = last.Hash
 *
 * @param {Array}  chain       [{prevHash, hash, clockTrust, seq}, ...] 按 seq 升序
 * @param {object|null} anchor {chainTailSeq, chainTailHash} 或 null
 * @param {string} genesisHash 当 anchor 为 null 时的初始 expectPrev（来自 ledger.genesisHash）
 * @param {number} verifyIdx   举证层公钥索引（直接透传到 proof.verifyIdx）
 * @param {string} verifyResult 举证层验签结果（直接透传到 proof.verifyResult）
 * @returns {{ chainOK: boolean, proof: object }}
 *   proof = {
 *     seqRange: [number, number] | null,
 *     hashChain: string[],
 *     chainTailHash: string,
 *     clockTrustBreak: number[],
 *     staleRecords: number[],
 *     verifyIdx: number,
 *     verifyResult: string,
 *   }
 */
function buildProof(chain, anchor, genesisHash, verifyIdx, verifyResult) {
  const proof = {
    seqRange: null,
    hashChain: [],
    chainTailHash: '',
    clockTrustBreak: [],
    staleRecords: [],
    verifyIdx: verifyIdx || 0,
    verifyResult: verifyResult || 'none',
  };

  if (!chain || chain.length === 0) {
    // recFound=false 的情况：chain 为空，不做遍历
    return { chainOK: true, proof };
  }

  // 确定初始 expectPrev（Go L115-120）
  let expectPrev;
  if (anchor != null && anchor.chainTailHash != null) {
    expectPrev = anchor.chainTailHash;
  } else {
    expectPrev = genesisHash;
  }

  let chainOK = true;

  for (const c of chain) {
    // 断链检测
    if (c.prevHash !== expectPrev) {
      chainOK = false;
      proof.clockTrustBreak.push(Number(c.seq));
    }

    expectPrev = c.hash;
    proof.hashChain.push(c.hash);

    // stale 检测（clockTrust === 0）
    if (c.clockTrust === CLOCK_TRUST_STALE) {
      proof.staleRecords.push(Number(c.seq));
    }
  }

  // SeqRange + ChainTailHash（Go L136-139）
  proof.seqRange = [Number(chain[0].seq), Number(chain[chain.length - 1].seq)];
  proof.chainTailHash = chain[chain.length - 1].hash;

  return { chainOK, proof };
}

// ---------- 三态判定（go L161-175）----------

/**
 * decideVerdict — 核心三态判定（6 个 switch case，优先级严格对齐 Go）
 *
 *   switch:
 *   case !recFound → ABSENT
 *   case !chainOK → ABSENT
 *   case verifyResult=="fail" || verifyResult=="bad_key" → ABSENT
 *   case staleRecords.length > 0 → PENDING
 *   case complete → CONFIRMED
 *   default → PENDING
 *
 * @param {{
 *   recFound: boolean,
 *   complete: boolean,
 *   chainOK: boolean,
 *   verifyResult: string,
 *   staleRecords: number[]
 * }} input
 * @returns {string} CONFIRMED | ABSENT | PENDING
 */
function decideVerdict(input) {
  const { recFound, complete, chainOK, verifyResult, staleRecords } = input;

  // case 1: 云端无记录 → ABSENT
  if (!recFound) return ABSENT;

  // case 2: 链断裂无法定态 → ABSENT
  if (!chainOK) return ABSENT;

  // case 3: 验签不通过 → ABSENT
  if (verifyResult === 'fail' || verifyResult === 'bad_key') return ABSENT;

  // case 4: stale 超阈 → PENDING（信息不足，不猜）
  if (staleRecords && staleRecords.length > 0) return PENDING;

  // case 5: 有 Complete 终态 + 链连续 + 验签通过/未验 → CONFIRMED
  if (complete) return CONFIRMED;

  // case 6 default: 有记录、链连续、但未到 Complete → PENDING
  return PENDING;
}

module.exports = {
  // 常量
  CONFIRMED,
  ABSENT,
  PENDING,
  CLOCK_TRUST_STALE,
  TRACE_FLOW_DONE,
  // 纯函数
  buildProof,
  decideVerdict,
};
