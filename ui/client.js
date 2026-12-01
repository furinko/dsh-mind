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

    /** 主面板：打开读一次，之后定时刷新。 */
    function BoardView(props) {
      const [state, setState] = React.useState({ status: 'idle', data: null, error: null });
      const [loading, setLoading] = React.useState(false);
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
      const now = data && data.now;
      const mem = data && data.memory;

      return h('div', {
        'data-mind-board': 'root',
        style: { display: 'flex', flexDirection: 'column', gap: 10, padding: 14, fontSize: 13, height: '100%', overflowY: 'auto' },
      },
      h('header', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 } },
        h('div', null,
          h('div', { style: { fontSize: 15, fontWeight: 600 } }, '心智看板'),
          h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } },
            data ? `schema v${data.schemaVersion} · ${ago(data.at)}` : '还没有读到数据')),
        h('button', {
          type: 'button',
          onClick: load,
          disabled: loading,
          style: {
            fontSize: 12, padding: '4px 10px', borderRadius: 6, cursor: loading ? 'default' : 'pointer',
            border: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,0.3))',
            background: 'transparent', color: 'inherit', opacity: loading ? 0.6 : 1,
          },
        }, loading ? '读取中…' : '刷新')),

      state.status === 'error' ? h('div', {
        style: { fontSize: 12, padding: '8px 10px', borderRadius: 6, background: 'var(--dsw-alias-bg-secondary, rgba(200,60,60,0.08))' },
      }, `读取失败：${state.error}`) : null,

      ((data && data.notices) || []).map((n, i) => h('div', {
        key: `notice-${i}`, style: { fontSize: 12, padding: '6px 10px', borderRadius: 6, opacity: 0.85 },
      }, n)),

      !data && state.status !== 'error' ? empty('打开后正在读取本机 mind-data…') : null,

      now ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
        stat('活跃席位', now.totals.activeSeats),
        stat('已交卷待验收', now.totals.submitted, now.totals.submitted > 0 ? '等你点验收' : null),
        stat('派出去没回', now.totals.delegated, now.totals.staleDelegated > 0 ? `其中 ${now.totals.staleDelegated} 条超 24h` : null),
        stat('未结任务', now.totals.liveTasks)) : null,

      now ? block('席位在做什么',
        !now.seats.length
          ? empty('本机没有活跃席位')
          : h('ul', { style: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 6 } },
            now.seats.map((s) => h('li', {
              key: `${s.project}/${s.seatId}`,
              style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 },
            },
            h('span', null, `${s.project}/${s.seatId}`),
            h('span', { style: { opacity: 0.7 } }, `${s.post} · ${s.state}`))))) : null,

      now && now.submitted.length ? block('等你验收',
        h('ul', { style: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 4 } },
          now.submitted.map((t) => h('li', { key: t.id, style: { fontSize: 12 } },
            `${t.id} · ${t.title}`)))) : null,

      mem ? block('我记得什么',
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { fontSize: 12, opacity: 0.8 } },
            `可读 ${mem.totals.live} 条 · 总计 ${mem.totals.all} 条 · 证据边 ${mem.totals.edges} 条`),
          mem.scopes.length
            ? h('div', { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
              mem.scopes.map((s) => `${s.scope}(${s.n})`).join(' · '))
            : empty('还没有记忆'),
          mem.recent.length
            ? h('ul', { style: { margin: '4px 0 0', padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 3 } },
              mem.recent.slice(0, 8).map((r) => h('li', { key: r.id, style: { fontSize: 12, opacity: 0.85 } },
                `${r.kind} · ${r.title}`)))
            : null)) : null,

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
