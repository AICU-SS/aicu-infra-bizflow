package service

import (
	"context"
	"errors"
	"fmt"

	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/model"
)

// TenantRouterImpl 租户路由实现
// 约束：仅用于新交易路由；历史查询绝对禁止调用（豆包定稿红线）
// 约束：tenant.merge_status='merged' 时禁止新建交易，本层拦截
type TenantRouterImpl struct {
	db *gorm.DB
}

func NewTenantRouter(db *gorm.DB) *TenantRouterImpl { return &TenantRouterImpl{db: db} }

var _ engine.TenantRouter = (*TenantRouterImpl)(nil)

// CurrentTenantByDevice 取设备当前归属（device_tenant_bind 单设备单条）
// 同时校验 tenant.merge_status != 'merged'，已合并租户禁止新建交易
// 错误全部返回哨兵（ErrDeviceNotBound / ErrTenantMerged / ErrTenantNotActive），handler 用 errors.Is 判断
func (r *TenantRouterImpl) CurrentTenantByDevice(ctx context.Context, deviceID string) (int64, error) {
	var bind model.DeviceTenantBind
	if err := r.db.WithContext(ctx).Where("device_id = ?", deviceID).First(&bind).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return 0, fmt.Errorf("%w: device %s", ErrDeviceNotBound, deviceID)
		}
		return 0, err
	}
	var t model.Tenant
	if err := r.db.WithContext(ctx).Where("tenant_id = ?", bind.TenantID).First(&t).Error; err != nil {
		return 0, err
	}
	if t.MergeStatus == "merged" {
		return 0, fmt.Errorf("%w: tenant %d", ErrTenantMerged, bind.TenantID)
	}
	if t.Status != "active" {
		return 0, fmt.Errorf("%w: tenant %d (status=%s)", ErrTenantNotActive, bind.TenantID, t.Status)
	}
	return bind.TenantID, nil
}

// FundRouterImpl 资金路由实现
// mall_self → 商场归集账户；external_op → 商户个人账户
// 第一阶段返回 mock 账户标识，第五阶段接入真实资金账户
type FundRouterImpl struct {
	db *gorm.DB
}

func NewFundRouter(db *gorm.DB) *FundRouterImpl { return &FundRouterImpl{db: db} }

var _ engine.FundRouter = (*FundRouterImpl)(nil)

// Route 资金路由：按 tenant_type 路由到对应账户
// amount 单位沿用接口契约（float64 来自抽象层），仅做路由决策，不落库不参与真值
func (r *FundRouterImpl) Route(ctx context.Context, tenantID int64, amount float64) (string, error) {
	var t model.Tenant
	if err := r.db.WithContext(ctx).Where("tenant_id = ?", tenantID).First(&t).Error; err != nil {
		return "", err
	}
	switch t.TenantType {
	case "mall_self":
		// 商场归集账户
		return fmt.Sprintf("FUND_MALL_COLLECT_%d", tenantID), nil
	case "external_op":
		// 商户个人账户
		return fmt.Sprintf("FUND_MERCHANT_PERSONAL_%d", tenantID), nil
	}
	return "", fmt.Errorf("unknown tenant_type %s for tenant %d", t.TenantType, tenantID)
}

// InsuranceRouterImpl 保险路由实现
// mall_self → 商场自有保险；external_op → 食品险公共接口
// 幂等：基于 biz_flow_id（同 biz_flow_id 重复请求不重复投保）
type InsuranceRouterImpl struct {
	db *gorm.DB
}

func NewInsuranceRouter(db *gorm.DB) *InsuranceRouterImpl { return &InsuranceRouterImpl{db: db} }

var _ engine.InsuranceRouter = (*InsuranceRouterImpl)(nil)

// Route 保险路由：按 tenant_type 路由到对应保险通道
// 第一阶段返回 mock 投保结果，第五阶段接入真实保险接口
func (r *InsuranceRouterImpl) Route(ctx context.Context, tenantID int64, bizFlowID string) error {
	var t model.Tenant
	if err := r.db.WithContext(ctx).Where("tenant_id = ?", tenantID).First(&t).Error; err != nil {
		return err
	}
	// 幂等：基于 biz_flow_id 查 work_order，已投保则跳过
	var cnt int64
	if err := r.db.WithContext(ctx).Model(&model.WorkOrder{}).
		Where("biz_flow_id = ? AND order_type = ?", bizFlowID, "insurance").
		Count(&cnt).Error; err != nil {
		return err
	}
	if cnt > 0 {
		return nil // 幂等：已投保，跳过
	}
	switch t.TenantType {
	case "mall_self":
		// TODO 第五阶段：调用商场自有保险接口
		return nil
	case "external_op":
		// TODO 第五阶段：调用食品险公共接口
		return nil
	}
	return fmt.Errorf("unknown tenant_type %s for tenant %d", t.TenantType, tenantID)
}
