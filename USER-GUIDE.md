# BizFlow MVP 用户使用手册

> **版本**：v0.1 · 2026-12-15 · 本地零依赖版
> **定位**：参考实现 / 低级演示 · 不约束其他仓
> **语言**：Node.js 24+ 或 Go 1.27+（二选一，本地默认 Node.js）

---

## 1. 功能状态速查

| 能力 | 状态 | 说明 |
|---|---|---|
| **账本哈希（bizflow 域）** | ✅ 完整 | 链式哈希 + 创世哈希 + 续链判定，与 cane 设备侧 `lightapp_witness.c` 字节对拍一致 |
| **账本哈希（cane 域 · 路线 A）** | ✅ 完整 | 双轨制，`impl_id=2` 标识 cane 云端；clock_trust 为 4B uint32（bizflow 是 1B） |
| **账本摄入** | ✅ 完整 | 自洽校验 + bizflow/cane 双源映射 + 断链异常标记 |
| **对账举证口** | ✅ 完整（三态判定 + Proof 构造） | CONFIRMED / ABSENT / PENDING 六 case 优先级严格对齐 T4；断链检测 + stale 记录 + clockTrustBreak |
| **设备鉴权** | ✅ 完整 | HMAC-SHA256 五字段签名域 + ts ±300s 窗口 + nonce 600s 防重放 + 9 个缺陷开关（H01-H11）可演示原始漏洞 |
| **收银状态机** | ✅ 完整 | Pending → Paid → Done；任意状态可跳 Abnormal；幂等空操作 |
| **MQTT Broker 消费** | ❌ 无 | Go 后端独有（需 EMQX），Node.js 版用 HTTP + WebSocket 调试协议 |
| **PostgreSQL + Redis** | ❌ 无 | Go 后端传输层独有；Node.js 版用 SQLite WAL（零依赖） |
| **对账 DB 查询**（定位 rec/chain/anchor/key） | ❌ 无 | Go 后端独有（PG 事务）；Node.js 版对账走纯逻辑三态判定（输入上下文由 HTTP handler 构造） |

**测试覆盖**：Go 92 例全绿 + Node.js 222 例全绿 = **314 例全绿**
**端到端验证**：四件套脚本（restart 15 / concurrency 14 / ad-check 11 / experiment）= **40+ 断言**

---

## 2. 快速启动（三步）

### 前置

| 环境 | 版本 | 验证命令 |
|---|---|---|
| Node.js | ≥ 18 | `node --version`（本机已装 v24.19.0） |
| Go（可选） | ≥ 1.21 | `go version`（仅云端跑 Go 后端时需要） |

### ① 拉起 Node.js MVP 服务（本地零依赖）

```cmd
cd mvp
start.cmd
```

或者手动：
```bash
cd mvp
node server.js
```

成功后看到：
```
BizFlow 本地交易中心（简易版）已启动
本机地址：http://127.0.0.1:8787
数据库：mvp/data/bizflow.db（SQLite / WAL）
```

数据库文件 `mvp/data/` 会自动创建，删库即重置。

### ② 打开可视化界面

浏览器访问：

| 页面 | URL | 说明 |
|---|---|---|
| **收银操作台**（默认） | `http://127.0.0.1:8787/` | 主控制台：设备列表 + 开关面板 + 实时流水 + 账本 + 钩子留痕 |
| **小游戏接入示例** | `http://127.0.0.1:8787/demo/game.html` | 真实 HTTP API 接入演示：下单 → 收银台支付 → 账本落链 |
| **商城示例** | `http://127.0.0.1:8787/demo/mall.html` | 广告曝光 → 结算入账（D2 CPM 模式） |

### ③ 跑端到端验证脚本

新开一个终端窗口（server 必须保持运行）：

```cmd
cd mvp\tools

REM 主 server 端口 8787 的端到端支付流程
node experiment.js

REM 重启恢复能力（独立库 + 独立端口 8899）
node restart-check.js

REM 并发幂等性（两进程共用库 + 端口 8897/8898）
node concurrency-check.js

REM 9 个缺陷开关的"错误模式"验证（独立库 + 端口 8896）
node ad-check.js
```

**全部 PASS**（本机实测 40+ 断言全绿），每个脚本删库可重复运行。

---

## 3. 设备鉴权与 API 接入

所有 `/api/v1/*` 接口需在请求头携带：

```
x-device:   设备ID           （例 DEV-GAME）
x-ts:       当前秒级时间戳    （例 1734240000）
x-nonce:    16 位随机串       （600s 内不可重用）
x-sign:     HMAC-SHA256 hex   （签名域见下）
```

### 签名域

```
sign = HMAC-SHA256( secret, `${METHOD}\n${path}\n${sha256hex(rawBody)}\n${ts}\n${nonce}` )
```

