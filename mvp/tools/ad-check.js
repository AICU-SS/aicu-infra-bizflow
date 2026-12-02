'use strict';
/*
 * tools/ad-check.js —— 广告计费可核账实验（第二轮新增）
 *
 * 验证两件事：
 *   A. 金额可手算复现：给定曝光/点击数，结算额 = 公式结果；逐步累加曝光，每步都重算并对照手算值
 *   B. 同一事件重复上报不重复计费：同 event_id / client_req_id 再投一次 → DUPLICATE_EVENT，计数与金额都不变
 *
 * 口径（README 已标注为「假设，可改」）：
 *   CPM 结算 = Math.round(曝光数 × 千次单价 / 1000)
 *   CPC 结算 = 点击数 × 单次价
 *   本轮 CPA（成交分成）只留字段，不结算
 *
 * 用法：node tools/ad-check.js        日志：tools/ad-check.log
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DB = path.join(ROOT, 'data', 'ad-check.db');
const LOG = path.join(__dirname, 'ad-check.log');
const PORT = 8896;
const DEV = 'DEV-GAME', SECRET = 'sk-game-5e1c8b73a0';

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
        try { j = JSON.parse(b); } catch (_) { j = { ok: false, code: 'BAD_JSON' }; }
        resolve(Object.assign({ status: res.statusCode }, j));
      });
    });
    r.on('error', (e) => resolve({ ok: false, status: 0, code: 'NET', msg: e.message }));
    if (raw) r.write(raw);
    r.end();
  });
}

let child = null;
function start() {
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

/* 批量上报曝光（同一活动、不同 event_id） */
async function fireImpressions(campaignId, from, count, tag) {
  let ok = 0, dup = 0, other = '';
  for (let i = 0; i < count; i++) {
    const id = `${tag}-${from + i}`;
    const r = await req('POST', '/api/v1/ad/events', {
      event_id: id, client_req_id: 'REQ-' + id, campaign_id: campaignId, kind: 'impression', player_id: 'p-ad',
    });
    if (r.ok && r.code === 'OK') ok++;
    else if (r.code === 'DUPLICATE_EVENT') dup++;
    else other = r.code;
  }
  return { ok, dup, other };
}

