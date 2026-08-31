# BizFlow 第一阶段 抽象层 interface 定义草案（交豆包审）

> 草案方：Trae　审核方：豆包
> 对应代码：[internal/engine/](file:///e:/code/bscode/internal/engine)
> 依据：总方案第 2.2 节「通用业务抽象层」

---

## 一、收银引擎 CashierEngine

统一收银结算入口：幂等（biz_flow_id）、step 校验、落库、工单、后置钩子。

```go
type CashierEngine interface {
    InitFlow(ctx, req InitFlowReq) (bizFlowID string, err error)
    AdvanceStep(ctx, bizFlowID string, toStep int) error
    Complete(ctx, bizFlowID string) error
}

type InitFlowReq struct {
    DeviceID string
    Amount   int64    // 单位：分。业务层用分避免浮点精度，Repository 转 decimal 存 DB DECIMAL(12,2)
    PayType  string
    Operator string
}
```

- `InitFlow`：生成 biz_flow_id → 写 biz_flow_map 快照（tenant_id 取 device_tenant_bind 当前归属）→ 落 trace_flow。幂等：client_req_id 命中返回旧 id。
- `AdvanceStep`：状态机校验防乱序 → 更新 trace_flow.biz_step。
- `Complete`：状态置 done → 主库（trace_flow、biz_flow_map）落库成功后，异步触发 HookChain，不阻塞主流程返回。

## 二、状态机 StateMachine

防 step 乱序。

```go
type StateMachine interface {
    CanTransition(from, to int) bool
    NextSteps(current int) []int
}

const (
    StepPending  = 1 // 待支付
    StepPaid     = 2 // 已支付
    StepDone     = 3 // 已完成
    StepAbnormal = 9 // 异常
)
```

流转（待状态机草案细化）：
```
Pending → Paid → Done
任意 → Abnormal
```

## 三、路由层

### TenantRouter（新交易实时路由）
```go
type TenantRouter interface {
    CurrentTenantByDevice(ctx, deviceID string) (tenantID int64, err error)
}
```
读 `device_tenant_bind` 当前归属。**仅新交易路由用，历史查询禁用。**

### FundRouter（资金路由）
```go
type FundRouter interface {
    Route(ctx, tenantID int64, amount int64) (account string, err error)    // 必须异步，不阻塞 Complete 主流程
}
```
- `mall_self` → 商场统一归集账户
- `external_op` → 商户个人账户

### InsuranceRouter（保险路由，幂等）
```go
type InsuranceRouter interface {
    Route(ctx, tenantID int64, bizFlowID string) error    // 必须异步，不阻塞 Complete 主流程
}
```
- `mall_self` → 商场自有保险
- `external_op` → 食品险公共接口
- 幂等：基于 biz_flow_id，集群多节点不重复投保。

## 四、钩子层 Hook

交易成功后置触发（保险/统计/对账）。

```go
type Hook interface {
    AfterComplete(ctx, bizFlowID string) error
}

type HookChain interface {
    Register(hook Hook)
    Run(ctx, bizFlowID string) error    // 异步执行，不阻塞 Complete 主流程；biz_flow_id 幂等允许重试；异常落 work_order 异常工单
}
```

钩子实现候选：
- `InsuranceHook`（调 InsuranceRouter）
- `StatSummaryHook`（写 stat_summary_tenant）
- `ReconcileHook`（对账流水）

## 五、完整流转时序

```
设备 init 请求（client_req_id）
  → CashierEngine.InitFlow
      → TenantRouter.CurrentTenantByDevice（取当前归属）
      → 生成 biz_flow_id
      → 写 biz_flow_map 快照（封存 tenant）
      → 写 trace_flow（StepPending）
  → 返回 biz_flow_id
设备 confirm（biz_flow_id）
  → CashierEngine.AdvanceStep（Pending→Paid）
  → CashierEngine.Complete（Paid→Done，主库落库完成，然后异步触发 HookChain，不阻塞主流程）
      → FundRouter.Route（资金分流，异步）
      → HookChain.Run（异步，biz_flow_id 幂等允许重试，异常落 work_order 异常工单）
          → InsuranceHook → InsuranceRouter.Route（保险分流，幂等，异步）
          → StatSummaryHook（写 stat_summary_tenant）
```

## 六、豆包审阅定稿

- [x] ✅ 已定稿：4 大 interface（CashierEngine/StateMachine/Router/Hook）职责划分清晰认可。
- [x] ✅ 已定稿：流转时序认可；钩子改为异步执行，不阻塞 Complete 主流程。
- [x] ✅ 已定稿：钩子链执行顺序（保险→统计→对账）保留，异步执行；异常落 work_order 异常工单，biz_flow_id 幂等允许重试。
- [x] ✅ 已定稿：FundRouter / InsuranceRouter 必须异步，不阻塞 Complete 主流程。