- `path` = URL 路径（例 `/api/v1/orders`，不含 query）
- `sha256hex("")` = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`
- `ts` ±300s 窗口；`nonce` 600s 内不可复用

### 预置设备

| 设备 ID | 密钥 | 所属租户 | 用途 |
|---|---|---|---|
| `DEV-A1` / `DEV-A2` | `sk-a1-7f3c91d2e5` / `sk-a2-2b8e40c1f7` | T1 晨光便利店 | 收银台 |
| `DEV-B1` / `DEV-B2` | `sk-b1-9d1a55e3c2` / `sk-b2-4c7f02a9d8` | T2 海味档 | 档口机 |
| `DEV-GAME` | `sk-game-5e1c8b73a0` | T1 | 小游戏接入端 |
| `DEV-X9` | 未注册 | — | 演示"设备不在册"拒绝 |

### 核心 API

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/v1/health` | ❌ | 健康检查 |
| GET | `/api/v1/meta/schema` | ❌ | 返回数据库表结构 |
| GET | `/api/v1/catalog` | ✅ | 商品/广告位目录 |
| POST | `/api/v1/orders` | ✅ | **下单**（幂等 key = client_req_id） |
| GET | `/api/v1/ad/slots` | ✅ | 广告位列表 |
| POST | `/api/v1/ad/events` | ✅ | 广告曝光/点击事件 |
| GET | `/api/v1/ad/stats` | ✅ | 广告统计 |
| POST | `/api/v1/ad/settle` | ✅ | 广告结算入账 |

### 示例：Node.js 客户端

```javascript
const crypto = require('crypto');
const https = require('http');

const secret = 'sk-game-5e1c8b73a0';
const ts = Math.floor(Date.now() / 1000);
const nonce = crypto.randomBytes(8).toString('hex');
const body = JSON.stringify({ client_req_id: 'txn-001', pay_type: 'nfc_tap', amount_fen: 500 });

const raw = `POST\n/api/v1/orders\n${crypto.createHash('sha256').update(body).digest('hex')}\n${ts}\n${nonce}`;
const sign = crypto.createHmac('sha256', secret).update(raw).digest('hex');

const req = https.request({
  hostname: '127.0.0.1', port: 8787, path: '/api/v1/orders', method: 'POST',
  headers: {
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
    'x-device': 'DEV-GAME', 'x-ts': ts, 'x-nonce': nonce, 'x-sign': sign,
  },
}, (res) => { let d=''; res.on('data', c=>d+=c); res.on('end', () => console.log(res.statusCode, d)); });
req.on('error', console.error); req.write(body); req.end();
```

### WebSocket 调试协议

```
ws://127.0.0.1:8787/ws
```

实时推送：流水事件 / 账本变更 / 钩子触发 / 状态跃迁。**本地演示用**，真实设备侧不走 WS，走 MQTT（Go 后端独有）。

---

## 4. 账本纯函数（可脱离 MVP 单独用）

5 个 Go→Node.js 翻译的账本纯函数，**零依赖**，直接 `require`：

```javascript
const { computeRecordHash, computeCaneRecordHash, verifyContinuity, genesisHash, caneGenesisHash }
  = require('./lib/ledger-hash');
const { mapCaneTxnToRecord, parseCaneTxn } = require('./lib/cane-parser');
const { signPayload, verify } = require('./lib/hmac-verify');
const { canTransition, nextSteps, alreadyReached, stepToStatus, STEP } = require('./lib/statemachine');
const { buildProof, decideVerdict, CONFIRMED, ABSENT, PENDING } = require('./lib/reconcile-verdict');
```

| 模块 | 测试 | 说明 |
|---|---|---|
| `ledger-hash.js` | 22 PASS | 账本哈希（bizflow + cane 双轨 + 续链判定 + 创世哈希） |
| `cane-parser.js` | 65 PASS | 16B `cane_txn_t` 解码 → bizflow 封套 + clock_trust 宽域守卫 |
| `hmac-verify.js` | 32 PASS | HMAC-SHA256 五字段签名 + ts 窗口 + RecordsDigest JSON 键字典序 |
| `statemachine.js` | 31 PASS | canTransition / alreadyReached / stepToStatus |
| `reconcile-verdict.js` | 72 PASS | buildProof（断链+stale+clockTrustBreak）+ decideVerdict 六 case |

Go↔Node 黄金向量**逐字节一致**（314 例全绿覆盖）。

---

## 5. 缺陷开关（H01-H11）

收银操作台有 9 个缺陷开关，打开后复现 Go 实现原始漏洞：

| 开关 | 漏洞 | 演示效果 |
|---|---|---|
| H01 | 设备不在册跳过签名校验 | `DEV-X9` 未注册设备也能下单 |
| H02 | nonce 为空放行 | 重放攻击通过 |
| H03 | ts 窗口校验绕过 | 过期请求通过 |
| H04 | 状态机跳步 | Pending → Done 非法跃迁通过 |
| H05 | 断链不自洽 | 账本哈希链断裂不报错 |
| H06 | 幂等失效 | 相同 client_req_id 生成多条流水 |
| H07 | 租户隔离失效 | T1 设备操作 T2 租户数据 |
| H09 | 钩子留痕不完整 | 审计缺失 |
| H11 | 统计重复计算 | 同一日多次累加 |

