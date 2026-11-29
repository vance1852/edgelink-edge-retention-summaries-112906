/**
 * 证据台账：把目录资料（records.json）和网关报文（wire.json / TCP 回环）
 * 汇总成同一个可复核模型。
 *
 * 台账不修改原始记录；所有“改正”都作为派生证据记在 amendments 里，
 * 可以追溯新旧报告、哪些结论受影响、还缺哪一段。
 */
import {
  ContractError,
  canonical,
  isInteger,
  mergeSpans,
  spanLength
} from './util.mjs';
import { normalizeSummary, normalizeEvent } from './records.mjs';
import {
  buildSourceMaps,
  classifyRelations,
  dedupeEvents,
  dedupeSummaries,
  findConflicts,
  gatewayOfSummary,
  RELATION_LABELS
} from './evidence.mjs';

export function buildLedger(records, { extraSummaries = [], extraEvents = [], threshold } = {}) {
  const summaries = [];
  const events = [];
  summaries.push(...records.summaries.map((raw, index) => normalizeSummary(raw, {
    origin: raw.origin ?? { source: 'records.json', index }
  })));
  events.push(...records.events.map((raw, index) => normalizeEvent(raw, {
    origin: raw.origin ?? { source: 'records.json', index }
  })));
  summaries.push(...extraSummaries.map(summary => ({ ...summary })));
  events.push(...extraEvents.map(event => ({ ...event })));

  const summaryDedup = dedupeSummaries(summaries);
  const eventDedup = dedupeEvents(events);

  const ledger = {
    threshold: threshold ?? records.thresholds?.at(-1) ?? null,
    thresholds: records.thresholds ?? [],
    summaries: summaryDedup.summaries,
    events: eventDedup.events,
    duplicates: [...summaryDedup.duplicates, ...eventDedup.duplicates],
    relations: classifyRelations(summaryDedup.summaries),
    conflicts: findConflicts(summaryDedup.summaries),
    offers: (records.offers ?? []).map(offer => ({
      device: offer.device,
      span: [offer.span[0], offer.span[1]],
      bytes: offer.bytes,
      calibration: isInteger(offer.calibration) ? offer.calibration : null
    })),
    budget: records.budget ?? 0,
    published: (records.published ?? []).map(entry => ({ ...entry })),
    evicted: [],
    raw: records
  };
  // 保留事件所属代次，供 planner 判断删除窗口归属，而不是到用时再猜。
  ledger.evicted = ledger.events
    .filter(event => event.kind === 'evicted')
    .map(event => ({
      device: event.device,
      span: event.span,
      calibration: isInteger(event.calibration) ? event.calibration : null
    }));
  const sourceMaps = buildSourceMaps(ledger.events, ledger.summaries);
  ledger.sourceMaps = sourceMaps.maps;
  ledger.sourceConflicts = sourceMaps.conflicts;
  ledger.ambiguousSources = sourceMaps.ambiguous;
  ledger.context = {
    sourceMaps,
    sourceOrdinals: [...sourceMaps.maps.values()].reduce(
      (total, map) => total + [...map.ordinals.values()].filter(entry => !entry.conflict).length,
      0
    )
  };
  ledger.status = ledgerStatus(ledger);
  return ledger;
}

export function ledgerStatus(ledger) {
  const covered = new Map();
  for (const summary of ledger.summaries) {
    const key = `${summary.device}\u0000${summary.calibration}`;
    const list = covered.get(key) ?? [];
    list.push(summary.span);
    covered.set(key, list);
  }
  return {
    devices: [...new Set(ledger.summaries.map(summary => summary.device))].sort(),
    calibrations: [...new Set(ledger.summaries.map(summary => `${summary.device}/${summary.calibration}`))].sort(),
    gateways: [...new Set(ledger.summaries.map(gatewayOfSummary).filter(Boolean))].sort(),
    summaryCount: ledger.summaries.length,
    eventCount: ledger.events.length,
    duplicateCount: ledger.duplicates.length,
    conflictCount: ledger.conflicts.length + ledger.sourceConflicts.length,
    spanUnion: [...covered].map(([key, spans]) => {
      const [device, calibration] = key.split('\u0000');
      return { device, calibration: Number(calibration), spans: mergeSpans(spans) };
    }),
    relationKinds: [...new Set(ledger.relations.map(relation => relation.kind))],
    threshold: ledger.threshold
  };
}

