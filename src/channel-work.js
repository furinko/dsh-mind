/**
 * 群里只存提议。用户决定后将原消息和普通工单原子关联，随后由既有委派流程占用工单、唤醒席位。
 * 既不把讨论会话升级为执行会话，也不从任何消息正文判定授权。
 */
import { randomUUID } from 'node:crypto';
import { callerIsRoot, callerSessionId, workDirectory } from './host/caller.js';
import { appendDiscussionInTx, readDiscussionEntry, withDiscussionTx } from './discussion-store.js';
import { getGroupMember } from './room-store.js';
import { liveReadiness, projectProblem, seatProblem } from './org.js';
import { openIntent, delegateIntent } from './intents.js';

// 普通派单会唤醒父会话。群单只借用本次调用的根环境，正式回执统一由 submitIntent 投影。
export function createChannelWorkers(db, bridge) {
  // startActivation 返回前就会触发 agent/created。先登记，重派时也保留旧句柄的隔离。
  const workers = new Set(db.prepare(`SELECT i.child_session_id FROM b_intents i
    JOIN b_project_discussion d ON d.intent_id=i.id AND d.kind='decision'
    WHERE i.child_session_id IS NOT NULL`).all().map(row => row.child_session_id));

  async function dispatch(exec, payload, { id, token }) {
    const childId = randomUUID();
    workers.add(childId);
    let activation;
    try {
      activation = await bridge.startWork({ parentSessionId: callerSessionId(exec), childId, payload, exec });
    } catch {
      workers.delete(childId);
      return { ok: false, error: '宿主未能启动隔离的群聊工单，未转发给主会话' };
    }
    // 记录宿主已接收的执行会话，席位仍由 org bind 绑定。不能改写更晚的一次派发。
    db.prepare(`UPDATE b_intents SET child_session_id=?
      WHERE id=? AND submit_token=? AND child_session_id IS NULL`).run(childId, id, token);
    // 只投影明确交卷的内容，绝不把工作会话末尾的文字、诊断信息或凭据发进群。
    activation.result.then(() => {
      if (!db.isOpen) return;
      db.prepare(`UPDATE b_intents SET last_error=?, last_activity_at=?
        WHERE id=? AND child_session_id=? AND submit_token=? AND state='delegated'`)
        .run('执行会话已结束，未收到正式交付，请核对现场后重试', Date.now(), id, childId, token);
    }).catch(() => { /* 插件可能已卸载 */ });
    return { ok: true };
  }
  return { dispatch, isWorker: sid => workers.has(sid) };
}

export async function decideChannelWork(db, input, env, exec) {
  const { action, project_id: projectId, seq, proposal_id: proposalId } = input;
  const sessionId = callerSessionId(exec);
  const fail = reason => ({ ok: false, action, reason });
  if (!exec.boardOwner || !callerIsRoot(exec) || input.session_id !== sessionId) return fail('请本人在群内操作');
  if (typeof projectId !== 'string' || !Number.isSafeInteger(seq) || !proposalId) return fail('提议标识不完整');
  function current() {
    const p = readDiscussionEntry(db, projectId, seq);
    if (p?.kind !== 'proposal' || p.meta?.id !== proposalId) throw new Error('提议不存在或已变化，请刷新群聊');
    return p;
  }
  function record(p, intentId = null) {
    appendDiscussionInTx(db, { projectId, kind: 'decision', actorSessionId: sessionId,
      seatId: p.seatId, inReplyToSeq: seq, dedupKey: String(seq), intentId, attempt: intentId ? 0 : null });
  }
  if (action === 'discussion_dismiss') {
    return withDiscussionTx(db, () => {
      const p = current();
      if (p.intentId) return fail('该提议已确认，请查看工单');
      if (p.intentState === 'pending') record(p);
      return { ok: true, action, state: 'declined' };
    });
  }
  const p = current();
  if (action !== 'discussion_confirm' || p.intentState === 'declined') return fail('这条提议已拒绝或不可执行');
  const seatId = p.seatId;
  const delivery = env.delivery(exec);
  const readiness = await liveReadiness(db, env, exec, { projectId, seatIds: [seatId] });
  const caller = { callerIsLead: true, callerSessionId: sessionId, readiness };
  const claim = withDiscussionTx(db, () => {
    // 技能复验期间可能发生第二次点击、拒绝、切换目录或项目归档。
    const latest = current();
    if (latest.intentState === 'declined') return fail('这条提议已拒绝');
    if (latest.intentId && (latest.intentState !== 'open' || input.retry_id !== latest.intentId)) {
      return fail('该提议已确认，请查看原工单');
    }
    const cwd = workDirectory(env, exec);
    if (!cwd || cwd !== input.work_directory || env.get('agents')?.get(sessionId) !== exec.agent) {
      return fail('工作目录或主会话已变化，请刷新后核对');
    }
    const seat = db.prepare("SELECT post_id FROM b_seats WHERE project_id=? AND seat_id=? AND state='active'").get(projectId, seatId);
    const member = getGroupMember(db, projectId, seatId);
    if (!seat || seat.post_id !== p.meta.postId || member?.enabled === false) return fail('执行席位已变更或停用，请重新点名');
    const problem = projectProblem(db, projectId, readiness) || seatProblem(db, projectId, seatId, readiness)
      || delivery.checkDispatch?.();
    if (problem) return fail(problem);
    if (db.prepare("SELECT 1 FROM b_intents WHERE seat_id=? AND state='delegated'").get(seatId)) {
      return fail('该成员正在执行其他工单，请稍后确认或请另一位成员接手');
    }
    const model = member?.modelOverride;
    let id = latest.intentId;
    if (!id) {
      id = openIntent(db, { ...caller, projectId, title: p.meta.title,
        criteria: '改动范围限于 ' + p.meta.scope + '\n验收条件 ' + p.meta.criteria }).id;
      record(latest, id);
    }
    return { ok: true, id, model };
  });
  if (!claim.ok) return claim;
  const { id, model } = claim;
  // 与事务之间没有 await。delegateIntent 在第一次让出执行权前按 open 占单，失败留原单供显式重试。
  const result = await delegateIntent(db, { ...delivery, ...caller, id, seatId, callerSession: sessionId,
    provider: model?.provider, model: model?.model, reasoningEffort: model?.reasoningEffort });
  return { ok: result.ok, action, id, state: result.state, ...(!result.ok && { reason: '未派出，请核对工单状态后重试' }) };
}
