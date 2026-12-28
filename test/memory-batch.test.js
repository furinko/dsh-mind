/**
 * remember 批量写入、判重合并与拒绝计数回归（从 index.test.js 拆出的同主题用例）。
 * 每条规则从生产入口 apply() 注册的工具 execute 进入；单跑：node --test test/memory-batch.test.js
 */

import { test, after as afterAllTests } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { openIndex } from '../src/db.js';
import { createTempDir } from './helpers/temp-dir.js';

function fakeHost(extraServices = {}) {
  const tools = new Map();
  const handlers = new Map();
  const effects = [];
  const logs = [];
  const sections = [];
  const services = {
    systemPrompt: {
      section(def) {
        sections.push(def);
        return () => {};
      },
    },
    ...extraServices,
  };
  const ctx = {
    profileDir: '.',
    /** 复刻 cordis：只返回已注册的服务，取不到返回 undefined，不抛错 */
    get(name) { return services[name]; },
    tools: {
      register(def) {
        if (!def?.name) throw new Error('tool needs a name');
        if (tools.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
        if (!def.output || typeof def.output.render !== 'function') {
          throw new TypeError(`tool "${def.name}" must declare output { schema, render }`);
        }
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
  return { ctx, tools, handlers, effects, logs, sections, services };
}

const bootedHosts = [];

function boot(opts = {}) {
  // 本机真实环境可能已配置语义通道；除专门测试外清掉，保证 tools/effects 数量与装配结果可复现。
  if (!opts.keepEmbedEnv) {
    for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  }
  process.env.MIND_INDEX_DB = opts.db ?? ':memory:';
  if (opts.postsDir !== undefined) process.env.MIND_POSTS_DIR = opts.postsDir;
  else delete process.env.MIND_POSTS_DIR;
  const host = fakeHost(opts.services ?? {});
  if (opts.include) host.ctx.tools.include = opts.include;
  const refreshPosts = apply(host.ctx, { mode: opts.mode });
  bootedHosts.push(host);
  // 壳：`dbFile` 是这次装配实际用的库文件（`:memory:` 时不可另开连接，用例按需换成文件库）
  return { ...host, dbFile: opts.db ?? ':memory:', refreshPosts };
}

/** 本文件装配出来的宿主都先登记；文件结束时先释放它们（关库），共享临时目录 helper 再在进程退出时删目录。 */
afterAllTests(async () => {
  for (const host of bootedHosts) {
    for (const dispose of [...(host.effects ?? [])].reverse()) {
      try { await dispose?.(); } catch { /* 已释放或收尾异常不掩盖主断言 */ }
    }
  }
});



/** 只用于需要真实根 Lead 的生产入口夹具；submit/bind 的缺会话反例仍显式传 {}。 */
const rootCaller = (id, cwd) => ({ agent: { session: { id, header: { cwd } } } });
const ROOT_LEAD = rootCaller('session-fixture-root-lead');


const single = (title, extra = {}) => ({
  kind: 'fact', title, sourceType: 'verified', evidence: '核对过',
  ifWrong: '这条若是错的，行为会不同', supports: [], ...extra,
});

/** 递归咬住宿主拒绝的 undefined/function/symbol/bigint/非有限数，并核对 JSON 往返不丢值。 */
function assertLosslessJson(value, path = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} 含非有限数 ${value}`);
    return;
  }
  assert.ok(typeof value === 'object', `${path} 含非 lossless JSON 类型 ${typeof value}`);
  if (Array.isArray(value)) {
    value.forEach((entry, i) => assertLosslessJson(entry, `${path}[${i}]`));
  } else {
    for (const [key, entry] of Object.entries(value)) assertLosslessJson(entry, `${path}.${key}`);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${path} JSON 往返后发生值丢失或篡改`);
}

/** 通过真实注册的渲染器读取结果：必须是 content 块数组，text 块的文本可还原为同一业务值。 */
function readRendered(def, args, value) {
  const blocks = def.output.render(args, value);
  assert.ok(Array.isArray(blocks), `${def.name} 的 render 必须返回 content 数组`);
  assert.equal(blocks.length, 1, `${def.name} 的 render 应产出单个 text 块`);
  assert.equal(blocks[0]?.type, 'text', `${def.name} 的 content 块类型必须是 text`);
  assert.equal(typeof blocks[0].text, 'string', `${def.name} 的 text 块必须有 string text`);
  const parsed = JSON.parse(blocks[0].text);
  assert.deepEqual(parsed, value, `${def.name} 的渲染文本往返后必须等于 execute 结果`);
  return parsed;
}


test('记忆工具的批量：逐条报，部分失败不回滚整批', async () => {
  const h = boot();
  const remember = h.tools.get('remember');

  // 先放一条，让批量里的重复项走 merged
  const first = await remember.execute(single('项目 gameX 用 pnpm 管理依赖'), ROOT_LEAD);
  assert.equal(first.ok, true);

  const out = await remember.execute({
    items: [
      { kind: 'fact', title: '部署走灰度发布', sourceType: 'verified', evidence: '核对过', ifWrong: '我就会直接全量', supports: [] },
      { kind: 'fact', title: '项目 gameX 用 pnpm 管理依赖', sourceType: 'verified', evidence: '核对过', ifWrong: '这条若是错的，行为会不同', supports: [] },
      { kind: 'fact', title: '缺反事实的条目', sourceType: 'verified', evidence: '核对过', supports: [] },  // ← 缺 ifWrong
    ],
  }, ROOT_LEAD);

  assert.equal(out.results.length, 3, '每条都要有回执');
  assert.deepEqual(out.results.map((r) => r.ok), [true, true, false]);
  assert.equal(out.results[1].action, 'merged', '重复项算 merged');
  assert.match(out.results[2].reason, /ifWrong/, '被拒的要带原因');

  const { dropped, ...counts } = out.summary;
  assert.deepEqual(counts, { total: 3, added: 1, merged: 1, rejected: 1 },
    'summary 的计数就是「首次命中率」的分子分母，必须逐条如实统计');
  assert.equal(dropped.length, 1, '被拒的要留下丢了什么');
  assert.equal(dropped[0].claim, '缺反事实的条目');
  assert.match(dropped[0].reason, /ifWrong/);
});

test('【生产入口】批量全成功回执递归都是 lossless JSON', async () => {
  const h = boot();
  const out = await h.tools.get('remember').execute({
    items: [
      single('批量成功回执甲', { scope: 'project:alpha' }),
      single('批量成功回执乙', {
        scope: 'project:alpha', pinned: true,
        derivedFrom: [{ id: 'i_evidence', polarity: 'supports' }],
      }),
    ],
  }, ROOT_LEAD);

  assert.equal(out.summary.added, 2);
  assert.equal(out.results.length, 2);
  assertLosslessJson(out);
  for (const result of out.results) {
    assert.equal(result.ok, true);
    assert.equal(typeof result.id, 'string');
    assert.equal(Object.hasOwn(result, 'reason'), false, '成功项不应携带值为 undefined 的 reason');
  }
});

test('【生产入口】批量部分失败与 conflict 回执仍是 lossless JSON，且不回滚成功项', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const existing = await remember.execute(single('批量冲突回执目标', {
    scope: 'project:alpha', evidence: '原始证据', sourceRef: 'docs/original.md',
  }), ROOT_LEAD);
  const good = single('批量部分失败仍落库', { scope: 'project:alpha' });
  const bad = single('批量缺反事实候选', { scope: 'project:alpha' });
  delete bad.ifWrong;
  const conflict = single('批量冲突回执目标', {
    scope: 'project:alpha', evidence: '不同证据', sourceRef: 'docs/conflict.md',
  });

  const out = await remember.execute({ items: [good, bad, conflict] }, ROOT_LEAD);
  assertLosslessJson(out);
  assert.deepEqual(out.results.map((r) => [r.ok, r.action]), [
    [true, 'added'], [false, 'rejected'], [false, 'conflict'],
  ]);
  assert.deepEqual(out.summary, {
    total: 3, added: 1, merged: 0, rejected: 2,
    dropped: [
      { claim: '批量缺反事实候选', reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 },
      { claim: '批量冲突回执目标', reason: out.results[2].reason, attempt: 1 },
    ],
  });
  assert.equal(Object.hasOwn(out.results[0], 'reason'), false);
  assert.equal(Object.hasOwn(out.results[1], 'id'), false, '失败项不应携带值为 undefined 的 id');
  assert.match(out.results[2].reason, /evidence/);

  const leadArgs = { agent: { session: { id: 'lead', header: {} } } };
  const goodRead = await h.tools.get('recall').execute({ ids: [out.results[0].id] }, leadArgs);
  assert.equal(goodRead.items.length, 1, '后续冲突不能回滚已成功的条目');
  const original = await h.tools.get('recall').execute({ ids: [existing.id] }, leadArgs);
  assert.equal(original.items[0].evidence, '原始证据', 'conflict 不得覆盖原证据');
  assert.equal(original.items[0].sourceRef, 'docs/original.md');
});

test('【生产入口】同标题按 project 与 kind 隔离，第二次写入不丢 scope/evidence', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const title = '生产入口跨项目同标题隔离';
  const out = await remember.execute({
    items: [
      single(title, { scope: 'project:alpha', evidence: '甲项目证据', sourceRef: 'alpha.md', pinned: true }),
      single(title, { scope: 'project:beta', evidence: '乙项目证据', sourceRef: 'beta.md', pinned: false }),
      single(title, { scope: 'project:alpha', kind: 'decision' }),
    ],
  }, ROOT_LEAD);
  assertLosslessJson(out);
  assert.deepEqual(out.results.map((r) => r.action), ['added', 'added', 'added']);
  assert.equal(new Set(out.results.map((r) => r.id)).size, 3);

  const recalled = await h.tools.get('recall').execute({ ids: out.results.map((r) => r.id) }, {
    agent: { session: { id: 'lead', header: {} } },
  });
  const byId = new Map(recalled.items.map((item) => [item.id, item]));
  const ordered = out.results.map((result) => byId.get(result.id));
  assert.deepEqual(ordered.map((r) => [r.scope, r.kind, r.evidence, r.sourceRef]), [
    ['project:alpha', 'fact', '甲项目证据', 'alpha.md'],
    ['project:beta', 'fact', '乙项目证据', 'beta.md'],
    ['project:alpha', 'decision', '核对过', null],
  ]);
});

