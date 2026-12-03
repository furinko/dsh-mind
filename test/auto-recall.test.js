import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';

function boot() {
  const tools = new Map();
  const handlers = new Map();
  const effects = [];
  const logs = [];
  const ctx = {
    get(name) {
      if (name === 'systemPrompt') return { section() { return () => {}; } };
      return undefined;
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
    },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  apply(ctx);
  return { tools, handlers, effects, logs };
}

const userMessage = (text, id = 'u-1') => ({
  id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
});

test('生产入口：用户输入触发一次 durable recall 注入，自己的消息不递归', async () => {
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  const postsDir = mkdtempSync(join(tmpdir(), 'mind-auto-recall-posts-'));
  process.env.MIND_INDEX_DB = ':memory:';
  process.env.MIND_POSTS_DIR = postsDir;
  const h = boot();
  try {
    const written = await h.tools.get('remember').execute({
      kind: 'fact', title: '部署前必须跑一致性备份', body: '正文不自动注入',
      sourceType: 'verified', evidence: '核对过', ifWrong: '会没有回退点',
      supports: [], scope: 'project:repos',
    }, {});
    assert.equal(written.ok, true, written.reason);

    const handler = h.handlers.get('agent/inbox/inserted');
    assert.equal(typeof handler, 'function', 'apply 必须订阅真实 inbox 入口');
    const injected = [];
    const agent = {
      session: { id: 'session-root', header: { id: 'session-root', cwd: 'C:/work/repos' } },
      inject(message) { injected.push(message); },
    };
    handler({ agent, message: userMessage('请检查一致性备份流程') });
    assert.equal(injected.length, 1, '当前用户输入应产生一条召回上下文');
    assert.equal(injected[0].role, 'user');
    assert.equal(injected[0].source.kind, 'dsh-mind');
    assert.equal(injected[0].source.form, 'recall');
    assert.match(injected[0].content[0].text, /部署前必须跑一致性备份/);
    assert.match(injected[0].content[0].text, new RegExp(written.id));
    assert.doesNotMatch(injected[0].content[0].text, /正文不自动注入/);

    handler({ agent, message: injected[0] });
    assert.equal(injected.length, 1, 'mind 自己的注入不得再次触发召回');
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
    rmSync(postsDir, { recursive: true, force: true });
  }
});

test('生产入口：根 Lead 能自动召回其他项目岗位经验，未绑子会话不继承', async () => {
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  const postsDir = mkdtempSync(join(tmpdir(), 'mind-auto-recall-lead-'));
  process.env.MIND_INDEX_DB = ':memory:';
  process.env.MIND_POSTS_DIR = postsDir;
  const h = boot();
  try {
    const rootArgs = { agent: { session: { id: 'root', header: { id: 'root', cwd: 'C:/work/repos' } } } };
    const opened = await h.tools.get('org').execute({
      action: 'open', seat_id: 'art', post_id: 'plugin-eng', project_id: 'other',
    }, rootArgs);
    assert.equal(opened.ok, true, opened.reason);
    const written = await h.tools.get('remember').execute({
      kind: 'lesson', title: '跨项目岗位经验需要自动露出', sourceType: 'verified', evidence: '核对过',
      ifWrong: '根会话会漏掉岗位经验', supports: [], scope: 'post:plugin-eng',
    }, {});
    assert.equal(written.ok, true, written.reason);

    const handler = h.handlers.get('agent/inbox/inserted');
    const rootInjected = [];
    const rootAgent = {
      session: rootArgs.agent.session,
      inject(message) { rootInjected.push(message); },
    };
    handler({ agent: rootAgent, message: userMessage('请找岗位经验') });
    assert.equal(rootInjected.length, 1);
    assert.match(rootInjected[0].content[0].text, /跨项目岗位经验需要自动露出/);

    const childInjected = [];
    const childAgent = {
      session: { id: 'child', header: { id: 'child', cwd: 'C:/work/other', origin: 'subagent' } },
      inject(message) { childInjected.push(message); },
    };
    handler({ agent: childAgent, message: userMessage('请找岗位经验', 'u-child') });
    assert.equal(childInjected.length, 0, '未绑子代理不能继承 Lead 的全组织视角');
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
    rmSync(postsDir, { recursive: true, force: true });
  }
});

test('生产入口：零命中与低信息输入都不制造噪声', async () => {
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  const postsDir = mkdtempSync(join(tmpdir(), 'mind-auto-recall-empty-'));
  process.env.MIND_INDEX_DB = ':memory:';
  process.env.MIND_POSTS_DIR = postsDir;
  const h = boot();
  try {
    const seeded = await h.tools.get('remember').execute({
      kind: 'fact', title: '继续执行部署流程', sourceType: 'verified', evidence: '核对过',
      ifWrong: '召回行为会不同', supports: [], scope: 'project:repos',
    }, {});
    assert.equal(seeded.ok, true, seeded.reason);
    const handler = h.handlers.get('agent/inbox/inserted');
    const injected = [];
    const agent = {
      session: { id: 'session-empty', header: { id: 'session-empty', cwd: 'C:/work/repos' } },
      inject(message) { injected.push(message); },
    };
    handler({ agent, message: userMessage('没有任何记忆的输入') });
    assert.equal(injected.length, 0);
    handler({ agent, message: userMessage('好的。继续吧', 'u-ack') });
    assert.equal(injected.length, 0, '低信息输入不能拿“继续”去命中部署流程');
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
    rmSync(postsDir, { recursive: true, force: true });
  }
});
