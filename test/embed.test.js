import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { recall } from '../src/recall.js';
import {
  serialize, deserialize, cosine, createEmbedder, embedMissing, embedItems,
  embeddingStatus, createEmbeddingScheduler, resetEmbedRuntime,
} from '../src/embed.js';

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

test('正文合并改版会作废旧向量；embedItems 按新正文重算后语义召回才按新内容命中', async () => {
  resetEmbedRuntime();
  const db = openIndex(':memory:');
  try {
    const calls = [];
    const embedder = {
      model: 'fake-v1',
      embed: async (texts) => {
        calls.push(...texts);
        return texts.map((t) => Float32Array.from(t.includes('扩展后的第二版正文') ? [0, 1] : [1, 0]));
      },
    };
    const first = write(db, base({ title: '同一标题的约束', body: '第一版正文' }));
    assert.equal(first.action, 'added');
    assert.equal((await embedItems(db, embedder, [first.id])).embedded, 1);
    assert.ok(db.prepare('SELECT embedding FROM b_items WHERE id = ?').get(first.id).embedding);

    // 合并且正文没变（只补 supports）：不得作废已有向量。
    const sameBody = write(db, base({ title: '同一标题的约束', body: '第一版正文', supports: ['extra'] }));
    assert.equal(sameBody.action, 'merged');
    assert.ok(db.prepare('SELECT embedding FROM b_items WHERE id = ?').get(first.id).embedding, '正文未变不应清向量');

    // 合并进更完整的正文（旧正文是它的子串）：旧向量立刻作废。
    const merged = write(db, base({ title: '同一标题的约束', body: '第一版正文，扩展后的第二版正文' }));
    assert.equal(merged.action, 'merged');
    let row = db.prepare('SELECT embedding, embed_model FROM b_items WHERE id = ?').get(first.id);
    assert.equal(row.embedding, null);
    assert.equal(row.embed_model, null);
    const before = recall(db, {
      query: '语义查询', limit: 5, viewer, queryVector: Float32Array.from([0, 1]),
    });
    assert.equal(before.items.length, 0, '旧向量已作废，新向量补算前不得按旧内容命中');

    const again = await embedItems(db, embedder, [first.id]);
    assert.equal(again.embedded, 1);
    assert.ok(calls.at(-1).includes('扩展后的第二版正文'), '重算必须喂新正文');
    row = db.prepare('SELECT embedding, embed_model FROM b_items WHERE id = ?').get(first.id);
    assert.ok(row.embedding);
    assert.equal(row.embed_model, 'fake-v1');
    const after = recall(db, {
      query: '语义查询', limit: 5, viewer, queryVector: Float32Array.from([0, 1]),
    });
    assert.equal(after.items[0].id, first.id, '新向量应能按新内容被语义召回');
  } finally {
    db.close();
    resetEmbedRuntime();
  }
});

test('embedItems 竞态：等 provider 时正文被改写，旧响应不得写回过期向量', async () => {
  resetEmbedRuntime();
  const db = openIndex(':memory:');
  try {
    const a = write(db, base({ title: '竞态条目', body: '第一版' }));
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const embedder = {
      model: 'fake-race',
      embed: async (texts) => {
        await gate;
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    const pending = embedItems(db, embedder, [a.id]);
    await new Promise((resolve) => setImmediate(resolve));
    // provider 还在途中，正文被合并改长：向量已作废。
    const merged = write(db, base({ title: '竞态条目', body: '第一版，第二版新增内容' }));
    assert.equal(merged.action, 'merged');
    release();
    const out = await pending;
    assert.equal(out.embedded, 0);
    assert.equal(out.skipped, 1);
    const row = db.prepare('SELECT embedding, embed_model FROM b_items WHERE id = ?').get(a.id);
    assert.equal(row.embedding, null, '过期响应不得写回');
    assert.equal(row.embed_model, null);
  } finally {
    db.close();
    resetEmbedRuntime();
  }
});

test('调度器：写入后增量补向量；provider 失败留状态与日志，恢复后周期回填自动补齐', async () => {
  resetEmbedRuntime();
  const db = openIndex(':memory:');
  try {
    let healthy = false;
    const warnings = [];
    const embedder = {
      model: 'fake-v1',
      embed: async (texts) => {
        if (!healthy) throw new Error('provider down');
        return texts.map(() => Float32Array.from([1, 0]));
      },
    };
    const scheduler = createEmbeddingScheduler(db, embedder, {
      logger: { warn: (message) => warnings.push(message) }, retryMs: 25,
    });
    scheduler.start();
    try {
      const a = write(db, base({ title: '调度器新写入条目' }));
      const failed = await scheduler.schedule([a.id]);
      assert.equal(failed.failed, 1);
      let status = embeddingStatus(db, embedder);
      assert.equal(status.enabled, true);
      assert.equal(status.model, 'fake-v1');
      assert.equal(status.pending, 1);
      assert.match(status.lastError, /provider down/);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /向量补算失败 1 条/);
      assert.equal(recall(db, {
        query: '完全无关的查询', limit: 5, viewer, queryVector: Float32Array.from([1, 0]),
      }).items.length, 0, '失败条目应保持缺向量');

      healthy = true;
      // 不手动调用 backfill：等周期回填自己把失败条目救回来。
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        status = embeddingStatus(db, embedder);
        if (status.pending === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(status.pending, 0, '周期回填应补齐失败条目');
      assert.equal(status.lastError, null);
      assert.ok(status.lastSuccessAt, '成功后应记录 lastSuccessAt');
      const hit = recall(db, {
        query: '完全无关的查询', limit: 5, viewer, queryVector: Float32Array.from([1, 0]),
      });
      assert.equal(hit.items[0].id, a.id);
    } finally {
      scheduler.stop();
    }

    // 未启用时如实报告 enabled=false，不伪装成语义在线。
    const off = embeddingStatus(db, null);
    assert.equal(off.enabled, false);
    assert.equal(off.model, null);
  } finally {
    db.close();
    resetEmbedRuntime();
  }
});
