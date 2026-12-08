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
    // 讨论页不自动跑 slash 命令：宿主每次 command/run/done 都写会话日志。
    // 打开/操作后做 after=seq 增量读取，用户显式刷新时做全量对账。
    let requestCounter = 0;
    const newClientId = () => globalThis.crypto?.randomUUID?.() ?? `mind-${Date.now()}-${++requestCounter}`;

    const DISCUSSION_STRINGS = {
      zh: {
        'discussion.tab': '讨论', 'discussion.project': '项目', 'discussion.readySeat': '就绪席位',
        'discussion.empty': '这个项目还没有讨论。', 'discussion.placeholder': '写一条项目讨论…',
        'discussion.send': '发送讨论', 'discussion.sending': '发送中…', 'discussion.reply': '请求只读回复',
        'discussion.replying': '正在请求只读回复…', 'discussion.loading': '读取讨论…',
        'discussion.noSession': '先打开一个根会话，再读取或发送讨论。',
        'discussion.noProject': '没有可显示的 Project。', 'discussion.noSeat': '本项目没有 ready 席位',
        'discussion.discussion': '讨论', 'discussion.dispatch': '派发', 'discussion.receipt': '回复',
        'discussion.refresh': '刷新并对账', 'discussion.entries': '条', 'discussion.readOnly': '项目已关闭；时间线只读。',
        'discussion.sent': '讨论已发送。', 'discussion.dispatched': '已派发；活动变化会自动对账，也可手动刷新。',
        'discussion.dispatchedMulti': '已派发到 {seats}；活动变化会自动对账，也可手动刷新。',
        'discussion.partialFailure': '{failed} 个席位派发失败',
        'discussion.alreadyDispatched': '{seats} 已派发过，未重复发送；可手动刷新查看。',
      },
      en: {
        'discussion.tab': 'Discuss', 'discussion.project': 'Project', 'discussion.readySeat': 'Ready seat',
        'discussion.empty': 'No project discussions yet.', 'discussion.placeholder': 'Write a project discussion…',
        'discussion.send': 'Send discussion', 'discussion.sending': 'Sending…', 'discussion.reply': 'Request read-only reply',
        'discussion.replying': 'Requesting a read-only reply…', 'discussion.loading': 'Loading discussions…',
        'discussion.noSession': 'Open a root session before reading or posting.',
        'discussion.noProject': 'No Project to display.', 'discussion.noSeat': 'No ready seat in this project',
        'discussion.discussion': 'Discussion', 'discussion.dispatch': 'Dispatch', 'discussion.receipt': 'Reply',
        'discussion.refresh': 'Refresh and reconcile', 'discussion.entries': 'entries',
        'discussion.readOnly': 'This project is closed; its timeline is read-only.',
        'discussion.sent': 'Discussion sent.', 'discussion.dispatched': 'Dispatched. Activity changes trigger reconciliation; manual refresh is also available.',
        'discussion.dispatchedMulti': 'Dispatched to {seats}. Activity changes trigger reconciliation; manual refresh is also available.',
        'discussion.partialFailure': '{failed} seat(s) failed to dispatch',
        'discussion.alreadyDispatched': 'Already dispatched to {seats}; nothing was re-sent. Refresh to review.',
      },
    };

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
    ['discussion', '讨论'],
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

  /** Project 讨论最小纵向切片：发送 / 多选 ready 席位派发回复 / after=seq 增量读取。 */
  /** 缺省翻译：查字典 + 替换 {name}；未收录的 key 原样返回，便于断言定位。 */
  function fallback(key, params) {
    const text = DISCUSSION_STRINGS.zh[key] ?? key;
    if (!params) return text;
    return String(text).replace(/\{(\w+)\}/g, (all, name) => (name in params ? String(params[name]) : all));
  }

  function DiscussionTab({ data, sessionId, runDiscussion, t }) {
    const projects = data?.now?.projects ?? [];
    const seats = data?.now?.seats ?? [];
    const [projectId, setProjectId] = React.useState(projects[0]?.projectId ?? '');
    // 多选席位：保存座位 id 数组；空数组表示一个都没选（此时不允许派发）。
    // 首帧就直接勾上本项目的第一个 ready 席位，避免“渲染出来却一个没勾”的中间态闪烁。
    const [seatIds, setSeatIds] = React.useState(() => {
      const firstProject = projects[0]?.projectId ?? '';
      const firstSeat = seats.find((s) => s.project === firstProject && s.state === 'ready');
      return firstSeat ? [firstSeat.seatId] : [];
    });
    const [entries, setEntries] = React.useState([]);
    const [draft, setDraft] = React.useState('');
    const [clientId, setClientId] = React.useState(newClientId);
    const [busy, setBusy] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const after = React.useRef(0);
    const generation = React.useRef(0);
    const inFlight = React.useRef(null);
    const currentContext = React.useRef({ projectId, sessionId });
    currentContext.current = { projectId, sessionId };
    const selectedProject = projects.find((p) => p.projectId === projectId);
    const canWrite = selectedProject?.state === 'active' && Boolean(sessionId);
    const activityKey = JSON.stringify([
      projectId, sessionId, selectedProject?.discussionSeq ?? 0, selectedProject?.discussionActivityAt ?? 0,
    ]);
    const observedActivity = React.useRef(null);
    const pendingActivity = React.useRef(null);
    const latestActivityKey = React.useRef(activityKey);
    const reconcileActivityRef = React.useRef(null);
    latestActivityKey.current = activityKey;
    reconcileActivityRef.current = () => {
      pendingActivity.current = activityKey;
      if (inFlight.current === null && projectId && sessionId) void load(true);
    };

    React.useEffect(() => {
      if (!projects.some((p) => p.projectId === projectId)) setProjectId(projects[0]?.projectId ?? '');
    }, [projects, projectId]);
    const readySeats = seats.filter((s) => s.project === projectId && s.state === 'ready');
    const readyIds = readySeats.map((s) => s.seatId);
    // 只保留仍在本项目 ready 列表里的选中项（席位变得不 ready 时不假装还选中）。
    const selectedSeatIds = seatIds.filter((id) => readyIds.includes(id));
    // 只在“换项目”时补一个默认勾选；用户主动全部取消后保持空，由按钮禁用拦住派发。
    const selectedProjectRef = React.useRef(projectId);
    React.useEffect(() => {
      if (selectedProjectRef.current === projectId) return;
      selectedProjectRef.current = projectId;
      setSeatIds(readyIds.length > 0 ? [readyIds[0]] : []);
    }, [projectId]);

    const accept = React.useCallback((entry) => {
      if (!entry || !Number.isSafeInteger(entry.seq)) return;
      // 写回执只插入/去重，不推进读取游标，也不许迟到响应跨项目落进当前视图。
      if (entry.projectId !== currentContext.current.projectId) return;
      setEntries((current) => [...current.filter((item) => item.seq !== entry.seq), entry]
        .sort((a, b) => a.seq - b.seq));
    }, []);

    const load = React.useCallback(async (reset = false) => {
      if (!projectId || !sessionId || typeof runDiscussion !== 'function') { setLoading(false); return; }
      // 单在途请求：手动/重复调用不淘汰慢响应；项目切换由 effect 显式换代。
      if (inFlight.current !== null) return;
      const ticket = ++generation.current;
      inFlight.current = ticket;
      const consumingActivity = reset ? pendingActivity.current : null;
      let currentAfter = reset ? 0 : after.current;
      let succeeded = false;
      if (reset) after.current = 0;
      setLoading(true);
      try {
        while (true) {
          let result;
          try {
            result = await runDiscussion(sessionId, { action: 'list', project_id: projectId, after: currentAfter });
          } catch (e) {
            result = { ok: false, reason: String(e?.message ?? e) };
          }
          if (generation.current !== ticket) return;
          if (!result?.ok) { setError(result?.reason ?? '讨论读取失败'); break; }
          setError(null);
          for (const entry of result.entries ?? []) accept(entry);
          const next = Number(result.nextAfter ?? currentAfter);
          if (Number.isSafeInteger(next) && next >= currentAfter) after.current = Math.max(after.current, next);
          if (!result.hasMore) { succeeded = true; break; }
          if (!Number.isSafeInteger(next) || next <= currentAfter) {
            setError('讨论分页游标没有前进，已停止以避免死循环'); break;
          }
          currentAfter = next;
        }
        // 只有成功的全量对账才消费当前失效信号；失败保留给手动刷新。
        if (succeeded && consumingActivity && consumingActivity === latestActivityKey.current) {
          observedActivity.current = consumingActivity;
          pendingActivity.current = null;
        }
      } finally {
        if (generation.current === ticket) {
          inFlight.current = null; setLoading(false);
          const trailing = pendingActivity.current;
          const needsTrailing = trailing && trailing !== observedActivity.current
            && (!reset || trailing !== consumingActivity);
          if (needsTrailing) queueMicrotask(() => reconcileActivityRef.current?.());
        }
      }
    }, [projectId, sessionId, runDiscussion, accept]);

    React.useEffect(() => {
      generation.current++;
      inFlight.current = null;
      after.current = 0;
      setEntries([]); setError(null); setNotice(null); setBusy(null);
      pendingActivity.current = activityKey;
      if (projectId && sessionId) load(true);
      else setLoading(false);
      // 换代必须同时作废旧请求并释放单在途闸门：旧请求的 finally 会因 generation 不匹配
      // 跳过清理，若这里不置空 inFlight.current，30 秒轮询重建 load 后就会永久卡住。
      return () => { generation.current++; inFlight.current = null; };
    }, [load]);

    // 复用看板既有 30 秒只读快照：只在 seq/任务活动实际变化时对账，绝不定时写命令日志。
    React.useEffect(() => {
      if (observedActivity.current === null) { observedActivity.current = activityKey; return; }
      if (observedActivity.current === activityKey) return;
      // 在途时只登记 trailing；由当前请求 finally 或成功的全量对账消费。
      reconcileActivityRef.current?.();
    }, [activityKey, load, projectId, sessionId]);

    async function send() {
      if (!draft.trim() || !canWrite || busy) return;
      const context = { projectId, sessionId };
      const body = draft;
      setBusy('post'); setError(null); setNotice(null);
      let result;
      try {
        result = await runDiscussion(sessionId, {
          action: 'post', project_id: projectId, body, client_id: clientId,
        });
      } catch (e) { result = { ok: false, reason: String(e?.message ?? e) }; }
      if (currentContext.current.projectId !== context.projectId || currentContext.current.sessionId !== context.sessionId) return;
      setBusy(null);
      if (!result?.ok) { setError(result?.reason ?? '发送失败'); return; }
      accept(result.entry);
      setDraft('');
      setClientId(newClientId());
      setNotice(t('discussion.sent'));
      await load(false);
    }

    async function requestReply(seq) {
      const targets = selectedSeatIds;
      if (targets.length === 0 || busy || !canWrite) return;
      const context = { projectId, sessionId };
      setBusy(`reply:${seq}`); setError(null); setNotice(null);
      let result;
      try {
        // 多选与单选统一走 seat_ids，绝不与 seat_id 同时出现（服务端两者互斥）。
        result = await runDiscussion(sessionId, {
          action: 'reply', project_id: projectId, seq, seat_ids: [...targets],
        });
      } catch (e) { result = { ok: false, reason: String(e?.message ?? e) }; }
      if (currentContext.current.projectId !== context.projectId || currentContext.current.sessionId !== context.sessionId) return;
      setBusy(null);
      // replyMany 逐席位给出结果：成功的 dispatch 照常进时间线，失败的席位必须在 error 里点名。
      const results = Array.isArray(result?.results) ? result.results : null;
      // 同一条讨论对同一席位的重复请求：服务端 returned existing=true / dispatched=false，
      // 既不是新派发也不算失败，单独提示，避免被误判成派发失败。
      // 两个派生集合都声明在 results 外，因为下面“幂等提示”判断要用 existing。
      const failed = results ? results.filter((row) => !row?.ok) : [];
      const existing = results ? results.filter((row) => row?.ok && row.existing && !row.dispatched) : [];
      if (results) {
        for (const row of results) { if (row?.ok && row.dispatchSeq) accept({ ...row, kind: 'dispatch', seq: row.dispatchSeq, projectId }); }
        if (failed.length > 0) {
          setError(t('discussion.partialFailure', {
            failed: failed.map((row) => `${row.seatId}（${row.reason ?? '未知原因'}）`).join('、'),
          }));
          return;
        }
      } else if (!result?.ok) {
        setError(result?.reason ?? '派发失败');
        return;
      }
      if (existing.length === results.length) {
        setNotice(t('discussion.alreadyDispatched', { seats: existing.map((row) => row.seatId).join('、') }));
        await load(false);
        return;
      }
      setNotice(t('discussion.dispatchedMulti', { seats: targets.join(', ') }));
      await load(false);
    }

    const kindLabel = (entry) => `${t(`discussion.${entry.kind}`)}${entry.seatId ? ` · ${entry.seatId}` : ''}${entry.intentState ? ` · ${entry.intentState}` : ''}`;
    const statusText = busy ? (busy === 'post' ? t('discussion.sending') : t('discussion.replying')) : notice;
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
        h('label', { style: { fontSize: 12 } }, t('discussion.project'), ' ',
          h('select', {
            'aria-label': t('discussion.project'), 'data-mind-discussion-project': true,
            value: projectId, onChange: (e) => setProjectId(e.target.value), disabled: Boolean(busy),
            style: { color: 'inherit', background: 'var(--dsw-alias-bg-secondary)', border: '1px solid var(--dsw-alias-border-primary)', borderRadius: 6, padding: 4 },
          }, projects.map((p) => h('option', { key: p.projectId, value: p.projectId }, `${p.projectId} · ${p.state}`)))),
        h('div', {
          'aria-label': t('discussion.readySeat'), 'data-mind-discussion-seats': true,
          role: 'group', style: { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', fontSize: 12 },
        },
        h('span', null, t('discussion.readySeat')),
        readySeats.length === 0 ? h('span', null, t('discussion.noSeat')) : readySeats.map((s) => {
          const checked = selectedSeatIds.includes(s.seatId);
          return h('label', {
            key: s.seatId, 'data-mind-discussion-seat-label': true,
            style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
          },
          h('input', {
            type: 'checkbox', 'data-mind-discussion-seat': s.seatId, 'data-seat-id': s.seatId,
            checked, disabled: !canWrite || Boolean(busy),
            onChange: () => setSeatIds((current) => (current.includes(s.seatId)
              ? current.filter((id) => id !== s.seatId)
              : [...current, s.seatId])),
          }), s.seatId);
        })),
        h('button', {
          type: 'button', onClick: () => load(true), disabled: loading || !projectId || !sessionId || Boolean(busy),
          style: { color: 'inherit', background: 'var(--dsw-alias-bg-secondary)', border: '1px solid var(--dsw-alias-border-primary)', borderRadius: 6, padding: '4px 8px' },
        }, loading ? t('discussion.loading') : t('discussion.refresh'))),
      !sessionId ? h('p', { role: 'note', style: { fontSize: 12 } }, t('discussion.noSession')) : null,
      selectedProject && selectedProject.state !== 'active' ? h('p', { role: 'note', style: { fontSize: 12 } }, t('discussion.readOnly')) : null,
      statusText ? h('div', { role: 'status', 'aria-live': 'polite', style: { fontSize: 12 } }, statusText) : null,
      error ? h('div', { role: 'alert', style: { fontSize: 12, whiteSpace: 'pre-wrap' } }, error) : null,
      entries.length === 0 ? empty(loading ? t('discussion.loading') : !sessionId ? t('discussion.noSession') : !projectId ? t('discussion.noProject') : t('discussion.empty')) : h('ol', {
        'data-mind-discussion-timeline': true,
        style: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 8 },
      }, entries.map((entry) => h('li', {
        key: `${projectId}:${entry.seq}`, 'data-mind-discussion-entry': entry.kind, 'data-seq': entry.seq,
        style: { padding: '8px 10px', borderRadius: 8, background: 'var(--dsw-alias-bg-secondary)' },
      },
      h('div', { style: { fontSize: 11, opacity: 0.65, marginBottom: 4 } }, `#${entry.seq} · ${kindLabel(entry)} · ${ago(entry.createdAt)}`),
      h('div', { style: { fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, entry.body),
      entry.intentLastError ? h('div', { style: { fontSize: 11, marginTop: 4 } }, entry.intentLastError) : null,
      entry.kind === 'discussion' ? h('button', {
        type: 'button', 'data-mind-discussion-reply': entry.seq,
        disabled: selectedSeatIds.length === 0 || !canWrite || Boolean(busy), onClick: () => requestReply(entry.seq),
        style: { marginTop: 7, fontSize: 12, color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-primary)', borderRadius: 6, padding: '4px 8px' },
      }, `${t('discussion.reply')}${selectedSeatIds.length ? ` · ${selectedSeatIds.join(', ')}` : ''}`) : null))),
      h('textarea', {
        'aria-label': t('discussion.placeholder'), 'data-mind-discussion-input': true,
        value: draft, onChange: (e) => { setDraft(e.target.value); setClientId(newClientId()); }, placeholder: t('discussion.placeholder'),
        disabled: !canWrite || Boolean(busy), rows: 3,
        style: { resize: 'vertical', color: 'inherit', background: 'var(--dsw-alias-bg-secondary)', border: '1px solid var(--dsw-alias-border-primary)', borderRadius: 8, padding: 10, font: 'inherit' },
      }),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('button', {
          type: 'button', 'data-mind-discussion-send': true, onClick: send,
          disabled: !draft.trim() || !canWrite || Boolean(busy),
          style: { color: 'inherit', background: 'var(--dsw-alias-bg-secondary)', border: '1px solid var(--dsw-alias-border-primary)', borderRadius: 6, padding: '5px 10px' },
        }, busy === 'post' ? t('discussion.sending') : t('discussion.send')),
        h('span', { style: { fontSize: 11, opacity: 0.65 } }, `after=${after.current} · ${entries.length} ${t('discussion.entries')}`)));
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
    h('nav', { 'aria-label': '心智看板', style: { display: 'flex', gap: 4, borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,0.2))' } },
      TABS.map(([key, label]) => {
        const on = tab === key;
        const n = countOf(key);
        return h('button', {
          key,
          type: 'button',
          'aria-current': on ? 'page' : undefined,
          onClick: () => setTab(key),
          style: {
            fontSize: 12, padding: '6px 10px', cursor: 'pointer', background: 'transparent',
            color: 'inherit', border: 'none', borderBottom: `2px solid ${on ? 'currentColor' : 'transparent'}`,
            opacity: on ? 1 : 0.6, fontWeight: on ? 600 : 400,
          },
        }, key === 'discussion' ? translate('discussion.tab') : label, typeof n === 'number' ? h('span', { style: { opacity: 0.6, marginLeft: 4 } }, String(n)) : null);
      })),

    tab === 'now' ? h(NowTab, { data })
      : tab === 'discussion' ? h(DiscussionTab, {
        data, sessionId, runDiscussion: props.runDiscussion, t: translate,
      })
        : tab === 'memory' ? h(MemoryTab, { data })
          : h(PeopleTab, { data }),

    h('div', { style: { fontSize: 11, opacity: 0.45, marginTop: 'auto', paddingTop: 10 } },
      '看板读取本机 mind-data；讨论经认证 Host 命令写入，回复由 intent submit 自动投影。'));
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
      inject: ['slots', 'remote', 'remote.commands', 'locale'],
      apply(ctx) {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined;
        if (typeof locale?.register === 'function') {
          ctx.effect(() => locale.register('mind', DISCUSSION_STRINGS), 'mind: locale');
        }
        const runDiscussion = async (sessionId, input) => {
          const remote = typeof ctx.get === 'function' ? ctx.get('remote') : undefined;
          if (!sessionId || typeof remote?.commands?.execute !== 'function') {
            return { ok: false, reason: '当前没有可执行 Host 命令的根会话' };
          }
          let response;
          try {
            response = await remote.commands.execute(sessionId, `/mind-discussion ${JSON.stringify(input)}`, []);
          } catch (e) {
            return { ok: false, reason: String(e?.message ?? e) };
          }
          if (!response?.ok) return { ok: false, reason: response?.error?.message ?? 'Host 命令调用失败' };
          const result = response.value?.result;
          if (!result) return { ok: false, reason: 'Host 没有执行 mind-discussion 命令' };
          try {
            return JSON.parse(result.text ?? '{}');
          } catch {
            return { ok: false, reason: result.kind === 'error' ? String(result.text) : 'Host 讨论回执不是 JSON' };
          }
        };
        ctx.slots.inject('sidebar.panellist', () => {
          const disposers = [
            ctx.slots.register({ name: 'sidebar.panellist', id: KEY, order: 60, label: () => '心智看板' }, BoardIcon),
            ctx.slots.register({
              name: 'main', key: KEY, locale: 'mind', inject: () => ({ runDiscussion }),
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
