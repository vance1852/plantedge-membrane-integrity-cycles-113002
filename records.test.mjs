import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("流量恢复早于可用的完整试压，测试会占保供缓冲。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[2].span[0]<records.events[3].at);
  assert.equal(records.events[4].span[1]-records.events[4].span[0],2);
});