test('【生产入口】同标题结论合并新证据边且重复提交幂等', async () => {
  const dir = createTempDir('mind-derived-merge-');
  const h = boot({ db: join(dir, 'idx.db') });
  const remember = h.tools.get('remember');
  const input = single('同标题结论的证据边合并', {
    scope: 'project:alpha', kind: 'lesson', sourceRef: 'cmd:verify', outcome: 'success',
    supports: ['task-alpha'], derivedFrom: [{ id: 'i_a', polarity: 'supports' }],
  });
  try {
    const first = await remember.execute(input, ROOT_LEAD);
    const enriched = {
      ...input, pinned: true, supports: ['task-alpha', 'task-beta'],
      derivedFrom: [...input.derivedFrom, { id: 'i_b', polarity: 'supports' }],
    };
    const second = await remember.execute(enriched, ROOT_LEAD);
    const replay = await remember.execute(enriched, ROOT_LEAD);
    assert.equal(first.action, 'added');
    assert.equal(second.action, 'merged', '带 derivedFrom 不能跳过查重');
    assert.equal(replay.action, 'merged');
    assert.equal(second.id, first.id);
    assert.equal(replay.id, first.id);

    const side = new DatabaseSync(h.dbFile);
    const rows = side.prepare('SELECT * FROM b_items').all();
    side.close();
    assert.equal(rows.length, 1, '重复提交同标题结论不能产生无意重复');
    assert.equal(rows[0].pinned, 1);
    assert.equal(rows[0].evidence, input.evidence);
    assert.equal(rows[0].source_ref, input.sourceRef);
    assert.equal(rows[0].if_wrong, input.ifWrong);
    assert.equal(rows[0].outcome, 'success');
    assert.deepEqual(JSON.parse(rows[0].supports), ['task-alpha', 'task-beta']);
    assert.deepEqual(JSON.parse(rows[0].derived_from), enriched.derivedFrom);
  } finally {
    h.effects.at(-1)?.();
  }
});

