/**
 * 「心智空间」群聊页（DiscussionRoom）与新命名的 linkedom 渲染级回归。
 *
 * 与旧夹具的区别：这里实现一个小而完整的 React fiber 模型——每个函数组件有独立 hooks 槽位、
 * 按 key / 位置复用 DOM 节点、只 patch 变化的属性与文本，effect 在提交后统一执行并按依赖清理。
 * 因此它能测出真 React 行为：JSON 未变不重渲染、<li> DOM 引用恒等、PendingBubble 计时器只重绘自己、
 * 卸载清理定时器，而不是每次 render 把整棵 DOM 推倒重建。
 *
 * 群聊通信全部走注入的 runBoardAction（认证 /mind-board/action），不经过 runDiscussion。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { channel, host as createHost } from './helpers/channel-host.js';
import { splitContentSegments } from '../src/room-view.js';
import { openIndex } from '../src/db.js';
import { executeBoardAction } from '../src/board-actions.js';
import { addLesson } from '../src/lessons.js';

const CLIENT = readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8');
const tick = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function makeTimers() {
  let seq = 1;
  const intervals = new Map();
  const timeouts = new Map();
  return {
    intervals, timeouts,
    setInterval(fn, ms) { const id = seq++; intervals.set(id, { fn, ms }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(fn, ms) { const id = seq++; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    countInterval(ms) { return [...intervals.values()].filter((t) => t.ms === ms).length; },
    countTimeout(ms) { return [...timeouts.values()].filter((t) => t.ms === ms).length; },
    fireInterval(ms) { for (const t of [...intervals.values()]) if (t.ms === ms) t.fn(); },
    fireTimeout(ms) { for (const [id, t] of [...timeouts.entries()]) if (t.ms === ms) { timeouts.delete(id); t.fn(); } },
  };
}

function makeMiniReact(document) {
  const renderCounts = {};
  const dirtyFibers = new Set();
  let renderedInPass = new Set();
  let currentFiber = null;
  let containerFiber = null;
  let rootRenderFn = null;
  let rootContainer = null;
  let mounted = false;
  let rootDirty = false;
  let rootRendered = false;
  let flushing = false;
  let scheduled = false;

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  function scheduleRender(target) {
    if (!mounted) return;
    if (target) dirtyFibers.add(target);
    if (!scheduled && !flushing) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (mounted) flush();
      });
    }
  }

  const React = {
    createElement(type, props, ...children) {
      const next = { ...(props ?? {}) };
      if (children.length === 1) next.children = children[0];
      else if (children.length > 1) next.children = children;
      return { type, props: next, key: next.key != null ? String(next.key) : null };
    },
    useState(initial) {
      const f = currentFiber;
      const i = f.hookIndex++;
      if (!f.hooks[i]) f.hooks[i] = { value: typeof initial === 'function' ? initial() : initial };
      const slot = f.hooks[i];
      return [slot.value, (next) => {
        if (f.unmounted) return;
        const v = typeof next === 'function' ? next(slot.value) : next;
        if (Object.is(v, slot.value)) return;
        slot.value = v;
        scheduleRender(f);
      }];
    },
    useRef(initial) {
      const f = currentFiber;
      const i = f.hookIndex++;
      if (!f.hooks[i]) f.hooks[i] = { current: initial };
      return f.hooks[i];
    },
    useMemo(factory, deps) {
      const f = currentFiber;
      const i = f.hookIndex++;
      if (!f.hooks[i] || !depsEqual(f.hooks[i].deps, deps)) f.hooks[i] = { deps, value: factory() };
      return f.hooks[i].value;
    },
    useCallback(fn, deps) { return React.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const f = currentFiber;
      const i = f.hookIndex++;
      const prev = f.hooks[i];
      if (prev && depsEqual(prev.deps, deps)) return;
      if (!prev) f.hooks[i] = { deps, cleanup: null, effectFn: fn, dirtyEffect: true };
      else { f.hooks[i].deps = deps; f.hooks[i].effectFn = fn; f.hooks[i].dirtyEffect = true; }
    },
  };

  const detachRef = (ref, el) => {
    if (!ref) return;
    if (typeof ref === 'function') ref(null);
    else ref.current = null;
    void el;
  };
  const attachRef = (ref, el) => {
    if (!ref) return;
    if (typeof ref === 'function') ref(el);
    else ref.current = el;
  };

  function styleText(style) {
    if (!style || typeof style !== 'object') return '';
    return Object.entries(style)
      .filter(([, v]) => v != null && v !== '')
      .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${v}`)
      .join(';');
  }

  function applyProps(f, oldProps, newProps) {
    const el = f.dom;
    const tag = f.type.toLowerCase();
    if (oldProps.ref !== newProps.ref) {
      detachRef(oldProps.ref, el);
      attachRef(newProps.ref, el);
    }
    if (styleText(oldProps.style) !== styleText(newProps.style)) {
      const s = styleText(newProps.style);
      if (s) el.setAttribute('style', s);
      else el.removeAttribute('style');
    }
    const keys = new Set([...Object.keys(oldProps), ...Object.keys(newProps)]);
    for (const key of keys) {
      if (key === 'children' || key === 'key' || key === 'ref' || key === 'style') continue;
      const ov = oldProps[key];
      const nv = newProps[key];
      if (key.startsWith('on') && (typeof ov === 'function' || typeof nv === 'function')) {
        const type = key.slice(2).toLowerCase();
        el.__eh = el.__eh || {};
        el.__el = el.__el || {};
        if (typeof nv !== 'function') {
          if (el.__el[type]) { el.removeEventListener(type, el.__el[type]); delete el.__eh[type]; delete el.__el[type]; }
        } else {
          el.__eh[type] = nv;
          if (!el.__el[type]) {
            const listener = (ev) => { const fn = el.__eh[type]; if (fn) fn(ev); };
            el.__el[type] = listener;
            el.addEventListener(type, listener);
          }
        }
        continue;
      }
      if (key === 'value') {
        if (tag === 'select' || tag === 'option') {
          if (tag === 'option' && ov !== nv) el.setAttribute('value', String(nv ?? ''));
          continue;
        }
        const targetVal = nv == null ? '' : String(nv);
        if (el.value !== targetVal) { try { el.value = targetVal; } catch { /* 只读属性跳过 */ } }
        continue;
      }
      if (key === 'checked' || key === 'disabled' || key === 'selected') {
        if (ov !== nv) {
          const bv = Boolean(nv);
          try { el[key] = bv; } catch { /* 忽略只读 */ }
          if (key === 'disabled') { if (bv) el.setAttribute('disabled', ''); else el.removeAttribute('disabled'); }
        }
        continue;
      }
      if (ov !== nv) {
        if (nv === undefined || nv === null || nv === false) el.removeAttribute(key);
        else el.setAttribute(key, String(nv));
      }
    }
  }

  function syncSelect(dom, value) {
    if (value === undefined || dom.tagName.toLowerCase() !== 'select') return;
    const opts = dom.querySelectorAll('option');
    let target = null;
    for (const o of opts) {
      const match = String(o.getAttribute('value') ?? '') === String(value ?? '');
      if (match) target = o;
      else if (o.selected) o.selected = false;
    }
    if (target && !target.selected) target.selected = true;
  }

  function buildList(raw) {
    const list = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (item == null || typeof item === 'boolean') continue;
      if (Array.isArray(item)) { out.push({ kind: 'frag', key: null, slotIndex: i, list: item }); continue; }
      if (typeof item === 'string' || typeof item === 'number') {
        out.push({ kind: 'text', key: null, slotIndex: i, text: String(item) });
        continue;
      }
      const key = item.key ?? item.props?.key ?? null;
      out.push({
        kind: typeof item.type === 'function' ? 'comp' : 'host',
        type: item.type, props: item.props ?? {},
        key: key != null ? String(key) : null, slotIndex: i,
      });
    }
    return out;
  }

  function renderCompInto(f) {
    renderedInPass.add(f);
    const name = f.type.name || 'anonymous';
    renderCounts[name] = (renderCounts[name] || 0) + 1;
    currentFiber = f;
    f.hookIndex = 0;
    let out;
    try { out = f.type(f.props); } finally { currentFiber = null; }
    f.children = reconcileChildren(f.children, out, f, f.parentDom);
  }

  function mountFiber(d, parentFiber, parentDom) {
    if (d.kind === 'text') {
      return { kind: 'text', key: null, slotIndex: d.slotIndex, text: d.text, dom: document.createTextNode(d.text), parent: parentFiber, parentDom, children: [] };
    }
    if (d.kind === 'frag') {
      const f = { kind: 'frag', key: null, slotIndex: d.slotIndex, list: d.list, parent: parentFiber, parentDom, children: [] };
      f.children = reconcileChildren([], d.list, f, parentDom);
      return f;
    }
    if (d.kind === 'comp') {
      const f = { kind: 'comp', type: d.type, key: d.key, slotIndex: d.slotIndex, props: d.props, hooks: [], hookIndex: 0, parent: parentFiber, parentDom, children: [], unmounted: false };
      renderCompInto(f);
      return f;
    }
    const dom = document.createElement(d.type);
    const f = { kind: 'host', type: d.type, key: d.key, slotIndex: d.slotIndex, props: {}, dom, parent: parentFiber, parentDom, children: [] };
    applyProps(f, {}, d.props);
    f.props = d.props;
    f.children = reconcileChildren([], d.props.children, f, dom);
    syncSelect(dom, d.props.value);
    return f;
  }

  function updateFiber(f, d) {
    f.slotIndex = d.slotIndex;
    if (f.kind === 'text') {
      if (f.dom.nodeValue !== d.text) f.dom.nodeValue = d.text;
      f.text = d.text;
      return f;
    }
    if (f.kind === 'frag') {
      f.children = reconcileChildren(f.children, d.list, f, f.parentDom);
      return f;
    }
    if (f.kind === 'comp') {
      f.props = d.props;
      renderCompInto(f);
      return f;
    }
    const prevProps = f.props;
    applyProps(f, prevProps, d.props);
    f.props = d.props;
    f.children = reconcileChildren(f.children, d.props.children, f, f.dom);
    syncSelect(f.dom, d.props.value);
    return f;
  }

  function collectDom(f, out) {
    if (f.kind === 'host' || f.kind === 'text') { out.push(f.dom); return; }
    for (const c of f.children) collectDom(c, out);
  }

  function unmountFiber(f) {
    for (const c of f.children) unmountFiber(c);
    if (f.kind === 'comp') {
      f.unmounted = true;
      for (const slot of f.hooks) {
        if (slot && typeof slot.cleanup === 'function') {
          const cleanup = slot.cleanup;
          slot.cleanup = null;
          slot.dirtyEffect = false;
          cleanup();
        }
      }
      return;
    }
    if (f.kind === 'frag') return;
    if (f.kind === 'host') detachRef(f.props?.ref, f.dom);
    if (f.dom.parentNode) f.dom.parentNode.removeChild(f.dom);
  }

  function indexOfDom(parentDom, node) {
    const ch = parentDom.childNodes;
    for (let i = 0; i < ch.length; i += 1) if (ch[i] === node) return i;
    return -1;
  }

  function anchorIndexWhenEmpty(parentFiber, parentDom) {
    if (!parentFiber || parentFiber.kind === 'host' || parentFiber.kind === 'root') return parentDom.childNodes.length;
    let cur = parentFiber;
    while (cur && cur.parent) {
      const par = cur.parent;
      const idx = par.children.indexOf(cur);
      for (let i = idx + 1; i < par.children.length; i += 1) {
        const nodes = [];
        collectDom(par.children[i], nodes);
        for (const n of nodes) if (n.parentNode === parentDom) return indexOfDom(parentDom, n);
      }
      if (par.kind === 'host') break;
      cur = par;
    }
    return parentDom.childNodes.length;
  }

  function reconcileChildren(oldChildren, rawNew, parentFiber, parentDom) {
    // 先记下旧子节点在父 DOM 中的起始位置（局部重渲染时前后还有兄弟组件的 DOM，不能假定从 0 开始）。
    let startIndex = -1;
    for (const o of oldChildren) {
      const nodes = [];
      collectDom(o, nodes);
      for (const n of nodes) {
        if (n.parentNode === parentDom) { startIndex = indexOfDom(parentDom, n); break; }
      }
      if (startIndex >= 0) break;
    }
    if (startIndex < 0) startIndex = anchorIndexWhenEmpty(parentFiber, parentDom);

    const descs = buildList(rawNew);
    const used = new Set();
    const next = [];
    for (const d of descs) {
      let match = null;
      if (d.key != null) {
        match = oldChildren.find((o) => !used.has(o) && o.key === d.key && o.kind === d.kind && o.type === d.type) ?? null;
      } else {
        match = oldChildren.find((o) => !used.has(o) && o.key == null && o.slotIndex === d.slotIndex && o.kind === d.kind && o.type === d.type) ?? null;
      }
      if (match) { used.add(match); next.push(updateFiber(match, d)); }
      else next.push(mountFiber(d, parentFiber, parentDom));
    }
    for (const o of oldChildren) {
      if (!used.has(o)) unmountFiber(o);
    }
    const desired = [];
    for (const nf of next) collectDom(nf, desired);
    for (let k = 0; k < desired.length; k += 1) {
      const node = desired[k];
      const at = parentDom.childNodes[startIndex + k] ?? null;
      if (at !== node) parentDom.insertBefore(node, at);
    }
    parentFiber && (parentFiber.children = next);
    return next;
  }

  function collectDirtyEffects(f, list) {
    if (f.kind === 'comp') {
      for (const slot of f.hooks) if (slot && slot.dirtyEffect) list.push({ fiber: f, slot });
    }
    for (const c of f.children) collectDirtyEffects(c, list);
  }

  const depthOf = (f) => { let d = 0; for (let p = f.parent; p; p = p.parent) d += 1; return d; };

  function runEffects(effects) {
    for (const { fiber, slot } of effects) {
      if (!slot.dirtyEffect || fiber.unmounted) continue;
      slot.dirtyEffect = false;
      if (typeof slot.cleanup === 'function') { const c = slot.cleanup; slot.cleanup = null; c(); }
      const cleanup = slot.effectFn();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : null;
    }
  }

  function flush() {
    if (!mounted) return;
    if (flushing) return;
    flushing = true;
    try {
      let guard = 0;
      do {
        if (rootDirty || !rootRendered) {
          rootDirty = false;
          rootRendered = true;
          dirtyFibers.clear();
          renderedInPass = new Set();
          containerFiber.children = reconcileChildren(containerFiber.children, rootRenderFn(), containerFiber, rootContainer);
          const effects = [];
          for (const c of containerFiber.children) collectDirtyEffects(c, effects);
          runEffects(effects);
          continue;
        }
        const batch = [...dirtyFibers].filter((f) => !f.unmounted);
        dirtyFibers.clear();
        if (batch.length === 0) break;
        renderedInPass = new Set();
        batch.sort((a, b) => depthOf(a) - depthOf(b));
        for (const f of batch) {
          if (f.unmounted || renderedInPass.has(f)) continue;
          renderCompInto(f);
        }
        const effects = [];
        for (const f of batch) if (!f.unmounted) collectDirtyEffects(f, effects);
        runEffects(effects);
      } while (dirtyFibers.size > 0 && ++guard < 60);
    } finally {
      flushing = false;
    }
  }

  return {
    React, renderCounts,
    mountRoot(Component, initialProps, container) {
      let props = initialProps;
      rootRenderFn = () => React.createElement(Component, props);
      rootContainer = container;
      containerFiber = { kind: 'root', children: [] };
      rootDirty = true;
      rootRendered = false;
      mounted = true;
      flush();
      return {
        flush,
        setProps(next) { props = { ...props, ...next }; rootDirty = true; flush(); },
        unmount() {
          if (!mounted) return;
          mounted = false;
          for (const c of containerFiber.children) unmountFiber(c);
          containerFiber.children = [];
          container.textContent = '';
        },
      };
    },
  };
}

const clock = 1_700_000_000_000;

function snapshot(opts = {}) {
  const seats = opts.seats ?? [
    { seatId: 'art-p1', project: 'repos', post: 'plugin-eng', state: 'ready', reasons: [], skills: [], bound: true, bindingStale: false, bindingLive: true },
    { seatId: 'dev-p1', project: 'repos', post: 'plugin-eng', state: 'ready', reasons: [], skills: [], bound: true, bindingStale: false, bindingLive: true },
    { seatId: 'ops-p1', project: 'repos', post: 'ops', state: 'ready', reasons: [], skills: [], bound: false, bindingStale: false, bindingLive: null },
  ];
  const projects = opts.projects ?? [
    { projectId: 'repos', state: 'active', goal: 'g', owner: 'art-p1', ownerReady: true, discussionSeq: 3, discussionActivityAt: 1 },
    { projectId: 'other', state: 'active', goal: 'g', discussionSeq: 1, discussionActivityAt: 1 },
    { projectId: 'closed', state: 'done', goal: 'g', discussionSeq: 0, discussionActivityAt: 0 },
  ];
  return {
    schemaVersion: 1, at: clock, notices: [],
    now: {
      totals: { activeSeats: seats.length, submitted: 0, delegated: 0, staleDelegated: 0, rejected: 0, blocked: 0, liveTasks: 0 },
      staleMs: 86400000, projects, seats, submitted: [], delegated: [], rejected: [],
    },
    memory: { totals: { live: 0, all: 0, edges: 0 }, scopes: [], kinds: [], recent: [] },
    people: { seats, posts: [], orphans: [] },
  };
}

function makeMembers(list) {
  if (list) return list;
  return [
    { seatId: 'art-p1', postId: 'plugin-eng', postLabel: '架构师', displayName: '大肥鱼', color: '#3D7AAD', avatarKind: 'fish', personaId: 'deepseek-fish', modelLabel: 'deepseek/deepseek-chat', isOwner: true, isAdmin: true, enabled: true, ready: true, state: 'ready', reasons: [], busy: false },
    { seatId: 'dev-p1', postId: 'plugin-eng', postLabel: '开发', displayName: '猫猫', color: '#B56576', avatarKind: 'cat', personaId: 'gemini-cat', modelLabel: 'google/gemini-pro', isOwner: false, isAdmin: false, enabled: true, ready: true, state: 'ready', reasons: [], busy: false },
    { seatId: 'ops-p1', postId: 'ops', postLabel: '运维', displayName: '龙娘', color: '#4E8D6E', avatarKind: 'dragon', personaId: 'gpt-dragon', modelLabel: 'openai/gpt-5', isOwner: false, isAdmin: false, enabled: true, ready: false, state: 'blocked', reasons: ['缺少技能 org-ops', '技能待复验'], busy: false },
  ];
}

const segmentsOf = (body) => [{ type: 'text', text: body, lang: '' }];

function userItem(seq, body = `用户消息 ${seq}`, extra = {}) {
  return {
    key: `m-${seq}`, kind: 'user', seq, seatId: null, authorName: '你', color: null,
    avatarKind: 'dot', postLabel: '', modelLabel: '', personaId: null,
    body, segments: segmentsOf(body), quote: null, inReplyToSeq: null, createdAt: clock, ...extra,
  };
}

function seatItem(seq, body = `成员发言 ${seq}`, extra = {}) {
  return {
    key: `m-${seq}`, kind: 'seat', seq, seatId: 'art-p1', authorName: '大肥鱼', color: '#3D7AAD',
    avatarKind: 'fish', postLabel: '架构师', modelLabel: 'deepseek/deepseek-chat', personaId: 'deepseek-fish',
    body, segments: segmentsOf(body), quote: null, inReplyToSeq: null, createdAt: clock, ...extra,
  };
}

/** 有状态的内存群聊服务端：每次 list 返回全新对象副本（模拟 HTTP JSON），便于检验 viewJsonRef 字符串去重。 */
function createRoomServer(init = {}) {
  const projects = {
    repos: { state: 'active', members: makeMembers(init.members), items: [...(init.items ?? [])], room: { adminSeatId: 'art-p1', replyMode: 'admin', maxHops: 4, personaMode: 'medium', writeMode: 'readonly', notice: '一起把群聊界面做好', hasCustomNotice: true, ...(init.room || {}) } },
    other: { state: 'active', members: makeMembers(), items: [...(init.otherItems ?? [])], room: { adminSeatId: 'art-p1', replyMode: 'admin', maxHops: 4, personaMode: 'medium', writeMode: 'readonly', notice: '', hasCustomNotice: false } },
    closed: { state: 'done', members: makeMembers(), items: [...(init.closedItems ?? [])], room: { adminSeatId: 'art-p1', replyMode: 'admin', maxHops: 4, personaMode: 'medium', writeMode: 'readonly', notice: '', hasCustomNotice: false } },
  };
  const server = {
    projects, calls: [],
    failList: null,
    beforeList: null,
    onPost: null,
    nextSeq: 50,
  };

  server.call = async (sessionId, input) => {
    server.calls.push({ sessionId, input });
    if (input.action === 'learning_status') {
      return { ok: true, sharing: true, reviews: [], gaps: [], evidence: [], history: [] };
    }
    if (input.action === 'private_status') return { ok: true, enabled: true, pending: 0, empty: 0, saved: 0, dismissed: 0 };
    const p = projects[input.project_id];
    if (input.action === 'discussion_list') {
      if (server.beforeList) {
        const custom = await server.beforeList(input, sessionId);
        if (custom !== undefined) return custom;
      }
      if (server.failList) return { ok: false, reason: server.failList };
      if (!p) return { ok: false, reason: `项目 ${input.project_id} 不存在` };
      const items = p.items.map((i) => ({ ...i }));
      return {
        ok: true, action: 'discussion_list', projectId: input.project_id,
        workDirectory: init.workDirectory, lead: init.lead,
        projectState: p.state, readOnly: Boolean(p.forceReadOnly), projectEnded: p.state !== 'active',
        lastSeq: items.reduce((m, i) => Math.max(m, i.seq || 0), 0),
        messageCount: items.filter((i) => i.kind === 'user' || i.kind === 'seat').length,
        room: { ...p.room }, members: p.members.map((m) => ({ ...m })), items, entries: items,
        personaOptions: Array.isArray(init.personaOptions)
          ? init.personaOptions.map((o) => ({ ...o }))
          : [{ id: 'card-alpha', name: '测试卡甲', color: '#111111', avatarKind: 'cat' }, { id: 'card-beta', name: '测试卡乙', color: '#222222', avatarKind: 'fox' }],
      };
    }
    if (['discussion_confirm', 'discussion_dismiss'].includes(input.action)) {
      const proposal = p.items.find(item => item.proposalId === input.proposal_id);
      proposal.state = input.action === 'discussion_confirm' ? 'delegated' : 'declined';
      return { ok: true };
    }
    if (input.action === 'discussion_review' || input.action === 'discussion_rework') {
      if (server.onReview) return server.onReview(input, p, sessionId);
      const proposal = p.items.find(item => item.kind === 'proposal' && item.proposalId === input.proposal_id);
      if (input.action !== 'discussion_rework' || proposal?.rework?.seq !== input.seq) throw new Error('意外的验收或返工请求');
      proposal.state = 'delegated';
      delete proposal.rework;
      return { ok: true };
    }
    if (input.action === 'discussion_post') {
      if (server.onPost) return server.onPost(input, p, sessionId);
      if (!p) return { ok: false, reason: '项目不存在' };
      const seq = ++server.nextSeq;
      const entry = userItem(seq, input.body, { inReplyToSeq: input.reply_to_seq ?? null, createdAt: Date.now() });
      p.items.push(entry);
      return { ok: true, entry, seatIds: input.seat_ids ?? [] };
    }
    if (input.action === 'discussion_reply') {
      if (!p) return { ok: false, reason: '项目不存在' };
      return { ok: true, seq: input.seq, seatIds: input.seat_ids };
    }
    if (input.action === 'discussion_stop') {
      if (p) p.items.push({ key: `ev-${++server.nextSeq}`, kind: 'event', seq: server.nextSeq, text: '已停止本轮讨论，已发出的发言保留。', createdAt: Date.now() });
      return { ok: true, interrupted: 1 };
    }
    if (input.action === 'discussion_settings') {
      if (!p) return { ok: false, reason: '项目不存在' };
      Object.assign(p.room, input.patch);
      return { ok: true, room: { ...p.room } };
    }
    if (input.action === 'discussion_member') {
      const m = p?.members.find((x) => x.seatId === input.seat_id);
      if (!m) return { ok: false, reason: `席位 ${input.seat_id} 不存在` };
      Object.assign(m, input.patch);
      if (input.patch.personaOverride !== undefined) {
        m.personaOverride = input.patch.personaOverride;
        m.personaId = input.patch.personaOverride || 'test-follow-model';
      }
      return { ok: true };
    }
    return { ok: false, reason: `未预期的动作 ${input.action}` };
  };
  return server;
}

const cloneJson = (v) => JSON.parse(JSON.stringify(v));

function isPersonaAction(action) {
  const a = String(action ?? '');
  return a.startsWith('persona_') || a.startsWith('avatar_')
    || a === 'lead_persona_save' || a === 'lead_persona_badge'
    || a === 'card_avatar_save' || a === 'user_avatar_save';
}

/** 内存版人设与头像配置服务端：完整实现约定动作，深拷贝返回模拟 HTTP JSON 边界。 */
function createPersonaSettingsServer(init = {}) {
  const defaultPresets = [
    { id: 'deepseek-fish', name: '大肥鱼', aliases: ['肥鱼', 'DS'], color: '#3D7AAD', avatarKind: 'fish', avatarId: 'preset-fish', suggestedMatch: 'deepseek', shortStyle: '清亮直接，先给结论', stylePrompt: '说话清亮直接，先给结论再讲依据，不绕弯子。', origin: 'builtin', avatarUrl: '/mind-avatar/preset-fish' },
    { id: 'gemini-cat', name: '猫猫', aliases: ['猫娘'], color: '#B56576', avatarKind: 'cat', avatarId: 'preset-cat', suggestedMatch: ['gemini', 'google'], shortStyle: '灵巧敏锐，带点俏皮', stylePrompt: '灵巧敏锐，观察细节，语气轻快但有分寸。', origin: 'builtin', avatarUrl: '/mind-avatar/preset-cat' },
    { id: 'claude-leaf', name: '叶子', aliases: [], color: '#4E8D6E', avatarKind: 'leaf', avatarId: null, suggestedMatch: null, shortStyle: '温和细致，耐心倾听', stylePrompt: '温和细致，把复杂的事讲得清楚有层次。', origin: 'builtin', avatarUrl: '' },
  ];
  const defaultAvatars = [
    { id: 'preset-fish', label: '小鱼头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-fish' },
    { id: 'preset-cat', label: '小猫头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-cat' },
    { id: 'preset-star', label: '星芒头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-star' },
  ];
  const state = {
    presets: cloneJson(init.presets ?? defaultPresets),
    userCards: cloneJson(init.userCards ?? []),
    modelRules: cloneJson(init.modelRules ?? []),
    seatBindings: cloneJson(init.seatBindings ?? {}),
    leadPersona: { enabled: false, mode: 'follow-model', personaId: null, personaMode: 'medium', ...(init.leadPersona || {}) },
    cardAvatarOverrides: cloneJson(init.cardAvatarOverrides ?? {}),
    userAvatarId: init.userAvatarId ?? null,
    seats: cloneJson(init.seats ?? [
      { seatId: 'art-p1', projectId: 'repos', postId: 'plugin-eng', state: 'ready' },
      { seatId: 'dev-p1', projectId: 'repos', postId: 'plugin-eng', state: 'ready' },
    ]),
    avatars: cloneJson(init.avatars ?? defaultAvatars),
  };
  const server = {
    state, calls: [], beforeCall: null, nextCardSeq: 1, nextAvatarSeq: 1,
  };

  const avatarUrlOfId = (avId) => {
    if (!avId) return '';
    const av = state.avatars.find((a) => a.id === avId);
    return av?.url || `/mind-avatar/${encodeURIComponent(avId)}`;
  };
  const effectiveAvatarOf = (card) => {
    if (Object.prototype.hasOwnProperty.call(state.cardAvatarOverrides, card.id)) {
      return avatarUrlOfId(state.cardAvatarOverrides[card.id]);
    }
    return card.avatarUrl || avatarUrlOfId(card.avatarId);
  };
  const withAvatarUrl = (card) => ({ ...cloneJson(card), avatarUrl: effectiveAvatarOf(card) });
  const findAnyCard = (id) => state.userCards.find((c) => c.id === id) || state.presets.find((c) => c.id === id) || null;
  const configPayload = () => ({
    ok: true,
    presets: state.presets.map(withAvatarUrl),
    userCards: state.userCards.map(withAvatarUrl),
    modelRules: cloneJson(state.modelRules),
    seatBindings: cloneJson(state.seatBindings),
    leadPersona: cloneJson(state.leadPersona),
    cardAvatarOverrides: cloneJson(state.cardAvatarOverrides),
    userAvatarId: state.userAvatarId,
    seats: cloneJson(state.seats),
    avatars: cloneJson(state.avatars),
  });

  server.call = async (sessionId, input) => {
    server.calls.push({ sessionId, input: cloneJson(input) });
    if (server.beforeCall) {
      const custom = await server.beforeCall(input, sessionId, server);
      if (custom !== undefined) return custom;
    }
    switch (input?.action) {
      case 'persona_config_get':
        return configPayload();
      case 'persona_card_save': {
        const raw = input.card || {};
        const name = String(raw.name ?? '').trim();
        if (!name) return { ok: false, reason: '昵称不能为空' };
        let id = String(raw.id ?? '').trim();
        if (!id) id = `u-mock${server.nextCardSeq++}`;
        if (state.presets.some((p) => p.id === id) && !state.userCards.some((c) => c.id === id)) {
          return { ok: false, reason: `id ${id} 与内置预设冲突` };
        }
        const card = {
          id, name,
          aliases: Array.isArray(raw.aliases) ? raw.aliases.map(String).filter(Boolean) : [],
          color: String(raw.color || '#5B7C99'),
          avatarKind: String(raw.avatarKind || 'dot'),
          avatarId: null,
          shortStyle: String(raw.shortStyle ?? '').trim(),
          stylePrompt: String(raw.stylePrompt ?? '').trim(),
          origin: 'user',
          avatarUrl: '',
        };
        const idx = state.userCards.findIndex((c) => c.id === id);
        if (idx >= 0) {
          card.avatarId = state.userCards[idx].avatarId ?? null;
          state.userCards[idx] = card;
        } else state.userCards.push(card);
        return { ok: true, card: withAvatarUrl(card) };
      }
      case 'persona_card_delete': {
        const pid = input.persona_id;
        state.userCards = state.userCards.filter((c) => c.id !== pid);
        state.modelRules = state.modelRules.filter((r) => r.personaId !== pid);
        for (const [k, v] of Object.entries(state.seatBindings)) if (v === pid) delete state.seatBindings[k];
        if (state.leadPersona.personaId === pid) state.leadPersona.personaId = null;
        delete state.cardAvatarOverrides[pid];
        return { ok: true };
      }
      case 'persona_mount_save':
        if (input.model_rules !== undefined) state.modelRules = cloneJson(input.model_rules);
        if (input.seat_bindings !== undefined) state.seatBindings = cloneJson(input.seat_bindings);
        return { ok: true, modelRules: cloneJson(state.modelRules), seatBindings: cloneJson(state.seatBindings) };
      case 'lead_persona_save':
        state.leadPersona = { ...state.leadPersona, ...cloneJson(input.lead_persona || {}) };
        return { ok: true, leadPersona: cloneJson(state.leadPersona) };
      case 'card_avatar_save':
        state.cardAvatarOverrides[String(input.persona_id)] = input.avatar_id ?? null;
        return { ok: true, cardAvatarOverrides: cloneJson(state.cardAvatarOverrides) };
      case 'user_avatar_save':
        state.userAvatarId = input.avatar_id ?? null;
        return { ok: true, userAvatarId: state.userAvatarId };
      case 'avatar_upload': {
        if (!input.data_base64) return { ok: false, reason: '缺少图片数据' };
        const n = server.nextAvatarSeq++;
        const av = {
          id: `av-custom-${n}`, label: String(input.label || `上传头像 ${n}`), group: 'custom',
          author: '本机用户', license: '自有图片', sourceUrl: '', custom: true,
          url: `/mind-avatar/av-custom-${n}`,
        };
        state.avatars.push(av);
        return { ok: true, avatar: cloneJson(av) };
      }
      case 'avatar_delete':
        state.avatars = state.avatars.filter((a) => !(a.id === input.avatar_id && a.custom));
        return { ok: true };
      case 'persona_import': {
        let parsed;
        try { parsed = JSON.parse(String(input.json_text || '')); } catch { return { ok: false, reason: 'JSON 解析失败' }; }
        let list = [];
        if (Array.isArray(parsed)) list = parsed;
        else if (parsed && Array.isArray(parsed.personas)) list = parsed.personas;
        else if (parsed && typeof parsed === 'object') list = [parsed];
        if (list.length === 0) return { ok: false, reason: '没有找到可导入的人设卡' };
        let count = 0;
        for (const item of list) {
          if (!item || typeof item !== 'object' || !String(item.name || '').trim()) continue;
          let id = String(item.id || '').trim();
          if (!id || state.presets.some((p) => p.id === id) || state.userCards.some((c) => c.id === id)) {
            id = `u-imp${server.nextCardSeq++}`;
          }
          const card = {
            id, name: String(item.name).trim(),
            aliases: Array.isArray(item.aliases) ? item.aliases.map(String) : [],
            color: item.color || '#5B7C99', avatarKind: item.avatarKind || 'dot', avatarId: null,
            shortStyle: String(item.shortStyle || ''), stylePrompt: String(item.stylePrompt || ''),
            origin: 'user', avatarUrl: '',
          };
          state.userCards.push(card);
          count += 1;
        }
        return { ok: true, importedCount: count, userCards: state.userCards.map(withAvatarUrl) };
      }
      case 'lead_persona_badge': {
        const lp = state.leadPersona;
        const targetId = lp.mode === 'fixed' && lp.personaId ? lp.personaId : 'deepseek-fish';
        const card = findAnyCard(targetId);
        return {
          ok: true,
          enabled: Boolean(lp.enabled),
          mode: lp.mode || 'follow-model',
          personaId: lp.personaId ?? null,
          personaMode: lp.personaMode || 'medium',
          effectivePersonaId: lp.enabled ? (card?.id ?? null) : null,
          name: card?.name || '',
          avatarUrl: card ? effectiveAvatarOf(card) : '',
          modelLabel: 'deepseek/deepseek-chat',
        };
      }
      default:
        return undefined;
    }
  };
  return server;
}

