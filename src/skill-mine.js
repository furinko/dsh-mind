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
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SKILLS } from './skills.js';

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
  if (existsSync(file) && force) backupSkillFile(row.name, file, now);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, row.content);
  db.prepare("UPDATE b_skill_drafts SET status = 'accepted', updated_at = ? WHERE id = ?").run(now, id);
  return { ok: true, id, name: row.name, file };
}

function skillsRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'skills');
}

function validSkillName(name) {
  return /^[a-z0-9][a-z0-9-]*$/.test(name);
}

function backupSkillFile(name, file, now) {
  if (!existsSync(file)) return null;
  const dir = join(skillsRoot(), '.backup');
  mkdirSync(dir, { recursive: true });
  const dst = join(dir, `${name}-${now}.md`);
  copyFileSync(file, dst);
  return dst;
}

/**
 * 手动新建/编辑技能草稿（看板调用）。content 可以是纯正文（服务端补 front matter）
 * 或完整 SKILL.md（以 --- 开头则原样保留）。名称 kebab-case；内建运行时技能名不可占用。
 */
export function saveSkillDraft(db, { id, name, description, content, now = Date.now() } = {}) {
  const cleanName = String(name ?? '').trim();
  const cleanDesc = String(description ?? '').trim();
  let raw = String(content ?? '').trim();
  if (!validSkillName(cleanName)) return { ok: false, reason: `技能名必须是 kebab-case（小写字母/数字/连字符）：${cleanName || '(空)'}` };
  if (Object.prototype.hasOwnProperty.call(SKILLS, cleanName)) {
    return { ok: false, reason: `技能 ${cleanName} 是插件内建只读技能，不能手动新建或以同名草稿覆盖` };
  }
  if (!cleanDesc) return { ok: false, reason: '技能需要 description（什么时候该加载它）' };
  if (!raw) return { ok: false, reason: '技能正文不能为空' };
  if (raw.length > 200_000) return { ok: false, reason: '技能正文过长（上限 200000 字符）' };
  if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) {
    raw = `---\nname: ${cleanName}\ndescription: ${cleanDesc}\n---\n\n${raw}`;
  } else if (!new RegExp(`^name:\\s*${cleanName}\\s*$`, 'm').test(raw.split(/\r?\n---/)[0] || '')) {
    return { ok: false, reason: `SKILL.md 的 front matter 里 name 必须是 ${cleanName}` };
  }
  let existing;
  if (id) {
    existing = db.prepare('SELECT * FROM b_skill_drafts WHERE id = ?').get(id);
    if (!existing) return { ok: false, reason: `技能草稿不存在：${id}` };
  } else {
    existing = db.prepare('SELECT * FROM b_skill_drafts WHERE name = ?').get(cleanName);
    if (existing) return { ok: false, reason: `已存在同名技能草稿：${cleanName}（请编辑已有草稿）` };
  }
  const nameChanged = existing && existing.name !== cleanName;
  if (existing?.status === 'accepted' && nameChanged) {
    return { ok: false, reason: '已导出的技能不能在这里改名；请新建一份并删除旧文件' };
  }
  if (existing) {
    db.prepare('UPDATE b_skill_drafts SET name = ?, description = ?, content = ?, updated_at = ? WHERE id = ?')
      .run(cleanName, cleanDesc, raw, now, existing.id);
    // 已导出的技能：同步它的 SKILL.md（旧文件先备份），不触碰其它用户的技能。
    let syncedFile = null;
    if (existing.status === 'accepted') {
      const file = join(skillsRoot(), cleanName, 'SKILL.md');
      if (existsSync(file)) {
        const backup = backupSkillFile(cleanName, file, now);
        writeFileSync(file, raw);
        syncedFile = { file, backup };
      }
    }
    return { ok: true, id: existing.id, name: cleanName, action: 'updated', syncedFile };
  }
  const newId = `sd_${randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO b_skill_drafts(id, name, description, content, source_items, status, created_at, updated_at)
    VALUES(?,?,?,?,?,'draft',?,?)
  `).run(newId, cleanName, cleanDesc, raw, '[]', now, now);
  return { ok: true, id: newId, name: cleanName, action: 'added' };
}

/** 看板编辑前取一份草稿全文。 */
export function getSkillDraft(db, { id } = {}) {
  const row = db.prepare('SELECT * FROM b_skill_drafts WHERE id = ?').get(String(id ?? ''));
  if (!row) return { ok: false, reason: `技能草稿不存在：${id}` };
  return {
    ok: true, id: row.id, name: row.name, description: row.description, content: row.content,
    status: row.status, updatedAt: Number(row.updated_at),
  };
}

