import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCard, scanPostsDir, indexPosts, postsDir, createPostCard, formatPostCard } from '../src/posts.js';
import { openIndex, reset, truncate } from '../src/db.js';
import { createTempDir } from './helpers/temp-dir.js';

const card = ({ id = 'art-lead', skills = ['art-pipeline'] } = {}) => [
  '---', `id: ${id}`, 'name: 美术负责人', 'version: 1', '---', '',
  '# 美术负责人', '',
  '## 身份核心', '', '我是美术负责人。', '',
  '## 规则', '', '- 提交前跑测试。', '',
  '## 技能', '', '```yaml', 'skills:',  ...skills.map((s) => `  - ${s}`), '```', '',
].join('\n');

const tmp = () => createTempDir('mind-posts-');

test('parseCard：模板格式能解析出 id 与 skills', () => {
  const r = parseCard(card());
  assert.equal(r.ok, true);
  assert.equal(r.id, 'art-lead');
  assert.deepEqual(r.skills, ['art-pipeline']);
});

test('parseCard：模板本体（_template.md）解析不出 id → 明确报原因，不猜', () => {
  const r = parseCard([
    '---', 'id: <kebab-case，进事件后不可改>', '---', '',
    '## 身份核心', '', '## 规则', '', '## 技能', '', '```yaml', 'skills:', '```', '', '## 经验', '',
  ].join('\n'));
  assert.equal(r.ok, false);
  assert.match(r.reason, /kebab-case|缺/);
});

test('parseCard：缺段 / 缺 front matter / 缺 yaml 块都如实报原因', () => {
  const noFm = parseCard('# 没有 front matter\n');
  assert.equal(noFm.ok, false);
  assert.match(noFm.reason, /front matter/);

  const noSection = parseCard(card().replace('## 规则', '## 别的'));   // 「规则」仍是必需段
  assert.equal(noSection.ok, false);
  assert.match(noSection.reason, /缺段落/);

  const noYaml = parseCard(card().replace('```yaml\nskills:\n  - art-pipeline\n```', '（没写）'));
  assert.equal(noYaml.ok, false);
  assert.match(noYaml.reason, /yaml/);
});

test('scanPostsDir：目录不存在是合法状态，不抛', () => {
  const missing = join(tmp(), 'not-created');
  assert.deepEqual(scanPostsDir(missing), { dirMissing: true, cards: [] });
});

test('scanPostsDir：跳过 _template.md，坏卡留 invalid + 理由（不当成没这个岗位）', () => {
  const dir = tmp();
  writeFileSync(join(dir, '_template.md'), card({ id: 'x' }), 'utf8');
  writeFileSync(join(dir, 'good.md'), card({ id: 'art-lead' }), 'utf8');
  writeFileSync(join(dir, 'broken.md'), '这不是一张卡\n', 'utf8');

  const { dirMissing, cards } = scanPostsDir(dir);
  assert.equal(dirMissing, false);
  assert.deepEqual(cards.map((c) => c.post_id).sort(), ['art-lead', 'broken'], '_template 被跳过');
  const broken = cards.find((c) => c.post_id === 'broken');
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /front matter/);
});

