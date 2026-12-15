/**
 * dsh-mind 自产技能。
 *
 * 为什么注册成**运行时技能**而不是建 `.dsh/skills/` 目录：
 * - 默认根是**按 cwd 的 git 根**发现的（`.dsh/skills`、`.agents/skills`），用户很可能从 `C:\Users\<user>\.dsh`
 *   启动会话 ⇒ git 根 = 用户目录，那份技能跟"项目"根本没有关系；
 * - 放在 `<repo>/.dsh/skills/` 里，`ctx.skills` 断线时它**静默消失**，且每次迁移要重新扫；
 * - `ctx.skills.register()` 是宿主自己的入口，不需要另建第二套目录约定，也不用给 profile 改配置。
 *
 * 内容口径：只写**怎么用**（判据、何时不该做），不重复工具自身的 description——
 * 工具 description 已经进了模型上下文，技能卡只补那些"看着像能用、其实不该这么用"的地方。
 *
 * @module mind/skills
 */

/**
 * 技能来源标记。宿主 `SkillSource` 里有 `runtime` 这个值，语义也对：
 * 这张卡不是从某个目录扫出来的，是插件在运行时登记进来的。
 * **必填**——缺了它，技能列得出来但一加载就抛 `source must be a string`。
 */
export const SKILL_SOURCE = 'runtime';

