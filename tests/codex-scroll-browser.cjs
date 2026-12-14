// Scroll the rendered page, including mouse tracking, actual touch inertia and
// the real xterm input. A PTY cursor inside a hidden screen is not a visible draft.
const assert = require('node:assert/strict');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const express = require('express');
const { chromium } = require('playwright');

const session = { name: 'sample', createdAt: '2026-11-01', shell: 'codex', status: 'running',
  activity: { detected:true, available:true, phase:'idle' } };
const app = express();
app.get('/api/sessions', (_, res) => res.json({ sessions:[session] }));
app.get('/api/sessions/shells', (_, res) => res.json({ platform:'linux', shells:[] }));
app.get('/api/sessions/:name/questions', (_, res) => res.json({ requests:[], supported:false }));
app.get('/api/sessions/:name/mobile', (_, res) => res.json({ messages:[], text:
  Array.from({length:120}, (_, i) => '原始记录 ' + i).join('\n') }));
app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));

async function exercise(browser, url, mobile, alternate) {
  const page = await browser.newPage({isMobile:mobile, hasTouch:mobile,
    viewport:mobile ? {width:412,height:815} : {width:1150,height:795}});
  page.setDefaultTimeout(4500);
  const errors = [], inputs = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('websocket', ws => {
    if (ws.url().includes('/ws/terminal/')) ws.on('framesent', ({payload}) => {
      const frame = JSON.parse(payload);
      if (['input','paste','binary'].includes(frame.type)) inputs.push(frame.data);
    });
  });
  await page.goto(url);
  await page.locator('.session-card').click();
  const fetched = page.waitForResponse(r => r.url().includes('view=full'));
  await page.locator('.reading-views button').last().click();
  await fetched;
  const host = page.locator('.terminal-host'), jump = page.locator('.jump-live');
  // A fast socket can paint the first frame while the session drawer is
  // still sliding across the draft. Start hit-testing once it has cleared.
  if (mobile) await page.waitForFunction(() => document.querySelector('.sidebar.collapsed')?.getBoundingClientRect().right <= 0);
  await page.waitForFunction(() => document.querySelector('.terminal-host')?.terminal?.options.disableStdin === false);
  await host.evaluate(async (el, alt) => {
    const term = window.original = el.terminal;
    const lines = Array.from({length:term.rows - 6}, (_, i) => '\x1b[38;2;60;210;180m正文 ' + i + '\x1b[0m');
    const text = (alt ? '\x1b[?1049h' : '') + '\x1b[?1003h\x1b[?1006h\x1b[2J\x1b[H' +
      lines.concat('', '› FIRST_DRAFT', '  SECOND_DRAFT', '', '  model', '').join('\r\n') +
      '\x1b[' + (term.rows - 3) + ';15H';
    await new Promise(r => term.write(text, r));
  }, alternate);
  const draft = () => host.evaluate(el => {
    const t = el.terminal, b = t.buffer.active, s = el.querySelector('.xterm-screen').getBoundingClientRect();
    const height = s.height / t.rows;
    return [b.cursorY - 1, b.cursorY].map(i => {
      const y = s.top + (b.baseY - b.viewportY + i + .5) * height;
      return t === window.original && b.viewportY === b.baseY && el.contains(document.elementFromPoint(s.left + 45, y)) &&
        b.getLine(b.baseY + i)?.translateToString(true).trim();
    });
  });
  const expected = ['› FIRST_DRAFT', 'SECOND_DRAFT'];
  assert.deepEqual(await draft(), expected);
  const box = await host.boundingBox(), x = box.x + 92, y = box.y + 160;
  const top = await host.evaluate(el => el.querySelector('.xterm-screen').getBoundingClientRect().top);
  const row = page.locator('.terminal-lines').getByText('正文 1', {exact:true});
  const rowTop = async () => (await row.boundingBox()).y;
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, offset) => cdp.send('Input.dispatchTouchEvent', {type,
    touchPoints:offset == null ? [] : [{x, y:y+offset}]});
  async function up(fling = false) {
    if (!mobile) return page.mouse.wheel(0, -32);
    await touch('touchStart', 0); await touch('touchMove', 24); await touch('touchMove', 32);
    if (!fling) await page.waitForTimeout(110);
    await touch('touchEnd');
  }
  if (!mobile) await page.mouse.move(x,y);
  await page.waitForTimeout(80);
  inputs.length = 0;
  await up();
  await page.waitForTimeout(120);
  assert.deepEqual(await draft(), expected, 'both original draft lines must still be visible after one step');
  if (!mobile) {
    await page.mouse.move(x+25,y+20);
    await page.waitForTimeout(100);
    assert.equal(await jump.count(), 1, 'moving the pointer must not return to live output');
  }
  assert.match(await jump.innerText(), /回到底部.*Esc/);
  const first = await rowTop();
  assert(first > top + 30 && first < top + 60, 'one short step moves the actual text');
  assert.equal(await row.evaluate(el => getComputedStyle(el.firstElementChild || el).color), 'rgb(60, 210, 180)');
  if (!mobile) {
    await page.mouse.move(x+45,box.y+box.height-32);
  }
  // A repaint can change the whole live screen without moving the words being read.
  await host.evaluate(el => new Promise(resolve => el.terminal.write('\x1b7\x1b[2;1HNEW OUTPUT\x1b8', resolve)));
  await page.waitForTimeout(230);
  assert.equal(await rowTop(), first);
  assert.deepEqual(await draft(), expected);
  if (!mobile) await page.mouse.move(x+30,y+10);
  await up(); await page.waitForTimeout(100);
  assert(Math.abs(await rowTop() - first - 32) < 2);
  if (!mobile) {
    const rect = await row.boundingBox();
    const middle = rect.y + rect.height / 2;
    await page.mouse.move(rect.x + 1, middle);
    await page.mouse.down();
    await page.mouse.move(rect.x + 85, middle, {steps:5});
    await page.mouse.up();
    assert.equal(await page.evaluate(() => getSelection().toString().trim()), '正文 1');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.keyboard.press('Control+c');
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), '正文 1');
  }
  if (mobile) await page.locator('.terminal-keys').getByText('Esc', {exact:true}).tap();
  else await page.keyboard.press('Escape');
  await jump.waitFor({state:'detached'});
  assert.deepEqual(await draft(), expected);
  assert.deepEqual(inputs.filter(s => !s.startsWith('\x1b[<')), [], 'no remote key for a local return');
  await up(true);
  await jump.waitFor();
  if (mobile) await jump.tap(); else await jump.click();
  await page.waitForTimeout(350);
  assert.equal(await jump.count(), 0, 'a cancelled touch glide cannot reopen scrollback');
  assert.deepEqual(await draft(), expected);
  assert.deepEqual(inputs.filter(s => !s.startsWith('\x1b[<')), []);
  if (mobile) await page.locator('.terminal-keys').getByText('Esc', {exact:true}).tap();
  else await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  assert.equal(inputs.filter(s => s === '\x1b').length, 1, 'Esc works normally at the bottom');
  assert.deepEqual(errors, []);
  console.log('PASS', mobile ? 'touch' : 'mouse', alternate ? 'fullscreen' : 'inline', 'painted lines, draft, motion, repaint, Esc and jump');
  await page.close();
}

(async () => {
  const server = app.listen(0,'127.0.0.1');
  const wss = require('../server/ws')(server,new EventEmitter());
  const term = require('./synthetic-terminal.cjs')(server,{sessions:new Map([[session.name,session]])});
  await once(server,'listening');
  const browser = await chromium.launch({args:['--no-sandbox']});
  try {
    for (const mobile of [false,true]) for (const alt of [true,false]) {
      await exercise(browser, 'http://127.0.0.1:' + server.address().port, mobile, alt);
    }
  } finally { await browser.close(); term.close(); wss.close(); server.closeAllConnections(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
