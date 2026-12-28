import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openIndex } from '../src/db.js';
import { createPersonaSettings, resolvePersonaIdForSeat } from '../src/persona-settings.js';
import { BUILTIN_AVATAR_PRESETS, BUILTIN_PERSONA_PRESETS } from '../src/persona-presets.js';
import { executeBoardAction } from '../src/board-actions.js';
import { registerAvatarRoute, AVATAR_ROUTE_PATH } from '../src/board.js';
import { createTempDir } from './helpers/temp-dir.js';

const PNG_BUF = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const WEBP_BUF = Buffer.concat([Buffer.from('RIFF', 'ascii'), Buffer.from([64, 0, 0, 0]), Buffer.from('WEBP', 'ascii'), Buffer.alloc(32, 3)]);
const ROOT_ARGS = { agent: { session: { id: 'root-1', header: {} } } };
const SUB_ARGS = { agent: { session: { id: 'sub-1', header: { origin: 'subagent' } } } };

function memDb() { return openIndex(':memory:'); }

function tmpAvatarsDir() {
  const dir = join(createTempDir('mind-ps-avatars-'), 'private', 'avatars');
  return dir;
}

test('默认设置零挂载且持久化重开一致；内置预设只作为可选模板', () => {
  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    const cfg = ps.getConfigPayload();
    assert.deepEqual(cfg.modelRules, []);
    assert.deepEqual(cfg.seatBindings, {});
    assert.equal(cfg.leadPersona.enabled, false);
    assert.deepEqual(cfg.userCards, []);
    assert.deepEqual(cfg.cardAvatarOverrides, {});
    assert.equal(cfg.userAvatarId, null);
    assert.equal(cfg.presets.length, BUILTIN_PERSONA_PRESETS.length);

    ps.saveUserCard({ id: 'u-keep', name: '持久卡', shortStyle: '短句', stylePrompt: '长句' });
    ps.saveMounts({ modelRules: [{ keyword: 'TestProv', personaId: 'u-keep' }] });
    ps.saveLeadPersona({ enabled: true, mode: 'fixed', personaId: 'u-keep', personaMode: 'light' });

    // 新实例重开（模拟插件重载）：数据从 b_mind_settings 恢复；keyword 已小写规整
    const ps2 = createPersonaSettings(db);
    assert.equal(ps2.getConfigPayload().userCards.length, 1);
    assert.deepEqual(ps2.getConfigPayload().modelRules, [{ keyword: 'testprov', personaId: 'u-keep' }]);
    assert.equal(ps2.getConfigPayload().leadPersona.enabled, true);
    assert.equal(ps2.getConfigPayload().leadPersona.personaMode, 'light');
  } finally { db.close(); }
});

test('resolvePersonaIdForSeat 与 saveMounts 校验：手动锁 > 席位绑定 > 模型规则 > general', () => {
  const ids = new Set(['general', 'card-a', 'card-b']);
  const base = {
    model: { provider: 'p', model: 'deepseek-x' },
    modelRules: [{ keyword: 'deepseek', personaId: 'card-a' }, { keyword: 'gpt', personaId: 'card-b' }],
    seatBindings: { s1: 'card-b' },
    validIds: ids,
  };
  assert.equal(resolvePersonaIdForSeat({ ...base, manualOverride: 'general', seatId: 's1' }), 'general');
  assert.equal(resolvePersonaIdForSeat({ ...base, manualOverride: null, seatId: 's1' }), 'card-b');
  assert.equal(resolvePersonaIdForSeat({ ...base, manualOverride: 'deleted', seatId: 's1' }), 'card-b', '失效手动锁跳过走席位绑定');
  assert.equal(resolvePersonaIdForSeat({ ...base, manualOverride: null, seatId: 's2' }), 'card-a');
  assert.equal(resolvePersonaIdForSeat({ ...base, manualOverride: null, seatId: 's2', model: 'GPT-6' }), 'card-b');
  assert.equal(resolvePersonaIdForSeat({ ...base, model: 'unknown', seatId: 'other' }), 'general');

  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    ps.saveUserCard({ id: 'card-a', name: '甲', stylePrompt: 'a' });
    assert.equal(ps.saveMounts({ modelRules: [{ keyword: 'x', personaId: 'no-such' }] }).ok, false);
    assert.deepEqual(ps.getConfigPayload().modelRules, [], '非法规则被拒且不改旧值');
    assert.equal(ps.saveMounts({ seatBindings: { s1: 'no-such' } }).ok, false);
    assert.equal(ps.saveMounts({ modelRules: [{ keyword: '', personaId: 'card-a' }, { keyword: 'ok', personaId: 'card-a' }] }).ok, true);
    assert.deepEqual(ps.getConfigPayload().modelRules, [{ keyword: 'ok', personaId: 'card-a' }], '空关键词规则被过滤');
  } finally { db.close(); }
});

