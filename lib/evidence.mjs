/**
 * 证据核心：关系分类、阈值边界、矛盾检测、原始片补证。
 *
 * 核心原则：
 *  - 从不把直方图桶中心、bbox 均值或任何插值当成原值。
 *  - 同一 (device, calibration) 的 span 表示采样序号窗口，一个序号至多一个采样。
 *  - 每条摘要对阈值只能给出“可证明的上下界”；合并只在序号空间做集合运算，
 *    不做计数相加，除非证明两组强证据覆盖的是不相交的序号。
 */
import {
  canonical,
  intersectSpan,
  mergeSpans,
  sameSpan,
  spanHas,
  formatSpan,
  sum
} from './util.mjs';

export const GATEWAY_BY_FORMAT = { hist: 'G1', bbox: 'G2' };

export function gatewayOfSummary(summary) {
  return GATEWAY_BY_FORMAT[summary.format] ?? null;
}

/* ------------------------------------------------------------------ *
 * 重复上传与关系
 * ------------------------------------------------------------------ */

/** 同一摘要内容（忽略 id 与 provenance）就是重复上传。 */
export function dedupeSummaries(summaries) {
  const byContent = new Map();
  const unique = [];
  const duplicates = [];
  for (const summary of summaries) {
    const previous = byContent.get(summary.contentKey);
    if (previous) {
      previous.occurrences.push({ id: summary.id, origin: summary.origin });
      duplicates.push({
        kind: 'summary-duplicate',
        contentKey: summary.contentKey,
        kept: previous.id,
        repeated: summary.id,
        origin: summary.origin
      });
      continue;
    }
    const kept = { ...summary, occurrences: [{ id: summary.id, origin: summary.origin }] };
    byContent.set(summary.contentKey, kept);
    unique.push(kept);
  }
  return { summaries: unique, duplicates };
}

export function dedupeEvents(events) {
  const byKey = new Map();
  const unique = [];
  const duplicates = [];
  for (const event of events) {
    const key = eventKey(event);
    const previous = byKey.get(key);
    if (previous) {
      previous.occurrences.push({ origin: event.origin });
      duplicates.push({
        kind: 'event-duplicate',
        key,
        kept: previous,
        repeated: event,
        origin: event.origin
      });
      continue;
    }
    const kept = { ...event, occurrences: [{ origin: event.origin }] };
    byKey.set(key, kept);
    unique.push(kept);
  }
  return { events: unique, duplicates };
}

/**
 * 事件身份。source 事件的身份是“设备 + 代次 + 序号 + 值”，不含 base：
 * span 已是采样序号，base 只是附带元数据。同一序号两个不同值由
 * buildSourceMaps 报为矛盾，而不是当作新增记录。
 */
export function eventKey(event) {
  if (event.kind === 'source') {
    return canonical({
      kind: 'source',
      device: event.device,
      calibration: event.calibration ?? null,
      span: event.span,
      values: event.values
    });
  }
  return canonical({ kind: event.kind, device: event.device, span: event.span });
}

/** 同一设备、同代次、同 span 但内容不同的两个摘要。 */
export function findConflicts(summaries) {
  const conflicts = [];
  const bySpan = new Map();
  for (const summary of summaries) {
    const key = canonical([summary.device, summary.calibration, summary.span]);
    bySpan.set(key, (bySpan.get(key) ?? []).concat(summary));
  }
  for (const list of bySpan.values()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        if (a.contentKey === b.contentKey) continue;
        const detail = crossFormatCountCheck(a, b);
        // 能互相印证的同窗口摘要不是矛盾；只有检查失败或无法检查时才报告。
        if (detail.checkable && detail.consistent !== false) continue;
        conflicts.push({
          kind: 'count-conflict',
          a: a.id,
          b: b.id,
          device: a.device,
          calibration: a.calibration,
          span: a.span,
          formats: [a.format, b.format],
          detail
        });
      }
    }
  }
  return conflicts;
}

