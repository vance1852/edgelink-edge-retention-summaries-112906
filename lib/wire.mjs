/**
 * 网关接入：把每次 TCP 连接的字节流拼回换行分隔 JSON。
 *
 * 分片边界没有消息含义；连接结束也不保证是消息边界。
 * 因此半条消息、坏 JSON、未知 channel 都会被显式记为传输问题，
 * 不能静默丢弃，也不能让它们冒充“这一轮没有数据”。
 */
import { ContractError, validSpan, isFiniteNumber } from './util.mjs';

export class LineFramer {
  constructor() {
    this.buffer = '';
  }

  /** 推入一个字节分片，返回本次完成的行。 */
  push(bytes, encoding = 'utf8') {
    this.buffer += Buffer.isBuffer(bytes) ? bytes.toString(encoding) : String(bytes);
    const lines = [];
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      lines.push(line);
      newline = this.buffer.indexOf('\n');
    }
    return lines;
  }

  end() {
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }
}

export function parseWireLines(lines, { session } = {}) {
  const messages = [];
  const problems = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      problems.push({
        kind: 'malformed-json',
        session: session ?? null,
        bytes: Buffer.byteLength(line),
        message: error.message
      });
      continue;
    }
    messages.push({ ...parsed, sessionKey: session ?? parsed.session ?? null });
  }
  return { messages, problems };
}

/** 半条消息计入传输问题，而不是被吞掉。 */
export function trailingProblem(text, session) {
  if (!text.trim()) return null;
  return {
    kind: 'truncated-line',
    session: session ?? null,
    bytes: Buffer.byteLength(text),
    message: '连接结束时仍有未以换行收尾的字节'
  };
}

/**
 * 解析一次 TCP 会话的完整字节流。
 *
 * @param {number} connection 1 起的连接序号（仅用于溯源，不参与去重）
 * @param {Array<Buffer|string>} chunks
 * @param {object} options {complete:boolean, closeReason:string}
 */
export function parseWireSession(chunks, { connection, complete = true, closeReason = 'end' } = {}) {
  const framer = new LineFramer();
  const lines = [];
  for (const chunk of chunks) lines.push(...framer.push(chunk));
  const rest = framer.end();
  const { messages, problems } = parseWireLines(lines, { session: null });
  const partial = trailingProblem(rest, null);
  if (partial) problems.push(partial);
  return {
    connection,
    complete,
    closeReason,
    messages,
    problems,
    bytes: chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk), 0)
  };
}

export function decodeHexChunks(chunks) {
  if (!Array.isArray(chunks)) throw new ContractError('bad-wire', 'wire.json 每项应为十六进制分片数组');
  return chunks.map((hex, index) => {
    if (typeof hex !== 'string' || !/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) {
      throw new ContractError('bad-wire', `第 ${index + 1} 个分片不是偶数长度十六进制`, { hex });
    }
    return Buffer.from(hex, 'hex');
  });
}

/**
 * 严格的记录形状校验。channel/session/record 三件套缺一不可，
 * 因为中心必须说明“这条摘要来自哪台设备、哪一代校准、哪段时间”。
 */
export function validateWireMessage(message, { connection, line }) {
  const where = { connection, line };
  if (!message || typeof message !== 'object') {
    return { ok: false, code: 'bad-envelope', message: '报文不是对象', where };
  }
  if (typeof message.channel !== 'string' || !message.channel) {
    return { ok: false, code: 'missing-channel', message: '报文缺少 channel', where };
  }
  if (!['summaries', 'events', 'offers'].includes(message.channel)) {
    return { ok: false, code: 'unknown-channel', message: `未知 channel ${message.channel}`, where };
  }
  if (typeof message.session !== 'string' || !message.session) {
    return { ok: false, code: 'missing-session', message: '报文缺少 session', where };
  }
  if (!message.record || typeof message.record !== 'object') {
    return { ok: false, code: 'missing-record', message: '报文缺少 record', where };
  }
  const record = message.record;
  if (typeof record.device !== 'string' || !record.device) {
    return { ok: false, code: 'missing-device', message: '记录缺少 device', where };
  }
  if (!validSpan(record.span)) {
    return { ok: false, code: 'bad-span', message: '记录 span 非法', where };
  }
  if (message.channel === 'summaries') {
    if (!Number.isInteger(record.calibration)) {
      return { ok: false, code: 'missing-calibration', message: '摘要缺少整数 calibration', where };
    }
    if (record.format !== 'hist' && record.format !== 'bbox') {
      return { ok: false, code: 'bad-format', message: '摘要 format 必须是 hist 或 bbox', where };
    }
  }
  return { ok: true, where };
}

/** 把每次连接整理成 { messages: [...], problems: [...], origins: Map } */
export function ingestSessions(sessions, { requireComplete = false } = {}) {
  const messages = [];
  const problems = [];
  for (const session of sessions) {
    if (requireComplete && !session.complete) {
      problems.push({
        kind: 'incomplete-session',
        connection: session.connection,
        closeReason: session.closeReason,
        message: '连接未完整结束，半段窗口不能当作已找回'
      });
    }
    session.problems.forEach(problem =>
      problems.push({ ...problem, connection: session.connection })
    );
    session.messages.forEach((message, index) => {
      const check = validateWireMessage(message, { connection: session.connection, line: index + 1 });
      if (!check.ok) {
        problems.push({ ...check, kind: check.code });
        return;
      }
      messages.push({
        ...message,
        record: normalizeRecord(message.record),
        origin: {
          connection: session.connection,
          line: index + 1,
          session: message.session,
          channel: message.channel
        }
      });
    });
  }
  return { messages, problems };
}

function normalizeRecord(record) {
  const copy = { ...record, span: [record.span[0], record.span[1]] };
  if (Array.isArray(record.values)) copy.values = [...record.values];
  if (Array.isArray(record.buckets)) copy.buckets = record.buckets.map(row => [...row]);
  if (Array.isArray(record.bounds)) copy.bounds = record.bounds.map(row => [...row]);
  return copy;
}

/** 方便把 ingestSessions 的报文按 channel 分流。 */
export function messagesByChannel(messages) {
  const groups = { summaries: [], events: [], offers: [] };
  for (const message of messages) groups[message.channel].push(message);
  return groups;
}

export function numberOrThrow(value, label) {
  if (!isFiniteNumber(value)) throw new ContractError('bad-number', `${label} 不是有限数`, { value });
  return value;
}
