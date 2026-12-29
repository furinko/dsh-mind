/**
 * M1 记忆写入闸门回归：工具层关闭 origin='event' 自报豁免 ifWrong。
 *
 * 回归判据：
 * - remember 单条 / 批量 items / correct patch 传 origin（event 或其它）与未传完全一致；
 * - 内部 replay 路径与 memory.write 直接 origin 契约保持不变；
 * - 工具入口经唯一白名单 helper 收敛，不直传原始 args/patch。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { applyEvent } from '../src/replay.js';
import { stripComments } from './helpers/source-scan.js';
import { createTempDir } from './helpers/temp-dir.js';

function fakeHost() {
  const tools = new Map();
  const handlers = new Map();
  const effects = [];
  const logs = [];
  const services = {
    systemPrompt: { section() { return () => {}; } },
  };
  const ctx = {
    profileDir: '.',
    get(name) { return services[name]; },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    on(ev, fn) {
      handlers.set(ev, fn);
      return () => handlers.delete(ev);
    },
    effect(fn) { effects.push(fn()); return fn; },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  return { ctx, tools, handlers, effects, logs };
}

const booted = [];

function boot(dbFile = ':memory:') {
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  process.env.MIND_INDEX_DB = dbFile;
  delete process.env.MIND_POSTS_DIR;
  const host = fakeHost();
  apply(host.ctx);
  host.dbFile = dbFile;
  booted.push(host);
  return host;
}

after(async () => {
  for (const host of booted) {
    for (const dispose of [...host.effects].reverse()) {
      try { await dispose?.(); } catch { /* 已释放或收尾异常不掩盖断言 */ }
    }
  }
});

const base = (over = {}) => ({
  kind: 'fact',
  title: '写入闸门回归条目',
  sourceType: 'verified',
  evidence: '核对过',
  ifWrong: '这条若是错的，行为会不同',
  supports: [],
  ...over,
});

const withoutIfWrong = (over = {}) => {
  const input = base(over);
  delete input.ifWrong;
  return input;
};

function rowsOf(dbFile, sql = 'SELECT * FROM b_items ORDER BY rowid', ...params) {
  const side = new DatabaseSync(dbFile);
  try {
    return side.prepare(sql).all(...params).map((row) => ({ ...row }));
  } finally {
    side.close();
  }
}

/** 跨库比对存储结果时去掉随机生成的 id 与时间戳，其余逐列比较。 */
function stableRow(row) {
  const { id, created_at: _createdAt, updated_at: _updatedAt, ...rest } = row;
  return rest;
}

function seedLegacyEvent(host, { id, title, sessionId }) {
  const handler = host.handlers.get('session/event');
  assert.ok(handler, 'apply 必须注册 session/event');
  handler({ header: { id: sessionId } }, {
    seq: 1,
    time: 1_700_000_000_000,
    type: 'mind/item-asserted',
    data: {
      id, kind: 'fact', title, body: title, sourceType: 'verified', evidence: '历史事件', scope: 'org',
    },
  });
  assert.ok(rowsOf(host.dbFile, 'SELECT * FROM b_items WHERE id = ?', id).length === 1,
    '历史事件应通过 replay 落库');
  assert.equal(host.logs.some((m) => String(m).includes('replay failed')), false, '历史事件重放不得失败');
}

const caller = { agent: { session: { id: 'editor', header: {} } } };

test('M1-a【生产入口】remember 单条自报 origin（event 或其它）不豁免 ifWrong', async () => {
  const dir = createTempDir('mind-m1-single-');
  const dbFile = join(dir, 'idx.db');
  const h = boot(dbFile);
  const remember = h.tools.get('remember');

  for (const [i, origin] of ['event', 'extract', 'manual', 'whatever'].entries()) {
    const r = await remember.execute({
      ...withoutIfWrong({ title: `单条缺反事实自报来源${i}` }), origin,
    }, caller);
    assert.equal(r.ok, false, `origin=${origin} 不得豁免 ifWrong`);
    assert.equal(r.action, 'rejected', `origin=${origin}`);
    assert.match(r.reason, /缺 ifWrong/, `origin=${origin} 的理由必须与未传 origin 一致`);
    assert.equal(Object.hasOwn(r, 'id'), false, '被拒回执不得携带 id');
  }

  const blank = await remember.execute({
    ...base({ title: '单条空白反事实自报来源', ifWrong: '   ' }), origin: 'event',
  }, caller);
  assert.equal(blank.ok, false);
  assert.equal(blank.action, 'rejected');
  assert.match(blank.reason, /缺 ifWrong/);
  assert.equal(rowsOf(dbFile).length, 0, '被拒条目不得落库');
});

