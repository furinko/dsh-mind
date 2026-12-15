/**
 * 成员卡（岗位卡）——从文件到可查询状态。
 *
 * 权威在文件（`members/_template.md` 的四段格式），这里只做「扫描 + 解析 + 落库」。
 * 库里的 `b_posts` 是**投影**：装配期同步读它，零文件 IO、零 await。
 *
 * 三条纪律：
 * 1. 目录不存在是**合法状态**（还没建过岗位）——记 `posts.dir_missing`，不报错。
 * 2. 解析失败**不许当成"没这个岗位"**：要留 `status='invalid'` + 理由，
 *    否则一个坏卡片会静默消失，退化成"岗位不存在"的错误结论。
 * 3. 技能只做**引用校验**，不内嵌正文（正文在 `ctx.skills`）。
 *
 * @module mind/posts
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rebuildOrphans } from './db.js';
import { setSkillRefs } from './org.js';
import { allSeatSkillOverrides, applySeatSkillOverrides } from './skill-mounts.js';

/**
 * 模板要求的**必需**段落。
 *
 * 「经验」段已从模板删除（657018b：`count` 没有写入方、`scope: role` 指向不存在的维度、
 * 派生值不该进 git 跟踪文件），所以这里的**不是**必需段；但老卡里带它也要能解析通过
 * （多余段落忽略，不报错）。
 */
export const SECTIONS = {
  identity: '## 身份核心',
  rules: '## 规则',
  skills: '## 技能',
};

/**
 * 岗位卡目录。默认 `~/.dsh/mind-data/posts/`，可用 `MIND_POSTS_DIR` 覆盖（测试用）。
 * @returns {string}
 */
export function postsDir() {
  return process.env.MIND_POSTS_DIR || join(homedir(), '.dsh', 'mind-data', 'posts');
}

/**
 * 按 `members/_template.md` 的当前格式拼一张岗位卡。只生成文本，不落盘；
 * 落盘前会用 parseCard 自检，保证写出来的文件一定能被扫描器解析。
 *
 * @param {{id:string,name:string,identity:string,rules:string|string[],skills?:string[]}} input
 * @returns {string}
 */
export function formatPostCard({ id, name, identity, rules, skills = [] }) {
  const ruleBlock = Array.isArray(rules)
    ? rules.map((r) => `- ${String(r).replace(/\r?\n/g, ' ').trim()}`).join('\n')
    : String(rules).trim();
  const skillsYaml = ['skills:', ...skills.map((s) => `  - ${s}`)].join('\n');
  return [
    '---',
    `id: ${id}`,
    `name: ${name}`,
    'version: 1',
    '---',
    '',
    `# ${name}`,
    '',
    '## 身份核心',
    '',
    identity,
    '',
    '## 规则',
    '',
    ruleBlock,
    '',
    '## 技能',
    '',
    '```yaml',
    skillsYaml,
    '```',
    '',
  ].join('\n');
}

