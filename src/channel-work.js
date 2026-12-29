/**
 * 本人确认后将群提议与工单关联。验收针对指定回执，返工沿用原单并独立确认。
 * 群发言会话始终只读，实际派单走既有委派流程。
 */
import { randomUUID } from 'node:crypto';
import { callerIsRoot, callerSessionId, workDirectory } from './host/caller.js';
import { appendDiscussionInTx, readDiscussionEntry, canReviewReceipt, canReworkReceipt,
  WAITING_FOR_APPROVAL, withDiscussionTx } from './discussion-store.js';
import { getGroupMember } from './room-store.js';
import { liveReadiness, projectProblem, seatProblem } from './org.js';
import { channelTransition } from './channel-transition.js';
import { openIntent, delegateIntent, closeIntent, reopenIntent, REWORK_NOTE_MAX } from './intents.js';
import { noteReviewDue } from './work-events.js';

// 普通派单会唤醒父会话。群单只借用本次调用的根环境，正式回执统一由 submitIntent 投影。
export function createChannelWorkers(db, bridge, env = {}) {
  const starting = new Set();
  // 只保护在途及待验收的工单。重派后旧轮无权继续工作，结单不改变以后的普通会话语义。
  const lookup = db.prepare(`SELECT i.id,i.state,i.child_session_id FROM b_intents i
    WHERE i.id=(SELECT intent_id FROM b_channel_runs WHERE child_session_id=?)
      AND i.state IN ('delegated','submitted')`);
  const active = db.prepare(`SELECT i.id,i.child_session_id AS sid,i.state,i.delegated_at,i.last_error FROM b_intents i
    JOIN b_project_discussion d ON d.intent_id=i.id AND d.kind='decision'
    WHERE i.state IN ('delegated','submitted')`).all();
  // v31 只有工单当前指针，按确凿的在途身份恢复。历史已结单不补写。
  for (const row of active) {
    if (!row.sid) {
      // 新版先登记执行者再启动。只有明确未过审批的单能确定没有副作用。
      if (row.last_error === WAITING_FOR_APPROVAL) db.prepare(`UPDATE b_intents
        SET state='open',submit_token=NULL,delegated_at=NULL,last_error='审批被中断，尚未执行，请重新确认'
        WHERE id=? AND state='delegated' AND child_session_id IS NULL AND last_error=?`)
        .run(row.id, WAITING_FOR_APPROVAL);
      continue;
    }
    db.prepare('INSERT OR IGNORE INTO b_channel_runs VALUES(?,?,?)').run(row.sid, row.id, row.delegated_at ?? Date.now());
    if (row.state === 'delegated' && bridge?.isBusy?.(row.sid) === false) ended(row.sid, 'offline');
  }
  function worker(sid) {
    if (!sid || !db.isOpen) return null;
    const row = lookup.get(sid);
    if (!row) return null;
    return { id: row.id, writable: row.state === 'delegated' && row.child_session_id === sid };
  }
  function ended(sid, kind) {
    const activeWork = worker(sid);
    if (!activeWork?.writable) return;
    noteReviewDue(db, sid, activeWork.id);
    const why = ({ aborted: '已中止', 'max-tokens': '达到输出上限', refusal: '未继续执行',
      offline: '已离线', error: '异常结束' })[kind] ?? '已结束';
    db.prepare(`UPDATE b_intents SET last_error=?,last_activity_at=?
      WHERE state='delegated' AND child_session_id=? AND last_error IS NULL
      AND id=(SELECT intent_id FROM b_channel_runs WHERE child_session_id=?)`)
      .run('执行会话' + why + '，未收到正式交付，请核对现场后重试', Date.now(), sid, sid);
  }
  async function dispatch(exec, payload, { id, token, seatId }) {
    const childId = randomUUID();
    const directory = workDirectory(env, exec);
    // 审批可能等待用户，启动前重新核实原单和工作目录，并在 agent/created 前登记。
    const admit = () => withDiscussionTx(db, () => {
      if (!directory || directory !== workDirectory(env, exec) || env.signal?.aborted ||
          channelTransition(db, id, 'launch', { seatId }).error) throw new Error('派发条件已变化');
      const claimed = db.prepare(`UPDATE b_intents SET child_session_id=?,last_error=NULL
        WHERE id=? AND state='delegated' AND seat_id=? AND submit_token=? AND child_session_id IS NULL`)
        .run(childId, id, seatId, token);
      if (!claimed.changes) throw new Error('工单已变化');
      db.prepare('INSERT INTO b_channel_runs VALUES(?,?,?)').run(childId, id, Date.now());
      starting.add(childId);
    });
    let activation;
    try {
      activation = await bridge.startWork({ parentSessionId: callerSessionId(exec), childId, payload, exec, admit,
        signal: env.signal });
    } catch (error) {
      if (db.isOpen && starting.has(childId)) withDiscussionTx(db, () => {
        const reset = db.prepare(`UPDATE b_intents SET child_session_id=NULL WHERE id=? AND state='delegated'
          AND submit_token=? AND child_session_id=? AND NOT EXISTS
          (SELECT 1 FROM b_seats WHERE seat_id=? AND session_id=?)`).run(id, token, childId, seatId, childId);
        if (reset.changes) db.prepare('DELETE FROM b_channel_runs WHERE child_session_id=?').run(childId);
      });
      return { ok: false, error: error?.publicReason ?? '宿主未能启动隔离的群聊工单，未转发给主会话' };
    } finally { starting.delete(childId); }
    // 迟到的结束通知只补本轮缺少的诊断，绝不将工作会话的输出带进群。
    activation.result.then(result => ended(childId, result?.stopReason))
      .catch(() => env.log?.('[mind] 群单执行结束对账失败'));
    return { ok: true };
  }
  return { dispatch, worker, ended, starting: sid => starting.has(sid), isWorker: sid => !!worker(sid) };
}

