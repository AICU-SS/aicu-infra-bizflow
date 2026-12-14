# TASKS — 任务交互文档（aicu-infra-bizflow）

> 用途：本仓任务与交互状态的**唯一管理入口**。任何会话/协作者（含 AI）开工前先读本文件；状态变化必须回写本文件。
> 立档：2026-10-18（AICU-SS 组织归位轮）。上游依据：主仓《B31-组织扩张审评-bizflow与cane两仓.md》。

## 0. 进行中（并行互斥登记区）

> **开工前必读** —— 组织级约束见 `../CONSTRAINTS.md` §4.3。
> 本组织是「单人开发者 + 多个 AI 助手」模式，多个 AI 可能被同时派到本仓。
>
> - **开工前**：在下方登记一行
> - **收工后**：把条目移到 §6 完成记录，清空本区
> - **撞车**：若已有他人条目且涉及**相同文件** → **停手，报告用户请求仲裁，不得抢改**
> - **不撞车**（不同文件）：允许并行，但登记必须写明文件清单以便判重

登记格式：

```
- [进行中] <AI 标识/会话> · <YYYY-MM-DD> · <目标文件清单> · <一句话目标>
```

**当前：**

（空——上一条目已收工，完成记录移入 §6 首条）

---

## 1. 本仓定位（一句话）

验证中间产物 / 低级参考：跑通「导盲手杖服务请求 → 云端收银」基本流程，供未来商超对照适配；**本项目不参与商超侧开发改造**。

## 2. 当前状态

| 项 | 状态 | 证据 |
|---|---|---|
| 工程骨架 + 收银引擎 + 状态机 | ✅ 已有 | `internal/`（engine/handler/middleware/db/id/auth） |
| biz_flow_id 双层幂等 + HMAC 验签 + nonce + ts 窗 | ✅ 已有 | `docs/archive/phase1-豆包/BizFlow第一阶段biz_flow_id与MQTT协议草案.md`（豆包定稿） |
| 与 cane-sdk 端到端联调 | 🟡 主链路自报已跑通 + **见证链段运行时联调已完成（T12，真 PG/Redis/MQTT 20/20）**，但**AICU 侧未复核真机 cane 设备** | `docs/archive/takeover-T4-T13-2026-10-19-23/本地验证记录.md`；`docs/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md`（e2e 按 `lightapp_witness.c` 语义复刻 cane 源上送，真机 ESP32 仍未参与） |
| Go 编译/测试 | ✅ 已验证（2026-10-19 云端） | `go build ./...` 0 报错；`go test ./...` 全绿（仅 `internal/service` 有实测用例并 PASS，其余 11 包 `[no test files]`）；go.mod 要求 `go 1.26.7`，本地原装 1.21.4，由 `GOTOOLCHAIN=auto` 自动下载 go1.26.7 满足 |
| README + LICENSE + TASKS | ✅ 本轮完成 | 本仓三件套 |
| 见证链对齐 | 🟢 草案完成 + 编码部分落地（2026-10-19 云端） | T4 协议草案产出；**编码落地已推进**：对账举证端点 `POST /api/reconcile/query` + 链路摄入端点 `POST /api/ledger/ingest` + `cane_verify` 公钥验签层 + `LedgerIngestService` 续链/断链（见 `docs/archive/takeover-T4-T13-2026-10-19-23/T4-落地实现设计.md`）；纯 Go 编译 + 单测全绿（service 15 例 / ledger 8 例）；真机 cane↔bizflow 端到端联调待作者在本地（Windows+Docker）执行 |
| 接管核查（2026-10-21，小玄子） | ⚠️ **发现跨仓断裂点** | 三方对拍（specs v0.9 §3.4 / cane `lightapp_witness.c` / bizflow `internal/ledger`）：cane 设备记录与 bizflow 云端重算的**哈希输入域不一致**（bizflow 多 version/ts_utc/算力归因段、trust 宽 1B vs cane 4B、genesis 标签不同、payload 序列化不同）→ cane 真机记录按现状摄入必判「hash mismatch」断链。详见 `docs/archive/takeover-T4-T13-2026-10-19-23/BizFlow-接管后开发计划-2026-10-21.md` §2，对策列 T7 |
| 本地 Go 工具链 | ✅ 可用（2026-10-21 复查纠正：本地已具备 `go version go1.26.7 linux/amd64`，go.mod 要求 `go 1.26.7` 满足） | T7 路线 A 编码+`go test` 可本地执行；T11/T13 本地编码测试均已完成 |
| 本地 Docker 环境 | ✅ 可用（2026-10-22 纠正：Compose v2.33.0 实际可用，32C/123GB） | PG 16 / Redis 7 / EMQX 5.7 三件套 healthy；T12 运行时联调已执行（20/20，见 `docs/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md`）——此前「本地无 Docker → T12 阻塞」为过时记录 |

## 3. 任务清单

