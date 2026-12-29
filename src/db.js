/**
 * 权威存储 —— 记忆、组织、任务与项目都持久化在 mind-index.db。
 *
 * 生产工具直接写库；权威数据不只存在于宿主 session，当前也不能由 `mind/*` 事件完整重放。
 * 本库不是可丢弃读模型：主护栏是在线一致性备份、可验证恢复和只动副本的迁移预检。
 * 禁止用 reset / rebuild 代替备份或恢复。
 *
 * @module mind/db
 */
import { DatabaseSync } from 'node:sqlite';
import { DDL_DISCUSSION, DDL_DISCUSSION_V15 } from './discussion-store.js';
import { ensureRoomTables } from './room-store.js';
import { LEARNING_DDL, LEARNING_TABLES } from './learning-schema.js';

/**
 * 当前 schema 版本。**合并后重排过梯子**：
 *
 * - 15 / 16 是 Project 讨论时间线
 * - 17 语义通道两列、18 交接契约列（远端线，原为 15 / 16）
 * - 19–23 文档层 / 档案候选 / 不适用的负信号 / 访问台账 / 技能草稿（远端线，原为 17–21）
 * - 24 检索分词修订：中文 bigram、拉丁词/标识符整词；重算 search_text 并重建 FTS
 * - 25 文档旧版本、席位级技能覆盖
 * - 26 Work Plan 路由账本：计划 / 切片 / 路由事件（Lead 工作路由与动态升级）
 * - 27 归档候选 title / excerpt 两列
 * - 28 群聊房间设置与群成员表；讨论时间线补 author_name / meta
 * - 29 用户设置，30 工作事件、增量回顾、岗位经验与复用核验
 * - 31 岗位经验的同义与补充关系，保留原始候选和独立核验
 * - 32 群单每次派发的执行会话，自动整理批次的实际归并数
 * - 33 Lead 私聊消息定位、整理回执与仅限私聊查阅的记忆
 * - 34 按执行会话核对交卷回顾，历史席位笔记不扩大可见范围
 *
 * 讨论时间线的 v16 库可能已有讨论表却没有 embedding 列。
 * 若把 embedding 迁移留在 v15，这类库会跳过它，缺失两列。
 */
export const SCHEMA_VERSION = 34;

// 私聊进度只存不可变消息的定位和校验信息。正文仍以 DSH 历史为准。
// 独立存放私有结论，避免落入公共目录、嵌入回填、项目快照或岗位经验的检索范围。
const DDL_LEAD_REVIEW = `
CREATE TABLE IF NOT EXISTS b_lead_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, seq INTEGER NOT NULL, message_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  fingerprint TEXT NOT NULL, recorded_at INTEGER NOT NULL,
  reviewed_at INTEGER, outcome TEXT CHECK (outcome IN ('saved','empty','dismissed')),
  UNIQUE(session_id,seq), UNIQUE(session_id,message_id),
  CHECK ((reviewed_at IS NULL) = (outcome IS NULL))
);
CREATE INDEX IF NOT EXISTS b_lead_pending ON b_lead_messages(id) WHERE reviewed_at IS NULL;
CREATE TABLE IF NOT EXISTS b_lead_memories (
  id TEXT PRIMARY KEY NOT NULL, source_id INTEGER NOT NULL REFERENCES b_lead_messages(id),
  kind TEXT NOT NULL, summary TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS b_lead_active ON b_lead_memories(kind,summary) WHERE retired_at IS NULL;
`;

/**
 * 文档层（v19）：长文知识，与 `b_items` 分开存。
 *
 * 为什么不复用 b_items：那里的每条是"一句断言"，有 title≤60、evidence≤50、trust；
 * 文档是整篇 PRD / 方案 / 会议纪要，塞进去会把校验全部变成障碍，也会污染召回与统计。
 *
 * 表用 `IF NOT EXISTS`，每次打开都执行一遍——它是幂等的，代价只有几条空操作的 DDL。
 */
const DDL_DOCS = `
CREATE TABLE IF NOT EXISTS b_docs (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  search_text TEXT NOT NULL,
  owner       TEXT NOT NULL,
  scope_kind  TEXT NOT NULL,
  scope_id    TEXT NOT NULL DEFAULT '',
  source_ref  TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_docs_scope ON b_docs(scope_kind, scope_id, updated_at);

CREATE VIRTUAL TABLE IF NOT EXISTS b_docs_fts USING fts5(
  search_text, content='b_docs', content_rowid='rowid', tokenize='unicode61'
);
CREATE TRIGGER IF NOT EXISTS b_docs_ai AFTER INSERT ON b_docs BEGIN
  INSERT INTO b_docs_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
CREATE TRIGGER IF NOT EXISTS b_docs_ad AFTER DELETE ON b_docs BEGIN
  INSERT INTO b_docs_fts(b_docs_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
END;
CREATE TRIGGER IF NOT EXISTS b_docs_au AFTER UPDATE OF search_text ON b_docs BEGIN
  INSERT INTO b_docs_fts(b_docs_fts, rowid, search_text) VALUES('delete', old.rowid, old.search_text);
  INSERT INTO b_docs_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
END;
`;

/**
 * 文档候选（v20）：会话结束时留下的"这篇可能值得归档"。
 *
 * 它不是文档、也不生成文档——只是一个**提醒**。生成仍要人/模型决定写什么，
 * 因为"哪段该进文档"这件事，启发式判断不了。
 */
const DDL_DOC_CANDIDATES = `
CREATE TABLE IF NOT EXISTS b_doc_candidates (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  reason     TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open',   -- open | done | dismissed
  title      TEXT,                            -- v27：从会话提取的候选标题
  excerpt    TEXT,                            -- v27：从会话提取的可编辑草稿正文
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_doc_candidates_open ON b_doc_candidates(status, created_at);
`;

/**
 * 「这条不适用于我这个席位」的负信号（v21）。
 *
 * 它不改条目状态、不发评论——只是记一笔"我踩到了不适用"。
 * 升级靠作者交证据，降级靠消费方踩到，两个方向都不依赖自觉。
 */
const DDL_NOT_APPLICABLE = `
CREATE TABLE IF NOT EXISTS b_not_applicable (
  item_id TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  reason  TEXT,
  at      INTEGER NOT NULL,
  PRIMARY KEY (item_id, seat_id)
);
`;

/**
 * 访问台账（v22）：谁在什么席位上看过哪条。
 *
 * 只记召回命中的条目，不记"搜了但没命中"——后者由 `hit_count` 已经覆盖不了，
 * 但它是另一个问题（检索坏了还是没记忆），不该混进这张表。
 *
 * 同一 (item, session) 一分钟内只记一次：召回是高频动作，不节流会把库写爆。
 */
const DDL_ACCESS_LOG = `
CREATE TABLE IF NOT EXISTS b_access_log (
  item_id    TEXT NOT NULL,
  seat_id    TEXT,
  session_id TEXT,
  via        TEXT NOT NULL DEFAULT 'recall',
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_access_item ON b_access_log(item_id, at);
CREATE INDEX IF NOT EXISTS b_access_seat ON b_access_log(seat_id, at);
`;

/**
 * 技能草稿（v23）：lesson / method 沉淀成 SKILL.md 的中间态。
 *
 * 不直接写 `~/.dsh/skills/`：那是宿主的地盘，且写错一个 name 就会污染技能目录。
 * 草稿先落库，人确认后再 `export` 成文件——中间留了一步。
 */
const DDL_SKILL_DRAFTS = `
CREATE TABLE IF NOT EXISTS b_skill_drafts (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL,
  content      TEXT NOT NULL,
  source_items TEXT NOT NULL DEFAULT '[]',
  status       TEXT NOT NULL DEFAULT 'draft',   -- draft | accepted | rejected
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS b_skill_drafts_name ON b_skill_drafts(name);
`;

/** v25：文档手动修改前保存旧版本，便于追责与回滚。 */
const DDL_DOC_REVISIONS = `
CREATE TABLE IF NOT EXISTS b_doc_revisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id      TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  source_ref  TEXT,
  replaced_at INTEGER NOT NULL,
  replaced_by TEXT
);
CREATE INDEX IF NOT EXISTS b_doc_revisions_doc ON b_doc_revisions(doc_id, replaced_at);
`;

/** v25：席位级技能覆盖（mounted=1 追加，mounted=0 停用岗位继承的技能）。 */
const DDL_SEAT_SKILL_OVERRIDES = `
CREATE TABLE IF NOT EXISTS b_seat_skill_overrides (
  seat_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  mounted    INTEGER NOT NULL CHECK (mounted IN (0,1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (seat_id, name)
);
CREATE INDEX IF NOT EXISTS b_seat_skill_overrides_seat ON b_seat_skill_overrides(seat_id);
`;

/**
 * Work Plan 路由账本（v26）：Lead 的判定与派单账本。
 *
 * 三张表各管一件事：
 * - `b_work_plans`：计划头与轮次/停滞/重规划计数（状态只有 active / blocked / promoted / done）
 * - `b_work_slices`：可独立验收的切片（路由 self / delegate、承接者、独立 reviewer、证据）
 * - `b_work_route_events`：append-only 路由审计（创建、派单、升级、重规划、降级、收口…）
 *
 * 不存本机路径或人物资料：只存工作目标、切片契约、角色/席位/子代理引用与验收证据。
 */
const DDL_WORK_PLANS = `
CREATE TABLE IF NOT EXISTS b_work_plans (
  id              TEXT PRIMARY KEY,
  root_session_id TEXT,
  goal            TEXT NOT NULL,
  profile         TEXT NOT NULL DEFAULT 'standard',
  status          TEXT NOT NULL DEFAULT 'active',
  revision        INTEGER NOT NULL DEFAULT 1,
  project_id      TEXT,
  round_count     INTEGER NOT NULL DEFAULT 0,
  stall_count     INTEGER NOT NULL DEFAULT 0,
  reset_count     INTEGER NOT NULL DEFAULT 0,
  max_rounds      INTEGER NOT NULL DEFAULT 20,
  max_stalls      INTEGER NOT NULL DEFAULT 2,
  max_resets      INTEGER NOT NULL DEFAULT 3,
  progress_json   TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_work_plans_updated ON b_work_plans(updated_at DESC);
CREATE INDEX IF NOT EXISTS b_work_plans_status ON b_work_plans(status, updated_at DESC);
`;

