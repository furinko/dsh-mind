import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { openIndex, REQUIRED_SCHEMA_OBJECTS, SCHEMA_VERSION } from '../src/db.js';
import {
  appendDiscussionInTx, DDL_DISCUSSION_V15, listDiscussionEntries,
  readDiscussionEntry, withDiscussionTx,
} from '../src/discussion-store.js';
import {
  advanceGroupMemberCursor, ensureRoomTables, getGroupMember, getGroupMemberBySession,
  getRoomSettings, listGroupMembers, saveGroupMember, saveRoomSettings,
} from '../src/room-store.js';
import { createTempDir } from './helpers/temp-dir.js';

// v27 的讨论表形状：已有 attempt 与新唯一索引，尚无 author_name / meta。
const DDL_DISCUSSION_V27 = `
CREATE TABLE b_project_discussion (
  project_id       TEXT NOT NULL,
  seq              INTEGER NOT NULL,
  kind             TEXT NOT NULL,
  body             TEXT,
  actor_session_id TEXT,
  seat_id          TEXT,
  intent_id        TEXT,
  in_reply_to_seq  INTEGER,
  attempt          INTEGER,
  dedup_key        TEXT,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, seq)
);
CREATE INDEX b_project_discussion_after ON b_project_discussion(project_id, seq);
CREATE UNIQUE INDEX b_project_discussion_dedup
  ON b_project_discussion(project_id, kind, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE UNIQUE INDEX b_project_discussion_intent_attempt
  ON b_project_discussion(intent_id, kind, attempt)
  WHERE intent_id IS NOT NULL AND attempt IS NOT NULL;
`;

function assertCurrentStructure(db) {
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
  const present = new Set(
    db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite!_%' ESCAPE '!'")
      .all().map((r) => `${r.type}:${r.name}`),
  );
  for (const key of ['table:b_group_members', 'table:b_group_rooms', 'index:b_group_members_session', 'table:b_mind_settings']) {
    assert.ok(present.has(key), `缺结构 ${key}`);
    assert.ok(REQUIRED_SCHEMA_OBJECTS.includes(key), `REQUIRED_SCHEMA_OBJECTS 未收录 ${key}`);
  }
  for (const entry of REQUIRED_SCHEMA_OBJECTS) {
    assert.ok(present.has(entry), `REQUIRED_SCHEMA_OBJECTS 缺项（openIndex 的 assertStructure 应已拒绝）：${entry}`);
  }
  const cols = db.prepare('PRAGMA table_info(b_project_discussion)').all().map((r) => r.name);
  for (const col of ['attempt', 'author_name', 'meta']) assert.ok(cols.includes(col), `讨论表缺列 ${col}`);
}

const assertBadInput = (fn) => assert.throws(fn, (err) => {
  assert.ok(err instanceof Error, '应抛 Error');
  assert.match(err.message, /[\u4e00-\u9fa5]/, `错误信息应是可读中文：${err.message}`);
  return true;
});

test('新库 openIndex 直接是 v28：两新表、索引与讨论新列齐备，内存库重复 ensure 与文件库重开均幂等', () => {
  const mem = openIndex(':memory:');
  try {
    assertCurrentStructure(mem);
    ensureRoomTables(mem);
    ensureRoomTables(mem);
    assertCurrentStructure(mem);
  } finally { mem.close(); }

  const dir = createTempDir('mind-room-fresh-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  try {
    assertCurrentStructure(db);
    saveRoomSettings(db, 'p', { notice: '首轮' }, 10);
    saveGroupMember(db, 'p', 'seat-a', { sessionId: 'sess-a' }, 10);
  } finally { db.close(); }

  db = openIndex(file);
  try {
    assertCurrentStructure(db);
    assert.equal(getRoomSettings(db, 'p').notice, '首轮');
    assert.equal(getGroupMember(db, 'p', 'seat-a').sessionId, 'sess-a');
  } finally { db.close(); }

  db = openIndex(file);
  try {
    assertCurrentStructure(db);
    assert.equal(listGroupMembers(db, 'p').length, 1);
  } finally { db.close(); }
});

