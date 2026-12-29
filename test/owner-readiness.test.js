import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { apply } from '../src/index.js';
import { createChannelWorkers } from '../src/channel-work.js';
import { readDiscussionEntry } from '../src/discussion-store.js';
import { addLesson } from '../src/lessons.js';
import { bindSeat, seatStatus, markAllSkillRefsStale } from '../src/org.js';
import { createTempDir } from './helpers/temp-dir.js';

const project = { project_id: 'fixture', owner_seat_id: 'owner', goal: '隔离验证' };
const bootstrap = { ...project, action: 'project_bootstrap', post_id: 'planner', name: '负责人',
  identity: '负责计划。', rules: ['给出依据。'], skills: ['dsh-doc'] };
const summary = (name, source = 'bundled') => ({ name, provider: source, source, description: name,
  invocation: { modelInvocable: true, userInvocable: false } });

function host(t) {
  const dir = createTempDir('mind-readiness-');
  const prev = { ...process.env };
  Object.assign(process.env, { DSH_HOME: dir, MIND_INDEX_DB: join(dir, 'index.db'),
    MIND_POSTS_DIR: join(dir, 'posts'), MIND_EMBED_MODEL: '', MIND_EMBED_ENDPOINT: '' });
  const agent = { id: 'root', session: { id: 'root', header: { cwd: 'old' } } };
  const definition = { name: 'skill', host: 'independent' };
  const subagent = { name: 'subagent', host: 'independent', parameters: { properties: { provider: {}, model: {} } } };
  const exec = { agent, signal: new AbortController().signal, toolStep: { declares: t => t === definition || t === subagent } };
  const calls = [], events = {}, eventLists = {}, tools = {}, routes = {}, commands = {}, disposers = [];
  const subagentCalls = { starts: [], prompts: [] };
  const sections = {};
  const state = { complete: true, items: [summary('dsh-doc'), summary('runtime-one', 'runtime'),
    summary('local-one', 'user-dsh')], loads: [], snapshots: [] };
  agent.session.surface = { nodes: [0] };
  const entries = state.items.map(({name, description}) => ({name, description}));
  agent.session.eventAt = () => ({ type: 'user/message', data: { source: { kind: 'skill-catalog', form: 'catalog', entries } } });
  const skills = {
    async snapshot(view) {
      state.snapshots.push(view);
      return { complete: state.complete, skills: view?.scope === agent ? state.items : [] };
    },
    async get(name, view) {
      state.loads.push([name, view]);
      const item = state.items.find(x => x.name === name);
      if (view?.scope !== agent || !item) return undefined;
      return { ...item, content: 'fixture' };
    },
  };
  // 只模拟公开 SDK 分段接口。真实 pipeline 的独立离线验证不依赖真库、网络或模型。
  const dispatchConfig = { provider: 'spawn', toolName: 'subagent', modelSelection: true };
  class ToolExecutionPipeline {
    constructor(ctx, source) { this.source = source; }
    async prepare(input) {
      const exec = { ...input, definition: this.source.get(input.name, input.agent, input.toolStep),
        deferContext() {}, concludeTurn() {} };
      const policy = await services.preExecute?.(exec) ?? 'allow';
      if (policy === 'deny' || policy === 'ask' && await services.approval?.request(exec) !== 'allowed-once'
          || services.tools.checkGuards(exec) !== undefined) return { kind: 'post-result', result: { isError: true }, exec };
      return { kind: 'dispatch', exec };
    }
    async dispatch(exec) {
      const value = await exec.definition.execute(exec.arguments, exec);
      return { kind: 'post-result', result: { isError: false, value } };
    }
    async complete(exec, outcome) { return outcome.result; }
  }
  const services = {
    dispatchConfig,
    loader: {
      entries: () => [{ options: { name: '@deepseek-ai/dsh-tool-subagent' }, fiber: { effectiveConfig: dispatchConfig } }],
      import: async name => name === '@deepseek-ai/dsh-tools/pipeline' ? { ToolExecutionPipeline } : {},
    },
    skills,
    agents: { get: id => id === agent.session.id ? agent : undefined, list: () => [agent] },
    subagents: {
      resolveMaxDepth: configured => configured ?? 3,
      getProvider: () => ({ name: 'spawn', continuable: true }),
      startActivation(spec) {
        subagentCalls.starts.push(spec);
        return { childId: spec.childId, result: new Promise(() => {}) };
      },
      async prompt(payload, signal) {
        subagentCalls.prompts.push({ payload, signal });
        return { messageId: `pm-${subagentCalls.prompts.length}` };
      },
      selectModel() {},
      interrupt() {},
    },
    systemPrompt: { section(section) { sections[section.name] = section.text; } },
    workingDirectory: { host: () => undefined, ensure: async () => dir, get: () => dir },
    tools: { setRoot() {}, get: name => name === 'subagent' ? subagent : definition, checkGuards() {}, async execute(batch) {
      calls.push(batch);
      return { results: [{ callId: batch.calls[0].id, result: { isError: false, value: { kind: 'activation', name: 'child' } } }] };
    } },
    webServer: { register(route) { routes[route.path] = route.handler; } },
    commands: { register(command) { commands[command.name] = command.handler; } },
  };
  function install() {
    apply({ get: n => services[n], tools: { register(tool) { tools[tool.name] = tool; } },
      on(n, handler, options) {
        const list = eventLists[n] ??= [];
        if (options?.prepend) list.unshift(handler); else list.push(handler);
        events[n] = (...args) => emitAll(n, ...args);
        return () => { const at = list.indexOf(handler); if (at >= 0) list.splice(at, 1); };
      }, effect(fn) { disposers.push(fn()); } });
  }
  const emitAll = (n, ...args) => {
    for (const fn of [...(eventLists[n] ?? [])]) {
      try { fn(...args); } catch (e) {
        if (n === 'agent/created') throw e;
        t.diagnostic('listener failure ' + e.message);
      }
    }
  };
  function unload() {
    for (const dispose of disposers.splice(0).reverse()) dispose?.();
    for (const list of Object.values(eventLists)) list.length = 0;
  }
  install();
  const db = new DatabaseSync(process.env.MIND_INDEX_DB);
  t.after(() => {
    db.close();
    unload();
    for (const key of Object.keys(process.env)) if (!(key in prev)) delete process.env[key];
    Object.assign(process.env, prev);
  });
  const org = (input, ctx = exec) => tools.org.execute(input, ctx);
  const intent = (input, ctx = exec) => tools.intent.execute(input, ctx);
  const discussion = input => tools.discussion.execute({ project_id: 'fixture', ...input }, exec);
  const command = async (input, name = 'mind-board') => JSON.parse((await commands[name]({ ...exec, rawInput: JSON.stringify(input) })).text);
  const action = async (input, skillSessionId = 'root') => {
    let value;
    await routes['/mind-board/action']({ method: 'POST', async *[Symbol.asyncIterator]() {
      yield JSON.stringify({ ...input, skillSessionId });
    } }, { writeHead(code) { assert.equal(code, 200); }, end(body) { value = JSON.parse(body); } },
    { principal: { kind: 'owner' } });
    return value;
  };
  const scan = () => org({ action: 'reindex' });
  const owner = async (ctx = exec) => (await org({ action: 'list' }, ctx)).seats.find(s => s.seatId === 'owner');
  const board = async () => {
    let value;
    await routes['/mind-board/snapshot']({ method: 'GET' }, { writeHead() {}, end(body) { value = JSON.parse(body); } });
    assert.ok(value.people, value.error);
    return value;
  };
  const catalog = (ctx = exec) => sections['mind:catalog'](ctx);
  return { db, dir, services, skills, state, calls, subagentCalls, org, owner, exec, intent, discussion, command, action, scan, board, events, emitAll, catalog, tools, sections,
    reload() { unload(); install(); } };
}

async function channel(t, seat = 'peer') {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  assert.ok((await x.org({ action: 'open', project_id: 'fixture', seat_id: 'peer', post_id: 'planner' })).ok);
  const board = (action, extra = {}) => x.action({ action: 'discussion_' + action, project_id: 'fixture', session_id: 'root', ...extra });
  const ref = await board('post', { body: '背景资料', silent: true });
  const post = await board('post', { body: '请修一下保存按钮', seat_ids: [seat], reply_to_seq: ref.entry.seq });
  assert.ok(post.ok, post.reason);
  const child = { agent: { session: { id: x.subagentCalls.starts.at(-1).childId, header: { origin: 'subagent' } } } };
  const propose = (extra = {}, ctx = child) => x.tools.discussion.execute({ action: 'propose', project_id: 'fixture',
    seat_id: 'peer', title: '修复保存按钮', write_scope: '仅 ui/save.js', criteria: '重复点击只保存一次', ...extra }, ctx);
  return { ...x, board, propose, child, post, count: () => x.db.prepare('SELECT COUNT(*) AS n FROM b_intents').get().n };
}

function seedMethod(x) {
  x.db.exec(`INSERT INTO b_learning_events(dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,created_at,eligible_at,reviewed_at)
    VALUES('seed','fixture','planner','owner','prior',1,'submit',1,1,1)`);
  const seed = x.db.prepare('SELECT * FROM b_learning_events').get();
  return addLesson(x.db, seed, { title: '保存按钮重复提交', situation: '双击保存按钮',
    method: '只允许一个请求在途', validation: '检查请求次数', limits: '同一窗口' }).id;
}

async function assignedMethod(t) {
  const x = await channel(t);
  const exp = seedMethod(x);
  const p = await x.propose();
  const res = await x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  assert.ok(res.ok, res.reason);
  const row = x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(res.id);
  const worker = { agent: { session: { id: row.child_session_id, header: { origin: 'subagent' } } } };
  assert.ok((await x.org({ action: 'bind', id: res.id, token: row.submit_token, seat_id: 'peer' }, worker)).ok);
  const use = { id: exp, application: '请求在途期间禁用按钮', ref: 'save-test' };
  const submit = (lesson_uses, extra = {}) => x.intent({ action: 'submit', id: res.id, result: '双击只保存一次',
    artifacts: [{ ref: use.ref }], no_new_lesson: true, lesson_uses, ...extra }, worker);
  return { ...x, id: res.id, worker, use, submit };
}

for (const [name, build, reason] of [
  ['普通记忆编号', u => [{ ...u, id: 'i_1234abcd' }], /普通记忆.*lessons.*exp-/],
  ['交付物不匹配', u => [{ ...u, ref: 'missing' }], /本轮.*交付物/],
  ['超出五条', u => Array(6).fill(u), /最多.*5/],
  ['重复编号', u => [u, u], /重复/],
  ['第二条无效', u => [u, { ...u, id: 'exp-missing' }], /不可用/],
  ['部分字段缺失', u => [{ id: u.id }], /实际做法/],
  ['写入异常', u => [u], /未登记/],
]) {
  test('群单交卷时采用声明整批跳过，保留交付、回执和后台补查机会 · ' + name, async t => {
    const x = await assignedMethod(t);
    if (name === '写入异常') x.db.exec(`CREATE TRIGGER broken_use AFTER INSERT ON b_lesson_uses
      BEGIN SELECT RAISE(FAIL, 'private-diagnostic'); END`);
    const res = await x.submit(build(x.use));
    assert.ok(res.ok, res.reason);
    assert.equal(res.state, 'submitted');
    assert.equal(res.lessonUsesSkipped, true);
    assert.match(res.lessonUsesSkipReason, reason);
    assert.doesNotMatch(JSON.stringify(res), /private-diagnostic/);
    assert.equal(res.lessonSkipped, true);
    assert.equal(x.db.prepare('SELECT state FROM b_intents WHERE id=?').get(x.id).state, 'submitted');
    const attempt = x.db.prepare('SELECT * FROM b_attempts WHERE intent_id=?').get(x.id);
    assert.equal(attempt.result, '双击只保存一次');
    assert.equal(JSON.parse(attempt.artifacts)[0].ref, x.use.ref);
    assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM b_lesson_uses').get().n, 0);
    assert.equal(x.db.prepare("SELECT reviewed_at FROM b_learning_events WHERE intent_id=? AND kind='submit'").get(x.id).reviewed_at, null);
    assert.deepEqual((await x.board('list')).items.filter(i => i.kind === 'receipt').map(i => i.attempt), [1]);
  });
}