const DDL_WORK_SLICES = `
CREATE TABLE IF NOT EXISTS b_work_slices (
  id              TEXT PRIMARY KEY,
  plan_id         TEXT NOT NULL,
  title           TEXT NOT NULL,
  deliverable     TEXT NOT NULL DEFAULT '',
  write_scope     TEXT NOT NULL DEFAULT '',
  acceptance      TEXT NOT NULL DEFAULT '',
  route           TEXT NOT NULL DEFAULT 'self',
  required_role   TEXT,
  assignee_kind   TEXT,
  assignee_ref    TEXT,
  reviewer        TEXT,
  status          TEXT NOT NULL DEFAULT 'planned',
  m0_reason       TEXT,
  fallback_reason TEXT,
  intent_id       TEXT,
  result_ref      TEXT,
  evidence        TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_work_slices_plan ON b_work_slices(plan_id, created_at);
`;

const DDL_WORK_ROUTE_EVENTS = `
CREATE TABLE IF NOT EXISTS b_work_route_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id    TEXT NOT NULL,
  slice_id   TEXT,
  kind       TEXT NOT NULL,
  from_route TEXT,
  to_route   TEXT,
  reason     TEXT,
  payload    TEXT,
  actor      TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_work_route_events_plan ON b_work_route_events(plan_id, id);
`;

// 只保存暂缓的组织事件序号。正文仍由宿主会话提供。
const DDL_REPLAY_PENDING = `
CREATE TABLE IF NOT EXISTS b_replay_pending (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
) WITHOUT ROWID;
`;

// 总单记录 Lead 授权的席位范围。子单沿用 b_intents 和 b_attempts，复验单按轮独立留痕。
const DDL_COMMISSIONS = `
CREATE TABLE IF NOT EXISTS b_commissions (
  intent_id TEXT PRIMARY KEY,
  root_session_id TEXT NOT NULL,
  owner_seat_id TEXT NOT NULL,
  authors TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  plan_id TEXT
);
CREATE TABLE IF NOT EXISTS b_commission_jobs (
  intent_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  review_round INTEGER NOT NULL DEFAULT 0,
  finding TEXT CHECK(finding IN ('done', 'rejected')),
  UNIQUE(parent_id, plan_id, seat_id, review_round)
);
`;

/**
 * 建"只靠 DDL、不走迁移梯子"的几张表。
 *
 * 为什么单独抽一个函数：这几张用 `IF NOT EXISTS`，每次打开重跑是幂等的（代价几条空操作
 * DDL）；但它们**不能在"空库判据"之前建**——那会让 `current === 0` 的库被误判成
 * "版本是 0 却已有表"，从而拒绝打开。所以只在"确定要写版本号"与"版本号已匹配"两处调用。
 */
/** v29：用户级 KV 设置（人设卡挂载/Lead 人设/自建卡与自定义头像元数据等 JSON 值）。 */
export const DDL_MIND_SETTINGS = `
CREATE TABLE IF NOT EXISTS b_mind_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

function ensureExtraTables(db) {
  db.exec(DDL_DOCS);
  db.exec(DDL_DOC_CANDIDATES);
  db.exec(DDL_NOT_APPLICABLE);
  db.exec(DDL_ACCESS_LOG);
  db.exec(DDL_SKILL_DRAFTS);
  db.exec(DDL_DOC_REVISIONS);
  db.exec(DDL_SEAT_SKILL_OVERRIDES);
  db.exec(DDL_WORK_PLANS);
  db.exec(DDL_WORK_SLICES);
  db.exec(DDL_WORK_ROUTE_EVENTS);
  db.exec(DDL_REPLAY_PENDING);
  db.exec(DDL_COMMISSIONS);
  ensureRoomTables(db);
  db.exec(DDL_MIND_SETTINGS);
  db.exec(DDL_LEAD_REVIEW);
  db.exec(LEARNING_DDL);
  // 旧记录没有可信的执行身份或提醒次数。保留 NULL，尤其不能把 NULL 当作首次自主提交。
  const fields = db.prepare('PRAGMA table_info(b_learning_events)').all();
  const extra = [['execution_key', 'TEXT'], ['review_prompts', 'INTEGER'], ['review_basis', 'TEXT']];
  if (extra.some(([key]) => !fields.some(c => c.name === key))) {
    withTransaction(db, () => {
      const existing = db.prepare('PRAGMA table_info(b_learning_events)').all();
      for (const [key, type] of extra) {
        if (!existing.some(c => c.name === key)) db.exec(`ALTER TABLE b_learning_events ADD COLUMN ${key} ${type}`);
      }
    });
  }
  if (!db.prepare('PRAGMA table_info(b_learning_runs)').all().some(c => c.name === 'linked_count')) {
    withTransaction(db, () => {
      if (!db.prepare('PRAGMA table_info(b_learning_runs)').all().some(c => c.name === 'linked_count')) {
        db.exec('ALTER TABLE b_learning_runs ADD COLUMN linked_count INTEGER');
      }
    });
  }
}

/** 四层长期记忆。seat 仍是原席位的草稿，不能自动向同岗开放。 */
export const SCOPE_KINDS = ['org', 'project', 'project_post', 'post', 'seat'];

// 私聊中的 Lead 属于组织常设项目。保留字不能由真实项目名生成，私有正文只经私聊回执读写。
export const LEAD_PROJECT_POST = 'project_post:@org/Lead';
const segment = value => value.replaceAll('%', '%25').replaceAll('/', '%2F').replaceAll('@', '%40');
export function projectPostId(seat) {
  if (!seat?.project_id || !seat.post_id) return null;
  return segment(seat.project_id) + '/' + segment(seat.post_id);
}

export function projectPostParts(id) {
  const parts = String(id).split('/');
  if (parts.length !== 2) return null;
  try {
    const pair = { project_id: decodeURIComponent(parts[0]), post_id: decodeURIComponent(parts[1]) };
    return projectPostId(pair) === id ? pair : null;
  } catch { return null; }
}

// 只对有真实绑定的成员解析简写。普通根窗口不能经此入口访问私聊。
export function resolveWriteScope(actor, scope) {
  if (scope !== 'project_post') return scope;
  const id = projectPostId(actor?.seats?.[0]);
  if (!id) throw new Error('项目岗位记忆需要当前席位，Lead 私聊请用 private_review');
  return scopeKey('project_post', id);
}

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
  if (head === 'project_post' && projectPostParts(id)) return { kind: head, id };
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
  state            TEXT NOT NULL,             -- open|delegated|submitted|done|rejected|cancelled
  result           TEXT,                      -- 交卷时写（产物引用/结论）
  artifacts        TEXT NOT NULL DEFAULT '[]',-- 交付物清单：JSON [{ref, kind, note}]。**空数组 = 没登记，不是没有产物**
  child_session_id TEXT,                      -- 历史：会话死了仍为真
  last_error       TEXT,                      -- 最近一次投递失败原因（不是状态）
  submit_token     TEXT,                      -- 一次性凭据；寿命 = state === 'delegated'
  submit_auth      TEXT,                      -- 'session'|'token'|'seat'|'owner'：哪种授权写进来的
  project_id       TEXT,                      -- v11：NULL = 不属于任何项目（存量全为 NULL）
  delegated_at     INTEGER,                   -- v11：真实派发时刻；旧数据无法得知 → NULL，不回填估算值
  last_activity_at INTEGER,                   -- v11：最后一次动作；旧数据 = COALESCE(closed_at, created_at)
  blocked_reason   TEXT,                      -- v11：为什么停（与 last_error 分开：那是"投递失败"，这是"任务被挡住"）
  blocked_at       INTEGER,                   -- v11
  created_at       INTEGER NOT NULL,
  closed_at        INTEGER
);
CREATE INDEX b_intents_state ON b_intents(state);
CREATE INDEX b_intents_project ON b_intents(project_id, state);
`;

/**
 * 任务 × Team 执行面的**身份引用**（v11）。
 *
 * 一个 intent 可以挂多个 Team task（工作包拆子任务），所以主键在 **Team 这一侧**：
 * `(team_root_id, team_task_id)`。一个 Team task 只能挂一个 intent——那是业务约束，
 * 由 `team-links.js` 校验，不在 DDL 里用一个额外的唯一索引表达第二遍。
 *
 * ⚠ **这里不许出现 status / owner / ready / blockedBy / writeScopes / revision**：
 * 那是 Team 的执行态，存进来就是第二份真相。这张表只回答"哪个 intent 派到了哪个 Team task"。
 */
const DDL_TEAM_LINKS = `
CREATE TABLE IF NOT EXISTS b_intent_team_links (
  intent_id    TEXT NOT NULL,
  team_root_id TEXT NOT NULL,                 -- 那棵子代理树的根会话 id
  team_task_id TEXT NOT NULL,                 -- Team 的任务号（task-N）
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (team_root_id, team_task_id)
);
CREATE INDEX IF NOT EXISTS b_intent_team_links_intent ON b_intent_team_links(intent_id);
`;

/**
 * 每一次交卷 = 一行（v11；v12 补"谁验收的"）。
 *
 * 为什么独立成表而不是在 `b_intents` 上加列：**拒收之后要重派**，一次任务会有第 2、3 次交卷，
 * 而"上一次交了什么、为什么被打回"必须留在世上。单行表存不下历史，`parent_intent_id`
 * 也存不下（它只能表达"这条是那条的后代"，留不住 result/artifacts/note）。
 *
 * `submitted_at` **允许 NULL 是故意的**：v10 迁过来的旧任务没有可信的提交时刻，
 * 编一个上去就成了"看似精确的假数据"。
 *
 * ## 验收主体三列（v12）
 *
 * 「谁判的这一次」必须能被追溯到**两个维度**，缺一个都答不全：
 * - `decided_by_role`：这次验收是 **Lead** 判的还是**项目负责人（owner）**判的
 * - `decided_by_seat_id`：owner 判的时候，是**哪个席位**（Lead 判时为 NULL——他没有席位）
 * - `decided_by_session_id`：**哪一次窗口**执行的（同一个席位可以换窗口，同一个窗口可以换人）
 *
 * 三者都允许 NULL，因为 v12 之前的行**没人记过这件事**：
 * 猜一个 `'lead'` 上去就是伪造审计记录——**而审计记录恰恰是唯一不能猜的东西**。
 */
