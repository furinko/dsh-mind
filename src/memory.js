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
import { analyzeText, indexTerms, parseScope, scopeKey, bumpOrphanIfUnknown } from './db.js';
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
  return indexTerms(`${title} ${body}`);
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
  const scope = parseScope(input.scope);          // 外部仍是字符串，落库只有两列

  // 正常写入才做 Jaccard 合并。重放与取代不能合并——它们都要求保留事件/新条目的身份。
  // 查重限定在同一 scope + kind；合并采用保守契约：集合取并集、可选标量只补空，
  // 双方都有不同标量值则明确 conflict。带 derivedFrom 不再绕过查重，否则每次补强证据
  // 都会新增一条同名结论；真正的新证据边由 mergeDuplicate 稳定并入，重复提交保持幂等。
  if (!input.skipDedup) {
    // 项目同岗协作时，标题相近可能只是两个成员在不同条件下分别实测，不能据此替成员合并。
    const dup = scope.kind === 'project_post'
      ? db.prepare(`SELECT * FROM b_items WHERE scope_kind='project_post' AND scope_id=? AND state='active'
          AND kind=? AND title=? AND body=? ORDER BY created_at, id LIMIT 1`)
        .get(scope.id, input.kind, title, input.body ?? title)
      : findDuplicate(db, title, input.kind, scope);
    if (dup) return mergeDuplicate(db, dup, input, now);
  }

  const id = input.id ?? `i_${randomUUID().slice(0, 8)}`;
  const body = input.body ?? title;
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
  // `lesson` 必须显式给 scope。
  // 不从 owner 推（owner 是"谁创建的"，不是岗位），也不从席位反查（要挑一个席位）——
  // 那两条自动路都是"第二处真相来源"，和 ifWrong 同姿态：默认要求，不猜，不假默认。
  if (input.kind === 'lesson' && (input.scope === undefined || input.scope === null || input.scope === '')) {
    return 'lesson 必须显式指定 scope（project_post、org、project:<id>、post:<id> 或 seat:<id>）';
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
 * 只有同一 scope + kind 的活跃条目可能重复；跨项目/席位/岗位与同项目不同内容类别都独立。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} title
 * @param {string} kind
 * @param {{kind:string, id:string}} scope
 */
/**
 * 判重保护用的词面提取：数字与拉丁词。
 *
 * 为什么要有这两道：字面相似度会把「同一个参数被改了值」判成同一条事实。
 * "订单超时 8000 毫秒" 与 "订单超时 12000 毫秒" 的 bigram 重合度很高（共享前缀够长），
 * 单看 ≥0.9 会走合并；而合并的语义是"同一件事补证据"，不是"新值取代旧值"。
 * 数值/拉丁词不同 ⇒ 这是两条会同时为真的不同断言（旧值与新值），该由 supersede 处理。
 */
const NUMBER_RE = /\d+(?:\.\d+)?/g;
const LATIN_RE = /[a-z][a-z0-9_.+-]*/g;

/**
 * @param {string} text
 * @returns {{numbers: string, latin: string}}
 */
function tokensOf(text) {
  const s = String(text).toLowerCase();
  return {
    numbers: [...new Set(s.match(NUMBER_RE) ?? [])].sort().join(','),
    latin: [...new Set(s.match(LATIN_RE) ?? [])].sort().join(','),
  };
}

function findDuplicate(db, title, kind, scope) {
  const target = new Set(analyzeText(title));
  if (target.size === 0) return null;
  const mine = tokensOf(title);
  const probe = [...target].slice(0, 4).map((b) => `"${b.replace(/"/g, '""')}"`).join(' OR ');
  let rows;
  try {
    rows = db.prepare(`
      SELECT i.*
      FROM b_fts JOIN b_items i ON i.rowid = b_fts.rowid
      WHERE b_fts MATCH ? AND i.state = 'active'
        AND i.scope_kind = ? AND i.scope_id = ? AND i.kind = ?
      LIMIT 20
    `).all(probe, scope.kind, scope.id, kind);
  } catch {
    return null;
  }
  for (const r of rows) {
    // 保护：数值不同（两边都有）⇒ 不同断言，不合并。
    const theirs = tokensOf(r.title);
    if (mine.numbers && theirs.numbers && mine.numbers !== theirs.numbers) continue;
    // 保护：拉丁词不同（两边都有）⇒ 不同断言（systemd 换成 pm2 / gameX 换成 gameY）。
    if (mine.latin && theirs.latin && mine.latin !== theirs.latin) continue;
    // 查重比较的是标题；search_text 还含正文，把正文长短混进标题相似度会漏掉同标题结论。
    const other = new Set(analyzeText(r.title));
    if (jaccard(target, other) >= 0.9) return r;
  }
  return null;
}

