#!/usr/bin/env node
/**
 * dsh-mind v3 · profile 安装自检（只读）
 *
 * 用法：
 *   node scripts/verify-profile-install.mjs <profileDir>
 *   node scripts/verify-profile-install.mjs --selftest
 *
 * v3 只有一个宿主组件：包根入口 src/index.js，以及浏览器入口 ./client。
 * 本脚本核对 profile 挂载、main/exports、client 声明、入口落盘、包解析，
 * 以及 cordis.patch.yml 唯一一行 id/name 均为 dsh-mind。
 *
 * 不再读取 src/paths.js，也不要求 mind/、components/ 或任何历史出厂目录。
 * --selftest 只在操作系统临时目录复制最小夹具并验证正反例，不接触真实 profile。
 */

import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, mkdirSync, rmSync, writeFileSync,
  mkdtempSync, statSync, realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname, resolve, relative, isAbsolute, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = 'dsh-mind';
const CLIENT_INJECT = '@deepseek-ai/dsh-client-ui-sidebar';
const PATCH_PATH = './cordis.patch.yml';

/** 容忍 BOM；坏 JSON 返回诊断，不把裸解析栈冒充安装结论。 */
function readJson(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return { error: `读不到 ${path}：${error.message}` };
  }
  try {
    return { value: JSON.parse(text.replace(/^\uFEFF/, '')) };
  } catch (error) {
    return { error: `${path} 不是合法 JSON：${error.message}` };
  }
}

/**
 * 检查一个清单路径必须指向包内的实际文件。
 * main 允许 Node 惯用的裸相对路径；exports 必须使用 ./ 前缀。
 */
function checkPackageFile(packageDir, target, label, failures, { bare = false } = {}) {
  if (typeof target !== 'string' || !target.trim()) {
    failures.push(`${label} 必须是非空相对路径字符串`);
    return null;
  }
  if (isAbsolute(target)) {
    failures.push(`${label} 不能是绝对路径：${target}`);
    return null;
  }
  const normalized = bare && !target.startsWith('./') ? `./${target}` : target;
  if (!normalized.startsWith('./')) {
    failures.push(`${label} 必须使用 ./ 相对路径：${target}`);
    return null;
  }
  const full = resolve(packageDir, normalized);
  const rel = relative(packageDir, full);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    failures.push(`${label} 必须指向包内文件：${target}`);
    return null;
  }
  try {
    if (!statSync(full).isFile()) throw new Error('不是文件');
  } catch {
    failures.push(`${label} 指向的文件不在包里或不是文件：${target}`);
    return null;
  }
  return normalized;
}

/**
 * 只解析当前 v3 补丁形状：注释之外必须恰好是 insert、id、name 三行。
 * 故意不做“找到一条正确行就绿”：重复行、旧子路径和缺 insert 都必须红。
 */
function checkPatch(source) {
  const failures = [];
  const rows = [];
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].trim();
    if (!text || text.startsWith('#')) continue;
    rows.push({
      text,
      indent: lines[i].match(/^ */)[0].length,
      line: i + 1,
    });
  }
  if (rows.length !== 3) {
    return [`cordis.patch.yml 注释外的有效行应恰好为 3（- insert: / - id / name），实际 ${rows.length}`];
  }

  const [insert, idRow, nameRow] = rows;
  if (insert.indent !== 0 || insert.text !== '- insert:') {
    failures.push(`cordis.patch.yml 第 ${insert.line} 行必须是顶行 - insert:`);
  }
  const idMatch = /^-\s+id:\s*(.+)$/.exec(idRow.text);
  if (!idMatch || idRow.indent === 0) {
    failures.push(`cordis.patch.yml 第 ${idRow.line} 行必须是缩进的 - id: ${BUNDLE}`);
  }
  const nameMatch = /^name:\s*(.+)$/.exec(nameRow.text);
  if (!nameMatch || nameRow.indent <= idRow.indent) {
    failures.push(`cordis.patch.yml 第 ${nameRow.line} 行必须是 id 下缩进的 name: ${BUNDLE}`);
  }

  const scalar = (raw) => {
    const value = raw.trim();
    if ((value.startsWith("'") && value.endsWith("'"))
      || (value.startsWith('"') && value.endsWith('"'))) return value.slice(1, -1);
    return value;
  };
  if (idMatch && scalar(idMatch[1]) !== BUNDLE) {
    failures.push(`cordis.patch.yml 的 id 必须是 ${BUNDLE}，实际 ${scalar(idMatch[1])}`);
  }
  if (nameMatch && scalar(nameMatch[1]) !== BUNDLE) {
    failures.push(`cordis.patch.yml 的 name 必须是裸包名 ${BUNDLE}，实际 ${scalar(nameMatch[1])}`);
  }
  return failures;
}

