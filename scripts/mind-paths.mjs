import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** 当前 mind 数据目录；DSH_HOME 缺省为 ~/.dsh。 */
export function mindDataDir(env = process.env) {
  return resolve(join(env.DSH_HOME || join(homedir(), '.dsh'), 'mind-data'));
}

/** 当前索引库；显式 MIND_INDEX_DB 永远优先。 */
export function mindDbPath(env = process.env) {
  return resolve(env.MIND_INDEX_DB || join(mindDataDir(env), 'mind-index.db'));
}
