# T7 — cane↔bizflow 摄入协议对齐设计

- **日期**：2026-10-21（小玄子 / WorkBuddy，接管后执行）
- **上游依据**：`specs/aicu_witness_record.h`（宪法 v0.9 §3.1–§3.5）；`cane-sdk/src/lightapp_witness.c`（C1 落地）；`cane-sdk/include/lightapp.h` + `src/lightapp_reconcile.c`（cane_txn_t）；`bizflow-server/internal/ledger/ledger.go` + `internal/service/ledger_repo.go`（云端验算）
- **纪律约束**：不私改 cane-sdk、不私改 specs/；跨仓改案（路线 B）须用户许可。本文件只做对齐**设计**与**待拍板项**，不动任何实现代码（实现见后续提交，路线 A 落地后单测锁死）。

---

## 0. 验证方法论（与接管计划 §4 一致，本次升级为实证）

接管计划 §2 的断裂点判定基于**代码走查**（读三方实现推演字节流）。本次按计划 §4 允许的「Python 按双方序列化规则复算比对」做实证：用 Python 精确复刻 `lightapp_witness.c:wit_build_input`（cane 域）与 `ledger.go:ComputeRecordHash`（bizflow 域）的字节布局与 SHA-256，对**同一条逻辑记录**各算一次，结果如下（脚本 `tools/t7_verify.py` 可复跑）：

| 项 | 值 |
|---|---|
| cane 域哈希 | `743d0546c62e49aeaea802182ddcfaa71af36719e9dc7fb36d3a083e6d0c0dee` |
| bizflow 域哈希 | `f5bf2020fb703f7f6ba2420df9a4eba04e51c31384c79c75c9e0439ad3c63eeb` |
| 一致？ | **False** |
| cane genesis（固定域标签 `AICU-CANE-WITNESS-GENESIS/2`） | `1d42e3f3c4aa8c92d5e1c0c8f54342a02e5ec1e1c6c56022bb1e063551edd509` |
| bizflow genesis（`SHA256(device_id+"genesis")`，设备相关） | `e50937e8f784e8c1e635a16378dd2f5b5c27cc95789d64fc95ca7e594093af7d` |
| 一致？ | **False** |

> 结论：断裂点 **1/3/4（哈希不一致）** 与 **2（genesis 不同）** 均被实证确认，非走查臆测。cane 真机记录按现状上送，云端 `IngestAtomic` 的 hash 自洽校验（`ledger_repo.go:96`）必然 `computed != rec.Hash` → 写 `abnormal_ledger` 工单、拒收；即便绕过自洽校验，首条记录 `prev_hash`（cane genesis）也不等于 bizflow 链路尾（设备相关 genesis）→ 续链判定（`ledger_repo.go:114` 用 `GenesisHash(device_id)`）首条即断。**cane 真机记录按现状一条也摄不进来**，与接管计划判定一致。

---

## 1. 三方输入域对比（逐字段，code-cited）

哈希输入域权威定义：`specs v0.9 §3.4` 文本为
`H( prev_hash ‖ 固定头(version..len) ‖ 判决核状态段 ‖ 算力归因段 ‖ payload ‖ clock_trust )`，
并声明「跨实现对拍时由序列化层按字段逐一写入字节流，避免结构体 padding 差异」。三方落地如下：

