package service

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/shopspring/decimal"
	"gorm.io/gorm"

	"bizflow/internal/engine"
	"bizflow/internal/model"
)

// ---------- 内存 fake（statStore + statTxStore 同体，B1 单测用） ----------

// fakeStatStore 用内存态模拟统计存储。
// 事务语义：InTx 内先快照，fn 返回错误即回滚——与 PG 事务对齐，
// 用于验证「查留痕 → 累加 → 写留痕」的原子性（无半应用状态）。
type fakeStatStore struct {
	maps    map[string]*model.BizFlowMap
	flows   map[string]*model.TraceFlow
	tenants map[int64]*model.Tenant

	summaries map[string]model.StatSummaryTenant // key: tenantID|statDate(UTC)|statType
	marks     []model.WorkOrder

	nextSummaryID int64
	txCount       int

	// failOn 故障注入：方法名 -> 该次调用返回的错误
	failOn map[string]error
}

func newFakeStatStore() *fakeStatStore {
	return &fakeStatStore{
		maps:      map[string]*model.BizFlowMap{},
		flows:     map[string]*model.TraceFlow{},
		tenants:   map[int64]*model.Tenant{},
		summaries: map[string]model.StatSummaryTenant{},
		failOn:    map[string]error{},
	}
}

func (f *fakeStatStore) seedTenant(tenantID int64, mergeParent *int64) {
	f.tenants[tenantID] = &model.Tenant{
		TenantID:            tenantID,
		TenantType:          "mall_self",
		MergeParentTenantID: mergeParent,
	}
}

func (f *fakeStatStore) seedFlow(bizFlowID, deviceID string, tenantID int64, amount string, step int) {
	f.maps[bizFlowID] = &model.BizFlowMap{
		BizFlowID: bizFlowID,
		TenantID:  tenantID,
		DeviceID:  deviceID,
	}
	f.flows[bizFlowID] = &model.TraceFlow{
		BizFlowID: bizFlowID,
		DeviceID:  deviceID,
		Amount:    decimal.RequireFromString(amount),
		BizStep:   step,
	}
}

func summaryKey(tenantID int64, statDate time.Time, statType string) string {
	return decimal.NewFromInt(tenantID).String() + "|" +
		statDate.UTC().Format("2006-01-02") + "|" + statType
}

// dailyAmountOf 返回该租户 daily_amount 统计合计（内存 fake 内只有一行/租户/日）
func (f *fakeStatStore) dailyAmountOf(tenantID int64, statDate time.Time) decimal.Decimal {
	ss, ok := f.summaries[summaryKey(tenantID, statDate, statTypeDailyAmount)]
	if !ok {
		return decimal.Zero
	}
	return ss.StatValue
}

func (f *fakeStatStore) countMarks(bizFlowID, orderType string) int {
	n := 0
	for _, m := range f.marks {
		if m.BizFlowID == bizFlowID && m.OrderType == orderType {
			n++
		}
	}
	return n
}

// ---------- statStore 读侧 ----------

func (f *fakeStatStore) GetBizFlowMap(_ context.Context, bizFlowID string) (*model.BizFlowMap, error) {
	if err := f.failOn["GetBizFlowMap"]; err != nil {
		return nil, err
	}
	if m, ok := f.maps[bizFlowID]; ok {
		c := *m
		return &c, nil
	}
	return nil, gorm.ErrRecordNotFound
}

func (f *fakeStatStore) GetTraceFlow(_ context.Context, bizFlowID string) (*model.TraceFlow, error) {
	if err := f.failOn["GetTraceFlow"]; err != nil {
		return nil, err
	}
	if tf, ok := f.flows[bizFlowID]; ok {
		c := *tf
		return &c, nil
	}
	return nil, gorm.ErrRecordNotFound
}

func (f *fakeStatStore) GetTenant(_ context.Context, tenantID int64) (*model.Tenant, error) {
	if err := f.failOn["GetTenant"]; err != nil {
		return nil, err
	}
	if t, ok := f.tenants[tenantID]; ok {
		c := *t
		return &c, nil
	}
	return nil, gorm.ErrRecordNotFound
}