function makeRun(handler) {
  const calls = [];
  const run = (sessionId, input) => {
    calls.push({ sessionId, input });
    return Promise.resolve().then(() => handler(input, calls, sessionId));
  };
  return { run, calls };
}

function mountBoard(opts = {}) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
  const mini = makeMiniReact(document);
  const { React, renderCounts } = mini;
  const timers = makeTimers();
  let definition;
  window.__ModuleLoader__ = { load(value) { definition = value; } };
  window.AbortController = AbortController;
  const snap = snapshot(opts.snapshotProjects ? { projects: opts.snapshotProjects } : {});
  if (opts.snapshotData) Object.assign(snap, opts.snapshotData);
  const fetchLog = [];
  runInNewContext(CLIENT, {
    window, document, AbortController, queueMicrotask, console, crypto: opts.crypto ?? globalThis.crypto,
    sessionStorage: opts.sessionStorage,
    navigator: opts.navigator,
    ResizeObserver: opts.resizeObserver ?? undefined,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    fetch: async (url, init) => {
      fetchLog.push(String(url));
      if (opts.fetchAction && String(url) === '/mind-board/action') return opts.fetchAction(init);
      return { ok: true, status: 200, json: async () => ({ ok: true, ...snap }) };
    },
  });
  assert.ok(definition, '客户端必须经 window.__ModuleLoader__.load 注册');
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react', 'React 只能由宿主提供');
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
  const sidebar = registered.find(([def]) => def.name === 'sidebar.panellist');
  assert.equal(typeof main?.[1], 'function', 'main 槽必须登记看板组件');
  const host = document.getElementById('host');
  const run = makeRun(opts.handler ?? (() => ({ ok: false, reason: 'runDiscussion 不应被群聊调用' })));
  const roomServer = createRoomServer(opts.room ?? {});
  const personaServer = createPersonaSettingsServer(opts.persona ?? {});
  const actionCalls = [];
  const baseBoardAction = opts.boardAction ?? (opts.fetchAction ? main[0].inject().runBoardAction : roomServer.call);
  const activeBoardAction = async (sessionId, input) => {
    actionCalls.push({ sessionId, input });
    if (isPersonaAction(input?.action)) {
      const r = await personaServer.call(sessionId, input);
      if (r !== undefined) return r;
    }
    return baseBoardAction(sessionId, input);
  };
  const localT = (key) => key; // 宿主未收录 key 时原样返回，触发 client.js 内 fallback 本地字典
  let sessionSnapshot = opts.sessionId === null
    ? { byId: {} }
    : { byId: { [opts.sessionId ?? 's1']: { id: opts.sessionId ?? 's1', retainedBy: { mainView: 1 } } } };
  const handle = mini.mountRoot(main[1], {
    runDiscussion: run.run,
    runBoardAction: activeBoardAction,
    t: opts.t ?? localT,
    useSessions: (selector) => selector(sessionSnapshot),
    ...(opts.processAvatarFile ? { processAvatarFile: opts.processAvatarFile } : {}),
  }, host);
  return {
    document, window, host, run, timers, renderCounts, roomServer, personaServer, actionCalls, locales, fetchLog, sidebar, snap, mini, main,
    handle,
    rerender() { handle.flush(); },
    unmount() { handle.unmount(); },
    async swapSession(id) {
      sessionSnapshot = id ? { byId: { [id]: { id, retainedBy: { mainView: 1 } } } } : { byId: {} };
      handle.setProps({ useSessions: (selector) => selector(sessionSnapshot) });
      await tick();
    },
  };
}

const q = (root, selector) => root.querySelector(selector);
const qa = (root, selector) => [...root.querySelectorAll(selector)];
const alertText = (root) => q(root, '[role="alert"]')?.textContent ?? '';
const roomRoot = (host) => q(host, '[data-mind-discussion-room]');

const tabButton = (host, label) => qa(host, 'nav button').find((b) => (b.textContent ?? '').startsWith(label));
const selectOption = async (board, select, value) => {
  const opt = [...select.querySelectorAll('option')].find((o) => o.getAttribute('value') === String(value));
  assert.ok(opt, `下拉选项存在：${value}`);
  opt.selected = true;
  select.dispatchEvent(new board.window.Event('change', { bubbles: true }));
  await tick();
};
const setValue = async (board, el, value) => {
  el.value = value;
  if ('selectionStart' in el || el.tagName.toLowerCase() === 'textarea') el.selectionStart = String(value).length;
  el.dispatchEvent(new board.window.Event('change', { bubbles: true }));
  await tick();
};
const pressKey = async (board, el, key, opts = {}) => {
  const e = new board.window.Event('keydown', { bubbles: true, cancelable: true });
  e.key = key;
  e.shiftKey = Boolean(opts.shiftKey);
  e.isComposing = Boolean(opts.isComposing);
  el.dispatchEvent(e);
  await tick();
  return e;
};

async function openDiscussion(opts = {}) {
  const board = mountBoard(opts);
  await tick();
  const tab = tabButton(board.host, '群聊');
  assert.ok(tab, '必须有「群聊」页签');
  tab.click();
  await tick();
  return board;
}

// ───────────────────────── 群聊与命名回归 ─────────────────────────

test('命名焕新：侧栏/标题/aria-label 为「心智空间」，七个页签顺序正确，词条已收敛且群聊无旧徽标', async () => {
  assert.equal(CLIENT.includes('心智看板'), false, 'ui/client.js 不再出现旧界面名「心智看板」');
  const projects = [
    { projectId: 'repos', state: 'active', goal: 'g' },
    { projectId: 'alpha', state: 'cancelled', goal: 'g' },
    { projectId: 'closed', state: 'done', goal: 'g' },
  ];
  const board = mountBoard({ snapshotProjects: projects });
  await tick();
  assert.equal(board.sidebar?.[0]?.label(), '心智空间', '侧栏入口标签是「心智空间」');
  assert.equal(q(board.host, 'h1')?.textContent, '心智空间');
  assert.equal(q(board.host, 'nav')?.getAttribute('aria-label'), '心智空间');
  const labels = qa(board.host, 'nav button').map((b) => (b.textContent ?? '').replace(/\d+$/, ''));
  assert.deepEqual(labels, ['近况', '群聊', '记忆', '成员', '档案', '技能', '设置']);

  assert.equal(board.locales.zh['discussion.tab'], '群聊');
  assert.equal(board.locales.en['discussion.tab'], 'Chat');
  assert.equal(board.locales.zh['discussion.project'], '项目');
  assert.equal(board.locales.zh['discussion.refresh'], '刷新');
  assert.equal(board.locales.en['discussion.refresh'], 'Refresh');
  assert.equal(board.locales.zh['discussion.loading'], '打开中…');
  assert.equal(board.locales.en['discussion.loading'], 'Opening…');
  for (const dead of ['dispatch', 'receipt', 'discussion', 'reply', 'replying', 'sent', 'dispatched', 'dispatchedMulti', 'partialFailure', 'alreadyDispatched', 'entries', 'readySeat', 'noSeat', 'empty']) {
    assert.equal(`discussion.${dead}` in board.locales.zh, false, `死词条 discussion.${dead} 已删除（zh）`);
    assert.equal(`discussion.${dead}` in board.locales.en, false, `死词条 discussion.${dead} 已删除（en）`);
  }
  for (const kept of ['snapshot', 'ownerAbsent', 'ownerPending', 'ownerUnverified', 'ownerBlocked', 'recheck', 'reopenFailed', 'reopenNoRoot', 'readOnly']) {
    assert.match(board.locales.zh[`discussion.${kept}`], /[一-龥]/, `保留词条 discussion.${kept} 仍有中文`);
    assert.ok(board.locales.en[`discussion.${kept}`].length > 0, `保留词条 discussion.${kept} 仍有英文`);
  }

  tabButton(board.host, '群聊').click();
  await tick();
  const room = roomRoot(board.host);
  assert.ok(room, '群聊页渲染 DiscussionRoom');
  assert.doesNotMatch(room.textContent, /submitted|\bdone\b|项目内统一时间线/);
  assert.equal(q(room, '[data-mind-discussion-reply]'), null);
  assert.equal(q(room, 'input[type="checkbox"]'), null);
  const opts = qa(q(room, '[data-mind-discussion-project]'), 'option').map((o) => o.textContent);
  assert.deepEqual(opts, ['repos · 进行中', 'alpha · 已取消', 'closed · 已完结']);
  board.unmount();
});

// ───────────────────────── 心智空间 UI 优化回归 ─────────────────────────

test('UI 样式注入：根作用域令牌、交互态与 reduced-motion，卸载随根移除', async () => {
  const board = mountBoard();
  await tick();
  const root = q(board.host, '[data-mind-board="root"]');
  const style = q(board.host, 'style[data-mind-ui-style]');
  assert.ok(style, '样式表由面板根节点管理');
  assert.ok(root && style.parentNode === root, '样式表在面板根作用域内，不写 document.body');
  const css = style.textContent;
  for (const ui of ['button', 'tab', 'chip', 'card', 'input', 'search', 'empty', 'section-head']) {
    assert.ok(css.includes(`[data-mind-ui="${ui}"]`), `样式覆盖 ${ui}`);
  }
  for (const pseudo of [':hover', ':active', ':focus-visible']) assert.ok(css.includes(pseudo), pseudo);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /transition-duration: 0\.001ms !important/);
  const variables = [...css.matchAll(/var\((--[a-z0-9-]+)/gi)].map((m) => m[1]);
  assert.ok(variables.length > 0);
  assert.deepEqual([...new Set(variables)].filter((v) => !v.startsWith('--dsw-')), [], '只引用宿主 --dsw-* 变量');
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '不写死浅色/深色专属色值');
  assert.doesNotMatch(css, /(^|\n)\s*(html|body|:root|\*)\b/, '不覆盖宿主全局选择器');
  assert.doesNotMatch(css, /\b(?:done|submitted|dispatch|receipt)\b/, '样式文本不污染界面文案断言');
  assert.equal(qa(board.host, 'style[data-mind-ui-style]').length, 1);
  board.unmount();
  assert.equal(q(board.host, 'style[data-mind-ui-style]'), null, '卸载后不留样式节点');
});

test('顶栏与页签：选中态不改字重、aria-current 随页签移动、窄屏有媒体查询与横向滚动', async () => {
  const board = mountBoard();
  await tick();
  const root = board.host;
  assert.equal(q(root, 'h1[data-mind-ui="title"]').textContent, '心智空间');
  assert.match(q(root, 'header [data-mind-ui="subtitle"]').textContent, /先处理要紧的/);
  const nav = q(root, 'nav[aria-label="心智空间"]');
  assert.equal(nav.getAttribute('data-mind-ui'), 'tabs');
  const navStyle = nav.getAttribute('style') || '';
  assert.match(navStyle, /overflow-x:auto/);
  assert.match(navStyle, /max-width:100%/);
  const tabs = qa(nav, 'button');
  assert.equal(tabs.length, 7);
  for (const tab of tabs) assert.equal(tab.getAttribute('data-mind-ui'), 'tab');
  assert.equal(tabs[0].getAttribute('data-mind-active'), 'true');
  assert.equal(tabs[0].getAttribute('aria-current'), 'page');
  assert.equal(tabs.filter((b) => b.getAttribute('aria-current') === 'page').length, 1);
  const css = q(root, 'style[data-mind-ui-style]').textContent;
  const activeRule = css.split('\n').find((line) => line.includes('[data-mind-ui="tab"][data-mind-active="true"] {'));
  assert.ok(activeRule, '选中态规则存在');
  assert.doesNotMatch(activeRule, /font-weight/, '选中态不改字重，避免页签宽度跳动');
  assert.match(css, /@media \(max-width: 1024px\)/);
  assert.match(css, /\[data-mind-ui="content"\]/);
  assert.equal(q(root, 'header button').getAttribute('data-mind-ui'), 'button');
  tabButton(root, '记忆').click();
  await tick();
  assert.equal(tabButton(root, '记忆').getAttribute('aria-current'), 'page');
  assert.equal(tabButton(root, '记忆').getAttribute('data-mind-active'), 'true');
  assert.equal(tabButton(root, '近况').getAttribute('aria-current'), null);
  board.unmount();
});

test('近况：指标卡强调、任务/项目分层、合并空态去重与行动按钮层级', async () => {
  const base = snapshot();
  const board = mountBoard({
    snapshotData: {
      now: {
        ...base.now,
        totals: { ...base.now.totals, submitted: 1, delegated: 1, staleDelegated: 1, rejected: 1 },
        submitted: [{ id: 't-ui-hier', title: '待验收任务', seat: 'dev-p1', project: 'repos', criteria: '回归通过', resultText: '已完成改动', artifacts: [], submittedAt: clock }],
        delegated: [{ id: 't-ui-delegated', title: '在途任务', seat: 'dev-p1', project: 'repos', hours: 2, stale: true }],
        rejected: [{ id: 't-ui-rejected', title: '打回任务', seat: 'dev-p1', lastNote: '补边界测试' }],
        projects: [{ projectId: 'repos', state: 'active', goal: '照亮目标', owner: 'art-p1', ownerReady: true, nextAction: '补齐回归', openTasks: 2 }],
      },
    },
    boardAction: async () => ({ ok: true }),
  });
  await tick();
  const root = board.host;
  assert.ok(q(root, '[data-mind-overview-summary][data-mind-ui="metrics-panel"]'));
  assert.equal(qa(root, '[data-mind-ui="metrics-grid"] [data-mind-ui="metric"]').length, 4);
  assert.equal(q(root, '[data-mind-ui="metric"][data-mind-tone="brand"] [data-mind-ui="metric-value"]').textContent, '1');
  const task = q(root, '[data-mind-task="t-ui-hier"]');
  assert.equal(task.getAttribute('data-mind-tone'), 'brand');
  assert.ok(q(task, '[data-mind-ui="result-block"]'));
  assert.equal(q(task, '[data-mind-action="approve"]').getAttribute('data-mind-variant'), 'primary');
  assert.equal(q(task, '[data-mind-action="reject"]').getAttribute('data-mind-variant'), 'ghost');
  assert.equal(q(root, '[data-mind-rejected-task="t-ui-rejected"]').getAttribute('data-mind-tone'), 'warn');
  assert.equal(q(root, '[data-mind-action="retry"]').getAttribute('data-mind-variant'), 'secondary');
  assert.equal(q(root, '[data-mind-action="reopen"]').getAttribute('data-mind-variant'), 'secondary');
  assert.match(q(root, '[data-mind-ui="next-step"]').textContent, /下一步：补齐回归/);
  assert.match(q(root, '[data-mind-ui="project-foot"]').textContent, /负责人 art-p1.*未结 2 条/);
  assert.equal(qa(root, '[data-mind-ui="empty"]').length, 0, '有任务与项目时不出现空态');
  board.unmount();

  const emptyBoard = mountBoard();
  await tick();
  assert.match(emptyBoard.host.textContent, /当前没有待验收、在途或打回的任务/);
  assert.doesNotMatch(emptyBoard.host.textContent, /没有等待验收的交卷|没有在途任务/, '两类同类空态合并，不重复堆叠');
  assert.equal(qa(emptyBoard.host, '[data-mind-ui="empty"][data-mind-variant="box"]').length, 0, '近况不再连续堆虚线空框');
  const inlineEmpty = q(emptyBoard.host, '[data-mind-ui="empty"][data-mind-variant="inline"]');
  assert.ok(inlineEmpty);
  emptyBoard.unmount();
});

