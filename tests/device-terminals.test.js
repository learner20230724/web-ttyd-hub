const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const WebSocket = require('ws');
const devices = require('../server/services/device-terminals');

const config = {
  origins: ['https://test.invalid', 'https://lab.invalid'],
  proxyToken: randomBytes(32).toString('hex'), sshConfig: '/private/test-ssh',
  devices: [
    { id: 'home', label: '本机', local: true },
    { id: 'work', label: '工作台', alias: 'test-work', command: 'node hub-local.js 17861 auth.json' },
    { id: 'studio', label: '工坊', alias: 'test-studio', command: 'node hub-local.js 17862 auth.json /home-terminal', base: '/home-terminal' },
    { id: 'empty', label: '备用机' },
  ],
};
function headers(custom) {
  const h = {
    host: 'test.invalid', 'x-forwarded-proto': 'https', 'x-hub-device-proxy': config.proxyToken,
    origin: 'https://test.invalid', cookie: 'browser=synthetic', authorization: 'Basic synthetic', ...custom,
  };
  for (const k of Object.keys(h)) if (h[k] === null) delete h[k];
  return h;
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Only the SSH executable is substituted. Each enrolled machine gets an isolated
// HTTP + WS endpoint and uses the real local adapter via the real multiplexed link.
async function setup(t, { disabled = false, offline = false, dropInput = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-hub-'));
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, JSON.stringify({ cookieKey: randomBytes(32).toString('hex') }), { mode: 0o600 });
  const endpoints = new Map(), calls = [], processes = [];
  const app = express(), server = http.createServer(app);
  const wss = new WebSocket.Server({ noServer: true });
  for (const d of config.devices.filter(row => row.alias)) {
    const hub = http.createServer((req, res) => {
      const h = req.headers;
      if (h['x-hub-device-proxy'] || h.authorization || !h.cookie?.startsWith('hub_windows_auth=')) {
        return res.writeHead(403).end();
      }
      res.setHeader('Set-Cookie', 'local=synthetic');
      calls.push({ id: d.id, method: req.method, path: req.url });
      const root = (d.base || '') + '/terminal/chat';
      if (req.url === root + '/') {
        const body = '<!doctype html><link href="' + root + '/vendor/xterm.css"><script src="' +
          root + '/vendor/xterm.js"></script><script>new WebSocket("ws://"+location.host+"' + root + '/ws")</script>';
        return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }).end(body);
      }
      if (req.url.endsWith('/chat/files')) {
        if (h['x-ttyd-generation'] !== 'first' || h['x-ttyd-thread'] !== '' ||
            h['content-type'] !== 'application/octet-stream') return res.writeHead(409).end();
        res.writeHead(201);
        return req.pipe(res);
      }
      if (req.url.endsWith('/chat/mobile') && h['if-none-match'] === '"known"' && h['x-ttyd-delta'] === 'fields-v1') {
        return res.writeHead(304, { ETag: '"known"', 'X-TTYD-State': d.id }).end();
      }
      if (req.url.endsWith('/chat/input')) {
        if (dropInput) return;
        if (h['content-type'] !== 'application/json') return res.writeHead(415).end();
        let body = '';
        req.setEncoding('utf8').on('data', chunk => body += chunk);
        return req.on('end', () => res.end(d.id + ':' + body));
      }
      res.end(d.id + ':' + req.url);
    });
    hub.on('upgrade', (req, socket, head) => {
      if (req.headers['x-hub-device-proxy'] || req.headers.authorization ||
          !req.headers.cookie?.startsWith('hub_windows_auth=')) return socket.destroy();
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => {});
        ws.on('message', data => ws.send(d.id + ':' + req.url + ':' + data));
      });
    });
    endpoints.set(d.alias, { hub, port: await listen(hub), d });
  }
  const handler = devices.install(app, server, disabled ? null : devices.validate(config), args => {
    if (offline) throw new Error('sensitive-test-message');
    const { d, port } = endpoints.get(args.at(-2));
    assert.equal(args.at(-1), d.command);
    const child = spawn(process.execPath, [path.join(__dirname, '../server/services/hub-local.js'),
      String(port), auth, ...(d.base ? [d.base] : [])], { windowsHide: true });
    processes.push({ args, child });
    return child;
  });
  app.get('/terminal/example', (req, res) => res.json({ forwarded: !!req.headers['x-hub-device-proxy'] }));
  app.get('/devices/:id/', (_req, res) => res.end('shared frontend'));
  const port = await listen(server);
  t.after(() => {
    handler.close();
    for (const { child } of processes) if (child.exitCode == null && !child.killed) child.kill();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    for (const s of [server, ...[...endpoints.values()].map(x => x.hub)]) {
      s.closeAllConnections();
      s.close();
    }
    fs.unlinkSync(auth);
    fs.rmdirSync(dir);
  });
  function request(url, custom = {}, body) {
    const h = headers(custom);
    if (body) h['content-length'] = body.length;
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: url, method: body ? 'POST' : 'GET',
        headers: h, agent: false }, res => {
        const data = [];
        res.on('data', part => data.push(part));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(data) }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  async function connect(url, custom = {}) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + url, { headers: headers(custom), handshakeTimeout: 6000 });
    t.after(() => ws.terminate());
    await once(ws, 'open');
    return ws;
  }
  return { request, connect, calls, processes, endpoints };
}

