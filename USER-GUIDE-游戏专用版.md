# BizFlow 游戏接入手册（游戏专用版）

> **版本**：v0.4 · 2026-12-15（M0 + M1 已落地：出口门户 / 租户隔离 / 广告闸门 / 结账聚合 / 广告投放与预算 / 最小保单；M1.5：理赔出账与退款退保改为外发占位）
> **给谁看**：要把自己的游戏（或游戏里的商城/店铺）接到 BizFlow 当成"收银台"的开发者。
> **和 `USER-GUIDE.md` 的分工**：那份是**平台侧**运维手册（起服务、跑验证脚本、缺陷开关）；这份是**接入侧**手册（出口怎么开、钱怎么收、账怎么对、票怎么开）。
> **设计依据**：`doc/🟠-business/游戏收银-商户出口模拟与清结算方案-2026-12-15.md`（落地记录见其 §12.1 M0、§12.2 M1）。

> ⚠️ **先看这张表，别按不存在的接口写代码**
>
> | 标记 | 含义 |
> |---|---|
> | ✅ | 现在就能跑，代码已在 `mvp/` 里 |
> | 🧩 | 方案已定、代码未写（M0/M1/M2 排期见方案 §12） |
> | 🟡 | 部分能用，但有已知限制 |
>
> 本手册对每个接口都标了状态。**🧩 的接口现在调用会 404，属于正常。**
> M0（出口门户 / 租户隔离 / 广告发布闸门）、M1（结账聚合 / 广告投放与预算 / 最小保单）与 M1.5（理赔出账、退款退保改为外发占位）已落地，对应章节是 §6、§7、§8.1、§9.1。

---

## 1. 你要接的是什么

一句话：**游戏世界 = 一个商城（租户），世界里的店 = 商户；玩家走出店门时，平台给他开一张只属于这家店的结算链接，钱、保单、广告、发票都在这张链接里发生。**

```
玩家在游戏里 ──走出店门──> 你的游戏服务端 ──开出口(签名)──> BizFlow
                                  │                          │
                                  │<──── 一次性链接 ─────────┘
                                  ▼
                          玩家打开链接（浏览器/内嵌，不持密钥）
                                  │
                          买货 / 投保 / 看广告 / 开票
                                  │
                          关门 → 结果回调或轮询回写给你的服务端
```

三条铁律（违反任一条，后面全是坑）：

1. **密钥只在游戏服务端**。浏览器、游戏客户端、Demo 页面都不许持有 `secret`。
2. **金额由平台算**。你只传"买哪个 SKU、几件"，价格以平台目录为准。前端传的价格一律不采信。
3. **一次出口只属于一个商户**。玩家逛两家店，就开两个出口。不要合并付款（清分会乱）。

---

## 2. 五个概念，一张表

| 你的说法 | 平台里的名字 | 说明 |
|---|---|---|
| 游戏 | `tenant`（租户） | 一个游戏一个租户；账号、余额、商品都在这个维度下隔离 |
| 店铺 / 商城 / 广告主 / 保险代理 | `merchant` | 挂在租户下的商户 |
| 商品 / 服务 / 险种 / 广告位 | `product` / `ad_slot` | 平台下发的目录（代码里叫 `product`，方案里统称 SKU） |
| 玩家 | `account` | 余额单位是**分**（整数），不是元 |
| 走出店门 | `exit`（出口） | 一次结算会话，聚合这次的所有流水 |
| 一笔交易 | `biz_flow` | 收银状态机 + 账本记录的主体 |

**分**：全链路金额都是整数分。500 = 5.00 元。不要传浮点。

---

## 3. 开工前准备（10 分钟）

### 3.1 起服务

```cmd
cd E:\code\AICU-SS\aicu-infra\bizflow\mvp
start.cmd
```

看到 `BizFlow 本地交易中心（简易版）已启动` 即可。默认 `http://127.0.0.1:8787`，SQLite 在 `mvp/data/bizflow.db`，删库即重置（重启自动重建表）。

### 3.2 拿一台设备

预置设备里已经有一台游戏用的：

| 设备 ID | 密钥 | 所属租户 |
|---|---|---|
| `DEV-GAME` | `sk-game-5e1c8b73a0` | T1 |

> 生产/多游戏接入时，一台游戏服务端一台设备，**不要多游戏共用一个 secret**。设备与租户的绑定关系是隔离的前提。

### 3.3 确认接口活着

```bash
curl http://127.0.0.1:8787/api/v1/health
curl http://127.0.0.1:8787/api/v1/meta/schema
```

这两个**免签名**，用来排障。返回 200 就说明服务和库都正常。

### 3.4 三个必须知道的现状限制

1. **租户已按设备隔离（M0 起）**：`tenant_id` 取签名设备的租户，不再是写死的 `T1`。`DEV-GAME`/`DEV-A1` 属 T1，`DEV-B1`/`DEV-B2` 属 T2；跨租户读商品/账户/订单、结算别家广告位，一律按"不存在"返回 404。**仍未做**：租户数据分区、商户级 RBAC、运营台跨租户视图。
2. **商品只能改种子 SQL**：上架/改价没有接口，改 `mvp/migrations/003_seed.sql`（基础商品）、`004_garage_tycoon_skus.sql`（修理厂原型）、`005_game_cashier.sql`（M0 的商户/T2 演示数据），然后删库重启。
3. **已有一个游戏接入先例**：`004_garage_tycoon_skus.sql` 是"修理厂 tycoon"原型的接入产物——它把"浮动成本"折成"1 元/份的采购额度"来对齐平台 `price_fen × qty` 的计价。这是现成的**计价口径适配套路**，值得抄：平台只认单价×数量，游戏侧把复杂计价折算成份数。

