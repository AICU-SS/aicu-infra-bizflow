# 勘误建议：specs v0.9 §3.4 哈希输入域中 `clock_trust` 表述歧义

> 状态：🟡 **建议稿**，待用户转主仓（T8 交付物）
> 提出方：bizflow-server（T8，线二议题）
> 日期：2026-12-04
> 对象：`aicu-ss/specs/aicu_witness_record.h` v0.9 §3.4
> **边界：本仓不修改 `specs/`**。本文仅为澄清/勘误建议，供主仓草案引用；按 `CONSTRAINTS.md` §六「子仓不得反向修改 specs/」执行。

---

## 0. 一句话结论

§3.4 把 `clock_trust` 同时写进「固定头(version..len)」与末尾显式项，第三方按字面可实现为**同一字段计入哈希两次**。现有两个实现均按「固定头内一次、末尾不重复」落地且互相对拍一致，故建议**只改表述、不改字节流**，现有实现零回归。

---

## 1. 原文与冲突点

**§3.1 固定头（第 56–66 行）字段顺序：**

```
version → seq → ts_uptime_ms → ts_utc → clock_trust → len → prev_hash → hash
```

`clock_trust` 位于 `ts_utc` 与 `len` 之间，属于 `version..len` 闭区间。

**§3.4 链式哈希布局（第 104–107 行）原文：**

```
H( prev_hash ‖ 固定头(version..len) ‖ 判决核状态段 ‖ 算力归因段 ‖ payload ‖ clock_trust )
clock_trust 显式入参，翻标记即断链。
```

冲突：`固定头(version..len)` 已经包含 `clock_trust`，末尾再写 `‖ clock_trust` 构成**重复表述**。第二行「显式入参」又强化了字面读法，使第三方有理由认为末尾那一项是独立、必要的。

---

## 2. 两种读法及后果

| 读法 | 哈希输入序列（`clock_trust` 出现次数） | 后果 |
|---|---|---|
| **A（现有实现口径）** | `prev ‖ version ‖ seq ‖ ts_uptime ‖ ts_utc ‖ clock_trust ‖ len ‖ … ‖ payload`（**1 次**） | 与现网链一致，跨实现对拍通过 |
| **B（字面直读）** | `prev ‖ version ‖ seq ‖ ts_uptime ‖ ts_utc ‖ clock_trust ‖ len ‖ … ‖ payload ‖ clock_trust`（**2 次**） | 同一记录哈希与现网不一致 → 续链校验误判「污染/断链」→ 对账、年检终止；且自建链无法与现网互认 |

歧义在单实现内部不会暴露（同一实现前后一致算两次也能自洽），**只在跨实现对拍时暴露**——而跨实现对拍正是 T6/T7 已做的事，故本仓有实证依据。

---

## 3. 现有实现实证（逐字段核对）

### 3.1 bizflow 本域封套

`internal/ledger/ledger.go:56–80` `ComputeRecordHash`：

```
prev → version → seq → tsUptimeMs → tsUtc → clockTrust → recLen
    → implID → implBuildTag → configHash
    → bizFlowID → clientReqID → amountFen → payType → flowState → txnResult
```

`clockTrust`（uint8）位于 `tsUtc` 与 `recLen` 之间，**出现 1 次**；末尾 `txnResult` 之后无 `clockTrust`。

### 3.2 cane 域格式（bizflow 路线 A 复刻）

`internal/ledger/ledger.go:125–136` `ComputeCaneRecordHash`：

```
prev(32) → seq(4) → tsUptimeMs(8) → clockTrust(4) → len(4) → payload
```

与 `cane-sdk/src/lightapp_witness.c:12–14` 的中继公式
`h[i] = SHA-256( h[i-1] ‖ seq[i] ‖ ts[i] ‖ trust[i] ‖ len[i] ‖ payload[i] )`
**逐字段一致**；`trust` 位于 `ts` 与 `len` 之间，**出现 1 次**。

### 3.3 诚实边界

cane C1–C6 的链格式早于 specs v0.9，属**域内自洽格式**，并非按 §3.1 固定头实现；bizflow 路线 A 通过 `ComputeCaneRecordHash` 精确复刻与之兼容。因此本文只主张「`clock_trust` 仅计入一次、末尾不重复」这一**两域共同口径**，**不主张**两域封套字节布局相同。

---

## 4. 影响评估