const DDL_ATTEMPTS = `
CREATE TABLE IF NOT EXISTS b_attempts (
  intent_id    TEXT NOT NULL,
  attempt      INTEGER NOT NULL,              -- 1,2,3… 单调递增
  result       TEXT NOT NULL,                 -- 子代理原话（拒收后仍保留）
  artifacts    TEXT NOT NULL DEFAULT '[]',    -- 同 b_intents.artifacts 的口径
  submit_auth  TEXT,                          -- 'session'|'token'|'seat'|'owner'|NULL（迁移来的旧行可能没有）
  verdict      TEXT,                          -- 'done'|'rejected'|NULL(进行中)
  note         TEXT,                          -- 验收意见（拒收理由住这里）
  submitted_at INTEGER,                       -- 历史未知可为 NULL，不许编时刻
  decided_at   INTEGER,
  decided_by_role       TEXT,                 -- v12：'lead'|'owner'|NULL(历史未知)
  decided_by_seat_id    TEXT,                 -- v12：owner 的持久席位；Lead 为 NULL
  decided_by_session_id TEXT,                 -- v12：实际执行验收的窗口；历史未知可为 NULL
  PRIMARY KEY (intent_id, attempt)
);
`;

/**
 * 项目（v11）。
 *
 * 没有 phase、没有人员申请、没有群聊——那些都要先有真实项目证据才谈。
 * v14 增加四列结构化交接：当前摘要、下一步、来源定位与交接时刻。
 * 它们全部可空：旧项目没有交接时保持 NULL，不编造摘要或下一步。
 *
 * `owner_seat_id` 存的是**席位号**（`b_seats.seat_id`），不是会话 id：
 * 会话是活指针、席位是持久的，项目负责的是"这个岗位在这个项目里的那个存在"。
 */
const DDL_PROJECTS = `
CREATE TABLE IF NOT EXISTS b_projects (
  project_id         TEXT PRIMARY KEY,
  goal               TEXT NOT NULL,
  owner_seat_id      TEXT NOT NULL,
  state              TEXT NOT NULL DEFAULT 'active',   -- active | done | cancelled
  created_at         INTEGER NOT NULL,
  closed_at          INTEGER,                          -- 只有 done / cancelled 才有
  handoff_summary    TEXT,
  next_action        TEXT,
  handoff_source_ref TEXT,
  handoff_updated_at INTEGER,
  handoff_contract   TEXT                              -- JSON：决策/假设/未决/风险/影响面（v18）
);
CREATE INDEX IF NOT EXISTS b_projects_state ON b_projects(state);
`;

/**
 * 项目生命周期事件（v13）。
 *
 * `b_projects.state` 只记**现在是哪一步**；这张表记**它是怎么走到这一步的**。
 * 没有它，一个被关掉又重开的项目看起来从来没有关过——而"为什么重开"恰恰是
 * 长周期项目里最需要回看的那一句话。
 *
 * ## append-only
 *
 * 只 INSERT，没有 UPDATE / DELETE。已经发生的事**不可改写**：
 * 重开项目不是删掉那条 `closed`，而是再追加一条 `reopened`。
 *
 * ## `note` 与 `actor_session_id` 可空，但不是"随便填"
 *
 * - 关闭时可以不写理由（关一个做完了的项目不需要解释）
 * - **重开时 reason 必填**（`reopenProject` 里校验）——把已经宣判结案的东西重新打开，
 *   是唯一必须有理由的转换
 * - `actor_session_id` 不知道就是 NULL：迁移来的历史事件**没有人知道当时是谁点的**，
 *   猜一个 Lead 上去就是伪造审计
 */
const DDL_PROJECT_EVENTS = `
CREATE TABLE IF NOT EXISTS b_project_events (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id       TEXT NOT NULL,
  action           TEXT NOT NULL,          -- opened | handoff | closed | reopened
  verdict          TEXT,                   -- closed 时：done|cancelled；其它为 NULL
  note             TEXT,                   -- closed 可选 / reopened 必填（= reason）
  actor_session_id TEXT,                   -- 谁做的；历史未知为 NULL
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_project_events_project ON b_project_events(project_id, id);
`;

const DDL = `
CREATE TABLE b_items (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  search_text  TEXT NOT NULL,

  owner        TEXT NOT NULL,
  scope_kind   TEXT NOT NULL,               -- org | project | project_post | post | seat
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

  embedding    BLOB,                        -- Float32 向量；没配 provider 时整列 NULL（v17）
  embed_model  TEXT,                        -- 产生该向量的模型名；换模型即整批重算（v17）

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
  'b_intents', 'b_watermark', 'b_replay_pending', 'b_evolve',
  'b_seats', 'b_skill_refs', 'b_posts', 'b_orphan_scope',
  // v11
  'b_projects', 'b_attempts', 'b_intent_team_links',
  // v13
  'b_project_events',
  // v15：Project 讨论时间线；回复正文仍由 b_attempts 权威提供
  'b_project_discussion',
  // v19–v23：文档层、档案候选、负信号、访问台账、技能草稿（v17/v18 只是加列，不新增表）
  'b_docs', 'b_docs_fts', 'b_doc_candidates', 'b_not_applicable', 'b_access_log', 'b_skill_drafts',
  // v25：文档旧版本、席位技能覆盖
  'b_doc_revisions', 'b_seat_skill_overrides',
  // v26：Work Plan 路由账本（计划 / 切片 / 路由事件）
  'b_work_plans', 'b_work_slices', 'b_work_route_events',
  'b_commissions', 'b_commission_jobs',
  // v28：群聊房间设置与群成员
  'b_group_members', 'b_group_rooms', 'b_channel_runs',
  // v29：用户级 KV 设置
  'b_mind_settings',
  'b_lead_messages', 'b_lead_memories',
  ...LEARNING_TABLES,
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
 * 检索分词（v24）：中文按连续汉字段切 bigram；拉丁字母/数字按完整词或标识符切，
 * 不再对整段 ASCII 滑窗切双字母（`link-downloader` 的 `"-d"` 会在 FTS 里退化成单字母 `d`）。
 *
 * - 汉字段只在段内切 bigram：标点、空格、与英文相邻处都不产生跨边界伪 bigram。
 * - 拉丁/数字段：下划线、连字符、斜杠、点都是分隔符；camelCase 额外拆词；统一小写。
 *   长度 < 2 的 ASCII 碎片（单字母，包括标点残留）不入库——单个 `d` 没有检索判别力。
 * - 独立成词的单个汉字也入库（与查询侧前缀 `x*` 配套）；两字以上的汉字段只入 bigram。
 *
 * @param {string} text
 * @param {{query?: boolean}} [opts]
 * @returns {string[]} 去重（仅 query）后的词项
 */
export function analyzeText(text, { query = false } = {}) {
  const s = String(text ?? '');
  const out = [];
  let i = 0;
  while (i < s.length) {
    const ch = String.fromCodePoint(s.codePointAt(i));
    if (HAN_CHAR.test(ch)) {
      let run = '';
      while (i < s.length) {
        const c = String.fromCodePoint(s.codePointAt(i));
        if (!HAN_CHAR.test(c)) break;
        run += c;
        i += c.length;
      }
      const chars = [...run];
      if (chars.length >= 2) {
        for (let k = 0; k < chars.length - 1; k++) out.push(chars[k] + chars[k + 1]);
      } else {
        out.push(chars[0]);
      }
      continue;
    }
    if (WORD_CHAR.test(ch)) {
      let run = '';
      while (i < s.length) {
        const c = String.fromCodePoint(s.codePointAt(i));
        if (HAN_CHAR.test(c) || !WORD_CHAR.test(c)) break;
        run += c;
        i += c.length;
      }
      // camelCase / 缩略词边界：MoyerZhang → moyer zhang，PDFReader → pdf reader。
      const parts = run
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/\s+/);
      for (const p of parts) {
        const t = p.toLowerCase();
        if (t.length < 2) continue;
        if (!/[\p{L}\p{N}]/u.test(t)) continue;
        out.push(t);
      }
      continue;
    }
    i += ch.length;
  }
  return query ? [...new Set(out)] : out;
}

const HAN_CHAR = /\p{Script=Han}/u;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const ASCII_WORD = /^[a-z0-9]+$/;

/** 入库侧派生列：与 `analyzeText` 同一份分词（唯一实现）。 */
export function indexTerms(text) {
  return analyzeText(text).join(' ');
}

/**
 * 查询清洗：URL、文件路径、围栏代码块不是自然语言查询词，先从用户原话里剥掉；
 * 其余文字（含中文里的英文标识符）照常走 `analyzeText`，由它按整词/标识符处理。
 */
export function stripQueryPayload(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\b(?:https?|ftp):\/\/[^\s，。；、！？；)）"']+/gi, ' ')
    .replace(/\bwww\.[^\s，。；、！？；)）"']+/gi, ' ')
    .replace(/[A-Za-z]:\\[^\s，。；、！？)）"']+/g, ' ')
    .replace(/(^|[\s(（"'])(?:\.{1,2}\/|~\/|\/)[^\s，。；、！？)）"']+/g, '$1 ');
}

/** 查询侧词项（未加 FTS 引号/前缀符），已剥非自然语言负载、去重保序。 */
export function queryTokens(text) {
  return analyzeText(stripQueryPayload(text), { query: true });
}

/** 英文问话/功能词：只在查询侧剔除，不改变入库分词。 */
const EN_STOP = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'so', 'to', 'of', 'in', 'on', 'at', 'by',
  'for', 'with', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did',
  'this', 'that', 'these', 'those', 'it', 'its', 'i', 'you', 'we', 'they', 'he', 'she', 'me', 'my', 'your',
  'our', 'their', 'his', 'her', 'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how',
  'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'have', 'has', 'had',
  'use', 'uses', 'used', 'using', 'worth', 'about', 'into', 'over', 'after', 'before', 'please', 'thanks',
  'ok', 'okay', 'just', 'very', 'too', 'not', 'no', 'yes',
]);
const HAN_STOP_SINGLE = new Set([...'的是了在有和与及或也而就都我吗呢吧啊呀嘛里']);

/**
 * 查询切分（`recall` / `headlines` 共用这一份，**不许各写一遍**）。
 *
 * 口径与入库侧 `analyzeText()` 同源：
 * 1. 汉字段内切 bigram：不会跨空格/标点拼伪 bigram（「包管理 器」只出 包管/管理/器*）。
 * 2. 拉丁词/标识符是完整词项（`desktop`、`mind`），不再切成 `"er"` 或 `"-d"` 碎片；
 *    单个 ASCII 字符没有判别力，丢弃。
 * 3. 单个汉字造不出 bigram，改成前缀匹配 `x*`（匹配以该字开头的 bigram，或独立成词的该字）。
 *
 * 返回值是**FTS5 查询片段**（已加引号的 bigram，或 `字*` 前缀），调用方用 ` OR ` 拼起来。
 *
 * @param {string} t 已分词的单个查询词
 * @returns {string} 可直接组合的 FTS5 片段
 */
export function ftsTerm(t) {
  return t.length === 1 && HAN_CHAR.test(t)
    ? `${t.replace(/"/g, '""')}*`
    : `"${t.replace(/"/g, '""')}"`;
}

/** @returns {string[]} 去重后的查询片段，保持出现顺序 */
export function queryTerms(text) {
  return queryTokens(text).map(ftsTerm);
}

/**
 * 长查询最多取 6 个词面项，但均匀覆盖整句，不再只截取开头。
 * 首末必在，中间按原顺序等距取样；短查询原样返回。
 * @param {string} text
 * @param {number} [limit=6]
 * @returns {string[]}
 */
export function selectQueryTokens(text, limit = 6) {
  // 通用时间、问话与客套词不能独立构成记忆相关性。它们只从查询侧剔除，
  // 不改变入库分词，也不删除记忆正文中的同形文字。URL/路径先剥掉，避免整串被切碎。
  const cleaned = stripQueryPayload(String(text ?? '')).replace(
    /现在|目前|当前|最近|今天|明天|昨天|我们|你们|大家|请问|谢谢|好的?|好呀|应该|该做|该干|干嘛|什么|怎么|怎样|如何|为什么|哪个|哪些|一下|可以|可能|还是|还有|嘛|吗|呢|吧|啊|呀|啦/g,
    ' ',
  ).trim();
  if (!cleaned || /^(?:做|干|说|看|想|问|听|讲|啥|那|没有|还没|有吗|有没有)$/.test(cleaned)) return [];
  const all = analyzeText(cleaned, { query: true })
    .filter((t) => !(ASCII_WORD.test(t) && EN_STOP.has(t)))
    .filter((t) => !(t.length === 1 && HAN_STOP_SINGLE.has(t)));
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 6;
  if (all.length <= max) return all;
  if (max === 1) return [all[0]];
  const picked = Array.from({ length: max }, (_, i) => Math.round(i * (all.length - 1) / (max - 1)));
  return picked.map((index) => all[index]);
}

export function selectQueryTerms(text, limit = 6) {
  return selectQueryTokens(text, limit).map(ftsTerm);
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
  // **迁移失败必须自己把连接关掉再抛**：`migrateFrom8` 拒绝改动非空 b_intents 是设计内的
  // "中止"，但以前连接一直开着，Windows 上文件锁跟着进程走——调用方（测试 / 恢复脚本）
  // 拿到的是一个删不掉、也重开不了的 idx.db。语义不变：照样抛，只是不泄漏句柄。
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    ensureSchema(db);
    return db;
  } catch (e) {
    try { db.close(); } catch { /* 关不掉也别盖掉原始异常 */ }
    throw e;
  }
}