test('采用声明跳过不放宽交付物检查，也不影响同轮合法投稿', async t => {
  const x = await assignedMethod(t);
  const wrong = [{ ...x.use, ref: 'missing' }];
  assert.equal((await x.submit(wrong, { artifacts: [] })).ok, false);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM b_attempts').get().n, 0);
  const res = await x.submit(wrong, { lesson: { title: '保存冲突', situation: '两个窗口同时保存',
    method: '提交时对照版本', validation: '旧版本保存失败', limits: '有版本字段' } });
  assert.ok(res.ok && res.lessonUsesSkipped && res.lesson.created);
  assert.equal(x.db.prepare('SELECT outcome FROM b_learning_events WHERE intent_id=?').get(x.id).outcome, 'member_lesson');
});

test('群单召回可见补充，以它的编号提交和核验，拆开后证据仍跟随补充', async t => {
  const x = await assignedMethod(t);
  const seed = x.db.prepare("SELECT * FROM b_learning_events WHERE dedup_key='seed'").get();
  const original = x.use.id;
  const content = { title: '离线重发时核验', situation: '离线提交', method: '重发时匹配原请求',
    validation: '模拟断网重发后对照总数', limits: '同一窗口', related_id: original };
  const { linkedId } = addLesson(x.db, seed, { ...content, relation: 'extension' });
  const same = addLesson(x.db, seed, { ...content, method: '双击时仅发一个请求', relation: 'same' });
  const { lessons } = await x.tools.recall.execute({ query: '离线重发' }, x.worker);
  assert.equal(lessons[0].id, original);
  assert.deepEqual(lessons[0].extensions.map(e => e.id), [linkedId]);
  assert.doesNotMatch(JSON.stringify(lessons), /fixture|owner|prior/);
  assert.ok(!JSON.stringify(lessons).includes(same.linkedId));
  const res = await x.submit([{ ...x.use, id: linkedId, application: '重发仍沿用原请求编号' }]);
  assert.ok(res.ok && !res.lessonUsesSkipped);
  const receipt = (await x.board('list')).items.find(i => i.kind === 'receipt');
  const review = await x.board('review', { seq: receipt.seq, intent_id: x.id, proposal_id: receipt.proposalId, attempt: 1, verdict: 'done' });
  assert.ok(review.ok, review.reason);
  const detail = id => x.action({ action: 'learning_detail', id });
  const group = await detail(original);
  assert.equal(group.lesson.applied, 0);
  assert.deepEqual(group.uses.map(u => u.lesson_id), [linkedId]);
  const payload = { action: 'learning_check', intent_id: x.id, attempt: 1,
    finding: 'confirmed', evidence: '断网后重试三次，实际只保存一次' };
  assert.equal((await x.action({ ...payload, id: original })).ok, false);
  const checked = await x.action({ ...payload, id: linkedId });
  assert.ok(checked.ok, checked.reason);
  assert.equal(checked.lesson.id, original);
  assert.deepEqual([checked.lesson.applied, checked.lesson.verified, checked.lesson.stage], [0, 0, 'candidate']);
  assert.deepEqual([checked.groupApplied, checked.groupVerified], [1, 1]);
  const extra = checked.links.find(l => l.id === linkedId);
  assert.deepEqual([extra.applied, extra.verified, extra.stage], [1, 1, 'reused']);
  assert.equal((await x.action({ ...payload, id: linkedId })).ok, false);
  assert.ok((await x.action({ action: 'learning_unlink', id: linkedId, parent_id: original, updatedAt: extra.updated_at })).ok);
  assert.equal((await detail(original)).groupApplied, 0);
  const independent = await detail(linkedId);
  assert.equal(independent.lesson.verified, 1);
  assert.equal(independent.uses[0].evidence, payload.evidence);
});

test('群聊仅主动查阅不预送候选，执行成员仍可查到。归档及旧版回执显示提议时的执行人', async t => {
  const x = await channel(t);
  assert.ok((await x.board('member', { seat_id: 'peer', display_name_override: '阿蓝' })).ok);
  const exp = seedMethod(x);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const original = x.services.subagents.startActivation;
  x.services.subagents.startActivation = async () => { throw new Error('fixture'); };
  const failed = await x.board('confirm', { ...card, lesson_hints: false });
  assert.equal(failed.ok, false);
  assert.equal((await x.board('list')).items.find(i => i.kind === 'proposal').lessonHints, false);
  x.services.subagents.startActivation = original;
  const r = await x.board('confirm', { ...card, retry_id: failed.id });
  assert.ok(r.ok, r.reason);
  const row = x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(r.id);
  const worker = { agent: { session: { id: row.child_session_id, header: { origin: 'subagent' } } } };
  const prompt = x.subagentCalls.starts.at(-1).prompt[0].text;
  assert.ok(!prompt.includes(exp) && !prompt.includes('只允许一个请求在途'));
  assert.match(prompt, /recall/);
  assert.ok((await x.org({ action: 'bind', id: r.id, token: row.submit_token, seat_id: 'peer' }, worker)).ok);
  const found = await x.tools.recall.execute({ query: '保存按钮' }, worker);
  assert.equal(found.lessons[0].id, exp);
  const submitted = await x.intent({ action: 'submit', id: r.id, result: '双击只保存一次' }, worker);
  assert.ok(submitted.ok, submitted.reason);
  const receipt = (await x.board('list')).items.find(i => i.kind === 'receipt');
  assert.equal(receipt.authorName, '阿蓝');
  const review = await x.board('review', { seq: receipt.seq, intent_id: r.id, proposal_id: p.proposalId, attempt: 1, verdict: 'done' });
  assert.ok(review.ok, review.reason);
  assert.ok((await x.org({ action: 'archive', seat_id: 'peer' })).ok);
  x.db.exec("UPDATE b_project_discussion SET author_name=NULL WHERE kind='receipt'");
  assert.equal(readDiscussionEntry(x.db, 'fixture', receipt.seq).authorName, '阿蓝');
  const reply = await x.board('post', { body: '收到', silent: true, reply_to_seq: receipt.seq });
  const items = (await x.board('list')).items;
  assert.equal(items.find(i => i.seq === receipt.seq).authorName, '阿蓝');
  assert.equal(items.find(i => i.seq === reply.entry.seq).quote.authorName, '阿蓝');
});

test('群聊提议不派活，只有本人点原卡才派一次，工单交付回到原群', async t => {
  const x = await channel(t);
  assert.equal((await x.propose({ seat_id: 'owner' })).ok, false);
  assert.equal((await x.propose({ project_id: 'other' })).ok, false);
  assert.equal((await x.propose({ write_scope: '' })).ok, false);
  assert.equal((await x.propose({}, x.exec)).ok, false);
  const p = await x.propose();
  assert.ok(p.ok, p.reason);
  assert.equal((await x.propose()).seq, p.seq);
  const view = await x.board('list');
  const cards = view.items.filter(i => i.kind === 'proposal');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].quote.seq, x.post.entry.seq);
  assert.equal(cards[0].state, 'pending');
  assert.equal(view.workDirectory, x.dir);
  const card = { seq: p.seq, proposal_id: cards[0].proposalId, work_directory: view.workDirectory };
  assert.equal((await x.command({ action: 'discussion_confirm', project_id: 'fixture', ...card, boardOwner: true })).ok, false);
  assert.equal((await x.board('confirm', { ...card, proposal_id: 'stale' })).ok, false);
  assert.equal((await x.board('confirm', { ...card, work_directory: 'old' })).ok, false);
  assert.deepEqual([x.count(), x.calls.length], [0, 0]);
  const send = () => x.board('confirm', { ...card, title: '冒名更改范围', seat_id: 'owner' });
  const replies = await Promise.all([send(), send()]);
  assert.equal(replies.filter(result => result.ok).length, 1, JSON.stringify(replies));
  assert.deepEqual([x.count(), x.calls.length, x.subagentCalls.starts.length], [1, 0, 2]);
  const row = x.db.prepare('SELECT * FROM b_intents').get();
  assert.deepEqual([row.state, row.title, row.seat_id], ['delegated', '修复保存按钮', 'peer']);
  const activation = x.subagentCalls.starts[1];
  assert.equal(activation.delivery, 'caller');
  assert.equal(activation.parent, x.exec.agent);
  assert.doesNotMatch(activation.label, /保存按钮/);
  assert.notEqual(activation.childId, x.child.agent.session.id);
  const prompt = activation.prompt[0].text;
  assert.match(prompt, /禁止.*send_message/);
  assert.match(prompt, /intent checkpoint/);
  for (const s of ['仅 ui/save.js', '重复点击只保存一次', '背景资料', '请修一下保存按钮']) assert.ok(prompt.includes(s), s);
  const worker = { agent: { session: { id: activation.childId, header: { origin: 'subagent' } } } };
  const id = row.id;
  assert.ok((await x.org({ action: 'bind', id, token: row.submit_token, seat_id: 'peer' }, worker)).ok);
  const leaked = await x.intent({ action: 'submit', id, result: '误附凭据 ' + row.submit_token }, worker);
  assert.equal(leaked.ok, false);
  assert.match(leaked.reason, /交卷凭据/);
  assert.ok((await x.intent({ action: 'checkpoint', id, note: '禁用重复触发并防止并发写入' }, worker)).ok);
  const first = await x.intent({ action: 'submit', id, result: '已通过双击测试', lesson: {
    title: '重复点击去重', situation: '保存按钮连续点击', method: '提交期间锁定入口',
    validation: '模拟双击，核对仅保存一次', limits: '仅限同一窗口', general: true,
  } }, worker);
  assert.ok(first.ok, first.reason);
  assert.equal(first.lesson.shared, true);
  const timeline = await x.discussion({ action: 'list' });
  const receipt = timeline.items.find(i => i.kind === 'receipt');
  assert.deepEqual([receipt.intentId, receipt.attempt, receipt.body, receipt.inReplyToSeq], [id, 1, '已通过双击测试', p.seq]);
  assert.equal(timeline.items.find(i => i.kind === 'proposal').state, 'submitted');
  assert.ok(!JSON.stringify(timeline).includes(row.submit_token));
  assert.ok((await x.board('post', { body: '结果不对，键盘仍然能触发', silent: true, reply_to_seq: receipt.seq })).ok);
  const disputed = await x.action({ action: 'learning_list', filter: 'disputed' });
  assert.equal(disputed.entries[0].id, first.lesson.id);
  assert.deepEqual(x.db.prepare('SELECT kind FROM b_learning_events ORDER BY id').all().map(r => r.kind),
    ['checkpoint','submit','feedback']);
  assert.equal((await x.board('dismiss', card)).ok, false);
  assert.ok((await x.intent({ action: 'close', id, verdict: 'rejected', note: '补测键盘' })).ok);
  assert.ok((await x.intent({ action: 'reopen', id })).ok);
  assert.ok((await x.intent({ action: 'delegate', id, seat_id: 'peer' })).ok);
  assert.equal(x.calls.length, 0);
  assert.equal(x.subagentCalls.starts.length, 3);
  assert.equal(x.subagentCalls.starts[2].delivery, 'caller');
  worker.agent.session.id = x.subagentCalls.starts[2].childId;
  const retry = x.db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(id);
  assert.ok((await x.org({ action: 'bind', id, token: retry.submit_token, seat_id: 'peer' }, worker)).ok);
  assert.ok((await x.intent({ action: 'submit', id, result: '已补测键盘' }, worker)).ok);
  const receipts = (await x.board('list')).items.filter(i => i.kind === 'receipt');
  assert.deepEqual(receipts.map(e => [e.attempt, e.state, e.body]), [[1, 'rejected', '已通过双击测试'], [2, 'submitted', '已补测键盘']]);
});

