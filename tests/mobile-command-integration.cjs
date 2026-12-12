// Installed Codex + the production tmux paste/key/history pipeline. All input
// stays in a private tmux server and credential-free home with a local provider.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, describe) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Installed Codex command timed out: ${describe}`);
}

// Read what the CLI paints, not just the bytes sent by the browser.
async function checkBrowser(name, directory) {
  const express = require('express');
  const { chromium } = require('playwright');
  const Manager = require('../server/services/session-manager');
  const manager = new Manager(19000, 19001);
  clearInterval(manager.activity.timer);
  const session = { name, shell: 'codex', status: 'running', createdAt: new Date().toISOString(), cwd: directory };
  manager.sessions.set(name, session);
  const app = express();
  app.get('/api/sessions', (_, res) => res.json({ sessions: [session] }));
  app.get('/api/sessions/shells', (_, res) => res.json({ platform: 'linux', shells: [] }));
  app.get('/api/sessions/:name/mobile', (_, res) => res.json({ text: '', messages: [] }));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  const server = app.listen(0, '127.0.0.1');
  const updates = require('../server/ws')(server, manager);
  const streams = require('../server/services/terminal-stream').setupTerminalStreams(server, manager);
  await once(server, 'listening');
  const browser = await chromium.launch({ executablePath: process.env.TEST_CHROMIUM, args: ['--no-sandbox'] });
  try {
    await fs.writeFile(path.join(directory, 'demo.txt'), 'sample');
    await fs.writeFile(path.join(directory, 'tap.txt'), 'sample');
    for (const mobile of [false, true]) {
      const page = await browser.newPage({ isMobile: mobile, hasTouch: mobile,
        viewport: mobile ? { width: 390, height: 844 } : { width: 1260, height: 850 } });
      const host = page.locator('.terminal-host');
      const screen = () => host.evaluate(el => {
        const t = el.terminal, b = t?.buffer.active;
        if (!b) return '';
        return Array.from({ length: t.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true)).join('\n');
      });
      const see = pattern => until(async () => pattern.test(await screen()), pattern.toString())
        .catch(async error => { console.error('Synthetic browser screen:', await screen()); throw error; });
      const key = (code, label) => mobile ? page.locator('.terminal-keys').getByText(label, { exact: true }).tap() : page.keyboard.press(code);
      await page.goto('http://127.0.0.1:' + server.address().port);
      await page.locator('.session-card').click();
      const full = page.locator('.reading-views button').last();
      await full.click();
      await page.keyboard.type('/');
      await see(/\/model\s+/);
      await page.keyboard.type('mod', { delay: 60 });
      await see(/›\s*\/mod\s*\n/u);
      await key('Tab', 'Tab');
      await see(/›\s*\/model\s*\n/u);
      await page.getByRole('button', { name: '实时终端', exact: true }).click();
      await see(/›\s*\/model\s*\n/u);
      await full.click();
      await key('Enter', '回车');
      await see(/Select Model and Effort/);
      const selected = async () => (await screen()).match(/›\s*\d+\..*/u)?.[0];
      const initial = await selected();
      assert(initial);
      await key('ArrowDown', '↓');
      await until(async () => { const item = await selected(); return item && item !== initial; }, 'new model row');
      await key('Escape', 'Esc');
      await until(async () => !(await screen()).includes('Select Model and Effort'), 'model picker dismissed');
      const prefix = mobile ? 'tap' : 'demo';
      await page.keyboard.type('@' + prefix, { delay: 70 });
      await see(new RegExp(prefix + '[.]txt'));
      await key('Escape', 'Esc');
      await until(async () => !(await screen()).includes(prefix + '.txt'), 'dismiss file suggestions');
      await page.keyboard.press('Control+u');
      await until(async () => !(await screen()).includes('@' + prefix), 'clear file query');
      await page.close();
      console.log('PASS real Codex command hints, Tab completion, model menu, navigation, file suggestions:', mobile ? 'touch' : 'desktop');
    }
  } finally {
    await browser.close(); streams.close(); manager.cleanup();
    for (const socket of updates.clients) socket.terminate();
    updates.close(); server.closeAllConnections(); server.close();
  }
}

