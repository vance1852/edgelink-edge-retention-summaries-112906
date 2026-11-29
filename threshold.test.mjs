import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildLedger } from './lib/ledger.mjs';
import { Workshop } from './lib/workshop.mjs';
import { thresholdReport, nodesEverReached } from './lib/evidence.mjs';
import { decodeHexChunks, parseWireSession, ingestSessions } from './lib/wire.mjs';
import { planBackfill, provableValue, uncertaintyTargets } from './lib/planner.mjs';

const loadRecords = async () =>
  JSON.parse(await readFile(new URL('./fixtures/records.json', import.meta.url), 'utf8'));
const loadLedger = async () => buildLedger(await loadRecords());

test('识别设备、校准代次与时间区间', async () => {
  const ledger = await loadLedger();
  assert.deepEqual(ledger.status.devices, ['N1', 'N2']);
  assert.deepEqual(ledger.status.calibrations, ['N1/1', 'N2/2']);
  assert.deepEqual(ledger.status.gateways, ['G1', 'G2']);
  const s1 = ledger.summaries.find(summary => summary.id === 'S1');
  assert.equal(s1.device, 'N1');
  assert.equal(s1.calibration, 1);
  assert.deepEqual(s1.span, [0, 8]);
  assert.equal(s1.format, 'hist');
});

test('旧直方图跨 73 只能给区间，不把桶中心当原值', async () => {
  const ledger = await loadLedger();
  const report = thresholdReport(ledger, 73);
  const s1 = report.summaries.find(summary => summary.summaryId === 'S1');
  // 2 个已知与 1 个必然 >=73 的采样，跨 70..80 桶剩余 4 个未知
  assert.equal(s1.lower, 1);
  assert.equal(s1.upper, 5);
  assert.equal(s1.exact, false);
  assert.equal(s1.ambiguousMass, 4);
  assert.deepEqual(s1.straddles[0].row, [70, 80, 6]);
  // 若误用桶中心 75，会得到精确的 6
  assert.notEqual(s1.upper, s1.lower);
});

test('旧直方图对 70 仍是精确计数', async () => {
  const ledger = await loadLedger();
  const report = thresholdReport(ledger, 70);
  const s1 = report.summaries.find(summary => summary.summaryId === 'S1');
  assert.equal(s1.lower, 6);
  assert.equal(s1.upper, 6);
  assert.equal(s1.exact, true);
});

test('新网关 bbox 与直方图对同一阈值分别给界', async () => {
  const ledger = await loadLedger();
  const report = thresholdReport(ledger, 73);
  const s2 = report.summaries.find(summary => summary.summaryId === 'S2');
  assert.equal(s2.format, 'bbox');
  assert.equal(s2.exact, false);
  assert.equal(s2.lower, 3); // [75,80) 的 3 个必然达标
  assert.equal(s2.upper, 7); // 加上 [70,75) 的 4 个未定
});

test('重叠摘要可区分部分交叠而不是相加', async () => {
  const ledger = await loadLedger();
  const relation = ledger.relations.find(
    item =>
      (item.a === 'S1' && item.b === 'S2') || (item.a === 'S2' && item.b === 'S1')
  );
  assert.equal(relation.kind, 'incomparable-format');
  assert.deepEqual(relation.overlap, [4, 8]);
  const report = thresholdReport(ledger, 73);
  const n1 = report.devices.find(device => device.device === 'N1');
  // span 并集 [0,12)：不是 S1+S2 的 16
  assert.deepEqual(n1.calibrations[0].spanUnion, [[0, 12]]);
  assert.equal(n1.calibrations[0].spanOrdinals, 12);
});

