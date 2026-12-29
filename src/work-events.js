/**
 * 岗位回顾只接受可归属到具体工单的事件。工单、验收及群反馈均引用原行；
 * 不采集根会话、工具参数/输出、思考过程或普通群聊正文。
 */
import { createHash } from 'node:crypto';
import { workSessionId } from './host/learning.js';
import { flagSource } from './learning-policy.js';

const blocked = /(?:请勿|不要|不许|不得|禁止|别)(?:记录|保存|归档|提炼|记住|记忆|记下|存档|沉淀|记到|记入|学这)|不留痕|(?:do not|don't) (?:save|record|store|remember|learn)/i;
// 只把开头独立、直接的故障陈述作为暂停提醒。历史叙述、问句和其他反馈仍保留给本轮回顾。
// 此信号既不算独立反例，也不能改写正式记忆。入队与稍后生成候选必须用同一判据。
const directFault = /^(?:这次|本次|现在)?(?:依然|仍然|还是|又)?(?:发错(?:人|群|地方|对象|会话)?|投错|收件人(?:错|不对)|重复发送|泄露|测试失败|复验失败|验收不通过|没(?:有)?修好|结果不对|不符合要求|不能复现|无法复现|明确反例)了?(?:$|[。！!，,、\n])/u;
const feedbackWarning = '回执开头疑似报告故障，待核实';
function reportsFault(body) {
  const text = String(body ?? '').trim();
  return directFault.test(text) && !/[?？]/u.test(text);
}
const personal = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|(?:^|\W)(?:\+?\d[ ()-]*){9,}(?!\d)|(?:^|\D)(?:\d{1,3}\.){3}\d{1,3}(?:\D|$)|(?:^|[^\w])(?:~|\.\.?)?[\\/][\w.-]+[\\/]|(?:账号|帐号|验证码|访问令牌|身份证|银行卡|手机号|家庭住址|机密|仅限内部|保密|私钥|授权码|access[_ -]?key|client[_ -]?secret|authorization\s*[:=])/i;
const sensitive = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:[A-Z]:[\\/]|\\\\|\/(?:home|Users|root|var|private|tmp|mnt)\/)|\b(?:https?:\/\/|www\.)|\b(?:sk-|ghp_|AKIA|eyJ)[a-zA-Z0-9_./+-]{8,}|(?:bearer\s+|password|api[_ -]?key|token|cookie|密钥|口令|密码|凭据|私聊|私信|-----BEGIN )|[\w.+-]+@[\w.-]+\.[a-z]{2,}|[\da-zA-Z_+/=-]{32,}/i;

// 不将可疑材料的一部分截出来再送。先判整段，再截长。
export function safeExcerpt(value, limit = 480) {
  if (typeof value !== 'string') return '';
  const normalized = value.normalize('NFKC');
  if (sensitive.test(normalized) || personal.test(normalized) || blocked.test(normalized)) return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, limit);
}

// 宿主或供应商可能把整段响应放在 code/status 里。群消息和工单只记录短错误码与 HTTP 状态。
export function workErrorParts(code, status) {
  const tag = Number.isSafeInteger(code) ? String(code) : typeof code === 'string' ? code : '';
  const http = Number.isSafeInteger(status) ? String(status) : typeof status === 'string' ? status : '';
  const parts = [];
  if (/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,30}$/.test(tag) && safeExcerpt(tag)) parts.push('code=' + tag);
  if (/^[1-5][0-9]{2}$/.test(http)) parts.push('HTTP ' + http);
  return parts;
}

export function learningTask(db, id) {
  return db.prepare(`SELECT i.id AS intent_id,i.title,i.criteria,i.project_id,i.seat_id,
    s.post_id,i.state,i.child_session_id,s.session_id,s.state AS seat_state
    FROM b_intents i JOIN b_seats s ON s.seat_id=i.seat_id AND s.project_id=i.project_id
    WHERE i.id=?`).get(id);
}

function enabled(task) {
  return task?.project_id && task.post_id && !blocked.test(task.title + ' ' + task.criteria);
}

function eventKey(task, attempt, kind, identity) {
  const key = [task.intent_id, attempt, kind, identity];
  // 同轮中断后可以换执行会话。交卷、验收、群反馈仍按工单和轮次去重。
  if (task.execution_key && ['checkpoint','review_due','tool_error','tool_ok','interrupted'].includes(kind)) {
    key.push(task.execution_key);
  }
  return JSON.stringify(key);
}

function enqueue(db, task, attempt, kind, detail, identity, now) {
  const key = eventKey(task, attempt, kind, identity);
  return db.prepare(`INSERT INTO b_learning_events
    (dedup_key,project_id,post_id,seat_id,intent_id,attempt,kind,detail,created_at,eligible_at,execution_key)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedup_key) DO NOTHING`)
    .run(key, task.project_id, task.post_id, task.seat_id, task.intent_id, attempt,
      kind, detail, now, now, task.execution_key ?? null).changes === 1;
}

