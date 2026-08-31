# BizFlow 第一阶段 DDL 草案（交豆包审）

> 草案方：Trae　审核方：豆包
> 依据：[BizFlow第一阶段开工最终定稿.md](file:///e:/code/bscode/BizFlow第一阶段开工最终定稿.md)
> 数据库：PostgreSQL　命名：snake_case
> 红线：基础表冻结不可改；扩展表承载租户/合并/权限维度。

---

## 设计总原则

1. **基础表（4 张）**：`trace_flow` / `device_info` / `work_order` / `stat_summary`。一旦上线，禁止 DDL 变更字段。**均不带 tenant_id**。
2. **扩展表（7 张）**：承载租户、快照、当前归属、过户日志、租户统计、用户、用户-租户-角色。均带 tenant_id（除 sys_user 外）。
3. **合并扩展字段**并入 `tenant` 表（merge_parent_tenant_id / merge_time / merge_status），不单独建表。
4. **基础表租户过滤**：service 层手写 JOIN `biz_flow_map` 快照，禁止 GORM 自动 scope。
5. **biz_flow_map**：只增不改，永久只读。
6. 所有时间字段统一 `TIMESTAMP`，默认 `NOW()`；金额 `DECIMAL(12,2)`；主键 `BIGSERIAL` 或业务唯一键。

---

## 一、基础表（冻结）

### 1.1 trace_flow（收银流水）

```sql
CREATE TABLE trace_flow (
    flow_id        BIGSERIAL    PRIMARY KEY,
    biz_flow_id    VARCHAR(64)  NOT NULL UNIQUE,                 -- 幂等键，全局唯一
    device_id      VARCHAR(64)  NOT NULL,
    amount         DECIMAL(12,2) NOT NULL,
    pay_type       VARCHAR(32)  NOT NULL,                       -- cash/wechat/alipay/card/...
    status         VARCHAR(32)  NOT NULL,                       -- pending/paid/done/abnormal
    biz_step       INT          NOT NULL,                       -- 状态机当前步骤
    operator       VARCHAR(64),
    complete_time  TIMESTAMP,
    create_time    TIMESTAMP    NOT NULL DEFAULT NOW(),
    update_time    TIMESTAMP    NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_trace_flow_device      ON trace_flow(device_id);
CREATE INDEX idx_trace_flow_status      ON trace_flow(status);
CREATE INDEX idx_trace_flow_create_time ON trace_flow(create_time);
```

> 无 tenant_id。租户过滤走 `JOIN biz_flow_map ON biz_flow_map.trace_flow_id = trace_flow.flow_id`。

### 1.2 device_info（设备）

```sql
CREATE TABLE device_info (
    device_id     VARCHAR(64) PRIMARY KEY,
    device_code   VARCHAR(64) NOT NULL UNIQUE,
    device_name   VARCHAR(128),
    device_type   VARCHAR(32),                                  -- pos/scale/kiosk
    status        VARCHAR(32) NOT NULL DEFAULT 'active',        -- active/disabled/scrapped
    store_id      VARCHAR(64),
    pos_no        VARCHAR(32),
    create_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time   TIMESTAMP   NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_device_info_status ON device_info(status);
```

> 无 tenant_id。当前归属在 `device_tenant_bind`。

### 1.3 work_order（工单）

```sql
CREATE TABLE work_order (
    order_id    BIGSERIAL   PRIMARY KEY,
    biz_flow_id VARCHAR(64) NOT NULL,
    device_id   VARCHAR(64) NOT NULL,
    order_type  VARCHAR(32) NOT NULL,                           -- refund/print/exception/...
    status      VARCHAR(32) NOT NULL,                           -- open/done/cancel
    content     TEXT,
    create_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_work_order_biz_flow ON work_order(biz_flow_id);
CREATE INDEX idx_work_order_device   ON work_order(device_id);
```

### 1.4 stat_summary（原始统计沉淀，冻结）

```sql
CREATE TABLE stat_summary (
    summary_id  BIGSERIAL     PRIMARY KEY,
    stat_date   DATE          NOT NULL,
    stat_type   VARCHAR(32)  NOT NULL,
    stat_value  DECIMAL(15,2) NOT NULL,
    create_time TIMESTAMP     NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_stat_summary_date_type ON stat_summary(stat_date, stat_type);
```

> 无 tenant_id、无租户过滤。仅底层原始沉淀。租户维度统计走 `stat_summary_tenant`。

---

## 二、扩展表

### 2.1 tenant（租户，含合并扩展字段）

```sql
CREATE TABLE tenant (
    tenant_id              BIGSERIAL   PRIMARY KEY,
    tenant_code            VARCHAR(64) NOT NULL UNIQUE,
    tenant_name            VARCHAR(128) NOT NULL,
    tenant_type            VARCHAR(32) NOT NULL,                 -- mall_self/external_op
    parent_tenant_id       BIGINT,                              -- 上级租户（子租户→商场）
    merge_parent_tenant_id BIGINT,                              -- 合并归属主体
    merge_time             TIMESTAMP,
    merge_status           VARCHAR(32) NOT NULL DEFAULT 'normal', -- normal/merged
    status                 VARCHAR(32) NOT NULL DEFAULT 'active', -- active/disabled
    create_time            TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time            TIMESTAMP   NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_tenant_type        ON tenant(tenant_type);
CREATE INDEX idx_tenant_parent      ON tenant(parent_tenant_id);
CREATE INDEX idx_tenant_merge_parent ON tenant(merge_parent_tenant_id);
```

> 约束：`merge_status='merged'` 时业务路由拦截，禁止新建交易（代码层路由做拦截，不依赖数据库约束）。

### 2.2 biz_flow_map（交易快照，只读封存）

```sql
CREATE TABLE biz_flow_map (
    biz_flow_id    VARCHAR(64) PRIMARY KEY,                      -- 与 trace_flow.biz_flow_id 对应
    tenant_id      BIGINT      NOT NULL,                         -- 交易发生时刻的归属（快照）
    device_id      VARCHAR(64) NOT NULL,
    trace_flow_id  BIGINT      NOT NULL,                         -- 关联基础表 trace_flow.flow_id
    snapshot_time  TIMESTAMP   NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_biz_flow_map_tenant       ON biz_flow_map(tenant_id);
CREATE INDEX idx_biz_flow_map_device      ON biz_flow_map(device_id);
CREATE INDEX idx_biz_flow_map_trace_flow  ON biz_flow_map(trace_flow_id);
CREATE INDEX idx_biz_flow_map_snapshot_time ON biz_flow_map(snapshot_time);
```

> 写入时机：创建 biz_flow_id 时一次性生成。**禁止 UPDATE / DELETE**，由 Repository 层封装约束、不暴露 update/delete 接口，不用数据库触发器。历史过滤/对账/保险幂等均读此表。

### 2.3 device_tenant_bind（当前归属，单设备单条）

```sql
CREATE TABLE device_tenant_bind (
    device_id   VARCHAR(64) PRIMARY KEY,                         -- 单设备单条
    tenant_id   BIGINT      NOT NULL,                            -- 当前生效归属
    bind_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_device_tenant_bind_tenant ON device_tenant_bind(tenant_id);
```

> 仅用于新交易实时路由。合并/过户只改此表。每次更新必须同步插入一条 `device_tenant_bind_log` 日志，代码层强制，不能只改主表忘记写日志。

### 2.4 device_tenant_bind_log（过户日志）

```sql
CREATE TABLE device_tenant_bind_log (
    log_id         BIGSERIAL   PRIMARY KEY,
    device_id      VARCHAR(64) NOT NULL,
    old_tenant_id  BIGINT,                                       -- 首次绑定为 NULL
    new_tenant_id  BIGINT      NOT NULL,
    operate_time   TIMESTAMP   NOT NULL DEFAULT NOW(),
    operator       VARCHAR(64),
    valid_from     TIMESTAMP   NOT NULL,
    valid_to       TIMESTAMP                                     -- NULL = 当前生效
);

CREATE INDEX idx_bind_log_device      ON device_tenant_bind_log(device_id);
CREATE INDEX idx_bind_log_valid_range ON device_tenant_bind_log(valid_from, valid_to);
```

> 审计空档期归属链。每次过户追加一条。最新一条记录 `valid_to=NULL` 代表当前生效。

### 2.5 stat_summary_tenant（租户维度统计）

```sql
CREATE TABLE stat_summary_tenant (
    summary_id            BIGSERIAL     PRIMARY KEY,
    tenant_id             BIGINT       NOT NULL,
    merge_parent_tenant_id BIGINT,                               -- 便于商场汇总子租户
    stat_date             DATE         NOT NULL,
    stat_type             VARCHAR(32)  NOT NULL,
    stat_value            DECIMAL(15,2) NOT NULL,
    create_time           TIMESTAMP    NOT NULL DEFAULT NOW(),
    update_time           TIMESTAMP    NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sst_tenant_date ON stat_summary_tenant(tenant_id, stat_date);
CREATE INDEX idx_sst_merge_parent ON stat_summary_tenant(merge_parent_tenant_id);
```

### 2.6 sys_user（用户）

```sql
CREATE TABLE sys_user (
    user_id        BIGSERIAL   PRIMARY KEY,
    account        VARCHAR(64) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    status         VARCHAR(32) NOT NULL DEFAULT 'active',
    create_time    TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time    TIMESTAMP   NOT NULL DEFAULT NOW()
);
```

### 2.7 sys_user_tenant_role（用户-租户-角色）

```sql
CREATE TABLE sys_user_tenant_role (
    id          BIGSERIAL   PRIMARY KEY,
    user_id     BIGINT      NOT NULL,
    tenant_id   BIGINT      NOT NULL,
    role_code   VARCHAR(32) NOT NULL,                           -- mall_admin/supervisor/merchant/legacy_readonly
    create_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    update_time TIMESTAMP   NOT NULL DEFAULT NOW(),
    UNIQUE(user_id, tenant_id)
);

CREATE INDEX idx_uutr_tenant_role ON sys_user_tenant_role(tenant_id, role_code);
```

> 一用户在不同租户可不同角色。`role_code` 固定 4 角色（详见 RBAC 草案）。
> 约束：`UNIQUE(user_id, tenant_id)` 保证同一用户在同一租户仅一条角色记录；用户在同一租户切换角色，先旧记录失效再新增，不直接更新。

---

## 三、豆包审阅定稿

- [x] ✅ 已定稿：基础 4 张表字段当前满足第一阶段最小收银闭环；退款、优惠、小票相关字段第一阶段不进基础表，放在 payload 扩展 JSON，后续迭代评估。
- [x] ✅ 已定稿：扩展 7 张表设计认可。
- [x] ✅ 已定稿：`biz_flow_map` 禁止 UPDATE/DELETE 不用数据库触发器，改为 Repository 层应用层封装约束只读、不暴露 update/delete 接口。
- [x] ✅ 已定稿：`device_tenant_bind_log` 的 `valid_from/valid_to` 区间设计认可；最新一条 `valid_to=NULL` 代表当前生效。
- [x] ✅ 已定稿：合并扩展字段并入 `tenant` 表同意（不单独建合并表）；`merge_status='merged'` 时业务路由拦截禁止新建交易。
- [x] ✅ 已定稿：主键统一 BIGSERIAL；`biz_flow_id` 为业务唯一 VARCHAR 键，不换 UUID。
- [x] ✅ 已定稿：软删除——基础冻结表不加 `deleted_at`；扩展表第一阶段暂不加，后续遇到删除场景再迭代。

> Trae 倾向（已采纳）：主键统一 BIGSERIAL；biz_flow_id 为业务唯一 VARCHAR 键；基础表不加软删除（保持冻结极简），扩展表视情况加。
