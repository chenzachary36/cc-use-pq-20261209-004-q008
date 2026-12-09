import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Archive } from '../review/archive.js';
import { Board } from '../review/board.js';
import { seed } from '../review/samples.js';
import { close, listen, serverOf } from '../interface/server.js';
import { assets, build } from '../tooling/assets.js';

async function launch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'review-shield-http-'));
  const release = join(directory, 'build');
  await build(release);
  const archive = new Archive(join(directory, 'review.json'));
  const board = new Board(archive, () => new Date('2026-12-09T12:00:00Z'));
  seed(board);
  const issues = [];
  const server = await serverOf(board, await assets(release), { error: issue => issues.push(issue) });
  const origin = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(issues, []);
  });
  const get = path => fetch(origin + path);
  const post = (path, data, actor = 'ming') => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor, request: 'http-shield-' + Math.random().toString(36).slice(2, 12), ...data }),
  });
  const json = async reply => {
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    return reply.json();
  };
  return { origin, get, post, json, board };
}

test('屏蔽路由创建、投影、修订交集与解除的完整 HTTP 链', async t => {
  const { get, post, json } = await launch(t);

  const created = await json(await post('/api/programs/garden/shields', { id: 'description', rev: 1, note: '暂不显示' }));
  assert.equal(created.shield.id, 'S1');
  assert.equal(created.shield.start, 6800);
  assert.equal(created.shield.anchor.text, '本段使用示范样品，相关来历仍待查证。');
  assert.equal(created.replayed, false);

  const list = await json(await get('/api/programs/garden/captions?limit=12'));
  const marker = list.items.find(item => item.id === 'description');
  assert.equal(marker.redacted, true);
  assert.equal(marker.text, undefined);
  assert.equal(marker.withheld.id, 'S1');
  assert.match(JSON.stringify(list), /暂不可看|redacted/);
  assert.equal(list.items.find(item => item.id === 'intro').text.length > 0, true);

  const shields = await json(await get('/api/programs/garden/shields'));
  assert.equal(shields.items.length, 1);
  assert.equal(shields.items[0].status, 'active');
  const all = await json(await get('/api/shields?program=garden'));
  assert.equal(all.items[0].id, 'S1');

  // 仍与范围相交的修订不能从其他入口泄露。
  await post('/api/programs/garden/captions', {
    items: [{ id: 'description', rev: 2, start: 7000, end: 15400, text: '相交修订 SECRET' }],
  });
  for (const path of [
    '/api/programs/garden/captions?from=0',
    '/api/programs/garden/captions?from=15000',
    '/api/programs/garden/captions/description',
    '/api/programs/garden/captions/description/context?rev=2',
    '/api/programs/garden/captions/description/compare?left=1&right=2',
  ]) {
    const body = await json(await get(path));
    assert.equal(JSON.stringify(body).includes('SECRET'), false, path);
  }

  // 完全离开范围的新版正常公开。
  await post('/api/programs/garden/captions', {
    items: [{ id: 'description', rev: 3, start: 21000, end: 29000, text: '移出范围 PUBLIC' }],
  });
  const moved = await json(await get('/api/programs/garden/captions'));
  assert.equal(moved.items.find(item => item.id === 'description').text, '移出范围 PUBLIC');

  const lifted = await json(await post('/api/programs/garden/shields/S1/lift', { note: '解除' }, 'lin'));
  assert.equal(lifted.shield.status, 'lifted');
  assert.equal(lifted.shield.lift.by, 'lin');
  const restored = await json(await get('/api/programs/garden/captions'));
  assert.equal(restored.items.find(item => item.id === 'description').text, '移出范围 PUBLIC');

  const again = await post('/api/programs/garden/shields/S1/lift', {});
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'shield-lifted');

  const badActor = await post('/api/programs/garden/shields', { id: 'intro', rev: 1 }, 'guest');
  assert.equal(badActor.status, 404);
  assert.equal((await badActor.json()).code, 'reviewer');
  const missing = await post('/api/programs/garden/shields', { id: 'ghost', rev: 1 });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'caption-version');
  const missingLift = await post('/api/programs/garden/shields/S8/lift', {});
  assert.equal(missingLift.status, 404);
  assert.equal((await missingLift.json()).code, 'shield');
});

test('屏蔽 POST 支持操作编号重放并保持原回执，方法与路由错误有明确状态', async t => {
  const { origin, get, post } = await launch(t);
  const payload = { request: 'shield-http-replay-001', id: 'update', rev: 1 };
  const first = await (await post('/api/programs/lights/shields', payload, 'ming')).json();
  assert.equal(first.shield.id, 'S1');
  const second = await (await post('/api/programs/lights/shields', payload, 'ming')).json();
  assert.equal(second.replayed, true);
  assert.equal(second.seq, first.seq);
  assert.equal(second.shield.id, 'S1');
  const list = await (await get('/api/programs/lights/shields')).json();
  assert.equal(list.items.length, 1);

  const reused = await post('/api/programs/lights/shields', { request: 'shield-http-replay-001', id: 'intro', rev: 1 });
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).code, 'request-reused');

  const badMethod = await fetch(origin + '/api/programs/lights/shields', { method: 'DELETE' });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get('allow'), 'GET');
  const liftGet = await fetch(origin + '/api/programs/lights/shields/S1/lift', { method: 'GET' });
  assert.equal(liftGet.status, 405);
  assert.equal(liftGet.headers.get('allow'), 'POST');
  const unknown = await get('/api/programs/lights/shields/S1');
  assert.equal(unknown.status, 404);
});
