/**
 * 看板「讨论」页多选席位的渲染级回归：用 linkedom 真实挂载 ui/client.js，
 * 真实点击 checkbox / 按钮，断言 payload 形状、空选择禁用、部分失败点名与守卫不回退。
 *
 * 与 test/seat-lifecycle.test.js 的文本级夹具不同：这里用真 DOM + 真 React 语义
 * （useState 触发重渲染、useRef 跨渲染保持、useCallback 按 deps 记忆、effect cleanup
 * 在依赖变化时先跑），因为多选的正确性恰恰在「状态怎么变」上，文本快照证明不了。
 *
 * linkedom 与浏览器的三处差异在夹具里显式补齐，不靠组件迁就测试环境：
 *  1. checkbox.click() 不翻转 checked、不发 change → clickBox() 手动补这两步；
 *  2. select.value 只读 → 项目切换改点 option；
 *  3. 没有真实 React 调度器 → makeReact() 实现本看板用到的四个 hook 语义。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';

const CLIENT = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
const tick = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** 与 React 一致：只有这些受控表单属性写 DOM property，其余（含 data-*、aria-*）写 attribute。 */
const DOM_PROPS = new Set(['checked', 'disabled', 'value', 'selected', 'type']);

/** 一个够用的 React：执行组件依赖的语义，不是对组件的简化。只支持本看板用到的四个 hook。 */
function makeReact() {
  const hooks = [];
  let cursor = 0;
  const effects = [];
  let rerender = () => {};
  const same = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const slotAt = (i, make) => {
    if (!(i in hooks)) hooks[i] = make();
    return hooks[i];
  };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(initial) {
      const i = cursor++;
      const slot = slotAt(i, () => ({ value: typeof initial === 'function' ? initial() : initial }));
      return [slot.value, (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        rerender();
      }];
    },
    useRef(initial) {
      const i = cursor++;
      return slotAt(i, () => ({ current: initial }));
    },
    useCallback(fn, deps) {
      const i = cursor++;
      const slot = slotAt(i, () => ({ fn, deps }));
      if (!same(slot.deps, deps)) { slot.fn = fn; slot.deps = deps; }
      return slot.fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      const prev = hooks[i];
      if (prev && same(prev.deps, deps)) return;
      // 依赖变化时先跑旧 cleanup，再登记新 effect——与 React 提交顺序一致。
      prev?.cleanup?.();
      hooks[i] = { deps, cleanup: null, fn };
      effects.push(i);
    },
  };
  /** 挂载一次；之后每次 setState 都重跑 render 并（经 onCommit）把新树落到 DOM。 */
  React.__mount = (render, onCommit = () => {}) => {
    let committing = false;
    let queued = false;
    const runNow = () => {
      cursor = 0;
      const tree = render();
      // 提交时才展开子组件，须等它们也注册完 effect 再统一运行。
      onCommit(tree);
      while (effects.length > 0) {
        const i = effects.shift();
        const slot = hooks[i];
        slot.cleanup?.();
        const cleanup = slot.fn();
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
      }
      return tree;
    };
    rerender = () => {
      // effect 体内 setState 不得重入本轮提交（真实 React 也把它推迟到提交之后），
      // 否则 cursor 与 effects 会被打乱、cleanup 被冲掉，夹具就会失真。
      if (committing) { queued = true; return; }
      committing = true;
      try {
        let tree = runNow();
        while (queued) { queued = false; tree = runNow(); }
        return tree;
      } finally {
        committing = false;
      }
    };
    return rerender();
  };
  return React;
}

/** 把 React 元素树落成真 DOM。组件函数就地展开，因此点击事件直达真元素。 */
function makeRenderer(document) {
  const toDom = (node) => {
    if (node == null || typeof node === 'boolean') return document.createTextNode('');
    if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
    if (Array.isArray(node)) {
      const frag = document.createDocumentFragment();
      for (const child of node) frag.appendChild(toDom(child));
      return frag;
    }
    if (typeof node.type === 'function') return toDom(node.type({ ...node.props }));
    const el = document.createElement(node.type);
    for (const [key, value] of Object.entries(node.props ?? {})) {
      if (key === 'key' || value === undefined || value === null) continue;
      if (key === 'ref') {
        if (typeof value === 'function') value(el);
        else if (value && typeof value === 'object') value.current = el;
        continue;
      }
      if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value);
        continue;
      }
      if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
        // checked/disabled/value/selected 必须写 property：setAttribute('checked','false')
        // 在浏览器与 linkedom 里都仍是“勾上”。data-* 写 property 会从属性表里消失，必须写 attribute。
        if (DOM_PROPS.has(key)) {
          try { el[key] = value; continue; } catch { /* 只读属性（如 select.value）：回落 attribute */ }
        }
        if (value === false) el.removeAttribute(key);
        else el.setAttribute(key, String(value));
        continue;
      }
      el.setAttribute(key, String(value));
    }
    for (const child of node.children ?? []) el.appendChild(toDom(child));
    return el;
  };
  const render = (node, container) => {
    container.textContent = '';
    container.appendChild(toDom(node));
  };
  return { render };
}

const clock = 1_700_000_000_000;

function snapshot(opts = {}) {
  const seats = opts.seats ?? [
    { seatId: 'art-p1', project: 'repos', post: 'plugin-eng', state: 'ready', reasons: [], skills: [], bound: true, bindingStale: false, bindingLive: true },
    { seatId: 'dev-p1', project: 'repos', post: 'plugin-eng', state: 'ready', reasons: [], skills: [], bound: true, bindingStale: false, bindingLive: true },
    { seatId: 'ops-p1', project: 'repos', post: 'ops', state: 'ready', reasons: [], skills: [], bound: false, bindingStale: false, bindingLive: null },
    { seatId: 'other-p1', project: 'other', post: 'x', state: 'ready', reasons: [], skills: [], bound: false, bindingStale: false, bindingLive: null },
    { seatId: 'closed-p1', project: 'closed', post: 'x', state: 'ready', reasons: [], skills: [], bound: false, bindingStale: false, bindingLive: null },
  ];
  const projects = opts.projects ?? [
    { projectId: 'repos', state: 'active', goal: 'g', discussionSeq: 3, discussionActivityAt: 1 },
    { projectId: 'other', state: 'active', goal: 'g', discussionSeq: 1, discussionActivityAt: 1 },
    { projectId: 'closed', state: 'done', goal: 'g', discussionSeq: 0, discussionActivityAt: 0 },
  ];
  return {
    schemaVersion: 1, at: clock, notices: [],
    now: {
      totals: { activeSeats: seats.length, submitted: 0, delegated: 0, staleDelegated: 0, rejected: 0, blocked: 0, liveTasks: 0 },
      staleMs: 86400000, projects, seats, submitted: [], delegated: [],
    },
    memory: { totals: { live: 0, all: 0, edges: 0 }, scopes: [], kinds: [], recent: [] },
    people: { seats, posts: [], orphans: [] },
  };
}

const listOk = (entries = [], extra = {}) => ({
  ok: true, entries, nextAfter: entries.at(-1)?.seq ?? 0, hasMore: false, ...extra,
});
const discussion = (seq, body = `第 ${seq} 条`) => ({
  seq, kind: 'discussion', projectId: 'repos', body, createdAt: clock, seatId: null,
});

/** 手动可控的 discussion 回执；测试决定何时 resolve，用来钉住单在途与迟到响应。 */
function makeRun(handler) {
  const calls = [];
  const run = (sessionId, input) => {
    calls.push({ sessionId, input });
    return Promise.resolve().then(() => handler(input, calls));
  };
  return { run, calls };
}

