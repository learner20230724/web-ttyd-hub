'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { run } = require('../scripts/hub-update/check.cjs');

// Use the tracked file names, never a local deployment or its data.
const names = execFileSync('git', ['ls-files', '-z', 'server', 'shared/file-limits.json'], {
  cwd: path.resolve(__dirname, '..'), windowsHide: true, encoding: 'utf8',
}).split('\0').filter(Boolean);
const versionPath = 'server/services/build-version.js';
const encode = value => Buffer.from(value).toString('base64');
const hash = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmp, 'hub-update-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(base)), tmp);
    assert.match(path.basename(base), /^hub-update-[\w-]+$/);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const dir = path.join(base, 'checker'), root = path.join(base, 'program');
  fs.mkdirSync(dir);
  fs.mkdirSync(root);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(dir, 'publisher.pem'), publicKey.export({ format: 'pem', type: 'spki' }));
  const requests = [], responses = new Map();
  let restarts = 0;
  const adapter = {
    root, channel: 'agent',
    isBusy: async () => false,
    restart: async () => { restarts++; },
    healthy: async () => true,
  };
  async function fetchFile(name) {
    requests.push(name);
    if (!responses.has(name)) throw new Error('Unexpected request: ' + name);
    return Buffer.from(responses.get(name));
  }
  function release(version, edit = () => {}) {
    const commit = hash(String(version)).slice(0, 40);
    const files = Object.fromEntries(names.map(name => [name, encode(name.endsWith('.json') ? '{}' :
      name.endsWith('.sh') ? '#!/bin/sh\nexit 0\n' : 'module.exports = {};\n')]));
    files[versionPath] = encode(`module.exports = '${commit.slice(0, 7)}';\n`);
    files['server/index.js'] = encode(`// test release ${version}\n`);
    edit(files);
    const archive = gzipSync(JSON.stringify(files));
    const sha256 = hash(archive);
    const manifest = Buffer.from(JSON.stringify({ schema: 1, channel: 'agent', version, commit, sha256, bytes: archive.length }));
    responses.set('agent.json', manifest);
    responses.set('agent.sig', sign(null, manifest, privateKey));
    responses.set(sha256 + '.gz', archive);
    return { files, archive };
  }
  function installed(files) {
    for (const [name, expected] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(root, name), 'base64'), expected, name);
    }
  }
  return {
    adapter, requests, responses, release, installed,
    check: options => run(adapter, { dir, fetchFile, ...options }),
    restarts: () => restarts,
    downloads: () => requests.filter(name => name.endsWith('.gz')).length,
  };
}

test('installation preserves local files and subsequent checks skip the archive and restart', async t => {
  const f = fixture(t);
  const local = path.join(f.adapter.root, 'data', 'sessions.json');
  fs.mkdirSync(path.dirname(local));
  fs.writeFileSync(local, 'fixture');
  const { files } = f.release(1);
  assert.equal((await f.check()).status, 'applied');
  f.installed(files);
  assert.equal((await f.check()).status, 'current');
  assert.equal(f.downloads(), 1);
  assert.equal(f.restarts(), 1);
  assert.equal(fs.readFileSync(local, 'utf8'), 'fixture');
});

test('a new inactive program directory can be prepared without restarting a running service', async t => {
  const f = fixture(t);
  const { files } = f.release(1);
  assert.equal((await f.check({ seed: true })).status, 'seeded');
  f.installed(files);
  assert.equal(f.restarts(), 0);
});

test('a busy host downloads once, keeps the old program, then updates on an idle check', async t => {
  const f = fixture(t);
  const first = f.release(1);
  await f.check();
  const second = f.release(2);
  f.adapter.isBusy = async () => true;
  assert.equal((await f.check()).status, 'deferred');
  f.installed(first.files);
  assert.equal(f.restarts(), 1);
  assert.equal(f.downloads(), 2);
  f.adapter.isBusy = async () => false;
  assert.equal((await f.check()).status, 'applied');
  f.installed(second.files);
  assert.equal(f.downloads(), 2);
  assert.equal(f.restarts(), 2);
});

