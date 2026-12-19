const fs = require('node:fs');
const { timingSafeEqual } = require('node:crypto');
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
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
    if (d.alias && (typeof d.command !== 'string' || d.command.length > 512 ||
        !/^[\w.:/\\~ -]+$/.test(d.command) || !d.command.trim())) invalid();
    if (!d.alias && d.command !== undefined) invalid();
    if (d.base !== undefined && (typeof d.base !== 'string' || !/^(?:\/[A-Za-z0-9_-]+)*$/.test(d.base))) invalid();
    targets.set(d.id, d);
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
  return ['-F', config.sshConfig, '-T', '-q', '-a', '-x', '-e', 'none',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=publickey',
    '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'PermitLocalCommand=no', '-o', 'ClearAllForwardings=yes',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
    '--', alias];
}


function spawnSsh(args) {
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
  for (const name of ['HOME', 'USER', 'LOGNAME']) if (process.env[name]) env[name] = process.env[name];
  return require('node:child_process').spawn('/usr/bin/ssh', args, { env, cwd: '/', stdio: 'pipe' });
}
const http = require('node:http');
const createLink = require('./hub-link');
const pick = (headers, allowed) => Object.fromEntries(Object.entries(headers).filter(([name]) => allowed.has(name)));
const incoming = new Set(['content-type','content-length','accept','if-none-match','if-modified-since','range',
  'x-ttyd-delta','x-ttyd-thread','x-ttyd-generation','sec-websocket-key','sec-websocket-version',
  'sec-websocket-protocol','sec-websocket-extensions']);
const outgoing = new Set(['content-type','content-length','content-disposition','content-range','etag',
  'cache-control','accept-ranges','last-modified','x-ttyd-state','x-content-type-options',
  'sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions']);
const targetRoute = /^\/devices\/([a-zA-Z][\w-]{0,63})(\/[^?]*)?(\?.*)?$/;
function parse(req, config, websocket) {
  const match = targetRoute.exec(req.url);
  const target = match && config.targets.get(match[1]);
  if (!target || target.local) return { status: 404 };
  const [, id, path = '/', query = ''] = match;
  if (!websocket && path === '/' && ['HEAD','GET'].includes(req.method)) return { frontend: true };
  if (websocket ? !/^\/(?:ws(?:\/terminal\/[\w-]+)?|terminal\/[\w-]+\/ws)$/.test(path) :
      !/^\/(?:api\/sessions(?:\/[a-zA-Z0-9_-][\w.-]*)*\/?|terminal\/[\w-]+(?:\/(?:token|vendor\/(?:xterm\.(?:js|css)|fit\.js))?)?)$/.test(path)) return { status: 404 };
  if (!target.alias) return { status: 503 };
  return { target, id, path, url: path + query };
}
function relay(req, route, stream, ws) {
  const headers = pick(req.headers, incoming);
  if (ws) Object.assign(headers, { connection:'Upgrade', upgrade:'websocket' });
  return http.request({ method:req.method, host:'hub', path:route.url, headers,
    createConnection: () => stream });
}
function install(app, server, config, spawn = spawnSsh) {
  const links = new Map();
  function open({ id, target }) {
    if (!links.has(id)) {
      const args = [...sshOptions(config, target.alias), target.command];
      links.set(id, createLink({ spawn: () => spawn(args) }));
    }
    return links.get(id).open();
  }
  app.use(async (req, res, next) => {
    const ok = authorized(req, config, false);
    if (req.path !== '/api/devices' && !/^\/devices(?:\/|$)/.test(req.path)) return next();
    if (!config) return res.sendStatus(404);
    if (!ok) return res.sendStatus(403);
    res.set('Cache-Control','private, no-store');
    if (req.path === '/api/devices') {
      if (req.method !== 'GET' || req.url !== '/api/devices') return res.sendStatus(403);
      return res.json({ devices:config.list });
    }
    const route = parse(req, config, false);
    if (route.status) return res.sendStatus(route.status);
    if (route.frontend) return next();
    const fail = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      res.status(503).json({ error:'设备连接中断，请检查设备状态。' });
    };
    let stream;
    try {
      stream = await open(route);
      if (res.destroyed) return stream.destroy();
      const remote = relay(req, route, stream, false);
      res.once('close', () => remote.destroy());
      req.on('error', () => remote.destroy());
      remote.on('error', fail);
      remote.on('response', reply => {
        reply.on('error', fail);
        const headers = pick(reply.headers, outgoing);
        // Existing Windows workers embed their original local mount in the iframe.
        // Rewrite only this generated terminal page, never file contents or API data.
        if (req.method === 'GET' && /^\/terminal\/[\w-]+\/?$/.test(route.path) &&
            /^text\/html/i.test(headers['content-type'] || '') && route.target.base) {
          const chunks = [];
          let length = 0;
          reply.on('data', chunk => {
            length += chunk.length;
            if (length > 4 * 1024 * 1024) return reply.destroy(new Error('Invalid terminal page'));
            chunks.push(chunk);
          });
          reply.once('end', () => {
            const payload = Buffer.from(Buffer.concat(chunks).toString('utf8')
              .replaceAll(route.target.base + '/terminal/', '/devices/' + route.id + '/terminal/'));
            delete headers.etag;
            headers['content-length'] = payload.length;
            res.writeHead(reply.statusCode, headers).end(payload);
          });
        } else {
          res.writeHead(reply.statusCode, headers);
          reply.pipe(res);
        }
      });
      req.pipe(remote);
    } catch { stream?.destroy(); fail(); }
  });
  server.on('upgrade', async (req, socket, head) => {
    if (socket.destroyed) return;
    const ok = authorized(req, config, true);
    if (!/^\/(?:devices(?:\/|$)|ws\/devices(?:\/|$))/.test(req.url)) return;
    const reject = code => {
      if (!socket.destroyed && !socket.writableEnded)
        socket.end('HTTP/1.1 ' + code + ' Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    };
    if (!ok || req.headers.upgrade?.toLowerCase() !== 'websocket') return reject(403);
    const route = parse(req, config, true);
    if (route.status) return reject(route.status);
    socket.on('error', () => socket.destroy());
    let stream;
    try {
      stream = await open(route);
      if (socket.destroyed) return stream.destroy();
      const remote = relay(req, route, stream, true);
      const cancel = () => remote.destroy();
      socket.once('close', cancel);
      remote.once('error', () => reject(503));
      remote.once('response', reply => { reply.resume(); reject(reply.statusCode); });
      remote.once('upgrade', (reply, peer, data) => {
        socket.off('close', cancel);
        if (socket.destroyed) return peer.destroy();
        const pairs = Object.entries(pick(reply.headers, outgoing)).map(([name, value]) => name + ': ' + value);
        socket.write(['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade', ...pairs, '', ''].join('\r\n'));
        socket.once('close', () => peer.destroy());
        peer.once('close', () => socket.destroy());
        peer.on('error', () => socket.destroy());
        if (data.length) socket.write(data);
        if (head.length) peer.write(head);
        socket.pipe(peer).pipe(socket);
      });
      remote.end();
    } catch { stream?.destroy(); reject(503); }
  });
  function close() { for (const link of links.values()) link.close(); links.clear(); }
  server.once('close', close);
  return { close };
}
module.exports = (app, server, host, file) => install(app, server, file ? loadConfig(host, file) : null);
module.exports.validate = validate;
module.exports.install = install;
