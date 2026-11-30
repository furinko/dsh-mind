import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCard, scanPostsDir, indexPosts, postsDir } from '../src/posts.js';
import { openIndex, reset, truncate } from '../src/db.js';

const card = ({ id = 'art-lead', skills = ['art-pipeline'] } = {}) => [
  '---', `id: ${id}`, 'name: 美术负责人', 'version: 1', '---', '',
  '# 美术负责人', '',
  '## 身份核心', '', '我是美术负责人。', '',
  '## 规则', '', '- 提交前跑测试。', '',
  '## 技能', '', '```yaml', 'skills:',  ...skills.map((s) => `  - ${s}`), '```', '',
].join('\n');

const tmp = () => mkdtempSync(join(tmpdir(), 'mind-posts-'));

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
  try {
    writeFileSync(join(dir, '_template.md'), card({ id: 'x' }), 'utf8');
    writeFileSync(join(dir, 'good.md'), card({ id: 'art-lead' }), 'utf8');
    writeFileSync(join(dir, 'broken.md'), '这不是一张卡\n', 'utf8');

    const { dirMissing, cards } = scanPostsDir(dir);
    assert.equal(dirMissing, false);
    assert.deepEqual(cards.map((c) => c.post_id).sort(), ['art-lead', 'broken'], '_template 被跳过');
    const broken = cards.find((c) => c.post_id === 'broken');
    assert.equal(broken.ok, false);
    assert.match(broken.reason, /front matter/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});