---

## 4. 签名：所有 `/api/v1/*` 的通行证

统一五个头：

```
x-device: DEV-GAME
x-ts:     1734240000            （秒级，±300 秒窗口）
x-nonce:  16 位随机串            （600 秒内不可重复）
x-sign:   HMAC-SHA256 hex
```

签名原文（**严格六段，用 `\n` 连接，最后一段后不加换行**）：

```
METHOD \n path \n sha256hex(rawBody) \n ts \n nonce
```

- `path` **带** `/api/v1` 前缀，**不带** query（`/api/v1/orders`）。
- `GET` 的 `rawBody` 是空串，`sha256hex("")` = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`。
- 请求体必须与你签名时**逐字节一致**（序列化一次，别签一套发一套）。

Node.js 最小实现：

```javascript
const crypto = require('crypto');
const SECRET = process.env.BIZFLOW_SECRET; // sk-game-5e1c8b73a0

function headers(method, path, rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(8).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const raw = `${method}\n${path}\n${bodyHash}\n${ts}\n${nonce}`;
  const sign = crypto.createHmac('sha256', SECRET).update(raw).digest('hex');
  return {
    'Content-Type': 'application/json',
    'x-device': 'DEV-GAME', 'x-ts': String(ts), 'x-nonce': nonce, 'x-sign': sign,
  };
}
```

---

## 5. 今天就能跑通的主流程（✅ 全部已实现）

这条链路不依赖"出口"，等价于"玩家站在收银台前，你替他下单并支付"。先用它把联调打通，M0 出口落地后只需在前后各包一层。

### 5.1 看目录

```
GET /api/v1/catalog
```

返回商品列表（当前只返回 T1 的商品，价格单位分）。

### 5.2 下单

```
POST /api/v1/orders
{ "client_req_id": "ord-0001", "product_id": "SKU-BREAD", "qty": 1 }
```

- `client_req_id` 是**你的幂等键**：同一个值重发不会重复扣库存，返回 `OK_IDEMPOTENT`。
- 命中已有单时**不再扣库存**，直接返回原单。
- `product_id` 必填（不是 `sku_id`）；`account_id` 可选，缺省 `acc-player-1`。
- 金额由平台按 `product.price_fen × qty` 计算，**你不传价格**。
- 失败码：`PRODUCT_NOT_FOUND` / `PRODUCT_OFF` / `OUT_OF_STOCK`（库存条件扣减，不会超卖）。

返回里是 `data.order`，主键叫 **`biz_flow_id`**（不是 `order_id`）。

### 5.3 支付

```
POST /api/v1/orders/{biz_flow_id}/pay
{}
```

一个事务里：条件扣余额 → 扣库存 → 发道具 → `1→2`→`2→3` → 账本落链 → 推进链尾锚点。任何一步失败整笔回滚（`ANCHOR_CONFLICT` 表示"钱扣了账没上"，绝不允许出现）。

状态：`Pending(1) → Paid(2) → Done(3)`，任意状态可跳 `Abnormal`。返回带 `data.ledger`（本次落的账本记录），对账时直接用它。

订单归属校验：只有下单的那台设备能支付，否则 `DEVICE_MISMATCH`。

### 5.4 查账本

```
GET /api/v1/ledger/DEV-GAME
```

返回 `{ anchor: { hash, seq }, records: [...] }`。锚点 `anchor.seq` / `anchor.hash` 是链尾，**这是对账的唯一凭据**，不是订单表。

### 5.5 完整可跑的脚本

```javascript
const http = require('http');
const crypto = require('crypto');

const HOST = '127.0.0.1', PORT = 8787, SECRET = 'sk-game-5e1c8b73a0', DEV = 'DEV-GAME';

function call(method, path, body) {
  const rawBody = body ? JSON.stringify(body) : '';
  const ts = Math.floor(Date.now() / 1000);
  const nonce = crypto.randomBytes(8).toString('hex');
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('hex');
  const sign = crypto.createHmac('sha256', SECRET)
    .update(`${method}\n${path}\n${bodyHash}\n${ts}\n${nonce}`).digest('hex');
  const headers = {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody),
    'x-device': DEV, 'x-ts': String(ts), 'x-nonce': nonce, 'x-sign': sign,
  };
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: HOST, port: PORT, path, method, headers }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d || '{}') }));
    });
    req.on('error', reject);
    req.end(rawBody);
  });
}