test('aliases and fixed local adapter commands must come from valid server configuration', () => {
  const target = fields => devices.validate({ ...config, devices: [config.devices[0], { ...config.devices[1], ...fields }] });
  for (const alias of ['-help', 'host:1234', 'user@test', 'x y', 'test/other', 'x\n', '', null]) {
    assert.throws(() => target({ alias }));
  }
  for (const command of [undefined, '', 'node adapter.js; exit', 'node a.js|other', 'node\nother']) {
    assert.throws(() => target({ command }));
  }
  for (const base of ['//test.invalid', 'https://test.invalid', '/test/../example', '/?device=work']) {
    assert.throws(() => target({ base }));
  }
  for (const params of [
    { devices: [] }, { devices: config.devices.slice(1) },
    { devices: [...config.devices, { id: 'work', label: 'new' }] },
    { devices: [{ ...config.devices[0], alias: 'alpha' }] },
    { origins: ['http://test.invalid'] }, { origins: [] }, { origins: ['https://test.invalid/path'] },
    { proxyToken: 'short' },
  ]) assert.throws(() => devices.validate({ ...config, ...params }));
  assert.throws(() => devices(null, null, '0.0.0.0', '/no-configuration'));
});

test('no enrollment, no device API, existing routes stay untouched', async t => {
  const { request, processes } = await setup(t, { disabled: true });
  assert.equal((await request('/api/devices')).status, 404);
  const local = await request('/terminal/example');
  assert.equal(local.status, 200);
  assert.equal(JSON.parse(local.data).forwarded, false);
  assert.equal(processes.length, 0);
});

