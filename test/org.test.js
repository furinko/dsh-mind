import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { indexPosts } from '../src/posts.js';
import { openIndex, parseScope, rebuildOrphans, scopeKey, SCHEMA_VERSION, orphans, truncate } from '../src/db.js';
import { memoryHealth } from '../src/health.js';
import { write, setState } from '../src/memory.js';
import { openSeat, archiveSeat, setSkillRefs, seatStatus, renderSeats, sessionBlock,
  markAllSkillRefsStale, refreshSkillRefs, noteSkillsSeen, SEAT_STATE_RANK, stateOf } from '../src/org.js';

const fresh = () => openIndex(':memory:');
const add = (db, over) => write(db, {
  kind: 'fact', sourceType: 'observed', evidence: '核对过', supports: [],
  ifWrong: '这条若是错的，行为会不同', ...over,
});

test('parseScope / scopeKey：字符串只是入口写法，落库只有两列', () => {
  assert.deepEqual(parseScope('org'), { kind: 'org', id: '' });
  assert.deepEqual(parseScope(undefined), { kind: 'org', id: '' });
  assert.deepEqual(parseScope('project:gameX'), { kind: 'project', id: 'gameX' });
  assert.deepEqual(parseScope('seat:gameX/art'), { kind: 'seat', id: 'gameX/art' });
  assert.deepEqual(parseScope('member:gameX/art'), { kind: 'seat', id: 'gameX/art' }, '旧名按席位处理');

  assert.equal(scopeKey('org', ''), 'org');
  assert.equal(scopeKey('project', 'gameX'), 'project:gameX');
  assert.equal(scopeKey('seat', 'gameX/art'), 'seat:gameX/art');

  // 未知形态必须响亮失败：按 org 兜底等于静默放宽可见性
  assert.throws(() => parseScope('group:x'), /未知 scope 形态/);
  assert.throws(() => parseScope('project:'), /缺少 id/);
});

test('写入两种 scope：org / project 各自落到正确两列', () => {
  const db = fresh();
  const a = add(db, { title: '全局约定：提交前跑测试' });
  const b = add(db, { title: '项目约定：gameX 用 pnpm', scope: 'project:gameX' });

  const rowA = db.prepare('SELECT scope_kind, scope_id FROM b_items WHERE id = ?').get(a.id);
  assert.deepEqual({ ...rowA }, { scope_kind: 'org', scope_id: '' });
  const rowB = db.prepare('SELECT scope_kind, scope_id FROM b_items WHERE id = ?').get(b.id);
  assert.deepEqual({ ...rowB }, { scope_kind: 'project', scope_id: 'gameX' });

  // 旧列必须已经不存在——两套编码并存是这个 bug 的复发形态
  const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
  assert.ok(!cols.includes('scope'), 'b_items 不该再有 scope 列');
  db.close();
});

/**
 * 迁移用例的收尾保全：**先关库再删目录**，且删不掉不许覆盖原始断言失败。
 * Windows 上没关的 sqlite 文件锁会让 rmSync 抛 EPERM——原来的写法在断言失败时
 * 恰好跳过 db.close()，于是人看到的是 EPERM 而不是真正的错，还在 %TEMP% 漏一个目录。
 */
function safeClose(db) { try { db?.close(); } catch { /* 已关或未打开 */ } }

function bestEffortRm(dir, label) {
  try { rmSync(dir, { recursive: true, force: true }); }
  catch (e) { console.warn(`[cleanup] 删不掉 ${label} 临时目录：${e?.code ?? e}`); }
}

test('v2 → v3 就地迁移：org 与 project 两种 scope 拆对，且不丢行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig-'));
  const file = join(dir, 'idx.db');
  let db;
  try {
    // 造一个 v2 形态的库（只有 scope 单列 + user_version = 2）
    const v2 = new DatabaseSync(file);
    v2.exec(`
      CREATE TABLE b_items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        search_text TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL,
        source_type TEXT NOT NULL, trust TEXT NOT NULL, evidence TEXT NOT NULL, source_ref TEXT,
        state TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
        supports TEXT NOT NULL DEFAULT '[]', derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT,
        precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
        hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX b_items_scope ON b_items(scope, state);
      INSERT INTO b_items(id, kind, title, body, search_text, owner, scope, source_type, trust,
        evidence, state, created_at, updated_at)
      VALUES ('i_o1','fact','全局条目','全局条目','全 局 条 目','lead','org','observed','B','核对过','active',1,1),
             ('i_p1','fact','项目条目','项目条目','项 目 条 目','lead','project:gameX','observed','B','核对过','active',2,2),
             ('i_m1','fact','席位条目','席位条目','席 位 条 目','lead','member:gameX/art','observed','B','核对过','active',3,3);
      PRAGMA user_version = 2;
    `);
    v2.close();

    db = openIndex(file);                                // 触发迁移
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 3, '迁移不许丢行');

    const rows = Object.fromEntries(db.prepare('SELECT id, scope_kind, scope_id FROM b_items').all()
      .map((r) => [r.id, `${r.scope_kind}|${r.scope_id}`]));
    assert.deepEqual(rows, {
      i_o1: 'org|',
      i_p1: 'project|gameX',
      i_m1: 'seat|gameX/art',
    });

    // 两张组织表也要补上
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    assert.ok(tables.includes('b_seats') && tables.includes('b_skill_refs'), '迁移要补建组织表');
  } finally {
    safeClose(db);
    bestEffortRm(dir, 'mind-mig-');
  }
});