(async () => {
  const order = await call('POST', '/api/v1/orders',
    { client_req_id: `ord-${Date.now()}`, product_id: 'SKU-BREAD', qty: 1 });
  console.log('下单', order.body.code, order.body.data.order.biz_flow_id);

  const id = order.body.data.order.biz_flow_id;
  const paid = await call('POST', `/api/v1/orders/${id}/pay`, {});
  console.log('支付', paid.body.code, '账本 seq=', paid.body.data.ledger && paid.body.data.ledger.seq);

  const ledger = await call('GET', '/api/v1/ledger/DEV-GAME');
  console.log('链尾 seq=', ledger.body.data.anchor.seq, 'hash=', ledger.body.data.anchor.hash);
})();
```

---

## 6. 出口：把"走出店门"变成结算链接（✅ M0 已落地）

> 这一节现在**可以照着直接写代码**。落地偏差（多笔成交、关闭才失效、无回调）写在方案 §12.1。

### 6.1 开出口

```
POST /api/v1/exits
```

```json
{
  "merchant_id": "MER-BLACKSMITH",
  "client_req_id": "exit-2026-12-15-0001",
  "player_id": "acc-player-1",
  "scene_id": "scene-town-03",
  "kind": "shop",
  "actions": ["order", "invoice"],
  "ttl_s": 300
}
```

- `merchant_id` 必须在**你这台设备所属租户**下，否则 `MERCHANT_NOT_FOUND`（不泄漏别家商户）。
- `player_id` 是付款账户（`account.account_id`），门户里买东西就从这个账户扣。
- `kind`：`shop` / `ad_gate` / `insurance_counter` / `invoice_desk`；`actions` 只接受 `order` / `insure` / `ad` / `invoice`，缺省 `["order","invoice"]`。
- `ttl_s` 夹在 30–3600 秒之间，默认 600。

返回：

```json
{ "ok": true, "code": "OK", "data": {
  "exit": { "exit_id": "EX_17658000012345", "status": "CREATED", "exp_at": 1765800300,
            "tenant_id": "T1", "merchant_id": "MER-BLACKSMITH", "player_id": "acc-player-1",
            "kind": "shop", "actions": ["order","invoice"] },
  "token": "EX1.eyJlIjoiRVhfMTc2NTgwMDAwMTIzNDUiLC...==.9d1a55e3c2a04c7f",
  "portal_url": "http://127.0.0.1:8787/portal/EX1.eyJl...",
  "merchant": { "merchant_id": "MER-BLACKSMITH", "name": "铁匠铺" },
  "ttl_s": 300
}}
```

- 幂等键 `(device_id, client_req_id)`：同一个 `client_req_id` 再调返回 `OK_IDEMPOTENT` 和同一个 `exit_id`（不会开两个门）。
- `token` **不落库**，丢了不能重取（M1 再补）；门户链接自己存好。
- 商户目录先查 `GET /api/v1/merchants`。

### 6.2 把链接交给玩家

三种形态，按你的游戏选：

| 形态 | 做法 | 适合 |
|---|---|---|
| 独立页跳转 | 直接把 `portal_url` 发给玩家 / 弹二维码 | 微信小游戏、网页游戏 |
| 内嵌 | `<iframe src="{portal_url}">` | 有内嵌 WebView 的客户端 |
| 对话式 | 把链接塞进 NPC 台词、系统消息 | MUD / 文字游戏 |

MUD 例（推荐写法，别让玩家看到裸 URL）：

```
铁匠把账单拍在柜台上：「出门右转，账台在那儿。」
[ 去结账 ] → portal_url
```

门户页是**零密钥**的：它只认 token，不认 secret。玩家在页面上点"买下"，服务端会以**出口签发设备**的身份代它下单并即时结算，所以密钥始终只在你的游戏服务端。

### 6.3 门户里的买家动作（页面已在做，你也可以直接调）

| 接口 | 用途 |
|---|---|
| `GET /portal/{token}` | 门户页（HTML）。第一次打开把出口从 `CREATED` 推到 `OPENED` |
| `POST /portal/{token}/buy` | 体 `{client_req_id, product_id, qty}`；下单 + 结算一步完成，返回 `{order, ledger}` |
| `POST /portal/{token}/close` | 关出口，体可空 |
| `GET /portal/{token}/state` | 读 `{exit, agg, products}` |

免签，所以这些接口**不需要** `x-sign`。

### 6.4 关闭与取结果

- **轮询（M0 只有这条）**：`GET /api/v1/exits/{exit_id}`，返回 `{exit, merchant, agg}`；`agg = {flows[], count, total_fen, refunded_fen, net_fen}`。
- **主动关门**：`POST /api/v1/exits/{exit_id}/close`（签名，只能由签发设备调，否则 `DEVICE_MISMATCH`）。
  - 有已支付流水 → `COMPLETED`，`outcome=paid`
  - 一笔都没成 → `ABANDONED`，`outcome=skipped`
- **回调（`merchant.callback_url`）未实现**：字段已落库，但平台不会发请求，别等它。
- `outcome` 取值：`paid` / `insured` / `ad_viewed` / `invoiced` / `skipped` / `expired`。

### 6.5 四条容易踩空的规则

1. **一个出口可以有多笔成交**（购物车式，M0 口径）：玩家连买两件，`agg.count=2`，金额相加。
2. **关闭即失效**：关闭后再买返回 `EXIT_CLOSED`；再开门户页看到的是"已结算关闭"的静态页。
3. **TTL 到点即 `EXPIRED`**：过期不追认，`POST .../buy` 返回 `EXIT_CLOSED`；游戏侧要处理"玩家没结账就跑回场景"的剧情。
4. **零流水才算 `ABANDONED`**：已经收了钱的门不能标 `ABANDONED`，否则就是"钱收了门没关"。

---

## 7. 保险：卖一份、赔一次（✅ M1 已落地；赔付出账与退款退保为 M1.5 外发占位）

### 7.1 卖

险种由平台下发（`insurance_product`），先查：

```
GET /api/v1/insurance/products
→ { "ok": true, "data": { "products": [
     { "ins_id": "INS-EQUIP-BASIC", "tenant_id": "T1", "name": "装备基础险",
       "rate_bp": 600, "min_premium_fen": 100, "coverage_fen": 5000, "status": "on" } ] } }
```

投保（`biz_flow_id` 可省；带它表示"给某一笔已完成流水投保"，标的金额就是那笔流水金额）：

```
POST /api/v1/policies
{ "ins_id": "INS-EQUIP-BASIC", "account_id": "acc-player-1",
  "client_req_id": "pol-0001", "biz_flow_id": "BF1797338345231186" }
→ { "ok": true, "code": "OK", "data": {
     "policy": { "policy_id": "POL_...", "status": "ACTIVE", "premium_fen": 216, "coverage_fen": 5000 },
     "premium_fen": 216, "base_fen": 3600, "ledger": { "seq": 3, "hash": "..." } } }
