// npm run build && node tests/device-navigation-browser.cjs
// All device routes, data, frames and terminal streams are synthetic and confined to loopback.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const android = 'Mozilla/5.0 (Linux; Android 15; wv) AppleWebKit/537.36 Chrome/139.0 Mobile Safari/537.36 TTYdHub TTYdHubGallery/1';
const devices = [
  { id: 'cloud', label: '观测站', local: true, available: true },
  { id: 'a', label: '工作间一', local: false, available: true },
  { id: 'c', label: '便携式观测工作台', local: false, available: true },
  { id: 'd', label: '家庭计算中心', local: false, available: true },
  { id: 'b', label: '工作间二', local: false, available: true },
  { id: 'off', label: '备用终端', local: false, available: false }
];
const mount = (process.env.HUB_BASE_PATH || '').replace(/\/$/, '');
const prefix = id => mount + (id === 'cloud' ? '' : '/devices/' + id);
const owner = pathname => pathname.slice(mount.length).match(/^\/devices\/([^/]+)/)?.[1] || 'cloud';
const quota = { cloud: 67, a: 48, b: 31 };
const session = {
  name: 'demo', displayName: '田野调查', shell: 'codex', status: 'running',
  createdAt: '2026-01-01T00:00:00Z', activity: { available: true, detected: true, phase: 'idle' }
};
const app = express();
const ui = process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public');
const offline = new Set();
const requests = [], sockets = [], writes = [], leaks = [];
let legacy = false;
let showCounts = false;
app.get(mount + '/api/devices', (_, res) => legacy ? res.sendStatus(404) : res.json({ devices }));
app.get(mount + '/devices/:id/', (_, res) => res.sendFile(path.resolve(ui, 'index.html')));
app.use(mount || '/', express.static(ui));
app.use((req, res, next) => {
  const id = owner(req.path);
  if (!devices.some(d => d.id === id)) {
    leaks.push({ id, url: req.path });
    return res.sendStatus(404);
  }
  next();
});
app.use(express.json());
for (const { id } of devices) {
  const router = express.Router();
  app.use(prefix(id) || '/', router);
  router.use((req, res, next) => {
    if (!/^\/(api|terminal)\//.test(req.path)) return next('router');
    const from = req.headers.referer && owner(new URL(req.headers.referer).pathname);
    if (from && from !== id) leaks.push({ from, to: id, path: req.path });
    requests.push({ id, url: req.path });
    if (offline.has(id)) return res.status(503).json({ error: '模拟设备暂时离线' });
    next();
  });
  router.get('/api/sessions', (_, res) => res.json({ build: 'old-runtime', sessions: showCounts ? [
    session,
    { ...session, name: 'worker', activity: { ...session.activity, busy: true, phase: 'working' } },
    { ...session, name: 'unread', activity: { ...session.activity, phase: 'completed', completed: 'sample' } }
  ] : [session] }));
  router.get('/api/sessions/shells', (_, res) => res.json({
    platform: id === 'b' ? 'win32' : 'linux', shells: [{ id: 'codex', name: 'Codex' }]
  }));
  router.get('/api/sessions/codex-usage', (_, res) => res.json({
    available: true, windows: [{ id: 'codex:weekly', period: '每周额度', remainingPercent: quota[id] }]
  }));
  router.get('/api/sessions/demo/mobile', (_, res) => res.json({
    messages: [
      { id: 'request', role: 'user', text: '请把今天的林区观测数据按区域汇总，方便我安排明天的调查。' },
      { id: 'same-message', role: 'assistant', text: '### 林区观测简报\n\n今天记录到 **42 种植物**，其中 6 种首次出现在本月的观测记录里。\n\n| 观测区 | 物种数 | 新增 |\n| --- | ---: | ---: |\n| 北坡 | 18 | 3 |\n| 溪谷 | 15 | 2 |\n| 林缘 | 9 | 1 |\n\n建议明早先复查北坡的 3 个新发现点，再沿溪谷返回。', images: [{ id: 'scene' }] }
    ]
  }));
  router.get('/api/sessions/demo/images/scene', (_, res) => res.type('image/svg+xml').send(
    '<svg xmlns="http://www.w3.org/2000/svg" width="248" height="74"><rect width="248" height="74" fill="#15304a"/><path d="M0 50L42 10L94 60L143 15L248 55V74H0Z" fill="#347783"/><path d="M0 63L60 28L113 58L163 36L248 64V74H0Z" fill="#76cba7"/><circle cx="209" cy="18" r="10" fill="#fbde9b"/></svg>'
  ));
  router.get('/api/sessions/demo/questions', (_, res) => res.json({ requests: [], supported: false }));
  router.post('/api/sessions/demo/files', express.raw(), (req, res) => {
    if (req.body.toString() !== id) leaks.push('wrong upload body for ' + id);
    res.json({ id: 'file-' + id, name: req.query.name, size: req.body.length });
  });
  router.post('/api/sessions/demo/input', (req, res) => { writes.push({ id, ...req.body }); res.json({ ok: true }); });
  router.get('/terminal/demo', (_, res) => res.send('<html><body>模拟终端 ' + id + '</body></html>'));
}
const server = app.listen(0, '127.0.0.1');
server.on('upgrade', (req, socket) => {
  const id = owner(req.url);
  const url = req.url.slice(prefix(id).length);
  sockets.push({ id, url });
  if (offline.has(id)) { socket.destroy(); return; }
  req.url = url;
});
const local = require('../server/ws')(server, new EventEmitter());
const terminal = require('./synthetic-terminal.cjs')(server, { sessions: new Map([[session.name, session]]) });

async function check(browser, mobile) {
  const page = await browser.newPage({ viewport: mobile ? { width: 360, height: 755 } : { width: 1366, height: 820 },
    isMobile: mobile, hasTouch: mobile, userAgent: mobile ? android : undefined, serviceWorkers: 'block' });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const address = id => origin + prefix(id) + '/';
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(({ session, mount }) => {
    const root = location.pathname.slice(mount.length).match(/^\/devices\/([^/]+)/)?.[0] || '';
    const base = mount + root;
    if (root !== '/devices/c') localStorage.setItem('web-ttyd-hub.last-session.v1' + (base ? ':' + base : ''),
      JSON.stringify({ name: session.name, createdAt: session.createdAt }));
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url, ...args) {
        const target = new URL(url, location.href);
        if (target.host !== location.host || !target.pathname.startsWith(base + '/ws')) {
          throw new Error('Wrong device socket: ' + target.pathname);
        }
        super(url, ...args);
      }
    };
  }, { session, mount });
  const draft = page.getByLabel('消息输入', { exact: true });
  const control = id => page.locator('.device-nav [data-device="' + id + '"]');
  const activate = el => mobile ? el.tap() : el.click();
  const widthOK = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const filename = id => ({ a: '北坡路线.txt', b: '巡查记录.txt', cloud: '样本明细.txt' })[id];
  const file = id => page.locator('.draft-file').filter({ hasText: filename(id) });
  const note = id => ({ a: '把北坡的地点标在图上', b: '再加一列调查时间', cloud: '列出需要复查的样本' })[id];
  const reason = page.locator('.device-offline');
  const trigger = page.locator('.device-trigger:visible');
  const picker = page.getByRole('dialog', { name: '切换设备' });
  const open = async () => {
    await trigger.tap();
    await picker.waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  };
  async function checkSelected(id) {
    if (mobile) {
      await trigger.waitFor();
      assert.equal((await trigger.locator('span').textContent()).trim(), devices.find(d => d.id === id).label);
      await open();
      await control(id).locator('.checkmark').waitFor();
    }
    await control(id).waitFor();
    assert.equal(await control(id).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.device-nav [data-device]').count(), devices.length);
    assert(await widthOK(), 'navigation overflows the page');
    if (mobile) {
      await activate(control(id));
      await picker.waitFor({ state: 'hidden' });
    }
  }
  const choose = async id => {
    if (mobile) await open();
    await Promise.all([page.waitForURL(address(id)), activate(control(id))]);
    await checkSelected(id);
  };
  async function checkView(id) {
    await draft.waitFor();
    await page.getByText('林区观测简报', { exact: true }).first().waitFor();
    const preview = page.locator('.image-preview img');
    await preview.waitFor();
    assert.equal((await preview.getAttribute('src')).split('?')[0], prefix(id) + '/api/sessions/demo/images/scene');
    const toggle = page.getByRole('button', { name: '会话列表', exact: true });
    const usage = page.getByRole('button', { name: '账号额度', exact: true });
    if (mobile) await activate(toggle);
    await activate(usage);
    await page.locator('.usage-card .balance strong').getByText(quota[id] + '%', { exact: true }).waitFor();
    await activate(usage);
    if (mobile) await activate(toggle);
    assert(sockets.some(s => s.id === id && s.url === '/ws'), 'missing device events ' + id);
  }
  async function addDraft(id) {
    await checkView(id);
    assert.equal(await draft.inputValue(), '');
    assert.equal(await page.locator('.draft-file').count(), 0);
    await draft.fill(note(id));
    const [picker] = await Promise.all([page.waitForEvent('filechooser'),
      activate(page.getByRole('button', { name: '上传文件', exact: true }))]);
    await picker.setFiles({ name: filename(id), mimeType: 'text/plain', buffer: Buffer.from(id) });
    await file(id).waitFor();
  }
  async function restored(id) {
    await draft.waitFor();
    assert.equal(await draft.inputValue(), note(id));
    await file(id).waitFor();
    assert.equal(await page.locator('.draft-file').count(), 1);
  }
  showCounts = mobile && !legacy;
  await page.goto(address('cloud'));
  await draft.waitFor();
  if (legacy) {
    assert.equal(await page.locator('.device-nav').count(), 0);
    assert.equal(await trigger.count(), 0);
    await page.close();
    return;
  }
  await checkSelected('cloud');
  if (mobile) {
    const area = page.locator('.main-area');
    await page.locator('.working-shortcut').waitFor();
    await page.locator('.unread-shortcut').waitFor();
    for (const [width, height] of [[320, 590], [412, 885], [800, 360], [360, 755]]) {
      await page.setViewportSize({ width, height });
      const before = await area.boundingBox();
      assert.equal(before.y, 56);
      assert.equal(before.height, height - 56);
      assert(await page.locator('.toolbar button').evaluateAll(items => items.every(item => {
        const r = item.getBoundingClientRect();
        return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= 56 && r.width >= 24 &&
          item.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })), 'toolbar controls must stay clickable at ' + width);
      assert(await trigger.locator('span').evaluate(el => el.scrollWidth <= el.clientWidth), 'short device name clipped');
      await open();
      assert.deepEqual(await area.boundingBox(), before);
      assert(await page.locator('[data-device]').evaluateAll(items => items.every(item => {
        const rect = item.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.height >= 40 &&
          item.scrollWidth <= item.clientWidth &&
          item.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      })), 'each device must be directly tappable at ' + width);
      await page.touchscreen.tap(width - 4, height - 4);
      await picker.waitFor({ state: 'hidden' });
      assert.deepEqual(await area.boundingBox(), before);
    }
    await open();
  } else {
    assert.equal(await trigger.count(), 0);
  }
  const skip = page.getByRole('button', { name: '跳过', exact: true });
  if (await skip.isVisible()) await activate(skip);
  if (mobile) await picker.waitFor({ state: 'hidden' });
  showCounts = false;
  await addDraft('cloud');
  await choose('c');
  await page.locator('[data-session-id="demo"]').waitFor();
  assert(!(await draft.isVisible()));
  await choose('a');
  await addDraft('a');
  const full = page.locator('.reading-views button').filter({ hasText: '实时终端' });
  const answer = page.locator('.reading-views button').filter({ hasText: '回答' });
  await activate(full);
  await page.waitForFunction(() => document.querySelector('.terminal-host')?.terminal?.options.disableStdin === false);
  assert(sockets.some(s => s.id === 'a' && s.url === '/ws/terminal/demo'));
  if (mobile) {
    await open();
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.terminal-host').count(), 1);
    await open();
    await page.evaluate(() => document.querySelector('[data-action=close-history]').click());
    await picker.waitFor({ state: 'hidden' });
    await page.locator('[data-action=close-history]').waitFor({ state: 'detached' });
  }
  await activate(answer);
  await restored('a');
  await choose('b');
  await addDraft('b');
  if (process.env.HUB_DEVICE_PREVIEWS) {
    fs.mkdirSync(process.env.HUB_DEVICE_PREVIEWS, { recursive: true });
    await page.setViewportSize({ width: mobile ? 360 : 1366, height: 948 });
    await page.locator('.mobile-reading').evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.screenshot({ path: path.join(process.env.HUB_DEVICE_PREVIEWS, mobile ? 'mobile.png' : 'desktop.png'),
      animations: 'disabled' });
    if (mobile) {
      await open();
      await page.screenshot({ path: path.join(process.env.HUB_DEVICE_PREVIEWS, 'mobile-picker.png'), animations: 'disabled' });
      await picker.getByRole('button', { name: '关闭设备列表' }).tap();
    }
    await page.setViewportSize(mobile ? { width: 360, height: 755 } : { width: 1366, height: 820 });
  }
  await activate(full);
  const win = page.frameLocator('iframe.windows-terminal');
  await win.getByText('模拟终端 b').waitFor();
  assert.equal(await page.locator('iframe.windows-terminal').getAttribute('src'), prefix('b') + '/terminal/demo');
  await activate(answer);
  await restored('b');
  await choose('cloud');
  await restored('cloud');
  offline.add('a');
  await choose('a');
  await reason.getByRole('button', { name: '重新检查' }).waitFor();
  assert(!(await draft.isVisible()));
  await reason.locator(':scope > span').click();
  await page.keyboard.type('never-send');
  await page.keyboard.press('Enter');
  if (mobile) {
    await choose('cloud');
    await restored('cloud');
    await choose('a');
    await reason.getByRole('button', { name: '重新检查' }).waitFor();
  }
  offline.delete('a');
  await reason.waitFor({ state: 'hidden', timeout: 9500 });
  await restored('a');
  await choose('off');
  await reason.waitFor();
  await activate(reason.getByRole('button', { name: '重新检查' }));
  assert(!(await draft.isVisible()));
  await page.goto(address('unknown'));
  await reason.waitFor();
  assert(!(await draft.isVisible()));
  await choose('cloud');
  await restored('cloud');
  assert.deepEqual(writes, []);
  assert.deepEqual(leaks, []);
  assert(!requests.some(r => ['off', 'unknown'].includes(r.id)));
  assert(!sockets.some(s => ['off', 'unknown'].includes(s.id)));
  assert.deepEqual(errors, []);
  await page.close();
}

