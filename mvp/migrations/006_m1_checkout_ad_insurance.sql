-- 006_m1_checkout_ad_insurance.sql · M1「业务外壳」最小落地
-- 范围：
--   ① 结账会话（checkout）：购物车聚合 → 一次付款 → 一条账本记录
--   ② 广告投放写接口所需的预算与排期字段（预算刚性，超额停投）
--   ③ 保险：险种 + 保单 + 保费独立落账
-- 明确不做：分成、对账单、发票（M2）；理赔赔付出账（需运营审核，见方案 §6.2）

-- ---------- ① 结账 ----------
CREATE TABLE IF NOT EXISTS checkout_session (
  checkout_id   TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  exit_id       TEXT,
  client_req_id TEXT NOT NULL,
  status        TEXT NOT NULL,              -- OPEN / PAID / CANCELLED
  amount_fen    INTEGER NOT NULL DEFAULT 0,
  biz_flow_id   TEXT,                       -- 付款后生成的流水号（一条账本记录）
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (device_id, client_req_id)
);

CREATE TABLE IF NOT EXISTS checkout_item (
  checkout_id TEXT NOT NULL,
  product_id  TEXT NOT NULL,
  qty         INTEGER NOT NULL,
  price_fen   INTEGER NOT NULL,             -- 入车时快照价，付款按快照价，避免改价撕裂
  PRIMARY KEY (checkout_id, product_id)
);

-- ---------- ② 广告预算与排期 ----------
ALTER TABLE ad_campaign ADD COLUMN budget_fen INTEGER NOT NULL DEFAULT 0;  -- 0 = 不封顶
ALTER TABLE ad_campaign ADD COLUMN start_day TEXT;                          -- UTC 日，空 = 不限
ALTER TABLE ad_campaign ADD COLUMN end_day TEXT;

-- 预算/排期演示位（独立广告位）。注意：预算默认不设（0 = 不限额），
-- 因为 ad-check 的 CPM 手算用例就用这个位跑 1249 / 2500 次曝光，
-- 给它挂预算会把历史验收用例打成「预算封顶」。预算用例见 tools/m1-check.js（API 现建活动）。
INSERT OR IGNORE INTO ad_slot (slot_id, tenant_id, name, status, cpa_bp, created_at) VALUES
  ('slot-budget-demo', 'T1', '预算演示位', 'on', 0, 0);
INSERT OR IGNORE INTO ad_campaign (campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status, created_at, ad_class, compliance_ref, budget_fen) VALUES
  ('cmp-budget-demo', 'slot-budget-demo', 'T1', '预算演示位常驻活动（不限额）', 'CPM', 1000, 0, 'on', 0, 'VIRTUAL', NULL, 0);
UPDATE ad_campaign SET budget_fen = 0 WHERE campaign_id = 'cmp-budget-demo';

-- ---------- ③ 保险 ----------
CREATE TABLE IF NOT EXISTS insurance_product (
  ins_id           TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  name             TEXT NOT NULL,
  rate_bp          INTEGER NOT NULL,        -- 费率基点：600 = 6%（按标的金额）
  min_premium_fen  INTEGER NOT NULL,        -- 最低保费（分）
  coverage_fen     INTEGER NOT NULL,        -- 保额（分）
  status           TEXT NOT NULL DEFAULT 'on',
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS policy (
  policy_id     TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  ins_id        TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  biz_flow_id   TEXT,                       -- 关联的装备/服务流水（可空）
  exit_id       TEXT,
  premium_fen   INTEGER NOT NULL,
  coverage_fen  INTEGER NOT NULL,
  status        TEXT NOT NULL,              -- ACTIVE / CLAIMED / VOID
  client_req_id TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  voided_at     INTEGER,
  UNIQUE (tenant_id, client_req_id)
);
CREATE INDEX IF NOT EXISTS idx_policy_flow ON policy (biz_flow_id);
CREATE INDEX IF NOT EXISTS idx_policy_account ON policy (tenant_id, account_id, created_at);

INSERT OR IGNORE INTO insurance_product (ins_id, tenant_id, name, rate_bp, min_premium_fen, coverage_fen, status, created_at) VALUES
  ('INS-EQUIP-BASIC', 'T1', '装备意外险（基础）', 600, 100, 5000, 'on', 0);
