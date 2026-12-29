import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import {
  AUTHORITY_TABLES, backupMind, compareSnapshots, formatBackupSummary,
} from '../scripts/backup-mind.mjs';
import { createTempDir } from './helpers/temp-dir.js';

const SCRIPT = fileURLToPath(new URL('../scripts/backup-mind.mjs', import.meta.url));
const LEGACY_BACKUP_SCRIPT = fileURLToPath(new URL('../scripts/check-backup.mjs', import.meta.url));

const tempDir = (prefix = 'mind-backup-') => createTempDir(prefix);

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
      INSERT INTO b_docs(id,title,body,search_text,owner,scope_kind,scope_id,created_at,updated_at)
      VALUES('doc-1','备份文档','正文','备份文档','lead','org','',1,1);
      INSERT INTO b_doc_candidates(id,session_id,reason,status,created_at)
      VALUES('cand-1','session-1','测试候选','open',1);
      INSERT INTO b_not_applicable(item_id,seat_id,reason,at)
      VALUES('item-1','seat-1','不适用',1);
      INSERT INTO b_access_log(item_id,seat_id,session_id,via,at)
      VALUES('item-1','seat-1','session-1','recall',1);
      INSERT INTO b_skill_drafts(id,name,description,content,source_items,status,created_at,updated_at)
      VALUES('draft-1','backup-check','备份用草稿','内容','[]','draft',1,1);
      INSERT INTO b_doc_revisions(doc_id,title,body,source_ref,replaced_at,replaced_by)
      VALUES('doc-1','旧标题','旧正文',NULL,1,'lead');
      INSERT INTO b_seat_skill_overrides(seat_id,name,mounted,updated_at)
      VALUES('seat-1','skill-x',1,1);
      INSERT INTO b_work_plans(id,root_session_id,goal,profile,status,revision,created_at,updated_at)
      VALUES('wp_fixture','session-1','备份工作流计划','standard','active',1,1,1);
      INSERT INTO b_work_slices(id,plan_id,title,route,m0_reason,status,created_at,updated_at)
      VALUES('ws_fixture','wp_fixture','备份切片','self','本地可自验','planned',1,1);
      INSERT INTO b_work_route_events(plan_id,slice_id,kind,actor,created_at)
      VALUES('wp_fixture','ws_fixture','created','lead',1);
      INSERT INTO b_commissions VALUES('intent-1','session-1','seat-1','["writer"]','qa','wp_fixture');
      INSERT INTO b_commission_jobs VALUES('job-1','intent-1','wp_fixture','writer',0,NULL);
      INSERT INTO b_group_members(project_id,seat_id,session_id,last_seen_seq,enabled,updated_at)
      VALUES('project-1','seat-1','group-session-1',0,1,1);
      INSERT INTO b_group_rooms(project_id,admin_seat_id,reply_mode,max_hops,persona_mode,notice,write_mode,updated_at)
      VALUES('project-1','seat-1','admin',4,'medium','','readonly',1);
      INSERT INTO b_mind_settings(key,value,updated_at) VALUES('persona.test','{}',1);
      INSERT INTO b_channel_runs VALUES('run-child','intent-1',1);
      INSERT INTO b_lead_messages VALUES(1,'root',3,'message','user','digest',1,2,'saved');
      INSERT INTO b_lead_memories VALUES('lm_test',1,'preference','测试偏好',2,NULL);
      INSERT INTO b_learning_runs(id,started_at,lease_until,status,model,event_count)
      VALUES('run',1,2,'done','test',1);
      INSERT INTO b_learning_events(dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at)
      VALUES('one','project-1','dev','seat-1','intent-1',1,'submit',1,1);
      INSERT INTO b_lessons(id,source_event,project_id,post_id,seat_id,title,situation,method,validation,limits,visibility,created_at,updated_at)
      VALUES('lesson',1,'project-1','dev','seat-1','title','when','how','check','unless','project',1,1);
      INSERT INTO b_lessons(id,source_event,project_id,post_id,seat_id,title,situation,method,validation,limits,visibility,created_at,updated_at)
      VALUES('extra',1,'project-1','dev','seat-1','title','when','another','check','unless','project',2,2);
      INSERT INTO b_lesson_links VALUES('extra','lesson','extension','member',2);
      INSERT INTO b_lesson_uses(intent_id,attempt,lesson_id,project_id,seat_id,application,artifact,applied_at)
      VALUES('intent-2',1,'lesson','project-1','seat-2','step','test',1);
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

