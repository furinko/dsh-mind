/**
 * 项目 —— 超长周期工作的**顶层容器**。
 *
 * 三件事，而且只有三件：开项目、列项目、关项目。
 * **不做**：阶段（phase）、人员申请、项目群聊。
 * 那些都要先有"多席位跑过真实项目"的证据才谈——现在建就是给不存在的对象写审计。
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

/** 项目状态。`active` 能走，两个终态表示这个项目不再推进。 */
export const PROJECT_STATES = ['active', 'done', 'cancelled'];

/** 关闭项目的两种合法结论。 */
export const CLOSE_VERDICTS = ['done', 'cancelled'];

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

  db.prepare(`
    INSERT INTO b_projects(project_id, goal, owner_seat_id, state, created_at, closed_at)
    VALUES(?, ?, ?, 'active', ?, NULL)
  `).run(projectId, goal, ownerSeatId, now);
  return { ok: true, project_id: projectId, state: 'active', created: true };
}

/**
 * 列项目。默认只给活跃的——已结束的项目是历史，不占日常视野。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{state?:string}} [input] `state='all'` 表示不筛
 * @returns {{projectId:string, goal:string, owner:string, state:string,
 *   createdAt:number, closedAt:number|null, openTasks:number}[]}
 */
export function listProjects(db, input = {}) {
  const state = input.state;
  if (state !== undefined && state !== 'all' && !PROJECT_STATES.includes(state)) {
    throw new Error(`未知项目状态：${state}（只有 ${PROJECT_STATES.join(' / ')}，或 'all'）`);
  }
  // `openTasks` = 这个项目下**还没有结论**的任务数。它让"能不能关"在列表里就看得见，
  // 而不是等人去点关闭才被告知。口径与 closeProject 的闸**必须同源**（见 openTaskCount）。
  const where = state === 'all' ? '' : `WHERE p.state = ${state ? '?' : "'active'"}`;
  const params = state && state !== 'all' ? [state] : [];
  return db.prepare(`
    SELECT p.project_id, p.goal, p.owner_seat_id, p.state, p.created_at, p.closed_at,
           ${OPEN_TASK_COUNT('p.project_id')} AS open_tasks
      FROM b_projects p
      ${where}
     ORDER BY p.created_at DESC, p.project_id
  `).all(...params).map((r) => ({
    projectId: r.project_id,
    goal: r.goal,
    owner: r.owner_seat_id,
    state: r.state,
    createdAt: Number(r.created_at),
    closedAt: r.closed_at == null ? null : Number(r.closed_at),
    openTasks: Number(r.open_tasks ?? 0),
  }));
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
 * 关一个项目。只允许 `active → done | cancelled`，且**名下不能还有没结论的任务**。
 *
 * 为什么要有这道闸：项目一关，它的任务就从"项目视角"里消失了。那时还挂着的任务
 * （尤其是 `delegated` 的）会变成**既没人交卷也没人看见**——正是 `archiveSeat` 拦归档的同一个理由，
 * 而且这里更严重：席位归档还能靠翻库找回来，项目关掉之后连"该去哪个项目下找"都没了。
 *
 * 所以拦在**关闭这个决定发生的时刻**：此刻人手上还有上下文，能当场决定那些任务是
 * 转项目、还是标 cancelled。等关完再发现，只能靠人记得。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{project_id?:string, verdict?:string, now?:number}} input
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

  const row = db.prepare('SELECT state FROM b_projects WHERE project_id = ?').get(projectId);
  if (!row) throw new Error(`项目 ${projectId} 不存在`);
  if (row.state !== 'active') {
    throw new Error(`项目 ${projectId} 当前是 ${row.state}（终态，不能再关一次）`);
  }

  const open = Number(db.prepare(`SELECT ${OPEN_TASK_COUNT('?')} AS n`).get(projectId)?.n ?? 0);
  if (open > 0) {
    throw new Error(
      `项目 ${projectId} 还有 ${open} 条未结任务——先把它们转到别的项目，或各自 close 掉，再关项目`,
    );
  }

  // 判据与写入同一句 WHERE：避免"判完再写"之间被别的路径改掉（同 submitIntent 的形状）。
  const r = db.prepare(`
    UPDATE b_projects SET state = ?, closed_at = ?
     WHERE project_id = ? AND state = 'active'
  `).run(verdict, now, projectId);
  if (!r.changes) {
    return { ok: false, project_id: projectId, reason: `项目 ${projectId} 的状态在判定与写入之间被改了（并发关闭？），本次未写入` };
  }
  return { ok: true, project_id: projectId, state: verdict, closed_at: now };
}

/**
 * 读一个项目。给工具层解释"为什么不许关"时用——**不给就只能是猜**。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} projectId
 * @returns {{projectId:string, goal:string, owner:string, state:string,
 *   createdAt:number, closedAt:number|null, openTasks:number}|null}
 */
export function getProject(db, projectId) {
  const id = String(projectId ?? '').trim();
  if (!id) throw new Error('getProject 需要 project_id');
  const row = db.prepare(`
    SELECT p.project_id, p.goal, p.owner_seat_id, p.state, p.created_at, p.closed_at,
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
  };
}
