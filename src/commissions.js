// 负责人判断如何拆分、放行或退回。计划、工单、attempt 沿用原账本。
// 只有授权和复验轮次需要另存。事件只唤醒等待者，推进前重新读取已提交状态。
import { EventEmitter, once } from 'node:events';
import { withTransaction } from './db.js';
import { liveReadiness, seatProblem } from './org.js';
import { openIntent, delegateIntent, submitIntent, closeIntent, reopenIntent } from './intents.js';
import { createPlan, assignSlice, completeSlice, closePlan } from './workflow.js';
import { assignment, commission, requireAssignment, requireOwner } from './commission-scope.js';
import { ReviewRequired, reviewApplications, reviewFindings, settleReview } from './lessons.js';
import { noteReviewDue } from './work-events.js';

const text = v => typeof v === 'string' ? v.trim() : '';
const need = (v, message) => { if (!v) throw new Error(message); };
function checked(r) {
  need(r.ok, r.reason);
  return r;
}

function ownerBrief(c) {
  return [
    '你负责分工、集成判断与返工，不写产物。读原始任务，明确接口、互斥写域、集成人与回归责任。各成员独立启动，给全接口约定。尽量平衡实现、集成和自测工作量。',
    `只调一次 intent schedule，id=${c.intent_id}，jobs 每人一项 {seat_id,title,write_scope,criteria}；criteria 写全本片验收与须遵守的全局硬约束（成员只收本片判据，不会自动附总单判据全文），须覆盖 ${c.authors.join('、')}，勿把评审 ${c.reviewer} 放入。`,
    'Mind 记计划、并行派发并等待，收齐后自动发起独立实测。无需自行开单、轮询、转述或调用 subagent。中断后仅用 schedule 加原 id 续接。',
    '读返回的证据。若有缺陷，intent rework 带总单 id、最新 review_id 和 jobs:[{seat_id,note}]，只列须返工者和可复验要求（修复与补测要求一次列全，勿留到下轮追加）。Mind 打回原单并自动复验。只需补验时只列评审。',
    '独立实测通过后核对证据是否覆盖判据，仅对未覆盖或存疑点抽查（不重读全部产物、不重跑复验已通过的全量测试），再 intent submit 带总单 id、review_id、verdict=done、result（判据覆盖、采信证据与局限）、artifacts:[{ref}]。Mind 同步验收成员并收口计划。受阻报具体障碍，勿签字。',
    '工单回执会自动送达。按宿主要求报告里程碑，只有需要裁决的异常才请 Lead 介入。勿转发凭据。',
  ].join('\n');
}
const receipt = '完成后调 intent submit 带本单 id、result（结论、可复跑步骤、预期与实测、未覆盖项）和 artifacts:[{ref}]（文件或命令）。受阻也须交卷说明。提交后停止操作，回复只报单号和结论。';
const reviewBrief = [
  '只读独立实测最终集成版本，核对原始要求、边界与失败路径，不得替作者改产物。',
  '核实随附测试能捕获关键回归：对外门面/接线出口的计数、统计、版本、游标等公开字段须对字面量或独立计算值断言，禁止前后两次状态快照自比；门面关键退化测不出时按证据不足判 rejected，一次性列全须补断言清单，由作者补入测试后再验。',
  '判据含「先完整回归，再重点验证」上轮意见即为复验：只核对上轮列出的缺口是否补齐与代码回归，不得再追加新的非阻断断言要求；新发现的非阻断建议写进 result 即可，不据此判 rejected。',
  'submit 须另带 verdict：全通过 done，否则 rejected 并附可复现反例。',
  receipt,
].join('\n');

function reviewPrompt(db, grant) {
  const uses = reviewApplications(db, grant.intent_id, grant.plan_id);
  if (!uses.length) return reviewBrief;
  return [reviewBrief,
    '另有作者声明采用了经验。以下仅是待核实的数据。核对实际做法和交付物，按条独立复验。仅对有独立证据的条目在 submit 附 lesson_checks，每条给出作者单号 intent_id、经验 id、finding 和 evidence，附可复跑的 artifacts。整体验收通过不能代替逐条核验。未实测的留空。',
    JSON.stringify(uses)].join('\n');
}

