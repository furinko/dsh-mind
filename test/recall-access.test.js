import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { openSeat } from '../src/org.js';
import { recall } from '../src/recall.js';

const VIEWER = { member: 'art-p1', projects: ['repos'] };

function fresh() {
  const db = openIndex(':memory:');
  openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
  openSeat(db, { seat_id: 'other-p1', post_id: 'other-eng', project_id: 'repos' });
  return db;
}

function add(db, id, title, scope = 'org', over = {}) {
  const result = write(db, {
    id,
    kind: 'fact',
    title,
    body: title,
    scope,
    sourceType: 'verified',
    evidence: '核对过',
    supports: [],
    ifWrong: '可见范围会不同',
    ...over,
  });
  assert.equal(result.ok, true, result.reason);
  return result.id;
}

test('enforceScope 未传保持 ids 旧行为，显式开启才过滤；query 不新增 denied', () => {
  const db = fresh();
  try {
    const id = add(db, 'i_other_project', '另一项目正文', 'project:other', { body: '旧路径仍能直取' });
    const legacy = recall(db, { ids: [id], viewer: VIEWER });
    assert.equal(legacy.items[0].body, '旧路径仍能直取');
    assert.deepEqual(Object.keys(legacy), ['items'], '旧返回形状不多出 denied');

    assert.deepEqual(recall(db, { ids: [id], viewer: VIEWER, enforceScope: true }), {
      items: [], denied: [id],
    });
    assert.deepEqual(recall(db, {
      query: '另一项目', viewer: VIEWER, enforceScope: true,
    }), { items: [] }, 'query 仍走原有检索闸门，不把不可见项改报 denied');
  } finally { db.close(); }
});

test('root Lead 的 enforceScope 可读全组织项目、席位私有与岗位条目', () => {
  const db = fresh();
  try {
    const ids = [
      add(db, 'i_org', '组织公共条目'),
      add(db, 'i_lead_project', 'Lead 跨项目条目', 'project:other'),
      add(db, 'i_lead_seat', 'Lead 读另一席位私有', 'seat:repos/other-p1'),
      add(db, 'i_lead_post', 'Lead 读另一岗位经验', 'post:other-eng', { kind: 'lesson' }),
    ];
    const result = recall(db, {
      ids, viewer: { member: 'lead', projects: [], lead: true }, enforceScope: true,
    });
    assert.deepEqual(result.items.map((x) => x.id).sort(), [...ids].sort());
    assert.deepEqual(Object.keys(result), ['items']);
  } finally { db.close(); }
});

test('普通 viewer 只读所属项目，denied 与 missing 分别报告且不混合', () => {
  const db = fresh();
  try {
    const allowed = add(db, 'i_project_allowed', '本项目条目', 'project:repos');
    const denied = add(db, 'i_project_denied', '越权项目条目', 'project:other');
    const missing = 'i_project_missing';
    const result = recall(db, {
      ids: [denied, missing, allowed], viewer: VIEWER, enforceScope: true,
    });
    assert.deepEqual(result.items.map((x) => x.id), [allowed]);
    assert.deepEqual(result.denied, [denied]);
    assert.deepEqual(result.missing, [missing]);
    assert.ok(!result.denied.includes(missing) && !result.missing.includes(denied));
  } finally { db.close(); }
});

test('同一项目也不共享席位私有正文，只放行当前席位', () => {
  const db = fresh();
  try {
    const own = add(db, 'i_own_seat', '当前席位私有', 'seat:repos/art-p1');
    const other = add(db, 'i_other_seat', '另一席位私有', 'seat:repos/other-p1');
    const result = recall(db, { ids: [own, other], viewer: VIEWER, enforceScope: true });
    assert.deepEqual(result.items.map((x) => x.id), [own]);
    assert.deepEqual(result.denied, [other]);
  } finally { db.close(); }
});

test('岗位条目只放行当前席位所属岗位', () => {
  const db = fresh();
  try {
    const own = add(db, 'i_own_post', '当前岗位经验', 'post:plugin-eng', { kind: 'lesson' });
    const other = add(db, 'i_other_post', '另一岗位经验', 'post:other-eng', { kind: 'lesson' });
    const result = recall(db, { ids: [own, other], viewer: VIEWER, enforceScope: true });
    assert.deepEqual(result.items.map((x) => x.id), [own]);
    assert.deepEqual(result.denied, [other]);
  } finally { db.close(); }
});

