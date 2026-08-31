package engine

// StateMachine 状态机校验，防 step 乱序
type StateMachine interface {
	// CanTransition 校验 from→to 是否允许
	CanTransition(from, to int) bool
	// NextSteps 当前 step 可推进的后续
	NextSteps(current int) []int
}

// 状态机 step 常量（待状态机草案细化）
const (
	StepPending  = 1 // 待支付
	StepPaid     = 2 // 已支付
	StepDone     = 3 // 已完成
	StepAbnormal = 9 // 异常
)
