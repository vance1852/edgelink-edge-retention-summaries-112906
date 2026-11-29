#!/usr/bin/env node
/**
 * 演示脚本：把题目里的场景从头走一遍，全部输出可复核的数字。
 *
 *   node demo.mjs
 *
 * 不连真实网关；用 fixtures 与内存中的合成设备/温度刻度。
 */
import { Workshop } from './lib/workshop.mjs';

const fmt = value => JSON.stringify(value);

const workshop = await Workshop.fromFolder(new URL('./fixtures', import.meta.url).pathname);

console.log('== 1. 接入了什么 ==');
const status = workshop.status();
console.log('设备', status.ledger.devices, '校准代次', status.ledger.calibrations);
console.log('网关', status.ledger.gateways, '摘要', status.ledger.summaryCount, '事件', status.ledger.eventCount);
console.log('线路报文', status.ingested.messages, '条，传输问题', status.ingested.problems, '条');
console.log('摘要窗口', fmt(status.ledger.spanUnion));

console.log('\n== 2. 两种摘要的关系 ==');
for (const relation of workshop.ledger.relations) {
  console.log(`${relation.a} vs ${relation.b}: ${relation.label}${relation.overlapText ? ' @ ' + relation.overlapText : ''}`);
}

console.log('\n== 3. 阈值 70 -> 73 ==');
for (const threshold of [70, 73]) {
  const report = workshop.report(threshold);
  console.log(`阈值 ${threshold}: 总数 ${fmt(report.totals)}`);
  for (const summary of report.summaries) {
    const tag = summary.exact
      ? summary.lower === 0 ? '精确：没有达到' : '精确'
      : summary.format === 'hist' ? '仅范围（直方图跨阈值）' : '仅范围（区间跨阈值）';
    console.log(
      `  ${summary.summaryId} ${summary.gateway}/${summary.format} span ${fmt(summary.span)}` +
      ` -> [${summary.lower}, ${summary.upper}] ${tag}`
    );
  }
  for (const node of report.nodes) {
    console.log(`  ${node.device}: 曾达到新线 = ${node.reached}`);
  }
}

console.log('\n== 4. 近一小时达到 73 的证据只能给区间 ==');
const report73 = workshop.report(73);
const s1 = report73.summaries.find(summary => summary.summaryId === 'S1');
console.log(`S1 整桶 [70,80) 跨 73：可证明 [${s1.lower}, ${s1.upper}]，未知 ${s1.ambiguousMass} 个`);
console.log('若把桶中心 75 当原值，会错误地得到精确的 6 —— 这正是要避免的。');

console.log('\n== 5. 预算内补传 ==');
const pending = workshop.pending();
console.log('预算', pending.budget, '字节，计划', pending.totalBytes, '字节');
for (const request of pending.requests) {
  console.log(`  申请 ${request.device} ${fmt(request.requestedSpan)}（返回 ${fmt(request.returnedSpan)}）`);
}
for (const item of pending.remaining) {
  console.log(`  ${item.summaryId} 仍需注意：待补 ${fmt(item.remainingSpan)}，不可查询 ${fmt(item.unavailableSpan)}`);
}

console.log('\n== 6. 节点只确认 / 只返较新半段 ==');
for (const node of ['ack-only', 'newer-half']) {
  const plan = workshop.plan({ threshold: 73, node: { fulfillment: node } });
  console.log(
    `  ${node}: 申请 ${fmt(plan.requests.map(request => request.requestedSpan))}，` +
    `上传 ${plan.totalBytes} 字节；拒绝/未覆盖 ${plan.declined.length + plan.coverageNotes.length} 项`
  );
}

console.log('\n== 7. 部分原始值回来以后 ==');
const request = pending.requests[0];
const result = workshop.applyBackfill(request, { span: [0, 4], values: [74, 71, 73, 69], base: 0 });
console.log('接受', result.accepted.length, '条，拒绝', result.rejected.length, '条');
console.log('改正前', fmt(result.before.totals));
console.log('改正后', fmt(result.after.totals));
console.log('逐摘要变化', fmt(result.delta.summaries));

console.log('\n== 8. 运维改阈值、换网关后旧报告仍可查 ==');
const old73 = workshop.report(73);
const records = JSON.parse(JSON.stringify(workshop.records));
workshop.switchGateway(records, { label: 'replay' });
console.log('换网关后 73 的结果是否一致：', fmt(workshop.report(73).totals) === fmt(old73.totals));
console.log('历史记录：', fmt(workshop.status().history));
