'use strict';
/*
 * tools/game-cashier-check.js —— 游戏收银 M0 验收实验
 *
 * 验证三件事（对应方案 §12.1 的 M0 范围）：
 *   A. 接口级租户隔离：T2 设备看不到 / 改不了 T1 的商品、账户、订单、广告位
 *   B. 出口门户：开出口 → token → 门户页 → 门户内下单即时上链 → 关闭 → 失效
 *   C. 广告发布闸门：非 VIRTUAL 且无 compliance_ref 的活动拒绝计费
 *
 * 口径：只用 /api/v1 与 /portal/* 操作真实服务，不 mock；金额单位「分」。
 * 用法：node tools/game-cashier-check.js        日志：tools/game-cashier-check.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DB = path.join(ROOT, 'data', 'game-cashier-check.db');
const LOG = path.join(__dirname, 'game-cashier-check.log');
const PORT = 8895;

const SECRETS = {
  'DEV-A1': 'sk-a1-7f3c91d2e5',
  'DEV-B1': 'sk-b1-9d1a55e3c2',
  'DEV-GAME': 'sk-game-5e1c8b73a0',
};

const lines = [];
const out = (s) => { console.log(s); lines.push(s); };
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmacHex = (k, s) => crypto.createHmac('sha256', k).update(s, 'utf8').digest('hex');
const nonce = () => crypto.randomBytes(8).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      res.on('end', () => resolve({ status: res.statusCode, text: b }));
    });
    r.on('error', (e) => resolve({ status: 0, text: String(e && e.message) }));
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
  out(' 游戏收银 M0 验收：租户隔离 / 出口门户 / 广告闸门');
  out(` 库：${DB}   端口：${PORT}`);
  out('==================================================================');

  if (!(await start())) { out('服务没起来，终止'); stop(); process.exit(1); }

  /* ---------- A 租户隔离 ---------- */
  out('\n[A] 接口级租户隔离（T2 设备看不到 / 改不了 T1）');
  const catA = await req('DEV-A1', 'GET', '/api/v1/catalog');
  const catB = await req('DEV-B1', 'GET', '/api/v1/catalog');
  const idsA = (catA.data ? catA.data.products : []).map((p) => p.product_id);
  const idsB = (catB.data ? catB.data.products : []).map((p) => p.product_id);
  check('A1', 'T1 设备看得到自己的商品', '含 SKU-COFFEE', idsA.join(',') || '(空)', idsA.includes('SKU-COFFEE'));
  check('A2', 'T2 设备只看得到 T2 商品', '仅 SKU-SEAFOOD', idsB.join(',') || '(空)', idsB.length === 1 && idsB[0] === 'SKU-SEAFOOD');

  const crossBuy = await req('DEV-B1', 'POST', '/api/v1/orders', { client_req_id: 'B-CROSS-1', product_id: 'SKU-COFFEE', qty: 1, account_id: 'acc-b-player' });
  check('A3', 'T2 买 T1 商品被拒', 'PRODUCT_NOT_FOUND', crossBuy.code, crossBuy.code === 'PRODUCT_NOT_FOUND');

  const crossAcc = await req('DEV-B1', 'GET', '/api/v1/account/acc-player-1');
  check('A4', 'T2 读 T1 账户 404', 'HTTP 404 / ACCOUNT_NOT_FOUND',
    `HTTP ${crossAcc.status} / ${crossAcc.code}`, crossAcc.status === 404 && crossAcc.code === 'ACCOUNT_NOT_FOUND');

  const own = await req('DEV-B1', 'POST', '/api/v1/orders', { client_req_id: 'B-OWN-1', product_id: 'SKU-SEAFOOD', qty: 1, account_id: 'acc-b-player' });
  check('A5', 'T2 买自己的商品可以', 'OK', own.code, own.code === 'OK');

  const crossRead = await req('DEV-A1', 'GET', `/api/v1/orders/${own.data ? own.data.order.biz_flow_id : 'x'}`);
  check('A6', 'T1 读不到 T2 的订单', 'HTTP 404', `HTTP ${crossRead.status}`, crossRead.status === 404);

  const slotsB = await req('DEV-B1', 'GET', '/api/v1/ad/slots');
  const slotsBrows = slotsB.data ? slotsB.data.slots : [];
  check('A7', 'T2 只看到自己的广告位', '1 条且 tenant_id=T2',
    `${slotsBrows.length} 条：${slotsBrows.map((s) => s.slot_id + '/' + s.tenant_id).join(',')}`,
    slotsBrows.length === 1 && slotsBrows[0].tenant_id === 'T2');

  const stealSettle = await req('DEV-B1', 'POST', '/api/v1/ad/settle', { slot_id: 'slot-home-banner' });
  check('A8', 'T2 结算 T1 广告位被拒', 'NOT_FOUND', stealSettle.code, stealSettle.code === 'NOT_FOUND');

  /* ---------- B 出口门户 ---------- */
  out('\n[B] 出口门户（开出口 → 门户下单 → 关闭失效）');
  const mer = await req('DEV-GAME', 'GET', '/api/v1/merchants');
  const merList = mer.data ? mer.data.merchants : [];
  check('B1', '商户目录含铁匠铺', 'MER-BLACKSMITH', merList.map((m) => m.merchant_id).join(','),
    merList.some((m) => m.merchant_id === 'MER-BLACKSMITH'));

  const ex = await req('DEV-GAME', 'POST', '/api/v1/exits', {
    merchant_id: 'MER-BLACKSMITH', client_req_id: 'EX-REQ-1', player_id: 'acc-player-1',
    scene_id: 'scene-town-03', kind: 'shop', actions: ['order', 'invoice'], ttl_s: 300,
  });
  check('B2', '开出口 200 且带 token', 'OK + EX1.* token',
    `${ex.code} / ${ex.data ? String(ex.data.token).slice(0, 12) : '-'}`, ex.code === 'OK' && /^EX1\./.test(String(ex.data && ex.data.token)));

  const exitId = ex.data ? ex.data.exit.exit_id : 'x';
  const token = ex.data ? ex.data.token : '';
  const ex2 = await req('DEV-GAME', 'POST', '/api/v1/exits', { merchant_id: 'MER-BLACKSMITH', client_req_id: 'EX-REQ-1', player_id: 'acc-player-1' });
  check('B3', '同 client_req_id 不开第二个门', 'OK_IDEMPOTENT + 同 exit_id',
    `${ex2.code} / ${ex2.data ? ex2.data.exit.exit_id : '-'}`, ex2.code === 'OK_IDEMPOTENT' && ex2.data.exit.exit_id === exitId);

  const crossMer = await req('DEV-B1', 'POST', '/api/v1/exits', { merchant_id: 'MER-BLACKSMITH', client_req_id: 'EX-B-1', player_id: 'acc-b-player' });
  check('B4', 'T2 设备开 T1 商户的门被拒', 'MERCHANT_NOT_FOUND', crossMer.code, crossMer.code === 'MERCHANT_NOT_FOUND');

  const page = await portal('GET', `/portal/${token}`);
  check('B5', '门户页 200 且渲染店名', '含「铁匠铺」', `HTTP ${page.status}`, page.status === 200 && page.text.includes('铁匠铺'));

  const st = await req('DEV-GAME', 'GET', `/api/v1/exits/${exitId}`);
  check('B6', '首次打开后状态 OPENED', 'OPENED', st.data ? st.data.exit.status : '-', !!st.data && st.data.exit.status === 'OPENED');

  const b1 = JSON.parse((await portal('POST', `/portal/${token}/buy`, { client_req_id: 'EX-BUY-1', product_id: 'SKU-COFFEE', qty: 1 })).text);
  check('B7', '门户买 1 件成功并上链', 'ok + ledger.seq >= 1',
    `${b1.code} / seq=${b1.data && b1.data.ledger ? b1.data.ledger.seq : '-'}`, b1.ok === true && !!b1.data.ledger);

  const b2 = JSON.parse((await portal('POST', `/portal/${token}/buy`, { client_req_id: 'EX-BUY-2', product_id: 'SKU-BREAD', qty: 2 })).text);
  check('B8', '门户可多笔成交（第二笔）', 'ok', b2.code, b2.ok === true);

  const close = JSON.parse((await portal('POST', `/portal/${token}/close`, {})).text);
  const sum = (b1.data ? b1.data.order.amount_fen : 0) + (b2.data ? b2.data.order.amount_fen : 0);
  check('B9', '关闭 → COMPLETED 且金额=两单之和', `COMPLETED / ${sum} 分`,
    `${close.data && close.data.exit.status} / ${close.data && close.data.agg.total_fen} 分`,
    !!close.data && close.data.exit.status === 'COMPLETED' && close.data.agg.total_fen === sum);

  const b3 = JSON.parse((await portal('POST', `/portal/${token}/buy`, { client_req_id: 'EX-BUY-3', product_id: 'SKU-COFFEE', qty: 1 })).text);
  check('B10', '关闭后再买被拒', 'EXIT_CLOSED', b3.code, b3.code === 'EXIT_CLOSED');

  const deadPage = await portal('GET', `/portal/${token}`);
  check('B11', '再开门户显示已关闭', '含「已结算关闭」', `HTTP ${deadPage.status}`, deadPage.text.includes('已结算关闭'));

  const fakeToken = `EX1.${Buffer.from(JSON.stringify({ e: exitId, t: 'T2', m: 'MER-BLACKSMITH', p: 'acc-player-1', x: 9 }), 'utf8').toString('base64url')}.0000000000000000`;
  const tamper = await portal('GET', `/portal/${fakeToken}`);
  check('B12', '篡改 token 被拒', 'HTTP 404', `HTTP ${tamper.status}`, tamper.status === 404);

  const led = await req('DEV-GAME', 'GET', '/api/v1/ledger/DEV-GAME');
  const recs = led.data ? led.data.records : [];
  check('B13', '账本按成交笔数追加（2 条）且 seq 连续', '2 条 seq=1,2',
    `${recs.length} 条 seq=${recs.map((r) => r.seq).join(',')}`,
    recs.length === 2 && recs[0].seq === 1 && recs[1].seq === 2);

  /* ---------- C 广告闸门 ---------- */
  out('\n[C] 广告发布闸门（分级 + 凭证）');
  const gate = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'E-GATE-1', client_req_id: 'R-GATE-1', campaign_id: 'cmp-gate-demo', kind: 'impression' });
  check('C1', '无凭证的联盟活动拒绝计费', 'NOT_PUBLISHABLE', gate.code, gate.code === 'NOT_PUBLISHABLE');

  const pk = await req('DEV-A1', 'GET', '/api/v1/ad/publishable/cmp-gate-demo');
  check('C2', '闸门查询给出原因', 'publishable=false / COMPLIANCE_MISSING',
    `${pk.data && pk.data.publishable} / ${pk.data && pk.data.why}`,
    !!pk.data && pk.data.publishable === false && pk.data.why === 'COMPLIANCE_MISSING');

  const pkv = await req('DEV-A1', 'GET', '/api/v1/ad/publishable/cmp-banner-cpm');
  check('C3', 'VIRTUAL 活动可发布', 'publishable=true / VIRTUAL',
    `${pkv.data && pkv.data.publishable} / ${pkv.data && pkv.data.ad_class}`,
    !!pkv.data && pkv.data.publishable === true && pkv.data.ad_class === 'VIRTUAL');

  const okEv = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'E-OK-1', client_req_id: 'R-OK-1', campaign_id: 'cmp-banner-cpm', kind: 'impression' });
  check('C4', 'VIRTUAL 事件照常计费', 'OK', okEv.code, okEv.code === 'OK');

  const still = await req('DEV-A1', 'POST', '/api/v1/ad/events', { event_id: 'E-GATE-1', client_req_id: 'R-GATE-1', campaign_id: 'cmp-gate-demo', kind: 'impression' });
  const stats = await req('DEV-A1', 'GET', '/api/v1/ad/stats');
  check('C5', '被拒事件没有进统计', 'impression=1（只有那条 VIRTUAL）',
    `impression=${stats.data ? stats.data.counts.impression : '-'} / 重试仍 ${still.code}`,
    !!stats.data && stats.data.counts.impression === 1 && still.code === 'NOT_PUBLISHABLE');

  out('\n==================================================================');
  out(` 结果：PASS ${pass} / FAIL ${fail}`);
  out(` 口径：独立库 data/game-cashier-check.db + 独立端口 ${PORT}，每轮删库重建。`);
  out('==================================================================');
  fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8');
  out(`\n日志已写入：${LOG}`);
  stop();
  process.exit(fail ? 1 : 0);
})().catch((e) => { out('异常：' + (e && e.stack || e)); stop(); process.exit(1); });