test('Lead 人设 prompt：默认关闭不注入；开启仅根会话注入且带岗位/工具/工单豁免护栏，改设置下一轮即生效', () => {
  const db = memDb();
  try {
    const ps = createPersonaSettings(db, { getLeadModelInfo: () => ({ provider: 'p', model: 'deepseek-v4' }) });
    ps.saveUserCard({ id: 'lead-card', name: '星夜旅人', shortStyle: '简短陪伴语气', stylePrompt: '温柔清透的完整陪伴风格段' });
    const rootCtx = (origin = undefined, modelSelection = null) => ({
      agent: { session: { id: 's-lead', header: origin ? { origin } : {} }, model: { current: () => ({ provider: 'p', model: 'deepseek-v4' }) } },
      ...(modelSelection ? { modelSelection } : {}),
    });
    const isRoot = (c) => c?.agent?.session?.header?.origin !== 'subagent';

    assert.equal(ps.leadPromptForContext(rootCtx(), isRoot), '', '默认关闭返回空串');

    assert.equal(ps.saveLeadPersona({ enabled: true, mode: 'fixed', personaId: 'lead-card', personaMode: 'medium' }).ok, true);
    const out = ps.leadPromptForContext(rootCtx(), isRoot);
    assert.match(out, /星夜旅人/);
    assert.match(out, /温柔清透的完整陪伴风格段/);
    for (const kw of ['花名', '岗位', '工单', '工具', '代码', 'JSON', '优先级']) {
      assert.ok(out.includes(kw), `护栏文本应含「${kw}」`);
    }
    assert.equal(ps.leadPromptForContext(rootCtx('subagent'), isRoot), '', '子会话 origin=subagent 绝不注入');
    assert.equal(ps.leadPromptForContext(rootCtx(), () => false), '', '非根会话绝不注入');

    // 切 light 浓度同一实例立即生效
    ps.saveLeadPersona({ personaMode: 'light' });
    const lightOut = ps.leadPromptForContext(rootCtx(), isRoot);
    assert.ok(lightOut.includes('简短陪伴语气') && !lightOut.includes('完整陪伴风格段'));

    // 改 follow-model：无模型规则时返回空；挂上规则后按 context.modelSelection 匹配
    ps.saveLeadPersona({ mode: 'follow-model', personaMode: 'medium' });
    assert.equal(ps.leadPromptForContext(rootCtx(), isRoot), '', 'follow-model 无规则时不擅自套人设');
    ps.saveMounts({ modelRules: [{ keyword: 'deepseek', personaId: 'lead-card' }] });
    assert.ok(ps.leadPromptForContext(rootCtx(), isRoot).includes('温柔清透'));
    assert.equal(ps.leadPromptForContext(rootCtx(undefined, { provider: 'p', model: 'claude-9' }), isRoot), '', '按 context.modelSelection 当前轮模型匹配');

    // 开启后又关闭：即便模型规则仍能命中，关闭开关也必须立即阻断注入
    ps.saveLeadPersona({ enabled: false });
    assert.equal(ps.leadPromptForContext(rootCtx(), isRoot), '', '关闭开关在模型规则命中时同样不注入');
    assert.equal(ps.badgePayload({ sessionId: 's-lead' }).enabled, false);
    ps.saveLeadPersona({ enabled: true });

    // badge 字段形状
    const badge = ps.badgePayload({ sessionId: 's-lead' });
    assert.equal(badge.ok, true);
    assert.equal(badge.enabled, true);
    assert.equal(badge.effectivePersonaId, 'lead-card');
    assert.equal(badge.name, '星夜旅人');
  } finally { db.close(); }
});

