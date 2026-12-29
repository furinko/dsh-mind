/**
 * 会话摘要提取（只读本机 DSH session store）：给"待归档候选"补上可编辑的标题/正文草稿。
 *
 * session store 的文件是 `<DSH_HOME>/sessions/<cwd slug>/<session id>/session.v*.jsonl[.zstd]`。
 * zstd 文件可能由多个独立 frame 首尾相接；Node 的 zstdDecompressSync 只吃第一个 frame，
 * 所以这里先按 zstd 帧格式切出每帧再逐帧解压，避免只拿到 session 头一行。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { zstdDecompressSync } from 'node:zlib';

/** 切分首尾相接的 zstd frames；遇到非法 magic 即停止，绝不无限循环。 */
export function splitZstdFrames(buf) {
  const frames = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    if (buf.readUInt32LE(pos) !== 0xFD2FB528) break;
    const start = pos;
    pos += 4;
    const fhd = buf[pos++];
    const fcsFlag = fhd >> 6;
    const single = (fhd >> 5) & 1;
    const checksum = (fhd >> 2) & 1;
    const dictFlag = fhd & 3;
    if (!single) pos += 1;
    pos += [0, 1, 2, 4][dictFlag];
    pos += [single ? 1 : 0, 2, 4, 8][fcsFlag];
    let last = false;
    while (!last) {
      if (pos + 3 > buf.length) return frames;
      const bh = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
      pos += 3;
      last = Boolean(bh & 1);
      const type = (bh >> 1) & 3;
      const size = bh >> 3;
      pos += type === 1 ? 1 : size;
      if (pos > buf.length) return frames;
    }
    if (checksum) pos += 4;
    if (pos > buf.length) return frames;
    frames.push(buf.subarray(start, pos));
  }
  return frames;
}

// 兼容没有末尾换行的独立事件帧，不能只凭正文中相邻的花括号断行。
function isEventLine(line) {
  if (!line.trimEnd().endsWith('}')) return false;
  try { return typeof JSON.parse(line)?.type === 'string'; }
  catch { return false; }
}

/** 把一个 session 文件解成纯文本（支持明文 jsonl 与多 frame zstd）。 */
export function decodeSessionFile(file) {
  const raw = readFileSync(file);
  if (!file.endsWith('.zstd')) return raw.toString('utf8');
  // 帧边界可能落在 JSON 行或 UTF-8 字符内部。跳过坏帧可能丢掉用户的只读指令。
  const decoder = new StringDecoder('utf8');
  let text = '', tail = '';
  for (const frame of splitZstdFrames(raw)) {
    let chunk;
    try { chunk = decoder.write(zstdDecompressSync(frame)); }
    catch { break; }
    if (tail && /^[ \t]*\{/.test(chunk) && isEventLine(tail)) chunk = '\n' + chunk;
    text += chunk;
    const start = chunk.lastIndexOf('\n') + 1;
    tail = start ? chunk.slice(start) : tail + chunk;
  }
  return text + decoder.end();
}

/** 旧宿主有纯文本消息；旧草稿里的提醒可能在结束标签前被截断。 */
export function stripReminders(text) {
  return String(text ?? '').replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, ' ').trim();
}

/** 实时计数、标题检索和历史草稿共用。宿主也用 user/message 承载通知和转发。 */
export function textOfEvent(event) {
  const user = event?.type === 'user/message';
  if (!user && event?.type !== 'assistant/message') return '';
  const data = event?.data ?? {};
  if (user && data.source?.kind != null && data.source.kind !== 'user') return '';
  const msg = user ? data : data.message ?? data;
  const content = msg.content ?? data.content;
  // 有结构化内容时只认 text 块，不能再从混合文本里带回推理或工具调用。
  const raw = Array.isArray(content)
    ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
    : typeof msg.text === 'string' ? msg.text : '';
  // 提醒来自宿主的 user/message。助手正文可能正在解释这个标签，保留原文。
  return user ? stripReminders(raw) : raw.trim();
}

