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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTempDir, withTempRoot, cleanupTempDirs, trackedTempDirs,
} from './helpers/temp-dir.js';
import { scanSourceForTempDirCalls, scanTestDir } from './helpers/temp-dir-scan.js';

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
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
