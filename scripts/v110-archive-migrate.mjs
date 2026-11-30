/**
 * ✅ **已执行（2026-11-30，提交 0ae4a1b）**：v1.10 档案已全部收拢到 `docs/归档/v1.10/`。
 * 保留本脚本只为追溯“当时怎么搬的、哪些引用被改了”——**不要再跑它**：源路径已不存在，
 * 虽然它会逐个 `跳过（不存在）`，但那是擦边；重跑前先 `git show 0ae4a1b` 看结果。
 *
 * 规则（也适用于以后同类搬迁）：
 *  1) Markdown 相对链接 —— 只改“按旧位置解析确实存在”的；
 *  2) 代码跨度（反引号）里的仓库内路径 —— 只改“以旧根开头、且现在确实存在”的；
 *  3) 裸写路径与 `C:/…` 绝对路径一律不动（多是叙述，盲改会改坏）。
 *
 * 用法：node scripts/v110-archive-migrate.mjs <仓库根>            （dry-run 统计）
 *       node scripts/v110-archive-migrate.mjs <仓库根> --write    （执行）
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync, readdirSync } from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";

const root = process.argv[2];
const WRITE = process.argv.includes("--write");
const MARK = "2026-11-30";

// 旧的顶层位置 → 新的顶层位置（前缀映射，按最长优先）
const DIR_MOVES = [
  ["archived/v1.10", "docs/归档/v1.10"],
  [".recovery", "docs/归档/v1.10/__recovery"],
  ["ops", "docs/归档/v1.10/__ops"],
  ["docs/design", "docs/归档/v1.10/design"],
];
const FILE_MOVES = [
  ["DESIGN-MAP.md", "docs/归档/v1.10/DESIGN-MAP.md"],
  ["INTERFACES.md", "docs/归档/v1.10/INTERFACES.md"],
  ["ARCHITECTURE.md", "docs/归档/v1.10/ARCHITECTURE.md"],
];
// 正文里裸写的旧路径前缀（不带 ./ 的）
const TEXT_ROOTS = ["archived/v1.10", ".recovery", "ops/", "docs/design", "DESIGN-MAP.md", "INTERFACES.md", "ARCHITECTURE.md"];

const toNew = (rel) => {
  for (const [from, to] of FILE_MOVES) if (rel === from) return to;
  for (const [from, to] of DIR_MOVES) if (rel === from || rel.startsWith(from + "/")) return to + rel.slice(from.length);
  return null;
};

/** 改写一段 Markdown 文本；返回 { text, nLinks, nText } */
function rewrite(text, fileAbs) {
  const dirAbs = path.dirname(fileAbs);
  const relOf = (abs) => path.relative(root, abs).split(path.sep).join("/");
  let nLinks = 0, nText = 0;

  // ---- 1) Markdown 链接 ----
  text = text.replace(/\]\(<?([^)<>\s]+)>?\)/g, (whole, target) => {
    if (!/^[./]/.test(target) || /^(https?:|mailto:)/.test(target)) return whole;
    const hash = target.includes("#") ? "#" + target.split("#").slice(1).join("#") : "";
    const clean = target.split("#")[0];
    if (!clean) return whole;
    const abs = path.resolve(dirAbs, decodeURIComponent(clean));
    const rel = relOf(abs);
    const moved = toNew(rel);
    if (!moved) return whole;
    const newAbs = path.join(root, moved);
    let r = path.relative(dirAbs, newAbs).split(path.sep).join("/");
    if (!r.startsWith(".")) r = "./" + r;
    nLinks++;
    return `](${encodeURI ? r : r}${hash})`;
  });

  // ---- 2) 正文里的旧路径串（反引号内或裸写） ----
  // 只改“代码跨度（反引号）内部的整条路径”，且必须能按**仓库根**解析成真实文件；
  // 裸写和绝对路径（C:/…/legacy/ops/）都可能只是叙述，模糊匹配会把它们改坏。
  text = text.replace(/`([^`\n]+)`/g, (whole, inside) => {
    const lead = inside.match(/^[^A-Za-z._/]*/)[0];
    const tail = inside.match(/[^A-Za-z0-9._/#-]*$/)[0];
    const core = inside.slice(lead.length, inside.length - tail.length);
    if (!core) return whole;
    const moved = toNew(core.replace(/\/$/, ""));
    if (!moved) return whole;
    const abs = path.join(root, core.replace(/\/$/, ""));
    if (!existsSync(abs)) return whole;          // 只认“现在确实存在”的仓库内路径
    nText++;
    return "`" + lead + moved + (core.endsWith("/") ? "/" : "") + tail + "`";
  });
  return { text, nLinks, nText };
}

// ---- 收集要改的文件 ----
const files = execSync("git ls-files", { cwd: root, encoding: "utf8" })
  .split("\n").filter(Boolean).filter((f) => /\.(md|js|mjs|json|yml|yaml|txt|html)$/i.test(f))
  .filter((f) => existsSync(path.join(root, f)));

let sumLinks = 0, sumText = 0, touched = 0;
const plan = [];
for (const f of files) {
  const abs = path.join(root, f);
  const before = readFileSync(abs, "utf8");
  const { text, nLinks, nText } = rewrite(before, abs);
  if (nLinks || nText) {
    touched++; sumLinks += nLinks; sumText += nText;
    plan.push({ f, nLinks, nText });
    if (WRITE && text !== before) writeFileSync(abs, text, "utf8");
  }
}
console.log(`文件扫描 ${files.length} 个，有引用需改 ${touched} 个：链接 ${sumLinks} 处，正文路径 ${sumText} 处`);
for (const p of plan.slice(0, 25)) console.log(`  ${p.nLinks}\t${p.nText}\t${p.f}`);
if (plan.length > 25) console.log(`  …另有 ${plan.length - 25} 个`);

if (!WRITE) { console.log("（dry-run：未写文件、未移动）"); process.exit(0); }

// ---- 移动目录与文件 ----
const moved = [];
for (const [from, to] of DIR_MOVES) {
  const a = path.join(root, from), b = path.join(root, to);
  if (!existsSync(a)) { console.log(`跳过（不存在）：${from}`); continue; }
  mkdirSync(path.dirname(b), { recursive: true });
  renameSync(a, b); moved.push(`${from} -> ${to}`);
}
for (const [from, to] of FILE_MOVES) {
  const a = path.join(root, from), b = path.join(root, to);
  if (!existsSync(a)) { console.log(`跳过（不存在）：${from}`); continue; }
  mkdirSync(path.dirname(b), { recursive: true });
  renameSync(a, b); moved.push(`${from} -> ${to}`);
}
console.log("已移动：\n  " + moved.join("\n  "));