test('M1-b【生产入口】remember 单条带合法 ifWrong 时 origin 被剥离，回执与存储和未传 origin 一致', async () => {
  const dir = createTempDir('mind-m1-single-parity-');
  const dbWithOrigin = join(dir, 'with-origin.db');
  const dbControl = join(dir, 'control.db');
  const hWith = boot(dbWithOrigin);
  const hControl = boot(dbControl);
  const input = base({
    title: '带合法反事实时自报来源不改变写入',
    scope: 'project:alpha',
    body: '正文完整保留',
    evidence: '逐字证据',
    sourceRef: 'cmd:m1',
    supports: ['task-m1'],
    outcome: 'success',
    precondition: '写入前核对',
    exception: '只读场景不适用',
    steps: ['第一步', '第二步'],
    toolVersion: '1.0',
    toolVerifyAt: 1234567890,
  });

  const withOrigin = await hWith.tools.get('remember').execute({ ...input, origin: 'event' }, caller);
  const control = await hControl.tools.get('remember').execute(input, caller);
  assert.equal(withOrigin.ok, true, withOrigin.reason);
  assert.equal(control.ok, true, control.reason);
  assert.deepEqual(
    { ok: withOrigin.ok, action: withOrigin.action, trust: withOrigin.trust },
    { ok: control.ok, action: control.action, trust: control.trust },
  );
  assert.deepEqual(Object.keys(withOrigin), Object.keys(control), '回执字段集合一致');

  const storedWith = rowsOf(dbWithOrigin, 'SELECT * FROM b_items WHERE id = ?', withOrigin.id)[0];
  const storedControl = rowsOf(dbControl, 'SELECT * FROM b_items WHERE id = ?', control.id)[0];
  assert.ok(storedWith && storedControl);
  assert.deepEqual(stableRow(storedWith), stableRow(storedControl), '除生成 id/时间戳外存储逐列一致');
  assert.equal(storedWith.if_wrong, input.ifWrong);
  assert.equal(storedWith.source_type, input.sourceType);
  assert.equal(storedWith.trust, 'A');
  assert.equal(storedWith.tool_verify_at, 1234567890, '单条 remember 的 toolVerifyAt 必须落 tool_verify_at，不得被白名单静默丢弃');
  assert.equal(storedControl.tool_verify_at, 1234567890, '对照组同样落 tool_verify_at');

  // 额外内部字段（id/skipDedup/now）同样被白名单剥离：行为等同未传。
  const again = await hControl.tools.get('remember').execute({
    ...input, origin: 'event', id: 'i_forced', skipDedup: true, now: 1,
  }, caller);
  assert.equal(again.ok, true, again.reason);
  assert.equal(again.action, 'merged', 'skipDedup 被剥离后仍走正常查重合并');
  assert.equal(again.id, control.id, 'id 被剥离后不得强制造 id');
  assert.equal(rowsOf(dbControl).length, 1, '不得新增行');
});