/** 挂载整个看板；返回可查询的 DOM 与调用记录。 */
function mountBoard({ handler, clientSource = CLIENT, t: hostT = null, boardAction = null, snapshotData = null, resizeObserver = null } = {}) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
  const React = makeReact();
  let definition;
  window.__ModuleLoader__ = { load(value) { definition = value; } };
  window.AbortController = AbortController;
  const snap = snapshot();
  if (snapshotData) {
    for (const [key, value] of Object.entries(snapshotData)) snap[key] = value;
  }
  const fetchLog = [];
  runInNewContext(clientSource, {
    window, document, AbortController, queueMicrotask, console, crypto: globalThis.crypto, ResizeObserver: resizeObserver ?? undefined,
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    fetch: async (url) => { fetchLog.push(String(url)); return { ok: true, status: 200, json: async () => ({ ok: true, ...snap }) }; },
  });
  assert.ok(definition, '客户端必须经 window.__ModuleLoader__.load 注册');
  assert.equal(definition.id, 'dsh-mind', '仍是同一个模块 id');
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react', 'React 只能由宿主提供，客户端不得自带第二份');
    return React;
  });
  const registered = [];
  let locales;
  plugin.apply({
    get: key => key === 'locale' ? { register(_id, strings) { locales = strings; } } : undefined,
    effect: fn => fn(),
    slots: {
      inject(_name, register) { register(); },
      register(def, component) { registered.push([def, component]); return () => {}; },
    },
  });
  const main = registered.find(([def]) => def.name === 'main');
  assert.equal(typeof main?.[1], 'function', 'main 槽必须登记看板组件（仍 ModuleLoader + React）');
  const { render } = makeRenderer(document);
  const host = document.getElementById('host');
  const run = makeRun(handler ?? ((input) => (input.action === 'list' ? listOk([discussion(1)]) : { ok: false, reason: '未预期的动作' })));
  // 宿主在 main 槽里注入 useSessions 等 props；讨论页要靠它找到当前根会话（retainedBy.mainView）。
  // 少了它 sessionId === null，讨论页会停在“先打开一个根会话”，整页逻辑都测不到。
  // 宿主的 t(key, params) 是“查字典再用 params 替换 {name}”。桩必须照做，
  // 否则测不到“通知按选中席位显示”；未收录的 key 原样返回，便于断言定位。
  const STRINGS = {
    'discussion.tab': '讨论', 'discussion.project': '项目', 'discussion.readySeat': '就绪席位',
    'discussion.refresh': '刷新并对账', 'discussion.loading': '读取讨论…', 'discussion.reply': '请求只读回复',
    'discussion.readOnly': '项目已关闭；时间线只读。', 'discussion.noSeat': '本项目没有 ready 席位',
    'discussion.dispatchedMulti': '已派发到 {seats}；活动变化会自动对账，也可手动刷新。',
    'discussion.partialFailure': '{failed} 个席位派发失败',
    'discussion.alreadyDispatched': '{seats} 已派发过，未重复发送；可手动刷新查看。',
  };
  const localT = (key, params) => {
    const text = STRINGS[key] ?? key;
    return params
      ? String(text).replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all))
      : text;
  };
  // 当前注入给 DiscussionTab 的 runDiscussion；swapRun 用来模拟 30 秒轮询重建（宿主换引用）。
  let activeRun = run.run;
  // 宿主保留的根会话；swapSession 换掉它 → sessionId 变 → load 重建 → effect 换代。
  let sessionSnapshot = { byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } };
  let activeBoardAction = boardAction ?? ((sessionId, input) => Promise.resolve({ ok: false, reason: '未配置看板动作' }));
const mount = () => {
  return React.__mount(() => main[1]({
    runDiscussion: activeRun,
    runBoardAction: activeBoardAction,
    t: hostT ?? localT,
    useSessions: (selector) => selector(sessionSnapshot),
  }), (tree) => render(tree, host));
};
  mount();
  /** 换一个新的 runDiscussion 引用并重渲染——等价于轮询刷新后 load 被重建。 */
  const swapRun = (fn) => { activeRun = fn ?? run.run; mount(); };
  /** 换根会话（新 id）：load 的 deps 变化，effect 换代，旧请求作废。 */
  const swapSession = (id) => {
    sessionSnapshot = { byId: { [id]: { id, retainedBy: { mainView: 1 } } } };
    mount();
  };
  return { document, host, run, t: localT, window, swapRun, swapSession, snap, fetchLog, mount, locales };
}

const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];
const statusText = (host) => q(host, '[role="status"]')?.textContent ?? '';
const alertText = (host) => q(host, '[role="alert"]')?.textContent ?? '';
const seatBoxes = (host) => qa(host, '[data-mind-discussion-seat]');
const isChecked = (box) => box.checked === true;
const replyButtons = (host) => qa(host, 'button[data-mind-discussion-reply]');
// 刷新按钮文案经桩 t 已翻成中文，按中文找；找不到再退回 key 形式（断言定位用）。
const refreshButton = (host) => qa(host, 'button').find((b) => /刷新并对账|读取讨论|discussion\.(refresh|loading)/.test(b.textContent ?? ''));

// 另一窗口更新项目；当前页只点看板顶部刷新，不触发讨论对账。
async function refreshProject(board, patch) {
  const { now } = board.snap;
  board.snap.now = { ...now, projects: now.projects.map(p => p.projectId === 'repos' ? { ...p, ...patch } : p) };
  const before = board.fetchLog.length;
  q(board.host, 'header button').click();
  await tick();
  assert.deepEqual(board.fetchLog.slice(before), ['/mind-board/snapshot']);
}

/** 打开讨论页并等首次 list 回执落地。 */
async function openDiscussion(opts = {}) {
  const board = mountBoard(opts);
  await tick();
  const tab = qa(board.host, 'nav button').find((b) => b.textContent?.includes('讨论') || b.textContent?.includes('discussion.tab'));
  assert.ok(tab, '必须有讨论页签');
  tab.click();
  await tick();
  return board;
}

/** 模拟浏览器点击 checkbox：linkedom 的 click() 不翻 checked 也不发 change。 */
const clickBox = async (box, window) => {
  const next = box.checked !== true;
  box.click();
  box.checked = next;
  box.dispatchEvent(new window.Event('change'));
  await tick();
};

test('多选：勾选席位 → payload 含 seat_ids 且不含 seat_id；按钮按选中席位显示', async () => {
  const handler = (input) => {
    if (input.action === 'list') return listOk([discussion(1)]);
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId, i) => ({ seatId, ok: true, dispatchSeq: 10 + i, existing: false })),
        created: input.seat_ids.length,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });
  const boxes = seatBoxes(board.host);
  assert.equal(boxes.length, 3, '只列本项目 ready 席位（repos 下三个，不带 other/closed）');
  assert.ok(boxes.every((b) => b.getAttribute('type') === 'checkbox'), '席位选择必须是 checkbox 多选');
  assert.deepEqual(boxes.map((b) => b.getAttribute('data-seat-id')), ['art-p1', 'dev-p1', 'ops-p1']);

  assert.equal(isChecked(boxes[0]), true, '至少一个默认选中');
  await clickBox(boxes[0], board.window);
  assert.equal(isChecked(seatBoxes(board.host)[0]), false, '再点一次取消勾选');
  assert.deepEqual(seatBoxes(board.host).map(isChecked), [false, false, false], '全部取消后是空选');

  const button = replyButtons(board.host)[0];
  assert.ok(button, '每条 discussion 都有回复按钮');
  assert.equal(button.disabled, true, '一个都没选时按钮禁用（至少选一个）');

  await clickBox(seatBoxes(board.host)[1], board.window);
  assert.deepEqual(seatBoxes(board.host).map(isChecked), [false, true, false], '勾选互不干扰');
  await clickBox(seatBoxes(board.host)[2], board.window);
  assert.match(replyButtons(board.host)[0].textContent, /dev-p1/, '按钮文案按选中席位显示');

  replyButtons(board.host)[0].click();
  await tick();
  const replyCall = board.run.calls.find((c) => c.input.action === 'reply');
  assert.ok(replyCall, '点击后必须真的调用一次 reply');
  // 客户端在另一 realm 里造数组，转成本地数组再比，避免原型不同造成的假失败。
  assert.deepEqual([...replyCall.input.seat_ids], ['dev-p1', 'ops-p1'], '按选中集合发 seat_ids');
  assert.ok(!('seat_id' in replyCall.input), '多选不得再发 seat_id（服务端两者互斥）');
  assert.equal(replyCall.input.project_id, 'repos');
  assert.equal(replyCall.input.seq, 1);
});

