import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import {
  promote, rollbackPromotion, markNotApplicable, notApplicableReport, checkAuthority,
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

test('升级：新建目标 scope 条目，原条目 superseded，并留 promotes 边', () => {
  const db = openIndex(':memory:');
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
  const a = write(db, base({ title: '存档用 protobuf', scope: 'seat:gameX/art-1' }));
  const p = promote(db, {
    ids: [a.id], target: 'post:art', reason: '同岗位跨项目适用', actor: member,
    patch: { kind: 'decision', title: '存档用 protobuf（岗位级）', sourceType: 'verified', evidence: '实测', ifWrong: '会用 JSON', supports: [] },
  });
  assert.equal(p.ok, true, p.reason);

  const r = rollbackPromotion(db, { id: p.id, reason: '服务端不适用' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.restored, [a.id]);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id).state, 'active');
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(p.id).state, 'retired');
  db.close();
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
