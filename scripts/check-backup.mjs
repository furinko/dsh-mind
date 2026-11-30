import { DatabaseSync } from 'node:sqlite';
import { existsSync, rmSync } from 'node:fs';

const SRC = '<DSH_HOME>/mind-data/mind-index.db';
const DEST = '<DSH_HOME>/mind-data/private/backup/mind-index-v2-before-migrate.db';

// 刚才那个备份是空的——WAL 模式下数据在 -wal 里，只复制 .db 等于复制了个壳。
// 正确做法：VACUUM INTO，让 SQLite 自己写一份一致快照。
if (existsSync(DEST)) rmSync(DEST, { force: true });

const src = new DatabaseSync(SRC, { readOnly: true });
src.exec(`VACUUM INTO '${DEST}'`);
src.close();

const bak = new DatabaseSync(DEST, { readOnly: true });
console.log('备份校验：');
console.log('  schema v' + bak.prepare('PRAGMA user_version').get().user_version);
console.log('  b_items ' + bak.prepare('SELECT COUNT(*) AS n FROM b_items').get().n + ' 行');
const cols = bak.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
console.log('  有 scope 列（v2 应为 true）: ' + cols.includes('scope'));
for (const s of bak.prepare('SELECT title FROM b_items ORDER BY created_at DESC LIMIT 3').all()) {
  console.log('  样本: ' + s.title);
}
bak.close();
