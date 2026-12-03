#!/usr/bin/env node
/**
 * 兼容旧命令名；实现唯一真源是 backup-mind.mjs。
 * 旧版会删除固定目标后复制数据库，本入口不再接收覆盖路径，也不删除任何既有备份。
 */
import { backupMind, formatBackupSummary } from './backup-mind.mjs';

try {
  console.log(formatBackupSummary(backupMind()));
} catch (error) {
  console.error(`✘ 备份失败：${error?.message || error}`);
  process.exitCode = 1;
}
