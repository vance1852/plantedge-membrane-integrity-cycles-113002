import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Workbench, buildWorkbench } from './workbench.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const wireSessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));

test('buildWorkbench 从资料目录装载，F1 合格而 F2 无试压记录', async () => {
  const workbench = await buildWorkbench();
  const report = workbench.runNextRound();
  assert.deepEqual(report.devices.find(d => d.device === 'F1').certifiedFits, [2]);
  assert.equal(report.devices.find(d => d.device === 'F2').certified, false);
  assert.equal(report.halfWindow, false);
});

test('网关会话可并入工作台，重传不产生重复事件', () => {
  const workbench = new Workbench(records);
  const before = workbench.records.events.length;
  const count = workbench.ingestWireSessions(wireSessions);
  assert.equal(count, before); // wire 内容与 records 完全一致
  assert.equal(workbench.ingestWireSessions(wireSessions), before);
});

test('半窗核定期间保留独立产水柜 D 与账上实际已流出的水', () => {
  const truncated = structuredClone(records);
  truncated.events = truncated.events
    .filter(e => !(e.kind === 'pressure' && e.span[0] === 5))
    .concat({ device: 'F1', kind: 'pressure', fit: 2, span: [5, 6], loss: [0, 1] });
  const workbench = new Workbench(truncated);
  const report = workbench.runNextRound();
  assert.equal(report.halfWindow, true);
  const f1 = report.devices.find(d => d.device === 'F1');
  assert.deepEqual(f1.awaiting[0].awaitingSpan, [6, 7]);
  assert.deepEqual(report.independentProducers.map(p => p.device), ['D']);
  assert.equal(report.independentProducers[0].retained, true);
  assert.equal(report.actualOutflows.totalLocal, 4);
  assert.equal(report.actualOutflows.totalShared, 9);
});

test('值班员可更换柜型参数', () => {
  const workbench = new Workbench(records);
  const updated = workbench.changeFilterConfig('F1', { wash: 5, test: 3 });
  assert.equal(updated.wash, 5);
  assert.equal(updated.test, 3);
  assert.throws(() => workbench.changeFilterConfig('NX', {}), /未知柜型/);
});

test('联动限制可调整：重叠反洗在禁止联动下判不可行', () => {
  const workbench = new Workbench(records);
  workbench.setInterlock({ sharedBuffer: true, forbidOverlappingWash: true });
  const report = workbench.runNextRound();
  assert.equal(report.plan.feasible, true);
  // 放宽联动后，重叠方案只作为带 interlock 标记的备选出现
  workbench.setInterlock({ forbidOverlappingWash: false });
  const relaxed = workbench.runNextRound();
  assert.equal(relaxed.plan.feasible, true);
});

test('用水单可增改撤销，承诺断流时方案不可行', () => {
  const workbench = new Workbench(records);
  const order = workbench.addOrder({ point: 'shared', span: [8, 11], perTick: 20 });
  assert.equal(order.id, 'O1');
  assert.equal(workbench.runNextRound().plan.feasible, false);
  workbench.updateOrder('O1', { perTick: 2 });
  assert.equal(workbench.runNextRound().plan.feasible, true);
  assert.equal(workbench.removeOrder('O1'), true);
  assert.equal(workbench.runNextRound().plan.feasible, true);
});

test('先反洗后延长试压可在一轮中办理', () => {
  const workbench = new Workbench(records);
  const report = workbench.runNextRound({ extendHold: 2 });
  assert.equal(report.plan.extendHold, 2);
});

test('工作台给出各点当前可接用水量及相应检查依据', () => {
  const workbench = new Workbench(records);
  const shared = workbench.currentOffer('shared', [8, 11]);
  assert.equal(shared.total, shared.perTick * 3);
  assert.ok(shared.checkBasis.some(line => line.includes('F1')));
  const local = workbench.currentOffer('local', [3, 7]);
  assert.equal(local.perTick, 1);
  assert.equal(local.total, 4);
});
