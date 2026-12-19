'use strict';

const { execFile } = require('node:child_process');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { getSessions } = require('./sessions.cjs');

const root = join(homedir(), '.local', 'share', 'ttyd-hub');
const sessions = () => getSessions({ port: 17861, authFile: join(root, 'data', 'auth.json'), base: '' });

async function isBusy() {
  // launchd can clean up the whole process group. Protect idle terminals too.
  return (await sessions()).some(session => session.status !== 'stopped');
}

async function healthy() {
  try { return Array.isArray(await sessions()); }
  catch { return false; }
}

async function restart() {
  const target = `gui/${process.getuid()}/cn.guihualab.ttyd-hub`;
  await promisify(execFile)('/bin/launchctl', ['kickstart', '-k', '-p', target], { timeout: 30000 });
  const deadline = Date.now() + 35000;
  do {
    if (await healthy()) return;
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error('Hub did not become ready after launchd restart');
}

module.exports = { root, channel: 'agent', isBusy, restart, healthy };
