/**
 * 膜柜完整性核定与可用通量。
 *
 * 规则来源（program.txt 与业务约定）：
 * - 试压合格要求旁通实关且完整覆盖连续 requiredHold（合成规程为 2）个单位；
 *   带旁通的压力保持不能证实膜本体。
 * - 完整性测试只对其参加的膜组（fit）以及测试后未改变的连接生效。
 * - 反洗后流量常恢复，但 normalizedFlux 只是同基准抽象通量，不等于膜本体完整。
 * - normalizedFlux 已完成压差与温度参考的同基准换算；未经同基准换算的原始读数
 *   用 normalizeFlux 显式折算后才可比较。
 * - 试压日志只到半窗时，核定返回 waiting，并给出还要等的连续时间段。
 */

/**
 * 显式同基准折算：参考温度下基准压差的归一通量。
 * normalizedFlux 读数视为已经完成该换算，此函数留给合成原始读数使用。
 */
export function normalizeFlux(rawFlux, { dP, refDP, temp, refTemp, viscosityRatio } = {}) {
  if (!Number.isFinite(rawFlux) || rawFlux < 0) throw new Error('原始通量必须是非负数');
  if (!Number.isFinite(dP) || dP <= 0) throw new Error('折算需要正压差 dP');
  if (!Number.isFinite(refDP) || refDP <= 0) throw new Error('折算需要正基准压差 refDP');
  let muRatio = viscosityRatio;
  if (muRatio === undefined) {
    if (!Number.isFinite(temp) || !Number.isFinite(refTemp)) {
      throw new Error('折算需要温度与参考温度，或直接给出 viscosityRatio');
    }
    // 显式线性粘度近似，避免内置无法核对的经验常数。
    muRatio = 1 - 0.02 * (temp - refTemp);
    if (muRatio <= 0) throw new Error('温度区间超出线性粘度近似的适用范围');
  }
  return rawFlux * (refDP / dP) * muRatio;
}

/** 半开区间 [a,b) 的长度。 */
function spanLength(span) {
  return span[1] - span[0];
}

/** 找出某膜组旁通实关的最早时刻；没有 closed 事件返回 null。 */
export function bypassClosedAt(events, device) {
  let closedAt = null;
  for (const event of events) {
    if (event.device !== device || event.port !== 'bypass') continue;
    if (event.kind === 'closed') closedAt = event.at;
    if (event.kind === 'opened' || event.kind === 'open') closedAt = null;
  }
  return closedAt;
}

/**
 * 测试结束后改变连接的事件：
 * 收到新的反洗动作，或测试结束刻度之后出现的阀口/测试口动作。
 * 边界刻度（at === span[1]）上的阀位动作仍算测试设置的一部分，用严格大于。
 */
function connectionChangedAfter(events, device, span) {
  return events.find(event => {
    if (event.device !== device) return false;
    if (event.kind === 'received' && event.action === 'wash' && event.at >= span[1]) return true;
    if (event.port !== undefined && event.at > span[1]) return true;
    return false;
  });
}

/**
 * 核定单个膜组。
 * @returns {{status:'certified'|'waiting'|'rejected', fit:number, window?:number[],
 *            awaitingSpan?:number[], reasons:string[], basis:string[]}}
 */