test('多选：全成功显示成功，部分失败在 UI 点名且不谎报成功', async () => {
  const handler = (input) => {
    if (input.action === 'list') return listOk([discussion(1)]);
    if (input.action === 'reply') {
      const results = input.seat_ids.map((seatId) => (seatId === 'ops-p1'
        ? { seatId, ok: false, reason: '席位 ops-p1 不是 ready（当前 blocked）' }
        : { seatId, ok: true, dispatchSeq: 11, existing: false }));
      const failed = results.filter((r) => !r.ok);
      return {
        ok: failed.length === 0, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results, created: results.length - failed.length,
        reason: failed.length === 0 ? undefined
          : `${failed.length}/${results.length} 个席位派发失败：${failed.map((r) => `${r.seatId} ${r.reason}`).join('；')}`,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });
  await clickBox(seatBoxes(board.host)[1], board.window); // dev-p1
  await clickBox(seatBoxes(board.host)[2], board.window); // ops-p1
  replyButtons(board.host)[0].click();
  await tick();

  const alert = alertText(board.host);
  assert.match(alert, /ops-p1/, '失败席位必须在 error 里点名');
  assert.match(alert, /不是 ready/, '失败原因要透传');
  assert.doesNotMatch(alert, /dev-p1/, '成功的席位不应被报成失败');
  assert.doesNotMatch(statusText(board.host), /dispatched/, '部分失败时状态行不得不报成功');
});

test('多选：全成功时状态行显示派发成功并点名席位', async () => {
  const handler = (input) => {
    if (input.action === 'list') return listOk([discussion(1)]);
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId) => ({ seatId, ok: true, dispatchSeq: 11, existing: false })),
        created: input.seat_ids.length,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });
  replyButtons(board.host)[0].click();
  await tick();
  assert.equal(alertText(board.host), '', '全成功不得报错');
  assert.match(statusText(board.host), /已派发到/, '全成功显示派发成功');
  assert.match(statusText(board.host), /art-p1/, '成功通知按选中席位显示');
});

test('守卫：单席位只传 seat_ids、单在途不重复发、结果回来后释放', async () => {
  let releaseList;
  const gate = new Promise((resolve) => { releaseList = resolve; });
  const handler = async (input) => {
    if (input.action === 'list') {
      if (input.after === 0) return listOk([discussion(1)]);
      await gate;
      return listOk([]);
    }
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId) => ({ seatId, ok: true, dispatchSeq: 9, existing: false })),
        created: 1,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });

  replyButtons(board.host)[0].click();
  await tick();
  const reply = board.run.calls.find((c) => c.input.action === 'reply');
  assert.ok(reply, '单席位也必须能派发');
  assert.deepEqual([...reply.input.seat_ids], ['art-p1'], '单席位走 seat_ids 数组');
  assert.ok(!('seat_id' in reply.input), '单席位也不得同时带 seat_id，避免两者并存');

  // 单在途：手动刷新在途时按钮禁用、不再发第二条 list。
  const listBefore = board.run.calls.filter((c) => c.input.action === 'list').length;
  const refresh = refreshButton(board.host);
  assert.ok(refresh, '必须有刷新按钮');
  refresh.click();
  await tick(2);
  assert.equal(refreshButton(board.host).disabled, true, '在途期间刷新按钮禁用');
  assert.equal(board.run.calls.filter((c) => c.input.action === 'list').length, listBefore, '在途期间不得再发 list');
  // 放行后 inFlight 必须释放：按钮恢复可点，再点一次真的会发出新的 list。
  releaseList();
  await tick();
  const after = refreshButton(board.host);
  assert.equal(after.disabled, false, '请求结束后刷新按钮恢复可用（inFlight 已释放）');
  const listAfterRelease = board.run.calls.filter((c) => c.input.action === 'list').length;
  after.click();
  await tick();
  assert.ok(board.run.calls.filter((c) => c.input.action === 'list').length > listAfterRelease,
    '放行后能再发 list，不存在被旧请求卡死的路径');
});

test('守卫：只读项目禁用勾选、禁止发讨论与请求回复', async () => {
  const handler = (input) => input.action === 'list'
    ? listOk([{ ...discussion(1, input.project_id + ' 的讨论'), projectId: input.project_id }])
    : { ok: true };
  const board = await openDiscussion({ handler });
  const select = q(board.host, '[data-mind-discussion-project]');
  assert.ok(select, '项目下拉必须存在');
  // linkedom 的 select.value 只读，改点 option（浏览器里同样触发 change）。
  const closedOption = [...select.querySelectorAll('option')].find((o) => o.getAttribute('value') === 'closed');
  assert.ok(closedOption, '项目下拉必须列出 closed 项目');
  closedOption.selected = true;
  select.dispatchEvent(new board.window.Event('change'));
  await tick();

  assert.match(board.host.textContent, /项目已关闭|discussion\.readOnly/, '只读项目必须提示');
  assert.equal(q(board.host, '[data-mind-discussion-input]').disabled, true, '只读项目禁止发讨论');
  assert.match(board.host.textContent, /closed 的讨论/);
  assert.doesNotMatch(board.host.textContent, /repos 的讨论/);
  assert.equal(replyButtons(board.host)[0]?.disabled, true, '只读项目禁止请求回复');
  assert.ok(seatBoxes(board.host).every((b) => b.disabled === true), '只读项目禁止勾选席位');
});

test('守卫：在飞时换代（换根会话）作废旧请求后，inFlight 必须被释放（无卡死路径）', async () => {
  // 慢请求一直挂着不返回；每次 list 调用都新建一个手动可控的 Promise。
  // 注意 handler 签名是 (input, calls)——不是 (sessionId, input)，会话在 calls[i].sessionId。
  const gates = [];
  const slow = (input) => {
    if (input.action !== 'list') return { ok: true };
    return new Promise((resolve) => gates.push(resolve));
  };
  const board = await openDiscussion({ handler: slow });
  assert.ok(gates.length >= 1, '慢请求已发出且在飛');
  assert.deepEqual(board.run.calls.map((c) => c.sessionId), ['s1'], '首帧只读旧会话');

  // 换代：宿主把根会话换成 s2 → sessionId 变 → load 重建 → effect cleanup 作废旧请求。
  // cleanup 只做 generation++ 而不置空 inFlight.current 的话，闸门会被旧请求永久占住：
  // 旧请求的 finally 因 generation 不匹配跳过清理，之后任何刷新都被 `inFlight !== null` 挡掉。
  board.swapSession('s2');
  await tick();

  // 旧会话的慢请求此刻才返回：作废、不得落进新视图，也不得占住闸门。
  for (const resolve of gates) resolve(listOk([{ ...discussion(1), projectId: 'repos' }]));
  await tick();

  // 用户可见契约：换代后刷新必须真的能发出新会话请求（闸门已释放）。
  const refresh = refreshButton(board.host);
  assert.ok(refresh, '必须有刷新按钮');
  refresh.click();
  await tick();
  const sessions = board.run.calls.map((call) => call.sessionId);
  assert.ok(sessions.includes('s2'), '旧请求作废后仍能读取新会话，不存在闸门被永久占住的卡死路径');
});

test('多选：同一席位重复请求（existing 未派发）不算失败，也不谎报已派发', async () => {
  const handler = (input) => {
    if (input.action === 'list') return listOk([discussion(1)]);
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId) => ({ seatId, ok: true, existing: true, dispatched: false, dispatchSeq: null })),
        created: 0,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });
  replyButtons(board.host)[0].click();
  await tick();
  assert.equal(alertText(board.host), '', '幂等返回不是派发失败，不得出现在 error 里');
  const status = statusText(board.host);
  assert.match(status, /已派发过/, '幂等返回要单独提示');
  assert.match(status, /art-p1/, '提示里点名已派发的席位');
  assert.doesNotMatch(status, /已派发到/, '幂等返回不得谎报成新派发');
});

test('回复已有 dispatch 的同一讨论（existing 复用旧 seq）不把本地完整卡片覆盖成空白', async () => {
  const existingDispatch = {
    seq: 5, kind: 'dispatch', projectId: 'repos', body: '请求 art-p1 只读回复讨论 #1',
    createdAt: clock - 60_000, seatId: 'art-p1', intentId: 't-existing', intentState: 'delegated', attempt: 1,
  };
  const handler = (input) => {
    if (input.action === 'list') {
      // 增量 after=5 时服务端不再回 seq=5：客户端绝不能靠本地残缺对象覆盖后再指望增量拉回来。
      return listOk(input.after > 0 ? [] : [discussion(1), existingDispatch]);
    }
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId) => ({ seatId, ok: true, existing: true, dispatched: false, dispatchSeq: 5, attempt: 1, state: 'delegated' })),
        created: 0,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler });
  assert.match(board.host.textContent, /请求 art-p1 只读回复讨论 #1/);
  replyButtons(board.host)[0].click();
  await tick();
  assert.match(statusText(board.host), /已派发过/, 'existing 幂等提示照常显示');
  assert.match(board.host.textContent, /请求 art-p1 只读回复讨论 #1/, '复用旧 seq 的 dispatch 卡片正文不能被覆盖成空白');
  assert.doesNotMatch(board.host.textContent, /\b—\s*$/m);
});