关掉开关 = 正确语义；打开 = 漏洞演示。详见 `mvp/doc/协议与UI契约.md §5`。

---

## 6. Go 后端（可选 · 云端版）

Node.js MVP 覆盖了账本哈希 + Cane 解析 + HMAC 验签 + 状态机 + 对账三态（纯逻辑部分）。Go 后端额外支持：

- **MQTT Broker 消费**（EMQX，confirm/status/abnormal 三 topic）
- **PostgreSQL 持久化**（WAL + READ COMMITTED）
- **Redis nonce 防重放**（TTL 600s）
- **对账 DB 查询层**（rec/chain/anchor/key 定位）

Go 后端零依赖纯逻辑测试本地可跑：

```bash
cd bizflow
go build ./...       # 零报错
go test ./... -count=1 -short   # 92 例全绿
```

传输层测试需 PG + Redis + EMQX，通过 `deploy/docker-compose.yml` 拉起（Docker Desktop）。

---

## 7. 目录结构速查

```
bizflow/
├── cmd/
│   ├── server/main.go        ← Go HTTP 入口（传输层）
│   └── e2e/main.go           ← Go 端到端联调
├── internal/                  ← Go 后端 3 层
│   ├── ledger/   # 纯逻辑   账本哈希 11 例
│   ├── id/       # 纯逻辑   雪花 ID 7 例
│   ├── mqtt/     # 纯逻辑   HMAC 验签 11 例
│   ├── router/   # 纯逻辑   路由注册 5 例
│   ├── middleware/ # 纯逻辑 JWT+tenant 10 例
│   ├── config/              config_hash 指纹
│   ├── service/             业务逻辑层（接口 mock 38 例）
│   ├── handler/             HTTP handler + validator
│   ├── db / store / engine 传输层
│   ├── auth / model          辅助
├── mvp/                       ← Node.js MVP（本地零依赖）
│   ├── server.js            HTTP server + WebSocket + SQLite WAL
│   ├── start.cmd / .ps1     Windows 一键启动
│   ├── lib/                 9 个模块（含 5 个 Go→Node 翻译）
│   ├── tools/               8 个脚本（4 个验证 + 4 个 Go→Node 测试）
│   ├── migrations/          4 个 SQL
│   ├── public/              HTML 前端（收银台 + demo）
│   ├── data/                SQLite 运行时（.gitignore 覆盖）
├── doc/                      ← 规约文档
│   ├── 🔵-base/             CONTROL 勘误
│   ├── 🟠-business/         CONTROL 鉴权链 + 对账协议
│   ├── 🟣-聚合层/           参考 D67 云边通道
│   └── archive/             历史归档（38 处引用，保留仓内）
├── deploy/                   ← Docker compose + init.sql
├── configs/config.yaml       ← Go 后端运行时配置
├── tools/t7_verify.py        ← Python 版 cane 哈希验证（三语言对拍）
├── README.md + TASKS.md      ← 规约链 + 知识盲点速查
└── go.mod / go.sum           ← Go 依赖
```

---

## 8. 常见问题

**Q：删库后要重启 server 吗？**
A：不用。SQLite WAL 删库后 server.js 自动重建 schema（ migrations 001-004 自动执行）。

**Q：Node.js MVP 和 Go 后端是什么关系？**
A：两套独立实现，语义一致但传输层不同。Node.js 用 SQLite + HTTP/WS，本地零依赖；Go 用 PG/Redis/MQTT，云端用。账本哈希字节布局**完全一致**（Go↔Node↔Python 三语言对拍）。

**Q：MVP 真实生产能用吗？**
A：不能。MVP 是参考实现 / 低级演示，不约束其他仓。生产级云端对账用 Go 后端 + EMQX + PostgreSQL。

**Q：账本哈希和 cane 设备侧 lightapp_witness.c 对齐了吗？**
A：对齐。`mvp/lib/ledger-hash.js` 的 `computeCaneRecordHash` 与 cane 固件侧字节级一致（固定黄金向量逐字节对拍通过）。

**Q：对账 Proof 包怎么获取？**
A：Node.js MVP 还没暴露 HTTP reconcile 端点（Go 后端有）。但纯逻辑 `decideVerdict` / `buildProof` 已在 `mvp/lib/reconcile-verdict.js` 实现，输入上下文（recFound/complete/chain/verifyResult）由调用方从 SQLite 查询后传入。

---

## 附录：测试结果快照（2026-12-15）

```
Go 全量       : 92 PASS / 0 FAIL
Node.js 测试  : 222 PASS / 0 FAIL
MVP restart-check       : PASS 15 / FAIL 0
MVP concurrency-check   : PASS 14 / FAIL 0
MVP ad-check            : PASS 11 / FAIL 0
MVP experiment          : (需 server 常驻运行)

总计 : 314 单测 + 40 MVP 断言 = 354 全绿
```