export function assessFit(events, device, fit, { now = null, requiredHold = 2 } = {}) {
  const horizon = now ?? Math.max(
    ...events.filter(e => e.device === device).map(e => e.span?.[1] ?? e.at ?? 0),
    0,
  );
  const basis = [];
  const closedAt = bypassClosedAt(events, device);
  if (closedAt === null) {
    const firstPressure = events.find(e => e.device === device && e.fit === fit && e.kind === 'pressure');
    return {
      status: 'waiting',
      fit,
      awaitingSpan: firstPressure ? [firstPressure.span[0], firstPressure.span[0] + requiredHold] : null,
      reasons: ['旁通未实关，带旁通的压力保持不能证实膜本体'],
      basis: [],
    };
  }
  basis.push(`旁通实关于刻度 ${closedAt}`);

  const pressures = events
    .filter(e => e.device === device && e.fit === fit && e.kind === 'pressure')
    .sort((a, b) => a.span[0] - b.span[0]);

  const certifiedWindow = pressures.find(e => {
    if (e.span[0] < closedAt || spanLength(e.span) < requiredHold) return false;
    if (e.span[1] > horizon) return false;
    return !connectionChangedAfter(events, device, e.span);
  });
  if (certifiedWindow) {
    basis.push(`试压窗 [${certifiedWindow.span.join(',')}] 在旁通实关后连续覆盖 ${requiredHold} 单位`);
    basis.push(`泄降区间 [${certifiedWindow.loss.join(',')}] 已记录`);
    const changed = connectionChangedAfter(events, device, certifiedWindow.span);
    if (!changed) basis.push('测试后未改变连接，结论对该膜组持续生效');
    return { status: 'certified', fit, window: certifiedWindow.span, reasons: [], basis };
  }

  // 没有合格窗：取旁通实关之后最后一段试压日志，判断还要等哪一段。
  const latest = [...pressures].reverse().find(e => e.span[1] > closedAt);
  if (!latest) {
    return {
      status: 'waiting',
      fit,
      awaitingSpan: [closedAt, closedAt + requiredHold],
      reasons: [`旁通已实关，但还没有膜组 ${fit} 的试压日志`],
      basis,
    };
  }
  const changed = connectionChangedAfter(events, device, latest.span);
  if (changed) {
    return {
      status: 'rejected',
      fit,
      reasons: [`测试窗 [${latest.span.join(',')}] 之后连接发生变更（${changed.kind}${changed.port ? '/' + changed.port : ''}），原结论失效，需要重新试压`],
      basis,
    };
  }
  const start = Math.max(latest.span[0], closedAt);
  const observed = Math.max(0, Math.min(latest.span[1], horizon) - start);
  const needUntil = start + requiredHold;
  return {
    status: 'waiting',
    fit,
    awaitingSpan: [start + observed, needUntil],
    reasons: [
      `试压日志只覆盖 ${observed} 单位，合格需要旁通实关后连续 ${requiredHold} 单位`,
      `还要等到刻度 ${needUntil}（等待段 [${start + observed},${needUntil}] 的试压日志）`,
    ],
    basis,
  };
}

/** 事件中出现过的膜组编号。 */
export function listFits(events, device) {
  return [...new Set(
    events.filter(e => e.device === device && Number.isFinite(e.fit)).map(e => e.fit),
  )].sort((a, b) => a - b);
}

/** 逐膜组核定整台膜柜。 */
export function assessDevice(events, device, options = {}) {
  const fits = listFits(events, device);
  if (fits.length === 0) {
    return { device, certifiedFits: [], waitingFits: [], rejectedFits: [], assessments: [], certified: false };
  }
  const assessments = fits.map(fit => assessFit(events, device, fit, options));
  return {
    device,
    certifiedFits: assessments.filter(a => a.status === 'certified').map(a => a.fit),
    waitingFits: assessments.filter(a => a.status === 'waiting').map(a => a.fit),
    rejectedFits: assessments.filter(a => a.status === 'rejected').map(a => a.fit),
    assessments,
    certified: assessments.every(a => a.status === 'certified'),
  };
}

/**
 * 膜柜当前可用通量。
 * normalizedFlux 事件没有 fit 字段时视为柜级读数，适用于该柜参加测试的膜组；
 * 只有完整性合格且测试后连接未变的膜组可以承接用水。
 */
export function usableFlux(events, device, options = {}) {
  const assessment = assessDevice(events, device, options);
  const fluxEvents = events
    .filter(e => e.device === device && e.kind === 'normalizedFlux')
    .sort((a, b) => b.span[1] - a.span[1]);
  const latest = fluxEvents[0];
  const basis = [];
  let value = null;
  let recoveredAfterWash = false;
  if (latest) {
    const wash = events.find(e => e.device === device && e.kind === 'received' && e.action === 'wash');
    recoveredAfterWash = Boolean(wash && wash.at < latest.span[0]);
    value = latest.value[latest.value.length - 1];
    basis.push(`最近 normalizedFlux 窗 [${latest.span.join(',')}] 末值 ${value}（已按压差与温度参考同基准换算）`);
    if (recoveredAfterWash) basis.push('流量在反洗后恢复，但恢复本身不证明膜本体完整');
  }
  return {
    device,
    value: assessment.certifiedFits.length > 0 ? value : null,
    certifiedFits: assessment.certifiedFits,
    waitingFits: assessment.waitingFits,
    rejectedFits: assessment.rejectedFits,
    recoveredAfterWash,
    assessment,
    basis: assessment.certifiedFits.length > 0
      ? basis.concat(assessment.assessments.filter(a => a.status === 'certified').flatMap(a => a.basis))
      : basis.concat(assessment.assessments.flatMap(a => a.reasons)),
  };
}