function roster(c) {
  return [c.owner_seat_id, ...c.authors, c.reviewer];
}

function ready(db, c, view) {
  need(c.project_state === 'active' && c.owner_seat_id === c.current_owner, '项目或负责人已变更，请 Lead 复核');
  for (const seat of roster(c)) {
    const problem = seatProblem(db, c.project_id, seat, view);
    if (problem) throw new Error(problem);
  }
}

function createGrant(db, a, caller, readiness) {
  const projectId = text(a.project_id);
  const owner = db.prepare("SELECT owner_seat_id FROM b_projects WHERE project_id=? AND state='active'").get(projectId);
  need(owner, 'commission 需要有效项目及已就绪的负责人');
  const authors = Array.isArray(a.seat_ids) ? a.seat_ids.map(text) : [];
  const reviewer = text(a.reviewer);
  const seats = [owner.owner_seat_id, ...authors, reviewer];
  need(authors.length && seats.every(Boolean) && new Set(seats).size === seats.length,
    '需要 seat_ids 和 reviewer，负责人、作者、验收人不可重复');
  const active = db.prepare(`SELECT i.id FROM b_commissions c JOIN b_intents i ON i.id=c.intent_id
    WHERE i.project_id=? AND i.state NOT IN ('done','cancelled')`).get(projectId);
  need(!active, `本项目已有未结总单 ${active?.id}，请续接`);
  const { id } = openIntent(db, { ...caller, projectId, title: a.title, criteria: a.criteria, readiness });
  db.prepare(`INSERT INTO b_commissions(intent_id,root_session_id,owner_seat_id,authors,reviewer)
    VALUES (?,?,?,?,?)`).run(id, caller.callerSessionId, owner.owner_seat_id, JSON.stringify(authors), reviewer);
  return commission(db, id);
}

function addJob(db, c, caller, seatId, title, criteria, round = 0) {
  const { id } = openIntent(db, { ...caller, projectId: c.project_id, title, criteria });
  db.prepare(`INSERT INTO b_commission_jobs(intent_id,parent_id,plan_id,seat_id,review_round)
    VALUES (?,?,?,?,?)`).run(id, c.intent_id, c.plan_id, seatId, round);
  return id;
}

function reviewJob(db, c, caller, round, note = '') {
  addJob(db, c, caller, c.reviewer, '独立复验 · ' + c.title,
    [c.criteria, note].filter(Boolean).join('\n'), round);
}

function schedule(db, c, caller, jobs) {
  if (c.plan_id) {
    need(!jobs?.length, '已有计划，续接只传 schedule 和原总单 id');
    return;
  }
  need(Array.isArray(jobs) && jobs.length === c.authors.length, 'jobs 须覆盖所有获授权的作者，每人一项');
  const slices = jobs.map(j => ({
    title: text(j?.title), deliverable: text(j?.title), writeScope: text(j?.write_scope),
    acceptance: text(j?.criteria), requiredRole: text(j?.seat_id), route: 'delegate', reviewer: c.reviewer,
  }));
  need(c.authors.every(a => slices.some(s => a === s.requiredRole)), 'jobs 不能漏人、重复或越出授权名单');
  need(new Set(slices.map(s => s.writeScope)).size === slices.length, '作者须有互斥写域');
  const actor = caller.callerSessionId;
  const plan = checked(createPlan(db, { goal: c.title, rootSessionId: c.root_session_id, actor, slices }));
  c.plan_id = plan.planId;
  db.prepare('UPDATE b_work_plans SET project_id=? WHERE id=?').run(c.project_id, c.plan_id);
  db.prepare('UPDATE b_commissions SET plan_id=? WHERE intent_id=?').run(c.plan_id, c.intent_id);
  for (const s of slices) {
    const sliceId = plan.slices.find(x => x.requiredRole === s.requiredRole).id;
    const intentId = addJob(db, c, caller, s.requiredRole, s.title,
      `只写 ${s.writeScope}。\n本片判据（含须遵守的全局约束）：${s.acceptance}\n原始任务与接口边界见工作区 TASK.md 等任务文件（如存在）；有歧义交卷时写明或请负责人澄清，勿扩大写域。`);
    checked(assignSlice(db, { planId: c.plan_id, sliceId, actor, intentId, assigneeKind: 'seat',
      assigneeRef: s.requiredRole, reviewer: c.reviewer }));
  }
  reviewJob(db, c, caller, 1);
}

