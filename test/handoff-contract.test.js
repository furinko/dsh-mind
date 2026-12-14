import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { recordHandoff, listProjects, normalizeContract } from '../src/projects.js';
import { continuationContext } from '../src/continuation.js';

const PROJECT = 'gameX';

function seed(db) {
  db.prepare(`
    INSERT INTO b_projects (project_id, goal, owner_seat_id, state, created_at)
    VALUES (?, ?, ?, 'active', ?)
  `).run(PROJECT, '完成第一章', 'art-p1', 1);
}

const contract = {
  decision: '物理用自研，不用 PhysX',
  assumptions: ['目标 60fps', '  '],
  openQuestions: ['CCD 要不要上'],
  risks: ['自研物理没有现成调试工具'],
  impactScope: '物理、战斗、存档',
};

test('交接契约：写入后项目视图与续接都能读回五段', () => {
  const db = openIndex(':memory:');
  seed(db);
  const r = recordHandoff(db, {
    projectId: PROJECT, summary: '垂直切片已验收', nextAction: '处理第二轮反馈',
    callerIsLead: true, now: 1000, contract,
  });
  assert.equal(r.ok, true);
  assert.equal(r.contract.decision, contract.decision);
  assert.deepEqual(r.contract.assumptions, ['目标 60fps'], '空白项应被过滤');

  const view = listProjects(db).find((p) => p.projectId === PROJECT);
  assert.equal(view.contract.decision, contract.decision);
  assert.deepEqual(view.contract.risks, contract.risks);

  const cont = continuationContext(db, { projectId: PROJECT });
  assert.equal(cont.project.contract.impactScope, contract.impactScope);
  db.close();
});

test('交接契约：只给一段也算给（不逼人填满五段）', () => {
  const db = openIndex(':memory:');
  seed(db);
  const r = recordHandoff(db, {
    projectId: PROJECT, summary: '开工', nextAction: '定美术方案',
    callerIsLead: true, now: 1000, contract: { decision: '先做垂直切片' },
  });
  assert.deepEqual(r.contract, { decision: '先做垂直切片' });
  db.close();
});

test('交接契约：全空等于没给，不落 NULL 以外的垃圾', () => {
  const db = openIndex(':memory:');
  seed(db);
  const r = recordHandoff(db, {
    projectId: PROJECT, summary: '开工', nextAction: '定方案',
    callerIsLead: true, now: 1000,
    contract: { decision: '  ', assumptions: [], openQuestions: [''] },
  });
  assert.equal('contract' in r, false);
  const view = listProjects(db).find((p) => p.projectId === PROJECT);
  assert.equal('contract' in view, false);
  db.close();
});

test('normalizeContract：非对象一律 null', () => {
  assert.equal(normalizeContract(null), null);
  assert.equal(normalizeContract('决策'), null);
  assert.equal(normalizeContract([]), null);
});