test('自建卡保存冲突校验、编辑更新与删除时全链路引用清理（含群成员 persona_override）', () => {
  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    assert.equal(ps.saveUserCard({ id: 'deepseek-fish', name: '撞预设', stylePrompt: 'x' }).ok, false);
    assert.equal(ps.saveUserCard({ id: 'general', name: '撞通用', stylePrompt: 'x' }).ok, false);
    assert.equal(ps.saveUserCard({ id: 'bad id with space', name: '坏', stylePrompt: 'x' }).ok, false);
    assert.equal(ps.deleteUserCard('deepseek-fish').ok, false, '内置预设不可删');

    assert.equal(ps.saveUserCard({ id: 'my-c', name: '我的甲', stylePrompt: '初版风格' }).ok, true);
    ps.saveUserCard({ id: 'my-c', name: '我的甲改', stylePrompt: '二版风格' });
    assert.equal(ps.getConfigPayload().userCards.length, 1);
    assert.equal(ps.getConfigPayload().userCards[0].name, '我的甲改');

    ps.saveMounts({ modelRules: [{ keyword: 'foo', personaId: 'my-c' }], seatBindings: { s1: 'my-c' } });
    ps.saveLeadPersona({ enabled: true, mode: 'fixed', personaId: 'my-c' });
    db.exec(`INSERT INTO b_group_members(project_id,seat_id,session_id,last_seen_seq,enabled,persona_override,updated_at)
      VALUES('p','s1','sess-1',0,1,'my-c',1)`);

    assert.equal(ps.deleteUserCard('my-c').ok, true);
    const cfg = ps.getConfigPayload();
    assert.deepEqual(cfg.modelRules, []);
    assert.deepEqual(cfg.seatBindings, {});
    assert.equal(cfg.leadPersona.personaId, null);
    assert.equal(cfg.userCards.length, 0);
    assert.equal(db.prepare('SELECT persona_override FROM b_group_members').get().persona_override, null, '群成员 override 悬空引用被清');
  } finally { db.close(); }
});

test('上传头像：文件头 magic bytes 识别格式、伪装拒绝、读取路由字节、引用覆盖与删除清理', () => {
  const db = memDb();
  const dir = tmpAvatarsDir();
  try {
    const ps = createPersonaSettings(db, { customAvatarsDir: dir });
    assert.equal(ps.uploadAvatar({ label: '假的', data_base64: Buffer.from('not an image at all').toString('base64') }).ok, false);

    const png = ps.uploadAvatar({ label: '我的猫头', data_base64: PNG_BUF.toString('base64') });
    assert.equal(png.ok, true, png.reason);
    assert.equal(png.avatar.custom, true);
    assert.equal(png.avatar.url, `/mind-avatar/${png.avatar.id}`);

    const webp = ps.uploadAvatar({ data_base64: `data:image/webp;base64,${WEBP_BUF.toString('base64')}`, mime: 'image/png' });
    assert.equal(webp.ok, true);
    const readWebp = ps.readAvatarById(webp.avatar.id);
    assert.equal(readWebp.mime, 'image/webp', '按真实文件头返回 image/webp 而非客户端自报 mime');

    const readPng = ps.readAvatarById(png.avatar.id);
    assert.equal(readPng.mime, 'image/png');
    assert.ok(readPng.data.equals(PNG_BUF), '读回字节与上传一致');

    assert.equal(ps.readAvatarById('../mind-index.db'), null, '路径穿越 id 拒绝');
    assert.equal(ps.readAvatarById('no-such-avatar'), null);

    assert.equal(ps.saveCardAvatar('deepseek-fish', png.avatar.id).ok, true);
    assert.equal(ps.avatarUrlForCard('deepseek-fish'), png.avatar.url);
    assert.equal(ps.saveCardAvatar('deepseek-fish', null).ok, true);
    assert.equal(ps.avatarUrlForCard('deepseek-fish'), '', '显式 null 覆盖表示用几何 SVG');

    assert.equal(ps.saveUserAvatar(png.avatar.id).ok, true);
    assert.equal(ps.userAvatarUrl(), png.avatar.url);
    assert.equal(ps.saveCardAvatar('deepseek-fish', png.avatar.id).ok, true);

    assert.equal(ps.deleteAvatar(BUILTIN_AVATAR_PRESETS[0].id).ok, false, '仓库预设头像不可删除');
    assert.equal(ps.deleteAvatar(png.avatar.id).ok, true);
    assert.equal(ps.readAvatarById(png.avatar.id), null, '删除后文件不可再读');
    assert.equal(ps.userAvatarUrl(), '', '引用该头像的我的头像被清空');
    assert.equal(ps.avatarUrlForCard('deepseek-fish'), '', '引用该头像的卡头像被置为 null 覆盖');
  } finally { db.close(); }
});

