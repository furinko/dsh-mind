import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openIndex } from '../src/db.js';
import { openSeat, bindSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import {
  openIntent, submitIntent, closeIntent, reopenIntent, delegateIntent, requeueIntent,
} from '../src/intents.js';
import { executeDiscussion } from '../src/discussions.js';
import {
  DISPATCH_PENDING_NOTE, appendDiscussionInTx, withDiscussionTx, listDiscussionEntries,
} from '../src/discussion-store.js';
import { createRoomService } from '../src/room.js';
import { createPersonaSettings } from '../src/persona-settings.js';
import { discussionReadOnlyGuard } from '../src/discussion-readonly.js';
import { invokeSubagent } from '../src/host/delegate.js';
import { executeBoardAction } from '../src/board-actions.js';
import { boardSnapshot, registerBoardRoute, BOARD_ACTION_PATH } from '../src/board.js';

const ROOT = { agent: { session: { id: 'root-1', header: {} } }, signal: new AbortController().signal };
const CHILD = { agent: { session: { id: 'child-sub', header: { origin: 'subagent' } } } };

function fixtureProject(db, id = 'p') {
  openSeat(db, { seat_id: `${id}-owner`, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `项目 ${id}`, owner_seat_id: `${id}-owner`, now: 1 });
  openSeat(db, { seat_id: `${id}-dev`, post_id: 'plugin-eng', project_id: id });
  db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1);
    INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)`);
}

function fakeTools(calls) {
  return {
    async execute(input) {
      calls.push(input);
      return {
        results: input.calls.map((call) => ({
          callId: call.id,
          result: { isError: false, value: { kind: 'activation', name: 'agent-1' } },
        })),
      };
    },
  };
}

function discussionEnv(tools, extra = {}) {
  return {
    get: (name) => name === 'skills' ? { get: async () => undefined } : undefined,
    hasSkills: () => true,
    invokeSubagent: (payload, options) => invokeSubagent(tools, payload, options),
    checkDispatch: () => null,
    log: () => {},
    ...extra,
  };
}

test('last_error 在交卷与关闭时清理；receipt 不投影红字，固定未回传提示不作为错误展示', async () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '话题回复任务', criteria: '给出回复', projectId: 'p', callerIsLead: true, now: 1 });
    const delegated = await delegateIntent(db, {
      id: opened.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      delegate: async () => ({ ok: true }),
    });
    assert.equal(delegated.ok, true, delegated.reason);
    const taskId = opened.id;
    appendDiscussionInTx(db, { projectId: 'p', kind: 'discussion', body: '话题', now: 1 });
    appendDiscussionInTx(db, {
      projectId: 'p', kind: 'dispatch', seatId: 'p-dev', intentId: taskId, inReplyToSeq: 1, attempt: 1, now: 2,
    });
    db.prepare('UPDATE b_intents SET last_error = ? WHERE id = ?').run(DISPATCH_PENDING_NOTE, taskId);

    let list = listDiscussionEntries(db, { projectId: 'p' });
    const dispatchEntry = list.entries.find((e) => e.kind === 'dispatch');
    assert.equal(dispatchEntry.intentLastError, null, '未回传会话 id 的提示不是报错，不能当红字投给前端');
    assert.equal(dispatchEntry.intentState, 'delegated');

    const tok = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(taskId).submit_token;
    assert.equal(submitIntent(db, { id: taskId, result: '成员回复正文', token: tok }).ok, true);
    assert.equal(db.prepare('SELECT last_error FROM b_intents WHERE id = ?').get(taskId).last_error, null,
      'submitIntent 成功即清理上一次投递残留的 last_error');
    list = listDiscussionEntries(db, { projectId: 'p' });
    const receipt = list.entries.find((e) => e.kind === 'receipt');
    assert.equal(receipt.intentState, 'submitted');
    assert.equal(receipt.body, '成员回复正文');
    assert.equal(receipt.intentLastError, null, 'receipt 绝不挂工单 last_error 红字');

    // 即使交卷后又有非空 last_error 且工单回到 rejected / open（返工途中），旧 receipt 也不染红
    for (const st of ['rejected', 'open', 'submitted']) {
      db.prepare('UPDATE b_intents SET state = ?, last_error = ? WHERE id = ?').run(st, '旧投递提示', taskId);
      list = listDiscussionEntries(db, { projectId: 'p' });
      assert.equal(list.entries.find((e) => e.kind === 'receipt').intentLastError, null, `${st} 态下 receipt 不得挂红字`);
    }
    db.prepare("UPDATE b_intents SET state = 'submitted' WHERE id = ?").run(taskId);

    assert.equal(closeIntent(db, { id: taskId, verdict: 'done', callerIsLead: true }).ok, true);
    assert.equal(db.prepare('SELECT last_error FROM b_intents WHERE id = ?').get(taskId).last_error, null);
    list = listDiscussionEntries(db, { projectId: 'p' });
    assert.equal(list.entries.find((e) => e.kind === 'dispatch').intentLastError, null);

    // 未化解的真实投递失败（delegate 失败回滚 open 并记 last_error）仍在 dispatch 投影上可见。
    const secondOpen = openIntent(db, { title: '第二次任务', criteria: 'x', projectId: 'p', callerIsLead: true, now: 3 });
    const failed = await delegateIntent(db, {
      id: secondOpen.id, seatId: 'p-owner', callerIsLead: true, hasSkills: true,
      delegate: async () => ({ ok: false, error: '真实投递失败原因' }),
    });
    assert.equal(failed.ok, false);
    appendDiscussionInTx(db, {
      projectId: 'p', kind: 'dispatch', seatId: 'p-owner', intentId: secondOpen.id, inReplyToSeq: 1, attempt: 1, now: 4,
    });
    const failedList = listDiscussionEntries(db, { projectId: 'p' });
    const failedDispatch = failedList.entries.filter((e) => e.kind === 'dispatch').at(-1);
    assert.equal(failedDispatch.intentLastError, '真实投递失败原因');
  } finally { db.close(); }
});

test('receipt 按各自 attempt 的 verdict/note 投影，旧回执不被后续 done 串染', async () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '返工任务', criteria: '交两版', projectId: 'p', callerIsLead: true, now: 1 });
    withDiscussionTx(db, () => appendDiscussionInTx(db, {
      projectId: 'p', kind: 'dispatch', seatId: 'p-dev', intentId: opened.id,
      inReplyToSeq: 1, attempt: 1, dedupKey: '["t","1"]', now: 2,
    }));
    db.prepare("UPDATE b_intents SET state = 'delegated', child_session_id = 'sess-c', seat_id = 'p-dev' WHERE id = ?").run(opened.id);
    assert.equal(submitIntent(db, { id: opened.id, result: '第一版', callerSessionId: 'sess-c' }).ok, true);
    assert.equal(closeIntent(db, { id: opened.id, verdict: 'rejected', note: '补证据', callerIsLead: true }).ok, true);
    assert.equal(reopenIntent(db, { id: opened.id, callerIsLead: true }).ok, true);
    withDiscussionTx(db, () => appendDiscussionInTx(db, {
      projectId: 'p', kind: 'dispatch', seatId: 'p-dev', intentId: opened.id,
      inReplyToSeq: 1, attempt: 2, dedupKey: '["t","2"]', now: 3,
    }));
    db.prepare("UPDATE b_intents SET state = 'delegated', child_session_id = 'sess-c' WHERE id = ?").run(opened.id);
    assert.equal(submitIntent(db, { id: opened.id, result: '第二版', callerSessionId: 'sess-c' }).ok, true);
    assert.equal(closeIntent(db, { id: opened.id, verdict: 'done', callerIsLead: true }).ok, true);

    const entries = listDiscussionEntries(db, { projectId: 'p' }).entries;
    const receipts = entries.filter((e) => e.kind === 'receipt');
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].intentState, 'rejected', '旧 attempt=1 的 receipt 不能随工单最终 done 显示成 done');
    assert.equal(receipts[0].attemptNote, '补证据');
    assert.equal(receipts[1].intentState, 'done');
    assert.equal(receipts[1].attemptNote, null);
  } finally { db.close(); }
});

test('discussionReadOnlyGuard 放行只读 skill 加载，仍拒绝写工具与手工 post', () => {
  const guard = discussionReadOnlyGuard('t-9');
  assert.equal(guard({ name: 'skill', arguments: { name: 'mind-org' } }), undefined);
  assert.equal(guard({ name: 'read', arguments: { path: 'a' } }), undefined);
  assert.equal(typeof guard({ name: 'write', arguments: {} }), 'string');
  assert.equal(typeof guard({ name: 'discussion', arguments: { action: 'post', body: 'x' } }), 'string');
});

test('delegateIntent 支持可选模型参数并透传到官方 subagent 工具参数，默认不带时形状不变', async () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const calls = [];
    const tools = fakeTools(calls);
    const opened = openIntent(db, { title: '指定模型任务', criteria: '跑通', callerIsLead: true, now: 1 });
    const bad = await delegateIntent(db, {
      id: opened.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      provider: 'prov-a', delegate: async () => ({ ok: true }),
    });
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /provider.*model/);
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(opened.id).state, 'open');

    const ok = await delegateIntent(db, {
      id: opened.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      provider: 'prov-a', model: 'model-x', reasoningEffort: 'high',
      delegate: (payload) => invokeSubagent(tools, payload, { agent: ROOT.agent, signal: ROOT.signal }),
    });
    assert.equal(ok.ok, true, ok.reason);
    const toolArgs = JSON.parse(calls[0].calls[0].arguments);
    assert.deepEqual(toolArgs.provider, 'prov-a');
    assert.deepEqual(toolArgs.model, 'model-x');
    assert.deepEqual(toolArgs.reasoning_effort, 'high');

    // 不带模型时 arguments 键集合仍只有 description/prompt（不破坏旧契约）
    const second = openIntent(db, { title: '默认模型任务', criteria: '跑通', callerIsLead: true, now: 2 });
    await delegateIntent(db, {
      id: second.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      delegate: (payload) => invokeSubagent(tools, payload, { agent: ROOT.agent, signal: ROOT.signal }),
    });
    assert.deepEqual(Object.keys(JSON.parse(calls[1].calls[0].arguments)).sort(), ['description', 'prompt']);
  } finally { db.close(); }
});

function makeRoomWithFakeBridge(db, { modelForSeat } = {}) {
  const calls = { start: [], continue: [], selectModel: [] };
  let handlers = null;
  let seq = 0;
  const bridge = {
    hasSkills: () => true,
    resolveRootSessionId: (preferred) => preferred ?? 'root-1',
    subscribe(h) { handlers = h; return () => { handlers = null; }; },
    async startSession(opts) { calls.start.push(opts); return { childId: opts.childId, result: new Promise(() => {}) }; },
    async continueSession(opts) { calls.continue.push(opts); return { messageId: `m-${++seq}` }; },
    async selectModel(childId, model) { calls.selectModel.push({ childId, model }); },
    interrupt() {},
  };
  const personaSettings = createPersonaSettings(db);
  personaSettings.saveUserCard({ id: 'test-ds', name: '测试鱼', stylePrompt: '测试鱼风格' });
  personaSettings.saveUserCard({ id: 'test-claude', name: '测试狐', stylePrompt: '测试狐风格' });
  personaSettings.saveMounts({
    modelRules: [{ keyword: 'deepseek', personaId: 'test-ds' }, { keyword: 'claude', personaId: 'test-claude' }],
  });
  const roomService = createRoomService({
    db, bridge,
    deps: {
      postNameFor: () => '插件工程',
      modelForSeat: modelForSeat ?? (() => ({ provider: 'prov-a', model: 'deepseek-v4' })),
      personaSettings,
    },
  });
  roomService.attach();
  return {
    roomService, calls,
    emitEnd(sessionId, text, eventSeq) {
      handlers?.onTurnEnd({ sessionId, text, reasonKind: 'completed', eventSeq: eventSeq ?? (++seq + 500), errorCode: null, httpStatus: null });
    },
  };
}

async function settleRoom(roomService, projectId = 'p') {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await roomService.whenDispatched(projectId);
  }
}

test('讨论模型覆盖经 discussion_member 生效并传到 startSession/续聊 selectModel；executeBoardAction 共用门面与权限', async () => {
  const db = openIndex(':memory:');
  const { roomService, calls, emitEnd } = makeRoomWithFakeBridge(db);
  try {
    fixtureProject(db);
    const env = { ...discussionEnv(fakeTools([])), roomService };
    const beforeMember = await executeBoardAction(db, {
      action: 'discussion_list', project_id: 'p', session_id: 'root-1',
    }, ROOT, env);
    const devBefore = beforeMember.members.find((m) => m.seatId === 'p-dev');
    assert.equal(devBefore.modelLabel, 'deepseek-v4');

    const override = await executeBoardAction(db, {
      action: 'discussion_member', project_id: 'p', seat_id: 'p-dev',
      model_override: { provider: 'p2', model: 'm2' }, session_id: 'root-1',
    }, ROOT, env);
    assert.equal(override.ok, true, override.reason);
    assert.deepEqual(override.member.modelOverride, { provider: 'p2', model: 'm2' });

    const posted = await executeBoardAction(db, {
      action: 'discussion_post', project_id: 'p', body: '经认证路由发的讨论', seat_ids: ['p-dev'],
      session_id: 'root-1', client_id: 'c-http-1',
    }, ROOT, env);
    assert.equal(posted.ok, true, posted.reason);
    assert.equal(posted.entry.actorSessionId, 'root-1', '经认证看板发讨论记真实根会话 id');
    assert.equal(posted.entry.authorName, '你');
    assert.equal(posted.entry.kind, 'message');
    await settleRoom(roomService);
    assert.equal(calls.start.length, 1, '新群聊派席位走 roomService 的 bridge.startSession');
    assert.deepEqual(calls.start[0].model, { provider: 'p2', model: 'm2' }, '下一回合 startSession 收到 model_override');

    const memberAfter = roomService.listView('p').members.find((m) => m.seatId === 'p-dev');
    assert.equal(memberAfter.modelLabel, 'm2');
    assert.notEqual(memberAfter.displayName, devBefore.displayName, '人设/显示名随模型人设匹配变化');

    // 完成首回合后改模型：续聊前先 selectModel 切到新模型，再 continueSession。
    const sid = calls.start[0].childId;
    emitEnd(sid, '第一轮回复', 6001);
    await settleRoom(roomService);
    const override2 = await executeBoardAction(db, {
      action: 'discussion_member', project_id: 'p', seat_id: 'p-dev',
      patch: { modelOverride: { provider: 'p3', model: 'claude-sonnet-5' } }, session_id: 'root-1',
    }, ROOT, env);
    assert.equal(override2.ok, true, override2.reason);
    const replied = await executeBoardAction(db, {
      action: 'discussion_reply', project_id: 'p', seq: posted.entry.seq, seat_ids: ['p-dev'], session_id: 'root-1',
    }, ROOT, env);
    assert.equal(replied.ok, true, replied.reason);
    await settleRoom(roomService);
    assert.equal(calls.selectModel.length, 1, '续聊模型变化时先 selectModel');
    assert.deepEqual(calls.selectModel[0], { childId: sid, model: { provider: 'p3', model: 'claude-sonnet-5' } });
    assert.equal(calls.continue.length, 1);
    assert.equal(calls.start.length, 1, '已有持久会话不重复 startSession');
    assert.equal(roomService.listView('p').members.find((m) => m.seatId === 'p-dev').personaId, 'test-claude');

    const listed = await executeBoardAction(db, {
      action: 'discussion_list', project_id: 'p', session_id: 'root-1',
    }, ROOT, env);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries, listed.items);
    assert.deepEqual(listed.entries.filter((e) => e.kind === 'user' || e.kind === 'seat').map((e) => e.kind), ['user', 'seat']);

    const badModel = await executeBoardAction(db, {
      action: 'discussion_member', project_id: 'p', seat_id: 'p-dev', model_override: 'not-an-object',
    }, ROOT, env);
    assert.equal(badModel.ok, false);

    for (const badArgs of [CHILD, { ...CHILD, boardOwner: false }]) {
      const denied = await executeBoardAction(db, {
        action: 'discussion_post', project_id: 'p', body: '子代理冒名', board_owner: true,
      }, badArgs, env);
      assert.equal(denied.ok, false, 'HTTP body 自报 board_owner / 非根会话都不能提权');
    }
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('HTTP 认证路由的 discussion_* 解析在线根 Agent，拒绝未知/子代理 session_id，且不写命令通道', async () => {
  const db = openIndex(':memory:');
  fixtureProject(db);
  const routes = [];
  let commandCalls = 0;
  const { roomService } = makeRoomWithFakeBridge(db);
  const liveRoot = { session: { id: 'root-live-9', header: {} } };
  const liveChild = { session: { id: 'child-live-1', header: { origin: 'subagent' } } };
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {}; } };
      if (name === 'agents') return { get: (id) => (id === liveRoot.session.id ? liveRoot : id === liveChild.session.id ? liveChild : undefined) };
      if (name === 'skills') return { get: async () => undefined };
      if (name === 'commands') return { execute: () => { commandCalls += 1; } };
      return undefined;
    },
  };
  const opts = {
    registerRoutes: (rs) => { for (const r of rs) routes.push(r); return { registered: true }; },
    getService: (n) => ctx.get(n),
    discussionEnv: { roomService },
  };
  assert.equal(registerBoardRoute(db, opts).registered, true);
  const actionRoute = routes.find((r) => r.path === BOARD_ACTION_PATH);
  const call = async (body, peer = { principal: { kind: 'owner' }, id: 'owner-1' }) => {
    const out = {};
    const res = { writeHead(s) { out.status = s; }, end(b) { out.body = b; } };
    const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } };
    await actionRoute.handler(req, res, peer);
    return { status: out.status, json: JSON.parse(out.body) };
  };

  try {
    const posted = await call({
      action: 'discussion_post', session_id: liveRoot.session.id, project_id: 'p', body: '从 HTTP 路由发言', silent: true,
    });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.ok, true, posted.json.reason);
    assert.equal(posted.json.entry.actorSessionId, liveRoot.session.id);
    assert.equal(posted.json.entry.authorName, '你');

    const replied = await call({
      action: 'discussion_reply', session_id: liveRoot.session.id, project_id: 'p', seq: posted.json.entry.seq, seat_id: 'p-dev',
    });
    assert.equal(replied.status, 200);
    assert.equal(replied.json.ok, true, replied.json.reason);
    await settleRoom(roomService);

    const listed = await call({ action: 'discussion_list', session_id: liveRoot.session.id, project_id: 'p' });
    assert.equal(listed.json.ok, true);
    assert.ok(listed.json.items.some((i) => i.kind === 'user' && i.body === '从 HTTP 路由发言'));

    const badSession = await call({ action: 'discussion_list', session_id: 'missing-sid', project_id: 'p' });
    assert.equal(badSession.json.ok, false);
    assert.match(badSession.json.reason, /根会话/);
    const childSession = await call({ action: 'discussion_list', session_id: liveChild.session.id, project_id: 'p' });
    assert.equal(childSession.json.ok, false);
    const childPost = await call({ action: 'discussion_post', session_id: liveChild.session.id, project_id: 'p', body: '冒名' });
    assert.equal(childPost.json.ok, false);
    assert.match(childPost.json.reason, /根会话/);
    // 非 discussion/retry 普通看板动作沿用原合成身份，不强制要求 session_id
    const normalBoard = await call({ action: 'doc_list' });
    assert.equal(normalBoard.json.ok, true);
    assert.equal(commandCalls, 0, '讨论走房间服务，不写 slash 命令通道');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n, 0);
  } finally {
    roomService.dispose();
    db.close();
  }
});

test('requeueIntent：delegated 退回 open 的安全闸（Lead、停稳确认、CAS、旧会话交卷权限失效）', async () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '长跑任务', criteria: '完成实现并测试', callerIsLead: true, now: 1 });
    const calls = [];
    const tools = fakeTools(calls);
    let firstToken = null;
    const r1 = await delegateIntent(db, {
      id: opened.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      delegate: async () => ({ ok: true, value: { kind: 'activation', name: 'a-1' } }),
    });
    assert.equal(r1.ok, true);
    firstToken = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(opened.id).submit_token;
    db.prepare('UPDATE b_intents SET child_session_id = ? WHERE id = ?').run('old-child-sess', opened.id);
    bindSeat(db, { seat_id: 'p-dev', sessionId: 'old-child-sess' });

    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: false, childBusy: () => false }).ok, false, '非 Lead 拒绝');
    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: true, childBusy: () => true }).ok, false, '旧子会话仍在运行拒绝');
    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: true, childBusy: () => undefined }).ok, false, '活性未知拒绝');
    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: true }).ok, false, '无活性端口拒绝');
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(opened.id).state, 'delegated');

    const rq = requeueIntent(db, { id: opened.id, callerIsLead: true, childBusy: (sid) => sid === 'other' });
    assert.equal(rq.ok, true, rq.reason);
    assert.equal(rq.state, 'open');
    assert.equal(db.prepare('SELECT session_id FROM b_seats WHERE seat_id = ?').get('p-dev').session_id, null,
      '旧子会话的 seat 活指针同步解绑，防旧会话用 seat 授权交新任务的卷');
    // 状态为 open 时旧 token 已失效
    assert.equal(submitIntent(db, { id: opened.id, result: '旧会话抢交', token: firstToken }).ok, false);

    // 经 delegateIntent 同工单重派（带模型参数与现场交接说明）
    const re = await delegateIntent(db, {
      id: opened.id, seatId: 'p-dev', callerIsLead: true, hasSkills: true,
      provider: 'prov-new', model: 'model-new',
      continuationNote: '上次因模型额度耗尽中断，已改一半；先查 git diff 再续做。',
      delegate: (payload) => invokeSubagent(tools, payload, { agent: ROOT.agent, signal: ROOT.signal }),
    });
    assert.equal(re.ok, true, re.reason);
    const prompt = JSON.parse(calls[0].calls[0].arguments).prompt;
    assert.match(prompt, /前次运行交接|git diff|git status/);
    assert.match(prompt, /额度耗尽中断/);
    assert.equal(JSON.parse(calls[0].calls[0].arguments).model, 'model-new');

    // 重派后旧子会话连 session / 旧 token 都交不了卷（仅旧 seat 绑定也已解绑）
    assert.equal(submitIntent(db, { id: opened.id, result: '冒领', callerSessionId: 'old-child-sess' }).ok, false);
    assert.equal(submitIntent(db, { id: opened.id, result: '冒领', token: firstToken }).ok, false);
    const newToken = db.prepare('SELECT submit_token FROM b_intents WHERE id = ?').get(opened.id).submit_token;
    assert.notEqual(newToken, firstToken);
    assert.equal(submitIntent(db, { id: opened.id, result: '新运行正常交卷', token: newToken }).ok, true);
  } finally { db.close(); }
});

test('requeueIntent 拒绝无 child_session_id、非 delegated 以及总单/分工单', () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '普通任务', criteria: 'x', callerIsLead: true, now: 1 });
    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: true, childBusy: () => false }).ok, false, 'open 不可 requeue');
    db.prepare("UPDATE b_intents SET state = 'delegated', child_session_id = NULL WHERE id = ?").run(opened.id);
    assert.equal(requeueIntent(db, { id: opened.id, callerIsLead: true, childBusy: () => false }).ok, false,
      'child_session_id 为空时不能证明旧代理已停，拒绝重派');
  } finally { db.close(); }
});

test('board retry 动作：同工单退回重派并透传模型与委派端口，非 Lead 拒绝', async () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '卡住的任务', criteria: '修好', projectId: 'p', callerIsLead: true, now: 1 });
    db.prepare("UPDATE b_intents SET state = 'delegated', seat_id = 'p-dev', child_session_id = 'dead-child' WHERE id = ?").run(opened.id);
    const calls = [];
    const tools = fakeTools(calls);
    const env = {
      ...discussionEnv(tools),
      childBusy: (sid) => sid === 'busy-child',
      delivery: (exec) => ({
        hasSkills: true,
        checkDispatch: () => null,
        delegate: (payload) => invokeSubagent(tools, payload, { agent: exec.agent, signal: exec.signal }),
        log: () => {},
      }),
    };

    assert.equal((await executeBoardAction(db, { action: 'retry', id: opened.id }, CHILD, env)).ok, false);
    const ok = await executeBoardAction(db, {
      action: 'retry', id: opened.id, provider: 'prov-z', model: 'model-z', note: '额度不足换模型',
    }, ROOT, env);
    assert.equal(ok.ok, true, ok.reason);
    assert.equal(ok.state, 'delegated');
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0].calls[0].arguments).model, 'model-z');
    const row = db.prepare('SELECT state, seat_id, last_error FROM b_intents WHERE id = ?').get(opened.id);
    assert.equal(row.state, 'delegated');
    assert.equal(row.seat_id, 'p-dev');
    assert.ok(row.last_error === null || row.last_error === DISPATCH_PENDING_NOTE,
      '重派进入 delegated 后只可能是新派发的在途提示，不残留旧错误');
  } finally { db.close(); }
});

test('boardSnapshot 的 delegated.lastError 不把固定未回传提示当报错显示', () => {
  const db = openIndex(':memory:');
  try {
    fixtureProject(db);
    const opened = openIntent(db, { title: '在途任务', criteria: 'x', projectId: 'p', callerIsLead: true, now: 1 });
    db.prepare("UPDATE b_intents SET state = 'delegated', seat_id = 'p-dev', last_error = ? WHERE id = ?").run(DISPATCH_PENDING_NOTE, opened.id);
    const snap = boardSnapshot(db);
    assert.equal(snap.now.delegated[0].lastError, null);
    db.prepare("UPDATE b_intents SET last_error = '子会话异常终止 HTTP 429' WHERE id = ?").run(opened.id);
    assert.equal(boardSnapshot(db).now.delegated[0].lastError, '子会话异常终止 HTTP 429');
  } finally { db.close(); }
});
