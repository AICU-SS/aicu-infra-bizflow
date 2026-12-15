-- 007_insurance_outbox.sql —— 保险外域外发队列（占位 / 留接口）
--
-- 背景：有两件能力本系统只做「受理 + 登记 + 闸门」，不自己做，将来可能进另外的保险系统：
--   1. CLAIM_SETTLE    理赔出账（把钱赔到账户）
--   2. VOID_ON_REFUND  退款联动退保（作废保单 + 退保费）
-- 本表就是这两件事的外发登记簿：本系统不造钱、不改保单终态，只落一条 PENDING，
-- 由 mvp/lib/insurance-adapter.js 的适配器决定是就地占位（默认）还是外发到别的系统。
--
-- 口径：
--   amount_fen 对 CLAIM_SETTLE 是「申请赔付额（保额上限）」，不是已出账金额；
--              对 VOID_ON_REFUND 是「应退保费」，不是已退金额。
--   幂等键 (tenant_id, kind, policy_id, biz_flow_id)：同一保单同一流水只登记一次。

CREATE TABLE IF NOT EXISTS insurance_outbox (
  outbox_id     TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  kind          TEXT NOT NULL,                    -- CLAIM_SETTLE | VOID_ON_REFUND
  policy_id     TEXT,
  biz_flow_id   TEXT,
  account_id    TEXT,
  amount_fen    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'PENDING',  -- PENDING（待外部） | SENT（外部已接手） | FAILED
  adapter       TEXT,                             -- 处理它的适配器名（stub-local 等）
  external_ref  TEXT,                             -- 外部系统回执号
  note          TEXT,
  client_req_id TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (tenant_id, kind, policy_id, biz_flow_id)
);

CREATE INDEX IF NOT EXISTS idx_ins_outbox_status ON insurance_outbox (tenant_id, status, created_at);
