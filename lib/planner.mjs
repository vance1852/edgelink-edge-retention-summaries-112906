/**
 * 补传规划：在有限上传字节内，优先申请“可证明能缩小未定区间”的原始片。
 *
 * 一个原始片的价值不是“看起来覆盖了不确定窗口”，而是鸽笼原理下，
 * 在不知道桶内分布时它至少能确定的未定采样数：
 *
 *   未定采样 N 分布在 Q 个仍可查询的序号中；
 *   片长 m 的连续段至少包含 max(0, m - (Q - N)) 个未定采样。
 *
 * 节点能力在规划阶段就生效：ack-only 不产生可上传字节、也不得当作已找回；
 * newer-half 只按较新半段计算价值与字节，剩余窗口继续列为未定。
 */
import {
  intersectSpan,
  mergeSpans,
  subtractSpans,
  spanHas,
  spanLength
} from './util.mjs';
import { sourceMapFor, summaryBounds } from './evidence.mjs';

export const FULFILLMENT_LABELS = {
  full: '完整返回',
  partial: '只返回部分',
  'newer-half': '只返回到较新半段',
  'ack-only': '只确认收到请求',
  none: '未返回'
};

export function fulfillmentLabel(kind) {
  return FULFILLMENT_LABELS[kind] ?? kind;
}

export function evictedSpansForSummaries(ledger, summary) {
  // 同一设备有多个校准代次、事件又没写明代次时，无法把删除窗口安全归属到
  // 某个代次；此时不做扣减，避免把仍可查询的序号误判成不可恢复。
  const generations = new Set(
    ledger.summaries
      .filter(item => item.device === summary.device)
      .map(item => item.calibration)
  );
  const events = ledger.evicted
    .filter(event => event.device === summary.device)
    .filter(event => {
      if (Number.isInteger(event.calibration)) return event.calibration === summary.calibration;
      return generations.size <= 1;
    })
    .map(event => event.span);
  return mergeSpans(events);
}

/**
 * 得到一条摘要的不确定性目标。
 * known / evicted 都不再是可申请位置，也不会被再次计入价值。
 */
export function uncertaintyTarget(summary, threshold, context, evictedSpans = []) {
  const bounds = summaryBounds(summary, threshold, context);
  const knownSet = new Set();
  const map = sourceMapFor(context, summary.device, summary.calibration);
  if (map) {
    for (const entry of map.ordinals.values()) {
      if (entry.conflict) continue;
      if (!spanHas(summary.span, entry.ordinal)) continue;
      knownSet.add(entry.ordinal);
    }
  }
  const evicted = [];
  for (const span of mergeSpans(evictedSpans)) {
    const overlap = intersectSpan(span, summary.span);
    if (!overlap) continue;
    for (let ordinal = overlap[0]; ordinal < overlap[1]; ordinal++) {
      if (!knownSet.has(ordinal)) evicted.push(ordinal);
    }
  }
  const evictedSet = new Set(evicted);
  const queryable = [];
  for (let ordinal = summary.span[0]; ordinal < summary.span[1]; ordinal++) {
    if (knownSet.has(ordinal) || evictedSet.has(ordinal)) continue;
    queryable.push(ordinal);
  }
  // N 只取“确定存在、但值未知”的跨阈值采样；没有计数说明的序号不算进来，
  // 免得把“可能存在”误当成“确定未知”，从而高估某片原始值的可证明价值。
  const N = bounds.straddleUnknown;
  const evictedCount = Math.min(evicted.length, N);
  const recoverableUnknownFloor = Math.max(0, N - evictedCount);
  return {
    summaryId: summary.id,
    device: summary.device,
    calibration: summary.calibration,
    span: summary.span,
    threshold,
    width: bounds.upper - bounds.lower,
    N,
    known: [...knownSet].sort((a, b) => a - b),
    evicted,
    queryable,
    queryableSet: new Set(queryable),
    recoverableUnknownFloor,
    bounds
  };
}

export function uncertaintyTargets(ledger, threshold = ledger.threshold) {
  return ledger.summaries
    .map(summary => uncertaintyTarget(summary, threshold, ledger.context, evictedSpansForSummaries(ledger, summary)))
    .filter(target => target.width > 0 && target.queryable.length > 0);
}

