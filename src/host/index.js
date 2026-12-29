/**
 * 宿主适配器核心（P2a）：收口「注册与日志」两类宿主接触点。
 *
 * 业务只看到本工厂返回的最小能力对象，`ctx` 留在闭包里：
 * - 可选服务（systemPrompt / skills）统一走 Cordis 公开软取口 `ctx.get(name)`，每次现场软取、不缓存；
 *   `tools` 是硬依赖，直接调用 `ctx.tools.register`；
 * - 服务缺失或软取抛错时返回明确的失败/降级结果，不假装注册成功；
 * - 日志失败不影响插件行为。
 *
 * P2b1 追加三个能力方法（invokeSubagent / isSessionLive / listAgents）；P2b2a 追加
 * registerCommands / effect，把 Host 命令注册与生命周期清理也收回适配层。
 *
 * P3 边界收口：再追加一组宿主接触面，业务层只拿最小能力端口——
 * - getService：单一软取端口（env.get），每次现场读取，缺失/抛错归一 undefined；
 * - on / inject：事件订阅与服务注入回调，原样委托并保留 ctx 作为 this；
 * - registerRoutes：现场软取 webServer、按序挂路由、合并 disposer 并归属 ctx.effect；
 * - installAgentGuard / agentEffect / pendingInboxMessages / withdrawInboxMessage：
 *   Agent 级 guard、Agent 生命周期清理与 inbox 读取/撤回的唯一实现处。
 * raw ctx 与原始 get 只在本闭包内，不通过返回值或新模块泄漏给业务层。
 */

import { invokeSubagent as delegateSubagent, subagentContextProblem } from './delegate.js';
import { callerIsRoot } from './caller.js';
import { dispatchGroupTool } from './group-dispatch.js';

const NO_SKILLS_SERVICE = '宿主无 skills 服务';
const NO_SYSTEM_PROMPT_SERVICE = '宿主无 systemPrompt 服务';
const NO_COMMANDS_SERVICE = '宿主无 commands 服务';
const NO_EFFECT_LIFECYCLE = '宿主无 effect 生命周期';
const DEFAULT_SKILL_SOURCE = 'runtime';

/**
 * @param {any} ctx - Cordis Context（只在本闭包内使用，不通过返回值泄漏）
 * @returns {{
 *   registerTools: (tools: any[], opts?: {rootOnly?:string[]}) => {registered:number, names:string[]},
 *   registerPromptSections: (sections: any[]) => {registered:number, reason?:string},
 *   registerSkills: (skillsDefs: Record<string, any>, source?: string) => {registered:number, reason?:string},
 *   registerCommands: (commands: {label:string, definition:any}[]) => {registered:number, failed?:string[], reason?:string},
 *   effect: (fn: () => any, label?: string) => any,
 *   getService: (name: string) => any,
 *   dispatchGroupTool: (input: object, launch: Function) => Promise<any>,
 *   on: (event: string, handler: (...args:any[])=>any, options?: {prepend?:boolean}) => any,
 *   inject: (names: string[], callback: ()=>any) => any,
 *   registerRoutes: (routes: any[], label?: string) => {registered:boolean, reason?:string},
 *   installAgentGuard: (agent: any, policy: (execution:any)=>any) => any,
 *   agentEffect: (agent: any, fn: ()=>any, label?: string) => any,
 *   pendingInboxMessages: (agent: any) => any[],
 *   withdrawInboxMessage: (agent: any, messageId: any) => boolean,
 *   hasSkills: () => boolean,
 *   invokeSubagent: (payload: any, options?: any) => Promise<{ok:boolean, value?:any, error?:string}>,
 *   isSessionLive: (sessionId: string) => boolean|undefined,
 *   childBusy: (sessionId: string) => boolean|undefined,
 *   listAgents: () => any[],
 *   log: {info:(msg:string)=>void, warn:(msg:string)=>void},
 * }}
 */
