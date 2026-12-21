/**
 * 采集停机对账基准（只读）。
 * 跑法：node scripts/snapshot-baseline.mjs <输出.json> [库路径]
 *       库路径缺省按 MIND_INDEX_DB / DSH_HOME/mind-data 解析
 * 退出码：0 已采集｜1 采集中源库被改动（这次读数不可信）｜64 用法错误
 *
 * 为什么它必须也在仓库里：`compare-baselines` 是判断依据，而**依据的来源**同样决定结论。
 * 采集器住在仓库外、没测试、只被"跑过一次没报错"担保时，"这次迁移安不安全"就只有一半是真的。
 *
 * 只读优先：`{ readOnly: true }`。打不开（WAL/-shm 被宿主占用）时回退为
 * "复制 db/-wal/-shm 三件到临时目录再读"，并跑 `integrity_check` 把结果写进 openNote。
 * 指纹与 vocab 归一化**一律调 `verify-shared.mjs`**——采集与对账用同一份计算，不各写一遍。
 */
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ITEM_FIELDS, cols, itemsMultisetHash, one, rows, snapDb, vnum } from './verify-shared.mjs';
import { mindDbPath } from './mind-paths.mjs';

const DEFAULT_DB = mindDbPath();
const PARTS = ['', '-wal', '-shm'];
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 };

/** 只读打开；打不开就复制三件再读（活库的 -shm 可能被独占）。 */
function openSource(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.prepare('SELECT 1 AS x').get();                 // 真正触发打开，别等第一次查询才炸
    return { db, mode: 'readonly', note: '' };
  } catch (e) {
    if (db) { try { db.close(); } catch { /* 关闭失败不掩盖回退路径的原始错误 */ } }
    const dir = mkdtempSync(join(tmpdir(), 'mind-snapshot-'));
    let copyDb;
    try {
      const name = basename(dbPath);
      for (const suf of PARTS) if (existsSync(dbPath + suf)) copyFileSync(dbPath + suf, join(dir, name + suf));
      copyDb = new DatabaseSync(join(dir, name));
      const integrity = String(one(copyDb, 'PRAGMA integrity_check').integrity_check);
      return { db: copyDb, mode: 'copy', note: `源库只读打不开(${e.message})，改用副本；integrity=${integrity}`, dir };
    } catch (copyError) {
      // 复制/打开/integrity 任一环节失败都不能留下 mind-snapshot-*；先关库再删目录。
      if (copyDb) { try { copyDb.close(); } catch { /* 保留 copyError */ } }
      try { rmSync(dir, REMOVE_OPTIONS); } catch { /* 保留 copyError */ }
      throw copyError;
    }
  }
}

/**
 * 历史采集器那套的指纹算法：`ORDER BY id` + `\u001f` 字段分隔 + `\u001e` 行尾。
 * **只用于跨实现对照**（新旧两个采集器给出同一个值，才说明算法没写歪），不参与本仓对账。
 */
function legacyItemsHash(db) {
  const c = cols(db, 'b_items');
  const pick = ['id', 'title', 'state', 'scope_kind', 'scope_id', 'updated_at'].filter((x) => c.includes(x));
  const h = createHash('sha256');
  for (const r of rows(db, `SELECT ${pick.join(',')} FROM b_items ORDER BY id`)) {
    h.update(pick.map((x) => (r[x] === null ? '' : String(r[x]))).join('\u001f') + '\u001e');
  }
  return h.digest('hex');
}

/** 指纹算法标识：不同算法算出的值**不可互比**（互比必假红——今天真撞过一次）。 */
const HASH_ALGO = 'json-lines-sha256/v1';
const LEGACY_ALGO = 'legacy-join-sha256/v0';

/** 采一次基准 → 对象（不落盘，测试可直接调）。`legacy:true` 时才额外输出历史口径指纹。 */
export function snapshot(dbPath = DEFAULT_DB, { legacy = false } = {}) {
  const opened = openSource(dbPath);
  const db = opened.db;
  try {
    const snap = snapDb(db);                                  // 版本 / 逐条 / vocab（已归一）
    const tables = rows(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name);
    const counts = {};
    for (const t of tables) counts[t] = Number(one(db, `SELECT COUNT(*) AS n FROM "${t}"`).n);
    const files = {};
    for (const suf of PARTS) {
      const p = dbPath + suf;
      files[basename(p)] = existsSync(p) ? { size: statSync(p).size, mtimeMs: Math.round(statSync(p).mtimeMs) } : null;
    }
    return {
      schema: 2,
      capturedAt: new Date().toISOString(),
      source: dbPath,
      openMode: opened.mode,
      openNote: opened.note,
      userVersion: snap.version,
      tables,
      counts,
      items: snap.items,
      itemsHash: { algo: HASH_ALGO, value: itemsMultisetHash(snap.items) },   // 本仓口径（对账用）
      itemsHashCols: ITEM_FIELDS,
      // 历史口径**默认不写进快照**：它只服务"和 历史采集器 那份一次性对照"。
      // 长期格式里少一个字段，比多一句"别拿两个指纹互比"的注释有效——注释拦不住人。
      ...(legacy ? { itemsHashLegacy: { algo: LEGACY_ALGO, value: legacyItemsHash(db) } } : {}),
      vocab: snap.vocab,
      titles: snap.items.map((i) => i.title),
      files,
    };
  } finally {
    // 先关库再删临时副本：Windows 上未释放的 sqlite 句柄会让目录删不掉。
    try { db.close(); } finally { if (opened.dir) rmSync(opened.dir, REMOVE_OPTIONS); }
  }
}

/** 语义签名：版本 + 行数。只读自证用，不看 mtime（活库 mtime 没有信息量）。 */
export function sourceSig(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return `v${vnum(db)}|n${Number(one(db, 'SELECT COUNT(*) AS n FROM b_items').n)}`; } finally { db.close(); }
}

function main() {
  const argv = process.argv.slice(2);
  const legacy = argv.includes('--legacy');
  const [outPath, dbPath = DEFAULT_DB] = argv.filter((a) => !a.startsWith('--'));
  if (!outPath) { console.error('用法: node scripts/snapshot-baseline.mjs <输出.json> [库路径] [--legacy]'); process.exitCode = 64; return; }
  const before = sourceSig(dbPath);
  const payload = snapshot(dbPath, { legacy });
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
  const after = sourceSig(dbPath);
  console.log(`已采集：${outPath}`);
  console.log(`  source=${payload.source}  openMode=${payload.openMode}${payload.openNote ? `  (${payload.openNote})` : ''}`);
  console.log(`  user_version=${payload.userVersion}  items=${payload.items.length}  vocab=${payload.vocab.length}  tables=${payload.tables.length}`);
  console.log(`  itemsHash[${payload.itemsHash.algo}]=${payload.itemsHash.value.slice(0, 16)}${legacy ? `  legacy[${LEGACY_ALGO}]=${payload.itemsHashLegacy.value.slice(0, 16)}` : ''}`);
  if (before !== after) {
    console.error(`✘ 采集中源库被改动：${before} → ${after}——这次读数不可信，重采`);
    process.exitCode = 1; return;
  }
  console.log(`✔ 源库只读自证：${before}（版本与行数都没动）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
