package engine

import "context"

// CashierEngine 收银引擎抽象层
// 统一收银结算入口：幂等（biz_flow_id）、step 校验、落库、工单、后置钩子
type CashierEngine interface {
	// InitFlow 初始化业务流：生成 biz_flow_id、写 biz_flow_map 快照、落 trace_flow
	InitFlow(ctx context.Context, req InitFlowReq) (bizFlowID string, err error)
	// AdvanceStep 状态机推进（校验 step 防乱序，更新 trace_flow.biz_step）
	AdvanceStep(ctx context.Context, bizFlowID string, toStep int) error
	// Complete 交易完成 + 触发后置钩子链（异步，不阻塞主流程）
	Complete(ctx context.Context, bizFlowID string) error
}

// InitFlowReq 初始化业务流入参
type InitFlowReq struct {
	ClientReqID string // 设备级幂等键（设备本地唯一）
	DeviceID    string
	Amount      int64 // 单位：分（业务层统一用分，避免浮点精度；Repository 转 decimal 存 DB DECIMAL(12,2)）
	PayType     string
	Operator    string
}
