/**
 * Project 讨论/群聊时间线的持久层（同一张表、同一 (project_id, seq) 单调游标）。
 *
 * 现行群聊（`room.js`）：`message` 行直接存发言正文（只有这一份），`author_name` 与 `meta` 存发言时展示快照；
 * `pass` 是「没有补充」灰字游标行（不进上下文），`event` 是轻量系统提示。
 * proposal 是提议原文。decision 按提议序号唯一，含工单号为确认，无工单号为拒绝。
 * 历史 P9 行（`discussion/dispatch/receipt`）保持原语义可读：receipt 正文仍只从对应 attempt 的 `b_attempts` 投影，不存第二份。
 */

import { noteReceiptReply } from './work-events.js';

export const DISCUSSION_KINDS = ['discussion', 'dispatch', 'receipt', 'message', 'pass', 'event', 'proposal', 'decision'];

/** 投递成功但同步回执未带子会话 id 时的过程提示：不是错误，不作为红字展示。 */
export const DISPATCH_PENDING_NOTE = '已派发；宿主未回传会话 id（子代理先绑定席位，之后按 seat 或 token 交卷）';
export const WAITING_FOR_APPROVAL = '群单等待宿主审批，尚未启动执行会话';

// v15 的历史形状只供原位迁移使用；新库与 v16 迁移使用下面的当前 DDL。
export const DDL_DISCUSSION_V15 = `
CREATE TABLE IF NOT EXISTS b_project_discussion (
  project_id       TEXT NOT NULL,
  seq              INTEGER NOT NULL,          -- 项目内从 1 递增；由 BEGIN IMMEDIATE 保护取号
  kind             TEXT NOT NULL,             -- discussion | dispatch | receipt
  body             TEXT,                      -- 只有 discussion 存正文；dispatch/receipt 都是投影
  actor_session_id TEXT,                      -- 讨论消息的真实宿主会话；历史/系统行可空
  seat_id          TEXT,                      -- 被明确指定的回复席位
  intent_id        TEXT,                      -- 现有 b_intents 权威任务
  in_reply_to_seq  INTEGER,                   -- 所回复的 discussion seq
  dedup_key        TEXT,                      -- JSON 编码的结构化幂等键；不是分隔符拼串
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE INDEX IF NOT EXISTS b_project_discussion_after
  ON b_project_discussion(project_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS b_project_discussion_dedup
  ON b_project_discussion(project_id, kind, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS b_project_discussion_intent_kind
  ON b_project_discussion(intent_id, kind) WHERE intent_id IS NOT NULL;
`;

/** 当前讨论表 DDL：v16 的 attempt 形状，加 v28 的 author_name / meta 两列。 */
export const DDL_DISCUSSION = `
CREATE TABLE IF NOT EXISTS b_project_discussion (
  project_id       TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  kind             TEXT NOT NULL,
  body             TEXT,
  actor_session_id TEXT,
  seat_id          TEXT,
  intent_id        TEXT,
  in_reply_to_seq  INTEGER,
  attempt          INTEGER,                   -- 与 b_attempts.attempt 对齐；NULL 仅 discussion/旧行
  author_name      TEXT,                      -- v28：发言时展示名快照
  meta             TEXT,                      -- v28：JSON 文本元数据（引用/批次/展示快照等）
  dedup_key        TEXT,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE INDEX IF NOT EXISTS b_project_discussion_after
  ON b_project_discussion(project_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS b_project_discussion_dedup
  ON b_project_discussion(project_id, kind, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS b_project_discussion_intent_attempt
  ON b_project_discussion(intent_id, kind, attempt)
  WHERE intent_id IS NOT NULL AND attempt IS NOT NULL;
CREATE INDEX IF NOT EXISTS b_project_discussion_decision
  ON b_project_discussion(project_id, in_reply_to_seq) WHERE kind='decision';
`;

const receiptProposalJoin = `LEFT JOIN b_project_discussion original ON d.kind='receipt' AND d.author_name IS NULL
  AND original.project_id=d.project_id AND original.seq=d.in_reply_to_seq
  AND original.kind='proposal' AND original.seat_id=d.seat_id`;