// ---------- statStore 事务入口 ----------

type fakeStatSnapshot struct {
	summaries map[string]model.StatSummaryTenant
	marks     []model.WorkOrder
}

func (f *fakeStatStore) InTx(_ context.Context, fn func(tx statTxStore) error) error {
	f.txCount++
	snap := fakeStatSnapshot{
		summaries: make(map[string]model.StatSummaryTenant, len(f.summaries)),
		marks:     make([]model.WorkOrder, len(f.marks)),
	}
	for k, v := range f.summaries {
		snap.summaries[k] = v
	}
	copy(snap.marks, f.marks)

	if err := fn(f); err != nil {
		// 回滚写侧状态
		f.summaries = snap.summaries
		f.marks = snap.marks
		return err
	}
	return nil
}

// ---------- statTxStore 写侧 ----------

func (f *fakeStatStore) CountStatMarks(_ context.Context, bizFlowID string) (int64, error) {
	if err := f.failOn["CountStatMarks"]; err != nil {
		return 0, err
	}
	return int64(f.countMarks(bizFlowID, orderTypeStat)), nil
}

func (f *fakeStatStore) GetDailyAmount(_ context.Context, tenantID int64, statDate time.Time) (*model.StatSummaryTenant, error) {
	if err := f.failOn["GetDailyAmount"]; err != nil {
		return nil, err
	}
	ss, ok := f.summaries[summaryKey(tenantID, statDate, statTypeDailyAmount)]
	if !ok {
		return nil, gorm.ErrRecordNotFound
	}
	c := ss
	return &c, nil
}

func (f *fakeStatStore) CreateDailyAmount(_ context.Context, ss *model.StatSummaryTenant) error {
	if err := f.failOn["CreateDailyAmount"]; err != nil {
		return err
	}
	f.nextSummaryID++
	ss.SummaryID = f.nextSummaryID
	f.summaries[summaryKey(ss.TenantID, ss.StatDate, ss.StatType)] = *ss
	return nil
}

func (f *fakeStatStore) AddDailyAmount(_ context.Context, summaryID int64, delta decimal.Decimal) error {
	if err := f.failOn["AddDailyAmount"]; err != nil {
		return err
	}
	for k, ss := range f.summaries {
		if ss.SummaryID == summaryID {
			ss.StatValue = ss.StatValue.Add(delta)
			f.summaries[k] = ss
			return nil
		}
	}
	return gorm.ErrRecordNotFound
}

func (f *fakeStatStore) WriteStatMark(_ context.Context, wo *model.WorkOrder) error {
	if err := f.failOn["WriteStatMark"]; err != nil {
		return err
	}
	f.marks = append(f.marks, *wo)
	return nil
}

// ---------- B1 复现与回归用例 ----------

