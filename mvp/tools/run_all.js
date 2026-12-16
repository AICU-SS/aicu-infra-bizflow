'use strict';
/*
 * tools/run_all.js — mvp 全部测试 / 检查套件汇总入口（零依赖，node 直接跑）
 *
 * 用法：node tools/run_all.js
 *
 * 套件显式登记（顺序即执行顺序）：
 *   ledger-hash-test.js      账本哈希（Go↔Node 固定黄金向量逐字节对拍）
 *   cane-parser-test.js      Cane payload 解析 + 封套映射
 *   hmac-verify-test.js      MQTT HMAC 验签 + RecordsDigest
 *   reconcile-verdict-test.js 对账三态判定 + Proof 构造
 *   ad-check.js              广告计费可核账（CPM/CPC 手算对拍，独立库 8896）
 *   restart-check.js         跨进程重启持久化（独立库 8899）
 *   concurrency-check.js     两进程共用一库并发正确性（独立库 8897/8898）
 *   game-cashier-check.js    M0 出口门户 / 接口级租户隔离 / 广告闸门（独立库 8895）
 *   m1-check.js              M1/M1.5 结账聚合 / 广告预算排期 / 最小保单 / 理赔退保外发占位（独立库 8894）
 *   experiment.js            第一轮实验执行器（缺陷/正确两态；本身只连客户端，需先起一台独立服务，8890）
 *
 * 判定：以各套件进程退出码为准（0 = PASS，非零 = FAIL）；
 * 断言数从套件输出里容错解析（PASS n / FAIL n 或 n passed / n failed），解析不到记 0 不影响退出码判定。
 * 任一套件非零退出 → 本脚本汇总后以退出码 1 结束；全绿退出码 0。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'tools');
const node = process.execPath;

const SUITES = [
  { file: 'ledger-hash-test.js', desc: '账本哈希（黄金向量对拍）' },
  { file: 'cane-parser-test.js', desc: 'Cane payload 解析与封套映射' },
  { file: 'hmac-verify-test.js', desc: 'HMAC 验签 + RecordsDigest' },
  { file: 'reconcile-verdict-test.js', desc: '对账三态判定 + Proof 构造' },
  { file: 'ad-check.js', desc: '广告计费可核账' },
  { file: 'restart-check.js', desc: '跨进程重启持久化' },
  { file: 'concurrency-check.js', desc: '并发正确性（两进程共库）' },
  { file: 'game-cashier-check.js', desc: 'M0 出口门户 / 租户隔离 / 闸门' },
  { file: 'm1-check.js', desc: 'M1/M1.5 结账 / 广告预算 / 保单 / 外发占位' },
  { file: 'experiment.js', desc: '第一轮实验执行器（缺陷/正确两态）', needsServer: true },
];

/* 容错解析套件输出里的 PASS/FAIL 计数（各套件打印格式不一） */
function parseCounts(out) {
  let m = out.match(/(\d+)\s+PASS\s*\/\s*(\d+)\s+FAIL/);
  if (m) return { pass: parseInt(m[1], 10), fail: parseInt(m[2], 10) };
  m = out.match(/PASS\s+(\d+)\s*\/\s*FAIL\s+(\d+)/);
  if (m) return { pass: parseInt(m[1], 10), fail: parseInt(m[2], 10) };
  m = out.match(/(\d+)\s+passed\s*,\s*(\d+)\s+failed/);
  if (m) return { pass: parseInt(m[1], 10), fail: parseInt(m[2], 10) };
  return { pass: 0, fail: 0 };
}

function startExperimentServer() {
  const port = 8890;
  const db = path.join(ROOT, 'data', 'experiment-runall.db');
  for (const f of [db, db + '-wal', db + '-shm']) { try { fs.unlinkSync(f); } catch (_) { } }
  const child = spawn(node, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port), BIZFLOW_DB: db }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => { });
  child.stderr.on('data', () => { });
  return new Promise((resolve) => {
    const probe = (i) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/v1/health', method: 'GET' }, (res) => {
        res.resume(); resolve({ child, port });
      });
      req.on('error', () => {
        if (i < 40) setTimeout(() => probe(i + 1), 200); else resolve({ child, port });
      });
      req.end();
    };
    probe(0);
  });
}

function stopExperimentServer(s) {
  if (!s) return;
  try { spawnSync('taskkill', ['/PID', String(s.child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { }
  try { s.child.kill(); } catch (_) { }
  const db = path.join(ROOT, 'data', 'experiment-runall.db');
  for (const f of [db, db + '-wal', db + '-shm']) { try { fs.unlinkSync(f); } catch (_) { } }
}

(async function main() {
  let totalPass = 0;
  let totalFail = 0;
  const failed = [];

  for (const s of SUITES) {
    let extraArgs = [];
    let server = null;
    if (s.needsServer) {
      server = await startExperimentServer();
      extraArgs = [String(server.port)];
    }
    const r = spawnSync(node, [path.join(TOOLS, s.file), ...extraArgs], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 1 << 22,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    const code = r.status == null ? 1 : r.status;
    const c = parseCounts(out);
    totalPass += c.pass;
    totalFail += c.fail;
    const ok = code === 0;
    console.log(`== ${s.file}: ${c.pass} PASS / ${c.fail} FAIL ${ok ? 'ok' : `FAIL(exit ${code})`}`);
    if (!ok) {
      failed.push(s.file);
      console.log(out.split('\n').slice(-15).map((l) => '  ' + l).join('\n'));
    }
    if (s.needsServer) stopExperimentServer(server);
  }

  console.log(`\n# 总计 ${totalPass} PASS / ${totalFail} FAIL`);
  if (failed.length) {
    console.log('# 失败套件: ' + failed.join(', '));
    process.exit(1);
  }
  console.log('# 全绿');
})().catch((e) => {
  console.error('run_all 异常：', e && e.stack || e);
  process.exit(1);
});