test('记忆：六类徽章分色、行降噪为末端箭头、清除搜索/筛选与无结果出口、详情安全渲染', async () => {
  const kinds = ['fact', 'preference', 'decision', 'lesson', 'method', 'tool'];
  const recent = kinds.map((kind, i) => ({
    id: `i_${kind}`, kind, title: `记忆标题 ${kind}`, scope: i < 3 ? 'org' : 'project:repos',
    state: 'active', updatedAt: clock - i,
  }));
  const board = mountBoard({
    snapshotData: {
      memory: {
        totals: { live: 6, all: 6, edges: 0 },
        health: { summary: { status: 'ok' } },
        scopes: [{ scope: 'org', n: 3 }, { scope: 'project:repos', n: 3 }, { scope: 'seat:repos/empty', n: 0 }],
        kinds: kinds.map((kind) => ({ kind, n: 1 })),
        recent,
      },
    },
    boardAction: async (sessionId, input) => {
      if (input.action === 'memory_get' && input.id === 'i_lesson') {
        return {
          ok: true, action: 'memory_get',
          item: {
            id: 'i_lesson', title: '记忆标题 lesson', trust: 'A', state: 'active',
            body: '完整正文第一行\n<b>粗体</b><script>window.__xss=1</script><img src=x onerror=alert(1)>',
            evidence: '证据 <i>原样</i>', ifWrong: '不看边界直接改', sourceRef: 'src/a.js',
          },
        };
      }
      return { ok: false, reason: '未预期动作' };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '记忆').click();
  await tick();
  const badges = qa(root, '[data-mind-kind]');
  assert.deepEqual(badges.map((b) => b.getAttribute('data-mind-kind')), kinds);
  assert.deepEqual(badges.map((b) => b.getAttribute('data-mind-tone')), ['neutral', 'success', 'warn', 'brand', 'teal', 'violet']);
  assert.equal(new Set(badges.map((b) => b.getAttribute('style') || '')).size, 6, '六类徽章色相各不相同');
  for (const kind of ['method', 'tool']) {
    assert.match(q(root, `[data-mind-kind="${kind}"]`).getAttribute('style'), /color-mix\(in srgb, var\(--dsw-/, '新色调仍由宿主主题变量混合');
  }
  assert.doesNotMatch(root.textContent, /点击标题看详情|点击标题收起/, '每行重复提示已移除');
  assert.equal(qa(root, '[data-mind-ui="row-chevron"]').length, 6);
  for (const item of qa(root, '[data-mind-memory-item]')) {
    assert.equal(item.getAttribute('data-mind-interactive'), null, '记忆卡整卡不伪装可点，只有标题按钮可操作');
  }
  const title = q(root, '[data-mind-memory-row="i_lesson"]');
  assert.equal(title.tagName, 'BUTTON');
  assert.equal(title.getAttribute('aria-expanded'), 'false');
  assert.equal(title.getAttribute('aria-controls'), 'mind-memory-detail-i_lesson');
  assert.equal(q(root, '#mind-memory-detail-i_lesson').hasAttribute('hidden'), true, '收起时 aria-controls 目标为隐藏空壳');
  title.click();
  await tick(12);
  assert.equal(q(root, '[data-mind-memory-row="i_lesson"]').getAttribute('aria-expanded'), 'true');
  const detail = q(root, '[data-mind-memory-detail="i_lesson"]');
  assert.ok(detail);
  assert.equal(detail.getAttribute('id'), 'mind-memory-detail-i_lesson');
  assert.match(detail.textContent, /完整正文第一行/);
  assert.match(detail.textContent, /<script>window\.__xss=1<\/script>/, 'HTML 只作文本展示');
  assert.equal(detail.querySelector('script'), null);
  assert.equal(detail.querySelector('img'), null, '详情不解析注入的 HTML');
  assert.equal(detail.querySelector('b'), null);
  assert.match(detail.textContent, /证据 <i>原样<\/i>/);
  assert.match(detail.textContent, /错了会怎样：不看边界直接改/);
  assert.match(detail.textContent, /来源定位：src\/a\.js/);

  const search = q(root, '[data-mind-memory-search]');
  assert.equal(q(root, '[data-mind-memory-clear]'), null);
  await setValue(board, search, '边界');
  assert.ok(board.fetchLog.some((url) => decodeURIComponent(url).includes('q=边界')));
  assert.ok(q(root, '[data-mind-memory-clear]'));
  q(root, '[data-mind-memory-clear]').click();
  await tick(12);
  assert.equal(q(root, '[data-mind-memory-search]').value, '');
  assert.equal(q(root, '[data-mind-memory-clear]'), null);
  assert.equal(board.fetchLog.at(-1), '/mind-board/snapshot');

  await selectOption(board, q(root, '[data-mind-memory-scope-select]'), 'seat:repos/empty');
  await tick();
  const empty = q(root, '[data-mind-ui="empty"]');
  assert.ok(empty && q(empty, '[data-mind-empty-clear-filters]'));
  assert.equal(q(empty, '[data-mind-empty-clear-filters]').tagName, 'BUTTON');
  assert.equal(q(root, '[data-mind-memory-empty-clear-search]'), null);
  q(root, '[data-mind-empty-clear-filters]').click();
  await tick();
  assert.equal(q(root, '[data-mind-memory-scope-select]').value, 'all');
  assert.ok(q(root, '[data-mind-memory-row="i_fact"]'));

  await setValue(board, q(root, '[data-mind-memory-search]'), '任意');
  q(root, '[data-mind-memory-kind="tool"]').click();
  await tick();
  const resetBtn = q(root, '[data-mind-memory-reset]');
  const scopeSelect = q(root, '[data-mind-memory-scope-select]');
  assert.ok(resetBtn);
  assert.equal(resetBtn.tagName, 'BUTTON');
  assert.equal(resetBtn.parentElement.getAttribute('data-mind-ui'), 'filter-group');
  assert.equal(resetBtn.parentElement, scopeSelect.parentElement, '「重置条件」与范围下拉同属 filter-group');
  assert.notEqual(resetBtn.parentElement.tagName, 'SELECT', '重置按钮不能渲染进 select');
  assert.ok(qa(scopeSelect, '*').every((el) => el.tagName === 'OPTION'), 'select 的直接内容只能是 option');
  assert.equal(q(scopeSelect, '[data-mind-memory-reset]'), null);
  resetBtn.click();
  await tick();
  assert.equal(q(root, '[data-mind-memory-search]').value, '');
  assert.equal(q(root, '[data-mind-memory-kind="all"]').getAttribute('data-mind-active'), 'true');
  assert.equal(q(root, '[data-mind-memory-scope-select]').value, 'all');
  assert.equal(q(root, '[data-mind-memory-reset]'), null);
  board.unmount();

  const emptyBoard = mountBoard({
    snapshotData: { memory: { totals: { live: 0, all: 0, edges: 0 }, health: { summary: { status: 'ok' } }, scopes: [], kinds: [], recent: [] } },
  });
  await tick();
  tabButton(emptyBoard.host, '记忆').click();
  await tick();
  await setValue(emptyBoard, q(emptyBoard.host, '[data-mind-memory-search]'), '找不到');
  await tick();
  assert.match(q(emptyBoard.host, '[data-mind-ui="empty"]').textContent, /没有标题包含「找不到」的记忆/);
  const clearSearch = q(emptyBoard.host, '[data-mind-empty-clear-search]');
  assert.ok(clearSearch);
  clearSearch.click();
  await tick();
  assert.equal(q(emptyBoard.host, '[data-mind-memory-search]').value, '');
  emptyBoard.unmount();
});

test('技能：分区卡片统一，岗位/席位装载共用带标签、说明与状态行的表单，行标题可键盘触达', async () => {
  const base = snapshot();
  const calls = [];
  const board = mountBoard({
    snapshotData: {
      skills: {
        builtins: [{ name: 'mind-verify', description: '验证与取证', readOnly: true }],
        drafts: [{ id: 'sd_demo', name: 'demo', description: '演示技能', status: 'draft' }],
        external: [],
      },
      people: {
        ...base.people,
        posts: [{ postId: 'plugin-eng', status: 'ok', reason: null, skills: ['demo'] }],
        seats: [{ ...base.people.seats[0], seatId: 'art-p1', effectiveSkills: ['demo'], skillOverrides: [] }],
      },
    },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'skill_get') {
        return { ok: true, action: 'skill_get', id: input.id, name: 'demo', description: '演示技能', content: '## 正文', status: 'draft' };
      }
      return { ok: true, action: input.action };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '技能').click();
  await tick();
  const titles = qa(root, '[data-mind-card-kind="section"] [data-mind-ui="section-title"]').map((el) => el.textContent);
  for (const title of ['内建技能', '技能库', '技能编辑', '岗位技能装载', '席位技能覆盖']) assert.ok(titles.includes(title), title);

  for (const [form, labels] of [['post-skill', ['岗位 ID', '技能 ID']], ['seat-skill', ['席位 ID', '技能 ID']]]) {
    const el = q(root, `[data-mind-form="${form}"]`);
    assert.ok(el, form);
    assert.equal(el.getAttribute('data-mind-ui'), 'form-grid');
    assert.deepEqual(qa(el, '[data-mind-ui="field-label"]').map((x) => x.textContent), labels);
    assert.equal(qa(el, '[data-mind-ui="field-hint"]').length, 2);
    assert.equal(q(el, '[data-mind-ui="form-status"]').getAttribute('data-mind-ready'), 'false');
  }
  assert.equal(q(root, '[data-mind-post-mount]').disabled, true);
  assert.equal(q(root, '[data-mind-post-mount]').getAttribute('data-mind-variant'), 'primary');
  assert.equal(q(root, '[data-mind-post-unmount]').getAttribute('data-mind-variant'), 'secondary');
  assert.match(q(root, '[data-mind-form="post-skill"] [data-mind-ui="form-status"]').textContent, /填写岗位与技能后/);
  await setValue(board, q(root, '[data-mind-post-id]'), 'plugin-eng');
  await setValue(board, q(root, '[data-mind-post-skill]'), 'demo');
  assert.equal(q(root, '[data-mind-post-mount]').disabled, false);
  assert.equal(q(root, '[data-mind-form="post-skill"] [data-mind-ui="form-status"]').getAttribute('data-mind-ready'), 'true');
  assert.match(q(root, '[data-mind-form="post-skill"] [data-mind-ui="form-status"]').textContent, /目标：plugin-eng · 技能 demo/);
  await setValue(board, q(root, '[data-mind-seat-id]'), 'art-p1');
  await setValue(board, q(root, '[data-mind-seat-skill]'), 'demo');
  assert.equal(q(root, '[data-mind-seat-mount]').disabled, false);
  assert.equal(q(root, '[data-mind-form="seat-skill"] [data-mind-ui="form-status"]').getAttribute('data-mind-ready'), 'true');

  const open = q(root, '[data-mind-skill-open="sd_demo"]');
  assert.ok(open, '技能行标题是可聚焦按钮');
  assert.equal(open.tagName, 'BUTTON');
  assert.equal(open.getAttribute('data-mind-ui'), 'row-title');
  open.click();
  await tick(12);
  assert.equal(calls.filter((c) => c.action === 'skill_get').length, 1, '点标题只读一次，不冒泡重复请求');
  assert.equal(q(root, '[data-mind-skill-name]').getAttribute('data-mind-ui'), 'input');
  assert.ok(qa(root, '[data-mind-ui="field-label"]').map((el) => el.textContent).includes('技能名（kebab-case）'));
  assert.ok(q(root, '[data-mind-skill-item="sd_demo"]').getAttribute('data-mind-interactive') === 'true');
  board.unmount();
});

test('设置：六个分区统一为分区卡片，收起展开保持结构与未保存草稿', async () => {
  const board = await openSettings();
  const { host } = board;
  const sections = qa(host, '[data-mind-settings-root] [data-mind-ui="card"][data-mind-card-kind="section"]');
  assert.equal(sections.length, 6, '成员学习、私聊回顾、Lead 人设、群聊挂载、卡库、导入导出统一为分区卡片');
  for (const sel of ['[data-mind-set-lead]', '[data-mind-set-mounts]', '[data-mind-set-cards]', '[data-mind-io]']) {
    const el = q(host, sel);
    assert.ok(el);
    assert.equal(el.getAttribute('data-mind-ui'), 'card');
    assert.equal(el.getAttribute('data-mind-card-kind'), 'section');
    assert.ok(q(el, '[data-mind-ui="section-title"]'));
  }
  const titles = qa(host, '[data-mind-settings-root] [data-mind-ui="section-title"]').map((el) => el.textContent);
  for (const title of ['成员学习', 'Lead 私聊回顾', 'Lead 会话人设（私聊陪伴）', '群聊人设挂载（默认不挂载）', '人设卡库（内置预设与我的卡）', '导入 / 导出卡包']) {
    assert.ok(titles.includes(title), title);
  }

  const toggle = q(host, '[data-mind-mounts-toggle]');
  assert.equal(toggle.getAttribute('data-mind-variant'), 'secondary');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  q(host, '[data-mind-rule-add]').click();
  await tick();
  await setValue(board, q(host, '[data-mind-rule-keyword]'), 'unsaved-draft');
  toggle.click();
  await tick();
  assert.equal(q(host, '[data-mind-set-mounts]').getAttribute('data-mind-card-kind'), 'section', '收起后分区卡片仍在');
  assert.equal(q(host, '[data-mind-mounts-toggle]').getAttribute('aria-expanded'), 'false');
  assert.equal(q(host, '[data-mind-mounts-body]'), null);
  q(host, '[data-mind-mounts-toggle]').click();
  await tick();
  assert.equal(q(host, '[data-mind-rule-keyword]').value, 'unsaved-draft', '收起再展开草稿不丢');
  assert.match(q(host, '[data-mind-model-rules]').textContent, /有未保存修改/);

  const io = q(host, '[data-mind-io-toggle]');
  assert.equal(io.getAttribute('aria-expanded'), 'true', '导入导出默认展开，与其它分区一致');
  assert.equal(q(host, '[data-mind-io-text]').getAttribute('data-mind-ui'), 'input');
  io.click();
  await tick();
  assert.equal(q(host, '[data-mind-io-toggle]').getAttribute('aria-expanded'), 'false');
  assert.equal(q(host, '[data-mind-io-text]'), null);
  q(host, '[data-mind-io-toggle]').click();
  await tick();
  assert.equal(q(host, '[data-mind-io-text]').getAttribute('data-mind-ui'), 'input');
  assert.equal(q(host, '[data-mind-io-toggle]').getAttribute('aria-expanded'), 'true');
  board.unmount();
});

test('sessionId 为空：不发任何 discussion 请求，显示「先打开一个聊天窗口再进房间。」且禁用输入发送', async () => {
  const board = await openDiscussion({ sessionId: null });
  assert.equal(board.actionCalls.filter((c) => String(c.input.action).startsWith('discussion_')).length, 0, '无 sessionId 时不发请求');
  const room = roomRoot(board.host);
  assert.match(room.textContent, /先打开一个聊天窗口再进房间。/);
  assert.equal(q(room, '[data-mind-discussion-input]').disabled, true);
  assert.equal(q(room, '[data-mind-discussion-send]').disabled, true);

  await board.swapSession('s9');
  assert.ok(board.actionCalls.some((c) => c.input.action === 'discussion_list' && c.sessionId === 's9' && c.input.session_id === 's9'));
  board.unmount();
});

test('多个主窗口同时保留时群聊不借任意一个窗口派单', async () => {
  const board = await openDiscussion({ sessionId: null });
  const rows = ['root-a', 'root-b'].map(id => [id, { id, retainedBy: { mainView: 1 } }]);
  board.handle.setProps({ useSessions: select => select({ byId: Object.fromEntries(rows) }) });
  await tick();
  const room = roomRoot(board.host);
  assert.match(room.textContent, /多个主会话/);
  assert.equal(q(room, '[data-mind-discussion-send]').disabled, true);
  assert.equal(board.actionCalls.some(c => c.input.action.startsWith('discussion_')), false);
  await board.swapSession('root-b');
  assert.ok(board.actionCalls.some(c => c.input.action === 'discussion_list' && c.sessionId === 'root-b'));
  board.unmount();
});

test('群聊确认卡展示范围、目录及验收，确认只提交原卡标识，支持拒绝和引用交付', async () => {
  const proposal = { kind: 'proposal', seq: 2, proposalId: 'p2', title: '修复双击', authorName: 'Lead',
    seatId: 'dev-p1', displayName: '开发乙', scope: 'ui/save.js', criteria: '只提交一次', state: 'pending' };
  const board = await openDiscussion({ room: { workDirectory: '/fixture', lead: { seatId: 'leader', displayName: 'Astra' },
    items: [userItem(1, '请修一下'), proposal, { ...proposal, seq: 3, proposalId: 'p3' },
      { kind: 'receipt', seq: 4, state: 'submitted', body: '失败用例已修复', seatId: 'dev-p1', authorName: '历史称呼', attempt: 2, intentId: 'i-1' }] } });
  assert.match(q(board.host, '[data-mind-at-chip="leader"]').textContent, /Astra.*Lead/);
  const lead = q(board.host, '[data-mind-room-member="leader"]');
  assert.match(lead.textContent, /主会话 · Lead/);
  lead.click();
  await tick();
  assert.equal(q(board.host, '[data-mind-at-chip="leader"]').getAttribute('aria-pressed'), 'true');
  const card = q(board.host, '[data-mind-room-work="2"]');
  assert.match(card.textContent, /交付位置.*本项目群 · repos/);
  for (const text of ['修复双击', '开发乙', 'ui/save.js', '只提交一次', '/fixture', '等你确认']) assert.ok(card.textContent.includes(text), text);
  assert.match(q(board.host, '[data-mind-room-work="4"]').textContent, /历史称呼.*第 2 次交付.*待验收.*失败用例已修复/);
  q(card, '[data-mind-work-confirm]').click();
  await tick();
  const action = board.actionCalls.find(c => c.input.action === 'discussion_confirm').input;
  assert.deepEqual(JSON.parse(JSON.stringify(action)), { action: 'discussion_confirm', project_id: 'repos',
    seq: 2, session_id: 's1', work_directory: '/fixture', proposal_id: 'p2' });
  assert.match(q(board.host, '[data-mind-room-work="2"]').textContent, /已派发/);
  assert.equal(q(board.host, '[data-mind-work-confirm="2"]'), null);
  q(board.host, '[data-mind-work-dismiss="3"]').click();
  await tick();
  assert.match(q(board.host, '[data-mind-room-work="3"]').textContent, /已拒绝/);
  q(board.host, '[data-mind-quote="4"]').click();
  await tick();
  assert.match(q(board.host, '[data-mind-quote-draft]').textContent, /历史称呼.*失败用例已修复/);
});

test('单张提议可切换为仅主动查阅，同群的另一张提议默认仍附带岗位经验', async () => {
  const proposal = { kind: 'proposal', seq: 2, proposalId: 'p2', title: '修复双击', authorName: 'Lead',
    seatId: 'dev-p1', displayName: '开发乙', scope: 'ui/save.js', criteria: '只提交一次', state: 'pending' };
  const board = await openDiscussion({ room: { workDirectory: '/fixture',
    items: [userItem(1, '请修一下'), proposal, { ...proposal, seq: 3, proposalId: 'p3' }] } });
  const button = seq => q(board.host, '[data-mind-lesson-hints="' + seq + '"]');
  button(2).click();
  await tick();
  assert.match(button(2).textContent, /仅主动查阅/);
  assert.match(button(3).textContent, /附带推荐/);
  q(board.host, '[data-mind-work-confirm="2"]').click();
  await tick();
  const input = board.actionCalls.find(c => c.input.action === 'discussion_confirm').input;
  assert.equal(input.lesson_hints, false);
  assert.equal(input.proposal_id, 'p2');
  board.unmount();
});

const makeReceipt = (extra = {}) => ({
  kind: 'receipt', seq: 5, state: 'submitted', canReview: true, seatId: 'dev-p1', proposalId: 'proposal-fixture',
  attempt: 1, intentId: 'order-fixture', body: '双击验证通过', scope: 'ui/save.js', criteria: '只保存一次',
  refs: ['report.log'], ...extra,
});

test('真实注册路由和群卡联测，打回、返工、异常、第二次交付和验收各归其位', async t => {
  const x = await channel(t);
  const proposal = await x.propose();
  const board = await openDiscussion({ sessionId: 'root', snapshotProjects: [{ projectId: 'fixture', state: 'active' }],
    boardAction: (_session, input) => x.action(input) });
  t.after(() => board.unmount());
  const find = key => q(board.host, '[data-mind-' + key + ']');
  const card = seq => q(board.host, '[data-mind-room-work="' + seq + '"]');
  const original = () => card(proposal.seq);
  const click = async key => {
    const button = find(key);
    assert.ok(button && !button.disabled, key);
    button.click();
    await tick(15);
  };
  const refresh = async () => { board.timers.fireInterval(3000); await tick(12); };
  const actions = () => board.actionCalls.filter(c => ['discussion_review', 'discussion_rework'].includes(c.input.action));
  const task = () => x.db.prepare('SELECT * FROM b_intents').get();
  const submit = async result => {
    const row = task();
    const worker = { agent: { session: { id: row.child_session_id, header: { origin: 'subagent' } } } };
    assert.ok((await x.org({ action: 'bind', id: row.id, token: row.submit_token, seat_id: 'peer' }, worker)).ok);
    const r = await x.intent({ action: 'submit', id: row.id, result, artifacts: [{ ref: 'report.log' }],
      no_new_lesson: true, no_new_reason: '仅复跑已有的界面用例', review_basis: result }, worker);
    assert.ok(r.ok, r.reason);
    await refresh();
    return (await x.board('list')).items.find(i => i.kind === 'receipt' && i.attempt === r.attempt).seq;
  };
  await click('work-confirm');
  const first = await submit('双击验证通过');
  assert.match(card(first).textContent, /只保存一次.*report.log/);
  await click('work-reject');
  assert.ok(find('review-confirm').disabled);
  await setValue(board, find('review-note'), '  ');
  assert.ok(find('review-confirm').disabled);
  await setValue(board, find('review-note'), ' 补键盘的验证结果 ');
  assert.equal(actions().length, 0);
  await click('review-confirm');
  const common = { project_id: 'fixture', session_id: 'root', proposal_id: proposal.proposalId,
    seq: first, intent_id: task().id, attempt: 1 };
  assert.deepEqual(JSON.parse(JSON.stringify(actions()[0].input)), {
    action: 'discussion_review', ...common, verdict: 'rejected', note: '补键盘的验证结果',
  });
  assert.match(card(first).textContent, /已打回.*打回意见.*补键盘的验证结果/);
  assert.equal(find('work-accept'), null);
  assert.ok(q(original(), '[data-mind-work-rework]'));
  assert.equal(q(card(first), '[data-mind-work-rework]'), null);
  await click('work-rework');
  for (const text of ['peer', 'ui/save.js', '只保存一次', x.dir, '本项目群 · fixture', '调用执行模型', '补键盘的验证结果']) {
    assert.ok(find('review-panel').textContent.includes(text), text);
  }
  await click('review-cancel');
  assert.equal(actions().length, 1);
  await click('work-rework');
  await click('review-confirm');
  assert.deepEqual(JSON.parse(JSON.stringify(actions()[1].input)), {
    action: 'discussion_rework', ...common, expected_state: 'rejected', work_directory: x.dir,
  });
  assert.match(original().textContent, /返工中/);
  assert.doesNotMatch(card(first).textContent, /返工中|待核对|尚未收到/);
  assert.equal(find('work-rework'), null);
  x.emitAll('session/event', { id: task().child_session_id, header: { origin: 'subagent' } },
    { seq: 8, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA', status: 429 } } } });
  await refresh();
  assert.match(original().textContent, /待核对.*限流.*近况/);
  assert.doesNotMatch(card(first).textContent, /返工中|待核对|尚未收到|近况/);
  const second = await submit('键盘验证通过');
  assert.equal(find('work-accept').getAttribute('data-mind-work-accept'), String(second));
  assert.doesNotMatch(original().textContent, /待核对|限流|返工中/);
  await click('work-accept');
  await click('review-confirm');
  assert.deepEqual(JSON.parse(JSON.stringify(actions()[2].input)), {
    action: 'discussion_review', ...common, seq: second, attempt: 2, verdict: 'done', note: '',
  });
  assert.match(card(first).textContent, /第 1 次交付.*已打回.*补键盘的验证结果/);
  assert.match(card(second).textContent, /第 2 次交付.*已通过/);
  assert.equal(task().state, 'done');
  assert.equal(find('work-accept'), null);
  assert.ok(!board.actionCalls.some(c => c.input.action === 'discussion_post'));
});

test('群头依次定位待返工的提议与待验收的交付，新一轮对照上轮要求', async () => {
  const board = await openDiscussion({ room: { items: [
    { kind: 'proposal', state: 'rejected', seq: 4, latestAttempt: 1, rework: { seq: 5, attempt: 1, note: '补证据' } },
    makeReceipt({ state: 'rejected', canReview: undefined }),
    makeReceipt({ seq: 10, attempt: 2, intentId: 'second', previousNote: '核对键盘操作' }),
    { kind: 'proposal', state: 'delegated', seq: 20, awaitingApproval: true, intentId: 'third' },
  ] } });
  const jump = () => q(board.host, '[data-mind-room-waiting]');
  assert.equal(jump().textContent, '待验收 1 · 待返工 1');
  for (const seq of [4, 10, 4]) {
    let reached = false;
    q(board.host, '[data-seq="' + seq + '"]').scrollIntoView = opt => { reached = opt.block === 'center'; };
    jump().click();
    await tick();
    assert.ok(reached);
  }
  assert.match(q(board.host, '[data-mind-room-work="10"]').textContent, /上轮要求.*核对键盘操作/);
  assert.match(q(board.host, '[data-mind-room-work="20"]').textContent, /等待宿主审批/);
  for (const row of board.roomServer.projects.repos.items) { delete row.canReview; delete row.rework; }
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(jump(), null);
  board.unmount();
});

test('验收意见隔离群和窗口，切换后迟到的请求不覆盖新确认框，轮询不会重新放行旧回执', async () => {
  const board = await openDiscussion({ room: { items: [makeReceipt()], otherItems: [makeReceipt()] } });
  const click = async key => { q(board.host, '[data-mind-' + key + ']').click(); await tick(); };
  const note = () => q(board.host, '[data-mind-review-note]');
  let resolve;
  board.roomServer.onReview = () => new Promise(r => { resolve = r; });
  await click('work-reject');
  await setValue(board, note(), '甲群意见');
  const btn = q(board.host, '[data-mind-review-confirm]');
  btn.click();
  btn.click();
  await tick();
  assert.equal(board.actionCalls.filter(c => c.input.action === 'discussion_review').length, 1);
  await selectOption(board, q(board.host, '[data-mind-discussion-project]'), 'other');
  assert.equal(note(), null);
  await click('work-reject');
  assert.equal(note().value, '');
  await setValue(board, note(), '乙群意见');
  resolve({ ok: false, reason: '另一群失败' });
  await tick();
  assert.equal(note().value, '乙群意见');
  assert.doesNotMatch(board.host.textContent, /另一群失败|甲群意见/);
  await board.swapSession('s2');
  assert.equal(note(), null);
  await click('work-accept');
  assert.equal(note().value, '');
  Object.assign(board.roomServer.projects.other.items[0], { canReview: undefined, state: 'done' });
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(note(), null);
  assert.equal(q(board.host, '[data-mind-review-confirm]'), null);
  board.unmount();
});

test('派发失败的返工只从原提议卡重试，工作目录变化后需要重新核对', async () => {
  const room = { workDirectory: '/before', items: [
    { kind: 'proposal', seq: 2, state: 'open', latestAttempt: 1, proposalId: 'proposal-fixture', intentId: 'order-fixture',
      rework: { seq: 5, attempt: 1, note: '补证据' }, deliveryProblem: true, deliveryMessage: '宿主未批准派发。' },
    makeReceipt({ state: 'rejected', canReview: undefined, reviewNote: '补证据' }),
  ] };
  const board = await openDiscussion({ room });
  assert.equal(q(board.host, '[data-mind-work-confirm]'), null);
  const rework = () => q(board.host, '[data-mind-work-rework]');
  assert.equal(rework().textContent, '重试返工');
  assert.match(q(board.host, '[data-mind-room-work="2"]').textContent, /宿主未批准派发/);
  assert.doesNotMatch(q(board.host, '[data-mind-room-work="5"]').textContent, /重试|派发/);
  rework().click();
  await tick();
  assert.match(q(board.host, '[data-mind-review-panel]').textContent, /before/);
  room.workDirectory = '/after';
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(q(board.host, '[data-mind-review-panel]'), null);
  rework().click();
  await tick();
  q(board.host, '[data-mind-review-confirm]').click();
  await tick();
  const sent = board.actionCalls.find(c => c.input.action === 'discussion_rework').input;
  assert.deepEqual([sent.work_directory, sent.expected_state], ['/after', 'open']);
  board.unmount();
});

test('首帧加载：discussion_list 走 runBoardAction 带 project_id/session_id；胶囊与四类气泡、代码段与六种头像渲染', async () => {
  const longNotice = '群公告'.repeat(40);
  const items = [
    userItem(1, '大家好，开工啦'),
    seatItem(2, '这是正文\n```js\nconst x = 1;\n```', {
      seatId: 'dev-p1', authorName: '猫猫', color: '#B56576', avatarKind: 'cat', postLabel: '开发', modelLabel: 'google/gemini-pro',
      segments: [{ type: 'text', text: '这是正文', lang: '' }, { type: 'code', text: 'const x = 1;', lang: 'js' }],
    }),
    seatItem(3, '引用上面的回复', { avatarKind: 'leaf', quote: { seq: 2, authorName: '猫猫', excerpt: '这是正文' }, inReplyToSeq: 2 }),
  ];
  const members = makeMembers();
  members[0].busy = true;
  const board = await openDiscussion({ room: { items, members, room: { notice: longNotice } } });

  const listCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_list');
  assert.ok(listCalls.length >= 1, '首帧发出 discussion_list');
  assert.equal(listCalls[0].sessionId, 's1', 'runBoardAction 第一参数是 sessionId');
  assert.equal(listCalls[0].input.project_id, 'repos');
  assert.equal(listCalls[0].input.session_id, 's1', 'payload 显式携带 session_id');
  assert.equal(board.run.calls.length, 0, '群聊不调用旧 runDiscussion');

  const capsules = qa(board.host, '[data-mind-room-member]');
  assert.equal(capsules.length, 3);
  assert.equal(capsules[0].getAttribute('data-mind-room-member'), 'art-p1');
  assert.ok(q(capsules[0], 'svg'), '成员胶囊内联 SVG 头像');
  assert.match(capsules[0].textContent, /大肥鱼/);
  assert.match(capsules[0].textContent, /架构师/);
  assert.match(capsules[0].textContent, /接话/);
  assert.match(capsules[0].textContent, /负责人/);
  assert.match(capsules[0].textContent, /发言中/, 'busy 成员胶囊标「发言中」');

  const opsCapsule = q(board.host, '[data-mind-room-member="ops-p1"]');
  assert.equal(opsCapsule.getAttribute('title'), '缺少技能 org-ops；技能待复验');
  const warnDot = q(opsCapsule, '[data-mind-member-warn]');
  assert.ok(warnDot, '未就绪成员显示 T.warn 小点');
  assert.match(warnDot.getAttribute('style'), /warn/, '警告点使用 T.warn 主题变量');

  // 暂停态胶囊
  board.roomServer.projects.repos.members[1].enabled = false;
  board.timers.fireInterval(3000);
  await tick();
  const devCapsule = q(board.host, '[data-mind-room-member="dev-p1"]');
  assert.match(devCapsule.textContent, /暂停/);
  assert.match(devCapsule.getAttribute('style'), /opacity:0\.5/);

  const room = roomRoot(board.host);
  assert.doesNotMatch(q(room, '[data-mind-room-notice]').textContent, /active|done/);
  assert.equal(q(room, '[data-mind-room-notice]').textContent.length, 81, '公告超过 80 字截断加省略号');
  assert.equal(q(room, '[data-mind-room-notice]').getAttribute('title'), longNotice);

  const u = q(board.host, '[data-seq="1"]');
  assert.equal(u.getAttribute('data-mind-room-item'), 'user');
  assert.match(u.getAttribute('style'), /justify-content:flex-end/);
  const ub = q(u, '[data-mind-bubble="user"]');
  assert.match(ub.getAttribute('style'), /max-width:78%/);
  assert.match(ub.textContent, /你/);
  assert.match(ub.textContent, /大家好，开工啦/);

  const s = q(board.host, '[data-seq="2"]');
  assert.equal(s.getAttribute('data-mind-room-item'), 'seat');
  assert.ok(q(s, 'svg'));
  assert.equal(q(s, '[data-mind-post-label]').textContent, '开发');
  assert.equal(q(s, '[data-mind-model-label]').textContent, 'google/gemini-pro');
  assert.equal(q(s, 'pre').textContent, 'const x = 1;');
  const textDiv = qa(s, 'div').find((d) => (d.getAttribute('style') || '').includes('white-space:pre-wrap'));
  assert.ok(textDiv && textDiv.textContent === '这是正文', 'text 段用 pre-wrap div 渲染');

  assert.ok(q(board.host, '[data-mind-quote-jump="2"]'), '有 quote 时渲染可点击引用块');
  assert.match(q(board.host, '[data-mind-quote-jump="2"]').textContent, /#2 猫猫：这是正文/);

  // 六种 avatarKind 都有对应 SVG 几何图形
  const kinds = [
    ['fish', 'ellipse'], ['dragon', 'path'], ['cat', 'path'], ['leaf', 'path'], ['crescent', 'path'], ['dot', 'circle'],
  ];
  board.roomServer.projects.repos.items = kinds.map(([k], i) => seatItem(20 + i, `头像 ${k}`, { avatarKind: k, key: `av-${k}` }));
  board.timers.fireInterval(3000);
  await tick();
  for (const [k, tag] of kinds) {
    const row = qa(board.host, '[data-mind-room-item="seat"]').find((li) => li.textContent.includes(`头像 ${k}`));
    assert.ok(row && q(row, `svg ${tag}`), `${k} 头像渲染 svg ${tag}`);
  }
  board.unmount();
});

test('pass/event 灰字与 event 胶囊渲染；pending 计时只重绘自身且交卷后消失并清理定时器', async () => {
  const items = [
    seatItem(2, '历史气泡保持不动'),
    { key: 'm-3', kind: 'pass', seq: 3, seatId: 'dev-p1', text: '猫猫 没有补充', createdAt: clock },
    { key: 'm-4', kind: 'event', seq: 4, text: '群聊规则已更新', createdAt: clock },
    { key: 'turn-b1-art-p1', kind: 'pending', batchId: 'b1', seatId: 'art-p1', authorName: '大肥鱼', color: '#3D7AAD', avatarKind: 'fish', postLabel: '架构师', modelLabel: 'deepseek/deepseek-chat', startedAt: Date.now(), phaseText: '正在组织语言…' },
  ];
  const board = await openDiscussion({ room: { items } });
  assert.equal(q(board.host, '[data-mind-room-item="pass"]').textContent, '猫猫 没有补充');
  assert.match(q(board.host, '[data-mind-room-item="event"]').textContent, /群聊规则已更新/);
  const pending = q(board.host, '[data-mind-pending]');
  assert.ok(pending);
  assert.match(pending.textContent, /正在组织语言…/);
  assert.match(pending.textContent, /已等 0s/);
  assert.match(pending.textContent, /deepseek\/deepseek-chat/);
  assert.equal(board.timers.countInterval(1000), 1, 'PendingBubble 挂了自己的 1000ms 计时器');

  const historyLi = q(board.host, '[data-seq="2"]');
  const rendersBefore = board.renderCounts.DiscussionRoom;
  board.timers.fireInterval(1000);
  await tick();
  assert.match(q(board.host, '[data-mind-pending-elapsed]').textContent, /已等 1s/, '计时器推进了自己的秒数');
  assert.equal(board.renderCounts.DiscussionRoom, rendersBefore, 'PendingBubble 计时重渲染不重绘父组件 DiscussionRoom');
  assert.equal(q(board.host, '[data-seq="2"]'), historyLi, '历史气泡 <li> DOM 引用不变');

  // 模拟交卷：pending 消失、正式 seat 消息进入 items
  const proj = board.roomServer.projects.repos;
  proj.items = [items[0], items[1], items[2], seatItem(5, '正式交卷的发言', { seatId: 'art-p1' })];
  assert.equal(board.timers.countInterval(3000), 1, '群聊 3000ms 轮询定时器已挂上');
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(q(board.host, '[data-mind-pending]'), null, '交卷后 pending 占位泡消失');
  assert.match(q(board.host, '[data-seq="5"]').textContent, /正式交卷的发言/);
  assert.equal(board.timers.countInterval(1000), 0, 'pending 卸载后 1000ms 计时器被 clearInterval 清理');
  board.unmount();
  assert.equal(board.timers.countInterval(3000), 0, '组件卸载清理 3000ms 轮询');
});


test('轮询视图 JSON 未变时完全不重渲染且 DOM 引用恒等；视图变化也复用已有 <li> 并保留草稿选区', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '第一条'), seatItem(2, '第二条')] } });
  const ta = q(board.host, '[data-mind-discussion-input]');
  await setValue(board, ta, '正在输入的草稿');
  ta.selectionStart = 2;
  ta.selectionEnd = 5;
  const row1 = q(board.host, '[data-seq="1"]');
  const row2 = q(board.host, '[data-seq="2"]');
  const bubble2 = q(row2, '[data-mind-bubble="seat"]');
  const renders = board.renderCounts.DiscussionRoom;

  // 服务端每次返回的都是新对象副本，但内容完全相同 → viewJsonRef 应拦截 setView
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(board.renderCounts.DiscussionRoom, renders, 'JSON 未变时连一次 DiscussionRoom 重渲染都没有');
  assert.equal(q(board.host, '[data-seq="1"]'), row1);
  assert.equal(q(board.host, '[data-seq="2"]'), row2);
  assert.equal(q(row2, '[data-mind-bubble="seat"]'), bubble2);
  assert.equal(q(board.host, '[data-mind-discussion-input]'), ta);
  assert.equal(ta.value, '正在输入的草稿');
  assert.equal(ta.selectionStart, 2);
  assert.equal(ta.selectionEnd, 5);

  // 内容变化：新消息追加，但已有 seq=2 的 <li> 与草稿选区仍原样保留
  board.roomServer.projects.repos.items.push(seatItem(3, '新来的发言'));
  board.timers.fireInterval(3000);
  await tick();
  assert.ok(board.renderCounts.DiscussionRoom > renders, '内容变化触发重渲染');
  assert.ok(q(board.host, '[data-seq="3"]'), '新消息已显示');
  assert.equal(q(board.host, '[data-seq="2"]'), row2, 'key 复用让已有气泡 DOM 不重建');
  assert.equal(q(row2, '[data-mind-bubble="seat"]'), bubble2);
  assert.equal(ta.value, '正在输入的草稿', '轮询不覆盖正在输入的草稿');
  assert.equal(ta.selectionStart, 2, '文本选区不因轮询重绘丢失');
  assert.equal(ta.selectionEnd, 5);
  board.unmount();
});

test('轮询在页面隐藏时跳过；用户上翻历史时不强拉吸底并给出「↓ 有新消息」，贴底时自动跟随', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '旧消息一'), seatItem(2, '旧消息二')] } });
  const listBefore = board.actionCalls.filter((c) => c.input.action === 'discussion_list').length;
  board.document.visibilityState = 'hidden';
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_list').length, listBefore, 'document.visibilityState=hidden 跳过当次 quiet 轮询');
  board.document.visibilityState = 'visible';

  const ol = q(board.host, '[data-mind-discussion-timeline]');
  assert.match(ol.getAttribute('style'), /overflow-y:auto/);
  assert.match(ol.getAttribute('style'), /flex:1 1 auto/);
  assert.doesNotMatch(ol.getAttribute('style'), /max-height/, '时间线靠 flex 撑满剩余空间，不用视口硬算 max-height');
  assert.match(ol.getAttribute('style'), /min-height:180/);
  const roomEl = q(board.host, '[data-mind-discussion-room]');
  assert.match(roomEl.getAttribute('style'), /overflow:hidden/);
  assert.match(roomEl.getAttribute('style'), /min-height:0/);
  for (let node = ol.parentNode; node && node !== roomEl.parentNode; node = node.parentNode) {
    assert.doesNotMatch(String(node.getAttribute?.('style') || ''), /overflow(?:-y)?:\s*(?:auto|scroll)/, '消息流外层不再有任何整页滚动容器');
  }

  // 初始贴底 → 新消息自动吸底
  ol.scrollHeight = 800; ol.clientHeight = 300; ol.scrollTop = 500;
  ol.dispatchEvent(new board.window.Event('scroll'));
  board.roomServer.projects.repos.items.push(seatItem(3, '贴底时的新消息'));
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(ol.scrollTop, 800, '贴底时自动吸底到 scrollHeight');

  // 用户上翻看历史 → 不再吸底，出现 ↓ 有新消息
  ol.scrollHeight = 1000; ol.clientHeight = 300; ol.scrollTop = 0;
  ol.dispatchEvent(new board.window.Event('scroll'));
  board.roomServer.projects.repos.items.push(seatItem(4, '上翻期间的新消息'));
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(ol.scrollTop, 0, '上翻看历史时滚动条不被强拉到底');
  const btn = q(board.host, '[data-mind-new-below]');
  assert.ok(btn, '显示「↓ 有新消息」按钮');
  assert.match(btn.textContent, /↓ 有新消息/);
  btn.click();
  await tick();
  assert.equal(ol.scrollTop, 1000, '点击按钮滚到底部');
  assert.equal(q(board.host, '[data-mind-new-below]'), null, '点完按钮隐藏');
  board.unmount();
});

