/**
 * 宿主适配器核心（P2a）：收口「注册与日志」两类宿主接触点。
 *
 * 业务只看到本工厂返回的最小能力对象，`ctx` 留在闭包里：
 * - 可选服务（systemPrompt / skills）统一走 Cordis 公开软取口 `ctx.get(name)`，每次现场软取、不缓存；
 *   `tools` 是硬依赖，直接调用 `ctx.tools.register`；
 * - 服务缺失或软取抛错时返回明确的失败/降级结果，不假装注册成功；
 * - 日志失败不影响插件行为。
 *
 * P2b1 追加三个能力方法（invokeSubagent / isSessionLive / listAgents），其余公开成员
 * 保持 P2a 语义；事件、命令、路由、身份等仍由组合根或既有模块处理，后续批次再迁入。
 */

import { invokeSubagent as delegateSubagent, subagentContextProblem } from './delegate.js';

const NO_SKILLS_SERVICE = '宿主无 skills 服务';
const NO_SYSTEM_PROMPT_SERVICE = '宿主无 systemPrompt 服务';
const DEFAULT_SKILL_SOURCE = 'runtime';

/**
 * @param {any} ctx - Cordis Context（只在本闭包内使用，不通过返回值泄漏）
 * @returns {{
 *   registerTools: (tools: any[]) => {registered:number, names:string[]},
 *   registerPromptSections: (sections: any[]) => {registered:number, reason?:string},
 *   registerSkills: (skillsDefs: Record<string, any>, source?: string) => {registered:number, reason?:string},
 *   hasSkills: () => boolean,
 *   invokeSubagent: (payload: any, options?: any) => Promise<{ok:boolean, value?:any, error?:string}>,
 *   isSessionLive: (sessionId: string) => boolean|undefined,
 *   listAgents: () => any[],
 *   log: {info:(msg:string)=>void, warn:(msg:string)=>void},
 * }}
 */
export function createHostAdapter(ctx) {
  /** 现场软取宿主服务：没有 ctx.get 或它抛错都按「服务不在」处理。 */
  const softGet = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
    } catch {
      return undefined;
    }
  };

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
     * 逐个注册工具（保持传入顺序与 `ctx.tools.register` 的调用上下文）。
     * 宿主必有 tools 服务：缺失时显式抛错，不静默吞掉整批工具。
     * @param {any[]} tools
     * @returns {{registered:number, names:string[]}}
     */
    registerTools(tools) {
      if (typeof ctx?.tools?.register !== 'function') {
        throw new Error('宿主无 tools.register 服务');
      }
      const names = [];
      for (const tool of tools ?? []) {
        ctx.tools.register(tool);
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
