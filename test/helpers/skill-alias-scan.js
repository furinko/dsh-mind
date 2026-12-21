/**
 * host-p4 静态边界不变式用的「有限词法跟踪」：
 * 识别从宿主 skills 服务（env.get('skills') / env.get?.('skills') / host.getService('skills') /
 * getService('skills')）派生出的局部别名与解构绑定，并报告对 snapshot / get / resolve 的
 * 成员访问（含可选链、下标字符串）。输入必须是 stripComments 之后的 JS 源码。
 *
 * 这不是完整 JS 解析器：只做同一文件内、花括号作用域内的声明/赋值跟踪（const/let/var、
 * 简单赋值、对象解构）；不跟踪函数参数重命名、跨文件传递、数组/对象包装、计算属性名、
 * 模板插值内部表达式。它只负责把常见绕过形态变成静态断言能咬住的发现。
 */

export const SKILL_SERVICE_MEMBERS = new Set(['snapshot', 'get', 'resolve']);

const DECL_KEYWORDS = new Set(['const', 'let', 'var']);
const SOURCE_ROOTS = new Set(['env', 'host']);
const SOURCE_METHODS = new Set(['get', 'getService']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await', 'else', 'do',
]);
const EXPRESSION_CONTINUATIONS = new Set([
  '.', '?.', '[', '(', '+', '-', '*', '/', '%', '**', '&&', '||', '??', '?', ':',
  '==', '===', '!=', '!==', '<', '>', '<=', '>=', '&', '|', '^', '<<', '>>', '>>>', '=', ',',
]);
const EXPRESSION_CONTINUATION_KEYWORDS = new Set(['in', 'instanceof']);
const PUNCTUATORS = [
  '>>>=', '===', '!==', '>>>', '**=', '<<=', '>>=', '&&=', '||=', '??=', '...',
  '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>', '**',
].sort((a, b) => b.length - a.length);

const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
const isPunct = (token, value) => Boolean(token && token.type === 'punct' && token.value === value);

function canStartRegex(prev) {
  if (!prev) return true;
  if (prev.type === 'punct') return ![')', ']', '}', '++', '--'].includes(prev.value);
  return prev.type === 'ident' && REGEX_PREFIX_KEYWORDS.has(prev.value);
}

/** 把已去注释的源码切成足够做别名跟踪的 token 流（跳过字符串/模板/正则内部）。 */
export function tokenizeSource(code) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const push = (token) => tokens.push(token);
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (/\s/.test(ch)) { i += 1; continue; }
    const start = i;
    const startLine = line;
    if (ch === '/' && code[i + 1] === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = '';
      i += 1;
      while (i < code.length) {
        const c = code[i];
        if (c === '\\') {
          i += 1;
          if (i >= code.length) break;
          const esc = code[i];
          const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }[esc];
          if (simple !== undefined) value += simple;
          else if (esc === '\n') line += 1;
          else value += esc;
          i += 1;
          continue;
        }
        i += 1;
        if (c === quote) break;
        if (c === '\n') line += 1;
        value += c;
      }
      push({ type: 'string', value, raw: code.slice(start, i), start, end: i, line: startLine });
      continue;
    }
    if (ch === '`') {
      let rawBody = '';
      let hasInterpolation = false;
      i += 1;
      while (i < code.length) {
        const c = code[i];
        if (c === '\\') {
          rawBody += c;
          i += 1;
          if (i < code.length) {
            if (code[i] === '\n') line += 1;
            rawBody += code[i];
            i += 1;
          }
          continue;
        }
        if (c === '`') { i += 1; break; }
        if (c === '$' && code[i + 1] === '{') hasInterpolation = true;
        if (c === '\n') line += 1;
        rawBody += c;
        i += 1;
      }
      push({
        type: 'template', value: hasInterpolation ? null : rawBody, hasInterpolation,
        raw: code.slice(start, i), start, end: i, line: startLine,
      });
      continue;
    }
    if (isIdentStart(ch)) {
      i += 1;
      while (i < code.length && isIdentPart(code[i])) i += 1;
      push({ type: 'ident', value: code.slice(start, i), start, end: i, line: startLine });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < code.length && /[0-9A-Za-z_]/.test(code[i])) i += 1;
      if (code[i] === '.' && /[0-9]/.test(code[i + 1] ?? '')) {
        i += 1;
        while (i < code.length && /[0-9A-Za-z_]/.test(code[i])) i += 1;
      }
      push({ type: 'number', value: code.slice(start, i), start, end: i, line: startLine });
      continue;
    }
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      let j = i + 1;
      let inClass = false;
      while (j < code.length) {
        const c = code[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { j += 1; break; }
        j += 1;
      }
      while (j < code.length && /[a-z]/i.test(code[j])) j += 1;
      push({ type: 'regex', value: code.slice(start, j), start, end: j, line: startLine });
      i = j;
      continue;
    }
    const punct = PUNCTUATORS.find((p) => code.startsWith(p, i)) ?? ch;
    push({ type: 'punct', value: punct, start, end: i + punct.length, line: startLine });
    i += punct.length;
  }
  return tokens;
}

