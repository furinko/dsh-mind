import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { formatPostCard } from '../src/posts.js';

function boot() {
  const tools = new Map();
  const handlers = new Map();
  const sections = [];
  const effects = [];
  const ctx = {
    get(name) {
      if (name === 'systemPrompt') return { section(def) { sections.push(def); return () => {}; } };
      if (name === 'skills') return { get: async () => undefined };
      return undefined;
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx);
  return { tools, handlers, sections, effects };
}

test('生产入口：项目交接由结构化状态进入目录与 continue，不依赖句式', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-handoff-integration-'));
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  process.env.MIND_INDEX_DB = join(dir, 'mind.db');
  process.env.MIND_POSTS_DIR = dir;
  writeFileSync(join(dir, 'plugin-eng.md'), formatPostCard({ id: 'plugin-eng', name: '负责人', identity: '负责交接', rules: ['写清交接'] }));
  const h = boot();
  const rootArgs = { agent: { session: { id: 'root', header: { cwd: 'C:/work/repos' } } } };
  const childArgs = { agent: { session: { id: 'child', header: { cwd: 'C:/work/repos', origin: 'subagent' } } } };
  try {
    const org = h.tools.get('org');
    assert.equal((await org.execute({ action: 'open', seat_id: 'owner', post_id: 'plugin-eng', project_id: 'repos' }, rootArgs)).ok, true);
    assert.equal((await org.execute({ action: 'project_open', project_id: 'repos', goal: '验证结构化交接', owner_seat_id: 'owner' }, rootArgs)).ok, true);

    const before = h.sections.find((section) => section.name === 'mind:catalog').text(rootArgs);
    assert.match(before, /验证结构化交接/);
    assert.match(before, /交接.*未记录|下一步.*未记录/);

    const denied = await org.execute({
      action: 'project_handoff', project_id: 'repos', summary: '越权写入', next_action: '不应发生',
    }, childArgs);
    assert.equal(denied.ok, false);

    const written = await org.execute({
      action: 'project_handoff', project_id: 'repos', summary: 'P6 已完成', next_action: '实现项目交接结构',
      source_ref: '8249394',
    }, rootArgs);
    assert.equal(written.ok, true, written.reason);

    const after = h.sections.find((section) => section.name === 'mind:catalog').text(rootArgs);
    assert.match(after, /P6 已完成/);
    assert.match(after, /实现项目交接结构/);
    let injected = 0;
    let guarded = 0;
    h.handlers.get('agent/inbox/inserted')?.({
      agent: {
        id: 'ordinary-child', session: { id: 'ordinary-child', header: { origin: 'subagent' } },
        inject() { injected++; }, ctx: { tools: { guard() { guarded++; return () => {}; } } },
      },
      message: { content: [{ type: 'text', text: '继续' }] },
    });
    assert.equal(injected, 0, '交接展示不依赖用户句式或原始输入词面预注入');
    assert.equal(guarded, 0, '普通子代理也不能被讨论只读 guard 误伤');

    const context = await h.tools.get('recall').execute({ mode: 'continue' }, rootArgs);
    assert.equal(context.project.handoffSummary, 'P6 已完成');
    assert.equal(context.project.nextAction, '实现项目交接结构');
    assert.deepEqual(context.gaps, []);
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
    rmSync(dir, { recursive: true, force: true });
  }
});
