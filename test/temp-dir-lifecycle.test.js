/**
 * 测试临时目录零泄漏的回归守护：
 * 1. 共享 helper 的行为：保留前缀、只删自己记录的确定路径、重复清理安全；
 * 2. 子进程真实走 node --test：通过 / 断言失败 / 抛错 / 清理自身异常都不留目录、不掩盖原失败；
 * 3. 静态不变式：test/*.test.js 不再出现裸 mkdtempSync/mkdtemp（含成员调用与 import 别名），
 *    且迁移后的测试文件确实使用共享 helper。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTempDir, withTempRoot, cleanupTempDirs, trackedTempDirs,
} from './helpers/temp-dir.js';
import { scanSourceForTempDirCalls, scanTestDir } from './helpers/temp-dir-scan.js';

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_DIR = fileURLToPath(new URL('..', import.meta.url));
const HELPER_URL = new URL('./helpers/temp-dir.js', import.meta.url).href;

/** 迁移前 34 个直接创建临时目录的测试文件：它们必须继续使用共享 helper（防回退成各自实现）。 */
const MIGRATED_FILES = [
  'backup.test.js', 'board-actions.test.js', 'board.test.js', 'db.test.js',
  'discussion-multi-peer.test.js', 'discussions.test.js', 'docs-regression.test.js',
  'handoff-integration.test.js', 'handoff.test.js', 'health-integration.test.js', 'health.test.js',
  'host-p0.test.js', 'host-p1.test.js', 'host-p2.test.js', 'host-p3.test.js',
  'index.test.js', 'intent-recall.test.js', 'org.test.js', 'owner-readiness.test.js',
  'persistence-safety.test.js', 'posts.test.js', 'preflight.test.js', 'project-reopen.test.js',
  'projects.test.js', 'review-audit-schema.test.js', 'seat-lifecycle-integration.test.js',
  'seat-lifecycle.test.js', 'session-digest.test.js', 'skill-mine.test.js', 'skill-mounts.test.js',
  'snapshot-baseline.test.js', 'unlock.test.js', 'workflow-wire.test.js', 'workflow.test.js',
];

function dirsWithPrefix(prefix) {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(prefix));
}

test('helper：保留前缀，只清理自己记录的确定路径，重复清理与已删目录都安全', () => {
  const a = createTempDir('mind-guard-clean-a-');
  const b = createTempDir('mind-guard-clean-b-');
  const gone = createTempDir('mind-guard-clean-gone-');
  assert.ok(existsSync(a) && existsSync(b) && existsSync(gone));
  assert.match(basename(a), /^mind-guard-clean-a-/);
  assert.match(basename(b), /^mind-guard-clean-b-/);
  assert.notEqual(a, b, '每次创建都是独立目录');
  assert.ok(trackedTempDirs().includes(a) && trackedTempDirs().includes(b), '创建的目录要被 helper 记录');

  // 故意放在同一父目录（%TEMP%）的兄弟目录：不由 helper 创建，清理绝不能碰它。
  const foreign = join(tmpdir(), `mind-guard-foreign-${randomBytes(4).toString('hex')}`);
  mkdirSync(foreign);
  try {
    writeFileSync(join(foreign, 'keep.txt'), '不要删我', 'utf8');
    rmSync(gone, { recursive: true, force: true });            // 用例中途目录已不存在
    const first = cleanupTempDirs();
    assert.deepEqual(first.failed, []);
    for (const dir of [a, b, gone]) {
      assert.ok(first.removed.includes(dir), `应清理记录的目录 ${dir}`);
      assert.equal(existsSync(dir), false, `目录应已删除 ${dir}`);
    }
    assert.equal(existsSync(foreign), true, '未记录的兄弟目录不得被删（不许扫 mind-* 通配）');
    assert.equal(readFileSync(join(foreign, 'keep.txt'), 'utf8'), '不要删我');
    const second = cleanupTempDirs();
    assert.deepEqual(second, { removed: [], failed: [] }, '重复清理安全且无事发生');
    assert.equal(existsSync(foreign), true, '重复清理同样碰不到未记录目录');
  } finally {
    rmSync(foreign, { recursive: true, force: true });
  }
});

test('helper：单个目录清理抛错被捕获并保留可重试，不中断也不冒充成功', () => {
  let attempts = 0;
  const flaky = createTempDir('mind-guard-flaky-', {
    remove(dir) {
      attempts += 1;
      if (attempts === 1) throw new Error('模拟清理失败');
      rmSync(dir, { recursive: true, force: true });
    },
  });
  const first = cleanupTempDirs();
  assert.equal(first.failed.length, 1);
  assert.equal(first.failed[0].path, flaky);
  assert.match(String(first.failed[0].error?.message), /模拟清理失败/);
  assert.equal(existsSync(flaky), true, '清理失败时不谎报已删，保留记录以便重试');
  const second = cleanupTempDirs();
  assert.deepEqual(second.failed, []);
  assert.equal(existsSync(flaky), false, '重试成功后删除');
  assert.equal(attempts, 2);
});

test('withTempRoot：期间 os.tmpdir() 指向托管根，同步/异步/抛错都恢复，根内嵌套目录随根清理', async () => {
  const beforeTmp = tmpdir();
  let nested;
  const root = withTempRoot('mind-guard-root-', (dir) => {
    assert.equal(tmpdir(), dir, '回调内 os.tmpdir() 指向托管根');
    nested = createTempDir('mind-guard-root-nested-');
    assert.equal(nested.startsWith(dir), true, '根内新建的目录落在托管根下');
    writeFileSync(join(nested, 'x.txt'), 'x', 'utf8');
    return dir;
  });
  assert.equal(tmpdir(), beforeTmp, '同步返回后恢复 TEMP/TMP/TMPDIR');
  assert.equal(existsSync(root), true);
  assert.equal(existsSync(join(nested, 'x.txt')), true);
  assert.throws(() => withTempRoot('mind-guard-root-throw-', () => { throw new Error('同步抛错'); }), /同步抛错/);
  assert.equal(tmpdir(), beforeTmp, '同步抛错后也要恢复');
  await withTempRoot('mind-guard-root-async-', async (dir) => {
    assert.equal(tmpdir(), dir);
    await Promise.resolve();
    assert.equal(tmpdir(), dir);
  });
  assert.equal(tmpdir(), beforeTmp, '异步完成后恢复');
  const { failed } = cleanupTempDirs();
  assert.deepEqual(failed, []);
  for (const dir of [root, nested]) assert.equal(existsSync(dir), false, `应清理 ${dir}`);
  assert.equal(tmpdir(), beforeTmp);
});

