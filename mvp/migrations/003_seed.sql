-- 003_seed.sql · 种子数据（可重跑，全部 INSERT OR IGNORE）
-- 单一租户实跑：T1。T2 只用于跨租户越权实验，不参与商城结算。

INSERT OR IGNORE INTO tenant (tenant_id, name, type, created_at) VALUES
  ('T1', '晨光便利店', 'mall_self', 0),
  ('T2', '海味档', 'external_op', 0);

INSERT OR IGNORE INTO device (device_id, tenant_id, name, secret, registered) VALUES
  ('DEV-A1', 'T1', '收银台 A1', 'sk-a1-7f3c91d2e5', 1),
  ('DEV-A2', 'T1', '收银台 A2', 'sk-a2-2b8e40c1f7', 1),
  ('DEV-B1', 'T2', '档口机 B1', 'sk-b1-9d1a55e3c2', 1),
  ('DEV-B2', 'T2', '档口机 B2', 'sk-b2-4c7f02a9d8', 1),
  ('DEV-X9', NULL, '未注册设备', NULL, 0),
  ('DEV-GAME', 'T1', '小游戏接入端', 'sk-game-5e1c8b73a0', 1);

INSERT OR IGNORE INTO account (account_id, tenant_id, balance_fen, updated_at) VALUES
  ('acc-a1', 'T1', 100000, 0),
  ('acc-a2', 'T1', 100000, 0),
  ('acc-b1', 'T2', 100000, 0),
  ('acc-player-1', 'T1', 20000, 0);

INSERT OR IGNORE INTO product (product_id, tenant_id, name, price_fen, stock, status, side, qty_unit, created_at) VALUES
  ('SKU-COFFEE', 'T1', '冰美式咖啡', 1200, 50, 'on', 'buy', 1, 0),
  ('SKU-BREAD',  'T1', '奶酥面包',   800,  30, 'on', 'buy', 1, 0),
  ('SKU-DOUBLE', 'T1', '双份浓缩',   1800, 2,  'on', 'buy', 1, 0);

INSERT OR IGNORE INTO ad_slot (slot_id, tenant_id, name, status, cpa_bp, created_at) VALUES
  ('slot-home-banner', 'T1', '游戏主界面横幅', 'on', 0, 0),
  ('slot-shop-inter',  'T1', '商店插屏',       'on', 0, 0);

INSERT OR IGNORE INTO ad_campaign (campaign_id, slot_id, tenant_id, name, pricing, unit_price_fen, cpa_bp, status, created_at) VALUES
  ('cmp-banner-cpm', 'slot-home-banner', 'T1', '横幅品牌曝光', 'CPM', 800, 0, 'on', 0),
  ('cmp-shop-cpc',   'slot-shop-inter',  'T1', '商店插屏点击', 'CPC', 50,  0, 'on', 0);