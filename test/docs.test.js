import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { writeDoc, updateDoc, searchDocs, getDoc, docCount, listDocs, listDocRevisions } from '../src/docs.js';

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

test('updateDoc：按 id 修改（含改标题）保持 id/owner/scope，旧版正文进修订表，FTS 同步', () => {
  const db = openIndex(':memory:');
  try {
    const allSeer = { member: 'lead', lead: true, projects: ['gameX'] };
    const a = writeDoc(db, {
      title: '旧标题', body: '苹果香蕉配方', scope: 'project:gameX', sourceRef: 'doc-old.md', owner: 'lead', now: 10,
    });
    assert.equal(a.action, 'added');
    const updated = updateDoc(db, {
      id: a.id, title: '新标题', body: '齿轮螺丝规格', sourceRef: 'doc-new.md', editor: 'session-1', now: 20,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.id, a.id, '改标题也必须保持同一 id');
    assert.equal(updated.action, 'updated');
    const doc = getDoc(db, { id: a.id, viewer: allSeer });
    assert.equal(doc.title, '新标题');
    assert.equal(doc.body, '齿轮螺丝规格');
    assert.equal(doc.sourceRef, 'doc-new.md');
    assert.equal(doc.updatedAt, 20);
    assert.equal(searchDocs(db, { query: '齿轮螺丝规格', viewer: allSeer }).docs[0].id, a.id);
    assert.equal(searchDocs(db, { query: '苹果香蕉配方', viewer: allSeer }).docs.length, 0, '旧正文不得留在 FTS');
    const revs = listDocRevisions(db, { docId: a.id });
    assert.equal(revs.length, 1);
    assert.equal(revs[0].title, '旧标题');
    assert.equal(revs[0].replacedBy, 'session-1');
    const oldBody = db.prepare('SELECT body FROM b_doc_revisions WHERE doc_id = ?').get(a.id).body;
    assert.equal(oldBody, '苹果香蕉配方');
    const listed = listDocs(db);
    assert.equal(listed[0].id, a.id);
    assert.equal(listed[0].title, '新标题');
    assert.equal(updateDoc(db, { id: 'd_missing', body: 'x' }).ok, false);
    assert.throws(() => updateDoc(db, { id: a.id, body: '   ' }), /正文不能为空/);
  } finally { db.close(); }
});