test('重复上传被识别为同一次采样，不重复计数', async () => {
  const records = await loadRecords();
  const duplicate = {
    ...records.summaries[0],
    id: 'S1-dup'
  };
  const ledger = buildLedger({ ...records, summaries: [...records.summaries, duplicate] });
  assert.equal(ledger.summaries.length, 3);
  assert.equal(ledger.duplicates.length, 1);
  assert.equal(ledger.duplicates[0].kept, 'S1');
  assert.equal(ledger.duplicates[0].repeated, 'S1-dup');
  assert.equal(ledger.duplicates[0].kind, 'summary-duplicate');
  // 去重后不会把同一窗口当成两个独立证据
  assert.equal(
    ledger.relations.filter(relation => relation.kind === 'duplicate').length,
    0
  );
});

test('确实新增的记录与部分交叠分开', async () => {
  const records = await loadRecords();
  const extra = {
    id: 'S4',
    device: 'N1',
    calibration: 1,
    span: [12, 16],
    format: 'bbox',
    bounds: [[60, 70, 4]]
  };
  const ledger = buildLedger({ ...records, summaries: [...records.summaries, extra] });
  const relation = ledger.relations.find(item => item.a === 'S2' && item.b === 'S4');
  assert.equal(relation.kind, 'new-record');
});

test('同一窗口的两种摘要：能互相印证或指出矛盾', async () => {
  const records = await loadRecords();
  // 两边同窗口、同总采样数 4，且 bbox 的每行计数都落在直方图可证明范围内
  const compatible = buildLedger({
    ...records,
    summaries: [
      { id: 'H', device: 'N9', calibration: 1, span: [0, 4], format: 'hist', buckets: [[60, 65, 2], [65, 80, 2]] },
      { id: 'B', device: 'N9', calibration: 1, span: [0, 4], format: 'bbox', bounds: [[60, 70, 3], [70, 80, 1]] }
    ]
  });
  const ok = compatible.relations.find(item => item.a === 'H' && item.b === 'B');
  assert.equal(ok.kind, 'same-window-compatible');
  assert.equal(ok.detail.consistent, true);

  const contradiction = buildLedger({
    ...records,
    summaries: [
      { id: 'H', device: 'N9', calibration: 1, span: [0, 4], format: 'hist', buckets: [[60, 70, 2], [70, 80, 2]] },
      { id: 'B', device: 'N9', calibration: 1, span: [0, 4], format: 'bbox', bounds: [[60, 70, 3], [70, 80, 1]] }
    ]
  });
  const bad = contradiction.relations.find(item => item.a === 'H' && item.b === 'B');
  assert.equal(bad.kind, 'same-window-conflict');
  assert.equal(bad.detail.consistent, false);
  const report = thresholdReport(contradiction, 70);
  assert.ok(report.contradictions.some(item => item.kind === 'cross-format-count-conflict'));
});

test('原始值只改正它覆盖的序号，另一段桶不摊开', async () => {
  const records = await loadRecords();
  const ledger = buildLedger(records);
  const before = thresholdReport(ledger, 73).summaries.find(item => item.summaryId === 'S1');
  // 记录里 [4,6) 的原值 72,75 已用于压缩 S1
  const s1Known = ledger.summaries
    .find(summary => summary.id === 'S1')
    .span;
  assert.deepEqual(s1Known, [0, 8]);
  const p = before.straddles[0];
  assert.equal(p.unknown, 4);
  // [6,8) 是 evicted；[0,4) 仍未知，不能因为知道 [4,6) 就摊开
  const after = thresholdReport(ledger, 73).summaries.find(item => item.summaryId === 'S1');
  assert.equal(after.upper - after.lower, 4);
});

test('补传规划优先申请能实质缩小未定区间的原始片', async () => {
  const ledger = await loadLedger();
  const plan = planBackfill(ledger);
  assert.equal(plan.withinBudget, true);
  assert.ok(plan.totalBytes <= ledger.budget);
  assert.deepEqual(plan.requests.map(request => request.requestedSpan), [[[0, 4]]]);
  assert.equal(plan.requests[0].guaranteedUncertainSamples, 2);
  // [4,8) 已被原值/evicted 覆盖，N2 的 [4,8) 与 N2 的未定区域无关
  assert.equal(plan.requests.length, 1);
  assert.ok(plan.coverageNotes.length >= 1);
});