test('发消息：discussion_post 带 body/client_id/session_id，成功清草稿换新 client_id 并立即刷新；「仅记录」传 silent:true', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '开场')] } });
  const ta = q(board.host, '[data-mind-discussion-input]');
  await setValue(board, ta, '第一条群聊发言');
  const listsBefore = board.actionCalls.filter((c) => c.input.action === 'discussion_list').length;
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();

  const posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionId, 's1');
  assert.equal(posts[0].input.session_id, 's1');
  assert.equal(posts[0].input.project_id, 'repos');
  assert.equal(posts[0].input.body, '第一条群聊发言');
  assert.ok(typeof posts[0].input.client_id === 'string' && posts[0].input.client_id.length > 0);
  assert.equal('seat_ids' in posts[0].input, false, '未勾选胶囊时不传 seat_ids，交给后端解析正文 @ / 默认接话');
  assert.equal('silent' in posts[0].input, false);
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '', '发送成功清空草稿');
  const listsAfter = board.actionCalls.filter((c) => c.input.action === 'discussion_list').length;
  assert.ok(listsAfter > listsBefore, '发送成功后立即 load 刷新视图');
  assert.match(board.host.textContent, /第一条群聊发言/, '刷新后新发言出现在时间线');

  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '第二条发言');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  const posts2 = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts2.length, 2);
  assert.notEqual(posts2[1].input.client_id, posts[0].input.client_id, '发送成功后生成新 client_id');

  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '只留档不叫人');
  q(board.host, '[data-mind-silent-send]').click();
  await tick();
  const posts3 = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts3.length, 3);
  assert.equal(posts3[2].input.silent, true, '「仅记录」按钮传 silent: true');
  assert.equal(posts3[2].input.body, '只留档不叫人');
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '');
  board.unmount();
});

test('键盘 Enter 发送、Shift+Enter 换行；发送请求在途时防重入，但房间讨论中（有 pending）允许继续发插话', async () => {
  let releasePost = null;
  const board = await openDiscussion({ room: {
    items: [
      userItem(1, '提问'),
      { key: 'turn-b-art-p1', kind: 'pending', batchId: 'b', seatId: 'art-p1', authorName: '大肥鱼', color: '#3D7AAD', avatarKind: 'fish', postLabel: '', modelLabel: '', startedAt: Date.now(), phaseText: '思考中…' },
    ],
  } });
  assert.ok(q(board.host, '[data-mind-pending]'), '房间有成员正在发言');
  const ta = q(board.host, '[data-mind-discussion-input]');
  await setValue(board, ta, '插一句话');

  const shiftEv = await pressKey(board, ta, 'Enter', { shiftKey: true });
  assert.equal(shiftEv.defaultPrevented, false, 'Shift+Enter 不拦截，留给 textarea 换行');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 0, 'Shift+Enter 不发送');

  board.roomServer.onPost = async (input, p) => {
    await new Promise((resolve) => { releasePost = () => { p.items.push(userItem(++board.roomServer.nextSeq, input.body)); resolve(); }; });
    return { ok: true, entry: p.items.at(-1), seatIds: [] };
  };
  const enterEv = await pressKey(board, q(board.host, '[data-mind-discussion-input]'), 'Enter');
  assert.equal(enterEv.defaultPrevented, true, 'Enter 触发发送并 preventDefault');
  await tick(2);
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 1, '有 pending 时也允许插话发送');
  const sendBtn = q(board.host, '[data-mind-discussion-send]');
  assert.equal(sendBtn.disabled, true, '当前这次 post 请求在途时发送按钮禁用防重');
  sendBtn.click();
  await tick(2);
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 1, '在途期间重复点击不重发');
  releasePost();
  await tick();
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 1);
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '', '返回后草稿清空');
  board.unmount();
});

test('快捷点名胶囊是选中态：选中传 seat_ids、再点取消不传；ready!==false 成员才进胶囊行', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '开场')] } });
  assert.ok(q(board.host, '[data-mind-at-chip="art-p1"]'));
  assert.ok(q(board.host, '[data-mind-at-chip="dev-p1"]'));
  assert.equal(q(board.host, '[data-mind-at-chip="ops-p1"]'), null, 'ready=false 成员不出现在快捷点名胶囊');

  const chip = q(board.host, '[data-mind-at-chip="art-p1"]');
  chip.click();
  await tick();
  assert.equal(q(board.host, '[data-mind-at-chip="art-p1"]').getAttribute('aria-pressed'), 'true');
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '', '快捷胶囊不往草稿塞文本');
  assert.match(q(board.host, '[data-mind-discussion-send]').textContent, /大肥鱼/);

  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '点名大肥鱼看一下');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  let posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.deepEqual(JSON.parse(JSON.stringify(posts[0].input.seat_ids)), ['art-p1'], '勾选胶囊发送传 seat_ids');
  assert.equal(q(board.host, '[data-mind-at-chip="art-p1"]').getAttribute('aria-pressed'), 'false', '发送成功后清空勾选集合');

  // 勾选两个再取消一个，再全部取消 → 发送不带 seat_ids
  q(board.host, '[data-mind-at-chip="art-p1"]').click();
  q(board.host, '[data-mind-at-chip="dev-p1"]').click();
  await tick();
  q(board.host, '[data-mind-at-chip="art-p1"]').click();
  await tick();
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '只叫剩下的');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.deepEqual(JSON.parse(JSON.stringify(posts[1].input.seat_ids)), ['dev-p1']);

  assert.equal(q(board.host, '[data-mind-at-chip="dev-p1"]').getAttribute('aria-pressed'), 'false', '上一次发送成功已清空勾选集合');
  q(board.host, '[data-mind-at-chip="dev-p1"]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-at-chip="dev-p1"]').getAttribute('aria-pressed'), 'true', '再次勾选 dev-p1');
  q(board.host, '[data-mind-at-chip="dev-p1"]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-at-chip="dev-p1"]').getAttribute('aria-pressed'), 'false');
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '谁都不点，走默认接话');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts.length, 3);
  assert.equal('seat_ids' in posts[2].input, false, '全部取消选中后不带 seat_ids');
  board.unmount();
});

test('输入 @ 浮层：按片段过滤候选、点击或 Enter 选入插入 @名字 文本，发送不传 seat_ids；Esc 关闭浮层', async () => {
  const board = await openDiscussion({ room: { items: [] } });
  assert.match(board.host.textContent, /这个房间还很安静，说第一句话吧。/);
  const ta = q(board.host, '[data-mind-discussion-input]');
  await setValue(board, ta, '麻烦 @猫');
  const popup = q(board.host, '[data-mind-mention-popup]');
  assert.ok(popup, '输入 @片段 后弹出成员候选');
  const items = qa(popup, '[data-mind-mention-item]');
  assert.equal(items.length, 1, '只匹配名字含「猫」的成员');
  assert.equal(items[0].getAttribute('data-mind-mention-item'), 'dev-p1');
  assert.match(items[0].textContent, /@猫猫/);

  items[0].click();
  await tick();
  assert.equal(q(board.host, '[data-mind-mention-popup]'), null, '点选后浮层关闭');
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '麻烦 @猫猫 ', '把 @片段 替换为 @displayName 空格');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  const posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts.length, 1);
  assert.match(posts[0].input.body, /@猫猫 /);
  assert.equal('seat_ids' in posts[0].input, false, '@ 插入只写正文文本，不传 seat_ids（后端 parseMentions 识别）');

  // Esc 关闭
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '再试 @大');
  assert.ok(q(board.host, '[data-mind-mention-popup]'), '再次输入 @ 浮层打开');
  await pressKey(board, q(board.host, '[data-mind-discussion-input]'), 'Escape');
  assert.equal(q(board.host, '[data-mind-mention-popup]'), null, 'Esc 关闭浮层');
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '再试 @大', 'Esc 不改草稿也不发送');

  // Enter 选第一个候选而不发送消息
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '选 @');
  assert.ok(qa(q(board.host, '[data-mind-mention-popup]'), '[data-mind-mention-item]').length <= 6, '候选最多 6 条');
  await pressKey(board, q(board.host, '[data-mind-discussion-input]'), 'Enter');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 1, '浮层开着时 Enter 只选人、不发送');
  assert.match(q(board.host, '[data-mind-discussion-input]').value, /^选 @大肥鱼 /);
  board.unmount();
});

test('引用：点「引用」出引用条可取消，发送带 reply_to_seq；点引用块滚动定位并高亮 1.5 秒后恢复', async () => {
  const items = [
    userItem(1, '原始问题'),
    seatItem(2, '针对问题的回答', { quote: { seq: 1, authorName: '你', excerpt: '原始问题' }, inReplyToSeq: 1 }),
    seatItem(3, '找不到目标的引用', { quote: { seq: 999, authorName: null, excerpt: '' } }),
  ];
  const board = await openDiscussion({ room: { items } });

  q(board.host, '[data-mind-quote="1"]').click();
  await tick();
  assert.ok(q(board.host, '[data-mind-quote-draft]'), '点引用显示引用条');
  assert.match(q(board.host, '[data-mind-quote-draft]').textContent, /引用.*原始问题/);
  q(board.host, '[data-mind-quote-cancel]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-quote-draft]'), null, '点 × 取消引用条');

  q(board.host, '[data-mind-quote="2"]').click();
  await tick();
  assert.match(q(board.host, '[data-mind-quote-draft]').textContent, /大肥鱼/);
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '接着这条说');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  const post = board.actionCalls.find((c) => c.input.action === 'discussion_post');
  assert.equal(post.input.reply_to_seq, 2, '发送携带 reply_to_seq');
  assert.equal(q(board.host, '[data-mind-quote-draft]'), null, '发送成功后清空引用条');

  // 定位与高亮
  const target = q(board.host, '[data-seq="1"]');
  const scrollCalls = [];
  target.scrollIntoView = (opts) => scrollCalls.push(opts);
  q(board.host, '[data-mind-quote-jump="1"]').click();
  await tick();
  assert.equal(scrollCalls.length, 1, '调用目标元素 scrollIntoView');
  assert.deepEqual(JSON.parse(JSON.stringify(scrollCalls[0])), { block: 'center' });
  const highlighted = q(board.host, '[data-seq="1"]');
  assert.equal(highlighted.getAttribute('data-highlighted'), 'true');
  assert.match(q(highlighted, '[data-mind-bubble]').getAttribute('style'), /outline:2px solid/);
  assert.equal(board.timers.countTimeout(1500), 1, '注册 1500ms 高亮清理定时器');
  board.timers.fireTimeout(1500);
  await tick();
  assert.equal(q(board.host, '[data-seq="1"]').getAttribute('data-highlighted'), null, '1.5 秒后高亮清除');
  assert.doesNotMatch(q(q(board.host, '[data-seq="1"]'), '[data-mind-bubble]').getAttribute('style'), /outline:2px solid/);

  // 找不到目标：安全跳过 scrollIntoView、excerpt 空显示 回复 #seq、给轻提示
  const jumpMissing = q(board.host, '[data-mind-quote-jump="999"]');
  assert.match(jumpMissing.textContent, /回复 #999/);
  jumpMissing.click();
  await tick();
  assert.match(q(board.host, '[role="status"]').textContent, /999/);
  board.unmount();
});

test('「停止」调 discussion_stop 并刷新；「再请 TA 说说」调 discussion_reply 带 seq 与 seat_ids', async () => {
  const items = [
    userItem(1, '起点'),
    seatItem(2, '回复起点的话', { seatId: 'dev-p1', inReplyToSeq: 1 }),
    seatItem(3, '没人引用的话', { seatId: 'art-p1', inReplyToSeq: null }),
  ];
  const board = await openDiscussion({ room: { items } });

  q(q(board.host, '[data-seq="2"]'), '[data-mind-ask-seat]').click();
  await tick();
  let replies = board.actionCalls.filter((c) => c.input.action === 'discussion_reply');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].input.seq, 1, 'inReplyToSeq 非空时优先回它指向的消息');
  assert.deepEqual(JSON.parse(JSON.stringify(replies[0].input.seat_ids)), ['dev-p1']);
  assert.equal(replies[0].input.session_id, 's1');
  assert.equal(replies[0].sessionId, 's1');

  const ask3 = q(q(board.host, '[data-seq="3"]'), '[data-mind-ask-seat]');
  assert.equal(ask3.getAttribute('data-mind-ask-seat'), 'art-p1');
  assert.equal(ask3.textContent, '再请 TA 说说');
  ask3.click();
  await tick();
  replies = board.actionCalls.filter((c) => c.input.action === 'discussion_reply');
  assert.equal(replies.length, 2);
  assert.equal(replies[1].input.seq, 3, 'inReplyToSeq 为空时回当前消息 seq');

  const listsBefore = board.actionCalls.filter((c) => c.input.action === 'discussion_list').length;
  const stopBtn = q(board.host, '[data-mind-room-stop]');
  assert.equal(stopBtn.textContent, '停止');
  stopBtn.click();
  await tick();
  const stops = board.actionCalls.filter((c) => c.input.action === 'discussion_stop');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].input.project_id, 'repos');
  assert.equal(stops[0].input.session_id, 's1');
  assert.ok(board.actionCalls.filter((c) => c.input.action === 'discussion_list').length > listsBefore, '停止后重新 load');
  assert.match(board.host.textContent, /已停止本轮讨论/);
  board.unmount();
});

test('群聊只在同一窗口恢复上次项目，验证项目仍存在，不保存草稿和引用', async () => {
  const cache = new Map();
  const sessionStorage = { getItem: key => cache.get(key) ?? null, setItem: (key, value) => cache.set(key, value) };
  const first = await openDiscussion({ sessionStorage, room: { otherItems: [userItem(1, '不要保存的引用')] } });
  await selectOption(first, q(first.host, '[data-mind-discussion-project]'), 'other');
  q(first.host, '[data-mind-quote="1"]').click();
  await setValue(first, q(first.host, '[data-mind-discussion-input]'), '不要保存的草稿');
  assert.deepEqual([...cache.values()], ['other']);
  first.unmount();
  const sameWindow = await openDiscussion({ sessionStorage });
  assert.equal(q(sameWindow.host, '[data-mind-discussion-project]').value, 'other');
  assert.equal(q(sameWindow.host, '[data-mind-discussion-input]').value, '');
  assert.equal(q(sameWindow.host, '[data-mind-quote-draft]'), null);
  assert.deepEqual(sameWindow.actionCalls.filter(c => c.input.action === 'discussion_list').map(c => c.input.project_id), ['other']);
  sameWindow.unmount();
  const newWindow = await openDiscussion();
  assert.equal(q(newWindow.host, '[data-mind-discussion-project]').value, 'repos');
  newWindow.unmount();
  const removed = await openDiscussion({ sessionStorage, snapshotProjects: [{ projectId: 'closed', state: 'done' }] });
  assert.equal(q(removed.host, '[data-mind-discussion-project]').value, 'closed');
  assert.ok(removed.actionCalls.every(c => c.input.project_id !== 'other'), '不请求已从快照消失的房间');
  removed.unmount();
});

test('窗口存储被禁用时，往返心智空间页签仍能回到自己选的项目', async () => {
  const denied = () => { throw new Error('storage denied'); };
  const board = await openDiscussion({ sessionStorage: { getItem: denied, setItem: denied } });
  await selectOption(board, q(board.host, '[data-mind-discussion-project]'), 'other');
  tabButton(board.host, '近况').click();
  await tick();
  tabButton(board.host, '群聊').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-discussion-project]').value, 'other');
  board.unmount();
});

test('群聊列表返回不同项目时拒绝显示和发送，恢复后一并保留本群草稿', async () => {
  const board = await openDiscussion();
  const input = () => q(board.host, '[data-mind-discussion-input]');
  await setValue(board, input(), '只给当前群');
  board.roomServer.beforeList = async () => ({ ok: true, projectId: 'other', items: [userItem(1, '另一群的话')] });
  board.timers.fireInterval(3000);
  await tick();
  assert.match(alertText(board.host), /项目与当前群聊不符/);
  assert.doesNotMatch(board.host.textContent, /另一群的话/);
  assert.equal(q(board.host, '[data-mind-discussion-send]').disabled, true);
  assert.equal(q(board.host, '[data-mind-silent-send]').disabled, true);
  await pressKey(board, input(), 'Enter');
  assert.equal(board.actionCalls.filter(c => c.input.action === 'discussion_post').length, 0);
  board.roomServer.beforeList = null;
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(input().value, '只给当前群');
  assert.equal(q(board.host, '[data-mind-discussion-send]').disabled, false);
  board.unmount();
});

test('切群和切窗口隔离未发送的文字、点名和引用，回原群才恢复', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '甲群原话')], otherItems: [userItem(1, '乙群原话')] } });
  const change = id => selectOption(board, q(board.host, '[data-mind-discussion-project]'), id);
  const input = () => q(board.host, '[data-mind-discussion-input]');
  const posts = () => board.actionCalls.filter(c => c.input.action === 'discussion_post');
  const seat = board.roomServer.projects.repos.members.find(m => m.ready !== false).seatId;
  const chip = () => q(board.host, '[data-mind-at-chip="' + seat + '"]');
  q(board.host, '[data-mind-quote="1"]').click();
  chip().click();
  await tick();
  await setValue(board, input(), '仅给甲群');
  await change('other');
  assert.equal(input().value, '');
  assert.equal(q(board.host, '[data-mind-quote-draft]'), null);
  assert.equal(chip().getAttribute('aria-pressed'), 'false');
  await pressKey(board, input(), 'Enter');
  assert.equal(posts().length, 0);
  await setValue(board, input(), '仅给乙群');
  await board.swapSession('s2');
  assert.equal(input().value, '');
  await board.swapSession('s1');
  assert.equal(input().value, '仅给乙群');
  await change('repos');
  assert.equal(input().value, '仅给甲群');
  assert.match(q(board.host, '[data-mind-quote-draft]').textContent, /甲群原话/);
  assert.equal(chip().getAttribute('aria-pressed'), 'true');
  await pressKey(board, input(), 'Enter');
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].input.project_id, 'repos');
  assert.equal(posts()[0].input.reply_to_seq, 1);
  assert.deepEqual([...posts()[0].input.seat_ids], [seat]);
  await change('other');
  assert.equal(input().value, '仅给乙群');
  await change('repos');
  assert.equal(input().value, '');
  board.unmount();
});

test('切换页签保留草稿和引用，同一份发送首发才分配编号，修改正文后重试用新编号', async () => {
  let ids = 0;
  const board = await openDiscussion({ room: { items: [userItem(1, '背景')] },
    crypto: { randomUUID: () => 'id-' + (++ids) } });
  const input = () => q(board.host, '[data-mind-discussion-input]');
  const posts = () => board.actionCalls.filter(c => c.input.action === 'discussion_post').map(c => c.input);
  const changeTab = async title => { tabButton(board.host, title).click(); await tick(); };
  board.roomServer.onPost = async () => ({ ok: false, reason: '结果未知' });
  q(board.host, '[data-mind-quote="1"]').click();
  await tick();
  await setValue(board, input(), '问');
  await setValue(board, input(), '问题');
  assert.equal(ids, 0);
  await pressKey(board, input(), 'Enter');
  await changeTab('近况');
  await changeTab('群聊');
  assert.equal(input().value, '问题');
  await pressKey(board, input(), 'Enter');
  assert.deepEqual(posts().map(p => [p.client_id, p.reply_to_seq]), [['id-1', 1], ['id-1', 1]]);
  await setValue(board, input(), '问题有变');
  await pressKey(board, input(), 'Enter');
  assert.equal(posts()[2].client_id, 'id-2');
  await board.swapSession('s2');
  assert.equal(input().value, '');
  board.unmount();
});

test('认证 fetch 超时释放群卡，刷新后核对状态，不自动重派', async () => {
  let decision;
  let attempts = 0;
  const board = await openDiscussion({ fetchAction: async init => {
    const { action } = JSON.parse(init.body);
    if (action === 'discussion_confirm') {
      attempts++;
      decision = init.signal;
      return new Promise((_resolve, reject) => decision?.addEventListener('abort', () => reject(decision.reason)));
    }
    return { ok: true, json: async () => ({ ok: true, projectId: 'repos', workDirectory: '/fixture',
      members: makeMembers(), items: [{ kind: 'proposal', state: 'pending', seq: 2, proposalId: 'p2', seatId: 'dev-p1' }] }) };
  } });
  const btn = () => q(board.host, '[data-mind-work-confirm]');
  btn().click();
  await tick();
  assert.ok(btn().disabled);
  assert.ok(decision && !decision.aborted);
  board.timers.fireTimeout(180000);
  await tick();
  assert.equal(decision.aborted, true);
  assert.equal(btn().disabled, false);
  assert.match(board.host.textContent, /超时.*核对/);
  assert.equal(attempts, 1);
  assert.equal(board.timers.countTimeout(30000), 0);
  board.unmount();
});

test('迟到的发送结果只清理已成功发送的那份草稿，重试保留原请求标识', async () => {
  const board = await openDiscussion();
  const input = () => q(board.host, '[data-mind-discussion-input]');
  const change = id => selectOption(board, q(board.host, '[data-mind-discussion-project]'), id);
  const posts = () => board.actionCalls.filter(c => c.input.action === 'discussion_post');
  board.roomServer.onPost = async () => ({ ok: false, reason: '暂时未送达' });
  await setValue(board, input(), '第一份');
  await pressKey(board, input(), 'Enter');
  let release;
  board.roomServer.onPost = () => new Promise(resolve => { release = resolve; });
  await pressKey(board, input(), 'Enter');
  assert.equal(posts()[0].input.client_id, posts()[1].input.client_id);
  await change('other');
  await setValue(board, input(), '另一群的草稿');
  release({ ok: true });
  await tick();
  assert.equal(input().value, '另一群的草稿');
  await change('repos');
  assert.equal(input().value, '', '成功后回到原群不显示已发送内容');
  await setValue(board, input(), '第二份');
  await pressKey(board, input(), 'Enter');
  await setValue(board, input(), '编辑中的新草稿');
  release({ ok: true });
  await tick();
  assert.equal(input().value, '编辑中的新草稿');
  board.unmount();
});

test('切项目：立即清空旧视图、释放单在途闸门拉新项目；旧项目慢响应迟到不串入新项目', async () => {
  let resolveOldRepos = null;
  const board = await openDiscussion({
    room: { items: [userItem(1, 'repos 独有旧消息')], otherItems: [userItem(1, 'other 房间消息')] },
  });
  assert.match(board.host.textContent, /repos 独有旧消息/);

  // 第二轮 repos 请求挂起模拟慢响应；other 正常快回
  let slowMode = true;
  board.roomServer.beforeList = async (input) => {
    if (slowMode && input.project_id === 'repos') {
      return new Promise((resolve) => { resolveOldRepos = resolve; });
    }
    return undefined;
  };
  // 先切到 other 再切回 repos 触发慢请求？直接在 other 已打开后改回 repos 挂起，再切 other：
  const select = q(board.host, '[data-mind-discussion-project]');
  await selectOption(board, select, 'other');
  assert.match(board.host.textContent, /other 房间消息/);

  // 切回 repos（慢响应挂起，旧 other 消息应立即清掉）
  await selectOption(board, q(board.host, '[data-mind-discussion-project]'), 'repos');
  assert.ok(resolveOldRepos, 'repos 慢请求已发出且在飞');
  assert.doesNotMatch(board.host.textContent, /other 房间消息/, '切换项目后旧项目的消息立即清空');
  assert.doesNotMatch(board.host.textContent, /repos 独有旧消息/, '切换后尚未返回时不残留上一项目气泡');

  // 不等慢 repos 返回，直接切去 other —— 在途闸门已释放，other 的 list 必须照常发出并落地
  await selectOption(board, q(board.host, '[data-mind-discussion-project]'), 'other');
  assert.ok(board.actionCalls.some((c) => c.input.action === 'discussion_list' && c.input.project_id === 'other'), '切项目立即拉新项目');
  assert.match(board.host.textContent, /other 房间消息/);

  // 构造迟到响应并放行
  slowMode = false;
  const lateResp = {
    ok: true, projectId: 'repos', projectState: 'active', readOnly: false, lastSeq: 99, messageCount: 1,
    room: { replyMode: 'admin', maxHops: 4, personaMode: 'medium', notice: '' },
    members: makeMembers(), items: [userItem(99, 'repos 迟到的串台消息')],
  };
  resolveOldRepos(lateResp);
  await tick();
  assert.doesNotMatch(board.host.textContent, /repos 迟到的串台消息|repos 独有旧消息/, '旧项目迟到响应被代次守卫丢弃');
  assert.match(board.host.textContent, /other 房间消息/, '当前项目内容不被覆盖');
  assert.equal(alertText(board.host), '');
  board.unmount();
});

test('换在线根会话：旧 sessionId 的慢 list 响应作废，新请求带新 session_id 且能正常落地', async () => {
  let resolveS1 = null;
  const board = await openDiscussion({
    room: { items: [userItem(1, 's1 的旧视图')] },
  });
  assert.match(board.host.textContent, /s1 的旧视图/);
  board.roomServer.beforeList = (input, sessionId) => {
    if (sessionId === 's1') return new Promise((r) => { resolveS1 = r; });
    return undefined;
  };
  // 手动点刷新发出 s1 慢请求（在途）
  q(board.host, '[data-mind-room-refresh]').click();
  await tick(2);
  assert.ok(resolveS1, 's1 慢请求在飞');

  await board.swapSession('s2');
  assert.ok(board.actionCalls.some((c) => c.input.action === 'discussion_list' && c.sessionId === 's2' && c.input.session_id === 's2'), '换根会话后用新 session_id 读取');
  assert.match(board.host.textContent, /s1 的旧视图/, 's2 很快拉回同库房间内容');
  resolveS1({ ok: false, reason: 's1 迟到错误' });
  await tick();
  assert.equal(alertText(board.host), '', '旧会话迟到错误不带进新会话视图');
  board.unmount();
});

test('项目完结不冻结聊天：已完结项目可继续发言；服务端显式 readOnly=true 时仍兜底禁用输入发送', async () => {
  const board = await openDiscussion({
    room: { closedItems: [userItem(1, '关闭项目的历史发言'), seatItem(2, '当年的回复')] },
  });
  await selectOption(board, q(board.host, '[data-mind-discussion-project]'), 'closed');
  assert.equal(q(board.host, '[data-mind-discussion-project]').value, 'closed');

  assert.equal(q(board.host, '[data-mind-discussion-input]').disabled, false, '完结项目输入框不禁用');
  assert.equal(q(board.host, '[data-mind-silent-send]').disabled, true, '空草稿时仅记录仍禁用（空文本检查）');
  assert.match(board.host.textContent, /关闭项目的历史发言/);
  assert.match(board.host.textContent, /当年的回复/);
  assert.match(q(board.host, '[data-mind-room-notice]').textContent, /仍可继续聊天/);

  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '项目结了也来聊两句');
  await pressKey(board, q(board.host, '[data-mind-discussion-input]'), 'Enter');
  const posts = board.actionCalls.filter((c) => c.input.action === 'discussion_post');
  assert.equal(posts.length, 1, '完结项目按 Enter 能发出 discussion_post');
  assert.equal(posts[0].input.project_id, 'closed');
  assert.equal(posts[0].input.body, '项目结了也来聊两句');
  assert.ok(board.roomServer.projects.closed.items.some((i) => i.body === '项目结了也来聊两句'), '发言落入该项目时间线');
  assert.equal(board.actionCalls.some((c) => c.input.action === 'reopen'), false, '群聊发言不会触发重开项目');

  // 服务端显式 readOnly=true 时组件兜底禁用仍然有效
  board.roomServer.projects.closed.forceReadOnly = true;
  q(board.host, '[data-mind-room-refresh]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-discussion-input]').disabled, true, '显式只读时输入框禁用');
  assert.equal(q(board.host, '[data-mind-discussion-send]').disabled, true, '显式只读时发送按钮禁用');
  assert.equal(q(board.host, '[data-mind-silent-send]').disabled, true, '显式只读时仅记录禁用');
  await pressKey(board, q(board.host, '[data-mind-discussion-input]'), 'Enter');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 1, '显式只读时强按 Enter 也不发新请求');
  board.unmount();
});

test('房间设置：接话方式 / 接力上限（1–12 整数校验）/ 人设浓度改动调 discussion_settings 带对应 patch 并立即 load', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '历史')] } });
  assert.equal(q(board.host, '[data-mind-room-settings]'), null, '默认折叠房间设置');
  const settingsToggle = q(board.host, '[data-mind-room-settings-toggle]');
  assert.equal(settingsToggle.getAttribute('data-mind-disclosure-toggle'), 'true');
  assert.equal(settingsToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(settingsToggle.getAttribute('aria-label'), '展开房间设置');
  assert.equal(settingsToggle.textContent, '展开房间设置');
  assert.ok(q(settingsToggle, '[data-mind-ui="disclosure-chevron"]'));
  assert.equal(settingsToggle.getAttribute('aria-controls'), 'mind-room-settings-panel');
  assert.equal(q(board.host, '#mind-room-settings-panel').hasAttribute('hidden'), true, '收起时 aria-controls 目标为隐藏空壳');
  settingsToggle.click();
  await tick();
  assert.ok(q(board.host, '[data-mind-room-settings]'), '展开房间设置');
  const openedSettingsToggle = q(board.host, '[data-mind-room-settings-toggle]');
  assert.equal(openedSettingsToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(openedSettingsToggle.getAttribute('aria-label'), '收起房间设置');
  assert.equal(openedSettingsToggle.textContent, '收起房间设置');
  assert.equal(q(board.host, '[data-mind-room-settings]').getAttribute('id'), 'mind-room-settings-panel');
  assert.equal(q(board.host, '#mind-room-settings-panel').hasAttribute('hidden'), false);

  await selectOption(board, q(board.host, '[data-mind-setting-reply-mode]'), 'all');
  let settingsCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_settings');
  assert.equal(settingsCalls.length, 1);
  assert.equal(settingsCalls[0].input.project_id, 'repos');
  assert.equal(settingsCalls[0].input.session_id, 's1');
  assert.deepEqual(JSON.parse(JSON.stringify(settingsCalls[0].input.patch)), { replyMode: 'all' });
  assert.equal(q(board.host, '[data-mind-setting-reply-mode]').value, 'all', 'load 后下拉回显新值');

  const hopsInput = q(board.host, '[data-mind-setting-max-hops]');
  assert.equal(hopsInput.getAttribute('min'), '1');
  assert.equal(hopsInput.getAttribute('max'), '12');
  await setValue(board, hopsInput, '8');
  settingsCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_settings');
  assert.equal(settingsCalls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(settingsCalls[1].input.patch)), { maxHops: 8 });
  assert.equal(typeof settingsCalls[1].input.patch.maxHops, 'number');

  await setValue(board, q(board.host, '[data-mind-setting-max-hops]'), '13');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_settings').length, 2, '超出 12 不发设置请求');

  await selectOption(board, q(board.host, '[data-mind-setting-persona-mode]'), 'light');
  await selectOption(board, q(board.host, '[data-mind-setting-persona-mode]'), 'off');
  settingsCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_settings');
  assert.deepEqual(JSON.parse(JSON.stringify(settingsCalls[2].input.patch)), { personaMode: 'light' });
  assert.deepEqual(JSON.parse(JSON.stringify(settingsCalls[3].input.patch)), { personaMode: 'off' });
  board.unmount();
});

