import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { skillCandidates, draftSkill, listDrafts, exportDraft } from '../src/skill-mine.js';

const base = (over = {}) => ({
  kind: 'lesson', sourceType: 'verified', evidence: '实测两次',
  ifWrong: '我会再踩一次', supports: [], scope: 'org',
  title: '用 pnpm 装依赖前先看锁文件', body: '锁文件与 package.json 不一致时会装错版本，先跑 pnpm install --frozen-lockfile',
  ...over,
});

test('候选：只有 lesson/method 且证据足够长才进', () => {
  const db = openIndex(':memory:');
  write(db, base({}));
  write(db, base({ kind: 'fact', title: '一个事实', body: '这句是事实不是方法，虽然也够长但类型不对' }));
  const list = skillCandidates(db);
  assert.equal(list.length, 1);
  assert.match(list[0].title, /pnpm/);
  db.close();
});

test('草稿：带 frontmatter、步骤与出处；事实类型被拒', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({}));
  const r = draftSkill(db, { itemId: a.id });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.name, /^mind-lesson-/);

  const row = db.prepare('SELECT content, status FROM b_skill_drafts WHERE id = ?').get(r.id);
  assert.equal(row.status, 'draft');
  assert.match(row.content, /^---\nname: mind-lesson-/);
  assert.match(row.content, /## 怎么做/);
  assert.match(row.content, /## 出处/);
  assert.match(row.content, new RegExp(a.id));

  const f = write(db, base({ kind: 'fact', title: '某事实' }));
  assert.equal(draftSkill(db, { itemId: f.id }).ok, false);
  db.close();
});

test('草稿：缺反事实的老条目不许沉淀', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({}));
  db.prepare('UPDATE b_items SET if_wrong = NULL WHERE id = ?').run(a.id);
  const r = draftSkill(db, { itemId: a.id });
  assert.equal(r.ok, false);
  assert.match(r.reason, /反事实/);
  db.close();
});

test('导出：写到 DSH_HOME/skills/<name>/SKILL.md，已存在则拒绝', () => {
  const home = mkdtempSync(join(tmpdir(), 'mind-home-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const db = openIndex(':memory:');
    const a = write(db, base({ steps: ['先看锁文件', '再跑 frozen-lockfile'], precondition: '装依赖之前' }));
    const d = draftSkill(db, { itemId: a.id });
    const r = exportDraft(db, { id: d.id });
    assert.equal(r.ok, true, r.reason);
    const text = readFileSync(r.file, 'utf8');
    assert.match(text, /## 怎么做/);

    const again = exportDraft(db, { id: d.id });
    assert.equal(again.ok, false, '不许静默覆盖');
    assert.equal(exportDraft(db, { id: d.id, force: true }).ok, true);
    db.close();
  } finally {
    process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('草稿列表：导出后状态转 accepted', () => {
  const home = mkdtempSync(join(tmpdir(), 'mind-home2-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const db = openIndex(':memory:');
    const d = draftSkill(db, { itemId: write(db, base({ steps: ['先看锁文件'], precondition: '装依赖之前' })).id });
    assert.equal(listDrafts(db, { status: 'draft' }).length, 1);
    exportDraft(db, { id: d.id });
    assert.equal(listDrafts(db, { status: 'draft' }).length, 0);
    assert.equal(listDrafts(db, { status: 'accepted' }).length, 1);
    db.close();
  } finally {
    process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('薄草稿：没有步骤/前提要标 thin，且默认不许导出', () => {
  const home = mkdtempSync(join(tmpdir(), 'mind-home3-'));
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const db = openIndex(':memory:');
    // 只有正文、没有 steps / precondition
    const a = write(db, base({ title: '一个没有步骤的经验', body: '只记了结论，没有可照做的步骤，够长但不成流程' }));
    const d = draftSkill(db, { itemId: a.id });
    assert.equal(d.quality, 'thin');

    const blocked = exportDraft(db, { id: d.id });
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /薄草稿/);
    assert.equal(exportDraft(db, { id: d.id, force: true }).ok, true);
    db.close();
  } finally {
    process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

test('有步骤的草稿 quality=ok', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ steps: ['先看锁文件', '再跑 frozen-lockfile'], precondition: '装依赖之前' }));
  const d = draftSkill(db, { itemId: a.id });
  assert.equal(d.quality, 'ok');
  db.close();
});
