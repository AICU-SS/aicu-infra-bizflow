package engine

import "context"

// Hook 交易成功后置钩子（触发保险/统计/对账）
type Hook interface {
	AfterComplete(ctx context.Context, bizFlowID string) error
}

// HookChain 钩子链（保险→统计→对账）
// 约束：Run 必须异步执行，不阻塞 Complete 主流程；
// biz_flow_id 幂等允许重试，异常落 work_order 异常工单
type HookChain interface {
	Register(hook Hook)
	Run(ctx context.Context, bizFlowID string) error
}