test('v2 → v3 就地迁移：无法解析的 scope 归 org 但必须留痕', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig2-'));
  const file = join(dir, 'idx.db');
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  let db;
  try {
    const v2 = new DatabaseSync(file);
    v2.exec(`
      CREATE TABLE b_items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        search_text TEXT NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL,
        source_type TEXT NOT NULL, trust TEXT NOT NULL, evidence TEXT NOT NULL, source_ref TEXT,
        state TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
        supports TEXT NOT NULL DEFAULT '[]', derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT,
        precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
        hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO b_items(id, kind, title, body, search_text, owner, scope, source_type, trust,
        evidence, state, created_at, updated_at)
      VALUES ('i_bad','fact','坏 scope 条目','坏','坏','lead','group:mystery','observed','B','核对过','active',1,1);
      PRAGMA user_version = 2;
    `);
    v2.close();

    db = openIndex(file);
    const row = db.prepare("SELECT scope_kind, scope_id FROM b_items WHERE id='i_bad'").get();
    assert.deepEqual({ ...row }, { scope_kind: 'org', scope_id: '' }, '无法解析时按 org 兜底');
    assert.equal(warns.length, 1, '必须 warn，不能静默归 org');
    assert.match(warns[0], /1 条 scope 无法解析/);
    assert.match(warns[0], /group:mystery/, '警告要能定位到具体值');
  } finally {
    safeClose(db);
    console.warn = origWarn;
    bestEffortRm(dir, 'mind-mig2-');
  }
});

test('b_seats：按 project 查、按 post 查都走索引', () => {
  const db = fresh();
  openSeat(db, { seat_id: 'gameX/art', post_id: 'post-art', project_id: 'gameX' });
  openSeat(db, { seat_id: 'gameX/prog', post_id: 'post-prog', project_id: 'gameX' });
  openSeat(db, { seat_id: 'gameY/art', post_id: 'post-art', project_id: 'gameY' });

  const planOf = (sql, ...a) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...a).map((r) => r.detail).join(' | ');
  const byProject = planOf("SELECT seat_id FROM b_seats WHERE project_id = ? AND state = 'active'", 'gameX');
  const byPost = planOf("SELECT seat_id FROM b_seats WHERE post_id = ? AND state = 'active'", 'post-art');

  assert.match(byProject, /b_seats_project/, `按项目查应走 b_seats_project，实际: ${byProject}`);
  assert.match(byPost, /b_seats_post/, `按岗位查应走 b_seats_post，实际: ${byPost}`);

  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_seats WHERE project_id='gameX'").get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_seats WHERE post_id='post-art'").get().n, 2,
    '同一个岗位可以出现在两个项目上（一个岗位两个席位）');
  db.close();
});

test('席位拒绝装配时，目录层必须出现「不可用」行', () => {
  const db = fresh();
  add(db, { title: '全局约定：提交前跑测试' });
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  openSeat(db, { seat_id: 'prog', post_id: 'post-prog', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'draw', resolved: true }]);
  setSkillRefs(db, 'prog', [{ name: 'build-pipeline', resolved: false }]);

  const block = sessionBlock(db, new Set(['post-art', 'post-prog']));
  assert.match(block, /## 组织席位/);
  assert.match(block, /gameX\/art\s+✅ 就绪/);
  assert.match(block, /gameX\/prog\s+⚠️ 不可用：缺少技能 `build-pipeline`/,
    '缺技能必须留痕，否则只是把静默降级换成了静默消失');
  assert.match(block, /## 记忆存量/, '记忆存量段仍在');

  const status = seatStatus(db, new Set(['post-art', 'post-prog']));
  assert.deepEqual(status.map((s) => ({ id: s.seatId, ready: s.ready })), [
    { id: 'art', ready: true },
    { id: 'prog', ready: false },
  ]);
  db.close();
});

test('岗位不存在 → 该席位也不可用；不给 knownPosts 时退回「未校验」', () => {
  const db = fresh();
  openSeat(db, { seat_id: 'ghost', post_id: 'post-missing', project_id: 'gameX' });

  const strict = seatStatus(db, { knownPosts: new Set(['post-art']) });
  assert.equal(strict[0].state, 'blocked');
  assert.match(strict[0].reasons.join(), /岗位 `post-missing` 不存在/);

  const loose = seatStatus(db);
  assert.equal(loose[0].postChecked, false, '身份层没接上要如实标出来');
  assert.equal(loose[0].state, 'unverified', '没有 skills 服务时既不算就绪，也不算坏');
  db.close();
});

test('归档的席位不出现在目录层；空席位返回空串', () => {
  const db = fresh();
  assert.equal(renderSeats(seatStatus(db)), '');
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  assert.equal(archiveSeat(db, 'art').ok, true);
  assert.deepEqual(seatStatus(db), [], '归档席位不该再进装配');
  // 规格变了：未绑定时目录层**仍然有**「## 我的席位」这一行，但它说的是"本会话未绑定席位"——
  // 也就是"我的"这个词不再被用来指别人（旧断言 `!includes('我的席位')` 已不适用）。
  const block = sessionBlock(db);
  assert.match(block, /本会话未绑定席位/, '没绑定就明说未绑定');
  assert.equal(block.includes('gameX/art'), false, '归档席位不许出现在目录层，更不许被当成"我的"');
  db.close();
});

test('openSeat 幂等；缺 post_id / project_id 直接抛错', () => {
  const db = fresh();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX', roles: ['artist'] });
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX', roles: ['artist', 'reviewer'] });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, 1);
  assert.deepEqual(JSON.parse(db.prepare("SELECT roles FROM b_seats WHERE seat_id='art'").get().roles),
    ['artist', 'reviewer']);

  assert.throws(() => openSeat(db, { seat_id: 'x', project_id: 'gameX' }), /缺 post_id/);
  assert.throws(() => openSeat(db, { seat_id: 'y', post_id: 'post-y' }), /缺 project_id/);
  db.close();
});

test('skills/change 后：checked_at 归零、目录层显示「?」不显示「✅」', () => {
  const db = fresh();
  noteSkillsSeen(db);                 // 宿主有 skills 服务
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'draw', resolved: true }]);
  assert.match(renderSeats(seatStatus(db)), /✅ 就绪/, '刚校验过时是就绪');

  const r = markAllSkillRefsStale(db);
  assert.equal(r.stale, 1);
  assert.equal(db.prepare('SELECT checked_at FROM b_skill_refs').get().checked_at, 0, '置 0，不是删行');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_skill_refs').get().n, 1, '行必须留着');

  const block = renderSeats(seatStatus(db));
  assert.match(block, /\?  技能待复验（1 条）/, '陈旧必须可见');
  assert.ok(!block.includes('✅'), '不能把"校验过一次就不再有下文"伪装成就绪');
  db.close();
});

