-- =====================================================================
-- BizFlow 第一阶段 DDL + 初始化种子数据
-- 对齐文档：docs/archive/phase1-豆包/BizFlow第一阶段DDL草案.md（豆包审阅批注定稿版）
-- 数据库：PostgreSQL 16
-- 特性：
--   * 所有 CREATE TABLE 使用 IF NOT EXISTS，脚本可重复执行幂等。
--   * 种子数据 INSERT ... ON CONFLICT DO NOTHING，脚本可重复执行。
--   * 基础冻结表 4 张：trace_flow / device_info / work_order / stat_summary
--     → 均不带 tenant_id，租户过滤走 biz_flow_map JOIN
--   * 扩展表 8 张（原定7张 + device_secret 独立扩展表）
-- =====================================================================

BEGIN;

-- ================================================================
-- 一、基础冻结表（4 张，上线后禁止 DDL 改字段）
-- ================================================================

-- 1.1 收银流水
CREATE TABLE IF NOT EXISTS trace_flow (
    flow_id        BIGSERIAL    PRIMARY KEY,
    biz_flow_id    VARCHAR(64)  NOT NULL UNIQUE,
    device_id      VARCHAR(64)  NOT NULL,
    amount         DECIMAL(12,2) NOT NULL CHECK (amount >= 0),
    pay_type       VARCHAR(32)  NOT NULL,
    status         VARCHAR(32)  NOT NULL,
    biz_step       INT          NOT NULL,
    operator       VARCHAR(64),
    complete_time  TIMESTAMP,
    create_time    TIMESTAMP    NOT NULL DEFAULT NOW(),
    update_time    TIMESTAMP    NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trace_flow_device      ON trace_flow(device_id);
CREATE INDEX IF NOT EXISTS idx_trace_flow_status      ON trace_flow(status);
CREATE INDEX IF NOT EXISTS idx_trace_flow_create_time ON trace_flow(create_time);

-- 1.2 设备（无 tenant_id，归属在 device_tenant_bind）
CREATE TABLE IF NOT EXISTS device_info (
    device_id     VARCHAR(64) PRIMARY KEY,
    device_code   VARCHAR(64) NOT NULL UNIQUE,
    device_name   VARCHAR(128),
    device_type   VARCHAR(32),
    status        VARCHAR(32) NOT NULL DEFAULT 'active',
    store_id      VARCHAR(64),
    pos_no        VARCHAR(32),
    create_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time   TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_device_info_status ON device_info(status);

-- 1.3 工单
CREATE TABLE IF NOT EXISTS work_order (
    order_id    BIGSERIAL   PRIMARY KEY,
    biz_flow_id VARCHAR(64) NOT NULL,
    device_id   VARCHAR(64) NOT NULL,
    order_type  VARCHAR(32) NOT NULL,
    status      VARCHAR(32) NOT NULL,
    content     TEXT,
    create_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_work_order_biz_flow ON work_order(biz_flow_id);
CREATE INDEX IF NOT EXISTS idx_work_order_device   ON work_order(device_id);

-- 1.4 原始统计沉淀（无 tenant_id，冻结）
CREATE TABLE IF NOT EXISTS stat_summary (
    summary_id  BIGSERIAL     PRIMARY KEY,
    stat_date   DATE          NOT NULL,
    stat_type   VARCHAR(32)  NOT NULL,
    stat_value  DECIMAL(15,2) NOT NULL,
    create_time TIMESTAMP     NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_stat_summary_date_type ON stat_summary(stat_date, stat_type);

-- ================================================================
-- 二、扩展表（8 张）
-- ================================================================

-- 2.1 租户（含合并扩展字段内嵌）
CREATE TABLE IF NOT EXISTS tenant (
    tenant_id              BIGSERIAL   PRIMARY KEY,
    tenant_code            VARCHAR(64) NOT NULL UNIQUE,
    tenant_name            VARCHAR(128) NOT NULL,
    tenant_type            VARCHAR(32) NOT NULL,
    parent_tenant_id       BIGINT,
    merge_parent_tenant_id BIGINT,
    merge_time             TIMESTAMP,
    merge_status           VARCHAR(32) NOT NULL DEFAULT 'normal',
    status                 VARCHAR(32) NOT NULL DEFAULT 'active',
    create_time            TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time            TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tenant_type          ON tenant(tenant_type);
CREATE INDEX IF NOT EXISTS idx_tenant_parent        ON tenant(parent_tenant_id);
CREATE INDEX IF NOT EXISTS idx_tenant_merge_parent  ON tenant(merge_parent_tenant_id);

-- 2.2 交易快照（只读封存，禁止 UPDATE/DELETE，由应用层约束）
CREATE TABLE IF NOT EXISTS biz_flow_map (
    biz_flow_id    VARCHAR(64) PRIMARY KEY,
    tenant_id      BIGINT      NOT NULL,
    device_id      VARCHAR(64) NOT NULL,
    trace_flow_id  BIGINT      NOT NULL,
    client_req_id  VARCHAR(64) NOT NULL,           -- 设备级幂等键（定稿补充）
    snapshot_time  TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_biz_flow_map_tenant        ON biz_flow_map(tenant_id);
CREATE INDEX IF NOT EXISTS idx_biz_flow_map_device        ON biz_flow_map(device_id);
CREATE INDEX IF NOT EXISTS idx_biz_flow_map_trace_flow    ON biz_flow_map(trace_flow_id);
CREATE INDEX IF NOT EXISTS idx_biz_flow_map_snapshot_time ON biz_flow_map(snapshot_time);
CREATE UNIQUE INDEX IF NOT EXISTS idx_biz_flow_map_client ON biz_flow_map(client_req_id, device_id);

-- 2.3 设备当前归属（单设备单条；合并/过户仅改此表）
CREATE TABLE IF NOT EXISTS device_tenant_bind (
    device_id   VARCHAR(64) PRIMARY KEY,
    tenant_id   BIGINT      NOT NULL,
    bind_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_device_tenant_bind_tenant ON device_tenant_bind(tenant_id);

-- 2.4 过户日志（审计空档期归属链；最新一条 valid_to=NULL 为当前生效）
CREATE TABLE IF NOT EXISTS device_tenant_bind_log (
    log_id         BIGSERIAL   PRIMARY KEY,
    device_id      VARCHAR(64) NOT NULL,
    old_tenant_id  BIGINT,
    new_tenant_id  BIGINT      NOT NULL,
    operate_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    operator       VARCHAR(64),
    valid_from     TIMESTAMP   NOT NULL,
    valid_to       TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bind_log_device      ON device_tenant_bind_log(device_id);
CREATE INDEX IF NOT EXISTS idx_bind_log_valid_range ON device_tenant_bind_log(valid_from, valid_to);

-- 2.5 租户维度统计（含 merge_parent_tenant_id 冗余便于商场汇总）
CREATE TABLE IF NOT EXISTS stat_summary_tenant (
    summary_id            BIGSERIAL     PRIMARY KEY,
    tenant_id             BIGINT       NOT NULL,
    merge_parent_tenant_id BIGINT,
    stat_date             DATE         NOT NULL,
    stat_type             VARCHAR(32)  NOT NULL,
    stat_value            DECIMAL(15,2) NOT NULL,
    create_time           TIMESTAMP    NOT NULL DEFAULT NOW(),
    update_time           TIMESTAMP    NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sst_tenant_date_type ON stat_summary_tenant(tenant_id, stat_date, stat_type);
CREATE INDEX IF NOT EXISTS idx_sst_merge_parent ON stat_summary_tenant(merge_parent_tenant_id);

-- 2.6 用户（登录主体）
CREATE TABLE IF NOT EXISTS sys_user (
    user_id        BIGSERIAL   PRIMARY KEY,
    account        VARCHAR(64) NOT NULL UNIQUE,
    password_hash  VARCHAR(255) NOT NULL,
    status         VARCHAR(32) NOT NULL DEFAULT 'active',
    create_time    TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time    TIMESTAMP   NOT NULL DEFAULT NOW()
);

-- 2.7 用户-租户-角色（一用户在不同租户可不同角色）
CREATE TABLE IF NOT EXISTS sys_user_tenant_role (
    id          BIGSERIAL   PRIMARY KEY,
    user_id     BIGINT      NOT NULL,
    tenant_id   BIGINT      NOT NULL,
    role_code   VARCHAR(32) NOT NULL,
    create_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    UNIQUE(user_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS idx_uutr_tenant_role ON sys_user_tenant_role(tenant_id, role_code);

-- 2.8 设备密钥（扩展表；定稿：独立 device_secret 不改动基础 device_info）
CREATE TABLE IF NOT EXISTS device_secret (
    device_id     VARCHAR(64) PRIMARY KEY,
    device_secret VARCHAR(128) NOT NULL,
    status        VARCHAR(32)  NOT NULL DEFAULT 'active',
    create_time   TIMESTAMP    NOT NULL DEFAULT NOW(),
    update_time   TIMESTAMP    NOT NULL DEFAULT NOW()
);

-- 2.9 见证链对齐（T6，对齐主仓 specs/aicu_witness_record.h v0.9）：ledger_record + device_ledger_anchor
-- 对齐主仓 specs/aicu_witness_record.h（v0.9 正式规范，方向 A 草案升 specs）；仅承接 CRITICAL 子集，不碰基础冻结表 trace_flow
-- 哈希算法：SHA-256 占位（specs v0.9 §3.4），真机 SM2/SM3 国密合规后启用
CREATE TABLE IF NOT EXISTS ledger_record (
    id              BIGSERIAL   PRIMARY KEY,
    device_id       VARCHAR(64) NOT NULL,
    seq             BIGINT      NOT NULL,
    version         INT         NOT NULL DEFAULT 1,
    ts_uptime_ms    BIGINT      NOT NULL,
    ts_utc          BIGINT      NOT NULL DEFAULT 0,
    clock_trust     INT         NOT NULL DEFAULT 0,
    len             INT         NOT NULL DEFAULT 0,
    prev_hash       CHAR(64)    NOT NULL DEFAULT '',
    hash            CHAR(64)    NOT NULL,
    impl_id         INT         NOT NULL DEFAULT 3,
    impl_build_tag  VARCHAR(16) NOT NULL DEFAULT '',
    config_hash     CHAR(16)    NOT NULL DEFAULT '',
    biz_flow_id     VARCHAR(64) NOT NULL DEFAULT '',
    client_req_id   VARCHAR(64) NOT NULL DEFAULT '',
    amount_fen      BIGINT      NOT NULL DEFAULT 0,
    pay_type        VARCHAR(32) NOT NULL DEFAULT '',
    flow_state      VARCHAR(32) NOT NULL DEFAULT '',
    txn_result      VARCHAR(32) NOT NULL DEFAULT '',
    received_at     TIMESTAMP   NOT NULL DEFAULT NOW(),
    UNIQUE (device_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_ledger_record_device     ON ledger_record(device_id);
CREATE INDEX IF NOT EXISTS idx_ledger_record_hash       ON ledger_record(hash);
CREATE INDEX IF NOT EXISTS idx_ledger_record_biz_flow  ON ledger_record(biz_flow_id);

-- 云端链锚点（方向 A §3.5；与 cane C2 本地 FRAM 锚点语义对等）
-- 续验从 chain_tail 起；断链 verdict<0 → 对账终止绝不放行（T4 §4.2）
CREATE TABLE IF NOT EXISTS device_ledger_anchor (
    device_id       VARCHAR(64) PRIMARY KEY,
    chain_tail_hash CHAR(64)    NOT NULL DEFAULT '',
    chain_tail_seq  BIGINT      NOT NULL DEFAULT 0,
    updated_at      TIMESTAMP   NOT NULL DEFAULT NOW()
);

-- 2.10 见证链举证层公钥表（T4 §3.2 / §6）：pubkey_idx → verify_key
-- 云端持验签公钥（非设备私钥）；按 pubkey_idx 支持多密钥/轮换（cane C6 已预留）
-- alg='hmac-sha256-sim' 为 PC 雏形占位（SHA-256 密钥化哈希模拟 SM2）；真机 SM2 合规后启用 alg='sm2'
CREATE TABLE IF NOT EXISTS cane_verify (
    pubkey_idx   INT         PRIMARY KEY,
    verify_key   VARCHAR(128) NOT NULL,
    alg          VARCHAR(16) NOT NULL DEFAULT 'hmac-sha256-sim',
    status       VARCHAR(16) NOT NULL DEFAULT 'active',
    create_time  TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time  TIMESTAMP   NOT NULL DEFAULT NOW()
);

COMMIT;

-- =====================================================================
-- 三、初始化种子数据（全部 ON CONFLICT DO NOTHING，幂等可重跑）
-- =====================================================================
-- 统一测试密码：Bizflow@2026
-- bcrypt hash 生成方式：
--   golang.org/x/crypto/bcrypt  cost=10  →
--   $2a$10$BF/bxlgrblBXrSVr9e15AOjG4oEkm3q7.nif5YfgUenRMCJi.04OS
--   （已通过 bcrypt.CompareHashAndPassword 验证可登录）

INSERT INTO tenant (tenant_id, tenant_code, tenant_name, tenant_type, parent_tenant_id, merge_parent_tenant_id, merge_status, status)
VALUES
  (1, 'MALL_001',   '华贸广场总公司',           'mall_self',  NULL,  NULL,   'normal', 'active'),
  (2, 'SHOP_001',   '华贸星巴克咖啡',           'external_op', 1,     1,      'normal', 'active'),
  (3, 'SHOP_002',   '华贸喜茶',                 'external_op', 1,     1,      'normal', 'active'),
  (4, 'SHOP_LEGACY','华贸老王小吃店（已合并）',  'external_op', 1,     1,      'merged', 'active')
ON CONFLICT (tenant_code) DO NOTHING;
SELECT setval(pg_get_serial_sequence('tenant','tenant_id'), GREATEST((SELECT MAX(tenant_id) FROM tenant), 4), true);

-- 测试设备
INSERT INTO device_info (device_id, device_code, device_name, device_type, status, store_id, pos_no)
VALUES
  ('DEV_MALL_001', 'POS-STARBUCKS-01', '星巴克1号POS机',      'pos', 'active', 'STORE_001', '01'),
  ('DEV_SHOP_002', 'POS-HEYTEA-01',    '喜茶1号POS机',         'pos', 'active', 'STORE_002', '01'),
  ('DEV_LEGACY',   'POS-LEGACY-01',    '老王小吃店历史POS机',  'pos', 'active', 'STORE_LEGACY', '01')
ON CONFLICT (device_id) DO NOTHING;

-- 设备密钥（第一阶段验签用；密钥值 hex 字符串即可，生产环境 32 字节安全随机数）
INSERT INTO device_secret (device_id, device_secret, status)
VALUES
  ('DEV_MALL_001', 'secret-starbucks-01-xkcd-1234567890abcdef1234567890abcdef1234567890', 'active'),
  ('DEV_SHOP_002', 'secret-heytea-01-xkcd-1234567890abcdef1234567890abcdef1234567890',    'active'),
  ('DEV_LEGACY',   'secret-legacy-01-xkcd-1234567890abcdef1234567890abcdef1234567890',    'active')
ON CONFLICT (device_id) DO NOTHING;

-- 设备归属（当前）
INSERT INTO device_tenant_bind (device_id, tenant_id)
VALUES
  ('DEV_MALL_001', 2),   -- 星巴克
  ('DEV_SHOP_002', 3),   -- 喜茶
  ('DEV_LEGACY',   4)    -- 老王小吃店（已合并，TenantRouter 将拦截新建交易）
ON CONFLICT (device_id) DO NOTHING;

-- 过户日志：初始绑定（old_tenant_id=NULL，valid_to=NULL 当前生效）
INSERT INTO device_tenant_bind_log (device_id, old_tenant_id, new_tenant_id, operator, valid_from, valid_to)
VALUES
  ('DEV_MALL_001', NULL, 2, 'seed_init', NOW() - INTERVAL '30 day', NULL),
  ('DEV_SHOP_002', NULL, 3, 'seed_init', NOW() - INTERVAL '30 day', NULL),
  ('DEV_LEGACY',   NULL, 4, 'seed_init', NOW() - INTERVAL '365 day', NULL)
ON CONFLICT DO NOTHING;

-- 用户（4 个典型账号，统一初始密码 Bizflow@2026，bcrypt cost=10）
INSERT INTO sys_user (user_id, account, password_hash, status)
VALUES
  (1, 'mall_admin',   '$2a$10$BF/bxlgrblBXrSVr9e15AOjG4oEkm3q7.nif5YfgUenRMCJi.04OS', 'active'),
  (2, 'supervisor',   '$2a$10$BF/bxlgrblBXrSVr9e15AOjG4oEkm3q7.nif5YfgUenRMCJi.04OS', 'active'),
  (3, 'merchant_01',  '$2a$10$BF/bxlgrblBXrSVr9e15AOjG4oEkm3q7.nif5YfgUenRMCJi.04OS', 'active'),
  (4, 'legacy_user',  '$2a$10$BF/bxlgrblBXrSVr9e15AOjG4oEkm3q7.nif5YfgUenRMCJi.04OS', 'active')
ON CONFLICT (account) DO NOTHING;
SELECT setval(pg_get_serial_sequence('sys_user','user_id'), GREATEST((SELECT MAX(user_id) FROM sys_user), 4), true);

-- 用户-租户-角色（满足 UNIQUE(user_id, tenant_id)）
INSERT INTO sys_user_tenant_role (id, user_id, tenant_id, role_code)
VALUES
  (1, 1, 1, 'mall_admin'),      -- 商场超管：挂载在商场租户
  (2, 2, 1, 'supervisor'),      -- 监管：挂载在商场租户（跨租户只读）
  (3, 3, 2, 'merchant'),        -- 星巴克商户
  (4, 3, 3, 'merchant'),        -- 同一用户也可以管喜茶（演示多租户多角色）
  (5, 4, 4, 'legacy_readonly')  -- 老王小吃店：legacy_readonly（只读历史）
ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('sys_user_tenant_role','id'), GREATEST((SELECT MAX(id) FROM sys_user_tenant_role), 5), true);
