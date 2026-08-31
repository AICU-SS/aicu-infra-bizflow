package service

import "bizflow/internal/engine"

// StateMachineImpl 状态机实现
// 流转：Pending → Paid → Done；任意状态可跳 Abnormal
type StateMachineImpl struct{}

func NewStateMachine() *StateMachineImpl { return &StateMachineImpl{} }

func (sm *StateMachineImpl) CanTransition(from, to int) bool {
	if to == engine.StepAbnormal {
		return true
	}
	switch from {
	case engine.StepPending:
		return to == engine.StepPaid
	case engine.StepPaid:
		return to == engine.StepDone
	}
	return false
}

func (sm *StateMachineImpl) NextSteps(current int) []int {
	switch current {
	case engine.StepPending:
		return []int{engine.StepPaid, engine.StepAbnormal}
	case engine.StepPaid:
		return []int{engine.StepDone, engine.StepAbnormal}
	case engine.StepDone:
		return []int{}
	}
	return []int{engine.StepAbnormal}
}
