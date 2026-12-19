'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { randomUUID, createHash, createPublicKey, verify } = require('node:crypto');
const { gunzipSync } = require('node:zlib');

const hash = data => createHash('sha256').update(data).digest('hex');
function ensure(ok, reason) { if (!ok) throw Error(reason); }
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
function read(file) {
  const s = stat(file);
  if (!s) return null;
  ensure(s.isFile(), 'Expected regular file');
  return fs.readFileSync(file);
}
function write(file, data, mode = 0o600) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, data, { mode, flag:'wx', flush:true });
    fs.renameSync(tmp, file);
  } finally { if (stat(tmp)) fs.unlinkSync(tmp); }
}
function allowed(channel, name) {
  if (channel !== 'windows' && name === 'server/services/codex-terminal.sh') return true;
  if (channel === 'windows') {
    if (name === 'scripts/windows-rollouts.py') return true;
    if (name === 'server/services/hub-local.js') return false;
  }
  return /^(?:server\/(?:index|ws|(?:services|routes)\/[a-z0-9-]+)\.js|shared\/file-limits\.json)$/.test(name) ||
    (channel !== 'agent' && /^server\/public\/(?:index\.html|third-party\/xterm\.txt|vite\.svg|assets\/[\w-]+-[\w-]{8,}\.(?:js|css|png|svg))$/.test(name));
}
function target(root, channel, name) {
  ensure(allowed(channel, name), 'Disallowed file');
  let dir = root;
  for (const part of name.split('/').slice(0, -1)) {
    dir = path.join(dir, part);
    if (!stat(dir)) fs.mkdirSync(dir, { mode:0o700 });
    ensure(stat(dir).isDirectory(), 'Unexpected directory link');
  }
  const dest = path.join(root, name);
  const s = stat(dest);
  ensure(!s || s.isFile(), 'Unexpected file link');
  return dest;
}
function download(dir) {
  const url = new URL(JSON.parse(read(path.join(dir, 'source.json'))).url);
  ensure(url.protocol === 'https:' && !url.username && !url.password && url.pathname.endsWith('/'), 'Invalid release origin');
  return (name, limit) => new Promise((resolve, reject) => {
    const req = https.get(new URL(name, url), { signal:AbortSignal.timeout(25000), headers:{'Cache-Control':'no-cache'} }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('error', reject);
      if (res.statusCode !== 200) return res.destroy(Error('Release server returned ' + res.statusCode));
      res.on('data', chunk => {
        if ((bytes += chunk.length) > limit) return res.destroy(Error('Download limit exceeded'));
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
  });
}
async function manifest(dir, channel, fetchFile) {
  const raw = await fetchFile(channel + '.json', 4096);
  const key = createPublicKey(read(path.join(dir, 'publisher.pem')));
  const signature = await fetchFile(channel + '.sig', 64);
  ensure(key.asymmetricKeyType === 'ed25519' && signature.length === 64 &&
    verify(null, raw, key, signature), 'Invalid release signature');
  const m = JSON.parse(raw);
  ensure(m.schema === 1 && m.channel === channel && Number.isSafeInteger(m.version) && m.version > 0 &&
    /^[a-f0-9]{40}$/.test(m.commit) && /^[a-f0-9]{64}$/.test(m.sha256) &&
    Number.isSafeInteger(m.bytes) && m.bytes > 0 && m.bytes < 8 * 1024 * 1024, 'Invalid release metadata');
  return m;
}
function unpack(bytes, channel) {
  const files = JSON.parse(gunzipSync(bytes, { maxOutputLength:32 * 1024 * 1024 }));
  const names = Object.keys(files);
  ensure(names.length <= 300 && names.every(n => allowed(channel, n) && typeof files[n] === 'string' &&
    Buffer.from(files[n], 'base64').toString('base64') === files[n]), 'Invalid program package');
  const required = ['server/index.js','server/ws.js','server/routes/sessions.js','shared/file-limits.json',
    'server/services/access-control.js','server/services/build-version.js','server/services/session-manager.js'];
  if (channel !== 'agent') required.push('server/public/index.html');
  if (channel === 'windows') required.push('scripts/windows-rollouts.py','server/services/windows-worker.js');
  else required.push('server/services/hub-local.js','server/services/codex-terminal.sh');
  ensure(required.every(n => files[n]), 'Incomplete Hub package');
  if (channel !== 'agent') {
    const html = Buffer.from(files['server/public/index.html'], 'base64').toString();
    const base = channel === 'windows' ? '/home-terminal/' : '/';
    const script = html.match(/<script[^>]* src="([^"]+)"/)?.[1];
    ensure(script?.startsWith(base + 'assets/') && files['server/public/' + script.slice(base.length)], 'Invalid web entry');
  }
  return files;
}

// Save the previous bytes for changed files only. The HTML entry switches last.
function diff(adapter, files) {
  const previous = {};
  const names = Object.keys(files).sort((a,b) => Number(a.endsWith('index.html')) - Number(b.endsWith('index.html')));
  for (const name of names) {
    const dest = target(adapter.root, adapter.channel, name);
    const old = read(dest)?.toString('base64') ?? null;
    if (old !== files[name]) previous[name] = old;
  }
  return previous;
}
function install(adapter, files, names) {
  for (const name of names) {
    const dest = target(adapter.root, adapter.channel, name);
    if (files[name] === null) {
      if (stat(dest)) fs.unlinkSync(dest);
    } else {
      write(dest, Buffer.from(files[name], 'base64'), name.endsWith('.sh') ? 0o700 : 0o600);
    }
  }
}
async function restart(adapter) {
  await adapter.restart();
  ensure(await adapter.healthy(), 'Updated service failed its health check');
}

async function run(adapter, { dir, fetchFile = download(dir), seed = false }) {
  const { root, channel } = adapter;
  ensure(['agent','cloud','windows'].includes(channel) && path.isAbsolute(root) &&
    stat(root)?.isDirectory() && stat(dir)?.isDirectory(), 'Unexpected program location');
  const current = path.join(dir,'current.json'), pending = path.join(dir,'pending.gz');
  const journal = path.join(dir,'transaction.json'), last = path.join(dir,'last.json');
  const state = JSON.parse(read(current) || 'null');
  const report = (status, m) => {
    const result = { status, channel, version:m.version, commit:m.commit, checkedAt:new Date().toISOString() };
    write(last, JSON.stringify(result));
    return result;
  };
  async function restore(old) {
    install(adapter, old, Object.keys(old));
    await restart(adapter);
    fs.unlinkSync(journal);
  }
  if (seed) ensure(!state && !fs.readdirSync(root).length, 'Seed requires an empty destination');
  if (stat(journal)) {
    const tx = JSON.parse(read(journal));
    ensure(tx.channel === channel && tx.root === root, 'Interrupted update for another installation');
    if (tx.sha256 === state?.sha256) fs.unlinkSync(journal);
    else {
      if (await adapter.healthy() && await adapter.isBusy()) return report('deferred', tx);
      await restore(tx.previous);
    }
  }
  const m = await manifest(dir, channel, fetchFile);
  if (state) {
    ensure(state.channel === channel && (m.version > state.version ||
      (m.version === state.version && m.sha256 === state.sha256 && m.commit === state.commit)), 'Release rollback rejected');
    if (m.version === state.version) return report('current',m);
  }
  let bytes = read(pending);
  const valid = value => value?.length === m.bytes && hash(value) === m.sha256;
  if (!valid(bytes)) {
    bytes = await fetchFile(m.sha256 + '.gz', m.bytes);
    ensure(valid(bytes), 'Damaged release');
    write(pending, bytes);
  }
  const files = unpack(bytes, channel);
  if (seed) {
    install(adapter, files, Object.keys(files));
    return report('seeded', m);
  }
  const old = diff(adapter, files);
  const names = Object.keys(old);
  if (names.length) {
    if (await adapter.isBusy()) return report('deferred',m);
    const backup = JSON.stringify({ ...m, root, previous:old });
    // Unknown or newly busy state must never trigger a rollback restart.
    if (await adapter.isBusy()) return report('deferred',m);
    write(journal, backup);
    try {
      install(adapter, files, names);
      ensure(!Object.keys(diff(adapter, files)).length, 'Release verification failed');
      await restart(adapter);
      write(current, JSON.stringify(m));
    } catch (err) {
      if (stat(journal)) await restore(old);
      throw err;
    }
    fs.renameSync(journal, path.join(dir,'previous.json'));
  } else {
    ensure(await adapter.healthy(), 'Local service unavailable');
    write(current, JSON.stringify(m));
  }
  fs.unlinkSync(pending);
  return report('applied',m);
}

async function main([name, option, ...rest]) {
  ensure(['linux','mac','windows','cloud'].includes(name) && (!option || option === '--seed') && !rest.length, 'Bad arguments');
  const lock = path.join(__dirname,'running.lock');
  if (stat(lock)) {
    const pid = Number(read(lock));
    ensure(Number.isSafeInteger(pid) && pid > 0, 'Invalid lock');
    try { process.kill(pid, 0); return; }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
    fs.unlinkSync(lock);
  }
  fs.writeFileSync(lock, String(process.pid), { flag:'wx', mode:0o600 });
  try {
    const result = await run(require('./' + name + '.cjs'), { dir:__dirname, seed:option === '--seed' });
    console.log(JSON.stringify(result));
  } catch (e) {
    write(path.join(__dirname,'last.json'), JSON.stringify({ status:'failed', checkedAt:new Date().toISOString() }));
    throw e;
  } finally { fs.unlinkSync(lock); }
}
module.exports = { run };
if (require.main === module) main(process.argv.slice(2)).catch(e => {
  console.error('Hub update failed:', e.code || e.message.split('\n')[0].slice(0,120));
  process.exitCode = 1;
});