/** 对指定 profile 做只读检查；返回全部失败与通过项，不因首处错误提前给绿。 */
function checkProfile(profileDir) {
  const failures = [];
  const passes = [];
  const root = resolve(profileDir);
  const profileManifestPath = join(root, 'package.json');
  const profileRead = readJson(profileManifestPath);
  if (profileRead.error) return { failures: [profileRead.error], passes };

  const profile = profileRead.value;
  const profileStart = failures.length;
  if (typeof profile.dependencies?.[BUNDLE] !== 'string' || !profile.dependencies[BUNDLE]) {
    failures.push(`dependencies 缺 ${BUNDLE}`);
  }
  const bundles = profile.dsh?.profile?.bundles;
  if (!Array.isArray(bundles) || !bundles.includes(BUNDLE)) {
    failures.push(`dsh.profile.bundles 缺 ${BUNDLE}`);
  }
  if (failures.length === profileStart) passes.push(`profile dependencies 与 bundles 均已挂载 ${BUNDLE}`);

  const packageDir = join(root, 'node_modules', BUNDLE);
  if (!existsSync(packageDir)) {
    failures.push(`node_modules/${BUNDLE} 不存在`);
    return { failures, passes };
  }
  const packageManifestPath = join(packageDir, 'package.json');
  const packageRead = readJson(packageManifestPath);
  if (packageRead.error) {
    failures.push(`装到的包读不出清单：${packageRead.error}`);
    return { failures, passes };
  }
  const pkg = packageRead.value;
  if (pkg.name !== BUNDLE) failures.push(`包名是 ${pkg.name}，应为 ${BUNDLE}`);
  else passes.push(`安装包名称为 ${BUNDLE}`);

  // main 与 exports["."] 必须同源；./client 和其余每个 export 都必须落盘。
  const entryStart = failures.length;
  const mainTarget = checkPackageFile(packageDir, pkg.main, 'main', failures, { bare: true });
  if (!pkg.exports || typeof pkg.exports !== 'object' || Array.isArray(pkg.exports)) {
    failures.push('exports 必须是对象');
  } else {
    if (typeof pkg.exports['.'] !== 'string') failures.push('exports 缺 "." 根入口');
    if (typeof pkg.exports['./client'] !== 'string') failures.push('exports 缺 ./client');
    for (const [key, target] of Object.entries(pkg.exports)) {
      checkPackageFile(packageDir, target, `exports["${key}"]`, failures);
    }
    if (mainTarget && typeof pkg.exports['.'] === 'string' && pkg.exports['.'] !== mainTarget) {
      failures.push(`main 与 exports["."] 必须指向同一文件：${pkg.main} ≠ ${pkg.exports['.']}`);
    }
  }
  if (failures.length === entryStart) {
    passes.push(`main/exports 同源且全部落盘（根 ${mainTarget}，client ${pkg.exports['./client']}）`);
  }

  const clientStart = failures.length;
  const client = pkg.dsh?.client;
  if (client?.platform !== 'web') failures.push('dsh.client.platform 必须是 web');
  if (client?.immediately !== true) failures.push('dsh.client.immediately 必须是 true');
  if (!Array.isArray(client?.inject) || !client.inject.includes(CLIENT_INJECT)) {
    failures.push(`dsh.client.inject 必须包含 ${CLIENT_INJECT}`);
  }
  if (failures.length === clientStart) passes.push('dsh.client 声明完整（web / immediately / inject）');

  const patchStart = failures.length;
  if (pkg.dsh?.bundle?.patch !== PATCH_PATH) {
    failures.push(`dsh.bundle.patch 必须是 ${PATCH_PATH}`);
  } else {
    checkPackageFile(packageDir, pkg.dsh.bundle.patch, 'dsh.bundle.patch', failures);
  }
  let patch;
  try {
    patch = readFileSync(join(packageDir, 'cordis.patch.yml'), 'utf8');
  } catch (error) {
    failures.push(`读不到 cordis.patch.yml：${error.message}`);
  }
  if (patch !== undefined) failures.push(...checkPatch(patch));
  if (failures.length === patchStart) passes.push('cordis.patch.yml 只有唯一 insert，id/name 均为 dsh-mind');

  // 从 profile 上下文解析，验证清单声明与 Node 实际装载视角一致。
  const resolveStart = failures.length;
  try {
    const req = createRequire(profileManifestPath);
    for (const specifier of [BUNDLE, `${BUNDLE}/client`]) {
      try {
        const resolved = req.resolve(specifier);
        if (!existsSync(resolved)) throw new Error(`解析结果不存在：${resolved}`);
      } catch (error) {
        failures.push(`require.resolve('${specifier}') 失败：${error.message}`);
      }
    }
  } catch (error) {
    failures.push(`无法从 profile 创建解析上下文：${error.message}`);
  }
  if (failures.length === resolveStart) passes.push('包根与 ./client 均可从 profile 上下文解析');

  return { failures, passes };
}

