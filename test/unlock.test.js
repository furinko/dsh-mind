/**
 * openIndex 迁移中止时必须放掉连接（Windows 文件锁回归）。
 *
 * 现场：`migrateFrom8` 拒绝改动非空 `b_intents` 而抛错时，`openIndex` 以前把连接一路带着往上抛。
 * Windows 上这个句柄锁着 idx.db —— 调用方（测试 / 恢复脚本）拿到的是**删不掉、也重开不了**的库。
 * 副作用是测试收尾 `rmSync` 抛 EPERM，把真正的断言失败盖掉，并在 %TEMP% 漏目录（实测漏过 4766 个）。
 *
 * 判据放在**独立子进程**里：句柄存活性与进程生命周期绑定。子进程把结论写进 verdict.txt，
 * 不靠 stdout/stderr 管道（本机受限环境下子进程管道会 EPERM，与结论无关）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DB_URL = pathToFileURL(fileURLToPath(new URL('../src/db.js', import.meta.url))).href;

test('迁移中止后 idx.db 必须已解锁：openIndex 抛错路径自己关连接', () => {
  const root = mkdtempSync(join(tmpdir(), 'mind-unlock-'));
  const work = join(root, 'work');          // 子进程只在这里造库，verdict 写在 root
  const script = join(root, 'probe.mjs');
  const verdict = join(root, 'verdict.txt');
  try {
    writeFileSync(script, `
import { mkdirSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openIndex } from ${JSON.stringify(DB_URL)};

const work = ${JSON.stringify(work)};
const verdict = ${JSON.stringify(verdict)};
const say = (s) => writeFileSync(verdict, s, 'utf8');
mkdirSync(work, { recursive: true });

// 造一个"迁移必须中止"的库：v2（migrateFrom2 那条梯子的入口，打开时必然 DDL_ORG 建全组织表）。
const file = join(work, 'idx.db');
const v2 = new DatabaseSync(file);
v2.exec(\`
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
  VALUES ('i1','fact','条目','x','x','lead','org','observed','B','e','active',1,1);
  CREATE TABLE b_intents (id TEXT PRIMARY KEY, goal TEXT, project TEXT, state TEXT, created_at INTEGER);
  INSERT INTO b_intents(id, goal, project, state, created_at) VALUES ('t-1','旧目标','gameX','open',1);
  PRAGMA user_version = 2;
\`);
v2.close();

let threw = '';
try { openIndex(file); } catch (e) { threw = e.message; }
if (!threw.includes('b_intents')) { say('NOT_ABORTED:' + threw); process.exit(3); }
if (!readdirSync(work).includes('idx.db')) { say('DB_MISSING'); process.exit(4); }
try { rmSync(work, { recursive: true, force: true }); }
catch (e) { say('LOCKED:' + (e.code ?? e.message) + ':' + readdirSync(work).join(',')); process.exit(5); }
say('UNLOCKED');
process.exit(0);
`, 'utf8');

    let code = 0;
    try {
      execFileSync(process.execPath, [script], { stdio: 'ignore' });
    } catch (e) {
      code = e.status ?? 1;
    }
    const out = existsSync(verdict) ? readFileSync(verdict, 'utf8') : '(无判定文件)';
    assert.equal(code, 0, `子进程退出码 ${code}：${out}`);
    assert.equal(out, 'UNLOCKED', '迁移中止后目录必须可删（连接已关）');
  } finally {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* 兜底 */ }
  }
});
