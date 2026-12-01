/**
 * 索引层 —— 可丢弃的读模型。
 *
 * v2 表结构：从「四库分表」改为「一张 b_items + kind 视图」，从「遗忘」改为「状态 + 体检」。
 * 权威数据在宿主 session 里；这里只有从 `mind/*` 事件重放出来的派生结构。
 *
 * @module mind/db
 */
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 10;

/** scope 的种类。`org` 全局；`project` 项目内；`seat` 席位私有；`post` 岗位级（跨项目）。 */
export const SCOPE_KINDS = ['org', 'project', 'seat', 'post'];

/**
 * 把外部字符串 scope 解析成 (scope_kind, scope_id) 两列。
 *
 * 字符串只是入口写法与展示写法，**库里不存它**——存了就会两套编码并存，
 * 改名要全表改写，还会出现「owner 与 scope 互相矛盾却没人报错」的记录。
 *
 * @param {string} [scope]
 * @returns {{kind:string, id:string}}
 * @throws 形态未知时抛错（宁可响亮失败，不按 org 兜底——那等于静默放宽可见性）
 */
export function parseScope(scope) {
  const s = String(scope ?? 'org').trim() || 'org';
  if (s === 'org') return { kind: 'org', id: '' };
  const i = s.indexOf(':');
  if (i <= 0) throw new Error(`未知 scope 形态: ${s}`);
  const head = s.slice(0, i);
  const id = s.slice(i + 1);
  if (!id) throw new Error(`scope 缺少 id: ${s}`);
  if (head === 'project' || head === 'seat' || head === 'post') return { kind: head, id };
  if (head === 'member') return { kind: 'seat', id };   // 旧名，等价于席位私有
  throw new Error(`未知 scope 形态: ${s}`);
}

/**
 * 两列拼回展示用的字符串。
 * @param {string} kind
 * @param {string} id
 * @returns {string}
 */
export function scopeKey(kind, id) {
  return kind === 'org' ? 'org' : `${kind}:${id}`;
}

/**
 * `b_intents`（任务载体）的**唯一一份定义**：新建库与 v8 → v9 重建共用同一份，
 * 不写两遍——两份 DDL 就是"哪份才是真的"这个问题的第二次发作。
 *
 * 12 物理列 = 8 业务列（title / criteria / seat_id / state / result / child_session_id /
 * last_error / submit_token）+ `id` + `submit_auth` + 两个时间戳。
 *
 * 命名纪律：`b_seats.session_id` 是**活指针**（要判死）；本表 `child_session_id` 是**历史**
 * （会话死了它仍为真，永不判死）。两个都叫 session 会让人以为能互比。
 *
 * **总纲：任务必须挂在一个"能被看见的宿主"上。** 宿主不活跃（席位被归档）／会话未绑定／
 * `seat_id` 指向不存在的行 —— 三种都会让任务在目录层不可见（库里还是 `delegated`，没人交卷、
 * 没人看见、没有任何信号）。所以**凡是让宿主变成不活跃的动作，都要先问一句"它名下的活怎么办"**：
 * 现在 `archiveSeat` 会拦（还有未结任务就拒绝归档），这是"在能拦的地方拦"，不是"请大家注意"。
 */
const DDL_INTENTS = `
CREATE TABLE b_intents (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  criteria         TEXT NOT NULL,             -- 怎样算完成；写不出就不许开（同 ifWrong）
  seat_id          TEXT,                      -- NULL = 未派；指向 b_seats.seat_id
  state            TEXT NOT NULL,             -- open|delegated|submitted|done|abandoned
  result           TEXT,                      -- 交卷时写（产物引用/结论）
  artifacts        TEXT NOT NULL DEFAULT '[]',-- 交付物清单：JSON [{ref, kind, note}]。**空数组 = 没登记，不是没有产物**
  child_session_id TEXT,                      -- 历史：会话死了仍为真
  last_error       TEXT,                      -- 最近一次投递失败原因（不是状态）
  submit_token     TEXT,                      -- 一次性凭据；寿命 = state === 'delegated'
  submit_auth      TEXT,                      -- 'session'|'token'：哪种授权写进来的
  created_at       INTEGER NOT NULL,
  closed_at        INTEGER
);
CREATE INDEX b_intents_state ON b_intents(state);
`;

