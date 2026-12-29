/**
 * 宿主群聊子代理桥接（适配层）：封装公开 subagents 服务、会话轮次事件、
 * Agent 句柄级工具 guard 安装与 settled 回执的精确撤回。
 *
 * getService / on / installGuard / childBusy 全部经参数注入，宿主服务每次现场软取不缓存；
 * 观察事件不向宿主抛异常。执行会话若缺少隔离守卫，在 agent/created 准入阶段拒绝创建。
 * inbox 撤回只用 remove(messageId) 精确删除，绝不清空整队。
 */
import { randomUUID } from 'node:crypto';

const nonEmpty = (value) => value !== undefined && value !== null && value !== '';
const passiveContext = new Set(['runtime-context', 'ptc-mode', 'time-context', 'skill-catalog', 'agent-instructions']);

function inboxIsEmpty(agent) {
  try {
    const { nextStep, nextTurn } = agent.inbox;
    return Array.isArray(nextStep) && !nextStep.length && Array.isArray(nextTurn) && !nextTurn.length;
  } catch { return false; }
}

// 仅授予工单所需的工具。宿主自己的目录、审批、命令策略仍然生效。
const workTools = new Set([
  'read', 'read_image', 'glob', 'grep', 'edit', 'write', 'str_replace_editor', 'apply_patch',
  'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'run_code', 'load_workspace_dependencies',
  'web_fetch', 'web_search', 'document_convert', 'document_recalculate', 'document_render',
  'skill', 'recall', 'remember', 'correct', 'forget', 'promote',
]);
function workGuard(execution, work) {
  if (!work) return;
  if (work.writable === false) return '项目群工单已交卷或已更换执行会话，请停止操作。';
  const { name, arguments: args } = execution ?? {};
  if (workTools.has(name)) return;
  if (args?.id === work.id && ((name === 'org' && args?.action === 'bind')
      || (name === 'intent' && ['checkpoint','submit','show','block','unblock'].includes(args?.action)))) return;
  return '项目群工单只允许本单操作，通过 intent submit 交付，请勿联系其他会话或另行派发。';
}

function toAgentOptions(model) {
  if (!model || typeof model !== 'object') return undefined;
  const options = {};
  if (nonEmpty(model.provider)) options.provider = model.provider;
  if (nonEmpty(model.model)) options.model = model.model;
  const effort = model.reasoningEffort ?? model.reasoning_effort;
  if (nonEmpty(effort)) options.reasoningEffort = effort;
  return Object.keys(options).length > 0 ? options : undefined;
}

function textFromBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : String(block.text ?? '')))
    .join('');
}

function errorDiagnostic(err) {
  try {
    return String(err?.message ?? err).slice(0, 200);
  } catch {
    return '未知错误';
  }
}