/** 便捷：把 wire 报文转成 normalize 后的摘要/事件，并保留来源。 */
export function ledgerFromWire(records, groups) {
  return buildLedger(mergeWireRecords(records, groups));
}

/**
 * 把 wire 报文并入原始记录。摘要若没有 id，按连接/行号生成稳定的合成 id，
 * 这样同一份报文重放时仍能被去重，而不是每接一次就多一条“新证据”。
 */
export function mergeWireRecords(records, groups) {
  const origin = message => ({
    source: 'wire',
    connection: message.origin.connection,
    line: message.origin.line,
    session: message.origin.session
  });
  const summaries = groups.summaries.map(message => {
    const record = { ...message.record, origin: origin(message) };
    if (!record.id) {
      record.id = `wire-${message.origin.connection}-${message.origin.line}-${message.record.device}`;
    }
    return record;
  });
  const events = groups.events.map(message => ({
    ...message.record,
    origin: origin(message)
  }));
  return {
    ...records,
    summaries: [...records.summaries, ...summaries],
    events: [...records.events, ...events]
  };
}

/**
 * 新旧报告对照：同一批证据在两个阈值下各能说明什么。
 * published 是记录中已发布的报告；这里只算派生报告，不改发布状态。
 */
export function compareReports(ledger, thresholds, { thresholdReport, nodesEverReached }) {
  const full = thresholds.map(threshold => thresholdReport(ledger, threshold));
  const reports = full.map(report => ({
    threshold: report.threshold,
    totals: report.totals,
    nodes: nodesEverReached(report),
    contradictions: report.contradictions.length,
    exactSummaries: report.summaries.filter(summary => summary.exact).length,
    rangeSummaries: report.summaries.filter(summary => !summary.exact).length,
    deviceDetails: report.devices.map(device => ({
      device: device.device,
      calibrations: device.calibrations.map(group => ({
        calibration: group.calibration,
        lower: group.lower,
        upper: group.upper,
        spanUnion: group.spanUnion
      }))
    }))
  }));
  const changedNodes = [];
  const devices = [...new Set(reports.flatMap(report => report.nodes.map(node => node.device)))];
  for (const device of devices) {
    const states = reports.map(report => ({
      threshold: report.threshold,
      state: report.nodes.find(node => node.device === device)?.reached ?? 'absent'
    }));
    if (new Set(states.map(item => item.state)).size > 1) {
      changedNodes.push({ device, states });
    }
  }
  return {
    reports,
    published: ledger.published,
    changedNodes,
    // 未定不代表“没有”：列出在该阈值下只能给范围的摘要，方便先看风险。
    boundaries: full.map(report => ({
      threshold: report.threshold,
      summaries: report.summaries
        .filter(summary => !summary.exact)
        .map(summary => ({
          summaryId: summary.summaryId,
          device: summary.device,
          calibration: summary.calibration,
          span: summary.span,
          lower: summary.lower,
          upper: summary.upper,
          straddles: summary.straddles
        }))
    })),
    ambiguousThresholds: reports.filter(report => report.totals.combinable === false).map(r => r.threshold)
  };
}

export function describeRelations(ledger) {
  return ledger.relations.map(relation => ({
    a: relation.a,
    b: relation.b,
    kind: relation.kind,
    label: relation.label ?? RELATION_LABELS[relation.kind],
    devices: relation.devices,
    sameDevice: relation.sameDevice,
    calibration: relation.calibration,
    overlap: relation.overlapText
  }));
}

export { ContractError, canonical, spanLength };
