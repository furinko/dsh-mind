import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maturity, MATURITY_WEIGHT, STAGES, POLARITIES } from '../src/maturity.js';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';

/**
 * 假 lookup：和 recall 里真实那个同形（state + outcome）。
 * 传字符串等价于 { state }（outcome 缺省 = 没表态）。
 */
const lookup = (states) => (id) => {
  if (!(id in states)) return undefined;
  const v = states[id];
  return typeof v === 'string' ? { state: v } : v;
};

const item = (over = {}) => ({ outcome: null, derived_from: '[]', steps: '[]', ...over });
const stageOf = (it, states) => maturity(it, lookup(states)).stage;
const whyOf = (it, states) => maturity(it, lookup(states)).because;

/** 两条明确成功的证据。 */
const OK2 = { a: { state: 'active', outcome: 'success' }, b: { state: 'active', outcome: 'success' } };
const edges = (...list) => JSON.stringify(list);
const edge = (id, polarity) => (polarity ? { id, polarity } : { id });

// ── 基础三态 ──

test('没有证据 → observed（because=insufficient）', () => {
  assert.equal(stageOf(item(), {}), 'observed');
  assert.equal(whyOf(item(), {}), 'insufficient');
  assert.equal(stageOf(item({ derived_from: edges('a', 'b') }), {}), 'observed',
    '证据 id 全都查不到时也只能是 observed');
});

test('2 条 active 证据 + 都明确 success → concluded（because=ok）', () => {
  const it = item({ derived_from: edges('a', 'b') });
  assert.equal(stageOf(it, OK2), 'concluded');
  assert.equal(whyOf(it, OK2), 'ok');
});

test('2 条 active 证据 + 都有步骤 → actionable', () => {
  const steps = JSON.stringify(['先看日志', '再回滚', '最后复跑']);
  assert.equal(stageOf(item({ derived_from: edges('a', 'b'), steps }), OK2), 'actionable');
});

test('负证据：本条目 outcome=failure / corrected 直接退回 observed（because=refuted）', () => {
  for (const outcome of ['failure', 'corrected']) {
    const it = item({ outcome, derived_from: edges('a', 'b'), steps: JSON.stringify(['x']) });
    assert.equal(stageOf(it, OK2), 'observed', `${outcome} 应压过证据条数`);
    assert.equal(whyOf(it, OK2), 'refuted', '被推翻 ≠ 从未证明');
  }
});

test('证据失效自动降级：一条被 superseded 就掉回 observed', () => {
  const it = item({ derived_from: edges('a', 'b') });
  assert.equal(stageOf(it, OK2), 'concluded');
  assert.equal(stageOf(it, { a: { state: 'active', outcome: 'success' }, b: { state: 'superseded' } }), 'observed');
});

test('证据全失效 → because=stale_evidence（与"从未证明"分开）', () => {
  const it = item({ derived_from: edges('a', 'b') });
  assert.equal(whyOf(it, { a: 'superseded', b: 'superseded' }), 'stale_evidence');
});

test('kind 不参与判断：工具类同样受证据规则约束', () => {
  assert.equal(stageOf(item({ kind: 'tool', derived_from: edges('a', 'b') }), OK2), 'concluded');
  assert.equal(stageOf(item({ kind: 'tool', steps: JSON.stringify(['x']), derived_from: edges('a', 'b') }), OK2), 'actionable');
});

test('坏数据不抛错：derived_from / steps 不是合法 JSON 时按空处理', () => {
  assert.equal(stageOf(item({ derived_from: '不是 JSON' }), {}), 'observed');
  assert.equal(stageOf(item({ derived_from: '{"id":"a"}' }), {}), 'observed', '对象不是数组也只是空');
  assert.equal(stageOf(item({}), {}), 'observed');
});

test('三档权重单调：observed < concluded < actionable', () => {
  assert.deepEqual(STAGES, ['observed', 'concluded', 'actionable']);
  assert.ok(MATURITY_WEIGHT.observed < MATURITY_WEIGHT.concluded);
  assert.ok(MATURITY_WEIGHT.concluded < MATURITY_WEIGHT.actionable);
});

