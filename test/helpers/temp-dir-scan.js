/**
 * 临时目录防回归的静态扫描器（供 test/temp-dir-lifecycle.test.js 与负控使用）。
 *
 * 目标：test/*.test.js 不得直接调用 mkdtempSync/mkdtemp —— 包括直接调用、成员调用
 * （fs.mkdtempSync）、可选链（fs?.mkdtempSync?.()）、下标成员（fs['mkdtempSync']()）、
 * .call/.apply/.bind、import/require/动态 import 的重命名与解构、多层成员
 * （fs.promises.mkdtemp）、具名 default 导入（import { default as f2 }）、无插值模板
 * 模块路径（require(`node:fs`) / import(`node:fs`)）、`import('node:fs').then(f2 => ...)`
 * 回调形参，以及声明/重赋值/解构赋值形成的别名链；另覆盖函数/箭头/方法/
 * catch 参数解构、for-of / for-await-of 解构、逻辑赋值（??= ||= &&=）与成员别名路径、
 * 控制块/`for await (...)` 后的正则同步。成员调用只在接收者是 fs 命名空间（含别名、
 * fs.promises、require/动态 import 结果）或已登记的成员别名时才计入，避免把无关对象的
 * 同名方法误报；async/get/生成器/简写/类方法/私有方法/function 等定义位置不作为调用，
 * 调用后紧跟块语句的 ASI 形态仍按调用扫描。
 * 注释、字符串、模板文本、正则字面量不算调用。
 *
 * 这是词法级启发式而非完整 AST（未覆盖边界）：
 * - 不解析作用域/shadowing：别名按全文件合并（同名变量在别的函数里也会被当成别名）；
 *   `fs` 作为已知命名空间名预置，局部变量遮蔽 fs/mkdtempSync/mkdtemp 仍按 fs 处理；
 * - 不解析动态属性名（const p = 'mkdtempSync'）、跨函数返回/对象包装/回调参数、
 *   `obj['mk'] = fs.mkdtempSync` 这类下标成员赋值、非字面量数组的 for-of 位置对应；
 * - 解构键名 mkdtempSync、mkdtemp 在任意来源上都按敏感处理（参数解构无来源可查，保持保守）；
 *   promises、default 只用于传播 fs 命名空间；
 * - 类/对象体与块语句只做词法级上下文粗分（class 体、对象字面量、普通块），不解析完整语法。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const FS_MODULES = new Set(['fs', 'fs/promises']);
const RAW_NAMES = ['mkdtempSync', 'mkdtemp'];
const RAW_SET = new Set(RAW_NAMES);
const METHOD_NAMES = new Set(['call', 'apply', 'bind']);

const normalizeSpecifier = (spec) => String(spec ?? '').replace(/^node:/, '');

function isIdStart(ch) {
  return /[A-Za-z_$]/.test(ch);
}

function isIdPart(ch) {
  return /[A-Za-z0-9_$]/.test(ch);
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw',
  'case', 'do', 'else', 'yield', 'await',
]);
const REGEX_PREFIX_PUNCT = new Set('([{,;:=?!~+-*%&|^<>'.split(''));
const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * 把注释/字符串/模板文本/正则字面量替换为空格，保持长度与换行不变，使调用扫描不被文本干扰。
 * keepStrings=true 时保留单/双引号字符串内容（用于解析 import 的模块路径与下标属性），注释仍被抹掉。
 * 跟踪控制语句头部括号：`if (cond) /re/` 的 `/` 是正则而不是除法，避免引号被误当成字符串起点。
 */
export function maskNonCode(source, { keepStrings = false } = {}) {
  const chars = source.split('');
  const n = source.length;
  const out = chars.slice();
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  let i = 0;
  let mode = 'code';
  let prev = '';
  let prev2 = '';
  let regexAfterControlParen = false;
  const templateBraces = [];
  const parenStack = [];
  const braceStack = [];
  const setPrev = (value) => { prev2 = prev; prev = value; };

  while (i < n) {
    const ch = chars[i];
    if (mode === 'template') {
      if (ch === '\\') {
        blank(i, Math.min(n, i + 2));
        i += 2;
        continue;
      }
      if (ch === '`') {
        blank(i, i + 1);
        i += 1;
        mode = 'code';
        setPrev('template');
        continue;
      }
      if (ch === '$' && chars[i + 1] === '{') {
        blank(i, i + 2);
        i += 2;
        mode = 'code';
        templateBraces.push(0);
        setPrev('{');
        regexAfterControlParen = false;
        parenStack.push(false);
        continue;
      }
      if (ch !== '\n' && ch !== '\r') out[i] = ' ';
      i += 1;
      continue;
    }

    // code 模式
    if (ch === '/' && chars[i + 1] === '/') {
      const start = i;
      while (i < n && chars[i] !== '\n' && chars[i] !== '\r') i += 1;
      blank(start, i);
      continue;
    }
    if (ch === '/' && chars[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) i += 1;
      i = Math.min(n, i + 2);
      blank(start, i);
      continue;
    }
    if (ch === '/') {
      const regexAllowed = regexAfterControlParen
        || prev === '' || REGEX_PREFIX_PUNCT.has(prev) || REGEX_PREFIX_KEYWORDS.has(prev);
      regexAfterControlParen = false;
      if (regexAllowed) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < n) {
          const c = chars[i];
          if (c === '\\') { i += 2; continue; }
          if (c === '[') { inClass = true; i += 1; continue; }
          if (c === ']') { inClass = false; i += 1; continue; }
          if (c === '/' && !inClass) { i += 1; break; }
          if (c === '\n' || c === '\r') break;
          i += 1;
        }
        while (i < n && /[A-Za-z]/.test(chars[i])) i += 1;       // flags
        blank(start, i);
        setPrev('regex');
        continue;
      }
      setPrev('/');
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < n && chars[i] !== quote) {
        if (chars[i] === '\\') i += 1;
        i += 1;
      }
      i = Math.min(n, i + 1);
      if (!keepStrings) blank(start, i);
      setPrev('string');
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '`') {
      // keepStrings 时保留无插值模板字面量，供 tokenizer 解析为字符串 token（模块路径等）。
      const start = i;
      let j = i + 1;
      let closed = false;
      let hasInterpolation = false;
      while (j < n) {
        const c = chars[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '$' && chars[j + 1] === '{') { hasInterpolation = true; break; }
        if (c === '`') { j += 1; closed = true; break; }
        j += 1;
      }
      if (keepStrings && closed && !hasInterpolation) {
        i = j;
        setPrev('string');
        regexAfterControlParen = false;
        continue;
      }
      blank(i, i + 1);
      i += 1;
      mode = 'template';
      setPrev('');
      regexAfterControlParen = false;
      continue;
    }
    if (isIdStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdPart(chars[i])) i += 1;
      setPrev(chars.slice(start, i).join(''));
      regexAfterControlParen = false;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_.]/.test(chars[i])) i += 1;
      setPrev('number');
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '{') {
      if (templateBraces.length) templateBraces[templateBraces.length - 1] += 1;
      braceStack.push(regexAfterControlParen
        || prev === 'else' || prev === 'try' || prev === 'finally' || prev === 'do' || prev === 'catch');
      setPrev('{');
      regexAfterControlParen = false;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraces.length) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          parenStack.pop();
          blank(i, i + 1);
          i += 1;
          mode = 'template';
          setPrev('');
          regexAfterControlParen = false;
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
      const closedControlBlock = braceStack.length ? braceStack.pop() === true : false;
      setPrev('}');
      // `if (cond) {} /re/`、`for await (...) {} /re/`：控制块闭合后 `/` 开始正则而非除法。
      regexAfterControlParen = closedControlBlock;
      i += 1;
      continue;
    }
    if (ch === '(') {
      // `for await (...)` 的括号也是控制头：`)` 后的 `/` 是正则字面量而不是除号。
      const control = CONTROL_PAREN_KEYWORDS.has(prev) || (prev === 'await' && prev2 === 'for');
      parenStack.push(control);
      setPrev('(');
      regexAfterControlParen = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      regexAfterControlParen = parenStack.length ? parenStack.pop() === true : false;
      setPrev(')');
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      setPrev(ch);
      regexAfterControlParen = false;
    }
    i += 1;
  }
  return out.join('');
}