test('后台重解析：成功的恢复「✅」，失败的转「⚠️ 不可用」', async () => {
  const db = fresh();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'draw', resolved: true }, { name: 'gone', resolved: true }]);
  markAllSkillRefsStale(db);

  const skills = { get: async (n) => (n === 'draw' ? { name: 'draw' } : undefined) };
  const r = await refreshSkillRefs(db, skills);
  assert.deepEqual(r, { refreshed: 2, resolved: 1, unresolved: 1 });

  const block = renderSeats(seatStatus(db));
  assert.match(block, /⚠️ 不可用：缺少技能 `gone`/, '解析不到的技能必须转不可用');
  assert.ok(!block.includes('?'), '复验过就不再有问号');
  db.close();
});

test('宿主没有 skills 服务时是「—」：既不是就绪，也不是过期', async () => {
  const db = fresh();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'draw', resolved: true }]);
  markAllSkillRefsStale(db);          // 但从来没有 skills 服务标记

  const r = await refreshSkillRefs(db, undefined);
  assert.deepEqual(r, { refreshed: 0, resolved: 0, unresolved: 1 }, '没有服务就什么都不写');

  const block = renderSeats(seatStatus(db));
  assert.match(block, /—  技能未校验（宿主无 skills 服务）/, '「无从校验」必须与「校验过期」分开');
  assert.ok(!block.includes('✅'), '不能假装就绪');
  assert.ok(!block.includes('?'), '也不能冒充"过期"——那暗示曾经校验过');
  db.close();
});

test('后台重解析失败时计为 unresolved，不静默通过', async () => {
  const db = fresh();
  noteSkillsSeen(db);
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'draw', resolved: true }]);
  markAllSkillRefsStale(db);

  const throwing = { get: async () => { throw new Error('boom'); } };
  const r2 = await refreshSkillRefs(db, throwing);
  assert.equal(r2.unresolved, 1, '抛错按不存在处理，但不能静默通过');
  db.close();
});

test('装配期硬约束：seatStatus / sessionBlock 必须是同步的', () => {
  const db = fresh();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  const s = seatStatus(db);
  const b = sessionBlock(db, new Set(['post-art']));
  assert.ok(!(s instanceof Promise), '装配期不许返回 Promise');
  assert.ok(!(b instanceof Promise), '装配期不许返回 Promise');
  assert.equal(typeof b, 'string');
  db.close();
});

test('席位次序由 SEAT_STATE_RANK 表决定：六项两两比 15 对，改表即红（不再靠 if/else 的书写顺序）', () => {
  const order = ['post-missing', 'post-unparsable', 'unverified', 'skill-missing', 'pending', 'ready'];
  assert.deepEqual(Object.keys(SEAT_STATE_RANK), order, '表的键就是这些 code（书写顺序即声明）');
  const pairs = order.flatMap((a, i) => order.slice(i + 1).map((b) => [a, b]));
  assert.equal(pairs.length, 15, '六项两两比 = 15 对');
  for (const [win, lose] of pairs) {
    assert.ok(SEAT_STATE_RANK[win] < SEAT_STATE_RANK[lose],
      `${win} 必须压过 ${lose}（rank ${SEAT_STATE_RANK[win]} vs ${SEAT_STATE_RANK[lose]}）`);
  }
});

test('卡片解析失败 + 没有 skills 服务 → blocked（已知的坏不许藏进「无从校验」）', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-bad','invalid','缺 id','[]',1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  openSeat(db, { seat_id: 'x', post_id: 'post-bad', project_id: 'p' });
  const s = seatStatus(db).find((it) => it.seatId === 'x');
  assert.equal(s.state, 'blocked', 'post-unparsable(rank 1) 必须压过 unverified(rank 2)：判它不需要 skills 服务');
  assert.match(s.reasons.join(), /岗位卡解析失败/);
  db.close();
});

