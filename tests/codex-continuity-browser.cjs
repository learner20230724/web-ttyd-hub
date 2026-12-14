// Reproduce the transitions that are invisible in screenshots taken at the bottom.
const assert = require('node:assert/strict');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const express = require('express');
const { chromium } = require('playwright');
const { createHash } = require('node:crypto');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR8cAAAAASUVORK5CYII=', 'base64');
const id = createHash('sha256').update(png).digest('hex') + '.png';
const session = { name: 'sample', createdAt: '2026-10-07T08:00:00Z', displayName: '月报核对', shell: 'codex', status: 'running',
  activity: { detected: true, available: true, phase: 'idle' } };
const thread = '01900000-0000-7000-8000-000000000003';
const transcript = { text: '', records: [], start: 0, source: 'fixture' };
function add(kind, text) {
  if (transcript.text) transcript.text += '\n\n';
  transcript.records.push({ kind, offset: transcript.text.length });
  transcript.text += text;
}
add('user', '你\n核对四个季度的月报，看看有没有缺失或重复的月份。');
add('progress', 'Codex · 工作进展\n我会先按日期排序，再对照每个季度的记录。');
for (let i = 0; i < 6; i++) {
  add('tool', '调用 read_table\n{"sheet": ' + i + '}');
  add('command', '命令 · 退出码 0\n处理样例 ' + i);
  add('output', '执行结果\n核对标记 ' + i);
}
add('progress', 'Codex · 工作进展\n月份齐全，正在复核重复项。');
add('tool', '调用 check_months\n查找重复记录');
add('failed', '命令 · 退出码 1\n样例重试');
add('tool', '调用 check_months\n重试');
add('output', '执行结果\n没有重复项');
add('answer', 'Codex\n## 月报核对结果\n\n**12 个月全部齐全**，没有重复记录。\n\n| 季度 | 月份 | 数量 |\n|---|---|---|\n| 一季度 | 1–3 月 | 3 |\n| 二季度 | 4–6 月 | 3 |\n| 三季度 | 7–9 月 | 3 |\n| 四季度 | 10–12 月 | 3 |\n\n原始数据见 `monthly.csv`。');
add('completed', '14:08:36 完成 · 用时 1 分 23 秒');
add('progress', 'Codex · 工作进展\nSYNTHETIC_0');
const events = new EventEmitter(), app = express();
let messages, uploads, posts, hold, release;
app.use(express.json());
app.get('/api/sessions', (_, res) => res.json({ sessions: [session] }));
app.get('/api/sessions/shells', (_, res) => res.json({ platform: 'linux', shells: [{ id: 'codex', name: 'Codex' }] }));
app.get('/api/sessions/:name/mobile', (req, res) => res.json(req.query.view === 'full' ? transcript
  : { messages, threadId: session.codexThreadId, sourceState: 'ready' }));
