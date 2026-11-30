/**
 * 记忆写入 —— 校验、对齐、落库。
 *
 * 六道校验，每一道都对应一次真实的失败：
 * 1. title ≤60 字        —— 长了塞不进标题层
 * 2. title 自包含        —— "这个用 pnpm" 三个月后没人知道指什么
 * 3. evidence 非空       —— 无出处不成记忆
 * 4. kind / sourceType   —— 枚举外的值说明调用方搞错了
 * 5. trust 由来源推导    —— 不接受调用方指定，这是地基
 * 6. supports 必须显式给 —— 空数组=明确不服务任何任务，不是"忘了填"
 *
 * @module mind/memory
 */
import { randomUUID } from 'node:crypto';
import { bigrams, parseScope, scopeKey, bumpOrphanIfUnknown } from './db.js';
import { POLARITIES } from './maturity.js';

/** 内容类型。与「四库」不同：它不是存储分区，只是内容的形态。 */
export const KINDS = ['fact', 'preference', 'decision', 'lesson', 'method', 'tool'];

/** 允许的来源类型。只有 verified 配 A 档。 */
export const SOURCE_TYPES = ['verified', 'user-stated', 'observed', 'external', 'inferred', 'imported'];

/**
 * 写入来源**声明**（不是校验策略）。
 *
 * `extract`：提炼/对话内产出 —— 新知识，必须回答"错了会怎样"
 * `manual` ：工具面手写 —— 同样要有反事实
 * `event`  ：事件流（`mind/*`）—— 历史/外部产物，本来就没有这个字段
 */
export const ORIGINS = ['extract', 'manual', 'event'];

/**
 * 来源 → 权威档。**没有东西因为"看起来权威"就自动可信**：
 * 用户说的会记错（B），外部拿来的未必对（C），模型推的更不用说（C）。
 * 只有在本项目里实际验证过（verified）才是 A。
 */
const TRUST_OF = {
  verified: 'A',
  'user-stated': 'B',
  observed: 'B',
  external: 'C',
  imported: 'C',
  inferred: 'C',
};

const DEICTIC = /(这个|那个|它|它们|上面|刚才|前面说的|该|此|其)/;
const TITLE_MAX = 60;
const EVIDENCE_MAX = 50;

/**
 * @typedef {object} WriteInput
 * @property {string} [id]             重放时指定 id（保证幂等）
 * @property {boolean} [skipDedup]     重放模式：不做 Jaccard 合并
 * @property {string} kind
 * @property {string} title
 * @property {string} [body]
 * @property {string} sourceType
 * @property {string} evidence
 * @property {string} [evidence]
 * @property {string} [ifWrong]        反事实：这条若是错的，哪个具体行为会不同（必填）
 * @property {string} [sourceRef]      定位（路径/命令/URL），不受 50 字限制
 * @property {string} [scope]          'org' | 'project:x' | 'member:x:y'
 * @property {string} [owner]
 * @property {string[]} supports       服务哪些 intent，必须显式给（可空数组）
 * @property {string[]} [derivedFrom]  由哪些条目归纳而来
 * @property {boolean} [pinned]        「用户说这条别忘」：只有 `=== true` 才钉住（不信任真值）
 * @property {string} [outcome]        success|failure|corrected|null
 * @property {string} [precondition]
 * @property {string} [exception]
 * @property {string[]} [steps]
 * @property {string} [toolVersion]
 * @property {number} [toolVerifyAt]   工具复验期（毫秒时间戳）；过期只标 stale，不降成熟度
 * @property {number} [now]
 */

/**
 * `search_text` 的生产侧派生函数（唯一一份）。
 *
 * 抽出来的理由：它是**派生列**，索引层与查询层都靠它。派生逻辑一旦内联在多处，
 * 就会出现"一处改了另一处没改，而且不报错"——这个仓库已经栽过七次。
 * 测试也用它比对存储值，不再在测试里重写一遍（重写就是又造一处两套实现）。
 *
 * @param {string} title
 * @param {string} body
 * @returns {string}
 */
export function searchTextOf(title, body) {
  return bigrams(`${title} ${body}`);
}

/**
 * 写入一条。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {WriteInput} input
 * @returns {{ok:boolean, id?:string, action?:string, trust?:string, reason?:string}}
 */
