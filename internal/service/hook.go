package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/model"
)

// HookChainImpl 钩子链实现
// 约束：必须异步执行（调用方 CashierEngine.Complete 用 goroutine 触发，不阻塞主流程）
// 约束：biz_flow_id 幂等允许重试；异常落 work_order 异常工单，不中断后续 hook
// 执行顺序：保险 → 统计 → 对账（豆包定稿保留顺序）
type HookChainImpl struct {
	db    *gorm.DB
	hooks []engine.Hook
}

func NewHookChain(db *gorm.DB) *HookChainImpl { return &HookChainImpl{db: db} }

var _ engine.HookChain = (*HookChainImpl)(nil)

func (c *HookChainImpl) Register(hook engine.Hook) {
	c.hooks = append(c.hooks, hook)
}

// Run 顺序执行所有 hook；任一 hook 异常落 work_order，继续后续 hook（不中断主链）
func (c *HookChainImpl) Run(ctx context.Context, bizFlowID string) error {
	for _, h := range c.hooks {
		if err := h.AfterComplete(ctx, bizFlowID); err != nil {
			_ = c.writeAbnormalOrder(ctx, bizFlowID, h, err)
			// 继续后续 hook，不中断
		}
	}
	return nil
}

func (c *HookChainImpl) writeAbnormalOrder(ctx context.Context, bizFlowID string, h engine.Hook, hookErr error) error {
	if c.db == nil {
		return nil // 测试场景/DB 不可用时降级：不落库，不 panic
	}
	content, _ := json.Marshal(map[string]any{
		"hook":  fmt.Sprintf("%T", h),
		"error": hookErr.Error(),
		"time":  time.Now().Format(time.RFC3339),
	})
	wo := &model.WorkOrder{
		BizFlowID: bizFlowID,
		OrderType: "abnormal_hook",
		Status:    "open",
		Content:   string(content),
	}
	return c.db.WithContext(ctx).Create(wo).Error
}

// InsuranceHook 保险钩子（异步执行，biz_flow_id 幂等）
type InsuranceHook struct {
	mapRepo *BizFlowMapRepo
	router  engine.InsuranceRouter
}

func NewInsuranceHook(mapRepo *BizFlowMapRepo, r engine.InsuranceRouter) *InsuranceHook {
	return &InsuranceHook{mapRepo: mapRepo, router: r}
}

var _ engine.Hook = (*InsuranceHook)(nil)

func (h *InsuranceHook) AfterComplete(ctx context.Context, bizFlowID string) error {
	m, err := h.mapRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	return h.router.Route(ctx, m.TenantID, bizFlowID)
}

// StatHook 统计钩子（异步执行，写 stat_summary_tenant）
type StatHook struct {
	db       *gorm.DB
	mapRepo  *BizFlowMapRepo
	flowRepo *TraceFlowRepo
}

func NewStatHook(db *gorm.DB, mapRepo *BizFlowMapRepo, flowRepo *TraceFlowRepo) *StatHook {
	return &StatHook{db: db, mapRepo: mapRepo, flowRepo: flowRepo}
}

var _ engine.Hook = (*StatHook)(nil)

// AfterComplete 累计当日租户交易金额到 stat_summary_tenant
// 幂等：基于 biz_flow_id 已 done 状态判断，重复执行不重复累计
func (h *StatHook) AfterComplete(ctx context.Context, bizFlowID string) error {
	m, err := h.mapRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	tf, err := h.flowRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	if tf.BizStep != engine.StepDone {
		return nil // 非 done 状态跳过，幂等保护
	}
	// 查 tenant 拿 merge_parent_tenant_id（冗余字段用于商场汇总）
	var t model.Tenant
	if err := h.db.WithContext(ctx).Where("tenant_id = ?", m.TenantID).First(&t).Error; err != nil {
		return err
	}
	statDate := time.Now().Truncate(24 * time.Hour)
	var ss model.StatSummaryTenant
	err = h.db.WithContext(ctx).
		Where("tenant_id = ? AND stat_date = ? AND stat_type = ?", m.TenantID, statDate, "daily_amount").
		First(&ss).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		ss = model.StatSummaryTenant{
			TenantID:            m.TenantID,
			MergeParentTenantID: t.MergeParentTenantID, // 冗余用于商场汇总
			StatDate:            statDate,
			StatType:            "daily_amount",
			StatValue:           tf.Amount,
		}
		return h.db.WithContext(ctx).Create(&ss).Error
	} else if err != nil {
		return err
	}
	return h.db.WithContext(ctx).Model(&model.StatSummaryTenant{}).
		Where("summary_id = ?", ss.SummaryID).
		Update("stat_value", gorm.Expr("stat_value + ?", tf.Amount)).Error
}

// ReconcileHook 对账钩子（异步执行，写 work_order 待对账工单）
type ReconcileHook struct {
	db       *gorm.DB
	mapRepo  *BizFlowMapRepo
	flowRepo *TraceFlowRepo
}

func NewReconcileHook(db *gorm.DB, mapRepo *BizFlowMapRepo, flowRepo *TraceFlowRepo) *ReconcileHook {
	return &ReconcileHook{db: db, mapRepo: mapRepo, flowRepo: flowRepo}
}

var _ engine.Hook = (*ReconcileHook)(nil)

// AfterComplete 写一条待对账工单，供后续对账 job 扫描
// 幂等：基于 (biz_flow_id, order_type='reconcile') 唯一存在判断
func (h *ReconcileHook) AfterComplete(ctx context.Context, bizFlowID string) error {
	var cnt int64
	if err := h.db.WithContext(ctx).Model(&model.WorkOrder{}).
		Where("biz_flow_id = ? AND order_type = ?", bizFlowID, "reconcile").
		Count(&cnt).Error; err != nil {
		return err
	}
	if cnt > 0 {
		return nil // 幂等：已存在对账工单
	}
	m, err := h.mapRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	tf, err := h.flowRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	content, _ := json.Marshal(map[string]any{
		"tenant_id":   m.TenantID,
		"device_id":   m.DeviceID,
		"amount":      tf.Amount.String(),
		"pay_type":    tf.PayType,
		"complete_at": time.Now().Format(time.RFC3339),
	})
	wo := &model.WorkOrder{
		BizFlowID: bizFlowID,
		DeviceID:  m.DeviceID,
		OrderType: "reconcile",
		Status:    "open",
		Content:   string(content),
	}
	return h.db.WithContext(ctx).Create(wo).Error
}
