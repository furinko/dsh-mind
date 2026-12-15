import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex } from '../src/db.js';
import { openIntent } from '../src/intents.js';
import { executeBoardAction } from '../src/board-actions.js';

const ROOT = { agent: { session: { id: 's-root', header: {} } } };
const CHILD = { agent: { session: { id: 's-child', header: { origin: 'subagent' } } } };

function submittedTask(db, title = '看板验收任务') {
  const opened = openIntent(db, { callerIsLead: true, title, criteria: '通过验收', now: 1 });
  assert.equal(opened.ok, true, opened.reason);
  db.prepare("UPDATE b_intents SET state = 'submitted' WHERE id = ?").run(opened.id);
  db.prepare("INSERT INTO b_attempts(intent_id, attempt, result, submit_auth) VALUES(?, 1, '交卷说明', 'token')").run(opened.id);
  return opened.id;
}

test('看板动作：根会话 Lead 可以通过与打回；打回必须带修改要求，状态机写回 b_attempts', () => {
  const db = openIndex(':memory:');
  try {
    const a = submittedTask(db, '可通过的任务');
    const done = executeBoardAction(db, { action: 'close', id: a, verdict: 'done', note: '验收通过' }, ROOT);
    assert.equal(done.ok, true, done.reason);
    assert.equal(done.state, 'done');
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'done');
    const attemptDone = db.prepare('SELECT verdict, decided_by_role FROM b_attempts WHERE intent_id = ? AND attempt = 1').get(a);
    assert.deepEqual({ ...attemptDone }, { verdict: 'done', decided_by_role: 'lead' });

    const b = submittedTask(db, '要打回的任务');
    const noNote = executeBoardAction(db, { action: 'close', id: b, verdict: 'rejected', note: '   ' }, ROOT);
    assert.equal(noNote.ok, false);
    assert.match(noNote.reason, /rejected 必须给非空 note/);
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(b).state, 'submitted', '空理由不得改状态');

    const rejected = executeBoardAction(db, { action: 'close', id: b, verdict: 'rejected', note: '补一版回归测试' }, ROOT);
    assert.equal(rejected.ok, true, rejected.reason);
    assert.equal(rejected.state, 'rejected');
    const attemptRejected = db.prepare('SELECT verdict, note FROM b_attempts WHERE intent_id = ? AND attempt = 1').get(b);
    assert.deepEqual({ ...attemptRejected }, { verdict: 'rejected', note: '补一版回归测试' });

    const reopened = executeBoardAction(db, { action: 'reopen', id: b }, ROOT);
    assert.equal(reopened.ok, true, reopened.reason);
    assert.equal(reopened.state, 'open');
  } finally { db.close(); }
});

test('看板动作：身份只信宿主上下文——子代理与无身份调用一律被拒，不改任务', () => {
  const db = openIndex(':memory:');
  try {
    const a = submittedTask(db);
    for (const args2 of [CHILD, {}, { agent: { session: {} } }]) {
      const denied = executeBoardAction(db, { action: 'close', id: a, verdict: 'done' }, args2);
      assert.equal(denied.ok, false);
      assert.match(denied.reason, /授权失败/);
    }
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'submitted');
    const childReopen = executeBoardAction(db, { action: 'reopen', id: a }, CHILD);
    assert.equal(childReopen.ok, false);
    // 输入里自报 Lead 也不采信：身份只从 args2 取。
    const spoof = executeBoardAction(db, { action: 'close', id: a, verdict: 'done', callerIsLead: true, callerSessionId: 's-spoof' }, {});
    assert.equal(spoof.ok, false);
    assert.match(spoof.reason, /授权失败/);
  } finally { db.close(); }
});

test('看板动作：坏输入与非白名单 verdict 返回可读拒绝，不崩不写库', () => {
  const db = openIndex(':memory:');
  try {
    assert.equal(executeBoardAction(db, null, ROOT).ok, false);
    assert.equal(executeBoardAction(db, [], ROOT).ok, false);
    assert.match(executeBoardAction(db, { action: 'close', verdict: 'done' }, ROOT).reason, /缺少任务 id/);
    const a = submittedTask(db);
    for (const verdict of ['cancelled', 'open', '', 'DONE']) {
      const r = executeBoardAction(db, { action: 'close', id: a, verdict }, ROOT);
      assert.equal(r.ok, false);
      assert.match(r.reason, /只能验收通过/);
    }
    assert.match(executeBoardAction(db, { action: 'delete', id: a }, ROOT).reason, /未知看板动作/);
    assert.match(executeBoardAction(db, { action: 'close', id: 't-missing', verdict: 'done' }, ROOT).reason, /无此任务/);
    assert.equal(db.prepare('SELECT state FROM b_intents WHERE id = ?').get(a).state, 'submitted');
  } finally { db.close(); }
});