test('只确认请求或只返较新半段时，不把剩余窗口当已找回', async () => {
  const ledger = await loadLedger();
  const ack = planBackfill(ledger, { node: { fulfillment: 'ack-only' } });
  assert.equal(ack.totalBytes, 0);
  assert.equal(ack.requests.length, 0);
  assert.ok(ack.declined.every(item => /只确认/.test(item.reason)));

  const newer = planBackfill(ledger, { node: { fulfillment: 'newer-half' } });
  // 较新半段 [2,4) 在 S1 的 [0,4) 中，但 2 个未定采样的鸽笼下界要求覆盖至少 2 个
  // 已知拒绝原因必须显式说明，不能出现“请求成功但未返回”的假象
  assert.equal(newer.requests.length, 0);
  assert.ok(newer.declined.length >= 1);
});

test('补传回执中越权的原始值不会被采用', async () => {
  const workshop = await Workshop.fromFolder(new URL('./fixtures', import.meta.url).pathname);
  const plan = workshop.plan();
  const request = plan.requests[0];
  const result = workshop.applyBackfill(request, {
    span: [0, 6],
    values: [80, 80, 80, 80, 80, 80]
  });
  assert.equal(result.rejected.length, 2);
  assert.equal(result.usable, false);
  assert.ok(result.accepted.every(entry => entry.ordinal < 4));
  // 越权部分没有进入台账
  const known = workshop.ledger.context.sourceMaps.maps.get('N1\u00001');
  assert.equal(known.ordinals.has(4) && known.ordinals.get(4).value, 72);
});

test('运维可切阈值、换网关并查阅旧报告', async () => {
  const workshop = await Workshop.fromFolder(new URL('./fixtures', import.meta.url).pathname);
  // 默认采用记录中最新的阈值 73
  assert.equal(workshop.threshold, 73);
  const before73 = workshop.report(73);
  workshop.setThreshold(70);
  assert.equal(workshop.report(70).threshold, 70);
  const entry = workshop.history.at(-1);
  assert.equal(entry.at, 'threshold');
  assert.equal(entry.from, 73);
  assert.equal(entry.to, 70);
  // 历史条目保留切换前的台账快照，便于回放旧报告；status 不把它暴露出去
  assert.ok(workshop.snapshotAt(workshop.history.length - 1));
  assert.equal(workshop.status().history.at(-1).previous, undefined);
  workshop.setThreshold(73);
  const changed = workshop.compare();
  assert.ok(changed.reports.length >= 2);
  // 旧阈值报告仍可查询且数值不因切换而漂移
  const old = workshop.report(70);
  assert.equal(old.totals.lower, 8);
  assert.equal(old.totals.upper, 10);
  assert.notDeepEqual(old.totals, before73.totals);
});

test('换下一套网关时保留旧台账', async () => {
  const workshop = await Workshop.fromFolder(new URL('./fixtures', import.meta.url).pathname);
  const records = await loadRecords();
  const next = {
    ...records,
    summaries: records.summaries.map(summary =>
      summary.id === 'S2' ? { ...summary, calibration: 2 } : summary
    )
  };
  workshop.switchGateway(next, { label: 'G2-next' });
  assert.equal(workshop.label, 'G2-next');
  assert.ok(workshop.status().history.some(entry => entry.at === 'gateway'));
  const old = workshop.reportAt(0, 73);
  assert.equal(old.threshold, 73);
});

test('网关线路上分片边界没有消息含义', async () => {
  const wire = JSON.parse(await readFile(new URL('./fixtures/wire.json', import.meta.url), 'utf8'));
  assert.equal(wire.length, 2);
  const sessions = wire.map((chunks, index) =>
    parseWireSession(decodeHexChunks(chunks), { connection: index + 1 })
  );
  const { messages, problems } = ingestSessions(sessions);
  assert.equal(problems.length, 0);
  assert.deepEqual(
    messages.map(message => [message.channel, message.record.kind ?? message.record.format]),
    [
      ['events', 'located'],
      ['events', 'source'],
      ['events', 'evicted']
    ]
  );
  // 第二个连接跨分片包含两条消息
  assert.equal(sessions[1].messages.length, 2);
});

