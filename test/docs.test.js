import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { writeDoc, searchDocs, getDoc, docCount } from '../src/docs.js';

const viewer = { member: 'lead', projects: ['gameX'], lead: false };

test('文档：写入后能按关键词搜到', () => {
  const db = openIndex(':memory:');
  writeDoc(db, {
    title: 'gameX 物理方案', scope: 'project:gameX',
    body: '刚体与 CCD 自研，不使用 PhysX，打包体积是主因。',
  });
  const r = searchDocs(db, { query: '物理方案', viewer });
  assert.equal(r.docs.length, 1);
  assert.equal(r.docs[0].title, 'gameX 物理方案');
  db.close();
});

test('文档：同 scope 同名是覆盖，不堆副本', () => {
  const db = openIndex(':memory:');
  writeDoc(db, { title: '存档方案', body: 'v1 用 JSON', scope: 'project:gameX' });
  const second = writeDoc(db, { title: '存档方案', body: 'v2 改 protobuf', scope: 'project:gameX' });
  assert.equal(second.action, 'updated');
  assert.equal(docCount(db), 1);
  const doc = getDoc(db, { id: second.id, viewer });
  assert.match(doc.body, /protobuf/);
  db.close();
});

test('文档：不同 scope 同名是两篇', () => {
  const db = openIndex(':memory:');
  writeDoc(db, { title: '开发规范', body: 'A', scope: 'project:gameX' });
  writeDoc(db, { title: '开发规范', body: 'B', scope: 'project:dsh-mind' });
  assert.equal(docCount(db), 2);
  db.close();
});

test('文档：越界 scope 读不到（与记忆同一套可见性）', () => {
  const db = openIndex(':memory:');
  const other = writeDoc(db, { title: '别的项目文档', body: 'x', scope: 'project:other' });
  assert.equal(getDoc(db, { id: other.id, viewer }), null);
  assert.equal(getDoc(db, { id: 'd_nope', viewer }), null);
  db.close();
});

test('文档：空查询按最近列出，且只列可见范围', () => {
  const db = openIndex(':memory:');
  writeDoc(db, { title: '本项目文档', body: 'x', scope: 'project:gameX' });
  writeDoc(db, { title: '别的项目文档', body: 'x', scope: 'project:other' });
  const r = searchDocs(db, { query: '', viewer });
  assert.deepEqual(r.docs.map((d) => d.title), ['本项目文档']);
  db.close();
});

test('文档：缺标题/正文要响亮报错', () => {
  const db = openIndex(':memory:');
  assert.throws(() => writeDoc(db, { title: '', body: 'x' }), /标题/);
  assert.throws(() => writeDoc(db, { title: 'x', body: '  ' }), /正文/);
  db.close();
});
