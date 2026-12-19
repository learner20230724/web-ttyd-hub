// Read-only adapters for standalone Codex and the shared app-server daemon.
// A daemon owns many threads: never use its first/newest rollout as a pane's identity.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const rolloutPattern = /[/\\]sessions[/\\].*[/\\]rollout-[^/\\]+\.jsonl$/;

async function openedFiles(pid) {
  const links = await Promise.allSettled((await fs.readdir(`/proc/${pid}/fd`)).map(fd => fs.readlink(`/proc/${pid}/fd/${fd}`)));
  return [...new Set(links.filter(x => x.status === 'fulfilled').map(x => x.value))];
}
async function findCodex(pid, depth = 0) {
  if (depth > 8) return null;
  try {
    const comm = (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim();
    if (comm === 'codex') {
      const args = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
      if (args.includes('app-server') || args.includes('exec')) return null;
      return { pid, args, files: await openedFiles(pid) };
    }
    // Rust/Node can spawn a child from a worker thread, not the thread-group leader.
    const tasks = await fs.readdir(`/proc/${pid}/task`);
    const children = await Promise.allSettled(tasks.map(tid => fs.readFile(`/proc/${pid}/task/${tid}/children`, 'utf8')));
    const ids = new Set(children.flatMap(r => r.status === 'fulfilled' ? r.value.trim().split(/\s+/).filter(Boolean) : []));
    const clients = [];
    for (const child of ids) { const found = await findCodex(child, depth + 1); if (found) clients.push(found); }
    return clients.length === 1 ? clients[0] : null;
  } catch { /* Process exited or is not readable. */ }
  return null;
}

function daemonConnections(output) {
  const sockets = new Map(), peers = new Map();
  for (const line of output.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f[0] !== 'u_str' || f[1] !== 'ESTAB') continue;
    sockets.set(f[5], { address: f[4], peer: f[7], pids: [...line.matchAll(/pid=(\d+),/g)].map(m => m[1]) });
  }
  for (const socket of sockets.values()) {
    const peer = sockets.get(socket.peer);
    if (!peer?.address.includes('/codex-daemon-') && !privateSocket.test(peer?.address)) continue;
    for (const pid of socket.pids) if (peer.pids.length === 1) peers.set(pid, { pid: peer.pids[0], socket: peer.address });
  }
  return peers;
}
function daemonPeers(output) { return new Map([...daemonConnections(output)].map(([pid, peer]) => [pid, peer.pid])); }

const privateSocket = /^\/tmp\/ttyd-codex\.[a-zA-Z0-9]{10}\/app\.sock$/;
async function paneServer(client, peer, args) {
  const option = client.args.indexOf('--remote');
  const url = client.args[option + 1];
  if (option < 0 || !url?.startsWith('unix://') || !privateSocket.test(url.slice(7)) ||
      !args.includes('--listen') || args[args.indexOf('--listen') + 1] !== url) return false;
  // Codex can replace the requested socket with a link to its own private
  // directory. Verify both CLI endpoints against the connected kernel peer.
  const socket = url.slice(7);
  const dir = await fs.stat(path.dirname(socket));
  return dir.uid === process.getuid() && !(dir.mode & 0o077) &&
    await fs.realpath(socket) === peer.socket &&
    await fs.realpath('/proc/' + peer.pid + '/exe') === await fs.realpath('/proc/' + client.pid + '/exe');
}