test('仓库出厂预设头像：全部文件真实存在、合法 WebP，CREDITS.md 完整收录署名与许可', () => {
  const dir = join(process.cwd(), 'assets', 'avatars');
  const credits = readFileSync(join(dir, 'CREDITS.md'), 'utf8');
  for (const a of BUILTIN_AVATAR_PRESETS) {
    const file = join(dir, a.file);
    assert.ok(existsSync(file), `缺预设头像文件 ${a.file}`);
    const buf = readFileSync(file);
    assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP');
    assert.ok(credits.includes(a.file), `CREDITS.md 缺少 ${a.file}`);
    assert.ok(credits.includes(a.author.split('（')[0]), `CREDITS.md 缺少作者署名 ${a.author}`);
  }
  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    for (const a of BUILTIN_AVATAR_PRESETS) {
      const read = ps.readAvatarById(a.id);
      assert.ok(read && read.mime === 'image/webp' && read.data.length > 100);
    }
  } finally { db.close(); }
});

test('本机私有预置头像 seed：仅当文件已存在时注册外观头像，不改挂载规则，且只 seed 一次', () => {
  const db = memDb();
  const dir = tmpAvatarsDir();
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'zz-gpt.webp'), WEBP_BUF);
    const ps = createPersonaSettings(db, { customAvatarsDir: dir });
    const cfg = ps.getConfigPayload();
    assert.ok(cfg.avatars.some((a) => a.id === 'zz-gpt' && a.custom === true), '本机已有 zz-gpt.webp 被注册进可选头像');
    assert.equal(cfg.cardAvatarOverrides['gpt-dragon'], 'zz-gpt');
    assert.deepEqual(cfg.modelRules, [], '外观 seed 绝不自动挂载模型规则');
    assert.deepEqual(cfg.seatBindings, {});
    assert.equal(cfg.leadPersona.enabled, false);

    assert.equal(ps.deleteAvatar('zz-gpt').ok, true);
    const ps2 = createPersonaSettings(db, { customAvatarsDir: dir });
    assert.equal(ps2.getConfigPayload().avatars.some((a) => a.id === 'zz-gpt'), false, '用户主动删后不重复 seed 回来');
  } finally { db.close(); }
});

test('持久化元数据防注入：外部直接往 DB 写恶意 file 路径时 sanitize 拒绝加载该条目', () => {
  const db = memDb();
  const dir = tmpAvatarsDir();
  try {
    db.prepare('INSERT INTO b_mind_settings(key, value, updated_at) VALUES(?,?,?)')
      .run('persona.customAvatars', JSON.stringify([{ id: 'evil', file: '../../../mind-index.db', label: 'x' }]), 1);
    const ps = createPersonaSettings(db, { customAvatarsDir: dir });
    assert.equal(ps.getConfigPayload().avatars.some((a) => a.id === 'evil'), false, '非法 file 字段条目被过滤');
    assert.equal(ps.readAvatarById('evil'), null);
  } finally { db.close(); }
});