const DDL = `
CREATE TABLE b_items (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  search_text  TEXT NOT NULL,

  owner        TEXT NOT NULL,
  scope_kind   TEXT NOT NULL,               -- org | project | seat
  scope_id     TEXT NOT NULL DEFAULT '',    -- 空串仅 org 用

  source_type  TEXT NOT NULL,
  trust        TEXT NOT NULL,
  evidence     TEXT NOT NULL,
  source_ref   TEXT,

  state        TEXT NOT NULL,
  pinned       INTEGER NOT NULL DEFAULT 0,
  supports     TEXT NOT NULL DEFAULT '[]',   -- JSON [intentId]：服务哪些任务
  derived_from TEXT NOT NULL DEFAULT '[]',   -- JSON [itemId | {id, polarity}]：证据边
  outcome      TEXT,
  if_wrong     TEXT,                         -- 反事实：这条若是错的，哪个具体行为会不同（v4）

  precondition TEXT,
  exception    TEXT,
  steps        TEXT,
  tool_version TEXT,
  tool_verify_at INTEGER,

  hit_count    INTEGER NOT NULL DEFAULT 0,
  last_hit_at  INTEGER,

  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX b_items_scope  ON b_items(scope_kind, scope_id, state);
-- 部分索引：只覆盖"可读存量"。catalog() 每轮装配都跑，走 cold 索引 + 临时 B 树要 23ms；
-- 走这个索引 2.6ms。它是**索引，不是第二份数字**——不违反「catalog() 是唯一来源」。
CREATE INDEX b_items_live   ON b_items(scope_kind, scope_id) WHERE state IN ('active','disputed');
CREATE INDEX b_items_pinned ON b_items(pinned, state);
CREATE INDEX b_items_cold   ON b_items(state, last_hit_at);

CREATE TABLE b_vocab (
  scope_kind TEXT NOT NULL,                   -- 与 b_items 同一编码（v7 拆列）
  scope_id   TEXT NOT NULL DEFAULT '',
  dim        TEXT NOT NULL,
  value      TEXT NOT NULL,
  cnt        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_kind, scope_id, dim, value)
);

CREATE VIRTUAL TABLE b_fts USING fts5(
  search_text, content='b_items', content_rowid='rowid', tokenize='unicode61'
);

CREATE TRIGGER b_items_ai AFTER INSERT ON b_items BEGIN
  INSERT INTO b_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
CREATE TRIGGER b_items_ad AFTER DELETE ON b_items BEGIN
  INSERT INTO b_fts(b_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
CREATE TRIGGER b_items_au AFTER UPDATE OF search_text ON b_items BEGIN
  INSERT INTO b_fts(b_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
  INSERT INTO b_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;

CREATE TABLE b_edges (
  from_id TEXT NOT NULL,
  to_id   TEXT NOT NULL,
  kind    TEXT NOT NULL,
  weight  REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (from_id, to_id, kind)
);
CREATE INDEX b_edges_to ON b_edges(to_id, kind);

${DDL_INTENTS}

CREATE TABLE b_watermark (
  session_id TEXT PRIMARY KEY,
  last_seq   INTEGER NOT NULL
);

CREATE TABLE b_evolve (
  key        TEXT PRIMARY KEY,
  value      REAL NOT NULL,
  alpha      REAL NOT NULL DEFAULT 1,
  beta       REAL NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
`;

/**
 * 组织层两张表（v3 新增）。单独一段 DDL：新建库时拼在 DDL 后面，
 * v2 → v3 迁移时直接补建，两条路共用同一份定义。
 */
