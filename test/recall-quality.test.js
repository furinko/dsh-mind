import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { write } from '../src/memory.js';
import { recallQuery, recallContext } from '../src/recall-context.js';

const viewer = { member: 'lead', projects: ['repos'] };
const TITLES = {
  workbench: '现在做什么：整窗改造',
  p3: 'P3 组织权限与席位活性已完成',
  deployDoc: '部署预检文档已恢复并用于迁移对账',
  recallMethod: '低信息输入不触发词面召回，长查询覆盖首末',
  deployFlow: '继续执行部署流程',
  unfinished: '交付判据是没做完不能验收',
  pinned: '用户钉住的部署红线',
};

function fixture(includePinned = false) {
  const db = openIndex(':memory:');
  for (const title of Object.values(TITLES)) {
    if (title === TITLES.pinned && !includePinned) continue;
    const result = write(db, {
      kind: 'fact', title, sourceType: 'verified', evidence: '核对过',
      ifWrong: '召回行为会不同', supports: [], scope: 'project:repos',
      ...(title === TITLES.pinned ? { pinned: true } : {}),
    });
    assert.equal(result.ok, true, `${title}: ${result.reason}`);
  }
  return db;
}

function query(db, text) {
  return recallContext(db, { query: recallQuery({ content: [{ type: 'text', text }], source: { kind: 'user' } }), viewer }).text;
}

test('真实问句：泛化问话与客套继续不应制造召回', () => {
  const db = fixture();
  try {
    for (const text of ['现在应该做什么', '现在应该做什么啦', '好的。继续吧', '继续继续', '重启好啦']) {
      assert.equal(query(db, text), '', `「${text}」不应命中任何普通记忆`);
    }
    const withHostContext = `现在应该做什么\n<system-reminder>\n${TITLES.p3}\n${TITLES.deployDoc}\n</system-reminder>`;
    assert.equal(query(db, withHostContext), '', '宿主提醒中的项目词不能冒充用户意图');
    const withSubagentSuffix = '现在应该做什么\nYour final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; the parent does not receive your full transcript, tool output, or reasoning.';
    assert.equal(query(db, withSubagentSuffix), '', '子代理交付后缀不能冒充用户意图');
  } finally { db.close(); }
});

test('真实问句：主题查询保留相关项，不带出无关项目', () => {
  const db = fixture();
  try {
    const p3 = query(db, '组织权限和席位活性现在如何');
    assert.match(p3, new RegExp(TITLES.p3));
    assert.doesNotMatch(p3, new RegExp(TITLES.workbench));

    const doc = query(db, '部署预检文档还在吗');
    assert.match(doc, new RegExp(TITLES.deployDoc));
    assert.doesNotMatch(doc, new RegExp(TITLES.workbench));

    const workbench = query(db, '整窗改造怎么做');
    assert.match(workbench, new RegExp(TITLES.workbench));
    assert.doesNotMatch(workbench, new RegExp(TITLES.p3));

    const recall = query(db, '低信息输入如何降噪');
    assert.match(recall, new RegExp(TITLES.recallMethod));
    assert.doesNotMatch(recall, new RegExp(TITLES.workbench));
  } finally { db.close(); }
});

test('真实问句：长查询末尾意图有效，通用“做/什么/应该/现在”不算命中', () => {
  const db = fixture();
  try {
    const out = query(db, '现在mind插件还有什么没做');
    assert.match(out, new RegExp(TITLES.unfinished));
    assert.doesNotMatch(out, new RegExp(TITLES.workbench));
  } finally { db.close(); }
});

test('真实问句：多词覆盖存在时，弱相关不能借稀有单词混入', () => {
  const db = openIndex(':memory:');
  try {
    for (const title of ['部署预检文档已恢复并用于迁移对账', '部署无关', '文档无关']) {
      const result = write(db, {
        kind: 'fact', title, sourceType: 'verified', evidence: '核对过',
        ifWrong: '召回行为会不同', supports: [], scope: 'project:repos',
      });
      assert.equal(result.ok, true, result.reason);
    }
    const out = query(db, '部署预检文档还在吗');
    assert.match(out, /部署预检文档已恢复并用于迁移对账/);
    assert.doesNotMatch(out, /部署无关/);
    assert.doesNotMatch(out, /文档无关/);
  } finally { db.close(); }
});

test('真实问句：没有有效命中时 pinned 仍可显示，其他条目不混入', () => {
  const db = fixture(true);
  try {
    const out = query(db, '现在应该做什么');
    assert.match(out, new RegExp(TITLES.pinned));
    assert.doesNotMatch(out, new RegExp(TITLES.workbench));
    assert.doesNotMatch(out, new RegExp(TITLES.deployFlow));
  } finally { db.close(); }
});
