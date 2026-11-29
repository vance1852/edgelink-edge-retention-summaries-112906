/**
 * 摘要 / 原始值 / 记录关系的规范化。
 *
 * 不变量：
 *  1. 直方图桶只说明“桶里有 k 个采样”。桶中心、桶均值都不是原值。
 *  2. bbox 的 [lo,hi) 是采样值可能范围，count 是落在这个范围内的采样数。
 *  3. span 是设备内、校准代次内唯一的采样序号窗口，左闭右开。
 *  4. 同一设备 + 同一校准代次的同一序号 = 同一份采样；跨设备/跨代次从不合并。
 *  5. 只有“载荷完全相同的同一窗口”才是重复上传。
 */
import {
  ContractError,
  canonical,
  isInteger,
  validSpan
} from './util.mjs';

function normalizeRows(rows, label) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new ContractError('bad-' + label, `${label} 不能为空`);
  }
  const seen = new Set();
  const out = [];
  for (const [index, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== 3) {
      throw new ContractError('bad-' + label, `${label}[${index}] 应为 [lo,hi,count]`);
    }
    const [lo, hi, count] = row;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
      throw new ContractError('bad-' + label, `${label}[${index}] 的数值区间非法`);
    }
    if (!isInteger(count) || count < 0) {
      throw new ContractError('bad-' + label, `${label}[${index}] 的计数应为非负整数`);
    }
    if (seen.has(lo)) {
      throw new ContractError('overlapping-' + label, `${label} 中同一左界出现多次`, { lo });
    }
    seen.add(lo);
    out.push({ lo, hi, count });
  }
  out.sort((a, b) => a.lo - b.lo);
  for (let i = 1; i < out.length; i++) {
    if (out[i].lo < out[i - 1].hi) {
      throw new ContractError('overlapping-' + label, `${label} 中区间重叠`, {
        previous: [out[i - 1].lo, out[i - 1].hi],
        current: [out[i].lo, out[i].hi]
      });
    }
  }
  return out;
}

export function normalizeSummary(raw, { origin } = {}) {
  if (!raw || typeof raw !== 'object') throw new ContractError('bad-summary', '摘要不是对象');
  if (typeof raw.id !== 'string' || !raw.id) throw new ContractError('bad-summary', '摘要缺少 id');
  if (typeof raw.device !== 'string' || !raw.device) {
    throw new ContractError('bad-summary', `摘要 ${raw.id} 缺少 device`);
  }
  if (!isInteger(raw.calibration)) {
    throw new ContractError('bad-summary', `摘要 ${raw.id} 缺少整数 calibration`);
  }
  if (!validSpan(raw.span)) throw new ContractError('bad-summary', `摘要 ${raw.id} 的 span 非法`);
  if (raw.format !== 'hist' && raw.format !== 'bbox') {
    throw new ContractError('bad-summary', `摘要 ${raw.id} 的 format 未知`);
  }
  const rows = normalizeRows(
    raw.format === 'hist' ? raw.buckets : raw.bounds,
    raw.format === 'hist' ? 'buckets' : 'bounds'
  );
  // 一条摘要的总采样数不能超过它覆盖的序号数：每个序号至多一个采样。
  const total = rows.reduce((sumValue, row) => sumValue + row.count, 0);
  if (total > raw.span[1] - raw.span[0]) {
    throw new ContractError('count-exceeds-span', `摘要 ${raw.id} 的计数总数超过 span 长度`, {
      total,
      spanLength: raw.span[1] - raw.span[0]
    });
  }
  const summary = {
    id: raw.id,
    device: raw.device,
    calibration: raw.calibration,
    span: [raw.span[0], raw.span[1]],
    format: raw.format,
    rows,
    origin: origin ?? raw.origin ?? null
  };
  summary.contentKey = canonical({
    device: summary.device,
    calibration: summary.calibration,
    span: summary.span,
    format: summary.format,
    rows: summary.rows
  });
  return summary;
}

export function summaryTotal(summary) {
  return summary.rows.reduce((total, row) => total + row.count, 0);
}

export function normalizeEvent(raw, { origin } = {}) {
  if (!raw || typeof raw !== 'object') throw new ContractError('bad-event', '事件不是对象');
  if (typeof raw.device !== 'string' || !raw.device) {
    throw new ContractError('bad-event', '事件缺少 device');
  }
  if (!validSpan(raw.span)) throw new ContractError('bad-event', '事件 span 非法');
  if (raw.kind === 'located' || raw.kind === 'evicted') {
    return {
      device: raw.device,
      span: [raw.span[0], raw.span[1]],
      kind: raw.kind,
      calibration: isInteger(raw.calibration) ? raw.calibration : null,
      origin: origin ?? raw.origin ?? null
    };
  }
  if (raw.kind !== 'source') throw new ContractError('bad-event', `未知事件 kind ${raw.kind}`);
  if (!Array.isArray(raw.values) || raw.values.length === 0) {
    throw new ContractError('bad-event', 'source 事件必须带非空 values');
  }
  const values = raw.values.map((value, index) => {
    if (!Number.isFinite(value)) {
      throw new ContractError('bad-event', `source 事件 values[${index}] 不是数`);
    }
    return value;
  });
  if (values.length !== raw.span[1] - raw.span[0]) {
    throw new ContractError('bad-event', 'source 事件的 values 数必须等于 span 长度', {
      span: raw.span,
      values: values.length
    });
  }
  return {
    device: raw.device,
    span: [raw.span[0], raw.span[1]],
    kind: 'source',
    calibration: isInteger(raw.calibration) ? raw.calibration : null,
    // base 是附带的采样序号基准元数据；采样身份由 span 决定，base 不参与去重。
    base: isInteger(raw.base) ? raw.base : 0,
    values,
    origin: origin ?? raw.origin ?? null
  };
}
