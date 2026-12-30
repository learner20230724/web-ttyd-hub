const readTerminalRecords = require('./read-terminal-records.cjs');
// Real Vue renderer with synthetic HTTP data. Distinguish source availability,
// cached readable dialogue and actual transport failures without terminal input.
const assert = require('node:assert/strict');
const express = require('express');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { chromium } = require('playwright');
const setupWebSocket = require('../server/ws');
const SessionSync = require('../server/services/session-sync');
const contentResponse = require('../server/services/content-response');

const createdAt = '2026-10-24T00:00:00Z';
const savedReply = '合成已取得回答：这条完整回复不应同时显示读取失败。';
const fullDetail = 'SYNTHETIC_TOOL_DETAIL_ONLY_IN_FULL';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) { if (await predicate()) return; await pause(25); }
  throw Error('Timed out: ' + label);
}

const phone = { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true };

async function fixture(browser, initialMode = 'structured', initialPhase = 'final_answer', device = phone) {
  const session = { name: 'answer-fixture', displayName: '回答展示合成会话', createdAt, shell: 'codex', status: 'running',
    activity: { available: true, detected: true, busy: false, phase: 'completed', completed: 't1' } };
  const manager = new EventEmitter(); manager.sessions = new Map([[session.name, session]]);
  manager.list = () => [...manager.sessions.values()]; manager.sync = new SessionSync(manager);
  manager.sync.restore({ revision: 1, read: { [session.name]: { createdAt, completed: 't1' } },
    layout: { order: [session.name], pinned: [] } });
  let mode = initialMode, phase = initialPhase, reply = savedReply;
  let answerRequests = 0, fallbackResponses = 0, inputs = 0;
  const writes = [], reads = [];
  const app = express(); app.use(express.json());
  app.get('/api/sessions', (_req, res) => res.json({ sessions: manager.list(), shared: manager.sync.snapshot() }));
  app.get('/api/sessions/shells', (_req, res) => res.json({ platform: 'linux', shells: [{ id: 'codex', name: 'Codex' }] }));
  app.get('/api/sessions/:name/questions', (_req, res) => res.json({ supported: false, requests: [] }));
  app.get('/api/sessions/:name/mobile', (req, res) => {
    assert.equal(req.params.name, session.name);
    assert.equal(req.headers['x-ttyd-generation'], createdAt);
    const completed = session.activity.completed;
    if (req.query.view === 'full') return contentResponse(req, res, { text: fullDetail + '\n' + reply, completed });
    answerRequests++;
    if (mode === 'failure') return res.status(500).json({ error: 'Synthetic answer HTTP failure' });
    if (mode === 'fallback') {
      fallbackResponses++;
      return contentResponse(req, res, { text: fullDetail + '\n' + reply, completed });
    }
    contentResponse(req, res, { messages: [{ id: 'stable-message-id', role: 'assistant', phase, text: reply }], completed });
  });
  app.post('/api/sessions/sync', (req, res) => {
    writes.push(req.body.type);
    assert.equal(req.body.type, 'read', 'The only permitted fixture write is a synthetic read receipt');
    reads.push(req.body); res.json(manager.sync.apply(req.body));
  });
  app.post('/api/sessions/:name/input', (_req, res) => { inputs++; res.sendStatus(405); });
  app.get('/fixture-file.html', (_req, res) => res.send('<h1>Synthetic file</h1>'));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  const server = app.listen(0, '127.0.0.1'), wss = setupWebSocket(server, manager); await once(server, 'listening');
  const terminals = require('./synthetic-terminal.cjs')(server, { sessions: new Map([[session.name, session]]) });
  const context = await browser.newContext(device);
  await context.addInitScript(({ name, createdAt }) => {
    localStorage.setItem('web-ttyd-hub.last-session.v1', JSON.stringify({ name, createdAt }));
    localStorage.setItem('web-ttyd-hub.shared-migrated.v1', '1');
    Object.defineProperty(document, 'hasFocus', { value: () => true });
  }, { name: session.name, createdAt });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('.mobile-session-title').waitFor({ timeout: 3000 });
  return {
    page, reads, writes, errors, manager,
    get inputs() { return inputs; }, get answerRequests() { return answerRequests; }, get fallbackResponses() { return fallbackResponses; },
    setMode(value) { mode = value; },
    setPhase(value) { phase = value; },
    setReply(value) { reply = value; },
    complete(token) {
      session.activity = { ...session.activity, completed: token };
      manager.emit('session:activity', session);
    },
    refresh() { return page.evaluate(() => window.dispatchEvent(new Event('online'))); },
    async advanceClock() {
      await page.evaluate(() => { const original = Date.now; Date.now = () => original() + 20000; });
      await page.waitForTimeout(1100); // Let the existing one-second UI clock observe the new time.
    },
    async close() {
      assert.equal(inputs, 0, 'Answer/status verification must never submit terminal input');
      assert.deepEqual(errors, []);
      await context.close(); wss.clients.forEach(client => client.terminate()); wss.close(); terminals.close();
      server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    },
  };
}

