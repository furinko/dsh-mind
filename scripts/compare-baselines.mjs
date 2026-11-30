/**
 * 停机对账：比对两份基准快照（停机前 vs 重启后）。
 * 跑法：node scripts/compare-baselines.mjs <before.json> <after.json>
 * 退出码：0 全绿｜1 有不符项｜64 用法错误。
 *
 * **为什么它必须在仓库里**：它的输出是"这次迁移安不安全"的**唯一判断依据**。
 * 一个住在仓库外、没有测试、只被"跑过一次没报错"验证过的脚本，不该承担这个判断——
 * 2026-11 那次迁移，它把 vocab 两种历史编码拼串比，报了一条不存在的差异（假红）。
 * 判据只认数据，不认文件 mtime：库是活的，mtime 不构成证据。
 *
 * 输入两种格式都读（键归一与指纹计算都走 `verify-shared.mjs`，与预检同一份实现）：
 *   v1  { userVersion, items:<条数>, itemsHash, vocab:{'scope|dim|value':cnt}, tables, counts }
 *   v2  { schema:2, userVersion, items:[{id,title,state,scopeKind,scopeId,updatedAt}], vocab:[…], tables, counts }
 * v2 能指出"差在哪个 id"；v1 只有条数与整体指纹。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ITEM_FIELDS, itemsMultisetHash, legacyMultisetHash, vocabDiff, vocabToMap } from './verify-shared.mjs';

const KEY_TABLES = ['b_items', 'b_vocab', 'b_watermark'];
const NEW_TABLES = ['b_posts', 'b_orphan_scope'];
/** 历史基准（仓库外那套 采集器）把指纹存成裸 hex：按它的算法签名认。 */
const LEGACY_ALGO = 'legacy-join-sha256/v0';
const SHARED_ALGO = 'json-lines-sha256/v1';

/** 指纹归一：裸字符串 = 历史算法；对象 = 自带 algo。**不同 algo 的值绝不互比。** */
const normHash = (v) => (!v ? null : typeof v === 'object' ? v : { algo: LEGACY_ALGO, value: String(v) });

/** 一侧能提供的所有口径：有逐条数据就能同时给出两套算法，否则只能用它存档里那个。 */
const hashesOf = (b) => {
  const out = [];
  if (Array.isArray(b.items)) {
    out.push({ algo: SHARED_ALGO, value: itemsMultisetHash(b.items) }, { algo: LEGACY_ALGO, value: legacyMultisetHash(b.items) });
  }
  for (const h of [normHash(b.itemsHashLegacy), normHash(b.itemsHash)]) if (h && !out.some((x) => x.algo === h.algo)) out.push(h);
  return out;
};

/** 逐条差异：先按 id 配对，再逐字段比（这样"差在哪个 id"能直接说出口）。 */
function itemDiffs(was, now) {
  const a = new Map(was.map((i) => [i.id, i]));
  const b = new Map(now.map((i) => [i.id, i]));
  const diffs = [];
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y) { diffs.push(`缺 ${id}`); continue; }
    const bad = ITEM_FIELDS.filter((f) => String(x[f] ?? '') !== String(y[f] ?? ''));
    if (bad.length) diffs.push(`${id}: ${bad.map((f) => `${f} ${JSON.stringify(x[f])}→${JSON.stringify(y[f])}`).join('，')}`);
  }
  for (const id of b.keys()) if (!a.has(id)) diffs.push(`多 ${id}`);
  return diffs;
}

