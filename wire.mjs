import { connect } from 'node:net';

/**
 * 网关报文重组。
 *
 * 约定见 README：fixtures/wire.json 保存多次 TCP 连接收到的十六进制分片，
 * 同一连接内分片直接拼接，分片边界没有消息含义；拼好后是 UTF-8 的换行分隔
 * JSON 信封 { channel, session, record }。
 */

/** 把十六进制字符串或 Buffer 分片原样拼成一个 Buffer。 */
export function reassemble(chunks, encoding = 'hex') {
  return Buffer.concat(chunks.map(chunk => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding))));
}

/** 解析一段 UTF-8 文本中的换行分隔信封，空行忽略。 */
export function parseEnvelopes(text) {
  const envelopes = [];
  const lines = text.toString('utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let envelope;
    try {
      envelope = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`第 ${index + 1} 行不是合法 JSON 信封：${error.message}`);
    }
    const { channel, session, record } = envelope;
    if (typeof channel !== 'string' || typeof session !== 'string' || record === null || typeof record !== 'object') {
      throw new Error(`第 ${index + 1} 行信封缺少 channel/session/record 字段`);
    }
    envelopes.push({ channel, session, record });
  });
  return envelopes;
}

/**
 * 合并多个 TCP 会话的分片（wire.json 的结构：会话 -> 分片数组）。
 * 重传的同一信封只保留首次出现，顺序按到达先后。
 */
export function mergeSessions(sessions, encoding = 'hex') {
  const seen = new Set();
  const merged = [];
  sessions.forEach((chunks, sessionIndex) => {
    const text = reassemble(chunks, encoding).toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      const key = line.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      let envelope;
      try {
        envelope = JSON.parse(key);
      } catch {
        throw new Error(`会话 ${sessionIndex} 中存在无法解析的报文行`);
      }
      merged.push(envelope);
    }
  });
  return merged;
}

/** 按 channel 分组，组内保持到达顺序。 */
export function groupByChannel(envelopes) {
  const groups = new Map();
  for (const envelope of envelopes) {
    if (!groups.has(envelope.channel)) groups.set(envelope.channel, []);
    groups.get(envelope.channel).push(envelope.record);
  }
  return groups;
}

/** 只走回环地址：建立一次连接并收齐对端写出的字节。 */
export async function readLoopback(port, host = '127.0.0.1') {
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error('报文联调只允许回环地址');
  }
  const client = connect({ host, port });
  const chunks = [];
  for await (const buffer of client) chunks.push(buffer);
  return Buffer.concat(chunks);
}

/** 回环读取一整个报文流并解析为信封数组。 */
export async function fetchEnvelopes(port, host = '127.0.0.1') {
  return parseEnvelopes(await readLoopback(port, host));
}
