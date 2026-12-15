'use strict';
/**
 * state-machine.js · Go 直译本（internal/service/state_machine.go + cashier.go）
 *
 * 状态流转：Pending(1) → Paid(2) → Done(3)；任意状态可跳 Abnormal(9)
 * 幂等空操作：current == target 直接返回 true；或已到 Done(3) 再去推更早的正常步。
 * Abnormal 不在正常路径上，不参与幂等豁免。
 *
 * 纯函数 · 零依赖
 */

// ---- 状态常量（internal/engine/statemachine.go:12-17） ----
const STEP_PENDING  = 1; // 待支付
const STEP_PAID     = 2; // 已支付
const STEP_DONE     = 3; // 已完成
const STEP_ABNORMAL = 9; // 异常

/**
 * CanTransition 校验 from → to 是否合法（internal/service/state_machine.go:11-22）
 *
 * 规则：
 *   to == Abnormal(9)                 → 任意状态均可 → true（异常兜底）
 *   from == Pending(1) 且 to == Paid(2) → true
 *   from == Paid(2)     且 to == Done(3) → true
 *   其它一律 false（跳步、回退、自转移均非法）
 *
 * @param {number} from
 * @param {number} to
 * @returns {boolean}
 */
function canTransition(from, to) {
  if (to === STEP_ABNORMAL) return true;
  switch (from) {
    case STEP_PENDING:
      return to === STEP_PAID;
    case STEP_PAID:
      return to === STEP_DONE;
  }
  return false;
}

/**
 * NextSteps 当前 step 可推进的后续（internal/service/state_machine.go:24-34）
 *
 *   Pending(1)  → [Paid(2), Abnormal(9)]
 *   Paid(2)     → [Done(3), Abnormal(9)]
 *   Done(3)     → []                 （终态）
 *   其它          → [Abnormal(9)]     （兜底）
 *
 * @param {number} current
 * @returns {number[]}
 */
function nextSteps(current) {
  switch (current) {
    case STEP_PENDING:
      return [STEP_PAID, STEP_ABNORMAL];
    case STEP_PAID:
      return [STEP_DONE, STEP_ABNORMAL];
    case STEP_DONE:
      return [];
  }
  return [STEP_ABNORMAL];
}

/**
 * alreadyReached 幂等空操作判定（internal/service/cashier.go:136-142）
 *
 * 判定目标步是否已经达成，若是则 AdvanceStep 视为成功空操作、不重复落异常工单。
 *   current == target                                 → true（同一步重复）
 *   current == Done(3) 且 target != Abnormal(9) 且 target < Done(3) → true
 *                                                      （已终态，收到迟到的 Paid 报文）
 *   其它一律 false
 *
 * Abnormal(9) 不在正常路径上，不参与豁免——异常流上再收到 Paid/Done 仍然报错。
 * Abnormal→Abnormal 本身由第一条 current==target 覆盖，算幂等。
 *
 * @param {number} current
 * @param {number} target
 * @returns {boolean}
 */
function alreadyReached(current, target) {
  if (current === target) return true;
  return current === STEP_DONE &&
    target !== STEP_ABNORMAL && target < STEP_DONE;
}

/**
 * stepToStatus step → 状态字符串（internal/service/cashier.go:179-191）
 * @param {number} step
 * @returns {string}
 */
function stepToStatus(step) {
  switch (step) {
    case STEP_PENDING:  return 'pending';
    case STEP_PAID:     return 'paid';
    case STEP_DONE:     return 'done';
    case STEP_ABNORMAL: return 'abnormal';
  }
  return 'unknown';
}

module.exports = {
  STEP_PENDING,
  STEP_PAID,
  STEP_DONE,
  STEP_ABNORMAL,
  canTransition,
  nextSteps,
  alreadyReached,
  stepToStatus,
};
