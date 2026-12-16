/**
 * 插件入口 —— 把 mind 接到宿主上。
 *
 * 这一层是**薄壳**：只做参数校验、调下层、转成宿主认识的形状。
 * 任何业务判断都不该出现在这里。
 *
 * @module mind
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';
import { openIndex, stats, catalog, scopeKey } from './db.js';
import { recall } from './recall.js';
import { MATURITY_WEIGHT } from './maturity.js';
import { registerMindSkills } from './skills.js';
import { registerBoardRoute, BOARD_PATH } from './board.js';
import { workflowTool } from './workflow.js';
import { executeBoardAction } from './board-actions.js';
import { write, setState, supersede, KINDS, SOURCE_TYPES } from './memory.js';
import {
  createEmbedder, configureEmbedder, createEmbeddingScheduler, embeddingStatus, getEmbedder,
} from './embed.js';
import { runMaintain, summarize } from './maintain.js';
import { headlines, renderHeadlines } from './headlines.js';
import { replaySession } from './replay.js';
import { sessionBlock, skillEpoch, markAllSkillRefsStale, noteSkillsSeen, liveReadiness, prepareProject, ownerReady,
  openSeat, archiveSeat, bindSeat, unbindSeat, clearSeatBinding, seatStatus } from './org.js';
import { catalogSkillResults, forgetSkillScope, requiresSkillScope, skillView } from './skill-view.js';
import { openIntent, submitIntent, closeIntent, reopenIntent, setIntentBlocked,
  getIntent, listIntents, delegateIntent, authorizeIntentRead, rollbackDelegatedIntent, INTENT_STATES } from './intents.js';
import { openProject, listProjects, closeProject, reopenProject, listProjectEvents, recordHandoff } from './projects.js';
import { writeDoc, searchDocs, getDoc, docCount } from './docs.js';
import { createDocTracker, proposeCandidate, listCandidates, markSessionDocumented } from './doc-candidates.js';
import { composeCandidateDraft } from './session-digest.js';
import { actorOf, promote, rollbackPromotion, markNotApplicable, reviewCandidates } from './promote.js';
import { turnHeadlines, visibleUserText } from './turn-context.js';
import { logAccess, accessReport, shapeCrossSeat, CROSS_SEAT_LIMIT } from './access-log.js';
import { nodeReport, pendingDecisions, NODES } from './report.js';
import { skillCandidates, draftSkill, listDrafts, exportDraft } from './skill-mine.js';
import { textOfEvent } from './doc-candidates.js';
import { linkIntentTeam, listIntentTeamLinks } from './team-links.js';
import { indexPosts, createPostCard } from './posts.js';
import { memoryHealth } from './health.js';
import { continuationContext } from './continuation.js';
import { callerIsRoot, callerSessionId } from './caller.js';
import { executeDiscussion } from './discussions.js';
import {
  discussionIntentFromMessage, discussionIntentFromPendingInbox, discussionReadOnlyGuard,
} from './discussion-readonly.js';

export const name = 'dsh-mind';
/**
 * 依赖的服务。
 *
 * ⚠ **`webServer` 必须在这里声明**：看板那条 `/mind-board/snapshot` 路由要经过它。
 * 宿主对**未 inject 的服务** `ctx.get()` 拿不到东西（这个项目栽过一次：`ctx.agent` 硬访问
 * 直接抛 `cannot get property … without inject`），所以不写 `inject` 就等于"看板永远挂不上"，
 * 而且不报错——只会静默地走 `registerBoardRoute` 的"宿主无 webServer"分支。
 *
 * 代价：没装 webserver 的 profile 里本插件**不会激活**（cordis 等依赖齐了才加载）。
 * 对桌面/Web 这两个 profile 来说 webserver 一直都在；真要跑无 web 的纯 CLI，再拆一个不依赖它的入口。
 */
export const inject = ['tools', 'webServer'];

/**
 * 索引库路径。
 *
 * 之前的写法是 `ctx.profileDir ?? process.cwd()` ——**两个都不对**：
 * - cordis 的 Context 根本没有 `profileDir` 这个属性（我编的）
 * - 退到 `process.cwd()` 会落到 dsh 进程的启动目录，不可预测
 *
 * 改成 dsh 的约定位置 `~/.dsh/mind-data/`——v1.10 的数据也在这儿，将来迁移正好对上。
 * @param {any} ctx
 * @returns {string}
 */
function dbPath(ctx) {
  if (process.env.MIND_INDEX_DB) return process.env.MIND_INDEX_DB;
  const home = process.env.DSH_HOME ?? `${homedir()}/.dsh`;
  return `${home}/mind-data/mind-index.db`;
}

/**
 * 转成宿主内容块。形状取自 `dsh-llm` 的 TextBlock：`{ type:'text', text }`。
 * @param {unknown} v
 * @returns {{type:'text', text:string}[]}
 */
function text(v) {
  return [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }];
}

/** @param {object} schema */
const out = (schema) => ({ schema, render: (_a, v) => text(v) });

/**
 * 证据边的唯一工具 schema：字符串沿用旧格式，对象显式携带证据方向。
 * 单条与批量入口共用同一份，避免模型按提示词写出边对象时被其中一道入口拒绝。
 */
const DERIVED_FROM_ITEM_SCHEMA = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        id: { type: 'string' },
        polarity: { type: 'string', enum: ['supports', 'refutes'] },
      },
      required: ['id'],
      additionalProperties: false,
    },
  ],
};

/**
 * **何时写记忆** —— 固定指令，静态文本。
 *
 * 为什么不塞进 `sessionBlock`：那个是每轮从库里算出来的**数据**，这个是**指令**；
 * 两者生命周期不同（数据每轮变，指令永远不变），混在一起会让"目录层"那份缓存假设失效。
 * 为什么不写长：越短越会被遵守；这轮只解决"该记"，不解决"怎么记好"。
 */
const EXTRACT_HINT = [
  '## 何时写记忆',
  '',
  // **元指令管整张表 → 放在表头之前，且不占 `· ` 行。**
  // 放进"情况"列表的两种读法都错：当成情况 → "我逐条判断了"成了记录理由（荒谬）；
  // 当不成情况 → 整条被略过（等于没加）。等于"前置条件写在函数体第一行，不混在 switch 分支里"。
  '逐条判断，不要对整个任务下结论——「这轮只是整理 / 核对」不是不记的理由。',
  '',
  '出现下列任一情况，用 remember 记一条（一次最多 3 条，宁少勿多）：',
  '· 用户明确表态、纠正你、或定下一个偏好',
  '· 你做了一个判断，并且**自己用检出 / 运行 / 读码验证过**（不必等用户确认）',
  '· 你发现某处说法与现状不一致（文档过期、路径不存在、接口变了）',
  '· 踩到一个可复用的坑',
  '',
  '每条必须给这些（字段名照抄，写错会被拒）：',
  '· `kind`：fact / preference / decision / lesson / method / tool（经验用 lesson）',
  '· `title`：≤60 字，自包含，不许出现「这个 / 它 / 上面说的」',
  '· `evidence`：逐字引原文，≤50 字',
  '· `ifWrong`：如果这条是错的，哪个**具体行为**会不同',
  '· `supports`：这次服务于哪些任务；不确定就给空数组（= 不服务任何任务）',
  '· `scope`：岗位级写 post:<岗位 id>；本会话私有写 seat:<项目>/<席位>',
  '· 若这条是做法（lesson / method）：尽量给 steps（步骤数组）和 precondition（什么时候用）——没有步骤的经验沉淀不出技能，只能当结论存着',
  '',
  // 总括句必须和新条目同口径：原来写"用户没表态的，都不记"，正好把上面那条
  // 「不必等用户确认」否掉（同一件事的正反两面），而总括句覆盖全部、最会被服从。
  '填不出 ifWrong 就别记。过程性细节、你的猜测、没有验证过的，都不记。',
  '',
  // ── 沉淀：从"两条观察"到"一条结论" ──
  // 为什么这一节必须存在：成熟度是**算**出来的，输入是证据边；而在加这一节之前，
  // 真库 71 条里 `derived_from` 是 **0 条** —— 也就是说三档成熟度从来没有真正升过级，
  // 「结论级会排在单次观察前面」这条排序规则只被测试证明过，没被真实数据证明过。
  // 2026-11-30 手动造了一条（两条 supports 边 → 立刻升到「结论级」并排到第一），
  // 证明机制是好的，缺的只是"模型不知道什么时候该这么写"。
  '## 什么时候把观察升级成结论',
  '单独一条观察只能是「单次观察」。当你手里**已有两条各自验证过、且指向同一判断**的观察时，',
  '不要再写第三条平行观察——用 `derivedFrom` 把它们收成一条结论（`kind` 用 lesson / method）：',
  '`derivedFrom: [{ id: "<观察A的id>", polarity: "supports" }, { id: "<观察B的id>", polarity: "supports" }]`',
  '· `derivedFrom`：证据方向写 supports（支持）或 refutes（推翻）——没有方向就不算证据',
  '· 结论的 `evidence` 仍是**逐字原文**：写你翻转的那条观察，或用户的原话',
  '· 一次失败就是负证据：观察上记 `outcome: "failure"`，指向它的结论会**自动降回**单次观察',
  '· 升级不是删除证据：支持结论的观察保持 active；只有同义重复才合并，事实被推翻时才 correct / forget。',
  '',
  '## 何时归档文档',
  '',
  '出现下列任一情况，用 `document`（op=write）存一篇：',
  '· 本轮把某个方案 / 设计 / 流程**定稿**了',
  '· 用户说「整理成文档」「写个纪要」',
  '· 目录层出现「待归档文档」提示（会话候选，用 op=candidates 看）',
  '',
  '文档放整篇正文；**不要把长文塞进 remember**。结论仍用 remember 记一条，标题指回文档。',
  '',
  '## 标题层怎么用',
  '',
  '目录段里「可能相关」每行末尾的 [i_xxx] 就是条目 id：要看正文就用 recall 的 ids 参数取，不要凭标题猜内容。',
  '标题旁的方括号是命中词——它说明这条为什么被选中，判断该不该打开时先看它。',
  '',
  '## 什么时候汇报',
  '',
  '按节点汇报，不做日报——时间到了但什么都没发生，日报就是噪声。',
  '节点：立项 / 方案定稿 / 交卷 / 验收 / 阻塞 / 结项。到节点就用 report（op=node）组装事实，把 markdown 交给用户。',
  '需要用户拍板的事（争议条目、阻塞任务）另用 report（op=pending）列出来，同样不按时间。',
  '汇报只答三件事：到哪一步、产出了什么、下一步要谁做什么。不写评价，不写计划。',
  '',
  '任务收尾时输出一行：`记忆：N 条（一句话原因）`——N 为 0 也要写。',
].join('\n');

/**
 * **接到需求先过 Lead 路由闸** —— 固定指令，静态文本。
 *
 * 为什么必须常驻在这里，而不是只写在按需加载的 `mind-workflow` 技能里：
 * 这条判断发生在任何技能被加载、任何工具被调用之前。放进技能会形成自举缺口——
 * 模型要先想到去读它，才会知道该先判活；2026-12-16 实测：一次「要不要继续推进」
 * 被直接答成自己读码、复跑全套验证并给施工清单，流程一步没进。所以入口纪律
 * 住这里（根会话每轮必见，子代理不注入），路由表 / 岗位模板等细则留在技能里按需查。
 */
const WORKFLOW_HINT = [
  '## 接到需求先过 Lead 路由闸',
  '',
  '这条对每一轮生效，先于任何读码、跑测、改动或派活；细则见技能 `mind-workflow` 与 `mind-org`。',
  '',
  '· 先判请求类型：**问进度 / 问建议**只回答，不建任务、不改文件；但答复仍按 Lead 口径：判断 → 边界与验收判据 → 承接建议 → 要用户拍板什么。**授权执行**时先看控制面（已登记的项目、交接 / nextAction、任务）：已有交接就接原任务；没有承接结构就先立项或说明缺口，不直接下场。',
  '· **默认派活**：多模块、可并行、需独立调研或评审 → 先定判据、写域、承接者，再派席位或子代理。Lead 负责契约、整合、验收，不亲自做专业取证或生产改动。',
  '· **自己做要过 M0 闸**：同时满足「单个可验收交付物、写域小且集中、强耦合硬拆不划算、无需独立调研或评审、无并行必要、低风险可逆、无写冲突」，并**先向用户写一行 M0 例外理由**；缺人 / 缺技能 / 席位没 ready 不是自己上的理由。',
  '· **先记账再动手**：开工前把计划、承接、验收判据落成账本或任务；完成带证据（命令输出 / 路径 / 读数），验收看证据、不采信自述，作者不能自评。',
  '· **禁止**：跳过判活与路由，自己先读码、复跑验证或改文件，事后补流程；产出具体方案后又顺势说「我可以接着做」。',
  '',
  '路由记录一行：`M?｜依据：…｜承接：…｜写域：…｜验收/证据：…｜回退/阻塞：…`。',
].join('\n');

/**
 * 在 session store 里找**一条现成的** `subagent/descriptor` 事件，供照抄 data 的形状。
 *
 * 为什么要它：sidebar 用 `snapshotSubagentDescriptor()`（`@deepseek-ai/dsh-subagent`）造这个事件，
 * 而那个包在模块面拿不到（v1 探针已证 `Cannot find package`）。于是"自己造"只能手搓形状=猜；
 * 而"找一条别人造好的"=照抄=零猜测。**两者成本差一个数量级，后者可能免费。**
 *
 * 只在**工具调用路径**（delegate 的探针）里跑，绝不在装配期；每个文件都 try/catch，
 * 任何一步失败都只是"没找到"，不影响主路径。
 *
 * 读法：session store 是 `<DSH_HOME>/sessions/<cwd slug>/<uuid>/session.v*.jsonl[.zstd]`，
 * `.zstd` 用 `node:zlib.zstdDecompressSync`（本机 node v26 有）。
 *
 * @param {{limit?:number, maxBytes?:number}} [opts] limit=最多看几个文件（按 mtime 新→旧）
 * @returns {{scanned:number, total:number, found?:{type:string, seq?:number,
 *   dataKeys:string[], file:string, sample:string}|null, err?:string}}
 */
