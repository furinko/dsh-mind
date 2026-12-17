import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, selectQueryTerms } from '../src/db.js';
import {
  writeDoc, updateDoc, deleteDoc, searchDocs, getDoc, docCount, docSearchText,
  listDocRevisions, getDocRevision, restoreDocRevision,
} from '../src/docs.js';
import { proposeCandidate, listCandidates } from '../src/doc-candidates.js';
import { executeBoardAction } from '../src/board-actions.js';

const ROOT = { agent: { session: { id: 's-root', header: {} } } };
const viewer = { member: 'lead', lead: true, projects: ['gameX'] };

function ftsHits(db, text) {
  const expr = selectQueryTerms(text, 8).join(' OR ');
  return Number(db.prepare('SELECT COUNT(*) AS n FROM b_docs_fts WHERE b_docs_fts MATCH ?').get(expr).n);
}

function legacyDuplicate(db, id, title, body, sourceRef) {
  db.prepare(`
    INSERT INTO b_docs (id, title, body, search_text, owner, scope_kind, scope_id, source_ref, created_at, updated_at)
    VALUES (?,?,?,?, 'lead', 'org', '', ?, 1, 1)
  `).run(id, title, body, docSearchText(title, body), sourceRef);
}

// ── D1：同名覆盖必须可追溯、保留来源 ──

test('D1 按标题覆盖：同一事务留修订，未传来源保留，显式清空才移除，FTS 同步', () => {
  const db = openIndex(':memory:');
  try {
    const first = writeDoc(db, {
      title: '交付方案', body: '第一版正文 苹果香蕉', scope: 'project:gameX', sourceRef: 'docs/v1.md', now: 100,
    });
    assert.equal(first.ok, true);
    assert.equal(first.action, 'added');

    const second = writeDoc(db, {
      title: '交付方案', body: '第二版正文 齿轮螺丝', scope: 'project:gameX', now: 200,
    });
    assert.equal(second.ok, true);
    assert.equal(second.action, 'updated');
    assert.equal(second.id, first.id);
    assert.equal(docCount(db), 1);

    const revs1 = listDocRevisions(db, { docId: first.id });
    assert.equal(revs1.length, 1, '按标题覆盖也必须留下 1 条旧版修订');
    const old = getDocRevision(db, { docId: first.id, revisionId: revs1[0].id });
    assert.equal(old.title, '交付方案');
    assert.equal(old.body, '第一版正文 苹果香蕉');
    assert.equal(old.sourceRef, 'docs/v1.md');
    assert.equal(old.replacedAt, 200);
    assert.equal(old.replacedBy, 'lead');

    const kept = getDoc(db, { id: first.id, viewer });
    assert.equal(kept.body, '第二版正文 齿轮螺丝');
    assert.equal(kept.sourceRef, 'docs/v1.md', '未传 sourceRef 时保留原来源');
    assert.equal(kept.updatedAt, 200);
    assert.equal(Number(db.prepare('SELECT created_at FROM b_docs WHERE id = ?').get(first.id).created_at), 100);
    assert.equal(searchDocs(db, { query: '齿轮螺丝', viewer }).docs[0].id, first.id);
    assert.equal(searchDocs(db, { query: '苹果香蕉', viewer }).docs.length, 0, '旧正文不得留在 FTS');
    assert.ok(ftsHits(db, '齿轮螺丝') > 0);
    assert.equal(ftsHits(db, '苹果香蕉'), 0);

    const third = writeDoc(db, {
      title: '交付方案', body: '第三版正文 云朵河流', scope: 'project:gameX', sourceRef: null, now: 300,
    });
    assert.equal(third.action, 'updated');
    assert.equal(getDoc(db, { id: first.id, viewer }).sourceRef, null, '显式 null 清空来源');
    const revs2 = listDocRevisions(db, { docId: first.id });
    assert.equal(revs2.length, 2);
    const secondRev = getDocRevision(db, { docId: first.id, revisionId: revs2[0].id });
    assert.equal(secondRev.body, '第二版正文 齿轮螺丝');
    assert.equal(secondRev.sourceRef, 'docs/v1.md');

    writeDoc(db, {
      title: '交付方案', body: '第四版正文 森林火焰', scope: 'project:gameX', sourceRef: 'docs/v4.md', editor: 's-9', now: 400,
    });
    const fifth = writeDoc(db, {
      title: '交付方案', body: '第五版正文 河流山川', scope: 'project:gameX', sourceRef: '   ', now: 500,
    });
    assert.equal(fifth.action, 'updated');
    assert.equal(getDoc(db, { id: first.id, viewer }).sourceRef, null, '显式空白也视为清空');
    const revs3 = listDocRevisions(db, { docId: first.id });
    assert.equal(revs3.length, 4);
    const fourthRev = getDocRevision(db, { docId: first.id, revisionId: revs3[0].id });
    assert.equal(fourthRev.body, '第四版正文 森林火焰');
    assert.equal(fourthRev.sourceRef, 'docs/v4.md');
    assert.equal(fourthRev.replacedBy, 'lead');
    const thirdRev = getDocRevision(db, { docId: first.id, revisionId: revs3[1].id });
    assert.equal(thirdRev.body, '第三版正文 云朵河流');
    assert.equal(thirdRev.replacedBy, 's-9', '第四版覆盖时记录的编辑者是 s-9');
    assert.equal(searchDocs(db, { query: '森林火焰', viewer }).docs.length, 0);
    assert.ok(searchDocs(db, { query: '河流山川', viewer }).docs.some((d) => d.id === first.id));
  } finally { db.close(); }
});

