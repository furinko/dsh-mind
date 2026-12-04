import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';

function boot(liveSessions) {
  const tools = new Map();
  const handlers = new Map();
  const effects = [];
  const ctx = {
    get(name) {
      if (name === 'systemPrompt') return { section() { return () => {}; } };
      if (name === 'agents') return { get(id) { return liveSessions.has(id) ? { id } : undefined; } };
      return undefined;
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx);
  return { tools, handlers, effects };
}

function setup(t) {
  const postsDir = mkdtempSync(join(tmpdir(), 'mind-seat-integration-'));
  const before = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  process.env.MIND_INDEX_DB = ':memory:';
  process.env.MIND_POSTS_DIR = postsDir;
  const live = new Set(['root-session']);
  const h = boot(live);
  const rootArgs = { agent: { session: { id: 'root-session', header: {} } } };
  t.after(() => {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (before.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = before.db;
    if (before.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = before.posts;
    rmSync(postsDir, { recursive: true, force: true });
  });
  return { h, live, rootArgs };
}

async function openAndBind(h, rootArgs, seat = 'art-live') {
  assert.equal((await h.tools.get('org').execute({
    action: 'open', seat_id: seat, post_id: 'plugin-eng', project_id: 'repos',
  }, rootArgs)).ok, true);
  assert.equal((await h.tools.get('org').execute({ action: 'bind', seat_id: seat }, rootArgs)).ok, true);
}

test('生产入口：席位活性现场探测，agent/disposed 清除绑定而不改席位状态', async (t) => {
  const { h, live, rootArgs } = setup(t);
  await openAndBind(h, rootArgs);
  const org = h.tools.get('org');
  let list = await org.execute({ action: 'list' }, rootArgs);
  assert.equal(list.seats[0].bindingLive, true);
  assert.ok(list.seats[0].bound);

  live.delete('root-session');
  list = await org.execute({ action: 'list' }, rootArgs);
  assert.equal(list.seats[0].bindingLive, false);
  assert.equal(list.seats[0].bindingStale, true);
  assert.equal(list.seats[0].bound, null, '失效绑定不能继续冒充在线');

  const disposed = h.handlers.get('agent/disposed');
  assert.equal(typeof disposed, 'function', 'apply 必须注册 agent/disposed 清理');
  const stateBeforeDispose = list.seats[0].state;
  disposed({ agent: { session: { id: 'root-session' } } });
  list = await org.execute({ action: 'list' }, rootArgs);
  assert.equal(list.seats[0].bound, null);
  assert.equal(list.seats[0].state, stateBeforeDispose, '绑定清理不能改写席位 readiness');
});

test('生产入口：其他子代理不能解绑，根 Lead 可解绑且操作幂等', async (t) => {
  const { h, rootArgs } = setup(t);
  await openAndBind(h, rootArgs, 'art-unbind');
  const org = h.tools.get('org');
  const denied = await org.execute({ action: 'unbind', seat_id: 'art-unbind' }, {
    agent: { session: { id: 'other-child', header: { origin: 'subagent' } } },
  });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /只能|Lead|授权/);

  const first = await org.execute({ action: 'unbind', seat_id: 'art-unbind' }, rootArgs);
  assert.equal(first.ok, true, first.reason);
  const again = await org.execute({ action: 'unbind', seat_id: 'art-unbind' }, rootArgs);
  assert.equal(again.ok, true, again.reason);
});
