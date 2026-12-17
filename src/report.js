/**
 * 汇报：**按节点，不按时间**。
 *
 * 为什么不做日报：时间到了但什么都没发生，日报就是噪声；事情发生了但还没到点，
 * 日报又来不及。项目真实的节奏是"节点"——立项、方案定稿、交卷、验收、阻塞、结项。
 *
 * 节点汇报只回答三件事：
 *   ① 现在到哪一步了（事实，不评价）
 *   ② 这一步产出了什么（条目/文档/产物）
 *   ③ 下一步要谁做什么（需要用户拍板的单列）
 *
 * @module mind/report
 */

export const NODES = ['opened', 'design', 'submitted', 'accepted', 'blocked', 'closed'];

const NODE_TITLES = {
  opened: '立项',
  design: '方案定稿',
  submitted: '交卷',
  accepted: '验收',
  blocked: '阻塞',
  closed: '结项',
};

/**
 * 任务终态：保留历史（含 blocked_reason），但退出当前待办与阻塞计数。
 * `accepted` 是旧状态名，`abandoned` 是迁移残留，都按终态处理。
 */
const TERMINAL_INTENT_STATES = ['done', 'accepted', 'cancelled', 'abandoned'];

/**
 * 统一任务统计口径：待派(open)、进行中(delegated)、待验收(submitted)、退回(rejected)；
 * 阻塞是正交标记（只算非终态）；终态单独计数，不计入在办与阻塞。
 */
function summarizeIntents(intents) {
  const stats = {
    total: intents.length,
    open: 0,
    delegated: 0,
    submitted: 0,
    rejected: 0,
    blocked: 0,
    active: 0,
    accepted: 0,
    cancelled: 0,
    terminal: 0,
  };
  for (const x of intents) {
    if (TERMINAL_INTENT_STATES.includes(x.state)) {
      stats.terminal += 1;
      if (x.state === 'done' || x.state === 'accepted') stats.accepted += 1;
      if (x.state === 'cancelled') stats.cancelled += 1;
      continue;
    }
    stats.active += 1;
    if (x.state === 'open') stats.open += 1;
    else if (x.state === 'delegated') stats.delegated += 1;
    else if (x.state === 'submitted') stats.submitted += 1;
    else if (x.state === 'rejected') stats.rejected += 1;
    if (x.state === 'blocked' || x.blocked_reason) stats.blocked += 1;
  }
  return stats;
}

/**
 * 组装一个节点的汇报。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{projectId:string, node:string, limit?:number}} input
 * @returns {{ok:true, node:string, title:string, project:string, markdown:string, facts:object}}
 */