test('indexPosts：落 b_posts + 标记扫描状态 + 按席位写技能引用', async () => {
  const dir = tmp();
  const db = openIndex(':memory:');
  try {
    writeFileSync(join(dir, 'art.md'), card({ id: 'art-lead', skills: ['art-pipeline', 'nope'] }), 'utf8');
    const now = Date.now();
    db.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('art', 'art-lead', 'gameX', '[]', now, now);

    const skills = { get: async (n) => (n === 'art-pipeline' ? { name: n } : undefined) };
    const r = await indexPosts(db, { dir, skills });

    assert.equal(r.total, 1);
    assert.equal(r.ok, 1);
    assert.equal(r.resolved, 1);
    assert.equal(r.unresolved, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_posts').get().n, 1);
    const refs = db.prepare("SELECT name, resolved FROM b_skill_refs WHERE seat_id='art' ORDER BY name").all();
    assert.deepEqual(refs.map((x) => [x.name, x.resolved]), [['art-pipeline', 1], ['nope', 0]]);
    assert.ok(db.prepare("SELECT 1 AS x FROM b_evolve WHERE key='posts.scanned'").get(), '要留扫描标记');
  } finally {
    db.close();
  }
});

test('postsDir：默认值指向 mind-data/posts，可用 MIND_POSTS_DIR 覆盖', () => {
  const prev = process.env.MIND_POSTS_DIR;
  try {
    assert.match(postsDir(), /mind-data[\\/]posts$/);
    process.env.MIND_POSTS_DIR = 'X:/tmp/posts';
    assert.equal(postsDir(), 'X:/tmp/posts');
  } finally {
    if (prev === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prev;
  }
});

test('parseCard：缺技能段 → 理由点名缺哪一段，不笼统失败', () => {
  const noSkills = parseCard(card().replace('## 技能', '## 别的东西'));
  assert.equal(noSkills.ok, false);
  assert.match(noSkills.reason, /缺段落：skills/);
});

test('parseCard：技能段边界遇到额外 `## ` 段落时不会被误吞', () => {
  const withExtra = parseCard(`${card()}\n## 备注\n\n- 一段与解析无关的说明\n`);
  assert.equal(withExtra.ok, true);
  assert.deepEqual(withExtra.skills, ['art-pipeline']);
});

test('parseCard：三段卡与四段卡解析出同一份 skills（经验段不影响结果）', () => {
  const three = parseCard(card({ skills: ['a', 'b'] }));
  const four = parseCard(`${card({ skills: ['a', 'b'] })}\n## 经验\n\n\`\`\`yaml\nexperience: {}\n\`\`\`\n`);
  assert.deepEqual(three.skills, four.skills);
  assert.deepEqual(three.skills, ['a', 'b']);
});

test('indexPosts：坏卡不给它写技能引用（引用只来自解析成功的卡）', async () => {
  const dir = tmp();
  const db = openIndex(':memory:');
  try {
    writeFileSync(join(dir, 'broken.md'), '不是卡\n', 'utf8');
    const now = Date.now();
    db.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('s1', 'broken', 'gameX', '[]', now, now);

    const r = await indexPosts(db, { dir, skills: { get: async () => ({ name: 'x' }) } });
    assert.equal(r.invalid, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_skill_refs').get().n, 0, '坏卡不该产生引用');
  } finally {
    db.close();
  }
});

test('createPostCard：按模板写卡、立即重扫落库并写技能引用；同名/同 id 拒绝覆盖', async () => {
  const dir = tmp();
  const db = openIndex(':memory:');
  try {
    const now = Date.now();
    db.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
      VALUES (?,?,?,?, 'active', ?, ?)`).run('rel', 'release-eng', 'gameX', '[]', now, now);
    const skills = { get: async (n) => (n === 'release-skill' ? { name: n } : undefined) };
    const created = await createPostCard(db, {
      post_id: 'release-eng', name: '发布工程',
      identity: '我是发布工程。我的专业价值：把可发布的变更安全送上生产。我不做产品取舍、不绕过测试门禁。',
      rules: ['发布前跑 npm test，红了不许提交。', '回滚步骤没写出来不许发布。'],
      skills: ['release-skill', 'missing-skill'],
    }, { dir, skills });
    assert.equal(created.ok, true, created.reason);
    assert.equal(created.post_id, 'release-eng');
    assert.equal(created.file, join(dir, 'release-eng.md'));
    const text = readFileSync(created.file, 'utf8');
    const parsed = parseCard(text);
    assert.equal(parsed.ok, true, parsed.reason);
    assert.equal(parsed.id, 'release-eng');
    assert.deepEqual(parsed.skills, ['release-skill', 'missing-skill']);
    assert.match(text, /## 身份核心/);
    assert.match(text, /- 发布前跑 npm test/);
    const row = db.prepare("SELECT status, skills FROM b_posts WHERE post_id = 'release-eng'").get();
    assert.equal(row.status, 'ok');
    assert.deepEqual(JSON.parse(row.skills), ['release-skill', 'missing-skill']);
    assert.equal(created.indexed.total, 1);
    assert.equal(created.indexed.invalid, 0);
    assert.equal(created.indexed.resolved, 1);
    assert.equal(created.indexed.unresolved, 1);
    const refs = db.prepare("SELECT name, resolved FROM b_skill_refs WHERE seat_id = 'rel' ORDER BY name").all();
    assert.deepEqual(refs.map((x) => [x.name, x.resolved]), [['missing-skill', 0], ['release-skill', 1]]);

    // 同名再次创建：拒绝覆盖，原文件逐字不变。
    const again = await createPostCard(db, {
      post_id: 'release-eng', name: '另一个发布', identity: '我是别的岗位。', rules: ['- 别的规则'],
    }, { dir, skills });
    assert.equal(again.ok, false);
    assert.match(again.reason, /已存在.*拒绝覆盖/);
    assert.equal(readFileSync(created.file, 'utf8'), text, '已有卡文件不得被改写');
  } finally {
    db.close();
  }
});

test('createPostCard：用别的文件名占用同 id 也判重；坏输入可读拒绝且不落盘', async () => {
  const dir = tmp();
  const db = openIndex(':memory:');
  try {
    writeFileSync(join(dir, 'alias.md'), card({ id: 'taken-role', skills: [] }), 'utf8');
    const dup = await createPostCard(db, {
      post_id: 'taken-role', name: '重复岗位', identity: '我是重复岗位。', rules: ['- 任意规则'],
    }, { dir });
    assert.equal(dup.ok, false);
    assert.match(dup.reason, /已存在（alias\.md）/);
    assert.equal(scanPostsDir(dir).cards.length, 1, '不得写出第二张同 id 卡');

    const before = scanPostsDir(dir).cards.length;
    const cases = [
      [{ post_id: 'Bad_ID', name: '岗位', identity: '我是岗位。', rules: ['- 规则'] }, /kebab-case/],
      [{ post_id: 'ok-id', name: '', identity: '我是岗位。', rules: ['- 规则'] }, /需要 name/],
      [{ post_id: 'ok-id', name: '岗位', identity: '', rules: ['- 规则'] }, /需要 identity/],
      [{ post_id: 'ok-id', name: '岗位', identity: '我是岗位。', rules: [] }, /需要 rules/],
      [{ post_id: 'ok-id', name: '岗位', identity: '我是岗位。', rules: ['- 规则'], skills: 'not-array' }, /skills 必须/],
      [{ post_id: 'ok-id', name: '岗位', identity: '我是岗位。', rules: ['- 规则'], skills: ['bad skill'] }, /技能 id 不合法/],
    ];
    for (const [input, pattern] of cases) {
      const r = await createPostCard(db, input, { dir });
      assert.equal(r.ok, false, JSON.stringify(input));
      assert.match(r.reason, pattern);
    }
    assert.equal(scanPostsDir(dir).cards.length, before, '被拒的输入不得产生文件');
  } finally {
    db.close();
  }
});

test('formatPostCard：规则用字符串或数组、技能为空都能生成可解析卡', () => {
  const text = formatPostCard({
    id: 'qa-eng', name: '质量工程', identity: '我是质量工程。', rules: '提交前跑 npm test。', skills: [],
  });
  const parsed = parseCard(text);
  assert.equal(parsed.ok, true, parsed.reason);
  assert.equal(parsed.id, 'qa-eng');
  assert.deepEqual(parsed.skills, []);
  assert.match(text, /提交前跑 npm test。/);
});

test('生产入口 apply 返回的 refreshPosts 串行执行：并发触发不重叠跑技能核验', async () => {
  const { apply } = await import('../src/index.js');
  const dir = createTempDir('mind-posts-serial-');
  writeFileSync(join(dir, 'art-lead.md'), card({ id: 'art-lead', skills: ['art-skill'] }));
  const dbFile = join(dir, 'idx.db');
  const seed = openIndex(dbFile);
  const now = Date.now();
  seed.prepare(`INSERT INTO b_seats(seat_id, post_id, project_id, roles, state, created_at, updated_at)
    VALUES ('seat-s', 'art-lead', 'gameX', '[]', 'active', ?, ?)`).run(now, now);
  seed.close();

  let active = 0, maxActive = 0;
  const logs = [];
  const skills = {
    get: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return { name: 'art-skill' };
    },
  };
  const tools = new Map();
  const prevDb = process.env.MIND_INDEX_DB;
  const prevPosts = process.env.MIND_POSTS_DIR;
  process.env.MIND_INDEX_DB = dbFile;
  process.env.MIND_POSTS_DIR = dir;
  const effects = [];
  const ctx = {
    get: (name) => (name === 'skills' ? skills : name === 'systemPrompt' ? { section() { return () => {}; } } : undefined),
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on() { return () => {}; },
    effect(fn) { const d = fn(); effects.push(d); return d; },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  try {
    const refreshPosts = apply(ctx);
    await Promise.all([refreshPosts(), refreshPosts(), refreshPosts()]);
    const scannedLogs = logs.filter((m) => typeof m === 'string' && m.startsWith('[mind] 岗位卡 1 张'));
    assert.ok(scannedLogs.length >= 4, `启动 + 三次显式调用共至少 4 次扫描日志，实得 ${scannedLogs.length}`);
    assert.equal(maxActive, 1, '技能核验绝不重叠并发（maxActive 必须等于 1）');
  } finally {
    for (const dispose of [...effects].reverse()) {
      try { await dispose?.(); } catch { /* 清理 */ }
    }
    if (prevDb === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = prevDb;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
  }
});
