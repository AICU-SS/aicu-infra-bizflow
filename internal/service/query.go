package service

import (
	"context"
	"errors"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"
)

// QueryService 业务查询 service（merchant / mall_admin / legacy_readonly 通用）
// 红线（豆包定稿）：
//   - 所有查询必须 JOIN biz_flow_map 按租户集合过滤，禁止 GORM scope 自动过滤
//   - 禁止裸查 trace_flow；基础表查询必须经 biz_flow_map 快照校验租户可见性
//   - mall_admin 对子租户强制只读：本 service 仅暴露查询方法，无写入入口
//   - legacy_readonly 查询强制 JOIN biz_flow_map，只能读取历史交易快照
//
// 行级二次校验：tenantSet 由 handler 从中间件真值传入，不信任前端 tenantID
type QueryService struct {
	db *gorm.DB
}

func NewQueryService(db *gorm.DB) *QueryService { return &QueryService{db: db} }

// TransactionView 交易视图（trace_flow JOIN biz_flow_map 聚合）
type TransactionView struct {
	FlowID       int64           `gorm:"column:flow_id" json:"flow_id"`
	BizFlowID    string          `gorm:"column:biz_flow_id" json:"biz_flow_id"`
	DeviceID     string          `gorm:"column:device_id" json:"device_id"`
	Amount       decimal.Decimal `gorm:"column:amount" json:"amount"`
	PayType      string          `gorm:"column:pay_type" json:"pay_type"`
	Status       string          `gorm:"column:status" json:"status"`
	BizStep      int             `gorm:"column:biz_step" json:"biz_step"`
	Operator     string          `gorm:"column:operator" json:"operator"`
	CompleteTime *time.Time      `gorm:"column:complete_time" json:"complete_time"`
	CreateTime   time.Time       `gorm:"column:create_time" json:"create_time"`
	TenantID     int64           `gorm:"column:tenant_id" json:"tenant_id"`
	SnapshotTime time.Time       `gorm:"column:snapshot_time" json:"snapshot_time"`
}

// ListByTenant 列出指定租户的交易
// 强制 JOIN biz_flow_map 做租户过滤，禁止裸查 trace_flow
// 行级二次校验：tenantID 必须在 tenantSet 内（真值由 handler 从中间件注入）
func (s *QueryService) ListByTenant(ctx context.Context, tenantSet []int64, tenantID int64, limit, offset int) ([]TransactionView, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	if !containsTenant(tenantSet, tenantID) {
		return nil, 0, errors.New("tenant not in user accessible set")
	}
	var rows []TransactionView
	err := s.db.WithContext(ctx).Table("trace_flow t").
		Select("t.flow_id, t.biz_flow_id, t.device_id, t.amount, t.pay_type, t.status, t.biz_step, t.operator, t.complete_time, t.create_time, m.tenant_id, m.snapshot_time").
		Joins("JOIN biz_flow_map m ON m.biz_flow_id = t.biz_flow_id").
		Where("m.tenant_id = ?", tenantID).
		Order("m.snapshot_time DESC").
		Limit(limit).Offset(offset).
		Scan(&rows).Error
	if err != nil {
		return nil, 0, err
	}
	var total int64
	if err := s.db.WithContext(ctx).Table("biz_flow_map").
		Where("tenant_id = ?", tenantID).Count(&total).Error; err != nil {
		return nil, 0, err
	}
	return rows, total, nil
}

// GetByBizFlowID 单笔交易详情（强制 JOIN biz_flow_map 校验租户可见性）
// tenantSet 真值由 handler 从中间件注入；tenant_id IN tenantSet 做行级过滤
func (s *QueryService) GetByBizFlowID(ctx context.Context, tenantSet []int64, bizFlowID string) (*TransactionView, error) {
	if len(tenantSet) == 0 {
		return nil, errors.New("no tenant in context")
	}
	var row TransactionView
	err := s.db.WithContext(ctx).Table("trace_flow t").
		Select("t.flow_id, t.biz_flow_id, t.device_id, t.amount, t.pay_type, t.status, t.biz_step, t.operator, t.complete_time, t.create_time, m.tenant_id, m.snapshot_time").
		Joins("JOIN biz_flow_map m ON m.biz_flow_id = t.biz_flow_id").
		Where("t.biz_flow_id = ? AND m.tenant_id IN ?", bizFlowID, tenantSet).
		Limit(1).Scan(&row).Error
	if err != nil {
		return nil, err
	}
	if row.BizFlowID == "" {
		return nil, gorm.ErrRecordNotFound
	}
	return &row, nil
}

func containsTenant(set []int64, id int64) bool {
	for _, x := range set {
		if x == id {
			return true
		}
	}
	return false
}