/** 连续段在目标可查询集合上的可证明价值（鸽笼）。 */
export function provableValue(segment, target) {
  const clipped = clipToQueryable(segment, target);
  let guaranteed = 0;
  const Q = target.queryable.length;
  const certainSlots = Math.max(0, Q - target.recoverableUnknownFloor);
  for (const piece of clipped) {
    const m = spanLength(piece);
    guaranteed += Math.max(0, m - certainSlots);
  }
  guaranteed = Math.min(guaranteed, target.recoverableUnknownFloor);
  return { segments: clipped, guaranteed };
}

export function clipToQueryable(span, target) {
  const pieces = [];
  let runStart = null;
  for (let ordinal = span[0]; ordinal <= span[1]; ordinal++) {
    const inside = ordinal < span[1] && target.queryableSet.has(ordinal);
    if (inside && runStart === null) runStart = ordinal;
    if (!inside && runStart !== null) {
      pieces.push([runStart, ordinal]);
      runStart = null;
    }
  }
  return pieces;
}

function byteRate(offer) {
  return offer.bytes / Math.max(1, spanLength(offer.span));
}

function costFor(offer, spans) {
  const length = spans.reduce((total, span) => total + spanLength(span), 0);
  if (length === 0 || offer.bytes === 0) return 0;
  return Math.max(1, Math.ceil(byteRate(offer) * length));
}

function nodeKind(node, device) {
  return node.devices?.[device]?.fulfillment ?? node.fulfillment ?? 'full';
}

function settleCandidate(candidate, kind, settlement) {
  // 价值只按实际会返回的序号计算；成本按返回序号的并集计费。
  const guaranteed = settlement.returned.reduce(
    (total, span) => total + provableValue(span, candidate.target).guaranteed,
    0
  );
  const cost = costFor(candidate.offer, settlement.returned);
  return {
    ...candidate,
    kind,
    settlement,
    guaranteed: Math.min(
      guaranteed,
      provableValue(candidate.segment, candidate.target).guaranteed
    ),
    cost,
    deferred: false
  };
}

/**
 * 把一段候选切成更小的子片，用于“预算只够办可证的一部分”。
 * 从较新端（较大序号）开始切，每个子片仍按节点能力重新结算。
 *
 * 为了不让大窗口产生 O(n) 个候选，这里只在“预算真正买得起的长度”附近取候选：
 * 每个 offer 的字节单价固定，所以按预算反推长度，取最大的几个可能长度即可。
 * 更短的子片不会带来更高的单位价值（鸽笼价值随长度单调增），没有必要穷举。
 */