export function nodeReport(db, { projectId, node, limit = 5 } = {}) {
  if (!NODES.includes(node)) return { ok: false, reason: `node 只能是 ${NODES.join('/')}` };
  const project = db.prepare('SELECT project_id, goal, owner_seat_id, state FROM b_projects WHERE project_id = ?').get(projectId);
  if (!project) return { ok: false, reason: `项目不存在：${projectId}` };

  // 总数用独立聚合；LIMIT 只决定样例/举例展示多少条。
  const itemTotal = Number(db.prepare(`
    SELECT COUNT(*) AS n FROM b_items
    WHERE scope_kind = 'project' AND scope_id = ? AND state IN ('active','disputed')
  `).get(projectId).n);
  const decisionTotal = Number(db.prepare(`
    SELECT COUNT(*) AS n FROM b_items
    WHERE scope_kind = 'project' AND scope_id = ? AND state IN ('active','disputed') AND kind = 'decision'
  `).get(projectId).n);
  const docTotal = Number(db.prepare(`
    SELECT COUNT(*) AS n FROM b_docs WHERE scope_kind = 'project' AND scope_id = ?
  `).get(projectId).n);

  const items = db.prepare(`
    SELECT id, title, kind, trust FROM b_items
    WHERE scope_kind = 'project' AND scope_id = ? AND state IN ('active','disputed')
    ORDER BY updated_at DESC, id ASC LIMIT ?
  `).all(projectId, limit);
  const decisions = db.prepare(`
    SELECT id, title, kind, trust FROM b_items
    WHERE scope_kind = 'project' AND scope_id = ? AND state IN ('active','disputed') AND kind = 'decision'
    ORDER BY updated_at DESC, id ASC LIMIT ?
  `).all(projectId, limit);
  const intents = db.prepare(`
    SELECT id, title, state, blocked_reason FROM b_intents WHERE project_id = ? ORDER BY created_at DESC, id ASC
  `).all(projectId);

  const stats = summarizeIntents(intents);
  const submitted = intents.filter((x) => x.state === 'submitted');
  const blocked = intents.filter((x) =>
    !TERMINAL_INTENT_STATES.includes(x.state) && (x.state === 'blocked' || x.blocked_reason));

  // 节点与项目状态不符时只做预览；汇报永远不改变项目状态。
  const preview = node === 'closed' ? project.state === 'active' : project.state !== 'active';

  const facts = {
    project: projectId,
    goal: project.goal,
    owner: project.owner_seat_id,
    state: project.state,
    node,
    preview,
    items: itemTotal,
    docs: docTotal,
    decisions: decisionTotal,
    intents: stats,
  };

  const lines = [`## 节点：${NODE_TITLES[node]}${preview ? '（预览）' : ''} · ${projectId}`];
  lines.push(`${project.goal}（负责人：${project.owner_seat_id}）`);
  if (preview) {
    lines.push('', `> 预览：节点「${NODE_TITLES[node]}」与项目当前状态（${project.state}）不符；以下为预览，未改变项目状态。`);
  }
  lines.push('');

  // ① 到哪一步：节点不同，焦点不同
  if (node === 'opened') {
    lines.push(`项目已立项，当前状态 ${project.state}。`);
  } else if (node === 'design') {
    lines.push(`本阶段定稿 ${decisionTotal} 条决策、${docTotal} 篇文档。`);
    for (const d of decisions) lines.push(`- ${d.title}（${d.trust}）`);
  } else if (node === 'submitted') {
    lines.push(`待验收 ${stats.submitted} 个任务：`);
    for (const t of submitted.slice(0, limit)) lines.push(`- ${t.title}`);
  } else if (node === 'accepted') {
    lines.push(`已验收 ${stats.accepted} 个任务；仍有 ${stats.active} 个在办（待派 ${stats.open}、进行中 ${stats.delegated}、待验收 ${stats.submitted}、退回 ${stats.rejected}；其中阻塞 ${stats.blocked}）。`);
  } else if (node === 'blocked') {
    lines.push(`阻塞 ${stats.blocked} 个：`);
    for (const t of blocked.slice(0, limit)) lines.push(`- ${t.title}：${t.blocked_reason ?? '未写原因'}`);
  } else if (node === 'closed') {
    const tail = stats.active ? `；仍有 ${stats.active} 个在办任务。` : '。';
    if (preview) {
      lines.push(`结项预览：项目仍在进行（当前状态 ${project.state}），未实际结项。累计 ${itemTotal} 条记忆、${docTotal} 篇文档、${stats.accepted} 个已验收任务${tail}`);
    } else {
      lines.push(`项目已结项（当前状态 ${project.state}）。累计 ${itemTotal} 条记忆、${docTotal} 篇文档、${stats.accepted} 个已验收任务${tail}`);
    }
  }

  // ② 产出（除 opened 外都列；样例受 limit 限制，总数见 facts）
  if (node !== 'opened' && items.length) {
    lines.push('', '产出：');
    for (const x of items) lines.push(`- [${x.kind}] ${x.title}`);
  }

  // ③ 下一步：只写"谁要做什么"，不写计划
  const next = [];
  if (node === 'blocked') next.push('等用户/owner 决定怎么解阻塞');
  else if (node === 'submitted') next.push('owner 验收，或指给别的席位复核');
  else if (stats.open) next.push(`${stats.open} 个任务待派`);
  if (docTotal === 0 && node === 'design') next.push('方案还没有归档成文档');
  if (next.length) lines.push('', `下一步：${next.join('；')}`);

  return { ok: true, node, title: NODE_TITLES[node], project: projectId, markdown: lines.join('\n'), facts };
}

/**
 * 需要人拍板的事——同样不按时间：有就列，没有就是空。
 */
export function pendingDecisions(db, { limit = 20 } = {}) {
  const disputed = db.prepare(`
    SELECT id, title FROM b_items WHERE state = 'disputed' ORDER BY updated_at DESC LIMIT ?
  `).all(limit).map((x) => ({ kind: 'disputed', id: x.id, title: x.title }));
  const blocked = db.prepare(`
    SELECT id, title, blocked_reason FROM b_intents
    WHERE (state = 'blocked' OR (blocked_reason IS NOT NULL AND blocked_reason <> ''))
      AND state NOT IN ('done','accepted','cancelled','abandoned')
    ORDER BY created_at DESC LIMIT ?
  `).all(limit).map((x) => ({ kind: 'blocked', id: x.id, title: x.title, reason: x.blocked_reason }));
  return [...disputed, ...blocked].slice(0, limit);
}