// TestStatHook_B1_ReplayDoneDoesNotDoubleCount 是 B1 的核心复现/修复验证。
// 场景：交易已 done，hook 被重复触发（重试 / 进程重启补跑 / 人工重放）。
// 修复前：第二次执行仍命中「已存在行」分支 → stat_value + amount → 当日交易额翻倍；
// 修复后：第二次执行见 order_type='stat' 留痕即跳过 → 金额保持单笔。
func TestStatHook_B1_ReplayDoneDoesNotDoubleCount(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-B1-1", "DEV-1", 1001, "12.50", engine.StepDone)
	h := &StatHook{store: f}

	for i := 0; i < 3; i++ {
		if err := h.AfterComplete(context.Background(), "BF-B1-1"); err != nil {
			t.Fatalf("第 %d 次执行出错: %v", i+1, err)
		}
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	if got := f.dailyAmountOf(1001, statDate); !got.Equal(decimal.RequireFromString("12.50")) {
		t.Fatalf("B1 未修复：3 次执行后 daily_amount=%s，期望 12.50（不得翻倍）", got)
	}
	if n := f.countMarks("BF-B1-1", orderTypeStat); n != 1 {
		t.Fatalf("留痕应恰好 1 条，实际 %d", n)
	}
	if f.txCount != 3 {
		t.Fatalf("每次执行应各开一个事务，实际 %d", f.txCount)
	}
}

// TestStatHook_B1_RestartBackfillDoesNotDoubleCount 模拟「进程重启后补跑」：
// 库里已有留痕与已累加金额，重放不得再累加。
func TestStatHook_B1_RestartBackfillDoesNotDoubleCount(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-B1-2", "DEV-2", 1001, "99.99", engine.StepDone)
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-B1-2"); err != nil {
		t.Fatalf("首次执行出错: %v", err)
	}
	// 模拟重启：全新 hook 实例（内存态不变，等价于补跑同一库）
	h2 := &StatHook{store: f}
	if err := h2.AfterComplete(context.Background(), "BF-B1-2"); err != nil {
		t.Fatalf("补跑执行出错: %v", err)
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	if got := f.dailyAmountOf(1001, statDate); !got.Equal(decimal.RequireFromString("99.99")) {
		t.Fatalf("补跑后 daily_amount=%s，期望 99.99", got)
	}
}

// TestStatHook_FirstExecutionCreatesSummaryAndMark 首次执行：建行 + 留痕 + 冗余字段拷贝
func TestStatHook_FirstExecutionCreatesSummaryAndMark(t *testing.T) {
	parent := int64(900)
	f := newFakeStatStore()
	f.seedTenant(1001, &parent)
	f.seedFlow("BF-S-1", "DEV-1", 1001, "5.00", engine.StepDone)
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-S-1"); err != nil {
		t.Fatalf("执行出错: %v", err)
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	ss, ok := f.summaries[summaryKey(1001, statDate, statTypeDailyAmount)]
	if !ok {
		t.Fatalf("应创建 daily_amount 统计行")
	}
	if !ss.StatValue.Equal(decimal.RequireFromString("5.00")) {
		t.Fatalf("stat_value=%s，期望 5.00", ss.StatValue)
	}
	if ss.MergeParentTenantID == nil || *ss.MergeParentTenantID != 900 {
		t.Fatalf("merge_parent_tenant_id 冗余字段应拷贝为 900，实际 %v", ss.MergeParentTenantID)
	}
	if ss.StatType != statTypeDailyAmount {
		t.Fatalf("stat_type=%s，期望 %s", ss.StatType, statTypeDailyAmount)
	}
	if n := f.countMarks("BF-S-1", orderTypeStat); n != 1 {
		t.Fatalf("应写 1 条 stat 留痕，实际 %d", n)
	}
}

// TestStatHook_SameDaySecondFlowAccumulates 同租户当日第二笔不同 biz_flow_id：应正常累加
// （证明幂等守卫不会误伤跨交易的当日汇总）
func TestStatHook_SameDaySecondFlowAccumulates(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-S-2", "DEV-1", 1001, "5.00", engine.StepDone)
	f.seedFlow("BF-S-3", "DEV-1", 1001, "7.25", engine.StepDone)
	h := &StatHook{store: f}

	for _, id := range []string{"BF-S-2", "BF-S-3"} {
		if err := h.AfterComplete(context.Background(), id); err != nil {
			t.Fatalf("%s 执行出错: %v", id, err)
		}
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	if got := f.dailyAmountOf(1001, statDate); !got.Equal(decimal.RequireFromString("12.25")) {
		t.Fatalf("两笔累加后 daily_amount=%s，期望 12.25", got)
	}
	if f.countMarks("BF-S-2", orderTypeStat) != 1 || f.countMarks("BF-S-3", orderTypeStat) != 1 {
		t.Fatalf("两笔应各留 1 条痕")
	}
}

// TestStatHook_OtherOrderTypeMarkDoesNotBlock 只有 reconcile/insurance 留痕时，
// 统计守卫不得误判为已计入（防止退化成「查全部留痕」的错实现）
func TestStatHook_OtherOrderTypeMarkDoesNotBlock(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-S-4", "DEV-1", 1001, "3.00", engine.StepDone)
	f.marks = append(f.marks, model.WorkOrder{
		BizFlowID: "BF-S-4", DeviceID: "DEV-1", OrderType: "reconcile", Status: "open",
	})
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-S-4"); err != nil {
		t.Fatalf("执行出错: %v", err)
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	if got := f.dailyAmountOf(1001, statDate); !got.Equal(decimal.RequireFromString("3.00")) {
		t.Fatalf("reconcile 留痕不应阻断统计：daily_amount=%s，期望 3.00", got)
	}
}

// TestStatHook_NonDoneSkipped 非 done 态：不累计、不写任何留痕
func TestStatHook_NonDoneSkipped(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-S-5", "DEV-1", 1001, "8.00", engine.StepPending)
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-S-5"); err != nil {
		t.Fatalf("非 done 态应静默跳过，实际出错: %v", err)
	}
	if len(f.marks) != 0 || len(f.summaries) != 0 {
		t.Fatalf("非 done 态不应写库：marks=%d summaries=%d", len(f.marks), len(f.summaries))
	}
}

// TestStatHook_MarkWriteFailureRollsBackAccumulation 原子性：留痕写失败时
// 已执行的累加必须回滚，不得留下「钱加了但没留痕」的半应用状态
func TestStatHook_MarkWriteFailureRollsBackAccumulation(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-S-6", "DEV-1", 1001, "20.00", engine.StepDone)
	h := &StatHook{store: f}

	// 先造一行已存在的当日统计（10.00），再注入留痕写失败
	f.summaries[summaryKey(1001, time.Now().Truncate(24*time.Hour), statTypeDailyAmount)] =
		model.StatSummaryTenant{
			SummaryID: 7, TenantID: 1001, StatType: statTypeDailyAmount,
			StatDate:  time.Now().Truncate(24 * time.Hour),
			StatValue: decimal.RequireFromString("10.00"),
		}
	f.failOn["WriteStatMark"] = errors.New("disk full")

	err := h.AfterComplete(context.Background(), "BF-S-6")
	if err == nil {
		t.Fatalf("留痕写失败应向上传递错误")
	}

	statDate := time.Now().Truncate(24 * time.Hour)
	if got := f.dailyAmountOf(1001, statDate); !got.Equal(decimal.RequireFromString("10.00")) {
		t.Fatalf("半应用状态：累加未回滚，daily_amount=%s，期望仍为 10.00", got)
	}
	if n := f.countMarks("BF-S-6", orderTypeStat); n != 0 {
		t.Fatalf("失败事务不应留下留痕，实际 %d", n)
	}
}

// TestStatHook_ContextLoadErrorPropagates 读侧错误（租户不存在/快照缺失）应向上传递，
// 由 HookChain.Run 落 work_order 异常工单
func TestStatHook_ContextLoadErrorPropagates(t *testing.T) {
	f := newFakeStatStore()
	f.seedFlow("BF-S-7", "DEV-1", 1001, "1.00", engine.StepDone) // tenant 1001 未 seed
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-S-7"); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("租户缺失应返回 ErrRecordNotFound，实际 %v", err)
	}

	f2 := newFakeStatStore()
	f2.seedTenant(1001, nil)
	f2.failOn["GetBizFlowMap"] = errors.New("map gone")
	h2 := &StatHook{store: f2}
	if err := h2.AfterComplete(context.Background(), "BF-S-8"); err == nil {
		t.Fatalf("快照读取失败应向上传递")
	}
}