test('M1-c【生产入口】remember 批量逐项：自报 origin 无 ifWrong 被拒，有合法 ifWrong 带 origin 成功', async () => {
  const dir = createTempDir('mind-m1-batch-');
  const dbFile = join(dir, 'mixed.db');
  const dbControl = join(dir, 'control.db');
  const h = boot(dbFile);
  const hControl = boot(dbControl);
  const remember = h.tools.get('remember');
  // owner 是旧 writeBatch 明确写入的字段（project:<id> 还会投影到 b_vocab），合法项与对照项都必须携带。
  const valid = base({
    title: '批量带合法反事实与事件来源',
    scope: 'post:plugin-eng',
    owner: 'project:alpha',
    body: '批量正文',
  });

  const out = await remember.execute({
    items: [
      {
        ...withoutIfWrong({ title: '批量自报事件缺反事实' }),
        origin: 'event', id: 'i_batch_forced', skipDedup: true,
      },
      {
        ...valid, origin: 'event', id: 'i_batch_forced_valid', skipDedup: true, now: 1,
        precondition: '不应透传', exception: '不应透传',
        steps: ['不应透传'], toolVersion: '9.9', toolVerifyAt: 9876543210,
      },
      { ...withoutIfWrong({ title: '批量自报手写缺反事实' }), origin: 'manual' },
      { ...withoutIfWrong({ title: '批量空白反事实自报事件' }), ifWrong: '   ', origin: 'event' },
    ],
  }, caller);

  assert.equal(out.results.length, 4);
  assert.deepEqual(out.results.map((r) => [r.ok, r.action]), [
    [false, 'rejected'], [true, 'added'], [false, 'rejected'], [false, 'rejected'],
  ]);
  for (const index of [0, 2, 3]) {
    assert.match(out.results[index].reason, /缺 ifWrong/, `第 ${index} 项理由必须含缺 ifWrong`);
    assert.equal(Object.hasOwn(out.results[index], 'id'), false, `被拒项 ${index} 不得带 id`);
    assert.equal(out.results[index].attempt, 1);
  }
  assert.notEqual(out.results[1].id, 'i_batch_forced_valid', '批量 item 的 id 不得透传');
  assert.deepEqual(out.summary, {
    total: 4,
    added: 1,
    merged: 0,
    rejected: 3,
    dropped: [
      { claim: '批量自报事件缺反事实', reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 },
      { claim: '批量自报手写缺反事实', reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 },
      { claim: '批量空白反事实自报事件', reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 },
    ],
  });

  const rows = rowsOf(dbFile);
  assert.equal(rows.length, 1, '批量只写入合法的那一条');
  assert.equal(rows[0].title, valid.title);
  assert.equal(rows[0].if_wrong, valid.ifWrong);
  assert.equal(rows[0].owner, 'project:alpha', '批量合法项必须保留旧 writeBatch 会写入的 owner，不得静默回退 lead');
  assert.equal(rows[0].scope_kind, 'post');
  assert.equal(rows[0].scope_id, 'plugin-eng');
  assert.equal(rows[0].precondition, null);
  assert.equal(rows[0].exception, null);
  assert.equal(rows[0].steps, '[]');
  assert.equal(rows[0].tool_version, null);
  assert.equal(rows[0].tool_verify_at, null, '批量不新增 toolVerifyAt，不因共用 helper 扩大批量入参面');

  const vocabSql = "SELECT scope_kind, scope_id, dim, value, cnt FROM b_vocab WHERE dim = 'type' AND value = 'fact' ORDER BY scope_kind, scope_id";
  const vocab = rowsOf(dbFile, vocabSql);
  assert.deepEqual(vocab, [
    { scope_kind: 'post', scope_id: 'plugin-eng', dim: 'type', value: 'fact', cnt: 1 },
    { scope_kind: 'project', scope_id: 'alpha', dim: 'type', value: 'fact', cnt: 1 },
  ], '批量写入的 owner=project:alpha 必须让 post 与 project 两条 vocab 投影都出现');

  const control = await hControl.tools.get('remember').execute({ items: [valid] }, caller);
  assert.equal(control.results[0].ok, true, control.results[0].reason);
  const rowControl = rowsOf(dbControl, 'SELECT * FROM b_items WHERE id = ?', control.results[0].id)[0];
  assert.equal(rowControl.owner, 'project:alpha', '对照组同样保留 owner');
  assert.deepEqual(stableRow(rows[0]), stableRow(rowControl), '批量成功项与未传 origin 的存储逐列一致');
  assert.deepEqual(rowsOf(dbControl, vocabSql), vocab, '批量带/不带 origin 的 vocab 双投影一致');
});