test('D1 看板新建同名明确拒绝并引导编辑：原文/来源/修订/候选都不动，按 id 编辑仍成功', () => {
  const db = openIndex(':memory:');
  try {
    const c = proposeCandidate(db, { sessionId: 'sess-1', reason: '定稿', title: '同名方案', now: 1 });
    assert.equal(c.ok, true);
    const first = executeBoardAction(db, {
      action: 'doc_save', title: '同名方案', body: '原文正文 苹果香蕉', scope: 'org', source_ref: 'original.md',
    }, ROOT);
    assert.equal(first.ok, true, first.reason);
    assert.equal(first.action, 'added');
    const before = getDoc(db, { id: first.id, viewer: { member: 'lead', lead: true, projects: [] } });
    assert.equal(before.body, '原文正文 苹果香蕉');

    const dup = executeBoardAction(db, {
      action: 'doc_save', title: '同名方案', body: '偷偷替换 齿轮螺丝', scope: 'org', candidate_id: c.id,
    }, ROOT);
    assert.equal(dup.ok, false, '看板新建遇同 scope 同名必须拒绝');
    assert.equal(dup.action, 'conflict');
    assert.match(dup.reason, /同名|重名/);
    assert.ok(String(dup.reason).includes(first.id), '拒绝理由要给出已有文档 id，引导按 id 编辑');
    assert.match(dup.reason, /编辑/);
    assert.equal(docCount(db), 1);
    const after = getDoc(db, { id: first.id, viewer: { member: 'lead', lead: true, projects: [] } });
    assert.equal(after.body, '原文正文 苹果香蕉');
    assert.equal(after.sourceRef, 'original.md');
    assert.equal(listDocRevisions(db, { docId: first.id }).length, 0);
    assert.equal(searchDocs(db, { query: '偷偷替换', viewer: { member: 'lead', lead: true, projects: [] } }).docs.length, 0);
    assert.equal(listCandidates(db).length, 1, '被拒绝的保存不得把候选标成已完成');

    const edited = executeBoardAction(db, {
      action: 'doc_save', id: first.id, title: '同名方案', body: '修订正文 云朵河流', scope: 'org',
    }, ROOT);
    assert.equal(edited.ok, true, edited.reason);
    assert.equal(edited.action, 'updated');
    const revs = listDocRevisions(db, { docId: first.id });
    assert.equal(revs.length, 1);
    assert.equal(getDocRevision(db, { docId: first.id, revisionId: revs[0].id }).body, '原文正文 苹果香蕉');
    assert.equal(getDoc(db, { id: first.id, viewer: { member: 'lead', lead: true, projects: [] } }).sourceRef, 'original.md');

    const otherScope = executeBoardAction(db, {
      action: 'doc_save', title: '同名方案', body: '另一范围正文', scope: 'project:gameX',
    }, ROOT);
    assert.equal(otherScope.ok, true, otherScope.reason);
    assert.equal(otherScope.action, 'added');
    assert.notEqual(otherScope.id, first.id);
    assert.equal(docCount(db), 2);
  } finally { db.close(); }
});

