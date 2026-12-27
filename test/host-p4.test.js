/**
 * P4 宿主形状边界收口回归：
 * A. 静态路径：旧位置 caller / skill-view 模块已删除，迁移到 src/host/**；src/test/scripts 无旧路径引用；
 *    业务/组合根只从 ./host/** 导入这两块，导入映射逐文件固定。
 * B. 静态深层形状：去注释后的非 host 源码不得读取 caller 身份形状或 skill-view 深层形状；
 *    index.js 等仅保留已逐条登记并按「文件 + 规则 + 原始行」精确限额的 P3 残留（不豁免新增/复制）。
 * C. 导出与行为：迁移前后导出名、签名与行为不变；真实入口 index.js 可加载；现代/旧版技能视图分支可执行。
 *
 * 全部使用源码文本与内存对象；不触碰真实数据根、真库与真实插件加载。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as callerHost from '../src/host/caller.js';
import * as skillViewHost from '../src/host/skill-view.js';
import * as entry from '../src/index.js';
import { refreshSkillRefs } from '../src/org.js';
import { stripComments, jsFiles } from './helpers/source-scan.js';
import { analyzeSkillAliasShapes } from './helpers/skill-alias-scan.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SRC = join(ROOT, 'src');
const HOST = join(SRC, 'host');
const MODULE_NAMES = ['caller', 'skill-view'];
const oldModulePath = (name) => join(SRC, `${name}.js`);
const hostModulePath = (name) => join(HOST, `${name}.js`);
const posix = (path) => relative(ROOT, path).replaceAll('\\', '/');

function allFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

// 代码里的相对路径字面量（import/export/require/动态 import/普通字符串）；注释已由 stripComments 去掉。
const RELATIVE_SPECIFIER = /(['"`])(\.\.?[\\/][^'"`\r\n]*)\1/g;
function relativeSpecifiers(code) {
  const out = [];
  const re = new RegExp(RELATIVE_SPECIFIER.source, 'g');
  let match;
  while ((match = re.exec(code))) out.push({ spec: match[2], index: match.index });
  return out;
}

// ════════════════════════════════════════════════════════════════════
// A. 静态路径与导入映射
// ════════════════════════════════════════════════════════════════════

test('host-p4 静态路径：旧位置模块已删除并迁入 src/host/**，src/test/scripts 零旧路径引用', () => {
  for (const name of MODULE_NAMES) {
    assert.equal(existsSync(oldModulePath(name)), false, `旧位置仍存在：src/${name}.js`);
    assert.equal(existsSync(hostModulePath(name)), true, `新位置缺失：src/host/${name}.js`);
  }
  const oldTargets = new Set(MODULE_NAMES.map((name) => resolve(oldModulePath(name)).toLowerCase()));
  const offenders = [];
  for (const dirName of ['src', 'test', 'scripts']) {
    for (const file of allFiles(join(ROOT, dirName))) {
      const code = stripComments(readFileSync(file, 'utf8'));
      for (const { spec, index } of relativeSpecifiers(code)) {
        if (oldTargets.has(resolve(dirname(file), spec).toLowerCase())) {
          const line = code.slice(0, index).split('\n').length;
          offenders.push(`${posix(file)}:${line}: ${spec}`);
        }
      }
    }
  }
  assert.deepEqual(offenders, [], `仍存在指向旧位置模块的引用：\n${offenders.join('\n')}`);
});

test('host-p4 静态导入：业务/组合根只从 ./host/** 导入 caller 与 skill-view，映射逐文件固定', () => {
  const expected = new Map([
    ['src/index.js', ['./host/skill-view.js', './host/caller.js']],
    ['src/board-actions.js', ['./host/caller.js', './host/skill-view.js']],
    ['src/discussions.js', ['./host/caller.js']],
    ['src/org.js', ['./host/skill-view.js', './host/caller.js']],
    ['src/workflow.js', ['./host/caller.js']],
  ]);
  for (const [rel, specifiers] of expected) {
    const code = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
    for (const spec of specifiers) {
      const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(code, new RegExp(`\\bfrom\\s*['"]${escaped}['"]`), `${rel} 必须从 ${spec} 导入`);
    }
  }
  const hostPrefix = resolve(HOST).toLowerCase() + sep;
  const misplaced = [];
  for (const file of jsFiles(SRC)) {
    if (resolve(file).toLowerCase().startsWith(hostPrefix)) continue;
    const code = stripComments(readFileSync(file, 'utf8'));
    for (const { spec, index } of relativeSpecifiers(code)) {
      const base = spec.split(/[\\/]/).pop();
      if (!MODULE_NAMES.some((name) => base === `${name}.js`)) continue;
      const target = resolve(dirname(file), spec).toLowerCase();
      if (!target.startsWith(hostPrefix)) {
        const line = code.slice(0, index).split('\n').length;
        misplaced.push(`${posix(file)}:${line}: ${spec}`);
      }
    }
  }
  assert.deepEqual(misplaced, [], `非 host 源码不得导入 src/host/** 之外的 caller / skill-view：\n${misplaced.join('\n')}`);
});

// ════════════════════════════════════════════════════════════════════
// B. 静态深层形状与精确白名单
// ════════════════════════════════════════════════════════════════════

const DEEP_SHAPE_RULES = [
  // caller 身份解析：宿主执行第二参 / 身份会话与 header.origin。
  // 仅 args2.agent 的透传（不含 .session）单列，便于把 P3 已移交适配层的派活载荷转发与身份读取分开记账。
  { id: 'caller-args2-agent', pattern: /\bargs2\s*(?:\?\.|\.)\s*agent\b(?!\s*(?:\?\.|\.)\s*session\b)/g },
  { id: 'caller-args2-agent-session', pattern: /\bargs2\s*(?:\?\.|\.)\s*agent\s*(?:\?\.|\.)\s*session\b/g },
  { id: 'caller-agent-session-header', pattern: /\bagent\s*(?:\?\.|\.)\s*session\s*(?:\?\.|\.)\s*header\b/g },
  { id: 'caller-header-origin', pattern: /\bheader\s*(?:\?\.|\.)\s*origin\b/g },
  { id: 'caller-session-header-origin', pattern: /\bsession\s*(?:\?\.|\.)\s*header\s*(?:\?\.|\.)\s*origin\b/g },
  { id: 'caller-agent-session-id', pattern: /\bagent\s*(?:\?\.|\.)\s*session\s*(?:\?\.|\.)\s*id\b/g },
  // skill-view 深层形状：会话表面/事件、工作目录服务、工具 guard 与技能服务、单主机约束、技能条目字段。
  { id: 'skill-surface', pattern: /\bsurface\b/g },
  { id: 'skill-eventAt', pattern: /\beventAt\b/g },
  { id: 'skill-workingDirectory', pattern: /\bworkingDirectory\b/g },
  { id: 'skill-wd-member', pattern: /\bwd\s*(?:\?\.|\.)\s*(?:host|ensure|get)\b/g },
  { id: 'skill-checkGuards', pattern: /\bcheckGuards\b/g },
  { id: 'skill-tools-get-skill', pattern: /\.\s*get\s*(?:\?\.)?\s*\(\s*(['"`])skill\1/g },
  { id: 'skill-dot-snapshot', pattern: /\.\s*snapshot\b/g },
  { id: 'skill-skills-get', pattern: /\bskills\s*(?:\?\.|\.)\s*get\b/g },
  { id: 'skill-skills-resolve', pattern: /\bskills\s*(?:\?\.|\.)\s*resolve\b/g },
  { id: 'skill-skills-index', pattern: /\bskills\s*(?:\?\.)?\s*\[\s*(['"`])(?:snapshot|get|resolve)\1\s*\]/g },
  {
    id: 'skill-source-member',
    pattern: /(?:(?:\benv|\bhost)\s*(?:\?\.|\.)\s*get(?:Service)?|\bgetService)\s*(?:\?\.)?\s*\(\s*(['"`])skills\1\s*\)\s*(?:\?\.|\.)\s*(?:snapshot|get|resolve)\b/g,
  },
  {
    id: 'skill-source-index',
    pattern: /(?:(?:\benv|\bhost)\s*(?:\?\.|\.)\s*get(?:Service)?|\bgetService)\s*(?:\?\.)?\s*\(\s*(['"`])skills\1\s*\)\s*(?:\?\.)?\s*\[\s*(['"`])(?:snapshot|get|resolve)\2\s*\]/g,
  },
  { id: 'skill-toolExecHosts', pattern: /\btoolExecHosts\b/g },
  { id: 'skill-allowHostSwitch', pattern: /\ballowHostSwitch\b/g },
  { id: 'skill-modelInvocable', pattern: /\bmodelInvocable\b/g },
  { id: 'skill-resourceBase', pattern: /\bresourceBase\b/g },
  { id: 'skill-invocation', pattern: /\binvocation\b/g },
  // provider/source 只按技能条目变量限定，避免误伤 embed 的 provider 与普通 data.source。
  { id: 'skill-entry-provider-source', pattern: /\b(?:summary|def|definition|skill|entry|s)\s*(?:\?\.|\.)\s*(?:provider|source)\b/g },
  { id: 'skill-declares', pattern: /\bdeclares\b/g },
  { id: 'skill-setRoot', pattern: /\bsetRoot\b/g },
];

/**
 * P3 残留的精确白名单：key = 文件 | 规则 id | 去首尾空白的原始行；max = 该行允许命中次数。
 * 仅豁免这里逐条登记的既有形状；任何新增文件/新行/同文件新表达式都会让断言变红。
 * 条目消失（例如后续把残留迁入适配层）时也要求同步收紧本表与文档，不保留过期许可。
 */
