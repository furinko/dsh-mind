/**
 * P0 宿主耦合改造的隔离回归：
 * 1. 纯诊断 host-probe 整体移除——真实临时文件库启动后不写 host-probe.json，日志无探针痕迹；
 * 2. status 保留 callerSession，且执行路径不再为诊断软取任何宿主服务；
 * 3. 三段 systemPrompt section 显式 interpolate:false，目录文本含 {{unknown}} / 孤立 {{ 时原样保留。
 *
 * 只使用临时 MIND_INDEX_DB 文件、临时 MIND_POSTS_DIR 与临时 DSH_HOME；不触碰真实数据根。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';

/** 只用于真实根 Lead 身份夹具；不绑任何真实会话。 */
const ROOT_LEAD = {
  agent: {
    session: {
      id: 'session-fixture-root-lead',
      header: { origin: 'interactive', cwd: 'C:\\work\\repos' },
    },
  },
};

/** 隔离启动会改动的环境变量：进入前保存，退出时逐项还原（原本不存在的删除）。 */
const ENV_KEYS = [
  'MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME',
  'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY',
];

/** 审计列出的 21 个被探服务名（15 + 5 + 1），用于断言 status 不再触碰它们。 */
const PROBED_SERVICES = [
  'llm', 'models', 'conversation', 'sessions', 'sessionController', 'systemPrompt',
  'tools', 'skills', 'subagent', 'agents', 'providers', 'message', 'events', 'workspace',
  'agentPresets', 'subagents', 'sessionPersistence', 'sessionQuery', 'agentTeams',
  'workingDirectory', 'sessionTitle',
];

/** 已从 src/index.js 整体删除的探针标识；用源码不变式补足异步行为断言的确定性。 */
const REMOVED_INDEX_PROBE_TOKENS = [
  'host-probe', 'findDescriptorSample', 'probePath', 'flushProbe', 'probeCaller', 'dumpFace',
  'probeDelegate', 'probeDelegateResult', 'probeSubmitHeader', 'probeApi',
  'probeServicesLive', 'probeOfflineAgent', '@deepseek-ai/dsh-llm',
  'sessionsSeen', 'eventShape', 'messageSample',
];

/** 最小假宿主：捕获 section 定义、注册工具与日志，并记录每次 ctx.get(name) 的调用名。 */
function createHost() {
  const tools = new Map();
  const sections = [];
  const logs = [];
  const gets = [];
  const effects = [];
  const handlers = new Map();
  const services = {
    systemPrompt: {
      section(def) {
        sections.push(def);
        return () => {};
      },
    },
  };
  const ctx = {
    get(name) {
      gets.push(name);
      return services[name];
    },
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
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') effects.push(dispose);
      return fn;
    },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  return { ctx, tools, sections, logs, gets, effects, handlers, services };
}