test('字典：宿主 t 未收录词条（原样返回 key）时用本地字典兜底，界面不露出 key', async () => {
  // 宿主 t 只认识 sent 一个词条；其余原样返回 key，模拟宿主词表落后于插件。
  const hostT = (key) => (key === 'discussion.sent' ? '讨论已发送。' : key);
  const handler = (input) => {
    if (input.action === 'list') return listOk([discussion(1)]);
    if (input.action === 'reply') {
      return {
        ok: true, multi: true, projectId: 'repos', seatIds: input.seat_ids,
        results: input.seat_ids.map((seatId) => ({ seatId, ok: true, existing: true, dispatched: false, dispatchSeq: null })),
        created: 0,
      };
    }
    return { ok: false, reason: '未预期的动作' };
  };
  const board = await openDiscussion({ handler, t: hostT });
  replyButtons(board.host)[0].click();
  await tick();
  const status = statusText(board.host);
  assert.doesNotMatch(status, /discussion\./, '不得把 key 露给用户');
  assert.match(status, /已派发过/, '兜底后应显示字典里的中文');
});

test('总览和讨论：只取本项目负责人的核验结果，故障、待核验、无活跃席位分别提示恢复', async () => {
  for (const [state, detail, expected] of [
    ['pending', { skills: [{ name: 'need-review', resolved: null }] }, /待复验.*need-review/],
    ['blocked', { reasons: ['缺少技能 blocked-name'], skills: [{ name: 'blocked-name', resolved: false }] }, /不可用.*blocked-name/],
    ['unverified', { reasons: ['技能未校验（宿主无 skills 服务）'] }, /未校验.*skills 服务/],
    ['archived', {}, /无活跃席位.*org open/],
  ]) {
    const snap = snapshot({ projects: [{ projectId: 'repos', state: 'active', owner: 'planner', ownerReady: false }] });
    snap.people.seats = [{ project: 'other', seatId: 'planner', state: 'blocked', reasons: ['wrong-project'] }];
    if (state !== 'archived') snap.people.seats.push({ project: 'repos', seatId: 'planner', state, ...detail });
    const overview = mountBoard({ snapshotData: snap });
    await tick();
    const discussion = await openDiscussion({ snapshotData: snap });
    for (const { host } of [overview, discussion]) {
      assert.match(host.textContent, /负责人.*planner/);
      assert.match(host.textContent, expected, state);
      assert.match(host.textContent, /根会话.*org reindex.*看板顶部.*刷新/);
      assert.match(host.textContent, /最近一次核验.*派单.*所在会话.*复查/);
      assert.doesNotMatch(host.textContent, /wrong-project/);
    }
    assert.equal(seatBoxes(discussion.host).length, 0);
    assert.equal(replyButtons(discussion.host)[0].disabled, true);
    assert.equal(q(discussion.host, '[data-mind-discussion-input]').disabled, false, '允许发诊断信息');
  }
});

test('关闭项目讨论只提示只读，不误导修复负责人', async () => {
  const snap = snapshot({ projects: [{ projectId: 'repos', state: 'done', owner: 'planner', ownerReady: false }] });
  const { host, locales } = await openDiscussion({ snapshotData: snap });
  for (const suffix of ['snapshot', 'ownerAbsent', 'ownerPending', 'ownerUnverified', 'ownerBlocked', 'recheck']) {
    const key = `discussion.${suffix}`;
    assert.match(locales.zh[key], /[\u4e00-\u9fff]/);
    assert.match(locales.en[key], /^[A-Za-z]/);
  }
  assert.match(host.textContent, /项目已关闭.*只读/);
  assert.doesNotMatch(host.textContent, /org reindex|本项目没有 ready 席位|修复岗位/);
});

test('顶部刷新：派单拒绝后同页关闭、重开及负责人恢复，不残留重试提示或丢失草稿', async () => {
  const board = await openDiscussion({ handler: input => input.action === 'list'
    ? listOk([discussion(1)]) : { ok: false, reason: '请执行 org reindex 后重试' } });
  const { host, window, run } = board;
  const draft = () => q(host, '[data-mind-discussion-input]');
  draft().value = '尚未发出的草稿';
  draft().dispatchEvent(new window.Event('change'));
  for (const patch of [{ state: 'done' }, { owner: 'art-p1', ownerReady: false }]) {
    replyButtons(host)[0].click();
    await tick();
    assert.match(alertText(host), /org reindex 后重试/);
    await refreshProject(board, patch);
    assert.equal(replyButtons(host)[0].disabled, true);
    if (patch.state === 'done') {
      assert.match(host.textContent, /项目已关闭.*只读/);
      assert.doesNotMatch(host.textContent, /org reindex/);
    } else assert.match(host.textContent, /暂停派单/);
    await refreshProject(board, { state: 'active', ownerReady: true });
    assert.equal(alertText(host), '');
    assert.equal(draft().value, '尚未发出的草稿');
    assert.equal(replyButtons(host)[0].disabled, false);
  }
  assert.deepEqual(run.calls.map(c => c.input.action), ['list', 'reply', 'reply']);
});

test('顶部刷新：只读和恢复都保留讨论读取错误，读成功才消除', async () => {
  let failed = true;
  const board = await openDiscussion({ handler: () => failed
    ? { ok: false, reason: '讨论读取失败' } : listOk([discussion(1)]) });
  for (const state of ['done', 'active']) {
    await refreshProject(board, { state });
    assert.equal(alertText(board.host), '讨论读取失败');
  }
  assert.equal(board.run.calls.length, 1);
  failed = false;
  refreshButton(board.host).click();
  await tick();
  assert.equal(alertText(board.host), '');
});

test('顶部刷新：在途回复跨关闭，迟到的逐席拒绝不能带回重试提示，仍由原请求释放忙态', async () => {
  let finish;
  const board = await openDiscussion({ handler: input => input.action === 'list'
    ? listOk([discussion(1)]) : new Promise(resolve => { finish = resolve; }) });
  replyButtons(board.host)[0].click();
  await tick();
  await refreshProject(board, { state: 'done' });
  assert.equal(refreshButton(board.host).disabled, true);
  finish({ ok: false, results: [{ seatId: 'art-p1', ok: false, reason: '请重试' }] });
  await tick();
  assert.equal(refreshButton(board.host).disabled, false);
  assert.equal(alertText(board.host), '');
  await refreshProject(board, { state: 'active' });
  assert.equal(alertText(board.host), '');
  assert.deepEqual(board.run.calls.map(c => c.input.action), ['list', 'reply']);
});

test('顶部刷新：已恢复时才到达的旧拒绝不能覆盖并发对账的读取错误', async () => {
  let finish;
  const board = await openDiscussion({ handler: (input, calls) => {
    if (input.action === 'reply') return new Promise(resolve => { finish = resolve; });
    return calls.length === 1 ? listOk([discussion(1)]) : { ok: false, reason: '对账失败' };
  } });
  replyButtons(board.host)[0].click();
  await tick();
  await refreshProject(board, { ownerReady: false, discussionSeq: 4 });
  await refreshProject(board, { ownerReady: true });
  assert.equal(alertText(board.host), '对账失败');
  finish({ ok: false, reason: '上次派发被拒，请重试' });
  await tick();
  assert.equal(alertText(board.host), '对账失败');
  assert.equal(replyButtons(board.host)[0].disabled, false);
  assert.deepEqual(board.run.calls.map(c => c.input.action), ['list', 'reply', 'list']);
});

test('顶部刷新：负责人已在别处恢复，重开卡清除旧拒绝，不自动重开', async () => {
  const snap = snapshot({ projects: [{ projectId: 'repos', state: 'active', owner: 'art-p1', ownerReady: true }] });
  snap.now.rejected = [{ id: 'first', title: '待补证据', project: 'repos', lastNote: '补证据' }];
  let attempts = 0;
  const board = mountBoard({ snapshotData: snap, boardAction: async () => {
    attempts++;
    return { ok: false, reason: '负责人不可用，请执行 org reindex 后重试' };
  } });
  await tick();
  const card = () => q(board.host, '[data-mind-rejected-task="first"]');
  q(card(), '[data-mind-action="reopen"]').click();
  await tick();
  assert.match(alertText(card()), /org reindex 后重试/);
  // 现场核验失败和恢复可能都发生在两次 GET 之间，前后快照均为 ready。
  await refreshProject(board, { ownerReady: true });
  assert.equal(alertText(card()), '');
  assert.match(card().textContent, /打回理由：补证据/);
  assert.equal(attempts, 1);
});