const allow = (file, rule, lineText, reason, max = 1) => [
  `${file}|${rule}|${lineText}`, { max, reason },
];
const RESIDUAL_ALLOWLIST = new Map([
  // SQL schema 模板字符串里的 `--` 注释文本：不是可执行 JS，不读任何宿主对象。
  allow('src/db.js', 'caller-args2-agent-session',
    `-- 活指针：现在谁在扮演这个席位（由工具执行时的 args2.agent.session.id 写入，`,
    'SQL schema 模板字符串内注释，非可执行 JS'),
  allow('src/db.js', 'caller-agent-session-id',
    `-- 活指针：现在谁在扮演这个席位（由工具执行时的 args2.agent.session.id 写入，`,
    'SQL schema 模板字符串内注释，非可执行 JS'),
  // P3 已收口的派活载荷透传：只把宿主执行上下文原样交给 env.invokeSubagent / 预检，不解析身份。
  allow('src/discussions.js', 'caller-args2-agent',
    `agent: args2?.agent,`,
    'P3 派活执行载荷透传（交 env.invokeSubagent），不解析身份'),
  allow('src/index.js', 'caller-args2-agent',
    `agent: args2?.agent,`,
    'P3 派活执行载荷透传（交 host.invokeSubagent / 预检），不解析身份'),
  // P3 已登记的提示段上下文形状：只决定提示注入/目录显示，不是工具调用方身份解析。
  allow('src/index.js', 'caller-agent-session-header',
    `return context?.agent?.session?.header?.origin === 'subagent' ? '' : WORKFLOW_HINT;`,
    'P3 提示段 mind:workflow 的只读上下文形状'),
  allow('src/index.js', 'caller-header-origin',
    `return context?.agent?.session?.header?.origin === 'subagent' ? '' : WORKFLOW_HINT;`,
    'P3 提示段 mind:workflow 的只读上下文形状'),
  allow('src/index.js', 'caller-session-header-origin',
    `return context?.agent?.session?.header?.origin === 'subagent' ? '' : WORKFLOW_HINT;`,
    'P3 提示段 mind:workflow 的只读上下文形状'),
  allow('src/index.js', 'caller-agent-session-header',
    `const header = context?.agent?.session?.header;`,
    'P3 提示段 mind:catalog 的只读上下文形状'),
  allow('src/index.js', 'caller-header-origin',
    `const isRoot = Boolean(sessionId && header && header.origin !== 'subagent');`,
    'P3 提示段 mind:catalog 的只读上下文形状'),
  allow('src/index.js', 'caller-agent-session-id',
    `try { sessionId = context?.agent?.session?.id ?? null; } catch { sessionId = null; }`,
    'P3 提示段 mind:catalog 的只读上下文形状'),
  // P3 事件 / Agent 对象载荷形状：只用于只读 guard 安装/恢复与 agent/disposed 清理，不来自工具第二参身份解析。
  allow('src/index.js', 'caller-agent-session-id',
    `const sessionId = agent?.session?.id ?? agent?.id ?? null;`,
    'P3 事件/Agent 载荷形状（installDiscussionGuard 与 restoreDiscussionGuard 同形两处）', 2),
  allow('src/index.js', 'caller-agent-session-id',
    `const id = payload?.agent?.session?.id ?? payload?.agent?.id ?? null;`,
    'P3 agent/disposed 事件载荷形状（活指针清理）'),
]);

