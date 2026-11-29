/**
 * 运维入口：单个前端可重复调用的纯函数，状态由调用方持有。
 *
 * 一次 `Workshop` 就是一个证据台账 + 可选的历史版本。所有查询都返回
 * 新的普通对象，不暴露内部可变结构；阈值/网关切换通过 apply 产生新版本。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { ContractError } from './util.mjs';
import { buildLedger, compareReports, ledgerStatus, mergeWireRecords } from './ledger.mjs';
import { nodesEverReached, thresholdReport } from './evidence.mjs';
import { acceptedSourceEvent, applyBackfill, planBackfill } from './planner.mjs';
import { decodeHexChunks, ingestSessions, messagesByChannel, parseWireSession } from './wire.mjs';
import { readConnection, sessionFromConnection } from './gateway.mjs';

export class Workshop {
  constructor(records, { label = 'base' } = {}) {
    this.records = records;
    this.history = [];
    this.label = label;
    this.ledger = buildLedger(records);
    this.threshold = this.ledger.threshold;
    this.reports = new Map();
    this.plans = new Map();
  }

  static async fromFolder(folder = 'fixtures', { verify = true } = {}) {
    const read = async name => readFile(join(folder, name));
    const manifest = JSON.parse((await read('manifest.json')).toString('utf8'));
    const source = await read('program.txt');
    if (verify) {
      if (createHash('sha256').update(source).digest('hex') !== manifest['program.txt']) {
        throw new ContractError('manifest-mismatch', 'program.txt 与清单不符');
      }
    }
    const recordsText = await read('records.json');
    if (verify) {
      if (createHash('sha256').update(recordsText).digest('hex') !== manifest['records.json']) {
        throw new ContractError('manifest-mismatch', 'records.json 与清单不符');
      }
    }
    const workshop = new Workshop(JSON.parse(recordsText.toString('utf8')));
    workshop.source = source;
    try {
      const wire = JSON.parse((await read('wire.json')).toString('utf8'));
      workshop.sessions = wire.map((chunks, index) =>
        parseWireSession(decodeHexChunks(chunks), { connection: index + 1 })
      );
      workshop.ingested = ingestSessions(workshop.sessions);
      workshop.groups = messagesByChannel(workshop.ingested.messages);
      workshop.wire = wire;
      // 线路里的摘要/事件与目录资料汇入同一份台账：接入即参与复核。
      // 同一内容的重复上传由 dedupe 记为 duplicate，并保留各自的 wire 来源。
      if (workshop.groups.summaries.length || workshop.groups.events.length) {
        workshop.records = mergeWireRecords(workshop.records, workshop.groups);
        workshop.ledger = buildLedger(workshop.records);
        workshop.threshold = workshop.ledger.threshold;
        workshop.reports.clear();
        workshop.plans.clear();
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return workshop;
  }

  /**
   * 直接从网关 TCP 拉取若干次连接，并入台账。
   * 与 fromFolder 的区别只是数据来源；证据语义完全一致。
   */
  static async fromGateway(records, { host = '127.0.0.1', port, connections = 1, timeoutMs = 5000, label = 'gateway' } = {}) {
    const workshop = new Workshop(records, { label });
    const sessions = [];
    for (let index = 0; index < connections; index++) {
      const result = await readConnection({ host, port, timeoutMs });
      sessions.push(sessionFromConnection(index + 1, result));
    }
    const ingested = ingestSessions(sessions);
    workshop.sessions = sessions;
    workshop.ingested = ingested;
    workshop.groups = messagesByChannel(ingested.messages);
    if (workshop.groups.summaries.length || workshop.groups.events.length) {
      workshop.records = mergeWireRecords(workshop.records, workshop.groups);
      workshop.ledger = buildLedger(workshop.records);
      workshop.threshold = workshop.ledger.threshold;
      workshop.reports.clear();
      workshop.plans.clear();
    }
    return workshop;
  }

  /** 切换阈值，保留旧报告以便查阅。 */
  setThreshold(value) {
    if (!Number.isFinite(value)) throw new ContractError('bad-threshold', '阈值必须是有限数');
    const previous = this.threshold;
    this.history.push({
      at: 'threshold',
      from: previous,
      to: value,
      // 记录切换当时使用的台账，使“旧报告”能按原证据重算，而不是按新证据。
      previous: { ledger: this.ledger, threshold: previous, label: this.label }
    });
    this.threshold = value;
    this.reports.clear();
    this.plans.clear();
    return this.report(value);
  }

  /** 换下一套网关/资料集：保留旧台账版本，便于新旧报告对照。 */
  switchGateway(records, { label = `edition-${this.history.length + 1}` } = {}) {
    const previous = { ledger: this.ledger, threshold: this.threshold, label: this.label };
    this.history.push({ at: 'gateway', from: previous.label, to: label, previous });
    this.ledger = buildLedger(records);
    this.records = records;
    this.label = label;
    this.reports.clear();
    this.plans.clear();
    // 新网关若自带阈值，沿用运维当前阈值，不擅自改。
    return this.report(this.threshold);
  }

  report(threshold = this.threshold) {
    if (!this.reports.has(threshold)) {
      const report = thresholdReport(this.ledger, threshold);
      report.nodes = nodesEverReached(report);
      this.reports.set(threshold, report);
    }
    return this.reports.get(threshold);
  }

  plan({ threshold = this.threshold, budget = this.ledger.budget, offers = this.ledger.offers, node = {} } = {}) {
    const key = `${threshold}\u0000${budget}\u0000${JSON.stringify(node)}`;
    if (!this.plans.has(key)) {
      this.plans.set(key, planBackfill(this.ledger, { threshold, budget, offers, node }));
    }
    return this.plans.get(key);
  }

  /** 新旧阈值报告对照（默认：记录中的全部阈值）。 */
  compare(thresholds = this.records.thresholds ?? [this.threshold]) {
    return compareReports(this.ledger, thresholds, {
      thresholdReport,
      nodesEverReached
    });
  }

  status() {
    return {
      label: this.label,
      threshold: this.threshold,
      // 只暴露可读的历史摘要，不回传台账快照本身。
      history: this.history.map(entry => ({
        at: entry.at,
        from: entry.from,
        to: entry.to,
        ...(entry.request ? { request: entry.request } : {}),
        ...(entry.accepted ? { accepted: entry.accepted.length } : {}),
        ...(entry.rejected ? { rejected: entry.rejected.length } : {})
      })),
      ledger: ledgerStatus(this.ledger),
      ingested: this.ingested
        ? {
            connections: this.sessions?.length ?? 0,
            messages: this.ingested.messages.length,
            problems: this.ingested.problems.length,
            duplicates: this.ledger.duplicates.length
          }
        : null
    };
  }

  /** 待补的确切范围（按当前阈值与预算）。 */
  pending(node = {}) {
    const plan = this.plan({ node });
    return {
      threshold: plan.threshold,
      budget: plan.budget,
      totalBytes: plan.totalBytes,
      withinBudget: plan.withinBudget,
      requests: plan.requests.map(request => ({
        device: request.device,
        requestedSpan: request.requestedSpan,
        returnedSpan: request.returnedSpan,
        unreturnedSpan: request.unreturnedSpan,
        fulfillment: request.fulfillmentLabel,
        note: request.note
      })),
      remaining: plan.remaining,
      declined: plan.declined
    };
  }

  /** 证据改正影响：把补传回执并入台账后，哪些结论发生变化。 */
  applyBackfill(request, payload) {
    const application = applyBackfill(this.ledger, request, payload);
    const pieces = acceptedSourceEvent(application, {
      device: request.device,
      calibration: request.calibration
    }) ?? [];
    const before = this.report(this.threshold);
    const records = {
      ...this.records,
      events: [...this.records.events, ...pieces],
      thresholds: this.records.thresholds
    };
    const previous = { ledger: this.ledger, threshold: this.threshold, label: this.label };
    const next = buildLedger(records);
    this.history.push({
      at: 'backfill',
      request: { device: request.device, span: request.requestedSpan },
      accepted: application.accepted,
      rejected: application.rejected,
      previous
    });
    this.ledger = next;
    this.records = records;
    this.reports.clear();
    this.plans.clear();
    const after = this.report(this.threshold);
    return {
      accepted: application.accepted,
      rejected: application.rejected,
      usable: application.usable,
      before: summarizeImpact(before),
      after: summarizeImpact(after),
      delta: diffImpact(before, after),
      previous
    };
  }

  /** 旧报告仍可查询：不依赖当前台账，按历史版本重算。 */
  /** 历史版本（按索引）的台账快照，用于回放当时的报告。 */
  snapshotAt(entryIndex) {
    const entry = this.history[entryIndex];
    if (!entry) throw new ContractError('no-history', '没有该历史版本');
    // entry.previous 是“这次变更之前的台账”；没有则回退到当前台账。
    return entry.previous?.ledger ?? this.ledger;
  }

  /** 旧报告仍可查询：按历史版本的台账重算，而不是按当前证据。 */
  reportAt(entryIndex, threshold = this.threshold) {
    const ledger = this.snapshotAt(entryIndex);
    const report = thresholdReport(ledger, threshold);
    return { ...report, nodes: nodesEverReached(report) };
  }
}

