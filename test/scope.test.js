import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openIndex, viewerScopes, orphans, rebuildOrphans, seatIdOf, selectQueryTerms } from '../src/db.js';
import { openSeat } from '../src/org.js';
import { write } from '../src/memory.js';
import { recall } from '../src/recall.js';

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
    { kind: 'seat', id: 'p1/art-p1' },
    { kind: 'seat', id: 'art-p1' },
    { kind: 'post', id: 'art-lead' },
  ], '规范席位、旧短席位与岗位维度都必须由 b_seats 反查出来');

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

test('根会话 Lead 可见集必须含 seat：席位私有经验对 Lead 按 query 与按 ids 都要取得到', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  const scopes = viewerScopes(db, { member: 'lead', lead: true });
  assert.ok(scopes.some((x) => x.kind === 'seat' && x.id === 'repos/art-p1'),
    'Lead 是组织级身份，recall 的 ids 闸门注释就写着「包含其他席位的私有条目」');
  assert.ok(scopes.some((x) => x.kind === 'seat' && x.id === 'art-p1'), '旧短形式也要收（旧条目用的它）');

  // 行为级：真写一条席位私有经验，Lead 按 query 必须取得到
  write(db, {
    kind: 'lesson', title: '席位私有经验必须能被 Lead 检索到', sourceType: 'verified',
    evidence: '核对过', supports: [], ifWrong: '席位私有经验会写了却取不回',
    scope: 'seat:repos/art-p1',
  });
  const hit = recall(db, { query: '席位私有经验', viewer: { member: 'lead', lead: true }, limit: 8 });
  assert.ok(hit.items.some((x) => x.scope === 'seat:repos/art-p1'), '按 query 取不到 = 写了却取不回');
  db.close();
});

test('根会话 Lead 视角覆盖全组织项目与已登记岗位，普通视角不继承', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  openSeat(db, { seat_id: 'game-dev', post_id: 'game-dev', project_id: 'starport-dash' });
  write(db, {
    kind: 'fact', title: '独立项目记忆', scope: 'project:no-seat-project',
    sourceType: 'verified', evidence: '核对过', supports: [], ifWrong: '召回范围会不同',
  });
  const lead = viewerScopes(db, { member: 'lead', lead: true });
  for (const scope of [
    { kind: 'project', id: 'repos' },
    { kind: 'project', id: 'starport-dash' },
    { kind: 'project', id: 'no-seat-project' },
    { kind: 'post', id: 'plugin-eng' },
    { kind: 'post', id: 'game-dev' },
  ]) assert.ok(lead.some((x) => x.kind === scope.kind && x.id === scope.id), `Lead 缺 ${scope.kind}:${scope.id}`);

  const ordinary = viewerScopes(db, { member: 'lead', projects: ['repos'] });
  assert.ok(!ordinary.some((x) => x.kind === 'project' && x.id === 'starport-dash'));
  assert.ok(!ordinary.some((x) => x.kind === 'post' && x.id === 'plugin-eng'));
  db.close();
});

test('长查询代表性取词覆盖开头与末尾，不只截取开头；拉丁词按整词计', () => {
  const terms = selectQueryTerms('现在mind插件还有什么没做');
  assert.deepEqual(terms, ['"mind"', '"插件"', '"没做"'], '通用词“现在/什么/还有”不占用检索名额；mind 是完整词项');
  assert.ok(!terms.includes('"现在"') && !terms.includes('"什么"'));
  assert.equal(terms.at(-1), '"没做"', '查询末尾的意图词必须有机会进入检索');
  assert.equal(new Set(terms).size, terms.length);
  const long = selectQueryTerms('alpha beta gamma delta epsilon zeta eta theta');
  assert.deepEqual(long, ['"alpha"', '"beta"', '"delta"', '"epsilon"', '"eta"', '"theta"'], '超过 6 项时首末必在、中间等距取样');
  assert.deepEqual(selectQueryTerms('验收 部署'), ['"验收"', '"部署"'], '短查询保持原顺序');
  assert.deepEqual(selectQueryTerms('现在应该做什么'), [], '通用问话词不能独立构成查询');
});

