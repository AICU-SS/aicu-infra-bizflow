'use strict';
/*
 * tools/concurrency-check.js —— 跨进程并发正确性实验（第二轮新增）
 *
 * 为什么用两个进程：如果只起一个 node 进程，并发正确性可能被「Node 单线程 + 事件循环」掩盖。
 * 这里同时起两个独立进程（不同端口、同一个 SQLite 文件），两者之间没有共享内存，
 * 只能靠数据库的条件 UPDATE / 唯一索引 / BEGIN IMMEDIATE 串行化 —— 这才验证到库层。
 *
 * 三组断言：
 *   C1 不超卖      ：SKU-DOUBLE 库存 2，8 个并发单（跨两个进程）→ 恰好 2 成功、6 售罄、库存 0
 *   C2 幂等不双扣  ：同一 client_req_id 6 次并发投递 → 只有 1 张单、库存只扣 1 次
 *   C3 账必须平    ：N 笔并发「下单+支付」→ 余额 + 已结算金额 = 初始余额，账本链审计通过
 *   C4 同一笔并发支付：同一张单 4 次并发支付 → 只扣一次钱（OK + OK_NOOP 混合）
 *
 * 用法：node tools/concurrency-check.js
 * 日志：tools/concurrency-check.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DB = path.join(ROOT, 'data', 'concurrency-check.db');
const LOG = path.join(__dirname, 'concurrency-check.log');
const DEV = 'DEV-GAME';
const SECRET = 'sk-game-5e1c8b73a0';
const ACC = 'acc-player-1';
const PORTS = [8897, 8898];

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

function req(port, method, p, body) {
  return new Promise((resolve) => {
    const raw = method === 'POST' ? JSON.stringify(body || {}) : '';
    const ts = Math.floor(Date.now() / 1000);
    const nc = nonce();
    const basis = `${method}\n${p}\n${sha256Hex(raw)}\n${ts}\n${nc}`;
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(raw),
        'x-device': DEV, 'x-ts': String(ts), 'x-nonce': nc, 'x-sign': hmacHex(SECRET, basis),
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(b); } catch (_) { j = { ok: false, code: 'BAD_JSON', raw: b.slice(0, 100) }; }
        resolve(Object.assign({ status: res.statusCode }, j));
      });
    });
    r.on('error', (e) => resolve({ ok: false, status: 0, code: 'NET', msg: e.message }));
    if (raw) r.write(raw);
    r.end();
  });
}
// 轮流打到两个进程
let rr = 0;
const pick = () => PORTS[(rr++) % PORTS.length];
const api = (method, p, body) => req(pick(), method, p, body);

const children = [];
function startAll() {
  for (const port of PORTS) {
    const c = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: Object.assign({}, process.env, { PORT: String(port), BIZFLOW_DB: DB }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    c.stdout.on('data', () => { });
    c.stderr.on('data', () => { });
    children.push({ port, child: c });
  }
  return Promise.all(PORTS.map((p) => waitHealth(p)));
}
async function waitHealth(port) {
  for (let i = 0; i < 80; i++) {
    const ok = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port, path: '/api/v1/health', method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      q.on('error', () => resolve(false));
      q.end();
    });
    if (ok) return true;
    await sleep(200);
  }
  return false;
}
function stopAll() {
  for (const { child } of children) {
    try { execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' }); } catch (_) { }
  }
}

(async function main() {
  out('==================================================================');
  out(' 跨进程并发正确性实验（两个 node 进程 + 同一个 SQLite 文件）');
  out(` 库文件：${DB}`);
  out(` 端口  ：${PORTS.join(' 与 ')}（同一库文件，无共享内存）`);
  out('==================================================================');

  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (_) { } }
  const okStart = await startAll();
  if (!okStart.some(Boolean)) { out('  启动失败，终止'); stopAll(); process.exit(1); }
  out(`  两个进程都就绪：${okStart.every(Boolean)}`);

  const initAcc = await api('GET', `/api/v1/account/${ACC}`);
  const initBalance = initAcc.data.account.balance_fen;
  const cat0 = await api('GET', '/api/v1/catalog');
  out(`  初始：余额 ${initBalance} 分；SKU-DOUBLE 库存 ${(cat0.data.products.find((p) => p.product_id === 'SKU-DOUBLE') || {}).stock}`);

  /* ---------------- C1 不超卖 ---------------- */
  out('\n[C1] 超卖测试：SKU-DOUBLE 库存 2，8 个并发单跨两个进程');
  const c1req = [];
  for (let i = 0; i < 8; i++) {
    c1req.push(api('POST', '/api/v1/orders', {
      client_req_id: `CC1-${i}`, account_id: ACC, product_id: 'SKU-DOUBLE', qty: 1, pay_type: 'wx', operator: 'cc',
    }));
  }
  const c1 = await Promise.all(c1req);
  const c1ok = c1.filter((r) => r.ok && r.code === 'OK');
  const c1oos = c1.filter((r) => r.code === 'OUT_OF_STOCK');
  const c1other = c1.filter((r) => !(r.ok && r.code === 'OK') && r.code !== 'OUT_OF_STOCK');
  const cat1 = await api('GET', '/api/v1/catalog');
  const stock1 = cat1.data.products.find((p) => p.product_id === 'SKU-DOUBLE').stock;
  out(`  成功 ${c1ok.length} / 售罄 ${c1oos.length} / 其它 ${c1other.length}${c1other.length ? '：' + c1other.map((r) => r.code).join(',') : ''}`);
  check('C1a', '并发下单成功数 = 库存数（2）', '2 成功', `${c1ok.length} 成功`, c1ok.length === 2);
  check('C1b', '其余全部明确 OUT_OF_STOCK（不是静默失败）', '6 次 OUT_OF_STOCK', `${c1oos.length} 次 OUT_OF_STOCK`, c1oos.length === 6 && c1other.length === 0);
  check('C1c', '库存落到 0，没有被扣成负数', 'stock=0', `stock=${stock1}`, stock1 === 0);
  check('C1d', '库存不会负：成功单数量之和 = 初始库存', '成交 2 件', `成交 ${c1ok.reduce((n, r) => n + r.data.order.qty, 0)} 件`,
    c1ok.reduce((n, r) => n + r.data.order.qty, 0) === 2);

  /* ---------------- C2 幂等（并发同一 client_req_id） ---------------- */
  out('\n[C2] 幂等测试：同一 client_req_id 6 次并发投递（跨两个进程）');
  const dupBody = { client_req_id: 'CC2-SAME', account_id: ACC, product_id: 'SKU-COFFEE', qty: 3, pay_type: 'wx', operator: 'cc' };
  const c2 = await Promise.all(Array.from({ length: 6 }, () => api('POST', '/api/v1/orders', dupBody)));
  const c2ids = Array.from(new Set(c2.filter((r) => r.data && r.data.order).map((r) => r.data.order.biz_flow_id)));
  const cat2 = await api('GET', '/api/v1/catalog');
  const stock2 = cat2.data.products.find((p) => p.product_id === 'SKU-COFFEE').stock;
  const codes2 = c2.map((r) => r.code);
  out(`  返回码：${codes2.join(',')}`);
  check('C2a', '6 次投递只产生 1 个 biz_flow_id', '1 个', `${c2ids.length} 个`, c2ids.length === 1);
  check('C2b', '库存只扣一次（50 → 47，扣 3）', 'stock=47', `stock=${stock2}`, stock2 === 47);
  check('C2c', '所有返回都是 OK / OK_IDEMPOTENT', '集合 ⊆ {OK, OK_IDEMPOTENT}',
    codes2.filter((c) => c !== 'OK' && c !== 'OK_IDEMPOTENT').length === 0 ? '全部符合' : codes2.join(','),
    codes2.every((c) => c === 'OK' || c === 'OK_IDEMPOTENT'));

  /* ---------------- C3 账平（并发下单 + 支付） ---------------- */
  out('\n[C3] 账平测试：5 笔并发「下单 + 支付」（SKU-COFFEE ×1，1200 分/笔）');
  const balBefore = (await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen;
  const jobs = [];
  for (let i = 0; i < 5; i++) {
    jobs.push((async () => {
      const o = await api('POST', '/api/v1/orders', {
        client_req_id: `CC3-${i}`, account_id: ACC, product_id: 'SKU-COFFEE', qty: 1, pay_type: 'wx', operator: 'cc',
      });
      if (!o.ok) return { stage: 'order', code: o.code };
      let attempts = 0;
      for (; attempts < 5; attempts++) {
        const p = await api('POST', `/api/v1/orders/${o.data.order.biz_flow_id}/pay`, {});
        if (p.ok) return { stage: 'paid', code: p.code, amount: o.data.order.amount_fen, retries: attempts };
        if (p.code === 'OK_NOOP') return { stage: 'paid', code: p.code, amount: 0, retries: attempts };
        if (p.code !== 'ANCHOR_CONFLICT' && p.code !== 'STEP_CONFLICT') return { stage: 'pay', code: p.code, retries: attempts };
      }
      return { stage: 'pay_failed', code: 'RETRIES_EXHAUSTED', retries: attempts };
    })());
  }
  const c3 = await Promise.all(jobs);
  const paid = c3.filter((r) => r.stage === 'paid');
  const retried = c3.filter((r) => r.retries > 0);
  out(`  结果：${c3.map((r) => r.stage + ':' + r.code + (r.retries ? '(重试' + r.retries + '次)' : '')).join('  ')}`);
  const balAfter = (await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen;
  const settled = paid.reduce((n, r) => n + (r.amount || 0), 0);
  check('C3a', '所有下单+支付最终成功', '5 笔全部 paid', `${paid.length} 笔 paid`,
    paid.length === c3.length);
  check('C3b', '余额 + 已结算金额 = 支付前余额', `${balBefore}`, `${balAfter} + ${settled} = ${balAfter + settled}`,
    balAfter + settled === balBefore);
  check('C3c', '余额精确等于 支付前余额 - 5×1200', `${balBefore - 6000} 分`, `${balAfter} 分`, balAfter === balBefore - 6000);
  if (retried.length) out(`  观测：${retried.length} 笔支付遇到锚点/状态冲突后重试（数据库层串行化的真实证据，不是缺陷）`);

  /* ---------------- C4 同一笔并发支付 ---------------- */
  out('\n[C4] 同一张单 4 次并发支付（双扣测试）');
  const o4 = await api('POST', '/api/v1/orders', {
    client_req_id: 'CC4-ONCE', account_id: ACC, product_id: 'SKU-BREAD', qty: 1, pay_type: 'wx', operator: 'cc',
  });
  const bal4before = (await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen;
  const c4 = await Promise.all(Array.from({ length: 4 }, () => api('POST', `/api/v1/orders/${o4.data.order.biz_flow_id}/pay`, {})));
  const bal4after = (await api('GET', `/api/v1/account/${ACC}`)).data.account.balance_fen;
  const codes4 = c4.map((r) => r.code);
  out(`  返回码：${codes4.join(',')}`);
  check('C4a', '只扣一次钱（800 分）', `${bal4before - 800} 分`, `${bal4after} 分`, bal4after === bal4before - 800);
  check('C4b', '至少有一次 OK，其余为 OK_NOOP/STEP_CONFLICT', '1×OK + 其余幂等/冲突',
    `${codes4.filter((c) => c === 'OK').length}×OK`, codes4.filter((c) => c === 'OK').length === 1);

  /* ---------------- 账本链审计 ---------------- */
  out('\n[C5] 跨进程写账本后的链审计（两个进程都往 DEV-GAME 这条链追加过记录）');
  const led = await api('GET', `/api/v1/ledger/${DEV}`);
  const recs = led.data.records.slice().sort((a, b) => a.seq - b.seq);
  const genesis = sha256Hex(DEV + 'genesis');
  let expectSeq = 1, prev = genesis, broken = [];
  for (const r of recs) {
    if (r.seq !== expectSeq) broken.push(`seq ${r.seq} ≠ 期望 ${expectSeq}`);
    else if (String(r.prev_hash).toLowerCase() !== prev.toLowerCase()) broken.push(`seq ${r.seq} prev 不匹配`);
    prev = r.hash;
    expectSeq = r.seq + 1;
  }
  const dupSeq = new Set(recs.map((r) => r.seq)).size !== recs.length;
  check('C5a', '账本 seq 从 1 连续、无重复', '连续无重复', broken.length ? broken.slice(0, 3).join('；') : `共 ${recs.length} 条连续`,
    !broken.length && !dupSeq);
  check('C5b', '账本条数 = 成功支付的笔数（下单不写账，支付才写）', `${paid.length + 1} 条`,
    `${recs.length} 条`, recs.length === paid.length + 1);

  out('\n==================================================================');
  out(` 结果：PASS ${pass} / FAIL ${fail}`);
  out(' 口径：两个 node 进程（' + PORTS.join(' / ') + '）共用 data/concurrency-check.db；');
  out('       每轮实验都删库重建，可重复运行。');
  out('==================================================================');

  stopAll();
  fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8');
  out(`\n日志已写入：${LOG}`);
  process.exit(fail ? 1 : 0);
})();