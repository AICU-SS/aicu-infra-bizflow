'use strict';
/*
 * BizFlow MVP · 单进程服务端（零依赖）
 *   - 静态文件：public/
 *   - WebSocket：/ws（手写 RFC6455，服务端→客户端不打码）
 *   - 语义来源：本仓上层的 Go 实现（E:\code\AICU-SS\bizflow-server\internal，步进表 / 签名域 / 哈希链 / 租户边界）
 *   - 本文件位于该仓的 mvp/ 子目录；所有路径按 __dirname 定位，与启动时的工作目录无关
 *
 * 设计原则：默认全部按「正确语义」实现；9 个缺陷开关（H01..H11）打开后复现原仓缺陷。
 * 每个开关的出处见 doc/协议与UI契约.md §5。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dbx = require('./lib/db');
const store = require('./lib/store');
const SM = require('./lib/statemachine');
const httpapi = require('./lib/httpapi');

const PORT_BASE = Number(process.env.PORT || 8787);
const PUB = path.join(__dirname, 'public');

/* ============================== 1. 固定数据 ============================== */
const TENANTS = [
  { id: 'T1', name: '晨光便利店', type: 'mall_self' },
  { id: 'T2', name: '海味档', type: 'external_op' },
];
const DEVICES = [
  { id: 'DEV-A1', name: '收银台 A1', tenant_id: 'T1', secret: 'sk-a1-7f3c91d2e5', registered: true },
  { id: 'DEV-A2', name: '收银台 A2', tenant_id: 'T1', secret: 'sk-a2-2b8e40c1f7', registered: true },
  { id: 'DEV-B1', name: '档口机 B1', tenant_id: 'T2', secret: 'sk-b1-9d1a55e3c2', registered: true },
  { id: 'DEV-B2', name: '档口机 B2', tenant_id: 'T2', secret: 'sk-b2-4c7f02a9d8', registered: true },
  { id: 'DEV-X9', name: '未注册设备', tenant_id: null, secret: null, registered: false },
  { id: 'DEV-GAME', name: '小游戏接入端', tenant_id: 'T1', secret: 'sk-game-5e1c8b73a0', registered: true },
];
const FLAGS = ['H01', 'H02', 'H03', 'H04', 'H05', 'H06', 'H07', 'H09', 'H11'];
const STEP = SM.STEP;
const STEP_NAME = SM.STEP_NAME;
const canTransition = SM.canTransition;
const alreadyReached = SM.alreadyReached;
const NONCE_TTL_MS = 600 * 1000;
const TS_WINDOW_S = 300;

/* ============================== 2. 全局状态（业务数据在 SQLite，S 只放瞬时观测） ============================== */
// 注意：流水 / 订单 / 账本 / 钩子留痕 / 统计 / nonce 全部落库，S 里不再持有这些，
//       S 只保留开关、日志、计数（计数是观测口径，重启即归零，不进库）。
let S;
function resetState(keepMode) {
  const mode = keepMode && S ? { ...S.mode } : {};
  for (const f of FLAGS) if (mode[f] === undefined) mode[f] = false;
  S = {
    mode,
    logs: [],
    counters: { sent: 0, acked: 0, deduped: 0, rejected: 0, accepted: 0, steps_ok: 0, steps_blocked: 0, weight_total: 0, weight_effective: 0 },
    seq: { log: 0, wo: 0, flow: 0 },
  };
}
resetState(false);

function modeTag() {
  const on = FLAGS.filter((f) => S.mode[f]);
  return on.length ? `缺陷×${on.length}` : '正确';
}
function log(level, plane, text, code) {
  const e = {
    seq: ++S.seq.log,
    ts: Date.now(),
    level, plane, code: code || '',
    mode: modeTag(),
    text,
  };
  S.logs.push(e);
  if (S.logs.length > 500) S.logs.splice(0, S.logs.length - 500);
  return e;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const utcDate = (t) => new Date(t === undefined ? Date.now() : t).toISOString().slice(0, 10);
const low = (s) => String(s || '').toLowerCase();

/* ============================== 3. 加密 / 哈希 ============================== */
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hmacHex = (secret, str) => crypto.createHmac('sha256', secret).update(str, 'utf8').digest('hex');
const genesis = (deviceId) => sha256Hex(deviceId + 'genesis');

const U8 = (n) => Buffer.from([n & 0xff]);
const U32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const U64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.trunc(n))); return b; };

// 契约 §3.2：必须与浏览器端逐字节一致
function payloadDigest(records) {
  const s = records
    .map((r) => [r.seq, r.biz_flow_id, r.client_req_id, r.amount_fen, r.pay_type, r.flow_state, r.txn_result, r.prev_hash, r.hash].join('~'))
    .join(';');
  return sha256Hex(s);
}

// 契约 §3.1
function signInput(mode, env, body) {
  if (mode.H03) {
    // 原仓：字符串直接拼接、无分隔符、不含载荷（internal/mqtt/verify.go:53）
    return (env.biz_flow_id || '') + (env.client_req_id || '') + (env.device_id || '') + env.ts + (env.nonce || '');
  }
  const digest = body && Array.isArray(body.records) ? payloadDigest(body.records) : '';
  const L = (s) => `${Buffer.byteLength(s, 'utf8')}:${s}`;
  return 'BFV2|' + [L(env.biz_flow_id || ''), L(env.client_req_id || ''), L(env.device_id || ''), L(String(env.ts)), L(env.nonce || ''), L(digest)].join('|');
}

class HashErr extends Error {
  constructor(msg) { super(msg); this.code = 'HASH_INPUT_INVALID'; }
}

