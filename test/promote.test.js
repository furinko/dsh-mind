import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import {
  promote, rollbackPromotion, markNotApplicable, notApplicableReport, checkAuthority, reviewCandidates,
} from '../src/promote.js';

const base = (over = {}) => ({
  kind: 'decision',
  sourceType: 'verified',
  evidence: '实测',
  ifWrong: '我会按错的口径做',
  supports: [],
  ...over,
});

const lead = { seats: [], lead: true };
const member = { seats: [{ seat_id: 'art-1', post_id: 'art', project_id: 'gameX', is_owner: 0 }], lead: false };
const owner = { seats: [{ seat_id: 'art-0', post_id: 'art', project_id: 'gameX', is_owner: 1 }], lead: false };

test('权限：成员不能升到 project，owner 可以，org 只有 Lead', () => {
  assert.match(checkAuthority(member, { kind: 'project', id: 'gameX' }), /owner/);
  assert.equal(checkAuthority(owner, { kind: 'project', id: 'gameX' }), null);
  assert.match(checkAuthority(owner, { kind: 'org', id: '' }), /Lead/);
  assert.equal(checkAuthority(lead, { kind: 'org', id: '' }), null);
});

test('权限：同岗位跨项目由成员自己决定', () => {
  assert.equal(checkAuthority(member, { kind: 'post', id: 'art' }), null);
  assert.match(checkAuthority(member, { kind: 'post', id: 'code' }), /code/);
});

test('项目岗位记忆由本项目同岗提升专业做法，跨岗共识须经项目负责人，异项目不能代升', t => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  const input = base({ scope: 'project_post:gameX/art', title: '贴图导出时保留透明像素的颜色', body: '适合直通道' });
  const a = write(db, input);
  assert.equal(write(db, input).id, a.id);
  const alternative = write(db, { ...input, body: '预乘模式需单独检查' });
  assert.ok(alternative.ok && alternative.id !== a.id);
  const b = write(db, { ...input, scope: 'project_post:gameY/art' });
  const change = (id, actor, target) => promote(db, { ids: [id], actor, target, reason: '独立复验通过' });
  assert.equal(change(b.id, member, 'post:art').ok, false);
  assert.equal(change(b.id, owner, 'project:gameX').ok, false);
  assert.equal(change(a.id, member, 'project:gameX').ok, false);
  assert.equal(change(a.id, member, 'org').ok, false);
  const accepted = change(a.id, member, 'post:art');
  assert.ok(accepted.ok, accepted.reason);
  assert.ok(rollbackPromotion(db, { id: accepted.id, actor: member, reason: '新边界待核对' }).ok);
  const manager = { lead: false, seats: [{ project_id: 'gameX', post_id: 'pm', seat_id: 'manager', is_owner: 1 }] };
  assert.ok(change(a.id, manager, 'project:gameX').ok);
});

test('升级：新建目标 scope 条目，原条目 superseded，并留 promotes 边', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  seedSeat(db, 'art-2', 'art', 'gameX');
  const a = write(db, base({ title: '存档用 protobuf', scope: 'seat:gameX/art-1' }));
  const b = write(db, base({ title: '存档格式定为 protobuf', scope: 'seat:gameX/art-2' }));

  const r = promote(db, {
    ids: [a.id, b.id], target: 'project:gameX', reason: '两个客户端分支都独立验证过',
    actor: owner,
    patch: {
      kind: 'decision', title: '存档用 protobuf（项目级）', body: '客户端各分支统一',
      sourceType: 'verified', evidence: '两处实测', ifWrong: '会用 JSON', supports: [],
    },
  });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.scope, 'project:gameX');

  const states = db.prepare(`SELECT state FROM b_items WHERE id IN (?, ?)`).all(a.id, b.id).map((x) => x.state);
  assert.deepEqual(states, ['superseded', 'superseded']);

  const edges = db.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE to_id = ? AND kind = 'promotes'").get(r.id).n;
  assert.equal(edges, 2);
  db.close();
});

test('升级：没给 reason 直接拒（和 ifWrong 同构）', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ title: '某条', scope: 'seat:gameX/art-1' }));
  const r = promote(db, { ids: [a.id], target: 'post:art', actor: member, patch: {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /reason|证据/);
  db.close();
});

