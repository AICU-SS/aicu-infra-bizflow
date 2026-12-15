'use strict';
/*
 * store.js · 业务仓储层（所有写操作都落在 SQLite 事务里）
 *
 * 事务边界（硬要求）：
 *   下单    reserveStock + insert order                     同一 BEGIN IMMEDIATE
 *   支付    debitBalance + 发道具 + 1→2→3 + 账本追加        同一 BEGIN IMMEDIATE
 *   退款    insert refund + 回补余额 + 回补库存 + 置异常 + 账本  同一 BEGIN IMMEDIATE
 *   并发保护靠数据库：条件 UPDATE（stock >= qty / balance >= amount）+ 唯一索引 + 行级 CAS，
 *   不依赖 Node 单线程，也不靠内存锁。
 */

const crypto = require('crypto');
const dbx = require('./db');
const SM = require('./statemachine');

const isUnique = (e) => /UNIQUE constraint failed/i.test(String(e && e.message));
const nowS = () => Math.floor(Date.now() / 1000);
const utcDay = (t) => new Date(t === undefined ? Date.now() : t).toISOString().slice(0, 10);
const rid = (p) => `${p}${Date.now()}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;

/** 事务里主动回滚并带出业务码 */
function abort(code, msg, extra) {
  const e = new Error(msg || code);
  e.__rollback = true;
  e.payload = { ok: false, code, msg: msg || code, ...(extra || {}) };
  throw e;
}
function inTx(fn) {
  try { return dbx.tx(fn); }
  catch (e) { if (e && e.__rollback) return e.payload; throw e; }
}

/* ============================ 流水 / 订单 ============================ */

const FLOW_COLS = `biz_flow_id, client_req_id, device_id, tenant_id, account_id, product_id, qty,
  amount_fen, pay_type, operator, status, biz_step, side, txn_result, create_ts, complete_ts, last_code, exit_id`;

function rowToFlow(r) {
  if (!r) return null;
  return {
    biz_flow_id: r.biz_flow_id, client_req_id: r.client_req_id, device_id: r.device_id,
    tenant_id: r.tenant_id, account_id: r.account_id, product_id: r.product_id, qty: r.qty,
    amount_fen: r.amount_fen, pay_type: r.pay_type, operator: r.operator,
    status: r.status, biz_step: r.biz_step, side: r.side, txn_result: r.txn_result,
    create_ts: r.create_ts, complete_ts: r.complete_ts, last_code: r.last_code || '',
    exit_id: r.exit_id || null,
  };
}

const getFlow = (id) => rowToFlow(dbx.get(`SELECT ${FLOW_COLS} FROM orders WHERE biz_flow_id = ?`, id));

function listFlows(limit = 120) {
  return dbx.all(`SELECT ${FLOW_COLS} FROM orders ORDER BY create_ts ASC, rowid ASC LIMIT ?`, limit).map(rowToFlow);
}

function findByKey(deviceId, clientReqId) {
  return rowToFlow(dbx.get(`SELECT ${FLOW_COLS} FROM orders WHERE device_id = ? AND client_req_id = ?`, deviceId, clientReqId));
}

/**
 * 建单（可选带商品 → 同事务内预占库存）
 * 幂等：UNIQUE(device_id, client_req_id) 命中则返回已有单。
 */
function createFlow(o) {
  return inTx((h) => {
    // 幂等前置检查：命中已有单就直接返回，绝不能再扣一次库存
    const pre = h.prepare(`SELECT ${FLOW_COLS} FROM orders WHERE device_id = ? AND client_req_id = ?`).get(o.device_id, o.client_req_id);
    if (pre) return { ok: true, code: 'OK_IDEMPOTENT', flow: rowToFlow(pre) };
    if (o.product_id) {
      // 租户隔离：商品必须属于本单租户（跨租户一律按“不存在”处理，不泄漏别家目录）
      const sql = 'SELECT product_id, price_fen, stock, status, tenant_id FROM product WHERE product_id = ?';
      const p = o.tenant_id
        ? h.prepare(`${sql} AND tenant_id = ?`).get(o.product_id, o.tenant_id)
        : h.prepare(sql).get(o.product_id);
      if (!p) abort('PRODUCT_NOT_FOUND', `商品 ${o.product_id} 不存在`);
      if (p.status !== 'on') abort('PRODUCT_OFF', `商品 ${o.product_id} 已下架`);
      const qty = Number(o.qty) || 1;
      // 条件扣减：库存不足时 changes=0，整笔回滚，不可能超卖
      const r = h.prepare('UPDATE product SET stock = stock - ? WHERE product_id = ? AND stock >= ?').run(qty, o.product_id, qty);
      if (!r.changes) abort('OUT_OF_STOCK', `库存不足：${o.product_id} 需要 ${qty}`);
      o.amount_fen = p.price_fen * qty;
      o.qty = qty;
    }
    const id = o.biz_flow_id || rid('BF');
    try {
      h.prepare(`INSERT INTO orders (${FLOW_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id, o.client_req_id, o.device_id, o.tenant_id || null, o.account_id || null, o.product_id || null,
        o.qty || 1, o.amount_fen, o.pay_type, o.operator || 'op', 'pending', SM.STEP.PENDING,
        'buy', 'ok', Date.now(), null, '', o.exit_id || null
      );
    } catch (e) {
      if (!isUnique(e)) throw e;
      const exist = h.prepare(`SELECT ${FLOW_COLS} FROM orders WHERE device_id = ? AND client_req_id = ?`).get(o.device_id, o.client_req_id);
      return { ok: true, code: 'OK_IDEMPOTENT', flow: rowToFlow(exist) };
    }
    return { ok: true, code: 'OK', flow: rowToFlow(h.prepare(`SELECT ${FLOW_COLS} FROM orders WHERE biz_flow_id = ?`).get(id)) };
  });
}

/** 纯状态推进（不碰钱、不碰账本），CAS 在 SQL 里做 */
function casAdvance(bizFlowId, to, via) {
  return inTx((h) => {
    const o = h.prepare('SELECT biz_step FROM orders WHERE biz_flow_id = ?').get(bizFlowId);
    if (!o) return { ok: false, code: 'FLOW_NOT_FOUND' };
    if (SM.alreadyReached(o.biz_step, to)) return { ok: true, code: 'OK_NOOP', step: o.biz_step, from: o.biz_step };
    if (!SM.canTransition(o.biz_step, to)) return { ok: false, code: 'STEP_INVALID', step: o.biz_step, from: o.biz_step };
    const status = SM.STEP_NAME[to];
    const complete = to === SM.STEP.DONE ? Date.now() : null;
    const r = h.prepare(`UPDATE orders SET biz_step = ?, status = ?, complete_ts = COALESCE(?, complete_ts),
      last_code = 'OK' WHERE biz_flow_id = ? AND biz_step = ?`).run(to, status, complete, bizFlowId, o.biz_step);
    if (!r.changes) return { ok: false, code: 'STEP_CONFLICT', step: o.biz_step, from: o.biz_step };
    return { ok: true, code: 'OK', step: to, from: o.biz_step };
  });
}

function setLastCode(id, code) {
  dbx.run('UPDATE orders SET last_code = ? WHERE biz_flow_id = ?', String(code || ''), id);
}

/* ============================ 商城结算 ============================ */

/**
 * 支付结算：扣余额 + 发道具 + pending→paid→done + 账本追加，全在一个事务里。
 * buildRecord(anchor, order) 由调用方提供（因为哈希布局属于协议层），在事务内被调用。
 */
