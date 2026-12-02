/*
 * mall.js · 商城 / 广告位两个视图的交互层（第二轮新增）
 *
 * 数据来源与操作台不同：这里全部走 /api/v1 真实 HTTP 接口（HMAC 签名），
 * 不再走 WebSocket 调试协议 —— 这两个视图验证的是「第三方接入面」，不是缺陷复现面。
 * 服务端每次写入后会广播 state，app.js 收到后派发 bizflow:state，这里据此刷新。
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var STEP_NAME = { 1: '待支付', 2: '已支付', 3: '已完成', 9: '异常' };
  var view = {
    products: [], account: null, items: [],
    orders: [],            // 仅本页内存（服务端没有「按设备列订单」的公开接口，见 README 未实现清单）
    slots: [], settlements: [], day: '', counts: { impression: 0, click: 0 },
    lastBatch: null,
    loaded: { mall: false, ads: false }
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function fmtFen(fen) {
    var n = Number(fen) || 0;
    return (n / 100).toFixed(2) + ' 元 / ' + n + ' 分';
  }
  function hhmmss(ts) {
    var d = new Date(ts || Date.now());
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function shortId(id) { return String(id || '').slice(-10); }

  function creds() {
    var ctx = window.BizCtx;
    if (!ctx) return null;
    var device = ctx.deviceId();
    var secret = ctx.secretOf(device);
    if (!secret) return null;
    return { device: device, secret: secret };
  }

  /* ---------- 接口日志 ---------- */
  function logLine(box, method, path, r) {
    if (!box) return;
    var item = document.createElement('div');
    item.className = 'log-item';
    var okCls = r.ok ? 'ok' : 'bad';
    item.innerHTML = '<span class="log-time">' + hhmmss() + '</span>' +
      '<span class="log-plane">' + esc(method + ' ' + path) + '</span>' +
      '<span class="log-code" style="color:' + (r.ok ? 'var(--ok)' : 'var(--bad)') + '">' + esc(r.status + ' ' + r.code) + '</span>' +
      '<span class="log-text">' + esc(r.msg || '') + '</span>';
    box.insertBefore(item, box.firstChild);
    while (box.children.length > 120) box.removeChild(box.lastChild);
  }

  async function api(method, path, body, boxId) {
    var c = creds();
    if (!c) throw new Error('当前设备没有 secret（未注册设备不能调接口）');
    var r = await BizApi.call(method, path, body, c);
    logLine($(boxId), method, path, r);
    if (window.BizCtx && r.ok === false && r.code) {
      window.BizCtx.log('商城', method + ' ' + path + ' → ' + r.code + (r.msg ? '：' + r.msg : ''), r.code, 'bad');
    }
    return r;
  }

  /* ============================ 商城 ============================ */

  async function loadAccount() {
    var acc = $('mallAccount').value;
    var r = await api('GET', '/api/v1/account/' + acc, null, 'httpLog');
    if (r.ok) {
      view.account = r.data.account;
      view.items = r.data.items || [];
      $('mallBalance').textContent = fmtFen(view.account.balance_fen);
      $('mallBalance').title = '账户 ' + view.account.account_id + ' · 租户 ' + view.account.tenant_id;
    } else {
      $('mallBalance').textContent = r.code;
    }
    var c = creds();
    $('mallDevice').textContent = c ? c.device : '（无 secret）';
    renderItems();
  }

  async function loadCatalog() {
    var r = await api('GET', '/api/v1/catalog', null, 'httpLog');
    if (!r.ok) { $('mallCatalog').innerHTML = '<div class="empty-tip">' + esc(r.code) + '</div>'; return; }
    view.products = r.data.products || [];
    $('mallCatalogHint').textContent = '共 ' + view.products.length + ' 个商品 · 定价与库存都在库里，下单即在同一事务里扣库存';
    renderCatalog();
  }

  function renderCatalog() {
    var box = $('mallCatalog');
    if (!view.products.length) { box.innerHTML = '<div class="empty-tip">货架为空。</div>'; return; }
    box.innerHTML = view.products.map(function (p) {
      var stockTag = p.stock <= 0 ? '<span class="tag stock-out">售罄</span>'
        : (p.stock <= 2 ? '<span class="tag stock-low">库存 ' + p.stock + '</span>' : '<span class="tag">库存 ' + p.stock + '</span>');
      return '<div class="sku-card' + (p.status !== 'on' ? ' off' : '') + '" data-sku="' + esc(p.product_id) + '">' +
        '<div class="sku-head"><span class="sku-name">' + esc(p.name) + '</span><span class="sku-id">' + esc(p.product_id) + '</span></div>' +
        '<div class="sku-price">' + fmtFen(p.price_fen) + '</div>' +
        '<div class="sku-meta">' + stockTag + '<span>单位 <span class="mono">' + esc(p.qty_unit) + '</span></span>' +
        '<span>方向 <span class="mono">' + esc(p.side) + '</span></span></div>' +
        '<div class="sku-actions">' +
        '<input class="sku-qty" type="number" min="1" step="1" value="1" data-qty="' + esc(p.product_id) + '" />' +
        '<button class="btn primary mini" type="button" data-buy="' + esc(p.product_id) + '">下单</button>' +
        '<button class="btn mini" type="button" data-buy-pay="' + esc(p.product_id) + '">下单并支付</button>' +
        '</div></div>';
    }).join('');
  }

  function renderItems() {
    var box = $('mallItems');
    if (!view.items.length) { box.innerHTML = '<div class="empty-tip">暂无道具（支付成功后发放）。</div>'; return; }
    box.innerHTML = view.items.map(function (it) {
      return '<div class="mini-row"><div class="r1"><span class="mono">' + esc(it.product_id) + '</span>' +
        '<span>× ' + it.qty + '</span><span class="tag">来自 ' + esc(shortId(it.biz_flow_id)) + '</span></div>' +
        '<div class="r2"><span>' + hhmmss(it.created_at) + '</span></div></div>';
    }).join('');
  }

  function renderOrders() {
    var box = $('mallOrders');
    if (!view.orders.length) { box.innerHTML = '<div class="empty-tip">还没有订单。点货架上的「下单」开始。</div>'; return; }
    $('mallOrderHint').textContent = '共 ' + view.orders.length + ' 笔（本页内存记录；服务端无按设备列单接口）';
    box.innerHTML = view.orders.slice().reverse().map(function (o) {
      var step = o.biz_step;
      var canPay = step === 1;
      var canRefund = step === 3;
      var act = (canPay ? '<button class="btn mini primary" type="button" data-pay="' + esc(o.biz_flow_id) + '">支付</button>' : '') +
        (canRefund ? '<button class="btn mini danger" type="button" data-refund="' + esc(o.biz_flow_id) + '">退款</button>' : '') +
        '<button class="btn mini" type="button" data-reload="' + esc(o.biz_flow_id) + '">刷新</button>';
      return '<div class="mini-row step-' + step + '">' +
        '<div class="r1"><span class="mono">' + esc(o.biz_flow_id) + '</span>' +
        '<span class="tag">' + esc(STEP_NAME[step] || ('step ' + step)) + '</span>' +
        '<span class="mono">' + esc(o.product_id || '-') + ' × ' + o.qty + '</span>' +
        '<span class="mono">' + fmtFen(o.amount_fen) + '</span>' +
        '<span class="actions">' + act + '</span></div>' +
        '<div class="r2"><span>账户 ' + esc(o.account_id || '-') + '</span><span>租户 ' + esc(o.tenant_id || '-') + '</span>' +
        '<span>last_code ' + esc(o.last_code || '-') + '</span>' +
        '<span>账本 ' + esc(o.ledger_seq || '-') + '</span></div></div>';
    }).join('');
  }

  function upsertOrder(o) {
    if (!o) return;
    var i = view.orders.findIndex(function (x) { return x.biz_flow_id === o.biz_flow_id; });
    if (i >= 0) view.orders[i] = Object.assign(view.orders[i], o);
    else view.orders.push(o);
  }

  async function placeOrder(productId, autoPay) {
    var qtyInput = document.querySelector('[data-qty="' + productId + '"]');
    var qty = Math.max(1, Number(qtyInput && qtyInput.value) || 1);
    var body = {
      client_req_id: 'UI-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 6),
      account_id: $('mallAccount').value,
      product_id: productId,
      qty: qty,
      pay_type: 'wx',
      operator: 'console-ui'
    };
    view.lastOrderBody = body;
    await submitOrder(body, autoPay);
  }

  // 幂等重投：完全相同的 client_req_id + 载荷再打一次，服务端应返回 OK_IDEMPOTENT 且不再扣库存
  async function replayLastOrder() {
    if (!view.lastOrderBody) { window.BizCtx.log('商城', '还没有可重投的下单请求', 'NO_ORDER', 'bad'); return; }
    var before = (view.products.find(function (p) { return p.product_id === view.lastOrderBody.product_id; }) || {}).stock;
    await submitOrder(view.lastOrderBody, false);
    var r = await api('GET', '/api/v1/catalog', null, 'httpLog');
    if (r.ok) {
      var p = (r.data.products || []).find(function (x) { return x.product_id === view.lastOrderBody.product_id; });
      window.BizCtx.log('商城', '重投后库存：' + before + ' → ' + (p ? p.stock : '?') + '（应不变）', 'IDEM_CHECK', before === (p && p.stock) ? 'ok' : 'bad');
    }
  }

  async function submitOrder(body, autoPay) {
    var r = await api('POST', '/api/v1/orders', body, 'httpLog');
    if (!r.ok) {
      window.BizCtx.log('商城', '下单失败：' + r.code + ' ' + (r.msg || ''), r.code, 'bad');
      await Promise.all([loadCatalog(), loadAccount()]);
      return;
    }
    upsertOrder(r.data.order);
    window.BizCtx.log('商城', '下单成功 ' + r.data.order.biz_flow_id + '：' + (r.code === 'OK_IDEMPOTENT' ? '幂等命中' : '库存已扣'), r.code, 'ok');
    renderOrders();
    await Promise.all([loadCatalog(), loadAccount()]);
    if (autoPay) await payOrder(r.data.order.biz_flow_id);
  }

  async function payOrder(id) {
    var r = await api('POST', '/api/v1/orders/' + id + '/pay', {}, 'httpLog');
    if (!r.ok) {
      window.BizCtx.log('商城', '支付失败 ' + r.code + '：' + (r.msg || ''), r.code, 'bad');
      await refreshOrder(id);
      return;
    }
    var o = r.data.order;
    o.ledger_seq = r.data.ledger ? r.data.ledger.seq : '';
    upsertOrder(o);
    renderOrders();
    window.BizCtx.log('商城', '支付成功 ' + id + '：余额已扣、道具已发、账本 seq=' + (r.data.ledger ? r.data.ledger.seq : '-'), 'OK', 'ok');
    await Promise.all([loadAccount(), loadCatalog()]);
  }

  async function refundOrder(id) {
    var body = { client_req_id: 'RFUI-' + Date.now().toString(36), reason: '操作台退款' };
    var r = await api('POST', '/api/v1/orders/' + id + '/refund', body, 'httpLog');
    if (!r.ok) { window.BizCtx.log('商城', '退款失败 ' + r.code + '：' + (r.msg || ''), r.code, 'bad'); return; }
    upsertOrder(r.data.order);
    renderOrders();
    window.BizCtx.log('商城', '退款成功 ' + id + '：余额与库存已回补，订单置异常', 'OK', 'ok');
    await Promise.all([loadAccount(), loadCatalog()]);
  }

  async function refreshOrder(id) {
    var r = await api('GET', '/api/v1/orders/' + id, null, 'httpLog');
    if (r.ok) { upsertOrder(r.data.order); renderOrders(); }
  }

  /* ============================ 广告位 ============================ */

  async function loadAds() {
    var r = await api('GET', '/api/v1/ad/slots', null, 'httpLog2');
    if (!r.ok) { $('adSlots').innerHTML = '<div class="empty-tip">' + esc(r.code) + '</div>'; return; }
    view.slots = r.data.slots || [];
    view.settlements = r.data.settlements || [];
    view.counts = r.data.today || { impression: 0, click: 0 };
    var st = await api('GET', '/api/v1/ad/stats', null, 'httpLog2');
    if (st.ok) { view.day = st.data.day; view.counts = st.data.counts; view.settlements = st.data.settlements || view.settlements; }
    $('adHint').textContent = '当日（' + (view.day || 'UTC') + '）曝光 ' + view.counts.impression + ' / 点击 ' + view.counts.click;
    renderSlots();
    renderSettlements();
  }

  function renderSlots() {
    var box = $('adSlots');
    if (!view.slots.length) { box.innerHTML = '<div class="empty-tip">没有在投广告位。</div>'; return; }
    box.innerHTML = view.slots.map(function (s) {
      var pricing = s.pricing || '-';
      var unit = s.unit_price_fen;
      var priceLine = pricing === 'CPM' ? (unit + ' 分 / 千次曝光')
        : pricing === 'CPC' ? (unit + ' 分 / 次点击') : ('未定价');
      var st = view.settlements.find(function (x) { return x.slot_id === s.slot_id && x.day === view.day; });
      return '<div class="sku-card" data-slot="' + esc(s.slot_id) + '">' +
        '<div class="sku-head"><span class="sku-name">' + esc(s.name) + '</span>' +
        '<span class="tag ' + (pricing === 'CPM' ? 'cpm' : 'cpc') + '">' + esc(pricing) + '</span></div>' +
        '<div class="sku-id">' + esc(s.slot_id) + '</div>' +
        '<div class="sku-price">' + esc(priceLine) + '</div>' +
        '<div class="sku-meta"><span>活动 <span class="mono">' + esc(s.campaign_id || '无在投') + '</span></span>' +
        '<span>CPA 预留 <span class="mono">' + (s.cpa_bp || 0) + ' bp（本轮不结算）</span></span></div>' +
        '<div class="sku-meta"><span>今日结算 ' + (st ? '<span class="mono">' + st.amount_fen + ' 分</span>' : '未结算') + '</span></div>' +
        '<div class="sku-actions">' +
        '<button class="btn mini" type="button" data-imp="' + esc(s.slot_id) + '">上报曝光</button>' +
        '<button class="btn mini" type="button" data-clk="' + esc(s.slot_id) + '">上报点击</button>' +
        '<button class="btn mini primary" type="button" data-settle="' + esc(s.slot_id) + '">结算今日</button>' +
        '</div></div>';
    }).join('');
  }

  function renderSettlements() {
    var box = $('adSettlements');
    if (!view.settlements.length) { box.innerHTML = '<div class="empty-tip">尚未结算（点广告位卡片上的「结算今日」）。</div>'; return; }
    box.innerHTML = view.settlements.map(function (s) {
      return '<div class="mini-row"><div class="r1"><span class="mono">' + esc(s.slot_id) + '</span>' +
        '<span class="tag ' + (s.pricing === 'CPM' ? 'cpm' : 'cpc') + '">' + esc(s.pricing) + '</span>' +
        '<span class="mono">曝光 ' + s.impressions + ' / 点击 ' + s.clicks + '</span>' +
        '<span class="mono">= ' + s.amount_fen + ' 分</span></div>' +
        '<div class="r2"><span class="basis">' + esc(s.basis) + '</span></div></div>';
    }).join('');
  }

  function slotById(id) { return view.slots.find(function (s) { return s.slot_id === id; }); }

  async function reportEvents(slotId, kind) {
    var s = slotById(slotId);
    if (!s || !s.campaign_id) { window.BizCtx.log('广告', '广告位 ' + slotId + ' 无在投活动', 'NO_CAMPAIGN', 'bad'); return; }
    var n = Math.max(1, Math.min(500, Number($('adBatch').value) || 10));
    var stamp = Date.now().toString(36);
    var ids = [];
    var okCount = 0, dupCount = 0, failCode = '';
    for (var i = 0; i < n; i++) {
      var ev = { event_id: 'EV-' + stamp + '-' + i, client_req_id: 'EVREQ-' + stamp + '-' + i, campaign_id: s.campaign_id, kind: kind, player_id: 'p-demo' };
      ids.push(ev);
      var r = await api('POST', '/api/v1/ad/events', ev, 'httpLog2');
      if (r.ok && r.code === 'OK') okCount++;
      else if (r.code === 'DUPLICATE_EVENT') dupCount++;
      else failCode = r.code;
    }
    view.lastBatch = { slotId: slotId, kind: kind, ids: ids };
    window.BizCtx.log('广告', '上报 ' + kind + ' × ' + n + '：新计 ' + okCount + ' 条，重复 ' + dupCount + ' 条' + (failCode ? '，失败 ' + failCode : ''), failCode || 'OK', failCode ? 'bad' : 'ok');
    await loadAds();
  }

  async function replayLastBatch() {
    if (!view.lastBatch) { window.BizCtx.log('广告', '还没有可重投的批次', 'NO_BATCH', 'bad'); return; }
    var b = view.lastBatch, dup = 0, fresh = 0;
    for (var i = 0; i < b.ids.length; i++) {
      var r = await api('POST', '/api/v1/ad/events', b.ids[i], 'httpLog2');
      if (r.code === 'DUPLICATE_EVENT') dup++;
      else if (r.ok) fresh++;
    }
    window.BizCtx.log('广告', '重投上一批（同一 event_id / client_req_id）：' + dup + ' 条判重、' + fresh + ' 条新计', dup === b.ids.length ? 'OK' : 'MIXED', dup === b.ids.length ? 'ok' : 'warn');
    await loadAds();
  }

  async function settle(slotId) {
    var r = await api('POST', '/api/v1/ad/settle', { slot_id: slotId }, 'httpLog2');
    if (!r.ok) { window.BizCtx.log('广告', '结算失败 ' + r.code, r.code, 'bad'); return; }
    window.BizCtx.log('广告', '结算 ' + slotId + '：' + r.data.basis, 'OK', 'ok');
    await loadAds();
  }

  async function settleAll() {
    for (var i = 0; i < view.slots.length; i++) {
      if (view.slots[i].campaign_id) await api('POST', '/api/v1/ad/settle', { slot_id: view.slots[i].slot_id }, 'httpLog2');
    }
    await loadAds();
  }

  /* ============================ 绑定 ============================ */

  function bind() {
    if (!$('view-mall')) return;

    $('mallRefresh').addEventListener('click', function () { loadCatalog(); loadAccount(); });
    $('mallIdem').addEventListener('click', replayLastOrder);
    $('mallAccount').addEventListener('change', function () { loadAccount(); });

    $('mallCatalog').addEventListener('click', function (e) {
      var t = e.target;
      if (t.dataset.buy) placeOrder(t.dataset.buy, false);
      else if (t.dataset.buyPay) placeOrder(t.dataset.buyPay, true);
    });
    $('mallOrders').addEventListener('click', function (e) {
      var t = e.target;
      if (t.dataset.pay) payOrder(t.dataset.pay);
      else if (t.dataset.refund) refundOrder(t.dataset.refund);
      else if (t.dataset.reload) refreshOrder(t.dataset.reload);
    });

    $('adRefresh').addEventListener('click', loadAds);
    $('adResettle').addEventListener('click', settleAll);
    $('adReplay').addEventListener('click', replayLastBatch);
    $('adSlots').addEventListener('click', function (e) {
      var t = e.target;
      if (t.dataset.imp) reportEvents(t.dataset.imp, 'impression');
      else if (t.dataset.clk) reportEvents(t.dataset.clk, 'click');
      else if (t.dataset.settle) settle(t.dataset.settle);
    });

    // 视图切换 → 首次进入时加载
    window.addEventListener('bizflow:view', function (e) {
      var v = e.detail && e.detail.view;
      if (v === 'mall' && !view.loaded.mall) { view.loaded.mall = true; loadCatalog(); loadAccount(); }
      if (v === 'ads' && !view.loaded.ads) { view.loaded.ads = true; loadAds(); }
    });
    // 服务端广播（别人在操作台改了数据 / 模式切换）→ 静默刷新
    var pending = null;
    window.addEventListener('bizflow:state', function () {
      if (!$('view-mall').hidden) {
        clearTimeout(pending);
        pending = setTimeout(function () { loadCatalog(); loadAccount(); }, 300);
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();

  // 供 demo/调试页复用
  window.BizMall = { replayLastBatch: replayLastBatch };
})();