app.get('/api/sessions/:name/questions', (_, res) => res.json({ requests: [], supported: false }));
app.get('/api/sessions/:name/images/:id', (_, res) => res.type('png').send(png));
app.post('/api/sessions/:name/images', express.raw({type:'image/png'}), async (_, res) => {
  uploads++;
  if (hold === 'upload') await new Promise(r => { release = r; });
  res.json({ id });
});
app.post('/api/sessions/:name/input', async (req, res) => {
  posts.push(req.body);
  if (hold === (req.body.key === null ? 'attach' : 'submit')) await new Promise(r => { release = r; });
  res.json({ ok:true, receivedAfter: '2026-10-07T08:22:59Z', threadId: session.codexThreadId, imagePosition:{ slot:1, count:1 } });
});
app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
async function paste(input) {
  await input.evaluate((el, bytes) => {
    const clip = new DataTransfer();
    clip.items.add(new File([Uint8Array.from(bytes)], 'sample.png', {type:'image/png'}));
    el.dispatchEvent(new ClipboardEvent('paste', {clipboardData:clip, cancelable:true, bubbles:true}));
  }, Array.from(png));
}
(async () => {
  const server = app.listen(0, '127.0.0.1'), wss = require('../server/ws')(server, events);
  const term = require('./synthetic-terminal.cjs')(server, { sessions: new Map([[session.name, session]]) });
  await once(server, 'listening');
  const browser = await chromium.launch({args:['--no-sandbox']});
  try {
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ viewport: mobile ? { width:412, height:915 } : { width:1200, height:830 },
        isMobile: mobile, hasTouch: mobile });
      page.setDefaultTimeout(5500);
      const errors = [], frames = [];
      page.on('pageerror', err => errors.push(err.message));
      page.on('websocket', ws => {
        if (ws.url().includes('/ws/terminal/')) ws.on('framesent', frame => frames.push(JSON.parse(frame.payload)));
      });
      session.codexThreadId = mobile ? thread : null;
      messages = [{ id:'old', role:'assistant', text:'上一轮答复' }];
      posts = []; uploads = 0; release = null;
      await page.goto('http://127.0.0.1:' + server.address().port);
      await page.locator('.session-card').click();
      const input = page.getByLabel('消息输入',{exact:true}), full = page.locator('.reading-views button').last();
      const answer = page.locator('.reading-views button').first(), host = page.locator('.terminal-host');
      const switchAway = async () => { await full.click(); await host.waitFor(); await page.locator('.terminal-choice').click(); };
      const text = '请核对这张截图';
      await input.fill(text);
      hold = mobile ? 'attach' : 'upload';
      const received = page.waitForRequest(r => r.url().endsWith(mobile ? '/input' : '/images'));
      await paste(input); await received;
      await page.locator('.pending-attachment').waitFor();
      await switchAway();
      if (!mobile) {
        session.codexThreadId = thread;
        const update = page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions');
        events.emit('session:identity', session);
        await update;
      }
      const attached = page.waitForResponse(r => r.url().endsWith('/input'));
      release(); await attached;
      await answer.click();
      await page.locator('.mobile-image-drafts .attachment:not(.pending-attachment)').waitFor();
      assert.equal(await input.inputValue(), text);
      assert.equal(uploads, 1); assert.equal(posts.length, 1); assert.deepEqual(posts[0], { images:[id], key:null });
      hold = 'submit';
      const sending = page.waitForRequest(r => r.url().endsWith('/input'));
      await page.locator('.send').click(); await sending;
      await switchAway(); await answer.click();
      await page.locator('.pending-message.sending').waitFor();
      release(); await page.locator('.pending-message.delivered').waitFor();
      await switchAway(); await answer.click();
      await page.locator('.pending-message.delivered .image-preview').waitFor();
      assert.equal(await input.inputValue(), '');
      assert.equal(await page.locator('.mobile-image-drafts .attachment').count(), 0);
      assert.equal(posts.length, 2); assert.equal(posts[1].key, 'Enter'); assert.equal(posts[1].images, undefined);
      await input.fill('下一条还在编辑');
      await page.reload();
      await page.locator('.pending-message.delivered .image-preview').waitFor();
      assert.equal(await input.inputValue(), '下一条还在编辑');
      messages.push({ id:'receipt', role:'user', text, images:[{id}], timestamp:'2026-10-07T08:23:00Z' });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.locator('.message.user .image-preview').waitFor();
      assert.equal(await page.locator('.pending-message').count(), 0);
      assert.equal(await page.locator('.message.user').count(), 1);
      assert.equal(await input.inputValue(), '下一条还在编辑');
      const fetched = page.waitForResponse(r => r.url().includes('view=full'));
      await full.click(); await fetched;
      await page.waitForFunction(() => document.querySelector('.terminal-host')?.terminal?.buffer.active.baseY > 0);
      await host.evaluate(async (el, mobile) => {
        window.originalTerminal = el.terminal;
        if (mobile) await new Promise(r => el.terminal.write('\x1b[?1049h\x1b[HSYNTHETIC_0', r));
        const { buffer, rows } = el.terminal;
        const at = n => '\x1b[' + (rows - n) + ';1H\x1b[2K';
        const prompt = at(4) + at(3) + '› 请把结果按季度汇总' + at(2) + at(1) +
          '\x1b[2m  Codex · 月报核对\x1b[0m' + at(0) + '\x1b[' + (rows - 3) + ';21H';
        await new Promise(resolve => el.terminal.write(prompt, resolve));
        window.normalDistance = buffer.active.baseY * el.querySelector('.xterm-screen').clientHeight / rows;
      }, mobile);
      const stage = page.locator('.terminal-stage');
      const distance = () => stage.evaluate(el => {
        const rows = el.querySelector('.terminal-lines');
        return rows ? Math.round(rows.getBoundingClientRect().top - el.getBoundingClientRect().top) : 0;
      });
      const normalDistance = await page.evaluate(() => window.normalDistance);
      const wheel = deltaY => stage.evaluate((el, deltaY) => el.dispatchEvent(new WheelEvent('wheel', {deltaY, bubbles:true, cancelable:true})), deltaY);
      const touch = pixels => stage.evaluate((el, pixels) => {
        const fire = (name, y) => el.dispatchEvent(new TouchEvent(name, {bubbles:true, cancelable:true,
          touches:y == null ? [] : [new Touch({identifier:1,target:el,clientX:100,clientY:y})]}));
        fire('touchstart', 200); fire('touchmove', 200 + pixels); fire('touchcancel');
      }, pixels);
      const scroll = delta => mobile ? touch(-delta) : wheel(delta);
      const count = frames.length;
      await scroll(-normalDistance - 36);
      await page.locator('.history.joined').waitFor();
      assert.equal(await distance(), 36);
      assert.equal(await page.locator('.find').count(), 0);
      assert(!await host.evaluate(el => el.inert));
      assert(!await page.locator('.transcript').evaluate(el => el.innerText.includes('SYNTHETIC_0')));
      await scroll(-600);
      assert((await distance()) > 250);
      assert.deepEqual(await page.locator('.transcript summary').allTextContents(), ['调用了 6 次工具', '调用了 2 次工具 · 1 项失败']);
      assert.equal(await page.locator('.transcript table tbody tr').count(), 4);
      assert(await host.evaluate(el => {
        const t = el.terminal, b = t.buffer.active, rect = el.querySelector('.xterm-screen').getBoundingClientRect();
        return b.getLine(b.baseY + b.cursorY).translateToString(true).includes('请把结果按季度汇总') &&
          el.contains(document.elementFromPoint(rect.left + 60, rect.top + (b.cursorY + .5) * rect.height / t.rows));
      }), 'the original prompt is reachable after crossing from the terminal into saved records');
      if (process.env.HUB_SCROLL_PREVIEW) await page.screenshot({path:process.env.HUB_SCROLL_PREVIEW + (mobile ? '-touch' : '-desk') + '.png'});
      const summary = page.locator('.transcript summary').first();
      const anchor = (await summary.boundingBox()).y;
      await summary.click();
      await page.locator('.transcript details[open]').waitFor();
      const anchored = () => page.waitForFunction(top =>
        Math.abs(document.querySelector('.transcript summary').getBoundingClientRect().top - top) < 2, anchor);
      await anchored();
      await summary.click();
      await anchored();
      await scroll(normalDistance + await distance());
      assert.equal(await distance(), 0);
      assert.equal(await page.locator('.history.joined').count(), 0);
      assert.equal(frames.length, count, 'The entire wheel or swipe, including the boundary, stays local');
      assert(await host.evaluate(el => el.terminal === window.originalTerminal &&
        el.terminal.buffer.active.viewportY === el.terminal.buffer.active.baseY));
      await page.keyboard.press('Control+f');
      await page.getByRole('button',{name:'搜索引导'}).click();
      await page.locator('input.target').waitFor();
      await page.getByRole('button',{name:'退出引导'}).click();
      await page.getByRole('button',{name:'搜索引导'}).click();
      await page.getByLabel('搜索全文').fill('核对标记');
      await page.locator('.target[aria-label="上一个匹配"]').click();
      await page.locator('details[open] mark').waitFor();
      await page.getByLabel('搜索全文').fill('核对标记 4');
      await page.locator('details[open] mark').waitFor();
      assert.equal(await page.locator('details[open]').count(), 1);
      await page.locator('.target[aria-label="回到终端"]').click();
      assert.equal(await page.locator('.guide').count(), 0);
      await page.keyboard.type('/mod');
      await page.keyboard.press('Tab');
      await page.waitForTimeout(100);
      assert.equal(frames.filter(f => f.type === 'input').map(f => f.data).join(''), '/mod\t');
      assert.equal(posts.length, 2);
      await answer.click();
      hold = 'upload';
      const uploading = page.waitForRequest(r => r.url().endsWith('/images'));
      await paste(input); await uploading; await page.locator('.pending-attachment').waitFor();
      await input.press('Enter');
      await switchAway();
      const submitted = page.waitForResponse(r => r.url().endsWith('/input') && r.request().postDataJSON().key === 'Enter');
      release(); await submitted;
      await answer.click();
      await page.locator('.pending-message.delivered').waitFor();
      assert.equal(posts.length, 4);
      assert.equal(posts.at(-1).text, '下一条还在编辑');
      assert.equal(await input.inputValue(), '');
      const changed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/sessions');
      session.codexThreadId = thread.slice(0, -1) + '9';
      messages = [{ id:'fresh', role:'assistant', text:'新的独立对话' }];
      events.emit('session:identity', session);
      await changed;
      await page.getByText('新的独立对话').waitFor();
      assert.equal(await page.locator('.pending-message,.mobile-image-drafts .attachment').count(), 0);
      assert.deepEqual(errors, []);
      console.log('PASS', mobile ? 'touch, empty scrollback' : 'desktop, normal scrollback', 'image, pending prompt, single receipt, 36 px across boundary, no search popup, tool groups, search and Tab');
      await page.close();
    }
  } finally { await browser.close(); term.close(); wss.close(); server.closeAllConnections(); server.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
