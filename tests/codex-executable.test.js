const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { CodexUsage } = require('../server/services/codex-usage');

// No credentials or model calls. Run both launcher branches against an in-memory app-server.
function fixture(platform, exe, files = []) {
  const env = { PATH: '', HUB_CODEX_EXE: exe };
  const io = {
    constants: fs.constants,
    existsSync: name => name === '/bin/bash',
    accessSync: name => { if (!files.includes(name)) throw new Error('not found'); },
    statSync: () => ({ isFile: () => true }),
  };
  const calls = [];
  function spawn(file, args, options) {
    const call = { file, args, options, requests: [] };
    calls.push(call);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => { child.exitCode = 0; child.stdout.end(); };
    child.stdin.on('data', buffer => {
      const q = JSON.parse(String(buffer));
      call.requests.push(q.method);
      if (q.id === undefined) return;
      const result = q.method === 'initialize' ? {} :
        { rateLimits: { primary: { usedPercent: 28, windowDurationMins: 10080 } } };
      child.stdout.write(JSON.stringify({ id: q.id, result }) + '\n');
    });
    return child;
  }
  function load(name) {
    const filename = path.join(__dirname, '../server/services/', name + '.js');
    const module = { exports: {} };
    const mocks = {
      'node:child_process': { spawn }, 'node:fs': io,
      'node:path': platform === 'win32' ? path.win32 : path.posix,
      './codex-history': { THREAD_ID: /^$/ },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      process: { platform, env }, module, setTimeout, clearTimeout,
      require(id) { return mocks[id] || (id === './codex-launch' ? load('codex-launch') : require(id)); },
    }, { filename });
    return module.exports;
  }
  const { CodexRpc } = load('codex-rpc');
  return { calls, usage: new CodexUsage({ createRpc: () => new CodexRpc() }) };
}

test('Windows quota RPC starts the configured native executable, preserving spaces and Unicode', async () => {
  const exe = "C:\\示例 01\\client's app\\codex.exe";
  const { calls, usage } = fixture('win32', exe);
  assert.equal((await usage.read()).windows[0].remainingPercent, 72);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.file, exe);
  assert.deepEqual([...call.args], ['app-server', '--stdio']);
  assert.deepEqual(call.requests, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(call.options.windowsHide, true);
  assert.ok(!call.options.shell);
});

test('Mac quota RPC finds the app outside launchd PATH and never substitutes another installed account binary', async () => {
  const standalone = '/Applications/Codex.app/Contents/Resources/codex';
  const { calls, usage } = fixture('darwin', undefined, [standalone]);
  assert.equal((await usage.read()).windows[0].remainingPercent, 72);
  assert.deepEqual(calls[0].args.slice(-3).join(' '), standalone + ' app-server --stdio');
  const bad = fixture('darwin', '/missing/configured', [standalone]);
  assert.equal((await bad.usage.read()).available, false);
  assert.equal(bad.calls.length, 0);
});