test('v27 库升到 v28：补两新表与讨论两新列、旧讨论和记忆不丢，重跑幂等', () => {
  const dir = createTempDir('mind-room-v27-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  try {
    db.exec(`
      INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,
        source_type,trust,evidence,state,created_at,updated_at)
      VALUES('keep','fact','保留记忆','正文','保留记忆','lead','org','',
        'verified','A','逐字证据','active',1,1);
      INSERT INTO b_project_discussion(project_id,seq,kind,body,attempt,created_at)
      VALUES('p',1,'discussion','v27 旧讨论',NULL,123);
    `);
    db.exec('DROP TABLE b_project_discussion');
    db.exec(DDL_DISCUSSION_V27);
    db.exec("INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) VALUES('p',1,'discussion','v27 旧讨论',123)");
    db.exec('DROP TABLE b_group_members');
    db.exec('DROP TABLE b_group_rooms');
    db.exec('PRAGMA user_version = 27');
  } finally { db.close(); }

  for (let round = 0; round < 2; round += 1) {
    db = openIndex(file);
    try {
      assertCurrentStructure(db);
      const entry = readDiscussionEntry(db, 'p', 1);
      assert.equal(entry.body, 'v27 旧讨论');
      assert.equal(entry.authorName, null);
      assert.equal(entry.meta, null);
      assert.equal(db.prepare("SELECT title FROM b_items WHERE id = 'keep'").get().title, '保留记忆');
      assert.equal(listGroupMembers(db, 'p').length, 0);
      assert.equal(getRoomSettings(db, 'p'), null);
    } finally { db.close(); }
  }
});

test('v15/v16 形状讨论表走 ensureDiscussionSchema 或迁移梯子后均补齐 author_name/meta，不漏列', () => {
  const dir = createTempDir('mind-room-ensure-disc-');
  const cases = [
    { version: 15, ddl: DDL_DISCUSSION_V15 },
    { version: 16, ddl: DDL_DISCUSSION_V15 },
    // 已有 attempt 与 b_project_discussion_intent_attempt，只缺 author_name/meta：专门咬 needsWrite 漏判。
    { version: 16, ddl: DDL_DISCUSSION_V27 },
    { version: 27, ddl: DDL_DISCUSSION_V27 },
  ];
  for (const [i, c] of cases.entries()) {
    const file = join(dir, `case-${i}.db`);
    let db = openIndex(file);
    try {
      db.exec('DROP TABLE b_project_discussion');
      db.exec(c.ddl);
      db.exec("INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) VALUES('p',1,'discussion','历史正文',77)");
      if (c.ddl === DDL_DISCUSSION_V27) {
        db.exec('CREATE UNIQUE INDEX b_project_discussion_intent_kind ON b_project_discussion(intent_id, kind) WHERE intent_id IS NOT NULL');
      }
      db.exec(`PRAGMA user_version = ${c.version}`);
    } finally { db.close(); }

    db = openIndex(file);
    try {
      assertCurrentStructure(db);
      assert.equal(readDiscussionEntry(db, 'p', 1).body, '历史正文', `case ${i}`);
      assert.equal(readDiscussionEntry(db, 'p', 1).authorName, null, `case ${i}`);
      const legacy = db.prepare(
        "SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = 'b_project_discussion_intent_kind'",
      ).get();
      assert.equal(Boolean(legacy), false, `case ${i}：旧 intent_kind 唯一索引应已移除`);
    } finally { db.close(); }
  }
});

