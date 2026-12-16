'use strict';
/*
 * httpapi.js · 对外 HTTP 接口（给第三方 HTML 小游戏接入用）
 *
 * 鉴权（设备级 + 接口级租户隔离）：
 *   请求头  x-device / x-ts / x-nonce / x-sign
 *   sign = HMAC-SHA256( secret, `${METHOD}\n${path}\n${sha256hex(rawBody)}\n${ts}\n${nonce}` )
 *   ts 窗口 ±300s，nonce 600s 内不可重用（nonce 表主键约束）
 *   租户：一律取签名设备的 tenant_id，不再写死 'T1'；跨租户对象按“不存在”处理（404，不泄漏）。
 *
 * 出口门户（/portal/…）：不签名，凭一次性 token 进入；token 用签发设备密钥验签，
 *   购买动作在服务端落成「游戏侧代玩家下单」，所以游戏侧仍持有密钥、门户页零密钥。
 *
 * 广告闸门：ad_class=VIRTUAL 可发布；ALLIANCE / DIRECT 必须带 compliance_ref，否则拒绝计费。
 *
 * 路由组织（2026-12-16 小步重构）：分发不再用一长串 if/else，而是一张显式路由表——
 *   每条目 { method, path, handler }，path 段里 `:name` 是路径参数；分发逻辑查表命中后调 handler。
 *   门户（token 验签）与免签名只读口（health / meta）单独成表，主表统一过设备鉴权。
 */

const crypto = require('crypto');
const adapter = require('./insurance-adapter');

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

function html(res, code, text) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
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

/* ============================== 出口 token ============================== */

const EXIT_TOKEN_RE = /^EX1\.[A-Za-z0-9_-]+\.[0-9a-f]{16}$/;

function signExitToken(dev, ex) {
  const payload = { e: ex.exit_id, t: ex.tenant_id, m: ex.merchant_id, p: ex.player_id, x: ex.exp_at };
  const b = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', dev.secret).update(`EXIT\n${b}`, 'utf8').digest('hex').slice(0, 16);
  return `EX1.${b}.${sig}`;
}

/* ============================== 门户页 ============================== */

