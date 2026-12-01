/**
 * 保供计划与缓冲罐台账。
 *
 * 水量约定：
 * - buffer.start 为初始有效水位，min 为最低有效水位，reservePerTick 是每刻度刚性补水；
 * - 反洗按表执行（offers 给出可执行窗），反洗水量 filters[F].wash 在窗内逐刻度扣减；
 * - 试压占用 filters[F].test 的水量，试压窗内被占用、窗后释放，不视作耗水；
 * - 有效水位 = 账面水位 - 试压占用；跌破 min 即违约；
 * - inflows 中带 eligibleFor 的水只能供给指定用水点（D 为独立支线），
 *   其余进入共用洁净缓冲 K；
 * - 已承诺用水单是硬约束，任何方案令其断流即不可行；
 * - 允许先反洗后延长试压（extendHold），延长段继续占用试压水量。
 */

export function ticksIn(span) {
  const ticks = [];
  for (let t = span[0]; t < span[1]; t += 1) ticks.push(t);
  return ticks;
}

function covers(span, t) {
  return span[0] <= t && t < span[1];
}

/** 每刻度实际进入系统的水，按共享池（K）与独立池（如 local）分开。 */
export function inflowSchedule(records, until) {
  const rows = new Map();
  const ensure = t => {
    if (!rows.has(t)) rows.set(t, { t, shared: 0, local: 0, items: [] });
    return rows.get(t);
  };
  const { buffer = {}, inflows = [], events = [] } = records;
  for (let t = 0; t < until; t += 1) {
    if (buffer.reservePerTick) {
      ensure(t).shared += buffer.reservePerTick;
      ensure(t).items.push({ kind: 'reserve', amount: buffer.reservePerTick, confirmed: true });
    }
  }
  for (const inflow of inflows) {
    for (const t of ticksIn(inflow.span)) {
      if (t >= until) continue;
      const pool = inflow.eligibleFor?.includes('local') ? 'local' : 'shared';
      const row = ensure(t);
      row[pool] += inflow.confirmedPerTick;
      row.items.push({ kind: 'inflow', source: inflow.source, amount: inflow.confirmedPerTick, pool, confirmed: true });
    }
  }
  // 网关回报的产水实际进入缓冲罐（buffer-in），按窗均摊。
  for (const event of events) {
    if (event.kind !== 'buffer-in') continue;
    const perTick = event.vol / (event.span[1] - event.span[0]);
    for (const t of ticksIn(event.span)) {
      if (t >= until) continue;
      const row = ensure(t);
      row.shared += perTick;
      row.items.push({ kind: 'buffer-in', source: event.device, amount: perTick, confirmed: true });
    }
  }
  return rows;
}

/** 由试压日志推出每刻度被占用的试压水量（同柜重叠试压窗不重复占用）。 */
export function reservationSchedule(records, until) {
  const active = new Map();
  for (const event of records.events ?? []) {
    if (event.kind !== 'pressure' || !Number.isFinite(event.fit)) continue;
    const need = records.filters?.[event.device]?.test ?? 0;
    for (const t of ticksIn(event.span)) {
      if (t >= until) continue;
      if (!active.has(t)) active.set(t, new Map());
      active.get(t).set(event.device, Math.max(active.get(t).get(event.device) ?? 0, need));
    }
  }
  const rows = new Map();
  for (const [t, byDevice] of active) {
    rows.set(t, { t, amount: [...byDevice.values()].reduce((a, b) => a + b, 0), byDevice: [...byDevice.entries()] });
  }
  return rows;
}

function horizonOf(records, extra = []) {
  const ends = [];
  for (const offer of records.offers ?? []) ends.push(offer.span[1]);
  for (const inflow of records.inflows ?? []) ends.push(inflow.span[1]);
  for (const event of records.events ?? []) {
    if (event.span) ends.push(event.span[1]);
    if (Number.isFinite(event.at)) ends.push(event.at);
  }
  for (const span of extra) if (span) ends.push(span[1]);
  return Math.max(0, ...ends);
}

/**
 * 逐刻度台账仿真。
 * @param {object} records 合成记录
 * @param {object} plan { washes: 选中的反洗窗, orders: 用水单, extendHold }
 */
