/**
 * Project 讨论的共享操作实现。agent 工具、认证看板动作路由（board-actions）与 Host 用户命令
 * 都调用 executeDiscussion，不在 UI、HTTP 路由或工具里各写一份 SQL/权限判断。
 */
import { callerIsRoot, callerSessionId } from './host/caller.js';
import { liveReadiness, projectProblem, seatProblem } from './org.js';
import { openIntent, delegateIntent } from './intents.js';
import {
  appendDiscussionInTx, listDiscussionEntries, readDiscussionEntry, withDiscussionTx,
} from './discussion-store.js';

const MESSAGE_MAX = 8000;
const CLIENT_ID_MAX = 160;

function failure(action, projectId, reason, extra = {}) {
  return { ok: false, action, projectId: projectId || null, reason, ...extra };
}

function project(db, projectId) {
  return db.prepare('SELECT state FROM b_projects WHERE project_id = ?').get(projectId);
}

/** Lead 全组织可读；普通子代理只能读当前活跃绑定席位所属项目。 */
function access(db, projectId, args2) {
  const sessionId = callerSessionId(args2);
  const lead = callerIsRoot(args2);
  if (lead) return { ok: true, lead: true, sessionId };
  if (!sessionId) return { ok: false, reason: '宿主未提供调用方会话身份' };
  const bound = db.prepare(`
    SELECT seat_id FROM b_seats WHERE session_id = ? AND project_id = ? AND state = 'active'
  `).get(sessionId, projectId);
  return bound
    ? { ok: true, lead: false, sessionId, seatId: bound.seat_id }
    : { ok: false, reason: `授权失败：当前会话不是根 Lead，也没有绑定项目 ${projectId} 的活跃席位` };
}

function existingByDedup(db, projectId, kind, dedupKey) {
  const row = db.prepare(`
    SELECT seq FROM b_project_discussion WHERE project_id = ? AND kind = ? AND dedup_key = ?
  `).get(projectId, kind, dedupKey);
  return row ? readDiscussionEntry(db, projectId, row.seq) : null;
}

async function post(db, input, args2) {
  const projectId = String(input.project_id ?? '').trim();
  const auth = access(db, projectId, args2);
  if (!auth.ok) return failure('post', projectId, auth.reason);
  if (!auth.lead) return failure('post', projectId, '讨论消息只允许根 Lead/当前用户发送；成员回复由 intent submit 自动投影');
  const target = project(db, projectId);
  if (!target) return failure('post', projectId, `项目 ${projectId || '(空)'} 不存在`);
  if (target.state !== 'active') return failure('post', projectId, `项目 ${projectId} 当前是 ${target.state}，不能新增讨论`);
  const body = String(input.body ?? '').trim();
  if (!body) return failure('post', projectId, '讨论消息 body 不能为空');
  if (body.length > MESSAGE_MAX) return failure('post', projectId, `讨论消息不能超过 ${MESSAGE_MAX} 字`);
  const clientId = input.client_id == null ? null : String(input.client_id).trim();
  if (clientId !== null && (!clientId || clientId.length > CLIENT_ID_MAX)) {
    return failure('post', projectId, `client_id 必须是 1…${CLIENT_ID_MAX} 字的非空字符串`);
  }
  const dedupKey = clientId === null ? null : JSON.stringify(['client', clientId]);
  return withDiscussionTx(db, () => {
    const existing = dedupKey ? existingByDedup(db, projectId, 'discussion', dedupKey) : null;
    if (existing) return { ok: true, action: 'post', projectId, entry: existing, created: false };
    const entry = appendDiscussionInTx(db, {
      projectId, kind: 'discussion', body, actorSessionId: auth.sessionId,
      dedupKey, now: input.now,
    });
    return { ok: true, action: 'post', projectId, entry, created: true };
  });
}

