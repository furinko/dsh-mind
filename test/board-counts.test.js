import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { writeDoc } from '../src/docs.js';
import { boardSnapshot } from '../src/board.js';

function seedSeat(db, seatId, post, project) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO b_seats (seat_id, post_id, project_id, roles, state, created_at, updated_at)
    VALUES (?,?,?,'[]','active',?,?)
  `).run(seatId, post, project, now, now);
}

test('看板：每个席位带自己的记忆与文档数量', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  write(db, {
    kind: 'fact', title: '立绘已完成三渲二', scope: 'seat:art-1',
    sourceType: 'observed', evidence: '交付记录', ifWrong: '会重复排产', supports: [],
  });
  writeDoc(db, { title: '美术管线说明', body: '正文', scope: 'seat:art-1' });

  const snap = boardSnapshot(db);
  const seat = snap.now.seats.find((s) => s.seatId === 'art-1');
  assert.ok(seat, '看板应列出该席位');
  assert.equal(seat.memory, 1);
  assert.equal(seat.docs, 1);
  db.close();
});

test('看板：项目级条目不算到席位头上（防止变成绩效表）', () => {
  const db = openIndex(':memory:');
  seedSeat(db, 'art-1', 'art', 'gameX');
  write(db, {
    kind: 'decision', title: '项目级决定', scope: 'project:gameX',
    sourceType: 'verified', evidence: '评审', ifWrong: '会重开', supports: [],
  });
  const seat = boardSnapshot(db).now.seats.find((s) => s.seatId === 'art-1');
  assert.equal(seat.memory, 0, '项目级/岗位级不计入个人');
  db.close();
});
