package engine

import "context"

// TenantRouter 租户路由（新交易实时路由，读 device_tenant_bind 当前归属）
// 注意：仅用于新交易路由；历史数据查询过滤走 biz_flow_map 快照
type TenantRouter interface {
	CurrentTenantByDevice(ctx context.Context, deviceID string) (tenantID int64, err error)
}

// FundRouter 资金路由（mall_self→商场归集账户；external_op→商户个人账户）
type FundRouter interface {
	Route(ctx context.Context, tenantID int64, amount float64) (account string, err error)
}

// InsuranceRouter 保险路由（mall_self→商场自有保险；external_op→食品险公共接口）
// 幂等：基于 biz_flow_id
type InsuranceRouter interface {
	Route(ctx context.Context, tenantID int64, bizFlowID string) error
}
