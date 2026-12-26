/**
 * 项目续接上下文（只读）。
 *
 * 这里的 memory 是 project scope 下按 updated_at 排序的**最近进度候选**，
 * 不是按查询词召回的标题层：续接需要直接读正文、证据与定位，标题层仍只给标题。
 * 任务同样只给摘要；交卷正文与产物仍由 intent show 按 id 单独读取。
 *
 * 本模块只使用调用方已经打开的 db，不调用 openIndex，也不执行任何写操作。
 *
 * @module mind/continuation
 */

/** 续接 LIMIT 统一为有限非负整数；非法值回默认，负数与零都表示不取行。 */
function continuationLimit(value) {
  const n = Number(value ?? 8);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 8;
}

/**
 * 读取一个项目的续接详情。项目行不存在不是错误：任务与 project scope 记忆
 * 可能已经先于项目登记写入，此时 project 为 null，另外两路仍照常返回。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId?:string, limit?:number}} [input]
 * @param {ReturnType<typeof import('./intent-scope.js').intentReadScope>} [scope] 宿主入口必传，省略仅供内部读取。
 * @returns {{ok:false, reason:'missing_project'}|{
 *   ok:true, projectId:string,
 *   project:{goal:string, state:string, owner:string,
 *     handoffSummary:string|null, nextAction:string|null,
 *     sourceRef:string|null, updatedAt:number|null}|null,
 *   tasks:{id:string, title:string, state:string, seat:string|null,
 *     project:string|null, lastActivityAt:number}[],
 *   memory:{id:string, kind:string, title:string, body:string, evidence:string,
 *     sourceRef:string|null, state:string, updatedAt:number}[],
 *   gaps:('no_project'|'no_handoff'|'no_next_action')[]
 * }}
 */
export function continuationContext(db, input = {}, scope) {
  const projectId = String(input?.projectId ?? '').trim();
  if (!projectId) return { ok: false, reason: 'missing_project' };
  const limit = continuationLimit(input?.limit);

  const projectRow = db.prepare(`
    SELECT goal, state, owner_seat_id,
           handoff_summary, next_action, handoff_source_ref, handoff_updated_at
           , handoff_contract
      FROM b_projects
     WHERE project_id = ?
  `).get(projectId);
  const project = projectRow ? {
    goal: projectRow.goal,
    state: projectRow.state,
    owner: projectRow.owner_seat_id,
    handoffSummary: projectRow.handoff_summary ?? null,
    nextAction: projectRow.next_action ?? null,
    sourceRef: projectRow.handoff_source_ref ?? null,
    updatedAt: projectRow.handoff_updated_at == null ? null : Number(projectRow.handoff_updated_at),
    ...(parseContract(projectRow.handoff_contract) ? { contract: parseContract(projectRow.handoff_contract) } : {}),
  } : null;

  // 缺口只报告结构中实际缺少的字段，不评分，也不从任务或记忆猜下一步。
  const gaps = [];
  if (!project) gaps.push('no_project');
  else {
    if (!project.handoffSummary?.trim()) gaps.push('no_handoff');
    if (!project.nextAction?.trim()) gaps.push('no_next_action');
  }

  // 老任务可能没有 last_activity_at；排序与展示都使用同一个真实创建时刻兜底。
  // SELECT 故意不含 criteria / result / artifacts，避免摘要成为正文旁路。
  // 在 LIMIT 前限定读域，其他席位的任务不能占掉可读任务的名额。
  const seats = scope && !scope.canReadProject(projectId) ? JSON.stringify(scope.seatIds) : null;
  const tasks = db.prepare(`
    SELECT id, title, state, seat_id, project_id,
           COALESCE(last_activity_at, created_at) AS activity_at
      FROM b_intents
     WHERE project_id = :projectId
       AND state IN ('open','delegated','submitted','rejected')
       AND (:seats IS NULL OR seat_id IN (SELECT value FROM json_each(:seats)))
     ORDER BY activity_at DESC, id ASC
     LIMIT :limit
  `).all({ projectId, seats, limit }).map((row) => ({
    id: row.id,
    title: row.title,
    state: row.state,
    seat: row.seat_id ?? null,
    project: row.project_id ?? null,
    lastActivityAt: Number(row.activity_at),
  }));

  // 这是续接详情的最近进度候选，不是普通召回的按时间标题层；因此这里显式给正文。
  const memory = db.prepare(`
    SELECT id, kind, title, body, evidence, source_ref, state, updated_at
      FROM b_items
     WHERE scope_kind = 'project'
       AND scope_id = ?
       AND state IN ('active','disputed')
     ORDER BY updated_at DESC, id ASC
     LIMIT ?
  `).all(projectId, limit).map((row) => ({
    id: row.id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    evidence: row.evidence,
    sourceRef: row.source_ref ?? null,
    state: row.state,
    updatedAt: Number(row.updated_at),
  }));

  return { ok: true, projectId, project, tasks, memory, gaps };
}

/** 读回交接契约；坏 JSON 当没有（一条脏数据不该让续接整段打不开）。 */
function parseContract(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
