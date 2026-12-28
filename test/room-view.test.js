import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildRoomView, splitContentSegments } from '../src/room-view.js';

test('splitContentSegments：代码块单独成段、语言标记保留、未闭合围栏不吞正文', () => {
  const segs = splitContentSegments('先看这里：\n```js\nconst a = 1;\n```\n完了');
  assert.deepEqual(segs, [
    { type: 'text', text: '先看这里：\n', lang: '' },
    { type: 'code', text: 'const a = 1;', lang: 'js' },
    { type: 'text', text: '\n完了', lang: '' },
  ]);
  const unclosed = splitContentSegments('前\n```py\nprint(1)');
  assert.equal(unclosed.at(-1).type, 'text');
  assert.match(unclosed.at(-1).text, /```py/);
  assert.deepEqual(splitContentSegments('纯文本'), [{ type: 'text', text: '纯文本', lang: '' }]);
});

test('buildRoomView：用户/成员气泡、pass 灰字、事件胶囊、旧 discussion 兼容、旧 dispatch/receipt 不显示', () => {
  const entries = [
    { seq: 1, kind: 'message', seatId: null, authorName: '你', body: '先聊聊方案', inReplyToSeq: null, createdAt: 10, meta: null },
    { seq: 2, kind: 'message', seatId: 's-dev', authorName: '大肥鱼', body: '我支持 A', inReplyToSeq: 1, createdAt: 20,
      meta: { color: '#2F6FDB', avatarKind: 'fish', postLabel: '插件工程', modelLabel: 'deepseek-x', personaId: 'deepseek-fish' } },
    { seq: 3, kind: 'pass', seatId: 's-ui', authorName: '龙娘', body: null, createdAt: 30 },
    { seq: 4, kind: 'event', body: '已达接力上限，正在收口', createdAt: 40 },
    { seq: 5, kind: 'discussion', body: '旧 P9 的发言', createdAt: 50 },
    { seq: 6, kind: 'dispatch', body: '请求 s-dev 只读回复讨论 #1', seatId: 's-dev', createdAt: 60 },
    { seq: 7, kind: 'receipt', body: '旧工单回执', seatId: 's-dev', createdAt: 70 },
  ];
  const view = buildRoomView({ projectId: 'p1', entries, projectGoal: '默认公告来自目标' });
  assert.deepEqual(view.items.map((i) => i.kind), ['user', 'seat', 'pass', 'event', 'user']);
  assert.equal(view.items[0].authorName, '你');
  assert.equal(view.items[1].authorName, '大肥鱼');
  assert.equal(view.items[1].color, '#2F6FDB');
  assert.deepEqual(view.items[1].quote, { seq: 1, authorName: '你', excerpt: '先聊聊方案' });
  assert.equal(view.items[2].text, '龙娘 没有补充');
  assert.equal(view.items[3].text, '已达接力上限，正在收口');
  assert.equal(view.items[4].authorName, '你');
  assert.equal(view.lastSeq, 7);
  assert.equal(view.messageCount, 3);
  assert.equal(view.room.notice, '默认公告来自目标');
  assert.equal(view.room.hasCustomNotice, false);
});

test('buildRoomView：引用本地未加载的旧消息也有 seq 兜底；activeTurns 附在末尾且不改输入数组顺序', () => {
  const entries = [
    { seq: 9, kind: 'message', seatId: 's-a', body: '后一句', inReplyToSeq: 2, createdAt: 90 },
    { seq: 4, kind: 'message', seatId: null, body: '较早一句', inReplyToSeq: null, createdAt: 40 },
  ];
  const origOrder = entries.map((e) => e.seq);
  const view = buildRoomView({
    projectId: 'p1',
    entries,
    room: { adminSeatId: 's-a', notice: '  自定义公告  ', maxHops: 5 },
    activeTurns: [
      { seatId: 's-b', batchId: 'b1', startedAt: 200, displayName: '龙娘', color: '#C2782A', avatarKind: 'dragon', phaseText: '正在组织观点…' },
      { seatId: 's-a', batchId: 'b1', startedAt: 100, displayName: '大肥鱼', color: '#2F6FDB', avatarKind: 'fish' },
    ],
  });
  assert.deepEqual(entries.map((e) => e.seq), origOrder, '不修改调用方传入的 entries 顺序');
  assert.deepEqual(view.items.slice(0, 2).map((i) => i.seq), [4, 9]);
  assert.deepEqual(view.items[1].quote, { seq: 2, authorName: null, excerpt: '' });
  assert.deepEqual(view.items.slice(2).map((i) => i.seatId), ['s-a', 's-b']);
  assert.equal(view.items[2].kind, 'pending');
  assert.equal(view.items[2].phaseText, '正在组织语言…');
  assert.equal(view.room.notice, '自定义公告');
  assert.equal(view.room.hasCustomNotice, true);
  assert.equal(view.lastSeq, 9);
});
