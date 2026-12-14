-- 004 · 修理厂原型（garage-tycoon）接入所需的两种「非零售」商品
--
-- 为什么需要「配件采购额度」这种奇怪的商品：
--   修理厂的配件成本随故障浮动（OEM 120 元 × pf 0.6~3.0），而 mvp 的计价是
--   price_fen × qty。把额度做成 1 元/份，下单时 qty = 这一单的配件实付元数，
--   平台扣款与游戏内扣款就 1:1 对齐，玩法成本口径一点不变。
--   代价：player_item 里落的是「额度份数」而不是具体配件型号 —— 刻意的，见方案 §8。
--
-- 会员卡 = 一次性采购折扣服务（月卡），属于「外部支出」，只扣平台账户、不动玩法账。

INSERT OR IGNORE INTO product (product_id, tenant_id, name, price_fen, stock, status, side, qty_unit, created_at) VALUES
  ('SKU-PART-CREDIT', 'T1', '配件采购额度（1元/份）', 100,   9999, 'on', 'buy', 1, 0),
  ('SKU-VIP-CARD',    'T1', '配件行会员卡（月卡）',   30000, 99,   'on', 'buy', 1, 0);
