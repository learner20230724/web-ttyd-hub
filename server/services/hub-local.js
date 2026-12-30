// Launched by the enrolled account over SSH. No listener, shell or target
// address is exposed to the client. All credentials stay on this device.
const http = require('node:http');
const http2 = require('node:http2');
const { Duplex } = require('node:stream');
const { readFileSync } = require('node:fs');
const { createHmac } = require('node:crypto');

const [portText, authFile, base = ''] = process.argv.slice(2);
const port = Number(portText);
if (!Number.isInteger(port) || port < 1 || port > 65535 ||
    !/^(?:\/[a-zA-Z0-9_-]+)*$/.test(base)) process.exit(1);
const { cookieKey } = JSON.parse(readFileSync(authFile, 'utf8'));
if (typeof cookieKey !== 'string' || cookieKey.length < 16) process.exit(1);

const host = '127.0.0.1:' + port;
const requestHeaders = new Set([
  'accept', 'content-type', 'content-length', 'range', 'if-none-match', 'if-modified-since',
  'x-ttyd-generation', 'x-ttyd-thread', 'x-ttyd-delta', 'sec-websocket-key', 'sec-websocket-version',
  'sec-websocket-extensions', 'sec-websocket-protocol',
]);
const responseHeaders = new Set([
  'content-type', 'content-length', 'content-range', 'content-disposition', 'cache-control',
  'etag', 'last-modified', 'accept-ranges', 'x-content-type-options', 'x-ttyd-state',
  'sec-websocket-accept', 'sec-websocket-extensions', 'sec-websocket-protocol',
]);
const pick = (headers, allow) => Object.fromEntries(Object.entries(headers).filter(([key]) => allow.has(key)));

function allowed(req, ws) {
  const path = req.url.split('?')[0];
  if (ws) return req.method === 'GET' && req.headers.upgrade?.toLowerCase() === 'websocket' &&
    /^\/(?:ws(?:\/terminal\/[\w-]+)?|terminal\/[\w-]+\/ws)$/.test(path);
  if (/^\/api\/sessions(?:\/[a-zA-Z0-9_-][\w.-]*)*\/?$/.test(path))
    return ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE'].includes(req.method);
  return ['GET', 'HEAD'].includes(req.method) &&
    /^\/terminal\/[\w-]+(?:\/(?:token|vendor\/(?:xterm\.(?:js|css)|fit\.js))?)?$/.test(path);
}

// Scope the local content-delta cache to this short-lived local session.
// Changing the cookie on every poll would force retransmitting full history.
let expiration = 0, cookie;
function localCookie() {
  const now = Date.now();
  if (now + 5000 >= expiration) {
    expiration = now + 60000;
    const value = String(expiration);
    cookie = 'hub_windows_auth=' + value + '.' + createHmac('sha256', cookieKey).update(value).digest('hex');
  }
  return cookie;
}

function localRequest(req, ws) {
  const headers = {
    ...pick(req.headers, requestHeaders), host, origin: 'http://' + host,
    cookie: localCookie(),
  };
  if (ws) Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket' });
  return http.request({
    hostname: '127.0.0.1', port, path: base + req.url, method: req.method, headers,
    agent: false,
  });
}