| # | 任务 | 负责 | 状态 | 验收标准 |
|---|---|---|---|---|
| T1 | 保留仓内九份定稿文档为理解依据，不随归位删除 | — | ✅ 已完成（**2026-12-02 归档**） | 文档保留为理解依据；因阶段一开发已完成、接管后 T4–T14 已接棒，九份移入 `docs/archive/phase1-豆包/`（见 §6 归档记录） |
| T2 | README/LICENSE/TASKS 归位三件套 | agent | ✅ 已完成 | 定位声明 + Apache 2.0 + 本文件 |
| T3 | **Go 工具链上云后编译 + 跑通现有测试**（作者原话："go 工具后期我上云"） | 用户（上云）/ agent（验证） | ✅ 已完成（2026-10-19 云端执行） | `go build ./...` 0 报错；`go test ./...` 退出码 0（全绿）——`internal/service` 有实测用例 PASS，其余 11 包无测试文件；go.mod `go 1.26.7` 经 `GOTOOLCHAIN=auto` 自动下载满足。结果已回写本表 ✅ |
| T4 | 轻量见证（第二阶段）：云端哈希链校验 + 对账举证口协议草案 | agent | ✅ 草案已完成 + 🟢 编码部分落地（2026-10-19） | 产出协议草案文档 `docs/第二阶段轻量见证-云端哈希链校验与对账举证口协议草案.md`：对齐 cane C1–C6（cane_cloud_fn 三类结论 / cane_verify 公钥表 / nonce 窗口），定义云端哈希链校验（`device_ledger_anchor` 链锚点）+ 对账举证口（CONFIRMED/ABSENT/PENDING + proof 举证包）+ 验签层三层；**不改商超适配方向**、不破本仓红线（biz_flow_map 只增不改、历史不动、JWT 不含 tenant、HMAC 不降级）；诚实标注草案 / HMAC 占位 / PC 雏形状态。结果已回写本表 🟡 | 产出协议草案文档；**不改商超适配方向**；编码落地（对账端点+验签层+ingest）见 `docs/archive/takeover-T4-T13-2026-10-19-23/T4-落地实现设计.md` |
| T5 | 追溯修复：文档引用 `e:/code/bscode/` 改为仓内相对路径或显式标注外部依赖 | agent | ✅ 已完成（2026-10-19） | 6 份第一阶段文档的 6 处 `file:///e:/code/bscode/...` 交叉引用改为仓内相对路径（`./XXX.md` / `./internal/...`）；README §已知差距#5 标注已修复；无盘符死链 |
| T6 | 与 cane-sdk 的记录格式对齐（共享主仓记录格式规范 specs v0.9） | agent | ✅ 已完成（2026-10-19 定稿，对齐 specs/aicu_witness_record.h v0.9） | 两仓用同一字段级规范：固定头 + 链式哈希 + 锚点 + 算力归因骨架（封套共享），payload 各域自有；定稿唯一实质修正 `impl_id` 枚举冲突（bizflow 云端=3=AIC_IMPL_BIZFLOW_CLOUD，草案级曾误用 2 与 cane 冲突）；字段名/宽度/哈希输入域/续链语义/字节序全对齐；`go build ./...` + `go test ./...` 全绿、零回归 |
| T7 | **cane↔bizflow 摄入协议对齐设计 + 路线 A 实现**（接管核查发现的跨仓断裂点） | 小玄子（设计+实现）/ 用户（拍板路线） | ✅ 已完成（2026-10-21 实现；**2026-10-23 用户再次正式确认走 A**） | 设计：`docs/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md`（三方比对+4 断裂点实证+字段映射+路线 A/B/C+待拍板项）。实现（路线 A，用户拍板）：`ledger.ComputeCaneRecordHash` + `ledger.CaneGenesisHash`（精确复刻 `lightapp_witness.c`）；`IngestAtomic` origin 感知（cane 域自洽校验 + cane genesis 锚点）；`IngestCane` 解码 `payload_hex`→解析 `cane_txn_t` 16B→映射业务字段（`biz_flow_id=deviceID-seq`，用户拍板）；handler 按 `origin` 分流；新增测试 6 例全绿（go1.26.7 本地）；`go build`/`go vet`/`go test` 全绿。**不私改 cane、不私改 specs**；路线 B（cane 升 specs 完整封套）仍可作终态归一，待用户许可。**2026-10-23 用户再次确认「走 A」**：T7 §6 四项拍板项全部勾销（见 §6 末条），双轨制维持，路线 B 未启动 |
| T8 | specs v0.9 §3.4 `clock_trust` 表述歧义上报（线二议题） | 小玄子（拟稿）/ 用户（转主仓） | 🟡 拟稿完成，待用户转主仓（2026-12-04） | 已产出 `docs/勘误建议-specs-v0.9-3.4-clock_trust输入域歧义-2026-12-04.md`：逐字段核实两实现均按「固定头内一次、末尾不重复」落地（bizflow `ComputeRecordHash` 的 `clockTrust` 在 `tsUtc`↔`recLen` 间；cane 域 `ComputeCaneRecordHash` 的 `trust` 在 `ts`↔`len` 间）；推荐方案 A＝删 §3.4 末尾重复项、保留结构位置，纯表述改动零回归。附带请主仓裁决版本号（严格按 §6.1 则 v0.9→v0.10；若认定纯注释澄清则不递增）。**未私改 specs/、未改 .go** |
| T9 | README/TASKS 口径刷新（消除过期状态） | 小玄子 | ✅ 已完成（随 T7 同批，2026-10-21） | README「当前状态」见证链段改为「已对齐（路线 A 已实现）」；「已知差距」#1 改写为「已对齐·路线 A」；「路线」第二阶段由 🔴 改 ✅；TASKS §2 本地 Go 工具链 ❌→✅（go1.26.7 实测纠正） |
| T10 | 代码审查轮：红线 9 条 + T4/T6/T7 新码审查 | 小玄子 | ✅ 已完成（2026-10-22；A3 于 2026-10-23 修复后全部问题项闭环） | 产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md`：红线九条逐条自检（8 ✅ / 1 ⚠️）；问题分级 **B1 阻断 1 项**（`StatHook` 声称幂等但 done 态重复执行会重复累加金额——违反红线 #4）+ A 建议 3 项（HTTP 见证端点缺 nonce 去重 / 雪花 nodeID 静默截断 / cane `clock_trust` uint8 承载 4B）+ R 记录 5 项（supervisor 组不套 Tenant 为有意设计等）；T7 路线 A 新码一并自查。**闭环轨迹**：B1 → T14 修复；A1/A2 → 2026-10-22 修复；A4 → 同日拍板实现；**A3 → 2026-10-23 修复**（wire 升宽 uint32 + 封套投影双守卫 + 双 RV + 影响分析修正，见 §6 末条），至此 T10 问题项全部闭环 |
| T11 | 测试补强（矩阵 + 执行） | 小玄子（设计+编码）/ 本地执行 | ✅ 已完成（2026-10-22，本地 go1.26.7） | 产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T11-测试补强矩阵与执行.md`；新增纯逻辑用例 **35 例**（middleware 10 / mqtt 9 / id 6 / router 5 / service 5），覆盖此前零测试的 `middleware`/`mqtt`/`id`/`router` 与状态机/租户集合原子；`go build`/`go vet`/`go test ./...` 全绿。依赖 DB 的 `handler`（Health/Transaction/Trace/DeviceInit）与端到端仍未覆盖（需 Docker），已在矩阵标注；T10 **B1** 复现用例需 DB，未编写（判定仍为静态走读） |
| T12 | 端到端联调（见证链段） | 小玄子（Docker 本地执行） | ✅ 已完成（2026-10-22） | 产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md`。Docker 三件套（PG16/Redis7/EMQX5.7）healthy；`cmd/e2e` 扩至 8 步 20 断言，**全新库首跑 20/20 全绿**，重复运行仍 20/20（断言按轮次归一）。联调发现并修复 **2 个真 bug**：① BUG-1 断链异常工单随主事务回滚被撤（「断链留痕」静默失效）——改为独立事务补写 + mock 建模回滚语义；② BUG-2 良性 MQTT 重投 confirm 判乱序落 `step_paid_fail` 工单——`AdvanceStep` 加幂等空操作（Abnormal 不豁免）+ `TestAlreadyReached` 10 例。另实证确认 A4（`stat_date` UTC 截断，本地 00–08 点交易落前一日）、bizflow 域首条 `prev_hash` 必须填 `GenesisHash`（非空串，注释已更正）。真机 cane 设备仍未参与（🟡 保留） |
| T13 | config_hash 实际取值 | 小玄子（设计+编码） | ✅ 已完成（2026-10-22） | 产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T13-config_hash实际取值.md` + `internal/config/fingerprint.go`：`Config.Fingerprint()`（脱敏视图 → yaml 规范化序列化 → SHA-256 → 截 8B → 16 hex）+ `Config.BuildTag()`（ldflags > VCS revision+`-dirty` > `dev`）；密钥四类（jwt.secret / pg.password / redis.password / mqtt.username+password）**不入指纹**；`/health` 新增 `attribution` 字段 + 启动日志 + e2e 第 8 步生产者侧演示（实测 `config_hash=6ca7835b1dd7c33c`）。关键边界：**服务端不得改写设备记录归因段**（归因造假 + 哈希校验失败双重错误），cane 源归因段保持留空。单测 6 例全绿 |
| T14 | **修复 T10 B1：`StatHook` 幂等**（审查阻断项） | 小玄子（编码）/ 本地（测试） | ✅ 已完成（2026-10-22） | 产出 `internal/service/hook.go`（`StatHook` 全段重写）+ `internal/service/hook_stat_test.go`（9 例）。修法：幂等判据由 `BizStep` 改为 `work_order(order_type='stat')` 留痕（与 `InsuranceHook`/`ReconcileHook` 同构）；「查留痕→累加→写留痕」入同一事务；依赖抽窄接口 `statStore`/`statTxStore`（生产实现只做 gorm 转发）使 B1 可内存 mock 单测复现。**反向验证**：拆掉守卫后 B1 用例失败于 3×/2× 金额，证明非陪跑。`go build`/`go vet`/`go test ./... -count=1`/`-race` 全绿。残余限制（未私改）：并发双累加需 `work_order` 加 `(biz_flow_id, order_type)` 唯一索引（基础表冻结，待拍板）；新发现 **A4**（`stat_date` 取 UTC 自然日）——**已于 2026-10-22 拍板定为 UTC 并实现，见 §6 首条记录**；真 PG 事务行为已由 T12 联调验证 |