/**
 * 保守合并一条重复记忆。**先算完并确认无冲突，再执行唯一一次 UPDATE**。
 *
 * - evidence/sourceRef/ifWrong/outcome 等标量：相同可合并；旧值为空可补齐；双方不同则 conflict。
 * - supports/derivedFrom/steps：稳定并集；缺省或 [] 都表示“没有新增”，不是清除。
 * - pinned：remember 只能钉住，不能借合并取消已有钉住。
 * - body：相同或一方完整包含另一方才保留较完整文本；分叉正文明确 conflict。
 *
 * @returns {{ok:boolean, id:string, action:string, trust?:string, reason?:string}}
 */
function mergeDuplicate(db, old, input, now) {
  const conflict = (field) => ({
    ok: false, action: 'conflict', id: old.id,
    reason: `同 scope/kind 重复条目 ${old.id} 的 ${field} 冲突；未修改原条目`,
  });

  const merged = {};
  const scalars = [
    ['owner', 'owner', input.owner ?? 'lead'],
    ['sourceType', 'source_type', input.sourceType],
    ['evidence', 'evidence', input.evidence],
    ['sourceRef', 'source_ref', input.sourceRef],
    ['ifWrong', 'if_wrong', input.ifWrong],
    ['outcome', 'outcome', input.outcome],
    ['precondition', 'precondition', input.precondition],
    ['exception', 'exception', input.exception],
    ['toolVersion', 'tool_version', input.toolVersion],
    ['toolVerifyAt', 'tool_verify_at', input.toolVerifyAt],
  ];
  for (const [label, column, incoming] of scalars) {
    const existing = old[column];
    if (incoming === undefined || incoming === null || incoming === existing) {
      merged[column] = existing;
    } else if (existing === undefined || existing === null) {
      merged[column] = incoming;
    } else {
      return conflict(label);
    }
  }

  let body = old.body;
  if (input.body !== undefined && input.body !== null && input.body !== old.body) {
    if (old.body.includes(input.body)) {
      // 新正文已完整包含在旧正文里，保留旧值不丢任何文字。
    } else if (input.body.includes(old.body)) {
      body = input.body;
    } else {
      return conflict('body');
    }
  }
  const bodyChanged = body !== old.body;

  const oldSupports = storedArray(old, 'supports');
  const oldEdges = storedArray(old, 'derived_from');
  const oldSteps = storedArray(old, 'steps');
  if (!oldSupports) return conflict('supports（旧值不是合法数组）');
  if (!oldEdges) return conflict('derivedFrom（旧值不是合法数组）');
  if (!oldSteps) return conflict('steps（旧值不是合法数组）');
  if (input.steps !== undefined && input.steps !== null && !Array.isArray(input.steps)) {
    return conflict('steps');
  }

  const supports = stableUnion(oldSupports, input.supports ?? []);
  const derivedFrom = stableUnion(oldEdges, input.derivedFrom ?? [], edgeKey);
  const steps = stableUnion(oldSteps, input.steps ?? []);
  const edgeConflict = conflictingDirection(derivedFrom);
  if (edgeConflict) return conflict(`derivedFrom（${edgeConflict}）`);
  const pinned = input.pinned === true ? 1 : old.pinned;

  db.prepare(`
    UPDATE b_items
       SET body = ?, search_text = ?, source_ref = ?, pinned = ?, supports = ?, derived_from = ?,
           outcome = ?, if_wrong = ?, precondition = ?, exception = ?, steps = ?,
           tool_version = ?, tool_verify_at = ?, updated_at = ?
     WHERE id = ?
  `).run(
    body, searchTextOf(old.title, body), merged.source_ref, pinned,
    JSON.stringify(supports), JSON.stringify(derivedFrom), merged.outcome, merged.if_wrong,
    merged.precondition, merged.exception, JSON.stringify(steps),
    merged.tool_version, merged.tool_verify_at, now, old.id,
  );
  // 正文变了，旧向量描述的是旧内容：作废它（embed_model 一起清），让增量补算或下次回填重算。
  // 不清就会按旧正文算语义相似度，而且 embedMissing 只挑 embedding IS NULL，永远不会修。
  if (bodyChanged) {
    db.prepare('UPDATE b_items SET embedding = NULL, embed_model = NULL WHERE id = ?').run(old.id);
  }
  return { ok: true, id: old.id, action: 'merged', trust: old.trust };
}