/** 在 maskNonCode 保留下来的原文上切 token：去掉空白，字符串带解码值，标点保留（含 ?. / => / ...）。 */
const MULTI_PUNCT = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=',
  '...', '=>', '?.', '??', '&&', '||', '==', '!=', '<=', '>=', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
];

function readString(src, start) {
  const quote = src[start];
  let i = start + 1;
  let value = '';
  const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
  while (i < src.length && src[i] !== quote) {
    const c = src[i];
    if (c !== '\\') { value += c; i += 1; continue; }
    const next = src[i + 1];
    if (next === undefined) { i += 1; break; }
    if (Object.hasOwn(escapes, next)) { value += escapes[next]; i += 2; continue; }
    if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4))) {
      value += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16));
      i += 4;
      continue;
    }
    if (next === 'u') {
      if (src[i + 2] === '{') {
        const close = src.indexOf('}', i + 3);
        if (close !== -1) {
          const code = parseInt(src.slice(i + 3, close), 16);
          if (Number.isFinite(code)) { value += String.fromCodePoint(code); i = close + 1; continue; }
        }
      } else if (/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        value += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      }
    }
    if (next === '\r' && src[i + 2] === '\n') { i += 3; continue; }
    if (next === '\n' || next === '\r') { i += 2; continue; }
    value += next;
    i += 2;
  }
  return { value, end: Math.min(src.length, i + 1) };
}

