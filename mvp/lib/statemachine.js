'use strict';
/*
 * statemachine.js · 流水状态机（从 bizflow-server 原样搬运）
 * 依据：internal/engine/statemachine.go:12-17、internal/service/state_machine.go:11-22、
 *      internal/service/cashier.go:136-142、internal/repo/repo.go:133-135
 * 补：stepToStatus — Go service/cashier.go:179-191（Go→Node 翻译 #4 时补齐）
 */

const STEP = { PENDING: 1, PAID: 2, DONE: 3, ABNORMAL: 9 };
const STEP_NAME = { 1: 'pending', 2: 'paid', 3: 'done', 9: 'abnormal' };

/** 合法跃迁：→ 9 恒真；1→2；2→3。其余一律非法（跳步必须被拦） */
function canTransition(from, to) {
  if (to === STEP.ABNORMAL) return true;
  if (from === STEP.PENDING && to === STEP.PAID) return true;
  if (from === STEP.PAID && to === STEP.DONE) return true;
  return false;
}

/** 幂等空操作：已到目标，或已终态 Done 再去推更早的步骤 */
function alreadyReached(cur, to) {
  if (cur === to) return true;
  if (cur === STEP.DONE && to !== STEP.ABNORMAL && to < STEP.DONE) return true;
  return false;
}

function nextSteps(cur) {
  const out = [];
  for (const k of Object.values(STEP)) if (canTransition(cur, k)) out.push(STEP_NAME[k]);
  return out;
}

/** step → 状态字符串（Go service/cashier.go:179-191，原缺失，2026-12-15 补齐） */
function stepToStatus(step) {
  switch (step) {
    case STEP.PENDING:   return 'pending';
    case STEP.PAID:      return 'paid';
    case STEP.DONE:      return 'done';
    case STEP.ABNORMAL:  return 'abnormal';
  }
  return 'unknown';
}

module.exports = { STEP, STEP_NAME, canTransition, alreadyReached, nextSteps, stepToStatus };