// ── 无主 scope：两种各有各的判据，不许混成一个数 ──
//
// `seat:` 的洞比 `post:` 更隐蔽：`viewerScopes` 按席位编号查，
// 写进不存在席位的记忆**永久不可见**，而且 catalog 数得出来（"我有 N 条"却谁也取不回）。

test('seat: 指向不存在的席位 → 记为无主，且写路径与重算同口径', () => {
  const db = openIndex(':memory:');
  // 先开一个真席位：席位表非空 = "席位身份层可信"，此后才能判 seat: 的对错
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  const mk = (title, scope) => write(db, {
    kind: 'fact', title, scope, sourceType: 'verified', evidence: '核对过',
    supports: [], ifWrong: '行为会不同',
  });

  mk('挂在真席位上的记忆', 'seat:art-p1');
  mk('挂在不存在席位上的记忆', 'seat:ghost');

  assert.deepEqual(orphans(db), [{ kind: 'seat', id: 'ghost', n: 1 }], '只有 ghost 算无主');

  rebuildOrphans(db);   // 派生字段不变量：重算必须给出同一个答案
  assert.deepEqual(orphans(db), [{ kind: 'seat', id: 'ghost', n: 1 }], '重算与增量必须一致');
  db.close();
});

test('席位表还空着时不报 seat 无主 —— 空表 ≠ 席位不存在（防假警报）', () => {
  const db = openIndex(':memory:');
  write(db, {
    kind: 'fact', title: '还没开过任何席位时写的记忆', scope: 'seat:anybody',
    sourceType: 'verified', evidence: '核对过', supports: [], ifWrong: '行为会不同',
  });
  assert.deepEqual(orphans(db), [], '一条席位都没开过，就判不出对错，不报');
  rebuildOrphans(db);
  assert.deepEqual(orphans(db), [], '重算口径相同');
  db.close();
});

test('开过席位之后再出现野席位：只有野的那个被记', () => {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'lead', post_id: 'plugin-eng', project_id: 'repos' });
  write(db, {
    kind: 'fact', title: '野席位上的记忆', scope: 'seat:not-opened',
    sourceType: 'verified', evidence: '核对过', supports: [], ifWrong: '行为会不同',
  });
  assert.deepEqual(orphans(db).map((x) => x.id), ['not-opened']);
  db.close();
});

test('seat: 的 scope_id 带项目前缀时也要能对上 —— 拿整串比会把真席位报成无主', () => {
  const db = openIndex(':memory:');
  // 真库里就是这样：b_seats.seat_id = 'art-p1'，而记忆的 scope_id = 'repos/art-p1'
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  const mk = (title, scope) => write(db, {
    kind: 'fact', title, scope, sourceType: 'verified', evidence: '核对过',
    supports: [], ifWrong: '行为会不同',
  });

  mk('挂在真席位上的记忆', 'seat:repos/art-p1');
  mk('挂在真席位上的另一条', 'seat:repos/art-p1');
  mk('挂在野席位上的记忆', 'seat:repos/ghost');

  // 写路径：带前缀的真席位不许被当成无主
  assert.deepEqual(orphans(db).map((x) => x.id), ['repos/ghost'],
    '真席位 repos/art-p1 被判成无主了 —— 这是 2026-12-01 看板里报出来的那个假警报');

  // 重算路径：同一答案
  rebuildOrphans(db);
  assert.deepEqual(orphans(db).map((x) => x.id), ['repos/ghost'], '重算与增量必须一致');
  db.close();
});

test('seatIdOf：剥掉项目前缀，没有前缀就原样', () => {
  assert.equal(seatIdOf('repos/art-p1'), 'art-p1');
  assert.equal(seatIdOf('art-p1'), 'art-p1');
  assert.equal(seatIdOf(''), '');
  assert.equal(seatIdOf('a/b/c'), 'b/c');
});