test('重新打开拒绝只落在本次对应的卡片上；换任务或重试不残留', async () => {
  const snap = snapshot();
  snap.now.rejected = ['first', 'second'].map(id => ({ id, title: id, project: 'repos' }));
  let success = false;
  const { host } = mountBoard({ snapshotData: snap, boardAction: async () => success
    ? { ok: true } : { ok: false, reason: '切换至在线根会话' } });
  await tick();
  const card = id => q(host, `[data-mind-rejected-task="${id}"]`);
  const reopen = async id => { q(card(id), '[data-mind-action="reopen"]').click(); await tick(); };
  for (const id of ['first', 'second']) {
    await reopen(id);
    assert.match(alertText(card(id)), new RegExp(`${id}.*切换至在线根会话`));
    assert.equal(alertText(card(id === 'first' ? 'second' : 'first')), '');
  }
  success = true;
  await reopen('second');
  assert.equal(alertText(host), '');
});

test('看板重做·总览：待验收卡片显示验收标准/说明/产物，验收通过走认证动作回调并刷新', async () => {
  const calls = [];
  const task = {
    id: 't-ui-approve', title: '看板验收任务', seat: 'dev-p1', project: 'repos',
    criteria: '接口 200 且回归通过', resultHead: '已完成改动', resultText: '已完成改动\n第二行细节',
    resultTruncated: false, artifactCount: 1, submittedAt: clock,
    artifacts: [{ ref: 'src/a.js', kind: 'file', note: '主改动' }],
  };
  const base = snapshot();
  let board;
  const boardAction = async (sessionId, input) => {
    calls.push({ sessionId, input });
    if (input.verdict === 'done') board.snap.now.submitted = [];
    return { ok: true, state: input.verdict === 'done' ? 'done' : 'rejected' };
  };
  board = mountBoard({
    boardAction,
    snapshotData: { now: { ...base.now, submitted: [task], totals: { ...base.now.totals, submitted: 1 } } },
  });
  await tick();
  const root = board.host;
  assert.match(root.textContent, /看板验收任务/);
  assert.match(root.textContent, /接口 200 且回归通过/);
  assert.match(root.textContent, /第二行细节/);
  assert.match(root.textContent, /src\/a\.js/);
  const approve = q(root, '[data-mind-action="approve"]');
  assert.ok(approve, '待验收卡片必须有验收通过按钮');
  approve.click();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 's1', '动作必须绑定当前根会话');
  assert.deepEqual({ ...calls[0].input }, { action: 'close', id: 't-ui-approve', verdict: 'done' });
  assert.match(statusText(root), /已验收通过 t-ui-approve/);
  assert.ok(!q(root, '[data-mind-task="t-ui-approve"]'), '刷新快照后待验收卡片消失');
});

test('看板重做·总览：打回必须先填写修改要求，确认后发送 rejected + note', async () => {
  const calls = [];
  const task = {
    id: 't-ui-reject', title: '要打回的任务', seat: 'dev-p1', project: 'repos',
    criteria: '标准', resultHead: '交卷', resultText: '交卷', resultTruncated: false,
    artifactCount: 0, artifacts: [], submittedAt: clock,
  };
  const base = snapshot();
  const boardAction = async (sessionId, input) => {
    calls.push({ sessionId, input });
    return { ok: true, state: 'rejected' };
  };
  const board = mountBoard({
    boardAction,
    snapshotData: { now: { ...base.now, submitted: [task], totals: { ...base.now.totals, submitted: 1 } } },
  });
  await tick();
  const root = board.host;
  q(root, '[data-mind-action="reject"]').click();
  await tick();
  const note = q(root, '[data-mind-action="reject-note"]');
  const confirm = q(root, '[data-mind-action="reject-confirm"]');
  assert.ok(note && confirm, '点打回后出现理由输入框与确认按钮');
  assert.equal(confirm.disabled, true, '理由为空时确认打回禁用');
  note.value = '请补边界测试与回归结果';
  note.dispatchEvent(new board.window.Event('change'));
  await tick();
  const confirm2 = q(root, '[data-mind-action="reject-confirm"]');
  assert.equal(confirm2.disabled, false);
  confirm2.click();
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0].input }, {
    action: 'close', id: 't-ui-reject', verdict: 'rejected', note: '请补边界测试与回归结果',
  });
  assert.match(statusText(root), /已打回 t-ui-reject/);
});

test('看板重做·记忆：搜索走只读快照查询，类型筛选在前端即时过滤', async () => {
  const base = snapshot();
  const recent = [
    { id: 'i_1', kind: 'fact', title: '组织约定要同步', scope: 'org', state: 'active', updatedAt: clock, hasIfWrong: true },
    { id: 'i_2', kind: 'lesson', title: '构建踩坑记录', scope: 'project:repos', state: 'active', updatedAt: clock, hasIfWrong: false },
  ];
  const memCalls = [];
  const board = mountBoard({
    boardAction: async (sessionId, input) => {
      memCalls.push({ sessionId, input });
      if (input.action === 'memory_get' && input.id === 'i_2') {
        return {
          ok: true, action: 'memory_get',
          item: {
            id: 'i_2', title: '构建踩坑记录', body: '完整正文：先跑基线再改参数', evidence: 'npm test 退出码 1',
            ifWrong: '不看基线直接改参数', scope: 'project:repos', trust: 'A', sourceType: 'verified', state: 'active',
          },
        };
      }
      return { ok: false, reason: '未预期动作' };
    },
    snapshotData: {
      memory: {
        totals: { all: 2, live: 10, edges: 1, graphEdges: 0 },
        health: { summary: { status: 'ok' }, duplicates: { count: 0 }, derivedEdges: { invalid: { count: 0 } }, disputed: { count: 0 }, maturity: { staleEvidence: { count: 0 } }, zeroHit: { count: 0 }, staleTools: { count: 0 }, missingIfWrong: { count: 0 } },
        scopes: [{ scope: 'org', n: 1 }, { scope: 'project:repos', n: 1 }],
        kinds: [{ kind: 'fact', n: 1 }, { kind: 'lesson', n: 1 }],
        recent,
      },
    },
  });
  await tick();
  const root = board.host;
  const tab = qa(root, 'nav button').find((b) => b.textContent?.includes('记忆'));
  assert.ok(tab, '必须有记忆页签');
  tab.click();
  await tick();
  assert.match(root.textContent, /组织约定要同步/);
  assert.match(root.textContent, /构建踩坑记录/);
  const search = q(root, '[data-mind-memory-search]');
  assert.ok(search, '记忆页必须有搜索框');
  search.value = '构建';
  search.dispatchEvent(new board.window.Event('change'));
  await tick();
  assert.ok(board.fetchLog.some((url) => url.includes('?q=') && decodeURIComponent(url).includes('构建')), '搜索应带 q 查询只读快照');
  q(root, '[data-mind-memory-kind="lesson"]').click();
  await tick();
  assert.match(root.textContent, /构建踩坑记录/);
  assert.doesNotMatch(root.textContent, /组织约定要同步/, '类型筛选到 lesson 后 fact 条目不显示');
  assert.match(root.textContent, /全部 10/, '全部类型徽标用可读存量总数，与分类计数同一口径，不显示当前页长度');
  const scopeSelect = q(root, '[data-mind-memory-scope-select]');
  assert.ok(scopeSelect, '范围筛选用紧凑下拉');
  assert.equal(String(scopeSelect.tagName).toLowerCase(), 'select');
  const scopeOpt = [...scopeSelect.querySelectorAll('option')].find((o) => o.getAttribute('value') === 'project:repos');
  assert.ok(scopeOpt, '范围下拉含可选项目范围');
  scopeOpt.selected = true;
  scopeSelect.dispatchEvent(new board.window.Event('change'));
  await tick();
  assert.ok(board.fetchLog.some((u) => u.includes('scope=') && decodeURIComponent(u).includes('project:repos')), '切换范围触发带 scope 的快照查询');
  const lessonAgain = q(root, '[data-mind-memory-kind="lesson"]');
  if (lessonAgain) { lessonAgain.click(); await tick(); }

  // 点标题展开详情：经认证 memory_get 取回真实正文、出处与反事实。
  q(root, '[data-mind-memory-row="i_2"]').click();
  await tick();
  assert.ok(memCalls.some((c) => c.input.action === 'memory_get' && c.input.id === 'i_2'), '展开详情调用 memory_get 认证动作');
  assert.match(root.textContent, /完整正文：先跑基线再改参数/);
  assert.match(root.textContent, /npm test 退出码 1/);
  assert.match(root.textContent, /不看基线直接改参数/);
});