| 段 | specs §3.4 要求 | cane 落地（`wit_build_input`） | bizflow 落地（`ComputeRecordHash`） | 是否一致 |
|---|---|---|---|---|
| prev_hash | 链尾 32B | ✅ 32B（hex 解码；首条=genesis） | ✅ 32B（`putHash`：空→0B） | ✅ |
| version | 固定头 1B | ❌ **无** | ✅ 1B | ❌ |
| seq | u32 BE 单调 | ✅ 4B BE | ✅ 4B BE | ✅ |
| ts_uptime_ms | u64 BE | ✅ 8B BE（变量名 `ts`） | ✅ 8B BE | ✅ |
| ts_utc | i64 BE（未校时置 0） | ❌ **无** | ✅ 8B BE（`putI64=putU64`） | ❌ |
| clock_trust | 固定头内（len 前）+ 末尾显式列出（见 T8） | ✅ **4B BE**（len 前） | ✅ **1B**（len 前） | ❌ 宽度不同 |
| len | u32 | ✅ 4B BE | ✅ 4B BE | ✅ |
| 判决核状态段 | spec_version+膜电位等（§3.2） | ❌ 无（设备侧非神经元域） | ❌ 省略（支付域，注释声明置 null 长度 0） | ✅ 双方均省略 |
| 算力归因段 | impl_id + build_tag + config_hash（§3.3） | ❌ **无** | ✅ 1B + 变长 str + 8B（`putHash`） | ❌ |
| payload | 各域自有 | ✅ `cane_txn_t` 16B 定长二进制 | ✅ 6 个业务字段**字符串直接拼接**（**无长度前缀**） | ❌ 序列化不同 |
| genesis | 规范未定标签 | `SHA256("AICU-CANE-WITNESS-GENESIS/2")` 固定域标签 | `SHA256(device_id+"genesis")` 设备相关 | ❌ 语义不同 |

**关键字节序差异的连带后果**：bizflow 多 `version`/`ts_utc`/`算力归因段` 且 `clock_trust` 为 1B（cane 为 4B），从 `clock_trust` 段起双方字节流完全错位；payload 更因「cane 16B 定长二进制」vs「bizflow 多字符串无长度前缀拼接」彻底不可比。故实测哈希必不一致（见 §0）。

> **后续更新（T10-A3 修复，2026-10-23）**：宽度断裂的 bizflow 侧成因——ingest wire 字段 `ClockTrust` 曾窄为 `uint8`——已修复：wire 层升宽 `uint32`（取两域之宽），cane 域重算直接消费 4B 值；落 bizflow 封套（1B 列）前设**显式守卫**，超宽值拒载（`ErrLedgerBroken` + 工单留痕）而非静默截断。cane 侧 4B 与 bizflow 封套 1B 的差异本身仍在（路线 B 的归一对象），但「cane 记录摄不进 / 被截断造假」的风险已闭环。详见 §5-7 与 §8。

---

## 2. 四个断裂点（按阻断性）

1. **输入域构成不同（阻断）**：bizflow 比 cane 多 `version`/`ts_utc`/`算力归因段`，`clock_trust` 宽度 1B vs 4B → 字节流错位 → `IngestAtomic` 自洽校验必失败。
2. **genesis 标签不同（阻断）**：cane 首条 `prev_hash` = 固定域标签哈希（设备无关）；bizflow 锚点空时尾值 = 设备相关哈希 → 首条摄入即断链（实证见 §0）。
3. **clock_trust 宽度不同（随 #1 一并断）**：cane 4B / bizflow 封套 1B。**bizflow wire 字段已于 2026-10-23 升宽 uint32（T10-A3 修复）**，ingest 层不再因宽度丢失 cane 信任值；封套投影守卫见 §5-7。
4. **payload 序列化不同（随 #1 一并断 + 语义缺口）**：cane 16B 定长二进制（`cane_txn_t`）vs bizflow 6 字段字符串拼接；且字段语义映射未定义（见 §3）。

---

## 3. cane_txn_t 16B 布局与字段映射

cane 的 payload 标准解释（`lightapp.h:376` + `lightapp_reconcile.c:17`）：

```
magic(2, "TC") | biz_type(1) | pay_type(1) | result(1) | rsv(1)
| amount_fen(4) | err_code(2) | req_id(4)      = 16B，全 BE
```

| cane_txn_t 字段 | 含义 | → bizflow `LedgerRecord` 字段 | 映射方式 | 缺口 |
|---|---|---|---|---|
| `req_id` (u32) | 防重+对账键 | `client_req_id` (string) | `str(req_id)` | — |
| `amount_fen` (u32) | 金额（分） | `amount_fen` (i64) | 直接 | — |
| `pay_type` (u8) | 支付方式 | `pay_type` (string) | 码表映射（1=NFC 碰一碰…） | 码表需确认 |
| `result` (u8) | 终态 | `txn_result` (string) | `0→"success"/1→"failed"/2→"unknown"` | — |
| `result` (u8) | 终态 | `flow_state` (string) | 同上派生（`success→paid` 等） | 派生规则需确认 |
| `biz_type` (u8) | 业务类型 | （无对应字段） | 暂存备注 / 并入 `pay_type` | **缺失字段** |
| `magic` (u16) | 域标记 | （无对应字段） | 校验用，不入库 | — |
| `rsv` (u8) / `err_code` (u2B) | 保留/错误码 | （无对应字段） | 暂不映射 | **缺失字段** |
| — | — | `biz_flow_id` (string) | **cane 无此字段** | ⚠️ **必须决策**（见 §6-①） |

