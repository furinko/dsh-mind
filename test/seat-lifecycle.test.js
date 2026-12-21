import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openIndex } from '../src/db.js';
import {
  SEAT_STATES, archiveSeat, bindSeat, clearSeatBinding, openSeat,
  seatStatus, sessionBlock, setSkillRefs, unbindSeat,
} from '../src/org.js';
import { boardSnapshot, registerBoardRoute, BOARD_PATH } from '../src/board.js';
import { createHostAdapter } from '../src/host/index.js';

const fresh = () => openIndex(':memory:');
const open = (db, seatId, roles = []) => openSeat(db, {
  seat_id: seatId, post_id: 'post-test', project_id: 'project-test', roles, now: 1,
});
const rawSeat = (db, seatId) => ({ ...db.prepare(`
  SELECT seat_id, state, roles, session_id, bound_at, updated_at FROM b_seats WHERE seat_id = ?
`).get(seatId) });
const bindingShape = (s) => ({
  bound: s.bound, bindingStale: s.bindingStale, bindingLive: s.bindingLive,
});

test('unbindSeat：Lead 任意解绑、当前会话自解、他人拒绝，重复解绑幂等', () => {
  const db = fresh();
  try {
    open(db, 'art', ['worker']);
    bindSeat(db, { seat_id: 'art', sessionId: 'session-art', now: 10 });
    const before = rawSeat(db, 'art');

    const denied = unbindSeat(db, { seatId: 'art', sessionId: 'session-other', callerIsLead: false });
    assert.equal(denied.ok, false);
    assert.match(denied.reason, /授权失败/);
    assert.deepEqual(rawSeat(db, 'art'), before, '他人解绑不得改任何字段');
    assert.equal(unbindSeat(db, {
      seatId: 'art', sessionId: 'session-other', callerIsLead: 'true',
    }).ok, false, 'callerIsLead 只认严格 true，不认 truthy 字符串');

    const mine = unbindSeat(db, { seatId: 'art', sessionId: 'session-art', callerIsLead: false });
    assert.deepEqual(mine, {
      ok: true, seat_id: 'art', sessionId: 'session-art', changed: true, alreadyUnbound: false,
    });
    const after = rawSeat(db, 'art');
    assert.equal(after.session_id, null);
    assert.equal(after.bound_at, null);
    assert.equal(after.state, before.state);
    assert.equal(after.roles, before.roles);
    assert.equal(after.updated_at, before.updated_at, '解绑不顺手改席位更新时间');

    const again = unbindSeat(db, { seatId: 'art', sessionId: 'session-art', callerIsLead: false });
    assert.equal(again.ok, true, '已经解绑时同一请求仍成功');
    assert.equal(again.changed, false);
    assert.equal(again.alreadyUnbound, true);

    bindSeat(db, { seat_id: 'art', sessionId: 'session-art-2', now: 20 });
    const byLead = unbindSeat(db, { seatId: 'art', sessionId: 'root-lead', callerIsLead: true });
    assert.equal(byLead.ok, true, '根 Lead 可以解绑别的会话');
    assert.equal(rawSeat(db, 'art').session_id, null);
    assert.equal(unbindSeat(db, { seatId: 'missing', callerIsLead: true }).ok, false);
    assert.throws(() => unbindSeat(db, { callerIsLead: true }), /需要 seatId/);
  } finally { db.close(); }
});

test('unbindSeat：归档席位不能借解绑改变状态或清写历史', () => {
  const db = fresh();
  try {
    open(db, 'old', ['historical']);
    bindSeat(db, { seat_id: 'old', sessionId: 'session-old', now: 10 });
    assert.equal(archiveSeat(db, 'old', 20).ok, true);
    const before = rawSeat(db, 'old');
    const result = unbindSeat(db, { seatId: 'old', sessionId: 'root', callerIsLead: true });
    assert.equal(result.ok, false);
    assert.equal(result.state, 'archived');
    assert.deepEqual(rawSeat(db, 'old'), before, '归档行连绑定历史也保持原样');
  } finally { db.close(); }
});

