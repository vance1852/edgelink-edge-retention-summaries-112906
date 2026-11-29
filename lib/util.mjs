/**
 * 共享的小工具：区间按采样序号处理，统一左闭右开。
 * 这里刻意不做任何“桶中心/均值”推断；所有结论只能来自显式计数或显式原值。
 */

export class ContractError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.details = details;
  }
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isInteger(value) {
  return Number.isInteger(value);
}

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validSpan(span) {
  return (
    Array.isArray(span) &&
    span.length === 2 &&
    span.every(isFiniteNumber) &&
    span[0] < span[1]
  );
}

export function spanLength(span) {
  return span[1] - span[0];
}

export function intersectSpan(a, b) {
  const lo = Math.max(a[0], b[0]);
  const hi = Math.min(a[1], b[1]);
  return lo < hi ? [lo, hi] : null;
}

export function containsSpan(outer, inner) {
  return outer[0] <= inner[0] && inner[1] <= outer[1];
}

export function spansOverlap(a, b) {
  return intersectSpan(a, b) !== null;
}

export function sameSpan(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

/** 合并重叠或首尾相接的序号区间。 */
export function mergeSpans(spans) {
  const sorted = spans
    .filter(Boolean)
    .map(span => [span[0], span[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push(span);
    }
  }
  return merged;
}

/** a 中不属于 b 的区间（整数序号，左闭右开）。 */
export function subtractSpans(a, b) {
  let pieces = mergeSpans([a]);
  for (const cut of mergeSpans(b)) {
    const next = [];
    for (const piece of pieces) {
      if (!spansOverlap(piece, cut)) {
        next.push(piece);
        continue;
      }
      if (piece[0] < cut[0]) next.push([piece[0], cut[0]]);
      if (cut[1] < piece[1]) next.push([cut[1], piece[1]]);
    }
    pieces = next;
  }
  return pieces;
}

/** 区间是否包含整数序号。 */
export function spanHas(span, ordinal) {
  return span[0] <= ordinal && ordinal < span[1];
}

export function intervalContains(interval, value) {
  return interval[0] <= value && value < interval[1];
}

export function intervalRelation(interval, threshold) {
  if (interval[0] >= threshold) return 'above';
  if (interval[1] <= threshold) return 'below';
  return 'straddles';
}

export function formatSpan(span) {
  return `[${span[0]},${span[1]})`;
}

export function decodeSpan(value, label) {
  if (typeof value === 'string' && /^-?\d+(\.\d+)?\s*:\s*-?\d+(\.\d+)?$/.test(value)) {
    value = value.split(':').map(Number);
  }
  if (!validSpan(value)) {
    throw new ContractError('bad-span', `${label} 必须是 [start,end) 的两个数且 start<end`, { value });
  }
  return [value[0], value[1]];
}

export function lowerBound(sortedValues, target) {
  let lo = 0;
  let hi = sortedValues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedValues[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}
