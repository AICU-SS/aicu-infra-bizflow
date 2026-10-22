package service

import (
	"context"
	"errors"
	"testing"

	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/model"
)

// ---- Mock 依赖（纯内存） ----

type mockBizFlowMapRepo struct {
	byClientReq map[string]*model.BizFlowMap // key=client_req_id+"+"+device_id
	byBizFlow   map[string]*model.BizFlowMap
	createCount int
}

func newMockBizFlowMapRepo() *mockBizFlowMapRepo {
	return &mockBizFlowMapRepo{
		byClientReq: make(map[string]*model.BizFlowMap),
		byBizFlow:   make(map[string]*model.BizFlowMap),
	}
}

func (m *mockBizFlowMapRepo) Create(_ context.Context, mm *model.BizFlowMap) error {
	m.byClientReq[mm.ClientReqID+"|"+mm.DeviceID] = mm
	m.byBizFlow[mm.BizFlowID] = mm
	m.createCount++
	return nil
}

func (m *mockBizFlowMapRepo) GetByClientReq(_ context.Context, cr, dev string) (*model.BizFlowMap, error) {
	v, ok := m.byClientReq[cr+"|"+dev]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return v, nil
}

func (m *mockBizFlowMapRepo) GetByBizFlowID(_ context.Context, bid string) (*model.BizFlowMap, error) {
	v, ok := m.byBizFlow[bid]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return v, nil
}

type mockFlowRepo struct {
	byBiz map[string]*model.TraceFlow
	steps []stepUpdate
}

type stepUpdate struct {
	flowID int64
	step   int
	status string
}

func newMockFlowRepo() *mockFlowRepo {
	return &mockFlowRepo{byBiz: make(map[string]*model.TraceFlow)}
}

func (m *mockFlowRepo) Create(_ context.Context, t *model.TraceFlow) error {
	t.FlowID = int64(len(m.byBiz) + 1)
	m.byBiz[t.BizFlowID] = t
	return nil
}

func (m *mockFlowRepo) GetByBizFlowID(_ context.Context, bid string) (*model.TraceFlow, error) {
	v, ok := m.byBiz[bid]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	return v, nil
}

func (m *mockFlowRepo) UpdateStep(_ context.Context, flowID int64, expectStep, step int, status string) error {
	for _, t := range m.byBiz {
		if t.FlowID == flowID {
			if t.BizStep != expectStep {
				return ErrStepConflict
			}
			m.steps = append(m.steps, stepUpdate{flowID: flowID, step: step, status: status})
			t.BizStep = step
			t.Status = status
			return nil
		}
	}
	return nil
}

type mockTenantRouter struct{ merged map[string]bool }

func (r *mockTenantRouter) CurrentTenantByDevice(_ context.Context, dev string) (int64, error) {
	if r.merged[dev] {
		return 4, errors.New("tenant 4 merged, new transaction forbidden")
	}
	if dev == "" {
		return 0, errors.New("device  not bound to any tenant")
	}
	switch dev {
	case "DEV_MALL_001":
		return 2, nil
	case "DEV_SHOP_002":
		return 3, nil
	}
	return 0, errors.New("device  not bound to any tenant")
}

// ---- TestStateMachine 状态流转 ----
func TestStateMachine(t *testing.T) {
	sm := NewStateMachine()

	// Pending → Paid → Done（正常路径）
	if !sm.CanTransition(engine.StepPending, engine.StepPaid) {
		t.Fatal("Pending→Paid should be allowed")
	}
	if !sm.CanTransition(engine.StepPaid, engine.StepDone) {
		t.Fatal("Paid→Done should be allowed")
	}
	// 乱序：Pending→Done 禁止
	if sm.CanTransition(engine.StepPending, engine.StepDone) {
		t.Fatal("Pending→Done should be rejected")
	}
	// 任意状态可跳 Abnormal
	if !sm.CanTransition(engine.StepPending, engine.StepAbnormal) ||
		!sm.CanTransition(engine.StepPaid, engine.StepAbnormal) ||
		!sm.CanTransition(engine.StepDone, engine.StepAbnormal) {
		t.Fatal("Any step→Abnormal should be allowed")
	}
}

// ---- TestCashier_Idempotent 幂等 ----
func TestCashier_Idempotent(t *testing.T) {
	// 轻量集成模拟：使用内存实现 BizFlowMapRepo、TraceFlowRepo、TenantRouter
	maps := newMockBizFlowMapRepo()
	flows := newMockFlowRepo()

	first, err := (&CashierEngineImpl{}).initFlowInner(
		context.Background(),
		engine.InitFlowReq{ClientReqID: "cr1", DeviceID: "DEV_MALL_001", Amount: 1000, PayType: "wechat", Operator: "op"},
		maps, flows, &mockTenantRouter{},
		fakeIDGenerator("BF202608271"),
	)
	if err != nil {
		t.Fatalf("first init err: %v", err)
	}
	if first != "BF202608271" {
		t.Fatalf("want BF202608271, got %s", first)
	}
	if maps.createCount != 1 {
		t.Fatalf("want 1 create, got %d", maps.createCount)
	}

	second, err := (&CashierEngineImpl{}).initFlowInner(
		context.Background(),
		engine.InitFlowReq{ClientReqID: "cr1", DeviceID: "DEV_MALL_001", Amount: 1000, PayType: "wechat", Operator: "op"},
		maps, flows, &mockTenantRouter{},
		fakeIDGenerator("BF202608272"),
	)
	if err != nil {
		t.Fatalf("second init err: %v", err)
	}
	if second != first {
		t.Fatalf("idempotent: want %s, got %s", first, second)
	}
	if maps.createCount != 1 {
		t.Fatalf("after idempotent retry, create count should stay 1, got %d", maps.createCount)
	}
}

