/**
 * 接线测试：`work_plan` 工具必须真的注册进宿主工具面，且内建技能文案必须教对顺序。
 *
 * 为什么要单独一份而不再往 index.test.js 里加：
 * - 前者验"工具注册 + 调用"这条接线（新增文件、新增 db 表）；
 * - 后者的技能用例是**文案尺子**，这里补的是"新规则有没有写进去"。
 * 单跑：`node --test test/workflow-wire.test.js`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { SKILLS } from '../src/skills.js';

/** 复刻宿主 register 的硬校验（output 必填、名字唯一），以及 cordis 的 get() 软取语义。 */
function fakeHost(extraServices = {}) {
  const tools = new Map();
  const logs = [];
  const services = {
    systemPrompt: { section() { return () => {}; } },
    ...extraServices,
  };
  const ctx = {
    profileDir: '.',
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
    on() { return () => {}; },
    effect(fn) { return fn(); },
    logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  };
  return { ctx, tools, logs, services };
}

/** 根 Lead 夹具：apply 与各工具认身份的入口。 */
const ROOT_LEAD = { agent: { session: { id: 'session-fixture-root-lead', header: {} } } };

function boot() {
  process.env.MIND_INDEX_DB = ':memory:';
  const postsDir = mkdtempSync(join(tmpdir(), 'mind-wire-posts-'));
  process.env.MIND_POSTS_DIR = postsDir;
  delete process.env.MIND_EMBED_ENDPOINT;
  delete process.env.MIND_EMBED_MODEL;
  const host = fakeHost();
  apply(host.ctx);
  return { ...host, cleanup: () => rmSync(postsDir, { recursive: true, force: true }) };
}

/**
 * 按宿主的真实消费方式读取已注册工具的渲染结果：
 * output.render 必须产出 content 块数组（不是 JSON 字符串），下游会直接对它调用 .some。
 * 返回值是宿主看到的 content 与从 text 块还原出的业务值。
 */
function hostRead(tool, args, value) {
  const content = tool.output.render(args, value);
  assert.ok(content.some((block) => block.type === 'text'), 'content 必须含 text 块');
  for (const block of content) {
    assert.equal(typeof block.type, 'string', '每个 content 块必须有 string type');
    if (block.type === 'text') assert.equal(typeof block.text, 'string', 'text 块的 text 必须是字符串');
  }
  return { content, value: JSON.parse(content.map((block) => block.text).join('')) };
}

/** 宿主拒绝 undefined/function/symbol 等非 lossless JSON，并核对往返不丢值。 */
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

// ── 接线：work_plan 工具（不叫 workflow：宿主编排器已有同名工具，会被遮蔽）──

test('生产入口：apply 把 work_plan 工具注册进宿主工具面（与其它工具同一套 output 契约）', async () => {
  const h = boot();
  try {
    const tool = h.tools.get('work_plan');
    assert.ok(tool, 'work_plan 工具必须由 apply 注册——没注册等于这个能力对模型不可见');
    assert.equal(tool.name, 'work_plan');
    assert.equal(h.tools.has('workflow'), false, '不得再用 workflow 命名：会被宿主同名编排工具遮蔽');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(typeof tool.output.render, 'function');
    assert.ok(tool.description.length > 0);
    // action 是唯一必填：路由判断的入口在 action 上，别的字段按动作取
    assert.deepEqual(tool.parameters.required, ['action']);
    for (const action of ['plan', 'show', 'list', 'assign', 'add_slice', 'escalate', 'progress',
      'complete', 'fallback', 'promote', 'close']) {
      assert.ok(tool.parameters.properties.action.enum.includes(action), `work_plan 缺 action "${action}"`);
    }
  } finally {
    h.cleanup();
  }
});

