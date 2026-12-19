const fs = require('node:fs');
const { timingSafeEqual } = require('node:crypto');
const { WebSocketServer } = require('ws');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const route = /^\/ws\/devices\/([a-zA-Z][a-zA-Z0-9_-]{0,63})$/;
const validName = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value);
const invalid = () => { throw new Error('Invalid private Hub devices configuration'); };

function privateFile(file) {
  if (typeof file !== 'string' || !file.startsWith('/') || /[\0\r\n]/.test(file)) invalid();
  const s = fs.lstatSync(file);
  if (!s.isFile() || (s.mode & 0o077) || ![0, process.getuid()].includes(s.uid)) invalid();
}

// A single personal Hub behind its existing login gate. No SSH details are accepted over HTTP.
function loadConfig(host, file) {
  if (!loopback.has(host) || process.platform !== 'linux') invalid();
  privateFile(file);
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  privateFile(c.sshConfig);
  return validate(c);
}
function validate({ origins, proxyToken, sshConfig, devices }) {
  if (!Array.isArray(origins) || !origins.length ||
      !origins.every(value => typeof value === 'string' && value.startsWith('https://') &&
        new URL(value).origin === value)) invalid();
  if (typeof proxyToken !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(proxyToken)) invalid();
  if (!Array.isArray(devices) || !devices.length || devices.length > 64 ||
      devices.filter(d => d.local === true).length !== 1) invalid();
  const targets = new Map(), labels = new Set();
  for (const d of devices) {
    if (!validName(d.id) || targets.has(d.id) || typeof d.label !== 'string' ||
        !d.label.trim() || d.label.length > 64 || labels.has(d.label.trim()) ||
        (d.local !== undefined && typeof d.local !== 'boolean') ||
        (d.alias !== undefined && (d.local || !validName(d.alias)))) invalid();
    targets.set(d.id, d.alias);
    labels.add(d.label.trim());
  }
  return {
    targets, sshConfig, origins: new Set(origins), token: Buffer.from(proxyToken),
    list: devices.map(d => ({ id: d.id, label: d.label.trim(), local: !!d.local, available: !!(d.local || d.alias) })),
  };
}

function authorized(req, config, upgrade) {
  const { host, origin, 'x-forwarded-proto': proto, 'sec-fetch-site': site } = req.headers;
  const presented = Buffer.from(req.headers['x-hub-device-proxy'] || '');
  // Never pass the private proxy assertion on to a ttyd worker.
  delete req.headers['x-hub-device-proxy'];
  const expected = 'https://' + host;
  return config && loopback.has(req.socket.remoteAddress) && proto === 'https' &&
    config.origins.has(expected) && (origin === expected || (!upgrade && origin === undefined)) &&
    (!site || site === 'same-origin' || site === 'none') &&
    presented.length === config.token.length && timingSafeEqual(presented, config.token);
}

function sshOptions(config, alias) {
  return ['-F', config.sshConfig, '-tt', '-q', '-a', '-x', '-e', 'none',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey',
    '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    '--', alias];
}

function spawnSsh(args) {
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const name of ['HOME', 'USER', 'LOGNAME']) if (process.env[name]) env[name] = process.env[name];
  return require('node-pty').spawn('/usr/bin/ssh', args, {
    name: env.TERM, cwd: '/', cols: 100, rows: 32, env,
  });
}

function send(ws, value) {
  if (ws.readyState !== 1) return;
  if (ws.bufferedAmount > 8 * 1024 * 1024) { ws.close(1013, 'Slow connection'); return; }
  ws.send(JSON.stringify(value));
}

function end(ws, error) {
  send(ws, error ? { type: 'error', message: '设备连接失败或已断开，请检查网络和登录授权。' } : { type: 'exit' });
  ws.close(error ? 1011 : 1000);
}

