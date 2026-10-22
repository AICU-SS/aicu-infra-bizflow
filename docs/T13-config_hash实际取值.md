# T13 — config_hash 实际取值（算力归因段落地）

- **日期**：2026-10-22（小玄子 / WorkBuddy）
- **依据**：主仓 `specs/aicu_witness_record.h` v0.9 §3.3（算力归因字段）
- **触发**：TASKS T13「启动时对生效配置算指纹截断 8B 填入算力归因段（specs v0.9 §3.3 预留，当前恒空）」

---

## 1. 规格依据（主仓 specs 原文）

```c
#define AIC_RECORD_CONFIG_HASH_LEN 8  // config_hash 截断长度

// §3.3 算力归因字段（compute attribution）
struct aic_compute_attribution {
    uint8_t impl_id;                                 // 实现标识（见枚举）
    char    impl_build_tag[AIC_RECORD_BUILD_TAG_LEN];// 实现构建标签（git short / 构建号）
    uint8_t config_hash[AIC_RECORD_CONFIG_HASH_LEN]; // 配置指纹（cfg 哈希截断）
};
// 约束：双实现（impl_id 0 vs 1）在同 config_hash 下应产出数学等价结果；
// impl_id + config_hash 是精度链最小归因键。
```

结论：`config_hash` = **8 字节截断的配置指纹**，落库为 16 个十六进制字符（与 `model.LedgerRecord.ConfigHash` 的 `size:16` 一致）。它与 `impl_id` 共同构成**精度链最小归因键**——这句话决定了本任务的边界（见 §4）。

---

## 2. 网络通用方案调研

按用户要求检索了业界做法，收敛为四条共识：

| 原则 | 出处/共识 | 本仓落地 |
|---|---|---|
| **指纹化而非记录原文** | 排查「是哪份配置在跑」不需要看到值，只需要不可逆的身份信号；高熵值可安全指纹 | `Config.Fingerprint()` 输出 16 hex |
| **排除密钥字段（声明式）** | 「按 `*KEY*`/`*PASS*` 名字匹配的排除列表在新字段加入时会静默漏判；应由 schema 显式标注哪些字段入哈希」 | 显式 `redactedConfig` 脱敏视图，逐个字段声明，不靠名字匹配 |
| **规范化序列化后哈希** | 同配置跨重启必须稳定、配置变更必须变化 | 对结构化脱敏视图 `yaml.Marshal`（结构体按声明序，确定性）后 SHA-256 |
| **指纹外泄到日志/健康端点** | 「指纹可以打印到启动日志，也可以作为健康检查接口的一部分，方便外部监控系统核对」 | 启动 `zap` 日志 + `/health` 的 `attribution` 字段 |

---

## 3. 实现

### 3.1 `internal/config/fingerprint.go`（新增）

- `Config.Fingerprint() string` — 脱敏视图 → 规范化序列化 → SHA-256 → 前 8 字节 → 16 hex。
- `Config.BuildTag() string` — 构建标签，优先级：**ldflags 注入 > VCS revision（`debug.ReadBuildInfo`，工作树脏则追加 `-dirty`）> `"dev"`**。
- 脱敏视图 `redactedConfig` 与 `Config` 同构，**密钥类字段（`jwt.secret`、`postgres.password`、`redis.password`、`mqtt.username/password`）不进入指纹**：
  - 密钥轮换不应改变指纹（行为没变，归因关联不该断）；
  - 密钥材料不得以任何可推导形式进入会外泄的日志/数据库字段。
- 其余影响记录产出行为的字段（`node_id`、连接串、QoS、缓存 TTL、JWT 过期、日志级别…）全部进入指纹。

### 3.2 `internal/handler/health.go`（修改）

`/health` 新增 `attribution` 字段：

```json
{"attribution":{"config_hash":"6ca7835b1dd7c33c","impl_build_tag":"da1f281-dirty","impl_id":3},
 "pg":"up","redis":"up","status":"ok"}
```