/** 生成真实子代理任务；回复只由后续 intent submit 投影，调用方不能选择 receipt 类型。 */
async function reply(db, input, env, args2) {
  const projectId = String(input.project_id ?? '').trim();
  const auth = access(db, projectId, args2);
  if (!auth.ok) return failure('reply', projectId, auth.reason);
  if (!auth.lead) return failure('reply', projectId, '只有根 Lead/当前用户可以指定席位发起只读讨论回复');
  const target = project(db, projectId);
  if (!target) return failure('reply', projectId, `项目 ${projectId || '(空)'} 不存在`);
  if (target.state !== 'active') return failure('reply', projectId, `项目 ${projectId} 当前是 ${target.state}，不能请求回复`);
  const anchor = Number(input.seq);
  if (!Number.isSafeInteger(anchor) || anchor < 1) return failure('reply', projectId, 'reply 需要正整数 seq');
  const source = readDiscussionEntry(db, projectId, anchor);
  if (!source || source.kind !== 'discussion') {
    return failure('reply', projectId, `项目 ${projectId} 没有讨论消息 seq=${anchor}；只能回复 discussion，不能回复 dispatch/receipt`);
  }
  const hasSkills = typeof env?.hasSkills === 'function' && env.hasSkills();
  const readiness = hasSkills ? await liveReadiness(db, env, args2, {
    projectId, seatIds: Array.isArray(input.seat_ids) ? input.seat_ids : [input.seat_id],
  }) : { hasSkills: false };
  const problem = projectProblem(db, projectId, readiness);
  if (problem) return failure('reply', projectId, hasSkills ? problem : `席位不是 ready：${problem}`);
  env = { ...env, readiness };
  if (input.seat_ids !== undefined) {
    return replyMany(db, input, env, args2, { projectId, anchor, source, sessionId: auth.sessionId });
  }
  const seatId = String(input.seat_id ?? '').trim();
  if (!seatId) return failure('reply', projectId, 'reply 需要 seat_id');
  const rejection = seatRejection(db, projectId, seatId, env);
  if (rejection) return failure('reply', projectId, rejection);
  return dispatchReplyToSeat(db, { projectId, anchor, seatId, source, input, env, args2, sessionId: auth.sessionId });
}

/** reply 的席位校验只有这一份；单席位与多席位共用，批量校验失败时整批不派发。 */
function seatRejection(db, projectId, seatId, env) {
  const seat = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(seatId);
  if (!seat) return `席位 ${seatId} 不存在`;
  if (seat.state !== 'active') return `席位 ${seatId} 已归档，不能请求回复`;
  if (seat.project_id !== projectId) {
    return `席位 ${seatId} 属于 ${seat.project_id}，不能回复项目 ${projectId}`;
  }
  return seatProblem(db, projectId, seatId, env.readiness);
}

/**
 * 一次把同一条讨论派给多个 ready 席位。每个席位仍走单席位派发的同一条实现，
 * 各自一个 intent、一条 dispatch；一个席位失败不影响其他席位，结果逐席位给出。
 * 先整批校验再逐席位派发：任一席位不合格就整批拒发，不留半批。
 */