function tokenize(src) {
  const tokens = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '#' && isIdStart(src[i + 1] ?? '')) {
      const start = i;
      i += 2;
      while (i < n && isIdPart(src[i])) i += 1;
      tokens.push({ type: 'id', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (isIdStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdPart(src[i])) i += 1;
      tokens.push({ type: 'id', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const start = i;
      i += 1;
      while (i < n && /[0-9A-Za-z_.]/.test(src[i])) i += 1;
      tokens.push({ type: 'number', value: src.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const parsed = readString(src, i);
      tokens.push({ type: 'string', value: parsed.value, start: i, end: parsed.end });
      i = parsed.end;
      continue;
    }
    let op = null;
    for (const candidate of MULTI_PUNCT) {
      if (!src.startsWith(candidate, i)) continue;
      if (candidate === '?.' && /[0-9]/.test(src[i + 2] ?? '')) continue;
      op = candidate;
      break;
    }
    if (!op) op = ch;
    tokens.push({ type: 'punct', value: op, start: i, end: i + op.length });
    i += op.length;
  }
  return tokens;
}

const isP = (tok, value) => tok?.type === 'punct' && tok.value === value;

const NON_BASE_KEYWORDS = new Set([
  'return', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'in', 'of', 'instanceof',
  'case', 'throw', 'else', 'do', 'const', 'let', 'var', 'function', 'class', 'import',
  'export', 'extends', 'default', 'if', 'while', 'for', 'with', 'switch', 'catch', 'try',
  'finally', 'break', 'continue', 'debugger',
]);
const NON_CALLEE_KEYWORDS = NON_BASE_KEYWORDS;

function findMatchingClose(tokens, openIndex) {
  const open = tokens[openIndex];
  if (!open || open.type !== 'punct') return -1;
  const close = open.value === '(' ? ')' : open.value === '[' ? ']' : open.value === '{' ? '}' : null;
  if (!close) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === open.value) depth += 1;
    else if (t.value === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingOpen(tokens, closeIndex) {
  const close = tokens[closeIndex];
  if (!close || close.type !== 'punct') return -1;
  const open = close.value === ')' ? '(' : close.value === ']' ? '[' : close.value === '}' ? '{' : null;
  if (!open) return -1;
  let depth = 0;
  for (let i = closeIndex; i >= 0; i--) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    if (t.value === close.value) depth += 1;
    else if (t.value === open) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function bracketPropertyAt(tokens, closeIndex) {
  if (!isP(tokens[closeIndex], ']')) return null;
  const open = findMatchingOpen(tokens, closeIndex);
  if (open < 0) return null;
  if (closeIndex === open + 2 && tokens[open + 1].type === 'string') {
    return { open, valueIndex: open + 1, value: tokens[open + 1].value };
  }
  return { open, valueIndex: -1, value: null };
}

function isMemberBaseToken(tok) {
  if (!tok) return false;
  if (tok.type === 'id') return !NON_BASE_KEYWORDS.has(tok.value);
  if (tok.type === 'string' || tok.type === 'number') return true;
  return tok.type === 'punct' && (tok.value === ')' || tok.value === ']' || tok.value === '}');
}

function isCallCalleeToken(tok) {
  if (!tok) return false;
  if (tok.type === 'id') return !NON_CALLEE_KEYWORDS.has(tok.value);
  return isP(tok, ')') || isP(tok, ']');
}

function calleeEndBeforeParen(tokens, openIndex) {
  let e = openIndex - 1;
  if (e >= 0 && tokens[e].value === '?.') e -= 1;
  return e;
}

function methodCallBefore(tokens, calleeEnd) {
  if (calleeEnd < 0) return null;
  const t = tokens[calleeEnd];
  if (t.type === 'id' && METHOD_NAMES.has(t.value)) {
    const dot = tokens[calleeEnd - 1];
    if (dot && (dot.value === '.' || dot.value === '?.')) {
      return { name: t.value, receiverEnd: calleeEnd - 2 };
    }
  }
  if (isP(t, ']')) {
    const br = bracketPropertyAt(tokens, calleeEnd);
    if (br && typeof br.value === 'string' && METHOD_NAMES.has(br.value)) {
      let r = br.open - 1;
      if (tokens[r]?.value === '?.') r -= 1;
      return { name: br.value, receiverEnd: r };
    }
  }
  return null;
}

/**
 * 从表达式末尾回拆点号/可选链成员链：`a.b?.c` → { baseEnd: a, props: [b, c] }。
 * 基座可以是任意表达式（id、`)`、`]` 等），属性链本身必须都是 id，供命名空间判断逐级回溯。
 */
function memberChain(tokens, end) {
  if (end < 0 || end >= tokens.length || tokens[end].type !== 'id') return null;
  const props = [];
  let cur = end;
  while (true) {
    const tok = tokens[cur];
    const dot = tokens[cur - 1];
    if (!dot || (dot.value !== '.' && dot.value !== '?.')) {
      return tok && tok.type === 'id' ? { baseEnd: cur, props } : null;
    }
    const base = tokens[cur - 2];
    if (!base) return null;
    props.unshift({ name: tok.value, start: tok.start, end: cur });
    if (base.type !== 'id') return { baseEnd: cur - 2, props };
    cur -= 2;
  }
}

function canonicalMemberPath(tokens, chain) {
  const base = tokens[chain.baseEnd];
  if (!base || base.type !== 'id') return null;
  return [base.value, ...chain.props.map((p) => p.name)].join('.');
}

function fsModuleCall(tokens, open) {
  const first = tokens[open + 1];
  return Boolean(first && first.type === 'string' && FS_MODULES.has(normalizeSpecifier(first.value)));
}

/**
 * 这段表达式是否求值为 fs / fs/promises 命名空间（或 fs.promises、动态 import 的 default）：
 * 已知命名空间别名、`const f = fs` 链、`require('fs')`、`await import('node:fs')`、`fs.promises` 等。
 * 只有命名空间上的同名成员才按 fs 的 mkdtemp* 处理，避免把无关对象的同名方法误报成裸调用。
 */
function namespaceEnd(tokens, end, state, depth = 0) {
  if (depth > 24 || end < 0 || end >= tokens.length) return false;
  const t = tokens[end];
  if (t.type === 'id') {
    const chain = memberChain(tokens, end);
    if (!chain) return false;
    const path = canonicalMemberPath(tokens, chain);
    if (path && state.namespaces.has(path)) return true;
    if (chain.props.length === 0) return false;
    const last = chain.props[chain.props.length - 1];
    if (last.name === 'promises' || last.name === 'default') {
      const receiverEnd = chain.props.length === 1 ? chain.baseEnd : chain.props[chain.props.length - 2].end;
      return namespaceEnd(tokens, receiverEnd, state, depth + 1);
    }
    return false;
  }
  if (isP(t, ']')) {
    const br = bracketPropertyAt(tokens, end);
    if (br && typeof br.value === 'string' && (br.value === 'promises' || br.value === 'default')) {
      let r = br.open - 1;
      if (tokens[r]?.value === '?.') r -= 1;
      return namespaceEnd(tokens, r, state, depth + 1);
    }
    return false;
  }
  if (isP(t, ')')) {
    const open = findMatchingOpen(tokens, end);
    if (open < 0) return false;
    const calleeEnd = calleeEndBeforeParen(tokens, open);
    const callee = tokens[calleeEnd];
    if (callee && callee.type === 'id' && (callee.value === 'import' || callee.value === 'require')) {
      const before = tokens[calleeEnd - 1];
      if (!(before && (before.value === '.' || before.value === '?.')) && fsModuleCall(tokens, open)) return true;
    }
    if (calleeEnd >= 0 && isCallCalleeToken(callee)) return false;   // 别的函数调用的实参表，不是分组括号
    if (end - 1 >= open + 1) return namespaceEnd(tokens, end - 1, state, depth + 1);
    return false;
  }
  return false;
}

/**
 * 从表达式末尾（token 下标）往回判断这段表达式是否指向 mkdtemp/mkdtempSync 函数本身。
 * 只识别函数值：直接调用/apply 的结果是路径字符串，不算；.bind(...) 的返回值仍是函数。
 * 裸名/别名直接命中；成员只有「fs 命名空间（含别名）上的 mkdtemp*」或「已登记的成员别名路径」才命中。
 */
function sensitiveRef(tokens, end, state, depth = 0) {
  if (depth > 24 || end < 0 || end >= tokens.length) return null;
  const t = tokens[end];
  if (t.type === 'id') {
    const chain = memberChain(tokens, end);
    if (!chain) return null;
    if (chain.props.length === 0) {
      // index 必须是源码字符偏移（tokenize 的 start 与 maskNonCode 保长后的原文对齐），供 addFinding 算行列。
      if (RAW_SET.has(t.value) || state.aliases.has(t.value)) return { index: t.start, name: t.value };
      return null;
    }
    const prop = chain.props[chain.props.length - 1];
    const receiverEnd = chain.props.length === 1 ? chain.baseEnd : chain.props[chain.props.length - 2].end;
    if (RAW_SET.has(prop.name) && namespaceEnd(tokens, receiverEnd, state, depth + 1)) {
      return { index: prop.start, name: prop.name };
    }
    const path = canonicalMemberPath(tokens, chain);
    if (path && state.members.has(path)) return { index: prop.start, name: prop.name };
    return null;
  }
  if (isP(t, ']')) {
    const br = bracketPropertyAt(tokens, end);
    if (br && typeof br.value === 'string' && RAW_SET.has(br.value)) {
      let r = br.open - 1;
      if (tokens[r]?.value === '?.') r -= 1;
      if (namespaceEnd(tokens, r, state, depth + 1)) return { index: tokens[br.valueIndex].start, name: br.value };
    }
    return null;
  }
  if (isP(t, ')')) {
    const open = findMatchingOpen(tokens, end);
    if (open < 0) return null;
    const calleeEnd = calleeEndBeforeParen(tokens, open);
    const meth = methodCallBefore(tokens, calleeEnd);
    if (meth) {
      if (meth.name === 'bind') return sensitiveRef(tokens, meth.receiverEnd, state, depth + 1);
      return null;
    }
    const before = tokens[calleeEnd];
    if (before && before.type === 'id' && before.value === 'function') return null;
    if (calleeEnd >= 0 && isCallCalleeToken(before)) return null;
    if (end - 1 >= open + 1) return sensitiveRef(tokens, end - 1, state, depth + 1);
    return null;
  }
  return null;
}

function splitTopLevel(tokens, start, end, sep) {
  if (start > end) return [];
  const parts = [];
  let segStart = start;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = start; i <= end; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      const v = t.value;
      if (v === '(') depthParen += 1;
      else if (v === ')') depthParen -= 1;
      else if (v === '[') depthBracket += 1;
      else if (v === ']') depthBracket -= 1;
      else if (v === '{') depthBrace += 1;
      else if (v === '}') depthBrace -= 1;
      else if (v === sep && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        parts.push([segStart, i - 1]);
        segStart = i + 1;
      }
    }
  }
  if (segStart <= end) parts.push([segStart, end]);
  return parts;
}

function findTopLevelPunct(tokens, start, end, punct) {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = start; i <= end; i++) {
    const t = tokens[i];
    if (t.type !== 'punct') continue;
    const v = t.value;
    if (v === punct && depthParen === 0 && depthBracket === 0 && depthBrace === 0) return i;
    if (v === '(') depthParen += 1;
    else if (v === ')') depthParen -= 1;
    else if (v === '[') depthBracket += 1;
    else if (v === ']') depthBracket -= 1;
    else if (v === '{') depthBrace += 1;
    else if (v === '}') depthBrace -= 1;
  }
  return -1;
}

function extractKey(tokens, start, end) {
  if (start > end) return null;
  if (start === end && (tokens[start].type === 'id' || tokens[start].type === 'string')) {
    return tokens[start].value;
  }
  if (isP(tokens[start], '[') && isP(tokens[end], ']') && end === start + 2
    && tokens[start + 1].type === 'string') {
    return tokens[start + 1].value;
  }
  return null;
}

function parseObjectPattern(tokens, open, close, state, { sensitive: outerSensitive = false, namespace = false } = {}) {
  for (const [s, e] of splitTopLevel(tokens, open + 1, close - 1, ',')) {
    if (s > e) continue;
    if (isP(tokens[s], '...')) {
      if (namespace) parseBindingRange(tokens, s + 1, e, state, { namespace: true });
      continue;
    }
    const colon = findTopLevelPunct(tokens, s, e, ':');
    let keyName;
    let targetS;
    let targetE;
    if (colon !== -1) {
      keyName = extractKey(tokens, s, colon - 1);
      targetS = colon + 1;
      targetE = e;
    } else {
      const eq = findTopLevelPunct(tokens, s, e, '=');
      keyName = extractKey(tokens, s, eq === -1 ? e : eq - 1);
      targetS = s;
      targetE = eq === -1 ? e : eq - 1;
    }
    if (targetS > targetE) continue;
    const keySensitive = typeof keyName === 'string' && RAW_SET.has(keyName);
    const keyNamespace = namespace && (keyName === 'promises' || keyName === 'default');
    parseBindingRange(tokens, targetS, targetE, state, {
      sensitive: outerSensitive || keySensitive,
      namespace: !keySensitive && keyNamespace,
    });
  }
}

function parseBindingRange(tokens, start, end, state, { sensitive = false, namespace = false } = {}) {
  if (start > end) return;
  const t = tokens[start];
  if (isP(t, '...')) {
    parseBindingRange(tokens, start + 1, end, state, { sensitive, namespace });
    return;
  }
  if (isP(t, '{')) {
    const close = findMatchingClose(tokens, start);
    if (close >= 0) parseObjectPattern(tokens, start, Math.min(close, end), state, { sensitive, namespace });
    return;
  }
  if (isP(t, '[')) {
    const close = findMatchingClose(tokens, start);
    if (close < 0) return;
    for (const [s, e] of splitTopLevel(tokens, start + 1, Math.min(close, end) - 1, ',')) {
      parseBindingRange(tokens, s, e, state, { sensitive, namespace });
    }
    return;
  }
  if (t.type === 'id') {
    if (sensitive) state.aliases.add(t.value);
    else if (namespace) state.namespaces.add(t.value);
  }
}

const CONTINUATION_PUNCT = new Set([
  '.', '?.', '(', '[', '?', ':', '=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '>>>=',
  '&=', '|=', '^=', '&&=', '||=', '??=', '+', '-', '*', '/', '%', '**', '==', '===', '!=', '!==',
  '<', '>', '<=', '>=', '&&', '||', '??', '&', '|', '^', '<<', '>>', '>>>', '=>',
]);

function canEndExpression(tok) {
  if (!tok) return false;
  if (tok.type === 'id' || tok.type === 'number' || tok.type === 'string') return true;
  return tok.type === 'punct' && (tok.value === ')' || tok.value === ']' || tok.value === '}' || tok.value === '++' || tok.value === '--');
}

function canContinueExpression(tok) {
  if (!tok) return false;
  if (tok.type === 'punct') return CONTINUATION_PUNCT.has(tok.value);
  return tok.type === 'id' && (tok.value === 'in' || tok.value === 'instanceof');
}

function findExpressionEnd(tokens, start, source) {
  if (start >= tokens.length) return start - 1;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let end = start - 1;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      const v = t.value;
      if (v === '(') depthParen += 1;
      else if (v === ')') {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) break;
        depthParen -= 1;
      } else if (v === '[') depthBracket += 1;
      else if (v === ']') {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) break;
        depthBracket -= 1;
      } else if (v === '{') depthBrace += 1;
      else if (v === '}') {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) break;
        depthBrace -= 1;
      } else if ((v === ';' || v === ',') && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        break;
      }
    }
    if (i > start && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const prev = tokens[i - 1];
      const gap = source.slice(prev.end, t.start);
      if (/[\r\n]/.test(gap) && canEndExpression(prev) && !canContinueExpression(t)) break;
    }
    end = i;
  }
  return end;
}

