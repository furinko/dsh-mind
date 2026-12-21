/** 按 DSH skill 工具的视图校验引用。只保留三态和视图标记，不保存正文或凭据。 */
import { callerIsRoot } from './caller.js';
import { randomUUID } from 'node:crypto';

// 使用宿主已经发布的结构化可见目录收窄 excludedSkills；历史目录绝不作为命中证据。
function publishedNames(session) {
  const nodes = session.surface?.nodes;
  if (!nodes || typeof session.eventAt !== 'function') return null;
  for (let i = nodes.length - 1; i >= 0; --i) {
    const event = session.eventAt(nodes[i]);
    const source = event?.data?.source;
    if (event?.type === 'user/message' && source?.kind === 'skill-catalog' && source.form === 'catalog') {
      if (source.incomplete || !Array.isArray(source.entries)) return null;
      return new Set(source.entries.map(entry => entry.name));
    }
  }
  return null;
}

// skills/change 不带作用域。仅借用最近一次根会话的视图复验（重新取 cwd，不复用上次调用的 signal）。
const lastRoot = new WeakMap();
export function forgetSkillScope(env, agent) {
  if (lastRoot.get(env)?.deref() === agent) lastRoot.delete(env);
}

// skill 是独立的模型直调，不继承 org/intent 的参数、定义或执行主机。只问同步 guard，
// 不执行工具、不触发审批，也不保存或回显策略的原文。检查失败不是明确拒绝。
function skillAllowed(tools, tool, { agent, signal, toolStep }, name) {
  try {
    if (!tool) return false;
    if (toolStep !== undefined) {
      const declared = toolStep?.declares?.(tool);
      if (declared !== true) return declared === false ? false : undefined;
    }
    if (typeof tools.checkGuards !== 'function' || signal?.aborted) return undefined;
    const callId = `mind-check-${randomUUID()}`;
    const denial = tools.checkGuards({
      name: 'skill', arguments: Object.freeze({ name }), definition: tool, agent,
      callId, rootCallId: callId, token: Symbol(), signal: signal ?? new AbortController().signal,
      ...(toolStep === undefined ? {} : { toolStep }),
    });
    if (denial === undefined) return true;
    if (typeof denial?.reason === 'string') return false;
  } catch { /* 策略无法确认：待复验 */ }
}

// guard 变更不发 skills/change。异步加载完毕、以及目录每次装配前再同步收窄一次；
// 解除限制后，不凭先前未获准加载的结果宣称就绪。
function recheckPolicy(env, context, proof) {
  const results = new Map();
  const agent = context.agent;
  try {
    const wd = env.get('workingDirectory');
    const host = wd.host(agent.session);
    if (host?.id !== proof.host || (host?.cwd ?? wd.get?.(agent.session) ?? proof.cwd) !== proof.cwd) return results;
    const tools = env.get('tools');
    const tool = tools.get('skill', agent);
    for (const [name, hit] of proof.results) {
      if (!hit && !proof.denied.has(name)) { results.set(name, false); continue; }
      const allowed = skillAllowed(tools, tool, context, name);
      if (allowed === false) results.set(name, false);
      else if (allowed && hit) results.set(name, true);
    }
  } catch { /* 当前工作目录或工具面未知，不借共享结果 */ }
  return results;
}

// 目录装配同步、零 IO。只复用本代、本会话、本 Agent 的最近一次核验。
export function catalogSkillResults(env, context, epoch) {
  const agent = context?.agent;
  const proof = epoch.get(agent?.session);
  if (!proof?.results || proof.scope.deref() !== agent || typeof env.get('skills')?.snapshot !== 'function') return new Map();
  return recheckPolicy(env, context, proof);
}

/**
 * 宿主 skills 服务是否提供 snapshot 能力（只做能力探测，不读取技能）。
 * 与原 `env.get?.('skills')?.snapshot` 的取值/真值语义一致，读取异常照常外传。
 */
export function hasSkillSnapshot(env) {
  return Boolean(env.get?.('skills')?.snapshot);
}

// 仅兼容脱离当前 SDK 的 get-only 宿主。现代服务降级不表示应看共享索引。
export function requiresSkillScope(env, exec) {
  return Boolean(env.get?.('skills')?.snapshot || env.get?.('workingDirectory') || env.get?.('tools')?.setRoot
    || exec?.toolStep || exec?.agent?.id);
}

/** 看板仅借用指定在线根会话的技能视图，不替换已认证的操作者。 */
export function boardSkillView(env, id) {
  const agent = env.get('agents')?.get?.(id);
  if (agent?.session?.id === id && callerIsRoot({ agent })) return skillView(env, { agent });
}

