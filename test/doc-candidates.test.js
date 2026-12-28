import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { sessionBlock } from '../src/org.js';
import { join } from 'node:path';
import { apply } from '../src/index.js';
import { createTempDir } from './helpers/temp-dir.js';
import {
  createDocTracker, proposeCandidate, listCandidates, markSessionDocumented, textOfEvent, docCandidateNotice,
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

test('候选提醒游标：首次只记基线不报存量，游标后新候选报一次后不再报', () => {
  const db = openIndex(':memory:');
  proposeCandidate(db, { sessionId: 's9', reason: 'r', now: 100 });
  const first = docCandidateNotice(db, 's9', null);
  assert.equal(first.text, '', '首次见到会话时不把已有 open 候选当新提醒');

  const baseB = docCandidateNotice(db, 's9b', null).cursor;
  proposeCandidate(db, { sessionId: 's9b', reason: 'r', now: baseB + 10 });
  const fresh = docCandidateNotice(db, 's9b', baseB);
  assert.match(fresh.text, /待归档文档[\s\S]*1 篇候选/);
  assert.match(sessionBlock(db, { isRoot: true, sessionId: 's9b', docCandidateNotice: fresh.text }), /1 篇候选/);
  assert.equal(docCandidateNotice(db, 's9b', fresh.cursor).text, '', '游标前进后同一候选不再报');
  assert.equal(sessionBlock(db, { isRoot: true, sessionId: 's9' }).includes('待归档文档'), false);
  assert.equal(sessionBlock(db, { isRoot: true }).includes('待归档文档'), false);
  db.close();
});

test('生产入口候选提醒：新候选每会话只报一次，存量与重载后已报候选不反复催', async () => {
  const dir = createTempDir('mind-doc-notice-');
  const dbFile = join(dir, 'mind.db');
  const previous = { db: process.env.MIND_INDEX_DB, posts: process.env.MIND_POSTS_DIR };
  process.env.MIND_POSTS_DIR = dir;
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];

  const start = () => {
    process.env.MIND_INDEX_DB = dbFile;
    const handlers = new Map();
    const sections = [];
    const effects = [];
    const ctx = {
      profileDir: '.',
      get(name) {
        if (name === 'systemPrompt') return { section(def) { sections.push(def); return () => {}; } };
        if (name === 'skills') return { get: async () => undefined };
        return undefined;
      },
      tools: { register() { return () => {}; } },
      on(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); },
      effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
      logger: { info() {}, warn() {} },
    };
    apply(ctx);
    return { handlers, sections, effects };
  };
  const stop = async (h) => {
    for (const dispose of [...h.effects].reverse()) {
      try { await dispose?.(); } catch { /* 清理 */ }
    }
  };
  const ctxFor = (id) => ({ agent: { session: { id, header: { id, origin: 'subagent' } } } });
  const proposeViaEvents = (h, id, seqBase) => {
    const session = ctxFor(id).agent.session;
    const emit = h.handlers.get('session/event');
    emit(session, { type: 'user/message', seq: seqBase, data: { content: [{ type: 'text', text: id + ' 方案定稿' }] } });
    emit(session, { type: 'turn/end', seq: seqBase + 1, data: {} });
  };

  try {
    const h1 = start();
    const catalog1 = (id) => h1.sections.find((s) => s.name === 'mind:catalog').text(ctxFor(id));

    proposeViaEvents(h1, 'backlog-session', 1);
    assert.equal(catalog1('backlog-session').includes('待归档文档'), false, '首次渲染目录层不催存量候选');

    assert.equal(catalog1('fresh-session').includes('待归档文档'), false);
    proposeViaEvents(h1, 'fresh-session', 10);
    assert.match(catalog1('fresh-session'), /待归档文档[\s\S]*1 篇候选/, '游标之后的新候选报一次');
    assert.equal(catalog1('fresh-session').includes('待归档文档'), false, '紧接着下一轮不再重复报');

    proposeViaEvents(h1, 'other-before-reload', 20);
    await stop(h1);

    const h2 = start();
    const catalog2 = (id) => h2.sections.find((s) => s.name === 'mind:catalog').text(ctxFor(id));
    assert.equal(catalog2('fresh-session').includes('待归档文档'), false, '插件重载后不重新催已报过的候选');
    assert.equal(catalog2('other-before-reload').includes('待归档文档'), false, '重载后也不把未渲染会话的存量翻出来催');
    await stop(h2);
  } finally {
    if (previous.db === undefined) delete process.env.MIND_INDEX_DB; else process.env.MIND_INDEX_DB = previous.db;
    if (previous.posts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = previous.posts;
  }
});
