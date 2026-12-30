const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomBytes, createHmac } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const createLink = require('../server/services/hub-link');

// Each fixture uses a real child process and an isolated loopback Hub with synthetic keys.
async function setup(t, prefix = '', desktop) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub link '));
  const auth = path.join(dir, 'auth.json');
  const cookieKey = randomBytes(32).toString('hex');
  fs.writeFileSync(auth, JSON.stringify({ cookieKey }), { mode: 0o600 });
  const paths = [], children = [], statuses = [];
  const wss = new WebSocket.Server({ noServer: true });
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = String(server.address().port);
  const host = '127.0.0.1:' + port;
  const headers = { Cookie: 'test_browser=private', Authorization: 'Basic synthetic',
    Origin: 'https://example.invalid', 'X-Hub-Device-Proxy': 'test-assertion' };
  const link = createLink({
    spawn() {
      const child = spawn(process.execPath, [
        path.join(__dirname, '../server/services/hub-local.js'), port, auth, ...(prefix ? [prefix] : []),
      ], { windowsHide: true, env: { ...process.env, CODEX_HOME:dir } });
      children.push(child);
      return child;
    },
    onStatus: value => statuses.push(value),
  });
  t.after(() => {
    link.close();
    for (const child of children) if (child.exitCode == null && !child.killed) child.kill();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
    fs.unlinkSync(auth);
    fs.rmdirSync(dir);
  });

  function authorized(req) {
    paths.push(req.url);
    const h = req.headers;
    const token = /^hub_windows_auth=(\d+)\.([a-f0-9]{64})$/.exec(h.cookie || '');
    return h.host === host && h.origin === 'http://' + host && !h.authorization &&
      !h['x-hub-device-proxy'] && token && Number(token[1]) > Date.now() && Number(token[1]) <= Date.now() + 60000 &&
      token[2] === createHmac('sha256', cookieKey).update(token[1]).digest('hex');
  }
  server.on('request', (req, res) => {
    if (!authorized(req)) { res.writeHead(401).end(); return; }
    res.setHeader('Set-Cookie', 'local_test=private');
    if (desktop) {
      if (req.url === prefix + '/api/sessions') return res.end('{"sessions":[]}');
      if (req.url.startsWith(prefix + '/api/sessions/projects')) {
        if (desktop.deny) return res.writeHead(401).end();
        if (desktop.native) {
          res.setHeader('x-ttyd-directory','1');
          return res.end('{"sections":[]}');
        }
        return res.end(JSON.stringify({ projects:[{ name:'Sample', path:dir, sessionCount:0 }] }));
      }
    }
    if (req.url === prefix + '/api/sessions/one/input') return; // Disconnect after accepting input.
    if (req.url === prefix + '/api/sessions/two/input' &&
        (req.headers['transfer-encoding'] !== 'chunked' || req.headers['content-type'] !== 'application/json')) {
      return res.writeHead(400).end();
    }
    if (req.url === prefix + '/api/sessions/one/files') {
      const h = req.headers;
      if (h['content-type'] !== 'application/octet-stream' || !Number(h['content-length']) ||
          h['x-ttyd-generation'] !== 'first' || h['x-ttyd-thread'] !== '') return res.writeHead(409).end();
      res.writeHead(201);
    }
    if (req.url === prefix + '/api/sessions/one/mobile') {
      if (req.headers['if-none-match'] !== '"previous"' || req.headers['x-ttyd-delta'] !== 'fields-v1') {
        return res.writeHead(412).end();
      }
      return res.writeHead(304, { ETag: '"previous"', 'X-TTYD-State': 'idle' }).end();
    }
    if (req.method === 'POST') req.pipe(res);
    else res.end(req.url);
  });
  wss.on('headers', lines => lines.push('Set-Cookie: local_test=private'));
  server.on('upgrade', (req, socket, head) => {
    if (!authorized(req)) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => {});
      ws.on('message', (data, binary) => ws.send(data, { binary }));
    });
  });

  async function request(url, body, extra = {}) {
    const stream = await link.open();
    return new Promise((resolve, reject) => {
      const req = http.request({ path: url, method: body ? 'POST' : 'GET', createConnection: () => stream,
        headers: { ...headers, ...(Buffer.isBuffer(body) && { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length }),
          ...extra },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      if (Array.isArray(body)) {
        for (const part of body) req.write(part);
        req.end();
      } else req.end(body);
    });
  }
  async function socket(url) {
    const stream = await link.open();
    const ws = new WebSocket('ws://example.invalid' + url, { createConnection: () => stream, headers });
    let response;
    ws.once('upgrade', res => { response = res; });
    await once(ws, 'open');
    assert.equal(response.headers['set-cookie'], undefined);
    return ws;
  }
  return { link, children, statuses, server, paths, request, socket };
}

test('parallel HTTP, terminal and file traffic use one device process and keep local authentication local',
  { timeout: 20000 }, async t => {
    const f = await setup(t, '/home-terminal');
    const paths = ['/api/sessions', '/api/sessions/projects', '/api/sessions/codex-usage',
      '/api/sessions/codex-history?offset=2&limit=4', '/terminal/one/vendor/xterm.js'];
    const replies = await Promise.all(paths.map(p => f.request(p)));
    for (const [i, reply] of replies.entries()) {
      assert.equal(reply.status, 200);
      assert.equal(reply.headers['set-cookie'], undefined);
      assert.equal(reply.data.toString(), '/home-terminal' + paths[i]);
    }
    const sockets = await Promise.all(['/ws', '/ws/terminal/one', '/terminal/one/ws'].map(p => f.socket(p)));
    const data = randomBytes(2 * 1024 * 1024 + 35);
    const upload = f.request('/api/sessions/one/files', data, { 'X-TTYD-Generation': 'first', 'X-TTYD-Thread': '' });
    await Promise.all(sockets.map(async (ws, i) => {
      const sample = Buffer.from('isolated stream ' + i);
      const message = once(ws, 'message');
      ws.send(sample);
      assert.deepEqual((await message)[0], sample);
      const closed = once(ws, 'close');
      ws.close();
      await closed;
    }));
    const result = await upload;
    assert.equal(result.status, 201);
    assert.ok(data.equals(result.data));
    assert.equal(f.children.length, 1);
    assert.ok(f.statuses.includes(true));
  });

test('conditional conversation refresh preserves status and device metadata', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const reply = await f.request('/api/sessions/one/mobile', undefined,
    { 'If-None-Match': '"previous"', 'X-TTYD-Delta': 'fields-v1' });
  assert.equal(reply.status, 304);
  assert.equal(reply.headers.etag, '"previous"');
  assert.equal(reply.headers['x-ttyd-state'], 'idle');
  assert.equal(reply.data.length, 0);
});

