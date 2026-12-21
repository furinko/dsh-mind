/**
 * 临时目录防回归的静态扫描器（供 test/temp-dir-lifecycle.test.js 与负控使用）。
 *
 * 目标：test/*.test.js 不得直接调用 mkdtempSync/mkdtemp —— 包括成员调用（fs.mkdtempSync）、
 * import 重命名（import { mkdtempSync as mk } from 'node:fs'）、命名空间解构、
 * require/dynamic import 解构与二次赋值别名。注释、字符串、模板字面量文本、正则字面量不算调用。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const FS_MODULES = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises']);
const RAW_NAMES = ['mkdtempSync', 'mkdtemp'];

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

/**
 * 把注释/字符串/模板文本/正则字面量替换为空格，保持长度与换行不变，使调用扫描不被文本干扰。
 * keepStrings=true 时保留单/双引号字符串内容（用于解析 import 的模块路径），注释仍被抹掉。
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
  const templateBraces = [];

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
      const regexAllowed = prev === '' || REGEX_PREFIX_PUNCT.has(prev) || REGEX_PREFIX_KEYWORDS.has(prev);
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
      continue;
    }
    if (ch === '`') {
      blank(i, i + 1);
      i += 1;
      mode = 'template';
      prev = '';
      continue;
    }
    if (isIdStart(ch)) {
      const start = i;
      i += 1;
      while (i < n && isIdPart(chars[i])) i += 1;
      prev = chars.slice(start, i).join('');
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_.]/.test(chars[i])) i += 1;
      prev = 'number';
      continue;
    }
    if (ch === '{') {
      if (templateBraces.length) templateBraces[templateBraces.length - 1] += 1;
      prev = '{';
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraces.length) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          blank(i, i + 1);
          i += 1;
          mode = 'template';
          prev = '';
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
      prev = '}';
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) {
      prev = ch;
    }
    i += 1;
  }
  return out.join('');
}

function addBinding(clause, bindings) {
  const inner = clause.match(/\{([\s\S]*?)\}/);
  if (inner) {
    for (const part of inner[1].split(',')) {
      const m = part.trim().match(/^([A-Za-z_$][\w$]*)(?:\s*(?:as|:)\s*([A-Za-z_$][\w$]*))?$/);
      if (!m) continue;
      const imported = m[1];
      const local = m[2] ?? m[1];
      if (RAW_NAMES.includes(imported)) bindings.add(local);
    }
  }
}

function addDefaultAndNamespace(clause, namespaces, bindings) {
  const withoutNamed = clause.replace(/\{[\s\S]*?\}/g, ' ');
  const ns = withoutNamed.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
  if (ns) namespaces.add(ns[1]);
  const rest = withoutNamed.replace(/\*\s+as\s+[A-Za-z_$][\w$]*/, ' ').replace(/,/g, ' ').trim();
  if (/^[A-Za-z_$][\w$]*$/.test(rest)) namespaces.add(rest);
}

function collectSensitiveNames(source) {
  const codeWithStrings = maskNonCode(source, { keepStrings: true });
  const namespaces = new Set();
  const bindings = new Set(RAW_NAMES);

  // 静态 import ... from 'node:fs' / 'fs' / 'fs/promises'
  const staticImport = /\bimport\s+([^;]+?)\s+from\s+(['"])([^'"]+)\2/g;
  for (const m of codeWithStrings.matchAll(staticImport)) {
    if (!FS_MODULES.has(normalizeSpecifier(m[3]))) continue;
    addBinding(m[1], bindings);
    addDefaultAndNamespace(m[1], namespaces, bindings);
  }

  // const fs = require('node:fs') / const fs = await import('node:fs')
  const namespaceBinding = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:require\s*\(\s*(['"])([^'"]+)\2\s*\)|(?:await\s+)?import\s*\(\s*(['"])([^'"]+)\4\s*\))/g;
  for (const m of codeWithStrings.matchAll(namespaceBinding)) {
    const spec = m[3] ?? m[5];
    if (FS_MODULES.has(normalizeSpecifier(spec))) namespaces.add(m[1]);
  }

  // const { mkdtempSync: alias } = await import('node:fs') / require('node:fs') / <namespace>
  const destructure = /(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*(?:await\s+)?(?:import\s*\(\s*(['"])([^'"]+)\2\s*\)|require\s*\(\s*(['"])([^'"]+)\4\s*\)|([A-Za-z_$][\w$]*))/g;
  for (const m of codeWithStrings.matchAll(destructure)) {
    const spec = m[3] ?? m[5];
    const ns = m[6];
    if ((spec && FS_MODULES.has(normalizeSpecifier(spec))) || (ns && namespaces.has(ns))) addBinding(`{${m[1]}}`, bindings);
  }

  // 别名再赋值：const mk = mkdtempSync / const mk = fs.mkdtempSync / const mk = otherAlias
  const codeOnly = maskNonCode(source, { keepStrings: false });
  let changed = true;
  while (changed) {
    changed = false;
    const assign = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*((?:[A-Za-z_$][\w$]*\s*(?:\?\.|\.)\s*)?[A-Za-z_$][\w$]*)\s*(?![(\w$])/g;
    for (const m of codeOnly.matchAll(assign)) {
      const local = m[1];
      const rhs = m[2].split(/(?:\?\.|\.)/).pop();
      if (bindings.has(rhs) && !bindings.has(local)) {
        bindings.add(local);
        changed = true;
      }
    }
  }
  return bindings;
}

/**
 * 扫描一段源码里对 mkdtemp/mkdtempSync 的调用（直调、成员、别名展开后）。
 * @returns {Array<{ name: string, line: number, column: number, index: number }>}
 */
export function scanSourceForTempDirCalls(source, filename = '<source>') {
  const bindings = collectSensitiveNames(source);
  const codeOnly = maskNonCode(source, { keepStrings: false });
  const found = new Map();
  for (const name of bindings) {
    const isRaw = RAW_NAMES.includes(name);
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = isRaw
      ? new RegExp(`(?<![\\w$])${escaped}\\s*\\(`, 'g')
      : new RegExp(`(?<![\\w$.])${escaped}\\s*\\(`, 'g');
    for (const m of codeOnly.matchAll(re)) {
      const index = m.index ?? 0;
      if (found.has(index)) continue;
      const before = codeOnly.slice(0, index);
      const line = before.split('\n').length;
      const lastNl = before.lastIndexOf('\n');
      const column = index - lastNl;
      found.set(index, { name, line, column, index });
    }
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
