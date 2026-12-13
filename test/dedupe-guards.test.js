import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';

const fresh = () => openIndex(':memory:');

const base = (over = {}) => ({
  kind: 'fact',
  sourceType: 'verified',
  evidence: '核对过配置',
  ifWrong: '我会按旧参数去算，结果差一倍',
  supports: [],
  ...over,
});

const count = (db) => db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n;

test('判重保护：数值不同不合并（参数被改值是两条断言）', () => {
  const db = fresh();
  const a = write(db, base({ title: '订单超时时间设置为 8000 毫秒' }));
  const b = write(db, base({ title: '订单超时时间设置为 12000 毫秒' }));
  assert.equal(a.ok, true);
  assert.equal(a.action, 'added');
  assert.equal(b.ok, true);
  assert.equal(b.action, 'added', '数值不同应作为新条目写入，不该走合并');
  assert.notEqual(a.id, b.id);
  assert.equal(count(db), 2);
  db.close();
});

test('判重保护：拉丁词不同不合并（systemd 换成 pm2）', () => {
  const db = fresh();
  const a = write(db, base({ title: '部署用 systemd 托管服务' }));
  const b = write(db, base({ title: '部署用 pm2 托管服务' }));
  assert.equal(a.action, 'added');
  assert.equal(b.action, 'added');
  assert.notEqual(a.id, b.id);
  assert.equal(count(db), 2);
  db.close();
});

test('判重保护：数值相同仍走原合并路径（保护不能误伤真重复）', () => {
  const db = fresh();
  const a = write(db, base({ title: '订单超时时间设置为 8000 毫秒' }));
  const b = write(db, base({ title: '订单超时时间设置为 8000 毫秒' }));
  assert.equal(a.action, 'added');
  assert.equal(b.action, 'merged', '同值同标题应合并回原条');
  assert.equal(a.id, b.id);
  assert.equal(count(db), 1);
  db.close();
});