// 自动草稿是可选的。只认用户正文，跳过本轮请求、后续答复和自动标题，直到下一条真实请求。
const SKIP_DRAFT = /只读|(?:不要|禁止|请勿|别|不得|无需)[^。！？；\n]{0,48}(?:记录|记住|归档|写入记忆)|\b(?:read[- ]only|(?:do not|don't) (?:save|record|remember|archive))\b/i;

export function skipsRecording(text) {
  return SKIP_DRAFT.test(text) || /(?:不要|禁止|请勿|别|不得|无需|不必|不用|不准)[^。！？；\n]{0,24}(?:记忆|整理|回顾|留档|保存|存档|留痕|记下|记了)|(?:别记|不要记)(?:$|[，。？！\s])/.test(text);
}

/** 实时计数与旧候选回填共用。返回此次参与计数的正文，忽略时返回空串。 */
export function addToDigest(state, event, text = textOfEvent(event)) {
  if (event?.type === 'user/message' && text) {
    state.skipDraft = skipsRecording(text);
    if (state.skipDraft) state.sessionTitle = '';
  }
  if (state.skipDraft) return '';
  if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
    state.sessionTitle = stripReminders(event.data.title);
  }
  if (!text) return '';
  if (event.type === 'user/message' && text.length > state.userText.length) state.userText = text;
  if (event.type === 'assistant/message' && text.length > state.assistantText.length) state.assistantText = text;
  return text;
}

/** 从事件数组里取最新标题、最长用户请求、最长助手答复。 */
export function extractSessionDigest(events = []) {
  const state = { sessionTitle: '', userText: '', assistantText: '' };
  for (const event of events) addToDigest(state, event);
  const { sessionTitle, userText, assistantText } = state;
  return { sessionTitle, userText, assistantText };
}

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

const ANSWER_HEADING = '## 会话中的主要答复';

/** 旧候选只清理请求段，避免截断的提醒吞掉答复。预览和准备草稿共用，不回写存量。 */
export function candidateView(title, excerpt, sessionId) {
  if (!/<system-reminder\b/i.test(title) && !/<system-reminder\b/i.test(excerpt)) return { title, excerpt };
  const separator = '\n\n' + ANSWER_HEADING + '\n\n';
  const split = excerpt?.lastIndexOf(separator) ?? -1;
  const request = stripReminders(split < 0 ? excerpt : excerpt.slice(0, split)).replace(/\s*## 相关请求$/, '');
  const answer = split < 0 ? '' : excerpt.slice(split + separator.length);
  const firstLine = answer.split(/\r?\n/, 1)[0].replace(/^#+\s*/, '').trim().slice(0, 60);
  return {
    title: stripReminders(title) || firstLine || '待整理会话 ' + sessionId.slice(0, 12),
    excerpt: (answer ? request + separator + answer : request) || null,
  };
}

/** 由会话摘要生成可编辑的文档草稿（title/body/sourceRef）。 */
export function composeCandidateDraft({ sessionId, sessionTitle, userText, assistantText }) {
  const cleanUser = clip(String(userText ?? '').trim(), 4000);
  const cleanAssistant = clip(String(assistantText ?? '').trim(), 12000);
  const firstLine = cleanUser.split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? '';
  const title = String(sessionTitle ?? '').trim().slice(0, 80)
    || (firstLine ? firstLine.slice(0, 60) : `待归档会话 ${String(sessionId ?? '').slice(0, 12)}`);
  const parts = [`> 来源会话：${sessionId}（自动提取，请整理后保存）`];
  if (cleanUser) parts.push('', '## 相关请求', '', cleanUser);
  if (cleanAssistant) parts.push('', ANSWER_HEADING, '', cleanAssistant);
  if (!cleanUser && !cleanAssistant) parts.push('', '（会话记录里暂未提取到正文，请手动补充。）');
  return { title, body: parts.join('\n'), sourceRef: `session:${sessionId}` };
}

function findSessionFiles(root, sessionId) {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return [];
  const dirs = [];
  const walk = (dir, depth) => {
    if (depth < 0) return;
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(dir, e.name);
      if (e.name === sessionId || e.name.endsWith(`-${sessionId}`)) dirs.push(p);
      else if (depth > 0) walk(p, depth - 1);
    }
  };
  walk(root, 2);
  const files = [];
  for (const dir of dirs) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^session\.v.*\.jsonl(\.zstd)?$/.test(name)) continue;
      const p = join(dir, name);
      try { if (statSync(p).isFile()) files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* skip */ }
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime);
}

/**
 * 读取某会话的摘要；找不到文件或解码失败返回 {found:false, reason}。
 * @param {string} sessionId
 * @param {{home?:string, root?:string}} [opts]
 */
export function readSessionDigest(sessionId, opts = {}) {
  const sid = String(sessionId ?? '').trim();
  if (!sid) return { found: false, reason: '缺 sessionId' };
  const home = opts.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh');
  const root = opts.root ?? join(home, 'sessions');
  const files = findSessionFiles(root, sid);
  if (files.length === 0) return { found: false, reason: `找不到会话 ${sid} 的记录文件` };
  for (const f of files) {
    let text = '';
    try { text = decodeSessionFile(f.path); } catch { continue; }
    if (!text.trim()) continue;
    const events = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
    const digest = extractSessionDigest(events);
    if (digest.sessionTitle || digest.userText || digest.assistantText) {
      return { found: true, ...digest };
    }
  }
  return { found: false, reason: `会话 ${sid} 的记录里没有可提取的正文` };
}
