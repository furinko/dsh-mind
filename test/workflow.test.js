import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  openIndex, SCHEMA_VERSION, REQUIRED_SCHEMA_OBJECTS,
} from '../src/db.js';
import { write } from '../src/memory.js';
import {
  WORKFLOW_ACTIONS, planGaps, listPlans, getPlan, createPlan, addSlice,
  assignSlice, escalateSlice, progressPlan, completeSlice, fallbackSlice,
  promotePlan, closePlan, workflowTool,
} from '../src/workflow.js';
import { createTempDir } from './helpers/temp-dir.js';

const ROOT = {
  agent: { session: { id: 'session-fixture-root-lead', header: {} } },
};
const CHILD = {
  agent: { session: { id: 'session-fixture-child', header: { origin: 'subagent' } } },
};

function memoryDb(t) {
  const db = openIndex(':memory:');
  t.after(() => { try { db.close(); } catch { /* 已关闭 */ } });
  return db;
}

function delegateSlice(over = {}) {
  return {
    title: '实现切片',
    route: 'delegate',
    deliverable: '可运行的补丁与说明',
    writeScope: 'src/a.js',
    acceptance: 'node --test 通过',
    requiredRole: 'dev',
    ...over,
  };
}

function selfSlice(over = {}) {
  return {
    title: 'Lead 自验',
    route: 'self',
    m0Reason: '单文件小改且无需独立评审，硬拆成本高于收益',
    ...over,
  };
}

function looseCheck(value, label = 'output') {
  const roundTrip = JSON.parse(JSON.stringify(value));
  assert.deepEqual(roundTrip, value, `${label} 必须是可无损 JSON 往返的普通对象`);
}

test('Schema 当前版本：新库含 Work Plan 三张表与索引，结构清单对齐', (t) => {
  assert.ok(SCHEMA_VERSION >= 27);
  const db = memoryDb(t);
  const names = db.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite!_%' ESCAPE '!'")
    .all().map((r) => `${r.type}:${r.name}`);
  for (const want of [
    'table:b_work_plans', 'table:b_work_slices', 'table:b_work_route_events',
    'index:b_work_plans_updated', 'index:b_work_plans_status',
    'index:b_work_slices_plan', 'index:b_work_route_events_plan',
  ]) {
    assert.ok(names.includes(want), `缺 ${want}`);
    assert.ok(REQUIRED_SCHEMA_OBJECTS.includes(want), `REQUIRED_SCHEMA_OBJECTS 缺 ${want}`);
  }
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
});

test('v25 → 当前版本迁移：旧库补齐路由账本三张表、保留原数据，重开通过结构证明', (t) => {
  const dir = createTempDir('mind-workflow-mig-');
  const file = join(dir, 'idx.db');
  let db = openIndex(file);
  write(db, {
    kind: 'fact', title: '迁移前就有的记忆', sourceType: 'observed', evidence: '出处逐字摘录',
    scope: 'org', supports: [], ifWrong: '迁移后就会读不到它',
  });
  // 模拟 v25 磁盘形态：v26 三张表不存在、版本号停在 25。
  db.exec(`
    DROP TABLE b_work_route_events;
    DROP TABLE b_work_slices;
    DROP TABLE b_work_plans;
    PRAGMA user_version = 25;
  `);
  db.close();

  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    for (const table of ['b_work_plans', 'b_work_slices', 'b_work_route_events']) {
      assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(table), `迁移后缺表 ${table}`);
    }
    for (const index of [
      'b_work_plans_updated', 'b_work_plans_status', 'b_work_slices_plan', 'b_work_route_events_plan',
    ]) {
      assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name=?").get(index), `迁移后缺索引 ${index}`);
    }
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n), 1, '迁移不得丢原有记忆');
    const created = createPlan(db, { goal: '迁移后可用', slices: [selfSlice()] });
    assert.equal(created.ok, true, created.reason);
  } finally {
    db.close();
  }
  // 再开一次：版本相同分支执行 ensureExtraTables + assertStructure，缺项才不会被放过。
  db = openIndex(file);
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_items').get().n), 1);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM b_work_plans').get().n), 1);
  } finally {
    db.close();
  }
});

test('计划校验：goal/切片必填、self 须 m0_reason、delegate 须完整边界、profile 只允许三档', (t) => {
  const db = memoryDb(t);
  const bad = (input, pattern) => {
    const res = createPlan(db, input);
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.action, 'plan');
    assert.match(res.reason, pattern);
  };
  bad({ goal: '', slices: [selfSlice()] }, /goal/);
  bad({ goal: '无切片', slices: [] }, /至少需要一个 slice/);
  bad({ goal: '切片不是数组', slices: 'x' }, /至少需要一个 slice/);
  bad({ goal: 'profile 非法', profile: 'turbo', slices: [selfSlice()] }, /profile 只允许 light \/ standard \/ strict/);
  bad({ goal: '缺 title', slices: [{ route: 'self', m0Reason: '理由' }] }, /title/);
  bad({ goal: 'self 缺 m0', slices: [{ title: 'M0', route: 'self' }] }, /m0_reason/);
  bad({ goal: 'self 空白 m0', slices: [{ title: 'M0', route: 'self', m0Reason: '   ' }] }, /m0_reason/);
  bad({ goal: '未知 route', slices: [{ title: 'x', route: 'magic' }] }, /route 只能是 self 或 delegate/);
  for (const [field, camel] of [
    ['deliverable', 'deliverable'], ['write_scope', 'writeScope'],
    ['acceptance', 'acceptance'], ['required_role', 'requiredRole'],
  ]) {
    const s = delegateSlice();
    delete s[camel];
    bad({ goal: `delegate 缺 ${field}`, slices: [s] }, new RegExp(field));
  }
  bad({ goal: 'delegate 空白字段', slices: [delegateSlice({ acceptance: '   ' })] }, /acceptance/);
  bad({ goal: 'limits 非法', slices: [selfSlice()], maxStalls: 0 }, /maxStalls/);
  bad({ goal: 'limits 非整数', slices: [selfSlice()], maxResets: 1.5 }, /maxResets/);

  const okSelf = createPlan(db, {
    goal: '合法 self 计划', profile: 'light', actor: 'lead-a', rootSessionId: 'root-a',
    slices: [selfSlice()], now: 1234,
  });
  assert.equal(okSelf.ok, true, okSelf.reason);
  assert.match(okSelf.plan.id, /^wp_[0-9a-f]+$/);
  assert.match(okSelf.slices[0].id, /^ws_[0-9a-f]+$/);
  assert.equal(okSelf.plan.profile, 'light');
  assert.equal(okSelf.plan.status, 'active');
  assert.equal(okSelf.plan.revision, 1);
  assert.equal(okSelf.plan.rootSessionId, 'root-a');
  assert.equal(okSelf.plan.maxRounds, 20);
  assert.equal(okSelf.plan.maxStalls, 2);
  assert.equal(okSelf.plan.maxResets, 3);
  assert.equal(okSelf.plan.createdAt, 1234);
  assert.equal(okSelf.plan.updatedAt, 1234);
  const s0 = okSelf.slices[0];
  assert.equal(s0.status, 'planned');
  assert.equal(s0.route, 'self');
  assert.equal(s0.assigneeKind, 'lead');
  assert.equal(s0.assigneeRef, 'lead-a');
  assert.deepEqual(okSelf.gaps, []);
  assert.equal(okSelf.events[0].kind, 'created');
  looseCheck(okSelf);

  const okDelegate = createPlan(db, {
    goal: '合法 delegate 计划', profile: 'strict', actor: 'lead-a', rootSessionId: 'root-a',
    slices: [delegateSlice({ reviewer: 'rev-1' })],
  });
  assert.equal(okDelegate.ok, true, okDelegate.reason);
  const ds = okDelegate.slices[0];
  assert.equal(ds.status, 'planned');
  assert.equal(ds.assigneeKind, null);
  assert.equal(ds.assigneeRef, null);
  assert.equal(ds.requiredRole, 'dev');
  assert.equal(ds.reviewer, 'rev-1');
  assert.deepEqual(okDelegate.gaps.map((g) => g.code), ['delegate-unassigned']);
  looseCheck(okDelegate);
});

test('show/list：返回 plan/slices/events/gaps，list 按 updated_at DESC 并支持 status/limit', (t) => {
  const db = memoryDb(t);
  const a = createPlan(db, { goal: '计划 A', slices: [selfSlice()], now: 100 });
  const b = createPlan(db, { goal: '计划 B', slices: [delegateSlice({ reviewer: 'rev-1' })], now: 200 });
  const c = createPlan(db, { goal: '计划 C', slices: [selfSlice()], now: 300 });
  assert.equal(a.ok && b.ok && c.ok, true);

  const all = listPlans(db);
  assert.deepEqual(all.map((p) => p.id), [c.plan.id, b.plan.id, a.plan.id]);
  const top2 = listPlans(db, { limit: 2 });
  assert.deepEqual(top2.map((p) => p.id), [c.plan.id, b.plan.id]);
  assert.equal(top2[1].slices.length, 1);
  assert.deepEqual(top2[1].gaps.map((g) => g.code), ['delegate-unassigned']);
  assert.equal(top2[1].goal, '计划 B');
  looseCheck(top2);

  const shown = getPlan(db, b.plan.id);
  assert.equal(shown.ok, true);
  assert.equal(shown.plan.id, b.plan.id);
  assert.equal(shown.slices.length, 1);
  assert.equal(shown.events[0].kind, 'created');
  assert.deepEqual(shown.gaps.map((g) => g.code), ['delegate-unassigned']);
  assert.deepEqual(Object.keys(shown).sort(), ['events', 'gaps', 'ok', 'plan', 'slices']);
  assert.equal(getPlan(db, 'wp_missing').ok, false);
  assert.match(getPlan(db, 'wp_missing').reason, /不存在/);
  assert.equal(getPlan(db, "' OR 1=1 --").ok, false);

  // 关掉 A 后：status=done 只剩 A；status=active 不含 A；篡改式 status 只按安全绑定查询。
  const selfDoneA = completeSlice(db, { planId: a.plan.id, sliceId: a.slices[0].id, evidence: '自验通过', now: 350 });
  assert.equal(selfDoneA.ok, true, selfDoneA.reason);
  const closed = closePlan(db, { planId: a.plan.id, now: 400 });
  assert.equal(closed.ok, true, closed.reason);
  assert.deepEqual(listPlans(db, { status: 'done' }).map((p) => p.id), [a.plan.id]);
  assert.deepEqual(listPlans(db, { status: 'active' }).map((p) => p.id), [c.plan.id, b.plan.id]);
  assert.deepEqual(listPlans(db, { status: "done' OR '1'='1" }), []);
  assert.equal(listPlans(db, { limit: 0 }).length, 1, 'limit 下限钳到 1');
});

