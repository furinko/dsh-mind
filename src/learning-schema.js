// 工作事件只保存定位与必要的短摘要。v30 起的批次表和相关列仅为读取历史和备份兼容保留。
export const LEARNING_TABLES = ['b_learning_runs', 'b_learning_events', 'b_lessons', 'b_lesson_uses', 'b_lesson_links'];

export const LEARNING_DDL = `
CREATE TABLE IF NOT EXISTS b_learning_runs (
  id            TEXT PRIMARY KEY,
  started_at    INTEGER NOT NULL,
  lease_until   INTEGER NOT NULL,
  finished_at   INTEGER,
  status        TEXT NOT NULL CHECK(status IN ('running','done','failed','expired','cancelled')),
  model         TEXT NOT NULL,
  event_count   INTEGER NOT NULL,
  lesson_count  INTEGER NOT NULL DEFAULT 0,
  linked_count  INTEGER,
  error         TEXT
);
CREATE INDEX IF NOT EXISTS b_learning_runs_time ON b_learning_runs(started_at);
CREATE UNIQUE INDEX IF NOT EXISTS b_learning_active ON b_learning_runs(status) WHERE status='running';

CREATE TABLE IF NOT EXISTS b_learning_events (
  id           INTEGER PRIMARY KEY,
  dedup_key    TEXT NOT NULL UNIQUE,
  project_id   TEXT NOT NULL,
  post_id      TEXT NOT NULL,
  seat_id      TEXT NOT NULL,
  intent_id    TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  detail       TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  eligible_at  INTEGER NOT NULL,
  tries        INTEGER NOT NULL DEFAULT 0,
  run_id       TEXT,
  reviewed_at  INTEGER,
  outcome      TEXT,
  execution_key TEXT,
  review_prompts INTEGER,
  review_basis TEXT
);
CREATE INDEX IF NOT EXISTS b_learning_queue ON b_learning_events(eligible_at,id)
  WHERE reviewed_at IS NULL AND run_id IS NULL;
CREATE INDEX IF NOT EXISTS b_learning_attempt ON b_learning_events(intent_id,attempt,id);

CREATE TABLE IF NOT EXISTS b_lessons (
  id            TEXT PRIMARY KEY,
  source_event  INTEGER NOT NULL,
  project_id    TEXT NOT NULL,
  post_id       TEXT NOT NULL,
  seat_id       TEXT NOT NULL,
  title         TEXT NOT NULL,
  situation     TEXT NOT NULL,
  method        TEXT NOT NULL,
  validation    TEXT NOT NULL,
  limits        TEXT NOT NULL,
  visibility    TEXT NOT NULL CHECK(visibility IN ('project','post','withdrawn')),
  item_id       TEXT UNIQUE,
  concern       TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS b_lessons_post ON b_lessons(post_id,visibility,project_id);
CREATE INDEX IF NOT EXISTS b_lessons_match ON b_lessons(post_id,project_id,method);
CREATE INDEX IF NOT EXISTS b_lessons_source ON b_lessons(source_event);

-- 只折叠候选，不覆盖原文、权限、出处或采用证据。关系限制为单层，拆分不需要还原旧数据。
CREATE TABLE IF NOT EXISTS b_lesson_links (
  child_id    TEXT PRIMARY KEY NOT NULL REFERENCES b_lessons(id) ON DELETE CASCADE,
  parent_id   TEXT NOT NULL REFERENCES b_lessons(id) ON DELETE CASCADE,
  relation    TEXT NOT NULL CHECK(relation IN ('same','extension')),
  origin      TEXT NOT NULL CHECK(origin IN ('member','review','exact','board')),
  created_at  INTEGER NOT NULL,
  CHECK(child_id <> parent_id)
);
CREATE INDEX IF NOT EXISTS b_lesson_links_parent ON b_lesson_links(parent_id,created_at);

CREATE TABLE IF NOT EXISTS b_lesson_uses (
  intent_id    TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  lesson_id    TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  seat_id      TEXT NOT NULL,
  application  TEXT NOT NULL,
  artifact     TEXT NOT NULL,
  applied_at   INTEGER NOT NULL,
  finding      TEXT CHECK(finding IN ('confirmed','counterexample')),
  evidence     TEXT,
  reviewer     TEXT,
  checked_at   INTEGER,
  PRIMARY KEY(intent_id,attempt,lesson_id)
);
CREATE INDEX IF NOT EXISTS b_lesson_uses_lesson ON b_lesson_uses(lesson_id,finding);
`;
