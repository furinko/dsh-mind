import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import {
  AUTHORITY_TABLES, backupMind, formatBackupSummary,
} from '../scripts/backup-mind.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/backup-mind.mjs', import.meta.url));
const LEGACY_BACKUP_SCRIPT = fileURLToPath(new URL('../scripts/check-backup.mjs', import.meta.url));

function tempDir(t, prefix = 'mind-backup-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* Windows 句柄清理由测试进程退出后完成。 */ }
  });
  return dir;
}

function makeCurrentDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = openIndex(file);
  try {
    db.exec(`
      INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
        source_type,trust,evidence,state,if_wrong,created_at,updated_at)
      VALUES('item-1','fact','备份夹具','正文','备份夹具','lead','org','',
        'verified','A','逐字证据','active','就不会测试这一行',1,1);
      INSERT INTO b_seats(seat_id,post_id,project_id,created_at,updated_at)
      VALUES('seat-1','plugin-eng','project-1',1,1);
      INSERT INTO b_intents(id,title,criteria,state,created_at)
      VALUES('intent-1','备份任务','所有表都保留','open',1);
      INSERT INTO b_attempts(intent_id,attempt,result)
      VALUES('intent-1',1,'交卷');
      INSERT INTO b_projects(project_id,goal,owner_seat_id,created_at)
      VALUES('project-1','验证备份','seat-1',1);
      INSERT INTO b_project_events(project_id,action,created_at)
      VALUES('project-1','opened',1);
      INSERT INTO b_intent_team_links(intent_id,team_root_id,team_task_id,created_at)
      VALUES('intent-1','root-1','task-1',1);
      INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at)
      VALUES('project-1',1,'discussion','讨论持久化',1);
    `);
  } finally { db.close(); }
}

function runCli(args, env = {}, script = SCRIPT) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      MIND_INDEX_DB: '',
      MIND_BACKUP_DIR: '',
      MIND_BACKUP_FILE: '',
      ...env,
    },
  });
}

function counts(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Object.fromEntries(AUTHORITY_TABLES.map((table) => [
      table, Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n),
    ]));
  } finally { db.close(); }
}

test('成功：按 DSH_HOME 默认路径在线备份，八张权威表逐表相等且源库字节不变', (t) => {
  const home = tempDir(t, 'mind-backup-home-');
  const source = join(home, 'mind-data', 'mind-index.db');
  makeCurrentDb(source);
  const bytesBefore = readFileSync(source);

  const result = runCli([], { DSH_HOME: home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const backupDir = join(home, 'mind-data', 'private', 'backup');
  const names = readdirSync(backupDir);
  assert.equal(names.length, 1);
  const backup = join(backupDir, names[0]);
  assert.match(names[0], /^mind-index-.*\.db$/);
  assert.ok(result.stdout.includes(`源库（node:sqlite 只读）：${source}`), result.stdout);
  assert.ok(result.stdout.includes(`备份：${backup}`), result.stdout);
  assert.match(result.stdout, /integrity_check：源库 ok；备份 ok/);
  assert.match(result.stdout, new RegExp(`user_version：${SCHEMA_VERSION} === ${SCHEMA_VERSION}`));
  for (const table of AUTHORITY_TABLES) {
    assert.match(result.stdout, new RegExp(`${table}：1 === 1 行`));
  }
  assert.deepEqual(counts(backup), Object.fromEntries(AUTHORITY_TABLES.map((table) => [table, 1])));
  assert.deepEqual(readFileSync(source), bytesBefore, '备份过程不许改写源库主文件');

  // 同一默认目录再次运行必须生成另一个新文件，而不是复用或覆盖第一份。
  const second = backupMind({ env: { ...process.env, DSH_HOME: home, MIND_INDEX_DB: '', MIND_BACKUP_DIR: '', MIND_BACKUP_FILE: '' } });
  assert.notEqual(second.backupPath, backup);
  assert.equal(readdirSync(backupDir).length, 2);
  assert.deepEqual(readFileSync(source), bytesBefore);
});

test('旧 check-backup 命令名只走安全备份，不删除固定目标', (t) => {
  const home = tempDir(t, 'mind-backup-legacy-');
  const source = join(home, 'mind-data', 'mind-index.db');
  makeCurrentDb(source);
  const result = runCli([], { DSH_HOME: home }, LEGACY_BACKUP_SCRIPT);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const backupDir = join(home, 'mind-data', 'private', 'backup');
  assert.equal(readdirSync(backupDir).length, 1);
  assert.match(result.stdout, /在线一致性备份与核对完成/);
  assert.match(result.stdout, /b_items：1 === 1 行/);
});

test('拒绝覆盖：已有输出文件原样保留，CLI 非零退出', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'source.db');
  const output = join(dir, 'existing.db');
  makeCurrentDb(source);
  writeFileSync(output, '不能覆盖的哨兵');

  const result = runCli(['--source', source, '--output', output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /拒绝覆盖已存在的输出路径/);
  assert.equal(readFileSync(output, 'utf8'), '不能覆盖的哨兵');
});

test('失败：源库不存在时非零退出，不生成备份', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'missing.db');
  const output = join(dir, 'backup.db');
  const result = runCli(['--source', source, '--output', output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /源库不存在/);
  assert.equal(existsSync(output), false);
});

test('失败：非 SQLite 坏源库非零退出，不留下伪备份', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'bad.db');
  const output = join(dir, 'backup.db');
  writeFileSync(source, '这不是 SQLite 数据库');

  const result = runCli(['--source', source, '--output', output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /备份失败/);
  assert.equal(existsSync(output), false);
});

test('老库缺表：逐表明确报不适用，不把缺表冒充 0 行', (t) => {
  const dir = tempDir(t);
  const source = join(dir, 'old.db');
  const output = join(dir, 'nested', 'old-backup.db');
  const db = new DatabaseSync(source);
  db.exec(`
    CREATE TABLE b_items(id TEXT PRIMARY KEY, title TEXT NOT NULL);
    INSERT INTO b_items VALUES('old-1', '老库条目');
    PRAGMA user_version = 3;
  `);
  db.close();

  const result = runCli(['--source', source, '--output', output]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /b_items：1 === 1 行/);
  for (const table of AUTHORITY_TABLES.slice(1)) {
    assert.match(result.stdout, new RegExp(`${table}：不适用（源库与备份均缺表，不按 0 行计）`));
    assert.doesNotMatch(result.stdout, new RegExp(`${table}：0`));
  }
  assert.equal(dirname(output), join(dir, 'nested'));
  assert.equal(resolve(output), resolve(result.stdout.match(/备份：(.+)/)[1].trim()));

  // 直接入口也保留 null（不适用）语义，便于调用方做机器对账。
  const summary = backupMind({ source, output: join(dir, 'second.db') });
  assert.equal(summary.before.tables.b_seats, null);
  assert.equal(summary.after.tables.b_seats, null);
  assert.match(formatBackupSummary(summary), /b_seats：不适用/);
});