(async function main() {
  out('==================================================================');
  out(' 广告计费可核账实验（CPM 累进结算 + 重复上报判重）');
  out(` 库：${DB}   端口：${PORT}`);
  out(' 公式：CPM = round(曝光 × 千次单价 / 1000)；CPC = 点击 × 单次价');
  out('==================================================================');
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (_) { } }
  if (!await start()) { out('启动失败'); process.exit(1); }

  const slots = await req('GET', '/api/v1/ad/slots');
  const cpm = slots.data.slots.find((s) => s.pricing === 'CPM');
  const cpc = slots.data.slots.find((s) => s.pricing === 'CPC');
  out(`\n  CPM 位：${cpm.slot_id} / 活动 ${cpm.campaign_id} / 千次 ${cpm.unit_price_fen} 分`);
  out(`  CPC 位：${cpc.slot_id} / 活动 ${cpc.campaign_id} / 单次 ${cpc.unit_price_fen} 分，CPA 预留 ${cpc.cpa_bp} bp（本轮不结算）`);

  /* ---------- A. CPM 累进：每步都重算并手算对照 ---------- */
  out('\n[A] CPM 累进结算（每步都整日重算，等价于「这一天的账」）');
  const steps = [
    { add: 1, total: 1 },
    { add: 4, total: 5 },
    { add: 1244, total: 1249 },
    { add: 1251, total: 2500 },
  ];
  let fired = 0;
  for (const s of steps) {
    const r = await fireImpressions(cpm.campaign_id, fired, s.add, 'CMP-' + s.total);
    fired += s.add;
    const settle = await req('POST', '/api/v1/ad/settle', { slot_id: cpm.slot_id });
    const manual = Math.round((s.total * cpm.unit_price_fen) / 1000);
    out(`  曝光累计 ${s.total}（本次新报 ${r.ok} 条${r.dup ? '，判重 ' + r.dup : ''}${r.other ? '，失败 ' + r.other : ''}）→ 结算 ${settle.data.amount_fen} 分；手算 ${s.total}×${cpm.unit_price_fen}÷1000=${(s.total * cpm.unit_price_fen / 1000).toFixed(3)} → 四舍五入 ${manual}`);
    check(`A${steps.indexOf(s) + 1}`, `累计曝光 ${s.total} 的结算额与手算一致`, `${manual} 分（basis 里应写成同一个式子）`,
      `${settle.data.amount_fen} 分 / basis="${settle.data.basis}"`, settle.data.amount_fen === manual);
  }

  /* ---------- B. 重复上报不重复计费 ---------- */
  out('\n[B] 重复上报同一事件（同 event_id + 同 client_req_id）');
  const dupId = 'DUP-CLICK-1';
  const c1 = await req('POST', '/api/v1/ad/events', { event_id: dupId, client_req_id: 'REQ-' + dupId, campaign_id: cpc.campaign_id, kind: 'click', player_id: 'p-ad' });
  const c2 = await req('POST', '/api/v1/ad/events', { event_id: dupId, client_req_id: 'REQ-' + dupId, campaign_id: cpc.campaign_id, kind: 'click', player_id: 'p-ad' });
  const c3 = await req('POST', '/api/v1/ad/events', { event_id: dupId, client_req_id: 'REQ-' + dupId, campaign_id: cpc.campaign_id, kind: 'click', player_id: 'p-ad' });
  check('B1', '第一次点击计费，后两次判重', 'OK / DUPLICATE_EVENT / DUPLICATE_EVENT', `${c1.code} / ${c2.code} / ${c3.code}`,
    c1.code === 'OK' && c2.code === 'DUPLICATE_EVENT' && c3.code === 'DUPLICATE_EVENT');

  const stats1 = await req('GET', '/api/v1/ad/stats');
  const clicksAfterDup = stats1.data.counts.click;
  check('B2', '点击计数只 +1（不是 +3）', '1 次', `${clicksAfterDup} 次`, clicksAfterDup === 1);

  // 再补 9 次不同点击，凑 10 次，验证 CPC 结算 = 次数 × 单价
  for (let i = 0; i < 9; i++) {
    await req('POST', '/api/v1/ad/events', { event_id: `CLK2-${i}`, client_req_id: `REQ-CLK2-${i}`, campaign_id: cpc.campaign_id, kind: 'click', player_id: 'p-ad' });
  }
  const settleCpc = await req('POST', '/api/v1/ad/settle', { slot_id: cpc.slot_id });
  const manualCpc = 10 * cpc.unit_price_fen;
  check('B3', 'CPC 结算 = 点击数 × 单次价（10 × 50 = 500）', `${manualCpc} 分`, `${settleCpc.data.amount_fen} 分 / basis="${settleCpc.data.basis}"`,
    settleCpc.data.amount_fen === manualCpc);

  /* ---------- C. 覆盖式重算（同一天同一广告位只有一条结算） ---------- */
  out('\n[C] 同日同广告位重复结算：覆盖式重算，不叠加');
  const again = await req('POST', '/api/v1/ad/settle', { slot_id: cpc.slot_id });
  const st2 = await req('GET', '/api/v1/ad/stats');
  check('C1', '重复结算后金额不变（不是二次累加）', `${manualCpc} 分`, `${again.data.amount_fen} 分`, again.data.amount_fen === manualCpc);
  check('C2', '同一天同一广告位只有 1 条结算记录', '结算记录 2 条（两个广告位各 1 条）',
    `${st2.data.settlements.length} 条：${st2.data.settlements.map((x) => x.slot_id + '=' + x.amount_fen + '分').join('，')}`,
    st2.data.settlements.length === 2);

  /* ---------- D. 事件表里的计费痕迹 ---------- */
  out('\n[D] 事件级计费痕迹：CPC 点击落 billed_fen，CPM 曝光落 0 待结算');
  const ev1 = await req('POST', '/api/v1/ad/events', { event_id: 'TRACE-CLK', client_req_id: 'REQ-TRACE-CLK', campaign_id: cpc.campaign_id, kind: 'click', player_id: 'p-ad' });
  const ev2 = await req('POST', '/api/v1/ad/events', { event_id: 'TRACE-IMP', client_req_id: 'REQ-TRACE-IMP', campaign_id: cpm.campaign_id, kind: 'impression', player_id: 'p-ad' });
  check('D1', 'CPC 点击事件落 billed_fen = 单次价', `${cpc.unit_price_fen} 分`, `${ev1.data.billed_fen} 分`, ev1.data.billed_fen === cpc.unit_price_fen);
  check('D2', 'CPM 曝光事件落 billed_fen = 0（结算时才算）', '0 分', `${ev2.data.billed_fen} 分`, ev2.data.billed_fen === 0);

  out('\n==================================================================');
  out(` 结果：PASS ${pass} / FAIL ${fail}`);
  out(' 口径：独立库 data/ad-check.db + 独立端口 8896，可重复运行（每轮删库重建）。');
  out('==================================================================');
  stop();
  fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8');
  out(`\n日志已写入：${LOG}`);
  process.exit(fail ? 1 : 0);
})();