export function findDescriptorSample(opts = {}) {
  const limit = opts.limit ?? 60;
  const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
  try {
    const root = process.env.DSH_HOME ?? `${homedir()}/.dsh`;
    const base = join(root, 'sessions');
    const files = [];
    const walk = (dir, depth) => {
      if (depth < 0) return;
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { walk(p, depth - 1); continue; }
        if (!/\.jsonl(\.zstd)?$/.test(e.name)) continue;
        try { files.push({ p, mtime: statSync(p).mtimeMs }); } catch { /* 读不到就跳过 */ }
      }
    };
    walk(base, 2);
    files.sort((a, b) => b.mtime - a.mtime);
    let scanned = 0;
    for (const f of files.slice(0, limit)) {
      scanned++;
      try {
        const raw = readFileSync(f.p);
        if (raw.length > maxBytes) continue;
        const text = f.p.endsWith('.zstd')
          ? zstdDecompressSync(raw).toString('utf8')
          : raw.toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.includes('subagent/descriptor')) continue;
          const ev = JSON.parse(line);
          return {
            scanned,
            total: files.length,
            found: {
              type: ev.type,
              seq: ev.seq,
              dataKeys: Object.keys(ev.data ?? {}),
              file: String(f.p).replace(/\\/g, '/').split('/sessions/')[1] ?? String(f.p),
              sample: line.slice(0, 1500),
            },
          };
        }
      } catch { /* 单文件失败不影响其他 */ }
    }
    return { scanned, total: files.length, found: null };
  } catch (e) {
    return { scanned: 0, total: 0, found: null, err: e?.message ?? String(e) };
  }
}

/**
 * 活性只做现场只读探测。没有 agents 服务或 get 失败都返回 undefined（未知），
 * 不把历史绑定判死，也不把未知冒充在线。
 * @param {{get?:(name:string)=>any}} env
 * @param {string} sessionId
 * @returns {boolean|undefined}
 */
function sessionLiveOf(env, sessionId) {
  try {
    const agents = env.get?.('agents');
    if (!agents || typeof agents.get !== 'function') return undefined;
    return agents.get(sessionId) ? true : false;
  } catch {
    return undefined;
  }
}

/**
 * 本会话的**默认视角**——「我现在在哪个项目、戴的是哪个席位」。
 *
 * 为什么需要它：`recall` 的 `projects` 一旦缺省成 `[]`，可见集就只剩 `org` + `seat:lead`；
 * 而真库里 64/70 条不在这个集合里（`project:*` 28 + `post:*` 33 + `seat:<项目>/<席位>` 3）。
 * 结果是最糟的一种：**目录层顶部写着「记忆存量（全部 scope）…」，模型一搜却是空，且不报错。**
 * 2026-11-30 真机实测：同一个查询「记忆」，不带 projects 得 0 条，带 `["repos"]` 得 3 条。
 *
 * 取值顺序（**会话 id 只认宿主**，不从 args 读）：
 * 1. `member`：本会话在 `b_seats` 里绑定的活跃席位（没有就 `lead`）
 * 2. `projects`：该席位的 `project_id` + 会话 header 里的 `cwd` 末段（git 根之前的目录名）
 * 3. 未绑席位且未显式指定视角的根会话：`lead:true`，由 viewerScopes 扩为全组织项目与岗位；
 *    未绑子会话没有这一项，显式 member/projects 也不会被自动扩宽。
 *
 * 子会话缺线索时**返回空数组而不是猜一个**：猜错的项目名 = 静默查错范围，
 * 比"只看到 org"更难发现。`status.callerSession` 能让人看出这一路是不是真拿到了会话。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {any} args2 - 宿主传给 execute 的第二个参数
 * @param {{member?:string, projects?:string[]}} args - 调用方显式给的就**不覆盖**
 * @returns {{member:string, projects:string[], auto:boolean, lead:boolean}}
 */
function projectOfCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  return cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || null;
}

function viewerOf(db, args2, args = {}) {
  const sessionId = callerSessionId(args2);
  const isRoot = callerIsRoot(args2);
  let seatMember = null;
  let seatProject = null;
  if (sessionId) {
    try {
      const row = db.prepare(
        "SELECT seat_id, project_id FROM b_seats WHERE session_id = ? AND state = 'active' ORDER BY project_id, seat_id LIMIT 1",
      ).get(sessionId);
      if (row) { seatMember = row.seat_id; seatProject = row.project_id; }
    } catch { /* 读不出来就当没绑：不猜 */ }
  }

  if (!isRoot && args.member !== undefined && args.member !== seatMember) {
    return { error: '普通子代理不能通过 member 换成其他身份；只能使用当前绑定席位' };
  }
  const member = isRoot ? (args.member ?? seatMember ?? 'lead') : (seatMember ?? 'lead');
  const cwdProject = projectOfCwd(args2?.agent?.session?.header?.cwd);
  const allowedProjects = new Set([seatProject, cwdProject].filter(Boolean));
  let projects = [];
  if (Array.isArray(args.projects)) {
    projects = [...new Set(args.projects.map((p) => String(p).trim()).filter(Boolean))];
    if (!isRoot) {
      const denied = projects.filter((p) => !allowedProjects.has(p));
      if (denied.length) {
        return { error: `当前会话不能读取项目：${denied.join(', ')}；projects 不能越过席位与 cwd 范围` };
      }
    }
  } else {
    if (seatProject) projects.push(seatProject);
    if (cwdProject && !projects.includes(cwdProject)) projects.push(cwdProject);
  }
  const lead = !seatMember && args.member === undefined && !Array.isArray(args.projects) && isRoot;
  return {
    member, projects, lead,
    auto: !Array.isArray(args.projects),
    currentProject: seatProject ?? cwdProject,
    sessionId,
  };
}

/**
 * 9 个原语。前四个实装，后四件如实标未实现。
 *
 * `env` 是**宿主的三个可选项**（都软取，拿不到也不装做有）：
 * - `get(name)`：服务软取（`agents` 只能走它——未 inject 的硬访问会抛）
 * - `log(msg)`：失败也要 log，别让 dispose 失败静默
 * - `probeDelegate(stage, message)`：真机诊断，每一次真实失败都把**阶段名**落盘
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{get?:(n:string)=>any, log?:(m:string)=>void, probeDelegate?:(s:string, m:string)=>void}} [env]
 * @returns {object[]}
 */
/**
 * 文档工具：整篇 PRD / 方案 / 纪要。
 *
 * 单独一个工具而不是塞进 `remember`：文档和断言是两种东西，
 * 塞进去会让"写一条记忆"和"存一篇文档"共用一套参数，两边都别扭。
 */
function documentTool(db) {
  return {
    name: 'document',
    description: '文档层：整篇 PRD / 方案 / 会议纪要。op=write 写入或覆盖（同 scope 同名是覆盖，不堆副本）；'
      + 'op=search 检索（空 query = 最近文档）；op=read 按 id 读全文。可见性规则与记忆相同。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['write', 'search', 'read', 'candidates'] },
        title: { type: 'string', description: 'write：文档标题（同 scope 下同名即覆盖）' },
        body: { type: 'string', description: 'write：正文（Markdown）' },
        scope: { type: 'string', description: 'write：org | project:<id> | seat:<id> | post:<id>，默认 org' },
        source_ref: { type: 'string', description: 'write：原文位置（仓库路径 / 链接）' },
        id: { type: 'string', description: 'read：文档 id' },
        query: { type: 'string', description: 'search：查询词' },
        limit: { type: 'number', description: 'search：返回条数，默认 5，上限 20' },
      },
      required: ['op'],
    },
    output: out({ type: 'object' }),
    async execute(args, args2) {
      const viewer = viewerOf(db, args2, args);
      if (viewer.error) return { ok: false, reason: viewer.error };
      try {
        if (args.op === 'write') {
          const written = writeDoc(db, {
            title: args.title, body: args.body, scope: args.scope, sourceRef: args.source_ref,
          });
          // 写了文档 → 本会话的候选自动收口，避免下一轮又被提醒。
          markSessionDocumented(db, callerSessionId(args2));
          return { ok: true, ...written };
        }
        if (args.op === 'candidates') {
          return { ok: true, candidates: listCandidates(db, { limit: args.limit }) };
        }
        if (args.op === 'read') {
          const doc = getDoc(db, { id: args.id, viewer });
          return doc ? { ok: true, doc } : { ok: false, reason: '没有这篇文档，或当前视角不可见' };
        }
        return { ok: true, ...searchDocs(db, { query: args.query ?? '', viewer, limit: args.limit }) };
      } catch (e) {
        return { ok: false, reason: e?.message ?? String(e) };
      }
    },
  };
}

/**
 * 技能沉淀：lesson/method → SKILL.md 草稿 → 确认后写入技能目录。
 */
function skillTool(db) {
  return {
    name: 'skill_mine',
    description: '技能沉淀。op=candidates 列出可沉淀的 lesson/method；op=draft 生成 SKILL.md 草稿（不写文件）；'
      + 'op=list 看草稿；op=export 确认后写入 ~/.dsh/skills/<name>/SKILL.md（已存在则拒绝覆盖）。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['candidates', 'draft', 'list', 'export'] },
        itemId: { type: 'string', description: 'draft：从哪条 lesson/method 生成' },
        id: { type: 'string', description: 'export：草稿 id' },
        status: { type: 'string', description: 'list：draft | accepted | rejected，默认 draft' },
        force: { type: 'boolean', description: 'export：覆盖已存在的文件' },
      },
      required: ['op'],
    },
    output: out({ type: 'object' }),
    async execute(args) {
      try {
        if (args.op === 'candidates') return { ok: true, candidates: skillCandidates(db) };
        if (args.op === 'draft') return draftSkill(db, { itemId: args.itemId });
        if (args.op === 'export') return exportDraft(db, { id: args.id, force: args.force === true });
        return { ok: true, drafts: listDrafts(db, { status: args.status }) };
      } catch (e) {
        return { ok: false, reason: e?.message ?? String(e) };
      }
    },
  };
}

/**
 * 节点汇报：按节点，不按时间。
 *
 * 只给 Lead 用——它是把一堆事实收成"你现在该知道什么"的那一步。
 */
function reportTool(db) {
  return {
    name: 'report',
    description: '按节点汇报：op=node（opened/design/submitted/accepted/blocked/closed）组装该节点的进展与产出；'
      + 'op=pending 列出需要人拍板的事。不做日报——没有节点就不汇报。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['node', 'pending'] },
        project: { type: 'string', description: '项目 id（op=node 必填）' },
        node: { type: 'string', enum: NODES },
        limit: { type: 'number' },
      },
      required: ['op'],
    },
    output: out({ type: 'object' }),
    async execute(args) {
      try {
        if (args.op === 'pending') return { ok: true, pending: pendingDecisions(db, { limit: args.limit }) };
        return nodeReport(db, { projectId: args.project, node: args.node, limit: args.limit });
      } catch (e) {
        return { ok: false, reason: e?.message ?? String(e) };
      }
    },
  };
}

/**
 * 升级 / 撤回 / 不适用。
 *
 * 三个动作合一个工具，因为它们都是"让知识在 scope 间移动或标记"，
 * 分开会让工具面膨胀而语义是同一件事。
 */
function promoteTool(db, env = {}) {
  return {
    name: 'promote',
    description: '把若干条提升到更宽的 scope（post 由成员自己定，project 由 owner 定，org 只有 Lead），'
      + '或撤回一次提升，或标记「这条不适用于我这个席位」。升级必须给 reason（它为什么在目标范围内通用）。',
    parameters: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['promote', 'rollback', 'not_applicable', 'review'] },
        ids: { type: 'array', items: { type: 'string' }, description: 'promote：要升级的条目' },
        target: { type: 'string', description: 'promote：post:<岗位> | project:<id> | org' },
        reason: { type: 'string', description: 'promote：为什么通用；not_applicable：为什么不适用的具体场景' },
        kind: { type: 'string', enum: KINDS },
        title: { type: 'string' },
        body: { type: 'string' },
        sourceType: { type: 'string', enum: SOURCE_TYPES },
        evidence: { type: 'string' },
        sourceRef: { type: 'string' },
        id: { type: 'string', description: 'rollback：要撤回的提升条目' },
        itemId: { type: 'string', description: 'not_applicable：哪条不适用于我' },
      },
      required: ['op'],
    },
    output: out({ type: 'object' }),
    async execute(args, args2) {
      const actor = actorOf(db, callerSessionId(args2));
      try {
        if (args.op === 'review') return { ok: true, candidates: reviewCandidates(db, { actor }) };
        if (args.op === 'rollback') {
          const result = rollbackPromotion(db, { id: args.id, reason: args.reason });
          if (result.ok) env.embed?.schedule?.(Array.isArray(result.restored) ? result.restored : []);
          return result;
        }
        if (args.op === 'not_applicable') {
          const seatId = actor.seats[0]?.seat_id ?? null;
          if (!seatId) return { ok: false, reason: '未绑定席位的会话不能标「不适用」——它是席位级信号' };
          return markNotApplicable(db, { itemId: args.itemId, seatId, reason: args.reason });
        }
        const result = promote(db, {
          ids: args.ids, target: args.target, reason: args.reason, actor,
          patch: {
            kind: args.kind, title: args.title, body: args.body,
            sourceType: args.sourceType, evidence: args.evidence, sourceRef: args.sourceRef,
          },
        });
        if (result.ok) env.embed?.schedule?.([result.id]);
        return result;
      } catch (e) {
        return { ok: false, reason: e?.message ?? String(e) };
      }
    },
  };
}

