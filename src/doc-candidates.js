/**
 * 文档候选：会话里出现"像是一篇定稿"的信号时，留一条提醒。
 *
 * 刻意**不做生成**：把会话压成文档需要模型调用，而"哪段该进文档"用启发式判断不了。
 * 这一层只解决"没人想起来归档"——提醒存在了，写不写仍由模型/人决定。
 *
 * 两条触发（任一满足）：
 *   ① 关键词命中 ≥2 次（定稿 / 方案 / 纪要 / PRD / 验收标准 / 复盘）
 *   ② 本会话正文累计 ≥3000 字且消息 ≥4 条
 *
 * 都是粗判据，所以产物只是"候选"，不是文档。
 *
 * @module mind/doc-candidates
 */
import { randomUUID } from 'node:crypto';
import { composeCandidateDraft, readSessionDigest } from './session-digest.js';

const KEYWORDS = ['定稿', '方案', '纪要', '设计文档', 'PRD', '验收标准', '复盘', '决议'];
const HIT_THRESHOLD = 2;
const CHAR_THRESHOLD = 3000;
const MSG_THRESHOLD = 4;

/** 从会话事件里取纯文本；不是消息事件返回 ''。 */
export function textOfEvent(event) {
  const data = event?.data ?? {};
  const blocks = Array.isArray(data.content) ? data.content : [];
  const text = blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (text) return text;
  return typeof data.text === 'string' ? data.text : '';
}