function settleOrder(bizFlowId, opts) {
  const mode = (opts && opts.mode) || {};
  return inTx((h) => {
    const o = rowToFlow(h.prepare(`SELECT ${FLOW_COLS} FROM orders WHERE biz_flow_id = ?`).get(bizFlowId));
    if (!o) return { ok: false, code: 'FLOW_NOT_FOUND' };
    if (SM.alreadyReached(o.biz_step, SM.STEP.DONE)) return { ok: true, code: 'OK_NOOP', step: o.biz_step, order: o };
    if (!SM.canTransition(o.biz_step, SM.STEP.PAID)) return { ok: false, code: 'STEP_INVALID', step: o.biz_step, order: o };

    // 1) 扣余额（条件更新，余额不足 → 整笔回滚）
    if (o.account_id) {
      const r = h.prepare('UPDATE account SET balance_fen = balance_fen - ?, updated_at = ? WHERE account_id = ? AND balance_fen >= ?')
        .run(o.amount_fen, Date.now(), o.account_id, o.amount_fen);
      if (!r.changes) {
        const a = h.prepare('SELECT balance_fen FROM account WHERE account_id = ?').get(o.account_id);
        abort('INSUFFICIENT_BALANCE', `余额不足：需 ${o.amount_fen} 分，当前 ${a ? a.balance_fen : '账户不存在'} 分`);
      }
    }
    // 2) 发道具
    if (o.product_id) {
      h.prepare('INSERT INTO player_item (account_id, product_id, qty, biz_flow_id, created_at) VALUES (?,?,?,?,?)')
        .run(o.account_id, o.product_id, o.qty, o.biz_flow_id, Date.now());
    }
    // 3) 状态推进（两条 CAS，1→2→3，跳步仍然非法）
    const t = Date.now();
    let r1 = h.prepare(`UPDATE orders SET biz_step = 2, status = 'paid', last_code = 'OK' WHERE biz_flow_id = ? AND biz_step = 1`).run(bizFlowId);
    if (!r1.changes) abort('STEP_CONFLICT', '并发推进：pending 已被他人推进');
    let r2 = h.prepare(`UPDATE orders SET biz_step = 3, status = 'done', complete_ts = ?, last_code = 'OK' WHERE biz_flow_id = ? AND biz_step = 2`).run(t, bizFlowId);
    if (!r2.changes) abort('STEP_CONFLICT', '并发推进：paid 已被他人推进');

    // 4) 账本追加（同一事务；CAS 失败则整笔回滚，不允许「钱扣了账没上」）
    let ledger = null;
    if (typeof opts.buildRecord === 'function') {
      const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(o.device_id);
      const anchor = { hash: a ? a.tail_hash : '', seq: a ? a.tail_seq : 0 };
      const rec = opts.buildRecord(anchor, { ...o, biz_step: 3, status: 'done', complete_ts: t });
      const ins = h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id,
        amount_fen, flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(o.device_id, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id,
          rec.amount_fen, rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
      if (!ins.changes) abort('LEDGER_WRITE_FAILED', '账本写入失败');
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), o.device_id, anchor.seq);
      if (!upd.changes) {
        // 首次写链：没有锚点行
        if (!a) h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(o.device_id, rec.hash, rec.seq, Date.now());
        else abort('ANCHOR_CONFLICT', '锚点被并发推进');
      }
      ledger = { seq: rec.seq, hash: rec.hash };
    }
    return { ok: true, code: 'OK', step: 3, order: { ...o, biz_step: 3, status: 'done' }, ledger };
  });
}

/** 退款：同一事务里回补余额 + 回补库存 + 订单置异常 + 账本追加 */
function refundOrder(o, opts = {}) {
  return inTx((h) => {
    const order = rowToFlow(h.prepare(`SELECT ${FLOW_COLS} FROM orders WHERE biz_flow_id = ?`).get(o.biz_flow_id));
    if (!order) return { ok: false, code: 'FLOW_NOT_FOUND' };
    if (order.biz_step !== SM.STEP.DONE) return { ok: false, code: 'REFUND_NEEDS_DONE', msg: '只有已完成订单可退款' };
    const ex = h.prepare('SELECT refund_id FROM refund WHERE client_req_id = ?').get(o.client_req_id);
    if (ex) return { ok: true, code: 'OK_IDEMPOTENT', refund_id: ex.refund_id };

    const rid_ = rid('RF');
    h.prepare('INSERT INTO refund (refund_id, biz_flow_id, client_req_id, amount_fen, reason, ts) VALUES (?,?,?,?,?,?)')
      .run(rid_, order.biz_flow_id, o.client_req_id, order.amount_fen, o.reason || '', Date.now());
    if (order.account_id) {
      h.prepare('UPDATE account SET balance_fen = balance_fen + ?, updated_at = ? WHERE account_id = ?')
        .run(order.amount_fen, Date.now(), order.account_id);
    }
    if (order.product_id) {
      h.prepare('UPDATE product SET stock = stock + ? WHERE product_id = ?').run(order.qty, order.product_id);
    }
    const r = h.prepare("UPDATE orders SET biz_step = 9, status = 'abnormal', txn_result = 'refunded', last_code = 'REFUNDED' WHERE biz_flow_id = ? AND biz_step = 3")
      .run(order.biz_flow_id);
    if (!r.changes) abort('STEP_CONFLICT', '订单状态已变化，退款未生效');
    h.prepare('INSERT INTO work_order (biz_flow_id, device_id, order_type, content, status, ts) VALUES (?,?,?,?,?,?)')
      .run(order.biz_flow_id, order.device_id, 'refund', `退款 ${order.amount_fen} 分：${o.reason || '无原因'}`, 'open', Date.now());

    // 退款联动退保：本系统只登记外发（占位），保单状态与保费由外部保险系统决定，见 §7.3 / insurance-adapter.js
    const pendingPolicies = [];
    for (const p of h.prepare("SELECT policy_id, account_id, premium_fen FROM policy WHERE tenant_id = ? AND biz_flow_id = ? AND status = 'ACTIVE'")
      .all(order.tenant_id, order.biz_flow_id)) {
      const ob = outboxAddIn(h, {
        tenant_id: order.tenant_id, kind: 'VOID_ON_REFUND', policy_id: p.policy_id, biz_flow_id: order.biz_flow_id,
        account_id: p.account_id, amount_fen: p.premium_fen, client_req_id: o.client_req_id,
        note: `整单退款 ${order.biz_flow_id}：应退保费 ${p.premium_fen} 分，待外部退保（本系统未动保单与保费）`,
      });
      pendingPolicies.push({ policy_id: p.policy_id, premium_fen: p.premium_fen, outbox_id: ob.outbox_id });
    }

    let ledger = null;
    if (typeof opts.buildRecord === 'function') {
      const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(order.device_id);
      const anchor = { hash: a ? a.tail_hash : '', seq: a ? a.tail_seq : 0 };
      const rec = opts.buildRecord(anchor, { ...order, biz_step: 9, status: 'abnormal', txn_result: 'refunded' });
      h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id,
        amount_fen, flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(order.device_id, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id,
          rec.amount_fen, rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), order.device_id, anchor.seq);
      if (!upd.changes) {
        if (!a) h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(order.device_id, rec.hash, rec.seq, Date.now());
        else abort('ANCHOR_CONFLICT', '锚点被并发推进');
      }
      ledger = { seq: rec.seq, hash: rec.hash };
    }
    return { ok: true, code: 'OK', refund_id: rid_, ledger, pending_policies: pendingPolicies };
  });
}

/**
 * 入账（唯一一处「余额增加」的事务性入口，方向与支付相反）
 *
 * 用途：外部收支落账——营业款结转、初始资本注入。不做撮合、不发道具、不动订单状态机。
 * 幂等键 = client_req_id：账本里已有同 (device_id, client_req_id) 的记录就直接返回，
 * 不重复加钱、不重复记链。BEGIN IMMEDIATE 下写入是单线程的，所以这个前置查不会和
 * 另一笔并发入账打架（与 createFlow 的幂等前置同款理由）。
 */
function creditAccount(o, opts = {}) {
  const amount = Math.round(Number(o.amount_fen) || 0);
  if (!(amount > 0)) return { ok: false, code: 'BAD_AMOUNT', msg: 'amount_fen 必须是正整数（分）' };
  if (!o.client_req_id) return { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' };
  return inTx((h) => {
    const acc = h.prepare('SELECT account_id, balance_fen FROM account WHERE account_id = ?').get(o.account_id);
    if (!acc) return { ok: false, code: 'ACCOUNT_NOT_FOUND', msg: `账户 ${o.account_id} 不存在` };
    const deviceId = o.device_id || 'DEV-CREDIT';
    const pre = h.prepare('SELECT biz_flow_id, amount_fen FROM ledger_record WHERE device_id = ? AND client_req_id = ?')
      .get(deviceId, o.client_req_id);
    if (pre) {
      return { ok: true, code: 'OK_IDEMPOTENT', credit: { biz_flow_id: pre.biz_flow_id, amount_fen: pre.amount_fen },
        balance_fen: acc.balance_fen, ledger: null };
    }
    const id = o.biz_flow_id || rid('CF');
    h.prepare('UPDATE account SET balance_fen = balance_fen + ?, updated_at = ? WHERE account_id = ?')
      .run(amount, Date.now(), o.account_id);
    let ledger = null;
    if (typeof opts.buildRecord === 'function') {
      const fake = {
        biz_flow_id: id, client_req_id: o.client_req_id, device_id: deviceId, amount_fen: amount,
        pay_type: 'transfer', biz_step: 3, txn_result: 'ok',
      };
      const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(deviceId);
      const anchor = { hash: a ? a.tail_hash : '', seq: a ? a.tail_seq : 0 };
      const rec = opts.buildRecord(anchor, fake);
      h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id,
        amount_fen, flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(deviceId, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id,
          rec.amount_fen, rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), deviceId, anchor.seq);
      if (!upd.changes) {
        if (!a) h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(deviceId, rec.hash, rec.seq, Date.now());
        else abort('ANCHOR_CONFLICT', '锚点被并发推进');
      }
      ledger = { seq: rec.seq, hash: rec.hash };
    }
    const bal = h.prepare('SELECT balance_fen FROM account WHERE account_id = ?').get(o.account_id).balance_fen;
    return { ok: true, code: 'OK', credit: { biz_flow_id: id, amount_fen: amount, reason: o.reason || '' }, balance_fen: bal, ledger };
  });
}

