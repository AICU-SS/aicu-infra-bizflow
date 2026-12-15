'use strict';
/*
 * db.js · SQLite 单文件库（node:sqlite 内置，零 npm 依赖）
 *
 * 硬要求落实：
 *   - 单文件：data/bizflow.db（WAL 模式，会派生 -wal / -shm，属正常）
 *   - 迁移：migrations/*.sql 按文件名顺序执行，已执行的版本记在 schema_migrations 表
 *   - 事务：tx() 走 BEGIN IMMEDIATE，写锁前置，跨进程也不会「先读后写」拿到旧值
 *   - 缺陷模式：把唯一索引从库里物理 DROP 掉，再放行重复写入（不是代码里假装没索引）
 */

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = process.env.BIZFLOW_DB || path.join(DATA_DIR, 'bizflow.db');
const MIG_DIR = path.join(ROOT, 'migrations');

let db = null;
let txDepth = 0;

function open(file) {
  const target = file || DB_FILE;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const h = new DatabaseSync(target);
  h.exec('PRAGMA journal_mode = WAL');
  h.exec('PRAGMA synchronous = NORMAL');
  h.exec('PRAGMA foreign_keys = ON');
  h.exec('PRAGMA busy_timeout = 5000');
  return h;
}

function handle() {
  if (!db) {
    db = open();
    migrate(db);
  }
  return db;
}

function listMigrations() {
  return fs.readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort();
}

function appliedSet(h) {
  h.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const rows = h.prepare('SELECT version FROM schema_migrations').all();
  return new Set(rows.map((r) => r.version));
}

/** 按版本顺序执行未应用的迁移；返回本次实际执行的版本列表 */
function migrate(h) {
  const done = appliedSet(h);
  const ran = [];
  for (const f of listMigrations()) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(MIG_DIR, f), 'utf8');
    h.exec('BEGIN IMMEDIATE');
    try {
      h.exec(sql);
      h.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(f, Date.now());
      h.exec('COMMIT');
      ran.push(f);
    } catch (e) {
      try { h.exec('ROLLBACK'); } catch (_) { }
      throw new Error(`迁移 ${f} 失败：${e.message}`);
    }
  }
  return ran;
}

/** 写事务：BEGIN IMMEDIATE（拿写锁）→ COMMIT；异常 ROLLBACK。可重入。 */
function tx(fn) {
  const h = handle();
  if (txDepth > 0) { txDepth++; try { return fn(h); } finally { txDepth--; } }
  h.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const out = fn(h);
    h.exec('COMMIT');
    return out;
  } catch (e) {
    try { h.exec('ROLLBACK'); } catch (_) { }
    throw e;
  } finally {
    txDepth = 0;
  }
}

const get = (sql, ...args) => handle().prepare(sql).get(...args);
const all = (sql, ...args) => handle().prepare(sql).all(...args);
const run = (sql, ...args) => handle().prepare(sql).run(...args);

/* ---------- 缺陷模式：唯一索引物理开关 ---------- */

const TOGGLABLE = [
  {
    flag: 'H07',
    name: 'uk_wo_flow_type',
    sql: 'CREATE UNIQUE INDEX IF NOT EXISTS uk_wo_flow_type ON work_order (biz_flow_id, order_type)',
    why: '钩子留痕唯一索引（H06 守卫失效 + H07 留痕无唯一约束）',
  },
  {
    flag: 'H09',
    name: 'uk_ledger_seq',
    sql: 'CREATE UNIQUE INDEX IF NOT EXISTS uk_ledger_seq ON ledger_record (device_id, seq)',
    why: '账本 seq 唯一索引（H09 锚点无 CAS：索引缺失后两条记录可抢同一 seq）',
  },
];

/** on=true → 模拟索引缺失（DROP）；on=false → 恢复真实索引（CREATE，若已有重复行则如实报告） */
function syncDefectIndexes(flags) {
  const h = handle();
  const report = [];
  for (const idx of TOGGLABLE) {
    const wantDrop = !!flags[idx.flag];
    const exists = h.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(idx.name);
    if (wantDrop && exists) {
      h.exec(`DROP INDEX IF EXISTS ${idx.name}`);
      report.push({ index: idx.name, action: 'dropped', why: idx.why });
    } else if (!wantDrop && !exists) {
      try {
        h.exec(idx.sql);
        report.push({ index: idx.name, action: 'created', why: idx.why });
      } catch (e) {
        report.push({ index: idx.name, action: 'create_failed', error: e.message, why: idx.why });
      }
    }
  }
  return report;
}

function indexList(table) {
  return all(`PRAGMA index_list(${table})`).map((r) => ({ name: r.name, unique: !!r.unique }));
}

/* ---------- 库结构自述（给页面/接口看，证明索引真实存在） ---------- */
function schemaReport() {
  const tables = all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);
  const out = {};
  for (const t of tables) {
    out[t] = {
      rows: get(`SELECT COUNT(*) AS c FROM ${t}`).c,
      indexes: indexList(t),
    };
  }
  return { file: DB_FILE, journal: get('PRAGMA journal_mode').journal_mode, tables: out };
}

/** 清空业务数据（保留表结构、种子、迁移记录）；用于「重置数据」 */
function resetBusiness(seed = true) {
  return tx((h) => {
    for (const t of ['orders', 'player_item', 'work_order', 'ledger_record', 'ledger_anchor', 'nonce', 'stat_daily', 'refund', 'ad_event', 'ad_settlement', 'exit_session', 'checkout_item', 'checkout_session', 'policy', 'insurance_outbox']) {
      h.exec(`DELETE FROM ${t}`);
    }
    if (seed) {
      h.exec(fs.readFileSync(path.join(MIG_DIR, '003_seed.sql'), 'utf8'));
      h.exec('UPDATE account SET balance_fen = 100000 WHERE tenant_id = \'T1\' AND account_id <> \'acc-player-1\'');
      h.exec("UPDATE account SET balance_fen = 20000 WHERE account_id = 'acc-player-1'");
      h.exec('UPDATE product SET stock = 50 WHERE product_id = \'SKU-COFFEE\'');
      h.exec('UPDATE product SET stock = 30 WHERE product_id = \'SKU-BREAD\'');
      h.exec('UPDATE product SET stock = 2  WHERE product_id = \'SKU-DOUBLE\'');
    }
  });
}

function close() {
  if (db) { try { db.close(); } catch (_) { } db = null; }
}

module.exports = { DB_FILE, DATA_DIR, ROOT, open, handle, tx, get, all, run, migrate, syncDefectIndexes, indexList, schemaReport, resetBusiness, close };