## 4. 交互协议

1. **状态唯一来源**：本文件。任务完成/状态变化，**必须回写本文件并提交**，不得只在对话里说。
2. **验证回报**：任何"跑通/通过"必须附命令与输出摘要；无工具链时的"自报通过"须标注 🟡 未复核。
3. **不越界**：本仓不定义标准（标准在主仓 specs/）；发现架构级问题，上报主仓走线二拍板，不在本仓私改架构。
4. **宣称纪律**：对外材料不得宣称本仓为"产品/平台/服务"；统一口径=验证中间产物/参考。
5. **提交规范**：commit message 用中文、`类型: 描述` 格式（feat/fix/docs/chore）。
6. **并行互斥**：开工前登记 §0 进行中区，撞车停手交用户仲裁（`../CONSTRAINTS.md` §4.3）。
7. **回灌纪律**：新增 `.go` 源文件或测试用例，必须在**同一提交内**更新本文件与 README；
   只提交代码不更新文档的提交视为**不完整提交**（`../CONSTRAINTS.md` §4.4）。

## 5. 风险与备忘

- 对称 HMAC 的伪造风险是已知架构差距（T4 处理），**商超适配时须提醒**：若要抗双方抵赖，需非对称签名层。设备侧协议已预留 SM2 国密非对称签名（合规后启用），云端侧需具备公钥验签 + 哈希链校验能力。
- 本仓无顶层 README 的历史已修复；后续协作者以 README 定位声明为准，勿把本仓当产品线维护。

