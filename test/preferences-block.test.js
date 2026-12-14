import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { sessionBlock } from '../src/org.js';

const base = (over = {}) => ({
  kind: 'preference',
  sourceType: 'user-stated',
  evidence: '用户明确说过',
  ifWrong: '我会按默认风格回答',
  supports: [],
  ...over,
});

test('偏好段：org 级偏好直接进目录块，不等召回', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '回答先给结论再给理由', scope: 'org' }));
  const block = sessionBlock(db, { isRoot: true });
  assert.match(block, /## 你的偏好/);
  assert.match(block, /回答先给结论再给理由/);
  db.close();
});

test('偏好段：当前项目的偏好进来，别的项目的偏好不进来', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '本项目用 pnpm', scope: 'project:gameX' }));
  write(db, base({ title: '那个项目用 npm', scope: 'project:other' }));
  const block = sessionBlock(db, { isRoot: true, projectHint: 'gameX' });
  assert.match(block, /本项目用 pnpm/);
  assert.doesNotMatch(block, /那个项目用 npm/);
  db.close();
});

test('偏好段：没有偏好时不出现空标题', () => {
  const db = openIndex(':memory:');
  const block = sessionBlock(db, { isRoot: true });
  assert.doesNotMatch(block, /## 你的偏好/);
  db.close();
});

test('偏好段：已取代的偏好不再出现', () => {
  const db = openIndex(':memory:');
  const p = write(db, base({ title: '旧偏好：用 JSON 存档', scope: 'org' }));
  db.prepare("UPDATE b_items SET state = 'superseded' WHERE id = ?").run(p.id);
  const block = sessionBlock(db, { isRoot: true });
  assert.doesNotMatch(block, /旧偏好：用 JSON 存档/);
  db.close();
});