/**
 * **结构证明**：`user_version` 是版本号，不是结构本身。
 *
 * 半途迁移（版本号还没写、结构已经动过）或外部工具改过的库，可以做到
 * 「版本号 = 当前值，但缺表 / 缺索引 / 缺触发器」。这种库以前能打开，第一次用到时才炸：
 * `catalog()` 的 `INDEXED BY b_items_live` 报 `no such index`、`memoryHealth()` 报
 * `no such table`——错误离「库是坏的」很远，还发生在写入途中。
 *
 * 所以 `openIndex()` 返回前逐项核对；缺任何一项就**拒绝打开，不删、不重建**。
 * 判据同下面「撞不认识的版本就停下」：没有证据证明这些库是空的，默认永远不是重建。
 * 清单与新建库的实际结构对齐（`test/db.test.js` 有逐项自检，加了表/索引却忘了这里会红）。
 */
export const REQUIRED_SCHEMA_OBJECTS = [
  // 表（`b_fts` 是虚拟表，`sqlite_master.type` 仍是 table；它的 shadow 表由 FTS5 自建，不列）
  'table:b_items', 'table:b_vocab', 'table:b_edges', 'table:b_watermark', 'table:b_replay_pending', 'table:b_evolve',
  'table:b_fts',
  'table:b_intents', 'table:b_intent_team_links', 'table:b_attempts', 'table:b_projects',
  'table:b_commissions', 'table:b_commission_jobs',
  'table:b_project_events', 'table:b_project_discussion',
  'table:b_seats', 'table:b_skill_refs', 'table:b_posts', 'table:b_orphan_scope',
  // v19–v23 的文档层与负信号（`b_docs_fts` 同样是虚拟表，shadow 表不列）
  'table:b_docs', 'table:b_docs_fts', 'table:b_doc_candidates', 'table:b_not_applicable',
  'table:b_access_log', 'table:b_skill_drafts',
  'table:b_doc_revisions', 'table:b_seat_skill_overrides',
  // v26 Work Plan 路由账本
  'table:b_work_plans', 'table:b_work_slices', 'table:b_work_route_events',
  'table:b_group_members', 'table:b_group_rooms', 'table:b_channel_runs', 'table:b_mind_settings',
  'table:b_lead_messages', 'table:b_lead_memories', 'index:b_lead_pending', 'index:b_lead_active',
  ...LEARNING_TABLES.map(table => 'table:' + table),
  'index:b_learning_queue', 'index:b_learning_active', 'index:b_learning_runs_time',
  'index:b_learning_attempt', 'index:b_lessons_post', 'index:b_lesson_uses_lesson',
  'index:b_lesson_links_parent', 'index:b_lessons_match', 'index:b_lessons_source',
  // 索引（`b_items_live` 被 `catalog()` 的 INDEXED BY 点名，缺了必炸）
  'index:b_items_scope', 'index:b_items_live', 'index:b_items_pinned', 'index:b_items_cold',
  'index:b_edges_to', 'index:b_intents_state', 'index:b_intents_project',
  'index:b_intent_team_links_intent', 'index:b_projects_state', 'index:b_project_events_project',
  'index:b_project_discussion_after', 'index:b_project_discussion_dedup',
  'index:b_project_discussion_intent_attempt', 'index:b_project_discussion_decision',
  'index:b_seats_project', 'index:b_seats_post', 'index:b_skill_refs_seat',
  'index:b_docs_scope', 'index:b_doc_candidates_open',
  'index:b_access_item', 'index:b_access_seat', 'index:b_skill_drafts_name',
  'index:b_doc_revisions_doc', 'index:b_seat_skill_overrides_seat',
  'index:b_work_plans_updated', 'index:b_work_plans_status',
  'index:b_work_slices_plan', 'index:b_work_route_events_plan',
  'index:b_group_members_session',
  // 触发器：FTS 同步靠它们；缺了不报错，但检索会静默停在旧内容
  'trigger:b_items_ai', 'trigger:b_items_ad', 'trigger:b_items_au',
  'trigger:b_docs_ai', 'trigger:b_docs_ad', 'trigger:b_docs_au',
];

/**
 * @param {DatabaseSync} db
 * @throws 结构缺项时抛错：消息列出缺什么，且已拒绝在该库上继续
 */
function assertStructure(db) {
  const present = new Set(
    db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite!_%' ESCAPE '!'")
      .all().map((r) => `${r.type}:${r.name}`),
  );
  const missing = REQUIRED_SCHEMA_OBJECTS.filter((entry) => !present.has(entry));
  if (missing.length === 0) return;
  throw new Error(
    `[mind] 索引库版本是 ${SCHEMA_VERSION}，但缺少 ${missing.length} 项结构：`
    + `${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}`
    + '——版本号相同不代表结构完整（半途迁移或外部改动）。'
    + '已拒绝在该库上继续（没有重建、没有清空数据）。请先备份 idx.db，'
    + '再用与库结构匹配的插件版本打开，或人工补齐结构后再试。',
  );
}

/**
 * @param {DatabaseSync} db
 */
