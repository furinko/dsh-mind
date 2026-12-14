/**
 * 把一批 Markdown（带 YAML front-matter）导入 mind 的文档层。
 *
 * 用法：
 *   node scripts/import-docs.mjs --dir <目录> [--scope org] [--db <path>]
 *
 * 取 `title:` 作标题；没有就从文件名推。正文保留 front-matter 之后的全部内容，
 * 原文件路径写进 `source_ref`——**导入不等于原件可以丢**。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { openIndex } from '../src/db.js';
import { writeDoc, docCount } from '../src/docs.js';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const dir = arg('dir', '');
if (!dir) {
  console.error('用法：node scripts/import-docs.mjs --dir <目录> [--scope org] [--db <path>]');
  process.exit(2);
}

const home = process.env.DSH_HOME || join(homedir(), '.dsh');
const dbPath = resolve(arg('db', process.env.MIND_INDEX_DB || join(home, 'mind-data', 'mind-index.db')));
const scope = arg('scope', 'org');
const db = openIndex(dbPath);

let added = 0;
let updated = 0;
try {
  for (const name of readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md'))) {
    const raw = readFileSync(join(dir, name), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
    const meta = match ? match[1] : '';
    const body = match ? raw.slice(match[0].length) : raw;
    const title = (/^title:\s*"?(.+?)"?\s*$/m.exec(meta)?.[1] ?? basename(name, '.md')).trim().slice(0, 200);
    const r = writeDoc(db, { title, body: body.trim(), scope, sourceRef: join(dir, name) });
    if (r.action === 'added') added += 1;
    else updated += 1;
  }
  console.log(JSON.stringify({ dir, scope, added, updated, total: docCount(db) }, null, 2));
} finally {
  db.close();
}
