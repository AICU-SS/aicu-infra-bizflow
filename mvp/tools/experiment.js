'use strict';
/*
 * tools/experiment.js —— 自动化实验执行器（Node 端真 WebSocket 客户端，零依赖）
 *
 * 用法：
 *   node tools/experiment.js            # 默认连 127.0.0.1:8787
 *   node tools/experiment.js 8790       # 指定端口
 *
 * 它会按 12 个剧本，在「正确模式」与「缺陷复现模式」下各跑一遍，
 * 逐条打印 expected / actual / PASS|FAIL，并把结果同时写入
 *   tools/last-run.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.argv[2] || 8787);
const OUT = path.join(__dirname, 'last-run.log');
const lineBuf = [];
const out = (s) => { console.log(s); lineBuf.push(s); };

/* ---------------- 加密（与 server.js 同构） ---------------- */
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmacHex = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest('hex');
const genesis = (d) => sha256Hex(d + 'genesis');
const U8 = (n) => Buffer.from([n & 0xff]);
const U32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const U64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.trunc(n))); return b; };

function payloadDigest(recs) {
  return sha256Hex(recs.map((r) => [r.seq, r.biz_flow_id, r.client_req_id, r.amount_fen, r.pay_type, r.flow_state, r.txn_result, r.prev_hash, r.hash].join('~')).join(';'));
}
function signInput(mode, env, body) {
  if (mode.H03) return (env.biz_flow_id || '') + (env.client_req_id || '') + (env.device_id || '') + env.ts + (env.nonce || '');
  const digest = body && Array.isArray(body.records) ? payloadDigest(body.records) : '';
  const L = (s) => `${Buffer.byteLength(s, 'utf8')}:${s}`;
  return 'BFV2|' + [L(env.biz_flow_id || ''), L(env.client_req_id || ''), L(env.device_id || ''), L(String(env.ts)), L(env.nonce || ''), L(digest)].join('|');
}
function recordHash(mode, rec) {
  const hexField = (h, bytes) => {
    if (!h) return Buffer.alloc(bytes);
    if (!/^[0-9a-fA-F]+$/.test(h) || h.length % 2) { if (mode.H11) return Buffer.alloc(0); throw new Error('bad hex'); }
    return Buffer.from(h, 'hex');
  };
  const s = (v) => { const b = Buffer.from(String(v === undefined || v === null ? '' : v)); return mode.H11 ? b : Buffer.concat([U32(b.length), b]); };
  return sha256Hex(Buffer.concat([
    hexField(rec.prev_hash, 32), U8(rec.version), U32(rec.seq), U64(rec.ts_uptime_ms), U64(rec.ts_utc),
    U8(rec.clock_trust), U32(rec.len), U8(rec.impl_id), s(rec.impl_build_tag), hexField(rec.config_hash, 32),
    s(rec.biz_flow_id), s(rec.client_req_id), U64(rec.amount_fen), s(rec.pay_type), s(rec.flow_state), s(rec.txn_result),
  ]));
}

