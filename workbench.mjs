import { readInput } from './input.mjs';
import { mergeSessions } from './wire.mjs';
import { assessDevice, usableFlux } from './integrity.mjs';
import { acceptableVolume, actualOutflows, planSupply, remainingWater } from './supply.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 值班员工作台。
 *
 * 可办理的变更：更换柜型（反洗/试压参数）、调整联动限制、增改用水单；
 * 每轮办理输出：各膜柜完整性核定结论、半窗时还要等的试压段、
 * 独立产水柜与实际水量账（半窗核定期间保留）、保供计划与各点可接用水量及依据。
 */
export class Workbench {
  constructor(records) {
    this.records = structuredClone(records);
    // 联动限制：默认共用同一洁净缓冲的柜反洗窗不得重叠。
    this.interlocks = [{ sharedBuffer: true, forbidOverlappingWash: true }];
    this.orders = [];
  }

  /** 从 wire.json 形式的网关会话合并事件（与 records.events 取并集并去重）。 */
  ingestWireSessions(sessions) {
    const incoming = mergeSessions(sessions).map(e => e.record);
    const keyOf = e => JSON.stringify(e);
    const seen = new Set(this.records.events.map(keyOf));
    for (const event of incoming) {
      if (!seen.has(keyOf(event))) this.records.events.push(event);
    }
    return this.records.events.length;
  }

  /** 更换柜型：覆盖该柜的反洗、试压或独立支线参数。 */
  changeFilterConfig(filter, patch) {
    if (!this.records.filters?.[filter]) throw new Error(`未知柜型 ${filter}`);
    Object.assign(this.records.filters[filter], patch);
    return this.records.filters[filter];
  }

  /** 调整联动限制。 */
  setInterlock(rule) {
    this.interlocks = Array.isArray(rule) ? rule : [rule];
    return this.interlocks;
  }

  addOrder(order) {
    const id = order.id ?? `O${this.orders.length + 1}`;
    const stored = { id, ...order };
    this.orders.push(stored);
    return stored;
  }

  updateOrder(id, patch) {
    const order = this.orders.find(o => o.id === id);
    if (!order) throw new Error(`未知用水单 ${id}`);
    Object.assign(order, patch);
    return order;
  }

  removeOrder(id) {
    const before = this.orders.length;
    this.orders = this.orders.filter(o => o.id !== id);
    return this.orders.length < before;
  }

  /** 独立产水柜：带 independent 标记，完整性核定不影响其独立支线供水。 */
  independentProducers() {
    return Object.entries(this.records.filters ?? {})
      .filter(([, cfg]) => cfg.independent)
      .map(([device]) => {
        const rate = (this.records.inflows ?? [])
          .filter(i => i.source === device && i.eligibleFor?.includes('local'))
          .reduce((sum, i) => sum + i.confirmedPerTick, 0);
        return { device, rate, retained: true, basis: '独立低量支线，不参加共用缓冲试压，半窗核定期间继续保留' };
      });
  }

  /** 办理下一轮测试与恢复。 */
  runNextRound({ extendHold = 0 } = {}) {
    const devices = Object.keys(this.records.filters ?? {});
    const deviceReports = devices
      .filter(device => !this.records.filters[device].independent)
      .map(device => {
        const assessment = assessDevice(this.records.events, device);
        const flux = usableFlux(this.records.events, device);
        return {
          device,
          certified: assessment.certified,
          certifiedFits: assessment.certifiedFits,
          waitingFits: assessment.waitingFits,
          rejectedFits: assessment.rejectedFits,
          flux: flux.value,
          recoveredAfterWash: flux.recoveredAfterWash,
          awaiting: assessment.assessments
            .filter(a => a.status === 'waiting')
            .map(a => ({ fit: a.fit, awaitingSpan: a.awaitingSpan, reasons: a.reasons })),
          basis: assessment.assessments.flatMap(a => (a.status === 'certified' ? a.basis : a.reasons)),
        };
      });

    const enforceInterlock = this.interlocks.some(rule => rule.forbidOverlappingWash);
    const plan = planSupply(this.records, this.orders, { extendHold, enforceInterlock });
    if (enforceInterlock && plan.interlock) {
      plan.basis.push('联动限制禁止共用缓冲的柜反洗窗重叠');
    }

    const water = remainingWater(this.records);
    const outflows = actualOutflows(this.records);

    return {
      devices: deviceReports,
      independentProducers: this.independentProducers(),
      water,
      actualOutflows: outflows,
      orders: this.orders,
      plan: {
        feasible: plan.feasible,
        selectedWashes: plan.selectedWashes,
        extendHold,
        interlock: plan.interlock,
        breachTicks: plan.breachTicks,
        basis: plan.basis,
        endLevel: plan.endLevel,
      },
      halfWindow: deviceReports.some(r => r.waitingFits.length > 0),
    };
  }

  /** 某用水点当前可接的用水量及相应检查依据。 */
  currentOffer(point, span) {
    const deviceReports = Object.keys(this.records.filters ?? {})
      .filter(device => !this.records.filters[device].independent)
      .map(device => usableFlux(this.records.events, device));
    const certifiedFlux = Object.fromEntries(
      deviceReports.filter(r => r.value !== null).map(r => [r.device, r.value]),
    );
    const offer = acceptableVolume(this.records, point, { span, orders: this.orders, certifiedFlux });
    const checkBasis = deviceReports.flatMap(r => [
      `${r.device}：完整性合格膜组 [${r.certifiedFits.join(',') || '无'}]，等待膜组 [${r.waitingFits.join(',') || '无'}]`,
      ...r.basis,
    ]);
    return { ...offer, checkBasis };
  }
}

export async function buildWorkbench(folder = 'fixtures') {
  const { records } = await readInput(folder);
  return new Workbench(records);
}

const invokedDirectly = process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  const workbench = await buildWorkbench(process.argv[2]);
  const report = workbench.runNextRound();
  console.log(JSON.stringify(report, null, 2));
}