/** 助手消息的正文：只取 text block（reasoning / tool-call 不进文档草稿）。 */
function assistantTextOfEvent(event) {
  const data = event?.data ?? {};
  const msg = data.message ?? data;
  const content = Array.isArray(msg.content) ? msg.content : [];
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/**
 * 每会话的轻量计数器（只在内存里，重启归零——候选表才是持久的那一份）。
 */
export function createDocTracker() {
  const bySession = new Map();
  const get = (id) => {
    if (!bySession.has(id)) {
      bySession.set(id, {
        chars: 0, msgs: 0, hits: 0,
        bestUser: '', bestAssistant: '', sessionTitle: '',
      });
    }
    return bySession.get(id);
  };

  return {
    /** 吃一条会话事件；会话 id 缺失时忽略（不猜）。 */
    note(sessionId, event) {
      if (!sessionId) return;
      const text = textOfEvent(event);
      const s = get(sessionId);
      if (event?.type === 'session/title' && typeof event?.data?.title === 'string' && event.data.title.trim()) {
        s.sessionTitle = event.data.title.trim();
      }
      if (event?.type === 'assistant/message') {
        const at = assistantTextOfEvent(event);
        if (at.length > s.bestAssistant.length) s.bestAssistant = at;
      }
      if (!text) return;
      if (event?.type === 'user/message' && text.length > s.bestUser.length) s.bestUser = text;
      s.msgs += 1;
      s.chars += text.length;
      for (const k of KEYWORDS) if (text.includes(k)) s.hits += 1;
    },

    /** 这一轮结束，值不值得留一条候选。 */
    shouldPropose(sessionId) {
      const s = bySession.get(sessionId);
      if (!s) return false;
      return s.hits >= HIT_THRESHOLD || (s.chars >= CHAR_THRESHOLD && s.msgs >= MSG_THRESHOLD);
    },

    /** 候选写下后清掉计数，避免同一会话反复提。 */
    forget(sessionId) { bySession.delete(sessionId); },

    /** 读计数（测试与观测用）。 */
    stats(sessionId) { return bySession.get(sessionId) ?? null; },
  };
}

/**
 * 落一条候选。同一会话已有 open 候选时不重复写。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{sessionId:string, reason:string, now?:number}} input
 * @returns {{ok:boolean, id?:string, reason?:string}}
 */
export function proposeCandidate(db, { sessionId, reason, title = null, excerpt = null, now = Date.now() }) {
  if (!sessionId) return { ok: false, reason: '缺 sessionId' };
  const exists = db.prepare(
    "SELECT id FROM b_doc_candidates WHERE session_id = ? AND status = 'open'",
  ).get(sessionId);
  if (exists) return { ok: true, id: exists.id, reason: 'already' };
  const id = `dc_${randomUUID().slice(0, 8)}`;
  db.prepare('INSERT INTO b_doc_candidates (id, session_id, reason, status, title, excerpt, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, sessionId, String(reason ?? ''), 'open', title ?? null, excerpt ?? null, now);
  return { ok: true, id };
}

/** 待归档候选（目录层与工具都用它，只有一处口径）。 */
export function listCandidates(db, { limit = 5 } = {}) {
  return db.prepare(`
    SELECT id, session_id, reason, title, excerpt, created_at FROM b_doc_candidates
    WHERE status = 'open' ORDER BY created_at DESC LIMIT ?
  `).all(Math.max(1, Math.min(Number(limit) || 5, 20))).map((r) => ({
    id: r.id, sessionId: r.session_id, reason: r.reason,
    title: r.title ?? null, excerpt: r.excerpt ?? null, createdAt: Number(r.created_at),
  }));
}

/** 某会话写了文档 → 该会话的候选自动收口。 */
export function markSessionDocumented(db, sessionId) {
  if (!sessionId) return 0;
  const r = db.prepare(
    "UPDATE b_doc_candidates SET status = 'done' WHERE session_id = ? AND status = 'open'",
  ).run(sessionId);
  return Number(r.changes ?? 0);
}

/** 处理一条候选：done（已归档）/ dismissed（忽略）/ open（重开）。 */
export function setCandidateStatus(db, { id, status } = {}) {
  const cid = String(id ?? '').trim();
  const next = String(status ?? '').trim();
  if (!cid) return { ok: false, reason: '需要候选 id' };
  if (!['done', 'dismissed', 'open'].includes(next)) return { ok: false, reason: '状态只能是 done / dismissed / open' };
  const row = db.prepare('SELECT id FROM b_doc_candidates WHERE id = ?').get(cid);
  if (!row) return { ok: false, reason: `候选不存在：${cid}` };
  db.prepare('UPDATE b_doc_candidates SET status = ? WHERE id = ?').run(next, cid);
  return { ok: true, id: cid, status: next };
}

/**
 * 把候选变成可编辑文档草稿：新候选直接取入库的 title/excerpt；
 * 老候选（v26 及以前没有摘要列）首次使用时从本机会话记录提取并回填。
 */
export function prepareCandidate(db, { id, now = Date.now() } = {}) {
  const cid = String(id ?? '').trim();
  if (!cid) return { ok: false, reason: '需要候选 id' };
  const row = db.prepare('SELECT * FROM b_doc_candidates WHERE id = ?').get(cid);
  if (!row) return { ok: false, reason: `候选不存在：${cid}` };
  let title = row.title ?? null;
  let excerpt = row.excerpt ?? null;
  let hydrated = false;
  if (!title || !excerpt) {
    let digest = null;
    try { digest = readSessionDigest(row.session_id); } catch { digest = null; }
    if (digest?.found) {
      const draft = composeCandidateDraft({ sessionId: row.session_id, ...digest });
      if (!title) title = draft.title;
      if (!excerpt) excerpt = draft.body;
      db.prepare('UPDATE b_doc_candidates SET title = ?, excerpt = ? WHERE id = ?').run(title, excerpt, cid);
      hydrated = true;
    }
  }
  if (!title || !excerpt) {
    return {
      ok: false, id: cid,
      reason: `找不到会话 ${row.session_id} 的可提取记录；可用「新建文档」手动写，或忽略该候选`,
    };
  }
  return {
    ok: true, action: 'doc_candidate_prepare', id: cid,
    title, body: excerpt, sourceRef: `session:${row.session_id}`, hydrated,
    candidate: { id: cid, sessionId: row.session_id, reason: row.reason, title, createdAt: Number(row.created_at) },
  };
}