// One PTY per enrolled device. A browser detaches without sending commands or ending the remote task.
// Replay a bounded screen snapshot, never a recording of user input or past terminal control queries.
class DeviceSession {
  constructor(pty, remove) {
    this.pty = pty;
    this.remove = remove;
    this.clients = new Set();
    this.screen = new Terminal({ cols: 100, rows: 32, scrollback: 2000, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.screen.loadAddon(this.serializer);
    this.pending = 0;
    this.ready = false;
    this.closed = false;
    this.timer = setTimeout(() => this.stop(), 25000);
    this.timer.unref();
    pty.on('error', () => this.stop());
    pty.onData(data => this.output(data));
    pty.onExit(({ exitCode, signal }) => {
      if (this.closed) return;
      this.ended = true;
      this.remove();
      // Drain output that arrived immediately before the exit event.
      this.screen.write('', () => this.finish(!this.ready || exitCode !== 0 || !!signal));
    });
  }

  output(data) {
    if (this.closed || !data) return;
    if (!this.ready) {
      clearTimeout(this.timer);
      this.ready = true;
      for (const ws of this.clients) { ws.attached = true; send(ws, { type: 'ready' }); }
    }
    this.pending += data.length;
    if (this.pending >= 256 * 1024 && !this.paused) { this.paused = true; this.pty.pause(); }
    this.screen.write(data, () => {
      if (this.closed) return;
      for (const ws of this.clients) if (ws.attached) send(ws, { type: 'output', data });
      this.pending -= data.length;
      if (!this.ended && this.paused && this.pending < 128 * 1024) { this.paused = false; this.pty.resume(); }
    });
  }

  attach(ws) {
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    ws.on('message', (data, binary) => this.message(ws, data, binary));
    if (this.ready) this.screen.write('', () => {
      if (this.closed || ws.readyState !== 1) return;
      ws.attached = true;
      send(ws, { type: 'ready' });
      send(ws, { type: 'output', data: this.serializer.serialize() });
    });
  }

  message(ws, raw, binary) {
    if (this.closed || this.ended || ws.readyState !== 1) return;
    let value;
    if (!binary) { try { value = JSON.parse(raw); } catch { /* reject below */ } }
    if (value?.type === 'resize' && Object.keys(value).length === 3 &&
        Number.isInteger(value.cols) && value.cols >= 2 && value.cols <= 400 &&
        Number.isInteger(value.rows) && value.rows >= 1 && value.rows <= 150) {
      // The remote OS can close the descriptor just before node-pty announces exit.
      try { this.pty.resize(value.cols, value.rows); }
      catch { this.stop(); return; }
      this.screen.resize(value.cols, value.rows);
    } else if (ws.attached && value?.type === 'input' && Object.keys(value).length === 2 &&
               typeof value.data === 'string' && Buffer.byteLength(value.data) <= 65536) {
      try { this.pty.write(value.data); }
      catch { this.stop(); }
    } else ws.close(1008, 'Invalid terminal message');
  }

  finish(failed) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    if (!this.ended) this.remove();
    for (const ws of this.clients) end(ws, failed);
    this.clients.clear();
    this.screen.dispose();
  }

  stop() {
    if (this.closed) return;
    this.finish(true);
    this.pty.kill();
  }
}

function install(app, server, config, spawn = spawnSsh) {
  const sessions = new Map();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const heartbeat = config && setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else { ws.alive = false; ws.ping(); }
    }
  }, 25000);
  heartbeat?.unref();

  app.use((req, res, next) => {
    const ok = authorized(req, config, false);
    if (req.path !== '/api/devices') return next();
    if (!config) return res.sendStatus(404);
    if (!ok || req.method !== 'GET' || req.url !== '/api/devices') return res.sendStatus(403);
    res.set('Cache-Control', 'private, no-store').json({ devices: config.list });
  });
  server.on('upgrade', (req, socket, head) => {
    if (socket.destroyed) return;
    const ok = authorized(req, config, true);
    if (!req.url.startsWith('/ws/devices')) return;
    const match = route.exec(req.url);
    const alias = match && config?.targets.get(match[1]);
    if (!ok || !alias) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const id = match[1];
    wss.handleUpgrade(req, socket, head, ws => {
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      ws.on('error', () => ws.terminate());
      if (!sessions.has(id)) {
        let pty;
        try { pty = spawn(sshOptions(config, alias)); }
        catch { end(ws, true); return; }
        sessions.set(id, new DeviceSession(pty, () => sessions.delete(id)));
      }
      sessions.get(id).attach(ws);
    });
  });
  const close = () => {
    clearInterval(heartbeat);
    for (const session of sessions.values()) session.stop();
    wss.close();
  };
  server.once('close', close);
  return { close };
}

module.exports = (app, server, host, file) => install(app, server, file ? loadConfig(host, file) : null);
module.exports.validate = validate;
module.exports.install = install;
