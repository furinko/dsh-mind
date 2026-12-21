/**
 * 临时目录防回归的静态扫描器（供 test/temp-dir-lifecycle.test.js 与负控使用）。
 *
 * 目标：test/*.test.js 不得直接调用 mkdtempSync/mkdtemp —— 包括直接调用、成员调用
 * （fs.mkdtempSync）、可选链（fs?.mkdtempSync?.()）、下标成员（fs['mkdtempSync']()）、
 * .call/.apply/.bind、import/require/动态 import 的重命名与解构、多层成员
 * （fs.promises.mkdtemp）以及声明/重赋值/解构赋值形成的别名链。注释、字符串、模板文本、
 * 正则字面量不算调用。
 *
 * 这是词法级启发式而非完整 AST：不解析控制流作用域、动态属性名（const p = 'mkdtempSync'）、
 * 跨函数返回/对象包装或运行时字符串拼接；这些是已知边界。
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
  let regexAfterControlParen = false;
  const templateBraces = [];
  const parenStack = [];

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
        prev = 'template';
        continue;
      }
      if (ch === '$' && chars[i + 1] === '{') {
        blank(i, i + 2);
        i += 2;
        mode = 'code';
        templateBraces.push(0);
        prev = '{';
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
        prev = 'regex';
        continue;
      }
      prev = '/';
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
      prev = 'string';
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '`') {
      blank(i, i + 1);
      i += 1;
      mode = 'template';
      prev = '';
      regexAfterControlParen = false;
      continue;
    }
    if (isIdStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdPart(chars[i])) i += 1;
      prev = chars.slice(start, i).join('');
      regexAfterControlParen = false;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_.]/.test(chars[i])) i += 1;
      prev = 'number';
      regexAfterControlParen = false;
      continue;
    }
    if (ch === '{') {
      if (templateBraces.length) templateBraces[templateBraces.length - 1] += 1;
      prev = '{';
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
          prev = '';
          regexAfterControlParen = false;
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
      prev = '}';
      regexAfterControlParen = false;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenStack.push(CONTROL_PAREN_KEYWORDS.has(prev));
      prev = '(';
      regexAfterControlParen = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      regexAfterControlParen = parenStack.length ? parenStack.pop() === true : false;
      prev = ')';
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      prev = ch;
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
    if (ch === '\'' || ch === '"') {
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

function memberBaseBeforeBracket(tokens, openIndex) {
  let base = tokens[openIndex - 1];
  if (base && base.value === '?.') base = tokens[openIndex - 2];
  return base;
}

/**
 * 从表达式末尾（token 下标）往回判断这段表达式是否指向 mkdtemp/mkdtempSync 函数本身。
 * 只识别函数值：直接调用/apply 的结果是路径字符串，不算；.bind(...) 的返回值仍是函数。
 */
