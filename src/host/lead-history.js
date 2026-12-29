// 私聊回顾不枚举会话，不解析任意路径。仅按本机回执表里的坐标读 DSH 事件。
import { createHash } from 'node:crypto';
import { textOfEvent, skipsRecording, stripReminders } from '../session-digest.js';

// DSH 会把这些上下文块插在同一步的人类消息之后。它们不属于私聊，也不会切换发言者。
export const isContext = source => [
  'runtime-context', 'skill-catalog', 'model-selection', 'agent-instructions', 'working-directory',
  'plan-mode', 'session-reference', 'plugin-reference', 'ptc-mode',
].includes(source?.kind);

export function privateHeader(header, id) {
  return !!id && header?.id === id && header.origin == null && !header.parentSession
    && !header.delegationDepth && !header.isSeeded;
}

export function privateMessage(event) {
  const user = event?.type === 'user/message';
  const message = user ? event.data : event?.type === 'assistant/message' ? event.data?.message : null;
  if (typeof message?.id !== 'string' || !message.id || !Array.isArray(message.content)) return null;
  if (user ? message.role !== 'user' || message.source?.kind !== 'user'
    : message.role !== 'assistant' || message.source?.kind !== 'model'
      || message.content.some(b => b?.type === 'tool-call')) return null;
  const text = stripReminders(textOfEvent(event));
  if (!text || (user && skipsRecording(text))) return null;
  return { role: message.role, messageId: message.id, text,
    fingerprint: createHash('sha256').update(text).digest('hex') };
}

// 未挂载会话通过宿主持久层只读打开，禁止恢复 Agent 或触发任何模型。
export async function readLeadHistory(get, current, rows, signal) {
  const id = rows[0].session_id;
  const live = current.id === id ? current : get('sessions')?.get(id);
  const stored = live ? null : await get('sessionPersistence')?.open(id, 'read', { signal });
  const source = live ?? stored;
  const messages = new Map();
  try {
    if (!privateHeader(source?.header, id)) return messages;
    for (const row of rows) {
      signal?.throwIfAborted();
      if (row.session_id !== id || row.seq < (source.inheritedEventCount ?? 0)) continue;
      const [event] = live ? await live.readEvents(row.seq, row.seq + 1)
        : (await stored.read(row.seq, 1, { signal })).events;
      if (event?.seq !== row.seq) continue;
      const m = privateMessage(event);
      if (m && m.role === row.role && m.messageId === row.message_id && m.fingerprint === row.fingerprint) {
        messages.set(row.id, m.text);
      }
    }
    return messages;
  } finally {
    await stored?.close();
  }
}