test('根 Lead 能用 work_plan 建最小 Work Plan，并拿回可追溯的 plan id（lossless JSON）', async () => {
  const h = boot();
  try {
    const tool = h.tools.get('work_plan');
    const result = await tool.execute({
      action: 'plan',
      goal: '接线测试：最小自做切片',
      slices: [{ title: '改一处文案', route: 'self', m0_reason: '单文件、可自验、无可并行' }],
    }, ROOT_LEAD);

    assert.equal(result.ok, true, `根 Lead 建计划必须成功：${result.reason ?? ''}`);
    assert.equal(result.action, 'plan');
    const planId = result.planId ?? result.plan?.id;
    assert.ok(planId, `返回里必须带 plan id，实际 keys=${Object.keys(result).join(',')}`);
    assertLosslessJson(result, 'plan');

    // 宿主 spill-policy 钩子会对 render 的返回值调用 content.some(...)：
    // 必须是内容块数组；裸字符串会在真实调用里报 "content.some is not a function"（且写库已生效）。
    const rendered = tool.output.render({}, result);
    assert.ok(Array.isArray(rendered), 'work_plan output.render 必须返回内容块数组');
    assert.equal(rendered.length, 1);
    assert.equal(rendered[0].type, 'text');
    assert.equal(typeof rendered[0].text, 'string');
    assert.deepEqual(JSON.parse(rendered[0].text), result, '渲染后的 JSON 必须无损还原原始返回值');
    assert.doesNotThrow(() => rendered.some((block) => block.type === 'image'),
      '宿主对 render 结果调用 .some() 时不得抛错');

    // id 要能回查：记账的意义是"下一步/下一棒看得见"，不能是一次性的返回值
    const shown = await tool.execute({ action: 'show', plan_id: planId }, ROOT_LEAD);
    assert.equal(shown.ok, true, `按 id 回查必须成功：${shown.reason ?? ''}`);
    assert.equal(shown.plan.id, planId);

    // 每一次建计划都要在时间线上留一条 route 事件，否则"什么时候改过路由"无法取证
    assert.ok(Array.isArray(shown.events), 'show 必须返回 events');
    assert.ok(shown.events.length >= 1, 'plan 至少产生一条事件');
  } finally {
    h.cleanup();
  }
});

test('子代理身份调 work_plan 必须被拒（只允许根 Lead），且不抛错', async () => {
  const h = boot();
  try {
    const tool = h.tools.get('work_plan');
    // 身份只认宿主第二参：无会话 id = 拿不到身份；header.origin='subagent' = 子代理。
    // 注意根会话（没有 origin 标记）在组织里就是同一个 Lead 的工作窗口，不能被当成子代理拒掉。
    for (const args2 of [{}, { agent: { session: { id: 'session-fixture-child', header: { origin: 'subagent' } } } }]) {
      const result = await tool.execute({
        action: 'plan', goal: '子代理不该能开账本',
        slices: [{ title: 'x', route: 'self', m0_reason: 'y' }],
      }, args2);
      assert.equal(result.ok, false, '子代理/无身份调用必须被拒');
      assert.match(String(result.reason), /根 ?Lead/, `拒绝理由要说清是谁被拒：${result.reason}`);
    }
    // 反面对照：根会话（无 origin 标记）必须能开，否则上面的拒绝可能是"谁都不给用"
    const asRoot = await tool.execute({ action: 'list' }, ROOT_LEAD);
    assert.equal(asRoot.ok, true, '根会话必须能用 work_plan');
    // 拒掉之后账本必须是空的：拒绝不能留下半条记录
    assert.deepEqual(asRoot.plans, []);
  } finally {
    h.cleanup();
  }
});

