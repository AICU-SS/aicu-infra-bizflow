# BizFlow 本地交易中心（简易版）· MVP

> 第二轮产物。第一轮是「四项能力验证器」，这一轮升级为**能被 HTML 小游戏真实接入的本地交易中心简易版**：
> 数据从内存搬到 **SQLite 单文件**，业务面从「状态机 + 账本」扩到**商城交易**与**广告投放计费**，
> 接口本轮一次定型（`/api/v1`），同时保留第一轮的四项能力验证与九个缺陷开关。
>
> 当前位置：`E:\code\AICU-SS\aicu-infra-bizflow\mvp\`（即 aicu-infra-bizflow 仓里的 `mvp/` 子目录，自 2026-12-02 起从容器根 `bizflow-mvp/` 整目录搬入）。
> 语义来源仍是同仓上层的 `internal/`（`E:\code\AICU-SS\aicu-infra-bizflow` 的 Go 实现，**只读参考，一个字节未改**）。
> 本目录是独立实现（Node），不是那个 Go 实现的分支；除本目录与根 `.gitignore` 外，不往仓里别处写任何文件。运行时数据（`data/*.db*`、`.port`、日志）不进版本控制。

---

## 一、怎么开（双击即用，不需要 npm install）

本目录现在是 `E:\code\AICU-SS\bizflow-server\mvp\`。以下两种开法都实测可用：

1. **双击 `start.cmd`**（Windows）。脚本第一行就 `cd /d "%~dp0"`，所以**从任意目录双击都可以**（桌面快捷方式、从资源管理器、先把脚本拖进别处再双击都行）。它会：
   - 找 node（PATH / 豆包运行时内置 node / Program Files 三处依次探测）；
   - 打印版本，并探测 `require('node:sqlite')` 是否可用（本机实测 **v22.23.2 免 flag 可用**，只有一条 ExperimentalWarning）；
   - 起服务，2 秒后自动打开浏览器（端口从 `%~dp0data\.port` 读，8787 被占也能打开对的那个）。
2. **命令行**：`cd` 进本目录后 `node server.js`；或者从**任何**目录 `node E:\code\AICU-SS\aicu-infra-bizflow\mvp\server.js`——库、迁移、静态目录全部按 `__dirname` 定位，与当前工作目录无关。
3. 端口被占用时服务会自动 +1 试探（8787→8792），实际端口看控制台第一行，同时写入 `data/.port`。
4. `start.cmd` 已按 **CRLF + UTF-8** 存盘（LF 换行会让 cmd 解析中文时错位），改这个文件时别把换行改回 LF。
5. 环境变量：`PORT` 改端口、`BIZFLOW_DB` 改库文件路径（相对路径按**当前工作目录**解析，建议给绝对路径）、`BIZFLOW_INSURANCE_ADAPTER` 指向外部保险适配器模块（默认留空＝占位 `stub-local`，不外发）。

**版本控制**：本目录已准备纳入 `bizflow-server` 仓（路径 `mvp/`）。`data/*.db`、`*.db-wal`、`*.db-shm`、`data/.port`、日志都不进 git——见仓根 `.gitignore`。源码、`migrations/`、`public/`、`doc/`、脚本和种子 SQL 全部可入库。

**三个入口**

| 入口 | 地址 | 用途 |
|---|---|---|
| 运营操作台 | `/` | 第一轮的四项能力 + 九个缺陷开关（缺陷/正确两态对照） |
| 商城 / 广告位 | `/` 顶部页签 | 走 `/api/v1` 真实接口的下单、支付、退款、广告上报与结算 |
| **接入示例** | `/demo/game.html` | **第三方小游戏的独立页面**：商店 + 广告位，只用 HTTP + HMAC 接入 |

**依赖**：零 npm 依赖。SQLite 用 Node 内置 `node:sqlite`（`DatabaseSync`），WAL、`BEGIN IMMEDIATE`、`busy_timeout` 全部在文件库上实测可用。
没有退回 npm 驱动，因此**用户不需要装任何东西**。

---

## 二、目录结构

```
bizflow-server/                 ← Git 仓根（本目录以 mvp/ 出现在仓里）
├─ internal/ ...                Go 实现（原仓，语义来源，只读参考）
└─ mvp/                         ← 本 MVP（本文件所在目录，仓内相对路径）
   ├─ server.js                 单进程服务端：静态文件 + /ws（手写 RFC6455）+ 挂载 /api/v1
   ├─ lib/
   │  ├─ db.js                  SQLite 开库 / 迁移执行器 / 事务(BEGIN IMMEDIATE) / 索引物理开关 / 库结构自述
   │  ├─ store.js               业务仓储：下单、结算、退款、账本、nonce、统计、广告（全部事务化）
   │  ├─ statemachine.js        状态机（Pending=1 / Paid=2 / Done=3 / Abnormal=9）
   │  └─ httpapi.js             /api/v1 显式路由表（method/path/handler 查表分发）+ HMAC 鉴权 + CORS
   ├─ migrations/
   │  ├─ 001_init.sql           18 张表
   │  ├─ 002_indexes.sql        7 个唯一索引 + 5 个查询索引
   │  └─ 003_seed.sql           种子（可重跑，全部 INSERT OR IGNORE）
   ├─ data/bizflow.db           实际库文件（WAL 会派生 -wal / -shm；三者都不进 git）
   ├─ public/
   │  ├─ index.html / app.js / style.css / proto.js   操作台（第一轮）
   │  ├─ api.js                 浏览器端签名 HTTP 客户端（商城/广告位页签用）
   │  ├─ mall.js                商城 / 广告位两个视图的交互
   │  └─ demo/game.html         ★ 第三方接入示例（自包含，不引用操作台任何脚本）
   ├─ tools/
   │  ├─ run_all.js             ★ 汇总入口：依次跑下面全部 10 个套件，逐项 PASS/FAIL + 总计，任一非零退出则汇总退出码 1
   │  ├─ ledger-hash-test.js    账本哈希黄金向量对拍（22 条，纯逻辑，不起服务）
   │  ├─ cane-parser-test.js    Cane payload 解析 + 封套映射（65 条，纯逻辑）
   │  ├─ hmac-verify-test.js    HMAC 验签 + RecordsDigest（32 条，纯逻辑）
   │  ├─ reconcile-verdict-test.js 对账三态判定 + Proof 构造（72 条，纯逻辑）
   │  ├─ experiment.js          39 条断言（第一轮 29 条 + 本轮 10 条，缺陷/正确两态；需先起一台独立服务）
   │  ├─ restart-check.js       跨进程重启持久化（15 条断言）
   │  ├─ concurrency-check.js   跨进程并发正确性（14 条断言）
   │  ├─ ad-check.js            广告计费可核账（11 条断言）
   │  ├─ game-cashier-check.js  M0 出口门户 / 租户隔离 / 广告闸门（26 条断言）
   │  └─ m1-check.js            M1/M1.5 结账 / 广告预算 / 保单 / 外发占位（47 条断言）
   ├─ doc/协议与UI契约.md       第一轮语义来源/签名/WS + 第二轮 §9–13（存储·/api/v1·计费·UI）
   ├─ doc/screenshot-*.png     商城 / 广告位 / 接入示例 / 两态取证截图
   ├─ README.md（本文）
   └─ 验证记录.md                实测数据与逐条 expected/actual
```

**路径基准**：`server.js` / `lib/db.js` / 四个验证脚本全部用 `path.join(__dirname, …)` 定位库、迁移与日志，**不依赖当前工作目录**。因此「双击 `start.cmd`」（脚本自己 `cd /d %~dp0`）和「先 cd 进 mvp/ 再 `node server.js`」两种方式等价，且能从任意目录双击。已实测（见验证记录 §九）。

---

## 三、三个域各自能做什么

### 1）存储持久化
- 单文件 SQLite，放 `data/`，可以直接用任何 SQLite 工具打开查账（推荐只读打开，服务在用 WAL 写入）。
- 迁移：`migrations/*.sql` 按文件名顺序执行，每个迁移一个 `BEGIN IMMEDIATE`，执行过的版本写进 `schema_migrations`；**重跑不会重复执行**。
- 业务数据 100% 在库里：订单、账户余额、库存、已发道具、账本记录与链尾、nonce、工单留痕、日统计、广告事件与结算。
- 内存里只留「开关状态、日志环形缓冲、观测计数（sent/acked/…）」，这些**重启即归零**，是有意为之（观测口径，不是业务数据）。

### 2）交易域（商城下单结算）
- `GET /catalog` 货架（价格、库存、状态）。
- `POST /orders` 下单：**同一事务**里条件扣库存（`UPDATE product SET stock = stock - ? WHERE stock >= ?`）+ 写订单；库存不足整笔回滚返回 `OUT_OF_STOCK`。
- `POST /orders/{id}/pay` 支付：**同一事务**里扣余额（条件更新）→ 发道具（`player_item`）→ 订单 1→2→3 两条 CAS → 追加账本记录并推进链尾锚点。任何一步失败（余额不足、状态冲突、锚点冲突）整笔回滚，不会出现「钱扣了账没上」或「道具发了钱没扣」。
- `POST /orders/{id}/refund` 退款：**同一事务**里写退款单 + 回补余额 + 回补库存 + 订单置 `step=9 / txn_result=refunded` + 追加账本。
- 幂等：`UNIQUE(device_id, client_req_id)`，重复投递返回 `OK_IDEMPOTENT` 且不再扣库存/扣钱。
- 状态机沿用第一轮：`1 Pending / 2 Paid / 3 Done / 9 Abnormal`；非法跳步 `STEP_INVALID`；`→9` 恒真。
- **不做买卖盘撮合**：`product.side`、`product.qty_unit`、`orders.side` 是**预留字段**，只是占位，没有任何撮合/挂单/撤单/成交撮合的代码或接口。看到这三个字段不要推断本系统已有撮合能力。

### 3）广告投放域
- 广告位 `ad_slot` → 活动 `ad_campaign`（计价挂在活动上：`CPM` / `CPC`）。
- 事件 `ad_event`：`impression`（曝光）/ `click`（点击），按 `event_id`（主键）与 `client_req_id`（唯一索引）**双唯一**，重复上报返回 `DUPLICATE_EVENT` 且不重复计费。
- 结算 `ad_settlement`：按（广告位, 日期）唯一，**覆盖式重算**（不是累加），落一条可手算的 `basis` 文本。
- `CPA`（成交分成）：`ad_slot.cpa_bp` / `ad_campaign.cpa_bp` 字段预留，**本轮不结算**，代码里没有 CPA 计算分支。

---

## 四、表结构（18 张，逐个说明用途）

> 金额一律用「分」的整数，不用浮点。

| 表 | 主键 / 关键约束 | 用途 |
|---|---|---|
| `meta` | `k` | 通用键值（库自述信息、预留） |
| `schema_migrations` | `version` | 已执行迁移版本与时间，启动时据此跳过 |
| `tenant` | `tenant_id` | 租户（T1 晨光便利店 实跑；T2 海味档 仅用于越权实验） |
| `device` | `device_id` | 接入设备（收银台/档口机/小游戏接入端）+ `secret`（HMAC 密钥）+ `registered` |
| `account` | `account_id` | 资金账户与余额 `balance_fen` |
| `product` | `product_id` | 商品：`price_fen`、`stock`、`status`；`side`/`qty_unit` 为撮合预留占位 |
| `orders` | `biz_flow_id`；`UNIQUE(device_id, client_req_id)` | 订单即流水：账户、商品、数量、金额、`biz_step`、`txn_result`、`last_code`；`side` 为预留 |
| `player_item` | 自增 `item_id` | 已发道具（支付成功时插入一条） |
| `work_order` | 自增 `wo_id`；`UNIQUE(biz_flow_id, order_type)` | 钩子留痕/工单（insurance / stat / reconcile / refund / ad…） |
| `ledger_record` | 自增 `rec_id`；`UNIQUE(device_id, seq)`；`UNIQUE(device_id, hash)` | 见证记录（哈希链）：`seq`、`hash`、`prev_hash`、金额、状态、算法版本 |
| `ledger_anchor` | `device_id` | 每个设备的链尾 `tail_hash` + `tail_seq`，CAS 条件更新的目标行 |
| `nonce` | `(device_id, nonce)` | 已用 nonce，600s 内不可重用（防重放） |
| `stat_daily` | `(tenant_id, date)` | 日统计（金额、笔数），沿用第一轮「权重/统计」口径 |
| `refund` | `refund_id`；`UNIQUE(client_req_id)` | 退款单（退款幂等键） |
| `ad_slot` | `slot_id` | 广告位；`cpa_bp` 预留 |
| `ad_campaign` | `campaign_id` | 广告活动：`pricing`(CPM/CPC)、`unit_price_fen`、`cpa_bp` 预留 |
| `ad_event` | `event_id`；`UNIQUE(client_req_id)` | 曝光/点击事件：`kind`、`day`(UTC)、`billed_fen`（CPC 直接落，CPM 落 0） |
| `ad_settlement` | `settle_id`；`UNIQUE(slot_id, day)` | 结算单：曝光数、点击数、金额、`basis`（可手算算式） |

### 索引（正确模式下**真实存在于库结构**）

唯一索引：`uk_orders_idem(device_id, client_req_id)`、`uk_wo_flow_type(biz_flow_id, order_type)`、`uk_refund_idem(client_req_id)`、`uk_ad_event_idem(client_req_id)`、`uk_ad_settle_day(slot_id, day)`、`uk_ledger_hash(device_id, hash)`、`uk_ledger_seq(device_id, seq)`。
查询索引：`idx_orders_tenant`、`idx_orders_device`、`idx_wo_flow`、`idx_ledger_flow`、`idx_ad_event_day`。

自查方式（免签名）：

```
GET /api/v1/meta/schema      # 返回每张表的行数与 PRAGMA index_list 明细
```

缺陷模式下 `H07 → uk_wo_flow_type`、`H09 → uk_ledger_seq` 会被**物理 DROP**（`DROP INDEX`），关掉开关再 `CREATE` 回来——不是代码里假装没索引。因此「索引缺失」这个缺陷是可以在库里用 `PRAGMA index_list` 直接看到的。

### 事务与并发（落到数据库层）

- 每个写操作一个 `BEGIN IMMEDIATE`（先拿写锁，避免读后写拿到旧值），异常 `ROLLBACK`。
- 并发保护靠三样数据库机制，**不靠 Node 单线程、不靠内存锁**：
  1. **条件 UPDATE**：`stock >= qty`、`balance_fen >= amount`、`biz_step = ?`——`changes=0` 就是失败，整笔回滚；
  2. **唯一索引**：幂等键、`seq`、事件键；
  3. **行级 CAS**：`UPDATE ledger_anchor SET tail_seq=? WHERE device_id=? AND tail_seq=?`，锚点被别人推进过就 `ANCHOR_CONFLICT` 回滚。
- 两个 node 进程共用一个库文件的并发实验见 `tools/concurrency-check.js`（结论见验证记录）。

---

## 五、HTTP 接口清单（前缀 `/api/v1`）

### 鉴权（除两个免签名接口外全部需要）

```
x-device: <device_id>
x-ts:     <秒级时间戳，窗口 ±300s>
x-nonce:  <随机串，600s 内不可重用>
x-sign:   HMAC-SHA256(secret, `${METHOD}\n${pathname}\n${sha256hex(rawBody)}\n${ts}\n${nonce}`)
```

`secret` 是 `device` 表里该设备的密钥；GET 请求的 `rawBody` 为空串。
`pathname` 是**带 `/api/v1` 前缀的完整路径**（如 `/api/v1/catalog`），不含 query；`sha256hex` 与 `x-sign` 都用小写 hex。
`H03` 缺陷打开时签名域退化为「不含载荷哈希」（`${METHOD}\n${pathname}\n-\n${ts}\n${nonce}`），用于复现原仓缺陷。

| 方法 | 路径 | 参数 | 成功返回 | 主要错误码 |
|---|---|---|---|---|
| GET | `/health` | — | `{ok, db, mode, ts}`（**免签名**） | — |
| GET | `/meta/schema` | — | `{ok, code, data:{file, journal, tables:{表:{rows,indexes}}}}`（**免签名**） | — |
| GET | `/catalog` | — | `{ok, code, data:{products[]}}` | `UNAUTHORIZED` `UNKNOWN_DEVICE` |
| GET | `/account/{account_id}` | — | `{ok, code, data:{account, items[]}}` | `ACCOUNT_NOT_FOUND` |
| POST | `/orders` | `client_req_id`(必填) `product_id` `qty` `account_id` `pay_type` `operator` | `{ok, code, data:{order}}`，`code`=`OK`/`OK_IDEMPOTENT` | `BAD_REQUEST` `PRODUCT_NOT_FOUND` `PRODUCT_OFF` `OUT_OF_STOCK` |
| GET | `/orders/{biz_flow_id}` | — | `{ok, code, data:{order}}` | `FLOW_NOT_FOUND` |
| POST | `/orders/{id}/pay` | `{}` | `{ok, code, data:{order, ledger:{seq,hash}}}` | `FLOW_NOT_FOUND` `DEVICE_MISMATCH` `INSUFFICIENT_BALANCE` `STEP_INVALID` `STEP_CONFLICT` `ANCHOR_CONFLICT` |
| POST | `/orders/{id}/refund` | `client_req_id` `reason` | `{ok, code, data:{order, refund_id, ledger}}` | `FLOW_NOT_FOUND` `REFUND_NEEDS_DONE` `STEP_CONFLICT` |
| GET | `/ad/slots` | — | `{ok, code, data:{slots[], today:{impression,click}, settlements[]}}` | — |
| POST | `/ad/events` | `event_id` `client_req_id` `campaign_id` `kind`(impression/click) `player_id` | `{ok, code, data:{kind, billed_fen, day}}`，重复上报 `code`=`DUPLICATE_EVENT` | `BAD_REQUEST` `CAMPAIGN_NOT_FOUND` |
| GET | `/ad/stats` | `?day=YYYY-MM-DD`（默认 UTC 今天） | `{ok, code, data:{day, counts:{impression,click}, settlements[]}}` | — |
| POST | `/ad/settle` | `slot_id`(必填) `day` | `{ok, code, data:{settle_id, slot_id, campaign_id, day, pricing, impressions, clicks, amount_fen, basis}}` | `BAD_REQUEST` `CAMPAIGN_NOT_FOUND` |
| GET | `/ledger/{device_id}` | — | `{ok, code, data:{anchor:{hash,seq}, records[]}}` | — |

鉴权类通用错误码：`UNKNOWN_DEVICE`(401) `UNAUTHORIZED`(401) `REPLAY_NONCE`(401) `BAD_REQUEST`(400) `BAD_JSON`(400) `NOT_FOUND`(404) `INTERNAL`(500)。

WebSocket（`ws://127.0.0.1:8787/ws`）是**操作台专用调试协议**（第一轮那套）：`hello` / `flow.init` / `flow.step` / `msg.confirm` / `msg.reconcile` / `ledger.racing_ingest` / `ledger.hash_lab` / `mode.set` / `lab.reset` 等，用于缺陷与正确两态对照。**第三方游戏接入请只用 `/api/v1`**，不要依赖 WS 调试协议。

---

## 六、计费口径（**假设，可改**）

> 这一节的三个数是本轮**我按默认定的假设**，你没有逐条拍板，所以单列出来，改口径只需要改 `lib/store.js` 的 `adSettle()` 与 README 这一节。

1. **事件类型**：只记**曝光 `impression`** 与**点击 `click`** 两类。
2. **计价方式**：支持 **CPM**（千次曝光）与 **CPC**（单次点击）。
   - CPM 结算额 = `Math.round(曝光数 × unit_price_fen ÷ 1000)`（四舍五入到分）
   - CPC 结算额 = `点击数 × unit_price_fen`
   - 事件级：CPC 点击直接落 `ad_event.billed_fen = 单价`；CPM 曝光落 `0`，留到结算时按千次算。
3. **CPA（成交分成）**：`ad_slot.cpa_bp` / `ad_campaign.cpa_bp` 字段预留，**本轮不结算**（没有成交归因、没有订单反查广告事件）。
4. **结算粒度**：按（广告位, UTC 日）唯一，覆盖式重算；`basis` 里写明算式，例如
   `CPM 800 分/千次 × 1249 次曝光 ÷ 1000 = 999 分（四舍五入到分）`。
5. **归因窗口**：不实现（点击后多久内的成交算这个广告）。CPA 要落地才需要。

---

## 七、接入与鉴权：设备级签名 + **接口级租户隔离**（M0 已落地）

- 表里到处保留 `tenant_id`；M0 起**接口一律取签名设备的 `tenant_id`**，不再写死 `T1`。
- **隔离口径（只做到“别家东西看不见、改不了”）**：
  - `GET /catalog`、`GET /ad/slots`、`GET /ad/stats` 只返回本租户数据；
  - 下单时商品必须属于本租户（跨租户一律 `PRODUCT_NOT_FOUND`）；
  - 读账户 / 读订单 / 支付 / 退款 / 入账 / 结算广告位：租户不符一律 `404`（按“不存在”处理，不回显别家 id）。
- **仍未实现**：AppKey + 玩家 token 两层鉴权、租户维度的表分区、商户级 RBAC、跨租户运营台视图。
- **一套密钥**：每个设备一行 `secret`，签名就是这把钥匙。没有玩家身份、登录态、token 刷新、密钥轮换。
- 签名算法是 **HMAC-SHA256**。原仓的 **SM2 验签未实现**。
- 接入示例页 `demo/game.html` 把 `DEV-GAME` 的 secret 写在前端，只为「打开一页就能跑通」。
  **真实接入应当由游戏服务端持有密钥、由服务端代签**，浏览器只拿业务结果；把 secret 放前端等于谁都能替这台设备下单。
- **出口门户 `/portal/<token>` 免签**：token = `EX1.<b64url(payload)>.<hmac16>`，由签发设备密钥签名，门户页零密钥。
  门户里的购买动作由服务端代玩家下单（`device_id` = 出口签发设备），所以密钥仍只在游戏侧。
  门户页不校验租户（token 里已绑 `tenant_id`/`merchant_id`/`player_id`，与库内记录逐项比对）。

最小接入三步：

```js
// 1) 拼签名串（pathname 不含 query）
const raw = JSON.stringify(body);
const basis = `${method}\n${path}\n${sha256hex(raw)}\n${ts}\n${nonce}`;
const sign = hmacHex(SECRET, basis);
// 2) 带四个头发请求
fetch(BASE + path, { method, body: raw, headers: { 'x-device': DEV, 'x-ts': ts, 'x-nonce': nonce, 'x-sign': sign, 'content-type': 'application/json' } });
// 3) 下单 → 支付 两步；广告曝光/点击各上报一条事件
```

---

## 八、验证：怎么跑，跑出什么

```
node tools\run_all.js           # ★ 汇总入口：依次跑下面全部 10 个套件，全绿退出码 0，任一失败退出码 1

# 也可以单跑某个套件：
node tools\ledger-hash-test.js    # 22 条：账本哈希黄金向量对拍（纯逻辑，不起服务）
node tools\cane-parser-test.js   # 65 条：Cane payload 解析 + 封套映射（纯逻辑）
node tools\hmac-verify-test.js    # 32 条：HMAC 验签 + RecordsDigest（纯逻辑）
node tools\reconcile-verdict-test.js # 72 条：对账三态判定 + Proof 构造（纯逻辑）
node tools\experiment.js          # 39 条断言（缺陷/正确两态）；本身只连客户端，run_all 会先起一台独立服务（8890）
node tools\restart-check.js       # 15 条：跨进程重启持久化（独立库 data/restart-check.db，端口 8899）
node tools\concurrency-check.js   # 14 条：两个进程共用一库的并发正确性（data/concurrency-check.db，8897/8898）
node tools\ad-check.js            # 11 条：广告计费可核账（data/ad-check.db，8896）
node tools\game-cashier-check.js  # 26 条：M0 游戏收银（租户隔离 / 出口门户 / 广告闸门，data/game-cashier-check.db，8895）
node tools\m1-check.js             # 47 条：M1/M1.5 结账聚合 / 广告投放与预算 / 保险保单 / 门户结账 / 理赔出账与退保外发占位（data/m1-check.db，8894）
```

服务型脚本都会把完整输出写到 `tools/*.log`，逐条给 expected / actual；`run_all.js` 以各套件进程退出码为准判定 PASS/FAIL（0 = PASS，非零 = FAIL），断言数从输出容错解析，任一套件非零退出则汇总后以退出码 1 结束。

最近一次实测汇总（本地实测，含本轮路由表重构后全量回归）：

| 脚本 | 结果 | 说明 |
|---|---|---|
| `ledger-hash-test.js` | **PASS 22 / FAIL 0** | 账本哈希（bizflow + cane 双轨）黄金向量逐字节一致 |
| `cane-parser-test.js` | **PASS 65 / FAIL 0** | 16B cane_txn_t 解码 → bizflow 封套；clock_trust 宽域守卫 |
| `hmac-verify-test.js` | **PASS 32 / FAIL 0** | HMAC-SHA256 五字段签名 + H-03 RecordsDigest |
| `reconcile-verdict-test.js` | **PASS 72 / FAIL 0** | buildProof 断链/stale/clockTrustBreak + decideVerdict 六 case |
| `experiment.js` | **PASS 39 / FAIL 0** | 第一轮 29 条全部保留且通过，新增 10 条（S14–S22） |
| `restart-check.js` | **PASS 15 / FAIL 0** | 杀进程 → 重启后余额/库存/订单/账本链尾/广告计数/结算额逐项一致，续链不断 |
| `concurrency-check.js` | **PASS 14 / FAIL 0** | 库存 2 抢 8 单只成 2 单；6 次同键投递只 1 单；余额+已结算=初始 |
| `ad-check.js` | **PASS 11 / FAIL 0** | 1/5/1249/2500 次曝光的结算额与手算逐条一致；重复上报不重复计费 |
| `game-cashier-check.js` | **PASS 26 / FAIL 0** | 隔离 8 条（T2 看不到/改不了 T1 目录、账户、订单、广告位）；出口门户 13 条（开户/幂等/门户渲染/多笔成交/关闭失效/篡改 token/账本连续）；闸门 5 条（无凭证联盟活动拒计费且不进统计） |
| `m1-check.js` | **PASS 47 / FAIL 0** | 结账 16 条（入车即占库/同款合并/移除回补/一次付款一条账本/重复付款不二次扣款/已付款不可取消/跨设备拦截/余额不足仍 OPEN）；广告投放 11 条（凭证闸门/pricing/广告位归属/重复 id/排期拦截/预算耗尽拦截/结算封顶）；保险 8 条（最低保费/按标的 600bp/投保幂等/保费独立账本/理赔只留痕不改钱/跨租户不可见）；门户结账 6 条（多件一次成交/重复 reqid 不扣款/空车拒绝/超额失败回补库存）；外发占位 6 条（适配器默认占位/理赔登记一条 CLAIM_SETTLE 且 PENDING/金额取保额上限/无 external_ref/退款登记 VOID_ON_REFUND/退保后保单仍 ACTIVE） |

> 合计 **343 条断言全绿**（22+65+32+72+11+15+14+26+47+39）。
> 实验脚本只用 `/api/v1` 与 WS 调试协议操作真实服务，不做任何 mock。

---

## 九、本轮**未实现**清单（不要当成已有能力）

| 项 | 现状 |
|---|---|
| 买卖盘撮合引擎 | 未实现。`side`/`qty_unit` 只是预留字段，无挂单、无撮合、无成交 |
| 多租户 / 多游戏数据隔离 | **部分实现（M0）**：接口级按设备租户过滤（目录/账户/订单/广告/结算）。仍未做：数据分区、商户级 RBAC、运营台跨租户视图 |
| 出口门户（游戏世界走出场景结账） | **已实现（M0/M1）**：`POST /api/v1/exits` 签发一次性 `EX1.*` token → `/portal/<token>` 免签门户 → 逐件「买下」或「加车 + 一键结账」（`POST /portal/<token>/checkout`，一次成交多件、服务端代玩家付款）；支持库存/幂等/过期/关闭 |
| 结账（购物车聚合） | **已实现（M1）**：`/checkouts` 系列。入车即条件扣库存、同款 UPSERT 合并、移除/取消回补库存；付款一次扣款 + 逐件发道具 + 一条聚合流水 + 一条账本记录（`product_id` 为空的聚合单，直接 `done`） |
| 结算与清分（货款清分、平台抽成、三方分成） | 未实现。只有广告日结 `ad_settlement`（M1 增预算封顶），无商户清分、无分成 |
| AppKey + 玩家 token 两层鉴权 | 未实现。只有「设备 + 一把 secret + HMAC」 |
| SM2 签名验签 | 未实现。只用 HMAC-SHA256 |
| CPA 成交分成结算 | 未实现。字段预留，无归因、无计算 |
| 保单 / 保险 | **最小实现（M1）**：`insurance_product` + `policy`，保费 = max(最低保费, 标的金额×rate_bp/10000)，保费单独一条账本记录（`txn_result='premium'`）；理赔只改状态 + 写 `work_order(order_type='insurance_claim')` + 登记外发，**不赔付出账** |
| 理赔出账 / 退款退保（外域动作） | **占位（M1.5）**：`insurance_outbox` + `lib/insurance-adapter.js`。`CLAIM_SETTLE`（金额＝保额上限，标注未出账）与 `VOID_ON_REFUND`（金额＝应退保费）只登记为 `PENDING`；默认 `stub-local` 适配器 `handled=false`，换实现用 `BIZFLOW_INSURANCE_ADAPTER` 指外部模块。**本系统不改保单终态、不退保费、不出赔款** |
| 离线收款 / 无网收费（三层分级） | **未实现（M3 契约）**：方案 §14 定了 `offline_policy` / `offline_voucher` / `offline_batch` + `POST /offline/batches` 三段回执 + `acquirer-adapter` 占位，`instrument` 三层为 `ECNY_HW`（数币双离线）/`TRANSIT_CARD`（交通卡）/`ETC`（后付费），现金与凭证为 `CASH`/`VOUCHER`；储蓄卡 `DEBIT_CARD`、二维码 `QR_*`、在线支付 `ONLINE_PSP` 只留枚举返回 `NOT_ENABLED`。判据与先例见 `aicu-ss/knowledge/G-行业参考与竞品地图/G13` |
| 退款回收已发道具 | 未实现。退款只回补余额与库存，`player_item` 里已发的道具**不回收**（本轮定义为已知简化） |
| 按设备/账户列订单的公开接口 | 未实现。`GET /orders/{id}` 只能按单号取；页面上「我的订单」是前端内存记录 |
| 商品/广告位的写接口（上架、改价、投放配置） | **广告投放已实现（M1）**：`POST /api/v1/ad/campaigns`（广告位归属/启用、pricing 只能 CPM/CPC、单价正整数、预算与排期、`ad_class` 闸门）。商品上架/改价仍靠迁移种子 |
| 广告预算与排期刚性 | **已实现（M1）**：`ad_campaign.budget_fen/start_day/end_day`；未到窗口 `CAMPAIGN_OFF`、预算打满 `BUDGET_EXHAUSTED` 不记事件、结算按剩余预算封顶并在 `basis` 注明 |
| 广告分级 / 发布闸门 | **部分实现（M0/M1）**：`ad_class`＝VIRTUAL/ALLIANCE/DIRECT；非 VIRTUAL 必须带 `compliance_ref`，否则建不了活动（`COMPLIANCE_MISSING`）也拒计费（`NOT_PUBLISHABLE`）。无分成、无广告档案、无审批流 |
| 日结/对账批处理、报表导出 | 未实现。只有 `/ad/stats` 与 `stat_daily` 的即时口径 |
| 限流、重试退避、备份/恢复 | 未实现 |
| 并发写下的自动重试 | 未实现（服务端如实返回 `ANCHOR_CONFLICT`/`STEP_CONFLICT`，由调用方决定是否重试） |
| 金额单位 | 只有「分」。没有多币种、没有汇率 |

> 上表里与"游戏收银"相关的几项**已有方案设计与 M0–M2 分期**，见 `doc/🟠-business/游戏收银-商户出口模拟与清结算方案-2026-12-15.md`；接入侧看 `USER-GUIDE-游戏专用版.md`。
> **实现状态以本表为准**：标「已实现（M0/M1/M1.5）」的有最小闭环（出口门户 + 结账聚合 + 广告投放/预算/闸门 + 最小保单 + 理赔/退保外发占位）；方案里的清分、对账单、发票仍是纸面，理赔出账与退款退保的真实执行在外部系统；**离线收款（M3）只有契约，代码未开工**，见方案 §14。

---

## 十、第一轮能力的保留情况

| 能力 | 状态 |
|---|---|
| 状态机与权重 | 保留。`1/2/3/9` + `canTransition` + `alreadyReached`；权重 `total=服务端收到请求条数`、`effective=真正推进次数` |
| 通信可靠性（乱序/重复/断连重投） | 保留。WS 客户端注入延迟/重复/丢响应/断连，断连期间请求进离线队列、重连后按原信封重投 |
| 权限与越权两态 | 保留。H01（未知设备）/H04（举证口不校验归属）/H05（跨设备推进）三态可切 |
| 人机交互三段可见 | 保留。操作台「流水看板 / 见证链 / 工单+统计」三段 |
| 九个缺陷开关 | 保留。H01 H02 H03 H04 H05 H06 H07 H09 H11，全开/全关/逐项可切 |
| 索引缺失缺陷 | **改为真实索引 + 物理 DROP**（H07/H09），比第一轮更硬：缺陷态在 `PRAGMA index_list` 里就能看到索引消失 |

缺陷开关与数据库的对应：

| 开关 | 缺陷语义 | 库层表现 |
|---|---|---|
| H07 | 留痕无唯一约束 + 查后写让位 | `uk_wo_flow_type` 被 DROP，同一流水同一类型可插多条，统计双计 |
| H09 | 锚点无 CAS | `uk_ledger_seq` 被 DROP，两条记录抢同一 `seq`，链分叉 |
| 其它 7 个 | 鉴权/签名域/越权/幂等守卫/哈希串 | 在代码分支处复现，不动物理结构 |

---

## 十一、与 `bizflow-server` 的关系

- 本 MVP 的**语义**（步进表、签名域、哈希链布局、租户边界）来自同仓上层的 Go 实现（`E:\code\AICU-SS\bizflow-server\internal\…`）的源码行，出处写在 `doc/协议与UI契约.md`（行号按搬家前的仓库快照记录）。
- 该仓**本轮一个字节未动**，它自己的工作区改动保持原样。
- 缺陷开关用来复现那里体检出的问题；修不修那个仓不在本轮范围。