// 契约 §3.3：布局与 internal/ledger/ledger.go:56-80 一致
function recordHash(mode, rec) {
  const parts = [];
  const hexField = (h, name, bytes) => {
    if (!h) return Buffer.alloc(bytes);
    if (!/^[0-9a-fA-F]+$/.test(h) || h.length % 2 === 1) {
      if (mode.H11) return Buffer.alloc(0); // 缺陷：静默丢弃（ledger.go:44-51）
      throw new HashErr(`${name} 非法 hex：${h}`);
    }
    return Buffer.from(h, 'hex');
  };
  const strField = (s) => {
    const b = Buffer.from(String(s === undefined || s === null ? '' : s), 'utf8');
    return mode.H11 ? b : Buffer.concat([U32(b.length), b]); // 正确：长度前缀
  };
  parts.push(hexField(rec.prev_hash, 'prev_hash', 32));
  parts.push(U8(rec.version ?? 1));
  parts.push(U32(rec.seq));
  parts.push(U64(rec.ts_uptime_ms ?? 0));
  parts.push(U64(rec.ts_utc ?? 0));
  parts.push(U8(rec.clock_trust ?? 0));
  parts.push(U32(rec.len ?? 64));
  parts.push(U8(rec.impl_id ?? 3));
  parts.push(strField(rec.impl_build_tag ?? 'bizflow-mvp'));
  parts.push(hexField(rec.config_hash, 'config_hash', 32));
  parts.push(strField(rec.biz_flow_id));
  parts.push(strField(rec.client_req_id));
  parts.push(U64(rec.amount_fen ?? 0));
  parts.push(strField(rec.pay_type));
  parts.push(strField(rec.flow_state));
  parts.push(strField(rec.txn_result));
  return sha256Hex(Buffer.concat(parts));
}

/* ============================== 4. 状态机（实现见 lib/statemachine.js，此处只做转发） ============================== */
// internal/service/state_machine.go:11-22 / cashier.go:136-142 / repo.go:133-135
function nextSteps(cur) { return SM.nextSteps(cur); }

/* ============================== 5. 权限 / 签名校验 ============================== */
function findDevice(id) { return DEVICES.find((d) => d.id === id) || null; }

function checkAuth(env, body, plane) {
  const dev = findDevice(env.device_id);
  if (!dev || !dev.registered) {
    if (S.mode.H01) {
      log('bad', '权限', `H01 缺陷：设备 ${env.device_id} 不在册，跳过签名校验直接放行`, 'BYPASS');
      return { ok: true, device: { id: env.device_id, tenant_id: null, secret: null, registered: false }, bypass: true };
    }
    log('warn', '权限', `拒绝：设备 ${env.device_id} 未注册`, 'UNKNOWN_DEVICE');
    return { ok: false, code: 'UNKNOWN_DEVICE', msg: `设备 ${env.device_id} 不在册` };
  }
  // ts 窗口
  const nowS = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(Number(env.ts)) || Math.abs(nowS - Number(env.ts)) > TS_WINDOW_S) {
    log('warn', '权限', `拒绝：ts=${env.ts} 超出 ±${TS_WINDOW_S}s 窗口`, 'UNAUTHORIZED');
    return { ok: false, code: 'UNAUTHORIZED', msg: `ts 超出 ±${TS_WINDOW_S}s 窗口` };
  }
  // nonce 去重（H02：原仓「空 nonce 跳过」，MVP 扩大为「去重整体旁路」以便单开关复现）
  // 落库：nonce 表的 PRIMARY KEY(device_id, nonce) 是真实约束，跨进程也拦得住
  if (!env.nonce) {
    if (!S.mode.H02) {
      log('warn', '权限', '拒绝：nonce 为空（正确模式要求 ≥8 字符）', 'BAD_REQUEST');
      return { ok: false, code: 'BAD_REQUEST', msg: 'nonce 必填' };
    }
    log('bad', '权限', 'H02 缺陷：nonce 为空，跳过防重放', 'BYPASS');
  } else {
    const nr = store.useNonce(env.device_id, env.nonce, NONCE_TTL_MS, !!S.mode.H02);
    if (nr.replay && !nr.bypassed) {
      S.counters.deduped++;
      log('warn', '权限', `拒绝：nonce ${env.nonce} 在 ${NONCE_TTL_MS / 1000}s 内已用过（重放）`, 'REPLAY_NONCE');
      return { ok: false, code: 'REPLAY_NONCE', msg: '重复 nonce（重放）' };
    }
    if (nr.replay && nr.bypassed) {
      log('bad', '权限', `H02 缺陷：nonce ${env.nonce} 重复但去重被旁路，照样处理`, 'BYPASS');
    }
  }
  // 签名
  const want = hmacHex(dev.secret, signInput(S.mode, env, body));
  if (low(want) !== low(env.sign || '')) {
    log('warn', '权限', `拒绝：签名不匹配（期望 ${want.slice(0, 8)}… 收到 ${String(env.sign || '').slice(0, 8)}…）`, 'UNAUTHORIZED');
    return { ok: false, code: 'UNAUTHORIZED', msg: '签名不匹配' };
  }
  return { ok: true, device: dev };
}

/* ============================== 6. 流水（落库，读写都过 store） ============================== */
const newBizFlowId = () => store.rid('BF');
function flowOf(id) { return store.getFlow(id); }
function hookCounts() {
  // 一次查全：biz_flow_id -> {insurance, stat, reconcile}
  const m = new Map();
  for (const r of dbx.all(`SELECT biz_flow_id, order_type, COUNT(*) AS c FROM work_order
      WHERE order_type IN ('insurance','insurance_routed','stat','reconcile') GROUP BY biz_flow_id, order_type`)) {
    if (!m.has(r.biz_flow_id)) m.set(r.biz_flow_id, { insurance: 0, stat: 0, reconcile: 0 });
    const h = m.get(r.biz_flow_id);
    if (r.order_type === 'insurance' || r.order_type === 'insurance_routed') h.insurance += r.c;
    else if (r.order_type === 'stat') h.stat += r.c;
    else if (r.order_type === 'reconcile') h.reconcile += r.c;
  }
  return m;
}
function publicFlow(f, hm) {
  const h = (hm && hm.get(f.biz_flow_id)) || { insurance: 0, stat: 0, reconcile: 0 };
  return {
    biz_flow_id: f.biz_flow_id, client_req_id: f.client_req_id, device_id: f.device_id,
    tenant_id: f.tenant_id, amount_fen: f.amount_fen, pay_type: f.pay_type, operator: f.operator,
    status: f.status, biz_step: f.biz_step, create_ts: f.create_ts, complete_ts: f.complete_ts,
    product_id: f.product_id || null, account_id: f.account_id || null, qty: f.qty || 1,
    hooks: { ...h }, last_code: f.last_code || '',
  };
}