async function delivered(t) {
  const x = await channel(t, 'owner');
  const p = await x.propose({ seat_id: 'owner' });
  const proposal = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const { id } = await x.board('confirm', proposal);
  const task = () => x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(id);
  const { submit_token: token, child_session_id: sid } = task();
  const worker = { agent: { session: { id: sid, header: { origin: 'subagent' } } } };
  assert.ok((await x.org({ action: 'bind', id, token, seat_id: 'owner' }, worker)).ok);
  const submit = await x.intent({ action: 'submit', id, result: '双击通过', artifacts: [{ ref: 'report.log', note: '本轮验证' }] }, worker);
  assert.ok(submit.ok, submit.reason);
  const receipts = async () => (await x.board('list')).items.filter(e => e.kind === 'receipt');
  const [first] = await receipts();
  const card = { seq: first.seq, proposal_id: p.proposalId, attempt: 1, intent_id: id };
  const reject = { ...card, verdict: 'rejected', note: '补充键盘触发的验证证据' };
  const rework = { ...card, work_directory: x.dir, expected_state: 'rejected' };
  return { ...x, id, task, token, worker, proposal, receipts, card, reject, rework };
}

test('群单所有验收和重开入口都查停稳，改派不能换人，解绑只针对本轮', async t => {
  const x = await delivered(t);
  const { id, worker } = x;
  const { agents } = x.services;
  const get = agents.get;
  const busy = () => { agents.get = sid => sid === worker.agent.session.id ? { status: 'running' } : get(sid); };
  busy();
  const close = { action: 'close', id, verdict: 'done' };
  for (const r of [await x.board('review', x.reject), await x.intent(close), await x.action(close)]) {
    assert.equal(r.ok, false);
    assert.match(r.reason, /停止|停稳/);
  }
  assert.equal(x.task().state, 'submitted');
  agents.get = get;
  assert.ok((await x.board('review', x.reject)).ok);
  assert.equal(x.db.prepare("SELECT session_id FROM b_seats WHERE seat_id='owner'").get().session_id, null);
  busy();
  for (const run of [x.intent, x.action, x.command]) {
    assert.equal((await run({ action: 'reopen', id })).ok, false);
  }
  agents.get = get;
  assert.ok((await x.intent({ action: 'reopen', id })).ok);
  const dispatch = seat_id => x.intent({ action: 'delegate', id, seat_id });
  assert.match((await dispatch('peer')).reason, /原.*席位/);
  busy();
  assert.equal((await dispatch('owner')).ok, false);
  assert.equal(x.task().state, 'open');
  agents.get = get;
  assert.ok((await dispatch('owner')).ok);
  assert.equal(x.task().seat_id, 'owner');
  assert.equal(x.subagentCalls.starts.length, 3);
});

test('群单取消先中断，只在确实停稳后解绑并结案', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const { id } = await x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  const row = () => x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(id);
  const sid = row().child_session_id;
  const child = { session: { id: sid, header: { origin: 'subagent' } }, status: 'running' };
  assert.ok((await x.org({ action: 'bind', id, token: row().submit_token, seat_id: 'peer' }, { agent: child })).ok);
  const get = x.services.agents.get;
  x.services.agents.get = id => id === sid ? child : get(id);
  const interrupts = [];
  x.services.subagents.interrupt = id => interrupts.push(id);
  const cancel = () => x.intent({ action: 'close', id, verdict: 'cancelled' });
  assert.equal((await cancel()).ok, false);
  assert.deepEqual(interrupts, [sid]);
  assert.equal(row().state, 'delegated');
  child.status = 'idle';
  assert.ok((await cancel()).ok);
  assert.equal(row().state, 'cancelled');
  assert.equal(x.db.prepare("SELECT session_id FROM b_seats WHERE seat_id='peer'").get().session_id, null);
});

test('重载保留旧轮隔离，在途无交卷也提示；反复结束不抹掉具体诊断', async t => {
  const x = await delivered(t);
  assert.ok((await x.board('review', x.reject)).ok);
  assert.ok((await x.board('rework', x.rework)).ok);
  const prev = x.worker.agent.session.id;
  const current = x.task().child_session_id;
  const get = x.services.agents.get;
  x.services.agents.get = sid => sid === current ? { status: 'running' } : get(sid);
  x.reload();
  const removed = [];
  x.emitAll('agent/inbox/inserted', { agent: { ...x.exec.agent, inbox: { remove(id) { removed.push(id); return true; } } },
    message: { id: 'late', source: { kind: 'agent-message', senderSessionId: prev } } });
  assert.deepEqual(removed, ['late']);
  const end = (id, kind, error) => x.emitAll('session/event', { id, header: { id, origin: 'subagent' } },
    { seq: 8, type: 'turn/end', data: { reason: { kind, error } } });
  end(prev, 'completed');
  assert.equal(x.task().last_error, null);
  for (const kind of ['completed', 'aborted', 'max-tokens', 'refusal']) {
    end(current, kind);
    assert.match(x.task().last_error, /未.*交/);
    x.db.prepare('UPDATE b_intents SET last_error=NULL WHERE id=?').run(x.id);
  }
  end(current, 'error', { code: 'QUOTA', status: 429, message: '机密响应正文' });
  end(current, 'completed');
  assert.match(x.task().last_error, /QUOTA.*429/);
  assert.doesNotMatch(x.task().last_error, /机密/);
  x.services.agents.get = get;
  x.reload();
  assert.match(x.task().last_error, /QUOTA.*429/);
  x.db.prepare('UPDATE b_intents SET last_error=NULL WHERE id=?').run(x.id);
  x.reload();
  assert.match(x.task().last_error, /未.*交/);
  assert.equal(x.subagentCalls.starts.length, 3);
});

test('本人从原群打回后显式返工，复用工单与席位，逐轮留证，旧会话和旧卡片不能越轮交付或验收', async t => {
  const x = await delivered(t);
  const { id, task, worker, receipts, card, reject, rework } = x;
  const [first] = await receipts();
  assert.equal(first.stage, 'submitted');
  assert.equal(first.criteria, '重复点击只保存一次');
  assert.deepEqual(first.refs, ['report.log']);
  assert.equal((await x.board('rework', rework)).ok, false);
  for (const bad of [{ project_id: 'elsewhere' }, { session_id: 'missing' }, { proposal_id: 'different' },
    { seq: x.proposal.seq }, { intent_id: 'unrelated' }, { attempt: 2 }, { attempt: '1' }, { note: '   ' },
    { note: '字'.repeat(501) }, { note: x.token }, { verdict: 'done', note: {} }, { verdict: 'cancelled' }]) {
    assert.equal((await x.board('review', { ...reject, ...bad })).ok, false, Object.keys(bad)[0]);
  }
  assert.equal((await x.command({ action: 'discussion_review', project_id: 'fixture', session_id: 'root', boardOwner: true, ...reject })).ok, false);
  assert.equal((await x.discussion({ action: 'review', ...reject })).ok, false);
  assert.equal(task().state, 'submitted');
  const decisions = await Promise.all([x.board('review', reject), x.board('review', { ...card, verdict: 'done' })]);
  assert.deepEqual(decisions.map(v => v.ok), [true, false]);
  assert.equal(task().state, 'rejected');
  assert.equal(x.subagentCalls.starts.length, 2);
  const list = await x.discussion({ action: 'list', boardOwner: true });
  assert.equal(list.items.find(e => e.seq === card.seq).state, 'rejected');
  for (const secret of [reject.note, 'report.log', x.token]) assert.ok(!JSON.stringify(list).includes(secret));
  assert.equal((await receipts())[0].reviewNote, reject.note);
  assert.equal((await x.command({ action: 'discussion_rework', project_id: 'fixture', session_id: 'root', ...rework })).ok, false);
  const forged = { ...rework, seat_id: 'peer', note: '换人改做其他任务', model: 'other' };
  const launched = await Promise.all([x.board('rework', forged), x.board('rework', forged)]);
  assert.equal(launched.filter(v => v.ok).length, 1);
  assert.equal(launched.find(v => v.ok).id, id);
  const activation = x.subagentCalls.starts.at(-1);
  assert.deepEqual([x.count(), x.calls.length, x.subagentCalls.starts.length, task().seat_id, activation.delivery],
    [1, 0, 3, 'owner', 'caller']);
  assert.notEqual(activation.childId, worker.agent.session.id);
  assert.notEqual(task().submit_token, x.token);
  assert.equal((await receipts())[0].stage, 'delegated');
  const prompt = activation.prompt[0].text;
  for (const s of [reject.note, 'report.log', '只读核对', '请修一下保存按钮', '仅 ui/save.js', '禁止用 send_message']) assert.ok(prompt.includes(s), s);
  for (const s of [forged.note, '本轮验证', x.token]) assert.ok(!prompt.includes(s));
  assert.equal((await x.intent({ action: 'submit', id, token: x.token, result: '迟到旧卷' }, worker)).ok, false);
  // 甚至项目负责人有其他活跃绑定也不能在这一轮代交。
  bindSeat(x.db, { seat_id: 'owner', sessionId: worker.agent.session.id });
  assert.equal((await x.intent({ action: 'submit', id, result: '旧负责人代交' }, worker)).ok, false);
  const next = { agent: { session: { id: activation.childId, header: { origin: 'subagent' } } } };
  assert.ok((await x.org({ action: 'bind', id, token: task().submit_token, seat_id: 'owner' }, next)).ok);
  assert.equal((await x.intent({ action: 'submit', id, result: '完成', artifacts: [{ ref: task().submit_token }] }, next)).ok, false);
  assert.ok((await x.intent({ action: 'submit', id, result: '回车、双击均通过' }, next)).ok);
  const [old, current] = await receipts();
  assert.equal(old.stage, undefined);
  assert.equal(current.stage, 'submitted');
  assert.equal(current.previousNote, reject.note);
  assert.ok(!JSON.stringify(await x.discussion({ action: 'list' })).includes(reject.note));
  assert.equal(current.inReplyToSeq, x.proposal.seq);
  assert.equal((await x.board('review', { ...card, verdict: 'done' })).ok, false);
  assert.equal((await x.board('review', { ...card, seq: current.seq, verdict: 'done' })).ok, false);
  assert.equal((await x.board('rework', rework)).ok, false);
  const accept = { ...card, seq: current.seq, attempt: 2, verdict: 'done', note: '键盘验证通过' };
  assert.ok((await x.board('review', accept)).ok);
  assert.equal((await x.board('review', accept)).ok, false);
  assert.equal(task().state, 'done');
  assert.deepEqual((await receipts()).map(e => [e.attempt, e.state, e.reviewNote, e.stage]),
    [[1, 'rejected', reject.note, undefined], [2, 'done', accept.note, undefined]]);
  assert.deepEqual(x.db.prepare('SELECT decided_by_role,decided_by_session_id FROM b_attempts ORDER BY attempt').all()
    .map(a => [a.decided_by_role, a.decided_by_session_id]), [['lead','root'], ['lead','root']]);
});

