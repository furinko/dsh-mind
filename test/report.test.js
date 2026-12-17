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

function seedOtherProject(db, projectId, goal) {
  db.prepare(`
    INSERT INTO b_projects (project_id, goal, owner_seat_id, state, created_at)
    VALUES (?, ?, 'art-p1', 'active', ?)
  `).run(projectId, goal, Date.now());
}

function intentFor(db, projectId, id, title, state, extra = {}) {
  db.prepare(`
    INSERT INTO b_intents (id, title, criteria, state, artifacts, created_at, project_id, blocked_reason)
    VALUES (?, ?, '[]', ?, '[]', ?, ?, ?)
  `).run(id, title, state, extra.created_at ?? Date.now(), projectId, extra.blocked_reason ?? null);
}

function touchItem(db, id, updatedAt) {
  db.prepare('UPDATE b_items SET updated_at = ? WHERE id = ?').run(updatedAt, id);
}

function touchDoc(db, id, updatedAt) {
  db.prepare('UPDATE b_docs SET updated_at = ? WHERE id = ?').run(updatedAt, id);
}

test('W2 节点汇报：总数独立聚合，早期决策与已派任务计入，展示截断只影响举例', () => {
  const db = openIndex(':memory:');
  seed(db);
  // 2 条较早的决策 + 7 条较新的非决策 = 9 条记忆；较早的决策落在默认样例窗口之外。
  for (const n of [1, 2]) {
    const r = write(db, base({ kind: 'decision', title: `早期决策${n}` }));
    assert.equal(r.ok, true);
    touchItem(db, r.id, 100 + n);
  }
  for (let n = 1; n <= 7; n += 1) {
    const r = write(db, base({ kind: 'fact', title: `近期事实${n}`, ifWrong: '会误判' }));
    assert.equal(r.ok, true);
    touchItem(db, r.id, 1000 + n);
  }
  for (let n = 1; n <= 9; n += 1) {
    const doc = writeDoc(db, { title: `方案文档${n}`, body: `正文${n}`, scope: 'project:gameX' });
    touchDoc(db, doc.id, 1000 + n);
  }
  intentFor(db, 'gameX', 't1', '实现存档模块', 'delegated');

  const design = nodeReport(db, { projectId: 'gameX', node: 'design', limit: 3 });
  assert.equal(design.ok, true);
  assert.equal(design.facts.items, 9);
  assert.equal(design.facts.docs, 9);
  assert.equal(design.facts.decisions, 2);
  assert.equal(design.facts.preview, false);
  assert.match(design.markdown, /方案定稿 · gameX/);
  assert.match(design.markdown, /定稿 2 条决策、9 篇文档/);
  assert.match(design.markdown, /早期决策1/);
  assert.match(design.markdown, /早期决策2/);

  const zero = nodeReport(db, { projectId: 'gameX', node: 'design', limit: 0 });
  assert.equal(zero.facts.items, 9);
  assert.equal(zero.facts.docs, 9);
  assert.equal(zero.facts.decisions, 2);
  assert.match(zero.markdown, /定稿 2 条决策、9 篇文档/);
  assert.doesNotMatch(zero.markdown, /早期决策1/);

  const accepted = nodeReport(db, { projectId: 'gameX', node: 'accepted', limit: 3 });
  assert.equal(accepted.facts.intents.delegated, 1);
  assert.equal(accepted.facts.intents.active, 1);
  assert.match(accepted.markdown, /已验收 0 个任务；仍有 1 个在办/);
  assert.match(accepted.markdown, /进行中 1/);

  const closed = nodeReport(db, { projectId: 'gameX', node: 'closed', limit: 3 });
  assert.equal(closed.facts.preview, true);
  assert.match(closed.markdown, /结项（预览）/);
  assert.match(closed.markdown, /结项预览/);
  assert.match(closed.markdown, /未实际结项/);
  assert.match(closed.markdown, /累计 9 条记忆、9 篇文档、0 个已验收任务/);
  assert.match(closed.markdown, /仍有 1 个在办任务/);
  assert.doesNotMatch(closed.markdown, /项目已结项/);
  const project = db.prepare("SELECT state FROM b_projects WHERE project_id = 'gameX'").get();
  assert.equal(project.state, 'active');
  db.close();
});

