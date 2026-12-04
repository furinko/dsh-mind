/**
 * 记忆体检 —— 只读汇总，不修数据、不自动判错。
 *
 * 输入必须是已经打开的 DatabaseSync。本模块故意不接收路径、不调用 openIndex：
 * 打开库与迁移是调用方的生命周期职责，体检本身只执行 SELECT 和纯函数计算。
 *
 * @module mind/health
 */
import { orphans, scopeKey } from './db.js';
import { maturity } from './maturity.js';

const DAY_MS = 86_400_000;
const MAX_IDS = 20;

/** 所有诊断都保留总数，但只暴露前 20 个 id，避免健康报告反过来淹没上下文。 */
function diagnostic(values) {
  const all = [...values];
  return { count: all.length, ids: all.slice(0, MAX_IDS) };
}

/** 标题规范化只用于找重复组；不会改写库里的原标题。 */
function normalizeTitle(title) {
  return String(title ?? '').trim().toLowerCase().replace(/\s+/gu, '');
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareNumber(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 解析一条 derived_from。
 *
 * 坏 JSON / 非数组 / 坏数组元素都是数据诊断，不是运行异常：明确记到 malformed。
 * 数据库查询、orphans() 等运行异常则不捕获，直接响亮失败，绝不吞成 status=ok。
 */
function parseDerived(row) {
  let value;
  try {
    value = JSON.parse(row.derived_from ?? '[]');
  } catch {
    return { declared: true, malformed: true, entries: [] };
  }
  if (!Array.isArray(value)) return { declared: true, malformed: true, entries: [] };

  const entries = [];
  let malformed = false;
  for (const entry of value) {
    if (typeof entry === 'string' && entry) entries.push({ id: entry, polarity: null });
    else if (entry && typeof entry.id === 'string' && entry.id) {
      entries.push({ id: entry.id, polarity: entry.polarity ?? null });
    } else malformed = true;
  }
  return { declared: value.length > 0, malformed, entries };
}

/**
 * 轻量重复检测：只读取 live 条目，不扫描证据边、不计算成熟度。
 *
 * 返回全部重复组，组形状与 memoryHealth().duplicates.groups 完全一致：
 * `{scope, kind, title, n, ids}`。ids 按规范化 title、created_at、id 稳定排序并截到 20 个；
 * memoryHealth 会进一步把组数组截到 20，直接调用者可自行筛选或分页。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {{scope:string, kind:string, title:string, n:number, ids:string[]}[]}
 */
export function duplicateMemoryGroups(db) {
  const rows = db.prepare(`
    SELECT id, kind, title, scope_kind, scope_id, created_at
    FROM b_items WHERE state IN ('active','disputed') ORDER BY created_at, id
  `).all();
  const groups = new Map();

  rows.sort((a, b) => compareText(normalizeTitle(a.title), normalizeTitle(b.title))
    || compareNumber(Number(a.created_at), Number(b.created_at))
    || compareText(String(a.id), String(b.id)));

  for (const row of rows) {
    const title = normalizeTitle(row.title);
    // JSON 元组不是拼串：scope/kind/title 中即使含分隔符也不会发生碰撞。
    const key = JSON.stringify([row.scope_kind, row.scope_id, row.kind, title]);
    let group = groups.get(key);
    if (!group) {
      group = {
        scope: scopeKey(row.scope_kind, row.scope_id),
        kind: row.kind,
        title,
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push(row);
  }

  return [...groups.values()]
    .filter((group) => group.rows.length > 1)
    .sort((a, b) => compareText(a.title, b.title)
      || compareText(a.scope, b.scope)
      || compareText(a.kind, b.kind))
    .map((group) => ({
      scope: group.scope,
      kind: group.kind,
      title: group.title,
      n: group.rows.length,
      ids: group.rows.slice(0, MAX_IDS).map((row) => row.id),
    }));
}

/**
 * 汇总记忆健康。
 *
 * 口径：
 * - live = active + disputed；重复组只在 live 内找，且严格隔离 scope 与 kind。
 * - derivedFrom.rows 是声明过证据边的来源条目数；validEdges 是按来源/目标/极性去重的有效边数。
 * - missing / inactive / self / malformed 的 count 都是**去重后的来源条目数**；
 *   同一条目有多个同类坏边只报一次，invalid 再跨类别去重。
 * - 有效边必须指向另一个现存 active 条目；disputed 证据在这里同样属于 inactive。
 * - 成熟度只对带至少一条可解析证据边的 live 条目计算。
 * - 缺 ifWrong、stale tool、长期零命中都是诊断，不影响 summary.status。
 *
 * 数组均有界：每类 ids 最多 20；重复组与 orphan scope 也最多返回 20 组，
 * 总数分别由 count / n / items 保留。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{now?:number, zeroHitDays?:number}} [options]
 * @returns {object} 只含 JSON 原生值，JSON 往返不丢字段或数值。
 */
export function memoryHealth(db, { now = Date.now(), zeroHitDays = 30 } = {}) {
  if (!Number.isFinite(now)) throw new TypeError('memoryHealth: now 必须是有限毫秒时间戳');
  if (!Number.isFinite(zeroHitDays) || zeroHitDays < 0) {
    throw new TypeError('memoryHealth: zeroHitDays 必须是非负有限数');
  }
  const zeroHitCutoff = now - zeroHitDays * DAY_MS;
  if (!Number.isFinite(zeroHitCutoff)) throw new TypeError('memoryHealth: 零命中时间边界溢出');

  // SELECT * 是有意的：maturity() 需要 outcome/derived_from/steps，少列会静默算错。
  const rows = db.prepare('SELECT * FROM b_items ORDER BY created_at, id').all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const isLive = (row) => row.state === 'active' || row.state === 'disputed';

  // ── 1/2：存量与规范化标题重复组；轻量目录待办也复用同一实现。 ──────────
  const duplicateGroups = duplicateMemoryGroups(db);

  // ── 3：证据边。每条边只进入一个分类，优先 self → missing → inactive → valid。 ──
  let derivedRows = 0;
  let validEdges = 0;
  const validEdgeKeys = new Set();
  const missing = new Set();
  const inactive = new Set();
  const self = new Set();
  const malformed = new Set();
  const invalid = new Set();

  const concluded = new Set();
  const actionable = new Set();
  const staleEvidence = new Set();
  const refuted = new Set();
  let maturityEvaluated = 0;

  for (const row of rows) {
    const parsed = parseDerived(row);
    if (!parsed.declared) continue;
    derivedRows += 1;
    if (parsed.malformed) {
      malformed.add(row.id);
      invalid.add(row.id);
    }

    for (const edge of parsed.entries) {
      const targetId = edge.id;
      if (targetId === row.id) {
        self.add(row.id);
        invalid.add(row.id);
        continue;
      }
      const target = byId.get(targetId);
      if (!target) {
        missing.add(row.id);
        invalid.add(row.id);
        continue;
      }
      if (target.state !== 'active') {
        inactive.add(row.id);
        invalid.add(row.id);
        continue;
      }
      // 与 memory.js edgeKey 同口径：id + polarity 才是边身份；重复提交不增加有效边数。
      const edgeKey = JSON.stringify([row.id, targetId, edge.polarity]);
      if (!validEdgeKeys.has(edgeKey)) {
        validEdgeKeys.add(edgeKey);
        validEdges += 1;
      }
    }

    // 无证据的 live 条目不进入这份成熟度统计；observed/insufficient 不是体检异常。
    if (isLive(row) && parsed.entries.length > 0) {
      maturityEvaluated += 1;
      const result = maturity(row, (id) => byId.get(id));
      if (result.stage === 'concluded') concluded.add(row.id);
      if (result.stage === 'actionable') actionable.add(row.id);
      if (result.because === 'stale_evidence') staleEvidence.add(row.id);
      if (result.because === 'refuted') refuted.add(row.id);
    }
  }

  // ── 5/6/7/8：其余诊断，一律只读，不据此自动退役或删除。 ────────────────
  const disputed = rows.filter((row) => row.state === 'disputed').map((row) => row.id);
  const missingIfWrong = rows
    .filter((row) => isLive(row) && (typeof row.if_wrong !== 'string' || !row.if_wrong.trim()))
    .map((row) => row.id);
  const staleTools = rows
    .filter((row) => row.kind === 'tool'
      && Number(row.tool_verify_at) > 0 && Number(row.tool_verify_at) < now)
    .map((row) => row.id);
  const zeroHit = rows
    .filter((row) => isLive(row) && Number(row.hit_count) === 0
      && Number(row.created_at) <= zeroHitCutoff)
    .map((row) => row.id);

  // ── 9：唯一 orphan 口径来自 db.js；这里绝不另写反连接，也不重建投影。 ──
  const orphanRows = orphans(db)
    .map((row) => ({ kind: row.kind, id: row.id, n: Number(row.n) }))
    .sort((a, b) => compareNumber(b.n, a.n)
      || compareText(a.kind, b.kind) || compareText(a.id, b.id));
  const orphanItems = orphanRows.reduce((sum, row) => sum + row.n, 0);

  const active = rows.filter((row) => row.state === 'active').length;
  const retired = rows.filter((row) => row.state === 'retired').length;
  const superseded = rows.filter((row) => row.state === 'superseded').length;
  const attention = duplicateGroups.length > 0 || disputed.length > 0
    || orphanRows.length > 0 || invalid.size > 0;

  return {
    summary: {
      status: attention ? 'attention' : 'ok',
      all: rows.length,
      live: active + disputed.length,
      active,
      disputed: disputed.length,
      retired,
      superseded,
      duplicates: duplicateGroups.length,
      invalidEdges: invalid.size,
      orphans: orphanRows.length,
    },
    duplicates: {
      count: duplicateGroups.length,
      groups: duplicateGroups.slice(0, MAX_IDS),
    },
    derivedFrom: {
      rows: derivedRows,
      validEdges,
      invalid: diagnostic(invalid),
      missing: diagnostic(missing),
      inactive: diagnostic(inactive),
      self: diagnostic(self),
      malformed: diagnostic(malformed),
    },
    maturity: {
      evaluated: maturityEvaluated,
      concluded: diagnostic(concluded),
      actionable: diagnostic(actionable),
      staleEvidence: diagnostic(staleEvidence),
      refuted: diagnostic(refuted),
    },
    missingIfWrong: {
      ...diagnostic(missingIfWrong),
      diagnostic: true,
      note: '历史 event 条目可以合法缺少 ifWrong；仅提示，不自动判错。',
    },
    disputed: diagnostic(disputed),
    staleTools: { ...diagnostic(staleTools), diagnostic: true },
    zeroHit: {
      ...diagnostic(zeroHit),
      days: zeroHitDays,
      cutoff: zeroHitCutoff,
      diagnostic: true,
    },
    orphans: {
      count: orphanRows.length,
      items: orphanItems,
      scopes: orphanRows.slice(0, MAX_IDS),
    },
  };
}