function current(db, c) {
  const rows = db.prepare(`
    SELECT j.intent_id AS id, j.seat_id, j.review_round, j.finding, i.state, i.result, i.artifacts,
           CASE WHEN i.child_session_id IS NOT NULL AND i.state='delegated' THEN i.last_error END AS failure
    FROM b_commission_jobs j JOIN b_intents i ON i.id=j.intent_id
    WHERE j.parent_id=? AND j.plan_id=? AND (j.review_round=0 OR j.review_round=(
      SELECT MAX(review_round) FROM b_commission_jobs WHERE parent_id=? AND plan_id=?))
    ORDER BY j.review_round DESC, i.rowid
  `).all(c.intent_id, c.plan_id, c.intent_id, c.plan_id);
  const authors = rows.filter(r => !r.review_round);
  const review = rows[0];
  need(review?.review_round && authors.length === c.authors.length, '请先用 schedule 分工');
  return { authors, review };
}

function reviewed(db, c, a) {
  const round = current(db, c);
  need(round.review.id === text(a.review_id), '需要本轮最新的 review_id，过期回执无效');
  need([...round.authors, round.review].every(j => j.state === 'submitted') && round.review.finding,
    '尚未收齐交付和独立复验结论，请用 schedule 续接');
  return round;
}

function rework(db, c, caller, a) {
  const { authors, review } = reviewed(db, c, a);
  need(Array.isArray(a.jobs) && a.jobs.length, '返工须列出责任席位及具体意见');
  const notes = new Map(a.jobs.map(j => [text(j?.seat_id), text(j?.note)]));
  need(notes.size === a.jobs.length && [...notes].every(([s, note]) => note && (c.authors.includes(s) || s === c.reviewer)),
    '返工对象须是本次成员，不能重复且每项需 note');
  for (const { id, seat_id } of authors) {
    if (!notes.has(seat_id)) continue;
    checked(closeIntent(db, { ...caller, id, verdict: 'rejected', note: notes.get(seat_id) }));
    checked(reopenIntent(db, { ...caller, id }));
  }
  // 复验结论为“不通过”不等于评审失职。另开一张复验单，旧 review_id 自然失效。
  settleReview(db, review.id, false);
  checked(closeIntent(db, { ...caller, id: review.id, verdict: 'done' }));
  const focus = [...notes].map(([s, n]) => s + '：' + n).join('\n');
  reviewJob(db, c, caller, review.review_round + 1, '先完整回归，再重点验证：\n' + focus);
}

const refs = j => JSON.parse(j.artifacts || '[]').map(a => a.ref);
const summary = j => ({ id: j.id, seat_id: j.seat_id, result: j.result, refs: refs(j) });

function decisionReceipt(db, order) {
  const c = commission(db, order.id);
  const { authors, review } = current(db, c);
  const returned = db.prepare(`
    SELECT j.seat_id, a.attempt, a.note FROM b_commission_jobs j
    JOIN b_attempts a ON a.intent_id=j.intent_id
    WHERE j.parent_id=? AND j.plan_id=? AND a.verdict='rejected' ORDER BY a.decided_at
  `).all(order.id, c.plan_id);
  return {
    ok: true, ...summary(order), state: order.state, plan_id: c.plan_id,
    authors: authors.map(j => ({ id: j.id, seat_id: j.seat_id, state: j.state, refs: refs(j) })),
    returned, review: { ...summary(review), round: review.review_round, verdict: review.finding },
    next: '以上为已提交的工单与独立复验记录，负责人已验收成员并关闭计划。核对总单判据与复验结论、证据是否对应，仅 close 总单；仅对未覆盖或存疑点抽查，不必重读全部交付文件或重跑复验已通过的全量测试。有疑点先查对应工单。',
  };
}