function makeChildFixture({ name, prefix, lines = [], optionsExpr = '' }) {
  const sandbox = createTempDir('mind-guard-sandbox-');
  const report = join(sandbox, `${name}.report.json`);
  const fixture = join(sandbox, `${name}.test.js`);
  const opts = optionsExpr ? `, ${optionsExpr}` : '';
  writeFileSync(fixture, [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `import { createTempDir } from ${JSON.stringify(HELPER_URL)};`,
    `const dir = createTempDir(${JSON.stringify(prefix)}${opts});`,
    `writeFileSync(process.env.MIND_GUARD_REPORT, JSON.stringify({ dir, existed: existsSync(dir) }), 'utf8');`,
    "writeFileSync(join(dir, 'probe.txt'), 'probe', 'utf8');",
    ...lines,
  ].join('\n') + '\n', 'utf8');
  return { fixture, report, sandbox };
}

function runChild({ name, prefix, lines = [], optionsExpr = '' }) {
  const { fixture, report } = makeChildFixture({ name, prefix, lines, optionsExpr });
  const env = { ...process.env, MIND_GUARD_REPORT: report };
  delete env.NODE_TEST_CONTEXT;                                 // 否则嵌套的 node --test 会把它当成递归运行而跳过
  const run = spawnSync(process.execPath, ['--test', fixture], {
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
  const combined = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  assert.equal(run.error, undefined, `子进程启动失败：${run.error?.message ?? ''}`);
  assert.equal(existsSync(report), true, `子进程未写出报告：${combined}`);
  const info = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(info.existed, true, '子进程里 createTempDir 必须真的建出了目录');
  assert.equal(info.dir.startsWith(tmpdir()), true, '临时目录应位于 %TEMP%');
  assert.equal(basename(info.dir).startsWith(prefix), true, '临时目录应保留前缀');
  return { run, combined, dir: info.dir };
}

test('子进程：全部通过 → 退出 0，临时目录在测试文件结束后不存在', () => {
  const prefix = 'mind-guard-child-pass-';
  const { run, combined, dir } = runChild({
    name: 'pass', prefix,
    lines: [
      "test('child pass', () => {",
      "  assert.equal(existsSync(join(dir, 'probe.txt')), true);",
      "});",
    ],
  });
  assert.equal(run.status, 0, `子进程应成功：${combined}`);
  assert.equal(existsSync(dir), false, '通过路径也必须自动删除临时目录');
  assert.deepEqual(dirsWithPrefix(prefix), [], '不得留下同前缀目录');
});

test('子进程：断言失败 → 保留非零退出码与原始失败信息，仍删除临时目录', () => {
  const prefix = 'mind-guard-child-assert-fail-';
  const { run, combined, dir } = runChild({
    name: 'assert-fail', prefix,
    lines: [
      "test('child assertion failure', () => {",
      "  assert.equal(1, 2, 'INTENTIONAL_ASSERTION_FAILURE');",
      "});",
    ],
  });
  assert.notEqual(run.status, 0, '断言失败必须非零退出');
  assert.match(combined, /INTENTIONAL_ASSERTION_FAILURE/, '原始断言失败信息必须保留');
  assert.equal(existsSync(dir), false, '断言失败后仍要清理临时目录');
  assert.deepEqual(dirsWithPrefix(prefix), []);
});

test('子进程：用例抛错 / 顶层抛错 → 保留非零退出码与原始错误，仍删除临时目录', () => {
  for (const [name, prefix, lines, marker] of [
    ['test-throw', 'mind-guard-child-test-throw-', [
      "test('child throws', () => { throw new Error('INTENTIONAL_TEST_THROW'); });",
    ], 'INTENTIONAL_TEST_THROW'],
    ['top-throw', 'mind-guard-child-top-throw-', [
      "throw new Error('INTENTIONAL_TOP_LEVEL_THROW');",
    ], 'INTENTIONAL_TOP_LEVEL_THROW'],
  ]) {
    const { run, combined, dir } = runChild({ name, prefix, lines });
    assert.notEqual(run.status, 0, `${name} 必须非零退出`);
    assert.match(combined, new RegExp(marker), `${name} 原始抛错信息必须保留`);
    assert.equal(existsSync(dir), false, `${name} 抛错后仍要清理临时目录`);
    assert.deepEqual(dirsWithPrefix(prefix), []);
  }
});

test('子进程：清理自身抛错可读上报且不把主通过洗成通过', () => {
  const prefix = 'mind-guard-child-cleanup-fail-pass-';
  const { run, combined, dir } = runChild({
    name: 'cleanup-fail-pass', prefix,
    optionsExpr: "{ remove: () => { throw new Error('INTENTIONAL_CLEANUP_FAILURE'); } }",
    lines: ["test('child passes but cleanup fails', () => { assert.equal(1, 1); });"],
  });
  try {
    assert.notEqual(run.status, 0, '主用例通过但清理失败，进程不得以 0 退出');
    assert.match(combined, /自动清理失败/, '清理异常必须有可读输出');
    assert.match(combined, /INTENTIONAL_CLEANUP_FAILURE/, '清理异常原因必须可读');
    assert.equal(existsSync(dir), true, '注入的删除器没有删目录，目录确实还在（证明确实走的是清理失败路径）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(dirsWithPrefix(prefix), []);
});

test('子进程：主断言失败与清理失败并存 → 原始失败和清理诊断都在，退出码仍非零', () => {
  const prefix = 'mind-guard-child-cleanup-fail-assert-';
  const { run, combined, dir } = runChild({
    name: 'cleanup-fail-assert', prefix,
    optionsExpr: "{ remove: () => { throw new Error('INTENTIONAL_CLEANUP_FAILURE'); } }",
    lines: [
      "test('child assertion fails and cleanup fails', () => {",
      "  assert.equal(1, 2, 'INTENTIONAL_ASSERTION_FAILURE');",
      "});",
    ],
  });
  try {
    assert.notEqual(run.status, 0, '两边都失败时必须非零退出');
    assert.match(combined, /INTENTIONAL_ASSERTION_FAILURE/, '主断言失败信息不能被清理错误盖住');
    assert.match(combined, /自动清理失败/, '清理失败也必须有可读输出');
    assert.match(combined, /INTENTIONAL_CLEANUP_FAILURE/);
    assert.equal(existsSync(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(dirsWithPrefix(prefix), []);
});

test('子进程：断言失败时仍有未关 sqlite 句柄 → 退出后按确定路径重试清理，不遗留目录', async () => {
  const prefix = 'mind-guard-child-open-handle-';
  const { run, combined, dir } = runChild({
    name: 'open-handle', prefix,
    lines: [
      "const { DatabaseSync } = await import('node:sqlite');",
      "const db = new DatabaseSync(join(dir, 'locked.db'));",
      "db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1);');",
      "test('child fails with an open handle', () => {",
      "  assert.equal(1, 2, 'INTENTIONAL_FAIL_OPEN_HANDLE');",
      "});",
    ],
  });
  try {
    assert.notEqual(run.status, 0);
    assert.match(combined, /INTENTIONAL_FAIL_OPEN_HANDLE/, '原始失败信息保留');
    assert.match(combined, /自动清理失败/, '同步清理被句柄挡住时要有可读诊断');
    const deadline = Date.now() + 8000;
    while (existsSync(dir) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(existsSync(dir), false, '退出后清理进程必须按记录的确定路径删掉被锁目录');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const deadline = Date.now() + 2000;
  while (dirsWithPrefix(prefix).length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(dirsWithPrefix(prefix), []);
});

test('静态扫描器自证：直调、成员调用、import 别名与解构别名都必被认出；注释/字符串不算', () => {
  const samples = [
    ["import { mkdtempSync } from 'node:fs';\nconst dir = mkdtempSync('x');", 1, '直接调用'],
    ["import { mkdtemp as makeTmp } from 'node:fs/promises';\nawait makeTmp('x');", 1, 'import 别名'],
    ["import * as fsp from 'node:fs';\nconst { mkdtempSync: hidden } = fsp;\nhidden('x');", 1, '命名空间解构别名'],
    ["import fs from 'node:fs';\nconst mk = fs.mkdtempSync;\nmk('x');", 1, '成员取别名'],
    ["const { mkdtempSync: dynamicTmp } = await import('node:fs');\ndynamicTmp('x');", 1, '动态 import 解构别名'],
    ["const f = require('node:fs');\nf.mkdtemp('x');", 1, '成员调用'],
    ["// mkdtempSync('x')\nconst s = \"mkdtempSync('x')\";\nconst t = `mkdtempSync('x')`;", 0, '注释与字符串文本不算'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：成员链/重赋值/可选链/下标/call/apply/bind/解构/动态 import 绕过全部检出，文本与正则不误报', () => {
  const samples = [
    ["const mk = fs.promises.mkdtemp; await mk('x')", 1, '多层成员链取别名'],
    ['let mk; mk = mkdtempSync; mk(\'x\')', 1, 'let 先声明后赋值'],
    ["let mk; mk = fs.promises?.mkdtemp; await mk('x')", 1, '重赋值 + 可选链成员'],
    ["import fs from 'node:fs';\nfs?.mkdtempSync?.('x')", 1, '可选链调用'],
    ["import fs from 'node:fs';\nfs['mkdtempSync']('x')", 1, '下标字符串成员调用'],
    ["import fs from 'node:fs';\nfs[\"mkdtempSync\"]?.('x')", 1, '双引号下标 + 可选调用'],
    ["import fs from 'node:fs';\nfs.mkdtempSync.call(fs, 'x')", 1, '.call'],
    ["import fs from 'node:fs';\nfs.mkdtemp?.apply(fs, ['x'])", 1, '.apply'],
    ["import fs from 'node:fs';\nconst mk = fs.mkdtempSync.bind(fs); mk('x')", 1, '.bind 取别名'],
    ["import fs from 'node:fs';\nfs.mkdtempSync.bind(fs)('x')", 1, '.bind 结果直接调用'],
    ["const fs = require('node:fs');\nconst { promises: { mkdtemp: hidden } } = fs; await hidden('x')", 1, '嵌套解构改名'],
    ["const { mkdtempSync: mk } = fs.promises; mk('x')", 1, 'require 链上的解构改名'],
    ['let mk; ({ mkdtempSync: mk } = fs); mk(\'x\')', 1, '解构赋值（无声明）'],
    ["const { ['mkdtempSync']: mk } = fs; mk('x')", 1, '计算字符串键解构'],
    ["const { mkdtempSync: mk } = (await import('node:fs')).default; mk('x')", 1, '动态 import + .default 解构'],
    ["const mk = (await import('node:fs')).promises.mkdtemp; await mk('x')", 1, '动态 import 成员链别名'],
    ["const mk = fs.promises.mkdtemp; const mk2 = mk; await mk2('x')", 1, '别名链'],
    ["import fs, { mkdtempSync as mk } from 'node:fs'; mk('x')", 1, '默认 + 命名混合 import'],
    ["const mk = fs['mkdtempSync']; mk('x')", 1, '下标取别名'],
    ["const mk = fs?.mkdtempSync; mk?.('x')", 1, '可选链取别名 + 可选调用'],
    ["const mk = fs.mkdtempSync; (0, mk)('x')", 1, '逗号序列间接调用'],
    ["const [mk] = [fs.mkdtempSync]; mk('x')", 1, '数组解构'],
    ["const mk = fs.promises.mkdtemp; mk.call(fs, 'x')", 1, '别名上的 .call'],
    ["Reflect.apply(fs.mkdtempSync, fs, ['x'])", 1, 'Reflect.apply'],
    ["const mk = fs.mkdtempSync; const fsp = fs; const mk2 = mk; mk2.apply(fsp, ['x'])", 1, '多层别名组合 + apply'],
    ["const obj = { mkdtempSync: 'doc' };", 0, '普通属性值不算调用'],
    ["const fake = { mkdtempSync() { return 'x'; } };", 0, '方法定义不算调用'],
    ["const re = /mkdtempSync\\('x'\\)/;", 0, '正则字面量不算'],
    ["const text = \"fs['mkdtempSync']('x')\";", 0, '字符串里的下标文本不算'],
    ["// fs['mkdtempSync']('x')\nconst t = `mkdtempSync('x')`;", 0, '注释与模板文本不算'],
    ["if (cond) /['`]/.test(s);\nconst mk = fs.promises.mkdtemp;\nawait mk('x');", 1, 'if (cond) 后的正则不失同步'],
    ['const ratio = a / b; fs.mkdtempSync(\'x\');', 1, '除号不被误判为正则'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：参数/catch/for-of 解构别名、逻辑赋值与成员别名、for await 后正则边界都检出', () => {
  const samples = [
    ["function run({ mkdtempSync: mk }) { return mk('x'); }", 1, '函数参数解构'],
    ["const run = ({ mkdtempSync: mk }) => mk('x');", 1, '箭头函数参数解构'],
    ["const run = async ({ x: { mkdtemp: mk } } = {}) => { await mk('x'); };", 1, 'async 箭头嵌套解构 + 默认值'],
    ["const o = { run({ mkdtempSync: mk }) { return mk('x'); } };", 1, '对象方法参数解构'],
    ["class C { async *run({ mkdtemp: mk = noop }) { await mk('x'); } }", 1, '类生成器方法参数解构'],
    ["try { run(); } catch ({ mkdtempSync: mk }) { mk('x'); }", 1, 'catch 参数解构'],
    ["try {} catch ({ promises: { mkdtemp: mk } }) { await mk('x'); }", 1, 'catch 嵌套解构'],
    ["for (const { mkdtempSync: mk } of [fs]) mk('x');", 1, 'for-of 对象解构'],
    ["async function f() { for await (const { mkdtemp: mk } of sources) await mk('x'); }", 1, 'for-await-of 对象解构'],
    ["for (const [mk] of [[fs.mkdtempSync]]) mk('x');", 1, 'for-of 数组解构'],
    ["let mk; mk ??= fs.mkdtempSync; mk('x');", 1, '??= 声明后赋值'],
    ["let mk; mk ||= fs.promises.mkdtemp; await mk('x');", 1, '||= 成员别名赋值'],
    ["let mk; mk &&= fs.mkdtempSync.bind(fs); mk('x');", 1, '&&= bind 结果赋值'],
    ["const holder = {}; holder.mk ??= fs.mkdtempSync; holder.mk('x');", 1, '成员属性 ??= 别名'],
    ["const holder = {}; holder.mk ||= fs.mkdtempSync; (0, holder.mk)('x');", 1, '成员属性 ||= + 序列调用'],
    ["async function f() { for await (const x of xs) /['`]/.test(x); }\nfs.mkdtempSync('x');", 1, 'for await 后正则不失同步'],
    ["const safe = ({ mkdtempSync: mk, note }) => note;\nsafe({ mkdtempSync: 1, note: 'x' });", 0, '参数解构但未实际调用敏感函数'],
    ["let count = 0; count ??= 1; count ||= 2; count &&= 3;", 0, '普通逻辑赋值不是别名'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：方法定义不作为调用，无关对象同名方法不误报；fs 命名空间的既有形态仍检出', () => {
  const samples = [
    ["const fake = { mkdtempSync() { return 'x'; }, mkdtemp() { return 'y'; } };", 0, '简写方法定义'],
    ["const fake = { async mkdtempSync() { return 'x'; }, *mkdtemp() { return 'y'; }, async *run() {} };", 0, 'async/生成器方法定义'],
    ["const fake = { get mkdtempSync() { return () => 'x'; }, set mkdtemp(v) {} };", 0, 'get/set 访问器定义'],
    ["class Fake { async mkdtempSync() { return 'x'; } static *mkdtemp() { return 'y'; } get mkdtemp2() { return 1; } }", 0, '类方法定义'],
    ["const tool = { mkdtempSync(x) { return x; }, mkdtemp(x) { return x; } }; tool.mkdtempSync('x'); tool.mkdtemp('y');", 0, '无关对象同名方法调用'],
    ["const other = { mkdtempSync() {} };\nother.mkdtempSync('x');\nother.mkdtemp('y');", 0, '无关对象成员调用'],
    ["const other = { mkdtempSync() {} };\nconst odd = other;\nodd.mkdtempSync('x');", 0, '无关对象别名链调用'],
    ["const obj = { mkdtempSync: () => 'x', mkdtemp: () => 'y' };\nobj.mkdtempSync();\nobj.mkdtemp();", 0, '对象属性箭头函数调用'],
    ["import fs from 'node:fs';\nfs.mkdtempSync('x');", 1, '保持：import fs 默认导入成员调用'],
    ["import fs from 'node:fs';\nconst f = fs;\nf.mkdtempSync('x');", 1, '保持：const f = fs 别名成员调用'],
    ["import fs from 'node:fs';\nfs?.mkdtempSync?.();", 1, '保持：可选链成员调用'],
    ["import fs from 'node:fs';\nfs['mkdtempSync']('x');", 1, '保持：字符串下标成员调用'],
    ["import fs from 'node:fs';\nfs.mkdtempSync.call(fs, 'x');", 1, '保持：.call 成员调用'],
    ["import { promises as fsp } from 'node:fs';\nfsp.mkdtemp('x');", 1, '保持：promises 重命名导入'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：具名 default 导入（含字符串键）绑定 fs 命名空间，别名/成员链/下标/解构都检出，无关模块不误报', () => {
  const samples = [
    ["import { default as f2 } from 'node:fs';\nf2.mkdtempSync('x');", 1, '具名 default 导入 fs'],
    ["import { default as f2 } from 'node:fs/promises';\nawait f2.mkdtemp('x');", 1, '具名 default 导入 fs/promises'],
    ["import { 'default' as f2 } from 'node:fs';\nf2.mkdtempSync('x');", 1, '单引号字符串键 default'],
    ["import { \"default\" as f2 } from 'node:fs/promises';\nawait f2.mkdtemp('x');", 1, '双引号字符串键 default'],
    ["import { default as f2 } from 'node:fs';\nconst f = f2;\nf.mkdtempSync('x');", 1, 'default 别名再赋给 const'],
    ["import { default as f2 } from 'node:fs';\nf2.promises.mkdtemp('x');", 1, 'default 别名上的 promises 成员'],
    ["import { default as f2 } from 'node:fs';\nf2['mkdtempSync']('x');", 1, 'default 别名的字符串下标调用'],
    ["import { default as f2 } from 'node:fs';\nf2?.promises?.['mkdtemp']?.('x');", 1, 'default 别名可选链 + 下标'],
    ["import { default as f2 } from 'node:fs';\nconst { promises: { mkdtemp: mk } } = f2;\nawait mk('x');", 1, 'default 别名解构'],
    ["import { default as path } from 'node:path';\npath.mkdtempSync('x');", 0, '无关模块具名 default 不误报'],
    ["import { promises as p } from 'node:path';\np.mkdtempSync('x');", 0, '无关模块 promises 不误报'],
    ["import { default as f2 } from 'node:fs';\nconst other = { mkdtempSync() {} };\nother.mkdtempSync('x');", 0, 'fs default 在侧也不误报无关对象同名方法'],
    ["import { default as f2 } from 'node:fs';\nconst fake = { promises: { mkdtemp: () => 'x' } };\nawait fake.promises.mkdtemp('x');", 0, 'fs default 在侧也不误报无关对象 promises 成员'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：动态 import .then 回调形参与无插值模板模块路径都检出，插值/无关 then/无关模块不误报', () => {
  const samples = [
    ["import('node:fs').then(f2 => f2.mkdtempSync('x'));", 1, '.then 简单箭头形参'],
    ["import('node:fs/promises').then(async f2 => { await f2.mkdtemp('x'); });", 1, '.then async 简单箭头形参'],
    ["import('node:fs').then((f2) => f2.mkdtempSync('x'));", 1, '.then 括号包裹形参'],
    ["import('node:fs').then(async (f2) => { f2.mkdtempSync('x'); });", 1, '.then async 括号包裹形参'],
    ["import('node:fs').then(function (f2) { f2.mkdtempSync('x'); });", 1, '.then 函数回调形参'],
    ["(await import('node:fs')).then(f2 => f2.mkdtempSync('x'));", 1, '括号包裹的 await import().then'],
    ["import('node:fs').then(({ mkdtempSync: mk }) => mk('x'));", 1, '.then 回调解构形参'],
    ["import('node:fs').then(({ promises: { mkdtemp: mk } }) => mk('x'));", 1, '.then 回调嵌套解构形参'],
    ["const f2 = require(`node:fs`);\nf2.mkdtempSync('x');", 1, 'require 无插值模板路径'],
    ["const f2 = await import(`node:fs`);\nf2.mkdtempSync('x');", 1, 'await import 无插值模板路径'],
    ["const f2 = require(`node:fs/promises`);\nawait f2.mkdtemp('x');", 1, 'require fs/promises 无插值模板路径'],
    ["const f2 = await import(`node:fs`);\nf2.promises.mkdtemp('x');", 1, '模板动态 import 的 promises 成员'],
    ["const f2 = require(`fs`);\nf2.mkdtempSync('x');", 1, 'require 模板路径不带 node: 前缀'],
    ["import('node:path').then(p => p.mkdtempSync('x'));", 0, '无关模块 .then 不误报'],
    ["other.then(f2 => f2.mkdtempSync('x'));", 0, '无关对象 .then 不误报'],
    ["const f2 = require(`node:path`);\nf2.mkdtempSync('x');", 0, 'require 无关模块模板路径不误报'],
    ["const f2 = await import(`node:os`);\nf2.mkdtempSync('x');", 0, 'import 无关模块模板路径不误报'],
    ["const f2 = require(`node:${x}`);\nf2.mkdtempSync('x');", 0, '带插值模板路径不解析为静态模块名'],
    ["const s = `mkdtempSync('x')`;", 0, '无插值模板文本不算调用'],
    ["const s = `v=${fs.mkdtempSync('x')}`;", 1, '模板插值内的真实调用仍检出'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：方法定义过滤不吞 ASI 裸调用，私有/对象/类方法定义不误报，控制块后正则不失同步', () => {
  const samples = [
    ["prepare();\nmkdtempSync('x')\n{ const y = 1; }", 1, '分号后的 ASI 裸调用 + 块'],
    ["function f() {}\nmkdtempSync('x')\n{ const y = 1; }", 1, '函数声明 } 后的 ASI 裸调用 + 块'],
    ["{ mkdtempSync('x')\n{ const y = 1; } }", 1, '块内 { 后的 ASI 裸调用 + 块'],
    ["function f() {\n  mkdtempSync('x')\n  { const y = 1; }\n}", 1, '函数体内 ASI 裸调用 + 块'],
    ["const o = { run() {} };\nmkdtempSync('x')\n{ const y = 1; }", 1, '对象方法定义 } 后的 ASI 裸调用 + 块'],
    ["const o = { run() { mkdtempSync('x')\n{ const y = 1; } } };", 1, '对象方法体内 ASI 裸调用 + 块'],
    ["if (cond) {}\nmkdtempSync('x')\n{ const y = 1; }", 1, 'if 块 } 后的 ASI 裸调用 + 块'],
    ["mkdtemp('x')\n{ const y = 1; }", 1, '顶层 mkdtemp ASI 裸调用 + 块'],
    ["const o = { mkdtempSync() {} };", 0, '对象简写方法定义'],
    ["const o = { async mkdtempSync() {} };", 0, '对象 async 方法定义'],
    ["const o = { get mkdtempSync() {} };", 0, '对象 get 访问器定义'],
    ["const o = { *mkdtemp() {} };", 0, '对象生成器方法定义'],
    ["const o = { a: 1, async *mkdtemp() {} };", 0, '逗号后的对象 async 生成器方法定义'],
    ["class C { mkdtempSync() {} }", 0, '类方法定义'],
    ["class C { x = 1; mkdtempSync() {} }", 0, '类字段分号后的方法定义'],
    ["class C { m() {} mkdtempSync() {} }", 0, '前一个方法 } 后的类方法定义'],
    ["class C { static async *mkdtemp() {} }", 0, '类 static async 生成器方法定义'],
    ["class C { #mkdtempSync() {} }", 0, '类私有方法定义'],
    ["class C { #mkdtempSync() { return 1; } run() { this.#mkdtempSync(); } }", 0, '类私有方法定义与私有成员调用'],
    ["function mkdtempSync() {}", 0, 'function 声明'],
    ["function *mkdtemp() {}", 0, 'function 生成器声明'],
    ["async function mkdtempSync() {}", 0, 'async function 声明'],
    ["const o = () => ({ mkdtempSync() {} });", 0, '箭头返回对象字面量的方法定义'],
    ["if (cond) {} /['`]/.test(x);\nfs.mkdtempSync('x');", 1, 'if 控制块 } 后正则不失同步'],
    ["for await (const x of xs) {} /['`]/.test(x);\nfs.mkdtempSync('x');", 1, 'for await 控制块 } 后正则不失同步'],
    ["if (cond) {} else {} /['`]/.test(x);\nfs.mkdtempSync('x');", 1, 'if/else 控制块 } 后正则不失同步'],
    ["if (cond) { const o = {}; } /['`]/.test(x);\nfs.mkdtempSync('x');", 1, 'if 块内嵌套对象字面量后正则不失同步'],
    ["if (cond) {} /mkdtempSync('x')/.test(s);", 0, 'if 块后正则字面量里的文本不算调用'],
    ["for await (const x of xs) {} /mkdtempSync('x')/.test(s);", 0, 'for await 块后正则字面量里的文本不算调用'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：已闭合 class 声明不污染后续函数体/if 块/裸块/对象方法体的方法定义上下文', () => {
  const samples = [
    ["class C {}\nfunction f() {\n  mkdtempSync('x')\n  { const y = 1; }\n}", 1, '已闭合 class 后的函数体内 ASI 裸调用'],
    ["class C {}\nif (cond) {\n  mkdtempSync('x')\n  { const y = 1; }\n}", 1, '已闭合 class 后的 if 块内 ASI 裸调用'],
    ["class C {}\n{ mkdtempSync('x')\n  { const y = 1; } }", 1, '已闭合 class 后的裸块内 ASI 裸调用'],
    ["class C {}\nfunction f(){ const { mkdtempSync: mk } = fs; mk('x')\n  { const y = 1; } }", 1, '已闭合 class 后的函数体内解构别名 ASI 调用'],
    ["export class C {}\nfunction f(){ mkdtempSync('x')\n  { const y = 1; } }", 1, 'export class 后的函数体内 ASI 裸调用'],
    ["class C { m() {} }\nfunction f() {\n  mkdtempSync('x')\n  { const y = 1; }\n}", 1, '带方法 class 闭合后的函数体内 ASI 裸调用'],
    ["class C {}\nconst f = () => {\n  mkdtempSync('x')\n  { const y = 1; }\n};", 1, '已闭合 class 后的箭头函数块内 ASI 裸调用'],
    ["class C {}\nfunction f() {\n  class D {}\n  mkdtempSync('x')\n  { const y = 1; }\n}", 1, '函数体内嵌套 class 闭合后的 ASI 裸调用'],
    ["class C {}\nconst o = {\n  run() {\n    mkdtempSync('x')\n    { const y = 1; }\n  }\n};", 1, '已闭合 class 后的对象方法体内 ASI 裸调用'],
    ["class C { static { mkdtempSync('x')\n{ const y = 1; } } }", 1, 'class 静态块内 ASI 裸调用'],
    ["class C {}\nconst o = { mkdtempSync() {}, async mkdtemp() {}, get mkdtemp2() {}, *run() {} };", 0, '已闭合 class 后的对象方法/访问器/生成器定义不误报'],
    ["class C {}\nclass D { #mkdtempSync() {} }\nclass E { mkdtempSync() {} }", 0, '已闭合 class 后的后续 class 私有/普通方法定义不误报'],
    ["class C {}\nconst o = () => ({ mkdtempSync() {} });", 0, '已闭合 class 后的箭头返回对象字面量方法定义不误报'],
    ["class C {}\nclass D extends mixin({ a: 1 }) { mkdtempSync() {} }", 0, 'extends 实参含对象字面量的 class 方法定义不误报'],
    ["class C {}\nfunction f() { const o = { mkdtempSync() {} }; return o; }", 0, '已闭合 class 后的函数体内对象方法定义不误报'],
    ["const o = { class: { mkdtempSync() {} } };", 0, '名为 class 的对象属性下对象方法定义不误报'],
    ["const o = { class() {} };", 0, '名为 class 的对象方法定义不误报'],
  ];
  for (const [source, expected, label] of samples) {
    const findings = scanSourceForTempDirCalls(source, 'sample.js');
    assert.equal(findings.length, expected, `${label}：期望 ${expected} 处，实际 ${JSON.stringify(findings)}`);
  }
});

test('静态扫描器自证：多行源码违规定位按源码字符偏移计算（name/line/column/index）', () => {
  const cases = [
    {
      label: '多层成员别名',
      lines: [
        "import fs from 'node:fs';",
        'const mk = fs.promises.mkdtemp;',
        "await mk('x');",
      ],
      name: 'mk', line: 3, column: 7, snippet: 'mk',
    },
    {
      label: '可选链',
      lines: [
        "import fs from 'node:fs';",
        '',
        "fs?.mkdtempSync?.('x');",
      ],
      name: 'mkdtempSync', line: 3, column: 5, snippet: 'mkdtempSync',
    },
    {
      label: '字符串下标属性',
      lines: [
        "import fs from 'node:fs';",
        '// string index',
        "  fs['mkdtempSync']('x');",
      ],
      name: 'mkdtempSync', line: 3, column: 6, snippet: "'mkdtempSync'",
    },
    {
      label: '.call',
      lines: [
        "import fs from 'node:fs';",
        'const run = () => {',
        "  fs.mkdtempSync.call(fs, 'x');",
        '};',
      ],
      name: 'mkdtempSync', line: 3, column: 6, snippet: 'mkdtempSync',
    },
    {
      label: '别名 .apply',
      lines: [
        "import fs from 'node:fs';",
        'const mk = fs.mkdtempSync;',
        "mk.apply(fs, ['x']);",
      ],
      name: 'mk', line: 3, column: 1, snippet: 'mk',
    },
    {
      label: '.bind 结果直接调用',
      lines: [
        "import fs from 'node:fs';",
        '// bind result',
        "fs.mkdtempSync.bind(fs)('x');",
      ],
      name: 'mkdtempSync', line: 3, column: 4, snippet: 'mkdtempSync',
    },
    {
      label: '解构别名',
      lines: [
        "import fsp from 'node:fs/promises';",
        'const { mkdtemp: hidden } = fsp;',
        "await hidden('x');",
      ],
      name: 'hidden', line: 3, column: 7, snippet: 'hidden',
    },
  ];
  for (const { label, lines, name, line, column, snippet } of cases) {
    const source = lines.join('\n');
    const before = lines.slice(0, line - 1);
    const lineStart = before.length ? before.join('\n').length + 1 : 0;
    const index = lineStart + column - 1;
    const findings = scanSourceForTempDirCalls(source, 'multiline-sample.js');
    assert.deepEqual(findings, [{ name, line, column, index }],
      `${label}：多行违规必须定位到真实 name/line/column/index（源码字符偏移）`);
    assert.equal(source.slice(index, index + snippet.length), snippet,
      `${label}：index 必须直接指向违规源码字符`);
  }
});

test('子进程：stderr 写失败 + Windows 句柄阻挡默认删除 → 不抛错、保留原断言与非零退出码、退出后仍清理', {
  skip: process.platform !== 'win32'
    ? '仅 Windows 的删除共享语义会让打开的 SQLite 句柄挡住默认 rmSync；其他平台不假绿'
    : false,
}, async () => {
  const sandbox = createTempDir('mind-guard-diagfail-');
  const roFile = join(sandbox, 'readonly.txt');
  const fixture = join(sandbox, 'child.mjs');
  const report = join(sandbox, 'report.json');
  const failure = join(sandbox, 'failure.json');
  const prefix = `mind-guard-child-diagfail-${randomBytes(4).toString('hex')}-`;
  writeFileSync(roFile, 'read-only placeholder\n', 'utf8');
  writeFileSync(fixture, [
    "import assert from 'node:assert/strict';",
    "import { existsSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    `import { createTempDir } from ${JSON.stringify(HELPER_URL)};`,
    "process.on('uncaughtExceptionMonitor', (error) => {",
    "  writeFileSync(process.env.MIND_GUARD_FAIL, JSON.stringify({ name: error.name, message: error.message }), 'utf8');",
    '});',
    `const dir = createTempDir(${JSON.stringify(prefix)});`,
    "writeFileSync(process.env.MIND_GUARD_REPORT, JSON.stringify({ dir, existed: existsSync(dir) }), 'utf8');",
    "const { DatabaseSync } = await import('node:sqlite');",
    "const db = new DatabaseSync(join(dir, 'locked.db'));",
    "db.exec('CREATE TABLE t(x); INSERT INTO t VALUES (1);');",
    "assert.equal(1, 2, 'INTENTIONAL_DIAGNOSTIC_AND_HANDLE_FAILURE');",
  ].join('\n') + '\n', 'utf8');
  const roFd = openSync(roFile, 'r');
  try {
    assert.throws(() => writeSync(roFd, 'x'), (error) => error?.code === 'EBADF',
      '只读 fd 写入必须失败，子进程的 stderr 才会真实触发 writeSync(2) 抛错');
  } catch (error) {
    closeSync(roFd);
    throw error;
  }
  let run;
  try {
    const env = { ...process.env, MIND_GUARD_REPORT: report, MIND_GUARD_FAIL: failure };
    delete env.NODE_TEST_CONTEXT;
    run = spawnSync(process.execPath, [fixture], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', roFd],                      // 子进程 fd 2 继承只读文件句柄：写诊断必抛 EBADF
      timeout: 30000,
    });
  } finally {
    closeSync(roFd);
  }
  assert.equal(run.error, undefined, `子进程启动失败：${run.error?.message ?? ''}`);
  assert.equal(existsSync(report), true, '子进程未写出报告');
  const info = JSON.parse(readFileSync(report, 'utf8'));
  assert.equal(info.existed, true, '临时目录必须先真实创建');
  const dir = info.dir;
  let removed = false;
  try {
    assert.equal(run.status, 1, '原始断言失败的退出码 1 必须保留，exit handler 的写入失败不得改写它');
    const failed = JSON.parse(readFileSync(failure, 'utf8'));
    assert.equal(failed.name, 'AssertionError');
    assert.match(failed.message, /INTENTIONAL_DIAGNOSTIC_AND_HANDLE_FAILURE/, '原始断言错误必须保留');
    const deadline = Date.now() + 8000;
    while ((existsSync(dir) || dirsWithPrefix(prefix).length) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    removed = !existsSync(dir) && dirsWithPrefix(prefix).length === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const leftover of dirsWithPrefix(prefix)) rmSync(join(tmpdir(), leftover), { recursive: true, force: true });
  }
  assert.equal(removed, true, 'stderr 写失败时仍必须调度并完成退出后清理，不遗留被句柄挡住的目录');
});

function makeEvalFixture(root, { patchDb = null, patchMemory = null, patchEval = null } = {}) {
  const dir = join(root, 'eval-fixture');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  cpSync(join(REPO_DIR, 'src'), join(dir, 'src'), { recursive: true });
  cpSync(join(REPO_DIR, 'eval'), join(dir, 'eval'), { recursive: true });
  cpSync(join(REPO_DIR, 'scripts', 'eval.mjs'), join(dir, 'scripts', 'eval.mjs'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const patch = (rel, from, to) => {
    const path = join(dir, rel);
    const before = readFileSync(path, 'utf8');
    assert.ok(before.includes(from), `夹具补丁锚点不存在：${rel}`);
    writeFileSync(path, before.replace(from, to), 'utf8');
  };
  if (patchDb) patch('src/db.js', 'export function openIndex(path) {',
    'export function openIndex(path) {\n  throw new Error(\'INJECTED_OPENINDEX_FAILURE\');');
  if (patchMemory) patch('src/memory.js', 'export function write(db, input) {',
    'export function write(db, input) {\n  throw new Error(\'INJECTED_SEED_WRITE_FAILURE\');');
  if (patchEval) patch('scripts/eval.mjs', "db = openIndex(join(dir, 'eval.db'));",
    "db = openIndex(join(dir, 'eval.db'));\n  { const __realClose = db.close.bind(db); db.close = () => { __realClose(); throw new Error('INJECTED_DB_CLOSE_FAILURE'); }; }");
  return dir;
}

test('eval.mjs：正常评测输出不变，隔离副本注入 openIndex/种子写入/db.close 抛错都非零退出且不留 mind-eval-*', () => {
  withTempRoot('mind-guard-eval-normal-', (root) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [join(REPO_DIR, 'scripts', 'eval.mjs'), '--json', '--min-recall=0.85'], {
      cwd: REPO_DIR, encoding: 'utf8', env, timeout: 60000,
    });
    assert.equal(run.error, undefined, `eval 子进程启动失败：${run.error?.message ?? ''}`);
    assert.equal(run.status, 0, `正常 eval 应退出 0：${run.stderr}`);
    const summary = JSON.parse(run.stdout);
    assert.deepEqual(summary, {
      corpus: 18,
      queries: 20,
      recall_at_5: 0.882,
      mrr_at_10: 0.853,
      false_recall: 0.333,
      cross_project_rate: 0,
      buckets: { exact: '8/8', paraphrase: '6/8', temporal: '1/1', negative: '0/3' },
    }, '正常评测摘要必须与完整基线数字一致');
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('mind-eval-')), [], '正常评测后不得残留 mind-eval-*');

    const gate = spawnSync(process.execPath, [join(REPO_DIR, 'scripts', 'eval.mjs'), '--json', '--min-recall=0.999'], {
      cwd: REPO_DIR, encoding: 'utf8', env, timeout: 60000,
    });
    assert.equal(gate.error, undefined, `eval 门槛子进程启动失败：${gate.error?.message ?? ''}`);
    assert.equal(gate.status, 1, `--min-recall=0.999 低于门槛必须退出 1：${gate.stderr}`);
    assert.match(gate.stderr, /Recall@5 0\.882 低于门槛 0\.999/, '门槛失败应报告实际 Recall@5 与门槛');
    assert.deepEqual(JSON.parse(gate.stdout), summary, '门槛失败时仍应输出同一份基线摘要');
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('mind-eval-')), [], '门槛失败后不得残留 mind-eval-*');
  });

  for (const [label, options] of [
    ['openIndex 抛错', { patchDb: true }],
    ['种子写入失败', { patchMemory: true }],
    ['db.close 抛错', { patchEval: true }],
  ]) {
    withTempRoot(`mind-guard-eval-fail-${randomBytes(3).toString('hex')}-`, (root) => {
      const fixture = makeEvalFixture(root, options);
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const run = spawnSync(process.execPath, [join(fixture, 'scripts', 'eval.mjs'), '--json', '--min-recall=0.85'], {
        cwd: fixture, encoding: 'utf8', env, timeout: 60000,
      });
      assert.equal(run.error, undefined, `${label}：子进程启动失败：${run.error?.message ?? ''}`);
      assert.notEqual(run.status, 0, `${label}：必须非零退出`);
      assert.match(run.stderr, /INJECTED_/, `${label}：应看到注入的原始错误：${run.stderr}`);
      assert.deepEqual(readdirSync(root).filter((name) => name.startsWith('mind-eval-')), [],
        `${label}：失败后不得残留 mind-eval-* 目录`);
    });
  }
});

test('静态不变式：test/*.test.js 无裸 mkdtempSync/mkdtemp，迁移文件都实际使用共享 helper', () => {
  const report = scanTestDir(TEST_DIR);
  const detail = report.findings.map((f) => `${f.file}:${f.line}:${f.column} ${f.name}(`).join('\n');
  assert.deepEqual(report.findings, [], `测试文件不得直接调用 mkdtempSync/mkdtemp（含别名），改用 test/helpers/temp-dir.js：\n${detail}`);
  const byFile = new Map(report.files.map((entry) => [entry.file, entry]));
  for (const file of MIGRATED_FILES) {
    const info = byFile.get(file);
    assert.ok(info, `基线里的迁移文件应存在：${file}`);
    assert.equal(info.usesHelperImport, true, `${file} 必须导入共享 helper`);
    assert.ok(info.helperCallSites > 0, `${file} 必须实际调用共享 helper（createTempDir/withTempRoot）`);
  }
  for (const info of report.files) {
    if (info.usesHelperImport) {
      assert.ok(info.helperCallSites > 0, `${info.file} 导入了共享 helper 却没有使用`);
    }
  }
  assert.ok(report.helperCallSiteTotal >= MIGRATED_FILES.length,
    `共享 helper 必须被实际使用：共有 ${report.helperCallSiteTotal} 个调用点`);
  assert.ok(report.files.find((entry) => entry.file === 'temp-dir-lifecycle.test.js')?.usesHelperImport,
    '守护测试自身也要用共享 helper，不能自己另建临时目录');
});
