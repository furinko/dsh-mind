import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, watermark, stats } from '../src/db.js';
import {
  applyEvent, replaySession, rebuild, fingerprint, MIND_EVENTS,
} from '../src/replay.js';
import { write } from '../src/memory.js';
import { renderSeats, seatStatus } from '../src/org.js';

const fresh = () => openIndex(':memory:');

const at = (seq) => 1_700_000_000_000 + seq;

const asserted = (seq, id, title = `美术资源统一放在 assets 目录${id}`) => ({
  seq, time: at(seq), type: 'mind/item-asserted',
  data: {
    id, kind: 'fact', title, body: title, sourceType: 'verified',
    trust: 'A', evidence: '核对过', scope: 'org',
  },
});

const session = (id, events) => ({ id, events });

test('只消费 mind/* 事件，原生会话事件被忽略', () => {
  const db = fresh();
  assert.deepEqual([...MIND_EVENTS].sort(), [
    'mind/handoff', 'mind/item-asserted', 'mind/item-state',
    'mind/seat-archived', 'mind/seat-opened',
  ]);
  assert.equal(applyEvent(db, { seq: 1, type: 'user/message', data: {} }), false);
  assert.equal(applyEvent(db, { seq: 2, type: 'session/event', data: {} }), false);
  assert.equal(applyEvent(db, asserted(3, 'i_a1')), true);
  assert.equal(stats(db).items, 1);
  db.close();
});

test('重放幂等：同一事件应用两次结果不变', () => {
  const db = fresh();
  const ev = asserted(1, 'i_a1');
  applyEvent(db, ev);
  const once = fingerprint(db);
  applyEvent(db, ev);
  assert.equal(stats(db).items, 1, '不该插出第二行');
  assert.equal(fingerprint(db), once, '指纹不变才算幂等');
  db.close();
});

test('replaySession 按水位增量，只消费新事件', () => {
  const db = fresh();
  const s = session('s1', [asserted(1, 'i_a1'), asserted(2, 'i_a2')]);
  const first = replaySession(db, s);
  assert.equal(first.consumed, 2);
  assert.equal(first.lastSeq, 2);
  assert.equal(watermark(db, 's1'), 2);

  const again = replaySession(db, s);
  assert.equal(again.consumed, 0, '已消费的不重复应用');

  s.events.push(asserted(3, 'i_a3'));
  const next = replaySession(db, s);
  assert.equal(next.consumed, 1);
  assert.equal(watermark(db, 's1'), 3);
  db.close();
});

test('一批中途失败不留半批水位', () => {
  const db = fresh();
  const bad = { seq: 2, time: at(2), type: 'mind/item-asserted', data: { kind: 'fact', title: '缺 id' } };
  const s = session('s2', [asserted(1, 'i_b1'), bad]);

  assert.throws(() => replaySession(db, s), '坏事件应把异常抛出来');
  assert.equal(watermark(db, 's2'), -1, '水位不能前进，否则这批就永久丢了');
  db.close();
});

test('席位开 / 归档：b_seats 是权威，图边是它的派生投影', () => {
  const db = fresh();
  const opened = { seq: 1, time: at(1), type: 'mind/seat-opened', data: { id: 'seat-1', postId: 'post-art', projectId: 'gameX', roles: ['eng'] } };
  applyEvent(db, opened);
  const seat = db.prepare('SELECT post_id, project_id, state FROM b_seats WHERE seat_id = ?').get('seat-1');
  assert.equal(seat?.post_id, 'post-art', '席位必须真的落进 b_seats（以前只写 b_edges，b_seats 永远 0 行）');
  assert.equal(seat.state, 'active');
  assert.deepEqual(db.prepare('SELECT from_id FROM b_edges WHERE to_id=? AND kind=?').all('seat-1', 'seat').map((r) => r.from_id), ['gameX'],
    '图边要跟着出现，且是从 b_seats 派生的');

  applyEvent(db, { seq: 2, time: at(2), type: 'mind/seat-archived', data: { id: 'seat-1' } });
  assert.equal(db.prepare('SELECT state FROM b_seats WHERE seat_id = ?').get('seat-1').state, 'archived', '归档是改状态，不是删行');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_edges WHERE kind='seat'").get().n, 0, '边要跟着摘掉');
  db.close();
});

