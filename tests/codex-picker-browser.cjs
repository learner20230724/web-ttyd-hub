// Browser regression with synthetic projects/history only; never launches Codex.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const express = require('express');
const { chromium } = require('playwright');
const setupWebSocket = require('../server/ws');
const root = path.join(__dirname, '..');
const output = path.join(root, 'output/playwright');
const fixtures = [
  Array.from({ length: 24 }, (_, i) => `旧会话 ${i + 1}`),
  ['核对地图标记', '修复历史记录', '整理周末路线', '检查超长文件名 ' + 'route-plan-'.repeat(12)]
].map((titles, group) => titles.map((title, i) => ({
  id: '01900000-0000-7000-8000-' + String(group * 100 + i + 1).padStart(12, '0'),
  title, updatedAt: new Date(Date.UTC(2026, 9, 3, 16 - i)).toISOString()
})));
const idA = fixtures[0][0].id, idB = fixtures[1][1].id;
const app = express(); app.use(express.json());
let platform, sessions = [], requests = [];
const projects = () => platform === 'win32' ? ['C:\\Projects\\中文 A', 'C:\\Projects\\B'] : ['/srv/projects/中文 A', '/srv/projects/B'];
app.get('/api/sessions', (_req, res) => res.json({ sessions }));
app.get('/api/sessions/shells', (_req, res) => res.json({ platform, shells: [{ id: 'codex', name: 'Codex' }] }));
app.get('/api/sessions/projects', (_req, res) => res.json({ projects: projects().map((p, i) => ({ name: `项目 ${i ? 'B' : 'A'}`, path: p, sessionCount: fixtures[i].length })) }));
app.get('/api/sessions/codex-history', (req, res) => {
  const rows = fixtures[projects().indexOf(req.query.cwd)] || [];
  const found = rows.filter(row => !req.query.q || row.title.includes(req.query.q));
  res.json({ sessions: found, total: found.length, nextOffset: null });
});
app.get('/api/sessions/codex-history/:id', (req, res) => {
  const b = req.params.id === idB;
  setTimeout(() => res.json({ id: req.params.id, messages: [{ role: 'user', text: b ? '<img src=x onerror=alert(1)> B question' : 'STALE A PREVIEW' }, { role: 'assistant', text: b ? 'B answer' : 'A answer' }] }), b ? 10 : 250);
});
app.post('/api/sessions', (req, res) => {
  requests.push(req.body);
  const session = { name: 'fixture-session-' + requests.length, displayName: req.body.name || '恢复会话', shell: 'codex', status: 'stopped', createdAt: new Date().toISOString() };
  sessions.push(session); res.status(201).json(session);
});
app.use(express.static(path.join(root, 'server/public')));
app.get('/', (_req, res) => res.sendFile(path.join(root, 'server/public/index.html')));

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const server = app.listen(0, '127.0.0.1'); setupWebSocket(server, new EventEmitter());
  await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    for (const [target, mobile] of [['linux', false], ['win32', true]]) {
      platform = target; sessions = []; requests = [];
      const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1100, height: 850 },
        isMobile: mobile, hasTouch: mobile
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      const errors = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      const dialog = page.getByRole('dialog');
      const primary = dialog.locator('.modal-footer .btn-primary');
      const project = page.getByLabel('Codex 项目目录');
      const radio = id => dialog.locator(`input[name="codex-history"][value="${id}"]`);
      const row = id => dialog.locator('label.history-row').filter({ has: page.locator(`input[value="${id}"]`) });
      const choose = id => mobile ? row(id).tap() : row(id).click();
      const search = dialog.locator('#history-search');
      const searchButton = dialog.getByRole('button', { name: '搜索会话' });
      const ensureRows = async group => {
        const expected = fixtures[group];
        await row(expected.at(-1).id).waitFor();
        const rows = dialog.locator('.history-list label.history-row').filter({ has: page.locator('input:not([value=""])') });
        assert.deepEqual(await rows.locator('input').evaluateAll(els => els.map(el => el.value)), expected.map(t => t.id));
        const text = await rows.allTextContents();
        for (const [i, thread] of expected.entries()) {
          assert.ok(text[i].includes(thread.title), 'Each history row shows its title');
          assert.match(text[i].replace(thread.title, ''), /\d/, 'Each history row shows an update time');
        }
      };
      const shot = name => page.screenshot({ path: path.join(output, `codex-picker-${name}${target}.png`), animations: 'disabled' });
      const openSidebar = async () => {
        if (mobile) await page.getByRole('button', { name: '会话列表', exact: true, expanded: false }).tap();
      };
      if (mobile) await page.locator('button[title="新建会话"]').tap();
      else await page.getByRole('button', { name: /Create First Session/ }).click();
      await ensureRows(0);
      assert.ok(await radio('').isChecked());
      await row(fixtures[0].at(-1).id).scrollIntoViewIfNeeded();
      assert.ok(await dialog.evaluate(el => [...el.querySelectorAll('*')].some(child => child.scrollTop > 0)),
        'Scrolling reaches the last row of a long history');
      await Promise.all([page.waitForRequest(req => req.url().includes('/codex-history/' + idA)), choose(idA)]);
      await project.selectOption(projects()[1]);
      await ensureRows(1);
      assert.ok(await radio('').isChecked(), 'Changing project must clear the previous thread');
      assert.ok(!await search.isVisible(), 'Browsing all four rows must not require a search');
      assert.ok(await dialog.evaluate(el => [el, el.querySelector('.modal-body'), el.querySelector('.history-list')]
        .every(node => node.scrollWidth <= node.clientWidth + 1)), 'Long titles must fit the dialog');
      await shot('');
      await choose(idB);
      await page.getByText('B answer', { exact: true }).waitFor();
      await page.waitForTimeout(300);
      assert.equal(await page.getByText('STALE A PREVIEW', { exact: true }).count(), 0);
      assert.equal(await page.locator('.history-preview img').count(), 0, 'Preview must not render HTML');
      assert.equal(requests.length, 0, 'Selecting a row only previews it');
      await page.locator('.history-preview').scrollIntoViewIfNeeded();
      await shot('preview-');
      await page.getByRole('button', { name: '恢复 / 打开会话', exact: true }).click();
      await page.waitForSelector('.modal-overlay', { state: 'detached' });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].cwd, projects()[1]); assert.equal(requests[0].resumeThreadId, idB);

      await openSidebar();
      await page.locator('button[title="新建会话"]').click();
      await ensureRows(1);
      assert.ok(await radio('').isChecked(), 'Opening the same project must default to a blank session');
      await searchButton.click();
      await search.fill('no-match');
      await dialog.getByText(/没有匹配的会话/).waitFor();
      assert.equal(await radio(idB).count(), 0);
      await search.fill('');
      await ensureRows(1);
      await search.fill('修复');
      await row(idB).waitFor();
      assert.equal(await row(fixtures[1][0].id).count(), 0);
      await choose(idB);
      await page.getByText('B answer', { exact: true }).waitFor();
      await project.selectOption(projects()[0]);
      await ensureRows(0);
      if (await search.isVisible()) assert.equal(await search.inputValue(), '');
      assert.equal(await dialog.locator('.history-preview').count(), 0);
      assert.ok(await radio('').isChecked());
      await primary.click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(requests.length, 2);
      assert.equal(requests[1].cwd, projects()[0]);
      assert.ok(!Object.hasOwn(requests[1], 'resumeThreadId'), 'A blank session must not reuse a prior selection');

      await openSidebar();
      await page.locator('.archive-section summary').click();
      await page.getByRole('button', { name: '查看历史全文' }).click();
      await project.selectOption(projects()[1]);
      await ensureRows(1);
      assert.equal(await radio('').count(), 0, 'Read-only history has no new session option');
      assert.equal(await primary.count(), 0);
      await choose(idB);
      await dialog.getByRole('button', { name: '只读查看全文' }).waitFor();
      assert.equal(requests.length, 2);
      assert.deepEqual(errors, []);
      console.log(`PASS ${target}: direct history list, scrolling, filtering, safe previews, resume, blank and read-only modes`);
      await context.close();
    }
  } finally { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
