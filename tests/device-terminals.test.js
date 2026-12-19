const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
const express = require('express');
const WebSocket = require('ws');
const devices = require('../server/services/device-terminals');

const proxyToken = randomBytes(32).toString('hex');
const config = {
  origins: ['https://test.invalid', 'https://lab.invalid'],
  proxyToken, sshConfig: '/private/test-ssh',
  devices: [
    { id: 'home', label: '本机', local: true },
    { id: 'work', label: '工作台', alias: 'test-work' },
    { id: 'studio', label: '工坊', alias: 'test-studio' },
    { id: 'empty', label: '备用机' },
  ],
};
const headers = {
  host: 'test.invalid', 'x-hub-device-proxy': proxyToken,
  'x-forwarded-proto': 'https', origin: 'https://test.invalid',
};

class FakePty extends EventEmitter {
  constructor(args) { super(); this.args = args; this.inputs = []; }
  onData(fn) { this.on('data', fn); }
  onExit(fn) { this.on('exit', fn); }
  write(data) { this.inputs.push(data); this.emit('input'); }
  resize(cols, rows) { this.size = { cols, rows }; this.emit('size'); }
  kill() { this.killed = true; }
  complete(exitCode) { this.emit('exit', { exitCode }); }
}

async function setup(t, { disabled = false, fail = false } = {}) {
  const app = express(), server = http.createServer(app);
  // Reproduce the existing normalized mount point, both for HTTP and upgrade requests.
  const normalize = req => { req.url = req.url.replace(/^\/hub(?=\/)/, ''); };
  app.use((req, _res, next) => { normalize(req); next(); });
  server.on('upgrade', normalize);
  const processes = [];
  const handler = devices.install(app, server, disabled ? null : devices.validate(config), args => {
    if (fail) throw new Error('sensitive-test-message');
    const proc = new FakePty(args);
    processes.push(proc);
    return proc;
  });
  app.get('/terminal/example', (req, res) => res.json({ forwarded: !!req.headers['x-hub-device-proxy'] }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => {
    handler.close();
    server.closeAllConnections();
    server.close();
  });
  function get(path, custom = {}) {
    return new Promise((resolve, reject) => {
      const h = { ...headers, ...custom };
      for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
      const req = http.get({ host: '127.0.0.1', port, path, headers: h, agent: false }, res => {
        let data = '';
        res.setEncoding('utf8').on('data', chunk => data += chunk);
        res.on('end', () => resolve({ status: res.statusCode, data }));
      });
      req.on('error', reject);
    });
  }
  async function connect(id, custom = {}) {
    const h = { ...headers, ...custom };
    for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/hub/ws/devices/' + id, { headers: h });
    const feed = [], reader = [];
    ws.on('message', msg => {
      const entry = JSON.parse(msg);
      if (reader.length) reader.shift()(entry);
      else feed.push(entry);
    });
    ws.next = () => feed.length ? feed.shift() : new Promise(resolve => reader.push(resolve));
    ws.post = value => ws.send(JSON.stringify(value));
    t.after(() => ws.terminate());
    await once(ws, 'open');
    return ws;
  }
  return { get, connect, processes };
}

test('only server-defined SSH aliases and one local target are allowed', () => {
  for (const alias of ['-help', 'host:1234', 'user@test', 'x y', 'test/other', 'x\n', '', null]) {
    assert.throws(() => devices.validate({ ...config, devices: [config.devices[0], { ...config.devices[1], alias }] }));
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

test('no enrollment, no device API or terminal, existing routes stay untouched', async t => {
  const { get, connect, processes } = await setup(t, { disabled: true });
  assert.equal((await get('/api/devices')).status, 404);
  await assert.rejects(connect('work'), /403/);
  assert.equal((await get('/terminal/example')).status, 200);
  assert.equal(processes.length, 0);
});

test('device discovery accepts authenticated same-origin fetch without Origin, WS requires Origin', async t => {
  const { get, connect, processes } = await setup(t);
  const reply = await get('/hub/api/devices', { origin: null });
  assert.equal(reply.status, 200);
  assert.deepEqual(JSON.parse(reply.data).devices, config.devices.map(d => ({
    id: d.id, label: d.label, local: !!d.local, available: d.id !== 'empty',
  })));
  assert.equal(JSON.parse((await get('/terminal/example')).data).forwarded, false);
  for (const bad of [
    { host: 'other.invalid' }, { origin: 'https://lab.invalid' },
    { origin: 'null' }, { 'x-hub-device-proxy': null },
    { 'x-hub-device-proxy': 'a'.repeat(64) }, { 'x-forwarded-proto': 'http' },
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    assert.equal((await get('/api/devices', bad)).status, 403);
    await assert.rejects(connect('work', bad), /403/);
  }
  await assert.rejects(connect('work', { origin: null }), /403/);
  for (const id of ['home', 'empty', 'other', 'work?alias=studio', 'work/foo', 'work%2Fstudio']) {
    await assert.rejects(connect(id), /403/);
  }
  assert.equal(processes.length, 0);
});

test('switch, reconnect and concurrent observers retain the correct PTY without replaying input', { timeout: 5000 }, async t => {
  const { connect, processes } = await setup(t);
  const a = await connect('work'), b = await connect('studio');
  const [left, right] = processes;
  assert.deepEqual(processes.map(p => p.args.at(-1)), ['test-work', 'test-studio']);
  for (const arg of ['StrictHostKeyChecking=yes', 'BatchMode=yes', 'ClearAllForwardings=yes',
    'IdentityAgent=none', 'PreferredAuthentications=publickey', 'PermitLocalCommand=no', '-a', '-x', '-e', 'none']) {
    assert.ok(left.args.includes(arg));
  }
  const resized = once(left, 'size');
  a.post({ type: 'resize', cols: 78, rows: 22 });
  await resized;
  assert.deepEqual(left.size, { cols: 78, rows: 22 });
  left.emit('data', '工作台> ');
  right.emit('data', '工坊> ');
  for (const ws of [a, b]) assert.equal((await ws.next()).type, 'ready');
  assert.equal((await a.next()).data, '工作台> ');
  assert.equal((await b.next()).data, '工坊> ');
  const write = once(left, 'input');
  a.post({ type: 'input', data: '示例\r' });
  await write;
  a.close();
  await once(a, 'close');
  left.emit('data', '\r\n完成\r\n');
  const reconnected = await connect('work'), other = await connect('work');
  for (const ws of [reconnected, other]) {
    assert.equal((await ws.next()).type, 'ready');
    const snapshot = (await ws.next()).data;
    assert.match(snapshot, /完成/);
    assert.doesNotMatch(snapshot, /工坊|示例/);
  }
  assert.equal(processes.length, 2);
  assert.deepEqual(left.inputs, ['示例\r']);
  assert.deepEqual(right.inputs, []);
  left.emit('data', '结束');
  left.complete(0);
  for (const ws of [reconnected, other]) {
    assert.equal((await ws.next()).data, '结束');
    assert.equal((await ws.next()).type, 'exit');
  }
  const fresh = await connect('work');
  assert.equal(processes.length, 3);
  processes[2].complete(255);
  assert.equal((await fresh.next()).type, 'error');
  assert.equal(right.killed, undefined);
});

test('connection failures do not reveal internal information or start a fallback shell', { timeout: 3000 }, async t => {
  const { connect, processes } = await setup(t, { fail: true });
  const ws = await connect('work');
  const message = await ws.next();
  assert.equal(message.type, 'error');
  assert.doesNotMatch(message.message, /sensitive|test-work/);
  assert.equal(processes.length, 0);
});

test('reject input before attachment, malformed frames, and requests to retarget the PTY', { timeout: 5000 }, async t => {
  const { connect, processes } = await setup(t);
  const ws = await connect('work');
  ws.post({ type: 'input', data: 'pending' });
  assert.equal((await once(ws, 'close'))[0], 1008);
  const [pty] = processes;
  pty.emit('data', 'ok');
  for (const bad of [
    { type: 'input', data: 'test', alias: 'other' }, { type: 'input', data: 'x'.repeat(65537) },
    { type: 'resize', cols: 800, rows: 20 }, { type: 'input', data: {} }, null,
  ]) {
    const client = await connect('work');
    assert.equal((await client.next()).type, 'ready');
    client.post(bad);
    assert.equal((await once(client, 'close'))[0], 1008);
  }
  assert.equal(processes.length, 1);
  assert.deepEqual(pty.inputs, []);
  assert.equal(pty.size, undefined);
});