function ensureSchema(db) {
  const row = db.prepare('PRAGMA user_version').get();
  let current = Number(row?.user_version ?? 0);
  // 兼容修复（2026-12-15）：合并前的本地线把 v16–v21 用作语义列/交接/文档层等，没有讨论表；
  // 合并后的梯子从 v16 起走的是"语义列 → 交接 → 文档层"，不会再经过 v14→v15 的建表步，
  // 于是旧本地线的 v16–v21 库升到 v23 时缺 b_project_discussion（下一次打开还会被结构证明拒绝）。
  // 对版本号 ≥16 且不超过当前版本的库，按当前 DDL 幂等补齐这张表与索引；只补这一张，
  // 其余缺项仍由 assertStructure 拒绝，不把结构证明放宽成自动重建。
  if (current >= 16 && current <= SCHEMA_VERSION) ensureDiscussionSchema(db);
  if (current === SCHEMA_VERSION) {
    // 幂等补表：这几张不靠 ALTER，缺了就在验证结构之前补上（老库升级到本版本时也一样）。
    ensureExtraTables(db);
    // 版本号只是版本号：先证明结构，再放行。
    assertStructure(db);
    return;
  }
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
  if (current === 10) {
    migrateFrom10(db);
    current = 11;
  }
  if (current === 11) {
    migrateFrom11(db);
    current = 12;
  }
  if (current === 12) {
    migrateFrom12(db);
    current = 13;
  }
  if (current === 13) {
    migrateFrom13(db);
    current = 14;
  }
  if (current === 14) {
    migrateFrom14(db);                 // 讨论时间线（本地线，v14 → v15）
    current = 15;
  }
  if (current === 15) {
    migrateFrom15(db);                 // dispatch/receipt 的 attempt 列（本地线，v15 → v16）
    current = 16;
  }
  if (current === 16) {
    migrateFrom16(db);                 // 语义通道两列（远端线原 v14 → v15，重排为 v16 → v17）
    current = 17;
  }
  if (current === 17) {
    migrateFrom17(db);                 // 交接契约列（远端线原 v15 → v16，重排为 v17 → v18）
    current = 18;
  }
  if (current === 18) {
    // v19 的文档层由上面的 `DDL_DOCS` 建（幂等），这里只负责把版本推上去。
    current = 19;
  }
  if (current === 19) {
    // v20 的候选表同理，由 `DDL_DOC_CANDIDATES` 建。
    current = 20;
  }
  if (current === 20) {
    // v21 的负信号表同理。
    current = 21;
  }
  if (current === 21) {
    // v22 的访问台账同理。
    current = 22;
  }
  if (current === 22) {
    // v23 的技能草稿同理。
    current = 23;
  }
  if (current === 23) {
    migrateFrom23(db);                 // v24 检索分词：重算 search_text 并重建 FTS
    current = 24;
  }
  if (current === 24) {
    db.exec(DDL_DOC_REVISIONS);        // v25 文档旧版本表
    db.exec(DDL_SEAT_SKILL_OVERRIDES); // v25 席位级技能覆盖表
    current = 25;
  }
  if (current === 25) {
    migrateFrom25(db);                 // v26 Work Plan 路由账本三张表
    current = 26;
  }
  if (current === 26) {
    migrateFrom26(db);                 // v27：归档候选 title/excerpt（幂等补列）
    current = 27;
  }
  if (current === 27) {
    migrateFrom27(db);                 // v28：群聊两表与讨论 author_name/meta（幂等）
    current = 28;
  }
  if (current === 28) {
    current = 29;                      // v29 的 b_mind_settings 由下面的 ensureExtraTables 幂等建表
  }
  if (current === 29) {
    current = 30;                      // 只建空表，从新工作开始，不扫描历史会话
  }
  if (current === 30) {
    current = 31;                      // 增加空的归并关系表和索引，不替旧经验作语义判断
  }
  if (current === 31) {
    current = 32;                      // 不猜历史归并数，不从会话内容推断旧轮次
  }
  if (current === 32) {
    current = 33;                      // 从新消息开始，不回填既有私聊
  }
  if (current === 33) {
    current = 34;                      // ensureExtraTables 只为新执行记录补列
  }
  if (current === SCHEMA_VERSION) {
    // 版本号**只在梯子走完之后写一次**，各级迁移自己不写：
    // 否则中途抛错会留下"版本已涨、结构没迁"的库，下一次启动直接跳过那一级。
    ensureExtraTables(db);             // 先补"只靠 DDL 建"的几张表，再写版本号
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    // 这里**不**做结构证明：迁移梯子只补增量，老库可能本来就没有后来才引入的对象
    // （`b_fts` / 触发器 / 部分索引），而 `rebuildOrphans` 那条注释已经承认"迁移半途表可能缺席"。
    // 放行后下一次 open 会走上面版本相同那条分支做证明——缺项在那里停下，不用等到某个查询。
    return;
  }

  // ── 走到这里 = 梯子走完仍到不了 SCHEMA_VERSION ──
  //
  // ⚠ **这里以前是 `if (current !== 0) reset(db)`：任何"梯子走不到的版本"都会被
  //   静默 DROP 掉全部 b_* 表再当新库重建，而且版本号还写回当前值。**
  //   三条真实路径都能撞上它：
  //     ① 降级安装：v11 的库 + v10 的插件 → current=11 不在梯子上 → 清空
  //     ② 孤立的旧版本号（`user_version=1` 这种梯子起点之前的残留）→ 同样清空
  //     ③ 迁移做了一半的库 → 版本没涨、结构已变 → 下一次启动同一位置再失败
  //   **没有证据证明这些库是空的**，所以默认必须是"停下来"，不是"重建"。
  if (current !== 0) {
    throw new Error(
      `[mind] 索引库版本 ${current} 无法迁移到 ${SCHEMA_VERSION}`
      + `（高于本插件支持的版本，或不在迁移梯子上）——拒绝改动现有库。`
      + `请用与库版本匹配的插件打开，或先备份后人工处理。`,
    );
  }

  // `current === 0` 也只允许在**确实是一张空库**时建表：
  // 版本号是 0 并不代表没数据（文件被外部工具改过 / 半途初始化）。
  const existing = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'b!_%' ESCAPE '!' ORDER BY name",
  ).all().map((r) => r.name);
  if (existing.length) {
    throw new Error(
      `[mind] 索引库版本是 0，但已存在表（${existing.slice(0, 6).join(', ')}${existing.length > 6 ? ' …' : ''}）`
      + `——状态不一致，拒绝按空库重建。`,
    );
  }
  db.exec(DDL);
  db.exec(DDL_ORG);
  db.exec(DDL_PROJECTS);
  db.exec(DDL_ATTEMPTS);
  db.exec(DDL_TEAM_LINKS);
  db.exec(DDL_PROJECT_EVENTS);
  db.exec(DDL_DISCUSSION);
  ensureExtraTables(db);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  // 新建库也验一遍：清单漏项/DDL 漂移在第一次 open 就暴露，而不是等到某个查询。
  assertStructure(db);
}

/**
 * v25 → v26：补 Work Plan 路由账本三张表与索引（纯新增表，不动既有数据）。
 * 全部 `IF NOT EXISTS`，半途失败的库重跑安全。
 * @param {DatabaseSync} db
 */
function migrateFrom25(db) {
  db.exec(DDL_WORK_PLANS);
  db.exec(DDL_WORK_SLICES);
  db.exec(DDL_WORK_ROUTE_EVENTS);
}

/** v27：归档候选增加 title/excerpt；老库可能尚未建候选表，也可能列已存在（幂等）。 */
function migrateFrom26(db) {
  db.exec(DDL_DOC_CANDIDATES);
  const cols = new Set(db.prepare('PRAGMA table_info(b_doc_candidates)').all().map((r) => r.name));
  if (!cols.has('title')) db.exec('ALTER TABLE b_doc_candidates ADD COLUMN title TEXT');
  if (!cols.has('excerpt')) db.exec('ALTER TABLE b_doc_candidates ADD COLUMN excerpt TEXT');
}