function advanceStep(flow, to, via) {
  const r = store.casAdvance(flow.biz_flow_id, to, via);
  if (r.code === 'OK_NOOP') {
    log('info', '状态', `${flow.biz_flow_id} 已在 ${STEP_NAME[r.step] ?? STEP_NAME[flow.biz_step]}，推进到 ${STEP_NAME[to]} 视为幂等空操作`, 'OK_NOOP');
    return { ok: true, code: 'OK_NOOP', msg: '幂等空操作', step: r.step };
  }
  if (r.code === 'STEP_INVALID') {
    S.counters.steps_blocked++;
    S.counters.rejected++;
    log('warn', '状态', `${flow.biz_flow_id} 非法跃迁 ${STEP_NAME[r.from]} → ${STEP_NAME[to]}（via ${via}）被拦截`, 'STEP_INVALID');
    return { ok: false, code: 'STEP_INVALID', msg: `不允许 ${STEP_NAME[r.from]} → ${STEP_NAME[to]}` };
  }
  if (r.code === 'STEP_CONFLICT') return { ok: false, code: 'STEP_CONFLICT', msg: 'CAS 未命中（并发推进）' };
  if (r.code === 'FLOW_NOT_FOUND') return { ok: false, code: 'FLOW_NOT_FOUND', msg: '流水不存在' };
  flow.biz_step = r.step;
  flow.status = STEP_NAME[r.step];
  if (r.step === STEP.DONE) flow.complete_ts = Date.now();
  S.counters.steps_ok++;
  log('ok', '状态', `${flow.biz_flow_id} ${STEP_NAME[r.from]} → ${STEP_NAME[r.step]}（via ${via}）`, 'OK');
  return { ok: true, code: 'OK', step: r.step };
}

/* ============================== 7. 钩子链（保险→统计→对账，落库） ============================== */
function addWO(o) { const r = store.addWorkOrder(o); return r.ok; }
function hasMark(bizFlowId, type) { return store.hasMark(bizFlowId, type); }

function hookInsurance(flow) {
  // 缺陷 H06：守卫查 'insurance'，但成功路径写的是 'insurance_routed' → 守卫永远 0（router.go:96-105）
  // 落库后：要真能写第二条，必须 H07 同时打开（work_order 的唯一索引被物理 DROP）
  const guardType = 'insurance';
  if (S.mode.H06) {
    if (!hasMark(flow.biz_flow_id, guardType)) {
      const w = store.addWorkOrder({
        biz_flow_id: flow.biz_flow_id, device_id: flow.device_id, order_type: 'insurance_routed',
        content: `投保成功（缺陷路径）`,
      });
      if (!w.ok && w.duplicate) {
        log('info', '钩子', `${flow.biz_flow_id} 留痕唯一索引拦住重复投保（H07 未开，未双计）`, 'OK_NOOP');
        return;
      }
      const n = store.countMark(flow.biz_flow_id, ['insurance', 'insurance_routed']);
      flow.hooks = flow.hooks || {};
      flow.hooks.insurance = n;
      log('bad', '钩子', `H06 缺陷：${flow.biz_flow_id} 再次投保（守卫查 'insurance'，实际只写 'insurance_routed'）`, 'DEFECT');
    }
  } else {
    if (!hasMark(flow.biz_flow_id, guardType)) {
      store.addWorkOrder({ biz_flow_id: flow.biz_flow_id, device_id: flow.device_id, order_type: 'insurance', content: `投保成功（第 1 次）` });
      flow.hooks = flow.hooks || {};
      flow.hooks.insurance = store.countMark(flow.biz_flow_id, ['insurance', 'insurance_routed']);
      log('ok', '钩子', `${flow.biz_flow_id} 投保 1 次，已写 insurance 留痕`, 'OK');
    } else {
      log('info', '钩子', `${flow.biz_flow_id} 已投保过，跳过`, 'OK_NOOP');
    }
  }
}

async function hookStat(flow) {
  const day = utcDate();
  if (hasMark(flow.biz_flow_id, 'stat')) {
    log('info', '钩子', `${flow.biz_flow_id} 统计留痕已存在，跳过累加`, 'OK_NOOP');
    return;
  }
  if (S.mode.H07) await sleep(40); // 让位：并发时两个调用都通过了上面的守卫（缺陷窗口）
  const r = store.statApply(flow.biz_flow_id, flow.device_id, flow.tenant_id, day, flow.amount_fen, { guard: !S.mode.H07 });
  if (r.code === 'OK_NOOP') {
    log('info', '钩子', `${flow.biz_flow_id} 统计留痕已存在，跳过累加`, 'OK_NOOP');
    return;
  }
  flow.hooks = flow.hooks || {};
  flow.hooks.stat = (flow.hooks.stat || 0) + 1;
  log(S.mode.H07 ? 'bad' : 'ok', '钩子',
    `${flow.biz_flow_id} 统计累加 ${flow.amount_fen} 分（${flow.tenant_id} 当日合计 ${r.row.amount_fen} 分）`,
    S.mode.H07 ? 'DEFECT' : 'OK');
}

function hookReconcile(flow) {
  if (hasMark(flow.biz_flow_id, 'reconcile')) return;
  const w = store.addWorkOrder({ biz_flow_id: flow.biz_flow_id, device_id: flow.device_id, order_type: 'reconcile', content: `待对账：${flow.amount_fen} 分 / ${flow.pay_type}` });
  if (!w.ok && w.duplicate) return;
  flow.hooks = flow.hooks || {};
  flow.hooks.reconcile = 1;
  log('ok', '钩子', `${flow.biz_flow_id} 写待对账工单`, 'OK');
}

