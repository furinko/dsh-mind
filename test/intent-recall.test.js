import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { bindSeat, openSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { openIntent } from '../src/intents.js';
import { createTempDir } from './helpers/temp-dir.js';

function boot() {
  const tools = new Map();
  const handlers = new Map();
  const sections = [];
  const effects = [];
  const ctx = {
    get(name) {
      if (name === 'systemPrompt') return { section(def) { sections.push(def); return () => {}; } };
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

test('生产入口：确定性续接与受约束 recall，不再注册词面预注入', async () => {
  const dir = createTempDir('mind-intent-recall-');
  const file = join(dir, 'mind.db');
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  process.env.MIND_INDEX_DB = file;
  process.env.MIND_POSTS_DIR = join(dir, 'no-posts');
  const db = openIndex(file);
  openSeat(db, { seat_id: 'owner', post_id: 'plugin-eng', project_id: 'repos' });
  openProject(db, { project_id: 'repos', goal: '完成项目续接', owner_seat_id: 'owner' });
  const intent = openIntent(db, {
    title: '完成召回规划', criteria: '通过生产测试', projectId: 'repos',
    callerIsLead: true, callerSessionId: 'root',
  });
  assert.equal(intent.ok, true);
  const progress = write(db, {
    kind: 'fact', title: '上次进度已完成检索接口', body: '下一步接入权限',
    sourceType: 'verified', evidence: '核对过', ifWrong: '续接行为会不同', supports: [], scope: 'project:repos',
  });
  const pinned = write(db, {
    kind: 'preference', title: '用户钉住的部署红线', sourceType: 'user-stated', evidence: '别忘',
    ifWrong: '会漏掉用户要求', supports: [], scope: 'project:repos', pinned: true,
  });
  const other = write(db, {
    kind: 'fact', title: '外部项目私有进度', sourceType: 'verified', evidence: '核对过',
    ifWrong: '权限行为会不同', supports: [], scope: 'project:other',
  });
  assert.ok(progress.ok && pinned.ok && other.ok);
  db.close();

  const h = boot();
  const rootArgs = { agent: { session: { id: 'root', header: { cwd: 'C:/work/repos' } } } };
  const childArgs = { agent: { session: { id: 'child', header: { cwd: 'C:/work/repos', origin: 'subagent' } } } };
  try {
    let injected = 0;
    let guarded = 0;
    h.handlers.get('agent/inbox/inserted')?.({
      agent: {
        id: 'ordinary-child', session: { id: 'ordinary-child', header: { origin: 'subagent' } },
        inject() { injected++; }, ctx: { tools: { guard() { guarded++; return () => {}; } } },
      },
      message: { content: [{ type: 'text', text: '完成项目续接' }] },
    });
    assert.equal(injected, 0, '原始输入不再触发词面预注入');
    assert.equal(guarded, 0, '非讨论任务不安装只读 guard');
    const catalog = h.sections.find((section) => section.name === 'mind:catalog').text(rootArgs);
    assert.match(catalog, /当前上下文/);
    assert.match(catalog, /完成项目续接/);
    assert.match(catalog, /完成召回规划/);
    assert.match(catalog, /用户钉住的部署红线/);

    const recall = h.tools.get('recall');
    const personal = await h.tools.get('remember').execute({
      kind: 'fact', title: '个人待核对清单', scope: 'seat:lead',
      sourceType: 'verified', evidence: '已核对', ifWrong: '清单会变化', supports: [],
    }, rootArgs);
    const docs = h.tools.get('document');
    const doc = await docs.execute({ op: 'write', scope: 'seat:lead', title: '笔记', body: '待补充' }, rootArgs);
    assert.ok(personal.ok && doc.ok);
    assert.deepEqual((await recall.execute({ ids: [personal.id] }, childArgs)).denied, [personal.id]);
    assert.equal((await docs.execute({ op: 'read', id: doc.id }, childArgs)).ok, false);
    for (const scope of ['seat:lead', 'member:lead', 'project:other']) {
      const denied = await docs.execute({ op: 'write', scope, title: '笔记', body: '越界' }, childArgs);
      assert.equal(denied.ok, false, scope);
    }
    assert.equal((await docs.execute({ op: 'read', id: doc.id }, rootArgs)).doc.body, '待补充');
    const local = { op: 'write', scope: 'project:repos', title: '清单', body: '初稿' };
    assert.equal((await docs.execute(local, {})).ok, false);
    assert.equal((await docs.execute(local, childArgs)).ok, false);
    assert.equal((await recall.execute({ mode: 'continue' }, childArgs)).ok, false);
    assert.deepEqual((await recall.execute({ ids: [progress.id] }, childArgs)).denied, [progress.id]);
    const bindings = openIndex(file);
    try {
      bindSeat(bindings, { seat_id: 'owner', sessionId: 'child' });
      openSeat(bindings, { seat_id: 'operator', post_id: 'plugin-eng', project_id: 'repos' });
      bindSeat(bindings, { seat_id: 'operator', sessionId: 'operator-session' });
    } finally { bindings.close(); }
    const added = await docs.execute(local, childArgs);
    assert.equal(added.action, 'added');
    assert.equal((await docs.execute({ ...local, body: '修订' }, childArgs)).action, 'updated');
    const check = openIndex(file);
    try {
      assert.deepEqual(check.prepare('SELECT doc_id, replaced_by FROM b_doc_revisions').all()
        .map(r => [r.doc_id, r.replaced_by]), [[added.id, 'child']]);
      assert.equal(check.prepare('SELECT owner FROM b_docs WHERE id = ?').get(added.id).owner, 'owner');
    } finally { check.close(); }
    const context = await recall.execute({ mode: 'continue', reason: '继续当前项目' }, rootArgs);
    assert.equal(context.ok, true, context.reason);
    assert.equal(context.project.goal, '完成项目续接');
    assert.deepEqual(context.tasks.map((task) => task.id), [intent.id]);
    assert.equal(context.memory.find((item) => item.id === progress.id).body, '下一步接入权限');

    const operator = { agent: { session: { id: 'operator-session', header: { origin: 'subagent' } } } };
    const childContext = await recall.execute({ mode: 'continue' }, operator);
    assert.deepEqual(childContext.tasks, [], '普通成员看不到未指派给自己的任务');
    assert.ok(childContext.memory.some((item) => item.id === progress.id));

    assert.equal((await recall.execute({ need: false }, childArgs)).skipped, true);
    assert.equal((await recall.execute({ query: '部署', projects: ['other'] }, childArgs)).ok, false);
    assert.equal((await recall.execute({ query: '部署', member: 'lead' }, childArgs)).ok, false);
    const denied = await recall.execute({ ids: [other.id] }, childArgs);
    assert.deepEqual(denied.denied, [other.id]);
    assert.equal(denied.items.length, 0);
    const leadRead = await recall.execute({ ids: [other.id] }, rootArgs);
    assert.equal(leadRead.items.length, 1, '根 Lead 仍可读全组织');
  } finally {
    for (const dispose of h.effects) {
      try { dispose?.(); } catch { /* 测试清理 */ }
    }
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
  }
});