```

口径（真实实现）：

```
premium = max(min_premium_fen, round(base_fen × rate_bp ÷ 10000))
base_fen = 关联流水金额；不带 biz_flow_id 则按 0 算 → 收最低保费
```

例：标的 3600 分、费率 600bp → 3600×600÷10000 = 216 分；不带流水 → 100 分（最低保费）。

**保费单独一条账本记录**（`txn_result='premium'`），不跟货款混。混了就永远对不平。
同一 `client_req_id` 重放返回 `OK_IDEMPOTENT` 且**不二次扣费**（`policy UNIQUE(tenant_id, client_req_id)`）。

### 7.2 赔

```
POST /api/v1/policies/{policy_id}/claim
{ "reason": "装备在副本中损毁", "evidence_ref": "combat-log-8821", "client_req_id": "clm-0001" }
→ { "ok": true, "code": "OK", "data": {
     "policy": { "status": "CLAIMED" },
     "outbox_id": "OB_...",
     "claim_settlement": { "adapter": "stub-local", "mode": "placeholder",
                           "handled": false, "status": "PENDING", "note": "占位适配器：未外发" } } }
```

真实行为：保单置 `CLAIMED` + 写 `work_order(order_type='insurance_claim')` + **登记一条赔付出账外发**，**不动钱**。
重复受理返回 `OK_IDEMPOTENT`，且返回的是同一条 `outbox_id`（不会登记两次）。

**看清 `handled`**：`false` 就是"本系统只登记了，没有任何系统在出钱"。界面和话术都不能写"已赔付"，最多写"理赔已受理，等待核定"。
赔付出账将来可能由外部保险系统执行——那是另一个系统的事，本系统只把请求排队等它来取。

### 7.3 退款联动：默认只登记（默认占位，非拒付）

整单退款时，服务会自动找出这笔流水上仍 `ACTIVE` 的保单，逐张登记退保请求：

```
POST /api/v1/orders/{biz_flow_id}/refund
{ "client_req_id": "rf-0001", "reason": "玩家取消" }
→ { ..., "data": { "order": {...}, "refund_id": "RF_...", "ledger": {...},
     "void_on_refund": [ { "policy_id": "POL_...", "premium_fen": 216,
                           "outbox_id": "OB_...", "status": "PENDING",
                           "handled": false, "note": "占位适配器：未外发" } ] } }
```

真实行为：**钱和库存照退，保单状态不变（仍 `ACTIVE`），保费不动。** 退保动作被登记为外发请求，等外部保险系统接手。
所以对外只能说"退款已到账，退保请求已提交"，不能说"保单已作废、保费已退"。已理赔（`CLAIMED`）的保单不会登记退保。

运营/接入方可自查这两类请求：`GET /api/v1/insurance/outbox`（按租户）与 `GET /api/v1/insurance/adapter`（当前适配器是谁、能做什么）。

### 7.4 现在能承诺什么、不能承诺什么

- 能：投保扣费、保单可查（`GET /policies`、`GET /policies/{id}`）、保费独立上链、理赔受理留痕、退款时自动登记退保请求、外发队列可查。
- 不能：赔付到账、保单自动作废、保费自动退回、保单转让/续保、保额自动按标的倍数算（现在保额是险种固定值 `coverage_fen`）。

> 换实现：把 `BIZFLOW_INSURANCE_ADAPTER` 指向一个模块（支持 `settleClaim(ctx)` / `voidOnRefund(ctx)`，返回 `{ok, handled, external_ref, note}`）即可接入外部系统。适配器加载失败会降级为 `external-broken`，交易链路照常，不会因为保险系统挂了而卡住收银。

---

## 8. 广告：投、算、分（✅ 投放+计费+预算+闸门 / 🧩 分成与广告档案未实现）

### 8.1 现状

✅ 已有：`GET /ad/slots`（广告位 + 在投活动 + 今日计数 + 结算，按租户过滤）、`GET /ad/campaigns`、**`POST /ad/campaigns`（投放写接口，M1）**、`POST /ad/events`（曝光/点击，带发布闸门 + 排期 + 预算）、`GET /ad/stats`、`POST /ad/settle`（日结，可封顶）、`GET /ad/publishable/{campaign_id}`（发布闸门判定）。
❌ 缺：三方分成、广告档案（素材/审核记录）、频次上限的配置项（去重口径在游戏侧实现，见 §8.5）。

**发布闸门（M0）**：`ad_campaign.ad_class` 三档 —— `VIRTUAL`（游戏内虚拟，默认，可直接投）、`ALLIANCE`（联盟 SDK）、`DIRECT`（直客真钱）。后两档必须带 `compliance_ref`（法务凭证号）：**建活动时**就拦（`COMPLIANCE_MISSING`），**计费时**也拦（`NOT_PUBLISHABLE`）。
先查一遍再投：

```
GET /api/v1/ad/publishable/cmp-gate-demo
→ { "publishable": false, "ad_class": "ALLIANCE", "why": "COMPLIANCE_MISSING" }
```

这让"广告经营权/合规责任"留在广告主与联盟侧，平台只做记账与闸门——责任抽不走，能力可以抽接口。

**投放（写接口，M1）**：

```
POST /api/v1/ad/campaigns
{ "campaign_id": "cmp-my-0620", "name": "六月首页横幅", "slot_id": "slot-home-banner",
  "pricing": "CPM", "unit_price_fen": 800, "budget_fen": 50000,
  "start_day": "2026-06-20", "end_day": "2026-06-30", "ad_class": "VIRTUAL" }