async function runHooks(flow) {
  for (const fn of [hookInsurance, hookStat, hookReconcile]) {
    try { await fn(flow); }
    catch (e) {
      addWO({ biz_flow_id: flow.biz_flow_id, device_id: flow.device_id, order_type: 'abnormal_hook', content: `hook 异常：${e.message}` });
      log('warn', '钩子', `${flow.biz_flow_id} 某钩子异常但不中断后续：${e.message}`, 'HOOK_ERROR');
    }
  }
  broadcast(); // 钩子是异步跑的，必须自己推一次快照，否则界面/客户端要等下一次请求才看到统计与投保
}
function scheduleHooks(flow) {
  setTimeout(() => { runHooks(flow).catch(() => { }); }, 0);
}

/* ============================== 8. 账本（落库 + 锚点 CAS） ============================== */
const ledgerOf = (deviceId) => store.ledgerOf(deviceId);
function auditChain(deviceId) {
  const L = store.ledgerOf(deviceId);
  const sorted = [...L.records].sort((a, b) => a.seq - b.seq);
  const broken = [];
  let expectPrev = genesis(deviceId);
  let expectSeq = 1;
  for (const r of sorted) {
    if (r.seq !== expectSeq) broken.push({ seq: r.seq, reason: `序号不连续，期望 ${expectSeq}` });
    else if (low(r.prev_hash) !== low(expectPrev)) broken.push({ seq: r.seq, reason: `prev 不指向 ${expectPrev.slice(0, 8)}…` });
    expectPrev = r.hash;
    expectSeq = r.seq + 1;
  }
  return { ok: broken.length === 0, broken };
}

async function ingestOne(deviceId, rec) {
  let computed;
  try { computed = recordHash(S.mode, rec); }
  catch (e) { return { ok: false, code: 'HASH_INPUT_INVALID', msg: e.message }; }
  if (rec.hash && low(rec.hash) !== low(computed)) {
    return { ok: false, code: 'HASH_MISMATCH', msg: `记录自检失败 seq=${rec.seq}（本端复算 ${computed.slice(0, 10)}… ≠ 上报 ${low(rec.hash).slice(0, 10)}…）` };
  }
  const anchor = store.ledgerAnchor(deviceId);
  const first = anchor.seq === 0;
  const expectPrev = first ? genesis(deviceId) : anchor.hash;
  const expectSeq = anchor.seq + 1;
  if (rec.seq !== expectSeq || low(rec.prev_hash) !== low(expectPrev)) {
    return { ok: false, code: 'BROKEN', msg: `续链失败：seq=${rec.seq}(期望${expectSeq}) prev=${String(rec.prev_hash).slice(0, 8)}(期望${String(expectPrev).slice(0, 8)})` };
  }
  const algo = S.mode.H11 ? 'v1-defect' : 'v2-correct';
  const row = {
    seq: rec.seq, hash: computed, prev_hash: rec.prev_hash,
    biz_flow_id: rec.biz_flow_id, client_req_id: rec.client_req_id,
    amount_fen: rec.amount_fen, flow_state: rec.flow_state, txn_result: rec.txn_result,
    clock_trust: rec.clock_trust ?? 0, ts_utc: rec.ts_utc, algo,
  };
  if (S.mode.H09) {
    // 缺陷：读锚点与写锚点之间让位，且不做 CAS（uk_ledger_seq 已被物理 DROP，重复 seq 能落库）
    await sleep(40);
    const r = store.appendRecord(deviceId, row, { cas: false });
    return r.ok ? { ok: true, code: 'OK', hash: computed } : { ok: false, code: r.code, msg: r.msg };
  }
  // 正确：INSERT 与锚点条件更新在同一事务，tail_seq 变了就整体失败
  const r = store.appendRecord(deviceId, row, { cas: true, expectSeq });
  return r.ok ? { ok: true, code: 'OK', hash: computed } : { ok: false, code: r.code, msg: r.msg };
}

/* ============================== 9. 业务处理 ============================== */
function ackOf(m) { return { t: 'ack', req: m.req, ok: true, code: 'OK', msg: '', data: null }; }
function fail(m, code, msg) { return { t: 'ack', req: m.req, ok: false, code, msg: msg || code, data: null }; }

async function handleInit(m) {
  if (m.__authFailed) return m.__authFailed;
  const dev = m.__device;
  const b = m.body || {};
  const amt = Number(b.amount_fen);
  if (!b.client_req_id || !Number.isInteger(amt) || amt <= 0) return fail(m, 'BAD_REQUEST', 'client_req_id 必填，amount_fen 必须为正整数');
  if (!['wx', 'alipay', 'cash'].includes(b.pay_type)) return fail(m, 'BAD_REQUEST', 'pay_type 仅 wx/alipay/cash');
  const tenant = dev.tenant_id || (m.env.device_id === 'DEV-X9' ? 'T?' : null);
  // 落库：INSERT 命中 UNIQUE(device_id, client_req_id) 就是幂等命中（缺陷模式下索引可能被 DROP，见 H06 说明）
  const r = store.createFlow({
    biz_flow_id: newBizFlowId(), client_req_id: b.client_req_id, device_id: dev.id,
    tenant_id: tenant, amount_fen: amt, pay_type: b.pay_type, operator: b.operator || 'op',
  });
  if (!r.ok) return fail(m, r.code, r.msg);
  const id = r.flow.biz_flow_id;
  if (r.code === 'OK_IDEMPOTENT') {
    log('info', '状态', `开单幂等：(${b.client_req_id}, ${dev.id}) 已存在 → ${id}`, 'OK_IDEMPOTENT');
    return { ...ackOf(m), code: 'OK_IDEMPOTENT', data: { biz_flow_id: id } };
  }
  log('ok', '状态', `开单 ${id}（${dev.id} / ${tenant} / ${amt} 分 / ${b.pay_type}）`, 'OK');
  return { ...ackOf(m), data: { biz_flow_id: id } };
}