/** v28：讨论行补 author_name/meta，并建群聊房间与群成员两张表（幂等）。 */
function migrateFrom27(db) {
  const hasTable = Boolean(db.prepare(
    "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_project_discussion'",
  ).get());
  if (hasTable) {
    const cols = new Set(db.prepare('PRAGMA table_info(b_project_discussion)').all().map((r) => r.name));
    if (!cols.has('author_name')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN author_name TEXT');
    if (!cols.has('meta')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN meta TEXT');
  }
  ensureRoomTables(db);
}

/**
 * 幂等补齐讨论时间线表与索引（只补这一张，见 ensureSchema 的版本线说明）。
 * 已有表缺 attempt（v15 形状）或 author_name/meta（v28 之前）列时先补列、去掉旧唯一索引，再建当前 DDL。
 */
function ensureDiscussionSchema(db) {
  const hasTable = Boolean(db.prepare(
    "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_project_discussion'",
  ).get());
  let needsWrite = true;
  if (hasTable) {
    const cols = db.prepare('PRAGMA table_info(b_project_discussion)').all().map((r) => r.name);
    const hasAttempt = cols.includes('attempt');
    const hasAuthorName = cols.includes('author_name');
    const hasMeta = cols.includes('meta');
    const hasIndex = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index'
      AND name IN ('b_project_discussion_intent_attempt','b_project_discussion_decision')`).get().n === 2;
    if (hasAttempt && hasAuthorName && hasMeta && hasIndex) needsWrite = false;
  }
  if (!needsWrite) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (hasTable) {
      const cols = db.prepare('PRAGMA table_info(b_project_discussion)').all().map((r) => r.name);
      if (!cols.includes('attempt')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN attempt INTEGER');
      if (!cols.includes('author_name')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN author_name TEXT');
      if (!cols.includes('meta')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN meta TEXT');
      db.exec('DROP INDEX IF EXISTS b_project_discussion_intent_kind');
    }
    db.exec(DDL_DISCUSSION);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/**
 * v23 → v24：检索分词修订。
 *
 * 旧 search_text 是对整段文字（含 ASCII）滑窗切出的 bigram。ASCII 碎片（如 `-d`）会在
 * unicode61 里退化成单字母令牌，任何含该字母的条目都能被 OR 命中。这一级就地重算
 * b_items 与 b_docs 的派生列，再 rebuild 两张 FTS；不改任何权威字段，不丢数据。
 * 行级 UPDATE 会触发 FTS 同步，最后 rebuild 是幂等对账，防止触发器缺失留下影子索引。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom23(db) {
  const hasTable = (name) => Boolean(db.prepare(
    "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name));
  db.exec('BEGIN IMMEDIATE');
  try {
    // 历史迁移测试的局部夹具可能只有 b_items（没有 b_fts），或连 b_items 都没有；
    // 与其它迁移级一样：缺表就跳过对应步骤，不替夹具补造结构。
    if (hasTable('b_items')) {
      const items = db.prepare('SELECT rowid, title, body FROM b_items').all();
      const updItem = db.prepare('UPDATE b_items SET search_text = ? WHERE rowid = ?');
      for (const r of items) updItem.run(indexTerms(`${r.title} ${r.body}`), r.rowid);
      if (hasTable('b_fts')) db.exec("INSERT INTO b_fts(b_fts) VALUES('rebuild')");
    }
    if (hasTable('b_docs')) {
      const docs = db.prepare('SELECT rowid, title, body FROM b_docs').all();
      const updDoc = db.prepare('UPDATE b_docs SET search_text = ? WHERE rowid = ?');
      for (const r of docs) updDoc.run(indexTerms(`${r.title}\n${r.body}`), r.rowid);
      if (hasTable('b_docs_fts')) db.exec("INSERT INTO b_docs_fts(b_docs_fts) VALUES('rebuild')");
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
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
 * 为什么非空要**中止**：打开数据库就可能触发迁移，包括重启时。
 * DROP 非空表会丢失任务，必须先由人工确认如何迁移已有记录。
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
 * 没有改名、没有语义重编码，用 ALTER 即可保留已有任务。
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
 * v10 → v11：项目 / 交卷尝试 / Team 引用三张表 + `b_intents` 五列 + **一次状态语义拆分**。
 *
 * 这一级是**本项目第一次真正改动既有数据**（前面十级要么加表、要么加列、要么在有闸的前提下重建），
 * 所以它整体包在事务里：任何一步失败就回到 v10，不留"结构已变、版本没涨"的半迁移库。
 *
 * ## 为什么要拆 `abandoned`
 *
 * v10 的 `abandoned` 同时装着两件不同的事：
 * - **从没交过卷就放弃了**（`open` / `delegated` 阶段取消）——这是"取消"
 * - **交过卷但验收打回了**（`submitted` 阶段拒收）——这是"拒收"
 *
 * 两者唯一的机器可读区别就是**有没有 `result`**：`submitIntent` 要求 result 非空，
 * 所以"有 result 的 abandoned"一定是曾经交过卷的。判据写下：
 *
 * ```
 * state='abandoned' AND result 非空  → 'rejected'  （拒收；closed_at 置 NULL，因为它重新活过来了）
 * state='abandoned' AND result 为空  → 'cancelled' （取消；closed_at 保留）
 * ```
 *
 * `rejected` 的 `closed_at` 必须清成 NULL：`closed_at` 的语义是"这条任务终结了"，
 * 而拒收之后它还能重派——留着那一刻会让"未结"的定义（`NOT IN ('done','cancelled')`）自相矛盾。
 *
 * ## 为什么要补 `b_attempts`
 *
 * 拆分状态会**丢掉**"那次交的卷长什么样"——`abandoned → rejected` 之后，`b_intents.result`
 * 还是那一份，但**下一次交卷会覆盖它**。所以在拆分之前先把既有 result 落成 `attempt=1`：
 * 历史从这里开始有地方住。
 *
 * ## 不编数据，但也不删历史
 *
 * - `submitted_at` 留 NULL：旧库里没有可信的**提交**时刻，编一个就是假精确
 * - `delegated_at` 留 NULL：同上
 * - `attempt.decided_at` = 旧 `closed_at`：那是**真实发生过**的拒收/验收时刻，必须搬过去。
 *   曾经写成"反正 closed_at 要清空，这里就不补"——那是错的。清 `closed_at` 的理由是
 *   **它表达"任务终结"，而拒收之后任务没有终结**；"某时刻它被拒了一次"这件事不会因此不存在。
 * - `last_activity_at` = `COALESCE(closed_at, created_at)`，且**回填发生在清 `closed_at` 之前**：
 *   顺序反了，rejected 那些行会退化成 `created_at`，"最后一次真实活动"就被降级了。
 *
 * ## 幂等
 *
 * 每一列都先查 `table_info` 再 ALTER，每一张表都是 `IF NOT EXISTS`，
 * 状态转换只看 `state='abandoned'`（转完就没有了）——所以半途失败后重跑是安全的。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom10(db) {
  db.exec('BEGIN');
  try {
    // ── 1. b_intents 加五列（全部可空，存量兼容） ──
    // 存量任务的 project_id 只能是 NULL：「它属于哪个项目」v10 里根本没记过，
    // 从 b_seats.project_id 反推是**猜测**（一个席位可以在多个项目里存在，而任务是按次派的）。
    const cols = db.prepare('PRAGMA table_info(b_intents)').all().map((r) => r.name);
    const addCol = (name, type) => {
      if (!cols.includes(name)) db.exec(`ALTER TABLE b_intents ADD COLUMN ${name} ${type}`);
    };
    addCol('project_id', 'TEXT');
    addCol('delegated_at', 'INTEGER');
    addCol('last_activity_at', 'INTEGER');
    addCol('blocked_reason', 'TEXT');
    addCol('blocked_at', 'INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS b_intents_project ON b_intents(project_id, state)');

    // ── 2. 三张新表 ──
    db.exec(DDL_PROJECTS);
    db.exec(DDL_ATTEMPTS);
    db.exec(DDL_TEAM_LINKS);

    // ── 3. 先从**拆分前**的存量给 attempt=1 播种 ──
    //    必须在改 state 之前做：改完之后 'rejected' 与 native 的 rejected 混在一起，
    //    就分不清"哪一条是迁移来的"。这里只认 state='abandoned'。
    //
    // ⚠ **两件事各自存两个地方，别混成一件事**：
    //   · `decided_at` = 那次交卷被**判定**的时刻 = 旧 `closed_at`（真实发生过）
    //   · `submitted_at` = 那次交卷**提交**的时刻 = 旧库没记过 → NULL
    //   曾经写成"closed_at 反正要清空，所以这里不补 decided_at"——那是错的：
    //   `closed_at` 之所以要清，是因为它表达"任务终结了"，而拒收之后任务**没有终结**；
    //   **但"某年某月某日它被拒了一次"这件事真的发生过**，抹掉它等于删历史。
    db.exec(`
      INSERT OR IGNORE INTO b_attempts(intent_id, attempt, result, artifacts, submit_auth, verdict, decided_at)
      SELECT i.id, 1, i.result, COALESCE(i.artifacts, '[]'), i.submit_auth, NULL, i.closed_at
      FROM b_intents i
      WHERE i.state = 'abandoned'
        AND i.result IS NOT NULL AND TRIM(i.result) <> ''
    `);

    // ── 3'. last_activity_at：在**状态拆分之前**回填 ──
    //    必须在第 4 步把 rejected 的 closed_at 清成 NULL **之前**做，
    //    否则那些行会退化成 created_at，"最后一次真实活动"就被降级了。
    db.exec(`
      UPDATE b_intents
         SET last_activity_at = COALESCE(closed_at, created_at)
       WHERE last_activity_at IS NULL
    `);

    // ── 4. 拆状态：abandoned → rejected / cancelled ──
    //    拒收：曾经交过卷。closed_at 清 NULL——它重新进入了"未结"。
    //    （它被拒的那个时刻已经在 3 里进了 `b_attempts.decided_at`，
    //      也在 3' 里进了 `last_activity_at`，所以这里清掉不丢信息。）
    db.exec(`
      UPDATE b_intents
         SET state = 'rejected', closed_at = NULL
       WHERE state = 'abandoned'
         AND result IS NOT NULL AND TRIM(result) <> ''
    `);
    //    取消：从没交过卷。closed_at 保留（它确实终结了，且不会再活）。
    db.exec(`
      UPDATE b_intents
         SET state = 'cancelled'
       WHERE state = 'abandoned'
    `);

    // ── 5. 终态任务补 verdict：done 的那一次交卷 = verdict 'done' ──
    //    只给"有 result 的 done"补——没 result 的 done 是历史脏数据，编一个 verdict 就是伪造。
    db.exec(`
      INSERT OR IGNORE INTO b_attempts(intent_id, attempt, result, artifacts, submit_auth, verdict, decided_at)
      SELECT i.id, 1, i.result, COALESCE(i.artifacts, '[]'), i.submit_auth, 'done', i.closed_at
      FROM b_intents i
      WHERE i.state = 'done'
        AND i.result IS NOT NULL AND TRIM(i.result) <> ''
    `);
    db.exec(`
      UPDATE b_attempts SET verdict = 'done'
       WHERE verdict IS NULL
         AND intent_id IN (SELECT id FROM b_intents WHERE state = 'done')
         AND attempt = 1
    `);
    //    迁移出来的 rejected：verdict = 'rejected'。
    //    `decided_at` 已在第 3 步随 INSERT 一起写入（= 旧 closed_at），这里不再补。
    db.exec(`
      UPDATE b_attempts SET verdict = 'rejected'
       WHERE verdict IS NULL
         AND intent_id IN (SELECT id FROM b_intents WHERE state = 'rejected')
         AND attempt = 1
    `);

    // ── 6. 兜底：仍未回填 last_activity_at 的行（例如上面新增的 done 分支） ──
    //    幂等：第 3' 步已经填过的不会被动，因为条件是 IS NULL。
    db.exec(`
      UPDATE b_intents
         SET last_activity_at = COALESCE(closed_at, created_at)
       WHERE last_activity_at IS NULL
    `);

    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * v11 → v12：`b_attempts` 加**验收主体**三列。
 *
 * `decided_by_role` / `decided_by_seat_id` / `decided_by_session_id` 回答的是
 * 「这一次验收是谁判的」——role 是 Lead 还是项目负责人，席位是谁，窗口是哪一次。
 *
 * ## 只加列，一个旧值都不动
 *
 * 这一级**不碰** `verdict` / `note` / `submitted_at` / `decided_at`：
 * 它们记的是"判了什么、什么时候判的"，与"谁判的"是两回事。改前者就是篡改历史。
 *
 * ## 三列全部留 NULL，禁止猜 lead
 *
 * v11 及以前**从来没记过是谁点的验收**。回填 `'lead'` 看着合理（大多数确是 Lead），
 * 但那是在**审计记录上编数据**——而审计记录恰恰是唯一不能猜的地方。
 * 要它变成 `'lead'`，得有一次**真实的**验收动作写进去。
 *
 * ## 幂等
 *
 * 先查 `table_info` 再 ALTER，三列独立判断：半途失败的库重跑是安全的，
 * 已经加过的列不会重复加（SQLite 对重复 ALTER 会直接报 duplicate column）。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom11(db) {
  db.exec('BEGIN');
  try {
    const cols = db.prepare('PRAGMA table_info(b_attempts)').all().map((r) => r.name);
    const addCol = (name) => {
      if (!cols.includes(name)) db.exec(`ALTER TABLE b_attempts ADD COLUMN ${name} TEXT`);
    };
    addCol('decided_by_role');         // 'lead' | 'owner' | NULL(历史未知)
    addCol('decided_by_seat_id');      // owner 的持久席位；Lead 为 NULL
    addCol('decided_by_session_id');   // 实际执行验收的窗口；历史未知可为 NULL
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * v12 → v13：建 `b_project_events`，并给**存量项目补历史事件**。
 *
 * 这一级不是"加一张空表"，是**给已经存在的项目补它本该早就有的账**：
 * 没有这一步，v13 之前开的项目在事件史里是空白的——`listProjectEvents` 返回 `[]`，
 * 而它明明已经"开过、也许还关过"。空历史比没有这张表更误导（看起来像"从没打开过"）。
 *
 * ## 从 `b_projects` 自身能推出来的两件事
 *
 * | 事件 | 触发条件 | 时刻 |
 * |---|---|---|
 * | `opened` | **每一个**存量项目 | `created_at` |
 * | `closed` | 当前是 `done` / `cancelled` **且** 有 `closed_at` | `closed_at` |
 *
 * 为什么 `closed` 要额外要求 `closed_at` 非空：状态说"它现在是关的"，但**没有时刻**就
 * 意味着我们说不出它何时关的。补一条 `created_at` 冒充关闭时刻，就是把推测写成历史。
 * 那种行宁可没有 `closed` 事件——"缺失"是诚实的，"编一个"不是。
 *
 * ## `reopened` 不补
 *
 * 以前的项目**没有过**重开这回事（`reopenProject` 是这一级才有的）。
 * 硬造一条 `reopened` 等于承认一个从未发生的决定。
 *
 * ## actor 一律 NULL
 *
 * 旧库里没记过是谁开的、谁关的。**禁止猜 Lead**——同 v12 那条：审计记录不能编。
 *
 * ## 幂等
 *
 * 表是 `IF NOT EXISTS`；回填用 `NOT EXISTS` 判重（每个项目至多一条 `opened`、
 * 至多一条 `closed`）。半途失败后重跑不会补出第二份。
 *
 * @param {DatabaseSync} db
 */
function migrateFrom12(db) {
  db.exec('BEGIN');
  try {
    db.exec(DDL_PROJECT_EVENTS);

    // `b_projects` 是 v11 才建的。正常梯级上它一定在；但**半途失败的库**可能没有
    // （v10→v11 建表那一步挂了、版本却已涨）。那时回填会直接抛 `no such table`，
    // 把一个"少一张表"问题变成"整个库打不开"。没有项目表 = 没有项目可补事件。
    const hasProjects = Boolean(db.prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_projects'",
    ).get());
    if (!hasProjects) {
      db.exec('COMMIT');
      return;
    }

    // 每个存量项目补一条 opened（时刻 = created_at，那是它真实开出来的时刻）
    db.exec(`
      INSERT INTO b_project_events(project_id, action, verdict, note, actor_session_id, created_at)
      SELECT p.project_id, 'opened', NULL, NULL, NULL, p.created_at
      FROM b_projects p
      WHERE NOT EXISTS (
        SELECT 1 FROM b_project_events e
         WHERE e.project_id = p.project_id AND e.action = 'opened'
      )
    `);

    // 已关闭且有真实关闭时刻的，补一条 closed（没有 closed_at 的不补——不编时刻）
    db.exec(`
      INSERT INTO b_project_events(project_id, action, verdict, note, actor_session_id, created_at)
      SELECT p.project_id, 'closed', p.state, NULL, NULL, p.closed_at
      FROM b_projects p
      WHERE p.state IN ('done', 'cancelled')
        AND p.closed_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM b_project_events e
           WHERE e.project_id = p.project_id AND e.action = 'closed'
        )
    `);

    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * v17 → v18：交接契约一列（JSON）。
 *
 * 五段（决策/假设/未决/风险/影响面）存一份 JSON 而不是五列：它们是**一起写、一起读**的，
 * 拆列只会让"少写一段"变成合法状态；JSON 里缺哪段由 `recordHandoff` 校验。
 */
function migrateFrom17(db) {
  db.exec('BEGIN');
  try {
    const hasProjects = Boolean(db.prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_projects'",
    ).get());
    if (!hasProjects) {
      db.exec('COMMIT');
      return;
    }
    const cols = db.prepare('PRAGMA table_info(b_projects)').all().map((r) => r.name);
    if (!cols.includes('handoff_contract')) {
      db.exec('ALTER TABLE b_projects ADD COLUMN handoff_contract TEXT');
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * v16 → v17：语义通道的两列。
 *
 * `embedding` 可空：**没配 provider 的库整列是 NULL，召回完全不受影响**。
 * `embed_model` 记模型名——换模型等于换维度，靠它判断"哪些行需要重算"。
 */
function migrateFrom16(db) {
  db.exec('BEGIN');
  try {
    const hasItems = Boolean(db.prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_items'",
    ).get());
    if (!hasItems) {
      db.exec('COMMIT');
      return;
    }
    const cols = db.prepare('PRAGMA table_info(b_items)').all().map((r) => r.name);
    if (!cols.includes('embedding')) db.exec('ALTER TABLE b_items ADD COLUMN embedding BLOB');
    if (!cols.includes('embed_model')) db.exec('ALTER TABLE b_items ADD COLUMN embed_model TEXT');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/**
 * v13 → v14：项目增加四列结构化交接。只加可空列，不改旧项目，也不改事件史。
 * 每列独立判重，半途迁移与人为重跑都不会重复 ALTER；四列与同事务一起提交。
 * @param {DatabaseSync} db
 */
function migrateFrom13(db) {
  db.exec('BEGIN');
  try {
    // 旧迁移测试与半途库可能只有 attempts 等局部表；没有项目表就没有列可补，
    // 与 v12 回填事件一样跳过，而不是把局部历史库变成打不开。
    const hasProjects = Boolean(db.prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_projects'",
    ).get());
    if (!hasProjects) {
      db.exec('COMMIT');
      return;
    }
    const cols = db.prepare('PRAGMA table_info(b_projects)').all().map((r) => r.name);
    const addCol = (name, type) => {
      if (!cols.includes(name)) db.exec(`ALTER TABLE b_projects ADD COLUMN ${name} ${type}`);
    };
    addCol('handoff_summary', 'TEXT');
    addCol('next_action', 'TEXT');
    addCol('handoff_source_ref', 'TEXT');
    addCol('handoff_updated_at', 'INTEGER');
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败也要把原来的异常抛出去 */ }
    throw e;
  }
}

/** v14 → v15：新增 Project 讨论时间线。保留该级历史形状，后续由 v15→v16 升级。 */
function migrateFrom14(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(DDL_DISCUSSION_V15);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/** v15 → v16：dispatch/receipt 按 attempt 追加，消除返工后的 after=seq 增量盲区。 */
function migrateFrom15(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const hasTable = Boolean(db.prepare(
      "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'b_project_discussion'",
    ).get());
    if (hasTable) {
      const cols = db.prepare('PRAGMA table_info(b_project_discussion)').all().map((row) => row.name);
      if (!cols.includes('attempt')) db.exec('ALTER TABLE b_project_discussion ADD COLUMN attempt INTEGER');
      // 局部旧库夹具可能没有任务表；没有链接行可核对时跳过，不让纯补表迁移崩掉。
      const hasIntentHistory = ['b_intents', 'b_attempts'].every((table) => Boolean(db.prepare(
        "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(table)));
      // v15 的 dispatch 同时代表尚未交卷的 attempt 1，或返工后正在 delegated 的 MAX+1。
      // receipt 在 v15 展示最新 attempt，所以回填 MAX；无 attempt 的坏链接保持 NULL，不编历史。
      if (hasIntentHistory) db.exec(`
        UPDATE b_project_discussion AS d
           SET attempt = CASE
             WHEN d.kind = 'dispatch' AND EXISTS (
               SELECT 1 FROM b_intents i WHERE i.id = d.intent_id AND i.state = 'delegated'
             ) THEN COALESCE((SELECT MAX(a.attempt) FROM b_attempts a WHERE a.intent_id = d.intent_id), 0) + 1
             WHEN d.kind = 'dispatch' THEN COALESCE((
               SELECT MAX(a.attempt) FROM b_attempts a WHERE a.intent_id = d.intent_id
             ), 1)
             WHEN d.kind = 'receipt' THEN (
               SELECT MAX(a.attempt) FROM b_attempts a WHERE a.intent_id = d.intent_id
             )
             ELSE d.attempt
           END
         WHERE d.attempt IS NULL AND d.intent_id IS NOT NULL
      `);
      db.exec('DROP INDEX IF EXISTS b_project_discussion_intent_kind');
    }
    db.exec(DDL_DISCUSSION);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
    throw e;
  }
}

/**
 * `seat:` 的 `scope_id` 可带项目前缀（`<项目>/<席位>`），而 `b_seats.seat_id` 通常只存席位编号。
 * 写入与重算都要先剥掉前缀再比对，否则会把已开席位上的记忆误报为无主。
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
 * 岗位投影（`b_posts`）此时是否可信——**`post:` 无主判定的唯一前提**。
 * 它只是扫岗位目录得出的投影：还没扫过（`posts.scanned` 缺席）或目录不存在
 * （`posts.dir_missing`）时表就是空的，**空 ≠ 岗位不存在**，那时所有 post: 经验都会被误判无主。
 * 两个方向都要用这一份：`rebuildOrphans` / `bumpOrphanIfUnknown`（写侧）与目录层提醒。
 *
 * **调用期可能在迁移中**：`openIndex()` 建表后走到 `rebuildOrphans` 时，`b_evolve`
 * 可能还没随迁移补齐（v2 → … → 当前 的那几条迁移就在半途调它）。表缺席 ≠ 扫过，
 * 因此这里按"不可信"返回，而不是让 `no such table` 把整次迁移打断。
 * @param {DatabaseSync} db
 * @returns {boolean}
 */
export function postsUsable(db) {
  const mark = (key) => {
    let r;
    try { r = db.prepare('SELECT value FROM b_evolve WHERE key = ?').get(key); }
    catch { return 0; }                     // 迁移途中没有 b_evolve：判不出 = 不可信
    return r ? Number(r.value) : 0;
  };
  return mark('posts.scanned') > 0 && mark('posts.dir_missing') === 0;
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
 * `post:` 同理看扫描标记：`b_posts` 只是扫目录的投影，**从没扫过 / 目录不存在**时它是空的，
 * 那时把每条岗位级经验都判成无主，正是注释警告过的假警报。判据与写路径共用 `postsUsable`。
 *
 * ⚠ **只数 live（active/disputed）的条目**：取代后留在同一 scope 的历史行（superseded/retired）
 * 不需要再补岗位卡。把历史行也算进去，即使所有活动条目都已改挂，告警也不会消失。
 * 计数口径与 `catalog()` 的 live 一致：写进库但不可检索的条目，才值得报警。
 * @param {DatabaseSync} db
 */
export function rebuildOrphans(db) {
  db.exec('DELETE FROM b_orphan_scope');
  const post = db.prepare(`
    INSERT INTO b_orphan_scope(scope_kind, scope_id, n, first_seen)
    SELECT i.scope_kind, i.scope_id, COUNT(*), MIN(i.created_at)
    FROM b_items i
    WHERE i.scope_kind = 'post'
      AND i.state IN ('active', 'disputed')
      AND ? = 1
      AND NOT EXISTS (SELECT 1 FROM b_posts p WHERE p.post_id = i.scope_id)
    GROUP BY i.scope_kind, i.scope_id
  `).run(postsUsable(db) ? 1 : 0);
  // 席位身份层：只有**确实存在过席位**（哪怕已归档）才算"席位表可信"，
  // 空表说明还没开过席位，那时一条 seat: 记忆也判不出对错。迁移途中表可能还没补齐 → 不可信。
  let seatsKnown = false;
  try { seatsKnown = Number(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n) > 0; } catch { seatsKnown = false; }
  const seatIds = new Set(seatsKnown
    ? db.prepare('SELECT seat_id FROM b_seats').all().map((r) => r.seat_id)
    : []);
  const seatRows = seatsKnown
    ? db.prepare(`
      SELECT scope_id, COUNT(*) AS n, MIN(created_at) AS first
      FROM b_items WHERE scope_kind = 'seat' AND state IN ('active', 'disputed') GROUP BY scope_id
    `).all()
    : [];
  const ins = db.prepare('INSERT INTO b_orphan_scope(scope_kind, scope_id, n, first_seen) VALUES(?,?,?,?)');
  let seatChanges = 0;
  for (const r of seatRows) {
    // 用短编号与 `b_seats.seat_id` 比对，与增量写入一致。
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
    // 岗位投影不可信时判不出对错，不记（与 rebuildOrphans、目录层同口径）
    if (!postsUsable(db)) return;
    if (!db.prepare('SELECT 1 AS x FROM b_posts WHERE post_id = ?').get(scope.id)) rec();
    return;
  }
  if (scope.kind === 'seat') {
    // 席位表还空 ⇒ 还没开过席位，判不出对错，不记（与 rebuildOrphans 同口径）
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n) === 0) return;
    // 用短编号与 `b_seats.seat_id` 比对，与重算一致。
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
  // 私聊结论引用消息定位，先移除从表，与 truncate 顺序一致。
  for (const t of [...ALL_TABLES].reverse()) db.exec(`DROP TABLE IF EXISTS ${t}`);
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
    // 两个 FTS 虚拟表没有行可删，清空内容表后统一 rebuild
    if (t === 'b_fts' || t === 'b_docs_fts') continue;
    db.exec(`DELETE FROM ${t}`);
  }
  db.exec("INSERT INTO b_fts(b_fts) VALUES('rebuild')");
  db.exec("INSERT INTO b_docs_fts(b_docs_fts) VALUES('rebuild')");
}

let savepointSeq = 0;

/**
 * 同步写入共享事务：调用方未开事务时 BEGIN IMMEDIATE；已在事务内时用 SAVEPOINT 嵌套，
 * 不提交也不回滚外层事务。抛错时只撤销本次包装内的改动。
 */
export function withTransaction(db, work) {
  const nested = Boolean(db.isTransaction);
  const savepoint = `mind_tx_${++savepointSeq}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
    return result;
  } catch (e) {
    try {
      if (nested) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        db.exec('ROLLBACK');
      }
    } catch { /* 保留原始异常 */ }
    throw e;
  }
}