test('D1 改名冲突拒绝：不同文档改成同 scope 同名不覆盖、不留半改修订，旧内容与 FTS 原样', () => {
  const db = openIndex(':memory:');
  try {
    const v = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, { title: '甲文档', body: '甲正文 苹果香蕉', scope: 'org', sourceRef: 'a.md', now: 10 });
    const b = writeDoc(db, { title: '乙文档', body: '乙正文 齿轮螺丝', scope: 'org', sourceRef: 'b.md', now: 20 });

    const conflict = updateDoc(db, { id: b.id, title: '甲文档', body: '乙想覆盖 云朵河流', editor: 's1', now: 30 });
    assert.equal(conflict.ok, false, '改名为同 scope 已有标题必须拒绝');
    assert.equal(conflict.action, 'conflict');
    assert.match(conflict.reason, /同名|重名|已有/);
    assert.equal(docCount(db), 2);
    const aStill = getDoc(db, { id: a.id, viewer: v });
    assert.equal(aStill.title, '甲文档');
    assert.equal(aStill.body, '甲正文 苹果香蕉');
    assert.equal(aStill.sourceRef, 'a.md');
    assert.equal(aStill.updatedAt, 10);
    const bStill = getDoc(db, { id: b.id, viewer: v });
    assert.equal(bStill.title, '乙文档');
    assert.equal(bStill.body, '乙正文 齿轮螺丝');
    assert.equal(bStill.sourceRef, 'b.md');
    assert.equal(bStill.updatedAt, 20);
    assert.equal(listDocRevisions(db, { docId: a.id }).length, 0);
    assert.equal(listDocRevisions(db, { docId: b.id }).length, 0, '拒绝的改名不得追加修订');
    assert.equal(searchDocs(db, { query: '云朵河流', viewer: v }).docs.length, 0);
    assert.ok(searchDocs(db, { query: '苹果香蕉', viewer: v }).docs.some((d) => d.id === a.id));
    assert.ok(searchDocs(db, { query: '齿轮螺丝', viewer: v }).docs.some((d) => d.id === b.id));

    const bodyOnly = updateDoc(db, { id: b.id, body: '乙正文 第二版', editor: 's1', now: 40 });
    assert.equal(bodyOnly.ok, true, bodyOnly.reason);
    assert.equal(getDoc(db, { id: b.id, viewer: v }).title, '乙文档');
    assert.equal(listDocRevisions(db, { docId: b.id }).length, 1);
  } finally { db.close(); }
});

