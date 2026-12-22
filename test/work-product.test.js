import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openIndex } from '../src/db.js';
import { bindSeat, openSeat } from '../src/org.js';
import { delegateIntent, getIntent, openIntent, submitIntent } from '../src/intents.js';
import { workOrder, readTarget, workSubmission, checkReceipt } from '../src/work-product.js';

const target = { project:'demo', seat:'inspector', operation:'check', subject:'series:item:7',
  version:'v1', revision:'r4', sha256:'a'.repeat(64) };
const order = workOrder(target, 'Inspect item', 'Check dimensions');
const artifact = { ref:'reports/inspection.json', sha256:'b'.repeat(64) };

async function fixture(t) {
  const db = openIndex(':memory:');
  t.after(() => db.close());
  openSeat(db, { seat_id:target.seat, post_id:'fixture', project_id:target.project });
  const { id } = openIntent(db, { title:order.open.title, criteria:order.open.criteria, callerIsLead:true });
  const result = await delegateIntent(db, { callerIsLead:true, id, seatId:order.seatId, hasSkills:false,
    delegate: async () => ({ok:true, value:{kind:'activation', name:'worker'}}) });
  assert.equal(result.woken, true);
  bindSeat(db, { seat_id:order.seatId, sessionId:'worker' });
  const args = workSubmission(order, id, artifact);
  assert.equal(submitIntent(db, { ...args, callerSessionId:'other' }).ok, false);
  assert.equal(submitIntent(db, { ...args, callerSessionId:'worker' }).auth, 'seat');
  return { action:'show', ...getIntent(db, id, {callerIsLead:true}) };
}

test('orders are draft arguments, not dispatch receipts; opaque targets contain only bounded identifiers', () => {
  assert.equal(order.open.action, 'open');
  assert.equal(order.open.project_id, target.project);
  assert.equal(order.id, undefined);
  assert.deepEqual(readTarget(order.open.criteria), target);
  for (const change of [{project:'a\nB'}, {subject:'../x'}, {seat:null}, {sha256:'x'}, {version:1}, {body:'private'}]) {
    assert.throws(() => workOrder({...target, ...change}, 'Inspect', 'Check dimensions'));
  }
  assert.throws(() => workSubmission(order, 't-1', {...artifact, ref:'../report'}));
  assert.throws(() => workSubmission(order, 't-1', {...artifact, ref:'https://example.invalid'}));
});

test('real in-memory intent lifecycle accepts the matching bound seat and latest attempt', async t => {
  const show = await fixture(t);
  assert.deepEqual(checkReceipt(order, show, artifact), { id:show.id, attempt:1, seat:order.seatId });
  assert.throws(() => checkReceipt(order, show, {...artifact, sha256:'0'.repeat(64)}));
  for (const key of ['version','revision','subject','operation','sha256']) {
    const other = workOrder({...target, [key]:key === 'sha256' ? 'c'.repeat(64) : 'other'}, 'Inspect item', 'Check dimensions');
    assert.throws(() => checkReceipt(other, show, artifact), key);
  }
});

test('no owner/token fallback, wrong seat, blocked, stale attempt or substituted reference', async t => {
  const show = await fixture(t);
  for (const edit of [s=>s.id='t-8', s=>s.seat='other', s=>s.project='other', s=>s.blocked=true,
    s=>s.state='done', s=>s.action='list', s=>s.submitAuth=s.attempts[0].submitAuth='owner',
    s=>s.submitAuth=s.attempts[0].submitAuth='token', s=>s.attempts[0].verdict='rejected',
    s=>s.attempts[0].artifacts[0].ref='other', s=>s.artifacts[0].ref='other', s=>s.attempts.push({}),
    s=>s.attempts[0].result='different', s=>s.attempts=[]]) {
    const copy = structuredClone(show); edit(copy);
    assert.throws(() => checkReceipt(order, copy, artifact));
  }
});