test('看板重做·档案：快照只给元数据，点击读取正文、编辑并保存走认证动作', async () => {
  const calls = [];
  const doc = { id: 'd_ui_1', title: '旧文档', scope: 'project:repos', owner: 'lead', updatedAt: clock };
  const boardAction = async (sessionId, input) => {
    calls.push({ sessionId, input });
    if (input.action === 'doc_get') {
      return {
        ok: true, action: 'doc_get',
        doc: { id: 'd_ui_1', title: '旧文档', body: '旧正文内容', scope: 'project:repos', sourceRef: '', updatedAt: clock },
        revisions: [],
      };
    }
    if (input.action === 'doc_save') return { ok: true, action: 'doc_save', id: input.id, action2: 'updated' };
    return { ok: false, reason: '未预期动作' };
  };
  const base = snapshot();
  const board = mountBoard({
    boardAction,
    snapshotData: { docs: { total: 1, recent: [doc] }, skills: { builtins: [], drafts: [] } },
  });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('档案')).click();
  await tick();
  assert.match(root.textContent, /旧文档/);
  q(root, '[data-mind-doc-item="d_ui_1"]').click();
  await tick();
  assert.equal(calls[0].input.action, 'doc_get');
  assert.equal(q(root, '[data-mind-doc-title]').value, '旧文档');
  const title = q(root, '[data-mind-doc-title]');
  const body = q(root, '[data-mind-doc-body]');
  title.value = '新标题';
  title.dispatchEvent(new board.window.Event('change'));
  body.value = '新正文加工后的内容';
  body.dispatchEvent(new board.window.Event('change'));
  await tick();
  q(root, '[data-mind-doc-save]').click();
  await tick();
  const save = calls.find((c) => c.input.action === 'doc_save');
  assert.ok(save, '点击保存必须调用 doc_save 认证动作');
  assert.equal(save.input.id, 'd_ui_1');
  assert.equal(save.input.title, '新标题');
  assert.equal(save.input.body, '新正文加工后的内容');
  assert.match(statusText(root), /文档已保存/);
});

test('看板重做·技能：可新建草稿、保存、导出/删除与岗位/席位装载卸载按钮都走认证动作', async () => {
  const calls = [];
  const boardAction = async (sessionId, input) => {
    calls.push({ sessionId, input });
    if (input.action === 'skill_save') return { ok: true, action: 'skill_save', id: 'sd_ui_new', name: input.name, action2: 'added' };
    if (input.action === 'skill_export') return { ok: true, action: 'skill_export', file: 'C:/skills/demo/SKILL.md' };
    if (input.action === 'skill_delete') return { ok: true, action: 'skill_delete', name: 'demo', removedFile: true };
    if (input.action === 'skill_get') return { ok: true, action: 'skill_get', id: input.id, name: 'demo', description: '演示', content: '## 正文', status: 'draft', updatedAt: clock };
    if (input.action === 'post_skill_mount' || input.action === 'post_skill_unmount') return { ok: true, action: input.action, skills: [] };
    if (input.action === 'seat_skill_mount' || input.action === 'seat_skill_unmount') return { ok: true, action: input.action, seatId: input.seat_id, changed: true, effective: [] };
    return { ok: false, reason: '未预期动作' };
  };
  const base = snapshot();
  const board = mountBoard({
    boardAction,
    snapshotData: {
      skills: {
        builtins: [{ name: 'mind-verify', description: '验证与取证', readOnly: true }],
        drafts: [{ id: 'sd_demo', name: 'demo', description: '演示', status: 'draft', updatedAt: clock }],
      },
      people: {
        ...base.people,
        posts: [{ postId: 'plugin-eng', status: 'ok', reason: null, skills: ['demo'] }],
        seats: [{ ...base.people.seats[0], effectiveSkills: ['demo'], skillOverrides: [] }],
      },
    },
  });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('技能')).click();
  await tick();
  assert.match(root.textContent, /mind-verify/);
  assert.match(root.textContent, /只读/);
  q(root, '[data-mind-skill-new]').click();
  await tick();
  const name = q(root, '[data-mind-skill-name]');
  const desc = q(root, '[data-mind-skill-description]');
  const content = q(root, '[data-mind-skill-content]');
  name.value = 'demo-skill';
  name.dispatchEvent(new board.window.Event('change'));
  desc.value = '演示技能';
  desc.dispatchEvent(new board.window.Event('change'));
  content.value = '## 怎么做\n1. 做一步。';
  content.dispatchEvent(new board.window.Event('change'));
  await tick();
  q(root, '[data-mind-skill-save]').click();
  await tick();
  const saved = calls.find((c) => c.input.action === 'skill_save');
  assert.ok(saved, '新建技能保存必须调用 skill_save');
  assert.equal(saved.input.name, 'demo-skill');
  assert.match(saved.input.content, /做一步/);
  // 岗位/席位装载卸载表单
  const pid = q(root, '[data-mind-post-id]'); const ps = q(root, '[data-mind-post-skill]');
  pid.value = 'plugin-eng'; pid.dispatchEvent(new board.window.Event('change'));
  ps.value = 'demo'; ps.dispatchEvent(new board.window.Event('change'));
  await tick();
  q(root, '[data-mind-post-mount]').click();
  await tick();
  assert.ok(calls.some((c) => c.input.action === 'post_skill_mount' && c.input.post_id === 'plugin-eng' && c.input.name === 'demo'));
  const sid = q(root, '[data-mind-seat-id]'); const ss = q(root, '[data-mind-seat-skill]');
  sid.value = 'art-p1'; sid.dispatchEvent(new board.window.Event('change'));
  ss.value = 'demo'; ss.dispatchEvent(new board.window.Event('change'));
  await tick();
  q(root, '[data-mind-seat-unmount]').click();
  await tick();
  assert.ok(calls.some((c) => c.input.action === 'seat_skill_unmount' && c.input.seat_id === 'art-p1' && c.input.name === 'demo'));
});

test('看板重做·档案：删除必须二次确认，取消不发请求，确认后调用 doc_delete', async () => {
  const calls = [];
  const boardAction = async (sessionId, input) => {
    calls.push(input);
    if (input.action === 'doc_get') return { ok: true, doc: { id: 'd_del', title: '待删文档', body: '正文', scope: 'org', sourceRef: '', updatedAt: clock }, revisions: [] };
    if (input.action === 'doc_delete') return { ok: true, action: 'deleted', id: 'd_del', title: '待删文档', backupRevisionId: 7 };
    return { ok: false, reason: '未预期动作' };
  };
  const base = snapshot();
  const board = mountBoard({ boardAction, snapshotData: { docs: { total: 1, recent: [{ id: 'd_del', title: '待删文档', scope: 'org', owner: 'lead', updatedAt: clock }], candidates: [] }, skills: { builtins: [], drafts: [], external: [] } } });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('档案')).click();
  await tick();
  q(root, '[data-mind-doc-item="d_del"]').click();
  await tick();
  q(root, '[data-mind-doc-delete]').click();
  await tick();
  assert.ok(q(root, '[data-mind-doc-delete-confirm]'), '点删除先出现二次确认');
  assert.equal(calls.filter((c) => c.action === 'doc_delete').length, 0);
  q(root, '[data-mind-doc-delete-cancel]').click();
  await tick();
  assert.equal(q(root, '[data-mind-doc-delete-confirm]'), null);
  q(root, '[data-mind-doc-delete]').click();
  await tick();
  q(root, '[data-mind-doc-delete-confirm]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'doc_delete').length, 1);
  assert.match(root.textContent, /已删除文档《待删文档》/);
  assert.equal(q(root, '[data-mind-doc-title]'), null, '删除后编辑区关闭');
});