test('半条消息与坏 JSON 记为传输问题', async () => {
  const good = Buffer.from('{"channel":"events","session":"N1","record":{"device":"N1","span":[0,1],"kind":"located"}}\n');
  const truncated = Buffer.from('{"channel":"events","session":"N1"');
  const bad = Buffer.from('not json\n');
  const cut = parseWireSession([good, truncated], { connection: 1 });
  assert.equal(cut.messages.length, 1);
  assert.equal(cut.problems.length, 1);
  assert.equal(cut.problems[0].kind, 'truncated-line');

  const broken = parseWireSession([bad], { connection: 2 });
  assert.equal(broken.messages.length, 0);
  assert.equal(broken.problems[0].kind, 'malformed-json');
  // 半条消息绝不能和下一段字节拼成一条“看似完整”的记录
  const glued = parseWireSession([truncated, bad], { connection: 3 });
  assert.equal(glued.messages.length, 0);
  assert.equal(glued.problems.length, 1);
});

test('两份摘要对同一阈值分别可答、只有范围或互相矛盾', async () => {
  const records = await loadRecords();
  const ledger = buildLedger(records);
  const report = thresholdReport(ledger, 73);
  const byId = new Map(report.summaries.map(item => [item.summaryId, item]));
  assert.equal(byId.get('S1').exact, false);
  assert.equal(byId.get('S2').exact, false);
  assert.equal(byId.get('S3').exact, true);

  const conflict = buildLedger({
    ...records,
    summaries: [
      {
        id: 'C1',
        device: 'N7',
        calibration: 1,
        span: [0, 6],
        format: 'bbox',
        bounds: [[70, 71, 5]]
      },
      {
        id: 'C2',
        device: 'N7',
        calibration: 1,
        span: [0, 6],
        format: 'hist',
        buckets: [[70, 80, 4]]
      }
    ]
  });
  const c = thresholdReport(conflict, 73);
  // C2 说 [70,80) 共 4 个，C1 却说 [70,71) 就有 5 个，无法同时成立
  assert.ok(c.contradictions.some(item => item.kind === 'cross-format-count-conflict'));
});

test('节点曾达到新线可逐设备回答', async () => {
  const ledger = await loadLedger();
  const report = thresholdReport(ledger, 73);
  const nodes = nodesEverReached(report);
  assert.equal(nodes.find(node => node.device === 'N1').reached, 'yes');
  assert.equal(nodes.find(node => node.device === 'N2').reached, 'no');
});

test('近一小时采样达到新线的次数只报可证明边界', async () => {
  const ledger = await loadLedger();
  const report = thresholdReport(ledger, 73);
  assert.equal(report.totals.combinable, true);
  assert.equal(report.totals.lower, 3);
  assert.equal(report.totals.upper, 9);
  assert.notEqual(report.totals.lower, report.totals.upper);
  // 不能出现“精确却不可信”的单点
  const exact = report.summaries.filter(item => item.exact);
  assert.ok(exact.every(item => typeof item.lower === 'number'));
});

test('不同校准代次不合并', async () => {
  const records = await loadRecords();
  const extra = {
    id: 'S5',
    device: 'N1',
    calibration: 2,
    span: [0, 8],
    format: 'bbox',
    bounds: [[70, 80, 8]]
  };
  const ledger = buildLedger({ ...records, summaries: [...records.summaries, extra] });
  const relation = ledger.relations.find(item => item.a === 'S1' && item.b === 'S5');
  assert.equal(relation.kind, 'different-generation');
  const report = thresholdReport(ledger, 73);
  const n1 = report.devices.find(device => device.device === 'N1');
  assert.equal(n1.combinableAcrossCalibrations, false);
});

