/**
 * 无 I/O 的版本化工作物协议。只构造 intent 参数、比对字段，不派发、不读库、
 * 不授予权限。调用者须亲自执行授权的 intent show，不能信任外部转述的 JSON；
 * 产物定位由可信适配器独立推导，不能把回执中的 ref 当成可执行命令或读文件入口。
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const marker = 'work/1 ';
const keys = ['project', 'seat', 'operation', 'subject', 'version', 'revision', 'sha256'];
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
function requireMatch(ok) {
  if (!ok) throw new Error('工作物版本、责任席位或交卷回执不匹配');
}

function normalize(input) {
  requireMatch(input && Object.keys(input).length === keys.length && digest(input.sha256));
  const out = {};
  for (const key of keys) {
    const id = input[key];
    requireMatch(Object.hasOwn(input, key) && typeof id === 'string' && /^[\p{L}\p{N}_:-]{1,160}$/u.test(id));
    out[key] = id;
  }
  return out;
}

/** 只解析协议头，后续必须使用可信模板重建整个 order 再检查回执。 */
export function readTarget(criteria) {
  requireMatch(typeof criteria === 'string' && criteria.startsWith(marker));
  return normalize(JSON.parse(criteria.split('\n', 1)[0].slice(marker.length)));
}

/** 标题、作业说明来自项目固定模板，不从工作物内容或回执复制。 */
export function workOrder(input, title, instructions) {
  const target = normalize(input);
  requireMatch(typeof title === 'string' && title.trim() && typeof instructions === 'string' && instructions.trim());
  const criteria = `${marker}${JSON.stringify(target)}\n${instructions.trim()}`;
  const open = { action:'open', project_id:target.project, title:title.trim(), criteria };
  return { open, seatId:target.seat };
}

/** ref 是项目生成的相对文件定位；工作物摘要与任务及版本共同进入提交结果。 */
export function workSubmission(order, id, artifact) {
  requireMatch(typeof id === 'string' && /^t-[1-9]\d{0,15}$/.test(id));
  const { ref, sha256 } = artifact;
  requireMatch(digest(sha256) && typeof ref === 'string' && ref.length <= 240 &&
    ref.split('/').every(part => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part)));
  const key = createHash('sha256').update(order.open.criteria).digest('hex');
  return { action:'submit', id, result:`${marker}${id} ${key} ${sha256}`, artifacts:[{kind:'file', ref}] };
}

/** 只接收本次未裁决的责任席位交卷；负责人汇总和凭据备路不能证明独立执笔。 */
export function checkReceipt(order, show, artifact) {
  requireMatch(show?.ok === true && show.action === 'show' && show.state === 'submitted' && show.blocked === false &&
    show.project === order.open.project_id && show.title === order.open.title && show.criteria === order.open.criteria &&
    show.seat === order.seatId && ['session','seat'].includes(show.submitAuth) && Array.isArray(show.attempts));
  const expected = workSubmission(order, show.id, artifact);
  const latest = show.attempts.at(-1);
  requireMatch(latest && latest.attempt === show.attempts.length && latest.verdict === null &&
    latest.submitAuth === show.submitAuth && [show, latest].every(row => row.result === expected.result &&
      isDeepStrictEqual(row.artifacts, expected.artifacts)));
  return { id:show.id, attempt:latest.attempt, seat:show.seat };
}