export function write(db, input) {
  const bad = validate(input);
  if (bad) return { ok: false, action: 'rejected', reason: bad };

  // 重放模式：调用方指定 id。已存在就视为已应用（幂等），不重复写、也不合并。
  if (input.id) {
    const exist = db.prepare('SELECT id, trust FROM b_items WHERE id = ?').get(input.id);
    if (exist) return { ok: true, id: input.id, action: 'exists', trust: exist.trust };
  }

  const now = input.now ?? Date.now();
  const title = input.title.trim();
  const trust = TRUST_OF[input.sourceType];

  // 正常写入才做 Jaccard 合并。重放不能合并——事件说新增两条就是两条。
  //
  // ⚠ **带证据的条目不合并**（2026-11-30）：合并只更新 body/updated_at，会把
  // `derived_from` 静默丢掉。现场实证：先写一条同标题的 lesson（无证据）、再写一条带
  // 两条 supports 边的同名 lesson → 返回 `action:'merged'`，库里 `derived_from` 仍是 `[]`。
  // 成熟度是**算的**，丢证据边 = 那条结论永远停在「单次观察」，而且没有任何报错。
  // Jaccard 0.9 只拦得住"几乎逐字相同"，挡不住"同一个标题、不同证据"——
  // 而后者恰恰是「观察补强成结论」的正常写法。宁可多一条，不许把证据吃掉。
  const hasEdges = Array.isArray(input.derivedFrom) && input.derivedFrom.length > 0;
  if (!input.skipDedup && !hasEdges) {
    const dup = findDuplicate(db, title);
    if (dup) {
      db.prepare(`
        UPDATE b_items
           SET body = CASE WHEN length(body) < length(?) THEN ? ELSE body END,
               updated_at = ?
         WHERE id = ?
      `).run(input.body ?? '', input.body ?? '', now, dup.id);
      return { ok: true, id: dup.id, action: 'merged', trust: dup.trust };
    }
  }

  const id = input.id ?? `i_${randomUUID().slice(0, 8)}`;
  const body = input.body ?? title;
  const scope = parseScope(input.scope);          // 外部仍是字符串，落库只有两列
  db.prepare(`
    INSERT INTO b_items
      (id, kind, title, body, search_text, owner, scope_kind, scope_id, source_type, trust,
       evidence, source_ref, state, pinned, supports, derived_from, outcome, if_wrong,
       precondition, exception, steps, tool_version, tool_verify_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    id, input.kind, title, body, searchTextOf(title, body),
    input.owner ?? 'lead', scope.kind, scope.id,
    input.sourceType, trust, input.evidence, input.sourceRef ?? null,
    // 钉住：只有明确写入 true 才算钉住（**不信任真值**——"false" 字符串会变成钉住）。
    // 它是「用户说这条别忘」的唯一载体，标题层据此渲染「你钉住的」。
    input.pinned === true ? 1 : 0,
    JSON.stringify(input.supports ?? []),
    JSON.stringify(input.derivedFrom ?? []),
    input.outcome ?? null,
    input.ifWrong ?? null,
    input.precondition ?? null, input.exception ?? null,
    JSON.stringify(input.steps ?? []), input.toolVersion ?? null,
    input.toolVerifyAt ?? null,
    now, now,
  );

  indexVocab(db, {
    scope: scopeKey(scope.kind, scope.id),
    kind: input.kind,
    toolVersion: input.toolVersion,
    // `owner` 是现成列：`project:<id>` 时推出这条岗位级经验属于哪个项目（见 vocabScopes）
    project: projectOfOwner(input.owner ?? 'lead'),
  });
  // 写侧引用校验：岗位级条目的 post_id 若还没登记，记一笔无主（O(1) 点查 + 一次 upsert）
  bumpOrphanIfUnknown(db, scope, now);
  return { ok: true, id, action: 'added', trust };
}

/**
 * @param {WriteInput} input
 * @returns {string|null}
 */
function validate(input) {
  if (!input) return 'input 为空';
  if (!KINDS.includes(input.kind)) return `kind 不在枚举内: ${input.kind}`;
  if (typeof input.title !== 'string' || !input.title.trim()) return 'title 为空';
  const title = input.title.trim();
  if (title.length > TITLE_MAX) return `title 超过 ${TITLE_MAX} 字`;
  if (DEICTIC.test(title)) return 'title 含指代词，不自包含';
  if (!SOURCE_TYPES.includes(input.sourceType)) return `sourceType 不在枚举内: ${input.sourceType}`;
  if (!input.evidence || !input.evidence.trim()) return '缺 evidence（无出处不成记忆）';
  if (input.evidence.length > EVIDENCE_MAX) return `evidence 超过 ${EVIDENCE_MAX} 字（长内容请放 sourceRef）`;
  if (!Array.isArray(input.supports)) return 'supports 必须显式给（可为空数组）';
  // `lesson` 必须显式给 scope（post:<id> 或 seat:<id>）。
  // 不从 owner 推（owner 是"谁创建的"，不是岗位），也不从席位反查（要挑一个席位）——
  // 那两条自动路都是"第二处真相来源"，和 ifWrong 同姿态：默认要求，不猜，不假默认。
  if (input.kind === 'lesson' && (input.scope === undefined || input.scope === null || input.scope === '')) {
    return 'lesson 必须显式指定 scope（post:<id> 或 seat:<id>）';
  }
  // `ifWrong` 的闸**由来源推出，不由调用方声明要不要校验**（和 trust 同构）。
  //   调用方只声明事实"我从哪条路径来"（origin），规则在这里：
  //     origin === 'event' → 事件流送来的是历史/外部产物，不要求
  //     其余（含未声明，默认 'extract'）→ 必填
  // 这样就没有"传个 false 把闸关掉"的旁路：想关闸必须冒称自己来自事件流。
  if (input.origin !== undefined && !ORIGINS.includes(input.origin)) {
    return `origin 不在枚举内: ${input.origin}`;
  }
  const needIfWrong = (input.origin ?? 'extract') !== 'event';
  if (needIfWrong && (typeof input.ifWrong !== 'string' || !input.ifWrong.trim())) {
    return '缺 ifWrong（填不出说明这条不重要）';
  }
  const badEdges = validateDerivedFrom(input.derivedFrom);
  if (badEdges) return badEdges;
  return null;
}

/**
 * 几乎逐字相同才合并。文字相似不等于同义，所以这里只判 ≥0.9。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} title
 */
function findDuplicate(db, title) {
  const target = new Set(bigrams(title).split(' ').filter(Boolean));
  if (target.size === 0) return null;
  const probe = [...target].slice(0, 4).map((b) => `"${b}"`).join(' OR ');
  let rows;
  try {
    rows = db.prepare(`
      SELECT i.id, i.search_text, i.trust
      FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
      WHERE b_fts MATCH ? AND i.state = 'active' LIMIT 20
    `).all(probe);
  } catch {
    return null;
  }
  for (const r of rows) {
    const other = new Set(String(r.search_text).split(' ').filter(Boolean));
    if (jaccard(target, other) >= 0.9) return r;
  }
  return null;
}

/**
 * @param {Set<string>} a
 * @param {Set<string>} b
 */
function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 坐标系的 **scope 投影**（纯函数，`b_vocab` 与 `b_orphan_scope` 共用）。
 *
 * 为什么一条 `post:`（岗位级）条目要**同时**记进 `project:<该项目>`：`viewerScopes` 只给
 * 「org + 本项目 + 本席位 + 所属岗位」。栖息在某个项目里的会话**通常没绑席位**，
 * 于是它看不见任何 `post:` 条目——而「成员的经验积累」恰恰是岗位级的。
 * 现场实测（2026-11-30 真库）：27 条岗位级记忆在只有项目作用域的视图里**一条都数不到**，
 * 目录层显示"记忆存量"却把最大的一块漏掉。
 *
 * 反过来**不**把 `project:` 记进 `post:`：项目内的事不该泄露到别的项目。
 *
 * ⚠ 这条派生只作用于**计数表**（可重算）；`b_items.scope_*` 仍是唯一权威，
 * 回滚就是跑一次 `rebuildVocab` / `rebuildOrphans`。
 *
 * @param {{kind:string, id:string}} scope
 * @param {string|null} [project] `post:` 条目所属项目（由 `owner` 为 `project:<id>` 时推出）
 * @returns {{kind:string, id:string}[]} 至少含它自己
 */
export function vocabScopes(scope, project) {
  const p = typeof project === 'string' ? project.trim() : '';
  if (scope.kind !== 'post' || !scope.id || !p) return [scope];
  return [scope, { kind: 'project', id: p }];
}

/**
 * `owner` → 项目 id。只认 `project:<id>`（其余 = 不属于任何项目）：
 * `owner` 是现成的列，不为此加新列——加了就是第二份"这条属于哪个项目"的真相。
 * @param {string} [owner]
 * @returns {string|null}
 */
export function projectOfOwner(owner) {
  const m = /^project:(.+)$/.exec(String(owner ?? '').trim());
  return m ? m[1] : null;
}

/**
 * 坐标系增量维护：写入时 +1，退役时 -1。不重算、不扫表。
 * @param {{scope?:string, kind:string, toolVersion?:string, tags?:string[]}} item
 * @param {number} [delta=1]
 */
export function indexVocab(db, item, delta = 1) {
  const scope = parseScope(item.scope);
  const upsert = db.prepare(`
    INSERT INTO b_vocab(scope_kind, scope_id, dim, value, cnt) VALUES(?,?,?,?,?)
    ON CONFLICT(scope_kind, scope_id, dim, value) DO UPDATE SET cnt = cnt + excluded.cnt
  `);
  try {
    // 每个投影 scope 各记一次（岗位级额外投影到它所属项目，见 vocabScopes）
    for (const s of vocabScopes(scope, item.project)) {
      upsert.run(s.kind, s.id, 'type', item.kind, delta);
      if (item.kind === 'tool' && item.toolVersion) {
        upsert.run(s.kind, s.id, 'tag', item.toolVersion, delta);
      }
      for (const t of item.tags ?? []) upsert.run(s.kind, s.id, 'tag', t, delta);
    }
  } catch {
    // 计数表只是索引，坏了不影响主流程
  }
}

/**
 * 来源 → 权威档。**导出给事件路径共用**：
 * 两条写入路径（write / replay）必须用同一套推导，否则 payload 可以自称 A 档。
 * @param {string} sourceType
 * @returns {'A'|'B'|'C'}
 */
export function trustOf(sourceType) {
  return TRUST_OF[sourceType] ?? 'C';
}

/**
 * 状态变更：退役 / 取代。**不做物理删除**——删了就不能回滚。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @param {'retired'|'superseded'|'disputed'|'active'} state
 * @returns {{ok:boolean, reason?:string}}
 */
export function setState(db, id, state) {
  const row = db.prepare('SELECT id, state FROM b_items WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'not_found' };
  db.prepare('UPDATE b_items SET state = ?, updated_at = ? WHERE id = ?')
    .run(state, Date.now(), id);
  return { ok: true };
}

/**
 * 校验并规范 derivedFrom 入参：**接受字符串数组与边对象数组混合**。
 *
 * 存储时保持原样（字符串仍是字符串），这样"边上有极性就用、没有才继承"的缺省规则
 * 在读取侧统一生效；如果把字符串归一化成 `{id, polarity:'neutral'}`，继承就被抹掉了。
 *
 * @param {unknown} list
 * @returns {string|null} 不合法时返回原因
 */
function validateDerivedFrom(list) {
  if (list === undefined) return null;
  if (!Array.isArray(list)) return 'derivedFrom 必须是数组';
  for (const e of list) {
    if (typeof e === 'string') {
      if (!e) return 'derivedFrom 里的 id 不能为空';
      continue;
    }
    if (!e || typeof e.id !== 'string' || !e.id) return 'derivedFrom 里的边必须是 {id, polarity?}';
    if (e.polarity !== undefined && !POLARITIES.includes(e.polarity)) {
      return `polarity 不在枚举内: ${e.polarity}`;
    }
  }
  return null;
}

/**
 * 取代：旧条转 superseded，新条记 derived_from。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} oldId
 * @param {WriteInput} patch
 * @returns {{ok:boolean, id?:string, superseded?:string, reason?:string}}
 */
export function supersede(db, oldId, patch) {
  const old = db.prepare('SELECT * FROM b_items WHERE id = ?').get(oldId);
  if (!old) return { ok: false, reason: 'not_found' };

  const res = write(db, {
    ...patch,
    scope: patch.scope ?? scopeKey(old.scope_kind, old.scope_id),
    owner: patch.owner ?? old.owner,
    // 更正通常不改变"错了会怎样"：patch 没给就继承旧条；旧条也没有（v4 前导入的）则要求调用方补
    ifWrong: patch.ifWrong ?? old.if_wrong ?? undefined,
    supports: patch.supports ?? JSON.parse(old.supports ?? '[]'),
    derivedFrom: [...new Set([...(patch.derivedFrom ?? []), oldId])],
  });
  if (!res.ok) return res;

  setState(db, oldId, 'superseded');
  return { ok: true, id: res.id, superseded: oldId };
}