/** 在临时目录构造只含当前入口的最小安装夹具。 */
function makeFixtureFactory(sourcePkg, tmp) {
  return function makeFixture(name) {
    const dir = mkdtempSync(join(tmp, `${name}-`));
    const packageDir = join(dir, 'node_modules', BUNDLE);
    const files = new Set(['package.json', 'cordis.patch.yml']);
    for (const target of [sourcePkg.main, ...Object.values(sourcePkg.exports ?? {})]) {
      if (typeof target === 'string') files.add(target.replace(/^\.\//, ''));
    }
    for (const rel of files) {
      const destination = join(packageDir, rel);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, readFileSync(join(REPO, rel)));
    }
    const profile = {
      name: 'probe',
      dependencies: { [BUNDLE]: 'file:probe' },
      dsh: { profile: { bundles: [BUNDLE] } },
    };
    writeFileSync(join(dir, 'package.json'), JSON.stringify(profile, null, 2));
    return {
      dir,
      packageDir,
      profilePath: join(dir, 'package.json'),
      packagePath: join(packageDir, 'package.json'),
      patchPath: join(packageDir, 'cordis.patch.yml'),
    };
  };
}

function selftest() {
  const sourceRead = readJson(join(REPO, 'package.json'));
  if (sourceRead.error) {
    process.stdout.write(`  ✗ 读不到本仓库 package.json：${sourceRead.error}\n`);
    return false;
  }
  const sourcePkg = sourceRead.value;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-mind-v3-verify-')));
  const makeFixture = makeFixtureFactory(sourcePkg, tmp);
  const results = [];

  const run = (name, fn) => {
    process.stdout.write(`  检查 ${name}…\n`);
    try {
      fn();
      results.push({ name, ok: true });
      process.stdout.write(`  ✓ ${name}\n`);
    } catch (error) {
      results.push({ name, ok: false });
      process.stdout.write(`  ✗ ${name}：${error.message}\n`);
    }
  };
  const mutatePkg = (fixture, mutation) => {
    const pkg = JSON.parse(readFileSync(fixture.packagePath, 'utf8'));
    mutation(pkg);
    writeFileSync(fixture.packagePath, JSON.stringify(pkg, null, 2));
  };
  const expectRed = (name, fragment, mutation) => run(name, () => {
    const fixture = makeFixture(name.replace(/[^a-z0-9-]/gi, '-'));
    mutation(fixture);
    const { failures } = checkProfile(fixture.dir);
    assert.ok(
      failures.some((line) => line.includes(fragment)),
      `坏形状未被“${fragment}”判据检出；实际失败：${JSON.stringify(failures)}`,
    );
  });

  try {
    run('完整 v3 单包全绿且无需历史目录', () => {
      const fixture = makeFixture('good');
      assert.equal(existsSync(join(fixture.packageDir, 'src', 'paths.js')), false);
      assert.equal(existsSync(join(fixture.packageDir, 'mind')), false);
      const { failures, passes } = checkProfile(fixture.dir);
      assert.deepEqual(failures, []);
      assert.ok(passes.length >= 6, `通过项不足：${JSON.stringify(passes)}`);
    });
    expectRed('main 磁盘文件缺失必红', 'main 指向的文件不在包里', (f) => {
      rmSync(join(f.packageDir, sourcePkg.main), { force: true });
    });
    expectRed('main 与根 export 分叉必红', 'main 与 exports["."]', (f) => {
      mutatePkg(f, (pkg) => { pkg.exports['.'] = './src/legacy.js'; });
    });
    expectRed('缺 ./client export 必红', 'exports 缺 ./client', (f) => {
      mutatePkg(f, (pkg) => { delete pkg.exports['./client']; });
    });
    expectRed('./client 磁盘文件缺失必红', 'exports["./client"]', (f) => {
      rmSync(join(f.packageDir, sourcePkg.exports['./client']), { force: true });
    });
    expectRed('client 声明错误必红', 'dsh.client.platform', (f) => {
      mutatePkg(f, (pkg) => { pkg.dsh.client.platform = 'node'; });
    });
    expectRed('补丁旧组件 name 必红', 'name 必须是裸包名', (f) => {
      const text = readFileSync(f.patchPath, 'utf8').replace('name: dsh-mind', 'name: dsh-mind/kernel');
      writeFileSync(f.patchPath, text);
    });
    expectRed('补丁错误 id 必红', 'id 必须是 dsh-mind', (f) => {
      const text = readFileSync(f.patchPath, 'utf8').replace('id: dsh-mind', 'id: dsh-mind-copy');
      writeFileSync(f.patchPath, text);
    });
    expectRed('补丁重复行必红', '有效行应恰好为 3', (f) => {
      writeFileSync(f.patchPath, `${readFileSync(f.patchPath, 'utf8')}\n- insert:\n    - id: dsh-mind\n      name: dsh-mind\n`);
    });
    expectRed('空补丁必红', '有效行应恰好为 3', (f) => {
      writeFileSync(f.patchPath, '');
    });
    expectRed('补丁缺 insert 必红', '有效行应恰好为 3', (f) => {
      // 行尾随检出平台变化（CRLF/LF）：只匹配 - insert: 后面的行尾，别把 \n 写死。
      const text = readFileSync(f.patchPath, 'utf8').replace(/- insert:\r?\n/, '');
      if (text === readFileSync(f.patchPath, 'utf8')) throw new Error('变异没生效：补丁里没找到 - insert: 行');
      writeFileSync(f.patchPath, text);
    });
    expectRed('profile 未挂 bundle 必红', 'dsh.profile.bundles 缺 dsh-mind', (f) => {
      const profile = JSON.parse(readFileSync(f.profilePath, 'utf8'));
      delete profile.dsh.profile.bundles;
      writeFileSync(f.profilePath, JSON.stringify(profile));
    });
    expectRed('坏 profile JSON 必红且不抛栈', '不是合法 JSON', (f) => {
      writeFileSync(f.profilePath, '\uFEFF{"dependencies":{');
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok).length;
  process.stdout.write(failed === 0
    ? `SELFTEST OK（${results.length} 个正反例）\n`
    : `SELFTEST FAILED（${failed}/${results.length} 个用例失败）\n`);
  return failed === 0;
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--selftest') {
  try {
    process.exitCode = selftest() ? 0 : 1;
  } catch (error) {
    process.stderr.write(`SELFTEST FAILED：${error.message}\n`);
    process.exitCode = 1;
  }
} else if (args.length !== 1 || args[0].startsWith('-')) {
  process.stderr.write('用法：node scripts/verify-profile-install.mjs <profileDir>\n      node scripts/verify-profile-install.mjs --selftest\n');
  process.exitCode = 2;
} else {
  try {
    const { failures, passes } = checkProfile(args[0]);
    for (const line of passes) process.stdout.write(`  ✓ ${line}\n`);
    for (const line of failures) process.stdout.write(`  ✗ ${line}\n`);
    process.stdout.write(failures.length === 0
      ? '安装自检通过（v3 单包）。\n'
      : `安装自检失败 ${failures.length} 条。\n`);
    process.exitCode = failures.length === 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(`安装自检异常：${error.message}\n`);
    process.exitCode = 1;
  }
}