test('完整流程：plan → assign（先报缺口）→ complete → close；作者不能当 reviewer', (t) => {
  const db = memoryDb(t);
  const created = createPlan(db, {
    goal: '实现并验证一个切片', actor: 'lead-1', rootSessionId: 'root-1',
    slices: [delegateSlice({ reviewer: 'reviewer-1' })],
  });
  assert.equal(created.ok, true, created.reason);
  const planId = created.plan.id;
  const sliceId = created.slices[0].id;
  assert.deepEqual(created.gaps.map((g) => g.code), ['delegate-unassigned']);

  // 未派单：不能完成，也不能关闭。
  const earlyComplete = completeSlice(db, {
    planId, sliceId, reviewer: 'reviewer-1', resultRef: 'docs/out.md', evidence: '测试通过',
  });
  assert.equal(earlyComplete.ok, false);
  assert.match(earlyComplete.reason, /承接者/);
  const earlyClose = closePlan(db, { planId });
  assert.equal(earlyClose.ok, false);
  assert.equal(earlyClose.reason, '还不能关闭：仍有未完成切片/缺口');
  assert.deepEqual(earlyClose.incomplete, [sliceId]);
  assert.ok(earlyClose.gaps.some((g) => g.code === 'delegate-unassigned'));

  // assign 的非法分支
  assert.equal(assignSlice(db, { planId, sliceId, assigneeKind: 'lead', assigneeRef: 'lead' }).ok, false);
  assert.equal(assignSlice(db, { planId, sliceId, assigneeKind: 'seat' }).ok, false);
  const selfReview = assignSlice(db, {
    planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-seat-1', reviewer: 'dev-seat-1',
  });
  assert.equal(selfReview.ok, false);
  assert.match(selfReview.reason, /reviewer 不能等于 assignee_ref/);

  const assigned = assignSlice(db, {
    planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-seat-1', intentId: 'intent-1',
  });
  assert.equal(assigned.ok, true, assigned.reason);
  assert.equal(assigned.slice.status, 'in_progress');
  assert.equal(assigned.slice.assigneeKind, 'seat');
  assert.equal(assigned.slice.assigneeRef, 'dev-seat-1');
  assert.equal(assigned.slice.reviewer, 'reviewer-1', 'reviewer 未传时保留原值');
  assert.equal(assigned.slice.intentId, 'intent-1');
  assert.deepEqual(assigned.gaps, []);
  assert.equal(assigned.events.at(-1).kind, 'assigned');
  assert.equal(assigned.events.at(-1).actor, 'lead');

  // 完成校验：reviewer=assignee 拒绝、缺 reviewer 拒绝、缺 result_ref / evidence 拒绝。
  const rejectReviewer = completeSlice(db, {
    planId, sliceId, reviewer: 'dev-seat-1', resultRef: 'docs/out.md', evidence: '测试通过',
  });
  assert.equal(rejectReviewer.ok, false);
  assert.match(rejectReviewer.reason, /reviewer 不能等于 assignee_ref/);
  assert.equal(completeSlice(db, { planId, sliceId, reviewer: 'reviewer-1', evidence: '证据' }).ok, false);
  assert.equal(completeSlice(db, { planId, sliceId, reviewer: 'reviewer-1', resultRef: 'docs/out.md' }).ok, false);

  // 用另一条计划验证「未独立评审不能关闭」：空 reviewer。
  const noRev = createPlan(db, { goal: '缺 reviewer', slices: [delegateSlice()] });
  const noRevId = noRev.plan.id;
  const noRevSlice = noRev.slices[0].id;
  assert.deepEqual(noRev.gaps.map((g) => g.code).sort(), ['delegate-unassigned', 'reviewer-missing']);
  const assignedNoRev = assignSlice(db, {
    planId: noRevId, sliceId: noRevSlice, assigneeKind: 'subagent', assigneeRef: 'worker-a',
  });
  assert.equal(assignedNoRev.ok, true, assignedNoRev.reason);
  assert.ok(assignedNoRev.gaps.some((g) => g.code === 'reviewer-missing'));
  const completeNoRev = completeSlice(db, {
    planId: noRevId, sliceId: noRevSlice, resultRef: 'docs/a.md', evidence: '自测',
  });
  assert.equal(completeNoRev.ok, false);
  assert.match(completeNoRev.reason, /reviewer/);
  const closeNoRev = closePlan(db, { planId: noRevId });
  assert.equal(closeNoRev.ok, false);
  assert.ok(closeNoRev.gaps.some((g) => g.code === 'reviewer-missing'));

  const done = completeSlice(db, {
    planId, sliceId, reviewer: 'reviewer-1', resultRef: 'docs/out.md', evidence: 'node --test 全绿',
  });
  assert.equal(done.ok, true, done.reason);
  assert.equal(done.slice.status, 'done');
  assert.equal(done.slice.resultRef, 'docs/out.md');
  assert.equal(done.slice.evidence, 'node --test 全绿');
  assert.equal(done.slice.reviewer, 'reviewer-1');
  assert.equal(done.events.at(-1).kind, 'completed');
  assert.equal(completeSlice(db, {
    planId, sliceId, reviewer: 'reviewer-1', resultRef: 'x', evidence: 'y',
  }).ok, false, '已完成切片不能重复完成');

  const closed = closePlan(db, { planId });
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.alreadyClosed, false);
  assert.equal(closed.plan.status, 'done');
  assert.equal(closed.events.at(-1).kind, 'closed');
  const again = closePlan(db, { planId });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyClosed, true);
  assert.equal(again.events.filter((e) => e.kind === 'closed').length, 1, '重复关闭不追加事件');
  looseCheck(closed);
});

