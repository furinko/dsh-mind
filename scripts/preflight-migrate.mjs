/**
 * 迁移预检 —— 停机后一条命令，回答「这次 v3 → v8 迁移能不能安全发生」。
 * 跑法：node scripts/preflight-migrate.mjs [源库目录]（缺省按 DSH_HOME/mind-data 解析）
 * 流程：db/-wal/-shm 三件复制到 os.tmpdir() 下的唯一目录 → 源库（只读）与副本各读一遍 →
 * 对**副本**调 openIndex 走迁移梯子 → 迁移后重读，逐条核对。
 * 基准一律取自源库，不与副本自比（同源比对永远绿）；真库只被复制，从不打开写入。
 * 结果枚举（五种，写死）：通过 0｜不符 1｜无法判定（本该能判却缺依据）2｜副本不完整（撕裂，停机后重跑）3｜
 * 源库不可读（WAL/-shm 被占用，停机后重跑）4。检查项第四态「不适用」不参与总结果；合成优先级写死 fail > unknown > pass（na 不参与）。
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { cols, hasTable, itemsMultisetHash, one, rowKey, rows, snapDb, vnum, vocabDiff, vocabToMap } from './verify-shared.mjs';
import { mindDataDir } from './mind-paths.mjs';

const DEFAULT_SRC = mindDataDir();
const DB_NAME = 'mind-index.db';
const STAGE_PREFIX = 'mind-preflight-';
const REMOVE_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 };
const PASS = 'pass', FAIL = 'fail', UNKNOWN = 'unknown', NA = 'na';
const refOf = (dir) => { const p = join(dir, DB_NAME); return !existsSync(p) ? '-' : `${statSync(p).mtimeMs}:${statSync(p).size}`; };
/** 删除本模块 mkdtemp 出来的副本目录；返回错误而不是抛，由调用方决定是否上报，保证不掩盖原异常与退出码。 */
function discardStagedDir(destDir) {
  if (!destDir) return null;
  try { rmSync(destDir, REMOVE_OPTS); return null; } catch (error) { return error; }
}
// 源库「没被动过」的证据必须是语义量：版本 / 行数 / v8 才有的表与列在不在。不用 mtime——
// 活库上一次 checkpoint 就会改它，那会在最该跑的那次假红。
export const sig = (path) => { try { const db = new DatabaseSync(path, { readOnly: true }); try { return `v${vnum(db)}|n${Number(one(db, 'SELECT COUNT(*) AS n FROM b_items').n)}|orphan${hasTable(db, 'b_orphan_scope') ? 1 : 0}|ifwrong${cols(db, 'b_items').includes('if_wrong') ? 1 : 0}`; } finally { db.close(); } } catch (e) { return `ERR:${e.message}`; } };
const vk = rowKey;
const voc = (list) => new Map(list.map((r) => [vk(r.scopeKind, r.scopeId, r.dim, r.value), r.cnt]));
/** 三件拷进新临时目录（缺件跳过）；源目录只读。 */
export function stageCopy(srcDir) {
  const destDir = mkdtempSync(join(tmpdir(), STAGE_PREFIX));
  try {
    const copied = ['', '-wal', '-shm'].map((s) => DB_NAME + s).filter((n) => existsSync(join(srcDir, n)));
    for (const n of copied) copyFileSync(join(srcDir, n), join(destDir, n));
    return { destDir, dbPath: join(destDir, DB_NAME), copied };
  } catch (error) {
    discardStagedDir(destDir);              // 中途复制失败：先删已建目录，删不掉也不掩盖原始复制错误
    throw error;
  }
}
/** 从 b_items 重算 b_vocab（口径同 src/db.js 的 rebuildVocab：type=kind，tool 另加 tag=toolVersion）。 */
export function recomputeVocab(items) {
  const want = new Map();
  const bump = (key) => want.set(key, (want.get(key) ?? 0) + 1);
  for (const it of items) {
    bump(vk(it.scopeKind, it.scopeId, 'type', it.kind));
    if (it.kind === 'tool' && it.toolVersion) bump(vk(it.scopeKind, it.scopeId, 'tag', it.toolVersion));
  }
  return want;
}
/** 核对——纯函数，只吃快照和环境事实，基准全取自源库，所以校准测试能把造出来的骗法直接喂进来。 */
export function verifyMigration(src, after, ctx) {
  const checks = [];
  const chk = (name, ok, good, bad) => checks.push({ name, state: ok ? PASS : FAIL, detail: ok ? good : bad });
  const unk = (name, why) => checks.push({ name, state: UNKNOWN, detail: why });
  const na = (name, why) => checks.push({ name, state: NA, detail: why });
const vdiff = (want, got) => vocabDiff(want, got).map((d) => d.text);
  const ids = new Set(src.items.map((i) => i.id)); const lost = [...ids].filter((id) => !after.items.some((i) => i.id === id));
  const extra = after.items.filter((i) => !ids.has(i.id)).map((i) => i.id);
  const matched = after.items.filter((i) => ids.has(i.id)).length;
  const postItems = after.items.filter((i) => i.scopeKind === 'post').length;
  const srcBias = vdiff(recomputeVocab(src.items), vocabToMap(src.vocab));
  const keep = srcBias.length ? [] : vdiff(vocabToMap(src.vocab), vocabToMap(after.vocab));
  const self = vdiff(recomputeVocab(after.items), vocabToMap(after.vocab));
  const list = (arr) => `${arr.slice(0, 3).join('；')}${arr.length > 3 ? ` 等共 ${arr.length} 处` : ''}`;
  const brief = (arr) => (arr.length ? `（${arr.slice(0, 3).join(' / ')}）` : '');
  chk('副本迁移前版本 === 源库（基准没被换掉）', ctx.copyBefore.version === src.version, `都是 v${src.version}`, `源库 v${src.version} / 副本迁移前 v${ctx.copyBefore.version}——副本不是源库的快照`);
  chk('-wal 随副本一起复制', !ctx.walBytes || (ctx.copied.includes(`${DB_NAME}-wal`) && ctx.copyWalBytes > 0), ctx.walBytes ? `${ctx.walBytes} B` : '源库无 -wal', `源有 ${ctx.walBytes} B 的 -wal，副本里没有——副本是旧快照，前后差恒 0`);
  chk(`user_version === ${SCHEMA_VERSION}`, after.version === SCHEMA_VERSION, `v${after.version}`, `实为 v${after.version}`);
  if (!src.items.length) unk('b_items 行数 + 逐条 id 集合 === 源库', '源库 0 行——空集上比对恒真，先确认你连的是哪个库');
  else chk('b_items 行数 + 逐条 id 集合 === 源库（matched === expected）', matched === src.items.length && !lost.length && !extra.length, `${matched}/${src.items.length} 条对上`, `matched ${matched}/${src.items.length}，丢 ${lost.length}${brief(lost)}，多 ${extra.length}${brief(extra)}`);
  chk('(id,title,state,scope,updated_at) 多重集 hash === 源库', itemsMultisetHash(after.items) === itemsMultisetHash(src.items), `${src.items.length} 条同 hash`, `源 ${itemsMultisetHash(src.items).slice(0, 12)} / 迁后 ${itemsMultisetHash(after.items).slice(0, 12)}`);
  if (srcBias.length) unk('b_vocab 逐 scope === 源库', `源库 vocab 与源库 items 本就不一致${brief(srcBias)}——不能当基准`);
  else chk('b_vocab 逐 scope === 源库', !keep.length, `${vocabToMap(src.vocab).size} 个 (scope, dim, value) 逐项相同`, list(keep));
  chk('b_vocab 自洽 === 从 b_items 重算', !self.length, `${vocabToMap(after.vocab).size} 个计数自洽`, list(self));
  if (postItems > 0) na('b_orphan_scope 为空', `有 ${postItems} 条岗位级条目、现 ${after.orphans} 行——这一阶段不适用`);
  else if (!after.scanned || after.dirMissing) na('b_orphan_scope 为空', `停机前没扫过岗位卡（scanned=${after.scanned} dir_missing=${after.dirMissing}）——不适用，重启后宿主扫描才知道`);
  else chk('b_orphan_scope 为空', after.orphans === 0, '0 行（已扫过、无岗位级条目）', `已扫过却实为 ${after.orphans} 行——迁移造出了孤儿`);
  chk('b_posts 表存在', after.hasPosts, '存在', 'sqlite_master 里没有 b_posts——v8 少建了表，计数 0 不算数');
  if (!ctx.postsDirExists) chk('b_posts 为 0 行（无 posts 目录）', after.posts === 0, '0 行', `目录不存在却有 ${after.posts} 行`);
  else na('b_posts 为 0 行（无 posts 目录）', `posts 目录存在（${after.posts} 行）——这一阶段不适用`);
  chk('源库未被改动（版本 / 行数 / schema 形态）', ctx.sigBefore === ctx.sigAfter, `与跑前一致：${ctx.sigBefore}`, `跑前 ${ctx.sigBefore} → 跑后 ${ctx.sigAfter}——预检动了真库`);
  const failed = checks.filter((c) => c.state === FAIL), unknown = checks.filter((c) => c.state === UNKNOWN), naCount = checks.filter((c) => c.state === NA).length;
  return { state: failed.length ? FAIL : unknown.length ? UNKNOWN : PASS, checks, failed, unknown, naCount };   // 优先级：fail > unknown > pass，na 不参与
}
/** 生产流程：复制 → 源库与副本各读一遍 → 迁移副本 → 读后 → 核对 → 验源库没被动过。 */
export function preflight({ sourceDir = DEFAULT_SRC } = {}) {
  let staged;
  try {
    const srcPath = join(sourceDir, DB_NAME);
    if (!existsSync(srcPath)) return { status: 'refused', reason: `源库不存在：${srcPath}` };
    const sigBefore = sig(srcPath), walBytes = existsSync(`${srcPath}-wal`) ? statSync(`${srcPath}-wal`).size : 0;
    try { staged = stageCopy(sourceDir); } catch (e) { return { status: 'unreadable', reason: `源库不可读（复制失败）：${e.message}` }; }
    if (!staged.dbPath.startsWith(tmpdir())) return { status: 'refused', reason: `副本不在临时目录：${staged.dbPath}`, staged };
    const copyWalBytes = existsSync(`${staged.dbPath}-wal`) ? statSync(`${staged.dbPath}-wal`).size : 0;
    let src, copyBefore, after;
    try {
      const raw = new DatabaseSync(srcPath, { readOnly: true });   // 只读：可写打开 close() 会 checkpoint 写回真库
      try {
        const v = vnum(raw);
        if (v < 3 || v >= SCHEMA_VERSION) return { status: 'refused', reason: `源库 v${v}：本预检只覆盖 v3…v${SCHEMA_VERSION - 1}，拒绝对它出报告`, staged };
        src = snapDb(raw);
      } finally { raw.close(); }
    } catch (e) { return { status: 'unreadable', reason: `源库不可读（WAL / -shm 被占用？）：${e.message}`, staged }; }
    try {
      const raw = new DatabaseSync(staged.dbPath);
      try {
        const ic = rows(raw, 'PRAGMA integrity_check').map((r) => String(Object.values(r)[0])).join('; ');
        if (ic !== 'ok') return { status: 'torn', reason: `integrity_check → ${ic}`, staged, src };
        copyBefore = { version: vnum(raw), n: Number(one(raw, 'SELECT COUNT(*) AS n FROM b_items').n) };
      } finally { raw.close(); }
    } catch (e) { return { status: 'torn', reason: `副本读不了：${e.message}`, staged, src }; }
    try {
      const db = openIndex(staged.dbPath);                      // ← 只对副本；真库路径绝不进这里
      try { after = { ...snapDb(db), hasPosts: hasTable(db, 'b_posts'), posts: Number(one(db, 'SELECT COUNT(*) AS n FROM b_posts').n), orphans: Number(one(db, 'SELECT COUNT(*) AS n FROM b_orphan_scope').n) }; } finally { db.close(); }
    } catch (e) { return { status: 'migration-error', reason: e.message, staged, src, copyBefore }; }
    const ctx = { copyBefore, copied: staged.copied, walBytes, copyWalBytes, sigBefore, sigAfter: sig(srcPath), postsDirExists: existsSync(join(sourceDir, 'posts')) };
    return { status: 'checked', staged, src, copyBefore, after, ctx, result: verifyMigration(src, after, ctx) };
  } catch (error) {
    // 未预期异常（如核对函数抛错）：不让已建副本泄漏，也不吞原异常；正常返回的 staged 仍由调用方清理。
    if (staged) discardStagedDir(staged.destDir);
    throw error;
  }
}
function main() {
  const sourceDir = process.argv[2] ?? DEFAULT_SRC;
  let r;
  try {
    r = preflight({ sourceDir });
    console.log(`源库（只读打开，绝不写入）：${join(sourceDir, DB_NAME)}　参考 mtime:size＝${refOf(sourceDir)}`);
    if (r.staged) console.log(`副本（实际打开的就是它）：${r.staged.dbPath}\n  拷入：${r.staged.copied.join(', ')}`);
    const stop = { refused: [2, '无法判定：前提不成立'], unreadable: [4, '源库不可读（WAL / -shm 被占用），请停机后重跑'], torn: [3, '副本不完整，请停机后重跑'] }[r.status];
    if (stop) { console.error(`✘ ${stop[1]}\n  证据：${r.reason}`); process.exitCode = stop[0]; return; }
    if (r.status === 'migration-error') { console.error(`✘ 不符：迁移在副本上抛错——${r.reason}`); process.exitCode = 1; return; }
    console.log(`版本：源库 v${r.src.version}｜副本迁移前 v${r.copyBefore.version}｜迁移后 v${r.after.version}`);
    console.log(`行数：源库 ${r.src.items.length}｜副本迁移前 ${r.copyBefore.n}｜迁移后 ${r.after.items.length}`);
    const mark = { [PASS]: '✔', [FAIL]: '✘', [UNKNOWN]: '？', [NA]: '—' };
    for (const c of r.result.checks) console.log(`  ${mark[c.state]} ${c.name} — ${c.detail}`);
    const { state, failed, unknown } = r.result;
    console.log(state === PASS ? '✔ 通过：迁移可以安全发生（「不适用」项不计入）' : state === FAIL ? `✘ 不符：${failed.length} 项核对不过（副本已过 integrity_check，不是拷贝问题）` : `？ 无法判定：${unknown.length} 项该判却缺依据，不算绿`);
    process.exitCode = state === PASS ? 0 : state === FAIL ? 1 : 2;
  } finally {
    // 所有已创建副本的路径（含返回前的 normal 路径与意外抛错）都在这里清掉；清理失败只报诊断，不改原退出码、不抛。
    const cleanupError = discardStagedDir(r?.staged?.destDir);
    if (cleanupError) {
      try { console.error(`（提示：临时副本清理失败：${r.staged.destDir}：${cleanupError.message}）`); } catch { /* 保留原退出码与诊断输出 */ }
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
