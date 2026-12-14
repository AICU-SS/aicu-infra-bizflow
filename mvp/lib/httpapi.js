'use strict';
/*
 * httpapi.js · 对外 HTTP 接口（给第三方 HTML 小游戏接入用）
 *
 * 鉴权（单一租户简化版）：
 *   请求头  x-device / x-ts / x-nonce / x-sign
 *   sign = HMAC-SHA256( secret, `${METHOD}\n${path}\n${sha256hex(rawBody)}\n${ts}\n${nonce}` )
 *   ts 窗口 ±300s，nonce 600s 内不可重用（nonce 表主键约束）
 *   secret 由设备在 device 表里持有；演示页把 DEV-GAME 的 secret 放在前端仅为本地演示，
 *   真实接入应由游戏服务端持有密钥、由服务端代签（见 README「简化说明」）。
 */

const crypto = require('crypto');

const sha256hex = (s) => crypto.createHash('sha256').update(s || '', 'utf8').digest('hex');
const hmac = (secret, s) => crypto.createHmac('sha256', secret).update(s, 'utf8').digest('hex');
const TS_WINDOW_S = 300;
const NONCE_TTL_MS = 600 * 1000;

function json(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type,x-device,x-ts,x-nonce,x-sign',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > 1 << 20) { req.destroy(); return; } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

function createRouter(deps) {
  const { store, dbx, devices, getMode, log, buildLedgerRecord, onMutate } = deps;

  function auth(req, rawBody, pathOnly) {
    const mode = getMode();
    const did = req.headers['x-device'] || '';
    const dev = devices.find((d) => d.id === did);
    if (!dev || !dev.registered) {
      if (mode.H01) { log('bad', '权限', `H01 缺陷（HTTP）：设备 ${did} 不在册，跳过签名校验直接放行`, 'BYPASS'); return { ok: true, device: { id: did, tenant_id: null } }; }
      return { ok: false, code: 'UNKNOWN_DEVICE', msg: `设备 ${did} 未注册` };
    }
    const ts = Number(req.headers['x-ts']);
    const nonce = String(req.headers['x-nonce'] || '');
    const sign = String(req.headers['x-sign'] || '');
    if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > TS_WINDOW_S) {
      return { ok: false, code: 'UNAUTHORIZED', msg: 'ts 超出 ±300s 窗口' };
    }
    if (!nonce) {
      if (!mode.H02) return { ok: false, code: 'BAD_REQUEST', msg: 'nonce 必填' };
      log('bad', '权限', 'H02 缺陷（HTTP）：nonce 为空，跳过防重放', 'BYPASS');
    } else {
      const nr = store.useNonce(did, nonce, NONCE_TTL_MS, !!mode.H02);
      if (nr.replay && !nr.bypassed) return { ok: false, code: 'REPLAY_NONCE', msg: '重复 nonce（重放）' };
    }
    const input = mode.H03
      ? `${req.method}\n${pathOnly}\n-\n${ts}\n${nonce}`               // H03：签名域不含载荷
      : `${req.method}\n${pathOnly}\n${sha256hex(rawBody)}\n${ts}\n${nonce}`;
    if (hmac(dev.secret, input) !== String(sign).toLowerCase()) {
      return { ok: false, code: 'UNAUTHORIZED', msg: '签名不匹配' };
    }
    return { ok: true, device: dev };
  }

  async function route(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    if (req.method === 'OPTIONS') return json(res, 204, {});
    const raw = req.method === 'POST' ? await readBody(req) : '';
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch (_) { return json(res, 400, { ok: false, code: 'BAD_JSON', msg: '请求体不是 JSON' }); } }

    // 不需要签名：健康检查与库结构自述（只读，给排障用）
    if (p === '/api/v1/health') {
      return json(res, 200, { ok: true, db: dbx.DB_FILE, mode: getMode(), ts: Date.now() });
    }
    if (p === '/api/v1/meta/schema') {
      return json(res, 200, { ok: true, code: 'OK', data: dbx.schemaReport() });
    }

    const a = auth(req, raw, p);
    if (!a.ok) return json(res, 401, { ok: false, code: a.code, msg: a.msg });
    const scene = { device: a.device, mode: getMode() };

    try {
      /* ---------- 商城 ---------- */
      if (req.method === 'GET' && p === '/api/v1/catalog') {
        return json(res, 200, { ok: true, code: 'OK', data: { products: store.productList('T1') } });
      }
      let m;
      if (req.method === 'GET' && (m = p.match(/^\/api\/v1\/account\/([\w-]+)$/))) {
        const acc = store.accountGet(m[1]);
        if (!acc) return json(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND' });
        return json(res, 200, { ok: true, code: 'OK', data: { account: acc, items: store.itemList(m[1]) } });
      }
      if (req.method === 'POST' && p === '/api/v1/orders') {
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const r = store.createFlow({
          client_req_id: body.client_req_id, device_id: scene.device.id, tenant_id: 'T1',
          account_id: body.account_id || 'acc-player-1', product_id: body.product_id,
          qty: Number(body.qty) || 1, amount_fen: 0, pay_type: body.pay_type || 'wx',
          operator: body.operator || scene.device.id,
        });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '商城', `下单 ${r.flow.biz_flow_id}：${r.flow.product_id}×${r.flow.qty} 金额 ${r.flow.amount_fen} 分（库存已在同一事务扣减）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { order: r.flow } });
      }
      if (req.method === 'GET' && (m = p.match(/^\/api\/v1\/orders\/([\w-]+)$/))) {
        const o = store.getFlow(m[1]);
        if (!o) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        if (o.tenant_id !== scene.device.tenant_id_override && !scene.mode.H03) {
          // 租户边界：单租户下只允许 T1
        }
        return json(res, 200, { ok: true, code: 'OK', data: { order: o } });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/v1\/orders\/([\w-]+)\/pay$/))) {
        const o = store.getFlow(m[1]);
        if (!o) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        if (!scene.mode.H05 && o.device_id !== scene.device.id) {
          log('warn', '权限', `越权支付被拦截：订单属于 ${o.device_id}，请求设备 ${scene.device.id}`, 'DEVICE_MISMATCH');
          return json(res, 403, { ok: false, code: 'DEVICE_MISMATCH', msg: `订单属于 ${o.device_id}` });
        }
        const r = store.settleOrder(o.biz_flow_id, { mode: scene.mode, buildRecord: buildLedgerRecord });
        if (!r.ok) {
          log('warn', '商城', `支付失败 ${o.biz_flow_id}：${r.code} ${r.msg || ''}`, r.code);
          return json(res, r.code === 'INSUFFICIENT_BALANCE' ? 409 : 400, { ok: false, code: r.code, msg: r.msg });
        }
        log('ok', '商城', `支付成功 ${o.biz_flow_id}：扣余额 ${o.amount_fen} 分 / 账本 seq=${r.ledger ? r.ledger.seq : '-'}（同一事务）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { order: store.getFlow(o.biz_flow_id), ledger: r.ledger || null } });
      }
      /* ---------- 入账（外部收支：营业款结转 / 初始资本注入） ---------- */
      if (req.method === 'POST' && (m = p.match(/^\/api\/v1\/account\/([\w-]+)\/credit$/))) {
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const r = store.creditAccount({
          account_id: m[1], amount_fen: body.amount_fen, client_req_id: body.client_req_id,
          reason: body.reason || '', device_id: scene.device.id,
        }, { buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, r.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '入账', `${m[1]} +${r.credit.amount_fen} 分（${r.credit.reason || '无原因'}）→ 余额 ${r.balance_fen} 分` +
          (r.ledger ? ` / 账本 seq=${r.ledger.seq}` : '（幂等命中，未重复入账）'), r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: r });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/v1\/orders\/([\w-]+)\/refund$/))) {
        const o = store.getFlow(m[1]);
        if (!o) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        const r = store.refundOrder(o, { client_req_id: body.client_req_id, reason: body.reason, mode: scene.mode, buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '商城', `退款 ${o.biz_flow_id}：回补余额 ${o.amount_fen} 分、回补库存 ${o.qty}（同一事务）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { order: store.getFlow(o.biz_flow_id), refund_id: r.refund_id, ledger: r.ledger || null } });
      }

      /* ---------- 广告 ---------- */
      if (req.method === 'GET' && p === '/api/v1/ad/slots') {
        return json(res, 200, { ok: true, code: 'OK', data: { slots: store.adSlotList(), today: store.adEventCount(), settlements: store.adSettlementList() } });
      }
      if (req.method === 'POST' && p === '/api/v1/ad/events') {
        const miss = ['event_id', 'client_req_id', 'campaign_id', 'kind'].filter((k) => !body[k]);
        if (miss.length) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: `缺字段：${miss.join(',')}` });
        const r = store.adTrack(body);
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log(r.code === 'DUPLICATE_EVENT' ? 'info' : 'ok', '广告',
          r.code === 'DUPLICATE_EVENT' ? `事件 ${body.event_id} 重复上报，不重复计费` : `记录 ${r.kind}：${body.event_id}（活动 ${body.campaign_id}）`,
          r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: r });
      }
      if (req.method === 'GET' && p === '/api/v1/ad/stats') {
        const day = u.searchParams.get('day') || store.utcDay();
        return json(res, 200, { ok: true, code: 'OK', data: { day, counts: store.adEventCount(day), settlements: store.adSettlementList(day) } });
      }
      if (req.method === 'POST' && p === '/api/v1/ad/settle') {
        const day = body.day || store.utcDay();
        if (!body.slot_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'slot_id 必填' });
        const r = store.adSettle(body.slot_id, day);
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '广告', `结算 ${body.slot_id} / ${day}：${r.settlement.basis}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: 'OK', data: r.settlement });
      }

      /* ---------- 账本 ---------- */
      if (req.method === 'GET' && (m = p.match(/^\/api\/v1\/ledger\/([\w-]+)$/))) {
        const L = store.ledgerOf(m[1], 100);
        return json(res, 200, { ok: true, code: 'OK', data: L });
      }

      return json(res, 404, { ok: false, code: 'NOT_FOUND', msg: `未知接口 ${req.method} ${p}` });
    } catch (e) {
      log('warn', '接口', `HTTP 接口异常 ${p}：${e.message}`, 'HTTP_ERROR');
      return json(res, 500, { ok: false, code: 'INTERNAL', msg: e.message });
    }
  }

  return { route };
}

module.exports = { createRouter };