async function worker() {
  // The parent installs the private environment before this module is loaded,
  // including SessionManager's captured spawn environment and raw child spawns.
  const SessionManager = require('../server/services/session-manager');
  const directory = process.argv[3];
  const name = 'command-fixture';
  const target = `=${name}:`;
  const tm = (...args) => execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const manager = Object.create(SessionManager.prototype);
  manager.sessions = new Map([[name, { name, shell: 'codex', status: 'running', cwd: directory }]]);
  manager.inputQueues = new Map(); manager.paneStarts = new Map();
  const screen = () => manager.history(name).then(value => value.text);
  const input = value => manager.input(name, value);
  const selectedModel = text => text.split('\n').find(line => /^\s*›\s*\d+\./u.test(line));
  let lastScreen = '';
  async function visible(pattern, describe) {
    return until(async () => { lastScreen = await screen(); return pattern.test(lastScreen) && lastScreen; }, describe);
  }
  try {
    tm('new-session', '-d', '-s', name, '-x', '120', '-y', '40', '-c', directory,
      'codex', '--no-daemon', '--no-alt-screen', '-a', 'never', '-s', 'read-only', '-C', directory);
    const panePid = tm('display-message', '-p', '-t', target, '#{pane_pid}');
    await visible(/fixture-model/, 'initial prompt');
    if (process.env.TEST_CHROMIUM) return await checkBrowser(name, directory);
    await input({ text: '/status', key: 'Enter' });
    const status = await visible(/Model provider:\s*fixture|Session status[\s\S]*Model:\s*fixture-model/, '/status output');
    // Recent CLI releases show status in a dismissible picker.
    const statusPicker = status.includes('Session status');
    const countStatus = text => (text.match(statusPicker ? /Session status/g : /Model provider:/g) || []).length;
    if (statusPicker) {
      await input({ key: 'Escape' });
      await until(async () => !countStatus(await screen()), 'close status picker');
    }

    await input({ text: '/model', key: 'Enter' });
    const models = await visible(/Select Model and Effort/, '/model picker');
    const initialSelection = selectedModel(models);
    assert(initialSelection, 'The real model picker has a selected row');
    await input({ key: 'Down' });
    const moved = await until(async () => {
      lastScreen = await screen();
      const selected = selectedModel(lastScreen);
      return selected && selected !== initialSelection && selected;
    }, 'model picker Down redraw');
    await input({ key: 'Up' });
    await until(async () => { lastScreen = await screen(); return selectedModel(lastScreen) === initialSelection; }, 'model picker Up redraw');
    assert.notEqual(moved, initialSelection);
    await input({ key: 'Enter' });
    await visible(/Select Reasoning (?:Effort|Level)/, 'model picker Enter opens effort selection');
    await input({ key: 'Escape' });
    await input({ key: 'Escape' });
    await until(async () => { lastScreen = await screen(); return !/Select Model and Effort|Select Reasoning (?:Effort|Level)/.test(lastScreen); }, 'Escape closes model menus');

    await input({ text: '/resume', key: 'Enter' });
    await visible(/Resume a previous session/, '/resume picker');
    await input({ key: 'Down' }); await input({ key: 'Up' });
    await input({ key: 'Escape' });
    await until(async () => { lastScreen = await screen(); return !/Resume a previous session/.test(lastScreen); }, 'Escape closes resume picker');

    const beforePaste = countStatus(await screen());
    await input({ text: '/status', key: null });
    await visible(/›\s*\/status/u, 'paste-only stays in terminal composer');
    await delay(600);
    assert.equal(countStatus(await screen()), beforePaste,
      'Paste-only must not execute the command or append an implicit Enter');
    await input({ key: 'Enter' });
    await until(async () => {
      lastScreen = await screen();
      return countStatus(lastScreen) === beforePaste + 1;
    }, 'separate Enter executes pasted command exactly once');
    assert.equal(manager.inputQueues.size, 0);
    assert.equal(tm('display-message', '-p', '-t', target, '#{pane_pid}'), panePid,
      'All commands and redraws used the original isolated terminal process');

    let userMessages = 0, modelTurns = 0;
    async function walk(folder) {
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) await walk(file);
        else if (entry.name.endsWith('.jsonl')) for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
          let event; try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'response_item' && event.payload?.role === 'user') userMessages++;
          if (event.type === 'event_msg' && event.payload?.type === 'task_started') modelTurns++;
        }
      }
    }
    await walk(process.env.CODEX_HOME);
    assert.equal(userMessages, 0, 'Local slash commands have no matching user transcript receipt');
    assert.equal(modelTurns, 0, 'Navigation and local commands must not start model turns');
    console.log('Production input pipeline: /status, /model, /resume, Down/Up/Enter/Escape, paste-only, separate Enter and terminal redraw passed; zero transcript user messages/model turns.');
  } catch (error) {
    if (lastScreen) console.error('Synthetic terminal at failure:\n' + lastScreen);
    throw error;
  } finally { try { tm('kill-server'); } catch { /* The isolated server may already have exited. */ } }
}

