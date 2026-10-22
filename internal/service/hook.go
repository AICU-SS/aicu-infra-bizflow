package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"gorm.io/gorm"

	"github.com/shopspring/decimal"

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

// ---------- StatHook（T14：修复 B1 幂等缺失） ----------

// orderTypeStat 统计留痕工单类型（stat_summary_tenant 累计的幂等标记）
// 与 InsuranceHook('insurance') / ReconcileHook('reconcile') 同构：按 biz_flow_id 在
// work_order 留痕，重复执行据此跳过。
// 用常量而非字面量：守卫的「查值」与「写值」必须一致，拼写漂移会令幂等静默失效——正是 B1 的病灶。
const orderTypeStat = "stat"

// statTypeDailyAmount 租户当日交易额统计口径（stat_summary_tenant.stat_type）
const statTypeDailyAmount = "daily_amount"

// statTxStore 事务作用域内的统计写路径。
// 约定：所有方法必须经 statStore.InTx 交给同一事务句柄执行，
// 保证「查留痕 → 累加/创建 → 写留痕」原子完成，不出现半应用状态。
type statTxStore interface {
	CountStatMarks(ctx context.Context, bizFlowID string) (int64, error)
	GetDailyAmount(ctx context.Context, tenantID int64, statDate time.Time) (*model.StatSummaryTenant, error)
	CreateDailyAmount(ctx context.Context, ss *model.StatSummaryTenant) error
	AddDailyAmount(ctx context.Context, summaryID int64, delta decimal.Decimal) error
	WriteStatMark(ctx context.Context, wo *model.WorkOrder) error
}

// statStore StatHook 的存储依赖窄接口（读侧 3 个 + 事务入口）。
// 抽接口的动机（T14）：B1 位于金额真值路径，必须可用内存 mock 单测复现；
// 生产实现只做 gorm 转发，业务判断全部留在 hook 层。
type statStore interface {
	GetBizFlowMap(ctx context.Context, bizFlowID string) (*model.BizFlowMap, error)
	GetTraceFlow(ctx context.Context, bizFlowID string) (*model.TraceFlow, error)
	GetTenant(ctx context.Context, tenantID int64) (*model.Tenant, error)
	InTx(ctx context.Context, fn func(tx statTxStore) error) error
}

// StatHook 统计钩子（异步执行，写 stat_summary_tenant）
type StatHook struct {
	store statStore
}

func NewStatHook(db *gorm.DB, mapRepo *BizFlowMapRepo, flowRepo *TraceFlowRepo) *StatHook {
	return &StatHook{store: newStatStoreGORM(db, mapRepo, flowRepo)}
}

var _ engine.Hook = (*StatHook)(nil)

// AfterComplete 累计当日租户交易金额到 stat_summary_tenant
//
// 幂等（T14 修复 B1）：
//   - 判据是 work_order(order_type='stat') 留痕，而非 BizStep 状态——done 态下
//     BizStep 不再变化，靠它无法区分「首次」与「重放」（B1 病灶）；
//   - 「查留痕 → 累加/创建 → 写留痕」在同一事务内完成；
//   - 与 InsuranceHook / ReconcileHook 同构（count-then-act on work_order）。
//
// 残余限制（已记录于 T10/T14，未私改）：两个并发 hook 同时通过守卫时仍可能双累加
// ——work_order 无 (biz_flow_id, order_type) 唯一索引，且属基础冻结表不可加；
// 与既有 insurance/reconcile 留痕同性质。彻底解决需结构决策，留待拍板。
func (h *StatHook) AfterComplete(ctx context.Context, bizFlowID string) error {
	// 读侧：取交易上下文（只读，不入事务）
	m, err := h.store.GetBizFlowMap(ctx, bizFlowID)
	if err != nil {
		return err
	}
	tf, err := h.store.GetTraceFlow(ctx, bizFlowID)
	if err != nil {
		return err
	}
	if tf.BizStep != engine.StepDone {
		return nil // 非 done 状态跳过
	}
	t, err := h.store.GetTenant(ctx, m.TenantID)
	if err != nil {
		return err
	}
	// 写侧：单事务内完成「幂等守卫 + 累计 + 留痕」
	return h.store.InTx(ctx, func(tx statTxStore) error {
		cnt, err := tx.CountStatMarks(ctx, bizFlowID)
		if err != nil {
			return err
		}
		if cnt > 0 {
			return nil // 幂等：本 biz_flow_id 已计入统计
		}
		statDate := statDateUTC(time.Now())
		ss, err := tx.GetDailyAmount(ctx, m.TenantID, statDate)
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		if errors.Is(err, gorm.ErrRecordNotFound) {
			ss = &model.StatSummaryTenant{
				TenantID:            m.TenantID,
				MergeParentTenantID: t.MergeParentTenantID, // 冗余用于商场汇总
				StatDate:            statDate,
				StatType:            statTypeDailyAmount,
				StatValue:           tf.Amount,
			}
			if err := tx.CreateDailyAmount(ctx, ss); err != nil {
				return err
			}
		} else if err := tx.AddDailyAmount(ctx, ss.SummaryID, tf.Amount); err != nil {
			return err
		}
		content, _ := json.Marshal(map[string]any{
			"tenant_id":  m.TenantID,
			"amount":     tf.Amount.String(),
			"stat_date":  statDate.Format("2006-01-02"),
			"stat_type":  statTypeDailyAmount,
			"summary_id": ss.SummaryID,
		})
		return tx.WriteStatMark(ctx, &model.WorkOrder{
			BizFlowID: bizFlowID,
			DeviceID:  m.DeviceID,
			OrderType: orderTypeStat,
			Status:    "done", // 非待办工单，仅是累计留痕；不用 open，避免污染待办工单视图
			Content:   string(content),
		})
	})
}