// 每条宿主消息都要读写进度。按连接复用两条语句，水位仍以事务内的查询为准。
const cursors = new WeakMap();
function progressStatements(db) {
  if (!cursors.has(db)) cursors.set(db, {
    read: db.prepare('SELECT last_seq FROM b_watermark WHERE session_id = ?'),
    advance: db.prepare(`
      INSERT INTO b_watermark(session_id, last_seq) VALUES(?, ?)
      ON CONFLICT(session_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)
    `),
  });
  return cursors.get(db);
}

/**
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @returns {number} 已消费到的 seq，-1 表示未消费
 */
export function watermark(db, sessionId) {
  return progressStatements(db).read.get(sessionId)?.last_seq ?? -1;
}

/**
 * 水位只前进，不回退。
 * @param {DatabaseSync} db
 * @param {string} sessionId
 * @param {number} seq
 */
export function advanceWatermark(db, sessionId, seq) {
  progressStatements(db).advance.run(sessionId, seq);
}

/** 与可见集共用同一组席位键。只接受实际登记的项目和历史短名。 */
export function seatScopeIds(seat) {
  const canonical = seat.seat_id.includes('/') ? seat.seat_id : `${seat.project_id}/${seat.seat_id}`;
  return [canonical, seatIdOf(seat.seat_id)];
}

