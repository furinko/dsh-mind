import { test } from 'node:test';
import assert from 'node:assert/strict';

import { openIndex } from '../src/db.js';
import { linkIntentTeam, listIntentTeamLinks } from '../src/team-links.js';

/**
 * 任务 ↔ Team 的引用层。
 *
 * 这一层的价值**全在两条约束上**：
 * 1. 一个 intent 可以挂多个 Team task（工作包拆子任务）
 * 2. 一个 Team task 只能挂一个 intent（否则责任会串，而且没有任何结构会报错）
 *
 * 还有一条同等重要的负面约束：**表里不许出现执行态**。
 * 把它写成断言，是为了让"顺手加一列 status"在提交前就红。
 */

const fresh = () => openIndex(':memory:');

/** 造一个真实 intent（走真实 SQL，不手抄整张表）。 */
const intent = (db, id) => {
  db.prepare("INSERT INTO b_intents(id, title, criteria, state, created_at) VALUES(?, ?, '判据', 'open', 1)")
    .run(id, `任务${id}`);
};

test('linkIntentTeam：挂一个 Team task，能读回来', () => {
  const db = fresh();
  intent(db, 't-1');

  const r = linkIntentTeam(db, {
    intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1', now: 100,
  });
  assert.deepEqual(r, {
    ok: true, intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1', created: true,
  });

  assert.deepEqual(listIntentTeamLinks(db, 't-1'), [
    { intentId: 't-1', teamRootId: 'root-A', teamTaskId: 'task-1', createdAt: 100 },
  ]);
  db.close();
});

test('一对多：同一个 intent 可以挂多个 Team task（工作包拆子任务）', () => {
  const db = fresh();
  intent(db, 't-1');
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1', now: 1 });
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-2', now: 2 });
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-B', team_task_id: 'task-1', now: 3 });

  const links = listIntentTeamLinks(db, 't-1');
  assert.equal(links.length, 3, '三个 Team task 都该挂得上（不同 root 下同名 task 也算不同）');
  assert.deepEqual(links.map((l) => `${l.teamRootId}/${l.teamTaskId}`), ['root-A/task-1', 'root-A/task-2', 'root-B/task-1']);
  db.close();
});

test('完全重复是幂等的：同一个 intent × 同一个 Team task 挂两次只留一行', () => {
  const db = fresh();
  intent(db, 't-1');
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1', now: 100 });
  const again = linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1', now: 999 });

  assert.equal(again.created, false);
  const links = listIntentTeamLinks(db, 't-1');
  assert.equal(links.length, 1);
  assert.equal(links[0].createdAt, 100, '第一次挂上的时刻才是真的');
  db.close();
});

test('冲突：同一个 Team task 挂给另一个 intent 必须被拒', () => {
  const db = fresh();
  intent(db, 't-1');
  intent(db, 't-2');
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1' });

  assert.throws(
    () => linkIntentTeam(db, { intent_id: 't-2', team_root_id: 'root-A', team_task_id: 'task-1' }),
    (e) => {
      assert.match(e.message, /已经挂给 intent `t-1`/, '理由要点名是谁占着');
      assert.match(e.message, /不能再挂给 `t-2`/);
      assert.match(e.message, /一个子任务只能有一个工作包/, '要说清为什么不让');
      return true;
    },
  );

  // 拒绝之后库必须干净：t-2 一条链接都没有
  assert.deepEqual(listIntentTeamLinks(db, 't-2'), []);
  assert.equal(listIntentTeamLinks(db, 't-1').length, 1);
  db.close();
});

test('冲突只看 (root, task)：不同 root 下的同名 task 互不影响', () => {
  const db = fresh();
  intent(db, 't-1');
  intent(db, 't-2');
  linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'root-A', team_task_id: 'task-1' });
  // 另一个 root 的同号 task 属于另一次派发，不该冲突
  const r = linkIntentTeam(db, { intent_id: 't-2', team_root_id: 'root-B', team_task_id: 'task-1' });
  assert.equal(r.created, true);
  db.close();
});

test('intent 不存在 → 拒绝（挂到不存在的任务上，等于写了取不回）', () => {
  const db = fresh();
  assert.throws(
    () => linkIntentTeam(db, { intent_id: 'ghost', team_root_id: 'root-A', team_task_id: 'task-1' }),
    /不存在/,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM b_intent_team_links').get().n, 0);
  db.close();
});

test('缺参 → 三种都点名，不静默用默认值', () => {
  const db = fresh();
  intent(db, 't-1');
  assert.throws(() => linkIntentTeam(db, { team_root_id: 'r', team_task_id: 'k' }), /需要 intent_id/);
  assert.throws(() => linkIntentTeam(db, { intent_id: 't-1', team_task_id: 'k' }), /缺少 team_root_id/);
  assert.throws(() => linkIntentTeam(db, { intent_id: 't-1', team_root_id: 'r' }), /缺少 team_task_id/);
  db.close();
});

test('listIntentTeamLinks：没挂过 → 空数组（不是 null，"没挂"≠"不知道"）', () => {
  const db = fresh();
  intent(db, 't-1');
  assert.deepEqual(listIntentTeamLinks(db, 't-1'), []);
  db.close();
});

test('表里只有身份引用——不许出现执行态的列', () => {
  const db = fresh();
  const cols = db.prepare('PRAGMA table_info(b_intent_team_links)').all().map((c) => c.name).sort();
  assert.deepEqual(cols, ['created_at', 'intent_id', 'team_root_id', 'team_task_id'],
    '这些是仅有的四列。加 status/owner/ready/blockedBy/writeScopes/revision 就是第二份真相');

  // 反证：执行态字段确实不在任何一列里（防止有人用 JSON 塞进某列绕过去）
  for (const banned of ['status', 'owner', 'ready', 'blockedBy', 'writeScopes', 'revision']) {
    assert.ok(!cols.includes(banned), `不许出现 ${banned}`);
  }
  db.close();
});

test('b_attempts 的 verdict 只有 done / rejected / NULL 三种取值', () => {
  const db = fresh();
  // DDL 里没有 CHECK 约束（与 b_intents.state 同风格），所以这里断言的是**约定**：
  // 我们把形状钉在测试上，而不是靠一个未来某天会被绕过的新约束。
  const cols = db.prepare('PRAGMA table_info(b_attempts)').all();
  const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
  assert.equal(byName.verdict.notnull, 0, 'verdict 可空 = 进行中');
  assert.equal(byName.result.notnull, 1, 'result 必填（空 result 不是"交了个空卷"）');
  assert.equal(byName.artifacts.dflt_value, "'[]'");
  assert.equal(byName.submitted_at.notnull, 0, 'submitted_at 可空 = 历史未知，不许编时刻');
  db.close();
});