## 6. 完成记录

- **2026-12-04（P0 设备鉴权链 H-01/H-02/H-03 修复）**：小玄子（WorkBuddy）按用户「参考案例给建议并继续工作」授权，依主仓 `doc/D68` + OWASP ASVS V6/V8/V16 / NIST AC-6 案例完成修复。**TDD**：三负向测试先红灯（H-03 字段缺失编译失败、H-01/H-02 纯函数未定义）再修复转绿。**H-01**：新增纯函数 `secretLookupDecision(err, allowDraft)`——仅 `ErrRecordNotFound` + 显式 `WithUnregisteredDraft(true)` 才跳过验签（默认关闭），DB 抖动/超时/断连一律 503 fail-closed（原 `if err != nil { return true }` 是 P0 fail-open）。**H-02**：`nonceRejected(nonce, dedupOn)` 无条件拒绝空 nonce（400），不再因 `rdb==nil` 或空值绕过防重放。**H-03**：`mqtt.Payload` 新增可选 `RecordsDigest`；ingest 端点 `mqtt.RecordsDigestFrom(records)` 独立重算 `sha256(json(records))` 并强制进签名域（`|rec=` 域标签消歧），e2e `ingestSign(ts,nonce,recs)` 同步新格式；**MQTT 真机签名格式不动**（空摘要走旧五字段）。**验证**（真 Go 1.26.7）：build/vet OK、`go test ./...` **92→103 例全绿**、gofmt 5 文件零输出、定向 11 例全过（含旧签名带摘要被拒/摘要篡改被拒/DB 错误不豁免/空 nonce 拒绝）。**协议变更通告**：HTTP `/api/ledger/ingest` 签名域已变（见 `docs/P0设备鉴权链修复-H01-H02-H03-2026-12-04.md` §4），真机 cane 接入需按新格式；e2e 22/22 未跑（需真三件套）。**边界**：未碰 mvp/ 下他人未提交文件、未改 specs/、未修 H-04/H-05/H-11/S-10（见 D68 分批）。产出 `docs/P0设备鉴权链修复-H01-H02-H03-2026-12-04.md`。

