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
        'discussion.multipleSessions': '当前有多个主会话，请先选定一个窗口，再进入群聊。',
        'discussion.noProject': '暂时没有可进的项目。',
        'discussion.readOnly': '项目已结束，仍可继续聊天（不派新工单）',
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
        'discussion.multipleSessions': 'Select a single chat window before entering the room.',
        'discussion.noProject': 'No project to open yet.',
        'discussion.readOnly': 'Project ended — chat still open (no new tasks).',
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
      teal: {
        bg: `color-mix(in srgb, ${T.success} 16%, transparent)`,
        fg: `color-mix(in srgb, ${T.success} 55%, ${T.brand})`,
        border: 'transparent',
        dot: `color-mix(in srgb, ${T.success} 60%, ${T.brand})`,
      },
      violet: {
        bg: `color-mix(in srgb, ${T.brand} 16%, transparent)`,
        fg: `color-mix(in srgb, ${T.brand} 55%, ${T.danger})`,
        border: 'transparent',
        dot: `color-mix(in srgb, ${T.brand} 55%, ${T.danger})`,
      },
    };

    /** 记忆类型 → 徽章色调。六类各有一套色相，颜色全部由宿主主题变量混合得到。 */
    const KIND_TONE = {
      fact: 'neutral', preference: 'success', decision: 'warn',
      lesson: 'brand', method: 'teal', tool: 'violet',
    };
    const kindTone = (kind) => KIND_TONE[kind] || 'neutral';

    /**
     * 心智空间自己的样式表：随 BoardView 挂载渲染在根节点内，随卸载一起移除。
     * 所有选择器都限定在 [data-mind-board="root"] 下，颜色只引用宿主 --dsw-* 变量（经 T 里的回退值）。
     * 默认、hover、active、focus-visible 与 reduced-motion 全走这里，组件内只留布局与数据。
     */
    const MIND_UI_CSS = `
[data-mind-board="root"] [data-mind-ui="topbar"] { padding: 14px 18px 10px; display: flex; flex-direction: column; gap: 10px; min-width: 0; box-sizing: border-box; }
[data-mind-board="root"] [data-mind-ui="title"] { margin: 0; font-size: 20px; line-height: 26px; font-weight: 700; letter-spacing: 0.2px; color: ${T.text}; }
[data-mind-board="root"] [data-mind-ui="subtitle"] { font-size: 12px; line-height: 1.5; color: ${T.text2}; margin-top: 2px; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="brand-mark"] { width: 38px; height: 38px; border-radius: 12px; background: ${T.brandSoft}; color: ${T.brand}; display: flex; align-items: center; justify-content: center; flex: 0 0 auto; }
[data-mind-board="root"] [data-mind-ui="tabs"] { box-sizing: border-box; min-width: 0; scrollbar-width: thin; scrollbar-color: ${T.border2} transparent; }
[data-mind-board="root"] [data-mind-ui="tab"] { border: 1px solid transparent; background: transparent; color: ${T.text2}; font-weight: 600; transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease; }
[data-mind-board="root"] [data-mind-ui="tab"]:hover { background-image: linear-gradient(${T.hover}, ${T.hover}); color: ${T.text}; }
[data-mind-board="root"] [data-mind-ui="tab"]:active { background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="tab"][data-mind-active="true"] { background: ${T.brandSoft}; border-color: ${T.brand}; color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="tab"][data-mind-active="true"]:hover { background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="tab"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: -2px; border-radius: 8px; }
[data-mind-board="root"] [data-mind-ui="tab"] [data-mind-ui="tab-count"] { background: ${T.layer2}; color: ${T.text3}; font-weight: 600; }
[data-mind-board="root"] [data-mind-ui="tab"][data-mind-active="true"] [data-mind-ui="tab-count"] { background: ${T.brand}; color: ${T.primaryFg}; }

[data-mind-board="root"] [data-mind-ui="button"] { border: 1px solid transparent; background-color: ${T.layer1}; color: ${T.text}; transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease, transform 80ms ease; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="primary"] { background-color: ${T.primary}; color: ${T.primaryFg}; border-color: transparent; font-weight: 600; box-shadow: ${T.shadow}; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="secondary"] { background-color: ${T.layer1}; color: ${T.text}; border-color: ${T.border2}; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="ghost"] { background-color: transparent; color: ${T.text2}; border-color: transparent; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="danger"] { background-color: ${T.dangerSoft}; color: ${T.danger}; border-color: ${T.danger}; }
[data-mind-board="root"] [data-mind-ui="button"]:not(:disabled):hover { background-image: linear-gradient(${T.hover}, ${T.hover}); color: ${T.text}; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="primary"]:not(:disabled):hover { background-color: ${T.primaryHover}; background-image: none; color: ${T.primaryFg}; }
[data-mind-board="root"] [data-mind-ui="button"][data-mind-variant="danger"]:not(:disabled):hover { color: ${T.danger}; }
[data-mind-board="root"] [data-mind-ui="button"]:not(:disabled):active { transform: translateY(1px); }
[data-mind-board="root"] [data-mind-ui="button"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; }

[data-mind-board="root"] [data-mind-ui="chip"] { border: 1px solid ${T.border}; background: transparent; color: ${T.text2}; font-weight: 500; transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease, transform 80ms ease; }
[data-mind-board="root"] [data-mind-ui="chip"]:hover { background-image: linear-gradient(${T.hover}, ${T.hover}); color: ${T.text}; border-color: ${T.border2}; }
[data-mind-board="root"] [data-mind-ui="chip"][data-mind-active="true"] { background: ${T.brandSoft}; color: ${T.brand}; border-color: ${T.brand}; font-weight: 600; }
[data-mind-board="root"] [data-mind-ui="chip"]:active { transform: translateY(1px); }
[data-mind-board="root"] [data-mind-ui="chip"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; }

[data-mind-board="root"] [data-mind-ui="card"] { background: ${T.layer1}; border: 1px solid ${T.border}; border-radius: ${T.radius}; box-shadow: ${T.shadow}; padding: 12px 14px; min-width: 0; transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease; }
[data-mind-board="root"] [data-mind-card-kind="section"] { display: flex; flex-direction: column; gap: 12px; padding: 14px 16px; }
[data-mind-board="root"] [data-mind-card-kind="section"] [data-mind-ui="card"] { background: ${T.bg}; box-shadow: none; border-radius: ${T.radiusSm}; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-tone="brand"] { border-left: 3px solid ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-tone="success"] { border-left: 3px solid ${T.success}; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-tone="warn"] { border-left: 3px solid ${T.warn}; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-tone="danger"] { border-left: 3px solid ${T.danger}; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-interactive="true"] { cursor: pointer; }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-interactive="true"]:hover { border-color: ${T.border2}; background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-interactive="true"]:active { background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="card"][data-mind-interactive="true"]:focus-within { border-color: ${T.brand}; }
[data-mind-board="root"] [data-mind-avatar-cell] { transition: border-color 120ms ease, box-shadow 120ms ease; }
[data-mind-board="root"] [data-mind-avatar-cell]:hover { background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-avatar-cell]:focus-within { box-shadow: 0 0 0 2px ${T.brandSoft}; }

[data-mind-board="root"] [data-mind-ui="section-head"] { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; flex-shrink: 0; }
[data-mind-board="root"] [data-mind-ui="section-heading"] { display: flex; align-items: center; gap: 8px; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="section-icon"] { color: ${T.text3}; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 8px; background: ${T.layer2}; flex: 0 0 auto; }
[data-mind-board="root"] [data-mind-ui="section-text"] { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="section-title"] { margin: 0; font-size: 14px; line-height: 1.4; font-weight: 650; color: ${T.text}; letter-spacing: 0.1px; }
[data-mind-board="root"] [data-mind-ui="section-subtitle"] { font-size: 12px; line-height: 1.55; color: ${T.text2}; }
[data-mind-board="root"] [data-mind-ui="section-actions"] { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

[data-mind-board="root"] [data-mind-ui="empty"] { display: flex; align-items: flex-start; gap: 9px; padding: 14px 12px; border-radius: ${T.radius}; border: 1px dashed ${T.border2}; color: ${T.text3}; font-size: 12px; line-height: 1.55; }
[data-mind-board="root"] [data-mind-ui="empty"][data-mind-variant="inline"] { padding: 2px; border: none; background: transparent; }
[data-mind-board="root"] [data-mind-ui="empty-body"] { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="empty-actions"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

[data-mind-board="root"] [data-mind-ui="input"] { color: ${T.text}; background: ${T.bg}; border: 1px solid ${T.border2}; border-radius: ${T.radiusSm}; transition: border-color 120ms ease, box-shadow 120ms ease, background-color 120ms ease; }
[data-mind-board="root"] [data-mind-ui="input"]:hover { border-color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="input"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 1px; border-color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="input"]:disabled { opacity: 0.6; cursor: not-allowed; }

[data-mind-board="root"] [data-mind-ui="search"] { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: ${T.radiusSm}; background: ${T.bg}; border: 1px solid ${T.border2}; transition: border-color 120ms ease, box-shadow 120ms ease; }
[data-mind-board="root"] [data-mind-ui="search"]:hover { border-color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="search"]:focus-within { border-color: ${T.brand}; box-shadow: 0 0 0 2px ${T.brandSoft}; }
[data-mind-board="root"] [data-mind-ui="search-input"] { flex: 1 1 auto; min-width: 0; border: none; background: transparent; color: ${T.text}; font-family: ${T.font}; font-size: 12.5px; line-height: 20px; outline: none; }
[data-mind-board="root"] [data-mind-ui="search-input"]:focus-visible { outline: none; }

[data-mind-board="root"] [data-mind-ui="metrics-panel"] { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 10px; border-radius: ${T.radius}; background: ${T.layer1}; border: 1px solid ${T.border}; box-shadow: ${T.shadow}; }
[data-mind-board="root"] [data-mind-ui="metrics-grid"] { display: grid; grid-template-columns: repeat(auto-fit, minmax(118px, 1fr)); gap: 8px; flex: 1 1 480px; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="metric"] { display: flex; flex-direction: column; gap: 2px; padding: 8px 11px; border-radius: ${T.radiusSm}; background: ${T.bg}; border: 1px solid ${T.border}; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="metric-label"] { font-size: 11.5px; color: ${T.text3}; line-height: 1.4; }
[data-mind-board="root"] [data-mind-ui="metric-value"] { font-size: 20px; line-height: 1.25; font-weight: 650; color: ${T.text}; font-variant-numeric: tabular-nums; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="brand"] { border-left: 3px solid ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="brand"] [data-mind-ui="metric-value"] { color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="success"] { border-left: 3px solid ${T.success}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="success"] [data-mind-ui="metric-value"] { color: ${T.success}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="warn"] { border-left: 3px solid ${T.warn}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="warn"] [data-mind-ui="metric-value"] { color: ${T.warn}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="danger"] { border-left: 3px solid ${T.danger}; }
[data-mind-board="root"] [data-mind-ui="metric"][data-mind-tone="danger"] [data-mind-ui="metric-value"] { color: ${T.danger}; }
[data-mind-board="root"] [data-mind-ui="metrics-meta"] { margin-left: auto; flex: 1 1 160px; text-align: right; font-size: 11.5px; color: ${T.text3}; line-height: 1.55; }

[data-mind-board="root"] [data-mind-ui="task-head"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
[data-mind-board="root"] [data-mind-ui="task-id"] { font-family: ${T.mono}; font-size: 11px; color: ${T.text3}; background: ${T.layer2}; padding: 1px 6px; border-radius: 5px; }
[data-mind-board="root"] [data-mind-ui="task-title"] { font-size: 13.5px; font-weight: 650; color: ${T.text}; flex: 1 1 180px; min-width: 0; line-height: 1.45; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="criteria"] { font-size: 12px; color: ${T.text2}; line-height: 1.6; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="criteria-label"] { color: ${T.text3}; }
[data-mind-board="root"] [data-mind-ui="result-block"] { font-size: 12.5px; color: ${T.text}; line-height: 1.65; background: ${T.layer2}; border-radius: ${T.radiusSm}; padding: 8px 10px; white-space: pre-wrap; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="task-actions"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-top: 2px; }
[data-mind-board="root"] [data-mind-ui="task-meta"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; color: ${T.text3}; line-height: 1.55; }
[data-mind-board="root"] [data-mind-ui="owner"] { color: ${T.text2}; font-weight: 600; overflow-wrap: anywhere; }

[data-mind-board="root"] [data-mind-ui="project-head"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
[data-mind-board="root"] [data-mind-ui="project-name"] { font-size: 14px; font-weight: 650; color: ${T.text}; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="project-goal"] { font-size: 12.5px; color: ${T.text2}; line-height: 1.6; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="project-foot"] { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: ${T.text3}; border-top: 1px solid ${T.border}; padding-top: 7px; }
[data-mind-board="root"] [data-mind-ui="project-owner"] { color: ${T.text2}; font-weight: 500; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="next-step"] { display: flex; align-items: baseline; gap: 6px; font-size: 12px; line-height: 1.55; color: ${T.text}; background: ${T.brandSoft}; border-left: 2px solid ${T.brand}; border-radius: ${T.radiusSm}; padding: 6px 9px; overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="next-step-label"] { font-weight: 600; color: ${T.brand}; flex: 0 0 auto; }

[data-mind-board="root"] [data-mind-ui="query-toolbar"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
[data-mind-board="root"] [data-mind-ui="filter-groups"] { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; border-top: 1px solid ${T.border}; }
[data-mind-board="root"] [data-mind-ui="filter-group"] { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="filter-label"] { font-size: 11.5px; color: ${T.text3}; min-width: 32px; }

[data-mind-board="root"] [data-mind-ui="memory-head"] { display: flex; align-items: center; gap: 8px; min-width: 0; }
[data-mind-board="root"] [data-mind-ui="row-title"] { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; padding: 0; background: transparent; border: none; color: ${T.text}; font-family: ${T.font}; cursor: pointer; }
[data-mind-board="root"] [data-mind-ui="row-title"]:hover { color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="row-title"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; border-radius: 4px; }
[data-mind-board="root"] [data-mind-ui="row-chevron"] { display: inline-flex; align-items: center; color: ${T.text3}; flex: 0 0 auto; opacity: 0.55; transition: transform 120ms ease, opacity 120ms ease, color 120ms ease; }
[data-mind-board="root"] [data-mind-memory-row][aria-expanded="true"] [data-mind-ui="row-chevron"] { transform: rotate(90deg); opacity: 1; color: ${T.brand}; }
[data-mind-board="root"] [data-mind-memory-item]:hover [data-mind-ui="row-chevron"],
[data-mind-board="root"] [data-mind-memory-item]:focus-within [data-mind-ui="row-chevron"] { opacity: 1; color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="memory-time"] { font-size: 11px; color: ${T.text3}; flex: 0 0 auto; }
[data-mind-board="root"] [data-mind-ui="memory-meta"] { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; color: ${T.text3}; }
[data-mind-board="root"] [data-mind-ui="memory-scope"] { font-family: ${T.mono}; font-size: 11px; color: ${T.text3}; }
[data-mind-board="root"] [data-mind-ui="memory-detail"] { display: flex; flex-direction: column; gap: 8px; margin-top: 2px; padding-top: 10px; border-top: 1px solid ${T.border}; font-size: 12px; color: ${T.text2}; line-height: 1.65; }
[data-mind-board="root"] [data-mind-ui="memory-body"] { background: ${T.layer2}; border-radius: ${T.radiusSm}; padding: 10px 12px; color: ${T.text}; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.7; }
[data-mind-board="root"] [data-mind-ui="memory-field"] { overflow-wrap: anywhere; }
[data-mind-board="root"] [data-mind-ui="memory-field-label"] { color: ${T.text3}; font-weight: 500; }

[data-mind-board="root"] [data-mind-ui="tag"] { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px 2px 9px; border-radius: 999px; font-size: 11.5px; line-height: 18px; box-sizing: border-box; }
[data-mind-board="root"] [data-mind-ui="tag"][data-mind-tone="brand"] { background: ${T.brandSoft}; color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="tag"][data-mind-tone="success"] { background: ${T.successSoft}; color: ${T.success}; }
[data-mind-board="root"] [data-mind-ui="tag-remove"] { border: none; background: transparent; color: inherit; cursor: pointer; padding: 0 3px; font-size: 12px; line-height: 1; border-radius: 4px; min-width: 16px; min-height: 16px; }
[data-mind-board="root"] [data-mind-ui="tag-remove"]:hover { background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="tag-remove"]:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
[data-mind-board="root"] [data-mind-ui="tag-restore"] { border: 1px dashed ${T.border2}; background: transparent; color: ${T.text2}; border-radius: 999px; padding: 1px 8px; font-size: 11.5px; cursor: pointer; }
[data-mind-board="root"] [data-mind-ui="tag-restore"]:hover { border-color: ${T.brand}; color: ${T.brand}; background-image: linear-gradient(${T.hover}, ${T.hover}); }
[data-mind-board="root"] [data-mind-ui="tag-restore"]:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; }

[data-mind-board="root"] [data-mind-ui="form-grid"] { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
[data-mind-board="root"] [data-mind-ui="field"] { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 190px; }
[data-mind-board="root"] [data-mind-ui="field-label"] { font-size: 11.5px; font-weight: 600; color: ${T.text2}; letter-spacing: 0.1px; }
[data-mind-board="root"] [data-mind-ui="field-hint"] { font-size: 11px; color: ${T.text3}; line-height: 1.45; }
[data-mind-board="root"] [data-mind-ui="form-actions"] { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; align-self: flex-end; padding-bottom: 1px; }
[data-mind-board="root"] [data-mind-ui="form-status"] { font-size: 11.5px; color: ${T.text3}; line-height: 1.5; flex: 1 1 100%; }
[data-mind-board="root"] [data-mind-ui="form-status"][data-mind-ready="true"] { color: ${T.text2}; }

[data-mind-board="root"] summary { cursor: pointer; list-style: none; }
[data-mind-board="root"] summary::-webkit-details-marker { display: none; }
[data-mind-board="root"] summary::marker { content: ''; }
[data-mind-board="root"] summary:hover { color: ${T.brand}; }
[data-mind-board="root"] summary:focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; border-radius: 4px; }
[data-mind-board="root"] details[data-mind-ui="disclosure"] > summary { display: flex; align-items: center; gap: 6px; min-width: 0; color: ${T.text2}; }
[data-mind-board="root"] details[data-mind-ui="disclosure"] > summary:hover,
[data-mind-board="root"] details[data-mind-ui="disclosure"] > summary:focus-visible { color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="disclosure-chevron"] { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; color: ${T.text3}; transition: transform 120ms ease, color 120ms ease; }
[data-mind-board="root"] details[data-mind-ui="disclosure"][open] > summary [data-mind-ui="disclosure-chevron"],
[data-mind-board="root"] [data-mind-disclosure-toggle][aria-expanded="true"] [data-mind-ui="disclosure-chevron"] { transform: rotate(90deg); color: ${T.brand}; }
[data-mind-board="root"] details[data-mind-ui="disclosure"] > summary:hover [data-mind-ui="disclosure-chevron"],
[data-mind-board="root"] details[data-mind-ui="disclosure"] > summary:focus-visible [data-mind-ui="disclosure-chevron"],
[data-mind-board="root"] [data-mind-disclosure-toggle]:hover [data-mind-ui="disclosure-chevron"],
[data-mind-board="root"] [data-mind-disclosure-toggle]:focus-visible [data-mind-ui="disclosure-chevron"] { color: ${T.brand}; }
[data-mind-board="root"] [data-mind-ui="disclosure-body"] { margin-top: 8px; min-width: 0; }

[data-mind-board="root"] :focus-visible { outline: 2px solid ${T.brand}; outline-offset: 2px; }
[data-mind-board="root"] [data-mind-ui="search-input"]:focus-visible { outline: none; }

@media (max-width: 1024px) {
  [data-mind-board="root"] [data-mind-ui="topbar"] { padding: 12px 12px 8px; gap: 8px; }
  [data-mind-board="root"] [data-mind-ui="title"] { font-size: 18px; line-height: 24px; }
  [data-mind-board="root"] [data-mind-ui="brand-mark"] { width: 34px; height: 34px; border-radius: 10px; }
  [data-mind-board="root"] [data-mind-ui="card"][data-mind-card-kind="section"] { padding: 12px; }
  [data-mind-board="root"] [data-mind-ui="metrics-panel"] { padding: 8px; }
  [data-mind-board="root"] [data-mind-ui="content"],
  [data-mind-board="root"] [data-mind-ui="content"][data-mind-view="discussion"],
  [data-mind-board="root"] [data-mind-ui="content"][data-mind-view="docs"] { padding-left: 12px; padding-right: 12px; }
}

@media (prefers-reduced-motion: reduce) {
  [data-mind-board="root"] *,
  [data-mind-board="root"] *::before,
  [data-mind-board="root"] *::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
    scroll-behavior: auto !important;
  }
  [data-mind-board="root"] [data-mind-ui="button"]:not(:disabled):active,
  [data-mind-board="root"] [data-mind-ui="chip"]:active { transform: none; }
}
`;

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
      settings: [
        'M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z',
        'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
      ],
      chevronRight: ['M9 6l6 6-6 6'],
    };

    function Icon({ name, size = 16, strokeWidth = 1.7, style }) {
      const paths = ICONS[name] ?? ICONS.dot;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { flex: '0 0 auto', display: 'block', ...style },
      }, paths.map((d, i) => h('path', { key: i, d })));
    }

    function Badge({ tone = 'neutral', dot = false, children, style, ...rest }) {
      const c = TONES[tone] ?? TONES.neutral;
      return h('span', {
        'data-mind-ui': 'badge', 'data-mind-tone': tone, ...rest,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '1px 8px', borderRadius: 999,
          fontSize: 11, fontWeight: 500, lineHeight: '18px', whiteSpace: 'nowrap',
          background: c.bg, color: c.fg, border: `1px solid ${c.border}`, ...style,
        },
      }, dot ? h('span', { style: { width: 6, height: 6, borderRadius: 3, background: c.dot } }) : null, children);
    }

    function Button({ variant = 'secondary', size = 'md', icon, children, style, disabled, ...rest }) {
      const v = ['primary', 'secondary', 'ghost', 'danger'].includes(variant) ? variant : 'secondary';
      return h('button', {
        type: 'button', disabled: Boolean(disabled),
        'data-mind-ui': 'button', 'data-mind-variant': v, 'data-mind-size': size, ...rest,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
          padding: size === 'sm' ? '4px 9px' : '6px 12px', fontSize: size === 'sm' ? 12 : 12.5,
          fontWeight: 500, lineHeight: '18px', borderRadius: T.radiusSm,
          cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.48 : 1,
          fontFamily: T.font, whiteSpace: 'nowrap',
          ...style,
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

    function PanelHead({ title, subtitle, icon, actions }) {
      return h('div', { 'data-mind-ui': 'section-head' },
        h('div', { 'data-mind-ui': 'section-heading' },
          icon ? h('span', { 'data-mind-ui': 'section-icon' }, h(Icon, { name: icon, size: 15 })) : null,
          h('div', { 'data-mind-ui': 'section-text' },
            h('h3', { 'data-mind-ui': 'section-title' }, title),
            subtitle ? h('div', { 'data-mind-ui': 'section-subtitle' }, subtitle) : null)),
        actions ? h('div', { 'data-mind-ui': 'section-actions' }, actions) : null);
    }

    function Panel({ title, subtitle, icon, actions, children, style, ...rest }) {
      return h('section', {
        'data-mind-ui': 'card', 'data-mind-card-kind': 'section', ...rest,
        style: { minWidth: 0, ...style },
      }, h(PanelHead, { title, subtitle, icon, actions }), children);
    }

    /**
     * 统一的可折叠分区：收起控件固定在分区头右侧（在刷新/新建等分区操作之后），
     * 文案统一为「收起/展开」+ 图标方向；收起时分区专属操作随正文隐藏，仅保留标题、副标题、
     * 状态摘要与展开按钮；正文完全不渲染（只留 aria-controls 的隐藏空壳），展开后分区自身状态仍在。
     */
    function CollapsibleSection({ id, name, title, subtitle, icon, actions, status, collapsed, onToggle, children, bodyProps, toggleProps, ...rest }) {
      const bodyId = `mind-settings-${id}-body`;
      const toggle = h(Button, {
        variant: 'secondary', size: 'sm',
        'data-mind-collapse-toggle': id, 'data-mind-disclosure-toggle': true,
        'aria-expanded': collapsed ? 'false' : 'true', 'aria-controls': bodyId,
        'aria-label': `${collapsed ? '展开' : '收起'}${name || title}`,
        onClick: onToggle, ...(toggleProps || {}),
      },
      h('span', { 'data-mind-ui': 'disclosure-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 12 })),
      collapsed ? '展开' : '收起');
      const headActions = h('span', {
        'data-mind-section-actions': true,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 },
      }, !collapsed && actions ? actions : null, status || null, toggle);
      const { style: bodyStyle, ...bodyRest } = bodyProps || {};
      return h(Panel, { ...rest, 'data-mind-section': id, icon, title, subtitle, actions: headActions },
        collapsed
          // aria-controls 的落点始终存在；收起时只留空壳并隐藏，正文与其控件完全不渲染。
          ? h('div', { id: bodyId, hidden: true, 'data-mind-collapse-placeholder': id, style: { display: 'none' } })
          : h('div', {
            ...bodyRest, id: bodyId, 'data-mind-collapse-body': id,
            style: { minWidth: 0, ...(bodyStyle || {}) },
          }, children));
    }

    /** 统一的二级披露：原生 details 保持键盘展开，箭头与一级分区同向（右→展开为下）。 */
    function Disclosure({ title, children, style, bodyStyle, ...rest }) {
      return h('details', {
        'data-mind-ui': 'disclosure',
        style: { fontSize: 12, color: T.text2, lineHeight: 1.65, ...style }, ...rest,
      },
      h('summary', { 'data-mind-ui': 'disclosure-summary' },
        h('span', { 'data-mind-ui': 'disclosure-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 12 })),
        h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, title)),
      h('div', { 'data-mind-ui': 'disclosure-body', style: { minWidth: 0, ...(bodyStyle || {}) } }, children));
    }

    function Card({ children, style, ...rest }) {
      return h('div', {
        'data-mind-ui': 'card', ...rest,
        style: {
          minWidth: 0, ...style,
        },
      }, children);
    }

    function Empty({ icon = 'inbox', children, actions = null, variant = 'box', ...rest }) {
      return h('div', {
        'data-mind-ui': 'empty', 'data-mind-variant': variant, ...rest,
      }, h(Icon, { name: icon, size: 15, style: { marginTop: 2 } }),
      h('div', { 'data-mind-ui': 'empty-body' },
        h('span', { 'data-mind-ui': 'empty-text' }, children),
        actions ? h('div', { 'data-mind-ui': 'empty-actions' }, actions) : null));
    }

    function FilterChip({ active, onClick, children, ...rest }) {
      return h('button', {
        type: 'button', onClick, 'data-mind-ui': 'chip', 'data-mind-active': active ? 'true' : 'false', ...rest,
        style: {
          padding: '3px 10px', borderRadius: 999, fontSize: 11.5, lineHeight: '18px', cursor: 'pointer',
          fontFamily: T.font,
        },
      }, children);
    }

    for (const plain of [Icon, Badge, Button, Banner, PanelHead, Panel, CollapsibleSection, Disclosure, Card, Empty, FilterChip]) {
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
      ['settings', '设置', 'settings'],
    ];

    const TAB_SUBTITLES = {
      now: '先处理要紧的，再看全局',
      discussion: '和项目成员坐下来聊',
      memory: '查证过的结论与偏好',
      people: '岗位、席位与技能装载',
      docs: '方案与决策的长文归档',
      skills: '可复用的方法与岗位技能',
      settings: '成员学习、私聊回顾与人设设置',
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
          key: plan.id, 'data-mind-workflow-plan': plan.id, 'data-mind-tone': planTone(plan.status),
          style: { display: 'flex', flexDirection: 'column', gap: 9, borderColor: T.border },
        },
        h('div', { 'data-mind-ui': 'task-head' },
          h('span', { 'data-mind-ui': 'task-id' }, plan.id),
          h('span', { 'data-mind-ui': 'task-title' }, plan.goal),
          h(Badge, { tone: 'neutral' }, plan.profile || 'standard'),
          h(Badge, { tone: planTone(plan.status), dot: true }, plan.status === 'done' ? '已收口' : plan.status === 'blocked' ? '阻塞' : plan.status === 'promoted' ? '已立项' : '进行中'),
          plan.revision > 1 ? h(Badge, { tone: 'warn' }, `修订 r${plan.revision}`) : null,
          (plan.projectId ?? plan.project_id) ? h(Badge, { tone: 'brand' }, `项目 ${plan.projectId ?? plan.project_id}`) : null),
        h('div', { 'data-mind-ui': 'task-meta' },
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
          'data-mind-ui': 'metrics-panel',
        },
        h('div', { 'data-mind-ui': 'metrics-grid' },
          ...[
            ['待验收', totals.submitted ?? 0, totals.submitted > 0 ? 'brand' : 'neutral'],
            ['在途未回', totals.delegated ?? 0, totals.staleDelegated > 0 ? 'warn' : (totals.delegated > 0 ? 'brand' : 'neutral')],
            ['已打回', totals.rejected ?? 0, (totals.rejected ?? 0) > 0 ? 'warn' : 'neutral'],
            ['阻塞', totals.blocked ?? 0, (totals.blocked ?? 0) > 0 ? 'danger' : 'neutral'],
          ].map(([label, value, tone]) => h('div', {
            key: label, 'data-mind-ui': 'metric', 'data-mind-tone': tone, 'aria-label': `${label} ${value}`,
          },
          h('span', { 'data-mind-ui': 'metric-label' }, label),
          h('span', { 'data-mind-ui': 'metric-value' }, String(value))))),
        h('div', { 'data-mind-ui': 'metrics-meta' },
          totals.staleDelegated > 0 ? `${totals.staleDelegated} 条超时在途 · ` : '', `活跃席位 ${totals.activeSeats ?? seats.length} · 未结 ${totals.liveTasks ?? 0}`)),

        submitted.length === 0 && delegated.length === 0 && rejected.length === 0
          ? h(Panel, { title: '待办任务', icon: 'inbox', subtitle: '当前没有待验收、在途或打回的任务' },
            h(Empty, { icon: 'check', variant: 'inline' }, '派活后，成员交卷会出现在这里；通过会写入验收记录，打回必须写清修改要求。'))
          : null,

        submitted.length === 0 ? null : h(Panel, {
          title: '需要你处理的', icon: 'inbox',
          subtitle: '交卷已到：可以先看结论和产物，再决定通过或打回',
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, submitted.map((t) => {
            const artifacts = Array.isArray(t.artifacts) ? t.artifacts : [];
            const resultText = t.resultText || t.resultHead || '';
            return h(Card, { key: t.id, 'data-mind-task': t.id, 'data-mind-tone': 'brand', style: { display: 'flex', flexDirection: 'column', gap: 9 } },
              h('div', { 'data-mind-ui': 'task-head' },
                h('span', { 'data-mind-ui': 'task-id' }, t.id),
                h('span', { 'data-mind-ui': 'task-title' }, t.title),
                t.project ? h(Badge, { tone: 'neutral' }, t.project) : null,
                h(Badge, { tone: 'brand', dot: true }, t.seat ? `交卷席位 ${t.seat}` : '交卷待验收')),
              t.criteria ? h('div', { 'data-mind-ui': 'criteria' }, h('span', { 'data-mind-ui': 'criteria-label' }, '验收标准：'), t.criteria) : null,
              resultText ? h('div', { 'data-mind-ui': 'result-block' },
                resultText, t.resultTruncated ? h('span', { style: { color: T.text3 } }, ' …（已截断，完整内容请在对话里看）') : null) : null,
              artifacts.length > 0 ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                h('div', { style: { fontSize: 11.5, color: T.text3, fontWeight: 500 } }, `交付物 · ${t.artifactCount ?? artifacts.length}`),
                artifacts.map((a, i) => h('div', { key: i, style: { fontSize: 11.5, lineHeight: 1.55, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'baseline' } },
                  h(Badge, { tone: 'neutral' }, a.kind || 'other'),
                  h('span', { style: { fontFamily: T.mono, color: T.text, overflowWrap: 'anywhere' } }, a.ref),
                  a.note ? h('span', { style: { color: T.text3 } }, `— ${a.note}`) : null))) : null,
              h('div', { 'data-mind-ui': 'task-actions' },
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
                'data-mind-ui': 'input',
                style: {
                  resize: 'vertical', fontFamily: T.font, fontSize: 12.5, lineHeight: 1.55, padding: '8px 10px',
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
            key: t.id, 'data-mind-rejected-task': t.id, 'data-mind-tone': 'warn',
            style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px' },
          },
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 220px' } },
            h('div', { 'data-mind-ui': 'task-head' },
              h('span', { 'data-mind-ui': 'task-id' }, t.id),
              h('span', { 'data-mind-ui': 'task-title' }, t.title),
              t.seat ? h(Badge, { tone: 'neutral' }, t.seat) : null),
            t.lastNote ? h('div', { style: { fontSize: 11.5, color: T.text2, lineHeight: 1.55 } }, `打回理由：${t.lastNote}`) : null,
            error?.taskId === t.id ? h(Banner, { tone: 'danger', role: 'alert', style: { overflowWrap: 'anywhere' } }, error.message) : null),
          h(Button, {
            variant: 'secondary', size: 'sm', icon: 'undo', 'data-mind-action': 'reopen', 'data-intent-id': t.id,
            disabled: Boolean(busy), onClick: () => act(t.id, { action: 'reopen', id: t.id }, () => `已重开 ${t.id}，可重新派活`),
          }, busy === `reopen:${t.id}` ? '处理中…' : '重新打开'))))) : null,

        delegated.length === 0 ? null : h(Panel, {
          title: '派出去还没回', icon: 'send',
          subtitle: '按最后活动时间排序；超过 24 小时提醒你留意',
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            ...delegated.map((t) => h(Card, {
              key: t.id, 'data-mind-tone': t.stale ? 'warn' : 'brand',
              style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px' },
            },
            h('div', { 'data-mind-ui': 'task-head' },
              h('span', { 'data-mind-ui': 'task-id' }, t.id),
              h('span', { 'data-mind-ui': 'task-title' }, t.title),
              t.stale ? h(Badge, { tone: 'warn', dot: true }, '超时未回') : h(Badge, { tone: 'brand', dot: true }, '在途')),
            h('div', { 'data-mind-ui': 'task-meta' },
              h('span', null, h('span', { 'data-mind-ui': 'owner' }, t.seat ?? '—'), ` · ${t.hours} 小时前活动`),
              t.project ? h('span', null, `· ${t.project}`) : null,
              t.blockedReason ? h(Badge, { tone: 'danger' }, `阻塞：${t.blockedReason}`) : null,
              t.lastError ? h('span', { style: { color: T.danger } }, `最近错误：${t.lastError}`) : null),
            h('div', { 'data-mind-ui': 'task-actions' },
              h(Button, {
                variant: 'secondary', size: 'sm', icon: 'undo', 'data-mind-action': 'retry', 'data-intent-id': t.id,
                disabled: Boolean(busy) || !sessionId,
                onClick: () => act(t.id, { action: 'retry', id: t.id }, `已退回并重新派发 ${t.id}`),
              }, busy === `retry:${t.id}` ? '处理中…' : '退回重派'),
              h('span', { style: { fontSize: 11, color: T.text3, lineHeight: 1.5, flex: '1 1 200px' } }, '确认原执行已停稳后退回待派并重派，附现场核查说明')))))),

        h(Panel, { title: '项目', icon: 'folder', subtitle: projects.length > 0 ? `${projects.length} 个项目` : '尚未立项' },
          projects.length === 0
            ? h(Empty, { icon: 'folder', variant: 'inline' }, '在对话里用 org / project_open 立项后，这里会显示目标、负责人和下一步。')
            : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10 } }, projects.map((p) => h(Card, {
              key: p.projectId, 'data-mind-tone': p.state === 'active' ? 'success' : p.state === 'done' ? 'neutral' : 'warn',
              style: { display: 'flex', flexDirection: 'column', gap: 9 },
            },
            h('div', { 'data-mind-ui': 'project-head' },
              h('span', { 'data-mind-ui': 'project-name' }, p.projectId),
              h(Badge, { tone: p.state === 'active' ? 'success' : p.state === 'done' ? 'neutral' : 'warn', dot: true },
                p.state === 'active' ? '进行中' : p.state === 'done' ? '已完成' : p.state),
              p.discussionSeq ? h('span', { style: { fontSize: 11, color: T.text3, marginLeft: 'auto' } }, `讨论 #${p.discussionSeq} · ${ago(p.discussionActivityAt)}`) : null),
            h('div', { 'data-mind-ui': 'project-goal' }, p.goal),
            p.nextAction ? h('div', { 'data-mind-ui': 'next-step' },
              h('span', { 'data-mind-ui': 'next-step-label' }, '下一步：'), h('span', null, p.nextAction)) : null,
            h('div', { 'data-mind-ui': 'project-foot' },
              p.state === 'active' && p.ownerReady === false
                ? h('span', { style: { color: T.warn, overflowWrap: 'anywhere' } }, ownerNotice(data, p, translate))
                : h('span', { 'data-mind-ui': 'project-owner' }, `负责人 ${p.owner ?? '—'}`),
              h('span', null, `未结 ${p.openTasks ?? 0} 条`)))))),

        h(Panel, { title: '席位', icon: 'people', subtitle: seats.length > 0 ? `${seats.length} 个活跃席位 · ${translate('discussion.snapshot')}` : '本机没有活跃席位' },
          seats.length === 0
            ? h(Empty, { icon: 'people', variant: 'inline' }, '用 org open 创建席位并绑定会话后，这里会显示岗位与在线状态。')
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
      const [showLessons, setShowLessons] = React.useState(false);
      const [showPrivate, setShowPrivate] = React.useState(false);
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
      if (showPrivate && data?.mode !== 'memory') return h(PrivateNotes, { runBoardAction, onBack: () => setShowPrivate(false) });
      if (showLessons && data?.mode !== 'memory') return h(LessonsPanel, { runBoardAction, onBack: () => setShowLessons(false) });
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
        padding: '3px 8px', fontFamily: T.font, fontSize: 12, lineHeight: '20px', maxWidth: '100%', minWidth: 0,
      };
      const hasFilter = kind !== 'all' || scope !== 'all';
      const clearQuery = () => onSearch?.('');
      const clearFilters = () => { setKind('all'); setScope('all'); };
      const resetAll = () => { onSearch?.(''); setKind('all'); setScope('all'); };
      const emptyActions = [];
      if (query) emptyActions.push(h(Button, { key: 'clear-search', variant: 'secondary', size: 'sm', 'data-mind-empty-clear-search': true, onClick: clearQuery }, '清除搜索'));
      if (hasFilter) emptyActions.push(h(Button, { key: 'clear-filters', variant: 'secondary', size: 'sm', 'data-mind-empty-clear-filters': true, onClick: clearFilters }, '清除筛选'));
      const emptyText = recent.length === 0
        ? (query ? `没有标题包含「${query}」的记忆。` : '当前筛选没有匹配的可读记忆。')
        : '当前筛选没有匹配的记忆，换个类型或范围试试。';

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 } },
        h(Panel, {
          title: '记忆检索', icon: 'memory',
          actions: data?.mode === 'memory' ? null : [
            h(Button, { key: 'private', size: 'sm', 'data-mind-private-open': true, onClick: () => setShowPrivate(true) }, '私聊记忆'),
            h(Button, { key: 'lessons', icon: 'spark', size: 'sm',
              'data-mind-lessons-open': true, onClick: () => setShowLessons(true) }, '岗位经验')],
          subtitle: (query ? `按标题搜索「${query}」 · ` : '')
            + (matched > recent.length ? `共 ${matched} 条匹配，列前 ${recent.length} 条（加关键字或筛选缩小范围）` : `${liveTotal} 条可读记忆 · 点击标题经认证接口看正文`),
        },
        mem.embedding?.failed ? h(Banner, { tone: 'warn', role: 'status' },
          '最近一次向量请求失败，仍可用关键词检索。' + (mem.embedding.pending ? `${mem.embedding.pending} 条记忆待补向量。` : '')) : null,
        h('div', { 'data-mind-ui': 'query-toolbar' },
          h('div', { 'data-mind-ui': 'search', style: { flex: '1 1 260px' } },
            h('span', { style: { color: T.text3, display: 'inline-flex' } }, h(Icon, { name: 'search', size: 15 })),
            h('input', {
              type: 'search', 'data-mind-memory-search': true, 'data-mind-ui': 'search-input', value: query ?? '',
              placeholder: '搜索记忆标题…', 'aria-label': '搜索记忆标题',
              onChange: (e) => onSearch?.(e.target.value),
            }),
            query ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-memory-clear': true, 'aria-label': '清除搜索关键字', onClick: clearQuery }, '清除') : null)),
        h('div', { 'data-mind-ui': 'filter-groups' },
          h('div', { 'data-mind-ui': 'filter-group' },
            h('span', { 'data-mind-ui': 'filter-label' }, '类型'),
            h(FilterChip, { active: kind === 'all', 'data-mind-memory-kind': 'all', onClick: () => setKind('all') }, `全部 ${liveTotal}`),
            kinds.map((k) => h(FilterChip, { key: k.kind, active: kind === k.kind, 'data-mind-memory-kind': k.kind, onClick: () => setKind(k.kind) }, `${k.kind} ${k.n}`))),
          h('div', { 'data-mind-ui': 'filter-group' },
            h('span', { 'data-mind-ui': 'filter-label' }, '范围'),
            h('select', {
              'data-mind-memory-scope-select': true, 'aria-label': '按范围筛选记忆', 'data-mind-ui': 'input',
              value: scope, onChange: (e) => setScope(e.target.value), style: selectStyle,
            },
            h('option', { value: 'all' }, `全部范围（${liveTotal}）`),
            scopes.map((sc) => h('option', { key: sc.scope, value: sc.scope }, `${shortMiddle(sc.scope, 38)} · ${sc.n}`))),
            query || hasFilter ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-memory-reset': true, onClick: resetAll }, '重置条件') : null)),
        filtered.length === 0
          ? h(Empty, { icon: 'search', actions: emptyActions.length ? emptyActions : null }, emptyText)
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, filtered.map((r) => {
            const open = openId === r.id;
            const d = open && detail && detail.id === r.id ? detail : null;
            const it = d?.status === 'ready' ? d.item : null;
            return h(Card, {
              key: r.id, 'data-mind-memory-item': r.id,
              style: { display: 'flex', flexDirection: 'column', gap: 5, padding: '9px 12px', borderColor: open ? T.brand : T.border },
            },
            h('div', { 'data-mind-ui': 'memory-head' },
              h(Badge, { tone: kindTone(r.kind), 'data-mind-kind': r.kind }, r.kind),
              h('button', {
                type: 'button', 'data-mind-memory-row': r.id, 'data-mind-ui': 'row-title', 'aria-expanded': open ? 'true' : 'false',
                'aria-controls': 'mind-memory-detail-' + r.id,
                onClick: () => setOpenId(open ? null : r.id),
                style: { textAlign: 'left', fontSize: 13, fontWeight: 550, lineHeight: 1.5 },
              },
              h('span', {
                'data-mind-ui': 'memory-title',
                style: {
                  flex: '1 1 auto', minWidth: 0,
                  ...(open ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
                },
              }, r.title),
              h('span', { 'data-mind-ui': 'row-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 14 }))),
              h('span', { 'data-mind-ui': 'memory-time' }, ago(r.updatedAt))),
            h('div', { 'data-mind-ui': 'memory-meta' },
              h('span', { 'data-mind-ui': 'memory-scope' }, r.scope),
              r.state && r.state !== 'active' ? h(Badge, { tone: stateTone(r.state) }, r.state) : null,
              r.recommendationPaused ? h(Badge, { tone: 'warn' }, '暂停推荐') : null),
            open ? h('div', {
              id: 'mind-memory-detail-' + r.id, 'data-mind-memory-detail': r.id, 'data-mind-ui': 'memory-detail',
            },
            it ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
              h('span', { style: { fontFamily: T.mono, fontSize: 11, color: T.text3 } }, it.id),
              it.trust ? h(Badge, { tone: 'neutral' }, `trust ${it.trust}`) : null,
              it.state && it.state !== 'active' ? h(Badge, { tone: stateTone(it.state) }, it.state) : null) : null,
            it ? h('div', { 'data-mind-ui': 'memory-body' }, it.body || '（这条记忆没有额外正文，标题即全部内容。）') : null,
            it && it.evidence ? h('div', { 'data-mind-ui': 'memory-field' }, h('span', { 'data-mind-ui': 'memory-field-label' }, '证据摘录：'), it.evidence) : null,
            it ? h('div', { 'data-mind-ui': 'memory-field' }, h('span', { 'data-mind-ui': 'memory-field-label' }, '错了会怎样：'), it.ifWrong || '未填写') : null,
            it && it.sourceRef ? h('div', { 'data-mind-ui': 'memory-field' }, h('span', { 'data-mind-ui': 'memory-field-label' }, '来源定位：'), h('span', { style: { fontFamily: T.mono, fontSize: 11.5 } }, it.sourceRef)) : null,
            !it && d?.status === 'loading' ? h('span', { style: { color: T.text3 } }, '正在经认证接口读取正文…') : null,
            !it && (!d || d.status === 'fallback') ? h('span', { style: { color: T.text3 } }, `当前环境未开放认证详情接口，先显示元数据；正文可在对话用 recall(ids) 按 ${r.id} 核对。`) : null)
              : h('div', { id: 'mind-memory-detail-' + r.id, hidden: true, 'data-mind-memory-detail-placeholder': r.id }));
          }))),

        h(Panel, {
          title: '记忆健康', icon: 'shield', subtitle: health ? '只诊断，不自动改数据' : '当前快照未提供健康信息',
          actions: health ? h(Badge, { tone: health.summary?.status === 'attention' ? 'danger' : 'success', dot: true }, health.summary?.status === 'attention' ? '需要处理' : '正常') : null,
        },
        !health ? h(Empty, { icon: 'shield', variant: 'inline' }, '未见健康信息。')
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
    function PersonAvatar({ kind, color, size = 34, src }) {
      if (typeof src === 'string' && src.length > 0) {
        return h('img', {
          src, width: size, height: size, alt: '', 'data-mind-avatar-img': src,
          style: {
            width: size, height: size, borderRadius: '50%', objectFit: 'cover', objectPosition: 'center 20%',
            display: 'block', flex: '0 0 auto', boxSizing: 'border-box',
            border: '2px solid ' + (color || '#5B7C99'), background: T.bg,
          },
        });
      }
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
      h(PersonAvatar, { kind: item.avatarKind, color: color || item.color, size: 34, src: item.avatarUrl }),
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
    // 只记本窗口的项目标识。存储不可用时仍支持在心智空间的不同页签间往返。
    const ROOM_PROJECT_KEY = 'dsh-mind:discussion:project';
    let lastRoomProject = '';
    function initialRoomProject(ordered) {
      let preferred = lastRoomProject;
      try { preferred ||= globalThis.sessionStorage?.getItem(ROOM_PROJECT_KEY); } catch { /* 仅用窗口内存 */ }
      return ordered.find(p => p.projectId === preferred)?.projectId ?? ordered[0]?.projectId ?? '';
    }

    function rememberRoomProject(id) {
      if (!id || lastRoomProject === id) return;
      lastRoomProject = id;
      try { globalThis.sessionStorage?.setItem(ROOM_PROJECT_KEY, id); } catch { /* 仅用窗口内存 */ }
    }

    const QUOTE_BTN_STYLE = {
      background: 'transparent', border: 'none', padding: '1px 2px',
      fontSize: 11, color: T.text3, cursor: 'pointer', fontFamily: T.font,
    };

    /** 群聊房间：成员胶囊、房间设置、气泡时间线与底部输入区，读写统一走认证 runBoardAction。 */
    function DiscussionRoom({ data, sessionId, multipleSessions, runBoardAction, t, onOpenSettings,
      drafts, setDrafts, draftIds }) {
      const translate = typeof t === 'function' ? t : fallback;
      const projects = data?.now?.projects ?? [];
      const orderedProjects = activeFirst(projects);
      const [projectId, setProjectId] = React.useState(() => initialRoomProject(orderedProjects));
      const [view, setView] = React.useState(null);
      const [loading, setLoading] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [hint, setHint] = React.useState(null);
      // 正文、引用和点名共同决定一次发送，已有的请求编号不随编辑继承。
      const draftKey = JSON.stringify([projectId, sessionId]);
      const currentDraft = drafts.get(draftKey);
      const { draft = '', quoteDraft = null, checkedSeatIds = [] } = currentDraft ?? {};
      function editDraft(field, value) {
        setDrafts(prev => {
          const entry = prev.get(draftKey);
          const updated = typeof value === 'function' ? value(entry?.[field] ?? []) : value;
          if (updated === entry?.[field]) return prev;
          const next = { ...entry, [field]: updated };
          const copy = new Map(prev);
          if (next.draft || next.quoteDraft || next.checkedSeatIds?.length) copy.set(draftKey, next);
          else copy.delete(draftKey);
          return copy;
        });
      }
      const setDraft = text => editDraft('draft', text);
      const setQuoteDraft = quote => editDraft('quoteDraft', quote);
      const setCheckedSeatIds = update => editDraft('checkedSeatIds', update);
      const [sending, setSending] = React.useState(false);
      const [askSeq, setAskSeq] = React.useState(null);
      const [deciding, setDeciding] = React.useState(null);
      const [manualLookup, setManualLookup] = React.useState({});
      const workRequest = React.useRef(null);
      const [review, setReview] = React.useState(null);
      const reviewPanel = React.useRef(null);
      const lastReceiptJump = React.useRef(null);
      const [busyAction, setBusyAction] = React.useState(false);
      const [mention, setMention] = React.useState(null);
      const [mentionIndex, setMentionIndex] = React.useState(0);
      const [openMemberId, setOpenMemberId] = React.useState(null);
      const [personaValues, setPersonaValues] = React.useState({});
      const [modelInputs, setModelInputs] = React.useState({});
      const [settingsOpen, setSettingsOpen] = React.useState(false);
      const [maxHopsInput, setMaxHopsInput] = React.useState(null);
      const [highlightSeq, setHighlightSeq] = React.useState(null);
      const [newBelow, setNewBelow] = React.useState(false);
      const [memberRailOpen, setMemberRailOpen] = React.useState(true);
      const [memberFilter, setMemberFilter] = React.useState('');
      const [roomWidth, setRoomWidth] = React.useState(1180);

      const roomRootRef = React.useRef(null);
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
        if (!projects.some((p) => p.projectId === projectId)) setProjectId(initialRoomProject(orderedProjects));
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
          if (result.projectId !== ctxPid) {
            viewJsonRef.current = '';
            viewRefLastSeq.current = 0;
            setView(null);
            setError('返回的项目与当前群聊不符，请刷新重试');
            return;
          }
          rememberRoomProject(ctxPid);
          const items = Array.isArray(result.items) ? result.items
            : Array.isArray(result.entries) ? result.entries : [];
          const normalized = {
            ...result,
            sessionId: ctxSid,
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
        workRequest.current = null;
        setDeciding(null);
        setReview(null);
        lastReceiptJump.current = null;
        setHint(null);
        setError(null);
        setNewBelow(false);
        setHighlightSeq(null);
        setOpenMemberId(null);
        setMention(null);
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

      React.useEffect(() => {
        if (review?.key) reviewPanel.current?.scrollIntoView?.({ block: 'nearest' });
      }, [review?.key]);

      // 监听房间宽度：窄屏时右侧成员栏改为浮层抽屉，不挤压消息气泡宽度。
      React.useEffect(() => {
        const el = roomRootRef.current;
        if (!el || typeof ResizeObserver !== 'function') return undefined;
        const ro = new ResizeObserver((entries) => {
          const w = entries && entries[0] && entries[0].contentRect ? entries[0].contentRect.width : 0;
          if (typeof w === 'number' && w > 0) setRoomWidth(w);
        });
        ro.observe(el);
        return () => { try { ro.disconnect(); } catch { /* 已断开 */ } };
      }, []);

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
      const participants = view?.lead ? [view.lead, ...members] : members;
      const room = view?.room ?? {};
      const items = view?.items ?? [];
      const projectState = view?.projectState ?? orderedProjects.find((p) => p.projectId === projectId)?.state ?? 'active';
      // 项目完结不等于禁言：readOnly 只由服务端显式 readOnly=true 决定；完结项目给提示但仍可聊天。
      const readOnly = Boolean(view?.readOnly);
      const projectEnded = Boolean(view?.projectEnded) || projectState !== 'active';
      const canWrite = Boolean(sessionId && projectId) && !readOnly
        && view?.sessionId === sessionId && view?.projectId === projectId;
      const nameOfSeat = (sid) => participants.find((m) => m.seatId === sid)?.displayName || sid;
      const waiting = items.filter(i => i.kind === 'receipt' ? i.canReview : i.kind === 'proposal' && i.rework);
      const reviews = waiting.filter(i => i.kind === 'receipt').length;
      const waitingLabel = [reviews && '待验收 ' + reviews, waiting.length > reviews && '待返工 ' + (waiting.length - reviews)]
        .filter(Boolean).join(' · ');
      const openMember = members.find((m) => m.seatId === openMemberId) ?? null;
      const mentionCandidates = mention
        ? participants.filter((m) => {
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
        // 只有实际发出才分配编号。同一份草稿响应不明时重试，不重复插入或唤醒。
        if (!draftIds.has(currentDraft)) draftIds.set(currentDraft, newClientId());
        const payload = {
          action: 'discussion_post',
          project_id: ctxPid,
          session_id: ctxSid,
          body,
          client_id: draftIds.get(currentDraft),
          reply_to_seq: quoteDraft?.seq ?? null,
          ...(checkedSeatIds.length > 0 ? { seat_ids: [...checkedSeatIds] } : {}),
          ...(silent ? { silent: true } : {}),
        };
        const result = await callBoard(payload);
        setSending(false);
        // 发送途中可能已经换群或继续输入，迟到的成功回复只能清原稿。
        if (result.ok) setDrafts(prev => {
          if (prev.get(draftKey) !== currentDraft) return prev;
          const copy = new Map(prev);
          copy.delete(draftKey);
          return copy;
        });
        if (currentCtx.current.projectId !== ctxPid || currentCtx.current.sessionId !== ctxSid) return;
        if (!result.ok) { setError(String(result.reason || '发送失败')); return; }
        setMention(null);
        stickBottom.current = true;
        forceStickRef.current = true;
        await load({ quiet: true });
      }

      async function runWorkAction(item, payload) {
        if (!canWrite || workRequest.current) return;
        const request = {};
        workRequest.current = request;
        setDeciding(item.seq);
        setError(null);
        const sameRoom = () => workRequest.current === request &&
          currentCtx.current.projectId === projectId && currentCtx.current.sessionId === sessionId;
        try {
          const result = await callBoard({
            ...payload, project_id: projectId, seq: payload.action === 'discussion_rework' ? item.rework.seq : item.seq,
            proposal_id: item.proposalId,
          });
          if (!sameRoom()) return;
          // 已在途的轮询不能把旧的待确认卡覆盖回去。
          generation.current += 1;
          inFlightRef.current = 0;
          await load({ quiet: true });
          if (!sameRoom()) return;
          if (result.ok && (item.kind === 'receipt' || item.rework)) setReview(null);
          if (!result.ok) setError(String(result.reason || '操作未完成，请刷新后重试'));
        } finally {
          if (sameRoom()) {
            workRequest.current = null;
            setDeciding(null);
          }
        }
      }

      function decideWork(item, confirm) {
        if (confirm && (projectEnded || !view.workDirectory || item.latestAttempt)) return;
        return runWorkAction(item, {
          action: confirm ? 'discussion_confirm' : 'discussion_dismiss',
          ...(confirm ? { work_directory: view.workDirectory } : {}),
          ...(confirm && manualLookup[JSON.stringify([draftKey, item.proposalId])] ? { lesson_hints: false } : {}),
          ...(confirm && item.state === 'open' ? { retry_id: item.intentId } : {}),
        });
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

      const quoteExcerptOf = (item) => String(item.body ?? item.title ?? item.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

      function workCard(item) {
        const receipt = item.kind === 'receipt';
        const pending = item.state === 'pending';
        const retry = item.state === 'open' && !item.latestAttempt;
        const proposalAction = !receipt && (pending || retry);
        const canReview = receipt && item.canReview === true;
        const canRework = !receipt && !!item.rework;
        const actionable = proposalAction || canReview || canRework;
        const status = { pending: '等你确认', declined: '已拒绝', open: item.latestAttempt ? '待重派返工' : '待派发',
          delegated: item.awaitingApproval ? '等待宿主审批' : item.deliveryProblem ? '待核对' : item.latestAttempt ? '返工中' : '已派发',
          submitted: '待验收', rejected: canRework ? '待返工' : '已打回', done: '已通过', cancelled: '已取消' }[item.state] ?? item.state;
        const busy = !canWrite || !!deciding;
        const blocked = busy || projectEnded || !view.workDirectory;
        const key = JSON.stringify([draftKey, item.seq, item.intentId, item.attempt, item.proposalId,
          item.state, item.seatId, item.rework, canRework && view.workDirectory]);
        const editing = (canReview || canRework) && review?.key === key;
        const reject = editing && review.mode === 'rejected';
        const start = mode => { setError(null); setReview({ key, mode, note: '' }); };
        function confirmReview() {
          if (!editing || busy || (reject && !review.note.trim()) || (canRework && blocked)) return;
          return runWorkAction(item, {
            intent_id: item.intentId, attempt: canRework ? item.rework.attempt : item.attempt,
            ...(canRework ? { action: 'discussion_rework', expected_state: item.state, work_directory: view.workDirectory }
              : { action: 'discussion_review', verdict: review.mode, note: review.note.trim() }),
          });
        }
        const row = (label, text) => h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 12 } },
          h('span', { style: { color: T.text3, fontSize: 12, flexShrink: 0 } }, label),
          h('span', { style: { whiteSpace: 'pre-wrap', minWidth: 0 } }, text));
        const author = item.authorName || nameOfSeat(item.seatId);
        const lookupKey = JSON.stringify([draftKey, item.proposalId]);
        return h('div', { 'data-mind-room-work': item.seq, style: {
          maxWidth: 560, padding: '12px 14px', margin: '2px auto', background: T.layer1, borderRadius: 12,
          border: '1px solid ' + (actionable ? T.brand : T.border), boxShadow: T.shadow, color: T.text,
          display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, lineHeight: 1.55, overflowWrap: 'anywhere',
        } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', color: T.text2, fontSize: 12 } },
          h('span', null, receipt ? author + ' · 第 ' + item.attempt + ' 次交付' : author + ' 提议'),
          item.intentId ? h('span', { style: { color: T.text3 } }, '工单 ' + item.intentId) : null,
          h('strong', { style: { marginLeft: 'auto', color: item.state === 'done' ? T.success
            : item.state === 'rejected' ? T.warn : actionable ? T.brand : T.text2 } }, status)),
        renderQuoteBlock(item.quote),
        receipt ? renderSegments(item) : h('strong', { style: { fontSize: 14, whiteSpace: 'pre-wrap' } }, item.title),
        receipt ? null : row('执行成员', item.displayName + ' · ' + item.seatId),
        receipt ? null : row('改动范围', item.scope),
        !receipt || canReview ? row('验收条件', item.criteria) : null,
        item.previousNote ? (canReview ? row('上轮要求', item.previousNote)
          : h(Disclosure, { style: { fontSize: 12, color: T.text2 }, title: '上轮要求' },
            h('div', { style: { whiteSpace: 'pre-wrap' } }, item.previousNote))) : null,
        receipt && item.refs?.length ? h(Disclosure, { style: { fontSize: 12, color: T.text2 }, title: '产物引用 · ' + item.refs.length },
          h('div', { style: { fontFamily: T.mono, whiteSpace: 'pre-wrap' } }, item.refs.join('\n'))) : null,
        item.reviewNote ? row(item.state === 'rejected' ? '打回意见' : '验收意见', item.reviewNote) : null,
        !receipt && item.deliveryMessage ? h('div', { style: { color: T.warn, fontSize: 12 } }, item.deliveryMessage) : null,
        proposalAction ? row('工作目录', view.workDirectory || '请先选择有工作目录的主会话') : null,
        proposalAction ? row('交付位置', '本项目群 · ' + projectId) : null,
        proposalAction && pending ? row('岗位经验', h('button', {
          type: 'button', style: QUOTE_BTN_STYLE, disabled: blocked,
          'data-mind-lesson-hints': item.seq, 'aria-pressed': !manualLookup[lookupKey],
          title: '本单和返工是否附上相关经验。两种方式都可主动查阅。',
          onClick: () => setManualLookup(old => ({ ...old, [lookupKey]: !old[lookupKey] })),
        }, manualLookup[lookupKey] ? '仅主动查阅' : '附带推荐'))
          : !receipt && item.lessonHints === false ? row('岗位经验', '仅主动查阅') : null,
        editing ? h('div', { ref: reviewPanel, 'data-mind-review-panel': item.seq,
          style: { display: 'flex', flexDirection: 'column', gap: 7, borderRadius: T.radiusSm,
            padding: '10px 12px', background: reject ? T.dangerSoft : T.layer2 } },
          h('strong', null, canRework ? '交回原成员返工' : reject ? '打回本次交付' : '通过本次验收并结单'),
          canRework ? row('第 ' + item.rework.attempt + ' 次打回意见', item.rework.note) : null,
          canRework ? row('执行成员', item.displayName + ' · ' + item.seatId) : null,
          canRework ? row('改动范围', item.scope) : null,
          canRework ? row('验收条件', item.criteria) : null,
          canRework ? row('工作目录', view.workDirectory) : null,
          canRework ? row('交付位置', '本项目群 · ' + projectId) : null,
          canRework ? null : h('textarea', {
            'data-mind-review-note': item.seq, 'aria-label': reject ? '打回意见' : '验收意见',
            rows: 3, maxLength: 500, autoFocus: true, disabled: busy, value: review.note,
            onChange: e => setReview({ ...review, note: e.target.value }),
            placeholder: reject ? '写明打回原因和改好标准（必填）' : '记录核对依据（选填）',
            style: { width: '100%', boxSizing: 'border-box', resize: 'vertical', fontFamily: T.font,
              fontSize: 13, lineHeight: 1.55, color: T.text, background: T.layer1,
              border: '1px solid ' + T.border2, borderRadius: T.radiusSm, padding: '8px 10px' },
          }),
          h('div', { style: { fontSize: 12, color: T.text2 } }, canRework
            ? '确认后会调用执行模型，带上打回意见与上轮产物引用，继续同一工单。'
            : reject ? '打回只记录意见。确认返工后才会再次派单。' : '通过后这张工单将结束。'),
          h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' } },
            h(Button, { variant: 'ghost', size: 'sm', 'data-mind-review-cancel': item.seq,
              disabled: !!deciding, onClick: () => setReview(null) }, '取消'),
            h(Button, { variant: reject ? 'danger' : 'primary', size: 'sm', 'data-mind-review-confirm': item.seq,
              disabled: busy || (reject && !review.note.trim()) || (canRework && blocked), onClick: confirmReview },
            deciding === item.seq ? '处理中…' : canRework ? '确认返工' : reject ? '确认打回' : '确认通过'))) : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 4 } },
          h('button', { type: 'button', style: QUOTE_BTN_STYLE, 'data-mind-quote': item.seq,
            onClick: () => setQuoteDraft({ seq: item.seq, authorName: author, excerpt: quoteExcerptOf(item) }) }, '引用'),
          receipt ? h(CopyButton, { text: item.body ?? '' }) : null,
          h('span', { style: { flex: 1 } }),
          pending ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-work-dismiss': item.seq,
            disabled: !canWrite || !!deciding, onClick: () => decideWork(item, false) }, '暂不执行') : null,
          proposalAction ? h(Button, { variant: 'primary', size: 'sm', 'data-mind-work-confirm': item.seq,
            disabled: blocked, onClick: () => decideWork(item, true) },
          deciding === item.seq ? '处理中…' : projectEnded ? '已结项' : retry ? '重派原工单' : '确认执行') : null,
          canReview && !editing ? h(Button, { variant: 'ghost', size: 'sm', icon: 'undo', 'data-mind-work-reject': item.seq,
            disabled: busy, onClick: () => start('rejected') }, '打回') : null,
          canReview && !editing ? h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-work-accept': item.seq,
            disabled: busy, onClick: () => start('done') }, '验收通过') : null,
          canRework && !editing ? h(Button, { variant: 'primary', size: 'sm', 'data-mind-work-rework': item.seq,
            disabled: blocked, onClick: () => start('rework') },
          projectEnded ? '已结项' : !view.workDirectory ? '请先选择工作目录' : item.state === 'open' ? '重试返工' : '安排返工') : null));
      }

      const renderItem = (item, index) => {
        const key = item.key ?? `${item.kind}-${item.seq ?? index}`;
        const liBase = {
          key, 'data-seq': item.seq, 'data-mind-room-item': item.kind, listStyle: 'none', minWidth: 0,
        };
        const bubbleOutline = highlightSeq !== null && highlightSeq === item.seq ? `2px solid ${T.brand}` : undefined;
        if (item.kind === 'proposal' || item.kind === 'receipt') {
          return h('li', { ...liBase, style: { outline: bubbleOutline, borderRadius: 12 } }, workCard(item));
        }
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
          const hasUserAvatar = typeof item.avatarUrl === 'string' && item.avatarUrl.length > 0;
          return h('li', {
            ...liBase, 'data-highlighted': highlightSeq === item.seq ? 'true' : undefined,
            style: { display: 'flex', justifyContent: 'flex-end', ...(hasUserAvatar ? { alignItems: 'flex-start', gap: 8 } : {}) },
          },
            h('div', {
              'data-mind-bubble': 'user',
              style: {
                maxWidth: '78%', background: T.brandSoft, color: T.text, border: `1px solid ${T.border}`,
                borderRadius: '12px 12px 3px 12px', padding: '7px 12px 5px', minWidth: 0, boxShadow: T.shadow,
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
              }, '引用'))),
            hasUserAvatar ? h('div', { style: { paddingTop: 1 } },
              h(PersonAvatar, { src: item.avatarUrl, kind: 'dot', size: 32 })) : null);
        }
        return h('li', { ...liBase, 'data-highlighted': highlightSeq === item.seq ? 'true' : undefined, style: { display: 'flex', gap: 10, alignItems: 'flex-start' } },
          h('div', { style: { paddingTop: 1, flex: '0 0 auto' } },
            h(PersonAvatar, { kind: item.avatarKind, color: item.color, size: 36, src: item.avatarUrl })),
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
                background: T.bg, border: `1px solid ${T.border}`, borderRadius: '3px 12px 12px 12px',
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
      const quietIconBtn = (active) => ({
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
        padding: '4px 8px', borderRadius: 7, fontSize: 12, lineHeight: '18px', cursor: 'pointer',
        fontFamily: T.font, border: `1px solid ${active ? T.brand : 'transparent'}`,
        background: active ? T.brandSoft : 'transparent', color: active ? T.brand : T.text2,
      });
      const narrowRoom = roomWidth < 840;
      const fq = memberFilter.trim().toLowerCase();
      const railMembers = fq
        ? participants.filter((m) => [m.displayName, m.postLabel, m.seatId].some((v) => String(v ?? '').toLowerCase().includes(fq)))
        : participants;

      const insertSnippetAtCaret = (before, after = '') => {
        if (!canWrite) return;
        const el = inputRef.current;
        const pos = el && Number.isSafeInteger(el.selectionStart) ? Math.min(el.selectionStart, draft.length) : draft.length;
        const next = draft.slice(0, pos) + before + after + draft.slice(pos);
        const caret = pos + before.length;
        setDraft(next);
        setMention(null);
        try {
          el?.focus?.();
          if (el && typeof el.setSelectionRange === 'function') el.setSelectionRange(caret, caret);
        } catch { /* 测试环境不支持选区时忽略 */ }
      };

      const settingsPanelNode = settingsOpen ? h('div', {
        id: 'mind-room-settings-panel', 'data-mind-room-settings': true,
        style: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, fontSize: 12, color: T.text2,
          padding: '8px 14px', borderBottom: `1px solid ${T.border}`, background: T.layer1, flexShrink: 0,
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
        h('option', { value: 'off' }, '关闭'))))
        : h('div', { id: 'mind-room-settings-panel', hidden: true, 'data-mind-room-settings-placeholder': true });

      const noticeBarNode = (readOnly || projectEnded || noticeText) ? h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexShrink: 0,
          padding: '5px 14px', fontSize: 11.5, lineHeight: '18px',
          borderBottom: `1px solid ${T.border}`,
          background: projectEnded ? T.warnSoft : T.bg,
        },
      },
      h('span', { style: { fontSize: 10.5, color: projectEnded ? T.warn : T.text3, flex: '0 0 auto' } },
        projectEnded ? '完结' : readOnly ? '状态' : '公告'),
      readOnly || projectEnded ? h('span', { 'data-mind-room-notice': true, style: { fontSize: 11.5, color: projectEnded ? T.warn : T.text2 } }, translate('discussion.readOnly'))
        : h('span', {
          'data-mind-room-notice': true, title: noticeText,
          style: { fontSize: 11.5, color: T.text3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
        }, noticeText.length > 80 ? `${noticeText.slice(0, 80)}…` : noticeText),
      projectEnded && noticeText ? h('span', {
        title: noticeText, style: { fontSize: 11, color: T.text3, marginLeft: 'auto', maxWidth: '45%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, `公告：${noticeText}`) : null) : null;

      const memberCardNode = openMember ? h('div', {
        'data-mind-member-card': openMember.seatId,
        style: {
          display: 'flex', flexDirection: 'column', gap: 7, padding: '9px 14px', flexShrink: 0,
          borderBottom: `1px solid ${T.border}`, background: T.layer1, minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: T.text2 } },
        h(PersonAvatar, { kind: openMember.avatarKind, color: openMember.color, size: 26, src: openMember.avatarUrl }),
        h('span', { style: { color: T.text, fontWeight: 650, fontSize: 12.5 } }, openMember.displayName),
        h('span', { style: { fontFamily: T.mono, color: T.text3, fontSize: 11 } }, openMember.seatId),
        h('span', null, `状态：${statusLabelMap[openMember.state] || openMember.state || '未知'}（${openMember.state || 'unknown'}）${openMember.ready === false ? ' · 未就绪' : ''}`),
        h('button', {
          type: 'button', 'data-mind-card-mention': openMember.seatId, disabled: !canWrite,
          onClick: () => insertSnippetAtCaret(`@${openMember.displayName} `),
          style: { ...QUOTE_BTN_STYLE, fontSize: 11.5, color: canWrite ? T.brand : T.text3, padding: '2px 6px', border: `1px solid ${T.border2}`, borderRadius: 5 },
        }, '@ 提到 TA'),
        typeof onOpenSettings === 'function' ? h(Button, {
          variant: 'ghost', size: 'sm', 'data-mind-go-persona-settings': true,
          onClick: () => onOpenSettings(), title: '去设置页配头像、建人设卡',
          style: { fontSize: 11.5, padding: '2px 8px' },
        }, '去设置页配头像/建卡') : null,
        h('button', {
          type: 'button', 'aria-label': '收起成员设置', 'data-mind-member-close': true,
          onClick: () => setOpenMemberId(null),
          style: { ...QUOTE_BTN_STYLE, marginLeft: 'auto', fontSize: 14, color: T.text2, padding: '0 4px' },
        }, '×')),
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
          style: { ...inputStyle, flex: '1 1 200px', minWidth: 140, fontFamily: T.mono, fontSize: 11.5 },
        }),
        h(Button, {
          variant: 'secondary', size: 'sm', 'data-mind-member-model-save': true,
          onClick: () => saveModelOverride(openMember.seatId),
        }, '保存模型'),
        h(Button, {
          variant: openMember.enabled === false ? 'primary' : 'secondary', size: 'sm', 'data-mind-member-toggle-enabled': true,
          onClick: () => saveMember(openMember.seatId, { enabled: !openMember.enabled }),
        }, openMember.enabled === false ? '恢复参与' : '暂停参与')),
      h('div', { style: { fontSize: 11, color: T.text3, lineHeight: 1.45 } },
        openMember.reasons?.length ? `最近原因：${openMember.reasons.join('；')} · ` : '最近原因：无 · ',
        '模型顶班在同一持久会话内切换，人设与显示名跟随新模型、记忆保留。')) : null;

      const headerNode = h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flexShrink: 0,
          padding: '9px 14px', background: T.layer1, borderBottom: `1px solid ${T.border}`,
        },
      },
      h('span', {
        style: {
          width: 28, height: 28, borderRadius: '50%', background: T.brandSoft, color: T.brand,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
        },
      }, h(Icon, { name: 'chat', size: 15 })),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' } },
        h('select', {
          'aria-label': translate('discussion.project'), 'data-mind-discussion-project': true,
          value: projectId, onChange: (e) => setProjectId(e.target.value),
          style: {
            ...inputStyle, background: 'transparent', border: '1px solid transparent',
            fontWeight: 650, fontSize: 13.5, padding: '3px 4px', borderRadius: 6, maxWidth: '100%', cursor: 'pointer',
          },
        }, orderedProjects.map((p) => h('option', { key: p.projectId, value: p.projectId }, `${p.projectId} · ${ROOM_PROJECT_STATE[p.state] ?? p.state}`)))),
      h('span', { style: { fontSize: 11.5, color: T.text3 } },
        view?.messageCount != null ? `${participants.length} 人 · ${view.messageCount} 条发言` : `${participants.length} 人`),
      waiting.length ? h(Button, {
        variant: 'ghost', size: 'sm', 'data-mind-room-waiting': true,
        title: waiting.length > 1 ? '依次跳到待处理的交付' : '跳到工单 ' + waiting[0].intentId,
        style: { color: T.brand, background: T.brandSoft }, disabled: !!deciding,
        onClick: () => {
          const next = waiting.find(i => i.seq > (lastReceiptJump.current ?? 0)) ?? waiting[0];
          lastReceiptJump.current = next.seq;
          jumpToQuote(next.seq);
        },
      }, waitingLabel) : null,
      h('div', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', 'data-mind-room-members-toggle': true, 'data-mind-disclosure-toggle': true,
          'aria-expanded': memberRailOpen ? 'true' : 'false', 'aria-controls': 'mind-room-member-rail',
          'aria-label': memberRailOpen ? '收起群成员栏' : '展开群成员栏',
          onClick: () => setMemberRailOpen((v) => !v), title: memberRailOpen ? '收起群成员栏' : '展开群成员栏',
          style: quietIconBtn(memberRailOpen),
        }, h(Icon, { name: 'people', size: 13 }), `${participants.length}`,
        h('span', { 'data-mind-ui': 'disclosure-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 11 }))),
        h('button', {
          type: 'button', 'data-mind-room-settings-toggle': true, 'data-mind-disclosure-toggle': true,
          'aria-expanded': settingsOpen ? 'true' : 'false', 'aria-controls': 'mind-room-settings-panel',
          'aria-label': settingsOpen ? '收起房间设置' : '展开房间设置',
          onClick: () => setSettingsOpen((v) => !v),
          style: quietIconBtn(settingsOpen),
        }, h('span', { 'data-mind-ui': 'disclosure-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 11 })),
        settingsOpen ? '收起房间设置' : '展开房间设置'),
        h(Button, {
          variant: 'ghost', size: 'sm', icon: 'refresh', 'data-mind-room-refresh': true,
          onClick: () => load(), disabled: loading || !projectId || !sessionId,
        }, loading && !view ? translate('discussion.loading') : translate('discussion.refresh')),
        h(Button, {
          variant: roomBusy ? 'danger' : 'ghost', size: 'sm', 'data-mind-room-stop': true,
          onClick: stopRoom, disabled: !canWrite || busyAction || sending,
        }, roomBusy ? '停止发言' : '停止')));

      const timelineNode = h('div', {
        style: { position: 'relative', minWidth: 0, minHeight: 0, flex: '1 1 auto', display: 'flex', flexDirection: 'column' },
      },
      h('ol', {
        'data-mind-discussion-timeline': true, 'aria-label': translate('discussion.tab'),
        ref: listRef, onScroll: handleScroll,
        style: {
          margin: 0, padding: '14px 16px', listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 12,
          overflowY: 'auto', overscrollBehavior: 'contain', flex: '1 1 auto', minHeight: 180, minWidth: 0,
          background: T.layer1, border: 'none',
        },
      },
      items.length === 0
        ? h('li', { style: { listStyle: 'none', textAlign: 'center', color: T.text3, fontSize: 12.5, padding: '30px 8px' } },
          loading ? translate('discussion.loading') : readOnly ? translate('discussion.readOnly') : '这个房间还很安静，说第一句话吧。')
        : items.map(renderItem)),
      newBelow ? h('button', {
        type: 'button', 'data-mind-new-below': true, onClick: scrollToLatest,
        style: {
          position: 'absolute', bottom: 12, left: '50%', transform: 'translateX(-50%)',
          padding: '4px 14px', borderRadius: 999, border: `1px solid ${T.brand}`,
          background: T.bg, color: T.brand, fontWeight: 600, fontSize: 11.5, cursor: 'pointer', fontFamily: T.font, boxShadow: T.shadow,
        },
      }, '↓ 有新消息') : null);

      const mentionPopupNode = mention && mentionCandidates.length > 0 ? h('div', {
        ref: mentionPopupRef, 'data-mind-mention-popup': true, role: 'listbox',
        onMouseDown: (e) => e.preventDefault(),
        style: {
          position: 'absolute', bottom: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 30,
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
      h(PersonAvatar, { kind: m.avatarKind, color: m.color, size: 22, src: m.avatarUrl }),
      h('span', { style: { color: T.text, fontWeight: 600 } }, `@${m.displayName}`),
      m.postLabel ? h('span', { style: { fontSize: 11, color: T.text3 } }, m.postLabel) : null,
      m.isAdmin ? h('span', { style: { marginLeft: 'auto', fontSize: 10.5, color: T.brand } }, '接话') : null))) : null;

      const composerNode = h('div', {
        style: {
          position: 'relative', display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flexShrink: 0,
          padding: '7px 14px 10px', background: T.bg, borderTop: `1px solid ${T.border}`,
        },
      },
      quoteDraft ? h('div', {
        'data-mind-quote-draft': true,
        style: {
          display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: T.text2,
          background: T.layer2, borderLeft: `3px solid ${T.brand}`, borderRadius: 5, padding: '4px 8px', minWidth: 0,
        },
      },
      h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        `引用 ${quoteDraft.authorName || ''}：${quoteDraft.excerpt || `回复 #${quoteDraft.seq}`}`),
      h('button', {
        type: 'button', 'aria-label': '取消引用', 'data-mind-quote-cancel': true, onClick: () => setQuoteDraft(null),
        style: { ...QUOTE_BTN_STYLE, fontSize: 14, color: T.text2 },
      }, '×')) : null,

      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0, minHeight: 22 } },
        participants.some((m) => m.ready !== false) ? h('div', {
          'data-mind-at-chips': true, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, minWidth: 0 },
        },
        h('span', { style: { fontSize: 11, color: T.text3, marginRight: 2 } }, '点名'),
        participants.filter((m) => m.ready !== false).map((m) => {
          const on = checkedSeatIds.includes(m.seatId);
          return h('button', {
            type: 'button', key: m.seatId, 'data-mind-at-chip': m.seatId, 'aria-pressed': on ? 'true' : 'false',
            disabled: !canWrite,
            onClick: () => setCheckedSeatIds((cur) => on ? cur.filter((id) => id !== m.seatId) : [...cur, m.seatId]),
            style: {
              padding: '1px 8px', borderRadius: 10, fontSize: 11, lineHeight: '17px', fontWeight: on ? 600 : 500,
              cursor: canWrite ? 'pointer' : 'not-allowed', fontFamily: T.font,
              background: on ? T.brandSoft : T.layer1, color: on ? T.brand : T.text2,
              border: `1px solid ${on ? T.brand : T.border}`, opacity: canWrite ? 1 : 0.5,
            },
          }, m === view.lead && m.displayName !== 'Lead' ? '@' + m.displayName + ' · Lead' : '@' + m.displayName);
        })) : null,
        h('button', {
          type: 'button', 'data-mind-insert-code': true, disabled: !canWrite, title: '在光标处插入代码块模板',
          onClick: () => insertSnippetAtCaret('\n```\n', '\n```\n'),
          style: { ...quietIconBtn(false), marginLeft: 'auto', fontSize: 11, padding: '2px 7px', color: T.text3 },
        }, '插入代码块')),

      h('div', { style: { position: 'relative', minWidth: 0 } },
        mentionPopupNode,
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
            resize: 'none', minHeight: 48, maxHeight: 180, width: '100%', boxSizing: 'border-box',
            color: T.text, background: T.layer1, border: `1px solid ${T.border}`,
            borderRadius: 8, padding: '8px 10px', fontFamily: T.font, fontSize: 13, lineHeight: 1.6,
            minWidth: 0,
          },
        })),

      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
        h(Button, {
          variant: 'primary', size: 'sm', icon: 'send', 'data-mind-discussion-send': true,
          onClick: () => send(false), disabled: !canWrite || !draft.trim() || sending,
          style: { padding: '5px 16px', borderRadius: 8, fontWeight: 600 },
        }, sending ? translate('discussion.sending')
          : checkedSeatIds.length > 0 ? `发送（叫 ${checkedSeatIds.map(nameOfSeat).join('、')} 回应）` : translate('discussion.send')),
        h(Button, {
          variant: 'ghost', size: 'sm', 'data-mind-silent-send': true,
          onClick: () => send(true), disabled: !canWrite || !draft.trim() || sending,
          style: { fontSize: 11.5 },
        }, '仅记录'),
        h('span', { style: { fontSize: 11, color: T.text3, marginLeft: 'auto' } },
          readOnly ? translate('discussion.readOnly')
            : checkedSeatIds.length > 0 ? '只叫勾选成员回应 · 改文件前会请你确认'
              : 'Enter 发送 · Shift+Enter 换行 · @ 可点名')));

      const renderRailMember = (m) => {
        const isLead = m === view.lead;
        const expanded = isLead ? checkedSeatIds.includes(m.seatId) : openMemberId === m.seatId;
        const reasonsTitle = isLead ? '点名主会话的 Lead。群里只使用公开发言和共享资料。'
          : Array.isArray(m.reasons) && m.reasons.length ? m.reasons.join('；') : m.seatId;
        const dotColor = m.busy ? T.brand : m.enabled === false ? T.text3 : m.ready !== false ? T.success : T.warn;
        const nameRow = h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 } },
          h('span', { style: { fontSize: 12.5, fontWeight: 600, color: T.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.displayName),
          h('span', {
            title: m.busy ? '发言中' : m.enabled === false ? '暂停' : '在线',
            style: { width: 6, height: 6, borderRadius: 3, background: dotColor, display: 'inline-block', flex: '0 0 auto', marginLeft: 'auto' },
          }));
        const metaTags = h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', fontSize: 10.5, lineHeight: '15px', color: T.text3 } },
          isLead ? h('span', { style: { color: T.brand } }, '主会话 · Lead') : m.postLabel ? h('span', null, m.postLabel) : null,
          m.isAdmin ? h('span', { style: { color: T.brand, fontWeight: 600 } }, '接话') : null,
          m.isOwner ? h('span', { style: { color: T.text2 } }, '负责人') : null,
          m.busy ? h('span', { style: { color: T.brand, fontWeight: 600 } }, '· 发言中') : null,
          m.ready === false ? h('span', {
            'data-mind-member-warn': m.seatId, title: reasonsTitle,
            style: { width: 6, height: 6, borderRadius: 3, background: T.warn, display: 'inline-block', flex: '0 0 auto' },
          }) : null,
          m.enabled === false ? h('span', { style: { color: T.text3 } }, '暂停') : null);
        return h('button', {
          type: 'button', key: m.seatId, 'data-mind-room-member': m.seatId,
          ...(isLead ? { 'aria-pressed': expanded ? 'true' : 'false', disabled: !canWrite } : { 'aria-expanded': expanded ? 'true' : 'false' }),
          title: reasonsTitle,
          onClick: () => {
            if (isLead) setCheckedSeatIds(cur => expanded ? cur.filter(id => id !== m.seatId) : [...cur, m.seatId]);
            else setOpenMemberId(expanded ? null : m.seatId);
            if (!expanded && narrowRoom) setMemberRailOpen(false);
          },
          style: {
            display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', width: '100%', textAlign: 'left',
            borderRadius: 8, cursor: 'pointer', fontFamily: T.font,
            border: `1px solid ${expanded ? T.border2 : 'transparent'}`,
            background: expanded ? T.brandSoft : 'transparent',
            color: T.text, opacity: m.enabled === false ? 0.5 : 1, maxWidth: '100%', boxSizing: 'border-box',
          },
        },
        h(PersonAvatar, { kind: m.avatarKind, color: m.color, size: 30, src: m.avatarUrl }),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 auto' } }, nameRow, metaTags));
      };

      const railNode = memberRailOpen ? h('aside', {
        id: 'mind-room-member-rail', 'data-mind-room-member-rail': true, 'aria-label': '群成员列表',
        style: {
          width: 224, flexShrink: 0, background: T.layer1, borderLeft: `1px solid ${T.border}`,
          display: 'flex', flexDirection: 'column', minHeight: 0,
          ...(narrowRoom ? { position: 'absolute', right: 0, top: 0, bottom: 0, zIndex: 24, boxShadow: T.shadow } : {}),
        },
      },
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '10px 12px 6px', fontSize: 12, fontWeight: 600, color: T.text2, flexShrink: 0,
        },
      },
      h('span', null, `群成员（${participants.length}）`),
      narrowRoom ? h('button', {
        type: 'button', 'aria-label': '收起成员栏', onClick: () => setMemberRailOpen(false),
        style: { ...QUOTE_BTN_STYLE, fontSize: 13 },
      }, '×') : null),
      h('div', { style: { padding: '0 10px 8px', flexShrink: 0 } },
        h('input', {
          type: 'text', value: memberFilter, placeholder: '搜索昵称 / 岗位…',
          'aria-label': '搜索群成员', 'data-mind-member-filter': true,
          onChange: (e) => setMemberFilter(e.target.value ?? ''),
          style: {
            width: '100%', boxSizing: 'border-box', fontFamily: T.font, fontSize: 11.5,
            padding: '4px 8px', borderRadius: 6, color: T.text, background: T.bg, border: `1px solid ${T.border}`,
          },
        })),
      h('div', {
        role: 'group', 'aria-label': '房间成员',
        style: { flex: '1 1 auto', overflowY: 'auto', overscrollBehavior: 'contain', padding: '0 6px 10px', display: 'flex', flexDirection: 'column', gap: 2, minHeight: 0 },
      },
      railMembers.length === 0 ? h('div', { style: { padding: '14px 8px', fontSize: 11.5, color: T.text3, textAlign: 'center' } },
        participants.length === 0 ? '还没有席位成员' : '没有匹配的成员') : null,
      railMembers.map(renderRailMember)))
        : h('div', { id: 'mind-room-member-rail', hidden: true, 'data-mind-room-member-rail-placeholder': true });

      return h('div', {
        ref: roomRootRef,
        'data-mind-discussion-room': projectId || true,
        'aria-label': translate('discussion.tab'),
        style: {
          display: 'flex', flexDirection: 'row', flex: '1 1 auto', height: '100%',
          minHeight: 0, minWidth: 0, overflow: 'hidden', boxSizing: 'border-box',
          border: `1px solid ${T.border}`, borderRadius: T.radius, background: T.bg, boxShadow: T.shadow,
          position: 'relative',
        },
      },
      h('div', { style: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0, minHeight: 0 } },
        headerNode, settingsPanelNode, noticeBarNode,
        !sessionId ? h(Banner, { tone: 'warn', role: 'note', style: { flexShrink: 0, margin: '8px 12px 0' } },
          translate(multipleSessions ? 'discussion.multipleSessions' : 'discussion.noSession'))
          : !projectId ? h(Banner, { tone: 'neutral', role: 'note', style: { flexShrink: 0, margin: '8px 12px 0' } }, translate('discussion.noProject')) : null,
        error ? h(Banner, { tone: 'danger', role: 'alert', style: { flexShrink: 0, margin: '8px 12px 0' } }, error) : null,
        hint ? h('div', { role: 'status', style: { fontSize: 11.5, color: T.text3, flexShrink: 0, margin: '4px 12px 0' } }, hint) : null,
        memberCardNode, timelineNode, composerNode),
      railNode);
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
      h('div', { 'data-mind-ui': 'search', style: { flexShrink: 0 } },
        h(Icon, { name: 'search', size: 14, style: { color: T.text3 } }),
        h('input', {
          type: 'search', 'data-mind-doc-search': true, 'data-mind-ui': 'search-input', value: ui.query ?? '', placeholder: '筛选标题 / 范围…',
          onChange: (e) => patch({ query: e.target.value }),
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
        key: d.id, 'data-mind-skill-item': d.id, 'data-mind-interactive': 'true',
        style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', borderColor: ui.selectedId === d.id ? T.brand : T.border },
        onClick: () => openSkill(d.id),
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
        h('button', {
          type: 'button', 'data-mind-skill-open': d.id, 'data-mind-ui': 'row-title',
          style: { textAlign: 'left', fontSize: 13, fontWeight: 600, lineHeight: 1.5 },
          onClick: (e) => { if (e?.stopPropagation) e.stopPropagation(); openSkill(d.id); },
        }, h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.name)),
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
      /** 岗位 / 席位装载共用一张表单：字段标签、说明、按钮可用态与状态行只维护这一处。 */
      const skillLoaderForm = (cfg) => {
        const idVal = String(cfg.idValue ?? '');
        const skillVal = String(cfg.skillValue ?? '');
        const filled = Boolean(idVal.trim() && skillVal.trim());
        const ready = filled && !cfg.busy;
        const status = cfg.busy ? '正在提交…'
          : filled ? `目标：${idVal.trim()} · 技能 ${skillVal.trim()}`
            : `填写${cfg.scopeLabel}与技能后，装载/卸载按钮才可用`;
        const inputStyle = {
          width: '100%', boxSizing: 'border-box', padding: '6px 9px',
          fontFamily: T.mono, fontSize: 12, lineHeight: '18px',
        };
        return h('div', { 'data-mind-form': cfg.form, 'data-mind-ui': 'form-grid' },
          h('label', { 'data-mind-ui': 'field' },
            h('span', { 'data-mind-ui': 'field-label' }, cfg.idLabel),
            h('input', {
              ...cfg.idAttrs, 'data-mind-ui': 'input', list: cfg.idList, value: idVal,
              placeholder: cfg.idPlaceholder, onChange: (e) => cfg.onId(e.target.value), style: inputStyle,
            }),
            h('span', { 'data-mind-ui': 'field-hint' }, cfg.idHint)),
          h('label', { 'data-mind-ui': 'field' },
            h('span', { 'data-mind-ui': 'field-label' }, cfg.skillLabel),
            h('input', {
              ...cfg.skillAttrs, 'data-mind-ui': 'input', list: cfg.skillList, value: skillVal,
              placeholder: cfg.skillPlaceholder, onChange: (e) => cfg.onSkill(e.target.value), style: inputStyle,
            }),
            h('span', { 'data-mind-ui': 'field-hint' }, cfg.skillHint)),
          h('div', { 'data-mind-ui': 'form-actions' },
            h(Button, { variant: 'primary', size: 'sm', ...cfg.mountAttrs, disabled: !ready, onClick: cfg.onMount }, cfg.mountLabel),
            h(Button, { variant: 'secondary', size: 'sm', ...cfg.unmountAttrs, disabled: !ready, onClick: cfg.onUnmount }, cfg.unmountLabel)),
          h('div', { 'data-mind-ui': 'form-status', 'data-mind-ready': ready ? 'true' : 'false' }, status));
      };
      const postLoader = skillLoaderForm({
        form: 'post-skill', scopeLabel: '岗位',
        idLabel: '岗位 ID', skillLabel: '技能 ID',
        idAttrs: { 'data-mind-post-id': true }, skillAttrs: { 'data-mind-post-skill': true },
        idList: 'mind-post-id-list', skillList: 'mind-skill-name-list',
        idPlaceholder: '如 plugin-eng', skillPlaceholder: '如 mind-verify',
        idHint: '已有岗位卡可在下方点「选择」填入', skillHint: '来自技能库、内建技能或下方已有技能',
        idValue: ui.postId, skillValue: ui.postSkill, busy: Boolean(ui.busy),
        onId: (value) => patch({ postId: value }), onSkill: (value) => patch({ postSkill: value }),
        mountAttrs: { 'data-mind-post-mount': true }, unmountAttrs: { 'data-mind-post-unmount': true },
        mountLabel: '装载到岗位', unmountLabel: '从岗位卸载',
        onMount: () => postSkill(ui.postId.trim(), ui.postSkill.trim(), true),
        onUnmount: () => postSkill(ui.postId.trim(), ui.postSkill.trim(), false),
      });
      const seatLoader = skillLoaderForm({
        form: 'seat-skill', scopeLabel: '席位',
        idLabel: '席位 ID', skillLabel: '技能 ID',
        idAttrs: { 'data-mind-seat-id': true }, skillAttrs: { 'data-mind-seat-skill': true },
        idList: 'mind-seat-id-list', skillList: 'mind-skill-name-list',
        idPlaceholder: '如 art-p1', skillPlaceholder: '如 mind-verify',
        idHint: '已有席位可在下方点「选择」填入', skillHint: '来自岗位继承、技能库或内建技能',
        idValue: ui.seatId, skillValue: ui.seatSkill, busy: Boolean(ui.busy),
        onId: (value) => patch({ seatId: value }), onSkill: (value) => patch({ seatSkill: value }),
        mountAttrs: { 'data-mind-seat-mount': true }, unmountAttrs: { 'data-mind-seat-unmount': true },
        mountLabel: '为席位装载', unmountLabel: '从席位卸载',
        onMount: () => seatSkill(ui.seatId.trim(), ui.seatSkill.trim(), true),
        onUnmount: () => seatSkill(ui.seatId.trim(), ui.seatSkill.trim(), false),
      });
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
            : h(Card, { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              h('label', { 'data-mind-ui': 'field' },
                h('span', { 'data-mind-ui': 'field-label' }, '技能名（kebab-case）'),
                h('input', {
                  'data-mind-skill-name': true, 'data-mind-ui': 'input', value: ui.name, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ name: e.target.value }),
                  style: { padding: '7px 10px', fontFamily: T.mono, fontSize: 12, boxSizing: 'border-box', width: '100%' },
                }),
                h('span', { 'data-mind-ui': 'field-hint' }, '小写字母与短横线，例如 deploy-check。')),
              h('label', { 'data-mind-ui': 'field' },
                h('span', { 'data-mind-ui': 'field-label' }, '描述（什么时候加载它）'),
                h('input', {
                  'data-mind-skill-description': true, 'data-mind-ui': 'input', value: ui.description, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ description: e.target.value }),
                  style: { padding: '7px 10px', fontFamily: T.font, fontSize: 12.5, boxSizing: 'border-box', width: '100%' },
                }),
                h('span', { 'data-mind-ui': 'field-hint' }, '一句话说明什么时候该加载这张技能。')),
              h('label', { 'data-mind-ui': 'field' },
                h('span', { 'data-mind-ui': 'field-label' }, '技能正文 / SKILL.md'),
                h('textarea', {
                  'data-mind-skill-content': true, 'data-mind-ui': 'input', rows: 14, value: ui.content, disabled: Boolean(ui.busy),
                  onChange: (e) => patch({ content: e.target.value }),
                  placeholder: '正文（以 --- front matter 开头则原样保存；否则服务端自动补 name/description）',
                  style: { resize: 'vertical', minHeight: 240, padding: '10px 12px', fontFamily: T.mono, fontSize: 12, lineHeight: 1.65, boxSizing: 'border-box', width: '100%' },
                }),
                h('span', { 'data-mind-ui': 'field-hint' }, '正文写清步骤、适用边界与验收；front matter 可省略。')),
              h('div', { 'data-mind-ui': 'form-actions', style: { alignSelf: 'stretch', justifyContent: 'space-between' } },
                h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
                  h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-skill-save': true, disabled: Boolean(ui.busy), onClick: saveSkill }, ui.busy ? '保存中…' : '保存草稿'),
                  h(Button, { variant: 'primary', size: 'sm', icon: 'send', 'data-mind-skill-save-export': true, disabled: Boolean(ui.busy), onClick: saveAndExportSkill }, '保存并导出'),
                  h(Button, { variant: 'secondary', size: 'sm', icon: 'send', 'data-mind-skill-export-current': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => exportSkill(false) }, '导出到宿主技能目录')),
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                  h(Button, { variant: 'ghost', size: 'sm', icon: 'send', 'data-mind-skill-export-force': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => patch({ forceExportArmed: true, deleteArmed: false, error: null }) }, '强制导出（覆盖文件）'),
                  h(Button, { variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-skill-delete-current': true, disabled: Boolean(ui.busy) || !ui.selectedId, onClick: () => patch({ deleteArmed: true, forceExportArmed: false, error: null }) }, '删除草稿/技能'))),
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
          h('datalist', { id: 'mind-post-id-list' }, posts.map((p) => h('option', { key: p.postId, value: p.postId }))),
          postLoader,
          posts.length === 0
            ? h(Empty, { icon: 'shield', variant: 'inline' }, '还没有岗位卡。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, posts.map((p) => h(Card, {
              key: p.postId, 'data-mind-post-skill-row': p.postId, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '9px 12px' },
            },
            h('span', { style: { fontFamily: T.mono, fontSize: 12, color: T.text, fontWeight: 600 } }, p.postId),
            h(Badge, { tone: p.status === 'ok' ? 'success' : 'danger' }, p.status === 'ok' ? '岗位卡正常' : '岗位卡无效'),
            h(Button, { variant: 'ghost', size: 'sm', 'data-mind-post-pick': p.postId, 'aria-label': `选择岗位 ${p.postId}`, onClick: () => patch({ postId: p.postId }) }, '选择'),
            (p.skills || []).length === 0 ? h('span', { style: { fontSize: 11.5, color: T.text3 } }, '未引用技能')
              : (p.skills || []).map((s) => h('span', { key: s, 'data-mind-ui': 'tag', 'data-mind-tone': 'brand' },
                s, h('button', {
                  type: 'button', 'aria-label': `从岗位 ${p.postId} 卸载技能 ${s}`, 'data-mind-post-skill-remove': `${p.postId}:${s}`,
                  'data-mind-ui': 'tag-remove',
                  disabled: Boolean(ui.busy), onClick: () => postSkill(p.postId, s, false),
                }, '×'))))))),

        h(Panel, { title: '席位技能覆盖', icon: 'people', subtitle: '有效技能 =（岗位技能 ∪ 席位追加）− 席位停用；只影响该席位，不修改岗位卡' },
          h('datalist', { id: 'mind-seat-id-list' }, seats.map((x) => h('option', { key: x.seatId, value: x.seatId }, `${x.project}/${x.seatId}`))),
          seatLoader,
          seats.length === 0
            ? h(Empty, { icon: 'people', variant: 'inline' }, '还没有活跃席位。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, seats.map((s) => h(Card, {
              key: `${s.project}/${s.seatId}`, 'data-mind-seat-skill-row': s.seatId, style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '9px 12px' },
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
                  key: name, 'data-mind-ui': 'tag', 'data-mind-tone': extra ? 'success' : 'brand',
                }, name, extra ? '（追加）' : '', h('button', {
                  type: 'button', 'aria-label': `从席位 ${s.seatId} 卸载技能 ${name}`, 'data-mind-seat-skill-remove': `${s.seatId}:${name}`,
                  'data-mind-ui': 'tag-remove',
                  disabled: Boolean(ui.busy), onClick: () => seatSkill(s.seatId, name, false),
                }, '×'));
              }),
            (s.skillOverrides || []).filter((o) => o.mounted === 0).map((o) => h('button', {
              key: `restore-${o.name}`, type: 'button', 'data-mind-seat-skill-restore': `${s.seatId}:${o.name}`, disabled: Boolean(ui.busy),
              'data-mind-ui': 'tag-restore',
              onClick: () => seatSkill(s.seatId, o.name, true),
            }, `恢复继承 ${o.name}`)))))));
    }

    const AVATAR_FILE_ACCEPT = 'image/png,image/jpeg,image/webp';
    const GEOMETRY_AVATAR_OPTIONS = [
      ['dot', '圆点'], ['fish', '小鱼'], ['dragon', '小龙'], ['cat', '小猫'],
      ['leaf', '叶片'], ['crescent', '弯月'], ['flower', '花'], ['fox', '狐耳'],
      ['fan', '折扇'], ['wave', '声波'], ['star', '星芒'], ['prism', '棱镜'],
    ];

    function normalizeLeadPersona(v) {
      const raw = v && typeof v === 'object' ? v : {};
      return {
        enabled: Boolean(raw.enabled),
        mode: raw.mode === 'fixed' ? 'fixed' : 'follow-model',
        personaId: raw.personaId ?? null,
        personaMode: raw.personaMode === 'light' ? 'light' : 'medium',
      };
    }

    /** 选图后居中裁成正方形并缩到 256×256，优先 webp 0.86，不支持时回退 png；无浏览器 API 环境抛出可读错误。 */
    async function defaultProcessAvatarFile(file) {
      if (typeof FileReader === 'undefined' || typeof Image === 'undefined' || typeof document === 'undefined') {
        throw new Error('当前环境不支持本地上传头像');
      }
      if (!file) throw new Error('请先选择要上传的图片');
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('读取图片文件失败'));
        reader.onload = () => resolve(String(reader.result || ''));
        reader.readAsDataURL(file);
      });
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('图片加载失败，请换一张 PNG/JPEG/WebP 图片'));
        el.src = dataUrl;
      });
      const w = Number(img.naturalWidth || img.width) || 0;
      const hgt = Number(img.naturalHeight || img.height) || 0;
      if (w <= 0 || hgt <= 0) throw new Error('图片尺寸无效');
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const ctx2d = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
      if (!ctx2d || typeof canvas.toDataURL !== 'function') throw new Error('当前环境不支持本地上传头像');
      const side = Math.min(w, hgt);
      const sx = Math.floor((w - side) / 2);
      const sy = Math.floor((hgt - side) / 2);
      ctx2d.clearRect(0, 0, 256, 256);
      ctx2d.drawImage(img, sx, sy, side, side, 0, 0, 256, 256);
      let out = canvas.toDataURL('image/webp', 0.86);
      let mime = 'image/webp';
      if (typeof out !== 'string' || !out.startsWith('data:image/webp')) {
        out = canvas.toDataURL('image/png');
        mime = 'image/png';
      }
      const comma = typeof out === 'string' ? out.indexOf(',') : -1;
      const dataBase64 = comma >= 0 ? out.slice(comma + 1) : '';
      if (!dataBase64) throw new Error('图片编码失败，请换一张图片重试');
      return { data_base64: dataBase64, mime };
    }

    function effectiveCardAvatarUrl(card, config) {
      if (!card) return '';
      const overrides = config?.cardAvatarOverrides && typeof config.cardAvatarOverrides === 'object' ? config.cardAvatarOverrides : {};
      if (Object.prototype.hasOwnProperty.call(overrides, card.id)) {
        const avId = overrides[card.id];
        if (!avId) return '';
        const found = (config?.avatars || []).find((a) => a && a.id === avId);
        return found?.url || `/mind-avatar/${encodeURIComponent(avId)}`;
      }
      return typeof card.avatarUrl === 'string' ? card.avatarUrl : '';
    }

    function suggestedKeywordsOf(card) {
      const raw = card?.suggestedMatch;
      const list = Array.isArray(raw) ? raw : (raw == null ? [] : [raw]);
      return list.map((k) => String(k ?? '').trim()).filter(Boolean);
    }

    let fallbackIdCounter = 0;
    function newUserCardId(existingIds = [], prefix = 'u-') {
      const taken = new Set(existingIds.map((x) => String(x)));
      for (let attempt = 0; attempt < 50; attempt += 1) {
        fallbackIdCounter += 1;
        const rand = Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, '') || 'card';
        const candidate = `${prefix}${rand}${fallbackIdCounter.toString(36)}`;
        if (!taken.has(candidate)) return candidate;
      }
      return `${prefix}${Date.now().toString(36)}${fallbackIdCounter}`;
    }

    function allPersonaCards(config) {
      return [
        ...(Array.isArray(config?.presets) ? config.presets : []),
        ...(Array.isArray(config?.userCards) ? config.userCards : []),
      ].filter((c) => c && c.id);
    }

    async function callPersonaAction(runBoardAction, sessionId, input) {
      const sid = sessionId ?? null;
      const payload = { ...(input ?? {}), session_id: input && input.session_id !== undefined ? input.session_id : sid };
      if (typeof runBoardAction === 'function') {
        try {
          const res = await runBoardAction(sid, payload);
          return res && typeof res === 'object' ? res : { ok: false, reason: '接口没有返回结果' };
        } catch (e) {
          return { ok: false, reason: String(e?.message ?? e) };
        }
      }
      if (typeof fetch !== 'function') return { ok: false, reason: '当前环境没有可用的请求通道' };
      try {
        const res = await fetch(BOARD_ACTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload),
        });
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok) return { ok: false, reason: (data && (data.reason || data.error)) || `接口返回 HTTP ${res.status}` };
        return data && typeof data === 'object' ? data : { ok: false, reason: '接口返回的不是 JSON 对象' };
      } catch (e) {
        return { ok: false, reason: String(e?.message ?? e) };
      }
    }

    const SETTINGS_INPUT_STYLE = {
      padding: '5px 8px', fontFamily: T.font, fontSize: 12, lineHeight: '20px', boxSizing: 'border-box', minWidth: 0,
    };

    function AvatarPickerPanel({ ctx, target }) {
      const { config, setError } = ctx;
      const [uploading, setUploading] = React.useState(false);
      const avatars = Array.isArray(config?.avatars) ? config.avatars : [];
      const targetLabel = target?.label || (target?.kind === 'myAvatar' ? '我的头像' : '人设卡头像');
      const canClear = target && (target.kind === 'card' || target.kind === 'editor' || target.kind === 'myAvatar');

      const handleFileChange = async (e) => {
        const file = e.target?.files?.[0];
        if (!file || uploading) return;
        setUploading(true);
        try {
          await ctx.uploadFile(file, target);
        } finally {
          setUploading(false);
          try { e.target.value = ''; } catch { /* 某些环境不允许清空 file input */ }
        }
      };

      return h('div', {
        'data-mind-avatar-picker': true,
        style: {
          display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px',
          borderRadius: T.radius, background: T.bg, border: `1px solid ${T.brand}`, boxShadow: T.shadow, minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
        h('span', { style: { fontSize: 13, fontWeight: 600, color: T.text } }, `头像库 · 正在为「${targetLabel}」选择头像`),
        h('div', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          canClear ? h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-avatar-clear': true,
            onClick: () => ctx.clearTargetAvatar(target),
          }, '清除图片头像（用几何头像）') : null,
          h(Button, { variant: 'ghost', size: 'sm', icon: 'x', 'data-mind-avatar-picker-close': true, onClick: () => ctx.closePicker() }, '关闭头像库'))),
      h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 10px',
          borderRadius: T.radiusSm, background: T.layer1, border: `1px dashed ${T.border2}`, fontSize: 11.5, color: T.text2,
        },
      },
      h('span', null, '+ 上传新头像（本地图片自动居中裁成 256×256 方图）：'),
      h('input', {
        type: 'file', accept: AVATAR_FILE_ACCEPT, 'data-mind-avatar-upload-input': true,
        'aria-label': '上传新头像文件', disabled: uploading, onChange: handleFileChange,
        style: { fontSize: 11.5, color: T.text2, maxWidth: '100%' },
      }),
      uploading ? h('span', { style: { color: T.brand, fontSize: 11.5 } }, '正在处理并上传…') : null),
      avatars.length === 0
        ? h(Empty, { icon: 'spark' }, '头像库暂无预设头像，可先上传一张本地图片。')
        : h('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(116px, 1fr))', gap: 8 },
        }, avatars.map((av) => {
          const credit = av.author ? `${av.author}${av.license ? ` · ${av.license}` : ''}` : (av.custom ? '本地上传' : (av.license || ''));
          return h('div', {
            key: av.id, 'data-mind-avatar-cell': av.id,
            style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, padding: '8px 6px', borderRadius: T.radiusSm, background: T.layer1, border: `1px solid ${T.border}`, minWidth: 0 },
          },
          h('button', {
            type: 'button', 'data-mind-avatar-option': av.id, title: credit || av.label || av.id,
            onClick: () => { setError(null); ctx.pickTargetAvatar(target, av.id); },
            style: {
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, width: '100%',
              background: 'transparent', border: 'none', padding: 0, cursor: 'pointer', fontFamily: T.font, color: T.text,
            },
          },
          h('img', {
            src: av.url, width: 64, height: 64, alt: av.label || av.id,
            style: { width: 64, height: 64, borderRadius: '50%', objectFit: 'cover', display: 'block', border: `2px solid ${T.border2}`, background: T.bg },
          }),
          h('span', { style: { fontSize: 11.5, fontWeight: 600, color: T.text, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, av.label || av.id),
          credit ? h('span', { style: { fontSize: 10, color: T.text3, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, credit) : null),
          av.custom ? h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-avatar-delete': av.id,
            style: { fontSize: 11, padding: '2px 6px', color: T.danger },
            onClick: () => ctx.deleteUploadedAvatar(av.id),
          }, '删除头像') : null);
        })));
    }

    function LeadSettingsSection({ ctx, pickerNode, collapsed, onToggleCollapsed }) {
      const { config, call, refresh, setError, setNotice, openPicker, uploadFile, mutate } = ctx;
      const leadJson = JSON.stringify(normalizeLeadPersona(config.leadPersona));
      const [lead, setLead] = React.useState(() => normalizeLeadPersona(config.leadPersona));
      const [saving, setSaving] = React.useState(false);
      React.useEffect(() => {
        setLead((cur) => (JSON.stringify(cur) === leadJson ? cur : JSON.parse(leadJson)));
      }, [leadJson]);

      const allCards = allPersonaCards(config);
      const leadMode = lead.mode === 'fixed' ? 'fixed' : 'follow-model';
      const leadSelectPersona = lead.personaId || 'general';

      const saveLead = async (patch) => {
        const prev = lead;
        const next = normalizeLeadPersona({ ...prev, ...patch });
        setLead(next);
        setError(null);
        setSaving(true);
        const res = await call({ action: 'lead_persona_save', lead_persona: next });
        setSaving(false);
        if (!res || res.ok !== true) {
          setLead(prev);
          setError(String(res?.reason || 'Lead 人设保存失败'));
          return;
        }
        if (res.leadPersona) setLead(normalizeLeadPersona(res.leadPersona));
        setNotice('Lead 会话人设已保存');
        await refresh(true);
      };

      const userAvatarId = config.userAvatarId ?? null;
      const myAvatarObj = userAvatarId ? (config.avatars || []).find((a) => a && a.id === userAvatarId) : null;
      const myAvatarUrl = myAvatarObj?.url || (userAvatarId ? `/mind-avatar/${encodeURIComponent(userAvatarId)}` : '');

      return h(CollapsibleSection, {
        id: 'lead', name: 'Lead 会话人设', 'data-mind-set-lead': true, icon: 'spark', title: 'Lead 会话人设（私聊陪伴）',
        subtitle: '只对主会话日常聊天口吻生效，改完下一轮即生效；派工单、写代码正文、工具参数和 JSON 输出仍按规范执行，岗位/路由规则优先。',
        status: saving ? h(Badge, { tone: 'brand' }, '保存中…') : null,
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('lead'),
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h(Button, {
            variant: lead.enabled ? 'primary' : 'secondary', size: 'sm',
            'data-mind-lead-enabled': true, 'aria-pressed': lead.enabled ? 'true' : 'false',
            onClick: () => saveLead({ enabled: !lead.enabled }),
          }, lead.enabled ? '已开启' : '未开启（默认关闭）'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: T.text2 } },
            '方式',
            h('select', {
              'data-mind-lead-mode': true, 'data-mind-ui': 'input', 'aria-label': 'Lead 人设方式', value: leadMode,
              onChange: (e) => saveLead({ mode: e.target.value }), style: SETTINGS_INPUT_STYLE,
            },
            h('option', { value: 'follow-model' }, '跟随下方模型挂载规则（换模型自动换人）'),
            h('option', { value: 'fixed' }, '固定使用一张卡'))),
          leadMode === 'fixed' ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: T.text2 } },
            '人设卡',
            h('select', {
              'data-mind-lead-persona': true, 'data-mind-ui': 'input', 'aria-label': 'Lead 固定人设卡', value: String(leadSelectPersona),
              onChange: (e) => saveLead({ personaId: e.target.value }), style: SETTINGS_INPUT_STYLE,
            },
            h('option', { value: 'general' }, '通用（不设人设）'),
            allCards.map((c) => h('option', { key: c.id, value: c.id }, c.name || c.id)))) : null,
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: T.text2 } },
            '浓度',
            h('select', {
              'data-mind-lead-persona-mode': true, 'data-mind-ui': 'input', 'aria-label': 'Lead 人设浓度', value: lead.personaMode,
              onChange: (e) => saveLead({ personaMode: e.target.value }), style: SETTINGS_INPUT_STYLE,
            },
            h('option', { value: 'medium' }, '适中'),
            h('option', { value: 'light' }, '淡')))),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 10px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border}` } },
          h('span', { style: { fontSize: 12, color: T.text2, fontWeight: 500 } }, '我的头像（群聊里显示给你的头像）'),
          h(PersonAvatar, { src: myAvatarUrl, kind: 'dot', color: T.brand, size: 36 }),
          h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-my-avatar-pick': true,
            onClick: () => openPicker({ kind: 'myAvatar', label: '我的头像' }),
          }, '选择头像'),
          h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-my-avatar-clear': true, disabled: !userAvatarId,
            onClick: () => mutate({ action: 'user_avatar_save', avatar_id: null }, '已清除我的头像，回到默认头像'),
          }, '清除我的头像'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: T.text2 } },
            '上传图片',
            h('input', {
              type: 'file', accept: AVATAR_FILE_ACCEPT, 'data-mind-my-avatar-upload': true,
              'aria-label': '上传我的头像图片',
              onChange: (e) => {
                const file = e.target?.files?.[0];
                if (file) void uploadFile(file, { kind: 'myAvatar', label: '我的头像' });
                try { e.target.value = ''; } catch { /* 忽略 */ }
              },
              style: { fontSize: 11.5, color: T.text2, maxWidth: 200 },
            }))),
        pickerNode || null);
    }

    function MountsSettingsSection({ ctx, collapsed, onToggleCollapsed }) {
      const { config, mutate, setNotice } = ctx;
      const presets = Array.isArray(config.presets) ? config.presets : [];
      const allCards = allPersonaCards(config);
      const seats = Array.isArray(config.seats) ? config.seats : [];
      const defaultCardId = allCards[0]?.id || '';

      const modelRules = (Array.isArray(config.modelRules) ? config.modelRules : [])
        .map((r) => ({ keyword: String(r?.keyword ?? ''), personaId: String(r?.personaId ?? '') }));
      const rulesJson = JSON.stringify(modelRules);
      const [rulesDraft, setRulesDraft] = React.useState(() => modelRules.map((r) => ({ ...r })));
      React.useEffect(() => {
        setRulesDraft((cur) => (JSON.stringify(cur) === rulesJson ? cur : JSON.parse(rulesJson)));
      }, [rulesJson]);

      const seatBindingsObj = config.seatBindings && typeof config.seatBindings === 'object' ? config.seatBindings : {};
      const bindings = Object.entries(seatBindingsObj).map(([seatId, personaId]) => ({ seatId: String(seatId), personaId: String(personaId ?? '') }));
      const bindingsJson = JSON.stringify(bindings);
      const [bindingsDraft, setBindingsDraft] = React.useState(() => bindings.map((b) => ({ ...b })));
      React.useEffect(() => {
        setBindingsDraft((cur) => (JSON.stringify(cur) === bindingsJson ? cur : JSON.parse(bindingsJson)));
      }, [bindingsJson]);
      const mountRecommended = async () => {
        const seen = new Set();
        const merged = [];
        for (const r of modelRules) {
          const kw = r.keyword.trim();
          if (!kw || !r.personaId) continue;
          const key = `${kw}\n${r.personaId}`;
          if (!seen.has(key)) { seen.add(key); merged.push({ keyword: kw, personaId: r.personaId }); }
        }
        for (const p of presets) {
          for (const kw of suggestedKeywordsOf(p)) {
            const key = `${kw}\n${p.id}`;
            if (!seen.has(key)) { seen.add(key); merged.push({ keyword: kw, personaId: p.id }); }
          }
        }
        await mutate({ action: 'persona_mount_save', model_rules: merged }, '已按推荐模型一键挂载');
      };

      const patchRule = (idx, patch) => setRulesDraft((cur) => cur.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
      const saveRules = async () => {
        const cleaned = rulesDraft
          .map((r) => ({ keyword: String(r.keyword || '').trim(), personaId: String(r.personaId || '').trim() }))
          .filter((r) => r.keyword.length > 0);
        const res = await mutate({ action: 'persona_mount_save', model_rules: cleaned }, '模型规则已保存');
        if (res) setRulesDraft(cleaned.map((r) => ({ ...r })));
      };

      const patchBinding = (idx, patch) => setBindingsDraft((cur) => cur.map((b, i) => (i === idx ? { ...b, ...patch } : b)));
      const saveBindings = async () => {
        const obj = {};
        for (const b of bindingsDraft) {
          const sid = String(b.seatId || '').trim();
          const pid = String(b.personaId || '').trim();
          if (sid && pid) obj[sid] = pid;
        }
        await mutate({ action: 'persona_mount_save', seat_bindings: obj }, '席位绑定已保存');
      };

      const cardSelect = (dataAttr, value, onChange) => h('select', {
        [dataAttr]: true, 'data-mind-ui': 'input', value: String(value ?? ''), onChange, style: { ...SETTINGS_INPUT_STYLE, flex: '1 1 150px' },
      }, allCards.map((c) => h('option', { key: c.id, value: c.id }, `${c.name || c.id}${c.origin === 'user' ? '（我的）' : ''}`)));

      return h(CollapsibleSection, {
        id: 'mounts', name: '群聊人设挂载', 'data-mind-set-mounts': true, icon: 'shield', title: '群聊人设挂载（默认不挂载）',
        subtitle: '出厂预设不会自动挂到任何人或模型上。挂载后，群聊里对应成员在房间人设浓度非「关闭」时才套用该人设。',
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('mounts'),
        toggleProps: { 'data-mind-mounts-toggle': true },
        bodyProps: { 'data-mind-mounts-body': true, style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(Button, { variant: 'primary', size: 'sm', icon: 'spark', 'data-mind-mount-recommended': true, onClick: mountRecommended }, '按推荐模型一键挂载'),
          h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-mount-clear': true,
            onClick: () => mutate({ action: 'persona_mount_save', model_rules: [], seat_bindings: {} }, '已清空全部自动挂载，可随时点「按推荐模型一键挂载」恢复'),
          }, '清空全部自动挂载'),
          h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-mount-clear-rules': true,
            onClick: () => mutate({ action: 'persona_mount_save', model_rules: [] }, '已清空模型规则'),
          }, '只清模型规则'),
          h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-mount-clear-seats': true,
            onClick: () => mutate({ action: 'persona_mount_save', seat_bindings: {} }, '已清空席位绑定'),
          }, '只清席位绑定')),

        h('div', {
          'data-mind-model-rules': true,
          style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border}` },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12.5, fontWeight: 600, color: T.text } }, `模型挂载规则（${rulesDraft.length} 条${rulesJson !== JSON.stringify(rulesDraft) ? ' · 有未保存修改' : ''}）`),
          h('div', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h(Button, {
              variant: 'secondary', size: 'sm', 'data-mind-rule-add': true,
              onClick: () => setRulesDraft((cur) => [...cur, { keyword: '', personaId: defaultCardId }]),
            }, '+ 添加模型规则'),
            h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-rules-save': true, onClick: saveRules }, '保存模型规则'))),
        modelRules.length === 0 && rulesDraft.length === 0
          ? h('div', { 'data-mind-model-rules-empty': true, style: { fontSize: 11.5, color: T.text3 } }, '当前没有模型挂载规则（默认不挂载，按模型名自动匹配人设卡）。') : null,
        rulesDraft.map((row, idx) => h('div', {
          key: idx, 'data-mind-model-rule': String(idx),
          style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 },
        },
        h('input', {
          type: 'text', 'data-mind-rule-keyword': true, 'data-mind-ui': 'input', placeholder: '模型关键词，如 deepseek',
          value: row.keyword, onChange: (e) => patchRule(idx, { keyword: e.target.value }),
          style: { ...SETTINGS_INPUT_STYLE, flex: '1 1 200px' },
        }),
        cardSelect('data-mind-rule-persona', row.personaId, (e) => patchRule(idx, { personaId: e.target.value })),
        h(Button, {
          variant: 'ghost', size: 'sm', 'data-mind-rule-remove': true,
          onClick: () => setRulesDraft((cur) => cur.filter((_, i) => i !== idx)),
        }, '删除')))),

        h('div', {
          'data-mind-seat-bindings': true,
          style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border}` },
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          h('span', { style: { fontSize: 12.5, fontWeight: 600, color: T.text } }, '席位绑定'),
          h('span', { style: { fontSize: 11.5, color: T.text3, lineHeight: 1.5 } }, '绑定到具体席位：该席位不管换什么模型顶班都用这张卡（优先级高于模型规则）')),
        bindings.length === 0 && bindingsDraft.length === 0
          ? h('div', { 'data-mind-seat-bindings-empty': true, style: { fontSize: 11.5, color: T.text3 } }, '当前没有席位绑定（默认不绑定）') : null,
        bindingsDraft.map((row, idx) => {
          const seatOptions = [...seats];
          if (row.seatId && !seatOptions.some((s) => s.seatId === row.seatId)) {
            seatOptions.push({ seatId: row.seatId, projectId: '未在活跃列表' });
          }
          return h('div', {
            key: idx, 'data-mind-seat-binding': String(idx),
            style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 },
          },
          h('select', {
            'data-mind-binding-seat': true, 'data-mind-ui': 'input', value: String(row.seatId || ''), onChange: (e) => patchBinding(idx, { seatId: e.target.value }),
            style: { ...SETTINGS_INPUT_STYLE, flex: '1 1 180px' },
          }, h('option', { value: '' }, '选择席位'), seatOptions.map((s) => h('option', { key: s.seatId, value: s.seatId }, `${s.seatId}（${s.projectId}）`))),
          cardSelect('data-mind-binding-persona', row.personaId, (e) => patchBinding(idx, { personaId: e.target.value })),
          h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-binding-remove': true,
            onClick: () => setBindingsDraft((cur) => cur.filter((_, i) => i !== idx)),
          }, '删除'));
        }),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-binding-add': true,
            onClick: () => {
              const used = new Set(bindingsDraft.map((b) => b.seatId));
              const firstFree = seats.find((s) => !used.has(s.seatId)) || seats[0];
              setBindingsDraft((cur) => [...cur, { seatId: firstFree?.seatId || '', personaId: defaultCardId }]);
            },
          }, '+ 添加席位绑定'),
          h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-bindings-save': true, onClick: saveBindings }, '保存席位绑定'))));
    }

    function PersonaLibrarySection({ ctx, pickerNode, collapsed, onToggleCollapsed }) {
      const { config, call, mutate, refresh, setError, setNotice, openPicker, uploadFile } = ctx;
      const presets = Array.isArray(config.presets) ? config.presets : [];
      const userCards = Array.isArray(config.userCards) ? config.userCards : [];
      const allCards = allPersonaCards(config);
      const modelRules = Array.isArray(config.modelRules) ? config.modelRules : [];
      const seatBindings = config.seatBindings && typeof config.seatBindings === 'object' ? config.seatBindings : {};
      const cardAvatarOverrides = config.cardAvatarOverrides || {};

      const [editor, setEditor] = React.useState(null);
      const [confirmDeleteId, setConfirmDeleteId] = React.useState(null);

      const openNewEditor = () => {
        setConfirmDeleteId(null);
        setEditor({
          isNew: true, originalId: null, id: '', name: '', aliasesText: '', color: '#5B7C99',
          avatarKind: 'dot', shortStyle: '', stylePrompt: '', avatarId: undefined,
        });
      };

      const openEditEditor = (card) => {
        setConfirmDeleteId(null);
        setEditor({
          isNew: false, originalId: card.id, id: card.id, name: String(card.name ?? ''),
          aliasesText: Array.isArray(card.aliases) ? card.aliases.join(', ') : String(card.aliases ?? ''),
          color: card.color || '#5B7C99', avatarKind: card.avatarKind || 'dot',
          shortStyle: String(card.shortStyle ?? ''), stylePrompt: String(card.stylePrompt ?? ''), avatarId: undefined,
        });
      };

      const patchEditor = (patch) => setEditor((cur) => (cur ? { ...cur, ...patch } : cur));

      const clonePreset = async (card) => {
        const takenIds = allCards.map((c) => c.id);
        let newId = `my-${card.id}`;
        if (takenIds.includes(newId)) newId = newUserCardId(takenIds, 'u-');
        const cardPayload = {
          id: newId, name: String(card.name || card.id),
          aliases: Array.isArray(card.aliases) ? card.aliases.map(String) : [],
          color: card.color || '#5B7C99', avatarKind: card.avatarKind || 'dot',
          shortStyle: String(card.shortStyle || ''), stylePrompt: String(card.stylePrompt || ''),
        };
        const res = await mutate({ action: 'persona_card_save', card: cardPayload }, '已复制为我的卡');
        if (!res) return;
        const inheritedAvatar = cardAvatarOverrides[card.id];
        if (inheritedAvatar) {
          await call({ action: 'card_avatar_save', persona_id: newId, avatar_id: inheritedAvatar });
          await refresh(true);
        }
        openEditEditor({ ...cardPayload, ...(res.card && typeof res.card === 'object' ? res.card : {}), id: newId });
      };

      const saveEditor = async () => {
        if (!editor) return;
        const name = String(editor.name || '').trim();
        if (!name) { setError('请填写人设卡昵称'); return; }
        const takenIds = allCards.map((c) => c.id);
        let id = editor.isNew ? String(editor.id || '').trim() : String(editor.originalId || editor.id || '').trim();
        if (!id) id = newUserCardId(takenIds, 'u-');
        if (editor.isNew && presets.some((p) => p.id === id)) {
          setError('该 id 与内置预设卡冲突，请换一个 id 或留空自动生成');
          return;
        }
        const aliases = [...new Set(String(editor.aliasesText || '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean))];
        const cardPayload = {
          id, name, aliases,
          color: editor.color || '#5B7C99', avatarKind: editor.avatarKind || 'dot',
          shortStyle: String(editor.shortStyle || '').trim(), stylePrompt: String(editor.stylePrompt || '').trim(),
        };
        const res = await mutate({ action: 'persona_card_save', card: cardPayload }, null, { refresh: false });
        if (!res) return;
        if (editor.avatarId !== undefined) {
          const ar = await call({ action: 'card_avatar_save', persona_id: id, avatar_id: editor.avatarId });
          if (!ar || ar.ok !== true) {
            setError(String(ar?.reason || '头像覆盖保存失败'));
            await refresh(true);
            return;
          }
        }
        await refresh(true);
        setEditor(null);
        setNotice('人设卡已保存');
      };

      const quickMount = async (card) => {
        const kws = suggestedKeywordsOf(card);
        if (kws.length === 0) {
          setNotice('请先点编辑填写推荐关键词或去上方模型规则添加');
          return;
        }
        const existing = modelRules.map((r) => ({ keyword: String(r.keyword || '').trim(), personaId: String(r.personaId || '').trim() })).filter((r) => r.keyword);
        const seen = new Set(existing.map((r) => `${r.keyword}\n${r.personaId}`));
        const merged = [...existing];
        for (const kw of kws) {
          const key = `${kw}\n${card.id}`;
          if (!seen.has(key)) { seen.add(key); merged.push({ keyword: kw, personaId: card.id }); }
        }
        await mutate({ action: 'persona_mount_save', model_rules: merged }, `已挂载 ${card.name || card.id} 到模型关键词：${kws.join('、')}`);
      };

      const mountBadgesOf = (card) => {
        const badges = [];
        const matchedKws = [...new Set(modelRules.filter((r) => r && r.personaId === card.id).map((r) => String(r.keyword || '')).filter(Boolean))];
        if (matchedKws.length > 0) badges.push({ key: 'm', tone: 'brand', text: `已挂模型：${matchedKws.join('、')}` });
        const boundSeats = Object.entries(seatBindings).filter(([, pid]) => pid === card.id).map(([sid]) => sid);
        if (boundSeats.length > 0) badges.push({ key: 's', tone: 'success', text: `已绑 ${boundSeats.length} 个席位` });
        const lead = normalizeLeadPersona(config.leadPersona);
        if (lead.enabled && lead.mode === 'fixed' && (lead.personaId === card.id || (card.id === 'general' && lead.personaId === 'general'))) {
          badges.push({ key: 'l', tone: 'warn', text: 'Lead 使用中' });
        }
        if (badges.length === 0) badges.push({ key: 'none', tone: 'neutral', text: '未挂载' });
        return badges;
      };

      const renderCardItem = (card, builtIn) => {
        const avatarSrc = effectiveCardAvatarUrl(card, config);
        const aliases = Array.isArray(card.aliases) ? card.aliases.filter(Boolean).join(' / ') : String(card.aliases || '');
        const summary = String(card.shortStyle || card.stylePrompt || '').slice(0, 50);
        const confirming = confirmDeleteId === card.id && !builtIn;
        return h('div', {
          key: `${builtIn ? 'p' : 'u'}:${card.id}`, 'data-mind-persona-card': card.id,
          style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '11px 12px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.border}`, minWidth: 0 },
        },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 9, minWidth: 0 } },
          h(PersonAvatar, { kind: card.avatarKind, color: card.color, size: 36, src: avatarSrc }),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: '1 1 auto' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 13, fontWeight: 650, color: T.text, overflowWrap: 'anywhere' } }, card.name || card.id),
              builtIn ? h(Badge, { tone: 'neutral' }, '内置预设') : h(Badge, { tone: 'brand' }, '我的卡')),
            aliases ? h('div', { style: { fontSize: 11, color: T.text3, overflowWrap: 'anywhere' } }, `别名：${aliases}`) : null)),
        summary ? h('div', { style: { fontSize: 12, color: T.text2, lineHeight: 1.55, overflowWrap: 'anywhere' } }, summary) : null,
        h('div', { style: { display: 'flex', gap: 5, flexWrap: 'wrap' } },
          mountBadgesOf(card).map((b) => h(Badge, { key: b.key, tone: b.tone }, b.text))),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'auto', paddingTop: 2 } },
          h(Button, { variant: 'secondary', size: 'sm', 'data-mind-card-quick-mount': card.id, onClick: () => quickMount(card) }, '挂载模型'),
          h(Button, { variant: 'secondary', size: 'sm', 'data-mind-card-pick-avatar': card.id, onClick: () => ctx.openPicker({ kind: 'card', personaId: card.id, label: `${card.name || card.id} 的头像` }) }, '换头像'),
          builtIn
            ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-card-clone': card.id, onClick: () => clonePreset(card) }, '复制为我的卡')
            : h(Button, { variant: 'ghost', size: 'sm', 'data-mind-card-edit': card.id, onClick: () => openEditEditor(card) }, '编辑'),
          !builtIn ? h(Button, {
            variant: 'ghost', size: 'sm', 'data-mind-card-delete': card.id,
            style: { color: T.danger },
            onClick: () => { setConfirmDeleteId(confirming ? null : card.id); setError(null); },
          }, '删除') : null),
        confirming ? h('div', {
          'data-mind-card-delete-confirm-box': card.id,
          style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', borderRadius: T.radiusSm, background: T.dangerSoft, border: `1px solid ${T.danger}` },
        },
        h('div', { style: { fontSize: 11.5, color: T.text, lineHeight: 1.5 } }, `确认删除「${card.name || card.id}」？引用它的模型规则、席位绑定和 Lead 固定配置会一并清理。`),
        h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h(Button, {
            variant: 'danger', size: 'sm', 'data-mind-card-delete-confirm': card.id,
            onClick: async () => {
              const res = await mutate({ action: 'persona_card_delete', persona_id: card.id }, `已删除人设卡「${card.name || card.id}」`);
              if (res) {
                setConfirmDeleteId(null);
                setEditor((cur) => (cur && cur.originalId === card.id ? null : cur));
              }
            },
          }, '确认删除'),
          h(Button, { variant: 'ghost', size: 'sm', 'data-mind-card-delete-cancel': card.id, onClick: () => setConfirmDeleteId(null) }, '取消'))) : null);
      };

      const editorOriginalCard = editor && !editor.isNew ? allCards.find((c) => c.id === editor.originalId) : null;
      const editorAvatarSrc = editor
        ? (editor.avatarId !== undefined
          ? (editor.avatarId
            ? ((config.avatars || []).find((a) => a && a.id === editor.avatarId)?.url || `/mind-avatar/${encodeURIComponent(editor.avatarId)}`)
            : '')
          : effectiveCardAvatarUrl(editorOriginalCard, config))
        : '';
      const editorPickerTarget = () => ({
        kind: 'editor',
        label: editor?.name ? `「${editor.name}」头像` : '新卡头像',
        onPick: (avId) => patchEditor({ avatarId: avId }),
      });

      return h(CollapsibleSection, {
        id: 'cards', name: '人设卡库', 'data-mind-set-cards': true, icon: 'folder', title: '人设卡库（内置预设与我的卡）',
        subtitle: `内置预设 ${presets.length} 张（只读，可复制为我的卡后改文案）· 我的卡 ${userCards.length} 张`,
        actions: h(Button, { variant: 'primary', size: 'sm', icon: 'spark', 'data-mind-new-card': true, onClick: openNewEditor }, '+ 新建人设卡'),
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('cards'),
      },

        pickerNode || null,
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 10 } },
          [
            ...presets.map((c) => renderCardItem(c, true)),
            ...userCards.map((c) => renderCardItem(c, false)),
          ]),

        editor ? h('div', {
          'data-mind-card-editor': true,
          style: { display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px', borderRadius: T.radiusSm, background: T.bg, border: `1px solid ${T.brand}` },
        },
        h('div', { style: { fontSize: 13, fontWeight: 650, color: T.text } }, editor.isNew ? '新建人设卡' : `编辑我的卡：${editor.originalId}`),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 9 } },
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '昵称（必填）',
            h('input', {
              type: 'text', 'data-mind-editor-name': true, 'data-mind-ui': 'input', value: editor.name, placeholder: '给这张卡起个昵称',
              onChange: (e) => patchEditor({ name: e.target.value }), style: SETTINGS_INPUT_STYLE,
            })),
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, editor.isNew ? '卡 id（留空自动生成 u- 开头）' : '卡 id（不可改）',
            h('input', {
              type: 'text', 'data-mind-editor-id': true, 'data-mind-ui': 'input', value: editor.id, disabled: !editor.isNew, readOnly: !editor.isNew,
              placeholder: '留空自动生成', onChange: (e) => patchEditor({ id: e.target.value }),
              style: { ...SETTINGS_INPUT_STYLE, fontFamily: T.mono, opacity: editor.isNew ? 1 : 0.7 },
            })),
          h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '别名（逗号或空格分隔）',
            h('input', {
              type: 'text', 'data-mind-editor-aliases': true, 'data-mind-ui': 'input', value: editor.aliasesText, placeholder: '如：阿鱼, 小鱼 deepseek',
              onChange: (e) => patchEditor({ aliasesText: e.target.value }), style: SETTINGS_INPUT_STYLE,
            })),
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' } },
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '主色',
              h('input', {
                type: 'color', 'data-mind-editor-color': true, value: editor.color || '#5B7C99',
                onChange: (e) => patchEditor({ color: e.target.value }),
                style: { width: 44, height: 30, padding: 2, border: `1px solid ${T.border2}`, borderRadius: 6, background: T.bg },
              })),
            h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '保持几何头像',
              h('select', {
                'data-mind-editor-avatar-kind': true, 'data-mind-ui': 'input', 'aria-label': '几何头像图形', value: editor.avatarKind || 'dot',
                onChange: (e) => patchEditor({ avatarKind: e.target.value }), style: SETTINGS_INPUT_STYLE,
              }, GEOMETRY_AVATAR_OPTIONS.map(([k, label]) => h('option', { key: k, value: k }, label)))))),
        h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '风格短句（light 淡浓度）',
          h('textarea', {
            'data-mind-editor-short': true, 'data-mind-ui': 'input', rows: 2, value: editor.shortStyle,
            placeholder: '一句话概括口吻，如：说话清亮简短，先给结论。',
            onChange: (e) => patchEditor({ shortStyle: e.target.value }),
            style: { ...SETTINGS_INPUT_STYLE, resize: 'vertical', width: '100%', lineHeight: 1.6 },
          })),
        h('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5, color: T.text2 } }, '完整风格（medium 适中浓度）',
          h('textarea', {
            'data-mind-editor-style': true, 'data-mind-ui': 'input', rows: 4, value: editor.stylePrompt,
            placeholder: '写语气与分寸（建议 100–200 字）。不要写岗位职责；岗位卡规则与输出格式始终优先于这里。',
            onChange: (e) => patchEditor({ stylePrompt: e.target.value }),
            style: { ...SETTINGS_INPUT_STYLE, resize: 'vertical', width: '100%', lineHeight: 1.6 },
          })),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 10px', borderRadius: T.radiusSm, background: T.layer1, border: `1px solid ${T.border}` } },
          h('span', { style: { fontSize: 11.5, color: T.text2 } }, '当前头像预览'),
          h(PersonAvatar, { kind: editor.avatarKind, color: editor.color, size: 36, src: editorAvatarSrc }),
          h(Button, {
            variant: 'secondary', size: 'sm', 'data-mind-editor-pick-avatar': true,
            onClick: () => openPicker(editorPickerTarget()),
          }, '打开头像库选择'),
          h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: T.text2 } },
            '上传头像',
            h('input', {
              type: 'file', accept: AVATAR_FILE_ACCEPT, 'data-mind-editor-upload-avatar': true,
              'aria-label': '为当前卡上传头像',
              onChange: (e) => {
                const file = e.target?.files?.[0];
                if (file) void uploadFile(file, editorPickerTarget());
                try { e.target.value = ''; } catch { /* 忽略 */ }
              },
              style: { fontSize: 11.5, color: T.text2, maxWidth: 200 },
            })),
          editor.avatarId !== undefined ? h(Badge, { tone: 'brand' }, editor.avatarId ? '已选新头像（保存生效）' : '将清除图片头像（保存生效）') : null),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(Button, { variant: 'primary', size: 'sm', icon: 'check', 'data-mind-editor-save': true, onClick: saveEditor }, '保存人设卡'),
          h(Button, { variant: 'ghost', size: 'sm', 'data-mind-editor-cancel': true, onClick: () => setEditor(null) }, '取消'))) : null);
    }

    function IoSettingsSection({ ctx, collapsed, onToggleCollapsed }) {
      const { config, mutate, setNotice } = ctx;
      const [text, setText] = React.useState('');

      const exportJson = () => {
        const userCards = Array.isArray(config.userCards) ? config.userCards : [];
        const personas = userCards.map((c) => {
          const { avatarUrl, ...rest } = c || {};
          return rest;
        });
        const payload = {
          version: 1,
          personas,
          modelRules: Array.isArray(config.modelRules) ? config.modelRules : [],
          seatBindings: config.seatBindings || {},
          leadPersona: config.leadPersona || null,
          cardAvatarOverrides: config.cardAvatarOverrides || {},
        };
        const str = JSON.stringify(payload, null, 2);
        setText(str);
        setNotice('已生成导出 JSON，可在文本框全选复制，或点「复制文本」');
      };

      return h(CollapsibleSection, {
        id: 'io', name: '导入 / 导出卡包', 'data-mind-io': true, icon: 'folder', title: '导入 / 导出卡包',
        subtitle: '支持单张卡对象、{ personas: [...] } 或数组 JSON；导入后成为「我的卡」，不覆盖内置预设。',
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('io'),
        toggleProps: { 'data-mind-io-toggle': true },
        bodyProps: { 'data-mind-io-body': true, style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      },
          h('textarea', {
            'data-mind-io-text': true, 'data-mind-ui': 'input', rows: 8, value: text,
            placeholder: '在这里粘贴人设卡 JSON 后点「导入为我的卡」，或点下方「导出我的卡与挂载配置」生成 JSON。',
            onChange: (e) => setText(e.target.value),
            style: { ...SETTINGS_INPUT_STYLE, fontFamily: T.mono, fontSize: 11.5, width: '100%', resize: 'vertical', lineHeight: 1.55 },
          }),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h(Button, {
              variant: 'primary', size: 'sm', 'data-mind-io-import': true,
              onClick: async () => {
                if (!text.trim()) { ctx.setError('请先粘贴要导入的卡包 JSON'); return; }
                await mutate({ action: 'persona_import', json_text: text }, (res) => `已导入 ${res.importedCount ?? 0} 张人设卡到「我的卡」`);
              },
            }, '导入为我的卡'),
            h(Button, { variant: 'secondary', size: 'sm', 'data-mind-io-export': true, onClick: exportJson }, '导出我的卡与挂载配置'),
            h(Button, {
              variant: 'ghost', size: 'sm', 'data-mind-io-copy': true,
              onClick: async () => {
                const ok = await writeClipboard(text);
                setNotice(ok ? '已复制到剪贴板' : '当前环境无法写入剪贴板，请手动全选文本框复制');
              },
            }, '复制文本')));
    }

    const learningRow = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minWidth: 0 };
    const learningText = { color: T.text2, fontSize: 12, lineHeight: 1.65, overflowWrap: 'anywhere' };
    const learningField = {
      color: T.text, background: T.layer1, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm,
      padding: '6px 10px', fontFamily: T.font, fontSize: 12, minWidth: 0, maxWidth: '100%', boxSizing: 'border-box',
    };
    const lessonStages = { candidate: '候选', verified: '已验证', reused: '已复用', mature: '多人复验', disputed: '存疑' };
    const learningStatus = { running: '未完成', done: '已完成', failed: '失败', expired: '已超时', cancelled: '已暂停' };
    const lessonDetailStyle = { display: 'grid', gap: 8, borderTop: `1px solid ${T.border}`, paddingTop: 10 };

    function useLearningBoard(runBoardAction, request) {
      const [value, setValue] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState(null);
      const current = React.useRef(0);
      const key = JSON.stringify(request);
      const load = React.useCallback(async () => {
        const seq = ++current.current;
        const r = await callPersonaAction(runBoardAction, null, JSON.parse(key));
        if (current.current !== seq) return;
        if (r.ok) setValue(r);
        else {
          if (request.action.startsWith('private_')) setValue(null);
          setMessage({ error: r.reason || '未能读取记录' });
        }
      }, [runBoardAction, key]);
      React.useEffect(() => {
        void load();
        return () => { current.current++; };
      }, [load]);
      async function send(payload, success) {
        setBusy(true);
        setMessage(null);
        const result = await callPersonaAction(runBoardAction, null, payload);
        setMessage(result.ok ? { text: typeof success === 'function' ? success(result) : success } : { error: result.reason || '未能完成操作' });
        if (!result.ok || payload.action !== 'learning_link') await load();
        setBusy(false);
        return result.ok;
      }
      const banner = message ? h(Banner, { tone: message.error ? 'danger' : 'success', role: message.error ? 'alert' : 'status' },
        message.error || message.text) : null;
      return { value, banner, load, send, busy };
    }

    function learningCounts(added, linked) {
      return `新增 ${added} · ${linked == null ? '归并未记录' : '归并 ' + linked}`;
    }

    function LessonDetail({ id, runBoardAction, refresh, close }) {
      const { value, busy, banner, send } = useLearningBoard(runBoardAction, { action: 'learning_detail', id });
      const [prompt, setPrompt] = React.useState(null);
      const confirmPanel = React.useRef(null);
      React.useEffect(() => {
        if (prompt) confirmPanel.current?.scrollIntoView?.({ block: 'nearest' });
      }, [prompt]);
      const [note, setNote] = React.useState('');
      const row = value?.lesson;
      const open = next => { setNote(''); setPrompt(next); };
      const btn = (label, onClick, variant = 'secondary', extra = {}) => h(Button,
        { size: 'sm', disabled: busy, variant, onClick, ...extra }, label);
      if (!row) return h('div', { 'data-mind-lesson-detail': id, id: 'mind-lesson-detail-' + id, style: lessonDetailStyle },
        banner || h(Empty, { icon: 'clock' }, '正在读取证据…'));
      const action = decision => ({ action: 'learning_decide', id, updatedAt: row.updated_at, decision });
      async function confirm() {
        const success = await send({ ...prompt.payload,
          ...(prompt.input ? { [prompt.input]: note.trim() } : {}) }, '已更新');
        if (success) {
          open(null);
          await refresh();
          if (prompt.payload.decision === 'withdraw' || prompt.payload.action === 'learning_link') close();
        }
      }
      const source = value.source || {};
      const byline = entry => entry.authorName && entry.authorName !== entry.seat_id
        ? `${entry.authorName}（${entry.seat_id}）` : entry.seat_id;
      const label = (name, text) => text ? h('div', { style: learningText },
        h('span', { style: { color: T.text3, marginRight: 8 } }, name), text) : null;
      return h('div', { 'data-mind-lesson-detail': id, id: 'mind-lesson-detail-' + id, style: lessonDetailStyle },
        label('适用场景', row.situation), label('验证方法', row.validation), label('适用边界', row.limits),
        row.concern ? h(Banner, { tone: 'warn' }, '已暂停推荐 · ' + row.concern) : null,
        h('div', { style: { ...learningText, padding: 10, borderRadius: T.radiusSm, background: T.layer2 } },
          label('来源', `${row.project_id} · ${byline(row)} · ${row.source_intent} 第 ${row.source_attempt} 轮`),
          label('进展', source.note), label('交付', source.result), label('验收', source.verdictNote), label('群内反馈', source.feedback),
          ...(value.followups || []).map((r, i) => h('div', { key: i },
            label(({ done: '验收通过', rejected: '验收退回', feedback: '群内反馈' })[r.kind], r.text || '无可展示的摘要')))),
        value.links?.some(l => l.relation === 'extension') ? h('div', { style: learningText },
          `本组共 ${value.groupApplied} 笔采用 · ${value.groupVerified} 笔复验通过。主卡和补充各自核验。`) : null,
        ...(value.links || []).map(l => h(Disclosure, {
          key: l.id, style: { ...learningText, borderLeft: `2px solid ${T.border2}`, paddingLeft: 10 },
          title: (l.relation === 'same' ? '同一做法' : '补充做法') + ' · ' + l.title + (l.concern ? ' · 存疑' : ''),
        },
          l.relation === 'extension'
            ? label('独立核验', `${lessonStages[l.stage]} · ${l.applied} 次采用 · ${l.verified} 次复验通过`)
            : label('核验', '同一做法的采用与复验记在主卡'),
          label('来源', `${byline(l)} · ${l.source_intent} 第 ${l.source_attempt} 轮 · ${({ member: '成员归并', review: '历史归并', exact: '正文相同', board: '手动归并' })[l.origin]}`),
          label('范围', row.visibility === 'project' && l.visibility === 'post'
            ? '随原卡仅限本项目，拆分后同岗位共享' : ({ post: '同岗位共享', project: '项目内', withdrawn: '已撤回' })[l.visibility]),
          label('适用场景', l.situation), label('做法', l.method), label('验证方法', l.validation), label('适用边界', l.limits),
          label('存疑', l.concern),
          row.visibility !== 'withdrawn' && l.visibility !== 'withdrawn' ? btn('拆为独立候选', () => open({
            title: `将「${l.title}」拆回独立候选？拆分后${l.visibility === 'post' ? '同岗位共享' : '仅限本项目'}，原卡的采用记录不变。`,
            payload: { action: 'learning_unlink', id: l.id, parent_id: id, updatedAt: l.updated_at },
          })) : null)),
        value.related?.length ? h(Disclosure, { style: learningText, title: '归并到已有经验' },
          ...value.related.map(r => h('div', { key: r.id, style: { display: 'grid', gap: 5, marginTop: 10 } },
            h('strong', null, r.title), label('做法', r.method), label('适用边界', r.limits),
            h('div', { style: learningRow }, ...[['same', '同一做法'], ['extension', '补充做法']].map(([relation, text]) =>
              btn(text, () => open({
                title: `将当前候选作为「${text}」归入「${r.title}」？保留来源，之后可以拆开。`,
                payload: { action: 'learning_link', id, parent_id: r.id, relation, updatedAt: row.updated_at, parentUpdatedAt: r.updated_at },
              }), 'secondary', { key: relation })))))) : null,
        ...(value.uses || []).map(u => h('div', { key: u.lesson_id + '-' + u.intent_id + '-' + u.attempt, style: { ...learningText, borderLeft: `2px solid ${T.border2}`, paddingLeft: 10 } },
          label(u.lesson_id === id ? '采用主卡 · ' + row.title : '采用补充 · ' + u.lesson_title, `${u.project_id} · ${byline(u)} · ${u.intent_id} 第 ${u.attempt} 轮`),
          label('实际做法', u.application), label('交付物', u.artifact),
          u.reviewer?.startsWith('review:') ? label('独立复验单', u.reviewer.slice(7)) : null,
          u.finding ? label(u.finding === 'confirmed' ? '复验通过' : '发现反例', u.evidence)
            : u.reviewer ? label('复验已提交，等待负责人验收', u.evidence)
            : !u.verdict ? '等待工单验收'
              : h('div', { style: learningRow }, u.verdict === 'rejected' ? '该轮已退回，不计成功复用' : '待独立核验',
                ...['confirmed', 'counterexample'].filter(f => f !== 'confirmed' || u.verdict === 'done').map(f =>
                  btn(f === 'confirmed' ? '记录复验通过' : '记录反例', () => open({
                    title: `「${u.lesson_title}」· ${u.intent_id} 第 ${u.attempt} 轮 · ${f === 'confirmed' ? '核实采用效果' : '记录反例并暂停推荐'}`,
                    payload: { action: 'learning_check', id: u.lesson_id, intent_id: u.intent_id, attempt: u.attempt, finding: f },
                    input: 'evidence',
                  }), 'secondary', { key: f }))))),
        row.visibility === 'withdrawn' ? null : h('div', { style: learningRow },
          !row.item_id && !row.concern ? btn('收入岗位记忆', () => open({ title: '确认将这条经验写入同岗位跨项目可查的记忆？', payload: action('publish') })) : null,
          row.concern && row.visibility === 'post' ? btn('恢复同岗位推荐', () =>
            open({ title: '已核实这条经验仍然适用？将重新检查脱敏条件，保留原编号和核验记录。', payload: action('resume') })) : null,
          row.visibility === 'post' || row.concern ? btn(row.concern ? '恢复项目内试用' : '仅保留在本项目', () =>
            open({ title: '仅在原项目继续推荐。这会退役已发布的岗位记忆。', payload: action('local') })) : null,
          !row.concern ? btn('标记存疑', () => open({ title: '给出反例后暂停推荐', payload: { action: 'learning_flag', id, updatedAt: row.updated_at }, input: 'reason' })) : null,
          btn('撤回经验', () => open({ title: '停止推荐这条经验及其归并内容，并退役对应岗位记忆？历史交付与核验记录仍保留。', payload: action('withdraw') }), 'danger')),
        prompt ? h('div', { ref: confirmPanel, 'data-mind-lesson-prompt': id,
          style: { display: 'grid', gap: 8, padding: 12, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, scrollMarginBlock: 12 } },
          h('div', { style: learningText }, prompt.title),
          prompt.input ? h('textarea', { 'aria-label': '核验证据', style: { ...learningField, resize: 'vertical' }, rows: 3,
            value: note, maxLength: 360, placeholder: '写明复验步骤、预期和实际结果，去掉私密信息。', onChange: e => setNote(e.target.value) }) : null,
          h('div', { style: learningRow },
            btn('确认', confirm, 'primary', { disabled: busy || (prompt.input && !note.trim()) }),
            btn('取消', () => open(null), 'ghost'))) : null,
        banner);
    }

    function LessonsPanel({ runBoardAction, onBack }) {
      const [query, setQuery] = React.useState('');
      const [filter, setFilter] = React.useState('');
      const [page, setPage] = React.useState(0);
      const [selected, setSelected] = React.useState(null);
      const { value, load, banner } = useLearningBoard(runBoardAction, { action: 'learning_list', query, filter, page });
      const reset = () => { setPage(0); setSelected(null); };
      const entries = value?.entries || [];
      return h(Panel, { title: '岗位经验', icon: 'spark', subtitle: '候选可试用。其他成员实际采用、交付通过且有独立复验证据，才算成功复用。',
        actions: [h(Button, { key: 'refresh', size: 'sm', onClick: load }, '刷新'),
          h(Button, { key: 'back', size: 'sm', onClick: onBack }, '返回记忆检索')] },
      h('div', { style: learningRow },
        h('input', { type: 'search', 'aria-label': '搜索岗位经验', placeholder: '搜索做法、岗位、项目或工单', value: query,
          style: { ...learningField, flex: '1 1 230px' }, onChange: e => { reset(); setQuery(e.target.value); } }),
        ...[['', '全部'], ['project', '项目内'], ['post', '同岗位共享'], ['disputed', '存疑'], ['withdrawn', '已撤回']]
          .map(([k, label]) => h(FilterChip, { key: k, active: k === filter, onClick: () => { reset(); setFilter(k); } }, label))),
      banner,
      ...entries.map(r => h(Card, { 'data-mind-lesson': r.id, key: r.id, style: { display: 'grid', gap: 7 } },
        h('div', { style: learningRow },
          h(Badge, { tone: r.concern ? 'warn' : r.reuseSeats ? 'success' : 'brand' }, lessonStages[r.stage]),
          h('strong', { style: { color: T.text, fontSize: 13, flex: '1 1 170px', overflowWrap: 'anywhere' } }, r.title),
          h('span', { style: learningText }, r.post_id + ' · ' + ({ post: '同岗位共享', project: '项目内', withdrawn: '已撤回' })[r.visibility]),
          h(Button, { size: 'sm', variant: 'ghost', 'data-mind-lesson-toggle': r.id, 'data-mind-disclosure-toggle': true,
            'aria-expanded': selected === r.id ? 'true' : 'false',
            'aria-controls': 'mind-lesson-detail-' + r.id,
            onClick: () => setSelected(selected === r.id ? null : r.id) },
          h('span', { 'data-mind-ui': 'disclosure-chevron', 'aria-hidden': true }, h(Icon, { name: 'chevronRight', size: 12 })),
          selected === r.id ? '收起证据与管理' : '展开证据与管理')),
        h('div', { style: { ...learningText, color: T.text } }, r.method),
        r.linkedCount ? h('div', { style: learningText }, `已归并 ${r.linkedCount} 条` + (r.flaggedCount ? ` · ${r.flaggedCount} 条存疑` : '')) : null,
        h('div', { style: learningText }, `${r.source_intent} · ${r.linkedCount ? '主卡 ' : ''}${r.applied} 次采用 · ${r.verified} 次复验通过 · ${r.reuseSeats} 位其他成员成功复用`),
        selected === r.id
          ? h(LessonDetail, { id: r.id, runBoardAction, refresh: load, close: () => setSelected(null) })
          // aria-controls 的落点始终存在；收起时只留空壳并隐藏，与记忆行/房间设置一致。
          : h('div', { id: 'mind-lesson-detail-' + r.id, hidden: true, 'data-mind-lesson-detail-placeholder': r.id }))),
      !entries.length && !banner ? h(Empty, { icon: 'spark' }, !value ? '正在读取…' : query || filter || page ? '没有匹配的经验' : '成员可以在交卷时留下经核对的做法，供同岗查阅和复验。') : null,
      page || value?.more ? h('div', { style: learningRow },
        h(Button, { size: 'sm', disabled: !page, onClick: () => setPage(page - 1) }, '上一页'),
        h('span', { style: learningText }, `第 ${page + 1} 页`),
        h(Button, { size: 'sm', disabled: !value?.more, onClick: () => setPage(page + 1) }, '下一页')) : null);
    }

    function PrivateNotes({ runBoardAction, onBack }) {
      const [queue, setQueue] = React.useState(false);
      const [page, setPage] = React.useState(0);
      const [query, setQuery] = React.useState('');
      const [confirm, setConfirm] = React.useState(null);
      const { value, busy, banner, load, send } = useLearningBoard(runBoardAction,
        { action: queue ? 'private_queue' : 'private_list', page, query: queue ? '' : query });
      const labels = { preference: '偏好', agreement: '约定', decision: '决定', correction: '纠正' };
      const btn = (text, onClick, extra) => h(Button, { size: 'sm', disabled: busy, onClick, ...extra }, text);
      const go = n => { setConfirm(null); setPage(n); };
      const entries = value?.action === (queue ? 'private_queue' : 'private_list') ? value.items : [];
      return h(Panel, { title: '私聊记忆', icon: 'memory',
        subtitle: '组织项目里的 Lead 岗位记忆。仅你和私聊中的 Lead 可以查阅，不参与群聊检索、岗位推荐和向量服务。',
        actions: [btn('刷新', load, { key: 'reload' }), btn('返回记忆检索', onBack, { key: 'back' })] },
      h('div', { style: learningRow },
        btn(queue ? '查看已记下的内容' : '查看待回顾消息', () => { go(0); setQueue(!queue); }, { 'data-mind-private-switch': true }),
        queue ? h('span', { style: learningText }, '只显示时间和编号。忽略后不再提醒，原会话保持不变。')
          : h('input', { type: 'search', 'aria-label': '搜索私聊记忆', placeholder: '搜索私聊记忆', value: query,
            style: { ...learningField, flex: '1 1 220px' }, onChange: e => { go(0); setQuery(e.target.value); } })),
      banner,
      ...entries.map(r => h(Card, { key: r.id, 'data-mind-private-item': r.id, style: { display: 'grid', gap: 8 } },
        h('div', { style: learningRow },
          h('span', { style: learningText }, queue ? '#' + r.id + ' · ' + (r.role === 'user' ? '你' : 'Lead') : labels[r.kind]),
          h('span', { style: learningText }, ago(queue ? r.recorded_at : r.created_at)),
          confirm !== r.id ? btn(queue ? '忽略' : '撤回', () => setConfirm(r.id), { variant: 'ghost', 'data-mind-private-remove': true })
            : h('div', { style: learningRow },
              btn(queue ? '确认忽略' : '确认撤回', async () => {
                await send({ action: queue ? 'private_dismiss' : 'private_retire', id: r.id }, queue ? '已忽略这条消息' : '已撤回，不再召回');
                setConfirm(null);
              }, { 'data-mind-private-confirm': true }),
              btn('取消', () => setConfirm(null)))),
        queue ? null : h('div', { style: { ...learningText, color: T.text } }, r.summary))),
      !entries.length && !banner ? h(Empty, { icon: 'memory' }, !value ? '正在读取…' : queue ? '没有待回顾消息' : '没有匹配的私聊记忆') : null,
      page || value?.more ? h('div', { style: learningRow },
        btn('上一页', () => go(page - 1), { disabled: !page || busy }),
        h('span', { style: learningText }, '第 ' + (page + 1) + ' 页'),
        btn('下一页', () => go(page + 1), { disabled: !value?.more || busy })) : null);
    }

    function PrivateReviewSettings({ runBoardAction, collapsed, onToggleCollapsed }) {
      const { value, busy, banner, load, send } = useLearningBoard(runBoardAction, { action: 'private_status' });
      return h(CollapsibleSection, { id: 'private', name: 'Lead 私聊回顾', title: 'Lead 私聊回顾', icon: 'memory',
        subtitle: '换主会话也能接续。只提醒待办数量，Lead 按需读取漏掉的原文。',
        actions: h(Button, { size: 'sm', variant: 'ghost', onClick: load }, '刷新'),
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('private') },
      banner,
      value ? h(Card, { 'data-mind-private-settings': true, style: { display: 'grid', gap: 8 } },
        h('div', { style: learningRow },
          h(Badge, { dot: true, tone: value.enabled ? 'success' : 'neutral' }, value.enabled ? '私聊提醒已开启' : '私聊提醒已关闭'),
          h('span', { style: learningText }, `待回顾 ${value.pending} 条 · 已提炼 ${value.saved} 条 · 无新增 ${value.empty} 条 · 已忽略 ${value.dismissed} 条`),
          h(Button, { size: 'sm', disabled: busy, 'data-mind-private-toggle': true, onClick: () =>
            send({ action: 'private_config', enabled: !value.enabled }, '已保存私聊设置') }, value.enabled ? '关闭私聊提醒' : '开启私聊提醒')),
        h('div', { style: learningText }, '不在后台调用模型。主动查阅会将原文带入当前私聊。关闭后停止登记新消息和私聊工具访问，原有记录可在「记忆 → 私聊记忆」管理。')) : null);
    }

    function MemberLearningSettings({ runBoardAction, collapsed, onToggleCollapsed }) {
      const { value, busy, banner, load, send } = useLearningBoard(runBoardAction, { action: 'learning_status' });
      const reviews = value?.reviews || [];
      const gaps = value?.gaps || [];
      const evidence = value?.evidence || [];
      const lookup = { hit: '主动查阅有命中', miss: '主动查阅未命中', unavailable: '查阅暂不可用' };
      const line = { paddingTop: 8 };
      const status = r => r.outcome === 'member_lesson'
        ? (r.adopted ? '沿用并提交经验' : '已提交经验') : r.adopted ? '沿用已有经验' : '无新增';
      const label = r => `${r.intent_id} 第 ${r.attempt} 轮 · ${r.seat_id}`;
      const count = reviews.length;
      return h(CollapsibleSection, { id: 'learning', name: '成员学习', title: '成员学习', icon: 'spark',
        subtitle: '成员在工作中查阅同岗经验，交卷时回顾。只有实际采用、交付通过且有独立证据，才算复验通过。',
        actions: h(Button, { size: 'sm', variant: 'ghost', disabled: busy, onClick: load }, '刷新'),
        collapsed: Boolean(collapsed), onToggle: () => onToggleCollapsed('learning') },
      banner,
      value ? h(Card, { 'data-mind-learning-settings': true, style: { display: 'grid', gap: 12 } },
        h('div', { style: learningRow },
          h('strong', { style: { fontSize: 13, color: T.text } }, count ? `最近 ${count} 次交卷` : '暂无成员回执'),
          count ? h(Badge, { tone: 'neutral' }, `提交经验 ${reviews.filter(r => r.outcome === 'member_lesson').length} 次`) : null,
          count ? h(Badge, { tone: 'neutral' }, `登记采用 ${reviews.filter(r => r.adopted).length} 次`) : null,
          gaps.length ? h(Badge, { tone: 'warn' }, '有未完成的回顾') : null),
        h('div', { style: learningText },
          h('label', { style: { ...learningRow, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: value.sharing === true, disabled: busy, 'data-mind-learning-sharing': true,
              onChange: e => send({ action: 'learning_sharing', sharing: e.target.checked }, '已保存经验分享范围') }),
            '允许成员将明确标为通用、通过脱敏检查的新经验分享给其他项目同岗位'),
          '关闭后仍可在本项目同岗留存。已分享的经验可在「记忆 → 岗位经验」单独收回。'),
        h(Disclosure, { style: learningText, title: '成员交卷回顾', 'data-mind-member-reviews': true },
          ...gaps.map(r => h('div', { key: r.id, style: { ...line, color: T.warn } }, label(r) + ' · 尚未完成回顾')),
          ...reviews.map(r => h('div', { key: r.id, style: line },
            label(r) + ' · ' + (r.review_prompts ? '提醒 ' + r.review_prompts + ' 次后补交' : '首次提交') + ' · ' + status(r),
            lookup[r.lookup] ? ' · ' + lookup[r.lookup] : null,
            r.reason ? h('div', null, r.reason) : null)),
          !count && !gaps.length ? '暂无成员回执' : null),
        h(Disclosure, { style: learningText, title: '最近验收与反馈', 'data-mind-member-evidence': true },
          ...evidence.map(r => h('div', { key: r.id, style: line },
            label(r) + ' · ' + ({ done: '验收通过', rejected: '已退回', feedback: '用户反馈' })[r.kind],
            r.text ? h('div', null, r.text) : null)),
          !evidence.length ? '暂无验收记录' : null),
        value.history?.length ? h(Disclosure, { style: learningText, title: '历史批次（只读）', 'data-mind-learning-history': true },
          ...value.history.map((r, i) => h('div', { key: i, style: line },
            `${ago(r.started_at)} · ${learningStatus[r.status]} · ${r.model} · ${r.event_count} 条记录`,
            r.status === 'done' ? ' · ' + learningCounts(r.lesson_count, r.linked_count) : null,
            r.error ? h('div', { style: { color: T.warn } }, r.error) : null)))
        : null)
        : !banner ? h(Empty, { icon: 'clock' }, '正在读取成员学习记录…') : null);
    }

    function SettingsTab(props) {
      const { sessionId, runBoardAction } = props;
      const [localCollapsed, setLocalCollapsed] = React.useState({});
      const collapsedSections = props.collapsedSections || localCollapsed;
      const isSectionCollapsed = (id) => Boolean(collapsedSections && collapsedSections[id]);
      const toggleSection = (id) => {
        if (typeof props.onToggleSection === 'function') props.onToggleSection(id);
        else setLocalCollapsed((cur) => ({ ...cur, [id]: !cur[id] }));
      };
      const [config, setConfig] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [error, setError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [pickerTarget, setPickerTarget] = React.useState(null);
      const configRef = React.useRef(null);

      const refresh = React.useCallback(async (quiet = false) => {
        if (!quiet) setLoading(true);
        const res = await callPersonaAction(runBoardAction, sessionId, { action: 'persona_config_get' });
        if (!quiet) setLoading(false);
        if (res && res.ok === true) {
          const next = {
            ...res,
            presets: Array.isArray(res.presets) ? res.presets : [],
            userCards: Array.isArray(res.userCards) ? res.userCards : [],
            modelRules: Array.isArray(res.modelRules) ? res.modelRules : [],
            seatBindings: res.seatBindings && typeof res.seatBindings === 'object' ? res.seatBindings : {},
            leadPersona: normalizeLeadPersona(res.leadPersona),
            cardAvatarOverrides: res.cardAvatarOverrides && typeof res.cardAvatarOverrides === 'object' ? res.cardAvatarOverrides : {},
            seats: Array.isArray(res.seats) ? res.seats : [],
            avatars: Array.isArray(res.avatars) ? res.avatars : [],
          };
          configRef.current = next;
          setConfig(next);
          return next;
        }
        if (!quiet) setError(String(res?.reason || '读取人设配置失败'));
        return null;
      }, [sessionId, runBoardAction]);

      React.useEffect(() => {
        void refresh(false);
      }, [refresh]);

      const call = React.useCallback((input) => callPersonaAction(runBoardAction, sessionId, input), [runBoardAction, sessionId]);

      const mutate = React.useCallback(async (input, okMessage, opts = {}) => {
        setError(null);
        setNotice(null);
        const res = await call(input);
        if (!res || res.ok !== true) {
          setError(String(res?.reason || '操作失败'));
          return null;
        }
        if (okMessage) setNotice(typeof okMessage === 'function' ? okMessage(res) : okMessage);
        if (opts.refresh !== false) await refresh(true);
        return res;
      }, [call, refresh]);

      const uploadFile = React.useCallback(async (file, target) => {
        if (!file) return { ok: false };
        setError(null);
        let processed;
        try {
          const injected = props.processAvatarFile || (typeof SettingsTab.__processAvatarFile === 'function' ? SettingsTab.__processAvatarFile : null);
          const fn = injected || defaultProcessAvatarFile;
          processed = await fn(file);
        } catch (e) {
          setError(String(e?.message || '当前环境不支持本地上传头像'));
          return { ok: false };
        }
        if (!processed || typeof processed.data_base64 !== 'string' || !processed.data_base64) {
          setError('头像压缩结果为空，请换一张图片');
          return { ok: false };
        }
        const rawName = typeof file.name === 'string' ? file.name : '';
        const label = rawName.replace(/\.[^.]+$/, '').trim() || '上传头像';
        const res = await call({ action: 'avatar_upload', label, data_base64: processed.data_base64, mime: processed.mime || 'image/webp' });
        if (!res || res.ok !== true || !res.avatar) {
          setError(String(res?.reason || '头像上传失败'));
          return { ok: false };
        }
        const av = res.avatar;
        if (target?.kind === 'myAvatar') {
          await call({ action: 'user_avatar_save', avatar_id: av.id });
        } else if (target?.kind === 'card' && target.personaId) {
          await call({ action: 'card_avatar_save', persona_id: target.personaId, avatar_id: av.id });
        } else if (target?.kind === 'editor' && typeof target.onPick === 'function') {
          target.onPick(av.id);
        }
        await refresh(true);
        setNotice('头像已上传');
        return { ok: true, avatar: av };
      }, [props.processAvatarFile, call, refresh]);

      const pickTargetAvatar = React.useCallback(async (target, avId) => {
        if (!target) return;
        if (target.kind === 'myAvatar') {
          await mutate({ action: 'user_avatar_save', avatar_id: avId }, '我的头像已更新');
        } else if (target.kind === 'card' && target.personaId) {
          await mutate({ action: 'card_avatar_save', persona_id: target.personaId, avatar_id: avId }, '卡片头像已更换');
        } else if (target.kind === 'editor' && typeof target.onPick === 'function') {
          target.onPick(avId);
          setNotice('已选好头像，点「保存人设卡」后生效');
        }
      }, [mutate]);

      const clearTargetAvatar = React.useCallback(async (target) => {
        if (!target) return;
        if (target.kind === 'myAvatar') {
          await mutate({ action: 'user_avatar_save', avatar_id: null }, '已清除我的头像');
        } else if (target.kind === 'card' && target.personaId) {
          await mutate({ action: 'card_avatar_save', persona_id: target.personaId, avatar_id: null }, '已清除图片头像，恢复几何头像');
        } else if (target.kind === 'editor' && typeof target.onPick === 'function') {
          target.onPick(null);
          setNotice('已设为几何头像，点「保存人设卡」后生效');
        }
      }, [mutate]);

      const deleteUploadedAvatar = React.useCallback(async (avId) => {
        await mutate({ action: 'avatar_delete', avatar_id: avId }, '已删除该上传头像');
      }, [mutate]);

      const openPicker = React.useCallback((target) => setPickerTarget(target), []);
      const closePicker = React.useCallback(() => setPickerTarget(null), []);

      const ctx = {
        sessionId, runBoardAction, config, call, refresh, mutate, uploadFile,
        pickTargetAvatar, clearTargetAvatar, deleteUploadedAvatar, openPicker, closePicker,
        setError, setNotice, getLatestConfig: () => configRef.current,
      };

      const myAvatarPickerNode = pickerTarget && pickerTarget.kind === 'myAvatar'
        ? h(AvatarPickerPanel, { ctx, target: pickerTarget }) : null;
      const otherPickerNode = pickerTarget && pickerTarget.kind !== 'myAvatar'
        ? h(AvatarPickerPanel, { key: 'picker', ctx, target: pickerTarget }) : null;

      return h('div', {
        'data-mind-settings-root': true,
        style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 },
      },
      h(MemberLearningSettings, { runBoardAction, collapsed: isSectionCollapsed('learning'), onToggleCollapsed: toggleSection }),
      h(PrivateReviewSettings, { runBoardAction, collapsed: isSectionCollapsed('private'), onToggleCollapsed: toggleSection }),
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
        h('div', { style: { fontSize: 12, color: T.text3 } }, '人设与头像设置即时写入本机 mind-data；模型规则与席位绑定可先在本地草稿编辑再保存。'),
        typeof props.onGoRoom === 'function' ? h(Button, { variant: 'ghost', size: 'sm', 'data-mind-settings-go-room': true, onClick: () => props.onGoRoom() }, '去群聊看看') : null),
      error ? h(Banner, { tone: 'danger', role: 'alert' }, error) : null,
      notice ? h(Banner, { tone: 'success', role: 'status' }, notice) : null,
      !config
        ? (loading
          ? h(Empty, { icon: 'clock' }, '正在读取人设与头像配置…')
          : h(Card, { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12.5, color: T.text2 } }, '尚未读到人设配置。'),
            h(Button, { variant: 'secondary', size: 'sm', 'data-mind-settings-retry': true, onClick: () => refresh(false) }, '重新读取')))
        : [
          h(LeadSettingsSection, { key: 'lead', ctx, pickerNode: myAvatarPickerNode, collapsed: isSectionCollapsed('lead'), onToggleCollapsed: toggleSection }),
          h(MountsSettingsSection, { key: 'mounts', ctx, collapsed: isSectionCollapsed('mounts'), onToggleCollapsed: toggleSection }),
          h(PersonaLibrarySection, { key: 'cards', ctx, pickerNode: otherPickerNode, collapsed: isSectionCollapsed('cards'), onToggleCollapsed: toggleSection }),
          h(IoSettingsSection, { key: 'io', ctx, collapsed: isSectionCollapsed('io'), onToggleCollapsed: toggleSection }),
        ]);
    }
    SettingsTab.__processAvatarFile = defaultProcessAvatarFile;

    /** 会话头部 Lead 人设徽章：10 秒轮询（隐藏时跳过），点开浮层即改即存，选卡列表首次展开才拉取并缓存。 */
    function LeadPersonaBadge(props) {
      const sessionId = props?.sessionId || null;
      const runBoardAction = props?.runBoardAction;
      const [badge, setBadge] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [cards, setCards] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const cardsRequestedRef = React.useRef(false);

      const runAction = React.useCallback((input) => callPersonaAction(runBoardAction, sessionId, input), [runBoardAction, sessionId]);

      React.useEffect(() => {
        let alive = true;
        const pull = async () => {
          const r = await runAction({ action: 'lead_persona_badge', session_id: sessionId });
          if (alive && r && r.ok === true) setBadge(r);
        };
        void pull();
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          void pull();
        }, 10000);
        return () => { alive = false; clearInterval(timer); };
      }, [runAction, sessionId]);

      React.useEffect(() => {
        if (!open || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
        const onKeyDown = (e) => { if (e?.key === 'Escape') setOpen(false); };
        document.addEventListener('keydown', onKeyDown);
        return () => { try { document.removeEventListener('keydown', onKeyDown); } catch { /* 忽略 */ } };
      }, [open]);

      const loadCardsOnce = async () => {
        if (cardsRequestedRef.current) return;
        cardsRequestedRef.current = true;
        const r = await runAction({ action: 'persona_config_get', session_id: sessionId });
        if (r && r.ok === true) setCards(r);
        else cardsRequestedRef.current = false;
      };

      const toggleOpen = () => {
        const next = !open;
        setOpen(next);
        setError(null);
        if (next) void loadCardsOnce();
      };

      const saveLead = async (patch) => {
        const prev = badge;
        const next = {
          enabled: Boolean(badge?.enabled),
          mode: badge?.mode === 'fixed' ? 'fixed' : 'follow-model',
          personaId: badge?.personaId ?? null,
          personaMode: badge?.personaMode === 'light' ? 'light' : 'medium',
          ...patch,
        };
        setBadge((cur) => ({ ...(cur || {}), ...next }));
        setError(null);
        setBusy(true);
        const res = await runAction({ action: 'lead_persona_save', lead_persona: next, session_id: sessionId });
        if (!res || res.ok !== true) {
          setBadge(prev);
          setBusy(false);
          setError(String(res?.reason || '保存失败'));
          return;
        }
        if (res.leadPersona) setBadge((cur) => ({ ...(cur || {}), ...res.leadPersona }));
        const fresh = await runAction({ action: 'lead_persona_badge', session_id: sessionId });
        if (fresh && fresh.ok === true) setBadge(fresh);
        setBusy(false);
      };

      const enabled = Boolean(badge?.enabled);
      const avatarUrl = typeof badge?.avatarUrl === 'string' ? badge.avatarUrl : '';
      const nameLabel = badge?.name || badge?.modelLabel || 'Lead';
      const cardOptions = allPersonaCards(cards);
      const mode = badge?.mode === 'fixed' ? 'fixed' : 'follow-model';
      const personaMode = badge?.personaMode === 'light' ? 'light' : 'medium';

      const popoverSelectStyle = {
        ...SETTINGS_INPUT_STYLE,
        color: T.text, background: T.bg, border: `1px solid ${T.border2}`, borderRadius: T.radiusSm,
        width: '100%', fontSize: 11.5, padding: '4px 7px',
      };

      return h('span', {
        style: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 },
      },
      enabled
        ? h('button', {
          type: 'button', 'data-mind-lead-badge': 'on', 'aria-label': `Lead 人设：${nameLabel}`, title: 'Lead 会话人设已开启（点击设置）',
          onClick: toggleOpen,
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 6, padding: '1px 4px 1px 1px',
            borderRadius: 999, background: open ? T.brandSoft : 'transparent', border: '1px solid transparent',
            cursor: 'pointer', fontFamily: T.font, minWidth: 0,
          },
        },
        avatarUrl
          ? h('img', {
            src: avatarUrl, width: 28, height: 28, alt: '',
            style: { width: 28, height: 28, borderRadius: '50%', objectFit: 'cover', display: 'block', border: '1.5px solid ' + T.brand },
          })
          : h('span', { style: { display: 'inline-flex', border: '1.5px solid ' + T.brand, borderRadius: '50%' } },
            h(PersonAvatar, { kind: 'dot', color: T.brand, size: 28 })),
        h('span', { style: { fontSize: 11.5, color: T.text2, maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, nameLabel))
        : h('button', {
          type: 'button', 'data-mind-lead-badge': 'off', 'aria-label': 'Lead 人设未开启', title: 'Lead 人设未开启（点击开启/设置）',
          onClick: toggleOpen,
          style: {
            width: 30, height: 30, borderRadius: '50%', padding: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            background: T.layer1, border: `1px solid ${T.border}`, cursor: 'pointer', flex: '0 0 auto', overflow: 'hidden',
          },
        },
        avatarUrl
          ? h('img', {
            src: avatarUrl, width: 28, height: 28, alt: '',
            style: { width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover', display: 'block', opacity: 0.55, filter: 'grayscale(0.7)' },
          })
          : h('svg', {
            width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: T.text3, strokeWidth: 1.7,
            strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { opacity: 0.85 },
          },
          h('circle', { cx: 12, cy: 8, r: 3.6 }),
          h('path', { d: 'M4.5 20a7.5 7.5 0 0 1 15 0' }))),

      open ? h('div', {
        'data-mind-lead-popover': true, role: 'dialog', 'aria-label': 'Lead 会话人设设置',
        onKeyDown: (e) => { if (e.key === 'Escape') { e.preventDefault?.(); setOpen(false); } },
        style: {
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 60, width: 240,
          background: T.bg, border: `1px solid ${T.border2}`, boxShadow: T.shadow, borderRadius: T.radius,
          padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8, boxSizing: 'border-box', color: T.text, fontFamily: T.font,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
        h('span', { style: { fontSize: 12.5, fontWeight: 650, color: T.text } }, 'Lead 会话人设'),
        h('button', {
          type: 'button', 'data-mind-lead-popover-close': true, 'aria-label': '关闭', onClick: () => setOpen(false),
          style: { background: 'transparent', border: 'none', color: T.text2, fontSize: 15, lineHeight: 1, cursor: 'pointer', padding: '2px 4px' },
        }, '×')),
      h('button', {
        type: 'button', 'data-mind-lead-popover-enabled': true, 'aria-pressed': enabled ? 'true' : 'false',
        disabled: busy, onClick: () => saveLead({ enabled: !enabled }),
        style: {
          padding: '5px 10px', borderRadius: T.radiusSm, fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: T.font,
          background: enabled ? T.brandSoft : T.primary, color: enabled ? T.brand : T.primaryFg,
          border: enabled ? `1px solid ${T.brand}` : '1px solid transparent',
        },
      }, enabled ? '已开启 · 点击关闭会话人设' : '开启会话人设'),
      h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: T.text3 } }, '方式',
        h('select', {
          'data-mind-lead-popover-mode': true, value: mode, disabled: busy,
          onChange: (e) => saveLead({ mode: e.target.value }), style: popoverSelectStyle,
        },
        h('option', { value: 'follow-model' }, '跟随模型挂载'),
        h('option', { value: 'fixed' }, '固定一张卡'))),
      mode === 'fixed' ? h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: T.text3 } }, '固定人设卡',
        h('select', {
          'data-mind-lead-popover-persona': true, value: String(badge?.personaId || 'general'), disabled: busy,
          onChange: (e) => saveLead({ personaId: e.target.value }), style: popoverSelectStyle,
        },
        h('option', { value: 'general' }, cards ? '通用（不设人设）' : '正在加载人设卡…'),
        cardOptions.map((c) => h('option', { key: c.id, value: c.id }, c.name || c.id)))) : null,
      h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: T.text3 } }, '浓度',
        h('select', {
          'data-mind-lead-popover-persona-mode': true, value: personaMode, disabled: busy,
          onChange: (e) => saveLead({ personaMode: e.target.value }), style: popoverSelectStyle,
        },
        h('option', { value: 'medium' }, '适中'),
        h('option', { value: 'light' }, '淡'))),
      error ? h('div', { role: 'alert', style: { fontSize: 11, color: T.danger, lineHeight: 1.5 } }, error) : null,
      h('div', { style: { fontSize: 10.5, color: T.text3, lineHeight: 1.5, borderTop: `1px solid ${T.border}`, paddingTop: 6 } },
        '在 心智空间 → 设置 里配置模型/席位绑定与头像')) : null);
    }

    /** 主面板：打开读一次，之后定时刷新。 */
    function BoardView(props) {
      const [state, setState] = React.useState({ status: 'idle', data: null, error: null });
      const [loading, setLoading] = React.useState(false);
      const [refreshId, setRefreshId] = React.useState(0);
      const [selected, setTab] = React.useState('now');
      // 设置页分区的折叠选择只在本次 BoardView 会期内按分区记住（纯内存，不写浏览器存储）。
      const [settingsCollapsed, setSettingsCollapsed] = React.useState({});
      // 跨页签保留，按项目与当前根会话隔离，关闭面板即释放。草稿内容不写入浏览器存储。
      const [roomDrafts, setRoomDrafts] = React.useState(() => new Map());
      const [draftIds] = React.useState(() => new WeakMap());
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
      // 切换窗口时可能暂时保留多个 mainView，不凭注册表顺序挑一个执行环境。
      const mainView = useSessions((snapshot) => {
        const rows = Object.values(snapshot.byId ?? {}).filter(row => (row.retainedBy?.mainView ?? 0) > 0);
        return rows.length > 1 ? false : (rows[0]?.id ?? null);
      });
      const sessionId = mainView || null;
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
        if (key === 'settings') return null;
        return null;
      };

      return h('div', {
        'data-mind-board': 'root',
        style: {
          display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflow: 'hidden',
          background: T.bg, color: T.text, fontFamily: T.font, fontSize: 13, lineHeight: 1.5,
        },
      },
      h('style', { 'data-mind-ui-style': true }, MIND_UI_CSS),
      h('div', { 'data-mind-ui': 'topbar', style: { flex: '0 0 auto' } },
        h('header', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 } },
            h('div', { 'data-mind-ui': 'brand-mark' },
              h(Icon, { name: tabs.find(([k]) => k === tab)?.[2] || 'overview', size: 18 })),
            h('div', { style: { minWidth: 0 } },
              h('h1', { 'data-mind-ui': 'title' }, '心智空间'),
              h('div', {
                title: data ? `schema v${data.schemaVersion}` : undefined,
                'data-mind-ui': 'subtitle',
              }, data ? `${TAB_SUBTITLES[tab] || ''} · 更新于 ${ago(data.at)}` : '还没有读到数据'))),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flex: '0 0 auto' } },
            h(Button, { variant: 'secondary', size: 'sm', icon: 'refresh', onClick: () => load(true), disabled: loading }, loading ? '刷新中…' : '刷新'),
            close ? h(Button, { variant: 'ghost', size: 'sm', onClick: close }, '回到对话') : null)),

        data && h('nav', {
          'aria-label': '心智空间',
          'data-mind-ui': 'tabs',
          style: {
            display: 'flex', alignSelf: 'stretch', gap: 2, padding: 4, borderRadius: 11, flexWrap: 'nowrap',
            maxWidth: '100%', overflowX: 'auto', WebkitOverflowScrolling: 'touch',
            background: T.layer1, border: `1px solid ${T.border}`,
          },
        }, tabs.map(([key, label, icon]) => {
          const on = tab === key;
          const n = countOf(key);
          return h('button', {
            key, type: 'button', 'data-mind-tab': key, 'data-mind-ui': 'tab', 'data-mind-active': on ? 'true' : 'false',
            'aria-current': on ? 'page' : undefined, onClick: () => setTab(key),
            style: {
              flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '5px 10px', borderRadius: 8,
              cursor: 'pointer', fontFamily: T.font, whiteSpace: 'nowrap',
            },
          }, h(Icon, { name: icon, size: 14 }), label,
          typeof n === 'number' && n > 0 ? h('span', {
            'data-mind-ui': 'tab-count',
            style: {
              fontSize: 11, padding: '0 6px', height: 18, lineHeight: '18px', borderRadius: 9,
            },
          }, String(n)) : null);
        })),

        state.status === 'error' ? h(Banner, { tone: 'danger', role: 'alert' }, `读取失败：${state.error}`) : null,
        ((data && data.notices) || []).map((n, i) => h(Banner, { key: `notice-${i}`, tone: 'warn' }, n))),

      h('div', {
        'data-mind-ui': 'content', 'data-mind-view': tab,
        style: tab === 'docs' || tab === 'discussion'
          ? { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column' }
          : { flex: '1 1 auto', minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', overscrollBehavior: 'contain' },
      },
        h('div', {
          style: tab === 'docs'
            ? { maxWidth: 1560, width: '100%', height: '100%', minHeight: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' }
            : tab === 'discussion'
              ? { maxWidth: 1180, width: '100%', height: '100%', minHeight: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', boxSizing: 'border-box' }
              : { maxWidth: tab === 'settings' ? 1180 : 1560, width: '100%', minWidth: 0, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 14 },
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
              multipleSessions: mainView === false,
              drafts: roomDrafts, setDrafts: setRoomDrafts, draftIds,
              data, sessionId, runBoardAction: props.runBoardAction, t: translate, onRefresh: load,
              onOpenSettings: () => setTab('settings'),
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
                    : tab === 'settings' ? h(SettingsTab, {
                      sessionId, runBoardAction: props.runBoardAction, onGoRoom: () => setTab('discussion'),
                      processAvatarFile: props.processAvatarFile,
                      collapsedSections: settingsCollapsed,
                      onToggleSection: (id) => setSettingsCollapsed((cur) => ({ ...cur, [id]: !cur[id] })),
                    })
                      : h(SkillsTab, {
                        data, sessionId, runBoardAction: props.runBoardAction, ui: skillsUi, setUi: setSkillsUi, onRefresh: load,
                      })) : null,
          tab !== 'docs' && tab !== 'discussion' && tab !== 'settings' ? h('div', { style: { fontSize: 11, color: T.text3, marginTop: 'auto', paddingTop: 8, textAlign: 'center', lineHeight: 1.6 } },
            '数据保存在本机 mind-data · 读写经认证接口完成') : null)));
    }
    BoardView.__LeadPersonaBadge = LeadPersonaBadge;
    BoardView.__SettingsTab = SettingsTab;
    BoardView.__PersonAvatar = PersonAvatar;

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
          // 宿主审批可能等待用户。超时只终止界面等待，不能推断后端没有执行。
          const controller = input?.action?.startsWith('discussion_') ? new AbortController() : null;
          const timeout = controller && setTimeout(() => controller.abort(),
            ['discussion_confirm', 'discussion_rework'].includes(input.action) ? 180000 : 30000);
          try {
            const res = await fetch(BOARD_ACTION_PATH, {
              method: 'POST',
              ...(controller && { signal: controller.signal }),
              headers: { 'content-type': 'application/json', accept: 'application/json' },
              body: JSON.stringify(input?.action === 'reopen' || /^(post|seat)_skill_/.test(input?.action)
                ? { ...input, skillSessionId: sessionId } : input ?? {}),
            });
            let data = null;
            try { data = await res.json(); } catch (e) {
              if (controller?.signal.aborted) throw e;
            }
            if (!res.ok) return { ok: false, reason: (data && data.reason) || `看板接口返回 HTTP ${res.status}` };
            return data && typeof data === 'object' ? data : { ok: false, reason: '看板接口返回的不是 JSON 对象' };
          } catch (e) {
            if (controller?.signal.aborted) return { ok: false, reason: '群聊请求超时，结果尚不确定。请先核对最新消息和工单状态。' };
            return { ok: false, reason: String(e?.message ?? e) };
          } finally {
            if (controller) clearTimeout(timeout);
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
        ctx.slots.inject('conversation.session.header.actions', () => {
          const dispose = ctx.slots.register({
            name: 'conversation.session.header.actions', id: 'mind-lead-persona', order: 50,
          }, LeadPersonaBadge);
          return dispose;
        });
      },
    };
  },
});
