/**
 * 项目 —— 超长周期工作的**顶层容器**。
 *
 * 五件事：开项目、列项目、记录结构化交接、关项目、带理由重开已关闭项目。
 * **本模块不管**：阶段（phase）、人员申请；项目群聊在 `room.js`（房间消息直接落 `b_project_discussion`，
 * 不在项目表里复制第二份群消息状态）。
 *
 * ## 两条硬口径
 *
 * 1. **项目负责人是席位，不是会话。** `owner_seat_id` 指向 `b_seats.seat_id`：
 *    会话是活指针（会死、会换），席位是持久的。项目负责的是"这个岗位在这个项目里的那个存在"。
 *    而且**负责人必须在同一个 project_id 下是 active 席位**——跨项目的席位当不了这个项目的负责人。
 *
 * 2. **同 id 重开是幂等的，但只允许"完全同义"的重复。**
 *    goal 或 owner 变了就不是"重开"，是**改项目的目标/负责人**——那是一次真正的决策，
 *    必须有它自己的记录方式，不能靠一个 upsert 悄悄发生。
 *    所以这里宁可报错，也不静默覆盖。
 *
 * @module mind/projects
 */
import { seatProblem } from './org.js';

/** 项目状态。done/cancelled 可由 Lead 带理由重开，历史通过事件表保留。 */
export const PROJECT_STATES = ['active', 'done', 'cancelled'];

/** 交接摘要与下一步的长度上限：目录层每轮全文注入，长证据与明细走 source_ref / contract / document。 */
export const HANDOFF_SUMMARY_MAX = 300;
export const HANDOFF_NEXT_ACTION_MAX = 200;

/** 关闭项目的两种合法结论。 */
export const CLOSE_VERDICTS = ['done', 'cancelled'];

/** 终态项目没有待执行的下一步；关闭时显式写入，避免续接误报缺口。 */
const CLOSED_NEXT_ACTION = '无后续动作（项目已关闭）';

/**
 * 开一个项目。同 id 已存在时：**语义完全相同才算幂等成功**，否则抛错。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{project_id?:string, goal?:string, owner_seat_id?:string, now?:number}} input
 * @returns {{ok:true, project_id:string, state:string, created:boolean}}
 * @throws 缺参 / 负责人席位不存在或非 active / 负责人的项目不是本项目
 *         / 已存在且 goal 或 owner 不同
 */
export function openProject(db, input = {}) {
  const projectId = String(input.project_id ?? '').trim();
  const goal = String(input.goal ?? '').trim();
  const ownerSeatId = String(input.owner_seat_id ?? '').trim();
  const now = input.now ?? Date.now();

  // 三个都必填，且**不许用默认值兜**：`goal` 编不出来就说明这个项目还没想清楚。
  if (!projectId) throw new Error('openProject 需要 project_id');
  if (!goal) throw new Error(`项目 ${projectId} 缺 goal（这个项目要达成什么）——写不出就不许开`);
  if (!ownerSeatId) throw new Error(`项目 ${projectId} 缺 owner_seat_id（谁对这个项目负责）`);

  // 负责人必须是**同一项目下**的 active 席位。
  // 跨项目的席位不能当负责人：那会让"这个项目谁负责"指向一个不属于它的存在。
  const seat = db.prepare('SELECT project_id, state FROM b_seats WHERE seat_id = ?').get(ownerSeatId);
  if (!seat) throw new Error(`项目 ${projectId} 的负责人席位 \`${ownerSeatId}\` 不存在`);
  if (seat.state !== 'active') throw new Error(`负责人席位 \`${ownerSeatId}\` 已归档，不能负责项目`);
  if (String(seat.project_id) !== projectId) {
    throw new Error(
      `负责人席位 \`${ownerSeatId}\` 属于项目 \`${seat.project_id}\`，不能负责 \`${projectId}\``
      + '——负责人必须是本项目下的席位',
    );
  }

  const problem = seatProblem(db, projectId, ownerSeatId, input.readiness, '负责人席位');
  if (problem) throw new Error(problem);
  const existing = db.prepare('SELECT goal, owner_seat_id, state FROM b_projects WHERE project_id = ?').get(projectId);
  if (existing) {
    // 幂等只对"完全同义"成立。**state 不参与比较**：一个已 done 的项目重开同一条定义，
    // 也不该被当成"新建"——它已经存在，结论是"这只是重复提交"，不是"复活"。
    if (existing.goal !== goal || existing.owner_seat_id !== ownerSeatId) {
      const changed = [];
      if (existing.goal !== goal) changed.push('goal');
      if (existing.owner_seat_id !== ownerSeatId) changed.push('owner_seat_id');
      throw new Error(
        `项目 ${projectId} 已存在，且 ${changed.join(' / ')} 与请求不同`
        + '——改目标或负责人是一次决策，不能靠重开静默覆盖',
      );
    }
    return { ok: true, project_id: projectId, state: existing.state, created: false };
  }

  // 新建项目：状态行与 `opened` 事件**必须一起成立**（v13）。
  // 只写其一就是半个事实：有项目没账，或有账没项目。所以同事务。
  // 已存在（上面的幂等分支）**不追加事件**——那一次打开早就记过了，再记一条就是重复。
  const created = withTx(db, () => {
    db.prepare(`
      INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at, closed_at)
      VALUES(?, ?, ?, 'active', ?, NULL)
    `).run(projectId, goal, ownerSeatId, now);
    db.prepare('DELETE FROM b_evolve WHERE key = ?').run(`project.preparing:${projectId}`);
    appendEvent(db, {
      projectId, action: 'opened', verdict: null, note: null,
      actorSessionId: input.actor_session_id ?? null, now,
    });
    return true;
  });
  return { ok: true, project_id: projectId, state: 'active', created: created };
}