function computeScopes(tokens) {
  const scopeAt = new Array(tokens.length);
  const parent = new Map([[0, null]]);
  const stack = [0];
  let nextId = 1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], '{')) {
      const id = nextId;
      nextId += 1;
      parent.set(id, stack[stack.length - 1]);
      stack.push(id);
      scopeAt[i] = id;
    } else if (isPunct(tokens[i], '}')) {
      scopeAt[i] = stack[stack.length - 1];
      if (stack.length > 1) stack.pop();
    } else {
      scopeAt[i] = stack[stack.length - 1];
    }
  }
  return { scopeAt, parent };
}

function createBindings(scopeAt, parent) {
  const byScope = new Map();
  const add = (scopeId, name, index, alias, kind) => {
    let scope = byScope.get(scopeId);
    if (!scope) { scope = new Map(); byScope.set(scopeId, scope); }
    let list = scope.get(name);
    if (!list) { list = []; scope.set(name, list); }
    list.push({ index, alias, kind });
  };
  const lookup = (name, index) => {
    let scopeId = scopeAt[index];
    while (scopeId !== undefined && scopeId !== null) {
      const list = byScope.get(scopeId)?.get(name);
      if (list) {
        for (let k = list.length - 1; k >= 0; k -= 1) {
          if (list[k].index <= index) return list[k];
        }
      }
      scopeId = parent.get(scopeId);
    }
    return null;
  };
  return { add, lookup };
}