test('saveRoomSettings / getRoomSettings：默认值、partial 合并、now 覆盖与非法值拒绝', () => {
  const db = openIndex(':memory:');
  try {
    assert.equal(getRoomSettings(db, 'p'), null);
    const defaults = saveRoomSettings(db, 'p', {}, 1000);
    assert.deepEqual(defaults, {
      projectId: 'p',
      adminSeatId: null,
      replyMode: 'admin',
      maxHops: 4,
      personaMode: 'medium',
      notice: '',
      writeMode: 'readonly',
      updatedAt: 1000,
    });
    assert.deepEqual(getRoomSettings(db, 'p'), defaults);

    const merged1 = saveRoomSettings(db, 'p', { adminSeatId: 'seat-lead', maxHops: 8, notice: '群公告' }, 2000);
    assert.equal(merged1.adminSeatId, 'seat-lead');
    assert.equal(merged1.maxHops, 8);
    assert.equal(merged1.notice, '群公告');
    assert.equal(merged1.replyMode, 'admin');
    assert.equal(merged1.personaMode, 'medium');
    assert.equal(merged1.updatedAt, 2000);

    const merged2 = saveRoomSettings(db, 'p', { replyMode: 'all', personaMode: 'off' }, 3000);
    assert.equal(merged2.replyMode, 'all');
    assert.equal(merged2.personaMode, 'off');
    assert.equal(merged2.maxHops, 8, '未给字段保留旧值');
    assert.equal(merged2.notice, '群公告');
    assert.equal(merged2.adminSeatId, 'seat-lead');
    assert.equal(merged2.updatedAt, 3000);
    assert.equal(saveRoomSettings(db, 'p', { personaMode: 'light' }, 3100).personaMode, 'light');
    assert.equal(saveRoomSettings(db, 'p', { adminSeatId: null }, 3200).adminSeatId, null);
    assert.equal(saveRoomSettings(db, 'p', { notice: '字'.repeat(500) }, 3300).notice.length, 500);

    const snapshot = getRoomSettings(db, 'p');
    for (const bad of [
      { maxHops: 0 }, { maxHops: 13 }, { maxHops: 2.5 }, { maxHops: '4' },
      { replyMode: 'everyone' }, { personaMode: 'high' },
      { writeMode: 'direct' }, { writeMode: 'confirm' },
      { notice: '字'.repeat(501) }, { notice: 123 },
      { adminSeatId: '' }, { adminSeatId: '   ' },
    ]) {
      assertBadInput(() => saveRoomSettings(db, 'p', bad, 9999));
    }
    assert.deepEqual(getRoomSettings(db, 'p'), snapshot, '非法 patch 不得改动已存行');
    assertBadInput(() => saveRoomSettings(db, '', {}, 1));
  } finally { db.close(); }
});

test('群成员读写：partial patch 不清空未给字段、displayNameOverride 归一、布尔往返与按 session 反查', () => {
  const db = openIndex(':memory:');
  try {
    assert.equal(getGroupMember(db, 'p', 'seat-b'), null);
    assert.deepEqual(saveGroupMember(db, 'p', 'seat-b', {}, 100), {
      projectId: 'p',
      seatId: 'seat-b',
      sessionId: null,
      lastSeenSeq: 0,
      personaOverride: null,
      displayNameOverride: null,
      personaNote: null,
      modelOverride: null,
      enabled: true,
      updatedAt: 100,
    });

    saveGroupMember(db, 'p', 'seat-a', {
      sessionId: 'sess-1',
      personaOverride: '冷静克制',
      displayNameOverride: '  阿紫  ',
      personaNote: '喜欢引用歌词',
      enabled: false,
    }, 200);
    assert.equal(getGroupMember(db, 'p', 'seat-a').displayNameOverride, '阿紫');
    assert.equal(getGroupMember(db, 'p', 'seat-a').enabled, false);

    const partial = saveGroupMember(db, 'p', 'seat-a', { lastSeenSeq: 12 }, 300);
    assert.equal(partial.lastSeenSeq, 12);
    assert.equal(partial.sessionId, 'sess-1');
    assert.equal(partial.personaOverride, '冷静克制');
    assert.equal(partial.displayNameOverride, '阿紫');
    assert.equal(partial.personaNote, '喜欢引用歌词');
    assert.equal(partial.enabled, false, 'partial patch 不改 enabled');
    assert.equal(partial.updatedAt, 300);

    assert.equal(saveGroupMember(db, 'p', 'seat-a', { enabled: true }, 400).enabled, true);
    assert.equal(saveGroupMember(db, 'p', 'seat-a', { enabled: false }, 500).enabled, false);
    assert.equal(saveGroupMember(db, 'p', 'seat-a', { displayNameOverride: '   ' }, 600).displayNameOverride, null);
    assert.equal(saveGroupMember(db, 'p', 'seat-a', { displayNameOverride: '字'.repeat(40) }, 700).displayNameOverride.length, 40);
    assert.equal(saveGroupMember(db, 'p', 'seat-a', { personaNote: '字'.repeat(300) }, 800).personaNote.length, 300);

    assert.equal(getGroupMemberBySession(db, 'sess-1').seatId, 'seat-a');
    assert.equal(getGroupMemberBySession(db, ''), null);
    assert.equal(getGroupMemberBySession(db, null), null);
    assert.equal(getGroupMemberBySession(db, 'no-such-session'), null);
    saveGroupMember(db, 'p', 'seat-a', { sessionId: null }, 900);
    assert.equal(getGroupMemberBySession(db, 'sess-1'), null);
    assert.equal(getGroupMember(db, 'p', 'seat-a').sessionId, null);

    saveGroupMember(db, 'q', 'seat-a', { sessionId: 'sess-q' }, 1000);
    assert.deepEqual(listGroupMembers(db, 'p').map((m) => m.seatId), ['seat-a', 'seat-b']);
    assert.deepEqual(listGroupMembers(db, 'q').map((m) => m.seatId), ['seat-a']);
    assert.equal(listGroupMembers(db, 'p')[1].projectId, 'p');

    const beforeBad = getGroupMember(db, 'p', 'seat-b');
    for (const bad of [
      { displayNameOverride: '字'.repeat(41) }, { displayNameOverride: 42 },
      { personaNote: '字'.repeat(301) }, { personaNote: 7 },
      { personaOverride: 123 }, { sessionId: 123 },
      { lastSeenSeq: -1 }, { lastSeenSeq: 1.5 },
      { enabled: 1 }, { enabled: 0 },
    ]) {
      assertBadInput(() => saveGroupMember(db, 'p', 'seat-b', bad, 9999));
    }
    assert.deepEqual(getGroupMember(db, 'p', 'seat-b'), beforeBad);
    assertBadInput(() => saveGroupMember(db, 'p', '', {}, 1));
  } finally { db.close(); }
});