test('待补的确切范围排除已找回与 evicted 部分', async () => {
  const workshop = await Workshop.fromFolder(new URL('./fixtures', import.meta.url).pathname);
  const pending = workshop.pending();
  const s1 = pending.remaining.find(item => item.summaryId === 'S1');
  assert.deepEqual(s1.requestedSpan, [[0, 4]]);
  // 可查询的 [0,4) 已全部申请；[4,8) 是已知原值 + evicted，不应再当作待补
  assert.deepEqual(s1.remainingSpan, []);
  assert.deepEqual(s1.unavailableSpan, [[4, 8]]);
  assert.deepEqual(s1.evictedOrdinals, [6, 7]);
  const s2 = pending.remaining.find(item => item.summaryId === 'S2');
  // S2 可查询的 8..12 没有被申请，必须明确列出；4..8 已不可查询
  assert.deepEqual(s2.remainingSpan, [[8, 12]]);
  assert.deepEqual(s2.unavailableSpan, [[4, 8]]);
});

test('不相交的摘要把可证明次数相加，重叠的不相加', async () => {
  const records = await loadRecords();
  const base = { ...records, events: [], offers: [], published: [], thresholds: [70] };
  const disjoint = buildLedger({
    ...base,
    summaries: [
      { id: 'A', device: 'N9', calibration: 1, span: [0, 4], format: 'hist', buckets: [[70, 80, 4]] },
      { id: 'B', device: 'N9', calibration: 1, span: [4, 8], format: 'hist', buckets: [[70, 80, 4]] }
    ]
  });
  assert.equal(thresholdReport(disjoint, 70).totals.lower, 8);

  // 同一个 [0,8) 被两条摘要重复描述：只能算一次，不能得出 8 个以上
  const overlapping = buildLedger({
    ...base,
    summaries: [
      { id: 'C', device: 'N9', calibration: 1, span: [0, 8], format: 'hist', buckets: [[60, 70, 4], [70, 80, 4]] },
      { id: 'D', device: 'N9', calibration: 1, span: [0, 8], format: 'hist', buckets: [[60, 70, 4], [70, 80, 4]] }
    ]
  });
  const report = thresholdReport(overlapping, 70);
  assert.equal(report.totals.lower, 4);
  assert.equal(report.totals.upper, 4);
  // 完全同载荷会被识别为重复上传，只保留一份
  assert.equal(overlapping.summaries.length, 1);
});

test('摘要总计数超过 span 长度会被拒绝', async () => {
  const records = await loadRecords();
  assert.throws(
    () => buildLedger({
      ...records,
      summaries: [
        { id: 'X', device: 'N9', calibration: 1, span: [0, 2], format: 'bbox', bounds: [[70, 80, 5]] }
      ],
      events: [],
      offers: []
    }),
    /span 长度/
  );
});

test('原始值落在摘要覆盖的数值范围之外会报矛盾，而不是被吞掉', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      { id: 'X', device: 'N9', calibration: 1, span: [0, 2], format: 'bbox', bounds: [[70, 80, 2]] }
    ],
    events: [
      { device: 'N9', span: [0, 2], kind: 'source', values: [65, 75], base: 0 }
    ],
    offers: [],
    published: []
  });
  const report = thresholdReport(ledger, 73);
  const bounds = report.summaries.find(summary => summary.summaryId === 'X');
  assert.ok(bounds.contradictions.some(item => item.kind === 'source-outside-summary-range'));
});