/** 结算事务内构造一条见证记录（哈希布局与契约 §3.3 一致，prev 指向事务内读到的锚点） */
function buildLedgerRecord(anchor, order) {
  const prev = anchor.seq === 0 ? genesis(order.device_id) : anchor.hash;
  const rec = {
    version: 1, seq: anchor.seq + 1,
    ts_uptime_ms: Math.round(process.uptime() * 1000),
    ts_utc: Math.floor(Date.now() / 1000), clock_trust: 0, len: 64, impl_id: 3,
    impl_build_tag: 'bizflow-mvp', config_hash: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
    biz_flow_id: order.biz_flow_id, client_req_id: order.client_req_id,
    amount_fen: order.amount_fen, pay_type: order.pay_type,
    flow_state: STEP_NAME[order.biz_step] || 'done', txn_result: order.txn_result || 'ok',
    prev_hash: prev,
  };
  rec.hash = recordHash(S.mode, rec);
  rec.algo = S.mode.H11 ? 'v1-defect' : 'v2-correct';
  return rec;
}

function ownershipCheck(m, flow) {
  const envDev = m.env.device_id;
  const topicDev = m.env.topic_device || envDev;
  if (S.mode.H05) return { ok: true };
  if (topicDev !== envDev) return { ok: false, code: 'DEVICE_MISMATCH', msg: `主题槽位 ${topicDev} ≠ 载荷设备 ${envDev}` };
  if (flow.device_id !== envDev) return { ok: false, code: 'DEVICE_MISMATCH', msg: `流水属于 ${flow.device_id}，签名设备是 ${envDev}` };
  return { ok: true };
}

async function handleConfirm(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  const f = flowOf(b.biz_flow_id);
  if (!f) return fail(m, 'FLOW_NOT_FOUND', '流水不存在');
  const own = ownershipCheck(m, f);
  if (!own.ok) { S.counters.rejected++; log('warn', '权限', `越权推进被拦截：${own.msg}`, own.code); return fail(m, own.code, own.msg); }
  if (S.mode.H05 && (f.device_id !== m.env.device_id)) {
    log('bad', '权限', `H05 缺陷：设备 ${m.env.device_id} 推进了属于 ${f.device_id} 的 ${f.biz_flow_id}`, 'DEFECT');
  }
  // 商城订单（带商品）走「结算事务」：扣余额 + 发道具 + 1→2→3 + 账本追加，同一事务，失败整体回滚
  if (f.product_id && f.biz_step < STEP.DONE) {
    const sr = store.settleOrder(f.biz_flow_id, { mode: S.mode, buildRecord: buildLedgerRecord });
    if (!sr.ok) {
      store.setLastCode(f.biz_flow_id, sr.code);
      S.counters.rejected++;
      log('warn', '状态', `${f.biz_flow_id} 结算失败：${sr.code} ${sr.msg || ''}`, sr.code);
      return fail(m, sr.code, sr.msg);
    }
    S.counters.steps_ok += 2;
    log('ok', '结算',
      `${f.biz_flow_id} 结算完成：扣余额 ${f.amount_fen} 分 / 发道具 ${f.product_id}×${f.qty} / 账本 seq=${sr.ledger ? sr.ledger.seq : '-'}（扣款+发道具+状态+账本同一事务）`, 'OK');
    f.biz_step = STEP.DONE;
    f.status = 'done';
    f.last_code = 'OK';
    scheduleHooks(f);
    return { ...ackOf(m), data: { step: STEP.DONE, ledger: sr.ledger || null } };
  }
  // handleConfirm：Paid → Done 连推（service/mqtt.go:119-138）
  const r1 = advanceStep(f, STEP.PAID, 'confirm');
  if (!r1.ok) { f.last_code = r1.code; return fail(m, r1.code, r1.msg); }
  const r2 = advanceStep(f, STEP.DONE, 'confirm');
  if (!r2.ok) { f.last_code = r2.code; return fail(m, r2.code, r2.msg); }
  f.last_code = 'OK';
  scheduleHooks(f);
  return { ...ackOf(m), code: r1.code === 'OK_NOOP' && r2.code === 'OK_NOOP' ? 'OK_NOOP' : 'OK', data: { step: f.biz_step } };
}

async function handleStep(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  const f = flowOf(b.biz_flow_id);
  if (!f) return fail(m, 'FLOW_NOT_FOUND', '流水不存在');
  const own = ownershipCheck(m, f);
  if (!own.ok) { S.counters.rejected++; log('warn', '权限', `越权推进被拦截：${own.msg}`, own.code); return fail(m, own.code, own.msg); }
  const to = Number(b.to_step);
  if (![1, 2, 3, 9].includes(to)) return fail(m, 'BAD_REQUEST', 'to_step 仅 1/2/3/9');
  // 带商品的订单不允许用调试端点跳过结算：要 done 必须走结算事务（扣款/发道具/账本）
  if (f.product_id && to === STEP.DONE) {
    return fail(m, 'NEED_SETTLE', '商品订单必须走结算（扣余额+发道具+账本同一事务），不能用 flow.step 直接置 done');
  }
  const r = advanceStep(f, to, 'flow.step');
  if (!r.ok) { f.last_code = r.code; return fail(m, r.code, r.msg); }
  f.last_code = r.code;
  if (to === STEP.DONE) scheduleHooks(f);
  return { ...ackOf(m), code: r.code, data: { step: f.biz_step } };
}

async function handleStatusMsg(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  const f = flowOf(b.biz_flow_id);
  if (!f) return fail(m, 'FLOW_NOT_FOUND', '流水不存在');
  const own = ownershipCheck(m, f);
  if (!own.ok) return fail(m, own.code, own.msg);
  addWO({ biz_flow_id: f.biz_flow_id, device_id: f.device_id, order_type: 'status_report', content: JSON.stringify(b.data || {}) });
  log('info', '通信', `${f.biz_flow_id} 状态上报已受理（不改状态）`, 'OK');
  return ackOf(m);
}

async function handleAbnormal(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  const f = flowOf(b.biz_flow_id);
  if (!f) return fail(m, 'FLOW_NOT_FOUND', '流水不存在');
  const own = ownershipCheck(m, f);
  if (!own.ok) return fail(m, own.code, own.msg);
  const r = advanceStep(f, STEP.ABNORMAL, 'abnormal');
  if (!r.ok) return fail(m, r.code, r.msg);
  addWO({ biz_flow_id: f.biz_flow_id, device_id: f.device_id, order_type: 'device_abnormal', content: JSON.stringify(b.data || {}) });
  return ackOf(m);
}