test('a new task or failed second status check before installation never triggers a restart', async t => {
  const f = fixture(t);
  const first = f.release(1);
  await f.check();
  f.release(2);
  for (const failed of [false, true]) {
    let checks = 0;
    f.adapter.isBusy = async () => {
      if (++checks === 1) return false;
      if (failed) throw new Error('simulated status service unavailable');
      return true;
    };
    if (failed) await assert.rejects(f.check());
    else assert.equal((await f.check()).status, 'deferred');
    assert.equal(checks, 2);
    f.installed(first.files);
    assert.equal(f.restarts(), 1);
  }
  f.adapter.isBusy = async () => false;
  assert.equal((await f.check()).status, 'applied');
  assert.equal(f.restarts(), 2, 'A cancelled update needs no recovery restart');
});

for (const fault of ['restart', 'healthy']) {
  test('failure of ' + fault + ' restores all prior files and permits a retry', async t => {
    const f = fixture(t);
    const first = f.release(1);
    await f.check();
    const second = f.release(2);
    const original = f.adapter[fault];
    let failed = false;
    f.adapter[fault] = async () => {
      if (failed) return original();
      failed = true;
      if (fault === 'restart') throw new Error('simulated restart failure');
      return false;
    };
    await assert.rejects(f.check());
    assert.ok(failed);
    f.installed(first.files);
    assert.equal((await f.check()).status, 'applied');
    f.installed(second.files);
  });
}

test('a bad signature is rejected before downloading an archive', async t => {
  const f = fixture(t);
  f.release(1);
  f.responses.get('agent.sig')[0] ^= 1;
  await assert.rejects(f.check());
  assert.equal(f.downloads(), 0);
  assert.equal(f.restarts(), 0);
});

test('a failed recovery restarts the previous version on the next check, before applying a new one', async t => {
  const f = fixture(t);
  const first = f.release(1);
  await f.check();
  const next = f.release(2);
  f.adapter.restart = async () => { throw new Error('offline'); };
  await assert.rejects(f.check());
  f.installed(first.files);
  const seen = [];
  f.adapter.restart = async () => {
    seen.push(fs.readFileSync(path.join(f.adapter.root, versionPath), 'base64'));
  };
  assert.equal((await f.check()).status, 'applied');
  assert.deepEqual(seen, [first.files[versionPath], next.files[versionPath]]);
  f.installed(next.files);
});

test('the correct signing key does not make a release interchangeable between platforms', async t => {
  const f = fixture(t);
  f.release(1);
  f.adapter.channel = 'windows';
  f.responses.set('windows.json', f.responses.get('agent.json'));
  f.responses.set('windows.sig', f.responses.get('agent.sig'));
  await assert.rejects(f.check());
  assert.equal(f.downloads(), 0);
  assert.equal(f.restarts(), 0);
});

test('a damaged archive is refused before changing the installation', async t => {
  const f = fixture(t);
  const first = f.release(1);
  await f.check();
  const { archive } = f.release(2);
  archive[archive.length - 1] ^= 1;
  await assert.rejects(f.check());
  f.installed(first.files);
  assert.equal(f.restarts(), 1);
});

test('an older version and changed contents at the same version are rejected', async t => {
  const f = fixture(t);
  const first = f.release(3);
  await f.check();
  f.release(2);
  await assert.rejects(f.check());
  f.release(3, files => { files['server/index.js'] = encode('// replacement\n'); });
  await assert.rejects(f.check());
  f.installed(first.files);
  assert.equal(f.restarts(), 1);
});

test('even a signed package may only install program paths', async t => {
  const f = fixture(t);
  for (const name of ['../outside.js', 'data/sessions.json', 'server/services/../local.js']) {
    f.release(1, files => { files[name] = encode('fixture'); });
    await assert.rejects(f.check());
    assert.ok(!fs.existsSync(path.join(f.adapter.root, name)));
  }
  assert.equal(f.restarts(), 0);
});
