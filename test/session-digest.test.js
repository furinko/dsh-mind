import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import { openIndex } from '../src/db.js';
import {
  decodeSessionFile, readSessionDigest, extractSessionDigest, composeCandidateDraft, splitZstdFrames,
} from '../src/session-digest.js';
import { proposeCandidate, prepareCandidate, listCandidates } from '../src/doc-candidates.js';
import { createTempDir } from './helpers/temp-dir.js';

const line = (obj) => JSON.stringify(obj);

test('旧候选回填同样跳过拒绝记录的请求、标题和答复', () => {
  const message = (type, text) => ({ type, data: { text } });
  const digest = extractSessionDigest([
    message('user/message', '这次不要联网、读写文件或写入记录，复盘内部方案。'),
    { type: 'session/title', data: { title: '内部讨论' } },
    message('assistant/message', '内部答复和复盘内容'),
    message('user/message', '新议题'),
    message('assistant/message', '新答复'),
  ]);
  assert.deepEqual(digest, { sessionTitle: '', userText: '新议题', assistantText: '新答复' });
});

test('会话摘要：历史与实时同样忽略宿主塞入的提示、转发和非正文块', () => {
  const d = extractSessionDigest([
    { type: 'user/message', data: { source: { kind: 'runtime-context' }, text: '非常长的无标签运行时上下文' } },
    { type: 'user/message', data: { text: '<system-reminder>很长的截断内容' } },
    { type: 'user/message', data: { source: { kind: 'agent-message' }, text: '代理转发的长内容' } },
    { type: 'user/message', data: { text: '原始\n\n请求<system-reminder>丢弃</system-reminder>' } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', text: '不该进入正文' }] } } },
    { type: 'assistant/message', data: { message: { text: '答复中解释 <system-reminder> 标签' } } },
  ]);
  assert.deepEqual(d, { sessionTitle: '', userText: '原始\n\n请求', assistantText: '答复中解释 <system-reminder> 标签' });
});

test('旧候选：预览和准备均去掉被截断的提醒，保留答复，原记录不改写', () => {
  const db = openIndex(':memory:');
  try {
    const draft = composeCandidateDraft({
      sessionId: 'old', userText: '<system-reminder>' + '内部提示'.repeat(1500) + '</system-reminder>',
      assistantText: '需要保留的方案\n正文举例 <system-reminder>示意</system-reminder>',
    });
    const row = proposeCandidate(db, { sessionId: 'old', title: draft.title, excerpt: draft.body });
    const before = db.prepare('SELECT * FROM b_doc_candidates').get();
    const [preview] = listCandidates(db);
    const prepared = prepareCandidate(db, { id: row.id });
    assert.equal(prepared.ok, true);
    assert.equal(preview.title, '需要保留的方案');
    assert.doesNotMatch(preview.excerpt, /内部提示/);
    assert.match(preview.excerpt, /需要保留的方案\n正文举例 <system-reminder>示意<\/system-reminder>/);
    assert.equal(prepared.title, preview.title);
    assert.equal(prepared.body, preview.excerpt);
    assert.deepEqual(db.prepare('SELECT * FROM b_doc_candidates').get(), before);
  } finally { db.close(); }
});

test('会话摘要：只取 text block，跳过 reasoning/tool-call；标题/最长请求/主要答复可用', () => {
  const events = [
    { type: 'session/title', data: { title: '方案定稿' } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '短请求' }] } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '请把这个方案的结论和验收标准整理成文档' }] } },
    { type: 'assistant/message', data: { message: { content: [
      { type: 'reasoning', text: '内部推理不应出现在草稿里' },
      { type: 'text', text: '这是给用户的正文答复' },
    ] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', text: '{"x":1}' }] } } },
  ];
  const d = extractSessionDigest(events);
  assert.equal(d.sessionTitle, '方案定稿');
  assert.match(d.userText, /验收标准/);
  assert.equal(d.assistantText, '这是给用户的正文答复');
  const draft = composeCandidateDraft({ sessionId: 'sess-1', ...d });
  assert.equal(draft.title, '方案定稿');
  assert.equal(draft.sourceRef, 'session:sess-1');
  assert.match(draft.body, /## 相关请求/);
  assert.match(draft.body, /这是给用户的正文答复/);
  assert.doesNotMatch(draft.body, /内部推理/);
});

test('候选准备：老候选无 title/excerpt 时从会话 jsonl 提取并回填；新候选直接用已存摘要', () => {
  const home = createTempDir('mind-session-digest-');
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const db = openIndex(':memory:');
  try {
    const dir = join(home, 'sessions', '--workspace--', 'sess-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl'), [
      line({ type: 'session', version: 4, id: 'sess-1' }),
      line({ type: 'session/title', data: { title: '会话标题' } }),
      line({ type: 'user/message', data: { content: [{ type: 'text', text: '请整理一份方案' }] } }),
      line({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'skip' }, { type: 'text', text: '这里是主要答复正文' }] } } }),
    ].join('\n'), 'utf8');
    const c = proposeCandidate(db, { sessionId: 'sess-1', reason: '像定稿', now: 10 });
    assert.equal(c.ok, true);
    assert.equal(listCandidates(db)[0].title, null, '老候选还没有摘要');
    const prepared = prepareCandidate(db, { id: c.id });
    assert.equal(prepared.ok, true, prepared.reason);
    assert.equal(prepared.hydrated, true);
    assert.equal(prepared.title, '会话标题');
    assert.equal(prepared.sourceRef, 'session:sess-1');
    assert.match(prepared.body, /这里是主要答复正文/);
    assert.doesNotMatch(prepared.body, /skip/);
    const row = db.prepare('SELECT title, excerpt FROM b_doc_candidates WHERE id = ?').get(c.id);
    assert.equal(row.title, '会话标题');
    assert.match(row.excerpt, /主要答复正文/);
    const again = prepareCandidate(db, { id: c.id });
    assert.equal(again.ok, true);
    assert.equal(again.hydrated, false);
    const listed = listCandidates(db)[0];
    assert.equal(listed.title, '会话标题');
    assert.match(listed.excerpt, /主要答复正文/);

    const fresh = proposeCandidate(db, {
      sessionId: 'missing-session', reason: '新候选',
      title: '新候选标题', excerpt: '新候选正文', now: 20,
    });
    const p2 = prepareCandidate(db, { id: fresh.id });
    assert.equal(p2.ok, true);
    assert.equal(p2.title, '新候选标题');
    assert.equal(p2.body, '新候选正文');
    assert.equal(prepareCandidate(db, { id: 'dc_missing' }).ok, false);

    const orphan = proposeCandidate(db, { sessionId: 'no-such-session', reason: '找不到会话', now: 30 });
    const p3 = prepareCandidate(db, { id: orphan.id });
    assert.equal(p3.ok, false);
    assert.match(p3.reason, /找不到会话/);
  } finally {
    db.close();
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
  }
});