async function metadata(filename) {
  const file = await fs.open(filename, 'r');
  try {
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const first = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0]);
    return first.type === 'session_meta' ? first.payload : null;
  } finally { await file.close(); }
}
function plainTitle(title) { return String(title || '').replace(/^(?:[\u2800-\u28ff✓✔●]+\s+)+/u, '').trim(); }
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function titlePart(value, limit) {
  const chars = [...graphemes.segment(value)].map(part => part.segment);
  return chars.length <= limit ? value : chars.slice(0, limit - 3).join('') + '...';
}
async function projectName(cwd) {
  // Codex's default project label is the repository root, even when the CLI
  // starts in a subdirectory. Worktrees use a .git file instead of a directory.
  let dir = cwd, configuredRoot;
  while (dir && path.isAbsolute(dir)) {
    if (await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) return path.basename(dir);
    if (!configuredRoot && await fs.stat(path.join(dir, '.codex', 'config.toml')).then(s => s.isFile(), () => false)) configuredRoot = dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.basename(configuredRoot || cwd);
}
// The TUI truncates thread-id at 32 graphemes (29 characters + "...").
// Accept only that exact ID shape, never arbitrary title suffixes.
function titleThreadPrefix(title) {
  const label = plainTitle(plainTitle(title).replace(/^\[ [!.] \] Action Required \| /, ''));
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-(?:[0-9a-f]{12}|[0-9a-f]{5}\.\.\.)$/i.test(label)
    ? label.replace(/\.\.\.$/, '').toLowerCase() : null;
}
function selectRollout(candidates, title, shared) {
  const roots = candidates.filter(c => c.meta?.id && !JSON.stringify(c.meta.source || '').includes('subagent'));
  const prefix = titleThreadPrefix(title);
  if (prefix) {
    const matches = roots.filter(c => c.meta.id.toLowerCase().startsWith(prefix));
    return matches.length === 1 ? matches[0] : null;
  }
  if (!shared && roots.length === 1) return roots[0];
  const label = plainTitle(title);
  // Codex 0.162 blinks between these two prefixes while requesting input.
  // Keep the literal title too: a real name can contain the same words, and
  // ambiguity across either interpretation must still leave the pane unbound.
  const labels = new Set([label, plainTitle(label.replace(/^\[ [!.] \] Action Required \| /, ''))]);
  // Match the full title, including project, and require uniqueness. In particular,
  // a saved Hub thread id is NOT proof after /new, /resume or a process restart.
  const matches = roots.filter(c => {
    if (!c.name) return false;
    const name = c.name.trim(), project = c.projectName ?? path.basename(c.meta.cwd || '');
    // Codex 0.162 renders at most 48/24 graphemes. Compare the exact rendered
    // title, and still reject collisions introduced by the truncation itself.
    return labels.has(`${name} | ${project}`) || labels.has(`${titlePart(name, 48)} | ${titlePart(project, 24)}`);
  });
  return matches.length === 1 ? matches[0] : null;
}
async function resolveRollout(files, title, shared = false) {
  const paths = files.filter(file => rolloutPattern.test(file));
  const candidates = (await Promise.allSettled(paths.map(async filename => ({ path: filename, meta: await metadata(filename) }))))
    .filter(r => r.status === 'fulfilled').map(r => r.value);
  if (titleThreadPrefix(title)) return selectRollout(candidates, title, shared)?.path || null;
  if (!shared && candidates.length === 1) return selectRollout(candidates, title, false)?.path || null;
  // Names are metadata, not message text. Read only rows for files verified open
  // in this daemon; never search unrelated conversations by cwd or modification time.
  try {
    const { DatabaseSync } = require('node:sqlite');
    for (const filename of files.filter(file => /[/\\]state_\d+\.sqlite$/.test(file))) {
      let db;
      try {
        db = new DatabaseSync(filename, { readOnly: true });
        const hasCwd = db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'cwd');
        const query = db.prepare(`SELECT name${hasCwd ? ', cwd' : ''} FROM threads WHERE id = ?`);
        for (const candidate of candidates) {
          const row = query.get(candidate.meta?.id);
          candidate.name = row?.name;
          candidate.cwd = row?.cwd || candidate.meta?.cwd || '';
        }
      } finally { db?.close(); }
    }
  } catch { /* Unavailable metadata leaves an ambiguous daemon unbound. */ }
  const projects = new Map();
  for (const candidate of candidates) if (candidate.name) {
    const cwd = candidate.cwd || candidate.meta?.cwd || '';
    if (!projects.has(cwd)) projects.set(cwd, projectName(cwd));
    candidate.projectName = await projects.get(cwd);
  }
  return selectRollout(candidates, title, shared)?.path || null;
}