> 映射缺口本质：bizflow 的 `biz_flow_id` 是其自有业务幂等键空间，cane 的 `cane_txn_t` 里**没有**对应概念（只有 `req_id`）。这是路线 A 落地前必须定的第一件事。

---

## 4. 候选路线

- **路线 A（推荐先做）— 云端复现 cane 输入域**：bizflow 侧新增 cane 域重算函数，ingest 验自洽改用 cane 域；落库时按 §3 映射为 bizflow 封套。**不碰 cane、不碰 specs、零跨仓改案**，可立即编码+对拍（用 cane 单测的 `cane_txn_t` 做 fixture）。风险：云端持有两套域，须用单测锁死防混用。
- **路线 B（中期，需拍板）— cane 升级 specs v0.9 完整封套**：改 cane C1 落地码补 `version`/`ts_utc`/`算力归因段`，`clock_trust` 升 1B 对齐 specs。**涉及第二应用锚（cane）改案，须用户许可** + cane 侧重跑测试；一步到位消除双轨，但改动面大、回归风险高。
- **路线 C — 中间映射层**：A 的自然延伸——ingest 收 cane 原始字段，cane 域验算后转存，链锚点兼容 cane genesis 语义。与 A 合并考虑（路线 A 落地即含 C 的锚点兼容）。

> 推荐 **A 为主、B 为终态**：A 让本仓立即能接 cane 真机记录（解除 T12 阻塞），B 在用户许可后做彻底归一。

---

## 5. 路线 A 落地设计（草案，待 §6 拍板后实现）

1. **新增 `ledger.ComputeCaneRecordHash(prevHash, seq, tsUptimeMs, clockTrust, payload)`**：逐字节复刻 `wit_build_input`（prev32 ‖ seq4 ‖ ts8 ‖ trust4 ‖ len4 ‖ payload）。**常量 `WIT_GENESIS_LABEL` 与 cane 严格一致**。
2. **新增 `ledger.CaneGenesisHash()`**：`SHA256("AICU-CANE-WITNESS-GENESIS/2")`（与 `lightapp_witness.c:180` 字节一致，含不计末尾 `\0`）。
3. **ingest 域识别**：`IngestRecord` 新增来源标记（如 `origin: "cane" | "bizflow"`）。`cane` 源走 cane 域自洽校验 + §3 映射；`bizflow` 源保持现状（向后兼容既有云端自封记录）。
4. **锚点兼容（断裂点 2）**：设备首次 cane 摄入且锚点空时，尾值 = `CaneGenesisHash()`（非 `GenesisHash(deviceID)`）；首条 `prev_hash` 必须 == cane genesis，否则断链。
5. **映射（§3 表）**：cane 域验算通过后，按映射构造 `model.LedgerRecord`（`impl_id=2` AIC_IMPL_CANE_CLOUD，其余填映射值 + `biz_flow_id` 用 §6-① 决策）。
6. **测试（本地可跑，go1.26.7 已就绪）**：`ledger_test.go` 加 cane 域用例（用 §0 实证的 `743d...` 做黄金向量）；`ledger_ingest_test.go` 加 cane fixture 摄入端到端用例。
7. **wire 宽度约束（T10-A3，2026-10-23 修复）**：`IngestRecord.ClockTrust` 由 `uint8` 升宽 `uint32`（取两域之宽），cane 域重算 `ComputeCaneRecordHash(..., clockTrust, ...)` 直接消费 4B 值；转 `model.LedgerRecord` 投影回封套 1B 前**显式守卫**——`>255` 返回 `ErrLedgerBroken`，cane 路径由 service 写 `abnormal_ledger` 工单、bizflow 路径记 broken 计数（fail-closed 留痕），**绝不静默截断**。cane 专版 `mapCaneTxnToLedger` 设同款守卫（cane 专版错误文案）。测试 4 例：`TestIngestCane_ClockTrustDomainEndToEnd`（0/1 端到端恒等）+ `TestIngestCane_ClockTrustWidthGuard`（256 → 拒载 + 工单 + 不落库）+ `TestIngestCane_ClockTrustBoundary255`（255 放行原样落库）+ `TestToModel_ClockTrustWidthGuard`（255 放行 / 256 拒载）；双 RV 精确转红验证。