async function replyMany(db, input, env, args2, base) {
  const raw = input.seat_ids;
  if (!Array.isArray(raw) || raw.length === 0) {
    return failure('reply', base.projectId, 'reply 的 seat_ids 必须是非空数组');
  }
  if (input.seat_id != null && String(input.seat_id).trim()) {
    return failure('reply', base.projectId, 'reply 不能同时给 seat_id 与 seat_ids；单席位用 seat_id，多席位用 seat_ids');
  }
  const seatIds = [...new Set(raw.map((item) => String(item ?? '').trim()))];
  if (seatIds.some((seatId) => !seatId)) {
    return failure('reply', base.projectId, 'reply 的 seat_ids 不能包含空值');
  }
  for (const seatId of seatIds) {
    const rejection = seatRejection(db, base.projectId, seatId, env);
    if (rejection) return failure('reply', base.projectId, rejection, { rejectedSeatId: seatId });
  }
  const results = [];
  for (const seatId of seatIds) {
    // 逐席位顺序 await：每个席位是独立 intent 与独立派发，失败只收进自己那一行。
    const one = await dispatchReplyToSeat(db, {
      projectId: base.projectId, anchor: base.anchor, seatId, source: base.source,
      input, env, args2, sessionId: base.sessionId,
    });
    const row = {
      seatId, ok: one.ok === true,
      intentId: one.intentId ?? null, dispatchSeq: one.entry?.seq ?? null,
      attempt: one.entry?.attempt ?? null, existing: one.existing === true,
      dispatched: one.dispatched === true, state: one.state ?? null,
    };
    // reason 只在失败行出现；成功行不写 undefined（宿主在 render 前拒绝非 lossless JSON）。
    if (!row.ok) row.reason = String(one.reason ?? '席位派发失败（宿主未给出原因）');
    results.push(row);
  }
  const failed = results.filter((row) => !row.ok);
  const summary = {
    ok: failed.length === 0, action: 'reply', projectId: base.projectId, multi: true,
    seatIds, results, created: results.filter((row) => row.ok && !row.existing).length,
  };
  // 全成功同样省略 reason；部分失败时汇总保留每个失败席位的原因详情。
  if (failed.length > 0) {
    summary.reason = `${failed.length}/${results.length} 个席位派发失败：${failed.map((row) => `${row.seatId} ${row.reason}`).join('；')}`;
  }
  return summary;
}

