-- 001_init.sql · 表结构（第一版）
-- 说明：本轮为「本地交易中心简易版」，单一租户 T1 实跑，T2 仅用于越权/跨租户实验数据。
--       tenant_id 列全部保留，多租户/多游戏隔离为后续扩展，当前未实现（见 README）。
-- 金额统一用「分」的整数，禁止浮点。

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

-- 租户
CREATE TABLE IF NOT EXISTS tenant (
  tenant_id  TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  type       TEXT NOT NULL,              -- mall_self / external_op
  created_at INTEGER NOT NULL
);

-- 设备（收银台/档口机/游戏侧接入端），secret 用于 HMAC 签名
CREATE TABLE IF NOT EXISTS device (
  device_id  TEXT PRIMARY KEY,
  tenant_id  TEXT,
  name       TEXT NOT NULL,
  secret     TEXT,
  registered INTEGER NOT NULL DEFAULT 1
);

-- 资金账户（余额）
CREATE TABLE IF NOT EXISTS account (
  account_id TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  balance_fen INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- 商品（含库存）
-- side / qty_unit 为「买卖盘撮合」预留字段：本轮不实现撮合引擎，仅占位，不允许据此推断已有撮合能力。
CREATE TABLE IF NOT EXISTS product (
  product_id TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  price_fen  INTEGER NOT NULL,
  stock      INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'on',   -- on / off
  side       TEXT NOT NULL DEFAULT 'buy',  -- 预留：buy/sell
  qty_unit   INTEGER NOT NULL DEFAULT 1,   -- 预留：最小成交单位
  created_at INTEGER NOT NULL
);

-- 订单 = 流水（biz_flow_id 为主键，沿用上一轮的状态机与账本语义）
CREATE TABLE IF NOT EXISTS orders (
  biz_flow_id  TEXT PRIMARY KEY,
  client_req_id TEXT NOT NULL,
  device_id    TEXT NOT NULL,
  tenant_id    TEXT,
  account_id   TEXT,
  product_id   TEXT,
  qty          INTEGER NOT NULL DEFAULT 1,
  amount_fen   INTEGER NOT NULL,
  pay_type     TEXT NOT NULL,
  operator     TEXT,
  status       TEXT NOT NULL,              -- pending / paid / done / abnormal
  biz_step     INTEGER NOT NULL,           -- 1 / 2 / 3 / 9
  side         TEXT NOT NULL DEFAULT 'buy',-- 预留：buy/sell
  txn_result   TEXT NOT NULL DEFAULT 'ok',
  create_ts    INTEGER NOT NULL,
  complete_ts  INTEGER,
  last_code    TEXT,
  UNIQUE (device_id, client_req_id)        -- 幂等键唯一（正确模式真实存在；缺陷模式可物理移除）
);

-- 已购道具（发道具落地）
CREATE TABLE IF NOT EXISTS player_item (
  item_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   TEXT NOT NULL,
  product_id   TEXT NOT NULL,
  qty          INTEGER NOT NULL,
  biz_flow_id  TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- 钩子留痕 / 工单
CREATE TABLE IF NOT EXISTS work_order (
  wo_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  biz_flow_id  TEXT NOT NULL,
  device_id    TEXT,
  order_type   TEXT NOT NULL,              -- insurance / insurance_routed / stat / reconcile / refund / ad ...
  content      TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',
  ts           INTEGER NOT NULL
);

-- 见证记录（哈希链）
-- 注意：主键是自增 rec_id，不是 (device_id, seq)。
--       seq 的唯一性由 002 里的 uk_ledger_seq 唯一索引保证——这样缺陷模式（H09）才能把索引物理 DROP 掉，
--       复现「两个并发写入抢同一个 seq、链条分叉」的原缺陷；正确模式下索引真实存在，第二条会被拦。
CREATE TABLE IF NOT EXISTS ledger_record (
  rec_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id    TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  hash         TEXT NOT NULL,
  prev_hash    TEXT NOT NULL,
  biz_flow_id  TEXT NOT NULL,
  client_req_id TEXT NOT NULL,
  amount_fen   INTEGER NOT NULL,
  flow_state   TEXT NOT NULL,
  txn_result   TEXT NOT NULL,
  clock_trust  INTEGER NOT NULL DEFAULT 0,
  ts_utc       INTEGER NOT NULL,
  algo         TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

-- 链尾锚点（CAS 用 tail_hash + tail_seq 做条件更新）
CREATE TABLE IF NOT EXISTS ledger_anchor (
  device_id  TEXT PRIMARY KEY,
  tail_hash  TEXT NOT NULL,
  tail_seq   INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 已用 nonce（防重放）
CREATE TABLE IF NOT EXISTS nonce (
  device_id TEXT NOT NULL,
  nonce     TEXT NOT NULL,
  expire_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, nonce)
);

-- 当日统计
CREATE TABLE IF NOT EXISTS stat_daily (
  tenant_id  TEXT NOT NULL,
  date       TEXT NOT NULL,
  amount_fen INTEGER NOT NULL DEFAULT 0,
  flows      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, date)
);

-- 退款单
CREATE TABLE IF NOT EXISTS refund (
  refund_id    TEXT PRIMARY KEY,
  biz_flow_id  TEXT NOT NULL,
  client_req_id TEXT NOT NULL UNIQUE,
  amount_fen   INTEGER NOT NULL,
  reason       TEXT,
  ts           INTEGER NOT NULL
);

-- 广告位
CREATE TABLE IF NOT EXISTS ad_slot (
  slot_id    TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'on',
  cpa_bp     INTEGER NOT NULL DEFAULT 0,   -- 预留：成交分成（千分比），本轮不结算
  created_at INTEGER NOT NULL
);

-- 广告活动（计价规则挂在活动上）
CREATE TABLE IF NOT EXISTS ad_campaign (
  campaign_id   TEXT PRIMARY KEY,
  slot_id       TEXT NOT NULL,
  tenant_id     TEXT NOT NULL,
  name          TEXT NOT NULL,
  pricing       TEXT NOT NULL,             -- CPM / CPC
  unit_price_fen INTEGER NOT NULL,         -- CPM: 分/千次曝光；CPC: 分/次点击
  cpa_bp        INTEGER NOT NULL DEFAULT 0,-- 预留，本轮不结算
  status        TEXT NOT NULL DEFAULT 'on',
  created_at    INTEGER NOT NULL
);

-- 广告事件（曝光/点击），event_id 由调用方生成，用于幂等
CREATE TABLE IF NOT EXISTS ad_event (
  event_id     TEXT PRIMARY KEY,
  client_req_id TEXT NOT NULL UNIQUE,      -- 幂等键
  slot_id      TEXT NOT NULL,
  campaign_id  TEXT NOT NULL,
  kind         TEXT NOT NULL,              -- impression / click
  player_id    TEXT,
  ts           INTEGER NOT NULL,
  day          TEXT NOT NULL,              -- UTC 日期 YYYY-MM-DD
  billed_fen   INTEGER NOT NULL DEFAULT 0, -- 事件级计费额（CPC 直接落；CPM 在结算时算）
  created_at   INTEGER NOT NULL
);

-- 广告结算单（按 广告位 × 日 汇总）
CREATE TABLE IF NOT EXISTS ad_settlement (
  settle_id    TEXT PRIMARY KEY,
  slot_id      TEXT NOT NULL,
  campaign_id  TEXT NOT NULL,
  day          TEXT NOT NULL,
  pricing      TEXT NOT NULL,
  impressions  INTEGER NOT NULL,
  clicks       INTEGER NOT NULL,
  amount_fen   INTEGER NOT NULL,
  basis        TEXT NOT NULL,              -- 可手算的算式文本
  created_at   INTEGER NOT NULL,
  UNIQUE (slot_id, day)
);