test('看板重做·流程：总览显示工作流计划、缺口、进度与 M0/派活切片', async () => {
  const plans = [{
    id: 'wp_ui_1', goal: '测试工作流路由面板', profile: 'standard', status: 'active', revision: 2,
    projectId: null, roundCount: 1, stallCount: 0, resetCount: 0, maxRounds: 20, maxStalls: 2, maxResets: 3,
    updatedAt: clock, progress: { satisfied: false, inLoop: false, progressing: true, nextActor: 'seat-dev', instruction: '继续实现核心' },
    slices: [
      { id: 'ws_ui_1', title: '实现核心模块', route: 'delegate', assigneeKind: null, assigneeRef: null, reviewer: null, status: 'planned', requiredRole: 'dev', writeScope: 'src/core.js', fallbackReason: null },
      { id: 'ws_ui_2', title: 'Lead 收尾小改动', route: 'self', m0Reason: '单一小改动可逆', status: 'done', assigneeKind: 'lead', assigneeRef: 'lead' },
    ],
    gaps: [{ slice_id: 'ws_ui_1', code: 'delegate-unassigned', text: '待承接：需要 dev' }],
  }];
  const board = mountBoard({ snapshotData: { workflow: { plans } } });
  await tick();
  const root = board.host;
  assert.match(root.textContent, /工作流路由/);
  assert.match(root.textContent, /测试工作流路由面板/);
  assert.match(root.textContent, /修订 r2/);
  assert.match(root.textContent, /缺口.*待承接：需要 dev/);
  assert.match(root.textContent, /实现核心模块/);
  assert.match(root.textContent, /派活/);
  assert.match(root.textContent, /M0 理由：单一小改动可逆/);
  assert.match(root.textContent, /继续实现核心/);
  assert.ok(root.querySelector('[data-mind-workflow-gaps="wp_ui_1"]'));
});

test('看板重做·流程：snake_case 快照字段同样能显示轮次/写域/角色', async () => {
  const plans = [{
    id: 'wp_snake', goal: '兼容 snake 快照', profile: 'light', status: 'active', revision: 1,
    project_id: 'p-snake', round_count: 2, stall_count: 1, reset_count: 0, max_rounds: 5, max_stalls: 2, max_resets: 3,
    updated_at: clock, slices: [{
      id: 'ws_snake', title: 'snake 切片', route: 'delegate', status: 'planned',
      assignee_kind: 'seat', assignee_ref: 'seat-dev', reviewer: 'reviewer-x',
      write_scope: 'src/x.js', required_role: 'dev', updated_at: clock,
    }],
  }];
  const board = mountBoard({ snapshotData: { workflow: { plans } } });
  await tick();
  const root = board.host;
  assert.match(root.textContent, /p-snake/);
  assert.match(root.textContent, /轮次 2\/5/);
  assert.match(root.textContent, /连续停滞 1\/2/);
  assert.match(root.textContent, /写域：src\/x\.js/);
  assert.match(root.textContent, /角色：dev/);
  assert.match(root.textContent, /承接：seat-dev（seat）/);
});

test('看板重做·档案候选：据此新建先调用 prepare 提取会话草稿并预填，保存时带 candidate_id', async () => {
  const calls = [];
  const boardAction = async (sessionId, input) => {
    calls.push(input);
    if (input.action === 'doc_candidate_list') {
      return { ok: true, candidates: [{ id: 'dc_ui_1', sessionId: 'sess-ui-1', title: '验证标题', excerpt: '候选预览内容', createdAt: clock }] };
    }
    if (input.action === 'doc_candidate_prepare') {
      return { ok: true, action: 'doc_candidate_prepare', id: 'dc_ui_1', title: '会话标题', body: '## 相关请求\n\n请整理方案\n\n## 会话中的主要答复\n\n正文', sourceRef: 'session:sess-ui-1' };
    }
    if (input.action === 'doc_save') return { ok: true, action: 'updated', id: 'd_from_candidate' };
    return { ok: false, reason: '未预期动作' };
  };
  const board = mountBoard({
    boardAction,
    snapshotData: { docs: { total: 0, recent: [], candidates: [{ id: 'dc_ui_1', createdAt: clock }] } },
  });
  await tick();
  assert.equal(calls.length, 0);
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('档案')).click();
  await tick();
  assert.match(root.textContent, /待归档候选/);
  assert.match(root.textContent, /候选预览内容/);
  assert.deepEqual(calls.map((c) => c.action), ['doc_candidate_list']);
  q(root, '[data-mind-doc-candidate-new="dc_ui_1"]').click();
  await tick();
  assert.ok(calls.some((c) => c.action === 'doc_candidate_prepare' && c.id === 'dc_ui_1'));
  assert.equal(q(root, '[data-mind-doc-title]').value, '会话标题');
  assert.match(q(root, '[data-mind-doc-body]').value, /主要答复/);
  assert.equal(q(root, '[data-mind-doc-source]').value, 'session:sess-ui-1');
  q(root, '[data-mind-doc-save]').click();
  await tick();
  const save = calls.find((c) => c.action === 'doc_save');
  assert.ok(save);
  assert.equal(save.candidate_id, 'dc_ui_1');
  assert.equal(save.title, '会话标题');
  assert.match(save.body, /主要答复/);
});

test('向量请求失败时记忆页说明可用的检索方式，恢复后提示消失', async () => {
  const { host, snap } = mountBoard({ snapshotData: { mode: 'memory' } });
  snap.memory.embedding = { failed: true, pending: 4 };
  await tick();
  assert.match(host.textContent, /向量请求失败.*关键词.*4 条/);
  snap.memory.embedding.failed = false;
  q(host, 'header button').click();
  await tick();
  assert.doesNotMatch(host.textContent, /向量请求失败/);
});

test('模式未定不预告组织入口，纯记忆面板只能浏览记忆，读取失败仍不暴露组织入口', async () => {
  const { host, snap } = mountBoard({ snapshotData: { mode: 'memory' } });
  const tabs = () => qa(host, 'nav button').map((b) => b.textContent);
  assert.deepEqual(tabs(), []);
  await tick();
  assert.equal(tabs().length, 1);
  assert.match(tabs()[0], /记忆/);
  snap.ok = false;
  q(host, 'header button').click();
  await tick();
  assert.deepEqual(tabs(), []);
});

test('总览层级：待处理卡排在工作流路由之前，已收口计划不占总览，顶部用紧凑摘要条而非指标卡', async () => {
  const mkPlan = (id, goal, status) => ({
    id, goal, status, profile: 'standard', revision: 1, updatedAt: clock,
    slices: [{ id: id + '_s1', title: goal + '切片', route: 'delegate', status: 'planned' }], gaps: [],
  });
  const base = snapshot();
  const board = mountBoard({
    snapshotData: {
      ...base,
      now: {
        ...base.now,
        totals: { activeSeats: 5, submitted: 1, delegated: 1, staleDelegated: 0, rejected: 0, blocked: 0, liveTasks: 2 },
        submitted: [{ id: 't_overview_1', title: '待验收交卷优先看', criteria: '判据', artifacts: [], submittedAt: clock }],
        delegated: [{ id: 't_overview_2', title: '在途任务第二看', seat: 'art-p1', project: 'repos', hours: 1, stale: false }],
      },
      workflow: { plans: [mkPlan('wp_done_old', '已收口历史计划不该刷屏', 'done'), mkPlan('wp_cancel_old', '已作废计划也不该刷屏', 'cancelled'), mkPlan('wp_live_one', '进行中计划目标', 'active')] },
    },
  });
  await tick();
  const root = board.host;
  const text = root.textContent;
  assert.ok(q(root, '[data-mind-overview-summary]'), '总览顶部是紧凑摘要条');
  assert.ok(text.includes('待验收交卷优先看'), '待验收卡直接可见');
  assert.ok(text.indexOf('待验收交卷优先看') < text.indexOf('工作流路由'), '待验收排在工作流路由之前');
  assert.ok(text.indexOf('在途任务第二看') < text.indexOf('工作流路由'), '在途任务排在工作流路由之前');
  assert.equal(text.includes('已收口历史计划不该刷屏'), false, '已收口计划不在总览工作流面板里刷屏');
  assert.equal(text.includes('已作废计划也不该刷屏'), false, '已作废计划也不在总览工作流面板里刷屏');
  assert.match(text, /进行中计划目标/);
});