function buildTools(db, rejectMemory, hasSkills = false, indexPath = '',
  probeCaller = () => ({ callerSession: null }), env = {}) {
  return [
    {
      name: 'recall',
      description:
        '先理解用户意图，再决定是否取记忆。mode=search（默认）按 ids/query 检索；' +
        'mode=continue 取当前项目目标、未结任务与最近进度，用于“继续/接着做”。' +
        'need=false 表示无需召回。member/projects/ids 都受当前会话权限约束。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['search', 'continue'], description: 'search 默认；continue 用于项目续接' },
          need: { type: 'boolean', description: '理解后判断无需记忆时传 false' },
          projectId: { type: 'string', description: 'continue 的目标项目；缺省取当前席位或 cwd 项目' },
          reason: { type: 'string', description: '一句话说明为什么需要这次召回' },
          ids: { type: 'array', items: { type: 'string' }, description: '已知且当前视角可读的条目 id' },
          query: { type: 'string', description: '没看到想要的标题时，换个说法再查' },
          limit: { type: 'number', description: '默认 8，上限 32' },
          member: { type: 'string', description: '根 Lead 可指定其他成员视角；普通子代理不可换身份' },
          projects: { type: 'array', items: { type: 'string' }, description: '可选项目子集；普通子代理不能越过席位与 cwd 范围' },
          cross_seat: { type: 'boolean', description: '跨席位/跨项目查一次（越界要理由，会留痕）' },
          reason: { type: 'string', description: 'cross_seat 必填：为什么需要越界' },
        },
      },
      output: out({
        type: 'object',
        properties: {
          items: { type: 'array' }, tasks: { type: 'array' }, memory: { type: 'array' },
          project: { oneOf: [{ type: 'object' }, { type: 'null' }] }, projectId: { type: 'string' },
          denied: { type: 'array' }, skipped: { type: 'boolean' },
        },
      }),
      async execute(args, args2) {
        if (args.need === false) {
          return { ok: true, skipped: true, reason: args.reason ?? '当前问题不需要历史记忆' };
        }
        const viewer = viewerOf(db, args2, args);
        if (viewer.error) return { ok: false, reason: viewer.error };
        if (args.mode === 'continue') {
          const projectId = String(args.projectId ?? viewer.currentProject ?? '').trim();
          if (!projectId) return { ok: false, reason: 'continue 需要 projectId，或当前席位/cwd 项目线索' };
          if (!viewer.lead && !viewer.projects.includes(projectId)) {
            return { ok: false, reason: `当前会话不能续接项目 ${projectId}` };
          }
          const context = continuationContext(db, { projectId, limit: args.limit });
          if (!context.ok) return context;
          // P3 的任务读域不能因 continue 旁路失效；项目记忆已经过 viewer.projects 约束。
          const readable = listIntents(db, {
            callerIsLead: callerIsRoot(args2), callerSessionId: callerSessionId(args2),
          });
          const readableIds = new Set(readable.map((task) => task.id));
          context.tasks = context.tasks.filter((task) => readableIds.has(task.id));
          return { ...context, mode: 'continue', ...(args.reason ? { reason: args.reason } : {}) };
        }

        // **权重的另一维在 `kinds` 的名字里**：每一项必须带 `kind`，否则 `weightTable` 整批作废。
        const kinds = KINDS.flatMap((kind) => Object.entries(MATURITY_WEIGHT)
          .map(([stage, weight]) => ({ kind, stage, weight })));
        // 语义通道：只有在配了 provider **且**这次是查询（不是按 id 取）时才算向量。
        // 失败返回 null ⇒ 这次召回退回词面、不抛错；错误写入日志与 status.embedding.lastError。
        const embedder = getEmbedder();
        const queryVector = embedder && args.query ? await embedder.embedOne(args.query) : null;
        if (embedder && args.query && !queryVector) {
          env.log?.('[mind] 查询向量生成失败，本次召回退回词面');
        }
        // 跨席位：越界不是禁止，但要理由、要留痕。授权面不因它放宽——只是把可见集扩到全部。
        let scopedViewer = viewer;
        if (args.cross_seat) {
          if (!String(args.reason ?? '').trim()) {
            return { ok: false, reason: 'cross_seat 需要 reason：为什么必须越界查' };
          }
          scopedViewer = { ...viewer, lead: true, projects: [] };
        }
        const result = recall(db, {
          ids: args.ids,
          query: args.query,
          // 跨席位只取 5 条：能发现，不淹没
          limit: args.cross_seat ? Math.min(Number(args.limit) || CROSS_SEAT_LIMIT, CROSS_SEAT_LIMIT) : args.limit,
          viewer: scopedViewer,
          enforceScope: true,
          kinds,
          ...(queryVector ? { queryVector } : {}),
        });
        // 台账：只记真正命中的条目；跨席位单列 via，供审计。
        if (result?.items?.length) {
          logAccess(db, {
            itemIds: result.items.map((x) => x.id),
            seatId: viewer.member ?? null,
            sessionId: callerSessionId(args2),
            via: args.cross_seat ? 'cross-seat' : 'recall',
          });
        }
        return {
          ok: true, mode: 'search', ...result,
          // 跨席位只回标题：正文要看得按 id 再取一次
          ...(args.cross_seat ? {
            items: shapeCrossSeat(result.items),
            note: '跨席位查询只回标题；正文请按 id 再 recall',
          } : {}),
          ...(args.reason ? { reason: args.reason } : {}),
        };
      },
    },

    {
      name: 'remember',
      description:
        '记住一条。必须有 evidence（逐字摘录 ≤50 字）；长定位放 sourceRef。' +
        'supports 要显式给（可为空数组）——空数组表示不服务任何任务。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: KINDS },
          title: { type: 'string', description: '一行 ≤60 字，必须自包含（不许"这个""它"）' },
          body: { type: 'string', description: '正文，可省' },
          sourceType: { type: 'string', enum: SOURCE_TYPES },
          evidence: { type: 'string', description: '逐字原文，≤50 字' },
          ifWrong: {
            type: 'string',
            description: '反事实，必填：这条若是错的，哪个**具体行为**会不同。'
              + '填不出这一句，说明这条大概率不重要，那就别记。',
          },
          sourceRef: { type: 'string', description: '定位：文件路径 / 命令 / URL' },
          scope: { type: 'string', description: 'org | project:x | seat:x:y | post:<post_id>（lesson 必填，岗位级）' },
          owner: { type: 'string' },
          pinned: {
            type: 'boolean',
            description: '用户明确说"这条别忘 / 很重要 / 钉住"时才给 true。'
              + '钉住的条目会在标题层「你钉住的」里一直出现，不按时间淘汰。',
          },
          supports: { type: 'array', items: { type: 'string' } },
          derivedFrom: { type: 'array', items: DERIVED_FROM_ITEM_SCHEMA },
          outcome: { type: 'string', enum: ['success', 'failure', 'corrected'] },
          precondition: { type: 'string' },
          exception: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          toolVersion: { type: 'string' },
          items: {
            type: 'array',
            description: '批量写入（对话内提炼用）：一次报 1–8 条。逐条写、逐条报，'
              + '**不做整批回滚**——一条烂数据不该杀掉其余几条。',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: KINDS },
                title: { type: 'string' },
                claim: { type: 'string', description: 'title 的别名（旧叫法）' },
                body: { type: 'string' },
                sourceType: { type: 'string', enum: SOURCE_TYPES },
                evidence: { type: 'string' },
                ifWrong: { type: 'string' },
                sourceRef: { type: 'string' },
                scope: { type: 'string' },
                scopeKind: { type: 'string', description: 'org | project | seat（旧叫法）' },
                scopeId: { type: 'string' },
                pinned: { type: 'boolean', description: '同单条：用户明确说"别忘"时才给 true' },
                supports: { type: 'array', items: { type: 'string' } },
                derivedFrom: { type: 'array', items: DERIVED_FROM_ITEM_SCHEMA },
                outcome: { type: 'string', enum: ['success', 'failure', 'corrected'] },
              },
            },
          },
        },
        // 不设 required：单条与批量二选一，逐条校验由 write() 负责（唯一权威）
        required: [],
      },
      output: out({
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          results: { type: 'array' },
          summary: { type: 'object' },
        },
      }),
      async execute(args) {
        if (Array.isArray(args.items)) {
          const result = writeBatch(db, args.items, rejectMemory);
          env.embed?.schedule?.(result.results.filter((r) => r.ok).map((r) => r.id));
          return result;
        }
        const result = write(db, args);
        if (result.ok) env.embed?.schedule?.([result.id]);
        return result;
      },
    },

    {
      name: 'forget',
      description: '退役一条：不再召回，但记录保留、可随时恢复。不做物理删除。',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      output: out({ type: 'object', properties: { ok: { type: 'boolean' } } }),
      async execute(args) {
        return setState(db, args.id, 'retired');
      },
    },

    {
      name: 'correct',
      description: '更正一条：旧条转 superseded，新条记录它取代了谁。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '被更正的旧条' },
          kind: { type: 'string', enum: KINDS },
          title: { type: 'string' },
          sourceType: { type: 'string', enum: SOURCE_TYPES },
          evidence: { type: 'string' },
          sourceRef: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['id', 'kind', 'title', 'sourceType', 'evidence'],
      },
      output: out({ type: 'object', properties: { ok: { type: 'boolean' }, id: { type: 'string' } } }),
      async execute(args) {
        const { id, ...patch } = args;
        const result = supersede(db, id, patch);
        if (result.ok) env.embed?.schedule?.([result.id]);
        return result;
      },
    },

    {
      name: 'status',
      description: '自检：存量、分布、索引健康，以及重复/证据/争议/零命中等只读体检；返回实际打开的库文件。',
      parameters: { type: 'object', properties: {} },
      output: out({ type: 'object', properties: { items: { type: 'number' }, embedding: { type: 'object' } } }),
      async execute(args, args2) {
        // `db` = 真的打开了哪个文件。dbPath() 有三级回退（MIND_INDEX_DB → DSH_HOME → 默认），
        // 回退结果必须可见，否则"我查的库 = 插件读的库"只能靠猜。
        // `callerSession` = 工具执行时能看到的调用方会话；null 表示这一路拿不到（不猜）。
        const { callerSession } = probeCaller(args2);
        // **现场取**服务面（`apply()` 那一拍取太早：`async [Service.init]()` 还没跑完）。
        // 只写 host-probe.json，返回值不变。
        env.probeServicesLive?.();
        // 顺手：离线会话取不取得到 live agent（只测 get，**不真发 followup**）
        env.probeOfflineAgent?.();
        return {
          ok: true, ...stats(db), catalog: catalog(db), db: indexPath, callerSession,
          health: memoryHealth(db),
          // 访问台账：被多个席位看过的条目，是升级/降级最硬的证据
          access: accessReport(db),
          // 语义通道当前进程状态：启用/模型/缺向量条数/最近错误（不落库）
          embedding: embeddingStatus(db, getEmbedder()),
        };
      },
    },

    {
      name: 'discussion',
      description: 'Project 讨论区：list 按 after=seq 增量读取统一时间线；post 由根 Lead/当前用户发讨论；'
        + 'reply 显式指定本项目 ready 席位，经 intent open/delegate 产生一次真实只读回复；'
        + 'reply 可用 seat_ids 一次派给多个 ready 席位，每个席位各自一个任务与一条 dispatch，同 seq+同席位重放返回 existing。'
        + '回复由 submit 自动投影为 receipt，成员不得手工选择回执类型或另发群聊。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'post', 'reply'] },
          project_id: { type: 'string' },
          after: { type: 'number', description: 'list 用：只取 seq 严格大于此值的条目，默认 0' },
          limit: { type: 'number', description: 'list 用：1…200，默认 200' },
          body: { type: 'string', description: 'post 用：讨论正文；不是 receipt 类型' },
          client_id: { type: 'string', description: 'post 可选用：UI 重试幂等键' },
          seq: { type: 'number', description: 'reply 用：要回复的 discussion seq' },
          seat_id: { type: 'string', description: 'reply 用：本项目单个 ready 席位；绝不随机选择' },
          seat_ids: {
            type: 'array', items: { type: 'string' },
            description: 'reply 可选用：一次派给多个本项目 ready 席位；与 seat_id 互斥，任一席位不合格则整批拒发',
          },
        },
        required: ['action', 'project_id'],
      },
      output: out({
        type: 'object',
        properties: {
          ok: { type: 'boolean' }, action: { type: 'string' },
          projectId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          entries: { type: 'array' }, nextAfter: { type: 'number' }, hasMore: { type: 'boolean' },
          entry: { oneOf: [{ type: 'object' }, { type: 'null' }] }, reason: { type: 'string' },
          multi: { type: 'boolean' }, seatIds: { type: 'array' }, results: { type: 'array' },
        },
      }),
      async execute(args = {}, args2) {
        return executeDiscussion(db, args, env, args2);
      },
    },

    // 岗位与席位：工具面是**唯一的生产端**（宿主不发 mind/seat-opened 时，这是唯一的路）。
    // 写入只走 openSeat / archiveSeat / setSkillRefs——和事件路径同一批函数，不另写 SQL。
    {
      name: 'org',
        description: '组织与项目：post_create 按模板创建成员卡并立即重扫（仅根 Lead）；project_bootstrap 一步补齐项目、岗位卡（缺时可建）、负责人席位与 M2 立项（仅根 Lead）；open/archive/bind/unbind/list/reindex 管理席位；reindex 立即重扫岗位卡（仅同一 Lead 的根会话窗口）；'
        + 'project_open/project_list/project_close/project_reopen/project_events/project_handoff 管理项目目标、负责人、状态、历史与交接。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
        enum: ['post_create', 'project_bootstrap', 'open', 'archive', 'bind', 'unbind', 'list', 'reindex', 'project_open', 'project_list',
          'project_close', 'project_reopen', 'project_events', 'project_handoff'],
          },
          seat_id: { type: 'string' },
        owner_seat_id: { type: 'string', description: 'project_open / project_bootstrap 用：同项目 active 且岗位和有效技能现场核验就绪的负责人席位' },
          goal: { type: 'string', description: 'project_open 用：项目要达成的结果' },
          verdict: { type: 'string', enum: ['done', 'cancelled'], description: 'project_close 用' },
          note: { type: 'string', description: 'project_close 用：可选关闭说明，写入项目历史' },
          reason: { type: 'string', description: 'project_reopen 用：热修复/恢复原因，必填并写入项目历史' },
          state: {
            type: 'string', enum: ['active', 'done', 'cancelled', 'all'],
            description: 'project_list 用：默认 active；all 包含历史项目',
          },
          id: { type: 'string', description: '子代理绑定用：被派 intent 的 id' },
          token: { type: 'string', description: '子代理绑定用：首条消息注入的一次性任务凭据' },
          post_id: { type: 'string', description: '岗位/成员卡 id（kebab-case）；post_create 用' },
          name: { type: 'string', description: 'post_create 用：岗位名（人话）' },
          identity: { type: 'string', description: 'post_create 用：身份核心，三句话以内（我是谁 / 专业价值 / 不做什么）' },
          rules: {
            oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
            description: 'post_create 用：作业规则（每条能被外部检查；字符串或规则数组）',
          },
          skills: {
            type: 'array', items: { type: 'string' },
            description: 'post_create 用：引用的技能 id 列表（只存 id；解析与待复验由扫描器负责）',
          },
          project_id: { type: 'string' },
          summary: { type: 'string', description: 'project_handoff 用：当前完成状态与已验证结论' },
          next_action: { type: 'string', description: 'project_handoff 用：下一次续接可直接推进的动作' },
          source_ref: { type: 'string', description: 'project_handoff 用：交接对应的提交/文件/命令定位' },
          contract: {
            type: 'object',
            description: 'project_handoff 用：五段交接契约（给哪段存哪段，全空等于没给）',
            properties: {
              decision: { type: 'string', description: '这一棒定下来的关键决策' },
              assumptions: { type: 'array', items: { type: 'string' }, description: '依赖的假设' },
              openQuestions: { type: 'array', items: { type: 'string' }, description: '还没定的问题' },
              risks: { type: 'array', items: { type: 'string' }, description: '风险与缓解' },
              impactScope: { type: 'string', description: '影响面：模块/接口/数据/用户' },
            },
          },
          roles: { type: 'array', items: { type: 'string' } },
        },
        required: ['action'],
      },
      output: out({ type: 'object', properties: { action: { type: 'string' } } }),
      async execute(args = {}, args2) {
        const a = args ?? {};
        if (['post_create', 'project_bootstrap', 'open', 'archive'].includes(a.action) && !callerIsRoot(args2)) {
          return {
            ok: false,
            action: a.action,
            ...(a.seat_id ? { seat_id: a.seat_id } : {}),
            ...(a.post_id ? { post_id: a.post_id } : {}),
            reason: `org ${a.action} 只允许有宿主会话身份的根 Lead；子代理与缺少会话身份的调用均被拒绝`,
          };
        }
        if (a.action === 'post_create') {
          try {
            const r = await createPostCard(db, {
              post_id: a.post_id, name: a.name, identity: a.identity, rules: a.rules, skills: a.skills,
            }, { skills: skillView(env, args2) });
            return { action: 'post_create', ...r };
          } catch (e) {
            return { ok: false, action: 'post_create', post_id: a.post_id ?? null, reason: e?.message ?? String(e) };
          }
        }
        if (a.action === 'project_bootstrap') {
          try {
            const pid = String(a.project_id ?? '').trim();
            const seatId = String(a.owner_seat_id ?? '').trim();
            const goal = String(a.goal ?? '').trim();
            if (!pid || !seatId || !goal) {
              return { ok: false, action: 'project_bootstrap', reason: 'project_bootstrap 需要 project_id、owner_seat_id 与 goal' };
            }
            const existingProject = db.prepare('SELECT goal, owner_seat_id FROM b_projects WHERE project_id = ?').get(pid);
            if (existingProject && (existingProject.goal !== goal || existingProject.owner_seat_id !== seatId)) {
              throw new Error(`项目 ${pid} 已存在且目标或负责人不同，不能通过 bootstrap 覆盖`);
            }
            const existingSeat = db.prepare('SELECT post_id, project_id, state FROM b_seats WHERE seat_id = ?').get(seatId);
            if (existingSeat && existingSeat.state !== 'active') throw new Error(`负责人席位 ${seatId} 已归档；请先用 org open 恢复席位`);
            if (existingSeat && existingSeat.project_id !== pid) {
              return { ok: false, action: 'project_bootstrap', project_id: pid, reason: `负责人席位 ${seatId} 已属于项目 ${existingSeat.project_id}，拒绝挪项目` };
            }
            if (existingSeat && a.post_id && String(a.post_id).trim() && String(a.post_id).trim() !== existingSeat.post_id) {
              return { ok: false, action: 'project_bootstrap', project_id: pid, reason: `负责人席位 ${seatId} 已存在但岗位是 ${existingSeat.post_id}，与传入 post_id=${a.post_id} 不一致` };
            }
            const postId = String(a.post_id ?? existingSeat?.post_id ?? '').trim();
            let postCreated = false;
            if (!existingSeat) {
              if (!postId) return { ok: false, action: 'project_bootstrap', project_id: pid, reason: '负责人席位不存在时需要 post_id（可同时提供 name/identity/rules 新建岗位卡）' };
              let postRow = null;
              try { postRow = db.prepare('SELECT post_id, status FROM b_posts WHERE post_id = ?').get(postId); } catch { /* ignore */ }
              if (!postRow) {
                if (!a.name || !a.identity || !a.rules) {
                  return { ok: false, action: 'project_bootstrap', project_id: pid, post_id: postId, reason: `岗位卡 ${postId} 尚未登记；请提供 name、identity、rules 让 bootstrap 按模板创建，或先 org post_create` };
                }
                const made = await createPostCard(db, {
                  post_id: postId, name: a.name, identity: a.identity, rules: a.rules, skills: a.skills,
                }, { skills: skillView(env, args2) });
                if (!made.ok) return { action: 'project_bootstrap', ...made };
                postCreated = true;
              }
            }
            try {
              if (!existingSeat) openSeat(db, { seat_id: seatId, post_id: postId, project_id: pid, roles: a.roles ?? [] });
            } catch (e) {
              return { ok: false, action: 'project_bootstrap', project_id: pid, reason: `开负责人席位失败：${e?.message ?? e}` };
            }
            prepareProject(db, pid, seatId);
            const project = openProject(db, { project_id: pid, goal, owner_seat_id: seatId,
              readiness: await liveReadiness(db, env, args2, { seatIds: [seatId] }), actor_session_id: callerSessionId(args2) });
            return {
              ok: true, action: 'project_bootstrap', project_id: pid,
              postCreated, post_id: postId,
              seat: { seat_id: seatId, post_id: postId, project_id: pid, state: 'active', existed: Boolean(existingSeat) },
              project,
            };
          } catch (e) {
            return { ok: false, action: 'project_bootstrap', project_id: a.project_id ?? null, reason: e?.message ?? String(e) };
          }
        }
        if (a.action === 'bind') {
          if (!a.seat_id) return { ok: false, action: 'bind', reason: 'bind 需要 seat_id' };
          // **会话 id 只认宿主**：调用方在 args 里传 sessionId / session_id 一律不读
          // ——"谁戴了这顶帽子"是副作用，不是声明。
          const sessionId = callerSessionId(args2);
          if (!sessionId) {
            return { ok: false, action: 'bind', seat_id: a.seat_id, reason: '宿主未提供调用方会话 id' };
          }
          const lead = callerIsRoot(args2);
          if (!lead) {
            // 子代理不能凭 seat_id 冒领岗位：必须证明这就是自己收到的那份派活。
            if (!a.id || !a.token) {
              return {
                ok: false, action: 'bind', seat_id: a.seat_id,
                reason: '子代理绑定必须同时提供被派任务的 id 与 token；根会话可直接绑定',
              };
            }
            const grant = db.prepare(
              "SELECT submit_token FROM b_intents WHERE id = ? AND seat_id = ? AND state = 'delegated'",
            ).get(a.id, a.seat_id);
            if (!grant || !grant.submit_token || String(a.token) !== String(grant.submit_token)) {
              return {
                ok: false, action: 'bind', seat_id: a.seat_id,
                reason: `绑定授权失败：任务 ${a.id}、席位 ${a.seat_id} 与 token 不匹配，或任务不在 delegated 状态`,
              };
            }
          }
          try {
            db.exec('BEGIN IMMEDIATE');
            const bound = bindSeat(db, { seat_id: a.seat_id, sessionId });
            if (!lead) {
              // 官方 subagent 回执不含 child id；成功绑定时由宿主真实会话补齐历史关系。
              // 讨论 guard 的重载/冷恢复也复用这条关系，不另建一张映射表。
              db.prepare(`
                UPDATE b_intents SET child_session_id = ?
                WHERE id = ? AND seat_id = ? AND state = 'delegated'
              `).run(sessionId, a.id, a.seat_id);
            }
            db.exec('COMMIT');
            return { ok: true, action: 'bind', bindAuth: lead ? 'lead' : 'token', ...bound };
          } catch (e) {
            try { db.exec('ROLLBACK'); } catch { /* 保留绑定异常 */ }
            return { ok: false, action: 'bind', seat_id: a.seat_id, reason: e.message };
          }
        }
        if (a.action === 'unbind') {
          if (!a.seat_id) return { ok: false, action: 'unbind', reason: 'unbind 需要 seat_id' };
          try {
            return {
              action: 'unbind',
              ...unbindSeat(db, {
                seatId: a.seat_id,
                sessionId: callerSessionId(args2),
                callerIsLead: callerIsRoot(args2),
              }),
            };
          } catch (e) {
            return { ok: false, action: 'unbind', seat_id: a.seat_id, reason: e.message };
          }
        }
        if (a.action === 'reindex') {
          if (!callerIsRoot(args2)) {
            return { ok: false, action: 'reindex', reason: '岗位卡重索引只允许同一 Lead 的根会话窗口' };
          }
          try {
            const r = await indexPosts(db, { skills: skillView(env, args2) });
            // indexPosts.ok 是数字计数，展开必须先于 ok:true，否则会把成功状态覆盖成数字。
            return { ...r, ok: true, action: 'reindex' };
          } catch (e) {
            return { ok: false, action: 'reindex', reason: e.message };
          }
        }
        if (a.action === 'project_handoff') {
          try {
            const result = recordHandoff(db, {
              projectId: a.project_id,
              summary: a.summary,
              nextAction: a.next_action,
              sourceRef: a.source_ref,
              contract: a.contract,
              callerIsLead: callerIsRoot(args2),
              actorSessionId: callerSessionId(args2),
            });
            return { action: a.action, ...result };
          } catch (e) {
            return { ok: false, action: a.action, projectId: a.project_id ?? null, reason: e.message };
          }
        }
        if (a.action === 'project_events') {
          try {
            return { ok: true, action: a.action, projectId: a.project_id, events: listProjectEvents(db, a.project_id) };
          } catch (e) {
            return { ok: false, action: a.action, projectId: a.project_id ?? null, reason: e.message };
          }
        }
        if (a.action === 'project_list') {
          const projects = listProjects(db, { state: a.state });
          const view = await liveReadiness(db, env, args2, { seatIds: projects.map(p => p.owner) });
          const seats = seatStatus(db, view);
          return { ok: true, action: a.action, projects: projects.map(p => ({ ...p, ownerReady: ownerReady(p, seats) })) };
        }
        if (['project_open', 'project_close', 'project_reopen'].includes(a.action)) {
          if (!callerIsRoot(args2)) {
            return { ok: false, action: a.action, reason: '项目开立与关闭只允许当前根会话 Lead' };
          }
          try {
            if (a.action === 'project_open') {
              if (a.project_id && a.owner_seat_id && a.goal?.trim()) prepareProject(db, a.project_id.trim(), a.owner_seat_id.trim());
              return {
                ok: true, action: a.action,
                ...openProject(db, {
                  project_id: a.project_id, goal: a.goal, owner_seat_id: a.owner_seat_id,
                  readiness: await liveReadiness(db, env, args2, { seatIds: [a.owner_seat_id] }),
                  actor_session_id: callerSessionId(args2),
                }),
              };
            }
            if (a.action === 'project_reopen') {
              return {
                ok: true, action: a.action,
                ...reopenProject(db, {
                  project_id: a.project_id, reason: a.reason,
                  readiness: await liveReadiness(db, env, args2, { projectId: a.project_id }),
                  actor_session_id: callerSessionId(args2),
                }),
              };
            }
            return {
              ok: true, action: a.action,
              ...closeProject(db, {
                project_id: a.project_id, verdict: a.verdict, note: a.note,
                actor_session_id: callerSessionId(args2),
              }),
            };
          } catch (e) {
            return { ok: false, action: a.action, projectId: a.project_id ?? null, reason: e.message };
          }
        }
        if (a.action === 'open') {
          try {
            openSeat(db, { seat_id: a.seat_id, post_id: a.post_id, project_id: a.project_id, roles: a.roles ?? [] });
            if (env.get?.('skills')?.snapshot) await liveReadiness(db, env, args2, { seatIds: [a.seat_id] });
          } catch (e) {
            return { ok: false, action: 'open', reason: e.message };   // 缺参 = 响亮，不建半条
          }
          // 开席位是准备动作，允许待修复；立项和派单另做现场核验。
          return { ok: true, action: 'open', seat_id: a.seat_id };
        }
        if (a.action === 'archive') {
          if (!a.seat_id) return { ok: false, action: 'archive', reason: 'archive 需要 seat_id' };
          try {
            const r = archiveSeat(db, a.seat_id);
            return { ok: r.ok, action: 'archive', seat_id: a.seat_id, ...(r.ok ? {} : { reason: '席位不存在，什么都没改' }) };
          } catch (e) {
            // **闸**：席位名下还有未结任务 → 拒绝归档（理由里带条数，人当场能决定转派还是 abandoned）
            return { ok: false, action: 'archive', seat_id: a.seat_id, reason: e.message };
          }
        }
        if (a.action === 'list') {
          const view = env.get?.('skills') && requiresSkillScope(env, args2) ? await liveReadiness(db, env, args2) : null;
          return {
            ok: true, action: 'list',
            seats: seatStatus(db, {
              hasSkills: Boolean(env.get?.('skills')),
              ...view,
              isSessionLive: (id) => sessionLiveOf(env, id),
            }),
          };
        }
        return {
          ok: false,
          reason: `未知 action：${a.action}（岗位卡 post_create；席位 open/archive/bind/unbind/list/reindex；项目 project_open/project_list/project_close/project_reopen/project_events/project_handoff）`,
        };
      },
    },

    // 任务载体：开 / 派活 / 交卷 / 列表。
    // **`state = 'delegated'` 只由 delegate 这一跳写**（一个状态只有一个写入点）：
    // 顺序是「先写库再叫醒」——叫醒成功而库没写，子代理交卷时会找不到任务。
    {
      name: 'intent',
      description: '项目工作单：open/delegate/submit；Lead 可 close 全部合法状态，项目 owner 可验收/拒收本项目成员提交；'
        + 'rejected 后由 Lead reopen；block/unblock 记控制面阻塞；team_link/team_links 只登记一对多 Team 引用；'
        + 'show 返回判据、当前交卷与全部 attempts。提交授权为派生会话、责任席位、项目负责人或 token。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['open', 'delegate', 'submit', 'close', 'reopen', 'block', 'unblock',
              'team_link', 'team_links', 'show', 'list'],
          },
          title: { type: 'string', description: 'open 用：一行说清要做什么' },
          criteria: { type: 'string', description: 'open 用，必填：怎样算完成（写不出就不许开）' },
          project_id: { type: 'string', description: 'open 用：可选，所属 active Project；delegate 时校验/继承席位项目' },
          seat_id: { type: 'string', description: 'delegate 用：派给哪个席位（须已 open 且未归档）' },
          note: { type: 'string', description: 'close rejected 用：验收打回意见，必填并写入当前 attempt' },
          reason: { type: 'string', description: 'block 用：控制面阻塞原因；unblock 不需要' },
          team_root_id: { type: 'string', description: 'team_link 用：Team 所在根 Session id' },
          team_task_id: { type: 'string', description: 'team_link 用：该 root 内的 Team task id' },
          id: { type: 'string', description: 'delegate / submit / close / show 用：任务 id' },
          result: { type: 'string', description: 'submit 用：产物引用或结论；卡住了也要写明卡在哪' },
          artifacts: {
            type: 'array',
            description: 'submit 用（可省）：交付物清单，一条交付物一行。'
              + '**ref 必须能直接打开**（路径 / 命令 / URL）；note 用一句话说明它对应哪条判据。'
              + '不登记 ≠ 没有产物，只等于"没登记"。',
            items: {
              type: 'object',
              properties: {
                ref: { type: 'string', description: '定位：文件路径 / 命令 / URL' },
                kind: { type: 'string', description: 'file | commit | url | other（缺省 other）' },
                note: { type: 'string', description: '一句话：这份产物怎么对应判据' },
              },
              required: ['ref'],
            },
          },
          token: { type: 'string', description: 'submit 备路：派发时注入的一次性凭据（仅 delegated 时有效）' },
          verdict: {
            type: 'string', enum: ['done', 'rejected', 'cancelled'],
            description: 'close 用：done/rejected 仅 submitted；cancelled 仅 open/delegated/rejected',
          },
          state: { type: 'string', enum: INTENT_STATES, description: 'list 用：只看某一状态' },
        },
        required: ['action'],
      },
      output: out({ type: 'object', properties: { action: { type: 'string' } } }),
      async execute(args = {}, args2) {
        const a = args ?? {};
        const caller = { callerIsLead: callerIsRoot(args2), callerSessionId: callerSessionId(args2) };
        // intent 错误回执：缺失的 id（undefined）不写入，避免宿主 render 前拒绝非 lossless JSON；提供过的 id 原样保留。
        const errorReceipt = (action, id, reason) => ({ ok: false, action, ...(id === undefined ? {} : { id }), reason });
        if (a.action === 'open') {
          try {
            return {
              action: 'open',
              ...openIntent(db, {
                title: a.title, criteria: a.criteria, projectId: a.project_id, ...caller,
                readiness: a.project_id && caller.callerIsLead ? await liveReadiness(db, env, args2, { projectId: a.project_id }) : undefined,
              }),
            };
          } catch (e) {
            return { ok: false, action: 'open', reason: e.message };
          }
        }
        if (a.action === 'delegate') {
          try {
            return {
              action: 'delegate',
              ...await delegateIntent(db, {
                id: a.id,
                seatId: a.seat_id,
                // 父会话与根 Lead 身份只从第二参读：args 里传的不采信
                callerSession: caller.callerSessionId,
                callerIsLead: caller.callerIsLead,
                readiness: caller.callerIsLead ? await liveReadiness(db, env, args2, { intentId: a.id, seatIds: [a.seat_id] }) : undefined,
                // 技能服务可能晚于插件加载，派活这一刻现场探测；blocked 判定不使用启动时旧快照。
                hasSkills: Boolean(env.get?.('skills')),
                // **走官方 `subagent` 工具**，不再自己 `agents.create`（手搓的必然缺 cwd）
                tools: env.get?.('tools'),
                exec: args2 ?? {},
                // 每一次真实失败都带**阶段名**落盘：真机第一次派活就是我们的探针
                onFail: (stage, message) => env.probeDelegate?.(stage, message),
                // 回执**形状**落盘（含 idPath）：下一次要扩 id 候选时靠实测，不再猜一轮
                probeResult: (payload) => env.probeDelegateResult?.(payload),
                // 把服务原型面落盘（只写 host-probe.json，不进模型可见字段）
                probeApi: (handles) => env.probeApi?.(handles),
                log: (m) => env.log?.(m),
              }),
            };
          } catch (e) {
            return errorReceipt('delegate', a.id, e.message);
          }
        }
        if (a.action === 'submit') {
          try {
            // 主路的会话 id **只从第二参读**：args 里传 sessionId 也不采信——调用方碰不到它
            return {
              action: 'submit',
              ...submitIntent(db, {
                id: a.id, result: a.result, token: a.token, callerSessionId: caller.callerSessionId,
                artifacts: a.artifacts,
                // 探针入参（**只传不判**）：交卷方会话的 header 形状，用来判"主路能不能当场恢复"
                callerSessionHeader: (() => { try { return args2?.agent?.session?.header ?? null; } catch { return null; } })(),
                probeHeader: (header) => env.probeSubmitHeader?.(header),
              }),
            };
          } catch (e) {
            return errorReceipt('submit', a.id, e.message);
          }
        }
        if (a.action === 'reopen') {
          try {
            return {
              ok: true, action: 'reopen',
              ...reopenIntent(db, { id: a.id, callerIsLead: caller.callerIsLead,
                readiness: caller.callerIsLead ? await liveReadiness(db, env, args2, { intentId: a.id }) : undefined }),
            };
          } catch (e) {
            return errorReceipt('reopen', a.id, e.message);
          }
        }
        if (a.action === 'block' || a.action === 'unblock') {
          try {
            return {
              ok: true, action: a.action,
              ...setIntentBlocked(db, {
                id: a.id, blocked: a.action === 'block', reason: a.reason,
                callerIsLead: caller.callerIsLead,
              }),
            };
          } catch (e) {
            return errorReceipt(a.action, a.id, e.message);
          }
        }
        if (a.action === 'team_links') {
          try {
            const access = authorizeIntentRead(db, a.id, caller);
            if (!access.ok) return { action: a.action, ...access };
            return { ok: true, action: a.action, id: a.id, links: listIntentTeamLinks(db, a.id) };
          } catch (e) {
            return errorReceipt(a.action, a.id, e.message);
          }
        }
        if (a.action === 'team_link') {
          if (!callerIsRoot(args2)) {
            return errorReceipt(a.action, a.id, 'Team 引用关联只允许当前根会话 Lead');
          }
          try {
            return {
              ok: true, action: a.action,
              ...linkIntentTeam(db, {
                intent_id: a.id, team_root_id: a.team_root_id, team_task_id: a.team_task_id,
              }),
            };
          } catch (e) {
            return errorReceipt(a.action, a.id, e.message);
          }
        }
        if (a.action === 'show') {
          try {
            return { action: 'show', ...getIntent(db, a.id, caller) };
          } catch (e) {
            return errorReceipt('show', a.id, e.message);
          }
        }
        if (a.action === 'close') {
          try {
            return {
              action: 'close',
              ...closeIntent(db, {
                id: a.id, verdict: a.verdict, note: a.note,
                callerSessionId: caller.callerSessionId, callerIsLead: caller.callerIsLead,
              }),
            };
          } catch (e) {
            return errorReceipt('close', a.id, e.message);
          }
        }
        if (a.action === 'list') {
          try {
            return { ok: true, action: 'list', intents: listIntents(db, { state: a.state, ...caller }) };
          } catch (e) {
            return { ok: false, action: 'list', reason: e.message };
          }
        }
        return {
          ok: false,
          reason: `未知 action：${a.action}（open/delegate/submit/close/reopen/block/unblock/team_link/team_links/show/list）`,
        };
      },
    },

    // 产物登记**已经做了**，但入口是 `intent { action: 'submit', artifacts: [...] }`。
    // 不在这里开第二个入口（同一个动作两个入口 = 两套实现，谁生效又是靠读代码才知道的事）。
    // 这个空壳只负责把调用者指对地方：**不许再说"未实现"**，那是假话。
    {
      name: 'artifact',
      description:
        '产物登记已并入 intent：交卷时传 intent { action: "submit", id, result, artifacts: [{ ref, kind, note }] }；' +
        '要回看某任务的产物与结论，用 intent { action: "show", id }。',
      parameters: { type: 'object', properties: {} },
      output: out({ type: 'object' }),
      async execute() {
        return {
          ok: false,
          reason: 'use_intent_artifacts',
          hint: 'intent { action: "submit", id, result, artifacts: [{ ref, kind, note }] }；回看用 intent { action: "show", id }',
        };
      },
    },

    // 派活**已经做了**，但入口是 `intent { action: 'delegate' }`——不在这里再开一个入口
    // （同一个动作两个入口 = 两套实现，谁生效又变成一个要靠读代码才知道的问题）。
    // 这个空壳只负责把调用者指对地方：**不许再说"未实现"**，那是假话。
    {
      name: 'delegate',
      description: '派活已并入 intent：请调 intent { action: "delegate", id, seat_id }。',
      parameters: { type: 'object', properties: {} },
      output: out({ type: 'object' }),
      async execute() {
        return {
          ok: false,
          reason: 'use_intent_delegate',
          hint: '派活是 intent 的一个 action：intent { action: "delegate", id, seat_id }',
        };
      },
    },
  ];
}