test('W2 节点汇报：多项目隔离，聚合与样例都不串项目', () => {
  const db = openIndex(':memory:');
  seed(db);
  seedOtherProject(db, 'gameY', '做完第二章');
  write(db, base({ title: 'X 项目决策' }));
  writeDoc(db, { title: 'X 项目文档', body: '正文', scope: 'project:gameX' });
  intentFor(db, 'gameX', 'tx1', 'X 项目待派任务', 'open');
  write(db, base({ title: 'Y 项目决策', scope: 'project:gameY' }));
  writeDoc(db, { title: 'Y 项目文档 1', body: '正文', scope: 'project:gameY' });
  writeDoc(db, { title: 'Y 项目文档 2', body: '正文', scope: 'project:gameY' });
  intentFor(db, 'gameY', 'ty1', 'Y 项目进行中', 'delegated');
  intentFor(db, 'gameY', 'ty2', 'Y 项目阻塞任务', 'delegated', { blocked_reason: '缺账号' });

  const xDesign = nodeReport(db, { projectId: 'gameX', node: 'design', limit: 10 });
  assert.equal(xDesign.facts.items, 1);
  assert.equal(xDesign.facts.docs, 1);
  assert.equal(xDesign.facts.decisions, 1);
  assert.equal(xDesign.facts.intents.total, 1);
  assert.equal(xDesign.facts.intents.blocked, 0);
  assert.match(xDesign.markdown, /X 项目决策/);
  assert.doesNotMatch(xDesign.markdown, /Y 项目/);

  const yDesign = nodeReport(db, { projectId: 'gameY', node: 'design', limit: 10 });
  assert.equal(yDesign.facts.items, 1);
  assert.equal(yDesign.facts.docs, 2);
  assert.equal(yDesign.facts.decisions, 1);
  assert.equal(yDesign.facts.intents.total, 2);
  assert.equal(yDesign.facts.intents.delegated, 2);
  assert.match(yDesign.markdown, /Y 项目决策/);
  assert.doesNotMatch(yDesign.markdown, /X 项目/);

  const yBlocked = nodeReport(db, { projectId: 'gameY', node: 'blocked', limit: 10 });
  assert.equal(yBlocked.facts.intents.blocked, 1);
  assert.match(yBlocked.markdown, /Y 项目阻塞任务/);
  assert.doesNotMatch(yBlocked.markdown, /X 项目/);
  db.close();
});

test('W2 汇报：终态任务保留历史原因但退出当前阻塞与待决待办', () => {
  const db = openIndex(':memory:');
  seed(db);
  const a = write(db, base({ title: '有争议的决定' }));
  db.prepare("UPDATE b_items SET state = 'disputed' WHERE id = ?").run(a.id);
  intentFor(db, 'gameX', 't-cancel', '已取消的阻塞任务', 'cancelled', { blocked_reason: '等外部授权' });
  intentFor(db, 'gameX', 't-done', '已完成的阻塞任务', 'done', { blocked_reason: '历史阻塞' });
  intentFor(db, 'gameX', 't-live', '当前阻塞任务', 'delegated', { blocked_reason: '缺测试账号' });
  intentFor(db, 'gameX', 't-open', '待派任务', 'open');

  const blocked = nodeReport(db, { projectId: 'gameX', node: 'blocked' });
  assert.equal(blocked.facts.intents.blocked, 1);
  assert.equal(blocked.facts.intents.cancelled, 1);
  assert.equal(blocked.facts.intents.terminal, 2);
  assert.equal(blocked.facts.intents.accepted, 1);
  assert.equal(blocked.facts.intents.active, 2);
  assert.match(blocked.markdown, /阻塞 1 个/);
  assert.match(blocked.markdown, /当前阻塞任务/);
  assert.doesNotMatch(blocked.markdown, /已取消的阻塞任务/);
  assert.doesNotMatch(blocked.markdown, /已完成的阻塞任务/);

  const pending = pendingDecisions(db);
  assert.equal(pending.length, 2);
  assert.equal(pending.some((x) => x.kind === 'blocked' && x.id === 't-live'), true);
  assert.equal(pending.some((x) => x.kind === 'blocked' && x.id === 't-cancel'), false);
  assert.equal(pending.some((x) => x.kind === 'blocked' && x.id === 't-done'), false);

  const history = db.prepare("SELECT state, blocked_reason FROM b_intents WHERE id = 't-cancel'").get();
  assert.equal(history.state, 'cancelled');
  assert.equal(history.blocked_reason, '等外部授权');

  db.prepare("UPDATE b_projects SET state = 'done' WHERE project_id = 'gameX'").run();
  const closed = nodeReport(db, { projectId: 'gameX', node: 'closed' });
  assert.equal(closed.facts.preview, false);
  assert.match(closed.markdown, /项目已结项（当前状态 done）/);
  assert.match(closed.markdown, /累计 1 条记忆、0 篇文档、1 个已验收任务/);
  assert.match(closed.markdown, /仍有 2 个在办任务/);
  assert.doesNotMatch(closed.markdown, /已取消的阻塞任务/);
  const design = nodeReport(db, { projectId: 'gameX', node: 'design' });
  assert.equal(design.facts.preview, true);
  assert.match(design.markdown, /方案定稿（预览）/);
  db.close();
});