export function skillView(env, exec) {
  if (env.withoutAgent) return env.boardSkillView;
  const skills = env.get?.('skills');
  if (!skills) return undefined;
  if (exec && callerIsRoot(exec)) lastRoot.set(env, new WeakRef(exec.agent));
  const agent = exec ? exec.agent : lastRoot.get(env)?.deref();
  const signal = exec?.signal;
  const wd = env.get?.('workingDirectory');
  const tools = env.get?.('tools');
  // 旧版脱离宿主的 get-only 调用。实际 SDK、远端和带工具步骤的执行不得走此兼容分支。
  if (!requiresSkillScope(env, exec ?? { agent })) return skills;
  return {
    async resolve(names, epoch) {
      // 先占位：慢检查不能覆盖同一会话的新结果，失效和销毁后也不能回填。
      const proof = { denied: new Set() };
      if (agent?.session && epoch) {
        proof.scope = new WeakRef(agent);
        epoch.set(agent.session, proof);
      }
      if (!agent?.session || !wd || typeof skills.snapshot !== 'function' || typeof skills.get !== 'function') return new Map();
      signal?.throwIfAborted();
      const host = wd.host(agent.session);
      const lookup = { scope: agent, signal, ...(host === undefined
        ? { cwd: await wd.ensure(agent, signal) } : { cwd: host.cwd, host: host.id }) };
      if (!lookup.cwd || (host !== undefined && !lookup.host)) return new Map();
      const snapshot = await skills.snapshot(lookup);
      // 不完整时即便同名命中也可能只是低优先级回退，不能用它证明可开工。
      if (snapshot?.complete !== true || !Array.isArray(snapshot.skills)) return new Map();
      const winners = new Map(snapshot.skills.map(s => [s.name, s]));
      const visible = publishedNames(agent.session);
      if (typeof tools?.get !== 'function') return new Map();
      const tool = tools.get('skill', agent);
      const singleHost = lookup.host !== undefined && env.get?.('toolExecHosts')?.allowHostSwitch === false;
      const usable = s => !singleHost || s.resourceBase === undefined || s.resourceBase.kind === 'url'
        || (s.resourceBase.kind === 'directory' && s.resourceBase.host === lookup.host);
      const result = new Map();
      for (const name of names) {
        signal?.throwIfAborted();
        const summary = winners.get(name);
        if (!summary || (visible && !visible.has(name)) || !usable(summary)
          || summary.invocation?.modelInvocable === false) { result.set(name, false); continue; }
        const allowed = skillAllowed(tools, tool, exec ?? { agent }, name);
        if (allowed === false) { proof.denied.add(name); result.set(name, false); continue; }
        if (!allowed) continue;
        if (!visible || summary.invocation?.modelInvocable !== true) continue;
        try {
          const def = await skills.get(name, lookup);
          if (!def || def.invocation?.modelInvocable === false || !usable(def)) result.set(name, false);
          else if (def.name === name && def.invocation?.modelInvocable === true
            && def.provider === summary.provider && def.source === summary.source) result.set(name, true);
        } catch { /* 读取失败 ≠ 确认缺少 */ }
      }
      signal?.throwIfAborted();
      if (epoch && epoch.get(agent.session) !== proof) return new Map();
      Object.assign(proof, { results: result, cwd: lookup.cwd, host: lookup.host });
      return recheckPolicy(env, exec ?? { agent }, proof);
    },
  };
}

/**
 * 技能源入参是否具备 get 或 resolve 能力。
 * 与原 `!skills || (!skills.get && !skills.resolve)` 的判定互补：按属性真值判断，
 * 不把非函数真值误降级（后续 resolveSkills 仍会按实际可调用性处理）。
 */
export function hasSkillResolver(skills) {
  return Boolean(skills && (skills.get || skills.resolve));
}

// 同一批只发现一次、每个名字只加载一次；Map 缺键表示未知。现代服务没有 agent 时不能查全局冒充当前预设。
export async function resolveSkills(source, names, epoch) {
  const result = new Map();
  if (!names.size || !source) return result;
  if (typeof source.resolve === 'function') {
    try { return await source.resolve(names, epoch); } catch { return result; }
  }
  if (source.snapshot || typeof source.get !== 'function') return result;
  for (const name of names) {
    try {
      const skill = await source.get(name);
      result.set(name, Boolean(skill) && skill.invocation?.modelInvocable !== false);
    } catch { /* 未知 */ }
  }
  return result;
}
