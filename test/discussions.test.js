import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { openSeat, bindSeat, archiveSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { submitIntent } from '../src/intents.js';
import { executeDiscussion } from '../src/discussions.js';
import { createRoomService } from '../src/room.js';
import { getGroupMember } from '../src/room-store.js';
import {
  DDL_DISCUSSION_V15, listDiscussionEntries, readDiscussionEntry,
} from '../src/discussion-store.js';
import { createTempDir } from './helpers/temp-dir.js';

const ROOT = { agent: { session: { id: 'root-lead', header: {} } }, signal: new AbortController().signal };
const MEMBER = { agent: { session: { id: 'member-session', header: { origin: 'subagent' } } } };
const UNBOUND = { agent: { session: { id: 'unbound-subagent', header: { origin: 'subagent' } } } };

function project(db, id = 'p') {
  openSeat(db, { seat_id: `${id}-owner`, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `验证 ${id} 讨论`, owner_seat_id: `${id}-owner`, now: 1 });
  db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1)
    ON CONFLICT(key) DO UPDATE SET value=1;
    INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)
    ON CONFLICT(post_id) DO NOTHING;`);
}

function fakeBridge({ hasSkills = true, startBehavior, continueBehavior } = {}) {
  const calls = { start: [], continue: [], selectModel: [], interrupt: [] };
  let handlers = null;
  let counter = 0;
  return {
    calls,
    bridge: {
      hasSkills: () => hasSkills,
      resolveRootSessionId: (preferred) => preferred ?? 'root-fallback',
      subscribe(h) { handlers = h; return () => { handlers = null; }; },
      startSession(opts) {
        calls.start.push(opts);
        if (startBehavior) return startBehavior(opts, calls.start.length);
        return Promise.resolve({ childId: opts.childId, result: new Promise(() => {}) });
      },
      continueSession(opts) {
        calls.continue.push(opts);
        if (continueBehavior) return continueBehavior(opts, calls.continue.length);
        return Promise.resolve({ messageId: `m-${++counter}` });
      },
      async selectModel(childId, model) { calls.selectModel.push({ childId, model }); return model; },
      interrupt(childId) { calls.interrupt.push(childId); },
      isBusy: () => false,
    },
    emitEnd(sessionId, text, reasonKind = 'completed', eventSeq, extra = {}) {
      handlers?.onTurnEnd({
        sessionId, text, reasonKind,
        eventSeq: eventSeq ?? (1000 + ++counter), errorCode: null, httpStatus: null, ...extra,
      });
    },
  };
}

function makeRoom(db, opts = {}, deps = {}) {
  const fb = fakeBridge(opts);
  const roomService = createRoomService({
    db, bridge: fb.bridge,
    deps: {
      postNameFor: () => '插件工程',
      modelForSeat: () => ({ provider: 'prov-test', model: 'model-default' }),
      ...deps,
    },
  });
  roomService.attach();
  return { env: { roomService }, fb, roomService };
}

async function settle(roomService, projectId = 'p') {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await roomService.whenDispatched(projectId);
  }
}

async function post(db, env, body, extra = {}) {
  return executeDiscussion(db, { action: 'post', project_id: 'p', body, ...extra }, env, ROOT);
}

test('schema v16：项目讨论表随新库建立，v14 原位迁移且既有数据不丢', (t) => {
  const dir = createTempDir('mind-discussion-v15-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  assert.ok(SCHEMA_VERSION >= 16, '该用例需要 v16 起的讨论 attempt 列');
  project(db);
  db.prepare("INSERT INTO b_items(id,kind,title,body,search_text,owner,scope_kind,scope_id,source_type,trust,evidence,state,created_at,updated_at) VALUES('keep','fact','保留','正文','保留','lead','org','','verified','A','原文','active',1,1)").run();
  db.exec('DROP TABLE b_project_discussion');
  db.exec('PRAGMA user_version = 14');
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='b_project_discussion'").get());
    assert.equal(db.prepare("SELECT title FROM b_items WHERE id='keep'").get().title, '保留');
    assert.equal(db.prepare("SELECT goal FROM b_projects WHERE project_id='p'").get().goal, '验证 p 讨论');
    // 半途迁移可重入：表已存在而版本仍停在 v14 时，不应重复建表或清空。
    db.exec('PRAGMA user_version = 14');
  } finally { db.close(); }
  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n, 1);
  } finally { db.close(); }
});

test('v15→v16：保留讨论行，补 attempt 并允许同一 intent 的多次真实投影', (t) => {
  const dir = createTempDir('mind-discussion-v16-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  db.exec('DROP TABLE b_project_discussion');
  db.exec(DDL_DISCUSSION_V15);
  db.prepare("INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) VALUES('p',1,'discussion','旧讨论',1)").run();
  db.exec('PRAGMA user_version = 15');
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.ok(db.prepare('PRAGMA table_info(b_project_discussion)').all().some((row) => row.name === 'attempt'));
    assert.equal(db.prepare('SELECT body FROM b_project_discussion WHERE project_id=\'p\' AND seq=1').get().body, '旧讨论');
    assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='b_project_discussion_intent_attempt'").get());
    assert.equal(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='b_project_discussion_intent_kind'").get(), undefined);
  } finally { db.close(); }
});

test('v15→v16：旧 dispatch/receipt 回填 attempt，在途提交与旧正文都不丢', async (t) => {
  const dir = createTempDir('mind-discussion-v16-links-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db);
  db.exec('DROP TABLE b_project_discussion');
  db.exec(DDL_DISCUSSION_V15);
  db.exec(`
    INSERT INTO b_intents(id,title,criteria,state,result,submit_token,project_id,created_at,last_activity_at)
    VALUES('t-old','旧回复','判据','submitted','旧回复',NULL,'p',1,2);
    INSERT INTO b_intents(id,title,criteria,state,result,submit_token,project_id,created_at,last_activity_at)
    VALUES('t-running','在途返工','判据','delegated','首次回复','tok-running','p',1,3);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-old',1,'旧回复第一版',2);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-old',2,'旧回复正文',3);
    INSERT INTO b_attempts(intent_id,attempt,result,submitted_at) VALUES('t-running',1,'首次回复正文',2);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',1,'dispatch','t-old',1);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',2,'receipt','t-old',2);
    INSERT INTO b_project_discussion(project_id,seq,kind,intent_id,created_at) VALUES('p',3,'dispatch','t-running',3);
  `);
  db.exec('PRAGMA user_version = 15');
  db.close();

  db = openIndex(file);
  try {
    // 旧 dispatch/receipt 账本行不在新群聊视图 items 里渲染卡片，但 store 投影与 attempt 回填必须完整保留。
    let entries = listDiscussionEntries(db, { projectId: 'p' }).entries;
    const oldReceipt = entries.find((entry) => entry.kind === 'receipt');
    assert.equal(oldReceipt.attempt, 2);
    assert.equal(oldReceipt.body, '旧回复正文');
    assert.equal(entries.find((entry) => entry.intentId === 't-old' && entry.kind === 'dispatch').attempt, 2,
      '非 delegated 的旧 dispatch 也必须指向真实最新 attempt，而不是常量 1');
    assert.equal(entries.find((entry) => entry.intentId === 't-running').attempt, 2,
      '已在返工 delegated 中的旧行要指向正在执行的下一 attempt');

    const submitted = submitIntent(db, { id: 't-running', result: '迁移后的返工回复', token: 'tok-running', now: 10 });
    assert.equal(submitted.ok, true, submitted.reason);
    entries = listDiscussionEntries(db, { projectId: 'p' }).entries;
    const receipts = entries.filter((entry) => entry.kind === 'receipt');
    assert.deepEqual(receipts.map((entry) => [entry.attempt, entry.body]), [
      [2, '旧回复正文'], [2, '迁移后的返工回复'],
    ]);
  } finally { db.close(); }
});

test('讨论消息：项目内 seq 递增、client_id 幂等、门面完整视图与 store after 严格游标、重开库仍在', async (t) => {
  const dir = createTempDir('mind-discussion-store-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db, 'p');
  project(db, 'q');
  let { env, fb, roomService } = makeRoom(db);

  try {
    const first = await post(db, env, '第一条讨论', { client_id: 'browser-request-1' });
    assert.equal(first.ok, true, first.reason);
    assert.equal(first.entry.seq, 1);
    assert.equal(first.created, true);
    assert.equal(first.entry.kind, 'message');
    assert.equal(first.entry.seatId, null);
    assert.equal(first.entry.authorName, '你');
    assert.deepEqual(first.seatIds, ['p-owner'], '未点名时默认叫 admin/owner 席位');

    const repeated = await post(db, env, '第一条讨论', { client_id: 'browser-request-1' });
    assert.equal(repeated.entry.seq, 1);
    assert.equal(repeated.created, false);
    assert.equal(fb.calls.start.length, 1, 'client_id 重发既不双写也不重复派席位');

    const second = await post(db, env, '第二条讨论', { silent: true });
    assert.equal(second.entry.seq, 2);
    const otherProj = await executeDiscussion(db, { action: 'post', project_id: 'q', body: '别的项目', silent: true }, env, ROOT);
    assert.equal(otherProj.entry.seq, 1);

    const view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.equal(view.ok, true);
    assert.deepEqual(view.entries, view.items, '门面 entries 等于房间视图 items');
    assert.deepEqual(view.entries.filter((e) => e.kind === 'user').map((e) => [e.seq, e.body]), [
      [1, '第一条讨论'], [2, '第二条讨论'],
    ]);
    assert.equal(view.lastSeq, 2);
    assert.equal(view.messageCount, 2);
    assert.ok(Array.isArray(view.members) && view.room);

    // after 严格大于游标在 store 层 listDiscussionEntries 上保证。
    const tail = listDiscussionEntries(db, { projectId: 'p', after: 1 });
    assert.deepEqual(tail.entries.map((e) => [e.seq, e.kind, e.body]), [[2, 'message', '第二条讨论']]);
    assert.equal(tail.nextAfter, 2);
    assert.equal(tail.hasMore, false);
    assert.deepEqual(listDiscussionEntries(db, { projectId: 'p', after: 2 }).entries, []);
    assert.equal(listDiscussionEntries(db, { projectId: 'p', after: 2 }).nextAfter, 2, '空页游标不倒退');
    assert.throws(() => listDiscussionEntries(db, { projectId: 'p', after: -1 }), /非负安全整数/);

    roomService.dispose();
    db.close();

    db = openIndex(file);
    const reopened = makeRoom(db);
    env = reopened.env;
    roomService = reopened.roomService;
    const restored = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.deepEqual(restored.entries.map((e) => e.body), ['第一条讨论', '第二条讨论']);
    bindSeat(db, { seat_id: 'p-owner', sessionId: 'member-session' });
    const memberRead = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, MEMBER);
    assert.equal(memberRead.ok, true);
    assert.equal(memberRead.entries.length, 2);
    assert.equal((await executeDiscussion(db, { action: 'post', project_id: 'p', body: '成员不能冒充 Lead' }, env, MEMBER)).ok, false);
    assert.equal((await executeDiscussion(db, { action: 'reply', project_id: 'p', seq: 1, seat_id: 'p-owner' }, env, MEMBER)).ok, false);
    assert.equal((await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, UNBOUND)).ok, false);
    assert.equal((await executeDiscussion(db, { action: 'list', project_id: 'q' }, env, MEMBER)).ok, false);
    roomService.dispose();
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('指定就绪席位：reply 不新增用户消息，turn/end 写回 message 且 eventSeq 幂等不重复接力、续聊复用会话', async (t) => {
  const db = openIndex(':memory:');
  const { env, fb, roomService } = makeRoom(db);
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer', post_id: 'plugin-eng', project_id: 'p' });
    project(db, 'q');

    const posted = await post(db, env, '请只读评估这条项目讨论', { silent: true });
    assert.equal(posted.entry.seq, 1);

    const deniedCross = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'q-owner',
    }, env, ROOT);
    assert.equal(deniedCross.ok, false);
    assert.match(deniedCross.reason, /属于 q|不在项目 p/);
    assert.equal(fb.calls.start.length, 0);

    const reply = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(reply.ok, true, reply.reason);
    assert.equal(reply.action, 'reply');
    assert.equal(reply.seq, 1);
    assert.deepEqual(reply.seatIds, ['reader']);
    assert.equal(fb.calls.start.length, 1, '首次触发用 bridge.startSession');
    const readerSid = fb.calls.start[0].childId;
    assert.equal(getGroupMember(db, 'p', 'reader').sessionId, readerSid);
    assert.match(fb.calls.start[0].text, /请只读评估这条项目讨论/);
    assert.match(fb.calls.start[0].text, /只读/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 0, '群聊不建讨论工单');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_project_discussion').get().n, 1, 'reply 不新增用户消息行');

    // reader 发言里 @peer 触发一次有限接力。
    fb.emitEnd(readerSid, '第一次真实只读回复，@peer 请补充。', 'completed', 7001);
    await settle(roomService);
    assert.equal(fb.calls.start.length, 2, 'reader 的 @ 触发 peer 接力');
    const peerSid = getGroupMember(db, 'p', 'peer').sessionId;
    assert.ok(peerSid && peerSid !== readerSid);
    const rowsBeforeReplay = db.prepare('SELECT COUNT(*) AS n FROM b_project_discussion').get().n;

    // 同一 eventSeq 重放：不双写成员行，也不重复触发接力。
    fb.emitEnd(readerSid, '第一次真实只读回复，@peer 请补充。', 'completed', 7001);
    await settle(roomService);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_project_discussion').get().n, rowsBeforeReplay);
    assert.equal(fb.calls.start.length, 2);
    assert.equal(fb.calls.continue.length, 0);

    fb.emitEnd(peerSid, 'peer 补充完了', 'completed', 7002);
    await settle(roomService);
    let view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const msgs = view.entries.filter((e) => e.kind === 'user' || e.kind === 'seat');
    assert.deepEqual(msgs.map((e) => [e.kind, e.seatId, e.body, e.inReplyToSeq]), [
      ['user', null, '请只读评估这条项目讨论', null],
      ['seat', 'reader', '第一次真实只读回复，@peer 请补充。', 1],
      ['seat', 'peer', 'peer 补充完了', msgs[1].seq],
    ]);
    assert.ok(Array.isArray(msgs[1].segments));
    assert.deepEqual(msgs[1].quote, { seq: 1, authorName: '你', excerpt: '请只读评估这条项目讨论' });

    // 再次请求同一席位：已有 session_id，走 continueSession 续聊并追加新 seq。
    const again = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_ids: ['reader'],
    }, env, ROOT);
    assert.equal(again.ok, true, again.reason);
    await settle(roomService);
    assert.equal(fb.calls.start.length, 2, '已有持久 session_id 不重复 startSession');
    assert.equal(fb.calls.continue.length, 1, '续聊走 continueSession');
    assert.equal(fb.calls.continue[0].childId, readerSid);
    fb.emitEnd(readerSid, '第二轮新回复', 'completed', 7003);
    await settle(roomService);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.equal(view.entries.filter((e) => e.kind === 'seat' && e.seatId === 'reader').length, 2, '每轮真实 turn/end 各落一行');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind IN ('dispatch','receipt')").get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 0);

    // PASS 落 pass 行而非 message。
    const passReq = await executeDiscussion(db, { action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader' }, env, ROOT);
    assert.equal(passReq.ok, true);
    await settle(roomService);
    fb.emitEnd(readerSid, '[PASS]', 'completed', 7004);
    await settle(roomService);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.equal(view.entries.filter((e) => e.kind === 'pass' && e.seatId === 'reader').length, 1);
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('重载恢复：全新 roomService 内存索引为空且未重新派单时，在途子会话 turn/end 仍按 DB session_id 落库', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    const first = makeRoom(db);
    const posted = await post(db, first.env, '重载前的话题', { seat_ids: ['reader'] });
    await settle(first.roomService);
    assert.equal(posted.ok, true);
    const readerSid = first.fb.calls.start[0].childId;
    first.roomService.dispose();

    const second = makeRoom(db);
    try {
      second.fb.emitEnd(readerSid, '重载后直接送达的成员在途发言', 'completed', 9501);
      const view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, second.env, ROOT);
      assert.ok(view.entries.some((e) => e.kind === 'seat' && e.seatId === 'reader' && e.body === '重载后直接送达的成员在途发言'));
    } finally { second.roomService.dispose(); }
  } finally { db.close(); }
});

test('reply/post 只接受 active 且 ready 的本项目席位：非 Lead、坏卡、归档、跨项目席位拦截且整批拒发不写用户消息', async (t) => {
  const db = openIndex(':memory:');
  const { env, fb, roomService } = makeRoom(db);
  try {
    project(db);
    project(db, 'other');
    openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });
    const posted = await post(db, env, '讨论正文', { silent: true });
    assert.equal(posted.ok, true);

    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, MEMBER)).ok, false);

    db.prepare("UPDATE b_posts SET status='invalid', reason='坏卡' WHERE post_id='plugin-eng'").run();
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT)).ok, false);
    // 一批里混一个非 ready 席位：整批拒发、不派好席位、也不写用户消息行。
    const mixed = await post(db, env, '混了坏席位的整批', { seat_ids: ['p-owner', 'reader'] });
    assert.equal(mixed.ok, false);
    assert.match(mixed.reason, /未就绪/);
    assert.equal(fb.calls.start.length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE body = '混了坏席位的整批'").get().n, 0);

    db.prepare("UPDATE b_posts SET status='ok', reason=NULL WHERE post_id='plugin-eng'").run();
    archiveSeat(db, 'reader');
    const archived = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: 1, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(archived.ok, false);
    assert.match(archived.reason, /已归档/);
    assert.equal(fb.calls.start.length, 0);

    const cross = await post(db, env, '跨项目席位拒发', { seat_ids: ['other-owner'] });
    assert.equal(cross.ok, false);
    assert.equal(fb.calls.start.length, 0);
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('reply 能力端口：hasSkills=false 拒派；startSession 抛错/reject 与 turn/end error 落 event、不污染正文且不卡死队列', async (t) => {
  const db = openIndex(':memory:');
  project(db);
  openSeat(db, { seat_id: 'reader', post_id: 'plugin-eng', project_id: 'p' });

  const noSkills = makeRoom(db, { hasSkills: false });
  try {
    const posted = await post(db, noSkills.env, '能力端口讨论', { silent: true });
    assert.equal(posted.ok, true);
    const denied = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'reader',
    }, noSkills.env, ROOT);
    assert.equal(denied.ok, false);
    assert.match(denied.reason, /未就绪/);
    assert.equal(noSkills.fb.calls.start.length, 0, '没有 skills 能力时不得派席位会话');
  } finally { noSkills.roomService.dispose(); }

  let attempt = 0;
  const { env, fb, roomService } = makeRoom(db, {
    startBehavior: (opts, n) => {
      attempt = n;
      if (n === 1) throw new Error('startSession 同步爆炸');
      if (n === 2) return Promise.reject(new Error('startSession 异步拒绝'));
      return Promise.resolve({ childId: opts.childId, result: new Promise(() => {}) });
    },
  });
  try {
    const first = await post(db, env, '第一次派席位', { seat_ids: ['reader'] });
    assert.equal(first.ok, true);
    await settle(roomService);
    assert.equal(attempt, 1);
    assert.equal(getGroupMember(db, 'p', 'reader')?.sessionId ?? null, null, 'startSession 失败不留幽灵 session_id');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind='message' AND seat_id='reader'").get().n, 0);

    const second = await post(db, env, '第二次派席位', { seat_ids: ['reader'] });
    assert.equal(second.ok, true);
    await settle(roomService);
    assert.equal(attempt, 2);
    assert.equal(getGroupMember(db, 'p', 'reader')?.sessionId ?? null, null);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind='message' AND seat_id='reader'").get().n, 0);

    let view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const events = view.entries.filter((e) => e.kind === 'event');
    assert.equal(events.length, 2, '两次启动失败各落一条 kind:event 提示');
    assert.match(events[0].text, /没说成/);
    assert.match(events[0].text, /同步爆炸/);
    assert.match(events[1].text, /异步拒绝/);

    // 第三次恢复正常：队列未被前两次失败卡死，会话正常启动并写回 message。
    const third = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: first.entry.seq, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(third.ok, true, third.reason);
    await settle(roomService);
    assert.equal(fb.calls.start.length, 3);
    const sid = getGroupMember(db, 'p', 'reader').sessionId;
    assert.ok(sid);

    // 子会话运行期 turn/end error：只落含 HTTP 状态/code 的 event 提示，不落正文原文，且继续推进队列。
    fb.emitEnd(sid, 'raw secret error body should not persist', 'error', 8101, { errorCode: 'RATE_LIMIT', httpStatus: 429 });
    await settle(roomService);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const errEvent = view.entries.filter((e) => e.kind === 'event').at(-1);
    assert.match(errEvent.text, /HTTP 429/);
    assert.match(errEvent.text, /code=RATE_LIMIT/);
    assert.doesNotMatch(JSON.stringify(view.entries.filter((e) => e.kind !== 'user')), /raw secret error body/);

    const retry = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: first.entry.seq, seat_id: 'reader',
    }, env, ROOT);
    assert.equal(retry.ok, true);
    await settle(roomService);
    fb.emitEnd(sid, '恢复后的正常成员正文', 'completed', 8102);
    await settle(roomService);
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const seatMsg = view.entries.filter((e) => e.kind === 'seat' && e.seatId === 'reader');
    assert.deepEqual(seatMsg.map((m) => m.body), ['恢复后的正常成员正文']);
    assert.ok((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: first.entry.seq, seat_id: 'reader',
    }, env, ROOT)).ok);
    await settle(roomService);
    fb.emitEnd(sid, '', 'error', 8103, { errorCode: '错误正文泄露', httpStatus: '429 /private/example' });
    await settle(roomService);
    const errorRow = db.prepare("SELECT body,dedup_key FROM b_project_discussion WHERE kind='event' ORDER BY seq DESC LIMIT 1").get();
    assert.doesNotMatch(JSON.stringify(errorRow), /错误正文泄露|private/);
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('共享操作对坏输入响亮失败，权限与只读设置校验不放宽', async (t) => {
  const db = openIndex(':memory:');
  const { env, roomService } = makeRoom(db);
  try {
    project(db);
    for (const input of [
      { action: 'unknown', project_id: 'p' },
      { action: 'post', project_id: 'p', body: '  ' },
      { action: 'post', project_id: 'p', body: 'x'.repeat(8001) },
      { action: 'reply', project_id: 'p', seq: 0, seat_id: 'p-owner' },
      { action: 'reply', project_id: 'p', seq: 999, seat_id: 'p-owner' },
      { action: 'settings', project_id: 'p', max_hops: 99 },
      { action: 'settings', project_id: 'p', reply_mode: 'everyone' },
      { action: 'settings', project_id: 'p', patch: { writeMode: 'write' } },
      { action: 'member', project_id: 'p' },
      { action: 'member', project_id: 'p', seat_id: 'p-owner', persona_override: 'not-a-persona' },
    ]) {
      const result = await executeDiscussion(db, input, env, ROOT);
      assert.equal(result.ok, false, JSON.stringify(input));
      assert.ok(result.reason, JSON.stringify(input));
    }
    const nullInput = await executeDiscussion(db, null, env, ROOT);
    assert.equal(nullInput.ok, false, 'null 也必须变成可见失败，不能在共享入口外抛');
    assert.ok(nullInput.reason);

    const unmounted = await executeDiscussion(db, { action: 'list', project_id: 'p' }, {}, ROOT);
    assert.equal(unmounted.ok, false);
    assert.match(unmounted.reason, /群聊房间服务未挂载/);

    const posted = await post(db, env, '正常讨论', { silent: true, kind: 'receipt' });
    assert.equal(posted.ok, true);
    assert.equal(posted.entry.kind, 'message', '调用方只发用户消息，不能自报 receipt 类型');
    assert.equal(readDiscussionEntry(db, 'p', posted.entry.seq).kind, 'message');

    const settings = await executeDiscussion(db, {
      action: 'settings', project_id: 'p', reply_mode: 'all', max_hops: 6, notice: '只讨论架构',
    }, env, ROOT);
    assert.equal(settings.ok, true, settings.reason);
    assert.equal(settings.room.replyMode, 'all');
    assert.equal(settings.room.maxHops, 6);
    assert.equal(settings.room.notice, '只讨论架构');
  } finally {
    roomService.dispose();
    db.close();
  }
});
