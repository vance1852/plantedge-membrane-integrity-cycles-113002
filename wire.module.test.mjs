import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import {
  reassemble,
  parseEnvelopes,
  mergeSessions,
  groupByChannel,
  readLoopback,
  fetchEnvelopes,
} from './wire.mjs';

const sessions = JSON.parse(await readFile('fixtures/wire.json', 'utf8'));

test('分片边界没有消息含义，重组后为完整 UTF-8 信封', () => {
  for (const chunks of sessions) {
    const text = reassemble(chunks).toString('utf8');
    const envelopes = parseEnvelopes(text);
    assert.ok(envelopes.length >= 1);
    for (const envelope of envelopes) {
      assert.equal(envelope.channel, 'events');
      assert.equal(envelope.session, 'F1');
      assert.equal(typeof envelope.record.kind, 'string');
    }
  }
});

test('两会话合并得到 records 中的全部六条事件，重传信封去重', () => {
  const merged = mergeSessions(sessions);
  assert.equal(merged.length, 6);
  const kinds = merged.map(e => e.record.kind);
  assert.deepEqual(kinds, ['received', 'normalizedFlux', 'pressure', 'closed', 'pressure', 'buffer-in']);
  // 把第一个会话整体重传一次，合并结果不变。
  const retransmitted = mergeSessions([...sessions, sessions[0]]);
  assert.equal(retransmitted.length, 6);
});

test('按 channel 分组并保留到达顺序', () => {
  const groups = groupByChannel(mergeSessions(sessions));
  assert.deepEqual([...groups.keys()], ['events']);
  assert.equal(groups.get('events').length, 6);
});

test('畸形信封会被识别', () => {
  assert.throws(() => parseEnvelopes('{not json}'), /合法 JSON/);
  assert.throws(() => parseEnvelopes(JSON.stringify({ channel: 'x' })), /缺少 channel\/session\/record/);
});

test('回环地址可收齐字节并直接解析信封，非回环地址被拒绝', async () => {
  const relay = createServer(socket => {
    for (const chunks of sessions) {
      for (const chunk of chunks) socket.write(Buffer.from(chunk, 'hex'));
    }
    socket.end();
  });
  relay.listen({ host: '127.0.0.1', port: 0 });
  await once(relay, 'listening');
  try {
    const { port } = relay.address();
    const raw = await readLoopback(port);
    assert.equal(raw.toString('hex'), sessions.flat().join(''));
    const envelopes = await fetchEnvelopes(port);
    assert.equal(envelopes.length, 6);
  } finally {
    relay.close();
    await once(relay, 'close');
  }
  await assert.rejects(readLoopback(80, '10.0.0.1'), /回环/);
});