export function noteSubmission(db, id, attempt, now, result, worker) {
  const task = worker ?? learningTask(db, id);
  if (enabled(task) && !blocked.test(result)) enqueue(db, task, attempt, 'submit', '', '', now);
}

// 交卷时冻结的归属。即使席位之后归档或转岗，也不能把旧工单记到新岗位上。
export function submission(db, id, attempt) {
  return db.prepare(`SELECT * FROM b_learning_events WHERE intent_id=? AND attempt=? AND kind='submit'`)
    .get(id, attempt);
}

export function noteVerdict(db, id, attempt, verdict, now) {
  const source = submission(db, id, attempt);
  if (source) enqueue(db, source, attempt, verdict, '', '', now);
  if (verdict === 'rejected') flagSource(db, id, attempt, '来源交付被退回', now);
}

export function noteReceiptReply(db, { projectId, inReplyToSeq, body, now }, seq) {
  if (!inReplyToSeq || !safeExcerpt(body)) return;
  const ref = db.prepare(`SELECT intent_id,attempt FROM b_project_discussion
    WHERE project_id=? AND seq=? AND kind='receipt'`).get(projectId, inReplyToSeq);
  if (!ref) return;
  const source = submission(db, ref.intent_id, ref.attempt);
  if (source?.project_id !== projectId) return;
  enqueue(db, source, ref.attempt, 'feedback', String(seq), seq, now);
  if (reportsFault(body)) flagSource(db, ref.intent_id, ref.attempt, feedbackWarning, now);
}

// 在提交候选时再次检查整轮结论，避免旧进展和迟到的交付摘要重新放出已被质疑的做法。
export function sourceConcern(db, event) {
  const { intent_id, attempt } = event;
  const row = db.prepare('SELECT verdict FROM b_attempts WHERE intent_id=? AND attempt=?').get(intent_id, attempt);
  if (row?.verdict === 'rejected') return '来源交付被退回';
  const replies = db.prepare(`SELECT d.body FROM b_learning_events e JOIN b_project_discussion d
    ON d.project_id=e.project_id AND d.seq=CAST(e.detail AS INTEGER)
    WHERE e.intent_id=? AND e.attempt=? AND e.kind='feedback' AND d.kind='message' AND d.seat_id IS NULL`)
    .all(intent_id, attempt);
  return replies.some(r => reportsFault(r.body)) ? feedbackWarning : null;
}

function currentAttempt(db, id) {
  return db.prepare('SELECT COALESCE(MAX(attempt),0)+1 AS n FROM b_attempts WHERE intent_id=?').get(id).n;
}

export function workerTask(db, sessionId, id = null) {
  if (!sessionId) return null;
  const rows = db.prepare(`SELECT i.id AS intent_id,i.title,i.criteria,i.project_id,i.seat_id,s.post_id,i.submit_token
    FROM b_intents i JOIN b_seats s ON s.seat_id=i.seat_id AND s.project_id=i.project_id
    WHERE i.state='delegated' AND s.state='active' AND i.child_session_id=? AND s.session_id=?
      AND (? IS NULL OR i.id=?) LIMIT 2`).all(sessionId, sessionId, id, id);
  if (rows.length !== 1 || !enabled(rows[0])) return null;
  const { submit_token, ...task } = rows[0];
  task.execution_key = createHash('sha256').update(JSON.stringify([sessionId, submit_token])).digest('hex');
  return task;
}

// 不保存失败交卷的正文或参数。只在整笔交付（包括总单的验收）已回滚后记一次提醒。
export function noteReviewDue(db, sessionId, id, prompted = false, now = Date.now()) {
  const task = workerTask(db, sessionId, id);
  if (!task) return null;
  const attempt = currentAttempt(db, task.intent_id);
  enqueue(db, task, attempt, 'review_due', '', '', now);
  return db.prepare(`UPDATE b_learning_events SET review_prompts=COALESCE(review_prompts,0)+?
    WHERE dedup_key=? AND reviewed_at IS NULL RETURNING review_prompts`)
    .get(+prompted, eventKey(task, attempt, 'review_due', ''))?.review_prompts;
}

// 同轮的不同执行、旧库无法归属的行和后来反馈都不替它签收。正在整理的批次会因行数不符整体撤销。
export function coverExecution(db, source, basis, now) {
  const key = [source.intent_id, source.attempt, source.project_id, source.post_id, source.seat_id, source.execution_key];
  const rows = db.prepare(`UPDATE b_learning_events SET reviewed_at=?,outcome='member_covered',run_id=NULL
    WHERE intent_id=? AND attempt=? AND project_id=? AND post_id=? AND seat_id=? AND execution_key=?
      AND kind IN ('checkpoint','tool_ok','tool_error','interrupted','review_due') AND reviewed_at IS NULL
    RETURNING kind,review_prompts`).all(now, ...key);
  const prompts = rows.find(r => r.kind === 'review_due')?.review_prompts ?? 0;
  db.prepare('UPDATE b_learning_events SET review_prompts=?,review_basis=? WHERE id=?').run(prompts, basis, source.id);
  return { prompts, covered: rows.length };
}

