import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Archive } from '../review/archive.js';
import { Board } from '../review/board.js';
import { seed } from '../review/samples.js';
import { acceptCaptions, listing, readVersions } from '../intake/captions.js';
import { compareVersions, contextFor } from '../review/receipt.js';
import { emptyArchive } from '../review/archive.js';

const clock = () => new Date('2026-12-09T12:00:00.000Z');
const code = expected => error => error.code === expected;
let counter = 0;

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'review-shield-unit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'review.json');
  const archive = new Archive(path);
  const board = new Board(archive, clock);
  const request = name => 'shield-req-' + name + '-' + ++counter;
  const ingest = (items, program = 'garden') =>
    board.ingest(program, { request: request('ingest'), items });
  const shield = (body = {}, actor = 'ming', program = 'garden') =>
    board.createShield(actor, program, { request: request('create'), ...body });
  const lift = (id = 'S1', body = {}, actor = 'ming', program = 'garden') =>
    board.liftShield(actor, program, id, { request: request('lift'), ...body });
  return { directory, path, archive, board, request, ingest, shield, lift };
}

const seg = (id, rev, start, end, text) => ({ id, rev, start, end, text });

test('建立屏蔽时固定实际范围与原始锚点，来访者各转录入口只得到占位标记', async t => {
  const { board, ingest, shield } = await setup(t);
  ingest([
    seg('lead', 1, 0, 6000, '上文内容'),
    seg('blocked', 1, 6800, 15300, '需要暂时隐去的合成段落'),
    seg('tail', 1, 15800, 23600, '下文内容'),
  ]);
  const created = shield({ id: 'blocked', rev: 1, note: '复核要求暂不显示' });
  assert.equal(created.shield.id, 'S1');
  assert.equal(created.shield.start, 6800);
  assert.equal(created.shield.end, 15300);
  assert.equal(created.shield.anchor.text, '需要暂时隐去的合成段落');
  assert.equal(created.shield.status, 'active');

  const first = board.captions('garden', { from: 0, limit: 12 });
  const marker = first.items.find(item => item.id === 'blocked');
  assert.equal(marker.redacted, true);
  assert.equal(marker.text, undefined);
  assert.equal(marker.withheld.id, 'S1');
  assert.deepEqual(first.items.map(item => item.id), ['lead', 'blocked', 'tail']);
  assert.equal(first.items[0].text, '上文内容');
  assert.equal(first.items[2].text, '下文内容');
  assert.deepEqual(first.shields.map(item => item.id), ['S1']);

  const atPosition = board.captions('garden', { from: 7000 });
  assert.deepEqual(atPosition.items.map(item => [item.id, item.redacted === true]), [['blocked', true], ['tail', false]]);
  const paged = board.captions('garden', { from: 0, limit: 1, after: 'lead' });
  assert.equal(paged.items[0].id, 'blocked');
  assert.equal(paged.items[0].redacted, true);

  const versions = board.versions('garden', 'blocked');
  assert.equal(versions[0].redacted, true);
  assert.equal(versions[0].text, undefined);

  const context = board.context('garden', 'blocked', 1);
  assert.equal(context.anchor.redacted, true);
  assert.equal(context.anchor.text, undefined);
  assert.equal(context.preceding.text, '上文内容');
  assert.equal(context.following.text, '下文内容');

  const compared = board.compare('garden', 'blocked', 1, 1);
  assert.equal(compared.original.redacted, true);
  assert.equal(compared.edited.redacted, true);
});

