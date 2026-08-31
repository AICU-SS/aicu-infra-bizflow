package service

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"

	"bizflow/internal/model"
)

// BizFlowMapRepo 交易快照 Repository
// 约束：只暴露 Create/Get/List，不暴露 Update/Delete（豆包定稿：应用层约束只读，不用触发器）
type BizFlowMapRepo struct {
	db *gorm.DB
}

func NewBizFlowMapRepo(db *gorm.DB) *BizFlowMapRepo { return &BizFlowMapRepo{db: db} }

func (r *BizFlowMapRepo) Create(ctx context.Context, m *model.BizFlowMap) error {
	return r.db.WithContext(ctx).Create(m).Error
}

func (r *BizFlowMapRepo) GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.BizFlowMap, error) {
	var m model.BizFlowMap
	err := r.db.WithContext(ctx).Where("biz_flow_id = ?", bizFlowID).First(&m).Error
	return &m, err
}

// GetByClientReq 设备级幂等查询：(client_req_id, device_id)
func (r *BizFlowMapRepo) GetByClientReq(ctx context.Context, clientReqID, deviceID string) (*model.BizFlowMap, error) {
	var m model.BizFlowMap
	err := r.db.WithContext(ctx).Where("client_req_id = ? AND device_id = ?", clientReqID, deviceID).First(&m).Error
	return &m, err
}

// ListByDevice 跨租户溯源（监管用，按设备聚合历史快照）
func (r *BizFlowMapRepo) ListByDevice(ctx context.Context, deviceID string) ([]model.BizFlowMap, error) {
	var ms []model.BizFlowMap
	err := r.db.WithContext(ctx).Where("device_id = ?", deviceID).Order("snapshot_time ASC").Find(&ms).Error
	return ms, err
}

// DeviceSecretRepo 设备密钥 Repository（MQTT 验签用）
type DeviceSecretRepo struct {
	db *gorm.DB
}

func NewDeviceSecretRepo(db *gorm.DB) *DeviceSecretRepo { return &DeviceSecretRepo{db: db} }

func (r *DeviceSecretRepo) Get(ctx context.Context, deviceID string) (*model.DeviceSecret, error) {
	var s model.DeviceSecret
	err := r.db.WithContext(ctx).Where("device_id = ? AND status = 'active'", deviceID).First(&s).Error
	return &s, err
}

// DeviceBindRepo 设备当前归属 + 过户日志 Repository
// 红线：每次更新 device_tenant_bind 必须同步写入 device_tenant_bind_log
type DeviceBindRepo struct {
	db *gorm.DB
}

func NewDeviceBindRepo(db *gorm.DB) *DeviceBindRepo { return &DeviceBindRepo{db: db} }

// UpdateBind 过户/换绑：在同一个事务里更新主表 + 写入过户日志 + 失效上一条日志
// 过户/换绑场景专用；初始化绑定走直接 Create 即可
func (r *DeviceBindRepo) UpdateBind(ctx context.Context, deviceID string, newTenantID int64, operator string) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var old model.DeviceTenantBind
		err := tx.Where("device_id = ?", deviceID).First(&old).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		now := time.Now()
		// 1. 失效旧日志（valid_to 填 now）
		if err := tx.Model(&model.DeviceTenantBindLog{}).
			Where("device_id = ? AND valid_to IS NULL", deviceID).
			Update("valid_to", now).Error; err != nil {
			return err
		}
		// 2. 插入新日志
		var oldTenantID *int64
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			oldTenantID = &old.TenantID
		}
		newLog := &model.DeviceTenantBindLog{
			DeviceID:    deviceID,
			OldTenantID: oldTenantID,
			NewTenantID: newTenantID,
			Operator:    operator,
			ValidFrom:   now,
			ValidTo:     nil,
		}
		if err := tx.Create(newLog).Error; err != nil {
			return err
		}
		// 3. upsert 主表
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return tx.Create(&model.DeviceTenantBind{DeviceID: deviceID, TenantID: newTenantID}).Error
		}
		return tx.Model(&old).Where("device_id = ?", deviceID).
			Updates(map[string]any{"tenant_id": newTenantID, "update_time": now}).Error
	})
}

// TraceFlowRepo 收银流水 Repository
type TraceFlowRepo struct {
	db *gorm.DB
}

func NewTraceFlowRepo(db *gorm.DB) *TraceFlowRepo { return &TraceFlowRepo{db: db} }

func (r *TraceFlowRepo) Create(ctx context.Context, t *model.TraceFlow) error {
	return r.db.WithContext(ctx).Create(t).Error
}

func (r *TraceFlowRepo) GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.TraceFlow, error) {
	var t model.TraceFlow
	err := r.db.WithContext(ctx).Where("biz_flow_id = ?", bizFlowID).First(&t).Error
	return &t, err
}

// UpdateStep 状态机推进（CAS：必须从期望步 expectStep 才能推进，防并发重复推进）
// RowsAffected=0 说明当前行 biz_step 已不等于 expectStep（被其他请求先推进），返回 ErrStepConflict。
func (r *TraceFlowRepo) UpdateStep(ctx context.Context, flowID int64, expectStep, step int, status string) error {
	res := r.db.WithContext(ctx).Model(&model.TraceFlow{}).
		Where("flow_id = ? AND biz_step = ?", flowID, expectStep).
		Updates(map[string]any{"biz_step": step, "status": status, "update_time": gorm.Expr("NOW()")})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return ErrStepConflict
	}
	return nil
}
