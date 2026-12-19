// Built Hub UI, synthetic terminal streams only. No SSH or user sessions.
// npm run build && node tests/device-navigation-browser.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { WebSocketServer } = require('ws');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const session = {
  name: 'demo', displayName: '测试草稿', shell: 'codex', status: 'running',
  createdAt: '2026-01-01T00:00:00Z', activity: { available: true, detected: true, phase: 'idle' }
};
const devices = [
  { id: 'cloud', label: '观测站', local: true, available: true },
  { id: 'a', label: '工作间一', local: false, available: true },
  { id: 'c', label: '便携式观测工作台', local: false, available: true },
  { id: 'd', label: '家庭计算中心', local: false, available: true },
  { id: 'b', label: '工作间二', local: false, available: true },
  { id: 'off', label: '备用终端', local: false, available: false }
];
const mount = (process.env.HUB_BASE_PATH || '').replace(/\/$/, '');
const app = express(), api = express.Router();
app.use(mount || '/', api);
const connections = [], cloudWrites = [];
let legacy = false;
api.use(express.json());
api.get('/api/devices', (_, res) => legacy ? res.sendStatus(404) : res.json({ devices }));
api.get('/api/sessions', (_, res) => res.json({ sessions: [session] }));
api.get('/api/sessions/shells', (_, res) => res.json({ platform: 'linux', shells: [{ id: 'codex', name: 'Codex' }] }));
api.get('/api/sessions/demo/mobile', (_, res) => res.json({ text: '样本', messages: [] }));
api.get('/api/sessions/demo/questions', (_, res) => res.json({ requests: [], supported: false }));
api.post('/api/sessions/demo/input', (req, res) => { cloudWrites.push(req.body); res.json({ ok: true }); });
api.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
const server = app.listen(0, '127.0.0.1');
server.on('upgrade', req => { if (mount && req.url.startsWith(mount + '/')) req.url = req.url.slice(mount.length); });
const local = require('../server/ws')(server, new EventEmitter());
const remote = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/ws/devices/')) return;
  remote.handleUpgrade(req, socket, head, ws => {
    const id = req.url.slice('/ws/devices/'.length);
    const frames = [];
    const connection = {
      id, ws, frames,
      send: msg => ws.send(JSON.stringify(msg)),
      input: () => frames.filter(f => f.type === 'input').map(f => f.data).join('')
    };
    ws.on('message', raw => frames.push(JSON.parse(raw)));
    connections.push(connection);
  });
});

async function until(condition, description) {
  const end = Date.now() + 6000;
  while (!condition()) {
    if (Date.now() >= end) throw new Error('Timeout: ' + description);
    await delay(20);
  }
}

