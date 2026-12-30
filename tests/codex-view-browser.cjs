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
  const terminal = require('./synthetic-terminal.cjs')(server, { sessions: { get: name => sessions.find(s => s.name === name) } });
  await once(server, 'listening');
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    for (const mobile of [false, true]) {
      sessions.length = 0;
      inputs.length = 0;
      const page = await browser.newPage({ viewport: mobile ? { width: 412, height: 915 } : { width: 1220, height: 860 },
        isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(6000);
      const errors = [], frames = [];
      let connections = 0;
      page.on('websocket', ws => {
        if (ws.url().includes('/ws/terminal/')) {
          connections++;
          ws.on('framesent', event => frames.push(JSON.parse(event.payload)));
        }
      });
      const ready = () => page.waitForFunction(() => document.querySelector('.terminal-host')?.terminal?.options.disableStdin === false);
      page.on('pageerror', error => errors.push(error.message));
      await page.goto('http://127.0.0.1:' + server.address().port);
      await page.locator('button[title="新建会话"]').click();
      await page.locator('.modal-footer .btn-primary').click();
      const live = page.getByRole('button', {name:'实时终端', exact:true});
      await live.waitFor();
      assert.deepEqual(await page.locator('.reading-views button').allTextContents(), ['回答', '实时终端']);
      assert.equal(await live.count(), 1);
      const draft = page.getByLabel('消息输入', { exact: true });
      await draft.fill('保留这个草稿');
      terminal.hold(true);
      await live.click();
      await page.keyboard.type('/mod');
      await page.keyboard.press('Tab');
      await page.waitForFunction(() => !!document.querySelector('.terminal-host')?.terminal);
      assert.equal(frames.filter(m => m.type === 'input').length, 0);
      terminal.hold(false);
      await ready();
      await page.waitForTimeout(100);
      assert.equal(frames.filter(m => m.type === 'input').map(m => m.data).join(''), '/mod\t');
      frames.length = 0;
      assert.equal(await draft.count(), 0);
      await page.evaluate(() => { window.screenBefore = document.querySelector('.terminal-host').terminal; });
      await live.click();
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      const id = '01900000-0000-7000-8000-000000000001';
      sessions[0].codexThreadId = id;
      const changed = page.waitForResponse(async res => new URL(res.url()).pathname === '/api/sessions' &&
        (await res.json()).sessions[0]?.codexThreadId === id);
      events.emit('session:identity', sessions[0]);
      await changed;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await live.getAttribute('aria-pressed'), 'true', 'First thread ID cannot reset the view');
      assert.equal(await page.evaluate(() => window.screenBefore === document.querySelector('.terminal-host').terminal), true);
      assert.equal(connections, 1);
      // A saved choice from before the two buttons were merged must still reopen the terminal.
      await page.evaluate(() => {
        const key = Object.keys(localStorage).find(k => k.startsWith('web-ttyd-hub.session-view.v1:'));
        if (localStorage.getItem(key) !== 'terminal') throw new Error('missing terminal preference');
        localStorage.setItem(key, 'full');
      });
      await page.reload();
      await page.locator('.terminal-choice[aria-pressed="true"]').waitFor();
      await ready();
      const host = page.locator('.terminal-host');
      await page.waitForTimeout(200);
      const before = await host.screenshot();
      const size = await host.evaluate(el => [el.terminal.cols, el.terminal.rows]);
      await live.click();
      const after = await host.screenshot();
      assert(before.equals(after), 'Re-selecting the terminal preserves the original pixels');
      assert.deepEqual(await host.evaluate(el => [el.terminal.cols, el.terminal.rows]), size);
      assert.equal(connections, 2, 'View switching does not reconnect');
      assert.equal(await live.getAttribute('aria-pressed'), 'true');
      await page.keyboard.type('/mod');
      if (mobile) await page.locator('.terminal-keys').getByText('Tab').tap();
      else await page.keyboard.press('Tab');
      await page.waitForTimeout(100);
      const typed = () => frames.filter(frame => frame.type === 'input').map(frame => frame.data).join('');
      assert.equal(typed(), '/mod\t');
      assert.deepEqual(inputs, []);
      await host.hover(); await page.mouse.wheel(0, -150);
      await page.waitForFunction(() => {
        const host = document.querySelector('.terminal-host'), b = host.terminal.buffer.active;
        const box = host.querySelector('.xterm-screen').getBoundingClientRect();
        const line = document.elementFromPoint(box.left + 14, box.top + 8)?.closest('.terminal-row');
        return line && line.textContent.trim() === b.getLine(b.baseY - Math.ceil(142 * host.terminal.rows / box.height)).translateToString(true);
      });
      assert.equal(await page.locator('.history-search,.find,[aria-label="搜索全文"]').count(), 0);
      assert(await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'f', ctrlKey: true, cancelable: true }))), 'Hub must not intercept Ctrl+F');
      await page.keyboard.press('Escape');
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(100);
      assert.equal(typed(), '/mod\t\x1b[B', 'Scrolling and returning to the cursor never send keys');
      await page.locator('.reading-views button').first().click();
      assert.equal(await draft.inputValue(), '保留这个草稿');
      terminal.hold(true);
      await live.click();
      await page.keyboard.type('/abandon');
      await page.locator('.reading-views button').first().click();
      terminal.hold(false);
      await live.click();
      await ready();
      await page.waitForTimeout(100);
      assert(!typed().includes('abandon'), 'Leaving before connection cancels the opening draft');
      assert.deepEqual(errors, []);
      console.log('PASS', mobile ? 'mobile' : 'desktop', 'late thread binding, persisted terminal choice, same renderer and pixels, raw Tab, local scroll + Esc, preserved draft');
      await page.close();
    }
  } finally { await browser.close(); terminal.close(); server.closeAllConnections(); server.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