test('修订区间仍与屏蔽范围相交时，换任何正常入口都看不到正文；完全移出后恢复核对', async t => {
  const { board, ingest, shield } = await setup(t);
  ingest([
    seg('lead', 1, 0, 6600, '开场'),
    seg('blocked', 1, 6800, 15300, '原始机密文本 ALPHA'),
    seg('tail', 1, 15800, 23600, '结尾'),
  ]);
  shield({ id: 'blocked', rev: 1 });

  ingest([seg('blocked', 2, 7000, 15400, '修订后仍在范围内的文本 BETA')]);
  for (const view of [
    board.captions('garden', { from: 0 }),
    board.captions('garden', { from: 12000 }),
    board.captions('garden', { from: 0, after: 'lead', limit: 1 }),
  ]) {
    const row = view.items.find(item => item.id === 'blocked');
    assert.equal(row.redacted, true);
    assert.equal(JSON.stringify(view).includes('BETA'), false);
    assert.equal(JSON.stringify(view).includes('ALPHA'), false);
  }
  const versions2 = board.versions('garden', 'blocked');
  assert.deepEqual(versions2.map(item => item.redacted === true), [true, true]);
  assert.equal(JSON.stringify(versions2).includes('BETA'), false);
  const context2 = board.context('garden', 'blocked', 2);
  assert.equal(context2.anchor.redacted, true);
  assert.equal(JSON.stringify(context2).includes('BETA'), false);
  const compare2 = board.compare('garden', 'blocked', 1, 2);
  assert.equal(compare2.positionChanged, true);
  assert.equal(compare2.textChanged, true);
  assert.equal(JSON.stringify(compare2).includes('BETA'), false);

  // 第三版整体移到屏蔽范围之外（起点晚于屏蔽终点）。
  ingest([seg('blocked', 3, 20000, 28000, '完全移出范围的公开文本 GAMMA')]);
  const moved = board.captions('garden', { from: 0 });
  const row3 = moved.items.find(item => item.id === 'blocked');
  assert.equal(row3.redacted, undefined);
  assert.equal(row3.text, '完全移出范围的公开文本 GAMMA');
  const versions3 = board.versions('garden', 'blocked');
  assert.equal(versions3[0].text, '完全移出范围的公开文本 GAMMA');
  assert.equal(versions3[0].redacted, undefined);
  assert.equal(versions3[1].redacted, true); // 仍在范围内的旧版继续隐去
  const context3 = board.context('garden', 'blocked', 3);
  assert.equal(context3.anchor.text, '完全移出范围的公开文本 GAMMA');
  assert.equal(context3.anchor.redacted, undefined);
});

test('解除后公开入口恢复原文；重复解除与非法角色被拒绝，重复请求得到原回执', async t => {
  const { board, ingest, lift, request } = await setup(t);
  ingest([seg('blocked', 1, 1000, 2000, '待解除文本 DELTA')]);
  const createReq = request('create');
  const created = board.createShield('ming', 'garden', { request: createReq, id: 'blocked', rev: 1 });
  assert.equal(created.shield.id, 'S1');
  assert.equal(board.captions('garden').items[0].redacted, true);
  const liftReq = request('lift');
  const lifted = board.liftShield('lin', 'garden', 'S1', { request: liftReq, note: '复核结束，恢复发布' });
  assert.equal(lifted.shield.status, 'lifted');
  assert.equal(lifted.shield.lift.by, 'lin');
  assert.equal(board.captions('garden').items[0].text, '待解除文本 DELTA');

  const replayLift = board.liftShield('lin', 'garden', 'S1', { request: liftReq, note: '复核结束，恢复发布' });
  assert.equal(replayLift.replayed, true);
  assert.equal(replayLift.seq, lifted.seq);
  assert.equal(replayLift.shield.status, 'lifted');
  assert.throws(() => lift('S1'), code('shield-lifted'));
  assert.throws(() => board.createShield('guest', 'garden', { request: request('bad-actor'), id: 'blocked', rev: 1 }),
    code('reviewer'));
  assert.throws(() => board.createShield('ming', 'garden', { request: request('missing'), id: 'missing', rev: 1 }),
    code('caption-version'));
  assert.throws(() => board.liftShield('ming', 'garden', 'X1', { request: request('bad-id') }), code('shield-id'));
  assert.throws(() => lift('S9'), code('shield'));

  const replayCreate = board.createShield('ming', 'garden', { request: createReq, id: 'blocked', rev: 1 });
  assert.equal(replayCreate.replayed, true);
  assert.equal(replayCreate.seq, created.seq);
  assert.equal(replayCreate.shield.id, 'S1');
  assert.equal(board.allShields().items.length, 1);
});