function scanSourceDeepShapes(raw) {
  const code = stripComments(raw);
  const rawLines = raw.split(/\r?\n/);
  const findings = [];
  const record = (rule, index, match) => {
    const line = code.slice(0, index).split('\n').length;
    findings.push({ rule, line, lineText: (rawLines[line - 1] ?? '').trim(), match });
  };
  for (const rule of DEEP_SHAPE_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match;
    while ((match = re.exec(code))) {
      record(rule.id, match.index, match[0]);
      if (match[0].length === 0) re.lastIndex += 1;
    }
  }
  for (const finding of analyzeSkillAliasShapes(code)) {
    record(finding.rule, finding.index, finding.match);
  }
  return findings;
}

function scanDeepShapes() {
  const hostPrefix = resolve(HOST).toLowerCase() + sep;
  const findings = [];
  for (const file of jsFiles(SRC)) {
    if (resolve(file).toLowerCase().startsWith(hostPrefix)) continue;
    for (const finding of scanSourceDeepShapes(readFileSync(file, 'utf8'))) {
      findings.push({ file: posix(file), ...finding });
    }
  }
  return findings;
}

const findingKey = (finding) => `${finding.file}|${finding.rule}|${finding.lineText}`;
const describeFinding = (finding) => `${finding.file}:${finding.line} [${finding.rule}] ${finding.match} :: ${finding.lineText}`;