const ENTRY_SELECT = `
  SELECT d.project_id, d.seq, d.kind, d.body, d.actor_session_id, d.seat_id,
         COALESCE(d.intent_id, choice.intent_id) AS intent_id, choice.seq AS decision_seq,
         d.in_reply_to_seq, d.attempt AS timeline_attempt, d.dedup_key, d.created_at,
         d.author_name, d.meta, original.meta AS receipt_proposal, choice.meta AS decision_meta,
         i.state AS intent_state, i.last_error AS intent_last_error,
         CASE WHEN d.kind='proposal' AND i.project_id=d.project_id AND choice.attempt=0
              AND choice.in_reply_to_seq=d.seq AND choice.seat_id=d.seat_id THEN i.seat_id END AS work_seat,
         CASE WHEN d.kind='proposal' AND i.id IS NOT NULL THEN
           (SELECT MAX(t.attempt) FROM b_attempts t WHERE t.intent_id=i.id) END AS latest_attempt,
         a.artifacts AS attempt_artifacts, prior.note AS previous_note,
         a.result AS attempt_result, a.submitted_at AS attempt_submitted_at,
         a.verdict AS attempt_verdict, a.note AS attempt_note
    FROM b_project_discussion d
    LEFT JOIN b_project_discussion choice ON d.kind='proposal' AND choice.kind='decision'
      AND choice.project_id=d.project_id AND choice.in_reply_to_seq=d.seq
    ${receiptProposalJoin}
    LEFT JOIN b_intents i ON i.id = COALESCE(d.intent_id, choice.intent_id)
    LEFT JOIN b_attempts a ON a.intent_id = d.intent_id AND a.attempt = d.attempt
    LEFT JOIN b_attempts prior ON d.kind='receipt' AND prior.intent_id=a.intent_id
      AND prior.attempt=a.attempt-1 AND prior.verdict='rejected'
`;

function numberOrNull(value) {
  return value == null ? null : Number(value);
}

function serializeMeta(value) {
  if (value == null) return null;
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? null);
}