test('撤回：提升条目转 retired，原条目恢复 active', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  const a = write(db, base({ title: '存档用 protobuf', scope: 'seat:gameX/art-1' }));
  const p = promote(db, {
    ids: [a.id], target: 'post:art', reason: '同岗位跨项目适用', actor: member,
    patch: { kind: 'decision', title: '存档用 protobuf（岗位级）', sourceType: 'verified', evidence: '实测', ifWrong: '会用 JSON', supports: [] },
  });
  assert.equal(p.ok, true, p.reason);

  assert.equal(rollbackPromotion(db, { id: p.id }).ok, false);
  assert.equal(rollbackPromotion(db, { id: p.id, actor: owner }).ok, false, '同岗位的其他人不能恢复我的私有条目');
  const r = rollbackPromotion(db, { id: p.id, actor: member, reason: '服务端不适用' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.restored, [a.id]);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id).state, 'active');
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(p.id).state, 'retired');
  db.close();
});

test('升级只收活跃来源，撤回时任一来源已退役就保持所有条目原状', (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  const a = write(db, base({ title: '初稿口径', scope: 'project:gameX' }));
  const b = write(db, base({ title: '审核口径', scope: 'project:gameY' }));
  const move = { ids: [a.id, b.id], target: 'org', actor: lead, reason: '共同要求', patch: { title: '统一口径' } };
  const result = promote(db, move);
  assert.ok(result.ok, result.reason);
  assert.equal(promote(db, move).ok, false);
  db.prepare("UPDATE b_items SET state='retired' WHERE id=?").run(b.id);
  assert.equal(rollbackPromotion(db, { id: result.id, actor: lead }).ok, false);
  const state = db.prepare('SELECT state FROM b_items WHERE id=?');
  assert.deepEqual([a.id, b.id, result.id].map((id) => state.get(id).state), ['superseded', 'retired', 'active']);
  assert.equal(db.prepare("SELECT count(*) n FROM b_edges WHERE kind='rolls-back'").get().n, 0);
});

test('不适用：两个席位标同一类问题 → 进体检报告', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ title: '客户端用 protobuf', scope: 'project:gameX' }));
  markNotApplicable(db, { itemId: a.id, seatId: 'srv-1', reason: '服务端仍用 JSON' });
  markNotApplicable(db, { itemId: a.id, seatId: 'srv-2', reason: '同上' });
  const report = notApplicableReport(db, { minSeats: 2 });
  assert.equal(report.length, 1);
  assert.equal(report[0].seats, 2);
  db.close();
});

