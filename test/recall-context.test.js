import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { recallContext, createRecallMessage, userQuery, recallQuery, MIND_RECALL_SOURCE } from '../src/recall-context.js';

const viewer = { member: 'lead', projects: ['repos'] };
const add = (db, over = {}) => write(db, {
  kind: 'fact', title: '部署前必须跑一致性备份', body: '这段正文不应自动注入',
  sourceType: 'verified', evidence: '核对过', supports: [], ifWrong: '会缺少回退点',
  scope: 'project:repos', ...over,
});

test('当前输入生成候选标题上下文，不带正文', () => {
  const db = openIndex(':memory:');
  const item = add(db);
  assert.equal(item.ok, true);
  const out = recallContext(db, { query: '一致性备份', viewer });
  assert.match(out.text, /Mind 自动召回/);
  assert.match(out.text, /部署前必须跑一致性备份/);
  assert.match(out.text, new RegExp(item.id));
  assert.doesNotMatch(out.text, /这段正文不应自动注入/);
  db.close();
});

test('零命中且没有 pinned 时不注入无关分布', () => {
  const db = openIndex(':memory:');
  add(db);
  const out = recallContext(db, { query: '完全无关的主题', viewer });
  assert.equal(out.text, '');
  db.close();
});

test('零词面命中但用户钉住时仍给候选', () => {
  const db = openIndex(':memory:');
  add(db, { title: '用户钉住的部署红线', pinned: true });
  const out = recallContext(db, { query: '完全无关的主题', viewer });
  assert.match(out.text, /你钉住的/);
  assert.match(out.text, /用户钉住的部署红线/);
  db.close();
});

test('只认真实用户文本，跳过 mind 自己和其他来源', () => {
  const message = {
    content: [{ type: 'text', text: '查部署' }, { type: 'image', attachment: {} }],
    source: { kind: 'user' },
  };
  assert.equal(userQuery(message), '查部署');
  assert.equal(userQuery({ ...message, source: { kind: MIND_RECALL_SOURCE } }), '');
  assert.equal(userQuery({ ...message, source: { kind: 'working-directory' } }), '');
  assert.equal(userQuery({ ...message, content: [{ type: 'image', attachment: {} }] }), '');
});

test('低信息输入退为空查询，保留 pinned 而不制造词面噪声', () => {
  const message = (text) => ({ content: [{ type: 'text', text }], source: { kind: 'user' } });
  for (const text of ['好的', '继续吧', '继续继续', '重启好啦', '好的。继续吧', '好的。继续继续', '嗯，收到，谢谢']) {
    assert.equal(recallQuery(message(text)), '', `不应拿「${text}」做普通词面检索`);
  }
  assert.equal(recallQuery(message('好的，继续处理召回质量')), '继续处理召回质量');
  assert.equal(recallQuery(message('部署预检文档还在吗')), '部署预检文档还在吗');
});

test('宿主 system-reminder 不进入召回查询', () => {
  const db = openIndex(':memory:');
  const item = write(db, {
    kind: 'decision', title: '项目 owner 可审成员提交但不可自审', sourceType: 'user-stated',
    evidence: '非常对', ifWrong: '权限行为会不同', supports: [], scope: 'project:repos',
  });
  assert.equal(item.ok, true, item.reason);
  const message = {
    content: [{ type: 'text', text: '现在应该做什么\n<system-reminder>\n项目 owner 可审成员提交、P1c 已加载 v13、准备重载。\n</system-reminder>' }],
    source: { kind: 'user' },
  };
  assert.equal(userQuery(message), '现在应该做什么');
  assert.equal(recallContext(db, { query: userQuery(message), viewer }).text, '');
  db.close();
});

test('子代理宿主交付后缀不进入召回查询', () => {
  const db = openIndex(':memory:');
  const item = write(db, {
    kind: 'decision', title: '项目 owner 可审成员提交但不可自审', sourceType: 'user-stated',
    evidence: '非常对', ifWrong: '权限行为会不同', supports: [], scope: 'project:repos',
  });
  assert.equal(item.ok, true, item.reason);
  const suffix = 'Your final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, the completion notice omits your final answer; include the result and relevant evidence in that message.';
  const message = {
    content: [{ type: 'text', text: `现在应该做什么\n${suffix}` }],
    source: { kind: 'user' },
  };
  assert.equal(userQuery(message), '现在应该做什么');
  assert.equal(recallContext(db, { query: userQuery(message), viewer }).text, '');
  db.close();
});

test('召回消息是 lossless JSON，并带完整宿主消息身份', () => {
  const message = createRecallMessage('候选标题');
  assert.ok(message.id);
  assert.equal(message.role, 'user');
  assert.deepEqual(message.content, [{ type: 'text', text: '候选标题' }]);
  assert.deepEqual(message.source, { kind: 'dsh-mind', form: 'recall' });
  assert.deepEqual(JSON.parse(JSON.stringify(message)), message);
  assert.notEqual(createRecallMessage('下一条').id, message.id);
});
