import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write, setState } from '../src/memory.js';
import { runMaintain, summarize } from '../src/maintain.js';

const DAY = 86_400_000;
const base = (over = {}) => ({
  kind: 'fact',
  sourceType: 'verified',
  evidence: '实测',
  ifWrong: '我会算错',
  supports: [],
  scope: 'project:gameX',
  ...over,
});

test('冲突超期：disputed 超过 7 天才报', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  const a = write(db, base({ title: '渲染管线用 URP' }));
  setState(db, a.id, 'disputed');
  db.prepare('UPDATE b_items SET updated_at = ? WHERE id = ?').run(now - 10 * DAY, a.id);

  const fresh = write(db, base({ title: '物理用自研' }));
  setState(db, fresh.id, 'disputed');

  const r = runMaintain(db, { now });
  assert.equal(r.summary.disputed, 1);
  assert.equal(r.disputed[0].id, a.id);
  db.close();
});

test('长期零命中：90 天没被召回才报（近期创建的不算）', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  const old = write(db, base({ title: '旧条目' }));
  db.prepare('UPDATE b_items SET created_at = ? WHERE id = ?').run(now - 120 * DAY, old.id);
  write(db, base({ title: '新条目' }));

  const r = runMaintain(db, { now });
  assert.equal(r.summary.cold, 1);
  assert.equal(r.cold[0].id, old.id);
  db.close();
});

test('工具过期：tool_verify_at 已过的才报', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  const t = write(db, base({
    kind: 'tool', title: '用 pnpm 装依赖', toolVersion: '9', toolVerifyAt: now - DAY,
  }));
  write(db, base({ kind: 'tool', title: '用 npm 装依赖', toolVersion: '10', toolVerifyAt: now + DAY }));

  const r = runMaintain(db, { now });
  assert.equal(r.summary.tools, 1);
  assert.equal(r.tools[0].id, t.id);
  db.close();
});

test('体检只报告：跑完状态一个都不改', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ title: '一条冲突条目' }));
  setState(db, a.id, 'disputed');
  db.prepare('UPDATE b_items SET updated_at = ? WHERE id = ?').run(Date.now() - 30 * DAY, a.id);

  runMaintain(db);
  const row = db.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id);
  assert.equal(row.state, 'disputed', '体检不许自动裁决');
  db.close();
});

test('摘要：无待处理项时给一句人话', () => {
  const db = openIndex(':memory:');
  assert.equal(summarize(runMaintain(db)), '巩固体检：无待处理项');
  db.close();
});