test('返工前核对原执行者、工作目录和上一轮活性，派发故障只能从打回回执重试', async t => {
  const x = await delivered(t);
  const { rework, task } = x;
  assert.ok((await x.board('review', x.reject)).ok);
  const agents = x.services.agents;
  const get = agents.get;
  agents.get = id => id === x.worker.agent.session.id ? { status: 'running' } : get(id);
  assert.match((await x.board('rework', rework)).reason, /上轮/);
  agents.get = get;
  assert.ok((await x.board('member', { seat_id: 'owner', patch: { enabled: false } })).ok);
  assert.equal((await x.board('rework', rework)).ok, false);
  assert.ok((await x.board('member', { seat_id: 'owner', patch: { enabled: true } })).ok);
  const snapshot = x.skills.snapshot;
  x.skills.snapshot = async view => {
    const result = await snapshot(view);
    x.services.workingDirectory.get = () => 'changed';
    return result;
  };
  assert.match((await x.board('rework', rework)).reason, /工作目录/);
  x.services.workingDirectory.get = () => x.dir;
  x.skills.snapshot = snapshot;
  assert.equal(task().state, 'rejected');
  const check = x.services.tools.checkGuards;
  x.services.tools.checkGuards = call => call.name === 'subagent' ? { reason: '拒派' } : undefined;
  assert.equal((await x.board('rework', rework)).ok, false);
  assert.equal(task().state, 'open');
  x.services.tools.checkGuards = check;
  assert.equal((await x.receipts())[0].stage, 'open');
  assert.equal((await x.board('confirm', { ...x.proposal, retry_id: x.id })).ok, false);
  assert.equal((await x.board('rework', rework)).ok, false);
  assert.ok((await x.board('rework', { ...rework, expected_state: 'open' })).ok);
  assert.deepEqual([x.count(), x.subagentCalls.starts.length, task().state], [1, 3, 'delegated']);
});

test('返工会话结束未交卷时，卡片提示核对而不把诊断或临时回复发送到群里', async t => {
  const x = await delivered(t);
  assert.ok((await x.board('review', x.reject)).ok);
  x.services.subagents.startActivation = spec => ({ childId: spec.childId, result: Promise.resolve('临时回复') });
  assert.ok((await x.board('rework', x.rework)).ok);
  const reason = x.task().last_error;
  assert.match(reason, /未收到正式交付/);
  const items = (await x.board('list')).items.filter(e => e.intentId === x.id);
  assert.deepEqual(items.map(e => [e.kind, e.deliveryProblem]), [['proposal', true], ['receipt', true]]);
  const visible = JSON.stringify([items, await x.discussion({ action: 'list' })]);
  assert.ok(!visible.includes(reason) && !visible.includes('临时回复'));
  assert.equal((await x.board('rework', x.rework)).ok, false);
});

test('待验收、待返工的最新交付和原提议跨过群聊最近 200 条仍能操作，结单后自然退出', async t => {
  const x = await delivered(t);
  x.db.exec(`WITH RECURSIVE n(i) AS (VALUES(20) UNION ALL SELECT i+1 FROM n WHERE i<230)
    INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) SELECT 'fixture',i,'message','后续交流',i FROM n`);
  assert.equal((await x.receipts())[0].stage, 'submitted');
  assert.ok((await x.board('review', x.reject)).ok);
  assert.equal((await x.receipts())[0].stage, 'rejected');
  assert.ok((await x.intent({ action: 'close', id: x.id, verdict: 'cancelled' })).ok);
  assert.deepEqual(await x.receipts(), []);
});
test('群聊执行者首包前阻断私信，交付只回原群，普通代理的消息与完成通知仍投递', async t => {
  const x = await channel(t, '__mind_lead__');
  const p = await x.propose();
  const removed = [];
  const recipient = { ...x.exec.agent, inbox: { remove: id => removed.push(id) } };
  const relay = (id, kind, senderSessionId) => x.emitAll('agent/inbox/inserted', {
    agent: recipient, message: { id, source: { kind, senderSessionId } },
  });
  const policies = [];
  const createWorker = id => {
    const agent = { id, session: { id, header: { origin: 'subagent', parentSession: 'root' } },
      ctx: { tools: { guard(fn) { policies.push(fn); return () => {}; } } } };
    x.emitAll('agent/created', { agent });
    return agent;
  };
  let agent, finish;
  x.services.subagents.startActivation = spec => {
    agent = createWorker(spec.childId);
    relay('progress', 'agent-message', agent.id);
    return { childId: agent.id, result: new Promise(resolve => { finish = resolve; }) };
  };
  const task = await x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  assert.ok(task.ok, task.reason);
  assert.equal(policies.length, 1);
  for (const name of ['send_message', 'subagent', 'subagent_fork', 'interrupt_agent', 'unknown_transfer']) {
    assert.match(policies[0]({ name }), /项目群/);
  }
  for (const name of ['edit', 'recall', 'bash', 'skill']) assert.equal(policies[0]({ name }), undefined);
  for (const [name, action] of [['org','bind'], ['intent','submit'], ['intent','checkpoint']]) {
    assert.equal(policies[0]({ name, arguments: { action, id: task.id } }), undefined);
  }
  for (const [name, action] of [['org','open'], ['intent','delegate'], ['intent','close']]) {
    assert.match(policies[0]({ name, arguments: { action, id: task.id } }), /项目群/);
  }
  const { submit_token: token } = x.db.prepare('SELECT submit_token FROM b_intents WHERE id=?').get(task.id);
  const bind = { action: 'bind', id: task.id, token, seat_id: 'peer' };
  assert.equal((await x.org(bind, x.child)).ok, false);
  assert.ok((await x.org(bind, { agent })).ok);
  assert.ok((await x.intent({ action: 'submit', id: task.id, result: '正式回执' }, { agent })).ok);
  const output = [{ type: 'text', text: '工作会话内部文字' }];
  x.emitAll('session/event', agent.session, { type: 'assistant/message', data: { message: { content: output } } });
  x.emitAll('session/event', agent.session, { type: 'turn/end', seq: 2, data: { reason: { kind: 'completed' } } });
  finish({ output });
  await new Promise(resolve => setImmediate(resolve));
  const restarted = createChannelWorkers(x.db);
  assert.ok(restarted.isWorker(agent.id));
  assert.equal(restarted.isWorker(x.child.agent.session.id), false);
  createWorker(agent.id);
  assert.equal(policies.length, 2);
  relay('late', 'agent-message', agent.id);
  relay('settled', 'subagent-settled', agent.id);
  relay('user', 'user', agent.id);
  relay('normal', 'agent-message', 'another-child');
  relay('other', 'subagent-settled', 'another-child');
  assert.deepEqual(removed, ['progress', 'late', 'settled']);
  const items = (await x.board('list')).items;
  assert.deepEqual(items.filter(i => i.kind === 'receipt').map(i => i.body), ['正式回执']);
  assert.equal(items.find(i => i.kind === 'proposal').state, 'submitted');
  assert.doesNotMatch(JSON.stringify(items), /工作会话内部文字/);
  assert.match(policies[0]({ name: 'write' }), /交卷/);
  assert.ok((await x.intent({ action: 'close', id: task.id, verdict: 'done' })).ok);
  assert.equal(policies[0]({ name: 'send_message' }), undefined);
  assert.equal(restarted.isWorker(agent.id), false);
  x.reload();
  relay('after-close', 'agent-message', agent.id);
  assert.deepEqual(removed, ['progress', 'late', 'settled']);
});

test('群聊工单未交卷可在看板重派，原执行者迟到的结束事件不影响新工单且不唤醒主窗口', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const finishes = [];
  x.services.subagents.startActivation = spec => {
    x.subagentCalls.starts.push(spec);
    return { childId: spec.childId, result: new Promise(resolve => finishes.push(resolve)) };
  };
  const start = await x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  assert.ok(start.ok, start.reason);
  const first = x.subagentCalls.starts.at(-1);
  const row = () => x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(start.id);
  assert.equal(row().child_session_id, first.childId);
  x.services.subagentModelSelection = { allowedRoutes: () => [{ provider: 'local', model: 'test' }] };
  const retry = await x.action({ action: 'retry', session_id: 'root', id: start.id,
    provider: 'local', model: 'test', reasoning_effort: 'low' });
  assert.ok(retry.ok, retry.reason);
  const second = x.subagentCalls.starts.at(-1);
  assert.equal(second.delivery, 'caller');
  assert.deepEqual(second.agentOptions, { provider: 'local', model: 'test', reasoningEffort: 'low' });
  assert.notEqual(first.childId, second.childId);
  assert.equal(row().child_session_id, second.childId);
  finishes[0]({ output: [{ type: 'text', text: '旧结果' }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(row().last_error, null);
  const removed = [];
  x.emitAll('agent/inbox/inserted', { agent: { ...x.exec.agent, inbox: { remove: id => removed.push(id) } },
    message: { id: 'late', source: { kind: 'subagent-settled', senderSessionId: first.childId } } });
  assert.deepEqual(removed, ['late']);
  finishes[1]({ stopReason: 'error', diagnostic: '内部信息' });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(row().last_error, /未收到正式交付/);
  assert.doesNotMatch(row().last_error, /内部信息/);
  assert.equal((await x.board('list')).items.some(i => i.kind === 'receipt'), false);
  assert.deepEqual([x.count(), x.calls.length], [1, 0]);
});

test('群卡派单遵守宿主决定、审批和守卫，撤销配置不派发，批准后保留预设、深度和模型限制', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const steps = [];
  const { services } = x;
  const loader = services.loader;
  const submit = async () => {
    const result = await x.board('confirm', card);
    card.retry_id ??= result.id;
    return result;
  };
  services.preExecute = () => { steps.push('pre'); return 'deny'; };
  assert.equal((await submit()).ok, false);
  assert.deepEqual(steps, ['pre']);
  services.preExecute = () => { steps.push('pre'); return 'ask'; };
  assert.equal((await submit()).ok, false);
  services.approval = { request: () => { steps.push('ask'); return 'rejected'; } };
  assert.equal((await submit()).ok, false);
  delete services.loader;
  assert.equal((await submit()).ok, false);
  services.loader = loader;
  services.approval.request = () => { steps.push('ask'); return 'allowed-once'; };
  services.tools.checkGuards = exec => {
    if (exec.name === 'subagent') { steps.push('guard'); exec.deferContext({}); exec.concludeTurn(); }
  };
  Object.assign(services.dispatchConfig, { maxDepth: 2, agentPreset: 'standard', agentOptions: { maxTokens: 1234 } });
  services.subagentModelSelection = { defaultRoute: () => ({ provider: 'local', model: 'test' }) };
  services.dispatchConfig.modelSelection = false;
  assert.equal(x.subagentCalls.starts.length, 1);
  const started = await submit();
  assert.ok(started.ok, started.reason);
  assert.deepEqual(steps.slice(-3), ['pre','ask','guard']);
  const spec = x.subagentCalls.starts.at(-1);
  assert.deepEqual([spec.delivery, spec.agentPreset, spec.maxDepth, spec.agentOptions],
    ['caller', 'standard', 2, { maxTokens: 1234 }]);
});

test('审批途中重载保留待确认卡，凭据不能抢绑或代交，旧批准不会重启写任务', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const waiting = Promise.withResolvers();
  const decision = Promise.withResolvers();
  x.services.preExecute = () => 'ask';
  x.services.approval = { request: () => { waiting.resolve(); return decision.promise; } };
  const pending = x.board('confirm', card);
  await waiting.promise;
  const task = () => x.db.prepare('SELECT * FROM b_intents').get();
  const { id, submit_token: token } = task();
  assert.equal(task().child_session_id, null);
  assert.equal((await x.org({ action: 'bind', id, token, seat_id: 'peer' }, x.child)).ok, false);
  assert.equal((await x.intent({ action: 'submit', id, token, result: '伪造' }, x.child)).ok, false);
  x.reload();
  decision.resolve('allowed-once');
  assert.equal((await pending).ok, false);
  assert.equal(task().state, 'open');
  assert.equal(x.subagentCalls.starts.length, 1);
  assert.ok((await x.board('confirm', { ...card, retry_id: id })).ok);
  assert.equal(x.subagentCalls.starts.length, 2);
});