/**
 * 两条同窗口摘要的计数一致性。
 *
 * 关键前提：一个摘要的某一行只说明“这一数值区间里有 count 个采样”，
 * 并不保证它描述了窗口里的全部采样（老网关可能只留一段直方图）。
 * 因此只使用在部分覆盖下仍然成立的两条推理：
 *
 *  1. 包含：若内层摘要的若干行完全落在外层摘要的一行内，
 *     它们计数之和不能超过外层该行的计数。
 *  2. 不相交打包：把两份摘要的所有行看成数值轴上的区间，
 *     任选一组两两不相交的行，其计数之和不能超过窗口的序号总数。
 *
 * 这些是可靠的必要条件；它们不会因为“某段没被描述”而误报矛盾。
 */
export function crossFormatCountCheck(a, b) {
  const spanLength = Math.min(
    a.span[1] - a.span[0],
    b.span[1] - b.span[0]
  );
  const checks = [];

  for (const [inner, outer, dir] of [[a, b, `${a.id}→${b.id}`], [b, a, `${b.id}→${a.id}`]]) {
    for (const outerRow of outer.rows) {
      let inside = 0;
      const members = [];
      for (const innerRow of inner.rows) {
        if (innerRow.lo >= outerRow.lo && innerRow.hi <= outerRow.hi) {
          inside += innerRow.count;
          members.push([innerRow.lo, innerRow.hi, innerRow.count]);
        }
      }
      if (inside > outerRow.count) {
        checks.push({
          kind: 'containment',
          direction: dir,
          outerRow: [outerRow.lo, outerRow.hi, outerRow.count],
          innerRows: members,
          sum: inside
        });
      }
    }
  }

  const allRows = [
    ...a.rows.map(row => ({ ...row, from: a.id })),
    ...b.rows.map(row => ({ ...row, from: b.id }))
  ];
  const packed = maxDisjointRowSum(allRows);
  if (packed > spanLength) {
    checks.push({
      kind: 'disjoint-overflow',
      packed,
      spanLength,
      reason: `两两不相交的行计数之和 ${packed} 超过窗口序号数 ${spanLength}`
    });
  }

  return checks.length
    ? { checkable: true, consistent: false, checks }
    : { checkable: true, consistent: true };
}

/** 数值轴上两两不相交的行的最大计数之和（加权区间调度）。 */
export function maxDisjointRowSum(rows) {
  const items = [...rows].sort((x, y) => x.hi - y.hi || x.lo - y.lo);
  const dp = new Array(items.length + 1).fill(0);
  for (let k = 1; k <= items.length; k++) {
    const item = items[k - 1];
    let j = k - 1;
    while (j > 0 && items[j - 1].hi > item.lo) j--;
    dp[k] = Math.max(dp[k - 1], dp[j] + item.count);
  }
  return dp[items.length];
}

export const RELATION_LABELS = {
  duplicate: '同次采样重复上传',
  'same-window-compatible': '同一窗口、两种摘要互相印证',
  'same-window-conflict': '同一窗口证据矛盾',
  'incomparable-format': '格式不同、只能分别给界',
  'partial-overlap': '采样范围部分交叠',
  'value-count-conflict': '计数与原始值矛盾',
  'new-record': '确实新增的记录',
  'different-generation': '校准代次不同，不可合并',
  'different-device': '设备不同'
};

/**
 * 分类所有摘要对。判定顺序很重要：
 * 跨设备/跨代次先排除；同内容=重复；同窗口不同内容=矛盾；
 * 不同格式=只能分别给界；同格式但载荷不同=部分交叠，不合并。
 */
