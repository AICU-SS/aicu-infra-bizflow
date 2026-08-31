package service

import "errors"

// 业务错误哨兵（P1-5 修复：handler 层一律用 errors.Is 判断，禁止字符串匹配）
// 说明：使用 %w 包装携带上下文，errors.Is 仍可命中哨兵。
var (
	// ErrDeviceNotBound 设备未绑定租户（新交易路由失败 → 403）
	ErrDeviceNotBound = errors.New("device not bound to any tenant")
	// ErrTenantMerged 租户已合并，禁止新建交易（→ 403）
	ErrTenantMerged = errors.New("tenant merged, new transaction forbidden")
	// ErrTenantNotActive 租户非 active 状态（→ 403）
	ErrTenantNotActive = errors.New("tenant not active")
	// ErrStepConflict 状态机推进冲突（CAS 未命中，并发重复推进 → 幂等语义返回）
	ErrStepConflict = errors.New("step conflict, concurrent transition")
)
