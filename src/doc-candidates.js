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
import { addToDigest, candidateView, composeCandidateDraft, readSessionDigest, textOfEvent } from './session-digest.js';
export { textOfEvent };

const KEYWORDS = ['定稿', '方案', '纪要', '设计文档', 'PRD', '验收标准', '复盘', '决议'];
const HIT_THRESHOLD = 2;
const CHAR_THRESHOLD = 3000;
const MSG_THRESHOLD = 4;

/**
 * 每会话的轻量计数器（只在内存里，重启归零——候选表才是持久的那一份）。
 */
export function createDocTracker() {
  const bySession = new Map();
  const get = (id) => {
    if (!bySession.has(id)) {
      bySession.set(id, {
        chars: 0, msgs: 0, hits: 0,
        userText: '', assistantText: '', sessionTitle: '',
      });
    }
    return bySession.get(id);
  };

  return {
    /** 吃一条会话事件；会话 id 缺失时忽略（不猜）。 */
    note(sessionId, event, text = textOfEvent(event)) {
      if (!sessionId) return;
      if (!text && event?.type !== 'session/title') return;
      // 至少有一条真实请求，才累计后续答复。转发唤醒的代理不因长交卷反复触发归档。
      if (event?.type === 'assistant/message' && !bySession.get(sessionId)?.userText) return;
      const s = get(sessionId);
      if (!addToDigest(s, event, text)) return;
      s.msgs += 1;
      s.chars += text.length;
      for (const k of KEYWORDS) if (text.includes(k)) s.hits += 1;
    },

    /** 这一轮结束，值不值得留一条候选。 */
    shouldPropose(sessionId) {
      const s = bySession.get(sessionId);
      if (!s || s.skipDraft) return false;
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

/**
 * 目录层的会话级候选提醒（纯查询，不写库）。
 * afterCreatedAt 为 null 表示本进程内首次渲染该会话：只取当前最大 created_at 作基线，不催已有存量；
 * 之后只报 created_at 大于游标的 open 候选并推进游标，同一候选只报一次。
 */
export function docCandidateNotice(db, sessionId, afterCreatedAt = null) {
  if (!sessionId) return { text: '', cursor: Number(afterCreatedAt ?? 0) };
  if (afterCreatedAt === null || afterCreatedAt === undefined) {
    const base = db.prepare(
      'SELECT COALESCE(MAX(created_at), 0) AS mx FROM b_doc_candidates WHERE session_id = ?',
    ).get(sessionId);
    return { text: '', cursor: Number(base.mx) };
  }
  const after = Number(afterCreatedAt) || 0;
  const row = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(MAX(created_at), 0) AS mx FROM b_doc_candidates
    WHERE session_id = ? AND status = 'open' AND created_at > ?
  `).get(sessionId, after);
  const n = Number(row?.n ?? 0);
  if (!n) return { text: '', cursor: after };
  return {
    text: `## 待归档文档\n本会话新增 ${n} 篇候选（\`document\` op=candidates 查看）`,
    cursor: Number(row.mx),
  };
}

/** 看板和显式请求全局的根会话可省略 sessionId。按会话过滤必须在截断前完成。 */
export function listCandidates(db, { limit = 5, sessionId = null } = {}) {
  return db.prepare(`
    SELECT id, session_id, reason, title, excerpt, created_at FROM b_doc_candidates
    WHERE status = 'open' AND (? IS NULL OR session_id = ?)
    ORDER BY created_at DESC LIMIT ?
  `).all(sessionId, sessionId, Math.max(1, Math.min(Number(limit) || 5, 20))).map((r) => ({
    id: r.id, sessionId: r.session_id, reason: r.reason,
    ...candidateView(r.title, r.excerpt, r.session_id), createdAt: Number(r.created_at),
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
  ({ title, excerpt } = candidateView(title, excerpt, row.session_id));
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