/**
 * 宿主的装配入口。
 * @param {any} ctx - cordis Context
 */
export function apply(ctx) {
  // 索引库打不开就**报错**，不降级。
  //
  // 之前这里退到内存库（`db = openIndex(':memory:')`），结果是：
  // 一个索引库路径的 bug 藏了三轮——插件照常加载、工具照常注册、界面上毫无异常，
  // 但所有记忆在重启后归零。那正是「静默失败」。
  //
  // 口径与组织模块一致：**引用不存在 → 报错，不降级**。
  const indexPath = dbPath(ctx);
  let db;
  try {
    mkdirSync(dirname(indexPath), { recursive: true });
    db = openIndex(indexPath);
    ctx.logger?.info?.(`[mind] 索引库: ${indexPath}`);
  } catch (e) {
    // 响亮地失败：宿主会把这个插件标成异常，而不是让它带病运行
    throw new Error(`[mind] 索引库无法打开（${indexPath}）：${e?.message ?? e}`);
  }

  // ── 语义通道：可选。没配 provider 就整段空转，召回退回词面（见 src/embed.js）──
  // 端点/模型由环境变量给；**不写死任何第三方服务地址**，也不在这里做网络探测：
  // 探测失败会让装配路径有超时，而装配失败比"没有语义通道"严重得多。
  let embeddingScheduler = null;
  {
    const embedder = createEmbedder({
      endpoint: process.env.MIND_EMBED_ENDPOINT,
      model: process.env.MIND_EMBED_MODEL,
      apiKey: process.env.MIND_EMBED_KEY,
    });
    configureEmbedder(embedder);
    if (embedder) {
      // 启动回填 + 写完立刻增量补 + 周期重试都在调度器里；不阻塞装配，失败不影响工具可用性。
      embeddingScheduler = createEmbeddingScheduler(db, embedder, { logger: ctx.logger });
      embeddingScheduler.start();
      ctx.logger?.info?.(`[mind] 语义通道已启用（model=${embedder.model}），开始后台补向量`);
      embeddingScheduler.backfill().then((r) => {
        if (!r) return;
        ctx.logger?.info?.(`[mind] 向量补齐：${r.embedded} 条，失败 ${r.failed}，剩余 ${r.remaining}`);
      });
    } else {
      ctx.logger?.info?.('[mind] 语义通道未配置（MIND_EMBED_ENDPOINT/MODEL 为空），召回走词面');
    }
  }

  // ── 巩固体检：装配时跑一次，**只报告不改库**（见 src/maintain.js）──
  // 真正的周期执行在 `scripts/maintain.mjs`（挂系统计划任务）；这里只是让"有没有积压"
  // 在每次启动时可见——否则一个只在脚本里存在的机制，等于没有调用点。
  try {
    const report = runMaintain(db);
    if (report.summary.total > 0) ctx.logger?.info?.(`[mind] ${summarize(report)}`);
  } catch (e) {
    ctx.logger?.warn?.(`[mind] 巩固体检失败：${e?.message ?? e}`);
  }

  // [会话内、可丢] 拒绝计数：供 dropped[].attempt 用。重启归零是设计（见 bumpReject 注释）。
  const rejectMemory = new Map();
  // 文档候选的会话级计数器（内存；持久的是 b_doc_candidates 表）
  const docTracker = createDocTracker();
  // 每条会话最后一句用户原话：标题层要用它当查询词（宿主不给"当前用户消息"）
  const lastUserText = new Map();
  // 探一次「宿主有没有 skills 服务」：工具面 list 与目录层都要用它（取不到不是错误）。
  const hasSkills = Boolean(typeof ctx.get === 'function' ? ctx.get('skills') : undefined);
  // ── host-probe（临时探针）：只报事实，不注册工具、不碰 b_*、不做任何降级判断 ──
  // 为什么用动态 import：`@deepseek-ai/dsh-*` 本机没装、靠宿主 runtime 进程内解析。
  // 若普通插件解析不到，**静态 import 会让整个插件加载失败（连日志都没有）**——那是比 false 更糟的结果。
  // apply() 是同步的，所以用 .then() 而不是 await。
  // 探针（**诊断用，无产品消费者**）：delegateLast 记录真实失败的阶段名；
  //   descriptorSample / servicesLive / offlineAgent 是排查"宿主到底要哪几步才认子会话"时用的读数，
  //   产品路径不读它们，删掉不影响任何行为。
  const probe = { at: new Date().toISOString(), llm: 'pending', createUserMessage: 'pending', agents: 'pending', sessionController: 'pending', toolCall: null, agentsShape: null, services: null, eventShape: null, messageSample: null, sessionsSeen: [], eventTypes: [], delegateLast: null, delegateResult: null, callerHeader: null, eventHeaderKeys: null, eventHeaderSample: null, eventSessionKeys: null, descriptorSample: 'pending', servicesLive: null, offlineAgent: null };
  const probePath = indexPath === ':memory:' ? null : join(dirname(indexPath), 'host-probe.json');
  const flushProbe = () => {
    try { if (probePath) writeFileSync(probePath, JSON.stringify(probe, null, 2), 'utf8'); } catch { /* 写不进去不影响装配 */ }
    ctx.logger?.info?.(`[mind] host-probe ${JSON.stringify(probe)}`);
  };
  /**
   * 工具侧身份探测：**调一次工具才会有内容**（启动时 `toolCall` 是 null）。
   * 取不到就 null——不猜、不降级。失效形态很难查：取不到 id 时"会话 == 子会话"的校验
   * 要么恒真（谁都能替别人交卷），要么恒假（子代理永远交不了卷），两者都不报错。
   */
  const probeCaller = (args2) => {
    const hits = [];
    const take = (path, fn) => {
      try { const v = fn(); if (v == null || v === '') return; hits.push({ path, value: String(v).slice(0, 80) }); }
      catch (e) { hits.push({ path, value: `throw:${e?.message ?? e}` }); }
    };
    take('args2.sessionId', () => args2?.sessionId);
    take('args2.session?.id', () => args2?.session?.id);
    take('args2.context?.sessionId', () => args2?.context?.sessionId);
    take('args2.ctx?.sessionId', () => args2?.ctx?.sessionId);
    take('args2.agent?.sessionId', () => args2?.agent?.sessionId);
    take('args2.agent?.session?.id', () => args2?.agent?.session?.id);
    take('ctx.session?.id', () => ctx.session?.id);
    take('ctx.sessionId', () => ctx.sessionId);
    take('ctx.agent?.session?.id', () => ctx.agent?.session?.id);
    take("ctx.get('sessions')?.current?.()", () => ctx.get('sessions')?.current?.());
    take("ctx.get('sessionController')?.current?.()", () => ctx.get('sessionController')?.current?.());
    let secondArgKeys = [];
    try { secondArgKeys = args2 && typeof args2 === 'object' ? Object.keys(args2).slice(0, 20) : []; } catch { secondArgKeys = ['<throw>']; }
    probe.toolCall = { secondArgType: typeof args2, secondArgKeys, hits };
    const callerSession = hits.length ? hits[0].value : null;
    // v3：拿到会话 id 后，把它在当前 agents 注册表里的 **live agent** 摊开
    if (callerSession) {
      try {
        const a = ctx.get('agents')?.get?.(callerSession);
        probe.agentsShape = { ...(probe.agentsShape ?? {}), liveAgent: {
          type: typeof a, keys: Object.keys(a ?? {}).slice(0, 30),
          inject: typeof a?.inject, injectArity: a?.inject?.length,
          followup: typeof a?.followup, followupArity: a?.followup?.length,
          inbox: typeof a?.inbox, inboxKeys: a?.inbox ? Object.keys(a.inbox).slice(0, 20) : null,
          inboxFns: a?.inbox ? Object.fromEntries(['push', 'append', 'add', 'enqueue', 'claim', 'drain', 'clear'].map((k) => [k, typeof a.inbox[k]])) : null,
          session: typeof a?.session, sessionKeys: a?.session ? Object.keys(a.session).slice(0, 20) : null,
          // 下一单要给 child 拼 `agentOptions` —— 先把它现在长什么样落盘，别靠猜
          options: typeof a?.options, optionsKeys: a?.options ? Object.keys(a.options).slice(0, 30) : null,
        } };
      } catch (e) { probe.agentsShape = { ...(probe.agentsShape ?? {}), liveAgent: { err: e?.message ?? String(e) } }; }
    }
    flushProbe();
    return { callerSession };
  };
  /**
   * 把一个对象真正的"面"摊开。**原型方法才是 API**：`Object.keys` 只看自有属性，
   * 我们前几轮"这个服务没有那个方法"很可能就是这么误判的（`sessions.openSubagent` 之类都在原型上）。
   * @param {string} label
   * @param {any} obj
   */
  const dumpFace = (label, obj) => {
    try {
      if (obj == null) return { label, value: String(obj) };
      const own = Object.keys(obj).slice(0, 30);
      let proto = [];
      try { proto = Object.getOwnPropertyNames(Object.getPrototypeOf(obj)).slice(0, 40); } catch { proto = ['<no-proto>']; }
      const types = {};
      for (const k of own) { try { types[k] = typeof obj[k]; } catch { types[k] = '<throw>'; } }
      const protoTypes = {};
      for (const k of proto) { try { protoTypes[k] = typeof obj[k]; } catch { protoTypes[k] = '<throw>'; } }
      return { label, own, proto, types, protoTypes };
    } catch (e) { return { label, err: e?.message ?? String(e) }; }
  };

  const env = {
    // `agents` 只能软取：未 inject 的服务硬访问会抛 `cannot get property … without inject`
    get: (n) => { try { return typeof ctx.get === 'function' ? ctx.get(n) : undefined; } catch { return undefined; } },
    log: (m) => ctx.logger?.warn?.(m),
    embed: embeddingScheduler,
    // 真机第一次 delegate 失败就是我们的探针——只回一句"失败了"等于白跑一次
    probeDelegate: (stage, message) => {
      probe.delegateLast = { stage, message: String(message).slice(0, 300), at: new Date().toISOString() };
      flushProbe();
    },
    /**
     * 派活回执的**形状**（只写 `host-probe.json`，不进模型可见字段）。
     * 真机实测 `subagent` 工具不回传会话 id —— 这份读数就是为了"下一次要扩候选时靠实测，不再猜一轮"。
     */
    probeDelegateResult: (payload) => {
      probe.delegateResult = payload;
      flushProbe();
    },
    /**
     * 交卷方会话 `header` 的形状（只记**第一次**，只写 `host-probe.json`）。
     * 判读：`parentSessionTail` 有值 ⇒ 活体 session 暴露父字段 ⇒ 主路可"当场"恢复（加一列 `parent_session_id` 即可）；
     * 恒为 null ⇒ 活体不暴露，只能走事件认领。**本单只读不判。**
     */
    probeSubmitHeader: (header) => {
      if (probe.callerHeader !== null) return;
      try {
        probe.callerHeader = {
          has: Boolean(header),
          keys: header ? Object.keys(header).slice(0, 20) : [],
          parentSessionTail: header?.parentSession ? String(header.parentSession).slice(-8) : null,
          delegationDepth: header?.delegationDepth ?? null,
        };
      } catch (e) { probe.callerHeader = { err: String(e?.message ?? e) }; }
      flushProbe();
    },
    /**
     * 派活时把真实 API 面落盘（**只写 host-probe.json，不进模型可见字段**）。
     * 为什么需要：真机上 `create` 成功、`followup` 收下了消息，但宿主里**没有那个会话**
     * （打开它报 `session/not-found`）——缺的那一步只能在服务原型上找。
     */
    probeApi: (handles = {}) => {
      try {
        probe.apiSurface = [
          dumpFace('sessions', env.get('sessions')),
          dumpFace('agents', env.get('agents')),
          dumpFace('sessionPersistence', env.get('sessionPersistence')),
          dumpFace('sessionTitle', env.get('sessionTitle')),
          dumpFace('workingDirectory', env.get('workingDirectory')),
          ...Object.entries(handles ?? {}).map(([k, v]) => dumpFace(k, v)),
        ];
        // 顺带：session store 里有没有**现成**的 `subagent/descriptor` 样本（有就照抄，没有才谈"自己造"）。
        // 只在宿主有 `sessions` 服务时才扫（= 真机；测试环境没有这个服务，不会去翻真实目录）。
        if (probe.descriptorSample === 'pending' && env.get('sessions')) {
          probe.descriptorSample = findDescriptorSample();
        }
        flushProbe();
      } catch { /* 探针不许影响主路径 */ }
    },
    /**
     * **现场取**服务面（`status` 里调，**不是** `apply()` 那一拍）。
     *
     * 为什么换时机：`AgentPresetRegistry` / `SessionController` / `SubagentRuntime` 都靠
     * `async [Service.init]()` 才挂到 ctx 上；`apply()` 的第一拍微任务里它们还是 undefined。
     * 同机 `team-routes.ts` 注释原话：不能在装配期捕获 `ctx.get(...)`，必须每次调用时现场取，
     * 或 `ctx.inject([...], cb)`。所以"`agentPresets: undefined`"很可能是**问得太早 + 名字不对**，
     * 不是宿主没给。
     *
     * 只写 `host-probe.json`，`status` 的返回值一个字不变。
     */
    probeServicesLive: () => {
      try {
        const face = (name, methods) => {
          const v = env.get(name);
          const d = dumpFace(name, v);
          if (Array.isArray(methods) && d && !d.err) {
            const m = {};
            for (const k of methods) { try { m[k] = typeof v?.[k]; } catch { m[k] = '<throw>'; } }
            d.methods = m;
          }
          return d;
        };
        probe.servicesLive = [
          // 复数名（外部审阅给出的名字）
          face('subagents', ['startActivation', 'sendMessage', 'listDescendants', 'resolveName', 'interrupt']),
          // 反证对照：单数旧名——若它也有东西，说明两个名字并存，判断要改
          face('subagent', ['startActivation', 'sendMessage']),
          face('agentPresets', ['get', 'list', 'resolve']),
          face('sessionController', ['resolveAgent', 'commands', 'fork']),
          face('sessionPersistence'),
          face('sessionQuery'),
          face('agentTeams'),
          face('agents', ['create', 'get', 'resume', 'list']),
          // 「会话工作目录」的官方入口：以后派活 / 建会话可能要用。
          // **只记 typeof 与原型方法名，不真调 `get()`**——那要一个 session 对象，代价与副作用都不明。
          face('workingDirectory'),
          face('sessions'),
          face('llm'),
          face('systemPrompt'),
          face('tools'),
          face('skills'),
        ];
        flushProbe();
      } catch { /* 探针不许影响主路径 */ }
    },
    /**
     * **离线会话能不能取到 live agent**——两份外部审阅唯一一致、而我们一直没做的实验。
     *
     * 它决定路线：取得到 ⇒ "投给真实会话"不要求用户开着那个窗口；
     * 取不到 ⇒ 只能等它下次打开时读库，或走 `subagents` 的冷恢复。
     *
     * 目标从 `b_intents` 最近一条 `child_session_id` 取（真库现状是两个畸形子会话，都不在前台）。
     * ⚠ **`followup` 不真发**：那个子会话现在是畸形状态（本体在 `_no-cwd` 桶里），
     *   真发一条测试消息进去，谁也不知道会发生什么。第一步只测"取不取得到"。
     */
    probeOfflineAgent: () => {
      try {
        const id = db.prepare(
          'SELECT child_session_id AS id FROM b_intents WHERE child_session_id IS NOT NULL ORDER BY created_at DESC LIMIT 1',
        ).get()?.id ?? null;
        const out = {
          targetId: id ? String(id).slice(-8) : null,
          got: null, keys8: [], hasFollowup: false, hasInject: false,
          getError: null, followupTried: false, followupError: null,
        };
        if (id) {
          try {
            const a = env.get('agents')?.get?.(id);
            out.got = typeof a;
            if (a && typeof a === 'object') {
              out.keys8 = Object.keys(a).slice(0, 8);
              out.hasFollowup = typeof a.followup === 'function';
              out.hasInject = typeof a.inject === 'function';
            }
          } catch (e) {
            out.got = 'throw';
            out.getError = String(e?.message ?? e).slice(0, 200);
          }
        }
        probe.offlineAgent = out;
        flushProbe();
      } catch { /* 探针不许影响主路径 */ }
    },
  };
  for (const tool of buildTools(db, rejectMemory, hasSkills, indexPath, probeCaller, env)) ctx.tools.register(tool);
  ctx.tools.register(documentTool(db));
  ctx.tools.register(promoteTool(db, env));
  ctx.tools.register(reportTool(db));
  ctx.tools.register(skillTool(db));
  // 工作流账本：与 org / intent 同一套组织控制面，动作全在一个工具里（见 src/workflow.js）。
  ctx.tools.register(workflowTool(db));

  // UI 写操作走宿主认证 commands Remote，与 agent discussion 工具共用 executeDiscussion。
  // 不在现有无鉴权 /mind-board/snapshot 旁再开任何 POST 路由。
  const commandRegistry = env.get('commands');
  if (typeof commandRegistry?.register === 'function') {
    ctx.effect(() => commandRegistry.register({
      name: 'mind-discussion',
      description: 'Project 讨论区操作（JSON：list / post / reply）',
      input: { hint: '{"action":"list","project_id":"…","after":0}' },
      async handler({ agent, rawInput, signal }) {
        let input;
        try {
          input = JSON.parse(String(rawInput ?? '').trim());
        } catch (error) {
          return {
            kind: 'error',
            text: JSON.stringify({ ok: false, action: null, projectId: null, reason: `mind-discussion 需要 JSON：${error?.message ?? error}` }),
          };
        }
        const result = await executeDiscussion(db, input, env, { agent, signal });
        return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result) };
      },
    }), 'mind-discussion-command');
    ctx.effect(() => commandRegistry.register({
      name: 'mind-board',
      description: '心智看板写操作（JSON：close / reopen；验收通过、打回、重开任务）',
      input: { hint: '{"action":"close","id":"t-…","verdict":"done","note":""}' },
      async handler({ agent, rawInput, signal }) {
        let input;
        try {
          input = JSON.parse(String(rawInput ?? '').trim());
        } catch (error) {
          return {
            kind: 'error',
            text: JSON.stringify({ ok: false, action: null, reason: `mind-board 需要 JSON：${error?.message ?? error}` }),
          };
        }
        const result = await executeBoardAction(db, input, { agent, signal }, env);
        return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result) };
      },
    }), 'mind-board-command');
  } else {
    ctx.logger?.info?.('[mind] 讨论命令未注册：宿主无 commands 服务；agent discussion 工具仍可用');
  }

  import('@deepseek-ai/dsh-llm').then((m) => {
    probe.llm = 'ok';
    probe.createUserMessage = typeof m.createUserMessage;
  }).catch((e) => {
    probe.llm = `err: ${e?.message ?? e}`;
    probe.createUserMessage = 'n/a';
  }).finally(() => {
    try { probe.agents = typeof ctx.get('agents'); } catch { probe.agents = 'throw'; }
    try { probe.sessionController = typeof ctx.get('sessionController'); } catch { probe.sessionController = 'throw'; }
    // v2 追加：agents 的可用面 + 服务名扫描（模块面拿不到时的替代方案地基）
    try {
      const a = ctx.get('agents');
      probe.agentsShape = {
        type: typeof a, keys: Object.keys(a ?? {}).slice(0, 20),
        create: typeof a?.create, createArity: a?.create?.length,
        get: typeof a?.get, list: typeof a?.list,
      };
    } catch (e) { probe.agentsShape = { err: e?.message ?? String(e) }; }
    probe.services = {};
    for (const n of ['llm', 'models', 'conversation', 'sessions', 'sessionController', 'systemPrompt',
      'tools', 'skills', 'subagent', 'agents', 'providers', 'message', 'events', 'workspace',
      'agentPresets']) {
      try {
        const v = ctx.get(n);
        probe.services[n] = n === 'llm' && v && typeof v === 'object'
          ? { keys: Object.keys(v).slice(0, 30), types: Object.fromEntries(Object.keys(v).slice(0, 30).map((k) => [k, typeof v[k]])) }
          : v === undefined ? 'undefined'
            : `${typeof v}${typeof v === 'object' && v ? `(${Object.keys(v).slice(0, 12).join(',')})` : ''}`;
      } catch (e) { probe.services[n] = `throw:${e?.message ?? e}`; }
    }
    flushProbe();
  });

  /**
   * 扫岗位卡目录 → 落 `b_posts` + 重写席位技能引用。
   * **只在这里（启动 / skills/change 之后）做文件 IO 与 await**；装配期只读库。
   */
  const refreshPosts = async () => {
    try {
      const r = await indexPosts(db, { skills: skillView(env) });
      ctx.logger?.info?.(
        `[mind] 岗位卡 ${r.total} 张（ok ${r.ok} / invalid ${r.invalid}）· 席位 ${r.seats}`
        + ` · 技能 resolved ${r.resolved} / unresolved ${r.unresolved}`
        + (r.dirMissing ? ' · 目录不存在（未接入）' : ''),
      );
    } catch (e) {
      ctx.logger?.warn?.(`[mind] 岗位卡扫描失败：${e?.message ?? e}`);
    }
  };
  void refreshPosts();

  // 系统提示段：目录层（我知道有多少存货）。这一层一轮不变，吃满前缀缓存。
  // ⚠ 必须用 ctx.get() 软取：cordis 对未 inject 的服务是**硬访问即抛错**
  //   （`cannot get property "systemPrompt" without inject`）。
  //   而 systemPrompt 对我们是可选的，不该因为它没装就让整个插件不加载。
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined;
  if (hasSkills) {
    try { noteSkillsSeen(db); } catch { /* 只是个标记，写失败不影响装配 */ }
  }
  // 自产技能（能力库）：登记进宿主 `ctx.skills`，不是自己建一套技能目录。
  // 见 `src/skills.js` 顶部「为什么用运行时注册而不是 .dsh/skills/」。
  // ⚠ **不挂在 `if (hasSkills)` 下面**：那是 `apply()` 那一拍的快照，而 `dsh-skill` 完全可能
  //   晚于本插件加载。挂在快照下面 = 迟到的技能服务永远拿不到这两张卡，而且没有任何信号。
  //   注册函数自己会现场软取服务，取不到就如实说一句。
  try {
    const r = registerMindSkills(ctx);
    if (r.registered) ctx.logger?.info?.(`[mind] 自产技能 ${r.registered} 张`);
    else if (r.reason) ctx.logger?.info?.(`[mind] 自产技能未注册：${r.reason}`);
  } catch (e) {
    ctx.logger?.warn?.(`[mind] 自产技能注册失败：${e?.message ?? e}`);
  }

  // 心智看板：一条只读路由 `/mind-board/snapshot`（`ui/client.js` 去 fetch 它）。
  // **不碰 `/api`**——那条通道被 `dsh-api-*` 官方插件占着，一个通道只容一个拦截器。
  // 失败不许让插件不加载：看板是补充，记忆才是主功能。
  try {
    const r = registerBoardRoute(ctx, db, {
      isSessionLive: (id) => sessionLiveOf(env, id),
      // 会话只用来选技能视图，绝不替换 webServer 认证出的操作者。
      skillViewFor: id => {
        const agent = env.get('agents')?.get?.(id);
        if (agent?.session?.id === id && callerIsRoot({ agent })) return skillView(env, { agent });
      },
    });
    if (r.registered) ctx.logger?.info?.(`[mind] 看板路由 ${BOARD_PATH}`);
    else if (r.reason) ctx.logger?.warn?.(`[mind] 看板未启用：${r.reason}`);
  } catch (e) {
    ctx.logger?.warn?.(`[mind] 看板路由注册失败：${e?.message ?? e}`);
  }
  if (systemPrompt?.section) {
    // 第三段：**接到需求先过 Lead 路由闸**。与目录层/记忆指令段并列的固定指令，
    // 静态常量、不读库、不做 IO。只对根会话注入：子代理收到的是岗位卡与任务判据，
    // 不该被要求再做派活/立项/路由，所以 `header.origin === 'subagent'` 返回空串。
    systemPrompt.section({
      name: 'mind:workflow',
      order: 45,                            // 三段的入口：先判活路由，再看有什么、该记什么
      text: (context) => {
        try {
          return context?.agent?.session?.header?.origin === 'subagent' ? '' : WORKFLOW_HINT;
        } catch {
          return WORKFLOW_HINT;
        }
      },
    });

    systemPrompt.section({
      name: 'mind:catalog',
      order: 50,
      // 目录层是**每轮**同步执行的：它抛一次就把用户整轮主干弄崩。
      // 但"吞掉错误返回空串"又等于静默消失，所以失败要留一行字。
      // ⚠ `skills` 服务要**现场探**，不能用 apply() 时的快照：dsh-skill 可能晚于本插件加载，
      //   而陈旧的 false 会让 unverified 压过 skill-missing —— 把"已知的坏"藏成"不知道"。
      // ⚠ 入口**带参**（`text: (context) => …`）：真机实测 thunk 收到 `context`，
      //   `context.agent.session.id` 就是当前会话（`sectionArgs` 曾记到 argc=1、
      //   firstKeys=[agent, scope, signal, modelSelection, toolSet]）。所以这一层**能说"我的"**。
      //   取不到就按"未绑定"渲染，**不许抛**——它每轮都跑，抛一次就把用户整轮主干弄崩。
      text: (context) => {
        let sessionId = null;
        try { sessionId = context?.agent?.session?.id ?? null; } catch { sessionId = null; }
        try {
          const skills = env.get('skills');
          const header = context?.agent?.session?.header;
          const isRoot = Boolean(sessionId && header && header.origin !== 'subagent');
          const projectHint = projectOfCwd(header?.cwd);
          const base = sessionBlock(db, {
            hasSkills: Boolean(skills), sessionId, isRoot, projectHint,
            results: requiresSkillScope(env, context) ? catalogSkillResults(env, context, skillEpoch(db)) : undefined,
            isSessionLive: (id) => sessionLiveOf(env, id),
          });
          // 标题层：只在这一轮有用户原话时给，且收窄到「当前项目 + org」。
          const titles = turnHeadlines(db, {
            query: sessionId ? lastUserText.get(sessionId) : null,
            projectHint, isRoot,
          });
          return titles ? `${base}\n\n${titles}` : base;
        } catch (e) {
          return `⚠️ 目录层暂不可用：${e?.message ?? e}`;
        }
      },
    });

    // 第二个段：**何时该写记忆**。与目录层并列但生命周期不同——
    // 目录层是每轮算出来的数据，这是固定指令；所以它是静态常量、不读库、不做 IO。
    // 实测教训：真任务跑了 20 分 37 秒、调的全是文件工具，`remember` 一次没调——
    // **工具在，但没有任何一句话告诉它"该记"**。这一段的职责就是那一句。
    systemPrompt.section({
      name: 'mind:extract',
      order: 60,                            // 排在目录层之后：先看有什么，再决定记什么
      text: () => EXTRACT_HINT,
    });
  }

  // 讨论子代理的同一套只读接线：首条 inbox、创建/恢复、插件重载后的 live 扫描。
  // 只认真实 dispatch 链接；不使用时间窗口，不误伤同根下的其他并发子代理。
  const readOnlyGuards = new Map();
  function installDiscussionGuard(agent, intentId) {
    const sessionId = agent?.session?.id ?? agent?.id ?? null;
    if (!intentId || !sessionId || readOnlyGuards.has(sessionId)) return;
    const linked = db.prepare(
      "SELECT 1 AS x FROM b_project_discussion WHERE intent_id = ? AND kind = 'dispatch' LIMIT 1",
    ).get(intentId);
    if (!linked) return;
    const guard = agent?.ctx?.tools?.guard;
    if (typeof guard !== 'function') throw new Error(`讨论子代理 ${sessionId} 没有 Agent 级 tools.guard`);
    const dispose = guard.call(agent.ctx.tools, discussionReadOnlyGuard(intentId));
    readOnlyGuards.set(sessionId, dispose);
    const release = () => {
      if (readOnlyGuards.get(sessionId) !== dispose) return;
      readOnlyGuards.delete(sessionId);
      dispose();
    };
    // 两个所有者都能拆：Agent 销毁或本插件卸载都不留权限副作用。
    agent.ctx.effect?.(() => release, 'mind-discussion-readonly');
    ctx.effect(() => release, 'mind-discussion-readonly');
    ctx.logger?.info?.(`[mind] 讨论子代理只读 guard 已接线：${intentId}`);
  }
  function restoreDiscussionGuard(agent) {
    const sessionId = agent?.session?.id ?? agent?.id ?? null;
    if (!sessionId || readOnlyGuards.has(sessionId)) return;
    const persisted = db.prepare(`
      SELECT d.intent_id FROM b_project_discussion d
      JOIN b_intents i ON i.id = d.intent_id
      WHERE i.child_session_id = ? AND d.kind = 'dispatch' ORDER BY d.seq DESC LIMIT 1
    `).get(sessionId);
    const intentId = persisted?.intent_id ?? discussionIntentFromPendingInbox(agent);
    if (intentId) installDiscussionGuard(agent, intentId);
  }
  ctx.on('agent/inbox/inserted', (payload) => {
    let intentId = null;
    try {
      intentId = discussionIntentFromMessage(payload?.message);
      installDiscussionGuard(payload?.agent, intentId);
    } catch (e) {
      const reason = `讨论只读 guard 安装失败：${e?.message ?? e}`;
      ctx.logger?.warn?.(`[mind] ${reason}`);
      if (intentId) rollbackDelegatedIntent(db, { id: intentId, reason });
      // emit 会吞 listener 异常，不能靠 throw；宿主在 emit 后仍 wakeDriver()。
      // 必须在同一同步窗口撤回消息；remove 未命中时用宿主 clear 清掉待执行项。
      try {
        const inbox = payload?.agent?.inbox;
        const removed = inbox?.remove?.(payload?.message?.id);
        if (!removed && typeof inbox?.clear === 'function') inbox.clear();
      } catch (removeError) {
        ctx.logger?.warn?.(`[mind] 讨论消息撤回失败：${removeError?.message ?? removeError}`);
      }
    }
  });
  ctx.on('agent/created', (payload) => {
    try {
      restoreDiscussionGuard(payload?.agent);
    } catch (e) {
      ctx.logger?.warn?.(`[mind] 讨论子代理恢复只读 guard 失败：${e?.message ?? e}`);
      throw e; // agent/created 串行闸会阻止创建/恢复发布
    }
  });
  // 插件重载不会给现存 Agent 再发 created；依赖激活时扫描一次真实注册表。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents'], () => {
      const agents = env.get('agents');
      for (const agent of agents?.list?.() ?? []) restoreDiscussionGuard(agent);
    });
  }

  // 活指针与生命周期绑定：agent 销毁时只清理该会话持有的活跃席位绑定。
  // 归档席位和任务保持原样；无法取到会话 id 时不清，避免误伤别人的绑定。
  ctx.on('agent/disposed', (payload) => {
    try {
      forgetSkillScope(env, payload?.agent);
      skillEpoch(db).delete(payload?.agent?.session);
      const id = payload?.agent?.session?.id ?? payload?.agent?.id ?? null;
      const dispose = readOnlyGuards.get(id);
      if (dispose) { readOnlyGuards.delete(id); dispose(); }
      const result = clearSeatBinding(db, id);
      if (result.cleared) {
        ctx.logger?.info?.(`[mind] agent/disposed → 清理 ${result.cleared} 个席位绑定：${result.seatIds.join(', ')}`);
      }
    } catch (e) {
      ctx.logger?.warn?.(`[mind] agent/disposed 清理席位绑定失败：${e?.message ?? e}`);
    }
  });

  // P6 不再从原始用户消息自动撒词面候选。确定性项目/席位/任务上下文在
  // mind:catalog 中提供；模型先理解意图，再通过受约束的 recall 工具取详情。

  // 订阅会话事件流，增量折叠进索引。只认 mind/* 类型。
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'workspace-root/change' || (event?.type === 'user/message' && event.data?.source?.kind === 'skill-catalog')) {
      skillEpoch(db).delete(session);
    }
    // 文档候选：只做轻量计数，**不生成、不写库**（写库只在 turn/end 且命中阈值时一次）。
    // 整段裹 try：候选只是提醒，任何异常都不许影响会话主路径。
    try {
      const candidateSid = session?.header?.id ?? session?.id;
      if (candidateSid) {
        docTracker.note(candidateSid, event);
        if (event?.type === 'user/message') {
          const said = visibleUserText(textOfEvent(event));
          if (said) lastUserText.set(candidateSid, said);
        }
        if (event?.type === 'turn/end' && docTracker.shouldPropose(candidateSid)) {
          const st = docTracker.stats(candidateSid) ?? {};
          const draft = composeCandidateDraft({
            sessionId: candidateSid,
            sessionTitle: st.sessionTitle,
            userText: st.bestUser,
            assistantText: st.bestAssistant,
          });
          proposeCandidate(db, {
            sessionId: candidateSid,
            reason: '本会话像是一篇定稿 / 方案（关键词或篇幅命中）',
            title: draft.title,
            excerpt: draft.body,
          });
          docTracker.forget(candidateSid);
        }
      }
    } catch { /* 候选只是提醒，不许影响主路径 */ }
    // v3 追加：只记「见过哪几个会话 / 哪些事件类型」——eventShape 必然有值（我们自己的 replay 一直在跑、
    // watermark 一直在涨），第一次收到的一定是**当前会话**的事件，所以它答不了「子代理的事件是否流经我们的
    // hook」。判读：sessionsSeen 只有 1 个 id（派活之后仍是 1 个）→ 不流经；出现第 2 个 id → 流经。
    // sid 的取法与下面 replaySession 那行严格一致（session.header?.id ?? session.id）——同一件事不写两种取法。
    // v4 追加：只记**一次**事件 `session` 的形状 —— 用来回答「谁是孩子的父」能不能由孩子自带。
    // 若 `header` 里有 `parentSession` / `delegationDepth`，delegate 的入参就不用再数人头（diff），
    // 并发也不会串：每条事件自带自己的父。反之才回到"diff + 串行化"那条贵路。
    try {
      if (probe.eventHeaderKeys === null) {
        probe.eventHeaderKeys = Object.keys(session?.header ?? {}).slice(0, 30);
        probe.eventHeaderSample = (JSON.stringify(session?.header ?? null) ?? 'null').slice(0, 800);
        // 顺手：万一 header 没有、别处有（session 本体的其余键）
        probe.eventSessionKeys = Object.keys(session ?? {}).filter((k) => k !== 'header').slice(0, 20);
        flushProbe();
      }
    } catch { /* 探针不许影响主路径 */ }
    try {
      const sid = session?.header?.id ?? session?.id;
      if (sid && Array.isArray(probe.sessionsSeen) && probe.sessionsSeen.length < 20
          && !probe.sessionsSeen.includes(sid)) {
        probe.sessionsSeen.push(sid); flushProbe();
      }
      const t = String(event?.type ?? '');
      if (t && Array.isArray(probe.eventTypes) && probe.eventTypes.length < 20
          && !probe.eventTypes.includes(t)) {
        probe.eventTypes.push(t); flushProbe();
      }
    } catch { /* 探针不许影响主路径 */ }
    // v2 追加：只记第一次收到的事件形状（不刷屏），用来反推 agent.inject 该塞什么
    if (!probe.eventShape) {
      try {
        probe.eventShape = { keys: Object.keys(event ?? {}), sample: JSON.stringify(event).slice(0, 1500) };
      } catch (e) { probe.eventShape = { err: e?.message ?? String(e) }; }
      flushProbe();
    }
    // v3：首个**消息类**事件（type 含 message，或 data 带 role）——用来反推消息形状
    if (!probe.messageSample) {
      try {
        const isMsg = String(event?.type ?? '').includes('message') || Boolean(event?.data && 'role' in event.data);
        if (isMsg) { probe.messageSample = { type: event.type, dataKeys: Object.keys(event.data ?? {}), sample: JSON.stringify(event).slice(0, 1500) }; flushProbe(); }
      } catch (e) { probe.messageSample = { err: e?.message ?? String(e) }; flushProbe(); }
    }
    try {
      replaySession(db, { id: session.header?.id ?? session.id, events: [event] });
    } catch (e) {
      ctx.logger?.warn?.(`[mind] replay failed: ${e?.message ?? e}`);
    }
  });

  // 技能失效通知：宿主技能增删改后发 skills/change。
  // ⚠ 不用 inject: ['skills'] ——没装 dsh-skill 的 profile 会整个插件不加载；
  //    需要技能服务时用 ctx.get('skills') 软取。
  ctx.on('skills/change', () => {
    // 这条 handler 会在任何时刻触发，**包括 db 已被 effect 关掉之后**。
    // 和 session/event 那条同一标准：不许抛。
    try {
      noteSkillsSeen(db);              // 能收到这个事件，就说明 skills 服务在
      const { stale } = markAllSkillRefsStale(db);
      if (stale) ctx.logger?.info?.(`[mind] skills/change → ${stale} 条技能引用转「待复验」`);
    } catch (e) {
      ctx.logger?.warn?.(`[mind] 技能失效标记失败：${e?.message ?? e}`);
    }
    try {
      void refreshPosts();             // 只发起一次重扫，避免无 scope 的复验覆盖当前结论
    } catch (e) {
      ctx.logger?.warn?.(`[mind] 岗位卡重扫启动失败：${e?.message ?? e}`);
    }
  });

  // effect 接收「返回 disposer 的工厂」。写成 `() => db.close()` 会在装配时就关库。
  if (embeddingScheduler) ctx.effect(() => () => embeddingScheduler.stop());
  ctx.effect(() => () => db.close());

  ctx.logger?.info?.(`[mind] ready · ${JSON.stringify(stats(db))}`);
}