test('advanceGroupMemberCursor：游标只前进不后退，返回最新数值且不替缺席成员建行', () => {
  const db = openIndex(':memory:');
  try {
    assert.equal(advanceGroupMemberCursor(db, 'p', 'ghost', 9, 100), null);
    assert.equal(getGroupMember(db, 'p', 'ghost'), null);

    saveGroupMember(db, 'p', 'seat-a', { lastSeenSeq: 5 }, 100);
    assert.equal(advanceGroupMemberCursor(db, 'p', 'seat-a', 12, 200), 12);
    assert.equal(advanceGroupMemberCursor(db, 'p', 'seat-a', 8, 300), 12);
    assert.equal(advanceGroupMemberCursor(db, 'p', 'seat-a', 12, 400), 12);
    const m = getGroupMember(db, 'p', 'seat-a');
    assert.equal(m.lastSeenSeq, 12);

    const next = advanceGroupMemberCursor(db, 'p', 'seat-a', 20);
    assert.equal(next, 20);
    assert.equal(typeof next, 'number');
    assert.ok(getGroupMember(db, 'p', 'seat-a').updatedAt > 0);

    assertBadInput(() => advanceGroupMemberCursor(db, 'p', 'seat-a', -1, 500));
    assertBadInput(() => advanceGroupMemberCursor(db, 'p', 'seat-a', 1.5, 500));
    assert.equal(getGroupMember(db, 'p', 'seat-a').lastSeenSeq, 20);
  } finally { db.close(); }
});

test('appendDiscussionInTx 写 authorName/meta，readDiscussionEntry 读回对象；P9 缺省为 null 且旧字段不动', () => {
  const db = openIndex(':memory:');
  try {
    const first = withDiscussionTx(db, () => appendDiscussionInTx(db, {
      projectId: 'p', kind: 'discussion', body: '带展示名和元数据',
      authorName: '星夜', meta: { batchId: 'b-1', mentions: ['seat-a'], color: 2 }, now: 100,
    }));
    assert.equal(first.seq, 1);
    assert.equal(first.authorName, '星夜');
    assert.deepEqual(first.meta, { batchId: 'b-1', mentions: ['seat-a'], color: 2 });
    assert.deepEqual(JSON.parse(JSON.stringify(first)), first, '宿主无损 JSON 往返不丢字段');

    const readBack = readDiscussionEntry(db, 'p', 1);
    assert.equal(readBack.authorName, '星夜');
    assert.deepEqual(readBack.meta, { batchId: 'b-1', mentions: ['seat-a'], color: 2 });
    assert.equal(readBack.body, '带展示名和元数据');
    const raw = db.prepare('SELECT author_name, meta FROM b_project_discussion WHERE project_id = ? AND seq = 1').get('p');
    assert.equal(raw.author_name, '星夜');
    assert.equal(typeof raw.meta, 'string');

    const plain = appendDiscussionInTx(db, { projectId: 'p', kind: 'discussion', body: 'P9 普通发言', now: 101 });
    assert.equal(plain.authorName, null);
    assert.equal(plain.meta, null);
    assert.equal(plain.actor, 'lead');
    assert.equal(plain.intentState, null);
    assert.equal(plain.intentLastError, null);
    assert.equal(plain.attemptVerdict, null);
    assert.equal(plain.attemptNote, null);
    const plainRead = readDiscussionEntry(db, 'p', plain.seq);
    assert.equal(plainRead.meta, null);
    assert.equal(plainRead.authorName, null);

    const fromString = appendDiscussionInTx(db, {
      projectId: 'p', kind: 'discussion', body: '字符串 meta', meta: '{"k":"v"}', authorName: '文字串', now: 102,
    });
    assert.deepEqual(fromString.meta, { k: 'v' });
    assert.deepEqual(readDiscussionEntry(db, 'p', fromString.seq).meta, { k: 'v' });

    const badJson = appendDiscussionInTx(db, {
      projectId: 'p', kind: 'discussion', body: '坏 JSON 不炸读取', meta: '{broken', now: 103,
    });
    assert.equal(readDiscussionEntry(db, 'p', badJson.seq).meta, null);
    assert.equal(db.prepare('SELECT meta FROM b_project_discussion WHERE project_id = ? AND seq = ?').get('p', badJson.seq).meta, '{broken');

    const listed = listDiscussionEntries(db, { projectId: 'p' });
    assert.equal(listed.entries.length, 4);
    assert.deepEqual(listed.entries[0].meta, { batchId: 'b-1', mentions: ['seat-a'], color: 2 });
    assert.equal(listed.entries[1].meta, null);
  } finally { db.close(); }
});