/**
 * 列项目。默认只给活跃的——已结束的项目是历史，不占日常视野。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{state?:string, projectId?:string}} [input] `state='all'` 表示不筛状态
 * @returns {{projectId:string, goal:string, owner:string, state:string,
 *   createdAt:number, closedAt:number|null, openTasks:number,
 *   handoffSummary:string|null, nextAction:string|null,
 *   handoffSourceRef:string|null, handoffUpdatedAt:number|null}[]}
 */
export function listProjects(db, input = {}) {
  const state = input.state;
  if (state !== undefined && state !== 'all' && !PROJECT_STATES.includes(state)) {
    throw new Error(`未知项目状态：${state}（只有 ${PROJECT_STATES.join(' / ')}，或 'all'）`);
  }
  // `openTasks` = 这个项目下**还没有结论**的任务数。它让"能不能关"在列表里就看得见，
  // 而不是等人去点关闭才被告知。口径与 closeProject 的闸**必须同源**（见 openTaskCount）。
  return db.prepare(`
    SELECT p.project_id, p.goal, p.owner_seat_id, p.state, p.created_at, p.closed_at,
           p.handoff_summary, p.next_action, p.handoff_source_ref, p.handoff_updated_at,
           p.handoff_contract,
           ${OPEN_TASK_COUNT('p.project_id')} AS open_tasks
      FROM b_projects p
     WHERE (:state IS NULL OR p.state = :state) AND (:project IS NULL OR p.project_id = :project)
     ORDER BY p.created_at DESC, p.project_id
  `).all({ state: state === 'all' ? null : state ?? 'active', project: input.projectId ?? null }).map((r) => ({
    projectId: r.project_id,
    goal: r.goal,
    owner: r.owner_seat_id,
    state: r.state,
    createdAt: Number(r.created_at),
    closedAt: r.closed_at == null ? null : Number(r.closed_at),
    openTasks: Number(r.open_tasks ?? 0),
    handoffSummary: r.handoff_summary ?? null,
    nextAction: r.next_action ?? null,
    handoffSourceRef: r.handoff_source_ref ?? null,
    handoffUpdatedAt: r.handoff_updated_at == null ? null : Number(r.handoff_updated_at),
    ...(parseContract(r.handoff_contract) ? { contract: parseContract(r.handoff_contract) } : {}),
  }));
}