test('assign：只允许 active 计划的 delegate 切片；正常派单清 fallback_reason', (t) => {
  const db = memoryDb(t);
  const plan = createPlan(db, {
    goal: '派单边界',
    slices: [selfSlice(), delegateSlice()],
  });
  const planId = plan.plan.id;
  const [self, del] = plan.slices;
  const onSelf = assignSlice(db, {
    planId, sliceId: self.id, assigneeKind: 'seat', assigneeRef: 'dev-1',
  });
  assert.equal(onSelf.ok, false);
  assert.match(onSelf.reason, /只有 delegate 切片能派单/);
  assert.equal(assignSlice(db, { planId: 'wp_nope', sliceId: del.id, assigneeKind: 'seat', assigneeRef: 'dev-1' }).ok, false);
  assert.equal(assignSlice(db, { planId, sliceId: 'ws_nope', assigneeKind: 'seat', assigneeRef: 'dev-1' }).ok, false);
  assert.equal(assignSlice(db, { planId, sliceId: del.id, assigneeKind: 'subagent' }).ok, false);

  const fb = fallbackSlice(db, { planId, sliceId: del.id, reason: '席位暂不可用，Lead 临时兜底', approvedBy: 'owner-1' });
  assert.equal(fb.ok, true, fb.reason);
  assert.equal(fb.slice.assigneeKind, 'lead');
  assert.equal(fb.slice.assigneeRef, 'lead', 'assignee_ref 记实际执行者（actor||lead），不是审批人 approvedBy');
  assert.equal(fb.slice.status, 'in_progress');
  const fbEvent = fb.events.at(-1);
  assert.equal(fbEvent.kind, 'fallback');
  assert.equal(fbEvent.payload.approvedBy, 'owner-1', 'approvedBy 只进事件 payload');
  assert.equal(fbEvent.payload.executor, 'lead');
  assert.equal(fbEvent.payload.reason, '席位暂不可用，Lead 临时兜底');
  assert.ok(fb.gaps.some((g) => g.code === 'reviewer-missing'));

  const normal = assignSlice(db, {
    planId, sliceId: del.id, assigneeKind: 'seat', assigneeRef: 'dev-2', reviewer: 'rev-1', intentId: 't-9',
  });
  assert.equal(normal.ok, true, normal.reason);
  assert.equal(normal.slice.fallbackReason, null);
  assert.equal(normal.slice.assigneeKind, 'seat');
  assert.equal(normal.slice.assigneeRef, 'dev-2');
  assert.equal(normal.slice.status, 'in_progress');
  assert.equal(normal.slice.reviewer, 'rev-1');
  assert.equal(normal.slice.intentId, 't-9');
  assert.equal(normal.events.at(-1).payload.clearedFallback, true);
  assert.deepEqual(normal.gaps, []);

  // 已保存的 reviewer 与新承接者相同也要拒绝（不传 reviewer 参数也不放过）。
  const conflict = assignSlice(db, { planId, sliceId: del.id, assigneeKind: 'seat', assigneeRef: 'rev-1' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.reason, /reviewer 不能等于 assignee_ref/);

  // promoted / 非 active 计划不能派单
  assert.equal(promotePlan(db, { planId, projectId: 'proj-1', reason: '单独立项' }).ok, true);
  const afterPromote = assignSlice(db, { planId, sliceId: del.id, assigneeKind: 'seat', assigneeRef: 'dev-3' });
  assert.equal(afterPromote.ok, false);
  assert.match(afterPromote.reason, /只有 active 计划能派单/);
  assert.equal(closePlan(db, { planId }).ok, true, 'promoted 直接关闭');
  const afterClose = closePlan(db, { planId });
  assert.equal(afterClose.alreadyClosed, true);
  assert.equal(assignSlice(db, { planId, sliceId: del.id, assigneeKind: 'seat', assigneeRef: 'dev-3' }).ok, false);
});

test('delegate 未独立评审不可关闭：reviewer=lead 的 fallback 仍报缺口，显式 fallback 可完成', (t) => {
  const db = memoryDb(t);
  // 情况 1：fallback 且 reviewer 仍是 lead → reviewer-is-author，关闭被拦。
  const p1 = createPlan(db, { goal: 'fallback 独立验收', slices: [delegateSlice({ reviewer: 'lead' })] });
  const pid1 = p1.plan.id;
  const sid1 = p1.slices[0].id;
  const fb1 = fallbackSlice(db, {
    planId: pid1, sliceId: sid1, reason: '子代理不可用，先由 Lead 临时兜底', approvedBy: 'owner-1',
  });
  assert.equal(fb1.ok, true, fb1.reason);
  assert.equal(fb1.slice.assigneeRef, 'lead', '执行者记 actor||lead，而不是 approvedBy=owner-1');
  assert.equal(fb1.events.at(-1).payload.approvedBy, 'owner-1');
  assert.equal(fb1.events.at(-1).payload.executor, 'lead');
  assert.equal(fb1.slice.reviewer, 'lead', 'fallback 不自动清 reviewer');
  assert.ok(fb1.gaps.some((g) => g.code === 'reviewer-is-author'), 'Lead 兜底时 reviewer=lead 必须报缺口');
  assert.equal(completeSlice(db, {
    planId: pid1, sliceId: sid1, reviewer: 'lead', resultRef: 'docs/a.md', evidence: '证据',
  }).ok, false);
  const close1 = closePlan(db, { planId: pid1 });
  assert.equal(close1.ok, false);
  assert.ok(close1.gaps.some((g) => g.code === 'reviewer-is-author'));
  // 换独立 reviewer 后可完成并关闭。
  const ok1 = completeSlice(db, {
    planId: pid1, sliceId: sid1, reviewer: 'independent-reviewer', resultRef: 'docs/a.md', evidence: '独立复跑通过',
  });
  assert.equal(ok1.ok, true, ok1.reason);
  assert.equal(ok1.slice.status, 'done');
  assert.equal(closePlan(db, { planId: pid1 }).ok, true);

  // 情况 2：无 reviewer 的 fallback → 仍报 reviewer-missing，且执行者本人不能当 reviewer。
  const p2 = createPlan(db, { goal: 'fallback 无 reviewer', slices: [delegateSlice()] });
  const pid2 = p2.plan.id;
  const sid2 = p2.slices[0].id;
  assert.equal(fallbackSlice(db, { planId: pid2, sliceId: sid2, reason: '' }).ok, false);
  const fb2 = fallbackSlice(db, { planId: pid2, sliceId: sid2, reason: '缺承接者，Lead 临时兜底' });
  assert.equal(fb2.ok, true, fb2.reason);
  assert.equal(fb2.slice.assigneeKind, 'lead');
  assert.equal(fb2.slice.assigneeRef, 'lead', 'approvedBy/actor 都缺时记 lead');
  assert.equal(fb2.slice.fallbackReason, '缺承接者，Lead 临时兜底');
  assert.equal(fb2.slice.status, 'in_progress');
  const fbEvent = fb2.events.at(-1);
  assert.equal(fbEvent.kind, 'fallback');
  assert.equal(fbEvent.payload.approvedBy, 'lead');
  assert.equal(fbEvent.payload.executor, 'lead');
  assert.equal(fbEvent.payload.reason, '缺承接者，Lead 临时兜底');
  assert.ok(fb2.gaps.some((g) => g.code === 'reviewer-missing'));
  assert.equal(completeSlice(db, { planId: pid2, sliceId: sid2, reviewer: 'lead', resultRef: 'r', evidence: 'e' }).ok, false);
  assert.equal(completeSlice(db, { planId: pid2, sliceId: sid2, reviewer: 'independent', resultRef: 'r' }).ok, false);
  assert.equal(completeSlice(db, { planId: pid2, sliceId: sid2, reviewer: 'independent', evidence: 'e' }).ok, false);
  assert.equal(closePlan(db, { planId: pid2 }).ok, false);
  const done2 = completeSlice(db, {
    planId: pid2, sliceId: sid2, reviewer: 'independent', resultRef: 'docs/b.md', evidence: '独立复核通过',
  });
  assert.equal(done2.ok, true, done2.reason);
  assert.equal(done2.slice.status, 'done');
  assert.equal(done2.slice.assigneeKind, 'lead');
  assert.equal(closePlan(db, { planId: pid2 }).ok, true);

  // 情况 3：fallback 拒绝 self 切片；已完成切片不能 fallback。
  const p3 = createPlan(db, { goal: 'fallback 拒绝', slices: [selfSlice()] });
  const fb3 = fallbackSlice(db, { planId: p3.plan.id, sliceId: p3.slices[0].id, reason: '想降级' });
  assert.equal(fb3.ok, false);
  assert.match(fb3.reason, /只有 delegate 切片能 fallback/);
  assert.equal(fallbackSlice(db, { planId: pid2, sliceId: sid2, reason: '已完成再降级' }).ok, false);
});

test('Lead 身份不可绕过：大小写/actor/rootSessionId 不能当承接者或独立 reviewer；fallback 执行者与 approvedBy 分离', async (t) => {
  const db = memoryDb(t);
  const ACTOR = 'lead-session-actor';
  const ROOT = 'root-session-001';
  const leadVariants = ['lead', 'Lead', 'LEAD', '  LeAd  ', ACTOR, 'LEAD-SESSION-ACTOR', ROOT, 'Root-Session-001'];
  const p = createPlan(db, {
    goal: 'Lead 身份不可绕过', actor: ACTOR, rootSessionId: ROOT, slices: [delegateSlice()],
  });
  const planId = p.plan.id;
  const sliceId = p.slices[0].id;
  assert.equal(p.plan.rootSessionId, ROOT);

  // assign：Lead/LEAD/当前 actor/rootSessionId（含大小写变体）不能伪装成 seat/subagent 承接者
  for (const v of leadVariants) {
    for (const kind of ['seat', 'subagent']) {
      const res = assignSlice(db, { planId, sliceId, assigneeKind: kind, assigneeRef: v, actor: ACTOR });
      assert.equal(res.ok, false, `assignee_ref=${JSON.stringify(v)} kind=${kind} 必须被拒`);
      assert.match(res.reason, /Lead 身份/);
    }
    const res = assignSlice(db, { planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-ok', reviewer: v, actor: ACTOR });
    assert.equal(res.ok, false, `reviewer=${JSON.stringify(v)} 必须被拒`);
    assert.match(res.reason, /Lead 身份/);
  }
  // 被拒不落库、不记事件
  let state = getPlan(db, planId);
  assert.equal(state.slices[0].status, 'planned');
  assert.equal(state.slices[0].assigneeRef, null);
  assert.equal(state.slices[0].reviewer, null);
  assert.equal(state.events.filter((e) => e.kind === 'assigned').length, 0);

  // 正控：普通席位 + 普通独立 reviewer 可正常派单
  const okAssign = assignSlice(db, {
    planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-ok', reviewer: 'rev-ok', actor: ACTOR,
  });
  assert.equal(okAssign.ok, true, okAssign.reason);
  assert.deepEqual(okAssign.gaps, []);

  // complete：reviewer 为 Lead 身份变体全部拒绝，切片保持 in_progress
  for (const v of leadVariants) {
    const res = completeSlice(db, {
      planId, sliceId, reviewer: v, resultRef: 'docs/out.md', evidence: '证据', actor: ACTOR,
    });
    assert.equal(res.ok, false, `complete reviewer=${JSON.stringify(v)} 必须被拒`);
    assert.match(res.reason, /Lead 身份/);
  }
  assert.equal(getPlan(db, planId).slices[0].status, 'in_progress');
  assert.equal(closePlan(db, { planId, actor: ACTOR }).ok, false);

  // escalate：传入 Lead 身份 reviewer 同样拒绝，且不改 revision
  const revBefore = getPlan(db, planId).plan.revision;
  for (const v of ['Lead', 'LEAD', ACTOR, ROOT, 'ROOT-SESSION-001']) {
    const res = escalateSlice(db, {
      planId, sliceId, toRoute: 'delegate', trigger: 'risk', reason: '升级 reviewer',
      writeScope: 'src/new.js', reviewer: v, actor: ACTOR,
    });
    assert.equal(res.ok, false, `escalate reviewer=${v} 必须被拒`);
    assert.match(res.reason, /Lead 身份/);
  }
  assert.equal(getPlan(db, planId).plan.revision, revBefore, '被拒的 escalate 不增加 revision');
  const escalated = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'risk', reason: '换独立 reviewer',
    writeScope: 'src/new.js', reviewer: 'rev-new', actor: ACTOR,
  });
  assert.equal(escalated.ok, true, escalated.reason);
  assert.equal(escalated.slice.reviewer, 'rev-new');
  // reviewer 仍是 Lead 身份时 complete/close 依旧不通
  assert.equal(completeSlice(db, {
    planId, sliceId, reviewer: 'Lead', resultRef: 'docs/out.md', evidence: '证据', actor: ACTOR,
  }).ok, false);
  assert.equal(closePlan(db, { planId, actor: ACTOR }).ok, false);

  // fallback：assignee_ref = 实际执行者 actor（不是 approvedBy）；approvedBy 只进事件 payload。
  // 审批人 owner-approver 不是 Lead 身份、也不是执行者 → 可当独立 reviewer（证明比较的是执行者，不是审批人）。
  const approver = 'owner-approver';
  const pf = createPlan(db, {
    goal: 'fallback 审批人与执行者分离', actor: ACTOR, rootSessionId: ROOT,
    slices: [delegateSlice({ reviewer: approver })],
  });
  const pfId = pf.plan.id;
  const pfSid = pf.slices[0].id;
  const fb = fallbackSlice(db, {
    planId: pfId, sliceId: pfSid, reason: '缺承接者，Lead 临时兜底', approvedBy: approver, actor: ACTOR,
  });
  assert.equal(fb.ok, true, fb.reason);
  assert.equal(fb.slice.assigneeKind, 'lead');
  assert.equal(fb.slice.assigneeRef, ACTOR, '记实际执行者 actor，而不是审批人 approvedBy');
  assert.equal(fb.slice.reviewer, approver, 'fallback 不自动清 reviewer');
  assert.equal(fb.slice.fallbackReason, '缺承接者，Lead 临时兜底');
  const fbEv = fb.events.at(-1);
  assert.equal(fbEv.kind, 'fallback');
  assert.equal(fbEv.payload.approvedBy, approver);
  assert.equal(fbEv.payload.executor, ACTOR);
  assert.equal(fbEv.payload.reason, '缺承接者，Lead 临时兜底');
  assert.deepEqual(fb.gaps, [], 'reviewer=审批人、执行者=Lead，二者不同且审批人不是 Lead 身份 → 无缺口');
  const fbDone = completeSlice(db, {
    planId: pfId, sliceId: pfSid, reviewer: approver, resultRef: 'docs/fb.md', evidence: '审批人独立复核通过', actor: ACTOR,
  });
  assert.equal(fbDone.ok, true, fbDone.reason);
  assert.equal(fbDone.slice.status, 'done');
  assert.equal(fbDone.slice.assigneeRef, ACTOR);
  assert.equal(closePlan(db, { planId: pfId, actor: ACTOR }).ok, true);

  // 换一个 Lead 会话执行 fallback（无 approvedBy）→ assignee_ref 记该 actor（trim）
  const pf2 = createPlan(db, { goal: 'fallback 记 actor', slices: [delegateSlice({ reviewer: approver })] });
  const fbActor = fallbackSlice(db, {
    planId: pf2.plan.id, sliceId: pf2.slices[0].id, reason: '另一 Lead 会话兜底',
    actor: '  Lead-Session-Two  ', approvedBy: approver,
  });
  assert.equal(fbActor.ok, true, fbActor.reason);
  assert.equal(fbActor.slice.assigneeRef, 'Lead-Session-Two');
  assert.equal(fbActor.events.at(-1).payload.executor, 'Lead-Session-Two');
  assert.equal(fbActor.events.at(-1).payload.approvedBy, approver);

  // fallback 后 reviewer 为 Lead 身份变体（任意大小写 / actor / rootSessionId）：
  // gaps 报 reviewer-is-author、complete 被拒、不能 close。
  for (const v of ['Lead', 'LEAD', ACTOR, ROOT]) {
    const pv = createPlan(db, {
      goal: `fallback reviewer=${v}`, actor: ACTOR, rootSessionId: ROOT,
      slices: [delegateSlice({ reviewer: v })],
    });
    const pvId = pv.plan.id;
    const pvSid = pv.slices[0].id;
    const fbv = fallbackSlice(db, {
      planId: pvId, sliceId: pvSid, reason: 'Lead 临时兜底', approvedBy: approver, actor: ACTOR,
    });
    assert.equal(fbv.ok, true, fbv.reason);
    assert.equal(fbv.slice.assigneeRef, ACTOR);
    assert.ok(fbv.gaps.some((g) => g.code === 'reviewer-is-author'), `fallback 后 reviewer=${v} 必须报缺口`);
    const bad = completeSlice(db, {
      planId: pvId, sliceId: pvSid, reviewer: v, resultRef: 'docs/x.md', evidence: '证据', actor: ACTOR,
    });
    assert.equal(bad.ok, false, `fallback complete reviewer=${v} 必须被拒`);
    assert.match(bad.reason, /不独立|Lead 身份/);
    const cl = closePlan(db, { planId: pvId, actor: ACTOR });
    assert.equal(cl.ok, false, `reviewer=${v} 导致独立评审未通过，不能 close`);
    assert.ok(cl.gaps.some((g) => g.code === 'reviewer-is-author'));
  }
  // 正控：把 reviewer 换成独立方后可完成并 close（拦住的是评审不独立，不是 fallback 本身）
  const pvGood = createPlan(db, {
    goal: 'fallback 换独立 reviewer', actor: ACTOR, rootSessionId: ROOT,
    slices: [delegateSlice({ reviewer: 'Lead' })],
  });
  const goodId = pvGood.plan.id;
  const goodSid = pvGood.slices[0].id;
  const fbg = fallbackSlice(db, {
    planId: goodId, sliceId: goodSid, reason: 'Lead 临时兜底', approvedBy: approver, actor: ACTOR,
  });
  assert.ok(fbg.gaps.some((g) => g.code === 'reviewer-is-author'));
  assert.equal(closePlan(db, { planId: goodId, actor: ACTOR }).ok, false);
  const goodDone = completeSlice(db, {
    planId: goodId, sliceId: goodSid, reviewer: 'independent-reviewer',
    resultRef: 'docs/g.md', evidence: '独立复核', actor: ACTOR,
  });
  assert.equal(goodDone.ok, true, goodDone.reason);
  assert.equal(closePlan(db, { planId: goodId, actor: ACTOR }).ok, true);

  // 工具层：当前根会话 callerSessionId 与 lead 变体同样不能当承接者 / reviewer
  const tool = workflowTool(db);
  const rootFixture = { agent: { session: { id: ROOT, header: {} } } };
  const tp = await tool.execute({
    action: 'plan', goal: '工具层 Lead 身份', slices: [delegateSlice()],
  }, rootFixture);
  assert.equal(tp.ok, true, tp.reason);
  const tpid = tp.planId;
  const tsid = tp.slices[0].id;
  for (const v of ['Lead', 'LEAD', ROOT, 'ROOT-SESSION-001']) {
    const badAssign = await tool.execute({
      action: 'assign', planId: tpid, sliceId: tsid, assignee_kind: 'subagent', assignee_ref: v,
    }, rootFixture);
    assert.equal(badAssign.ok, false, `工具层 assignee_ref=${v} 应被拒`);
    assert.match(badAssign.reason, /Lead 身份/);
  }
  const badReviewer = await tool.execute({
    action: 'assign', planId: tpid, sliceId: tsid, assignee_kind: 'seat', assignee_ref: 'dev-tool', reviewer: ROOT,
  }, rootFixture);
  assert.equal(badReviewer.ok, false);
  assert.match(badReviewer.reason, /Lead 身份/);
  const goodAssign = await tool.execute({
    action: 'assign', planId: tpid, sliceId: tsid, assignee_kind: 'seat', assignee_ref: 'dev-tool', reviewer: 'rev-tool',
  }, rootFixture);
  assert.equal(goodAssign.ok, true, goodAssign.reason);
  const tfb = await tool.execute({
    action: 'fallback', planId: tpid, sliceId: tsid, reason: 'Lead 临时兜底', approvedBy: 'owner-tool',
  }, rootFixture);
  assert.equal(tfb.ok, true, tfb.reason);
  assert.equal(tfb.slice.assigneeRef, ROOT);
  assert.equal(tfb.events.at(-1).payload.approvedBy, 'owner-tool');
  assert.equal(tfb.events.at(-1).payload.executor, ROOT);
  assert.deepEqual(tfb.gaps, [], '既有 reviewer=rev-tool 与执行者 ROOT 不同 → 仍独立');
  const tdone = await tool.execute({
    action: 'complete', planId: tpid, sliceId: tsid, reviewer: 'rev-tool',
    resultRef: 'docs/t.md', evidence: '独立复核',
  }, rootFixture);
  assert.equal(tdone.ok, true, tdone.reason);
  assert.equal((await tool.execute({ action: 'close', planId: tpid }, rootFixture)).ok, true);
  looseCheck(tdone);
});

test('escalate：self→delegate 清执行字段、revision++、事件含 trigger/update；无变化拒绝', (t) => {
  const db = memoryDb(t);
  const created = createPlan(db, {
    goal: '动态升级路由',
    slices: [selfSlice({ reviewer: 'old-reviewer' })],
  });
  const planId = created.plan.id;
  const sliceId = created.slices[0].id;
  assert.equal(created.plan.revision, 1);

  // 必填校验
  assert.equal(escalateSlice(db, { planId, sliceId, toRoute: 'delegate', reason: '范围扩大' }).ok, false, '缺 trigger');
  assert.equal(escalateSlice(db, { planId, sliceId, toRoute: 'delegate', trigger: 'scope' }).ok, false, '缺 reason');
  assert.equal(escalateSlice(db, { planId, sliceId, toRoute: 'magic', trigger: 'scope', reason: '理由' }).ok, false);
  const missingFields = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'scope', reason: '范围扩大',
  });
  assert.equal(missingFields.ok, false);
  for (const field of ['deliverable', 'write_scope', 'acceptance', 'required_role']) {
    assert.match(missingFields.reason, new RegExp(field));
  }
  assert.equal(getPlan(db, planId).plan.revision, 1, '被拒的升级不改 revision/状态');

  // self→delegate：补齐边界，清空 assignee/reviewer/fallback/result/evidence
  const escalated = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'scope-expanded', reason: '范围超出 M0 条件',
    deliverable: '完整补丁', writeScope: 'src/workflow.js', acceptance: 'workflow 测试全绿', requiredRole: 'architect',
  });
  assert.equal(escalated.ok, true, escalated.reason);
  const es = escalated.slice;
  assert.equal(es.route, 'delegate');
  assert.equal(es.status, 'planned');
  assert.equal(es.assigneeKind, null);
  assert.equal(es.assigneeRef, null);
  assert.equal(es.reviewer, null);
  assert.equal(es.fallbackReason, null);
  assert.equal(es.resultRef, null);
  assert.equal(es.evidence, null);
  assert.equal(es.m0Reason, created.slices[0].m0Reason, '保留原 M0 理由作为审计背景');
  assert.equal(es.requiredRole, 'architect');
  assert.equal(es.deliverable, '完整补丁');
  assert.equal(es.writeScope, 'src/workflow.js');
  assert.equal(es.acceptance, 'workflow 测试全绿');
  assert.equal(escalated.plan.revision, 2);
  let ev = escalated.events.at(-1);
  assert.equal(ev.kind, 'escalated');
  assert.equal(ev.fromRoute, 'self');
  assert.equal(ev.toRoute, 'delegate');
  assert.equal(ev.reason, '范围超出 M0 条件');
  assert.equal(ev.payload.trigger, 'scope-expanded');
  assert.equal(ev.payload.update.requiredRole, 'architect');
  assert.equal(ev.payload.update.route, 'delegate');
  assert.ok(escalated.gaps.some((g) => g.code === 'delegate-unassigned'));
  assert.ok(escalated.gaps.some((g) => g.code === 'reviewer-missing'));
  looseCheck(escalated);

  // 目标与当前完全相同 → 没有实际升级
  const noop = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'again', reason: '无变化',
    deliverable: '完整补丁', writeScope: 'src/workflow.js', acceptance: 'workflow 测试全绿', requiredRole: 'architect',
  });
  assert.equal(noop.ok, false);
  assert.match(noop.reason, /没有实际升级/);
  assert.equal(getPlan(db, planId).plan.revision, 2);

  // 派单后 delegate→delegate 升级角色：清空负责人待重派，revision++
  const assigned = assignSlice(db, {
    planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-1', reviewer: 'rev-1', intentId: 'intent-x',
  });
  assert.equal(assigned.ok, true, assigned.reason);
  const roleUp = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'risk', reason: '需要架构师复核',
    requiredRole: 'architect-lead',
  });
  assert.equal(roleUp.ok, true, roleUp.reason);
  assert.equal(roleUp.slice.requiredRole, 'architect-lead');
  assert.equal(roleUp.slice.assigneeKind, null, '角色变化清空负责人');
  assert.equal(roleUp.slice.assigneeRef, null);
  assert.equal(roleUp.slice.status, 'planned');
  assert.equal(roleUp.slice.reviewer, 'rev-1', '未传 reviewer 保留原值');
  assert.equal(roleUp.plan.revision, 3);
  ev = roleUp.events.at(-1);
  assert.equal(ev.kind, 'escalated');
  assert.equal(ev.fromRoute, 'delegate');
  assert.equal(ev.toRoute, 'delegate');
  assert.equal(ev.payload.trigger, 'risk');
  assert.equal(ev.payload.update.requiredRole, 'architect-lead');
  assert.ok(roleUp.gaps.some((g) => g.code === 'delegate-unassigned'));

  // 仅升级 write_scope：保留承接者与 in_progress 状态
  const reassigned = assignSlice(db, {
    planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-2', reviewer: 'rev-1',
  });
  assert.equal(reassigned.ok, true, reassigned.reason);
  const scopeUp = escalateSlice(db, {
    planId, sliceId, toRoute: 'delegate', trigger: 'scope', reason: '扩大写域', writeScope: 'src/workflow.js,test/workflow.test.js',
  });
  assert.equal(scopeUp.ok, true, scopeUp.reason);
  assert.equal(scopeUp.slice.writeScope, 'src/workflow.js,test/workflow.test.js');
  assert.equal(scopeUp.slice.assigneeKind, 'seat');
  assert.equal(scopeUp.slice.assigneeRef, 'dev-2');
  assert.equal(scopeUp.slice.status, 'in_progress');
  assert.equal(scopeUp.slice.reviewer, 'rev-1');
  assert.equal(scopeUp.plan.revision, 4);

  // delegate→self 必须给 m0_reason，并清空执行字段
  const noM0 = escalateSlice(db, {
    planId, sliceId, toRoute: 'self', trigger: 'shrink', reason: '范围缩小',
  });
  assert.equal(noM0.ok, false);
  assert.match(noM0.reason, /m0_reason/);
  const toSelf = escalateSlice(db, {
    planId, sliceId, toRoute: 'self', trigger: 'shrink', reason: '范围缩小到单文件',
    m0Reason: '已缩为单文件小改，无需独立评审',
  });
  assert.equal(toSelf.ok, true, toSelf.reason);
  assert.equal(toSelf.slice.route, 'self');
  assert.equal(toSelf.slice.assigneeKind, null);
  assert.equal(toSelf.slice.assigneeRef, null);
  assert.equal(toSelf.slice.reviewer, null);
  assert.equal(toSelf.slice.fallbackReason, null);
  assert.equal(toSelf.slice.resultRef, null);
  assert.equal(toSelf.slice.evidence, null);
  assert.equal(toSelf.slice.status, 'planned');
  assert.equal(toSelf.slice.m0Reason, '已缩为单文件小改，无需独立评审');
  assert.equal(toSelf.plan.revision, 5);
  assert.deepEqual(toSelf.gaps, []);
  looseCheck(toSelf);
});

