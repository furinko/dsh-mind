/**
 * 宿主适配器核心（P2a）：收口「注册与日志」两类宿主接触点。
 *
 * 业务只看到本工厂返回的最小能力对象，`ctx` 留在闭包里：
 * - 可选服务（systemPrompt / skills）统一走 Cordis 公开软取口 `ctx.get(name)`，每次现场软取、不缓存；
 *   `tools` 是硬依赖，直接调用 `ctx.tools.register`；
 * - 服务缺失或软取抛错时返回明确的失败/降级结果，不假装注册成功；
 * - 日志失败不影响插件行为。
 *
 * 本轮只覆盖工具/提示段/自产技能注册与日志；事件、命令、路由、身份、派活等仍由
 * 组合根或既有模块处理，后续批次再迁入。
 */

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

    log,
  };
}