test('host-p4 静态深层形状：非 host 源码不得直读 caller 身份与 skill-view 深层形状，白名单仅限已登记 P3 残留', () => {
  const findings = scanDeepShapes();
  const used = new Map();
  const unexpected = [];
  for (const finding of findings) {
    const key = findingKey(finding);
    if (RESIDUAL_ALLOWLIST.has(key)) used.set(key, (used.get(key) ?? 0) + 1);
    else unexpected.push(describeFinding(finding));
  }
  assert.deepEqual(unexpected, [], `非 host 源码出现未登记宿主深层形状：\n${unexpected.join('\n')}`);

  const overBudget = [];
  for (const [key, count] of used) {
    const allowance = RESIDUAL_ALLOWLIST.get(key);
    if (count !== allowance.max) overBudget.push(`${key} :: 命中 ${count}，白名单 ${allowance.max}`);
  }
  assert.deepEqual(overBudget, [], `白名单命中次数与登记不一致：\n${overBudget.join('\n')}`);

  const stale = [];
  for (const [key, allowance] of RESIDUAL_ALLOWLIST) {
    if (!used.has(key)) stale.push(`${key} :: ${allowance.reason}`);
  }
  assert.deepEqual(stale, [], `白名单条目已不再命中，请同步收紧白名单：\n${stale.join('\n')}`);

  // 边界非空转：两份迁移模块必须命中各自应有的规则；若规则写错/失效，这里先红。
  const callerCode = stripComments(readFileSync(join(HOST, 'caller.js'), 'utf8'));
  const skillCode = stripComments(readFileSync(join(HOST, 'skill-view.js'), 'utf8'));
  const ruleCount = (code, id) => {
    const rule = DEEP_SHAPE_RULES.find((item) => item.id === id);
    assert.ok(rule, `规则缺失：${id}`);
    return [...code.matchAll(new RegExp(rule.pattern.source, rule.pattern.flags))].length;
  };
  for (const id of [
    'caller-args2-agent-session', 'caller-agent-session-header', 'caller-header-origin',
    'caller-session-header-origin', 'caller-agent-session-id',
  ]) {
    assert.ok(ruleCount(callerCode, id) > 0, `src/host/caller.js 应命中规则 ${id}`);
  }
  for (const id of [
    'skill-surface', 'skill-eventAt', 'skill-workingDirectory', 'skill-wd-member', 'skill-checkGuards',
    'skill-tools-get-skill', 'skill-dot-snapshot', 'skill-skills-get', 'skill-source-member', 'skill-toolExecHosts',
    'skill-allowHostSwitch', 'skill-modelInvocable', 'skill-resourceBase', 'skill-invocation',
    'skill-entry-provider-source', 'skill-declares', 'skill-setRoot',
  ]) {
    assert.ok(ruleCount(skillCode, id) > 0, `src/host/skill-view.js 应命中规则 ${id}`);
  }
  const aliasRulesOnHost = new Set(analyzeSkillAliasShapes(skillCode).map((finding) => finding.rule));
  assert.ok(aliasRulesOnHost.has('skill-alias-member'), 'src/host/skill-view.js 的 skills 别名成员访问应被有限跟踪命中');
});