test('看板管理动作：子代理一律拒绝；根 Lead 可保存文档、技能草稿与装载/卸载岗位席位技能', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mind-board-manage-'));
  const postsDir = join(home, 'posts');
  const prevHome = process.env.DSH_HOME;
  const prevPosts = process.env.MIND_POSTS_DIR;
  process.env.DSH_HOME = home;
  process.env.MIND_POSTS_DIR = postsDir;
  const db = openIndex(':memory:');
  try {
    const denied = executeBoardAction(db, { action: 'doc_save', title: 'x', body: 'y' }, CHILD);
    assert.equal(denied.ok, false);
    assert.match(denied.reason, /只允许有宿主会话身份的根 Lead/);
    assert.equal(executeBoardAction(db, { action: 'skill_save', name: 'x', description: 'x', content: 'x' }, CHILD).ok, false);
    assert.equal(executeBoardAction(db, { action: 'post_skill_mount', post_id: 'p', name: 'x' }, CHILD).ok, false);
    assert.equal(executeBoardAction(db, { action: 'seat_skill_mount', seat_id: 's', name: 'x' }, CHILD).ok, false);

    const saved = executeBoardAction(db, { action: 'doc_save', title: '手改文档', body: '第一版正文', scope: 'org' }, ROOT);
    assert.equal(saved.ok, true, saved.reason);
    const got = executeBoardAction(db, { action: 'doc_get', id: saved.id }, ROOT);
    assert.equal(got.ok, true);
    assert.equal(got.doc.body, '第一版正文');
    const edited = executeBoardAction(db, { action: 'doc_save', id: saved.id, title: '手改文档', body: '第二版正文' }, ROOT);
    assert.equal(edited.ok, true, edited.reason);
    assert.equal(edited.action, 'updated');
    assert.equal(executeBoardAction(db, { action: 'doc_get', id: saved.id }, ROOT).doc.body, '第二版正文');
    assert.equal(executeBoardAction(db, { action: 'doc_get', id: saved.id }, ROOT).revisions.length, 1);

    const draft = executeBoardAction(db, { action: 'skill_save', name: 'manual-skill', description: '手动技能', content: '## 步骤\n1. 测试。' }, ROOT);
    assert.equal(draft.ok, true, draft.reason);
    const read = executeBoardAction(db, { action: 'skill_get', id: draft.id }, ROOT);
    assert.equal(read.ok, true);
    assert.match(read.content, /manual-skill/);
    const listed = executeBoardAction(db, { action: 'skill_list' }, ROOT);
    assert.ok(listed.drafts.some((d) => d.name === 'manual-skill'));
    const removed = executeBoardAction(db, { action: 'skill_delete', id: draft.id }, ROOT);
    assert.equal(removed.ok, true, removed.reason);

    const org = await import('../src/posts.js').then((m) => m.createPostCard(db, {
      post_id: 'eng', name: '工程师', identity: '我是工程师。', rules: ['- 先复现。'], skills: ['a-skill'],
    }, { dir: postsDir, skills: { get: async (n) => ({ name: n }) } }));
    assert.equal(org.ok, true, org.reason);
    const { openSeat } = await import('../src/org.js');
    openSeat(db, { seat_id: 's1', post_id: 'eng', project_id: 'p' });
    const env = { get: () => ({ get: async (n) => ({ name: n }) }) };
    const mounted = await executeBoardAction(db, { action: 'post_skill_mount', post_id: 'eng', name: 'b-skill' }, ROOT, env);
    assert.equal(mounted.ok, true, mounted.reason);
    assert.deepEqual(mounted.skills, ['a-skill', 'b-skill']);
    const seatMounted = await executeBoardAction(db, { action: 'seat_skill_mount', seat_id: 's1', name: 'c-skill' }, ROOT, env);
    assert.equal(seatMounted.ok, true, seatMounted.reason);
    assert.ok(seatMounted.effective.includes('c-skill'));
    const seatOff = await executeBoardAction(db, { action: 'seat_skill_unmount', seat_id: 's1', name: 'a-skill' }, ROOT, env);
    assert.equal(seatOff.ok, true, seatOff.reason);
    assert.ok(!seatOff.effective.includes('a-skill'));
  } finally {
    db.close();
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    if (prevPosts === undefined) delete process.env.MIND_POSTS_DIR; else process.env.MIND_POSTS_DIR = prevPosts;
    rmSync(home, { recursive: true, force: true });
  }
});