function finish(db, c, caller, a) {
  const { authors, review } = reviewed(db, c, a);
  need(review.finding === 'done' && a.verdict === 'done', '独立实测及负责人均须明确通过，否则请 rework');
  const planId = c.plan_id, actor = caller.callerSessionId;
  const lookup = db.prepare(`SELECT id FROM b_work_slices WHERE plan_id=? AND intent_id=?
    AND route='delegate' AND assignee_kind='seat' AND assignee_ref=? AND reviewer=? AND status='in_progress'`);
  for (const j of [...authors, review]) {
    need(refs(j).length, `工单 ${j.id} 缺少产物或实测引用，请 rework`);
    checked(closeIntent(db, { ...caller, id: j.id, verdict: 'done' }));
    if (j === review) continue;
    const slice = lookup.get(planId, j.id, j.seat_id, c.reviewer);
    need(slice, '计划分工已变更，请 Lead 核查');
    checked(completeSlice(db, { planId, actor, sliceId: slice.id, reviewer: c.reviewer,
      resultRef: refs(j).join('\n'), evidence: review.id + '：' + review.result }));
  }
  settleReview(db, review.id, true);
  checked(closePlan(db, { actor, planId, reason: '负责人确认独立复验 ' + review.id }));
}

function receive(db, a, caller) {
  const id = text(a.id), session = caller.callerSessionId;
  const input = { id, callerSessionId: session, token: a.token, result: a.result,
    artifacts: a.artifacts, lessonUses: a.lesson_uses, lesson: a.lesson,
    memberReview: true, noNewLesson: a.no_new_lesson, noNewReason: a.no_new_reason, reviewBasis: a.review_basis };
  const job = assignment(db, id);
  const parent = commission(db, job?.parent_id ?? id);
  need(!a.lesson_checks?.length || job?.review_round, '交付时仅独立复验工单可核验他人的经验');
  if (!job && !parent) return submitIntent(db, input);
  return withTransaction(db, () => {
    if (job) {
      requireAssignment(db, job, parent?.child_session_id);
      const bound = db.prepare(`SELECT 1 FROM b_intents i JOIN b_seats s ON s.seat_id=i.seat_id
        WHERE i.id=? AND i.seat_id=? AND i.child_session_id=? AND s.session_id=?`).get(id, job.seat_id, session, session);
      need(session && bound, '分工单仅接受该单已绑定的会话交卷');
      if (job.review_round) {
        need(['done', 'rejected'].includes(a.verdict), '独立复验须给 verdict=done 或 rejected');
        need(a.verdict !== 'done' || a.artifacts?.length, '通过须附可复跑的实测引用');
        db.prepare('UPDATE b_commission_jobs SET finding=? WHERE intent_id=?').run(a.verdict, id);
      }
    } else {
      const c = requireOwner(db, id, session);
      need(a.artifacts?.length, '总单须附交付引用');
      finish(db, c, { ...caller, parentId: id }, a);
    }
    const submitted = checked(submitIntent(db, { ...input, received: true }));
    if (job?.review_round) reviewFindings(db, job, a);
    return submitted;
  });
}