// 长任务不用等交卷。相同进度重复报告只记一次，禁止从普通窗口代报。
export function checkpoint(db, sessionId, id, note, now = Date.now()) {
  const task = workerTask(db, sessionId, id);
  if (!task || !id) return { ok: false, reason: '仅限绑定本单的执行会话记录工作进展' };
  const text = safeExcerpt(note, 700);
  if (!text) return { ok: false, reason: '只记录可复用的工作现象、做法和验证方式，请去掉敏感内容' };
  const key = createHash('sha256').update(text).digest('hex');
  const created = enqueue(db, task, currentAttempt(db, id), 'checkpoint', text, key, now);
  return { ok: true, created };
}

function toolCategory(block) {
  if (['bash','shell','powershell','exec_command','run_command'].includes(block.name)) {
    let args;
    try { args = JSON.parse(block.arguments); } catch { return 'command'; }
    return /(?:\b(?:test|check|lint|typecheck|pytest|jest|vitest|build|cargo test)\b|测试|验证)/i
      .test(args?.command ?? args?.cmd ?? '') ? 'test' : 'command';
  }
  if (['edit','write','apply_patch','edit_file','write_file'].includes(block.name)) return 'edit';
  return null;
}

// 仅持有工具类型，事件落库以宿主 seq 去重。工具调用成功不等于产品验收成功。
export function createWorkObserver(db) {
  const tools = new Map();
  return {
    forget: id => tools.delete(id),
    note(session, event, now = Date.now()) {
      const sid = workSessionId(session);
      const { type, seq, data } = event ?? {};
      if (!sid || !Number.isSafeInteger(seq)) return;
      if (type === 'turn/end') tools.delete(sid);
      if (!['assistant/message','tool/result','turn/end'].includes(type)) return;
      const task = workerTask(db, sid);
      if (!task) return;
      if (type === 'assistant/message') {
        const calls = new Map();
        for (const b of data?.message?.content ?? []) {
          if (b.type !== 'tool-call' || !b.id) continue;
          const category = toolCategory(b);
          if (category) calls.set(b.id, category);
        }
        if (calls.size) tools.set(sid, calls);
        else tools.delete(sid);
        return;
      }
      const occurrence = createHash('sha256').update(JSON.stringify([sid, seq])).digest('hex');
      const attempt = currentAttempt(db, task.intent_id);
      if (type === 'turn/end') {
        // 正常交卷已离开 delegated。仍在 delegated 才有缺口，不重开会话或推断「无新增」。
        noteReviewDue(db, sid, task.intent_id, false, now);
        if (data?.reason?.kind === 'error') enqueue(db, task, attempt, 'interrupted', '', occurrence, now);
        return;
      }
      const message = data?.message;
      const id = message?.source?.callId ?? message?.toolCallId;
      const category = tools.get(sid)?.get(id);
      if (!category) return;
      tools.get(sid).delete(id);
      const failed = message.isError === true || data.error != null;
      // 普通读写不产生一串无意义的回顾；测试和工具失败保留可核对的事件顺序。
      if (failed || category === 'test') {
        enqueue(db, task, attempt, failed ? 'tool_error' : 'tool_ok', category, occurrence, now);
      }
    },
  };
}

export function workMaterial(db, event) {
  const { id, kind, intent_id, attempt, project_id, detail } = event;
  const task = db.prepare('SELECT title,criteria FROM b_intents WHERE id=? AND project_id=?').get(intent_id, project_id);
  if (!task || blocked.test(task.title + ' ' + task.criteria)) return null;
  const context = { id, kind, attempt, task: safeExcerpt(task.title, 140) };
  if (kind === 'checkpoint' || kind === 'tool_ok' || kind === 'tool_error') {
    return { ...context, note: safeExcerpt(detail, 700) };
  }
  const row = db.prepare('SELECT result,note FROM b_attempts WHERE intent_id=? AND attempt=?').get(intent_id, attempt);
  const feedback = kind === 'feedback' ? db.prepare(
    "SELECT body FROM b_project_discussion WHERE project_id=? AND seq=? AND kind='message' AND seat_id IS NULL"
  ).get(project_id, Number(detail))?.body : undefined;
  return { ...context, result: safeExcerpt(row?.result, 720),
    verdictNote: kind === 'done' || kind === 'rejected' ? safeExcerpt(row?.note, 340) : '',
    feedback: safeExcerpt(feedback, 320) };
}