| 维度 | 评估 |
|---|---|
| 现有实现 | 若只改表述不改字节流：**零代码改动、零回归**（cert 7/7、单测 392/392、bizflow `go test ./...` 全绿不受影响） |
| 不改的风险 | 第三方实现按读法 B 落地 → 同记录哈希分叉 → 误判断链（对账/年检误拒）；严重时形成无法互认的第二条链 |
| 触发条件 | §3.4 目前是「算法占位」，哈希实现由各域自有；歧义只在**跨实现对拍**暴露，而 T6/T7 已完成该对拍，属已识别风险而非潜在风险 |

---

## 5. 建议修法

### 方案 A（推荐）：保留结构位置，删末尾重复项

将 §3.4 第 106–107 行替换为：

```
//   H( prev_hash ‖ 固定头(version..len，含 clock_trust) ‖ 判决核状态段 ‖ 算力归因段 ‖ payload )
//   clock_trust 仅此一处：位于固定头内 ts_utc 与 len 之间（见 §3.1），
//   末尾不重复计入；翻标记即断链。
```

优点：与两域现有实现逐字节一致；仅澄清文字，不改任何字段顺序、字节序或链输入。

### 方案 B（不推荐）：缩窄固定头范围，保留末尾项

把 `固定头(version..len)` 改为 `固定头(version..ts_utc)`，末尾保留 `‖ clock_trust`。

不推荐理由：与 §3.1 结构体实际顺序（`clock_trust` 在 `len` **之前**）矛盾；cane 域格式也是 `trust` 夹在 `ts`/`len` 之间，改后表述与两实现都别扭，反而制造新的理解成本。

---

## 6. 附带观察（不属 T8 范围，供主仓一并裁决）

§3.4 表达式以「算力归因段」概括 §3.3 三字段（`impl_id` / `impl_build_tag` / `config_hash`），以「payload」概括域内业务字段。第三方若自行展开，可能误以为段内只取 `impl_id`。

建议主仓在同次草案中补一句：**「段内按 §3.1/§3.3 结构体字段顺序逐字段写入，跨实现由序列化层按字段定序（见第 115–118 行）」**。本建议不改变任何字段或字节序。

---

## 7. 流程建议（主仓侧，按 `CONSTRAINTS.md` §六）

1. **用户转主仓**：本文作为 `doc/AICU-SS-<主题>草案-2026-12-04.md` 的输入。
2. **三域中 ≥ 两域确认口径**：建议 SSeed/firmware 域、cane 支付域、bizflow 云端域。bizflow 已以本文书面确认；cane 已有 C1–C6 与 T7 对拍实证，仍需补书面确认。
3. **主仓修订 §3.4 表述**：按方案 A。
   - ⚠️ **版本号待主仓裁决**：`CONSTRAINTS.md` §6.1 规定「specs 每次变更，宪法版本号递增（补丁级改 Y）」。若严格执行，改后为 **v0.10**；若主仓认定「纯注释澄清不构成规范变更」，则 v0.9 不变。本仓**不预判**，提请主仓拍板。
4. **向下触发**：升格后由主仓按各子仓 README 的「对齐宪法版本」声明反查影响面（§6.3）。若字节流不变，本仓无需代码改动，仅需更新对齐声明的版本号。

---

## 8. 证据索引

| 证据 | 位置 | 内容 |
|---|---|---|
| 固定头字段顺序 | `aicu-ss/specs/aicu_witness_record.h:56–66` | `clock_trust` 在 `ts_utc` 与 `len` 之间 |
| 歧义表述原文 | `aicu-ss/specs/aicu_witness_record.h:104–107` | `固定头(version..len) ‖ … ‖ payload ‖ clock_trust` |
| bizflow 本域哈希输入 | `bizflow-server/internal/ledger/ledger.go:56–80` | `clockTrust` 在 `tsUtc` 与 `recLen` 之间，1 次 |
| cane 域哈希输入 | `bizflow-server/internal/ledger/ledger.go:125–136` | `clockTrust` 在 `tsUptimeMs` 与 `len` 之间，1 次 |
| cane 原始公式 | `cane-sdk/src/lightapp_witness.c:12–14` | `‖ ts[i] ‖ trust[i] ‖ len[i] ‖` |
| 任务来源 | `bizflow-server/TASKS.md` §3 T8 | 🟢 待办，负责人：小玄子拟稿 / 用户转主仓 |

---

## 9. 本仓边界声明

- ❌ 未修改 `aicu-ss/specs/` 任何文件
- ❌ 未修改任何 `.go` 源码或测试
- ❌ 未修改主仓 `README.md` / `TASKS.md`
- ✅ 仅新增本文档，并回写本仓 `TASKS.md`（§0 登记 → §6 完成记录、§3 T8 状态）