test('clearSeatBinding：一次清多席位，只动活跃绑定的两列，不碰其他会话、角色、状态或任务', () => {
  const db = fresh();
  try {
    for (const id of ['a', 'b', 'other', 'archived']) open(db, id, [`role-${id}`]);
    bindSeat(db, { seat_id: 'a', sessionId: 'session-dead', now: 10 });
    bindSeat(db, { seat_id: 'b', sessionId: 'session-dead', now: 11 });
    bindSeat(db, { seat_id: 'other', sessionId: 'session-other', now: 12 });
    bindSeat(db, { seat_id: 'archived', sessionId: 'session-dead', now: 13 });
    archiveSeat(db, 'archived', 14);
    db.prepare(`
      INSERT INTO b_intents(id, title, criteria, seat_id, state, created_at)
      VALUES ('t-clear', '清理后仍保留的任务', '任务原样保留', 'a', 'delegated', 15)
    `).run();

    const seatsBefore = db.prepare(`
      SELECT seat_id, state, roles, session_id, bound_at, updated_at FROM b_seats ORDER BY seat_id
    `).all().map((r) => ({ ...r }));
    const tasksBefore = db.prepare('SELECT * FROM b_intents ORDER BY id').all().map((r) => ({ ...r }));

    const cleared = clearSeatBinding(db, 'session-dead');
    assert.deepEqual(cleared, { cleared: 2, seatIds: ['a', 'b'] });
    const seatsAfter = db.prepare(`
      SELECT seat_id, state, roles, session_id, bound_at, updated_at FROM b_seats ORDER BY seat_id
    `).all().map((r) => ({ ...r }));
    const expected = seatsBefore.map((r) => (['a', 'b'].includes(r.seat_id)
      ? { ...r, session_id: null, bound_at: null }
      : r));
    assert.deepEqual(seatsAfter, expected, '除 a/b 的两列外，所有席位字段都必须逐字不变');
    assert.deepEqual(db.prepare('SELECT * FROM b_intents ORDER BY id').all().map((r) => ({ ...r })), tasksBefore);
    assert.equal(rawSeat(db, 'archived').session_id, 'session-dead', '归档历史不由 disposed 清理');
    assert.equal(rawSeat(db, 'other').session_id, 'session-other');

    assert.deepEqual(clearSeatBinding(db, 'session-dead'), { cleared: 0, seatIds: [] }, '重复清理是空操作');
    assert.deepEqual(clearSeatBinding(db, null), { cleared: 0, seatIds: [] }, '缺会话 id 不得误清');
  } finally { db.close(); }
});

test('seatStatus：三态活性保持 bound 语义，且不改写 ready / pending / blocked', () => {
  const db = fresh();
  try {
    assert.deepEqual(SEAT_STATES, ['active', 'archived'], '活性不是新的席位状态枚举');
    for (const id of ['ready', 'pending', 'blocked', 'empty']) open(db, id);
    bindSeat(db, { seat_id: 'ready', sessionId: 'session-live', now: 10 });
    bindSeat(db, { seat_id: 'pending', sessionId: 'session-dead', now: 11 });
    bindSeat(db, { seat_id: 'blocked', sessionId: 'session-unknown', now: 12 });
    setSkillRefs(db, 'pending', [{ name: 'draw', resolved: true }], 20);
    db.prepare("UPDATE b_skill_refs SET checked_at = 0 WHERE seat_id = 'pending'").run();
    setSkillRefs(db, 'blocked', [{ name: 'missing', resolved: false }], 20);

    const baseline = seatStatus(db, { hasSkills: true });
    const states = Object.fromEntries(baseline.map((s) => [s.seatId, s.state]));
    assert.deepEqual(states, { ready: 'ready', pending: 'pending', blocked: 'blocked', empty: 'ready' });

    const calls = [];
    const rows = seatStatus(db, {
      hasSkills: true,
      isSessionLive(id) {
        calls.push(id);
        if (id === 'session-live') return true;
        if (id === 'session-dead') return false;
        return undefined;
      },
    });
    const byId = Object.fromEntries(rows.map((s) => [s.seatId, s]));
    assert.deepEqual(Object.fromEntries(rows.map((s) => [s.seatId, s.state])), states, '活性不影响席位可用状态');

    assert.equal(byId.ready.bindingLive, true);
    assert.equal(byId.ready.bindingStale, false);
    assert.deepEqual(byId.ready.bound, { sessionTail: 'ion-live', at: 10 });
    assert.equal(byId.pending.bindingLive, false);
    assert.equal(byId.pending.bindingStale, true);
    assert.equal(byId.pending.bound, null, '明确失效时不展示历史 bound');
    assert.equal(byId.blocked.bindingLive, null);
    assert.equal(byId.blocked.bindingStale, false);
    assert.deepEqual(byId.blocked.bound, { sessionTail: '-unknown', at: 12 }, '未知必须保留历史绑定');
    assert.equal(byId.empty.bindingLive, null);
    assert.equal(byId.empty.bindingStale, false);
    assert.equal(byId.empty.bound, null);
    assert.deepEqual(calls.sort(), ['session-dead', 'session-live', 'session-unknown'], '无绑定席位不探测');

    const unknown = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 'ready');
    assert.equal(unknown.bindingLive, null, '没有回调时也是未知，不是在线');
    assert.equal(unknown.bindingStale, false);
    assert.notEqual(unknown.bound, null);
    const raw = db.prepare('SELECT seat_id, session_id, bound_at FROM b_seats ORDER BY seat_id').all().map((r) => ({ ...r }));
    assert.equal(raw.find((r) => r.seat_id === 'pending').session_id, 'session-dead', '活性读取绝不回写清绑定');
    assert.equal(raw.find((r) => r.seat_id === 'ready').bound_at, 10);
  } finally { db.close(); }
});