async function readableCache(browser) {
  const f = await fixture(browser);
  try {
    await f.page.getByText(savedReply, { exact: true }).waitFor({ timeout: 2000 });
    f.setMode('fallback'); await f.refresh();
    await until(() => f.fallbackResponses > 0, 'successful terminal fallback');
    await f.advanceClock();
    assert.equal(await f.page.locator('.message').count(), 0);
    assert.equal(await f.page.locator('.terminal-segments').count(), 0);
    assert.equal(await f.page.locator('.answer-placeholder').count(), 1);
    assert.doesNotMatch(await f.page.locator('.mobile-reading').innerText(), /暂时无法读取回答|正在自动重试/);
  } finally { await f.close(); }
}

async function successfulFallback(browser) {
  const f = await fixture(browser, 'fallback');
  try {
    await until(() => f.fallbackResponses > 0, 'first successful fallback');
    await f.advanceClock();
    await f.page.locator('.answer-placeholder').waitFor({ timeout: 1500 });
    assert.doesNotMatch(await f.page.locator('.mobile-reading').innerText(), /暂时无法读取回答|正在自动重试/);
    assert.equal(await f.page.locator('.terminal-segments').count(), 0, 'Terminal output belongs only to full view');
    f.setReply('New live output while the source remains unavailable'); await f.refresh();
    assert.equal(await f.page.getByText(/New live output while the source remains unavailable/).count(), 0);
    await f.page.getByRole('button', { name: '实时终端', exact: true }).tap();
    await readTerminalRecords(f.page);
    await f.page.getByText(new RegExp(fullDetail)).waitFor({ timeout: 1500 });
    assert.equal(await f.page.locator('.message').count(), 0);
    await f.page.getByRole('button', { name: '隐藏执行过程', exact: true }).tap();
    await f.page.locator('.answer-placeholder').waitFor({ timeout: 1500 });
  } finally { await f.close(); }
}

async function actualFailure(browser) {
  const f = await fixture(browser, 'failure');
  try {
    await f.page.getByText('暂时无法读取回答，正在自动重试。', { exact: true }).waitFor({ timeout: 2000 });
    await until(() => f.answerRequests >= 2, 'a real failed request automatically retries');
    assert.equal(await f.page.locator('.message').count(), 0);
    assert.equal(await f.page.getByText('对话记录尚未就绪，可先查看全文。', { exact: true }).count(), 0);
    f.setMode('structured'); await f.refresh();
    await f.page.getByText(savedReply, { exact: true }).waitFor({ timeout: 2000 });
    await until(async () => await f.page.locator('.answer-placeholder, .mobile-error').count() === 0, 'a recovered request clears its error');
  } finally { await f.close(); }
}

async function messagePhase(browser) {
  const f = await fixture(browser, 'structured', 'commentary');
  try {
    await f.page.locator('.message.assistant .speaker').getByText('Codex · 工作进展', { exact: true }).waitFor({ timeout: 2000 });
    f.setPhase('final_answer'); await f.refresh();
    await f.page.locator('.message.assistant .speaker').getByText('Codex · 回复', { exact: true }).waitFor({ timeout: 2000 });
    assert.equal(await f.page.getByText(savedReply, { exact: true }).count(), 1, 'The same message ID/text remains present when only its phase changes');
  } finally { await f.close(); }
}

