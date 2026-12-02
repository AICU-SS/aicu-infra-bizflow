-- 002_indexes.sql · 唯一索引与查询索引
-- 正确模式：以下唯一索引必须在库里真实存在（启动后可用 PRAGMA index_list 核对，见 /api/v1/meta/schema）。
-- 缺陷模式：由开关切换时物理 DROP / CREATE 对应索引，用来复现「索引缺失」造成的重复写入。
--   H06/H07 → uk_wo_flow_type     （同一流水同一钩子类型只允许一条留痕）
--   H02     → （nonce 去重走代码分支旁路，索引保留，仅代码不查）
--   幂等键    → uk_orders_idem / uk_ad_event_idem（H06 无关；幂等实验用它们）

CREATE UNIQUE INDEX IF NOT EXISTS uk_orders_idem      ON orders (device_id, client_req_id);
CREATE UNIQUE INDEX IF NOT EXISTS uk_wo_flow_type     ON work_order (biz_flow_id, order_type);
CREATE UNIQUE INDEX IF NOT EXISTS uk_refund_idem      ON refund (client_req_id);
CREATE UNIQUE INDEX IF NOT EXISTS uk_ad_event_idem    ON ad_event (client_req_id);
CREATE UNIQUE INDEX IF NOT EXISTS uk_ad_settle_day    ON ad_settlement (slot_id, day);
CREATE UNIQUE INDEX IF NOT EXISTS uk_ledger_hash      ON ledger_record (device_id, hash);
CREATE UNIQUE INDEX IF NOT EXISTS uk_ledger_seq       ON ledger_record (device_id, seq);

CREATE INDEX IF NOT EXISTS idx_orders_tenant  ON orders (tenant_id, create_ts);
CREATE INDEX IF NOT EXISTS idx_orders_device  ON orders (device_id);
CREATE INDEX IF NOT EXISTS idx_wo_flow        ON work_order (biz_flow_id);
CREATE INDEX IF NOT EXISTS idx_ledger_flow    ON ledger_record (biz_flow_id);
CREATE INDEX IF NOT EXISTS idx_ad_event_day   ON ad_event (day, slot_id, kind);