const ASSIGN_OPS = new Set(['=', '??=', '||=', '&&=']);
const CONTROL_HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'with', 'function']);
const DECL_KEYWORDS = new Set(['const', 'let', 'var']);

function collectImportAliases(tokens, state) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'id' || t.value !== 'import') continue;
    const next = tokens[i + 1];
    if (!next || isP(next, '(') || isP(next, '.') || next.type === 'string') continue;   // 动态 import / import.meta / 副作用导入
    let braceOpen = -1;
    let braceClose = -1;
    let fromSpec = null;
    const head = [];
    for (let j = i + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (isP(u, ';')) break;
      if (u.type === 'id' && u.value === 'from' && tokens[j + 1]?.type === 'string') {
        fromSpec = tokens[j + 1].value;
        break;
      }
      if (isP(u, '{')) {
        const close = findMatchingClose(tokens, j);
        if (close < 0) break;
        braceOpen = j;
        braceClose = close;
        j = close;
        continue;
      }
      if (u.type === 'id' || isP(u, '*')) head.push(u);
      if (u.type === 'id' && (u.value === 'import' || u.value === 'export')) break;
    }
    if (typeof fromSpec !== 'string' || !FS_MODULES.has(normalizeSpecifier(fromSpec))) continue;
    const spec = normalizeSpecifier(fromSpec);
    // 默认导入与 `* as ns` 都绑定 fs 命名空间；`import { promises as p }` 绑定 fs.promises 命名空间。
    for (let k = 0; k + 2 < head.length; k++) {
      if (head[k].value === '*' && head[k + 1].value === 'as') state.namespaces.add(head[k + 2].value);
    }
    if (head.length && head[0].value !== '*' && head[0].value !== 'as') state.namespaces.add(head[0].value);
    if (braceOpen < 0) continue;
    for (const [s, e] of splitTopLevel(tokens, braceOpen + 1, braceClose - 1, ',')) {
      if (s > e) continue;
      const imported = tokens[s];
      if (imported.type !== 'id' && imported.type !== 'string') continue;
      let local = imported.value;
      if (s + 2 <= e && tokens[s + 1].type === 'id' && tokens[s + 1].value === 'as'
        && tokens[s + 2].type === 'id') local = tokens[s + 2].value;
      if (RAW_SET.has(imported.value)) state.aliases.add(local);
      else if (imported.value === 'default' || (spec === 'fs' && imported.value === 'promises')) {
        state.namespaces.add(local);
      }
    }
  }
}

