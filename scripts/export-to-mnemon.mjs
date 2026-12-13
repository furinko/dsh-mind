/**
 * 把 mind 索引库导出成 mnemon 的 draft 文件（`mnemon import` 的入参）。
 *
 * 为什么要这个脚本：记忆搬家不能靠人肉复制。每一条 b_items 都要
 * ① 变成一条能召回的自包含文本；② 保留足够元数据，将来能再搬回来。
 *
 * 用法：
 *   node scripts/export-to-mnemon.mjs --db ~/.dsh/mind-data/mind-index.db --out ./export
 *   node scripts/export-to-mnemon.mjs --db <path> --out <dir> --all      # 含已取代/已停用
 *   mnemon import <dir>/mnemon-draft.json --dry-run
 *
 * 产物：
 *   <out>/mnemon-draft.json   schema_version 1 的 draft，交给 mnemon import
 *   <out>/manifest.jsonl      每条原始行（含 id/scope/trust/state），回迁用
 *
 * 只读打开源库：不写 mind 的库，不给它留任何 WAL 残渣。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);

const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const dbPath = resolve(arg('db', join(home, 'mind-data', 'mind-index.db')));
const outDir = resolve(arg('out', join(process.cwd(), 'export')));
const includeAll = has('all');

/** kind → mnemon 的 category（mnemon 只认这六种）。 */
const CATEGORY = {
  fact: 'fact',
  preference: 'preference',
  decision: 'decision',
  lesson: 'insight',
  method: 'insight',
  tool: 'insight',
};

/** trust → importance：A 档是验证过的，C 档是推断/外部，别把噪声顶到最前。 */
const IMPORTANCE = { A: 5, B: 4, C: 3 };

const db = new DatabaseSync(dbPath, { readOnly: true });

const states = includeAll ? null : ['active', 'disputed'];
const where = states ? `WHERE state IN (${states.map(() => '?').join(',')})` : '';
const rows = db
  .prepare(`SELECT * FROM b_items ${where} ORDER BY scope_kind, scope_id, created_at`)
  .all(...(states ?? []));
db.close();

if (rows.length === 0) {
  console.error(`没有可导出的条目：${dbPath}`);
  process.exit(1);
}

/**
 * 一条记忆在 mnemon 里的样子：标题 + 正文，末尾一个短方括号带出处。
 *
 * 方括号不能省——mnemon 没有 trust/scope 字段，回迁时要靠它还原；
 * 去掉它，三个月后就没人知道这条是「用户说的」还是「模型推的」。
 */
function toContent(item) {
  const body = item.body && item.body !== item.title ? `\n${item.body}` : '';
  const ref = item.source_ref ? `｜${item.source_ref}` : '';
  return `${item.title}${body}\n〔mind:${item.id}｜${item.kind}｜${item.scope_kind}:${item.scope_id}｜${item.trust}｜${item.state}${ref}〕`;
}

const insights = rows.map((item) => ({
  content: toContent(item),
  category: CATEGORY[item.kind] ?? 'fact',
  importance: IMPORTANCE[item.trust] ?? 3,
  tags: [
    'mind',
    item.kind,
    `scope:${item.scope_kind}`,
    `trust:${item.trust}`,
    ...(item.state === 'active' ? [] : [`state:${item.state}`]),
  ],
  entities: [item.scope_id, item.owner].filter(Boolean),
}));

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'mnemon-draft.json'), JSON.stringify({ schema_version: '1', insights }, null, 2));
writeFileSync(join(outDir, 'manifest.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

const byKind = {};
const byState = {};
for (const r of rows) {
  byKind[r.kind] = (byKind[r.kind] ?? 0) + 1;
  byState[r.state] = (byState[r.state] ?? 0) + 1;
}
console.log(JSON.stringify({
  源库: dbPath,
  导出: rows.length,
  按类: byKind,
  按状态: byState,
  draft: join(outDir, 'mnemon-draft.json'),
  manifest: join(outDir, 'manifest.jsonl'),
}, null, 2));
