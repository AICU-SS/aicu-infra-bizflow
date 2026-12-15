-- 005_game_cashier.sql · M0「游戏收银」最小落地
-- 范围（只做三件，功能通即可）：
--   ① 出口会话 exit_session + 商户 merchant（游戏世界里的店铺）
--   ② 接口级租户隔离所需的辅助数据（T2 的商品/账户/广告位，用于证明不串数据）
--   ③ 广告分级字段 ad_class + compliance_ref（闸门用，不做分成/档案）
-- 明确不做：checkout 聚合、保单、清分、对账单、发票（见 M1/M2）。

-- 商户：挂在租户下的店。M0 只做目录与出口归属，不做商户级 RBAC。
CREATE TABLE IF NOT EXISTS merchant (
  merchant_id  TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  name         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'on',   -- on / off
  callback_url TEXT,                          -- 结果回写地址（M0 只落库，不发请求）
  theme        TEXT NOT NULL DEFAULT '',      -- 门户页副标题，避免 portal 写死文案
  created_at   INTEGER NOT NULL
);

INSERT OR IGNORE INTO merchant (merchant_id, tenant_id, name, status, callback_url, theme, created_at) VALUES
  ('MER-BLACKSMITH', 'T1', '铁匠铺', 'on', NULL, '刀剑与护具', 0),
  ('MER-ALCHEMY',    'T1', '药铺',   'on', NULL, '药剂与绷带', 0);

-- 出口会话：一次「走出场景」= 一个出口，聚合 0..N 笔流水
CREATE TABLE IF NOT EXISTS exit_session (
  exit_id      TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  merchant_id  TEXT NOT NULL,
  device_id    TEXT NOT NULL,               -- 签发方（游戏服务端），token 用它验签
  player_id    TEXT NOT NULL,               -- 付款账户
  scene_id     TEXT,
  kind         TEXT NOT NULL,               -- shop / ad_gate / insurance_counter / invoice_desk
  actions      TEXT NOT NULL,               -- JSON 数组：order/insure/ad/invoice
  client_req_id TEXT NOT NULL,
  status       TEXT NOT NULL,               -- CREATED / OPENED / COMPLETED / EXPIRED / ABANDONED
  exp_at       INTEGER NOT NULL,            -- unix 秒
  opened_at    INTEGER,
  closed_at    INTEGER,
  outcome      TEXT,                        -- paid / insured / ad_viewed / invoiced / skipped / expired
  created_at   INTEGER NOT NULL,
  UNIQUE (device_id, client_req_id)         -- 游戏侧幂等键
);
CREATE INDEX IF NOT EXISTS idx_exit_status ON exit_session (status, exp_at);
CREATE INDEX IF NOT EXISTS idx_exit_merchant ON exit_session (tenant_id, merchant_id, created_at);

-- 流水挂到出口上（M0 只加列，不改状态机）
ALTER TABLE orders ADD COLUMN exit_id TEXT;

-- 广告分级：VIRTUAL（游戏内虚拟，默认）/ ALLIANCE（联盟 SDK）/ DIRECT（直客真钱）
ALTER TABLE ad_campaign ADD COLUMN ad_class TEXT NOT NULL DEFAULT 'VIRTUAL';
ALTER TABLE ad_campaign ADD COLUMN compliance_ref TEXT;

-- 跨租户隔离验证用：T2 自己的商品 / 账户 / 广告位
INSERT OR IGNORE INTO product (product_id, tenant_id, name, price_fen, stock, status, side, qty_unit, created_at) VALUES
  ('SKU-SEAFOOD', 'T2', '干贝（250g）', 2600, 20, 'on', 'buy', 1, 0);
INSERT OR IGNORE INTO account (account_id, tenant_id, balance_fen, updated_at) VALUES
  ('acc-b-player', 'T2', 50000, 0);
INSERT OR IGNORE INTO ad_slot (slot_id, tenant_id, name, status, cpa_bp, created_at) VALUES
  ('slot-b-seafood', 'T2', '海味档门头屏', 'on', 0, 0);
INSERT OR IGNORE INTO ad_campaign (campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status, created_at, ad_class, compliance_ref) VALUES
  ('cmp-b-seafood-cpc', 'slot-b-seafood', 'T2', '海味档点击', 'CPC', 60, 0, 'on', 0, 'VIRTUAL', NULL);

-- 演示闸门用：一条 ALLIANCE 活动，没有 compliance_ref → 必须发布不了
INSERT OR IGNORE INTO ad_campaign (campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status, created_at, ad_class, compliance_ref) VALUES
  ('cmp-gate-demo', 'slot-home-banner', 'T1', '联盟广告（缺凭证）', 'CPM', 500, 0, 'on', 0, 'ALLIANCE', NULL);