test('成员设置卡：胶囊展开收起互斥，改人设/清空跟随模型、暂停恢复与成员 load 刷新走 discussion_member', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '历史')] } });

  const opsCap = q(board.host, '[data-mind-room-member="ops-p1"]');
  opsCap.click();
  await tick();
  const opsCard = q(board.host, '[data-mind-member-card="ops-p1"]');
  assert.ok(opsCard);
  assert.match(opsCard.textContent, /ops-p1/);
  assert.match(opsCard.textContent, /blocked/);
  assert.match(opsCard.textContent, /缺少技能 org-ops；技能待复验/);

  // 点另一个胶囊：只展开一个
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.equal(qa(board.host, '[data-mind-member-card]').length, 1, '一次只展开一个成员卡');
  assert.ok(q(board.host, '[data-mind-member-card="art-p1"]'));
  assert.equal(q(board.host, '[data-mind-member-card="ops-p1"]'), null);
  // 再点同一胶囊收起
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-member-card]'), null, '再点收起成员卡');
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();

  const initialPersonaSelect = q(board.host, '[data-mind-member-persona]');
  assert.deepEqual(qa(initialPersonaSelect, 'option').map((o) => o.getAttribute('value')), ['', 'general', 'card-alpha', 'card-beta'], '下拉项来自后端 personaOptions，前端不写死角色');

  await selectOption(board, q(board.host, '[data-mind-member-persona]'), 'card-alpha');
  let memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.equal(memberCalls.length, 1);
  assert.equal(memberCalls[0].input.seat_id, 'art-p1');
  assert.equal(memberCalls[0].input.session_id, 's1');
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[0].input.patch)), { personaOverride: 'card-alpha' });

  await selectOption(board, q(board.host, '[data-mind-member-persona]'), '');
  memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[1].input.patch)), { personaOverride: null }, '选「跟随模型」传 null');

  const toggleBtn = q(board.host, '[data-mind-member-toggle-enabled]');
  assert.equal(toggleBtn.textContent, '暂停参与');
  toggleBtn.click();
  await tick();
  memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[2].input.patch)), { enabled: false });
  assert.equal(q(board.host, '[data-mind-member-toggle-enabled]').textContent, '恢复参与', 'load 后按钮随成员 enabled 更新');

  q(board.host, '[data-mind-member-toggle-enabled]').click();
  await tick();
  memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[3].input.patch)), { enabled: true });
  board.unmount();
});

test('成员模型覆盖：按第一个 / 拆成 { provider, model }，留空传 null，格式不对不请求并提示', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '历史')] } });
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();

  const modelInput = q(board.host, '[data-mind-member-model]');
  assert.match(modelInput.getAttribute('placeholder'), /provider\/model/);
  await setValue(board, modelInput, 'openrouter/anthropic/claude-4');
  q(board.host, '[data-mind-member-model-save]').click();
  await tick();
  let memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.equal(memberCalls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[0].input.patch)), {
    modelOverride: { provider: 'openrouter', model: 'anthropic/claude-4' },
  }, '按第一个斜杠拆 provider 与剩余 model');

  await setValue(board, q(board.host, '[data-mind-member-model]'), '没有斜杠的写法');
  q(board.host, '[data-mind-member-model-save]').click();
  await tick();
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_member').length, 1, '非法格式不发 member 请求');
  assert.match(alertText(board.host), /provider\/model/);
  assert.ok(q(board.host, '[data-seq="1"]'), '提示错误不影响历史消息显示');

  await setValue(board, q(board.host, '[data-mind-member-model]'), '   ');
  q(board.host, '[data-mind-member-model-save]').click();
  await tick();
  memberCalls = board.actionCalls.filter((c) => c.input.action === 'discussion_member');
  assert.equal(memberCalls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(memberCalls[1].input.patch)), { modelOverride: null }, '留空恢复默认传 null');
  assert.equal(alertText(board.host), '', '下一次成功保存清掉格式错误提示');
  board.unmount();
});

test('错误 reason 显示为 alert 横幅且不清空已显示的历史消息；读取或发送失败后恢复', async () => {
  const board = await openDiscussion({ room: { items: [userItem(1, '历史一'), seatItem(2, '历史二')] } });
  const row2 = q(board.host, '[data-seq="2"]');
  assert.ok(row2);

  board.roomServer.failList = '房间读取被拒：session_id 不是在线根会话';
  q(board.host, '[data-mind-room-refresh]').click();
  await tick();
  const alert = q(board.host, '[role="alert"]');
  assert.ok(alert, '失败时渲染 role=alert 横幅');
  assert.match(alert.textContent, /房间读取被拒：session_id 不是在线根会话/);
  assert.ok(q(board.host, '[data-seq="1"]'), 'seq 1 历史消息仍在');
  assert.equal(q(board.host, '[data-seq="2"]'), row2, '已有历史 <li> DOM 没有被清空重建');

  // 发送失败也走 alert 横幅且保留草稿与历史
  board.roomServer.failList = null;
  board.roomServer.onPost = async () => ({ ok: false, reason: '成员席位当前不可用' });
  await setValue(board, q(board.host, '[data-mind-discussion-input]'), '发不出去的话');
  q(board.host, '[data-mind-discussion-send]').click();
  await tick();
  assert.match(alertText(board.host), /成员席位当前不可用/);
  assert.equal(q(board.host, '[data-mind-discussion-input]').value, '发不出去的话', '发送失败保留草稿');
  assert.ok(q(board.host, '[data-seq="2"]'), '发送失败历史消息仍在');

  // 下一次成功读取后横幅消失
  board.roomServer.onPost = null;
  board.timers.fireInterval(3000);
  await tick();
  assert.equal(q(board.host, '[role="alert"]'), null, '成功轮询后错误横幅清除');
  assert.ok(q(board.host, '[data-seq="1"]') && q(board.host, '[data-seq="2"]'));
  board.unmount();
});

test('切走再切回群聊页：定时器随卸载清理并重新挂载，词条经宿主 t 翻译时群聊正常工作', async () => {
  const hostT = (key, params) => {
    const dict = {
      'discussion.tab': '群聊', 'discussion.project': '项目', 'discussion.refresh': '刷新',
      'discussion.loading': '打开中…', 'discussion.placeholder': '说点什么…（输入 @ 可点名成员）',
      'discussion.send': '发送', 'discussion.noSession': '先打开一个聊天窗口再进房间。',
      'discussion.readOnly': '项目已结束，这里只读翻看。',
    };
    const text = dict[key] ?? key;
    return params ? text.replace(/\{(\w+)\}/g, (a, n) => (n in params ? String(params[n]) : a)) : text;
  };
  const board = await openDiscussion({ t: hostT, room: { items: [userItem(1, '自定义 t 下的消息')] } });
  assert.match(board.host.textContent, /自定义 t 下的消息/);
  assert.doesNotMatch(roomRoot(board.host).textContent, /discussion\.[a-zA-Z]/, '界面不泄露 discussion.* 原始 key');
  assert.equal(board.timers.countInterval(3000), 1);

  tabButton(board.host, '近况').click();
  await tick();
  assert.equal(board.timers.countInterval(3000), 0, '离开群聊页卸载轮询定时器');
  assert.equal(board.timers.countInterval(30000), 1, '看板自身 30s 快照定时器不受影响');

  tabButton(board.host, '群聊').click();
  await tick();
  assert.equal(board.timers.countInterval(3000), 1, '切回群聊重新挂 3000ms 轮询');
  assert.match(board.host.textContent, /自定义 t 下的消息/);
  board.unmount();
  assert.equal(board.timers.intervals.size, 0, '整体卸载后所有 interval 清空');
});

test('总览负责人核验提示保留 snapshot/owner* 词条；已关闭项目不误导修复负责人', async () => {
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
    assert.match(overview.host.textContent, /负责人.*planner/);
    assert.match(overview.host.textContent, expected, state);
    assert.match(overview.host.textContent, /根会话.*org reindex.*看板顶部.*刷新/);
    assert.match(overview.host.textContent, /最近一次核验.*派单.*所在会话.*复查/);
    assert.doesNotMatch(overview.host.textContent, /wrong-project/);
    overview.unmount();
  }

  const doneSnap = snapshot({ projects: [{ projectId: 'repos', state: 'done', owner: 'planner', ownerReady: false }] });
  const board = await openDiscussion({ snapshotData: doneSnap });
  board.roomServer.projects.repos.state = 'done';
  q(board.host, '[data-mind-room-refresh]').click();
  await tick();
  const { host } = board;
  assert.match(host.textContent, /仍可继续聊天/);
  assert.doesNotMatch(roomRoot(host).textContent, /org reindex|修复岗位/);
  board.unmount();
});

// ───────────────────────── 非群聊页回归（保留） ─────────────────────────

function statusText(host) { return q(host, '[role="status"]')?.textContent ?? ''; }

async function refreshProject(board, patch) {
  const { now } = board.snap;
  board.snap.now = { ...now, projects: now.projects.map((p) => (p.projectId === 'repos' ? { ...p, ...patch } : p)) };
  const before = board.fetchLog.length;
  q(board.host, 'header button').click();
  await tick();
  assert.deepEqual(board.fetchLog.slice(before), ['/mind-board/snapshot']);
}

test('群聊默认项目：数组首个是已关闭项目时默认选第一个 active 项目，不露出内部游标', async () => {
  const projects = [
    { projectId: 'closed', state: 'done', goal: 'g' },
    { projectId: 'repos', state: 'active', goal: 'g' },
  ];
  const board = await openDiscussion({ snapshotProjects: projects, room: { items: [userItem(1, '活跃项目的群聊正文')] } });
  const select = q(board.host, '[data-mind-discussion-project]');
  const options = [...select.querySelectorAll('option')];
  assert.equal(options[0].getAttribute('value'), 'repos', '下拉把 active 项目排在前面');
  assert.equal(select.value, 'repos');
  assert.ok(board.actionCalls.some((c) => c.input.action === 'discussion_list' && c.input.project_id === 'repos'));
  assert.match(board.host.textContent, /活跃项目的群聊正文/);
  assert.doesNotMatch(roomRoot(board.host).textContent, /after=/, '界面文案不暴露内部游标');
  board.unmount();
});

test('重开拒绝只落在本次对应的卡片上；换任务或重试不残留', async () => {
  const snap = snapshot();
  snap.now.rejected = ['first', 'second'].map((id) => ({ id, title: id, project: 'repos' }));
  let success = false;
  const { host, unmount } = mountBoard({ snapshotData: snap, boardAction: async () => (success ? { ok: true } : { ok: false, reason: '切换至在线根会话' }) });
  await tick();
  const card = (id) => q(host, `[data-mind-rejected-task="${id}"]`);
  const reopen = async (id) => { q(card(id), '[data-mind-action="reopen"]').click(); await tick(); };
  for (const id of ['first', 'second']) {
    await reopen(id);
    assert.match(alertText(card(id)), new RegExp(`${id}.*切换至在线根会话`));
    assert.equal(alertText(card(id === 'first' ? 'second' : 'first')), '');
  }
  success = true;
  await reopen('second');
  assert.equal(alertText(host), '');
  unmount();
});

test('总览：待验收卡片显示验收标准/说明/产物，验收通过走认证动作回调并刷新', async () => {
  const calls = [];
  const task = {
    id: 't-ui-approve', title: '看板验收任务', seat: 'dev-p1', project: 'repos',
    criteria: '接口 200 且回归通过', resultHead: '已完成改动', resultText: '已完成改动\n第二行细节',
    resultTruncated: false, artifactCount: 1, submittedAt: clock,
    artifacts: [{ ref: 'src/a.js', kind: 'file', note: '主改动' }],
  };
  const base = snapshot();
  const board = mountBoard({
    snapshotData: { now: { ...base.now, submitted: [task], totals: { ...base.now.totals, submitted: 1 } } },
    boardAction: async (sessionId, input) => {
      calls.push({ sessionId, input });
      if (input.verdict === 'done') board.snap.now.submitted = [];
      return { ok: true, state: input.verdict === 'done' ? 'done' : 'rejected' };
    },
  });
  await tick();
  const root = board.host;
  assert.match(root.textContent, /看板验收任务/);
  assert.match(root.textContent, /接口 200 且回归通过/);
  assert.match(root.textContent, /已完成改动\n第二行细节|已完成改动/);
  assert.match(root.textContent, /src\/a\.js/);
  q(root, '[data-mind-action="approve"]').click();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, 's1');
  assert.deepEqual({ ...calls[0].input }, { action: 'close', id: 't-ui-approve', verdict: 'done' });
  assert.match(statusText(root), /已验收通过 t-ui-approve/);
  assert.ok(!q(root, '[data-mind-task="t-ui-approve"]'), '刷新快照后待验收卡片消失');
  board.unmount();
});

test('总览：打回必须先填写修改要求，确认后发送 rejected + note', async () => {
  const calls = [];
  const task = {
    id: 't-ui-reject', title: '要打回的任务', seat: 'dev-p1', project: 'repos',
    criteria: '标准', resultHead: '交卷', resultText: '交卷', resultTruncated: false,
    artifactCount: 0, artifacts: [], submittedAt: clock,
  };
  const base = snapshot();
  const board = mountBoard({
    snapshotData: { now: { ...base.now, submitted: [task], totals: { ...base.now.totals, submitted: 1 } } },
    boardAction: async (sessionId, input) => { calls.push({ sessionId, input }); return { ok: true, state: 'rejected' }; },
  });
  await tick();
  const root = board.host;
  q(root, '[data-mind-action="reject"]').click();
  await tick();
  const note = q(root, '[data-mind-action="reject-note"]');
  const confirm = q(root, '[data-mind-action="reject-confirm"]');
  assert.ok(note && confirm);
  assert.equal(confirm.disabled, true);
  await setValue(board, note, '请补边界测试与回归结果');
  q(root, '[data-mind-action="reject-confirm"]').click();
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0].input }, { action: 'close', id: 't-ui-reject', verdict: 'rejected', note: '请补边界测试与回归结果' });
  assert.match(statusText(root), /已打回 t-ui-reject/);
  board.unmount();
});

test('记忆：搜索走只读快照查询，类型筛选在前端即时过滤，详情走 memory_get', async () => {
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
          item: { id: 'i_2', title: '构建踩坑记录', body: '完整正文：先跑基线再改参数', evidence: 'npm test 退出码 1', ifWrong: '不看基线直接改参数', scope: 'project:repos', trust: 'A', sourceType: 'verified', state: 'active' },
        };
      }
      return { ok: false, reason: '未预期动作' };
    },
    snapshotData: {
      memory: {
        totals: { all: 2, live: 10, edges: 1, graphEdges: 0 },
        health: { summary: { status: 'ok' } },
        scopes: [{ scope: 'org', n: 1 }, { scope: 'project:repos', n: 1 }],
        kinds: [{ kind: 'fact', n: 1 }, { kind: 'lesson', n: 1 }],
        recent,
      },
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '记忆').click();
  await tick();
  assert.match(root.textContent, /组织约定要同步/);
  assert.match(root.textContent, /构建踩坑记录/);
  await setValue(board, q(root, '[data-mind-memory-search]'), '构建');
  assert.ok(board.fetchLog.some((url) => url.includes('?q=') && decodeURIComponent(url).includes('构建')));
  q(root, '[data-mind-memory-kind="lesson"]').click();
  await tick();
  assert.match(root.textContent, /构建踩坑记录/);
  assert.doesNotMatch(root.textContent, /组织约定要同步/);
  assert.match(root.textContent, /全部 10/);
  q(root, '[data-mind-memory-row="i_2"]').click();
  await tick();
  assert.ok(memCalls.some((c) => c.input.action === 'memory_get' && c.input.id === 'i_2'));
  assert.match(root.textContent, /完整正文：先跑基线再改参数/);
  assert.match(root.textContent, /不看基线直接改参数/);
  board.unmount();
});

test('向量请求失败时记忆页说明可用的检索方式，恢复后提示消失', async () => {
  const board = mountBoard({ snapshotData: { mode: 'memory' } });
  board.snap.memory.embedding = { failed: true, pending: 4 };
  await tick();
  board.handle.setProps({});
  assert.match(board.host.textContent, /向量请求失败.*关键词.*4 条/);
  board.snap.memory.embedding.failed = false;
  q(board.host, 'header button').click();
  await tick();
  assert.doesNotMatch(board.host.textContent, /向量请求失败/);
  board.unmount();
});

test('模式未定不预告入口，纯记忆面板只能浏览记忆，读取失败仍不暴露入口', async () => {
  const board = mountBoard({ snapshotData: { mode: 'memory' } });
  const tabs = () => qa(board.host, 'nav button').map((b) => b.textContent);
  assert.deepEqual(tabs(), []);
  await tick();
  assert.equal(tabs().length, 1);
  assert.match(tabs()[0], /记忆/);
  assert.doesNotMatch(tabs()[0], /近况|群聊|成员/);
  board.snap.ok = false;
  q(board.host, 'header button').click();
  await tick();
  assert.deepEqual(tabs(), []);
  board.unmount();
});

test('档案：快照只给元数据，点击读取正文、编辑并保存走认证动作', async () => {
  const calls = [];
  const doc = { id: 'd_ui_1', title: '旧文档', scope: 'project:repos', owner: 'lead', updatedAt: clock };
  const board = mountBoard({
    snapshotData: { docs: { total: 1, recent: [doc] }, skills: { builtins: [], drafts: [] } },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'doc_get') return { ok: true, action: 'doc_get', doc: { ...doc, body: '旧正文内容', sourceRef: '', updatedAt: clock }, revisions: [] };
      if (input.action === 'doc_save') return { ok: true, action: 'doc_save', id: input.id, action2: 'updated' };
      return { ok: false, reason: '未预期动作' };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '档案').click();
  await tick();
  assert.match(root.textContent, /旧文档/);
  q(root, '[data-mind-doc-item="d_ui_1"]').click();
  await tick();
  assert.equal(calls[0].action, 'doc_get');
  assert.equal(q(root, '[data-mind-doc-title]').value, '旧文档');
  await setValue(board, q(root, '[data-mind-doc-title]'), '新标题');
  await setValue(board, q(root, '[data-mind-doc-body]'), '新正文加工后的内容');
  q(root, '[data-mind-doc-save]').click();
  await tick();
  const save = calls.find((c) => c.action === 'doc_save');
  assert.ok(save);
  assert.equal(save.title, '新标题');
  assert.equal(save.body, '新正文加工后的内容');
  assert.match(statusText(root), /文档已保存/);
  board.unmount();
});

test('档案：删除必须二次确认，取消不发请求，确认后调用 doc_delete', async () => {
  const calls = [];
  const board = mountBoard({
    snapshotData: { docs: { total: 1, recent: [{ id: 'd_del', title: '待删文档', scope: 'org', owner: 'lead', updatedAt: clock }], candidates: [] }, skills: { builtins: [], drafts: [], external: [] } },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'doc_get') return { ok: true, doc: { id: 'd_del', title: '待删文档', body: '正文', scope: 'org', sourceRef: '', updatedAt: clock }, revisions: [] };
      if (input.action === 'doc_delete') return { ok: true, action: 'deleted', id: 'd_del', title: '待删文档', backupRevisionId: 7 };
      return { ok: false, reason: '未预期动作' };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '档案').click();
  await tick();
  q(root, '[data-mind-doc-item="d_del"]').click();
  await tick();
  q(root, '[data-mind-doc-delete]').click();
  await tick();
  assert.ok(q(root, '[data-mind-doc-delete-confirm]'));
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
  assert.equal(q(root, '[data-mind-doc-title]'), null);
  board.unmount();
});

test('技能：可新建草稿、保存、导出/删除与岗位/席位装载卸载按钮都走认证动作', async () => {
  const calls = [];
  const base = snapshot();
  const board = mountBoard({
    snapshotData: {
      skills: { builtins: [{ name: 'mind-verify', description: '验证与取证', readOnly: true }], drafts: [{ id: 'sd_demo', name: 'demo', description: '演示', status: 'draft', updatedAt: clock }] },
      people: { ...base.people, posts: [{ postId: 'plugin-eng', status: 'ok', reason: null, skills: ['demo'] }], seats: [{ ...base.people.seats[0], effectiveSkills: ['demo'], skillOverrides: [] }] },
    },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'skill_save') return { ok: true, action: 'skill_save', id: 'sd_ui_new', name: input.name, action2: 'added' };
      if (input.action === 'skill_export') return { ok: true, action: 'skill_export', file: 'C:/skills/demo/SKILL.md' };
      if (input.action === 'skill_delete') return { ok: true, action: 'skill_delete', name: 'demo', removedFile: true };
      if (input.action === 'skill_get') return { ok: true, action: 'skill_get', id: input.id, name: 'demo', description: '演示', content: '## 正文', status: 'draft', updatedAt: clock };
      if (input.action === 'post_skill_mount' || input.action === 'post_skill_unmount') return { ok: true, action: input.action, skills: [] };
      if (input.action === 'seat_skill_mount' || input.action === 'seat_skill_unmount') return { ok: true, action: input.action, seatId: input.seat_id, changed: true, effective: [] };
      return { ok: false, reason: '未预期动作' };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '技能').click();
  await tick();
  q(root, '[data-mind-skill-new]').click();
  await tick();
  await setValue(board, q(root, '[data-mind-skill-name]'), 'demo-skill');
  await setValue(board, q(root, '[data-mind-skill-description]'), '演示技能');
  await setValue(board, q(root, '[data-mind-skill-content]'), '## 怎么做\n1. 做一步。');
  q(root, '[data-mind-skill-save]').click();
  await tick();
  const saved = calls.find((c) => c.action === 'skill_save');
  assert.ok(saved);
  assert.equal(saved.name, 'demo-skill');
  assert.match(saved.content, /做一步/);
  await setValue(board, q(root, '[data-mind-post-id]'), 'plugin-eng');
  await setValue(board, q(root, '[data-mind-post-skill]'), 'demo');
  q(root, '[data-mind-post-mount]').click();
  await tick();
  assert.ok(calls.some((c) => c.action === 'post_skill_mount' && c.post_id === 'plugin-eng' && c.name === 'demo'));
  await setValue(board, q(root, '[data-mind-seat-id]'), 'art-p1');
  await setValue(board, q(root, '[data-mind-seat-skill]'), 'demo');
  q(root, '[data-mind-seat-unmount]').click();
  await tick();
  assert.ok(calls.some((c) => c.action === 'seat_skill_unmount' && c.seat_id === 'art-p1' && c.name === 'demo'));
  board.unmount();
});

test('技能安全交互：岗位/席位可点选且有 datalist，强制导出与删除需二次确认', async () => {
  const calls = [];
  const base = snapshot();
  const board = mountBoard({
    snapshotData: {
      skills: { builtins: [{ name: 'mind-verify', description: '验证', readOnly: true }], drafts: [{ id: 'sd_demo', name: 'demo', description: '演示', status: 'draft' }], external: [] },
      people: { ...base.people, posts: [{ postId: 'plugin-eng', status: 'ok', reason: null, skills: ['demo'] }], seats: [{ ...base.people.seats[0], seatId: 'art-p1', effectiveSkills: ['demo'], skillOverrides: [] }] },
    },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'skill_get') return { ok: true, action: 'skill_get', id: input.id, name: 'demo', description: '演示', content: '## 正文', status: 'draft' };
      return { ok: true, action: input.action };
    },
  });
  await tick();
  const root = board.host;
  tabButton(root, '技能').click();
  await tick();
  const listId = q(root, '[data-mind-post-skill]').getAttribute('list');
  assert.ok(listId && root.ownerDocument.getElementById(listId), '技能输入框挂接真实 datalist');
  q(root, '[data-mind-post-pick="plugin-eng"]').click();
  await tick();
  assert.equal(q(root, '[data-mind-post-id]').value, 'plugin-eng');
  q(root, '[data-mind-seat-pick="art-p1"]').click();
  await tick();
  assert.equal(q(root, '[data-mind-seat-id]').value, 'art-p1');

  q(root, '[data-mind-skill-item="sd_demo"]').click();
  await tick();
  q(root, '[data-mind-skill-export-force]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_export' && c.force === true).length, 0);
  assert.ok(q(root, '[data-mind-skill-export-force-confirm]'));
  q(root, '[data-mind-skill-export-force-confirm]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_export' && c.force === true).length, 1);

  q(root, '[data-mind-skill-delete-current]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_delete').length, 0);
  q(root, '[data-mind-skill-delete-confirm]').click();
  await tick();
  assert.equal(calls.filter((c) => c.action === 'skill_delete').length, 1);
  board.unmount();
});

test('档案窄屏钻取与宽屏双栏独立滚动结构正常', async () => {
  class FakeRO {
    constructor(cb) { this.cb = cb; }
    observe() { this.cb([{ contentRect: { width: 520 } }]); }
    disconnect() {}
  }
  const doc = { id: 'd_n1', title: '窄屏文档', scope: 'org', owner: 'lead', updatedAt: clock };
  const narrow = mountBoard({
    resizeObserver: FakeRO,
    snapshotData: { docs: { total: 1, recent: [doc], candidates: [] } },
    boardAction: async (sessionId, input) => {
      if (input.action === 'doc_get') return { ok: true, doc: { ...doc, body: '窄屏正文' }, revisions: [] };
      return { ok: true };
    },
  });
  await tick();
  tabButton(narrow.host, '档案').click();
  await tick();
  assert.ok(q(narrow.host, '[data-mind-doc-item="d_n1"]'));
  assert.equal(q(narrow.host, '[data-mind-doc-title]'), null);
  q(narrow.host, '[data-mind-doc-item="d_n1"]').click();
  await tick();
  assert.equal(q(narrow.host, '[data-mind-doc-title]')?.value, '窄屏文档');
  assert.equal(q(narrow.host, '[data-mind-doc-item="d_n1"]'), null);
  q(narrow.host, '[data-mind-doc-back]').click();
  await tick();
  assert.ok(q(narrow.host, '[data-mind-doc-item="d_n1"]'));
  narrow.unmount();

  const docs = Array.from({ length: 12 }, (_, i) => ({ id: `d_w_${i}`, title: `宽屏文档${i}`, scope: 'org', owner: 'lead', updatedAt: clock - i }));
  const wide = mountBoard({ snapshotData: { docs: { total: 12, recent: docs, candidates: [] } } });
  await tick();
  tabButton(wide.host, '档案').click();
  await tick();
  assert.equal(qa(q(wide.host, '[data-mind-doc-list-scroll]'), '[data-mind-doc-item]').length, 12);
  assert.ok(q(wide.host, '[data-mind-doc-editor-scroll]'));
  wide.unmount();
});

test('工作流路由面板显示切片/缺口/进度，snake_case 快照字段同样兼容；已收口计划不占近况', async () => {
  const plans = [
    {
      id: 'wp_done_old', goal: '已收口历史计划不该刷屏', status: 'done', profile: 'standard', revision: 1,
      roundCount: 1, maxRounds: 20, stallCount: 0, maxStalls: 2, replanCount: 0, maxReplans: 3, updatedAt: clock,
      slices: [{ id: 's0', title: '已收口切片', route: 'self', status: 'done' }], gaps: [],
    },
    {
      id: 'wp_ui_1', goal: '测试工作流路由面板', profile: 'standard', status: 'active', revision: 2, projectId: null, roundCount: 1, maxRounds: 20,
      maxStalls: 2, maxReplans: 3, stallCount: 0, replanCount: 0, updatedAt: clock,
      progress: { satisfied: false, inLoop: false, progressing: true, nextActor: 'seat-dev', instruction: '继续实现核心' },
      slices: [{ id: 'ws_ui_1', title: '实现核心模块', route: 'delegate', assigneeKind: null, assigneeRef: null, reviewer: null, status: 'planned', requiredRole: 'dev', writeScope: 'src/core.js', fallbackReason: null }],
      gaps: [{ slice_id: 'ws_ui_1', code: 'delegate-unassigned', text: '待承接：需要 dev' }],
    },
    {
      id: 'wp_snake', goal: '兼容 snake 快照', profile: 'light', status: 'active', revision: 1,
      project_id: 'p-snake', round_count: 2, stall_count: 1, max_rounds: 5, max_stalls: 2, max_replans: 3,
      updated_at: clock,
      slices: [{ id: 'ws_snake', title: 'snake 切片', route: 'delegate', status: 'planned', assignee_kind: 'seat', assignee_ref: 'seat-dev', reviewer: 'reviewer-x', write_scope: 'src/x.js', required_role: 'dev', updated_at: clock }],
      gaps: [],
    },
  ];
  const board = mountBoard({
    snapshotData: {
      now: { ...snapshot().now, totals: { ...snapshot().now.totals, submitted: 1, delegated: 1 }, submitted: [{ id: 't_overview_1', title: '待验收交卷优先看', criteria: '判据', artifacts: [], submittedAt: clock }], delegated: [{ id: 't_overview_2', title: '在途任务第二看', seat: 'art-p1', project: 'repos', hours: 1, stale: false }] },
      workflow: { plans },
    },
  });
  await tick();
  const text = board.host.textContent;
  assert.ok(q(board.host, '[data-mind-overview-summary]'));
  assert.ok(text.indexOf('待验收交卷优先看') < text.indexOf('工作流路由'));
  assert.equal(text.includes('已收口历史计划不该刷屏'), false);
  assert.match(text, /测试工作流路由面板/);
  assert.match(text, /修订 r2/);
  assert.ok(q(board.host, '[data-mind-workflow-gaps="wp_ui_1"]'));
  assert.match(text, /继续实现核心/);
  assert.match(text, /轮次 2\/5/);
  assert.match(text, /连续停滞 1\/2/);
  assert.match(text, /写域：src\/x\.js/);
  assert.match(text, /角色：dev/);
  assert.match(text, /承接：seat-dev（seat）/);
  board.unmount();
});

test('记忆健康徽标：derivedFrom.invalid 非零时「坏边」计数与 attention 一致显示', async () => {
  const health = {
    summary: { status: 'attention' },
    duplicates: { count: 0 }, derivedFrom: { invalid: { count: 3, ids: ['a', 'b', 'c'] } },
    disputed: { count: 0 }, maturity: { staleEvidence: { count: 0 } }, zeroHit: { count: 0 },
    staleTools: { count: 0 }, missingIfWrong: { count: 0 },
  };
  const base = snapshot();
  const board = mountBoard({ snapshotData: { memory: { ...base.memory, health } } });
  await tick();
  tabButton(board.host, '记忆').click();
  await tick();
  assert.match(board.host.textContent, /坏边 3/);
  board.unmount();
});