test('审批中根目录改变直接停止，迟到的批准不能启动新目录的写任务', async t => {
  const x = await channel(t);
  const p = await x.propose();
  x.services.preExecute = () => 'ask';
  x.services.approval = { request: () => { x.services.workingDirectory.get = () => 'other'; return 'allowed-once'; } };
  const result = await x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  assert.equal(result.ok, false);
  assert.equal(x.subagentCalls.starts.length, 1);
  assert.equal(x.db.prepare('SELECT count(*) n FROM b_channel_runs').get().n, 0);
});

test('群聊确认时宿主禁派、执行守卫不可用或根窗口变更都不得转发给其他主会话', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const check = x.services.tools.checkGuards;
  x.services.tools.checkGuards = call => call.name === 'subagent' ? { reason: '拒派' } : undefined;
  const refused = await x.board('confirm', card);
  assert.equal(refused.ok, false);
  assert.equal(refused.state, 'open');
  assert.equal(x.subagentCalls.starts.length, 1);
  x.services.tools.checkGuards = check;
  x.services.subagents.startActivation = spec => {
    x.emitAll('agent/created', { agent: { session: { id: spec.childId, header: { origin: 'subagent' } } } });
    return { childId: spec.childId, result: Promise.resolve() };
  };
  const noGuard = await x.board('confirm', { ...card, retry_id: refused.id });
  assert.equal(noGuard.ok, false);
  assert.equal(noGuard.state, 'open');
  const original = x.services.subagents.startActivation;
  delete x.services.subagents.startActivation;
  const unavailable = await x.board('confirm', { ...card, retry_id: refused.id });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.state, 'open');
  x.services.subagents.startActivation = original;
  const snapshot = x.skills.snapshot;
  x.skills.snapshot = async view => {
    const r = await snapshot(view);
    x.services.agents.get = () => ({ session: { id: 'other', header: {} } });
    return r;
  };
  assert.equal((await x.board('confirm', { ...card, retry_id: refused.id })).ok, false);
  assert.deepEqual([x.count(), x.calls.length], [1, 0]);
  assert.equal((await x.board('list')).ok, false);
});

test('群聊 Lead 在同一项目中可点名、提议派给真实成员，换主会话可精读原话', async t => {
  const x = await channel(t, '__mind_lead__');
  assert.match(x.subagentCalls.starts[0].prompt[0].text, /你是主会话的 Lead/);
  assert.match(x.subagentCalls.starts[0].prompt[0].text, /propose/);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM b_seats').get().n, 2);
  const p = await x.propose();
  assert.ok(p.ok, p.reason);
  const newRoot = { agent: { session: { id: 'other-root', header: {} } } };
  assert.match(x.catalog(newRoot), /fixture.*最新 #3/);
  assert.doesNotMatch(x.catalog(newRoot), /请修一下保存按钮|背景资料/);
  const list = await x.tools.discussion.execute({ action: 'list', project_id: 'fixture', seq: 2 }, newRoot);
  assert.deepEqual(list.items.map(i => i.body), ['背景资料', '请修一下保存按钮']);
  const recent = await x.tools.discussion.execute({ action: 'list', project_id: 'fixture', limit: 2 }, newRoot);
  assert.deepEqual(recent.items.map(item => item.seq), [2, 3]);
  assert.equal(recent.entries, undefined);
  const reply = await x.discussion({ action: 'post', body: '这条来自主会话', silent: true });
  assert.equal(reply.entry.seatId, list.lead.seatId);
  assert.notEqual(reply.entry.authorName, '你');
  assert.deepEqual((await x.board('post', { body: '@Astra 帮我看看' })).seatIds, [list.lead.seatId]);
  assert.equal((await x.propose({ seat_id: list.lead.seatId })).ok, false);
});

test('群聊 Lead 与普通成员只读项目和组织共享资料，同名私有记忆及其他项目文档不可见', async t => {
  const x = await channel(t, '__mind_lead__');
  const docs = x.tools.document;
  const shared = await docs.execute({ op: 'write', scope: 'project:fixture', title: '按钮交互', body: '允许共享的记录' }, x.exec);
  const other = await docs.execute({ op: 'write', scope: 'project:other', title: '另一份交互', body: '其他项目的记录' }, x.exec);
  assert.ok(shared.ok, shared.reason);
  assert.ok(other.ok, other.reason);
  for (const [scope, title] of [['project:fixture', '保存用例 双击'], ['seat:fixture/peer', '保存用例 私密'], ['project:other', '保存用例 跨项目']]) {
    const r = await x.tools.remember.execute({ kind: 'fact', title, sourceType: 'verified', evidence: '用例', scope, ifWrong: '验收失败', supports: [] }, x.exec);
    assert.ok(r.ok, r.reason);
  }
  await x.board('stop');
  await x.board('post', { seat_ids: ['peer'], body: '读一下' });
  const peer = { agent: { session: { id: x.subagentCalls.starts.at(-1).childId, header: { origin: 'subagent' } } } };
  for (const actor of [x.child, peer]) {
    assert.equal(x.sections['mind:extract'](actor), '', '群内只读发言不注入写记忆、工单或经验整理指令');
    assert.equal(x.sections['mind:workflow'](actor), '');
    assert.match(x.catalog(actor), /只.*共享/);
    const recall = extra => x.tools.recall.execute({ query: '保存用例', ...extra }, actor);
    const r = await recall({});
    assert.deepEqual(r.items.map(i => i.title), ['保存用例 双击']);
    for (const extra of [{ projects: ['other'] }, { member: 'peer' }, { mode: 'continue' }, { cross_seat: true }]) {
      assert.equal((await recall(extra)).ok, false);
    }
    assert.ok((await docs.execute({ op: 'read', id: shared.id }, actor)).ok);
    assert.equal((await docs.execute({ op: 'read', id: other.id }, actor)).ok, false);
    assert.equal((await docs.execute({ op: 'write', title: '越界', body: '不应写入' }, actor)).ok, false);
    assert.doesNotMatch(x.catalog(actor), /跨项目|私密/);
  }
});

test('群聊 Lead 可分别提议同岗两席并行工作，同席重复开工被拦住', async t => {
  const x = await channel(t, '__mind_lead__');
  const first = await x.propose();
  const second = await x.propose({ seat_id: 'owner', title: '独立补测试', write_scope: 'test/save.js', criteria: '双击用例可复现' });
  assert.ok(first.ok && second.ok);
  const confirm = p => x.board('confirm', { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir });
  assert.ok((await confirm(first)).ok);
  assert.ok((await confirm(second)).ok);
  assert.deepEqual(x.db.prepare("SELECT seat_id FROM b_intents WHERE state='delegated' ORDER BY seat_id").all().map(r => r.seat_id), ['owner', 'peer']);
  await x.board('stop');
  await x.board('post', { body: '再补一条', seat_ids: ['peer'] });
  const actor = { agent: { session: { id: x.subagentCalls.starts.at(-1).childId, header: { origin: 'subagent' } } } };
  const blocked = await confirm(await x.propose({}, actor));
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /执行其他工单/);
  assert.deepEqual([x.count(), x.calls.length, x.subagentCalls.starts.length], [2, 0, 4]);
});

test('群聊确认重新检查目标和根窗口，席位暂停、技能失效、项目关闭时不留空单', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const confirm = () => x.board('confirm', card);
  assert.ok((await x.board('member', { seat_id: 'peer', patch: { enabled: false } })).ok);
  assert.equal((await confirm()).ok, false);
  assert.ok((await x.board('member', { seat_id: 'peer', patch: { enabled: true } })).ok);
  x.state.complete = false;
  assert.equal((await confirm()).ok, false);
  x.state.complete = true;
  const snapshot = x.skills.snapshot;
  x.skills.snapshot = async view => {
    const result = await snapshot(view);
    x.db.prepare("UPDATE b_projects SET state='done' WHERE project_id='fixture'").run();
    return result;
  };
  assert.equal((await confirm()).ok, false);
  assert.equal((await x.board('list')).projectEnded, true);
  assert.equal((await x.propose()).ok, false);
  assert.deepEqual([x.count(), x.calls.length], [0, 0]);
});

test('群聊确认后宿主拒派，旧确认不能重新派活，显式重试沿用原单', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  const original = x.services.subagents.startActivation;
  x.services.subagents.startActivation = async () => { throw new Error('fixture'); };
  const failed = await x.board('confirm', card);
  assert.equal(failed.ok, false);
  const item = (await x.board('list')).items.find(i => i.kind === 'proposal');
  assert.equal(item.state, 'open');
  x.services.subagents.startActivation = original;
  assert.equal((await x.board('confirm', card)).ok, false);
  assert.equal((await x.board('confirm', { ...card, retry_id: item.intentId })).ok, true);
  assert.deepEqual([x.count(), x.calls.length, x.subagentCalls.starts.length], [1, 0, 2]);
});

test('群聊确认前的原话与提议跨过 200 条仍可见，决策只追加一次，旧卡不能重放', async t => {
  const x = await channel(t);
  const p = await x.propose();
  const original = () => x.db.prepare("SELECT * FROM b_project_discussion WHERE kind='proposal'").get();
  const before = original();
  x.db.exec(`WITH RECURSIVE n(i) AS (VALUES(4) UNION ALL SELECT i+1 FROM n WHERE i<210)
    INSERT INTO b_project_discussion(project_id,seq,kind,body,created_at) SELECT 'fixture',i,'message','后续交流',i FROM n`);
  assert.equal((await x.board('list')).items.find(i => i.seq === p.seq).quote.excerpt, '请修一下保存按钮');
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  assert.ok((await x.board('dismiss', card)).ok);
  assert.ok((await x.board('dismiss', card)).ok);
  assert.equal((await x.board('confirm', card)).ok, false);
  assert.deepEqual(original(), before);
  assert.equal((await x.board('list')).items.some(i => i.seq === p.seq), false);
  const old = await x.discussion({ action: 'list', seq: p.seq });
  assert.equal(old.items.at(-1).state, 'declined');
  assert.deepEqual(x.db.prepare("SELECT actor_session_id,in_reply_to_seq FROM b_project_discussion WHERE kind='decision'")
    .all().map(r => [r.actor_session_id, r.in_reply_to_seq]), [['root', p.seq]]);
});

test('拒绝提议或停止发言后不能再派单', async t => {
  const x = await channel(t);
  const p = await x.propose();
  assert.ok(p.ok, p.reason);
  const card = { seq: p.seq, proposal_id: p.proposalId, work_directory: x.dir };
  assert.ok((await x.board('dismiss', card)).ok);
  assert.equal((await x.board('confirm', card)).ok, false);
  assert.equal((await x.board('list')).items.find(i => i.kind === 'proposal').state, 'declined');
  await x.board('stop');
  assert.equal((await x.propose()).ok, false);
  assert.deepEqual([x.count(), x.calls.length], [0, 0]);
});

test('按项目查席位和负责人，只验证目标项目，未知项目不回退到全组织', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  assert.ok((await x.org({ ...bootstrap, project_id: 'other', owner_seat_id: 'second',
    post_id: 'second-planner', skills: ['runtime-one'] })).ok);
  await x.org({ action: 'open', project_id: 'fixture', seat_id: 'peer', post_id: 'planner' });
  x.state.loads.length = 0;
  const list = project_id => x.org({ action: 'list', project_id });
  const scoped = await list(' fixture ');
  assert.deepEqual(scoped.seats.map(s => s.seatId), ['owner', 'peer']);
  assert.ok(scoped.seats.every(s => s.ready));
  const { projects } = await x.org({ action: 'project_list', project_id: 'fixture', state: 'all' });
  assert.deepEqual(projects.map(p => p.projectId), ['fixture']);
  assert.ok(projects[0].ownerReady);
  assert.deepEqual((await list('missing')).seats, []);
  assert.deepEqual((await list('  ')).seats, []);
  assert.deepEqual((await list(null)).seats, []);
  assert.deepEqual((await x.org({ action: 'project_list', project_id: 1 })).projects, []);
  assert.ok(!x.state.loads.some(([name]) => name === 'runtime-one'));
  assert.equal((await list()).seats.length, 3);
});

