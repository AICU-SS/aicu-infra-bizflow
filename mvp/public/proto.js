/*
 * proto.js —— BizFlow MVP 浏览器端协议层（此文件由后端作者锁定，前端只管调用）
 *
 * 职责：
 *   1) 与 server.js 逐字节一致的 HMAC 签名域 / 记录哈希 / 载荷摘要（WebCrypto）
 *   2) 真 WebSocket 客户端（断线重连、离线队列、超时重试、重复发送、丢响应）
 *   3) 语义化方法，前端不碰 JSON 细节、不碰签名
 *
 * 算法见 docs/协议与UI契约.md §3，任何改动必须两边同时改。
 */
(function (global) {
  'use strict';

  const enc = new TextEncoder();
  const FLAGS = ['H01', 'H02', 'H03', 'H04', 'H05', 'H06', 'H07', 'H09', 'H11'];

  /* ---------- 字节工具 ---------- */
  function toHex(u8) { let s = ''; for (const b of u8) s += b.toString(16).padStart(2, '0'); return s; }
  function isHex(h) { return typeof h === 'string' && h.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(h); }
  function fromHex(h) { const out = new Uint8Array(h.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16); return out; }
  function cat(list) { let n = 0; for (const a of list) n += a.length; const out = new Uint8Array(n); let o = 0; for (const a of list) { out.set(a, o); o += a.length; } return out; }
  const u8 = (n) => new Uint8Array([n & 0xff]);
  function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n >>> 0); return b; }
  function u64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(Math.trunc(n))); return b; }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- 摘要 / HMAC ---------- */
  async function sha256Bytes(bytes) { return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); }
  async function sha256Hex(str) { return toHex(await sha256Bytes(enc.encode(String(str)))); }

  const keyCache = new Map();
  async function hmacHex(secret, str) {
    let k = keyCache.get(secret);
    if (!k) {
      k = await crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      keyCache.set(secret, k);
    }
    const sig = await crypto.subtle.sign('HMAC', k, enc.encode(String(str)));
    return toHex(new Uint8Array(sig));
  }
  const genesis = (deviceId) => sha256Hex(deviceId + 'genesis');

  /* ---------- 哈希域（契约 §3.2 / §3.3） ---------- */
  function payloadDigest(records) {
    const s = records
      .map((r) => [r.seq, r.biz_flow_id, r.client_req_id, r.amount_fen, r.pay_type, r.flow_state, r.txn_result, r.prev_hash, r.hash].join('~'))
      .join(';');
    return sha256Hex(s);
  }

  async function recordHash(mode, rec) {
    const m = mode || {};
    const parts = [];
    const hexField = (h, name, bytes) => {
      if (!h) return new Uint8Array(bytes);
      if (!isHex(h)) {
        if (m.H11) return new Uint8Array(0);                 // 缺陷：非法 hex 静默丢弃
        const e = new Error(name + ' 非法 hex'); e.code = 'HASH_INPUT_INVALID'; throw e;
      }
      return fromHex(h);
    };
    const strField = (s) => {
      const b = enc.encode(s === undefined || s === null ? '' : String(s));
      return m.H11 ? b : cat([u32(b.length), b]);             // 正确：长度前缀
    };
    parts.push(hexField(rec.prev_hash, 'prev_hash', 32));
    parts.push(u8(rec.version === undefined ? 1 : rec.version));
    parts.push(u32(rec.seq));
    parts.push(u64(rec.ts_uptime_ms || 0));
    parts.push(u64(rec.ts_utc || 0));
    parts.push(u8(rec.clock_trust || 0));
    parts.push(u32(rec.len === undefined ? 64 : rec.len));
    parts.push(u8(rec.impl_id === undefined ? 3 : rec.impl_id));
    parts.push(strField(rec.impl_build_tag === undefined ? 'bizflow-mvp' : rec.impl_build_tag));
    parts.push(hexField(rec.config_hash, 'config_hash', 32));
    parts.push(strField(rec.biz_flow_id));
    parts.push(strField(rec.client_req_id));
    parts.push(u64(rec.amount_fen || 0));
    parts.push(strField(rec.pay_type));
    parts.push(strField(rec.flow_state));
    parts.push(strField(rec.txn_result));
    // 直接哈希字节，不能走 sha256Hex（那个会对入参 String() 再编码，字节数组会被字符串化成 "1,2,3..."）
    return toHex(await sha256Bytes(cat(parts)));
  }

  /**
   * 签名串。digest = 载荷摘要（仅 ledger.ingest 有意义，其他传 ''）。
   * 缺陷模式（H03）：原仓的裸拼接，不含载荷 —— internal/mqtt/verify.go:53
   */
  function signInput(mode, env, digest) {
    const m = mode || {};
    if (m.H03) {
      return (env.biz_flow_id || '') + (env.client_req_id || '') + (env.device_id || '') + env.ts + (env.nonce || '');
    }
    const L = (s) => `${enc.encode(String(s)).length}:${s}`;
    return 'BFV2|' + [L(env.biz_flow_id || ''), L(env.client_req_id || ''), L(env.device_id || ''), L(String(env.ts)), L(env.nonce || ''), L(digest || '')].join('|');
  }

  /* ---------- 随机 ---------- */
  function randHex(bytes) { const b = new Uint8Array(bytes); crypto.getRandomValues(b); return toHex(b); }
  const genNonce = () => randHex(8);
  const genClientReqId = (p) => (p || 'r') + '-' + Date.now().toString(36) + '-' + randHex(3);

  /* ---------- Client ---------- */
  class Client {
    constructor(opts) {
      this.deviceId = opts.deviceId || 'DEV-A1';
      this.onState = opts.onState || function () { };
      this.onAck = opts.onAck || function () { };
      this.onMode = opts.onMode || function () { };
      this.onStatus = opts.onStatus || function () { };
      this.onLocal = opts.onLocal || function () { };

      this.mode = {};
      this.state = null;
      this.injection = { delayMs: 0, duplicate: 0, dropResponse: false, emptyNonce: false, tamperRecords: false };
      this.ws = null;
      this.pending = new Map();
      this.inflight = new Map();
      this.outbox = [];
      this.manualClosed = false;
      this.connected = false;
      this._seq = 0;
      this._readyResolve = null;
      this.ready = new Promise((r) => { this._readyResolve = r; });
    }

    _emitStatus(s, detail) { try { this.onStatus({ status: s, detail: detail || '' }); } catch (_) { } }
    local(text) { try { this.onLocal({ ts: Date.now(), text }); } catch (_) { } }

    connect() {
      if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      this._emitStatus('connecting', `${proto}://${location.host}/ws`);
      let ws;
      try { ws = new WebSocket(`${proto}://${location.host}/ws`); }
      catch (e) { this._emitStatus('offline', 'WebSocket 创建失败：' + e.message); return; }
      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        this._emitStatus('online', '握手完成');
        this._sendRaw(JSON.stringify({ t: 'hello', device_id: this.deviceId }));
        this._flush();
      };
      ws.onmessage = (ev) => this._onMessage(ev.data);
      ws.onerror = () => { this._emitStatus('offline', '连接错误'); };
      ws.onclose = () => {
        const wasConnected = this.connected;
        this.connected = false;
        for (const [req, v] of this.inflight) {
          if (this.pending.has(req)) {
            this.outbox.push(v.raw);
            this.local(`连接断开，请求 ${req} 转入重投队列（保留原 nonce 与原签名）`);
          }
        }
        this.inflight.clear();
        if (this.manualClosed) { this._emitStatus('offline', '已手动断开'); return; }
        this._emitStatus('reconnecting', '2 秒后自动重连');
        if (wasConnected) setTimeout(() => { if (!this.manualClosed) this.connect(); }, 2000);
      };
    }

    close() {
      this.manualClosed = true;
      this.connected = false;
      if (this.ws) { try { this.ws.close(); } catch (_) { } }
      this._emitStatus('offline', '已手动断开（期间的操作会排队，重连后按原信封重投）');
    }

    reopen() {
      this.manualClosed = false;
      this._emitStatus('connecting', '重连中');
      this.connect();
    }

    setDevice(id) {
      this.deviceId = id;
      if (this.connected) this._sendRaw(JSON.stringify({ t: 'hello', device_id: id }));
    }

    _sendRaw(raw) {
      if (this.ws && this.ws.readyState === 1) { this.ws.send(raw); return true; }
      this.outbox.push(raw);
      this.local('通道未就绪，消息进入离线队列（重连后原样重投）');
      return false;
    }

    _flush() {
      if (!this.connected || !this.outbox.length) return;
      const q = this.outbox.splice(0, this.outbox.length);
      this.local(`重连完成，重投离线队列 ${q.length} 条（原信封 / 原 nonce）`);
      for (const raw of q) this._sendRaw(raw);
    }

    _onMessage(data) {
      let m;
      try { m = JSON.parse(data); } catch (_) { return; }
      if (m.t === 'welcome') {
        if (m.state) { this.state = m.state; this.mode = m.state.mode || this.mode; this.onState(m.state); }
        if (m.mode) { this.mode = m.mode; this.onMode(m.mode); }
        if (this._readyResolve) { this._readyResolve(this); this._readyResolve = null; }
        return;
      }
      if (m.t === 'state') {
        if (m.state) { this.state = m.state; this.mode = m.state.mode || this.mode; this.onState(m.state); }
        return;
      }
      if (m.t === 'mode') { this.mode = m.mode; this.onMode(m.mode); return; }
      if (m.t === 'pong') return;
      if (m.t === 'error') { this.local('服务端协议错误：' + m.msg); return; }
      if (m.t === 'ack') {
        const finish = this.pending.get(m.req);
        if (finish) { this.pending.delete(m.req); this.inflight.delete(m.req); finish(m); }
        else { m.late = true; this.onAck(m); }   // 重试/重复导致的迟到回执：标记后交给界面留痕，不重复结算
      }
    }

    _device(id) {
      const list = (this.state && this.state.devices) || [];
      return list.find((d) => d.id === (id || this.deviceId)) || null;
    }

    /**
     * 底层调用：构造 env、签名、注入（延迟/重复/丢响应/超时重试/载荷篡改）
     * opts: {delayMs, duplicate, dropResponse, emptyNonce, tamperRecords, topicDevice, signAsDevice, noSign}
     */
    async call(t, body, opts) {
      const o = Object.assign({}, this.injection, opts || {});
      const req = `q${++this._seq}-${randHex(2)}`;
      // signAsDevice = 冒充另一台在册设备：env.device_id / 签名主体一起换（H05 越权实验要用真实可验的签名）
      const envDev = o.signAsDevice || this.deviceId;
      const signer = this._device(envDev);
      const nonce = o.emptyNonce ? '' : genNonce();
      const env = {
        device_id: envDev,
        topic_device: o.topicDevice || envDev,
        ts: Math.floor(Date.now() / 1000),
        nonce,
        sign: '',
      };
      if (t === 'ledger.ingest') { env.biz_flow_id = ''; env.client_req_id = ''; }
      else if (t === 'flow.init') { env.biz_flow_id = ''; env.client_req_id = (body && body.client_req_id) || ''; }
      else { env.biz_flow_id = (body && body.biz_flow_id) || ''; env.client_req_id = (body && body.client_req_id) || ''; }

      let digest = '';
      if (!this.mode.H03 && body && Array.isArray(body.records)) digest = await payloadDigest(body.records);

      const payload = { t, req, env, body: body || {} };

      if (o.noSign || !signer || !signer.secret) {
        payload.env.sign = '';
      } else {
        payload.env.sign = await hmacHex(signer.secret, signInput(this.mode, payload.env, digest));
      }

      // 载荷篡改：签名基于原始载荷，发送前替换 records（中间人语义）
      if ((o.tamperRecords || this.injection.tamperRecords) && body && Array.isArray(body.records)) {
        const forged = [];
        for (const r of body.records) {
          const f = Object.assign({}, r, { biz_flow_id: 'BF-FORGED-' + r.seq, amount_fen: (r.amount_fen || 0) * 3 });
          f.hash = await recordHash(this.mode, f);
          forged.push(f);
        }
        payload.body = { device_id: (body.device_id || this.deviceId), records: forged };
        this.local(`已把 ${forged.length} 条记录替换为伪造内容（金额×3、流水号改写），签名仍是原始载荷的签名`);
      }

      if (o.delayMs > 0) { this.local(`注入延迟 ${o.delayMs}ms`); await sleep(o.delayMs); }

      const raw = JSON.stringify(payload);
      const copies = 1 + (Number(o.duplicate) || 0);
      const p = this._waitAck(req, t);

      for (let i = 0; i < copies; i++) {
        this.inflight.set(req, { raw, ts: Date.now() });
        this._sendRaw(raw);
        if (i < copies - 1) { this.local(`重复投递第 ${i + 2} 份（同一 nonce、同一签名）`); await sleep(80); }
      }
      if (copies > 1) this.local(`同一信封共发出 ${copies} 份`);
      if (o.dropResponse) this.local('模拟回执丢失：服务端会收到，但本页按超时处理');
      return p;
    }

    _waitAck(req, t) {
      return new Promise((resolve) => {
        const t0 = Date.now();
        let done = false;
        let tries = 0;
        const finish = (m) => {
          if (done) return;
          done = true;
          clearInterval(iv);
          this.pending.delete(req);
          m.elapsedMs = Date.now() - t0;
          this.onAck(m);
          resolve(m);
        };
        this.pending.set(req, finish);
        const iv = setInterval(() => {
          if (done) return;
          const inf = this.inflight.get(req);
          if (!inf) return;
          if (Date.now() - inf.ts < 2500) return;
          if (tries >= 2) { finish({ t: 'ack', req, ok: false, code: 'TIMEOUT', msg: '等待服务端响应超时（已重试 2 次）', data: null }); return; }
          tries++;
          inf.ts = Date.now();
          this._sendRaw(inf.raw);
          this.local(`等待 ${t} 响应超时，第 ${tries} 次重试（原信封重投）`);
        }, 300);
      });
    }

    /* ---------- 语义方法（全部返回 Promise<ack>） ---------- */
    initFlow(body, opts) { return this.call('flow.init', body, opts); }
    step(body, opts) { return this.call('flow.step', body, opts); }
    confirm(body, opts) { return this.call('msg.confirm', body, opts); }
    status(body, opts) { return this.call('msg.status', body, opts); }
    abnormal(body, opts) { return this.call('msg.abnormal', body, opts); }
    reconcile(body, opts) { return this.call('reconcile.query', body, opts); }
    ingest(body, opts) { return this.call('ledger.ingest', body, opts); }
    racingIngest(body) { return this.call('ledger.racing_ingest', body, {}); }
    hashLab(body) { return this.call('hash.lab', body, {}); }
    listFlows() { return this.call('flow.list', {}, {}); }
    queryFlow(bizFlowId) { return this.call('flow.query', { biz_flow_id: bizFlowId }, {}); }
    reset() { return this.call('lab.reset', {}, {}); }

    async setMode(flags) {
      const full = {};
      for (const f of FLAGS) full[f] = !!flags[f];
      this.mode = full;
      this.onMode(full);
      return this.call('mode.set', { flags: full }, {});
    }

    /** 按当前链尾生成待上送的见证记录（本端算 hash，服务端会复算比对） */
    async buildRecords(opts) {
      const deviceId = opts.deviceId || this.deviceId;
      const anchor = (opts.anchor && opts.anchor.hash) ? opts.anchor : { hash: '', seq: 0 };
      const flow = opts.flow;
      const count = opts.count || 1;
      const m = opts.mode || this.mode || {};
      const out = [];
      let prev = anchor.hash || await genesis(deviceId);
      let seq = (anchor.seq || 0) + 1;
      for (let i = 0; i < count; i++) {
        const rec = {
          version: 1, seq,
          ts_uptime_ms: Math.floor(performance.now()),
          ts_utc: Math.floor(Date.now() / 1000),
          clock_trust: 0, len: 64, impl_id: 3,
          impl_build_tag: 'bizflow-mvp',
          config_hash: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
          biz_flow_id: flow.biz_flow_id, client_req_id: flow.client_req_id,
          amount_fen: flow.amount_fen, pay_type: flow.pay_type,
          flow_state: 'done', txn_result: 'ok', prev_hash: prev,
        };
        rec.hash = await recordHash(m, rec);
        out.push(rec);
        prev = rec.hash; seq++;
      }
      return out;
    }
  }

  global.Proto = {
    Client, FLAGS,
    sha256Hex, hmacHex, payloadDigest, recordHash, signInput, genesis,
    genNonce, genClientReqId,
    toHex, fromHex,
  };
})(window);