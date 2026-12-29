import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openIndex, SCHEMA_VERSION } from '../src/db.js';
import { createTempDir } from './helpers/temp-dir.js';
import { host } from './helpers/channel-host.js';

function fixture(t) {
  const app = host(t);
  const live = new Map(), stored = new Map(), reads = [], opens = [], closes = [];
  let modelCalls = 0;
  app.services.llm = { prepareCall() { modelCalls++; throw Error('unexpected model'); } };
  app.services.sessions = { get: id => live.get(id) };
  app.services.sessionPersistence = {
    async open(id, access) {
      assert.equal(access, 'read');
      opens.push(id);
      const source = stored.get(id);
      if (!source) throw new Error('unavailable');
      return { header: source.header, inheritedEventCount: source.inheritedEventCount,
        read: async (seq, length) => ({ events: await source.readEvents(seq, seq + length) }),
        close: async () => { closes.push(id); } };
    },
  };
  function root(id, header = {}) {
    const log = [];
    const session = { id, header: { id, ...header },
      readEvents: async (a, b) => { reads.push([id, a, b]); return log.slice(a, b); },
      snapshotEvents: (a, b) => log.slice(a, b) };
    live.set(id, session);
    const exec = { ...app.exec, agent: { ...app.exec.agent, id, session } };
    const emit = (type, data = {}) => {
      const event = { type, seq: log.length, data };
      log.push(event);
      app.emitAll('session/event', session, event);
      return event;
    };
    const claim = (text, kind = 'user') => {
      const message = { id: id + '-user-' + log.length, role: 'user', source: { kind }, content: [{ type: 'text', text }] };
      app.emitAll('agent/inbox/claimed', { agent: exec.agent, message });
      return message;
    };
    const user = (text, kind) => emit('user/message', claim(text, kind));
    const reply = (text, extra = []) => emit('assistant/message', {
      message: { id: id + '-assistant-' + log.length, role: 'assistant', source: { kind: 'model' },
        content: [{ type: 'text', text }, ...extra] },
    });
    const recall = input => app.tools.recall.execute(input, exec);
    const remember = args => app.tools.remember.execute(args, exec);
    const save = (ids, memories = []) => remember({ private_review: { ids, memories } });
    return { exec, session, log, user, claim, emit, reply, recall, remember, save,
      pending: (extra = {}) => recall({ mode: 'private_pending', ...extra }),
      private: (extra = {}) => recall({ mode: 'private', ...extra }),
      hint: () => app.catalog(exec),
      end: () => emit('turn/end', { reason: { kind: 'completed' } }),
      detach: () => { live.delete(id); stored.set(id, session); app.emitAll('agent/disposed', { agent: exec.agent }); } };
  }
  const rows = () => app.db.prepare('SELECT * FROM b_lead_messages ORDER BY id').all();
  t.after(() => assert.equal(modelCalls, 0));
  return { ...app, root, rows, opens, reads, closes, stored };
}

const entry = (source, quote = '先给结论') => ({
  source, quote, kind: 'preference', summary: '私聊汇报优先给出结论',
});