test('D1 恢复旧版本遇改名冲突不覆盖另一篇；无冲突恢复仍可用', () => {
  const db = openIndex(':memory:');
  try {
    const v = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, { title: '共享标题', body: 'A 第一版 苹果香蕉', scope: 'org', now: 10 });
    const renamed = updateDoc(db, { id: a.id, title: '独立标题', body: 'A 第二版 齿轮螺丝', editor: 's1', now: 20 });
    assert.equal(renamed.ok, true, renamed.reason);
    const b = writeDoc(db, { title: '共享标题', body: 'B 原文 云朵河流', scope: 'org', now: 30 });
    assert.equal(b.action, 'added');
    const revA = listDocRevisions(db, { docId: a.id })[0];
    assert.equal(revA.title, '共享标题');

    const blocked = restoreDocRevision(db, { docId: a.id, revisionId: revA.id, editor: 's2', now: 40 });
    assert.equal(blocked.ok, false, '恢复旧标题时不得与另一篇文档撞名');
    assert.equal(blocked.action, 'conflict');
    assert.equal(docCount(db), 2);
    const aStill = getDoc(db, { id: a.id, viewer: v });
    assert.equal(aStill.title, '独立标题');
    assert.equal(aStill.body, 'A 第二版 齿轮螺丝');
    assert.equal(listDocRevisions(db, { docId: a.id }).length, 1, '被拒绝的恢复不追加修订');
    const bStill = getDoc(db, { id: b.id, viewer: v });
    assert.equal(bStill.title, '共享标题');
    assert.equal(bStill.body, 'B 原文 云朵河流');
    assert.equal(searchDocs(db, { query: '苹果香蕉', viewer: v }).docs.length, 0);
    assert.ok(searchDocs(db, { query: '云朵河流', viewer: v }).docs.some((d) => d.id === b.id));

    updateDoc(db, { id: a.id, title: '独占标题', body: 'A 第二版修订', editor: 's2', now: 21 });
    const revs = listDocRevisions(db, { docId: a.id });
    const firstRev = revs.find((r) => r.title === '共享标题');
    const bDeleted = deleteDoc(db, { id: b.id, now: 35 });
    assert.equal(bDeleted.ok, true, bDeleted.reason);
    const restored = restoreDocRevision(db, { docId: a.id, revisionId: firstRev.id, editor: 's3', now: 41 });
    assert.equal(restored.ok, true, restored.reason);
    assert.equal(getDoc(db, { id: a.id, viewer: v }).title, '共享标题');
    assert.equal(getDoc(db, { id: a.id, viewer: v }).body, 'A 第一版 苹果香蕉');
  } finally { db.close(); }
});

test('D1 已有历史重名：不删重不迁移，按 id 读改仍可用，按标题歧义写入拒绝并列出现有项', () => {
  const db = openIndex(':memory:');
  try {
    legacyDuplicate(db, 'd_legacy_1', '历史重名', '甲旧稿正文 苹果香蕉', 'one.md');
    legacyDuplicate(db, 'd_legacy_2', '历史重名', '乙旧稿正文 齿轮螺丝', 'two.md');
    assert.equal(docCount(db), 2);
    const v = { member: 'lead', lead: true, projects: [] };
    assert.equal(getDoc(db, { id: 'd_legacy_1', viewer: v }).body, '甲旧稿正文 苹果香蕉');
    assert.equal(getDoc(db, { id: 'd_legacy_2', viewer: v }).body, '乙旧稿正文 齿轮螺丝');

    assert.throws(
      () => writeDoc(db, { title: '历史重名', body: '按标题新正文 云朵河流', scope: 'org', now: 50 }),
      (error) => {
        assert.equal(error.code, 'DOC_TITLE_CONFLICT');
        assert.match(error.message, /同名|重名/, '默认按标题写入沿用校验失败抛错，让工具/导入调用方停止');
        assert.ok(error.message.includes('d_legacy_1') && error.message.includes('d_legacy_2'));
        assert.deepEqual(error.existingIds, ['d_legacy_1', 'd_legacy_2']);
        return true;
      },
    );
    assert.equal(docCount(db), 2, '不自动删重');
    assert.equal(getDoc(db, { id: 'd_legacy_1', viewer: v }).body, '甲旧稿正文 苹果香蕉');
    assert.equal(getDoc(db, { id: 'd_legacy_2', viewer: v }).body, '乙旧稿正文 齿轮螺丝');
    assert.equal(listDocRevisions(db, { docId: 'd_legacy_1' }).length, 0);
    assert.equal(listDocRevisions(db, { docId: 'd_legacy_2' }).length, 0);
    assert.equal(searchDocs(db, { query: '云朵河流', viewer: v }).docs.length, 0);
    assert.equal(ftsHits(db, '云朵河流'), 0, '抛错后 FTS 不得残留半写正文');

    const boardNew = executeBoardAction(db, { action: 'doc_save', title: '历史重名', body: '看板想新建', scope: 'org' }, ROOT);
    assert.equal(boardNew.ok, false);
    assert.equal(boardNew.action, 'conflict');
    assert.ok(String(boardNew.reason).includes('d_legacy_1') && String(boardNew.reason).includes('d_legacy_2'));
    assert.equal(docCount(db), 2);

    const bodyOnly = updateDoc(db, { id: 'd_legacy_1', body: '甲旧稿正文 第二版 森林', editor: 's1', now: 60 });
    assert.equal(bodyOnly.ok, true, '历史重名不妨碍按 id 编辑正文');
    assert.equal(getDoc(db, { id: 'd_legacy_1', viewer: v }).title, '历史重名');
    assert.equal(getDoc(db, { id: 'd_legacy_2', viewer: v }).body, '乙旧稿正文 齿轮螺丝');
    const rev = listDocRevisions(db, { docId: 'd_legacy_1' });
    assert.equal(rev.length, 1);
    assert.equal(getDocRevision(db, { docId: 'd_legacy_1', revisionId: rev[0].id }).body, '甲旧稿正文 苹果香蕉');
    assert.equal(ftsHits(db, '苹果香蕉'), 0);
    assert.ok(searchDocs(db, { query: '森林', viewer: v }).docs.some((d) => d.id === 'd_legacy_1'));
    assert.ok(searchDocs(db, { query: '齿轮螺丝', viewer: v }).docs.some((d) => d.id === 'd_legacy_2'));

    const renameAway = updateDoc(db, { id: 'd_legacy_2', title: '乙独立标题', body: '乙旧稿正文 齿轮螺丝', editor: 's1', now: 70 });
    assert.equal(renameAway.ok, true, '重名存量可正常改为不冲突标题');
    assert.equal(getDoc(db, { id: 'd_legacy_2', viewer: v }).title, '乙独立标题');
    assert.equal(docCount(db), 2);
  } finally { db.close(); }
});

