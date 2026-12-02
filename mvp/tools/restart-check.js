'use strict';
/*
 * tools/restart-check.js —— 跨进程重启持久化实验（第二轮新增）
 *
 * 做法（真的杀进程、真的重启，不是同一个进程里换个实例）：
 *   1. 用独立库 data/restart-check.db + 独立端口 8899 启动服务（子进程）
 *   2. 写入：下单 → 支付 → 广告曝光 3 条 + 点击 2 条 → 结算
 *   3. 记录快照：余额 / 库存 / 订单状态 / 账本链尾(seq+hash) / 账本条数 / 广告事件数 / 结算额
 *   4. taskkill 杀进程，确认端口已释放
 *   5. 用同一个库文件重新启动
 *   6. 重新读快照，逐项对照；再下一单并支付，验证新记录 seq 续着旧链尾、prev_hash 指向旧 hash
 *
 * 用法：node tools/restart-check.js
 * 日志：tools/restart-check.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 8899;
const DB = path.join(ROOT, 'data', 'restart-check.db');
const LOG = path.join(__dirname, 'restart-check.log');
const DEV = 'DEV-GAME';
const SECRET = 'sk-game-5e1c8b73a0';
const ACC = 'acc-player-1';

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

/* ---------------- HTTP（带 HMAC 签名） ---------------- */
function req(method, p, body) {
  return new Promise((resolve) => {
    const raw = method === 'POST' ? JSON.stringify(body || {}) : '';
    const ts = Math.floor(Date.now() / 1000);
    const nc = nonce();
    const basis = `${method}\n${p}\n${sha256Hex(raw)}\n${ts}\n${nc}`;
    const r = http.request({
      host: '127.0.0.1', port: PORT, path: p, method,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(raw),
        'x-device': DEV, 'x-ts': String(ts), 'x-nonce': nc, 'x-sign': hmacHex(SECRET, basis),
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
    r.on('error', (e) => resolve({ ok: false, status: 0, code: 'NET', msg: e.message }));
    if (raw) r.write(raw);
    r.end();
  });
}
const api = (m, p, b) => req(m, p, b);

/* ---------------- 子进程管理 ---------------- */
let child = null;
function start() {
  child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(PORT), BIZFLOW_DB: DB }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => { });
  child.stderr.on('data', () => { });
  return waitHealth(60);
}
async function waitHealth(tries) {
  for (let i = 0; i < tries; i++) {
    const r = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/health', method: 'GET' }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ ok: res.statusCode === 200, body: b }));
      });
      q.on('error', () => resolve({ ok: false }));
      q.end();
    });
    if (r.ok) return true;
    await sleep(200);
  }
  return false;
}
async function stop() {
  if (!child) return;
  try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (_) { }
  child = null;
  // 等端口真正释放
  for (let i = 0; i < 40; i++) {
    const alive = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/health', method: 'GET' }, (res) => { res.resume(); resolve(true); });
      q.on('error', () => resolve(false));
      q.end();
    });
    if (!alive) return true;
    await sleep(150);
  }
  return false;
}

/* ---------------- 快照 ---------------- */
async function snapshot(tag) {
  const acc = await api('GET', `/api/v1/account/${ACC}`);
  const cat = await api('GET', '/api/v1/catalog');
  const led = await api('GET', `/api/v1/ledger/${DEV}`);
  const ads = await api('GET', '/api/v1/ad/stats');
  const prod = (cat.data.products || []).find((p) => p.product_id === 'SKU-COFFEE');
  const last = (led.data.records || [])[(led.data.records || []).length - 1] || {};
  const s = {
    tag,
    balance: acc.data && acc.data.account ? acc.data.account.balance_fen : null,
    items: acc.data && acc.data.items ? acc.data.items.length : null,
    itemQty: acc.data && acc.data.items ? acc.data.items.reduce((n, x) => n + x.qty, 0) : null,
    coffeeStock: prod ? prod.stock : null,
    ledgerSeq: led.data ? led.data.anchor.seq : null,
    ledgerHash: led.data ? led.data.anchor.hash : null,
    ledgerRows: led.data ? led.data.records.length : null,
    adImp: ads.data ? ads.data.counts.impression : null,
    adClk: ads.data ? ads.data.counts.click : null,
    settle: ads.data && ads.data.settlements.length ? { slot: ads.data.settlements[0].slot_id, amount: ads.data.settlements[0].amount_fen } : null,
  };
  return s;
}