---

## 6. 拍板记录（原待拍板项，已全部勾销）

1. **① `biz_flow_id` 来源** → ✅ **已拍板（2026-10-21，用户）**：走 **(b) `biz_flow_id = deviceID + "-" + seq`**（云端自有键空间，不与 cane `req_id` 混淆）。路线 A 实现已按此落地。
2. **② `pay_type` / `flow_state` 码表** → ✅ **实现期默认处置已落地**（路线 A 编码时按 §3 表执行：`pay_type` 码表映射 NFC 碰一碰等；`result` 0/1/2 → success/failed/unknown，`flow_state` 派生 paid/failed/unknown；UNKNOWN 派生规则记录在案）。如需调整码表，走变更流程再议。
3. **③ 路线选择** → ✅ **已拍板：走路线 A**。2026-10-21 用户拍板并完成路线 A 编码（T7 实现 + T12 联调 20/20 + T10-A3 宽度闭环）；**2026-10-23 用户再次正式确认「走 A」**——路线 A 为现行路线，双轨制维持；**路线 B（cane 升 specs v0.9 完整封套）留作终态归一，仍待用户许可 + cane 侧重跑**，未启动。
4. **④ `biz_type` / `err_code` / `rsv` 处置** → ✅ **实现期默认处置已落地**：暂不入库（仅校验 magic），取舍已记录在 `docs/T10-代码审查记录.md` §3「已知取舍」。若未来对账需要，扩展 bizflow 模型字段承接——影响模型，需另行走查。

> **本节之后不再有新拍板项**：路线 A 侧的全部决策已闭环；后续路线相关动作只有「路线 B 许可评估」（用户主动发起）。

---

## 7. 环境更新（重要）

接管计划 §1/§4 记录「本地无 Go 工具链」。**本次核查发现本地已具备 `go version go1.26.7 linux/amd64`**（go.mod 要求 `go 1.26.7`，`GOTOOLCHAIN` 可满足）。含义：
- T7 路线 A 的**编码 + `go test` 现在可本地执行**，不再受「仅限云上」约束；
- T11（测试补强）/ T13（config_hash）原本的「云上」阻塞部分解除，可本地跑；
- 仍**无 Docker** → T12 运行时端到端联调（需真实 PG/Redis/MQTT 容器）仍阻塞，但纯单元/逻辑层（ledger/ingest 映射）可本地覆盖。

> 已回写 TASKS.md §2「本地 Go 工具链」状态为 ✅ 可用（2026-10-21 复查纠正）。

---

## 8. 诚实声明

- 断裂点结论已由 §0 实证（Python 复刻双方序列化 + SHA-256，黄金向量 `743d...`/`f5bf...` 可复跑），非走查臆测；真值仍以 cane 单测/真机联调为最终确认。
- §3/§5 的映射与落地设计为**草案**，受制于 §6 待拍板项，尤其 `biz_flow_id` 来源未定前不实现路线 A 摄入分支。
- cane 侧结论依据 `cane-sdk` 当前 HEAD（`lightapp_witness.c` / `lightapp.h`）；cane 若升版（路线 B），本设计须重核。
- 本文件不修改 specs/ 与 cane-sdk/；路线 B 任何改动须用户许可后由对应仓执行。
- **clock_trust wire 宽度（T10-A3）已于 2026-10-23 在 bizflow 仓内闭环修复**（wire uint32 + 封套投影双守卫，见 §5-7）：cane 侧 4B 未动（路线 B 若落地，cane 升 1B 后本仓 uint32 wire 仍照收，guard 自然放行）；两域双轨本身仍在，终态归一仍待路线 B 用户许可。