test('成功：按 DSH_HOME 默认路径在线备份，全部权威表逐表相等且源库字节不变', (t) => {
  const home = tempDir('mind-backup-home-');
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
  const expected = Object.fromEntries(AUTHORITY_TABLES.map(table => [table, table === 'b_lessons' ? 2 : 1]));
  for (const [table, count] of Object.entries(expected)) {
    assert.match(result.stdout, new RegExp(`${table}：${count} === ${count} 行`));
  }
  assert.deepEqual(counts(backup), expected);
  assert.deepEqual(readFileSync(source), bytesBefore, '备份过程不许改写源库主文件');

  // 同一默认目录再次运行必须生成另一个新文件，而不是复用或覆盖第一份。
  const second = backupMind({ env: { ...process.env, DSH_HOME: home, MIND_INDEX_DB: '', MIND_BACKUP_DIR: '', MIND_BACKUP_FILE: '' } });
  assert.notEqual(second.backupPath, backup);
  assert.equal(readdirSync(backupDir).length, 2);
  assert.deepEqual(readFileSync(source), bytesBefore);
});

test('权威表清单：v19–v23 的文档层、档案候选、负信号、访问台账、技能草稿都在对账清单里', () => {
  for (const table of ['b_docs', 'b_doc_candidates', 'b_not_applicable', 'b_access_log', 'b_skill_drafts']) {
    assert.ok(AUTHORITY_TABLES.includes(table), `AUTHORITY_TABLES 缺少 ${table}`);
  }
  // b_docs_fts 是 b_docs 的触发器维护的派生索引，不是独立权威数据。
  assert.equal(AUTHORITY_TABLES.includes('b_docs_fts'), false);
});

test('权威表清单含私聊回执与私有记忆，共 31 张，派生索引不在列', () => {
  assert.equal(AUTHORITY_TABLES.length, 31);
  for (const table of [
    'b_work_plans', 'b_work_slices', 'b_work_route_events', 'b_commissions', 'b_commission_jobs',
    'b_group_members', 'b_group_rooms', 'b_mind_settings', 'b_channel_runs',
    'b_lead_messages', 'b_lead_memories',
    'b_learning_events', 'b_learning_runs', 'b_lessons', 'b_lesson_uses', 'b_lesson_links',
  ]) {
    assert.ok(AUTHORITY_TABLES.includes(table), `AUTHORITY_TABLES 缺少 ${table}`);
  }
  assert.equal(AUTHORITY_TABLES.includes('b_docs_fts'), false);
  assert.equal(new Set(AUTHORITY_TABLES).size, AUTHORITY_TABLES.length);
});