- **2026-12-04（T8：specs v0.9 §3.4 `clock_trust` 歧义勘误建议稿）**：小玄子（WorkBuddy）完成 T8 拟稿，产出 `docs/勘误建议-specs-v0.9-3.4-clock_trust输入域歧义-2026-12-04.md`。实证核对该歧义的两侧：① specs §3.1 固定头字段顺序为 `version → seq → ts_uptime_ms → ts_utc → clock_trust → len → prev_hash → hash`，`clock_trust` 属于 `version..len` 闭区间；② §3.4 原文 `H( prev_hash ‖ 固定头(version..len) ‖ … ‖ payload ‖ clock_trust )` 末尾再列一次，第三方按字面可实现成双份。逐字段核对两实现口径一致（**均 1 次、末尾不重复**）：bizflow `internal/ledger/ledger.go:56–80` `ComputeRecordHash` 的 `clockTrust` 在 `tsUtc` 与 `recLen` 之间；cane 域 `ledger.go:125–136` `ComputeCaneRecordHash` 与 `cane-sdk/src/lightapp_witness.c:12–14` 的 `trust` 在 `ts` 与 `len` 之间。推荐方案 A＝删末尾重复项、保留结构位置，**纯表述改动、零代码改动、零回归**；方案 B（缩窄固定头范围）因与 §3.1 字段顺序矛盾不推荐。附带观察：§3.4 以「算力归因段 / payload」概括多字段，建议主仓同批明确「段内按结构体字段顺序逐字段写入」。**版本号待主仓裁决**：严格按 CONSTRAINTS §6.1 则 v0.9→v0.10，若认定纯注释澄清则不递增，本仓不预判。**边界**：未改主仓 `specs/`、未改任何 `.go` 源码/测试、未改主仓 README/TASKS；仅新增建议稿 + 回写本文件 §0/§3/§6。T8 状态改为 🟡「拟稿完成，待用户转主仓」，后续走主仓草案 → 三域≥两域对齐 → 升 specs 流程，本仓不主动推进。

- **2026-12-02（接管后 T4–T13 文档归档）**：接管后 10 份设计/编码/测试/联调文档（本地验证记录 / 接管后开发计划 / T4 落地实现 / T6 记录格式对齐 / T7 cane↔bizflow 摄入协议对齐 / T10 代码审查 / T11 测试补强 / T12 端到端联调 / T13 config_hash 实际取值 + 第二阶段草案）已从 `docs/` **完整无改动** 迁至 `docs/archive/takeover-T4-T13-2026-10-19-23/`（第二阶段草案仍在 `docs/` 根下，因它是唯一仍活跃的"第二阶段"语义文档，内部依赖的已归档文档路径已改）。归档背景：接管后 5 天（2026-10-19 → 10-23）密集交付的 10 份文档使命全部闭环——T4/T6 编码落地、T7 路线 A 四拍板全勾销、T10 红线审查 5 问题全修复、T11 35 例纯逻辑全绿、T12 真 PG/Redis/MQTT 20/20 联调（含 2 真 bug 实证修复）、T13 指纹落地、T14 B1 幂等修复 + 9 例含反向验证。归档后 `docs/` 根下仅剩第二阶段草案一份，目录干净。外部引用修复：README.md（§3 状态行 5 处 + 接管说明 + 已知差距 3 处 + 路线 §1 处）、TASKS.md（§2 证据行 4 处 + §3 任务清单 + §6 历史记录）、docs/第二阶段草案（5 处跨目录）、internal/ledger/ledger.go 注释（1 处）。archive 内部 4 份有互相引用（T4/T6/T7/T10 + 接管计划），批量改为同目录相对路径（`docs/T7-xxx` → `T7-xxx`）。git commit 前的 `git status`：18 个 D（9 阶段一 + 9 接管后）+ 6 个 M（README/TASKS/第二阶段草案/deploy/init.sql/ledger.go）+ 2 个 newdir（archive/phase1-豆包/ + archive/takeover-T4-T13-2026-10-19-23/）。**仍保留为理解现有实现的权威依据**——接管后代码里的注释和红线校验（`internal/service/*`、`internal/ledger/*`、`internal/config/*`）仍以 T 文档定稿为准，只是从活跃编辑区搬到了 archive。

- **2026-12-02（阶段一文档归档）**：九份阶段一豆包/Trae 草案与定稿（总方案、需求对齐基线 2 份、开工最终定稿、DDL/RBAC/协议/抽象层 interface 4 份、四份草案审阅批注）已从仓根 **完整无改动** 迁至 `docs/archive/phase1-豆包/`。背景：阶段一骨架 + 四个抽象层（engine/{cashier,statemachine,router,hook}）全部落码，接管后 T4–T14 已接棒；根目录 9 份历史文档属于"草案→豆包审阅→定稿"的过程链，不再处于活跃编辑状态。归档目录内部相对引用链全部自洽未改动（9 份互相 `./XXX` 引用）。归档后仍保留为理解现有实现的权威依据——阶段一代码里的红线注释（`hook.go`、`repo.go`、`router.go` 等）仍以这些定稿为准。