test('post-unparsable 取得到：坏卡经 indexPosts 真的落进 b_posts（不是靠夹具手插行）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-unp-'));
  const db = openIndex(join(dir, 'idx.db'));
  try {
    writeFileSync(join(dir, 'post-broken.md'), '这不是一张卡\n', 'utf8');   // 文件名叫 post-broken，内容不是卡
    openSeat(db, { seat_id: 'art', post_id: 'post-broken', project_id: 'gameX' });
    await indexPosts(db, { dir });
    const row = db.prepare("SELECT status, reason FROM b_posts WHERE post_id = 'post-broken'").get();
    assert.equal(row?.status, 'invalid', '坏卡必须落一行 status=invalid——否则 post-unparsable 这一档永远取不到');
    const s = seatStatus(db).find((it) => it.seatId === 'art');
    assert.equal(s.state, 'blocked');
    assert.match(s.reasons.join(), /岗位卡解析失败/, '处置是"去修这张卡"');
    assert.ok(!/不存在/.test(s.reasons.join()), '不许退化成 post-missing——那是"去建一张新的"，而旧坏卡还在');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('可达性：六个 code 每一个都能被真实输入造出来（集合相等，不是包含）', () => {
  const db = fresh();
  // 岗位卡投影：一张好卡、一张读不出的卡
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-ok','ok',NULL,'[]',1)").run();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-bad','invalid','缺 front matter','[]',1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();

  openSeat(db, { seat_id: 's-ready', post_id: 'post-ok', project_id: 'p' });
  setSkillRefs(db, 's-ready', [{ name: 'draw', resolved: 1 }]);
  openSeat(db, { seat_id: 's-pending', post_id: 'post-ok', project_id: 'p' });
  setSkillRefs(db, 's-pending', [{ name: 'draw', resolved: 1 }]);
  db.prepare("UPDATE b_skill_refs SET checked_at = 0 WHERE seat_id = 's-pending'").run();
  openSeat(db, { seat_id: 's-skill', post_id: 'post-ok', project_id: 'p' });
  setSkillRefs(db, 's-skill', [{ name: 'gone', resolved: 0 }]);
  // 引用表是投影，必须同步准备真实声明；不能把附加的陈旧行当作有效挂载。
  db.exec(`INSERT INTO b_seat_skill_overrides(seat_id,name,mounted,updated_at) VALUES
    ('s-ready','draw',1,1), ('s-pending','draw',1,1), ('s-skill','gone',1,1)`);
  openSeat(db, { seat_id: 's-post', post_id: 'post-ghost', project_id: 'p' });
  openSeat(db, { seat_id: 's-bad', post_id: 'post-bad', project_id: 'p' });

  const codes = new Set();
  for (const s of seatStatus(db, { hasSkills: true })) {
    if (s.state === 'blocked') for (const c of s.reasonCodes) codes.add(c); else codes.add(s.state);
  }
  // unverified 要"没有校验能力"，那是**调用级**事实（opts.hasSkills / skillsSeen），一次查询造不出来——第二个库补上
  const db2 = fresh();
  openSeat(db2, { seat_id: 'u', post_id: 'whatever', project_id: 'p' });
  for (const s of seatStatus(db2)) {
    if (s.state === 'blocked') for (const c of s.reasonCodes) codes.add(c); else codes.add(s.state);
  }

  assert.deepEqual([...codes].sort(), Object.keys(SEAT_STATE_RANK).sort(),
    `有档取不到，或多出没登记的 code：造出的是 [${[...codes].sort().join(', ')}]`);
  db.close(); db2.close();
});

test('派生不变量：reasonCodes ↔ reasons ↔ state 三条都成立（state 可重算）', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-ok','ok',NULL,'[]',1)").run();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-bad','invalid','缺 front matter','[]',1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 's-ready', post_id: 'post-ok', project_id: 'p' });
  setSkillRefs(db, 's-ready', [{ name: 'draw', resolved: 1 }]);
  openSeat(db, { seat_id: 's-skill', post_id: 'post-ok', project_id: 'p' });
  setSkillRefs(db, 's-skill', [{ name: 'gone', resolved: 0 }]);
  openSeat(db, { seat_id: 's-bad', post_id: 'post-bad', project_id: 'p' });

  for (const s of seatStatus(db, { hasSkills: true })) {
    assert.equal(s.reasonCodes.length, s.reasons.length, `${s.seatId}: reasonCodes 与 reasons 必须一一对应`);
    for (const c of s.reasonCodes) assert.ok(c in SEAT_STATE_RANK, `${s.seatId}: ${c} 没登记进表`);
    const observable = s.state === 'blocked' ? s.reasonCodes : [s.state, ...s.reasonCodes];
    assert.equal(stateOf(observable), s.state, `${s.seatId}: state 必须能从 code 重算出来`);
  }
  db.close();
});

test('未登记的 code 会响亮失败，而不是 NaN 静默排序', () => {
  assert.ok(Number.isNaN(SEAT_STATE_RANK['post-deleted'] - SEAT_STATE_RANK.ready),
    '这正是要防的：未登记 → undefined - number → NaN → sort 位置不确定且不报错');
  assert.throws(() => stateOf(['post-deleted']), /未登记的席位状态 code：post-deleted/);
  assert.throws(() => stateOf(['ready', 'post-deleted']), /未登记/);
});

test('新席位未重扫：卡声明了技能、引用表空 → ? 待复验（不是 ✅，也不是 ⚠️ 缺技能）', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-art','ok',NULL,?,1)")
    .run(JSON.stringify(['art-pipeline']));
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });

  const s = seatStatus(db, { hasSkills: true }).find((x) => x.seatId === 'art');
  assert.equal(s.state, 'pending', '没查过 ≠ 没有：不许落 ready（假绿），也不许落 blocked（假红）');
  assert.equal(s.pending, 1, '待复验条数 = 卡声明 1 - 引用 0');
  assert.doesNotMatch(s.reasons.join(), /缺少技能/, '不许把"没查"说成"没有"');
  db.close();
});

test('卡声明 0 条技能 → 允许就绪（不许永远 ?）', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-bare','ok',NULL,'[]',1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 'bare', post_id: 'post-bare', project_id: 'gameX' });
  const s = seatStatus(db, { hasSkills: true }).find((x) => x.seatId === 'bare');
  assert.equal(s.state, 'ready', '无可验 ≠ 没验过——空声明卡不许永远挂着 ?');
  db.close();
});

test('indexPosts 跑过（resolved=1 且 checked_at≠0）→ 就绪', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-art','ok',NULL,?,1)")
    .run(JSON.stringify(['art-pipeline']));
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'art-pipeline', resolved: true }]);      // checked_at = now
  const s = seatStatus(db, { hasSkills: true }).find((x) => x.seatId === 'art');
  assert.equal(s.state, 'ready', '声明 1 条 = 引用 1 行且已校验 → 该就绪了');
  db.close();
});

test('能力消失后不再冒充：hasSkills=false 压过 skills.seen=1', () => {
  const db = fresh();
  noteSkillsSeen(db);                                         // 曾经见过 skills 服务
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-art','ok',NULL,?,1)")
    .run(JSON.stringify(['art-pipeline']));
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 'art', post_id: 'post-art', project_id: 'gameX' });
  setSkillRefs(db, 'art', [{ name: 'art-pipeline', resolved: true }]);

  const now = seatStatus(db, { hasSkills: false }).find((x) => x.seatId === 'art');
  assert.equal(now.state, 'unverified', '当前探测说没有能力 → 不许拿"曾经"顶成能校验');
  assert.match(now.unverifiedReason ?? '', /无 skills 服务/);
  // 反例：不传 opts（没探过）→ 仍走「历史」语义
  assert.equal(seatStatus(db).find((x) => x.seatId === 'art').state, 'ready', 'opts 缺省时保留"没探过就用历史"');
  db.close();
});

