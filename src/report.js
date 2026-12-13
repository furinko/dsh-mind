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

  const items = db.prepare(`
    SELECT id, title, kind, trust FROM b_items
    WHERE scope_kind = 'project' AND scope_id = ? AND state IN ('active','disputed')
    ORDER BY updated_at DESC LIMIT ?
  `).all(projectId, limit);
  const docs = db.prepare(`
    SELECT id, title FROM b_docs WHERE scope_kind = 'project' AND scope_id = ?
    ORDER BY updated_at DESC LIMIT ?
  `).all(projectId, limit);
  const intents = db.prepare(`
    SELECT id, title, state, blocked_reason FROM b_intents WHERE project_id = ? ORDER BY created_at DESC
  `).all(projectId);

  const open = intents.filter((x) => x.state === 'open');
  const submitted = intents.filter((x) => x.state === 'submitted');
  const blocked = intents.filter((x) => x.state === 'blocked' || x.blocked_reason);
  const accepted = intents.filter((x) => x.state === 'accepted' || x.state === 'done');

  const facts = {
    project: projectId,
    goal: project.goal,
    owner: project.owner_seat_id,
    state: project.state,
    items: items.length,
    docs: docs.length,
    intents: { open: open.length, submitted: submitted.length, blocked: blocked.length, accepted: accepted.length },
  };

  const lines = [`## 节点：${NODE_TITLES[node]} · ${projectId}`];
  lines.push(`${project.goal}（负责人：${project.owner_seat_id}）`);
  lines.push('');

  // ① 到哪一步：节点不同，焦点不同
  if (node === 'opened') {
    lines.push(`项目已立项，当前状态 ${project.state}。`);
  } else if (node === 'design') {
    const decisions = items.filter((x) => x.kind === 'decision');
    lines.push(`本阶段定稿 ${decisions.length} 条决策、${docs.length} 篇文档。`);
    for (const d of decisions.slice(0, limit)) lines.push(`- ${d.title}（${d.trust}）`);
  } else if (node === 'submitted') {
    lines.push(`待验收 ${submitted.length} 个任务：`);
    for (const t of submitted.slice(0, limit)) lines.push(`- ${t.title}`);
  } else if (node === 'accepted') {
    lines.push(`已验收 ${accepted.length} 个任务；仍有 ${open.length} 个在办。`);
  } else if (node === 'blocked') {
    lines.push(`阻塞 ${blocked.length} 个：`);
    for (const t of blocked.slice(0, limit)) lines.push(`- ${t.title}：${t.blocked_reason ?? '未写原因'}`);
  } else if (node === 'closed') {
    lines.push(`项目结项。累计 ${items.length} 条记忆、${docs.length} 篇文档、${accepted.length} 个已验收任务。`);
  }

  // ② 产出（除 opened 外都列）
  if (node !== 'opened' && items.length) {
    lines.push('', '产出：');
    for (const x of items.slice(0, limit)) lines.push(`- [${x.kind}] ${x.title}`);
  }

  // ③ 下一步：只写"谁要做什么"，不写计划
  const next = [];
  if (node === 'blocked') next.push('等用户/owner 决定怎么解阻塞');
  else if (node === 'submitted') next.push('owner 验收，或指给别的席位复核');
  else if (open.length) next.push(`${open.length} 个任务待派`);
  if (docs.length === 0 && node === 'design') next.push('方案还没有归档成文档');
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
    WHERE state = 'blocked' OR blocked_reason IS NOT NULL ORDER BY created_at DESC LIMIT ?
  `).all(limit).map((x) => ({ kind: 'blocked', id: x.id, title: x.title, reason: x.blocked_reason }));
  return [...disputed, ...blocked].slice(0, limit);
}
