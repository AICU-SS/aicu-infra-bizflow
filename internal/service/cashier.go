package service

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"bizflow/internal/engine"
	"bizflow/internal/id"
	"bizflow/internal/model"
)

// errClientReqConflict 事务内部回滚信号：并发重复请求命中唯一索引时使用。
// 不是对外业务错误，仅用于 InitFlow 事务内控制流，外部用 errors.Is 识别后转幂等查询兜底。
var errClientReqConflict = errors.New("client_req_id already exists (concurrent retry)")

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
		// P1-1 幂等原子化：依赖 idx_biz_flow_map_client 唯一索引做并发兜底。
		// 先查后插的非原子窗口（两个并发请求都查不到）由 ON CONFLICT DO NOTHING 兜住：
		// 后到者 RowsAffected=0 → 回滚本次 trace_flow，转外层幂等查询返回既有记录。
		res := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "client_req_id"}, {Name: "device_id"}},
			DoNothing: true,
		}).Create(m)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return errClientReqConflict
		}
		return nil
	})
	if errors.Is(err, errClientReqConflict) {
		// 并发下另一请求已落库：查回既有记录，返回同一个 biz_flow_id（幂等语义）
		if existing, e2 := e.mapRepo.GetByClientReq(ctx, req.ClientReqID, req.DeviceID); e2 == nil {
			return existing.BizFlowID, nil
		}
		return "", err
	}
	if err != nil {
		return "", err
	}
	return bizFlowID, nil
}

// AdvanceStep 状态机推进（防乱序 + CAS 防并发重复推进）
//
// 幂等（T12 修复）：目标步已达成时视为成功空操作。MQTT 是 at-least-once 投递，
// 设备重投 / 报文迟到是常态；此类良性重复必须与真实乱序区分开——否则每笔重投
// 都会落一条 step_*_fail 异常工单，把噪音混进真正的异常队列、掩盖真问题。
// 判定：当前步 == 目标步，或当前步已沿正常路径越过目标步（已 Done 又收到 Paid）。
// Abnormal(9) 脱离正常路径，不参与豁免——异常流上再收到 confirm 仍然报错。
func (e *CashierEngineImpl) AdvanceStep(ctx context.Context, bizFlowID string, toStep int) error {
	tf, err := e.flowRepo.GetByBizFlowID(ctx, bizFlowID)
	if err != nil {
		return err
	}
	if alreadyReached(tf.BizStep, toStep) {
		return nil // 幂等空操作：不重复推进、不落异常工单
	}
	if !e.sm.CanTransition(tf.BizStep, toStep) {
		return errors.New("invalid step transition")
	}
	return e.flowRepo.UpdateStep(ctx, tf.FlowID, tf.BizStep, toStep, stepToStatus(toStep))
}

// alreadyReached 判断目标步是否已达成（幂等空操作条件）。
// 正常路径为 Pending(1) → Paid(2) → Done(3)；Abnormal(9) 不在此序列上。
func alreadyReached(current, target int) bool {
	if current == target {
		return true
	}
	return current == engine.StepDone &&
		target != engine.StepAbnormal && target < engine.StepDone
}

// Complete 主库落库完成 + 异步触发 HookChain（不阻塞主流程）
func (e *CashierEngineImpl) Complete(ctx context.Context, bizFlowID string) error {
	if err := e.AdvanceStep(ctx, bizFlowID, engine.StepDone); err != nil {
		return err
	}
	if e.hookChain != nil {
		go func() {
			// P1-3 修复：goroutine 必须 recover，任何 hook panic 都不能崩掉整个服务
			defer func() {
				if r := recover(); r != nil {
					e.writeHookPanicWO(bizFlowID, r)
				}
			}()
			_ = e.hookChain.Run(context.Background(), bizFlowID) // 异常由 hook 内部落 work_order
		}()
	}
	return nil
}

// writeHookPanicWO 钩子链 panic 兜底：落 work_order 留痕，服务不退出
func (e *CashierEngineImpl) writeHookPanicWO(bizFlowID string, r any) {
	if e.db == nil {
		return // 测试场景/DB 不可用时降级：不落库，不 panic
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wo := &model.WorkOrder{
		BizFlowID: bizFlowID,
		OrderType: "hook_panic",
		Status:    "open",
		Content:   fmt.Sprintf("hook chain panic: %v", r),
	}
	_ = e.db.WithContext(ctx).Create(wo).Error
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
