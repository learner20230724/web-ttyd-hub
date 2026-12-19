'use strict';

// node scripts/hub-update/publish.cjs <ed25519-private.pem> <new-directory> <version>
// A package contains only committed program files and freshly compiled assets.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, createPrivateKey, sign } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '../..');
const frontend = fs.realpathSync(path.join(root, 'frontend'));
const git = (args, input) => execFileSync('git', args, {
  cwd: root, input, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
});
const serverFile = /^(?:server\/(?:index|ws|(?:services|routes)\/[a-z0-9-]+)\.js|server\/services\/codex-terminal\.sh|shared\/file-limits\.json)$/;
const frontendFile = /^frontend\/(?:index\.html|public\/(?:third-party\/xterm\.txt|vite\.svg)|src\/(?:[\w-]+\/)*[\w-]+\.(?:js|mjs|css|vue|svg|png))$/;
const webFile = /^(?:index\.html|third-party\/xterm\.txt|vite\.svg|assets\/[\w-]+-[\w-]{8,}\.(?:js|css|png|svg))$/;
const windowsHelper = 'scripts/windows-rollouts.py';

function snapshot(commit) {
  git(['diff', '--quiet', commit, '--', 'frontend', 'server', 'shared', windowsHelper]);
  const rows = git(['ls-tree', '-rz', commit, '--', 'server', 'shared/file-limits.json',
    windowsHelper, 'frontend/index.html', 'frontend/public', 'frontend/src']).toString().split('\0').filter(Boolean);
  const entries = rows.map(row => {
    const match = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/.exec(row);
    if (!match || !(serverFile.test(match[2]) || frontendFile.test(match[2]) || match[2] === windowsHelper)) {
      throw new Error('Unexpected file in the release tree');
    }
    return { id: match[1], name: match[2] };
  });
  // Fetch raw blobs in one Git process, independent of checkout line endings.
  const raw = git(['cat-file', '--batch'], entries.map(e => e.id + '\n').join(''));
  let pos = 0;
  const files = {};
  for (const { id, name } of entries) {
    const line = raw.indexOf(10, pos);
    const [object, type, size] = raw.toString('ascii', pos, line).split(' ');
    pos = line + 1;
    const end = pos + Number(size);
    if (object !== id || type !== 'blob' || !Number.isSafeInteger(end) || raw[end] !== 10) {
      throw new Error('Incomplete Git snapshot');
    }
    files[name] = raw.subarray(pos, end);
    pos = end + 1;
  }
  for (const name of ['server/index.js', 'server/ws.js', 'server/services/hub-local.js',
    'server/services/codex-terminal.sh', windowsHelper, 'shared/file-limits.json', 'frontend/index.html']) {
    if (!files[name]) throw new Error('Missing release file ' + name);
  }
  return files;
}

async function compile(source, base, revision) {
  const load = name => import(pathToFileURL(path.join(frontend, 'node_modules', name)).href);
  const { build } = await load('vite/dist/node/index.js');
  const { default: vue } = await load('@vitejs/plugin-vue/dist/index.mjs');
  const outDir = path.join(source, base === '/' ? 'cloud' : 'windows');
  await build({
    root: path.join(source, 'frontend'), base, configFile: false, envFile: false,
    plugins: [vue()], define: { __HUB_BUILD__: JSON.stringify(revision) }, logLevel: 'error',
    build: { outDir, emptyOutDir: false },
  });
  const result = {};
  for (const item of fs.readdirSync(outDir, { recursive: true }).sort()) {
    const name = item.split(path.sep).join('/');
    const file = path.join(outDir, item);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || !webFile.test(name)) throw new Error('Unexpected web asset ' + name);
    result['server/public/' + name] = fs.readFileSync(file).toString('base64');
  }
  const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
  const asset = html.match(/<script[^>]* src="([^"]+)"/)?.[1];
  if (!asset?.startsWith(base + 'assets/') || !result['server/public/' + asset.slice(base.length)]) {
    throw new Error('Web asset prefix mismatch');
  }
  return result;
}

async function packages(files, commit, short) {
  // Build inside a fresh tree so Vite resolves the existing frontend/node_modules
  // without copying untracked public files, local .env files or old build output.
  const source = fs.mkdtempSync(path.join(frontend, '.hub-publish-'));
  try {
    const common = {};
    for (const [name, bytes] of Object.entries(files)) {
      if (serverFile.test(name)) common[name] = bytes.toString('base64');
      if (frontendFile.test(name) || name === 'shared/file-limits.json') {
        const dest = path.join(source, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes, { flag: 'wx' });
      }
    }
    const version = name => Buffer.from(`module.exports = '${name}';\n`).toString('base64');
    const versionFile = 'server/services/build-version.js';
    common[versionFile] = version(short);
    const win = 'win-' + commit.slice(0, 12);
    const windows = { ...common, [windowsHelper]: files[windowsHelper].toString('base64'), [versionFile]: version(win) };
    delete windows['server/services/hub-local.js'];
    delete windows['server/services/codex-terminal.sh'];
    return {
      agent: common,
      cloud: { ...common, ...await compile(source, '/', short) },
      windows: { ...windows, ...await compile(source, '/home-terminal/', win) },
    };
  } finally {
    if (path.dirname(source) !== frontend || !path.basename(source).startsWith('.hub-publish-') ||
        fs.realpathSync(source) !== source) throw new Error('Unexpected staging directory');
    fs.rmSync(source, { recursive: true });
  }
}

async function main([keyFile, destination, number, ...extra]) {
  const version = Number(number);
  if (!keyFile || !destination || extra.length || !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(version)) {
    throw new Error('Usage: publish.cjs <ed25519-private.pem> <new-directory> <positive-version>');
  }
  if (fs.existsSync(destination)) throw new Error('Select a new output directory');
  const commit = git(['rev-parse', '--verify', 'HEAD^{commit}']).toString().trim();
  const short = git(['rev-parse', '--short', commit]).toString().trim();
  if (!/^[a-f0-9]{40}$/.test(commit) || !commit.startsWith(short)) throw new Error('Invalid Git revision');
  const payloads = await packages(snapshot(commit), commit, short);
  const key = createPrivateKey(fs.readFileSync(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 release key');
  fs.mkdirSync(destination);
  const write = (name, data) => fs.writeFileSync(path.join(destination, name), data, { flag: 'wx' });
  for (const [channel, files] of Object.entries(payloads)) {
    const archive = gzipSync(JSON.stringify(files), { level: 9 });
    const sha256 = createHash('sha256').update(archive).digest('hex');
    const bytes = archive.length;
    const manifest = Buffer.from(JSON.stringify({ schema: 1, channel, version, commit, sha256, bytes }));
    write(sha256 + '.gz', archive);
    write(channel + '.sig', sign(null, manifest, key));
    write(channel + '.json', manifest);
    console.log(channel, commit, version, Object.keys(files).length, bytes, sha256);
  }
}

main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
