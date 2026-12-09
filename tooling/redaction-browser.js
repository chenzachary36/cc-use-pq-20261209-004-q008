import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { Archive } from '../review/archive.js';
import { Board } from '../review/board.js';
import { seed } from '../review/samples.js';
import { close, listen, serverOf } from '../interface/server.js';
import { assets } from './assets.js';
import { browserContext, ready, sample } from './measure.js';

const clock = () => new Date('2026-12-09T13:00:00.000Z');
const BUDGET = 20 * 1024;
const CHROMIUM = process.env.CHROMIUM_EXECUTABLE ?? '/ms-playwright/chromium-1194/chrome-linux/chrome';

const directory = await mkdtemp(join(tmpdir(), 'live-review-redaction-'));
const report = { budget: null, observed: {}, requests: [] };
let browser;
let probe;
let server;
try {
  const files = await assets(join(directory, 'build'));
  const archive = new Archive(join(directory, 'review.json'));
  const board = new Board(archive, clock);
  seed(board);
  server = await serverOf(board, files);
  const origin = await listen(server);
  browser = await chromium.launch({
    executablePath: CHROMIUM,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  probe = await browserContext(browser);
  const { page } = probe;
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  // —— 冷页 + 按需构建：打开普通时间线，首批可读片段到位时的脚本累计预算 ——
  await page.goto(origin + '/?delivery=split');
  await ready(page, 'queue');
  await page.getByRole('button', { name: 'R1', exact: true }).click();
  await ready(page, 'case');
  await page.locator('ol.captions .caption').first().waitFor();
  const budgetSample = await sample(probe, 'case');
  const decoded = budgetSample.scripts.reduce((sum, item) => sum + item.decoded, 0);
  report.budget = {
    limitBytes: BUDGET,
    transferBytes: budgetSample.transfer,
    decodedBytes: decoded,
    scriptCount: budgetSample.scripts.length,
    scripts: budgetSample.scripts.map(item => ({ path: item.path, transfer: item.transfer, decoded: item.decoded })),
    verdict: decoded <= BUDGET && budgetSample.transfer <= BUDGET ? 'pass' : 'fail',
  };
  assert.ok(decoded <= BUDGET, '首批片段时解码脚本 ' + decoded + ' 字节超过 20 KiB');
  assert.ok(budgetSample.transfer <= BUDGET, '首批片段时传输脚本 ' + budgetSample.transfer + ' 字节超过 20 KiB');
  assert.equal(budgetSample.scripts.length, 3, '普通时间线关键路径只应有入口、案卷与共享控件三个脚本');
  const initialTimeline = await page.locator('ol.captions').innerText();
  assert.match(initialTimeline, /本段使用示范样品/);
  report.observed.initialTimelineHasOriginal = true;

  // —— 审核员先凭原始片段签发决定（精确历史锚点）——
  await page.getByRole('checkbox', { name: '选择 description', exact: true }).check();
  await page.getByRole('button', { name: '保存证据', exact: true }).click();
  await page.locator('aside .paper').getByText(/description · v1/).waitFor();
  await page.getByRole('combobox', { name: '处置结论', exact: true }).selectOption('clarify');
  await page.getByRole('textbox', { name: '处置说明', exact: true }).fill('已凭原始合成证据解释签发决定');
  await page.getByRole('button', { name: '确认处置', exact: true }).click();
  await ready(page, 'archive');
  const exportLink = page.locator('#work a[download]').first();
  await exportLink.waitFor();
  assert.equal(await exportLink.getAttribute('href'), '/api/cases/R1/export?rev=3');
  const archiveText = await page.locator('#work').innerText();
  assert.match(archiveText, /本段使用示范样品/);
  report.observed.certificateHref = await exportLink.getAttribute('href');

  // —— ming 在时间线对被处理片段建立隐去范围 ——
  await page.getByRole('button', { name: '返回案卷', exact: true }).click();
  await ready(page, 'case');
  await page.locator('ol.captions').getByText(/本段使用示范样品/).waitFor();
  await page.getByRole('button', { name: '隐去片段 description', exact: true }).click();
  await page.locator('ol.captions .caption-redacted').first().waitFor();
  const hiddenTimeline = await page.locator('ol.captions').innerText();
  assert.match(hiddenTimeline, /该片段暂不可看/);
  assert.ok(!hiddenTimeline.includes('本段使用示范样品'), '时间线不应显示被隐去正文');
  assert.match(hiddenTimeline, /主持人介绍节目主题/);
  assert.match(hiddenTimeline, /会在节目后补上来源/);
  const asideText = await page.locator('aside').innerText();
  assert.match(asideText, /本段使用示范样品/, '审核员证据栏仍保留原始锚点');
  report.observed.hideMarker = true;

  // —— 从上下文入口进入：锚点不可看，前后内容可读 ——
  const descriptionRow = page.locator('li.caption-row').filter({
    has: page.getByRole('button', { name: '上下文 description', exact: true }),
  });
  await page.getByRole('button', { name: '上下文 description', exact: true }).click();
  const contextPanel = descriptionRow.locator('.context-panel');
  await contextPanel.getByText('锚点片段处于有效屏蔽范围').waitFor();
  const contextText = await contextPanel.innerText();
  assert.match(contextText, /主持人介绍节目主题/);
  assert.match(contextText, /会在节目后补上来源/);
  assert.match(contextText, /该片段暂不可看/);
  assert.ok(!contextText.includes('本段使用示范样品'));
  report.observed.contextNotice = true;

  // —— 版本入口同样只给占位标记 ——
  await page.getByRole('button', { name: '版本 description', exact: true }).click();
  const historyPanel = descriptionRow.locator('.caption-history');
  await historyPanel.locator('.caption-redacted').waitFor();
  assert.ok(!(await historyPanel.innerText()).includes('本段使用示范样品'));
  report.observed.versionsRedacted = true;

  // —— 片段收到时间范围改变的修订，且仍与实际屏蔽范围相交 ——
  board.ingest('garden', {
    request: 'browser-redaction-rev2',
    items: [{ id: 'description', rev: 2, start: 7000, end: 15400, text: '修订相交文本 BROWSER-BETA' }],
  });
  await page.getByRole('button', { name: '定位秒数', exact: true }).click();
  await page.locator('ol.captions').getByText(/description · v2/).waitFor();
  await page.locator('ol.captions .caption-redacted').first().waitFor();
  const intersectTimeline = await page.locator('ol.captions').innerText();
  assert.ok(!intersectTimeline.includes('BROWSER-BETA'));
  const alternate = await page.evaluate(async () => {
    const paths = [
      '/api/programs/garden/captions?from=0',
      '/api/programs/garden/captions?from=15000',
      '/api/programs/garden/captions?after=intro&limit=1',
      '/api/programs/garden/captions/description',
      '/api/programs/garden/captions/description/context?rev=2',
      '/api/programs/garden/captions/description/compare?left=1&right=2',
    ];
    const result = {};
    for (const path of paths) result[path] = await (await fetch(path)).text();
    return result;
  });
  for (const [path, text] of Object.entries(alternate)) {
    assert.ok(!text.includes('BROWSER-BETA'), '相交修订从另一入口泄露：' + path);
  }
  report.observed.intersectingRevisionMasked = true;

  // —— 修订完全离开屏蔽范围：公开材料恢复正常核对 ——
  board.ingest('garden', {
    request: 'browser-redaction-rev3',
    items: [{ id: 'description', rev: 3, start: 20000, end: 28000, text: '完全移出范围 BROWSER-GAMMA' }],
  });
  await page.getByRole('button', { name: '定位秒数', exact: true }).click();
  await page.locator('ol.captions').getByText('完全移出范围 BROWSER-GAMMA').waitFor();
  assert.equal(await page.locator('ol.captions .caption-redacted').count(), 0);
  report.observed.movedAwayReadable = true;

  // —— 打开按需加载的屏蔽管理面板（新 chunk，不计入时间线首批预算）——
  await page.getByRole('button', { name: '屏蔽范围管理', exact: true }).click();
  await ready(page, 'shield');
  await page.locator('[data-shield="S1"]').waitFor();
  const panelText = await page.locator('#work').innerText();
  assert.match(panelText, /本段使用示范样品/, '管理面板保留内部原始锚点');
  assert.match(panelText, /进行中/);
  const shieldChunks = await page.evaluate(() =>
    performance.getEntriesByType('resource')
      .map(entry => new URL(entry.name).pathname)
      .filter(path => path.includes('/assets/split/shield-view-')));
  assert.equal(shieldChunks.length, 1);
  report.observed.shieldChunkLoaded = shieldChunks[0];

  // —— 切换到合法角色 lin 接手办理并解除范围 ——
  await page.selectOption('#actor', 'lin');
  await page.getByRole('button', { name: '返回案卷', exact: true }).click();
  await ready(page, 'case');
  assert.equal(await page.locator('input[type=checkbox][aria-label="选择 description"]').isDisabled(), true,
    '非负责人 lin 的时间线证据勾选应为只读');
  await page.getByRole('button', { name: '屏蔽范围管理', exact: true }).click();
  await ready(page, 'shield');
  await page.locator('[data-shield="S1"]').waitFor();
  await page.getByRole('button', { name: '解除屏蔽 S1', exact: true }).click();
  await page.locator('[data-shield="S1"] .shield-lifted').waitFor();
  const liftedCard = await page.locator('[data-shield="S1"]').innerText();
  assert.match(liftedCard, /已解除/);
  assert.match(liftedCard, /宋林/);
  report.observed.liftedByLin = true;

  await page.getByRole('button', { name: '返回案卷', exact: true }).click();
  await ready(page, 'case');
  await page.locator('ol.captions').getByText('完全移出范围 BROWSER-GAMMA').waitFor();
  report.observed.restoredAfterLift = true;

  assert.deepEqual(errors, [], '浏览器不应有页面脚本错误');
  report.errors = errors;
  report.requests = probe.requests.map(item => item.path).filter(path => path.startsWith('/api/') || path.startsWith('/assets/'));
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (probe) await probe.context.close();
  if (browser) await browser.close();
  await close(server);
  await rm(directory, { recursive: true, force: true });
}