async function retainedReadGuard(browser) {
  const f = await fixture(browser);
  try {
    await f.page.getByText(savedReply, { exact: true }).waitFor({ timeout: 2000 });
    f.setMode('fallback'); f.complete('t2');
    await until(() => f.fallbackResponses > 0, 'new-completion fallback response');
    await f.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await f.page.waitForTimeout(350);
    assert.equal(await f.page.locator('.message').count(), 0);
    assert.equal(await f.page.locator('.terminal-segments').count(), 0);
    assert.equal(f.reads.some(read => read.completed === 't2'), false,
      'Showing retained t1 cannot acknowledge t2 merely because the latest terminal fallback carries t2');
    assert.equal(f.manager.sync.snapshot().read['answer-fixture'].completed, 't1');
    const next = '合成 t2 最新回答：只有这条真正显示以后才能标记已读。';
    f.setReply(next); f.setMode('structured'); await f.refresh();
    await f.page.getByText(next, { exact: true }).waitFor({ timeout: 2000 });
    await until(() => f.manager.sync.snapshot().read['answer-fixture'].completed === 't2', 'rendered t2 read acknowledgement');
    assert.equal(f.reads.filter(read => read.completed === 't2').length, 1);
  } finally { await f.close(); }
}

async function conversationLinks(browser) {
  const external = 'https://external.example.test/guide';
  const links = `\n\n[同站文件](/fixture-file.html)\n\n<a href="/fixture-file.html?preview" download>文件预览</a>\n\n<a href="${external}" target="_self" rel="opener">站外网页</a>\n\n<a href="javascript:alert(1)">不安全链接</a>\n\n`;
  const filler = '\n\n合成历史，仅供滚动测试。'.repeat(40);
  for (const device of [{ viewport: { width: 1200, height: 800 } }, phone]) {
    const f = await fixture(browser, 'structured', 'final_answer', device);
    try {
      const { page } = f;
      const initialUrl = page.url();
      const context = page.context();
      await context.route(external, route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic guide</h1>' }));
      f.setReply(filler + links + filler); await f.refresh();
      const draft = page.getByRole('textbox', { name: '消息输入' });
      await draft.fill('未发送的合成草稿');
      const reading = page.locator('.mobile-reading');
      for (const [label, url, heading] of [
        ['同站文件', new URL('/fixture-file.html', initialUrl).href, 'Synthetic file'],
        ['文件预览', new URL('/fixture-file.html?preview', initialUrl).href, 'Synthetic file'],
        ['站外网页', external, 'Synthetic guide'],
      ]) {
        const link = page.getByRole('link', { name: label });
        await link.scrollIntoViewIfNeeded();
        const position = await reading.evaluate(el => el.scrollTop);
        assert(position > 0);
        const [opened] = await Promise.all([
          context.waitForEvent('page', { timeout: 5000 }),
          device.hasTouch ? link.tap() : link.press('Enter'),
        ]);
        assert.equal(opened.url(), url);
        await opened.getByRole('heading', { name: heading }).waitFor();
        assert.deepEqual(await opened.evaluate(() => [window.opener, document.referrer]), [null, '']);
        await opened.close();
        assert.equal(page.url(), initialUrl);
        assert.equal(await page.locator('.mobile-session-title').innerText(), '回答展示合成会话');
        assert.equal(await draft.inputValue(), '未发送的合成草稿');
        assert.equal(await reading.evaluate(el => el.scrollTop), position);
      }
      assert.equal(await reading.getByText('不安全链接').getAttribute('href'), null);
    } finally { await f.close(); }
  }

  const webview = 'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36';
  for (const suffix of ['', ' TTYdHub']) {
    const f = await fixture(browser, 'structured', 'final_answer', { ...phone, userAgent: webview + suffix });
    try {
      f.setReply(links); await f.refresh();
      const link = f.page.getByRole('link', { name: '同站文件' });
      await link.waitFor();
      assert.equal(await link.getAttribute('target'), suffix ? '_blank' : null);
    } finally { await f.close(); }
  }
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const failures = [];
  try {
    for (const [name, run] of [['readable-cache', readableCache], ['successful-fallback', successfulFallback],
      ['actual-http-failure', actualFailure], ['message-phase', messagePhase], ['retained-read-guard', retainedReadGuard],
      ['conversation-links', conversationLinks]]) {
      if (process.env.HUB_ANSWER_CASE && process.env.HUB_ANSWER_CASE !== name) continue;
      try { await run(browser); console.log(`PASS answer presentation ${name}: no terminal input`); }
      catch (error) { failures.push(name); console.error(`FAIL answer presentation ${name}: ${error.message}`); }
    }
    assert.deepEqual(failures, [], 'Readable content, source readiness and real failures must have distinct presentation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