async function handleReconcile(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  const targetDevice = b.device_id || m.env.device_id;
  // H04：举证口是否校验「被查账本」属于「签名设备」
  //   正确：签名设备必须等于被查设备，否则 DEVICE_MISMATCH
  //   缺陷：只按 biz_flow_id 取记录，谁都能读别人的链（ledger_repo.go:60-63）
  if (targetDevice !== m.env.device_id) {
    if (!S.mode.H04) {
      S.counters.rejected++;
      log('warn', '权限', `越权读举证被拦截：设备 ${m.env.device_id} 试图读 ${targetDevice} 的账本`, 'DEVICE_MISMATCH');
      return fail(m, 'DEVICE_MISMATCH', `账本属于 ${targetDevice}`);
    }
    log('bad', '权限', `H04 缺陷：设备 ${m.env.device_id} 读到了 ${targetDevice} 的举证 proof`, 'DEFECT');
  }
  const L = ledgerOf(targetDevice);
  const rec = L.records.find((r) => r.biz_flow_id === b.biz_flow_id);
  if (!rec) {
    log('warn', '账本', `对账：${b.biz_flow_id} 在 ${targetDevice} 链上无记录`, 'ABSENT');
    return { ...ackOf(m), code: 'OK', data: { verdict: 'ABSENT', proof: null } };
  }
  const anchor = L.anchor;
  const range = L.records.filter((r) => r.seq > rec.seq && r.seq <= anchor.seq).sort((a, b2) => a.seq - b2.seq);
  const empty = range.length === 0 && anchor.seq <= rec.seq;
  const verdict = empty ? 'PENDING' : (auditChain(targetDevice).ok ? 'CONFIRMED' : 'ABSENT');
  const proof = {
    from_seq: rec.seq, to_seq: anchor.seq, tail_hash: anchor.hash,
    chain: range.map((r) => ({ seq: r.seq, hash: r.hash.slice(0, 16), prev_hash: r.prev_hash.slice(0, 16) })),
    algo: rec.algo,
  };
  log(verdict === 'CONFIRMED' ? 'ok' : 'warn', '账本', `对账 ${b.biz_flow_id} → ${verdict}（链段 ${rec.seq + 1}..${anchor.seq}，${range.length} 条）`, verdict);
  return { ...ackOf(m), data: { verdict, proof, record_device: targetDevice } };
}

async function handleIngest(m) {
  if (m.__authFailed) return m.__authFailed;
  const b = m.body || {};
  if (!Array.isArray(b.records) || !b.records.length) return fail(m, 'BAD_REQUEST', 'records 不能为空');
  if (b.records.length > 20) return fail(m, 'BAD_REQUEST', '单批最多 20 条');
  const deviceId = b.device_id || m.env.device_id;
  let accepted = 0, broken = 0, failed = 0;
  const detail = [];
  for (const rec of b.records) {
    const r = await ingestOne(deviceId, rec);
    if (r.ok) { accepted++; detail.push({ seq: rec.seq, code: 'OK' }); }
    else if (r.code === 'BROKEN') {
      broken++;
      detail.push({ seq: rec.seq, code: r.code, msg: r.msg });
      addWO({ biz_flow_id: rec.biz_flow_id, device_id: deviceId, order_type: 'ledger_broken', content: r.msg });
      log('warn', '账本', `断链记录 seq=${rec.seq}：${r.msg}`, 'BROKEN');
    } else {
      failed++;
      detail.push({ seq: rec.seq, code: r.code, msg: r.msg });
      log('warn', '账本', `记录 seq=${rec.seq} 被拒：${r.code} ${r.msg || ''}`, r.code);
    }
  }
  if (accepted) log('ok', '账本', `上送 ${b.records.length} 条：接受 ${accepted} / 断链 ${broken} / 拒绝 ${failed}（设备 ${deviceId}）`, 'OK');
  return { ...ackOf(m), data: { accepted, broken, failed, detail, audit: auditChain(deviceId) } };
}

async function handleRacingIngest(m) {
  const b = m.body || {};
  const deviceId = b.device_id || m.env.device_id;
  const n = Math.max(2, Math.min(4, Number(b.count) || 2));
  const L = ledgerOf(deviceId);
  const baseSeq = L.anchor.seq + 1;
  const basePrev = L.anchor.seq === 0 ? genesis(deviceId) : L.anchor.hash;
  const recs = [];
  for (let i = 0; i < n; i++) {
    const rec = {
      version: 1, seq: baseSeq, ts_uptime_ms: 1000 + i, ts_utc: Math.floor(Date.now() / 1000),
      clock_trust: 0, len: 64, impl_id: 3, impl_build_tag: 'bizflow-mvp',
      config_hash: 'a1b2c3d4e5f60718a1b2c3d4e5f60718', biz_flow_id: `BF-RACE-${i + 1}`,
      client_req_id: `race-${i + 1}`, amount_fen: 100 * (i + 1), pay_type: 'wx',
      flow_state: 'done', txn_result: 'ok', prev_hash: basePrev,
    };
    rec.hash = recordHash(S.mode, rec);
    recs.push(rec);
  }
  log('info', '通信', `并发摄入实验：${n} 条记录同时抢 seq=${baseSeq}（设备 ${deviceId}）`, 'RACE');
  const results = await Promise.all(recs.map((rec) => ingestOne(deviceId, rec)));
  const ok = results.filter((r) => r.ok).length;
  const codes = results.map((r) => r.code);
  log(ok === 1 ? 'ok' : 'bad', '账本',
    `并发摄入结果：${ok}/${n} 条被接受（${codes.join(' / ')}）→ 链条审计 ${auditChain(deviceId).ok ? '通过' : '出现断裂'}`,
    ok === 1 ? 'OK' : 'DEFECT');
  return { ...ackOf(m), ok: ok === 1, code: ok === 1 ? 'OK' : 'ANCHOR_CONFLICT', data: { results: results.map((r) => ({ ok: r.ok, code: r.code, msg: r.msg })), audit: auditChain(deviceId) } };
}