function parseParamList(tokens, open, close, state) {
  for (const [s, e] of splitTopLevel(tokens, open + 1, close - 1, ',')) {
    if (s > e) continue;
    const eq = findTopLevelPunct(tokens, s, e, '=');
    const bend = eq === -1 ? e : eq - 1;                      // 默认值是表达式，不是绑定模式
    if (bend < s) continue;
    const first = tokens[s];
    if (first.type === 'id' && s === bend) continue;           // 普通形参名不等于敏感函数别名
    if (isP(first, '{') || isP(first, '[') || isP(first, '...')) parseBindingRange(tokens, s, bend, state, {});
  }
}

/** 把 `.then(...)` 回调的第一个形参绑定为 fs 命名空间（简单标识符或解构）。 */
function bindNamespaceParam(tokens, start, end, state) {
  if (start > end) return;
  const eq = findTopLevelPunct(tokens, start, end, '=');
  const bend = eq === -1 ? end : eq - 1;
  if (bend < start) return;
  parseBindingRange(tokens, start, bend, state, { namespace: true });
}

/**
 * `import('node:fs').then(f2 => ...)`、`.then(async (f2) => ...)`、`.then(function (f2) {})`：
 * 仅当 `.then` 接收者是 fs 模块/命名空间表达式时，把回调首参登记为命名空间。
 */
