/*
 * BizFlow 运营验证台 · 前端编排层
 * 数据流：浏览器打开页面 → Proto.Client 建立 WS → 服务端推送 welcome/state/mode/ack
 *        → onState/onMode/onAck 回调写入本地 state → render() 全量重绘界面
 * 前端只做展示、按钮可用性提示与日志记账；状态机 / 权限 / 哈希判定一律以后端
 * ack.code 与广播 state 为准，前端不做任何内置判定。
 * 跨设备通信只走这条 WS；不使用任何本地跨标签页冒充通道。
 */
(function () {
  'use strict';

  // ---------- 常量 ----------
  var KNOWN_DEVICES = ['DEV-A1', 'DEV-A2', 'DEV-B1', 'DEV-B2', 'DEV-X9'];

  var FLAG_META = {
    H01: { name: '未知设备跳过验签', group: 'auth', desc: '设备不在册时跳过签名校验直接放行；关闭则拒绝 UNKNOWN_DEVICE', src: 'handler/reconcile.go:79-82' },
    H02: { name: '空 nonce 旁路', group: 'auth', desc: 'nonce 为空不做去重；关闭则空 nonce 返回 BAD_REQUEST', src: 'handler/reconcile.go:58-60' },
    H03: { name: '签名域不含载荷', group: 'auth', desc: '签名串无分隔符且不含 records 摘要；关闭则长度前缀 + payloadDigest', src: 'mqtt/verify.go:53' },
    H04: { name: '举证口不校验设备归属', group: 'authz', desc: '对账只按 biz_flow_id 取记录；关闭则设备不符返回 DEVICE_MISMATCH', src: 'ledger_repo.go:60-63' },
    H05: { name: '跨设备/跨租户推进', group: 'authz', desc: '主题槽位/载荷设备/流水归属三者不比对；关闭则不一致返回 DEVICE_MISMATCH', src: 'service/mqtt.go:89-137' },
    H06: { name: '保险幂等守卫失效', group: 'cons', desc: '守卫查不到 insurance 留痕，每次 Done 重复投保；关闭则重放不再投保', src: 'service/router.go:96-105' },
    H07: { name: '留痕无唯一约束', group: 'cons', desc: '统计查完再写之间让位，并发完成金额双计；关闭则唯一占位拒重写', src: 'hook.go:135-137, init.sql:62' },
    H09: { name: '锚点无 CAS', group: 'cons', desc: '读/写锚点之间让位，并发摄入互相覆盖出孤儿；关闭则条件更新 ANCHOR_CONFLICT', src: 'ledger_repo.go:123-151' },
    H11: { name: '哈希串无长度前缀', group: 'cons', desc: '变长串直接拼接、非法 hex 静默丢弃，可碰撞；关闭则长度前缀 + 报错', src: 'ledger.go:43-51,70-77' }
  };

  var TASKS = [
    { id: 't1', tag: '剧本1', label: '正常链路：开单 → Paid → Done，钩子各一次' },
    { id: 't2', tag: '剧本2', label: '跳步：Pending 直推 Done，期望 STEP_INVALID' },
    { id: 't3', tag: '剧本3/4', label: '乱序与重投：先 Done 后 Paid，confirm 重复投递' },
    { id: 't4', tag: '剧本5', label: '断连重投：断网发送，重连后自动重投' },
    { id: 't5', tag: '剧本6', label: '未注册设备 DEV-X9 上送见证' },
    { id: 't6', tag: '剧本7', label: '跨设备读对账：他机查本租户流水' },
    { id: 't7', tag: '剧本8', label: '跨设备推进：他机签名确认本租户流水' },
    { id: 't8', tag: '剧本9', label: '载荷篡改：换记录重算 hash 后上送' },
    { id: 't9', tag: '剧本10', label: '并发双计：同一笔两次 confirm 同时到' },
    { id: 't10', tag: '剧本11/12', label: '锚点竞争并发摄入与哈希碰撞实验' }
  ];

  // ---------- 状态 ----------
  var client = null;
  var state = {
    mode: { H01: false, H02: false, H03: false, H04: false, H05: false, H06: false, H07: false, H09: false, H11: false },
    you: null,
    devices: [],
    tenants: [],
    flows: [],
    workorders: [],
    ledger: {},
    stats: [],
    insurance: [],
    counters: null,
    logs: []
  };
  var localLogs = [];
  var doneTasks = {};
  var flowLastFail = {};
  var currentDevice = sessionStorage.getItem('bizflow.device_id') || 'DEV-A1';
  var secretVisible = false;
  var sawDataBefore = false;

  // ---------- DOM ----------
  function $(id) { return document.getElementById(id); }
  var el = {};

  function bindDom() {
    [
      'deviceSelect', 'wsLamp', 'wsStatusText', 'modeBadge', 'weightCount', 'modeHint',
      'dcId', 'dcTenant', 'dcSecret', 'secretToggle', 'secretCopy',
      'taskList', 'taskProgressFill', 'taskProgressText',
      'groupAuth', 'groupAuthz', 'groupCons', 'switchAllOn', 'switchAllOff', 'resetData',
      'showAllTenants', 'initForm', 'initAmount', 'initPayType', 'initOperator',
      'flowBoard', 'flowEmpty', 'flowCount',
      'ledgerView', 'woView', 'statsView', 'logBox',
      'inDelay', 'delayVal', 'inDuplicate', 'dupVal', 'inDrop', 'inEmptyNonce',
      'inTamper', 'inTopicDevice', 'inNoSign', 'btnClose', 'btnReopen', 'btnReorder',
      'scriptReorder', 'scriptCrossDev', 'scriptConcurrent'
    ].forEach(function (id) { el[id] = $(id); });
  }

  // ---------- 工具 ----------
  function nowTs() { return Date.now(); }

  function fmtTime(ts) {
    if (!ts) return '--:--:--';
    var d = new Date(ts);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function fmtFen(fen) {
    var n = Number(fen) || 0;
    return (n / 100).toFixed(2) + ' 元';
  }

  function shortId(id) { return id ? String(id).slice(0, 12) : '--'; }

  function defectCount() {
    var n = 0;
    Object.keys(state.mode).forEach(function (k) { if (state.mode[k]) n += 1; });
    return n;
  }

  function modeLabel() {
    var n = defectCount();
    return n > 0 ? '缺陷×' + n : '正确';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function copyText(text) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) { /* 忽略 */ }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(fallback);
    } else {
      fallback();
    }
  }

  function otherRegisteredDevice() {
    var me = currentDevice;
    var others = (state.devices || []).filter(function (d) { return d.registered && d.id !== me; });
    if (others.length) return others[0].id;
    return KNOWN_DEVICES.filter(function (id) { return id !== me && id !== 'DEV-X9'; })[0];
  }

  // ---------- 日志 ----------
  function pushLocalLog(plane, text, code, level) {
    localLogs.push({
      seq: 900000 + localLogs.length,
      ts: nowTs(),
      level: level || 'info',
      plane: plane,
      mode: modeLabel(),
      text: text,
      code: code || ''
    });
    if (localLogs.length > 200) localLogs.shift();
    renderLogs();
  }

  function renderLogs() {
    var box = el.logBox;
    if (!box) return;
    var merged = (state.logs || []).concat(localLogs);
    merged.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    var last = merged.slice(-200);
    box.innerHTML = last.map(function (l) {
      var modeCls = /缺陷/.test(l.mode || '') ? 'defect' : 'ok';
      var codeCls = !l.code || /^OK/.test(l.code) ? 'ok' : 'bad';
      var code = l.code ? '<span class="log-code ' + codeCls + '">' + escapeHtml(l.code) + '</span>' : '';
      return '<div class="log-item">' +
        '<span class="log-time">' + fmtTime(l.ts) + '</span>' +
        '<span class="log-mode ' + modeCls + '">[' + escapeHtml(l.mode || '正确') + ']</span>' +
        '<span class="log-plane ' + escapeHtml(l.plane || '通信') + '">' + escapeHtml(l.plane || '通信') + '</span>' +
        code +
        '<span class="log-text">' + escapeHtml(l.text || '') + '</span>' +
        '</div>';
    }).join('');
    box.scrollTop = box.scrollHeight;
  }

  // ---------- 注入条 ----------
  function readInjectOpts() {
    var opts = {
      delayMs: Number(el.inDelay.value) || 0,
      duplicate: Number(el.inDuplicate.value) || 0,
      dropResponse: el.inDrop.checked,
      emptyNonce: el.inEmptyNonce.checked,
      tamperRecords: el.inTamper.checked,
      noSign: el.inNoSign.checked
    };
    if (el.inTopicDevice.checked) {
      var other = otherRegisteredDevice();
      if (other) {
        opts.signAsDevice = other;
        opts.topicDevice = other;
      }
    }
    return opts;
  }

  function injectSummary(opts) {
    var parts = [];
    if (opts.delayMs) parts.push('延迟 ' + opts.delayMs + 'ms');
    if (opts.duplicate) parts.push('重复 ×' + opts.duplicate);
    if (opts.dropResponse) parts.push('丢响应');
    if (opts.emptyNonce) parts.push('空 nonce');
    if (opts.tamperRecords) parts.push('载荷篡改');
    if (opts.noSign) parts.push('不签名');
    if (opts.signAsDevice) parts.push('签名于 ' + opts.signAsDevice);
    return parts.length ? '（' + parts.join('、') + '）' : '';
  }

  // ---------- 调用封装 ----------
  function callOp(method, args, opts, taskId, plane, flowId) {
    if (!client) {
      pushLocalLog(plane || '通信', '客户端未就绪，操作未发出', 'NO_CLIENT', 'bad');
      return Promise.resolve(null);
    }
    var merged = Object.assign({}, readInjectOpts(), opts || {});
    pushLocalLog(plane || '通信', '发起 ' + method + injectSummary(merged), '', 'info');
    return client[method](args, merged).then(function (ack) {
      handleAck(ack, taskId, flowId);
      return ack;
    }).catch(function (err) {
      pushLocalLog(plane || '通信', method + ' 异常：' + (err && err.message ? err.message : err), 'EXCEPTION', 'bad');
      return null;
    });
  }

  function handleAck(ack, taskId, flowId) {
    if (!ack) return;
    var code = ack.code || (ack.ok ? 'OK' : 'BAD_REQUEST');
    var plane = planeForCode(code);
    pushLocalLog(plane, '返回 ' + code + (ack.msg ? '：' + ack.msg : ''), code, ack.ok ? 'ok' : 'bad');
    if (!ack.ok && flowId) {
      flowLastFail[flowId] = code + (ack.msg ? ' ' + ack.msg : '');
    }
    if (taskId) { doneTasks[taskId] = true; renderTasks(); }
    // 失败原因要立刻反映到卡片上：state 广播早于 ack 到达，这里必须自己重绘一次
    render();
  }

  function planeForCode(code) {
    if (!code) return '通信';
    if (/ANCHOR|HASH|INGEST/.test(code)) return '账本';
    if (/UNAUTHORIZED|UNKNOWN|DEVICE_MISMATCH|FORBIDDEN|REPLAY/.test(code)) return '权限';
    if (/STEP|FLOW/.test(code)) return '状态';
    return '通信';
  }

  // ---------- 客户端 ----------
  function initClient() {
    bindDom();
    el.deviceSelect.innerHTML = KNOWN_DEVICES.map(function (id) {
      return '<option value="' + id + '"' + (id === currentDevice ? ' selected' : '') + '>' + id + '</option>';
    }).join('');

    client = new Proto.Client({
      deviceId: currentDevice,
      onState: function (s) {
        state = Object.assign(state, s || {});
        if (state.flows && state.flows.length) sawDataBefore = true;
        render();
        // 广播到达 → 通知商城/广告位视图刷新（它们读的是 /api/v1 的库内真相）
        try { window.dispatchEvent(new CustomEvent('bizflow:state', { detail: { mode: state.mode } })); } catch (_) { }
      },
      onAck: function (ack) {
        // 日志记账只在 callOp → handleAck 内完成；这里仅触发重绘，避免重复写日志
        // 例外：重复投递/重试造成的“迟到回执”必须留痕，否则看不到第二份被拦的证据
        if (ack && ack.late) {
          pushLocalLog(planeForCode(ack.code), '迟到回执（重复投递的第 2 份）：' + (ack.code || ''), ack.code || '', 'warn');
        }
        render();
      },
      onMode: function (mode) {
        state.mode = mode || state.mode;
        renderMode();
      },
      onStatus: function (s) {
        renderStatus(s);
      }
    });

    client.ready.then(function () {
      pushLocalLog('通信', '欢迎帧到达，客户端就绪', 'OK', 'ok');
    }).catch(function () {
      pushLocalLog('通信', '等待欢迎帧超时', 'TIMEOUT', 'bad');
    });

    client.connect();
  }

  function renderStatus(s) {
    if (!s) return;
    var lamp = el.wsLamp;
    lamp.className = 'status-lamp ' + (s.status || 'offline');
    el.wsStatusText.textContent = statusText(s);
  }

  function statusText(s) {
    switch (s.status) {
      case 'online': return '在线' + (s.detail ? ' · ' + s.detail : '');
      case 'connecting': return '连接中';
      case 'reconnecting': return '重连中' + (s.detail ? ' · ' + s.detail : '');
      default: return '断开';
    }
  }

  // ---------- 渲染 ----------
  function render() {
    renderMode();
    renderDeviceCard();
    renderTasks();
    renderSwitches();
    renderFlows();
    renderLedger();
    renderWorkorders();
    renderStats();
    renderLogs();
    renderWeight();
  }

  function renderMode() {
    var n = defectCount();
    var badge = el.modeBadge;
    if (n > 0) {
      badge.className = 'mode-badge defect';
      badge.textContent = '缺陷复现 ×' + n;
      var open = Object.keys(state.mode).filter(function (k) { return state.mode[k]; })
        .map(function (k) { return k + ' ' + FLAG_META[k].name; });
      badge.title = '开启项：\n' + open.join('\n');
    } else {
      badge.className = 'mode-badge';
      badge.textContent = '正确模式';
      badge.title = '当前为正确语义';
    }
    if (sawDataBefore && n > 0) el.modeHint.hidden = false;
  }

  function renderWeight() {
    var c = state.counters;
    var w = c && c.weights;
    if (!w || w.total == null) { el.weightCount.textContent = '权重 --'; return; }
    el.weightCount.textContent = '权重 ' + (w.effective || 0) + '/' + (w.total || 0);
    el.weightCount.title = '有效权重 / 总权重；计数：发送 ' + (c.sent || 0) + ' 已收 ' + (c.acked || 0) +
      ' 去重 ' + (c.deduped || 0) + ' 拒绝 ' + (c.rejected || 0) + ' 接受 ' + (c.accepted || 0);
  }

  function renderDeviceCard() {
    var me = currentDevice;
    el.dcId.textContent = me;
    var dev = (state.devices || []).find(function (d) { return d.id === me; });
    if (dev) {
      var t = (state.tenants || []).find(function (x) { return x.id === dev.tenant_id; });
      var tname = t ? t.name : '';
      el.dcTenant.textContent = dev.tenant_id + (tname ? ' · ' + tname : '');
      var secret = dev.secret || '';
      el.dcSecret.textContent = secret ? (secretVisible ? secret : '••••••••') : '（未注册设备无 secret）';
      el.dcSecret.dataset.secret = secret;
    } else {
      el.dcTenant.textContent = me === 'DEV-X9' ? '未注册' : '—';
      el.dcSecret.textContent = me === 'DEV-X9' ? '（未注册设备无 secret）' : '—';
    }
  }

  function renderTasks() {
    var done = TASKS.filter(function (t) { return doneTasks[t.id]; }).length;
    el.taskProgressFill.style.width = (done / TASKS.length * 100) + '%';
    el.taskProgressText.textContent = done + ' / ' + TASKS.length;
    el.taskList.innerHTML = TASKS.map(function (t) {
      return '<li class="' + (doneTasks[t.id] ? 'done' : '') + '">' +
        '<span class="task-check">✓</span>' +
        '<span class="task-desc">' + escapeHtml(t.label) + '</span>' +
        '<span class="task-tag">' + t.tag + '</span>' +
        '</li>';
    }).join('');
  }

  function renderSwitches() {
    var groups = { auth: el.groupAuth, authz: el.groupAuthz, cons: el.groupCons };
    Object.keys(groups).forEach(function (g) { groups[g].innerHTML = ''; });
    Object.keys(FLAG_META).forEach(function (key) {
      var meta = FLAG_META[key];
      var row = document.createElement('div');
      row.className = 'switch-row';
      row.innerHTML =
        '<div class="switch-row-head">' +
        '<input type="checkbox" data-key="' + key + '"' + (state.mode[key] ? ' checked' : '') + ' />' +
        '<span class="switch-name">' + key + '</span>' +
        '<span class="switch-label">' + escapeHtml(meta.name) + '</span>' +
        '</div>' +
        '<div class="switch-desc">' + escapeHtml(meta.desc) + '</div>' +
        '<div class="switch-src">' + escapeHtml(meta.src) + '</div>';
      row.querySelector('input').addEventListener('change', function (e) {
        var flags = Object.assign({}, state.mode);
        flags[key] = e.target.checked;
        client.setMode(flags);
      });
      groups[meta.group].appendChild(row);
    });
  }

  function flowsVisible() {
    var all = el.showAllTenants.checked;
    var me = state.you && state.you.device_id;
    var tenant = state.you && state.you.tenant_id;
    return (state.flows || []).filter(function (f) {
      if (all) return true;
      return f.tenant_id === tenant || f.device_id === me;
    });
  }

  function renderFlows() {
    var board = el.flowBoard;
    var flows = flowsVisible();
    el.flowCount.textContent = '（' + flows.length + ' 笔）';
    if (!flows.length) {
      board.innerHTML = '<div class="empty-tip">暂无流水。</div>';
      return;
    }
    var me = state.you && state.you.device_id;
    var all = el.showAllTenants.checked;
    board.innerHTML = flows.map(function (f) {
      var cross = all && state.you && f.tenant_id !== state.you.tenant_id;
      var hooks = f.hooks || {};
      var hookTag = function (label, n) {
        var cls = n > 0 ? 'ok' : 'zero';
        return '<span class="hook-tag ' + cls + '">' + label + ' ' + n + '</span>';
      };
      var fail = flowLastFail[f.biz_flow_id] ? '<div class="flow-fail">上次失败：' + escapeHtml(flowLastFail[f.biz_flow_id]) + '</div>' : '';
      return '<div class="flow-card' + (cross ? ' cross-tenant' : '') + '" data-flow="' + escapeHtml(f.biz_flow_id) + '">' +
        (cross ? '<div class="watermark">跨租户靶场</div>' : '') +
        '<div class="flow-head">' +
        '<span class="flow-id" title="点击复制全量 ID">' + escapeHtml(shortId(f.biz_flow_id)) + '</span>' +
        '<span class="badge ' + escapeHtml(f.status || 'pending') + '">' + escapeHtml(f.status || 'pending') + '</span>' +
        '<span class="flow-amount">' + fmtFen(f.amount_fen) + '</span>' +
        '</div>' +
        '<div class="flow-meta">设备 <span class="mono">' + escapeHtml(f.device_id) + '</span> · 租户 <span class="mono">' + escapeHtml(f.tenant_id) + '</span> · 单号 <span class="mono">' + escapeHtml(f.client_req_id) + '</span></div>' +
        '<div class="hook-row">' + hookTag('保险', hooks.insurance || 0) + hookTag('统计', hooks.stat || 0) + hookTag('对账', hooks.reconcile || 0) + '</div>' +
        '<div class="flow-actions">' +
        '<button class="btn mini" data-act="paid" data-flow="' + escapeHtml(f.biz_flow_id) + '">推进到 Paid</button>' +
        '<button class="btn mini" data-act="done" data-flow="' + escapeHtml(f.biz_flow_id) + '">推进到 Done</button>' +
        '<button class="btn mini" data-act="confirm" data-flow="' + escapeHtml(f.biz_flow_id) + '">设备确认</button>' +
        '<button class="btn mini" data-act="status" data-flow="' + escapeHtml(f.biz_flow_id) + '">状态上报</button>' +
        '<button class="btn mini" data-act="abnormal" data-flow="' + escapeHtml(f.biz_flow_id) + '">置异常</button>' +
        '<button class="btn mini" data-act="reconcile" data-flow="' + escapeHtml(f.biz_flow_id) + '">查对账</button>' +
        '<button class="btn mini" data-act="ingest" data-flow="' + escapeHtml(f.biz_flow_id) + '">上送见证</button>' +
        '</div>' + fail +
        '</div>';
    }).join('');

    // 事件绑定
    board.querySelectorAll('.flow-id').forEach(function (node) {
      node.addEventListener('click', function () {
        var card = node.closest('.flow-card');
        copyText(card.dataset.flow);
        pushLocalLog('通信', '已复制流水号 ' + card.dataset.flow, '', 'info');
      });
    });
    board.querySelectorAll('.flow-actions .btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var f = (state.flows || []).find(function (x) { return x.biz_flow_id === btn.dataset.flow; });
        if (f) runFlowAction(btn.dataset.act, f);
      });
    });
  }

  function runFlowAction(act, f) {
    var args;
    var fid = f.biz_flow_id;
    switch (act) {
      case 'paid':
        callOp('step', { biz_flow_id: fid, to_step: 2 }, {}, 't2', '状态', fid);
        break;
      case 'done':
        callOp('step', { biz_flow_id: fid, to_step: 3 }, {}, 't2', '状态', fid);
        break;
      case 'confirm':
        args = { biz_flow_id: fid, client_req_id: f.client_req_id, data: { source: 'ui' } };
        callOp('confirm', args, {}, 't1', '状态', fid);
        break;
      case 'status':
        callOp('status', { biz_flow_id: fid, data: { source: 'ui' } }, {}, null, '状态', fid);
        break;
      case 'abnormal':
        callOp('abnormal', { biz_flow_id: fid, data: { source: 'ui' } }, {}, null, '状态', fid);
        break;
      case 'reconcile':
        callOp('reconcile', { biz_flow_id: fid, device_id: f.device_id }, {}, 't6', '账本', fid);
        break;
      case 'ingest':
        if (f.device_id !== currentDevice) {
          pushLocalLog('权限', '这笔流水属于 ' + f.device_id + '，请先把本页设备切到那台再上送（否则会撞权限校验）', 'DEVICE_MISMATCH', 'bad');
          break;
        }
        doIngest(f);
        break;
    }
  }

  function doIngest(f) {
    var anchor = (state.ledger[currentDevice] || {}).anchor || { hash: '', seq: 0 };
    client.buildRecords({ deviceId: currentDevice, anchor: anchor, flow: f, count: 1 })
      .then(function (records) {
        return callOp('ingest', { records: records }, {}, 't8', '账本', f.biz_flow_id);
      })
      .catch(function (err) {
        pushLocalLog('账本', '构造见证记录失败：' + (err && err.message ? err.message : err), 'EXCEPTION', 'bad');
      });
  }

  function renderLedger() {
    var box = el.ledgerView;
    var ledgers = state.ledger || {};
    var devices = Object.keys(ledgers);
    if (!devices.length) {
      box.innerHTML = '<div class="empty-tip">暂无见证链记录。</div>';
      return;
    }
    box.innerHTML = devices.map(function (dev) {
      var L = ledgers[dev];
      var anchor = L.anchor || {};
      var audit = L.audit || {};
      var auditCls = audit.ok === false ? 'bad' : 'ok';
      var auditText = audit.ok === false
        ? '审计未通过：孤儿 ' + (audit.orphans || []).length + ' 条，缺口 ' + (audit.gaps || []).length + ' 处'
        : '审计通过（链完整）';
      var rows = (L.records || []).map(function (r) {
        return '<div class="ledger-record">' +
          '<div class="row"><span class="k">seq</span><span>' + escapeHtml(r.seq) + '</span>' +
          '<span class="k">hash</span><span>' + escapeHtml(shortId(r.hash)) + '</span>' +
          '<span class="k">prev</span><span>' + escapeHtml(shortId(r.prev_hash)) + '</span></div>' +
          '<div class="row"><span class="k">金额</span><span>' + fmtFen(r.amount_fen) + '</span>' +
          '<span class="k">状态</span><span>' + escapeHtml(r.flow_state) + '</span>' +
          '<span class="k">结果</span><span>' + escapeHtml(r.txn_result) + '</span>' +
          '<span class="k">算法</span><span>' + escapeHtml(r.algo || '') + '</span></div>' +
          '</div>';
      }).join('');
      return '<div class="ledger-device">' + escapeHtml(dev) + '</div>' +
        '<div class="ledger-anchor">锚点 seq=' + escapeHtml(anchor.seq) + ' hash=' + escapeHtml(shortId(anchor.hash)) + '</div>' +
        rows +
        '<div class="audit-line ' + auditCls + '">' + escapeHtml(auditText) + '</div>';
    }).join('') +
      '<div class="flow-actions" style="margin-top:8px">' +
      '<button class="btn mini" id="btnRacing">并发摄入 2 条</button>' +
      '<button class="btn mini" id="btnHashLab">哈希碰撞实验</button>' +
      '</div>';

    var racing = $('btnRacing');
    if (racing) racing.addEventListener('click', function () { scriptRacingIngest(); });
    var lab = $('btnHashLab');
    if (lab) lab.addEventListener('click', function () { scriptHashLab(); });
  }

  function renderWorkorders() {
    var box = el.woView;
    var wos = state.workorders || [];
    if (!wos.length) { box.innerHTML = '<div class="empty-tip">暂无工单。</div>'; return; }
    box.innerHTML = wos.slice(-50).map(function (w) {
      return '<div class="wo-item">' +
        '<div class="wo-head"><span>#' + escapeHtml(w.wo_id) + '</span>' +
        '<span class="wo-type">' + escapeHtml(w.order_type) + '</span>' +
        '<span>' + escapeHtml(w.device_id) + '</span>' +
        '<span>' + escapeHtml(shortId(w.biz_flow_id)) + '</span>' +
        '<span>' + escapeHtml(w.status) + '</span>' +
        '<span>' + fmtTime(w.ts) + '</span></div>' +
        '<div class="wo-content">' + escapeHtml(w.content || '') + '</div>' +
        '</div>';
    }).join('');
  }

  function renderStats() {
    var box = el.statsView;
    var stats = state.stats || [];
    var insurance = state.insurance || [];
    if (!stats.length) { box.innerHTML = '<div class="empty-tip">暂无统计数据。</div>'; return; }
    var flows = state.flows || [];
    box.innerHTML = stats.map(function (s) {
      // 实际应收：本租户本日期已完成(done)流水金额合计；统计累计来自服务端统计口径
      var actual = flows.filter(function (f) {
        return f.tenant_id === s.tenant_id && f.status === 'done';
      }).reduce(function (sum, f) { return sum + (Number(f.amount_fen) || 0); }, 0);
      var match = actual === Number(s.amount_fen);
      var cmpCls = match ? 'match' : 'mismatch';
      var cmpText = match ? '一致' : '不一致（疑似双计或漏计）';
      return '<div class="stat-row">' +
        '<div class="stat-head">' + escapeHtml(s.tenant_id) + ' · ' + escapeHtml(s.date) + '</div>' +
        '<div class="stat-compare">' +
        '<span>实际应收 <span class="v">' + fmtFen(actual) + '</span></span>' +
        '<span>统计累计 <span class="v">' + fmtFen(s.amount_fen) + '</span></span>' +
        '<span>笔数 <span class="v">' + escapeHtml(s.flows) + '</span></span>' +
        '<span class="' + cmpCls + '">' + cmpText + '</span>' +
        '</div>' +
        '</div>';
    }).join('') +
      '<div class="insure-row">投保留痕：' + (insurance.length ? insurance.map(function (i) {
        return escapeHtml(shortId(i.biz_flow_id)) + ' ×' + i.count;
      }).join('，') : '无') + '</div>';
  }

  // ---------- 剧本 ----------
  function findFlow(pred) {
    return (state.flows || []).find(pred);
  }

  function ensureFlow() {
    var p = Promise.resolve();
    var mine = function (x) { return x.device_id === currentDevice && (x.status === 'pending' || x.status === 'paid'); };
    var f = findFlow(mine);
    if (f) return Promise.resolve(f);
    pushLocalLog('状态', '本机无可用流水，先开一单', '', 'info');
    return callOp('initFlow', buildInitArgs(), {}, 't1', '状态').then(function () {
      return findFlow(mine);
    });
  }

  function buildInitArgs() {
    return {
      client_req_id: Proto.genClientReqId('r'),
      amount_fen: Number(el.initAmount.value) || 10000,
      pay_type: el.initPayType.value,
      operator: el.initOperator.value || 'op-a'
    };
  }

  // 剧本 3+4：乱序（先 Done 后 Paid）+ 重投（confirm 两次）
  function scriptReorder() {
    ensureFlow().then(function (f) {
      if (!f) { pushLocalLog('状态', '未取得流水，剧本中止', 'NO_FLOW', 'bad'); return; }
      pushLocalLog('状态', '—— 乱序剧本：先推 Done（期望 STEP_INVALID），再推 Paid ——', '', 'info');
      return callOp('step', { biz_flow_id: f.biz_flow_id, to_step: 3 }, {}, 't3', '状态', f.biz_flow_id)
        .then(function () {
          return callOp('step', { biz_flow_id: f.biz_flow_id, to_step: 2 }, {}, 't3', '状态', f.biz_flow_id);
        })
        .then(function () {
          return callOp('confirm', { biz_flow_id: f.biz_flow_id, client_req_id: f.client_req_id, data: { source: 'script-reorder' } }, {}, 't3', '状态', f.biz_flow_id);
        })
        .then(function () {
          pushLocalLog('状态', '—— 重投：同一 confirm 再发一次（期望 REPLAY_NONCE / OK_NOOP）——', '', 'info');
          return callOp('confirm', { biz_flow_id: f.biz_flow_id, client_req_id: f.client_req_id, data: { source: 'script-reorder-replay' } }, {}, 't3', '状态', f.biz_flow_id);
        });
    });
  }

  // 剧本 7+8：跨设备越权（读对账 + 推进），用另一台设备签名
  function scriptCrossDev() {
    var other = otherRegisteredDevice();
    if (!other) { pushLocalLog('权限', '没有可用的他机设备', 'NO_OTHER', 'bad'); return; }
    var otherFlow = (state.flows || []).find(function (x) {
      return state.you && x.tenant_id !== state.you.tenant_id;
    });
    if (!otherFlow) {
      pushLocalLog('权限', '靶场中暂无他租户流水，请先在另一设备开单或打开「全租户」查看', 'NO_FLOW', 'bad');
      return;
    }
    var opts = { signAsDevice: other, topicDevice: other };
    pushLocalLog('权限', '—— 跨设备越权剧本：以 ' + other + ' 对流水 ' + shortId(otherFlow.biz_flow_id) + ' 操作 ——', '', 'info');
    callOp('reconcile', { biz_flow_id: otherFlow.biz_flow_id, device_id: otherFlow.device_id }, opts, 't6', '权限', otherFlow.biz_flow_id)
      .then(function () {
        return callOp('confirm', { biz_flow_id: otherFlow.biz_flow_id, client_req_id: otherFlow.client_req_id, data: { source: 'script-cross' } }, opts, 't7', '权限', otherFlow.biz_flow_id);
      });
  }

  // 剧本 10：并发双计（先到 Paid，再同时两次 confirm）
  function scriptConcurrent() {
    ensureFlow().then(function (f) {
      if (!f) { pushLocalLog('状态', '未取得流水，剧本中止', 'NO_FLOW', 'bad'); return; }
      var toPaid = f.status === 'pending'
        ? callOp('step', { biz_flow_id: f.biz_flow_id, to_step: 2 }, {}, 't9', '状态', f.biz_flow_id)
        : Promise.resolve(null);
      toPaid.then(function () {
        pushLocalLog('状态', '—— 并发双计：两次 confirm 同时发出，观察统计累计是否翻倍 ——', '', 'info');
        var a = callOp('confirm', { biz_flow_id: f.biz_flow_id, client_req_id: f.client_req_id, data: { source: 'concurrency-1' } }, {}, 't9', '状态', f.biz_flow_id);
        var b = callOp('confirm', { biz_flow_id: f.biz_flow_id, client_req_id: f.client_req_id, data: { source: 'concurrency-2' } }, {}, 't9', '状态', f.biz_flow_id);
        return Promise.all([a, b]);
      });
    });
  }

  // 剧本 11：并发摄入两条同 prev 记录
  function scriptRacingIngest() {
    pushLocalLog('账本', '并发摄入：count=2（服务端内部竞争，H09 专用）', '', 'info');
    callOp('racingIngest', { device_id: currentDevice, count: 2 }, {}, 't10', '账本');
  }

  // 剧本 12：哈希碰撞 (AB,C) vs (A,BC)
  function scriptHashLab() {
    pushLocalLog('账本', '哈希碰撞实验：(AB,C) 与 (A,BC) 对比', '', 'info');
    callOp('hashLab', {
      a: { biz_flow_id: 'AB', client_req_id: 'C' },
      b: { biz_flow_id: 'A', client_req_id: 'BC' }
    }, {}, 't10', '账本');
  }

  // ---------- 事件绑定 ----------
  function bindEvents() {
    el.deviceSelect.addEventListener('change', function (e) {
      currentDevice = e.target.value;
      sessionStorage.setItem('bizflow.device_id', currentDevice);
      flowLastFail = {};
      pushLocalLog('通信', '切换本页设备为 ' + currentDevice, '', 'info');
      if (client) client.setDevice(currentDevice);
      renderDeviceCard();
    });

    el.secretToggle.addEventListener('click', function () {
      secretVisible = !secretVisible;
      renderDeviceCard();
    });
    el.secretCopy.addEventListener('click', function () {
      var sec = el.dcSecret.dataset.secret || '';
      if (sec) { copyText(sec); pushLocalLog('通信', '已复制当前设备 secret', '', 'info'); }
    });

    el.switchAllOn.addEventListener('click', function () {
      var flags = {};
      Object.keys(FLAG_META).forEach(function (k) { flags[k] = true; });
      client.setMode(flags);
    });
    el.switchAllOff.addEventListener('click', function () {
      var flags = {};
      Object.keys(FLAG_META).forEach(function (k) { flags[k] = false; });
      client.setMode(flags);
    });
    el.resetData.addEventListener('click', function () {
      if (!confirm('确认清空流水 / 账本 / 工单 / 统计 / 日志？（保留当前模式开关）')) return;
      client.reset();
      pushLocalLog('通信', '已请求重置实验数据', '', 'info');
    });

    el.initForm.addEventListener('submit', function (e) {
      e.preventDefault();
      callOp('initFlow', buildInitArgs(), {}, 't1', '状态');
    });

    el.showAllTenants.addEventListener('change', renderFlows);

    el.inDelay.addEventListener('input', function () { el.delayVal.textContent = el.inDelay.value; });
    el.inDuplicate.addEventListener('input', function () { el.dupVal.textContent = el.inDuplicate.value; });

    el.btnClose.addEventListener('click', function () {
      client.close();
      pushLocalLog('通信', '模拟断连（客户端未销毁）', '', 'warn');
    });
    el.btnReopen.addEventListener('click', function () {
      client.reopen();
      pushLocalLog('通信', '请求重连', '', 'info');
    });
    el.btnReorder.addEventListener('click', scriptReorder);
    el.scriptReorder.addEventListener('click', scriptReorder);
    el.scriptCrossDev.addEventListener('click', scriptCrossDev);
    el.scriptConcurrent.addEventListener('click', scriptConcurrent);

    // 折叠块
    document.querySelectorAll('.collapsible-head').forEach(function (head) {
      head.addEventListener('click', function () {
        head.parentElement.classList.toggle('open');
      });
    });
  }

  // ---------- 视图页签（操作台 / 商城 / 广告位） ----------
  function bindTabs() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.viewtab[data-view]'));
    function show(name) {
      tabs.forEach(function (t) { t.classList.toggle('active', t.getAttribute('data-view') === name); });
      ['console', 'mall', 'ads'].forEach(function (v) {
        var node = $('view-' + v);
        if (node) node.hidden = v !== name;
      });
      try { window.dispatchEvent(new CustomEvent('bizflow:view', { detail: { view: name } })); } catch (_) { }
    }
    tabs.forEach(function (t) {
      t.addEventListener('click', function () { show(t.getAttribute('data-view')); });
    });
  }

  // ---------- 对外桥接：供 mall.js 取当前设备与 secret（不暴露内部状态对象） ----------
  window.BizCtx = {
    deviceId: function () { return currentDevice; },
    devices: function () { return state.devices || []; },
    secretOf: function (id) {
      var dev = (state.devices || []).find(function (d) { return d.id === (id || currentDevice); });
      return dev ? dev.secret : null;
    },
    mode: function () { return state.mode || {}; },
    log: function (plane, text, code, level) { pushLocalLog(plane, text, code, level); }
  };

  // ---------- 启动 ----------
  function boot() {
    bindDom();
    bindEvents();
    bindTabs();
    if (!window.Proto || !Proto.Client) {
      document.body.innerHTML = '<div style="padding:24px;color:#c94f4f">proto.js 未加载：window.Proto 不存在。</div>';
      return;
    }
    initClient();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