test('重扫：当前 agent 的预设、运行时、本机技能同一视图；无作用域 get 必定查不到', async t => {
  const x = host(t);
  await x.org({ ...bootstrap, skills: x.state.items.map(i => i.name) });
  const result = await x.scan();
  assert.equal(result.resolved, 3);
  assert.equal(result.unresolved, 0);
  assert.equal((await x.owner()).state, 'ready');
  assert.ok(x.state.snapshots.length && x.state.loads.length >= 3);
  for (const view of [...x.state.snapshots, ...x.state.loads.map(row => row[1])]) {
    assert.equal(view.scope, x.exec.agent);
    assert.equal(view.cwd, x.dir);
    assert.equal(view.signal, x.exec.signal);
  }
  const other = { ...x.exec, agent: { session: { id: 'other', header: {} } } };
  assert.equal((await x.owner(other)).state, 'blocked', '不能借用别的预设的全局 ready 行');
  assert.equal((await x.owner()).ready, true);
});

test('目录层按当前 Agent 取证：A/B 交替、未核验、子会话、失效及销毁都不借用共享结论', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  x.exec.agent.session.header.cwd = project.project_id;
  const other = (id, header = {}) => ({ ...x.exec, agent: { id, session: { ...x.exec.agent.session, id,
    header: { cwd: project.project_id, ...header } } } });
  const b = other('other'), child = other('child', { origin: 'subagent' });
  assert.equal((await x.owner(b)).state, 'blocked');
  assert.match(x.catalog(), /fixture\/owner\s+✅ 就绪/);
  assert.match(x.catalog(b), /缺少技能 `dsh-doc`/);
  assert.equal((await x.owner()).state, 'ready');
  assert.match(x.catalog(b), /缺少技能 `dsh-doc`/);
  assert.doesNotMatch(x.catalog(child), /fixture|就绪|技能待复验/, '只有目录名时不展示项目席位');
  bindSeat(x.db, { seat_id: 'owner', sessionId: 'child' });
  assert.match(x.catalog(child), /技能待复验/);
  assert.doesNotMatch(x.catalog({}), /fixture|就绪|技能待复验/, '无项目线索不自动展开席位');
  assert.equal((await x.owner(null)).state, 'pending', '无调用上下文不借上次根视图');
  assert.equal((await x.board()).now.projects[0].ownerReady, true);
  x.services.skills = { get: x.skills.get };
  assert.match(x.catalog(), /技能待复验/, '现代宿主丢失 snapshot，不退回旧版持久化视图');
  assert.equal((await x.owner(child)).state, 'pending');
  x.services.skills = x.skills;
  assert.match(x.catalog(other('root')), /技能待复验/, '重建 Agent，即使同名也不能沿用旧证据');
  assert.equal((await x.owner(child)).state, 'blocked');
  assert.match(x.catalog(child), /缺少技能 `dsh-doc`/);
  assert.equal((await x.board()).now.projects[0].ownerReady, true, '子会话不写共享投影');
  x.events['skills/change']();
  for (const scope of [x.exec, b, child]) assert.match(x.catalog(scope), /技能待复验/);
  await new Promise(resolve => setImmediate(resolve));
  for (const scope of [b, child]) assert.match(x.catalog(scope), /技能待复验/);
  await x.scan();
  assert.match(x.catalog(), /✅ 就绪/);
  x.services.workingDirectory.get = () => 'different';
  assert.match(x.catalog(), /技能待复验/);
  x.services.workingDirectory.get = () => x.dir;
  await x.owner();
  x.events['session/event'](x.exec.agent.session, { type: 'user/message', data: { source: { kind: 'skill-catalog', form: 'catalog', entries: [] } } });
  assert.match(x.catalog(), /技能待复验/);
  await x.owner();
  x.events['agent/disposed']({ agent: x.exec.agent });
  assert.match(x.catalog(), /技能待复验/);
});

test('模型调用 guard：只检查当前技能，拒绝不读正文不派发，未知待复验，解除后原单重试', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  await x.org({ ...bootstrap, action: 'post_create', post_id: 'worker', name: '成员', skills: ['runtime-one'] });
  await x.org({ action: 'open', seat_id: 'peer', post_id: 'worker', project_id: 'fixture' });
  const task = await x.intent({ action: 'open', title: '重试', criteria: '有依据', project_id: 'fixture' });
  const dispatch = { action: 'delegate', seat_id: 'peer', id: task.id };
  const probes = [];
  x.services.tools.checkGuards = call => {
    probes.push(call);
    if (call.arguments.name === 'dsh-doc') return { reason: 'private fixture' };
  };
  x.state.loads.length = 0;
  const seats = (await x.org({ action: 'list' })).seats;
  assert.deepEqual(seats.map(s => s.state), ['blocked', 'ready']);
  assert.deepEqual(x.state.loads.map(([name]) => name), ['runtime-one']);
  assert.deepEqual(new Set(probes.map(p => p.arguments.name)), new Set(['dsh-doc', 'runtime-one']));
  assert.ok(probes.every(p => Object.keys(p.arguments).length === 1));
  for (const call of probes) {
    assert.equal(call.name, 'skill');
    assert.equal(call.definition, x.services.tools.get('skill', x.exec.agent));
    assert.equal(call.agent, x.exec.agent);
    assert.equal(call.toolStep, x.exec.toolStep);
    assert.equal(call.signal, x.exec.signal);
    assert.ok(Object.isFrozen(call.arguments));
  }
  const refusal = await x.intent(dispatch);
  assert.equal(refusal.ok, false);
  assert.match(refusal.reason, /负责人.*dsh-doc.*reindex/);
  assert.doesNotMatch(JSON.stringify([seats, refusal, x.catalog(), await x.board()]), /private fixture/);
  assert.equal(x.calls.length, 0);
  for (const guard of [undefined, () => { throw Error('private fixture'); }, () => ({})]) {
    x.services.tools.checkGuards = guard;
    assert.equal((await x.owner()).state, 'pending');
    assert.equal((await x.intent(dispatch)).ok, false);
    assert.equal(x.calls.length, 0);
  }
  x.services.tools.checkGuards = () => undefined;
  assert.equal((await x.owner({ ...x.exec, toolStep: {} })).state, 'pending', '不能确认步骤声明时不放行');
  x.services.skills = { ...x.skills, async get(name, view) {
    const def = await x.skills.get(name, view);
    if (name === 'dsh-doc') x.services.tools.checkGuards = call => call.arguments.name === 'dsh-doc' ? { reason: 'private fixture' } : undefined;
    return def;
  } };
  assert.equal((await x.intent(dispatch)).ok, false, '在加载期间被禁止也不得派发');
  assert.equal(x.calls.length, 0);
  x.services.skills = x.skills;
  x.services.tools.checkGuards = () => undefined;
  assert.equal((await x.intent(dispatch)).ok, true);
  assert.equal(x.calls.length, 1);
});

test('完整发现的真缺失、不可调用、未知与失效截然不同；看板不把未知画成缺失', async t => {
  const x = host(t);
  await x.org(bootstrap);
  for (const mode of ['missing', 'disabled', 'definition-disabled', 'withdrawn', 'incomplete', 'throws', 'no-service', 'ready']) {
    x.state.items = mode === 'missing' ? [] : [summary('dsh-doc')];
    x.state.complete = mode !== 'incomplete';
    if (mode === 'disabled') x.state.items[0].invocation.modelInvocable = false;
    x.services.skills = mode === 'no-service' ? undefined : { ...x.skills, async get(name, view) {
      if (mode === 'throws') throw new Error('provider down');
      if (mode === 'withdrawn') return undefined;
      if (mode === 'definition-disabled') return { ...summary(name), invocation: { modelInvocable: false } };
      return x.skills.get(name, view);
    } };
    const expected = ['incomplete', 'throws'].includes(mode) ? 'pending' : mode === 'no-service' ? 'unverified'
      : mode === 'ready' ? 'ready' : 'blocked';
    await x.scan();
    assert.equal((await x.owner()).state, expected, mode);
    const seat = (await x.board()).people.seats[0];
    assert.equal(seat.state, expected, mode);
    assert.equal(seat.skills[0].resolved, expected === 'blocked' ? false : expected === 'ready' ? true : null, mode);
  }
  markAllSkillRefsStale(x.db);
  assert.equal((await x.board()).people.seats[0].skills[0].resolved, null);
  x.db.prepare("UPDATE b_skill_refs SET name='other', checked_at=1, resolved=1").run();
  assert.equal(seatStatus(x.db)[0].state, 'pending', '同数量不同名字不能顶替');
});

test('执行主机目录、资源约束、工具可见性与取消不能回退到本机', async t => {
  const x = host(t);
  await x.org(bootstrap);
  x.services.workingDirectory = { host: () => ({ id: 'remote', cwd: '/repo' }), ensure() { throw Error('unexpected local'); } };
  x.services.toolExecHosts = { allowHostSwitch: false };
  x.state.items[0].resourceBase = { kind: 'directory', path: '/local' };
  await x.scan();
  assert.equal((await x.owner()).state, 'blocked');
  x.state.items[0].resourceBase.host = 'remote';
  await x.scan();
  assert.equal((await x.owner()).ready, true);
  const view = x.state.loads.at(-1)[1];
  assert.deepEqual([view.host, view.cwd], ['remote', '/repo']);
  x.services.tools.get = () => undefined;
  assert.equal((await x.owner()).ready, false);
  x.services.tools.get = () => ({});
  assert.equal((await x.owner({ ...x.exec, toolStep: { declares: () => false } })).state, 'blocked');
  x.services.workingDirectory.host = () => { throw Error('unavailable'); };
  assert.equal((await x.owner()).state, 'pending');
  assert.equal((await x.org(bootstrap, { ...x.exec, signal: AbortSignal.abort() })).ok, false);
});

test('bootstrap/open/reopen 失败没有项目事件；可补齐后原参重试，不丢席位绑定', async t => {
  const x = host(t);
  x.state.items = [];
  const made = await x.org(bootstrap);
  assert.equal(made.ok, false);
  assert.match(made.reason, /负责人.*dsh-doc.*reindex/);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_projects').get().n, 0);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_project_events').get().n, 0);
  assert.equal((await x.org({ action: 'project_open', ...project })).ok, false);
  await x.org({ ...bootstrap, action: 'post_create', post_id: 'worker', name: '成员', skills: [] });
  await x.org({ action: 'open', seat_id: 'peer', post_id: 'worker', project_id: project.project_id });
  const task = await x.intent({ action: 'open', title: '尝试绕过准备阶段', criteria: '不得派出' });
  const dispatch = { action: 'delegate', id: task.id, seat_id: 'peer' };
  assert.match((await x.intent(dispatch)).reason, /负责人.*立项校验/);
  assert.equal(x.calls.length, 0);
  x.db.prepare("UPDATE b_seats SET session_id='bound', bound_at=5 WHERE seat_id='owner'").run();
  x.state.items = [summary('dsh-doc')];
  x.state.complete = false;
  assert.equal((await x.org(bootstrap)).ok, false);
  x.state.complete = true;
  assert.equal((await x.org(bootstrap)).ok, true);
  assert.equal((await x.org(bootstrap)).project.created, false);
  assert.equal((await x.org({ ...bootstrap, owner_seat_id: 'imposter' })).ok, false);
  assert.equal(x.db.prepare("SELECT 1 FROM b_seats WHERE seat_id='imposter'").get(), undefined);
  assert.equal((await x.org({ action: 'open', seat_id: 'owner', project_id: 'fixture', post_id: 'worker' })).ok, false);
  assert.equal((await x.intent({ action: 'close', id: task.id, verdict: 'cancelled' })).ok, true);
  assert.equal(x.db.prepare("SELECT session_id FROM b_seats WHERE seat_id='owner'").get().session_id, 'bound');
  assert.equal((await x.org({ action: 'project_close', project_id: 'fixture', verdict: 'done' })).ok, true);
  const reopen = { action: 'project_reopen', project_id: 'fixture', reason: '再次验证' };
  x.state.items = [];
  assert.equal((await x.org(reopen)).ok, false);
  assert.equal(x.db.prepare('SELECT state FROM b_projects').get().state, 'done');
  x.state.items = [summary('dsh-doc')];
  assert.equal((await x.org(reopen)).ok, true);
  assert.deepEqual(x.db.prepare('SELECT action FROM b_project_events ORDER BY id').all().map(x => x.action), ['opened', 'closed', 'reopened']);
});