function parseMeta(raw) {
  if (raw == null || raw === '') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// 旧版回执未冻结昵称。只从同群同席位的原提议补回，不能拿提出任务的 Lead 当执行人。
const authorName = row => row.author_name ?? parseMeta(row.receipt_proposal)?.displayName ?? null;

// 认证证据页只取指定交付的作者快照，无需载入原群聊或整段交付。
export function receiptAuthorLookup(db) {
  const find = db.prepare(`SELECT d.author_name,d.meta,original.meta AS receipt_proposal
    FROM b_project_discussion d ${receiptProposalJoin}
    WHERE d.kind='receipt' AND d.intent_id=? AND d.attempt=? AND d.project_id=? AND d.seat_id=?`);
  return (row) => {
    const r = find.get(row.source_intent ?? row.intent_id, row.source_attempt ?? row.attempt, row.project_id, row.seat_id);
    return r && parseMeta(r.meta)?.channelWork === true ? authorName(r) : null;
  };
}

function toEntry(row) {
  if (!row) return null;
  const kind = String(row.kind);
  const seatId = row.seat_id ?? null;
  const anchor = numberOrNull(row.in_reply_to_seq);
  return {
    projectId: row.project_id,
    seq: Number(row.seq),
    kind,
    // receipt 正文只认本行指向的 attempt；dispatch 文案只认动作与目标，均不复制正文。
    body: kind === 'receipt'
      ? (row.attempt_result ?? '')
      : kind === 'dispatch'
        ? `请求 ${seatId ?? '未知席位'} 只读回复讨论 #${anchor ?? '?'}`
        : String(row.body ?? ''),
    actor: kind === 'discussion' ? 'lead' : seatId,
    actorSessionId: row.actor_session_id ?? null,
    authorName: authorName(row),
    meta: parseMeta(row.meta),
    seatId,
    intentId: row.intent_id ?? null,
    ...(kind === 'proposal' && { workSeatId: row.work_seat, latestAttempt: numberOrNull(row.latest_attempt) }),
    ...(kind === 'proposal' && parseMeta(row.decision_meta)?.lessonHints === false && { lessonHints: false }),
    ...(kind === 'proposal' && row.intent_state === 'delegated' &&
      row.intent_last_error === WAITING_FOR_APPROVAL && { awaitingApproval: true }),
    ...(kind === 'receipt' && { attemptArtifacts: parseMeta(row.attempt_artifacts), previousNote: row.previous_note }),
    inReplyToSeq: anchor,
    // receipt 的状态跟着自己那次 attempt 的验收结论走，不被后续返工/验收串染。
    intentState: kind === 'receipt'
      ? (row.attempt_verdict ?? 'submitted')
      : kind === 'proposal' && !row.intent_id ? (row.decision_seq ? 'declined' : 'pending')
      : (row.intent_state ?? null),
    // last_error 只可能属于「当前未化解投递/执行失败」：固定过程提示、receipt 和已交卷/已结任务一律不投。
    intentLastError: (kind === 'dispatch' || kind === 'proposal')
      && row.intent_last_error
      && row.intent_last_error !== DISPATCH_PENDING_NOTE
      && row.intent_last_error !== WAITING_FOR_APPROVAL
      && !['done', 'submitted', 'cancelled'].includes(row.intent_state)
      ? row.intent_last_error
      : null,
    attemptVerdict: kind === 'receipt' ? (row.attempt_verdict ?? null) : null,
    attemptNote: kind === 'receipt' ? (row.attempt_note ?? null) : null,
    attempt: numberOrNull(row.timeline_attempt),
    createdAt: Number(row.created_at),
    attemptSubmittedAt: numberOrNull(row.attempt_submitted_at),
  };
}

/** @returns {object|null} */
export function readDiscussionEntry(db, projectId, seq) {
  return toEntry(db.prepare(`${ENTRY_SELECT} WHERE d.project_id = ? AND d.seq = ?`).get(projectId, seq));
}

// 展示与实际写入共用判据。回执只代表自己的轮次，不能用工单的实时状态替代验收结论。
function latestChannelReceipt(receipt, proposal) {
  return receipt?.kind === 'receipt' && receipt.meta?.channelWork === true && receipt.attemptSubmittedAt != null
    && proposal?.kind === 'proposal' && !!proposal.meta?.id && proposal.projectId === receipt.projectId
    && proposal.seq === receipt.inReplyToSeq && !!receipt.intentId && proposal.intentId === receipt.intentId
    && !!receipt.seatId && proposal.seatId === receipt.seatId && proposal.workSeatId === receipt.seatId
    && proposal.latestAttempt === receipt.attempt;
}

export function canReviewReceipt(receipt, proposal) {
  return latestChannelReceipt(receipt, proposal) && proposal.intentState === 'submitted' && !receipt.attemptVerdict;
}

export function canReworkReceipt(receipt, proposal) {
  return latestChannelReceipt(receipt, proposal) && ['rejected', 'open'].includes(proposal.intentState)
    && receipt.attemptVerdict === 'rejected' && !!receipt.attemptNote?.trim();
}

/** 群列表一次取齐最近消息和仍需用户处理的旧卡。决策投影回原卡，不另占一个气泡。 */
export function roomTimeline(db, projectId) {
  return db.prepare(`WITH unresolved AS (
    SELECT p.seq, p.in_reply_to_seq AS source FROM b_project_discussion p
      LEFT JOIN b_project_discussion c ON c.project_id=p.project_id AND c.kind='decision' AND c.in_reply_to_seq=p.seq
      LEFT JOIN b_intents w ON w.id=c.intent_id AND w.project_id=p.project_id
      WHERE p.project_id=? AND p.kind='proposal' AND
        (c.seq IS NULL OR w.state IN ('open','delegated','submitted','rejected'))
    UNION ALL
    SELECT r.seq, r.in_reply_to_seq FROM b_project_discussion r
      JOIN b_intents w ON w.id=r.intent_id AND w.project_id=r.project_id
      JOIN b_project_discussion c ON c.project_id=r.project_id AND c.kind='decision'
        AND c.intent_id=w.id AND c.in_reply_to_seq=r.in_reply_to_seq AND c.attempt=0
      WHERE r.project_id=? AND r.kind='receipt' AND w.state IN ('submitted','rejected','open','delegated')
        AND r.attempt=(SELECT MAX(t.attempt) FROM b_attempts t WHERE t.intent_id=w.id)
    )
    ${ENTRY_SELECT}
    WHERE d.project_id=? AND d.seq IN (
      SELECT seq FROM (SELECT seq FROM b_project_discussion WHERE project_id=? AND kind<>'decision'
        ORDER BY seq DESC LIMIT 200)
      UNION ALL SELECT seq FROM unresolved
      UNION ALL SELECT source FROM unresolved
    ) ORDER BY d.seq`).all(projectId, projectId, projectId, projectId).map(toEntry);
}

/**
 * after 是严格大于；多取一行只用于 hasMore，不把它泄进 entries。
 * nextAfter 是下一次请求的游标；空页保持传入 after，不倒退。
 */
export function listDiscussionEntries(db, input = {}) {
  const projectId = String(input.projectId ?? '').trim();
  const after = Number(input.after ?? 0);
  const limit = Number(input.limit ?? 200);
  if (!projectId) throw new Error('discussion list 需要 project_id');
  if (!Number.isSafeInteger(after) || after < 0) throw new Error('after 必须是非负安全整数');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('limit 必须是 1…200 的整数');
  const rows = db.prepare(`${ENTRY_SELECT}
    WHERE d.project_id = ? AND d.seq > ? ORDER BY d.seq ASC LIMIT ?`)
    .all(projectId, after, limit + 1);
  const hasMore = rows.length > limit;
  const entries = rows.slice(0, limit).map(toEntry);
  return {
    entries,
    hasMore,
    nextAfter: entries.length ? entries[entries.length - 1].seq : after,
  };
}

/** 在已经打开的写事务里追加一行；项目内序号只有这一处取号实现。 */
export function appendDiscussionInTx(db, input) {
  const projectId = String(input.projectId ?? '').trim();
  const kind = String(input.kind ?? '');
  if (!projectId) throw new Error('讨论写入需要 projectId');
  if (!DISCUSSION_KINDS.includes(kind)) throw new Error(`未知讨论时间线类型：${kind}`);
  const seq = Number(db.prepare(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM b_project_discussion WHERE project_id = ?',
  ).get(projectId).next);
  db.prepare(`
    INSERT INTO b_project_discussion(
      project_id, seq, kind, body, actor_session_id, seat_id, intent_id,
      in_reply_to_seq, attempt, dedup_key, author_name, meta, created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    projectId, seq, kind, input.body ?? null, input.actorSessionId ?? null,
    input.seatId ?? null, input.intentId ?? null, input.inReplyToSeq ?? null,
    input.attempt ?? null, input.dedupKey ?? null,
    input.authorName ?? null, serializeMeta(input.meta), input.now ?? Date.now(),
  );
  if (kind === 'message' && !input.seatId && input.ownerFeedback === true) {
    noteReceiptReply(db, { ...input, projectId, now: input.now ?? Date.now() }, seq);
  }
  return readDiscussionEntry(db, projectId, seq);
}

/** DatabaseSync 在 Node 24 提供 isTransaction；嵌套调用直接复用外层事务。 */
export function withDiscussionTx(db, fn) {
  if (db.isTransaction === true) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw error;
  }
}

/**
 * submitIntent 的唯一讨论投影钩子。普通任务无 dispatch 或已确认提议时完全不动。
 * 同一 attempt 重放复用已有 receipt；新的真实 attempt 追加新 seq，after=旧seq 也能发现返工。
 */
export function projectDiscussionReceipt(db, input = {}) {
  const intentId = String(input.intentId ?? '').trim();
  const attempt = Number(input.attempt);
  if (!intentId || !Number.isSafeInteger(attempt) || attempt < 1) return null;
  const dispatch = db.prepare(`
    SELECT project_id, seat_id, in_reply_to_seq FROM b_project_discussion
    WHERE intent_id = ? AND kind = 'dispatch' AND attempt = ?
  `).get(intentId, attempt) ?? db.prepare(`
    SELECT d.project_id, i.seat_id, d.in_reply_to_seq, 1 AS channel_work
    FROM b_project_discussion d JOIN b_intents i ON i.id=d.intent_id AND i.project_id=d.project_id
    WHERE d.intent_id=? AND d.kind='decision' AND d.attempt=0
  `).get(intentId);
  if (!dispatch) return null;
  const existing = db.prepare(`
    SELECT seq FROM b_project_discussion WHERE intent_id = ? AND kind = 'receipt' AND attempt = ?
  `).get(intentId, attempt);
  if (existing) return readDiscussionEntry(db, dispatch.project_id, existing.seq);
  const original = dispatch.channel_work && readDiscussionEntry(db, dispatch.project_id, dispatch.in_reply_to_seq);
  return appendDiscussionInTx(db, {
    projectId: dispatch.project_id,
    kind: 'receipt',
    body: null,
    seatId: dispatch.seat_id,
    authorName: original?.kind === 'proposal' && original.seatId === dispatch.seat_id
      ? original.meta?.displayName : null,
    meta: dispatch.channel_work ? { channelWork: true } : null,
    intentId,
    inReplyToSeq: dispatch.in_reply_to_seq,
    attempt,
    now: input.now ?? Date.now(),
  });
}