const yuan = (fen) => (Math.round(Number(fen) || 0) / 100).toFixed(2);
const esc = (s) => String(s === undefined || s === null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PORTAL_CSS = `
*{box-sizing:border-box}
body{margin:0;background:#14161a;color:#e8e6e1;font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:620px;margin:0 auto;padding:24px 18px 40px}
header{border-bottom:1px solid #2a2f36;padding-bottom:14px;margin-bottom:18px}
h1{font-size:22px;margin:0 0 4px}
.sub{margin:0;color:#9aa3ad;font-size:13px}
.meta{display:flex;justify-content:space-between;font-size:12px;color:#7d8792;margin:12px 0 18px;font-family:ui-monospace,Consolas,monospace}
ul{list-style:none;margin:0;padding:0}
li{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px;border:1px solid #2a2f36;border-radius:10px;margin-bottom:10px;background:#1b1e24}
.pt{font-weight:600}
.pd{font-size:12px;color:#9aa3ad}
.price{font-family:ui-monospace,Consolas,monospace;color:#e0c089}
button{cursor:pointer;border:0;border-radius:8px;padding:9px 14px;font:inherit;background:#c9a227;color:#1a1a1a;font-weight:600}
button:disabled{background:#3a3f47;color:#8b939c;cursor:not-allowed}
button.ghost{background:transparent;border:1px solid #3a3f47;color:#c7cdd4;font-weight:400}
.bar{display:flex;align-items:center;justify-content:space-between;gap:12px;border-top:1px solid #2a2f36;padding-top:16px;margin-top:8px}
.sum{font-family:ui-monospace,Consolas,monospace;color:#9aa3ad;font-size:13px}
.log{margin-top:16px;font:12px/1.7 ui-monospace,Consolas,monospace;color:#8b939c;white-space:pre-wrap;word-break:break-all}
.note{border:1px solid #2a2f36;border-radius:10px;padding:16px;background:#1b1e24;margin-top:10px}
.big{font-size:18px;font-weight:600;margin:0 0 6px}
.foot{margin-top:22px;font-size:11px;color:#5d666f}
`;

function page(title, inner) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${PORTAL_CSS}</style></head>
<body><div class="wrap">${inner}
<p class="foot">BizFlow 出口门户 · 本地演示环境，金额单位：元（服务端按分记账）</p>
</div></body></html>`;
}

function deadPage(ex, merchant, reason, agg) {
  const label = { EXPIRED: '出口已过期', COMPLETED: '本出口已结算关闭', ABANDONED: '本出口已关闭（未成交）' }[ex.status] || '出口已不可用';
  const rows = agg && agg.flows.length
    ? `<ul>${agg.flows.map((f) => `<li><span class="pt">${esc(f.product_id || '-')} × ${esc(f.qty)}</span>
        <span class="price">${yuan(f.amount_fen)} 元</span></li>`).join('')}</ul>
       <p class="sum">合计 ${yuan(agg.total_fen)} 元${agg.refunded_fen ? `（已退 ${yuan(agg.refunded_fen)} 元）` : ''}</p>`
    : '';
  return page(merchant ? merchant.name : '出口', `
<header><h1>${esc(merchant ? merchant.name : '出口')}</h1><p class="sub">${esc(merchant ? merchant.theme : '')}</p></header>
<div class="note"><p class="big">${esc(label)}</p><p class="pd">${esc(reason || '')}</p></div>
${rows}
<p class="log">exit_id: ${esc(ex.exit_id)}
status: ${esc(ex.status)} / outcome: ${esc(ex.outcome || '-')}</p>`);
}

function livePage(token, ex, merchant, products) {
  const list = products.length
    ? products.map((p) => `<li><div><div class="pt">${esc(p.name)}</div>
        <div class="pd">${esc(p.product_id)} · 库存 ${esc(p.stock)}</div></div>
        <div style="display:flex;align-items:center;gap:8px">
        <span class="price">${yuan(p.price_fen)} 元</span>
        <button data-act="add" data-pid="${esc(p.product_id)}" data-price="${Number(p.price_fen)}" data-name="${esc(p.name)}">加车</button>
        <button class="ghost" data-act="buy" data-pid="${esc(p.product_id)}">买下</button></div></li>`).join('')
    : '<li><span class="pd">本店暂无可售商品（目录为空或全部下架）</span></li>';
  return page(`${merchant.name} · 出口`, `
<header><h1>${esc(merchant.name)}</h1><p class="sub">${esc(merchant.theme || '')}</p></header>
<div class="meta"><span>出口 ${esc(ex.exit_id)}</span><span>剩余 <b id="left">--</b> 秒</span></div>
<ul id="list">${list}</ul>
<div class="bar"><span class="sum" id="sum">车里还没有东西</span>
<button id="checkout" disabled>结账</button>
<button class="ghost" id="close">离开出口</button></div>
<pre class="log" id="log"></pre>
<script>
var TOKEN = ${JSON.stringify(token)};
var P = '/portal/' + encodeURIComponent(TOKEN);
var EXPIRE = ${Number(ex.exp_at)} * 1000;
var CART = [];
function clock() {
  var left = Math.max(0, Math.round((EXPIRE - Date.now()) / 1000));
  document.getElementById('left').textContent = left;
  if (left === 0) location.reload();
}
clock(); setInterval(clock, 1000);
function logLine(t) {
  var el = document.getElementById('log');
  el.textContent = t + '\\n' + el.textContent;
}
function cartSum() {
  var s = 0;
  for (var i = 0; i < CART.length; i++) s += CART[i].price_fen * CART[i].qty;
  return s;
}
function paint() {
  var n = 0, s = cartSum();
  for (var i = 0; i < CART.length; i++) n += CART[i].qty;
  document.getElementById('sum').textContent = n ? ('车内 ' + n + ' 件 · 合计 ' + (s / 100).toFixed(2) + ' 元') : '车里还没有东西';
  document.getElementById('checkout').disabled = (n === 0);
}
function reqid(p) {
  if (window.crypto && crypto.randomUUID) return p + '-' + crypto.randomUUID();
  return p + '-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
}
function addToCart(pid, price, name) {
  for (var i = 0; i < CART.length; i++) {
    if (CART[i].product_id === pid) { CART[i].qty += 1; paint(); return; }
  }
  CART.push({ product_id: pid, qty: 1, price_fen: price, name: name });
  paint();
}
function buy(pid, btn) {
  btn.disabled = true;
  fetch(P + '/buy', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_req_id: reqid('EXB'), product_id: pid, qty: 1 })
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (!j.ok) { logLine('失败 ' + j.code + '：' + (j.msg || '')); btn.disabled = false; return; }
    logLine('成交 ' + j.data.order.biz_flow_id + ' · ' + j.data.order.amount_fen + ' 分 · 账本 seq=' +
      (j.data.ledger ? j.data.ledger.seq : '-'));
    btn.disabled = false;
  }).catch(function (e) { logLine('网络错误：' + e); btn.disabled = false; });
}
function doCheckout() {
  if (!CART.length) return;
  var items = [];
  for (var i = 0; i < CART.length; i++) items.push({ product_id: CART[i].product_id, qty: CART[i].qty });
  document.getElementById('checkout').disabled = true;
  fetch(P + '/checkout', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_req_id: reqid('EXC'), items: items })
  }).then(function (r) { return r.json(); }).then(function (j) {
    if (!j.ok) { logLine('结账失败 ' + j.code + '：' + (j.msg || '')); paint(); return; }
    logLine('结账成交 ' + j.data.biz_flow_id + ' · ' + items.length + ' 种 / 合计 ' + j.data.checkout.amount_fen +
      ' 分 · 一条账本 seq=' + (j.data.ledger ? j.data.ledger.seq : '-'));
    CART = []; paint(); location.reload();
  }).catch(function (e) { logLine('网络错误：' + e); paint(); });
}
document.getElementById('list').addEventListener('click', function (ev) {
  var b = ev.target.closest('button[data-pid]');
  if (!b) return;
  if (b.getAttribute('data-act') === 'add') {
    addToCart(b.getAttribute('data-pid'), Number(b.getAttribute('data-price')), b.getAttribute('data-name'));
  } else {
    buy(b.getAttribute('data-pid'), b);
  }
});
document.getElementById('checkout').addEventListener('click', doCheckout);
document.getElementById('close').addEventListener('click', function () {
  fetch(P + '/close', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j.ok) return logLine('关闭失败：' + (j.msg || j.code));
      location.href = P;
    });
});
</script>`);
}

/* ============================== 路由表 ============================== */

/** 把 `:param` 形式的路径模式编译成正则；返回 { re, keys } */
function compilePath(pattern) {
  const segs = pattern.split('/').filter(Boolean);
  const keys = [];
  const re = ['^'];
  for (const s of segs) {
    if (s.startsWith(':')) {
      keys.push(s.slice(1));
      re.push('/([\\w-]+)');
    } else {
      re.push('/' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
  }
  re.push('$');
  return { re: new RegExp(re.join('')), keys };
}

function matchEntry(entry, method, p) {
  if (entry.method !== method) return null;
  const compiled = entry.compiled || (entry.compiled = compilePath(entry.path));
  const m = p.match(compiled.re);
  if (!m) return null;
  const params = {};
  compiled.keys.forEach((k, i) => { params[k] = m[i + 1]; });
  return params;
}

function createRouter(deps) {
  const { store, dbx, devices, getMode, log, buildLedgerRecord, onMutate } = deps;

  /**
   * 把「理赔出账」交给适配器：默认占位只登记，不外发、不造钱。
   * 返回给接口的是一句人话，别让接入方以为钱已经到了。
   */
  async function dispatchSettleClaim(ctx) {
    const ad = adapter.getAdapter();
    let out = { ok: true, code: 'OK_PLACEHOLDER', handled: false, note: '占位适配器：未外发' };
    try {
      out = await ad.settleClaim(ctx);
    } catch (e) {
      out = { ok: false, code: 'ADAPTER_ERROR', handled: false, note: `适配器异常：${e && e.message}` };
    }
    const status = out.handled ? 'SENT' : (out.ok === false ? 'FAILED' : 'PENDING');
    if (ctx.outbox_id) store.outboxMark(ctx.outbox_id, { status, adapter: ad.name, external_ref: out.external_ref, note: out.note });
    return { adapter: ad.name, mode: ad.mode || 'placeholder', handled: !!out.handled, status, note: out.note || null };
  }

  /** 把「退款联动退保」交给适配器：一次退款可能牵动多张保单 */
  async function dispatchVoidOnRefund(ctx) {
    const ad = adapter.getAdapter();
    const items = [];
    for (const p of ctx.policies) {
      let out = { ok: true, code: 'OK_PLACEHOLDER', handled: false, note: '占位适配器：未外发' };
      try {
        out = await ad.voidOnRefund({
          tenant_id: ctx.tenant_id, biz_flow_id: ctx.biz_flow_id, refund_id: ctx.refund_id, amount_fen: ctx.amount_fen,
          policy_id: p.policy_id, account_id: null, premium_fen: p.premium_fen, outbox_id: p.outbox_id,
          policies: [p],
        });
      } catch (e) {
        out = { ok: false, code: 'ADAPTER_ERROR', handled: false, note: `适配器异常：${e && e.message}` };
      }
      const status = out.handled ? 'SENT' : (out.ok === false ? 'FAILED' : 'PENDING');
      if (p.outbox_id) store.outboxMark(p.outbox_id, { status, adapter: ad.name, external_ref: out.external_ref, note: out.note });
      items.push({ policy_id: p.policy_id, premium_fen: p.premium_fen, outbox_id: p.outbox_id, status, handled: !!out.handled, note: out.note || null });
    }
    return items;
  }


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

  /** 验 token：拿到出口 + 签发设备（token 内字段必须与库里一致，防改租户/商户/玩家） */
  function verifyExit(token) {
    if (!EXIT_TOKEN_RE.test(String(token || ''))) return null;
    const parts = String(token).split('.');
    const b = parts[1];
    let pl;
    try { pl = JSON.parse(Buffer.from(b, 'base64url').toString('utf8')); } catch (_) { return null; }
    const ex = store.exitGet(pl.e);
    if (!ex) return null;
    const dev = devices.find((d) => d.id === ex.device_id);
    if (!dev || !dev.secret) return null;
    const want = crypto.createHmac('sha256', dev.secret).update(`EXIT\n${b}`, 'utf8').digest('hex').slice(0, 16);
    if (want !== String(parts[2])) return null;
    if (ex.tenant_id !== pl.t || ex.merchant_id !== pl.m || ex.player_id !== pl.p) return null;
    return { ex, dev };
  }

  /* ---------- 门户路由（免设备签名，凭一次性 token） ---------- */
  const portalRoutes = [
    {
      method: 'GET',
      compiled: (() => { const c = { re: /^\/portal\/([A-Za-z0-9_.-]+)$/, keys: ['token'] }; return c; })(),
      handler(req, res, params, body, u) {
        const v = verifyExit(params.token);
        if (!v) return html(res, 404, page('出口无效', '<div class="note"><p class="big">链接无效</p><p class="pd">token 校验失败：可能被篡改，或签发设备密钥已变更。</p></div>'));
        const t = store.exitExpireIfNeeded(v.ex.exit_id);
        const ex = t.exit || v.ex;
        const merchant = store.merchantGet(ex.merchant_id);
        if (ex.status === 'EXPIRED' || ex.status === 'COMPLETED' || ex.status === 'ABANDONED') {
          return html(res, 200, deadPage(ex, merchant, '一次性链接：结束即失效，重开需游戏侧重新签发。', store.exitAggregate(ex.exit_id)));
        }
        store.exitOpen(ex.exit_id);
        const fresh = store.exitGet(ex.exit_id) || ex;
        if (fresh.status !== 'OPENED') {
          return html(res, 200, deadPage(fresh, merchant, '出口状态已变化。', store.exitAggregate(fresh.exit_id)));
        }
        return html(res, 200, livePage(params.token, fresh, merchant || { name: '出口', theme: '' }, store.productList(fresh.tenant_id)));
      },
    },
    {
      method: 'POST',
      compiled: (() => { const c = { re: /^\/portal\/([A-Za-z0-9_.-]+)\/(buy|close|state|checkout)$/, keys: ['token', 'action'] }; return c; })(),
      handler(req, res, params, body, u) {
        const v = verifyExit(params.token);
        if (!v) return json(res, 404, { ok: false, code: 'EXIT_NOT_FOUND' });
        const t = store.exitExpireIfNeeded(v.ex.exit_id);
        const ex = t.exit || v.ex;
        const action = params.action;
        if (action === 'state') {
          return json(res, 200, { ok: true, code: 'OK', data: { exit: store.exitGet(ex.exit_id), agg: store.exitAggregate(ex.exit_id), products: store.productList(ex.tenant_id) } });
        }
        if (ex.status !== 'OPENED' && ex.status !== 'CREATED') {
          return json(res, 409, { ok: false, code: 'EXIT_CLOSED', msg: `出口已 ${ex.status}`, data: { exit: ex } });
        }
        if (action === 'close') {
          const r = store.exitClose(ex.exit_id, body.outcome);
          log('ok', '出口', `关闭出口 ${ex.exit_id}：${r.exit.status} / 成交 ${r.agg.count} 笔 / ${r.agg.total_fen} 分`, 'OK');
          onMutate();
          return json(res, 200, { ok: true, code: r.code, data: { exit: r.exit, agg: r.agg } });
        }
        // checkout：一次结账 = 一个结账会话 + 一条账本记录（购物车聚合）
        if (action === 'checkout') {
          if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
          const items = Array.isArray(body.items) ? body.items.filter((x) => x && x.product_id) : [];
          if (!items.length) return json(res, 400, { ok: false, code: 'CHECKOUT_EMPTY', msg: 'items 至少一件' });
          const co = store.checkoutCreate({
            client_req_id: body.client_req_id, device_id: ex.device_id, tenant_id: ex.tenant_id,
            account_id: ex.player_id, exit_id: ex.exit_id,
          });
          if (!co.ok) return json(res, 409, { ok: false, code: co.code, msg: co.msg });
          const coId = co.checkout.checkout_id;
          if (co.code === 'OK_IDEMPOTENT' && co.checkout.status === 'PAID') {
            return json(res, 200, { ok: true, code: 'OK_IDEMPOTENT', data: {
              checkout: co.checkout, biz_flow_id: co.checkout.biz_flow_id, ledger: null,
              note: '同一 client_req_id 已结过账，不重复扣款',
            } });
          }
          for (const it of items) {
            const a = store.checkoutAddItem({ checkout_id: coId, tenant_id: ex.tenant_id, product_id: it.product_id, qty: Math.max(1, Number(it.qty) || 1) });
            if (!a.ok) {
              store.checkoutCancel({ checkout_id: coId, tenant_id: ex.tenant_id });
              return json(res, 409, { ok: false, code: a.code, msg: a.msg });
            }
          }
          const pay = store.checkoutPay({ checkout_id: coId, tenant_id: ex.tenant_id }, { buildRecord: buildLedgerRecord });
          if (!pay.ok) {
            store.checkoutCancel({ checkout_id: coId, tenant_id: ex.tenant_id });
            return json(res, 409, { ok: false, code: pay.code, msg: pay.msg });
          }
          log('ok', '出口', `出口 ${ex.exit_id} 结账 ${coId}：${pay.items.length} 种 / ${pay.checkout.amount_fen} 分 / 一条账本 seq=${pay.ledger ? pay.ledger.seq : '-'}`, 'OK');
          onMutate();
          return json(res, 200, { ok: true, code: pay.code, data: { checkout: pay.checkout, biz_flow_id: pay.biz_flow_id, ledger: pay.ledger || null } });
        }
        // buy：凭 token 代玩家下单 + 立刻结算（同一进程内两次事务，失败时订单留 pending 可重试）
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const qty = Math.max(1, Number(body.qty) || 1);
        const c = store.createFlow({
          client_req_id: body.client_req_id, device_id: ex.device_id, tenant_id: ex.tenant_id,
          account_id: ex.player_id, product_id: body.product_id, qty,
          amount_fen: 0, pay_type: 'wallet', operator: ex.exit_id, exit_id: ex.exit_id,
        });
        if (!c.ok) return json(res, 409, { ok: false, code: c.code, msg: c.msg });
        const s = store.settleOrder(c.flow.biz_flow_id, { mode: getMode(), buildRecord: buildLedgerRecord });
        if (!s.ok) {
          log('warn', '出口', `出口 ${ex.exit_id} 结算失败 ${c.flow.biz_flow_id}：${s.code}`, s.code);
          onMutate();
          return json(res, 409, { ok: false, code: s.code, msg: s.msg || '结算失败', data: { order: store.getFlow(c.flow.biz_flow_id) } });
        }
        log('ok', '出口', `出口 ${ex.exit_id} 成交 ${c.flow.biz_flow_id}：${c.flow.product_id}×${c.flow.qty} / ${c.flow.amount_fen} 分 / 账本 seq=${s.ledger ? s.ledger.seq : '-'}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: s.code, data: { order: store.getFlow(c.flow.biz_flow_id), ledger: s.ledger || null } });
      },
    },
  ];

  /* ---------- 免签名只读口（health / meta） ---------- */
  const publicRoutes = [
    {
      method: 'GET',
      compiled: compilePath('/api/v1/health'),
      handler(req, res, params, body, u) {
        return json(res, 200, { ok: true, db: dbx.DB_FILE, mode: getMode(), ts: Date.now() });
      },
    },
    {
      method: 'GET',
      compiled: compilePath('/api/v1/meta/schema'),
      handler(req, res, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: dbx.schemaReport() });
      },
    },
  ];

  /* ---------- 主 API 路由（统一过设备鉴权） ---------- */
  // handler 签名：(req, res, ctx, params, body, u)
  //   ctx = { device, mode, tenant }；params 为路径参数；u 为解析后的 URL。
  const apiRoutes = [
    /* 商户与出口（游戏服务端调用） */
    {
      method: 'GET', path: '/api/v1/merchants',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { merchants: store.merchantList(ctx.tenant) } });
      },
    },
    {
      method: 'POST', path: '/api/v1/exits',
      handler(req, res, ctx, params, body, u) {
        if (!body.merchant_id || !body.client_req_id || !body.player_id) {
          return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'merchant_id / client_req_id / player_id 必填' });
        }
        const r = store.createExit({
          merchant_id: body.merchant_id, client_req_id: body.client_req_id, player_id: body.player_id,
          device_id: ctx.device.id, tenant_id: ctx.tenant, scene_id: body.scene_id,
          kind: body.kind, actions: body.actions, ttl_s: body.ttl_s,
        });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        const dev = devices.find((d) => d.id === ctx.device.id);
        const token = r.exit && dev && dev.secret ? signExitToken(dev, r.exit) : null;
        const host = req.headers.host || '127.0.0.1';
        log('ok', '出口', `开出口 ${r.exit.exit_id}（商户 ${r.exit.merchant_id} / 玩者 ${r.exit.player_id} / ${r.exit.kind}）`, 'OK');
        onMutate();
        return json(res, 200, {
          ok: true, code: r.code,
          data: {
            exit: r.exit, token,
            portal_url: token ? `http://${host}/portal/${token}` : null,
            merchant: r.merchant || null, ttl_s: r.ttl_s,
            note: 'portal_url 一次性：出口关闭/过期后失效；token 不落库，丢失可用 GET /exits/{id} 重新取（M1）',
          },
        });
      },
    },
    {
      method: 'GET', path: '/api/v1/exits/:id',
      handler(req, res, ctx, params, body, u) {
        const e = store.exitGet(params.id);
        if (!e || (ctx.tenant && e.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'EXIT_NOT_FOUND' });
        return json(res, 200, { ok: true, code: 'OK', data: { exit: e, merchant: store.merchantGet(e.merchant_id), agg: store.exitAggregate(e.exit_id) } });
      },
    },
    {
      method: 'POST', path: '/api/v1/exits/:id/close',
      handler(req, res, ctx, params, body, u) {
        const e = store.exitGet(params.id);
        if (!e || (ctx.tenant && e.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'EXIT_NOT_FOUND' });
        if (!ctx.mode.H05 && e.device_id !== ctx.device.id) {
          return json(res, 403, { ok: false, code: 'DEVICE_MISMATCH', msg: `出口由 ${e.device_id} 签发` });
        }
        const r = store.exitClose(e.exit_id, body.outcome);
        log('ok', '出口', `关闭出口 ${e.exit_id}：${r.exit.status}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { exit: r.exit, agg: r.agg } });
      },
    },
    {
      method: 'GET', path: '/api/v1/exits',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { exits: store.exitList(ctx.tenant, 40) } });
      },
    },

    /* 商城 */
    {
      method: 'GET', path: '/api/v1/catalog',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { tenant_id: ctx.tenant, products: store.productList(ctx.tenant) } });
      },
    },
    {
      method: 'GET', path: '/api/v1/account/:id',
      handler(req, res, ctx, params, body, u) {
        const acc = store.accountGet(params.id);
        if (!acc || (ctx.tenant && acc.tenant_id !== ctx.tenant)) {
          return json(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND' });
        }
        return json(res, 200, { ok: true, code: 'OK', data: { account: acc, items: store.itemList(params.id) } });
      },
    },
    {
      method: 'POST', path: '/api/v1/orders',
      handler(req, res, ctx, params, body, u) {
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const accId = body.account_id || 'acc-player-1';
        const acc = store.accountGet(accId);
        if (!acc || (ctx.tenant && acc.tenant_id !== ctx.tenant)) {
          return json(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND', msg: `账户 ${accId} 不属于本租户` });
        }
        const r = store.createFlow({
          client_req_id: body.client_req_id, device_id: ctx.device.id, tenant_id: ctx.tenant,
          account_id: accId, product_id: body.product_id,
          qty: Number(body.qty) || 1, amount_fen: 0, pay_type: body.pay_type || 'wx',
          operator: body.operator || ctx.device.id, exit_id: body.exit_id || null,
        });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '商城', `下单 ${r.flow.biz_flow_id}：${r.flow.product_id}×${r.flow.qty} 金额 ${r.flow.amount_fen} 分（库存已在同一事务扣减）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { order: r.flow } });
      },
    },
    {
      method: 'GET', path: '/api/v1/orders/:id',
      handler(req, res, ctx, params, body, u) {
        const o = store.getFlow(params.id);
        if (!o || (ctx.tenant && o.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        return json(res, 200, { ok: true, code: 'OK', data: { order: o } });
      },
    },
    {
      method: 'POST', path: '/api/v1/orders/:id/pay',
      handler(req, res, ctx, params, body, u) {
        const o = store.getFlow(params.id);
        if (!o || (ctx.tenant && o.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        if (!ctx.mode.H05 && o.device_id !== ctx.device.id) {
          log('warn', '权限', `越权支付被拦截：订单属于 ${o.device_id}，请求设备 ${ctx.device.id}`, 'DEVICE_MISMATCH');
          return json(res, 403, { ok: false, code: 'DEVICE_MISMATCH', msg: `订单属于 ${o.device_id}` });
        }
        const r = store.settleOrder(o.biz_flow_id, { mode: ctx.mode, buildRecord: buildLedgerRecord });
        if (!r.ok) {
          log('warn', '商城', `支付失败 ${o.biz_flow_id}：${r.code} ${r.msg || ''}`, r.code);
          return json(res, r.code === 'INSUFFICIENT_BALANCE' ? 409 : 400, { ok: false, code: r.code, msg: r.msg });
        }
        log('ok', '商城', `支付成功 ${o.biz_flow_id}：扣余额 ${o.amount_fen} 分 / 账本 seq=${r.ledger ? r.ledger.seq : '-'}（同一事务）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { order: store.getFlow(o.biz_flow_id), ledger: r.ledger || null } });
      },
    },
    /* 入账（外部收支：营业款结转 / 初始资本注入） */
    {
      method: 'POST', path: '/api/v1/account/:id/credit',
      handler(req, res, ctx, params, body, u) {
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const acc = store.accountGet(params.id);
        if (!acc || (ctx.tenant && acc.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'ACCOUNT_NOT_FOUND' });
        const r = store.creditAccount({
          account_id: params.id, amount_fen: body.amount_fen, client_req_id: body.client_req_id,
          reason: body.reason || '', device_id: ctx.device.id,
        }, { buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, r.code === 'ACCOUNT_NOT_FOUND' ? 404 : 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '入账', `${params.id} +${r.credit.amount_fen} 分（${r.credit.reason || '无原因'}）→ 余额 ${r.balance_fen} 分` +
          (r.ledger ? ` / 账本 seq=${r.ledger.seq}` : '（幂等命中，未重复入账）'), r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: r });
      },
    },
    {
      method: 'POST', path: '/api/v1/orders/:id/refund',
      handler: async (req, res, ctx, params, body, u) => {
        const o = store.getFlow(params.id);
        if (!o || (ctx.tenant && o.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'FLOW_NOT_FOUND' });
        if (!ctx.mode.H05 && o.device_id !== ctx.device.id) {
          return json(res, 403, { ok: false, code: 'DEVICE_MISMATCH', msg: `订单属于 ${o.device_id}` });
        }
        const r = store.refundOrder(o, { client_req_id: body.client_req_id, reason: body.reason, mode: ctx.mode, buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '商城', `退款 ${o.biz_flow_id}：回补余额 ${o.amount_fen} 分、回补库存 ${o.qty}（同一事务）`, 'OK');
        // 退款联动退保：本系统只登记，交给适配器（默认占位）
        let voidOnRefund = null;
        if (r.pending_policies && r.pending_policies.length) {
          voidOnRefund = await dispatchVoidOnRefund({
            tenant_id: o.tenant_id, biz_flow_id: o.biz_flow_id, refund_id: r.refund_id,
            amount_fen: o.amount_fen, policies: r.pending_policies,
          });
          log('info', '保险', `退款联动退保：${voidOnRefund.length} 张保单已登记外发（${voidOnRefund.map((x) => x.status).join(',')}）`, 'PENDING');
        }
        onMutate();
        return json(res, 200, {
          ok: true, code: r.code,
          data: {
            order: store.getFlow(o.biz_flow_id), refund_id: r.refund_id, ledger: r.ledger || null,
            void_on_refund: voidOnRefund,
          },
        });
      },
    },

    /* 结账（购物车聚合） */
    {
      method: 'POST', path: '/api/v1/checkouts',
      handler(req, res, ctx, params, body, u) {
        if (!body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'client_req_id 必填' });
        const r = store.checkoutCreate({
          client_req_id: body.client_req_id, device_id: ctx.device.id, tenant_id: ctx.tenant,
          account_id: body.account_id || 'acc-player-1', exit_id: body.exit_id || null,
        });
        if (!r.ok) return json(res, r.code === 'ACCOUNT_NOT_FOUND' ? 404 : 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '结账', `开结账会话 ${r.checkout.checkout_id}（账户 ${r.checkout.account_id}）`, r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout } });
      },
    },
    {
      method: 'GET', path: '/api/v1/checkouts',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { checkouts: store.checkoutList(ctx.tenant, 40) } });
      },
    },
    {
      method: 'GET', path: '/api/v1/checkouts/:id',
      handler(req, res, ctx, params, body, u) {
        const c = store.checkoutGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CHECKOUT_NOT_FOUND' });
        return json(res, 200, { ok: true, code: 'OK', data: { checkout: c } });
      },
    },
    {
      method: 'POST', path: '/api/v1/checkouts/:id/items/remove',
      handler(req, res, ctx, params, body, u) {
        const c = store.checkoutGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CHECKOUT_NOT_FOUND' });
        const r = store.checkoutRemoveItem({ checkout_id: params.id, tenant_id: ctx.tenant, product_id: body.product_id });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout } });
      },
    },
    {
      method: 'POST', path: '/api/v1/checkouts/:id/items',
      handler(req, res, ctx, params, body, u) {
        if (!body.product_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'product_id 必填' });
        const c = store.checkoutGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CHECKOUT_NOT_FOUND' });
        const r = store.checkoutAddItem({ checkout_id: params.id, tenant_id: ctx.tenant, product_id: body.product_id, qty: body.qty });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '结账', `入车 ${body.product_id}×${body.qty || 1} → ${r.checkout.checkout_id}（库存已占）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout } });
      },
    },
    {
      method: 'POST', path: '/api/v1/checkouts/:id/pay',
      handler(req, res, ctx, params, body, u) {
        const c = store.checkoutGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CHECKOUT_NOT_FOUND' });
        if (!ctx.mode.H05 && c.device_id !== ctx.device.id) {
          return json(res, 403, { ok: false, code: 'DEVICE_MISMATCH', msg: `会话由 ${c.device_id} 创建` });
        }
        const r = store.checkoutPay({ checkout_id: params.id, tenant_id: ctx.tenant }, { buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, r.code === 'INSUFFICIENT_BALANCE' ? 409 : 400, { ok: false, code: r.code, msg: r.msg });
        if (r.code === 'OK_IDEMPOTENT') {
          log('info', '结账', `会话 ${params.id} 已付过款，本次不重复扣款`, r.code);
          return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout, biz_flow_id: r.biz_flow_id, ledger: null } });
        }
        log('ok', '结账', `付款 ${params.id}：${(r.items || []).length} 种 / 合计 ${r.checkout.amount_fen} 分 / 一条账本 seq=${r.ledger ? r.ledger.seq : '-'}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout, biz_flow_id: r.biz_flow_id, ledger: r.ledger || null } });
      },
    },
    {
      method: 'POST', path: '/api/v1/checkouts/:id/cancel',
      handler(req, res, ctx, params, body, u) {
        const c = store.checkoutGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CHECKOUT_NOT_FOUND' });
        const r = store.checkoutCancel({ checkout_id: params.id, tenant_id: ctx.tenant });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '结账', `取消会话 ${params.id}（库存已回补）`, r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { checkout: r.checkout } });
      },
    },

    /* 保险 */
    {
      method: 'GET', path: '/api/v1/insurance/products',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { products: store.insProductList(ctx.tenant) } });
      },
    },
    {
      method: 'POST', path: '/api/v1/policies',
      handler(req, res, ctx, params, body, u) {
        if (!body.ins_id || !body.client_req_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'ins_id / client_req_id 必填' });
        const r = store.policyBuy({
          ins_id: body.ins_id, account_id: body.account_id || 'acc-player-1', client_req_id: body.client_req_id,
          biz_flow_id: body.biz_flow_id || null, exit_id: body.exit_id || null,
          device_id: ctx.device.id, tenant_id: ctx.tenant,
        }, { buildRecord: buildLedgerRecord });
        if (!r.ok) return json(res, r.code === 'INSUFFICIENT_BALANCE' ? 409 : 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '保险', `投保 ${r.policy.policy_id}：保费 ${r.premium_fen} 分（标的 ${r.base_fen} 分）/ 账本 seq=${r.ledger ? r.ledger.seq : '-'}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: { policy: r.policy, premium_fen: r.premium_fen, base_fen: r.base_fen, ledger: r.ledger || null } });
      },
    },
    {
      method: 'GET', path: '/api/v1/policies',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { policies: store.policyList(ctx.tenant, 40) } });
      },
    },
    {
      method: 'GET', path: '/api/v1/policies/:id',
      handler(req, res, ctx, params, body, u) {
        const po = store.policyGet(params.id);
        if (!po || (ctx.tenant && po.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'POLICY_NOT_FOUND' });
        return json(res, 200, { ok: true, code: 'OK', data: { policy: po } });
      },
    },
    {
      method: 'POST', path: '/api/v1/policies/:id/claim',
      handler: async (req, res, ctx, params, body, u) => {
        const po = store.policyGet(params.id);
        if (!po || (ctx.tenant && po.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'POLICY_NOT_FOUND' });
        const r = store.policyClaim({ policy_id: params.id, tenant_id: ctx.tenant, reason: body.reason, evidence_ref: body.evidence_ref, device_id: ctx.device.id, client_req_id: body.client_req_id });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        const settled = r.outbox_id
          ? await dispatchSettleClaim({
            tenant_id: po.tenant_id, policy_id: po.policy_id, account_id: po.account_id, biz_flow_id: po.biz_flow_id,
            amount_fen: po.coverage_fen, coverage_fen: po.coverage_fen, premium_fen: po.premium_fen,
            outbox_id: r.outbox_id, reason: body.reason,
          })
          : null;
        log('warn', '保险', `理赔受理 ${params.id}：${body.reason || '无原因'}（赔付出账 ${settled ? settled.status : '-'}，适配器 ${settled ? settled.adapter : '-'}）`, r.code);
        onMutate();
        return json(res, 200, {
          ok: true, code: r.code,
          data: { policy: r.policy, outbox_id: r.outbox_id || null, claim_settlement: settled, note: settled ? settled.note : '已留痕' },
        });
      },
    },
    {
      method: 'GET', path: '/api/v1/insurance/adapter',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: adapter.describeAdapter() });
      },
    },
    {
      method: 'GET', path: '/api/v1/insurance/outbox',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { outbox: store.outboxList(ctx.tenant, 50) } });
      },
    },

    /* 广告 */
    {
      method: 'POST', path: '/api/v1/ad/campaigns',
      handler(req, res, ctx, params, body, u) {
        if (!body.slot_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'slot_id 必填' });
        const r = store.adCampaignCreate({
          slot_id: body.slot_id, name: body.name, pricing: body.pricing, unit_price_fen: body.unit_price_fen,
          budget_fen: body.budget_fen, start_day: body.start_day, end_day: body.end_day,
          ad_class: body.ad_class, compliance_ref: body.compliance_ref,
          campaign_id: body.campaign_id, tenant_id: ctx.tenant,
        });
        if (!r.ok) return json(res, 409, { ok: false, code: r.code, msg: r.msg });
        log('ok', '广告', `新建活动 ${r.campaign.campaign_id}（${r.campaign.pricing} ${r.campaign.unit_price_fen} 分 / ${r.campaign.ad_class}` +
          `${r.campaign.budget_fen ? ' / 预算 ' + r.campaign.budget_fen + ' 分' : ''}）`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: 'OK', data: r });
      },
    },
    {
      method: 'GET', path: '/api/v1/ad/campaigns',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: { campaigns: store.adCampaignList(ctx.tenant) } });
      },
    },
    {
      method: 'GET', path: '/api/v1/ad/slots',
      handler(req, res, ctx, params, body, u) {
        return json(res, 200, { ok: true, code: 'OK', data: {
          tenant_id: ctx.tenant, slots: store.adSlotList(ctx.tenant),
          today: store.adEventCount(null, ctx.tenant), settlements: store.adSettlementList(null, ctx.tenant),
        } });
      },
    },
    {
      method: 'GET', path: '/api/v1/ad/publishable/:id',
      handler(req, res, ctx, params, body, u) {
        const c = store.adCampaignGet(params.id);
        if (!c || (ctx.tenant && c.tenant_id !== ctx.tenant)) return json(res, 404, { ok: false, code: 'CAMPAIGN_NOT_FOUND' });
        const g = store.adPublishable(c);
        return json(res, 200, { ok: true, code: 'OK', data: {
          campaign_id: c.campaign_id, ad_class: c.ad_class || 'VIRTUAL',
          publishable: g.publishable, why: g.why, note: g.note || '',
          owner: '广告主/联盟（平台只做记账与闸门，不代替广告合规责任）',
        } });
      },
    },
    {
      method: 'POST', path: '/api/v1/ad/events',
      handler(req, res, ctx, params, body, u) {
        const miss = ['event_id', 'client_req_id', 'campaign_id', 'kind'].filter((k) => !body[k]);
        if (miss.length) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: `缺字段：${miss.join(',')}` });
        const r = store.adTrack({ ...body, tenant_id: ctx.tenant });
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log(r.code === 'DUPLICATE_EVENT' ? 'info' : 'ok', '广告',
          r.code === 'DUPLICATE_EVENT' ? `事件 ${body.event_id} 重复上报，不重复计费` : `记录 ${r.kind}：${body.event_id}（活动 ${body.campaign_id}）`,
          r.code);
        onMutate();
        return json(res, 200, { ok: true, code: r.code, data: r });
      },
    },
    {
      method: 'GET', path: '/api/v1/ad/stats',
      handler(req, res, ctx, params, body, u) {
        const day = u.searchParams.get('day') || store.utcDay();
        return json(res, 200, { ok: true, code: 'OK', data: {
          day, tenant_id: ctx.tenant, counts: store.adEventCount(day, ctx.tenant), settlements: store.adSettlementList(day, ctx.tenant),
        } });
      },
    },
    {
      method: 'POST', path: '/api/v1/ad/settle',
      handler(req, res, ctx, params, body, u) {
        const day = body.day || store.utcDay();
        if (!body.slot_id) return json(res, 400, { ok: false, code: 'BAD_REQUEST', msg: 'slot_id 必填' });
        const r = store.adSettle(body.slot_id, day, ctx.tenant, body.campaign_id || null);
        if (!r.ok) return json(res, 400, { ok: false, code: r.code, msg: r.msg });
        log('ok', '广告', `结算 ${body.slot_id} / ${day}：${r.settlement.basis}`, 'OK');
        onMutate();
        return json(res, 200, { ok: true, code: 'OK', data: r.settlement });
      },
    },

    /* 账本 */
    {
      method: 'GET', path: '/api/v1/ledger/:id',
      handler(req, res, ctx, params, body, u) {
        const L = store.ledgerOf(params.id, 100);
        return json(res, 200, { ok: true, code: 'OK', data: L });
      },
    },
  ];

  async function route(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;
    if (req.method === 'OPTIONS') return json(res, 204, {});
    const raw = req.method === 'POST' ? await readBody(req) : '';
    let body = {};
    if (raw) { try { body = JSON.parse(raw); } catch (_) { return json(res, 400, { ok: false, code: 'BAD_JSON', msg: '请求体不是 JSON' }); } }

    /* ---------- 出口门户（免签，凭 token） ---------- */
    for (const entry of portalRoutes) {
      const params = matchEntry(entry, req.method, p);
      if (params) return entry.handler(req, res, params, body, u);
    }

    /* ---------- 不需要签名：健康检查与库结构自述（只读，给排障用） ---------- */
    for (const entry of publicRoutes) {
      const params = matchEntry(entry, req.method, p);
      if (params) return entry.handler(req, res, params, body, u);
    }

    const a = auth(req, raw, p);
    if (!a.ok) return json(res, 401, { ok: false, code: a.code, msg: a.msg });
    const mode = getMode();
    const ctx = { device: a.device, mode, tenant: a.device.tenant_id || null };

    try {
      for (const entry of apiRoutes) {
        const params = matchEntry(entry, req.method, p);
        if (params) return await entry.handler(req, res, ctx, params, body, u);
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
