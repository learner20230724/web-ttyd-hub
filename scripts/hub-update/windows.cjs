'use strict';

const { execFileSync } = require('node:child_process');
const { lstatSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { getSessions } = require('./sessions.cjs');

// Install beside the private state in data/windows/hub-update. The live
// program directory belongs to the supervisor, not to the newest file on disk.
const install = resolve(__dirname, '../../..');
const deploy = join(install, 'deploy');
const data = join(install, 'data', 'windows');
const local = { port: 7681, authFile: join(data, 'auth.json'), base: '/home-terminal' };
function liveProgram() {
  const script = readFileSync(join(deploy, 'run-windows.ps1'), 'utf8');
  const targets = [...script.matchAll(/^\$arguments\s*=\s*'data\/windows\/program\/(win-[0-9a-f]{12})\/server\/index\.js'\s*$/gm)];
  if (targets.length !== 1) throw new Error('Unrecognized Windows Hub supervisor');
  const program = join(data, 'program', targets[0][1]);
  for (const dir of [install, join(install, 'data'), data, join(data, 'program'), program]) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Unexpected Hub directory');
  }
  return program;
}
const root = liveProgram();

async function isBusy() {
  return (await getSessions(local)).some(s => s.status !== 'stopped');
}

async function healthy() {
  try { return liveProgram() === root && Array.isArray(await getSessions(local)); }
  catch { return false; }
}

async function restart() {
  if (liveProgram() !== root) throw new Error('Windows Hub target changed');
  // Reuse the installed supervisor's restart procedure. It targets its own
  // server child only and leaves all detached terminal workers intact.
  const ps = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-File', join(deploy, 'manage-windows.ps1'), '-Action', 'restart-hub'], {
    cwd: install, windowsHide: true, timeout: 30000, stdio: 'ignore',
  });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await healthy()) return;
    await delay(500);
  }
  throw new Error('Windows Hub did not become ready after supervisor restart');
}

module.exports = { root, channel: 'windows', isBusy, restart, healthy };