export function buildLedger(records, plan = {}) {
  const { washes = [], orders = [], extendHold = 0 } = plan;
  const holdSpans = extendHold > 0
    ? washes.map(w => ({ filter: w.filter, span: [w.span[1], w.span[1] + extendHold] }))
    : [];
  const until = horizonOf(records, [
    ...orders.map(o => o.span),
    ...holdSpans.map(h => h.span),
  ]);
  const inflows = inflowSchedule(records, until);
  const reservations = reservationSchedule(records, until);

  const washDraw = new Map();
  for (const wash of washes) {
    const perTick = (records.filters?.[wash.filter]?.wash ?? 0) / (wash.span[1] - wash.span[0]);
    for (const t of ticksIn(wash.span)) {
      washDraw.set(t, (washDraw.get(t) ?? 0) + perTick);
    }
  }
  // 延长试压段继续占用该柜试压水量。
  for (const hold of holdSpans) {
    for (const t of ticksIn(hold.span)) {
      const row = reservations.get(t) ?? { t, amount: 0, byDevice: [] };
      const need = records.filters?.[hold.filter]?.test ?? 0;
      if (!reservations.has(t)) reservations.set(t, row);
      row.amount += need;
      row.byDevice.push([hold.filter, need]);
    }
  }

  const buffer = records.buffer ?? { start: 0, min: 0 };
  let level = buffer.start ?? 0;
  let localLevel = 0;
  const ticks = [];
  const breaches = [];
  for (let t = 0; t < until; t += 1) {
    const inflow = inflows.get(t);
    const reservation = reservations.get(t)?.amount ?? 0;
    const sharedIn = inflow?.shared ?? 0;
    const localIn = inflow?.local ?? 0;
    const draw = washDraw.get(t) ?? 0;

    const sharedOrders = orders.filter(o => o.point !== 'local' && covers(o.span, t));
    const localOrders = orders.filter(o => o.point === 'local' && covers(o.span, t));
    const promised = sharedOrders.reduce((sum, o) => sum + o.perTick, 0);
    const localPromised = localOrders.reduce((sum, o) => sum + o.perTick, 0);

    level += sharedIn - draw - promised;
    localLevel += localIn - localPromised;
    const effective = level - reservation;

    const tickBreaches = [];
    if (effective < (buffer.min ?? 0)) {
      tickBreaches.push({ type: 'buffer-min', t, effective, min: buffer.min });
    }
    if (level < 0) tickBreaches.push({ type: 'overdraw', t, level });
    if (localLevel < 0) tickBreaches.push({ type: 'local-shortage', t, localLevel });
    breaches.push(...tickBreaches);

    ticks.push({
      t,
      sharedIn,
      localIn,
      washDraw: draw,
      promised,
      localPromised,
      reservation,
      level,
      localLevel,
      effective,
      breaches: tickBreaches,
    });
  }
  return { until, ticks, breaches, feasible: breaches.length === 0 };
}

/** 当前有效水位与剩余可承诺水量（扣掉试压占用与最低水位）。 */
export function remainingWater(records, at = null) {
  const until = at ?? horizonOf(records);
  const inflows = inflowSchedule(records, until);
  const reservations = reservationSchedule(records, until);
  const buffer = records.buffer ?? { start: 0, min: 0 };
  let level = buffer.start ?? 0;
  for (let t = 0; t < until; t += 1) {
    level += (inflows.get(t)?.shared ?? 0);
  }
  const occupied = reservations.get(until - 1)?.amount ?? 0;
  return {
    at: until,
    level,
    occupied,
    min: buffer.min ?? 0,
    effective: level - occupied,
    committable: Math.max(0, level - occupied - (buffer.min ?? 0)),
  };
}

/** 两反洗窗是否重叠（共用 K 的柜同时反洗即触发联动风险）。 */
export function overlappingWashes(washes) {
  for (let i = 0; i < washes.length; i += 1) {
    for (let j = i + 1; j < washes.length; j += 1) {
      if (washes[i].filter === washes[j].filter) continue;
      if (covers(washes[i].span, washes[j].span[0]) || covers(washes[j].span, washes[i].span[0])) {
        return { a: washes[i], b: washes[j] };
      }
    }
  }
  return null;
}