test('退役条目有 scope 权限仍可按 id 读取', () => {
  const db = fresh();
  try {
    const id = add(db, 'i_retired_allowed', '退役但仍可读', 'project:repos', { body: '恢复所需正文' });
    db.prepare("UPDATE b_items SET state = 'retired' WHERE id = ?").run(id);
    const result = recall(db, { ids: [id], viewer: VIEWER, enforceScope: true });
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].state, 'retired');
    assert.equal(result.items[0].body, '恢复所需正文');
    assert.equal(result.denied, undefined);
    assert.equal(result.missing, undefined);
  } finally { db.close(); }
});

test('denied 不泄漏正文，混合返回可安全 JSON 序列化与解析', () => {
  const db = fresh();
  try {
    const allowed = add(db, 'i_json_allowed', 'JSON 公共条目', 'org', { body: '可以返回的正文' });
    const deniedId = 'i_denied_"\\雪';
    const missingId = 'i_missing_\n"\\';
    const secret = 'SECRET_BODY_不应该出现_"\\雪';
    add(db, deniedId, 'JSON 越权条目', 'project:other', { body: secret });
    const result = recall(db, {
      ids: [deniedId, missingId, allowed], viewer: VIEWER, enforceScope: true,
    });

    const json = JSON.stringify(result);
    assert.ok(!json.includes(secret), '整个 JSON 结果都不得含 denied 正文');
    const parsed = JSON.parse(json);
    assert.deepEqual(parsed.items.map((x) => x.id), [allowed]);
    assert.deepEqual(parsed.denied, [deniedId]);
    assert.deepEqual(parsed.missing, [missingId]);
  } finally { db.close(); }
});

test('touch 只记授权且实际返回的条目，denied 与 missing 不计命中', () => {
  const db = fresh();
  try {
    const allowed = add(db, 'i_touch_allowed', '授权返回条目');
    const denied = add(db, 'i_touch_denied', '拒绝touch条目', 'project:other');
    const result = recall(db, {
      ids: [allowed, denied, 'i_touch_missing'], viewer: VIEWER, enforceScope: true,
    });
    assert.deepEqual(result.items.map((x) => x.id), [allowed]);
    assert.deepEqual(result.denied, [denied]);
    assert.deepEqual(result.missing, ['i_touch_missing']);

    const hits = Object.fromEntries(db.prepare(
      'SELECT id, hit_count, last_hit_at FROM b_items WHERE id IN (?, ?)',
    ).all(allowed, denied).map((x) => [x.id, x]));
    assert.equal(Number(hits[allowed].hit_count), 1);
    assert.ok(Number(hits[allowed].last_hit_at) > 0);
    assert.equal(Number(hits[denied].hit_count), 0);
    assert.equal(hits[denied].last_hit_at, null);
  } finally { db.close(); }
});

test('enforceScope 保留 kinds 成熟度排序与工具 stale 返回契约', () => {
  const db = fresh();
  try {
    const e1 = add(db, 'i_rank_e1', '排序证据一', 'project:repos', { outcome: 'success' });
    const e2 = add(db, 'i_rank_e2', '排序证据二', 'project:repos', { outcome: 'success' });
    const concluded = add(db, 'i_rank_concluded', '排序结论条目', 'project:repos', {
      kind: 'lesson',
      derivedFrom: [{ id: e1, polarity: 'supports' }, { id: e2, polarity: 'supports' }],
    });
    const fact = add(db, 'i_rank_fact', '排序普通观察', 'project:repos');
    const tool = add(db, 'i_rank_tool', '排序过期工具', 'project:repos', {
      kind: 'tool', toolVersion: '1.0', toolVerifyAt: Date.now() - 86400000,
    });
    const result = recall(db, {
      ids: [fact, concluded, tool],
      viewer: VIEWER,
      enforceScope: true,
      kinds: [
        { kind: 'fact', stage: 'observed', weight: 0.9 },
        { kind: 'tool', stage: 'observed', weight: 0.95 },
        { kind: 'lesson', stage: 'concluded', weight: 1.0 },
      ],
    });
    assert.deepEqual(result.items.map((x) => x.id), [concluded, tool, fact]);
    assert.equal(result.items[0].stage, 'concluded');
    assert.equal(result.items[1].stale, true);
    assert.match(result.items[1].staleReason, /复验期/);
    assert.deepEqual(Object.keys(result), ['items']);
  } finally { db.close(); }
});
