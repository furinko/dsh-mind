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
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rebuildOrphans } from './db.js';
import { setSkillRefs } from './org.js';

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
  return { ok: true, id, skills };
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
 * 扫目录 → 落 `b_posts`（投影）+ 给已有席位重写技能引用 + 解析技能存在性。
 *
 * **这个函数是异步的（要探 `ctx.skills`），所以只能在启动与 `skills/change` 之后调用**，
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

  for (const s of seats) {
    const card = byId.get(s.post_id);
    if (!card || !card.ok) { setSkillRefs(db, s.seat_id, [], 0); continue; }   // 卡缺失/坏了：清空，理由由 b_posts 表达
    const refs = [];
    for (const name of card.skills) {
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