export async function decideChannelWork(db, input, env, exec) {
  const { action, project_id: projectId, seq, proposal_id: proposalId } = input;
  const sessionId = callerSessionId(exec);
  const fail = reason => ({ ok: false, action, reason });
  if (exec.boardOwner !== true || !callerIsRoot(exec) || input.session_id !== sessionId
      || env.get('agents')?.get(sessionId) !== exec.agent) return fail('请本人在当前群聊窗口操作');
  if (typeof projectId !== 'string' || !Number.isSafeInteger(seq) || seq < 1
      || typeof proposalId !== 'string' || !proposalId) return fail('提议标识不完整');
  const review = action === 'discussion_review';
  const rework = action === 'discussion_rework';
  // 验收与返工的 seq 都锚定用户核对过的交付。重新沿回执找原提议，不能按工单号猜轮次。
  function current() {
    const entry = readDiscussionEntry(db, projectId, seq);
    const p = review || rework
      ? entry?.kind === 'receipt' && readDiscussionEntry(db, projectId, entry.inReplyToSeq)
      : entry;
    if (p?.kind !== 'proposal' || p.meta?.id !== proposalId) throw new Error('提议不存在或已变化，请刷新群聊');
    if (review || rework) {
      const ready = review ? canReviewReceipt(entry, p)
        : canReworkReceipt(entry, p) && p.intentState === input.expected_state;
      if (!ready || entry.intentId !== input.intent_id || entry.attempt !== input.attempt) {
        throw new Error('交付轮次或状态已变化，请刷新并核对最新回执');
      }
    }
    return p;
  }
  if (review) {
    if (!['done', 'rejected'].includes(input.verdict)) return fail('请选验收通过或打回');
    if (input.note != null && typeof input.note !== 'string') return fail('验收意见必须是文本');
    const note = input.note?.trim() ?? '';
    if (input.verdict === 'rejected' && !note) return fail('请写明打回原因和改好标准');
    if (note.length > REWORK_NOTE_MAX || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(note)) {
      return fail('验收意见限 ' + REWORK_NOTE_MAX + ' 字可见文本');
    }
    return withDiscussionTx(db, () => {
      const { intentId: id } = current();
      const { submit_token: token } = db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(id);
      if (token && note.includes(token)) return fail('请移除验收意见中的交卷凭据');
      return { action, ...closeIntent(db, { id, verdict: input.verdict, note, callerIsLead: true,
        callerSessionId: sessionId, childBusy: env.childBusy }) };
    });
  }
  function record(p, intentId = null) {
    appendDiscussionInTx(db, { projectId, kind: 'decision', actorSessionId: sessionId,
      seatId: p.seatId, inReplyToSeq: seq, dedupKey: String(seq), intentId, attempt: intentId ? 0 : null,
      meta: intentId && input.lesson_hints === false ? { lessonHints: false } : null });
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
  if ((!rework && action !== 'discussion_confirm') || p.intentState === 'declined') return fail('这条提议已拒绝或不可执行');
  const seatId = p.seatId;
  const delivery = env.delivery(exec);
  const readiness = await liveReadiness(db, env, exec, { projectId, seatIds: [seatId] });
  const caller = { callerIsLead: true, callerSessionId: sessionId, readiness, childBusy: env.childBusy };
  const claim = withDiscussionTx(db, () => {
    // 技能复验期间可能发生第二次点击、拒绝、切换目录或项目归档。
    const latest = current();
    if (latest.intentState === 'declined') return fail('这条提议已拒绝');
    if (!rework && latest.intentId && (latest.latestAttempt || latest.intentState !== 'open' || input.retry_id !== latest.intentId)) {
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
    if (rework) {
      if (latest.intentState === 'rejected') {
        const reopened = reopenIntent(db, { id, ...caller });
        if (!reopened.ok) return fail(reopened.reason);
      }
    } else if (!id) {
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