// ── D2：看板删除省略时间仍成功；失败全回滚 ──

test('D2 看板 doc_delete 不传时间也能删除：正文/FTS 消失，审计快照完整可读', () => {
  const db = openIndex(':memory:');
  try {
    const v = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, {
      title: '待删看板文档', body: '苹果香蕉待删看板正文 第二版', scope: 'org', sourceRef: 'delete-me.md', now: 10,
    });
    const before = Date.now();
    const deleted = executeBoardAction(db, { action: 'doc_delete', id: a.id }, ROOT);
    const after = Date.now();
    assert.equal(deleted.ok, true, deleted.reason);
    assert.equal(deleted.action, 'deleted');
    assert.equal(deleted.id, a.id);
    assert.ok(deleted.backupRevisionId > 0);
    assert.equal(getDoc(db, { id: a.id, viewer: v }), null);
    assert.equal(docCount(db), 0);
    assert.equal(searchDocs(db, { query: '苹果香蕉', viewer: v }).docs.length, 0);
    assert.equal(ftsHits(db, '苹果香蕉'), 0, '删除后 FTS 索引不得再命中');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_docs_fts').get().n), 0);

    const snap = db.prepare('SELECT * FROM b_doc_revisions WHERE id = ?').get(deleted.backupRevisionId);
    assert.equal(snap.doc_id, a.id);
    assert.equal(snap.title, '待删看板文档');
    assert.equal(snap.body, '苹果香蕉待删看板正文 第二版');
    assert.equal(snap.source_ref, 'delete-me.md');
    assert.equal(snap.replaced_by, 's-root');
    assert.ok(Number.isInteger(Number(snap.replaced_at)) && Number(snap.replaced_at) >= before && Number(snap.replaced_at) <= after);
    assert.equal(getDocRevision(db, { docId: a.id, revisionId: deleted.backupRevisionId }).body, '苹果香蕉待删看板正文 第二版');

    const again = executeBoardAction(db, { action: 'doc_delete', id: a.id }, ROOT);
    assert.equal(again.ok, false);
    assert.equal(docCount(db), 0);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_doc_revisions WHERE doc_id = ?').get(a.id).n), 1, '重复删除不得多写快照');
  } finally { db.close(); }
});

