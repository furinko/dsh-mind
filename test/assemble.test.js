import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, estimateTokens, render } from '../src/assemble.js';

const sec = (id, tokens, score, extra = {}) => ({ id, text: id, tokens, score, ...extra });

test('estimateTokens: 中文按 1.6 字/token，英文按 4 字符/token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);      // 8/4
  assert.equal(estimateTokens('一二三四五六七八'), 5); // 8/1.6 向上取整
});

test('硬预留段全部保留，且不参与竞争', () => {
  const r = allocate(
    [sec('persona', 100, 0, { mandatory: true, order: 0 }),
     sec('profile', 100, 0, { mandatory: true, order: 1 }),
     sec('recall', 500, 9)],
    { reserved: 300, total: 1000 },
  );
  assert.deepEqual(r.reserved.map((s) => s.id), ['persona', 'profile']);
  assert.deepEqual(r.picked.map((s) => s.id), ['recall']);
  assert.equal(r.used, 700);
});

test('硬预留超预算时砍尾部，人格永远最先保', () => {
  const r = allocate(
    [sec('persona', 400, 0, { mandatory: true, order: 0 }),
     sec('profile', 400, 0, { mandatory: true, order: 1 }),
     sec('dossier', 400, 0, { mandatory: true, order: 2 })],
    { reserved: 500, total: 1000 },
  );
  assert.deepEqual(r.reserved.map((s) => s.id), ['persona']);
  assert.deepEqual(r.dropped.map((d) => d.id), ['dossier', 'profile']);
  assert.equal(r.dropped[0].reason, 'reserved_overflow');
});

test('竞争池按分数降序装入', () => {
  const r = allocate(
    [sec('a', 100, 1), sec('b', 100, 9), sec('c', 100, 5)],
    { reserved: 0, total: 300 },
  );
  assert.deepEqual(r.picked.map((s) => s.id), ['b', 'c', 'a']);
});

test('竞争池可以独占全部剩余预算 —— 没有配额', () => {
  const secs = [];
  for (let i = 0; i < 10; i++) secs.push(sec(`hi-${i}`, 100, 9));
  for (let i = 0; i < 10; i++) secs.push(sec(`lo-${i}`, 100, 1));
  const r = allocate(secs, { reserved: 0, total: 500 });
  assert.equal(r.picked.length, 5);
  assert.ok(r.picked.every((s) => s.id.startsWith('hi-')), '高分段应吃满预算');
  assert.equal(r.dropped.length, 15);
  assert.ok(r.dropped.every((d) => d.reason === 'no_budget'));
});

test('装不下的段整段丢弃，不截断', () => {
  const r = allocate([sec('big', 900, 9), sec('small', 200, 8)], { reserved: 0, total: 500 });
  assert.deepEqual(r.picked.map((s) => s.id), ['small']);
  assert.deepEqual(r.dropped, [{ id: 'big', reason: 'no_budget' }]);
});

test('render: 硬预留在前，竞争段在后', () => {
  const out = render({
    reserved: [sec('persona', 10, 0)],
    picked: [sec('recall', 10, 9)],
  });
  assert.equal(out[0].name, 'persona');
  assert.equal(out[0].order, 0);
  assert.ok(out[1].order >= 1000);
});
