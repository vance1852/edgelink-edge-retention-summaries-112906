/**
 * 网关客户端：从 TCP 连接读取换行分隔 JSON，并把它并入证据台账。
 *
 * 网关只负责给一段；连接结束的方式（正常 end、半条消息、超时、错误）
 * 都被保留下来，因为“没读全”与“没有数据”是两件不同的事。
 */
import { connect } from 'node:net';

import { LineFramer, ingestSessions, parseWireSession } from './wire.mjs';

/**
 * 读完一次连接。
 * @returns {Promise<{chunks:Buffer[], complete:boolean, closeReason:string, error:Error|null}>}
 */
export async function readConnection({ host = '127.0.0.1', port, timeoutMs = 5000 } = {}) {
  const socket = connect({ host, port });
  const chunks = [];
  let closeReason = 'end';
  let error = null;

  const closed = new Promise(resolve => {
    socket.once('close', () => resolve());
  });
  const timer = timeoutMs > 0
    ? setTimeout(() => {
        if (closeReason === 'end') closeReason = 'timeout';
        socket.destroy();
      }, timeoutMs)
    : null;
  socket.on('data', chunk => chunks.push(Buffer.from(chunk)));
  socket.on('error', cause => {
    error = cause;
    if (closeReason === 'end') closeReason = 'error';
  });
  try {
    await closed;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return {
    // 只有对端正常 end 且无错误，才算“连完整窗口”；超时与错误都不算。
    chunks,
    complete: closeReason === 'end' && !error,
    closeReason,
    error
  };
}

/** 把一次连接的字节解析成可并入台账的会话。 */
export function sessionFromConnection(connection, { chunks, complete, closeReason }) {
  return parseWireSession(chunks, { connection, complete, closeReason });
}

/**
 * 按顺序连接网关若干次，收集所有报文，并并入台账。
 *
 * @param {object} records 目录资料（不会修改原对象）
 * @param {object} options {host, port, connections, timeoutMs, build}
 *   build(records, sessions, ingest) -> ledger，默认由调用方注入。
 */
export async function pullGateway(records, {
  host = '127.0.0.1',
  port,
  connections = 1,
  timeoutMs = 5000,
  build
} = {}) {
  if (!Number.isInteger(port) || port <= 0) throw new Error('网关端口非法');
  const sessions = [];
  for (let index = 0; index < connections; index++) {
    const result = await readConnection({ host, port, timeoutMs });
    sessions.push(sessionFromConnection(index + 1, result));
  }
  const ingest = ingestSessions(sessions);
  if (typeof build !== 'function') {
    throw new Error('pullGateway 需要 build(records, ingest) 回调来生成台账');
  }
  return { ledger: build(records, ingest), sessions, ingest };
}

export { LineFramer };