function summarizeImpact(report) {
  return {
    threshold: report.threshold,
    totals: report.totals,
    devices: report.nodes.map(node => ({ device: node.device, reached: node.reached })),
    summaries: report.summaries.map(bounds => ({
      summaryId: bounds.summaryId,
      lower: bounds.lower,
      upper: bounds.upper,
      exact: bounds.exact
    })),
    contradictions: report.contradictions.length
  };
}

function diffImpact(before, after) {
  const changes = [];
  const beforeNodes = new Map(before.nodes.map(node => [node.device, node.reached]));
  for (const node of after.nodes) {
    const previous = beforeNodes.get(node.device);
    if (previous !== node.reached) {
      changes.push({ device: node.device, from: previous, to: node.reached });
    }
  }
  const beforeSummaries = new Map(
    (before.summaries ?? []).map(item => [item.summaryId, item])
  );
  const summaryChanges = [];
  for (const item of after.summaries ?? []) {
    const previous = beforeSummaries.get(item.summaryId);
    if (!previous) continue;
    if (previous.lower !== item.lower || previous.upper !== item.upper) {
      summaryChanges.push({
        summaryId: item.summaryId,
        before: [previous.lower, previous.upper],
        after: [item.lower, item.upper]
      });
    }
  }
  return {
    totals: { before: before.totals, after: after.totals },
    nodes: changes,
    summaries: summaryChanges,
    contradictions: { before: before.contradictions, after: after.contradictions }
  };
}

export { ContractError, ingestSessions, parseWireSession, decodeHexChunks };
