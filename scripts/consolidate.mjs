/**
 * 归纳执行入口：把 `maintain` 报出来的候选，确认后落成一条新条。
 *
 * 用法：
 *   node scripts/consolidate.mjs --ids i_a,i_b,i_c --file new.json [--db <path>]
 *
 * `new.json` 是一条 `remember` 的入参（kind/title/body/evidence/sourceType/ifWrong/supports），
 * 不带 `derivedFrom`——它由脚本按 `--ids` 填，避免调用方手抄一遍抄错。
 */
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { openIndex } from '../src/db.js';
import { consolidate } from '../src/memory.js';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const ids = String(arg('ids', '')).split(',').map((s) => s.trim()).filter(Boolean);
const file = arg('file', '');
if (ids.length < 2 || !file) {
  console.error('用法：node scripts/consolidate.mjs --ids id1,id2,... --file new.json [--db <path>]');
  process.exit(2);
}
if (!existsSync(file)) {
  console.error(`找不到 ${file}`);
  process.exit(2);
}

const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const dbPath = resolve(arg('db', process.env.MIND_INDEX_DB || join(home, 'mind-data', 'mind-index.db')));
const db = openIndex(dbPath);
try {
  const item = JSON.parse(readFileSync(file, 'utf8'));
  const result = consolidate(db, { ...item, ids, derivedFrom: ids });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
} finally {
  db.close();
}