/** 每张卡的正文。key = 技能名。 */
export const SKILLS = {
  'mind-memory': {
    description: '心智记忆：什么时候写、怎么写才值得记、召回怎么用',
    whenToUse: '准备调用 remember / recall / correct / forget 时；或发现"我好像记得这件事但想不起来"',
    content: `
# 心智记忆怎么用

## 一句话
**记的是"下次能用上的判断"，不是"这次做了什么"。**

## 什么时候该记（逐条判断，不要对整个任务下结论）
- 用户明确表态、纠正你，或定下一个偏好
- 你做了一个判断，并且**自己验证过**（跑过、读过码、查过文件）
- 你发现某处说法与现状不一致（文档过期、路径不存在、接口变了）
- 你踩到一个可复用的坑

## 什么时候不该记
- 过程流水账（"我先看了 A 又看了 B"）
- 你自己的猜测，没有验证
- 一次性的、下次不会再遇到的东西
- 已经有一条几乎一样的记忆 —— 先 \`recall\` 查，别堆重复

## 每条必须给
- \`evidence\`：**逐字摘录**，≤50 字。写不出原文说明你没有出处
- \`ifWrong\`：这条若是错的，哪个**具体行为**会不同。填不出这句，说明它不重要，别记
- \`scope\`：跨项目复用写 \`post:<岗位>\`；本项目通用写 \`project:<项目>\`；只对某个席位有用写 \`seat:<项目>/<席位>\`

## 什么时候该把观察升级成结论
单独一条观察只能算「单次观察」。当你手里已经有两条**都验证过**的观察支持同一个结论时，
用 \`derivedFrom\` 建一条结论级条目，并在两边写清极性：

\`\`\`
remember { kind: "lesson", title: "…", derivedFrom: [{ id: "i_a", polarity: "supports" }, { id: "i_b", polarity: "supports" }], … }
\`\`\`

**没有证据边的条目永远停在「单次观察」**——成熟度是算出来的，不是写出来的。
反过来，一次失败就是负证据：把 \`outcome: "failure"\` 记在观察上，指向它的结论会自动降级。

## 钉住
用户明确说「这条别忘 / 很重要 / 钉住」时，那条 \`remember\` 带 \`pinned: true\`。
钉住的条目会一直出现在标题层的「你钉住的」里，不按时间淘汰——那是"用户说的别忘"的唯一载体。
**别自己乱钉**：只有用户明确表态才给 true。

## 召回
- **先理解用户意图，再决定是否检索**；普通闲聊或不需要历史时不调用，也可明确 \`recall { need: false }\`
- 需要续接项目时用 \`recall { mode: "continue" }\`，取当前项目目标、交接摘要、下一步、未结任务和最近进度
- 明确事实问题用 \`recall { query }\`；已知条目用 \`recall { ids: [...] }\` 取正文
- 系统提示只给确定性的当前项目、席位、有效任务与 pinned，不再自动撒词面候选
- member/projects/ids 都受当前会话权限约束，不能靠显式参数越权
- \`why\` 字段告诉你它属于哪个 scope、多可信、到什么成熟度、命中了哪几个词

## 改了主意怎么办
- 有更好的版本：\`correct\`（旧条转 superseded，不是删除）
- 不要了但想留痕：\`forget\`（退役，随时可恢复）
- **不要物理删除**——回滚能力是这套东西的底座
`.trim(),
  },

  'mind-org': {
    description: '组织：席位、派活、交卷、验收的规矩',
    whenToUse: '要开席位 / 派任务 / 收子代理的交卷 / 关任务时',
    content: `
# 组织怎么用

## 三个对象，别混
- **岗位（post）**：持久的专业身份，跨项目。文件在 \`members/<id>.md\`，库里投影成 \`b_posts\`
- **席位（seat）**：一个岗位在某一个项目里的存在。\`org open\` 建，\`org archive\` 归档（不删行）
- **任务（intent）**：挂在项目与席位上的工作单。\`open → delegated → submitted → done|rejected\`；rejected 可 reopen 重派；取消用 cancelled

## 顺序
1. \`org open { seat_id, post_id, project_id }\`
2. \`intent open { title, criteria }\` —— **criteria 写不出"怎样算完成"就别开**
3. \`intent delegate { id, seat_id }\` —— 派活只有这一个入口
4. 子代理先按首条消息调 \`org bind\`，带 \`seat_id / id / token\`；绑定后才有该席位的记忆视角与 seat 交卷路径
5. 成员提交可由项目 owner 或 Lead 验收；owner 的综合提交只能由 Lead 验收，子代理不能自审
6. 活干完了才 \`org archive\`；**还有未结任务时归档会被拒**，那是故意的

## 动作权限与席位活性
- 根 Lead 才能开任务、派活、开/归档席位、重开任务、设置阻塞、关联 Team；项目开立/关闭/重开同样只归 Lead
- 责任席位只读并提交自己的任务；项目 owner 可读并验收本项目其他席位提交，但不能自审、取消或跨项目
- \`intent show / team_links\` 按 Lead、责任席位、项目 owner 判定可读域；\`intent list\` 只返回该范围内的任务
- \`org unbind\` 由根 Lead 或当前绑定会话执行；其他会话不能替别人解绑。agent 销毁时自动清理其活跃席位绑定
- \`bindingLive\` 有在线、失效、未知三态；失效或未知都不改写席位 readiness，也不证明任务已结束
- \`org project_handoff\` 由 Lead 或项目 owner 写入结构化 summary/nextAction/sourceRef；目录与 continue 确定性展示，不由模型编造

## 派活纪律
- **不许"每轮自动派活"**：不派只是慢，派错是错
- **可并行的活默认走派活线**：多模块、可并行、需要独立调研或独立评审的任务，拆清交付边界后派给对应席位或子代理；Lead 负责契约、整合与验收，不把能并行的活全部自己揽下
- **自己做要先说明权衡**：确因需求小、强耦合或并发冲突决定由 Lead 直接做，先向用户说清为什么；派活线走不通退回自己做同样要说明原因，不许默默单兵完成
- 成员应比 lead 更专业：专业问题让成员自己判断，别把答案一起塞过去
- 交卷必须写产物引用或结论；卡住了也要写明卡在哪
- 宿主派活回执不含子会话 id；子代理先用任务 \`id + token\` 绑定席位，之后可走 seat 交卷，token 仍作备路

## 验收
- Lead 是组织级单一身份，所有根会话都是同一 Lead 的工作窗口；最终验收、取消与 Project 关闭可由任意 Lead 窗口执行
- 项目 owner 可验收/拒收本项目内成员提交，但不能自审、跨项目、取消或关闭 Project
- \`done\` 只能从 \`submitted\` 来
- \`rejected\` 只从 submitted 来且必须留验收意见；可 reopen 返工，历次 attempt 不覆盖
- \`cancelled\` 是取消，不是拒收；只从 open/delegated/rejected 来
- 验收**不覆盖**交卷正文——那是子代理的原话

## 交付要让别人看得见
交卷时除了 \`result\`（一句结论），**再登记 \`artifacts\`**：一条交付物一行，
\`ref\` 是能直接打开的定位（文件路径 / 命令 / URL），\`note\` 一句话说明它对应哪条判据。

\`\`\`
intent { action: "submit", id: "t-3", result: "…", artifacts: [{ ref: "docs/RELEASE.md", kind: "file", note: "判据①：三条变化逐条对应" }] }
\`\`\`

- \`result\` 是"话说完了"，\`artifacts\` 是"东西在哪"——验收的人两样都要
- **不登记 ≠ 没有产物**：没登记就是没登记，别用空清单冒充"零产物"
- 回看用 \`intent { action: "show", id }\`，它同时给判据、正文、产物清单
`.trim(),
  },

  'mind-workflow': {
    description: '接到用户需求后的标准流程：判断 → 建任务 → 派活 → 验收 → 沉淀',
    whenToUse: '每次接到用户需求，或需要续接、澄清低信息输入时；尤其是"要不要派给别人做"拿不准、或多模块/可并行任务要决定自己做还是派活的时候',
    content: `
# 接到需求怎么走

## 一句话
**先判一件事归谁做，再动工具；判完就记账，别靠记忆。**
Lead 是组织级单一身份，多根会话窗口通过 mind 共享长期信息；Team 执行现场仍按窗口隔离。
可运行 UI / 服务 / 插件的验收必须包含真实启动与至少一次最小用户操作；mock 和单元测试只能补充，未真实验证就写“未验证”，不得宣称可用。

## 一级判断：自己做 / 派给席位 / 立项
- **默认先看能不能派**：多模块、可并行、需要独立调研或独立评审的任务，先拆清交付边界，派给对应席位或子代理并行做；Lead 负责定契约、整合和验收，不把可并行的活全部揽到自己手里
- **派给席位**：要的方向有对应岗位、且你能写出判据
- **立项**：多席位、多阶段、要长期跟进的才立项
- **自己做**：只有需求小、强耦合、不适合拆分，且你手上信息够、不需要别人的专业判断时，才由 Lead 直接做（**每轮自动派活是禁止的**）
- **先说明理由**：决定自己做、或派活线走不通而退回自己做时，先向用户说清原因（例如文件强耦合、并发写冲突、子代理不可用）；不要默默地一个人做完

## 派活的五个动作
1. \`org open { seat_id, post_id, project_id }\` —— 席位不存在先开
2. \`intent open { title, criteria }\` —— **criteria 写不出"怎样算完成"就别开**
3. \`intent delegate { id, seat_id }\` —— 派活只有这一个入口
4. 子代理交卷后 \`intent show { id }\` 看产物，再 \`intent close { id, verdict }\`
5. 活干完才 \`org archive\`（还有未结任务时会被拒，那是故意的）

## 大型项目的最小控制面
- 先准备同项目的 active 负责人席位，再 \`org project_open { project_id, goal, owner_seat_id }\`
- \`intent open\` 带 \`project_id\`；Team 只通过 \`team_link\` 保存 root/task 引用，不复制执行状态
- 验收打回用 \`close rejected + note\`，再 \`reopen\`；取消用 \`cancelled\`，两者不许混

## 交出去的时候要带上什么
派活的首条消息由插件自动拼：**岗位卡的身份核心 + 规则 + 判据 + 席位绑定与交卷契约**。
子代理开工前必须按首条消息完成 \`org bind\`；根会话负责最终验收，执行者不能自行 close。
你不需要在 prompt 里重复这些；但**判据必须你自己写清楚**，它不会被自动生成。

## 成员卡住了怎么办
- 它应该 \`intent submit\` 在 \`result\` 里写明卡在哪，而不是静默结束
- 卡在"判据本身有问题"的，**由你决定改判据还是关闭任务**，别让它自己改判据
- **Lead 是唯一的对外出口**：成员不需要、也不该直接去找别人要东西

## 信息不足时
- 先看结构化 gaps：缺项目、缺交接、缺下一步、缺产物或缺权限；不要根据用户用了哪个词来决定行为
- 缺失信息会显著改变动作时，问一个能消除最大不确定性的具体问题；否则继续执行，不为了形式反问
- 项目交接由 Lead/owner 写，模型不编造 summary/nextAction；没有交接就如实暴露缺口

### 低信息输入：先看结构，再决定动作
1. **问进度 / 问建议**：问进度就如实汇报，问建议就给出下一步；二者都不是执行授权，不创建任务、不改文件
2. **授权继续**：active 项目有交接与 nextAction、足以安全行动时直接推进；submitted 先验收，rejected 先返工，open/delegated 先接原任务，不重复开单
3. **需要澄清**：no_project 时先问目标项目；no_handoff / no_next_action 会让动作显著分叉时，只问一个最能消除不确定性的问题；用户已给出明确新任务则按新任务推进，不为补旧交接反问
4. **停止 / 切换**：项目为 done/cancelled 不自动重开；明确新主题用 search 或新任务，不套旧 nextAction

## 收尾沉淀
- 任务验收后，把可复用的判断写成 \`remember\`（带证据边，见 \`mind-memory\`）
- 一次任务里学到的**方法**才值得升级成岗位经验（\`post:<岗位>\`），一次性的结论留在 \`project:<项目>\`
`.trim(),
  },
};