/**
 * 拒绝计数：`key = 归一化 claim`，`value = 本会话内已拒次数`。
 *
 * ⚠ 这是系统里**第一个跨调用的短期状态**，所以口径写死在这里：
 *   - **会话内**：进程活着就有，`apply()` 建、随实例消亡；
 *   - **可丢**：重启归零 —— **归零是设计，不是缺陷**；
 *   - **不落表**：为了一个统计指标新建一张表不值得，而且它天然是易失数据。
 * 将来谁想"把它持久化"，先回头读这段。上限 500 条，防止长会话把它当缓存用。
 *
 * 归一化的理由：`"项目用 pnpm"` 与 `"项目用  pnpm "` 是同一个候选，
 * 不过同一把尺子会**低估重试次数**——而低估恰好是它要防的方向。
 *
 * @param {object[]} items
 * @param {Map<string, number>} memory
 * @param {string} rawClaim
 * @param {boolean} rejected
 */
const REJECT_MEMORY_MAX = 500;
const claimKey = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase().slice(0, 120);

function bumpReject(memory, rawClaim) {
  const key = claimKey(rawClaim);
  const n = (memory.get(key) ?? 0) + 1;
  memory.set(key, n);
  if (memory.size > REJECT_MEMORY_MAX) {
    const oldest = memory.keys().next().value;      // Map 保插入序，丢最早的
    memory.delete(oldest);
  }
  return n;
}