function accountGet(accountId) {
  return dbx.get('SELECT account_id, tenant_id, balance_fen, updated_at FROM account WHERE account_id = ?', accountId) || null;
}
function accountList(tenantId) {
  return dbx.all('SELECT account_id, tenant_id, balance_fen FROM account WHERE tenant_id = ? ORDER BY account_id', tenantId);
}
function productList(tenantId) {
  return dbx.all('SELECT product_id, tenant_id, name, price_fen, stock, status, side, qty_unit FROM product WHERE tenant_id = ? ORDER BY product_id', tenantId);
}
function itemList(accountId) {
  return dbx.all('SELECT item_id, product_id, qty, biz_flow_id, created_at FROM player_item WHERE account_id = ? ORDER BY item_id DESC LIMIT 50', accountId);
}

/* ============================ 结账（checkout） ============================ */
/*
 * 购物车聚合：入车即占库存（条件 UPDATE），移除/取消回补；付款时一次扣余额、
 * 一次发道具、只写一条流水与一条账本记录。
 * 价格快照在 checkout_item.price_fen：入车后改价不影响已入车的车。
 */

const CO_COLS = `checkout_id, tenant_id, device_id, account_id, exit_id, client_req_id, status,
  amount_fen, biz_flow_id, created_at, updated_at`;
const INSERT_FLOW = `INSERT INTO orders (${FLOW_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

function rowToCheckout(r) {
  if (!r) return null;
  return {
    checkout_id: r.checkout_id, tenant_id: r.tenant_id, device_id: r.device_id,
    account_id: r.account_id, exit_id: r.exit_id, client_req_id: r.client_req_id,
    status: r.status, amount_fen: r.amount_fen, biz_flow_id: r.biz_flow_id,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

const checkoutItems = (id) => dbx.all(
  'SELECT product_id, qty, price_fen FROM checkout_item WHERE checkout_id = ? ORDER BY product_id', id);

/** 读结账会话：金额按当前车内容重算（快照价），不信任存量列 */
function checkoutGet(id) {
  const c = rowToCheckout(dbx.get(`SELECT ${CO_COLS} FROM checkout_session WHERE checkout_id = ?`, id));
  if (!c) return null;
  const items = checkoutItems(id);
  c.items = items;
  c.amount_fen = items.reduce((s, i) => s + i.price_fen * i.qty, 0);
  return c;
}

function checkoutCreate(o) {
  return inTx((h) => {
    const pre = h.prepare(`SELECT ${CO_COLS} FROM checkout_session WHERE device_id = ? AND client_req_id = ?`)
      .get(o.device_id, o.client_req_id);
    if (pre) return { ok: true, code: 'OK_IDEMPOTENT', checkout: checkoutGet(pre.checkout_id) };
    const acc = h.prepare('SELECT account_id, tenant_id FROM account WHERE account_id = ?').get(o.account_id);
    if (!acc || acc.tenant_id !== o.tenant_id) abort('ACCOUNT_NOT_FOUND', `账户 ${o.account_id} 不属于本租户`);
    const id = rid('CO_');
    const t = Date.now();
    h.prepare(`INSERT INTO checkout_session (${CO_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, o.tenant_id, o.device_id, o.account_id, o.exit_id || null, o.client_req_id,
      'OPEN', 0, null, t, t
    );
    return { ok: true, code: 'OK', checkout: checkoutGet(id) };
  });
}

function checkoutAddItem(o) {
  return inTx((h) => {
    const c = h.prepare(`SELECT ${CO_COLS} FROM checkout_session WHERE checkout_id = ?`).get(o.checkout_id);
    if (!c) return { ok: false, code: 'CHECKOUT_NOT_FOUND' };
    if (c.tenant_id !== o.tenant_id) return { ok: false, code: 'CHECKOUT_NOT_FOUND' };
    if (c.status !== 'OPEN') return { ok: false, code: 'CHECKOUT_CLOSED', msg: `会话已 ${c.status}` };
    const p = h.prepare('SELECT product_id, price_fen, stock, status FROM product WHERE product_id = ? AND tenant_id = ?')
      .get(o.product_id, o.tenant_id);
    if (!p) return { ok: false, code: 'PRODUCT_NOT_FOUND', msg: `商品 ${o.product_id} 不存在` };
    if (p.status !== 'on') return { ok: false, code: 'PRODUCT_OFF', msg: `商品 ${o.product_id} 已下架` };
    const qty = Math.max(1, Number(o.qty) || 1);
    const r = h.prepare('UPDATE product SET stock = stock - ? WHERE product_id = ? AND stock >= ?').run(qty, o.product_id, qty);
    if (!r.changes) return { ok: false, code: 'OUT_OF_STOCK', msg: `库存不足：${o.product_id} 需要 ${qty}` };
    h.prepare(`INSERT INTO checkout_item (checkout_id, product_id, qty, price_fen) VALUES (?,?,?,?)
      ON CONFLICT(checkout_id, product_id) DO UPDATE SET qty = qty + excluded.qty`).run(o.checkout_id, o.product_id, qty, p.price_fen);
    h.prepare('UPDATE checkout_session SET updated_at = ? WHERE checkout_id = ?').run(Date.now(), o.checkout_id);
    return { ok: true, code: 'OK', checkout: checkoutGet(o.checkout_id) };
  });
}

function checkoutRemoveItem(o) {
  return inTx((h) => {
    const c = h.prepare(`SELECT ${CO_COLS} FROM checkout_session WHERE checkout_id = ?`).get(o.checkout_id);
    if (!c || c.tenant_id !== o.tenant_id) return { ok: false, code: 'CHECKOUT_NOT_FOUND' };
    if (c.status !== 'OPEN') return { ok: false, code: 'CHECKOUT_CLOSED' };
    const it = h.prepare('SELECT product_id, qty FROM checkout_item WHERE checkout_id = ? AND product_id = ?')
      .get(o.checkout_id, o.product_id);
    if (!it) return { ok: false, code: 'ITEM_NOT_FOUND' };
    h.prepare('UPDATE product SET stock = stock + ? WHERE product_id = ?').run(it.qty, it.product_id);
    h.prepare('DELETE FROM checkout_item WHERE checkout_id = ? AND product_id = ?').run(o.checkout_id, o.product_id);
    h.prepare('UPDATE checkout_session SET updated_at = ? WHERE checkout_id = ?').run(Date.now(), o.checkout_id);
    return { ok: true, code: 'OK', checkout: checkoutGet(o.checkout_id) };
  });
}

/** 取消：回补所有库存，会话置 CANCELLED（重复取消幂等） */
function checkoutCancel(o) {
  return inTx((h) => {
    const c = h.prepare(`SELECT ${CO_COLS} FROM checkout_session WHERE checkout_id = ?`).get(o.checkout_id);
    if (!c || c.tenant_id !== o.tenant_id) return { ok: false, code: 'CHECKOUT_NOT_FOUND' };
    if (c.status === 'CANCELLED') return { ok: true, code: 'OK_IDEMPOTENT', checkout: checkoutGet(o.checkout_id) };
    if (c.status === 'PAID') return { ok: false, code: 'CHECKOUT_PAID', msg: '已付款的会话不能取消，请走退款' };
    for (const it of h.prepare('SELECT product_id, qty FROM checkout_item WHERE checkout_id = ?').all(o.checkout_id)) {
      h.prepare('UPDATE product SET stock = stock + ? WHERE product_id = ?').run(it.qty, it.product_id);
    }
    h.prepare('DELETE FROM checkout_item WHERE checkout_id = ?').run(o.checkout_id);
    h.prepare("UPDATE checkout_session SET status = 'CANCELLED', amount_fen = 0, updated_at = ? WHERE checkout_id = ?")
      .run(Date.now(), o.checkout_id);
    return { ok: true, code: 'OK', checkout: checkoutGet(o.checkout_id) };
  });
}

/**
 * 付款：一次扣余额 + 逐件发道具 + 一条聚合流水 + 一条账本记录，全在一个事务。
 * 库存已在入车时占用，这里不再扣库存。
 */