test('批量里单条抛错也不炸整批（局部失败不连坐）', async () => {
  const h = boot();
  const out = await h.tools.get('remember').execute({
    items: [
      null,
      { kind: 'fact', title: '正常条目', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [] },
    ],
  }, ROOT_LEAD);
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.rejected, 1);
  assert.equal(out.summary.added, 1, '后面那条照样写进去');
});

test('单条模式仍然兼容（返回形状没变）', async () => {
  const h = boot();
  const r = await h.tools.get('remember').execute(single('单条写入的形状不变'), ROOT_LEAD);
  assert.equal(r.ok, true);
  assert.equal(r.action, 'added');
  assert.ok(r.id);
  assert.equal(r.results, undefined, '单条不该出现批量字段');
});

/**
 * 同一件事的第四个形态（#91）：前三次是"字段存在、路径没接"（漏了），
 * 这次可能是"字段必填、路径被堵"（堵了）。所以这条测试**从 apply() 入口进**，
 * 断言事件流能写进一条没有 ifWrong 的条目——比断言列名存在更有用。
 */
test('【生产入口】事件流能写进一条没有 ifWrong 的条目（ifWrong 不是条目存在的门槛）', async () => {
  const h = boot();
  const handler = h.handlers.get('session/event');
  assert.ok(handler);

  // payload 里**没有** ifWrong —— 事件流本来就不该要求发事件的人填
  assert.doesNotThrow(() => {
    handler({ header: { id: 'sess-ifw' } }, {
      seq: 1, time: Date.now(), type: 'mind/item-asserted',
      data: {
        id: 'i_no_ifwrong', kind: 'fact', title: '事件流送来的一条真实观察',
        body: 'x', sourceType: 'verified', trust: 'A', evidence: '核对过', scope: 'org',
      },
    });
  }, '事件路径不许因为 ifWrong 抛错');

  const r = await h.tools.get('recall').execute({ ids: ['i_no_ifwrong'] }, {});
  assert.equal(r.items.length, 1, '事件必须真的落进 b_items');
  assert.equal(r.items[0].ifWrong, null, '落库后 if_wrong 是 NULL，不是空串');

  // 反过来：工具路径没传 ifWrong 必须被拒——两层的口径不同，这条断言把它钉住
  const refused = await h.tools.get('remember').execute(single('工具路径缺反事实', { ifWrong: undefined }), ROOT_LEAD);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /ifWrong/);
});

