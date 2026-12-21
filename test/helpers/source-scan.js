/**
 * 测试用源码扫描工具（host-p3 / host-p4 静态不变式共用）：
 * - stripComments：按词法去掉块注释与行注释后再查代码（注释里提到宿主术语不算访问）；
 *   用小型状态机跳过字符串/模板/正则字面量，避免把 `mind/*` 这类行注释或字面量里的 `/*` 当成块注释起点。
 * - jsFiles：递归列出目录下的 .js 文件。
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const stripComments = (source) => {
  let out = '';
  let i = 0;
  let last = '';
  let word = '';
  const regexKeywords = new Set([
    'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'yield', 'await', 'else', 'do',
  ]);
  const canStartRegex = () => last === '' || '([{=,:;!&|?+-*%^~<>'.includes(last) || regexKeywords.has(word);
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === '\\') {
          i += 1;
          if (i < source.length) { out += source[i]; i += 1; }
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      last = quote;
      word = '';
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      out += ch;
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const c = source[i];
        out += c;
        i += 1;
        if (c === '\\') {
          if (i < source.length) { out += source[i]; i += 1; }
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
      }
      while (i < source.length && /[a-z]/i.test(source[i])) { out += source[i]; i += 1; }
      last = '/';
      word = '';
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      last = ch;
      if (/[A-Za-z0-9_$]/.test(ch)) word += ch;
      else word = '';
    }
    i += 1;
  }
  return out;
};

export function jsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFiles(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}
