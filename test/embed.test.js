import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { recall } from '../src/recall.js';
import { serialize, deserialize, cosine, createEmbedder, embedMissing } from '../src/embed.js';

const viewer = { member: 'lead', projects: ['gameX'], lead: false };

const base = (over = {}) => ({
  kind: 'fact',
  sourceType: 'verified',
  evidence: '实测',
  ifWrong: '我会算错',
  supports: [],
  scope: 'project:gameX',
  ...over,
});

test('向量序列化往返：Float32 精度不丢', () => {
  const v = Float32Array.from([0.5, -1.25, 3]);
  const back = deserialize(serialize(v));
  assert.equal(back.length, 3);
  assert.deepEqual([...back], [...v]);
});

test('向量坏数据不抛：空/长度非 4 的倍数返回 null', () => {
  assert.equal(deserialize(null), null);
  assert.equal(deserialize(Buffer.alloc(0)), null);
  assert.equal(deserialize(Buffer.alloc(3)), null);
});

test('余弦：同向 1、反向 -1、维度不符 -1', () => {
  assert.equal(cosine(Float32Array.from([1, 0]), Float32Array.from([1, 0])), 1);
  assert.equal(cosine(Float32Array.from([1, 0]), Float32Array.from([-1, 0])), -1);
  assert.equal(cosine(Float32Array.from([1, 0]), Float32Array.from([1, 0, 0])), -1);
});

test('embedder：端点或模型缺一个就返回 null（不是"能创建但一调就抛"）', () => {
  assert.equal(createEmbedder({ endpoint: '', model: 'x' }), null);
  assert.equal(createEmbedder({ endpoint: 'http://127.0.0.1:1/v1', model: '' }), null);
  assert.notEqual(createEmbedder({ endpoint: 'http://127.0.0.1:1/v1', model: 'x' }), null);
});

test('embedMissing：补齐缺失向量，已有向量不重算', async () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ title: '单帧 CPU 预算 8 毫秒' }));
  const embedder = { model: 'fake', embed: async (texts) => texts.map(() => Float32Array.from([1, 0])) };

  const first = await embedMissing(db, embedder, { limit: 10 });
  assert.equal(first.embedded, 1);
  assert.equal(first.remaining, 0);

  const second = await embedMissing(db, embedder, { limit: 10 });
  assert.equal(second.embedded, 0, '已有向量不应重算');
  const row = db.prepare('SELECT embed_model FROM b_items WHERE id = ?').get(a.id);
  assert.equal(row.embed_model, 'fake');
  db.close();
});

test('语义通道：词面零命中时靠向量捞回（这是它唯一该干的事）', () => {
  const db = openIndex(':memory:');
  const a = write(db, base({ title: '单帧 CPU 预算 8 毫秒', body: '目标 60fps' }));
  // 直接写向量，模拟 embedMissing 已完成
  db.prepare('UPDATE b_items SET embedding = ?, embed_model = ? WHERE id = ?')
    .run(serialize([1, 0]), 'fake', a.id);

  // 查询与正文没有任何共享 bigram
  const without = recall(db, { query: '帧时间够不够', limit: 5, viewer });
  assert.equal(without.items.length, 0, '没有向量时应当零命中（词面确实对不上）');

  const withVec = recall(db, { query: '帧时间够不够', limit: 5, viewer, queryVector: Float32Array.from([1, 0]) });
  assert.equal(withVec.items.length, 1);
  assert.equal(withVec.items[0].id, a.id);
  db.close();
});
