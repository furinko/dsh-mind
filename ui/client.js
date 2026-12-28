/**
 * 心智空间 · 浏览器半（`dsh.client` 入口，见 package.json 的 `./client` 导出）。
 *
 * 格式照宿主的客户端模块加载器：
 *   window.__ModuleLoader__.load({ id: '<包名>', factory(require) { return { inject, apply } } })
 * React 由宿主提供（`require('react')`），**不自己引**——引了就是第二份 React。
 *
 * 落点先取最稳的一个：**侧栏面板**（`sidebar.panellist` + `main`）。
 * 主区页面叫 `main` 是官方文档明确点的名字；侧栏那一行是入口，两处 key 必须相同，
 * 否则「点了没反应」。
 *
 * 数据：`fetch('/mind-board/snapshot')` —— mind 的宿主半自己注册的一条只读路由
 * （`src/board.js`）。**不碰 `/api`**：那条通道被 `dsh-api-*` 那一批官方插件占着，
 * 一个通道只容一个拦截器，新插件挤不进去（2026-12-01 真机撞过的墙）。
 *
 * 写操作与受保护读取（讨论读写、看板验收、档案/技能/记忆正文）都走宿主认证 POST `/mind-board/action`；
 * 不经 `remote.commands.execute`（每次调用都会写 `command/run`+`command/done` 会话日志），不在无鉴权快照路由上加写或正文。
 *
 * 约束（来自宿主文档 practices.md「UI」一节）：
 * - 不 require 任何 `@deepseek-ai/dsh-client-ui-*` 包（会随版本变，且坏一个就空白整格）；
 * - 不写 document.body、不建 iframe；
 * - 颜色只用 `--dsw-alias-*` / `--dsw-*` 主题变量，深浅色跟随宿主。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mind',
  factory(require) {
    const React = require('react');
    const rawH = React.createElement;
    /**
     * 宿主 React 的 createElement 透传；本文件里的纯展示组件（无 hooks）标了 __plain，
     * 直接按函数调用展开。这样既兼容宿主，也兼容测试里只展开无状态函数的极简渲染器。
     */
    const h = (type, props, ...children) => {
      if (typeof type === 'function' && type.__plain) {
        const child = children.length === 0 ? undefined : children.length === 1 ? children[0] : children;
        return type({ ...(props ?? {}), children: child });
      }
      return rawH(type, props, ...children);
    };

    /** 侧栏与主面板共用的 key。 */
    const KEY = 'mind-board';
    /** 只读路由。 */
    const SNAPSHOT_PATH = '/mind-board/snapshot';
    /** 认证动作路由（POST，宿主 auth:'required'，不写会话日志）。 */
    const BOARD_ACTION_PATH = '/mind-board/action';
    /** 打开后多久刷新一次。 */
    const POLL_MS = 30_000;
    // 群聊页直接走认证 /mind-board/action，不自动跑 slash 命令（避免写 command/run+done 会话日志）。
    let requestCounter = 0;
    const newClientId = () => globalThis.crypto?.randomUUID?.() ?? `mind-${Date.now()}-${++requestCounter}`;

    const DISCUSSION_STRINGS = {
      zh: {
        'discussion.tab': '群聊', 'discussion.project': '项目',
        'discussion.placeholder': '说点什么…（输入 @ 可点名成员）',
        'discussion.send': '发送', 'discussion.sending': '发送中…',
        'discussion.loading': '打开中…',
        'discussion.noSession': '先打开一个聊天窗口再进房间。',
        'discussion.noProject': '暂时没有可进的项目。',
        'discussion.readOnly': '项目已结束，这里只读翻看。',
        'discussion.snapshot': '席位状态取自最近一次核验，实际派单时按所在会话复查。',
        'discussion.ownerAbsent': '负责人 {owner} 在本项目无活跃席位。请先用 org open 恢复席位。',
        'discussion.ownerPending': '负责人 {owner} 的技能待复验{detail}。',
        'discussion.ownerUnverified': '负责人 {owner} 尚未校验{detail}。',
        'discussion.ownerBlocked': '负责人 {owner} 不可用{detail}。请检查岗位卡或技能调用权限。',
        'discussion.recheck': '暂停派单。请在对应根会话执行 org reindex，再点看板顶部「刷新」。',
        'discussion.reopenFailed': '未能重开 {id}：{reason}',
        'discussion.reopenNoRoot': '请打开对应的在线根会话，执行 org reindex，再点看板顶部「刷新」后重试。',
        'discussion.refresh': '刷新',
      },
      en: {
        'discussion.tab': 'Chat', 'discussion.project': 'Project',
        'discussion.placeholder': 'Say something… (type @ to mention a member)',
        'discussion.send': 'Send', 'discussion.sending': 'Sending…',
        'discussion.loading': 'Opening…',
        'discussion.noSession': 'Open a chat window first to enter the room.',
        'discussion.noProject': 'No project to open yet.',
        'discussion.readOnly': 'This project has ended; messages are read-only.',
        'discussion.snapshot': 'Seat status reflects the last check; dispatch verifies it again in the current session.',
        'discussion.ownerAbsent': 'Owner {owner} has no active seat in this project. Restore the seat with org open first.',
        'discussion.ownerPending': 'Skills for owner {owner} need rechecking{detail}.',
        'discussion.ownerUnverified': 'Owner {owner} has not been verified{detail}.',
        'discussion.ownerBlocked': 'Owner {owner} is unavailable{detail}. Check the post or skill permissions.',
        'discussion.recheck': 'Dispatch paused. Run org reindex in the corresponding root session, then click Refresh at the top of the board.',
        'discussion.reopenFailed': 'Could not reopen {id}: {reason}',
        'discussion.reopenNoRoot': 'Open the corresponding live root session, run org reindex, then click Refresh at the top of the board and retry.',
        'discussion.refresh': 'Refresh',
      },
    };

    /** 设计令牌：只用宿主主题变量，带中性回退值，深浅色自动跟随。 */
    const T = Object.freeze({
      bg: 'var(--dsw-alias-bg-base, transparent)',
      layer1: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.06))',
      layer2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))',
      layer3: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.15))',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.20))',
      border2: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.30))',
      text: 'var(--dsw-alias-label-primary, inherit)',
      text2: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.88))',
      text3: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.66))',
      brand: 'var(--dsw-alias-brand-primary, rgba(91,141,239,0.95))',
      brandSoft: 'var(--dsw-alias-state-business-tertiary, rgba(91,141,239,0.14))',
      primary: 'var(--dsw-alias-button-primary-fill, rgba(91,141,239,0.95))',
      primaryHover: 'var(--dsw-alias-button-primary-hover, rgba(91,141,239,1))',
      primaryFg: 'var(--dsw-alias-label-primary-foreground, rgba(255,255,255,0.97))',
      success: 'var(--dsw-alias-state-success-primary, rgba(47,163,107,0.95))',
      successSoft: 'var(--dsw-alias-state-success-tertiary, rgba(47,163,107,0.14))',
      warn: 'var(--dsw-alias-state-warn-primary, rgba(217,146,31,0.95))',
      warnSoft: 'var(--dsw-alias-state-warn-tertiary, rgba(217,146,31,0.14))',
      danger: 'var(--dsw-alias-state-error-primary, rgba(217,83,79,0.95))',
      dangerSoft: 'var(--dsw-alias-state-error-tertiary, rgba(217,83,79,0.13))',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.09))',
      radius: 'var(--dsw-radius-md, 10px)',
      radiusSm: '8px',
      shadow: 'var(--dsw-shadow-lv1, 0 1px 2px rgba(0,0,0,0.06))',
      font: 'var(--dsw-font-family, inherit)',
      mono: 'var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    });

    const TONES = {
      neutral: { bg: T.layer2, fg: T.text2, border: T.border, dot: T.text3 },
      brand: { bg: T.brandSoft, fg: T.brand, border: 'transparent', dot: T.brand },
      success: { bg: T.successSoft, fg: T.success, border: 'transparent', dot: T.success },
      warn: { bg: T.warnSoft, fg: T.warn, border: 'transparent', dot: T.warn },
      danger: { bg: T.dangerSoft, fg: T.danger, border: 'transparent', dot: T.danger },
    };

    const ICONS = {
      overview: ['M3 3h7v7H3z', 'M14 3h7v4h-7z', 'M14 11h7v10h-7z', 'M3 14h7v7H3z'],
      chat: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
      memory: ['M12 2a7 7 0 0 0-7 7c0 2.5 1.3 4.7 3.3 6H8v3h8v-3h-.3c2-1.3 3.3-3.5 3.3-6a7 7 0 0 0-7-7z', 'M9 22h6'],
      people: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
      refresh: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
      search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'],
      check: ['M20 6L9 17l-5-5'],
      x: ['M18 6L6 18', 'M6 6l12 12'],
      undo: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
      send: ['M22 2L11 13', 'M22 2l-7 20-4-9-9-4z'],
      reply: ['M9 17H7A5 5 0 0 1 7 7h10', 'M13 3l4 4-4 4', 'M21 7v10a2 2 0 0 1-2 2h-6'],
      inbox: ['M22 12h-6l-2 3h-8l-2-3H2', 'M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'],
      alert: ['M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z', 'M12 9v4', 'M12 17h.01'],
      folder: ['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'],
      clock: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2'],
      shield: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'],
      spark: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z'],
      dot: ['M12 12h.01'],
    };

    function Icon({ name, size = 16, strokeWidth = 1.7, style }) {
      const paths = ICONS[name] ?? ICONS.dot;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { flex: '0 0 auto', display: 'block', ...style },
      }, paths.map((d, i) => h('path', { key: i, d })));
    }

    function Badge({ tone = 'neutral', dot = false, children, style }) {
      const c = TONES[tone] ?? TONES.neutral;
      return h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '1px 8px', borderRadius: 999,
          fontSize: 11, fontWeight: 500, lineHeight: '18px', whiteSpace: 'nowrap',
          background: c.bg, color: c.fg, border: `1px solid ${c.border}`, ...style,
        },
      }, dot ? h('span', { style: { width: 6, height: 6, borderRadius: 3, background: c.dot } }) : null, children);
    }

    function Button({ variant = 'secondary', size = 'md', icon, children, style, disabled, ...rest }) {
      const variants = {
        primary: { background: T.primary, color: T.primaryFg, border: '1px solid transparent' },
        secondary: { background: T.layer1, color: T.text, border: `1px solid ${T.border2}` },
        ghost: { background: 'transparent', color: T.text2, border: '1px solid transparent' },
        danger: { background: T.dangerSoft, color: T.danger, border: `1px solid ${T.danger}` },
      };
      const v = variants[variant] ?? variants.secondary;
      return h('button', {
        type: 'button', disabled: Boolean(disabled), ...rest,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
          padding: size === 'sm' ? '4px 9px' : '6px 12px', fontSize: size === 'sm' ? 12 : 12.5,
          fontWeight: 500, lineHeight: '18px', borderRadius: T.radiusSm,
          cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.48 : 1,
          fontFamily: T.font, whiteSpace: 'nowrap', transition: 'background 120ms ease, opacity 120ms ease',
          ...v, ...style,
        },
      }, icon ? h(Icon, { name: icon, size: 14 }) : null, children);
    }

    function Banner({ tone = 'neutral', role, children, style }) {
      const c = TONES[tone] ?? TONES.neutral;
      return h('div', {
        role,
        style: {
          display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 11px', borderRadius: T.radiusSm,
          background: c.bg, color: c.fg, border: `1px solid ${c.border}`, fontSize: 12, lineHeight: 1.55,
          whiteSpace: 'pre-wrap', ...style,
        },
      }, h(Icon, { name: tone === 'danger' ? 'alert' : tone === 'warn' ? 'alert' : 'spark', size: 14, style: { marginTop: 2 } }), h('span', { style: { minWidth: 0 } }, children));
    }

    function Panel({ title, subtitle, icon, actions, children, style }) {
      return h('section', { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0, ...style } },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', flexShrink: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
            icon ? h('span', { style: { color: T.text3, display: 'inline-flex' } }, h(Icon, { name: icon, size: 16 })) : null,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
              h('h3', { style: { margin: 0, fontSize: 13, fontWeight: 600, color: T.text, letterSpacing: 0.1 } }, title),
              subtitle ? h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.5 } }, subtitle) : null)),
          actions ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } }, actions) : null),
        children);
    }

    function Card({ children, style, ...rest }) {
      return h('div', {
        ...rest,
        style: {
          background: T.layer1, border: `1px solid ${T.border}`, borderRadius: T.radius,
          boxShadow: T.shadow, padding: '12px 14px', minWidth: 0, ...style,
        },
      }, children);
    }

    function Empty({ icon = 'inbox', children }) {
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 9, padding: '14px 12px', borderRadius: T.radius,
          border: `1px dashed ${T.border2}`, color: T.text3, fontSize: 12, lineHeight: 1.55,
        },
      }, h(Icon, { name: icon, size: 15 }), h('span', null, children));
    }

    function FilterChip({ active, onClick, children, ...rest }) {
      return h('button', {
        type: 'button', onClick, ...rest,
        style: {
          padding: '3px 10px', borderRadius: 999, fontSize: 11.5, lineHeight: '18px', cursor: 'pointer',
          fontFamily: T.font, fontWeight: active ? 600 : 500,
          background: active ? T.brandSoft : 'transparent', color: active ? T.brand : T.text2,
          border: `1px solid ${active ? T.brand : T.border}`, transition: 'background 120ms ease, color 120ms ease',
        },
      }, children);
    }

    for (const plain of [Icon, Badge, Button, Banner, Panel, Card, Empty, FilterChip]) {
      plain.__plain = true;
    }

    /** 毫秒 → 「刚刚 / N 分钟前 / N 小时前 / N 天前」。 */
    function ago(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
      const diff = Math.max(0, Date.now() - ms);
      const m = 60_000;
      if (diff < m) return '刚刚';
      if (diff < 60 * m) return `${Math.floor(diff / m)} 分钟前`;
      if (diff < 24 * 60 * m) return `${Math.floor(diff / (60 * m))} 小时前`;
      return `${Math.floor(diff / (24 * 60 * m))} 天前`;
    }

    /** 读一次快照。失败也返回结构化结果——页面要能说清"是坏了还是真没有"。 */
    async function readSnapshot(query, signal, filters = {}) {
      const kind = filters.kind && filters.kind !== 'all' ? filters.kind : '';
      const scope = filters.scope && filters.scope !== 'all' ? filters.scope : '';
      let suffix = '';
      if (query || kind || scope) {
        suffix = `?q=${encodeURIComponent(query || '')}`;
        if (kind) suffix += `&kind=${encodeURIComponent(kind)}`;
        if (scope) suffix += `&scope=${encodeURIComponent(scope)}`;
      }
      let res;
      try {
        res = await fetch(`${SNAPSHOT_PATH}${suffix}`, { headers: { accept: 'application/json' }, signal });
      } catch (e) {
        return { ok: false, error: `请求失败：${String(e && e.message ? e.message : e)}` };
      }
      if (!res.ok) return { ok: false, error: `宿主返回 HTTP ${res.status}` };
      let body;
      try {
        body = await res.json();
      } catch {
        return { ok: false, error: '宿主返回的不是 JSON' };
      }
      if (!body || body.ok !== true) {
        return { ok: false, error: String((body && body.error) || '宿主没有返回数据') };
      }
      return { ok: true, value: body };
    }

    function empty(text) {
      return h(Empty, { icon: 'spark' }, text);
    }

    function shortMiddle(text, max = 34) {
      const str = String(text ?? '');
      if (str.length <= max) return str;
      const head = Math.ceil((max - 1) / 2);
      const tail = Math.floor((max - 1) / 2);
      return `${str.slice(0, head)}…${str.slice(str.length - tail)}`;
    }

    function activeFirst(projects) {
      const list = Array.isArray(projects) ? projects : [];
      return [...list.filter((p) => p.state === 'active'), ...list.filter((p) => p.state !== 'active')];
    }

    /** 绑定活性：明确 false 才是失效；缺字段 / null 都只能显示未知，不能把历史绑定画成在线。 */
    function bindingLabel(s) {
      if (s.bindingStale === true || s.bindingLive === false) return '绑定失效';
      if (!s.bound) return '未绑会话';
      if (s.bindingLive === true) return '会话在线';
      return '活性未知';
    }

    function bindingTone(s) {
      if (s.bindingStale === true || s.bindingLive === false) return 'danger';
      if (!s.bound) return 'neutral';
      if (s.bindingLive === true) return 'success';
      return 'warn';
    }

    function stateTone(state) {
      if (state === 'ready' || state === 'active' || state === 'ok') return 'success';
      if (state === 'blocked' || state === 'invalid') return 'danger';
      if (state === 'unverified') return 'warn';
      return 'neutral';
    }

    /** 页签定义。 */
    const TABS = [
      ['now', '近况', 'overview'],
      ['discussion', '群聊', 'chat'],
      ['memory', '记忆', 'memory'],
      ['people', '成员', 'people'],
      ['docs', '档案', 'folder'],
      ['skills', '技能', 'shield'],
    ];

    const TAB_SUBTITLES = {
      now: '先处理要紧的，再看全局',
      discussion: '和项目成员坐下来聊',
      memory: '查证过的结论与偏好',
      people: '岗位、席位与技能装载',
      docs: '方案与决策的长文归档',
      skills: '可复用的方法与岗位技能',
    };

    const SEAT_STATE_BADGES = {
      ready: '就绪', active: '在岗', blocked: '受阻', pending: '待复验',
      unverified: '待校验', archived: '已归档', invalid: '异常',
    };

    /** 近况页里的流程账本：只读展示 Lead 的路由、承接者、缺口与停滞/升级记录。 */
    function WorkflowPanel({ data }) {
      const allPlans = (data && data.workflow && Array.isArray(data.workflow.plans)) ? data.workflow.plans : [];
      const plans = allPlans.filter((p) => p.status !== 'done' && p.status !== 'cancelled');
      if (plans.length === 0) return null;
      const planTone = (status) => status === 'done' ? 'success' : status === 'blocked' ? 'danger' : status === 'promoted' ? 'warn' : 'brand';
      const sliceTone = (s) => s.status === 'done' ? 'success' : s.status === 'blocked' ? 'danger' : s.status === 'in_progress' ? 'brand' : 'neutral';
      return h(Panel, {
        title: '工作流路由', icon: 'shield',
        subtitle: `进行中计划 ${plans.length} 个（已收口/已作废不在这里刷屏）· 缺口红标提醒补齐`,
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, ...plans.map((plan) => {
        const slices = Array.isArray(plan.slices) ? plan.slices : [];
        const gaps = Array.isArray(plan.gaps) ? plan.gaps : [];
        const progress = plan.progress || null;
        return h(Card, {
          key: plan.id, 'data-mind-workflow-plan': plan.id,
          style: { display: 'flex', flexDirection: 'column', gap: 9, borderColor: T.border },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3, background: T.layer2, padding: '1px 6px', borderRadius: 5 } }, plan.id),
          h('span', { style: { fontSize: 13.5, fontWeight: 600, color: T.text, flex: '1 1 200px', minWidth: 0, lineHeight: 1.45 } }, plan.goal),
          h(Badge, { tone: 'neutral' }, plan.profile || 'standard'),
          h(Badge, { tone: planTone(plan.status), dot: true }, plan.status === 'done' ? '已收口' : plan.status === 'blocked' ? '阻塞' : plan.status === 'promoted' ? '已立项' : '进行中'),
          plan.revision > 1 ? h(Badge, { tone: 'warn' }, `修订 r${plan.revision}`) : null,
          (plan.projectId ?? plan.project_id) ? h(Badge, { tone: 'brand' }, `项目 ${plan.projectId ?? plan.project_id}`) : null),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', fontSize: 11.5, color: T.text3 } },
          h('span', null, `切片 ${slices.filter((s) => s.status === 'done').length}/${slices.length}`),
          h('span', null, `轮次 ${plan.roundCount ?? plan.round_count ?? 0}/${plan.maxRounds ?? plan.max_rounds ?? '—'}`),
          h('span', null, `连续停滞 ${plan.stallCount ?? plan.stall_count ?? 0}/${plan.maxStalls ?? plan.max_stalls ?? '—'}`),
          h('span', null, `重规划 ${plan.resetCount ?? plan.reset_count ?? 0}/${plan.maxResets ?? plan.max_resets ?? '—'}`),
          (plan.updatedAt ?? plan.updated_at) ? h('span', { style: { marginLeft: 'auto' } }, ago(plan.updatedAt ?? plan.updated_at)) : null),
        gaps.length > 0 ? h('div', { 'data-mind-workflow-gaps': plan.id, style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', borderRadius: T.radiusSm, background: T.dangerSoft } },
          ...gaps.map((g, i) => h('div', { key: `${g.slice_id ?? 'plan'}:${g.code}:${i}`, style: { fontSize: 11.5, color: T.danger, lineHeight: 1.55 } },
            `缺口${g.slice_id ? ` · ${g.slice_id}` : ''}：${g.text || g.code}`))) : null,
        progress ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline', fontSize: 11.5, color: T.text2, lineHeight: 1.55 } },
          h('span', { style: { color: T.text3 } }, '进度：'),
          progress.satisfied ? h(Badge, { tone: 'success' }, '已满足') : h(Badge, { tone: 'neutral' }, '未满足'),
          progress.inLoop ? h(Badge, { tone: 'danger' }, '检测到打转') : null,
          progress.progressing === false ? h(Badge, { tone: 'warn' }, '本轮无进展') : h(Badge, { tone: 'success' }, '有进展'),
          progress.nextActor ? h('span', null, `下一个：${progress.nextActor}`) : null,
          progress.instruction ? h('span', { style: { color: T.text3 } }, progress.instruction) : null) : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, ...slices.map((s) => {
          const sliceGaps = gaps.filter((g) => g.slice_id === s.id);
          const writeScope = s.writeScope ?? s.write_scope;
          const requiredRole = s.requiredRole ?? s.required_role;
          const evidence = s.evidence;
          const updateAt = s.updatedAt ?? s.updated_at;
          return h('div', {
            key: s.id, 'data-mind-workflow-slice': s.id,
            style: { display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', borderRadius: T.radiusSm, background: T.layer2, border: sliceGaps.length > 0 ? `1px solid ${T.danger}` : `1px solid ${T.border}` },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12.5, fontWeight: 600, color: T.text, flex: '1 1 180px', minWidth: 0 } }, s.title),
            h(Badge, { tone: s.route === 'delegate' ? 'brand' : 'neutral' }, s.route === 'delegate' ? '派活' : 'M0 自己做'),
            h(Badge, { tone: sliceTone(s) }, s.status === 'done' ? '已完成' : s.status === 'blocked' ? '阻塞' : s.status === 'in_progress' ? '进行中' : s.status === 'superseded' ? '已替代' : '待开始'),
            s.fallbackReason ? h(Badge, { tone: 'danger' }, '显式降级') : null),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: T.text2, lineHeight: 1.55 } },
            h('span', null, `承接：${s.assigneeRef ?? s.assignee_ref ?? '待承接'}${s.assigneeKind || s.assignee_kind ? `（${s.assigneeKind || s.assignee_kind}）` : ''}`),
            h('span', null, `评审：${s.reviewerRef ?? s.reviewer ?? '待安排'}`),
            writeScope ? h('span', { style: { color: T.text3 } }, `写域：${writeScope}`) : null,
            requiredRole ? h('span', { style: { color: T.text3 } }, `角色：${requiredRole}`) : null,
            updateAt ? h('span', { style: { marginLeft: 'auto', color: T.text3 } }, ago(updateAt)) : null),
          sliceGaps.map((g, i) => h('div', { key: `${g.code}:${i}`, style: { fontSize: 11.5, color: T.danger, lineHeight: 1.5 } }, `缺口：${g.text || g.code}`)),
          s.m0Reason || s.m0_reason ? h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.55 } }, `M0 理由：${s.m0Reason || s.m0_reason}`) : null,
          s.fallbackReason || s.fallback_reason ? h('div', { style: { fontSize: 11.5, color: T.danger, lineHeight: 1.55 } }, `降级理由：${s.fallbackReason || s.fallback_reason}`) : null,
          evidence ? h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.55, overflowWrap: 'anywhere' } }, `证据：${evidence}`) : null);
        })));
      })));
    }

    function ownerNotice(data, project, t) {
      if (project?.state !== 'active' || project.ownerReady !== false) return '';
      const owner = project.owner ?? '—';
      const seat = data.people?.seats?.find(s => s.project === project.projectId && s.seatId === owner);
      const key = !seat ? 'ownerAbsent' : seat.state === 'blocked' ? 'ownerBlocked'
        : seat.state === 'pending' ? 'ownerPending' : 'ownerUnverified';
      const names = seat?.skills?.filter(s => s.resolved === (seat.state === 'blocked' ? false : null)).map(s => s.name);
      const detail = seat?.reasons?.join(' · ') || names?.join(', ');
      return `${t(`discussion.${key}`, { owner, detail: detail ? ` (${detail})` : '' })} ${t('discussion.recheck')}`;
    }

    function NowTab({ data, sessionId, runBoardAction, onRefresh, action, t: translate }) {
      const { busy, error, notice, rejecting, rejectNote, setBusy, setError, setNotice, setRejecting, setRejectNote } = action;
      const now = data && data.now;
      if (!now) return h(Empty, { icon: 'alert' }, '没有读到任务与席位数据');
      const totals = now.totals || {};
      const submitted = now.submitted || [];
      const delegated = now.delegated || [];
      const rejected = now.rejected || [];
      const projects = activeFirst(now.projects || []);
      const seats = now.seats || [];

      async function act(taskId, input, okMessage) {
        const fail = reason => setError(input.action === 'reopen'
          ? { taskId, message: translate('discussion.reopenFailed', { id: taskId, reason }) }
          : { message: reason });
        setNotice(null);
        if (!sessionId || typeof runBoardAction !== 'function') {
          fail(input.action === 'reopen' ? translate('discussion.reopenNoRoot') : '当前没有可执行 Host 命令的根会话，操作未发送');
          return;
        }
        setBusy(`${input.action}:${taskId}`);
        setError(null);
        let result;
        try {
          result = await runBoardAction(sessionId, input);
        } catch (e) {
          result = { ok: false, reason: String(e?.message ?? e) };
        }
        setBusy(null);
        if (!result?.ok) {
          fail(result?.reason ?? '操作失败');
          return;
        }
        setNotice(typeof okMessage === 'function' ? okMessage(result) : okMessage);
        setRejecting(null);
        setRejectNote('');
        onRefresh?.();
      }

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
        error && !error.taskId ? h(Banner, { tone: 'danger', role: 'alert' }, error.message) : null,
        notice ? h(Banner, { tone: 'success', role: 'status' }, notice) : null,

        h('div', {
          'data-mind-overview-summary': true,
          style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 10px', borderRadius: T.radiusSm, background: T.layer1, border: `1px solid ${T.border}`, fontSize: 12 },
        },
        h(Badge, { tone: totals.submitted > 0 ? 'brand' : 'neutral' }, `待验收 ${totals.submitted ?? 0}`),
        h(Badge, { tone: totals.staleDelegated > 0 ? 'warn' : (totals.delegated > 0 ? 'brand' : 'neutral') }, `在途未回 ${totals.delegated ?? 0}`),
        h(Badge, { tone: (totals.rejected ?? 0) > 0 ? 'warn' : 'neutral' }, `已打回 ${totals.rejected ?? 0}`),
        h(Badge, { tone: (totals.blocked ?? 0) > 0 ? 'danger' : 'neutral' }, `阻塞 ${totals.blocked ?? 0}`),
        h('span', { style: { marginLeft: 'auto', fontSize: 11.5, color: T.text3 } },
          totals.staleDelegated > 0 ? `${totals.staleDelegated} 条超时在途 · ` : '', `活跃席位 ${totals.activeSeats ?? seats.length} · 未结 ${totals.liveTasks ?? 0}`)),

        h(Panel, {
          title: '需要你处理的', icon: 'inbox',
          subtitle: submitted.length > 0 ? '交卷已到：可以先看结论和产物，再决定通过或打回' : '没有等待验收的交卷',
        },
        submitted.length === 0
          ? h(Empty, { icon: 'inbox' }, '派活后成员交卷会出现在这里；通过会写入验收记录，打回必须写清修改要求。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, submitted.map((t) => {
            const artifacts = Array.isArray(t.artifacts) ? t.artifacts : [];
            const resultText = t.resultText || t.resultHead || '';
            return h(Card, { key: t.id, 'data-mind-task': t.id, style: { display: 'flex', flexDirection: 'column', gap: 9 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3, background: T.layer2, padding: '1px 6px', borderRadius: 5 } }, t.id),
                h('span', { style: { fontSize: 13.5, fontWeight: 600, color: T.text, flex: '1 1 180px', minWidth: 0, lineHeight: 1.45 } }, t.title),
                t.project ? h(Badge, { tone: 'neutral' }, t.project) : null,
                h(Badge, { tone: 'brand', dot: true }, t.seat ? `交卷席位 ${t.seat}` : '交卷待验收')),
              t.criteria ? h('div', { style: { fontSize: 12, color: T.text2, lineHeight: 1.6 } }, h('span', { style: { color: T.text3 } }, '验收标准：'), t.criteria) : null,
              resultText ? h('div', {
                style: {
                  fontSize: 12.5, color: T.text, lineHeight: 1.65, background: T.layer2, borderRadius: T.radiusSm,
                  padding: '8px 10px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
                },
              }, resultText, t.resultTruncated ? h('span', { style: { color: T.text3 } }, ' …（已截断，完整内容请在对话里看）') : null) : null,
              artifacts.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h('div', { style: { fontSize: 11.5, color: T.text3, fontWeight: 500 } }, `交付物 · ${t.artifactCount ?? artifacts.length}`),
                artifacts.map((a, i) => h('div', { key: i, style: { fontSize: 11.5, lineHeight: 1.55, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'baseline' } },
                  h(Badge, { tone: 'neutral' }, a.kind || 'other'),
                  h('span', { style: { fontFamily: T.mono, color: T.text, overflowWrap: 'anywhere' } }, a.ref),
                  a.note ? h('span', { style: { color: T.text3 } }, `— ${a.note}`) : null))) : null,
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingTop: 2 } },
                h(Button, {
                  variant: 'primary', icon: 'check', 'data-mind-action': 'approve', 'data-intent-id': t.id,
                  disabled: Boolean(busy), onClick: () => act(t.id, { action: 'close', id: t.id, verdict: 'done' }, () => `已验收通过 ${t.id}`),
                }, busy === `close:${t.id}` && rejecting !== t.id ? '处理中…' : '验收通过'),
                h(Button, {
                  variant: 'ghost', icon: 'undo', 'data-mind-action': 'reject', 'data-intent-id': t.id,
                  disabled: Boolean(busy),
                  onClick: () => {
                    setRejecting(rejecting === t.id ? null : t.id);
                    setRejectNote('');
                    setError(null);
                    setNotice(null);
                  },
                }, rejecting === t.id ? '收起' : '打回'),
                t.submittedAt ? h('span', { style: { fontSize: 11, color: T.text3, marginLeft: 'auto' } }, `交卷于 ${ago(t.submittedAt)}`) : null),
              rejecting === t.id ? h('div', {
                style: { display: 'flex', flexDirection: 'column', gap: 7, padding: '8px 10px', borderRadius: T.radiusSm, background: T.dangerSoft },
              },
              h('textarea', {
                'data-mind-action': 'reject-note', 'data-intent-id': t.id, rows: 2,
                value: rejectNote, disabled: Boolean(busy),
                onChange: (e) => setRejectNote(e.target.value),
                placeholder: '写清哪里没达标、怎样才算改好（必填）',
                style: {
                  resize: 'vertical', fontFamily: T.font, fontSize: 12.5, lineHeight: 1.55, color: T.text,
                  background: T.layer1, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '8px 10px',
                },
              }),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h(Button, {
                  variant: 'danger', icon: 'x', 'data-mind-action': 'reject-confirm', 'data-intent-id': t.id,
                  disabled: !rejectNote.trim() || Boolean(busy),
                  onClick: () => act(t.id, { action: 'close', id: t.id, verdict: 'rejected', note: rejectNote }, () => `已打回 ${t.id}，修改要求已记录`),
                }, busy === `close:${t.id}` ? '提交中…' : '确认打回'),
                h(Button, {
                  variant: 'ghost', 'data-mind-action': 'reject-cancel', 'data-intent-id': t.id, disabled: Boolean(busy),
                  onClick: () => { setRejecting(null); setRejectNote(''); },
                }, '取消'),
                h('span', { style: { fontSize: 11, color: T.text3 } }, '打回后进入「已打回」，可重开再派活'))) : null);
          }))),

        rejected.length > 0 ? h(Panel, { title: '已打回', icon: 'undo', subtitle: '可重开为待派活状态，再重新派给席位' },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, rejected.map((t) => h(Card, {
            key: t.id, 'data-mind-rejected-task': t.id,
            style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px' },
          },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 220px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
              h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3 } }, t.id),
              h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text } }, t.title),
              t.seat ? h(Badge, { tone: 'neutral' }, t.seat) : null),
            t.lastNote ? h('div', { style: { fontSize: 11.5, color: T.text2, lineHeight: 1.55 } }, `打回理由：${t.lastNote}`) : null,
            error?.taskId === t.id ? h(Banner, { tone: 'danger', role: 'alert', style: { overflowWrap: 'anywhere' } }, error.message) : null),
          h(Button, {
            variant: 'secondary', size: 'sm', icon: 'undo', 'data-mind-action': 'reopen', 'data-intent-id': t.id,
            disabled: Boolean(busy), onClick: () => act(t.id, { action: 'reopen', id: t.id }, () => `已重开 ${t.id}，可重新派活`),
          }, busy === `reopen:${t.id}` ? '处理中…' : '重新打开'))))) : null,

        h(Panel, {
          title: '派出去还没回', icon: 'send',
          subtitle: delegated.length > 0 ? '按最后活动时间排序；超过 24 小时提醒你留意' : '没有在途任务',
        },
        delegated.length === 0
          ? h(Empty, { icon: 'send' }, '派活后，等待成员回应的任务会列在这里。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            ...delegated.map((t) => h(Card, {
              key: t.id, style: { display: 'flex', flexDirection: 'column', gap: 5, padding: '10px 12px' },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { width: 7, height: 7, borderRadius: 4, background: t.stale ? T.warn : T.brand, flex: '0 0 auto' } }),
              h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3 } }, t.id),
              h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text, flex: '1 1 200px', minWidth: 0 } }, t.title),
              t.stale ? h(Badge, { tone: 'warn', dot: true }, '超时未回') : h(Badge, { tone: 'brand', dot: true }, '在途')),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: T.text3 } },
              h('span', null, `${t.seat ?? '—'} · ${t.hours} 小时前活动`),
              t.project ? h('span', null, `· ${t.project}`) : null,
              t.blockedReason ? h(Badge, { tone: 'danger' }, `阻塞：${t.blockedReason}`) : null,
              t.lastError ? h('span', { style: { color: T.danger } }, `最近错误：${t.lastError}`) : null),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 2 } },
              h(Button, {
                variant: 'ghost', size: 'sm', icon: 'undo', 'data-mind-action': 'retry', 'data-intent-id': t.id,
                disabled: Boolean(busy) || !sessionId,
                onClick: () => act(t.id, { action: 'retry', id: t.id }, `已退回并重新派发 ${t.id}`),
              }, busy === `retry:${t.id}` ? '处理中…' : '退回重派'),
              h('span', { style: { fontSize: 11, color: T.text3 } }, '确认原执行已停稳后退回待派并重派，附现场核查说明')))))),

        h(Panel, { title: '项目', icon: 'folder', subtitle: projects.length > 0 ? `${projects.length} 个项目` : '尚未立项' },
          projects.length === 0
            ? h(Empty, { icon: 'folder' }, '在对话里用 org / project_open 立项后，这里会显示目标、负责人和下一步。')
            : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 } }, projects.map((p) => h(Card, {
              key: p.projectId, style: { display: 'flex', flexDirection: 'column', gap: 8 },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 13.5, fontWeight: 600, color: T.text } }, p.projectId),
              h(Badge, { tone: p.state === 'active' ? 'success' : p.state === 'done' ? 'neutral' : 'warn', dot: true },
                p.state === 'active' ? '进行中' : p.state === 'done' ? '已完成' : p.state),
              p.discussionSeq ? h('span', { style: { fontSize: 11, color: T.text3, marginLeft: 'auto' } }, `讨论 #${p.discussionSeq} · ${ago(p.discussionActivityAt)}`) : null),
            h('div', { style: { fontSize: 12.5, color: T.text2, lineHeight: 1.6, overflowWrap: 'anywhere' } }, p.goal),
            p.nextAction ? h('div', { style: { fontSize: 12, color: T.text, lineHeight: 1.55, background: T.layer2, borderRadius: T.radiusSm, padding: '6px 9px' } }, `下一步：${p.nextAction}`) : null,
            h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11.5, color: T.text3 } },
              p.state === 'active' && p.ownerReady === false
                ? h('span', { style: { color: T.warn, overflowWrap: 'anywhere' } }, ownerNotice(data, p, translate))
                : h('span', null, `负责人 ${p.owner ?? '—'}`),
              h('span', null, `未结 ${p.openTasks ?? 0} 条`)))))),

        h(Panel, { title: '席位', icon: 'people', subtitle: seats.length > 0 ? `${seats.length} 个活跃席位 · ${translate('discussion.snapshot')}` : '本机没有活跃席位' },
          seats.length === 0
            ? h(Empty, { icon: 'people' }, '用 org open 创建席位并绑定会话后，这里会显示岗位与在线状态。')
            : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } }, seats.map((s) => h(Card, {
              key: `${s.project}/${s.seatId}`, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px' },
            },
            h('div', {
              style: { width: 32, height: 32, borderRadius: 16, background: T.brandSoft, color: T.brand, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, fontWeight: 650, flex: '0 0 auto' },
            }, String(s.seatId ?? '?').slice(0, 1).toUpperCase()),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 auto' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text } }, `${s.project}/${s.seatId}`),
                h(Badge, { tone: stateTone(s.state) }, s.state)),
              h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.5 } }, `${s.post} · ${bindingLabel(s)}${s.memory ? ` · 记忆 ${s.memory}` : ''}${s.docs ? ` · 文档 ${s.docs}` : ''}`)))))),
        h(WorkflowPanel, { data }));
    }

    /** ② 记忆：搜索、筛选、健康摘要与最近更新。 */
    function MemoryTab({ data, query, onSearch, kind, scope, openId, setKind, setScope, setOpenId, sessionId, runBoardAction }) {
      const [detail, setDetail] = React.useState(null);
      React.useEffect(() => {
        if (!openId) { setDetail(null); return undefined; }
        if (!sessionId || typeof runBoardAction !== 'function') { setDetail({ id: openId, status: 'fallback' }); return undefined; }
        let alive = true;
        setDetail({ id: openId, status: 'loading' });
        Promise.resolve(runBoardAction(sessionId, { action: 'memory_get', id: openId }))
          .then((r) => {
            if (!alive) return;
            if (r?.ok && r.item) setDetail({ id: openId, status: 'ready', item: r.item });
            else setDetail({ id: openId, status: 'fallback' });
          })
          .catch(() => { if (alive) setDetail({ id: openId, status: 'fallback' }); });
        return () => { alive = false; };
      }, [openId, sessionId, runBoardAction]);

      const mem = data && data.memory;
      if (!mem) return h(Empty, { icon: 'alert' }, '没有读到记忆数据');
      const health = mem.health;
      const kinds = mem.kinds || [];
      const scopes = mem.scopes || [];
      const recent = mem.recent || [];
      const filtered = recent.filter((r) => (kind === 'all' || r.kind === kind) && (scope === 'all' || r.scope === scope));
      const liveTotal = Number(mem.totals?.live ?? recent.length);
      const matched = typeof mem.matchedCount === 'number' ? mem.matchedCount : filtered.length;
      const issues = health ? [
        ['重复', health.duplicates?.count ?? 0],
        ['坏边', health.derivedFrom?.invalid?.count ?? 0],
        ['争议', health.disputed?.count ?? 0],
        ['证据失效', health.maturity?.staleEvidence?.count ?? 0],
        ['长期零命中', health.zeroHit?.count ?? 0],
        ['过期工具', health.staleTools?.count ?? 0],
        ['缺 ifWrong', health.missingIfWrong?.count ?? 0],
      ].filter(([, n]) => n > 0) : [];

      const selectStyle = {
        color: T.text, background: T.layer1, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm,
        padding: '3px 8px', fontFamily: T.font, fontSize: 12, lineHeight: '20px', maxWidth: '100%', minWidth: 0,
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 } },
        h(Panel, {
          title: '记忆检索', icon: 'memory',
          subtitle: (query ? `按标题搜索「${query}」 · ` : '')
            + (matched > recent.length ? `共 ${matched} 条匹配，列前 ${recent.length} 条（加关键字或筛选缩小范围）` : `${liveTotal} 条可读记忆 · 点击标题经认证接口看正文`),
        },
        mem.embedding?.failed ? h(Banner, { tone: 'warn', role: 'status' },
          '最近一次向量请求失败，仍可用关键词检索。' + (mem.embedding.pending ? `${mem.embedding.pending} 条记忆待补向量。` : '')) : null,
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderRadius: T.radiusSm, background: T.layer1, border: `1px solid ${T.border2}` },
        },
        h('span', { style: { color: T.text3, display: 'inline-flex' } }, h(Icon, { name: 'search', size: 15 })),
        h('input', {
          type: 'search', 'data-mind-memory-search': true, value: query ?? '',
          placeholder: '搜索记忆标题…', 'aria-label': '搜索记忆标题',
          onChange: (e) => onSearch?.(e.target.value),
          style: { flex: '1 1 auto', minWidth: 0, border: 'none', outline: 'none', background: 'transparent', color: T.text, fontFamily: T.font, fontSize: 12.5, lineHeight: '20px' },
        }),
        query ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-memory-clear': true, onClick: () => onSearch?.('') }, '清空') : null),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11.5, color: T.text3, minWidth: 32 } }, '类型'),
            h(FilterChip, { active: kind === 'all', 'data-mind-memory-kind': 'all', onClick: () => setKind('all') }, `全部 ${liveTotal}`),
            kinds.map((k) => h(FilterChip, { key: k.kind, active: kind === k.kind, 'data-mind-memory-kind': k.kind, onClick: () => setKind(k.kind) }, `${k.kind} ${k.n}`))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11.5, color: T.text3, minWidth: 32 } }, '范围'),
            h('select', {
              'data-mind-memory-scope-select': true, 'aria-label': '按范围筛选记忆',
              value: scope, onChange: (e) => setScope(e.target.value), style: selectStyle,
            },
            h('option', { value: 'all' }, `全部范围（${liveTotal}）`),
            scopes.map((sc) => h('option', { key: sc.scope, value: sc.scope }, `${shortMiddle(sc.scope, 38)} · ${sc.n}`))))),
        filtered.length === 0
          ? h(Empty, { icon: 'search' }, recent.length === 0 ? (query ? `没有标题包含「${query}」的记忆。` : '当前筛选没有匹配的可读记忆。') : '当前筛选没有匹配的记忆，换个类型或范围试试。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, filtered.map((r) => {
            const open = openId === r.id;
            const d = open && detail && detail.id === r.id ? detail : null;
            const it = d?.status === 'ready' ? d.item : null;
            return h(Card, {
              key: r.id, style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', borderColor: open ? T.brand : T.border },
            },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
              h(Badge, { tone: r.kind === 'lesson' || r.kind === 'method' ? 'brand' : 'neutral' }, r.kind),
              h('button', {
                type: 'button', 'data-mind-memory-row': r.id, 'aria-expanded': open ? 'true' : 'false',
                onClick: () => setOpenId(open ? null : r.id),
                style: {
                  flex: '1 1 auto', minWidth: 0, textAlign: 'left', background: 'transparent', border: 'none', padding: 0,
                  color: T.text, fontFamily: T.font, fontSize: 13, fontWeight: 500, lineHeight: 1.5, cursor: 'pointer',
                  ...(open ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
                },
              }, r.title),
              h('span', { style: { fontSize: 11, color: T.text3, flex: '0 0 auto' } }, ago(r.updatedAt))),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: T.text3 } },
              h('span', { style: { fontFamily: T.mono, fontSize: 11 } }, r.scope),
              r.state && r.state !== 'active' ? h(Badge, { tone: stateTone(r.state) }, r.state) : null,
              h('span', { style: { marginLeft: 'auto' } }, open ? '点击标题收起' : '点击标题看详情')),
            open ? h('div', {
              'data-mind-memory-detail': r.id,
              style: { display: 'flex', flexDirection: 'column', gap: 7, marginTop: 2, paddingTop: 8, borderTop: `1px solid ${T.border}`, fontSize: 12, color: T.text2, lineHeight: 1.6 },
            },
            it ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3 } }, it.id),
              it.trust ? h(Badge, { tone: 'neutral' }, `trust ${it.trust}`) : null,
              it.state && it.state !== 'active' ? h(Badge, { tone: stateTone(it.state) }, it.state) : null) : null,
            it ? h('div', {
              style: {
                background: T.layer2, borderRadius: T.radiusSm, padding: '8px 10px', color: T.text,
                whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.65,
              },
            }, it.body || '（这条记忆没有额外正文，标题即全部内容。）') : null,
            it && it.evidence ? h('div', { style: { overflowWrap: 'anywhere' } }, h('span', { style: { color: T.text3 } }, '证据摘录：'), it.evidence) : null,
            it ? h('div', { style: { overflowWrap: 'anywhere' } }, h('span', { style: { color: T.text3 } }, '错了会怎样：'), it.ifWrong || '未填写') : null,
            it && it.sourceRef ? h('div', { style: { overflowWrap: 'anywhere' } }, h('span', { style: { color: T.text3 } }, '来源定位：'), h('span', { style: { fontFamily: T.mono, fontSize: 11.5 } }, it.sourceRef)) : null,
            !it && d?.status === 'loading' ? h('span', { style: { color: T.text3 } }, '正在经认证接口读取正文…') : null,
            !it && (!d || d.status === 'fallback') ? h('span', { style: { color: T.text3 } }, `当前环境未开放认证详情接口，先显示元数据；正文可在对话用 recall(ids) 按 ${r.id} 核对。`) : null) : null);
          }))),

        h(Panel, {
          title: '记忆健康', icon: 'shield', subtitle: health ? '只诊断，不自动改数据' : '当前快照未提供健康信息',
          actions: health ? h(Badge, { tone: health.summary?.status === 'attention' ? 'danger' : 'success', dot: true }, health.summary?.status === 'attention' ? '需要处理' : '正常') : null,
        },
        !health ? h(Empty, { icon: 'shield' }, '未见健康信息。')
          : issues.length === 0
            ? h('div', { style: { fontSize: 12, color: T.text3 } }, '未见需要处理的记忆问题。')
            : h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } }, issues.map(([label, n]) => h(Badge, { key: label, tone: 'warn' }, `${label} ${n}`)))));
    }

    /** 成员页：按项目看席位，再看岗位卡与无主记忆。 */
    function PeopleTab({ data }) {
      const people = data && data.people;
      if (!people) return h(Empty, { icon: 'alert' }, '没有读到组织数据');
      const seats = people.seats || [];
      const posts = people.posts || [];
      const orphans = people.orphans || [];
      const groups = [];
      const byProject = new Map();
      for (const s of seats) {
        if (!byProject.has(s.project)) { byProject.set(s.project, []); groups.push([s.project, byProject.get(s.project)]); }
        byProject.get(s.project).push(s);
      }
      const seatCard = (s) => {
        const skills = Array.isArray(s.skills) ? s.skills : [];
        const meta = `${s.post} · ${s.state} · ${bindingLabel(s)}${skills.length ? ` · ${skills.map(k => k.name).join(' ')}` : ''}`;
        return h(Card, {
          key: `${s.project}/${s.seatId}`, 'data-mind-seat': `${s.project}/${s.seatId}`,
          style: { display: 'flex', alignItems: 'flex-start', gap: 10, padding: '10px 12px' },
        },
        h('div', {
          style: { width: 34, height: 34, borderRadius: 17, background: T.brandSoft, color: T.brand, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 650, flex: '0 0 auto' },
        }, String(s.seatId ?? '?').slice(0, 1).toUpperCase()),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: '1 1 auto' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text } }, s.seatId),
            h(Badge, { tone: stateTone(s.state) }, SEAT_STATE_BADGES[s.state] ?? s.state),
            h(Badge, { tone: bindingTone(s), dot: true }, bindingLabel(s))),
          h('div', { style: { fontSize: 11.5, color: T.text2, lineHeight: 1.55 } }, meta),
          skills.length > 0 ? h('div', { style: { display: 'flex', gap: 5, flexWrap: 'wrap' } },
            skills.map((k) => h(Badge, { key: k.name, tone: k.resolved == null ? 'warn' : k.resolved ? 'success' : 'danger' },
              `${k.name}${k.resolved == null ? ' 待复验' : k.resolved ? '' : ' 缺失或不可调用'}`))) : null,
          Array.isArray(s.reasons) && s.reasons.length > 0
            ? h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.55 } }, s.reasons.join('；'))
            : null));
      };
      const postCard = (p) => h(Card, {
        key: p.postId, style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px' },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', { style: { width: 7, height: 7, borderRadius: 4, background: p.status === 'ok' ? T.success : T.danger, flex: '0 0 auto' } }),
        h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text } }, p.postId),
        h(Badge, { tone: p.status === 'ok' ? 'success' : 'danger' }, p.status === 'ok' ? '解析通过' : '解析失败')),
      p.status !== 'ok'
        ? h('div', { style: { fontSize: 11.5, color: T.danger, lineHeight: 1.55, overflowWrap: 'anywhere' } }, `解析失败：${p.reason ?? '未知'}`)
        : null);
      const orphanCard = (o) => h(Card, {
        key: `${o.kind}:${o.id}`, style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderColor: T.warn },
      },
      h(Badge, { tone: 'warn' }, o.kind),
      h('span', { style: { fontFamily: T.mono, fontSize: 12, color: T.text, flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' } }, o.id),
      h('span', { style: { fontSize: 11.5, color: T.text3 } }, `${o.n} 条 · 写了但取不回`));

      const seatsBody = seats.length === 0
        ? h(Empty, { icon: 'people' }, '还没有活跃席位。用 org open 开席位并绑定会话后，这里会显示岗位和在线状态。')
        : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          ...groups.map(([project, list]) => h('div', { key: project, style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
              h(Icon, { name: 'folder', size: 14, style: { color: T.text3 } }),
              h('span', { style: { fontSize: 12.5, fontWeight: 600, color: T.text } }, project),
              h('span', { style: { fontSize: 11.5, color: T.text3 } }, `${list.length} 个席位`)),
            h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 10 } }, ...list.map(seatCard)))));
      const postsBody = posts.length === 0
        ? h(Empty, { icon: 'shield' }, '没有扫到岗位卡。')
        : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 } }, ...posts.map(postCard));

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
        h(Panel, {
          title: '席位与岗位', icon: 'people',
          subtitle: seats.length > 0 ? `${seats.length} 个活跃席位 · ${groups.length} 个项目 · 在线状态来自会话绑定活性` : '本机没有活跃席位',
        }, seatsBody),
        h(Panel, { title: '岗位卡', icon: 'shield', subtitle: '从岗位卡目录扫描并校验技能引用' }, postsBody),
        orphans.length > 0
          ? h(Panel, { title: '无主记忆', icon: 'alert', subtitle: '写了，但挂在不存在或未登记的宿主上' },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, ...orphans.map(orphanCard)))
          : null);
    }

    /** 群聊成员小头像：纯 SVG 几何图形，人设色细描边圆环 + 主题浅底，深浅色下都清透。 */
    function PersonAvatar({ kind, color, size = 34 }) {
      const c = color || '#5B7C99';
      const stroke = { fill: 'none', stroke: c, strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' };
      let shape;
      if (kind === 'fish') {
        shape = [
          h('path', { key: 'tail', d: 'M24 19 L32 13 L32 25 Z', fill: c, fillOpacity: 0.2, ...stroke }),
          h('ellipse', { key: 'body', cx: 16, cy: 19, rx: 10, ry: 7, fill: T.bg, ...stroke }),
          h('circle', { key: 'eye', cx: 11.5, cy: 17.5, r: 1.5, fill: c }),
        ];
      } else if (kind === 'dragon') {
        shape = [
          h('path', { key: 'horn-l', d: 'M11 12 L10 4 L16 9 Z', fill: c, fillOpacity: 0.28, ...stroke, strokeWidth: 1.4 }),
          h('path', { key: 'horn-r', d: 'M25 12 L26 4 L20 9 Z', fill: c, fillOpacity: 0.28, ...stroke, strokeWidth: 1.4 }),
          h('circle', { key: 'face', cx: 18, cy: 20, r: 10, fill: T.bg, ...stroke }),
          h('circle', { key: 'eye-l', cx: 14, cy: 19, r: 1.4, fill: c }),
          h('circle', { key: 'eye-r', cx: 22, cy: 19, r: 1.4, fill: c }),
          h('path', { key: 'smile', d: 'M14.5 24 Q18 26.5 21.5 24', ...stroke, strokeWidth: 1.4 }),
        ];
      } else if (kind === 'cat') {
        shape = [
          h('path', { key: 'ear-l', d: 'M8 17 L7 6 L17 12 Z', fill: T.bg, ...stroke }),
          h('path', { key: 'ear-r', d: 'M28 17 L29 6 L19 12 Z', fill: T.bg, ...stroke }),
          h('circle', { key: 'head', cx: 18, cy: 20, r: 10, fill: T.bg, ...stroke }),
          h('circle', { key: 'eye-l', cx: 14, cy: 20, r: 1.4, fill: c }),
          h('circle', { key: 'eye-r', cx: 22, cy: 20, r: 1.4, fill: c }),
          h('path', { key: 'mouth', d: 'M15 24 Q16.5 25.5 18 24 Q19.5 25.5 21 24', ...stroke, strokeWidth: 1.2 }),
        ];
      } else if (kind === 'leaf') {
        shape = [
          h('path', { key: 'leaf', d: 'M9 27 C9 14 20 8 28 8 C28 20 21 28 9 27 Z', fill: c, fillOpacity: 0.14, ...stroke }),
          h('path', { key: 'vein', d: 'M9 27 L25 11', ...stroke, strokeWidth: 1.4 }),
        ];
      } else if (kind === 'crescent') {
        shape = [
          h('path', { key: 'moon', d: 'M18.8 7.7 A11 11 0 1 0 18.8 28.3 A12 12 0 0 1 18.8 7.7 Z', fill: c, fillOpacity: 0.2, ...stroke, strokeWidth: 1.5 }),
          h('path', { key: 'prism', d: 'M28 15 L33 25 L23 25 Z', fill: T.bg, ...stroke, strokeWidth: 1.4 }),
        ];
      } else if (kind === 'flower') {
        shape = [
          ...[0, 45, 90, 135, 180, 225, 270, 315].map((deg) => {
            const rad = (deg * Math.PI) / 180;
            return h('ellipse', {
              key: `petal-${deg}`, cx: 18 + Math.cos(rad) * 7, cy: 18 + Math.sin(rad) * 7,
              rx: 4.4, ry: 3.1, transform: `rotate(${deg} ${18 + Math.cos(rad) * 7} ${18 + Math.sin(rad) * 7})`,
              fill: c, fillOpacity: 0.18, ...stroke, strokeWidth: 1.3,
            });
          }),
          h('circle', { key: 'heart', cx: 18, cy: 18, r: 3.6, fill: T.bg, ...stroke, strokeWidth: 1.4 }),
        ];
      } else if (kind === 'fox') {
        shape = [
          h('path', { key: 'ear-l', d: 'M7 19 L5 5 L16 11 Z', fill: T.bg, ...stroke }),
          h('path', { key: 'ear-r', d: 'M29 19 L31 5 L20 11 Z', fill: T.bg, ...stroke }),
          h('path', { key: 'face', d: 'M8 15 L18 12 L28 15 L27 24 L18 30 L9 24 Z', fill: T.bg, ...stroke }),
          h('circle', { key: 'eye-l', cx: 13.5, cy: 19, r: 1.4, fill: c }),
          h('circle', { key: 'eye-r', cx: 22.5, cy: 19, r: 1.4, fill: c }),
          h('circle', { key: 'nose', cx: 18, cy: 26.5, r: 1.5, fill: c }),
        ];
      } else if (kind === 'fan') {
        shape = [
          h('path', { key: 'leaf', d: 'M18 29 L7 15 A13 13 0 0 1 29 15 Z', fill: c, fillOpacity: 0.16, ...stroke, strokeWidth: 1.5 }),
          h('path', { key: 'rib-1', d: 'M18 29 L11 11', ...stroke, strokeWidth: 1.2 }),
          h('path', { key: 'rib-2', d: 'M18 29 L18 8.5', ...stroke, strokeWidth: 1.2 }),
          h('path', { key: 'rib-3', d: 'M18 29 L25 11', ...stroke, strokeWidth: 1.2 }),
          h('circle', { key: 'pivot', cx: 18, cy: 29, r: 1.8, fill: c }),
        ];
      } else if (kind === 'wave') {
        shape = [
          h('path', { key: 'w1', d: 'M6 18 L10 18 L12 11 L15 26 L19 8 L22 25 L24 15 L26 18 L30 18', ...stroke, strokeWidth: 2 }),
        ];
      } else if (kind === 'star') {
        shape = [
          h('path', {
            key: 'star4',
            d: 'M18 6 Q19.5 16.5 30 18 Q19.5 19.5 18 30 Q16.5 19.5 6 18 Q16.5 16.5 18 6 Z',
            fill: c, fillOpacity: 0.22, ...stroke, strokeWidth: 1.5,
          }),
        ];
      } else if (kind === 'prism') {
        shape = [
          h('path', { key: 'tri', d: 'M18 8 L29 27 L7 27 Z', fill: c, fillOpacity: 0.14, ...stroke, strokeWidth: 1.6 }),
          h('path', { key: 'beam', d: 'M4 19 L13 19', ...stroke, strokeWidth: 1.4 }),
          h('path', { key: 'ray', d: 'M21 20 L32 15 M21 20 L33 20 M21 20 L32 25', ...stroke, strokeWidth: 1.2 }),
        ];
      } else {
        shape = [
          h('circle', { key: 'dot', cx: 18, cy: 18, r: 9.5, fill: c, fillOpacity: 0.22, ...stroke }),
          h('circle', { key: 'core', cx: 18, cy: 18, r: 3.5, fill: c }),
        ];
      }
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      },
      h('circle', { cx: 18, cy: 18, r: 16.5, fill: T.bg, stroke: c, strokeOpacity: 0.45, strokeWidth: 1.4 }),
      ...shape);
    }
    PersonAvatar.__plain = true;

    /** 软取剪贴板写入；任何环境缺 API 或拒绝授权都只返回 false，绝不抛异常。 */
    async function writeClipboard(text) {
      try {
        const nav = typeof globalThis !== 'undefined' ? globalThis.navigator : undefined;
        const clip = nav?.clipboard;
        if (clip && typeof clip.writeText === 'function') {
          await clip.writeText(String(text ?? ''));
          return true;
        }
      } catch { /* 拒绝授权或安全上下文限制：走失败提示 */ }
      return false;
    }

    /** 独立的复制小按钮：计时状态只重绘自己，不触发父组件或房间重渲染。 */
    function CopyButton({ text, label = '复制', style }) {
      const [state, setState] = React.useState('idle');
      const timerRef = React.useRef(null);
      React.useEffect(() => () => {
        if (timerRef.current) clearTimeout(timerRef.current);
      }, []);
      const onCopy = async () => {
        const ok = await writeClipboard(text);
        setState(ok ? 'copied' : 'failed');
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => { timerRef.current = null; setState('idle'); }, 1600);
      };
      const color = state === 'copied' ? T.success : state === 'failed' ? T.warn : T.text3;
      return h('button', {
        type: 'button', 'data-mind-copy': state, onClick: onCopy, title: '复制内容',
        style: {
          background: 'transparent', border: '1px solid transparent', borderRadius: 5,
          padding: '1px 6px', fontSize: 11, lineHeight: '18px', cursor: 'pointer',
          color, fontFamily: T.font, whiteSpace: 'nowrap', ...style,
        },
      }, state === 'copied' ? '已复制' : state === 'failed' ? '请手动复制' : label);
    }

    /** 代码块：头部语言标签 + 复制按钮放外层 div；<pre> 内只放纯代码文本。 */
    function CodeBlock({ lang, text }) {
      const label = String(lang || '').trim() || 'text';
      return h('div', {
        style: {
          margin: '6px 0 2px', borderRadius: T.radiusSm, overflow: 'hidden',
          border: `1px solid ${T.border2}`, background: T.layer2, maxWidth: '100%',
        },
      },
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8,
          padding: '3px 8px 3px 10px', background: T.layer3, borderBottom: `1px solid ${T.border}`,
          fontSize: 11, color: T.text2, fontFamily: T.mono, lineHeight: '18px',
        },
      },
      h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
      h(CopyButton, { text, label: '复制' })),
      h('pre', {
        'data-mind-code': label,
        style: {
          fontFamily: T.mono, background: 'transparent', color: T.text, padding: '9px 11px',
          overflowX: 'auto', fontSize: 12, lineHeight: 1.6, margin: 0, maxWidth: '100%',
          whiteSpace: 'pre', tabSize: 2,
        },
      }, String(text ?? '')));
    }
    CodeBlock.__plain = true;

    /** 行内格式：只识别 **粗体**、`行内代码` 与 http(s) 链接；其余原样作为文本子节点（React 自动转义）。 */
    function inlineNodes(text, keyPrefix) {
      const src = String(text ?? '');
      const re = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/g;
      const out = [];
      let last = 0;
      let m;
      let i = 0;
      while ((m = re.exec(src)) !== null) {
        if (m.index > last) out.push(src.slice(last, m.index));
        const token = m[0];
        const key = `${keyPrefix}-i${i++}`;
        if (token.startsWith('**')) {
          out.push(h('strong', { key, style: { fontWeight: 650 } }, token.slice(2, -2)));
        } else if (token.startsWith('`')) {
          out.push(h('code', {
            key,
            style: {
              fontFamily: T.mono, fontSize: '0.92em', background: 'rgba(127,127,127,0.15)',
              borderRadius: 4, padding: '1px 4px', overflowWrap: 'anywhere',
            },
          }, token.slice(1, -1)));
        } else {
          const lm = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
          out.push(h('a', {
            key, href: lm[2], target: '_blank', rel: 'noreferrer noopener',
            style: { color: T.brand, textDecoration: 'underline', textUnderlineOffset: 2 },
          }, lm[1]));
        }
        last = m.index + token.length;
      }
      if (last < src.length) out.push(src.slice(last));
      return out.length > 0 ? out : [''];
    }

    function splitTableRow(line) {
      let s = String(line ?? '').trim();
      if (s.startsWith('|')) s = s.slice(1);
      if (s.endsWith('|')) s = s.slice(0, -1);
      return s.split('|').map((cell) => cell.trim());
    }

    function isTableDivider(line) {
      const s = String(line ?? '').trim();
      return s.includes('-') && /^\|?[\s:|-]+\|?$/.test(s);
    }

    /**
     * 轻量块级渲染：把 text 段解析为标题 / 列表 / 引用 / 表格 / 段落。
     * 段落容器统一用 white-space: pre-wrap，文本只作为 React 子节点，绝不拼 HTML。
     */
    function richTextBlocks(text) {
      const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
      const blocks = [];
      let para = [];
      const flushPara = () => {
        if (!para.length) return;
        while (para.length && !para[0].trim()) para.shift();
        while (para.length && !para[para.length - 1].trim()) para.pop();
        if (para.length) blocks.push({ type: 'p', text: para.join('\n') });
        para = [];
      };
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        const next = lines[i + 1];
        if (trimmed.includes('|') && next != null && next.includes('-') && isTableDivider(next)) {
          flushPara();
          const head = splitTableRow(raw);
          const rows = [];
          i += 2;
          for (; i < lines.length; i++) {
            const r = lines[i].trim();
            if (!r || !r.includes('|')) break;
            rows.push(splitTableRow(r));
          }
          i -= 1;
          blocks.push({ type: 'table', head, rows });
          continue;
        }
        if (!trimmed) { flushPara(); continue; }
        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { flushPara(); blocks.push({ type: 'hr' }); continue; }
        const hm = /^(#{1,4})\s+(.+)$/.exec(trimmed);
        if (hm) { flushPara(); blocks.push({ type: 'h', level: hm[1].length, text: hm[2] }); continue; }
        const qm = /^>\s?(.*)$/.exec(trimmed);
        if (qm) { flushPara(); blocks.push({ type: 'quote', text: qm[1] }); continue; }
        const lm = /^(\s*)([-*•]|\d+[.)])\s+(.+)$/.exec(raw);
        if (lm) {
          flushPara();
          const lastBlock = blocks[blocks.length - 1];
          const indent = Math.min(4, Math.floor(lm[1].replace(/\t/g, '  ').length / 2));
          const item = { marker: lm[2].match(/^\d/) ? lm[2] : '•', text: lm[3], indent };
          if (lastBlock && lastBlock.type === 'list') lastBlock.items.push(item);
          else blocks.push({ type: 'list', items: [item] });
          continue;
        }
        para.push(raw);
      }
      flushPara();
      return blocks;
    }

    function RichText({ text }) {
      const blocks = richTextBlocks(text);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        blocks.map((b, idx) => {
          const key = `b-${idx}`;
          if (b.type === 'hr') return h('div', { key, style: { height: 1, background: T.border, margin: '4px 0' } });
          if (b.type === 'h') {
            return h('div', {
              key,
              style: { fontWeight: 650, fontSize: b.level <= 2 ? 14 : 13, lineHeight: 1.5, marginTop: idx === 0 ? 0 : 3 },
            }, inlineNodes(b.text, key));
          }
          if (b.type === 'quote') {
            return h('div', {
              key,
              style: {
                borderLeft: `3px solid ${T.border2}`, padding: '2px 0 2px 8px', color: T.text2,
                whiteSpace: 'pre-wrap', overflowWrap: 'break-word', fontSize: 12.5, lineHeight: 1.6,
              },
            }, inlineNodes(b.text, key));
          }
          if (b.type === 'list') {
            return h('div', { key, style: { display: 'flex', flexDirection: 'column', gap: 3 } },
              b.items.map((it, j) => h('div', {
                key: `${key}-${j}`,
                style: { display: 'flex', alignItems: 'baseline', gap: 7, paddingLeft: it.indent * 14, minWidth: 0 },
              },
              h('span', { style: { flex: '0 0 auto', color: T.text3, fontSize: 11.5, fontFamily: /^\d/.test(it.marker) ? T.font : T.mono, minWidth: it.marker.length > 1 ? 18 : undefined } }, it.marker),
              h('span', {
                style: { flex: '1 1 auto', minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'break-word', wordBreak: 'break-word', fontSize: 13, lineHeight: 1.62 },
              }, inlineNodes(it.text, `${key}-${j}`)))));
          }
          if (b.type === 'table') {
            const cellStyle = {
              borderBottom: `1px solid ${T.border}`, padding: '5px 8px',
              textAlign: 'left', verticalAlign: 'top', lineHeight: 1.5, overflowWrap: 'break-word',
            };
            return h('div', { key, style: { overflowX: 'auto', maxWidth: '100%', margin: '4px 0', border: `1px solid ${T.border}`, borderRadius: T.radiusSm } },
              h('table', { style: { borderCollapse: 'collapse', width: '100%', fontSize: 12, lineHeight: 1.5 } },
                h('thead', null, h('tr', null, b.head.map((c, ci) => h('th', {
                  key: ci, style: { ...cellStyle, fontWeight: 600, background: T.layer2, borderBottom: `1px solid ${T.border2}`, whiteSpace: 'nowrap' },
                }, inlineNodes(c, `${key}-th${ci}`))))),
                h('tbody', null, b.rows.map((r, ri) => h('tr', { key: ri },
                  r.map((c, ci) => h('td', { key: ci, style: cellStyle }, inlineNodes(c, `${key}-r${ri}c${ci}`))))))));
          }
          return h('div', {
            key,
            style: {
              whiteSpace: 'pre-wrap', overflowWrap: 'break-word', wordBreak: 'break-word',
              fontSize: 13, lineHeight: 1.65, minWidth: 0,
            },
          }, inlineNodes(b.text, key));
        }));
    }
    RichText.__plain = true;

    /** 「谁正在想」占位泡：计时器只更新自己的本地 state，到点重绘不会碰父组件或历史气泡 DOM。 */
    function PendingBubble({ item, color }) {
      const [elapsed, setElapsed] = React.useState(() => Math.max(0, Math.floor((Date.now() - Number(item?.startedAt || Date.now())) / 1000)));
      React.useEffect(() => {
        const timer = setInterval(() => setElapsed((n) => n + 1), 1000);
        return () => clearInterval(timer);
      }, [item?.key]);
      return h('div', {
        'data-mind-pending': item.seatId,
        style: { display: 'flex', gap: 8, alignItems: 'flex-start', minWidth: 0 },
      },
      h(PersonAvatar, { kind: item.avatarKind, color: color || item.color, size: 34 }),
      h('div', { style: { maxWidth: '80%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' } },
          h('span', { style: { color: item.color || color || T.text, fontWeight: 600, fontSize: 12.5 } }, item.authorName || item.seatId),
          item.postLabel ? h('span', { style: { fontSize: 10.5, color: T.text2, background: T.layer2, borderRadius: 999, padding: '0 6px', lineHeight: '18px' } }, item.postLabel) : null,
          item.modelLabel ? h('span', { style: { fontSize: 11, color: T.text3 } }, item.modelLabel) : null),
        h('div', {
          style: {
            background: T.layer1, border: `1px dashed ${T.border2}`, borderRadius: 12,
            padding: '8px 12px', color: T.text2, fontSize: 12.5, lineHeight: 1.6, minWidth: 0, overflowWrap: 'anywhere',
          },
        },
        h('span', null, item.phaseText || '正在组织语言…'),
        h('span', { 'data-mind-pending-elapsed': true, style: { marginLeft: 8, fontSize: 11.5, color: T.text3 } }, `已等 ${elapsed}s`))));
    }

    /** 缺省翻译：查字典 + 替换 {name}；未收录的 key 原样返回，便于断言定位。 */
    function fallback(key, params) {
      const text = DISCUSSION_STRINGS.zh[key] ?? key;
      if (!params) return text;
      return String(text).replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all));
    }

    const ROOM_PROJECT_STATE = { active: '进行中', done: '已完结', cancelled: '已取消' };
    const QUOTE_BTN_STYLE = {
      background: 'transparent', border: 'none', padding: '1px 2px',
      fontSize: 11, color: T.text3, cursor: 'pointer', fontFamily: T.font,
    };

    /** 群聊房间：成员胶囊、房间设置、气泡时间线与底部输入区，读写统一走认证 runBoardAction。 */
    function DiscussionRoom({ data, sessionId, runBoardAction, t }) {
      const translate = typeof t === 'function' ? t : fallback;
      const projects = data?.now?.projects ?? [];
      const orderedProjects = activeFirst(projects);
      const [projectId, setProjectId] = React.useState(() => orderedProjects[0]?.projectId ?? '');
      const [view, setView] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [hint, setHint] = React.useState(null);
      const [draft, setDraft] = React.useState('');
      const [clientId, setClientId] = React.useState(newClientId);
      const [sending, setSending] = React.useState(false);
      const [askSeq, setAskSeq] = React.useState(null);
      const [busyAction, setBusyAction] = React.useState(false);
      const [quoteDraft, setQuoteDraft] = React.useState(null);
      const [checkedSeatIds, setCheckedSeatIds] = React.useState([]);
      const [mention, setMention] = React.useState(null);
      const [mentionIndex, setMentionIndex] = React.useState(0);
      const [openMemberId, setOpenMemberId] = React.useState(null);
      const [personaValues, setPersonaValues] = React.useState({});
      const [modelInputs, setModelInputs] = React.useState({});
      const [settingsOpen, setSettingsOpen] = React.useState(false);
      const [maxHopsInput, setMaxHopsInput] = React.useState(null);
      const [highlightSeq, setHighlightSeq] = React.useState(null);
      const [newBelow, setNewBelow] = React.useState(false);

      const viewJsonRef = React.useRef('');
      const viewRefLastSeq = React.useRef(0);
      const itemsRef = React.useRef([]);
      const listRef = React.useRef(null);
      const inputRef = React.useRef(null);
      const mentionPopupRef = React.useRef(null);
      const stickBottom = React.useRef(true);
      const forceStickRef = React.useRef(true);
      const highlightTimerRef = React.useRef(null);
      const generation = React.useRef(0);
      const inFlightRef = React.useRef(0);
      const currentCtx = React.useRef({ projectId, sessionId });
      currentCtx.current = { projectId, sessionId };

      React.useEffect(() => {
        if (projects.length === 0) { if (projectId) setProjectId(''); return; }
        if (!projects.some((p) => p.projectId === projectId)) setProjectId(orderedProjects[0]?.projectId ?? '');
      }, [projects, projectId]);

      const callBoard = React.useCallback(async (payload) => {
        if (!sessionId || typeof runBoardAction !== 'function') return { ok: false, reason: translate('discussion.noSession') };
        try {
          const result = await runBoardAction(sessionId, { ...payload, session_id: sessionId });
          return result && typeof result === 'object' ? result : { ok: false, reason: '群聊接口没有返回结果' };
        } catch (e) {
          return { ok: false, reason: String(e?.message ?? e) };
        }
      }, [sessionId, runBoardAction, translate]);

      const load = React.useCallback(async (opts) => {
        const quiet = Boolean(opts && typeof opts === 'object' && opts.quiet === true);
        if (!projectId || !sessionId || typeof runBoardAction !== 'function') {
          if (!quiet) setLoading(false);
          return;
        }
        if (inFlightRef.current) return;
        const ticket = ++generation.current;
        const ctxPid = projectId;
        const ctxSid = sessionId;
        inFlightRef.current = ticket;
        const currentAfter = viewRefLastSeq.current || 0;
        if (!quiet) setLoading(true);
        try {
          let result;
          try {
            result = await runBoardAction(sessionId, {
              action: 'discussion_list', project_id: ctxPid, session_id: ctxSid, after: currentAfter,
            });
          } catch (e) {
            result = { ok: false, reason: String(e?.message ?? e) };
          }
          if (generation.current !== ticket || currentCtx.current.projectId !== ctxPid || currentCtx.current.sessionId !== ctxSid) return;
          if (!result || result.ok !== true) {
            setError(String(result?.reason || '读取群聊失败'));
            return;
          }
          const items = Array.isArray(result.items) ? result.items
            : Array.isArray(result.entries) ? result.entries : [];
          const normalized = {
            ...result,
            items,
            members: Array.isArray(result.members) ? result.members : [],
            room: result.room && typeof result.room === 'object' ? result.room : {},
          };
          const json = JSON.stringify(normalized);
          if (json !== viewJsonRef.current) {
            const grew = items.length > itemsRef.current.length && itemsRef.current.length > 0;
            viewJsonRef.current = json;
            itemsRef.current = items;
            viewRefLastSeq.current = Number(result.lastSeq ?? 0) || 0;
            setView(normalized);
            if (!stickBottom.current && grew) setNewBelow(true);
          }
          setError(null);
        } finally {
          if (inFlightRef.current === ticket) {
            inFlightRef.current = 0;
            if (!quiet) setLoading(false);
          }
        }
      }, [projectId, sessionId, runBoardAction]);

      // 换项目 / 换在线根会话：清空旧视图、作废旧请求并释放闸门，立即拉新房间。
      React.useEffect(() => {
        generation.current += 1;
        inFlightRef.current = 0;
        viewJsonRef.current = '';
        viewRefLastSeq.current = 0;
        itemsRef.current = [];
        stickBottom.current = true;
        forceStickRef.current = true;
        setView(null);
        setError(null);
        setNewBelow(false);
        setHighlightSeq(null);
        setOpenMemberId(null);
        setMention(null);
        setQuoteDraft(null);
        setCheckedSeatIds([]);
        setMaxHopsInput(null);
        void load();
        return () => { generation.current += 1; };
      }, [load]);

      React.useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          void load({ quiet: true });
        }, 3000);
        return () => clearInterval(timer);
      }, [load]);

      React.useEffect(() => () => {
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      }, []);

      // 只有贴底（或刚发完言）才吸底；用户上翻看历史时保留滚动位置。
      React.useEffect(() => {
        const el = listRef.current;
        if (!el || !view) return;
        if (stickBottom.current || forceStickRef.current) {
          el.scrollTop = Number(el.scrollHeight) || 0;
          forceStickRef.current = false;
          setNewBelow(false);
        }
      }, [view]);

      // 输入框随内容自动增高（52–180px），无 scrollHeight 的环境静默跳过。
      React.useEffect(() => {
        const el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        const sh = Number(el.scrollHeight) || 0;
        if (sh > 0) el.style.height = `${Math.min(180, Math.max(52, sh))}px`;
      }, [draft, projectId]);

      const handleScroll = () => {
        const el = listRef.current;
        if (!el) return;
        const gap = (Number(el.scrollHeight) || 0) - (Number(el.scrollTop) || 0) - (Number(el.clientHeight) || 0);
        stickBottom.current = gap < 80;
        if (stickBottom.current) setNewBelow(false);
      };

      const scrollToLatest = () => {
        const el = listRef.current;
        stickBottom.current = true;
        if (el) el.scrollTop = Number(el.scrollHeight) || 0;
        setNewBelow(false);
      };

      const members = view?.members ?? [];
      const room = view?.room ?? {};
      const items = view?.items ?? [];
      const projectState = view?.projectState ?? orderedProjects.find((p) => p.projectId === projectId)?.state ?? 'active';
      const readOnly = Boolean(view?.readOnly) || projectState !== 'active';
      const canWrite = Boolean(sessionId && projectId) && !readOnly;
      const nameOfSeat = (sid) => members.find((m) => m.seatId === sid)?.displayName || sid;
      const openMember = members.find((m) => m.seatId === openMemberId) ?? null;
      const mentionCandidates = mention
        ? members.filter((m) => {
          const q = mention.query.toLowerCase();
          if (!q) return Boolean(m.displayName);
          return (m.displayName && String(m.displayName).toLowerCase().includes(q))
            || (m.postLabel && String(m.postLabel).toLowerCase().includes(q))
            || (m.seatId && String(m.seatId).toLowerCase().includes(q));
        }).slice(0, 6)
        : [];

      async function send(silent = false) {
        if (sending || !canWrite) return;
        const body = draft;
        if (!body.trim()) return;
        const ctxPid = projectId;
        const ctxSid = sessionId;
        setSending(true);
        setError(null);
        const payload = {
          action: 'discussion_post',
          project_id: ctxPid,
          session_id: ctxSid,
          body,
          client_id: clientId,
          reply_to_seq: quoteDraft?.seq ?? null,
          ...(checkedSeatIds.length > 0 ? { seat_ids: [...checkedSeatIds] } : {}),
          ...(silent ? { silent: true } : {}),
        };
        const result = await callBoard(payload);
        setSending(false);
        if (currentCtx.current.projectId !== ctxPid || currentCtx.current.sessionId !== ctxSid) return;
        if (!result.ok) { setError(String(result.reason || '发送失败')); return; }
        setDraft('');
        setMention(null);
        setQuoteDraft(null);
        setCheckedSeatIds([]);
        setClientId(newClientId());
        stickBottom.current = true;
        forceStickRef.current = true;
        await load({ quiet: true });
      }

      async function askSeat(item) {
        if (!canWrite || askSeq !== null) return;
        const targetSeq = item.inReplyToSeq ?? item.seq;
        setAskSeq(targetSeq);
        setError(null);
        const result = await callBoard({
          action: 'discussion_reply',
          project_id: projectId,
          seq: targetSeq,
          seat_ids: [item.seatId],
        });
        setAskSeq(null);
        if (!result.ok) { setError(String(result.reason || '请求回应失败')); return; }
        await load({ quiet: true });
      }

      async function stopRoom() {
        if (!canWrite || busyAction) return;
        setBusyAction(true);
        setError(null);
        const result = await callBoard({ action: 'discussion_stop', project_id: projectId });
        setBusyAction(false);
        if (!result.ok) { setError(String(result.reason || '停止失败')); return; }
        await load({ quiet: true });
      }

      async function saveSettings(patch) {
        if (!sessionId || !projectId) return;
        setError(null);
        const result = await callBoard({ action: 'discussion_settings', project_id: projectId, patch });
        if (!result.ok) { setError(String(result.reason || '房间设置保存失败')); return; }
        await load({ quiet: true });
        setMaxHopsInput(null);
      }

      async function saveMember(seatId, patch) {
        if (!sessionId || !projectId) return;
        setError(null);
        const result = await callBoard({
          action: 'discussion_member', project_id: projectId, seat_id: seatId, patch,
        });
        if (!result.ok) { setError(String(result.reason || '成员设置保存失败')); return; }
        await load({ quiet: true });
      }

      const saveModelOverride = (seatId) => {
        const raw = String(modelInputs[seatId] ?? '').trim();
        if (!raw) { void saveMember(seatId, { modelOverride: null }); return; }
        const slash = raw.indexOf('/');
        const provider = slash >= 0 ? raw.slice(0, slash).trim() : '';
        const model = slash >= 0 ? raw.slice(slash + 1).trim() : '';
        if (!provider || !model) {
          setError('模型覆盖请按 provider/model 格式填写（留空则恢复默认模型）。');
          return;
        }
        void saveMember(seatId, { modelOverride: { provider, model } });
      };

      const jumpToQuote = (seq) => {
        if (!Number.isSafeInteger(seq)) return;
        let target = null;
        try { target = listRef.current?.querySelector?.(`[data-seq="${seq}"]`) ?? null; } catch { target = null; }
        if (target) {
          try { target.scrollIntoView?.({ block: 'center' }); } catch { /* 测试环境无滚动 API */ }
        }
        setHighlightSeq(seq);
        setHint(target ? null : `暂时找不到 #${seq} 那条消息（可能不在最近加载的记录里）。`);
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = setTimeout(() => {
          highlightTimerRef.current = null;
          setHighlightSeq(null);
        }, 1500);
      };

      const pickMention = (m) => {
        if (!mention || !m) return;
        const token = draft.slice(mention.start, mention.end);
        if (!token.startsWith('@')) { setMention(null); setMentionIndex(0); return; }
        const insert = `@${m.displayName} `;
        const next = draft.slice(0, mention.start) + insert + draft.slice(mention.end);
        const caret = mention.start + insert.length;
        setDraft(next);
        setMention(null);
        setMentionIndex(0);
        const el = inputRef.current;
        if (el) {
          try {
            el.focus?.();
            if (typeof el.setSelectionRange === 'function') el.setSelectionRange(caret, caret);
            else if ('selectionStart' in el) { el.selectionStart = caret; el.selectionEnd = caret; }
          } catch { /* 忽略不支持选区的环境 */ }
        }
      };

      const handleDraftChange = (e) => {
        const next = e.target.value ?? '';
        const pos = Number.isSafeInteger(e.target.selectionStart) ? e.target.selectionStart : next.length;
        setDraft(next);
        setMentionIndex(0);
        const matched = canWrite ? next.slice(0, pos).match(/(?:^|\s)@([^\s@]{0,20})$/) : null;
        if (matched) setMention({ query: matched[1], start: pos - matched[1].length - 1, end: pos });
        else setMention(null);
      };

      const handleKeyDown = (e) => {
        if (mention && mentionCandidates.length > 0) {
          if (e.key === 'Escape') { e.preventDefault(); setMention(null); setMentionIndex(0); return; }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setMentionIndex((i) => (i + 1) % mentionCandidates.length);
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
            return;
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            pickMention(mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)]);
            return;
          }
        } else if (e.key === 'Escape') {
          setMention(null);
          setMentionIndex(0);
          if (quoteDraft) { setQuoteDraft(null); return; }
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          void send(false);
        }
      };

      const renderQuoteBlock = (q) => q ? h('button', {
        type: 'button', 'data-mind-quote-jump': q.seq, onClick: () => jumpToQuote(q.seq), title: '跳到原消息',
        style: {
          display: 'block', width: '100%', textAlign: 'left', background: 'rgba(127,127,127,0.09)',
          border: 'none', borderLeft: `3px solid ${q.authorName ? T.brand : T.border2}`, borderRadius: 5,
          padding: '4px 8px', marginBottom: 6, fontSize: 12, color: T.text2,
          cursor: 'pointer', fontFamily: T.font, overflowWrap: 'anywhere', lineHeight: 1.5,
        },
      }, `${[`#${q.seq}`, q.authorName].filter(Boolean).join(' ')}：${q.excerpt || `回复 #${q.seq}`}`) : null;

      const renderSegments = (item) => {
        const segs = Array.isArray(item.segments) && item.segments.length > 0
          ? item.segments : [{ type: 'text', text: item.body ?? '' }];
        return segs.map((seg, i) => seg.type === 'code'
          ? h(CodeBlock, { key: i, lang: seg.lang, text: seg.text })
          : h(RichText, { key: i, text: seg.text }));
      };

      const quoteExcerptOf = (item) => String(item.body ?? item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

      const renderItem = (item, index) => {
        const key = item.key ?? `${item.kind}-${item.seq ?? index}`;
        const liBase = {
          key, 'data-seq': item.seq, 'data-mind-room-item': item.kind, listStyle: 'none', minWidth: 0,
        };
        const bubbleOutline = highlightSeq !== null && highlightSeq === item.seq ? `2px solid ${T.brand}` : undefined;
        if (item.kind === 'pending') {
          return h('li', { ...liBase, 'data-mind-pending-row': item.seatId, style: { marginTop: 2 } }, h(PendingBubble, { item, color: item.color || T.brand }));
        }
        if (item.kind === 'pass') {
          return h('li', { ...liBase, style: { textAlign: 'center', fontSize: 11.5, color: T.text3, padding: '0', lineHeight: 1.4 } }, item.text);
        }
        if (item.kind === 'event') {
          return h('li', { ...liBase, style: { textAlign: 'center' } },
            h('span', {
              style: {
                display: 'inline-block', maxWidth: '90%', background: T.layer2, color: T.text3,
                fontSize: 11, borderRadius: 999, padding: '2px 10px', lineHeight: 1.5, overflowWrap: 'anywhere',
              },
            }, item.text));
        }
        if (item.kind === 'user') {
          return h('li', { ...liBase, 'data-highlighted': highlightSeq === item.seq ? 'true' : undefined, style: { display: 'flex', justifyContent: 'flex-end' } },
            h('div', {
              'data-mind-bubble': 'user',
              style: {
                maxWidth: '78%', background: T.brandSoft, color: T.text, border: `1px solid ${T.border}`,
                borderRadius: '14px 14px 4px 14px', padding: '7px 12px 5px', minWidth: 0, boxShadow: T.shadow,
                ...(bubbleOutline ? { outline: bubbleOutline } : {}),
              },
            },
            h('div', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, fontSize: 11, color: T.text3, marginBottom: 3 } },
              h('span', { style: { fontWeight: 500, color: T.text2 } }, '你'),
              h('span', null, ago(item.createdAt))),
            renderQuoteBlock(item.quote),
            renderSegments(item),
            h('div', { style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 2, marginTop: 4 } },
              h(CopyButton, { text: item.body ?? '' }),
              h('button', {
                type: 'button', 'data-mind-quote': item.seq, style: QUOTE_BTN_STYLE,
                onClick: () => setQuoteDraft({ seq: item.seq, authorName: item.authorName || '你', excerpt: quoteExcerptOf(item) }),
              }, '引用'))));
        }
        return h('li', { ...liBase, 'data-highlighted': highlightSeq === item.seq ? 'true' : undefined, style: { display: 'flex', gap: 10, alignItems: 'flex-start' } },
          h('div', { style: { paddingTop: 1, flex: '0 0 auto' } },
            h(PersonAvatar, { kind: item.avatarKind, color: item.color, size: 36 })),
          h('div', { style: { maxWidth: '80%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', minHeight: 18 } },
              h('span', { style: { width: 6, height: 6, borderRadius: 3, background: item.color || T.brand, flex: '0 0 auto' } }),
              h('span', { style: { color: T.text, fontWeight: 650, fontSize: 12.5 } }, item.authorName),
              item.postLabel ? h('span', {
                'data-mind-post-label': true,
                style: { fontSize: 10.5, padding: '0 6px', borderRadius: 5, background: T.layer2, color: T.text2, lineHeight: '18px' },
              }, item.postLabel) : null,
              item.modelLabel ? h('span', { 'data-mind-model-label': true, style: { fontSize: 11, color: T.text3, fontFamily: T.mono } }, item.modelLabel) : null,
              h('span', { style: { fontSize: 11, color: T.text3 } }, ago(item.createdAt))),
            h('div', {
              'data-mind-bubble': 'seat',
              style: {
                background: T.layer1, border: `1px solid ${T.border}`, borderRadius: '4px 14px 14px 14px',
                padding: '8px 12px 5px', color: T.text, minWidth: 0, boxShadow: T.shadow,
                ...(bubbleOutline ? { outline: bubbleOutline } : {}),
              },
            },
            renderQuoteBlock(item.quote),
            renderSegments(item),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, flexWrap: 'wrap' } },
              h(CopyButton, { text: item.body ?? '' }),
              h('button', {
                type: 'button', 'data-mind-quote': item.seq, style: QUOTE_BTN_STYLE,
                onClick: () => setQuoteDraft({ seq: item.seq, authorName: item.authorName, excerpt: quoteExcerptOf(item) }),
              }, '引用'),
              item.seatId ? h('button', {
                type: 'button', 'data-mind-ask-seat': item.seatId, disabled: !canWrite || askSeq !== null,
                onClick: () => askSeat(item),
                style: { ...QUOTE_BTN_STYLE, color: canWrite ? T.brand : T.text3, opacity: !canWrite ? 0.5 : 1 },
              }, askSeq === (item.inReplyToSeq ?? item.seq) ? '请 TA 回应中…' : '再请 TA 说说') : null))));
      };

      const noticeText = String(room.notice ?? '');
      // 人设选项完全来自后端私有卡目录（view.personaOptions），前端不写死任何具体人设角色。
      const personaOptions = [
        ['', '跟随模型'],
        ['general', '通用（不设人设）'],
        ...(Array.isArray(view?.personaOptions) ? view.personaOptions : [])
          .filter((p) => p && p.id && p.id !== 'general')
          .map((p) => [String(p.id), String(p.name || p.id)]),
      ];
      const rawPersonaSel = openMember
        ? (personaValues[openMember.seatId] ?? (openMember.personaOverride ?? ''))
        : '';
      const personaSelectValue = personaOptions.some(([v]) => v === rawPersonaSel) ? rawPersonaSel : '';
      const roomBusy = items.some((i) => i.kind === 'pending') || members.some((m) => m.busy);
      const activeMentionIdx = Math.min(mentionIndex, Math.max(0, mentionCandidates.length - 1));
      const statusLabelMap = { ready: '就绪', active: '在岗', blocked: '受阻', pending: '待复验', unverified: '待校验', archived: '已归档', unknown: '未知' };
      const inputStyle = {
        color: T.text, background: T.bg, border: `1px solid ${T.border2}`, borderRadius: 6,
        padding: '3px 8px', fontFamily: T.font, fontSize: 12, lineHeight: '20px', boxSizing: 'border-box',
      };

      return h('div', {
        'data-mind-discussion-room': projectId || true,
        'aria-label': translate('discussion.tab'),
        style: {
          display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 auto', height: '100%',
          minHeight: 0, minWidth: 0, overflow: 'hidden', boxSizing: 'border-box',
        },
      },
      h('div', {
        style: {
          display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, flexShrink: 0,
          padding: '9px 12px', borderRadius: T.radius, background: T.layer1, border: `1px solid ${T.border}`,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
        h('span', {
          style: {
            width: 28, height: 28, borderRadius: 8, background: T.brandSoft, color: T.brand,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
          },
        }, h(Icon, { name: 'chat', size: 15 })),
        h('label', { style: { display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' } },
          h('select', {
            'aria-label': translate('discussion.project'), 'data-mind-discussion-project': true,
            value: projectId, onChange: (e) => setProjectId(e.target.value),
            style: {
              ...inputStyle, fontWeight: 600, fontSize: 12.5, padding: '4px 9px', borderRadius: 8,
              maxWidth: '100%', cursor: 'pointer',
            },
          }, orderedProjects.map((p) => h('option', { key: p.projectId, value: p.projectId }, `${p.projectId} · ${ROOM_PROJECT_STATE[p.state] ?? p.state}`)))),
        view?.messageCount != null ? h('span', { style: { fontSize: 11.5, color: T.text3 } }, `${view.messageCount} 条发言`) : null,
        h('div', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('button', {
            type: 'button', 'data-mind-room-settings-toggle': true, 'aria-expanded': settingsOpen ? 'true' : 'false',
            onClick: () => setSettingsOpen((v) => !v),
            style: {
              ...QUOTE_BTN_STYLE, fontSize: 12, padding: '4px 8px', borderRadius: 8,
              color: settingsOpen ? T.brand : T.text2, background: settingsOpen ? T.brandSoft : 'transparent',
              border: `1px solid ${settingsOpen ? T.brand : T.border}`,
            },
          }, settingsOpen ? '收起设置' : '房间设置'),
          h(Button, {
            variant: 'secondary', size: 'sm', icon: 'refresh', 'data-mind-room-refresh': true,
            onClick: () => load(), disabled: loading || !projectId || !sessionId,
          }, loading && !view ? translate('discussion.loading') : translate('discussion.refresh')),
          h(Button, {
            variant: roomBusy ? 'danger' : 'ghost', size: 'sm', 'data-mind-room-stop': true,
            onClick: stopRoom, disabled: !canWrite || busyAction || sending,
          }, roomBusy ? '停止发言' : '停止'))),

      members.length > 0 ? h('div', {
        role: 'group', 'aria-label': '房间成员',
        style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 },
      }, members.map((m) => {
        const expanded = openMemberId === m.seatId;
        const reasonsTitle = Array.isArray(m.reasons) && m.reasons.length ? m.reasons.join('；') : m.seatId;
        return h('button', {
          type: 'button', key: m.seatId, 'data-mind-room-member': m.seatId,
          'aria-expanded': expanded ? 'true' : 'false', title: reasonsTitle,
          onClick: () => setOpenMemberId(expanded ? null : m.seatId),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '2px 10px 2px 3px',
            borderRadius: 999, fontSize: 12, lineHeight: '22px', cursor: 'pointer', fontFamily: T.font,
            border: `1px solid ${expanded || m.busy ? T.brand : T.border}`,
            background: expanded ? T.brandSoft : m.busy ? T.brandSoft : T.bg,
            color: T.text, opacity: m.enabled === false ? 0.5 : 1, maxWidth: '100%', transition: 'background 120ms ease',
          },
        },
        h(PersonAvatar, { kind: m.avatarKind, color: m.color, size: 24 }),
        h('span', { style: { fontWeight: 600 } }, m.displayName),
        m.postLabel ? h('span', { style: { fontSize: 11, color: T.text3 } }, m.postLabel) : null,
        m.isAdmin ? h('span', { style: { fontSize: 10.5, color: T.brand, background: T.brandSoft, borderRadius: 4, padding: '0 4px' } }, '接话') : null,
        m.isOwner ? h('span', { style: { fontSize: 10.5, color: T.text2 } }, '负责人') : null,
        m.busy ? h('span', { style: { fontSize: 10.5, color: T.brand, fontWeight: 600 } }, '· 发言中') : null,
        m.ready === false ? h('span', {
          'data-mind-member-warn': m.seatId, title: reasonsTitle,
          style: { width: 6, height: 6, borderRadius: 3, background: T.warn, display: 'inline-block', flex: '0 0 auto' },
        }) : null,
        m.enabled === false ? h('span', { style: { fontSize: 10.5, color: T.text3 } }, '暂停') : null);
      })) : null,

      openMember ? h('div', {
        'data-mind-member-card': openMember.seatId,
        style: {
          display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px',
          borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border2}`, minWidth: 0,
          boxShadow: T.shadow,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: T.text2 } },
        h(PersonAvatar, { kind: openMember.avatarKind, color: openMember.color, size: 26 }),
        h('span', { style: { color: T.text, fontWeight: 650, fontSize: 12.5 } }, openMember.displayName),
        h('span', { style: { fontFamily: T.mono, color: T.text3, fontSize: 11 } }, openMember.seatId),
        h('span', null, `状态：${statusLabelMap[openMember.state] || openMember.state || '未知'}（${openMember.state || 'unknown'}）${openMember.ready === false ? ' · 未就绪' : ''}`),
        h('button', {
          type: 'button', 'aria-label': '收起成员设置', 'data-mind-member-close': true,
          onClick: () => setOpenMemberId(null),
          style: { ...QUOTE_BTN_STYLE, marginLeft: 'auto', fontSize: 14, color: T.text2, padding: '0 4px' },
        }, '×')),
      openMember.reasons?.length ? h('div', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.5 } },
        `最近原因：${openMember.reasons.join('；')}`) : h('div', { style: { fontSize: 11.5, color: T.text3 } }, '最近原因：无'),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
        h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: T.text2 } },
          '人设',
          h('select', {
            'aria-label': '人设', 'data-mind-member-persona': true, value: personaSelectValue,
            onChange: (e) => {
              const v = e.target.value;
              setPersonaValues((cur) => ({ ...cur, [openMember.seatId]: v }));
              void saveMember(openMember.seatId, { personaOverride: v || null });
            },
            style: inputStyle,
          }, personaOptions.map(([value, label]) => h('option', { key: value || 'default', value }, label)))),
        h('input', {
          type: 'text', 'aria-label': '模型覆盖', 'data-mind-member-model': true,
          placeholder: '顶班模型 provider/model（留空保存即恢复默认）',
          value: modelInputs[openMember.seatId] ?? '',
          onChange: (e) => setModelInputs((cur) => ({ ...cur, [openMember.seatId]: e.target.value })),
          onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); saveModelOverride(openMember.seatId); } },
          style: { ...inputStyle, flex: '1 1 240px', minWidth: 150, fontFamily: T.mono, fontSize: 11.5 },
        }),
        h(Button, {
          variant: 'secondary', size: 'sm', 'data-mind-member-model-save': true,
          onClick: () => saveModelOverride(openMember.seatId),
        }, '保存模型'),
        h(Button, {
          variant: openMember.enabled === false ? 'primary' : 'secondary', size: 'sm', 'data-mind-member-toggle-enabled': true,
          onClick: () => saveMember(openMember.seatId, { enabled: !openMember.enabled }),
        }, openMember.enabled === false ? '恢复参与' : '暂停参与')),
      h('div', { style: { fontSize: 11, color: T.text3, lineHeight: 1.5 } },
        '模型顶班在同一会话内切换：换模型后群名与说话人设跟随新模型，前面的聊天记忆保留。')) : null,

      settingsOpen ? h('div', {
        'data-mind-room-settings': true,
        style: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, fontSize: 12, color: T.text2,
          padding: '7px 10px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border}`,
        },
      },
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
        '接话方式',
        h('select', {
          'aria-label': '接话方式', 'data-mind-setting-reply-mode': true, value: room.replyMode ?? 'admin',
          onChange: (e) => void saveSettings({ replyMode: e.target.value }),
          style: inputStyle,
        },
        h('option', { value: 'admin' }, '接话人先接'),
        h('option', { value: 'all' }, '大家依次说'))),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
        '接力上限',
        h('input', {
          type: 'number', min: '1', max: '12', 'aria-label': '接力上限', 'data-mind-setting-max-hops': true,
          value: maxHopsInput ?? String(room.maxHops ?? 4),
          onChange: (e) => {
            const raw = e.target.value;
            setMaxHopsInput(raw);
            const n = Number(raw);
            if (raw !== '' && Number.isInteger(n) && n >= 1 && n <= 12) void saveSettings({ maxHops: n });
          },
          style: { ...inputStyle, width: 64 },
        })),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
        '人设浓度',
        h('select', {
          'aria-label': '人设浓度', 'data-mind-setting-persona-mode': true, value: room.personaMode ?? 'medium',
          onChange: (e) => void saveSettings({ personaMode: e.target.value }),
          style: inputStyle,
        },
        h('option', { value: 'medium' }, '适中'),
        h('option', { value: 'light' }, '淡'),
        h('option', { value: 'off' }, '关闭')))) : null,

      (readOnly || noticeText) ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, fontSize: 11.5 } },
        h('span', { style: { fontSize: 10.5, color: T.text3, flex: '0 0 auto' } }, readOnly ? '状态' : '公告'),
        readOnly ? h('span', { 'data-mind-room-notice': true, style: { fontSize: 11.5, color: T.warn } }, translate('discussion.readOnly'))
          : h('span', {
            'data-mind-room-notice': true, title: noticeText,
            style: { fontSize: 11.5, color: T.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
          }, noticeText.length > 80 ? `${noticeText.slice(0, 80)}…` : noticeText)) : null),

      !sessionId ? h(Banner, { tone: 'warn', role: 'note', style: { flexShrink: 0 } }, translate('discussion.noSession'))
        : !projectId ? h(Banner, { tone: 'neutral', role: 'note', style: { flexShrink: 0 } }, translate('discussion.noProject')) : null,
      error ? h(Banner, { tone: 'danger', role: 'alert', style: { flexShrink: 0 } }, error) : null,
      hint ? h('div', { role: 'status', style: { fontSize: 11.5, color: T.text3, flexShrink: 0 } }, hint) : null,

      h('div', { style: { position: 'relative', minWidth: 0, minHeight: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column' } },
        h('ol', {
          'data-mind-discussion-timeline': true, 'aria-label': translate('discussion.tab'),
          ref: listRef, onScroll: handleScroll,
          style: {
            margin: 0, padding: '14px 14px 12px', listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 12,
            overflowY: 'auto', overscrollBehavior: 'contain', flex: '1 1 auto', minHeight: 180, minWidth: 0,
            background: T.bg, borderRadius: T.radius, border: `1px solid ${T.border}`,
          },
        },
        items.length === 0
          ? h('li', { style: { listStyle: 'none', textAlign: 'center', color: T.text3, fontSize: 12.5, padding: '26px 8px' } },
            loading ? translate('discussion.loading') : readOnly ? translate('discussion.readOnly') : '这个房间还很安静，说第一句话吧。')
          : items.map(renderItem)),
        newBelow ? h('button', {
          type: 'button', 'data-mind-new-below': true, onClick: scrollToLatest,
          style: {
            position: 'absolute', bottom: 12, left: '50%', transform: 'translateX(-50%)',
            padding: '4px 14px', borderRadius: 999, border: `1px solid ${T.brand}`,
            background: T.bg, color: T.brand, fontWeight: 600, fontSize: 11.5, cursor: 'pointer', fontFamily: T.font, boxShadow: T.shadow,
          },
        }, '↓ 有新消息') : null),

      h('div', {
        style: {
          position: 'relative', display: 'flex', flexDirection: 'column', gap: 7, minWidth: 0, flexShrink: 0,
          padding: '9px 12px 10px', borderRadius: T.radius, background: T.layer1, border: `1px solid ${T.border}`,
        },
      },
      quoteDraft ? h('div', {
        'data-mind-quote-draft': true,
        style: {
          display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: T.text2,
          background: T.bg, borderLeft: `3px solid ${T.brand}`, borderRadius: 5, padding: '4px 8px', minWidth: 0,
        },
      },
      h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        `引用 ${quoteDraft.authorName || ''}：${quoteDraft.excerpt || `回复 #${quoteDraft.seq}`}`),
      h('button', {
        type: 'button', 'aria-label': '取消引用', 'data-mind-quote-cancel': true, onClick: () => setQuoteDraft(null),
        style: { ...QUOTE_BTN_STYLE, fontSize: 14, color: T.text2 },
      }, '×')) : null,

      mention && mentionCandidates.length > 0 ? h('div', {
        ref: mentionPopupRef, 'data-mind-mention-popup': true, role: 'listbox',
        onMouseDown: (e) => e.preventDefault(),
        style: {
          position: 'absolute', bottom: '100%', left: 12, right: 12, marginBottom: 6, zIndex: 30,
          display: 'flex', flexDirection: 'column', gap: 2, padding: 5, borderRadius: T.radiusSm,
          background: T.bg, border: `1px solid ${T.border2}`, boxShadow: T.shadow,
          maxHeight: 220, overflowY: 'auto', minWidth: 0, boxSizing: 'border-box',
        },
      }, mentionCandidates.map((m, idx) => h('button', {
        type: 'button', key: m.seatId, role: 'option', 'aria-selected': idx === activeMentionIdx ? 'true' : 'false',
        'data-mind-mention-item': m.seatId,
        onClick: () => pickMention(m),
        onMouseEnter: () => setMentionIndex(idx),
        style: {
          display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', padding: '5px 8px',
          border: 'none', borderRadius: 7, background: idx === activeMentionIdx ? T.brandSoft : 'transparent',
          color: T.text, fontSize: 12.5, cursor: 'pointer', fontFamily: T.font,
        },
      },
      h(PersonAvatar, { kind: m.avatarKind, color: m.color, size: 22 }),
      h('span', { style: { color: T.text, fontWeight: 600 } }, `@${m.displayName}`),
      m.postLabel ? h('span', { style: { fontSize: 11, color: T.text3 } }, m.postLabel) : null,
      m.isAdmin ? h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: T.brand } }, '接话') : null))) : null,

      members.some((m) => m.ready !== false) ? h('div', {
        'data-mind-at-chips': true, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0 },
      },
      h('span', { style: { fontSize: 11, color: T.text3, marginRight: 2 } }, '点名'),
      members.filter((m) => m.ready !== false).map((m) => {
        const on = checkedSeatIds.includes(m.seatId);
        return h('button', {
          type: 'button', key: m.seatId, 'data-mind-at-chip': m.seatId, 'aria-pressed': on ? 'true' : 'false',
          disabled: !canWrite,
          onClick: () => setCheckedSeatIds((cur) => on ? cur.filter((id) => id !== m.seatId) : [...cur, m.seatId]),
          style: {
            padding: '2px 10px', borderRadius: 12, fontSize: 11.5, lineHeight: '18px', fontWeight: on ? 600 : 500,
            cursor: canWrite ? 'pointer' : 'not-allowed', fontFamily: T.font,
            background: on ? T.brandSoft : T.bg, color: on ? T.brand : T.text2,
            border: `1px solid ${on ? T.brand : T.border}`, opacity: canWrite ? 1 : 0.5,
            transition: 'background 120ms ease, color 120ms ease',
          },
        }, `@${m.displayName}`);
      })) : null,

      h('textarea', {
        ref: inputRef,
        'aria-label': translate('discussion.placeholder'), 'data-mind-discussion-input': true,
        value: draft, onChange: handleDraftChange, onKeyDown: handleKeyDown,
        onBlur: (e) => {
          const nextFocus = e.relatedTarget;
          const popup = mentionPopupRef.current;
          if (popup && nextFocus && typeof popup.contains === 'function' && popup.contains(nextFocus)) return;
          setMention(null);
          setMentionIndex(0);
        },
        placeholder: translate('discussion.placeholder'),
        disabled: !canWrite, rows: 2,
        style: {
          resize: 'none', minHeight: 52, maxHeight: 180, width: '100%', boxSizing: 'border-box',
          color: T.text, background: T.bg, border: `1px solid ${T.border2}`,
          borderRadius: 10, padding: '9px 11px', fontFamily: T.font, fontSize: 13, lineHeight: 1.6,
          minWidth: 0,
        },
      }),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
        h(Button, {
          variant: 'primary', size: 'sm', icon: 'send', 'data-mind-discussion-send': true,
          onClick: () => send(false), disabled: !canWrite || !draft.trim() || sending,
          style: { padding: '6px 14px', borderRadius: 9, fontWeight: 600 },
        }, sending ? translate('discussion.sending')
          : checkedSeatIds.length > 0 ? `发送（叫 ${checkedSeatIds.map(nameOfSeat).join('、')} 回应）` : translate('discussion.send')),
        h(Button, {
          variant: 'secondary', size: 'sm', 'data-mind-silent-send': true,
          onClick: () => send(true), disabled: !canWrite || !draft.trim() || sending,
          style: { padding: '6px 11px', borderRadius: 9 },
        }, '仅记录'),
        h('span', { style: { fontSize: 11, color: T.text3, marginLeft: 'auto' } },
          readOnly ? translate('discussion.readOnly')
            : checkedSeatIds.length > 0 ? '只叫勾选成员回应 · 正文 @ 也会识别'
              : 'Enter 发送 · Shift+Enter 换行'))));
    }

    /** 档案列表来自快照。打开档案后才通过认证接口读取候选预览。 */
    function DocsTab({ data, sessionId, runBoardAction, ui, setUi, onRefresh, refreshId }) {
      const docs = (data && data.docs) || { total: 0, recent: [] };
      const patch = (p) => setUi((cur) => ({ ...cur, ...p }));
      const [width, setWidth] = React.useState(1024);
      const rootRef = React.useRef(null);
      React.useEffect(() => {
        const el = rootRef.current;
        if (!el || typeof ResizeObserver !== 'function') return undefined;
        const ro = new ResizeObserver((entries) => {
          const w = entries && entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0;
          if (typeof w === 'number' && w > 0) setWidth(w);
        });
        ro.observe(el);
        return () => { try { ro.disconnect(); } catch { /* 已断开 */ } };
      }, []);
      const narrow = width < 760;

      const run = async (input, okMessage) => {
        if (!sessionId || typeof runBoardAction !== 'function') {
          patch({ error: '当前没有可执行根会话身份的认证通道，操作未发送' });
          return null;
        }
        patch({ busy: true, busyKind: input.action, error: null, notice: null });
        let result;
        try { result = await runBoardAction(sessionId, input); }
        catch (e) { result = { ok: false, reason: String(e?.message ?? e) }; }
        if (!result?.ok) { patch({ busy: false, busyKind: null, error: result?.reason ?? '操作失败' }); return null; }
        patch({ busy: false, busyKind: null, notice: typeof okMessage === 'function' ? okMessage(result) : okMessage });
        return result;
      };
      const openDoc = async (id) => {
        const r = await run({ action: 'doc_get', id }, null);
        if (!r) return;
        patch({
          selectedId: r.doc.id, title: r.doc.title, body: r.doc.body,
          sourceRef: r.doc.sourceRef ?? '', editing: true, revisions: r.revisions ?? [], revisionPreview: null, deleteArmed: false,
        });
      };
      const saveDoc = async () => {
        if (!ui.title.trim() || !ui.body.trim()) { patch({ error: '文档标题和正文都不能为空', notice: null }); return; }
        const r = await run({
          action: 'doc_save', ...(ui.selectedId ? { id: ui.selectedId } : {}),
          title: ui.title, body: ui.body, source_ref: ui.sourceRef || undefined,
          ...(!ui.selectedId ? { scope: ui.scope || 'org' } : {}),
          ...(ui.candidateId ? { candidate_id: ui.candidateId } : {}),
        }, (res) => `文档已保存（${res.action === 'updated' ? '修订' : '新建'}）${res.id}`);
        if (!r) return;
        patch({ selectedId: r.id, editing: true, candidateId: null });
        onRefresh?.();
      };
      const viewRevision = async (revId) => {
        const r = await run({ action: 'doc_revision_get', id: ui.selectedId, revision_id: revId }, null);
        if (r?.revision) patch({ revisionPreview: r.revision });
      };
      const restoreRevision = async (revId) => {
        const restored = await run({ action: 'doc_restore', id: ui.selectedId, revision_id: revId }, null);
        if (!restored) return;
        const got = await run({ action: 'doc_get', id: ui.selectedId }, null);
        patch({
          title: got?.doc?.title ?? ui.title, body: got?.doc?.body ?? ui.body,
          sourceRef: got?.doc?.sourceRef ?? '', revisions: got?.revisions ?? ui.revisions,
          revisionPreview: null, notice: `已恢复到历史版本 #${revId}（恢复前的内容已存入修订记录）`,
        });
        onRefresh?.();
      };
      const dismissCandidate = async (candidateId) => {
        const r = await run({ action: 'doc_candidate_resolve', id: candidateId, status: 'dismissed' }, '已忽略该归档候选');
        if (r) onRefresh?.();
      };
      const prepareCandidateNew = async (candidateId) => {
        const r = await run({ action: 'doc_candidate_prepare', id: candidateId }, null);
        if (!r) return;
        patch({
          selectedId: null, title: r.title ?? '', body: r.body ?? '', sourceRef: r.sourceRef ?? '',
          scope: 'org', revisions: [], candidateId, revisionPreview: null, deleteArmed: false,
          editing: true, error: null,
          notice: '已从会话记录提取可编辑草稿；整理后点「保存文档」，该候选自动标记为已归档',
        });
      };
      const deleteDocNow = async () => {
        if (!ui.selectedId) return;
        const r = await run({ action: 'doc_delete', id: ui.selectedId },
          (res) => `已删除文档《${res.title ?? ui.title}》；删除前内容已保留审计快照 #${res.backupRevisionId ?? ''}`);
        if (!r) return;
        patch({
          selectedId: null, title: '', body: '', sourceRef: '', revisions: [], revisionPreview: null,
          candidateId: null, editing: false, deleteArmed: false,
        });
        onRefresh?.();
      };
      const q = String(ui.query ?? '').trim().toLowerCase();
      const recent = docs.recent.filter((d) => !q || String(d.title).toLowerCase().includes(q) || String(d.scope).toLowerCase().includes(q));
      const [preview, setPreview] = React.useState(null);
      const cards = docs.candidates ?? [];
      const ids = cards.map((c) => c.id).join(',');
      React.useEffect(() => {
        if (!ids || !sessionId || !runBoardAction) return;
        let active = true;
        runBoardAction(sessionId, { action: 'doc_candidate_list' }).then((r) => {
          if (!active) return;
          if (r.ok) setPreview({ sessionId, ids, candidates: r.candidates });
          else setPreview({ sessionId, ids, error: r.reason || '候选预览读取失败' });
        });
        return () => { active = false; };
      }, [ids, sessionId, runBoardAction, refreshId]);
      const current = preview?.sessionId === sessionId && preview?.ids === ids ? preview : null;
      const candidates = current?.candidates ?? cards;

      const feedback = ((narrow && ui.editing) || ui.error || ui.notice || current?.error) ? h('div', {
        style: { flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 6, background: T.bg, borderRadius: T.radiusSm },
      },
      narrow && ui.editing ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h(Button, { variant: 'secondary', size: 'sm', 'data-mind-doc-back': true, onClick: () => patch({ editing: false, error: null, deleteArmed: false }) }, '← 返回列表')) : null,
      ui.error ? h(Banner, { tone: 'danger', role: 'alert' }, ui.error) : null,
      ui.notice ? h(Banner, { tone: 'success', role: 'status' }, ui.notice) : null,
      current?.error ? h(Banner, { tone: 'danger', role: 'alert' }, current.error) : null) : null;

      const candidatesBlock = candidates.length > 0 ? h(Panel, {
        title: '待归档候选', icon: 'spark',
        style: { flexShrink: 0, minHeight: 0, background: T.bg },
        subtitle: `${candidates.length} 条来自会话的归档提醒 · 「据此新建」会提取草稿但不会自动保存`,
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 170, overflowY: 'auto', overscrollBehavior: 'contain', scrollbarWidth: 'thin' } }, ...candidates.map((c) => h(Card, {
        key: c.id, 'data-mind-doc-candidate': c.id,
        style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '9px 12px' },
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, flex: '1 1 220px', minWidth: 0 } },
        h('span', { style: { fontSize: 12.5, color: T.text, lineHeight: 1.55, fontWeight: c.title ? 600 : 400, overflowWrap: 'anywhere' } }, c.title || c.reason || '会话可能值得归档'),
        c.excerpt ? h('span', { style: { fontSize: 11.5, color: T.text2, lineHeight: 1.5, overflowWrap: 'anywhere' } }, `${String(c.excerpt).replace(/\s+/g, ' ').trim().slice(0, 120)}${String(c.excerpt).length > 120 ? '…' : ''}`) : null,
        c.title && c.reason ? h('span', { style: { fontSize: 11, color: T.text3 } }, c.reason) : null,
        h('span', { style: { fontSize: 11, color: T.text3 } }, ago(c.createdAt))),
      h(Button, {
        variant: 'primary', size: 'sm', icon: 'folder', 'data-mind-doc-candidate-new': c.id, disabled: Boolean(ui.busy),
        onClick: () => prepareCandidateNew(c.id),
      }, '据此新建'),
      h(Button, {
        variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-doc-candidate-dismiss': c.id, disabled: Boolean(ui.busy),
        onClick: () => dismissCandidate(c.id),
      }, '忽略'))))) : null;

      const listPanel = h(Panel, {
        title: '档案', icon: 'folder',
        style: { flex: '1 1 auto', minHeight: 0, minWidth: 0, background: T.bg },
        subtitle: `${docs.total} 篇 · 列最近 ${docs.recent.length} 篇`,
        actions: h(Button, {
          variant: 'primary', size: 'sm', icon: 'spark', 'data-mind-doc-new': true,
          onClick: () => patch({
            selectedId: null, title: '', body: '', sourceRef: '', scope: 'org', revisions: [],
            candidateId: null, revisionPreview: null, deleteArmed: false,
            editing: true, error: null, notice: '新建文档：填写标题和正文后保存',
          }),
        }, '新建文档'),
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0, padding: '6px 10px', borderRadius: T.radiusSm, background: T.layer1, border: `1px solid ${T.border2}` } },
        h(Icon, { name: 'search', size: 14, style: { color: T.text3 } }),
        h('input', {
          type: 'search', 'data-mind-doc-search': true, value: ui.query ?? '', placeholder: '筛选标题 / 范围…',
          onChange: (e) => patch({ query: e.target.value }),
          style: { flex: '1 1 auto', minWidth: 0, border: 'none', outline: 'none', background: 'transparent', color: T.text, fontFamily: T.font, fontSize: 12.5 },
        })),
      recent.length === 0
        ? h(Empty, { icon: 'folder' }, docs.total === 0 ? '还没有档案。点「新建文档」或在对话里用 document 写入。' : '当前筛选没有文档，换个关键字试试。')
        : h('div', {
          'data-mind-doc-list-scroll': true, title: narrow ? undefined : '列表内滚动查看更多文档',
          style: { display: 'flex', flexDirection: 'column', gap: 8, flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', scrollbarWidth: 'thin', paddingRight: 4 },
        }, recent.map((d) => h(Card, {
          key: d.id, 'data-mind-doc-item': d.id,
          style: {
            display: 'flex', flexDirection: 'column', gap: 5, padding: '10px 12px', cursor: 'pointer',
            borderColor: ui.selectedId === d.id ? T.brand : T.border,
          },
          onClick: () => openDoc(d.id),
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
          h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.title),
          ui.selectedId === d.id ? h(Badge, { tone: 'brand' }, '编辑中') : null),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 11.5, color: T.text3 } },
          h('span', { style: { fontFamily: T.mono, fontSize: 11, overflowWrap: 'anywhere' } }, d.scope),
          h('span', null, `· ${d.owner}`),
          h('span', { style: { marginLeft: 'auto' } }, ago(d.updatedAt)))))));

      const editorPanel = h(Panel, {
        title: ui.editing ? (ui.selectedId ? '编辑文档' : '新建文档') : '文档详情', icon: 'folder',
        style: { flex: '1 1 auto', minHeight: 0, minWidth: 0, background: T.bg },
        subtitle: ui.editing ? '保存时旧版本写入修订记录，id/owner/scope 不变' : '从左侧选一篇文档查看或编辑',
      },
      h('div', {
        'data-mind-doc-editor-scroll': true,
        style: { display: 'flex', flexDirection: 'column', gap: 10, flex: '1 1 auto', minHeight: 0, minWidth: 0 },
      },
      !ui.editing
        ? h(Empty, { icon: 'folder' }, narrow ? '点「新建文档」开始写一篇档案。' : '从左侧选一篇文档查看或编辑。')
        : h(Card, {
          'data-mind-doc-editor-card': true,
          style: { display: 'flex', flexDirection: 'column', gap: 9, flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overscrollBehavior: 'contain', scrollbarWidth: 'thin' },
        },
          !ui.selectedId ? h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3, flexShrink: 0 } }, '作用域（新文档）',
            h('input', {
              'data-mind-doc-scope': true, value: ui.scope ?? 'org', disabled: Boolean(ui.busy),
              onChange: (e) => patch({ scope: e.target.value }),
              placeholder: 'org | project:<id> | seat:<project>/<seat> | post:<post_id>',
              style: { color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '7px 10px', fontFamily: T.mono, fontSize: 12 },
            })) : null,
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3, flexShrink: 0 } }, '标题',
            h('input', {
              'data-mind-doc-title': true, value: ui.title, disabled: Boolean(ui.busy),
              onChange: (e) => patch({ title: e.target.value }),
              style: { color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '7px 10px', fontFamily: T.font, fontSize: 13, fontWeight: 600 },
            })),
          h('label', {
            style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3, flex: '1 1 auto', minHeight: narrow ? 180 : 120 },
          }, `正文${ui.body ? ` · ${ui.body.length} 字符` : ''}`,
            h('textarea', {
              'data-mind-doc-body': true, rows: 14, value: ui.body, disabled: Boolean(ui.busy),
              onChange: (e) => patch({ body: e.target.value }),
              placeholder: '在这里直接编辑文档正文…',
              style: { resize: narrow ? 'vertical' : 'none', flex: '1 1 auto', minHeight: narrow ? 180 : 120, boxSizing: 'border-box', width: '100%', color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '10px 12px', fontFamily: T.font, fontSize: 13, lineHeight: 1.65 },
            })),
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3, flexShrink: 0 } }, '来源定位（可选）',
            h('input', {
              'data-mind-doc-source': true, value: ui.sourceRef, disabled: Boolean(ui.busy),
              onChange: (e) => patch({ sourceRef: e.target.value }),
              style: { color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '7px 10px', fontFamily: T.mono, fontSize: 12 },
            })),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flexShrink: 0 } },
            h(Button, {
              variant: 'primary', size: 'sm', icon: 'check', 'data-mind-doc-save': true,
              disabled: Boolean(ui.busy), onClick: saveDoc,
            }, ui.busyKind === 'doc_save' ? '保存中…' : (ui.busy ? '处理中…' : '保存文档')),
            ui.selectedId ? h(Button, {
              variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-doc-delete': true,
              disabled: Boolean(ui.busy), onClick: () => patch({ deleteArmed: true }),
            }, '删除文档') : null,
            ui.selectedId && Array.isArray(ui.revisions) && ui.revisions.length > 0
              ? h('span', { style: { fontSize: 11.5, color: T.text3 } }, `已有 ${ui.revisions.length} 个历史版本`)
              : null),
          ui.deleteArmed && ui.selectedId ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusSm, background: T.dangerSoft, border: `1px solid ${T.danger}` } },
            h('div', { style: { fontSize: 12, color: T.text, lineHeight: 1.6 } }, `确认删除文档《${ui.title}》？删除前当前内容会保留为审计修订快照，删除后看板不再显示，且不可从此处恢复。`),
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h(Button, {
                variant: 'danger', size: 'sm', icon: 'x', 'data-mind-doc-delete-confirm': true,
                disabled: Boolean(ui.busy), onClick: deleteDocNow,
              }, ui.busy ? '删除中…' : '确认删除'),
              h(Button, {
                variant: 'secondary', size: 'sm', 'data-mind-doc-delete-cancel': true,
                disabled: Boolean(ui.busy), onClick: () => patch({ deleteArmed: false }),
              }, '取消'))) : null,
          ui.selectedId && Array.isArray(ui.revisions) && ui.revisions.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, paddingTop: 6, borderTop: `1px solid ${T.border}`, flexShrink: 0 } },
            h('div', { style: { fontSize: 11.5, color: T.text3, fontWeight: 500 } }, '历史版本'),
            ...ui.revisions.slice(0, 6).map((rev) => h('div', { key: rev.id, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: T.text2 } },
              h('span', { style: { flex: '1 1 160px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `#${rev.id} · ${rev.title} · ${ago(rev.replacedAt)}`),
              h(Button, {
                variant: 'ghost', size: 'sm', 'data-mind-doc-revision-view': rev.id, disabled: Boolean(ui.busy),
                onClick: () => viewRevision(rev.id),
              }, '查看'),
              h(Button, {
                variant: 'secondary', size: 'sm', 'data-mind-doc-revision-restore': rev.id, disabled: Boolean(ui.busy),
                onClick: () => restoreRevision(rev.id),
              }, '恢复')))) : null,
          ui.revisionPreview ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, marginTop: 4, padding: '9px 11px', borderRadius: T.radiusSm, background: T.layer2, border: `1px solid ${T.warn}` } },
            h('div', { style: { fontSize: 11.5, color: T.warn, fontWeight: 500 } }, `历史版本 #${ui.revisionPreview.id} · ${ui.revisionPreview.title}`),
            h('div', { style: { fontSize: 12, color: T.text2, lineHeight: 1.6, whiteSpace: 'pre-wrap', maxHeight: 220, overflowY: 'auto', overflowWrap: 'anywhere' } }, ui.revisionPreview.body)) : null)));

      return h('div', { ref: rootRef, 'data-mind-docs-root': true, style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0, minHeight: 0, flex: '1 1 auto', height: '100%', boxSizing: 'border-box' } },
        feedback,
        candidatesBlock,
        narrow
          ? (ui.editing ? editorPanel : listPanel)
          : h('div', { 'data-mind-docs-grid': true, style: { flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(260px, 340px) minmax(0, 1fr)', gap: 14 } }, listPanel, editorPanel));
    }

    function skillStatusTone(status) {
      if (status === 'accepted') return 'success';
      if (status === 'rejected') return 'neutral';
      return 'warn';
    }

    /** 技能：内建只读 + 用户草稿增删改/导出 + 岗位/席位装载卸载。 */
    function SkillsTab({ data, sessionId, runBoardAction, ui, setUi, onRefresh }) {
      const meta = (data && data.skills) || { builtins: [], drafts: [] };
      const posts = (data && data.people && data.people.posts) || [];
      const seats = (data && data.people && data.people.seats) || [];
      const patch = (p) => setUi((cur) => ({ ...cur, ...p }));
      const run = async (input, okMessage) => {
        if (!sessionId || typeof runBoardAction !== 'function') {
          patch({ error: '当前没有可执行 Host 命令的根会话，操作未发送' });
          return null;
        }
        patch({ busy: true, error: null, notice: null });
        let result;
        try { result = await runBoardAction(sessionId, input); }
        catch (e) { result = { ok: false, reason: String(e?.message ?? e) }; }
        if (!result?.ok) { patch({ busy: false, error: result?.reason ?? '操作失败' }); return null; }
        patch({ busy: false, notice: typeof okMessage === 'function' ? okMessage(result) : okMessage });
        return result;
      };
      const openSkill = async (id) => {
        const r = await run({ action: 'skill_get', id }, null);
        if (!r) return;
        patch({ selectedId: r.id, isNew: false, name: r.name, description: r.description, content: r.content, forceExportArmed: false, deleteArmed: false });
      };
      const newSkill = () => patch({
        selectedId: null, isNew: true, name: '', description: '',
        content: '## 什么时候用\n\n## 怎么做\n1. ',
        forceExportArmed: false, deleteArmed: false,
        error: null, notice: '新建技能草稿：保存后还需导出才会写入 ~/.dsh/skills',
      });
      const saveSkill = async () => {
        const r = await run({
          action: 'skill_save', ...(ui.selectedId ? { id: ui.selectedId } : {}),
          name: ui.name, description: ui.description, content: ui.content,
        }, (res) => `技能草稿已保存：${res.name}${res.action === 'updated' && res.syncedFile ? '（已同步更新 SKILL.md 并备份旧版）' : '（草稿未安装；点导出后宿主重载生效）'}`);
        if (!r) return;
        patch({ selectedId: r.id, isNew: false });
        onRefresh?.();
      };
      const saveAndExportSkill = async () => {
        const saved = await run({
          action: 'skill_save', ...(ui.selectedId ? { id: ui.selectedId } : {}),
          name: ui.name, description: ui.description, content: ui.content,
        }, (res) => `技能已保存：${res.name}`);
        if (!saved) return;
        patch({ selectedId: saved.id, isNew: false });
        if (saved.syncedFile) { onRefresh?.(); return; }
        const exported = await run({ action: 'skill_export', id: saved.id },
          (res) => `已导出 ${res.name} 到 ${res.file}；宿主重载后生效`);
        if (exported) onRefresh?.();
      };
      const exportSkill = async (force = false) => {
        if (!ui.selectedId) { patch({ error: '先保存草稿再导出', notice: null }); return; }
        const r = await run({ action: 'skill_export', id: ui.selectedId, ...(force ? { force: true } : {}) }, (res) => `已导出到 ${res.file}；宿主重载后生效`);
        if (r) onRefresh?.();
      };
      const deleteSkill = async () => {
        if (!ui.selectedId) return;
        const r = await run({ action: 'skill_delete', id: ui.selectedId }, (res) => `已删除技能 ${res.name}${res.removedFile ? '（旧文件已备份）' : ''}`);
        if (!r) return;
        patch({ selectedId: null, isNew: false, name: '', description: '', content: '', forceExportArmed: false, deleteArmed: false });
        onRefresh?.();
      };
      const postSkill = async (postId, name, mount) => {
        const r = await run({
          action: mount ? 'post_skill_mount' : 'post_skill_unmount', post_id: postId, name,
        }, (res) => `${mount ? '已装载到岗位 ' : '已从岗位 '}${postId}${mount ? '：' : ' 卸载：'}${name}`);
        if (r) onRefresh?.();
      };
      const seatSkill = async (seatId, name, mount) => {
        const r = await run({
          action: mount ? 'seat_skill_mount' : 'seat_skill_unmount', seat_id: seatId, name,
        }, (res) => `${mount ? '已为席位装载 ' : '已为席位卸载 '}${res.seatId ?? seatId}：${name}`);
        if (r) onRefresh?.();
      };
      const importExternal = async (name) => {
        const r = await run({ action: 'skill_import', name }, (res) => `已将外部技能 ${res.name} 纳入管理（已导出状态）`);
        if (r) onRefresh?.();
      };
      const pendingDrafts = meta.drafts.filter((d) => d.status !== 'accepted');
      const exportedSkills = meta.drafts.filter((d) => d.status === 'accepted');
      const externalSkills = Array.isArray(meta.external) ? meta.external : [];
      const skillRow = (d) => h(Card, {
        key: d.id, 'data-mind-skill-item': d.id,
        style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', cursor: 'pointer', borderColor: ui.selectedId === d.id ? T.brand : T.border },
        onClick: () => openSkill(d.id),
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
        h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text, flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.name),
        h(Badge, { tone: skillStatusTone(d.status) }, d.status === 'draft' ? '草稿（未安装）' : d.status === 'accepted' ? '已导出' : '已拒绝')),
      h('div', { style: { fontSize: 11.5, color: T.text2, lineHeight: 1.55 } }, d.description),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        d.status !== 'accepted' ? h(Button, {
          variant: 'secondary', size: 'sm', icon: 'check', 'data-mind-skill-export': d.id,
          disabled: Boolean(ui.busy), onClick: (e) => { if (e?.stopPropagation) e.stopPropagation(); patch({ selectedId: d.id }); run({ action: 'skill_export', id: d.id }, (res) => `已导出 ${res.name} 到 ${res.file}；宿主重载后生效`).then((r) => { if (r) onRefresh?.(); }); },
        }, '导出') : null,
        h(Button, {
          variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-skill-delete': d.id,
          disabled: Boolean(ui.busy), onClick: (e) => { if (e?.stopPropagation) e.stopPropagation(); patch({ selectedId: d.id }); run({ action: 'skill_delete', id: d.id }, (res) => `已删除技能 ${res.name}${res.removedFile ? '（旧文件已备份）' : ''}`).then((r) => { if (r) { patch({ selectedId: null, isNew: false, name: '', description: '', content: '' }); onRefresh?.(); } }); },
        }, '删除')));

      const knownSkillNames = [...new Set([
        ...meta.builtins.map((x) => x.name),
        ...meta.drafts.map((d) => d.name),
        ...externalSkills.map((x) => x.name),
        ...posts.flatMap((p) => (Array.isArray(p.skills) ? p.skills : [])),
        ...seats.flatMap((x) => (Array.isArray(x.effectiveSkills) ? x.effectiveSkills : [])),
        ...seats.flatMap((x) => (Array.isArray(x.skillOverrides) ? x.skillOverrides.map((o) => o.name) : [])),
      ].filter(Boolean))];
      const hasFeedback = Boolean(ui.error || ui.notice);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 } },
        h('datalist', { id: 'mind-skill-name-list' }, knownSkillNames.map((n) => h('option', { key: n, value: n }))),
        hasFeedback ? h('div', { style: { position: 'sticky', top: 0, zIndex: 5, display: 'flex', flexDirection: 'column', gap: 8 } },
          ui.error ? h(Banner, { tone: 'danger', role: 'alert' }, ui.error) : null,
          ui.notice ? h(Banner, { tone: 'success', role: 'status' }, ui.notice) : null) : null,
        h(Panel, { title: '内建技能', icon: 'shield', subtitle: '随插件代码注册，每个用户都有；只读，不可改删' },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, meta.builtins.map((s) => h(Card, {
            key: s.name, style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 12px' },
          },
          h(Badge, { tone: 'brand' }, s.name),
          h('span', { style: { fontSize: 12, color: T.text2, flex: '1 1 220px', minWidth: 0, lineHeight: 1.55 } }, s.description),
          h(Badge, { tone: 'neutral' }, '只读'))))),

        externalSkills.length > 0 ? h(Panel, {
          title: '宿主技能目录中的其他技能', icon: 'folder',
          subtitle: `${externalSkills.length} 个已有 SKILL.md · 纳入管理后可在技能库编辑/删除，不会重复写文件`,
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, ...externalSkills.map((s) => h(Card, {
          key: `${s.dirName}:${s.name}`, style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 12px' },
        },
        h(Badge, { tone: 'brand' }, s.name),
        h('span', { style: { fontSize: 12, color: T.text2, flex: '1 1 220px', minWidth: 0, lineHeight: 1.55 } }, s.description || '（无 description）'),
        h('span', { style: { fontSize: 11, color: T.text3, fontFamily: T.mono } }, `${s.bytes} B`),
        s.imported
          ? h(Badge, { tone: 'success' }, '已纳入管理')
          : h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-skill-import': s.name, disabled: Boolean(ui.busy),
            onClick: () => importExternal(s.name),
          }, '纳入管理'))))) : null,

        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 14, alignItems: 'start' } },
          h(Panel, {
            title: '技能库', icon: 'memory',
            subtitle: `${pendingDrafts.length} 条草稿（未安装） · ${exportedSkills.length} 条已导出（已安装到宿主技能目录，重载后生效）`,
            actions: h(Button, { variant: 'primary', size: 'sm', icon: 'spark', 'data-mind-skill-new': true, onClick: newSkill }, '新建技能'),
          },
          pendingDrafts.length === 0
            ? h(Empty, { icon: 'memory' }, '没有未安装的技能草稿。点「新建技能」手动写一张，或在对话里用 skill_mine 沉淀。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, ...pendingDrafts.map(skillRow)),
          exportedSkills.length > 0
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 6 } },
              h('div', { style: { fontSize: 11.5, color: T.text3, fontWeight: 500, letterSpacing: 0.2 } }, '已导出技能'),
              ...exportedSkills.map(skillRow))
            : null),

          h(Panel, {
            title: ui.isNew ? '新建技能' : (ui.selectedId ? '编辑技能草稿' : '技能编辑'), icon: 'memory',
            subtitle: 'API 格式：front matter 含 name/description，正文写清步骤与边界；已导出技能保存时会备份并同步文件',
          },
          !ui.isNew && !ui.selectedId
            ? h(Empty, { icon: 'memory' }, '从左侧选一条草稿编辑，或点「新建技能」。')
            : h(Card, { style: { display: 'flex', flexDirection: 'column', gap: 9 } },
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3 } }, '技能名（kebab-case）',
                h('input', {
                  'data-mind-skill-name': true, value: ui.name, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ name: e.target.value }),
                  style: { color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '7px 10px', fontFamily: T.mono, fontSize: 12 },
                })),
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3 } }, '描述（什么时候加载它）',
                h('input', {
                  'data-mind-skill-description': true, value: ui.description, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ description: e.target.value }),
                  style: { color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '7px 10px', fontFamily: T.font, fontSize: 12.5 },
                })),
              h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text3 } }, '技能正文 / SKILL.md',
                h('textarea', {
                  'data-mind-skill-content': true, rows: 14, value: ui.content, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ content: e.target.value }),
                  placeholder: '正文（以 --- front matter 开头则原样保存；否则服务端自动补 name/description）',
                  style: { resize: 'vertical', minHeight: 240, color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '10px 12px', fontFamily: T.mono, fontSize: 12, lineHeight: 1.65 },
                })),
              h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-skill-save': true, disabled: Boolean(ui.busy), onClick: saveSkill }, ui.busy ? '保存中…' : '保存草稿'),
                h(Button, { variant: 'primary', size: 'sm', icon: 'send', 'data-mind-skill-save-export': true, disabled: Boolean(ui.busy), onClick: saveAndExportSkill }, '保存并导出'),
                h(Button, { variant: 'secondary', size: 'sm', icon: 'send', 'data-mind-skill-export-current': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => exportSkill(false) }, '导出到宿主技能目录'),
                h(Button, { variant: 'ghost', size: 'sm', icon: 'send', 'data-mind-skill-export-force': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => patch({ forceExportArmed: true, deleteArmed: false, error: null }) }, '强制导出（覆盖文件）'),
                h(Button, { variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-skill-delete-current': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => patch({ deleteArmed: true, forceExportArmed: false, error: null }) }, '删除草稿/技能')),
              ui.forceExportArmed && ui.selectedId ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 7, padding: '9px 11px', borderRadius: T.radiusSm, background: T.warnSoft, border: `1px solid ${T.warn}` } },
                h('div', { style: { fontSize: 12, color: T.text, lineHeight: 1.6 } }, `确认强制覆盖导出 ${ui.name || ''}？已有同名 SKILL.md 会被覆盖（服务端先备份旧文件）。`),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h(Button, { variant: 'danger', size: 'sm', 'data-mind-skill-export-force-confirm': true, disabled: Boolean(ui.busy), onClick: () => { exportSkill(true).then(() => patch({ forceExportArmed: false })); } }, '确认覆盖导出'),
                  h(Button, { variant: 'secondary', size: 'sm', 'data-mind-skill-export-force-cancel': true, disabled: Boolean(ui.busy), onClick: () => patch({ forceExportArmed: false }) }, '取消'))) : null,
              ui.deleteArmed && ui.selectedId ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 7, padding: '9px 11px', borderRadius: T.radiusSm, background: T.dangerSoft, border: `1px solid ${T.danger}` } },
                h('div', { style: { fontSize: 12, color: T.text, lineHeight: 1.6 } }, `确认删除技能草稿/技能 ${ui.name || ''}？（导出文件先备份；被岗位引用的删除可能被拒）`),
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                  h(Button, { variant: 'danger', size: 'sm', 'data-mind-skill-delete-confirm': true, disabled: Boolean(ui.busy), onClick: () => { deleteSkill(); } }, '确认删除'),
                  h(Button, { variant: 'secondary', size: 'sm', 'data-mind-skill-delete-cancel': true, disabled: Boolean(ui.busy), onClick: () => patch({ deleteArmed: false }) }, '取消'))) : null))),

        h(Panel, { title: '岗位技能装载', icon: 'shield', subtitle: '岗位卡 ## 技能 是默认清单；改动会写回岗位卡并立即重扫，影响该岗位所有未覆盖的席位' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('datalist', { id: 'mind-post-id-list' }, posts.map((p) => h('option', { key: p.postId, value: p.postId }))),
            h('input', { 'data-mind-post-id': true, list: 'mind-post-id-list', value: ui.postId, placeholder: '岗位 id', onChange: (e) => patch({ postId: e.target.value }),
              style: { width: 140, color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '5px 8px', fontFamily: T.mono, fontSize: 12 } }),
            h('input', { 'data-mind-post-skill': true, list: 'mind-skill-name-list', value: ui.postSkill, placeholder: '技能 id', onChange: (e) => patch({ postSkill: e.target.value }),
              style: { width: 170, color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '5px 8px', fontFamily: T.mono, fontSize: 12 } }),
            h(Button, { variant: 'primary', size: 'sm', 'data-mind-post-mount': true, disabled: Boolean(ui.busy) || !ui.postId.trim() || !ui.postSkill.trim(), onClick: () => postSkill(ui.postId.trim(), ui.postSkill.trim(), true) }, '装载到岗位'),
            h(Button, { variant: 'secondary', size: 'sm', 'data-mind-post-unmount': true, disabled: Boolean(ui.busy) || !ui.postId.trim() || !ui.postSkill.trim(), onClick: () => postSkill(ui.postId.trim(), ui.postSkill.trim(), false) }, '从岗位卸载')),
          posts.length === 0
            ? h(Empty, { icon: 'shield' }, '还没有岗位卡。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, posts.map((p) => h(Card, {
              key: p.postId, 'data-mind-post-skill-row': p.postId, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 12px' },
            },
            h('span', { style: { fontFamily: T.mono, fontSize: 12, color: T.text, fontWeight: 600 } }, p.postId),
            h(Badge, { tone: p.status === 'ok' ? 'success' : 'danger' }, p.status === 'ok' ? '岗位卡正常' : '岗位卡无效'),
            h(Button, { variant: 'ghost', size: 'sm', 'data-mind-post-pick': p.postId, 'aria-label': `选择岗位 ${p.postId}`, onClick: () => patch({ postId: p.postId }) }, '选择'),
            (p.skills || []).length === 0 ? h('span', { style: { fontSize: 11.5, color: T.text3 } }, '未引用技能')
              : (p.skills || []).map((s) => h('span', { key: s, style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 6px 1px 9px', borderRadius: 999, background: T.brandSoft, color: T.brand, fontSize: 11.5 } },
                s, h('button', {
                  type: 'button', 'aria-label': `从岗位 ${p.postId} 卸载技能 ${s}`, 'data-mind-post-skill-remove': `${p.postId}:${s}`,
                  disabled: Boolean(ui.busy), onClick: () => postSkill(p.postId, s, false),
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 2px', fontSize: 12, lineHeight: 1 },
                }, '×'))))))),

        h(Panel, { title: '席位技能覆盖', icon: 'people', subtitle: '有效技能 =（岗位技能 ∪ 席位追加）− 席位停用；只影响该席位，不修改岗位卡' },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('datalist', { id: 'mind-seat-id-list' }, seats.map((x) => h('option', { key: x.seatId, value: x.seatId }, `${x.project}/${x.seatId}`))),
            h('input', { 'data-mind-seat-id': true, list: 'mind-seat-id-list', value: ui.seatId, placeholder: '席位 id', onChange: (e) => patch({ seatId: e.target.value }),
              style: { width: 140, color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '5px 8px', fontFamily: T.mono, fontSize: 12 } }),
            h('input', { 'data-mind-seat-skill': true, list: 'mind-skill-name-list', value: ui.seatSkill, placeholder: '技能 id', onChange: (e) => patch({ seatSkill: e.target.value }),
              style: { width: 170, color: T.text, background: T.layer2, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm, padding: '5px 8px', fontFamily: T.mono, fontSize: 12 } }),
            h(Button, { variant: 'primary', size: 'sm', 'data-mind-seat-mount': true, disabled: Boolean(ui.busy) || !ui.seatId.trim() || !ui.seatSkill.trim(), onClick: () => seatSkill(ui.seatId.trim(), ui.seatSkill.trim(), true) }, '为席位装载'),
            h(Button, { variant: 'secondary', size: 'sm', 'data-mind-seat-unmount': true, disabled: Boolean(ui.busy) || !ui.seatId.trim() || !ui.seatSkill.trim(), onClick: () => seatSkill(ui.seatId.trim(), ui.seatSkill.trim(), false) }, '从席位卸载')),
          seats.length === 0
            ? h(Empty, { icon: 'people' }, '还没有活跃席位。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, seats.map((s) => h(Card, {
              key: `${s.project}/${s.seatId}`, 'data-mind-seat-skill-row': s.seatId, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 12px' },
            },
            h('span', { style: { fontFamily: T.mono, fontSize: 12, color: T.text, fontWeight: 600 } }, `${s.project}/${s.seatId}`),
            h('span', { style: { fontSize: 11.5, color: T.text3 } }, `岗位 ${s.post}`),
            h(Button, { variant: 'ghost', size: 'sm', 'data-mind-seat-pick': s.seatId, 'aria-label': `选择席位 ${s.seatId}`, onClick: () => patch({ seatId: s.seatId }) }, '选择'),
            (s.effectiveSkills || []).length === 0 ? h('span', { style: { fontSize: 11.5, color: T.text3 } }, '当前无有效技能')
              : (s.effectiveSkills || []).map((name) => {
                const ov = (s.skillOverrides || []).find((o) => o.name === name);
                const inherited = (posts.find((p) => p.postId === s.post)?.skills || []).includes(name);
                const extra = !inherited && ov && ov.mounted === 1;
                return h('span', {
                  key: name,
                  style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '1px 6px 1px 9px', borderRadius: 999, background: extra ? T.successSoft : T.brandSoft, color: extra ? T.success : T.brand, fontSize: 11.5 },
                }, name, extra ? '（追加）' : '', h('button', {
                  type: 'button', 'aria-label': `从席位 ${s.seatId} 卸载技能 ${name}`, 'data-mind-seat-skill-remove': `${s.seatId}:${name}`,
                  disabled: Boolean(ui.busy), onClick: () => seatSkill(s.seatId, name, false),
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 2px', fontSize: 12, lineHeight: 1 },
                }, '×'));
              }),
            (s.skillOverrides || []).filter((o) => o.mounted === 0).map((o) => h('button', {
              key: `restore-${o.name}`, type: 'button', 'data-mind-seat-skill-restore': `${s.seatId}:${o.name}`, disabled: Boolean(ui.busy),
              onClick: () => seatSkill(s.seatId, o.name, true),
              style: { border: `1px dashed ${T.border2}`, background: 'transparent', color: T.text3, borderRadius: 999, padding: '1px 8px', fontSize: 11.5, cursor: 'pointer' },
            }, `恢复继承 ${o.name}`)))))));
    }

    /** 主面板：打开读一次，之后定时刷新。 */
    function BoardView(props) {
      const [state, setState] = React.useState({ status: 'idle', data: null, error: null });
      const [loading, setLoading] = React.useState(false);
      const [refreshId, setRefreshId] = React.useState(0);
      const [selected, setTab] = React.useState('now');
      const [query, setQuery] = React.useState('');
      const [busy, setBusy] = React.useState(null);
      const [actionError, setActionError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [rejecting, setRejecting] = React.useState(null);
      const [rejectNote, setRejectNote] = React.useState('');
      const [memKind, setMemKind] = React.useState('all');
      const [memScope, setMemScope] = React.useState('all');
      const [memOpenId, setMemOpenId] = React.useState(null);
      const [docsUi, setDocsUi] = React.useState({
        selectedId: null, title: '', body: '', sourceRef: '', scope: 'org', editing: false, query: '',
        revisions: [], candidateId: null, revisionPreview: null, deleteArmed: false, busy: false, error: null, notice: null,
      });
      const [skillsUi, setSkillsUi] = React.useState({
        selectedId: null, isNew: false, name: '', description: '', content: '',
        postId: '', postSkill: '', seatId: '', seatSkill: '', forceExportArmed: false, deleteArmed: false,
        busy: false, error: null, notice: null,
      });
      const alive = React.useRef(true);
      const inflight = React.useRef(null);

      const load = React.useCallback(async (manual = false) => {
        if (inflight.current) inflight.current.abort();
        const ctl = new AbortController();
        inflight.current = ctl;
        setLoading(true);
        try {
          const r = await readSnapshot(query || undefined, ctl.signal, { kind: memKind, scope: memScope });
          if (!alive.current || ctl.signal.aborted) return;
          // 两次快照间可能已拒绝又恢复。仅顶部主动刷新成功时换代，不让定时轮询冲掉反馈。
          if (r.ok && manual) {
            setRefreshId(id => id + 1);
            setActionError(previous => previous?.taskId ? null : previous);
          }
          setState(r.ok
            ? { status: 'ready', data: r.value, error: null }
            : { status: 'error', data: null, error: r.error });
        } finally {
          if (alive.current && !ctl.signal.aborted) setLoading(false);
        }
      }, [query, memKind, memScope]);

      React.useEffect(() => {
        alive.current = true;
        load();
        const timer = setInterval(load, POLL_MS);
        return () => {
          alive.current = false;
          clearInterval(timer);
          if (inflight.current) inflight.current.abort();
        };
      }, [load]);

      const data = state.data;
      const tab = data?.mode === 'memory' ? 'memory' : selected;
      const tabs = data?.mode === 'memory' ? TABS.filter(([key]) => key === 'memory') : TABS;
      const close = typeof props?.close === 'function' ? props.close : null;
      // main 是 root-scoped 插槽；当前根会话由 Host/Client 的 mainView 保留标记确定。
      const useSessions = props.useSessions ?? ((selector) => selector({ byId: {} }));
      const sessionId = useSessions((snapshot) => Object.values(snapshot.byId ?? {})
        .find((row) => (row.retainedBy?.mainView ?? 0) > 0)?.id ?? null);
      // 缺省翻译器自己补 {name} 替换：宿主的 t(key, params) 是否替换不由我们假定。
      // 宿主 t 返回原 key（未收录该词条）时也交给我们的字典兜底，避免界面露出 discussion.xxx。
      const translate = typeof props.t === 'function'
        ? (key, params) => {
          const hostText = props.t(key, params);
          return hostText === key ? fallback(key, params) : hostText;
        }
        : fallback;

      /** 页签上的计数：有就显示，没有就不占位。 */
      const countOf = (key) => {
        if (!data) return null;
        if (key === 'now') return data.now ? data.now.totals.submitted + data.now.totals.delegated : null;
        if (key === 'memory') return data.memory ? data.memory.totals.live : null;
        if (key === 'people') return data.people ? data.people.seats.length : null;
        if (key === 'docs') return data.docs ? data.docs.total : null;
        if (key === 'skills') return data.skills ? data.skills.drafts.filter((d) => d.status === 'draft').length : null;
        return null;
      };

      return h('div', {
        'data-mind-board': 'root',
        style: {
          display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden',
          background: T.bg, color: T.text, fontFamily: T.font, fontSize: 13, lineHeight: 1.5,
        },
      },
      h('div', { style: { flex: '0 0 auto', padding: '14px 18px 10px', display: 'flex', flexDirection: 'column', gap: 10 } },
        h('header', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 } },
            h('div', {
              style: {
                width: 34, height: 34, borderRadius: 10, background: T.brandSoft, color: T.brand,
                display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
              },
            }, h(Icon, { name: tabs.find(([k]) => k === tab)?.[2] || 'overview', size: 18 })),
            h('div', { style: { minWidth: 0 } },
              h('h1', { style: { margin: 0, fontSize: 18, lineHeight: '24px', fontWeight: 650, letterSpacing: 0.2, color: T.text } }, '心智空间'),
              h('div', {
                title: data ? `schema v${data.schemaVersion}` : undefined,
                style: { fontSize: 11.5, color: T.text3, marginTop: 2 },
              }, data ? `${TAB_SUBTITLES[tab] || ''} · 更新于 ${ago(data.at)}` : '还没有读到数据'))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
            h(Button, { variant: 'secondary', size: 'sm', icon: 'refresh', onClick: () => load(true), disabled: loading }, loading ? '刷新中…' : '刷新'),
            close ? h(Button, { variant: 'ghost', size: 'sm', onClick: close }, '回到对话') : null)),

        data && h('nav', {
          'aria-label': '心智空间',
          style: {
            display: 'flex', alignSelf: 'stretch', gap: 2, padding: 4, borderRadius: 11, flexWrap: 'nowrap',
            maxWidth: '100%', overflowX: 'auto', scrollbarWidth: 'none', msOverflowStyle: 'none',
            background: T.layer1, border: `1px solid ${T.border}`,
          },
        }, tabs.map(([key, label, icon]) => {
          const on = tab === key;
          const n = countOf(key);
          return h('button', {
            key, type: 'button', 'aria-current': on ? 'page' : undefined, onClick: () => setTab(key),
            style: {
              flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 10px', borderRadius: 8,
              border: '1px solid transparent', cursor: 'pointer', fontFamily: T.font,
              ...(on
                ? { background: T.brandSoft, color: T.brand, fontWeight: 650, border: `1px solid ${T.brand}` }
                : { background: 'transparent', color: T.text2, fontWeight: 500 }),
            },
          }, h(Icon, { name: icon, size: 14 }), label,
          typeof n === 'number' && n > 0 ? h('span', {
            style: {
              fontSize: 11, padding: '0 6px', height: 18, lineHeight: '18px', borderRadius: 9,
              background: on ? T.brand : T.layer2, color: on ? T.primaryFg : T.text3, fontWeight: 600,
            },
          }, String(n)) : null);
        })),

        state.status === 'error' ? h(Banner, { tone: 'danger', role: 'alert' }, `读取失败：${state.error}`) : null,
        ((data && data.notices) || []).map((n, i) => h(Banner, { key: `notice-${i}`, tone: 'warn' }, n))),

      h('div', {
        style: tab === 'docs' || tab === 'discussion'
          ? { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', padding: tab === 'discussion' ? '0 18px 12px' : '0 18px 14px', boxSizing: 'border-box' }
          : { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain', padding: '0 18px 16px', boxSizing: 'border-box' },
      },
        h('div', {
          style: tab === 'docs'
            ? { maxWidth: 1560, width: '100%', height: '100%', minHeight: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' }
            : tab === 'discussion'
              ? { maxWidth: 1180, width: '100%', height: '100%', minHeight: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' }
              : { maxWidth: 1560, width: '100%', minWidth: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 },
        },
          !data && state.status !== 'error' ? empty('打开后正在读取本机 mind-data…') : null,
          data ? (tab === 'now' ? h(NowTab, {
            data, sessionId, runBoardAction: props.runBoardAction, onRefresh: load, t: translate,
            action: {
              busy, error: actionError, notice, rejecting, rejectNote,
              setBusy, setError: setActionError, setNotice, setRejecting, setRejectNote,
            },
          })
            : tab === 'discussion' ? h(DiscussionRoom, {
              data, sessionId, runBoardAction: props.runBoardAction, t: translate, onRefresh: load,
            })
              : tab === 'memory' ? h(MemoryTab, {
                data, query, onSearch: setQuery,
                kind: memKind, scope: memScope, openId: memOpenId,
                setKind: setMemKind, setScope: setMemScope, setOpenId: setMemOpenId,
                sessionId, runBoardAction: props.runBoardAction,
              })
                : tab === 'people' ? h(PeopleTab, { data })
                  : tab === 'docs' ? h(DocsTab, {
                    data, sessionId, runBoardAction: props.runBoardAction, ui: docsUi, setUi: setDocsUi, onRefresh: load, refreshId,
                  })
                    : h(SkillsTab, {
                      data, sessionId, runBoardAction: props.runBoardAction, ui: skillsUi, setUi: setSkillsUi, onRefresh: load,
                    })) : null,
          tab !== 'docs' && tab !== 'discussion' ? h('div', { style: { fontSize: 11, color: T.text3, marginTop: 'auto', paddingTop: 8, textAlign: 'center', lineHeight: 1.6 } },
            '数据保存在本机 mind-data · 读写经认证接口完成') : null)));
    }

    /** 侧栏那个小图标：方块里三根横条。 */
    function BoardIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
      h('rect', { x: 2, y: 2.5, width: 12, height: 11, rx: 2 }),
      h('path', { d: 'M5 6h6M5 8.3h4.5M5 10.6h6' }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
        if (typeof locale?.register === 'function') {
          ctx.effect(() => locale.register('mind', DISCUSSION_STRINGS), 'mind: locale');
        }
        // 看板读写（含讨论）都走宿主认证 webServer 路由（auth:'required'），不走 commands.execute，
        // 避免每次读取/操作都把 command/run+done（含完整 JSON 正文）写进根会话记录。
        const runBoardAction = async (sessionId, input) => {
          try {
            const res = await fetch(BOARD_ACTION_PATH, {
              method: 'POST',
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(input?.action === 'reopen' || /^(post|seat)_skill_/.test(input?.action)
                ? { ...input, skillSessionId: sessionId } : input ?? {}),
            });
            let data = null;
            try { data = await res.json(); } catch { data = null; }
            if (!res.ok) return { ok: false, reason: (data && data.reason) || `看板接口返回 HTTP ${res.status}` };
            return data && typeof data === 'object' ? data : { ok: false, reason: '看板接口返回的不是 JSON 对象' };
          } catch (e) {
            return { ok: false, reason: String(e?.message ?? e) };
          }
        };
        const runDiscussion = (sessionId, input) => runBoardAction(sessionId, {
          ...(input ?? {}), action: `discussion_${input?.action ?? ''}`, session_id: sessionId,
        });
        ctx.slots.inject('sidebar.panellist', () => {
          const disposers = [
            ctx.slots.register({ name: 'sidebar.panellist', id: KEY, order: 60, label: () => '心智空间' }, BoardIcon),
            ctx.slots.register({
              name: 'main', key: KEY, locale: 'mind', inject: () => ({ runDiscussion, runBoardAction }),
            }, BoardView),
          ];
          return () => {
            for (const dispose of disposers) {
              try { dispose(); } catch { /* 已释放 */ }
            }
          };
        });
      },
    };
  },
});