test('席位事件幂等：同一 seat-opened 应用两次 → 仍 1 行，且能出现在目录层', () => {
  const db = fresh();
  const ev = { seq: 1, time: at(1), type: 'mind/seat-opened', data: { id: 'seat-2', postId: 'post-art', projectId: 'gameX' } };
  applyEvent(db, ev);
  applyEvent(db, { ...ev, seq: 2 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, 1, '重复事件不许长出第二个席位');
  assert.match(renderSeats(seatStatus(db)), /gameX\/seat-2/, '席位要真的进目录层——这是二级可达性');
  db.close();
});

test('mind/item-state 改状态并记 outcome', () => {
  const db = fresh();
  applyEvent(db, asserted(1, 'i_c1'));
  applyEvent(db, {
    seq: 2, time: at(2), type: 'mind/item-state',
    data: { id: 'i_c1', state: 'retired', outcome: 'failure' },
  });
  const row = db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get('i_c1');
  assert.equal(row.state, 'retired');
  assert.equal(row.outcome, 'failure');
  db.close();
});

test('rebuild 与增量维护的 fingerprint 相同（一致性不变量）', () => {
  const db = fresh();
  const sessions = [
    session('s1', [asserted(1, 'i_d1'), asserted(2, 'i_d2')]),
    session('s2', [asserted(1, 'i_d3')]),
  ];
  for (const s of sessions) replaySession(db, s);

  // 增量维护里再掺一条本地写入：rebuild 只从事件重建，这条会被丢掉，
  // 所以先删掉它，否则比的是两种不同的东西。
  const local = write(db, { kind: 'fact', title: '本地写入的条目（不在事件流里）', sourceType: 'observed', evidence: '手记', supports: [], ifWrong: '我就不会在这里看到它' });
  assert.ok(local.ok);
  db.prepare('DELETE FROM b_items WHERE id = ?').run(local.id);

  const incremental = fingerprint(db);
  const report = rebuild(db, sessions);
  assert.equal(report.sessions, 2);
  assert.equal(fingerprint(db), incremental, '重建结果必须与增量维护一致');
  assert.equal(watermark(db, 's1'), 2, '重建后水位也要回到一致状态');
  db.close();
});

test('事件路径也不采信 payload 的 trust：inferred 只能是 C', () => {
  const db = fresh();
  applyEvent(db, {
    seq: 1, time: at(1), type: 'mind/item-asserted',
    data: {
      id: 'i_fake', kind: 'fact', title: '模型推断出来的一条事实', body: 'x',
      sourceType: 'inferred', trust: 'A', evidence: '推断', scope: 'org',
    },
  });
  const row = db.prepare("SELECT trust FROM b_items WHERE id = 'i_fake'").get();
  assert.equal(row.trust, 'C', 'payload 自称 A 也不该生效——信任由来源推导');
  db.close();
});

test('指纹：字段边界不同但拼接后相同的两组数据，指纹必须不同（旧拼接实现确实会撞）', () => {
  const mk = (title, scopeKind, scopeId) => {
    const db = openIndex(':memory:');
    db.prepare(`INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
      source_type, trust, evidence, state, supports, derived_from, outcome, created_at, updated_at)
      VALUES ('i0','fact',?,'x','x','lead',?,?,'observed','B','核对过','active','[]','[]',NULL,1,1)`)
      .run(title, scopeKind, scopeId);
    return db;
  };
  // 旧实现 `Object.values(row).join('\u0001')` 对这两行产出**完全相同的字符串**（已实测），
  // 但字段边界不同：a 的 title 里带 \u0001，b 把边界挪到了别的字段。
  const a = mk('a\u0001b', 'c', 'd');
  const b = mk('a', 'b', 'c\u0001d');
  assert.notEqual(fingerprint(a), fingerprint(b), '字段边界不同必须得到不同指纹');
  a.close();
  b.close();
});

test('指纹：行数变化必然改变指纹', () => {
  const db = openIndex(':memory:');
  const ins = (id, title) => db.prepare(`INSERT INTO b_items(id, kind, title, body, search_text, owner,
    scope_kind, scope_id, source_type, trust, evidence, state, supports, derived_from, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?, '[]','[]', 1, 1)`)
    .run(id, 'fact', title, 'x', 'x', 'lead', 'org', '', 'observed', 'B', '核对过', 'active');
  ins('i1', 't1');
  const one = fingerprint(db);
  ins('i2', 't2');
  assert.notEqual(fingerprint(db), one);
  db.close();
});
