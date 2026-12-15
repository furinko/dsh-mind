import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { openIndex } from '../src/db.js';
import {
  readSessionDigest, extractSessionDigest, composeCandidateDraft, splitZstdFrames,
} from '../src/session-digest.js';
import { proposeCandidate, prepareCandidate, listCandidates } from '../src/doc-candidates.js';

const line = (obj) => JSON.stringify(obj);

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
  const home = mkdtempSync(join(tmpdir(), 'mind-session-digest-'));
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
    rmSync(home, { recursive: true, force: true });
  }
});

test('zstd 多 frame session 文件：逐帧解压并取到后面的正文（修复只读第一帧 session 头）', () => {
  const home = mkdtempSync(join(tmpdir(), 'mind-session-zstd-'));
  try {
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
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
