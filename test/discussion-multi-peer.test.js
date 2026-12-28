import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { openIndex } from '../src/db.js';
import { openSeat, archiveSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { executeDiscussion } from '../src/discussions.js';
import { createRoomService } from '../src/room.js';
import { getGroupMember } from '../src/room-store.js';
import { listDiscussionEntries, readDiscussionEntry } from '../src/discussion-store.js';
import { createTempDir } from './helpers/temp-dir.js';

const ROOT = { agent: { session: { id: 'root-lead', header: {} } }, signal: new AbortController().signal };
const MEMBER = { agent: { session: { id: 'member-session', header: { origin: 'subagent' } } } };

function project(db, id = 'p') {
  openSeat(db, { seat_id: `${id}-owner`, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `验证 ${id} 多席位讨论`, owner_seat_id: `${id}-owner`, now: 1 });
  db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1)
    ON CONFLICT(key) DO UPDATE SET value=1;
    INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)
    ON CONFLICT(post_id) DO NOTHING;`);
}

function makeRoom(db) {
  const calls = { start: [], continue: [], interrupt: [] };
  let handlers = null;
  let counter = 0;
  const bridge = {
    hasSkills: () => true,
    resolveRootSessionId: (preferred) => preferred ?? null,
    subscribe(h) { handlers = h; return () => { handlers = null; }; },
    async startSession(opts) {
      calls.start.push(opts);
      return { childId: opts.childId, result: new Promise(() => {}) };
    },
    async continueSession(opts) { calls.continue.push(opts); return { messageId: `m-${++counter}` }; },
    async selectModel() {},
    interrupt(childId) { calls.interrupt.push(childId); },
    isBusy: () => false,
  };
  const roomService = createRoomService({
    db, bridge,
    deps: { postNameFor: () => '插件工程', modelForSeat: () => ({ provider: 'prov-test', model: 'model-x' }) },
  });
  roomService.attach();
  const emitEnd = (sessionId, text, eventSeq) => handlers?.onTurnEnd({
    sessionId, text, reasonKind: 'completed', eventSeq, errorCode: null, httpStatus: null,
  });
  return { env: { roomService }, roomService, calls, emitEnd };
}

async function settle(roomService, projectId = 'p') {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await roomService.whenDispatched(projectId);
  }
}

const assertJsonRoundTrip = (value, label) =>
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${label} JSON 往返后发生值丢失或篡改`);