(async function main() {
  out('==================================================================');
  out(' 重启持久化实验（跨进程：写入 → 杀进程 → 重启 → 逐项对照）');
  out(` 库文件：${DB}`);
  out(` 端口  ：${PORT}   设备：${DEV}`);
  out('==================================================================');

  // 干净起点：删掉旧库（含 WAL 派生文件），让库由迁移重新建起来
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (_) { } }

  out('\n[第 1 段] 首次启动（空库，自动跑迁移 001→003）');
  if (!await start()) { out('  启动失败，终止'); process.exit(1); }
  const sch = await api('GET', '/api/v1/meta/schema');
  out(`  库文件已生成：${fs.existsSync(DB)}`);
  out(`  表数量：${Object.keys(sch.data.tables).length}；journal=${sch.data.journal}`);
  const mig = await api('GET', '/api/v1/meta/schema'); // schema 报告里含 schema_migrations 行数
  out(`  schema_migrations 行数：${mig.data.tables.schema_migrations ? mig.data.tables.schema_migrations.rows : '?'}`);

  out('\n[第 2 段] 写入业务数据（重启前的基线）');
  const o1 = await api('POST', '/api/v1/orders', {
    client_req_id: 'RS-BEFORE-1', account_id: ACC, product_id: 'SKU-COFFEE', qty: 2, pay_type: 'wx', operator: 'restart-check',
  });
  out(`  下单：${o1.code} ${o1.data ? o1.data.order.biz_flow_id : ''} 金额 ${o1.data ? o1.data.order.amount_fen : '?'} 分`);
  const p1 = await api('POST', `/api/v1/orders/${o1.data.order.biz_flow_id}/pay`, {});
  out(`  支付：${p1.code} 账本 seq=${p1.data && p1.data.ledger ? p1.data.ledger.seq : '?'}`);

  for (let i = 0; i < 3; i++) {
    await api('POST', '/api/v1/ad/events', { event_id: `RS-IMP-${i}`, client_req_id: `RS-IMP-REQ-${i}`, campaign_id: 'cmp-shop-cpc', kind: 'impression', player_id: 'p-restart' });
  }
  for (let i = 0; i < 2; i++) {
    await api('POST', '/api/v1/ad/events', { event_id: `RS-CLK-${i}`, client_req_id: `RS-CLK-REQ-${i}`, campaign_id: 'cmp-shop-cpc', kind: 'click', player_id: 'p-restart' });
  }
  const st = await api('POST', '/api/v1/ad/settle', { slot_id: 'slot-shop-inter' });
  out(`  广告结算：${st.code} ${st.data ? st.data.basis : ''}`);

  const before = await snapshot('重启前');
  out(`  快照：余额 ${before.balance} / 咖啡库存 ${before.coffeeStock} / 账本 seq=${before.ledgerSeq} hash=${String(before.ledgerHash).slice(0, 12)}… 共 ${before.ledgerRows} 条`);
  out(`        广告 曝光 ${before.adImp} 点击 ${before.adClk} 结算 ${before.settle ? before.settle.amount : '-'} 分`);

  out('\n[第 3 段] 杀掉服务进程（taskkill /F），确认端口释放');
  const killed = await stop();
  out(`  端口已释放：${killed}`);
  out(`  进程已退出：${child === null}`);
  out(`  库文件仍在：${fs.existsSync(DB)}（WAL 派生文件：${fs.existsSync(DB + '-wal')}）`);

  out('\n[第 4 段] 用同一个库文件重新启动');
  if (!await start()) { out('  重启失败，终止'); process.exit(1); }
  const sch2 = await api('GET', '/api/v1/meta/schema');
  out(`  迁移是否重复执行：schema_migrations 行数 ${sch2.data.tables.schema_migrations.rows}（应仍为 3）`);

  const after = await snapshot('重启后');
  out(`  快照：余额 ${after.balance} / 咖啡库存 ${after.coffeeStock} / 账本 seq=${after.ledgerSeq} hash=${String(after.ledgerHash).slice(0, 12)}… 共 ${after.ledgerRows} 条`);
  out(`        广告 曝光 ${after.adImp} 点击 ${after.adClk} 结算 ${after.settle ? after.settle.amount : '-'} 分`);

  out('\n[第 5 段] 逐项对照（重启前 vs 重启后）');
  check('P1', '账户余额一致', `${before.balance} 分`, `${after.balance} 分`, before.balance === after.balance && before.balance !== null);
  check('P2', '已发道具条数/件数一致', `${before.items} 条 / ${before.itemQty} 件`, `${after.items} 条 / ${after.itemQty} 件`, before.items === after.items && before.itemQty === after.itemQty);
  check('P3', '商品库存一致', `SKU-COFFEE ${before.coffeeStock}`, `SKU-COFFEE ${after.coffeeStock}`, before.coffeeStock === after.coffeeStock);
  check('P4', '账本链尾 seq 一致（未重置）', `seq=${before.ledgerSeq}`, `seq=${after.ledgerSeq}`, before.ledgerSeq === after.ledgerSeq);
  check('P5', '账本链尾 hash 一致', `hash=${String(before.ledgerHash).slice(0, 16)}…`, `hash=${String(after.ledgerHash).slice(0, 16)}…`, before.ledgerHash === after.ledgerHash);
  check('P6', '账本记录条数一致', `${before.ledgerRows} 条`, `${after.ledgerRows} 条`, before.ledgerRows === after.ledgerRows);
  check('P7', '广告曝光计数一致', `${before.adImp}`, `${after.adImp}`, before.adImp === after.adImp);
  check('P8', '广告点击计数一致', `${before.adClk}`, `${after.adClk}`, before.adClk === after.adClk);
  check('P9', '广告结算金额一致', `${before.settle ? before.settle.amount : '无'} 分`, `${after.settle ? after.settle.amount : '无'} 分`,
    JSON.stringify(before.settle) === JSON.stringify(after.settle) && before.settle !== null);

  out('\n[第 6 段] 重启后继续写：账本必须接着旧链尾，不能断链 / 不能重置 seq');
  const o2 = await api('POST', '/api/v1/orders', {
    client_req_id: 'RS-AFTER-1', account_id: ACC, product_id: 'SKU-BREAD', qty: 1, pay_type: 'wx', operator: 'restart-check',
  });
  const p2 = await api('POST', `/api/v1/orders/${o2.data.order.biz_flow_id}/pay`, {});
  const led2 = await api('GET', `/api/v1/ledger/${DEV}`);
  const recs = led2.data.records;
  const newRec = recs[recs.length - 1];
  const prevRec = recs[recs.length - 2];
  check('P10', '重启后新记录 seq = 旧链尾 + 1', `seq=${before.ledgerSeq + 1}`, `seq=${newRec.seq}`, newRec.seq === before.ledgerSeq + 1);
  check('P11', '重启后新记录 prev_hash 指向旧链尾 hash', `${String(before.ledgerHash).slice(0, 16)}…`, `${String(newRec.prev_hash).slice(0, 16)}…`,
    String(newRec.prev_hash).toLowerCase() === String(before.ledgerHash).toLowerCase());
  check('P12', '整条链审计仍完整（无缺口/无孤儿）', 'ok=true', `ok=${led2.data ? await audit() : '?'}`, await audit());
  check('P13', '账本条数 = 旧条数 + 1', `${before.ledgerRows + 1}`, `${recs.length}`, recs.length === before.ledgerRows + 1);
  check('P14', '新订单支付成功', 'OK', `${p2.code}`, p2.code === 'OK');
  check('P15', '重启后余额 = 旧余额 - 新单金额', `${before.balance - o2.data.order.amount_fen} 分`, `${(await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen} 分`,
    (await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen === before.balance - o2.data.order.amount_fen);

  async function audit() {
    // 链完整性由服务端算，这里用与 server.js 同构的规则在本地复核一遍
    const r = await api('GET', `/api/v1/ledger/${DEV}`);
    const sorted = r.data.records.slice().sort((a, b) => a.seq - b.seq);
    let expectSeq = 1;
    let prev = sha256Hex(DEV + 'genesis');
    let ok = true;
    for (const rec of sorted) {
      if (rec.seq !== expectSeq) ok = false;
      if (String(rec.prev_hash).toLowerCase() !== prev.toLowerCase()) ok = false;
      prev = rec.hash;
      expectSeq = rec.seq + 1;
    }
    return ok;
  }

  out('\n==================================================================');
  out(` 结果：PASS ${pass} / FAIL ${fail}`);
  out(' 口径：本实验使用独立库 data/restart-check.db 与独立端口 8899，');
  out('       与操作台默认库 data/bizflow.db 完全隔离，可重复运行（每次删库重建）。');
  out('==================================================================');

  await stop();
  fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8');
  out(`\n日志已写入：${LOG}`);
  process.exit(fail ? 1 : 0);
})();