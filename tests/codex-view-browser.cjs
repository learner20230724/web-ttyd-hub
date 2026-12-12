// Exercise the actual creation dialog, socket notification and refresh path
// without launching a shell or changing a real conversation.
const { EventEmitter, once } = require('node:events');
const assert = require('node:assert/strict');
const express = require('express');
const { chromium } = require('playwright');
const path = require('node:path');

(async () => {
  const events = new EventEmitter(), sessions = [], inputs = [];
  const app = express();
  app.use(express.json());
  app.get('/api/sessions', (_req, res) => res.json({ sessions }));
  app.get('/api/sessions/shells', (_req, res) => res.json({ platform: 'linux', shells: [{ id: 'codex', name: 'Codex' }] }));
  app.get('/api/sessions/projects', (_req, res) => res.json({ projects: [{ name: '样例', path: '/sample' }] }));
  app.get('/api/sessions/codex-history', (_req, res) => res.json({ sessions: [], total: 0, nextOffset: null }));
  app.post('/api/sessions', (_req, res) => {
    sessions.push({ name: 'sample', displayName: '样例', shell: 'codex', status: 'running',
      createdAt: new Date().toISOString(), activity: { detected: true, phase: 'idle', available: true } });
    res.status(201).json(sessions[0]);
  });
  app.get('/api/sessions/:name/mobile', (_req, res) => res.json({ text: '示例', messages: [] }));
  app.post('/api/sessions/:name/input', (req, res) => { inputs.push(req.body); res.json({ ok: true }); });
  app.get('/api/sessions/:name/questions', (_req, res) => res.json({ requests: [], supported: false }));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  const server = app.listen(0, '127.0.0.1');
  require('../server/ws')(server, events);
  server.on('upgrade', (req, socket) => { if (req.url !== '/ws') socket.destroy(); });
  await once(server, 'listening');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    for (const mobile of [false, true]) {
      sessions.length = 0;
      inputs.length = 0;
      const page = await browser.newPage({ viewport: mobile ? { width: 412, height: 915 } : { width: 1220, height: 860 },
        isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(6000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('http://127.0.0.1:' + server.address().port);
      await page.locator('button[title="新建会话"]').click();
      await page.locator('.modal-footer .btn-primary').click();
      const full = page.locator('.reading-views button').filter({ hasText: '全文' });
      const live = page.locator('button[aria-label="实时终端"]');
      await live.waitFor();
      await full.click();
      await live.click();
      assert.equal(await live.getAttribute('aria-current'), 'true');
      const id = '01900000-0000-7000-8000-000000000001';
      sessions[0].codexThreadId = id;
      const changed = page.waitForResponse(async res => new URL(res.url()).pathname === '/api/sessions' &&
        (await res.json()).sessions[0]?.codexThreadId === id);
      events.emit('session:identity', sessions[0]);
      await changed;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await live.getAttribute('aria-current'), 'true', 'First thread ID cannot reset the view');
      await page.reload();
      await page.locator('button[aria-label="实时终端"][aria-current="true"]').waitFor();
      await full.click();
      const draft = page.getByLabel('消息输入', { exact: true });
      await draft.fill('保留这个草稿');
      await page.getByRole('button', { name: '切换模型' }).click();
      await page.locator('.inline-terminal .terminal-host').waitFor();
      assert.equal(await full.getAttribute('aria-pressed'), 'true');
      assert.deepEqual(inputs, [{ text: '/model', key: 'Enter' }]);
      await page.getByText('收起终端', { exact: true }).click();
      assert.equal(await draft.inputValue(), '保留这个草稿');
      assert.deepEqual(errors, []);
      console.log('PASS', mobile ? 'mobile' : 'desktop', 'late thread binding, persisted terminal choice, inline /model, preserved draft');
      await page.close();
    }
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
