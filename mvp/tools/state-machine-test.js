'use strict';
/**
 * state-machine-test.js · 对标 Go 黄金向量
 *
 * 覆盖：
 *   1. 合法跃迁（TestStateMachine_LegalTransitions + TestStateMachine_AbnormalAlwaysAllowed）
 *   2. 非法跃迁（TestStateMachine_IllegalTransitions）
 *   3. NextSteps 行为（TestStateMachine_NextSteps）
 *   4. 幂等 alreadyReached（TestAlreadyReached）
 *   5. stepToStatus 全枚举
 */

const assert = require('assert');
const {
  STEP_PENDING, STEP_PAID, STEP_DONE, STEP_ABNORMAL,
  canTransition, nextSteps, alreadyReached, stepToStatus,
} = require('../lib/state-machine.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  PASS ' + name);
  } catch (err) {
    failed++;
    console.error('  FAIL ' + name + '\n        ' + err.message);
  }
}

// ---- 1. 合法跃迁 ----
console.log('\n[1] canTransition · 合法跃迁');

test('Pending→Paid', () => assert.strictEqual(canTransition(STEP_PENDING, STEP_PAID), true));
test('Paid→Done',    () => assert.strictEqual(canTransition(STEP_PAID,    STEP_DONE), true));

// TestStateMachine_AbnormalAlwaysAllowed：任意状态可跳 Abnormal
for (const from of [STEP_PENDING, STEP_PAID, STEP_DONE, STEP_ABNORMAL]) {
  test(`from ${from} → Abnormal`, () =>
    assert.strictEqual(canTransition(from, STEP_ABNORMAL), true));
}

// ---- 2. 非法跃迁 ----
console.log('\n[2] canTransition · 非法跃迁');

const illegalPairs = [
  [STEP_PENDING, STEP_DONE],     // 跳步
  [STEP_PAID,    STEP_PENDING],  // 回退
  [STEP_DONE,    STEP_PAID],     // 终态回退
  [STEP_DONE,    STEP_DONE],     // 终态自转移
  [STEP_PENDING, STEP_PENDING],  // 自转移
];
for (const [f, t] of illegalPairs) {
  test(`${f}→${t}`, () => assert.strictEqual(canTransition(f, t), false));
}

// ---- 3. NextSteps ----
console.log('\n[3] nextSteps');

test('Pending → [Paid, Abnormal]', () => {
  const got = nextSteps(STEP_PENDING).slice().sort((a,b) => a - b);
  assert.deepStrictEqual(got, [STEP_PAID, STEP_ABNORMAL]);
});
test('Paid → [Done, Abnormal]', () => {
  const got = nextSteps(STEP_PAID).slice().sort((a,b) => a - b);
  assert.deepStrictEqual(got, [STEP_DONE, STEP_ABNORMAL]);
});
test('Done → []（终态）', () =>
  assert.deepStrictEqual(nextSteps(STEP_DONE), []));
test('未知 step → [Abnormal]（兜底）', () =>
  assert.deepStrictEqual(nextSteps(7), [STEP_ABNORMAL]));

// ---- 4. alreadyReached 幂等 ----
console.log('\n[4] alreadyReached · 幂等空操作判定（对标 TestAlreadyReached）');

const idempotentCases = [
  ['同一步重复推进',        STEP_PAID,     STEP_PAID,     true],
  ['已 Done 重复 Complete', STEP_DONE,     STEP_DONE,     true],
  ['已 Done 收到迟到 Paid', STEP_DONE,     STEP_PAID,     true],
  ['Abnormal 重复登记 Abnormal', STEP_ABNORMAL, STEP_ABNORMAL, true],

  ['Pending→Paid（首次）',  STEP_PENDING,  STEP_PAID,     false],
  ['Paid→Done（首次）',     STEP_PAID,     STEP_DONE,     false],
  ['Pending 直接跳 Done（乱序）', STEP_PENDING, STEP_DONE, false],
  ['Paid→Pending（回退）',  STEP_PAID,     STEP_PENDING,  false],
  ['Abnormal 流收到 Paid（不豁免）', STEP_ABNORMAL, STEP_PAID, false],
  ['Abnormal 流收到 Done（不豁免）', STEP_ABNORMAL, STEP_DONE, false],
];
for (const [name, cur, tgt, want] of idempotentCases) {
  test(name, () =>
    assert.strictEqual(alreadyReached(cur, tgt), want,
      `alreadyReached(${cur},${tgt}) should be ${want}`));
}

// ---- 5. stepToStatus 全枚举 ----
console.log('\n[5] stepToStatus');

test('1→pending',  () => assert.strictEqual(stepToStatus(STEP_PENDING),  'pending'));
test('2→paid',     () => assert.strictEqual(stepToStatus(STEP_PAID),     'paid'));
test('3→done',     () => assert.strictEqual(stepToStatus(STEP_DONE),     'done'));
test('9→abnormal', () => assert.strictEqual(stepToStatus(STEP_ABNORMAL), 'abnormal'));
test('0→unknown',  () => assert.strictEqual(stepToStatus(0), 'unknown'));
test('7→unknown',  () => assert.strictEqual(stepToStatus(7), 'unknown'));

// ---- 汇总 ----
console.log(`\n[RESULT] ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