test('D2 deleteDoc 省略时间直接调用同样成功并记当前时间', () => {
  const db = openIndex(':memory:');
  try {
    const a = writeDoc(db, { title: '直接删除文档', body: '云朵河流待删正文', scope: 'org', now: 5 });
    const before = Date.now();
    const r = deleteDoc(db, { id: a.id });
    const after = Date.now();
    assert.equal(r.ok, true, r.reason);
    assert.equal(r.action, 'deleted');
    assert.equal(docCount(db), 0);
    assert.equal(ftsHits(db, '云朵河流'), 0);
    const snap = db.prepare('SELECT * FROM b_doc_revisions WHERE id = ?').get(r.backupRevisionId);
    assert.equal(snap.body, '云朵河流待删正文');
    assert.equal(snap.replaced_by, 'lead');
    assert.ok(Number(snap.replaced_at) >= before && Number(snap.replaced_at) <= after);
  } finally { db.close(); }
});

test('D2 删除中途失败全回滚：正文/FTS/无快照残留，解除故障后重试成功', () => {
  const db = openIndex(':memory:');
  try {
    const v = { member: 'lead', lead: true, projects: [] };
    const a = writeDoc(db, { title: '回滚验证文档', body: '苹果香蕉回滚验证正文', scope: 'org', sourceRef: 'rollback.md', now: 10 });
    db.exec("CREATE TRIGGER test_fail_doc_delete BEFORE DELETE ON b_docs BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END");
    const failed = executeBoardAction(db, { action: 'doc_delete', id: a.id }, ROOT);
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /injected delete failure/);
    const still = getDoc(db, { id: a.id, viewer: v });
    assert.equal(still.body, '苹果香蕉回滚验证正文');
    assert.equal(still.sourceRef, 'rollback.md');
    assert.equal(docCount(db), 1);
    assert.ok(ftsHits(db, '苹果香蕉') > 0, '回滚后 FTS 仍可检索');
    assert.ok(searchDocs(db, { query: '苹果香蕉', viewer: v }).docs.some((d) => d.id === a.id));
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_doc_revisions WHERE doc_id = ?').get(a.id).n), 0, '失败时审计快照必须回滚');

    db.exec('DROP TRIGGER test_fail_doc_delete');
    const retried = executeBoardAction(db, { action: 'doc_delete', id: a.id }, ROOT);
    assert.equal(retried.ok, true, retried.reason);
    assert.equal(docCount(db), 0);
    assert.equal(ftsHits(db, '苹果香蕉'), 0);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_doc_revisions WHERE doc_id = ?').get(a.id).n), 1);
  } finally { db.close(); }
});

// ── 事务边界：默认按标题写入抛错，外层事务兼容 ──