test('M1-d【生产入口】correct 自报 origin 不豁免 ifWrong；旧条不被 supersede，补合法 ifWrong 后与未传 origin 一致', async () => {
  const dir = createTempDir('mind-m1-correct-');
  const dbWith = join(dir, 'with-origin.db');
  const dbControl = join(dir, 'control.db');
  const hWith = boot(dbWith);
  const hControl = boot(dbControl);
  const oldId = 'i_m1_legacy_no_ifwrong';
  const oldTitle = '旧条没有反事实字段';
  seedLegacyEvent(hWith, { id: oldId, title: oldTitle, sessionId: 'sess-m1-with' });
  seedLegacyEvent(hControl, { id: oldId, title: oldTitle, sessionId: 'sess-m1-control' });
  assert.equal(rowsOf(dbWith, 'SELECT * FROM b_items WHERE id = ?', oldId)[0].if_wrong, null);
  const oldBefore = rowsOf(dbWith, 'SELECT * FROM b_items WHERE id = ?', oldId)[0];
  const vocabBefore = rowsOf(dbWith, 'SELECT scope_kind, scope_id, dim, value, cnt FROM b_vocab ORDER BY scope_kind, scope_id, dim, value');
  const edgesBefore = rowsOf(dbWith, 'SELECT from_id, to_id, kind, weight FROM b_edges ORDER BY from_id, to_id, kind');
  const itemCountBefore = rowsOf(dbWith, 'SELECT COUNT(*) AS n FROM b_items')[0].n;

  const correct = hWith.tools.get('correct');
  const info = {
    id: oldId, kind: 'fact', title: '更正缺反事实', sourceType: 'verified', evidence: '更正的证据', body: '更正正文',
  };
  for (const origin of ['event', 'extract', 'manual', 'whatever']) {
    const r = await correct.execute({ ...info, origin }, caller);
    assert.equal(r.ok, false, `origin=${origin} 不得豁免 ifWrong`);
    assert.equal(r.action, 'rejected', `origin=${origin}`);
    assert.match(r.reason, /缺 ifWrong/, `origin=${origin} 的理由必须与未传 origin 一致`);
  }
  const blank = await correct.execute({ ...info, ifWrong: '   ', origin: 'event' }, caller);
  assert.equal(blank.ok, false);
  assert.equal(blank.action, 'rejected');
  assert.match(blank.reason, /缺 ifWrong/);

  const oldRow = rowsOf(dbWith, 'SELECT * FROM b_items WHERE id = ?', oldId)[0];
  assert.deepEqual(oldRow, oldBefore, '被拒后旧条整行不变（含 state/updated_at），仍 active');
  assert.equal(oldRow.state, 'active', '被拒后旧条必须仍 active');
  assert.equal(rowsOf(dbWith).length, itemCountBefore, '被拒不得新增后继');
  assert.deepEqual(
    rowsOf(dbWith, 'SELECT from_id, to_id, kind, weight FROM b_edges ORDER BY from_id, to_id, kind'),
    edgesBefore,
    '被拒不得写取代边或任何其它边',
  );
  assert.deepEqual(
    rowsOf(dbWith, 'SELECT scope_kind, scope_id, dim, value, cnt FROM b_vocab ORDER BY scope_kind, scope_id, dim, value'),
    vocabBefore,
    '被拒不得改动 b_vocab',
  );

  const patch = { ...info, ifWrong: '新条若是错的，行为会不同', toolVerifyAt: 1234567890 };
  const withOrigin = await correct.execute({ ...patch, origin: 'event' }, caller);
  assert.equal(withOrigin.ok, true, withOrigin.reason);
  assert.equal(withOrigin.superseded, oldId);
  assert.notEqual(withOrigin.id, oldId);
  assert.equal(rowsOf(dbWith, 'SELECT state FROM b_items WHERE id = ?', oldId)[0].state, 'superseded');
  const newRow = rowsOf(dbWith, 'SELECT * FROM b_items WHERE id = ?', withOrigin.id)[0];
  assert.equal(newRow.if_wrong, patch.ifWrong);
  assert.equal(newRow.tool_verify_at, 1234567890, 'correct 的 toolVerifyAt 必须落 tool_verify_at，不得被白名单静默丢弃');

  const control = await hControl.tools.get('correct').execute(patch, caller);
  assert.equal(control.ok, true, control.reason);
  assert.equal(control.superseded, oldId);
  assert.deepEqual(Object.keys(withOrigin), Object.keys(control), '回执字段集合一致');
  const controlRow = rowsOf(dbControl, 'SELECT * FROM b_items WHERE id = ?', control.id)[0];
  assert.equal(controlRow.tool_verify_at, 1234567890, '对照组 correct 同样落 tool_verify_at');
  assert.deepEqual(stableRow(newRow), stableRow(controlRow), 'correct 带/不带 origin 的新条存储逐列一致');
  assert.equal(
    rowsOf(dbWith, "SELECT COUNT(*) AS n FROM b_edges WHERE kind = 'supersedes'")[0].n,
    1,
  );
});