function normalizePostInput(input = {}) {
  const id = String(input.id ?? input.post_id ?? '').trim();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    return { ok: false, reason: `post_id 必须是 kebab-case（小写字母/数字/连字符）：${id || '(空)'}` };
  }
  const name = String(input.name ?? '').trim();
  if (!name) return { ok: false, reason: 'post_create 需要 name（岗位名，人话）' };
  if (/[\r\n]/.test(name)) return { ok: false, reason: 'name 必须是一行' };
  const identity = String(input.identity ?? '').trim();
  if (!identity) return { ok: false, reason: 'post_create 需要 identity（我是谁 / 专业价值 / 不做什么，三句话以内）' };
  let rules = input.rules;
  if (Array.isArray(rules)) rules = rules.map((x) => String(x ?? '').trim()).filter(Boolean);
  else if (typeof rules === 'string') rules = rules.trim();
  if (!rules || (Array.isArray(rules) && rules.length === 0)) {
    return { ok: false, reason: 'post_create 需要 rules（至少一条能被外部检查的作业规则）' };
  }
  const rawSkills = input.skills ?? [];
  if (!Array.isArray(rawSkills)) return { ok: false, reason: 'skills 必须是技能 id 字符串数组' };
  const skills = [];
  for (const raw of rawSkills) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    if (!/^[^\s`]+$/.test(s)) return { ok: false, reason: `技能 id 不合法（不能含空白或反引号）：${s}` };
    if (!skills.includes(s)) skills.push(s);
  }
  return { ok: true, id, name, identity, rules, skills };
}

/**
 * 主动创建成员卡（岗位卡）：校验必填内容 → 按模板写 `postsDir()/<id>.md` → 立即重扫落库。
 *
 * - 同名岗位（已存在同 id 文件或用别的文件名占用同 id）直接拒绝，绝不覆盖已有卡；
 * - 写入用 wx 独占创建，避免并发创建时后写覆盖先写；
 * - 写入前自检 parseCard；写入后调 indexPosts，b_posts、身份投影、技能引用一次更新；
 * - 技能引用只存 id，不校验技能本体是否存在（由 indexPosts/seatStatus 标记待复验或缺失）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{post_id?:string,id?:string,name:string,identity:string,rules:string|string[],skills?:string[]}} input
 * @param {{dir?:string, skills?:object}} [opts]
 */
export async function createPostCard(db, input = {}, opts = {}) {
  const checked = normalizePostInput(input);
  if (!checked.ok) return { ok: false, post_id: String(input.post_id ?? input.id ?? '').trim() || null, reason: checked.reason };
  const dir = opts.dir ?? postsDir();
  try { mkdirSync(dir, { recursive: true }); } catch (e) {
    return { ok: false, post_id: checked.id, reason: `岗位卡目录不可创建：${e?.message ?? e}` };
  }
  const file = join(dir, `${checked.id}.md`);
  const existing = scanPostsDir(dir).cards.find((c) => c.post_id === checked.id || c.file === `${checked.id}.md`);
  if (existing) {
    return { ok: false, post_id: checked.id, file: existing.file ?? `${checked.id}.md`, reason: `岗位卡 ${checked.id} 已存在（${existing.file}），拒绝覆盖` };
  }
  const text = formatPostCard(checked);
  const parsed = parseCard(text);
  if (!parsed.ok || parsed.id !== checked.id) {
    return { ok: false, post_id: checked.id, reason: `生成的岗位卡未通过解析自检：${parsed.reason ?? 'id 不一致'}` };
  }
  try {
    writeFileSync(file, text, { encoding: 'utf8', flag: 'wx', mode: 0o644 });
  } catch (e) {
    if (e?.code === 'EEXIST') return { ok: false, post_id: checked.id, file, reason: `岗位卡 ${checked.id} 已存在，拒绝覆盖` };
    return { ok: false, post_id: checked.id, reason: `岗位卡写入失败：${e?.message ?? e}` };
  }
  try {
    const indexed = await indexPosts(db, { dir, skills: opts.skills });
    return {
      ok: true, post_id: checked.id, file, skills: checked.skills,
      indexed: {
        total: indexed.total, ok: indexed.ok, invalid: indexed.invalid,
        resolved: indexed.resolved, unresolved: indexed.unresolved,
      },
    };
  } catch (e) {
    return { ok: false, post_id: checked.id, file, reason: `岗位卡已写入，但重索引失败：${e?.message ?? e}` };
  }
}

/**
 * 受控修改岗位卡的 `## 技能` 清单（岗位级装载/卸载）：只替换这一节，保留身份/规则原文，
 * 写前 parseCard 自检，写后立即 indexPosts；席位级 overrides 在重扫时继续生效。
 * 旧卡文件复制到 `.backup/<post>-<timestamp>.md`（目录由扫描器跳过 .md 以外的隐藏目录）。
 */
export async function updatePostSkills(db, { postId, mount = [], unmount = [] } = {}, opts = {}) {
  const id = String(postId ?? '').trim();
  const dir = opts.dir ?? postsDir();
  const found = scanPostsDir(dir).cards.find((c) => c.post_id === id);
  if (!found) return { ok: false, post_id: id, reason: `岗位卡不存在：${id || '(空)'}` };
  if (!found.ok) return { ok: false, post_id: id, reason: `岗位卡解析失败，拒绝改技能：${found.reason ?? '未知原因'}` };
  const file = join(dir, found.file);
  const raw = readFileSync(file, 'utf8');
  const current = found.skills ?? [];
  const mounts = [...new Set((Array.isArray(mount) ? mount : []).map((s) => String(s ?? '').trim()).filter(Boolean))];
  const unmounts = new Set((Array.isArray(unmount) ? unmount : []).map((s) => String(s ?? '').trim()).filter(Boolean));
  for (const s of mounts) {
    if (!/^[^\s`]+$/.test(s)) return { ok: false, post_id: id, reason: `技能 id 不合法：${s}` };
  }
  const next = [];
  for (const s of current) if (!unmounts.has(s) && !next.includes(s)) next.push(s);
  for (const s of mounts) {
    if (next.includes(s)) continue;
    if (unmounts.has(s)) return { ok: false, post_id: id, reason: `技能 ${s} 不能同时装载与卸载` };
    next.push(s);
  }
  if (next.length === current.length && next.every((s, i) => s === current[i])) {
    return { ok: true, post_id: id, skills: next, action: 'unchanged' };
  }
  const skillsYaml = ['skills:', ...next.map((s) => `  - ${s}`)].join('\n');
  const heading = '## 技能';
  const hAt = raw.indexOf(heading);
  if (hAt < 0) return { ok: false, post_id: id, reason: '岗位卡缺 `## 技能` 段，拒绝盲改' };
  const afterHeading = raw.indexOf('\n', hAt + heading.length);
  const tail = afterHeading >= 0 ? raw.slice(afterHeading + 1) : '';
  const nextHeadingRel = tail.search(/^## /m);
  const rest = nextHeadingRel >= 0 ? tail.slice(nextHeadingRel) : '';
  const before = raw.slice(0, afterHeading + 1);
  const nextText = `${before}\n\`\`\`yaml\n${skillsYaml}\n\`\`\`\n${rest ? `\n${rest}` : ''}`;
  const parsed = parseCard(nextText);
  if (!parsed.ok || parsed.id !== id || JSON.stringify(parsed.skills) !== JSON.stringify(next)) {
    return { ok: false, post_id: id, reason: `改技能后的岗位卡未通过解析自检：${parsed.reason ?? '技能清单不一致'}` };
  }
  try {
    mkdirSync(join(dir, '.backup'), { recursive: true });
    writeFileSync(join(dir, '.backup', `${id}-${Date.now()}.md`), raw, { encoding: 'utf8', flag: 'wx' });
  } catch { /* 备份失败不阻止修改，但原内容仍在内存可重试；保留错误由写入阶段暴露 */ }
  writeFileSync(file, nextText, 'utf8');
  try {
    const indexed = await indexPosts(db, { dir, skills: opts.skills });
    return {
      ok: true, post_id: id, file, action: 'updated', mounted: mounts.filter((s) => !current.includes(s)),
      unmounted: [...unmounts].filter((s) => current.includes(s)), skills: next, indexed: {
        total: indexed.total, ok: indexed.ok, invalid: indexed.invalid,
        resolved: indexed.resolved, unresolved: indexed.unresolved,
      },
    };
  } catch (e) {
    return { ok: false, post_id: id, file, reason: `岗位卡已更新，但重索引失败：${e?.message ?? e}` };
  }
}

/**
 * 解析一张卡。**只认模板的格式**，解析不了就如实报原因，不猜。
 * @param {string} text
 * @returns {{ok:boolean, id?:string, skills?:string[], reason?:string}}
 */
export function parseCard(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  const fm = src.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm) return { ok: false, reason: '缺 front matter（--- id: … ---）' };

  const idLine = fm[1].match(/^id:\s*(\S+)\s*$/m);
  if (!idLine) return { ok: false, reason: 'front matter 里缺 id' };
  const id = idLine[1];
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) return { ok: false, id, reason: `id 不是 kebab-case：${id}` };

  const missing = Object.entries(SECTIONS).filter(([, h]) => !src.includes(h)).map(([k]) => k);
  if (missing.length) return { ok: false, id, reason: `缺段落：${missing.join(' / ')}` };

  // 技能段：从 `## 技能` 到**下一个任意 `## ` 标题**（不依赖某一段存在）
  const from = src.indexOf(SECTIONS.skills);
  const after = src.indexOf('\n', from + SECTIONS.skills.length);
  const nextHeading = after >= 0 ? src.slice(after).search(/\n## /) : -1;
  const end = nextHeading >= 0 ? after + nextHeading : undefined;
  const seg = from >= 0 ? src.slice(from, end) : '';
  const fence = seg.match(/```ya?ml\r?\n([\s\S]*?)```/);
  if (!fence) return { ok: false, id, reason: '技能段缺 ```yaml 代码块' };

  const skills = [];
  let inSkills = false;
  for (const raw of fence[1].split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (/^skills:\s*$/.test(line)) { inSkills = true; continue; }
    const item = line.match(/^\s*-\s*(\S+)\s*$/);
    if (inSkills && item) { skills.push(item[1]); continue; }
    if (inSkills && /^\S/.test(line) && line.trim()) inSkills = false;   // 别的顶格键 → 技能列表结束
  }
  return { ok: true, id, skills, body: cardBody(src) };
}

/**
 * 取**一张卡的身份部分**（`## 身份核心` 与 `## 规则` 的正文）。
 *
 * 为什么这两个段要进上下文：把活派给一个席位时，被派的那一方**不知道自己是干什么的**——
 * 它读不到岗位卡（卡在 Lead 进程里扫进了库，子代理只拿到一条首条消息）。
 * 于是它按"一个通用助手"的方式干活，而岗位的价值恰恰是"不做什么"。
 *
 * **只给这两段，不给技能段**：技能正文在宿主的 `ctx.skills` 里按需加载，
 * 内嵌进派单消息就成了第二份副本（这正是 org-skeleton「为什么不让技能卡内嵌脚本」的同一条理由）。
 *
 * @param {string} src 卡片全文
 * @returns {{identity:string, rules:string}|null} 两段都缺时返回 null
 */
function cardBody(src) {
  const text = String(src ?? '');
  const grab = (heading) => {
    const i = text.indexOf(heading);
    if (i < 0) return '';
    const from = text.indexOf('\n', i + heading.length);
    if (from < 0) return '';
    const rest = text.slice(from + 1);
    const next = rest.search(/\n## /);
    return (next >= 0 ? rest.slice(0, next) : rest).trim();
  };
  const identity = grab('## 身份核心');
  const rules = grab('## 规则');
  if (!identity && !rules) return null;
  return { identity, rules };
}

/**
 * 扫一个目录。目录不存在 → `dirMissing: true`（合法），不抛。
 * @param {string} [dir]
 * @returns {{dirMissing:boolean, cards:{post_id:string, ok:boolean, reason?:string, skills:string[], file:string}[]}}
 */
export function scanPostsDir(dir = postsDir()) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (e?.code === 'ENOENT') return { dirMissing: true, cards: [] };
    throw e;
  }

  const cards = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.md') || name.startsWith('_')) continue;   // 跳过 _template.md
    const path = join(dir, name);
    let isFile = false;
    try { isFile = statSync(path).isFile(); } catch { isFile = false; }
    if (!isFile) continue;

    const fallbackId = name.replace(/\.md$/, '');
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      cards.push({ post_id: fallbackId, ok: false, reason: `读不了：${e?.code ?? e?.message ?? e}`, skills: [], file: name });
      continue;
    }
    const parsed = parseCard(text);
    cards.push({
      post_id: parsed.id ?? fallbackId,
      ok: parsed.ok,
      reason: parsed.reason,
      skills: parsed.skills ?? [],
      body: parsed.body ?? null,
      file: name,
    });
  }
  return { dirMissing: false, cards };
}

/** 写一个 b_evolve 标量（REAL）。 */
function mark(db, key, value, now) {
  db.prepare(`
    INSERT INTO b_evolve(key, value, alpha, beta, updated_at) VALUES(?,?,1,1,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, now);
}

/**
 * 一张卡的**身份部分**（身份核心 + 规则），供派活时带进首条消息。
 *
 * 只在扫描时调用（有文件 IO），所以结果落进 `b_evolve` 而不是每次派活再读文件——
 * `delegateIntent` 是工具调用路径，那里不该有同步文件 IO。
 *
 * 编码：`b_evolve` 的 value 是 REAL。中文塞不进 REAL，所以走**字符码 JSON**
 * （`JSON.stringify(Array.from(str))` → `[25105,26159,…]`，纯数字，可逆、无精度损失）。
 * 这不是为了让 `b_evolve` 兼任文本表，只是"派生投影存在它已经住得下的地方"。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{post_id:string, ok:boolean, body?:{identity:string, rules:string}|null, file?:string}[]} cards
 * @param {number} now
 * @returns {number} 写入的条数
 */
export function savePostBodies(db, cards, now = Date.now()) {
  const upsert = db.prepare(`
    INSERT INTO b_evolve(key, value, alpha, beta, updated_at) VALUES(?,?,1,1,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  let n = 0;
  const rows = [];
  for (const c of cards) {
    if (!c.ok) continue;
    // **投影里带 post_id**：一个键装全部卡，读的时候只能靠它认人
    rows.push(JSON.stringify({
      post_id: c.post_id, body: c.body ?? null, file: c.file ?? null,
      skills: Array.isArray(c.skills) ? c.skills : [],
    }));
    n += 1;
  }
  // **一个键装全部卡**：整表重写 ⇒ 卡被删 / 变坏时投影自然跟着消失，
  // 不会留下"某张卡的旧身份还挂在库里，下次派活把它带进新任务"的孤儿键。
  upsert.run(POST_BODIES_KEY, packText(JSON.stringify({ v: 1, cards: rows })), now);
  return n;
}

/** 全部卡的投影共用的键。 */
const POST_BODIES_KEY = 'post.bodies';

/** 文本 → `b_evolve.value`（REAL）能装下的数字串；`unpackText` 是它唯一的逆。 */
function packText(text) {
  // b_evolve.value 是 REAL：**顶层必须是数字数组**（`JSON.stringify('abc')` 会给字符串，读不回来）
  return JSON.stringify(Array.from(String(text), (ch) => ch.codePointAt(0)));
}

/**
 * @param {unknown} value `b_evolve.value`
 * @returns {string} 解不出来就是空串（调用方据此**不冒充有卡**）
 *
 * ⚠ `b_evolve.value` 的类型是 REAL：SQLite 读回来的可能是**字符串**（`node:sqlite` 的绑定里
 * 常见 `'["{","\\"",…]'`），所以先接受字符串、再兜底当数组——两种形状都要能吃。
 */
function unpackText(value) {
  let arr;
  try {
    arr = typeof value === 'string' ? JSON.parse(value) : value;
  } catch { return ''; }
  if (!Array.isArray(arr) || arr.some((x) => !Number.isFinite(Number(x)))) return '';
  // **顶层元素就是字符码**（`{"v":1,"n":文件数,"codes":[…]}` 包在外层，见 savePostBodies）
  let out = '';
  for (let i = 0; i < arr.length; i += 4096) {
    out += String.fromCodePoint(...arr.slice(i, i + 4096).map(Number));
  }
  return out;
}

/**
 * 读一张卡的**身份部分**（派活时用；只读库，零文件 IO）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} postId
 * @returns {{identity:string, rules:string}|null}
 */
export function loadPostBody(db, postId) {
  const row = db.prepare('SELECT value FROM b_evolve WHERE key = ?').get(POST_BODIES_KEY);
  if (!row) return null;
  const raw = unpackText(row.value);
  if (!raw) return null;
  try {
    const pack = JSON.parse(raw);
    if (!pack || pack.v !== 1 || !Array.isArray(pack.cards)) return null;
    for (const s of pack.cards) {
      const one = JSON.parse(s);
      if (one?.post_id === postId) return one.body ?? null;
    }
    return null;
  } catch { return null; }
}

/**
 * 读一张卡投影的技能 id 清单（派活首条消息提示用；只读库，零文件 IO）。
 * 老投影没有 skills 字段时返回 []；没有这张卡的投影返回 null（不冒充有清单）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} postId
 * @returns {string[]|null}
 */
export function loadPostSkills(db, postId) {
  const row = db.prepare('SELECT value FROM b_evolve WHERE key = ?').get(POST_BODIES_KEY);
  if (!row) return null;
  const raw = unpackText(row.value);
  if (!raw) return null;
  try {
    const pack = JSON.parse(raw);
    if (!pack || pack.v !== 1 || !Array.isArray(pack.cards)) return null;
    for (const s of pack.cards) {
      const one = JSON.parse(s);
      if (one?.post_id === postId) {
        return Array.isArray(one.skills) ? one.skills.map((x) => String(x)).filter(Boolean) : [];
      }
    }
    return null;
  } catch { return null; }
}

/**
 * 扫目录 → 落 `b_posts`（投影）+ 给已有席位重写技能引用 + 解析技能存在性。
 *
 * **这个函数是异步的（要探 `ctx.skills`），所以只能在启动、`skills/change` 与 `org reindex` 工具路径调用**，
 * 绝不能在装配期调（装配是同步、零 await 的硬约束）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{dir?:string, skills?:{get?:(n:string)=>Promise<any>}}} [opts]
 * @returns {Promise<{dirMissing:boolean, total:number, ok:number, invalid:number, seats:number, resolved:number, unresolved:number}>}
 */
export async function indexPosts(db, opts = {}) {
  const dir = opts.dir ?? postsDir();
  const now = Date.now();
  const { dirMissing, cards } = scanPostsDir(dir);

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM b_posts');
    const ins = db.prepare('INSERT OR REPLACE INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES(?,?,?,?,?)');
    for (const c of cards) {
      ins.run(c.post_id, c.ok ? 'ok' : 'invalid', c.reason ?? null, JSON.stringify(c.skills ?? []), now);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  mark(db, 'posts.scanned', now, now);
  mark(db, 'posts.dir_missing', dirMissing ? 1 : 0, now);
  // 卡的**身份部分**投影进 b_evolve：派活时要把"你是谁、你的规矩"带进首条消息
  // （子代理读不到岗位卡）。目录不存在时清空——没有卡就没有身份，不冒充。
  savePostBodies(db, dirMissing ? [] : cards, now);

  // 自愈 + 权威重算：扫描成功时 `b_posts` 才可信，此刻从 b_items × b_posts **全量重算**，
  // 不是"只删行"——重扫后同一 scope 的真实条数可能变了（增删过），累加值不再可信。
  // 低频道（扫描时），不在装配期。
  const healed = dirMissing ? 0 : rebuildOrphans(db);

  // 席位 → 技能引用：席位引用的岗位卡若存在，就用卡里的 skills 重写它的引用表
  const byId = new Map(cards.map((c) => [c.post_id, c]));
  const seats = db.prepare("SELECT seat_id, post_id FROM b_seats WHERE state = 'active'").all();

  let resolved = 0;
  let unresolved = 0;
  const canAsk = Boolean(opts.skills && typeof opts.skills.get === 'function');
  const overridesBySeat = allSeatSkillOverrides(db);

  for (const s of seats) {
    const card = byId.get(s.post_id);
    if (!card || !card.ok) { setSkillRefs(db, s.seat_id, [], 0); continue; }   // 卡缺失/坏了：清空，理由由 b_posts 表达
    // 岗位卡技能是默认清单；席位级覆盖（追加/停用）只影响该席位。
    const effective = applySeatSkillOverrides(card.skills, overridesBySeat.get(s.seat_id) ?? []);
    const refs = [];
    for (const name of effective) {
      let hit;
      if (canAsk) {
        try { hit = await opts.skills.get(name); } catch { hit = undefined; }
      }
      const okSkill = Boolean(hit);
      if (okSkill) resolved++; else unresolved++;
      refs.push({ name, resolved: okSkill });
    }
    // **技能引用只有一处写入实现**：setSkillRefs（工具面开席位也走它，别在这里另写 SQL）
    setSkillRefs(db, s.seat_id, refs, canAsk ? now : 0);
  }

  return {
    dirMissing,
    total: cards.length,
    ok: cards.filter((c) => c.ok).length,
    invalid: cards.filter((c) => !c.ok).length,
    seats: seats.length,
    resolved,
    unresolved,
    healedOrphans: healed,
  };
}