async function handleHashLab(m) {
  const b = m.body || {};
  const mk = (id, req) => ({
    version: 1, seq: 1, ts_uptime_ms: 1000, ts_utc: 1767225600, clock_trust: 0, len: 64,
    impl_id: 3, impl_build_tag: 'bizflow-mvp', config_hash: '00112233445566770011223344556677',
    biz_flow_id: id, client_req_id: req, amount_fen: 100, pay_type: 'wx',
    flow_state: 'done', txn_result: 'ok', prev_hash: 'ff'.repeat(32),
  });
  const A = b.a || { biz_flow_id: 'AB', client_req_id: 'C' };
  const B = b.b || { biz_flow_id: 'A', client_req_id: 'BC' };
  let ha, hb, err = null;
  try { ha = recordHash(S.mode, mk(A.biz_flow_id, A.client_req_id)); hb = recordHash(S.mode, mk(B.biz_flow_id, B.client_req_id)); }
  catch (e) { err = e.message; }
  const collide = ha === hb;
  log(collide ? 'bad' : 'ok', '账本',
    `哈希实验：(${A.biz_flow_id},${A.client_req_id}) 与 (${B.biz_flow_id},${B.client_req_id}) ${collide ? '哈希相同（碰撞）' : '哈希不同'}`,
    collide ? 'DEFECT' : 'OK');
  return { ...ackOf(m), data: { a: ha || null, b: hb || null, collide, err } };
}

async function handleFlowList(m, ctx) {
  const dev = findDevice(ctx.deviceId);
  const tenant = dev ? dev.tenant_id : null;
  const hm = hookCounts();
  const list = store.listFlows(500).filter((f) => f.tenant_id === tenant).map((f) => publicFlow(f, hm));
  return { ...ackOf(m), data: { tenant_id: tenant, flows: list, total: list.length } };
}

async function handleFlowQuery(m, ctx) {
  const dev = findDevice(ctx.deviceId);
  const tenant = dev ? dev.tenant_id : null;
  const f = flowOf((m.body || {}).biz_flow_id);
  if (!f) return fail(m, 'FLOW_NOT_FOUND', '流水不存在');
  if (f.tenant_id !== tenant) {
    S.counters.rejected++;
    log('warn', '权限', `越权查询被拦截：本页租户 ${tenant} 查询 ${f.tenant_id} 的 ${f.biz_flow_id}`, 'FORBIDDEN_TENANT');
    return fail(m, 'FORBIDDEN_TENANT', `流水属于租户 ${f.tenant_id}`);
  }
  return { ...ackOf(m), data: publicFlow(f, hookCounts()) };
}

/* ============================== 10. 快照 / 广播（数据来自 SQLite） ============================== */
function snapshot(ctx) {
  const dev = findDevice(ctx.deviceId);
  const hm = hookCounts();
  const flows = store.listFlows(300).map((f) => publicFlow(f, hm));
  const ledger = {};
  const devIds = new Set([...DEVICES.map((d) => d.id)]);
  for (const r of dbx.all('SELECT DISTINCT device_id FROM ledger_record')) devIds.add(r.device_id);
  for (const id of devIds) {
    const L = store.ledgerOf(id, 300);
    if (!L.records.length) continue;
    ledger[id] = { anchor: L.anchor, records: L.records.slice(-80), audit: auditChain(id) };
  }
  return {
    now: Date.now(),
    mode: { ...S.mode },
    you: { device_id: ctx.deviceId, tenant_id: dev ? dev.tenant_id : null, registered: !!(dev && dev.registered) },
    tenants: TENANTS,
    devices: DEVICES.map((d) => ({ ...d })),
    flows: flows.slice(-120),
    workorders: store.listWorkOrders(120),
    ledger,
    stats: store.statList(),
    insurance: dbx.all(`SELECT biz_flow_id, COUNT(*) AS count FROM work_order
      WHERE order_type IN ('insurance','insurance_routed') GROUP BY biz_flow_id`),
    shop: {
      products: store.productList('T1'),
      accounts: store.accountList('T1'),
      items: store.itemList('acc-player-1'),
    },
    ad: {
      slots: store.adSlotList(),
      campaigns: store.adCampaignList(),
      today: store.adEventCount(),
      settlements: store.adSettlementList(),
    },
    db: { file: dbx.DB_FILE, orders: flows.length },
    counters: {
      ...S.counters,
      // 权重口径（MVP 自定义，见 README「简化说明」）：
      //   total     = 服务端收到的请求条数（含重复投递/重试产生的每一条到达）
      //   effective = 真正造成状态推进的次数
      weights: { total: S.counters.sent, effective: S.counters.steps_ok },
    },
    logs: S.logs.slice(-200),
  };
}
const clients = new Set();
function broadcast() {
  for (const c of clients) {
    if (c.closed) continue;
    send(c.sock, { t: 'state', state: snapshot(c.ctx) });
  }
}
function noteCounters() { S.counters.sent++; }