function splitCandidates(candidate, kind) {
  const totalLength = candidate.segment[1] - candidate.segment[0];
  if (totalLength <= 1) return [];
  const perOrdinal = candidate.offer.bytes / Math.max(1, candidate.offer.span[1] - candidate.offer.span[0]);
  const affordableBudget = candidate.budgetHint;
  const subs = [];
  const seen = new Set([`${candidate.segment[0]}:${candidate.segment[1]}`]);
  // 候选长度：能买得起的最大长度，以及它往下几档（节点只返半段时可能需要更短）。
  const affordable = perOrdinal > 0
    ? Math.min(totalLength - 1, Math.floor(affordableBudget / perOrdinal))
    : totalLength - 1;
  const lengths = new Set();
  for (let back = 0; back < 4; back++) {
    const length = affordable - back;
    if (length >= 1 && length < totalLength) lengths.add(length);
  }
  // 预算极小或单价未知时，至少试一个序号，保证“只办可证的一部分”仍可发生。
  lengths.add(1);
  for (const length of [...lengths].sort((a, b) => b - a)) {
    const sub = [candidate.segment[1] - length, candidate.segment[1]];
    const key = `${sub[0]}:${sub[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const settlementSub = settleFulfillment(sub, kind);
    if (settlementSub.returned.length === 0) continue;
    const entry = settleCandidate(
      { ...candidate, segment: sub, parentSegment: candidate.segment },
      kind,
      settlementSub
    );
    if (entry.guaranteed <= 0) continue;
    entry.split = true;
    subs.push(entry);
  }
  return subs;
}

/**
 * 模拟节点回传能力。
 *  - full: 请求什么返回什么
 *  - newer-half / partial: 只从较新（较大序号）一端返回
 *  - ack-only: 只确认，无原始值
 */
export function settleFulfillment(span, kind = 'full', { coverage = 0.5 } = {}) {
  const [lo, hi] = span;
  if (kind === 'full') return { kind, returned: [[lo, hi]], unreturned: [] };
  if (kind === 'ack-only') return { kind, returned: [], unreturned: [[lo, hi]] };
  if (kind === 'newer-half' || kind === 'partial') {
    const length = hi - lo;
    // 单个序号无法再切半：能返回时至少返回 1 个。
    const returnedCount = length === 0
      ? 0
      : Math.min(length, Math.max(1, Math.floor(length * (1 - coverage))));
    const cut = hi - returnedCount;
    return {
      kind,
      returned: cut < hi ? [[cut, hi]] : [],
      unreturned: cut > lo ? [[lo, cut]] : []
    };
  }
  return { kind: 'none', returned: [], unreturned: [[lo, hi]] };
}

/**
 * 规划补传。
 *
 * @param ledger
 * @param {object} options
 *   threshold, budget, offers, node: {fulfillment, devices:{[device]:{fulfillment}}}
 */
export function planBackfill(ledger, {
  threshold = ledger.threshold,
  budget = ledger.budget,
  offers = ledger.offers,
  node = {},
  // 用于解释“为什么只办可证的一部分”：可另行传入请求上限，默认不额外限制。
  maxRequests = Infinity
} = {}) {
  const targets = uncertaintyTargets(ledger, threshold);

  // 候选片段以 (offer, 目标) 为粒度，但不跨目标合并 span，便于分别说明价值。
  const candidates = [];
  const seen = new Set();
  const coverageNotes = [];
  for (const [offerIndex, offer] of offers.entries()) {
    const deviceTargets = targets.filter(
      target => target.device === offer.device &&
        (offer.calibration == null || offer.calibration === target.calibration)
    );
    let overlapsTarget = false;
    let produced = false;
    for (const target of deviceTargets) {
      const overlap = intersectSpan(offer.span, target.span);
      if (!overlap) continue;
      overlapsTarget = true;
      for (const segment of clipToQueryable(overlap, target)) {
        produced = true;
        const key = `${offerIndex}\u0000${target.summaryId}\u0000${segment.join(':')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({ offer, offerIndex, target, segment });
      }
    }
    if (!produced) {
      coverageNotes.push({
        offerIndex,
        device: offer.device,
        span: offer.span,
        bytes: offer.bytes,
        reason: overlapsTarget
          ? '该片覆盖的序号都已有精确原值或被标记 evicted，无法再缩小未定区间'
          : '该片不与任何仍有未定性的摘要窗口相交'
      });
    }
  }

  // 先按节点能力结算，只有实际会返回的部分才有价值与成本。
  const prepared = [];
  for (const candidate of candidates) {
    const kind = nodeKind(node, candidate.offer.device);
    const settlement = settleFulfillment(candidate.segment, kind);
    if (settlement.returned.length === 0) {
      prepared.push({ ...candidate, kind, settlement, guaranteed: 0, cost: 0, deferred: true });
      continue;
    }
    const entry = settleCandidate(candidate, kind, settlement);
    candidate.budgetHint = budget;
    prepared.push(entry);
    // 预算是有限的：整段买不起时，允许切出一段仍能证明有意的子片。
    // 只从较新端切（节点若只给半段，也是给较新端），并保留切分后的结算。
    for (const sub of splitCandidates(candidate, kind)) prepared.push(sub);
  }

  prepared.sort((a, b) => {
    if (a.deferred !== b.deferred) return a.deferred ? 1 : -1;
    const ratioA = a.cost === 0 ? Infinity : a.guaranteed / a.cost;
    const ratioB = b.cost === 0 ? Infinity : b.guaranteed / b.cost;
    if (ratioB !== ratioA) return ratioB - ratioA;
    if (b.guaranteed !== a.guaranteed) return b.guaranteed - a.guaranteed;
    return a.offerIndex - b.offerIndex || a.segment[0] - b.segment[0];
  });

  const spentSpansByOffer = new Map();
  const claimedByTarget = new Map();
  const selected = [];
  const declined = [];
  // 同一 offer + 同一目标只保留一条拒绝解释；切片产生的整段/子片是同一族。
  const declinedFamilies = new Set();
  let totalBytes = 0;

  const decline = (candidate, reason) => {
    const family = `${candidate.offerIndex}\u0000${candidate.target.summaryId}`;
    if (declinedFamilies.has(family)) return;
    declinedFamilies.add(family);
    declined.push({
      device: candidate.offer.device,
      span: candidate.parentSegment ?? candidate.segment,
      bytes: candidate.cost,
      value: candidate.guaranteed,
      reason
    });
  };

  for (const candidate of prepared) {
    if (candidate.deferred) {
      decline(
        candidate,
        candidate.kind === 'ack-only'
          ? '节点只确认请求，不返回原始值；申请该片不会实质缩小不确定性'
          : '节点无法返回该片'
      );
      continue;
    }
    if (candidate.guaranteed <= 0) {
      decline(candidate, '无法证明会缩小任何未定区间');
      continue;
    }
    const claimed = claimedByTarget.get(candidate.target.summaryId) ?? [];
    if (claimed.some(segment => segment[0] <= candidate.segment[1] && candidate.segment[0] <= segment[1])) {
      // 同族切片被整段覆盖属于预期，不属于“值得报告的拒绝”。
      if (!candidate.split) decline(candidate, '该段已被其它申请覆盖，重复申请不增加证据');
      continue;
    }
    if (selected.length >= maxRequests) {
      decline(candidate, `本轮请求数已达上限 ${maxRequests}，只办理可证的一部分`);
      continue;
    }
    // 同一 offer 上不同目标可能共享同一段物理字节：
    // 上传预算按“实际返回序号的并集”计费，不因多个摘要共用而重复收取。
    const already = spentSpansByOffer.get(candidate.offerIndex) ?? [];
    const next = mergeSpans([...already, ...candidate.settlement.returned]);
    const delta = Math.max(0, costFor(candidate.offer, next) - costFor(candidate.offer, already));
    if (totalBytes + delta > budget) {
      decline(candidate, `超出本轮上传预算（需 ${delta}，剩余 ${budget - totalBytes}）`);
      continue;
    }
    claimedByTarget.set(candidate.target.summaryId, claimed.concat([candidate.segment]));
    spentSpansByOffer.set(candidate.offerIndex, next);
    totalBytes += delta;
    selected.push({ ...candidate, charged: delta });
  }

  const requests = buildRequests(selected, node);
  const remaining = buildRemaining(targets, claimedByTarget, offers);

  return {
    threshold,
    budget,
    totalBytes,
    withinBudget: totalBytes <= budget,
    targets: targets.map(target => ({
      summaryId: target.summaryId,
      device: target.device,
      calibration: target.calibration,
      span: target.span,
      uncertainWidth: target.width,
      uncertainSamples: target.N,
      recoverableUnknownFloor: target.recoverableUnknownFloor,
      queryable: target.queryable,
      known: target.known,
      evicted: target.evicted
    })),
    requests,
    declined,
    coverageNotes,
    remaining,
    nodes: node
  };
}

