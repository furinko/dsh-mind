import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write, consolidate } from '../src/memory.js';
import { findMergeCandidates, runMaintain } from '../src/maintain.js';

const base = (over = {}) => ({
  kind: 'decision',
  sourceType: 'verified',
  evidence: '讨论记录',
  ifWrong: '我会重新评估物理方案',
  supports: [],
  scope: 'project:gameX',
  ...over,
});

test('归纳候选：同 scope/kind 下三条相近标题才成组', () => {
  const db = openIndex(':memory:');
  for (const t of ['物理用自研引擎', '物理用自研物理', '物理用自研方案']) write(db, base({ title: t }));
  const c = findMergeCandidates(db);
  assert.equal(c.length, 1);
  assert.equal(c[0].size, 3);
  db.close();
});

test('归纳候选：只有两条不报（下限是 3）', () => {
  const db = openIndex(':memory:');
  for (const t of ['物理用自研引擎', '物理用自研方案']) write(db, base({ title: t }));
  assert.equal(findMergeCandidates(db).length, 0);
  db.close();
});

test('归纳候选：已经由证据归纳出来的条目不再参与', () => {
  const db = openIndex(':memory:');
  const ids = ['物理用自研引擎', '物理用自研物理', '物理用自研方案'].map((title) =>
    write(db, base({ title })).id);
  consolidate(db, {
    ids,
    kind: 'decision',
    title: 'gameX 物理用自研',
    body: '三次讨论收敛',
    sourceType: 'verified',
    evidence: '三次讨论归纳',
    ifWrong: '我会重开选型',
    supports: [],
  });
  assert.equal(findMergeCandidates(db).length, 0, 'derived_from 非空的不该再被归纳');
  db.close();
});

test('归纳：新条 1 条 active、旧条全部 superseded、各有一条 supersedes 边', () => {
  const db = openIndex(':memory:');
  const ids = ['物理用自研引擎', '物理用自研物理', '物理用自研方案'].map((title) =>
    write(db, base({ title })).id);

  const r = consolidate(db, {
    ids,
    kind: 'decision',
    title: 'gameX 物理用自研',
    body: '三次讨论收敛',
    sourceType: 'verified',
    evidence: '三次讨论归纳',
    ifWrong: '我会重开选型',
    supports: [],
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.superseded, ids);

  const states = db.prepare(
    `SELECT state FROM b_items WHERE id IN (${ids.map(() => '?').join(',')})`,
  ).all(...ids).map((x) => x.state);
  assert.deepEqual(states, ['superseded', 'superseded', 'superseded']);

  const fresh = db.prepare('SELECT state, derived_from FROM b_items WHERE id = ?').get(r.id);
  assert.equal(fresh.state, 'active');
  assert.deepEqual(JSON.parse(fresh.derived_from), ids);

  const edges = db.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE kind = 'supersedes' AND to_id = ?").get(r.id);
  assert.equal(edges.n, 3);
  db.close();
});

test('体检报告里带上归纳候选数', () => {
  const db = openIndex(':memory:');
  for (const t of ['物理用自研引擎', '物理用自研物理', '物理用自研方案']) write(db, base({ title: t }));
  const r = runMaintain(db);
  assert.equal(r.summary.candidates, 1);
  assert.equal(r.candidates[0].size, 3);
  db.close();
});