test('zstd 多 frame session 文件：逐帧解压并取到后面的正文（修复只读第一帧 session 头）', () => {
  const home = createTempDir('mind-session-zstd-');
  const dir = join(home, 'sessions', '--workspace--', 'sess-zstd');
  mkdirSync(dir, { recursive: true });
  const lines = [
    line({ type: 'session', version: 4, id: 'sess-zstd' }),
    line({ type: 'user/message', data: { content: [{ type: 'text', text: 'zstd 会话请求' }] } }),
    line({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'zstd 会话正文答复' }] } } }),
  ];
  const frames = lines.map((l) => zstdCompressSync(Buffer.from(`${l}\n`, 'utf8')));
  const combined = Buffer.concat(frames);
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), combined);
  assert.equal(splitZstdFrames(combined).length, frames.length);
  const d = readSessionDigest('sess-zstd', { home });
  assert.equal(d.found, true, d.reason);
  assert.equal(d.userText, 'zstd 会话请求');
  assert.equal(d.assistantText, 'zstd 会话正文答复');
});

test('压缩帧可切在中文字符中间，跨帧的只读请求仍能阻止回填', () => {
  const root = createTempDir('mind-digest-split-');
  const dir = join(root, 'session');
  mkdirSync(dir);
  const file = join(dir, 'session.v4.jsonl.zstd');
  const raw = Buffer.from([
    line({ type: 'user/message', data: { text: '保留这段' } }),
    line({ type: 'assistant/message', data: { text: '公开' } }),
    line({ type: 'user/message', data: { text: '请勿写入记忆' } }),
    line({ type: 'assistant/message', data: { text: '这段不能进入旧候选' } }),
    line({ type: 'session/title', data: { title: '不应保存的标题' } }),
  ].join('\n'));
  const cut = raw.indexOf('记忆') + 1;
  writeFileSync(file, Buffer.concat([zstdCompressSync(raw.subarray(0, cut)), zstdCompressSync(raw.subarray(cut))]));
  assert.deepEqual(readSessionDigest('session', { root }), {
    found: true, sessionTitle: '', userText: '保留这段', assistantText: '公开',
  });
  assert.equal(decodeSessionFile(file), raw.toString());
});

test('坏帧可能包含拒绝留存的指令，只读取此前可靠的内容', () => {
  const file = join(createTempDir('mind-digest-damaged-'), 'session.jsonl.zstd');
  const before = line({ type: 'user/message', data: { text: '可留存' } }) + '\n';
  const bad = zstdCompressSync(line({ type: 'user/message', data: { text: '只读' } }) + '\n', {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  bad[bad.length - 1] ^= 1;
  const after = line({ type: 'assistant/message', data: { text: '无法确定可否留存' } });
  writeFileSync(file, Buffer.concat([zstdCompressSync(before), bad, zstdCompressSync(after)]));
  assert.equal(decodeSessionFile(file), before);
});

test('兼容逐帧独立事件，正文中的相邻花括号不构成事件边界', () => {
  const file = join(createTempDir('mind-digest-events-'), 'session.jsonl.zstd');
  const first = line({ type: 'user/message', data: { text: '示例 }{ 不是分隔符' } });
  const next = line({ type: 'assistant/message', data: { text: '已收到' } });
  const cut = first.indexOf('}{') + 1;
  const frames = [first.slice(0, cut), first.slice(cut), next].map(s => zstdCompressSync(s));
  writeFileSync(file, Buffer.concat(frames));
  assert.equal(decodeSessionFile(file), first + '\n' + next);
});