// ---- TestCashier_MergedTenantBlocked 合并租户拦截 ----
func TestCashier_MergedTenantBlocked(t *testing.T) {
	maps := newMockBizFlowMapRepo()
	flows := newMockFlowRepo()
	router := &mockTenantRouter{merged: map[string]bool{"DEV_LEGACY": true}}
	_, err := (&CashierEngineImpl{}).initFlowInner(
		context.Background(),
		engine.InitFlowReq{ClientReqID: "cr2", DeviceID: "DEV_LEGACY", Amount: 100, PayType: "cash"},
		maps, flows, router,
		fakeIDGenerator("BF202608273"),
	)
	if err == nil {
		t.Fatal("merged tenant should be blocked")
	}
	if maps.createCount != 0 {
		t.Fatalf("should not create biz_flow_map when merged blocked, got %d", maps.createCount)
	}
}

// ---- TestHookChain_ExceptionNotBreak ----
type stubHook struct {
	name      string
	returnErr error
	ran       *bool
}

func (h *stubHook) AfterComplete(_ context.Context, _ string) error {
	*h.ran = true
	return h.returnErr
}

func TestHookChain_ExceptionNotBreak(t *testing.T) {
	// 构造一个会报错的 hook 和一个正常 hook；异常不应打断后续 hook
	hook1 := &stubHook{name: "h1", returnErr: errors.New("boom"), ran: new(bool)}
	hook2 := &stubHook{name: "h2", returnErr: nil, ran: new(bool)}

	db := (*gorm.DB)(nil) // 异常分支写 work_order 失败无所谓，测主链不被打断
	hc := NewHookChain(db)
	hc.Register(hook1)
	hc.Register(hook2)

	_ = hc.Run(context.Background(), "BF-TEST")

	if !*hook1.ran || !*hook2.ran {
		t.Fatalf("both hooks should run; h1 ran=%v h2 ran=%v", *hook1.ran, *hook2.ran)
	}
}

// ---- TestQueryService_TenantIsolation 租户行级隔离（纯逻辑） ----
func TestQueryService_TenantIsolation(t *testing.T) {
	qs := &QueryService{} // 空指针 DB 也没关系，下面的 containsTenant 是纯函数

	// tenantSet 仅包含 2,3；要求访问 tenant 2：OK
	if !containsTenant([]int64{2, 3}, 2) {
		t.Fatal("containsTenant(2,3) should include 2")
	}
	// 访问 tenant 4：越权
	if containsTenant([]int64{2, 3}, 4) {
		t.Fatal("tenant 4 should be blocked")
	}
	// 空 tenantSet：全部拒绝
	if containsTenant(nil, 1) {
		t.Fatal("empty tenantSet should reject all")
	}
	_ = qs // 保留引用防止 unused
}

// ---- 辅助：CashierEngineImpl.initFlowInner 抽取（对外部不可见，这里提供同包测试钩子） ----
// 真实 CashierEngineImpl.InitFlow 实现使用同包内部变量，因此我们在 cashier.go 新增辅助方法

// ---- 辅助：fake ID generator ----
type fakeIDGenerator string

func (f fakeIDGenerator) BizFlowID() string { return string(f) }

// ---- TestAlreadyReached 幂等空操作判定（T12 修复） ----
// MQTT 是 at-least-once 投递，设备重投 confirm 是常态。此类良性重复必须是成功
// 空操作，而不是 "invalid step transition" + 一条 step_paid_fail 异常工单——
// 否则良性重复会混进真正的异常队列、掩盖真问题。但豁免不能扩大到真实乱序。
func TestAlreadyReached(t *testing.T) {
	cases := []struct {
		name    string
		current int
		target  int
		want    bool
	}{
		{"同一步重复推进", engine.StepPaid, engine.StepPaid, true},
		{"已 Done 重复 Complete", engine.StepDone, engine.StepDone, true},
		{"已 Done 收到迟到 Paid 报文", engine.StepDone, engine.StepPaid, true},
		{"Pending 推进到 Paid（首次）", engine.StepPending, engine.StepPaid, false},
		{"Paid 推进到 Done（首次）", engine.StepPaid, engine.StepDone, false},
		{"Pending 直接跳 Done（真实乱序）", engine.StepPending, engine.StepDone, false},
		{"Done 回退 Paid 之外的 Paid→Pending", engine.StepPaid, engine.StepPending, false},
		{"Abnormal 流收到 Paid（不豁免）", engine.StepAbnormal, engine.StepPaid, false},
		{"Abnormal 流收到 Done（不豁免）", engine.StepAbnormal, engine.StepDone, false},
		{"Abnormal 重复登记 Abnormal（幂等，同 T10 R4）", engine.StepAbnormal, engine.StepAbnormal, true},
	}
	for _, tc := range cases {
		if got := alreadyReached(tc.current, tc.target); got != tc.want {
			t.Errorf("%s: alreadyReached(%d,%d)=%v, want %v",
				tc.name, tc.current, tc.target, got, tc.want)
		}
	}
}