/** 新条目或文档省略范围时，普通成员默认写当前席位。根会话保留 org 默认值。 */
export function defaultWriteScope(actor) {
  const seat = actor?.seats[0];
  return seat && !actor.lead ? scopeKey('seat', seatScopeIds(seat)[0]) : 'org';
}

/** 写权限只认宿主身份与活跃绑定，不能从可见集、目录名或工具参数推导。 */
export function canWriteScope(actor, { kind, id }) {
  if (!actor || !Array.isArray(actor.seats)) return false;
  if (kind === 'project_post' && !projectPostParts(id)) return false;
  if (actor.lead === true) return true;
  return actor.seats.some((seat) => {
    if (kind === 'project') return seat.project_id === id && Number(seat.is_owner) === 1;
    if (kind === 'post') return seat.post_id === id;
    if (kind === 'project_post') return projectPostId(seat) === id;
    if (kind === 'seat') return seatScopeIds(seat).includes(id);
    return false;
  });
}

/**
 * 席位可见的 scope 集合（**唯一一处构造**）。
 *
 * `recall` 与 `headlines` 以前各写一遍——两处各写一遍就是下一个"七次坑"。
 * 现在两边都调这个函数；装配期同步、零文件 IO。
 *
 * 席位看到通用、本项目、本岗位、本项目同岗记忆，以及自己的席位草稿。
 * `post` 由 `b_seats` 反查（一次点查），不让调用方多传参数——多一个参数就是多一处真相。
 *
 * @param {DatabaseSync} db
 * @param {{member?:string, projects?:string[], lead?:boolean}} [viewer]
 * @returns {{kind:string, id:string}[]}
 */
export function viewerScopes(db, viewer) {
  const scopes = [];
  const seen = new Set();
  const add = (kind, id) => {
    const key = JSON.stringify([kind, id]);
    if (seen.has(key)) return;
    seen.add(key);
    scopes.push({ kind, id });
  };
  add('org', '');
  for (const p of viewer?.projects ?? []) add('project', p);

  // 根会话 Lead 是组织级身份：默认能看见全部已知项目与已登记岗位。
  // 这个宽度只在调用方明确传 lead:true 时开启；未绑定的子代理绝不能继承。
  if (viewer?.lead === true) {
    const projects = db.prepare(`
      SELECT scope_id AS id FROM b_items WHERE scope_kind = 'project'
      UNION SELECT project_id AS id FROM b_seats
      UNION SELECT project_id AS id FROM b_projects
      ORDER BY id
    `).all();
    for (const row of projects) if (row.id) add('project', String(row.id));
  }

  const member = viewer?.member;
  if (member) {
    // b_seats 保存短 seat_id；记忆的规范 seat scope 是 <project>/<seat>。
    // 规范形式与旧短形式都进入可见集，保证旧条目仍可召回。
    const rawSeatId = seatIdOf(member);
    // 先按传入的 seat_id 精确查找，再尝试短形式，兼容旧事件中的全编码席位。
    const findSeat = db.prepare(
      "SELECT seat_id, post_id, project_id FROM b_seats WHERE seat_id = ? AND state = 'active'",
    );
    const seat = findSeat.get(member) ?? findSeat.get(rawSeatId);
    if (seat) {
      for (const id of seatScopeIds(seat)) add('seat', id);
      if (seat.post_id) add('post', seat.post_id);
      const pair = projectPostId(seat);
      if (pair) add('project_post', pair);
    } else {
      // 未知席位保留调用方给出的范围，让查询如实查不到，而不是猜一个项目前缀。
      add('seat', member);
    }
  }
  if (viewer?.lead === true) {
    const posts = db.prepare(`
      SELECT post_id AS id FROM b_seats
      UNION SELECT post_id AS id FROM b_posts WHERE status = 'ok'
      ORDER BY id
    `).all();
    for (const row of posts) if (row.id) add('post', String(row.id));
    for (const row of db.prepare("SELECT DISTINCT scope_id FROM b_items WHERE scope_kind='project_post'").all()) {
      if (projectPostParts(row.scope_id)) add('project_post', row.scope_id);
    }
    // **席位也要展开**：Lead 是组织级身份。只展开 project/post 会让席位私有经验
    // 在 query 和 ids 两条路径都不可见。与 member 分支一样，兼容规范形式和旧短形式。
    const seats = db.prepare(`
      SELECT seat_id, project_id FROM b_seats WHERE state = 'active'
      UNION SELECT scope_id AS seat_id, '' AS project_id FROM b_items WHERE scope_kind = 'seat'
    `).all();
    for (const row of seats) {
      if (!row.seat_id) continue;
      if (!row.seat_id.includes('/') && row.project_id) add('seat', `${row.project_id}/${row.seat_id}`);
      add('seat', seatIdOf(row.seat_id));
    }
  }
  return viewer?.projectPostOnly ? scopes.filter(s => s.kind === 'project_post') : scopes;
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
    // 切模式时部分进度和待补位置仍属于同一个宿主会话。
    sessions: one(`SELECT COUNT(DISTINCT CASE
      WHEN session_id GLOB 'items:*' OR session_id GLOB 'deferred:*'
        THEN substr(session_id, instr(session_id, ':') + 1)
      ELSE session_id END) AS n FROM b_watermark`),
  };
}