/**
 * 批量写入：**逐条写、逐条报，不整批回滚**。
 *
 * `ifWrong` 的闸在 `write()`（默认必填、事件路径由 `origin` 豁免），这里**不重复判**——
 * 两处判同一件事就是两处漂移，这个仓库已经栽过三回。
 *
 * `summary.total` 是**提交次数**，不是唯一候选数；首次命中率要按 `claim` 去重后算。
 * `dropped[].attempt` 是**本会话内该候选第几次被拒**（跨批次累计、重启归零）。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object[]} items
 * @param {Map<string, number>} rejectMemory
 */
function writeBatch(db, items, rejectMemory) {
  const results = [];
  for (const raw of items) {
    const x = raw ?? {};
    const claimText = String(x.title ?? x.claim ?? '').slice(0, 40);
    // 用 db.js 的 scopeKey 拼——这里以前内联写过一遍同样的编码（第八次"两套实现"）
    const scope = x.scope ?? (x.scopeKind ? scopeKey(x.scopeKind, x.scopeId ?? '') : undefined);
    let r;
    try {
      r = write(db, {
        kind: x.kind,
        title: x.title ?? x.claim,      // claim 是旧叫法，P0 的提炼稿里用的是它
        body: x.body,
        sourceType: x.sourceType,
        evidence: x.evidence,
        ifWrong: x.ifWrong,
        sourceRef: x.sourceRef,
        scope,
        owner: x.owner,
        pinned: x.pinned,
        supports: x.supports,
        derivedFrom: x.derivedFrom,
        outcome: x.outcome,
      });
    } catch (e) {
      // 单条抛错不许炸整批
      r = { ok: false, action: 'rejected', reason: e?.message ?? String(e) };
    }
    const keyRaw = x.title ?? x.claim ?? '';
    // 写成之后清掉该候选的拒绝计数：下一次失败要从 attempt 1 重新数
    if (r.ok) rejectMemory.delete(claimKey(keyRaw));
    // 不构造值为 undefined 的可选字段。宿主会递归校验工具值；成功项的 reason、
    // 失败项的 id 若显式写成 undefined，即使 JSON.stringify 会省略，也仍不是 lossless JSON。
    // 这里的嵌套 summary.dropped 同样只使用字符串/有限数，成功与部分失败共用这一形状约束。
    results.push({
      claim: claimText,
      ok: Boolean(r.ok),
      action: r.action ?? 'rejected',
      ...(r.reason === undefined ? {} : { reason: String(r.reason) }),
      ...(r.id === undefined ? {} : { id: String(r.id) }),
      attempt: r.ok ? 0 : bumpReject(rejectMemory, keyRaw),
    });
  }

  const summary = { total: results.length, added: 0, merged: 0, rejected: 0, dropped: [] };
  for (const r of results) {
      if (!r.ok) {
        summary.rejected++;
        summary.dropped.push({ claim: r.claim, reason: r.reason ?? '未知原因', attempt: r.attempt });
      } else if (r.action === 'merged') summary.merged++;
      else summary.added++;
  }
  return { results, summary };
}

export { headlines, renderHeadlines };
