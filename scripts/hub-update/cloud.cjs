'use strict';

const { execFileSync } = require('node:child_process');
const { get } = require('node:http');
const { isAbsolute, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { getSessions } = require('./sessions.cjs');

const unit = 'web-ttyd-hub.service';
const port = 3000;
const run = (file, args) => execFileSync(file, args, {
  encoding: 'utf8', timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'],
}).trim();
const property = name => run('/usr/bin/systemctl', ['show', unit, '-p', name, '--value']);
const working = property('WorkingDirectory');
if (!isAbsolute(working) || working === '/') throw new Error('Missing Hub working directory');
const root = join(working, 'data/auto-program');
let baseline;

function panes(sessions) {
  const running = new Set(sessions.filter(s => s.status === 'running').map(s => s.name));
  if (!running.size) return new Set();
  const raw = run('/usr/bin/tmux', ['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}']);
  const rows = raw.split('\n').filter(row => running.has(row.split('\t')[0]));
  if (new Set(rows.map(row => row.split('\t')[0])).size !== running.size) {
    throw new Error('Running sessions do not match the tmux server');
  }
  return new Set(rows);
}

async function noPendingRequests(session) {
  // Older completed threads may lack the structured question protocol.
  // A transport failure or any pending question must defer the switch.
  const response = await new Promise((resolve, reject) => {
    const req = get({
      hostname: '127.0.0.1', port, path: '/api/sessions/' + encodeURIComponent(session.name) + '/questions',
      signal: AbortSignal.timeout(12000),
    }, resolve);
    req.on('error', reject);
  });
  if (response.statusCode !== 200) { response.resume(); return false; }
  response.setEncoding('utf8');
  let raw = '';
  for await (const chunk of response) {
    raw += chunk;
    if (raw.length > 1024 * 1024) return false;
  }
  const q = JSON.parse(raw);
  return !q.message && Array.isArray(q.requests) && !q.requests.length &&
    (q.supported === true || (q.supported === false && session.activity.phase === 'completed'));
}

function idle(session) {
  if (session.status === 'stopped') return true;
  const a = session.activity;
  return session.status === 'running' && session.shell === 'codex' &&
    a?.available === true && a.detected === true && a.busy === false &&
    (a.phase === 'completed' || a.phase === 'idle') &&
    Number.isFinite(session.verifiedAt) && Math.abs(Date.now() - session.verifiedAt) < 15000;
}

async function isBusy() {
  if (property('KillMode') !== 'process') throw new Error('The Hub must preserve tmux processes');
  const sessions = await getSessions({ port });
  if (!sessions.every(idle)) return true;
  const checks = await Promise.all(sessions.filter(s => s.status === 'running').map(noPendingRequests));
  if (!checks.every(Boolean)) return true;
  const current = await getSessions({ port });
  if (!current.every(idle) || sessions.length !== current.length || !sameSessions(sessions, current)) return true;
  baseline = { sessions: current, panes: panes(current) };
  return false;
}

function sameSessions(old, current) {
  return old.every(a => current.some(b => a.name === b.name && a.createdAt === b.createdAt && a.status === b.status));
}

async function healthy() {
  try {
    if (property('ActiveState') !== 'active') return false;
    const sessions = await getSessions({ port });
    if (!Array.isArray(sessions)) return false;
    if (!baseline) return true;
    const current = panes(sessions);
    return sameSessions(baseline.sessions, sessions) && [...baseline.panes].every(row => current.has(row));
  } catch { return false; }
}

async function restart() {
  if (property('KillMode') !== 'process') throw new Error('The Hub must preserve tmux processes');
  run('/usr/bin/systemctl', ['restart', unit]);
  const deadline = Date.now() + 45000;
  do {
    if (await healthy()) return;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('Hub session or tmux process continuity check failed');
}

module.exports = { root, channel: 'cloud', isBusy, restart, healthy };