test('部分补传后上下界同时收紧，且窗口外原值仍计为精确事实', async () => {
  const records = await loadRecords();
  const ledger = (events) => buildLedger({
    ...records,
    summaries: [
      { id: 'A', device: 'N1', calibration: 1, span: [0, 8], format: 'hist', buckets: [[70, 80, 8]] }
    ],
    events,
    offers: [],
    published: [],
    thresholds: [73]
  });
  const before = thresholdReport(ledger([]), 73);
  assert.deepEqual([before.totals.lower, before.totals.upper], [0, 8]);

  const after = thresholdReport(
    ledger([{ device: 'N1', span: [4, 8], kind: 'source', values: [74, 71, 76, 69], base: 0 }]),
    73
  );
  // 69 落在直方图 [70,80) 之外。摘要计数是 8（span 全被计入），
  // 所以这条原值与摘要“每个序号都在 [70,80)”的声明无法同时成立 —— 是矛盾，
  // 不能当作“已知 1 个未达标”继续给区间。
  const a = after.summaries.find(summary => summary.summaryId === 'A');
  assert.ok(a.contradictions.some(item => item.kind === 'source-outside-summary-range'));
  // 矛盾证据不能给出任何精确总数；报告必须显式不可加和，而不是给 [2,6] 这类假边界
  assert.equal(after.totals.combinable, false);
  assert.equal(after.totals.lower, null);
  assert.equal(after.totals.upper, null);

  // 如果原值都落在值域内，则属于正常补证，区间应收紧
  const clean = thresholdReport(
    ledger([{ device: 'N1', span: [4, 8], kind: 'source', values: [74, 71, 76, 79], base: 0 }]),
    73
  );
  assert.deepEqual([clean.totals.lower, clean.totals.upper], [3, 7]);
});

test('旧网关只留一段直方图时，span 未计入的序号单独说明', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      // span 8 个序号，但直方图只保留 [70,80) 的 4 个采样
      { id: 'P', device: 'N1', calibration: 1, span: [0, 8], format: 'hist', buckets: [[70, 80, 4]] }
    ],
    events: [],
    offers: [],
    published: [],
    thresholds: [73]
  });
  const report = thresholdReport(ledger, 73);
  const p = report.summaries.find(summary => summary.summaryId === 'P');
  assert.equal(p.total, 4);
  assert.equal(p.unaccounted, 4);
  // 这 4 个采样整桶跨 73，本身只能给 [0,4]；span 内另外 4 个序号
  // 没有任何计数说明，可能各有一个未知采样，因此整体上界仍可到 8。
  assert.deepEqual([p.lower, p.upper], [0, 8]);
  // 但“已计入计数”与“没有说明的序号”是两件不同的事，必须分开
  assert.equal(p.unaccounted, 4);
});

test('落在直方图值域外的原值，在计数未填满 span 时不算矛盾', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      { id: 'P', device: 'N1', calibration: 1, span: [0, 8], format: 'hist', buckets: [[70, 80, 4]] }
    ],
    events: [{ device: 'N1', span: [4, 8], kind: 'source', values: [74, 71, 76, 69], base: 0 }],
    offers: [],
    published: [],
    thresholds: [73]
  });
  const report = thresholdReport(ledger, 73);
  const p = report.summaries.find(summary => summary.summaryId === 'P');
  assert.deepEqual(p.contradictions, []);
  assert.equal(p.unplaced.length, 1);
  assert.equal(p.unplaced[0].ordinal, 7);
  // 已知 2 个达标、1 个未达标；直方图内 1 个未知；span 内另有未计入序号。
  assert.equal(p.lower, 2);
  assert.ok(p.upper >= 5);
});

test('同一设备不同校准代次不求和，设备结论标记未定', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      { id: 'A', device: 'N1', calibration: 1, span: [0, 8], format: 'hist', buckets: [[70, 80, 8]] },
      { id: 'B', device: 'N1', calibration: 2, span: [0, 8], format: 'hist', buckets: [[60, 70, 8]] }
    ],
    events: [],
    offers: [],
    published: [],
    thresholds: [73]
  });
  const report = thresholdReport(ledger, 73);
  assert.equal(report.totals.combinable, false);
  assert.equal(report.totals.lower, null);
  const nodes = nodesEverReached(report);
  assert.equal(nodes[0].device, 'N1');
  assert.notEqual(nodes[0].reached, 'no');
  assert.equal(nodes[0].evidence.length, 2);
});

