/**
 * remember 工具 schema 与 scope 提示契约：模型在 schema / 常驻提示里就能看到运行时硬闸，
 * 不靠被拒后的报错试错；批量 required 与 write() 校验严格对齐（不误伤 claim 别名）。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../src/index.js';
import { KINDS, SOURCE_TYPES } from '../src/memory.js';
import { REMEMBER_FIELDS } from '../src/skills.js';

const booted = [];

function boot() {
  for (const key of ['MIND_EMBED_ENDPOINT', 'MIND_EMBED_MODEL', 'MIND_EMBED_KEY']) delete process.env[key];
  process.env.MIND_INDEX_DB = ':memory:';
  delete process.env.MIND_POSTS_DIR;
  const tools = new Map();
  const sections = [];
  const effects = [];
  const ctx = {
    profileDir: '.',
    get(name) {
      if (name === 'systemPrompt') return { section(def) { sections.push(def); return () => {}; } };
      if (name === 'skills') return { get: async () => undefined };
      return undefined;
    },
    tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
    on() { return () => {}; },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    logger: { info() {}, warn() {} },
  };
  apply(ctx);
  const host = { tools, sections, effects };
  booted.push(host);
  return host;
}

after(async () => {
  for (const h of booted.reverse()) {
    for (const dispose of [...h.effects].reverse()) {
      try { await dispose?.(); } catch { /* 收尾清理不掩盖断言 */ }
    }
  }
});

const ROOT = { agent: { session: { id: 'schema-root', header: { id: 'schema-root' } } } };
const validItem = () => ({
  kind: 'fact', title: '光栅缓存上限', body: 'b', sourceType: 'verified',
  evidence: '实测退出码 0', ifWrong: '继续沿用旧上限', supports: [], scope: 'org',
});

test('remember schema：单条与批量的字段说明写清运行时硬闸，sourceType/supports 不再裸枚举', () => {
  const { tools } = boot();
  const schema = tools.get('remember').parameters;
  const single = schema.properties;
  const batch = schema.properties.items.items;
  const bp = batch.properties;

  assert.equal(schema.required?.length ?? 0, 0, '顶层保持单条/批量二选一不设 required');

  assert.match(single.sourceType.description ?? '', /user-stated/, '单条 sourceType 说明来源取值');
  assert.match(single.supports.description ?? '', /\[\]/, '单条 supports 说明可空数组');
  assert.match(single.scope.description ?? '', /org/);
  assert.match(single.scope.description ?? '', /通用偏好/);

  assert.deepEqual(batch.required, ['kind', 'sourceType', 'evidence', 'ifWrong', 'supports']);
  assert.equal(batch.required.includes('title'), false, '批量允许 claim 别名，required 不能强钉 title');
  assert.match(bp.title.description ?? '', /60/);
  assert.match(bp.title.description ?? '', /自包含/);
  assert.match(bp.evidence.description ?? '', /50/);
  assert.match(bp.sourceType.description ?? '', /user-stated/);
  assert.match(bp.ifWrong.description ?? '', /错/);
  assert.match(bp.supports.description ?? '', /\[\]/);
  assert.match(bp.scope.description ?? '', /通用偏好/);
  assert.deepEqual(bp.kind.enum, KINDS);
  assert.deepEqual(bp.sourceType.enum, SOURCE_TYPES);
});

test('remember schema：批量 required 与生产工具运行时校验逐字段一致，claim 别名可用', async () => {
  const { tools } = boot();
  const remember = tools.get('remember');
  const required = tools.get('remember').parameters.properties.items.items.required;

  for (const field of required) {
    const item = { ...validItem(), [field]: undefined };
    const r = await remember.execute({ items: [item] }, ROOT);
    assert.equal(r.results[0].ok, false, `批量缺 ${field} 运行时仍拒绝（schema required 不虚标）`);
  }

  const withClaim = validItem();
  withClaim.claim = withClaim.title;
  delete withClaim.title;
  const okAlias = await remember.execute({ items: [withClaim] }, ROOT);
  assert.equal(okAlias.results[0].ok, true, `claim 别名不被 schema 误杀：${okAlias.results[0].reason ?? ''}`);

  const tooLongEvidence = await remember.execute({
    items: [{ ...validItem(), title: '另一个独立标题', evidence: '证'.repeat(51) }],
  }, ROOT);
  assert.equal(tooLongEvidence.results[0].ok, false);
  assert.match(tooLongEvidence.results[0].reason, /50/);
});

test('偏好 scope 提示：REMEMBER_FIELDS 的 scope 行独立成条并引导通用偏好写 org，常驻提示同步下发', () => {
  const scopeLines = REMEMBER_FIELDS.split('\n').filter((l) => l.startsWith('- `scope`'));
  assert.equal(scopeLines.length, 1, 'REMEMBER_FIELDS 恰好一条独立 - `scope` 行');
  assert.match(scopeLines[0], /通用偏好/);
  assert.match(scopeLines[0], /preference/);

  const { sections } = boot();
  const extract = sections.find((s) => s.name === 'mind:extract').text({ agent: { session: { id: 's-root', header: {} } } });
  assert.ok(extract.split('\n').includes(scopeLines[0]), '常驻 mind:extract 按整行包含同一条 scope 规则');
});