→ { "ok": true, "code": "OK", "data": { "campaign": {...}, "spent_fen": 0, "remain_fen": 50000 } }
```

规则（都是服务端硬校验，前端别自称合规）：
- 广告位必须属于你的租户且 `status='on'`，否则 `SLOT_NOT_FOUND` / `SLOT_OFF`；
- `pricing` 只能 `CPM` / `CPC`；`unit_price_fen` 必须是正整数（分）；
- `budget_fen` 不传或 0 = 不限额；`start_day`/`end_day` 用 `YYYY-MM-DD`（UTC），不传 = 不限；
- `ad_class` 非 `VIRTUAL` 必须带 `compliance_ref`，否则 `COMPLIANCE_MISSING`；
- `campaign_id` 不传自动生成；撞 id 返回 `CAMPAIGN_EXISTS`。

### 8.2 上报事件

```
POST /api/v1/ad/events
{ "client_req_id": "imp-0001", "event_id": "ev_9a2b",
  "campaign_id": "cmp-banner-cpm", "kind": "impression", "player_id": "acc-player-1" }
```

- **必填**：`event_id`、`client_req_id`、`campaign_id`、`kind`。`slot_id` 由活动反查，不用传。
- `kind`：`impression` / `click`（除 `click` 外一律按曝光记）。
- `event_id` 与 `client_req_id` 双唯一：任一重复即返回 `DUPLICATE_EVENT`，**不计费**。
- **M1 新增两种拒收**：未到投放窗口 → `CAMPAIGN_OFF`；预算已打满 → `BUDGET_EXHAUSTED`。两者都**不落事件**，你的客户端照常渲染就行，别重试打点（越重试越浪费）。

### 8.3 计费公式（可手算复核）

```
CPM: amount = round(impressions × unit_price_fen ÷ 1000)
CPC: amount = clicks × unit_price_fen
CPA: 预留，不结算
封顶: amount = min(amount, max(0, budget_fen − 其他日已结算额))
```

日结 `POST /ad/settle`（可带 `campaign_id` 精确指定活动，同广告位多活动时建议必传）：按 `(slot_id, UTC 日)` 唯一，**覆盖式重算**（不是累加）。同一天跑十次，结果一样。返回里带一句人话 `basis`：

```
CPM 800 分/千次 × 1000 次曝光 ÷ 1000 = 800 分（四舍五入到分）
...
；预算封顶：已消耗 49800 / 预算 50000，剩余 200 分，按剩余结算
```

### 8.4 分成（🧩）

| 分成方 | 基点 |
|---|---|
| 平台 | 3000（30%） |
| 游戏 | 5000（50%） |
| 商户 | 2000（20%） |

`floor(amount × bp ÷ 10000)` 逐方取整，尾差归平台。800 分 → 240 / 400 / 160，合计 800 ✓。

### 8.5 反刷量（写进你的客户端设计里）

- 曝光/点击必须由平台生成 `event_id`，别让客户端随便编。
- 每玩家每日频次上限、每设备每小时上限。
- **广告收益只能换游戏内道具，不能换法币余额**——否则刷曝光套现是必然。
- 结算覆盖式重算，天然抗重复结算。

---

## 9. 结账与结算：两个东西，别搞混

| | 结账（checkout） | 结算（settlement） |
|---|---|---|
| 谁在用 | 玩家 | 商户 / 游戏运营 |
| 何时 | 一次购买 | 每天收工后 |
| 结果 | 余额减少、道具到账 | 平台把钱分给商户与游戏 |
| 接口 | `POST /checkouts` + `/pay`（✅ M1） | `POST /statements` 日结（🧩 M2） |

### 9.1 结账（✅ M1 已落地）

购物车 3 件一次付款 → 一次扣款 → **一条聚合流水**（`product_id` 为空、金额为合计）+ **一条账本记录**；配送道具逐件写 `player_item`。跨商户**不允许合并**。

```
POST /api/v1/checkouts
{ "client_req_id": "co-0001", "account_id": "acc-player-1" }
→ data.checkout = { "checkout_id": "CO_...", "status": "OPEN", "amount_fen": 0, "items": [] }

POST /api/v1/checkouts/{checkout_id}/items
{ "product_id": "SKU-COFFEE", "qty": 2 }
→ data.checkout = { "amount_fen": 2400, "items": [{ "product_id": "SKU-COFFEE", "qty": 2, "price_fen": 1200 }] }

POST /api/v1/checkouts/{checkout_id}/pay
→ { "ok": true, "code": "OK", "data": { "checkout": { "status": "PAID", "amount_fen": 2400 },
     "biz_flow_id": "BF...", "ledger": { "seq": 1, "hash": "..." } } }
```

必须知道的四条（都是真实现，不是设计）：
- **入车即占库存**：`items` 那一刻就条件扣库存，别人买不到；移除（`/items/remove`）或取消（`/cancel`）才回补。所以**别让购物车挂着过夜**——占库不释放会饿死库存。
- **同款累加**：同一 `product_id` 再加就是 `qty` 累加，不会出现两行同款。
- **金额一律服务端按快照价重算**：客户端传 `product_id` + `qty` 就行，传价格没用。
- **付款幂等**：同一会话再调 `/pay` 返回 `OK_IDEMPOTENT`，不二次扣款；已付款的会话不能 `/cancel`（`CHECKOUT_PAID`），要退钱走 `/orders/{id}/refund`。

失败口径：空车 `CHECKOUT_EMPTY`；余额不足 `INSUFFICIENT_BALANCE`（**会话仍 `OPEN`**，可充值后重付）；同租户换设备付款 `DEVICE_MISMATCH`。

门户里也能直接结账（页面已接「加车 + 结账」按钮）：

```
POST /portal/{token}/checkout
{ "client_req_id": "EXC-0001",
  "items": [ { "product_id": "SKU-COFFEE", "qty": 2 }, { "product_id": "SKU-DOUBLE", "qty": 1 } ] }