test('skills 字段坏了（读不出来）→ ? 待复验，绝不是 ✅（读不到 ≠ 没有）', () => {
  const db = fresh();
  db.prepare("INSERT INTO b_posts(post_id, status, reason, skills, scanned_at) VALUES('post-bad-json','ok',NULL,?,1)")
    .run('{"not":"an array"');                                   // 坏 JSON / 非数组
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1, 1)").run();
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1)").run();
  openSeat(db, { seat_id: 'art', post_id: 'post-bad-json', project_id: 'gameX' });
  const s = seatStatus(db, { hasSkills: true }).find((x) => x.seatId === 'art');
  assert.equal(s.state, 'pending', '解析失败必须 fail closed：请求的语义是"我们不知道"，不是"没有问题"');
  const text = renderSeats(seatStatus(db, { hasSkills: true }));
  assert.match(text, /待复验/, '要落待复验');
  assert.doesNotMatch(text, /Infinity|NaN/, '内部值不许进文案');
  assert.match(text, /技能声明读不出来/, '说不出来就说读不出来');
  db.close();
});

test('渲染侧兜底：待复验条数不是有限数时，文案说「读不出来」而不是把内部值拼进句子', () => {
  const text = renderSeats([
    { seatId: 'art', project: 'gameX', state: 'pending', pending: Infinity, skillsUnreadable: false, reasons: [], reasonCodes: [], postChecked: true },
    { seatId: 'ops', project: 'gameX', state: 'blocked', pending: NaN, skillsUnreadable: false, reasons: ['缺少技能 `x`'], reasonCodes: ['skill-missing'], postChecked: true },
  ]);
  assert.doesNotMatch(text, /Infinity|NaN/, '状态码/哨兵值一律不许进文案');
  assert.match(text, /技能声明读不出来/);
  assert.match(text, /gameX\/ops\s+⚠️ 不可用：缺少技能 `x`；技能待复验（技能声明读不出来）/);
});

test('技能引用只有一处写入实现：只许 org.setSkillRefs 写 b_skill_refs', () => {
  const dir = new URL('../src/', import.meta.url);
  const hits = readdirSync(dir).filter((f) => f.endsWith('.js')
    && /INSERT INTO b_skill_refs/.test(readFileSync(new URL(f, dir), 'utf8')));
  assert.deepEqual(hits, ['org.js'], `b_skill_refs 只该由 setSkillRefs 写，实际写者：${hits.join(', ')}`);
});

test('席位的分类只认 code：源码里没有一处拿文案做判断', () => {
  const src = readFileSync(new URL('../src/org.js', import.meta.url), 'utf8');
  assert.ok(!/startsWith\(\s*['"]岗位/.test(src), '不许用文案前缀分类');
  assert.ok(!/r\.startsWith/.test(src), 'reason 上不该有任何字符串判断');
});

test('四态重叠时的优先级：岗位缺失 > 无 skills 服务 > 缺技能 > 待复验 > 就绪', () => {
  const db = fresh();
  const pick = (items, id) => items.find((x) => x.seatId === id);

  // 岗位不在已知集 + 无 skills 服务：两者同时命中
  openSeat(db, { seat_id: 'a', post_id: 'post-ghost', project_id: 'gameX' });
  setSkillRefs(db, 'a', [{ name: 'draw', resolved: 1 }]);
  const s1 = pick(seatStatus(db, { knownPosts: new Set(['post-art']) }), 'a');
  assert.equal(s1.state, 'blocked',
    '岗位不存在与 skills 服务无关，必须先判——否则确定缺陷会被"— 不知道"吞掉');
  assert.match(s1.reasons.join(), /岗位 `post-ghost` 不存在/);

  // 有 skills 服务：一条已确认缺失、另一条待复验，同时命中 ⚠️ 与 ?
  noteSkillsSeen(db);
  openSeat(db, { seat_id: 'b', post_id: 'post-b', project_id: 'gameX' });
  setSkillRefs(db, 'b', [{ name: 'gone', resolved: 0 }, { name: 'stale', resolved: 0 }]);
  db.prepare("UPDATE b_skill_refs SET checked_at = 0 WHERE seat_id = 'b' AND name = 'stale'").run();
  const s2 = pick(seatStatus(db, { knownPosts: new Set(['post-ghost', 'post-b']) }), 'b');
  assert.equal(s2.state, 'blocked', '⚠️ 压过 ?：知道坏了强于不知道新旧');
  assert.equal(s2.pending, 1);
  assert.doesNotMatch(s2.reasons.join(), /stale/, '过期的负结论不继续冒充缺失');

  // 只有"曾校验通过且已失效"才是 ?
  openSeat(db, { seat_id: 'c', post_id: 'post-c', project_id: 'gameX' });
  setSkillRefs(db, 'c', [{ name: 'draw', resolved: 1 }]);
  markAllSkillRefsStale(db);
  const s3 = pick(seatStatus(db, { knownPosts: new Set(['post-ghost', 'post-b', 'post-c']) }), 'c');
  assert.equal(s3.state, 'pending');
  assert.equal(s3.pending, 1);
  db.close();
});

test('v3 → v4 就地迁移：补 if_wrong 列，旧行留 NULL，不丢行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig4-'));
  const file = join(dir, 'idx.db');
  let db;
  try {
    const v3 = new DatabaseSync(file);
    v3.exec(`
      CREATE TABLE b_items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        search_text TEXT NOT NULL, owner TEXT NOT NULL, scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, trust TEXT NOT NULL,
        evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
        derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT,
        precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
        hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
        source_type, trust, evidence, state, created_at, updated_at)
      VALUES ('i_old','fact','v3 时代的条目','x','x','lead','org','','observed','B','核对过','active',1,1);
      PRAGMA user_version = 3;
    `);
    v3.close();

    db = openIndex(file);
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION,
      'v3 库要一路迁到当前版本（3 → 4 → 5）');
    const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
    assert.ok(cols.includes('if_wrong'), 'v3 → v4 必须补上 if_wrong');
    const row = db.prepare("SELECT if_wrong FROM b_items WHERE id='i_old'").get();
    assert.equal(row.if_wrong, null, '旧行不编造反事实，留 NULL');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1, '不丢行');
  } finally {
    safeClose(db);
    bestEffortRm(dir, 'mind-mig4-');
  }
});