const DDL_ORG = `
CREATE TABLE IF NOT EXISTS b_seats (
  seat_id    TEXT PRIMARY KEY,
  post_id    TEXT NOT NULL,
  project_id TEXT NOT NULL,
  roles      TEXT NOT NULL DEFAULT '[]',
  state      TEXT NOT NULL DEFAULT 'active',
  -- 活指针：现在谁在扮演这个席位（由工具执行时的 args2.agent.session.id 写入，
  -- **永远不接受调用方传参**）。NULL = 没有人。
  session_id TEXT,
  bound_at   INTEGER,                        -- 绑定时刻；失效不靠心跳，靠投递失败
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_seats_project ON b_seats(project_id, state);
CREATE INDEX IF NOT EXISTS b_seats_post    ON b_seats(post_id, state);

CREATE TABLE IF NOT EXISTS b_skill_refs (
  seat_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  resolved   INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER,
  PRIMARY KEY (seat_id, name)
);
CREATE INDEX IF NOT EXISTS b_skill_refs_seat ON b_skill_refs(seat_id, resolved);

CREATE TABLE IF NOT EXISTS b_posts (
  post_id    TEXT PRIMARY KEY,
  status     TEXT NOT NULL,                  -- 'ok' | 'invalid'
  reason     TEXT,                           -- invalid 时的理由（必须可见）
  skills     TEXT NOT NULL DEFAULT '[]',     -- 卡片里引用的技能 id
  scanned_at INTEGER NOT NULL
);

-- 无主 scope：写进来时引用的岗位在 b_posts 里查不到（拼错 / 卡还没建 / 卡被删）。
-- 「写了、数得出、取不回」这个洞必须自己跑到人眼前，并且能自己消失：
--   ① 写时 O(1) 维护（一次 PK 点查，不做反连接）  ② 目录层非空时才渲染  ③ 扫到卡后自愈
CREATE TABLE IF NOT EXISTS b_orphan_scope (
  scope_kind TEXT NOT NULL,
  scope_id   TEXT NOT NULL,
  n          INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (scope_kind, scope_id)
);
`;

const ALL_TABLES = [
  'b_items', 'b_fts', 'b_vocab', 'b_edges',
  'b_intents', 'b_watermark', 'b_evolve',
  'b_seats', 'b_skill_refs', 'b_posts', 'b_orphan_scope',
];

/**
 * 中文需要 bigram：unicode61 会把连续汉字当成一个词元，
 * 于是「结论」查不到「用户喜欢先看结论」。
 * @param {string} text
 * @returns {string} 空格分隔的 bigram 序列
 */
export function bigrams(text) {
  const s = String(text ?? '').replace(/\s+/g, '').toLowerCase();
  if (s.length < 2) return s;
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out.join(' ');
}

/**
 * 查询切分（`recall` / `headlines` 共用这一份，**不许各写一遍**）。
 *
 * 两条口径叠在一起：
 * 1. **每个空白/标点分隔的词各自切 bigram**——先删空白再整体切，会把相邻两个词的边界
 *    也拼出一个 bigram（「包管理 器」→ `理器`），查询以它去 OR，召回的是**碰巧含那两个字**的条目。
 * 2. **单字词造不出 bigram，改成前缀匹配 `x*`**——入库侧（`bigrams()`）只切两字以上的 bigram，
 *    单字**根本不进索引**（实测：`"召"` 命中 0 条，`"召回"` 命中 1 条）。所以单字查询要用
 *    `召*`：它匹配以「召」开头的 bigram（召回 / 召集…）。旧口径对单字返回空词表 ⇒
 *    查询直接当"没命中"，表现为"文本框里打了字，却什么都没搜到"，且没有任何提示。
 *
 * 返回值是**FTS5 查询片段**（已加引号的 bigram，或 `字*` 前缀），调用方用 ` OR ` 拼起来。
 * 入库口径（`bigrams()`）不变：它切的是整段文本，越过词边界是**正常的**。
 *
 * @param {string} text
 * @returns {string[]} 去重后的片段，保持出现顺序
 */
