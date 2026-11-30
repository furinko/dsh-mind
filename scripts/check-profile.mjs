/**
 * 装机前自检：不重启也能知道 profile 改对了没有。
 * 跑法：node scripts/check-profile.mjs
 */
import { readFileSync, existsSync } from 'node:fs';

const PROFILE = '<DSH_HOME>/profiles/<profile>';
const REPO = '<repo>';

const results = [];
const ok = (name, detail) => results.push({ ok: true, name, detail });
const bad = (name, detail) => results.push({ ok: false, name, detail });

// ① 仓库自身
const pkgPath = `${REPO}/package.json`;
if (!existsSync(pkgPath)) {
  bad('仓库 package.json', '不存在');
} else {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  existsSync(`${REPO}/${pkg.main ?? 'src/index.js'}`)
    ? ok('main 指向的文件存在', pkg.main)
    : bad('main 指向的文件不存在', pkg.main);
  pkg.exports?.['.'] ? ok('exports["."] 存在', pkg.exports['.']) : bad('exports 缺 "."', '');
}

// ② cordis.patch.yml（仓库侧）
const patch = readFileSync(`${REPO}/cordis.patch.yml`, 'utf8');
patch.includes('dsh-mind/kernel')
  ? bad('仓库 cordis.patch.yml 仍指向子路径', '应为 name: dsh-mind')
  : ok('仓库 cordis.patch.yml 是单组件', '');

// ③ profile 依赖
let profPkg;
try {
  profPkg = JSON.parse(readFileSync(`${PROFILE}/package.json`, 'utf8'));
} catch (e) {
  bad('读 profile/package.json', String(e.message));
}
if (profPkg) {
  const deps = profPkg.dependencies ?? {};
  const stale = Object.keys(deps).filter((k) => k.startsWith('dsh-mind-'));
  stale.length
    ? bad('profile 仍依赖旧包名', stale.join(', '))
    : ok('profile 无旧包名依赖', '');
  deps['dsh-mind']
    ? ok('profile 有 dsh-mind 依赖', deps['dsh-mind'])
    : bad('profile 缺 dsh-mind 依赖', '应加 link:.../dsh-mind');
}

// ④ profile patch
try {
  const profPatch = readFileSync(`${PROFILE}/cordis.patch.yml`, 'utf8');
  if (profPatch.includes('name: dsh-mind/kernel')) {
    bad('profile cordis.patch.yml 仍写 dsh-mind/kernel', '应改为 name: dsh-mind');
  } else if (profPatch.includes('name: dsh-mind')) {
    ok('profile cordis.patch.yml 指向 dsh-mind', '');
  } else {
    bad('profile cordis.patch.yml 里没有 dsh-mind 条目', '');
  }
} catch (e) {
  bad('读 profile/cordis.patch.yml', String(e.message));
}

// ⑤ node_modules 是否指到仓库
const nm = `${PROFILE}/node_modules/dsh-mind`;
existsSync(`${nm}/src/index.js`)
  ? ok('node_modules/dsh-mind 已就位', nm)
  : bad('node_modules/dsh-mind 缺失或未链到仓库', nm);

for (const r of results) {
  console.log(`${r.ok ? '✔' : '✘'} ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed === 0 ? '全部通过，可以重启了' : `${failed} 项待修，改完再重启`}`);
process.exitCode = failed === 0 ? 0 : 1;
