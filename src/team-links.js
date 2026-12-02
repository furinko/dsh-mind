/**
 * 任务 ↔ Team 执行面的**身份引用**。
 *
 * ## 这张表回答什么、不回答什么
 *
 * 回答：**哪个 intent 被派到了哪个 Team task**。
 * 不回答：那个 task 现在什么状态、谁在跑、挡不挡、改了哪些文件。
 *
 * 后者一律住在 Team 那边（`team_task_get` / `team_task_list`）。**抄过来就是第二份真相**：
 * 两份记录一定会漂移，而漂移时不报错——那正是这个仓库栽过九次的那个形状。
 *
 * ## 一个 intent 可以挂多个 Team task
 *
 * 工作包拆子任务是真实需求（一个 intent = 一个工作包，Team 里拆成若干可并行子任务）。
 * 所以主键在 **Team 那一侧**：`(team_root_id, team_task_id)`。
 *
 * 反向约束是**业务规则，不是结构**：一个 Team task 只能挂一个 intent。
 * 它由这里的校验保证——因为"一个子任务同时属于两个工作包"意味着责任不清，
 * 而那种记录一旦入库，没有任何结构会报错。
 *
 * @module mind/team-links
 */

/**
 * 把一个 intent 挂到一个 Team task 上。
 *
 * 三种失败都说清理由，不收"未知错误"：
 * 1. 参数空
 * 2. intent 不存在（写了就再也对不上人）
 * 3. 这个 Team task 已经挂了**另一个** intent（责任会串）
 *
 * **完全重复是幂等的**：同一个 intent × 同一个 Team task 再挂一次，返回 `created:false`，
 * 不更新 `created_at`——第一次挂上的时刻才是真的。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{intent_id?:string, team_root_id?:string, team_task_id?:string, now?:number}} input
 * @returns {{ok:true, intent_id:string, team_root_id:string, team_task_id:string, created:boolean}}
 * @throws 缺参 / intent 不存在 / 该 Team task 已属于另一个 intent
 */
export function linkIntentTeam(db, input = {}) {
  const intentId = String(input.intent_id ?? '').trim();
  const rootId = String(input.team_root_id ?? '').trim();
  const taskId = String(input.team_task_id ?? '').trim();
  const now = input.now ?? Date.now();

  if (!intentId) throw new Error('linkIntentTeam 需要 intent_id');
  if (!rootId) throw new Error(`intent ${intentId} 的 Team 挂接缺少 team_root_id`);
  if (!taskId) throw new Error(`intent ${intentId} 的 Team 挂接缺少 team_task_id`);

  // intent 必须真的存在：挂到不存在的任务上的引用，等于写了取不回（catalog 数得出、没人能对齐）
  const exists = db.prepare('SELECT 1 AS x FROM b_intents WHERE id = ?').get(intentId);
  if (!exists) throw new Error(`intent \`${intentId}\` 不存在——不能挂 Team 引用`);

  const taken = db.prepare(
    'SELECT intent_id FROM b_intent_team_links WHERE team_root_id = ? AND team_task_id = ?',
  ).get(rootId, taskId);

  if (taken) {
    if (String(taken.intent_id) === intentId) {
      return { ok: true, intent_id: intentId, team_root_id: rootId, team_task_id: taskId, created: false };
    }
    throw new Error(
      `Team task ${taskId}（root ${rootId}）已经挂给 intent \`${taken.intent_id}\`，`
      + `不能再挂给 \`${intentId}\`——一个子任务只能有一个工作包`,
    );
  }

  db.prepare(`
    INSERT INTO b_intent_team_links(intent_id, team_root_id, team_task_id, created_at)
    VALUES(?, ?, ?, ?)
  `).run(intentId, rootId, taskId, now);
  return { ok: true, intent_id: intentId, team_root_id: rootId, team_task_id: taskId, created: true };
}

/**
 * 列一个 intent 挂着的全部 Team 引用。没有任何挂接时返回空数组（不是 null——
 * "没挂"和"不知道挂没挂"不是一回事）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} intentId
 * @returns {{intentId:string, teamRootId:string, teamTaskId:string, createdAt:number}[]}
 */
export function listIntentTeamLinks(db, intentId) {
  const id = String(intentId ?? '').trim();
  if (!id) throw new Error('listIntentTeamLinks 需要 intent_id');
  return db.prepare(`
    SELECT intent_id, team_root_id, team_task_id, created_at
      FROM b_intent_team_links
     WHERE intent_id = ?
     ORDER BY created_at, team_task_id
  `).all(id).map((r) => ({
    intentId: r.intent_id,
    teamRootId: r.team_root_id,
    teamTaskId: r.team_task_id,
    createdAt: Number(r.created_at),
  }));
}