function sensitiveRef(tokens, end, aliases, depth = 0) {
  if (depth > 24 || end < 0 || end >= tokens.length) return null;
  const t = tokens[end];
  if (t.type === 'id') {
    // index 必须是源码字符偏移（tokenize 的 start 与 maskNonCode 保长后的原文对齐），供 addFinding 算行列。
    if (RAW_SET.has(t.value) || aliases.has(t.value)) return { index: t.start, name: t.value };
    return null;
  }
  if (isP(t, ']')) {
    const br = bracketPropertyAt(tokens, end);
    if (br && typeof br.value === 'string' && RAW_SET.has(br.value)) {
      if (isMemberBaseToken(memberBaseBeforeBracket(tokens, br.open))) {
        return { index: tokens[br.valueIndex].start, name: br.value };
      }
    }
    return null;
  }
  if (isP(t, ')')) {
    const open = findMatchingOpen(tokens, end);
    if (open < 0) return null;
    const calleeEnd = calleeEndBeforeParen(tokens, open);
    const meth = methodCallBefore(tokens, calleeEnd);
    if (meth) {
      if (meth.name === 'bind') return sensitiveRef(tokens, meth.receiverEnd, aliases, depth + 1);
      return null;
    }
    const before = tokens[calleeEnd];
    if (before && before.type === 'id' && before.value === 'function') return null;
    if (calleeEnd >= 0 && isCallCalleeToken(before)) return null;
    if (end - 1 >= open + 1) return sensitiveRef(tokens, end - 1, aliases, depth + 1);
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

function parseObjectPattern(tokens, open, close, aliases, outerSensitive) {
  for (const [s, e] of splitTopLevel(tokens, open + 1, close - 1, ',')) {
    if (s > e || isP(tokens[s], '...')) continue;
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
    const sensitive = outerSensitive || (typeof keyName === 'string' && RAW_SET.has(keyName));
    parseBindingRange(tokens, targetS, targetE, aliases, sensitive);
  }
}

function parseBindingRange(tokens, start, end, aliases, sensitive) {
  if (start > end) return;
  const t = tokens[start];
  if (isP(t, '...')) {
    parseBindingRange(tokens, start + 1, end, aliases, sensitive);
    return;
  }
  if (isP(t, '{')) {
    const close = findMatchingClose(tokens, start);
    if (close >= 0) parseObjectPattern(tokens, start, Math.min(close, end), aliases, sensitive);
    return;
  }
  if (isP(t, '[')) {
    const close = findMatchingClose(tokens, start);
    if (close < 0) return;
    for (const [s, e] of splitTopLevel(tokens, start + 1, Math.min(close, end) - 1, ',')) {
      parseBindingRange(tokens, s, e, aliases, sensitive);
    }
    return;
  }
  if (t.type === 'id' && sensitive) aliases.add(t.value);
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

function collectImportAliases(tokens, aliases) {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'id' || t.value !== 'import') continue;
    if (isP(tokens[i + 1], '(') || isP(tokens[i + 1], '.')) continue;
    let brace = -1;
    let fromSpec = null;
    for (let j = i + 1; j < tokens.length; j++) {
      const u = tokens[j];
      if (isP(u, ';')) break;
      if (isP(u, '{')) {
        brace = j;
        const close = findMatchingClose(tokens, j);
        if (close < 0) break;
        j = close;
        continue;
      }
      if (u.type === 'id' && u.value === 'from' && tokens[j + 1]?.type === 'string') {
        fromSpec = tokens[j + 1].value;
        break;
      }
      if (u.type === 'id' && (u.value === 'import' || u.value === 'export')) break;
    }
    if (brace < 0 || typeof fromSpec !== 'string' || !FS_MODULES.has(normalizeSpecifier(fromSpec))) continue;
    const close = findMatchingClose(tokens, brace);
    if (close < 0) continue;
    for (const [s, e] of splitTopLevel(tokens, brace + 1, close - 1, ',')) {
      if (s > e) continue;
      const imported = tokens[s];
      if (imported.type !== 'id' && imported.type !== 'string') continue;
      if (!RAW_SET.has(imported.value)) continue;
      let local = imported.value;
      if (s + 2 <= e && tokens[s + 1].type === 'id' && tokens[s + 1].value === 'as'
        && tokens[s + 2].type === 'id') local = tokens[s + 2].value;
      aliases.add(local);
    }
  }
}

function collectAssignmentAliases(tokens, aliases, source) {
  for (let eq = 0; eq < tokens.length; eq++) {
    if (!isP(tokens[eq], '=')) continue;
    const lhsEnd = eq - 1;
    if (lhsEnd < 0) continue;
    const rhsStart = eq + 1;
    const rhsEnd = findExpressionEnd(tokens, rhsStart, source);
    const lhsTok = tokens[lhsEnd];

    if (lhsTok.type === 'id') {
      const before = tokens[lhsEnd - 1];
      if (before && (before.value === '.' || before.value === '?.')) continue;
      if (rhsEnd >= rhsStart && sensitiveRef(tokens, rhsEnd, aliases)) aliases.add(lhsTok.value);
      continue;
    }

    if (isP(lhsTok, '}')) {
      const open = findMatchingOpen(tokens, lhsEnd);
      if (open >= 0) parseObjectPattern(tokens, open, lhsEnd, aliases, false);
      continue;
    }

    if (isP(lhsTok, ']')) {
      const open = findMatchingOpen(tokens, lhsEnd);
      if (open < 0) continue;
      const beforeOpen = tokens[open - 1];
      if (beforeOpen && (beforeOpen.value === '.' || beforeOpen.value === '?.')) continue;
      if (isMemberBaseToken(beforeOpen)) continue;
      const patElems = splitTopLevel(tokens, open + 1, lhsEnd - 1, ',');
      let valElems = null;
      if (rhsEnd >= rhsStart && isP(tokens[rhsStart], '[')
        && findMatchingClose(tokens, rhsStart) === rhsEnd) {
        valElems = splitTopLevel(tokens, rhsStart + 1, rhsEnd - 1, ',');
      }
      for (let k = 0; k < patElems.length; k++) {
        const [ps, pe] = patElems[k];
        if (ps > pe || isP(tokens[ps], '...')) continue;
        let sensitive = false;
        if (valElems && valElems[k] && valElems[k][0] <= valElems[k][1]) {
          sensitive = Boolean(sensitiveRef(tokens, valElems[k][1], aliases));
        }
        parseBindingRange(tokens, ps, pe, aliases, sensitive);
      }
    }
  }
}

function collectAliases(tokens, source) {
  const aliases = new Set();
  for (let round = 0; round < 64; round++) {
    const before = aliases.size;
    collectImportAliases(tokens, aliases);
    collectAssignmentAliases(tokens, aliases, source);
    if (aliases.size === before) break;
  }
  return aliases;
}

/**
 * 扫描一段源码里对 mkdtemp/mkdtempSync 的调用（直调、成员、可选链、下标、call/apply/
 * bind、解构与别名展开后）。
 * @returns {Array<{ name: string, line: number, column: number, index: number }>}
 */
export function scanSourceForTempDirCalls(source, filename = '<source>') {
  const codeWithStrings = maskNonCode(source, { keepStrings: true });
  const tokens = tokenize(codeWithStrings);
  const aliases = collectAliases(tokens, codeWithStrings);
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
        const receiver = sensitiveRef(tokens, meth.receiverEnd, aliases);
        if (receiver) { addFinding(receiver.index, receiver.name); continue; }
        // Reflect.apply(fs.mkdtempSync, fs, ['x'])：第一个实参是目标函数
        if (tokens[meth.receiverEnd]?.type === 'id' && tokens[meth.receiverEnd].value === 'Reflect') {
          const close = findMatchingClose(tokens, p);
          if (close > p) {
            const argEnd = close - 1;
            const firstComma = findTopLevelPunct(tokens, p + 1, argEnd, ',');
            const firstEnd = firstComma === -1 ? argEnd : firstComma - 1;
            if (firstEnd >= p + 1) {
              const target = sensitiveRef(tokens, firstEnd, aliases);
              if (target) addFinding(target.index, target.name);
            }
          }
        }
      }
      continue;
    }
    const tok = tokens[e];
    if (tok.type === 'id') {
      const prev = tokens[e - 1];
      if (prev && (prev.value === 'function' || (prev.value === '*' && tokens[e - 2]?.value === 'function'))) continue;
      const close = findMatchingClose(tokens, p);
      const after = close >= 0 ? tokens[close + 1] : null;
      if ((isP(prev, '{') || isP(prev, ',')) && isP(after, '{')) continue;  // 方法定义不是调用
    }
    const ref = sensitiveRef(tokens, e, aliases);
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