function collectThenAliases(tokens, state) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'id' || t.value !== 'then') continue;
    const dot = tokens[i - 1];
    if (!dot || (dot.value !== '.' && dot.value !== '?.')) continue;
    if (!isP(tokens[i + 1], '(')) continue;
    const receiverEnd = i - 2;
    if (receiverEnd < 0 || !namespaceEnd(tokens, receiverEnd, state)) continue;
    const open = i + 1;
    const close = findMatchingClose(tokens, open);
    if (close < 0) continue;
    const comma = findTopLevelPunct(tokens, open + 1, close - 1, ',');
    const argEnd = comma === -1 ? close - 1 : comma - 1;
    if (argEnd < open + 1) continue;
    let s = open + 1;
    if (tokens[s].type === 'id' && tokens[s].value === 'async'
      && s + 1 <= argEnd && !isP(tokens[s + 1], '=>')) s += 1;
    if (s > argEnd) continue;
    if (tokens[s].type === 'id' && isP(tokens[s + 1], '=>')) {
      state.namespaces.add(tokens[s].value);
      continue;
    }
    if (tokens[s].type === 'id' && tokens[s].value === 'function') {
      let j = s + 1;
      if (isP(tokens[j], '*')) j += 1;
      if (tokens[j]?.type === 'id') j += 1;
      if (!isP(tokens[j], '(')) continue;
      const pclose = findMatchingClose(tokens, j);
      if (pclose <= j) continue;
      const [first] = splitTopLevel(tokens, j + 1, pclose - 1, ',');
      if (first && first[0] <= first[1]) bindNamespaceParam(tokens, first[0], first[1], state);
      continue;
    }
    if (isP(tokens[s], '(')) {
      const pclose = findMatchingClose(tokens, s);
      if (pclose > s && isP(tokens[pclose + 1], '=>')) {
        const [first] = splitTopLevel(tokens, s + 1, pclose - 1, ',');
        if (first && first[0] <= first[1]) bindNamespaceParam(tokens, first[0], first[1], state);
      }
    }
  }
}

function aliasFromValue(tokens, valS, valE, state) {
  if (valS > valE) return { sensitive: false, namespace: false };
  const sensitive = Boolean(sensitiveRef(tokens, valE, state));
  return { sensitive, namespace: !sensitive && namespaceEnd(tokens, valE, state) };
}

/** 按位置把值映射到数组/对象解构模式；只在右侧是字面量数组（或可判断的表达式）时逐位对应。 */
function bindPositional(tokens, patS, patE, valS, valE, state) {
  if (patS > patE || isP(tokens[patS], '...')) return;
  if (isP(tokens[patS], '[') && valS <= valE && isP(tokens[valS], '[')) {
    const pClose = findMatchingClose(tokens, patS);
    const vClose = findMatchingClose(tokens, valS);
    if (pClose >= 0 && vClose === valE) {
      const patElems = splitTopLevel(tokens, patS + 1, pClose - 1, ',');
      const valElems = splitTopLevel(tokens, valS + 1, valE - 1, ',');
      for (let k = 0; k < patElems.length; k++) {
        const [ps, pe] = patElems[k];
        if (ps > pe) continue;
        const v = valElems[k];
        if (v) bindPositional(tokens, ps, pe, v[0], v[1], state);
      }
      return;
    }
  }
  const { sensitive, namespace } = aliasFromValue(tokens, valS, valE, state);
  parseBindingRange(tokens, patS, patE, state, { sensitive, namespace });
}

/** for-of / for-await-of 头部解构：`for (const { mkdtempSync: mk } of [fs])`、`for (const [mk] of [[fs.mkdtempSync]])`。 */
function collectForOfAliases(tokens, forIndex, state) {
  let open = forIndex + 1;
  if (tokens[open]?.type === 'id' && tokens[open].value === 'await') open += 1;
  if (!isP(tokens[open], '(')) return;
  const close = findMatchingClose(tokens, open);
  if (close < 0) return;
  let ofIndex = -1;
  let depthParen = 0, depthBracket = 0, depthBrace = 0;
  for (let i = open + 1; i < close; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '(') depthParen += 1;
      else if (t.value === ')') depthParen -= 1;
      else if (t.value === '[') depthBracket += 1;
      else if (t.value === ']') depthBracket -= 1;
      else if (t.value === '{') depthBrace += 1;
      else if (t.value === '}') depthBrace -= 1;
    } else if (t.type === 'id' && t.value === 'of' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      ofIndex = i;
      break;
    }
  }
  if (ofIndex < 0) return;                                     // 经典 for(;;) 或 for-in，没有 of
  let lhsS = open + 1;
  if (tokens[lhsS]?.type === 'id' && DECL_KEYWORDS.has(tokens[lhsS].value)) lhsS += 1;
  const lhsE = ofIndex - 1;
  if (lhsS > lhsE) return;
  const rhsS = ofIndex + 1;
  const rhsE = close - 1;
  let rhsElems = null;
  if (rhsS <= rhsE && isP(tokens[rhsS], '[') && findMatchingClose(tokens, rhsS) === rhsE) {
    rhsElems = splitTopLevel(tokens, rhsS + 1, rhsE - 1, ',');
  }
  const first = tokens[lhsS];
  if (first.type === 'id' && lhsS === lhsE) {
    if (rhsElems?.some(([vs, ve]) => vs <= ve && sensitiveRef(tokens, ve, state))) state.aliases.add(first.value);
    else if (rhsElems?.some(([vs, ve]) => vs <= ve && namespaceEnd(tokens, ve, state))) state.namespaces.add(first.value);
    return;
  }
  if (isP(first, '{')) {
    const ns = Boolean(rhsElems?.some(([vs, ve]) => vs <= ve && namespaceEnd(tokens, ve, state)));
    parseBindingRange(tokens, lhsS, lhsE, state, { namespace: ns });
    return;
  }
  if (isP(first, '[') && rhsElems) {
    for (const [vs, ve] of rhsElems) {
      if (vs <= ve) bindPositional(tokens, lhsS, lhsE, vs, ve, state);
    }
  }
}

const OBJECT_OPEN_PUNCT = new Set([
  '=', '(', '[', ',', ':', '?', '...', '+', '-', '*', '/', '%', '**',
  '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&&', '||', '??',
  '&', '|', '^', '<<', '>>', '>>>', '!', '~', '+=', '-=', '*=', '/=', '%=', '**=',
  '<<=', '>>=', '>>>=', '&=', '|=', '^=', '&&=', '||=', '??=',
]);
const OBJECT_OPEN_KEYWORDS = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'delete', 'void', 'typeof',
  'in', 'of', 'instanceof', 'default',
]);

const braceContextCache = new WeakMap();

/**
 * 正向一次扫描建立花括号上下文表（openIndex -> 'class' | 'object' | 'block'）。
 * class 体只在当前 `class` 关键字对应的花括号处标记；闭合后状态即消失，
 * 不会像反向扫描那样越过已结束的 class 声明污染后续函数体/if 块/裸块。
 */