test('导入 JSON 卡包：数组/对象/{personas} 三种形式、跳过预设 id 冲突并报告', () => {
  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    assert.equal(ps.importCardsJson('{bad json').ok, false);
    const r1 = ps.importCardsJson(JSON.stringify({ personas: [{ id: 'imp-1', name: '导入甲', stylePrompt: '风格甲' }, { id: 'deepseek-fish', name: '抢预设', stylePrompt: 'x' }] }));
    assert.equal(r1.ok, true, r1.reason);
    assert.equal(r1.importedCount, 1);
    assert.deepEqual(r1.skippedIds, ['deepseek-fish']);
    const r2 = ps.importCardsJson(JSON.stringify({ id: 'imp-2', name: '单张乙', stylePrompt: '风格乙' }));
    assert.equal(r2.ok, true);
    assert.equal(ps.getConfigPayload().userCards.length, 2);
  } finally { db.close(); }
});

test('board-actions 人设设置分发：根 Lead 可用、子代理拒绝、未挂载服务报错', () => {
  const db = memDb();
  try {
    const ps = createPersonaSettings(db);
    const env = { personaSettings: ps };
    const cfg = executeBoardAction(db, { action: 'persona_config_get' }, ROOT_ARGS, env);
    assert.equal(cfg.ok, true);
    assert.ok(Array.isArray(cfg.presets));

    const denied = executeBoardAction(db, { action: 'lead_persona_save', lead_persona: { enabled: true } }, SUB_ARGS, env);
    assert.equal(denied.ok, false, '子代理不能改人设设置');

    const saved = executeBoardAction(db, { action: 'persona_card_save', card: { id: 'ba-card', name: '动作卡', stylePrompt: '风格' } }, ROOT_ARGS, env);
    assert.equal(saved.ok, true);
    assert.equal(saved.card.id, 'ba-card');

    const noSvc = executeBoardAction(db, { action: 'persona_config_get' }, ROOT_ARGS, {});
    assert.equal(noSvc.ok, false);
  } finally { db.close(); }
});

test('头像 HTTP 路由：GET 返回图片与缓存头，HEAD 不带体，非 GET 405，不存在 404', async () => {
  let captured = null;
  const routes = [];
  const reg = registerAvatarRoute({
    registerRoutes: (list, label) => { routes.push(...list, label); captured = label; return { registered: true }; },
    getAvatar: (id) => (id === 'av-test' ? { data: Buffer.from('imagedata'), mime: 'image/webp' } : null),
  });
  assert.equal(reg.registered, true);
  assert.equal(captured, 'mind-avatar-route');
  const route = routes[0];
  assert.equal(route.auth, 'required');
  assert.equal(route.kind, 'prefix');
  assert.equal(route.path, AVATAR_ROUTE_PATH);

  const makeRes = () => {
    const out = { status: 0, headers: {}, body: undefined };
    return {
      out,
      writeHead(s, h) { out.status = s; out.headers = h; },
      end(b) { out.body = b; },
    };
  };

  const r1 = makeRes();
  await route.handler({ method: 'GET', url: '/mind-avatar/av-test' }, r1);
  assert.equal(r1.out.status, 200);
  assert.equal(r1.out.headers['content-type'], 'image/webp');
  assert.ok(r1.out.body.equals(Buffer.from('imagedata')));

  const r2 = makeRes();
  await route.handler({ method: 'HEAD', url: '/mind-avatar/av-test' }, r2);
  assert.equal(r2.out.status, 200);
  assert.equal(r2.out.body, undefined);

  const r3 = makeRes();
  await route.handler({ method: 'POST', url: '/mind-avatar/av-test' }, r3);
  assert.equal(r3.out.status, 405);

  const r4 = makeRes();
  await route.handler({ method: 'GET', url: '/mind-avatar/%2e%2e%2fsecret' }, r4);
  assert.equal(r4.out.status, 404);
});