test('真实注册对象：work_plan 的 plan/list/show 渲染为 content 数组、可无损读回且不重复建计划', async () => {
  const h = boot();
  try {
    const tool = h.tools.get('work_plan');
    assert.ok(tool, 'apply 必须注册 work_plan');

    // list（空库）：原报错在 list 上就触发，渲染结果必须是宿主可消费的数组
    const empty = await tool.execute({ action: 'list' }, ROOT_LEAD);
    assert.equal(empty.ok, true, empty.reason);
    const emptyRead = hostRead(tool, { action: 'list' }, empty);
    assert.equal(emptyRead.content[0].type, 'text');
    assert.deepEqual(emptyRead.value, empty);
    assert.deepEqual(emptyRead.value.plans, []);

    // plan：根 Lead 照常可建，渲染后读回的业务值与 execute 返回值逐字段一致
    const planned = await tool.execute({
      action: 'plan',
      goal: '真实注册对象渲染回归',
      slices: [{ title: '单文件修复', route: 'self', m0_reason: '单写者自验' }],
    }, ROOT_LEAD);
    assert.equal(planned.ok, true, planned.reason);
    const plannedRead = hostRead(tool, { action: 'plan', goal: '真实注册对象渲染回归' }, planned);
    assert.deepEqual(plannedRead.value, planned);
    assert.equal(plannedRead.value.action, 'plan');
    assert.match(plannedRead.value.planId, /^wp_/);

    // show：按 id 回查，文本无损还原
    const shown = await tool.execute({ action: 'show', plan_id: planned.planId }, ROOT_LEAD);
    assert.equal(shown.ok, true, shown.reason);
    const shownRead = hostRead(tool, { action: 'show', plan_id: planned.planId }, shown);
    assert.deepEqual(shownRead.value, shown);
    assert.equal(shownRead.value.plan.id, planned.planId);

    // list + 多次渲染是只读的：不得重复创建计划，也不能改坏返回对象
    const listed = await tool.execute({ action: 'list' }, ROOT_LEAD);
    assert.equal(listed.ok, true, listed.reason);
    const listedRead = hostRead(tool, { action: 'list' }, listed);
    assert.deepEqual(listedRead.value, listed);
    assert.equal(listedRead.value.plans.length, 1);
    assert.equal(listedRead.value.plans[0].id, planned.planId);
    const againRead = hostRead(tool, { action: 'list' }, listed);
    assert.deepEqual(againRead.value, listed);
    const after = await tool.execute({ action: 'list' }, ROOT_LEAD);
    assert.equal(after.plans.length, 1, '渲染不得产生新记录');
    assert.equal(after.plans[0].id, planned.planId);
  } finally {
    h.cleanup();
  }
});

test('真实注册对象：work_plan 的拒绝结果（非根 Lead、未知 action、缺 plan_id）也能按 content 数组读取', async () => {
  const h = boot();
  try {
    const tool = h.tools.get('work_plan');
    const child = { agent: { session: { id: 'session-fixture-child', header: { origin: 'subagent' } } } };
    const denied = await tool.execute({
      action: 'plan', goal: '不应写入', slices: [{ title: 'x', route: 'self', m0_reason: 'y' }],
    }, child);
    assert.equal(denied.ok, false);
    assert.match(String(denied.reason), /根 Lead/);
    const deniedRead = hostRead(tool, { action: 'plan' }, denied);
    assert.deepEqual(deniedRead.value, denied);
    assert.equal(deniedRead.value.ok, false);
    assert.match(deniedRead.value.reason, /只允许/);
    assertLosslessJson(deniedRead.value, 'denied');

    for (const [args, pattern] of [
      [{ action: 'drop_table' }, /未知 action/],
      [{ action: 'show' }, /需要 plan_id/],
    ]) {
      const rejected = await tool.execute(args, ROOT_LEAD);
      assert.equal(rejected.ok, false);
      assert.match(rejected.reason, pattern);
      const read = hostRead(tool, args, rejected);
      assert.deepEqual(read.value, rejected);
      assertLosslessJson(read.value, `rejected:${args.action}`);
    }

    // 拒绝与渲染之后账本仍为空：没有半条记录
    const listed = await tool.execute({ action: 'list' }, ROOT_LEAD);
    assert.equal(listed.ok, true);
    assert.deepEqual(hostRead(tool, { action: 'list' }, listed).value.plans, []);
  } finally {
    h.cleanup();
  }
});