function braceContexts(tokens) {
  const cached = braceContextCache.get(tokens);
  if (cached) return cached;
  const contexts = new Map();
  const stack = [];
  const pendingClasses = [];
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct') {
      const v = t.value;
      if (v === '(') { paren += 1; continue; }
      if (v === ')') { if (paren > 0) paren -= 1; continue; }
      if (v === '[') { bracket += 1; continue; }
      if (v === ']') { if (bracket > 0) bracket -= 1; continue; }
      if (v === '{') {
        let context = null;
        while (pendingClasses.length) {
          const p = pendingClasses[pendingClasses.length - 1];
          if (p.paren === paren && p.bracket === bracket && p.braceDepth === stack.length) {
            context = 'class';
            pendingClasses.pop();
            break;
          }
          if (p.braceDepth > stack.length || p.paren > paren || p.bracket > bracket) {
            pendingClasses.pop();
            continue;
          }
          break;
        }
        if (!context) {
          const prev = tokens[i - 1];
          if (!prev) context = 'block';
          else if (prev.type === 'id' && prev.value === 'static') context = 'block';
          else if (prev.type === 'punct') context = OBJECT_OPEN_PUNCT.has(prev.value) ? 'object' : 'block';
          else if (prev.type === 'id' && OBJECT_OPEN_KEYWORDS.has(prev.value)) context = 'object';
          else context = 'block';
        }
        contexts.set(i, context);
        stack.push(context);
        continue;
      }
      if (v === '}') {
        stack.pop();
        continue;
      }
      continue;
    }
    if (t.type === 'id' && t.value === 'class') {
      const prev = tokens[i - 1];
      if (prev && (prev.value === '.' || prev.value === '?.')) continue;
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === 'punct' && next.value !== '{') continue;   // `class:` / `class()` 等属性名不是 class 声明
      if (next.type !== 'id' && next.type !== 'punct') continue;
      pendingClasses.push({ braceDepth: stack.length, paren, bracket });
    }
  }
  braceContextCache.set(tokens, contexts);
  return contexts;
}

function braceContextAt(tokens, openIndex) {
  return braceContexts(tokens).get(openIndex) ?? 'block';
}

function findEnclosingBrace(tokens, index) {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    const t = tokens[i];
    if (isP(t, '}')) depth += 1;
    else if (isP(t, '{')) {
      if (depth === 0) return i;
      depth -= 1;
    }
  }
  return -1;
}

/**
 * 判断 `name(...) {` 是否是函数/方法定义而非「调用 + 后续块语句」。
 * function 声明/表达式总是定义；对象/类方法要求位于对象字面量或类体，且方法名前是合法分隔符。
 */
function isMethodDefinitionAt(tokens, nameIndex, closeIndex) {
  const after = tokens[closeIndex + 1];
  if (!isP(after, '{')) return false;
  let j = nameIndex - 1;
  while (j >= 0) {
    const tok = tokens[j];
    if (isP(tok, '*')) { j -= 1; continue; }
    if (tok.type === 'id' && tok.value === 'function') return true;
    if (tok.type === 'id' && (tok.value === 'async' || tok.value === 'static'
      || tok.value === 'get' || tok.value === 'set')) {
      j -= 1;
      continue;
    }
    break;
  }
  const boundary = tokens[j];
  if (!boundary) return false;
  const enclosing = findEnclosingBrace(tokens, nameIndex);
  if (enclosing < 0) return false;
  const context = braceContextAt(tokens, enclosing);
  if (context === 'class') return boundary.value === '{' || boundary.value === ';' || boundary.value === '}';
  if (context === 'object') return boundary.value === '{' || boundary.value === ',';
  return false;
}

/** 函数声明/表达式、箭头函数、对象与类方法、catch 参数的解构别名。 */
function collectParamAliases(tokens, state) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'id') continue;
    if (t.value === 'function') {
      const before = tokens[i - 1];
      if (before && (before.value === '.' || before.value === '?.')) continue;
      let j = i + 1;
      if (isP(tokens[j], '*')) j += 1;
      if (tokens[j]?.type === 'id') j += 1;
      if (isP(tokens[j], '(')) {
        const close = findMatchingClose(tokens, j);
        if (close > j) parseParamList(tokens, j, close, state);
      }
    } else if (t.value === 'catch') {
      if (isP(tokens[i + 1], '(')) {
        const close = findMatchingClose(tokens, i + 1);
        if (close > i + 1) parseParamList(tokens, i + 1, close, state);
      }
    } else if (t.value === 'for') {
      const before = tokens[i - 1];
      if (!(before && (before.value === '.' || before.value === '?.'))) collectForOfAliases(tokens, i, state);
    }
  }
  for (let p = 0; p < tokens.length; p++) {
    if (!isP(tokens[p], '(')) continue;
    const close = findMatchingClose(tokens, p);
    if (close < 0) continue;
    const after = tokens[close + 1];
    if (isP(after, '=>')) { parseParamList(tokens, p, close, state); continue; }
    if (!isP(after, '{')) continue;
    const name = tokens[p - 1];
    if (!name || name.type !== 'id' || CONTROL_HEAD_KEYWORDS.has(name.value)) continue;
    if (!isMethodDefinitionAt(tokens, p - 1, close)) continue;    // 调用实参不是绑定模式，仅有方法定义上下文才解析
    parseParamList(tokens, p, close, state);
  }
}