test('add_slice：校验同 createPlan，append 并 revision++、记录 slice_added；非 active 拒绝', (t) => {
  const db = memoryDb(t);
  const created = createPlan(db, { goal: '追加切片', slices: [selfSlice()], now: 1000 });
  const planId = created.plan.id;
  assert.equal(created.plan.revision, 1);

  assert.equal(addSlice(db, { planId, slice: { title: '无路由依据', route: 'self' } }).ok, false);
  assert.equal(addSlice(db, { planId, slice: { title: '缺 title', route: 'self' } }).ok, false);
  const badDel = addSlice(db, { planId, slice: { title: 'delegate 缺边界', route: 'delegate' } });
  assert.equal(badDel.ok, false);
  assert.match(badDel.reason, /deliverable/);
  assert.equal(addSlice(db, { planId: 'wp_missing', slice: selfSlice() }).ok, false);

  const added = addSlice(db, {
    planId,
    now: 2000,
    slice: {
      title: '追加的 delegate 切片', route: 'delegate', deliverable: '报告', write_scope: 'docs/r.md',
      acceptance: '评审通过', required_role: 'architect', reviewer: 'rev-a',
    },
  });
  assert.equal(added.ok, true, added.reason);
  assert.equal(added.slices.length, 2);
  assert.equal(added.slice.title, '追加的 delegate 切片');
  assert.equal(added.slice.status, 'planned');
  assert.equal(added.slice.route, 'delegate');
  assert.equal(added.slice.assigneeKind, null);
  assert.equal(added.plan.revision, 2);
  assert.equal(added.plan.createdAt, 1000);
  assert.equal(added.plan.updatedAt, 2000);
  assert.equal(added.events.at(-1).kind, 'slice_added');
  assert.equal(added.events.at(-1).sliceId, added.slice.id);
  assert.match(added.slice.id, /^ws_[0-9a-f]+$/);
  assert.ok(added.gaps.some((g) => g.code === 'delegate-unassigned' && g.slice_id === added.slice.id));
  looseCheck(added);

  const addedSelf = addSlice(db, { planId, title: '平铺 self 切片', route: 'self', m0_reason: '原子编辑，风险可逆' });
  assert.equal(addedSelf.ok, true, addedSelf.reason);
  assert.equal(addedSelf.slices.length, 3);
  assert.equal(addedSelf.slice.assigneeKind, 'lead');
  assert.equal(addedSelf.slice.assigneeRef, 'lead');
  assert.equal(addedSelf.plan.revision, 3);

  assert.equal(promotePlan(db, { planId, projectId: 'proj-2', reason: '升级为项目' }).ok, true);
  const rejected = addSlice(db, { planId, slice: selfSlice() });
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /只有 active 计划能追加切片/);
  assert.equal(getPlan(db, planId).plan.revision, 3);
});

