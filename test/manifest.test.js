import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// dsh-client-modules/lib/index.js:787 直接 JSON.parse(readFileSync(pkgPath, 'utf8'))。
// Node 的 ESM 包解析会容忍 BOM，但这个宿主调用不会；必须按宿主的真实读法测试。
test('包清单：宿主可直接 JSON.parse，且 client 声明与导出形状完整', () => {
  const manifestUrl = new URL('../package.json', import.meta.url);
  const source = readFileSync(manifestUrl, 'utf8');
  assert.notEqual(source.charCodeAt(0), 0xFEFF, 'UTF-8 BOM 会让 dsh-client-modules 的 JSON.parse 失败');
  const pkg = JSON.parse(source);
  assert.equal(pkg.name, 'dsh-mind');
  assert.equal(pkg.exports['./client'], './ui/client.js');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.match(pkg.scripts.test, /&& node scripts\/smoke\.mjs$/, '核心 smoke 必须随 npm test/CI 执行，不能靠人另记一条命令');
  assert.deepEqual(pkg.dsh.client, {
    platform: 'web',
    immediately: true,
    inject: ['@deepseek-ai/dsh-client-ui-sidebar'],
  });
  const client = readFileSync(new URL(pkg.exports['./client'], manifestUrl), 'utf8');
  assert.notEqual(client.charCodeAt(0), 0xFEFF, '浏览器 bundle 同样不带 BOM');
  assert.match(client, /window\.__ModuleLoader__\.load\(\{/);
});