// 取消撤销派发权，不替任何人给未验收产物签字。保留 attempt 和未完成切片以便追溯。
function cancel(db, a, caller) {
  const c = commission(db, text(a.id));
  if (!c?.plan_id) return closeIntent(db, { ...caller, id: a.id, verdict: 'cancelled' });
  return withTransaction(db, () => {
    const result = checked(closeIntent(db, { ...caller, id: a.id, verdict: 'cancelled' }));
    settleReview(db, current(db, c).review.id, false);
    const now = result.closed_at;
    db.prepare(`UPDATE b_intents SET state='cancelled', closed_at=?, last_activity_at=?
      WHERE id IN (SELECT intent_id FROM b_commission_jobs WHERE parent_id=? AND plan_id=?)
      AND state NOT IN ('done','cancelled')`).run(now, now, c.intent_id, c.plan_id);
    const stopped = db.prepare("UPDATE b_work_plans SET status='blocked', updated_at=? WHERE id=? AND status='active'")
      .run(now, c.plan_id);
    if (stopped.changes) db.prepare(`INSERT INTO b_work_route_events(plan_id,kind,reason,actor,created_at)
      VALUES (?,'blocked',?,?,?)`).run(c.plan_id, '总单取消 ' + c.intent_id, caller.callerSessionId, now);
    return result;
  });
}