test('progress：轮次/停滞计数、连续停滞自动 replan，超过 max_resets 后 blocked', (t) => {
  const db = memoryDb(t);
  const created = createPlan(db, {
    goal: '停滞重规划受上限限制', slices: [selfSlice()],
    maxRounds: 12, maxStalls: 2, maxResets: 2, now: 10,
  });
  assert.equal(created.ok, true, created.reason);
  const planId = created.plan.id;
  assert.equal(created.plan.maxRounds, 12);
  assert.equal(created.plan.maxStalls, 2);
  assert.equal(created.plan.maxResets, 2);

  const r1 = progressPlan(db, {
    planId, satisfied: false, inLoop: false, progressing: true, nextActor: 'lead', instruction: '写测试', now: 11,
  });
  assert.equal(r1.ok, true, r1.reason);
  assert.equal(r1.replanned, false);
  assert.equal(r1.blocked, false);
  assert.equal(r1.plan.roundCount, 1);
  assert.equal(r1.plan.stallCount, 0);
  assert.equal(r1.plan.resetCount, 0);
  assert.equal(r1.plan.revision, 1);
  assert.deepEqual(
    { s: r1.plan.progress.satisfied, l: r1.plan.progress.inLoop, p: r1.plan.progress.progressing, n: r1.plan.progress.nextActor, i: r1.plan.progress.instruction },
    { s: false, l: false, p: true, n: 'lead', i: '写测试' },
  );
  assert.equal(r1.events.at(-1).kind, 'progress');
  assert.equal(r1.plan.status, 'active');

  const r2 = progressPlan(db, { planId, progressing: false, now: 12 });
  assert.equal(r2.replanned, false);
  assert.equal(r2.plan.roundCount, 2);
  assert.equal(r2.plan.stallCount, 1);
  assert.equal(r2.plan.revision, 1);
  assert.equal(r2.events.at(-1).kind, 'progress');

  const r3 = progressPlan(db, { planId, inLoop: true, instruction: '换个切法', now: 13 });
  assert.equal(r3.ok, true, r3.reason);
  assert.equal(r3.replanned, true);
  assert.equal(r3.blocked, false);
  assert.equal(r3.plan.roundCount, 3);
  assert.equal(r3.plan.stallCount, 0);
  assert.equal(r3.plan.resetCount, 1);
  assert.equal(r3.plan.revision, 2);
  assert.equal(r3.events.at(-1).kind, 'replanned');
  assert.equal(r3.plan.progress.inLoop, true);

  const r4 = progressPlan(db, { planId, progressing: true, satisfied: true, now: 14 });
  assert.equal(r4.plan.stallCount, 0, '有进展清零连续停滞');
  assert.equal(r4.plan.resetCount, 1);
  assert.equal(r4.plan.roundCount, 4);
  assert.equal(r4.plan.revision, 2);
  assert.equal(r4.replanned, false);

  const r5 = progressPlan(db, { planId, inLoop: true, now: 15 });
  assert.equal(r5.plan.stallCount, 1);
  assert.equal(r5.replanned, false);
  const r6 = progressPlan(db, { planId, inLoop: true, now: 16 });
  assert.equal(r6.replanned, true);
  assert.equal(r6.plan.stallCount, 0);
  assert.equal(r6.plan.resetCount, 2);
  assert.equal(r6.plan.revision, 3);
  assert.equal(r6.events.at(-1).kind, 'replanned');
  assert.equal(r6.events.at(-1).payload.resetCount, 2);
  assert.equal(r6.events.at(-1).payload.resetAttempt, 2);

  const r7 = progressPlan(db, { planId, progressing: false, now: 17 });
  assert.equal(r7.plan.stallCount, 1);
  assert.equal(r7.replanned, false);
  const r8 = progressPlan(db, { planId, inLoop: true, now: 18 });
  assert.equal(r8.ok, true, r8.reason);
  assert.equal(r8.action, 'progress');
  assert.equal(r8.replanned, false);
  assert.equal(r8.blocked, true);
  assert.equal(r8.plan.status, 'blocked');
  assert.equal(r8.plan.roundCount, 8);
  assert.equal(r8.plan.resetCount, 2, 'reset_count 只记真实 replan 的 2 次；触发 blocked 的尝试不 +1');
  assert.equal(r8.plan.revision, 3, 'blocked 不再算重规划，revision 不增');
  assert.equal(r8.plan.stallCount, 2);
  assert.equal(r8.events.at(-1).kind, 'blocked');
  const [block] = workflowTool(db).projectContent({}, { isError: false, value: r8 });
  assert.equal(JSON.parse(block.text).blockedReason, r8.events.at(-1).reason);
  assert.equal(r8.events.at(-1).payload.attempt, 3, 'payload 记录第 3 次重规划尝试被拒');
  assert.equal(r8.events.at(-1).payload.resetAttempt, 3);
  assert.equal(r8.events.at(-1).payload.resetCount, 2);
  assert.ok(r8.gaps.some((g) => g.code === 'plan-blocked'));
  assert.ok(listPlans(db, { status: 'blocked' }).some((p) => p.id === planId));
  looseCheck(r8);

  // blocked 后：progress 拒绝；close / promote / assign 等写动作也拒绝。
  for (const [fn, args] of [
    [progressPlan, { planId }],
    [promotePlan, { planId, projectId: 'proj-x', reason: '立项' }],
    [addSlice, { planId, slice: selfSlice() }],
  ]) {
    const res = fn(db, args);
    assert.equal(res.ok, false);
    assert.match(res.reason, /blocked/);
  }
  const blockedClose = closePlan(db, { planId });
  assert.equal(blockedClose.ok, false);
  assert.match(blockedClose.reason, /blocked/);
  const afterBlocked = getPlan(db, planId);
  assert.equal(afterBlocked.plan.roundCount, 8, '被拒动作不改变计划');
  assert.equal(afterBlocked.plan.status, 'blocked');
  assert.equal(afterBlocked.gaps.filter((g) => g.code === 'plan-blocked').length, 1);
});

