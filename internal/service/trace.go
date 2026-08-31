package service

import (
	"context"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"

	"bizflow/internal/model"
)

// TraceService 监管溯源 service（supervisor 专用，跨租户只读）
// 约束：仅 supervisor 角色调用，handler 层 RequireRole 已做第一道拦截
// 红线：所有查询走 biz_flow_map 快照，不查 device_tenant_bind 实时归属（豆包定稿）
type TraceService struct {
	db       *gorm.DB
	mapRepo  *BizFlowMapRepo
	flowRepo *TraceFlowRepo
}

func NewTraceService(db *gorm.DB) *TraceService {
	return &TraceService{
		db:       db,
		mapRepo:  NewBizFlowMapRepo(db),
		flowRepo: NewTraceFlowRepo(db),
	}
}

// LifecycleEntry 设备生命周期单条记录（biz_flow_map 快照 + trace_flow 流水聚合）
type LifecycleEntry struct {
	BizFlowID    string          `json:"biz_flow_id"`
	TenantID     int64           `json:"tenant_id"`
	DeviceID     string          `json:"device_id"`
	Amount       decimal.Decimal `json:"amount"`
	PayType      string          `json:"pay_type"`
	Status       string          `json:"status"`
	BizStep      int             `json:"biz_step"`
	Operator     string          `json:"operator"`
	SnapshotTime time.Time       `json:"snapshot_time"`
	CompleteTime *time.Time      `json:"complete_time"`
	CreateTime   time.Time       `json:"create_time"`
}

// DeviceLifecycle 设备全生命周期溯源（supervisor 跨租户，按 biz_flow_map 快照聚合）
// 红线：走 biz_flow_map WHERE device_id=? 跨租户聚合历史，禁止走 trace_flow 裸查
func (s *TraceService) DeviceLifecycle(ctx context.Context, deviceID string) ([]LifecycleEntry, error) {
	snaps, err := s.mapRepo.ListByDevice(ctx, deviceID)
	if err != nil {
		return nil, err
	}
	if len(snaps) == 0 {
		return []LifecycleEntry{}, nil
	}
	bizFlowIDs := make([]string, 0, len(snaps))
	for _, s := range snaps {
		bizFlowIDs = append(bizFlowIDs, s.BizFlowID)
	}
	var flows []model.TraceFlow
	if err := s.db.WithContext(ctx).Where("biz_flow_id IN ?", bizFlowIDs).Find(&flows).Error; err != nil {
		return nil, err
	}
	flowMap := make(map[string]model.TraceFlow, len(flows))
	for _, f := range flows {
		flowMap[f.BizFlowID] = f
	}
	result := make([]LifecycleEntry, 0, len(snaps))
	for _, s := range snaps {
		f := flowMap[s.BizFlowID]
		result = append(result, LifecycleEntry{
			BizFlowID:    s.BizFlowID,
			TenantID:     s.TenantID,
			DeviceID:     s.DeviceID,
			Amount:       f.Amount,
			PayType:      f.PayType,
			Status:       f.Status,
			BizStep:      f.BizStep,
			Operator:     f.Operator,
			SnapshotTime: s.SnapshotTime,
			CompleteTime: f.CompleteTime,
			CreateTime:   f.CreateTime,
		})
	}
	return result, nil
}
