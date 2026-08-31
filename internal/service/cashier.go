package service

import (
	"context"
	"errors"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/id"
	"bizflow/internal/model"
)

// CashierEngineImpl 收银引擎实现
type CashierEngineImpl struct {
	db           *gorm.DB
	sf           *id.Snowflake
	sm           *StateMachineImpl
	mapRepo      *BizFlowMapRepo
	flowRepo     *TraceFlowRepo
	tenantRouter engine.TenantRouter
	hookChain    engine.HookChain
}

func NewCashierEngine(
	db *gorm.DB, sf *id.Snowflake, sm *StateMachineImpl,
	tr engine.TenantRouter, hc engine.HookChain,
) *CashierEngineImpl {
	return &CashierEngineImpl{
		db: db, sf: sf, sm: sm,
		mapRepo:      NewBizFlowMapRepo(db),
		flowRepo:     NewTraceFlowRepo(db),
		tenantRouter: tr,
		hookChain:    hc,
	}
}

var _ engine.CashierEngine = (*CashierEngineImpl)(nil)

// InitFlow 初始化业务流：幂等 → 生成 biz_flow_id → 取当前归属 → 事务写 trace_flow + biz_flow_map
func (e *CashierEngineImpl) InitFlow(ctx context.Context, req engine.InitFlowReq) (string, error) {
	// 幂等：(client_req_id, device_id) 命中直接返回
	if existing, err := e.mapRepo.GetByClientReq(ctx, req.ClientReqID, req.DeviceID); err == nil {
		return existing.BizFlowID, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return "", err
	}

	bizFlowID := e.sf.BizFlowID()
	// 新交易路由：取设备当前归属（device_tenant_bind），TenantRouter 内部校验 merge_status 已合并拦截
	tenantID, err := e.tenantRouter.CurrentTenantByDevice(ctx, req.DeviceID)
	if err != nil {
		return "", err
	}

	err = e.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		tf := &model.TraceFlow{
			BizFlowID: bizFlowID,
			DeviceID:  req.DeviceID,
			Amount:    decimal.NewFromInt(req.Amount).Div(decimal.NewFromInt(100)), // 分 → 元
			PayType:   req.PayType,
			Status:    "pending",
			BizStep:   engine.StepPending,
			Operator:  req.Operator,
		}
		if err := tx.Create(tf).Error; err != nil {
			return err
		}
		m := &model.BizFlowMap{
			BizFlowID:    bizFlowID,
			TenantID:     tenantID,
			DeviceID:     req.DeviceID,
			TraceFlowID:  tf.FlowID,
			ClientReqID:  req.ClientReqID,
			SnapshotTime: time.Now(),
		}
		return tx.Create(m).Error
	})
	if err != nil {
		return "", err
	}
	return bizFlowID, nil
}

// AdvanceStep 状态机推进（防乱序）
func (e *CashierEngineImpl) AdvanceStep(ctx context.Context, bizFlowID string, toStep int) error {
	tf, err := e.flowRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	if !e.sm.CanTransition(tf.BizStep, toStep) {
		return errors.New("invalid step transition")
	}
	return e.flowRepo.UpdateStep(ctx, tf.FlowID, stepToStatus(toStep), toStep)
}

// Complete 主库落库完成 + 异步触发 HookChain（不阻塞主流程）
func (e *CashierEngineImpl) Complete(ctx context.Context, bizFlowID string) error {
	if err := e.AdvanceStep(ctx, bizFlowID, engine.StepDone); err != nil {
		return err
	}
	if e.hookChain != nil {
		go func() {
			_ = e.hookChain.Run(context.Background(), bizFlowID) // 异步，异常由 hook 内部落 work_order
		}()
	}
	return nil
}

func stepToStatus(step int) string {
	switch step {
	case engine.StepPending:
		return "pending"
	case engine.StepPaid:
		return "paid"
	case engine.StepDone:
		return "done"
	case engine.StepAbnormal:
		return "abnormal"
	}
	return "unknown"
}

// bizFlowIDGen 用于测试的 biz_flow_id 生成器接口（同包内可替换）
type bizFlowIDGen interface {
	BizFlowID() string
}

// mapRepoForTest 抽象 map repo（便于单测 mock）
type mapRepoForTest interface {
	Create(ctx context.Context, m *model.BizFlowMap) error
	GetByClientReq(ctx context.Context, clientReqID, deviceID string) (*model.BizFlowMap, error)
}

// flowRepoForTest 抽象 trace flow repo
type flowRepoForTest interface {
	Create(ctx context.Context, t *model.TraceFlow) error
	GetByBizFlowID(ctx context.Context, bizFlowID string) (*model.TraceFlow, error)
}

// initFlowInner 与 InitFlow 等价但可注入依赖，专供同包单元测试复用
func (e *CashierEngineImpl) initFlowInner(
	ctx context.Context,
	req engine.InitFlowReq,
	maps mapRepoForTest,
	flows flowRepoForTest,
	router engine.TenantRouter,
	gen bizFlowIDGen,
) (string, error) {
	if existing, err := maps.GetByClientReq(ctx, req.ClientReqID, req.DeviceID); err == nil {
		return existing.BizFlowID, nil
	} else if !errors.Is(err, gorm.ErrRecordNotFound) {
		return "", err
	}
	bizFlowID := gen.BizFlowID()
	tenantID, err := router.CurrentTenantByDevice(ctx, req.DeviceID)
	if err != nil {
		return "", err
	}
	tf := &model.TraceFlow{
		BizFlowID: bizFlowID,
		DeviceID:  req.DeviceID,
		Amount:    decimal.NewFromInt(req.Amount).Div(decimal.NewFromInt(100)),
		PayType:   req.PayType,
		Status:    "pending",
		BizStep:   engine.StepPending,
		Operator:  req.Operator,
	}
	if err := flows.Create(ctx, tf); err != nil {
		return "", err
	}
	m := &model.BizFlowMap{
		BizFlowID:    bizFlowID,
		TenantID:     tenantID,
		DeviceID:     req.DeviceID,
		TraceFlowID:  tf.FlowID,
		ClientReqID:  req.ClientReqID,
		SnapshotTime: time.Now(),
	}
	if err := maps.Create(ctx, m); err != nil {
		return "", err
	}
	return bizFlowID, nil
}