// TestStatHook_MarkerContentIsAuditable 留痕 content 应含审计字段（金额/日期/汇总行号）
func TestStatHook_MarkerContentIsAuditable(t *testing.T) {
	f := newFakeStatStore()
	f.seedTenant(1001, nil)
	f.seedFlow("BF-S-9", "DEV-1", 1001, "6.66", engine.StepDone)
	h := &StatHook{store: f}

	if err := h.AfterComplete(context.Background(), "BF-S-9"); err != nil {
		t.Fatalf("执行出错: %v", err)
	}
	if len(f.marks) != 1 {
		t.Fatalf("应有 1 条留痕，实际 %d", len(f.marks))
	}
	m := f.marks[0]
	if m.OrderType != orderTypeStat || m.Status != "done" || m.DeviceID != "DEV-1" {
		t.Fatalf("留痕字段不符: %+v", m)
	}
	for _, want := range []string{"\"amount\":\"6.66\"", "daily_amount", "\"tenant_id\":1001", "\"summary_id\":1"} {
		if !strings.Contains(m.Content, want) {
			t.Fatalf("留痕 content 缺少 %s，实际: %s", want, m.Content)
		}
	}
}

// ---------- A4：stat_date UTC 口径（2026-10-22 用户拍板：UTC 自然日） ----------

