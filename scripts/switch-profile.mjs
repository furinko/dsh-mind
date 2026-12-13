/**
 * 把 desktop 档的「记忆插件」从 mnemon 换成 mind。
 *
 * 为什么是脚本而不是 `dsh plugin add`：本机 PATH 上没有 `dsh`（桌面版把 CLI 打在
 * asar 里），而这一步只改两处 profile 文件 + 一个 junction，脚本化反而更可核对。
 *
 * 用法：
 *   node scripts/switch-profile.mjs            # 只打印将要做的改动（默认 dry-run）
 *   node scripts/switch-profile.mjs --apply    # 真的改
 *
 * 前置：**先关掉 DSH**。运行中的宿主会把 node_modules 锁住，且改完必须重启才生效。
 * 回滚：`node scripts/switch-profile.mjs --rollback`（把 mnemon 放回去、把 mind 拿掉）。
 */
import { existsSync, readFileSync, writeFileSync, copyFileSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const apply = process.argv.includes('--apply');
const rollback = process.argv.includes('--rollback');
const profileDir = process.env.DSH_PROFILE_DIR || join(process.env.USERPROFILE || homedir(), '.dsh', 'profiles', 'desktop');
const pkgPath = join(profileDir, 'package.json');
const mindSrc = resolve(process.argv.find((a) => a.startsWith('--mind='))?.split('=')[1] || join(process.cwd()));
const linkPath = join(profileDir, 'node_modules', 'dsh-mind');

if (!existsSync(pkgPath)) {
  console.error(`找不到 profile：${pkgPath}`);
  process.exit(2);
}

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
pkg.dependencies ??= {};
pkg.dsh ??= {};
pkg.dsh.profile ??= {};
pkg.dsh.profile.bundles ??= [];

const MIND = 'dsh-mind';
const MNEMON = 'dsh-mnemon';
const bundles = new Set(pkg.dsh.profile.bundles);

if (rollback) {
  delete pkg.dependencies[MIND];
  bundles.delete(MIND);
  pkg.dependencies[MNEMON] = pkg.dependencies[MNEMON] ?? '0.5.67';
  bundles.add(MNEMON);
} else {
  pkg.dependencies[MIND] = `link:${mindSrc.replace(/\\/g, '/')}`;
  bundles.add(MIND);
  delete pkg.dependencies[MNEMON];
  bundles.delete(MNEMON);
}
pkg.dsh.profile.bundles = [...bundles];

const plan = {
  profile: pkgPath,
  [`dependencies.${MIND}`]: pkg.dependencies[MIND] ?? '(removed)',
  [`dependencies.${MNEMON}`]: pkg.dependencies[MNEMON] ?? '(removed)',
  bundles: pkg.dsh.profile.bundles.join(', '),
  junction: linkPath,
};

if (!apply) {
  console.log(JSON.stringify({ dryRun: true, ...plan }, null, 2));
  process.exit(0);
}

if (existsSync(pkgPath)) copyFileSync(pkgPath, `${pkgPath}.bak-${Date.now()}`);
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

try {
  const st = existsSync(linkPath) ? lstatSync(linkPath) : null;
  if (st && (st.isSymbolicLink() || st.isDirectory())) rmSync(linkPath, { recursive: true, force: true });
  symlinkSync(mindSrc, linkPath, 'junction');
} catch (e) {
  console.error(`junction 创建失败（${linkPath}）：${e.message}`);
  process.exitCode = 1;
}

console.log(JSON.stringify({ applied: true, ...plan }, null, 2));
console.log('下一步：重启 DSH。');