```

服务端代玩家建会话 → 入车 → 付款，任一件失败就整单取消并回补库存（返回 `OUT_OF_STOCK` / `INSUFFICIENT_BALANCE`）。同 `client_req_id` 重放返回 `OK_IDEMPOTENT`，不重复扣款。

### 9.2 结算三列账

对账单（M2）就三列，先记住它，后面所有争执都在这三列上：

```
货款 gross   = Σ paid − Σ refund
保费 premium = Σ 保费 − Σ 退保费
广告 ad      = 商户应得分成
平台服务费    = gross × 5%（默认 500bp）
应付 net     = gross + premium + ad − 平台服务费
```

例：`6600 + 378 + 160 − 330 = 6808 分`。

---

## 10. 对账：三态怎么读、出问题怎么办（🟡 引擎有 / 🧩 对账单产品未有）

现有对账引擎已经是完整的：`CONFIRMED` / `ABSENT` / `PENDING` 三态 + Proof 举证包。

拿到对账单后（M2），你自己按同样口径算一遍，比对 `digest`：

| 你的结果 | 平台结果 | 判定 | 你该做什么 |
|---|---|---|---|
| 有 | 有，digest 一致 | `CONFIRMED` | 开票、收款 |
| 无 | 有 | `ABSENT`（平台多记） | 要 Proof：`biz_flow_id` + 账本 seq + 哈希，核对是否漏单 |
| 有 | 无 | `ABSENT`（平台漏记） | 带上原 `client_req_id` 重放一次，幂等会接住 |
| 数据不全 / 断链 | — | `PENDING` | 不结论，重新拉一次，别急着改账 |

**要点**：`PENDING` 不是错误，是"证据还没到齐"。当成错误去补账，只会补出第二笔。

---

## 11. 发票（🧩 M2）

```
POST /api/v1/invoices
{ "statement_id": "st_20261215_MER-BLACKSMITH", "buyer_type": "enterprise",
  "buyer_name": "阿岩商会", "buyer_tax_no": "GAME-0001", "tax_rate_bp": 600 }