// TestStatDateUTC_AsiaShanghaiEarlyMorningLandsPreviousUTCDay 锁定拍板口径：
// Asia/Shanghai 本地 03:00（UTC 19:00 前一日）的交易，stat_date 落**前一个
// UTC 日**。这是已接受行为——若有人把口径误改回「本地零点」，本用例即失败。
func TestStatDateUTC_AsiaShanghaiEarlyMorningLandsPreviousUTCDay(t *testing.T) {
	shanghai, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Skipf("环境无 Asia/Shanghai 时区数据: %v", err)
	}
	// 本地 2026-10-22 03:00 = UTC 2026-10-21 19:00
	local := time.Date(2026, 10, 22, 3, 0, 0, 0, shanghai)

	got := statDateUTC(local)
	want := time.Date(2026, 10, 21, 0, 0, 0, 0, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("stat_date 口径被改动: got %s, want %s（UTC 自然日，本地 03:00 应落前一日）",
			got.Format("2006-01-02"), want.Format("2006-01-02"))
	}
}

// TestStatDateUTC_SameInstantStable 同一时刻多次计算必须一致（重启可关联）。
func TestStatDateUTC_SameInstantStable(t *testing.T) {
	instant := time.Date(2026, 10, 22, 13, 45, 30, 123, time.FixedZone("UTC+8", 8*3600))
	first, second := statDateUTC(instant), statDateUTC(instant)
	if !first.Equal(second) {
		t.Fatalf("同一时刻两次计算不一致: %s vs %s", first, second)
	}
	if first.Format("2006-01-02") != "2026-10-22" {
		t.Fatalf("日期错: %s（UTC 13:45 应属 10-22）", first.Format("2006-01-02"))
	}
}

// TestStatDateUTC_UTCMidnightBoundary 跨 UTC 零点归属翻转：23:59:59 属当日、
// 00:00:00 属次日——锁死「UTC 自然日」而非滚动 24h 窗口。
func TestStatDateUTC_UTCMidnightBoundary(t *testing.T) {
	cases := []struct {
		name string
		in   time.Time
		want string
	}{
		{"UTC 当日 23:59:59 属当日", time.Date(2026, 10, 22, 23, 59, 59, 0, time.UTC), "2026-10-22"},
		{"UTC 零点整即翻到当日", time.Date(2026, 10, 22, 0, 0, 0, 0, time.UTC), "2026-10-22"},
		{"UTC 零点后 1 秒属当日", time.Date(2026, 10, 22, 0, 0, 1, 0, time.UTC), "2026-10-22"},
		{"UTC 次日凌晨属次日", time.Date(2026, 10, 23, 2, 0, 0, 0, time.UTC), "2026-10-23"},
	}
	for _, c := range cases {
		if got := statDateUTC(c.in).Format("2006-01-02"); got != c.want {
			t.Errorf("%s: got %s, want %s", c.name, got, c.want)
		}
	}
}