test('批量 summary 里的 dropped 带 claim 前 40 字与原因（不只记数量）', async () => {
  const h = boot();
  const longTitle = '这是一条很长的候选标题用来验证截断行为不会把整句都塞进摘要里' + '再加二十个字符凑够长度';
  const out = await h.tools.get('remember').execute({
    items: [
      { kind: 'fact', title: longTitle, sourceType: 'verified', evidence: '核对过', supports: [] },
      { kind: 'fact', title: '正常的一条', sourceType: 'verified', evidence: '核对过', ifWrong: '行为会不同', supports: [] },
    ],
  }, ROOT_LEAD);

  assert.deepEqual(out.summary, {
    total: 2, added: 1, merged: 0, rejected: 1,
    dropped: [{ claim: longTitle.slice(0, 40), reason: '缺 ifWrong（填不出说明这条不重要）', attempt: 1 }],
  });
  assert.equal([...out.summary.dropped[0].claim].length, 40, 'claim 截到 40 字');
});

test('同一 claim 提交三次都被拒：total 记 3 次提交，dropped 带 attempt 可去重', async () => {
  const h = boot();
  const bad = { kind: 'fact', title: '重复提交的同一条候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  const out = await h.tools.get('remember').execute({ items: [bad, bad, bad] }, ROOT_LEAD);

  assert.equal(out.summary.total, 3, 'total 是**提交次数**，不是唯一候选数');
  assert.equal(out.summary.rejected, 3);
  assert.deepEqual(out.summary.dropped.map((d) => d.attempt), [1, 2, 3], 'attempt 让重试可区分');

  // 首次命中率要按 claim 去重算：3 次提交里只有 1 个唯一候选，全部被拒 → 0/1
  const unique = new Set(out.summary.dropped.map((d) => d.claim)).size;
  assert.equal(unique, 1, '按 claim 去重后只有 1 个候选');
});

test('attempt 跨批次累计（不是批次内序号）：同一条连拒两次 → attempt 1、2', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const bad = { kind: 'fact', title: '同一条被拒两次的候选', sourceType: 'verified', evidence: '核对过', supports: [] };

  const first = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(first.summary.dropped[0].attempt, 1);

  const second = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(second.summary.dropped[0].attempt, 2, '第二次调用要能认出这是同一个候选');
  assert.equal(second.summary.total, 1, 'total 仍是本次提交数');
});

test('attempt 的键过归一化：多空格/大小写不同算同一条', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const a = { kind: 'fact', title: '项目 use PNPM 管理依赖', sourceType: 'verified', evidence: '核对过', supports: [] };
  const b = { kind: 'fact', title: '  项目  use  pnpm  管理依赖 ', sourceType: 'verified', evidence: '核对过', supports: [] };

  assert.equal((await remember.execute({ items: [a] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);
  assert.equal((await remember.execute({ items: [b] }, ROOT_LEAD)).summary.dropped[0].attempt, 2,
    '归一化后是同一个候选，否则会低估重试次数');
});

test('写成功会清掉该候选的拒绝计数（再失败从 1 开始）', async () => {
  const h = boot();
  const remember = h.tools.get('remember');
  const bad = { kind: 'fact', title: '先被拒后写成的候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  assert.equal((await remember.execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);

  const good = { ...bad, ifWrong: '行为会不同' };
  assert.equal((await remember.execute({ items: [good] }, ROOT_LEAD)).summary.added, 1);

  const again = await remember.execute({ items: [bad] }, ROOT_LEAD);
  assert.equal(again.summary.dropped[0].attempt, 1, '写成之后重新计数');
});

test('拒绝计数是会话内状态：新实例重新开始（重启归零是设计）', async () => {
  const bad = { kind: 'fact', title: '跨实例的候选', sourceType: 'verified', evidence: '核对过', supports: [] };
  const h1 = boot();
  assert.equal((await h1.tools.get('remember').execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1);

  const h2 = boot();                       // 新实例 = 新会话
  assert.equal((await h2.tools.get('remember').execute({ items: [bad] }, ROOT_LEAD)).summary.dropped[0].attempt, 1,
    '会话内状态，重启归零——那是设计不是缺陷');
});