function buildRequests(selected, node) {
  const groups = new Map();
  for (const candidate of selected) {
    const key = candidate.offerIndex;
    const group = groups.get(key) ?? {
      offer: candidate.offer,
      offerIndex: key,
      kind: nodeKind(node, candidate.offer.device),
      candidates: []
    };
    group.candidates.push(candidate);
    groups.set(key, group);
  }
  const requests = [];
  for (const group of [...groups.values()].sort((a, b) => a.offerIndex - b.offerIndex)) {
    const requested = mergeSpans(group.candidates.map(candidate => candidate.segment));
    const settlements = group.candidates.map(candidate => ({
      targetId: candidate.target.summaryId,
      segment: candidate.segment,
      ...candidate.settlement
    }));
    const returned = mergeSpans(settlements.flatMap(item => item.returned));
    const unreturned = mergeSpans(settlements.flatMap(item => item.unreturned));
    // 多个摘要共用同一 offer 时，上传字节按返回序号并集计一次。
    const cost = costFor(group.offer, returned);
    const guaranteed = group.candidates.reduce((total, candidate) => total + candidate.guaranteed, 0);
    requests.push({
      device: group.offer.device,
      calibration: group.offer.calibration ?? null,
      offerIndex: group.offerIndex,
      fulfillment: group.kind,
      fulfillmentLabel: fulfillmentLabel(group.kind),
      requestedSpan: requested,
      returnedSpan: returned,
      unreturnedSpan: unreturned,
      bytesRequested: cost,
      bytesCharged: cost,
      guaranteedUncertainSamples: guaranteed,
      settledByTarget: settlements.map(item => ({
        summaryId: item.targetId,
        requested: item.segment,
        returned: item.returned,
        unreturned: item.unreturned
      })),
      note: unreturned.length
        ? group.kind === 'ack-only'
          ? '节点只确认请求；整个窗口仍算未找回'
          : '节点只返回部分窗口；未返回部分仍算未找回'
        : null
    });
  }
  return requests;
}

