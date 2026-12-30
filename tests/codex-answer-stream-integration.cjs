// Linux only. Real Codex + the Hub launcher with an isolated tmux server and
// local synthetic Responses stream. The last chunk is gated by both readers.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { setTimeout: pause } = require('node:timers/promises');
const path = require('node:path');
const express = require('express');
const { chromium } = require('playwright');

let root, provider, manager, server, sockets, terminals, browser, tmux, stream;
const errors = [];
async function until(check, label) {
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await pause(70);
  }
  throw Error('Timed out: ' + label);
}

(async () => {
  root = await fs.mkdtemp('/tmp/hub-answer-');
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  await fs.mkdir(home); await fs.mkdir(cwd);
  let turns = 0;
  provider = http.createServer(async (req, res) => {
    for await (const chunk of req) { /* drain */ }
    if (req.url !== '/v1/responses') { res.end('{}'); return; }
    // The CLI may request an automatic title on an ephemeral thread.
    if (stream) { res.writeHead(400); res.end(); return; }
    ++turns;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.flushHeaders();
    stream = res;
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  await fs.writeFile(path.join(home, 'config.toml'), `model = "fixture-model"
model_provider = "fixture"
check_for_update_on_startup = false
[features]
plugins = false
in_app_updates = false
[model_providers.fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${provider.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
[projects.${JSON.stringify(cwd)}]
trust_level = "trusted"
`);
  browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  for (const k of ['TMUX', 'TMUX_PANE', 'HUB_CODEX_EXE', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) delete process.env[k];
  Object.assign(process.env, { HOME: home, CODEX_HOME: home, TMUX_TMPDIR: root, XDG_RUNTIME_DIR: root,
    HUB_IMAGE_DIR: root + '/images', HUB_FILE_DIR: root + '/files' });
  tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim();
  const SessionManager = require('../server/services/session-manager');
  manager = new SessionManager(19110, 19130);
  const name = 'reading';
  tmux('new-session','-d','-s',name,'-x','120','-y','40','-c',cwd,...manager.resolveCommand('codex'));
  const session = { name, displayName: '城市阅读计划', createdAt: new Date().toISOString(), shell: 'codex', cwd, status: 'running' };
  manager.sessions.set(name, session);
  const app = express();
  app.use(express.json());
  app.use('/api/sessions', require('../server/routes/sessions')(manager));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  sockets = require('../server/ws')(server, manager);
  terminals = require('../server/services/terminal-stream').setupTerminalStreams(server, manager);
  const base = 'http://127.0.0.1:' + server.address().port;
  const pages = [];
  for (const width of [1200, 412]) {
    const phone = width < 500;
    const page = await browser.newPage({ viewport: { width, height: phone ? 870 : 760 }, isMobile: phone, hasTouch: phone });
    pages.push(page); page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(base); await page.locator('.session-card').click();
    await page.locator('.mobile-reading[data-view="answer"]').waitFor();
  }
  await until(() => /^[a-f0-9]{8}-/.test(tmux('list-panes','-F','#{pane_title}')), 'interactive Codex');
  assert.equal(tmux('list-panes', '-F', '#{pane_current_command}'), 'codex');
  const [desktop, phone] = pages;
  const composer = desktop.locator('textarea[aria-label="消息输入"]');
  await composer.fill('请整理本季度的读书活动，列出场次和各月主题。');
  await composer.press('Enter');
  await until(() => stream, 'request through composer');
  const emit = value => stream.write('event: ' + value.type + '\ndata: ' + JSON.stringify(value) + '\n\n');
  const item = { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_reading', content: [] };
  emit({ type: 'response.created', response: { id:'r1', status: 'in_progress', output: [] } });
  emit({ type:'response.output_item.added', output_index:0, item });
  let body = '';
  function chunk(delta) {
    body += delta;
    emit({ type: 'response.output_text.delta', item_id:item.id, output_index:0, content_index:0, delta });
  }
  const each = async fn => Promise.all(pages.map(fn));
  const answer = p => p.locator('.message.assistant .markdown');
  const pane = p => p.locator('.mobile-reading');
  chunk('## 第一季度活动安排\n\n共 **12');
  await each(p => answer(p).locator('h2').waitFor());
  assert.equal(stream.writableEnded, false);
  await each(p => p.evaluate(() => { window.heading = document.querySelector('.message.assistant h2') }));
  const begin = Date.now();
  chunk(' 场**，每月 4 场。\n\n| 月份 | 主题 | 场次 |\n|---|');
  await each(p => answer(p).locator('strong').waitFor());
  console.log('first heading before completion, second batch on both devices in', Date.now()-begin, 'ms');
  chunk('---|---|\n| 一月 | 自然观察 | 4 |\n| 二月 | 城市漫步 | 4 |\n| 三月 | 春日诗歌 | 4 |\n\n');
  await each(p => answer(p).locator('tbody tr').nth(2).waitFor());
  await each(async p => {
    assert.equal(await p.locator('.completed-at').count(), 0);
    assert.equal(await p.locator('.message.user').count(), 1);
    assert.equal(await p.locator('.message.assistant').count(), 1);
  });
  if (process.env.HUB_STREAM_PREVIEW) await desktop.screenshot({ path: process.env.HUB_STREAM_PREVIEW });
  await composer.fill('保留这条草稿');
  await desktop.getByRole('button', { name:'实时终端', exact:true }).click();
  await desktop.locator('.terminal-host').waitFor();
  chunk('### 每场流程\n\n1. 共读\n2. 交流\n\n```text\n开始记录');
  await answer(phone).locator('pre').waitFor();
  await desktop.locator('.reading-views button').first().click();
  await answer(desktop).locator('pre').waitFor();
  assert.equal(await composer.inputValue(), '保留这条草稿');
  await phone.reload(); await answer(phone).locator('pre').waitFor();
  await each(async p => {
    assert.equal(await answer(p).locator('h2').count(), 1);
    await p.evaluate(() => { window.heading = document.querySelector('.message.assistant h2') });
  });
  chunk('\n结束记录\n```\n\n');
  const notes = Array.from({ length: 420 }, (_, i) => '第 ' + (i+1) + ' 条读书笔记。观察书中的自然风景，记录本周的阅读体会。');
  for (let start = 0; start < notes.length; start += 35) {
    chunk(notes.slice(start, start + 35).join('\n\n') + '\n\n');
    await pause(95);
  }
  await each(p => answer(p).getByText(notes.at(-1), { exact:true }).waitFor());
  await each(async p => assert.deepEqual(await answer(p).locator('p').filter({ hasText: '条读书笔记' }).allTextContents(), notes));
  console.log('both readers have', body.length, 'characters and', notes.length, 'ordered notes before completion');
  await each(async p => {
    assert(await pane(p).evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2), 'follow the live tail');
    await pane(p).evaluate(el => { el.scrollTop -= 350 });
    await p.locator('.latest').waitFor();
  });
  const positions = await each(p => pane(p).evaluate(el => el.scrollTop));
  await desktop.evaluate(() => {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector('.message.assistant strong'));
    window.getSelection().removeAllRanges(); window.getSelection().addRange(r);
  });
  chunk('已经写完的部分可以先阅读。\n\n');
  await each(p => answer(p).getByText('已经写完的部分可以先阅读。').waitFor({ state:'attached' }));
  await pause(450);
  assert.deepEqual(await each(p => pane(p).evaluate(el => el.scrollTop)), positions);
  assert.equal(await desktop.evaluate(() => window.getSelection().toString()), '12 场');
  await each(p => p.locator('.latest').click());
  for (const ws of sockets.clients) ws.terminate();
  chunk('重新连接后的段落。\n\n');
  await each(p => answer(p).getByText('重新连接后的段落。').waitFor());
  assert(!stream.writableEnded);
  chunk('末段确认。');
  await each(p => answer(p).getByText('末段确认。').waitFor());
  item.content = [{ type:'output_text', text:body, annotations:[] }];
  emit({ type:'response.output_item.done', output_index:0, item });
  emit({ type:'response.completed', response:{ id:'r1', status:'completed', output:[item], usage:{input_tokens:1,output_tokens:1,total_tokens:2} } });
  stream.end();
  await each(p => p.locator('.completed-at').waitFor());
  await each(async p => {
    assert.equal(await p.locator('.message.assistant').count(), 1);
    assert.equal(await answer(p).locator('h2').count(), 1);
    assert(await p.evaluate(() => document.querySelector('.message.assistant h2') === window.heading));
    assert.equal(await answer(p).locator('tbody tr').count(), 3);
    assert.equal(await answer(p).locator('li').count(), 2);
    assert.equal(await answer(p).locator('pre').textContent(), '开始记录\n结束记录\n');
    assert(await pane(p).evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2));
  });
  const done = await manager.mobile(name);
  assert(!done.liveReply); assert.equal(done.messages.at(-1).text, body);
  assert.equal(turns, 1); assert.deepEqual(errors, []);
  console.log('PASS desktop + phone, streaming Markdown, scroll, selection, draft, view switch, reload, reconnect and single authoritative completion');
})().catch(async err => {
  console.error(err, errors);
  if (tmux) try { console.error(tmux('capture-pane','-p','-t','reading').slice(-620)) } catch {}
  if (manager) console.error('provisional replies', manager.activity.replies.current.size);
  process.exitCode = 1;
}).finally(async () => {
  await browser?.close(); terminals?.close(); sockets?.close(); server?.closeAllConnections(); server?.close();
  manager?.cleanup();
  if (tmux) try { tmux('kill-server') } catch {}
  provider?.closeAllConnections(); provider?.close();
  if (root) await fs.rm(root, { recursive:true, force:true, maxRetries: 10 });
});