// 独立复核 p4-review 给出的完整别名注入样本：每一个形态都必须被静态守卫命中。
const REVIEWER_ALIAS_SAMPLE = "const __p4AliasProbe = (env) => { const s = env.get?.('skills'); const { snapshot } = env.get?.('skills') ?? {}; return { got: s?.get?.('x'), resolved: s?.resolve, indexed: s?.['snapshot'], destructured: snapshot, directResolveOnly: (skills) => Boolean(skills.resolve) }; };";

test('host-p4 静态守卫自测：复核完整别名样本逐形态命中，Map/Promise/无关解构与遮蔽零误报', () => {
  const sampleFindings = scanSourceDeepShapes(REVIEWER_ALIAS_SAMPLE);
  const actual = sampleFindings.map((finding) => `${finding.rule} ${finding.match}`).sort();
  assert.deepEqual(actual, [
    'skill-alias-index s?.[\'snapshot\']',
    'skill-alias-member s?.get',
    'skill-alias-member s?.resolve',
    'skill-skills-resolve skills.resolve',
    'skill-source-destructure snapshot',
  ].sort(), '复核样本必须逐形态命中：别名成员(可选链)、别名下标(字符串字面量)、来源解构、直接 skills.resolve');

  const extraDetections = [
    ["const svc = env.get('skills'); svc.resolve;", ['skill-alias-member svc.resolve']],
    ["const svc = env.get?.('skills') ?? {}; svc['get']('x'); svc?.['snapshot'];",
      ["skill-alias-index svc['get']", "skill-alias-index svc?.['snapshot']"]],
    ["const { get: load, resolve: settle } = env.get?.('skills') ?? {};",
      ['skill-source-destructure get', 'skill-source-destructure resolve']],
    ["const s = env.get('skills'); const { resolve } = s;", ['skill-source-destructure resolve']],
    ["({ snapshot } = env.get('skills') ?? {});", ['skill-source-destructure snapshot']],
    ["env.get('skills').resolve; env.get?.('skills')?.['get'];",
      ["skill-source-index env.get?.('skills')?.['get']", "skill-source-member env.get('skills').resolve"]],
    ["skills['resolve']; skills?.get; skills?.['snapshot'];",
      ["skill-skills-get skills?.get", "skill-skills-index skills?.['snapshot']", "skill-skills-index skills['resolve']"]],
    ["let svc; svc = env.get('skills'); svc.get('x');", ['skill-alias-member svc.get']],
  ];
  for (const [source, expected] of extraDetections) {
    const got = scanSourceDeepShapes(source).map((finding) => `${finding.rule} ${finding.match}`).sort();
    assert.deepEqual(got, [...expected].sort(), `额外正样本未按预期命中：${source}`);
  }

  const safeSamples = [
    // Map.get / Promise.resolve / DB statement .get：常见写法，不是技能服务深层形状。
    "const cache = new Map(); const hit = cache.get('skills'); hit?.get?.('x'); hit.resolve; const p = Promise.resolve(1); cache.resolve;",
    "const db = { prepare: () => ({ get: () => ({ n: 1 }) }) }; const row = db.prepare('SELECT 1').get(); row.n;",
    "const m = new Map(); m.get('x'); m?.['snapshot']; m.resolve;",
    // 其他服务 / 普通对象 / 无关解构不因名字或方法名相似被误报。
    "const env = { get: (name) => ({ name, get() {}, resolve() {} }) }; const svc = env.get('tools'); svc.get('x'); svc.resolve;",
    "const options = { snapshot: true, get() {}, resolve() {} }; const { snapshot, get, resolve } = options; const { get: g, resolve: r } = options;",
    "const skills = ['a', 'b']; skills.map((s) => s.name); skills.includes('a');",
    "const foo = { s: { get() {}, resolve() {} } }; foo.s.get('x'); foo.s.resolve;",
    // 函数包装不传播别名；无别名来源的对象即使变量名相同也不跟踪。
    "const s = new Map(); const x = s?.get?.('x'); const y = s.resolve; s?.['snapshot'];",
    "const s = env.get?.('skills') ?? null; const t = Boolean(s); t.get;",
    // 同文件内层非技能绑定遮蔽外层别名：不把内层 Map 当成技能服务。
    "const s = env.get('skills'); { const s = new Map(); s.get('x'); s.resolve; }",
  ];
  for (const source of safeSamples) {
    assert.deepEqual(scanSourceDeepShapes(source), [], `安全样例被误报：${source}`);
  }
});