/** 比对两份基准 → { ok, rows:[{ok,item,detail}] }。纯函数，测试可直接喂对象。 */
export function compareBaselines(before, after) {
  const out = [];
  const add = (ok, item, detail) => out.push({ ok, item, detail });
  const aItems = Array.isArray(before.items) ? before.items : null;
  const bItems = Array.isArray(after.items) ? after.items : null;
  const aN = aItems ? aItems.length : Number(before.items);
  const bN = bItems ? bItems.length : Number(after.items);

  // 这一项判的是「迁移**发生了没有**」（v3 基准跑完必须离开 v3），不是「迁到了哪一级」。
  // 所以用**下限**而不是等号：梯子每加一级就要改一次常量，而那种改法会让"没迁"和"迁到了旧一级"
  // 都变成同一条红——两者其实是不同的事。精确版本由 preflight 的版本项负责。
  // ⚠ `SCHEMA_VERSION` 再加一级时：**只改 `scripts/preflight-migrate.mjs`，不要改这里**。
  //   把本行改回等号 = 把"迁移发生了没有"重新绑成"迁到了哪一级"，两件事又混成一条红。
  const migrated = Number(after.userVersion) >= 8;
  add(migrated, 'user_version 已离开 v3（≥ v8）', `v${before.userVersion} → v${after.userVersion}${Number(before.userVersion) >= 8 ? '　⚠ before 已不是 v3：这份可能不是停机前采的' : ''}`);
  add(aN === bN, 'b_items 条数不变', `${aN} → ${bN}`);

  if (aItems && bItems) {
    const same = itemsMultisetHash(aItems) === itemsMultisetHash(bItems);
    add(same, '逐条内容指纹（id/title/state/scope/updated_at）', same ? '完全一致' : `${itemsMultisetHash(aItems).slice(0, 16)} → ${itemsMultisetHash(bItems).slice(0, 16)}`);
    const diffs = itemDiffs(aItems, bItems);
    add(!diffs.length, '逐条 id 与字段一致', diffs.length ? diffs.slice(0, 3).join('；') : `${aN} 条逐条相同`);
  } else {
    // 至少有一侧没有逐条数据：找一个**共同算法**再比（有逐条数据的一侧能给出两套算法）。
    // 找不到共同算法 → 「口径不一致」：那是判不了，不是判为坏（今天的假红就是这么来的）。
    const ah = hashesOf(before);
    const bh = hashesOf(after);
    const common = ah.find((a) => bh.some((b) => b.algo === a.algo));
    if (!common) {
      out.push({ ok: false, algo: true, item: '逐条内容指纹', detail: `口径不一致（${ah.map((a) => a.algo).join(' / ') || '无'} vs ${bh.map((b) => b.algo).join(' / ') || '无'}）——不拿两种算法互比，请用同一采集器重采` });
    } else {
      const other = bh.find((b) => b.algo === common.algo);
      add(common.value === other.value, `逐条内容指纹（${common.algo}）`,
        common.value === other.value ? '完全一致' : `${common.value.slice(0, 16)} → ${other.value.slice(0, 16)}`);
    }
  }

  const aV = vocabToMap(before.vocab);
  const bV = vocabToMap(after.vocab);
  const vd = vocabDiff(aV, bV);
  add(!vd.length, 'b_vocab 逐 (scope,dim,value) 计数（两种编码已归一）', vd.length ? vd.slice(0, 3).map((d) => d.text).join('；') : `${aV.size} 项相同`);

  const removed = (before.tables ?? []).filter((t) => !(after.tables ?? []).includes(t));
  add(!removed.length, '没有表消失', removed.length ? `消失: ${removed.join(', ')}` : '无');
  for (const t of KEY_TABLES) add(before.counts?.[t] === after.counts?.[t], `${t} 行数不变`, `${before.counts?.[t]} → ${after.counts?.[t]}`);

  // 新表：**存在**与**0 行**分开报——表不存在时计数 0 不许顶替它
  for (const t of NEW_TABLES) {
    const has = Object.prototype.hasOwnProperty.call(after.counts ?? {}, t);
    add(has, `${t} 表存在`, has ? `存在（${after.counts[t]} 行）` : '表不存在——迁移没建出这张表');
    add(has && Number(after.counts[t]) === 0, `${t} 为 0 行`, has ? `${after.counts[t]} 行` : '表不存在，计数无从谈起');
  }
  // **两侧必须来自同一个库**：不同库的快照可以一路自洽（指纹、vocab 都能对上），
  // 那样对出来的"全绿"什么也不证明。这是"判不了"，不是"判为坏"。
  const aSrc = before.source ?? null;
  const bSrc = after.source ?? null;
  // 同一个文件可能有两种写法（`C:\a\b.db` vs `C:/a/b.db`）——**先归一化再比**，
  // 否则又是一次"假红"（同一份数据，两种编码）。Windows 上再忽略大小写。
  const normPath = (p) => {
    const s = resolve(String(p)).replace(/\\/g, '/');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  if (!aSrc || !bSrc) add(true, '两侧来自同一个库', '一侧没记 source（旧格式）——只能人工确认');
  else if (normPath(aSrc) === normPath(bSrc)) add(true, '两侧来自同一个库', aSrc);
  else out.push({ ok: false, source: true, item: '两侧来自同一个库', detail: `${aSrc} vs ${bSrc}——不是同一个库，不能对账` });

  const failed = out.filter((r) => !r.ok && !r.algo && !r.source);
  const algoMismatch = out.some((r) => r.algo);
  const sourceMismatch = out.some((r) => r.source);
  // 优先级：真不符 > 判不了（不是同一个库 > 口径不一致）> 通过
  const state = failed.length ? 'fail' : sourceMismatch ? 'source-mismatch' : algoMismatch ? 'algo-mismatch' : 'pass';
  return { state, ok: state === 'pass', rows: out };
}

function main() {
  const [beforePath, afterPath] = process.argv.slice(2);
  if (!beforePath || !afterPath) {
    console.error('用法: node scripts/compare-baselines.mjs <before.json> <after.json>');
    process.exitCode = 64; return;
  }
  const before = JSON.parse(readFileSync(beforePath, 'utf8'));
  const after = JSON.parse(readFileSync(afterPath, 'utf8'));
  const r = compareBaselines(before, after);
  console.log(`before: ${before.capturedAt ?? '?'}  (${beforePath})`);
  console.log(`after : ${after.capturedAt ?? '?'}  (${afterPath})`);
  for (const row of r.rows) console.log(`  ${row.ok ? '✔' : '✘'} ${row.item} — ${row.detail}`);
  const bad = r.rows.filter((x) => !x.ok).length;
  console.log(r.state === 'pass' ? '✔ 迁移后数据与停机前基准一致'
    : r.state === 'fail' ? `✘ ${bad} 项不符`
      : r.state === 'source-mismatch' ? '？ 判不了：两份基准不是同一个库（见上）——不能对账，请对同一个库重采'
        : '？ 口径不一致：没法判（不是判为坏）——用同一采集器重采，别拿两种算法互比');
  process.exitCode = r.state === 'pass' ? 0 : r.state === 'fail' ? 1 : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