export function classifyRelations(summaries) {
  const relations = [];
  for (let i = 0; i < summaries.length; i++) {
    for (let j = i + 1; j < summaries.length; j++) {
      const a = summaries[i];
      const b = summaries[j];
      const overlap = intersectSpan(a.span, b.span);
      const sameDevice = a.device === b.device;
      const sameGeneration = sameDevice && a.calibration === b.calibration;
      let kind;
      if (!sameDevice) kind = 'different-device';
      else if (!sameGeneration) kind = 'different-generation';
      else if (a.contentKey === b.contentKey) kind = 'duplicate';
      else if (sameSpan(a.span, b.span)) {
        const detail = crossFormatCountCheck(a, b);
        kind = detail.checkable && detail.consistent === true
          ? 'same-window-compatible'
          : 'same-window-conflict';
      } else if (!overlap) kind = 'new-record';
      else if (a.format !== b.format) kind = 'incomparable-format';
      else kind = 'partial-overlap';
      relations.push({
        a: a.id,
        b: b.id,
        device: sameDevice ? a.device : null,
        devices: [a.device, b.device],
        calibration: sameGeneration ? a.calibration : null,
        kinds: [gatewayOfSummary(a), gatewayOfSummary(b)],
        sameDevice,
        sameGeneration,
        kind,
        label: RELATION_LABELS[kind],
        overlap,
        overlapText: overlap ? formatSpan(overlap) : null,
        detail:
          kind === 'same-window-conflict' || kind === 'same-window-compatible'
            ? crossFormatCountCheck(a, b)
            : undefined
      });
    }
  }
  return relations;
}

/* ------------------------------------------------------------------ *
 * 原始值上下文
 * ------------------------------------------------------------------ */

/**
 * 汇集所有 source 值，按 (device, calibration, 序号) 建表。
 * 同一序号出现两个不同的值，是证据矛盾；该序号不用于补证。
 */
export function buildSourceMaps(events, summaries) {
  const maps = new Map();
  const conflicts = [];
  const ambiguous = [];
  for (const event of events) {
    if (event.kind !== 'source') continue;
    let calibration = event.calibration;
    if (calibration === null || calibration === undefined) {
      const generations = new Set(
        summaries.filter(summary => summary.device === event.device).map(summary => summary.calibration)
      );
      if (generations.size !== 1) {
        ambiguous.push({ event, reason: '无法唯一确定 source 事件所属校准代次' });
        continue;
      }
      calibration = [...generations][0];
    }
    const key = `${event.device}\u0000${calibration}`;
    const map = maps.get(key) ?? { device: event.device, calibration, ordinals: new Map(), events: [] };
    map.events.push(event);
    for (let offset = 0; offset < event.values.length; offset++) {
      const ordinal = event.span[0] + offset;
      const value = event.values[offset];
      const existing = map.ordinals.get(ordinal);
      if (existing && existing.value !== value) {
        conflicts.push({
          kind: 'source-ordinal-conflict',
          device: event.device,
          calibration,
          ordinal,
          values: [existing.value, value],
          events: [existing.event, event]
        });
        existing.conflict = true;
      } else if (!existing) {
        map.ordinals.set(ordinal, { ordinal, value, event, conflict: false });
      }
    }
    maps.set(key, map);
  }
  return { maps, conflicts, ambiguous };
}

export function sourceMapFor(context, device, calibration) {
  return context.sourceMaps.maps.get(`${device}\u0000${calibration}`) ?? null;
}

/** 某摘要 span 内、已由原始值确定、且没有冲突的序号。 */
export function knownOrdinalsForSummary(summary, context) {
  const map = sourceMapFor(context, summary.device, summary.calibration);
  if (!map) return [];
  return [...map.ordinals.values()]
    .filter(entry => !entry.conflict && spanHas(summary.span, entry.ordinal))
    .sort((a, b) => a.ordinal - b.ordinal);
}