- **2026-10-23（路线 A 拍板回灌）**：用户正式确认「**走 A**」（对「为什么要决定两个方向」解答的回应；2026-10-21 已拍板并实现，本次为再次钉死）。动作：T7 §6「待拍板项」→「拍板记录」四项全部勾销——① `biz_flow_id = deviceID-seq`（2026-10-21 拍板，实现已落地）；② 码表与 ④ `biz_type`/`err_code`/`rsv` 为路线 A 实现期默认处置已落地（调整走变更流程）；③ 路线选择 = **路线 A**，双轨制维持，**路线 B 留作终态归一、未启动、仍待用户许可 + cane 侧重跑**。同步回写 TASKS §3 T7 行。本仓路线相关后续动作仅剩「路线 B 许可评估」（用户主动发起），T7 §6 之后不再有新拍板项。
- **2026-10-23（T10-A3 修复：clock_trust wire 宽度）**：小玄子（WorkBuddy）按用户「A3 继续开工」指令修复 T10 A3——`clock_trust` wire 字段 `uint8` 承载 cane 4B 信任值。修法：单 wire 字段 `ClockTrust uint32`（取两域之宽，JSON 键单一，与路线 B 兼容）；cane 域重算（`IngestCane` → `ComputeCaneRecordHash`）直接消费 4B 值；转 bizflow 封套（1B 列）两处投影（`ToModel`/cane 专版 `mapCaneTxnToLedger`）均设显式守卫——>255 返回 `ErrLedgerBroken`，handler 路径记 broken 继续批量（bizflow 无工单机制，broken 计数即留痕），cane 路径由 service 写 `abnormal_ledger` 工单，**绝不静默截断**；`cmd/e2e` 本地镜像同步升宽 + 域分离注释。**影响分析修正**：T10 原文「>255 误判断链」不精确——`encoding/json` 把 >255 解进 `uint8` 绑定失败（loud 400），真实风险是「cane 记录摄不进（功能断裂）+ 类型谎言」。新增 4 用例（cane 端到端恒等 / 宽度拒载+工单+不落库 / 边界 255 放行 / ToModel 宽度守卫），`go build`/`go vet`/`go test ./... -count=1`/`-race` 全绿；**反向验证双跑**：摘两处守卫分别精确转红，恢复复绿。同步回灌 `docs/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md`（§5-7/§8 + 断裂点 3 注记）、`docs/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md`（A3 → 已修复 + 影响分析修正）、README 已知差距 #1。**与路线决策的关系**：A3 是路线 A 双轨制下 bizflow 侧的必要闭环；路线 B 落地后本 wire uint32 仍兼容，guard 自然放行——不预判、不冲突。**仍未拍板**：路线 B 终态归一（须用户许可 + cane 侧重跑）、T8 specs §3.4 歧义上报（线二）。
- **2026-10-22（按工作量开工轮：gofmt 收口 + T10 A2 + A1）**：小玄子（WorkBuddy）按用户「按照工作量开工」指令执行组织任务检查后推荐顺序的前三项。① **存量 gofmt 收口**（T14 记录在案的 13 文件中 T12 已收 2，本轮收剩余 11 个）：纯格式化零行为变更，`go build`/`go vet`/`go test ./...` 全绿复核（`9ab439d`）。② **T10 A2 雪花 nodeID 越界告警**：`NewSnowflake` 改签名 `(*Snowflake, error)`——越界返回 error 并启动期 fail-fast（`main.go` `logger.Fatal`），不再静默截断；修复前 1024 与 0 会被截成同一 nodeID 产生重复 `biz_flow_id` 冲击幂等红线 #4。新增 `TestSnowflake_NodeIDBounds`（边界放行/越界拒绝/nil 返回）+ `TestSnowflake_NodeIDNoSilentMasking`，id 包 7 例全绿。③ **T10 A1 HTTP 见证端点 nonce 去重**：`ReconcileHandler.WithNonceDedup(rdb)`（`nil=不启用`向后兼容），`/api/reconcile/query` 与 `/api/ledger/ingest` 验签通过后 SETNX 去重——与 MQTT 同构（键前缀 `http:nonce:` 分域、`httpNonceKey` 纯函数单测锁定）、同 TTL（600s=2×tsWindow）；**Redis 故障方向 fail-closed（拒绝）**：误拒首发只是可用性抖动（ts 窗口允许重试），放过重放是安全事件。e2e 第 8 步新增重放断言（首发 200；同信封二次上送必须 409）——**22/22 全绿**；**反向验证**：摘掉 `WithNonceDedup` 后 e2e 精确失败于「code=200 brk=1（期望 409）」，证明重放是被 **nonce 层**拒而非碰巧被续链业务层挡下。同步更新 T10（A1/A2 → 已修复含验证矩阵、A3 仍待拍板）。**仍未拍板**：`work_order` 唯一索引（红线 #1）、T10 A3（`clock_trust` wire 宽度，涉 cane 对拍）。
- **2026-10-22（A4 拍板落地）**：用户拍板 **`stat_date` 定为 UTC 自然日口径**（理由：见证链与对账以 UTC 为唯一时间基准，统计日与之一致避免跨时区歧义；本地 00:00–08:00 交易落入前一 UTC 日为接受行为）。实现（`internal/service/hook.go`）：抽出纯函数 `statDateUTC(now) = now.UTC().Truncate(24h)` 替换原内联表达式，注释写明拍板依据与「改口径需重新拍板」。新增 3 例测试（`hook_stat_test.go`）：本地 03:00 → 落前一 UTC 日 / 同一时刻多次计算一致 / UTC 零点归属翻转（23:59:59·00:00:00·00:00:01·次日凌晨）；**反向验证**：把实现换成本地零点（`time.Date(y,m,d,...,now.Location())`）后，首例精确失败于 `got 2026-10-22, want 2026-10-21`，证明用例真能锁住口径。**实现注记**：`Truncate(24h)` 按绝对时刻截断，`.UTC()` 属声明而非行为变化（无它时结果表示同一时刻、仅位置不同），显式写出是为防后续协作者误改「本地零点」。同步更新 T10 §2 A4（→ 已拍板并实现）、T12 记录 §4（→ 已拍板）。`go build`/`go vet`/`go test ./...` 全绿。**仍未拍板**：`work_order` 唯一索引（红线 #1）、存量 gofmt 13 文件收口、T10 A1/A2/A3。
- **2026-10-22（T12+T13）**：小玄子（WorkBuddy）完成端到端联调 + config_hash 落地。**T12**：纠正「本地无 Docker」过时记录（Compose v2.33.0 实际可用，32C/123GB），起 PG16/Redis7/EMQX5.7 三件套全 healthy；`cmd/e2e` 扩至 8 步 20 断言（新增「见证链摄入」：bizflow 源填全归因段 / 续链 / 归因段篡改被拒 / seq 跳号被拒 / cane 源路线 A 摄入与映射 / SQL 校验 / health 归因段 / 断链留痕），全新库首跑 **20/20 全绿**、重复运行仍 20/20（断言按轮次 seq 区间归一）。联调抓出并修复 **2 个真 bug**：① **BUG-1** `IngestAtomic` 把断链异常工单写主事务内，返回 `ErrLedgerBroken` 触发回滚把工单一起撤掉（「断链绝不放行」做到、「断链必须留痕」静默失效）——改为事务内只判定、带出 `brokenRecordError`、回滚后用**独立事务**补写；配套 `reconcile_test.go` mock 改为建模 gorm 回滚语义（快照/恢复 + 先 restore 再补写）、`ledger_ingest_test.go` 增加回滚校验；② **BUG-2** MQTT at-least-once 投递下良性重投 confirm 被 `AdvanceStep` 判 `invalid step transition` 落 `step_paid_fail` 工单（噪音混入真异常队列）——加幂等空操作 `alreadyReached`（Abnormal 不豁免）+ `TestAlreadyReached` 10 例表驱动。另：实证确认 **A4**（`stat_date` UTC 截断，本地 00–08 点交易落前一 UTC 日，独立小程序复现）；确认 bizflow 域首条 `prev_hash` 必须填 `GenesisHash(deviceID)` 非空串（`ledger.go` 注释已更正）。产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T12-端到端联调记录.md`。**T13**：`internal/config/fingerprint.go` 落地 `Config.Fingerprint()`（显式脱敏视图 → yaml 规范化序列化 → SHA-256 → 截 8B → 16 hex）与 `Config.BuildTag()`（ldflags > VCS revision+`-dirty` > `dev`）；**密钥四类不入指纹**；`/health` 新增 `attribution` 字段、启动日志打印、e2e 第 8 步演示生产者侧取值（实测 `config_hash=6ca7835b1dd7c33c`、`impl_build_tag=da1f281-dirty`、`impl_id=3`）；严守「**服务端不得改写设备记录归因段**」边界（改写=归因造假+哈希校验失败双重错误），cane 源归因段保持留空。单测 6 例全绿，产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T13-config_hash实际取值.md`。同步更新 `docs/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md`（新增 §6 T12 运行时新发现 + 修订诚实声明）。`go build`/`go vet`/`go test ./... -count=1` 全绿。**未私改（维持待拍板）**：A4 时区口径、`work_order` 唯一索引（红线 #1）、存量 gofmt 13 文件收口、T10 A1/A2/A3。——*A4 已于同日拍板落地，见上方首条记录。*
- **2026-10-22（T14）**：小玄子（WorkBuddy）修复 T10 唯一阻断项 **B1**（`StatHook` 幂等缺失，done 态重跑重复累加金额，违反红线 #4）。修改 `internal/service/hook.go`：`StatHook` 全段重写——幂等判据由「`BizStep != done`」改为「`work_order` 按 `(biz_flow_id, order_type='stat')` 留痕 count-then-act」（与 `InsuranceHook`/`ReconcileHook` 同构）；「查留痕 → 累加/创建 → 写留痕」收进同一 gorm 事务，消除半应用状态；`order_type` 用常量防拼写漂移；留痕 `status='done'` 不污染待办工单视图。为让 B1 可单测复现（T11 当时判「需 DB 未补」），把依赖抽为窄接口 `statStore`（读侧 3 + `InTx`）/ `statTxStore`（写侧 5），生产实现 `statStoreGORM`/`statTxStoreGORM` 只做 gorm 转发。新增 `internal/service/hook_stat_test.go` **9 例**（B1 重放不翻倍 / 重启补跑不翻倍 / 首次建行+冗余字段 / 同日第二笔正常累加 / 非 stat 留痕不阻断 / 非 done 跳过 / 留痕写失败回滚 / 读侧错误上传 / 留痕可审计）；**反向验证**：临时拆守卫后 B1 两例分别失败于 `37.50`（3×12.50）与 `199.98`（2×99.99），证明用例真能抓 B1。`go build`/`go vet`/`go test ./... -count=1`/`-race` 全绿（本地 go1.26.7）。**另发现存量 gofmt 不合规 13 文件**（T7/T11 提交时引入，`gofmt -l` 可复现）；本次只格式化本次新增/修改文件，未做全仓重排以免混入无关 diff，建议后续单独一轮收口。同步更新 `docs/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md`（B1 → 已修复 + 残余限制 + 新发现 **A4** `stat_date` UTC 口径）、`docs/archive/takeover-T4-T13-2026-10-19-23/T11-测试补强矩阵与执行.md`（B1 复现用例 → ✅ 已补 + 更正「需 DB」判定）、README。**未私改**：`work_order` 加唯一索引（基础表冻结，红线 #1）、`stat_date` 时区口径，均留待拍板。
- **2026-10-22（T10+T11）**：小玄子（WorkBuddy）完成 T10 代码审查 + T11 测试补强。T10：产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T10-代码审查记录.md`，红线九条逐条自检（8 合规 / 1 破口），问题分级 **B1 阻断 1**（`StatHook` 幂等缺失，done 态重跑重复累加金额，违反红线 #4）+ A 建议 3（HTTP 见证端点缺 nonce 去重 / 雪花 nodeID 静默截断 / cane `clock_trust` uint8 承载 4B）+ R 记录 5（supervisor 组不套 Tenant 系有意设计等）；T7 路线 A 新码一并自查。T11：产出 `docs/archive/takeover-T4-T13-2026-10-19-23/T11-测试补强矩阵与执行.md`，新增纯逻辑用例 **35 例**（middleware 10 / mqtt 9 / id 6 / router 5 / service 5），此前零测试的 `middleware`/`mqtt`/`id`/`router` 已覆盖；`go build`/`go vet`/`go test ./...` 全绿（本地 go1.26.7）。新增 **T14** 承接 B1 修复；依赖 DB 的 handler/端到端用例与 B1 复现用例仍未覆盖（需 Docker/PG），已如实标注。
- **2026-10-21（T7 设计+路线A实现）**：小玄子（WorkBuddy）完成 T7 全流程。设计见 `docs/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md`；实现（用户拍板 **路线 A + biz_flow_id=deviceID-seq**）：`ledger.ComputeCaneRecordHash`/`CaneGenesisHash`（复刻 `lightapp_witness.c`）+ `IngestAtomic` origin 感知（cane 域自洽校验 + cane genesis 锚点）+ `IngestCane`（解码 `payload_hex`→`cane_txn_t` 16B→业务字段映射）+ handler 按 `origin` 分流；新增 cane 单测 6 例（首链/续链/篡改/格式错/断链/magic 守卫）全绿，`go build`/`go vet`/`go test ./...` 全绿（go1.26.7 本地）。**不私改 cane/specs**；路线 B 留作终态归一待许可。
- **2026-10-21（T7 设计）**：小玄子（WorkBuddy）完成 T7 设计。交付 `docs/archive/takeover-T4-T13-2026-10-19-23/T7-cane-bizflow摄入协议对齐.md`（三方输入域逐字段对比 + 4 断裂点 + cane_txn_t 16B 布局与字段映射 + 路线 A/B/C + 路线 A 落地草案 + 待拍板项）+ `tools/t7_verify.py`（Python 复刻双方序列化与 SHA-256，**实证**断裂点：同记录双域哈希 `743d...`≠`f5bf...`、genesis 双标签不一致）。纠正环境误判：本地实测已具备 `go1.26.7`（TASKS §2 已回写 ✅）。
- **2026-10-21（接管）**：小玄子（WorkBuddy）接管本仓开发（用户指派：bizflow 不用豆包）。完成：① 仓库同步（补交 2026-10-20 组织纪律落地遗留的 §0 块，rebase 至 origin/main `69ae95a`，本地领先 1）；② 进度核查——三方对拍发现 cane↔bizflow 摄入协议 4 个断裂点（详见 `docs/archive/takeover-T4-T13-2026-10-19-23/BizFlow-接管后开发计划-2026-10-21.md` §2）；③ 建立开发计划（T7–T13）；④ 复查确认本地无 Go 工具链（当时误判，已纠正为 ✅ 可用）。
- **2026-10-19**：T3 云端编译验证通过；T4 编码落地（对账/摄入端点 + 验签层）；T5 追溯修复；T6 记录格式对齐定稿（impl_id=3）。
- **2026-10-18**：归位三件套（README 定位 + LICENSE + TASKS）。