test('M1-e 内部 replay 事件路径与 memory.write 直接 origin 契约保持不变', () => {
  const db = openIndex(':memory:');
  try {
    const consumed = applyEvent(db, {
      seq: 1,
      time: 1_700_000_000_000,
      type: 'mind/item-asserted',
      data: {
        id: 'i_m1_replay_no_ifwrong',
        kind: 'fact',
        title: '重放事件没有反事实',
        body: '历史载荷',
        sourceType: 'verified',
        evidence: '历史证据',
        scope: 'org',
      },
    });
    assert.equal(consumed, true);
    const row = { ...db.prepare('SELECT id, state, if_wrong FROM b_items WHERE id = ?').get('i_m1_replay_no_ifwrong') };
    assert.deepEqual(row, { id: 'i_m1_replay_no_ifwrong', state: 'active', if_wrong: null });

    const direct = write(db, {
      kind: 'fact', title: '直接写入声明事件来源', sourceType: 'verified', evidence: '核对过', supports: [], origin: 'event',
    });
    assert.equal(direct.ok, true, 'memory.write 直接 origin=event 契约不变');
    assert.equal(db.prepare('SELECT if_wrong FROM b_items WHERE id = ?').get(direct.id).if_wrong, null);

    const defaultOrigin = write(db, {
      kind: 'fact', title: '直接写入未声明来源缺反事实', sourceType: 'verified', evidence: '核对过', supports: [],
    });
    assert.equal(defaultOrigin.ok, false);
    assert.match(defaultOrigin.reason, /缺 ifWrong/);
  } finally {
    db.close();
  }
});