只暴露指纹与构建标签，不暴露任何配置原文/密钥。

### 3.3 `cmd/server/main.go`（修改）

启动时算一次并打印：

```
{"level":"info","caller":"server/main.go:35","msg":"attribution computed",
 "impl_id":"3 (AIC_IMPL_BIZFLOW_CLOUD)","impl_build_tag":"da1f281-dirty",
 "config_hash":"6ca7835b1dd7c33c"}
```

### 3.4 `cmd/e2e/main.go`（修改，第 8 步）

新增「见证链摄入」步骤，e2e 在此扮演**底座/生产者**：自行对「自己的生效配置」算指纹、填全归因段（`impl_id=3` + `impl_build_tag` + `config_hash`），再算链式哈希上送。这一步同时是 T12 的运行时联调。

---

## 4. 关键边界：服务端**不得**改写设备记录的归因段

specs 写明「`impl_id` + `config_hash` 是精度链最小归因键」。由此推出三条约束，本实现严格遵守：

1. **bizflow 源记录（`impl_id=3`，设备/底座上送）**：其 `config_hash` 由**上游生产者**自行计算，且**已进入链式哈希输入域**（`ComputeRecordHash` 的 `configHash` 参数）。服务端若擅自改写，会同时造成两个错误：
   - **归因造假**——把设备的配置说成云端的配置；
   - **哈希校验失败**——`IngestAtomic` 重算值与上送 `hash` 不符 → 判断链。
   → 故 `Ingest`/`IngestAtomic` 路径**绝不动** `rec.ConfigHash`。
2. **cane 源记录（`impl_id=2`）**：`Hash` 是 cane 域设备侧哈希，归因段同样描述 cane 侧， bizflow 无从得知 → 保持留空（`mapCaneTxnToLedger` 原逻辑不变）。
3. **服务端自身指纹**只用于**标识本进程**：启动日志 + `/health`。bizflow 云端在第一阶段不产出账本记录（只校验与存储设备记录），因此 `impl_id=3` 的记录归因段在真机上仍为空——这是**当前架构的诚实事实**，已在此记录，不用「云端帮设备填」来掩盖。

---

## 5. 测试（`internal/config/fingerprint_test.go`，6 例）

| 用例 | 断言 |
|---|---|
| `TestFingerprint_Stable` | 同配置多次加载指纹一致（重启可关联） |
| `TestFingerprint_Format` | 16 个十六进制字符（8 字节） |
| `TestFingerprint_ChangesOnSemanticChange` | `node_id`/`env`/日志级别/QoS/PG 连接数/DB 名/JWT 过期/Redis TTL/Redis 地址/MQTT broker 共 10 项变更各自改变指纹 |
| `TestFingerprint_IgnoresSecrets` | JWT secret、PG/Redis/MQTT 四类密钥轮换**不**改变指纹 |
| `TestFingerprint_DifferentEnvsDiffer` | dev 与 prod 指纹不同（部署可区分） |
| `TestBuildTag` | 构建标签非空且不超 16 字符 |

`go test ./internal/config/ -v` → 6 例全绿。

---

## 6. 诚实声明

- 指纹算法当前为 **SHA-256 占位**，与 specs §3.4 的哈希算法占位一致；真机启用 SM3 后应一并替换（T6 已记录的同一条待办）。
- 脱敏视图是**手工维护的白名单**。新增配置字段时若影响记录产出行为，必须显式加入 `redactedConfig`，否则指纹对其不敏感（归因漏报）。这是「声明式排除」方案的固有维护成本，已用测试锁定现有字段。
- `impl_build_tag` 在 `go run` 下取到 `da1f281-dirty`（VCS revision + 脏标记）；CI 应通过 `-ldflags "-X bizflow/internal/config.buildTag=<git short>"` 注入以得到干净值。
- 真机 `impl_id=3` 记录的归因段仍为空（见 §4.3），本轮**未**制造虚假填充。