test('档案候选：据此新建先调用 prepare 提取会话草稿并预填，保存时带 candidate_id', async () => {
  const calls = [];
  const board = mountBoard({
    snapshotData: { docs: { total: 0, recent: [], candidates: [{ id: 'dc_ui_1', createdAt: clock }] } },
    boardAction: async (sessionId, input) => {
      calls.push(input);
      if (input.action === 'doc_candidate_list') return { ok: true, candidates: [{ id: 'dc_ui_1', sessionId: 'sess-ui-1', title: '验证标题', excerpt: '候选预览内容', createdAt: clock }] };
      if (input.action === 'doc_candidate_prepare') return { ok: true, action: 'doc_candidate_prepare', id: 'dc_ui_1', title: '会话标题', body: '## 相关请求\n\n请整理方案', sourceRef: 'session:sess-ui-1' };
      if (input.action === 'doc_save') return { ok: true, action: 'updated', id: 'd_from_candidate' };
      return { ok: false, reason: '未预期动作' };
    },
  });
  await tick();
  assert.equal(calls.length, 0);
  tabButton(board.host, '档案').click();
  await tick();
  assert.match(board.host.textContent, /待归档候选/);
  assert.match(board.host.textContent, /候选预览内容/);
  assert.deepEqual(calls.map((c) => c.action), ['doc_candidate_list']);
  q(board.host, '[data-mind-doc-candidate-new="dc_ui_1"]').click();
  await tick();
  assert.ok(calls.some((c) => c.action === 'doc_candidate_prepare' && c.id === 'dc_ui_1'));
  assert.equal(q(board.host, '[data-mind-doc-title]').value, '会话标题');
  q(board.host, '[data-mind-doc-save]').click();
  await tick();
  const save = calls.find((c) => c.action === 'doc_save');
  assert.ok(save);
  assert.equal(save.candidate_id, 'dc_ui_1');
  assert.equal(save.title, '会话标题');
  board.unmount();
});


test('群聊页外壳锁死不整页滚：除时间线自身外，房间到看板根之间没有任何纵向滚动容器', async () => {
  const board = await openDiscussion({ room: { items: [seatItem(1, '第一条'), seatItem(2, '第二条')] } });
  const ol = q(board.host, '[data-mind-discussion-timeline]');
  const boardRoot = q(board.host, '[data-mind-board="root"]');
  assert.match(boardRoot.getAttribute('style'), /overflow:hidden/);
  let count = 0;
  for (let node = ol.parentNode; node && node !== boardRoot; node = node.parentNode) {
    const st = String(node.getAttribute?.('style') || '');
    assert.doesNotMatch(st, /overflow(?:-y)?:\s*(?:auto|scroll)/, `外层容器不得滚动：${st}`);
    count += 1;
  }
  assert.ok(count >= 3, '遍历到完整外层祖先链');
  const composerSend = q(board.host, '[data-mind-discussion-send]');
  let composerBox = composerSend;
  while (composerBox && !(composerBox.getAttribute?.('style') || '').includes('flex-shrink:0')) composerBox = composerBox.parentNode;
  assert.ok(composerBox, '底部输入区容器 shrink 锁定，不被消息流顶走');
  board.unmount();
});

test('富文本渲染：粗体/行内代码/表格/链接渲染为真实节点，HTML 与脚本只作纯文本不执行，全程零 innerHTML', async () => {
  const md = [
    '先说 **重点结论**，再看 `a < b`。',
    '',
    '| 维度 | 结论 |',
    '| --- | --- |',
    '| 人设 | **不掉点** |',
    '',
    '> 引用一句 [参考资料](https://example.com/doc)',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '<img src=x onerror="globalThis.__pwned=1"> <script>globalThis.__pwned=2</script>',
    '',
    '这里有 **未闭合标记 原样保留',
  ].join('\n');
  const board = await openDiscussion({
    room: { items: [seatItem(1, md, { segments: splitContentSegments(md) })] },
  });
  const bubble = q(q(board.host, '[data-mind-room-item="seat"]'), '[data-mind-bubble="seat"]');
  assert.ok(qa(bubble, 'strong').some((s) => s.textContent === '重点结论'), '粗体渲染为 strong 节点');
  assert.ok(qa(bubble, 'code').some((c) => c.textContent === 'a < b'), '行内代码安全渲染为 code 文本');
  const table = q(bubble, 'table');
  assert.ok(table, 'Markdown 表格渲染为 table');
  assert.deepEqual(qa(table, 'th').map((th) => th.textContent), ['维度', '结论']);
  assert.deepEqual(qa(table, 'td').map((td) => td.textContent), ['人设', '不掉点']);
  const link = q(bubble, 'a');
  assert.equal(link.getAttribute('href'), 'https://example.com/doc');
  assert.match(link.getAttribute('rel'), /noopener/);
  assert.equal(qa(bubble, 'img').length, 0, '正文 HTML img 绝不变成真实元素');
  assert.equal(qa(bubble, 'script').length, 0, '正文 script 绝不变成真实元素');
  assert.match(bubble.textContent, /<img src=x onerror=/, '标签字符串以纯文本呈现');
  assert.match(bubble.textContent, /\*\*未闭合标记 原样保留/, '未闭合粗体不吞字、原样呈现');
  assert.doesNotMatch(bubble.textContent, /\*\*重点结论\*\*|\| --- \|/, 'Markdown 标记符号本身不糊在界面上');
  assert.equal(CLIENT.includes('innerHTML'), false, '客户端源码不含 innerHTML');
  board.unmount();
});

test('代码块与消息复制：写剪贴板、显示已复制并定时恢复、只重绘复制按钮自身且卸载清理定时器；无剪贴板环境可读降级', async () => {
  const body = '看代码\n```js\nconst a = 1;\n```';
  const written = [];
  const board = await openDiscussion({
    room: { items: [seatItem(1, body, { segments: splitContentSegments(body) })] },
    navigator: { clipboard: { writeText: async (t) => { written.push(String(t)); } } },
  });
  const bubble = q(q(board.host, '[data-mind-room-item="seat"]'), '[data-mind-bubble="seat"]');
  const buttons = qa(bubble, '[data-mind-copy]');
  assert.ok(buttons.length >= 2, '代码块与消息各有复制按钮');
  const codeCopy = buttons[0];
  const rendersBefore = board.renderCounts.DiscussionRoom;
  codeCopy.click();
  await tick();
  assert.deepEqual(written, ['const a = 1;'], '代码块只复制纯代码文本，不含头部语言标签');
  const codeCopyAfter = qa(bubble, '[data-mind-copy]')[0];
  assert.equal(codeCopyAfter.getAttribute('data-mind-copy'), 'copied');
  assert.equal(codeCopyAfter.textContent, '已复制');
  assert.equal(board.renderCounts.DiscussionRoom, rendersBefore, '复制状态变化不重绘 DiscussionRoom');

  board.timers.fireTimeout(1600);
  await tick();
  assert.equal(qa(bubble, '[data-mind-copy]')[0].textContent, '复制', '1.6 秒后恢复为复制');
  assert.equal(board.renderCounts.DiscussionRoom, rendersBefore, '定时恢复也不重绘 DiscussionRoom');

  qa(q(q(board.host, '[data-mind-room-item="seat"]'), '[data-mind-bubble="seat"]'), '[data-mind-copy]')[1].click();
  await tick();
  assert.equal(written[1], body, '消息复制复制完整原始正文');
  assert.equal(board.timers.countTimeout(1600), 1);
  board.unmount();
  assert.equal(board.timers.countTimeout(1600), 0, '卸载时复制恢复定时器全部清理');

  const noClip = await openDiscussion({
    room: { items: [seatItem(2, '纯文本消息')] },
    navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
  });
  const btn = qa(noClip.host, '[data-mind-copy]').pop();
  btn.click();
  await tick();
  const btnAfter = qa(noClip.host, '[data-mind-copy]').pop();
  assert.equal(btnAfter.getAttribute('data-mind-copy'), 'failed');
  assert.equal(btnAfter.textContent, '请手动复制');
  noClip.unmount();
  assert.equal(noClip.timers.countTimeout(1600), 0);
});

test('@ 浮层：ArrowDown/ArrowUp 循环选候选后 Enter 插入选中项；输入法组词 Enter 不选人不发送；Esc 取消引用草稿', async () => {
  const board = await openDiscussion({ room: { items: [seatItem(1, '可引用的话')] } });
  const ta = () => q(board.host, '[data-mind-discussion-input]');
  const popupItems = () => qa(q(board.host, '[data-mind-mention-popup]'), '[data-mind-mention-item]');

  await setValue(board, ta(), '看看 @');
  assert.ok(popupItems().length >= 3);
  await pressKey(board, ta(), 'ArrowDown');
  assert.equal(popupItems()[1].getAttribute('aria-selected'), 'true', 'ArrowDown 把选中态移到第 2 项');
  await pressKey(board, ta(), 'Enter');
  assert.equal(ta().value, '看看 @猫猫 ', 'Enter 插入选中的第 2 项而非固定第 1 项');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 0);

  await setValue(board, ta(), '再来 @');
  await pressKey(board, ta(), 'ArrowUp');
  const itemsAfterUp = popupItems();
  assert.equal(itemsAfterUp[itemsAfterUp.length - 1].getAttribute('aria-selected'), 'true', '首项按 ArrowUp 环绕到末项');
  await pressKey(board, ta(), 'Enter');
  assert.ok(ta().value.endsWith(' '), '末项已插入');
  assert.notEqual(ta().value, '再来 @');

  // 浮层打开时的组词 Enter：不选人也不发送，浮层保留
  await setValue(board, ta(), '组词 @');
  await pressKey(board, ta(), 'Enter', { isComposing: true });
  assert.ok(q(board.host, '[data-mind-mention-popup]'), '组词 Enter 不关闭浮层');
  assert.equal(ta().value, '组词 @');
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 0);

  await pressKey(board, ta(), 'Escape');
  assert.equal(q(board.host, '[data-mind-mention-popup]'), null);

  // 浮层关闭时的组词 Enter：同样不触发发送
  await pressKey(board, ta(), 'Enter', { isComposing: true });
  assert.equal(board.actionCalls.filter((c) => c.input.action === 'discussion_post').length, 0, '输入法组词 Enter 不发送消息');

  // Esc 取消引用草稿（且不动草稿正文）
  q(q(board.host, '[data-seq="1"]'), '[data-mind-quote]').click();
  await tick();
  assert.ok(q(board.host, '[data-mind-quote-draft]'));
  await pressKey(board, ta(), 'Escape');
  assert.equal(q(board.host, '[data-mind-quote-draft]'), null, 'Esc 取消引用草稿');
  assert.ok(ta().value.length > 0, '取消引用不清空用户草稿');
  board.unmount();
});


