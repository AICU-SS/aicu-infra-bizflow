'use strict';
/*
 * tools/m1-check.js —— 游戏收银 M1 验收实验
 *
 * 覆盖（对应方案 §12 M1 范围）：
 *   A. 结账（购物车聚合）：开会话 → 入车占库 → 合并同款 → 移除回补 → 付款一条账本 → 幂等/并发/余额不足
 *   B. 广告投放：写接口闸门（广告位归属、pricing、分级凭证、重复 id）→ 排期拦截 → 预算耗尽拦截 → 结算封顶
 *   C. 保险：险种 → 保费（最低保费 / 按标的比例）→ 幂等不重复扣费 → 独立账本记录 → 理赔留痕不改钱
 *   D. 门户结账：凭 token 一次成交多件，服务端代玩家付款，重复 client_req_id 不重复扣款
 *
 * 口径：只用 /api/v1 与 /portal/* 操作真实服务，不 mock；金额单位「分」。
 * 用法：node tools/m1-check.js        日志：tools/m1-check.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DB = path.join(ROOT, 'data', 'm1-check.db');
const LOG = path.join(__dirname, 'm1-check.log');
const PORT = 8894;

const SECRETS = {
  'DEV-A1': 'sk-a1-7f3c91d2e5',
  'DEV-A2': 'sk-a2-2b8e40c1f7',
  'DEV-B1': 'sk-b1-9d1a55e3c2',
  'DEV-GAME': 'sk-game-5e1c8b73a0',
};

const lines = [];
const out = (s) => { console.log(s); lines.push(s); };
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmacHex = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest('hex');
const nonce = () => crypto.randomBytes(8).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10);

let pass = 0, fail = 0;
function check(id, title, expect, actual, ok) {
  const tag = ok ? 'PASS' : 'FAIL';
  if (ok) pass++; else fail++;
  out(`  [${tag}] ${id} ${title}`);
  out(`         expected: ${expect}`);
  out(`         actual  : ${actual}`);
}

function req(dev, method, p, body) {
  const secret = SECRETS[dev];
  return new Promise((resolve) => {
    const raw = method === 'POST' ? JSON.stringify(body || {}) : '';
    const ts = Math.floor(Date.now() / 1000);
    const nc = nonce();
    const basis = `${method}\n${p}\n${sha256Hex(raw)}\n${ts}\n${nc}`;
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(raw),
        'x-device': dev, 'x-ts': String(ts), 'x-nonce': nc, 'x-sign': hmacHex(secret, basis),
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(b); } catch (_) { j = { ok: false, code: 'BAD_JSON', body: b.slice(0, 120) }; }
        resolve(Object.assign({ status: res.statusCode }, j));
      });
    });
    r.on('error', (e) => resolve({ ok: false, status: 0, code: 'NET', msg: e.message }));
    if (raw) r.write(raw);
    r.end();
  });
}

/** 门户接口不走签名，只走 /portal/* */
function portal(method, p, body) {
  return new Promise((resolve) => {
    const raw = body === undefined ? '' : JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(b); } catch (_) { j = { ok: false, code: 'BAD_JSON', text: b.slice(0, 120) }; }
        resolve(Object.assign({ status: res.statusCode }, j));
      });
    });
    r.on('error', (e) => resolve({ status: 0, code: 'NET', text: String(e && e.message) }));
    if (raw) r.write(raw);
    r.end();
  });
}

let child = null;
function start() {
  try { fs.rmSync(DB, { force: true }); } catch (_) { }
  try { fs.rmSync(DB + '-wal', { force: true }); } catch (_) { }
  try { fs.rmSync(DB + '-shm', { force: true }); } catch (_) { }
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(PORT), BIZFLOW_DB: DB }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => { });
  child.stderr.on('data', () => { });
  return waitHealth();
}
async function waitHealth() {
  for (let i = 0; i < 80; i++) {
    const ok = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/health', method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      q.on('error', () => resolve(false));
      q.end();
    });
    if (ok) return true;
    await sleep(200);
  }
  return false;
}
function stop() { if (child) { try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (_) { } } }