function combinations(optionsPerFilter) {
  let result = [[]];
  for (const options of optionsPerFilter) {
    const next = [];
    for (const prefix of result) {
      for (const option of options) next.push([...prefix, option]);
    }
    result = next;
  }
  return result;
}

/**
 * 枚举反洗安排并保供仿真。
 * 每台柜可跳过反洗或选择一个 offer 窗；extendHold 给出反洗后延长试压的刻度数。
 * enforceInterlock 为真时，共用缓冲柜反洗窗重叠的方案直接判不可行。
 */
export function planSupply(records, orders = [], { extendHold = 0, enforceInterlock = false } = {}) {
  const byFilter = new Map();
  for (const offer of records.offers ?? []) {
    if (!byFilter.has(offer.filter)) byFilter.set(offer.filter, []);
    byFilter.get(offer.filter).push(offer);
  }
  const optionsPerFilter = [...byFilter.values()].map(options => [null, ...options]);
  const candidates = combinations(optionsPerFilter).map(choice => choice.filter(Boolean));

  const evaluated = candidates.map(washes => {
    const ledger = buildLedger(records, { washes, orders, extendHold });
    const interlock = overlappingWashes(washes);
    const blockedByInterlock = Boolean(enforceInterlock && interlock);
    return {
      washes,
      interlock,
      extendHold,
      feasible: ledger.feasible && !blockedByInterlock,
      breachTicks: ledger.breaches.length + (blockedByInterlock ? 1 : 0),
      breaches: blockedByInterlock
        ? [...ledger.breaches, { type: 'interlock', ...interlock }]
        : ledger.breaches,
      endLevel: ledger.ticks.at(-1)?.level ?? records.buffer?.start ?? 0,
      lastWashEnd: Math.max(0, ...washes.map(w => w.span[1] + extendHold)),
      ledger,
    };
  });
  evaluated.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (a.breachTicks !== b.breachTicks) return a.breachTicks - b.breachTicks;
    if (a.lastWashEnd !== b.lastWashEnd) return a.lastWashEnd - b.lastWashEnd;
    return a.washes.length - b.washes.length;
  });

  const noWashLedger = buildLedger(records, { orders });
  const best = evaluated[0] ?? {
    washes: [],
    feasible: noWashLedger.feasible,
    ledger: noWashLedger,
    breachTicks: noWashLedger.breaches.length,
    breaches: noWashLedger.breaches,
    interlock: null,
    endLevel: noWashLedger.ticks.at(-1)?.level ?? records.buffer?.start ?? 0,
    lastWashEnd: 0,
  };
  return {
    feasible: best.feasible,
    selectedWashes: best.washes,
    interlock: best.interlock,
    extendHold,
    ledger: best.ledger,
    breachTicks: best.breachTicks,
    breaches: best.breaches,
    alternatives: evaluated.map(({ ledger, ...summary }) => summary),
    basis: planBasis(records, orders, best),
  };
}

function planBasis(records, orders, best) {
  const lines = [
    `初始有效水位 ${records.buffer?.start ?? 0}，最低有效水位 ${records.buffer?.min ?? 0}，每刻度刚性补水 ${records.buffer?.reservePerTick ?? 0}`,
  ];
  if (best.washes.length === 0) lines.push('本方案不安排反洗');
  for (const wash of best.washes) {
    lines.push(`${wash.filter} 在 [${wash.span.join(',')}] 反洗，耗水 ${records.filters?.[wash.filter]?.wash ?? 0}`);
  }
  if (best.interlock) lines.push(`联动风险：${best.interlock.a.filter} 与 ${best.interlock.b.filter} 反洗窗重叠，共用缓冲可能被耗光`);
  for (const order of orders) {
    lines.push(`用水单 ${order.id ?? order.point} 承诺 ${order.point} 每刻度 ${order.perTick}，窗 [${order.span.join(',')}]，断流即不可行`);
  }
  lines.push(best.feasible ? '全程有效水位不低于最低线，已承诺用水单不断流' : '存在违约刻度，方案不可行');
  return lines;
}