// A resumed idle thread need not keep its rollout FD open. Resolve only among
// threads loaded in the daemon to which this pane's client is actually connected.
async function resolveLoadedRollout(title, rpc, allowPending = false) {
  if (typeof rpc.codexHome !== 'string' || !path.isAbsolute(rpc.codexHome)) return null;
  const ids = new Set(); let cursor;
  do {
    const page = await rpc.call('thread/loaded/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 3000);
    if (!Array.isArray(page.data)) return null;
    for (const id of page.data) ids.add(id);
    if (ids.size > 500 || page.nextCursor === cursor && cursor) return null;
    cursor = page.nextCursor;
  } while (cursor);
  const candidates = [], prefix = titleThreadPrefix(title);
  for (const id of ids) {
    // Keep every possible collision but never fetch unrelated thread metadata.
    if (prefix && (typeof id !== 'string' || !id.toLowerCase().startsWith(prefix))) continue;
    const { thread } = await rpc.call('thread/read', { threadId: id, includeTurns: false }, 3000);
    if (thread?.id !== id || thread.ephemeral || thread.parentThreadId || !thread.path || !thread.cwd) continue;
    candidates.push({ path: thread.path, name: thread.name,
      meta: { id, cwd: thread.cwd, source: thread.source }, projectName: prefix ? null : await projectName(thread.cwd) });
  }
  const selected = selectRollout(candidates, title, true);
  if (!selected || !rolloutPattern.test(selected.path)) return null;
  // The connected daemon reports its Codex home independently of sqlite_home.
  const [root, filename] = await Promise.all([
    fs.realpath(path.join(rpc.codexHome, 'sessions')).catch(() => null),
    fs.realpath(selected.path).catch(() => null),
  ]);
  // A fresh CLI reports its assigned path before creating the first file.
  // Only arm its ID on a verified private connection. No history or answer
  // can be served until the ordinary file, metadata and turn checks pass.
  if (allowPending && !filename && titleThreadPrefix(title) &&
      path.resolve(selected.path).startsWith(path.join(rpc.codexHome, 'sessions') + path.sep) &&
      selected.path.endsWith('-' + selected.meta.id + '.jsonl') &&
      await fs.lstat(selected.path).then(() => false, e => e.code === 'ENOENT')) {
    return { pendingThread: selected.meta.id };
  }
  if (!root || !filename || !filename.startsWith(root + path.sep)) return null;
  const meta = await metadata(filename);
  return meta?.id === selected.meta.id && meta.cwd === selected.meta.cwd &&
    !JSON.stringify(meta.source || '').includes('subagent') ? filename : null;
}

// macOS has neither /proc nor ss. Only the pane's own launcher can register
// its private socket. Recheck parentage before trusting a tmux option, including
// after Hub restarts. ps reads only the two registered PIDs, never arguments.
async function macPaneSocket(pane, { files = fs, uid = process.getuid(), exec = run } = {}) {
  if (!/^[A-Za-z0-9]{10}$/.test(pane.token) || !/^%\d+$/.test(pane.id) || !/^\d+$/.test(pane.pid)) return null;
  const dir = '/tmp/ttyd-codex.' + pane.token;
  const folder = await files.lstat(dir);
  if (!folder.isDirectory() || folder.uid !== uid || folder.mode & 0o077) return null;
  const record = (await files.readFile(dir + '/pane', 'utf8')).trim().match(/^(%\d+) (\d+) (\d+) (\d+)$/);
  if (!record || record[1] !== pane.id || record[2] !== pane.pid) return null;
  const [, , , launcher, server] = record;
  const { stdout } = await exec('/bin/ps', ['-p', launcher + ',' + server, '-o', 'pid=,ppid=,uid='], { timeout: 1000 });
  const rows = stdout.trim().split('\n').map(line => line.trim().split(/\s+/));
  const child = (pid, parent) => rows.some(([p, pp, u]) => p === pid && pp === parent && Number(u) === uid);
  if (!child(launcher, pane.pid) || !child(server, launcher)) return null;
  const socket = await files.realpath(dir + '/app.sock');
  const info = await files.stat(socket);
  return info.uid === uid && info.isSocket() ? socket : null;
}

class MacCodexObserver {
  constructor({ socket = macPaneSocket, rpc = () => new (require('./codex-rpc').CodexRpc)(),
                history = () => require('./codex-history').history() } = {}) {
    this.socket = socket; this.rpc = rpc; this.history = history;
  }
  begin() {}
  async observe(pid, title, pane) {
    const none = { detected: false, path: null };
    const prefix = titleThreadPrefix(title);
    if (!prefix) return none;
    if (!pane.token) {
      // Legacy standalone CLI. A shell's last pane title is not proof that
      // the CLI is still running. Require a live foreground Codex and unique ID.
      if (pane.command !== 'codex') return none;
      const history = this.history();
      const matches = (await history.load()).filter(row => row.id.startsWith(prefix));
      if (matches.length !== 1) return none;
      const row = await history.thread(matches[0].cwd, matches[0].id);
      return row.rolloutPath.endsWith('-' + row.id + '.jsonl') ? { detected: true, path: row.rolloutPath } : none;
    }
    const socket = await this.socket({ ...pane, pid });
    if (!socket) return none;
    const rpc = this.rpc();
    const deadline = setTimeout(() => rpc.close(), 3500);
    try {
      await rpc.connect(socket);
      const match = await resolveLoadedRollout(title, rpc, true);
      if (match?.pendingThread) return { detected: true, path: null, socket, pendingThread: match.pendingThread };
      return { detected: true, path: match, socket: match ? socket : null };
    } finally { clearTimeout(deadline); rpc.close(); }
  }
}

class LinuxCodexObserver {
  async begin() {
    this.peers = null; this.daemons = new Map(); this.loaded = new Map();
  }
  async observe(pid, title) {
    const client = await findCodex(pid);
    if (!client) return { detected: false, path: null };
    const direct = await resolveRollout(client.files, title);
    if (direct) return { detected: true, path: direct };
    if (!this.peers) {
      this.peers = run('ss', ['-xnpH'], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 })
        .then(({ stdout }) => daemonConnections(stdout)).catch(() => new Map());
    }
    const connection = (await this.peers).get(client.pid);
    const daemonPid = connection?.pid;
    if (!daemonPid) return { detected: true, path: null };
    if (!this.daemons.has(daemonPid)) this.daemons.set(daemonPid, (async () => {
      const args = (await fs.readFile(`/proc/${daemonPid}/cmdline`, 'utf8')).split('\0');
      if (!args.includes('app-server')) return null;
      const dedicated = !args.includes('--managed-daemon');
      if (dedicated && !await paneServer(client, connection, args)) return null;
      return { files: await openedFiles(daemonPid), dedicated, clientPid: client.pid };
    })().catch(() => null));
    const daemon = await this.daemons.get(daemonPid);
    if (!daemon || daemon.dedicated && daemon.clientPid !== client.pid) return { detected: true, path: null };
    const { files } = daemon;
    let rollout = await resolveRollout(files, title, true);
    if (!rollout && files.length) {
      // One read-only connection per resolution, always closed; never resume a
      // thread, submit input, or invoke a model just to populate the answer view.
      const key = `${connection.socket}:${title}`;
      if (!this.loaded.has(key)) this.loaded.set(key, (async () => {
        const rpc = new (require('./codex-rpc').CodexRpc)();
        const deadline = setTimeout(() => rpc.close(), 3500);
        try { await rpc.connect(connection.socket); return await resolveLoadedRollout(title, rpc, daemon.dedicated); }
        catch { return null; }
        finally { clearTimeout(deadline); rpc.close(); }
      })());
      rollout = await this.loaded.get(key);
    }
    if (rollout?.pendingThread) {
      return { detected: true, path: null, socket: connection.socket, pendingThread: rollout.pendingThread };
    }
    return { detected: true, path: rollout, socket: rollout ? connection.socket : null };
  }
}

// Only the live composer/footer is considered, never arbitrary transcript text.
function terminalStatus(text) {
  const lines = String(text || '').trimEnd().split('\n');
  const tail = lines.slice(-18).join('\n');
  if (/^\s*(?:Would you like to (?:run|make|allow)|Do you (?:want|approve)|Allow .+\?)\s*/im.test(tail) &&
      /^\s*[›❯>]\s*\d+[.)]\s/m.test(tail) && /(?:esc to cancel|enter to (?:confirm|select))/i.test(tail)) return 'waiting';
  if (/^\s*[•◦\u2800-\u28ff]\s*Reconnecting[^\n]*(?:\d+\/\d+|esc to interrupt)/im.test(tail)) return 'retrying';
  if (/^\s*[•◦\u2800-\u28ff]\s*[^\n]{0,160}\(\d[^\n]*esc to interrupt\)/im.test(tail)) return 'working';
  return null;
}
module.exports = { resolveLoadedRollout, titleThreadPrefix, LinuxCodexObserver, MacCodexObserver, macPaneSocket, daemonConnections, daemonPeers, selectRollout, resolveRollout, terminalStatus };
