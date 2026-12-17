import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openIndex } from '../src/db.js';
import { openSeat, archiveSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { submitIntent } from '../src/intents.js';
import { executeDiscussion } from '../src/discussions.js';
import { invokeSubagent } from '../src/host/delegate.js';

const ROOT = { agent: { session: { id: 'root-lead', header: {} } } };
const MEMBER = { agent: { session: { id: 'member-session', header: { origin: 'subagent' } } } };

function project(db, id = 'p') {
  openSeat(db, { seat_id: `${id}-owner`, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `验证 ${id} 多席位讨论`, owner_seat_id: `${id}-owner`, now: 1 });
  db.exec(`INSERT OR IGNORE INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1);
    INSERT OR IGNORE INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)`);
}

function envWith(tools, { hasSkills = true } = {}) {
  return {
    get: name => name === 'skills' && hasSkills ? { get: async () => undefined } : undefined,
    hasSkills: () => hasSkills,
    invokeSubagent: (payload, options) => invokeSubagent(tools, payload, options),
  };
}

/** 记录每次真实派发的 input，可单独让某个席位的派发失败。 */
function recordingTools(calls, { failSeat = null } = {}) {
  return {
    async execute(input) {
      // faithful 桩：当前宿主只认 ToolBatchInput.calls；旧平铺对象会在这里立刻 TypeError。
      const results = input.calls.map((call) => {
        assert.equal(typeof call.arguments, 'string', 'ToolCallBlock.arguments 必须是 JSON 字符串');
        let payload;
        try {
          payload = JSON.parse(call.arguments);
        } catch (error) {
          throw new TypeError(`call.arguments 不是合法 JSON 字符串：${error?.message ?? error}`);
        }
        const description = String(payload?.description ?? '');
        if (failSeat && description.includes(`${failSeat} ·`)) {
          return {
            callId: call.id,
            result: { isError: true, error: { message: `模拟 ${failSeat} 派发失败` } },
          };
        }
        return {
          callId: call.id,
          result: { isError: false, value: { kind: 'activation', name: 'activation-fixture' } },
        };
      });
      calls.push(input);
      return { results };
    },
  };
}

/** 宿主拒绝非 lossless JSON（含显式 undefined 属性）：整对象 JSON 往返必须逐字段相等。 */
const assertJsonRoundTrip = (value, label) => assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${label} JSON 往返后发生值丢失或篡改`);

async function post(db, body) {
  return executeDiscussion(db, { action: 'post', project_id: 'p', body }, envWith(undefined), ROOT);
}

test('多 Peer：一次指定多个 ready 席位，每个席位各自唯一 dispatch 与 intent，不互相阻塞', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'peer-a', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer-b', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer-c', post_id: 'plugin-eng', project_id: 'p' });
    const posted = await post(db, '请三个席位各自只读评估');

    const calls = [];
    // peer-b 派发失败：不得影响 peer-a / peer-c 各自成功，也不得共享任务。
    const env = envWith(recordingTools(calls, { failSeat: 'peer-b' }));
    const result = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq,
      seat_ids: ['peer-a', 'peer-b', 'peer-c'],
    }, env, ROOT);
    assert.equal(result.ok, false, '有席位失败时整体不谎报成功');
    assert.match(result.reason, /peer-b/);
    assert.equal(result.action, 'reply');
    assert.equal(result.multi, true);
    assert.equal(result.results.length, 3);
    assert.equal(calls.length, 3, '每个席位各派一次');
    const parsedCalls = calls.map((input) => {
      assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal']);
      assert.equal(input.agent, ROOT.agent, 'agent 必须来自 execute 第二参');
      assert.equal(input.signal, ROOT.signal);
      assert.equal(input.calls.length, 1);
      assert.equal(input.calls[0].name, 'subagent');
      assert.equal(typeof input.calls[0].arguments, 'string');
      return {
        callId: input.calls[0].id,
        ...JSON.parse(input.calls[0].arguments),
      };
    });
    assert.equal(new Set(parsedCalls.map((item) => item.callId)).size, 3, '每个席位各自生成一个 callId');
    assert.deepEqual(parsedCalls.map((item) => item.description).sort(), [
      'peer-a · 只读回复项目 p 的讨论 #1',
      'peer-b · 只读回复项目 p 的讨论 #1',
      'peer-c · 只读回复项目 p 的讨论 #1',
    ], '每个 call 的 arguments 都是 JSON 字符串，解析后 description 按席位区分');
    for (const item of parsedCalls) {
      assert.match(item.prompt, /只读回复项目 p 的讨论 #1/);
    }
    assertJsonRoundTrip(result, 'partial-failure');
    assert.equal(typeof result.reason, 'string');

    const bySeat = Object.fromEntries(result.results.map((r) => [r.seatId, r]));
    assert.equal(bySeat['peer-a'].ok, true, bySeat['peer-a'].reason);
    assert.equal(bySeat['peer-b'].ok, false, '单个席位失败必须如实可见');
    assert.equal(typeof bySeat['peer-b'].reason, 'string');
    assert.match(bySeat['peer-b'].reason, /模拟 peer-b 派发失败/, '失败行不得丢原因详情');
    assert.ok(result.reason.includes(bySeat['peer-b'].reason), '失败汇总不得丢失败行的原因详情');
    assert.equal(bySeat['peer-c'].ok, true, bySeat['peer-c'].reason);
    for (const seat of ['peer-a', 'peer-c']) {
      assert.equal(Object.hasOwn(bySeat[seat], 'reason'), false, '成功行不得带 reason 字段（旧版显式写 undefined）');
    }
    assert.equal(typeof bySeat['peer-a'].dispatchSeq, 'number');
    assert.equal(typeof bySeat['peer-c'].dispatchSeq, 'number');

    const intents = db.prepare("SELECT id, seat_id, state FROM b_intents WHERE project_id='p'").all();
    assert.equal(intents.length, 3, '每个席位一个独立 intent，不共享');
    assert.deepEqual(intents.map((row) => row.seat_id).sort(), ['peer-a', 'peer-b', 'peer-c']);
    assert.equal(new Set(intents.map((row) => row.id)).size, 3);

    let view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const dispatches = view.entries.filter((e) => e.kind === 'dispatch');
    assert.deepEqual(dispatches.map((e) => e.seatId).sort(), ['peer-a', 'peer-b', 'peer-c'],
      '每个席位恰好一条 dispatch，不多不少');
    assert.equal(new Set(dispatches.map((e) => e.intentId)).size, 3);

    // 已派出的两个席位重放：返回 existing，不重复派发。
    const replay = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-c'],
    }, env, ROOT);
    assert.equal(replay.ok, true, replay.reason);
    assertJsonRoundTrip(replay, 'replay');
    assert.equal(Object.hasOwn(replay, 'reason'), false, '全成功汇总不得带 reason 字段（旧版显式写 undefined）');
    assert.equal(calls.length, 3, '同 seq+同 seat 重放不得再次调用宿主派发');
    for (const row of replay.results) {
      assert.equal(row.existing, true);
      assert.equal(row.ok, true);
      assert.equal(row.dispatchSeq, bySeat[row.seatId].dispatchSeq);
      assert.equal(Object.hasOwn(row, 'reason'), false, '重放成功行不得带 reason 字段');
    }

    // 两个席位各自交卷 → 两条独立 receipt，正文都来自 b_attempts，行本身不存正文。
    for (const seat of ['peer-a', 'peer-c']) {
      const task = db.prepare('SELECT submit_token FROM b_intents WHERE seat_id = ?').get(seat);
      const submitted = submitIntent(db, {
        id: bySeat[seat].intentId, result: `${seat} 的真实只读回复`, token: task.submit_token, now: 500,
      });
      assert.equal(submitted.ok, true, submitted.reason);
    }
    view = await executeDiscussion(db, { action: 'list', project_id: 'p' }, env, ROOT);
    const receipts = view.entries.filter((e) => e.kind === 'receipt');
    assert.deepEqual(receipts.map((e) => [e.seatId, e.body]).sort(), [
      ['peer-a', 'peer-a 的真实只读回复'], ['peer-c', 'peer-c 的真实只读回复'],
    ]);
    assert.equal(receipts.length, 2, '一个席位一条 receipt');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind='receipt' AND body IS NOT NULL").get().n,
      0, 'receipt 行只存游标，正文只在 b_attempts');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_attempts").get().n, 2);
  } finally { db.close(); }
});

test('多 Peer：after 增量能看到每个席位各自的 receipt，重开库后仍持久', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-discussion-multi-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  project(db);
  openSeat(db, { seat_id: 'peer-a', post_id: 'plugin-eng', project_id: 'p' });
  openSeat(db, { seat_id: 'peer-b', post_id: 'plugin-eng', project_id: 'p' });
  const posted = await post(db, '两个席位只读回复');

  const calls = [];
  const first = await executeDiscussion(db, {
    action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-b'],
  }, envWith(recordingTools(calls)), ROOT);
  assert.equal(first.ok, true, first.reason);
  assert.deepEqual(
    calls.map((input) => JSON.parse(input.calls[0].arguments).description),
    ['peer-a · 只读回复项目 p 的讨论 #1', 'peer-b · 只读回复项目 p 的讨论 #1'],
    '多席位逐个派发时每个 call 的 arguments 解析后 description 各不相同',
  );
  assertJsonRoundTrip(first, 'all-success');
  assert.equal(Object.hasOwn(first, 'reason'), false, '全成功汇总不得带 reason 字段（旧版显式写 undefined）');
  for (const row of first.results) assert.equal(Object.hasOwn(row, 'reason'), false, '全成功行不得带 reason 字段');
  const intentOf = Object.fromEntries(first.results.map((r) => [r.seatId, r.intentId]));
  const taskA = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(intentOf['peer-a']);
  assert.equal(submitIntent(db, { id: intentOf['peer-a'], result: 'peer-a 回复', token: taskA.submit_token, now: 10 }).ok, true);

  // after=2 只看到 peer-a 的 receipt 与 peer-b 的 dispatch 之后的新行。
  let tail = await executeDiscussion(db, { action: 'list', project_id: 'p', after: posted.entry.seq }, {}, ROOT);
  assert.deepEqual(tail.entries.map((e) => [e.kind, e.seatId]), [
    ['dispatch', 'peer-a'], ['dispatch', 'peer-b'], ['receipt', 'peer-a'],
  ]);
  assert.equal(tail.nextAfter, 4);
  const seen = tail.nextAfter;
  db.close();

  db = openIndex(file);
  try {
    const restored = await executeDiscussion(db, { action: 'list', project_id: 'p', after: seen }, {}, ROOT);
    assert.deepEqual(restored.entries, [], '重载后已读游标不倒退、不重复');

    const taskB = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(intentOf['peer-b']);
    assert.equal(submitIntent(db, { id: intentOf['peer-b'], result: 'peer-b 重载后回复', token: taskB.submit_token, now: 20 }).ok, true);
    tail = await executeDiscussion(db, { action: 'list', project_id: 'p', after: seen }, {}, ROOT);
    assert.deepEqual(tail.entries.map((e) => [e.seq, e.kind, e.seatId, e.body]), [
      [5, 'receipt', 'peer-b', 'peer-b 重载后回复'],
    ]);

    // 重载后同 seq+同 seat 重放仍是 existing，不产生第二条 dispatch。
    const callsAfter = [];
    const replay = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-b'],
    }, envWith(recordingTools(callsAfter)), ROOT);
    assert.equal(replay.ok, true, replay.reason);
    assertJsonRoundTrip(replay, 'replay-after-reload');
    assert.equal(Object.hasOwn(replay, 'reason'), false);
    for (const row of replay.results) assert.equal(Object.hasOwn(row, 'reason'), false);
    assert.equal(callsAfter.length, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_project_discussion WHERE kind='dispatch'").get().n, 2);
  } finally { db.close(); }
});

test('多 Peer：坏席位整批拒发；同一席位重复列出只派一次；单 seat_id 行为不变', async () => {
  const db = openIndex(':memory:');
  try {
    project(db);
    openSeat(db, { seat_id: 'peer-a', post_id: 'plugin-eng', project_id: 'p' });
    openSeat(db, { seat_id: 'peer-b', post_id: 'plugin-eng', project_id: 'q' });
    const posted = await post(db, '讨论');
    const calls = [];
    const env = envWith(recordingTools(calls));

    for (const input of [
      { seat_ids: [] },
      { seat_ids: ['peer-a', 'ghost'] },
      { seat_ids: ['peer-a', 'peer-b'] },
      { seat_ids: 'peer-a' },
      { seat_ids: ['peer-a'], seat_id: 'peer-a' },
    ]) {
      const bad = await executeDiscussion(db, {
        action: 'reply', project_id: 'p', seq: posted.entry.seq, ...input,
      }, env, ROOT);
      assert.equal(bad.ok, false, JSON.stringify(input));
      assert.ok(bad.reason);
    }
    assert.equal(calls.length, 0, '任何一项校验失败都不得留下半批派发');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM b_intents WHERE project_id='p'").get().n, 0,
      '整批拒发时不得已开出任务');

    const once = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-a'],
    }, env, ROOT);
    assert.equal(once.ok, true, once.reason);
    assertJsonRoundTrip(once, 'dedup-all-success');
    assert.equal(Object.hasOwn(once, 'reason'), false);
    assert.equal(Object.hasOwn(once.results[0], 'reason'), false);
    assert.equal(once.results.length, 1, '同一席位重复列出只算一次');
    assert.equal(calls.length, 1);

    // 另开一个已派发席位：有未结任务时不能归档，这里改用全新席位验证归档拦截。
    openSeat(db, { seat_id: 'peer-d', post_id: 'plugin-eng', project_id: 'p' });
    archiveSeat(db, 'peer-d');
    const archived = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-d'],
    }, env, ROOT);
    assert.equal(archived.ok, false);
    assert.equal(calls.length, 1);

    // 但一个已派出且未结档的席位再混进批次，整批拒发，不退化成"只派好的那些"。
    const mixed = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-a', 'peer-d'],
    }, env, ROOT);
    assert.equal(mixed.ok, false);
    assert.equal(calls.length, 1);

    // 单席位路径完全照旧：一次派发、重放 existing、不接受成员。
    openSeat(db, { seat_id: 'peer-c', post_id: 'plugin-eng', project_id: 'p' });
    const single = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'peer-c',
    }, env, ROOT);
    assert.equal(single.ok, true, single.reason);
    assert.equal(single.results, undefined, '单席位结果形状不变');
    // 单席位结果不新造字段：multi 只在多席位结果里出现。
    assert.equal('multi' in single, false, '单席位结果形状不变（无 multi 字段）');
    assert.equal(single.entry.kind, 'dispatch');
    const again = await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_id: 'peer-c',
    }, env, ROOT);
    assert.equal(again.existing, true);
    assert.equal(again.intentId, single.intentId);
    assert.equal(calls.length, 2);
    assert.equal((await executeDiscussion(db, {
      action: 'reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['peer-c'],
    }, env, MEMBER)).ok, false, '非 Lead 不能用多席位派发');
  } finally { db.close(); }
});
