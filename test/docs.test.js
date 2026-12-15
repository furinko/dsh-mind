import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { writeDoc, updateDoc, deleteDoc, searchDocs, getDoc, docCount, listDocs, listDocRevisions, getDocRevision, restoreDocRevision } from '../src/docs.js';
import { proposeCandidate, setCandidateStatus, listCandidates } from '../src/doc-candidates.js';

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

test('文档修订：可读取旧版正文并恢复为当前版（恢复前的内容继续入修订表）；候选可忽略/完成', () => {
  const db = openIndex(':memory:');
  try {
    const allSeer = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, { title: '第一版', body: '苹果香蕉正文', scope: 'org', now: 10 });
    updateDoc(db, { id: a.id, title: '第二版', body: '齿轮螺丝正文', editor: 's1', now: 20 });
    updateDoc(db, { id: a.id, title: '第三版', body: '云朵河流正文', editor: 's2', now: 30 });
    const revs = listDocRevisions(db, { docId: a.id });
    assert.equal(revs.length, 2);
    const old = revs.find((r) => r.title === '第一版');
    const full = getDocRevision(db, { docId: a.id, revisionId: old.id });
    assert.equal(full.body, '苹果香蕉正文');
    const restored = restoreDocRevision(db, { docId: a.id, revisionId: old.id, editor: 's3', now: 40 });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredFrom, old.id);
    assert.equal(getDoc(db, { id: a.id, viewer: allSeer }).title, '第一版');
    assert.equal(getDoc(db, { id: a.id, viewer: allSeer }).body, '苹果香蕉正文');
    assert.equal(listDocRevisions(db, { docId: a.id }).length, 3, '恢复前的内容也要留下修订');
    assert.equal(getDocRevision(db, { docId: a.id, revisionId: 999999 }), null);

    const c = proposeCandidate(db, { sessionId: 'sess-1', reason: '像定稿', now: 50 });
    assert.equal(listCandidates(db).length, 1);
    assert.equal(setCandidateStatus(db, { id: c.id, status: 'dismissed' }).ok, true);
    assert.equal(listCandidates(db).length, 0);
    assert.equal(setCandidateStatus(db, { id: c.id, status: 'done' }).status, 'done');
    assert.equal(setCandidateStatus(db, { id: 'dc_missing', status: 'done' }).ok, false);
    assert.equal(setCandidateStatus(db, { id: c.id, status: 'bogus' }).ok, false);
  } finally { db.close(); }
});

test('deleteDoc：删除前把当前版本写入审计修订，文档不可查且 FTS 同步移除；重复删除拒绝', () => {
  const db = openIndex(':memory:');
  try {
    const allSeer = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, { title: '待删文档', body: '苹果香蕉待删正文', scope: 'org', now: 10 });
    updateDoc(db, { id: a.id, title: '待删文档二', body: '齿轮螺丝待删正文', editor: 's1', now: 20 });
    const deleted = deleteDoc(db, { id: a.id, editor: 's2', now: 30 });
    assert.equal(deleted.ok, true, deleted.reason);
    assert.equal(deleted.action, 'deleted');
    assert.equal(deleted.title, '待删文档二');
    assert.ok(deleted.backupRevisionId > 0);
    assert.equal(getDoc(db, { id: a.id, viewer: allSeer }), null);
    assert.equal(searchDocs(db, { query: '齿轮螺丝待删正文', viewer: allSeer }).docs.length, 0, '删除后 FTS 不得再命中');
    const backups = db.prepare('SELECT title, body, replaced_by FROM b_doc_revisions WHERE id = ?').get(deleted.backupRevisionId);
    assert.equal(backups.title, '待删文档二');
    assert.equal(backups.body, '齿轮螺丝待删正文');
    assert.equal(backups.replaced_by, 's2');
    assert.equal(docCount(db), 0);
    assert.equal(deleteDoc(db, { id: a.id }).ok, false);
    assert.equal(deleteDoc(db, { id: '' }).ok, false);
  } finally { db.close(); }
});