test('矛盾证据不给任何精确总数，避免“精确却不可信”', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      { id: 'A', device: 'D', calibration: 1, span: [0, 4], format: 'bbox', bounds: [[70, 80, 4]] },
      { id: 'B', device: 'D', calibration: 1, span: [0, 4], format: 'bbox', bounds: [[60, 70, 4]] }
    ],
    events: [],
    offers: [],
    published: [],
    thresholds: [73]
  });
  const report = thresholdReport(ledger, 73);
  // 两份摘要对同一批采样的计数无法同时成立：不是 0，也不是某个范围
  assert.equal(report.totals.combinable, false);
  assert.equal(report.totals.lower, null);
  assert.equal(report.totals.upper, null);
  assert.ok(report.contradictions.some(item => item.kind === 'cross-format-count-conflict'));
  const nodes = nodesEverReached(report);
  assert.equal(nodes[0].reached, 'contradictory');
});

test('部分直方图的“可能存在的采样”不计入补传可证价值', async () => {
  const records = await loadRecords();
  const ledger = buildLedger({
    ...records,
    summaries: [
      // span 8 个序号，只确认 [70,80) 的 4 个采样；其余 4 个序号没有说明
      { id: 'P', device: 'D', calibration: 1, span: [0, 8], format: 'hist', buckets: [[70, 80, 4]] }
    ],
    events: [],
    offers: [{ device: 'D', span: [0, 8], bytes: 8 }],
    budget: 8,
    published: [],
    thresholds: [73]
  });
  const target = uncertaintyTargets(ledger, 73)[0];
  // 宽度是 8（确定未知 4 + 可能存在的 4），但鸽笼只对“确定未知的 4 个”成立
  assert.equal(target.width, 8);
  assert.equal(target.N, 4);
  // 取一个 4 序号片，不能证明它一定覆盖了那 4 个未知采样
  const value = provableValue([0, 4], target);
  assert.equal(value.guaranteed, 0);
});

test('同一组原值换个 base 重传仍是重复；同序号不同值才是矛盾', async () => {
  const records = await loadRecords();
  const base = {
    ...records,
    summaries: [
      { id: 'A', device: 'D', calibration: 1, span: [0, 4], format: 'bbox', bounds: [[70, 80, 4]] }
    ],
    offers: [],
    published: [],
    thresholds: [73]
  };
  const duplicate = buildLedger({
    ...base,
    events: [
      { device: 'D', span: [0, 2], kind: 'source', values: [71, 72], base: 0 },
      { device: 'D', span: [0, 2], kind: 'source', values: [71, 72], base: 9 }
    ]
  });
  assert.equal(duplicate.events.length, 1);
  assert.equal(duplicate.duplicates.length, 1);

  const conflicting = buildLedger({
    ...base,
    events: [
      { device: 'D', span: [0, 2], kind: 'source', values: [71, 72], base: 0 },
      { device: 'D', span: [0, 2], kind: 'source', values: [71, 79], base: 0 }
    ]
  });
  assert.equal(conflicting.events.length, 2);
  assert.equal(conflicting.duplicates.length, 0);
  assert.ok(conflicting.sourceConflicts.some(item => item.kind === 'source-ordinal-conflict'));
});

test('部分覆盖的同窗口摘要不会被误判为矛盾', async () => {
  const records = await loadRecords();
  // 两份同窗口摘要各自只描述部分采样（老网关只留一段）；
  // 它们并不冲突，不能因为数值区间不相邻就报矛盾。
  const ledger = buildLedger({
    ...records,
    summaries: [
      { id: 'S0', device: 'D', calibration: 1, span: [0, 2], format: 'bbox', bounds: [[80, 87, 1]] },
      { id: 'S1', device: 'D', calibration: 1, span: [0, 2], format: 'hist', buckets: [[88, 90, 1]] }
    ],
    events: [],
    offers: [],
    published: [],
    thresholds: [73]
  });
  const report = thresholdReport(ledger, 73);
  assert.equal(report.totals.combinable, true);
  assert.equal(report.contradictions.length, 0);
  assert.ok(report.totals.lower <= report.totals.upper);
});
