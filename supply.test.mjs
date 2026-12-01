import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  actualOutflows,
  acceptableVolume,
  buildLedger,
  inflowSchedule,
  overlappingWashes,
  planSupply,
  remainingWater,
  reservationSchedule,
} from './supply.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));

test('刚性补水与确认来水按刻度入池，独立支线不进共用缓冲', () => {
  const rows = inflowSchedule(records, 11);
  assert.equal(rows.get(0).shared, 1); // 只有刚性补水
  const tick5 = rows.get(5);
  // F2 确认来水 1 进入 shared，D 来水 1 进入 local，外加刚性补水 1
  assert.equal(tick5.shared, 2);
  assert.equal(tick5.local, 1);
});

test('试压窗占用 test 水量，窗后释放，不算耗水', () => {
  const rows = reservationSchedule(records, 11);
  assert.equal(rows.get(4).amount, 2);
  assert.equal(rows.get(6).amount, 2);
  assert.equal(rows.get(7), undefined);
});

test('有效水位 = 账面水位 - 试压占用，跌破最低线即违约', () => {
  const ledger = buildLedger(records);
  const tick4 = ledger.ticks.find(r => r.t === 4);
  assert.equal(tick4.reservation, 2);
  assert.equal(tick4.effective, tick4.level - 2);
  assert.ok(tick4.effective >= records.buffer.min);
  assert.equal(ledger.feasible, true);
});

test('已承诺用水单是硬约束，过大用水单必然违约', () => {
  const plan = planSupply(records, [{ id: 'J1', point: 'shared', span: [8, 11], perTick: 20 }]);
  assert.equal(plan.feasible, false);
  assert.ok(plan.breachTicks >= 1);
  assert.ok(plan.breaches.some(b => b.type === 'buffer-min' || b.type === 'overdraw'));
});

test('合理用水单可行，且方案不会为反洗而牺牲承诺', () => {
  const plan = planSupply(records, [{ id: 'J2', point: 'shared', span: [8, 11], perTick: 3 }]);
  assert.equal(plan.feasible, true);
});

test('共用缓冲的两柜反洗窗重叠被识别，联动限制下方案不可行', () => {
  const overlap = overlappingWashes([
    { filter: 'F1', span: [3, 7] },
    { filter: 'F2', span: [4, 7] },
  ]);
  assert.ok(overlap);
  const plan = planSupply(records, [], { enforceInterlock: true });
  assert.equal(plan.feasible, true); // 最优解会避开重叠
  assert.equal(plan.alternatives.some(a => a.interlock && !a.feasible), true);
});

test('先反洗后延长试压：延长段继续占用试压水量', () => {
  const ledger = buildLedger(records, {
    washes: [{ filter: 'F1', span: [3, 7] }],
    extendHold: 2,
  });
  const tick7 = ledger.ticks.find(r => r.t === 7);
  const tick8 = ledger.ticks.find(r => r.t === 8);
  assert.equal(tick7.reservation, 2);
  assert.equal(tick8.reservation, 2);
});

test('剩余可承诺水量扣除试压占用与最低水位', () => {
  const remaining = remainingWater(records, 5);
  assert.equal(remaining.effective, remaining.level - remaining.occupied);
  assert.equal(remaining.committable, Math.max(0, remaining.level - remaining.occupied - remaining.min));
});

test('独立支线单独核算，local 点可接水量不占共用缓冲', () => {
  const offer = acceptableVolume(records, 'local', { span: [3, 7] });
  assert.equal(offer.perTick, 1);
  assert.equal(offer.total, 4);
  assert.match(offer.basis.join(), /独立/);
});

test('共享点取水量受合格膜柜通量与台账水位双重约束', () => {
  const noCertified = acceptableVolume(records, 'shared', { span: [8, 11], certifiedFlux: {} });
  assert.equal(noCertified.perTick, 0);
  assert.match(noCertified.basis.join(), /没有完整性合格/);
  const capped = acceptableVolume(records, 'shared', { span: [8, 11], certifiedFlux: { F1: 6 } });
  assert.equal(capped.perTick, 6);
  assert.equal(capped.total, 18);
});

test('实际水量账只认确认来水与缓冲实收，received 指令排除在外', () => {
  const outflows = actualOutflows(records);
  assert.equal(outflows.totalShared, 4 + 5);
  assert.equal(outflows.totalLocal, 4);
  assert.deepEqual(outflows.excludedCommands.map(c => c.action), ['wash']);
});
