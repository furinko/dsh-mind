/**
 * 核心冒烟：用内存库确认 v3 的核心路径与当前返回契约，由 npm test/CI 统一执行。
 * 也可单独运行：node scripts/smoke.mjs
 *
 * 所有预期都用硬断言校验；任何 write 被拒或结果变形都会非零退出，
 * 最后的 SMOKE OK 只会在全部断言通过且数据库成功关闭后输出。
 */
import assert from 'node:assert/strict';
import { openIndex, stats, catalog } from '../src/db.js';
import { write, supersede } from '../src/memory.js';
import { recall } from '../src/recall.js';
import { headlines, renderHeadlines } from '../src/headlines.js';
import { maturity } from '../src/maturity.js';
import { openSeat } from '../src/org.js';
import { openProject } from '../src/projects.js';
import { executeDiscussion } from '../src/discussions.js';
import { listDiscussionEntries } from '../src/discussion-store.js';
import { createRoomService } from '../src/room.js';

const db = openIndex(':memory:');
let roomService = null;
const lookup = (id) => db.prepare('SELECT state, outcome FROM b_items WHERE id = ?').get(id);

/** 先确认写入成功，再允许调用方使用 id；拒绝原因必须直接成为失败信息。 */
function mustWrite(input) {
  const result = write(db, input);
  assert.equal(result.ok, true, `${input.title} 写入被拒：${result.reason ?? '未知原因'}`);
  assert.equal(typeof result.id, 'string', `${input.title} 成功写入必须返回 id`);
  assert.ok(result.id, `${input.title} 返回的 id 不能为空`);
  return result;
}