test('chunked conversation requests preserve mixed string headers and binary bodies', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const body = Buffer.from(JSON.stringify({ text: '恢复此会话 ✨'.repeat(4096) }));
  // Split the UTF-8 message inside a multi-byte character, with no Content-Length.
  const reply = await f.request('/api/sessions/two/input', [body.subarray(0, 10), body.subarray(10)],
    { 'Content-Type': 'application/json' });
  assert.equal(reply.status, 200);
  assert.ok(reply.data.equals(body));
  assert.equal((await f.request('/api/sessions')).status, 200);
  assert.equal(f.children.length, 1);
});

test('unrelated paths never reach the local server', { timeout: 15000 }, async t => {
  const f = await setup(t);
  for (const p of ['/api/devices', '/api/sessions-extra', '/assets/other.js', '/']) {
    const reply = await f.request(p);
    assert.ok(reply.status >= 400 && reply.status < 500);
  }
  assert.deepEqual(f.paths, []);
  assert.equal((await f.request('/api/sessions')).status, 200);
});

test('interrupted input is never retried and a later request reconnects', { timeout: 15000 }, async t => {
  const f = await setup(t);
  const ws = await f.socket('/ws');
  const socketClosed = once(ws, 'close');
  const received = once(f.server, 'request');
  const interrupted = assert.rejects(f.request('/api/sessions/one/input', Buffer.from('one message')));
  await received;
  const child = f.children[0];
  const stopped = once(child, 'close');
  child.kill();
  await Promise.all([interrupted, stopped, socketClosed]);
  assert.ok(f.statuses.includes(false));
  const result = await f.request('/api/sessions');
  assert.equal(result.status, 200);
  assert.equal(f.children.length, 2);
  assert.deepEqual(f.paths, ['/ws', '/api/sessions/one/input', '/api/sessions']);
});

test('failed startup rejects all waiting users and shutdown cannot start a new process', { timeout: 15000 }, async t => {
  let starts = 0;
  const link = createLink({
    spawn() {
      starts++;
      return spawn(process.execPath, ['-e', 'process.exit(1)'], { windowsHide: true });
    },
  });
  t.after(() => link.close());
  await Promise.all([assert.rejects(link.open()), assert.rejects(link.open())]);
  link.close();
  await assert.rejects(link.open());
  assert.equal(starts, 1);
});

test('a signed directory connector keeps an authenticated busy Hub usable until it switches', async t => {
  const desktop = {};
  const f = await setup(t, '/home-terminal', desktop);
  const tree = '/api/sessions/projects?view=tree';
  const response = await f.request(tree);
  assert.equal(response.status,200);
  const project = JSON.parse(response.data).sections[0].items[0];
  assert.equal(project.name,'Sample');
  const page = await f.request('/api/sessions/codex-history?project=' + project.id);
  assert.deepEqual(JSON.parse(page.data), { sessions:[], total:0, nextOffset:null });
  desktop.deny = true;
  assert.equal((await f.request(tree)).status,401);
  assert.equal((await f.request('/api/sessions/codex-history?project=' + project.id)).status,401);
  desktop.deny = false;
  desktop.native = true;
  assert.deepEqual(JSON.parse((await f.request(tree)).data),{sections:[]});
  const after = '/api/sessions/codex-history?project=native';
  assert.equal((await f.request(after)).data.toString(),'/home-terminal' + after);
});
