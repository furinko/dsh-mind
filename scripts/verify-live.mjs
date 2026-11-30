import { readFileSync, existsSync } from 'node:fs';

const NM = '<DSH_HOME>/profiles/<profile>/node_modules/dsh-mind';

for (const f of ['package.json', 'src/index.js', 'src/headlines.js', 'cordis.patch.yml']) {
  const p = `${NM}/${f}`;
  console.log(existsSync(p) ? `✔ ${f}` : `✘ ${f}`);
}

try {
  const pkg = JSON.parse(readFileSync(`${NM}/package.json`, 'utf8'));
  console.log('\nnode_modules 里的版本:', pkg.version, '| main:', pkg.main);
} catch (e) {
  console.log('读 package.json 失败:', e.message);
}

try {
  const patch = readFileSync(`${NM}/cordis.patch.yml`, 'utf8');
  console.log('仓库 patch 内容:\n' + patch.split('\n').filter((l) => !l.startsWith('#')).join('\n').trim());
} catch (e) {
  console.log('读 cordis.patch.yml 失败:', e.message);
}

console.log('\n.mind 目录:', existsSync('<DSH_HOME>/profiles/<profile>/.mind') ? '存在' : '不存在');