test('v6 → v7：b_vocab 拆两列并从 b_items 重算，逐 scope 计数不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig7-'));
  const file = join(dir, 'idx.db');
  let db;
  try {
    const v6 = new DatabaseSync(file);
    v6.exec(`
      CREATE TABLE b_items (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
        search_text TEXT NOT NULL, owner TEXT NOT NULL, scope_kind TEXT NOT NULL,
        scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, trust TEXT NOT NULL,
        evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
        derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT, if_wrong TEXT,
        precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
        hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE b_vocab (scope TEXT NOT NULL, dim TEXT NOT NULL, value TEXT NOT NULL,
        cnt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (scope, dim, value));
      INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
        source_type, trust, evidence, state, created_at, updated_at)
      VALUES ('i1','lesson','a','x','x','lead','post','art-lead','verified','A','e','active',1,1),
             ('i2','lesson','b','x','x','lead','post','art-lead','verified','A','e','retired',1,1),
             ('i3','method','c','x','x','lead','project','gameX','verified','A','e','active',1,1);
      INSERT INTO b_vocab(scope, dim, value, cnt) VALUES
        ('post:art-lead','type','lesson',2), ('project:gameX','type','method',1);
      PRAGMA user_version = 6;
    `);
    v6.close();

    db = openIndex(file);
    const cols = db.prepare('PRAGMA table_info(b_vocab)').all().map((r) => r.name);
    assert.ok(cols.includes('scope_kind') && cols.includes('scope_id'), 'v7 必须拆两列');
    assert.ok(!cols.includes('scope'), '旧单列必须消失');

    const rows = db.prepare("SELECT scope_kind, scope_id, value, cnt FROM b_vocab ORDER BY value").all();
    assert.deepEqual(rows.map((r) => [r.scope_kind, r.scope_id, r.value, r.cnt]), [
      ['post', 'art-lead', 'lesson', 2],       // 含 retired，行数与迁移前一致
      ['project', 'gameX', 'method', 1],
    ]);
  } finally {
    safeClose(db);
    bestEffortRm(dir, 'mind-mig7-');
  }
});

