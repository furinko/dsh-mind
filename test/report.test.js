import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { writeDoc } from '../src/docs.js';
import { nodeReport, pendingDecisions } from '../src/report.js';

const base = (over = {}) => ({
  kind: 'decision', sourceType: 'verified', evidence: '评审',
  ifWrong: '会按错的口径做', supports: [], scope: 'project:gameX', ...over,
});

function seed(db) {
  db.prepare(`
    INSERT INTO b_projects (project_id, goal, owner_seat_id, state, created_at)
    VALUES ('gameX', '做完第一章', 'art-p1', 'active', ?)
  `).run(Date.now());
}

function intent(db, id, title, state, extra = {}) {
  db.prepare(`
    INSERT INTO b_intents (id, title, criteria, state, artifacts, created_at, project_id, blocked_reason)
    VALUES (?,?, '[]', ?, '[]', ?, 'gameX', ?)
  `).run(id, title, state, Date.now(), extra.blocked_reason ?? null);
}

test('节点汇报：方案定稿列决策与文档', () => {
  const db = openIndex(':memory:');
  seed(db);
  write(db, base({ title: '物理用自研' }));
  write(db, base({ title: '存档用 protobuf' }));
  writeDoc(db, { title: '物理方案', body: '正文', scope: 'project:gameX' });

  const r = nodeReport(db, { projectId: 'gameX', node: 'design' });
  assert.equal(r.ok, true);
  assert.match(r.markdown, /方案定稿 · gameX/);
  assert.match(r.markdown, /2 条决策/);
  assert.match(r.markdown, /物理用自研/);
  assert.equal(r.facts.docs, 1);
  db.close();
});

test('节点汇报：交卷列待验收任务', () => {
  const db = openIndex(':memory:');
  seed(db);
  intent(db, 't1', '实现存档模块', 'submitted');
  const r = nodeReport(db, { projectId: 'gameX', node: 'submitted' });
  assert.match(r.markdown, /待验收 1 个任务/);
  assert.match(r.markdown, /实现存档模块/);
  db.close();
});

test('节点汇报：阻塞写明原因', () => {
  const db = openIndex(':memory:');
  seed(db);
  intent(db, 't1', '接支付', 'blocked', { blocked_reason: '缺测试账号' });
  const r = nodeReport(db, { projectId: 'gameX', node: 'blocked' });
  assert.match(r.markdown, /缺测试账号/);
  assert.equal(r.facts.intents.blocked, 1);
  db.close();
});

test('节点汇报：结项给累计读数', () => {
  const db = openIndex(':memory:');
  seed(db);
  write(db, base({ title: '一条决定' }));
  intent(db, 't1', '做完的任务', 'accepted');
  const r = nodeReport(db, { projectId: 'gameX', node: 'closed' });
  assert.match(r.markdown, /累计 1 条记忆/);
  db.close();
});

test('节点汇报：不存在的项目/非法节点要响亮拒绝', () => {
  const db = openIndex(':memory:');
  assert.equal(nodeReport(db, { projectId: 'nope', node: 'design' }).ok, false);
  seed(db);
  assert.equal(nodeReport(db, { projectId: 'gameX', node: 'whatever' }).ok, false);
  db.close();
});

test('需要拍板：争议条目与阻塞任务都列出来', () => {
  const db = openIndex(':memory:');
  seed(db);
  const a = write(db, base({ title: '有争议的决定' }));
  db.prepare("UPDATE b_items SET state = 'disputed' WHERE id = ?").run(a.id);
  intent(db, 't1', '卡住的任务', 'blocked', { blocked_reason: '缺账号' });
  const list = pendingDecisions(db);
  assert.equal(list.length, 2);
  assert.equal(list.some((x) => x.kind === 'disputed'), true);
  assert.equal(list.some((x) => x.kind === 'blocked'), true);
  db.close();
});