function seedSeat(db, seatId, post, project) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO b_seats (seat_id, post_id, project_id, roles, state, created_at, updated_at)
    VALUES (?,?,?,'[]','active',?,?)
  `).run(seatId, post, project, now, now);
}

test('候选：同项目不同席位 → project 目标，只有 owner 看得到', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  seedSeat(db, 'srv-1', 'srv', 'gameX');
  write(db, base({ title: '存档用 protobuf 格式', scope: 'seat:art-1' }));
  write(db, base({ title: '存档用 protobuf 存储', scope: 'seat:srv-1' }));

  const ownerView = reviewCandidates(db, {
    actor: { seats: [{ seat_id: 'art-0', post_id: 'art', project_id: 'gameX', is_owner: 1 }], lead: false },
  });
  assert.equal(ownerView.length, 1);
  assert.equal(ownerView[0].target, 'project:gameX');
  assert.equal(ownerView[0].items.length, 2);

  const memberView = reviewCandidates(db, {
    actor: { seats: [{ seat_id: 'art-1', post_id: 'art', project_id: 'gameX', is_owner: 0 }], lead: false },
  });
  assert.equal(memberView.length, 0, '普通成员看不到项目级候选');
  db.close();
});

test('候选：同岗位跨项目只给同时持有来源席位的成员和 Lead', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  seedSeat(db, 'art-2', 'art', 'gameY');
  write(db, base({ title: '贴图统一放 assets/art', scope: 'seat:art-1' }));
  write(db, base({ title: '贴图统一放 assets/art 下', scope: 'seat:gameY/art-2' }));

  assert.deepEqual(reviewCandidates(db, { actor: member }), []);
  assert.equal(reviewCandidates(db, { actor: lead }).length, 1);
  const view = reviewCandidates(db, {
    actor: { seats: [...member.seats, { seat_id: 'art-2', post_id: 'art', project_id: 'gameY' }], lead: false },
  });
  assert.equal(view.length, 1);
  assert.equal(view[0].target, 'post:art');
  db.close();
});

test('生产入口 promote 工具：偏好升 org 继承字段、原条 superseded，rollback 可撤回', async () => {
  const { apply } = await import('../src/index.js');
  const { createTempDir } = await import('./helpers/temp-dir.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const prevDb = process.env.MIND_INDEX_DB;
  const tools = new Map();
  const effects = [];
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  process.env.MIND_INDEX_DB = join(createTempDir('mind-promote-e2e-'), 'mind.db');
  delete process.env.MIND_POSTS_DIR;
  const ctx = {
    profileDir: '.',
    get(name) {
      if (name === 'systemPrompt') return { section() { return () => {}; } };
      if (name === 'skills') return { get: async () => undefined };
      return undefined;
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on() { return () => {}; },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx);
  const root = { agent: { session: { id: 'promote-root', header: { id: 'promote-root' } } } };
  try {
    const remember = tools.get('remember');
    const promoteTool = tools.get('promote');
    const a = await remember.execute({
      kind: 'preference', title: '跨项目测试沟通口径', body: '正文保留',
      sourceType: 'user-stated', evidence: '用户原话', ifWrong: '继续啰嗦解释',
      supports: [], scope: 'project:gameX', pinned: true,
    }, root);
    assert.equal(a.ok, true, a.reason);

    const r = await promoteTool.execute({ op: 'promote', ids: [a.id], target: 'org', reason: '跨项目通用沟通方式' }, root);
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.scope, 'org');

    const recalled = await tools.get('recall').execute({ ids: [r.id] }, root);
    const item = recalled.items.find((x) => x.id === r.id);
    assert.ok(item, 'recall 能取回晋升后的 org 条目');
    assert.equal(item.scope, 'org');
    assert.equal(item.body, '正文保留');
    assert.equal(item.ifWrong, '继续啰嗦解释');

    const ro = new DatabaseSync(process.env.MIND_INDEX_DB, { readOnly: true });
    try {
      const row = ro.prepare('SELECT body, if_wrong, supports, pinned, source_type FROM b_items WHERE id = ?').get(r.id);
      assert.equal(row.if_wrong, '继续啰嗦解释');
      assert.equal(row.supports, '[]');
      assert.equal(Number(row.pinned), 1);
      assert.equal(row.source_type, 'user-stated');
      const oldRow = ro.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id);
      assert.equal(oldRow.state, 'superseded');
      const edge = ro.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE from_id = ? AND to_id = ? AND kind = 'promotes'").get(a.id, r.id);
      assert.equal(Number(edge.n), 1);
    } finally { ro.close(); }

    const rb = await promoteTool.execute({ op: 'rollback', id: r.id, reason: '测试撤回' }, root);
    assert.equal(rb.ok, true, rb.reason);
  } finally {
    for (const dispose of [...effects].reverse()) {
      try { await dispose?.(); } catch { /* 清理 */ }
    }
    if (prevDb === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = prevDb;
  }
});

test('promote 工具：多来源 ifWrong 不一致时不擅自挑一个，显式给 ifWrong 后放行', async () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ kind: 'fact', title: '来源甲的结论', ifWrong: '甲错了改 A', scope: 'project:gameX' }));
  const b = write(db, base({ kind: 'fact', title: '来源乙的结论', ifWrong: '乙错了改 B', scope: 'project:gameX' }));
  const conflict = promote(db, {
    ids: [a.id, b.id], target: 'org', reason: '合并验证', actor: lead,
    patch: { title: '合并后的共同结论' },
  });
  assert.equal(conflict.ok, false);
  assert.match(conflict.reason, /ifWrong/);

  const ok = promote(db, {
    ids: [a.id, b.id], target: 'org', reason: '合并验证', actor: lead,
    patch: { title: '合并后的共同结论', ifWrong: '合并错了改 C' },
  });
  assert.equal(ok.ok, true, ok.reason);
  db.close();
});

test('promote 回归：来源血缘只记 b_edges.promotes，不重复写 derived_from 导致晋升条被判非活跃证据', async () => {
  const { memoryHealth } = await import('../src/health.js');
  const db = openIndex(':memory:');
  try {
    const a = write(db, base({ kind: 'preference', title: '跨项目测试原则甲', scope: 'project:gameX' }));
    const r = promote(db, { ids: [a.id], target: 'org', reason: '跨项目通用', actor: lead });
    assert.equal(r.ok, true, r.reason);
    const row = db.prepare('SELECT derived_from FROM b_items WHERE id = ?').get(r.id);
    assert.equal(row.derived_from, '[]', '未显式给 derivedFrom 时晋升条不写成熟度证据边（来源已由 promotes 边记录）');
    const h = memoryHealth(db);
    assert.equal(h.derivedFrom.invalid.count, 0, '晋升后无指向非活跃来源的坏边');
    assert.equal(h.summary.status, 'ok', '单次晋升不应把记忆健康打成 attention');
    const rb = rollbackPromotion(db, { id: r.id, actor: lead, reason: '撤回测试' });
    assert.equal(rb.ok, true, rb.reason);
    assert.deepEqual(rb.restored, [a.id]);
  } finally { db.close(); }
});