/**
 * 删除技能草稿；若已导出则同时删除用户技能文件（删前备份到 skills/.backup）。
 * 仍被岗位卡/席位引用的技能拒绝删除，要求先卸载引用。
 */
export function deleteSkillDraft(db, { id, now = Date.now() } = {}) {
  const row = db.prepare('SELECT * FROM b_skill_drafts WHERE id = ?').get(String(id ?? ''));
  if (!row) return { ok: false, reason: `技能草稿不存在：${id}` };
  if (Object.prototype.hasOwnProperty.call(SKILLS, row.name)) {
    return { ok: false, reason: `技能 ${row.name} 是插件内建只读技能，不能删除` };
  }
  const posts = db.prepare('SELECT post_id, skills FROM b_posts').all()
    .filter((p) => {
      try { return Array.isArray(JSON.parse(p.skills ?? '[]')) && JSON.parse(p.skills ?? '[]').includes(row.name); }
      catch { return false; }
    }).map((p) => p.post_id);
  const seats = db.prepare('SELECT DISTINCT seat_id FROM b_skill_refs WHERE name = ?').all(row.name).map((s) => s.seat_id);
  if (posts.length || seats.length) {
    return {
      ok: false,
      reason: `技能 ${row.name} 仍被引用：岗位 [${posts.join(', ') || '无'}]，席位 [${seats.join(', ') || '无'}]；请先卸载引用再删除`,
      refs: { posts, seats },
    };
  }
  const file = join(skillsRoot(), row.name, 'SKILL.md');
  let backup = null;
  let removedFile = false;
  if (row.status === 'accepted' && existsSync(file)) {
    backup = backupSkillFile(row.name, file, now);
    unlinkSync(file);
    removedFile = true;
  }
  db.prepare('DELETE FROM b_skill_drafts WHERE id = ?').run(row.id);
  return { ok: true, id: row.id, name: row.name, action: 'deleted', removedFile, backup };
}

function parseSkillFrontMatter(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const meta = {};
  if (!m) return meta;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return meta;
}

/** 扫描宿主技能目录（~/.dsh/skills/<dir>/SKILL.md）中已有的文件技能元数据（只读）。 */
export function listExternalSkillFiles() {
  let dirs = [];
  try {
    dirs = readdirSync(skillsRoot(), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name).sort();
  } catch { return []; }
  const out = [];
  for (const dirName of dirs) {
    const file = join(skillsRoot(), dirName, 'SKILL.md');
    if (!existsSync(file)) continue;
    let text = '';
    try {
      if (!statSync(file).isFile()) continue;
      text = readFileSync(file, 'utf8');
    } catch { continue; }
    const meta = parseSkillFrontMatter(text);
    const name = String(meta.name ?? dirName).trim() || dirName;
    out.push({
      name, dirName, description: String(meta.description ?? '').trim(), file, bytes: Buffer.byteLength(text),
    });
  }
  return out;
}

/** 把宿主技能目录里已有的一张 SKILL.md 纳入 b_skill_drafts 管理（状态 accepted，不重复写文件）。 */
export function importSkillFile(db, { name } = {}) {
  const wanted = String(name ?? '').trim();
  if (!wanted) return { ok: false, reason: '需要技能名' };
  if (Object.prototype.hasOwnProperty.call(SKILLS, wanted)) return { ok: false, reason: `技能 ${wanted} 是插件内建只读技能` };
  const found = listExternalSkillFiles().find((e) => e.dirName === wanted || e.name === wanted);
  if (!found) return { ok: false, reason: `宿主技能目录里找不到技能文件：${wanted}` };
  if (!validSkillName(found.name)) return { ok: false, reason: `技能 front matter 的 name 不合法：${found.name}` };
  if (Object.prototype.hasOwnProperty.call(SKILLS, found.name)) return { ok: false, reason: `技能 ${found.name} 是插件内建只读技能` };
  const existing = db.prepare('SELECT id FROM b_skill_drafts WHERE name = ?').get(found.name);
  if (existing) return { ok: true, id: existing.id, name: found.name, action: 'already_imported' };
  let text;
  try { text = readFileSync(found.file, 'utf8'); } catch (e) { return { ok: false, reason: `读取技能文件失败：${e?.message ?? e}` }; }
  const now = Date.now();
  const id = `sd_${randomUUID().slice(0, 8)}`;
  db.prepare(`
    INSERT INTO b_skill_drafts(id, name, description, content, source_items, status, created_at, updated_at)
    VALUES(?,?,?,?,?,'accepted',?,?)
  `).run(id, found.name, found.description || `来自宿主技能目录 ${found.dirName}`, text, '[]', now, now);
  return { ok: true, id, name: found.name, action: 'imported', file: found.file };
}
