# BizFlow MVP · 协议与 UI 契约（唯一事实源）

> 这份文件是后端 `server.js` 与前端 `public/*` 之间的**唯一契约**。两边都必须严格按此实现；有歧义时以本文为准，不得自行发明字段。

## 0. 运行形态

- 位置：本 MVP 现位于 `bizflow-server` 仓的 `mvp/` 子目录（`E:\code\AICU-SS\bizflow-server\mvp\`）。下文所有相对路径（`server.js`、`public/*`、`data/`、`migrations/`）都相对这个目录；代码内部一律按 `__dirname` 定位，与启动时的工作目录无关。
- 单进程 Node（**零 npm 依赖**）：`server.js` 同时做静态文件服务与 WebSocket 服务（`/ws`，手写 RFC6455）。
- 浏览器多标签页 = 多台设备。每页在 `sessionStorage` 里记住自己的 `device_id`（不同标签页互不影响）。
- **禁止任何外部网络资源**（无 CDN、无 Google Fonts、无图标库），全部内联或本地文件。

## 1. 语义来源（必须在界面上写明出处）

| 能力 | 来源（bizflow-server） |
|---|---|
| 步进表 Pending(1)→Paid(2)→Done(3)、任意态→Abnormal(9) | `internal/engine/statemachine.go:12-17`、`internal/service/state_machine.go:11-22` |
| 幂等空操作（当前步==目标步，或已 Done 又收到 <Done 的推进） | `internal/service/cashier.go:136-142` |
| CAS 推进（`WHERE biz_step = 期望值`，未命中 → `ErrStepConflict`） | `internal/service/repo.go:133-135` |
| HMAC-SHA256 签名域 = `biz_flow_id+client_req_id+device_id+ts+nonce`（**无分隔符**） | `internal/mqtt/verify.go:52-57` |
| ts 窗口 ±300s、nonce TTL 600s | `internal/mqtt/verify.go:14,41-50`；`internal/handler/reconcile.go:61` |
| 记录哈希布局 `prev(32)‖ver(1)‖seq(4)‖tsUp(8)‖tsUtc(8)‖trust(1)‖len(4)‖impl(1)‖buildTag‖cfgHash(32)‖biz‖req‖amt(8)‖payType‖state‖result` | `internal/ledger/ledger.go:56-80` |
| 创世 `SHA256(device_id + "genesis")` | `internal/ledger/ledger.go:103-106` |
| 续链条件 `prev==tail_hash 且 seq==tail_seq+1` | `internal/ledger/ledger.go:86-97` |
| 钩子链顺序 保险→统计→对账；异常落 `abnormal_hook` 工单不中断 | `internal/service/hook.go:22-62` |
| 三类留痕守住 `(biz_flow_id, order_type)` | `internal/service/hook.go:96-197,301-333` |

## 2. 术语与固定数据

- 租户：`T1`「晨光便利店」（mall_self，商场一层）、`T2`「海味档」（external_op，商场二层）。
- 设备：`DEV-A1`/`DEV-A2` → T1；`DEV-B1`/`DEV-B2` → T2；另有 `DEV-X9`「未注册设备」（不在册，仅用于 H-01 实验）。
- 每台设备有 `secret`（界面可见，因为本 MVP 模拟的就是设备本体）。未注册设备无 secret。
- `biz_flow_id` 格式 `BF<yyyyMMdd><13位毫秒><3位随机>`（MVP 简化，不实现雪花）。

## 3. 加密原语（前后端必须逐字节一致）

全部用 **UTF-8 字节**、`hex` 小写输出。

### 3.1 签名

```
signInput(mode, env, body):
  缺陷模式(H03=true)  → env.biz_flow_id + env.client_req_id + env.device_id + env.ts + env.nonce      // 原仓字符串直接拼接，无分隔符，不含载荷
  正确模式(H03=false) → "BFV2|" + L(env.biz_flow_id) + L(env.client_req_id) + L(env.device_id) + L(String(env.ts)) + L(env.nonce) + L(digest)
  其中 L(s) = utf8字节数 + ":" + s，字段间用 "|" 连接；digest = body.records 存在时 payloadDigest(records)，否则 ""
sign = hex(HMAC-SHA256(device_secret, signInput))
```

> 注意：缺陷模式下 `env.biz_flow_id`/`env.client_req_id` 对 `ledger.ingest` 传空串（原仓 `verifyHMAC(c, req.DeviceID, "", "", ...)`，`internal/handler/reconcile.go:133`）。

### 3.2 载荷摘要

```
payloadDigest(records) = hex(SHA256( records.map(r => [r.seq,r.biz_flow_id,r.client_req_id,r.amount_fen,r.pay_type,r.flow_state,r.txn_result,r.prev_hash,r.hash].join("~")).join(";") ))
```

### 3.3 记录哈希

入参字段与顺序固定（见 §1 布局）：

```
prev_hash(32B, hex→bytes) ‖ version(1) ‖ seq(4,BE) ‖ ts_uptime_ms(8,BE) ‖ ts_utc(8,BE) ‖ clock_trust(1)
‖ len(4,BE) ‖ impl_id(1) ‖ impl_build_tag ‖ config_hash(32B,hex→bytes)
‖ biz_flow_id ‖ client_req_id ‖ amount_fen(8,BE) ‖ pay_type ‖ flow_state ‖ txn_result
```

- **正确模式（H11=false）**：四个变长串（buildTag/biz/req/payType/state/result）每段前缀 `4字节BE长度`；`prev_hash`/`config_hash` 非法 hex → **直接报错 `HASH_INPUT_INVALID`**（不静默跳过）。
- **缺陷模式（H11=true）**：变长串直接拼字节、无长度前缀；`prev_hash`/`config_hash` 非法 hex → **静默丢弃该段**（`internal/ledger/ledger.go:44-51`）。

## 4. WebSocket 消息

连接地址：`ws://<host>/ws`。所有消息为单行 JSON。

### 4.1 客户端 → 服务端

| t | 字段 | 说明 |
|---|---|---|
| `hello` | `device_id` | 绑页设备，服务端回 `welcome` |
| `mode.set` | `flags:{H01..H11:boolean}` | 全局缺陷开关（任一页可改，广播全页） |
| `lab.reset` | — | 清空流水/账本/工单/统计/日志，保留 mode |
| `flow.init` | `req, env, body:{client_req_id,amount_fen,pay_type,operator}` | 开单 |
| `flow.step` | `req, env, body:{biz_flow_id,to_step}` | **MVP 调试台新增**（原仓无此端点），用于单步推进 |
| `msg.confirm` | `req, env, body:{device_id,biz_flow_id,client_req_id,data}` | 设备确认：Paid→Done 连推 + 触发钩子链 |
| `msg.status` | `req, env, body:{device_id,biz_flow_id,data}` | 状态上报：只落 `status_report` 工单 |
| `msg.abnormal` | `req, env, body:{device_id,biz_flow_id,data}` | 置异常 + 工单 |
| `reconcile.query` | `req, env, body:{device_id,biz_flow_id}` | 对账举证口 |
| `ledger.ingest` | `req, env, body:{device_id,records:[...]}` | 见证记录上送 |
| `ledger.racing_ingest` | `req, body:{device_id,count}` | 服务端内部并发摄入（H-09 实验专用，不签名） |
| `hash.lab` | `req, body:{a:{biz_flow_id,client_req_id}, b:{...}}` | 哈希碰撞实验（H-11） |
| `flow.list` | `req` | 用户面查询，仅返回本页设备所属租户的流水 |
| `state.get` | `req` | 主动拉全量状态 |
| `ping` | `ts` | 心跳 |

`env` 结构：`{device_id, topic_device?, ts, nonce, sign, biz_flow_id?, client_req_id?}`
- `topic_device` 缺省 = `device_id`（H-05 实验用它制造「主题槽位 ≠ 载荷设备」）。
- `ts` = 秒级 Unix 时间；`nonce` = 客户端生成，正确模式必须 ≥8 字符。

`records[i]` 结构：
```json
{"version":1,"seq":1,"ts_uptime_ms":123456,"ts_utc":1767225600,"clock_trust":0,"len":64,
 "impl_id":3,"impl_build_tag":"bizflow-mvp","config_hash":"<16 hex>",
 "biz_flow_id":"BF...","client_req_id":"r-1","amount_fen":10000,"pay_type":"wx",
 "flow_state":"done","txn_result":"ok","prev_hash":"<64 hex>","hash":"<64 hex>"}
```

> ⚠️ `impl_build_tag` 的字面量就是 `"bizflow-mvp"`，**它属于哈希域，不是路径**。目录搬到 `mvp/` 后也没有改它——改它会让已落库的记录哈希对不上、旧链尾续不上。不要"顺手改成 mvp"。

### 4.2 服务端 → 客户端

| t | 字段 | 说明 |
|---|---|---|
| `welcome` | `you:{device_id,tenant_id,tenant_name}, mode, state` | 连接后首帧 |
| `state` | `state` | 任何变更后全量广播（含日志） |
| `mode` | `mode` | 开关变更 |
| `ack` | `req, ok, code, msg, data?` | 与请求的 `req` 对应 |
| `error` | `msg` | 协议级错误 |

`state` 结构：

```json
{
  "now": 1767225600000,
  "mode": {"H01":false,"H02":false,"H03":false,"H04":false,"H05":false,"H06":false,"H07":false,"H09":false,"H11":false},
  "you": {"device_id":"DEV-A1","tenant_id":"T1"},
  "devices": [{"id":"DEV-A1","name":"收银台 A1","tenant_id":"T1","tenant_name":"晨光便利店","secret":"sk-a1-...","registered":true}],
  "tenants": [{"id":"T1","name":"晨光便利店","type":"mall_self"}],
  "flows": [{"biz_flow_id":"BF...","client_req_id":"r-1","device_id":"DEV-A1","tenant_id":"T1",
             "amount_fen":10000,"pay_type":"wx","operator":"op-a","status":"pending","biz_step":1,
             "create_ts":1767225600000,"complete_ts":null,
             "hooks":{"insurance":0,"stat":0,"reconcile":0}}],
  "workorders": [{"wo_id":1,"biz_flow_id":"BF...","device_id":"DEV-A1","order_type":"stat","status":"done","content":"...","ts":1767225600000}],
  "ledger": {"DEV-A1": {"anchor":{"hash":"<64hex>","seq":0},
                        "records":[{"seq":1,"hash":"...","prev_hash":"...","biz_flow_id":"BF...","amount_fen":10000,
                                    "flow_state":"done","txn_result":"ok","clock_trust":0,"algo":"v2|defect","ts_utc":1767225600}],
                        "audit":{"ok":true,"orphans":[],"gaps":[]}}},
  "stats": [{"tenant_id":"T1","date":"2026-12-02","amount_fen":20000,"flows":2}],
  "insurance": [{"biz_flow_id":"BF...","count":2}],
  "counters": {"sent":12,"acked":11,"deduped":2,"rejected":3,"accepted":9,
               "steps_ok":4,"steps_blocked":2,"weights":{"total":12,"effective":4}},
  "logs": [{"seq":1,"ts":1767225600000,"level":"ok|warn|bad|info","plane":"通信|状态|权限|账本|钩子",
            "mode":"正确"|"缺陷×3", "text":"..."}]
}
```

### 4.3 返回码（`ack.code`）

`OK` · `OK_IDEMPOTENT` · `OK_NOOP`（幂等空操作）· `BAD_REQUEST` · `UNAUTHORIZED`（签名错）· `UNKNOWN_DEVICE` · `REPLAY_NONCE` · `STEP_INVALID`（跳步/乱序）· `STEP_CONFLICT`（CAS 未命中）· `FLOW_NOT_FOUND` · `DEVICE_MISMATCH`（越权）· `ANCHOR_CONFLICT` · `HASH_MISMATCH` · `HASH_INPUT_INVALID` · `FORBIDDEN_TENANT`

## 5. 缺陷开关的准确行为

| 开关 | 名称 | 打开（缺陷复现）时 | 关闭（正确语义）时 | 对应原仓位置 |
|---|---|---|---|---|
| `H01` | 未知设备跳过验签 | 设备不在册 → **跳过签名校验直接放行** | 拒绝 `UNKNOWN_DEVICE` | `handler/reconcile.go:79-82` |
| `H02` | 空 nonce 旁路 | `nonce==""` → 不做去重 | 空 nonce → `BAD_REQUEST` | `handler/reconcile.go:58-60` |
| `H03` | 签名域不含载荷 | 签名串无分隔符且不含 records 摘要 | 长度前缀 + 含 `payloadDigest` | `mqtt/verify.go:53` |
| `H04` | 举证口不校验设备归属 | `reconcile.query` 只按 `biz_flow_id` 取记录 | 记录 `device_id` 必须等于签名设备，否则 `DEVICE_MISMATCH` | `ledger_repo.go:60-63` |
| `H05` | 跨设备/跨租户推进 | `topic_device`/载荷设备/流水归属三者不比对 | 三者必须一致，否则 `DEVICE_MISMATCH` | `service/mqtt.go:89-137` |
| `H06` | 保险幂等守卫失效 | 守卫查 `order_type='insurance'` 而全链路从不写该类型 → 每次 Done 都重新投保 | 投保成功即写 `insurance` 留痕，重放不再投保 | `service/router.go:96-105` |
| `H07` | 留痕无唯一约束 | 统计守卫「查完再写」之间让位 40ms → 并发完成时**金额双计** | `(biz_flow_id,order_type)` 唯一占位，重复写入被拒 | `hook.go:135-137`、`init.sql:62` |
| `H09` | 锚点无 CAS | 读锚点与写锚点之间让位 40ms，并发摄入互相覆盖 → 链上出现孤儿记录 | 条件更新，尾值变了就 `ANCHOR_CONFLICT` | `ledger_repo.go:123-151` |
| `H11` | 哈希串无长度前缀 | 变长串直接拼接、非法 hex 静默丢弃 → `(AB,C)` 与 `(A,BC)` 同哈希 | 长度前缀 + 非法 hex 报错 | `ledger.go:43-51,70-77` |

> 让位（40ms）是**为可复现而插入的人工窗口**，真实实现里是天然竞态窗口。UI 上必须标注这一点，不得说成"真实实现就是这样"。

## 6. UI 契约（给前端实现用）

单页，无框架，无构建步骤。四区布局：

1. **顶栏**：标题「BizFlow 运营验证台」；本页设备（可切换，切换即重新 `hello`）；WS 状态灯（在线/断开/重连中）；**当前模式徽标**（`正确模式` 绿 / `缺陷复现 ×N` 红，鼠标悬停列出开启项）；总权重计数器。
2. **左栏**：我的设备卡（device_id / 租户 / secret 可显隐 / 复制）；**实验任务清单**（10 条，见 §7，完成后打勾）；**缺陷开关面板**（三组：`H01 H02 H03` 鉴权组、`H04 H05` 越权组、`H06 H07 H09 H11` 一致性组；全开/全关/重置数据）。
3. **中栏**：流水工单看板。每张卡：biz_flow_id（可复制）、金额（分→元显示）、状态徽章（Pending/Paid/Done/Abnormal）、设备与租户、钩子三个小标签（保险 n / 统计 ✓ / 对账 ✓）、操作按钮：`推进到 Paid`、`推进到 Done`、`设备确认(confirm)`、`状态上报`、`置异常`、`查对账`、`上送见证`。列表只显示本页租户的流水（用户面），另有一个「实验靶场：全租户」开关可看全部（并明确标注这是为了造越权实验，不是正常能力）。
4. **右栏**：四个折叠块 —— ①**见证链**（选中设备：锚点、记录表 seq/哈希前 8/prev 前 8/金额/审计结论）；②**工单**；③**统计与投保**（含「实际应收 vs 统计累计」对比，双计立刻可见）；④**操作日志**（每条带 `[正确]`/`[缺陷×N]` 标记与颜色）。
5. **底栏（注入条）**：`延迟(ms)`、`重复次数`、`丢弃响应`、`空 nonce`、`载荷篡改`、`断连`、`重连`、`一键乱序剧本`。注入条的状态必须在每次操作日志里体现（如「延迟 800ms」）。

交互要求：
- 每个操作成功后**必须在日志里留下服务端返回码**（`OK`/`STEP_INVALID`/`DEVICE_MISMATCH`…）。
- 失败时不仅有 toast，还要在流水卡上标记「上一次失败原因」。
- 模式切换后若已有数据，顶部显示提示条：「哈希域/签名域已切换，建议 lab.reset 后重做对照」。

## 7. 实验剧本（UI 按钮 + 自动化脚本共用）

| # | 剧本 | 期望（正确模式） | 期望（缺陷模式） |
|---|---|---|---|
| 1 | 开单 → 推进 Paid → 推进 Done | 状态 1→2→3，钩子各 1 次 | 同左 |
| 2 | 跳步：从 Pending 直接推进 Done | `STEP_INVALID`，落异常工单 | 同左（状态机不在开关内） |
| 3 | 乱序：先发 Done 再发 Paid | Done 被拒 `STEP_INVALID`，Paid 成功 | 同左 |
| 4 | 重复投递：同一 confirm 发两次 | 第二次 `REPLAY_NONCE` | 第二次 `OK_NOOP`，且（若 H06 开）投保次数 +1 |
| 5 | 断连重投：断网时发 confirm，重连自动重投 | 首次送达即成功；重投被 `REPLAY_NONCE` 拦 | 重投被再次处理 |
| 6 | 未注册设备 `DEV-X9` 发 ingest | `UNKNOWN_DEVICE` | 接受，账本出现该设备链 |
| 7 | 跨设备读对账：用 DEV-B1 查 DEV-A1 的流水 | `DEVICE_MISMATCH` | 返回 proof（泄漏） |
| 8 | 跨设备推进：用 DEV-B1 的签名确认 DEV-A1 的流水 | `DEVICE_MISMATCH` | 状态被推进（越权成功） |
| 9 | 载荷篡改：上送时把记录换成另一笔流水 | `UNAUTHORIZED`（摘要不符） | 接受（签名域不含载荷） |
| 10 | 并发完成同一笔（两次 confirm 同时到） | 统计金额 = 单倍 | 统计金额 = 双倍（H07） |
| 11 | 并发摄入两条同 prev 记录 | 第二条 `ANCHOR_CONFLICT` | 两条都 accepted，链条审计出孤儿 |
| 12 | 哈希碰撞：`(AB,C)` vs `(A,BC)` | 两个哈希不同 | 两个哈希相同 |

## 8. 前端不得做的事

- 不得在前端自行判定状态机/权限（必须以后端 `ack` 与 `state` 为准），前端只做展示与提示。
- 不得用 `BroadcastChannel`、`localStorage` 事件冒充跨设备通信。
- 不得把 `secret` 明文写进 `localStorage`（用 `sessionStorage`）。
- 不得引入任何外部依赖或网络资源。
---

# 第二轮增补（本地交易中心简易版）

> 第二节的固定设备表新增一台 `DEV-GAME`（T1「小游戏接入端」，secret `sk-game-5e1c8b73a0`）。
> 本轮新增的全部能力以 `/api/v1` 为唯一对外接口；WS（§4）退化为**操作台专用调试协议**，第三方接入不得依赖。

## 9. 存储契约（SQLite 单文件）

- 库文件 `data/bizflow.db`，`PRAGMA journal_mode=WAL`、`synchronous=NORMAL`、`busy_timeout=5000`、`foreign_keys=ON`。
- 迁移：`migrations/NNN_*.sql` 按文件名升序执行；每个迁移一个 `BEGIN IMMEDIATE`，成功后把文件名写进 `schema_migrations`。启动时跳过已应用版本，**重复启动不会重跑**。
- 业务数据一律落库（订单/余额/库存/道具/账本/链尾/nonce/工单/日统计/广告事件/结算）；内存只留开关、日志环形缓冲、观测计数（这些重启归零，属观测口径而非业务数据）。
- 写事务统一 `BEGIN IMMEDIATE`；业务失败用「抛带 payload 的错误 → ROLLBACK」而不是先写一半再补救。

### 9.1 事务边界（改代码时必须守住）

| 操作 | 同一事务内必须完成的事 |
|---|---|
| 下单 | 幂等前置查询 → 条件扣库存（`stock >= qty`）→ 插入订单 |
| 支付 | 条件扣余额（`balance_fen >= amount`）→ 插入道具 → `1→2` CAS → `2→3` CAS → 插账本记录 → 推进链尾锚点（`WHERE tail_seq = 旧值`） |
| 退款 | 插退款单 → 回补余额 → 回补库存 → 订单 `3→9` CAS → 写退款工单 → 插账本记录 → 推进锚点 |

账本追加失败（`ANCHOR_CONFLICT` / 唯一索引冲突）必须**整笔回滚**，不允许「钱扣了账没上」。

## 10. HTTP 契约（/api/v1）

鉴权头与签名式见 README 第五节；`pathname` 是带 `/api/v1` 前缀的完整路径（`/api/v1/catalog`），不含 query；GET 的 `rawBody` 为空串。

请求体一律 JSON，响应一律 `{ok, code?, msg?, data?}`；**GET 也返回 `code:'OK'`**（前端据此判定，不再靠猜）。

| 接口 | 幂等依据 | 事务 | 备注 |
|---|---|---|---|
| `GET /catalog` | — | 只读 | 只返回**签名设备所属租户**的商品（M0 起不再写死 T1） |
| `GET /account/{id}` | — | 只读 | 含 `items[]`（已发道具）；租户不符按 404 |
| `POST /orders` | `UNIQUE(device_id, client_req_id)` | 是 | 命中已有单返回 `OK_IDEMPOTENT`，**不再扣库存**；租户取签名设备，商品须同租户 |
| `GET /orders/{id}` | — | 只读 | 单号取单；租户不符按 404 |
| `POST /orders/{id}/pay` | 状态机 + CAS | 是 | 设备归属不符（非 H05）返回 `DEVICE_MISMATCH` |
| `POST /orders/{id}/refund` | `UNIQUE(refund.client_req_id)` | 是 | 仅 `step=3` 可退 |
| `POST /account/{id}/credit` | `ledger_record(device_id, client_req_id)` | 是 | 入账，租户不符 404 |
| `GET /merchants` | — | 只读 | 本租户商户目录（M0） |
| `POST /exits` | `UNIQUE(device_id, client_req_id)` | 是 | 开出口，返回 `token` + `portal_url`（`EX1.<b64url>.<hmac16>`） |
| `GET /exits`、`GET /exits/{id}` | — | 只读 | 出口状态 + 流水汇总 |
| `POST /exits/{id}/close` | 状态机 | 是 | 有已支付流水 → COMPLETED，否则 ABANDONED；签发设备以外返回 `DEVICE_MISMATCH` |
| `GET /portal/{token}` | — | — | **免签**门户页（HTML），一次性，结束即失效 |
| `POST /portal/{token}/buy` | `UNIQUE(device_id, client_req_id)` | 是 | 代玩家下单 + 即时结算；`EXIT_CLOSED` / `EXIT_NOT_FOUND` |
| `POST /portal/{token}/checkout` | `UNIQUE(device_id, client_req_id)`（结账会话） | 是 | **M1**：一次结账多件（`items:[{product_id,qty}]`）→ 建会话 → 入车 → 付款；同 reqid 重放返回 `OK_IDEMPOTENT`；任一件失败即取消回补库存并回 `OUT_OF_STOCK`/`INSUFFICIENT_BALANCE` |
| `POST /portal/{token}/close`、`GET /portal/{token}/state` | — | 是 / 只读 | 关闭与状态查询 |
| `POST /checkouts` | `UNIQUE(device_id, client_req_id)` | 是 | **M1** 开结账会话（购物车）；账户须同租户 |
| `GET /checkouts`、`GET /checkouts/{id}` | — | 只读 | 会话 + 车内条目（`items[]`），金额按快照价重算 |
| `POST /checkouts/{id}/items` | PK(`checkout_id`,`product_id`) | 是 | **M1** 入车：**当场条件扣库存**，同款 UPSERT 累加 qty；`OUT_OF_STOCK` / `PRODUCT_OFF` |
| `POST /checkouts/{id}/items/remove` | — | 是 | **M1** 出车：回补库存 |
| `POST /checkouts/{id}/pay` | 会话 CAS `OPEN→PAID` | 是 | **M1** 一次扣款 + 逐件发道具 + 一条聚合流水（`product_id` 空）+ 一条账本记录；重复付款返回 `OK_IDEMPOTENT` 不二次扣款；跨设备 `DEVICE_MISMATCH` |
| `POST /checkouts/{id}/cancel` | 状态机 | 是 | **M1** 回补全部库存；`PAID` 会话不可取消（`CHECKOUT_PAID`），重复取消幂等 |
| `GET /ad/slots` | — | 只读 | 广告位 + 在投活动 + 今日计数 + 结算（按租户过滤） |
| `GET /ad/campaigns` | — | 只读 | **M1** 本租户活动（含 `budget_fen` / `start_day` / `end_day` / `ad_class`） |
| `POST /ad/campaigns` | `campaign_id` 主键 | 是 | **M1** 投放写接口：广告位须属本租户且启用（`SLOT_NOT_FOUND`/`SLOT_OFF`）、`pricing` 只能 CPM/CPC、单价正整数、`ad_class` 三档、非 VIRTUAL 无 `compliance_ref` 返回 `COMPLIANCE_MISSING` |
| `POST /ad/events` | `event_id` 主键 + `UNIQUE(client_req_id)` | 是 | 重复返回 `DUPLICATE_EVENT`；非 VIRTUAL 且无 `compliance_ref` 返回 `NOT_PUBLISHABLE`；**M1** 未到排期 `CAMPAIGN_OFF`、预算打满 `BUDGET_EXHAUSTED`（都不落事件） |
| `GET /ad/stats` | — | 只读 | `?day=` 默认 UTC 今天，按租户过滤 |
| `POST /ad/settle` | `UNIQUE(slot_id, day)` | 是 | 覆盖式重算，落 `basis`；**M1** 可传 `campaign_id` 指定结算活动；结算额按剩余预算封顶并写进 `basis` |
| `GET /ad/publishable/{campaign_id}` | — | 只读 | 发布闸门判定：`publishable` / `ad_class` / `why`（`COMPLIANCE_MISSING` 等） |
| `GET /insurance/products` | — | 只读 | **M1** 本租户险种（`rate_bp` / `min_premium_fen` / `coverage_fen`） |
| `POST /policies` | `UNIQUE(tenant_id, client_req_id)` | 是 | **M1** 投保：保费 = max(最低保费, 标的金额×`rate_bp`/10000)，标的取关联已完成流水；保费**单独一条账本记录**（`txn_result='premium'`） |
| `GET /policies`、`GET /policies/{id}` | — | 只读 | 保单列表 / 明细（租户不符 404） |
| `POST /policies/{id}/claim` | 状态机 `ACTIVE→CLAIMED` | 是 | **M1** 理赔受理：只改状态 + 写 `work_order(order_type='insurance_claim')` + **M1.5** 登记 `insurance_outbox(CLAIM_SETTLE)`，**不赔付出账**；响应带 `outbox_id` 与 `claim_settlement{adapter,mode,handled,status,note}`；重复受理幂等且返回同一 `outbox_id` |
| `GET /insurance/adapter` | — | 只读 | **M1.5** 当前保险适配器自述：`name` / `mode`（`placeholder` / `external` / `external-broken`）/ `capabilities{settleClaim,voidOnRefund}` |
| `GET /insurance/outbox` | — | 只读 | **M1.5** 本租户外发队列（`kind` ∈ `CLAIM_SETTLE`/`VOID_ON_REFUND`，`status` ∈ `PENDING`/`SENT`/`FAILED`，无终态） |
| `POST /orders/{id}/refund`（补充） | 见上 | 是 | **M1.5** 退款响应增 `void_on_refund[]`（每张 `ACTIVE` 保单一条）；**保单状态保持不变**，本系统不作废、不退保费 |
| `GET /ledger/{device}` | — | 只读 | 锚点 + 记录 |
| `GET /health`、`GET /meta/schema` | — | 只读 | **免签名**，排障用 |

> `meta/schema` 的存在意义：证明「唯一索引真实存在」。返回每张表的行数与 `PRAGMA index_list`，缺陷模式打开 H07/H09 后能直接看到 `uk_wo_flow_type` / `uk_ledger_seq` 消失。

## 11. 广告计费契约（假设，可改）

> **草案指引（2026-12-15，M1 已跟进一步）**：广告**分级**（`ad_class` + `compliance_ref` 闸门）在 M0 落地；**预算与排期**在 M1 落地（`budget_fen` / `start_day` / `end_day`，未到窗口 `CAMPAIGN_OFF`、预算打满 `BUDGET_EXHAUSTED`、结算按剩余预算封顶并写进 `basis`）；投放写接口 `POST /ad/campaigns` 亦在 M1。三方分成、"责任归属随渲染位置走"的完整实施仍是方案内容，见 `doc/🟠-business/游戏收银-商户出口模拟与清结算方案-2026-12-15.md` §7.5–§7.6。

```
CPM: amount = Math.round(impressions * unit_price_fen / 1000)     // 千次曝光价
CPC: amount = clicks * unit_price_fen                             // 单次点击价
事件级: CPC 的 click 事件落 billed_fen = unit_price_fen；CPM 的 impression 落 0（结算时才算）
CPA: cpa_bp 字段预留，本轮不参与任何计算
预算封顶（M1）: amount = min(amount, max(0, budget_fen - 其他日已结算额))
```

`basis` 必须写成能被人手算复核的文本，例如
`CPM 800 分/千次 × 1249 次曝光 ÷ 1000 = 999 分（四舍五入到分）`；
被封顶时在同一行后面接 `；预算封顶：已消耗 X / 预算 Y，剩余 Z 分，按剩余结算`。

## 12. 第二轮 UI 契约

- 顶部页签：`运营操作台` / `商城` / `广告位` / `接入示例（第三方小游戏）↗`（最后一个是链接，新标签页打开 `/demo/game.html`）。
- 商城页签与广告位页签**只走 `/api/v1`**（`public/api.js` 负责签名），不掺 WS 调试协议；数据以库里为准，操作完重新拉取。
- 操作台收到 WS `state` 广播时派发 `bizflow:state` 事件，商城视图静默刷新（避免两个视图各说各话）。
- 接入示例 `public/demo/game.html` 必须**自包含**：不引用 `proto.js` / `app.js` / `api.js`，自己实现签名，证明第三方只靠「地址 + 设备号 + 密钥」就能接进来。
- 界面继续遵守：中文、无 emoji、无外部网络资源、`secret` 只进 `sessionStorage`。

## 13. 不允许的写法（第二轮同样适用）

- 不得在 Node 层用「单线程所以安全」当并发保证；并发正确性必须来自条件 UPDATE / 唯一索引 / 行级 CAS。
- 不得把缺陷模式实现成「代码里 if 一下跳过检查」——H07/H09 必须**物理 DROP 索引**，另外 7 个才走代码分支。
- 不得在文档里暗示已有撮合引擎、AppKey+player token 两层鉴权、SM2 验签、CPA 结算。
  （**M0 起接口级租户隔离与出口门户是真实能力**，可以写；但"数据分区/商户 RBAC/运营台跨租户视图"仍不许暗示。）
- 不得把 `demo/game.html` 里前端持钥的写法当成推荐接入方式（真实接入由游戏服务端代签）。
- 不得把 `/portal/<token>` 的 token 当成"可重复使用的登录态"：一次性、有 TTL、关闭即失效；token 也不落库。
- 不得在门户页放真实商业广告（`ad_class` 非 VIRTUAL）而又不落 `compliance_ref`；闸门会拦计费，别用绕过闸门的写法"先跑起来"。
- 不得在客户端算结账金额并信它：金额一律由服务端按 `checkout_item.price_fen` 快照重算；客户端只传 `product_id` + `qty`。
- 不得把"理赔受理"当成"赔付已出账"：`claim` 只改状态 + 留痕 + 登记外发，**默认 `handled=false`**；真实出账在外部系统，本系统无权宣布结果。
- 不得把 `insurance_outbox` 的 `PENDING` 当成"已退保/已赔付"：它只是"请求已排队"；也不得给这张表造 `SETTLED` 之类终态。
- 不得在退款里偷偷把保单置 `VOID` 或退保费：退款只回补余额与库存，退保由外部系统决定（`VOID_ON_REFUND` 只是通知）。
