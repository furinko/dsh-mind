import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { createTempDir } from './helpers/temp-dir.js';

function boot(file) {
  const tools = new Map();
  const handlers = new Map();
  const sections = [];
  const effects = [];
  const routes = [];
  const ctx = {
    get(name) {
      if (name === 'systemPrompt') return { section(def) { sections.push(def); return () => {}; } };
      if (name === 'webServer') return { register(route) { routes.push(route); return () => {}; } };
      return undefined;
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx);
  return { tools, handlers, sections, effects, routes };
}

test('生产入口：status 与看板共享重复记忆体检，不写库，不自动广播', async () => {
  const dir = createTempDir('mind-health-integration-');
  const file = join(dir, 'mind.db');
  const beforeEnv = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  process.env.MIND_INDEX_DB = file;
  process.env.MIND_POSTS_DIR = join(dir, 'no-posts');
  const db = openIndex(file);
  for (let i = 0; i < 2; i += 1) {
    const result = write(db, {
      kind: 'fact', title: '重复部署规则', sourceType: 'verified', evidence: '核对过',
      ifWrong: '健康检查行为会不同', supports: [], scope: 'project:repos', skipDedup: true,
    });
    assert.equal(result.ok, true, result.reason);
  }
  db.close();
  const h = boot(file);
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = statSync(file);
    for (const caller of [{}, { agent: { session: { id: 'child', header: { origin: 'subagent', cwd: '/repos' } } } }]) {
      const status = await h.tools.get('status').execute({}, caller);
      assert.equal(status.health.summary.status, 'attention');
      assert.equal(status.health.summary.duplicates, 1);
      assert.doesNotMatch(JSON.stringify(status), /重复部署规则|project:repos/);
      assert.equal(status.access, undefined);
    }

    const catalog = h.sections.find((section) => section.name === 'mind:catalog').text();
    const lead = await h.tools.get('status').execute({}, { agent: { session: { id: 'lead', header: {} } } });
    assert.equal(lead.health.duplicates.count, 1);
    assert.equal(lead.health.duplicates.groups[0].n, 2);
    assert.match(lead.pending, /重复记忆/);
    assert.doesNotMatch(catalog, /重复记忆/);
    assert.doesNotMatch(catalog, /重复部署规则/, '全局告警不附其他项目的记忆标题');
    assert.match(lead.pending, /status/);

    const route = h.routes.find((item) => item.path === '/mind-board/snapshot');
    let payload;
    route.handler({ method: 'GET', url: '/mind-board/snapshot' }, {
      writeHead() {},
      end(body) { payload = JSON.parse(body); },
    });
    assert.equal(payload.memory.health.duplicates.count, 1);
    const after = statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (beforeEnv.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = beforeEnv.db;
    if (beforeEnv.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = beforeEnv.posts;
  }
});
