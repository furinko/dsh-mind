import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { turnHeadlines, visibleUserText } from '../src/turn-context.js';

const base = (over = {}) => ({
  kind: 'decision', sourceType: 'verified', evidence: '评审',
  ifWrong: '会按错的口径做', supports: [], ...over,
});

test('标题层：有当前项目时只给本项目 + org 的标题', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: 'gameX 存档用 protobuf 格式', scope: 'project:gameX' }));
  write(db, base({ title: 'starport 存档用 JSON 格式', scope: 'project:starport' }));
  write(db, base({ title: '存档格式优先看包体大小', scope: 'org' }));

  const text = turnHeadlines(db, { query: '存档格式', projectHint: 'gameX' });
  assert.match(text, /gameX 存档用 protobuf/);
  assert.match(text, /存档格式优先看包体大小/);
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

test('标题层：没有查询词就不注入（不给按时间排列的标题）', () => {
  const db = openIndex(':memory:');
  write(db, base({ title: '随便一条', scope: 'org' }));
  assert.equal(turnHeadlines(db, { query: '', projectHint: 'gameX' }), '');
  db.close();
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
});