/** evicted 的序号：网关已明说原件不在了，任何请求都不该被当成可找回。 */
export function evictedSpansFor(device, calibration, events, summaries) {
  const spans = [];
  for (const event of events) {
    if (event.kind !== 'evicted' || event.device !== device) continue;
    let eventCalibration = event.calibration;
    if (eventCalibration === null || eventCalibration === undefined) {
      const generations = new Set(
        summaries.filter(summary => summary.device === device).map(summary => summary.calibration)
      );
      // 无法唯一归属代次时，宁可把它当作“设备级不可恢复”，
      // 也不要错误地把它从某个代次的待补窗口里删掉。
      if (generations.size > 1) {
        if (calibration === undefined) spans.push(event.span);
        continue;
      }
      eventCalibration = generations.size === 1 ? [...generations][0] : null;
    }
    if (calibration !== undefined && eventCalibration !== calibration) continue;
    spans.push(event.span);
  }
  return mergeSpans(spans);
}

/* ------------------------------------------------------------------ *
 * 单摘要阈值边界
 * ------------------------------------------------------------------ */

function rowIndexForValue(rows, value) {
  // 行按 lo 排序且不重叠
  let lo = 0;
  let hi = rows.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = rows[mid];
    if (value < row.lo) hi = mid - 1;
    else if (value >= row.hi) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * 计算一条摘要对阈值 >= t 的可证明上下界。
 *
 * 返回的 lower/upper 是“这条摘要覆盖的采样中达到阈值的次数”，
 * 不是任何近似值。straddleRows 记录无法拆分的桶/区间。
 */
export function summaryBounds(summary, threshold, context = null) {
  const rows = summary.rows.map(row => ({
    ...row,
    knownAbove: 0,
    knownBelow: 0,
    sourceOutOfRange: []
  }));
  let guaranteedAbove = 0;
  let guaranteedBelow = 0;
  const contradictions = [];

  const known = context ? knownOrdinalsForSummary(summary, context) : [];
  const accounted = sum(rows.map(row => row.count));
  const fullyAccounted = accounted === summary.span[1] - summary.span[0];
  const unplaced = [];
  for (const entry of known) {
    const index = rowIndexForValue(rows, entry.value);
    if (index === -1) {
      // 摘要可能只保留一段值域（老网关“只留一段的直方图”），
      // 值落在所有行之外未必矛盾；只有计数已填满 span（每个序号都被计入某行）时，
      // 才说明这条原值与摘要无法同时成立。
      // 但无论是否矛盾，这条原值都是已确定的事实，必须计入上下界。
      if (fullyAccounted) {
        contradictions.push({
          kind: 'source-outside-summary-range',
          summaryId: summary.id,
          ordinal: entry.ordinal,
          value: entry.value,
          format: summary.format,
          rows: summary.rows.map(row => [row.lo, row.hi])
        });
      }
      unplaced.push({ ordinal: entry.ordinal, value: entry.value });
      continue;
    }
    if (entry.value >= threshold) rows[index].knownAbove += 1;
    else rows[index].knownBelow += 1;
  }

  for (const row of rows) {
    const knownInRow = row.knownAbove + row.knownBelow;
    if (knownInRow > row.count) {
      contradictions.push({
        kind: 'source-exceeds-row-count',
        summaryId: summary.id,
        row: [row.lo, row.hi, row.count],
        known: knownInRow
      });
      // 只能按行计数封顶，不改变已知事实的上下界含义
    }
    if (row.lo >= threshold) {
      guaranteedAbove += row.count;
    } else if (row.hi <= threshold) {
      guaranteedBelow += row.count;
    } else {
      // 跨阈值行：已知值分别计入，残差未知
      guaranteedAbove += row.knownAbove;
      guaranteedBelow += row.knownBelow;
    }
  }

  const total = sum(rows.map(row => row.count));
  // 老网关可能只保留一段直方图：span 内有些序号没有被任何行计入。
  // 这些序号最多各有一个采样，且其值未知 —— 不能默认它们“没有采样”，
  // 否则会把上界压得比证据允许的更窄（精确但不可信）。
  //
  // 反过来，值落在所有行之外、但原值已确定的序号，是精确事实。
  const spanLength = summary.span[1] - summary.span[0];
  const unaccounted = Math.max(0, spanLength - total - unplaced.length);
  const unplacedAbove = unplaced.filter(item => item.value >= threshold).length;
  const unplacedBelow = unplaced.length - unplacedAbove;
  const provableAbove = guaranteedAbove + unplacedAbove;
  const provableBelow = guaranteedBelow + unplacedBelow;
  const lower = provableAbove;
  // 每个序号至多一个采样：上界 = 序号总数 - 已证明未达标的次数。
  const upper = Math.max(lower, spanLength - provableBelow);
  const straddles = rows
    .filter(row => row.lo < threshold && threshold < row.hi)
    .map(row => ({
      row: [row.lo, row.hi, row.count],
      knownAbove: row.knownAbove,
      knownBelow: row.knownBelow,
      unknown: Math.max(0, row.count - row.knownAbove - row.knownBelow)
    }));
  // 两件不同的事：
  //  - straddleUnknown：跨阈值行里确定存在、但值未知的采样（鸽笼推导只对这部分成立）；
  //  - unaccounted：span 内完全没有计数说明的序号，可能有一个未知采样，也可能为空。
  // upper - lower 的宽度包含两者，但补传的“可证明价值”只能用前者。
  const straddleUnknown = sum(straddles.map(item => item.unknown));
  const ambiguousMass = straddleUnknown + unaccounted;
  const exact = lower === upper;

  return {
    summaryId: summary.id,
    device: summary.device,
    calibration: summary.calibration,
    gateway: gatewayOfSummary(summary),
    format: summary.format,
    span: summary.span,
    total,
    unaccounted,
    straddleUnknown,
    unplaced: unplaced.sort((a, b) => a.ordinal - b.ordinal),
    lower,
    upper,
    provableAbove,
    provableBelow,
    exact,
    status: exact ? (lower === 0 ? 'exact-zero' : 'exact') : 'range',
    ambiguousMass,
    straddles,
    contradictions
  };
}

/* ------------------------------------------------------------------ *
 * 设备 / 代次 / 总体
 * ------------------------------------------------------------------ */

function groupSummaries(summaries) {
  const groups = new Map();
  for (const summary of summaries) {
    const key = `${summary.device}\u0000${summary.calibration}`;
    const group = groups.get(key) ?? {
      device: summary.device,
      calibration: summary.calibration,
      summaries: []
    };
    group.summaries.push(summary);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * 在一组摘要上求“可证明达标次数”的上下界。
 *
 * 不把重叠摘要的计数直接相加：重叠部分描述的是同一批序号。
 * 正确做法是把 span 看成序号区间，只在序号不重叠时相加：
 *
 *  - lower：选取一组两两不重叠的摘要，把各自可证明的达标次数相加，取最大
 *    （同一批序号重复计入会高估，所以用区间调度而不是全加）。
 *  - upper：选取一组两两不重叠的摘要，把各自可证明的“未达标”次数相加，
 *    得到并集上“至少有多少未达标”的可靠下界，再用序号总数扣除。
 *  - 完全落在所有摘要窗口之外的原始值是精确值，按条数计入达标/未达标。
 *  - 窗口内的原始值已包含在各摘要的摘要边界里（summaryBounds 已计入），
 *    这里再取 max 只为防止某条摘要漏掉它，不会跨摘要求和。
 */
export function unionBounds(summaries, threshold, context) {
  if (summaries.length === 0) {
    return { lower: 0, upper: 0, combinable: true, spanUnion: [], contradictions: [] };
  }
  const bounds = summaries.map(summary => summaryBounds(summary, threshold, context));
  const spans = mergeSpans(summaries.map(summary => summary.span));
  const spanOrdinals = sum(spans.map(span => span[1] - span[0]));
  const inUnion = ordinal => spans.some(span => spanHas(span, ordinal));

  const sourceEntries = context
    ? [...(sourceMapFor(context, summaries[0].device, summaries[0].calibration)?.ordinals.values() ?? [])]
        .filter(entry => !entry.conflict)
    : [];
  const outside = sourceEntries.filter(entry => !inUnion(entry.ordinal));
  const outsideAbove = outside.filter(entry => entry.value >= threshold).length;
  const outsideBelow = outside.length - outsideAbove;

  const lowerFromSummaries = bestDisjoint(bounds, bound => bound.provableAbove ?? bound.lower);
  const belowFromSummaries = bestDisjoint(bounds, bound => bound.provableBelow ?? bound.total - bound.upper);

  const lower = lowerFromSummaries + outsideAbove;
  const upper = Math.max(lower, spanOrdinals - belowFromSummaries - outsideBelow);

  const contradictions = [];
  if (lower > upper) {
    contradictions.push({
      kind: 'bounds-inconsistent',
      device: summaries[0].device,
      calibration: summaries[0].calibration,
      span: spans,
      lower,
      upper,
      reason: '各摘要可证明的上下界无法同时成立，样本总数或重叠计数存在矛盾'
    });
  }

  return {
    lower: Math.min(lower, upper),
    upper: Math.max(lower, upper),
    provableLower: lower,
    provableUpper: upper,
    spanUnion: spans,
    spanOrdinals,
    provableBelow: belowFromSummaries,
    outsideSources: { above: outsideAbove, below: outsideBelow, total: outside.length },
    bounds,
    combinable: contradictions.length === 0,
    contradictions
  };
}

/**
 * 加权区间调度：选一组两两不重叠（end <= next start）的摘要，使权重和最大。
 * spans 是序号区间，因此“不重叠”按左闭右开的整数序号判断。
 */
export function bestDisjoint(bounds, weightOf) {
  const items = bounds
    .map((bound, index) => ({ bound, weight: weightOf(bound), index }))
    .sort((a, b) => a.bound.span[1] - b.bound.span[1] || a.bound.span[0] - b.bound.span[0]);
  const dp = new Array(items.length + 1).fill(0);
  for (let k = 1; k <= items.length; k++) {
    const item = items[k - 1];
    let j = k - 1;
    while (j > 0 && items[j - 1].bound.span[1] > item.bound.span[0]) j--;
    dp[k] = Math.max(dp[k - 1], dp[j] + item.weight);
  }
  return dp[items.length];
}

/** 一个设备可能有多个校准代次；代次之间不求和。 */
export function deviceAssessment(device, summaries, threshold, context, conflicted = new Set()) {
  const groups = groupSummaries(summaries.filter(summary => summary.device === device));
  const assessments = groups.map(group => {
    const union = unionBounds(group.summaries, threshold, context);
    // 同一窗口的证据互相矛盾时，不能给任何区间：既不是 0，也不是范围。
    // 否则 [0,0] 会被误读成“精确地没有采样达标”。
    const contradictory =
      union.contradictions.length > 0 ||
      group.summaries.some(summary => conflicted.has(summary.id));
    return {
      ...group,
      ...(contradictory
        ? {
            lower: null,
            upper: null,
            determinate: false,
            contradictory: true,
            reason: '该代次的证据互相矛盾，不能给出可证明区间'
          }
        : { ...union, determinate: true, contradictory: false }),
      summaries: group.summaries.map(summary => summaryBounds(summary, threshold, context))
    };
  });
  const usable = assessments.filter(group => group.determinate);
  let everReached;
  if (usable.some(group => group.lower > 0)) everReached = 'yes';
  else if (assessments.some(group => group.contradictory)) everReached = 'contradictory';
  else if (usable.every(group => group.upper === 0)) everReached = 'no';
  else everReached = 'undetermined';
  return {
    device,
    calibrations: assessments,
    combinableAcrossCalibrations: assessments.length <= 1,
    determinate: assessments.every(group => group.determinate),
    everReached,
    nearMiss: usable.some(group => group.lower === 0 && group.upper > 0)
  };
}

export function thresholdReport(ledger, threshold) {
  const summaries = ledger.summaries;
  const context = ledger.context;

  const summaryBoundsList = summaries.map(summary => summaryBounds(summary, threshold, context));

  const contradictions = [...ledger.conflicts];
  // 证据矛盾会传染到整条摘要：摘要级矛盾或同窗口矛盾，都让该摘要不能给出区间。
  const conflictedSummaries = new Set();
  for (const bounds of summaryBoundsList) {
    contradictions.push(...bounds.contradictions);
    if (bounds.contradictions.length > 0) conflictedSummaries.add(bounds.summaryId);
  }
  for (const relation of ledger.relations) {
    // 只有“同一窗口”才能直接比较两条摘要对该阈值的整体计数；
    // 不同窗口（哪怕格式不同、部分交叠）的整体计数描述的不是同一批序号。
    if (relation.kind !== 'same-window-conflict') continue;
    conflictedSummaries.add(relation.a);
    conflictedSummaries.add(relation.b);
    if (relation.detail?.consistent === false) {
      contradictions.push({
        kind: 'cross-format-count-conflict',
        a: relation.a,
        b: relation.b,
        device: relation.device,
        calibration: relation.calibration,
        detail: relation.detail
      });
    }
    const a = summaryBoundsList.find(item => item.summaryId === relation.a);
    const b = summaryBoundsList.find(item => item.summaryId === relation.b);
    if (!a || !b) continue;
    if (a.upper < b.lower || b.upper < a.lower) {
      contradictions.push({
        kind: 'threshold-interval-disjoint',
        a: relation.a,
        b: relation.b,
        device: relation.device,
        calibration: relation.calibration,
        span: a.span,
        intervals: [
          [a.lower, a.upper],
          [b.lower, b.upper]
        ]
      });
    }
  }
  for (const conflict of ledger.sourceConflicts) contradictions.push(conflict);

  const byDevice = new Map();
  for (const summary of summaries) {
    byDevice.set(summary.device, (byDevice.get(summary.device) ?? []).concat(summary));
  }
  const devices = [...byDevice.keys()].sort().map(device =>
    deviceAssessment(device, summaries, threshold, context, conflictedSummaries)
  );

  const allDeterminate = devices.every(device => device.determinate);
  const combinable = allDeterminate && devices.every(
    device => device.calibrations.length <= 1 && device.calibrations[0]?.combinable !== false
  );
  const totals = combinable
    ? {
        lower: sum(devices.map(device => device.calibrations[0]?.lower ?? 0)),
        upper: sum(devices.map(device => device.calibrations[0]?.upper ?? 0)),
        combinable: true
      }
    : {
        lower: null,
        upper: null,
        combinable: false,
        reason: allDeterminate
          ? '设备包含多个校准代次，代次之间不能安全求和'
          : '存在互相矛盾的证据，不能给出可证明总数'
      };

  return {
    threshold,
    operator: '>=',
    devices,
    summaries: summaryBoundsList,
    relations: ledger.relations,
    contradictions: dedupeContradictions(contradictions),
    totals,
    evidence: {
      summaries: summaries.length,
      events: ledger.events.length,
      sourceOrdinals: ledger.context.sourceOrdinals,
      gateways: [...new Set(summaries.map(gatewayOfSummary).filter(Boolean))]
    }
  };
}

function dedupeContradictions(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = canonical(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function nodesEverReached(report) {
  return report.devices.map(device => ({
    device: device.device,
    reached: device.everReached,
    nearMiss: device.nearMiss,
    evidence: device.calibrations.map(group => ({
      calibration: group.calibration,
      lower: group.lower,
      upper: group.upper,
      spanUnion: group.spanUnion
    }))
  }));
}