test('人设下拉回显原始 personaOverride：跟随模型显示「跟随模型」而非误显锁定通用；无私有卡时只有两项默认项', async () => {
  const board = await openDiscussion({ room: { items: [] } });
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-member-persona]').value, '', 'personaOverride=null 时回显跟随模型');
  assert.equal(q(board.host, '[data-mind-member-persona]').value === 'general', false);

  await selectOption(board, q(board.host, '[data-mind-member-persona]'), 'general');
  await tick();
  const generalPatch = board.actionCalls.filter((c) => c.input.action === 'discussion_member').at(-1).input.patch;
  assert.deepEqual(JSON.parse(JSON.stringify(generalPatch)), { personaOverride: 'general' });
  // 展开另一个成员卡片触发组件重读，确认后端 personaOverride='general' 原样回显
  q(board.host, '[data-mind-room-member="dev-p1"]').click();
  await tick();
  q(board.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.equal(q(board.host, '[data-mind-member-persona]').value, 'general', '锁定通用后回显 general');
  board.unmount();

  // 无私有卡时：只有「跟随模型」「通用（不设人设）」两项；手动锁定私有卡成员能正确回显其原始 override
  const bare = await openDiscussion({ room: { items: [], personaOptions: [] } });
  q(bare.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.deepEqual(qa(q(bare.host, '[data-mind-member-persona]'), 'option').map((o) => o.getAttribute('value')), ['', 'general']);
  bare.unmount();

  const preLocked = await openDiscussion({
    room: { items: [], personaOptions: [{ id: 'card-alpha', name: '测试卡甲' }] },
  });
  preLocked.roomServer.projects.repos.members.find((m) => m.seatId === 'art-p1').personaOverride = 'card-alpha';
  preLocked.timers.fireInterval(3000);
  await tick();
  q(preLocked.host, '[data-mind-room-member="dev-p1"]').click();
  await tick();
  q(preLocked.host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.equal(q(preLocked.host, '[data-mind-member-persona]').value, 'card-alpha', '后端 personaOverride 原样回显私有卡选中项');
  preLocked.unmount();
});

test('新增几何头像类型：flower / fox / fan / wave / star / prism 均渲染 SVG 形状', async () => {
  const kinds = ['flower', 'fox', 'fan', 'wave', 'star', 'prism'];
  const board = await openDiscussion({ room: { items: [] } });
  board.roomServer.projects.repos.items = kinds.map((k, i) => seatItem(40 + i, `新头像 ${k}`, { avatarKind: k, key: `nk-${k}` }));
  board.timers.fireInterval(3000);
  await tick();
  for (const k of kinds) {
    const row = qa(board.host, '[data-mind-room-item="seat"]').find((li) => li.textContent.includes(`新头像 ${k}`));
    assert.ok(row && q(row, 'svg'), `${k} 渲染 svg`);
    assert.ok(qa(row, 'svg').some((svg) => svg.childNodes.length > 1), `${k} 头像内有几何图形子节点`);
  }
  board.unmount();
});


// ───────────────────────── 设置页、图片头像与 Lead 徽章回归 ─────────────────────────

async function openSettings(opts = {}) {
  const board = mountBoard(opts);
  await tick();
  const tab = tabButton(board.host, '设置');
  assert.ok(tab, '必须有第 7 个「设置」页签');
  tab.click();
  await tick(12);
  return board;
}

const boardActionCalls = (board, action) => board.actionCalls.filter((c) => c.input.action === action);
const lastBoardActionCall = (board, action) => boardActionCalls(board, action).at(-1);

test('私聊设置与记忆页经认证接口独立开关、手动查看、忽略与撤回，不自动加载正文', async t => {
  const x = createHost(t);
  x.db.exec(`INSERT INTO b_lead_messages VALUES (1,'sid',4,'u','user','h',1,2,'saved'),
    (2,'sid',8,'a','assistant','h',3,NULL,NULL);
    INSERT INTO b_lead_memories VALUES ('lm_ui',1,'agreement','约定先确认再操作',3,NULL)`);
  const board = await openSettings({ sessionId: null, boardAction: (_sid, input) => x.action(input) });
  t.after(() => board.unmount());
  const root = board.host;
  const status = () => q(root, '[data-mind-private-settings]').textContent;
  assert.match(status(), /待回顾 1 条/);
  assert.match(status(), /不在后台调用模型/);
  assert.doesNotMatch(root.textContent, /约定先确认再操作/);
  q(root, '[data-mind-private-toggle]').click();
  await tick(12);
  assert.match(status(), /私聊提醒已关闭/);
  assert.equal(boardActionCalls(board, 'learning_config').length, 0);
  tabButton(root, '记忆').click();
  await tick();
  assert.equal(boardActionCalls(board, 'private_list').length, 0);
  q(root, '[data-mind-private-open]').click();
  await tick(12);
  assert.match(root.textContent, /约定先确认再操作/);
  q(root, '[data-mind-private-remove]').click();
  await tick();
  assert.equal(boardActionCalls(board, 'private_retire').length, 0);
  q(root, '[data-mind-private-confirm]').click();
  await tick(12);
  assert.doesNotMatch(root.textContent, /约定先确认再操作/);
  q(root, '[data-mind-private-switch]').click();
  await tick(12);
  assert.match(root.textContent, /#2 · Lead/);
  q(root, '[data-mind-private-remove]').click();
  await tick();
  q(root, '[data-mind-private-confirm]').click();
  await tick(12);
  const result = await x.action({ action: 'private_status' });
  assert.equal(result.pending, 0);
  assert.equal(result.dismissed, 1);
  assert.equal(result.empty, 0);
  assert.doesNotMatch(root.textContent, /#2 · Lead/);
});

test('无主会话可管分享、查成员交卷及只读历史、拆分归并和撤回，确认面板滚入视野', async t => {
  let sharing = true;
  const entry = { id: 'fixture', title: '复查交付范围', situation: '多处投递', method: '核对其他收件箱',
    limits: '先枚举渠道', validation: '其他收件箱保持不变', stage: 'candidate', applied: 0, verified: 0, reuseSeats: 0,
    source_intent: 't-2', source_attempt: 1, seat_id: 'local', authorName: '青鸟', project_id: 'project', post_id: 'dev',
    visibility: 'project', updated_at: 123 };
  let withdrawn = false;
  let linked = true;
  let checked;
  const board = await openSettings({ sessionId: null, boardAction: async (sid, input) => {
    assert.equal(sid, null);
    switch (input.action) {
      case 'private_status': return { ok: true, enabled: true, pending: 0, empty: 0, saved: 0, dismissed: 0 };
      case 'learning_status': return { ok: true, sharing,
        reviews: [
          { id: 8, intent_id: 'job-a', attempt: 1, seat_id: 'peer', review_prompts: 0, outcome: 'member_lesson', lookup: 'miss' },
          { id: 9, intent_id: 'job-b', attempt: 2, seat_id: 'peer', review_prompts: 1, outcome: 'member_empty', reason: '本轮仅按原例核对' },
          { id: 10, intent_id: 'job-d', attempt: 1, seat_id: 'other', outcome: 'member_empty', lookup: 'hit', adopted: 1 },
        ],
        gaps: [{ id: 12, intent_id: 'job-c', attempt: 1, seat_id: 'other' }],
        evidence: [{ id: 13, intent_id: 'job-b', attempt: 1, seat_id: 'peer', kind: 'rejected', text: '缺少验证' }],
        history: [
          { status: 'done', model: 'merged', event_count: 3, lesson_count: 0, linked_count: 2 },
          { status: 'done', model: 'old', event_count: 4, lesson_count: 1, linked_count: null },
          { status: 'done', model: 'empty', event_count: 2, lesson_count: 0, linked_count: 0 },
          { status: 'failed', model: 'oops', event_count: 1, lesson_count: 0, error: '模型暂不可用' },
        ] };
      case 'learning_sharing': sharing = input.sharing; return { ok: true, sharing };
      case 'learning_list': return { ok: true, entries: withdrawn ? [] : [entry] };
      case 'learning_check': checked = input; return { ok: true };
      case 'learning_detail': return { ok: true, lesson: entry, source: { note: '确认消息仅到达目标群' },
        groupApplied: linked ? 1 : 0, groupVerified: linked && checked ? 1 : 0,
        uses: linked ? [{ lesson_id: 'extra', lesson_title: '重试补充', intent_id: 'work', attempt: 1,
          seat_id: 'other', project_id: 'project', verdict: 'done', application: '原请求重发', artifact: 'retry',
          finding: checked?.finding, evidence: checked?.evidence },
          { lesson_id: 'extra', intent_id: 'prior', attempt: 1, seat_id: 'other', verdict: 'rejected',
            application: '初次投递', artifact: 'first' }] : [],
        links: linked ? [{ ...entry, id: 'extra', title: '重试补充', relation: 'extension', origin: 'review',
          applied: 1, verified: checked ? 1 : 0, visibility: 'post', updated_at: 88 }] : [],
        related: linked ? [] : [{ ...entry, id: 'target', updated_at: 89 }] };
      case 'learning_unlink': linked = false; return { ok: true };
      case 'learning_link': linked = true; return { ok: true };
      case 'learning_decide': withdrawn = input.decision === 'withdraw'; return { ok: true };
      default: throw new Error(input.action);
    }
  } });
  const root = board.host;
  const history = q(root, '[data-mind-learning-settings]').textContent;
  const reviews = q(root, '[data-mind-member-reviews]').textContent;
  assert.match(reviews, /job-a.*首次提交.*已提交经验/);
  assert.match(reviews, /job-b.*提醒 1 次后补交.*无新增.*本轮仅按原例核对/);
  assert.match(reviews, /job-c.*尚未完成回顾/);
  assert.match(reviews, /job-a.*主动查阅未命中/);
  assert.match(reviews, /job-d.*沿用已有经验.*主动查阅有命中/);
  assert.match(history, /job-b.*已退回.*缺少验证/);
  assert.match(history, /历史批次（只读）/);
  assert.doesNotMatch(history, /待回顾|自动整理|试跑/);
  assert.match(history, /merged · 3 条记录 · 新增 0 · 归并 2/);
  assert.match(history, /old · 4 条记录 · 新增 1 · 归并未记录/);
  assert.match(history, /empty · 2 条记录 · 新增 0 · 归并 0/);
  assert.doesNotMatch(history, /oops · 1 条记录 · 新增/);
  assert.equal(q(root, '[data-mind-learning-toggle]'), null);
  assert.equal(q(root, '[data-mind-learning-sample]'), null);
  const box = q(root, '[data-mind-learning-sharing]');
  assert.ok(box.checked);
  box.checked = false;
  box.dispatchEvent(new board.window.Event('change', { bubbles: true }));
  await tick(12);
  assert.equal(sharing, false);
  assert.equal(boardActionCalls(board, 'learning_sharing').length, 1);
  assert.equal(boardActionCalls(board, 'learning_config').length, 0);
  tabButton(root, '记忆').click();
  await tick();
  q(root, '[data-mind-lessons-open]').click();
  await tick(12);
  assert.doesNotMatch(root.textContent, /确认消息仅到达目标群/);
  const lessonToggle = q(root, '[data-mind-lesson] button');
  assert.equal(lessonToggle.getAttribute('data-mind-disclosure-toggle'), 'true');
  assert.equal(lessonToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(lessonToggle.textContent, '展开证据与管理');
  assert.ok(q(lessonToggle, '[data-mind-ui="disclosure-chevron"]'));
  const collapsedDetail = q(root, '#mind-lesson-detail-fixture');
  assert.ok(collapsedDetail, '默认收起时 aria-controls 目标仍存在');
  assert.equal(lessonToggle.getAttribute('aria-controls'), 'mind-lesson-detail-fixture');
  assert.equal(collapsedDetail.getAttribute('data-mind-lesson-detail-placeholder'), 'fixture');
  assert.equal(collapsedDetail.hasAttribute('hidden'), true, '默认收起时目标为隐藏容器');
  assert.equal(collapsedDetail.childNodes.length, 0, '默认收起时目标为空');
  assert.equal(qa(collapsedDetail, 'button, input, select, textarea, a[href], [tabindex]').length, 0, '隐藏空目标没有可聚焦控件');
  lessonToggle.click();
  await tick(12);
  const openedLessonToggle = q(root, '[data-mind-lesson] button');
  assert.equal(openedLessonToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(openedLessonToggle.textContent, '收起证据与管理');
  const detailNode = q(root, '[data-mind-lesson-detail="fixture"]');
  assert.ok(detailNode.getAttribute('id'));
  assert.equal(openedLessonToggle.getAttribute('aria-controls'), detailNode.getAttribute('id'));
  assert.equal(q(root, '[data-mind-lesson-detail-placeholder]'), null, '展开后不再显示收起占位');
  assert.equal(detailNode.hasAttribute('hidden'), false);
  assert.ok(detailNode.childNodes.length > 0, '展开后目标内出现内容');
  assert.match(detailNode.textContent, /确认消息仅到达目标群/);
  const linkDisclosure = q(detailNode, 'details[data-mind-ui="disclosure"]');
  assert.ok(linkDisclosure, '经验项 details 统一为 Disclosure');
  assert.equal(linkDisclosure.tagName, 'DETAILS');
  assert.ok(q(linkDisclosure, 'summary [data-mind-ui="disclosure-chevron"]'));
  assert.match(q(linkDisclosure, 'summary').textContent, /补充做法 · 重试补充/);
  const button = label => qa(root, '[data-mind-lesson-detail] button').find(b => b.textContent === label);
  assert.match(root.textContent, /确认消息仅到达目标群/);
  assert.match(root.textContent, /青鸟（local）/);
  assert.match(root.textContent, /补充做法 · 重试补充/);
  assert.match(root.textContent, /随原卡仅限本项目，拆分后同岗位共享/);
  assert.match(root.textContent, /本组共 1 笔采用 · 0 笔复验通过/);
  assert.match(root.textContent, /采用补充 · 重试补充/);
  assert.match(root.textContent, /该轮已退回，不计成功复用/);
  button('记录复验通过').click();
  await tick();
  assert.match(q(root, '[data-mind-lesson-prompt]').textContent, /重试补充/);
  await setValue(board, q(root, '[aria-label="核验证据"]'), '重试后只收到一条');
  button('确认').click();
  await tick(15);
  assert.equal(checked.id, 'extra');
  assert.equal(checked.intent_id, 'work');
  assert.equal(checked.finding, 'confirmed');
  assert.match(root.textContent, /本组共 1 笔采用 · 1 笔复验通过/);
  assert.match(root.textContent, /重试后只收到一条/);
  const proto = Object.getPrototypeOf(root.ownerDocument.createElement('div'));
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'scrollIntoView');
  const scrolled = [];
  Object.defineProperty(proto, 'scrollIntoView', { configurable: true, value(options) {
    if (this.hasAttribute('data-mind-lesson-prompt')) scrolled.push(options.block);
  } });
  t.after(() => {
    if (descriptor) Object.defineProperty(proto, 'scrollIntoView', descriptor);
    else delete proto.scrollIntoView;
  });
  button('拆为独立候选').click();
  await tick();
  assert.deepEqual(scrolled, ['nearest']);
  assert.equal(linked, true);
  button('确认').click();
  await tick(15);
  assert.equal(linked, false);
  const split = lastBoardActionCall(board, 'learning_unlink').input;
  assert.deepEqual([split.id, split.parent_id, split.updatedAt], ['extra', 'fixture', 88]);
  button('补充做法').click();
  await tick();
  assert.deepEqual(scrolled, ['nearest', 'nearest']);
  assert.equal(linked, false);
  button('确认').click();
  await tick(15);
  assert.equal(linked, true);
  const merged = lastBoardActionCall(board, 'learning_link').input;
  assert.deepEqual([merged.id, merged.parent_id, merged.relation, merged.updatedAt, merged.parentUpdatedAt],
    ['fixture', 'target', 'extension', 123, 89]);
  assert.equal(q(root, '[data-mind-lesson-detail]'), null);
  const collapsedAgain = q(root, '#mind-lesson-detail-fixture');
  assert.ok(collapsedAgain, '收起后 aria-controls 目标仍存在');
  assert.equal(collapsedAgain.getAttribute('data-mind-lesson-detail-placeholder'), 'fixture');
  assert.equal(collapsedAgain.hasAttribute('hidden'), true);
  assert.equal(collapsedAgain.childNodes.length, 0, '收起后目标回空');
  q(root, '[data-mind-lesson] button').click();
  await tick(12);
  button('撤回经验').click();
  await tick();
  assert.equal(withdrawn, false);
  button('确认').click();
  await tick(15);
  assert.equal(withdrawn, true);
  assert.equal(lastBoardActionCall(board, 'learning_decide').input.updatedAt, 123);
  assert.equal(q(root, '[data-mind-lesson]'), null);
  board.unmount();
});

test('经验详情通过真实看板动作恢复原推荐，过期确认不会清除更新的反例', async t => {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  db.exec(`INSERT INTO b_learning_events
    (dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,detail,created_at,eligible_at)
    VALUES ('example','sample-project','dev','sample-author','sample-order',1,'checkpoint','一条交付',1,1)`);
  const event = db.prepare('SELECT * FROM b_learning_events').get();
  const { id } = addLesson(db, event, {
    title: '核对收件箱', situation: '群聊有多个投递渠道', method: '比较各渠道投递数',
    validation: '只有目标收到一次', limits: '须覆盖所有渠道', general: true,
  }, 1);
  const row = () => db.prepare('SELECT * FROM b_lessons WHERE id=?').get(id);
  const actor = { boardOwner: true, agent: { session: { id: 'board', header: {} } } };
  const run = input => executeBoardAction(db, input, actor, { memberLearning: true });
  const flag = reason => run({ action: 'learning_flag', id, updatedAt: row().updated_at, reason });
  const published = await run({ action: 'learning_decide', id, updatedAt: row().updated_at, decision: 'publish' });
  assert.ok(published.itemId, published.reason);
  assert.ok((await flag('多投递了一次')).ok);
  const board = mountBoard({ boardAction: async (_sid, input) => run(input) });
  t.after(() => board.unmount());
  await tick();
  const root = board.host;
  tabButton(root, '记忆').click();
  await tick();
  q(root, '[data-mind-lessons-open]').click();
  await tick(12);
  q(root, '[data-mind-lesson] button').click();
  await tick(12);
  const button = label => qa(root, '[data-mind-lesson-detail] button').find(b => b.textContent === label);
  button('恢复同岗位推荐').click();
  await tick();
  assert.ok((await flag('补充复验发现漏投')).ok);
  button('确认').click();
  await tick(15);
  assert.equal(row().concern, '补充复验发现漏投');
  assert.match(root.textContent, /经验已变化/);
  button('恢复同岗位推荐').click();
  await tick();
  button('确认').click();
  await tick(15);
  assert.equal(row().concern, null);
  assert.equal(row().item_id, published.itemId);
  assert.equal(button('恢复同岗位推荐'), undefined);
  assert.ok(button('标记存疑'));
});

async function dispatchFileChange(board, input, file) {
  input.files = [file];
  input.dispatchEvent(new board.window.Event('change', { bubbles: true }));
  await tick(15);
}

function mountStandaloneComponent(Component, props) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
  const mini = makeMiniReact(document);
  const host = document.getElementById('host');
  const handle = mini.mountRoot(Component, props, host);
  return { host, document, window, unmount: () => handle.unmount() };
}

test('设置页（1）：第 7 页签「设置」发 persona_config_get 并渲染四分区，出厂默认未开启/不挂载如实显示', async () => {
  const board = await openSettings();
  const { host } = board;
  const gets = boardActionCalls(board, 'persona_config_get');
  assert.ok(gets.length >= 1, '进入设置页发出 persona_config_get');
  assert.equal(gets[0].sessionId, 's1');
  assert.equal(gets[0].input.session_id, 's1');

  for (const sel of ['[data-mind-set-lead]', '[data-mind-set-mounts]', '[data-mind-set-cards]', '[data-mind-io]']) {
    assert.ok(q(host, sel), `渲染分区 ${sel}`);
  }
  assert.match(q(host, '[data-mind-set-lead]').textContent, /Lead 会话人设（私聊陪伴）/);
  assert.match(q(host, '[data-mind-set-mounts]').textContent, /群聊人设挂载（默认不挂载）/);
  assert.match(q(host, '[data-mind-set-cards]').textContent, /人设卡库（内置预设与我的卡）/);
  assert.match(q(host, '[data-mind-io]').textContent, /导入 \/ 导出卡包/);

  const enabledBtn = q(host, '[data-mind-lead-enabled]');
  assert.equal(enabledBtn.getAttribute('aria-pressed'), 'false');
  assert.match(enabledBtn.textContent, /未开启（默认关闭）/);
  assert.equal(qa(host, '[data-mind-model-rule]').length, 0, '默认 modelRules 为空');
  assert.match(q(host, '[data-mind-model-rules]').textContent, /默认不挂载/);
  assert.equal(qa(host, '[data-mind-seat-binding]').length, 0, '默认 seatBindings 为空');
  assert.match(q(host, '[data-mind-seat-bindings]').textContent, /默认不绑定/);
  assert.match(q(host, '[data-mind-set-mounts]').textContent, /出厂预设不会自动挂到任何人或模型上。挂载后，群聊里对应成员在房间人设浓度非「关闭」时才套用该人设。/);

  const fishCard = q(host, '[data-mind-persona-card="deepseek-fish"]');
  const leafCard = q(host, '[data-mind-persona-card="claude-leaf"]');
  assert.ok(q(fishCard, 'img[data-mind-avatar-img]'), '有 avatarUrl 的卡渲染图片头像');
  assert.equal(q(leafCard, 'img[data-mind-avatar-img]'), null, 'avatarUrl 为空串的卡回退几何 SVG');
  assert.ok(q(leafCard, 'svg'));
  assert.match(leafCard.textContent, /未挂载/);

  assert.doesNotMatch(host.textContent, /数据保存在本机 mind-data · 读写经认证接口完成/, '设置页不显示普通页脚小字');
  assert.doesNotMatch(host.textContent, /\b(?:done|submitted|dispatch|receipt)\b/, '设置页不冒英文流程徽标');
  for (const img of qa(host, 'img')) {
    assert.match(img.getAttribute('src') || '', /^\/mind-avatar\//, '图片只用同源 /mind-avatar/ 路径');
  }
  board.unmount();
});

test('设置页：群聊人设挂载可收起再展开，未保存草稿不丢', async () => {
  const board = await openSettings();
  const { host } = board;
  const toggle = q(host, '[data-mind-mounts-toggle]');
  assert.ok(toggle, '挂载分区有收起按钮');
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.getAttribute('aria-label'), '收起群聊人设挂载');
  assert.equal(toggle.textContent, '收起');
  assert.ok(q(host, '[data-mind-model-rules]'), '默认展开显示模型规则');
  assert.ok(q(host, '[data-mind-seat-bindings]'), '默认展开显示席位绑定');

  q(host, '[data-mind-rule-add]').click();
  await tick();
  await setValue(board, q(host, '[data-mind-rule-keyword]'), 'unsaved-keyword');
  assert.match(q(host, '[data-mind-model-rules]').textContent, /有未保存修改/);
  const savesBefore = boardActionCalls(board, 'persona_mount_save').length;

  toggle.click();
  await tick();
  const collapsed = q(host, '[data-mind-mounts-toggle]');
  assert.equal(collapsed.getAttribute('aria-expanded'), 'false');
  assert.equal(collapsed.getAttribute('aria-label'), '展开群聊人设挂载');
  assert.equal(collapsed.textContent, '展开');
  assert.equal(q(host, '[data-mind-mounts-body]'), null, '收起后隐藏挂载内容');
  assert.equal(q(host, '[data-mind-model-rules]'), null, '收起后不渲染模型规则');
  assert.equal(q(host, '[data-mind-seat-bindings]'), null, '收起后不渲染席位绑定');
  assert.ok(q(host, '[data-mind-set-mounts]'), '收起后分区卡片仍在');
  assert.match(q(host, '[data-mind-set-mounts]').textContent, /群聊人设挂载（默认不挂载）/, '收起后标题仍可见');
  assert.equal(boardActionCalls(board, 'persona_mount_save').length, savesBefore, '收起不触发保存');

  collapsed.click();
  await tick();
  const expanded = q(host, '[data-mind-mounts-toggle]');
  assert.equal(expanded.getAttribute('aria-expanded'), 'true');
  assert.equal(expanded.textContent, '收起');
  assert.ok(q(host, '[data-mind-mounts-body]'), '再次展开恢复挂载内容');
  assert.equal(qa(host, '[data-mind-model-rule]').length, 1, '草稿行数保留');
  assert.equal(q(host, '[data-mind-rule-keyword]').value, 'unsaved-keyword', '未保存关键词保留');
  assert.match(q(host, '[data-mind-model-rules]').textContent, /有未保存修改/, '未保存标记保留');
  assert.equal(boardActionCalls(board, 'persona_mount_save').length, savesBefore, '展开不触发保存');
  board.unmount();
});

test('设置页：六个顶层分区统一折叠控件与状态策略（默认展开/刷新提示不重置/会期内记住/草稿与选择器保留/收起无可聚焦正文）', async () => {
  const boardAction = async (sid, input) => {
    if (input.action === 'private_status') return { ok: true, enabled: true, pending: 0, empty: 0, saved: 0, dismissed: 0 };
    if (input.action === 'learning_status') return { ok: true, sharing: true, reviews: [], gaps: [], evidence: [], history: [] };
    return { ok: false, reason: '未预期的动作 ' + input.action };
  };
  const board = await openSettings({ sessionId: null, boardAction });
  const { host } = board;
  const ids = ['learning', 'private', 'lead', 'mounts', 'cards', 'io'];
  const names = {
    learning: '成员学习', private: 'Lead 私聊回顾', lead: 'Lead 会话人设',
    mounts: '群聊人设挂载', cards: '人设卡库', io: '导入 / 导出卡包',
  };
  const focusablesIn = (section) => [...section.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')];
  const toggleOf = (id) => q(host, `[data-mind-collapse-toggle="${id}"]`);
  const collapse = async (id) => { toggleOf(id).click(); await tick(); };
  const expand = async (id) => { toggleOf(id).click(); await tick(); };

  assert.equal(qa(host, '[data-mind-settings-root] [data-mind-section]').length, 6, '六个顶层分区全部接入统一可折叠组件');
  for (const id of ids) {
    const section = q(host, `[data-mind-section="${id}"]`);
    assert.ok(section, id);
    assert.equal(section.getAttribute('data-mind-ui'), 'card');
    assert.equal(section.getAttribute('data-mind-card-kind'), 'section');
    const toggle = toggleOf(id);
    assert.ok(toggle, id + ' 有统一收起控件');
    assert.equal(toggle.getAttribute('data-mind-ui'), 'button');
    assert.equal(toggle.getAttribute('data-mind-disclosure-toggle'), 'true');
    assert.equal(toggle.getAttribute('aria-expanded'), 'true', id + ' 默认展开');
    assert.equal(toggle.getAttribute('aria-label'), '收起' + names[id]);
    assert.equal(toggle.textContent, '收起');
    assert.ok(q(toggle, '[data-mind-ui="disclosure-chevron"]'), id + ' 带统一方向箭头');
    const actions = q(section, '[data-mind-ui="section-actions"]');
    const wrapper = q(actions, '[data-mind-section-actions]');
    assert.ok(wrapper, id + ' 分区头操作区');
    assert.equal(wrapper.children[wrapper.children.length - 1], toggle, id + ' 收起控件固定在操作区最右');
    const bodyId = toggle.getAttribute('aria-controls');
    const body = q(section, '#' + bodyId);
    assert.ok(body, id + ' aria-controls 指向正文');
    assert.equal(body.getAttribute('data-mind-collapse-body'), id);
  }
  const actionLabels = (id) => [...q(host, `[data-mind-section="${id}"] [data-mind-ui="section-actions"]`).querySelectorAll('button')]
    .map((b) => (b.getAttribute('data-mind-collapse-toggle') ? '收起' : b.textContent));
  assert.deepEqual(actionLabels('learning'), ['刷新', '收起'], '分区操作在前、收起在后');
  assert.deepEqual(actionLabels('private'), ['刷新', '收起']);
  assert.deepEqual(actionLabels('cards'), ['+ 新建人设卡', '收起']);
  assert.deepEqual(actionLabels('lead'), ['收起']);
  assert.deepEqual(actionLabels('mounts'), ['收起']);
  assert.deepEqual(actionLabels('io'), ['收起']);
  assert.equal(toggleOf('mounts'), q(host, '[data-mind-mounts-toggle]'), '旧挂载开关选择器兼容');
  assert.equal(toggleOf('io'), q(host, '[data-mind-io-toggle]'), '旧导入导出开关选择器兼容');
  assert.ok(q(host, '[data-mind-mounts-body]'));
  assert.ok(q(host, '[data-mind-model-rules]'));
  assert.ok(q(host, '[data-mind-io-text]'), '导入导出默认展开');

  // 六个分区逐一收起/展开：收起后正文不渲染，仅剩展开按钮可聚焦
  for (const id of ids) {
    await collapse(id);
    const section = q(host, `[data-mind-section="${id}"]`);
    const toggle = toggleOf(id);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', id + ' 可收起');
    assert.equal(toggle.getAttribute('aria-label'), '展开' + names[id]);
    assert.equal(toggle.textContent, '展开');
    assert.equal(q(section, '[data-mind-collapse-body]'), null, id + ' 收起后正文不渲染');
    const placeholder = q(section, `#mind-settings-${id}-body`);
    assert.ok(placeholder, 'aria-controls 目标始终存在');
    assert.equal(placeholder.hasAttribute('data-mind-collapse-placeholder'), true);
    assert.equal(placeholder.hasAttribute('hidden'), true);
    assert.equal(placeholder.childNodes.length, 0, '收起后正文子节点不渲染');
    assert.ok(q(section, '[data-mind-ui="section-title"]'), id + ' 收起后标题仍在');
    assert.ok(q(section, '[data-mind-ui="section-subtitle"]'), id + ' 收起后副标题仍在');
    assert.deepEqual(focusablesIn(section), [toggle], id + ' 收起后仅展开按钮可聚焦，正文控件不可 Tab');
    toggle.click();
    await tick();
    assert.equal(toggleOf(id).getAttribute('aria-expanded'), 'true', id + ' 可再次展开');
    assert.ok(q(host, `#mind-settings-${id}-body`), id + ' 展开恢复正文');
  }

  // 各类未保存状态：挂载草稿、导入文本、卡编辑器、头像选择器
  q(host, '[data-mind-rule-add]').click();
  await tick();
  await setValue(board, q(host, '[data-mind-rule-keyword]'), 'draft-keep');
  await setValue(board, q(host, '[data-mind-io-text]'), '{"name":"draft-json"}');
  q(host, '[data-mind-new-card]').click();
  await tick();
  await setValue(board, q(host, '[data-mind-editor-name]'), '草稿卡');
  q(host, '[data-mind-my-avatar-pick]').click();
  await tick();
  assert.ok(q(host, '[data-mind-set-lead] [data-mind-avatar-picker]'));
  await collapse('lead');
  assert.equal(q(host, '[data-mind-avatar-picker]'), null, '收起 Lead 后头像选择器不渲染');
  await expand('lead');
  assert.ok(q(host, '[data-mind-set-lead] [data-mind-avatar-picker]'), '展开 Lead 后头像选择器状态仍在');
  q(host, '[data-mind-set-lead] [data-mind-avatar-picker-close]').click();
  await tick();
  q(host, '[data-mind-card-pick-avatar="deepseek-fish"]').click();
  await tick();
  assert.ok(q(host, '[data-mind-section="cards"] [data-mind-avatar-picker]'), '卡头像选择器归属人设卡库分区');
  await collapse('cards');
  assert.equal(q(host, '[data-mind-avatar-picker]'), null, '收起卡库后其中头像选择器不渲染');
  assert.equal(q(host, '[data-mind-editor-name]'), null, '收起卡库后编辑器不渲染');
  await expand('cards');
  assert.equal(q(host, '[data-mind-editor-name]').value, '草稿卡', '卡编辑器草稿保留');
  assert.ok(q(host, '[data-mind-section="cards"] [data-mind-avatar-picker]'), '卡库选择器状态保留');

  // 配置刷新（含成功/失败提示）不改变已选折叠状态，挂载草稿仍在
  await collapse('mounts');
  await collapse('io');
  q(host, '[data-mind-lead-enabled]').click();
  await tick(15);
  assert.ok(q(host, '[role="status"]'), '保存成功提示显示');
  assert.equal(toggleOf('mounts').getAttribute('aria-expanded'), 'false', '配置刷新不改折叠状态');
  assert.equal(toggleOf('io').getAttribute('aria-expanded'), 'false');
  board.personaServer.beforeCall = (input) => (input.action === 'lead_persona_save'
    ? { ok: false, reason: '模拟保存失败' } : undefined);
  q(host, '[data-mind-lead-enabled]').click();
  await tick(15);
  assert.match(alertText(host), /模拟保存失败/);
  assert.equal(toggleOf('mounts').getAttribute('aria-expanded'), 'false', '错误提示不改折叠状态');
  assert.equal(toggleOf('io').getAttribute('aria-expanded'), 'false');
  board.personaServer.beforeCall = null;
  await expand('mounts');
  assert.equal(q(host, '[data-mind-rule-keyword]').value, 'draft-keep', '收起/刷新/报错后挂载草稿仍在');
  assert.ok(q(host, '[data-mind-editor-name]'), '卡编辑器草稿仍在');
  assert.equal(q(host, '[data-mind-io-text]'), null, '已收起的导入导出正文不渲染');
  await expand('io');
  assert.equal(q(host, '[data-mind-io-text]').value, '{"name":"draft-json"}', '导入导出收起再展开草稿保留');

  // 切走页签再回来：同一 BoardView 会期内按分区记住（纯内存）
  await collapse('mounts');
  await collapse('io');
  tabButton(host, '记忆').click();
  await tick();
  assert.equal(q(host, '[data-mind-settings-root]'), null, '切走设置页即卸载');
  tabButton(host, '设置').click();
  await tick(15);
  assert.equal(toggleOf('mounts').getAttribute('aria-expanded'), 'false', '切回设置沿用本次会期的折叠选择');
  assert.equal(toggleOf('io').getAttribute('aria-expanded'), 'false');
  assert.equal(toggleOf('lead').getAttribute('aria-expanded'), 'true');
  assert.equal(q(host, '[data-mind-rule-keyword]'), null, '折叠分区正文仍不渲染');
  await expand('mounts');
  assert.ok(q(host, '[data-mind-model-rules]'), '展开后分区恢复');
  board.unmount();

  // 新的 BoardView 会期重新默认展开（不写 localStorage/不持久化）
  const fresh = await openSettings({ sessionId: null, boardAction });
  for (const id of ids) {
    assert.equal(q(fresh.host, `[data-mind-collapse-toggle="${id}"]`).getAttribute('aria-expanded'), 'true', '新会期重新默认展开：' + id);
  }
  fresh.unmount();
});

test('设置内嵌套披露统一为 details 组件：默认收起、同向 chevron、summary 可聚焦；岗位经验按钮式披露对齐', async () => {
  const board = await openSettings({ sessionId: null, boardAction: async (sid, input) => {
    if (input.action === 'private_status') return { ok: true, enabled: true, pending: 0, empty: 0, saved: 0, dismissed: 0 };
    if (input.action === 'learning_status') return {
      ok: true, sharing: true,
      reviews: [{ id: 1, intent_id: 'job-a', attempt: 1, seat_id: 'peer', outcome: 'member_lesson', lookup: 'hit' }],
      gaps: [],
      evidence: [{ id: 2, intent_id: 'job-a', attempt: 1, seat_id: 'peer', kind: 'done', text: '验收通过' }],
      history: [{ status: 'done', model: 'm', event_count: 1, lesson_count: 0, linked_count: 0 }],
    };
    return { ok: false, reason: '未预期的动作 ' + input.action };
  } });
  const { host } = board;
  for (const sel of ['[data-mind-member-reviews]', '[data-mind-member-evidence]', '[data-mind-learning-history]']) {
    const el = q(host, sel);
    assert.ok(el, sel);
    assert.equal(el.tagName, 'DETAILS');
    assert.equal(el.getAttribute('data-mind-ui'), 'disclosure');
    assert.equal(el.hasAttribute('open'), false, '二级明细默认收起');
    const summary = q(el, 'summary');
    assert.ok(summary, '原生 summary 保持键盘可展开');
    assert.equal(summary.getAttribute('data-mind-ui'), 'disclosure-summary');
    assert.ok(q(summary, '[data-mind-ui="disclosure-chevron"]'), '统一 chevron');
    assert.ok(q(summary, '[data-mind-ui="disclosure-chevron"] svg'), 'chevron 使用统一图标');
    assert.ok(q(el, '[data-mind-ui="disclosure-body"]'), '二级披露正文容器');
  }
  assert.match(q(host, '[data-mind-member-reviews] summary').textContent, /成员交卷回顾/);
  assert.match(q(host, '[data-mind-member-evidence] summary').textContent, /最近验收与反馈/);
  assert.match(q(host, '[data-mind-learning-history] summary').textContent, /历史批次（只读）/);
  const styleText = q(host, '[data-mind-ui-style]').textContent;
  assert.match(styleText, /summary::-webkit-details-marker\s*\{\s*display:\s*none/, '隐藏浏览器默认 marker');
  assert.match(styleText, /details\[data-mind-ui="disclosure"\]\[open\] > summary \[data-mind-ui="disclosure-chevron"\]/, 'details 展开时 chevron 旋转');
  assert.match(styleText, /\[data-mind-disclosure-toggle\]\[aria-expanded="true"\] \[data-mind-ui="disclosure-chevron"\]/, '按钮式披露展开时同向旋转');
  assert.match(styleText, /\[data-mind-disclosure-toggle\]:focus-visible \[data-mind-ui="disclosure-chevron"\]/, '按钮式披露焦点样式');
  assert.match(styleText, /details\[data-mind-ui="disclosure"\] > summary:focus-visible \[data-mind-ui="disclosure-chevron"\]/, 'details 焦点样式');
  // 分区内错误提示：收起时随正文不渲染，展开后仍保留
  const sharingBox = q(host, '[data-mind-learning-sharing]');
  sharingBox.checked = false;
  sharingBox.dispatchEvent(new board.window.Event('change', { bubbles: true }));
  await tick(12);
  assert.match(q(host, '[data-mind-section="learning"] [role="alert"]').textContent, /未预期的动作 learning_sharing/);
  q(host, '[data-mind-collapse-toggle="learning"]').click();
  await tick();
  assert.equal(q(host, '[data-mind-section="learning"] [role="alert"]'), null, '收起时正文里的错误提示不渲染');
  q(host, '[data-mind-collapse-toggle="learning"]').click();
  await tick();
  assert.match(q(host, '[data-mind-section="learning"] [role="alert"]').textContent, /未预期的动作 learning_sharing/, '展开后错误提示仍在');
  board.unmount();
});

test('设置页（2）：Lead 人设开关/方式/选卡/浓度即改即存 lead_persona_save，失败乐观回滚并提示', async () => {
  const board = await openSettings();
  const { host } = board;

  q(host, '[data-mind-lead-enabled]').click();
  await tick(12);
  let saves = boardActionCalls(board, 'lead_persona_save');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].sessionId, 's1');
  assert.equal(saves[0].input.session_id, 's1');
  assert.equal(saves[0].input.lead_persona.enabled, true);
  assert.equal(q(host, '[data-mind-lead-enabled]').getAttribute('aria-pressed'), 'true');
  assert.match(q(host, '[data-mind-lead-enabled]').textContent, /已开启/);

  await selectOption(board, q(host, '[data-mind-lead-mode]'), 'fixed');
  await tick(12);
  saves = boardActionCalls(board, 'lead_persona_save');
  assert.equal(saves.at(-1).input.lead_persona.mode, 'fixed');
  assert.ok(q(host, '[data-mind-lead-persona]'), 'fixed 方式显示选卡下拉');

  await selectOption(board, q(host, '[data-mind-lead-persona]'), 'gemini-cat');
  await tick(12);
  saves = boardActionCalls(board, 'lead_persona_save');
  assert.equal(saves.at(-1).input.lead_persona.personaId, 'gemini-cat');

  await selectOption(board, q(host, '[data-mind-lead-persona-mode]'), 'light');
  await tick(12);
  saves = boardActionCalls(board, 'lead_persona_save');
  assert.equal(saves.at(-1).input.lead_persona.personaMode, 'light');
  assert.equal(q(host, '[data-mind-lead-persona-mode]').value, 'light');
  assert.equal(board.personaServer.state.leadPersona.personaMode, 'light');

  board.personaServer.beforeCall = (input) => (input.action === 'lead_persona_save' ? { ok: false, reason: '模拟服务端拒绝保存' } : undefined);
  q(host, '[data-mind-lead-enabled]').click();
  await tick(12);
  assert.match(alertText(host), /模拟服务端拒绝保存/);
  assert.equal(q(host, '[data-mind-lead-enabled]').getAttribute('aria-pressed'), 'true', '保存失败乐观状态回滚到开启');
  board.unmount();
});

test('设置页（3）：按推荐模型一键挂载生成去重 model_rules，清空全部自动挂载同时清空规则与席位', async () => {
  const board = await openSettings({ persona: { seatBindings: { 'art-p1': 'gemini-cat' } } });
  const { host } = board;

  q(host, '[data-mind-mount-recommended]').click();
  await tick(12);
  const expectedRules = [
    { keyword: 'deepseek', personaId: 'deepseek-fish' },
    { keyword: 'gemini', personaId: 'gemini-cat' },
    { keyword: 'google', personaId: 'gemini-cat' },
  ];
  const recSave = lastBoardActionCall(board, 'persona_mount_save');
  assert.ok(recSave, '一键挂载发出 persona_mount_save');
  assert.deepEqual(cloneJson(recSave.input.model_rules), expectedRules, '字符串与数组 suggestedMatch 都展开成规则，跳过空推荐');
  assert.deepEqual(board.personaServer.state.modelRules, expectedRules);
  assert.equal(qa(host, '[data-mind-model-rule]').length, 3, '界面同步显示 3 条规则');

  q(host, '[data-mind-mount-clear]').click();
  await tick(12);
  const clearSave = lastBoardActionCall(board, 'persona_mount_save');
  assert.deepEqual(cloneJson(clearSave.input.model_rules), []);
  assert.deepEqual(cloneJson(clearSave.input.seat_bindings), {});
  assert.deepEqual(board.personaServer.state.modelRules, []);
  assert.deepEqual(board.personaServer.state.seatBindings, {});
  assert.equal(qa(host, '[data-mind-model-rule]').length, 0);
  assert.equal(qa(host, '[data-mind-seat-binding]').length, 0);
  assert.match(q(host, '[role="status"]').textContent, /已清空/);
  board.unmount();
});

test('设置页（4）：模型规则本地增改删未保存前不发请求，保存过滤空 keyword 并同步状态', async () => {
  const board = await openSettings();
  const { host } = board;
  const mountSaveCount = () => boardActionCalls(board, 'persona_mount_save').length;

  q(host, '[data-mind-rule-add]').click();
  await tick();
  assert.equal(qa(host, '[data-mind-model-rule]').length, 1, '添加一行本地草稿');
  assert.equal(mountSaveCount(), 0, '添加本地草稿不发请求');

  let rows = qa(host, '[data-mind-model-rule]');
  await setValue(board, q(rows[0], '[data-mind-rule-keyword]'), ' deepseek-chat ');
  await selectOption(board, q(rows[0], '[data-mind-rule-persona]'), 'gemini-cat');
  assert.equal(mountSaveCount(), 0, '编辑 keyword 与选卡不发请求');

  q(host, '[data-mind-rule-add]').click();
  await tick();
  q(host, '[data-mind-rule-add]').click();
  await tick();
  rows = qa(host, '[data-mind-model-rule]');
  assert.equal(rows.length, 3);
  assert.equal(q(rows[1], '[data-mind-rule-persona]').value, 'deepseek-fish', '新行默认选第一张卡');
  await setValue(board, q(rows[1], '[data-mind-rule-keyword]'), 'temp-remove');
  await setValue(board, q(rows[2], '[data-mind-rule-keyword]'), '   ');

  q(rows[1], '[data-mind-rule-remove]').click();
  await tick();
  assert.equal(qa(host, '[data-mind-model-rule]').length, 2, '本地删除行立即生效');
  assert.equal(mountSaveCount(), 0, '本地删除未保存前仍不发请求');

  q(host, '[data-mind-rules-save]').click();
  await tick(12);
  assert.equal(mountSaveCount(), 1, '点保存发出一次 persona_mount_save');
  const save = lastBoardActionCall(board, 'persona_mount_save');
  assert.deepEqual(cloneJson(save.input.model_rules), [{ keyword: 'deepseek-chat', personaId: 'gemini-cat' }], 'keyword trim 后过滤空行');
  assert.match(q(host, '[role="status"]').textContent, /模型规则已保存/);
  assert.deepEqual(board.personaServer.state.modelRules, [{ keyword: 'deepseek-chat', personaId: 'gemini-cat' }]);
  assert.equal(qa(host, '[data-mind-model-rule]').length, 1);
  assert.equal(q(qa(host, '[data-mind-model-rule]')[0], '[data-mind-rule-keyword]').value, 'deepseek-chat');
  board.unmount();
});

test('设置页（5）：席位绑定添加/选席位/选卡本地草稿，保存传 seat_bindings 对象', async () => {
  const board = await openSettings({ persona: { seatBindings: { 'art-p1': 'deepseek-fish' } } });
  const { host } = board;

  assert.equal(qa(host, '[data-mind-seat-binding]').length, 1);
  q(host, '[data-mind-binding-add]').click();
  await tick();
  const rows = qa(host, '[data-mind-seat-binding]');
  assert.equal(rows.length, 2);
  assert.equal(boardActionCalls(board, 'persona_mount_save').length, 0, '本地添加席位绑定不发请求');

  const seatSel = q(rows[1], '[data-mind-binding-seat]');
  const optTexts = qa(seatSel, 'option').map((o) => o.textContent);
  assert.ok(optTexts.includes('dev-p1（repos）'), `席位下拉文本为 seatId（projectId）：${JSON.stringify(optTexts)}`);
  await selectOption(board, seatSel, 'dev-p1');
  await selectOption(board, q(rows[1], '[data-mind-binding-persona]'), 'gemini-cat');
  assert.equal(boardActionCalls(board, 'persona_mount_save').length, 0);

  q(host, '[data-mind-bindings-save]').click();
  await tick(12);
  const saves = boardActionCalls(board, 'persona_mount_save');
  assert.equal(saves.length, 1);
  assert.deepEqual(cloneJson(saves[0].input.seat_bindings), { 'art-p1': 'deepseek-fish', 'dev-p1': 'gemini-cat' });
  assert.match(q(host, '[role="status"]').textContent, /席位绑定已保存/);
  board.unmount();
});

test('设置页（6）：新建卡清洗字段并生成非空 id；二次确认删除；预设不可直接删且可复制为我的卡', async () => {
  const board = await openSettings();
  const { host } = board;

  assert.equal(q(host, '[data-mind-card-delete="deepseek-fish"]'), null, '内置预设卡没有直接删除按钮');
  assert.equal(q(q(host, '[data-mind-persona-card="deepseek-fish"]'), '[data-mind-card-delete]'), null);

  q(host, '[data-mind-new-card]').click();
  await tick();
  assert.ok(q(host, '[data-mind-card-editor]'), '打开内联卡编辑器');
  assert.equal(q(host, '[data-mind-editor-id]').disabled, false, '新建时 id 可编辑或留空');
  assert.equal(qa(q(host, '[data-mind-editor-avatar-kind]'), 'option').length, 12, '几何头像下拉含 12 种 kind');
  assert.match(q(host, '[data-mind-editor-style]').getAttribute('placeholder'), /岗位卡规则与输出格式始终优先/);

  await setValue(board, q(host, '[data-mind-editor-name]'), '  夜莺  ');
  await setValue(board, q(host, '[data-mind-editor-aliases]'), ' 夜莺, 夜之歌手 夜莺 ');
  await setValue(board, q(host, '[data-mind-editor-color]'), '#336699');
  await setValue(board, q(host, '[data-mind-editor-short]'), '  轻声细语，像月光  ');
  await setValue(board, q(host, '[data-mind-editor-style]'), '  温柔但有主见，回答简洁有韵律。  ');
  await selectOption(board, q(host, '[data-mind-editor-avatar-kind]'), 'crescent');

  q(host, '[data-mind-editor-save]').click();
  await tick(12);
  const cardSaves = boardActionCalls(board, 'persona_card_save');
  assert.equal(cardSaves.length, 1);
  const sentCard = cloneJson(cardSaves[0].input.card);
  assert.ok(typeof sentCard.id === 'string' && sentCard.id.length > 0, '自动生成非空 id');
  assert.deepEqual(Object.keys(sentCard).sort(), ['aliases', 'avatarKind', 'color', 'id', 'name', 'shortStyle', 'stylePrompt'], 'card 字段严格为契约七项');
  assert.equal(sentCard.name, '夜莺');
  assert.deepEqual(sentCard.aliases, ['夜莺', '夜之歌手']);
  assert.equal(sentCard.color, '#336699');
  assert.equal(sentCard.avatarKind, 'crescent');
  assert.equal(sentCard.shortStyle, '轻声细语，像月光');
  assert.equal(sentCard.stylePrompt, '温柔但有主见，回答简洁有韵律。');

  const newId = sentCard.id;
  assert.equal(q(host, '[data-mind-card-editor]'), null, '保存成功后编辑器收起');
  const newCardEl = q(host, `[data-mind-persona-card="${newId}"]`);
  assert.ok(newCardEl, '新卡出现在卡库');
  assert.match(newCardEl.textContent, /我的卡/);
  assert.match(newCardEl.textContent, /夜莺/);

  // 编辑已有自建卡并在编辑器里选头像 → 保存卡 + card_avatar_save
  q(host, `[data-mind-card-edit="${newId}"]`).click();
  await tick();
  assert.equal(q(host, '[data-mind-editor-id]').value, newId);
  assert.equal(q(host, '[data-mind-editor-id]').disabled, true, '编辑已有卡时 id 只读');
  q(host, '[data-mind-editor-pick-avatar]').click();
  await tick();
  assert.ok(q(host, '[data-mind-avatar-picker]'), '编辑器内可打开头像库');
  q(host, '[data-mind-avatar-option="preset-star"]').click();
  await tick(12);
  assert.equal(boardActionCalls(board, 'card_avatar_save').length, 0, '编辑器草稿选头像在保存卡片时一并提交');
  q(host, '[data-mind-editor-save]').click();
  await tick(12);
  const avatarSaves = boardActionCalls(board, 'card_avatar_save');
  assert.equal(avatarSaves.length, 1);
  assert.equal(avatarSaves[0].input.persona_id, newId);
  assert.equal(avatarSaves[0].input.avatar_id, 'preset-star');
  assert.equal(boardActionCalls(board, 'persona_card_save').length, 2);

  // 二次确认删除：先取消，再确认
  q(host, `[data-mind-card-delete="${newId}"]`).click();
  await tick();
  assert.equal(boardActionCalls(board, 'persona_card_delete').length, 0, '点删除先弹确认不发请求');
  assert.ok(q(host, `[data-mind-card-delete-confirm="${newId}"]`));
  q(host, `[data-mind-card-delete-cancel="${newId}"]`).click();
  await tick();
  assert.equal(q(host, `[data-mind-card-delete-confirm="${newId}"]`), null, '取消关闭确认框');

  q(host, `[data-mind-card-delete="${newId}"]`).click();
  await tick();
  q(host, `[data-mind-card-delete-confirm="${newId}"]`).click();
  await tick(12);
  const delCalls = boardActionCalls(board, 'persona_card_delete');
  assert.equal(delCalls.length, 1);
  assert.equal(delCalls[0].input.persona_id, newId);
  assert.equal(q(host, `[data-mind-persona-card="${newId}"]`), null, '确认后卡片从列表移除');
  assert.equal(board.personaServer.state.userCards.length, 0);

  // 复制内置预设为我的卡：新 id、进入 userCards、自动打开编辑器
  q(host, '[data-mind-card-clone="deepseek-fish"]').click();
  await tick(12);
  const cloneSave = boardActionCalls(board, 'persona_card_save').at(-1);
  const clonedId = cloneSave.input.card.id;
  assert.ok(clonedId && clonedId !== 'deepseek-fish', '复制生成不同于预设 id 的新 id');
  assert.ok(board.personaServer.state.userCards.some((c) => c.id === clonedId), '副本进入 userCards');
  assert.ok(q(host, `[data-mind-persona-card="${clonedId}"]`));
  assert.ok(q(host, '[data-mind-card-editor]'), '复制后自动打开编辑器');
  assert.equal(q(host, '[data-mind-editor-id]').value, clonedId);
  board.unmount();
});

test('设置页（7）：卡头像库选择与清除发 card_avatar_save 并重拉配置；我的头像与删除自建头像同步生效', async () => {
  const customAv = { id: 'av-mine-old', label: '我的旧头像', group: 'custom', author: '我', license: '自有', sourceUrl: '', custom: true, url: '/mind-avatar/av-mine-old' };
  const defaultAvs = [
    { id: 'preset-fish', label: '小鱼头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-fish' },
    { id: 'preset-cat', label: '小猫头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-cat' },
    { id: 'preset-star', label: '星芒头像', group: 'builtin', author: 'mind', license: 'CC0', sourceUrl: '', custom: false, url: '/mind-avatar/preset-star' },
    customAv,
  ];
  const board = await openSettings({ persona: { avatars: defaultAvs } });
  const { host } = board;

  const fishCard = () => q(host, '[data-mind-persona-card="deepseek-fish"]');
  assert.equal(q(fishCard(), 'img[data-mind-avatar-img]').getAttribute('src'), '/mind-avatar/preset-fish');

  q(host, '[data-mind-card-pick-avatar="deepseek-fish"]').click();
  await tick();
  assert.ok(q(host, '[data-mind-avatar-picker]'), '点换头像展开头像库选择面板');
  assert.equal(qa(host, '[data-mind-avatar-option]').length, 4);
  assert.equal(q(host, '[data-mind-avatar-delete="preset-fish"]'), null, '非 custom 预设头像不显示删除按钮');

  const getCountBefore = boardActionCalls(board, 'persona_config_get').length;
  q(host, '[data-mind-avatar-option="preset-star"]').click();
  await tick(12);
  let avSaves = boardActionCalls(board, 'card_avatar_save');
  assert.equal(avSaves.length, 1);
  assert.equal(avSaves[0].input.persona_id, 'deepseek-fish');
  assert.equal(avSaves[0].input.avatar_id, 'preset-star');
  assert.equal(avSaves[0].input.session_id, 's1');
  assert.equal(avSaves[0].sessionId, 's1');
  assert.ok(boardActionCalls(board, 'persona_config_get').length > getCountBefore, '换完头像立即重拉 persona_config_get');
  assert.equal(q(fishCard(), 'img[data-mind-avatar-img]').getAttribute('src'), '/mind-avatar/preset-star');

  q(host, '[data-mind-avatar-clear]').click();
  await tick(12);
  avSaves = boardActionCalls(board, 'card_avatar_save');
  assert.equal(avSaves.at(-1).input.avatar_id, null);
  assert.equal(avSaves.at(-1).input.persona_id, 'deepseek-fish');
  assert.equal(q(fishCard(), 'img[data-mind-avatar-img]'), null, '清除图片头像回退几何 SVG');

  // 删除自建头像
  q(host, '[data-mind-avatar-delete="av-mine-old"]').click();
  await tick(12);
  const delAv = boardActionCalls(board, 'avatar_delete');
  assert.equal(delAv.length, 1);
  assert.equal(delAv[0].input.avatar_id, 'av-mine-old');
  assert.equal(q(host, '[data-mind-avatar-option="av-mine-old"]'), null, '删除后头像库移除该选项');

  q(host, '[data-mind-avatar-picker-close]').click();
  await tick();
  assert.equal(q(host, '[data-mind-avatar-picker]'), null, '关闭头像库');

  // 我的头像：选择 + 清除
  q(host, '[data-mind-my-avatar-pick]').click();
  await tick();
  assert.ok(q(host, '[data-mind-set-lead] [data-mind-avatar-picker]'), '我的头像选择面板在 Lead 分区内展开');
  q(host, '[data-mind-avatar-option="preset-cat"]').click();
  await tick(12);
  const uAvSaves = boardActionCalls(board, 'user_avatar_save');
  assert.equal(uAvSaves.at(-1).input.avatar_id, 'preset-cat');
  assert.equal(board.personaServer.state.userAvatarId, 'preset-cat');
  assert.ok(q(host, '[data-mind-set-lead] img[data-mind-avatar-img="/mind-avatar/preset-cat"]'), '我的头像预览更新');

  q(host, '[data-mind-my-avatar-clear]').click();
  await tick(12);
  assert.equal(boardActionCalls(board, 'user_avatar_save').at(-1).input.avatar_id, null);
  assert.equal(board.personaServer.state.userAvatarId, null);
  board.unmount();
});

test('设置页（8）：注入 processAvatarFile 走 avatar_upload 并刷新头像库；无 canvas 环境显示可读错误不崩溃', async () => {
  let processedFileName = '';
  const board = await openSettings({
    processAvatarFile: async (file) => {
      processedFileName = file.name;
      return { data_base64: 'UERG', mime: 'image/webp' };
    },
  });
  const { host } = board;

  q(host, '[data-mind-card-pick-avatar="gemini-cat"]').click();
  await tick();
  const uploadInput = q(host, '[data-mind-avatar-upload-input]');
  assert.ok(uploadInput);
  assert.equal(uploadInput.getAttribute('accept'), 'image/png,image/jpeg,image/webp');

  await dispatchFileChange(board, uploadInput, { name: 'my-face.png', type: 'image/png' });
  assert.equal(processedFileName, 'my-face.png', '文件对象交给 processAvatarFile');
  const uploads = boardActionCalls(board, 'avatar_upload');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].input.data_base64, 'UERG');
  assert.equal(uploads[0].input.mime, 'image/webp');
  assert.equal(uploads[0].input.label, 'my-face');
  assert.equal(uploads[0].input.session_id, 's1');

  const newAv = board.personaServer.state.avatars.find((a) => a.custom);
  assert.ok(newAv, '服务端头像库新增 custom 头像');
  assert.ok(q(host, `[data-mind-avatar-option="${newAv.id}"]`), '头像库面板刷出新头像选项');
  assert.ok(q(q(host, `[data-mind-avatar-option="${newAv.id}"]`), `img[src="${newAv.url}"]`), '新头像 option 内渲染同源 img');
  assert.equal(board.personaServer.state.cardAvatarOverrides['gemini-cat'], newAv.id, '在卡头像库上传后自动应用到该卡');
  assert.ok(q(q(host, '[data-mind-persona-card="gemini-cat"]'), `img[data-mind-avatar-img="${newAv.url}"]`));

  // 我的头像行的上传 input 同样走统一上传流程
  const myUpload = q(host, '[data-mind-my-avatar-upload]');
  await dispatchFileChange(board, myUpload, { name: 'me.webp', type: 'image/webp' });
  assert.equal(boardActionCalls(board, 'avatar_upload').length, 2, '我的头像上传 input 也发 avatar_upload');
  assert.ok(board.personaServer.state.userAvatarId, '我的头像上传后设置为当前用户头像');
  board.unmount();

  // 未注入 processAvatarFile 且 VM 沙箱无 FileReader/Image：显示可读错误且不崩溃
  const bare = await openSettings();
  assert.equal(typeof bare.main[1].__SettingsTab.__processAvatarFile, 'function');
  q(bare.host, '[data-mind-card-pick-avatar="deepseek-fish"]').click();
  await tick();
  await dispatchFileChange(bare, q(bare.host, '[data-mind-avatar-upload-input]'), { name: 'a.png', type: 'image/png' });
  assert.match(alertText(bare.host), /当前环境不支持本地上传头像/);
  assert.equal(boardActionCalls(bare, 'avatar_upload').length, 0, '环境不支持时不发 avatar_upload');
  assert.ok(q(bare.host, '[data-mind-set-cards]'), '报错后设置页其余分区正常渲染');
  bare.unmount();
});

test('头像（9）：PersonAvatar src 渲染圆形 img 否则 SVG；群聊四类头像显示与用户右侧头像不破坏布局，成员卡跳设置', async () => {
  const board = await openDiscussion({
    room: {
      items: [
        seatItem(1, '带头像发言', { avatarUrl: '/mind-avatar/seat-av-1' }),
        userItem(2, '我的带头像消息', { avatarUrl: '/mind-avatar/me-av-1' }),
        userItem(3, '无头像普通消息'),
        { key: 'p-1', kind: 'pending', batchId: 'b1', seatId: 'dev-p1', authorName: '猫猫', color: '#B56576', avatarKind: 'cat', avatarUrl: '/mind-avatar/pending-cat', startedAt: Date.now(), phaseText: '思考中…' },
      ],
      members: makeMembers().map((m, i) => (i === 0 ? { ...m, avatarUrl: '/mind-avatar/member-fish' } : m)),
    },
  });
  const { host } = board;

  // 直接单测纯展示 PersonAvatar
  const PA = board.main[1].__PersonAvatar;
  assert.equal(PA.__plain, true, 'PersonAvatar 保持纯展示 __plain');
  const directImg = mountStandaloneComponent(PA, { kind: 'fish', color: '#3D7AAD', size: 40, src: '/mind-avatar/direct-1' });
  const imgEl = q(directImg.host, 'img');
  assert.ok(imgEl);
  assert.equal(imgEl.getAttribute('data-mind-avatar-img'), '/mind-avatar/direct-1');
  assert.equal(imgEl.getAttribute('src'), '/mind-avatar/direct-1');
  assert.match(imgEl.getAttribute('style'), /border-radius:50%/);
  assert.match(imgEl.getAttribute('style'), /object-fit:cover/);
  assert.match(imgEl.getAttribute('style'), /border:2px solid #3D7AAD/);
  assert.equal(q(directImg.host, 'svg'), null);
  directImg.unmount();

  const directSvg = mountStandaloneComponent(PA, { kind: 'fox', color: '#3D7AAD', size: 34 });
  assert.ok(q(directSvg.host, 'svg'), '不传 src 渲染几何 svg');
  assert.equal(q(directSvg.host, 'img'), null);
  directSvg.unmount();

  assert.equal(q(q(host, '[data-seq="1"]'), 'img[data-mind-avatar-img="/mind-avatar/seat-av-1"]')?.getAttribute('src'), '/mind-avatar/seat-av-1');
  assert.ok(q(q(host, '[data-mind-pending="dev-p1"]'), 'img[data-mind-avatar-img="/mind-avatar/pending-cat"]'), 'PendingBubble 使用 item.avatarUrl');
  assert.ok(q(q(host, '[data-mind-room-member="art-p1"]'), 'img[data-mind-avatar-img="/mind-avatar/member-fish"]'), '成员胶囊使用 m.avatarUrl');

  const u2 = q(host, '[data-seq="2"]');
  assert.match(u2.getAttribute('style'), /justify-content:flex-end/);
  const ub2 = q(u2, '[data-mind-bubble="user"]');
  assert.match(ub2.getAttribute('style'), /max-width:78%/);
  assert.match(ub2.textContent, /你/);
  const u2Img = q(u2, 'img[data-mind-avatar-img="/mind-avatar/me-av-1"]');
  assert.ok(u2Img, 'user item 带 avatarUrl 时右侧显示用户头像');
  const lastEl = u2.childNodes[u2.childNodes.length - 1];
  assert.ok(lastEl && (lastEl === u2Img || lastEl.contains?.(u2Img)), '用户头像在气泡右侧（li 末尾）');

  const u3 = q(host, '[data-seq="3"]');
  assert.equal(qa(u3, 'img').length, 0, 'avatarUrl 为空时用户气泡不额外加头像列');
  assert.match(u3.getAttribute('style'), /justify-content:flex-end/);
  assert.match(q(u3, '[data-mind-bubble="user"]').getAttribute('style'), /max-width:78%/);

  // 成员设置卡头像与跳设置按钮
  q(host, '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.ok(q(q(host, '[data-mind-member-card="art-p1"]'), 'img[data-mind-avatar-img="/mind-avatar/member-fish"]'));
  const goBtn = q(host, '[data-mind-go-persona-settings]');
  assert.ok(goBtn, '传 onOpenSettings 时成员卡显示跳转按钮');
  goBtn.click();
  await tick(12);
  assert.ok(q(host, '[data-mind-set-lead]'), '点击跳转到看板设置页签');
  assert.equal(q(host, '[data-mind-discussion-room]'), null, '离开群聊页卸载房间');
  assert.equal(board.timers.countInterval(3000), 0, '离开群聊页清理 3000ms 轮询');
  assert.equal(board.timers.countInterval(1000), 0, 'PendingBubble 计时器随房间卸载清理');

  q(host, '[data-mind-settings-go-room]').click();
  await tick(12);
  assert.ok(q(host, '[data-mind-discussion-room]'), '设置页可返回群聊');
  board.unmount();
});

test('人设导入导出（附加）：导出剥离 avatarUrl 且含挂载配置；复制 JSON；导入支持数组并回显数量', async () => {
  const written = [];
  const board = await openSettings({
    navigator: { clipboard: { writeText: async (t) => { written.push(String(t)); } } },
    persona: {
      userCards: [{ id: 'u-seed', name: '种子卡', aliases: ['种子'], color: '#445566', avatarKind: 'star', avatarId: null, shortStyle: '短句', stylePrompt: '完整风格', avatarUrl: '/mind-avatar/seed' }],
      modelRules: [{ keyword: 'deepseek', personaId: 'u-seed' }],
      seatBindings: { 'art-p1': 'u-seed' },
      leadPersona: { enabled: true, mode: 'fixed', personaId: 'u-seed', personaMode: 'light' },
      cardAvatarOverrides: { 'u-seed': 'preset-star' },
    },
  });
  const { host } = board;

  assert.ok(q(host, '[data-mind-io-text]'), '导入导出默认展开');
  const ta = q(host, '[data-mind-io-text]');
  assert.ok(ta);

  q(host, '[data-mind-io-export]').click();
  await tick();
  const exported = JSON.parse(ta.value);
  assert.equal(exported.version, 1);
  assert.equal(exported.personas.length, 1);
  assert.equal('avatarUrl' in exported.personas[0], false, '导出我的卡不含 avatarUrl 字段');
  assert.equal(exported.personas[0].id, 'u-seed');
  assert.deepEqual(exported.modelRules, [{ keyword: 'deepseek', personaId: 'u-seed' }]);
  assert.deepEqual(exported.seatBindings, { 'art-p1': 'u-seed' });
  assert.equal(exported.leadPersona.personaId, 'u-seed');
  assert.deepEqual(exported.cardAvatarOverrides, { 'u-seed': 'preset-star' });

  q(host, '[data-mind-io-copy]').click();
  await tick();
  assert.equal(written.at(-1), ta.value, '复制文本按钮写剪贴板');

  const importText = JSON.stringify({ personas: [{ name: '导入猫', aliases: ['新猫'], color: '#222222', avatarKind: 'cat', shortStyle: '短', stylePrompt: '长正文' }] });
  await setValue(board, ta, importText);
  q(host, '[data-mind-io-import]').click();
  await tick(12);
  const imports = boardActionCalls(board, 'persona_import');
  assert.equal(imports.length, 1);
  assert.equal(imports[0].input.json_text, importText);
  assert.equal(imports[0].input.session_id, 's1');
  assert.match(q(host, '[role="status"]').textContent, /已导入 1 张/);
  assert.equal(board.personaServer.state.userCards.length, 2);
  assert.match(host.textContent, /导入猫/);
  board.unmount();
});

function setupLeadBadgeEnv(opts = {}) {
  const { window, document } = parseHTML('<!doctype html><html><body><div id="host"></div></body></html>');
  const mini = makeMiniReact(document);
  const timers = makeTimers();
  const personaServer = createPersonaSettingsServer(opts.persona ?? {});
  const fetchCalls = [];
  let definition;
  window.__ModuleLoader__ = { load(v) { definition = v; } };
  window.AbortController = AbortController;
  runInNewContext(CLIENT, {
    window, document, AbortController, queueMicrotask, console, crypto: globalThis.crypto,
    navigator: opts.navigator,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    fetch: async (url, init) => {
      fetchCalls.push({ url: String(url), init });
      const body = init?.body ? JSON.parse(init.body) : {};
      const r = (await personaServer.call(body.session_id, body)) ?? { ok: false, reason: '未知动作' };
      return { ok: true, status: 200, json: async () => cloneJson(r) };
    },
  });
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react');
    return mini.React;
  });
  const injectedSlots = [];
  const injectDisposers = [];
  const registered = [];
  const ctx = {
    get: () => undefined,
    effect: (fn) => fn(),
    slots: {
      inject(name, register) {
        injectedSlots.push(name);
        const dispose = register();
        injectDisposers.push(dispose);
        return dispose;
      },
      register(def, component) {
        const entry = [def, component];
        registered.push(entry);
        return () => {
          const i = registered.indexOf(entry);
          if (i >= 0) registered.splice(i, 1);
        };
      },
    },
  };
  plugin.apply(ctx);
  const main = registered.find(([d]) => d.name === 'main');
  const host = document.getElementById('host');
  return {
    window, document, mini, timers, personaServer, fetchCalls, injectedSlots, injectDisposers, registered, main, host,
    mountBadge(props) {
      const Comp = main[1].__LeadPersonaBadge;
      const handle = mini.mountRoot(Comp, props, host);
      return { handle, unmount: () => handle.unmount() };
    },
  };
}

test('LeadPersonaBadge（10）：插槽注册、默认 off/开启变 on、浮层懒加载缓存、Esc/×关闭与 10s 轮询清理及 fetch 兜底', async () => {
  const env = setupLeadBadgeEnv();
  assert.deepEqual(env.injectedSlots, ['sidebar.panellist', 'conversation.session.header.actions'], 'plugin.apply 注入侧栏与会话头部两处插槽');
  assert.ok(env.registered.some(([d]) => d.name === 'sidebar.panellist'));
  const badgeReg = env.registered.find(([d]) => d.name === 'conversation.session.header.actions');
  assert.ok(badgeReg, '注册 conversation.session.header.actions 条目');
  assert.equal(badgeReg[0].id, 'mind-lead-persona');
  assert.equal(badgeReg[0].order, 50);
  const LeadComp = env.main[1].__LeadPersonaBadge;
  assert.equal(typeof LeadComp, 'function');
  assert.equal(badgeReg[1], LeadComp, '插槽登记的正是暴露给测试的 LeadPersonaBadge');
  assert.notEqual(LeadComp.__plain, true, 'LeadPersonaBadge 使用真实 hooks，不标 __plain');

  // 统计 document keydown 监听增删，验证浮层关闭/卸载清理完整
  const doc = env.document;
  const origAdd = doc.addEventListener.bind(doc);
  const origRemove = doc.removeEventListener.bind(doc);
  let keydownAdds = 0;
  let keydownRemoves = 0;
  doc.addEventListener = (type, fn, opts) => { if (type === 'keydown') keydownAdds += 1; return origAdd(type, fn, opts); };
  doc.removeEventListener = (type, fn, opts) => { if (type === 'keydown') keydownRemoves += 1; return origRemove(type, fn, opts); };

  const badgeCalls = [];
  const mockRun = async (sessionId, input) => {
    badgeCalls.push({ sessionId, input: cloneJson(input) });
    return env.personaServer.call(sessionId, input);
  };

  const { host } = env;
  const mounted = env.mountBadge({ sessionId: 's-lead-1', runBoardAction: mockRun });
  await tick(12);

  const offBtn = q(host, '[data-mind-lead-badge="off"]');
  assert.ok(offBtn, '默认未开启渲染 data-mind-lead-badge="off"');
  assert.equal(offBtn.getAttribute('title'), 'Lead 人设未开启（点击开启/设置）');
  assert.match(offBtn.getAttribute('style'), /width:30/);
  assert.equal(badgeCalls.filter((c) => c.input.action === 'lead_persona_badge').length, 1, '挂载时拉一次 lead_persona_badge');
  assert.equal(badgeCalls[0].input.session_id, 's-lead-1');
  assert.equal(env.timers.countInterval(10000), 1, '挂载 10 秒轮询定时器');
  assert.equal(badgeCalls.filter((c) => c.input.action === 'persona_config_get').length, 0, '未打开浮层前不拉全量 persona_config_get');

  offBtn.click();
  await tick(12);
  assert.ok(q(host, '[data-mind-lead-popover]'), '点击徽章打开浮层');
  assert.equal(keydownAdds, 1, '浮层打开注册 Escape 监听');
  assert.equal(badgeCalls.filter((c) => c.input.action === 'persona_config_get').length, 1, '第一次点开浮层拉一次选卡配置');
  assert.match(q(host, '[data-mind-lead-popover]').textContent, /在 心智空间 → 设置 里配置模型\/席位绑定与头像/);

  q(host, '[data-mind-lead-popover-enabled]').click();
  await tick(12);
  const leadSaves = badgeCalls.filter((c) => c.input.action === 'lead_persona_save');
  assert.equal(leadSaves.length, 1);
  assert.equal(leadSaves[0].input.lead_persona.enabled, true);
  const onBtn = q(host, '[data-mind-lead-badge="on"]');
  assert.ok(onBtn, '开启后徽章变为 data-mind-lead-badge="on"');
  assert.match(onBtn.textContent, /大肥鱼/, '开启后显示人设名标签');
  const onImg = q(onBtn, 'img');
  assert.ok(onImg, '开启时渲染圆形头像 img');
  assert.match(onImg.getAttribute('style'), /border-radius:50%/);
  assert.match(onImg.getAttribute('style'), /border:1\.5px solid/);

  await selectOption({ window: env.window }, q(host, '[data-mind-lead-popover-mode]'), 'fixed');
  await tick(12);
  assert.equal(badgeCalls.filter((c) => c.input.action === 'lead_persona_save').at(-1).input.lead_persona.mode, 'fixed');
  const personaSel = q(host, '[data-mind-lead-popover-persona]');
  assert.ok(personaSel, 'fixed 方式出现选卡下拉');
  await selectOption({ window: env.window }, personaSel, 'gemini-cat');
  await tick(12);
  assert.match(q(host, '[data-mind-lead-badge="on"]').textContent, /猫猫/, '选卡保存后徽章名字立即刷新');
  assert.equal(badgeCalls.filter((c) => c.input.action === 'persona_config_get').length, 1, '选卡过程不重复拉全量配置');

  // 浓度 light
  await selectOption({ window: env.window }, q(host, '[data-mind-lead-popover-persona-mode]'), 'light');
  await tick(12);
  assert.equal(badgeCalls.filter((c) => c.input.action === 'lead_persona_save').at(-1).input.lead_persona.personaMode, 'light');

  // 点「×」关闭 → 监听清理；再打开拉 Esc → 不重复拉 persona_config_get
  q(host, '[data-mind-lead-popover-close]').click();
  await tick();
  assert.equal(q(host, '[data-mind-lead-popover]'), null, '点 × 关闭浮层');
  assert.equal(keydownRemoves, 1, '关闭浮层移除 Escape 监听');

  q(host, '[data-mind-lead-badge="on"]').click();
  await tick();
  assert.ok(q(host, '[data-mind-lead-popover]'), '再次点开浮层');
  assert.equal(keydownAdds, 2);
  assert.equal(badgeCalls.filter((c) => c.input.action === 'persona_config_get').length, 1, '再次打开复用缓存选卡配置');
  const esc = new env.window.Event('keydown', { bubbles: true, cancelable: true });
  esc.key = 'Escape';
  doc.dispatchEvent(esc);
  await tick();
  assert.equal(q(host, '[data-mind-lead-popover]'), null, '按 Escape 关闭浮层');
  assert.equal(keydownRemoves, 2, 'Esc 关闭同样清理监听');

  // 10 秒轮询：隐藏时跳过，可见时拉取
  const pollCount = () => badgeCalls.filter((c) => c.input.action === 'lead_persona_badge').length;
  const beforeHidden = pollCount();
  doc.visibilityState = 'hidden';
  env.timers.fireInterval(10000);
  await tick(12);
  assert.equal(pollCount(), beforeHidden, 'visibilityState=hidden 时跳过轮询');
  doc.visibilityState = 'visible';
  env.timers.fireInterval(10000);
  await tick(12);
  assert.equal(pollCount(), beforeHidden + 1, '页面可见时 10 秒轮询拉取一次');

  mounted.unmount();
  assert.equal(env.timers.countInterval(10000), 0, '卸载后 10000ms interval 清零');
  assert.equal(env.timers.intervals.size, 0, '卸载后无任何残留 interval');
  for (const dispose of env.injectDisposers) if (typeof dispose === 'function') dispose();

  // 不传 runBoardAction 时兜底 fetch('/mind-board/action', POST)
  const env2 = setupLeadBadgeEnv();
  const m2 = env2.mountBadge({ sessionId: 's-http' });
  await tick(12);
  assert.ok(env2.fetchCalls.length >= 1, '缺 runBoardAction 时走 fetch 兜底');
  const req = env2.fetchCalls[0];
  assert.equal(req.url, '/mind-board/action');
  assert.equal(req.init.method, 'POST');
  const body = JSON.parse(req.init.body);
  assert.equal(body.action, 'lead_persona_badge');
  assert.equal(body.session_id, 's-http');
  assert.ok(q(env2.host, '[data-mind-lead-badge]'), 'fetch 兜底也能渲染徽章');
  m2.unmount();
  assert.equal(env2.timers.countInterval(10000), 0);
});


test('QQ 风群聊布局：右侧群成员栏带搜索过滤与折叠开关，成员卡「@ 提到 TA」与工具栏「插入代码块」可用', async () => {
  const board = await openDiscussion({ room: { items: [] } });
  const room = roomRoot(board.host);

  const rail = q(room, '[data-mind-room-member-rail]');
  assert.ok(rail, '默认展开右侧群成员栏');
  assert.equal(rail.getAttribute('id'), 'mind-room-member-rail');
  assert.match(rail.textContent, /群成员（3）/);
  assert.equal(qa(rail, '[data-mind-room-member]').length, 3, '右侧栏列出全部 3 名成员');
  const membersToggle = q(room, '[data-mind-room-members-toggle]');
  assert.equal(membersToggle.getAttribute('data-mind-disclosure-toggle'), 'true');
  assert.equal(membersToggle.getAttribute('aria-expanded'), 'true');
  assert.equal(membersToggle.getAttribute('aria-controls'), 'mind-room-member-rail');
  assert.equal(membersToggle.getAttribute('aria-label'), '收起群成员栏');
  assert.equal(membersToggle.getAttribute('aria-pressed'), null, '披露态使用 aria-expanded 而非 aria-pressed');
  assert.ok(q(membersToggle, '[data-mind-ui="disclosure-chevron"]'));
  assert.equal(q(room, '#mind-room-member-rail').tagName, 'ASIDE');

  // 成员搜索框过滤
  const filterInput = q(rail, '[data-mind-member-filter]');
  await setValue(board, filterInput, '猫猫');
  assert.deepEqual(qa(q(room, '[data-mind-room-member-rail]'), '[data-mind-room-member]').map((b) => b.getAttribute('data-mind-room-member')), ['dev-p1'], '搜索只留匹配成员');
  await setValue(board, q(room, '[data-mind-member-filter]'), '');
  assert.equal(qa(q(room, '[data-mind-room-member-rail]'), '[data-mind-room-member]').length, 3, '清空搜索恢复全部成员');

  // 点击右侧成员行在左列展开成员设置卡，并可用「@ 提到 TA」
  q(q(room, '[data-mind-room-member-rail]'), '[data-mind-room-member="art-p1"]').click();
  await tick();
  assert.ok(q(room, '[data-mind-member-card="art-p1"]'), '成员卡仍正常打开');
  q(room, '[data-mind-card-mention="art-p1"]').click();
  await tick();
  assert.equal(q(room, '[data-mind-discussion-input]').value, '@大肥鱼 ', '点「@ 提到 TA」在草稿插入 @昵称');

  // 工具栏插入代码块模板
  q(room, '[data-mind-insert-code]').click();
  await tick();
  assert.match(q(room, '[data-mind-discussion-input]').value, /```/);

  // 折叠与重新展开右侧成员栏
  q(room, '[data-mind-room-members-toggle]').click();
  await tick();
  assert.equal(q(room, '[data-mind-room-member-rail]'), null, '点击成员数按钮收起右侧栏');
  assert.equal(q(room, '[data-mind-room-members-toggle]').getAttribute('aria-expanded'), 'false');
  assert.equal(q(room, '[data-mind-room-members-toggle]').getAttribute('aria-label'), '展开群成员栏');
  assert.equal(q(room, '#mind-room-member-rail').hasAttribute('hidden'), true, '收起时 aria-controls 目标为隐藏空壳');
  q(room, '[data-mind-room-members-toggle]').click();
  await tick();
  assert.ok(q(room, '[data-mind-room-member-rail]'), '再次点击展开右侧栏');

  board.unmount();
});