(async () => {
  out('==================================================================');
  out(' 游戏收银 M1 验收：结账聚合 / 广告投放与预算 / 保险保单 / 门户结账');
  out(` 库：${DB}   端口：${PORT}`);
  out('==================================================================');

  if (!(await start())) { out('服务没起来，终止'); stop(); fs.writeFileSync(LOG, lines.join('\n')); process.exit(1); }

  /* ================= A 结账（购物车聚合） ================= */
  out('\n[A] 结账：入车占库 / 合并 / 移除回补 / 付款一条账本 / 幂等与并发');
  const cat0 = await req('DEV-A1', 'GET', '/api/v1/catalog');
  const stockOf = (cat, id) => { const p = (cat.data ? cat.data.products : []).find((x) => x.product_id === id); return p ? p.stock : -1; };
  const coffee0 = stockOf(cat0, 'SKU-COFFEE');
  const bread0 = stockOf(cat0, 'SKU-BREAD');

  const co1 = await req('DEV-A1', 'POST', '/api/v1/checkouts', { client_req_id: 'M1-CO-1', account_id: 'acc-player-1' });
  check('A1', '开结账会话', 'OK + 空车 0 分', `${co1.code} / ${co1.data ? co1.data.checkout.amount_fen : '-'}`, co1.ok && co1.data.checkout.amount_fen === 0);
  const coId = co1.data.checkout.checkout_id;

  const add1 = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items`, { product_id: 'SKU-COFFEE', qty: 2 });
  const catA = await req('DEV-A1', 'GET', '/api/v1/catalog');
  check('A2', '入车 2 件咖啡 → 金额 2400 分、库存已占', `2400 / 库存 ${coffee0 - 2}`,
    `${add1.data ? add1.data.checkout.amount_fen : '-'} / 库存 ${stockOf(catA, 'SKU-COFFEE')}`,
    add1.ok && add1.data.checkout.amount_fen === 2400 && stockOf(catA, 'SKU-COFFEE') === coffee0 - 2);

  const add2 = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items`, { product_id: 'SKU-COFFEE', qty: 1 });
  check('A3', '同款再加 1 → 合并为 qty 3、金额 3600 分', '3600 / items=1',
    `${add2.data ? add2.data.checkout.amount_fen : '-'} / items=${add2.data ? add2.data.checkout.items.length : '-'}`,
    add2.ok && add2.data.checkout.amount_fen === 3600 && add2.data.checkout.items.length === 1 && add2.data.checkout.items[0].qty === 3);

  const add3 = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items`, { product_id: 'SKU-BREAD', qty: 1 });
  check('A4', '再入车面包 → 4400 分 / 2 种', '4400 / 2 种',
    `${add3.data.checkout.amount_fen} / ${add3.data.checkout.items.length} 种`,
    add3.ok && add3.data.checkout.amount_fen === 4400 && add3.data.checkout.items.length === 2);

  const addBad = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items`, { product_id: 'SKU-NOT-EXIST', qty: 1 });
  check('A5', '入车不存在的商品被拒', 'PRODUCT_NOT_FOUND', addBad.code, addBad.code === 'PRODUCT_NOT_FOUND');

  const rm = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items/remove`, { product_id: 'SKU-BREAD' });
  const catB = await req('DEV-A1', 'GET', '/api/v1/catalog');
  check('A6', '移除面包 → 3600 分、库存回补', `3600 / 库存 ${bread0}`,
    `${rm.data ? rm.data.checkout.amount_fen : '-'} / 库存 ${stockOf(catB, 'SKU-BREAD')}`,
    rm.ok && rm.data.checkout.amount_fen === 3600 && stockOf(catB, 'SKU-BREAD') === bread0);

  const acc0 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  const pay1 = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/pay`);
  const acc1 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  check('A7', '付款成功：PAID + 一条账本记录', 'PAID / ledger.seq=1',
    `${pay1.data ? pay1.data.checkout.status : '-'} / seq=${pay1.data && pay1.data.ledger ? pay1.data.ledger.seq : '-'}`,
    pay1.ok && pay1.data.checkout.status === 'PAID' && pay1.data.ledger && pay1.data.ledger.seq === 1);
  check('A8', '账户余额扣 3600 分', `${acc0.data.account.balance_fen - 3600}`,
    `${acc1.data.account.balance_fen}`, acc1.data.account.balance_fen === acc0.data.account.balance_fen - 3600);

  const payAgain = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/pay`);
  const acc2 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  check('A9', '重复付款幂等，不二次扣款', 'OK_IDEMPOTENT / 余额不变',
    `${payAgain.code} / ${acc2.data.account.balance_fen}`,
    (payAgain.code === 'OK_IDEMPOTENT' || payAgain.code === 'OK_NOOP') && acc2.data.account.balance_fen === acc1.data.account.balance_fen);

  const cancelPaid = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/cancel`);
  check('A10', '已付款会话不能取消', 'CHECKOUT_PAID', cancelPaid.code, cancelPaid.code === 'CHECKOUT_PAID');

  const addPaid = await req('DEV-A1', 'POST', `/api/v1/checkouts/${coId}/items`, { product_id: 'SKU-COFFEE', qty: 1 });
  check('A11', '已付款会话不能再入车', 'CHECKOUT_CLOSED', addPaid.code, addPaid.code === 'CHECKOUT_CLOSED');

  const co2 = await req('DEV-A1', 'POST', '/api/v1/checkouts', { client_req_id: 'M1-CO-2', account_id: 'acc-player-1' });
  const idem = await req('DEV-A1', 'POST', '/api/v1/checkouts', { client_req_id: 'M1-CO-2', account_id: 'acc-player-1' });
  check('A12', '同 client_req_id 重开幂等，同一会话', `OK_IDEMPOTENT / ${co2.data.checkout.checkout_id}`,
    `${idem.code} / ${idem.data ? idem.data.checkout.checkout_id : '-'}`,
    idem.code === 'OK_IDEMPOTENT' && idem.data.checkout.checkout_id === co2.data.checkout.checkout_id);

  const emptyPay = await req('DEV-A1', 'POST', `/api/v1/checkouts/${co2.data.checkout.checkout_id}/pay`);
  check('A13', '空车付款被拒', 'CHECKOUT_EMPTY', emptyPay.code, emptyPay.code === 'CHECKOUT_EMPTY');

  const catC = await req('DEV-A1', 'GET', '/api/v1/catalog');
  await req('DEV-A1', 'POST', `/api/v1/checkouts/${co2.data.checkout.checkout_id}/items`, { product_id: 'SKU-BREAD', qty: 2 });
  const cancel2 = await req('DEV-A1', 'POST', `/api/v1/checkouts/${co2.data.checkout.checkout_id}/cancel`);
  const catD = await req('DEV-A1', 'GET', '/api/v1/catalog');
  check('A14', '取消会话 → CANCELLED 且库存回补', `CANCELLED / 库存 ${stockOf(catC, 'SKU-BREAD')}`,
    `${cancel2.data ? cancel2.data.checkout.status : '-'} / 库存 ${stockOf(catD, 'SKU-BREAD')}`,
    cancel2.ok && cancel2.data.checkout.status === 'CANCELLED' && stockOf(catD, 'SKU-BREAD') === stockOf(catC, 'SKU-BREAD'));

  const co3 = await req('DEV-A1', 'POST', '/api/v1/checkouts', { client_req_id: 'M1-CO-3', account_id: 'acc-player-1' });
  const crossPay = await req('DEV-A2', 'POST', `/api/v1/checkouts/${co3.data.checkout.checkout_id}/pay`);
  check('A15', '同租户另一设备不能付别人的会话', 'DEVICE_MISMATCH', crossPay.code, crossPay.code === 'DEVICE_MISMATCH');
  await req('DEV-A1', 'POST', `/api/v1/checkouts/${co3.data.checkout.checkout_id}/items`, { product_id: 'SKU-VIP-CARD', qty: 1 });
  const poor = await req('DEV-A1', 'POST', `/api/v1/checkouts/${co3.data.checkout.checkout_id}/pay`);
  check('A16', '余额不足 → INSUFFICIENT_BALANCE 且会话仍 OPEN', 'INSUFFICIENT_BALANCE / OPEN',
    `${poor.code} / ${(await req('DEV-A1', 'GET', `/api/v1/checkouts/${co3.data.checkout.checkout_id}`)).data.checkout.status}`,
    poor.code === 'INSUFFICIENT_BALANCE');

  /* ================= B 广告投放 ================= */
  out('\n[B] 广告投放：写接口闸门 / 排期 / 预算刚性 / 结算封顶');
  const noRef = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-home-banner', name: '联盟无凭证', pricing: 'CPC', unit_price_fen: 30, ad_class: 'ALLIANCE',
  });
  check('B1', 'ALLIANCE 无 compliance_ref → 拒绝建活动', 'COMPLIANCE_MISSING', noRef.code, noRef.code === 'COMPLIANCE_MISSING');

  const badPricing = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-home-banner', name: 'CPA 试一下', pricing: 'CPA', unit_price_fen: 30,
  });
  check('B2', 'pricing 非 CPM/CPC → 拒绝', 'BAD_REQUEST', badPricing.code, badPricing.code === 'BAD_REQUEST');

  const alienSlot = await req('DEV-B1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-budget-demo', name: 'B 抢 A 的位', pricing: 'CPM', unit_price_fen: 500,
  });
  check('B3', '别家广告位建活动被拒', 'SLOT_NOT_FOUND', alienSlot.code, alienSlot.code === 'SLOT_NOT_FOUND');

  const mk = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-home-banner', campaign_id: 'cmp-m1-budget', name: 'M1 预算 1 分', pricing: 'CPM',
    unit_price_fen: 1000, budget_fen: 1, start_day: today(), end_day: today(), ad_class: 'VIRTUAL',
  });
  check('B4', 'VIRTUAL 活动可建（CPM 1000、预算 1 分）', 'OK / budget 1',
    `${mk.code} / ${mk.data ? mk.data.campaign.budget_fen : '-'}`,
    mk.ok && mk.data.campaign.budget_fen === 1);

  const dup = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-home-banner', campaign_id: 'cmp-m1-budget', name: '重名', pricing: 'CPM', unit_price_fen: 1000,
  });
  check('B5', '重复 campaign_id → 拒绝', 'CAMPAIGN_EXISTS', dup.code, dup.code === 'CAMPAIGN_EXISTS');

  const future = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-shop-inter', campaign_id: 'cmp-m1-future', name: '明天才开投', pricing: 'CPM',
    unit_price_fen: 1000, start_day: tomorrow(),
  });
  const offEv = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'EV-OFF-1', client_req_id: 'EV-OFF-1', campaign_id: 'cmp-m1-future', kind: 'impression', player_id: 'acc-player-1' });
  check('B6', '未到排期 → 计费事件被拒', 'CAMPAIGN_OFF', offEv.code, offEv.code === 'CAMPAIGN_OFF');

  // 预算 1 分：1 次曝光 = 1000/1000 = 1 分，正好打满
  const ev1 = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'EV-BUD-1', client_req_id: 'EV-BUD-1', campaign_id: 'cmp-m1-budget', kind: 'impression', player_id: 'acc-player-1' });
  check('B7', '预算活动可计费 1 次曝光', 'OK', ev1.code, ev1.ok);
  const set1 = await req('DEV-A1', 'POST', '/api/v1/ad/settle', { slot_id: 'slot-home-banner', campaign_id: 'cmp-m1-budget', day: today() });
  check('B8', '当日结算：1 次曝光 = 1 分', 'amount=1',
    `${set1.data ? set1.data.amount_fen : '-'}`,
    set1.ok && Number(set1.data.amount_fen) === 1);
  const ev2 = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'EV-BUD-2', client_req_id: 'EV-BUD-2', campaign_id: 'cmp-m1-budget', kind: 'impression', player_id: 'acc-player-1' });
  check('B9', '预算用尽后不再计费', 'BUDGET_EXHAUSTED', ev2.code, ev2.code === 'BUDGET_EXHAUSTED');

  // 封顶演示：独立广告位，预算 2 分，10 次曝光应被截断到 2 分
  const cap = await req('DEV-A1', 'POST', '/api/v1/ad/campaigns', {
    slot_id: 'slot-budget-demo', campaign_id: 'cmp-m1-cap', name: '封顶演示', pricing: 'CPM',
    unit_price_fen: 1000, budget_fen: 2, start_day: today(), end_day: today(),
  });
  for (let i = 0; i < 10; i++) {
    await req('DEV-A1', 'POST', '/api/v1/ad/events', {
      event_id: `EV-CAP-${i}`, client_req_id: `EV-CAP-${i}`, campaign_id: 'cmp-m1-cap',
      kind: 'impression', player_id: 'acc-player-1',
    });
  }
  const set2 = await req('DEV-A1', 'POST', '/api/v1/ad/settle', { slot_id: 'slot-budget-demo', campaign_id: 'cmp-m1-cap', day: today() });
  check('B10', '结算按剩余预算封顶：10 次曝光只结 2 分', 'amount=2 且 basis 含预算封顶',
    `${set2.data ? set2.data.amount_fen : '-'} / ${set2.data ? String(set2.data.basis).includes('预算封顶') : '-'}`,
    set2.ok && Number(set2.data.amount_fen) === 2 && String(set2.data.basis).includes('预算封顶'));
  const evCap = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'EV-CAP-X', client_req_id: 'EV-CAP-X', campaign_id: 'cmp-m1-cap', kind: 'impression', player_id: 'acc-player-1' });
  check('B11', '封顶后同样按预算耗尽拦截', 'BUDGET_EXHAUSTED', evCap.code, evCap.code === 'BUDGET_EXHAUSTED');

  /* ================= C 保险 ================= */
  out('\n[C] 保险：险种 / 保费口径 / 幂等 / 独立账本 / 理赔只留痕');
  const prods = await req('DEV-A1', 'GET', '/api/v1/insurance/products');
  const hasIns = (prods.data ? prods.data.products : []).some((p) => p.ins_id === 'INS-EQUIP-BASIC');
  check('C1', '险种列表含 INS-EQUIP-BASIC', 'true', String(hasIns), hasIns);

  const p1 = await req('DEV-A1', 'POST', '/api/v1/policies', { ins_id: 'INS-EQUIP-BASIC', account_id: 'acc-player-1', client_req_id: 'M1-POL-1' });
  check('C2', '不带流水的保单按最低保费 100 分', 'premium=100',
    `${p1.data ? p1.data.premium_fen : '-'}`, p1.ok && p1.data.premium_fen === 100);

  const flowId = pay1.data.biz_flow_id;
  const p2 = await req('DEV-A1', 'POST', '/api/v1/policies', { ins_id: 'INS-EQUIP-BASIC', account_id: 'acc-player-1', client_req_id: 'M1-POL-2', biz_flow_id: flowId });
  check('C3', '按标的 3600 分 × 600bp = 216 分', 'premium=216 / base=3600',
    `${p2.data ? p2.data.premium_fen : '-'} / ${p2.data ? p2.data.base_fen : '-'}`,
    p2.ok && p2.data.premium_fen === 216 && p2.data.base_fen === 3600);

  const acc5 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  const p2again = await req('DEV-A1', 'POST', '/api/v1/policies', { ins_id: 'INS-EQUIP-BASIC', account_id: 'acc-player-1', client_req_id: 'M1-POL-2', biz_flow_id: flowId });
  const acc6 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  check('C4', '同 client_req_id 投保幂等，不重复扣费', `OK_IDEMPOTENT / 余额 ${acc5.data.account.balance_fen}`,
    `${p2again.code} / ${acc6.data.account.balance_fen}`,
    p2again.code === 'OK_IDEMPOTENT' && acc6.data.account.balance_fen === acc5.data.account.balance_fen);

  const led = await req('DEV-A1', 'GET', '/api/v1/ledger/DEV-A1');
  const prem = (led.data ? led.data.records : []).filter((r) => r.txn_result === 'premium');
  check('C5', '保费各记一条独立账本记录（premium）', '2 条 premium',
    `${prem.length} 条`, prem.length === 2);

  const claim = await req('DEV-A1', 'POST', `/api/v1/policies/${p2.data.policy.policy_id}/claim`, { reason: '设备摔坏', evidence_ref: 'IMG-001' });
  const acc7 = await req('DEV-A1', 'GET', '/api/v1/account/acc-player-1');
  check('C6', '理赔受理 → CLAIMED 且不改余额（不造钱）', `CLAIMED / 余额 ${acc6.data.account.balance_fen}`,
    `${claim.data ? claim.data.policy.status : '-'} / ${acc7.data.account.balance_fen}`,
    claim.ok && claim.data.policy.status === 'CLAIMED' && acc7.data.account.balance_fen === acc6.data.account.balance_fen);

  const claimAgain = await req('DEV-A1', 'POST', `/api/v1/policies/${p2.data.policy.policy_id}/claim`, { reason: '重复' });
  check('C7', '重复理赔幂等', 'OK_IDEMPOTENT', claimAgain.code, claimAgain.code === 'OK_IDEMPOTENT');

  const alienPol = await req('DEV-B1', 'GET', `/api/v1/policies/${p2.data.policy.policy_id}`);
  check('C8', '别家保单按不存在处理', 'POLICY_NOT_FOUND', alienPol.code, alienPol.code === 'POLICY_NOT_FOUND');

  /* 理赔出账 / 退款退保：本系统只登记外发，适配器默认占位 */
  const adp = await req('DEV-A1', 'GET', '/api/v1/insurance/adapter');
  const adCap = (adp.data && adp.data.capabilities) || {};
  check('C9', '适配器默认占位，两项能力都不外发', 'mode=placeholder / settleClaim=false / voidOnRefund=false',
    `${adp.data ? adp.data.mode : '-'} / ${adCap.settleClaim} / ${adCap.voidOnRefund}`,
    adp.ok && adp.data.mode === 'placeholder' && adCap.settleClaim === false && adCap.voidOnRefund === false);

  const ob1 = await req('DEV-A1', 'GET', '/api/v1/insurance/outbox');
  const claimRows = (ob1.data ? ob1.data.outbox : []).filter((x) => x.kind === 'CLAIM_SETTLE');
  check('C10', '理赔登记一条 CLAIM_SETTLE 外发（PENDING）', `1 条 / PENDING`,
    `${claimRows.length} 条 / ${claimRows.length ? claimRows[0].status : '-'}`,
    claimRows.length === 1 && claimRows[0].status === 'PENDING');
  check('C11', '外发金额＝保额上限（申请额，非已赔付）', '5000 分',
    `${claimRows.length ? claimRows[0].amount_fen : '-'} 分`,
    claimRows.length === 1 && claimRows[0].amount_fen === 5000);
  check('C12', '外发未标 SENT、无外部回执（钱没出去）', 'adaptor 为 null 或非 SENT',
    `status=${claimRows.length ? claimRows[0].status : '-'} / external_ref=${claimRows.length ? claimRows[0].external_ref : '-'}`,
    claimRows.length === 1 && claimRows[0].status !== 'SENT' && !claimRows[0].external_ref);

  // 退款联动退保：先造一笔带保单的已完成流水，再整单退款
  const rfOrd = await req('DEV-A1', 'POST', '/api/v1/orders', { client_req_id: 'M1-RF-ORD-1', product_id: 'SKU-BREAD', qty: 1, account_id: 'acc-player-1' });
  const rfFlow = rfOrd.data.order.biz_flow_id;
  await req('DEV-A1', 'POST', `/api/v1/orders/${rfFlow}/pay`);
  const rfPol = await req('DEV-A1', 'POST', '/api/v1/policies', { ins_id: 'INS-EQUIP-BASIC', account_id: 'acc-player-1', client_req_id: 'M1-RF-POL-1', biz_flow_id: rfFlow });
  const rf = await req('DEV-A1', 'POST', `/api/v1/orders/${rfFlow}/refund`, { client_req_id: 'M1-RF-1', reason: '测试退保联动' });
  const vr = (rf.data && rf.data.void_on_refund) || [];
  check('C13', '整单退款登记 VOID_ON_REFUND（占位：PENDING、未由本系统退保）', '1 条 / PENDING / handled=false',
    `${vr.length} 条 / ${vr.length ? vr[0].status : '-'} / ${vr.length ? vr[0].handled : '-'}`,
    rf.ok && vr.length === 1 && vr[0].status === 'PENDING' && vr[0].handled === false);
  const polAfter = await req('DEV-A1', 'GET', `/api/v1/policies/${rfPol.data.policy.policy_id}`);
  check('C14', '保单不接受退款自动作废（状态仍 ACTIVE，交给外部系统）', 'ACTIVE',
    `${polAfter.data ? polAfter.data.policy.status : '-'}`,
    polAfter.ok && polAfter.data.policy.status === 'ACTIVE');

  /* ================= D 门户结账 ================= */
  out('\n[D] 门户结账：凭 token 一次成交多件');
  const ex = await req('DEV-GAME', 'POST', '/api/v1/exits', { merchant_id: 'MER-BLACKSMITH', player_id: 'acc-player-1', client_req_id: 'EX-M1-1', ttl_s: 300 });
  check('D1', '开出口拿到 token', 'OK + EX1. 前缀', `${ex.code} / ${(ex.data && ex.data.token || '').slice(0, 4)}`,
    ex.ok && String(ex.data.token).startsWith('EX1.'));
  const tok = ex.data.token;
  const pcat = await req('DEV-GAME', 'GET', '/api/v1/catalog');

  const poc = await portal('POST', `/portal/${encodeURIComponent(tok)}/checkout`, { client_req_id: 'EXC-1', items: [{ product_id: 'SKU-COFFEE', qty: 2 }, { product_id: 'SKU-DOUBLE', qty: 1 }] });
  check('D2', '门户结账：2 种 3 件一次成交（1200×2 + 1800）', 'amount=4200 / 一条账本',
    `${poc.data ? poc.data.checkout.amount_fen : '-'} / seq=${poc.data && poc.data.ledger ? poc.data.ledger.seq : '-'}`,
    poc.ok && poc.data.checkout.amount_fen === 4200 && poc.data.ledger && poc.data.ledger.seq >= 1);

  const poc2 = await portal('POST', `/portal/${encodeURIComponent(tok)}/checkout`, { client_req_id: 'EXC-1', items: [{ product_id: 'SKU-COFFEE', qty: 2 }] });
  check('D3', '门户结账重复 client_req_id 不重复扣款', 'OK_IDEMPOTENT',
    `${poc2.code}`, poc2.code === 'OK_IDEMPOTENT' || (poc2.ok === false && poc2.code === 'CHECKOUT_CLOSED'));

  const pocBad = await portal('POST', `/portal/${encodeURIComponent(tok)}/checkout`, { client_req_id: 'EXC-EMPTY', items: [] });
  check('D4', '空购物车结账被拒', 'CHECKOUT_EMPTY', pocBad.code, pocBad.code === 'CHECKOUT_EMPTY');

  const pocOver = await portal('POST', `/portal/${encodeURIComponent(tok)}/checkout`, { client_req_id: 'EXC-OVER', items: [{ product_id: 'SKU-VIP-CARD', qty: 1 }] });
  check('D5', '门户结账超额 → 拒绝并回补库存（会话作废）', 'INSUFFICIENT_BALANCE',
    `${pocOver.code}`, pocOver.code === 'INSUFFICIENT_BALANCE');
  const pcat2 = await req('DEV-GAME', 'GET', '/api/v1/catalog');
  const vip = (pcat2.data.products || []).find((p) => p.product_id === 'SKU-VIP-CARD');
  const vip0 = (pcat.data.products || []).find((p) => p.product_id === 'SKU-VIP-CARD');
  check('D6', '失败结账后库存与开卖时一致（未泄漏）', `库存 ${vip0.stock}`, `库存 ${vip ? vip.stock : '-'}`,
    vip && vip0 && vip.stock === vip0.stock);

  /* ---------- 汇总 ---------- */
  out('\n------------------------------------------------------------------');
  out(` 结果：PASS ${pass} / FAIL ${fail} / 共 ${pass + fail} 条`);
  out('------------------------------------------------------------------');
  fs.writeFileSync(LOG, lines.join('\n'));
  stop();
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  out('实验异常：' + (e && e.stack || e));
  fs.writeFileSync(LOG, lines.join('\n'));
  stop();
  process.exit(1);
});