async function checkDiscovery(browser) {
  const page = await browser.newPage({ viewport: { width: 320, height: 690 }, isMobile: true,
    hasTouch: true, userAgent: android, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const home = origin + mount + '/';
  const draft = page.getByLabel('消息输入', { exact: true });
  const list = page.getByRole('navigation', { name: '终端设备' });
  const trigger = page.locator('.device-trigger:visible');
  const retry = page.getByRole('button', { name: '重新检查' });
  const secure = 'https://hub.example.test/';
  let calls = 0, reply;
  const failures = [];
  let entryChecks = 0, offerUpdate = false;
  page.on('pageerror', error => failures.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { failures.push(url.origin); return route.abort(); }
    if (url.href === home && route.request().resourceType() === 'fetch') {
      entryChecks++;
      if (offerUpdate) return route.fulfill({ contentType: 'text/html',
        body: '<script type="module" src="/assets/new-version.js"></script>' });
    }
    if (url.pathname !== mount + '/api/devices') return route.continue();
    calls++;
    return route.fulfill(reply);
  });
  await page.addInitScript(({ mount, session }) => {
    if (location.protocol === 'about:') return;
    localStorage.setItem('web-ttyd-hub.last-session.v1' + (mount ? ':' + mount : ''),
      JSON.stringify({ name: session.name, createdAt: session.createdAt }));
    // On plain HTTP, Android WebView has no async Clipboard API.
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    document.addEventListener('copy', () => { window.copiedText = getSelection().toString(); });
  }, { mount, session });
  reply = { status: 403, headers: { 'X-Hub-Secure-Entry': secure } };
  await page.goto(home);
  await draft.fill('尚未发送');
  await page.getByRole('button', { name: '切换到多机版' }).tap();
  await page.getByText(/添加服务器/).waitFor();
  await page.getByRole('button', { name: '复制地址' }).tap();
  assert.equal(await page.evaluate(() => window.copiedText), secure);
  if (process.env.HUB_DEVICE_PREVIEWS) {
    fs.mkdirSync(process.env.HUB_DEVICE_PREVIEWS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.HUB_DEVICE_PREVIEWS, 'entry.png'), animations: 'disabled' });
  }
  await page.getByRole('button', { name: '收起', exact: true }).tap();
  assert.equal(page.url(), home);
  assert.equal(await draft.inputValue(), '尚未发送');
  assert.equal(calls, 1);
  reply = { status: 403, headers: { 'X-Hub-Secure-Entry': 'https://other.test@hub.example.test/?secret=1' } };
  await page.reload();
  await retry.waitFor();
  assert.equal(await page.getByText('切换到多机版').count(), 0);
  assert.equal(await list.count(), 0);
  reply = { status: 401 };
  await page.reload();
  await page.getByRole('button', { name: '重新登录' }).waitFor();
  const before = calls;
  reply = { status: 503 };
  await page.getByRole('button', { name: '重新登录' }).tap();
  await retry.waitFor();
  assert.equal(await draft.inputValue(), '尚未发送');
  const checked = entryChecks;
  const visibility = visible => page.evaluate(visible => {
    window.dispatchEvent(new CustomEvent('hub:visibility', { detail: { visible } }));
  }, visible);
  await visibility(false);
  await page.waitForTimeout(3300);
  assert.equal(calls, before + 1, 'do not poll during background suspension');
  await visibility(true);
  await page.getByText('设备列表暂时不可用', { exact: true }).waitFor();
  reply = { json: { devices } };
  await trigger.waitFor({ timeout: 9000 });
  await trigger.tap();
  await list.waitFor();
  assert.equal(calls, before + 3, 'automatic recovery without sending or reloading');
  assert.equal(entryChecks, checked, 'no repeated HTML checks during reconciliation');
  assert.equal(await page.getByRole('button', { name: '更新', exact: true }).count(), 0);
  await page.context().setOffline(true);
  await page.getByText('网络已断开，联网后可切换设备').waitFor();
  assert.equal(await list.locator('button:disabled').count(), devices.length);
  await page.context().setOffline(false);
  await list.locator('button:enabled').first().waitFor();
  assert.equal(await draft.inputValue(), '尚未发送');
  assert.equal(calls, before + 3, 'no duplicate discovery after success');
  // A failed discovery in a remote workspace must never start the local store.
  await page.goto('about:blank');
  const starts = [requests.length, sockets.length];
  reply = { json: { devices: [devices[0], devices[0]] } };
  await page.goto(origin + prefix('a') + '/');
  await retry.waitFor();
  assert.equal(await draft.count(), 0);
  assert.equal(await list.count(), 0);
  assert.equal(requests.length, starts[0]);
  assert.equal(sockets.length, starts[1]);
  const prior = calls;
  reply = { json: { devices } };
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new CustomEvent('hub:visibility', { detail: { visible: true } }));
  });
  await page.locator('.toolbar .device-trigger').waitFor();
  await trigger.tap();
  await list.waitFor();
  await page.locator('[data-device="a"][aria-pressed=true]').waitFor();
  assert.equal(calls, prior + 1);
  // Neither a stuck body reader nor a late response may take over the next attempt.
  await page.addInitScript(() => {
    const original = window.fetch;
    const start = window.setTimeout;
    let first = true;
    window.setTimeout = (fn, ms, ...args) => start(fn, ms === 10000 ? 250 : ms, ...args);
    window.fetch = async (url, ...args) => {
      if (first && String(url).endsWith('/api/devices')) {
        first = false;
        return { status: 200, ok: true, json: () => new Promise(resolve => { window.late = resolve; }) };
      }
      return original(url, ...args);
    };
  });
  offerUpdate = true;
  await page.goto(home);
  await page.getByRole('button', { name: '更新', exact: true }).waitFor();
  await page.getByText('设备列表读取超时').waitFor();
  const longLabel = '便携实验室的移动设备与数据分析工作站（备用电脑）';
  reply = { json: { devices: [{ ...devices[0], label: longLabel }, ...devices.slice(1)] } };
  await retry.tap();
  await trigger.tap();
  await list.waitFor();
  assert(await list.getByText(longLabel).evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight));
  await page.evaluate(() => window.late({ devices: [] }));
  assert.equal(await list.locator('button').count(), devices.length);
  assert.equal(await draft.inputValue(), '尚未发送');
  assert.deepEqual(failures, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(leaks, []);
  await page.close();
}

(async () => {
  let browser;
  try {
    if (!server.listening) await once(server, 'listening');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    await checkDiscovery(browser);
    await check(browser, false);
    await check(browser, true);
    legacy = true;
    await check(browser, false);
    await check(browser, true);
    console.log('Device navigation: desktop and Android, legacy entry, discovery recovery, isolation, usage, streams and reconnect passed');
  } finally {
    await browser?.close();
    terminal.close();
    for (const socket of local.clients) socket.terminate();
    local.close();
    server.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
