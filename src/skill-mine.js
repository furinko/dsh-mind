/**
 * 技能沉淀：把 lesson / method 条目变成 SKILL.md 草稿。
 *
 * 为什么只收这两类：`fact` 是"知道什么"，`lesson`/`method` 才是"怎么做"。
 * 技能是程序性记忆，从断言里挖不出来——挖出来的只会是定义。
 *
 * 两道闸：
 *   ① 必须 trust A/B（C 档是推断或外部引入，不配当技能）
 *   ② 必须能给出 ifWrong（写不出反事实的，大概率不值得复用）
 * 两者 remember 已经强制了，这里再确认一次，防止历史数据绕过。
 *
 * @module mind/skill-mine
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MIN_BODY = 20;          // 太短的不叫技能

/** 技能名：英文 kebab；中文标题没法转写，用 kind + 短哈希，稳定且不会撞。 */
function skillName(item) {
  const h = createHash('sha1').update(`${item.kind}:${item.title}`).digest('hex').slice(0, 8);
  return `mind-${item.kind}-${h}`;
}

/**
 * 候选：还没沉淀过的 lesson / method。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {Array<{id:string,title:string,kind:string,reason?:string}>}
 */
export function skillCandidates(db, { limit = 20 } = {}) {
  const drafted = new Set();
  try {
    for (const r of db.prepare('SELECT source_items FROM b_skill_drafts').all()) {
      try { for (const id of JSON.parse(r.source_items)) drafted.add(id); } catch { /* 脏数据忽略 */ }
    }
  } catch { /* 老库没有草稿表 */ }

  const rows = db.prepare(`
    SELECT id, title, body, kind, evidence, trust, steps, precondition, exception
    FROM b_items
    WHERE state = 'active' AND kind IN ('lesson','method') AND trust IN ('A','B')
    ORDER BY updated_at DESC
  `).all();

  return rows
    .filter((r) => !drafted.has(r.id))
    .filter((r) => String(r.body ?? '').length >= MIN_BODY || safeSteps(r.steps).length > 0)
    .slice(0, limit)
    .map((r) => ({ id: r.id, title: r.title, kind: r.kind }));
}

function safeSteps(raw) {
  try {
    const v = JSON.parse(raw ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

/**
 * 生成草稿（不写文件）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{itemId:string, now?:number}} input
 */
export function draftSkill(db, { itemId, now = Date.now() } = {}) {
  const item = db.prepare('SELECT * FROM b_items WHERE id = ?').get(itemId);
  if (!item) return { ok: false, reason: `条目不存在：${itemId}` };
  if (!['lesson', 'method'].includes(item.kind)) return { ok: false, reason: '只有 lesson / method 能沉淀成技能' };
  if (!['A', 'B'].includes(item.trust)) return { ok: false, reason: `trust=${item.trust} 不足以当技能（需要 A/B）` };
  if (!item.if_wrong) return { ok: false, reason: '缺反事实：写不出 ifWrong 的不值得复用' };

  const name = skillName(item);
  const steps = safeSteps(item.steps);
  // 没有步骤也没有前置条件 = 这更像"一条结论"，不是"一条怎么做"。
  // 照样生成，但要在正文头顶写清，别让它被当成能照做的技能导出去。
  const thin = steps.length === 0 && !item.precondition;
  const lines = [
    '---',
    `name: ${name}`,
    `description: ${item.title}`,
    '---',
    '',
    ...(thin ? ['> ⚠️ 这条没有步骤也没有「什么时候用」，目前只是结论。导出前建议补 steps / precondition。', ''] : []),
    `# ${item.title}`,
    '',
  ];
  if (item.precondition) lines.push(`**什么时候用**：${item.precondition}`, '');
  lines.push('## 怎么做', '');
  if (steps.length) steps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  else lines.push(item.body || item.title);
  if (item.exception) lines.push('', '## 什么时候不适用', '', item.exception);
  lines.push('', '## 出处', '', `- 条目 ${item.id}（${item.source_type}，trust ${item.trust}）`, `- 证据：${item.evidence}`);
  if (item.source_ref) lines.push(`- 定位：${item.source_ref}`);
  if (item.if_wrong) lines.push(`- 如果这条是错的：${item.if_wrong}`);

  const content = lines.join('\n');
  const existing = db.prepare('SELECT id FROM b_skill_drafts WHERE name = ?').get(name);
  if (existing) {
    db.prepare('UPDATE b_skill_drafts SET description = ?, content = ?, source_items = ?, updated_at = ? WHERE id = ?')
      .run(item.title, content, JSON.stringify([item.id]), now, existing.id);
    return { ok: true, id: existing.id, name, action: 'updated', quality: thin ? 'thin' : 'ok' };
  }
  const id = `sd_${randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO b_skill_drafts (id, name, description, content, source_items, status, created_at, updated_at)
    VALUES (?,?,?,?,?,'draft',?,?)
  `).run(id, name, item.title, content, JSON.stringify([item.id]), now, now);
  return { ok: true, id, name, action: 'added', quality: thin ? 'thin' : 'ok' };
}

/** 列出草稿（默认只看 draft）。 */
export function listDrafts(db, { status = 'draft', limit = 20 } = {}) {
  return db.prepare(`
    SELECT id, name, description, status, updated_at FROM b_skill_drafts
    WHERE status = ? ORDER BY updated_at DESC LIMIT ?
  `).all(status, limit).map((r) => ({
    id: r.id, name: r.name, description: r.description, status: r.status, updatedAt: Number(r.updated_at),
  }));
}

/**
 * 导出成 `~/.dsh/skills/<name>/SKILL.md`。
 *
 * 已存在则不覆盖（除非 force）——技能目录是宿主的，覆盖别人写的技能是事故。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function exportDraft(db, { id, force = false, now = Date.now() } = {}) {
  const row = db.prepare('SELECT * FROM b_skill_drafts WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: `草稿不存在：${id}` };
  if (row.content.includes('> ⚠️ 这条没有步骤') && !force) {
    return { ok: false, reason: '这是「薄草稿」（没有步骤/前提），补完再导；确实要导就传 force=true' };
  }
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const dir = join(home, 'skills', row.name);
  const file = join(dir, 'SKILL.md');
  if (existsSync(file) && !force) return { ok: false, reason: `已存在：${file}（要覆盖传 force=true）` };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, row.content);
  db.prepare("UPDATE b_skill_drafts SET status = 'accepted', updated_at = ? WHERE id = ?").run(now, id);
  return { ok: true, id, name: row.name, file };
}
