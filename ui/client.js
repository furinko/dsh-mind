/**
 * 心智看板 · 浏览器半（`dsh.client` 入口，见 package.json 的 `./client` 导出）。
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
 * 约束（来自宿主文档 practices.md「UI」一节）：
 * - 不 require 任何 `@deepseek-ai/dsh-client-ui-*` 包（会随版本变，且坏一个就空白整格）；
 * - 不写 document.body、不建 iframe；
 * - 颜色只用 `--dsw-alias-*` 主题变量，深浅色跟随宿主。
 */
window.__ModuleLoader__.load({
  id: 'dsh-mind',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** 侧栏与主面板共用的 key。 */
    const KEY = 'mind-board';
    /** 只读路由。 */
    const SNAPSHOT_PATH = '/mind-board/snapshot';
    /** 打开后多久刷新一次。 */
    const POLL_MS = 30_000;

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
    async function readSnapshot(query, signal) {
      const suffix = query ? `?q=${encodeURIComponent(query)}` : '';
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

    /** 一行小标题 + 内容。 */
    function block(title, children) {
      return h('section', { style: { marginTop: 14 } },
        h('h3', {
          style: { margin: '0 0 6px', fontSize: 12, fontWeight: 600, opacity: 0.75, letterSpacing: 0.2 },
        }, title),
        children);
    }

    /** 数字 + 说明的一格。 */
    function stat(label, value, hint) {
      return h('div', {
        key: label,
        style: {
          flex: '1 1 42%', minWidth: 0, padding: '8px 10px', borderRadius: 8,
          background: 'var(--dsw-alias-bg-secondary, rgba(127,127,127,0.08))',
        },
      },
      h('div', { style: { fontSize: 20, fontWeight: 600, lineHeight: 1.2 } }, String(value ?? '—')),
      h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 2 } }, label),
      hint ? h('div', { style: { fontSize: 11, opacity: 0.55, marginTop: 2 } }, hint) : null);
    }

    /** 空态一句话。 */
    function empty(text) {
      return h('p', { style: { margin: 0, fontSize: 12, opacity: 0.6 } }, text);
    }

    /** 绑定活性：明确 false 才是失效；缺字段 / null 都只能显示未知，不能把历史绑定画成在线。 */
    function bindingLabel(s) {
      if (s.bindingStale === true || s.bindingLive === false) return '绑定失效';
      if (!s.bound) return '未绑会话';
      if (s.bindingLive === true) return '会话在线';
      return '活性未知';
    }

  /** 页签定义。 */
  const TABS = [
    ['now', '现在'],
    ['memory', '记得'],
    ['people', '谁'],
  ];

  /**
   * 三个屏共用的一小节：标题 + 内容，空内容给一句空态。
   * @param {string} title
   * @param {any} children
   * @param {string} emptyText
   * @param {boolean} has
   */
  function section(title, children, emptyText, has) {
    return block(title, has ? children : empty(emptyText));
  }

  /** 列表容器（一次写好样式，别在每个屏里重复）。 */
  function ul() {
    return h('ul', { style: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 5 } }, ...arguments);
  }

  /** 一行：左侧主文，右侧次要信息。 */
  function row(key, left, right, tone) {
    return h('li', {
      key,
      style: {
        display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, fontSize: 12,
        // tone 只用于"要你注意"的行（超时、失败），不改颜色值本身，只用不透明度区分
        opacity: tone === 'dim' ? 0.55 : 1,
      },
    },
    h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, left),
    h('span', { style: { flex: '0 0 auto', opacity: 0.65 } }, right));
  }

  /** ① 现在 */
  function NowTab({ data }) {
    const now = data && data.now;
    if (!now) return empty('没有读到任务与席位数据');
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        stat('活跃席位', now.totals.activeSeats),
        stat('已交卷待验收', now.totals.submitted, now.totals.submitted > 0 ? '在对话中用 intent show / close 处理' : null),
        stat('派出去没回', now.totals.delegated,
          now.totals.staleDelegated > 0 ? `其中 ${now.totals.staleDelegated} 条超 ${Math.round(now.staleMs / 3600000)} 小时无活动` : null),
        stat('验收打回', now.totals.rejected ?? 0),
        stat('控制面阻塞', now.totals.blocked ?? 0),
        stat('未结任务', now.totals.liveTasks)),

      section('项目',
        ul(...(now.projects || []).map((p) => row(
          p.projectId,
          `${p.projectId} · ${p.goal}`,
          `${p.owner} · ${p.state} · ${p.openTasks} 条未结${p.nextAction ? ` · 下一步：${p.nextAction}` : ''}`,
        ))),
        '尚未立项', (now.projects || []).length > 0),

      section('席位在做什么',
        ul(...now.seats.map((s) => row(
          `${s.project}/${s.seatId}`,
          `${s.project}/${s.seatId}`,
          `${s.post} · ${s.state} · ${bindingLabel(s)}`,
        ))),
        '本机没有活跃席位', now.seats.length > 0),

      section('等你验收',
        ul(...now.submitted.map((t) => row(
          t.id,
          `${t.id} · ${t.title}`,
          `${t.artifactCount > 0 ? `${t.artifactCount} 个产物` : '未登记产物'} · ${t.seat ?? '—'}`,
        ))),
        '没有待验收的任务', now.submitted.length > 0),

      section('派出去还没回',
        ul(...now.delegated.map((t) => row(
          t.id,
          `${t.id} · ${t.title}${t.lastError ? `（${t.lastError}）` : ''}`,
          `${t.hours} 小时前活动 · ${t.seat ?? '—'}${t.blockedReason ? ` · 阻塞：${t.blockedReason}` : ''}`,
          t.stale ? null : 'dim',
        ))),
        '没有在途任务', now.delegated.length > 0),
    );
  }

  /** ② 记得 */
  function MemoryTab({ data }) {
    const mem = data && data.memory;
    if (!mem) return empty('没有读到记忆数据');
    const health = mem.health;
    const healthLines = health ? [
      `状态：${health.summary?.status === 'attention' ? '需要处理' : '正常'}`,
      `重复 ${health.duplicates?.count ?? 0} 组 · 坏边 ${health.derivedEdges?.invalid?.count ?? 0} · 争议 ${health.disputed?.count ?? 0} · 证据失效 ${health.maturity?.staleEvidence?.count ?? 0}`,
      `长期零命中 ${health.zeroHit?.count ?? 0} · 过期工具 ${health.staleTools?.count ?? 0} · 缺 ifWrong ${health.missingIfWrong?.count ?? 0}（仅诊断）`,
    ] : [];
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        stat('可读存量', mem.totals.live, 'active + disputed'),
        stat('全部条目', mem.totals.all, '含已退役 / 已取代'),
        stat('证据边', mem.totals.edges, 'concluded 的依据')),

      section('按作用域',
        h('div', { style: { fontSize: 12, opacity: 0.78, lineHeight: 1.7 } },
          mem.scopes.map((s) => `${s.scope}(${s.n})`).join(' · ')),
        '还没有记忆', mem.scopes.length > 0),

      section('按类型',
        h('div', { style: { fontSize: 12, opacity: 0.78, lineHeight: 1.7 } },
          (mem.kinds || []).map((k) => `${k.kind}(${k.n})`).join(' · ')),
        '还没有记忆', (mem.kinds || []).length > 0),

      section('记忆健康',
        h('div', { style: { fontSize: 12, opacity: 0.78, lineHeight: 1.7 } }, healthLines.join('\n')),
        health ? '未见需要处理的记忆问题' : '当前快照未提供健康信息', Boolean(health)),

      section('最近更新',
        ul(...mem.recent.slice(0, 12).map((r) => row(
          r.id,
          `${r.kind} · ${r.title}`,
          `${r.scope} · ${ago(r.updatedAt)}`,
        ))),
        '还没有记忆', mem.recent.length > 0),
    );
  }

  /** ③ 谁 */
  function PeopleTab({ data }) {
    const people = data && data.people;
    if (!people) return empty('没有读到组织数据');
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      section('席位与岗位',
        ul(...people.seats.map((s) => row(
          `${s.project}/${s.seatId}`,
          `${s.project}/${s.seatId}`,
          // 活性始终显示；技能只是追加信息，不能把绑定状态挤掉。
          `${s.post} · ${s.state} · ${bindingLabel(s)}${(s.skills || []).length
            ? ` · ${s.skills.map((k) => `${k.name}${k.resolved ? '' : '(缺)'}`).join(' ')}`
            : ''}`,
        ))),
        '本机没有活跃席位', people.seats.length > 0),

      section('岗位卡',
        ul(...people.posts.map((p) => row(
          p.postId,
          p.postId,
          p.status === 'ok' ? '解析通过' : `解析失败：${p.reason ?? '未知'}`,
          p.status === 'ok' ? 'dim' : null,
        ))),
        '没有扫到岗位卡', people.posts.length > 0),

      section('无主记忆',
        ul(...people.orphans.map((o) => row(
          `${o.kind}:${o.id}`,
          `${o.kind}:${o.id}`,
          `${o.n} 条 · 写了但取不回`,
        ))),
        '没有挂在不存在宿主上的记忆', people.orphans.length > 0),
    );
  }

  /** 主面板：打开读一次，之后定时刷新。 */
  function BoardView(props) {
    const [state, setState] = React.useState({ status: 'idle', data: null, error: null });
    const [loading, setLoading] = React.useState(false);
    const [tab, setTab] = React.useState('now');
    const alive = React.useRef(true);
    const inflight = React.useRef(null);

    const load = React.useCallback(async () => {
      if (inflight.current) inflight.current.abort();
      const ctl = new AbortController();
      inflight.current = ctl;
      setLoading(true);
      try {
        const r = await readSnapshot(undefined, ctl.signal);
        if (!alive.current || ctl.signal.aborted) return;
        setState(r.ok
          ? { status: 'ready', data: r.value, error: null }
          : { status: 'error', data: null, error: r.error });
      } finally {
        if (alive.current && !ctl.signal.aborted) setLoading(false);
      }
    }, []);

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
    const close = typeof props?.close === 'function' ? props.close : null;

    /** 页签上的计数：有就显示，没有就不占位。 */
    const countOf = (key) => {
      if (!data) return null;
      if (key === 'now') return data.now ? data.now.totals.submitted + data.now.totals.delegated : null;
      if (key === 'memory') return data.memory ? data.memory.totals.live : null;
      if (key === 'people') return data.people ? data.people.seats.length : null;
      return null;
    };

    return h('div', {
      'data-mind-board': 'root',
      style: { display: 'flex', flexDirection: 'column', gap: 10, padding: 14, fontSize: 13, height: '100%', overflowY: 'auto' },
    },
    h('header', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 } },
      h('div', { style: { minWidth: 0 } },
        h('div', { style: { fontSize: 15, fontWeight: 600 } }, '心智看板'),
        h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } },
          data ? `schema v${data.schemaVersion} · ${ago(data.at)}` : '还没有读到数据')),
      h('div', { style: { display: 'flex', gap: 6, flex: '0 0 auto' } },
        h('button', {
          type: 'button',
          onClick: load,
          disabled: loading,
          style: {
            fontSize: 12, padding: '4px 10px', borderRadius: 6, cursor: loading ? 'default' : 'pointer',
            border: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,0.3))',
            background: 'transparent', color: 'inherit', opacity: loading ? 0.6 : 1,
          },
        }, loading ? '读取中…' : '刷新'),
        close ? h('button', {
          type: 'button',
          onClick: close,
          style: {
            fontSize: 12, padding: '4px 10px', borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,0.3))',
            background: 'transparent', color: 'inherit',
          },
        }, '回到对话') : null)),

    state.status === 'error' ? h('div', {
      style: { fontSize: 12, padding: '8px 10px', borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(200,60,60,0.08))' },
    }, `读取失败：${state.error}`) : null,

    ((data && data.notices) || []).map((n, i) => h('div', {
      key: `notice-${i}`, style: { fontSize: 12, padding: '6px 10px', borderRadius: 6, opacity: 0.85 },
    }, n)),

    !data && state.status !== 'error' ? empty('打开后正在读取本机 mind-data…') : null,

    // 三个屏：现在 / 记得 / 谁
    h('nav', { role: 'tablist', style: { display: 'flex', gap: 4, borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,0.2))' } },
      TABS.map(([key, label]) => {
        const on = tab === key;
        const n = countOf(key);
        return h('button', {
          key,
          type: 'button',
          role: 'tab',
          'aria-selected': on,
          onClick: () => setTab(key),
          style: {
            fontSize: 12, padding: '6px 10px', cursor: 'pointer', background: 'transparent',
            color: 'inherit', border: 'none', borderBottom: `2px solid ${on ? 'currentColor' : 'transparent'}`,
            opacity: on ? 1 : 0.6, fontWeight: on ? 600 : 400,
          },
        }, label, typeof n === 'number' ? h('span', { style: { opacity: 0.6, marginLeft: 4 } }, String(n)) : null);
      })),

    tab === 'now' ? h(NowTab, { data })
      : tab === 'memory' ? h(MemoryTab, { data })
        : h(PeopleTab, { data }),

    h('div', { style: { fontSize: 11, opacity: 0.45, marginTop: 'auto', paddingTop: 10 } },
      '数据只读：来自本机 mind-data，不做任何写入。'));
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
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => {
          const disposers = [
            ctx.slots.register({ name: 'sidebar.panellist', id: KEY, order: 60, label: () => '心智看板' }, BoardIcon),
            ctx.slots.register({ name: 'main', key: KEY }, BoardView),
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
