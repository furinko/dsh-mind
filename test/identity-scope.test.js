import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex, viewerScopes } from '../src/db.js';
import { bindSeat, openSeat, sessionBlock } from '../src/org.js';
import { write } from '../src/memory.js';

/** 造一条只用于可见范围测试的记忆。 */
function remember(db, title, scope) {
  const result = write(db, {
    kind: 'fact', title, scope, sourceType: 'verified', evidence: '核对过',
    supports: [], ifWrong: '可见范围会不同',
  });
  assert.equal(result.ok, true, result.reason);
}

test('席位视角同时使用规范 seat:<project>/<seat> 与旧短形式', () => {
  const db = openIndex(':memory:');
  try {
    openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
    for (const member of ['art-p1', 'repos/art-p1']) {
      const scopes = viewerScopes(db, { member, projects: ['repos'] });
      assert.ok(scopes.some((s) => s.kind === 'seat' && s.id === 'repos/art-p1'),
        `member=${member} 必须能读规范席位 scope`);
      assert.ok(scopes.some((s) => s.kind === 'seat' && s.id === 'art-p1'),
        `member=${member} 必须兼容旧短席位 scope`);
      assert.ok(scopes.some((s) => s.kind === 'post' && s.id === 'plugin-eng'),
        '席位所属岗位必须由 b_seats 反查');
    }
  } finally { db.close(); }
});

test('未绑根会话 Lead 与绑定席位使用各自一致的目录视角', () => {
  const db = openIndex(':memory:');
  try {
    openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
    remember(db, '本项目约束', 'project:repos');
    remember(db, '跨项目约束', 'project:other');
    remember(db, '岗位通用经验', 'post:plugin-eng');

    const lead = sessionBlock(db, { hasSkills: false, sessionId: 'root-lead', isRoot: true });
    assert.match(lead, /Lead 全组织视角/);
    assert.match(lead, /project:other\(1\)/);
    assert.match(lead, /post:plugin-eng\(1\)/);
    assert.doesNotMatch(lead, /这些默认不可见/);

    bindSeat(db, { seat_id: 'art-p1', sessionId: 'root-lead' });
    const bound = sessionBlock(db, { hasSkills: false, sessionId: 'root-lead', isRoot: true });
    assert.match(bound, /记忆存量（我能取回的）/);
    assert.doesNotMatch(bound, /project:other/);
  } finally { db.close(); }
});

test('目录层的“我能取回”与 recall 使用相同的项目、岗位和席位范围', () => {
  const db = openIndex(':memory:');
  try {
    openSeat(db, { seat_id: 'art-p1', post_id: 'plugin-eng', project_id: 'repos' });
    bindSeat(db, { seat_id: 'art-p1', sessionId: 'session-art', now: 1 });
    remember(db, '项目级约束', 'project:repos');
    remember(db, '岗位级经验', 'post:plugin-eng');
    remember(db, '规范席位私有记忆', 'seat:repos/art-p1');
    remember(db, '旧短形式席位私有记忆', 'seat:art-p1');
    remember(db, '别的项目私有记忆', 'project:other');

    const text = sessionBlock(db, { hasSkills: false, sessionId: 'session-art' });
    assert.match(text, /记忆存量（我能取回的）/);
    assert.match(text, /project:repos\(1\)/);
    assert.match(text, /post:plugin-eng\(1\)/);
    assert.match(text, /seat:repos\/art-p1\(1\)/);
    assert.match(text, /seat:art-p1\(1\)/);
    assert.doesNotMatch(text, /project:other/);
  } finally { db.close(); }
});