test('D1/D2 调用方已有事务：写、改、删都只建 SAVEPOINT，外层回滚全部撤销，外层提交才生效', () => {
  const db = openIndex(':memory:');
  const v = { member: 'lead', lead: true, projects: [] };
  try {
    const a = writeDoc(db, { title: '甲文档', body: '甲正文 苹果香蕉', scope: 'org', sourceRef: 'a.md', now: 10 });
    const b = writeDoc(db, { title: '乙文档', body: '乙正文 齿轮螺丝', scope: 'org', sourceRef: 'b.md', now: 20 });
    const c = writeDoc(db, { title: '丙文档', body: '丙正文 云朵河流', scope: 'org', sourceRef: 'c.md', now: 30 });

    db.exec('BEGIN IMMEDIATE');
    try {
      const updated = updateDoc(db, { id: a.id, body: '甲正文 修订版 森林火焰', editor: 's1', now: 40 });
      assert.equal(updated.ok, true, updated.reason);
      assert.equal(db.isTransaction, true, 'updateDoc 不得提交外层事务');
      assert.equal(getDoc(db, { id: a.id, viewer: v }).sourceRef, 'a.md');

      const overwritten = writeDoc(db, { title: '乙文档', body: '乙正文 第二版 琥珀星辰', scope: 'org', now: 50 });
      assert.equal(overwritten.ok, true, overwritten.reason);
      assert.equal(overwritten.action, 'updated');
      assert.equal(db.isTransaction, true, 'writeDoc 不得提交外层事务');

      const deleted = deleteDoc(db, { id: c.id, editor: 's1' });
      assert.equal(deleted.ok, true, deleted.reason);
      assert.equal(db.isTransaction, true, 'deleteDoc 不得提交外层事务');
      assert.equal(getDoc(db, { id: a.id, viewer: v }).body, '甲正文 修订版 森林火焰');
      assert.equal(getDoc(db, { id: c.id, viewer: v }), null);

      db.exec('ROLLBACK');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
      throw e;
    }
    assert.equal(db.isTransaction, false);
    assert.equal(getDoc(db, { id: a.id, viewer: v }).body, '甲正文 苹果香蕉');
    assert.equal(getDoc(db, { id: a.id, viewer: v }).sourceRef, 'a.md');
    assert.equal(getDoc(db, { id: b.id, viewer: v }).body, '乙正文 齿轮螺丝');
    assert.equal(getDoc(db, { id: c.id, viewer: v }).body, '丙正文 云朵河流');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_doc_revisions').get().n), 0, '外层回滚后不得留下修订/snapshot');
    assert.equal(ftsHits(db, '森林火焰'), 0);
    assert.equal(ftsHits(db, '琥珀星辰'), 0, '覆盖随外层回滚，新正文的 FTS 词不得残留');
    assert.ok(ftsHits(db, '云朵河流') > 0, '删除随外层回滚，FTS 仍可命中');

    db.exec('BEGIN IMMEDIATE');
    try {
      const updated = updateDoc(db, { id: a.id, body: '甲正文 第二版提交', editor: 's1', now: 60 });
      assert.equal(updated.ok, true, updated.reason);
      const deleted = deleteDoc(db, { id: c.id, now: 70 });
      assert.equal(deleted.ok, true, deleted.reason);
      assert.equal(db.isTransaction, true);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
      throw e;
    }
    assert.equal(getDoc(db, { id: a.id, viewer: v }).body, '甲正文 第二版提交');
    assert.equal(listDocRevisions(db, { docId: a.id }).length, 1);
    assert.equal(getDoc(db, { id: c.id, viewer: v }), null);
    assert.equal(ftsHits(db, '云朵河流'), 0);
  } finally { db.close(); }
});

test('D1 外层事务内默认 writeDoc 遇历史重名抛错：只回滚自身 SAVEPOINT，外层先前写入仍可提交', () => {
  const db = openIndex(':memory:');
  const v = { member: 'lead', lead: true, projects: [] };
  try {
    legacyDuplicate(db, 'd_legacy_1', '历史重名', '甲旧稿正文 苹果香蕉', 'one.md');
    legacyDuplicate(db, 'd_legacy_2', '历史重名', '乙旧稿正文 齿轮螺丝', 'two.md');
    let insideId;
    db.exec('BEGIN IMMEDIATE');
    try {
      const inside = writeDoc(db, { title: '外层新文档', body: '外层正文 星星月亮', scope: 'org', now: 10 });
      insideId = inside.id;
      assert.equal(inside.action, 'added');
      assert.equal(db.isTransaction, true);
      assert.throws(
        () => writeDoc(db, { title: '历史重名', body: '不该落库正文 星球大战', scope: 'org', now: 20 }),
        /同名|重名/,
      );
      assert.equal(db.isTransaction, true, '冲突抛错后外层事务必须仍处于活动状态');
      assert.equal(docCount(db), 3, '先前写入与两篇历史文档都在');
      assert.equal(listDocRevisions(db, { docId: 'd_legacy_1' }).length, 0);
      assert.equal(listDocRevisions(db, { docId: 'd_legacy_2' }).length, 0);
      assert.equal(ftsHits(db, '星球大战'), 0);
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始异常 */ }
      throw e;
    }
    assert.equal(getDoc(db, { id: insideId, viewer: v }).body, '外层正文 星星月亮');
    assert.equal(getDoc(db, { id: 'd_legacy_1', viewer: v }).body, '甲旧稿正文 苹果香蕉');
    assert.equal(getDoc(db, { id: 'd_legacy_2', viewer: v }).body, '乙旧稿正文 齿轮螺丝');
    assert.equal(docCount(db), 3);
  } finally { db.close(); }
});