// statDateUTC 「当日」口径——**UTC 自然日**（A4，2026-10-22 用户拍板：UTC）。
//
// 背景：time.Truncate 按「自零时刻起的整倍数」截断，24h 的倍数恰为 UTC 零点。
// 本仓运行在 Asia/Shanghai（UTC+8）时，本地 00:00–08:00 完成的交易会落入
// **前一个 UTC 日**——这是拍板接受的口径，不是缺陷：见证链与对账以 UTC 为
// 唯一时间基准，统计日与之一致可避免跨时区对账歧义。
//
// 显式 .UTC() 是声明而非行为变化（Truncate(24h) 本就在 UTC 边界上）：
// 防止后续协作者误改为「本地零点」而不知已拍板。改动口径需重新拍板。
func statDateUTC(now time.Time) time.Time {
	return now.UTC().Truncate(24 * time.Hour)
}

// statStoreGORM 基于 gorm 的 statStore 生产实现（只做转发，不含业务判断）
type statStoreGORM struct {
	db       *gorm.DB
	mapRepo  *BizFlowMapRepo
	flowRepo *TraceFlowRepo
}

func newStatStoreGORM(db *gorm.DB, mapRepo *BizFlowMapRepo, flowRepo *TraceFlowRepo) *statStoreGORM {
	return &statStoreGORM{db: db, mapRepo: mapRepo, flowRepo: flowRepo}
}

var _ statStore = (*statStoreGORM)(nil)

func (s *statStoreGORM) GetBizFlowMap(ctx context.Context, bizFlowID string) (*model.BizFlowMap, error) {
	return s.mapRepo.GetByBizFlowID(ctx, bizFlowID)
}

func (s *statStoreGORM) GetTraceFlow(ctx context.Context, bizFlowID string) (*model.TraceFlow, error) {
	return s.flowRepo.GetByBizFlowID(ctx, bizFlowID)
}

func (s *statStoreGORM) GetTenant(ctx context.Context, tenantID int64) (*model.Tenant, error) {
	var t model.Tenant
	if err := s.db.WithContext(ctx).Where("tenant_id = ?", tenantID).First(&t).Error; err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *statStoreGORM) InTx(ctx context.Context, fn func(tx statTxStore) error) error {
	return s.db.WithContext(ctx).Transaction(func(txDB *gorm.DB) error {
		return fn(&statTxStoreGORM{db: txDB})
	})
}

// statTxStoreGORM 事务作用域转发：所有语句走同一事务句柄
type statTxStoreGORM struct{ db *gorm.DB }

var _ statTxStore = (*statTxStoreGORM)(nil)

func (s *statTxStoreGORM) CountStatMarks(ctx context.Context, bizFlowID string) (int64, error) {
	var cnt int64
	err := s.db.WithContext(ctx).Model(&model.WorkOrder{}).
		Where("biz_flow_id = ? AND order_type = ?", bizFlowID, orderTypeStat).
		Count(&cnt).Error
	return cnt, err
}

func (s *statTxStoreGORM) GetDailyAmount(ctx context.Context, tenantID int64, statDate time.Time) (*model.StatSummaryTenant, error) {
	var ss model.StatSummaryTenant
	err := s.db.WithContext(ctx).
		Where("tenant_id = ? AND stat_date = ? AND stat_type = ?", tenantID, statDate, statTypeDailyAmount).
		First(&ss).Error
	if err != nil {
		return nil, err
	}
	return &ss, nil
}

func (s *statTxStoreGORM) CreateDailyAmount(ctx context.Context, ss *model.StatSummaryTenant) error {
	return s.db.WithContext(ctx).Create(ss).Error
}

func (s *statTxStoreGORM) AddDailyAmount(ctx context.Context, summaryID int64, delta decimal.Decimal) error {
	return s.db.WithContext(ctx).Model(&model.StatSummaryTenant{}).
		Where("summary_id = ?", summaryID).
		Update("stat_value", gorm.Expr("stat_value + ?", delta)).Error
}

func (s *statTxStoreGORM) WriteStatMark(ctx context.Context, wo *model.WorkOrder) error {
	return s.db.WithContext(ctx).Create(wo).Error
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