async function integration() {
  assert.equal(process.platform, 'linux', 'The installed Codex/tmux integration runs on Linux');
  let directory, child, childTimeout, env, modelRequests = 0, providerRequests = 0;
  const provider = http.createServer(async (req, res) => {
    for await (const _chunk of req) { /* Synthetic requests only; no credentials or prompts retained. */ }
    providerRequests++;
    if (req.url === '/v1/responses') modelRequests++;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}');
  });
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hub-command-codex-'));
    const codexHome = path.join(directory, 'codex'); await fs.mkdir(codexHome);
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    await fs.writeFile(path.join(codexHome, 'config.toml'), `model = "fixture-model"\nmodel_provider = "fixture"\ncheck_for_update_on_startup = false\n[features]\nplugins = false\nin_app_updates = false\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "http://127.0.0.1:${provider.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects.${JSON.stringify(directory)}]\ntrust_level = "trusted"\n`);
    env = { PATH: process.env.PATH, HOME: directory, CODEX_HOME: codexHome, TMUX_TMPDIR: directory,
      XDG_RUNTIME_DIR: directory, LANG: 'C.UTF-8', TERM: 'xterm-256color' };
    if (process.argv.includes('--browser')) {
      env.TEST_CHROMIUM = require('playwright').chromium.executablePath();
      if (process.env.HUB_PUBLIC_DIR) env.HUB_PUBLIC_DIR = process.env.HUB_PUBLIC_DIR;
    }
    child = spawn(process.execPath, [__filename, '--fixture-worker', directory], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    childTimeout = setTimeout(() => child.kill('SIGTERM'), 90000);
    const [code, signal] = await once(child, 'exit');
    assert.equal(signal, null, 'Isolated command test must finish before its deadline');
    assert.equal(code, 0, 'Production input pipeline fixture must pass');
    assert.equal(modelRequests, 0, 'Local terminal commands make no model API requests');
    assert.equal(providerRequests, 0, 'This local command/menu scenario needs no provider calls');
    console.log('Installed Codex local command integration passed with zero provider/model requests.');
  } finally {
    clearTimeout(childTimeout); child?.kill();
    if (env) try { execFileSync('tmux', ['kill-server'], { env, timeout: 5000, stdio: 'ignore' }); } catch { /* Already stopped. */ }
    provider.closeAllConnections(); provider.close();
    await delay(300); if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
}

(process.argv[2] === '--fixture-worker' ? worker() : integration()).catch(error => { console.error(error); process.exitCode = 1; });