test('progress：max_rounds 轮次上限——未满足到上限即 blocked，satisfied=true 不受限，不误增 reset_count', (t) => {
  const db = memoryDb(t);
  // 负控：maxRounds=2。第 1 次 progress round=1 仍 active；第 2 次未 satisfied → blocked。
  const p1 = createPlan(db, {
    goal: '轮次上限负控', maxRounds: 2, maxStalls: 5, maxResets: 3,
    slices: [delegateSlice({ reviewer: 'rev-1' })],
  });
  const id1 = p1.plan.id;
  const sid1 = p1.slices[0].id;
  assert.equal(p1.plan.maxRounds, 2);
  const a1 = progressPlan(db, { planId: id1, satisfied: false, progressing: true, instruction: '第一轮', now: 1 });
  assert.equal(a1.ok, true, a1.reason);
  assert.equal(a1.blocked, false);
  assert.equal(a1.replanned, false);
  assert.equal(a1.plan.roundCount, 1);
  assert.equal(a1.plan.status, 'active');
  assert.equal(a1.events.at(-1).kind, 'progress');
  assert.equal(a1.plan.progress.satisfied, false);

  const a2 = progressPlan(db, { planId: id1, satisfied: false, progressing: true, nextActor: 'lead', now: 2 });
  assert.equal(a2.ok, true, a2.reason);
  assert.equal(a2.action, 'progress');
  assert.equal(a2.blocked, true);
  assert.equal(a2.replanned, false);
  assert.equal(a2.plan.roundCount, 2);
  assert.equal(a2.plan.status, 'blocked');
  assert.equal(a2.plan.revision, 1, '轮次上限阻塞不是 replan，revision 不增');
  assert.equal(a2.plan.resetCount, 0, '轮次上限阻塞不消耗重规划次数');
  assert.equal(a2.plan.stallCount, 0);
  const blockEv = a2.events.at(-1);
  const [notice] = workflowTool(db).projectContent({}, { isError: false, value: a2 });
  assert.equal(JSON.parse(notice.text).blockedReason, blockEv.reason);
  assert.equal(blockEv.kind, 'blocked');
  assert.equal(blockEv.payload.reason, '达到轮次上限');
  assert.equal(blockEv.payload.round, 2);
  assert.equal(blockEv.payload.maxRounds, 2);
  assert.equal(a2.plan.progress.satisfied, false);
  assert.equal(a2.plan.progress.round, 2);
  assert.ok(a2.gaps.some((g) => g.code === 'plan-blocked'));
  assert.ok(listPlans(db, { status: 'blocked' }).some((p) => p.id === id1));
  looseCheck(a2);

  // blocked 后其它动作保持拒绝，且不改动计划。
  for (const [fn, args, pattern] of [
    [progressPlan, { planId: id1 }, /blocked/],
    [assignSlice, { planId: id1, sliceId: sid1, assigneeKind: 'seat', assigneeRef: 'dev-1', reviewer: 'rev-1' }, /blocked/],
    [addSlice, { planId: id1, slice: selfSlice() }, /blocked/],
    [promotePlan, { planId: id1, projectId: 'proj-x', reason: '立项' }, /blocked/],
    [closePlan, { planId: id1 }, /blocked/],
  ]) {
    const res = fn(db, args);
    assert.equal(res.ok, false, `${fn.name} 在 blocked 后应拒绝`);
    assert.match(res.reason, pattern);
  }
  assert.equal(getPlan(db, id1).plan.roundCount, 2);
  assert.equal(getPlan(db, id1).plan.status, 'blocked');

  // 正控：satisfied=true 的轮次不受 max_rounds 限制（即使 round_count 已到/超过上限）。
  const p2 = createPlan(db, {
    goal: 'satisfied 轮次豁免', maxRounds: 2, maxStalls: 5, maxResets: 3, slices: [selfSlice()],
  });
  const id2 = p2.plan.id;
  const b1 = progressPlan(db, { planId: id2, satisfied: false, progressing: true });
  assert.equal(b1.plan.status, 'active');
  assert.equal(b1.plan.roundCount, 1);
  const b2 = progressPlan(db, { planId: id2, satisfied: true, progressing: true });
  assert.equal(b2.ok, true, b2.reason);
  assert.equal(b2.blocked, false, 'round=2 但 satisfied=true，不触发轮次上限');
  assert.equal(b2.replanned, false);
  assert.equal(b2.plan.roundCount, 2);
  assert.equal(b2.plan.status, 'active');
  assert.equal(b2.events.at(-1).kind, 'progress');
  const b3 = progressPlan(db, { planId: id2, satisfied: true, progressing: true });
  assert.equal(b3.blocked, false, 'round=3 > maxRounds，但 satisfied=true 继续豁免');
  assert.equal(b3.plan.roundCount, 3);
  assert.equal(b3.plan.status, 'active');
  const b4 = progressPlan(db, { planId: id2, satisfied: false, progressing: true });
  assert.equal(b4.ok, true, b4.reason);
  assert.equal(b4.blocked, true, 'round=4 未满足即 blocked');
  assert.equal(b4.replanned, false);
  assert.equal(b4.plan.roundCount, 4);
  assert.equal(b4.plan.status, 'blocked');
  assert.equal(b4.plan.resetCount, 0);
  assert.equal(b4.events.at(-1).payload.reason, '达到轮次上限');
  looseCheck(b4);

  // 边界：maxRounds=1，首轮未满足即 blocked。
  const p3 = createPlan(db, { goal: 'maxRounds=1', maxRounds: 1, slices: [selfSlice()] });
  const c1 = progressPlan(db, { planId: p3.plan.id, satisfied: false, progressing: true });
  assert.equal(c1.ok, true, c1.reason);
  assert.equal(c1.blocked, true);
  assert.equal(c1.plan.roundCount, 1);
  assert.equal(c1.plan.status, 'blocked');
  assert.equal(c1.plan.resetCount, 0);
  assert.equal(c1.events.at(-1).payload.reason, '达到轮次上限');

  // 判定优先级：同一轮同时达到 max_stalls 与 max_rounds，按轮次上限阻塞，不虚增 reset_count/revision。
  const p4 = createPlan(db, {
    goal: '轮次上限优先于停滞重规划', maxRounds: 2, maxStalls: 2, maxResets: 5, slices: [selfSlice()],
  });
  const id4 = p4.plan.id;
  const d1 = progressPlan(db, { planId: id4, inLoop: true, progressing: true });
  assert.equal(d1.plan.status, 'active');
  assert.equal(d1.plan.stallCount, 1);
  assert.equal(d1.plan.roundCount, 1);
  const d2 = progressPlan(db, { planId: id4, inLoop: true, progressing: true });
  assert.equal(d2.ok, true, d2.reason);
  assert.equal(d2.blocked, true);
  assert.equal(d2.replanned, false);
  assert.equal(d2.plan.status, 'blocked');
  assert.equal(d2.plan.roundCount, 2);
  assert.equal(d2.plan.resetCount, 0, '轮次上限阻塞不消耗 reset_count');
  assert.equal(d2.plan.revision, 1);
  assert.equal(d2.events.at(-1).kind, 'blocked');
  assert.equal(d2.events.at(-1).payload.reason, '达到轮次上限');
  looseCheck(d2);
});

test('promote：active 必填 projectId/reason；promoted 后 close 直接 done 并记录 closed', (t) => {
  const db = memoryDb(t);
  const plan = createPlan(db, { goal: '从计划到项目', slices: [delegateSlice()] });
  const planId = plan.plan.id;
  assert.equal(promotePlan(db, { planId, projectId: 'proj-1' }).ok, false);
  assert.equal(promotePlan(db, { planId, reason: '需要项目化跟进' }).ok, false);
  assert.equal(promotePlan(db, { planId: 'wp_missing', projectId: 'proj-1', reason: '理由' }).ok, false);
  assert.equal(promotePlan(db, { planId, projectId: 'proj-1', reason: '   ' }).ok, false);

  const promoted = promotePlan(db, { planId, projectId: 'proj-1', reason: '多阶段跨会话，立项跟踪', now: 5000 });
  assert.equal(promoted.ok, true, promoted.reason);
  assert.equal(promoted.plan.status, 'promoted');
  assert.equal(promoted.plan.projectId, 'proj-1');
  assert.equal(promoted.plan.updatedAt, 5000);
  const ev = promoted.events.at(-1);
  assert.equal(ev.kind, 'promoted');
  assert.equal(ev.payload.projectId, 'proj-1');
  assert.equal(ev.payload.reason, '多阶段跨会话，立项跟踪');
  assert.equal(promotePlan(db, { planId, projectId: 'proj-2', reason: '重复立项' }).ok, false);
  assert.equal(addSlice(db, { planId, slice: selfSlice() }).ok, false);
  assert.equal(progressPlan(db, { planId }).ok, false);
  assert.equal(escalateSlice(db, { planId, sliceId: plan.slices[0].id, toRoute: 'self', trigger: 't', reason: 'r', m0Reason: 'm' }).ok, false);
  assert.equal(completeSlice(db, { planId, sliceId: plan.slices[0].id, reviewer: 'x', resultRef: 'r', evidence: 'e' }).ok, false);

  const closed = closePlan(db, { planId, reason: '项目已接手' });
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.alreadyClosed, false);
  assert.equal(closed.plan.status, 'done');
  assert.equal(closed.events.at(-1).kind, 'closed');
  assert.equal(closed.events.at(-1).payload.from, 'promoted');
  assert.equal(closed.events.at(-1).reason, '项目已接手');
  const again = closePlan(db, { planId });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyClosed, true);
  assert.equal(again.events.filter((e) => e.kind === 'closed').length, 1);
  looseCheck(closed);
});