try {
  // ① 批量写入（标题层要 ≥8 条才走 titles 模式）。
  for (let i = 0; i < 10; i++) {
    mustWrite({
      kind: 'fact',
      title: `项目约定第${i}条测试规则`,
      sourceType: 'verified',
      evidence: '跑过一遍确认',
      ifWrong: '这条规则不成立时会改变对应测试行为',
      scope: 'project:gameX',
      supports: [],
    });
  }
  const initialStats = stats(db);
  const initialCatalog = catalog(db);
  assert.equal(initialStats.items, 10);
  assert.equal(initialStats.active, 10);
  assert.deepEqual(initialCatalog, [{ scope: 'project:gameX', n: 10 }]);
  console.log('[1] stats', initialStats);
  console.log('[2] catalog', initialCatalog);

  // ② 成熟度：两条显式 supports 证据边 → concluded。
  const a = mustWrite({
    kind: 'preference', title: '用户偏好先给结论',
    sourceType: 'user-stated', evidence: '先说结论',
    ifWrong: '回复时会先展开背景再给出结论', supports: [],
  });
  const b = mustWrite({
    kind: 'preference', title: '用户不喜欢被反问确认',
    sourceType: 'user-stated', evidence: '别问了直接做',
    ifWrong: '信息足够时会先反问而不是继续执行', supports: [],
  });
  const evidenceEdges = [
    { id: a.id, polarity: 'supports' },
    { id: b.id, polarity: 'supports' },
  ];
  const c = mustWrite({
    kind: 'preference', title: '用户偏好简短回复且不要反问',
    sourceType: 'inferred', evidence: '多次观察所得',
    ifWrong: '回复时会改成长篇展开并优先反问',
    supports: [], derivedFrom: evidenceEdges,
  });
  const rowC = db.prepare('SELECT * FROM b_items WHERE id = ?').get(c.id);
  assert.ok(rowC, '成功写入的结论必须能按 id 取回');
  assert.deepEqual(JSON.parse(rowC.derived_from), evidenceEdges, '证据边必须保留显式 polarity');
  const concluded = maturity(rowC, lookup);
  assert.deepEqual(concluded, { stage: 'concluded', because: 'ok' });
  console.log('[3] maturity(2 条 supports 边)', concluded);

  // ③ 结论被负结果推翻后必须降级，不能只打印期望值。
  const changed = db.prepare("UPDATE b_items SET outcome = 'failure' WHERE id = ?").run(c.id);
  assert.equal(Number(changed.changes), 1);
  const rowC2 = db.prepare('SELECT * FROM b_items WHERE id = ?').get(c.id);
  const refuted = maturity(rowC2, lookup);
  assert.deepEqual(refuted, { stage: 'observed', because: 'refuted' });
  console.log('[4] maturity(结论 outcome=failure)', refuted);

  // ④ 标题层：词面充足，且命中词确实回给调用方。
  const h1 = headlines(db, { query: '项目约定', viewer: { member: 'gameX/art', projects: ['gameX'] } });
  assert.equal(h1.mode, 'titles');
  assert.ok(h1.items.length >= 8, `标题层至少应有 8 条，实际 ${h1.items.length}`);
  assert.ok(h1.items[0].hits.includes('项目约定'), '首条必须带查询命中词');
  console.log('[5] headlines mode', h1.mode, '条数', h1.items.length);
  console.log('    首条 hits:', JSON.stringify(h1.items[0].hits));

  // ⑤ 标题层：无词可匹配 → 坐标系，渲染结果也必须包含分布。
  const h2 = headlines(db, { query: '继续', viewer: { member: 'lead', projects: ['gameX'] } });
  assert.equal(h2.mode, 'vocab');
  assert.equal(h2.lexicalError, undefined);
  assert.ok(h2.vocab.dist.type.length > 0, '坐标系必须给出类型分布');
  const rendered = renderHeadlines(h2);
  assert.match(rendered, /## 我的记忆分布/);
  assert.match(rendered, /类型：/);
  console.log('[6] headlines("继续") mode', h2.mode);
  console.log(rendered);

  // ⑥ recall：命中正文、反事实与 missing 都是返回契约的一部分。
  const r = recall(db, { ids: [a.id, 'nope'] });
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].id, a.id);
  assert.equal(r.items[0].ifWrong, '回复时会先展开背景再给出结论');
  assert.equal(r.items[0].stage, 'observed');
  assert.deepEqual(r.missing, ['nope']);
  console.log('[7] recall 条数', r.items.length, 'missing', JSON.stringify(r.missing));

  // ⑦ supersede：继承 scope/supports，旧条只转状态不删除；证据与取代关系分开保存。
  const s = supersede(db, a.id, {
    kind: 'preference', title: '用户要求先说结论再展开',
    sourceType: 'user-stated', evidence: '以后都先说结论',
    ifWrong: '回复时会先展开细节而不再先给结论', supports: [],
  });
  assert.equal(s.ok, true, `supersede 被拒：${s.reason ?? '未知原因'}`);
  assert.equal(typeof s.id, 'string');
  assert.equal(s.superseded, a.id);
  assert.equal(db.prepare('SELECT state FROM b_items WHERE id = ?').get(a.id).state, 'superseded');
  const replacement = db.prepare('SELECT scope_kind, scope_id, supports, derived_from FROM b_items WHERE id = ?').get(s.id);
  assert.ok(replacement, 'supersede 成功必须能取回新条');
  assert.equal(replacement.scope_kind, 'org');
  assert.equal(replacement.scope_id, '');
  assert.deepEqual(JSON.parse(replacement.supports), []);
  assert.deepEqual(JSON.parse(replacement.derived_from), [], '取代关系不能混进证据边');
  const supersedes = db.prepare(`
    SELECT from_id, to_id FROM b_edges
    WHERE from_id = ? AND to_id = ? AND kind = 'supersedes'
  `).get(a.id, s.id);
  assert.ok(supersedes, '旧条与新条必须有独立的 supersedes 图边');
  console.log('[8] supersede ok，旧条状态 superseded，新条 id', s.id);

  // ⑨ Project 群聊：统一门面经 roomService 写内存库；成员回合结束自动写回正文，seq/client_id/after 契约成立。
  openSeat(db, { seat_id: 'owner', post_id: 'plugin-eng', project_id: 'chatDemo' });
  openProject(db, { project_id: 'chatDemo', goal: '验证讨论 smoke', owner_seat_id: 'owner' });
  db.exec(`INSERT INTO b_evolve(key,value,updated_at) VALUES('posts.scanned',1,1),('skills.seen',1,1)
    ON CONFLICT(key) DO UPDATE SET value=1;
    INSERT INTO b_posts(post_id,status,skills,scanned_at) VALUES('plugin-eng','ok','[]',1)
    ON CONFLICT(post_id) DO NOTHING;`);

  let onTurnEnd = null;
  let eventSeq = 100;
  const started = [];
  roomService = createRoomService({
    db,
    bridge: {
      subscribe(handlers) { onTurnEnd = handlers.onTurnEnd; return () => { onTurnEnd = null; }; },
      async startSession(opts) {
        started.push(opts);
        return { childId: opts.childId, result: new Promise(() => {}) };
      },
      async continueSession() { return { messageId: 'smoke-continue' }; },
      async selectModel(childId, model) { return model; },
      interrupt() {},
      isBusy: () => false,
      defaultModel: () => ({ provider: 'smoke', model: 'smoke-model' }),
    },
    deps: {
      postNameFor: () => '插件工程',
      modelForSeat: () => ({ provider: 'smoke', model: 'smoke-model' }),
      hasSkills: () => true,
    },
  });
  roomService.attach();
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
      await roomService.whenDispatched('chatDemo');
    }
  };

  const caller = { sessionId: 'smoke-root', boardOwner: true };
  const env = { roomService };
  const posted = await executeDiscussion(db, {
    action: 'post', project_id: 'chatDemo', body: '讨论 smoke 持久化消息', client_id: 'smoke-post-1',
  }, env, caller);
  assert.equal(posted.ok, true, posted.reason);
  assert.equal(posted.entry.seq, 1);
  assert.equal(posted.created, true);
  await settle();
  assert.equal(started.length, 1, '默认接话人必须真实收到一次群聊子会话调用');

  const duplicate = await executeDiscussion(db, {
    action: 'post', project_id: 'chatDemo', body: '讨论 smoke 持久化消息', client_id: 'smoke-post-1',
  }, env, caller);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.entry.seq, 1);
  assert.equal(started.length, 1, 'client_id 重发不能重复写库或重复派席位');

  onTurnEnd({
    sessionId: started[0].childId, text: '收到 smoke 回复', reasonKind: 'completed',
    eventSeq: ++eventSeq, errorCode: null, httpStatus: null,
  });
  await settle();

  const timeline = await executeDiscussion(db, {
    action: 'list', project_id: 'chatDemo',
  }, env, caller);
  assert.equal(timeline.ok, true, timeline.reason);
  assert.deepEqual(timeline.items.filter((i) => i.kind === 'user' || i.kind === 'seat').map((i) => [i.kind, i.body]), [
    ['user', '讨论 smoke 持久化消息'],
    ['seat', '收到 smoke 回复'],
  ]);
  assert.ok(!timeline.items.some((i) => i.kind === 'dispatch' || i.kind === 'receipt'), '群聊不再产生工单卡');

  const tail = listDiscussionEntries(db, { projectId: 'chatDemo', after: 1 });
  assert.deepEqual(tail.entries.map((entry) => [entry.seq, entry.kind, entry.body]), [
    [2, 'message', '收到 smoke 回复'],
  ]);
  assert.equal(tail.nextAfter, 2);
  const emptyTail = listDiscussionEntries(db, { projectId: 'chatDemo', after: tail.nextAfter });
  assert.deepEqual(emptyTail.entries, []);
  assert.equal(emptyTail.nextAfter, 2);
  console.log('[9] 群聊用户+成员自动回写落库 seq=1..2，client_id 幂等不重复派单，after=2 增量为空');
} finally {
  if (roomService) roomService.dispose();
  db.close();
}

console.log('SMOKE OK');
