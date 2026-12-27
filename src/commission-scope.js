import { withTransaction } from './db.js';
import { bindSeat } from './org.js';

// 授权只在总单处于委派中、Owner 仍绑定且目标仍属原项目时有效。跨 await 必须重查。
export function commission(db, id) {
  const row = db.prepare(`
    SELECT c.*, i.project_id, i.title, i.criteria, i.state, i.blocked_reason, i.child_session_id,
           i.seat_id, p.state AS project_state, p.owner_seat_id AS current_owner, s.session_id,
           w.status AS plan_state
    FROM b_commissions c JOIN b_intents i ON i.id = c.intent_id
    LEFT JOIN b_projects p ON p.project_id = i.project_id
    LEFT JOIN b_work_plans w ON w.id=c.plan_id AND w.project_id=i.project_id
    LEFT JOIN b_seats s ON s.seat_id = c.owner_seat_id AND s.project_id = i.project_id AND s.state = 'active'
    WHERE c.intent_id = ?
  `).get(id);
  if (row) row.authors = JSON.parse(row.authors);
  return row;
}

export function requireOwner(db, id, sessionId) {
  const c = commission(db, id);
  if (!sessionId || !c || c.state !== 'delegated' || c.blocked_reason != null
      || c.project_state !== 'active' || c.current_owner !== c.owner_seat_id || c.seat_id !== c.owner_seat_id
      || (c.plan_id && c.plan_state !== 'active')
      || c.child_session_id !== sessionId || c.session_id !== sessionId || c.root_session_id === sessionId) {
    throw new Error('授权失败：需要当前项目有效总单及已绑定该单的负责人会话');
  }
  return c;
}

export function assignment(db, id) {
  return db.prepare('SELECT * FROM b_commission_jobs WHERE intent_id = ?').get(id);
}

export function requireAssignment(db, job, sessionId) {
  const c = requireOwner(db, job.parent_id, sessionId);
  const seat = db.prepare("SELECT project_id FROM b_seats WHERE seat_id=? AND state='active'").get(job.seat_id);
  if (job.plan_id !== c.plan_id || seat?.project_id !== c.project_id ||
      !(job.review_round ? c.reviewer === job.seat_id : c.authors.includes(job.seat_id))) {
    throw new Error('授权失败：席位或计划已超出总单范围');
  }
  return c;
}

// parentId 只由调度器注入，不映射用户参数。看板、旧工具也必须经过同一道门。
export function guardJob(db, input) {
  const job = assignment(db, String(input.id ?? '').trim());
  if (!job && !input.parentId) return false;
  if (!job || job.parent_id !== input.parentId || (input.seatId && input.seatId !== job.seat_id)) {
    throw new Error('授权失败：分工单仅由负责人通过总单调度和验收');
  }
  requireAssignment(db, job, input.callerSessionId);
  return true;
}

function guardBinding(db, id, sessionId, parent) {
  const job = assignment(db, id);
  const c = commission(db, job?.parent_id ?? id);
  if (!c) return;
  if (job) requireAssignment(db, job, c.child_session_id);
  if (parent !== (job ? c.child_session_id : c.root_session_id) ||
      c.state !== 'delegated' || c.blocked_reason != null || c.current_owner !== c.owner_seat_id) {
    throw new Error('授权失败：总单已失效或父会话与派发方不符');
  }
  const prior = db.prepare('SELECT child_session_id FROM b_intents WHERE id=?').get(id);
  const conflict = db.prepare(`
    SELECT 1 FROM b_commission_jobs j JOIN b_intents i ON i.id=j.intent_id
    WHERE j.parent_id=? AND j.seat_id<>? AND i.child_session_id=?
  `).get(c.intent_id, job?.seat_id ?? c.owner_seat_id, sessionId);
  if (conflict || sessionId === c.root_session_id || (job && c.child_session_id === sessionId)
      || (prior?.child_session_id && prior.child_session_id !== sessionId)) {
    throw new Error('授权失败：不可接管其他会话的派发，负责人、作者与验收人须独立');
  }
}

export function bindOrder(db, { id, token, seat_id }, sessionId, parent) {
  return withTransaction(db, () => {
    guardBinding(db, id, sessionId, parent);
    const grant = db.prepare(`
      UPDATE b_intents SET child_session_id=?, last_error=NULL
      WHERE id=? AND seat_id=? AND state='delegated' AND submit_token=?
    `).run(sessionId, id, seat_id, String(token));
    if (!grant.changes) throw new Error(`绑定授权失败：任务 ${id}、席位 ${seat_id} 与 token 不匹配，或任务不在 delegated 状态`);
    return bindSeat(db, { seat_id, sessionId });
  });
}

// DSH 只在真实收件事件里提供父子会话。消息只给单号和凭据，席位永远由派单记录确定。
export function bindDelivery(db, message, sessionId, parent) {
  const source = message?.source;
  if (!sessionId || !parent || source?.kind !== 'agent-message' || source.senderSessionId !== parent) return;
  for (const part of message.content ?? []) {
    const match = part.type === 'text' && /\nMind 派单 (t-\d+) ([\w-]+)$/.exec(part.text);
    if (!match) continue;
    const [, id, token] = match;
    if (!assignment(db, id) && !commission(db, id)) continue;
    const row = db.prepare("SELECT seat_id FROM b_intents WHERE id=? AND submit_token=? AND state='delegated'").get(id, token);
    if (row) return bindOrder(db, { id, token, seat_id: row.seat_id }, sessionId, parent);
  }
}