function collectAssignmentAliases(tokens, state, source) {
  for (let eq = 0; eq < tokens.length; eq++) {
    const op = tokens[eq];
    if (op.type !== 'punct' || !ASSIGN_OPS.has(op.value)) continue;   // = 与 ??= / ||= / &&= 都按保守别名处理
    const lhsEnd = eq - 1;
    if (lhsEnd < 0) continue;
    const rhsStart = eq + 1;
    const rhsEnd = findExpressionEnd(tokens, rhsStart, source);
    const lhsTok = tokens[lhsEnd];
    const hasRhs = rhsEnd >= rhsStart;

    if (lhsTok.type === 'id') {
      const chain = memberChain(tokens, lhsEnd);
      if (!chain) continue;
      const valueSensitive = hasRhs && Boolean(sensitiveRef(tokens, rhsEnd, state));
      const valueNamespace = hasRhs && !valueSensitive && namespaceEnd(tokens, rhsEnd, state);
      if (chain.props.length === 0) {
        if (valueSensitive) state.aliases.add(lhsTok.value);
        else if (valueNamespace) state.namespaces.add(lhsTok.value);
      } else {
        const path = canonicalMemberPath(tokens, chain);
        if (!path) continue;
        if (valueSensitive) state.members.add(path);
        else if (valueNamespace) state.namespaces.add(path);
      }
      continue;
    }

    if (isP(lhsTok, '}')) {
      const open = findMatchingOpen(tokens, lhsEnd);
      if (open < 0) continue;
      const fromNamespace = hasRhs && namespaceEnd(tokens, rhsEnd, state);
      parseObjectPattern(tokens, open, lhsEnd, state, { namespace: fromNamespace });
      continue;
    }

    if (isP(lhsTok, ']')) {
      const open = findMatchingOpen(tokens, lhsEnd);
      if (open < 0) continue;
      const beforeOpen = tokens[open - 1];
      if (beforeOpen && (beforeOpen.value === '.' || beforeOpen.value === '?.')) continue;
      if (isMemberBaseToken(beforeOpen)) continue;
      bindPositional(tokens, open, lhsEnd, rhsStart, rhsEnd, state);
    }
  }
}

function collectAliases(tokens, source) {
  const state = { aliases: new Set(), namespaces: new Set(['fs']), members: new Set() };
  const size = () => state.aliases.size + state.namespaces.size + state.members.size;
  for (let round = 0; round < 64; round++) {
    const before = size();
    collectImportAliases(tokens, state);
    collectThenAliases(tokens, state);
    collectParamAliases(tokens, state);
    collectAssignmentAliases(tokens, state, source);
    if (size() === before) break;
  }
  return state;
}

/**
 * 扫描一段源码里对 mkdtemp/mkdtempSync 的调用（直调、成员、可选链、下标、call/apply/
 * bind、解构与别名展开后）。
 * @returns {Array<{ name: string, line: number, column: number, index: number }>}
 */
export function scanSourceForTempDirCalls(source, filename = '<source>') {
  const codeWithStrings = maskNonCode(source, { keepStrings: true });
  const tokens = tokenize(codeWithStrings);
  const state = collectAliases(tokens, codeWithStrings);
  const found = new Map();
  const addFinding = (index, name) => {
    if (index < 0 || found.has(index)) return;
    const before = source.slice(0, index);
    const line = before.split('\n').length;
    const lastNl = before.lastIndexOf('\n');
    const column = index - lastNl;
    found.set(index, { name, line, column, index });
  };

  for (let p = 0; p < tokens.length; p++) {
    if (!isP(tokens[p], '(')) continue;
    const e = calleeEndBeforeParen(tokens, p);
    if (e < 0) continue;
    const meth = methodCallBefore(tokens, e);
    if (meth) {
      if (meth.name === 'call' || meth.name === 'apply') {
        const receiver = sensitiveRef(tokens, meth.receiverEnd, state);
        if (receiver) { addFinding(receiver.index, receiver.name); continue; }
        // Reflect.apply(fs.mkdtempSync, fs, ['x'])：第一个实参是目标函数
        if (tokens[meth.receiverEnd]?.type === 'id' && tokens[meth.receiverEnd].value === 'Reflect') {
          const close = findMatchingClose(tokens, p);
          if (close > p) {
            const argEnd = close - 1;
            const firstComma = findTopLevelPunct(tokens, p + 1, argEnd, ',');
            const firstEnd = firstComma === -1 ? argEnd : firstComma - 1;
            if (firstEnd >= p + 1) {
              const target = sensitiveRef(tokens, firstEnd, state);
              if (target) addFinding(target.index, target.name);
            }
          }
        }
      }
      continue;
    }
    const tok = tokens[e];
    const close = findMatchingClose(tokens, p);
    // 方法/函数定义（async/get/生成器/简写方法/类方法/function 声明）不是调用；
    // 调用后紧跟块语句的 ASI 形态（`;`、`}`、`{` 后）必须继续按调用扫描。
    if (tok.type === 'id' && close >= 0 && isMethodDefinitionAt(tokens, e, close)) continue;
    const ref = sensitiveRef(tokens, e, state);
    if (ref) addFinding(ref.index, ref.name);
  }
  return [...found.values()].sort((a, b) => a.index - b.index);
}

/**
 * 扫描目录顶层的 *.test.js，返回逐个文件的静态检查结果。
 * helper 模块位于 helpers/，不匹配 *.test.js，天然不在扫描范围（helper 内部才允许裸 mkdtempSync）。
 * @param {string} testDir
 */
export function scanTestDir(testDir) {
  const files = readdirSync(testDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
    .map((entry) => entry.name)
    .sort();
  const findings = [];
  const fileReports = [];
  let helperCallSiteTotal = 0;
  for (const file of files) {
    const source = readFileSync(join(testDir, file), 'utf8');
    const codeWithStrings = maskNonCode(source, { keepStrings: true });
    const codeOnly = maskNonCode(source, { keepStrings: false });
    const calls = scanSourceForTempDirCalls(source, file).map((call) => ({ ...call, file }));
    findings.push(...calls);
    const usesHelperImport = /\bfrom\s+(['"])[^'"]*helpers[\\/]temp-dir\.js\1/.test(codeWithStrings)
      || /\bimport\s*\(\s*(['"])[^'"]*helpers[\\/]temp-dir\.js\1\s*\)/.test(codeWithStrings);
    const helperCallSites = (codeOnly.match(/(?<![\w$])createTempDir\s*\(|(?<![\w$.])withTempRoot\s*\(/g) ?? []).length;
    helperCallSiteTotal += helperCallSites;
    fileReports.push({ file, usesHelperImport, helperCallSites });
  }
  return { files: fileReports, findings, helperCallSiteTotal };
}