test('群成员 modelOverride 存对象或 null 并校验 provider/model 必填', async () => {
  const { openIndex } = await import('../src/db.js');
  const { saveGroupMember, getGroupMember } = await import('../src/room-store.js');
  const db = openIndex(':memory:');
  try {
    saveGroupMember(db, 'p', 's', { modelOverride: { provider: 'prov-a', model: 'm-1', reasoningEffort: 'low' } });
    assert.deepEqual(getGroupMember(db, 'p', 's').modelOverride, { provider: 'prov-a', model: 'm-1', reasoningEffort: 'low' });
    saveGroupMember(db, 'p', 's', { modelOverride: null });
    assert.equal(getGroupMember(db, 'p', 's').modelOverride, null);
    assert.throws(() => saveGroupMember(db, 'p', 's', { modelOverride: { provider: 'p' } }), /modelOverride/);
  } finally { db.close(); }
});


test('早期群成员表缺 model_override 时升级或重开均可保留会话、游标和成员设置', () => {
  for (const version of [28, 29]) {
    const file = join(createTempDir('mind-room-model-column-'), 'idx.db');
    let db = openIndex(file);
    let original;
    try {
      original = saveGroupMember(db, 'p', 's', {
        sessionId: 'existing', lastSeenSeq: 17, displayNameOverride: '席位甲', enabled: false,
      }, 123);
      db.exec('ALTER TABLE b_group_members DROP COLUMN model_override');
      db.exec('PRAGMA user_version = ' + version);
    } finally { db.close(); }
    const modelOverride = { provider: 'provider', model: 'test' };
    db = openIndex(file);
    try {
      assertCurrentStructure(db);
      assert.deepEqual(getGroupMember(db, 'p', 's'), original);
      assert.deepEqual(saveGroupMember(db, 'p', 's', { modelOverride }, 456).modelOverride, modelOverride);
    } finally { db.close(); }
    db = openIndex(file);
    try {
      assert.deepEqual(getGroupMember(db, 'p', 's'), { ...original, modelOverride, updatedAt: 456 });
      assert.equal(db.prepare("SELECT count(*) AS n FROM pragma_table_info('b_group_members') WHERE name='model_override'").get().n, 1);
    } finally { db.close(); }
  }
});

test('v28 → v29 迁移：只新增 b_mind_settings 空表、user_version 推到当前版本，其余数据原样保留', () => {
  const dir = createTempDir('mind-room-v28-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  try {
    db.exec(`INSERT INTO b_mind_settings(key,value,updated_at) VALUES('probe','{}',1)`);
    db.exec(`DROP TABLE b_mind_settings`);
    db.exec(`PRAGMA user_version = 28`);
    db.exec(`INSERT INTO b_group_rooms(project_id,admin_seat_id,reply_mode,max_hops,persona_mode,notice,write_mode,updated_at)
      VALUES('p','s','admin',4,'medium','','readonly',1)`);
  } finally { db.close(); }

  for (let round = 0; round < 2; round += 1) {
    db = openIndex(file);
    try {
      assertCurrentStructure(db);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM b_mind_settings").get().n), 0, '新设置表从空表起步，不带任何默认挂载');
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM b_group_rooms").get().n), 1);
    } finally { db.close(); }
  }
});