test('workflowTool：仅根 Lead 可用；output.render 产出宿主 content 数组（文本为合法 JSON）；snake/camel 入参都接受', async (t) => {
  const db = memoryDb(t);
  const tool = workflowTool(db);
  assert.equal(tool.name, 'work_plan');
  assert.match(tool.description, /只允许根 Lead 可用|仅根 Lead 可用/);
  assert.ok(tool.description.includes('工作路由'));
  assert.deepEqual(tool.parameters.properties.action.enum, WORKFLOW_ACTIONS);
  assert.deepEqual(tool.parameters.required, ['action']);
  assert.equal(tool.output.schema.type, 'object');
  assert.equal(typeof tool.output.render, 'function');

  // 非 root / 无身份被拒，且不落库
  for (const who of [CHILD, {}, { agent: { session: { id: 'x', header: { origin: 'subagent' } } } }, undefined, null]) {
    for (const action of ['plan', 'show', 'list', 'assign', 'progress', 'close']) {
      const res = await tool.execute({
        action, goal: '不应写入', plan_id: 'wp_x',
        slices: [{ title: 'x', route: 'self', m0_reason: 'y' }],
      }, who);
      assert.equal(res.ok, false);
      assert.equal(res.action, action);
      assert.match(res.reason, /根 Lead/);
      assert.match(res.reason, /只允许/);
      looseCheck(res);
    }
  }
  assert.deepEqual(listPlans(db), [], '被拒的调用不得写库');

  // root：plan（snake_case 入参）
  const planned = await tool.execute({
    action: 'plan',
    goal: '工具层走完整链路',
    slices: [{
      title: '实现工具切片', route: 'delegate', deliverable: '代码', write_scope: 'src/a.js',
      acceptance: '测试绿', required_role: 'dev', reviewer: 'rev-1',
    }],
  }, ROOT);
  assert.equal(planned.ok, true, planned.reason);
  assert.equal(planned.action, 'plan');
  assert.match(planned.planId, /^wp_/);
  assert.equal(planned.plan.id, planned.planId);
  assert.equal(planned.plan.rootSessionId, 'session-fixture-root-lead');
  assert.equal(planned.plan.root_session_id, 'session-fixture-root-lead');
  const planId = planned.planId;
  const sliceId = planned.slices[0].id;
  assert.match(sliceId, /^ws_/);
  assert.deepEqual(planned.gaps.map((g) => g.code), ['delegate-unassigned']);
  looseCheck(planned);
  // 宿主工具结果契约：render 必须返回内容块数组；返回裸字符串会在 post-execute 钩子
  // （dsh-spill-policy: content.some(...)）抛 "content.some is not a function"。
  const rendered = tool.output.render({}, planned);
  assert.ok(Array.isArray(rendered), 'output.render 必须返回内容块数组，不能返回裸字符串');
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.equal(typeof rendered[0].text, 'string');
  assert.deepEqual(JSON.parse(rendered[0].text), planned);
  const receipt = (value) => tool.projectContent({}, { isError: false, value });
  const summary = JSON.parse(receipt(planned)[0].text);
  assert.equal(summary.planId, planId);
  assert.equal(summary.slices[0].id, sliceId);
  assert.deepEqual(summary.gaps, planned.gaps);
  assert.ok(!('events' in summary) && !('write_scope' in summary.slices[0]));
  assert.equal(summary.slices[0].writeScope, planned.slices[0].writeScope);
  assert.ok(planned.events.length > 0, '投影不能裁剪原始账本');
  assert.equal(tool.projectContent({}, { isError: true }), undefined);
  assert.equal(receipt({ ok: false, action: 'plan', reason: 'invalid' }), undefined);
  assert.doesNotThrow(() => rendered.some((block) => block.type === 'image'),
    '宿主会对 render 的返回值调用 .some()');

  // add_slice：self 平铺 snake_case，assignee_ref 取宿主 callerSessionId
  const added = await tool.execute({
    action: 'add_slice', plan_id: planId, title: 'Lead 自验切片', route: 'self', m0_reason: '收尾自验',
  }, ROOT);
  assert.equal(added.ok, true, added.reason);
  assert.equal(added.action, 'add_slice');
  assert.equal(added.slice.assigneeKind, 'lead');
  assert.equal(added.slice.assigneeRef, 'session-fixture-root-lead');
  assert.equal(JSON.parse(receipt(added)[0].text).sliceId, added.slice.id);

  // show/list
  const shown = await tool.execute({ action: 'show', planId }, ROOT);
  assert.equal(shown.ok, true, shown.reason);
  assert.equal(shown.action, 'show');
  assert.equal(shown.plan.id, planId);
  assert.equal(shown.slices.length, 2);
  assert.equal(shown.events.length >= 2, true);
  assert.equal(Array.isArray(shown.gaps), true);
  assert.equal(receipt(shown), undefined, 'show 保留完整记录');
  looseCheck(shown);
  const missingId = await tool.execute({ action: 'show', plan_id: 'wp_missing' }, ROOT);
  assert.equal(missingId.ok, false);
  assert.equal(missingId.action, 'show');
  assert.match(missingId.reason, /不存在/);
  assert.equal((await tool.execute({ action: 'show' }, ROOT)).ok, false);

  const listed = await tool.execute({ action: 'list', limit: 5 }, ROOT);
  assert.equal(listed.ok, true);
  assert.equal(listed.action, 'list');
  const [entry] = JSON.parse(receipt(listed)[0].text).plans;
  assert.equal(entry.id, planId);
  assert.deepEqual(entry.gaps, listed.plans[0].gaps);
  assert.equal(entry.slices[0].writeScope, 'src/a.js');
  assert.equal(entry.slices[0].intentId, null);
  assert.equal(entry.slices[1].id, added.slice.id);
  assert.ok(!('write_scope' in entry.slices[0]) && !('root_session_id' in entry));
  assert.equal(listed.plans[0].slices[0].write_scope, 'src/a.js', '原始结果仍有兼容别名');
  const empty = await tool.execute({ action: 'list', status: 'done' }, ROOT);
  assert.equal(receipt(empty), undefined, '空列表的说明原样保留');
  assert.equal(listed.plans.length, 1);
  assert.equal(listed.plans[0].id, planId);
  assert.equal(listed.plans[0].slices.length, 2);
  assert.equal(Array.isArray(listed.plans[0].gaps), true);
  looseCheck(listed);
  const badStatus = await tool.execute({ action: 'list', status: "active' OR 1=1--" }, ROOT);
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.reason, /未知 status/);
  const badAction = await tool.execute({ action: 'drop_table' }, ROOT);
  assert.equal(badAction.ok, false);
  assert.match(badAction.reason, /未知 action/);

  // assign → complete → close（camelCase 入参）
  const assigned = await tool.execute({
    action: 'assign', planId, sliceId, assigneeKind: 'seat', assigneeRef: 'dev-1', intentId: 'intent-tool',
  }, ROOT);
  assert.equal(assigned.ok, true, assigned.reason);
  assert.equal(assigned.action, 'assign');
  assert.equal(assigned.slice.status, 'in_progress');
  assert.equal(assigned.slice.reviewer, 'rev-1');
  assert.equal(assigned.slice.intentId, 'intent-tool');
  const update = JSON.parse(receipt(assigned)[0].text);
  assert.equal(update.slice.intentId, 'intent-tool');
  assert.equal(update.slice.reviewer, 'rev-1');
  assert.equal(update.remaining, 2);
  assert.deepEqual(update.gaps, assigned.gaps);
  assert.ok(!('slices' in update), '单片回执不应重发其他切片的判据和证据');
  assert.equal(assigned.slices.length, 2, '原始账本不受模型回执影响');
  assert.equal(assignSlice(db, { planId, sliceId, assignee_kind: 'seat', assignee_ref: 'dev-1' }).ok, true, 'camel/snake 混用也接受');
  // 该切片重新派单并完成
  const completed = await tool.execute({
    action: 'complete', planId, sliceId, reviewer: 'rev-1', resultRef: 'docs/out.md', evidence: '测试输出全绿',
  }, ROOT);
  assert.equal(completed.ok, true, completed.reason);
  assert.equal(completed.action, 'complete');
  assert.equal(completed.slice.status, 'done');
  const proof = JSON.parse(receipt(completed)[0].text);
  assert.equal(proof.remaining, 1);
  assert.equal(proof.slice.evidence, '测试输出全绿');
  assert.equal(proof.slice.resultRef, 'docs/out.md');
  // self 切片仍需证据
  const selfId = added.slice.id;
  assert.equal((await tool.execute({ action: 'complete', planId, sliceId: selfId, evidence: '' }, ROOT)).ok, false);
  const selfDone = await tool.execute({ action: 'complete', planId, sliceId: selfId, evidence: '自验命令输出' }, ROOT);
  assert.equal(selfDone.ok, true, selfDone.reason);
  const closed = await tool.execute({ action: 'close', planId }, ROOT);
  assert.equal(closed.ok, true, closed.reason);
  assert.equal(closed.action, 'close');
  assert.equal(closed.plan.status, 'done');
  looseCheck(closed);

  // progress / fallback / promote / escalate 经工具层走通基本分支
  const p2 = await tool.execute({
    action: 'plan', goal: '工具层其余动作', slices: [delegateSlice()],
    max_stalls: 1, max_resets: 1,
  }, ROOT);
  assert.equal(p2.ok, true, p2.reason);
  const pid2 = p2.planId;
  const sid2 = p2.slices[0].id;
  const p2self = await tool.execute({ action: 'add_slice', planId: pid2, slice: selfSlice() }, ROOT);
  assert.equal(p2self.ok, true, p2self.reason);
  const fb = await tool.execute({
    action: 'fallback', planId: pid2, sliceId: sid2, reason: '承接者不可用，Lead 临时兜底', approvedBy: 'owner-2',
  }, ROOT);
  assert.equal(fb.ok, true, fb.reason);
  assert.equal(fb.slice.assigneeKind, 'lead');
  assert.equal(fb.slice.assigneeRef, 'session-fixture-root-lead', '工具层 fallback 的执行者记宿主 callerSessionId');
  assert.equal(fb.events.at(-1).payload.approvedBy, 'owner-2');
  assert.equal(fb.events.at(-1).payload.executor, 'session-fixture-root-lead');
  assert.ok(fb.gaps.some((g) => g.code === 'reviewer-missing'));
  const prog = await tool.execute({ action: 'progress', planId: pid2, in_loop: true, next_actor: 'lead' }, ROOT);
  assert.equal(prog.ok, true, prog.reason);
  assert.equal(prog.replanned, true, 'max_stalls=1 时首轮停滞即触发重规划；reset_count=1 未超过 max_resets=1');
  assert.equal(prog.blocked, false);
  assert.equal(prog.plan.stallCount, 0);
  assert.equal(prog.plan.resetCount, 1);
  assert.equal(prog.plan.revision, 3, '创建 r1 → add_slice r2 → 触发重规划 r3');
  assert.equal(prog.events.at(-1).kind, 'replanned');
  const prog2 = await tool.execute({ action: 'progress', planId: pid2, in_loop: true }, ROOT);
  assert.equal(prog2.ok, true, prog2.reason);
  assert.equal(prog2.replanned, false);
  assert.equal(prog2.blocked, true, 'max_stalls=1, max_resets=1：第二次尝试（attempt=2>1）→ blocked');
  assert.equal(prog2.plan.resetCount, 1, '触发 blocked 的尝试不写入 reset_count');
  assert.equal(prog2.events.at(-1).payload.attempt, 2);
  assert.equal(prog2.events.at(-1).payload.resetCount, 1);
  assert.equal(prog2.plan.status, 'blocked');
  assert.equal(prog2.events.at(-1).kind, 'blocked');
  const prog3 = await tool.execute({ action: 'progress', planId: pid2 }, ROOT);
  assert.equal(prog3.ok, false, 'blocked 后 progress 被拒');
  const closeBlocked = await tool.execute({ action: 'close', planId: pid2 }, ROOT);
  assert.equal(closeBlocked.ok, false);
  looseCheck(closeBlocked);

  const p3 = await tool.execute({
    action: 'plan', goal: '工具层 escalate/promote', slices: [selfSlice()], profile: 'strict',
  }, ROOT);
  assert.equal(p3.ok, true, p3.reason);
  const pid3 = p3.planId;
  const sid3 = p3.slices[0].id;
  const es = await tool.execute({
    action: 'escalate', planId: pid3, sliceId: sid3, toRoute: 'delegate', trigger: 'scope',
    reason: '范围扩大', requiredRole: 'dev', deliverable: '补丁', writeScope: 'src/x.js', acceptance: '测试绿',
  }, ROOT);
  assert.equal(es.ok, true, es.reason);
  assert.equal(es.plan.revision, 2);
  assert.equal(es.events.at(-1).kind, 'escalated');
  const pr = await tool.execute({ action: 'promote', planId: pid3, projectId: 'proj-tool', reason: '立项跟进' }, ROOT);
  assert.equal(pr.ok, true, pr.reason);
  assert.equal(pr.plan.status, 'promoted');
  assert.equal(pr.plan.projectId, 'proj-tool');
  looseCheck(pr);
});

