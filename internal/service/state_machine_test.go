package service

import (
	"testing"

	"bizflow/internal/engine"
)

// ---- 状态机防乱序（CAS 前置判断；T11 补强）----

func TestStateMachine_LegalTransitions(t *testing.T) {
	sm := NewStateMachine()
	cases := []struct{ from, to int }{
		{engine.StepPending, engine.StepPaid},
		{engine.StepPaid, engine.StepDone},
	}
	for _, c := range cases {
		if !sm.CanTransition(c.from, c.to) {
			t.Fatalf("want legal: %d -> %d", c.from, c.to)
		}
	}
}

func TestStateMachine_IllegalTransitions(t *testing.T) {
	sm := NewStateMachine()
	cases := []struct{ from, to int }{
		{engine.StepPending, engine.StepDone},    // 跳步：不可 Pending 直接 Done
		{engine.StepPaid, engine.StepPending},    // 回退：不可
		{engine.StepDone, engine.StepPaid},       // 终态回退：不可
		{engine.StepDone, engine.StepDone},       // 终态自转移：不可
		{engine.StepPending, engine.StepPending}, // 自转移：不可
	}
	for _, c := range cases {
		if sm.CanTransition(c.from, c.to) {
			t.Fatalf("want illegal: %d -> %d", c.from, c.to)
		}
	}
}

func TestStateMachine_AbnormalAlwaysAllowed(t *testing.T) {
	// 任意状态可跳 Abnormal（异常兜底）
	sm := NewStateMachine()
	for _, from := range []int{engine.StepPending, engine.StepPaid, engine.StepDone, engine.StepAbnormal} {
		if !sm.CanTransition(from, engine.StepAbnormal) {
			t.Fatalf("want Abnormal allowed from %d", from)
		}
	}
}

func TestStateMachine_NextSteps(t *testing.T) {
	sm := NewStateMachine()
	if got := sm.NextSteps(engine.StepPending); len(got) != 2 {
		t.Fatalf("Pending next steps = %v, want 2", got)
	}
	if got := sm.NextSteps(engine.StepPaid); len(got) != 2 {
		t.Fatalf("Paid next steps = %v, want 2", got)
	}
	if got := sm.NextSteps(engine.StepDone); len(got) != 0 {
		t.Fatalf("Done next steps = %v, want 0 (terminal)", got)
	}
}

// ---- 租户集合行级校验原子（红线 #2；T11 补强）----

func TestContainsTenant(t *testing.T) {
	set := []int64{1, 2, 3}
	if !containsTenant(set, 2) {
		t.Fatal("want contains 2")
	}
	if containsTenant(set, 9) {
		t.Fatal("want not contains 9")
	}
	if containsTenant(nil, 1) {
		t.Fatal("nil set must not contain anything (fail-closed)")
	}
}