export function queryTerms(text) {
  const raw = String(text ?? '').toLowerCase().split(/[\s,，。;；、!！?？:：()（）\[\]{}"'“”‘’]+/);
  const out = [];
  for (const w of raw) {
    const t = w.replace(/\s+/g, '');
    if (!t) continue;
    if (t.length === 1) { out.push(`${t.replace(/"/g, '""')}*`); continue; }
    for (let i = 0; i < t.length - 1; i++) {
      const bi = t.slice(i, i + 2);
      out.push(`"${bi.replace(/"/g, '""')}"`);
    }
  }
  return [...new Set(out)];
}

/**
 * 打开索引库。
 *
 * 版本不匹配时走**迁移阶梯**（2 → 3 → 4 → 5，逐级 ALTER/补表），
 * 不是"整库丢弃重建"——因为库里有**不在事件流里**的条目（v1.10 蒸馏进来的），
 * 重建等于用一次 schema 变更杀掉它们。「可重算」对那批数据不成立。
 *
 * @param {string} path
 * @returns {DatabaseSync}
 */
export function openIndex(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  ensureSchema(db);
  return db;
}

/**
 * @param {DatabaseSync} db
 */
function ensureSchema(db) {
  const row = db.prepare('PRAGMA user_version').get();
  let current = Number(row?.user_version ?? 0);
  if (current === SCHEMA_VERSION) return;
  if (current === 2) {
    migrateFrom2(db);
    current = 3;                       // 迁移梯子：2 → 3 → 4，一级一级走
  }
  if (current === 3) {
    migrateFrom3(db);
    current = 4;
  }
  if (current === 4) {
    migrateFrom4(db);
    current = 5;
  }
  if (current === 5) {
    migrateFrom5(db);
    current = 6;
  }
  if (current === 6) {
    migrateFrom6(db);
    current = 7;
  }
  if (current === 7) {
    migrateFrom7(db);
    current = 8;
  }
  if (current === 8) {
    migrateFrom8(db);
    current = 9;
  }
  if (current === 9) {
    migrateFrom9(db);
    current = 10;
  }
  if (current === SCHEMA_VERSION) {
    // 版本号**只在梯子走完之后写一次**，各级迁移自己不写：
    // 否则中途抛错会留下"版本已涨、结构没迁"的库，下一次启动直接跳过那一级。
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return;
  }
  if (current !== 0) reset(db);
  db.exec(DDL);
  db.exec(DDL_ORG);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/**
 * v3 → v4：加一列 `if_wrong`（反事实）。旧数据留 NULL，不校验、不回填。
 *
 * 为什么不加 NOT NULL：SQLite 的 ALTER 加不了"非空且无默认值"的列，
 * 而且旧数据本来就没有这一句——强行编一个是伪造。
 * @param {DatabaseSync} db
 */
function migrateFrom3(db) {
  const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
  if (!cols.includes('if_wrong')) {
    db.exec('ALTER TABLE b_items ADD COLUMN if_wrong TEXT');
  }
  db.exec(DDL_ORG);
}

/**
 * v4 → v5：补 `b_posts`（岗位卡投影）。纯新增表，不动任何已有列与数据。
 * @param {DatabaseSync} db
 */
function migrateFrom4(db) {
  db.exec(DDL_ORG);
}

/**
 * v5 → v6：加部分索引 `b_items_live`（只覆盖 active|disputed）。
 * 纯索引变更，不动数据；`catalog()` 用 `INDEXED BY` 硬钉它。
 * @param {DatabaseSync} db
 */
function migrateFrom5(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS b_items_live ON b_items(scope_kind, scope_id)
           WHERE state IN ('active','disputed')`);
  db.exec(DDL_ORG);
}

/**
 * v6 → v7：`b_vocab` 的 `scope` 单列拆成 `(scope_kind, scope_id)`，并从 `b_items` 重算。
 *
 * 为什么拆：字符串键意味着改名要重写键——这正是当初把 `b_items.scope` 拆两列的理由，
 * `b_vocab` 没有豁免权。它是**派生投影**，所以重建零成本、也不需要迁移数据。
 * @param {DatabaseSync} db
 */
/**
 * v7 → v8：补 `b_orphan_scope`，并**从现有数据回填一次**（派生数据，可重算）。
 *
 * 回填用反连接是允许的——它只发生在迁移里，不在装配路径上。
 * @param {DatabaseSync} db
 */
function migrateFrom7(db) {
  db.exec(DDL_ORG);
  rebuildOrphans(db);
}

/**
 * v8 → v9：`b_seats` 加**活指针**两列；`b_intents` 按设计稿 **DROP + CREATE** 重建。
 *
 * 为什么 `b_intents` 不许 ALTER 加列：旧 4 列里的 `goal` / `goal_ref` 与新设计稿的
 * `title` / `result` 是同一件事的两套名字。留着就是"两套编码并存"——这一轮在拆的就是它。
 *
 * 为什么非空要**中止**：DROP 掉别人的任务是不可逆的数据丢失，而这一级迁移发生在
 * 任何时候打开库的时候（包括用户毫不知情的重启）。实测 v8 库该表 0 行，所以拦下的
 * 情况一定意味着"有人已经在用了"，那时该由人来决定怎么搬，不该由迁移悄悄决定。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom8(db) {
  const cols = db.prepare('PRAGMA table_info(b_seats)').all().map((r) => r.name);
  // 半途失败的库（列已加、版本没涨）也要能再过一遍：两条 ALTER 都带存在性判断
  if (!cols.includes('session_id')) db.exec('ALTER TABLE b_seats ADD COLUMN session_id TEXT');
  if (!cols.includes('bound_at')) db.exec('ALTER TABLE b_seats ADD COLUMN bound_at INTEGER');
  db.exec(DDL_ORG);                                  // 幂等：补齐其余组织表（b_posts 那次同款）

  const exists = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_intents'").get();
  const n = exists ? Number(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n) : 0;
  if (n !== 0) throw new Error(`b_intents 非空（${n} 行），拒绝 DROP——先人工确认`);
  db.exec('DROP TABLE IF EXISTS b_intents');
  db.exec(DDL_INTENTS);
}

/**
 * v9 → v10：`b_intents` 加 `artifacts`（交付物清单）。
 *
 * 为什么**这次是 ALTER 而不是重建**：v9 那一级之所以 DROP + CREATE，是因为旧表里
 * `goal` / `goal_ref` 与新设计稿的 `title` / `result` 是同一件事的两套名字。这次只是**加一列**，
 * 没有改名、没有语义重编码——重建会把真库里正在用的任务（`t-1` / `t-2`）整张抹掉，
 * 而"加一列"根本不需要付这个代价。
 *
 * 默认 `'[]'`：**空数组 = 没登记过产物，不等于"这个任务没有产物"**。
 * 两者在 UI 上不能写成同一句话（同 `unknown` 与 `na` 的区别）。
 * @param {DatabaseSync} db
 */
function migrateFrom9(db) {
  const cols = db.prepare('PRAGMA table_info(b_intents)').all().map((r) => r.name);
  if (!cols.includes('artifacts')) {
    db.exec("ALTER TABLE b_intents ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'");
  }
}

/**
 * `seat:` 作用域里的 `scope_id` 是**带项目前缀**的席位编号（`repos/art-p1`），
 * 而 `b_seats.seat_id` 是不带项目前缀的单字段（`art-p1`）。两者比对必须先把前缀剥掉，
 * 否则一条真席位上的记忆会被判成"挂在未开的席位上"。
 *
 * 这条错误犯过两次：写这段时注释里已经写了"不能拿整串比"，SQL 里还是拿整串比了
 * （2026-12-01 看板里 4 条真记忆被报成无主）。
 *
 * @param {string} scopeId
 * @returns {string} 去掉首个 `/` 之前的部分（没有 `/` 就原样返回）
 */
export function seatIdOf(scopeId) {
  const s = String(scopeId ?? '');
  const i = s.indexOf('/');
  return i > 0 ? s.slice(i + 1) : s;
}

/**
 * 从 `b_items` 重算 `b_orphan_scope`（派生投影，随时可重建）。
 * **只在迁移/诊断里调**；写路径用的是 O(1) 的 `bumpOrphan`，不做反连接。
 *
 * **两种无主，两种判据，写在一个 OR 里是错的**：
 * - `post:<id>`：岗位卡不存在（`b_posts` 是扫目录出来的投影）⟺ 拼错 / 卡还没建 / 卡被删
 * - `seat:<项目>/<席位>`：拿 **剥掉项目前缀后的席位编号** 比 `b_seats.seat_id`，见 `seatIdOf`。
 *   写进不存在的席位的记忆**永久不可见**（`viewerScopes` 按席位编号查，查不到就永远看不到），
 *   这是比"挂在未登记岗位"更隐蔽的一种洞。
 *
 * `seat:` 还没扫描过（席位表空）时**不报**：空表 ≠ 位置不存在，假警报会训练人忽略整段。
 * @param {DatabaseSync} db
 */
export function rebuildOrphans(db) {
  db.exec('DELETE FROM b_orphan_scope');
  const post = db.prepare(`
    INSERT INTO b_orphan_scope(scope_kind, scope_id, n, first_seen)
    SELECT i.scope_kind, i.scope_id, COUNT(*), MIN(i.created_at)
    FROM b_items i
    WHERE i.scope_kind = 'post'
      AND NOT EXISTS (SELECT 1 FROM b_posts p WHERE p.post_id = i.scope_id)
    GROUP BY i.scope_kind, i.scope_id
  `).run();
  // 席位身份层：只有**确实存在过席位**（哪怕已归档）才算"席位表可信"，
  // 空表说明还没开过席位，那时一条 seat: 记忆也判不出对错。
  const seatsKnown = Number(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n) > 0;
  const seatIds = new Set(seatsKnown
    ? db.prepare('SELECT seat_id FROM b_seats').all().map((r) => r.seat_id)
    : []);
  const seatRows = seatsKnown
    ? db.prepare(`
      SELECT scope_id, COUNT(*) AS n, MIN(created_at) AS first
      FROM b_items WHERE scope_kind = 'seat' GROUP BY scope_id
    `).all()
    : [];
  const ins = db.prepare('INSERT INTO b_orphan_scope(scope_kind, scope_id, n, first_seen) VALUES(?,?,?,?)');
  let seatChanges = 0;
  for (const r of seatRows) {
    // **剥前缀再比**：`repos/art-p1` 要拿 `art-p1` 去对 `b_seats.seat_id`
    if (seatIds.has(seatIdOf(r.scope_id))) continue;
    ins.run('seat', r.scope_id, Number(r.n), Number(r.first));
    seatChanges += 1;
  }
  return Number(post.changes) + seatChanges;
}

/**
 * 写路径上的 O(1) 记账：这条记忆挂的宿主是不是真的在。
 * @param {DatabaseSync} db
 * @param {{kind:string, id:string}} scope
 * @param {number} now
 */
export function bumpOrphanIfUnknown(db, scope, now) {
  const rec = () => db.prepare(`
    INSERT INTO b_orphan_scope(scope_kind, scope_id, n, first_seen) VALUES(?,?,1,?)
    ON CONFLICT(scope_kind, scope_id) DO UPDATE SET n = n + 1
  `).run(scope.kind, scope.id, now);

  if (scope.kind === 'post') {
    if (!db.prepare('SELECT 1 AS x FROM b_posts WHERE post_id = ?').get(scope.id)) rec();
    return;
  }
  if (scope.kind === 'seat') {
    // 席位表还空 ⇒ 还没开过席位，判不出对错，不记（与 rebuildOrphans 同口径）
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n) === 0) return;
    // **剥前缀再比**：`scope.id` 是 `repos/art-p1`，`b_seats.seat_id` 是 `art-p1`
    if (!db.prepare('SELECT 1 AS x FROM b_seats WHERE seat_id = ?').get(seatIdOf(scope.id))) rec();
  }
}

/**
 * 读：无主 scope 列表（小表，装配期一次读取，走 PK）。
 * @param {DatabaseSync} db
 * @returns {{kind:string, id:string, n:number}[]}
 */
export function orphans(db) {
  return db.prepare('SELECT scope_kind, scope_id, n FROM b_orphan_scope WHERE n > 0 ORDER BY n DESC')
    .all()
    .map((r) => ({ kind: r.scope_kind, id: r.scope_id, n: Number(r.n) }));
}

function migrateFrom6(db) {
  db.exec('DROP TABLE IF EXISTS b_vocab');
  db.exec(`CREATE TABLE b_vocab (
    scope_kind TEXT NOT NULL,
    scope_id   TEXT NOT NULL DEFAULT '',
    dim        TEXT NOT NULL,
    value      TEXT NOT NULL,
    cnt        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope_kind, scope_id, dim, value)
  )`);
  rebuildVocab(db);
}

/**
 * 从 `b_items` 重算 `b_vocab`（派生投影，随时可重建）。
 * 口径提醒：`b_vocab` 的 cnt 是**全部条目**（含 retired/superseded），
 * `catalog()` 只数可读存量 —— 两者不是同一口径，不许互相替代。
 *
 * ⚠ **投影 scope 必须和写路径用同一份规则**：岗位级条目额外记进它所属项目
 * （`vocabScopes`）。以前这里也只按 `scope_*` 分组，与增量路径同病——两条路一起漏，
 * 所以"重算 vs 存储值"的比对测试也测不出来（两边一样错）。改的时候两处一起改。
 * @param {DatabaseSync} db
 */
export function rebuildVocab(db) {
  db.exec('DELETE FROM b_vocab');
  const rows = db.prepare(`
    SELECT scope_kind, scope_id, owner, kind, tool_version, COUNT(*) AS n
    FROM b_items GROUP BY scope_kind, scope_id, owner, kind, tool_version
  `).all();
  const ins = db.prepare(`
    INSERT INTO b_vocab(scope_kind, scope_id, dim, value, cnt) VALUES(?,?,?,?,?)
    ON CONFLICT(scope_kind, scope_id, dim, value) DO UPDATE SET cnt = cnt + excluded.cnt
  `);
  for (const r of rows) {
    const n = Number(r.n);
    // 与 indexVocab 同一条投影规则：只多记一层（post → 所属项目），不跨方向
    const proj = r.scope_kind === 'post' && String(r.owner ?? '').startsWith('project:')
      ? [{ kind: 'post', id: r.scope_id }, { kind: 'project', id: String(r.owner).slice('project:'.length) }]
      : [{ kind: r.scope_kind, id: r.scope_id }];
    for (const s of proj) {
      ins.run(s.kind, s.id, 'type', r.kind, n);
      if (r.kind === 'tool' && r.tool_version) ins.run(s.kind, s.id, 'tag', r.tool_version, n);
    }
  }
}

/**
 * v2 → v3：把 `scope TEXT` 拆成 (scope_kind, scope_id)，并补两张组织表。
 *
 * 为什么就地迁不重建：v2 库里可能有**不在事件流里**的条目（直接 write() 进去的），
 * 重建会把它们丢掉。就地迁至少不让 schema 变更成为数据丢失的原因。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom2(db) {
  const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
  if (!cols.includes('scope')) {
    // 已经是两列形态（半途失败的库）：只补表
    db.exec(DDL_ORG);
    return;
  }
  db.exec('DROP INDEX IF EXISTS b_items_scope');
  db.exec("ALTER TABLE b_items ADD COLUMN scope_kind TEXT NOT NULL DEFAULT 'org'");
  db.exec("ALTER TABLE b_items ADD COLUMN scope_id TEXT NOT NULL DEFAULT ''");

  const rows = db.prepare('SELECT id, scope FROM b_items').all();
  const upd = db.prepare('UPDATE b_items SET scope_kind = ?, scope_id = ? WHERE id = ?');
  const unresolved = [];
  for (const r of rows) {
    let parsed;
    try {
      parsed = parseScope(r.scope);
    } catch {
      parsed = { kind: 'org', id: '' };
      unresolved.push(`${r.id}=${JSON.stringify(r.scope)}`);
    }
    upd.run(parsed.kind, parsed.id, r.id);
  }
  if (unresolved.length) {
    // 不静默：无法解析的 scope 被归到 org，这会让它比原意更可见，必须留痕
    console.warn(`[mind] 迁移：${unresolved.length} 条 scope 无法解析，已归 org —— ${unresolved.slice(0, 5).join(', ')}`);
  }

  db.exec('ALTER TABLE b_items DROP COLUMN scope');
  db.exec('CREATE INDEX b_items_scope ON b_items(scope_kind, scope_id, state)');
  db.exec(DDL_ORG);
}

/**
 * @param {DatabaseSync} db
 */
export function reset(db) {
  for (const t of ALL_TABLES) db.exec(`DROP TABLE IF EXISTS ${t}`);
}

/**
 * 清空数据、保留表结构。
 *
 * ⚠ `b_evolve` 也在 `ALL_TABLES` 里，所以 **`posts.scanned` / `posts.dir_missing`
 * 会被一起清掉**——这一步不能少：清了 `b_posts` 却留着"已扫过"，目录层就会把
 * 每一条岗位级经验都当成"挂在未登记岗位上"（假警报）。
 * 同理 `b_orphan_scope` 也被清空，扫描标记与 orphan 计数的生命周期一致。
 * @param {DatabaseSync} db
 */
export function truncate(db) {
  for (const t of [...ALL_TABLES].reverse()) {
    if (t === 'b_fts') continue;
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec("INSERT INTO b_fts(b_fts) VALUES('rebuild')");
}

/**
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @returns {number} 已消费到的 seq，-1 表示未消费
 */
export function watermark(db, sessionId) {
  const r = db.prepare('SELECT last_seq FROM b_watermark WHERE session_id = ?').get(sessionId);
  return r ? Number(r.last_seq) : -1;
}

/**
 * 水位只前进，不回退。
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @param {number} seq
 */
export function advanceWatermark(db, sessionId, seq) {
  db.prepare(`
    INSERT INTO b_watermark(session_id, last_seq) VALUES(?, ?)
    ON CONFLICT(session_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)
  `).run(sessionId, seq);
}

/**
 * 席位可见的 scope 集合（**唯一一处构造**）。
 *
 * `recall` 与 `headlines` 以前各写一遍——两处各写一遍就是下一个"七次坑"。
 * 现在两边都调这个函数；装配期同步、零文件 IO。
 *
 * 一个席位能看见：`org` + 本项目 `project` + **本席位所属岗位** `post` + 本席位 `seat`。
 * `post` 由 `b_seats` 反查（一次点查），不让调用方多传参数——多一个参数就是多一处真相。
 *
 * @param {DatabaseSync} db
 * @param {{member?:string, projects?:string[]}} [viewer]
 * @returns {{kind:string, id:string}[]}
 */
export function viewerScopes(db, viewer) {
  const scopes = [{ kind: 'org', id: '' }];
  for (const p of viewer?.projects ?? []) scopes.push({ kind: 'project', id: p });

  const member = viewer?.member;
  if (member) {
    scopes.push({ kind: 'seat', id: member });
    const seat = db.prepare("SELECT post_id FROM b_seats WHERE seat_id = ? AND state = 'active'").get(member);
    if (seat?.post_id) scopes.push({ kind: 'post', id: seat.post_id });
  }
  return scopes;
}

/**
 * 目录层用：按 scope 数存量。
 * @param {DatabaseSync} db
 * @returns {{scope:string, n:number}[]}
 */
export function catalog(db) {
  // `INDEXED BY b_items_live` 是**硬钉执行计划**：
  //   `state IN (...)` 会让优化器去选 b_items_cold(state, last_hit_at)，再拿临时 B 树
  //   做 GROUP BY —— 48k 行上 23ms，而走部分索引 2.6ms。
  // 代价：索引被删/改名时这条查询**直接报错**。那是我们要的（响亮），
  // 不是"悄悄退化成优化器自己选"。
  return db.prepare(`
    SELECT scope_kind, scope_id, COUNT(*) AS n FROM b_items INDEXED BY b_items_live
    WHERE state IN ('active','disputed')
    GROUP BY scope_kind, scope_id ORDER BY n DESC
  `).all().map((r) => ({ scope: scopeKey(r.scope_kind, r.scope_id), n: Number(r.n) }));
}

/**
 * @param {DatabaseSync} db
 */
export function stats(db) {
  const one = (sql) => Number(db.prepare(sql).get()?.n ?? 0);
  return {
    items: one('SELECT COUNT(*) AS n FROM b_items'),
    active: one("SELECT COUNT(*) AS n FROM b_items WHERE state IN ('active','disputed')"),
    edges: one('SELECT COUNT(*) AS n FROM b_edges'),
    vocab: one('SELECT COUNT(*) AS n FROM b_vocab'),
    intents: one('SELECT COUNT(*) AS n FROM b_intents'),
    sessions: one('SELECT COUNT(*) AS n FROM b_watermark'),
  };
}
