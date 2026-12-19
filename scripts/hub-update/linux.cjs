'use strict';

const { execFileSync } = require('node:child_process');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { getSessions } = require('./sessions.cjs');

const root = join(homedir(), '.local/share/ttyd-hub/app');
const local = { port: 17861, authFile: join(homedir(), '.config/ttyd-hub/auth.json'), base: '' };
const unit = 'ttyd-hub.service';
function systemctl(...args) {
  return execFileSync('/usr/bin/systemctl', ['--user', ...args], {
    encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function isBusy() {
  const sessions = await getSessions(local);
  // Keep even an idle interactive shell intact. Unknown states must also wait.
  return sessions.some(s => s.status !== 'stopped');
}

async function healthy() {
  try {
    return systemctl('is-active', unit) === 'active' && Array.isArray(await getSessions(local));
  } catch {
    return false;
  }
}

async function restart() {
  if (systemctl('show', unit, '--property=KillMode', '--value') !== 'process') {
    throw new Error('The Hub unit must preserve its terminal processes');
  }
  systemctl('restart', unit);
  const deadline = Date.now() + 20000;
  do {
    if (await healthy()) return;
    await delay(400);
  } while (Date.now() < deadline);
  throw new Error('The local Hub did not become ready after restart');
}

module.exports = { root, channel: 'agent', isBusy, restart, healthy };
