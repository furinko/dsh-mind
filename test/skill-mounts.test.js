import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openIndex } from '../src/db.js';
import { createPostCard, updatePostSkills, parseCard } from '../src/posts.js';
import { indexPosts } from '../src/posts.js';
import { openSeat, seatStatus, recomputeSeatSkillRefs } from '../src/org.js';
import { setSeatSkillMounted, effectiveSeatSkills } from '../src/skill-mounts.js';

const stubSkills = (...names) => ({ get: async (n) => (names.includes(n) ? { name: n } : undefined) });

test('岗位级装载/卸载：改岗位卡技能段并保留正文，旧卡备份，重扫后所有继承席位同步', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mount-'));
  const db = openIndex(':memory:');
  try {
    const created = await createPostCard(db, {
      post_id: 'eng', name: '工程师', identity: '我是工程师。', rules: ['- 先复现再修。'],
      skills: ['base-skill', 'removed-skill'],
    }, { dir, skills: stubSkills('base-skill') });
    assert.equal(created.ok, true, created.reason);
    openSeat(db, { seat_id: 's1', post_id: 'eng', project_id: 'p' });
    openSeat(db, { seat_id: 's2', post_id: 'eng', project_id: 'p' });
    await indexPosts(db, { dir, skills: stubSkills('base-skill', 'extra-skill') });
    const before = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's1');
    assert.equal(before.state, 'blocked', 'removed-skill 缺失导致 blocked');

    const changed = await updatePostSkills(db, {
      postId: 'eng', mount: ['extra-skill'], unmount: ['removed-skill'],
    }, { dir, skills: stubSkills('base-skill', 'extra-skill') });
    assert.equal(changed.ok, true, changed.reason);
    assert.deepEqual(changed.skills, ['base-skill', 'extra-skill']);
    const text = await import('node:fs').then((m) => m.readFileSync(join(dir, 'eng.md'), 'utf8'));
    const parsed = parseCard(text);
    assert.equal(parsed.ok, true, parsed.reason);
    assert.deepEqual(parsed.skills, ['base-skill', 'extra-skill']);
    assert.match(text, /我是工程师。/);
    assert.match(text, /先复现再修/);
    const backups = readdirSync(join(dir, '.backup'));
    assert.equal(backups.length, 1, '修改岗位卡前要备份旧卡');
    for (const seat of ['s1', 's2']) {
      const refs = db.prepare('SELECT name, resolved FROM b_skill_refs WHERE seat_id = ? ORDER BY name').all(seat);
      assert.deepEqual(refs.map((r) => [r.name, r.resolved]), [['base-skill', 1], ['extra-skill', 1]]);
      const st = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === seat);
      assert.equal(st.state, 'ready');
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('席位级覆盖：停用继承技能只影响该席位，追加技能只影响该席位；恢复继承删除覆盖；有效集合参与就绪判定', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mind-mount-seat-'));
  const db = openIndex(':memory:');
  try {
    await createPostCard(db, {
      post_id: 'eng', name: '工程师', identity: '我是工程师。', rules: ['- 先复现再修。'],
      skills: ['base-skill', 'keep-skill'],
    }, { dir, skills: stubSkills('base-skill', 'keep-skill', 'extra-skill') });
    openSeat(db, { seat_id: 's1', post_id: 'eng', project_id: 'p' });
    openSeat(db, { seat_id: 's2', post_id: 'eng', project_id: 'p' });
    await indexPosts(db, { dir, skills: stubSkills('base-skill', 'keep-skill', 'extra-skill') });

    const off = setSeatSkillMounted(db, { seatId: 's1', name: 'base-skill', mounted: false });
    assert.equal(off.ok, true, off.reason);
    assert.equal(off.changed, true);
    assert.deepEqual(off.effective, ['keep-skill']);
    const r1 = await recomputeSeatSkillRefs(db, 's1', stubSkills('base-skill', 'keep-skill', 'extra-skill'));
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.skills, ['keep-skill']);
    let st = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's1');
    assert.equal(st.state, 'ready', '停用继承技能后有效声明数与引用数一致，不应误判 pending');
    let s2 = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's2');
    assert.equal(s2.state, 'ready');
    assert.deepEqual(effectiveSeatSkills(db, 's2').effective, ['base-skill', 'keep-skill'], '岗位默认清单不被席位覆盖改动');

    const add = setSeatSkillMounted(db, { seatId: 's1', name: 'extra-skill', mounted: true });
    assert.equal(add.ok, true);
    assert.deepEqual(add.effective, ['keep-skill', 'extra-skill']);
    const r2 = await recomputeSeatSkillRefs(db, 's1', stubSkills('base-skill', 'keep-skill', 'extra-skill'));
    assert.deepEqual(r2.skills, ['keep-skill', 'extra-skill']);
    st = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's1');
    assert.equal(st.state, 'ready');

    // 追加一个宿主不存在的技能：引用 unresolved，席位 blocked skill-missing。
    const missing = setSeatSkillMounted(db, { seatId: 's1', name: 'missing-skill', mounted: true });
    assert.equal(missing.ok, true);
    const r3 = await recomputeSeatSkillRefs(db, 's1', stubSkills('base-skill', 'keep-skill', 'extra-skill'));
    assert.deepEqual(r3.skills, ['keep-skill', 'extra-skill', 'missing-skill']);
    st = seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's1');
    assert.equal(st.state, 'blocked');
    assert.ok(st.reasonCodes.includes('skill-missing'));
    assert.deepEqual(effectiveSeatSkills(db, 's2').effective, ['base-skill', 'keep-skill'], '其他席位不受影响');

    // 卸载追加技能 -> 行删除；恢复继承技能 -> 停用覆盖删除，有效集合回到含 base-skill。
    setSeatSkillMounted(db, { seatId: 's1', name: 'missing-skill', mounted: false });
    setSeatSkillMounted(db, { seatId: 's1', name: 'extra-skill', mounted: false });
    const restore = setSeatSkillMounted(db, { seatId: 's1', name: 'base-skill', mounted: true });
    assert.equal(restore.ok, true);
    assert.deepEqual(restore.effective, ['base-skill', 'keep-skill']);
    const rows = db.prepare('SELECT name, mounted FROM b_seat_skill_overrides WHERE seat_id = ?').all('s1');
    assert.deepEqual(rows, [], '全部恢复继承后不残留覆盖行');
    await recomputeSeatSkillRefs(db, 's1', stubSkills('base-skill', 'keep-skill'));
    assert.equal(seatStatus(db, { hasSkills: true }).find((s) => s.seatId === 's1').state, 'ready');
    assert.equal(setSeatSkillMounted(db, { seatId: 's-missing', name: 'x', mounted: true }).ok, false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