// A signed connector may arrive before the session service can restart.
// Read only the authenticated service's own catalog. All previews, launches,
// and mutations still go through its normal validation and process manager.
let legacyService;
async function legacyDirectory(reply, res, query) {
  const data = await readJson(reply);
  if (Array.isArray(data.sections)) {
    legacyService = null;
    return sendJson(res, data);
  }
  if (!Array.isArray(data.projects)) throw Error('Missing project catalog');
  const sessions = await new Promise((resolve, reject) => {
    const req = localRequest({ url:'/api/sessions', method:'GET', headers:{} }, false);
    req.on('error', reject);
    req.setTimeout(12000, () => req.destroy(Error('Session list timed out')));
    req.on('response', r => {
      if (r.statusCode !== 200) { r.resume(); return reject(Error('Local Hub unavailable')); }
      readJson(r).then(data => resolve(data.sessions), reject);
    });
    req.end();
  });
  if (!Array.isArray(sessions)) throw Error('No session list');
  const { getCatalog, historyPage } = require('./codex-projects');
  const result = query ? await historyPage(query, sessions, data.projects) :
    { sections:(await getCatalog(sessions, data.projects)).sections };
  legacyService = true;
  sendJson(res, result);
}
async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    if ((size += chunk.length) > 16 * 1024 * 1024) throw Error('Oversize response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}
function sendJson(res, data) {
  res.writeHead(200, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' });
  res.end(JSON.stringify(data));
}

const hub = http.createServer((req, res) => {
  res.shouldKeepAlive = false;
  if (!allowed(req, false)) return res.writeHead(403).end();
  const [route, search] = req.url.split('?');
  const params = new URLSearchParams(search);
  const tree = req.method === 'GET' && route === '/api/sessions/projects' && params.get('view') === 'tree';
  const page = req.method === 'GET' && route === '/api/sessions/codex-history' && params.has('project') && legacyService !== false;
  const upstream = localRequest(page ? { method:'GET', url:'/api/sessions/projects', headers:{} } : req, false);
  res.once('close', () => upstream.destroy());
  req.on('error', () => upstream.destroy());
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  });
  upstream.once('response', reply => {
    reply.on('error', () => res.destroy());
    if (reply.statusCode === 200 && (page || tree && !reply.headers['x-ttyd-directory'])) {
      return legacyDirectory(reply, res, page ? Object.fromEntries(params) : null)
        .catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); });
    }
    if (tree && reply.statusCode === 200) legacyService = false;
    res.writeHead(reply.statusCode, pick(reply.headers, responseHeaders));
    reply.pipe(res);
  });
  req.pipe(upstream);
});

hub.on('upgrade', (req, stream, head) => {
  const reject = code => stream.end('HTTP/1.1 ' + code + ' Failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  if (!allowed(req, true)) return reject(403);
  const upstream = localRequest(req, true);
  const abort = () => upstream.destroy();
  stream.once('close', abort);
  upstream.once('error', () => reject(502));
  upstream.once('response', reply => {
    reply.resume();
    reject(reply.statusCode);
  });
  upstream.once('upgrade', (reply, socket, data) => {
    stream.off('close', abort);
    stream.once('close', () => socket.destroy());
    socket.once('close', () => stream.end());
    socket.on('error', () => stream.destroy());
    if (stream.destroyed) return socket.destroy();
    const headers = Object.entries(pick(reply.headers, responseHeaders)).map(([k, v]) => k + ': ' + v);
    stream.write(['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket',
      ...headers, '', ''].join('\r\n'));
    if (head.length) socket.write(head);
    if (data.length) stream.write(data);
    stream.pipe(socket).pipe(stream);
  });
  upstream.end();
});

// HTTP/2 is solely a framing layer inside the authenticated SSH session.
const mux = http2.createServer({ settings: { initialWindowSize: 1024 * 1024 } });
mux.on('stream', (stream, headers) => {
  stream.on('error', () => {}); // A cancelled stream must not close other clients.
  if (headers[':method'] !== 'CONNECT' || headers[':authority'] !== 'hub') {
    stream.respond({ ':status': 403 });
    return stream.end();
  }
  stream.respond({ ':status': 200 });
  // Encode status lines and headers before HTTP/2 batches them with binary
  // content. Older Node releases can corrupt mixed string and Buffer writes.
  const transport = Duplex.from({ readable: stream, writable: stream });
  transport.setNoDelay = transport.setKeepAlive = () => transport;
  transport.on('error', () => {}); // The browser can cancel an upgraded request.
  hub.emit('connection', transport);
});
const pipe = Duplex.from({ readable: process.stdin, writable: process.stdout });
pipe.on('error', () => process.exit(1));
pipe.once('end', () => process.exit(0));
mux.on('sessionError', () => process.exit(1));
mux.emit('connection', pipe);
