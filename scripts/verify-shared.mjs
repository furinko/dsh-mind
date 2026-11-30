/**
 * 停机预检 / 停机对账**共用的计算**——不是共享策略。
 *
 * 为什么必须只有一份：同一件事有两处实现，一处改了另一处不动、而且不报错。
 * 2026-11 那次迁移就吃过一次：`preflight-migrate` 把 vocab 两种编码归一了，
 * 仓库外那套对账脚本没有 → 报了一条不存在的差异（假红）。
 * **策略值（哪个状态压哪个）各模块自己写；这类计算只许有一份。**
 *
 * 归一的两处历史编码：
 *   v3 单列   b_vocab(scope='org' | 'project:repos')
 *   v7+ 两列  b_vocab(scope_kind, scope_id)
 */
import { createHash } from 'node:crypto';
import { parseScope } from '../src/db.js';

/** 逐条指纹参与比较的字段（改这里 = 改"什么算内容变了"）。 */
export const ITEM_FIELDS = ['id', 'title', 'state', 'scopeKind', 'scopeId', 'updatedAt'];

/** 逐条指纹：每行先 JSON 序列化（单射，无分隔符可注入）→ 排序 → sha256（多重集，与行序无关）。 */
export function itemsMultisetHash(items, fields = ITEM_FIELDS) {
  const lines = items.map((it) => JSON.stringify(fields.map((f) => (it[f] == null ? '' : String(it[f])))));
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/**
 * 历史采集器（历史采集器）口径的指纹，从**归一后的逐条数据**算：`ORDER BY id` + `\u001f` 字段 + `\u001e` 行尾。
 * 与 `snapshot-baseline` 里那份"从库直接算"的实现必须同值——两处互为校验（见测试）。
 * 存在理由只有一个：让"新采集器 / 旧基准"能落在同一算法上比。
 */
export function legacyMultisetHash(items) {
  const h = createHash('sha256');
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const it of sorted) {
    h.update(ITEM_FIELDS.map((f) => (it[f] == null ? '' : String(it[f]))).join('\u001f') + '\u001e');
  }
  return h.digest('hex');
}

/** 单列 scope 字符串 → 两列。`org` 与 `org:` 都归到 (org,'')，不拼串比。 */
export function splitScope(scope) {
  const s = String(scope ?? '');
  if (!s || s === 'org' || s === 'org:') return { kind: 'org', id: '' };
  return parseScope(s);
}

/**
 * vocab 归一化键：**结构化元组，不拼串**。
 * 为什么：`kind||id||dim||value` 这种拼法，字段里出现分隔符就会撞（`('a','b|c')` 与 `('a|b','c')` 拼出同一串），
 * 而这个函数是**验证工具**的一部分——撞了的后果是"两条不同的行被比成一致"，即**假绿**。
 * JSON.stringify(数组) 是单射：没有分隔符可注入。（仓库里已经栽过一次同形状的指纹拼接 bug。）
 */
export function rowKey(scopeKind, scopeId, dim, value) {
  return JSON.stringify([String(scopeKind), String(scopeId), String(dim), String(value)]);
}

/** 一行 vocab（任意历史形态）→ 统一的两列 + 归一化键。 */
export function normalizeVocabRow(row) {
  const s = row.scope == null
    ? { kind: String(row.scopeKind ?? row.scope_kind ?? 'org'), id: String(row.scopeId ?? row.scope_id ?? '') }
    : splitScope(row.scope);
  const dim = String(row.dim ?? '');
  const value = String(row.value ?? '');
  return { scopeKind: s.kind, scopeId: s.id, dim, value, cnt: Number(row.cnt ?? 0), key: rowKey(s.kind, s.id, dim, value) };
}

/** 老式字符串键 `scope|dim|value` → 归一化键。value 里可以有 `|`，所以只切前两刀。 */
export function normalizeVocabKey(key) {
  const s = String(key);
  const i = s.indexOf('|');
  const j = i < 0 ? -1 : s.indexOf('|', i + 1);
  if (i < 0 || j < 0) return s;
  const scope = splitScope(s.slice(0, i));
  return rowKey(scope.kind, scope.id, s.slice(i + 1, j), s.slice(j + 1));
}

/** vocab 任意形态（对象 / 行数组 / Map）→ Map(归一化键 → 计数)。 */
export function vocabToMap(vocab) {
  const out = new Map();
  if (!vocab) return out;
  if (Array.isArray(vocab)) {
    for (const row of vocab) { const n = normalizeVocabRow(row); out.set(n.key, (out.get(n.key) ?? 0) + n.cnt); }
    return out;
  }
  for (const [k, cnt] of Object.entries(vocab)) { const key = normalizeVocabKey(k); out.set(key, (out.get(key) ?? 0) + Number(cnt)); }
  return out;
}

/** 键 → 人读的名字。 */
export function vocabLabel(key) {
  let parts;
  try { parts = JSON.parse(key); } catch { return String(key); }
  const [kind, id, dim, value] = parts;
  return `${kind === 'org' ? 'org' : `${kind}:${id}`} ${dim}=${value}`;
}

/** 两份 vocab Map 的逐项差异（多出 / 缺失 / 计数不同，都算）。 */
export function vocabDiff(want, got) {
  return [...new Set([...want.keys(), ...got.keys()])]
    .filter((k) => (want.get(k) ?? 0) !== (got.get(k) ?? 0))
    .map((k) => ({ key: k, want: want.get(k) ?? 0, got: got.get(k) ?? 0, text: `${vocabLabel(k)} 应 ${want.get(k) ?? 0} 实 ${got.get(k) ?? 0}` }));
}

/** 读库用的小工具（两个脚本共用同一套判据，避免各自造）。 */
export const rows = (db, sql) => db.prepare(sql).all();
export const one = (db, sql) => rows(db, sql)[0];
export const vnum = (db) => Number(one(db, 'PRAGMA user_version')?.user_version ?? 0);
export const hasTable = (db, t) => rows(db, `SELECT name FROM sqlite_master WHERE type='table' AND name='${t}'`).length > 0;
export const cols = (db, t) => rows(db, `PRAGMA table_info(${t})`).map((r) => r.name);

/**
 * 一个库 → 版本 / 条目 / vocab / 扫描态。**两种 vocab 形态都归一到两列**，
 * 这是预检与对账共同的口径；谁也别自己再写一遍。
 */
export function snapDb(db) {
  const items = rows(db, 'SELECT id, title, state, updated_at, kind, tool_version, scope_kind, scope_id FROM b_items').map((r) => ({
    id: String(r.id), title: String(r.title), state: String(r.state), updatedAt: String(r.updated_at),
    kind: String(r.kind), toolVersion: r.tool_version == null ? null : String(r.tool_version),
    scopeKind: String(r.scope_kind), scopeId: String(r.scope_id),
  }));
  const vc = hasTable(db, 'b_vocab') ? cols(db, 'b_vocab') : [];
  const vocab = !vc.length ? []
    : rows(db, `SELECT ${vc.includes('scope') ? 'scope' : 'scope_kind, scope_id'}, dim, value, cnt FROM b_vocab`).map(normalizeVocabRow);
  const ev = (k) => hasTable(db, 'b_evolve') && Boolean(one(db, `SELECT 1 AS x FROM b_evolve WHERE key='${k}' AND value > 0`));
  return { version: vnum(db), items, vocab, scanned: ev('posts.scanned'), dirMissing: ev('posts.dir_missing') };
}