```

规则：

- **一张对账单只能开一张票**，重复申请返回已有票。
- `tax = round(amount × rate_bp ÷ (10000 + rate_bp))`，`net = amount − tax`。
  例 6808 分 / 6% → 税 385，不含税 6423，`6423 + 385 = 6808` ✓。
- 状态：`APPLIED → ISSUED → VOID`。作废后要重开，走新票。
- **这是模拟凭证**，不对接税务系统。字段按真实发票最小集设计，`external_ref` 留给将来接真实平台。别拿去跟玩家说"这是税务局认可的发票"。

---

## 12. 安全红线（逐条都有人踩过）

| # | 红线 | 后果 |
|---|---|---|
| 1 | 浏览器/客户端不许持 `secret` | 谁拿到谁就能替你的设备下单、刷广告 |
| 2 | 金额不信前端 | 前端改价 = 免费拿货 |
| 3 | 租户必须先隔离再上线 | 两个游戏共用实例会互相看到商品与余额（**MVP 现状就是没隔离**，M0 必修） |
| 4 | 幂等键必须由你生成并持久化 | 网络重试会重复扣款 / 重复发货 |
| 5 | 统计日按 **UTC** 切 | 北京时间 00:00–08:00 的交易算前一天，这是已定口径（A4），别当 bug |
| 6 | 出口 token 一次性 | 否则可重放、可跨商户串门 |
| 7 | 广告收益不可兑法币 | 刷量套现 |

---

## 13. 接口总表（含实现状态）

| 方法 | 路径 | 状态 | 说明 |
|---|---|---|---|
| GET | `/api/v1/health` | ✅ | 免签名 |
| GET | `/api/v1/meta/schema` | ✅ | 免签名，看表结构与索引 |
| GET | `/api/v1/catalog` | ✅ | 商品目录（**按签名设备租户**过滤） |
| GET | `/api/v1/account/{id}` | ✅ | 余额 + 已发道具（租户不符 404） |
| POST | `/api/v1/account/{id}/credit` | ✅ | 入账（营业款结转 / 初始资本注入，`client_req_id` 幂等） |
| POST | `/api/v1/orders` | ✅ | 下单（`client_req_id` 幂等；商品须同租户） |
| GET | `/api/v1/orders/{id}` | ✅ | 单号取单（id = `biz_flow_id`） |
| POST | `/api/v1/orders/{id}/pay` | ✅ | 支付 |
| POST | `/api/v1/orders/{id}/refund` | ✅ | 整单退款（仅 `step=3`，需 `client_req_id`） |
| GET | `/api/v1/ad/slots` | ✅ | 广告位 + 在投 + 今日计数 + 结算 |
| POST | `/api/v1/ad/events` | ✅ | 曝光/点击（`event_id` 幂等 + 发布闸门） |
| GET | `/api/v1/ad/stats` | ✅ | 按日统计（默认 UTC 今天） |
| POST | `/api/v1/ad/settle` | ✅ | 日结，覆盖式重算 |
| GET | `/api/v1/ad/publishable/{campaign_id}` | ✅ M0 | 发布闸门判定（`publishable` / `ad_class` / `why`） |
| GET | `/api/v1/ledger/{device}` | ✅ | 锚点 + 记录 |
| GET | `/api/v1/merchants` | ✅ M0 | 本租户商户目录 |
| POST | `/api/v1/exits` | ✅ M0 | 开出口，返回 `token` + `portal_url` |
| GET | `/api/v1/exits`、`/api/v1/exits/{id}` | ✅ M0 | 出口列表 / 单个出口 + 流水汇总 |
| POST | `/api/v1/exits/{id}/close` | ✅ M0 | 主动关门（仅签发设备） |
| GET | `/portal/{token}` | ✅ M0 | 商户门户页（免签，零密钥；M1 起带「加车 + 一键结账」） |
| POST | `/portal/{token}/buy` | ✅ M0 | 门户单件下单 + 即时结算（免签） |
| POST | `/portal/{token}/checkout` | ✅ M1 | 门户一次结账多件（免签，任一件失败整体回滚） |
| POST | `/portal/{token}/close` | ✅ M0 | 门户关闭（免签） |
| GET | `/portal/{token}/state` | ✅ M0 | 门户状态（免签） |
| GET | `/portal/{game_slug}` | 🧩 M2 | 出口大厅（本游戏商户目录页） |
| POST | `/api/v1/checkouts` | ✅ M1 | 开结账会话（购物车） |
| GET | `/api/v1/checkouts`、`/checkouts/{id}` | ✅ M1 | 会话列表 / 单个会话（含 `items[]`） |
| POST | `/api/v1/checkouts/{id}/items` | ✅ M1 | 入车（当场条件扣库存，同款累加） |
| POST | `/api/v1/checkouts/{id}/items/remove` | ✅ M1 | 出车（回补库存） |
| POST | `/api/v1/checkouts/{id}/pay` | ✅ M1 | 结账（一次扣款 + 一条聚合流水 + 一条账本） |
| POST | `/api/v1/checkouts/{id}/cancel` | ✅ M1 | 取消会话（回补全部库存） |
| POST | `/api/v1/checkouts/{id}/refund` | 🧩 M2 | 整单退（现在走 `/orders/{id}/refund`） |
| GET | `/api/v1/ad/campaigns` | ✅ M1 | 本租户活动（含预算/排期/分级） |
| POST | `/api/v1/ad/campaigns` | ✅ M1 | 投放（预算 + 排期 + 分级闸门） |
| GET | `/api/v1/insurance/products` | ✅ M1 | 险种（费率/最低保费/保额） |
| POST | `/api/v1/policies` | ✅ M1 | 投保（保费按标的算，单独上链） |
| GET | `/api/v1/policies`、`/policies/{id}` | ✅ M1 | 保单列表 / 明细 |
| POST | `/api/v1/policies/{id}/claim` | ✅ M1 | 理赔受理（只留痕 + 登记赔付出账，**不赔付**） |
| GET | `/api/v1/insurance/adapter` | ✅ M1.5 | 当前保险适配器：`name` / `mode` / `capabilities` |
| GET | `/api/v1/insurance/outbox` | ✅ M1.5 | 本租户外发队列（`CLAIM_SETTLE` / `VOID_ON_REFUND`，默认 `PENDING`） |
| POST | `/api/v1/statements` | 🧩 M2 | 生成日对账单 |
| GET | `/api/v1/statements/{id}` | 🧩 M2 | 取对账单 + digest |
| POST | `/api/v1/invoices` | 🧩 M2 | 开票 |
| GET | `/api/v1/invoices/{id}` | 🧩 M2 | 查票 |

---

## 14. 常见错误码

| 码 | 含义 | 处理 |
|---|---|---|
| `OK` | 成功 | — |
| `OK_IDEMPOTENT` | 幂等命中，未重复执行 | 正常，按原结果继续 |
| `UNKNOWN_DEVICE` | 设备不在册 | 查 `x-device` 是否拼错、是否已登记 |
| `UNAUTHORIZED` | 签名不匹配 / ts 超窗 | 检查六段签名原文、`path` 是否带 `/api/v1`、机器时钟 |
| `REPLAY_NONCE` | nonce 重复 | 每次请求重新生成，不是复用 |
| `DEVICE_MISMATCH` | 订单归属不符 | 只有下单设备能支付 |
| `INSUFFICIENT_BALANCE` | 余额不足 | 先走 `/account/{id}/credit` 入账 |
| `PRODUCT_NOT_FOUND` / `PRODUCT_OFF` / `OUT_OF_STOCK` | 商品不存在 / 下架 / 库存不足 | 重拉目录 |
| `FLOW_NOT_FOUND` | 单号不存在 | 查 `biz_flow_id` |
| `DUPLICATE_EVENT` | 广告事件重复 | 正常，不计费 |
| `CAMPAIGN_NOT_FOUND` | 活动不存在 / 无在投 | 查 `campaign_id` 与状态 |
| `ANCHOR_CONFLICT` | 账本追加冲突（并发/链尾被抢） | 整笔已回滚，重试即可，**不要手工补账** |
| `BAD_REQUEST` / `BAD_JSON` | 缺必填 / 体不是 JSON | 逐字段核对 |
| `MERCHANT_NOT_FOUND` | 商户不存在（或不属于本租户） | 先 `GET /merchants` |
| `MERCHANT_OFF` | 商户已停用 | 换商户 |
| `EXIT_NOT_FOUND` | 出口不存在 / token 验签失败 | 重新开出口 |
| `EXIT_CLOSED` | 出口已关闭或已过期 | 重新开出口 |
| `NOT_PUBLISHABLE` | 广告分级缺凭证，拒计费 | 补 `compliance_ref` 或改回 `VIRTUAL` |
| `ACCOUNT_NOT_FOUND` | 账户不存在或不属于本租户 | 核对 `account_id` |
| `CHECKOUT_NOT_FOUND` / `CHECKOUT_CLOSED` | 结账会话不存在 / 已付款或已取消 | 开新会话；已付款的去查 `/orders/{biz_flow_id}` |
| `CHECKOUT_EMPTY` | 空车付款 | 先 `/items` 入车 |
| `CHECKOUT_PAID` | 已付款会话想取消 | 走 `/orders/{id}/refund` |
| `ITEM_NOT_FOUND` | 车里没有这件 | 先查 `GET /checkouts/{id}` 的 `items` |
| `INSURANCE_NOT_FOUND` / `INSURANCE_OFF` | 险种不存在 / 已停售 | 重查 `/insurance/products` |
| `POLICY_NOT_FOUND` / `POLICY_NOT_ACTIVE` | 保单不存在 / 状态不允许理赔 | 查 `/policies/{id}`；已 `CLAIMED` 的重复受理返回 `OK_IDEMPOTENT` |
| `SLOT_NOT_FOUND` / `SLOT_OFF` | 广告位不存在或不属于本租户 / 已停用 | 先 `GET /ad/slots` |
| `CAMPAIGN_EXISTS` | 活动 id 重复 | 换 `campaign_id` 让服务端生成 |
| `COMPLIANCE_MISSING` | 非 VIRTUAL 活动没带 `compliance_ref` | 补凭证号，或先做 `VIRTUAL` |
| `CAMPAIGN_OFF` | 不在投放窗口内 | 到 `start_day` 再投，别重试打点 |
| `BUDGET_EXHAUSTED` | 预算已用尽 | 追加预算（新建活动）后再说 |
| `OK_PLACEHOLDER` | 占位适配器返回（理赔出账 / 退保未外发） | 正常；`handled=false` 表示没有系统真动手 |
| `ADAPTER_ERROR` | 保险适配器抛异常 | 外发记 `FAILED`，交易不受影响；查 `GET /insurance/outbox` |

---

## 15. 验收清单（照着打勾）

- [ ] `/health` 和 `/meta/schema` 免签名可访问
- [ ] 用 `DEV-GAME` 能跑通「下单 → 支付 → 查账本」，`anchor.seq` 递增
- [ ] 同一个 `client_req_id` 重发两次，只产生一单、只扣一次库存
- [ ] 故意用错 secret 请求，被拒（不是 200）
- [ ] 广告同一事件重发，返回 `DUPLICATE_EVENT`，计数不涨
- [ ] 同一天连跑两次日结，结算额完全相同（覆盖式）
- [ ] 退款后余额与库存回到原值，账本多一条负数记录
- [ ] 游戏服务端以外的地方（浏览器/客户端）搜不到 `secret`
- [ ] 两个测试游戏接同一实例时，看不见对方的商品与余额（M0 已实现，用 `DEV-A1` / `DEV-B1` 对拍）
- [ ] 开出口拿到 `portal_url`，在浏览器打开能看到商户名与商品（M0 已实现）
- [ ] 门户里两次下单，`GET /exits/{id}` 的 `agg.total_fen` 等于两单之和，账本 `seq` 连续（M0 已实现）
- [ ] 关闭出口后页面显示"已结算关闭"，再下单返回 `EXIT_CLOSED`（M0 已实现）
- [ ] 无 `compliance_ref` 的 `ALLIANCE` 活动上报事件返回 `NOT_PUBLISHABLE`（M0 已实现）
- [ ] 非 `VIRTUAL` 活动不带 `compliance_ref` 时，`POST /ad/campaigns` 就返回 `COMPLIANCE_MISSING`（M1 已实现）
- [ ] 开结账会话入车 2 件，库存立刻减少；移除后回补（M1 已实现）
- [ ] 一次 `/pay` 只扣一次款，账本只多一条记录，`checkout.status=PAID`（M1 已实现）
- [ ] 同一会话再 `/pay` 返回 `OK_IDEMPOTENT`，余额不变（M1 已实现）
- [ ] 预算 1 分的活动，曝光结算打满后再上报返回 `BUDGET_EXHAUSTED`（M1 已实现）
- [ ] 标的 3600 分 × 600bp = 216 分保费，且账本多一条 `premium` 记录（M1 已实现）
- [ ] 理赔受理后余额不变（说明没偷着出账），`GET /policies/{id}` 显示 `CLAIMED`（M1 已实现）
- [ ] 门户页点「加车 → 结账」一次成交多件，页面日志出现 `结账成交 BF... · 合计 ... 分`（M1 已实现）
- [ ] 理赔后 `GET /insurance/outbox` 有一条 `CLAIM_SETTLE / PENDING`，`external_ref` 为空（M1.5 已实现）
- [ ] 整单退款后响应里 `void_on_refund` 非空，且保单状态仍是 `ACTIVE`（M1.5 已实现）

---

## 16. 下一步

M0、M1 与 M1.5 都已落地（出口门户 + 接口级租户隔离 + 广告闸门 + 结账聚合 + 广告投放/预算/排期 + 最小保单 + 理赔/退保外发占位），标 ✅ 的都是能跑的。

剩下是 **M2：三方分成 → 对账单（statement）→ 发票（invoice）**，以及这几件与 M1 的接缝：
- 赔付出账与退保的真实执行（M1.5 只登记外发、占位适配器；真执行在外部保险系统，本系统留 `BIZFLOW_INSURANCE_ADAPTER` 接口）；
- 外发重试与外部回执对账（占位阶段不需要）；
- 出口大厅 `/portal/{game_slug}`（现在一次链接只对应一个商户）；
- 门户商品按商户细分（现在按租户）。

M2 的契约在本手册里保留、标 🧩——现在调用会 404，属于正常。

自检脚本：`cd mvp && node tools\m1-check.js`（47 条，含结账/投放/预算/保单/门户结账/外发占位）。
平台侧的操作（起服务、跑六个验证脚本、9 个缺陷开关怎么演示漏洞）看 `USER-GUIDE.md`。