test('多 Peer：一次指定多个 ready 席位各自独立会话与回复落行，串行推进且后继上下文包含前位发言', async () => {
  const db = openIndex(':memory:');
  const { env, roomService, calls, emitEnd } = makeRoom(db);
  try {
    project(db);
    for (const sid of ['peer-a', 'peer-b', 'peer-c']) {
      openSeat(db, { seat_id: sid, post_id: 'plugin-eng', project_id: 'p' });
    }
    const posted = await executeDiscussion(db, {
      action: 'post', project_id: 'p', body: '请三个席位各自只读评估', silent: true,
    }, env, ROOT);
    assert.equal(posted.ok, true, posted.reason);

    const result = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-b', 'peer-c'],
    }, env, ROOT);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.action, 'reply');
    assert.deepEqual(result.seatIds, ['peer-a', 'peer-b', 'peer-c']);
    assertJsonRoundTrip(result, 'multi-reply');

    await settle(roomService);
    assert.equal(calls.start.length, 1, '串行话筒：第一个席位没说完前不启动第二个');
    assert.equal(calls.start[0].text.includes('请三个席位各自只读评估'), true);
    const sidA = getGroupMember(db, 'p', 'peer-a').sessionId;
    assert.equal(sidA, calls.start[0].childId);

    emitEnd(sidA, 'peer-a 的独立观点：先做最小验证', 501);
    await settle(roomService);
    assert.equal(calls.start.length, 2, 'peer-a 说完后才轮到 peer-b');
    const sidB = getGroupMember(db, 'p', 'peer-b').sessionId;
    assert.ok(sidB && sidB !== sidA, '每个席位独立 session_id');
    assert.match(calls.start[1].text, /peer-a 的独立观点：先做最小验证/, '后来者上下文能看到前一位刚落库的发言');

    emitEnd(sidB, 'peer-b 的独立观点：补充风险边界', 502);
    await settle(roomService);
    assert.equal(calls.start.length, 3);
    const sidC = getGroupMember(db, 'p', 'peer-c').sessionId;
    assert.ok(sidC && sidC !== sidA && sidC !== sidB);
    assert.match(calls.start[2].text, /peer-a 的独立观点/);
    assert.match(calls.start[2].text, /peer-b 的独立观点/);

    emitEnd(sidC, 'peer-c 的独立观点：给出落地顺序', 503);
    await settle(roomService);

    const view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.equal(view.ok, true);
    const seatMsgs = view.items.filter((i) => i.kind === 'seat');
    assert.deepEqual(seatMsgs.map((m) => [m.seatId, m.body, m.inReplyToSeq]), [
      ['peer-a', 'peer-a 的独立观点：先做最小验证', posted.entry.seq],
      ['peer-b', 'peer-b 的独立观点：补充风险边界', posted.entry.seq],
      ['peer-c', 'peer-c 的独立观点：给出落地顺序', posted.entry.seq],
    ]);
    assert.equal(view.messageCount, 4);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind IN ('dispatch','receipt')").get().n, 0);

    // 多席位在途时 stop：打断在途会话、清队列、落 event 提示。
    const busyReq = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-b'],
    }, env, ROOT);
    assert.equal(busyReq.ok, true);
    await settle(roomService);
    const activeSid = getGroupMember(db, 'p', 'peer-a').sessionId;
    const stopped = await executeDiscussion(db, { action: 'stop', project_id: 'p' }, env, ROOT);
    assert.equal(stopped.ok, true, stopped.reason);
    assert.ok(calls.interrupt.includes(activeSid), 'stop 中断在途席位会话');
    const afterStop = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    assert.ok(afterStop.items.some((i) => i.kind === 'event' && /已停止本轮讨论/.test(i.text)));
    assert.equal(afterStop.items.some((i) => i.kind === 'pending'), false);
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('多 Peer：after 严格增量游标在 store 层不重复，重开库后消息与成员会话仍在', async (t) => {
  const dir = createTempDir('mind-discussion-multi-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db);
  openSeat(db, { seat_id: 'peer-a', post_id: 'plugin-eng', project_id: 'p' });
  openSeat(db, { seat_id: 'peer-b', post_id: 'plugin-eng', project_id: 'p' });

  let room = makeRoom(db);
  try {
    const posted = await executeDiscussion(db, {
      action: 'post', project_id: 'p', body: '两个席位只读回复', seat_ids: ['peer-a', 'peer-b'],
    }, room.env, ROOT);
    assert.equal(posted.ok, true, posted.reason);
    assert.deepEqual(posted.seatIds, ['peer-a', 'peer-b']);
    await settle(room.roomService);

    const sidA = getGroupMember(db, 'p', 'peer-a').sessionId;
    room.emitEnd(sidA, 'peer-a 回复', 901);
    await settle(room.roomService);
    const sidB = getGroupMember(db, 'p', 'peer-b').sessionId;
    room.emitEnd(sidB, 'peer-b 回复', 902);
    await settle(room.roomService);

    const tail = listDiscussionEntries(db, { projectId: 'p', after: posted.entry.seq });
    assert.deepEqual(tail.entries.map((e) => [e.seq, e.kind, e.seatId, e.body]), [
      [2, 'message', 'peer-a', 'peer-a 回复'],
      [3, 'message', 'peer-b', 'peer-b 回复'],
    ]);
    assert.equal(tail.hasMore, false);
    assert.equal(tail.nextAfter, 3);
    assert.deepEqual(listDiscussionEntries(db, { projectId: 'p', after: tail.nextAfter }).entries, [],
      'after 严格大于，已读游标不重复吐行');

    room.roomService.dispose();
    db.close();
    db = openIndex(file);
    room = makeRoom(db);

    const view = room.roomService.listView('p');
    assert.equal(view.messageCount, 3);
    assert.deepEqual(view.items.filter((i) => i.kind === 'seat').map((i) => i.body), ['peer-a 回复', 'peer-b 回复']);
    assert.equal(readDiscussionEntry(db, 'p', 2).body, 'peer-a 回复');
    assert.equal(readDiscussionEntry(db, 'p', 3).body, 'peer-b 回复');
    assert.equal(getGroupMember(db, 'p', 'peer-a').sessionId, sidA, '重开库后群成员 session_id 持久');
    assert.equal(getGroupMember(db, 'p', 'peer-b').sessionId, sidB);

    const more = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'peer-a',
    }, room.env, ROOT);
    assert.equal(more.ok, true, more.reason);
    await settle(room.roomService);
    assert.equal(room.calls.start.length, 0, '重开库后已有持久会话走 continueSession');
    assert.equal(room.calls.continue.length, 1);
    assert.equal(room.calls.continue[0].childId, sidA);
    room.emitEnd(sidA, '重开后补充回复', 903);
    await settle(room.roomService);
    assert.deepEqual(listDiscussionEntries(db, { projectId: 'p', after: 3 }).entries.map((e) => [e.seq, e.body]), [
      [4, '重开后补充回复'],
    ]);
  } finally {
    room.roomService.dispose();
    db.close();
  }
});

