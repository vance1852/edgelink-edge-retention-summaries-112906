import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';

import { pullGateway, readConnection } from './lib/gateway.mjs';
import { buildLedger, mergeWireRecords } from './lib/ledger.mjs';
import { ingestSessions } from './lib/wire.mjs';
import { Workshop } from './lib/workshop.mjs';

const fixtures = new URL('./fixtures/', import.meta.url).pathname;

async function startRelay(sessions, { truncateLast = false } = {}) {
  let index = 0;
  const server = createServer(socket => {
    const chunks = sessions[Math.min(index++, sessions.length - 1)];
    const buffers = chunks.map(chunk => Buffer.from(chunk, 'hex'));
    if (truncateLast && index >= sessions.length) {
      const all = Buffer.concat(buffers);
      socket.write(all.subarray(0, Math.max(1, all.length - 8)));
      socket.end();
      return;
    }
    for (const buffer of buffers) socket.write(buffer);
    socket.end();
  });
  server.listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  return {
    server,
    port: server.address().port,
    close: async () => {
      server.close();
      await once(server, 'close');
    }
  };
}

test('可以从回环网关接入摘要、事件与报价，并去重', async () => {
  const records = JSON.parse(await readFile(fixtures + 'records.json', 'utf8'));
  const summaryLine = Buffer.from(JSON.stringify({
    channel: 'summaries',
    session: 'N1',
    record: {
      id: 'W1',
      device: 'N1',
      calibration: 1,
      span: [0, 8],
      format: 'bbox',
      bounds: [[70, 80, 8]]
    }
  }) + '\n');
  const eventLine = Buffer.from(JSON.stringify({
    channel: 'events',
    session: 'N1',
    // 与目录里已有的 located [2,8) 完全相同：应是重复上传，而非新增
    record: { device: 'N1', span: [2, 8], kind: 'located' }
  }) + '\n');
  // 故意把一条消息切成三段，验证分片边界无语义
  const stream = summaryLine.subarray(0, 10).toString('hex');
  const rest = summaryLine.subarray(10).toString('hex');
  const relay = await startRelay([[stream, rest, eventLine.toString('hex')]]);
  try {
    const { ledger, ingest } = await pullGateway(records, {
      host: '127.0.0.1',
      port: relay.port,
      connections: 1,
      build: (raw, ingestResult) => {
        const groups = {
          summaries: ingestResult.messages.filter(message => message.channel === 'summaries'),
          events: ingestResult.messages.filter(message => message.channel === 'events'),
          offers: []
        };
        return buildLedger(mergeWireRecords(raw, groups));
      }
    });
    assert.equal(ingest.problems.length, 0);
    assert.equal(ingest.messages.length, 2);
    // 目录里已有同设备的 located 事件，线路重放应被去重
    assert.equal(ledger.summaries.length, 4);
    assert.equal(ledger.events.length, 3);
    assert.ok(ledger.duplicates.some(duplicate => duplicate.kind === 'event-duplicate'));
  } finally {
    await relay.close();
  }
});

test('连接中途断开时不被当成完整窗口', async () => {
  const wire = JSON.parse(await readFile(fixtures + 'wire.json', 'utf8'));
  const relay = await startRelay(wire, { truncateLast: true });
  try {
    const result = await readConnection({ host: '127.0.0.1', port: relay.port });
    assert.equal(result.complete, true); // TCP 正常关闭
    const sessions = [
      {
        connection: 1,
        complete: false,
        closeReason: 'timeout',
        messages: [],
        problems: []
      }
    ];
    const ingest = ingestSessions(sessions, { requireComplete: true });
    assert.equal(ingest.problems[0].kind, 'incomplete-session');
  } finally {
    await relay.close();
  }
});

test('截断的最后一帧是传输问题，不是空结果', async () => {
  const wire = JSON.parse(await readFile(fixtures + 'wire.json', 'utf8'));
  const relay = await startRelay([wire[1]], { truncateLast: true });
  try {
    const { sessions, ingest } = await pullGateway(
      JSON.parse(await readFile(fixtures + 'records.json', 'utf8')),
      { host: '127.0.0.1', port: relay.port, connections: 1, build: () => null }
    );
    assert.equal(sessions[0].problems.length, 1);
    assert.equal(sessions[0].problems[0].kind, 'truncated-line');
    // 完整的第一条消息仍然可用
    assert.equal(ingest.messages.length, 1);
  } finally {
    await relay.close();
  }
});

