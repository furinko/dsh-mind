import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { logAccess, seatsOf, accessReport, crossSeatQueries } from '../src/access-log.js';

test('台账：同会话一分钟内重复访问只记一次', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  assert.equal(logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', now }), 1);
  assert.equal(logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', now: now + 1000 }), 0);
  assert.equal(logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', now: now + 61_000 }), 1);
  db.close();
});

test('台账：不同会话各记一次（节流按会话）', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', now });
  logAccess(db, { itemIds: ['i_a'], seatId: 'srv-1', sessionId: 's2', now });
  const seats = seatsOf(db, 'i_a');
  assert.equal(seats.length, 2);
  db.close();
});

test('台账：被 ≥2 个席位看过才进报告', () => {
  const db = openIndex(':memory:');
  const now = Date.now();
  logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', now });
  logAccess(db, { itemIds: ['i_a'], seatId: 'srv-1', sessionId: 's2', now });
  logAccess(db, { itemIds: ['i_b'], seatId: 'art-1', sessionId: 's3', now });
  const report = accessReport(db, { minSeats: 2 });
  assert.equal(report.length, 1);
  assert.equal(report[0].itemId, 'i_a');
  assert.equal(report[0].seats, 2);
  db.close();
});

test('台账：跨席位查询单独留痕', () => {
  const db = openIndex(':memory:');
  logAccess(db, { itemIds: ['i_a'], seatId: 'art-1', sessionId: 's1', via: 'cross-seat', now: Date.now() });
  const rows = crossSeatQueries(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sessionId, 's1');
  db.close();
});