test('the login gate protects discovery, device API, terminal, and WebSocket before any connection', async t => {
  const { request, connect, processes } = await setup(t);
  const reply = await request('/api/devices', { origin: null });
  assert.equal(reply.status, 200);
  assert.deepEqual(JSON.parse(reply.data).devices, config.devices.map(d => ({
    id: d.id, label: d.label, local: !!d.local, available: d.id !== 'empty',
  })));
  assert.equal((await request('/devices/work/')).data.toString(), 'shared frontend');
  for (const bad of [
    { host: 'other.invalid' }, { origin: 'https://lab.invalid' },
    { origin: 'null' }, { 'x-hub-device-proxy': null },
    { 'x-hub-device-proxy': 'a'.repeat(64) }, { 'x-forwarded-proto': 'http' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    for (const url of ['/api/devices', '/devices/work/api/sessions', '/devices/work/terminal/chat/']) {
      assert.equal((await request(url, bad)).status, 403);
    }
    await assert.rejects(connect('/devices/work/ws', bad), /403/);
  }
  await assert.rejects(connect('/devices/work/ws', { origin: null }), /403/);
  for (const url of ['/devices/home/api/sessions', '/devices/unknown/api/sessions', '/devices/work/api/devices',
    '/devices/work%2Fstudio/api/sessions', '/devices/work/other']) {
    assert.equal((await request(url)).status, 404, url);
  }
  assert.equal((await request('/devices/empty/api/sessions')).status, 503);
  await assert.rejects(connect('/devices/empty/ws'), /503/);
  await assert.rejects(connect('/devices/home/ws'), /404/);
  await assert.rejects(connect('/ws/devices/work'), /404/);
  assert.equal(processes.length, 0);
});

test('project, conversation, usage, history, file, and WS traffic use only the selected device', { timeout: 20000 }, async t => {
  const { request, connect, processes } = await setup(t);
  const paths = ['/api/sessions', '/api/sessions/projects', '/api/sessions/codex-usage',
    '/api/sessions/codex-history?limit=4&offset=3', '/api/sessions/chat/history', '/api/sessions/chat/images/pic'];
  await Promise.all(['work', 'studio'].flatMap(id => paths.map(async url => {
    const result = await request('/devices/' + id + url);
    assert.equal(result.status, 200);
    assert.equal(result.data.toString(), id + ':' + (id === 'studio' ? '/home-terminal' : '') + url);
    assert.equal(result.headers['set-cookie'], undefined);
  })));
  const conditional = await request('/devices/work/api/sessions/chat/mobile',
    { 'if-none-match': '"known"', 'x-ttyd-delta': 'fields-v1' });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.headers['x-ttyd-state'], 'work');
  const file = randomBytes(32769);
  const result = await request('/devices/studio/api/sessions/chat/files', {
    'content-type': 'application/octet-stream', 'x-ttyd-generation': 'first', 'x-ttyd-thread': '',
  }, file);
  assert.equal(result.status, 201);
  assert.deepEqual(result.data, file);
  await Promise.all(['work', 'studio'].map(async id => {
    const message = JSON.stringify({ text: '继续 ' + id });
    const reply = await request('/devices/' + id + '/api/sessions/chat/input',
      { 'content-type': 'application/json' }, Buffer.from(message));
    assert.equal(reply.data.toString(), id + ':' + message);
  }));
  for (const [id, url] of [['work', '/ws'], ['work', '/ws/terminal/chat'], ['studio', '/terminal/chat/ws']]) {
    const ws = await connect('/devices/' + id + url);
    const incoming = once(ws, 'message');
    ws.send('synthetic');
    assert.equal((await incoming)[0].toString(), id + ':' + (id === 'studio' ? '/home-terminal' : '') + url + ':synthetic');
    const closed = once(ws, 'close');
    ws.close();
    await closed;
  }
  assert.equal(processes.length, 2);
  for (const { args } of processes) {
    for (const option of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'ClearAllForwardings=yes', 'IdentityAgent=none',
      'PreferredAuthentications=publickey', 'PermitLocalCommand=no', '-a', '-x', '-T']) assert.ok(args.includes(option), option);
  }
});

test('a previously running Windows terminal loads its assets and socket through the selected prefix', { timeout: 15000 }, async t => {
  const { request } = await setup(t);
  const result = await request('/devices/studio/terminal/chat/');
  assert.equal(result.status, 200);
  const html = result.data.toString();
  for (const suffix of ['vendor/xterm.css', 'vendor/xterm.js', 'ws']) {
    assert.ok(html.includes('/devices/studio/terminal/chat/' + suffix), suffix);
  }
  assert.doesNotMatch(html, /home-terminal/);
});

test('a lost request is not replayed when reconnecting the same device', { timeout: 15000 }, async t => {
  const { request, calls, processes, endpoints } = await setup(t, { dropInput: true });
  const input = '/devices/work/api/sessions/chat/input';
  // Interrupt only after the device has accepted the request. We cannot tell
  // whether its operation committed, so reconnection must not resubmit it.
  const accepted = once(endpoints.get('test-work').hub, 'request');
  const interrupted = request(input, { 'content-type': 'application/json' }, Buffer.from('{"text":"synthetic"}'))
    .then(r => r.status, () => 0);
  await accepted;
  const child = processes[0].child, closed = once(child, 'close');
  child.kill();
  await closed;
  assert.ok([0, 502, 503].includes(await interrupted));
  assert.equal((await request('/devices/work/api/sessions')).status, 200);
  assert.equal(processes.length, 2);
  assert.deepEqual(calls, [
    { id: 'work', method: 'POST', path: '/api/sessions/chat/input' },
    { id: 'work', method: 'GET', path: '/api/sessions' },
  ]);
});

test('an unavailable device reports failure without disclosing the private transport', { timeout: 6000 }, async t => {
  const { request, processes } = await setup(t, { offline: true });
  const reply = await request('/devices/work/api/sessions');
  assert.equal(reply.status, 503);
  assert.doesNotMatch(reply.data.toString(), /sensitive|test-work/);
  assert.equal(processes.length, 0);
});
