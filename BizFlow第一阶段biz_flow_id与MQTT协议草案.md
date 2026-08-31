# BizFlow 第一阶段 biz_flow_id 与 MQTT 协议草案（交豆包审）

> 草案方：Trae　审核方：豆包
> 依据：[BizFlow第一阶段开工最终定稿.md](file:///e:/code/bscode/BizFlow第一阶段开工最终定稿.md)
> 重点评审项（豆包 D6）：幂等、报文防篡改

---

## 一、biz_flow_id 生成策略

### 1.1 生成方
- **服务端生成**（收银引擎 `InitFlow` 时生成）。
- 设备不生成 biz_flow_id；设备发起请求时携带 `client_req_id`（设备本地唯一，用于重试幂等）。

### 1.2 ID 格式
```
BF + yyyyMMdd + 雪花序列号(机器ID + 毫秒时间戳 + 序列)
示例：BF2026082714300001234567
```
- 前缀 `BF`：业务流标识
- 14 位日期：可读 + 时序 + 可按日分表/分区
- 雪花序列：全局唯一、不依赖 DB 序列、多节点不冲突（机器 ID 区分集群节点，为第五阶段集群铺路）
- `node_id` 来自配置文件（`app.node_id`），不从环境自动探测；第一阶段单机写死，第五阶段每实例独立 `node_id`。

> 备选：UUID（无时序、可读差、不便分片），不推荐。

### 1.3 幂等机制（双层）
1. **设备级幂等**：`(client_req_id, device_id)` 唯一。设备重试带同一 client_req_id，服务端命中则直接返回已绑定的 biz_flow_id，不重复生成。
2. **全局幂等**：`biz_flow_map.biz_flow_id` 唯一约束兜底；`trace_flow.biz_flow_id` 唯一索引兜底。

### 1.4 生成时机与绑定
1. 设备发起 `init` 请求（带 client_req_id）。
2. 服务端 `InitFlow`：
   - 校验 `(client_req_id, device_id)` 是否已存在 → 命中返回旧 biz_flow_id。
   - 不命中 → 生成 biz_flow_id → 写 `biz_flow_map` 快照（tenant_id 取 `device_tenant_bind` 当前归属）→ 写 `trace_flow`。
3. 返回 biz_flow_id 给设备，后续 step 推进均带 biz_flow_id。

> 快照 tenant_id 取「init 时刻 device_tenant_bind 当前归属」，永久封存，后续设备过户不影响此笔归属。

### 1.5 豆包审阅定稿
- [x] ✅ 已定稿：ID 格式（BF+日期+雪花）认可；`node_id` 来自配置文件（`app.node_id`），不从环境自动探测；第一阶段单机写死，第五阶段每实例独立。
- [x] ✅ 已定稿：`client_req_id` 设备级幂等认可（设备重试带同一 client_req_id，不要求设备直接带 biz_flow_id 重试）。
- [x] ✅ 已定稿：`biz_flow_id` 允许返回给设备端用于对账查询。

---

## 二、MQTT 消息格式

### 2.1 Topic 结构
```
bizflow/{biz_type}/{device_id}/{action}
示例：bizflow/payment/DEV001/init
```
- `biz_type`：payment / refund / query / status / ...
- `device_id`：设备唯一标识
- `action`：init / confirm / cancel / heartbeat / ...

第五阶段共享订阅 topic（第一阶段不实现）：
```
$share/{group}/bizflow/#
```

### 2.2 Payload 结构（JSON）
```json
{
  "biz_flow_id": "BF2026082714300001234567",
  "client_req_id": "uuid-v4",
  "device_id": "DEV001",
  "ts": 1740767400,
  "nonce": "a1b2c3",
  "data": { ... },
  "sign": "hmac-sha256 hex"
}
```

### 2.3 防篡改（HMAC-SHA256）
- 签名覆盖字段：`biz_flow_id + client_req_id + device_id + ts + nonce`
- 密钥：每设备一个 `device_secret`，存 `device_info` 扩展或独立 `device_secret` 表（第一阶段建议独立扩展表，不碰基础表）。
- 服务端消费前验签：失败丢弃 + 记录异常工单。
- `nonce` 防重放：服务端缓存 nonce（TTL 短期，仅 Redis，不参与业务真值），重复 nonce 拒绝。
- `ts` 时间窗口校验：服务端校验 `ts` 与当前服务器时间偏差在 ±300s 内，超出窗口拒绝报文，防止旧报文重放。

> ⚠️ nonce 防重放用 Redis 缓存（TTL 5min），仅做请求级去重，不落业务真值，不参与权限/对账。符合"Redis 仅 UI/锁"约束的扩展（请求去重算基础设施，非业务状态）。

### 2.4 幂等（业务级）
- `biz_flow_id` 全局唯一 + `client_req_id` 设备级去重（见 1.3）。
- QoS 1（至少一次）+ 服务端幂等去重，保证不重复投保/不重复扣费。

### 2.5 响应
- 第一阶段：HTTP 同步响应（设备 init 请求走 HTTP，非 MQTT）。
- MQTT 主要承载设备→服务端的异步事件上报（如交易确认、状态变更）。
- 响应通道（可选）：MQTT reply topic `bizflow/reply/{device_id}/{biz_flow_id}`。

> 已定稿：第一阶段 init 走 HTTP；confirm / 状态上报 / 异常上报 走 MQTT。

### 2.6 第一阶段落地范围
- ✅ MQTT 客户端连接初始化 + 保活
- ✅ 消费 Handler 接口预留 + 消息结构体占位
- ✅ 验签 + nonce 去重骨架代码（可在骨架期实现，业务报文解析待抽象层）
- ❌ 共享订阅 / 集群消费 / 分布式锁控消息（第五阶段）

### 2.7 豆包审阅定稿
- [x] ✅ 已定稿：topic 结构 `bizflow/{biz_type}/{device_id}/{action}` 认可。
- [x] ✅ 已定稿：HMAC 防篡改 + nonce 防重放方案认可；`device_secret` 存独立扩展表同意；增加 `ts` 时间窗口校验（±300s）防旧报文重放。
- [x] ✅ 已定稿：nonce 用 Redis 短期缓存做请求去重不违反"Redis 不参与业务"约束（请求去重属基础设施，非业务真值）。
- [x] ✅ 已定稿：第一阶段 init 走 HTTP；confirm / 状态上报 / 异常上报 走 MQTT。
