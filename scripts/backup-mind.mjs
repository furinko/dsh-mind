#!/usr/bin/env node
/**
 * mind-index.db 在线一致性备份。
 *
 * 源库只用 node:sqlite 的 readOnly 模式打开，绝不经过 openIndex（避免触发迁移）。
 * VACUUM INTO 生成 SQLite 一致性快照；目标用 wx 原子占位，任何已存在的路径都不覆盖。
 * 成功前依次核对源库与备份的 integrity_check、user_version 和权威表行数。
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { LEARNING_TABLES } from '../src/learning-schema.js';

export const AUTHORITY_TABLES = Object.freeze([
  'b_items',
  'b_seats',
  'b_intents',
  'b_attempts',
  'b_projects',
  'b_project_events',
  'b_intent_team_links',
  'b_project_discussion',
  // v19–v23 新增的权威表。b_docs_fts / b_vocab / b_evolve 等是派生投影，不在此列。
  'b_docs',
  'b_doc_candidates',
  'b_not_applicable',
  'b_access_log',
  'b_skill_drafts',
  // v25：文档旧版本、席位技能覆盖
  'b_doc_revisions',
  'b_seat_skill_overrides',
  // v26：Work Plan 路由账本（计划 / 切片 / 路由事件）
  'b_work_plans',
  'b_work_slices',
  'b_work_route_events',
  'b_commissions',
  'b_commission_jobs',
  // v28：群聊房间设置与群成员持久会话
  'b_group_members',
  'b_group_rooms',
  'b_channel_runs',
  // v29：用户级 KV 设置（人设卡与头像配置等）
  'b_mind_settings',
  'b_lead_messages',
  'b_lead_memories',
  ...LEARNING_TABLES,
]);

const HELP = `用法：
  node scripts/backup-mind.mjs [--source <源库>] [--dest-dir <备份目录>]
  node scripts/backup-mind.mjs [--source <源库>] [--output <新备份文件>]

默认源库：MIND_INDEX_DB，否则 DSH_HOME/mind-data/mind-index.db。
默认目录：MIND_BACKUP_DIR，否则 DSH_HOME/mind-data/private/backup。
精确输出也可由 MIND_BACKUP_FILE 指定；命令行参数优先于环境变量。
未设 DSH_HOME 时，使用 ~/.dsh。目标必须是不存在的新文件，绝不覆盖。`;

function defaultHome(env) {
  return env.DSH_HOME || join(homedir(), '.dsh');
}

function uniqueName(now, suffix) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `mind-index-${stamp}-${suffix}.db`;
}

/** 解析实际路径；纯路径计算，不打开或创建任何数据库。 */
export function resolveBackupPaths({
  source,
  destDir,
  output,
  env = process.env,
  now = new Date(),
  uniqueSuffix = randomBytes(6).toString('hex'),
} = {}) {
  const home = defaultHome(env);
  const sourcePath = resolve(source || env.MIND_INDEX_DB || join(home, 'mind-data', 'mind-index.db'));
  const exactOutput = output || env.MIND_BACKUP_FILE;
  const directory = destDir || env.MIND_BACKUP_DIR || join(home, 'mind-data', 'private', 'backup');
  const outputPath = resolve(exactOutput || join(directory, uniqueName(now, uniqueSuffix)));
  return { sourcePath, outputPath };
}

function hasTable(db, table) {
  return Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table));
}

/** 只读快照；缺表用 null 表示，绝不能把缺表伪报成 0 行。 */
export function readBackupSnapshot(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all()
    .map((row) => String(Object.values(row)[0]));
  const userVersion = Number(db.prepare('PRAGMA user_version').get().user_version);
  const tables = {};
  for (const table of AUTHORITY_TABLES) {
    // 表名只取上方常量，不能用外部输入拼 SQL。
    tables[table] = hasTable(db, table)
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
      : null;
  }
  return { integrity, userVersion, tables };
}

function requireIntegrity(snapshot, label) {
  if (snapshot.integrity.length !== 1 || snapshot.integrity[0] !== 'ok') {
    throw new Error(`${label} integrity_check 未通过：${snapshot.integrity.join('; ') || '无结果'}`);
  }
}