/** 读回交接契约；坏 JSON 当没有（不抛——一条脏数据不该让整个项目列表打不开）。 */
function parseContract(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * 「这个项目还有几条没结论的任务」——**唯一一处定义**。
 *
 * 未结 = `state NOT IN ('done','cancelled')`。用补集写，不枚举：
 * 加新状态时补集会自然覆盖，枚举法在加 `submitted` 那一刻漏过一次。
 *
 * 列表与关闭闸共用这一句，避免"列表说 0 条、关闭却被拒"这种两处判据漂移。
 * @param {string} projectExpr 项目 id 的 SQL 表达式（列名或绑定占位）
 * @returns {string}
 */
function OPEN_TASK_COUNT(projectExpr) {
  return `(SELECT COUNT(*) FROM b_intents i
            WHERE i.project_id = ${projectExpr}
              AND i.state NOT IN ('done','cancelled'))`;
}

/**
 * 记录当前项目交接，并追加一条 handoff 历史事件。状态行与事件必须一起成功。
 *
 * 生产入口必须从宿主身份传入 callerIsLead / actorSessionId：根 Lead 可写；
 * 其他调用方仅当 actorSessionId 是当前 active owner 席位的绑定会话时可写。
 * 两个 caller 字段都不出现只保留给内部持久层夹具，不作为生产授权声明。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId?:string, summary?:string, nextAction?:string,
 *   sourceRef?:string|null, actorSessionId?:string|null, now?:number,
 *   contract?:{decision?:string, assumptions?:string[], openQuestions?:string[],
 *     risks?:string[], impactScope?:string},
 *   callerIsLead?:boolean}} input
 * @returns {{ok:true, projectId:string, handoffSummary:string, nextAction:string,
 *   sourceRef:string|null, updatedAt:number}}
 */
export function recordHandoff(db, input = {}) {
  const projectId = String(input.projectId ?? '').trim();
  const summary = String(input.summary ?? '').trim();
  const nextAction = String(input.nextAction ?? '').trim();
  const contract = normalizeContract(input.contract);
  const sourceRef = input.sourceRef == null ? null : String(input.sourceRef).trim() || null;
  const actor = input.actorSessionId == null ? null : String(input.actorSessionId).trim() || null;
  const now = input.now ?? Date.now();
  if (!projectId) throw new Error('recordHandoff 需要 projectId');
  if (!summary) throw new Error(`项目 ${projectId} 的 summary 必填且不能全为空白`);
  if (!nextAction) throw new Error(`项目 ${projectId} 的 nextAction 必填且不能全为空白`);
  if (summary.length > HANDOFF_SUMMARY_MAX) {
    throw new Error(`summary 超过 ${HANDOFF_SUMMARY_MAX} 字（当前 ${summary.length} 字）：交接摘要只写当前完成状态与已验证结论，证据明细放 source_ref、contract 或 document`);
  }
  if (nextAction.length > HANDOFF_NEXT_ACTION_MAX) {
    throw new Error(`next_action 超过 ${HANDOFF_NEXT_ACTION_MAX} 字（当前 ${nextAction.length} 字）：只写下一步可直接推进的动作，长清单放文档后用 source_ref 指回`);
  }

  const project = db.prepare(
    'SELECT owner_seat_id, state FROM b_projects WHERE project_id = ?',
  ).get(projectId);
  if (!project) throw new Error(`项目 ${projectId} 不存在`);
  if (project.state !== 'active') {
    throw new Error(`项目 ${projectId} 当前状态是 ${project.state}，只有 active 项目能记录交接`);
  }

  const hasCallerContext = Object.prototype.hasOwnProperty.call(input, 'callerIsLead')
    || Object.prototype.hasOwnProperty.call(input, 'actorSessionId');
  if (hasCallerContext && input.callerIsLead !== true) {
    const owner = actor ? db.prepare(`
      SELECT 1 AS ok FROM b_seats
       WHERE seat_id = ? AND project_id = ? AND session_id = ? AND state = 'active'
    `).get(project.owner_seat_id, projectId, actor) : null;
    if (!owner) {
      throw new Error(`授权失败：项目 ${projectId} 交接只允许根 Lead 或当前活跃绑定的 owner 写入`);
    }
  }

  return withTx(db, () => {
    const result = db.prepare(`
      UPDATE b_projects
         SET handoff_summary = ?, next_action = ?, handoff_source_ref = ?, handoff_updated_at = ?,
             handoff_contract = ?
       WHERE project_id = ? AND state = 'active'
    `).run(summary, nextAction, sourceRef, now, contract ? JSON.stringify(contract) : null, projectId);
    if (!result.changes) {
      throw new Error(`项目 ${projectId} 的状态在判定与写入之间被改了，本次交接未写入`);
    }
    appendEvent(db, {
      projectId, action: 'handoff', verdict: null, note: summary, actorSessionId: actor, now,
    });
    return { ok: true, projectId, handoffSummary: summary, nextAction, sourceRef, ...(contract ? { contract } : {}), updatedAt: now };
  });
}

/**
 * 规范化交接契约：五段可选，给哪段存哪段；空串/空数组视为没给。
 *
 * 为什么允许"部分给"：刚开工的项目往往只有决策和未决，硬要求五段会把
 * 交接变成一次填表——那正是本项目反对的"用工时换安全感"。
 *
 * @param {object|undefined|null} raw
 * @returns {{decision?:string, assumptions?:string[], openQuestions?:string[],
 *   risks?:string[], impactScope?:string}|null}
 */
export function normalizeContract(raw) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const list = (v) => (Array.isArray(v) ? v.map(text).filter(Boolean) : []);
  const out = {};
  const decision = text(raw.decision);
  if (decision) out.decision = decision;
  const impactScope = text(raw.impactScope);
  if (impactScope) out.impactScope = impactScope;
  for (const [key, field] of [['assumptions', 'assumptions'], ['openQuestions', 'openQuestions'], ['risks', 'risks']]) {
    const items = list(raw[key]);
    if (items.length) out[field] = items;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 项目生命周期事件的动作枚举。
 *
 * 交接也是追加事件；**没有 `edited` / `reassigned`**——改目标或换负责人
 * 现在会被 `openProject` 拒绝，还没有这两个动作。
 */
export const PROJECT_ACTIONS = ['opened', 'handoff', 'closed', 'reopened'];

/**
 * 在一个事务里跑一段。**已经是事务里就别再 BEGIN**（SQLite 不支持嵌套）。
 *
 * 为什么需要：状态行与事件行必须同时成立。写了一半就退出，留下的是
 * "项目显示已关闭、但事件史里没有那条 closed"——这种库没有任何自愈机会，
 * 因为没人知道该补哪一条。
 *
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} fn
 * @returns {T}
 */
function withTx(db, fn) {
  // node:sqlite 的 DatabaseSync 没有官方 isTransaction getter，用 getAutoCommit 判断：
  // 它返回 false 表示已在事务中。取不到就当"不在事务"，行为退化为自己开一个。
  let inTx = false;
  try { inTx = db.isTransaction === true; } catch { inTx = false; }
  if (inTx) return fn();
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * 追加一条项目事件。**只 INSERT**——append-only，没有更新也没有删除。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId:string, action:string, verdict?:string|null, note?:string|null,
 *   actorSessionId?:string|null, now:number}} e
 */
function appendEvent(db, e) {
  db.prepare(`
    INSERT INTO b_project_events(project_id, action, verdict, note, actor_session_id, created_at)
    VALUES(?, ?, ?, ?, ?, ?)
  `).run(
    e.projectId, e.action,
    e.verdict ?? null,
    e.note ?? null,
    e.actorSessionId ?? null,
    e.now,
  );
}

/**
 * 关一个项目。只允许 `active → done | cancelled`，且**名下不能还有没结论的任务**。
 *
 * 为什么要有这道闸：项目一关，它的任务就从"项目视角"里消失了。那时还挂着的任务
 * （尤其是 `delegated` 的）会变成**既没人交卷也没人看见**——正是 `archiveSeat` 拦归档的同一个理由，
 * 而且这里更严重：席位归档还能靠翻库找回来，项目关掉之后连"该去哪个项目下找"都没了。
 *
 * 所以拦在**关闭这个决定发生的时刻**：此刻人手上还有上下文，能当场决定那些任务是
 * 转项目、还是标 cancelled。等关完再发现，只能靠人记得。
 *
 * v13 起：状态写入与 `closed` 事件**同事务**。**任何失败都不追加事件**——
 * 一次被拒的关闭不该在史书上留下一行"关过"。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{project_id?:string, verdict?:string, note?:string,
 *   actor_session_id?:string|null, now?:number}} input
 * @returns {{ok:true, project_id:string, state:string, closed_at:number}}
 * @throws 缺参 / 结论非法 / 项目不存在 / 项目已终结 / 还有未结任务
 */
export function closeProject(db, input = {}) {
  const projectId = String(input.project_id ?? '').trim();
  const verdict = String(input.verdict ?? '').trim();
  const now = input.now ?? Date.now();
  if (!projectId) throw new Error('closeProject 需要 project_id');
  if (!CLOSE_VERDICTS.includes(verdict)) {
    throw new Error(`closeProject 的 verdict 只能是 ${CLOSE_VERDICTS.join(' / ')}（收到 ${verdict || '空'}）`);
  }

  const row = db.prepare('SELECT state, handoff_summary FROM b_projects WHERE project_id = ?').get(projectId);
  if (!row) throw new Error(`项目 ${projectId} 不存在`);
  if (row.state !== 'active') {
    throw new Error(`项目 ${projectId} 当前是 ${row.state}（终态，不能再关一次；要重新开工请用 reopen）`);
  }

  const open = Number(db.prepare(`SELECT ${OPEN_TASK_COUNT('?')} AS n`).get(projectId)?.n ?? 0);
  if (open > 0) {
    throw new Error(
      `项目 ${projectId} 还有 ${open} 条未结任务——先把它们转到别的项目，或各自 close 掉，再关项目`,
    );
  }

  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : null;
  const closeSummary = typeof row.handoff_summary === 'string' && row.handoff_summary.trim()
    ? row.handoff_summary
    : note;
  const actor = input.actor_session_id == null ? null : String(input.actor_session_id);

  return withTx(db, () => {
    // 判据与写入同一句 WHERE：避免"判完再写"之间被别的路径改掉（同 submitIntent 的形状）。
    // 关闭同时把当前下一步写成终态；已有交接摘要优先，否则可沿用关闭说明。
    const r = db.prepare(`
      UPDATE b_projects
         SET state = ?, closed_at = ?, handoff_summary = ?, next_action = ?
       WHERE project_id = ? AND state = 'active'
    `).run(verdict, now, closeSummary, CLOSED_NEXT_ACTION, projectId);
    if (!r.changes) {
      // 并发关闭：**不追加事件**，因为这一次没生效
      throw new Error(`项目 ${projectId} 的状态在判定与写入之间被改了（并发关闭？），本次未写入`);
    }
    appendEvent(db, {
      projectId, action: 'closed', verdict, note, actorSessionId: actor, now,
    });
    return { ok: true, project_id: projectId, state: verdict, closed_at: now };
  });
}

/**
 * **重开**一个已关闭的项目（v13）。
 *
 * ## 为什么必须有它
 *
 * 长周期项目的真实形态是"关掉了又得捡回来"：验收时那批活做完了，三个月后需求又长出来了。
 * 没有重开，唯一的出路是**再开一个同名项目**——那会把同一个项目的两段历史劈成两个 id，
 * 从此"这个项目一共做过多少事"再也答不上来。
 *
 * ## 它是"追加"，不是"撤销"
 *
 * 状态回到 `active`、`closed_at` 清 NULL——那是**当前状态**的事。
 * 事件史里那条 `closed` **一个字不动**：它真的发生过。
 * 我们要记的新事实是"它又被打开了"，所以追加 `reopened`。
 *
 * ## reason 必填
 *
 * 关闭可以没有理由（做完了）；**重开必须有**。把已经宣判结案的东西重新打开，
 * 是唯一一个"必须交代为什么"的转换——否则半年后没人知道它为什么还活着。
 *
 * ## 权限
 *
 * "只有 Lead 能重开"由**工具层**判（它拿得到调用方会话）。这一层只管数据契约，
 * 不猜测调用者是谁；`actor_session_id` 只知道就记，不知道就 NULL。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{project_id?:string, reason?:string, actor_session_id?:string|null, now?:number}} input
 * @returns {{ok:true, project_id:string, state:'active'}}
 * @throws 缺参 / reason 为空 / 项目不存在 / 项目仍是 active
 */
export function reopenProject(db, input = {}) {
  const projectId = String(input.project_id ?? '').trim();
  const reason = String(input.reason ?? '').trim();
  const now = input.now ?? Date.now();
  if (!projectId) throw new Error('reopenProject 需要 project_id');
  if (!reason) {
    throw new Error(`项目 ${projectId} 的重开必须给 reason——重开一个已结案的项目，是唯一必须交代理由的转换`);
  }

  const row = db.prepare('SELECT state, owner_seat_id FROM b_projects WHERE project_id = ?').get(projectId);
  if (!row) throw new Error(`项目 ${projectId} 不存在`);
  if (row.state === 'active') {
    throw new Error(`项目 ${projectId} 本来就是 active，不需要重开`);
  }
  if (!CLOSE_VERDICTS.includes(row.state)) {
    throw new Error(`项目 ${projectId} 的状态是 ${row.state}，不是可重开的终态`);
  }

  const problem = seatProblem(db, projectId, row.owner_seat_id, input.readiness, '负责人席位');
  if (problem) throw new Error(problem);

  const actor = input.actor_session_id == null ? null : String(input.actor_session_id);

  return withTx(db, () => {
    // 同样把判据写进 WHERE：只有"仍是终态"才允许改，避免并发重开互相覆盖。
    const r = db.prepare(`
      UPDATE b_projects SET state = 'active', closed_at = NULL, next_action = NULL
       WHERE project_id = ? AND state IN ('done','cancelled')
    `).run(projectId);
    if (!r.changes) {
      throw new Error(`项目 ${projectId} 的状态在判定与写入之间被改了（并发重开？），本次未写入`);
    }
    appendEvent(db, {
      projectId, action: 'reopened', verdict: null, note: reason, actorSessionId: actor, now,
    });
    return { ok: true, project_id: projectId, state: 'active' };
  });
}

/**
 * 一个项目的完整事件史，按 `id` 升序（= 追加顺序 = 真实发生顺序）。
 *
 * **不合并、不折叠、不去重**：史书就是把发生过的事原样列出来。
 * 想要"现在是什么"请用 `getProject`；这里回答的是"它怎么走到现在的"。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} projectId
 * @returns {{id:number, projectId:string, action:string, verdict:string|null,
 *   note:string|null, actorSessionId:string|null, createdAt:number}[]}
 */
export function listProjectEvents(db, projectId) {
  const id = String(projectId ?? '').trim();
  if (!id) throw new Error('listProjectEvents 需要 project_id');
  return db.prepare(`
    SELECT id, project_id, action, verdict, note, actor_session_id, created_at
      FROM b_project_events
     WHERE project_id = ?
     ORDER BY id
  `).all(id).map((r) => ({
    id: Number(r.id),
    projectId: r.project_id,
    action: r.action,
    verdict: r.verdict ?? null,
    note: r.note ?? null,
    actorSessionId: r.actor_session_id ?? null,
    createdAt: Number(r.created_at),
  }));
}

/**
 * 读一个项目。给工具层解释"为什么不许关"时用——**不给就只能是猜**。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} projectId
 * @returns {{projectId:string, goal:string, owner:string, state:string,
 *   createdAt:number, closedAt:number|null, openTasks:number,
 *   handoffSummary:string|null, nextAction:string|null,
 *   handoffSourceRef:string|null, handoffUpdatedAt:number|null}|null}
 */
export function getProject(db, projectId) {
  const id = String(projectId ?? '').trim();
  if (!id) throw new Error('getProject 需要 project_id');
  const row = db.prepare(`
    SELECT p.project_id, p.goal, p.owner_seat_id, p.state, p.created_at, p.closed_at,
           p.handoff_summary, p.next_action, p.handoff_source_ref, p.handoff_updated_at,
           ${OPEN_TASK_COUNT('p.project_id')} AS open_tasks
      FROM b_projects p WHERE p.project_id = ?
  `).get(id);
  if (!row) return null;
  return {
    projectId: row.project_id,
    goal: row.goal,
    owner: row.owner_seat_id,
    state: row.state,
    createdAt: Number(row.created_at),
    closedAt: row.closed_at == null ? null : Number(row.closed_at),
    openTasks: Number(row.open_tasks ?? 0),
    handoffSummary: row.handoff_summary ?? null,
    nextAction: row.next_action ?? null,
    handoffSourceRef: row.handoff_source_ref ?? null,
    handoffUpdatedAt: row.handoff_updated_at == null ? null : Number(row.handoff_updated_at),
  };
}