export function createHostAdapter(ctx) {
  /**
   * 现场探测宿主服务并保留失败原因：路由挂载要区分「get 抛错」与「服务缺失」。
   * 每次调用重新读取 ctx.get（晚到/替换的服务立即可见），保留 ctx 作为 this；
   * 不把 getter 或结果缓存到闭包外。
   */
  const probeService = (name) => {
    try {
      const getter = ctx?.get;
      return { ok: true, value: typeof getter === 'function' ? ctx.get(name) : undefined };
    } catch (error) {
      return { ok: false, error };
    }
  };

  /** 单一软取端口：没有 ctx.get、它抛错或服务不在都归一 undefined；每次现场读取，不缓存。 */
  const getService = (name) => {
    const probe = probeService(name);
    return probe.ok ? probe.value : undefined;
  };

  /** 既有能力方法沿用的内部软取名；与 getService 是同一份实现。 */
  const softGet = getService;

  /** 日志失败不得影响调用方；按原方法名转发并保留 logger 作为 this。 */
  const writeLog = (level, msg) => {
    try {
      const logger = ctx?.logger;
      if (logger && typeof logger[level] === 'function') logger[level](msg);
    } catch { /* 日志失败不影响插件行为 */ }
  };

  const log = {
    info: (msg) => writeLog('info', msg),
    warn: (msg) => writeLog('warn', msg),
  };

  /** 异常文案归一化：getter/toString 再抛也不让日志或失败记录变成异常。 */
  const errorDetail = (error) => {
    try {
      const raw = error?.message ?? error;
      return typeof raw === 'string' ? raw : String(raw);
    } catch {
      return '未知错误';
    }
  };

  /** 派活异常归一化文案：即使异常对象的 message/toString 再抛，也不把失败变成 reject。 */
  const dispatchFailure = (error) => {
    let detail = '未知错误';
    try {
      const raw = error?.message ?? error;
      detail = typeof raw === 'string' ? raw : String(raw);
    } catch { /* 保留占位说明 */ }
    return { ok: false, error: `派发失败：${detail}` };
  };

  return {
    /**
     * 全局目录保留所有工具。支持按会话查询时，省去子代理不可用的定义。
     * 这里只管展示，执行入口仍独立鉴权。旧宿主沿用逐个注册。
     * 宿主必有 tools 服务：缺失时显式抛错，不静默吞掉整批工具。
     * @param {any[]} tools
     * @param {{rootOnly?:string[]}} [opts]
     * @returns {{registered:number, names:string[]}}
     */
    registerTools(tools, { rootOnly = [] } = {}) {
      if (typeof ctx?.tools?.register !== 'function') {
        throw new Error('宿主无 tools.register 服务');
      }
      const names = [];
      for (const tool of tools ?? []) {
        if (rootOnly.includes(tool.name) && typeof ctx.tools.include === 'function') {
          const visible = (agent) => agent === undefined || callerIsRoot({ agent });
          ctx.tools.include({
            get: (name, agent) => name === tool.name && visible(agent) ? tool : undefined,
            getAll: (agent) => visible(agent) ? [tool] : [],
          });
        } else {
          ctx.tools.register(tool);
        }
        names.push(tool?.name);
      }
      return { registered: names.length, names };
    },

    /**
     * 现场软取 systemPrompt 并原样传入每段定义（含调用方给的 interpolate:false）。
     * 无服务或无 section 时保持原先「静默跳过」的语义，返回原因。
     * @param {any[]} sections
     * @returns {{registered:number, reason?:string}}
     */
    registerPromptSections(sections) {
      const systemPrompt = softGet('systemPrompt');
      if (typeof systemPrompt?.section !== 'function') {
        return { registered: 0, reason: NO_SYSTEM_PROMPT_SERVICE };
      }
      let registered = 0;
      for (const def of sections ?? []) {
        systemPrompt.section(def);
        registered += 1;
      }
      return { registered };
    },

    /**
     * 把自产技能登记进宿主 `skills` 服务（first-wins 由宿主负责，disposer 由宿主
     * 的 Cordis 作用域回收，返回的 disposer 按既有行为忽略）。
     * `source` 必须是宿主可校验的非空字符串（缺了会「列得出来、点开炸」）；
     * 传空串/null/非字符串等一律回退 `'runtime'`，保证下发给宿主的 source 始终非空。
     * 单张失败只 warn，不中断其余卡片。
     * @param {Record<string, any>|any[]} skillsDefs 以技能名为 key 的定义表（或带 name 的定义数组）
     * @param {string} [source] 仅非空字符串生效，否则回退 `'runtime'`
     * @returns {{registered:number, reason?:string}}
     */
    registerSkills(skillsDefs, source = DEFAULT_SKILL_SOURCE) {
      const skills = softGet('skills');
      if (typeof skills?.register !== 'function') {
        return { registered: 0, reason: NO_SKILLS_SERVICE };
      }
      const resolvedSource = typeof source === 'string' && source.trim().length > 0
        ? source
        : DEFAULT_SKILL_SOURCE;
      let registered = 0;
      for (const [key, def] of Object.entries(skillsDefs ?? {})) {
        const name = def?.name ?? key;
        try {
          skills.register({
            name,
            description: def?.description,
            whenToUse: def?.whenToUse,
            content: def?.content,
            source: resolvedSource,
          });
          registered += 1;
        } catch (e) {
          log.warn(`[mind] 技能注册失败 ${name}：${e?.message ?? e}`);
        }
      }
      return { registered };
    },

    /**
     * 逐个把 Host 命令登记到 `commands` 服务：每次现场软取、不缓存；
     * 入参每个元素是 `{ label, definition }` —— `definition` 原样交给 `registry.register(def)`，
     * `label` 既作 `ctx.effect` 的生命周期标签（如 `mind-discussion-command`），也作失败日志里的
     * `<name>`（缺省回退 `definition.name`）。
     *
     * 每条命令都经 `ctx.effect(() => registry.register(definition), label)` 归属 Cordis 生命周期；
     * `ctx.effect` 缺失时不无主注册，逐条 warn 并计入 `failed`。单条同步失败（含 `registry.register`
     * 或 `ctx.effect` 自身同步抛错）只 warn 并继续后续条目，失败不计入 `registered`。
     * 正常路径不接管 `ctx.effect` 之后 disposer 的异常；卸载时由 Cordis 调用的清理错误不被这里吞掉。
     * 无 commands 服务或 `register` 不可调用时返回 `{ registered: 0, reason: '宿主无 commands 服务' }`。
     * @param {{label:string, definition:any}[]} commands
     * @returns {{registered:number, failed?:string[], reason?:string}}
     */
    registerCommands(commands) {
      const registry = softGet('commands');
      if (typeof registry?.register !== 'function') {
        return { registered: 0, reason: NO_COMMANDS_SERVICE };
      }
      let registered = 0;
      const failed = [];
      for (const entry of commands ?? []) {
        const definition = entry?.definition;
        const label = entry?.label ?? definition?.name ?? '(未命名命令)';
        try {
          if (typeof ctx?.effect !== 'function') throw new Error(NO_EFFECT_LIFECYCLE);
          ctx.effect(() => registry.register(definition), label);
          registered += 1;
        } catch (e) {
          failed.push(label);
          log.warn(`[mind] 命令注册失败 ${label}：${errorDetail(e)}`);
        }
      }
      return failed.length > 0 ? { registered, failed } : { registered };
    },

    /**
     * 把一段资源清理归属到 Cordis 生命周期：有 `ctx.effect` 时原样委托
     * `ctx.effect(fn, label)`（保留 fn、label、返回值与 ctx 作为 this，不拦截 fn 或 cleanup 的异常）。
     * 缺生命周期时在执行工厂前报错，不能创建无人负责清理的资源。
     * @param {() => any} fn
     * @param {string} [label]
     * @returns {any}
     */
    effect(fn, label) {
      if (typeof ctx?.effect !== 'function') throw new Error(NO_EFFECT_LIFECYCLE);
      return ctx.effect(fn, label);
    },

    /**
     * 单一服务软取端口（业务层只把它当 env.get 消费）：每次现场读取，不缓存服务；
     * get 缺失、服务缺失或 get 抛错一律归一 undefined（get 的 this 仍是 raw ctx）。
     * @param {string} name
     * @returns {any}
     */
    getService,
    dispatchGroupTool: (input, launch) => dispatchGroupTool(ctx, getService, input, launch),

    /**
     * 订阅宿主事件：每次现场读取 ctx.on，原样传入 event/handler（同一函数引用），
     * 保留 ctx 作为 this 与返回值；不包装、不吞 handler 的异常。
     * 缺 ctx.on 时显式抛错（事件订阅是记忆折叠与 guard 接线的必需能力，不能静默丢）。
     * @param {string} event
     * @param {(...args:any[])=>any} handler
     * @param {{prepend?:boolean}} [options]
     * @returns {any}
     */
    on(event, handler, options) {
      if (typeof ctx?.on !== 'function') throw new Error('宿主无 on 事件订阅能力');
      return options === undefined ? ctx.on(event, handler) : ctx.on(event, handler, options);
    },

    /**
     * 声明依赖服务并在其就绪后执行回调（本插件只用于 agents 的注入回调）。
     * 每次现场读取 ctx.inject，保留 ctx 作为 this、原样传 names/callback 与返回值；
     * 缺 ctx.inject 时按既有语义静默跳过，返回 undefined；ctx.inject 或回调抛错原样外传。
     * @param {string[]} names
     * @param {()=>any} callback
     * @returns {any}
     */
    inject(names, callback) {
      if (typeof ctx?.inject !== 'function') return undefined;
      return ctx.inject(names, callback);
    },

    /**
     * 把一组路由按传入顺序挂到现场软取的 webServer 上，并把各自 disposer 合并为一个清理函数。
     * - get 缺失/无 webServer/无 register：`{registered:false, reason:'宿主无 webServer 服务'}`；
     * - get('webServer') 抛错：`{registered:false, reason:'读取 webServer 失败：<原因>'}`；
     * - 任一 register(ctx.effect) 抛错：`{registered:false, reason:'注册失败：<原因>'}`，不假装成功；
     *   失败前的部分注册会回滚（逐个调用已拿到的 disposer，清理异常不影响其余清理）。
     * - 生命周期：有 ctx.effect 时委托 `ctx.effect(register, label)`（保留 ctx 作为 this）；
     *   没有 ctx.effect 时与旧看板注册一致直接挂载。正常卸载时合并 disposer 逐条调用、互不中断。
     * 每次调用重新软取 webServer，晚到/替换的服务立即可见，不缓存。
     * @param {any[]} routes
     * @param {string} [label]
     * @returns {{registered:boolean, reason?:string}}
     */
    registerRoutes(routes, label = 'mind-routes') {
      const probe = probeService('webServer');
      if (!probe.ok) return { registered: false, reason: `读取 webServer 失败：${errorDetail(probe.error)}` };
      const webServer = probe.value;
      if (!webServer) return { registered: false, reason: '宿主无 webServer 服务' };
      let mounted = null;
      const release = (disposers) => {
        for (const dispose of disposers) {
          try { dispose?.(); } catch { /* 已释放；单条清理失败不阻断其余释放 */ }
        }
      };
      try {
        if (typeof webServer.register !== 'function') return { registered: false, reason: '宿主无 webServer 服务' };
        const register = () => {
          const disposers = [];
          try {
            for (const route of routes ?? []) {
              disposers.push(webServer.register(route));
            }
          } catch (error) {
            release(disposers);
            throw error;
          }
          mounted = disposers;
          return () => release(disposers);
        };
        if (typeof ctx?.effect === 'function') ctx.effect(register, label);
        else register();
        return { registered: true };
      } catch (error) {
        if (mounted) {
          release(mounted);
          mounted = null;
        }
        return { registered: false, reason: `注册失败：${errorDetail(error)}` };
      }
    },

    /**
     * 在目标 Agent 自己的 tools 服务上安装守卫：`tools.guard(policy)`，保留 tools 作为 this，
     * 返回宿主给的 disposer（原样返回，不包装、不缓存能力）。每次调用现场读取 agent.ctx.tools；
     * 缺 guard 或调用抛错原样外传，由事件边界决定回滚与撤回。
     * @param {any} agent
     * @param {(execution:any)=>any} policy
     * @returns {any}
     */
    installAgentGuard(agent, policy) {
      const tools = agent?.ctx?.tools;
      const guard = tools?.guard;
      if (typeof guard !== 'function') {
        const sessionId = agent?.session?.id ?? agent?.id ?? null;
        throw new Error(`讨论子代理 ${sessionId} 没有 Agent 级 tools.guard`);
      }
      return guard.call(tools, policy);
    },

    /**
     * 把一段清理归属到 Agent 的生命周期：有 agent.ctx.effect 时原样委托并保留 agent.ctx 作为 this；
     * 缺 effect（或整个 agent.ctx/agent）时返回 undefined（可选能力），effect 自身抛错原样外传。
     * 每次调用现场读取，不缓存。
     * @param {any} agent
     * @param {()=>any} fn
     * @param {string} [label]
     * @returns {any}
     */
    agentEffect(agent, fn, label) {
      const agentCtx = agent?.ctx;
      const effect = agentCtx?.effect;
      if (typeof effect !== 'function') return undefined;
      return effect.call(agentCtx, fn, label);
    },

    /**
     * 读取 Agent 待处理 inbox 消息：先 nextTurn 再 nextStep，原样拼成一个数组返回；
     * 缺 agent/inbox/队列归一空数组。属性读取抛错或队列不可迭代时原样外传——
     * agent/created 必须因此阻断，绝不能把读取失败当成「没有待处理任务」而放行未受控子代理。
     * 每次调用现场读取，不缓存数组或队列引用。
     * @param {any} agent
     * @returns {any[]}
     */
    pendingInboxMessages(agent) {
      const inbox = agent?.inbox;
      return [...(inbox?.nextTurn ?? []), ...(inbox?.nextStep ?? [])];
    },

    /**
     * 在同一个同步窗口撤回一条待执行 inbox 消息：优先 inbox.remove(messageId)，保留 inbox 作为 this；
     * remove 缺失或返回假值时兜底 inbox.clear()（保留 inbox 作为 this）。
     * 缺 inbox 时返回 false 不抛；remove/clear 自身抛错原样外传，由事件 handler 捕获并 warn。
     * @param {any} agent
     * @param {any} messageId
     * @returns {boolean} 是否已 remove 或已 clear
     */
    withdrawInboxMessage(agent, messageId) {
      const inbox = agent?.inbox;
      let removed = false;
      if (typeof inbox?.remove === 'function') removed = Boolean(inbox.remove(messageId));
      if (removed) return true;
      if (typeof inbox?.clear === 'function') {
        inbox.clear();
        return true;
      }
      return false;
    },

    /**
     * 宿主现在有没有可用的 skills 服务。每次现场软取，不缓存启动快照，
     * 以保留「skills 服务晚到也能看到」的语义；软取抛错按没有处理。
     * @returns {boolean}
     */
    hasSkills() {
      return Boolean(softGet('skills'));
    },

    /**
     * 派活唯一宿主的调用口：每次现场软取 tools，原样透传 payload/options 给 delegate.js。
     * 缺 tools 或回执异常都由 delegate.js 归一为 `{ok:false,error}`；宿主方法层再兜底
     * 任何同步抛错或 Promise reject（如 tools/回执是抛错 getter 的 Proxy），永不 reject、不缓存服务。
     * @param {any} payload
     * @param {any} [options]
     * @returns {Promise<{ok:boolean, value?:any, error?:string}>}
     */
    invokeSubagent(payload, options) {
      try {
        return Promise.resolve(delegateSubagent(softGet('tools'), payload, options))
          .catch((error) => dispatchFailure(error));
      } catch (error) {
        return Promise.resolve(dispatchFailure(error));
      }
    },

    /**
     * 现场只读探测会话是否活：无 agents 服务/无 get/调用抛错都返回 undefined（未知），
     * 不把历史绑定判死，也不把未知冒充在线。每次重新软取，不缓存；保留 agents 作为 this。
     * @param {string} sessionId
     * @returns {boolean|undefined}
     */
    isSessionLive(sessionId) {
      const agents = softGet('agents');
      try {
        if (!agents || typeof agents.get !== 'function') return undefined;
        return agents.get(sessionId) ? true : false;
      } catch {
        return undefined;
      }
    },

    /**
     * 子会话是否仍在忙（运行中或 inbox 有待处理消息）。无活 Agent 返回 false（冷/已停），
     * 无 agents 服务/读取异常返回 undefined（未知，调用方必须按不可重派处理）。
     */
    childBusy(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return undefined;
      const agents = softGet('agents');
      try {
        if (!agents || typeof agents.get !== 'function') return undefined;
        const agent = agents.get(sessionId);
        if (!agent) return false;
        const pending = (agent.inbox?.nextTurn?.length ?? 0) + (agent.inbox?.nextStep?.length ?? 0);
        return agent.status !== 'idle' || pending > 0;
      } catch {
        return undefined;
      }
    },

    /**
     * 现场列出宿主 Agent：无 agents 服务/无 list/调用抛错都返回 []；每次重新软取，不缓存。
     * 仅当 `agents.list()` 返回真正的数组时原样返回同一引用（不复制、不修改），其余值归一为 `[]`；
     * 保留 agents 作为 this。属性读取本身抛错（getter/Proxy）也按 `[]` 处理。
     * @returns {any[]}
     */
    listAgents() {
      const agents = softGet('agents');
      try {
        if (!agents || typeof agents.list !== 'function') return [];
        const result = agents.list();
        return Array.isArray(result) ? result : [];
      } catch {
        return [];
      }
    },

    log,
  };
}

/** 组合根注入的只读预检；不缓存工具服务，不提前派发。 */
export function checkSubagentContext(env, exec) {
  return subagentContextProblem(env.get?.('tools'), exec);
}