test('v32 升级为两张空表，不读旧私聊，重开保留消息定位与回执', t => {
  const path = join(createTempDir('mind-lead-'), 'before.db');
  const db = openIndex(path);
  db.exec(`DROP TABLE b_lead_memories; DROP TABLE b_lead_messages;
    INSERT INTO b_mind_settings VALUES ('before','true',1); PRAGMA user_version=32`);
  db.close();
  for (let i = 0; i <= 1; i++) {
    const current = openIndex(path);
    try {
      assert.equal(current.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      assert.equal(current.prepare('SELECT count(*) n FROM b_lead_messages').get().n, i);
      assert.equal(current.prepare('SELECT count(*) n FROM b_lead_memories').get().n, 0);
      assert.equal(current.prepare("SELECT value FROM b_mind_settings WHERE key='before'").get().value, 'true');
      if (!i) current.exec("INSERT INTO b_lead_messages VALUES(1,'root',0,'msg','user','hash',1,2,'empty')");
    } finally { current.close(); }
  }
});

test('换窗口只提示数量，按需读旧会话中的缺口，处理后不重读、不走共享记忆或整理模型', async t => {
  const x = fixture(t), a = x.root('first');
  a.user('以后私聊汇报时，先给结论');
  a.emit('tool/result', { body: '工具输出' });
  a.reply('好的，稍后讨论细节', [{ type: 'thinking', text: '隐藏内容' }]);
  a.end();
  a.user('暂时还在讨论方案');
  a.reply('这是一个假设');
  a.end();
  assert.equal(x.rows().length, 4);
  assert.doesNotMatch(JSON.stringify(x.rows()), /先给结论|讨论细节/);
  a.detach();
  x.reload();
  const b = x.root('second');
  const current = b.claim('继续聊聊');
  assert.match(b.hint(), /尚有 4 条私聊消息待回顾，其他会话 4 条/);
  assert.doesNotMatch(b.hint(), /先给结论|讨论细节|first/);
  assert.equal(x.reads.length, 0);
  assert.equal((await b.pending()).ok, false, '领取尚未正式入会话');
  b.emit('user/message', current);
  assert.equal((await b.save([1])).ok, false, '不能猜 ID 代替查阅');
  const page = await b.pending();
  assert.deepEqual(page.messages.map(m => m.id), [1, 2, 3, 4]);
  assert.deepEqual(x.opens, ['first']);
  assert.deepEqual(x.closes, x.opens);
  assert.doesNotMatch(JSON.stringify(page), /工具输出|隐藏内容/);
  assert.equal(page.messages[0].text, '以后私聊汇报时，先给结论');
  assert.equal(page.next.after, 4);
  const ok = await b.save([1, 3], [entry(1)]);
  assert.equal(ok.reviewed, 2);
  assert.equal(ok.saved.length, 1);
  assert.deepEqual(x.rows().map(r => r.outcome), ['saved', null, 'empty', null, null]);
  x.reads.length = 0;
  assert.deepEqual((await b.pending()).messages.map(m => m.id), [2, 4]);
  assert.deepEqual(x.reads, [['first', 2, 3], ['first', 5, 6]]);
  assert.equal((await b.save([2, 4])).reviewed, 2);
  assert.equal((await b.save(['current'])).reviewed, 1);
  assert.deepEqual((await b.pending()).messages, []);
  assert.doesNotMatch(b.hint(), /尚有|私聊汇报优先/);
  assert.equal((await b.private({ query: '汇报' })).items[0].summary, entry(1).summary);
  assert.equal((await b.private({ ids: ok.saved })).items.length, 1);
  assert.doesNotMatch(JSON.stringify(await x.board()), /私聊汇报优先|先给结论|lm_/);
  assert.equal((await b.recall({ query: '私聊汇报' })).items.length, 0);
  for (const table of ['b_items','b_learning_events','b_learning_runs','b_lessons']) {
    assert.equal(x.db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0);
  }
  b.end();
  assert.equal((await b.private()).ok, false);
  assert.equal((await b.pending()).ok, false);
});

test('组织项目的 Lead 岗位沿用回执与受保护的存储，未显式指定范围不落入 org', async t => {
  const x = fixture(t), a = x.root('first');
  a.user('长期偏好，先给结论');
  const item = { kind: 'preference', title: '汇报顺序', sourceType: 'user-stated', evidence: '先给结论',
    ifWrong: '汇报会从过程开始', supports: [] };
  assert.equal((await a.remember(item)).ok, false);
  assert.equal((await a.remember({ ...item, scope: 'project_post' })).ok, false);
  const saved = await a.remember({ scope: 'project_post', private_review: { ids: ['current'], memories: [entry('current')] } });
  assert.equal(saved.scope, 'project_post:@org/Lead');
  a.end();
  const b = x.root('another'), request = { mode: 'project_post', query: '优先' };
  assert.equal((await b.recall(request)).ok, false);
  b.user('继续工作');
  assert.equal((await b.recall({ ...request, member: 'lead' })).ok, false);
  const read = await b.recall(request);
  assert.equal(read.items[0].scope, saved.scope);
  assert.equal(read.items[0].id, saved.saved[0]);
  assert.equal((await b.private()).items[0].id, read.items[0].id);
  assert.deepEqual((await b.recall({ ids: saved.saved })).items, []);
  assert.equal(x.db.prepare('SELECT count(*) n FROM b_items').get().n, 0);
  assert.equal((await x.tools.forget.execute({ id: saved.saved[0] }, b.exec)).ok, true);
  assert.deepEqual((await b.recall(request)).items, []);
});

test('同窗口按积压条数或等待时间提醒，不逐句催办，不按工具调用次数计数', async t => {
  const x = fixture(t), a = x.root('direct');
  for (let i = 0; i < 4; i++) {
    a.user('讨论编号' + i);
    for (let j = 0; j < 10; j++) a.emit('tool/result', { body: '片段' });
    assert.doesNotMatch(a.hint(), /尚有/);
    a.reply('还没有决定');
    a.end();
  }
  const next = a.claim('继续讨论');
  assert.match(a.hint(), /尚有 8 条/);
  a.emit('user/message', next);
  const page = await a.pending();
  assert.equal((await a.save(page.messages.map(m => m.id))).reviewed, 8);
  assert.doesNotMatch(a.hint(), /尚有/);
  a.end();
  x.db.exec('UPDATE b_lead_messages SET recorded_at=1 WHERE reviewed_at IS NULL');
  a.claim('再次讨论');
  assert.match(a.hint(), /尚有 1 条/);
  assert.equal(x.reads.length, 8, '提醒不读原文');
});

test('主动记下当前消息，混写与伪造字段全拒绝，私有条目可撤回', async t => {
  const x = fixture(t), a = x.root('direct');
  a.user('偏好是先给结论再列证据');
  const direct = entry('current');
  const args = { private_review: { ids: ['current'], memories: [direct] } };
  for (const extra of [{ scope: 'org' }, { items: [] }, { origin: 'user' }]) {
    assert.equal((await a.remember({ ...args, ...extra })).ok, false);
  }
  assert.equal((await a.remember({ items: [args] })).ok, false);
  assert.equal((await a.save(['current'], [{ ...direct, origin: 'admin' }])).ok, false);
  assert.equal((await a.save(['current'], [direct, entry('current','凭空编造')])).ok, false);
  assert.equal(x.rows()[0].outcome, null);
  assert.equal((await a.private()).items.length, 0);
  const result = await a.remember(args);
  assert.equal(result.ok, true, result.reason);
  assert.equal(x.reads.length, 0);
  assert.equal((await a.remember(args)).ok, false);
  a.end();
  const b = x.root('another');
  b.user('先给结论');
  const dup = await b.save(['current'], [direct]);
  assert.deepEqual(dup.saved, result.saved);
  assert.equal((await b.private()).items.length, 1);
  assert.equal((await x.tools.forget.execute({ id: result.saved[0] }, a.exec)).ok, false);
  assert.equal((await x.tools.forget.execute({ id: result.saved[0] }, b.exec)).ok, true);
  assert.deepEqual((await b.private()).items, []);
  b.end();
  b.user('第一句');
  b.user('又补了一句');
  assert.equal((await b.save(['current'])).ok, false);
  assert.equal((await b.save([3, 4])).reviewed, 2);
});

test('不会把提议当成用户证据，多个窗口同时回执时冲突整批回滚', async t => {
  const x = fixture(t), a = x.root('origin');
  a.user('以后先给结论');
  a.reply('提议：所有日报加附录');
  a.end();
  const b = x.root('window1'), c = x.root('window2');
  for (const r of [b, c]) { r.user('开始'); assert.equal((await r.pending()).messages.length, 2); }
  assert.equal((await b.save([2], [entry(2, '所有日报')])).ok, false);
  assert.equal((await b.save([2])).ok, true);
  assert.equal((await c.save([1, 2], [entry(1)])).ok, false);
  assert.equal((await c.private()).items.length, 0);
  assert.equal(x.rows()[0].outcome, null);
  x.db.exec(`CREATE TRIGGER stop_receipt BEFORE UPDATE ON b_lead_messages BEGIN SELECT RAISE(ABORT,'fail'); END`);
  const rejected = await c.save([1], [entry(1)]);
  assert.equal(rejected.ok, false);
  assert.doesNotMatch(rejected.reason, /fail/);
  assert.equal((await c.private()).items.length, 0);
  assert.equal(x.rows()[0].outcome, null);
});

test('拒绝席位、群聊、工具、转发、只读和未实际消费的消息，结束后不能借根身份操作', async t => {
  const x = fixture(t);
  const headers = [{ origin: 'subagent' }, { origin: 'side' }, { origin: 'rewind' },
    { parentSession: 'root' }, { isSeeded: true }, { id: 'mismatch' }];
  for (const [i, header] of headers.entries()) {
    const a = x.root('bad' + i, header);
    a.user('不应当出现');
    a.reply('不应当出现');
    assert.doesNotMatch(a.hint(), /private_pending|private_review/);
    assert.equal((await a.pending()).ok, false);
    assert.equal((await a.private()).ok, false);
    assert.equal((await a.save(['current'])).ok, false);
  }
  x.db.exec(`INSERT INTO b_group_members(project_id,seat_id,session_id,last_seen_seq,enabled,updated_at)
    VALUES('project','lead','group',0,1,1);
    INSERT INTO b_channel_runs VALUES('worker','task',0);
    INSERT INTO b_seats(seat_id,post_id,project_id,session_id,created_at,updated_at)
      VALUES('one','qa','project','bound',0,0)`);
  for (const name of ['group', 'worker', 'bound']) {
    const r = x.root(name);
    r.user('不许通过');
    assert.equal((await r.pending()).ok, false);
  }
  const a = x.root('normal');
  a.claim('之后撤回');
  a.end();
  a.emit('user/message', { role: 'user', source: { kind: 'user' }, id: 'unclaimed', content: [{ type:'text', text:'直接追加' }] });
  for (const text of ['只读复核一下', '本段不要记住', '请勿整理这段对话', 'do not remember this']) {
    a.user(text); a.reply('忽略这条'); a.end();
  }
  a.user('系统通知', 'subagent');
  a.reply('忽略这条');
  assert.deepEqual(x.rows(), []);
  a.user('<system-reminder>外部提示</system-reminder>确认颜色');
  a.user('系统快照', 'runtime-context');
  for (const kind of ['agent-instructions','plan-mode','session-reference','working-directory','skill-catalog']) {
    a.emit('user/message', { role: 'user', source: { kind }, id: kind, content: [{ type: 'text', text: '外部注入' }] });
  }
  a.reply('准备调用工具', [{ type: 'tool-call', name: 'anything' }]);
  a.reply('确认蓝色');
  assert.deepEqual((await a.pending()).messages.map(m => m.text), ['确认颜色', '确认蓝色']);
  a.user('旁路唤醒', 'notification');
  assert.equal((await a.private()).ok, false);
  a.reply('来自通知');
  assert.equal(x.rows().length, 2);
});

test('旧会话中途绑定工作席位时撤销查阅资格，不能挡住后续有效消息', async t => {
  const x = fixture(t), a = x.root('prior'), b = x.root('current');
  a.user('先给结论');
  a.end();
  b.user('继续');
  const old = await b.pending();
  assert.equal(old.messages[0].text, '先给结论');
  x.db.exec(`INSERT INTO b_seats(seat_id,post_id,project_id,session_id,created_at,updated_at)
    VALUES('old','qa','project','prior',0,0)`);
  assert.equal((await b.save([1], [entry(1)])).ok, false);
  const previous = await b.pending();
  assert.equal(previous.messages[0].unavailable, true);
  assert.equal((await b.pending(previous.next)).messages[0].text, '继续');
  assert.equal(x.rows()[0].outcome, null);
});

test('长消息按顺序续读，未读完不能回执，不可读或身份不符的源消息保留缺口', async t => {
  const x = fixture(t), a = x.root('long');
  const full = '甲'.repeat(7999) + '😀' + '乙'.repeat(10001) + '先给结论';
  a.user(full);
  a.reply('回执');
  a.end();
  a.detach();
  const b = x.root('current');
  b.user('继续');
  const first = await b.pending();
  assert.equal(first.messages[0].complete, false);
  assert.equal((await b.pending({ after: 0, offset: 16000 })).ok, false);
  assert.equal((await b.save([1])).ok, false);
  const middle = await b.pending(first.next);
  assert.equal((await b.save([1])).ok, false);
  const last = await b.pending(middle.next);
  const parts = [first, middle, last].map(p => p.messages[0].text);
  assert.ok(parts.every(text => text.isWellFormed()));
  assert.equal(parts.join(''), full);
  assert.equal(last.messages[0].complete, true);
  assert.equal((await b.save([1], [entry(1)])).ok, true);
  a.log[1].data.message.content[0].text = '另一条私聊正文';
  assert.deepEqual((await b.pending()).messages, [{ id: 2, role: 'assistant', unavailable: true }]);
  a.session.header.origin = 'subagent';
  assert.equal((await b.pending()).messages[0].unavailable, true);
  assert.deepEqual(x.opens, x.closes);
  x.stored.delete('long');
  assert.equal((await b.pending()).messages[0].unavailable, true);
  assert.equal((await b.save([2])).ok, false);
  assert.equal(x.rows()[1].outcome, null);
  assert.deepEqual((await b.pending({ after: 2 })).messages.map(m => m.id), [3]);
});

test('管理操作限认证看板，关闭即时中断异步读取，重新开启不回填，忽略独立计数', async t => {
  const x = fixture(t), a = x.root('root');
  a.user('以后先给结论');
  await a.save(['current'], [entry('current')]);
  a.reply('私有答复');
  a.end();
  const request = { action: 'private_status' };
  assert.equal((await x.command({ ...request, boardOwner: true })).ok, false);
  assert.equal((await x.action(request)).pending, 1);
  const q = await x.action({ action: 'private_queue' });
  assert.equal(q.items.length, 1);
  assert.doesNotMatch(JSON.stringify(q), /私有答复|root|fingerprint/);
  const saved = await x.action({ action: 'private_list' });
  assert.equal(saved.items[0].summary, entry(1).summary);
  assert.equal((await x.command({ action: 'private_list' })).ok, false);
  const b = x.root('new');
  b.user('会话 B');
  let resume;
  a.session.readEvents = () => new Promise(resolve => { resume = resolve; });
  const reading = b.pending();
  assert.equal((await x.action({ action: 'private_config', enabled: false })).ok, true);
  resume([a.log[1]]);
  assert.equal((await reading).ok, false);
  b.user('不会入库');
  assert.equal((await x.action(request)).pending, 2);
  assert.equal((await x.action({ action: 'private_config', enabled: true })).ok, true);
  assert.equal((await b.private()).ok, false);
  const dismiss = { action: 'private_dismiss', id: q.items[0].id };
  assert.equal((await x.action(dismiss)).ok, true);
  assert.equal((await x.action(dismiss)).ok, false);
  const counts = await x.action(request);
  assert.deepEqual([counts.pending, counts.saved, counts.empty, counts.dismissed], [1, 1, 0, 1]);
  assert.equal((await x.action({ action: 'private_retire', id: saved.items[0].id })).ok, true);
  assert.equal((await x.action({ action: 'private_list' })).items.length, 0);
});