// ════════════════════════════════════════════════════════════════════
// C. 导出契约与行为保持
// ════════════════════════════════════════════════════════════════════

test('host-p4 导出契约：迁移后原导出名齐全且均为函数；真实入口 index.js 可加载', () => {
  assert.deepEqual(Object.keys(callerHost).sort(), ['callerCwd', 'callerIsRoot', 'callerParent', 'callerSessionId']);
  for (const [name, fn] of Object.entries(callerHost)) assert.equal(typeof fn, 'function', `caller 导出 ${name} 应为函数`);
  assert.deepEqual(Object.keys(skillViewHost).sort(), [
    'boardSkillView', 'catalogSkillResults', 'forgetSkillScope', 'hasSkillResolver', 'hasSkillSnapshot',
    'requiresSkillScope', 'resolveSkills', 'skillView',
  ]);
  for (const [name, fn] of Object.entries(skillViewHost)) assert.equal(typeof fn, 'function', `skill-view 导出 ${name} 应为函数`);

  assert.equal(entry.name, 'dsh-mind');
  assert.deepEqual(entry.inject, ['tools', 'webServer']);
  for (const name of ['apply', 'headlines', 'renderHeadlines']) {
    assert.equal(typeof entry[name], 'function', `真实入口导出 ${name} 应为函数`);
  }
});