test('无主 scope：写进去照样成功，但目录层「## 待处理」必须自己露出来', async () => {
  const db = fresh();
  // 前提：必须先"扫过一次" —— 未扫过时 b_posts 不可信，不该报 orphan（见下一条）
  const empty = mkdtempSync(join(tmpdir(), 'mind-empty-'));
  try {
    await indexPosts(db, { dir: empty, skills: { get: async () => undefined } });

    const w = write(db, {
      kind: 'lesson', title: '挂在未登记岗位上的经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '我就不会按这条办事',
      scope: 'post:art-laed',        // 拼错一个字母
    });
    assert.equal(w.ok, true, '不拒写：b_posts 是扫目录出来的派生数据');

    const block = sessionBlock(db, { knownPosts: new Set() });
    assert.match(block, /## 待处理/, '非空时必须有这一段');
    assert.match(block, /⚠️ 1 条经验挂在未登记的岗位上（岗位卡 art-laed）/);
    assert.deepEqual(orphans(db), [{ kind: 'post', id: 'art-laed', n: 1 }]);
  } finally {
    rmSync(empty, { recursive: true, force: true });
    db.close();
  }
});

test('## 待处理：待验收与无主岗位**各自独立成行**（处置动作不同，合并就是错）', async () => {
  const db = fresh();
  const empty = mkdtempSync(join(tmpdir(), 'mind-empty2-'));
  try {
    await indexPosts(db, { dir: empty, skills: { get: async () => undefined } });
    write(db, {
      kind: 'lesson', title: '挂在未登记岗位上的经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '我就不会按这条办事', scope: 'post:art-laed',
    });
    // 一条已交卷待验收（直接插行：`intent submit` 走的是工具面，这里只验渲染）
    db.prepare(`INSERT INTO b_intents(id, title, criteria, state, created_at) VALUES ('t-9','待验收的活','判据','submitted',1)`).run();

    const block = sessionBlock(db, { knownPosts: new Set() });
    assert.match(block, /⏳ 1 条已交卷待验收（t-9）/, '待验收要自己一行');
    assert.match(block, /⚠️ 1 条经验挂在未登记的岗位上（岗位卡 art-laed）/, 'orphan 要自己一行');
    const lines = block.split('\n').filter((l) => l.startsWith('⏳') || l.startsWith('⚠️'));
    assert.equal(lines.length, 2, '两行必须分开——一个去验收、一个去补岗位卡');
  } finally {
    rmSync(empty, { recursive: true, force: true });
    db.close();
  }
});

test('无主 scope：同一岗位写 3 条显示 3（不是 3 行）；扫到卡后重算消失', async () => {
  const db = fresh();
  const dir = mkdtempSync(join(tmpdir(), 'mind-orphan-'));
  try {
    await indexPosts(db, { dir, skills: { get: async () => undefined } });   // 先扫一次（空目录）

    for (let i = 1; i <= 3; i++) {
      write(db, {
        kind: 'lesson', title: `未登记岗位的第 ${i} 条经验`, sourceType: 'verified',
        evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:ghost',
      });
    }
    const block = sessionBlock(db);
    assert.equal((block.match(/## 待处理/g) ?? []).length, 1, '只渲染一段，不是三条');
    assert.match(block, /⚠️ 3 条经验挂在未登记的岗位上（岗位卡 ghost）/);

    // 建卡并重扫 → 权威重算，该行消失
    writeFileSync(join(dir, 'ghost.md'), [
      '---', 'id: ghost', 'name: ghost', 'version: 1', '---', '',
      '# ghost', '', '## 身份核心', '', '我是 ghost。', '',
      '## 规则', '', '- 提交前跑测试。', '',
      '## 技能', '', '```yaml', 'skills:', '```', '',
    ].join('\n'), 'utf8');

    // 再放一条**真 orphan**（没有任何卡），并故意让"累加值"与"真实条数"不一致：
    // 写 2 条再删掉 1 条 b_items → 累加值仍是 2，真实只有 1。重扫后应以真实为准。
    for (let i = 1; i <= 2; i++) {
      write(db, {
        kind: 'lesson', title: `仍然无主的第 ${i} 条`, sourceType: 'verified',
        evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:still-unknown',
      });
    }
    db.prepare("DELETE FROM b_items WHERE title = '仍然无主的第 2 条'").run();
    assert.deepEqual(orphans(db).find((o) => o.id === 'still-unknown'), { kind: 'post', id: 'still-unknown', n: 2 },
      '重算之前是累加值 2（近似，允许）');

    await indexPosts(db, { dir, skills: { get: async () => undefined } });
    assert.equal(orphans(db).find((o) => o.id === 'ghost'), undefined, '假 orphan 必须消失');
    assert.deepEqual(orphans(db).find((o) => o.id === 'still-unknown'), { kind: 'post', id: 'still-unknown', n: 1 },
      '真 orphan 保留，且条数按真实重算（1），不是累加值（2）');
    assert.ok(sessionBlock(db).includes('## 待处理'), '还有真 orphan → 这一段仍在');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }
});

test('扫描状态不可信时不发 orphan 告警：truncate 之后 / dir_missing 时', async () => {
  // ① 扫过一次、写了 orphan、然后 truncate —— 扫描标记与 orphan 计数一起被清
  const db = fresh();
  const dir = mkdtempSync(join(tmpdir(), 'mind-trunc-'));
  try {
    await indexPosts(db, { dir, skills: { get: async () => undefined } });
    write(db, {
      kind: 'lesson', title: 'truncate 之前的岗位经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:gone',
    });
    assert.match(sessionBlock(db), /## 待处理/);

    truncate(db);
    write(db, {
      kind: 'lesson', title: 'truncate 之后的岗位经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:gone',
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1, 'b_items 仍有那条 lesson');
    assert.ok(!sessionBlock(db).includes('## 待处理'),
      'truncate 清掉了扫描标记 → b_posts 不可信 → 不许报 orphan');
    // **光栅栏不算**：目录层与体检不再展示，但写侧还在往 b_orphan_scope 记账的话，
    // 下一个读到这张内部接口的人 / 报表会把"3 条挂在 art-p1"当真（真库就是这么攒出 3 条的）。
    assert.deepEqual(orphans(db), [], '扫描标记不在 → 内部接口也不许编出无主岗位');
    const h = memoryHealth(db);
    assert.equal(h.summary.orphans, 0, '体检同样不许把不可信投影算成异常');
    assert.notEqual(h.summary.status, 'attention', '没有别的异常时，不该因为不可信投影挂 attention');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    db.close();
  }

  // ② dir_missing：累加可以有，展示不许
  const db2 = fresh();
  const missing = join(tmpdir(), 'mind-no-such-posts-dir');
  try {
    await indexPosts(db2, { dir: missing, skills: { get: async () => undefined } });
    write(db2, {
      kind: 'lesson', title: '目录不存在时写的岗位经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:ghost2',
    });
    assert.deepEqual(orphans(db2), [], '目录不存在 → 岗位是否存在判不出，不许记账');
    assert.ok(!sessionBlock(db2).includes('## 待处理'), '目录层同样不显示（等真扫到再决定）');
  } finally {
    db2.close();
  }
});

test('扫描状态不可信时：重建也不许把 post: 经验判成无主；可信后才判（两份实现同一口径）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-orphan-rebuild-'));
  try {
    // 从未扫过：新库先写了几条岗位级经验，岗位目录还没扫
    const db = fresh();
    write(db, {
      kind: 'lesson', title: '还没扫过岗位目录时的经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:art-p1',
    });
    assert.deepEqual(orphans(db), [], '没扫过就不判');

    rebuildOrphans(db);
    assert.deepEqual(orphans(db), [], '重算与增量同判据：未扫过时一条都不许判无主');

    // 真扫过一次（空目录）→ 仍然是真无主，**不能**把"可信时的正常判定"一起挡掉
    await indexPosts(db, { dir, skills: { get: async () => undefined } });
    rebuildOrphans(db);
    const row = orphans(db).find((o) => o.id === 'art-p1');
    assert.ok(row, '扫过之后仍然是真无主 → 必须判出来');
    assert.equal(row.n, 1);
    assert.match(sessionBlock(db), /⚠️ 1 条经验挂在未登记的岗位上（岗位卡 art-p1）/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('## 待处理：无主岗位那一行写明补的是**岗位卡**，不是去建同名座席位', async () => {
  const db = fresh();
  const empty = mkdtempSync(join(tmpdir(), 'mind-empty-card-'));
  try {
    await indexPosts(db, { dir: empty, skills: { get: async () => undefined } });
    // 真库现场：art-p1 是 b_seats 里的**席位**，b_posts 里没有这张卡。
    // 只报 id 会被照着去建/改座席位，建了照样不消警。
    write(db, {
      kind: 'lesson', title: '挂在 art-p1 岗位上的经验', sourceType: 'verified',
      evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:art-p1',
    });
    assert.match(sessionBlock(db), /⚠️ 1 条经验挂在未登记的岗位上（岗位卡 art-p1）/,
      '要让人一眼知道该补哪张卡');
  } finally {
    rmSync(empty, { recursive: true, force: true });
    db.close();
  }
});

test('无主岗位只数 live：取代掉的历史行不许让序号停在旧值（真库 art-p1 就是这么卡住的）', async () => {
  const db = fresh();
  const empty = mkdtempSync(join(tmpdir(), 'mind-empty-live-'));
  try {
    await indexPosts(db, { dir: empty, skills: { get: async () => undefined } });
    for (let i = 1; i <= 3; i++) {
      write(db, {
        kind: 'lesson', title: `将被取代的第 ${i} 条`, sourceType: 'verified',
        evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'post:art-p1',
      });
    }
    assert.match(sessionBlock(db), /⚠️ 3 条经验挂在未登记的岗位上（岗位卡 art-p1）/, '三条 live 时照报');

    // 把三条都"改挂别处"：旧行 superseded、新行进席位 scope（模拟 rescope）
    const ids = db.prepare("SELECT id FROM b_items WHERE scope_id = 'art-p1' AND state = 'active' ORDER BY id").all().map((r) => r.id);
    for (const id of ids) {
      setState(db, id, 'superseded');
      write(db, {
        kind: 'lesson', title: `已改挂的第 ${id} 条`, sourceType: 'verified',
        evidence: '核对过', supports: [], ifWrong: '行为会不同', scope: 'seat:repos/art-p1',
      });
    }

    rebuildOrphans(db);
    assert.deepEqual(orphans(db), [], '死行不算无主——没有人需要去补一张卡给它们');
    assert.ok(!sessionBlock(db).includes('挂在未登记的岗位上'), '目录层也不再报');
    assert.equal(memoryHealth(db).summary.orphans, 0, '体检同理');
  } finally {
    rmSync(empty, { recursive: true, force: true });
    db.close();
  }
});

/** 造一个 v8 形态的库（b_seats 没有活指针两列、b_intents 还是旧 4 列）。 */
function makeV8(dir, { intents = [] } = {}) {
  const file = join(dir, 'idx.db');
  const v8 = new DatabaseSync(file);
  v8.exec(`
    CREATE TABLE b_items (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      search_text TEXT NOT NULL, owner TEXT NOT NULL, scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, trust TEXT NOT NULL,
      evidence TEXT NOT NULL, source_ref TEXT, state TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0, supports TEXT NOT NULL DEFAULT '[]',
      derived_from TEXT NOT NULL DEFAULT '[]', outcome TEXT, if_wrong TEXT,
      precondition TEXT, exception TEXT, steps TEXT, tool_version TEXT, tool_verify_at INTEGER,
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE b_seats (
      seat_id TEXT PRIMARY KEY, post_id TEXT NOT NULL, project_id TEXT NOT NULL,
      roles TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE b_intents (
      id TEXT PRIMARY KEY, goal TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open',
      project TEXT NOT NULL DEFAULT '', goal_ref TEXT
    );
  `);
  const ins = v8.prepare(`INSERT INTO b_items(id, kind, title, body, search_text, owner, scope_kind, scope_id,
    source_type, trust, evidence, state, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 1; i <= 30; i++) {
    ins.run(`i_${i}`, 'fact', `旧条目 ${i}`, 'x', 'x', 'lead', 'org', '', 'observed', 'B', '核对过', 'active', i, i);
  }
  v8.prepare("INSERT INTO b_seats(seat_id, post_id, project_id, created_at, updated_at) VALUES ('art-p1','art-lead','gameX',1,1)").run();
  const insIntent = v8.prepare('INSERT INTO b_intents(id, goal, state, project, goal_ref) VALUES (?,?,?,?,?)');
  for (const it of intents) insIntent.run(it.id, it.goal, it.state ?? 'open', it.project ?? '', it.goal_ref ?? null);
  v8.exec('PRAGMA user_version = 8');
  v8.close();
  return file;
}

test('v8 → v9：b_seats 加活指针两列、b_intents 按设计稿重建、旧 30 条记忆一条不丢', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig9-'));
  try {
    const file = makeV8(dir);
    const db = openIndex(file);                       // 触发迁移

    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION,
      'v8 库要一路迁到当前版本');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 30, '迁移不许丢行');

    const seatCols = db.prepare('PRAGMA table_info(b_seats)').all().map((r) => r.name);
    assert.ok(seatCols.includes('session_id') && seatCols.includes('bound_at'), 'v9 必须给 b_seats 加活指针两列');
    const seat = db.prepare("SELECT session_id, bound_at FROM b_seats WHERE seat_id = 'art-p1'").get();
    assert.equal(seat.session_id, null, '旧席位不编造绑定：留 NULL');
    assert.equal(seat.bound_at, null, '旧席位没有绑定时刻');

    const intentCols = db.prepare('PRAGMA table_info(b_intents)').all().map((r) => r.name);
    for (const c of ['title', 'criteria', 'seat_id', 'state', 'result', 'child_session_id',
      'last_error', 'submit_token', 'submit_auth', 'created_at', 'closed_at']) {
      assert.ok(intentCols.includes(c), `b_intents 缺列 ${c}`);
    }
    assert.ok(!intentCols.includes('goal') && !intentCols.includes('goal_ref'),
      '旧列必须消失——goal↔title / goal_ref↔result 两套名字正是这一轮在拆的东西');
    db.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 连接还开着 */ }
  }
});

test('v8 → v9 校准：b_intents 非空时必须抛错中止，且版本号不许涨', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mig9-guard-'));
  try {
    const file = makeV8(dir, { intents: [{ id: 't-1', goal: '旧目标', project: 'gameX' }] });
    assert.throws(() => openIndex(file), /b_intents 非空（1 行）/, '非空要中止，不许 DROP 别人的任务');

    // **中止也要放掉句柄**：openIndex 在 ensureSchema 抛错时若直接往上抛、没关连接，
    // Windows 上这把文件锁跟着进程走——调用方拿到的是一个删不掉、也重开不了的库。
    // 以前这条用例在 finally 里吞掉 EPERM、只在 %TEMP% 漏一个目录，没人看见。
    // 回归断言放在 unlock.test.js（独立进程里开一个坏库再删目录），这里保持原判据不变。
    const side = new DatabaseSync(file);
    try {
      assert.equal(Number(side.prepare('PRAGMA user_version').get().user_version), 8,
        '抛错那一级不许把版本号写上去——否则下次启动会跳过它');
      assert.equal(side.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 1, '迁移不许 DROP');
      assert.equal(side.prepare("SELECT goal FROM b_intents WHERE id = 't-1'").get().goal, '旧目标');
    } finally { side.close(); }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 兜底 */ }
  }
});