test('M1-f 静态不变式：remember/correct 经唯一白名单 helper 收敛，无直传 args/patch，schema 不含 origin', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const code = stripComments(src);

  const rememberBlock = code.slice(code.indexOf("name: 'remember'"), code.indexOf("name: 'forget'"));
  assert.ok(rememberBlock.length > 0);
  assert.doesNotMatch(rememberBlock, /\bwrite\s*\(\s*db\s*,\s*args\b/, 'remember 单条不得把 args 直接传给 write');
  assert.match(rememberBlock, /\bsave\s*\(\s*rememberInputOf\(args\)\s*\)/);
  assert.match(rememberBlock, /const \{ actor \} = viewerOf\(db, exec\)/);
  assert.match(rememberBlock, /if \(!canWriteScope\(actor, parseScope\(input\?\.scope\)\)\) return denied;[\s\S]*?return write\(db, input\)/);

  const correctBlock = code.slice(code.indexOf("name: 'correct'"), code.indexOf("name: 'status'"));
  assert.ok(correctBlock.length > 0);
  assert.doesNotMatch(correctBlock, /\bsupersede\s*\(\s*db\s*,\s*id\s*,\s*patch\b/, 'correct 不得把原始 patch 直接传给 supersede');
  assert.match(correctBlock, /\bsupersede\s*\(\s*db\s*,\s*id\s*,\s*pickToolFields\(patch\)\s*\)/);

  const batchBlock = code.slice(code.indexOf('function writeBatch'));
  assert.ok(batchBlock.length > 0);
  assert.doesNotMatch(batchBlock, /\bwrite\s*\(\s*db\s*,\s*\{/, 'writeBatch 不得手写第二份字段白名单');
  assert.match(batchBlock, /\bsave\s*\(\s*rememberInputOf\(x,\s*\{\s*batch:\s*true\s*\}\s*\)\s*\)/);
  assert.match(code, /const BATCH_TOOL_FIELDS = MEMORY_TOOL_FIELDS\.filter\(/,
    '批量字段集必须从唯一白名单派生，不得另写一份数组');

  const promoteBlock = code.slice(code.indexOf('function promoteTool'), code.indexOf('function memoryTools'));
  assert.ok(promoteBlock.length > 0);
  assert.doesNotMatch(promoteBlock, /\.\.\.\s*args\b|\borigin\b/, 'promote 只从固定字段构造 patch，不接受 args 透传或 origin');

  const whitelist = /const MEMORY_TOOL_FIELDS = \[([\s\S]*?)\];/.exec(code);
  assert.ok(whitelist, '必须存在 MEMORY_TOOL_FIELDS 白名单');
  for (const forbidden of ['origin', 'id', 'skipDedup', 'now']) {
    assert.equal(new RegExp(`['"\`]${forbidden}['"\`]`).test(whitelist[1]), false, `白名单不得放行 ${forbidden}`);
  }
  const singleOnly = /const SINGLE_ONLY_TOOL_FIELDS = new Set\(\[([\s\S]*?)\]\);/.exec(code);
  assert.ok(singleOnly, '必须存在 SINGLE_ONLY_TOOL_FIELDS 批量排除集合');
  const singleOnlyFields = [...singleOnly[1].matchAll(/['"`]([A-Za-z]+)['"`]/g)].map((m) => m[1]).sort();
  assert.deepEqual(
    singleOnlyFields,
    ['exception', 'precondition', 'steps', 'toolVersion', 'toolVerifyAt'].sort(),
    '批量排除集合只能有这五项：owner 必须留在批量字段集，toolVerifyAt 不新增进批量',
  );
  for (const [label, block] of [['remember', rememberBlock], ['correct', correctBlock], ['writeBatch', batchBlock]]) {
    assert.doesNotMatch(
      block,
      /\b(?:args|patch|x|raw)\s*(?:\?\.|\.)\s*origin\b/,
      `${label} 不得从工具入参读取 origin`,
    );
  }
  for (const field of [
    'kind', 'title', 'body', 'sourceType', 'evidence', 'ifWrong', 'sourceRef', 'scope', 'owner',
    'pinned', 'supports', 'derivedFrom', 'outcome', 'precondition', 'exception', 'steps', 'toolVersion',
    'toolVerifyAt',
  ]) {
    assert.ok(new RegExp(`['"\`]${field}['"\`]`).test(whitelist[1]), `白名单缺少业务字段 ${field}`);
  }

  const h = boot();
  const remember = h.tools.get('remember');
  const correct = h.tools.get('correct');
  const singleProps = remember.parameters.properties;
  const batchProps = singleProps.items.items.properties;
  const correctProps = correct.parameters.properties;
  for (const [label, props] of [['remember 单条', singleProps], ['remember 批量 items', batchProps], ['correct patch', correctProps]]) {
    assert.equal(Object.hasOwn(props, 'origin'), false, `${label} schema 不得声明 origin`);
  }
  assert.equal(Object.hasOwn(correctProps, 'ifWrong'), true, 'correct schema 必须声明 ifWrong，合法补反事实是公开入参');
  assert.equal(singleProps.toolVerifyAt?.type, 'number', 'remember 单条 schema 必须声明可选 toolVerifyAt（number）');
  assert.equal(correctProps.toolVerifyAt?.type, 'number', 'correct schema 必须声明可选 toolVerifyAt（number）');
  assert.equal(Object.hasOwn(batchProps, 'toolVerifyAt'), false, '批量 items schema 不新增 toolVerifyAt');
  const review = singleProps.private_review;
  assert.equal(review.additionalProperties, false);
  assert.deepEqual(Object.keys(review.properties).sort(), ['ids', 'memories']);
  assert.equal(review.properties.memories.items.additionalProperties, false);
  assert.deepEqual(Object.keys(review.properties.memories.items.properties).sort(), ['kind', 'quote', 'source', 'summary']);
  assert.doesNotMatch(whitelist[1], /private_review/, '私聊回执由独立入口处理，普通写入不得接收');
  for (const field of Object.keys(singleProps)) {
    if (field === 'items' || field === 'private_review') continue;
    assert.ok(new RegExp(`['"\`]${field}['"\`]`).test(whitelist[1]), `remember schema 字段 ${field} 不在白名单`);
  }
  for (const field of Object.keys(batchProps)) {
    if (['claim', 'scopeKind', 'scopeId'].includes(field)) continue;
    assert.ok(new RegExp(`['"\`]${field}['"\`]`).test(whitelist[1]), `批量 schema 字段 ${field} 不在白名单`);
  }
  for (const field of Object.keys(correctProps)) {
    if (field === 'id') continue;
    assert.ok(new RegExp(`['"\`]${field}['"\`]`).test(whitelist[1]), `correct schema 字段 ${field} 不在白名单`);
  }
});