/** 逐表核对源库与备份的读数；缺表（null）只在两边都缺时视为一致。 */
export function compareSnapshots(before, after) {
  if (before.userVersion !== after.userVersion) {
    throw new Error(`user_version 不一致：源库 ${before.userVersion}，备份 ${after.userVersion}`);
  }
  for (const table of AUTHORITY_TABLES) {
    const sourceCount = before.tables[table];
    const backupCount = after.tables[table];
    if (sourceCount === null && backupCount === null) continue;
    if (sourceCount === null || backupCount === null) {
      throw new Error(`${table} 表存在性不一致：源库 ${sourceCount === null ? '缺表' : '有表'}，备份 ${backupCount === null ? '缺表' : '有表'}`);
    }
    if (sourceCount !== backupCount) {
      throw new Error(`${table} 行数不一致：源库 ${sourceCount}，备份 ${backupCount}`);
    }
  }
}

/**
 * 执行一次备份并验证。options 同 resolveBackupPaths；返回的摘要可直接用于对账。
 * 失败会抛出异常；只有 wx 占位由本次创建的目标文件才会在失败时清理。
 */
export function backupMind(options = {}) {
  const { sourcePath, outputPath } = resolveBackupPaths(options);
  if (!existsSync(sourcePath)) throw new Error(`源库不存在：${sourcePath}`);
  if (!statSync(sourcePath).isFile()) throw new Error(`源库不是普通文件：${sourcePath}`);

  let source;
  let backup;
  let reserved = false;
  let succeeded = false;
  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
    const before = readBackupSnapshot(source);
    requireIntegrity(before, '源库');

    mkdirSync(dirname(outputPath), { recursive: true });
    try {
      // VACUUM INTO 允许已存在的空文件；wx 保证这个空文件由本次原子新建，未覆盖别人。
      closeSync(openSync(outputPath, 'wx', 0o600));
      reserved = true;
    } catch (error) {
      if (error?.code === 'EEXIST') throw new Error(`拒绝覆盖已存在的输出路径：${outputPath}`);
      throw error;
    }

    // SQL 字符串只负责传路径；单引号加倍，不能用未转义插值。
    source.exec(`VACUUM INTO '${outputPath.replaceAll("'", "''")}'`);
    source.close();
    source = undefined;

    backup = new DatabaseSync(outputPath, { readOnly: true });
    const after = readBackupSnapshot(backup);
    requireIntegrity(after, '备份');
    compareSnapshots(before, after);
    succeeded = true;
    return { sourcePath, backupPath: outputPath, before, after };
  } finally {
    if (backup?.isOpen) backup.close();
    if (source?.isOpen) source.close();
    if (!succeeded && reserved) {
      try { rmSync(outputPath, { force: true }); } catch { /* 保留原始失败，不用清理错误覆盖它。 */ }
    }
  }
}

export function formatBackupSummary({ sourcePath, backupPath, before, after }) {
  const lines = [
    '✔ 在线一致性备份与核对完成',
    `源库（node:sqlite 只读）：${sourcePath}`,
    `备份：${backupPath}`,
    '核对摘要：',
    `  integrity_check：源库 ${before.integrity.join('; ')}；备份 ${after.integrity.join('; ')}`,
    `  user_version：${before.userVersion} === ${after.userVersion}`,
  ];
  for (const table of AUTHORITY_TABLES) {
    const sourceCount = before.tables[table];
    const backupCount = after.tables[table];
    lines.push(sourceCount === null && backupCount === null
      ? `  ${table}：不适用（源库与备份均缺表，不按 0 行计）`
      : `  ${table}：${sourceCount} === ${backupCount} 行`);
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = {};
  const flags = new Map([
    ['--source', 'source'],
    ['--dest-dir', 'destDir'],
    ['--output', 'output'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    const key = flags.get(arg);
    if (!key) throw new Error(`未知参数：${arg}\n${HELP}`);
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少路径参数\n${HELP}`);
    options[key] = value;
    i += 1;
  }
  return options;
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(HELP);
      return;
    }
    console.log(formatBackupSummary(backupMind(options)));
  } catch (error) {
    console.error(`✘ 备份失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