test('host-p4 残留收口接线：cwd / snapshot / resolver 三项读取只留在 src/host/**，业务层调用派生 helper', () => {
  const indexCode = stripComments(readFileSync(join(SRC, 'index.js'), 'utf8'));
  const orgCode = stripComments(readFileSync(join(SRC, 'org.js'), 'utf8'));
  const callerCode = stripComments(readFileSync(join(HOST, 'caller.js'), 'utf8'));
  const skillCode = stripComments(readFileSync(join(HOST, 'skill-view.js'), 'utf8'));

  assert.match(indexCode, /import \{ callerCwd, callerIsRoot, callerParent, callerSessionId \} from '\.\/host\/caller\.js';/);
  assert.match(indexCode, /import \{ boardSkillView, catalogSkillResults, forgetSkillScope, hasSkillSnapshot, requiresSkillScope, skillView \} from '\.\/host\/skill-view\.js';/);
  assert.match(orgCode, /import \{ hasSkillResolver, resolveSkills, skillView \} from '\.\/host\/skill-view\.js';/);
  assert.match(indexCode, /const cwdProject = projectOfCwd\(callerCwd\(args2\)\);/);
  assert.match(indexCode, /if \(hasSkillSnapshot\(env\)\) await liveReadiness\(db, env, args2, \{ seatIds: \[a\.seat_id\] \}\);/);
  assert.match(orgCode, /if \(!hasSkillResolver\(skills\)\) \{/);

  // 原深层表达式/能力探测只保留在 host helper 内；业务层的旧形态不再存在（不去注释也查）。
  assert.match(callerCode, /return args2\?\.agent\?\.session\?\.header\?\.cwd;/);
  assert.match(skillCode, /return Boolean\(env\.get\?\.\('skills'\)\?\.snapshot\);/);
  assert.match(skillCode, /return Boolean\(skills && \(skills\.get \|\| skills\.resolve\)\);/);
  const indexRaw = readFileSync(join(SRC, 'index.js'), 'utf8');
  const orgRaw = readFileSync(join(SRC, 'org.js'), 'utf8');
  for (const token of ['args2?.agent?.session?.header?.cwd', "env.get?.('skills')?.snapshot"]) {
    assert.equal(indexRaw.includes(token), false, `src/index.js 仍含旧残留：${token}`);
  }
  for (const token of ['skills.get && !skills.resolve', 'skills.get || skills.resolve', "env.get?.('skills')?.snapshot"]) {
    assert.equal(orgRaw.includes(token), false, `src/org.js 仍含旧残留：${token}`);
  }
});

test('host-p4 caller 行为保持：身份只取宿主第二参；缺会话/子代理/异常 getter 按原语义降级', () => {
  const root = { agent: { session: { id: 'session-p4-root', header: {} } } };
  assert.equal(callerHost.callerSessionId(root), 'session-p4-root');
  assert.equal(callerHost.callerIsRoot(root), true);

  const child = { agent: { session: { id: 'session-p4-child', header: { origin: 'subagent' } } } };
  assert.equal(callerHost.callerSessionId(child), 'session-p4-child');
  assert.equal(callerHost.callerIsRoot(child), false);

  // callerCwd 与 index viewerOf 原先的 args2?.agent?.session?.header?.cwd 等价：原样返回、undefined 安全。
  assert.equal(callerHost.callerCwd(root), undefined);
  assert.equal(callerHost.callerParent({ parentSession: 'spoof', agent: { session: { header: { parentSession: 'x' } } } }), null);
  assert.equal(callerHost.callerParent({ agent: { session: { header: { origin: 'subagent', parentSession: 'root' } } } }), 'root');
  assert.equal(callerHost.callerParent(undefined), null);
  assert.equal(callerHost.callerCwd({ agent: { session: { header: { cwd: '/p4/cwd' } } } }), '/p4/cwd');
  assert.equal(callerHost.callerCwd({ agent: { session: { header: { cwd: 42 } } } }), 42);
  for (const broken of [undefined, null, {}, { agent: null }, { agent: { session: null } }, { agent: { session: { header: null } } }]) {
    assert.equal(callerHost.callerCwd(broken), undefined);
  }
  const cwdThrows = { get agent() { throw new Error('cwd getter down'); } };
  assert.throws(() => callerHost.callerCwd(cwdThrows), /cwd getter down/, '与原表达式一致：不额外吞读取异常');

  // 工具参数自报不算身份。
  assert.equal(callerHost.callerSessionId({ sessionId: 'spoof', agent: { session: { id: '' } } }), null);
  assert.equal(callerHost.callerIsRoot({ sessionId: 'spoof' }), false);
  for (const broken of [undefined, null, {}, { agent: null }, { agent: { session: null } }, { agent: { session: { id: 42 } } }]) {
    assert.equal(callerHost.callerSessionId(broken), null);
    assert.equal(callerHost.callerIsRoot(broken), false);
  }
  const agentThrows = { get agent() { throw new Error('host down'); } };
  assert.equal(callerHost.callerSessionId(agentThrows), null);
  assert.equal(callerHost.callerIsRoot(agentThrows), false);
  const headerThrows = { agent: { session: { id: 'session-p4', get header() { throw new Error('header down'); } } } };
  assert.equal(callerHost.callerSessionId(headerThrows), 'session-p4');
  assert.equal(callerHost.callerIsRoot(headerThrows), false);
});

test('host-p4 skill-view 行为保持：现代视图按快照、可见目录与策略复验解析；旧版 get-only 原样返回服务', async () => {
  const session = {
    id: 'session-p4-skill',
    surface: { nodes: [0] },
    eventAt: () => ({
      type: 'user/message',
      data: { source: { kind: 'skill-catalog', form: 'catalog', entries: [{ name: 'skill-a' }] } },
    }),
  };
  const agent = { id: 'agent-p4', session };
  const exec = { agent };
  const definitions = {
    'skill-a': { name: 'skill-a', provider: 'p4', source: 'workspace', invocation: { modelInvocable: true }, resourceBase: { kind: 'url' } },
  };
  const skills = {
    async snapshot(lookup) {
      assert.equal(lookup.cwd, '/p4-workspace');
      assert.equal(lookup.host, 'host-p4');
      assert.equal(lookup.scope, agent);
      return {
        complete: true,
        skills: [
          { name: 'skill-a', provider: 'p4', source: 'workspace', invocation: { modelInvocable: true }, resourceBase: { kind: 'url' } },
          { name: 'skill-b', provider: 'p4', source: 'workspace', invocation: { modelInvocable: true } },
        ],
      };
    },
    async get(name) {
      assert.equal(name, 'skill-a');
      return definitions[name];
    },
  };
  const tools = {
    get(name, scopedAgent) {
      assert.equal(name, 'skill');
      assert.equal(scopedAgent, agent);
      return {};
    },
    checkGuards() { return undefined; },
  };
  const workingDirectory = {
    host(scopedSession) {
      assert.equal(scopedSession, session);
      return { id: 'host-p4', cwd: '/p4-workspace' };
    },
  };
  const env = {
    get(service) {
      return { skills, tools, workingDirectory }[service];
    },
  };

  const epoch = new Map();
  const view = skillViewHost.skillView(env, exec);
  assert.equal(typeof view.resolve, 'function');
  const resolved = await view.resolve(new Set(['skill-a', 'skill-b', 'skill-missing']), epoch);
  assert.deepEqual([...resolved.entries()], [['skill-a', true], ['skill-b', false], ['skill-missing', false]]);
  assert.deepEqual([...skillViewHost.catalogSkillResults(env, { agent }, epoch).entries()], [
    ['skill-a', true], ['skill-b', false], ['skill-missing', false],
  ]);

  // 旧版脱离宿主的 get-only 调用：只取到 skills 服务时原样返回服务对象。
  const legacy = {};
  const legacyEnv = { get: (service) => (service === 'skills' ? legacy : undefined) };
  assert.equal(skillViewHost.skillView(legacyEnv), legacy);
  assert.equal(skillViewHost.requiresSkillScope(legacyEnv, {}), false);
  assert.equal(skillViewHost.requiresSkillScope(env, exec), true);
});

test('host-p4 skill-view 能力探测 helper：hasSkillSnapshot / hasSkillResolver 保持原真值判断与早退语义', async () => {
  const snapshotFn = () => {};
  assert.equal(skillViewHost.hasSkillSnapshot({ get: (name) => (name === 'skills' ? { snapshot: snapshotFn } : undefined) }), true);
  assert.equal(skillViewHost.hasSkillSnapshot({ get: (name) => (name === 'skills' ? { snapshot: 'truthy' } : undefined) }), true);
  for (const falsy of [{ snapshot: undefined }, { snapshot: null }, { snapshot: false }, { snapshot: 0 }, { snapshot: '' }, {}]) {
    assert.equal(skillViewHost.hasSkillSnapshot({ get: (name) => (name === 'skills' ? falsy : undefined) }), false);
  }
  assert.equal(skillViewHost.hasSkillSnapshot({ get: () => undefined }), false);
  assert.equal(skillViewHost.hasSkillSnapshot({}), false);
  const boom = new Error('skills lookup failed');
  assert.throws(() => skillViewHost.hasSkillSnapshot({ get() { throw boom; } }), (error) => error === boom, '读取异常照常外传');

  // hasSkillResolver 与原 `!skills || (!skills.get && !skills.resolve)` 互补：属性真值判断，不要求是 function。
  for (const noResolver of [undefined, null, {}, { get: undefined }, { resolve: undefined },
    { get: null, resolve: null }, { get: 0, resolve: '' }, { get: false, resolve: false }]) {
    assert.equal(skillViewHost.hasSkillResolver(noResolver), false, `不应具备 get/resolve：${JSON.stringify(noResolver)}`);
  }
  for (const withResolver of [{ get() {} }, { resolve() {} }, { get() {}, resolve() {} }, { get: 1 }, { resolve: {} }]) {
    assert.equal(skillViewHost.hasSkillResolver(withResolver), true);
  }

  // refreshSkillRefs 的早退读数保持：无解析能力入参不改库、计数口径不变。
  const rows = [{ seat_id: 'seat-p4-a', name: 'skill-a' }, { seat_id: 'seat-p4-a', name: 'skill-b' }];
  let prepareCalls = 0;
  const fakeDb = { prepare() { prepareCalls += 1; return { all: () => rows }; } };
  assert.deepEqual(await refreshSkillRefs(fakeDb, undefined), { refreshed: 0, resolved: 0, unresolved: 2 });
  assert.deepEqual(await refreshSkillRefs(fakeDb, {}), { refreshed: 0, resolved: 0, unresolved: 2 });
  assert.deepEqual(await refreshSkillRefs(fakeDb, { get: null, resolve: null }), { refreshed: 0, resolved: 0, unresolved: 2 });
  assert.equal(prepareCalls, 3, '无解析能力时只读一次待复验行，不进入写回与解析');
  const emptyDb = { prepare() { return { all: () => [] }; } };
  assert.deepEqual(await refreshSkillRefs(emptyDb, undefined), { refreshed: 0, resolved: 0, unresolved: 0 });
});