test('屏蔽不改变已签发凭证的精确历史锚点，重启档案后屏蔽与凭证均可核对', async t => {
  const { path, board, ingest } = await setup(t);
  ingest([seg('description', 1, 6800, 15300, '签发时的原始证据 ZETA')]);
  const createdCase = board.submit('ming', 'open', null, {
    request: 'shield-case-open', program: 'garden', topic: 'claim', priority: 'urgent', note: '复核来源',
  });
  const caseId = createdCase.record.id;
  board.submit('ming', 'annotate', caseId, {
    request: 'shield-case-mark', base: 1, choice: [{ id: 'description', rev: 1 }],
  });
  const decided = board.submit('ming', 'decide', caseId, {
    request: 'shield-case-decide', base: 2, outcome: 'clarify', note: '已凭原始片段签发',
  });
  const certificateRev = decided.record.rev;
  assert.equal(certificateRev, 3);

  board.createShield('ming', 'garden', { request: 'shield-after-decision', id: 'description', rev: 1 });
  board.ingest('garden', { request: 'shield-rev2', items: [seg('description', 2, 7000, 15400, '修订文本 ETA')] });
  assert.equal(board.captions('garden').items.find(i => i.id === 'description').redacted, true);

  const certificate = board.export(caseId, certificateRev);
  assert.equal(certificate.decision.evidence[0].text, '签发时的原始证据 ZETA');
  assert.equal(certificate.decision.evidence[0].rev, 1);
  const caseRead = board.read(caseId);
  assert.equal(caseRead.evidence[0].text, '签发时的原始证据 ZETA');
  assert.equal(caseRead.stale[0].current, 2);

  const restarted = new Board(new Archive(path), clock);
  const restored = restarted.export(caseId, certificateRev);
  assert.deepEqual(restored.decision.evidence, certificate.decision.evidence);
  const shields = restarted.shields('garden').items;
  assert.equal(shields.length, 1);
  assert.equal(shields[0].status, 'active');
  assert.equal(shields[0].anchor.text, '签发时的原始证据 ZETA');
  assert.equal(restarted.captions('garden').items.find(i => i.id === 'description').redacted, true);

  restarted.liftShield('lin', 'garden', 'S1', { request: 'shield-restart-lift', note: '交接后解除' });
  const again = new Board(new Archive(path), clock);
  assert.equal(again.shields('garden').items[0].status, 'lifted');
  assert.equal(again.captions('garden').items.find(i => i.id === 'description').text, '修订文本 ETA');
});

test('纯时间范围屏蔽可覆盖相交的任意片段，边界相接不算交集', () => {
  const state = emptyArchive();
  acceptCaptions(state, 'garden', [
    seg('a', 1, 0, 1000, 'A'), seg('b', 1, 1000, 2000, 'B'), seg('c', 1, 1500, 2500, 'C'),
  ]);
  state.shields.push({
    id: 'S1', program: 'garden', status: 'active', start: 1000, end: 2000,
    caption: null, anchor: null, note: '', actor: 'ming', at: clock().toISOString(),
    events: [{ type: 'create', by: 'ming', at: clock().toISOString() }], lift: null,
  });
  const view = listing(state, 'garden', { limit: 10 });
  const byId = Object.fromEntries(view.items.map(item => [item.id, item]));
  assert.equal(byId.a.redacted, undefined); // end === scope.start：相接不相交
  assert.equal(byId.b.redacted, true);
  assert.equal(byId.c.redacted, true); // 与范围内部相交
  assert.equal(readVersions(state, 'garden', 'b')[0].redacted, true);
  const ctx = contextFor(state, 'garden', 'b', 1);
  assert.equal(ctx.anchor.redacted, true);
  assert.equal(ctx.preceding.text, 'A');
  assert.equal(ctx.following.redacted, true);
  const cmp = compareVersions(state, 'garden', 'b', 1, 1);
  assert.equal(cmp.original.redacted, true);
});

test('示例档案在加入屏蔽后仍可重复初始化且队列摘要不受影响', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'review-shield-seed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'review.json');
  const board = new Board(new Archive(path), clock);
  seed(board);
  assert.equal(board.queue().items.length, 2);
  board.createShield('ming', 'garden', { request: 'seed-shield-demo', id: 'description', rev: 1 });
  const snapshot = board.queue();
  seed(new Board(new Archive(path), clock));
  assert.deepEqual(new Board(new Archive(path), clock).queue(), snapshot);
});
