import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  assessFit,
  assessDevice,
  bypassClosedAt,
  listFits,
  normalizeFlux,
  usableFlux,
} from './integrity.mjs';

const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const events = records.events;

const washAt3 = { device: 'F1', kind: 'received', action: 'wash', at: 3 };
const closedAt5 = { device: 'F1', kind: 'closed', fit: 2, port: 'bypass', at: 5 };
const pressureBefore = { device: 'F1', kind: 'pressure', fit: 2, span: [4, 5], loss: [0, 1] };
const pressureFull = { device: 'F1', kind: 'pressure', fit: 2, span: [5, 7], loss: [0, 1] };
const flux = { device: 'F1', kind: 'normalizedFlux', span: [4, 6], value: [5, 6] };

test('合成夹具：第一段试压在旁通实关之前，不能证实膜本体', () => {
  assert.equal(bypassClosedAt(events, 'F1'), 5);
  const first = assessFit(events.slice(0, 4), 'F1', 2);
  assert.equal(first.status, 'waiting');
  assert.match(first.reasons.join(), /旁通/);
});

test('合成夹具：[5,7] 连续两单位且旁通实关，膜组 2 核定合格', () => {
  const result = assessFit(events, 'F1', 2);
  assert.equal(result.status, 'certified');
  assert.deepEqual(result.window, [5, 7]);
  assert.ok(result.basis.some(line => line.includes('连续覆盖 2 单位')));
});

test('半窗日志：核定给出还要等的连续试压段', () => {
  const half = [washAt3, flux, pressureBefore, closedAt5,
    { device: 'F1', kind: 'pressure', fit: 2, span: [5, 6], loss: [0, 1] }];
  const result = assessFit(half, 'F1', 2);
  assert.equal(result.status, 'waiting');
  assert.deepEqual(result.awaitingSpan, [6, 7]);
});

test('测试后连接改变（再次反洗）使结论失效，需要重新试压', () => {
  const changed = [washAt3, closedAt5, pressureFull,
    { device: 'F1', kind: 'received', action: 'wash', at: 8 }];
  const result = assessFit(changed, 'F1', 2);
  assert.equal(result.status, 'rejected');
  assert.match(result.reasons.join(), /连接发生变更/);
});

test('测试后阀口动作同样使结论失效', () => {
  const changed = [washAt3, closedAt5, pressureFull,
    { device: 'F1', kind: 'closed', fit: 2, port: 'test-port', at: 8 }];
  assert.equal(assessFit(changed, 'F1', 2).status, 'rejected');
});

test('旁通从未实关时，带旁通压力保持不能证实膜本体', () => {
  const open = [washAt3, flux, pressureBefore, pressureFull];
  const result = assessFit(open, 'F1', 2);
  assert.equal(result.status, 'waiting');
  assert.match(result.reasons.join(), /旁通未实关/);
});

test('完整性只对参加的膜组生效：另一膜组保持等待', () => {
  const withOtherFit = [...events,
    { device: 'F1', kind: 'pressure', fit: 3, span: [6, 7], loss: [0, 1] }];
  const report = assessDevice(withOtherFit, 'F1');
  assert.deepEqual(report.certifiedFits, [2]);
  assert.deepEqual(report.waitingFits, [3]);
  assert.equal(report.certified, false);
});

test('反洗后流量恢复不代表完整；合格后才可承接通量', () => {
  const half = [washAt3, flux, pressureBefore, closedAt5];
  const pending = usableFlux(half, 'F1');
  assert.equal(pending.value, null);
  assert.equal(pending.recoveredAfterWash, true);
  const ready = usableFlux(events, 'F1');
  assert.equal(ready.value, 6);
  assert.deepEqual(ready.certifiedFits, [2]);
});

test('listFits 去重并排序', () => {
  assert.deepEqual(listFits(events, 'F1'), [2]);
});

test('normalizeFlux 显式按压差与温度参考折算', () => {
  const normalized = normalizeFlux(10, { dP: 2, refDP: 1, temp: 30, refTemp: 20 });
  assert.ok(normalized > 0);
  // 同压差同温度时保持原值。
  assert.equal(normalizeFlux(10, { dP: 1, refDP: 1, temp: 20, refTemp: 20 }), 10);
  assert.throws(() => normalizeFlux(10, { dP: 1, refDP: 1 }), /温度/);
});