test('sessionBlock：透传活性回调，目录区分失效、未知与在线且不改可用状态', () => {
  const db = fresh();
  try {
    open(db, 'art');
    bindSeat(db, { seat_id: 'art', sessionId: 'session-art', now: 10 });
    const calls = [];
    const stale = sessionBlock(db, {
      hasSkills: true, sessionId: 'session-art',
      isSessionLive(id) { calls.push(id); return false; },
    });
    assert.deepEqual(calls, ['session-art']);
    assert.match(stale, /project-test\/art\s+✅ 就绪 · 绑定失效/);
    assert.doesNotMatch(stale, /会话在线/);

    const unknown = sessionBlock(db, {
      hasSkills: true, sessionId: 'session-art', isSessionLive: () => undefined,
    });
    assert.match(unknown, /✅ 就绪 · 活性未知/);
    const live = sessionBlock(db, {
      hasSkills: true, sessionId: 'session-art', isSessionLive: () => true,
    });
    assert.match(live, /✅ 就绪 · 会话在线/);
    assert.equal(rawSeat(db, 'art').session_id, 'session-art', '目录渲染保持只读');
  } finally { db.close(); }
});

test('boardSnapshot：now/people 都输出三态活性，活性回调与快照保持只读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-seat-live-'));
  const file = join(dir, 'idx.db');
  const db = openIndex(file);
  try {
    for (const id of ['live', 'dead', 'unknown', 'empty']) open(db, id);
    bindSeat(db, { seat_id: 'live', sessionId: 'session-live', now: 10 });
    bindSeat(db, { seat_id: 'dead', sessionId: 'session-dead', now: 11 });
    bindSeat(db, { seat_id: 'unknown', sessionId: 'session-unknown', now: 12 });
    const before = statSync(file);
    const rowsBefore = db.prepare('SELECT * FROM b_seats ORDER BY seat_id').all().map((r) => ({ ...r }));
    const calls = [];
    const snap = boardSnapshot(db, {
      isSessionLive(id) {
        calls.push(id);
        return id === 'session-live' ? true : id === 'session-dead' ? false : undefined;
      },
    });
    const now = Object.fromEntries(snap.now.seats.map((s) => [s.seatId, s]));
    const people = Object.fromEntries(snap.people.seats.map((s) => [s.seatId, s]));
    assert.deepEqual(bindingShape(now.live), { bound: true, bindingStale: false, bindingLive: true });
    assert.deepEqual(bindingShape(now.dead), { bound: false, bindingStale: true, bindingLive: false });
    assert.deepEqual(bindingShape(now.unknown), { bound: true, bindingStale: false, bindingLive: null });
    assert.deepEqual(bindingShape(now.empty), { bound: false, bindingStale: false, bindingLive: null });
    for (const id of ['live', 'dead', 'unknown', 'empty']) {
      assert.deepEqual(bindingShape(people[id]), bindingShape(now[id]), `${id}: people 与 now 必须同源`);
    }
    assert.deepEqual(calls.sort(), ['session-dead', 'session-live', 'session-unknown']);
    assert.deepEqual(db.prepare('SELECT * FROM b_seats ORDER BY seat_id').all().map((r) => ({ ...r })), rowsBefore);
    const after = statSync(file);
    assert.equal(after.size, before.size, '活性探测不能让快照写库');
    assert.equal(after.mtimeMs, before.mtimeMs);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('看板路由可选接收活性回调，供 index 接线后输出失效状态', async () => {
  const routes = [];
  const ctx = { get: () => ({ register(route) { routes.push(route); return () => {}; } }) };
  const db = fresh();
  try {
    open(db, 'dead');
    bindSeat(db, { seat_id: 'dead', sessionId: 'session-dead' });
    const host = createHostAdapter(ctx);
    assert.equal(registerBoardRoute(db, {
      registerRoutes: host.registerRoutes, getService: host.getService, isSessionLive: () => false,
    }).registered, true);
    let body;
    const res = {
      writeHead() {},
      end(value) { body = value; },
    };
    await routes[0].handler({ method: 'GET', url: BOARD_PATH }, res);
    const snap = JSON.parse(body);
    assert.deepEqual(bindingShape(snap.now.seats[0]), { bound: false, bindingStale: true, bindingLive: false });
  } finally { db.close(); }
});

/** 用宿主 ModuleLoader 形状加载客户端，并实际展开 BoardView 的文本。 */
function renderSeatText(seat, tab = 'now') {
  const source = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
  let definition;
  runInNewContext(source, {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
  });
  const data = {
    schemaVersion: 1, at: Date.now(), notices: [],
    now: {
      totals: { activeSeats: 1, submitted: 0, delegated: 0, staleDelegated: 0, rejected: 0, blocked: 0, liveTasks: 0 },
      staleMs: 86400000, projects: [], seats: [seat], submitted: [], delegated: [],
    },
    memory: { totals: { live: 0, all: 0, edges: 0 }, scopes: [], kinds: [], recent: [] },
    people: { seats: [seat], posts: [], orphans: [] },
  };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      if (initial && typeof initial === 'object' && 'status' in initial) {
        return [{ status: 'ready', data, error: null }, () => {}];
      }
      if (initial === 'now') return [tab, () => {}];
      return [initial, () => {}];
    },
    useRef: (current) => ({ current }),
    useCallback: (fn) => fn,
    useEffect() {},
  };
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react');
    return React;
  });
  let View;
  plugin.apply({
    slots: {
      inject(_name, register) { register(); },
      register(def, component) {
        if (def.name === 'main') View = component;
        return () => {};
      },
    },
  });
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join(' ');
    if (typeof node.type === 'function') return textOf(node.type({ ...node.props }));
    return textOf(node.children);
  };
  return textOf(View({}));
}

test('UI：真实渲染绑定失效、活性未知、会话在线，未知历史绑定不冒充在线', () => {
  const base = { seatId: 'art', project: 'p', post: 'post-art', state: 'ready', reasons: [], skills: [] };
  const stale = renderSeatText({ ...base, bound: false, bindingStale: true, bindingLive: false });
  assert.match(stale, /绑定失效/);
  assert.doesNotMatch(stale, /会话在线|活性未知/);

  const unknown = renderSeatText({ ...base, bound: true, bindingStale: false, bindingLive: null });
  assert.match(unknown, /活性未知/);
  assert.doesNotMatch(unknown, /会话在线/);

  const live = renderSeatText({ ...base, bound: true, bindingStale: false, bindingLive: true });
  assert.match(live, /会话在线/);
  const unbound = renderSeatText({ ...base, bound: false, bindingStale: false, bindingLive: null });
  assert.match(unbound, /未绑会话/);

  const people = renderSeatText({
    ...base, bound: true, bindingStale: false, bindingLive: null,
    skills: [{ name: 'draw', resolved: true }],
  }, 'people');
  assert.match(people, /post-art · ready · 活性未知 · draw/);
});
