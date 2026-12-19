require('dotenv').config();
const express = require('express');
const path = require('path');
const http = require('http');
const { createProxyMiddleware } = require('http-proxy-middleware');
const SessionManager = require(process.platform === 'win32' ? './services/windows-session-manager' : './services/session-manager');
const sessionsRoute = require('./routes/sessions');
const setupWebSocket = require('./ws');
const { setupTerminalStreams } = require('./services/terminal-stream');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const TTYD_PORT_START = parseInt(process.env.TTYD_PORT_RANGE_START || '7681', 10);
const TTYD_PORT_END = parseInt(process.env.TTYD_PORT_RANGE_END || '7780', 10);

const app = express();
const server = http.createServer(app);
const access = require('./services/access-control')();
app.use(access.middleware);
server.on('upgrade', access.upgrade);

const deviceTerminals = require('./services/device-terminals')(app, server, HOST, process.env.HUB_DEVICES_FILE);
app.use(express.json());

const sessionManager = new SessionManager(TTYD_PORT_START, TTYD_PORT_END, process.env.HUB_STATE_FILE || path.join(process.env.TMUX_TMPDIR || path.join(__dirname, '..', 'data'), 'sessions.json'));

function resolveRunningSession(name) {
  if (!name) return null;
  try {
    const session = sessionManager.getSession(name);
    if (session.status !== 'running') return null;
    return session;
  } catch (err) {
    return null;
  }
}

function getSessionNameFromUrl(url) {
  if (!url) return null;
  const match = /^\/terminal\/([^/?#]+)(?:[/?#]|$)/.exec(url);
  return match ? match[1] : null;
}

const ttydProxy = createProxyMiddleware({
  target: 'http://127.0.0.1',
  changeOrigin: true,
  router: (req) => `http://127.0.0.1:${req.ttydSession.port}`,
  pathRewrite: (path, req) => (req.originalUrl || req.url).replace(new RegExp('^' + (process.env.HUB_BASE_PATH || '/__no_prefix__') + '(?=/)'), ''),
  on: {
    proxyReq(proxyReq, req) { if (sessionManager.workerToken) proxyReq.setHeader('x-hub-worker-token', sessionManager.workerToken(req.ttydSession.name)); },
    proxyReqWs(proxyReq, req) { if (sessionManager.workerToken) proxyReq.setHeader('x-hub-worker-token', sessionManager.workerToken(req.ttydSession.name)); },
    error(err, req, res) { if (res.writeHead && !res.headersSent) { res.writeHead(502); res.end('Terminal unavailable'); } }
  },
  onError: (err, req, res) => {
    console.error('Proxy error:', err);
    if (res && typeof res.status === 'function' && !res.headersSent) {
      res.status(502).json({ error: 'Proxy error' });
    }
  }
});

// Proxy /terminal/:name to corresponding ttyd instance
app.use('/terminal/:name', (req, res, next) => {
  const session = resolveRunningSession(req.params.name);
  if (!session) {
    return res.status(404).json({ error: 'Session not found or not running' });
  }
  req.ttydSession = session;
  next();
});
app.use('/terminal', (req, res, next) => {
  if (!req.ttydSession) {
    return res.status(404).json({ error: 'Session not found or not running' });
  }
  next();
});
app.use('/terminal', ttydProxy);

// API routes
app.use('/api/sessions', sessionsRoute(sessionManager));

// Serve frontend static files in production
const publicDir = process.env.HUB_PUBLIC_DIR || path.join(__dirname, 'public');
require('./services/frontend-static')(app, publicDir);

// WebSocket
setupWebSocket(server, sessionManager);
const terminalStreams = process.platform === 'win32' ? null : setupTerminalStreams(server, sessionManager);

server.on('upgrade', (req, socket, head) => {
  if (socket.destroyed) return;
  const sessionName = getSessionNameFromUrl(req.url);
  if (!sessionName) return;
  const session = resolveRunningSession(sessionName);
  if (!session) {
    socket.destroy();
    return;
  }
  req.ttydSession = session;
  ttydProxy.upgrade(req, socket, head);
});

sessionManager.restore().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Web TTYd Hub running at http://${HOST}:${PORT}`);
  });
}).catch(err => {
  console.error('Session restore failed:', err.message);
  sessionManager.cleanup();
  process.exit(1);
});

// Cleanup on exit
function cleanup() {
  deviceTerminals.close();
  terminalStreams?.close();
  console.log('\nCleaning up ttyd processes...');
  sessionManager.cleanup();
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
