const { spawn, execFile, execFileSync } = require('child_process');
const net = require('net');
const { promisify, stripVTControlCharacters } = require('util');
const runFile = promisify(execFile);
const { randomUUID } = require('crypto');
const path = require('node:path');
const EventEmitter = require('events');
const PortManager = require('./port-manager');
const { CodexActivity } = require('./codex-activity');
const composerImages = require('./composer-images');
const { waitAfterPaste } = require('./paste-timing');

const SESSION_NAME_RE = /^[a-zA-Z0-9_-]+$/;

const KNOWN_SHELLS = [
  { id: 'bash', name: 'Bash', paths: ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash', '/opt/homebrew/bin/bash'] },
  { id: 'zsh', name: 'Zsh', paths: ['/bin/zsh', '/usr/bin/zsh', '/usr/local/bin/zsh', '/opt/homebrew/bin/zsh'] },
  { id: 'fish', name: 'Fish', paths: ['/usr/local/bin/fish', '/opt/homebrew/bin/fish', '/usr/bin/fish'] },
  { id: 'sh', name: 'Sh', paths: ['/bin/sh', '/usr/bin/sh'] },
];

const fs = require('fs');

function detectShells() {
  const available = [];
  for (const shell of KNOWN_SHELLS) {
    const found = shell.paths.find(p => fs.existsSync(p));
    if (found) {
      available.push({ id: shell.id, name: shell.name, path: found });
    }
  }
  return available;
}

const SPAWN_ENV = {
  ...process.env,
  PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH || ''}`
};

function waitForPort(port, host = '127.0.0.1', timeout = 5000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    function tryConnect() {
      if (Date.now() - start > timeout) {
        return reject(new Error(`ttyd did not start within ${timeout}ms`));
      }
      const sock = net.createConnection({ port, host }, () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', () => {
        setTimeout(tryConnect, 100);
      });
    }
    tryConnect();
  });
}

class SessionManager extends EventEmitter {
  constructor(portRangeStart, portRangeEnd, stateFile = null) {
    super();
    this.sessions = new Map();
    this.portManager = new PortManager(portRangeStart, portRangeEnd);
    this.shells = detectShells();
    this.nameCounter = 0;
    this.activity = new CodexActivity(this);
    this.inputQueues = new Map();
    this.paneStarts = new Map();
    this.state = stateFile ? new (require('./session-state'))(stateFile) : null;
    this.sync = new (require('./session-sync'))(this);
    this.restoring = false;
    this.closing = false;
    this.archiveSweep = setInterval(() => { if (!this.restoring && !this.closing) this.purgeExpired().catch(err => console.error('Archive cleanup failed:', err.message)); }, 1000);
    this.archiveSweep.unref();
    for (const event of ['session:created', 'session:renamed', 'session:stopped', 'session:deleted', 'session:exited', 'session:identity', 'session:archived', 'session:restored']) {
      this.on(event, () => {
        this.sync.prune();
        if (this.state && !this.restoring && !this.closing) this.state.save(this.list(), this.sync.durable());
      });
    }
  }

  async restore() {
    if (!this.state) return;
    const records = this.state.read();
    this.sync.restore(this.state.shared);
    this.restoring = true;
    try {
      for (const saved of records) {
        this.sessions.set(saved.name, { name: saved.name, displayName: saved.displayName,
          shell: saved.shell, ...(saved.cwd ? { cwd: saved.cwd } : {}), createdAt: saved.createdAt, archivedAt: saved.archivedAt || null, expiresAt: saved.expiresAt || null, codexThreadId: saved.codexThreadId || null,
          resumeThreadId: saved.resumeThreadId || null,
          status: 'stopped', port: null, pid: null, process: null });
      }
      await this.purgeExpired();
      for (const saved of records) if (saved.status === 'running' && this.sessions.has(saved.name)) await this.restart(saved.name);
      this.sync.prune();
      this.state.save(this.list(), this.sync.durable());
    } finally { this.restoring = false; }
  }

  generateName(shell) {
    const prefix = shell || 'session';
    this.nameCounter++;
    let name = `${prefix}-${this.nameCounter}`;
    while (this.sessions.has(name)) {
      this.nameCounter++;
      name = `${prefix}-${this.nameCounter}`;
    }
    return name;
  }

  getShells() {
    return [{ id: 'codex', name: 'Codex' }, ...this.shells];
  }

  resolveShell(shellId) {
    if (!shellId) return null;
    const shell = this.shells.find(s => s.id === shellId);
    if (!shell) throw new Error(`Shell "${shellId}" is not available`);
    return shell.path;
  }

  resolveCommand(shellId, resumeThreadId) {
    if (shellId !== 'codex') {
      const shell = this.resolveShell(shellId);
      return shell ? [shell] : [];
    }
    const codexCandidates = process.env.HUB_CODEX_EXE
      ? [process.env.HUB_CODEX_EXE]
      : (process.env.PATH || '').split(path.delimiter).map(dir => path.resolve(dir, 'codex'));
    const codex = codexCandidates.find(file => {
      try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
    });
    if (!codex) throw new Error('Hub 找不到可执行的 Codex，请检查 HUB_CODEX_EXE 或 PATH');
    const shell = this.shells.find(s => s.id === 'bash') || this.shells.find(s => s.id === 'sh');
    if (!shell) throw new Error('Codex 会话需要 Bash 或 sh');
    // Interactive startup loads the same rc files (including proxy exports) as a
    // normal terminal before Codex starts. Attaching never executes it again.
    // Pass paths as positional arguments, and leave a usable shell after Codex exits.
    // Keep Codex's own rendered lines in tmux and xterm scrollback. This only
    // applies at launch, never when attaching to an existing pane.
    const args = ['-c', 'tui.terminal_title=["thread-id"]', '--no-alt-screen', ...require('./codex-launch').codexArgs(resumeThreadId)];
    return [shell.path, '-ic', 'codex_bin="$1"; login_shell="$2"; launcher="$3"; shift 3; "$login_shell" "$launcher" "$codex_bin" "$@"; exec "$login_shell" -l',
      'hub-codex', codex, shell.path, path.join(__dirname, 'codex-terminal.sh'), ...args];
  }

  validateDisplayName(value, exceptName) {
    if (typeof value !== 'string') throw new Error('Session name must be text / 会话名称必须是文本');
    const displayName = value.trim().normalize('NFC');
    if (!displayName || Array.from(displayName).length > 80 || /[\p{Cc}\p{Cf}]/u.test(displayName)) {
      throw new Error('Use 1–80 characters without control characters / 请输入 1–80 个字符，不含控制字符');
    }
    for (const session of this.sessions.values()) {
      if (session.name !== exceptName && (session.displayName || session.name) === displayName) {
        throw new Error('Session name already exists / 会话名称已存在');
      }
    }
    return displayName;
  }

  rename(name, value) {
    const session = this.getSession(name);
    session.displayName = this.validateDisplayName(value, name);
    this.emit('session:renamed', this.serialize(session));
    return this.serialize(session);
  }

  async create(value, shell, cwd, resumeThreadId) {
    const options = await require('./codex-launch').launchOptions(shell, cwd, resumeThreadId);
    if (value == null || value === '') value = this.generateName(shell);
    const displayName = this.validateDisplayName(value);
    // Keep legacy ASCII IDs compatible; labels never enter shell commands or URLs.
    const name = SESSION_NAME_RE.test(displayName) && !this.sessions.has(displayName)
      ? displayName : `session-${randomUUID()}`;
    const command = this.resolveCommand(shell, options.resumeThreadId);
    const port = await this.portManager.allocate();

    const tmuxArgs = ['tmux', 'new', '-A', '-s', name, ...(options.cwd ? ['-c', options.cwd] : []), ...command];

    const proc = spawn('ttyd', [
      '-W', '-p', String(port),
      '-i', '127.0.0.1',
      '-b', `/terminal/${name}`,
      '-s', '9',
      '-t', 'theme={"background":"#000000"}',
      '-t', 'scrollback=10000',
      '-t', 'disableLeaveAlert=true',
      '-t', 'disableResizeOverlay=true',
      ...tmuxArgs
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: SPAWN_ENV
    });

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => { stderrBuf += chunk; });

    const session = {
      name,
      displayName,
      port,
      pid: proc.pid,
      shell: shell || null,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.resumeThreadId ? { resumeThreadId: options.resumeThreadId, codexThreadId: options.resumeThreadId } : {}),
      status: 'running',
      createdAt: new Date().toISOString(),
      process: proc
    };

    proc.on('exit', (code) => {
      if (!this.closing && session.process === proc && session.status === 'running') {
        session.status = 'stopped';
        session.pid = null;
        session.process = null;
        this.portManager.release(port);
        session.port = null;
        this.emit('session:exited', this.serialize(session));
      }
    });

    // Wait for ttyd to be ready
    try {
      await waitForPort(port);
      this.validateDisplayName(displayName);
    } catch (err) {
      proc.kill('SIGTERM');
      this.portManager.release(port);
      throw new Error(`ttyd failed to start: ${stderrBuf.trim() || err.message}`);
    }

    this.sessions.set(name, session);
    if (shell === 'codex') {
      try { await this.ensurePane(name); }
      catch (err) {
        session.status = 'stopped';
        proc.kill('SIGTERM');
        this.portManager.release(port);
        this.sessions.delete(name);
        throw err;
      }
    }
    this.emit('session:created', this.serialize(session));
    return this.serialize(session);
  }

  stop(name) {
    const session = this.getSession(name);
    if (session.status !== 'running') {
      throw new Error(`Session "${name}" is not running`);
    }
    session.process.kill('SIGTERM');
    session.status = 'stopped';
    session.pid = null;
    session.process = null;
    this.portManager.release(session.port);
    session.port = null;
    this.emit('session:stopped', this.serialize(session));
    return this.serialize(session);
  }

  archive(name) {
    const session = this.getSession(name);
    if (!session.archivedAt) {
      session.archivedAt = new Date().toISOString();
      session.expiresAt = new Date(Date.parse(session.archivedAt) + 30 * 60 * 1000).toISOString();
      this.emit('session:archived', this.serialize(session));
    }
    return this.serialize(session);
  }

  restoreArchived(name) {
    const session = this.getSession(name);
    if (!session.archivedAt) throw new Error('会话不在归档中');
    if (Date.parse(session.expiresAt) <= Date.now()) throw new Error('归档已到期');
    session.archivedAt = null;
    session.expiresAt = null;
    this.emit('session:restored', this.serialize(session));
    return this.serialize(session);
  }

  async purgeExpired(now = Date.now()) {
    for (const session of this.sessions.values()) {
      if (session.archivedAt && Date.parse(session.expiresAt) <= now) await this.remove(session.name);
    }
  }

  async remove(name) {
    const session = this.getSession(name);
    if (session.status === 'running') {
      session.process.kill('SIGTERM');
      this.portManager.release(session.port);
    }
    // Kill tmux session
    try {
      execFileSync('tmux', ['kill-session', '-t', `=${name}`], { stdio: 'ignore' });
    } catch (_) {
      // tmux session may not exist
    }
    this.sessions.delete(name);
    this.emit('session:deleted', { name });
    return { name };
  }

  async restart(name) {
    const session = this.getSession(name);
    if (session.status === 'running') {
      throw new Error(`Session "${name}" is already running`);
    }
    const command = this.resolveCommand(session.shell, session.codexThreadId || session.resumeThreadId);
    const port = await this.portManager.allocate();

    const tmuxArgs = ['tmux', 'new', '-A', '-s', name, ...(session.cwd ? ['-c', session.cwd] : []), ...command];

    const proc = spawn('ttyd', [
      '-W', '-p', String(port),
      '-i', '127.0.0.1',
      '-b', `/terminal/${name}`,
      '-s', '9',
      '-t', 'theme={"background":"#000000"}',
      '-t', 'scrollback=10000',
      '-t', 'disableLeaveAlert=true',
      '-t', 'disableResizeOverlay=true',
      ...tmuxArgs
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: SPAWN_ENV
    });

    let stderrBuf = '';
    proc.stderr.on('data', (chunk) => { stderrBuf += chunk; });

    session.port = port;
    session.pid = proc.pid;
    session.status = 'running';
    session.process = proc;

    proc.on('exit', (code) => {
      if (!this.closing && session.process === proc && session.status === 'running') {
        session.status = 'stopped';
        session.pid = null;
        session.process = null;
        this.portManager.release(port);
        session.port = null;
        this.emit('session:exited', this.serialize(session));
      }
    });

    // Wait for ttyd to be ready
    try {
      await waitForPort(port);
    } catch (err) {
      proc.kill('SIGTERM');
      session.status = 'stopped';
      session.pid = null;
      session.process = null;
      this.portManager.release(port);
      session.port = null;
      throw new Error(`ttyd failed to start: ${stderrBuf.trim() || err.message}`);
    }

    this.emit('session:created', this.serialize(session));
    return this.serialize(session);
  }

  async ensurePane(name) {
    const session = this.getSession(name);
    if (session.status !== 'running') throw new Error('会话已停止');
    if (this.paneStarts.has(name)) return this.paneStarts.get(name);
    const task = (async () => {
      try { await runFile('tmux', ['has-session', '-t', `=${name}`]); }
      catch {
        const args = ['new-session', '-d', '-s', name, '-x', '120', '-y', '40'];
        if (session.cwd) args.push('-c', session.cwd);
        args.push(...this.resolveCommand(session.shell, session.codexThreadId || session.resumeThreadId));
        await runFile('tmux', args);
      }
    })();
    this.paneStarts.set(name, task);
    try { await task; }
    finally { if (this.paneStarts.get(name) === task) this.paneStarts.delete(name); }
  }

  async mobile(name, full = false, range = {}) {
    const session = this.getSession(name);
    if (full && (session.shell === 'codex' || session.activity?.detected || session.codexThreadId)) {
      return require('./codex-transcript').sessionTranscript(this, session, range);
    }
    await this.ensurePane(name);
    // A resumed Codex daemon can initialize over several observations. Give
    // that bounded warm-up time to recover its saved answer without new input.
    if (!full && (session.shell === 'codex' || session.activity?.detected) && !this.activity.messages(name)?.length) {
      if (this.activity.ready) await this.activity.ready(name);
      else await this.activity.poll?.();
    }
    const hasSnapshot = typeof this.activity.contentSnapshot === 'function';
    const snapshot = hasSnapshot ? this.activity.contentSnapshot(name) : null;
    const activity = snapshot?.activity || this.getSession(name).activity;
    // Capture before reading history: a later completion must not acknowledge a
    // terminal snapshot taken before that turn finished.
    const completed = hasSnapshot ? snapshot?.completed || null : activity?.completed || null;
    const contentRevision = hasSnapshot ? snapshot?.contentRevision || null : activity?.contentRevision || null;
    const messages = hasSnapshot ? snapshot?.messages || null : this.activity.messages(name);
    const inputReceipts = hasSnapshot ? snapshot?.inputReceipts || [] : this.activity.inputReceipts(name);
    const threadId = session.codexThreadId || session.resumeThreadId || null;
    if (!full && (messages?.length || (activity?.available && (!hasSnapshot || snapshot)))) {
      const liveReply = this.activity.replies?.preview(name, snapshot);
      return { messages: messages || [], inputReceipts, completed, contentRevision, activity, threadId,
        ...(snapshot?.turn && activity?.busy && (!snapshot.lastAnswer || liveReply) ? { activeTurn: snapshot.turn } : {}),
        sourceState: 'ready', hasEarlier: snapshot?.hasEarlier || false, ...(liveReply ? { liveReply } : {}) };
    }
    if (!full && (session.shell === 'codex' || activity?.detected)) return { messages: [], inputReceipts: [], threadId, sourceState: 'unavailable' };
    // Keep output readable when structured dialogue is unavailable. A live
    // terminal snapshot can contain the final reply that an older cache lacks.
    return { ...await this.history(name), inputReceipts, completed, contentRevision, activity };
  }

  imageEditor(session, checkSession) {
    const target = `=${session.name}:`;
    const tm = async (...args) => {
      checkSession();
      return (await runFile('tmux', args, { timeout: 2000, maxBuffer: 4 * 1024 * 1024 })).stdout;
    };
    return {
      read: async () => {
        const raw = await tm('display-message', '-p', '-t', target,
          '#{cursor_x} #{cursor_y} #{cursor_flag} #{pane_in_mode} #{pane_current_command}', ';', 'capture-pane', '-p', '-t', target);
        const [meta, ...lines] = raw.trimEnd().split('\n');
        const [x, y, visible, inMode, command] = meta.split(' ');
        return { x: Number(x), y: Number(y), active: visible === '1' && inMode === '0' && /codex/i.test(command), lines };
      },
      click: (x, y) => {
        const point = `\x1b[<0;${x+1};${y+1}`;
        return tm('send-keys', '-t', target, '-l', point+'M'+point+'m');
      },
      fromHome: steps => tm('send-keys', '-t', target, 'Home', ...Array(steps).fill('Right')),
      right: () => tm('send-keys', '-t', target, 'Right'),
      backspace: (x, y) => tm('if-shell', '-F', '-t', target,
        `#{&&:#{==:#{cursor_x},${x}},#{==:#{cursor_y},${y}}}`, `send-keys -t ${target} BSpace`),
    };
  }

  input(name, { text, key, images = [], removeImage }) {
    const session = this.getSession(name);
    const threadId = session.codexThreadId || session.resumeThreadId;
    const checkSession = () => {
      if (this.sessions.get(name) !== session || threadId && threadId !== (session.codexThreadId || session.resumeThreadId)) throw new Error('会话已更换，请确认后重新发送');
    };
    if (key != null && !['Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'S-Left', 'Tab', 'C-c'].includes(key)) throw new Error('Unsupported key');
    if (text != null && (typeof text !== 'string' || Buffer.byteLength(text) > 64000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text))) throw new Error('输入文字无效或超过 64 KB');
    const previous = this.inputQueues.get(name) || Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      checkSession();
      await this.ensurePane(name);
      checkSession();
      if (removeImage) return this.removeComposerImage(session, removeImage, checkSession);
      // A fast first submission can precede the first background observation.
      // Discover the fresh CLI while the paste settles, with no extra input.
      if (key === 'Enter' && !threadId && session.shell === 'codex' && this.activity?.verifyBinding) {
        void this.activity.verifyBinding(name).catch(() => {});
      }
      for (const pasted of [...images, text].filter(Boolean)) {
        const buffer = `hub-${randomUUID()}`;
        // stdin + named tmux buffer avoids shell interpolation and preserves multiline paste.
        await new Promise((resolve, reject) => {
          const child = spawn('tmux', ['load-buffer', '-b', buffer, '-'], { stdio: ['pipe', 'ignore', 'pipe'] });
          child.on('error', reject); child.stdin.on('error', reject);
          child.on('close', code => code === 0 ? resolve() : reject(new Error('无法写入终端')));
          child.stdin.end(pasted);
        });
        try { checkSession(); await runFile('tmux', ['paste-buffer', '-d', '-p', '-b', buffer, '-t', `=${name}:`]); }
        finally { await runFile('tmux', ['delete-buffer', '-b', buffer]).catch(() => {}); }
        await waitAfterPaste(key || (images.length ? 'Enter' : null));
      }
      if (!key && !text && images.length === 1) {
        try { return await this.trackInsertedImage(session, images[0], checkSession); }
        catch { return { ok: true }; } // The paste already succeeded.
      }
      if (key) { checkSession(); await runFile('tmux', ['send-keys', '-t', `=${name}:`, key]); }
      return { ok: true };
    });
    this.inputQueues.set(name, task);
    task.finally(() => { if (this.inputQueues.get(name) === task) this.inputQueues.delete(name); }).catch(() => {});
    return task;
  }

  async trackInsertedImage(session, filename, checkSession) {
    const position = composerImages.insertedImage(await this.imageEditor(session, checkSession).read());
    if (!position) return { ok: true };
    this.composerSlots ||= new WeakMap();
    const slots = this.composerSlots.get(session) || new Map();
    for (const slot of slots.keys()) if (slot >= position.count) slots.delete(slot);
    const handle = randomUUID();
    slots.set(position.slot, { id: path.basename(filename), handle });
    this.composerSlots.set(session, slots);
    return { ok: true, imagePosition: { ...position, handle } };
  }

  async removeComposerImage(session, target, checkSession) {
    const receipt = JSON.stringify([target.id, target.insertedAt, session.codexThreadId || session.resumeThreadId]);
    this.removedImages ||= new WeakMap();
    const removed = this.removedImages.get(session) || new Set();
    if (removed.has(receipt)) return { ok: true };
    if (this.activity.messages(session.name)?.some(message => message.role === 'user' &&
        Date.parse(message.timestamp) >= Date.parse(target.insertedAt))) throw composerImages.conflict();
    const slots = this.composerSlots?.get(session);
    const tracked = slots?.get(target.slot);
    if (tracked && (tracked.id !== target.id || target.handle && target.handle !== tracked.handle)) throw composerImages.conflict();
    await composerImages.removeImage(this.imageEditor(session, checkSession), target);
    if (slots) this.composerSlots.set(session, new Map([...slots].filter(([n]) => n !== target.slot)
      .map(([n, value]) => [n > target.slot ? n-1 : n, value])));
    removed.add(receipt);
    if (removed.size > 64) removed.delete(removed.values().next().value);
    this.removedImages.set(session, removed);
    return { ok: true };
  }

  async history(name) {
    const session = this.getSession(name);
    try {
      const { stdout } = await runFile('tmux', [
        'capture-pane', '-p', '-e', '-J', '-S', '-20000', '-t', `=${session.name}:`
      ], { env: SPAWN_ENV, encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
      const size = await runFile('tmux', ['display-message', '-p', '-t', `=${session.name}:`, '#{history_size}'], { env: SPAWN_ENV, timeout: 1000 }).catch(() => null);
      return { name: session.name, text: stripVTControlCharacters(stdout), ansi: stdout, truncated: size ? Number(size.stdout.trim()) > 20000 : null, historyLimit: 20000, capturedAt: new Date().toISOString() };
    } catch (_) {
      throw new Error('History is unavailable: the tmux pane may have exited / 暂无历史输出，终端可能尚未连接或已退出');
    }
  }

  getSession(name) {
    const session = this.sessions.get(name);
    if (!session) {
      throw new Error(`Session "${name}" not found`);
    }
    return session;
  }

  list() {
    return Array.from(this.sessions.values()).map(s => this.serialize(s));
  }

  serialize(session) {
    const { process: _, ...rest } = session;
    return rest;
  }

  cleanup() {
    this.closing = true;
    clearInterval(this.archiveSweep);
    this.activity.close();
    for (const session of this.sessions.values()) {
      if (session.status === 'running' && session.process) {
        session.process.kill('SIGTERM');
      }
    }
  }
}

module.exports = SessionManager;