function buildRemaining(targets, claimedByTarget, offers) {
  return targets.map(target => {
    const claimed = mergeSpans(claimedByTarget.get(target.summaryId) ?? []);
    // “待补的确切范围”只包括仍可查询、又尚未申请的序号；
    // 已被原值确定或 evicted 的部分单独列出，不能混在待补窗口里。
    const queryable = mergeSpans(
      target.queryable.reduce((runs, ordinal) => {
        const last = runs.at(-1);
        if (last && ordinal === last[1]) last[1] = ordinal + 1;
        else runs.push([ordinal, ordinal + 1]);
        return runs;
      }, [])
    );
    const remainingSpan = queryable.flatMap(span => subtractSpans(span, claimed));
    const nonQueryable = subtractSpans(target.span, queryable);
    // 没有 offer 覆盖的待补序号：不是“预算不够”，而是当前网关根本没提供这段，
    // 运维需要知道它无法通过这一轮补传解决。
    const unrequestable = remainingSpan.filter(span =>
      !offers.some(offer =>
        offer.device === target.device &&
        (offer.calibration == null || offer.calibration === target.calibration) &&
        intersectSpan(offer.span, span)
      )
    );
    return {
      summaryId: target.summaryId,
      device: target.device,
      calibration: target.calibration,
      uncertainWidth: target.width,
      requestedSpan: claimed,
      remainingSpan,
      unrequestableSpan: unrequestable,
      evictedOrdinals: target.evicted,
      knownOrdinals: target.known,
      unavailableSpan: nonQueryable,
      note: !remainingSpan.length
        ? '可查询部分均已申请；不可查询部分见 unavailableSpan'
        : unrequestable.length
          ? '仍有待补序号没有对应的网关原始片，需换来源或等新报价'
          : '仍有未申请的可查询序号，见 remainingSpan'
    };
  });
}

/**
 * 复核节点回执：只接受 returnedSpan 内的值；其余记为越权或不可用。
 */
export function applyBackfill(ledger, request, payload) {
  if (!payload || !Array.isArray(payload.values)) {
    throw new Error('补传回执缺少 values');
  }
  if (!Array.isArray(payload.span) || payload.span[1] - payload.span[0] !== payload.values.length) {
    throw new Error('补传回执的 span 与 values 数不一致');
  }
  const entries = payload.values.map((value, index) => ({
    ordinal: payload.span[0] + index,
    value
  }));
  const allowed = request.returnedSpan ?? [];
  const accepted = [];
  const rejected = [];
  for (const entry of entries) {
    if (allowed.some(span => spanHas(span, entry.ordinal))) accepted.push(entry);
    else rejected.push(entry);
  }
  const event = {
    device: request.device,
    span: [payload.span[0], payload.span[1]],
    kind: 'source',
    base: payload.base ?? 0,
    calibration: request.calibration ?? undefined,
    values: [...payload.values],
    origin: { source: 'backfill', request: request.offerIndex }
  };
  return { event, accepted, rejected, usable: rejected.length === 0 };
}

/**
 * 只把被接受的部分作为真正的新证据：越权部分不能用来改正报告。
 * 返回可以作为 source 事件追加的区间与值。
 */
export function acceptedSourceEvent(application, { device, calibration }) {
  const accepted = application.accepted;
  if (accepted.length === 0) return null;
  const pieces = [];
  let start = accepted[0].ordinal;
  let values = [accepted[0].value];
  for (let i = 1; i < accepted.length; i++) {
    const entry = accepted[i];
    if (entry.ordinal === accepted[i - 1].ordinal + 1) {
      values.push(entry.value);
    } else {
      pieces.push({ span: [start, accepted[i - 1].ordinal + 1], values });
      start = entry.ordinal;
      values = [entry.value];
    }
  }
  pieces.push({ span: [start, accepted.at(-1).ordinal + 1], values });
  return pieces.map(piece => ({
    device,
    span: piece.span,
    kind: 'source',
    base: application.event.base ?? 0,
    calibration,
    values: piece.values,
    origin: application.event.origin
  }));
}