/** 单席位派发的唯一实现；单席位 reply 与多席位 reply 都调用它。 */
async function dispatchReplyToSeat(db, { projectId, anchor, seatId, source, input, env, args2, sessionId }) {
  // 同一讨论同一席位复用任务；每个真实 attempt 各有一条 dispatch/receipt 对。
  // 尚未成功交卷的 open 行只代表投递失败/等待，重试复用它；拒收后重开才追加下一 attempt。
  let entry = (() => {
    const latest = db.prepare(`
      SELECT seq FROM b_project_discussion
      WHERE project_id = ? AND kind = 'dispatch' AND seat_id = ? AND in_reply_to_seq = ?
      ORDER BY seq DESC LIMIT 1
    `).get(projectId, seatId, anchor);
    return latest ? readDiscussionEntry(db, projectId, latest.seq) : null;
  })();
  let intentId = entry?.intentId ?? null;
  let created = false;
  let task = intentId ? db.prepare('SELECT state FROM b_intents WHERE id = ?').get(intentId) : null;
  if (entry && task?.state === 'open') {
    const submittedAttempts = Number(db.prepare(
      'SELECT COALESCE(MAX(attempt), 0) AS n FROM b_attempts WHERE intent_id = ?',
    ).get(intentId).n);
    if (Number(entry.attempt) <= submittedAttempts) {
      const attempt = submittedAttempts + 1;
      entry = withDiscussionTx(db, () => appendDiscussionInTx(db, {
        projectId, kind: 'dispatch', body: null, seatId, intentId,
        inReplyToSeq: anchor, attempt,
        dedupKey: JSON.stringify(['reply', anchor, seatId, attempt]), now: input.now,
      }));
      created = true;
    }
  }
  if (!entry) {
    const createdRequest = withDiscussionTx(db, () => {
      const opened = openIntent(db, {
        title: `只读回复项目 ${projectId} 的讨论 #${anchor}`,
        criteria: [
          `只读回复项目 ${projectId} 的讨论 #${anchor}，原文：`,
          source.body,
          '只依据原文和必要的只读检查给出一条简洁、有依据的讨论回复。本轮只以席位身份只读参与讨论，即使你是项目 owner 也不行使其验收/拒收权限。除任务要求的 org bind 与 intent submit 外，不得修改文件、写记忆、派发其他任务或执行任何写操作。',
          '完成后把回复正文作为 result 通过 intent submit 交回；不要手工向讨论区发消息，系统会把交卷自动投影成唯一 receipt。',
        ].join('\n'),
        projectId,
        callerIsLead: true,
        readiness: env.readiness,
        callerSessionId: sessionId,
        now: input.now,
      });
      const dispatch = appendDiscussionInTx(db, {
        projectId, kind: 'dispatch', body: null, seatId, intentId: opened.id,
        inReplyToSeq: anchor, attempt: 1,
        dedupKey: JSON.stringify(['reply', anchor, seatId, 1]), now: input.now,
      });
      return { intentId: opened.id, entry: dispatch };
    });
    intentId = createdRequest.intentId;
    entry = createdRequest.entry;
    created = true;
    task = db.prepare('SELECT state FROM b_intents WHERE id = ?').get(intentId);
  }

  task = task ?? db.prepare('SELECT state FROM b_intents WHERE id = ?').get(intentId);
  if (!task) return failure('reply', projectId, `讨论派发 ${entry.seq} 指向不存在的任务 ${intentId}`);
  if (task.state === 'cancelled') {
    return failure('reply', projectId, `讨论回复任务 ${intentId} 已取消；本切片不自动复活或另派重复任务`, {
      intentId, entry, existing: true, state: task.state,
    });
  }
  if (task.state !== 'open') {
    return {
      ok: true, action: 'reply', projectId, intentId, entry, existing: true,
      state: task.state, dispatched: false,
    };
  }

  const dispatched = await delegateIntent(db, {
    id: intentId,
    seatId,
    callerSession: sessionId,
    callerIsLead: true,
    provider: input.provider,
    model: input.model,
    reasoningEffort: input.reasoning_effort,
    readiness: env.readiness,
    checkDispatch: () => env.checkDispatch?.(args2),
    delegate: (payload) => {
      if (typeof env?.invokeSubagent !== 'function') {
        return Promise.resolve({ ok: false, error: '宿主适配器未提供 invokeSubagent' });
      }
      try {
        return Promise.resolve(env.invokeSubagent(payload, {
          agent: args2?.agent,
          signal: args2?.signal,
          toolStep: args2?.toolStep,
        }));
      } catch (error) {
        return Promise.resolve({
          ok: false,
          error: `宿主适配器 invokeSubagent 调用失败：${error?.message ?? error}`,
        });
      }
    },
    log: (message) => env.log?.(message),
  });
  entry = readDiscussionEntry(db, projectId, entry.seq);
  return {
    ...dispatched,
    action: 'reply', projectId, intentId, entry, existing: !created,
    dispatched: dispatched.ok === true,
  };
}

/** 唯一共享操作入口；所有失败都变成可读 reason，不让命令/UI 自己猜授权或状态。 */
export async function executeDiscussion(db, input = {}, env = {}, args2 = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return failure('(空)', null, 'discussion 参数必须是 JSON 对象');
  }
  const action = String(input.action ?? '').trim();
  const projectId = String(input.project_id ?? '').trim();
  try {
    if (action === 'post') return await post(db, input, args2);
    if (action === 'reply') return await reply(db, input, env, args2);
    if (action === 'list') {
      const auth = access(db, projectId, args2);
      if (!auth.ok) return failure(action, projectId, auth.reason);
      if (!project(db, projectId)) return failure(action, projectId, `项目 ${projectId || '(空)'} 不存在`);
      const result = listDiscussionEntries(db, {
        projectId, after: input.after ?? 0, limit: input.limit ?? 200,
      });
      return { ok: true, action, projectId, ...result };
    }
    return failure(action || '(空)', projectId, `未知 discussion action：${action || '(空)'}（只有 list / post / reply）`);
  } catch (error) {
    return failure(action || '(空)', projectId, error?.message ?? String(error));
  }
}