test('D1 生产入口 document 按标题写入遇历史重名返回失败：候选保持 open，不误记成功，原文/修订不动', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { apply } = await import('../src/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'mind-docs-tool-'));
  const dbPath = join(dir, 'idx.db');
  const envKeys = ['MIND_INDEX_DB', 'MIND_POSTS_DIR', 'DSH_HOME', 'MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY'];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const effects = [];
  try {
    const seed = openIndex(dbPath);
    let candidate;
    try {
      legacyDuplicate(seed, 'd_legacy_1', '历史重名', '甲旧稿正文 苹果香蕉', 'one.md');
      legacyDuplicate(seed, 'd_legacy_2', '历史重名', '乙旧稿正文 齿轮螺丝', 'two.md');
      candidate = proposeCandidate(seed, { sessionId: 's-doc-tool', reason: '定稿', now: 1 });
      assert.equal(candidate.ok, true);
    } finally { seed.close(); }

    process.env.MIND_INDEX_DB = dbPath;
    process.env.MIND_POSTS_DIR = join(dir, 'posts-missing');
    process.env.DSH_HOME = join(dir, 'home-missing');
    for (const k of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[k];
    const tools = new Map();
    const services = { systemPrompt: { section() { return () => {}; } } };
    const ctx = {
      profileDir: dir,
      get(name) { return services[name]; },
      tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
      on() { return () => {}; },
      effect(fn) { effects.push(fn()); return fn; },
      logger: { info() {}, warn() {}, error() {} },
    };
    apply(ctx);
    const tool = tools.get('document');
    assert.ok(tool, '应注册 document 工具');
    const args2 = { agent: { session: { id: 's-doc-tool', header: {} } } };
    const result = await tool.execute({
      op: 'write', title: '历史重名', body: '工具想按标题覆盖 云朵河流', scope: 'org', source_ref: 'tool.md',
    }, args2);
    assert.equal(result.ok, false, 'document write 遇历史同名必须返回失败而不是成功/updated');
    assert.match(String(result.reason), /同名|重名/);
    assert.ok(String(result.reason).includes('d_legacy_1') && String(result.reason).includes('d_legacy_2'));

    const side = new DatabaseSync(dbPath);
    try {
      const cand = side.prepare('SELECT status FROM b_doc_candidates WHERE id = ?').get(candidate.id);
      assert.equal(cand.status, 'open', 'writeDoc 抛错后候选不得被误收口为 done');
      const rows = side.prepare('SELECT id, title, body, source_ref FROM b_docs ORDER BY id').all();
      assert.deepEqual(rows.map((r) => [r.id, r.title, r.body, r.source_ref]), [
        ['d_legacy_1', '历史重名', '甲旧稿正文 苹果香蕉', 'one.md'],
        ['d_legacy_2', '历史重名', '乙旧稿正文 齿轮螺丝', 'two.md'],
      ]);
      assert.equal(Number(side.prepare('SELECT COUNT(*) AS n FROM b_doc_revisions').get().n), 0);
    } finally { side.close(); }
  } finally {
    for (const dispose of effects) {
      try { await dispose?.(); } catch { /* 其他 effect 清理 */ }
    }
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k];
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 占用中 */ }
  }
});