test('讨论默认项目：数组首个是已关闭项目时默认选第一个 active 项目，不露出内部 after 游标', async () => {
  const handler = (input) => input.action === 'list'
    ? listOk(input.project_id === 'repos' ? [{ ...discussion(1, '活跃项目的讨论正文'), projectId: 'repos' }] : [])
    : { ok: false };
  const snap = snapshot({
    projects: [
      { projectId: 'closed', state: 'done', goal: 'g', discussionSeq: 0 },
      { projectId: 'repos', state: 'active', goal: 'g', discussionSeq: 1 },
    ],
  });
  const board = await openDiscussion({ handler, snapshotData: snap });
  const select = q(board.host, '[data-mind-discussion-project]');
  const options = [...select.querySelectorAll('option')];
  assert.equal(options[0].getAttribute('value'), 'repos', '下拉把 active 项目排在前面');
  const chosen = options.find((o) => o.selected) || options[0];
  assert.equal(select.value || chosen.getAttribute('value'), 'repos');
  assert.ok(board.run.calls.some((c) => c.input.action === 'list' && c.input.project_id === 'repos'), '默认按 active 项目加载讨论');
  assert.match(board.host.textContent, /活跃项目的讨论正文/);
  assert.doesNotMatch(board.host.textContent, /after=/, '界面文案不暴露内部增量游标');
});

test('技能页安全交互：岗位/席位可点选且有 datalist，强制导出与删除需二次确认', async () => {
  const calls = [];
  const boardAction = async (sessionId, input) => {
    calls.push(input);
    if (input.action === 'skill_get') return { ok: true, action: 'skill_get', id: input.id, name: 'demo', description: '演示', content: '## 正文', status: 'draft' };
    if (input.action === 'skill_export') return { ok: true, action: 'skill_export', name: 'demo', file: 'C:/skills/demo/SKILL.md' };
    if (input.action === 'skill_delete') return { ok: true, action: 'skill_delete', name: 'demo', removedFile: true };
    if (input.action === 'post_skill_mount' || input.action === 'post_skill_unmount') return { ok: true, action: input.action, skills: [] };
    return { ok: false, reason: '未预期动作' };
  };
  const base = snapshot();
  const board = mountBoard({
    boardAction,
    snapshotData: {
      skills: { builtins: [{ name: 'mind-verify', description: '验证', readOnly: true }], drafts: [{ id: 'sd_demo', name: 'demo', description: '演示', status: 'draft' }], external: [] },
      people: {
        ...base.people,
        posts: [{ postId: 'plugin-eng', status: 'ok', reason: null, skills: ['demo'] }],
        seats: [{ ...base.people.seats[0], seatId: 'art-p1', effectiveSkills: ['demo'], skillOverrides: [] }],
      },
    },
  });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('技能')).click();
  await tick();

  const psInput = q(root, '[data-mind-post-skill]');
  const listId = psInput.getAttribute('list');
  assert.ok(listId && root.ownerDocument.getElementById(listId), '技能输入框挂接真实 datalist 提示');

  q(root, '[data-mind-post-pick="plugin-eng"]').click();
  await tick();
  assert.equal(q(root, '[data-mind-post-id]').value, 'plugin-eng', '点选按钮填入岗位 id');
  q(root, '[data-mind-seat-pick="art-p1"]').click();
  await tick();
  assert.equal(q(root, '[data-mind-seat-id]').value, 'art-p1', '点选按钮填入席位 id');

  q(root, '[data-mind-skill-item="sd_demo"]').click();
  await tick();
  assert.ok(q(root, '[data-mind-skill-content]'), '技能编辑器已打开');

  q(root, '[data-mind-skill-export-force]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_export' && c.force === true).length, 0, '未确认前不发强制覆盖导出');
  assert.ok(q(root, '[data-mind-skill-export-force-confirm]'), '显示强制覆盖二次确认');
  q(root, '[data-mind-skill-export-force-confirm]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_export' && c.force === true).length, 1, '确认后才发强制覆盖导出');

  q(root, '[data-mind-skill-delete-current]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_delete').length, 0, '未确认前不发删除');
  assert.ok(q(root, '[data-mind-skill-delete-confirm]'), '显示删除二次确认');
  q(root, '[data-mind-skill-delete-confirm]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_delete').length, 1, '确认后才发删除');
});

test('档案窄屏钻取：窄宽下默认只列列表，点文档进编辑器（列表退场），吸顶返回按钮回到列表', async () => {
  class FakeRO {
    constructor(cb) { this.cb = cb; }
    observe() { this.cb([{ contentRect: { width: 520 } }]); }
    disconnect() {}
  }
  const doc = { id: 'd_n1', title: '窄屏文档', scope: 'org', owner: 'lead', updatedAt: clock };
  const boardAction = async (sessionId, input) => {
    if (input.action === 'doc_get') return { ok: true, doc: { id: 'd_n1', title: '窄屏文档', body: '窄屏正文', scope: 'org', sourceRef: '', updatedAt: clock }, revisions: [] };
    if (input.action === 'doc_candidate_list') return { ok: true, candidates: [] };
    return { ok: false, reason: '未预期动作' };
  };
  const board = mountBoard({
    boardAction, resizeObserver: FakeRO,
    snapshotData: { docs: { total: 1, recent: [doc], candidates: [] } },
  });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('档案')).click();
  await tick();

  assert.ok(q(root, '[data-mind-doc-item="d_n1"]'), '窄屏初始显示列表');
  assert.equal(q(root, '[data-mind-doc-title]'), null, '窄屏未编辑时不并排渲染编辑器');
  assert.equal(q(root, '[data-mind-doc-back]'), null, '列表态不出现返回按钮');

  q(root, '[data-mind-doc-item="d_n1"]').click();
  await tick();
  assert.equal(q(root, '[data-mind-doc-title]')?.value, '窄屏文档', '点文档立即进入编辑器');
  assert.equal(q(root, '[data-mind-doc-item="d_n1"]'), null, '编辑器态列表退场，不用滚过长列表找编辑器');
  assert.ok(q(root, '[data-mind-doc-back]'), '吸顶条提供返回列表按钮');

  q(root, '[data-mind-doc-back]').click();
  await tick();
  assert.equal(q(root, '[data-mind-doc-title]'), null, '返回后编辑器关闭');
  assert.ok(q(root, '[data-mind-doc-item="d_n1"]'), '返回后列表恢复可见');
});

test('档案宽屏双栏：左侧文档列表与右侧编辑区各自独立滚动容器，右侧面板吸顶结构在宽屏启用', async () => {
  const docs = Array.from({ length: 12 }, (_, i) => ({ id: `d_w_${i}`, title: `宽屏文档${i}`, scope: 'org', owner: 'lead', updatedAt: clock - i }));
  const board = mountBoard({ snapshotData: { docs: { total: 12, recent: docs, candidates: [] } } });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('档案')).click();
  await tick();
  const listScroll = q(root, '[data-mind-doc-list-scroll]');
  assert.ok(listScroll, '宽屏列表有独立滚动容器');
  assert.equal(listScroll.querySelectorAll('[data-mind-doc-item]').length, 12, '列表卡片都在内部滚动容器里');
  assert.ok(q(root, '[data-mind-doc-editor-scroll]'), '宽屏右侧编辑区也有独立滚动容器');
  assert.ok(q(root, '[data-mind-doc-list-scroll]').closest('section').style !== undefined, '面板容器可承载吸顶样式');
});

test('记忆健康徽标：derivedFrom.invalid 非零时「坏边」计数与 attention 一致显示（不读错成 derivedEdges）', async () => {
  const health = {
    summary: { status: 'attention' },
    duplicates: { count: 0 }, derivedFrom: { invalid: { count: 3, ids: ['a', 'b', 'c'] } },
    disputed: { count: 0 }, maturity: { staleEvidence: { count: 0 } }, zeroHit: { count: 0 },
    staleTools: { count: 0 }, missingIfWrong: { count: 0 },
  };
  const base = snapshot();
  const board = mountBoard({ snapshotData: { memory: { ...base.memory, health } } });
  await tick();
  const root = board.host;
  qa(root, 'nav button').find((b) => b.textContent?.includes('记忆')).click();
  await tick();
  assert.match(root.textContent, /坏边 3/, '坏边徽标显示 derivedFrom.invalid 的真实条数 3');
});
