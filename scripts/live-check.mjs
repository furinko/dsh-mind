/**
 * 实机验证：直接读 dsh 正在用的索引库。
 * 只读打开，不干扰运行中的进程（WAL 允许并发读）。
 */
import { DatabaseSync } from 'node:sqlite';
import { mindDbPath } from './mind-paths.mjs';

const DB = mindDbPath();
const db = new DatabaseSync(DB, { readOnly: true });

const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
const version = Number(db.prepare('PRAGMA user_version').get().user_version);
console.log('表:', tables.join(', ') || '(无)');
console.log('schema 版本:', version);

// v2 是 scope 单列，v3 是 (scope_kind, scope_id) 两列：两种都要能读
const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
const scopeExpr = cols.includes('scope')
  ? 'scope'
  : "CASE WHEN scope_kind = 'org' THEN 'org' ELSE scope_kind || ':' || scope_id END AS scope";

const core = ['b_items', 'b_vocab', 'b_edges', 'b_intents', 'b_watermark', 'b_evolve'];
const org = version >= 3 ? ['b_seats', 'b_skill_refs'] : [];
for (const t of [...core, ...org]) {
  if (!tables.includes(t)) { console.log(`✘ 缺表 ${t}`); continue; }
  const n = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  console.log(`  ${t}: ${n}`);
}

const items = db.prepare(`
  SELECT id, kind, title, ${scopeExpr}, trust, state, outcome, created_at
  FROM b_items ORDER BY created_at DESC LIMIT 5
`).all();
if (items.length) {
  console.log('\n最近的条目:');
  for (const it of items) {
    console.log(`  [${it.kind}] ${it.title}  (${it.scope} · ${it.trust} · ${it.state})`);
  }
} else {
  console.log('\n（b_items 还是空的——插件已启动，但还没有任何东西写进来）');
}

const marks = db.prepare('SELECT session_id, last_seq FROM b_watermark ORDER BY last_seq DESC LIMIT 5').all();
if (marks.length) {
  console.log('\n已消费的会话:');
  for (const m of marks) console.log(`  ${m.session_id} → seq ${m.last_seq}`);
}

db.close();