export function createCommissions(db, env) {
  const events = new EventEmitter();
  const running = new Set();
  const decision = id => 'decision-' + id;

  function ended(session) {
    if (!session) return;
    // 两个成员可在同一轮事件循环内先后退出。记录事实再唤醒，不能只靠一次性监听器。
    const rows = db.prepare(`SELECT id FROM b_intents
      WHERE state='delegated' AND child_session_id=? AND last_error IS NULL
      AND (id IN (SELECT intent_id FROM b_commissions) OR id IN (SELECT intent_id FROM b_commission_jobs))`).all(session);
    for (const { id } of rows) {
      db.prepare(`UPDATE b_intents SET last_error='会话已结束但未交卷，请核查 '||id||'，勿重复派发'
        WHERE id=? AND state='delegated' AND child_session_id=?`).run(id, session);
      noteReviewDue(db, session, id);
      notify({ ok: true, id });
    }
  }

  // 进度消息仍由宿主送达。只有裁决所需的提交、异常或显式中断才结束 Lead 的等待。
  async function awaitDecision(id, exec) {
    const deadline = AbortSignal.timeout(900_000);
    const signal = AbortSignal.any([env.signal, exec?.signal, deadline].filter(Boolean));
    try {
      const row = db.prepare('SELECT state,blocked_reason,result,artifacts,seat_id,child_session_id,last_error FROM b_intents WHERE id=?');
      for (;;) {
        signal.throwIfAborted();
        const order = row.get(id);
        need(order && !order.blocked_reason, '总单已阻塞或失效');
        if (order.state === 'submitted') return decisionReceipt(db, { ...order, id });
        need(order.state === 'delegated', `总单状态已变为 ${order.state}`);
        need(!order.child_session_id || !order.last_error, order.last_error);
        await once(events, decision(id), { signal });
      }
    } catch (e) {
      return { ok: false, id, reason: deadline.aborted ? '等待超时，用 commission 加原 id 续接，勿重复派发' : e.message };
    }
  }

  async function grant(a, caller, exec) {
    need(caller.callerIsLead && caller.callerSessionId, 'commission 只允许根 Lead');
    const depth = env.get('subagents')?.resolveMaxDepth?.();
    need(depth == null || depth >= 2, '宿主未开放二级派发，请 Lead 直接派发');
    const prior = text(a.id) && commission(db, text(a.id));
    if (a.id) need(prior?.root_session_id === caller.callerSessionId, '只有原 Lead 能重派已有总单');
    if (prior?.state === 'delegated' || prior?.state === 'submitted') return awaitDecision(prior.intent_id, exec);
    const projectId = prior?.project_id ?? text(a.project_id);
    const seatIds = prior ? roster(prior) : [...(Array.isArray(a.seat_ids) ? a.seat_ids : []), a.reviewer];
    const readiness = await liveReadiness(db, env, exec, { projectId, seatIds });
    const c = withTransaction(db, () => {
      const c = prior ? commission(db, prior.intent_id) : createGrant(db, a, caller, readiness);
      need(c.state === 'open', '仅可重派 open 总单');
      ready(db, c, readiness);
      const busy = db.prepare("SELECT id FROM b_intents WHERE seat_id=? AND state='delegated'");
      for (const s of roster(c)) need(!busy.get(s), `席位 ${s} 已有在途任务`);
      if (c.plan_id) db.prepare('UPDATE b_commissions SET plan_id=NULL WHERE intent_id=?').run(c.intent_id);
      return c;
    });
    const r = await delegateIntent(db, { ...env.delivery(exec), ...caller, readiness, commission: true,
      id: c.intent_id, seatId: c.owner_seat_id, brief: ownerBrief(c) });
    return r.ok ? awaitDecision(c.intent_id, exec) : { ...r, next: '修复后用 commission 和原 id 重派' };
  }

  async function advance(a, caller, exec) {
    const id = text(a.id), session = caller.callerSessionId;
    const c = requireOwner(db, id, session);
    need(!running.has(id), '该总单已在等待回执，请勿重复调度');
    const deadline = AbortSignal.timeout(600_000);
    const signal = AbortSignal.any([env.signal, exec?.signal, deadline].filter(Boolean));
    running.add(id);
    try {
      const target = { projectId: c.project_id, seatIds: roster(c) };
      const readiness = await liveReadiness(db, env, exec, target);
      signal.throwIfAborted();
      const scoped = { ...caller, parentId: id, readiness };
      withTransaction(db, () => {
        const grant = requireOwner(db, id, session);
        ready(db, grant, readiness);
        if (a.action === 'schedule') schedule(db, grant, scoped, a.jobs);
        else rework(db, grant, scoped, a);
      });

      // 只在本次工具调用的生命周期中调度。每次 await 后从持久状态重算，避免丢失先到的回执。
      for (;;) {
        signal.throwIfAborted();
        const grant = requireOwner(db, id, session);
        const { authors, review } = current(db, grant);
        const pending = authors.filter(j => j.state !== 'submitted');
        if (!pending.length && review.state === 'submitted') {
          return { ok: true, id, plan_id: grant.plan_id, review_id: review.id, verdict: review.finding,
            authors: authors.map(summary), review: summary(review) };
        }
        const stage = pending.length ? pending : [review];
        for (const j of stage) need(!j.failure, j.failure);
        const batch = stage.filter(j => j.state === 'open');
        if (!batch.length) {
          await once(events, id, { signal });
          continue;
        }
        const view = pending.length ? readiness : await liveReadiness(db, env, exec, target);
        signal.throwIfAborted();
        const outcomes = await Promise.allSettled(batch.map(j => delegateIntent(db, {
          ...env.delivery(exec), ...scoped, readiness: view, id: j.id, seatId: j.seat_id,
          brief: j.review_round ? reviewPrompt(db, grant) : receipt,
        })));
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') throw outcome.reason;
          need(outcome.value.ok, outcome.value.reason + '。修复后用 schedule 和原 id 续接。');
        }
      }
    } catch (e) {
      if (deadline.aborted) return { ok: false, id, reason: '等待超时。检查在途工单，用 schedule 和原 id 续接，不要重复派发' };
      throw e;
    } finally {
      running.delete(id);
    }
  }

  function notify(result) {
    if (result.ok) {
      const parent = assignment(db, result.id)?.parent_id;
      events.emit(parent ?? result.id);
      if (!parent) events.emit(decision(result.id));
    }
    return result;
  }

  return {
    grant, advance, notify, ended,
    submit(a, caller) {
      try { return notify(receive(db, a, caller)); }
      catch (error) {
        if (!(error instanceof ReviewRequired)) throw error;
        const id = text(a.id);
        const prompts = noteReviewDue(db, caller.callerSessionId, id, error.prompt);
        return { ok: false, id, state: 'delegated', reviewRequired: true, prompts, ...error.usage,
          reason: error.message + ' 未交卷，保留原交付内容并在本会话重新 intent submit。' };
      }
    },
    cancel: (a, caller) => notify(cancel(db, a, caller)),
  };
}