test('because 四个值都能出现：ok / insufficient / refuted / stale_evidence', () => {
  const seen = new Set([
    whyOf(item({ derived_from: edges('a', 'b') }), OK2),
    whyOf(item(), {}),
    whyOf(item({ derived_from: edges('f1', 'f2') }),
      { f1: { state: 'active', outcome: 'failure' }, f2: { state: 'active', outcome: 'failure' } }),
    whyOf(item({ derived_from: edges('x') }), { x: 'superseded' }),
  ]);
  assert.deepEqual([...seen].sort(), ['insufficient', 'ok', 'refuted', 'stale_evidence']);
});

// ── 极性在边上（#76） ──

test('旧格式 ["a","b"] + a/b 都 success → concluded（向后兼容）', () => {
  assert.equal(stageOf(item({ derived_from: '["a","b"]' }), OK2), 'concluded');
});

test('边的极性压过条目属性：refutes 边 + 证据本身 success → observed', () => {
  const it = item({ derived_from: edges(edge('a', 'refutes')) });
  const states = { a: { state: 'active', outcome: 'success' } };
  assert.equal(stageOf(it, states), 'observed', '边说削弱，条目说成功——边赢');
  assert.equal(whyOf(it, states), 'refuted');
});

test('同一条目在两个结论里方向相反 → 两个结论判定不同（极性是边属性）', () => {
  const x = { state: 'active', outcome: 'success' };
  const asSupport = item({ derived_from: edges(edge('x', 'supports'), edge('y', 'supports')) });
  const asRefute = item({ derived_from: edges(edge('x', 'refutes'), edge('y', 'refutes')) });
  const states = { x, y: x };
  assert.equal(stageOf(asSupport, states), 'concluded');
  assert.equal(stageOf(asRefute, states), 'observed', '同一条证据削弱这个结论时，它就不该被算成结论');
});

test('边极性整条覆盖：supports + refutes + 条目 success，方向由边决定', () => {
  const it = item({ derived_from: edges(edge('a', 'supports'), edge('b', 'refutes')) });
  const states = { a: { state: 'active', outcome: 'success' }, b: { state: 'active', outcome: 'success' } };
  assert.equal(stageOf(it, states), 'observed', 'net = 0，不足 2');
});

test('中性边不计入分子分母：8 条 null + 2 条 refutes → observed', () => {
  const ids = [];
  const states = {};
  for (let i = 0; i < 8; i++) { ids.push(edge(`n${i}`)); states[`n${i}`] = { state: 'active' }; }
  ids.push(edge('f1', 'refutes'), edge('f2', 'refutes'));
  states.f1 = { state: 'active' };
  states.f2 = { state: 'active' };
  const r = maturity(item({ derived_from: JSON.stringify(ids) }), lookup(states));
  assert.equal(r.stage, 'observed', '没表态的观察不该被当成支持票');
});

test('liveness 与极性都要判：supports 边指向已 superseded 的证据 → observed', () => {
  const it = item({ derived_from: edges(edge('a', 'supports'), edge('b', 'supports')) });
  const states = { a: { state: 'active', outcome: 'success' }, b: { state: 'superseded' } };
  assert.equal(stageOf(it, states), 'observed', '已作废的支持不是支持');
});

// ── 净值 + 胜率下限（前面几轮） ──

const tally = (wins, losses) => {
  const list = [];
  const states = {};
  for (let i = 0; i < wins; i++) { list.push(edge(`w${i}`, 'supports')); states[`w${i}`] = { state: 'active' }; }
  for (let i = 0; i < losses; i++) { list.push(edge(`l${i}`, 'refutes')); states[`l${i}`] = { state: 'active' }; }
  return { list, states };
};
const byTally = (wins, losses) => {
  const { list, states } = tally(wins, losses);
  return maturity(item({ derived_from: JSON.stringify(list) }), lookup(states));
};

test('10 成 8 败 → observed：净值够（2）但比例只有 55%', () => {
  const r = byTally(10, 8);
  assert.equal(r.stage, 'observed');
  assert.equal(r.because, 'insufficient');
});