function checkoutPay(o, opts = {}) {
  return inTx((h) => {
    const c = h.prepare(`SELECT ${CO_COLS} FROM checkout_session WHERE checkout_id = ?`).get(o.checkout_id);
    if (!c || c.tenant_id !== o.tenant_id) return { ok: false, code: 'CHECKOUT_NOT_FOUND' };
    if (c.status === 'PAID') return { ok: true, code: 'OK_IDEMPOTENT', checkout: checkoutGet(o.checkout_id), biz_flow_id: c.biz_flow_id };
    if (c.status !== 'OPEN') return { ok: false, code: 'CHECKOUT_CLOSED', msg: `会话已 ${c.status}` };
    const items = h.prepare('SELECT product_id, qty, price_fen FROM checkout_item WHERE checkout_id = ?').all(o.checkout_id);
    if (!items.length) return { ok: false, code: 'CHECKOUT_EMPTY', msg: '购物车是空的' };
    const amount = items.reduce((s, i) => s + i.price_fen * i.qty, 0);

    const r = h.prepare('UPDATE account SET balance_fen = balance_fen - ?, updated_at = ? WHERE account_id = ? AND balance_fen >= ?')
      .run(amount, Date.now(), c.account_id, amount);
    if (!r.changes) {
      const a = h.prepare('SELECT balance_fen FROM account WHERE account_id = ?').get(c.account_id);
      abort('INSUFFICIENT_BALANCE', `余额不足：需 ${amount} 分，当前 ${a ? a.balance_fen : '账户不存在'} 分`);
    }

    const bizFlowId = rid('BF');
    const t = Date.now();
    const qtySum = items.reduce((s, i) => s + i.qty, 0);
    for (const it of items) {
      h.prepare('INSERT INTO player_item (account_id, product_id, qty, biz_flow_id, created_at) VALUES (?,?,?,?,?)')
        .run(c.account_id, it.product_id, it.qty, bizFlowId, t);
    }
    // 聚合流水：product_id 为空、金额为合计、直接 done（1→2→3 的中间态对聚合单没有意义）
    h.prepare(INSERT_FLOW).run(
      bizFlowId, c.client_req_id, c.device_id, c.tenant_id, c.account_id, null,
      qtySum, amount, 'wallet', c.checkout_id, 'done', SM.STEP.DONE, 'buy', 'ok', t, t, 'OK', c.exit_id
    );
    const up = h.prepare("UPDATE checkout_session SET status = 'PAID', amount_fen = ?, biz_flow_id = ?, updated_at = ? WHERE checkout_id = ? AND status = 'OPEN'")
      .run(amount, bizFlowId, t, o.checkout_id);
    if (!up.changes) abort('CHECKOUT_CONFLICT', '并发推进：会话已被他人付款');

    let ledger = null;
    if (typeof opts.buildRecord === 'function') {
      const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(c.device_id);
      const anchor = { hash: a ? a.tail_hash : '', seq: a ? a.tail_seq : 0 };
      const rec = opts.buildRecord(anchor, {
        biz_flow_id: bizFlowId, client_req_id: c.client_req_id, device_id: c.device_id,
        amount_fen: amount, pay_type: 'wallet', biz_step: SM.STEP.DONE, txn_result: 'ok',
      });
      h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id,
        amount_fen, flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(c.device_id, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id,
          rec.amount_fen, rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), c.device_id, anchor.seq);
      if (!upd.changes) {
        if (!a) h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(c.device_id, rec.hash, rec.seq, Date.now());
        else abort('ANCHOR_CONFLICT', '锚点被并发推进');
      }
      ledger = { seq: rec.seq, hash: rec.hash };
    }
    return { ok: true, code: 'OK', checkout: checkoutGet(o.checkout_id), biz_flow_id: bizFlowId, ledger, items };
  });
}

function checkoutList(tenantId, limit = 40) {
  const sql = `SELECT ${CO_COLS} FROM checkout_session` + (tenantId ? ' WHERE tenant_id = ?' : '')
    + ' ORDER BY created_at DESC LIMIT ?';
  const rows = tenantId ? dbx.all(sql, tenantId, limit) : dbx.all(sql, limit);
  return rows.map((r) => { const c = rowToCheckout(r); c.items = checkoutItems(c.checkout_id); return c; });
}

/* ============================ 保险 ============================ */

const insProductList = (tenantId) => tenantId
  ? dbx.all('SELECT ins_id, tenant_id, name, rate_bp, min_premium_fen, coverage_fen, status FROM insurance_product WHERE tenant_id = ? ORDER BY ins_id', tenantId)
  : dbx.all('SELECT ins_id, tenant_id, name, rate_bp, min_premium_fen, coverage_fen, status FROM insurance_product ORDER BY ins_id');
const insProductGet = (id) => dbx.get('SELECT ins_id, tenant_id, name, rate_bp, min_premium_fen, coverage_fen, status FROM insurance_product WHERE ins_id = ?', id) || null;
const policyGet = (id) => dbx.get(`SELECT policy_id, tenant_id, ins_id, account_id, biz_flow_id, exit_id, premium_fen,
  coverage_fen, status, client_req_id, created_at, voided_at FROM policy WHERE policy_id = ?`, id) || null;
const policyList = (tenantId, limit = 40) => tenantId
  ? dbx.all('SELECT policy_id, ins_id, account_id, biz_flow_id, premium_fen, coverage_fen, status, created_at FROM policy WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?', tenantId, limit)
  : dbx.all('SELECT policy_id, ins_id, account_id, biz_flow_id, premium_fen, coverage_fen, status, created_at FROM policy ORDER BY created_at DESC LIMIT ?', limit);

