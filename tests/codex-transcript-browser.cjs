// The normal Vue controls, real disk logs, cursor API, IndexedDB and native browser
// wheel. All projects, terminal names and text in this fixture are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { chromium } = require('playwright');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-native-reading-'));
  process.env.CODEX_HOME = dir;
  process.env.TMUX_TMPDIR = dir;
  delete process.env.TMUX;
  const Manager = require('../server/services/session-manager');
  const routes = require('../server/routes/sessions');
  const project = path.join(dir, 'sample'), logs = path.join(dir, 'sessions');
  await fs.mkdir(project); await fs.mkdir(logs);
  const id = '01900000-0000-7000-8000-000000000001', otherId = id.slice(0, -1) + '2';
  const filename = path.join(logs, 'rollout-' + id + '.jsonl');
  const event = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  const msg = (text, role = 'assistant') => event('response_item', { type: 'message', role, content: [{ type: 'output_text', text }] });
  const meta = id => event('session_meta', { id, cwd: project, source: 'cli', title: '会话全文示例' });
  await fs.writeFile(filename, meta(id) + msg('从头核对执行记录', 'user') +
    Array.from({ length: 1800 }, (_, index) =>
      (index % 30 ? '' : msg('核对第 ' + (index / 30 + 1) + ' 组数据。')) +
      event('response_item', { type: 'function_call', name: 'read_sample', arguments: '{"file":"sample.txt"}' }) +
      event('response_item', { type: 'function_call_output', output: '记录 ' + index + ' · ' + '已保存的示例文字。'.repeat(26) })
    ).join('') + msg('首轮执行完毕'));
  await fs.writeFile(path.join(logs, 'rollout-' + otherId + '.jsonl'), meta(otherId) + msg('检查示例报表，看看十二个月的数据是否齐全。', 'user') +
    msg('我会核对月份、重复行和小计。') +
    event('response_item', { type: 'function_call', name: 'read_table', arguments: '{"file":"monthly-sample.csv"}' }) +
    event('response_item', { type: 'function_call_output', output: '月份    记录数\n1–3 月      3\n4–6 月      3\n7–9 月      3\n10–12 月    3' }) +
    msg('## 核对结果\n\n**十二个月的数据齐全**，每个月各有一条记录。\n\n| 季度 | 月数 |\n| --- | --- |\n| 一季度 | 3 |') +
    JSON.stringify({ type: 'event_msg', timestamp: '2026-09-01T05:16:21Z', payload: { type: 'task_complete', duration_ms: 65000 } }) + '\n');
  const manager = new Manager(12000, 12001);
  clearInterval(manager.activity.timer);
  const s = { name: 'sample-reader', createdAt: '2026-09-01T00:00:00Z', cwd: project, shell: 'codex', status: 'running',
    displayName: '阅读示例', codexThreadId: id, activity: { available: true, phase: 'idle' } };
  manager.sessions.set(s.name, s);
  let terminalConnections = 0, requestsToTerminal = 0, captureCalls = 0;
  manager.history = () => { captureCalls++; throw Error('Unexpected terminal capture'); };
  manager.ensurePane = async () => {};
  manager.activity.ready = async () => {};
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (/\/history$|\/input$|^\/terminal\//.test(req.path)) requestsToTerminal++;
    next();
  });
  // This fixture serves the tmux WebSocket protocol on either test runner.
  // A Windows Hub normally embeds a separate ConPTY worker at /terminal/.
  app.get('/api/sessions/shells', (_req, res) => res.json({ platform: 'linux', shells: manager.getShells() }));
  app.use('/api/sessions', routes(manager));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  server.on('upgrade', req => { if (/terminal/.test(req.url)) terminalConnections++; });
  const ws = require('../server/ws')(server, manager);
  const terminals = require('./synthetic-terminal.cjs')(server, manager);
  const url = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    for (const mobile of [false, true]) {
      s.status = 'running';
      s.createdAt = '2026-09-01T00:00:00Z'; s.codexThreadId = id;
      const context = await browser.newContext({ viewport: mobile ? { width: 412, height: 915 } : { width: 1440, height: 900 }, hasTouch: mobile, isMobile: mobile });
      const page = await context.newPage(); page.setDefaultTimeout(8000);
      const errors = [], ranges = [], frames = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('websocket', socket => socket.on('framesent', frame => frames.push({ url: socket.url(), data: frame.payload })));
      page.on('response', response => { if (response.url().includes('view=full')) ranges.push(response); });
      await page.goto(url);
      await page.getByRole('button', { name: '打开会话：阅读示例' }).click();
      await page.getByRole('button', { name: '实时终端', exact: true }).click();
      await require('./read-terminal-records.cjs')(page);
      await page.locator('.history.joined .transcript summary').first().waitFor();
      assert.equal(await page.locator('.terminal-host').count(), 1);
      assert.equal(await page.getByLabel('搜索全文').count(), 0);
      // After exit the same preference opens the standalone read-only history.
      s.status = 'stopped';
      await page.reload();
      const pane = page.getByRole('region', { name: '会话全文' });
      const content = () => pane.textContent();
      await page.waitForFunction(() => {
        const t = document.querySelector('.transcript');
        return t?.textContent.includes('从头核对执行记录') && t.textContent.includes('首轮执行完毕');
      });
      const summaries = pane.locator('summary');
      assert.equal(await summaries.count(), 60);
      assert((await summaries.allTextContents()).every(label => label.includes('30 次工具')), 'network pages do not split a batch');
      await summaries.first().click();
      assert((await content()).includes('read_sample'));
      assert.equal([...((await content()).matchAll(/记录 \d+ ·/g))].length, 30);
      await summaries.first().click();
      await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert(ranges.length > 1, 'The history spans multiple network pages');
      assert.equal(await page.getByLabel('消息输入', { exact: true }).count(), 0);
      const previousFrames = frames.length;
      const top = () => pane.evaluate(el => el.scrollTop);
      const initial = await top(); assert(initial > 2000);
      await context.setOffline(true);
      assert.equal(await pane.locator('details[open]').count(), 0);
      const field = page.getByLabel('搜索全文');
      await field.fill('记录 ');
      await page.waitForFunction(() => document.querySelector('.find span')?.textContent.includes('/1800'));
      await field.fill('记录 105 ·');
      await pane.getByText('记录 105 ·', {exact:true}).waitFor();
      assert.equal(await pane.locator('mark').textContent(), '记录 105 ·');
      assert(await pane.locator('mark').evaluate(el => {
        const r = el.getBoundingClientRect(), bounds = el.closest('.transcript').getBoundingClientRect();
        return r.top >= bounds.top && r.bottom <= bounds.bottom;
      }));
      await field.fill('');
      await page.getByRole('button', { name: '↓ 回到最新' }).click();
      assert.equal(await page.locator('.terminal-host').count(), 0);
      const wheelStart = await top();
      await pane.hover();
      await page.mouse.wheel(0, -90);
      await page.waitForFunction(y => document.querySelector('.transcript').scrollTop < y, wheelStart);
      const small = wheelStart - await top();
      await page.mouse.wheel(0, -850);
      await page.waitForFunction(y => document.querySelector('.transcript').scrollTop < y - 400, wheelStart - small);
      await pane.evaluate(el => { el.scrollTop = 0; });
      assert.equal(await top(), 0);
      assert.equal(await page.locator('.terminal-host').count(), 0);
      assert.equal(frames.length, previousFrames);
      const marker = mobile ? '手机增量已到' : '桌面增量已到';
      await fs.appendFile(filename, msg(marker));
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForFunction(m => document.querySelector('.transcript').textContent.includes(m), marker);
      assert.equal(await top(), 0, 'Appending must leave the reader at the first row');
      const delta = ranges.findLast(r => r.status() === 200 && new URL(r.url()).searchParams.has('after'));
      assert(delta); const wire = await delta.json();
      assert(wire.text.includes(marker)); assert(!wire.text.includes('记录 0 ·'));
      await page.getByRole('button', { name: '↓ 回到最新' }).click();
      const unchanged = page.waitForResponse(r => r.url().includes('view=full') && r.status() === 304);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await unchanged;
      const held = [];
      await page.route('**/api/sessions*', route => { held.push(route); });
      await page.route('**/api/sessions/**/mobile*', route => { held.push(route); });
      await page.reload();
      await page.waitForFunction(m => {
        const text = document.querySelector('.transcript')?.textContent;
        return text?.includes('从头核对执行记录') && text.includes(m);
      }, marker);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      for (const route of held.splice(0)) await route.continue().catch(() => {});
      s.createdAt = '2026-09-02T00:00:00Z'; s.codexThreadId = otherId;
      manager.emit('session:renamed', manager.serialize(s));
      await page.reload();
      const menu = page.getByRole('button', { name: '会话列表', exact: true });
      if (await menu.getAttribute('aria-expanded') === 'false') await menu.click();
      await page.getByRole('button', { name: '打开会话：阅读示例' }).click();
      await page.getByRole('button', { name: mobile ? '显示执行过程' : '全文', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.transcript')?.textContent.includes('十二个月的数据齐全'));
      assert(!(await content()).includes('从头核对执行记录'));
      assert.equal(await pane.locator('h2').innerText(), '核对结果');
      assert.equal(await pane.locator('strong').innerText(), '十二个月的数据齐全');
      assert.equal(await pane.locator('table tbody td').first().innerText(), '一季度');
      assert((await content()).includes('13:16:21 完成 · 用时 1 分 5 秒'));
      assert(!(await content()).includes('**十二个月'));
      await page.getByLabel('搜索全文').fill('数据齐全');
      await pane.locator('strong mark').waitFor();
      await page.getByLabel('搜索全文').fill('');
      if (process.env.HUB_TRANSCRIPT_PREVIEW && !mobile) {
        await page.setViewportSize({ width: 1160, height: 760 });
        await page.screenshot({ path: process.env.HUB_TRANSCRIPT_PREVIEW });
      }
      assert.deepEqual(errors, []);
      console.log('PASS', mobile ? '412 x 915' : '1440 x 900', 'offline wheel', small, 'px, 1800 results, cached reopen, incremental body', Buffer.byteLength(JSON.stringify(wire)), 'bytes, replacement isolation');
      await context.close();
    }
    // Cross the browser's long-document threshold. Only the current section is
    // rendered. The previous section must reopen from disk with data transport off.
    const largeFile = path.join(logs, 'rollout-' + otherId + '.jsonl');
    const handle = await fs.open(largeFile, 'w');
    try {
      await handle.writeFile(meta(otherId) + msg('很长记录的第一行'));
      for (let i = 0; i < 26; i++) {
        await handle.writeFile(event('response_item', { type: 'function_call_output', output: '一行示例记录。'.repeat(6).concat('\n').repeat(7800) }));
      }
      await handle.writeFile(msg('很长记录的最后一行'));
    } finally { await handle.close(); }
    const longPage = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await longPage.goto(url);
    await longPage.getByRole('button', { name: '打开会话：阅读示例' }).click();
    await longPage.getByRole('button', { name: '全文', exact: true }).click();
    await longPage.waitForFunction(() => document.querySelector('.sections') && !document.querySelector('.transcript .hint'));
    const savedHead = await longPage.evaluate(key => new Promise(resolve => {
      const open = indexedDB.open('ttyd-hub-transcripts-v1');
      open.onsuccess = () => {
        const db = open.result, row = db.transaction('heads').objectStore('heads').get(key);
        row.onsuccess = () => { resolve(row.result); db.close(); };
      };
    }), JSON.stringify(['thread', project, otherId]));
    assert(savedHead?.after && savedHead.before === null, 'The complete history must be on disk when loading finishes');
    // On a busy device the disk can take longer to open than a network round trip.
    await longPage.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, ...args) => {
        const request = open(name, ...args);
        if (name === 'ttyd-hub-transcripts-v1') {
          const success = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess');
          Object.defineProperty(request, 'onsuccess', {
            set(callback) { success.set.call(request, event => setTimeout(() => callback.call(request, event), 700)); },
          });
        }
        return request;
      };
    });
    const reopened = [];
    longPage.on('request', req => {
      const query = new URL(req.url()).searchParams;
      if (query.get('view') === 'full') reopened.push(query);
    });
    await longPage.reload();
    await longPage.getByText(/很长记录的最后一行/).first().waitFor();
    await longPage.context().setOffline(true);
    await longPage.getByLabel('搜索全文').fill('很长记录的第一行');
    await longPage.locator('.transcript mark').waitFor();
    await longPage.getByLabel('搜索全文').fill('');
    await longPage.getByRole('button', { name: '↓ 回到最新' }).click();
    const prev = longPage.getByRole('button', { name: '上一段' });
    assert(reopened.every(query => query.has('after')), 'A complete cached reload only checks for new records');
    while (await prev.isEnabled()) await prev.click();
    await longPage.waitForFunction(() => document.querySelector('.transcript')?.textContent.includes('很长记录的第一行'));
    const next = longPage.getByRole('button', { name: '下一段' });
    while (await next.isEnabled()) await next.click();
    await longPage.waitForFunction(() => document.querySelector('.transcript')?.textContent.includes('很长记录的最后一行'));
    await longPage.close();
    console.log('PASS 202800-line local sections, first and last available offline after a new document load');
    s.codexThreadId = id;
    const blocked = await browser.newPage({ viewport: { width: 1150, height: 900 } });
    await blocked.addInitScript(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, ...args) => name === 'ttyd-hub-transcripts-v1' ? new EventTarget() : open(name, ...args);
    });
    await blocked.goto(url);
    await blocked.getByRole('button', { name: '打开会话：阅读示例' }).click();
    await blocked.getByRole('button', { name: '全文', exact: true }).click();
    await blocked.waitForFunction(() => document.querySelector('.transcript')?.textContent.includes('从头核对执行记录'), null, { timeout: 8000 });
    await blocked.close();
    console.log('PASS online reading when the transcript database does not open');
    // The production archive sweep uses its normal expiry check with a controlled clock.
    const activeConnections = terminalConnections;
    assert(activeConnections > 0, 'Running readers open the real terminal');
    s.status = 'stopped';
    const tm = (...args) => execFileSync('tmux', args, { stdio: 'ignore' });
    if (process.platform === 'linux') tm('new-session', '-d', '-s', s.name, 'sleep 120');
    manager.archive(s.name);
    await manager.purgeExpired(Date.parse(s.expiresAt) + 1);
    assert.equal(manager.sessions.size, 0);
    if (process.platform === 'linux') assert.throws(() => tm('has-session', '-t', '=' + s.name));
    const page = await browser.newPage({ viewport: { width: 1150, height: 900 } });
    let creates = 0; page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/api/sessions')) creates++; });
    await page.goto(url); await page.getByText('归档（0）', { exact: true }).click();
    await page.getByRole('button', { name: '查看历史全文' }).click();
    const folder = page.locator('button.project').filter({ hasText: 'sample' });
    await folder.waitFor();
    if (await folder.getAttribute('aria-expanded') !== 'true') await folder.click();
    await page.locator('label.history-row').filter({ has: page.locator(`input[value="${id}"]`) }).click();
    await page.getByRole('button', { name: '只读查看全文' }).click();
    await page.waitForFunction(() => {
      const text = document.querySelector('.transcript')?.textContent;
      return text?.includes('从头核对执行记录') && text.includes('手机增量已到');
    });
    assert.equal(creates, 0); assert.equal(manager.sessions.size, 0);
    assert.equal(terminalConnections, activeConnections); assert.equal(requestsToTerminal, 0); assert.equal(captureCalls, 0);
    console.log('PASS archive expiry, independent browser reads both ends, 0 terminal connections, inputs, captures or launches');
  } finally {
    await browser.close(); terminals.close(); manager.cleanup();
    ws.clients.forEach(socket => socket.terminate()); ws.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
