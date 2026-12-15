const { WebSocketServer } = require('ws');

function setupWebSocket(server, sessionManager) {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    if (socket.destroyed) return;
    const url = req.url || '';
    const pathname = url.split('?')[0];
    if (pathname !== '/ws') return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
  const heartbeat = setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 25000);
  heartbeat.unref();
  server.on('close', () => clearInterval(heartbeat));

  wss.on('connection', ws => {
    ws.on('message', raw => {
      if (raw.length > 512) return;
      try {
        const value = JSON.parse(raw);
        if (value.event === 'ping') ws.send(JSON.stringify({ event: 'pong', data: value.data }));
        if (value.event === 'answer:watch') {
          const d = value.data, s = sessionManager.sessions?.get(d?.name);
          ws.reader = s && !s.archivedAt && s.status === 'running' && s.createdAt === d.generation &&
            s.codexThreadId && s.codexThreadId === d.threadId ? d : null;
        }
      } catch {}
    });
    if (sessionManager.list) ws.send(JSON.stringify({ event: 'session:snapshot', data: {
      stateEpoch: sessionManager.activity?.epoch, sessions: sessionManager.list(), shared: sessionManager.sync?.snapshot(),
    } }));
  });

  // Body deltas are scoped to a single open reader. A slow or reconnecting
  // reader recovers from /mobile; never queue a large transcript on the socket.
  function sendAnswer(data) {
    let frame;
    for (const ws of wss.clients) {
      const r = ws.reader;
      if (ws.readyState !== 1 || !r || r.name !== data.name || r.generation !== data.generation ||
          r.threadId !== data.threadId || ws.bufferedAmount > 128 * 1024) continue;
      frame ||= JSON.stringify({ event: 'answer:delta', data });
      ws.send(frame);
    }
  }
  sessionManager.on('answer:delta', sendAnswer);
  server.on('close', () => sessionManager.off('answer:delta', sendAnswer));

  function broadcast(event, data) {
    const message = JSON.stringify({ event, data });
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(message);
      }
    }
  }

  const events = [
    'session:created',
    'session:archived',
    'session:restored',
    'session:activity',
    'session:identity',
    'session:sync',
    'session:renamed',
    'session:stopped',
    'session:deleted',
    'session:exited'
  ];

  for (const event of events) {
    sessionManager.on(event, (data) => broadcast(event, data));
  }

  return wss;
}

module.exports = setupWebSocket;