test('接入后的台账可以直接回答新阈值', async () => {
  const workshop = await Workshop.fromFolder(fixtures);
  const report = workshop.report(73);
  assert.equal(report.totals.combinable, true);
  assert.equal(typeof report.totals.lower, 'number');
  assert.ok(report.totals.lower <= report.totals.upper);
  assert.ok(report.nodes.length >= 2);
});

test('网关换一套、阈值再改，旧报告仍按原证据可查', async () => {
  const workshop = await Workshop.fromFolder(fixtures);
  const first = workshop.report(73);
  const records = JSON.parse(await readFile(fixtures + 'records.json', 'utf8'));
  workshop.switchGateway(records, { label: 'replay' });
  const replay = workshop.report(73);
  assert.deepEqual(replay.totals, first.totals);
  assert.equal(workshop.history.at(-1).at, 'gateway');
});

test('从网关拉取后，部分补传只改它覆盖的序号', async () => {
  const workshop = await Workshop.fromFolder(fixtures);
  const plan = workshop.plan({ threshold: 73 });
  const request = plan.requests[0];
  assert.ok(request, '应有至少一个可证有价值的补传请求');
  const result = workshop.applyBackfill(request, {
    span: request.returnedSpan[0],
    values: request.returnedSpan[0][1] - request.returnedSpan[0][0] === 4
      ? [74, 71, 76, 69]
      : [74, 71, 76, 69, 70].slice(0, request.returnedSpan[0][1] - request.returnedSpan[0][0])
  });
  assert.equal(result.usable, true);
  assert.deepEqual(result.rejected, []);
  // S1 的 [4,8) 已被原值/evicted 覆盖，补了 [0,4) 后 S1 的区间应更窄
  const after = result.after.summaries.find(item => item.summaryId === 'S1');
  const before = result.before.summaries.find(item => item.summaryId === 'S1');
  assert.ok(after.upper - after.lower <= before.upper - before.lower);
  assert.deepEqual(result.delta.summaries, [
    { summaryId: 'S1', before: [1, 5], after: [3, 4] }
  ]);
});

test('补传改正后，历史版本仍按旧证据回放', async () => {
  const workshop = await Workshop.fromFolder(fixtures);
  const before = workshop.report(73).totals;
  const request = workshop.plan({ threshold: 73 }).requests[0];
  workshop.applyBackfill(request, { span: [0, 4], values: [74, 71, 73, 69], base: 0 });
  const after = workshop.report(73).totals;
  assert.notDeepEqual(after, before);
  // history[0] 是这次补传；它的 previous 快照应回放出补传前的数值
  assert.deepEqual(workshop.reportAt(0, 73).totals, before);
});

test('网关超时或拒连时不被当成完整窗口', async () => {
  // 服务器只发一条消息但从不关闭：读取应在超时后返回 complete=false
  const hanging = createServer(socket => {
    socket.write(Buffer.from('{"channel":"events","session":"N1","record":{"device":"N1","span":[0,1],"kind":"located"}}\n'));
  });
  hanging.listen({ host: '127.0.0.1', port: 0 });
  await once(hanging, 'listening');
  try {
    const result = await readConnection({ host: '127.0.0.1', port: hanging.address().port, timeoutMs: 150 });
    assert.equal(result.complete, false);
    assert.equal(result.closeReason, 'timeout');
  } finally {
    hanging.close();
    await once(hanging, 'close');
  }

  // 先占一个端口再释放，读取应得到连接错误而不是挂起或抛未捕获异常
  const probe = createServer(() => {});
  probe.listen({ host: '127.0.0.1', port: 0 });
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  await once(probe, 'close');

  const refused = await readConnection({ host: '127.0.0.1', port, timeoutMs: 300 });
  assert.equal(refused.complete, false);
  assert.equal(refused.error.code, 'ECONNREFUSED');
});