test('多 Peer：坏席位整批拒发不写用户消息；seat_id/seat_ids 规则、跨项目隔离与权限拒绝', async () => {
  const db = openIndex(':memory:');
  const { env, roomService, calls, emitEnd } = makeRoom(db);
  try {
    project(db, 'p');
    project(db, 'q');
    openSeat(db, { seat_id: 'peer-a', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer-b', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer-d', post_id: 'plugin-eng', project_id: 'p' });
    archiveSeat(db, 'peer-d');

    const posted = await executeDiscussion(db, {
      action: 'post', project_id: 'p', body: '讨论', silent: true,
    }, env, ROOT);
    assert.equal(posted.ok, true);

    for (const input of [
      { seat_ids: ['peer-a', 'ghost'] },
      { seat_ids: ['peer-a', 'q-owner'] },
      { seat_ids: ['peer-a', 'peer-d'] },
    ]) {
      const bad = await executeDiscussion(db, {
        action: 'reply', project_id: 'p', seq: posted.entry.seq, ...input,
      }, env, ROOT);
      assert.equal(bad.ok, false, JSON.stringify(input));
      assert.ok(bad.reason);
    }
    const badPost = await executeDiscussion(db, {
      action: 'post', project_id: 'p', body: '坏点名留言', seat_ids: ['peer-a', 'ghost'],
    }, env, ROOT);
    assert.equal(badPost.ok, false);
    assert.equal(calls.start.length, 0, '任何一项校验失败都不得留下半批派发');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE body = '坏点名留言'").get().n, 0,
      '点名含坏席位时用户消息也不落库');

    // 同一席位重复列出只派一次。
    const once = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-a'],
    }, env, ROOT);
    assert.equal(once.ok, true, once.reason);
    assert.deepEqual(once.seatIds, ['peer-a']);
    assertJsonRoundTrip(once, 'dedup-reply');
    await settle(roomService);
    assert.equal(calls.start.length, 1);
    const sidA = getGroupMember(db, 'p', 'peer-a').sessionId;
    emitEnd(sidA, '[PASS]', 1101);
    await settle(roomService);

    // seat_ids 非空数组优先于 seat_id；空 seat_ids 回退 seat_id；都空回退 admin/owner。
    const preferList = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a'], seat_id: 'peer-b',
    }, env, ROOT);
    assert.deepEqual(preferList.seatIds, ['peer-a']);
    await executeDiscussion(db, { action: 'stop', project_id: 'p' }, env, ROOT);

    const fallbackSeat = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: [], seat_id: 'peer-b',
    }, env, ROOT);
    assert.equal(fallbackSeat.ok, true);
    assert.deepEqual(fallbackSeat.seatIds, ['peer-b']);
    await settle(roomService);
    const sidB = getGroupMember(db, 'p', 'peer-b').sessionId;
    assert.ok(sidB && sidB !== sidA);
    emitEnd(sidB, 'peer-b 单席回复', 1102);
    await settle(roomService);

    const single = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'peer-b',
    }, env, ROOT);
    assert.equal(single.ok, true, single.reason);
    assert.deepEqual(single.seatIds, ['peer-b']);
    await settle(roomService);
    assert.equal(calls.continue.length >= 1, true, '单 seat_id 对已有会话走续聊');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind IN ('dispatch','receipt')").get().n, 0);

    // 跨项目隔离：q 的视图看不到 p 的发言，p 的 seq 也不能回应 q 不存在的行。
    const qPost = await executeDiscussion(db, {
      action: 'post', project_id: 'q', body: 'q 项目的话', silent: true,
    }, env, ROOT);
    assert.equal(qPost.entry.seq, 1, '各项目 seq 独立从 1 递增');
    const qView = await executeDiscussion(db, { action: 'list', project_id: 'q' }, env, ROOT);
    assert.deepEqual(qView.items.filter((i) => i.kind === 'user').map((i) => i.body), ['q 项目的话']);
    assert.equal(qView.items.some((i) => i.body === 'peer-b 单席回复'), false);

    // 非 Lead 不能用多席位或单席位派发，也不能 post。
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a'],
    }, env, MEMBER)).ok, false);
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'peer-c',
    }, env, MEMBER)).ok, false);
  } finally {
    roomService.dispose();
    db.close();
  }
});
