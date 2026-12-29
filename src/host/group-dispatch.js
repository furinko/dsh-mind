/**
 * 群派单使用宿主公开的 ToolExecutionPipeline，复用原工具的可见性、策略、审批和结果钩子。
 * 只为这次调用提供独立的执行体：官方工具固定 delivery=parent，群单必须先登记 id 并交给 caller。
 * 绝不修改注册表或宿主定义。没有对应 SDK、配置或权限时拒派，不降级成私聊派单。
 */
function reject(publicReason) {
  throw Object.assign(new Error(publicReason), { publicReason });
}

const TOOL = '@deepseek-ai/dsh-tool-subagent';

function spawnConfig(entries) {
  const matches = entries.filter(entry => !entry.disabled && entry.options?.name === TOOL &&
    entry.fiber?.effectiveConfig && (entry.fiber.effectiveConfig.toolName ?? 'subagent') === 'subagent');
  if (matches.length !== 1 || matches[0].fiber.effectiveConfig.provider !== 'spawn') {
    reject('无法唯一核对宿主的独立派单配置，请检查 subagent 设置');
  }
  return matches[0].fiber.effectiveConfig;
}

async function resolveTool(ctx, loader, agent) {
  // 桌面版的预设树独立于全局 Loader。用宿主模块身份找注册实例，再按实际作用域
  // 筛选，不能按预设名或“最新配置”猜测（相同名字的两个修订可同时在用）。
  const base = [...loader.entries()].find(e => !e.disabled && e.fiber &&
    e.options?.name === '@deepseek-ai/dsh-subagent');
  const tree = base?.parent?.tree ?? loader;
  const { ToolExecutionPipeline } = await tree.import('@deepseek-ai/dsh-tools/pipeline');
  const tool = await tree.import(TOOL);
  const { scopeOf, scopeChainOf } = await tree.import('@deepseek-ai/dsh-scope');
  function read() {
    const chain = scopeChainOf(scopeOf(agent.ctx));
    const visible = [];
    for (const fiber of ctx.registry.get(tool.default ?? tool)?.fibers ?? []) {
      // Loader 的 fiber 可能是可等待的代理，ctx 才是同一运行实例的稳定标识。
      if (!fiber.ctx || fiber.entry?.fiber?.ctx !== fiber.ctx) continue;
      const scope = scopeOf(fiber.ctx);
      if (scope === undefined || chain.includes(scope)) visible.push(fiber.entry);
    }
    return spawnConfig(visible);
  }
  return { ToolExecutionPipeline, read };
}

function optionsFor(get, parent, definition, config, args) {
  const service = get('subagents');
  const provider = service.getProvider(config.provider);
  if (!provider || provider.inheritsParentContext || !provider.continuable) reject('宿主没有独立的本地执行服务');
  const maxDepth = service.resolveMaxDepth(config.maxDepth);
  const configured = config.agentOptions;
  const fields = definition.parameters?.properties;
  const canChoose = config.modelSelection === true && fields?.provider && fields?.model;
  let agentOptions = configured;
  if (args.provider || args.model || args.reasoning_effort) {
    const routes = get('subagentModelSelection')?.allowedRoutes?.() ?? [parent.model?.current?.()];
    if (!canChoose || !args.provider || !args.model ||
        !routes.some(r => r?.provider === args.provider && r.model === args.model)) {
      reject('宿主未允许此次模型选择，请核对群成员模型设置');
    }
    agentOptions = { ...provider.agentRouteDefaults, ...configured,
      provider: args.provider, model: args.model, reasoningEffort: args.reasoning_effort };
  } else if (canChoose && !provider.agentRouteDefaults && !configured?.provider && !configured?.model) {
    const selected = get('subagentModelSelection')?.defaultRoute?.();
    if (selected) agentOptions = { ...configured, ...selected, reasoningEffort: undefined };
  } else if (provider.agentRouteDefaults && (configured?.provider || configured?.model || configured?.reasoningEffort)) {
    agentOptions = { ...provider.agentRouteDefaults, ...configured };
  }
  return {
    ...(config.agentPreset !== undefined && { agentPreset: config.agentPreset }),
    ...(maxDepth !== undefined && { maxDepth }),
    ...(agentOptions && { agentOptions }),
  };
}

export async function dispatchGroupTool(ctx, get, { exec, childId, payload, signal }, launch) {
  const agent = exec.agent;
  const tools = get('tools');
  const loader = get('loader');
  const original = tools?.get?.('subagent', agent);
  if (!original || original.name !== 'subagent' || (exec.toolStep && !exec.toolStep.declares?.(original))
      || typeof tools.checkGuards !== 'function' || !loader?.entries || !loader?.import ||
      !ctx.registry?.get || !agent?.ctx) {
    reject('无法核验宿主派发权限，未启动执行会话');
  }
  const { ToolExecutionPipeline, read } = await resolveTool(ctx, loader, agent);
  const config = read();
  const callId = 'mind-work-' + childId;
  let started, attempted = false;
  const local = { ...original, async execute(args, call) {
    if (attempted || call.agent !== agent || call.signal.aborted || read() !== config ||
        tools.get('subagent', agent) !== original) {
      reject('派发环境已变化，请刷新后核对');
    }
    attempted = true;
    const options = optionsFor(get, agent, original, config, args);
    started = await launch(options, call.signal);
    return { kind: 'activation', name: started.childId };
  } };
  const pipeline = new ToolExecutionPipeline(ctx, {
    get(name, scope, step) {
      if (name === 'subagent' && scope === agent && tools.get(name, agent) === original &&
          (!step || step.declares?.(original))) return local;
    },
  });
  const prepared = await pipeline.prepare({
    name: 'subagent', arguments: payload, callId, rootCallId: callId, agent,
    signal: signal ? AbortSignal.any([signal, exec.signal]) : exec.signal,
    ...(exec.toolStep && { toolStep: exec.toolStep }),
  });
  try {
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
    await pipeline.complete(prepared.exec, outcome);
  } catch (err) {
    if (!started) throw err;
  }
  // post-execute 失败也不能把已开始写文件的执行者当成启动失败再派一遍。
  if (!started) reject(attempted ? '宿主启动失败，请检查执行环境和模型设置' : '宿主未批准派发或审批已取消');
  return started;
}
