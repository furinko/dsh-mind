import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openIndex, viewerScopes } from '../src/db.js';
import { openSeat } from '../src/org.js';

/**
 * 「构造可见 scope 集合」这件事只能有一处。
 *
 * 这不是"再测一遍逻辑"，而是**直接断言没有第二处构造**——
 * `recall` 与 `headlines` 以前各写一遍同一个数组，那种漏法任何行为测试都抓不到
 * （两边都"能用"，只是其中一边忘了加新维度时才会静默失效）。
 */

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const srcFiles = readdirSync(SRC_DIR).filter((f) => f.endsWith('.js'));

test('viewerScopes 是唯一构造点：除 db.js 外没有第二处 scope 数组构造', () => {
  const offenders = [];
  for (const f of srcFiles) {
    if (f === 'db.js') continue;
    const src = readFileSync(join(SRC_DIR, f), 'utf8');
    // 构造可见 scope 的特征：字面量 `kind: 'org'`（模板里出现即是又拼了一遍）
    if (/kind:\s*'org'/.test(src)) offenders.push(f);
  }
  assert.deepEqual(offenders, [], `这些文件自己构造了 scope 集合，应改用 viewerScopes()：${offenders.join(', ')}`);
});

test('recall 与 headlines 都调 viewerScopes（不是各自实现）', () => {
  for (const f of ['recall.js', 'headlines.js']) {
    const src = readFileSync(join(SRC_DIR, f), 'utf8');
    assert.match(src, /viewerScopes\(/, `${f} 必须调 db.js 的 viewerScopes()`);
    assert.match(src, /from '\.\/db\.js'/, `${f} 必须从 db.js 导入`);
  }
});

test('viewerScopes 的行为：org + 各项目 + 本席位 + 本席位所属岗位', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'art-p1', post_id: 'art-lead', project_id: 'p1' });

  assert.deepEqual(viewerScopes(db, { member: 'art-p1', projects: ['p1', 'p2'] }), [
    { kind: 'org', id: '' },
    { kind: 'project', id: 'p1' },
    { kind: 'project', id: 'p2' },
    { kind: 'seat', id: 'art-p1' },
    { kind: 'post', id: 'art-lead' },
  ], '岗位维度必须由 b_seats 反查出来，不让调用方多传参数');

  // 没有席位时只有 org + 项目；不猜岗位
  assert.deepEqual(viewerScopes(db, { projects: ['p1'] }), [
    { kind: 'org', id: '' },
    { kind: 'project', id: 'p1' },
  ]);
  // 席位不存在于 b_seats 时，同样不猜
  assert.deepEqual(viewerScopes(db, { member: 'ghost', projects: [] }), [
    { kind: 'org', id: '' },
    { kind: 'seat', id: 'ghost' },
  ]);
  db.close();
});
