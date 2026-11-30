import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { preflight, sig, verifyMigration } from '../scripts/preflight-migrate.mjs';
import { snapDb } from '../scripts/verify-shared.mjs';

// v3 库的形态：b_items 已是两列 scope，b_vocab 还是单列 scope（v7 才拆），b_evolve 记扫描状态
const V3_DDL = `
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
CREATE TABLE b_vocab (scope TEXT NOT NULL, dim TEXT NOT NULL, value TEXT NOT NULL,
  cnt INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (scope, dim, value));
CREATE TABLE b_posts (post_id TEXT PRIMARY KEY, status TEXT NOT NULL, reason TEXT,
  skills TEXT NOT NULL DEFAULT '[]', scanned_at INTEGER NOT NULL);
CREATE TABLE b_evolve (key TEXT PRIMARY KEY, value REAL NOT NULL, alpha REAL NOT NULL DEFAULT 1,
  beta REAL NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
PRAGMA user_version = 3;`;

// [id, title, kind, scope_kind, scope_id, tool_version]
const ITEMS = [
  ['i1', '结论要放前面', 'fact', 'org', '', null],
  ['i2', '美术资源放 assets', 'fact', 'project', 'gameX', null],
  ['i3', '用 draw 出图', 'tool', 'org', '', 'draw@2'],
];

/** b_vocab 的唯一口径（type=kind，tool 另加 tag=toolVersion）：既用于造 v3 源库，也用于“从丢过行的 b_items 重算”。 */
function vocabRows(items) {
  const m = new Map();
  const bump = (scopeKind, scopeId, dim, value) => {
    const k = [scopeKind, scopeId, dim, value].join('\u0001');
    m.set(k, (m.get(k) ?? 0) + 1);
  };
  for (const [, , kind, sk, si, tv] of items) {
    bump(sk, si, 'type', kind);
    if (kind === 'tool' && tv) bump(sk, si, 'tag', tv);
  }
  return [...m].map(([k, cnt]) => { const [scopeKind, scopeId, dim, value] = k.split('\u0001'); return { scopeKind, scopeId, dim, value, cnt }; });
}

