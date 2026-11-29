import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("重叠的摘要和原样补回只覆盖部分交集。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.summaries[0].span[1]>records.summaries[1].span[0]);
  assert.notEqual(records.thresholds[0],records.thresholds[1]);
  assert.equal(records.events[1].values.length,2);
});
