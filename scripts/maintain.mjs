/**
 * 巩固体检的 CLI 入口：`node scripts/maintain.mjs [--db <path>] [--json]`。
 *
 * 只读打开，**不改库**。适合挂到系统计划任务里每天跑一次，输出去日志或看板。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMaintain, summarize } from '../src/maintain.js';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const dbPath = resolve(arg('db', process.env.MIND_INDEX_DB || join(home, 'mind-data', 'mind-index.db')));

if (!existsSync(dbPath)) {
  console.error(`索引库不存在：${dbPath}`);
  process.exit(2);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  const report = runMaintain(db);
  if (argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(summarize(report));
    for (const x of report.disputed) console.log(`  冲突超期  ${x.id}  ${x.title}`);
    for (const x of report.cold) console.log(`  零命中    ${x.id}  ${x.title}`);
    for (const x of report.tools) console.log(`  工具过期  ${x.id}  ${x.title}`);
    for (const c of report.candidates) {
      console.log(`  可归纳    ${c.key} → ${c.size} 条：${c.items.map((i) => i.title).join(' / ')}`);
    }
  }
} finally {
  db.close();
}