test('已开项目：Owner 现场失效，其他 ready 席位不得代派；诊断、交卷、重试仍可走', async t => {
  const x = host(t);
  assert.equal((await x.org(bootstrap)).ok, true);
  await x.org({ ...bootstrap, action: 'post_create', post_id: 'worker', name: '成员', skills: [] });
  await x.org({ action: 'open', seat_id: 'dev', post_id: 'worker', project_id: 'fixture' });
  const open = { action: 'open', title: '任务', criteria: '有依据', project_id: 'fixture' };
  const explicit = await x.intent(open);
  const inherited = await x.intent({ ...open, project_id: undefined });
  const running = await x.intent(open);
  const dispatch = id => x.intent({ action: 'delegate', id, seat_id: 'dev' });
  assert.equal((await dispatch(running.id)).ok, true);
  const row = id => x.db.prepare('SELECT * FROM b_intents WHERE id=?').get(id);
  x.state.items = [];
  // 新群聊 silent 纯留言不点席位、不查席位技能，允许落库；点名席位/回复则走现场 seatReadyError 拦截。
  const message = await x.discussion({ action: 'post', body: '故障记录', silent: true });
  assert.ok(message.ok, message.reason);
  assert.ok((await x.discussion({ action: 'list' })).ok);
  assert.equal((await x.intent(open)).ok, false);
  for (const id of [explicit.id, inherited.id]) {
    const r = await dispatch(id);
    assert.equal(r.ok, false);
    assert.match(r.reason, /负责人.*dsh-doc.*reindex/);
    assert.deepEqual([row(id).state, row(id).submit_token, row(id).seat_id], ['open', null, null]);
  }
  const namedPost = await x.discussion({ action: 'post', body: 'owner 失效时点名也不许代派', seat_ids: ['dev'] });
  assert.equal(namedPost.ok, false);
  assert.match(namedPost.reason, /负责人.*dsh-doc.*reindex/);
  assert.equal(x.db.prepare("SELECT COUNT(*) n FROM b_project_discussion WHERE body = 'owner 失效时点名也不许代派'").get().n, 0,
    '拒发时不写用户消息行');

  for (const target of [{ seat_id: 'dev' }, { seat_ids: ['dev'] }]) {
    const reply = { action: 'reply', seq: message.entry.seq, ...target };
    const toolRes = await x.discussion(reply);
    assert.equal(toolRes.ok, false);
    assert.match(toolRes.reason, /负责人.*dsh-doc.*reindex/);
    assert.match((await x.command({ ...reply, project_id: 'fixture' }, 'mind-discussion')).reason, /负责人.*reindex/);
  }
  const httpReply = await x.action({ action: 'discussion_reply', project_id: 'fixture', seq: message.entry.seq, seat_id: 'dev', session_id: 'root' });
  assert.equal(httpReply.ok, false, '认证 HTTP 路由 discussion_reply 同样被负责人现场失效拦截');
  assert.equal(x.subagentCalls.starts.length, 0, 'owner 失效时不得调用 subagents.startActivation');
  assert.equal(x.subagentCalls.prompts.length, 0, 'owner 失效时不得调用 subagents.prompt');
  assert.equal(x.calls.length, 1);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_intents').get().n, 3);
  assert.equal((await x.board()).now.projects[0].ownerReady, false);
  assert.equal((await x.org({ action: 'project_list' })).projects[0].ownerReady, false);
  const child = { agent: { session: { id: 'child', header: { origin: 'subagent' } } } };
  assert.ok((await x.org({ action: 'bind', id: running.id, token: row(running.id).submit_token, seat_id: 'dev' }, child)).ok);
  assert.ok((await x.intent({ action: 'submit', id: running.id, result: '故障原因已说明' }, child)).ok);
  assert.ok((await x.intent({ action: 'close', id: running.id, verdict: 'rejected', note: '补充' })).ok);
  x.state.snapshots.length = 0;
  assert.equal((await x.command({ action: 'reopen', id: running.id })).ok, false);
  assert.equal(x.state.snapshots.at(-1)?.signal, x.exec.signal, '看板命令复验必须透传取消信号');
  assert.equal((await x.action({ action: 'reopen', id: running.id })).ok, false);
  assert.equal((await x.intent({ action: 'reopen', id: running.id })).ok, false);
  x.state.items = [summary('dsh-doc')];
  const noRoot = await x.action({ action: 'reopen', id: running.id, agent: x.exec.agent }, 'unknown');
  assert.equal(noRoot.ok, false);
  assert.match(noRoot.reason, /负责人.*在线根会话.*org reindex/);
  assert.doesNotMatch(noRoot.reason, /宿主无 skills 服务/);
  assert.equal(row(running.id).state, 'rejected');
  x.services.skills = undefined;
  assert.match((await x.action({ action: 'reopen', id: running.id })).reason, /宿主无 skills 服务/);
  x.services.skills = x.skills;
  assert.equal((await x.action({ action: 'reopen', id: running.id })).ok, true);
  assert.equal((await x.org({ action: 'project_list' })).projects[0].ownerReady, true);
  assert.equal((await dispatch(explicit.id)).ok, true);
  assert.equal((await dispatch(inherited.id)).ok, true);
  assert.equal(x.calls.length, 3);
});

test('组合根：派单透传步骤与 signal；群聊走 startActivation/prompt 不伪造 toolStep，启动失败不落幽灵 session_id', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  const { id } = await x.intent({ action: 'open', title: '派发', criteria: '一次', project_id: 'fixture' });
  const dispatch = { action: 'delegate', id, seat_id: 'owner' };
  const denied = await x.intent(dispatch, { ...x.exec, signal: undefined });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /AbortSignal/);
  const row = x.db.prepare('SELECT state, seat_id, submit_token, last_error FROM b_intents WHERE id=?').get(id);
  assert.deepEqual([row.state, row.seat_id, row.submit_token, row.last_error], ['open', null, null, null]);
  assert.equal(x.calls.length, 0);
  assert.ok((await x.intent(dispatch)).ok);
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].toolStep, x.exec.toolStep);
  assert.equal(x.calls[0].agent, x.exec.agent);
  assert.equal(x.calls[0].signal, x.exec.signal);
  assert.equal(x.calls[0].calls[0].type, 'tool-call');

  // 新群聊首次 startActivation、续聊 prompt；不经过 tools.execute 的 subagent 工具，也不伪造 toolStep。
  const { entry } = await x.discussion({ action: 'post', body: '请回复' });
  assert.equal(x.subagentCalls.starts.length, 1, '首次派席位走 subagents.startActivation');
  const spec = x.subagentCalls.starts[0];
  assert.equal(spec.delivery, 'caller');
  assert.equal(spec.parent, x.exec.agent, 'parent 是宿主在线根 Agent 对象');
  assert.equal(spec.toolStep, undefined, 'startActivation 不伪造 toolStep');
  assert.ok(Array.isArray(spec.prompt) && spec.prompt[0].type === 'text');
  const childId = spec.childId;
  assert.equal(x.db.prepare('SELECT session_id FROM b_group_members WHERE seat_id=?').get('owner').session_id, childId);

  // 子会话 turn/end 写回正文后释放话筒，下一条经 mind-discussion 命令请求续聊。
  x.emitAll('session/event', { header: { id: childId, origin: 'subagent' }, id: childId }, { seq: 1, type: 'turn/start', data: {} });
  x.emitAll('session/event', { header: { id: childId, origin: 'subagent' }, id: childId }, {
    seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '成员已收到' }] } },
  });
  x.emitAll('session/event', { header: { id: childId, origin: 'subagent' }, id: childId }, {
    seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } },
  });
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));

  const reply = { action: 'reply', project_id: 'fixture', seq: entry.seq, seat_id: 'owner' };
  const viaCommand = await x.command(reply, 'mind-discussion');
  assert.equal(viaCommand.ok, true, viaCommand.reason);
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.subagentCalls.starts.length, 1, '续聊不重复 startActivation');
  assert.equal(x.subagentCalls.prompts.length, 1, '续聊走 subagents.prompt');
  assert.equal(x.subagentCalls.prompts[0].payload.childSessionId, childId);
  assert.equal(x.subagentCalls.prompts[0].payload.delivery, 'queue');
  assert.equal(x.subagentCalls.prompts[0].payload.toolStep, undefined);
  assert.equal(x.calls.length, 1, '群聊派席位/续聊均不调用 tools.execute 派 subagent');
  const listed = await x.discussion({ action: 'list' });
  assert.ok(listed.items.some(item => item.kind === 'seat' && item.body === '成员已收到'));

  // 结束 owner 续聊回合释放串行话筒，让后续 peer-fail 能立即进入启动。
  x.emitAll('session/event', { header: { id: childId, origin: 'subagent' }, id: childId }, { seq: 4, type: 'turn/start', data: {} });
  x.emitAll('session/event', { header: { id: childId, origin: 'subagent' }, id: childId }, {
    seq: 6, type: 'turn/end', data: { reason: { kind: 'completed' } },
  });
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));

  // 新席位首次 startSession 抛错：不预占脏 session_id，失败落 event 提示而非成员正文。
  const madePost = await x.org({ action: 'post_create', post_id: 'worker', name: '成员', identity: '负责协作。', rules: ['给出依据。'], skills: [] });
  assert.equal(madePost.ok, true, madePost.reason);
  const openedPeer = await x.org({ action: 'open', seat_id: 'peer-fail', post_id: 'worker', project_id: 'fixture' });
  assert.equal(openedPeer.ok, true, openedPeer.reason);
  x.services.subagents.startActivation = () => { throw new Error('startSession 宿主拒绝'); };
  const failPost = await x.discussion({ action: 'post', body: '叫新席位', seat_ids: ['peer-fail'] });
  assert.equal(failPost.ok, true, failPost.reason);
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(x.db.prepare('SELECT session_id FROM b_group_members WHERE seat_id=?').get('peer-fail')?.session_id ?? null, null,
    'startSession 抛错时不写幽灵 session_id');
  assert.equal(x.db.prepare("SELECT COUNT(*) n FROM b_project_discussion WHERE kind='message' AND seat_id='peer-fail'").get().n, 0);
  const eventBodies = x.db.prepare("SELECT body FROM b_project_discussion WHERE kind='event'").all().map(r => r.body);
  assert.ok(eventBodies.some(b => b.includes('没说成') && b.includes('startSession 宿主拒绝')), JSON.stringify(eventBodies));
  assert.equal(x.calls.length, 1);
});