/**
 * 把技能登记进 `ctx.skills`。**只在 apply 里调一次**，异常一律吞掉但留日志：
 * 技能注册失败不该让整个插件不加载（记忆是主功能，技能是补充）。
 *
 * ⚠ **`source` 必须给**：宿主 `SkillRegistration` 的类型里它看着可省（`provider` 和 `invocation`
 * 有默认值，`source` 没有），但真正卡人的是加载期的 `validateDefinition`：
 * `if (typeof source !== 'string') throw new TypeError('loaded skill "x" source must be a string')`。
 * 少了它 → 技能**能列出来、一加载就炸**（列表走 `SkillSummary`，不跑这条校验），
 * 表现是"目录里有，点开报错"。2026-11-30 就栽在这上面一次。
 *
 * 幂等：宿主对同名运行时技能是 first-wins，重复 register 只打警告并给空 disposer。
 *
 * @param {any} ctx
 * @returns {{registered:number, reason?:string}}
 */
export function registerMindSkills(ctx) {
  let skills;
  try { skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined; } catch { skills = undefined; }
  if (!skills || typeof skills.register !== 'function') {
    // 没有技能服务（profile 没装 dsh-skill）：不假装注册成功，让目录层照旧
    return { registered: 0, reason: '宿主无 skills 服务' };
  }
  let n = 0;
  for (const [name, def] of Object.entries(SKILLS)) {
    try {
      skills.register({
        name,
        description: def.description,
        whenToUse: def.whenToUse,
        content: def.content,
        source: SKILL_SOURCE,
      });
      n += 1;
    } catch (e) {
      ctx.logger?.warn?.(`[mind] 技能注册失败 ${name}：${e?.message ?? e}`);
    }
  }
  return { registered: n };
}