function findMatching(tokens, openIndex, open, close) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], open)) depth += 1;
    else if (isPunct(tokens[i], close)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function canEndExpression(token) {
  if (!token) return false;
  if (token.type === 'ident' || token.type === 'string' || token.type === 'template'
    || token.type === 'number' || token.type === 'regex') {
    return !['return', 'throw', 'typeof', 'delete', 'void', 'new', 'yield', 'await', 'case', 'else', 'do', 'in', 'of'].includes(token.value);
  }
  return token.type === 'punct' && [')', ']', '}', '++', '--'].includes(token.value);
}

function continuesExpression(token) {
  if (!token) return false;
  if (token.type === 'template') return true;
  if (token.type === 'punct') return EXPRESSION_CONTINUATIONS.has(token.value);
  return token.type === 'ident' && EXPRESSION_CONTINUATION_KEYWORDS.has(token.value);
}

function findInitializerEnd(tokens, start) {
  let depth = 0;
  for (let j = start; j < tokens.length; j += 1) {
    const token = tokens[j];
    if (token.type === 'punct') {
      if (token.value === '(' || token.value === '[' || token.value === '{') { depth += 1; continue; }
      if (token.value === ')' || token.value === ']' || token.value === '}') {
        if (depth === 0) return j;
        depth -= 1;
        continue;
      }
      if (depth === 0 && (token.value === ';' || token.value === ',')) return j;
    }
    if (depth === 0 && j > start && token.line > tokens[j - 1].line
      && canEndExpression(tokens[j - 1]) && !continuesExpression(token)) {
      return j;
    }
  }
  return tokens.length;
}

function matchSkillsCall(tokens, pos) {
  let p = pos;
  if (isPunct(tokens[p], '?.')) p += 1;
  if (!isPunct(tokens[p], '(')) return -1;
  const arg = tokens[p + 1];
  if (!arg || (arg.type !== 'string' && arg.type !== 'template')) return -1;
  if (arg.type === 'template' && arg.hasInterpolation) return -1;
  if (arg.value !== 'skills' || !isPunct(tokens[p + 2], ')')) return -1;
  return p + 3;
}

/** 从 start 起匹配技能服务来源调用，返回调用结束后的 token 下标；不匹配返回 -1。 */
function matchSkillSource(tokens, start) {
  const first = tokens[start];
  if (!first || first.type !== 'ident') return -1;
  if (first.value === 'getService') {
    const end = matchSkillsCall(tokens, start + 1);
    if (end !== -1) return end;
  }
  if (!SOURCE_ROOTS.has(first.value)) return -1;
  let pos = start + 1;
  while (isPunct(tokens[pos], '.') || isPunct(tokens[pos], '?.')) {
    const prop = tokens[pos + 1];
    if (!prop || prop.type !== 'ident') return -1;
    if (SOURCE_METHODS.has(prop.value)) {
      const end = matchSkillsCall(tokens, pos + 2);
      if (end !== -1) return end;
    }
    pos += 2;
  }
  return -1;
}

function stripOuterParens(tokens, start, end) {
  let s = start;
  let e = end;
  while (s < e && isPunct(tokens[s], '(')) {
    let depth = 0;
    let match = -1;
    for (let k = s; k < e; k += 1) {
      if (isPunct(tokens[k], '(')) depth += 1;
      else if (isPunct(tokens[k], ')')) {
        depth -= 1;
        if (depth === 0) { match = k; break; }
      }
    }
    if (match !== e - 1) break;
    s += 1;
    e -= 1;
  }
  return { start: s, end: e };
}

function classifySkillAliasRhs(tokens, rawStart, rawEnd, lookup) {
  const { start, end } = stripOuterParens(tokens, rawStart, rawEnd);
  if (start >= end) return false;
  const first = tokens[start];
  const sourceEnd = matchSkillSource(tokens, start);
  if (sourceEnd !== -1 && sourceEnd <= end) {
    if (sourceEnd === end) return true;
    const next = tokens[sourceEnd];
    if (isPunct(next, '??') || isPunct(next, '||')) return true;
    if (next.line > tokens[sourceEnd - 1].line && !continuesExpression(next)) return true;
    return false;
  }
  if (first.type !== 'ident') return false;
  const binding = lookup(first.value, start);
  if (!binding?.alias) return false;
  if (start + 1 === end) return true;
  const next = tokens[start + 1];
  if (isPunct(next, '??') || isPunct(next, '||')) return true;
  if (next.line > first.line && !continuesExpression(next)) return true;
  return false;
}

function patternProperties(tokens, open, close) {
  const segments = [];
  let depth = 0;
  let segStart = open + 1;
  for (let k = open + 1; k < close; k += 1) {
    const token = tokens[k];
    if (token.type !== 'punct') continue;
    if (token.value === '{' || token.value === '[' || token.value === '(') depth += 1;
    else if (token.value === '}' || token.value === ']' || token.value === ')') depth -= 1;
    else if (token.value === ',' && depth === 0) {
      segments.push([segStart, k]);
      segStart = k + 1;
    }
  }
  if (segStart < close) segments.push([segStart, close]);
  const props = [];
  for (const [segStartIdx] of segments) {
    let k = segStartIdx;
    if (isPunct(tokens[k], '...')) continue;
    const keyTok = tokens[k];
    if (!keyTok || (keyTok.type !== 'ident' && keyTok.type !== 'string')) continue;
    let localName = keyTok.value;
    if (isPunct(tokens[k + 1], ':')) {
      const localTok = tokens[k + 2];
      localName = localTok?.type === 'ident' ? localTok.value : null;
    }
    props.push({ propName: keyTok.value, localName, index: keyTok.start });
  }
  return props;
}

function isPropertyKeyToken(token) {
  return Boolean(token) && (token.type === 'string' || (token.type === 'template' && !token.hasInterpolation));
}

/**
 * 分析已去注释源码，返回有限跟踪命中的深层形状：
 * - skill-source-destructure：从技能服务来源（或已跟踪别名）解构 snapshot/get/resolve
 * - skill-alias-member：已跟踪别名经 . / ?. 读取 snapshot/get/resolve
 * - skill-alias-index：已跟踪别名经下标字符串读取 snapshot/get/resolve
 */
export function analyzeSkillAliasShapes(code) {
  const tokens = tokenizeSource(code);
  const { scopeAt, parent } = computeScopes(tokens);
  const bindings = createBindings(scopeAt, parent);
  const findings = [];
  const lookup = bindings.lookup;

  // Pass A1：const/let/var 声明（简单标识符 + 对象解构 + 多个 declarator）。
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident' || !DECL_KEYWORDS.has(token.value)) continue;
    const prev = tokens[i - 1];
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
    const declScope = scopeAt[i];
    let j = i + 1;
    while (j < tokens.length) {
      if (isPunct(tokens[j], '{')) {
        const close = findMatching(tokens, j, '{', '}');
        if (close === -1) break;
        const next = tokens[close + 1];
        const props = patternProperties(tokens, j, close);
        if (isPunct(next, '=')) {
          const rhsStart = close + 2;
          const rhsEnd = findInitializerEnd(tokens, rhsStart);
          const derived = classifySkillAliasRhs(tokens, rhsStart, rhsEnd, lookup);
          for (const prop of props) {
            if (derived && SKILL_SERVICE_MEMBERS.has(prop.propName)) {
              findings.push({ rule: 'skill-source-destructure', index: prop.index, match: prop.propName });
            }
            if (prop.localName) bindings.add(declScope, prop.localName, i, false, 'destructure');
          }
          j = rhsEnd;
        } else {
          for (const prop of props) {
            if (prop.localName) bindings.add(declScope, prop.localName, i, false, 'pattern');
          }
          j = close + 1;
        }
      } else if (tokens[j]?.type === 'ident') {
        const name = tokens[j].value;
        if (isPunct(tokens[j + 1], '=')) {
          const rhsStart = j + 2;
          const rhsEnd = findInitializerEnd(tokens, rhsStart);
          const derived = classifySkillAliasRhs(tokens, rhsStart, rhsEnd, lookup);
          bindings.add(declScope, name, i, derived, 'decl');
          j = rhsEnd;
        } else {
          bindings.add(declScope, name, i, false, 'decl');
          j += 1;
        }
      } else if (isPunct(tokens[j], '[')) {
        const close = findMatching(tokens, j, '[', ']');
        if (close === -1) break;
        if (isPunct(tokens[close + 1], '=')) j = findInitializerEnd(tokens, close + 2);
        else j = close + 1;
      } else {
        break;
      }
      if (isPunct(tokens[j], ',')) { j += 1; continue; }
      break;
    }
  }

  // Pass A2：简单赋值；只更新已有绑定或语句起始的派生赋值，用于 let 后赋值与别名失效。
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident' || !isPunct(tokens[i + 1], '=')) continue;
    const prev = tokens[i - 1];
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
    if (prev && prev.type === 'ident' && DECL_KEYWORDS.has(prev.value)) continue;
    if (prev && prev.type === 'ident' && SOURCE_ROOTS.has(prev.value)) continue;
    const existing = lookup(token.value, i);
    const atStatementBoundary = !prev || (prev.type === 'punct' && [';', '{', '}'].includes(prev.value));
    if (!existing && !atStatementBoundary) continue;
    const rhsStart = i + 2;
    const rhsEnd = findInitializerEnd(tokens, rhsStart);
    const derived = classifySkillAliasRhs(tokens, rhsStart, rhsEnd, lookup);
    if (existing || derived) bindings.add(scopeAt[i], token.value, i, derived, 'assign');
  }

  // Pass A3：无声明的解构赋值，例如 `({ snapshot } = env.get('skills'))`。
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isPunct(tokens[i], '{')) continue;
    const prev = tokens[i - 1];
    if (prev && prev.type === 'ident' && DECL_KEYWORDS.has(prev.value)) continue;
    const close = findMatching(tokens, i, '{', '}');
    if (close === -1 || !isPunct(tokens[close + 1], '=')) continue;
    const rhsStart = close + 2;
    const rhsEnd = findInitializerEnd(tokens, rhsStart);
    if (!classifySkillAliasRhs(tokens, rhsStart, rhsEnd, lookup)) continue;
    for (const prop of patternProperties(tokens, i, close)) {
      if (SKILL_SERVICE_MEMBERS.has(prop.propName)) {
        findings.push({ rule: 'skill-source-destructure', index: prop.index, match: prop.propName });
      }
    }
  }

  // Pass B：对已跟踪别名检查 . / ?. / 下标字符串成员访问。
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident') continue;
    const prev = tokens[i - 1];
    if (prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) continue;
    const binding = lookup(token.value, i);
    if (!binding?.alias) continue;
    const chain = tokens[i + 1];
    if (isPunct(chain, '.') || isPunct(chain, '?.')) {
      const member = tokens[i + 2];
      if (member?.type === 'ident' && SKILL_SERVICE_MEMBERS.has(member.value)) {
        findings.push({ rule: 'skill-alias-member', index: token.start, match: `${token.value}${chain.value}${member.value}` });
        continue;
      }
      if (isPunct(chain, '?.') && isPunct(tokens[i + 2], '[')) {
        const key = tokens[i + 3];
        if (isPropertyKeyToken(key) && SKILL_SERVICE_MEMBERS.has(key.value) && isPunct(tokens[i + 4], ']')) {
          findings.push({ rule: 'skill-alias-index', index: token.start, match: `${token.value}?.[${key.raw}]` });
        }
      }
    } else if (isPunct(chain, '[')) {
      const key = tokens[i + 2];
      if (isPropertyKeyToken(key) && SKILL_SERVICE_MEMBERS.has(key.value) && isPunct(tokens[i + 3], ']')) {
        findings.push({ rule: 'skill-alias-index', index: token.start, match: `${token.value}[${key.raw}]` });
      }
    }
  }
  return findings;
}