/* ============================== 11. 分发 ============================== */
async function dispatch(msg, ctx) {
  noteCounters();
  const t = msg.t;
  const out = (o) => { S.counters.acked++; if (o.ok) S.counters.accepted++; else S.counters.rejected++; return o; };

  if (t === 'hello') {
    const d = findDevice(msg.device_id);
    ctx.deviceId = msg.device_id;
    log('info', '通信', `设备页上线：${msg.device_id}${d ? `（${d.tenant_id}）` : '（未注册）'}`, 'HELLO');
    broadcast();
    return { t: 'welcome', you: { device_id: msg.device_id, tenant_id: d ? d.tenant_id : null }, mode: { ...S.mode }, state: snapshot(ctx) };
  }
  if (t === 'mode.set') {
    const flags = (msg.body && msg.body.flags) || msg.flags || {};
    for (const f of FLAGS) if (typeof flags[f] === 'boolean') S.mode[f] = flags[f];
    // 缺陷模式要把唯一索引从库里物理 DROP / 恢复（不是代码里假装没索引）
    const idxReport = dbx.syncDefectIndexes(S.mode);
    if (idxReport.length) {
      log('warn', '通信', `库索引随开关变更：${idxReport.map((r) => `${r.index}=${r.action}`).join(' / ')}`, 'INDEX');
    }
    log('info', '通信', `缺陷开关变更 → ${modeTag()}（${FLAGS.filter((f) => S.mode[f]).join(',') || '全部关闭'}）`, 'MODE');
    broadcast();
    return { t: 'mode', mode: { ...S.mode }, indexes: idxReport };
  }
  if (t === 'lab.reset') {
    store.reset(true);
    resetState(true);
    log('info', '通信', `实验数据已重置（库内订单/账本/统计/广告事件已清空并回填种子；模式保留：${modeTag()}）`, 'RESET');
    broadcast();
    return out({ ...ackOf(msg), code: 'OK', msg: '已重置' });
  }
  if (t === 'state.get') return { t: 'state', state: snapshot(ctx) };
  if (t === 'ping') return { t: 'pong', ts: msg.ts };

  // 需要签名的操作
  const signed = ['flow.init', 'flow.step', 'msg.confirm', 'msg.status', 'msg.abnormal', 'reconcile.query', 'ledger.ingest'];
  if (signed.includes(t)) {
    const env = msg.env || {};
    if (!env.device_id) return out(fail(msg, 'BAD_REQUEST', 'env.device_id 必填'));
    const auth = checkAuth(env, msg.body, t);
    if (!auth.ok) return out(fail(msg, auth.code, auth.msg));
    msg.__device = auth.device;
  }

  let r;
  switch (t) {
    case 'flow.init': r = await handleInit(msg); break;
    case 'flow.step': r = await handleStep(msg); break;
    case 'msg.confirm': r = await handleConfirm(msg); break;
    case 'msg.status': r = await handleStatusMsg(msg); break;
    case 'msg.abnormal': r = await handleAbnormal(msg); break;
    case 'reconcile.query': r = await handleReconcile(msg); break;
    case 'ledger.ingest': r = await handleIngest(msg); break;
    case 'ledger.racing_ingest': r = await handleRacingIngest(msg); break;
    case 'hash.lab': r = await handleHashLab(msg); break;
    case 'flow.list': r = await handleFlowList(msg, ctx); break;
    case 'flow.query': r = await handleFlowQuery(msg, ctx); break;
    default: return out(fail(msg, 'BAD_REQUEST', `未知消息类型 ${t}`));
  }
  out(r);
  broadcast();
  return r;
}

/* ============================== 12. WebSocket（RFC6455 手写） ============================== */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsAccept(key) { return crypto.createHash('sha1').update(key + WS_GUID).digest('base64'); }

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}
function send(sock, obj) {
  if (sock.destroyed) return;
  try { sock.write(frame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch (_) { }
}

function attachWs(sock) {
  const ctx = { deviceId: null };
  const client = { sock, ctx, closed: false };
  clients.add(client);
  let buf = Buffer.alloc(0);
  let frag = [];

  const close = () => { client.closed = true; clients.delete(client); };

  sock.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (buf.length < 2) return;
      const b0 = buf[0], b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      const mask = masked ? buf.slice(off, off + 4) : null;
      off += maskLen;
      const data = Buffer.from(buf.slice(off, off + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.slice(off + len);

      if (op === 0x8) { try { sock.end(frame(0x8, Buffer.alloc(0))); } catch (_) { } close(); return; }
      if (op === 0x9) { sock.write(frame(0xa, data)); continue; }
      if (op === 0xa) continue;
      if (op === 0x0) frag.push(data);
      else if (op === 0x1) frag = [data];
      if (!fin) continue;
      const text = Buffer.concat(frag).toString('utf8');
      frag = [];
      let msg;
      try { msg = JSON.parse(text); } catch (_) { send(sock, { t: 'error', msg: '非法 JSON' }); continue; }
      Promise.resolve(dispatch(msg, ctx))
        .then((res) => { if (res) send(sock, res); })
        .catch((e) => { send(sock, { t: 'error', msg: String(e && e.message || e) }); });
    }
  });
  sock.on('error', () => { });
  sock.on('close', close);
  sock.on('end', close);
}

function onUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`
  );
  socket.setNoDelay(true);
  attachWs(socket);
}

/* ============================== 13. 静态文件 ============================== */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };
function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}
const api = httpapi.createRouter({
  store, dbx, devices: DEVICES,
  getMode: () => S.mode,
  log,
  buildLedgerRecord,
  onMutate: () => { try { broadcast(); } catch (_) { } },
});

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/api/') || req.url.startsWith('/portal/')) { api.route(req, res); return; }
  const u = new URL(req.url, 'http://localhost');
  let p = decodeURIComponent(u.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(PUB, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUB)) { res.writeHead(403); res.end('403'); return; }
  serveFile(res, file);
});
server.on('upgrade', (req, socket) => {
  if (!req.url.startsWith('/ws')) { socket.destroy(); return; }
  onUpgrade(req, socket);
});

function listen(port, tries) {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && tries > 0) { server.listen(port + 1, () => ready(port + 1)); }
    else { console.error(e); process.exit(1); }
  });
  server.listen(port, () => ready(port));
}
function ready(port) {
  // 把实际监听端口落盘，供 start.cmd 打开正确地址（8787 被占时会自动 +1）
  try { fs.writeFileSync(path.join(dbx.DATA_DIR || path.join(ROOT, 'data'), '.port'), String(port)); } catch (_) { }
  console.log('');
  console.log('  BizFlow 本地交易中心（简易版）已启动');
  console.log(`  本机地址：http://127.0.0.1:${port}`);
  console.log(`  数据库：${dbx.DB_FILE}（SQLite / WAL）`);
  console.log(`  接入示例：http://127.0.0.1:${port}/demo/game.html`);
  console.log('  游戏收银：POST /api/v1/exits 开出口 → 返回 /portal/<token> 一次性门户');
  console.log(`  对外接口：http://127.0.0.1:${port}/api/v1/…（HMAC 签名，见 README）`);
  console.log(`  WebSocket：ws://127.0.0.1:${port}/ws`);
  console.log('');
  console.log('  按 Ctrl+C 停止');
  console.log('');
}
listen(PORT_BASE, 5);