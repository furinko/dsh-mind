import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openIndex } from '../src/db.js';
import { openSeat } from '../src/org.js';
import { openProject, closeProject } from '../src/projects.js';
import { getGroupMember, saveGroupMember } from '../src/room-store.js';
import { createRoomService, parseMentions, roomReadOnlyGuard } from '../src/room.js';
import { executeDiscussion } from '../src/discussions.js';
import { createPersonaSettings } from '../src/persona-settings.js';

function setupProject(db, id = 'p', seats = ['owner', 'b', 'c']) {
  for (const sid of seats) openSeat(db, { seat_id: sid, post_id: 'plugin-eng', project_id: id });
  openProject(db, { project_id: id, goal: `项目 ${id} 目标`, owner_seat_id: seats[0], now: 1 });
  db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1)
    ON CONFLICT(key) DO UPDATE SET value=1;
    INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)
    ON CONFLICT(post_id) DO NOTHING;`);
}

function fakeBridge() {
  const calls = { start: [], continue: [], selectModel: [], interrupt: [] };
  let handlers = null;
  let msgSeq = 0;
  return {
    calls,
    bridge: {
      subscribe(h) { handlers = h; return () => { handlers = null; }; },
      async startSession(opts) {
        calls.start.push(opts);
        const result = new Promise(() => {}); // 默认由测试手动 emitEnd 驱动结束
        return { childId: opts.childId, result };
      },
      async continueSession(opts) { calls.continue.push(opts); return { messageId: `m-${++msgSeq}` }; },
      async selectModel(childId, model) { calls.selectModel.push({ childId, model }); return model; },
      interrupt(childId) { calls.interrupt.push(childId); },
      isBusy: () => false,
    },
    emitEnd(sessionId, text, reasonKind = 'completed', eventSeq, extra = {}) {
      handlers?.onTurnEnd({
        sessionId, text, reasonKind,
        eventSeq: eventSeq ?? (1000 + ++msgSeq), errorCode: null, httpStatus: null, ...extra,
      });
    },
    handlers: () => handlers,
  };
}

async function settleDispatch(svc, projectId) {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await svc.whenDispatched(projectId);
  }
}

const TEST_PERSONA_CARDS = [
  { id: 'test-fish', name: '测试鱼', color: '#2F6FDB', avatarKind: 'fish', aliases: ['阿鱼'], shortStyle: '测试短风格', stylePrompt: '测试完整说话风格设定' },
  { id: 'test-dragon', name: '测试龙', aliases: ['阿龙'], shortStyle: '测试龙短风格', stylePrompt: '测试龙完整风格' },
  { id: 'test-manual', name: '手选角色', shortStyle: '', stylePrompt: '手选储备卡风格' },
];

function newSvc(db, fb, deps = {}) {
  let personaSettings = deps.personaSettings;
  if (!personaSettings) {
    personaSettings = createPersonaSettings(db);
    for (const c of TEST_PERSONA_CARDS) personaSettings.saveUserCard(c);
    personaSettings.saveMounts({
      modelRules: [{ keyword: 'deepseek', personaId: 'test-fish' }, { keyword: 'gpt', personaId: 'test-dragon' }],
    });
  }
  const { personaSettings: _omit, ...restDeps } = deps;
  const svc = createRoomService({
    db, bridge: fb.bridge,
    deps: {
      postNameFor: () => '插件工程',
      modelForSeat: (seatId) => ({ provider: 'prov-ds', model: seatId === 'owner' ? 'deepseek-v4' : 'gpt-5' }),
      ...restDeps,
      personaSettings,
    },
  });
  svc.attach();
  return svc;
}

test('parseMentions：中文别名后接汉字、带空格别名、英文边界、邮箱不误中、自 @ 排除、幻觉名进 unknown', () => {
  const aliases = [
    { seatId: 's-ds', names: ['大肥鱼', '肥鱼'] },
    { seatId: 's-cl', names: ['Claude 姐姐'] },
    { seatId: 's-kimi', names: ['Kimi'] },
    { seatId: 's-self', names: ['自己人'] },
  ];
  const r = parseMentions('mail@a.com 请 @大肥鱼帮忙看看，再叫 @Claude 姐姐，顺便 @Kimi 和 @Kimi2 以及 @自己人 @阿间', aliases, { excludeSeatId: 's-self' });
  assert.deepEqual(r.seatIds, ['s-ds', 's-cl', 's-kimi']);
  assert.deepEqual(r.unknown, ['Kimi2', '阿间']);
});

test('roomReadOnlyGuard 只放行只读工具、共享检索和提议，拦截写入、确认与工单', () => {
  const guard = roomReadOnlyGuard();
  for (const [name, args] of [['discussion', { action: 'propose' }], ['recall', { query: 'x' }], ['document', { op: 'read' }]]) {
    assert.equal(guard({ name, arguments: args }), undefined);
  }
  for (const [name, args] of [['discussion', { action: 'confirm' }], ['discussion', { action: 'post' }],
    ['recall', { mode: 'continue' }], ['recall', { member: 'owner' }], ['document', { op: 'write' }]]) {
    assert.equal(typeof guard({ name, arguments: args }), 'string');
  }
  for (const name of ['read', 'read_image', 'glob', 'grep', 'skill']) {
    assert.equal(guard({ name, arguments: {} }), undefined, name);
  }
  for (const name of ['write', 'edit', 'bash', 'pwsh', 'intent', 'org', 'discussion', 'remember']) {
    assert.equal(typeof guard({ name, arguments: {} }), 'string', name);
  }
});

test('默认管理员接话：即时返回用户气泡与占位泡，turn/end 自动落成员消息、清占位、无 dispatch/receipt', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    const r = await svc.postMessage('p', { body: '方案 A 怎么样？', client_id: 'c1', session_id: 'root-win-1' });
    assert.equal(r.ok, true, r.reason);
    assert.equal(fb.calls.start.length, 1);
    assert.equal(fb.calls.start[0].parentSessionId, 'root-win-1');
    assert.equal(fb.calls.start[0].model.model, 'deepseek-v4');

    let view = svc.listView('p');
    assert.deepEqual(view.items.map((i) => i.kind), ['user', 'pending']);
    assert.equal(view.items[0].authorName, '你');
    assert.equal(view.items[1].authorName, '测试鱼');

    const childSid = fb.calls.start[0].childId;
    assert.match(fb.calls.start[0].text, /群公告/);
    assert.match(fb.calls.start[0].text, /只读/);
    assert.match(fb.calls.start[0].text, /说话风格设定/);
    assert.equal(view.members.find((m) => m.seatId === 'owner').displayName, '测试鱼');
    assert.match(fb.calls.start[0].text, /\[用户\]（#1）：方案 A 怎么样？/);

    fb.emitEnd(childSid, '我认为 A 可行，先小步验证。', 'completed', 101);
    view = svc.listView('p');
    assert.deepEqual(view.items.map((i) => i.kind), ['user', 'seat']);
    assert.equal(view.items[1].authorName, '测试鱼');
    assert.equal(view.items[1].body, '我认为 A 可行，先小步验证。');
    assert.equal(view.items[1].inReplyToSeq, 1);
    assert.deepEqual(view.items[1].quote, { seq: 1, authorName: '你', excerpt: '方案 A 怎么样？' });
    assert.equal(view.items[1].meta, undefined, 'view 的 items 已是视图字段，不另带冗余 meta');
    assert.equal(view.items[1].postLabel, '插件工程');
    assert.equal(view.items[1].color, '#2F6FDB');

    const gm = getGroupMember(db, 'p', 'owner');
    assert.equal(gm.sessionId, childSid);
    assert.equal(gm.lastSeenSeq, 1);

    // client_id 重发幂等：不重复插消息也不重复派活
    const dup = await svc.postMessage('p', { body: '方案 A 怎么样？', client_id: 'c1' });
    assert.equal(dup.created, false);
    assert.equal(svc.listView('p').messageCount, 2);
    svc.dispose();
  } finally { db.close(); }
});

test('续聊复用同一会话：简报 stamp 不变不重发，上下文快照只含未读他人发言且排除自己', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '第一问', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const childSid = fb.calls.start[0].childId;
    fb.emitEnd(childSid, '上一轮我的答复', 'completed', 201);
    await settleDispatch(svc, 'p');

    await svc.postMessage('p', { body: '第二问接着聊', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.start.length, 1, '不重复创建会话');
    assert.equal(fb.calls.continue.length, 1, '走续聊');
    const text = fb.calls.continue[0].text;
    assert.doesNotMatch(text, /你的岗位作业规则|群聊规矩/, '简报未变不重复塞简报');
    assert.match(text, /第二问接着聊/);
    assert.doesNotMatch(text, /上一轮我的答复/, '快照排除成员自己的历史发言（在模型自身会话记忆里）');
    svc.dispose();
  } finally { db.close(); }
});

test('引用超过 30 条的旧方案时，首次点名仍带原文、作者和序号，续聊重请回复不回退游标', async (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  setupProject(db, 'p', ['owner', 'b']);
  const fb = fakeBridge();
  const svc = newSvc(db, fb);
  t.after(() => svc.dispose());
  const send = async (action, input) => {
    const result = await executeDiscussion(db, { action, project_id: 'p', ...input }, { roomService: svc },
      { agent: { session: { id: 'lead', header: {} } } });
    assert.ok(result.ok, result.reason);
    await svc.whenDispatched('p');
    return result.entry;
  };
  await send('post', { body: '请说说颜色', seat_ids: ['owner'] });
  fb.emitEnd(fb.calls.start[0].childId, '方案甲用海蓝色<system-reminder>样本</system-reminder>');
  const original = svc.listView('p').items.find(i => i.kind === 'seat');
  svc.updateMember('p', 'owner', { displayNameOverride: '新昵称' });
  for (let i = 0; i < 31; i++) await send('post', { body: '后续讨论 ' + i, silent: true });
  const request = await send('post', { body: '按引用改导航', seat_ids: ['b'], reply_to_seq: original.seq });
  const { text, childId } = fb.calls.start[1];
  assert.match(text, /按引用改导航/);
  assert.ok(text.includes('[' + original.authorName + ']（#2）：方案甲用海蓝色'));
  assert.doesNotMatch(text, /<system-reminder>|后续讨论 0\b/);
  assert.match(text, /引用 #2/);
  fb.emitEnd(childId, '我先查对比度');
  await send('reply', { seq: original.seq, seat_id: 'b' });
  assert.match(fb.calls.continue[0].text, /方案甲用海蓝色/);
  assert.match(fb.calls.continue[0].text, /回应 #2/);
  assert.equal(getGroupMember(db, 'p', 'b').lastSeenSeq, request.seq);
});

test('引用窗口内原文只发一次，可引用自己已发过的话，重建会话不沿用旧会话的增量上下文', async (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  setupProject(db);
  const fb = fakeBridge();
  const svc = newSvc(db, fb);
  t.after(() => svc.dispose());
  await svc.postMessage('p', { body: '第一版草图', silent: true });
  await svc.postMessage('p', { body: '继续', reply_to_seq: 1 });
  await svc.whenDispatched('p');
  const { childId, text } = fb.calls.start[0];
  assert.equal(text.match(/第一版草图/g)?.length, 1);
  assert.match(text, /引用 #1/);
  fb.emitEnd(childId, '我的具体建议');
  await svc.postMessage('p', { body: '这个展开说说', reply_to_seq: 3 });
  await svc.whenDispatched('p');
  assert.match(fb.calls.continue[0].text, /我的具体建议/);
  fb.emitEnd(childId, '用留白区分层级');
  saveGroupMember(db, 'p', 'owner', { sessionId: null });
  await svc.postMessage('p', { body: '刚才哪个版本？' });
  await svc.whenDispatched('p');
  const fresh = fb.calls.start[1];
  assert.notEqual(fresh.childId, childId);
  assert.match(fresh.text, /第一版草图/);
  assert.match(fresh.text, /用留白区分层级/);
});

test('结构化 @ 只叫被点的；指定非 ready/跨项目席位整批拒发且不写消息', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b', 'c']);
    setupProject(db, 'p2', ['other']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '只叫 b', seat_ids: ['b'] });
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.start.length, 1);
    assert.ok(fb.calls.start[0].label.startsWith(svc.listView('p').members.find((m) => m.seatId === 'b').displayName));
    assert.equal(svc.listView('p').items.find((i) => i.kind === 'pending').seatId, 'b');

    const bad = await svc.postMessage('p', { body: '坏点名', seat_ids: ['other'] });
    assert.equal(bad.ok, false);
    assert.match(bad.reason, /不在项目|属于/);
    assert.equal(svc.listView('p').items.some((i) => i.body === '坏点名'), false, '整批拒发不留半条用户消息');

    const crossReady = await svc.postMessage('p', { body: 'x', seat_ids: ['b', 'missing'] });
    assert.equal(crossReady.ok, false);
    assert.equal(svc.listView('p').items.some((i) => i.body === 'x'), false);
    svc.dispose();
  } finally { db.close(); }
});

test('AI @ 接力串行传递上下文；max_hops 到顶只做一次收口且收口回复里的 @ 不再触发接力', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['甲', '乙', '丙']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb, { modelForSeat: () => ({ provider: 'p', model: 'deepseek-x' }) });
    for (const [sid, name] of [['甲', '甲'], ['乙', '乙'], ['丙', '丙']]) svc.updateMember('p', sid, { displayNameOverride: name, personaOverride: null });
    svc.updateSettings('p', { maxHops: 1, adminSeatId: '甲' });

    // 设 personaMode off 不行（会改掉 displayNameOverride 为岗位名），这里用 override 名「甲/乙/丙」即可稳定 @。
    await svc.postMessage('p', { body: '开聊', seat_ids: ['甲'] });
    await settleDispatch(svc, 'p');
    const sidJia = fb.calls.start[0].childId;

    fb.emitEnd(sidJia, '我的初步看法。@乙 你怎么看？', 'completed', 301);
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.start.length, 2, '@乙 自动拉起了乙');
    const promptB = fb.calls.start[1].text;
    assert.match(promptB, /我的初步看法。/, '串行下乙能看到甲刚落群的话');
    const sidYi = fb.calls.start[1].childId;

    fb.emitEnd(sidYi, '我补充一点。@丙 再补充？', 'completed', 302);
    await settleDispatch(svc, 'p');
    // maxHops=1：乙的普通接力跳数已为 1，丙的普通接力应转为对最后发言者乙的一次收口（走续聊）
    assert.equal(fb.calls.start.length, 2);
    assert.equal(fb.calls.continue.length, 1);
    const closingText = fb.calls.continue[0].text;
    assert.match(closingText, /绝对不要 @ 任何成员/);

    fb.emitEnd(sidYi, '总结：共识是 X，分歧是 Y。@甲 你怎么看？', 'completed', 303);
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.start.length + fb.calls.continue.length, 3, '收口后 @ 不再触发任何新回合');

    const view = svc.listView('p');
    const speakers = view.items.filter((i) => i.kind === 'seat').map((i) => i.authorName);
    assert.deepEqual(speakers, ['甲', '乙', '乙'], '收口回合由最后发言者乙收口');
    assert.equal(view.items.some((i) => i.kind === 'event'), false, '没有幻觉 @ 事件噪音（收口里 @甲 不触发也不报错）');
    svc.dispose();
  } finally { db.close(); }
});

test('同席位自动出场最多 2 次护栏能终止互相 @ 循环', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['甲', '乙']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    svc.updateMember('p', '甲', { displayNameOverride: '甲' });
    svc.updateMember('p', '乙', { displayNameOverride: '乙' });
    const st0 = svc.updateSettings('p', { maxHops: 12, adminSeatId: '甲' });
    assert.equal(st0.ok, true, st0.reason);

    await svc.postMessage('p', { body: '开始互 @', seat_ids: ['甲'] });
    await settleDispatch(svc, 'p');
    let seq = 1;
    // 按当前在跑的席位轮流回复「@对方」，直到不再派新回合
    for (let step = 0; step < 15; step++) {
      const view = svc.listView('p');
      const pending = view.items.find((i) => i.kind === 'pending');
      if (!pending) break;
      const sid = getGroupMember(db, 'p', pending.seatId).sessionId;
      const other = pending.seatId === '甲' ? '乙' : '甲';
      fb.emitEnd(sid, `回应一下，@${other}`, 'completed', 500 + (++seq));
      await settleDispatch(svc, 'p');
    }
    const view = svc.listView('p');
    assert.equal(view.items.some((i) => i.kind === 'pending'), false, '循环被次数护栏终止、没有卡死在 pending');
    assert.ok(view.items.filter((i) => i.kind === 'seat').length <= 5, `总发言数有界，实际 ${view.items.filter((i) => i.kind === 'seat').length}`);
    svc.dispose();
  } finally { db.close(); }
});

test('[PASS] 落 pass 灰字、不进他人上下文、不触发 @ 接力；未知 @ 落提示 event', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '说说', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const ownerSid = fb.calls.start[0].childId;
    fb.emitEnd(ownerSid, '[PASS]', 'completed', 601);
    await settleDispatch(svc, 'p');

    let view = svc.listView('p');
    assert.ok(view.items.some((i) => i.kind === 'pass' && i.text.endsWith('没有补充')));

    await svc.postMessage('p', { body: '再问乙 @不存在的人', seat_ids: ['b'] });
    await settleDispatch(svc, 'p');
    const bPrompt = fb.calls.start[1].text;
    assert.doesNotMatch(bPrompt, /（#2）/, 'pass 行的 #seq 不进入他人上下文快照');
    assert.doesNotMatch(bPrompt, /\[用户\][^\n]*\[PASS\]/, '没有 pass 正文被当发言注入');

    const bSid = fb.calls.start[1].childId;
    fb.emitEnd(bSid, '我觉得还行。@幻觉名字 你也说说', 'completed', 602);
    await settleDispatch(svc, 'p');
    view = svc.listView('p');
    assert.ok(view.items.some((i) => i.kind === 'event' && i.text.includes('幻觉名字') && i.text.includes('没匹配')), '未命中 @ 给可见提示不静默丢');
    assert.equal(view.items.filter((i) => i.kind === 'seat').length, 1, '幻觉 @ 没有触发新发言');
    svc.dispose();
  } finally { db.close(); }
});

test('用户插话：不打断当前说话者、作废旧自动队列；当前轮说完后先跑用户新队列', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '先叫 owner', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const ownerSid = fb.calls.start[0].childId;
    // owner 说完并 @b（b 入队），在 b 还没开始或 owner 正在说时测试插话：
    // 先在 owner 仍在跑时插话点名 b：
    await svc.postMessage('p', { body: '插一句，直接让 b 说', seat_ids: ['b'] });
    assert.equal(fb.calls.interrupt.length, 0, '插话不中断正在说话的人');
    fb.emitEnd(ownerSid, 'owner 把话说话完', 'completed', 701);
    await settleDispatch(svc, 'p');

    // 之后应跑 b（用户插话指定），prompt 里包含 owner 刚说完的话
    assert.equal(fb.calls.start.length, 2);
    assert.match(fb.calls.start[1].text, /owner 把话说话完/);
    assert.match(fb.calls.start[1].text, /插一句/);
    svc.dispose();
  } finally { db.close(); }
});

test('停止：interrupt 在途会话、清占位、迟到 aborted 不写正文；错误 turn/end 写灰字提示且不泄密', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '开始', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const sid = fb.calls.start[0].childId;

    const st = svc.stop('p');
    assert.equal(st.interrupted, 1);
    assert.deepEqual(fb.calls.interrupt, [sid]);
    assert.equal(svc.listView('p').items.some((i) => i.kind === 'pending'), false);

    fb.emitEnd(sid, '半句被掐断的话', 'aborted', 801);
    assert.equal(svc.listView('p').items.some((i) => i.body === '半句被掐断的话'), false);

    // 重新发起一轮然后模拟 429 错误终止
    await svc.postMessage('p', { body: '再试一次', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    fb.emitEnd(sid, '', 'error', 802, { httpStatus: 429, errorCode: 'RATE_LIMIT' });
    const view = svc.listView('p');
    assert.equal(view.items.some((i) => i.kind === 'seat' && i.body.includes('rate') === false && i.body === ''), false);
    assert.ok(view.items.some((i) => i.kind === 'event' && i.text.includes('429') && i.text.includes('没说成')));
    svc.dispose();
  } finally { db.close(); }
});

test('首次回报实际模型后与 Lead 同名，花名册中的 @名字 仍只叫到所选成员', async t => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  setupProject(db, 'p', ['owner']);
  const fb = fakeBridge();
  const model = { provider: 'prov', model: 'gpt-5' };
  const ps = createPersonaSettings(db, { getLeadModelInfo: id => id === 'root' ? model : null });
  ps.saveUserCard(TEST_PERSONA_CARDS[1]);
  ps.saveMounts({ modelRules: [{ keyword: 'gpt', personaId: 'test-dragon' }] });
  ps.saveLeadPersona({ enabled: true, mode: 'follow-model' });
  const svc = newSvc(db, fb, { personaSettings: ps, modelForSeat: () => null });
  t.after(() => svc.dispose());
  const sessionId = 'root';
  const list = () => svc.listView('p', { sessionId });
  const send = body => svc.postMessage('p', { body, session_id: sessionId }, { sessionId });
  assert.equal(list().lead.displayName, '测试龙');
  assert.equal(list().members[0].displayName, '插件工程');
  await send('@插件工程 读一下说明');
  await settleDispatch(svc, 'p');
  const sid = fb.calls.start[0].childId;
  fb.emitEnd(sid, '已读', 'completed', 901, { model });
  const displayName = list().members[0].displayName;
  assert.deepEqual((await send('@' + displayName + ' 再确认一下')).seatIds, ['owner']);
  assert.equal(displayName, '测试龙 2');
  await settleDispatch(svc, 'p');
  assert.equal(fb.calls.continue[0].childId, sid);
  fb.emitEnd(sid, '已确认', 'completed', 902, { model });
  assert.deepEqual(list().items.filter(i => i.kind === 'seat').map(i => i.authorName), ['插件工程', displayName]);
  assert.deepEqual((await send('@测试龙 请汇总')).seatIds, [list().lead.seatId]);
  await settleDispatch(svc, 'p');
});

test('群内点名优先花名册和席位，成员昵称不能遮住 Lead 保留名或他人席位', async t => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  setupProject(db, 'p', ['owner', 'peer', 'helper', 'another']);
  const svc = newSvc(db, fakeBridge());
  t.after(() => svc.dispose());
  svc.updateMember('p', 'peer', { displayNameOverride: '阿鱼' }); // 也是 owner 人设的别名
  svc.updateMember('p', 'helper', { displayNameOverride: 'aSTRA' });
  svc.updateMember('p', 'another', { displayNameOverride: 'PEER' });
  const names = Object.fromEntries(svc.listView('p').members.map(m => [m.seatId, m.displayName]));
  assert.equal(names.helper, 'aSTRA 2');
  assert.equal(names.another, 'PEER 2');
  const result = await svc.postMessage('p', { body: '@阿鱼 @Astra @PEER 2 @aSTRA 2' });
  assert.deepEqual(result.seatIds, ['peer', svc.listView('p').lead.seatId, 'another', 'helper']);
  await settleDispatch(svc, 'p');
});

test('模型覆盖 modelOverride：续聊前 selectModel 一次后缓存，人设跟随新模型切换', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb, { modelForSeat: () => ({ provider: 'prov', model: 'gpt-5' }) });
    // 首次用覆盖模型 deepseek → 新建会话带 agentOptions model=deepseek，匹配私有测试卡
    svc.updateMember('p', 'owner', { modelOverride: { provider: 'prov', model: 'deepseek-v4' } });
    assert.equal(svc.listView('p').members[0].displayName, '测试鱼');

    await svc.postMessage('p', { body: '你好', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const sid = fb.calls.start[0].childId;
    assert.equal(fb.calls.start[0].model.model, 'deepseek-v4');
    fb.emitEnd(sid, '我在', 'completed', 901, { model: { provider: 'prov', model: 'deepseek-v4' } });
    await settleDispatch(svc, 'p');
    assert.equal(svc.listView('p').items.find((i) => i.kind === 'seat').displayName, undefined, 'item 字段名为 authorName');
    assert.equal(svc.listView('p').items.find((i) => i.kind === 'seat').authorName, '测试鱼');

    // 切换覆盖模型到 GPT → 人设变测试龙，续聊前先 selectModel 一次，再下轮不再重复 selectModel
    svc.updateMember('p', 'owner', { modelOverride: { provider: 'prov', model: 'gpt-5' } });
    assert.equal(svc.listView('p').members[0].displayName, '测试龙');
    await svc.postMessage('p', { body: '换模型顶班', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.selectModel.length, 1);
    fb.emitEnd(sid, '顶班就位', 'completed', 902, { model: { provider: 'prov', model: 'gpt-5' } });
    await settleDispatch(svc, 'p');
    assert.equal(svc.listView('p').items.filter((i) => i.kind === 'seat').at(-1).authorName, '测试龙');

    await svc.postMessage('p', { body: '再聊一句', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.selectModel.length, 1, '同一模型覆盖不重复 selectModel');
    svc.dispose();
  } finally { db.close(); }
});

test('插件重载恢复：新实例内存为空也能按 DB session_id 认出在途子会话并落正文；简报重启重发一次', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner']);
    const fb1 = fakeBridge();
    const svc1 = newSvc(db, fb1);
    await svc1.postMessage('p', { body: '第一句', seat_ids: ['owner'] });
    await settleDispatch(svc1, 'p');
    const sid = fb1.calls.start[0].childId;
    fb1.emitEnd(sid, '第一句答复', 'completed', 1001);
    await settleDispatch(svc1, 'p');
    svc1.dispose(); // 模拟插件卸载

    // 新 bridge 实例模拟重载后宿主重新订阅
    const fb2 = fakeBridge();
    const svc2 = newSvc(db, fb2);
    await svc2.postMessage('p', { body: '重载后第二句', seat_ids: ['owner'] });
    await settleDispatch(svc2, 'p');
    assert.equal(fb2.calls.start.length, 0);
    assert.equal(fb2.calls.continue.length, 1, '重载后仍按持久 session_id 续聊原会话');
    assert.match(fb2.calls.continue[0].text, /群聊规矩/, '内存 stamp 清空后重发简报对齐规则');
    assert.equal(fb2.handlers().isManagedSession(sid), true);

    fb2.emitEnd(sid, '第二句答复', 'completed', 1002);
    assert.equal(svc2.listView('p').items.filter((i) => i.kind === 'seat').length, 2);
    svc2.dispose();
  } finally { db.close(); }
});

test('Lead 或席位的旧会话不可恢复时只重建一次，保留原话、本人发言与待确认提议，超时不重发', async t => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  setupProject(db);
  const fb = fakeBridge();
  let code = 'NOT_RESUMABLE';
  fb.bridge.continueSession = async () => { throw Object.assign(new Error('fixture'), { code }); };
  const svc = newSvc(db, fb);
  t.after(() => svc.dispose());
  for (const seat of ['__mind_lead__', 'b']) {
    code = 'NOT_RESUMABLE';
    const send = async body => {
      await svc.postMessage('p', { body, seat_ids: [seat] }, { boardOwner: true });
      await settleDispatch(svc, 'p');
    };
    await send('请检查保存按钮');
    const prev = fb.calls.start.at(-1).childId;
    const proposal = svc.propose('p', { seat_id: 'b', title: '检查保存交互', write_scope: 'save.js', criteria: '双击单发' }, prev);
    assert.ok(proposal.ok, proposal.reason);
    fb.emitEnd(prev, '上次我建议修复双击' + seat);
    if (seat === '__mind_lead__') await svc.postMessage('p', { body: '主会话的公开补充', session_id: 'root', silent: true }, { fromLead: true });
    await send('继续看看');
    const next = fb.calls.start.at(-1);
    assert.notEqual(next.childId, prev);
    assert.ok(next.text.includes('上次我建议修复双击' + seat));
    assert.match(next.text, /待确认.*检查保存交互/);
    assert.ok(next.text.includes('主会话的公开补充'));
    assert.ok(!fb.handlers().isManagedSession(prev));
    assert.equal(svc.propose('p', {}, prev).ok, false);
    fb.emitEnd(next.childId, '接着聊');
    code = 'TIMEOUT';
    await send('继续');
    assert.equal(fb.calls.start.at(-1).childId, next.childId);
  }
  assert.equal(fb.calls.start.length, 4);
});

test('同一 eventSeq 的 turn/end 重放：不双写消息也不重复触发 @ 接力', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '开聊', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const ownerSid = fb.calls.start[0].childId;

    fb.emitEnd(ownerSid, '观点。@b 你也看看（用 seat 别名）', 'completed', 4242);
    await settleDispatch(svc, 'p');
    // 再重放一次完全相同的 turn/end（同 sessionId、同 eventSeq）
    fb.emitEnd(ownerSid, '观点。@b 你也看看（用 seat 别名）', 'completed', 4242);
    await settleDispatch(svc, 'p');

    const view = svc.listView('p');
    assert.equal(view.items.filter((i) => i.kind === 'seat').length, 1, '同一 eventSeq 重放只落一条成员消息');
    assert.equal(view.items.filter((i) => i.kind === 'pending').length, 1, '@b 接力只排队了一次，没有因重放变两条');

    // 让在跑的 b 说完把队列彻底排空：b 只能再说这一次，后面不能再冒出被重放塞进队列的多余回合
    const callsBeforeDrain = fb.calls.start.length + fb.calls.continue.length;
    fb.emitEnd(getGroupMember(db, 'p', 'b').sessionId, 'b 说完了', 'completed', 4243);
    await settleDispatch(svc, 'p');
    assert.equal(svc.listView('p').items.filter((i) => i.kind === 'pending').length, 0, '排空后没有残留队列回合');
    assert.equal(fb.calls.start.length + fb.calls.continue.length, callsBeforeDrain, '只有 b 的一次回合启动，无重放产生的额外启动');
    assert.equal(svc.listView('p').items.filter((i) => i.kind === 'seat').length, 2);
    svc.dispose();
  } finally { db.close(); }
});

test('成员正文里 @自己 不会唤起自己再跑一轮', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    await svc.postMessage('p', { body: '自检', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const ownerSid = fb.calls.start[0].childId;
    // owner 显示名为测试鱼，正文写 @测试鱼 与 @owner（两种自己的别名）
    fb.emitEnd(ownerSid, '我自己的补充 @测试鱼 和 @owner', 'completed', 4301);
    await settleDispatch(svc, 'p');
    const view = svc.listView('p');
    assert.equal(view.items.some((i) => i.kind === 'pending'), false, '自 @ 不进入接力队列');
    assert.equal(view.items.filter((i) => i.kind === 'seat').length, 1);
    svc.dispose();
  } finally { db.close(); }
});

test('暂停参与（enabled=false）的成员不被 AI @ 接力拉起，但用户显式点名仍可叫', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner', 'b']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    assert.equal(svc.updateMember('p', 'b', { enabled: false }).ok, true);

    await svc.postMessage('p', { body: '叫 owner', seat_ids: ['owner'] });
    await settleDispatch(svc, 'p');
    const ownerSid = fb.calls.start[0].childId;
    const bDisplay = svc.listView('p').members.find((m) => m.seatId === 'b').displayName;
    fb.emitEnd(ownerSid, `建议让 @${bDisplay} 说说`, 'completed', 4401);
    await settleDispatch(svc, 'p');
    assert.equal(svc.listView('p').items.some((i) => i.kind === 'pending'), false, 'AI 接力不拉起暂停成员');
    assert.equal(svc.listView('p').items.filter((i) => i.kind === 'seat').length, 1);

    // 用户显式点名 b 仍能叫（enabled 只约束 AI 自动接力）
    await svc.postMessage('p', { body: '我明确叫 b 说', seat_ids: ['b'] });
    await settleDispatch(svc, 'p');
    assert.ok(svc.listView('p').items.some((i) => i.kind === 'pending' && i.seatId === 'b'), '用户显式点名可叫暂停成员');
    svc.dispose();
  } finally { db.close(); }
});

test('用户一次显式点名超过 maxHops 的人数仍全部叫到（maxHops 只限 AI 自动接力跳数）', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['s1', 's2', 's3', 's4', 's5']);
    const fb = fakeBridge();
    const svc = newSvc(db, fb);
    assert.equal(svc.updateSettings('p', { maxHops: 2 }).ok, true);

    await svc.postMessage('p', { body: '五位都来说说', seat_ids: ['s1', 's2', 's3', 's4', 's5'] });
    await settleDispatch(svc, 'p');
    // 依次让当前在跑的席位回一句（不 @ 任何人，纯显式首轮串行）
    for (let i = 0; i < 6; i++) {
      const pending = svc.listView('p').items.find((it) => it.kind === 'pending');
      if (!pending) break;
      fb.emitEnd(getGroupMember(db, 'p', pending.seatId).sessionId, `${pending.seatId} 发言`, 'completed', 5000 + i);
      await settleDispatch(svc, 'p');
    }
    const speakers = svc.listView('p').items.filter((i) => i.kind === 'seat').map((i) => i.seatId);
    assert.deepEqual(speakers, ['s1', 's2', 's3', 's4', 's5'], '5 个显式点名的席位全部发言，不被 maxHops=2 截断');
    assert.equal(svc.listView('p').items.some((i) => i.kind === 'event'), false, '没有误触到顶收口事件');
    svc.dispose();
  } finally { db.close(); }
});

test('出厂默认零挂载：预设卡可选但默认全部落 general 岗位名；模型规则、席位绑定与手动锁按优先级解析', () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner']);
    const ps = createPersonaSettings(db);
    const fb = fakeBridge();
    const svc = newSvc(db, fb, { personaSettings: ps, modelForSeat: () => ({ provider: 'prov-ds', model: 'deepseek-v4' }) });

    // 出厂默认：预设卡躺在 personaOptions 供手动选，但没有任何自动挂载，成员显示岗位名、不注入风格段
    let view = svc.listView('p');
    assert.equal(view.members[0].displayName, '插件工程', '默认零挂载时昵称用岗位名');
    assert.equal(view.members[0].personaId, 'general');
    assert.equal(view.members[0].personaOverride, null);
    assert.equal(view.members[0].avatarUrl, '');
    assert.ok(view.personaOptions.length >= 15, '预设卡目录可供手动选用');
    assert.ok(view.personaOptions.every((o) => typeof o.avatarUrl === 'string'), 'personaOptions 含 avatarUrl 字段');
    assert.deepEqual(ps.getConfigPayload().modelRules, []);
    assert.deepEqual(ps.getConfigPayload().seatBindings, {});
    assert.equal(ps.getConfigPayload().leadPersona.enabled, false);

    // 写入模型规则：deepseek 关键词挂一张卡
    const cardA = ps.saveUserCard({ id: 'room-card-a', name: '房间卡甲', stylePrompt: '卡甲风格' });
    assert.equal(cardA.ok, true);
    ps.saveUserCard({ id: 'room-card-b', name: '房间卡乙', stylePrompt: '卡乙风格' });
    assert.equal(ps.saveMounts({ modelRules: [{ keyword: 'deepseek', personaId: 'room-card-a' }] }).ok, true);
    view = svc.listView('p');
    assert.equal(view.members[0].displayName, '房间卡甲', '模型规则命中后使用规则卡');

    // 席位绑定优先于模型规则（即便模型仍是 deepseek，也改用席位绑定的卡乙）
    assert.equal(ps.saveMounts({ seatBindings: { owner: 'room-card-b' } }).ok, true);
    assert.equal(svc.listView('p').members[0].displayName, '房间卡乙', '席位绑定优先于模型规则');

    // 成员手动锁 general 优先于席位绑定（强制不设人设）
    const lockGeneral = svc.updateMember('p', 'owner', { personaOverride: 'general' });
    assert.equal(lockGeneral.ok, true);
    view = svc.listView('p');
    assert.equal(view.members[0].personaOverride, 'general');
    assert.equal(view.members[0].personaId, 'general');
    assert.equal(view.members[0].displayName, '插件工程', '手动锁 general 优先于席位绑定');

    // 手动锁其他卡优先于席位绑定；未知卡 id 拒绝
    assert.equal(svc.updateMember('p', 'owner', { personaOverride: 'not-exist-card' }).ok, false);
    assert.equal(svc.updateMember('p', 'owner', { personaOverride: 'room-card-a' }).ok, true);
    assert.equal(svc.listView('p').members[0].displayName, '房间卡甲');

    // 删除卡 A 自动清理引用（含群成员 override）
    assert.equal(ps.deleteUserCard('room-card-a').ok, true);
    assert.equal(svc.listView('p').members[0].personaOverride, null, '删卡后成员手动锁引用被清为 null');
    assert.equal(svc.listView('p').members[0].displayName, '房间卡乙', '引用清理后回落到席位绑定卡乙');
    svc.dispose();
  } finally { db.close(); }
});


test('项目 closeProject 完结后仍可群聊讨论与请求回应：项目状态不被重开、不产生 intent、跨项目席位仍拦截', async () => {
  const db = openIndex(':memory:');
  try {
    setupProject(db, 'p', ['owner']);
    setupProject(db, 'other', ['other-owner']);
    const closed = closeProject(db, { project_id: 'p', verdict: 'done' });
    assert.equal(closed.ok, true);

    const ps = createPersonaSettings(db);
    const fb = fakeBridge();
    const svc = newSvc(db, fb, { personaSettings: ps, modelForSeat: () => ({ provider: 'prov-ds', model: 'deepseek-v4' }) });

    const list = svc.listView('p');
    assert.equal(list.readOnly, false, '完结项目 listView readOnly=false');
    assert.equal(list.projectEnded, true, '完结项目 projectEnded=true');

    const posted = await svc.postMessage('p', { body: '项目结了我们复个盘：当时哪一步最险？', seat_ids: ['owner'], session_id: 'root-1' });
    assert.equal(posted.ok, true, posted.reason);
    await settleDispatch(svc, 'p');
    assert.equal(fb.calls.start.length, 1, '完结项目发言仍真实起子会话');
    const sid = fb.calls.start[0].childId;
    assert.match(fb.calls.start[0].text, /本项目已结项/, '简报提示成员项目已结项但可继续只读讨论');
    fb.emitEnd(sid, '最险的是联调那一步，先小步验证做对了。', 'completed', 8001);
    await settleDispatch(svc, 'p');
    assert.ok(svc.listView('p').items.some((i) => i.kind === 'seat' && i.body.includes('联调')), '完结项目成员回复自动落群');

    const rep = await svc.requestReply('p', { seq: posted.entry.seq, seat_id: 'owner', session_id: 'root-1' });
    assert.equal(rep.ok, true, `完结项目 requestReply 可用：${rep.reason ?? ''}`);
    await settleDispatch(svc, 'p');

    assert.equal(db.prepare("SELECT state FROM b_projects WHERE project_id='p'").get().state, 'done', '群聊发言绝不自动重开已完结项目');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n), 0, '完结项目群聊不产生任何工单 intent');

    // 跨项目席位即便在可聊模式下也依然拒绝
    const cross = await svc.postMessage('p', { body: '乱叫别项目席位', seat_ids: ['other-owner'], session_id: 'root-1' });
    assert.equal(cross.ok, false, '跨项目席位在完结项目里仍被拒');
    svc.dispose();
  } finally { db.close(); }
});