/** 保费 = max(最低保费, round(标的金额 × rate_bp / 10000))；保费单独一条账本记录 */
function policyBuy(o, opts = {}) {
  return inTx((h) => {
    const pre = h.prepare('SELECT policy_id FROM policy WHERE tenant_id = ? AND client_req_id = ?').get(o.tenant_id, o.client_req_id);
    if (pre) return { ok: true, code: 'OK_IDEMPOTENT', policy: policyGet(pre.policy_id) };
    const ip = h.prepare('SELECT ins_id, tenant_id, name, rate_bp, min_premium_fen, coverage_fen, status FROM insurance_product WHERE ins_id = ?').get(o.ins_id);
    if (!ip || ip.tenant_id !== o.tenant_id) return { ok: false, code: 'INSURANCE_NOT_FOUND', msg: `险种 ${o.ins_id} 不存在` };
    if (ip.status !== 'on') return { ok: false, code: 'INSURANCE_OFF' };
    const acc = h.prepare('SELECT account_id, tenant_id FROM account WHERE account_id = ?').get(o.account_id);
    if (!acc || acc.tenant_id !== o.tenant_id) return { ok: false, code: 'ACCOUNT_NOT_FOUND' };
    let base = 0;
    if (o.biz_flow_id) {
      const f = h.prepare('SELECT biz_flow_id, tenant_id, amount_fen, biz_step FROM orders WHERE biz_flow_id = ?').get(o.biz_flow_id);
      if (!f || f.tenant_id !== o.tenant_id) return { ok: false, code: 'FLOW_NOT_FOUND' };
      if (f.biz_step !== SM.STEP.DONE) return { ok: false, code: 'REFUND_NEEDS_DONE', msg: '只能给已完成的流水投保' };
      base = f.amount_fen;
    }
    const premium = Math.max(ip.min_premium_fen, Math.round((base * ip.rate_bp) / 10000));
    const r = h.prepare('UPDATE account SET balance_fen = balance_fen - ?, updated_at = ? WHERE account_id = ? AND balance_fen >= ?')
      .run(premium, Date.now(), o.account_id, premium);
    if (!r.changes) {
      const a = h.prepare('SELECT balance_fen FROM account WHERE account_id = ?').get(o.account_id);
      abort('INSUFFICIENT_BALANCE', `保费不足：需 ${premium} 分，当前 ${a ? a.balance_fen : '账户不存在'} 分`);
    }
    const pid = rid('POL_');
    h.prepare(`INSERT INTO policy (policy_id, tenant_id, ins_id, account_id, biz_flow_id, exit_id, premium_fen,
      coverage_fen, status, client_req_id, created_at, voided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      pid, o.tenant_id, ip.ins_id, o.account_id, o.biz_flow_id || null, o.exit_id || null,
      premium, ip.coverage_fen, 'ACTIVE', o.client_req_id, Date.now(), null
    );

    let ledger = null;
    if (typeof opts.buildRecord === 'function') {
      const dev = o.device_id || 'DEV-INSURANCE';
      const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(dev);
      const anchor = { hash: a ? a.tail_hash : '', seq: a ? a.tail_seq : 0 };
      const rec = opts.buildRecord(anchor, {
        biz_flow_id: pid, client_req_id: o.client_req_id, device_id: dev,
        amount_fen: premium, pay_type: 'premium', biz_step: SM.STEP.DONE, txn_result: 'premium',
      });
      h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id,
        amount_fen, flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(dev, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id,
          rec.amount_fen, rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), dev, anchor.seq);
      if (!upd.changes) {
        if (!a) h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(dev, rec.hash, rec.seq, Date.now());
        else abort('ANCHOR_CONFLICT', '锚点被并发推进');
      }
      ledger = { seq: rec.seq, hash: rec.hash };
    }
    return { ok: true, code: 'OK', policy: policyGet(pid), premium_fen: premium, base_fen: base, ledger };
  });
}

/* ---------------- 保险外域外发队列（占位 / 留接口） ----------------
 * 理赔出账与退款退保这两件事本系统不做，只登记到 insurance_outbox，
 * 由 lib/insurance-adapter.js 的适配器决定就地占位还是外发到别的系统。
 * 这里只做同步的「登记 + 状态回写」，不碰钱、不改保单终态。
 */

const OB_COLS = `outbox_id, tenant_id, kind, policy_id, biz_flow_id, account_id, amount_fen,
  status, adapter, external_ref, note, client_req_id, created_at, updated_at`;

/** 登记一条外发（事务内幂等：同一保单同一流水同一类型只一条） */
function outboxAddIn(h, o) {
  const ex = h.prepare('SELECT outbox_id, status FROM insurance_outbox WHERE tenant_id = ? AND kind = ? AND policy_id IS ? AND biz_flow_id IS ?')
    .get(o.tenant_id, o.kind, o.policy_id || null, o.biz_flow_id || null);
  if (ex) return { outbox_id: ex.outbox_id, duplicate: true, status: ex.status };
  const id = rid('OB_');
  const t = Date.now();
  h.prepare(`INSERT INTO insurance_outbox (${OB_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, o.tenant_id, o.kind, o.policy_id || null, o.biz_flow_id || null, o.account_id || null,
    Math.round(Number(o.amount_fen) || 0), 'PENDING', null, null, o.note || null, o.client_req_id || null, t, t,
  );
  return { outbox_id: id, duplicate: false, status: 'PENDING' };
}

const outboxGet = (id) => dbx.get(`SELECT ${OB_COLS} FROM insurance_outbox WHERE outbox_id = ?`, id) || null;
const outboxList = (tenantId, limit = 50) => tenantId
  ? dbx.all(`SELECT ${OB_COLS} FROM insurance_outbox WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`, tenantId, limit)
  : dbx.all(`SELECT ${OB_COLS} FROM insurance_outbox ORDER BY created_at DESC LIMIT ?`, limit);

/** 适配器回来后的回写：SENT（外部接手）/ FAILED（外部拒绝）/ PENDING（占位，保持原样） */
function outboxMark(id, o = {}) {
  return inTx((h) => {
    const cur = h.prepare('SELECT outbox_id FROM insurance_outbox WHERE outbox_id = ?').get(id);
    if (!cur) return { ok: false, code: 'NOT_FOUND' };
    h.prepare('UPDATE insurance_outbox SET status = ?, adapter = COALESCE(?, adapter), external_ref = COALESCE(?, external_ref), note = COALESCE(?, note), updated_at = ? WHERE outbox_id = ?')
      .run(o.status || 'PENDING', o.adapter || null, o.external_ref || null, o.note || null, Date.now(), id);
    return { ok: true, code: 'OK', outbox: outboxGet(id) };
  });
}

/** 理赔：只留痕不改钱；同时把「赔付出账」登记到外发队列（占位，待外部系统） */
function policyClaim(o) {
  return inTx((h) => {
    const p = h.prepare('SELECT policy_id, tenant_id, status, account_id, biz_flow_id, premium_fen, coverage_fen FROM policy WHERE policy_id = ?').get(o.policy_id);
    if (!p || p.tenant_id !== o.tenant_id) return { ok: false, code: 'POLICY_NOT_FOUND' };
    if (p.status === 'CLAIMED') {
      const ob = h.prepare("SELECT outbox_id FROM insurance_outbox WHERE tenant_id = ? AND kind = 'CLAIM_SETTLE' AND policy_id IS ?").get(o.tenant_id, p.policy_id);
      return { ok: true, code: 'OK_IDEMPOTENT', policy: policyGet(o.policy_id), outbox_id: ob ? ob.outbox_id : null };
    }
    if (p.status !== 'ACTIVE') return { ok: false, code: 'POLICY_NOT_ACTIVE', msg: `保单状态 ${p.status}` };
    const r = h.prepare("UPDATE policy SET status = 'CLAIMED' WHERE policy_id = ? AND status = 'ACTIVE'").run(o.policy_id);
    if (!r.changes) abort('STEP_CONFLICT', '保单状态已变化');
    h.prepare('INSERT INTO work_order (biz_flow_id, device_id, order_type, content, status, ts) VALUES (?,?,?,?,?,?)')
      .run(o.policy_id, o.device_id || null, 'insurance_claim',
        `理赔申请：${o.reason || '无原因'}（证据 ${o.evidence_ref || '无'}）`, 'open', Date.now());
    const ob = outboxAddIn(h, {
      tenant_id: p.tenant_id, kind: 'CLAIM_SETTLE', policy_id: p.policy_id, biz_flow_id: p.biz_flow_id,
      account_id: p.account_id, amount_fen: p.coverage_fen, client_req_id: o.client_req_id,
      note: `理赔受理：申请赔付额取保额上限 ${p.coverage_fen} 分（未出账）`,
    });
    return { ok: true, code: 'OK', policy: policyGet(o.policy_id), outbox_id: ob.outbox_id };
  });
}

/* ============================ 钩子链 / 统计 ============================ */

function addWorkOrder(o, h) {
  const hh = h || dbx.handle();
  try {
    hh.prepare('INSERT INTO work_order (biz_flow_id, device_id, order_type, content, status, ts) VALUES (?,?,?,?,?,?)')
      .run(o.biz_flow_id, o.device_id || null, o.order_type, o.content, o.status || 'open', Date.now());
    return { ok: true, duplicate: false };
  } catch (e) {
    if (isUnique(e)) return { ok: false, duplicate: true };
    throw e;
  }
}
const hasMark = (flowId, type) => !!dbx.get('SELECT 1 AS x FROM work_order WHERE biz_flow_id = ? AND order_type = ?', flowId, type);
const countMark = (flowId, types) => dbx.get(
  `SELECT COUNT(*) AS c FROM work_order WHERE biz_flow_id = ? AND order_type IN (${types.map(() => '?').join(',')})`,
  flowId, ...types).c;
const listWorkOrders = (limit = 120) => dbx.all('SELECT wo_id, biz_flow_id, device_id, order_type, content, status, ts FROM work_order ORDER BY wo_id DESC LIMIT ?', limit).reverse();

function statAdd(tenantId, day, amountFen, flowsDelta = 1) {
  return inTx((h) => {
    h.prepare(`INSERT INTO stat_daily (tenant_id, date, amount_fen, flows) VALUES (?,?,?,?)
      ON CONFLICT(tenant_id, date) DO UPDATE SET amount_fen = amount_fen + excluded.amount_fen, flows = flows + excluded.flows`)
      .run(tenantId, day, amountFen, flowsDelta);
    return h.prepare('SELECT tenant_id, date, amount_fen, flows FROM stat_daily WHERE tenant_id = ? AND date = ?').get(tenantId, day);
  });
}
const statList = () => dbx.all('SELECT tenant_id, date, amount_fen, flows FROM stat_daily ORDER BY tenant_id, date');

/**
 * 统计累加：guard=true 时在事务内再查一次留痕（正确语义，原子）；
 * guard=false 供 H07 缺陷复现（模拟「无唯一约束 + 并发窗口」，两次调用都累加）。
 */
function statApply(bizFlowId, deviceId, tenantId, day, amountFen, opts = {}) {
  return inTx((h) => {
    if (opts.guard !== false) {
      const ex = h.prepare('SELECT 1 AS x FROM work_order WHERE biz_flow_id = ? AND order_type = ?').get(bizFlowId, 'stat');
      if (ex) return { ok: true, code: 'OK_NOOP' };
    }
    addWorkOrder({ biz_flow_id: bizFlowId, device_id: deviceId, order_type: 'stat', content: `累加 ${amountFen} 分到 ${tenantId}/${day}` }, h);
    h.prepare(`INSERT INTO stat_daily (tenant_id, date, amount_fen, flows) VALUES (?,?,?,1)
      ON CONFLICT(tenant_id, date) DO UPDATE SET amount_fen = amount_fen + excluded.amount_fen, flows = flows + 1`)
      .run(tenantId, day, amountFen);
    const row = h.prepare('SELECT tenant_id, date, amount_fen, flows FROM stat_daily WHERE tenant_id = ? AND date = ?').get(tenantId, day);
    return { ok: true, code: 'OK', row };
  });
}

/* ============================ 账本 ============================ */

function ledgerAnchor(deviceId) {
  const a = dbx.get('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?', deviceId);
  return a ? { hash: a.tail_hash, seq: a.tail_seq } : { hash: '', seq: 0 };
}
function ledgerRecords(deviceId, limit = 300) {
  return dbx.all(`SELECT seq, hash, prev_hash, biz_flow_id, client_req_id, amount_fen, flow_state, txn_result,
    clock_trust, ts_utc, algo FROM ledger_record WHERE device_id = ? ORDER BY seq ASC LIMIT ?`, deviceId, limit);
}
function ledgerOf(deviceId, limit) {
  return { anchor: ledgerAnchor(deviceId), records: ledgerRecords(deviceId, limit) };
}

/** 追加一条见证记录；cas=true 时用 tail_seq 做条件更新（正确语义） */
function appendRecord(deviceId, rec, opts = {}) {
  const cas = opts.cas !== false;
  return inTx((h) => {
    const a = h.prepare('SELECT tail_hash, tail_seq FROM ledger_anchor WHERE device_id = ?').get(deviceId);
    const anchor = a ? { hash: a.tail_hash, seq: a.tail_seq } : { hash: '', seq: 0 };
    // expectSeq 语义 = 本次要写入的新记录 seq（= 读到的 tail_seq + 1）
    if (cas && opts.expectSeq !== undefined && anchor.seq + 1 !== opts.expectSeq) {
      return { ok: false, code: 'ANCHOR_CONFLICT', msg: `锚点已被推进：期望 seq=${opts.expectSeq}，实际 ${anchor.seq}` };
    }
    try {
      h.prepare(`INSERT INTO ledger_record (device_id, seq, hash, prev_hash, biz_flow_id, client_req_id, amount_fen,
        flow_state, txn_result, clock_trust, ts_utc, algo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(deviceId, rec.seq, rec.hash, rec.prev_hash, rec.biz_flow_id, rec.client_req_id, rec.amount_fen,
          rec.flow_state, rec.txn_result, rec.clock_trust || 0, rec.ts_utc, rec.algo, Date.now());
    } catch (e) {
      if (isUnique(e)) return { ok: false, code: 'ANCHOR_CONFLICT', msg: `seq=${rec.seq} 已被占用` };
      throw e;
    }
    if (a) {
      const upd = h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ? AND tail_seq = ?')
        .run(rec.hash, rec.seq, Date.now(), deviceId, anchor.seq);
      if (!upd.changes && cas) return { ok: false, code: 'ANCHOR_CONFLICT', msg: '锚点被并发推进' };
      if (!upd.changes) h.prepare('UPDATE ledger_anchor SET tail_hash = ?, tail_seq = ?, updated_at = ? WHERE device_id = ?').run(rec.hash, rec.seq, Date.now(), deviceId);
    } else {
      h.prepare('INSERT INTO ledger_anchor (device_id, tail_hash, tail_seq, updated_at) VALUES (?,?,?,?)').run(deviceId, rec.hash, rec.seq, Date.now());
    }
    return { ok: true, code: 'OK', hash: rec.hash };
  });
}

/* ============================ nonce ============================ */

/** 返回 {replay:true} 表示 600s 内用过；bypass=true 时只记录不拦（H02） */
function useNonce(deviceId, nonce, ttlMs, bypass) {
  return inTx((h) => {
    const now = Date.now();
    const row = h.prepare('SELECT expire_at FROM nonce WHERE device_id = ? AND nonce = ?').get(deviceId, nonce);
    if (row && row.expire_at > now) {
      if (bypass) return { replay: true, bypassed: true };
      return { replay: true, bypassed: false };
    }
    if (row) h.prepare('UPDATE nonce SET expire_at = ? WHERE device_id = ? AND nonce = ?').run(now + ttlMs, deviceId, nonce);
    else h.prepare('INSERT INTO nonce (device_id, nonce, expire_at) VALUES (?,?,?)').run(deviceId, nonce, now + ttlMs);
    return { replay: false };
  });
}

/* ============================ 广告 ============================ */

/** tenantId 为空 = 全租户视角（仅运营台快照用）；接口一律传当前设备租户 */
function adSlotList(tenantId) {
  const sql = `SELECT s.slot_id, s.tenant_id, s.name, s.status, s.cpa_bp,
    c.campaign_id, c.name AS campaign_name, c.pricing, c.unit_price_fen, c.cpa_bp AS campaign_cpa_bp,
    c.ad_class, c.compliance_ref
    FROM ad_slot s LEFT JOIN ad_campaign c ON c.slot_id = s.slot_id AND c.status = 'on'
    ${tenantId ? 'WHERE s.tenant_id = ?' : ''} ORDER BY s.slot_id`;
  return tenantId ? dbx.all(sql, tenantId) : dbx.all(sql);
}
function adCampaignList(tenantId) {
  const sql = `SELECT campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status,
    ad_class, compliance_ref, budget_fen, start_day, end_day FROM ad_campaign`
    + (tenantId ? ' WHERE tenant_id = ?' : '') + ' ORDER BY campaign_id';
  return tenantId ? dbx.all(sql, tenantId) : dbx.all(sql);
}
const adCampaignGet = (campaignId) => dbx.get(
  `SELECT campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status,
   ad_class, compliance_ref, budget_fen, start_day, end_day FROM ad_campaign WHERE campaign_id = ?`, campaignId) || null;
const adSlotGet = (slotId) => dbx.get('SELECT slot_id, tenant_id, name, status, cpa_bp FROM ad_slot WHERE slot_id = ?', slotId) || null;

/** 已结算消耗（按活动累计，不含当天这一行，供覆盖式重算时算剩余预算） */
function adSpent(campaignId, excludeDay) {
  const row = excludeDay
    ? dbx.get('SELECT COALESCE(SUM(amount_fen),0) AS s FROM ad_settlement WHERE campaign_id = ? AND day <> ?', campaignId, excludeDay)
    : dbx.get('SELECT COALESCE(SUM(amount_fen),0) AS s FROM ad_settlement WHERE campaign_id = ?', campaignId);
  return row ? row.s : 0;
}

/**
 * 投放（写接口）：排期 + 预算 + 分级。
 * 分级不是"填个字段"，是入投前的闸门：ALLIANCE / DIRECT 没凭证直接不许建。
 */
function adCampaignCreate(o) {
  return inTx((h) => {
    const s = h.prepare('SELECT slot_id, tenant_id, status FROM ad_slot WHERE slot_id = ?').get(o.slot_id);
    if (!s || s.tenant_id !== o.tenant_id) return { ok: false, code: 'SLOT_NOT_FOUND', msg: `广告位 ${o.slot_id} 不存在` };
    if (s.status !== 'on') return { ok: false, code: 'SLOT_OFF', msg: `广告位 ${o.slot_id} 已停用` };
    const pricing = String(o.pricing || '').toUpperCase();
    if (pricing !== 'CPM' && pricing !== 'CPC') return { ok: false, code: 'BAD_REQUEST', msg: 'pricing 只能是 CPM / CPC' };
    const price = Math.round(Number(o.unit_price_fen) || 0);
    if (!(price > 0)) return { ok: false, code: 'BAD_REQUEST', msg: 'unit_price_fen 必须是正整数（分）' };
    const cls = String(o.ad_class || 'VIRTUAL').toUpperCase();
    if (!['VIRTUAL', 'ALLIANCE', 'DIRECT'].includes(cls)) return { ok: false, code: 'BAD_REQUEST', msg: 'ad_class 只能是 VIRTUAL / ALLIANCE / DIRECT' };
    if (cls !== 'VIRTUAL' && !o.compliance_ref) {
      return { ok: false, code: 'COMPLIANCE_MISSING', msg: `${cls} 活动必须带 compliance_ref（法务凭证号）才能建` };
    }
    const budget = Math.max(0, Math.round(Number(o.budget_fen) || 0));
    const id = o.campaign_id || rid('CMP_');
    if (h.prepare('SELECT 1 AS x FROM ad_campaign WHERE campaign_id = ?').get(id)) {
      return { ok: false, code: 'CAMPAIGN_EXISTS', msg: `活动 ${id} 已存在` };
    }
    h.prepare(`INSERT INTO ad_campaign (campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp,
      status, created_at, ad_class, compliance_ref, budget_fen, start_day, end_day) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, o.slot_id, o.tenant_id, o.name || id, pricing, price, 0,
      'on', Date.now(), cls, o.compliance_ref || null, budget, o.start_day || null, o.end_day || null
    );
    return { ok: true, code: 'OK', campaign: adCampaignGet(id), spent_fen: 0, remain_fen: budget || null };
  });
}

/** 发布闸门：ALLIANCE / DIRECT 必须有凭证号，否则不许发布（uncertain 一律按不可发布处理） */
function adPublishable(c) {
  if (!c) return { publishable: false, why: 'CAMPAIGN_NOT_FOUND' };
  const cls = c.ad_class || 'VIRTUAL';
  if (c.status !== 'on') return { publishable: false, ad_class: cls, why: 'CAMPAIGN_OFF' };
  if (cls === 'VIRTUAL') return { publishable: true, ad_class: cls, why: 'OK_VIRTUAL', note: '游戏内虚拟广告，不构成商业广告' };
  if (!c.compliance_ref) return { publishable: false, ad_class: cls, why: 'COMPLIANCE_MISSING', note: '缺少法务凭证号（COMPLIANCE_MISSING）' };
  return { publishable: true, ad_class: cls, why: 'OK', note: '凭证在案' };
}

/**
 * 上报曝光/点击。幂等键 client_req_id 唯一，重复上报不重复计费。
 * CPC：事件级计费额 = 单次点击价；CPM：事件级记 0，按千次曝光在结算时算。
 */
function adTrack(o) {
  return inTx((h) => {
    const c = h.prepare('SELECT campaign_id, slot_id, tenant_id, pricing, unit_price_fen, status, ad_class, compliance_ref, budget_fen, start_day, end_day FROM ad_campaign WHERE campaign_id = ?').get(o.campaign_id);
    if (!c) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', msg: `活动 ${o.campaign_id} 不存在` };
    // 租户隔离：别家的活动按“不存在”处理
    if (o.tenant_id && c.tenant_id !== o.tenant_id) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', msg: `活动 ${o.campaign_id} 不存在` };
    // 发布闸门：非 VIRTUAL 且无凭证 → 拒绝计费（先拦，钱不进账，比事后追账便宜）
    const gate = adPublishable(c);
    if (!gate.publishable) return { ok: false, code: 'NOT_PUBLISHABLE', msg: `${gate.why}：${gate.note || ''}`.trim(), ad_class: gate.ad_class };
    // 排期：不在投放窗口内一律不记
    const d = utcDay();
    if (c.start_day && d < c.start_day) return { ok: false, code: 'CAMPAIGN_OFF', msg: `投放未开始（${c.start_day} 起）` };
    if (c.end_day && d > c.end_day) return { ok: false, code: 'CAMPAIGN_OFF', msg: `投放已结束（${c.end_day} 止）` };
    // 预算刚性：已结算消耗打满就停投（不靠事后超付再退）
    if (c.budget_fen > 0 && adSpent(c.campaign_id) >= c.budget_fen) {
      return { ok: false, code: 'BUDGET_EXHAUSTED', msg: `预算已用尽（${c.budget_fen} 分）` };
    }
    const kind = o.kind === 'click' ? 'click' : 'impression';
    const billed = c.pricing === 'CPC' && kind === 'click' ? c.unit_price_fen : 0;
    try {
      h.prepare(`INSERT INTO ad_event (event_id, client_req_id, slot_id, campaign_id, kind, player_id, ts, day, billed_fen, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(o.event_id, o.client_req_id, c.slot_id, c.campaign_id, kind, o.player_id || '', Date.now(), utcDay(), billed, Date.now());
    } catch (e) {
      if (isUnique(e)) {
        const ex = h.prepare('SELECT event_id, billed_fen FROM ad_event WHERE client_req_id = ? OR event_id = ?').get(o.client_req_id, o.event_id);
        return { ok: true, code: 'DUPLICATE_EVENT', msg: '同一事件已上报，不重复计费', event_id: ex ? ex.event_id : o.event_id, billed_fen: ex ? ex.billed_fen : 0 };
      }
      throw e;
    }
    return { ok: true, code: 'OK', kind, billed_fen: billed, day: utcDay() };
  });
}

function adAgg(day, tenantId) {
  const sql = `SELECT e.slot_id, e.campaign_id, e.kind, COUNT(*) AS n FROM ad_event e
    JOIN ad_campaign c ON c.campaign_id = e.campaign_id
    WHERE e.day = ?${tenantId ? ' AND c.tenant_id = ?' : ''} GROUP BY e.slot_id, e.campaign_id, e.kind`;
  return tenantId ? dbx.all(sql, day, tenantId) : dbx.all(sql, day);
}

/** 结算：按 活动计价 × 当日事件汇总；同一 (slot, day) 幂等覆盖 */
function adSettle(slotId, day, tenantId, campaignId) {
  return inTx((h) => {
    const s = h.prepare('SELECT slot_id, tenant_id FROM ad_slot WHERE slot_id = ?').get(slotId);
    if (!s) return { ok: false, code: 'NOT_FOUND', msg: `广告位 ${slotId} 不存在` };
    if (tenantId && s.tenant_id !== tenantId) return { ok: false, code: 'NOT_FOUND', msg: `广告位 ${slotId} 不存在` };
    const c = campaignId
      ? h.prepare('SELECT campaign_id, pricing, unit_price_fen, budget_fen FROM ad_campaign WHERE campaign_id = ? AND slot_id = ?').get(campaignId, slotId)
      : h.prepare("SELECT campaign_id, pricing, unit_price_fen, budget_fen FROM ad_campaign WHERE slot_id = ? AND status = 'on'").get(slotId);
    if (!c) return { ok: false, code: 'CAMPAIGN_NOT_FOUND', msg: `广告位 ${slotId} 无在投活动` };
    const imp = h.prepare("SELECT COUNT(*) AS c FROM ad_event WHERE slot_id = ? AND day = ? AND kind = 'impression'").get(slotId, day).c;
    const clk = h.prepare("SELECT COUNT(*) AS c FROM ad_event WHERE slot_id = ? AND day = ? AND kind = 'click'").get(slotId, day).c;
    let amount, basis;
    if (c.pricing === 'CPM') {
      amount = Math.round((imp * c.unit_price_fen) / 1000);
      basis = `CPM ${c.unit_price_fen} 分/千次 × ${imp} 次曝光 ÷ 1000 = ${amount} 分（四舍五入到分）`;
    } else {
      amount = clk * c.unit_price_fen;
      basis = `CPC ${c.unit_price_fen} 分/次 × ${clk} 次点击 = ${amount} 分`;
    }
    // 预算刚性：本次结算额不得超过剩余预算（当天这一行不计入已消耗，因为要覆盖式重算）
    if (c.budget_fen > 0) {
      const spent = h.prepare('SELECT COALESCE(SUM(amount_fen),0) AS s FROM ad_settlement WHERE campaign_id = ? AND day <> ?')
        .get(c.campaign_id, day).s;
      const remain = Math.max(0, c.budget_fen - spent);
      if (amount > remain) {
        basis += `；预算封顶：已消耗 ${spent} / 预算 ${c.budget_fen}，剩余 ${remain} 分，按剩余结算`;
        amount = remain;
      }
    }
    const sid = `ST-${slotId}-${day}`;
    h.prepare(`INSERT INTO ad_settlement (settle_id, slot_id, campaign_id, day, pricing, impressions, clicks, amount_fen, basis, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(slot_id, day) DO UPDATE SET impressions = excluded.impressions, clicks = excluded.clicks,
        amount_fen = excluded.amount_fen, basis = excluded.basis, created_at = excluded.created_at`)
      .run(sid, slotId, c.campaign_id, day, c.pricing, imp, clk, amount, basis, Date.now());
    return { ok: true, code: 'OK', settlement: { settle_id: sid, slot_id: slotId, campaign_id: c.campaign_id, day, pricing: c.pricing, impressions: imp, clicks: clk, amount_fen: amount, basis } };
  });
}

function adSettlementList(day, tenantId) {
  if (day) {
    return tenantId
      ? dbx.all(`SELECT a.* FROM ad_settlement a JOIN ad_slot s ON s.slot_id = a.slot_id WHERE a.day = ? AND s.tenant_id = ? ORDER BY a.slot_id`, day, tenantId)
      : dbx.all('SELECT * FROM ad_settlement WHERE day = ? ORDER BY slot_id', day);
  }
  return tenantId
    ? dbx.all(`SELECT a.* FROM ad_settlement a JOIN ad_slot s ON s.slot_id = a.slot_id WHERE s.tenant_id = ? ORDER BY a.day DESC, a.slot_id`, tenantId)
    : dbx.all('SELECT * FROM ad_settlement ORDER BY day DESC, slot_id');
}
function adEventCount(day, tenantId) {
  const d = day || utcDay();
  const rows = tenantId
    ? dbx.all(`SELECT e.kind, COUNT(*) AS c FROM ad_event e JOIN ad_campaign c ON c.campaign_id = e.campaign_id
       WHERE e.day = ? AND c.tenant_id = ? GROUP BY e.kind`, d, tenantId)
    : dbx.all("SELECT kind, COUNT(*) AS c FROM ad_event WHERE day = ? GROUP BY kind", d);
  const out = { impression: 0, click: 0 };
  for (const r of rows) out[r.kind] = r.c;
  return out;
}

/* ============================ 商户 / 出口 ============================ */

const EXIT_COLS = `exit_id, tenant_id, merchant_id, device_id, player_id, scene_id, kind, actions,
  client_req_id, status, exp_at, opened_at, closed_at, outcome, created_at`;

function rowToExit(r) {
  if (!r) return null;
  let actions = [];
  try { actions = JSON.parse(r.actions || '[]'); } catch (_) { actions = []; }
  return {
    exit_id: r.exit_id, tenant_id: r.tenant_id, merchant_id: r.merchant_id, device_id: r.device_id,
    player_id: r.player_id, scene_id: r.scene_id, kind: r.kind, actions,
    client_req_id: r.client_req_id, status: r.status, exp_at: r.exp_at,
    opened_at: r.opened_at, closed_at: r.closed_at, outcome: r.outcome, created_at: r.created_at,
  };
}

function merchantList(tenantId) {
  const sql = 'SELECT merchant_id, tenant_id, name, status, callback_url, theme FROM merchant'
    + (tenantId ? ' WHERE tenant_id = ?' : '') + ' ORDER BY merchant_id';
  return tenantId ? dbx.all(sql, tenantId) : dbx.all(sql);
}
const merchantGet = (id) => dbx.get('SELECT merchant_id, tenant_id, name, status, callback_url, theme FROM merchant WHERE merchant_id = ?', id) || null;

const EXIT_KINDS = ['shop', 'ad_gate', 'insurance_counter', 'invoice_desk'];
const EXIT_ACTIONS = ['order', 'insure', 'ad', 'invoice'];

/**
 * 开出口：游戏侧说“他要走出这个场景了”，平台给一个一次性链接。
 * 幂等键 = (device_id, client_req_id)；token 不落库，由 httpapi 用设备密钥现签现验。
 */
function createExit(o) {
  return inTx((h) => {
    const pre = h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE device_id = ? AND client_req_id = ?`)
      .get(o.device_id, o.client_req_id);
    if (pre) return { ok: true, code: 'OK_IDEMPOTENT', exit: rowToExit(pre) };

    if (!o.tenant_id) abort('BAD_REQUEST', '出口必须归属租户');
    const m = h.prepare('SELECT merchant_id, tenant_id, name, status FROM merchant WHERE merchant_id = ?').get(o.merchant_id);
    if (!m || m.tenant_id !== o.tenant_id) abort('MERCHANT_NOT_FOUND', `商户 ${o.merchant_id} 不存在`);
    if (m.status !== 'on') abort('MERCHANT_OFF', `商户 ${o.merchant_id} 已停用`);

    const kind = EXIT_KINDS.includes(o.kind) ? o.kind : 'shop';
    const acts = Array.isArray(o.actions) && o.actions.length
      ? o.actions.filter((a) => EXIT_ACTIONS.includes(a))
      : ['order', 'invoice'];
    if (!o.player_id) abort('BAD_REQUEST', 'player_id 必填（付款账户）');
    const ttl = Math.max(30, Math.min(Number(o.ttl_s) || 600, 3600));
    const id = rid('EX_');
    h.prepare(`INSERT INTO exit_session (${EXIT_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, o.tenant_id, m.merchant_id, o.device_id, o.player_id, o.scene_id || null, kind,
      JSON.stringify(acts), o.client_req_id, 'CREATED', nowS() + ttl, null, null, null, Date.now()
    );
    return {
      ok: true, code: 'OK', ttl_s: ttl,
      exit: rowToExit(h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id)),
      merchant: { merchant_id: m.merchant_id, name: m.name },
    };
  });
}

const exitGet = (id) => rowToExit(dbx.get(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`, id));

/** 过期判定（读时兜底，不靠定时器）：过点且未结束就置 EXPIRED */
function exitExpireIfNeeded(id) {
  return inTx((h) => {
    const r = h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id);
    if (!r) return { ok: false, code: 'EXIT_NOT_FOUND' };
    if ((r.status === 'CREATED' || r.status === 'OPENED') && r.exp_at <= nowS()) {
      h.prepare("UPDATE exit_session SET status = 'EXPIRED', outcome = 'expired', closed_at = ? WHERE exit_id = ? AND status IN ('CREATED','OPENED')")
        .run(Date.now(), id);
      return { ok: true, code: 'OK', exit: rowToExit(h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id)) };
    }
    return { ok: true, code: 'OK', exit: rowToExit(r) };
  });
}

/** 打开（第一次进门户）：CAS CREATED→OPENED，重复打开幂等 */
function exitOpen(id) {
  return inTx((h) => {
    const r = h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id);
    if (!r) return { ok: false, code: 'EXIT_NOT_FOUND' };
    if (r.status === 'CREATED') {
      h.prepare("UPDATE exit_session SET status = 'OPENED', opened_at = ? WHERE exit_id = ? AND status = 'CREATED'").run(Date.now(), id);
      return { ok: true, code: 'OK', exit: rowToExit(h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id)) };
    }
    return { ok: true, code: r.status === 'OPENED' ? 'OK' : 'OK_NOOP', exit: rowToExit(r) };
  });
}

/** 出口上的流水汇总（门户展示与回写都用它） */
function exitAggregate(exitId) {
  const flows = dbx.all(`SELECT ${FLOW_COLS} FROM orders WHERE exit_id = ? ORDER BY create_ts ASC, rowid ASC`, exitId).map(rowToFlow);
  let total = 0, refunded = 0;
  for (const f of flows) {
    if (f.biz_step === 3) total += f.amount_fen;
    if (f.biz_step === 9 && f.txn_result === 'refunded') refunded += f.amount_fen;
  }
  return { flows, count: flows.length, total_fen: total, refunded_fen: refunded, net_fen: total - refunded };
}

/**
 * 关出口：有已支付流水 → COMPLETED(outcome=paid)，一笔没有 → ABANDONED。
 * 重复关闭幂等；已 EXPIRED 的不再改写（过期就是过期，不追认成交）。
 */
function exitClose(id, outcome) {
  return inTx((h) => {
    const r = h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id);
    if (!r) return { ok: false, code: 'EXIT_NOT_FOUND' };
    if (r.status === 'COMPLETED' || r.status === 'ABANDONED' || r.status === 'EXPIRED') {
      return { ok: true, code: 'OK_IDEMPOTENT', exit: rowToExit(r), agg: exitAggregate(id) };
    }
    const n = h.prepare('SELECT COUNT(*) AS c FROM orders WHERE exit_id = ? AND biz_step = 3').get(id).c;
    const status = n > 0 ? 'COMPLETED' : 'ABANDONED';
    const out = outcome || (n > 0 ? 'paid' : 'skipped');
    h.prepare('UPDATE exit_session SET status = ?, outcome = ?, closed_at = ? WHERE exit_id = ? AND status IN (?,?)')
      .run(status, out, Date.now(), id, 'CREATED', 'OPENED');
    return {
      ok: true, code: 'OK',
      exit: rowToExit(h.prepare(`SELECT ${EXIT_COLS} FROM exit_session WHERE exit_id = ?`).get(id)),
      agg: exitAggregate(id),
    };
  });
}

function exitList(tenantId, limit = 60) {
  const sql = `SELECT ${EXIT_COLS} FROM exit_session` + (tenantId ? ' WHERE tenant_id = ?' : '')
    + ' ORDER BY created_at DESC LIMIT ?';
  return (tenantId ? dbx.all(sql, tenantId, limit) : dbx.all(sql, limit)).map(rowToExit);
}

/* ============================ 杂项 ============================ */

function reset(seed = true) { dbx.resetBusiness(seed); }

function dbStatus() {
  const o = dbx.get("SELECT COUNT(*) AS c FROM orders").c;
  const l = dbx.get('SELECT COUNT(*) AS c FROM ledger_record').c;
  return { file: dbx.DB_FILE, orders: o, ledger_records: l, ...dbx.schemaReport() };
}

module.exports = {
  STEP: SM.STEP,
  utcDay, rid,
  getFlow, listFlows, findByKey, createFlow, casAdvance, setLastCode,
  settleOrder, refundOrder, creditAccount,
  accountGet, accountList, productList, itemList,
  addWorkOrder, hasMark, countMark, listWorkOrders,
  statAdd, statApply, statList,
  ledgerAnchor, ledgerRecords, ledgerOf, appendRecord,
  useNonce,
  adSlotList, adSlotGet, adCampaignList, adCampaignGet, adCampaignCreate, adPublishable, adSpent,
  adTrack, adAgg, adSettle, adSettlementList, adEventCount,
  checkoutCreate, checkoutAddItem, checkoutRemoveItem, checkoutCancel, checkoutPay, checkoutGet, checkoutList,
  insProductList, insProductGet, policyBuy, policyGet, policyClaim, policyList,
  outboxAddIn, outboxGet, outboxList, outboxMark,
  merchantList, merchantGet, createExit, exitGet, exitExpireIfNeeded, exitOpen, exitAggregate, exitClose, exitList,
  reset, dbStatus,
};