/* ---------------- 最小 WS 客户端 ---------------- */
function connect() {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/ws',
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (res, socket) => {
      const c = { socket, handlers: [], waiting: new Map(), state: null, closed: false, seq: 0 };
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          if (buf.length < 2) return;
          const b1 = buf[1];
          let len = b1 & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) return;
          const data = buf.slice(off, off + len).toString('utf8');
          buf = buf.slice(off + len);
          let m; try { m = JSON.parse(data); } catch (_) { continue; }
          c.handlers.forEach((h) => h(m));
          if (m.t === 'state' || m.t === 'welcome') c.state = m.state || c.state;
          if (m.t === 'ack' && c.waiting.has(m.req)) { const f = c.waiting.get(m.req); c.waiting.delete(m.req); f(m); }
        }
      });
      socket.on('close', () => { c.closed = true; });
      socket.on('error', () => { });
      c.sendRaw = (obj) => {
        const payload = Buffer.from(JSON.stringify(obj), 'utf8');
        const mask = crypto.randomBytes(4);
        let head;
        if (payload.length < 126) { head = Buffer.alloc(2); head[1] = 0x80 | payload.length; }
        else if (payload.length < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(payload.length, 2); }
        else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(payload.length), 2); }
        head[0] = 0x81;
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
        socket.write(Buffer.concat([head, mask, masked]));
      };
      c.raw = (raw) => { socket.write(rawFrame(Buffer.from(raw, 'utf8'))); };
      c.on = (fn) => c.handlers.push(fn);
      c.req = (obj, timeout) => new Promise((res) => {
        obj.req = 'h' + (++c.seq);
        const t = setTimeout(() => { c.waiting.delete(obj.req); res({ ok: false, code: 'TIMEOUT', msg: '无响应' }); }, timeout || 4000);
        c.waiting.set(obj.req, (m) => { clearTimeout(t); res(m); });
        c.sendRaw(obj);
      });
      c.close = () => { try { socket.destroy(); } catch (_) { } };
      resolve(c);
    });
    req.on('error', reject);
    req.end();
  });
}
function rawFrame(payload) {
  const mask = crypto.randomBytes(4);
  let head = Buffer.alloc(2);
  if (payload.length < 126) head[1] = 0x80 | payload.length;
  else { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(payload.length, 2); }
  head[0] = 0x81;
  const m = Buffer.from(payload);
  for (let i = 0; i < m.length; i++) m[i] ^= mask[i % 4];
  return Buffer.concat([head, mask, m]);
}

/* ---------------- 设备与签名 ---------------- */
const DEV = {
  'DEV-A1': 'sk-a1-7f3c91d2e5', 'DEV-A2': 'sk-a2-2b8e40c1f7',
  'DEV-B1': 'sk-b1-9d1a55e3c2', 'DEV-B2': 'sk-b2-4c7f02a9d8',
};
let MODE = {};
const nonce = () => crypto.randomBytes(8).toString('hex');
const rid = (p) => (p || 'r') + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(2).toString('hex');

function sign(deviceId, t, body, extra) {
  const e = Object.assign({ device_id: deviceId, ts: Math.floor(Date.now() / 1000), nonce: nonce() }, extra || {});
  if (t === 'ledger.ingest') { e.biz_flow_id = ''; e.client_req_id = ''; }
  else if (t === 'flow.init') { e.biz_flow_id = ''; e.client_req_id = body.client_req_id || ''; }
  else { e.biz_flow_id = body.biz_flow_id || ''; e.client_req_id = body.client_req_id || ''; }
  e.sign = hmacHex(DEV[deviceId] || '', signInput(MODE, e, body));
  return { t, env: e, body };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- HTTP 接入示例的客户端（与 demo 页同一套签名） ---------------- */
const DEV_GAME = 'sk-game-5e1c8b73a0';
function httpReq(method, p, rawBody, signBody) {
  return new Promise((resolve) => {
    const ts = Math.floor(Date.now() / 1000);
    const nc = nonce();
    const basis = MODE.H03
      ? `${method}\n${p}\n-\n${ts}\n${nc}`
      : `${method}\n${p}\n${sha256Hex(signBody === undefined ? rawBody : signBody)}\n${ts}\n${nc}`;
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(rawBody || ''),
        'x-device': 'DEV-GAME', 'x-ts': String(ts), 'x-nonce': nc, 'x-sign': hmacHex(DEV_GAME, basis),
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(b); } catch (_) { j = { ok: false, code: 'BAD_JSON', raw: b.slice(0, 120) }; }
        resolve(Object.assign({ status: res.statusCode }, j));
      });
    });
    req.on('error', (e) => resolve({ ok: false, status: 0, code: 'NET', msg: e.message }));
    if (rawBody) req.write(rawBody);
    req.end();
  });
}
const api = (method, p, body) => httpReq(method, p, body === undefined ? '' : JSON.stringify(body));
const apiRaw = (method, p, sendBody, signBody) => httpReq(method, p, sendBody, signBody);