/** 读取旧行的 JSON 数组；损坏/非数组返回 null，让合并响亮冲突而不是覆盖旧值。 */
function storedArray(row, column) {
  try {
    const value = JSON.parse(row[column] ?? '[]');
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 保留旧数组原顺序与原元素，只追加从未出现过的新值。 */
function stableUnion(existing, incoming, keyOf = (value) => JSON.stringify(value)) {
  const result = [...existing];
  const seen = new Set(existing.map(keyOf));
  for (const value of incoming) {
    const key = keyOf(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/** 字符串边与 {id} 都表示继承极性；显式 neutral/supports/refutes 则各自保留。 */
function edgeKey(edge) {
  return JSON.stringify([
    typeof edge === 'string' ? edge : edge.id,
    typeof edge === 'string' ? null : edge.polarity ?? null,
  ]);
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
 * `post:`（岗位级）条目标明所属项目时，额外投影进 `project:<该项目>`。
 * 这样只按项目统计时也能计入该项目的岗位经验，不必扩大正文的可见范围。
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
function projectOfOwner(owner) {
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
  return conflictingDirection(list);
}

/** 同一来源不允许同时声明两个不同的显式方向；返回原因或 null。 */
function conflictingDirection(list) {
  const directions = new Map();
  for (const e of list) {
    if (!e || typeof e === 'string' || e.polarity === undefined) continue;
    const seen = directions.get(e.id);
    if (seen !== undefined && seen !== e.polarity) {
      return `对同一来源 ${e.id} 声明了矛盾方向: ${seen} / ${e.polarity}`;
    }
    directions.set(e.id, e.polarity);
  }
  return null;
}

/**
 * 取代：旧条转 superseded，新条与旧条用 b_edges(kind='supersedes') 连接。
 * derived_from 只保留证据，不再混入取代关系，否则每条更正都会被体检误判为证据失效。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} oldId
 * @param {WriteInput} patch
 * @returns {{ok:boolean, id?:string, superseded?:string, reason?:string}}
 */
export function supersede(db, oldId, patch) {
  // 读旧条、查后继、判冲突、写新条必须在同一 IMMEDIATE 事务内，
  // 否则两个连接会同时看到 active 并各自分叉出一条活跃后继。
  db.exec('BEGIN IMMEDIATE');
  try {
    const old = db.prepare('SELECT * FROM b_items WHERE id = ?').get(oldId);
    if (!old) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'not_found' };
    }

    const input = {
      ...patch,
      // 更正继承用户明确指定的置顶；普通写入仍不继承旧值。
      pinned: patch.pinned === undefined ? old.pinned === 1 : patch.pinned,
      // 取代必须生成新 id；否则同标题更正可能 merged 回旧行，再把唯一一行标成 superseded。
      skipDedup: true,
      scope: patch.scope ?? scopeKey(old.scope_kind, old.scope_id),
      owner: patch.owner ?? old.owner,
      // 更正通常不改变"错了会怎样"：patch 没给就继承旧条；旧条也没有（v4 前导入的）则要求调用方补
      ifWrong: patch.ifWrong ?? old.if_wrong ?? undefined,
      supports: patch.supports ?? JSON.parse(old.supports ?? '[]'),
      // 证据边只表达证据；调用方显式给的 derivedFrom 保留，旧条关系改存 b_edges。
      derivedFrom: patch.derivedFrom ?? [],
    };
    const bad = validate(input);
    if (bad) {
      db.exec('ROLLBACK');
      return { ok: false, action: 'rejected', reason: bad };
    }

    if (old.state === 'superseded') {
      const successor = db.prepare(`
        SELECT i.* FROM b_edges e JOIN b_items i ON i.id = e.to_id
        WHERE e.from_id = ? AND e.kind = 'supersedes' AND i.state = 'active'
        ORDER BY i.created_at DESC, i.id DESC LIMIT 1
      `).get(oldId);
      db.exec('ROLLBACK');
      if (successor && sameCorrection(successor, input)) {
        return { ok: true, id: successor.id, superseded: oldId, action: 'exists' };
      }
      return {
        ok: false, action: 'conflict', id: oldId,
        reason: `条目 ${oldId} 已被更正；相同更正重试可幂等返回，不同内容属于竞争更正，未修改既有条目`,
      };
    }
    if (old.state !== 'active' && old.state !== 'disputed') {
      db.exec('ROLLBACK');
      return {
        ok: false, action: 'conflict', id: oldId,
        reason: `条目 ${oldId} 当前状态为 ${old.state}，不能更正（已退役条目拒绝复活）`,
      };
    }

    const res = write(db, input);
    if (!res.ok) {
      db.exec('ROLLBACK');
      return res;
    }

    setState(db, oldId, 'superseded');
    db.prepare(`
      INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES(?,?,'supersedes',1.0)
      ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
    `).run(oldId, res.id);
    db.exec('COMMIT');
    return { ok: true, id: res.id, superseded: oldId };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/** 同一旧条被更正后，比对重试入参与既有活跃后继最终会落成的字段。 */
function sameCorrection(row, input) {
  const title = input.title.trim();
  const scope = parseScope(input.scope);
  return row.kind === input.kind
    && row.title === title
    && row.body === (input.body ?? title)
    && row.source_type === input.sourceType
    && row.evidence === input.evidence
    && row.source_ref === (input.sourceRef ?? null)
    && row.if_wrong === input.ifWrong
    && row.outcome === (input.outcome ?? null)
    && row.precondition === (input.precondition ?? null)
    && row.exception === (input.exception ?? null)
    && row.tool_version === (input.toolVersion ?? null)
    && row.tool_verify_at === (input.toolVerifyAt ?? null)
    && row.scope_kind === scope.kind
    && row.scope_id === scope.id
    && row.owner === input.owner
    && row.pinned === (input.pinned === true ? 1 : 0)
    && row.supports === JSON.stringify(input.supports)
    && row.derived_from === JSON.stringify(input.derivedFrom)
    && row.steps === JSON.stringify(input.steps ?? []);
}


/**
 * 把 N 条旧条收敛成 1 条新条（巩固的落点）。
 *
 * 与 `supersede` 的差别：`supersede` 是"一条换一条"，这里是"多条归纳成一条"。
 * 新条的 `derived_from` 记的是**证据来源**（这几条），`b_edges` 记的是**取代关系**——
 * 两者不混，否则体检会把"被取代"误判成"证据失效"。
 *
 * 不做自动裁决：调用方必须先确认这几条说的是同一件事（见 `findMergeCandidates`）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ids:string[]} & WriteInput} spec
 * @returns {{ok:boolean, id?:string, superseded?:string[], reason?:string}}
 */
export function consolidate(db, { ids, ...patch }) {
  if (!Array.isArray(ids) || ids.length === 0) return { ok: false, reason: '至少给一条 ids' };
  const olds = ids.map((id) => db.prepare('SELECT * FROM b_items WHERE id = ?').get(id));
  const missing = ids.filter((id, i) => !olds[i]);
  if (missing.length) return { ok: false, reason: `条目不存在：${missing.join(', ')}` };
  const first = olds[0];

  db.exec('BEGIN');
  try {
    const res = write(db, {
      ...patch,
      // 归纳必须生成新 id：否则同标题会被合并回旧行，再把唯一一行标成 superseded。
      skipDedup: true,
      scope: patch.scope ?? scopeKey(first.scope_kind, first.scope_id),
      owner: patch.owner ?? first.owner,
      derivedFrom: ids,
    });
    if (!res.ok) {
      db.exec('ROLLBACK');
      return res;
    }
    const mark = db.prepare("UPDATE b_items SET state = 'superseded', updated_at = ? WHERE id = ?");
    const edge = db.prepare(`
      INSERT INTO b_edges(from_id, to_id, kind, weight) VALUES(?,?,'supersedes',1.0)
      ON CONFLICT(from_id, to_id, kind) DO UPDATE SET weight = 1.0
    `);
    const now = Date.now();
    for (const id of ids) {
      mark.run(now, id);
      edge.run(id, res.id);
    }
    db.exec('COMMIT');
    return { ok: true, id: res.id, superseded: ids };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }}