/**
 * 某用水点当前还可承接的用水量。
 * 共享点只能由完整性合格的膜柜供水（速率上限取合格柜 normalizedFlux 之和）；
 * local 点由独立支线 D 的确认来水承担。
 * @param certifiedFlux 由 integrity.usableFlux 汇总的合格速率 {device: rate}
 */
export function acceptableVolume(records, point, { span, orders = [], certifiedFlux = {}, localRate = null } = {}) {
  if (!Array.isArray(span) || span[1] <= span[0]) throw new Error('需要指定承诺窗 span');
  const ledger = buildLedger(records, { washes: [], orders });
  const buffer = records.buffer ?? { min: 0 };
  const baseline = new Map(ledger.ticks.map(row => [row.t, row]));

  if (point === 'local') {
    let rate = localRate;
    if (rate === null) {
      // 独立支线只有在承诺窗全程有确认来水时才可按该速率承诺，取窗内最差刻度。
      rate = Infinity;
      for (let t = span[0]; t < span[1]; t += 1) {
        const tickRate = (records.inflows ?? [])
          .filter(i => i.eligibleFor?.includes('local') && covers(i.span, t))
          .reduce((sum, i) => sum + i.confirmedPerTick, 0);
        rate = Math.min(rate, tickRate);
      }
      if (rate === Infinity) rate = 0;
    }
    return {
      point,
      perTick: rate,
      total: rate * (span[1] - span[0]),
      basis: [`独立支线在承诺窗全程的确认来水速率 ${rate}，不占共用缓冲 K`],
    };
  }

  // 共享点：在已承诺用水单之上，求保持有效水位不破 min 的最大均匀新增取水量。
  let cumulativeSlack = 0;
  let maxPerTick = Infinity;
  for (let k = 0; k < span[1] - span[0]; k += 1) {
    const t = span[0] + k;
    const row = baseline.get(t);
    if (!row) break;
    cumulativeSlack += row.effective - (buffer.min ?? 0);
    maxPerTick = Math.min(maxPerTick, cumulativeSlack / (k + 1));
  }
  const fluxCap = Object.entries(certifiedFlux)
    .filter(([device]) => records.filters?.[device]?.independent !== true)
    .reduce((sum, [, rate]) => sum + (rate ?? 0), 0);
  const perTick = Math.max(0, Math.min(maxPerTick === Infinity ? 0 : maxPerTick, fluxCap));
  const basis = [
    `承诺窗 [${span.join(',')}] 内缓冲台账保持有效水位 ≥ ${buffer.min ?? 0} 的均匀取水上限`,
    `合格膜柜通量速率上限 ${fluxCap}`,
    fluxCap <= 0 ? '没有完整性合格的膜组，共享点当前不可承接新用水单' : '取台账上限与合格通量速率的较小值',
  ];
  return { point, perTick, total: perTick * (span[1] - span[0]), fluxCap, basis };
}

/** 账上实际已发生的水量：网关确认来水、缓冲罐实收；received 只表示收到指令，不入实际账。 */
export function actualOutflows(records) {
  const actual = [];
  for (const inflow of records.inflows ?? []) {
    actual.push({
      kind: 'inflow',
      source: inflow.source,
      amount: inflow.confirmedPerTick * (inflow.span[1] - inflow.span[0]),
      pool: inflow.eligibleFor?.includes('local') ? 'local' : 'shared',
      confirmed: true,
      span: inflow.span,
    });
  }
  for (const event of records.events ?? []) {
    if (event.kind === 'buffer-in') {
      actual.push({ kind: 'buffer-in', source: event.device, amount: event.vol, pool: 'shared', confirmed: true, span: event.span });
    }
  }
  const receivedOnly = (records.events ?? []).filter(e => e.kind === 'received');
  return {
    actual,
    totalShared: actual.filter(a => a.pool === 'shared').reduce((s, a) => s + a.amount, 0),
    totalLocal: actual.filter(a => a.pool === 'local').reduce((s, a) => s + a.amount, 0),
    excludedCommands: receivedOnly.map(e => ({ device: e.device, action: e.action, at: e.at, reason: 'received 只确认收到，不代表实际水量' })),
  };
}
