#!/usr/bin/env node
/**
 * 运维命令行：只读查询优先，补传回执必须显式提交。
 *
 * 用法：
 *   node ops.mjs status
 *   node ops.mjs report [--threshold 73]
 *   node ops.mjs compare [--thresholds 70,73]
 *   node ops.mjs pending [--threshold 73] [--node ack-only|newer-half|full]
 *   node ops.mjs relations
 *   node ops.mjs impact --request <json> --payload <json>
 *   node ops.mjs -h
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Workshop } from './lib/workshop.mjs';
import { describeRelations } from './lib/ledger.mjs';

function parseArgs(argv) {
  const [command = 'status', ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next && !next.startsWith('--')) {
      options[key] = next;
      i++;
    } else {
      options[key] = true;
    }
  }
  return { command, options };
}

function parseNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} 必须是数`);
  return number;
}

function nodeFromOptions(options) {
  if (!options.node) return {};
  const kind = String(options.node);
  if (!['full', 'ack-only', 'newer-half', 'partial'].includes(kind)) {
    throw new Error(`未知节点能力 ${kind}`);
  }
  return { fulfillment: kind };
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

const help = `用法:
  node ops.mjs status
  node ops.mjs report   [--threshold N] [--folder DIR] [--port N --host H --connections K]
  node ops.mjs compare  [--thresholds 70,73] [--folder DIR]
  node ops.mjs pending  [--threshold N] [--node full|ack-only|newer-half|partial]
  node ops.mjs relations
  node ops.mjs impact   --request REQ.json --payload VAL.json

report 只给可证明边界；pending 只列仍可查询且未申请的确切序号；
impact 把补传回执并入证据，并显示前后结论差异。
给了 --port 时从该网关 TCP 拉取资料，否则读取 --folder 目录。`;

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write(help + '\n');
    return;
  }
  const folder = options.folder ? resolve(String(options.folder)) : 'fixtures';
  const records = JSON.parse(await readFile(resolve(folder, 'records.json'), 'utf8'));
  const workshop = options.port
    ? await Workshop.fromGateway(records, {
        host: options.host ? String(options.host) : '127.0.0.1',
        port: parseNumber(options.port, 'port'),
        connections: options.connections ? parseNumber(options.connections, 'connections') : 1,
        label: 'gateway'
      })
    : await Workshop.fromFolder(folder);
  const threshold = options.threshold ? parseNumber(options.threshold, 'threshold') : workshop.threshold;

  switch (command) {
    case 'status':
      print(workshop.status());
      return;
    case 'report': {
      const report = workshop.report(threshold);
      print({
        threshold: report.threshold,
        operator: report.operator,
        totals: report.totals,
        nodes: report.nodes,
        summaries: report.summaries.map(summary => ({
          id: summary.summaryId,
          device: summary.device,
          calibration: summary.calibration,
          gateway: summary.gateway,
          format: summary.format,
          span: summary.span,
          lower: summary.lower,
          upper: summary.upper,
          exact: summary.exact,
          // 跨阈值行里确定未知的采样；span 内没有计数说明、可能存在的序号另见 unaccounted
          ambiguousMass: summary.ambiguousMass,
          straddleUnknown: summary.straddleUnknown,
          unaccounted: summary.unaccounted
        })),
        contradictions: report.contradictions
      });
      return;
    }
    case 'compare': {
      const thresholds = options.thresholds
        ? String(options.thresholds).split(',').map(value => parseNumber(value.trim(), 'thresholds'))
        : undefined;
      print(workshop.compare(thresholds));
      return;
    }
    case 'pending':
      print(workshop.pending(nodeFromOptions(options)));
      return;
    case 'relation':
    case 'relations':
      print(describeRelations(workshop.ledger));
      return;
    case 'impact': {
      if (!options.request || !options.payload) throw new Error('impact 需要 --request 与 --payload');
      const request = JSON.parse(await readFile(resolve(String(options.request)), 'utf8'));
      const payload = JSON.parse(await readFile(resolve(String(options.payload)), 'utf8'));
      print(workshop.applyBackfill(request, payload));
      return;
    }
    default:
      process.stderr.write(`未知命令 ${command}\n\n${help}\n`);
      process.exitCode = 2;
  }
}

main().catch(error => {
  process.stderr.write(`${error.code ? '[' + error.code + '] ' : ''}${error.message}\n`);
  process.exitCode = 1;
});