export function createGroupBridge({ getService, on, installGuard, childBusy, listAgents, hasSkills, dispatchGroupTool } = {}) {
  const subagents = () => (typeof getService === 'function' ? getService('subagents') : undefined);

  function rootAgent(parentSessionId) {
    try {
      const agents = getService?.('agents');
      if (!agents || typeof agents.get !== 'function') return null;
      const agent = agents.get(parentSessionId);
      const header = agent?.session?.header;
      if (!agent || !header || header.origin === 'subagent') return null;
      return agent;
    } catch {
      return null;
    }
  }

  async function startWork(input) {
    const { parentSessionId, childId, payload, exec, admit } = input;
    const parent = rootAgent(parentSessionId);
    if (!parent || parent !== exec?.agent || exec.signal?.aborted) throw new Error('执行窗口不可用');
    return dispatchGroupTool(input, (options, signal) => {
      if (parent !== rootAgent(parentSessionId) || signal.aborted) throw new Error('执行窗口已变化');
      admit();
      return startSession({ parentSessionId, childId, label: '项目群执行', text: payload.prompt, options, signal });
    });
  }

  async function startSession({ parentSessionId, childId, label, text, model, options, signal } = {}) {
    const parent = rootAgent(parentSessionId);
    if (!parent) {
      throw new Error(`父会话 ${String(parentSessionId)} 不存在、缺少会话头或不是根会话，无法启动子代理`);
    }
    const svc = subagents();
    if (typeof svc?.startActivation !== 'function') {
      throw new Error('宿主无 subagents.startActivation 服务，无法启动子代理');
    }
    // 首包入队前必须先定下 childId，后续续聊/中断才能引用同一个会话。
    const resolvedChildId = childId || randomUUID();
    const agentOptions = toAgentOptions(model);
    const act = await svc.startActivation({
      provider: 'spawn',
      childId: resolvedChildId,
      label,
      parent,
      prompt: [{ type: 'text', text: String(text) }],
      delivery: 'caller',
      signal: signal ?? new AbortController().signal,
      ...(options ?? (agentOptions ? { agentOptions } : {})),
    });
    const normalizeOk = (res) => ({
      text: textFromBlocks(res?.output),
      stopReason: res?.stopReason,
      diagnostic: res?.diagnostic,
    });
    const normalizeErr = (err) => ({
      text: '',
      stopReason: 'error',
      diagnostic: errorDiagnostic(err),
    });
    const result = Promise.resolve(act?.result)
      .then(normalizeOk, normalizeErr)
      .catch(normalizeErr);
    return { childId: act?.childId ?? resolvedChildId, result };
  }

  async function continueSession({ childId, text, requestId, signal } = {}) {
    const svc = subagents();
    if (typeof svc?.prompt !== 'function') {
      throw new Error('宿主 subagents 服务缺少 prompt 方法，无法续聊子会话');
    }
    const res = await svc.prompt(
      {
        childSessionId: childId,
        delivery: 'queue',
        content: [{ type: 'text', text: String(text) }],
        requestId: requestId || randomUUID(),
      },
      signal ?? new AbortController().signal,
    );
    return { messageId: res?.messageId ?? (typeof res === 'string' ? res : null) };
  }

  async function selectModel(childId, model) {
    return subagents().selectModel(childId, model, { kind: 'user' }, new AbortController().signal);
  }

  function interrupt(childId, ancestor) {
    return subagents().interrupt(childId, ancestor ? { kind: 'ancestor', agent: ancestor } : { kind: 'user' });
  }

  function isBusy(childId) {
    return childBusy?.(childId);
  }

  function subscribe({
    isManagedSession,
    isWorkSession,
    shouldSuppressSettled,
    getGuardPolicy,
    onTurnStart,
    onTurnEnd,
    onGuardError,
  } = {}) {
    let disposed = false;
    const disposers = [];
    const guardDisposers = new Map();
    let turnTexts = new Map();
    let sessionModels = new Map();
    let lastEndSeq = new Map();
    const withdrawnWakes = new WeakMap();

    const reportGuardError = (sid, err) => {
      try {
        onGuardError?.(sid, err);
      } catch { /* 错误回调自身的异常也不外抛给宿主事件总线 */ }
    };

    // guard 挂在单个 Agent 句柄的 ctx 上，冷恢复同一 sessionId 会换新句柄，故按对象实例去重。
    const ensureGuard = (agent, sid, payload, fromInbox) => {
      try {
        if (!agent || !sid || guardDisposers.has(agent)) return;
        const working = isWorkSession?.(sid);
        if (!working && !isManagedSession?.(sid)) return;
        const policy = working ? execution => workGuard(execution, isWorkSession(sid)) : getGuardPolicy?.(sid, agent);
        if (typeof policy !== 'function') return;
        guardDisposers.set(agent, null);
        let guardDisposer;
        try {
          guardDisposer = installGuard(agent, policy);
        } catch (err) {
          guardDisposers.delete(agent);
          if (fromInbox && payload?.message?.id && typeof agent.inbox?.remove === 'function') {
            try { agent.inbox.remove(payload.message.id); } catch { /* 撤回失败仍须上报 guard 错误 */ }
          }
          throw err;
        }
        if (typeof guardDisposer === 'function') guardDisposers.set(agent, guardDisposer);
      } catch (err) {
        reportGuardError(sid, err);
        if (!fromInbox && isWorkSession?.(sid)) throw err;
      }
    };

    // 宿主 send 在插入事件后仍会同步打开 turn，随后才异步组装首步。
    // 只认本次调用栈里的 turn/start。未唤醒的普通插入不能影响以后的轮次。
    const trackWake = (agent) => {
      const session = agent.session;
      if (agent.status !== 'idle' || !session?.header || session.header.origin === 'subagent' || !inboxIsEmpty(agent)) return;
      const wake = { agent, turn: null };
      withdrawnWakes.set(session, wake);
      queueMicrotask(() => {
        if (wake.turn === null && withdrawnWakes.get(session) === wake) withdrawnWakes.delete(session);
      });
    };

    const handlePreStep = async ({ agent, turn, step, messages, signal }, next) => {
      const wake = !disposed && withdrawnWakes.get(agent?.session);
      if (!wake || wake.agent !== agent) return next();
      withdrawnWakes.delete(agent.session);
      if (wake.turn === null || wake.turn !== turn || step !== 1 || messages?.length !== 0) return next();
      // 让宿主及其它插件先完成检查。若有新输入、拒绝或未知来源，原样保留决定。
      const decision = await next();
      if (disposed || signal?.aborted || decision?.kind !== 'enter' || decision.startsRequestSeries
          || !Array.isArray(decision.messages) || !decision.messages.length
          || !decision.messages.every(m => passiveContext.has(m?.source?.kind)) || !inboxIsEmpty(agent)) return decision;
      // 宿主为没有消息的首步正常结束 turn，不进入模型。
      return { ...decision, messages: [] };
    };

    const handleSessionEvent = (session, event) => {
      if (disposed) return;
      try {
        if (event?.type === 'turn/start') {
          const wake = withdrawnWakes.get(session);
          if (wake?.turn === null && Number.isSafeInteger(event.data?.turn)) wake.turn = event.data.turn;
        } else if (event?.type === 'turn/end') {
          withdrawnWakes.delete(session);
        }
        const sid = session?.header?.id ?? session?.id;
        if (!sid || !isManagedSession?.(sid)) return;
        const type = event?.type;
        if (type === 'turn/start') {
          // 被中断/报错的轮次可能没有 assistant 正文，不能带出上一轮缓存文本。
          turnTexts.set(sid, '');
          onTurnStart?.(sid);
          return;
        }
        if (type === 'model/selection') {
          const d = event?.data ?? {};
          if (d.provider && d.model) {
            sessionModels.set(sid, {
              provider: String(d.provider), model: String(d.model),
              ...(d.reasoningEffort ? { reasoningEffort: String(d.reasoningEffort) } : {}),
            });
          }
          return;
        }
        if (type === 'assistant/message') {
          const text = textFromBlocks(event?.data?.message?.content);
          if (text) turnTexts.set(sid, text);
          return;
        }
        if (type === 'turn/end') {
          const eventSeq = typeof event.seq === 'number' ? event.seq : null;
          const lastSeq = lastEndSeq.get(sid);
          if (eventSeq !== null && lastSeq !== undefined && eventSeq <= lastSeq) return;
          if (eventSeq !== null) lastEndSeq.set(sid, eventSeq);
          const text = turnTexts.get(sid) ?? '';
          turnTexts.delete(sid);
          const reason = event.data?.reason;
          onTurnEnd?.({
            sessionId: sid,
            text,
            reasonKind: reason?.kind,
            eventSeq,
            errorCode: reason?.error?.code,
            httpStatus: reason?.error?.status,
            ...(sessionModels.get(sid) ? { model: sessionModels.get(sid) } : {}),
          });
        }
      } catch { /* 观察类事件异常忽略，不打断宿主事件分发 */ }
    };

    const handleAgentCreated = (payload) => {
      if (disposed) return;
      let agent, sid;
      try {
        agent = payload?.agent;
        sid = agent?.session?.id ?? agent?.id;
      } catch { return; }
      ensureGuard(agent, sid, payload, false);
    };

    const handleInboxInserted = (payload) => {
      if (disposed) return;
      try {
        const agent = payload?.agent;
        const sid = agent?.session?.id ?? agent?.id;
        ensureGuard(agent, sid, payload, true);
      } catch { /* 单次事件读取异常忽略 */ }
      try {
        const agent = payload?.agent;
        const message = payload?.message;
        const source = message?.source;
        if (!message?.id || !source?.senderSessionId || !['agent-message', 'subagent-settled'].includes(source.kind)) return;
        if (!isWorkSession?.(source.senderSessionId)) {
          if (!isManagedSession?.(source.senderSessionId)) return;
          if (source.kind === 'subagent-settled' && shouldSuppressSettled?.(source, agent) !== true) return;
        }
        // 只按消息 id 精确撤回；remove 不可用时跳过，绝不清空队列误删其它排队消息。
        if (typeof agent?.inbox?.remove === 'function' && agent.inbox.remove(message.id) === true) trackWake(agent);
      } catch { /* 撤回失败不外抛给宿主事件总线 */ }
    };

    const releaseGuard = ({ agent } = {}) => {
      const release = guardDisposers.get(agent);
      guardDisposers.delete(agent);
      try { release?.(); } catch (err) { reportGuardError(agent?.session?.id, err); }
    };
    const disposeAll = () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers.splice(0)) {
        try { dispose(); } catch { /* 单条清理失败不影响其余清理 */ }
      }
      for (const agent of guardDisposers.keys()) releaseGuard({ agent });
      turnTexts = new Map();
      sessionModels = new Map();
      lastEndSeq = new Map();
    };

    try {
      for (const [event, handler, options] of [
        ['session/event', handleSessionEvent],
        ['agent/inbox/inserted', handleInboxInserted],
        ['agent/created', handleAgentCreated],
        ['agent/disposed', releaseGuard],
        ['agent/pre-step', handlePreStep, { prepend: true }],
      ]) {
        const dispose = on(event, handler, options);
        if (typeof dispose === 'function') disposers.push(dispose);
      }
      // 热重载不会重发 agent/created。
      if (isWorkSession) {
        for (const agent of listAgents?.() ?? []) handleAgentCreated({ agent });
      }
    } catch (err) {
      disposeAll();
      throw err;
    }
    return disposeAll;
  }

  function rootAgentsList() {
    try {
      const list = typeof listAgents === 'function' ? listAgents() : getService?.('agents')?.list?.();
      return (Array.isArray(list) ? list : []).filter((a) => a?.session?.header && a.session.header.origin !== 'subagent');
    } catch {
      return [];
    }
  }

  function pickIdleRootAgent() {
    const roots = rootAgentsList();
    return roots.find((a) => a.status === 'idle') ?? roots[0] ?? null;
  }

  function resolveRootSessionId(preferredId) {
    if (preferredId) return rootAgent(preferredId) ? String(preferredId) : null;
    const idle = pickIdleRootAgent();
    return idle?.session?.id ? String(idle.session.id) : null;
  }

  function hasSkillsNow() {
    try {
      return typeof hasSkills === 'function' ? Boolean(hasSkills()) : Boolean(getService?.('skills'));
    } catch {
      return false;
    }
  }

  function defaultModel() {
    try { return getService?.('subagentModelSelection')?.defaultRoute?.() ?? null; } catch { return null; }
  }

  return {
    rootAgent, startSession, startWork, continueSession, selectModel, interrupt, isBusy, subscribe,
    pickIdleRootAgent, resolveRootSessionId, hasSkills: hasSkillsNow, defaultModel,
  };
}

/** 从 mind 的 host 适配层组装群聊桥接（所有 host 调用点收在 src/host 内，组合根只调一行）。 */
export function createGroupBridgeFromHost(host) {
  return createGroupBridge({
    getService: (name) => host.getService(name),
    on: (ev, fn, options) => host.on(ev, fn, options),
    installGuard: (agent, policy) => host.installAgentGuard(agent, policy),
    childBusy: (sid) => host.childBusy(sid),
    listAgents: () => host.listAgents(),
    hasSkills: () => host.hasSkills(),
    dispatchGroupTool: host.dispatchGroupTool,
  });
}