test('4 成 2 败 → concluded：成功率正好 2/3，压线放行', () => {
  assert.equal(byTally(4, 2).stage, 'concluded');
});

test('5 成 3 败 → observed：成功率 62.5%，掉到 2/3 以下', () => {
  assert.equal(byTally(5, 3).stage, 'observed');
});

test('3 成 1 败 → concluded：净值 2，比例 75%', () => {
  assert.equal(byTally(3, 1).stage, 'concluded');
});

test('2 成 0 败 → concluded（门槛下限）', () => {
  assert.equal(byTally(2, 0).stage, 'concluded');
});

test('3 成 0 败 → concluded（确认胜率下限不误伤干净样本）', () => {
  assert.equal(byTally(3, 0).stage, 'concluded');
  assert.equal(byTally(3, 0).because, 'ok');
});

test('被胜率下限挡下时 because=insufficient，而不是 refuted', () => {
  assert.equal(byTally(10, 8).because, 'insufficient');
});

test('极性枚举固定三个值', () => {
  assert.deepEqual(POLARITIES, ['supports', 'refutes', 'neutral']);
});

// ── 写入侧：derivedFrom 接受两种形状 ──

test('write() 接受字符串与边对象混合，存原样；非法 polarity 被拒', () => {
  const db = openIndex(':memory:');
  const mk = (o) => write(db, {
    kind: 'lesson', sourceType: 'verified', evidence: '核对过', supports: [],
    ifWrong: '这条若是错的，行为会不同', scope: 'post:art-lead', ...o,
  });

  const a = mk({ title: '观察一：灰度降低回滚率' });
  const b = mk({ title: '观察二：灰度期间告警提前' });
  const mixed = mk({
    title: '灰度是回滚风险的正解',
    derivedFrom: [a.id, { id: b.id, polarity: 'refutes' }],
  });
  assert.equal(mixed.ok, true);
  const row = db.prepare('SELECT derived_from FROM b_items WHERE id = ?').get(mixed.id);
  assert.deepEqual(JSON.parse(row.derived_from), [a.id, { id: b.id, polarity: 'refutes' }],
    '字符串保持字符串、边对象保持对象，读取侧统一解释');

  const bad = mk({ title: '极性写错的条目', derivedFrom: [{ id: a.id, polarity: 'maybe' }] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /polarity 不在枚举内/);
  db.close();
});

// ── 现状 ──

test('【现状】tool_verify_at 是空列：没有写入入口，expired 也不降级', () => {
  const db = openIndex(':memory:');
  const e1 = write(db, { kind: 'fact', title: '观察一 jq 可解析接口返回', sourceType: 'verified', evidence: '核对过', supports: [], outcome: 'success', ifWrong: '我就不会用 jq 解析' }).id;
  const e2 = write(db, { kind: 'fact', title: '观察二 jq 在 1.7 支持 rawfile', sourceType: 'verified', evidence: '核对过', supports: [], outcome: 'success', ifWrong: '我就会改用手写解析' }).id;
  const tool = write(db, {
    kind: 'tool', title: '用 jq 解析接口返回', sourceType: 'verified',
    evidence: '实测可用', supports: [], toolVersion: '1.7', derivedFrom: [e1, e2],
    ifWrong: '我就会继续用 grep 拼字符串',
  });

  const row = db.prepare('SELECT * FROM b_items WHERE id = ?').get(tool.id);
  assert.equal(row.tool_version, '1.7', 'toolVersion 有落点');
  assert.equal(row.tool_verify_at, null, '复验期没有任何接口能写进来');

  db.prepare('UPDATE b_items SET tool_verify_at = 1 WHERE id = ?').run(tool.id);
  const expired = db.prepare('SELECT * FROM b_items WHERE id = ?').get(tool.id);
  const rowLookup = (id) => db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get(id);
  assert.equal(maturity(expired, rowLookup).stage, 'concluded', '过期不降级：当前没有任何读取点');
  db.close();
});
