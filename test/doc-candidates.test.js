import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { sessionBlock } from '../src/org.js';
import {
  createDocTracker, proposeCandidate, listCandidates, markSessionDocumented, textOfEvent,
} from '../src/doc-candidates.js';

const msg = (text, type = 'user/message') => ({
  type, data: { content: [{ type: 'text', text }] },
});

test('文本提取：只拼 text 块，非消息事件返回空串', () => {
  assert.equal(textOfEvent(msg('你好')), '你好');
  assert.equal(textOfEvent({ type: 'turn/end', data: {} }), '');
});

test('追踪器：关键词命中 ≥2 才提议', () => {
  const t = createDocTracker();
  t.note('s1', msg('这版方案定稿了'));
  assert.equal(t.shouldPropose('s1'), true);

  const t2 = createDocTracker();
  t2.note('s2', msg('随便聊聊'));
  assert.equal(t2.shouldPropose('s2'), false);
});

test('追踪器：长会话即使没有关键词也提议', () => {
  const t = createDocTracker();
  for (let i = 0; i < 5; i += 1) t.note('s3', msg('x'.repeat(800)));
  assert.equal(t.shouldPropose('s3'), true);
});

test('候选：同会话不重复写，写完文档自动收口', () => {
  const db = openIndex(':memory:');
  const a = proposeCandidate(db, { sessionId: 's1', reason: 'r' });
  const b = proposeCandidate(db, { sessionId: 's1', reason: 'r' });
  assert.equal(a.id, b.id, '同一会话只留一条 open');
  assert.equal(listCandidates(db).length, 1);

  assert.equal(markSessionDocumented(db, 's1'), 1);
  assert.equal(listCandidates(db).length, 0);
  db.close();
});

test('目录层：有候选时出现「待归档文档」，没有时不出现', () => {
  const db = openIndex(':memory:');
  const viewer = { isRoot: true, sessionId: 's9' };
  assert.doesNotMatch(sessionBlock(db, viewer), /待归档文档/);
  proposeCandidate(db, { sessionId: 's9', reason: 'r' });
  assert.match(sessionBlock(db, viewer), /待归档文档[\s\S]*1 篇候选/);
  assert.doesNotMatch(sessionBlock(db, { isRoot: true }), /待归档文档/);
  db.close();
});