/** 造 v3 库；返回 db 路径。items 为空时也能建（用来测空集）。 */
function makeV3(dir, items = ITEMS, { scanned = true } = {}) {
  const file = join(dir, 'mind-index.db');
  const db = new DatabaseSync(file);
  db.exec(V3_DDL);
  const ins = db.prepare(`INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
    source_type,trust,evidence,state,tool_version,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  items.forEach(([id, title, kind, sk, si, tv], i) => ins.run(id, kind, title, 'body', 'st', 'lead', sk, si, 'observed', 'B', 'em', 'active', tv, i + 1, i + 1));
  const vins = db.prepare('INSERT INTO b_vocab(scope, dim, value, cnt) VALUES(?,?,?,?)');
  for (const v of vocabRows(items)) vins.run(v.scopeKind === 'org' ? 'org' : `${v.scopeKind}:${v.scopeId}`, v.dim, v.value, v.cnt);
  db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.dir_missing', 0, 1000)").run();
  if (scanned) db.prepare("INSERT INTO b_evolve(key, value, updated_at) VALUES('posts.scanned', 1000, 1000)").run();
  db.close();
  return file;
}

const snapOf = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return snapDb(db); } finally { db.close(); } };

/** 一次干净的 v3 源库快照，供"只测核对函数"的用例使用（建一次，只读复用）。 */
let CACHED;
function srcSnap() {
  if (CACHED) return CACHED;
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-src-'));
  try { CACHED = snapOf(makeV3(dir)); } finally { rmSync(dir, { recursive: true, force: true }); }
  return CACHED;
}

const ctxOf = (over = {}) => ({ copyBefore: { version: 3, n: 3 }, copied: ['mind-index.db', 'mind-index.db-wal', 'mind-index.db-shm'],
  walBytes: 4096, copyWalBytes: 4096, postsDirExists: false, sigBefore: 'a', sigAfter: 'a', ...over });
const afterOf = (src, over = {}) => ({
  version: SCHEMA_VERSION, items: src.items.map((i) => ({ ...i })), vocab: src.vocab.map((r) => ({ ...r })),
  scanned: src.scanned, dirMissing: src.dirMissing, hasPosts: true, posts: 0, orphans: 0, ...over,
});
const check = (r, name) => r.checks.find((c) => c.name.includes(name));

test('#0 帧：源库 0 行 → 必须仍是「无法判定」（不许被这次改动也变成「不适用」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-empty-'));
  try {
    makeV3(dir, []);
    const r = preflight({ sourceDir: dir });
    assert.equal(r.status, 'checked');
    assert.equal(check(r.result, 'b_items 行数').state, 'unknown', '该判却缺依据（空集上比对无意义）——这一项要参与总结果');
    assert.equal(r.result.state, 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('生产入口：v3 临时库 → 全部通过，且源库一个字节没动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-ok-'));
  try {
    const file = makeV3(dir);
    const before = sig(file);
    const r = preflight({ sourceDir: dir });
    assert.equal(r.status, 'checked');
    assert.equal(r.result.state, 'pass', JSON.stringify(r.result.checks.filter((c) => c.state !== 'pass')));
    assert.equal(r.after.version, SCHEMA_VERSION);
    assert.equal(r.after.items.length, 3);
    assert.match(r.staged.dbPath, /mind-preflight-/, '实际打开的是临时副本，不是源库');
    assert.equal(sig(file), before, '源库的版本/行数/schema 形态必须与跑前一致（语义量，不是 mtime）');
    assert.equal(snapOf(file).version, 3, '源库仍是 v3——预检不许把真库迁了');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#2 帧：源库已是 v8 → 拒绝出报告（梯子不会真跑，全绿毫无意义）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-v8-'));
  try {
    openIndex(join(dir, 'mind-index.db')).close();
    const r = preflight({ sourceDir: dir });
    assert.equal(r.status, 'refused');
    assert.match(r.reason, /只覆盖/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#141 校准：fail 与 unknown 并存 → 总结果必须是 fail / exit 1（不是 2）', () => {
  const full = srcSnap();
  const src = { ...full, items: [], vocab: [] };                 // 源库 0 行 → 行数项 unknown
  const r = verifyMigration(src, afterOf(full), ctxOf({ copyBefore: { version: 3, n: 0 } }));
  assert.equal(check(r, 'b_items 行数').state, 'unknown');
  assert.equal(check(r, '多重集 hash').state, 'fail');           // 迁移后凭空多出行的样子
  assert.equal(r.state, 'fail', 'fail 压过 unknown——「无法判定」优先会把真缺陷藏进一个看似正常的退出码');
});

test('#134 校准：「不适用」不许把「无法判定」洗成绿（同一份报告里两态必须分开）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-mix-'));
  try {
    makeV3(dir, [], { scanned: false });                        // orphan 不适用；行数该判却缺依据
    const r = preflight({ sourceDir: dir });
    assert.equal(check(r.result, 'b_orphan_scope 为空').state, 'na');
    assert.equal(check(r.result, 'b_items 行数').state, 'unknown');
    assert.equal(r.result.state, 'unknown', '总结果取「无法判定」——「不适用」项不能把它洗成绿');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#2 帧：副本迁移前版本与源库不一致 → 基准被换掉，必须红', () => {  const src = srcSnap();
  const r = verifyMigration(src, afterOf(src), ctxOf({ copyBefore: { version: 7, n: 3 } }));
  assert.equal(check(r, '副本迁移前版本').state, 'fail');
});

test('#1 帧：源有 4.1MB -wal 而副本没有 → 必须红（否则前后差恒 0）', () => {
  const src = srcSnap();
  const r = verifyMigration(src, afterOf(src), ctxOf({ copied: ['mind-index.db'], copyWalBytes: 0 }));
  assert.equal(check(r, '-wal 随副本').state, 'fail');
});

test('#3 帧：迁移后一条不剩 → 行数/id 集合断言必须红（不许在空集上恒真）', () => {
  const src = srcSnap();
  const r = verifyMigration(src, afterOf(src, { items: [], vocab: [] }), ctxOf());
  assert.equal(check(r, 'b_items 行数').state, 'fail');
  assert.match(check(r, 'b_items 行数').detail, /matched 0\/3/);
});

test('#4 帧：title 全对但 state 被改写 → 只比 title 会放过，多重集 hash 必须红', () => {
  const src = srcSnap();
  const after = afterOf(src);
  after.items[1].state = 'retired';
  const r = verifyMigration(src, after, ctxOf());
  assert.equal(check(r, 'b_items 行数').state, 'pass', '行数与 id 都还在——这一项抓不到它');
  assert.equal(check(r, '多重集 hash').state, 'fail');
});

test('#5 帧：vocab 从丢过行的 b_items 重算 → 自洽项必须绿，与源库比必须红', () => {
  const src = srcSnap();
  const after = afterOf(src, { items: src.items.filter((i) => i.id !== 'i2') });
  after.vocab = vocabRows(ITEMS.filter((r) => r[0] !== 'i2'));
  const r = verifyMigration(src, after, ctxOf());
  assert.equal(check(r, 'b_vocab 自洽').state, 'pass', '自洽只是自洽——迁移丢了行它照样绿');
  assert.equal(check(r, 'b_vocab 逐 scope === 源库').state, 'fail');
});

test('#6 帧：停机前没扫过岗位卡 → orphan 项是「不适用」，不计入总结果，也不冒充 ✔', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-unscanned-'));
  try {
    makeV3(dir, ITEMS, { scanned: false });
    const r = preflight({ sourceDir: dir });
    assert.equal(r.status, 'checked');
    assert.equal(check(r.result, 'b_orphan_scope 为空').state, 'na');
    assert.equal(r.result.state, 'pass', '「不适用」不参与总结果——否则停机前永远 exit 2，人会开始忽略这个码');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#7 帧：b_posts 表不存在 → 「表存在」红，而「0 行」不许顶替它', () => {
  const src = srcSnap();
  const r = verifyMigration(src, afterOf(src, { hasPosts: false, posts: 0 }), ctxOf());
  assert.equal(check(r, 'b_posts 表存在').state, 'fail');
  assert.equal(check(r, 'b_posts 为 0 行').state, 'pass', '计数 0 会被当成绿——所以两项必须分开');
});

test('#8 校准：只改 mtime（语义没变）→ 仍判通过；对源库跑一次 openIndex → 必须红', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-touch-'));
  try {
    const file = makeV3(dir);
    const before = sig(file);
    utimesSync(file, new Date(1e9), new Date(1e9));             // 碰文件：只有 mtime 变
    assert.equal(sig(file), before, 'mtime 变了但语义没变——sig 必须一模一样（不许拿 mtime 当证据）');
    assert.equal(check(preflight({ sourceDir: dir }).result, '源库未被改动').state, 'pass');

    const src = snapOf(file);
    openIndex(file).close();                                    // 这正是要防的 bug：预检把真库迁了
    const stole = sig(file);
    assert.notEqual(stole, before, '语义量必须能看出它被迁过');
    const r = verifyMigration(src, afterOf(src), ctxOf({ sigBefore: before, sigAfter: stole }));
    assert.equal(check(r, '源库未被改动').state, 'fail');
    assert.match(check(r, '源库未被改动').detail, new RegExp(`v3.*v${SCHEMA_VERSION}`), '证据要点名版本被谁改了');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#1 校准：源库打不开 → 「源库不可读」，既不崩，也不冒充「副本不完整」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-pf-unread-'));
  try {
    mkdirSync(join(dir, 'mind-index.db'));                      // 同名目录：存在但不是库
    const r = preflight({ sourceDir: dir });
    assert.equal(r.status, 'unreadable');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