/** 建临时库目录 / 岗位卡目录 / DSH_HOME，启动一次 apply；cleanup 负责关库、还原 env、删临时目录。 */
function isolatedBoot() {
  const root = mkdtempSync(join(tmpdir(), 'mind-host-p0-'));
  const dbDir = join(root, 'db');
  const postsDir = join(root, 'posts');
  const dshHome = join(root, 'dsh-home');
  mkdirSync(dbDir);
  mkdirSync(postsDir);
  mkdirSync(dshHome);

  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env.MIND_EMBED_ENDPOINT;
  delete process.env.MIND_EMBED_MODEL;
  delete process.env.MIND_EMBED_KEY;
  process.env.MIND_INDEX_DB = join(dbDir, 'mind-index.db');
  process.env.MIND_POSTS_DIR = postsDir;
  process.env.DSH_HOME = dshHome;

  const host = createHost();
  let applied = false;
  const cleanup = () => {
    try {
      if (applied) {
        for (const dispose of [...host.effects].reverse()) {
          try { dispose(); } catch { /* 收尾时逐项释放，不让一个失败挡住其他释放 */ }
        }
      }
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  };
  try {
    apply(host.ctx);
    applied = true;
  } catch (e) {
    cleanup();
    throw e;
  }
  return { host, root, dbDir, postsDir, dshHome, dbPath: process.env.MIND_INDEX_DB, cleanup };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 宿主严格插值的等价最小模型：默认开启；未知变量、孤立 {{ 或 }} 都抛错；
 * 只有 interpolate === false 的段跳过插值、原样返回。
 */
function hostStrictInterpolate(text, vars = {}) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{{', i);
    if (open === -1) { out += text.slice(i); break; }
    out += text.slice(i, open);
    const close = text.indexOf('}}', open + 2);
    if (close === -1) throw new Error('malformed prompt variable reference');
    const name = text.slice(open + 2, close);
    if (!Object.hasOwn(vars, name)) throw new Error(`unknown prompt variable "{{${name}}}"`);
    out += vars[name];
    i = close + 2;
  }
  if (out.includes('}}')) throw new Error('malformed prompt variable reference');
  return out;
}

function renderPromptSection(def, context, vars = {}) {
  const raw = typeof def.text === 'function' ? def.text(context) : def.text;
  return def.interpolate === false ? raw : hostStrictInterpolate(raw, vars);
}

test('P0 隔离启动：临时库旁不产生 host-probe.json，启动日志无 host-probe / @deepseek-ai/dsh-llm 痕迹', async () => {
  const b = isolatedBoot();
  try {
    // 旧实现的 host-probe 写入发生在异步动态 import 的 finally 里；等过微任务与失败路径再断言。
    await sleep(150);
    // 确定性不变式：不依赖上面 150ms 能否赶上旧实现的异步写盘/解析时序。
    const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    for (const token of REMOVED_INDEX_PROBE_TOKENS) {
      assert.equal(indexSource.includes(token), false, `src/index.js 仍含已删除的探针标识：${token}`);
    }
    assert.ok(existsSync(b.dbPath), '应真实打开临时文件库（不是 :memory:）');
    assert.match(b.dbPath, /mind-index\.db$/);

    const names = readdirSync(b.dbDir);
    const stray = names.filter((n) => !/^mind-index\.db(?:-wal|-shm|-journal)?$/.test(n));
    assert.deepEqual(stray, [], `临时库目录出现了非数据库文件：${stray.join(', ')}`);
    assert.equal(existsSync(join(b.dbDir, 'host-probe.json')), false, '临时库旁不得产生 host-probe.json');

    assert.ok(b.host.logs.some((m) => m.includes('[mind] 索引库')), 'apply 应实际执行并留下索引库日志');
    assert.ok(b.host.logs.some((m) => m.includes('[mind] ready')), 'apply 应走完装配并留下 ready 日志');
    const probeLogs = b.host.logs.filter((m) => /host-probe|@deepseek-ai\/dsh-llm/i.test(m));
    assert.deepEqual(probeLogs, [], `启动日志仍含探针痕迹：${probeLogs.join('\n')}`);
  } finally {
    b.cleanup();
  }
});

test('P0 status：callerSession 仍等于夹具会话 id，且执行期不软取任何探针服务', async () => {
  const b = isolatedBoot();
  try {
    const status = b.host.tools.get('status');
    assert.ok(status, 'status 工具应已注册');
    // 只观察 status.execute 自己触发的软取；apply 装配期的 ctx.get 不计入。
    b.host.gets.length = 0;
    const result = await status.execute({}, ROOT_LEAD);

    assert.equal(result.ok, true);
    assert.equal(result.callerSession, ROOT_LEAD.agent.session.id, 'callerSession 必须从 callerSessionId(args2) 保留');
    assert.equal(result.db, b.dbPath);
    for (const key of ['health', 'access', 'embedding', 'items']) {
      assert.ok(key in result, `status 返回缺少既有字段 ${key}`);
    }

    const probed = b.host.gets.filter((name) => PROBED_SERVICES.includes(name));
    assert.deepEqual(probed, [], `status 仍在软取探针服务：${probed.join(', ')}`);
    assert.deepEqual(b.host.gets, [], `status 不应为诊断读取任何宿主服务，实际调用：${b.host.gets.join(', ')}`);
  } finally {
    b.cleanup();
  }
});

test('P0 prompts：三段 section 显式 interpolate:false，含 {{unknown}} / 孤立 {{ 的目录原文不被宿主插值', async () => {
  const b = isolatedBoot();
  try {
    assert.equal(b.host.sections.length, 3, '应捕获三段 systemPrompt section 定义');
    const byName = new Map(b.host.sections.map((s) => [s.name, s]));
    assert.deepEqual([...byName.keys()], ['mind:workflow', 'mind:catalog', 'mind:extract']);
    for (const [name, def] of byName) {
      assert.equal(def.interpolate, false, `${name} 必须显式声明 interpolate:false（宿主默认严格插值）`);
    }

    const title = '偏好 {{unknown}} 与 {{model}} 及未闭合 {{';
    const remember = b.host.tools.get('remember');
    const written = await remember.execute({
      kind: 'preference', title,
      sourceType: 'user-stated', evidence: '用户原话',
      ifWrong: '回答会先展开背景再给结论', supports: [], scope: 'org',
    }, ROOT_LEAD);
    assert.equal(written.ok, true, `remember 应写入成功：${written.reason ?? ''}`);

    const context = { agent: ROOT_LEAD.agent };
    const catalog = byName.get('mind:catalog');
    const raw = catalog.text(context);
    assert.equal(typeof raw, 'string');
    assert.ok(raw.includes(title), '目录层应包含刚写入的偏好标题原文');

    // 正向：interpolate:false 下，未知变量、已知宿主变量与孤立 {{ 都原样保留，不抛错、不被替换。
    const rendered = renderPromptSection(catalog, context, { model: 'HOST_MODEL_SHOULD_NOT_APPEAR' });
    assert.equal(rendered, raw);
    assert.ok(rendered.includes('{{unknown}}'), '未知变量占位应原样保留');
    assert.ok(rendered.includes('{{model}}'), '已知宿主变量占位不应被替换');
    assert.ok(rendered.includes('未闭合 {{'), '孤立 {{ 应原样保留');
    assert.equal(rendered.includes('HOST_MODEL_SHOULD_NOT_APPEAR'), false, '关闭插值后不得展开任何变量');

    // 负控：同一份目录文本若未关闭插值（true 或缺省），宿主严格插值必抛错——证明上面的绿不是空断言。
    assert.throws(() => renderPromptSection({ ...catalog, interpolate: true }, context, { model: 'x' }),
      /unknown prompt variable/);
    assert.throws(() => renderPromptSection({ ...catalog, interpolate: undefined }, context, { model: 'x' }),
      /unknown prompt variable/);
    assert.throws(() => hostStrictInterpolate('孤立 {{ 片段', {}), /malformed prompt variable/);

    // 另外两段同样关插值且可渲染（workflow 根会话给出正文、extract 返回固定文本）。
    for (const name of ['mind:workflow', 'mind:extract']) {
      const text = renderPromptSection(byName.get(name), context, {});
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0, `${name} 根会话应有正文`);
    }
  } finally {
    b.cleanup();
  }
});