test('讨论单席及多席：目标待复验必须点名席位、技能与补救，拒绝时不建单', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  await x.org({ ...bootstrap, action: 'post_create', post_id: 'worker', name: '成员', skills: ['runtime-one'] });
  await x.org({ action: 'open', seat_id: 'peer', post_id: 'worker', project_id: 'fixture' });
  x.services.skills = { ...x.skills, get(name, view) {
    if (name === 'runtime-one') throw Error('unavailable');
    return x.skills.get(name, view);
  } };
  const { entry } = await x.discussion({ action: 'post', body: '检查', silent: true });
  for (const target of [{ seat_id: 'peer' }, { seat_ids: ['owner', 'peer'] }]) {
    const reply = { action: 'reply', seq: entry.seq, ...target };
    for (const result of [await x.discussion(reply), await x.command({ ...reply, project_id: 'fixture' }, 'mind-discussion')]) {
      assert.equal(result.ok, false);
      assert.match(result.reason, /席位 peer.*待复验.*runtime-one.*根会话.*org reindex/);
    }
  }
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_project_discussion').get().n, 1, '被拒 reply 不新增消息行');
  assert.equal(x.calls.length, 0);
  assert.equal(x.subagentCalls.starts.length, 0, '席位待复验拒绝时不派群聊子会话');
  assert.equal(x.subagentCalls.prompts.length, 0);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM b_intents').get().n, 0);
});

test('看板岗位与席位技能变更沿用当前作用域，派单首信只提示有效技能', async t => {
  const x = host(t);
  await x.org(bootstrap);
  assert.ok((await x.action({ action: 'post_skill_mount', post_id: 'planner', name: 'local-one' })).ok);
  assert.equal((await x.board()).people.seats[0].state, 'ready');
  assert.ok((await x.command({ action: 'seat_skill_unmount', seat_id: 'owner', name: 'local-one' })).ok);
  assert.ok((await x.action({ action: 'seat_skill_mount', seat_id: 'owner', name: 'runtime-one' })).ok);
  assert.equal((await x.board()).people.seats[0].state, 'ready');
  const task = await x.intent({ action: 'open', title: '计划', criteria: '依据', project_id: 'fixture' });
  assert.ok((await x.intent({ action: 'delegate', id: task.id, seat_id: 'owner' })).ok);
  const { prompt } = JSON.parse(x.calls[0].calls[0].arguments);
  assert.match(prompt, /dsh-doc.*runtime-one/);
  assert.doesNotMatch(prompt, /local-one/);
});

test('负责人归档或服务缺席皆不可借旧 ready，显式恢复席位后才能继续', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  const open = { action: 'open', project_id: 'fixture', title: '复工', criteria: '有证据' };
  x.services.skills = undefined;
  assert.match((await x.intent(open)).reason, /负责人.*技能未校验/);
  x.services.skills = x.skills;
  assert.ok((await x.org({ action: 'archive', seat_id: 'owner' })).ok);
  assert.match((await x.org(bootstrap)).reason, /归档/);
  assert.equal((await x.intent(open)).ok, false);
  assert.equal((await x.board()).now.projects[0].ownerReady, false);
  assert.ok((await x.org({ action: 'open', project_id: 'fixture', seat_id: 'owner', post_id: 'planner' })).ok);
  assert.equal((await x.intent(open)).ok, true);
});

test('skills/change：撤回时在途旧扫描失效；恢复后后台用最近根作用域复验', async t => {
  const x = host(t);
  assert.ok((await x.org(bootstrap)).ok);
  const hold = Promise.withResolvers(), started = Promise.withResolvers();
  x.services.skills = { ...x.skills, async get() { started.resolve(); return hold.promise; } };
  const old = x.org({ ...project, action: 'project_open' });
  await started.promise;
  x.services.skills = x.skills;
  x.state.items = [];
  x.events['skills/change']();
  assert.equal((await x.board()).people.seats[0].skills[0].resolved, null);
  await new Promise(resolve => setImmediate(resolve));
  hold.resolve(summary('dsh-doc'));
  assert.equal((await old).ok, false);
  assert.equal((await x.board()).people.seats[0].state, 'blocked');
  x.state.items = [summary('dsh-doc')];
  x.events['skills/change']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await x.board()).people.seats[0].state, 'ready');
  x.events['agent/disposed']({ agent: x.exec.agent });
  x.events['skills/change']();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await x.board()).people.seats[0].state, 'pending');
});

test('当前会话发布的可见目录只能收窄调用范围，不能代替现场发现', async t => {
  const x = host(t);
  const session = x.exec.agent.session;
  session.surface = { nodes: [0, 1] };
  const entries = [{ name: 'dsh-doc', description: 'fixture' }];
  session.eventAt = seq => ({ type: 'user/message', data: { source: {
    kind: 'skill-catalog', form: 'catalog', entries: seq ? [] : entries,
  } } });
  assert.equal((await x.org(bootstrap)).ok, false);
  session.surface.nodes = [0];
  assert.equal((await x.org(bootstrap)).ok, true);
  session.surface.nodes = [];
  assert.equal((await x.owner()).state, 'pending');
  assert.equal((await x.org(bootstrap)).ok, false);
  session.surface.nodes = [0];
  x.state.items = [];
  assert.equal((await x.org(bootstrap)).ok, false);
});

// Desktop 下用安装包的真实 SkillRegistry、预设层和只读文件提供者，不搜索本机用户技能目录。
if (process.versions.electron && process.env.DSH_INSTALL_DIR) {
  test('离线 SDK：全局 get 查不到预设技能；真实作用域发现、同名优先级与撤回', async t => {
    const require = createRequire(import.meta.url);
    const resolve = name => require.resolve(`@deepseek-ai/${name}`, { paths: [process.env.DSH_INSTALL_DIR] });
    const { Context } = require(resolve('cordis'));
    const { createScope, bindScopeParent } = require(resolve('dsh-scope'));
    const { SkillRegistry } = require(resolve('dsh-skill'));
    const { FileSystemSkillProvider } = require(resolve('dsh-skill-filesystem'));
    const { ToolsService, defineTool } = require(resolve('dsh-tools'));
    const { NativeToolRegistry, ToolStep } = require(resolve('dsh-tools/pipeline'));
    const { apply: installSkillTool } = require(resolve('dsh-tool-skill'));
    const ctx = new Context();
    const skills = new SkillRegistry(ctx);
    const x = host(t);
    ctx.provide('systemPrompt');
    ctx.set('systemPrompt', { tools() {} });
    ctx.provide('workingDirectory');
    ctx.set('workingDirectory', x.services.workingDirectory);
    const tools = new ToolsService(ctx);
    tools.setRoot(new NativeToolRegistry());
    let wakes = 0;
    tools.register(defineTool({
      name: 'subagent', description: 'offline fixture',
      parameters: { description: { type: 'string', required: true }, prompt: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        kind: { type: 'string', required: true }, name: { type: 'string', required: true },
      } }, render: () => [{ type: 'text', text: 'fixture' }] },
      async execute() { wakes++; return { kind: 'activation', name: 'child' }; },
    }));
    installSkillTool(ctx);
    x.services.tools = ctx.get('tools');
    x.exec.toolStep = ToolStep.capture(x.services.tools, x.exec.agent);
    const preset = {};
    const scoped = createScope(ctx, preset);
    bindScopeParent(x.exec.agent, preset);
    t.after(() => scoped.dispose());
    const bundledSkillDir = join(dirname(resolve('dsh-agent-preset/package.json')), 'skills');
    scoped.ctx.get('skills').registerProvider(control => new FileSystemSkillProvider(scoped.ctx, control,
      { includeDefaultRoots: false, watch: false, bundledSkillDir }));
    const custom = join(x.dir, 'custom');
    mkdirSync(custom);
    writeFileSync(join(custom, 'local-one.md'), '---\nname: local-one\ndescription: local fixture\n---\nlocal fixture');
    skills.registerProvider(control => new FileSystemSkillProvider(ctx, control,
      { includeDefaultRoots: false, watch: false, customSkillDirs: [custom] }));
    skills.register({ ...summary('runtime-one', 'runtime'), content: 'runtime fixture' });
    const options = { scope: x.exec.agent, cwd: x.dir };
    assert.equal(await skills.get('dsh-doc'), undefined);
    assert.equal((await skills.get('dsh-doc', options)).source, 'bundled');
    const loaded = await x.services.tools.execute({ ...x.exec,
      calls: [{ type: 'tool-call', id: 'load', name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) }] });
    assert.equal(loaded.results[0].result.value?.name, 'dsh-doc', loaded.results[0].result.error?.message);
    x.services.skills = skills;
    assert.equal((await x.org({ ...bootstrap, skills: ['dsh-doc', 'runtime-one', 'local-one'] })).ok, true);
    assert.equal((await x.scan()).resolved, 3);
    const other = { ...x.exec, agent: { id: 'other', session: { ...x.exec.agent.session, id: 'other' } } };
    other.toolStep = ToolStep.capture(x.services.tools, other.agent);
    assert.equal((await x.owner(other)).state, 'blocked');
    assert.match(x.catalog(), /✅ 就绪/);
    assert.equal((await x.owner()).ready, true);
    assert.match(x.catalog(other), /缺少技能 `dsh-doc`/);
    const child = { ...x.exec, agent: { id: 'child', session: { ...x.exec.agent.session, id: 'child', header: { origin: 'subagent' } } } };
    bindScopeParent(child.agent, preset);
    child.toolStep = ToolStep.capture(x.services.tools, child.agent);
    assert.equal((await x.owner(child)).ready, true);
    await x.org({ ...bootstrap, action: 'post_create', post_id: 'worker', name: '成员', skills: ['runtime-one'] });
    await x.org({ action: 'open', seat_id: 'peer', post_id: 'worker', project_id: 'fixture' });
    const task = await x.intent({ action: 'open', title: '策略', criteria: '观察调用', project_id: 'fixture' });
    const dispatch = { action: 'delegate', seat_id: 'peer', id: task.id };
    const deny = call => call.name === 'skill' && call.arguments.name === 'dsh-doc' ? 'private fixture' : undefined;
    const remove = tools.guard(deny);
    const blocked = await x.services.tools.execute({ ...x.exec,
      calls: [{ type: 'tool-call', id: 'negative', name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) }] });
    assert.equal(blocked.results[0].result.isError, true);
    assert.doesNotMatch(x.catalog(), /fixture\/owner\s+✅ 就绪/);
    for (const scope of [x.exec, child]) assert.equal((await x.owner(scope)).state, 'blocked');
    assert.match((await x.intent(dispatch)).reason, /负责人.*dsh-doc/);
    assert.equal(wakes, 0);
    remove();
    const unguardPreset = scoped.ctx.get('tools').guard(deny);
    for (const scope of [x.exec, child]) assert.equal((await x.owner(scope)).state, 'blocked');
    unguardPreset();
    const local = createScope(ctx, child.agent);
    const lift = local.ctx.get('tools').guard(deny);
    assert.equal((await x.owner(child)).state, 'blocked');
    assert.equal((await x.owner()).ready, true);
    assert.match(x.catalog(child), /dsh-doc/);
    lift();
    assert.equal((await x.owner(child)).ready, true);
    await local.dispose();
    assert.equal((await x.intent(dispatch)).ok, true);
    assert.equal(wakes, 1);
    // 更近层同名不可调用时不能偷偷退回有效的下层定义。
    const near = createScope(ctx, x.exec.agent);
    near.ctx.get('skills').register({ ...summary('dsh-doc', 'runtime'), content: 'fixture',
      invocation: { modelInvocable: false, userInvocable: true } });
    assert.equal((await x.owner()).state, 'blocked');
    await near.dispose();
    assert.equal((await x.owner()).state, 'ready');
    await scoped.dispose();
    assert.equal((await x.owner()).state, 'blocked');
  });
}