/* ---------------- 断言 ---------------- */
let pass = 0, fail = 0;
function check(id, title, expect, actual, ok, extra) {
  const tag = ok ? 'PASS' : 'FAIL';
  if (ok) pass++; else fail++;
  out(`  [${tag}] ${id} ${title}`);
  out(`         expected: ${expect}`);
  out(`         actual  : ${actual}`);
  if (extra) out(`         note    : ${extra}`);
}
const N = (v) => (v === undefined || v === null ? 'undefined' : String(v));

/* ---------------- 主流程 ---------------- */
(async function main() {
  out('');
  out('================ BizFlow MVP 实验执行器 ================');
  out(`目标：127.0.0.1:${PORT}   时间：${new Date().toISOString()}`);
  out('');

  const A1 = await connect();
  const B1 = await connect();
  const X9 = await connect();
  await A1.req({ t: 'hello', device_id: 'DEV-A1' }, 4000);
  await B1.req({ t: 'hello', device_id: 'DEV-B1' }, 4000);
  await X9.req({ t: 'hello', device_id: 'DEV-X9' }, 4000);

  async function setMode(flags) {
    MODE = Object.assign({ H01: false, H02: false, H03: false, H04: false, H05: false, H06: false, H07: false, H09: false, H11: false }, flags);
    await A1.req({ t: 'mode.set', flags: MODE }, 4000);
    await wait(120);
  }
  const anyOn = () => Object.values(MODE).some(Boolean);

  async function runAll(label) {
    out('');
    out(`############################################################`);
    out(`#  ${label}   开关：${Object.entries(MODE).filter(([, v]) => v).map(([k]) => k).join(',') || '全部关闭'}`);
    out(`############################################################`);
    await A1.req({ t: 'lab.reset' }, 4000);
    await wait(200);

    /* ---- S1 正常步进 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s1'), amount_fen: 10000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data && init.data.biz_flow_id;
      await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 2 }));
      const done = await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 3 }));
      await wait(250);
      const fl = A1.state.flows.find((x) => x.biz_flow_id === f);
      check('S1', '开单→Paid→Done', 'step=3 且统计=10000 分',
        `step=${fl && fl.biz_step} 统计=${(A1.state.stats[0] || {}).amount_fen}`,
        fl && fl.biz_step === 3 && (A1.state.stats[0] || {}).amount_fen === 10000);
    }

    /* ---- S2 跳步拦截 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s2'), amount_fen: 5000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const r = await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 3 }));
      check('S2', 'Pending 直接跳到 Done', 'STEP_INVALID', r.code, r.code === 'STEP_INVALID');
      const ab = await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 9 }));
      check('S2b', '任意态可置异常', 'OK 且 step=9', `${ab.code} step=${ab.data && ab.data.step}`, ab.ok && ab.data.step === 9);
    }

    /* ---- S3 乱序：先 Done 后 Paid ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s3'), amount_fen: 7000, pay_type: 'alipay', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const first = await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 3 }));
      const second = await A1.req(sign('DEV-A1', 'flow.step', { biz_flow_id: f, to_step: 2 }));
      const fl = A1.state.flows.find((x) => x.biz_flow_id === f);
      check('S3', '乱序投递：Done 先到、Paid 后到', 'Done 被拒 STEP_INVALID，Paid 成功，最终 step=2',
        `first=${first.code} second=${second.code} step=${fl && fl.biz_step}`,
        first.code === 'STEP_INVALID' && second.code === 'OK' && fl.biz_step === 2);
    }

    /* ---- S4 重复投递（同 nonce） ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s4'), amount_fen: 3000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const env = sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c4'), data: {} });
      const r1 = await A1.req(env);
      const r2 = await A1.req(env); // 同一信封原样再发一次
      await wait(300);
      const ins = A1.state.insurance.find((x) => x.biz_flow_id === f);
      check('S4', '同一 confirm 重放（同 nonce）', anyOn() ? '第二次 OK_NOOP 且投保被重复（H06）' : '第二次 REPLAY_NONCE',
        `r1=${r1.code} r2=${r2.code} 投保次数=${ins ? ins.count : 0}`,
        anyOn() ? (r2.code === 'OK_NOOP' || r2.code === 'REPLAY_NONCE') : r2.code === 'REPLAY_NONCE');
      if (anyOn()) check('S4b', 'H06 保险幂等守卫失效的后果', '投保次数 > 1', `投保次数=${ins ? ins.count : 0}`, (ins ? ins.count : 0) > 1);
    }

    /* ---- S5 空 nonce ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s5'), amount_fen: 2000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const env = sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c5'), data: {} }, { nonce: '' });
      const r1 = await A1.req(env);
      const r2 = await A1.req(env);
      check('S5', '空 nonce 信封重放', '正确：BAD_REQUEST；缺陷：被放行（第二条 OK_NOOP）',
        `r1=${r1.code} r2=${r2.code}`,
        anyOn() ? (r1.code === 'OK' || r1.code === 'OK_NOOP') : r1.code === 'BAD_REQUEST');
    }

    /* ---- S6 未注册设备 ---- */
    {
      const rec = await mkRecord('DEV-X9', 'BF-X9-1', 4000);
      const env = { device_id: 'DEV-X9', ts: Math.floor(Date.now() / 1000), nonce: nonce(), sign: '' };
      const r = await X9.req({ t: 'ledger.ingest', env, body: { device_id: 'DEV-X9', records: [rec] } });
      check('S6', '未注册设备上送见证', '正确：UNKNOWN_DEVICE；缺陷：接受',
        `code=${r.code}`, anyOn() ? r.ok : r.code === 'UNKNOWN_DEVICE');
    }

    /* ---- S7 跨设备读举证 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s7'), amount_fen: 6000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      await A1.req(sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c7'), data: {} }));
      const aRec = await mkRecord('DEV-A1', f, 6000);
      await A1.req({ t: 'ledger.ingest', env: signedEnv('DEV-A1', 'ledger.ingest', { device_id: 'DEV-A1', records: [aRec] }), body: { device_id: 'DEV-A1', records: [aRec] } });
      await wait(150);
      // B1 用自己的签名去查 A1 的记录
      const r = await B1.req(sign('DEV-B1', 'reconcile.query', { device_id: 'DEV-A1', biz_flow_id: f }));
      check('S7', 'B1 查 A1 的举证 proof', '正确：DEVICE_MISMATCH；缺陷：拿到 proof',
        `code=${r.code} verdict=${r.data && r.data.verdict}`, anyOn() ? (r.ok && r.data && r.data.proof) : r.code === 'DEVICE_MISMATCH');
    }

    /* ---- S8 跨设备推进 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s8'), amount_fen: 8000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const r = await B1.req(sign('DEV-B1', 'msg.confirm', { device_id: 'DEV-B1', biz_flow_id: f, client_req_id: rid('c8'), data: {} }));
      const fl = A1.state.flows.find((x) => x.biz_flow_id === f);
      check('S8', 'B1 推进 A1 的流水', '正确：DEVICE_MISMATCH 且 step 保持 1；缺陷：被推进到 3',
        `code=${r.code} step=${fl && fl.biz_step}`,
        anyOn() ? (r.ok && fl.biz_step === 3) : (r.code === 'DEVICE_MISMATCH' && fl.biz_step === 1));
    }

    /* ---- S9 载荷篡改 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s9'), amount_fen: 9000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      await A1.req(sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c9'), data: {} }));
      await wait(250);
      const anchor = A1.state.ledger['DEV-A1'] ? A1.state.ledger['DEV-A1'].anchor : { hash: '', seq: 0 };
      const good = await mkRecord('DEV-A1', f, 9000, anchor);
      // 用合法载荷签名，然后替换成伪造载荷再发（中间人语义）
      const env = signedEnv('DEV-A1', 'ledger.ingest', { device_id: 'DEV-A1', records: [good] });
      const forged = Object.assign({}, good, { biz_flow_id: 'BF-FORGED-1', amount_fen: 999999 });
      forged.hash = recordHash(MODE, forged);
      const r = await A1.req({ t: 'ledger.ingest', env, body: { device_id: 'DEV-A1', records: [forged] } });
      const hasForged = ((A1.state.ledger['DEV-A1'] || {}).records || []).some((x) => x.biz_flow_id === 'BF-FORGED-1');
      check('S9', '合法签名 + 被替换的载荷', '正确：UNAUTHORIZED；缺陷：接受并落链',
        `code=${r.code} 链上出现伪造记录=${hasForged}`,
        anyOn() ? (r.ok && hasForged) : r.code === 'UNAUTHORIZED');
    }

    /* ---- S10 并发完成 → 统计双计 ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s10'), amount_fen: 20000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const e1 = sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c10a'), data: {} });
      const e2 = sign('DEV-A1', 'msg.confirm', { device_id: 'DEV-A1', biz_flow_id: f, client_req_id: rid('c10b'), data: {} });
      const p1 = A1.req(e1); const p2 = A1.req(e2);
      const [r1, r2] = await Promise.all([p1, p2]);
      await wait(400);
      const st = A1.state.stats.find((x) => x.tenant_id === 'T1');
      const total = A1.state.flows.filter((x) => x.tenant_id === 'T1' && x.biz_step === 3).reduce((a, b) => a + b.amount_fen, 0);
      const dup = st && st.amount_fen > total;
      check('S10', '同一笔并发两次完成', '正确：统计 == 已完成金额合计；缺陷：统计被双计',
        `统计=${st && st.amount_fen} 应为=${total} 双计=${dup}`, anyOn() ? dup : (st.amount_fen === total));
    }

    /* ---- S11 并发摄入 ---- */
    {
      const r = await A1.req({ t: 'ledger.racing_ingest', body: { device_id: 'DEV-A2', count: 2 } });
      const audit = (A1.state.ledger['DEV-A2'] || {}).audit || {};
      check('S11', '两条记录抢同一 seq/prev', '正确：只接受 1 条且审计通过；缺陷：都接受且出现断裂',
        `accepted=${r.data && r.data.results.filter((x) => x.ok).length}/${r.data ? r.data.results.length : '?'} `
        + `codes=${r.data ? r.data.results.map((x) => (x.code || '') + ':' + (x.msg || '')).join(' | ').slice(0, 160) : '?'} audit.ok=${audit.ok}`,
        anyOn() ? (!audit.ok) : (r.data.results.filter((x) => x.ok).length === 1 && audit.ok));
    }

    /* ---- S12 哈希碰撞 ---- */
    {
      const r = await A1.req({ t: 'hash.lab', body: { a: { biz_flow_id: 'AB', client_req_id: 'C' }, b: { biz_flow_id: 'A', client_req_id: 'BC' } } });
      check('S12', '(AB,C) vs (A,BC) 记录哈希', '正确：不同；缺陷：相同（碰撞）',
        `${r.data.a && r.data.a.slice(0, 16)}… / ${r.data.b && r.data.b.slice(0, 16)}… collide=${r.data.collide}`,
        anyOn() ? r.data.collide : !r.data.collide);
    }

    /* ---- S13 租户边界（不在开关内，恒定生效） ---- */
    {
      const init = await A1.req(sign('DEV-A1', 'flow.init', { client_req_id: rid('s13'), amount_fen: 1000, pay_type: 'wx', operator: 'op-a' }));
      const f = init.data.biz_flow_id;
      const r = await B1.req({ t: 'flow.query', body: { biz_flow_id: f } });
      check('S13', 'T2 的设备查询 T1 的流水（用户面）', 'FORBIDDEN_TENANT（与开关无关）', `code=${r.code}`, r.code === 'FORBIDDEN_TENANT');
    }

    /* ================= 第二轮新增：交易域 / 广告域 / 账平（走真实 HTTP 接口） ================= */
    if (!anyOn()) {
      /* ---- S14 商城下单：同一事务扣库存，余额不动 ---- */
      let orderId = null;
      {
        const r = await api('POST', '/api/v1/orders', { client_req_id: rid('t14'), product_id: 'SKU-COFFEE', qty: 2, account_id: 'acc-player-1' });
        orderId = r.data && r.data.order && r.data.order.biz_flow_id;
        const cat = await api('GET', '/api/v1/catalog');
        const p = (cat.data.products || []).find((x) => x.product_id === 'SKU-COFFEE');
        const acc = await api('GET', '/api/v1/account/acc-player-1');
        check('S14', '商城下单（库存同事务扣减，余额不动）',
          '返回订单 pending、金额 2400 分、库存 50→48、余额仍 20000',
          `code=${r.code} order=${orderId ? orderId.slice(-6) : '-'} 金额=${r.data && r.data.order && r.data.order.amount_fen} 库存=${p && p.stock} 余额=${acc.data && acc.data.account.balance_fen}`,
          r.ok && r.data.order.biz_step === 1 && r.data.order.amount_fen === 2400 && p.stock === 48 && acc.data.account.balance_fen === 20000);
      }

      /* ---- S15 支付结算：扣余额 + 发道具 + 状态 + 账本，同一事务 ---- */
      {
        const r = await api('POST', `/api/v1/orders/${orderId}/pay`, {});
        const acc = await api('GET', '/api/v1/account/acc-player-1');
        const led = await api('GET', '/api/v1/ledger/DEV-GAME');
        const rec = (led.data.records || []).slice(-1)[0] || {};
        check('S15', '支付结算（扣款+发道具+done+账本同一事务）',
          'step=3、余额 20000→17600、道具 +1、账本 seq=1 且 txn_result=ok',
          `step=${r.data && r.data.order && r.data.order.biz_step} 余额=${acc.data.account.balance_fen} 道具=${(acc.data.items || []).length} 账本seq=${rec.seq} 结果=${rec.txn_result}`,
          r.ok && r.data.order.biz_step === 3 && acc.data.account.balance_fen === 17600
          && (acc.data.items || []).length === 1 && rec.seq === 1 && rec.txn_result === 'ok');
      }

      /* ---- S16 幂等：同一 client_req_id 重复下单不重复扣库存 ---- */
      {
        const first = await api('POST', '/api/v1/orders', { client_req_id: rid('t16'), product_id: 'SKU-COFFEE', qty: 1, account_id: 'acc-player-1' });
        const again = await api('POST', '/api/v1/orders', { client_req_id: first.data.order.client_req_id, product_id: 'SKU-COFFEE', qty: 1, account_id: 'acc-player-1' });
        const cat = await api('GET', '/api/v1/catalog');
        const p = (cat.data.products || []).find((x) => x.product_id === 'SKU-COFFEE');
        check('S16', '重复下单幂等（UNIQUE(device_id, client_req_id)）',
          '第二次 OK_IDEMPOTENT、同一个 biz_flow_id、库存只扣一次（50→48→47）',
          `code=${again.code} 同单=${first.data.order.biz_flow_id === (again.data && again.data.order.biz_flow_id)} 库存=${p.stock}`,
          again.code === 'OK_IDEMPOTENT' && first.data.order.biz_flow_id === again.data.order.biz_flow_id && p.stock === 47);
      }

      /* ---- S17 并发下单不超卖（库存 2，同时来 6 单） ---- */
      {
        const mk = (i) => api('POST', '/api/v1/orders', { client_req_id: rid('t17' + i), product_id: 'SKU-DOUBLE', qty: 1, account_id: 'acc-player-1' });
        const rs = await Promise.all([0, 1, 2, 3, 4, 5].map(mk));
        const okN = rs.filter((x) => x.ok).length;
        const oosN = rs.filter((x) => x.code === 'OUT_OF_STOCK').length;
        const cat = await api('GET', '/api/v1/catalog');
        const p = (cat.data.products || []).find((x) => x.product_id === 'SKU-DOUBLE');
        check('S17', '并发下单不超卖（条件 UPDATE，库存 2 抢 6 单）',
          '成功 2 单、其余 4 单 OUT_OF_STOCK、库存归零且不为负',
          `成功=${okN} 缺货=${oosN} 库存=${p.stock}`,
          okN === 2 && oosN === 4 && p.stock === 0);
      }

      /* ---- S18 账平：余额 + 已支付金额 == 初始余额 ---- */
      {
        const acc = await api('GET', '/api/v1/account/acc-player-1');
        const led = await api('GET', '/api/v1/ledger/DEV-GAME');
        const paidSum = (led.data.records || []).filter((x) => x.txn_result === 'ok').reduce((a, b) => a + b.amount_fen, 0);
        const bal = acc.data.account.balance_fen;
        check('S18', '账平恒等式：余额 + 已结算金额 == 初始余额',
          '17600 + 2400 = 20000',
          `${bal} + ${paidSum} = ${bal + paidSum}`,
          bal + paidSum === 20000);
      }

      /* ---- S19 退款：回补余额与库存 + 订单置异常 + 账本追加 ---- */
      {
        const r = await api('POST', `/api/v1/orders/${orderId}/refund`, { client_req_id: rid('t19'), reason: '测试退款' });
        const acc = await api('GET', '/api/v1/account/acc-player-1');
        const cat = await api('GET', '/api/v1/catalog');
        const p = (cat.data.products || []).find((x) => x.product_id === 'SKU-COFFEE');
        const led = await api('GET', '/api/v1/ledger/DEV-GAME');
        const rec = (led.data.records || []).slice(-1)[0] || {};
        check('S19', '退款（回补余额/库存 + 订单异常 + 账本追加，同一事务）',
          '余额回到 20000、库存 47→49、订单 step=9、账本 seq=2 且 txn_result=refunded',
          `余额=${acc.data.account.balance_fen} 库存=${p.stock} step=${r.data && r.data.order && r.data.order.biz_step} 账本seq=${rec.seq} 结果=${rec.txn_result}`,
          r.ok && acc.data.account.balance_fen === 20000 && p.stock === 49
          && r.data.order.biz_step === 9 && rec.seq === 2 && rec.txn_result === 'refunded');
      }

      /* ---- S20 广告计费可手算：CPM 40 曝光 × 800/1000 = 32 分；CPC 10 点击 × 50 = 500 分 ---- */
      {
        for (let i = 0; i < 40; i++) {
          await api('POST', '/api/v1/ad/events', { event_id: rid('imp' + i), client_req_id: rid('impc' + i), campaign_id: 'cmp-banner-cpm', kind: 'impression', player_id: 'p1' });
        }
        for (let i = 0; i < 10; i++) {
          await api('POST', '/api/v1/ad/events', { event_id: rid('clk' + i), client_req_id: rid('clkc' + i), campaign_id: 'cmp-shop-cpc', kind: 'click', player_id: 'p1' });
        }
        const s1 = await api('POST', '/api/v1/ad/settle', { slot_id: 'slot-home-banner' });
        const s2 = await api('POST', '/api/v1/ad/settle', { slot_id: 'slot-shop-inter' });
        check('S20', '广告结算可手算（CPM / CPC）',
          'CPM：40×800÷1000=32 分；CPC：10×50=500 分',
          `CPM=${s1.data.amount_fen} 分（曝光 ${s1.data.impressions}） / CPC=${s2.data.amount_fen} 分（点击 ${s2.data.clicks}）`,
          s1.data.amount_fen === 32 && s2.data.amount_fen === 500 && s1.data.impressions === 40 && s2.data.clicks === 10);
      }

      /* ---- S21 同一广告事件重复上报不重复计费 ---- */
      {
        const ev = { event_id: rid('dup'), client_req_id: rid('dupc'), campaign_id: 'cmp-shop-cpc', kind: 'click', player_id: 'p1' };
        const a = await api('POST', '/api/v1/ad/events', ev);
        const b = await api('POST', '/api/v1/ad/events', ev);
        const c = await api('POST', '/api/v1/ad/events', ev);
        const st = await api('GET', '/api/v1/ad/stats');
        const s2 = await api('POST', '/api/v1/ad/settle', { slot_id: 'slot-shop-inter' });
        check('S21', '广告事件重复上报不重复计费（幂等键唯一）',
          '第 2/3 次 DUPLICATE_EVENT，点击仍 10+1=11，结算 550 分',
          `code=${b.code}/${c.code} 点击=${st.data.counts.click} 结算=${s2.data.amount_fen} 分`,
          b.code === 'DUPLICATE_EVENT' && c.code === 'DUPLICATE_EVENT' && st.data.counts.click === 11 && s2.data.amount_fen === 550);
      }
    }

    /* ---- S22 签名域是否覆盖载荷（H03）：改包体重放 ---- */
    {
      const tag = rid('t22');
      const good = JSON.stringify({ client_req_id: tag, product_id: 'SKU-BREAD', qty: 1, account_id: 'acc-player-1' });
      const bad = JSON.stringify({ client_req_id: tag, product_id: 'SKU-BREAD', qty: 9, account_id: 'acc-player-1' });
      const r = await apiRaw('POST', '/api/v1/orders', bad, good);
      check('S22', 'HTTP 载荷被篡改（签名域是否覆盖 payload）',
        '正确：UNAUTHORIZED；缺陷：被接受并建单（qty=9）',
        `code=${r.code} qty=${r.data && r.data.order && r.data.order.qty}`,
        anyOn() ? (r.ok && r.data.order.qty === 9) : (r.code === 'UNAUTHORIZED'));
    }
  }

  async function mkRecord(deviceId, bizFlowId, amount, anchorOverride) {
    const anchor = anchorOverride || ((A1.state.ledger[deviceId] || {}).anchor) || { hash: '', seq: 0 };
    const base = anchor.hash ? anchor : { hash: awaitPromise(genesis(deviceId)), seq: 0 };
    const rec = {
      version: 1, seq: (base.seq || 0) + 1,
      ts_uptime_ms: Date.now() % 100000, ts_utc: Math.floor(Date.now() / 1000),
      clock_trust: 0, len: 64, impl_id: 3, impl_build_tag: 'bizflow-mvp',
      config_hash: 'a1b2c3d4e5f60718a1b2c3d4e5f60718',
      biz_flow_id: bizFlowId, client_req_id: 'r-1', amount_fen: amount, pay_type: 'wx',
      flow_state: 'done', txn_result: 'ok', prev_hash: base.hash || awaitPromise(genesis(deviceId)),
    };
    rec.hash = recordHash(MODE, rec);
    return rec;
  }
  function awaitPromise(v) { return v; }
  function signedEnv(deviceId, t, body) {
    const e = { device_id: deviceId, ts: Math.floor(Date.now() / 1000), nonce: nonce(), sign: '', biz_flow_id: '', client_req_id: '' };
    e.sign = hmacHex(DEV[deviceId], signInput(MODE, e, body));
    return e;
  }

  await setMode({});
  await runAll('正确模式（全部开关关闭）');

  await setMode({ H01: true, H02: true, H03: true, H04: true, H05: true, H06: true, H07: true, H09: true, H11: true });
  await runAll('缺陷复现模式（H01 H02 H03 H04 H05 H06 H07 H09 H11 全开）');

  out('');
  out('=========================================================');
  out(`  结果：PASS ${pass} / FAIL ${fail}`);
  out('=========================================================');
  out('');
  fs.writeFileSync(OUT, lineBuf.join('\n') + '\n', 'utf8');
  out(`日志已写入：${OUT}`);
  A1.close(); B1.close(); X9.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('执行器异常：', e); process.exit(2); });