test('失败：新表在源库与备份间行数或存在性不一致时必须报错，不静默放过', () => {
  const clean = (tables) => ({
    integrity: ['ok'], userVersion: SCHEMA_VERSION, tables: { ...tables },
  });
  for (const table of [
    'b_docs', 'b_doc_candidates', 'b_not_applicable', 'b_access_log', 'b_skill_drafts',
    'b_work_plans', 'b_work_slices', 'b_work_route_events',
    'b_commissions', 'b_commission_jobs', 'b_group_members', 'b_group_rooms', 'b_mind_settings', 'b_channel_runs',
    'b_lead_messages', 'b_lead_memories',
    'b_learning_events', 'b_learning_runs', 'b_lessons', 'b_lesson_uses', 'b_lesson_links',
  ]) {
    // 源库有 1 行、备份 0 行
    assert.throws(
      () => compareSnapshots(clean({ [table]: 1 }), clean({ [table]: 0 })),
      new RegExp(`${table} 行数不一致：源库 1，备份 0`),
    );
    // 源库 0 行、备份 1 行（反向也不能放过）
    assert.throws(
      () => compareSnapshots(clean({ [table]: 0 }), clean({ [table]: 1 })),
      new RegExp(`${table} 行数不一致：源库 0，备份 1`),
    );
    // 一边有表、一边缺表
    assert.throws(
      () => compareSnapshots(clean({ [table]: 1 }), clean({ [table]: null })),
      new RegExp(`${table} 表存在性不一致：源库 有表，备份 缺表`),
    );
    assert.throws(
      () => compareSnapshots(clean({ [table]: null }), clean({ [table]: 0 })),
      new RegExp(`${table} 表存在性不一致：源库 缺表，备份 有表`),
    );
    // 两边都缺表（老库）仍视为一致，不按 0 行计
    assert.doesNotThrow(() => compareSnapshots(clean({ [table]: null }), clean({ [table]: null })));
  }
});

test('旧 check-backup 命令名只走安全备份，不删除固定目标', (t) => {
  const home = tempDir('mind-backup-legacy-');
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
  const dir = tempDir();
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
  const dir = tempDir();
  const source = join(dir, 'missing.db');
  const output = join(dir, 'backup.db');
  const result = runCli(['--source', source, '--output', output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /源库不存在/);
  assert.equal(existsSync(output), false);
});

test('失败：非 SQLite 坏源库非零退出，不留下伪备份', (t) => {
  const dir = tempDir();
  const source = join(dir, 'bad.db');
  const output = join(dir, 'backup.db');
  writeFileSync(source, '这不是 SQLite 数据库');

  const result = runCli(['--source', source, '--output', output]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /备份失败/);
  assert.equal(existsSync(output), false);
});

test('老库缺表：逐表明确报不适用，不把缺表冒充 0 行', (t) => {
  const dir = tempDir();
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
  for (const table of ['b_docs', 'b_doc_candidates', 'b_not_applicable', 'b_access_log', 'b_skill_drafts']) {
    assert.equal(summary.before.tables[table], null);
    assert.match(formatBackupSummary(summary), new RegExp(`${table}：不适用`));
  }
  for (const table of ['b_work_plans', 'b_work_slices', 'b_work_route_events']) {
    assert.equal(summary.before.tables[table], null);
    assert.equal(summary.after.tables[table], null);
    assert.match(formatBackupSummary(summary), new RegExp(`${table}：不适用（源库与备份均缺表，不按 0 行计）`));
  }
});

test('失败：旧库缺 v26 三张表时不得伪报 0 行；只有两边都缺才算一致', () => {
  const clean = (tables) => ({
    integrity: ['ok'], userVersion: 25, tables: { ...tables },
  });
  for (const table of ['b_work_plans', 'b_work_slices', 'b_work_route_events']) {
    // 源库仍是 v25 老形状（缺表）而备份意外多出表：存在性不一致必须报错。
    assert.throws(
      () => compareSnapshots(clean({ [table]: null }), clean({ [table]: 1 })),
      new RegExp(`${table} 表存在性不一致：源库 缺表，备份 有表`),
    );
    assert.throws(
      () => compareSnapshots(clean({ [table]: 0 }), clean({ [table]: null })),
      new RegExp(`${table} 表存在性不一致：源库 有表，备份 缺表`),
    );
    // 两边都缺（老库对老库）才视为一致，且摘要必须写「不适用」而不是 0 行。
    assert.doesNotThrow(() => compareSnapshots(clean({ [table]: null }), clean({ [table]: null })));
  }
});