async function check(browser, mobile) {
  const start = connections.length;
  const page = await browser.newPage({ viewport: mobile ? { width: 360, height: 755 } : { width: 1366, height: 820 },
    isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  page.setDefaultTimeout(5500);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript(({ session, mount }) => {
    localStorage.setItem('web-ttyd-hub.last-session.v1' + (mount ? ':' + mount : ''),
      JSON.stringify({ name: session.name, createdAt: session.createdAt }));
    const Native = window.WebSocket;
    window.testDeviceSockets = [];
    window.WebSocket = class extends Native {
      constructor(url, ...args) {
        if (new URL(url, location.href).host !== location.host) throw new Error('External socket');
        super(url, ...args);
        if (this.url.includes('/ws/devices/')) window.testDeviceSockets.push(this);
      }
    };
  }, { session, mount });
  await page.goto(origin + mount + '/');
  const draft = page.getByLabel('消息输入', { exact: true });
  await draft.waitFor();
  if (legacy) {
    assert.equal(await page.locator('.device-nav').count(), 0);
    await page.close();
    return;
  }
  const control = id => page.locator('.device-nav [data-device="' + id + '"]');
  const activate = el => mobile ? el.tap() : el.click();
  const widthOK = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  const remoteView = page.locator('.remote-terminal');
  const input = page.locator('.remote-host .xterm-helper-textarea');
  const button = name => remoteView.getByRole('button', { name });
  const screen = () => page.locator('.remote-host').evaluate(el => {
    const rows = el.terminal.buffer.active;
    return Array.from({ length: rows.length }, (_, i) => rows.getLine(i).translateToString(true)).join('\n');
  });
  const choose = async id => {
    await activate(control(id));
    assert.equal(await control(id).getAttribute('aria-pressed'), 'true');
    assert(await widthOK(), 'navigation overflows the page');
    if (id !== 'cloud') assert(!(await draft.isVisible()), 'cloud input still active');
  };
  async function open(index, id) {
    await until(() => connections.length > start + index, 'new device socket');
    const current = connections[start + index];
    assert.equal(current.id, id);
    current.send({ type: 'ready' });
    current.send({ type: 'output', data: 'guest@workstation-' + id + '\r\n' });
    await input.waitFor();
    await page.waitForFunction(id => {
      const term = document.querySelector('.remote-host')?.terminal;
      return term && !term.options.disableStdin && term.buffer.active.getLine(0).translateToString(true) === 'guest@workstation-' + id;
    }, id);
    await until(() => current.frames.some(f => f.type === 'resize' && f.cols > 0 && f.rows > 0), 'terminal geometry');
    await input.focus();
    return current;
  }
  await control('cloud').waitFor();
  assert.equal(await control('cloud').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.device-nav [data-device]').count(), devices.length);
  const skip = page.getByRole('button', { name: '跳过', exact: true });
  await skip.waitFor();
  if (!mobile) {
    await skip.click();
    await skip.waitFor({ state: 'hidden' });
  }
  await draft.fill('本地未发送的草稿');
  await choose('a');
  await until(() => connections.length === start + 1, 'handshake');
  await input.focus();
  await page.keyboard.type('before-ready');
  await page.keyboard.press('Enter');
  const a = await open(0, 'a');
  await page.keyboard.type('first');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '测试', selectionStart: 2, selectionEnd: 2 });
  await cdp.send('Input.insertText', { text: '测试' });
  await until(() => a.input() === 'first测试', 'Chinese terminal input');
  if (mobile) {
    await button('Tab').tap();
    await until(() => a.input() === 'first测试\t', 'touch Tab');
  }
  const original = a.input();
  await choose('b');
  const b = await open(1, 'b');
  await until(() => a.ws.readyState === 3, 'detach first device');
  if (process.env.HUB_DEVICE_PREVIEWS) {
    const prompt = '\x1b[1;32mguest@workstation\x1b[0m:\x1b[1;34m~\x1b[0m$ ';
    b.send({ type: 'output', data: '\x1b[2J\x1b[H' + prompt + 'pwd\r\n/home/guest\r\n' + prompt +
      'ls\r\n\x1b[1;34mDesktop   Documents   Pictures\x1b[0m\r\n' + prompt });
    await page.waitForFunction(() => document.querySelector('.remote-host').terminal.buffer.active
      .getLine(3).translateToString(true).includes('Desktop'));
    fs.mkdirSync(process.env.HUB_DEVICE_PREVIEWS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.HUB_DEVICE_PREVIEWS, mobile ? 'mobile.png' : 'desktop.png') });
  }
  await page.evaluate(() => {
    const stale = window.testDeviceSockets[0];
    for (const data of [{ type: 'output', data: 'STALE' }, { type: 'exit' }]) {
      stale.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
    }
  });
  await page.keyboard.type('second');
  await until(() => b.input() === 'second', 'new target receives keys');
  assert(!(await screen()).includes('STALE'), 'previous device must not write to the new screen');
  assert.equal(a.input(), original);
  b.ws.terminate();
  await button('重新连接').waitFor();
  await page.keyboard.type('not-sent');
  await page.keyboard.press('Enter');
  await activate(button('重新连接'));
  const again = await open(2, 'b');
  await page.keyboard.type('ok');
  await until(() => again.input() === 'ok', 'no replay on reconnect');
  assert.equal((await screen()).match(/guest@workstation-b/g)?.length, 1, 'history duplicated');
  await activate(button('断开连接'));
  await until(() => again.ws.readyState === 3, 'disconnect');
  await choose('off');
  await remoteView.waitFor();
  await page.keyboard.type('no-fallback');
  await page.keyboard.press('Enter');
  await choose('a');
  const last = await open(3, 'a');
  assert.equal(last.input(), '');
  last.send({ type: 'error', message: '模拟设备离线' });
  await remoteView.getByText('模拟设备离线').waitFor();
  await page.keyboard.type('offline');
  await page.keyboard.press('Enter');
  assert.equal(last.input(), '');
  await activate(button(/^返回/));
  await draft.waitFor();
  assert.equal(await draft.inputValue(), '本地未发送的草稿');
  assert.deepEqual(cloudWrites, []);
  assert.deepEqual(connections.slice(start).map(x => x.id), ['a', 'b', 'b', 'a']);
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  let browser;
  try {
    if (!server.listening) await once(server, 'listening');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
    await check(browser, false);
    await check(browser, true);
    legacy = true;
    await check(browser, false);
    console.log('Device navigation: desktop, touch, reconnect, input isolation and legacy fallback passed');
  } finally {
    await browser?.close();
    for (const hub of [local, remote]) {
      for (const socket of hub.clients) socket.terminate();
      hub.close();
    }
    server.close();
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