test('planGaps 直接调用：接受映射对象/行对象，逐类缺口码与 plan-blocked', () => {
  const slices = [
    { id: 'ws_1', title: '缺 M0', route: 'self', status: 'planned' },
    { id: 'ws_2', title: '缺承接者与评审', route: 'delegate', status: 'planned' },
    {
      id: 'ws_3', title: '自评', route: 'delegate', status: 'in_progress',
      assignee_ref: 'same', reviewer: 'same',
    },
    {
      id: 'ws_4', title: 'fallback 缺评审', route: 'delegate', status: 'in_progress',
      assignee_kind: 'lead', fallback_reason: 'Lead 兜底', assignee_ref: 'approver',
    },
    {
      id: 'ws_5', title: 'fallback reviewer=lead', route: 'delegate', status: 'in_progress',
      assignee_kind: 'lead', fallback_reason: 'Lead 兜底', assignee_ref: 'approver', reviewer: 'lead',
    },
    {
      id: 'ws_6', title: 'fallback reviewer=执行者', route: 'delegate', status: 'in_progress',
      assignee_kind: 'lead', fallback_reason: 'Lead 兜底', assignee_ref: 'approver', reviewer: 'approver',
    },
    {
      id: 'ws_7', title: '合法 fallback', route: 'delegate', status: 'in_progress',
      assignee_kind: 'lead', fallback_reason: 'Lead 兜底', assignee_ref: 'approver', reviewer: 'independent',
    },
    { id: 'ws_8', title: '阻塞切片', route: 'self', m0_reason: '小改', status: 'blocked' },
  ];
  const gaps = planGaps({ status: 'blocked' }, slices);
  const codesOf = (id) => gaps.filter((g) => g.slice_id === id).map((g) => g.code);
  assert.deepEqual(codesOf('ws_1'), ['m0-reason-missing']);
  assert.deepEqual(codesOf('ws_2'), ['delegate-unassigned', 'reviewer-missing']);
  assert.deepEqual(codesOf('ws_3'), ['reviewer-is-author']);
  assert.deepEqual(codesOf('ws_4'), ['reviewer-missing']);
  assert.deepEqual(codesOf('ws_5'), ['reviewer-is-author']);
  assert.deepEqual(codesOf('ws_6'), ['reviewer-is-author']);
  assert.deepEqual(codesOf('ws_7'), []);
  assert.deepEqual(codesOf('ws_8'), ['slice-blocked']);
  assert.deepEqual(gaps.filter((g) => g.slice_id === null).map((g) => g.code), ['plan-blocked']);
  assert.deepEqual(planGaps({ status: 'active' }, slices.filter((s) => s.id === 'ws_7')), []);
  assert.ok(gaps.every((g) => typeof g.text === 'string' && g.text.length > 0));
});

test('恶意/边界输入：引号与注入串安全落库或返回可读失败，不崩溃', (t) => {
  const db = memoryDb(t);
  const goal = `目标'); DROP TABLE b_work_plans; --`;
  const created = createPlan(db, {
    goal,
    slices: [delegateSlice({ title: `切片 "quoted" ' OR 1=1--`, reviewer: 'rev "x"' })],
  });
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.plan.goal, goal);
  const fetched = getPlan(db, created.plan.id);
  assert.equal(fetched.ok, true);
  assert.equal(fetched.plan.goal, goal);
  assert.equal(fetched.slices[0].title, `切片 "quoted" ' OR 1=1--`);
  assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name='b_work_plans'").get(), '注入串不得删表');

  // 非字符串/奇怪参数均返回 {ok:false, reason}
  for (const res of [
    createPlan(db, null),
    createPlan(db, { goal: ['x'], slices: [selfSlice()] }),
    createPlan(db, { goal: 'slices 含非对象', slices: [null] }),
    addSlice(db, null),
    assignSlice(db, { planId: created.plan.id, sliceId: created.slices[0].id, assigneeKind: { x: 1 }, assigneeRef: {} }),
    completeSlice(db, { planId: "__proto__", sliceId: "constructor" }),
    promotePlan(db, { planId: created.plan.id, projectId: { x: 1 }, reason: ['r'] }),
    closePlan(db, { planId: 12345 }),
    getPlan(db, null),
  ]) {
    assert.equal(res.ok, false);
    assert.equal(typeof res.reason, 'string');
    assert.ok(res.reason.length > 0);
  }
  // 坏 now 回落为当前时间，仍可创建
  const fallbackNow = createPlan(db, { goal: '坏时间回落', slices: [selfSlice()], now: { a: 1 } });
  assert.equal(fallbackNow.ok, true, fallbackNow.reason);
  assert.ok(Number.isInteger(fallbackNow.plan.createdAt) && fallbackNow.plan.createdAt > 0);
  looseCheck(fallbackNow);
});

test('cancelPlan：作废未完成计划须给 reason、只作废 active/blocked、不改切片状态、幂等且不覆盖 done', async (t) => {
  const { cancelPlan } = await import('../src/workflow.js');
  const db = memoryDb(t);
  try {
    const mk = createPlan(db, {
      goal: '待作废计划甲', profile: 'standard', actor: 'lead',
      slices: [
        { title: '片一', route: 'self', m0_reason: '小改' },
        { title: '片二', route: 'self', m0_reason: '小改二' },
      ],
    });
    assert.equal(mk.ok, true, mk.reason);
    const pid = mk.planId ?? mk.plan?.id;

    const noReason = cancelPlan(db, { planId: pid, actor: 'lead' });
    assert.equal(noReason.ok, false);
    assert.match(noReason.reason, /reason/);
    assert.equal(getPlan(db, pid).plan.status, 'active');

    const c1 = cancelPlan(db, { planId: pid, reason: '方向调整，旧计划作废', actor: 'lead' });
    assert.equal(c1.ok, true, c1.reason);
    assert.equal(c1.plan.status, 'cancelled');
    assert.equal(c1.slices.filter((s) => s.status === 'done').length, 0, '作废计划不得把未完成切片标成 done');
    const ev = db.prepare("SELECT kind, reason FROM b_work_route_events WHERE plan_id = ? AND kind = 'cancelled'").all(pid);
    assert.equal(ev.length, 1);
    assert.match(ev[0].reason, /方向调整/);

    const c2 = cancelPlan(db, { planId: pid, reason: '重复作废', actor: 'lead' });
    assert.equal(c2.ok, true);
    assert.equal(c2.alreadyCancelled, true, '重复作废幂等返回 alreadyCancelled');

    assert.equal(closePlan(db, { planId: pid, actor: 'lead' }).ok, false, '已作废计划不能走 closePlan 变 done');
    assert.ok(listPlans(db, { status: 'cancelled' }).some((p) => p.id === pid), 'listPlans 可按 cancelled 过滤');

    const okPlan = createPlan(db, {
      goal: '先完成再测试不可作废', profile: 'standard', actor: 'lead',
      slices: [{ title: '单片', route: 'self', m0_reason: '小改' }],
    });
    const pid2 = okPlan.planId ?? okPlan.plan?.id;
    const sc = getPlan(db, pid2).slices[0].id;
    const comp = completeSlice(db, { planId: pid2, sliceId: sc, evidence: '自验通过' });
    assert.equal(comp.ok, true, comp.reason);
    assert.equal(closePlan(db, { planId: pid2, actor: 'lead', reason: '完成关账' }).ok, true);
    const afterDone = cancelPlan(db, { planId: pid2, reason: '想作废已完成', actor: 'lead' });
    assert.equal(afterDone.ok, false, 'done 计划不可被作废改写历史');
    assert.equal(getPlan(db, pid2).plan.status, 'done');
  } finally { db.close(); }
});

test('work_plan 工具入口 action=cancel：仅根 Lead 可调，缺 reason 拒绝，正常作废返回 content 文本可读', async (t) => {
  const db = memoryDb(t);
  try {
    const tool = workflowTool(db);
    assert.ok(tool.parameters.properties.action.enum.includes('cancel'));
    assert.ok(tool.parameters.properties.status.description.includes('cancelled'));

    const planned = await tool.execute({
      action: 'plan', goal: '工具层作废链路测试',
      slices: [{ title: '未完成切片', route: 'self', m0_reason: '改一行' }],
    }, ROOT);
    const pid = planned.planId ?? planned.plan?.id;
    assert.equal(planned.ok, true, planned.reason);

    const subDenied = await tool.execute({ action: 'cancel', plan_id: pid, reason: '子代理想作废' }, CHILD);
    assert.equal(subDenied.ok, false);
    assert.match(subDenied.reason, /根 Lead/);

    const noWhy = await tool.execute({ action: 'cancel', plan_id: pid }, ROOT);
    assert.equal(noWhy.ok, false);
    assert.match(noWhy.reason, /reason/);

    const doneCancel = await tool.execute({ action: 'cancel', plan_id: pid, reason: '确认作废' }, ROOT);
    assert.equal(doneCancel.ok, true, doneCancel.reason);
    assert.equal(doneCancel.plan.status, 'cancelled');

    const listed = await tool.execute({ action: 'list', status: 'cancelled' }, ROOT);
    assert.equal(listed.ok, true);
    assert.ok(listed.plans.some((p) => p.id === pid));
  } finally { db.close(); }
});