// ── 文案：顺序闸门 / 动态升级 / 账本 ──

const flow = SKILLS['mind-workflow'].content;
const org = SKILLS['mind-org'].content;

test('mind-workflow 教的是"先判活再落人"，不是"先探测有没有人再决定派不派"', () => {
  // G0 必须排在档位判断之前，且写明先看工作本身
  assert.match(flow, /G0/, '流程卡必须把「是否需要派」立成 G0');
  assert.ok(flow.indexOf('G0') < flow.indexOf('G1 清晰度'), 'G0 必须排在 G1 之前');
  assert.match(flow, /不先探测有没有可接活的人/, '必须显式否掉"先看人再决定派不派"的顺序');
  assert.doesNotMatch(flow, /先探测有没有可接活的人再决定要不要派/, '不许把错顺序写成规则');
  assert.match(flow, /required_role/, '定完"要派"必须先定 required_role');
  // 承接缺口的分级动作要逐条写全
  for (const needle of ['org post_create', 'org open', 'org project_bootstrap', '缺技能']) {
    assert.ok(flow.includes(needle), `承接缺口表缺 ${needle}`);
  }
  assert.match(flow, /临时独立调研 \/ 评审/, '临时调研/评审直接派子代理，不建岗位卡');
  assert.match(flow, /不得因为缺人/, '缺人/缺技能不是退回自己做的理由');
  assert.match(flow, /创建或派发失败/, '只有创建/派发失败才允许 blocked 或 fallback');
  assert.match(flow, /fallback/, '兜底要显式写明，不能静默降级');
});

test('mind-workflow 把 workflow 当 Work Plan 账本写清时点与规则', () => {
  assert.ok(flow.includes('`work_plan`'), '内建技能必须教真实工具名 work_plan（workflow 会被宿主同名工具遮蔽）');
  for (const needle of [
    'action: "plan"', 'action: "complete"', 'action: "progress"',
    'action: "close"', 'action: "escalate"', 'action: "promote"',
  ]) {
    assert.ok(flow.includes(needle), `账本规则缺 ${needle}`);
  }
  assert.match(flow, /必须带证据/, 'complete 必须要求证据');
  assert.match(flow, /先核验 gaps/, 'close 前必须先核验缺口');
  assert.match(flow, /in_loop/, 'progress 要看 in_loop');
  assert.match(flow, /停滞重规划/, '停滞要触发 replan，而不是重写原计划');
  assert.ok(flow.includes('add_slice') && flow.includes('assign'), '停滞重规划要落到 add_slice + assign');
  assert.match(flow, /动态升级/, '范围/风险变大要动态升级');
  assert.ok(flow.indexOf('停滞重规划') > flow.indexOf('progress'), '停滞由 progress 判定触发');
  assert.match(flow, /升级时保留已完成工作/, '升级不能把已完成工作清零');
  assert.match(flow, /交接包/, '升级必须写交接包给下一棒');
  assert.match(flow, /单写者|唯一写者/, '共享文件冲突要有单写者规则');
  assert.match(flow, /只读/, '评审者只读，不并发改同一文件');
  assert.match(flow, /light/, '策略档位要可见');
  assert.match(flow, /standard/, '策略档位要可见');
  assert.match(flow, /strict/, '策略档位要可见');
  assert.match(flow, /独立评审不能等于实现者/, '独立评审不能由实现者兼任');
});

test('mind-org 补了 job 创建顺序与职责，且原派活纪律未回退', () => {
  assert.match(org, /岗位 → 席位 → 项目\/负责人 → 任务 → 派发/, 'job 创建设置顺序要写进组织卡');
  assert.match(org, /不许自行改判据/, '职责边界：判据归 Lead');
  // 原有断言继续咬人：这两条是插件的内建规则，不是某个用户的偏好
  assert.match(org, /可并行的活默认走派活线/);
  assert.match(org, /自己做要先说明权衡/);
});
