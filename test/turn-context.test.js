import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { turnHeadlines, visibleUserText } from '../src/turn-context.js';
import { sessionBlock } from '../src/org.js';

const base = (over = {}) => ({
  kind: 'decision', sourceType: 'verified', evidence: '评审',
  ifWrong: '会按错的口径做', supports: [], ...over,
});

test('标题层：有当前项目时只给本项目 + org 的标题', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: 'gameX 存档用 protobuf 格式', scope: 'project:gameX' }));
  write(db, base({ title: 'starport 存档用 JSON 格式', scope: 'project:starport' }));
  write(db, base({ title: '存档格式优先看包体大小', scope: 'org' }));
  assert.ok(write(db, base({ title: '已在目录显示的无关约定', scope: 'org', pinned: true })).ok);

  const text = turnHeadlines(db, { query: '存档格式', projectHint: 'gameX' });
  assert.match(text, /gameX 存档用 protobuf/);
  assert.match(text, /存档格式优先看包体大小/);
  assert.doesNotMatch(text, /无关约定/, '自动标题不重复插入无关钉住项');
  assert.doesNotMatch(text, /starport 存档用 JSON/, '别的项目的标题不该进来');
  db.close();
});

test('标题层：没有项目线索的根会话才拿全视角', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: 'gameX 存档用 protobuf 格式', scope: 'project:gameX' }));
  write(db, base({ title: 'starport 存档用 JSON 格式', scope: 'project:starport' }));

  const lead = turnHeadlines(db, { query: '存档格式', isRoot: true });
  assert.match(lead, /gameX 存档用 protobuf/);
  assert.match(lead, /starport 存档用 JSON/);

  const member = turnHeadlines(db, { query: '存档格式', isRoot: false });
  assert.equal(member, '', '非根且无项目线索的会话不给跨项目标题');
  db.close();
});

test('共享工作区优先使用已绑定项目，标题与偏好一致且不借用 Lead 私有记忆', (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  db.prepare(`INSERT INTO b_seats
    (seat_id, post_id, project_id, roles, state, session_id, created_at, updated_at)
    VALUES ('artist', 'art', 'gameX', '[]', 'active', 'child', 1, 1)`).run();
  write(db, base({ title: '光栅缓存按帧清空', scope: 'project:gameX' }));
  write(db, base({ title: '光栅缓存个人笔记', scope: 'seat:lead' }));
  write(db, base({ title: '光栅缓存另组实现', scope: 'project:shared' }));
  write(db, base({ title: '使用逐帧回放', kind: 'preference', scope: 'project:gameX' }));
  write(db, base({ title: '另组偏好', kind: 'preference', scope: 'project:shared' }));
  const options = { sessionId: 'child', projectHint: 'shared', query: '光栅缓存' };
  const bound = sessionBlock(db, options);
  assert.match(bound, /使用逐帧回放/);
  assert.match(bound, /可能相关[\s\S]*光栅缓存按帧清空/);
  assert.doesNotMatch(bound, /另组|个人笔记/);
  const other = sessionBlock(db, { ...options, sessionId: 'unbound' });
  assert.match(other, /另组实现/);
  assert.doesNotMatch(other, /使用逐帧回放|按帧清空|个人笔记/);
});

test('标题层：没有查询词就不注入（不给按时间排列的标题）', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '随便一条', scope: 'org' }));
  assert.equal(turnHeadlines(db, { query: '', projectHint: 'gameX' }), '');
  db.close();
});

test('多段消息保留主题与末尾问题，格式要求和长粘贴不稀释独立段落', (t) => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  assert.ok(write(db, base({ title: '光栅缓存按帧清空', scope: 'org' })).ok);
  assert.ok(write(db, base({ title: '项目状态不可编辑', scope: 'org' })).ok);
  for (const text of ['光栅缓存\n\n请用中文分点说明原因', '甲'.repeat(500) + '\n\n光栅缓存']) {
    const query = visibleUserText(text);
    assert.ok(query.length <= 300);
    assert.match(turnHeadlines(db, { query, isRoot: true }), /光栅缓存按帧清空/);
  }
  const query = visibleUserText('项目状态\n\n这是一段普通说明文字\n\n光栅缓存');
  const titles = turnHeadlines(db, { query, isRoot: true });
  assert.match(titles, /项目状态不可编辑/);
  assert.match(titles, /光栅缓存按帧清空/);
  const both = turnHeadlines(db, { query: visibleUserText('光栅缓存按帧清空\n\n项目状态'), isRoot: true });
  assert.match(both, /项目状态不可编辑/, '前文足以命中时也要保留末段问题');
  assert.equal(both.split('\n').filter(line => line.includes('光栅缓存按帧清空')).length, 1);
});

test('标题层：太短的查询不注入（"好"/"可以"没有判别力）', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '随便一条', scope: 'org' }));
  assert.equal(turnHeadlines(db, { query: '好', projectHint: 'gameX' }), '');
  assert.equal(turnHeadlines(db, { query: '可以', projectHint: 'gameX' }), '');
  db.close();
});

test('标题层：零命中不注入"记忆分布"（那是主动浏览时才看的）', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '存档用 protobuf', scope: 'project:gameX' }));
  const text = turnHeadlines(db, { query: '完全不相干的查询词', projectHint: 'gameX' });
  assert.equal(text, '');
  db.close();
});

test('可见文本：剥掉 system-reminder 与注入段，只留人说的话', () => {
  const raw = '重启好了 <system-reminder>DSH file policy ... </system-reminder>';
  assert.equal(visibleUserText(raw), '重启好了');
  assert.equal(visibleUserText('The following replaces the earlier instructions.\n\n好'), '好');
  assert.equal(visibleUserText('<system-reminder>x</system-reminder>'), '');
  assert.equal(visibleUserText('光栅缓存\n\n## 记忆存量\n项目 A\n\n请简答。'), '光栅缓存\n请简答。');
  assert.equal(visibleUserText('甲'.repeat(500)).length, 300);
  assert.equal(visibleUserText('代码片段\n\n```\n' + '光栅缓存'.repeat(100) + '\n```\n\n检查格式'), '代码片段\n检查格式');
});
