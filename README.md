# BizFlow — 多租户商户收银集群（支付域参考实现 · 验证中间产物）

> **Apache License 2.0**（延续主仓库 [AICU-SS](https://gitee.com/chider/AICU-SS)）
>
> **定位声明（2026-10-18，作者权威定位）**：本仓库是**验证的中间产物**，属于**较低级的水准参考**，唯一目的是把「导盲手杖服务请求 → 云端收银」的**基本流程跑通**。后期**商超按照自己的系统对本仓库进行适配**——本项目**不参与开发和改造，只提供一个参考**。它不是产品，不是产品线，不面向运营。
>
> - 云端对账 = 🟣 认知层只读聚合 → `knowledge/F-愿景与方法论/F20-从原始采样到采信链的读法.md` + `knowledge/F-愿景与方法论/F21-物理事实就地封印机制.md`
> - 断网重连对账逻辑 → `knowledge/D-控制理论与系统/D14-快慢系统解耦与钉核纪律.md`

---

## 🧠 知识盲点线索速查

> 遇到概念盲区？按代码所在三层，去**主仓 `aicu-ss/knowledge/`** 找对应教案。
> knowledge 总入口：`aicu-ss/knowledge/README.md`（交叉矩阵 + 四条阅读路径）
> 每个教案文件头部都有**三层截断位置**徽章（本次全量加的）。

**物理层盲点：本仓没有（云端无硬件）。**

### 项目专题（BZ-bizflow-server · 8 份教案）

| 文件 | 卡在哪 | knowledge/I-项目专题/BZ-bizflow-server |
|---|---|---|
| `internal/id/snowflake.go` | 雪花 ID 时钟回拨怎么处理？ | [BZ-ID01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-ID01-雪花算法与时钟回拨.md) |
| `internal/handler/reconcile.go` + `service/mqtt.go` | HMAC 签名怎么防重放？nonce 怎么设计？Redis 挂了怎么办？ | [BZ-SEC01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-SEC01-HMAC与重放攻击防护.md) |
| `cmd/e2e` 重发相同 client_req_id | 幂等键为什么要双层（client_req_id + nonce）？ | [BZ-IDEM01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-IDEM01-幂等性与双层幂等键.md) |
| `service/mqtt.go` | MQTT at-least-once 投递 → 怎么消重？confirm/status/abnormal 三 topic 怎么分工？ | [BZ-MQTT01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-MQTT01-MQTT服务质量与重复投递.md) |
| `service/hook.go` + `service/cashier.go` | `work_order` 钩子链为什么"旁路不阻断主链路"？ | [BZ-HOOK01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-HOOK01-主链路与旁路钩子的边界.md) |
| `service/hook.go` statHook | `stat_summary_tenant`（当前态）+ `trace_flow`（时点快照）为什么拆两张表？ | [BZ-TEMP01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-TEMP01-时点快照与当前态的双表拆分.md) |
| `middleware/tenant.go` + `router/router.go` | tenant_set 为什么在 service 层读、middleware 层只是注入？ | [BZ-TENANT01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-TENANT01-多租户隔离与RBAC.md) |
| `service/ledger_repo.go` + `ledger_ingest.go` | 断链异常工单为什么要**独立事务**补写（不能跟主事务一起回滚）？ | [BZ-TXN01](../../aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/BZ-TXN01-数据库事务与隔离级别.md) |

### 判决层盲点（通用控制理论）

| 文件 | 卡在哪 | knowledge/ |
|---|---|---|
| `mvp/` 里的交易判决逻辑 | 为什么一笔交易是一个 Spike 事件？ | `D05-事件驱动仿真与Spike` |

### 认知层盲点（通用愿景/方法论）

| 文件 | 卡在哪 | knowledge/ |
|---|---|---|
| 云端对账、多源聚合 | 聚合怎么保证不回写底层封印？采信链怎么搭？ | `F20-从原始采样到采信链的读法` + `F21-物理事实就地封印机制` |
| 和 cane-sdk / 载具域对接 | 不同域的事件怎么统一分级？ | `H10-中立网关的双接口与责任切割` + `H06-事件分级与升级链` |
| 断网重连对账逻辑 | 云端对账不能影响设备端判决层——钉核纪律怎么执行？ | `D14-快慢系统解耦与钉核纪律` |
| 支付域不同实现怎么隔离（cane NFC vs bizflow 云端） | 不同域的支付流水怎么路由？ | `H04-金融通道与调度通道的域隔离` + `G12-双离线支付的成立条件` |

---

## 🧭 截断层级与主仓对齐

| 层级 | 本仓归属 | 说明 |
|---|---|---|
| **第三级·认知层** | 云端对账服务 | 只读拉取封印记录 → 链式哈希校验 → 对账落账 |
| **主仓铁律** | 慢系统解耦 | 对账失败/延迟不影响设备端判决层 |

### 📋 规约链下一级（改代码前查这里）

| 你的代码动作 | 查什么 | 规约类型 |
|---|---|---|
| 改 Go 后端内部逻辑 | `internal/` 代码注释（规约内嵌）+ `doc/🔵-base/勘误建议-specs-v0.9-3.4-clock_trust输入域歧义-2026-12-04.md`（clock_trust 字段位宽） | 🏷️ 参考 |
| 改 HTTP API / 状态机 / 鉴权链 | `mvp/doc/协议与UI契约.md` + `doc/🟠-business/P0设备鉴权链修复-H01-H02-H03-2026-12-04.md` | ⛔ CONTROL |
| 改广告（**分级/投放/分成**）、出口/门户、商户/保单、清分/对账单/发票 | `doc/🟠-business/游戏收银-商户出口模拟与清结算方案-2026-12-15.md`（M0 已落地：出口门户 / 接口级租户隔离 / `ad_class` 闸门；M1 已落地：结账聚合 / 广告投放与预算排期 / 最小保单；M1.5 已落地：理赔出账与退款退保抽象为外发占位（适配器留 BIZFLOW_INSURANCE_ADAPTER）；M2 仍是草案：分成/对账单/发票；M3 是契约：三层分级离线收款——数币双离线/交通卡/ETC，凭证+补记+三段回执，储蓄卡/二维码/在线支付只占位）+ `mvp/docs/协议与UI契约.md` §10/§11（现行接口与计费口径）+ `aicu-ss/knowledge/K-游戏化/prototype/mvp对接方案.md`（已有接入口径：网关代签/钱包边界/广告去重） + `knowledge/H-架构与组织/H10`（责任切割）+ `knowledge/G-行业参考与竞品地图/G06`（二清判定） | 🏷️ 参考（M0/M1 部分可作 CONTROL 参考，M2 落地后再升） |
| 改数据库 schema | `mvp/migrations/*.sql` + `deploy/init.sql` + `mvp/README.md` | ⛔ CONTROL |
| 改账本哈希字节布局 | Go: `internal/ledger/ledger.go`；Node: `mvp/lib/ledger-hash.js`；Python: `tools/t7_verify.py`（**三种语言同一份字节对拍参考**）+ `doc/🟣-聚合层/D67-云边感知可信通道-语义层与虚拟bus设计.md` + cane 仓 `fw/firmware/sseed/lightapp_witness.c` | ⛔ **必须三语言对拍一致**（T7 断裂点 #1） |
| 改 Go 传输层（PG/Redis/MQTT） | `configs/config.yaml` + `deploy/docker-compose.yml` + `doc/🟠-business/P0设备鉴权链修复-H01-H02-H03-2026-12-04.md` | 🏷️ 参考（bizflow 是参考实现） |
| 修 bug / 加测试 | Go: `go test ./...`（8 个测试包 **96 例顶层测试函数全绿**，另含 7 个子测试；2026-12-17 本机 go1.27.5 实测）；Node mvp 汇总入口: `node mvp/tools/run_all.js`（10 套件 **343 断言全绿**：ledger-hash 22 / cane-parser 65 / hmac-verify 32 / reconcile-verdict 72 / ad-check 11 / restart-check 15 / concurrency-check 14 / game-cashier-check 26 / m1-check 47 / experiment 39）+ `mvp/验证记录.md` | 🏷️ 参考 |
| 改对账举证口（Proof 包） | `doc/🟠-business/第二阶段轻量见证-云端哈希链校验与对账举证口协议草案.md` + `internal/service/reconcile.go` | ⛔ CONTROL（第二阶段规约） |
| 改 `specs/aicu_witness_record.h` 相关 | 主仓修宪流程 | ⛔ **必须走主仓** |

> **本仓无独立 doc 仓**。规约分布在自身 `doc/`（🔵🟠🟣 三层 + archive/）、`mvp/`、代码注释、以及主仓 `aicu-ss/knowledge/I-项目专题/BZ-bizflow-server/`（8 份反向建库教案）里。bizflow 是**参考实现**，不约束其他仓——但账本哈希字节布局必须跟 cane 设备侧 `lightapp_witness.c` 一致（T7 断裂点 #1）。


## 在 AICU-SS 组织中的位置

```
AICU-SS（主仓，宪法 + 认证 + 组织叙事）
   │  定义：specs/ 技术层原语 · 见证链架构（记录/判决/年检三层）
   │
   ├── Watchdog4heart-BT …… 第一应用锚（医疗看护域参考实现）
   │
   └── 支付域（本仓 + aicu-app-cane）
        ├── aicu-app-cane · sdk/ ……… 设备端：导盲手杖 ESP32 SDK（第二应用锚，2026-12-15 起并入单一 app 仓）
        └── aicu-infra/bizflow …… 云端端：本仓（验证中间产物 / 低级参考）
```

- **本仓与主仓的关系**：主仓定标准与架构；本仓是支付域的**云端侧参考实现**，不定义标准。主仓对两仓的关联性审评见 [AICU-SS 组织扩张审评](https://gitee.com/chider/AICU-SS/blob/master/doc/B31-%E7%BB%84%E7%BB%87%E6%89%A9%E5%BC%A0%E5%AE%A1%E8%AF%84-bizflow%E4%B8%8Ecane%E4%B8%A4%E4%BB%93.md)。
- **域中立**：AICU-SS 标准不绑定任何应用域；本仓承载的收银业务逻辑属于支付域，不属于宪法。

## 它解决什么问题

未来导盲手杖（`aicu-app-cane/sdk`，NFC 非接卡）需要云端承接服务请求：设备初始化、支付流转、对账举证。本仓把这条链路的基本流程跑通，作为商超自建系统的对照样本。

## 当前状态（如实）

| 项 | 状态 |
|---|---|
| 工程骨架 + 收银引擎 + 状态机 + 租户/权限/钩子抽象层 | ✅ 已有（Go + Gin + GORM + MQTT + PostgreSQL + Redis + JWT + RBAC） |
| biz_flow_id 双层幂等 + MQTT HMAC 验签 + nonce 防重放 + ts 时间窗 | ✅ 已有 |
| 与 `aicu-app-cane/sdk` 端到端联调 | 🟡 主链路自报已跑通（见归档的 [本地验证记录](doc/archive/takeover-T4-T13-2026-10-19-23/本地验证记录.md)，**未经 AICU-SS 侧复核**）；**见证链段摄入协议已对齐（路线 A 已实现）**——cane 真机记录现可按 cane 域哈希自洽校验 + cane genesis 锚点摄入并映射业务字段（[T7](doc/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md)）；**运行时全链路联调已完成（T12，真 PG/Redis/MQTT 20/20，见 [T12](doc/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md)）**；真机 ESP32 仍未参与（cane 源由 e2e 按设备侧语义复刻上送） |
| Go 编译验证 | ✅ 云端已验证（2026-10-19）+ ✅ 本地已可验证（2026-10-21 纠正：本地 `go1.26.7` 就绪）；`go build` / `go vet` / `go test ./...` 全绿 |
| 端到端联调（T12） | ✅ 本地 Docker 三件套（PG16/Redis7/EMQX5.7）healthy；`cmd/e2e` 8 步 20 断言**全新库首跑 20/20**；联调修复 2 个真 bug（断链工单随事务回滚丢失 / 良性重投落异常工单），见 [T12](doc/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md) |
| 见证链对齐（链式哈希 / 锚点 / 非对称签名 / 对账举证口） | 🟢 T4 草案+编码落地（对账举证端点 + 公钥验签层 + 链路摄入）+ T6 记录封套对齐 specs v0.9 + **T7 路线 A 已实现（cane 真机记录可摄入）** + **T13 config_hash 已落地**（`Config.Fingerprint()` 截 8B 指纹 + `/health` 暴露归因段，见 [T13](doc/archive/takeover-T4-T13-2026-10-19-23/T13-config_hash实际取值.md)） |
| 红线审查 / 测试补强 | 🟢 T10 代码审查已出（红线九条逐条自检，见 [T10](doc/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md)）；🟢 T11 测试补强新增 35 例（middleware/mqtt/id/router 此前零测试，见 [T11](doc/archive/takeover-T4-T13-2026-10-19-23/T11-测试补强矩阵与执行.md)）；🟢 **T14 已修复 T10 唯一阻断项 B1**（`StatHook` 幂等缺失：done 态重跑重复累加金额）——改留痕判据 + 单事务 + 抽窄接口，新增 9 例单测含**反向验证**（拆守卫后复现 3×/2× 金额错误）；🟢 **T12 运行时联调再修复 2 个真 bug**（断链异常工单随事务回滚丢失 / 良性 MQTT 重投落异常工单），真 PG 事务行为已验证；残余限制与待拍板项见 T10 |

> **接管说明（2026-10-21）**：本仓开发由小玄子（WorkBuddy）接手（用户指派）。接管后 T4–T13 设计/编码/测试/联调文档**已归档**至 [`doc/archive/takeover-T4-T13-2026-10-19-23/`](doc/archive/takeover-T4-T13-2026-10-19-23/)，其中 [接管后开发计划](doc/archive/takeover-T4-T13-2026-10-19-23/BizFlow-接管后开发计划-2026-10-21.md) 为进度核查依据，当前任务状态唯一来源为 [TASKS.md](TASKS.md)。

## Go 后端分层（方案 B 解耦 · 2026-12-15 验证）

Go 后端已显式分三层，**纯逻辑层本地零依赖可跑**：

| 层 | 包 | 依赖 | 测试 | 说明 |
|---|---|---|---|---|
| **纯逻辑层** | `internal/ledger/` `internal/id/` `internal/mqtt/` `internal/router/` `internal/middleware/` | 零 | 44 例全绿 | 账本哈希（cane 双轨）/ 雪花 ID / HMAC 验签 / 路由注册 / JWT+tenant 守卫 |
| **业务逻辑层** | `internal/service/` `internal/handler/` `internal/config/` | 接口 mock（零真 DB） | 48 例全绿 | 账本摄入、对账举证口、状态机、收银引擎、钩子链；构造函数注入 `*gorm.DB` 但内部全走 `LedgerStore` / `FlowStore` / `statStore` 接口 |
| **传输层** | `internal/db/` `internal/store/` `internal/engine/` `cmd/server` `cmd/e2e` | PG / Redis / EMQX | 无单测 | GORM 连接 / MQTT 订阅 / HTTP server / 端到端联调 |

**本地跑**（Windows，已实测）：
- `go build ./...` — 零报错
- `go test ./... -count=1` — **92 例全绿**（零外部依赖）
- `node mvp/tools/ledger-hash-test.js` — **22 例全绿**，Go↔Node 固定黄金向量逐字节一致

**Node.js mvp 账本翻译**（方案 B 两轮共 5 模块，全部零 npm 依赖，314 例全绿）：

| 模块 | Node.js | Go 源 | 测试 | 说明 |
|---|---|---|---|---|
| 账本哈希（bizflow + cane 双轨） | `mvp/lib/ledger-hash.js` | `internal/ledger/ledger.go` | 22 PASS | computeRecordHash / computeCaneRecordHash / verifyContinuity / genesisHash / caneGenesisHash |
| Cane payload 解析 + 封套映射 | `mvp/lib/cane-parser.js` | `service/ledger_ingest.go:136-222` | 65 PASS | 16B cane_txn_t 解码 → bizflow 封套；clock_trust 宽域守卫；3 个 mapper |
| MQTT HMAC 验签 + RecordsDigest | `mvp/lib/hmac-verify.js` | `internal/mqtt/verify.go` | 32 PASS | HMAC-SHA256 五字段签名 + H-03 RecordsDigest（JSON 键字典序对齐 Go） |
| 状态机跃迁 + 幂等判定 | `mvp/lib/state-machine.js` | `service/state_machine.go` + `cashier.go:134-191` | 31 PASS | canTransition / nextSteps / alreadyReached（防重投幂等空操作）/ stepToStatus |
| 对账三态判定 + Proof 构造 | `mvp/lib/reconcile-verdict.js` | `service/reconcile.go:L111-175` | 72 PASS | buildProof（断链检测 + stale + clockTrustBreak）+ decideVerdict 六 case（CONFIRMED/ABSENT/PENDING 优先级严格对齐 T4） |

**未解耦**（~500 行需 DB 事务，留在 Go 传输层）：CashierEngine.InitFlow（ON CONFLICT DO NOTHING + 事务）、AdvanceStep CAS 更新、hookChain goroutine + panic recover、MQTT 消费订阅层、对账 Query 的 DB 查询（定位 rec/chain/anchor/key）。

## 已知差距（对照 AICU 见证链架构）

1. **cane 设备记录摄入协议（已对齐·路线 A）**：cane 设备侧哈希输入域（`lightapp_witness.c`：无 version/ts_utc/归因段、trust 4B、genesis 固定标签、payload 16B 定长）与 bizflow 云端重算域（`internal/ledger`：含 version/ts_utc/归因段、trust 1B、genesis=设备 ID、payload 业务字段）不一致 → 原状 cane 真机记录摄入必判断链。T7 已按**路线 A**实现：云端复现 cane 输入域（`ComputeCaneRecordHash`/`CaneGenesisHash`），ingest 验自洽改用 cane 域、锚点播种 cane genesis，落库时按 `cane_txn_t` 映射业务字段（`biz_flow_id=设备ID-seq`）；新增单测 6 例全绿。**T10-A3 修复（2026-10-23）**：ingest wire 字段 `clock_trust` 升宽 `uint32`（取两域之宽），cane 域重算直接消费 4B 值，封套 1B 投影前显式守卫（>255 拒载 + 留痕，不静默截断）。**不私改 cane/specs**；路线 B（cane 升 specs 完整封套）留作终态归一，待用户许可。详见 [T7 设计](doc/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md)；
2. **签名当前为对称 HMAC（传输层）+ 验签层为 SHA-256 模拟**：服务端持同一密钥可伪造设备报文——防传输篡改，不抗双方抵赖。设备侧协议已预留 SM2 国密非对称签名，合规后启用；云端 `cane_verify` 公钥表已建，验签实现待替换为真 SM2；
3. **config_hash 已落地（T13，2026-10-22）**：`internal/config/fingerprint.go` 对生效配置算指纹（显式脱敏视图 → 规范化序列化 → SHA-256 截 8B → 16 hex），密钥四类不入指纹；`/health` 暴露 `attribution` 段。边界：服务端**不改写**设备记录归因段（见 [T13](doc/archive/takeover-T4-T13-2026-10-19-23/T13-config_hash实际取值.md) §4）；cane 源记录归因段仍留空（诚实事实，非填充）；
4. **无年检/认证对齐**：无可检定量设计；对账举证口天然是年检口的业务版；
5. 文档引用外部路径 `e:/code/bscode/`：已于 T5 修复——6 处 `file:///e:/code/bscode/...` 交叉引用改为仓内相对路径（`./XXX.md` / `./internal/...`），追溯断链已消除。

## 路线

- **第一阶段（文档归位）**：✅ 本 README + LICENSE + TASKS.md。
- **第二阶段（轻量见证）**：✅ 草案 + 编码落地（2026-10-19）——对账举证端点 + 公钥验签层 + 链路摄入 + specs v0.9 记录封套；✅ **cane↔bizflow 摄入协议断裂点已按路线 A 对齐（T7，2026-10-21）**——cane 真机记录现可摄入并映射业务字段（[T7 设计](doc/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md)）；✅ **运行时端到端联调完成（T12，2026-10-22）**——真 PG/Redis/MQTT 20/20，修复 2 个真 bug（[T12](doc/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md)）；✅ **config_hash 实际取值落地（T13，2026-10-22）**（[T13](doc/archive/takeover-T4-T13-2026-10-19-23/T13-config_hash实际取值.md)）。设备侧签名升级由 `aicu-app-cane/sdk` 负责（见其 `doc/08-见证链适配与路线.md`）。**范围仅限"参考"所需最小集。**
- **不做**：保险分流深化、商户收购扩展、集群灾备完善——商超自行适配时按自己的系统做，本项目不陪跑。

## 任务交互

见 [TASKS.md](TASKS.md)——当前任务、验证状态、交互协议（谁确认什么、如何回报）。

## 本仓 `doc/` 迁入的文档

| 文档 | 来源 | 说明 |
|---|---|---|
| [D67-云边感知可信通道-语义层与虚拟bus设计.md](doc/🟣-聚合层/D67-云边感知可信通道-语义层与虚拟bus设计.md) | 主仓 `aicu-ss/doc/`（2026-12-15 分流）| 云边对接的语义层与虚拟 bus 设计；本仓是其主要落点 |

## 开发协作背景（保留原记录）

本仓由三人分工建成：产品负责人（甲方）/ 豆包（架构师）/ Trae（主力开发）。九份阶段一定稿文档（总方案、需求对齐基线、DDL/RBAC/协议/抽象层草案等）已归档至 [`doc/archive/phase1-豆包/`](doc/archive/phase1-豆包/)，是理解现有实现的依据（2026-12-02 归档）。


