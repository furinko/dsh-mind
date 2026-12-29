#!/usr/bin/env node
// 装机 SDK、两个真实 Agent 和一个离线合成适配器。所有会话、岗位和记忆均在临时目录。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const sdkDir = process.env.DSH_SDK_ROOT;
if (!sdkDir) throw new Error('请指定打包安装的 DSH_SDK_ROOT');
const base = join(sdkDir, 'package.json');
const sdk = createRequire(base);
const { Context } = sdk('@deepseek-ai/cordis');
const { Loader } = sdk('@deepseek-ai/cordis-plugin-loader');
const { TypertRegistry } = sdk('@deepseek-ai/dsh-typert-registry');
const { LlmAdapter, createUserMessage } = sdk('@deepseek-ai/dsh-llm');
const root = mkdtempSync(join(tmpdir(), 'mind-lead-sdk-'));
Object.assign(process.env, { DSH_HOME: root, MIND_INDEX_DB: join(root, 'test.db'), MIND_POSTS_DIR: join(root, 'posts'),
  MIND_EMBED_ENDPOINT: '', MIND_EMBED_MODEL: '' });

const ctx = new Context();
new Loader(ctx, { baseUrl: pathToFileURL(base).href });
new TypertRegistry(ctx);
const route = { provider: 'fixture', model: 'offline' };
const original = '私聊偏好是先给结论再列明核对过程。';
let calls = 0, current, checked = false;
class Local extends LlmAdapter {
  async listModels() { return [{ provider: route.provider, id: route.model, name: 'offline' }]; }
  async *stream(request) {
    if (++calls === 2) {
      const raw = JSON.stringify([request.system, request.messages]);
      assert.match(raw, /尚有 2 条私聊消息待回顾/);
      assert.ok(!raw.includes(original), '不能预先注入旧原文');
      const exec = { agent: current, signal: new AbortController().signal };
      const recall = args => ctx.tools.get('recall', current).execute(args, exec);
      const batch = await recall({ mode: 'private_pending' });
      assert.equal(batch.messages?.[0]?.text, original, JSON.stringify(batch));
      const ids = batch.messages.map(m => m.id);
      const receipt = await ctx.tools.get('remember', current).execute({ private_review: { ids, memories: [
        { source: ids[0], kind: 'preference', summary: '私聊先讲结论', quote: '先给结论' },
      ] } }, exec);
      assert.equal(receipt.reviewed, 2, JSON.stringify(receipt));
      assert.equal((await recall({ mode: 'private', query: '结论' })).items.length, 1);
      assert.ok((await recall({ mode: 'private_pending' })).messages.every(m => !ids.includes(m.id)));
      checked = true;
    }
    const block = { type: 'text', text: '合成答复' };
    yield { type: 'block-start', index: 0, blockType: block.type };
    yield { type: 'text-delta', index: 0, text: block.text };
    yield { type: 'block-end', index: 0, block };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}
async function use(mod, config = {}) {
  const fiber = ctx.plugin(mod.default ?? mod, config);
  await fiber;
  if (fiber.error) throw fiber.error;
}
try {
  const useSdk = (name, config) => use(sdk('@deepseek-ai/dsh-' + name), config);
  await useSdk('fs-local', { cwd: root });
  await useSdk('session-persistence-jsonl', { root: join(root, 'logs'), compression: 'none' });
  for (const id of ['llm','session-store','session-data-persisted','session-projection','agent','system-prompt',
    'tools','tool-registry-native','agent-loop','working-directory']) await useSdk(id);
  ctx.llm.registerAdapter([route.provider], new Local());
  ctx.provide('webServer', { register: () => () => {} });
  const { apply, inject } = await import('../src/index.js');
  await use({ name: 'mind-review-check', inject, apply(ctx) { apply(ctx); } });
  for (const text of [original, '今天继续']) {
    const sessionId = randomUUID();
    const handle = await ctx.agents.create({ sessionId, agentOptions: route, meta: { cwd: root } });
    try {
      current = handle.agent;
      current.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }));
      await current.whenIdle();
    } finally { await handle.dispose(); }
    assert.equal(ctx.sessions.get(sessionId), undefined);
  }
  const db = new DatabaseSync(process.env.MIND_INDEX_DB, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM b_lead_messages').get().n, 4);
    assert.equal(db.prepare('SELECT count(*) n FROM b_learning_events').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM b_items').get().n, 0);
    assert.ok(checked);
    assert.equal(calls, 2);
  } finally { db.close(); }
  console.log('Lead 私聊离线验收通过，两个根会话各一次合成响应，旧会话已关闭，原文按需回读，后台零调用。');
} finally {
  try { await ctx.fiber.dispose(); }
  finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
}
