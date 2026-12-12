const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { WebSocketServer } = require('ws');

const outputPrefix = Buffer.from('%output ');
const LIMIT = 16 * 1024 * 1024;
const snapshotFields = ['screen', 'normal', 'history', 'alternate', 'pending'];

// This is only an optional transfer optimization. Missing/evicted baselines and
// server restarts always fall back to the authoritative complete snapshot.
class SnapshotCache {
  constructor(limit = 32 * 1024 * 1024) { this.limit = limit; this.bytes = 0; this.entries = new Map(); }
  response(scope, snapshot, digest) {
    const { digest: _previousDigest, ...body } = snapshot;
    snapshot.digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const key = `${scope}:${snapshot.digest}`, baseKey = `${scope}:${digest}`;
    const baseEntry = this.entries.get(baseKey), baseline = baseEntry?.snapshot;
    if (baseEntry) { this.entries.delete(baseKey); this.entries.set(baseKey, baseEntry); }
    const bytes = Buffer.byteLength(JSON.stringify(snapshot));
    const current = this.entries.get(key);
    if (current) { this.entries.delete(key); this.entries.set(key, current); }
    if (!this.entries.has(key) && bytes <= this.limit) {
      this.entries.set(key, { snapshot: { ...snapshot, meta: { ...snapshot.meta } }, bytes }); this.bytes += bytes;
      for (const [oldKey, item] of this.entries) {
        if (this.bytes <= this.limit) break;
        this.entries.delete(oldKey); this.bytes -= item.bytes;
      }
    }
    if (!baseline) return snapshot;
    const delta = { type: 'snapshot-delta', base: digest, digest: snapshot.digest, meta: snapshot.meta, changes: {} };
    for (const field of ['generation', 'completed', 'contentRevision']) if (Object.hasOwn(snapshot, field)) delta[field] = snapshot[field];
    for (const field of snapshotFields) {
      const old = baseline[field], next = snapshot[field];
      if (old === next) continue;
      let start = 0, suffix = 0;
      while (start < old.length && start < next.length && old[start] === next[start]) start++;
      while (suffix < old.length - start && suffix < next.length - start && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
      delta.changes[field] = [start, old.length - start - suffix, next.slice(start, next.length - suffix)];
    }
    return Buffer.byteLength(JSON.stringify(delta)) < bytes * 0.85 ? delta : snapshot;
  }
}
const fields = ['pane_id', 'pane_width', 'pane_height', 'history_size', 'cursor_x', 'cursor_y',
  'alternate_on', 'alternate_saved_x', 'alternate_saved_y', 'cursor_flag', 'insert_flag',
  'keypad_cursor_flag', 'keypad_flag', 'origin_flag', 'wrap_flag', 'mouse_all_flag',
  'mouse_button_flag', 'mouse_standard_flag', 'mouse_sgr_flag', 'mouse_utf8_flag',
  'scroll_region_upper', 'scroll_region_lower', 'pane_tabs'];

// Control-mode output and capture-pane -C use octal escapes. Decode bytes before
// UTF-8, including when a multibyte character crosses stdout/message boundaries.
function unescape(data) {
  const first = data.indexOf(92);
  if (first === -1) return data;
  const out = Buffer.allocUnsafe(data.length);
  data.copy(out, 0, 0, first);
  let n = first;
  for (let i = first; i < data.length; i++) {
    if (data[i] === 92) {
      const a = data[i + 1] - 48, b = data[i + 2] - 48, c = data[i + 3] - 48;
      if (a >= 0 && a < 8 && b >= 0 && b < 8 && c >= 0 && c < 8) {
        out[n++] = (a << 6) | (b << 3) | c;
        i += 3;
        continue;
      }
      if (data[i + 1] === 92) i++;
    }
    out[n++] = data[i];
  }
  return out.subarray(0, n);
}

function quoteBytes(data) {
  return '"' + Array.from(data, byte => '\\' + byte.toString(8).padStart(3, '0')).join('') + '"';
}

class TerminalStream {
  constructor(ws, name, manager, cache) {
    this.ws = ws;
    this.name = name;
    this.manager = manager;
    this.cache = cache;
    this.generation = manager.getSession(name).createdAt || '';
    this.cacheScope = JSON.stringify([name, this.generation]);
    this.pending = [];
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.snapshotting = true;
    this.ready = false;
    this.inputQueue = Promise.resolve();
    this.inputBytes = 0;
    this.pasteBuffer = `hub-web-${randomUUID()}`;
    this.size = { cols: 80, rows: 24 };
    this.initialized = false;
    this.startTimer = setTimeout(() => this.close(1008, 'Terminal initialization timed out'), 10000);
    ws.on('message', (data, binary) => this.message(data, binary));
    ws.on('close', () => this.close());
    ws.on('error', () => this.close());
  }

  send(data) {
    if (this.closed || this.ws.readyState !== 1) return;
    if (this.ws.bufferedAmount > LIMIT) return this.close(1013, 'Terminal client is too slow');
    this.ws.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  async start() {
    await this.manager.ensurePane(this.name);
    if (this.closed) return;
    const session = this.manager.getSession(this.name);
    if ((session.createdAt || '') !== this.generation) throw new Error('Session was replaced');
    // A control client observes the inner PTY. It does not put the browser in
    // tmux's alternate screen and never enters the shared pane's copy mode.
    const env = { ...process.env, TERM: 'xterm-256color', PATH: `/usr/local/bin:/opt/homebrew/bin:${process.env.PATH || ''}` };
    delete env.TMUX;
    this.proc = spawn('tmux', ['-C', 'attach-session', '-t', `=${this.name}`], {
      stdio: ['pipe', 'pipe', 'ignore'], env,
    });
    this.proc.on('error', () => this.close(1011, 'Unable to attach terminal'));
    this.proc.on('exit', () => this.close(1011, 'Terminal detached'));
    this.proc.stdin.on('error', () => this.close(1011, 'Terminal input closed'));
    this.proc.stdout.on('data', chunk => this.read(chunk));
    // A PTY has one grid shared by every attached viewer. Let tmux notify the
    // application of the narrowest client so it redraws at a readable width.
    const target = `=${this.name}:`;
    const commands = [`refresh-client -C ${this.size.cols},${this.size.rows}`,
      `set-option -w -t ${target} window-size smallest`];
    // Current Codex versions ignore fullscreen wheel reports while tmux mouse is off.
    this.codex = session.shell === 'codex' || session.activity?.detected;
    if (this.codex) commands.push(`set-option -t ${target} mouse on`);
    await this.command(commands);
    await this.snapshot();
  }

  command(commands) {
    if (this.closed) return Promise.reject(new Error('Terminal closed'));
    return new Promise((resolve, reject) => {
      const job = { remaining: commands.length, results: [], resolve, reject };
      job.timer = setTimeout(() => this.close(1011, 'Terminal command timed out'), 10000);
      this.pending.push(job);
      this.proc.stdin.write(commands.join(' ; ') + '\n');
    });
  }

  read(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (this.buffer.length > LIMIT) return this.close(1013, 'Terminal output is too large');
    let end;
    while (!this.closed && (end = this.buffer.indexOf(10)) !== -1) {
      const line = this.buffer.subarray(0, end);
      this.buffer = this.buffer.subarray(end + 1);
      this.line(line);
    }
  }

  line(line) {
    // PTY output is binary. Inspect the prefix without decoding a whole
    // terminal repaint into a JS string only to decode its escapes again.
    if (!this.block && line.subarray(0, 8).equals(outputPrefix)) {
      const space = line.indexOf(32, 8);
      if (!this.snapshotting && space > 8 && line.toString('ascii', 8, space) === this.pane) {
        this.send(unescape(line.subarray(space + 1)));
      }
      return;
    }
    const text = line.toString('utf8');
    if (this.block) {
      if (text === `%end ${this.block.id}` || text === `%error ${this.block.id}`) {
        const block = this.block;
        this.block = null;
        // The attach-session reply (flags=0) is not one of our commands.
        if (!block.command) return;
        const job = this.pending[0];
        if (!job) return this.close(1011, 'Unexpected terminal reply');
        if (text.startsWith('%error ')) job.error = true;
        job.results.push(Buffer.concat(block.lines));
        if (--job.remaining === 0) {
          this.pending.shift(); clearTimeout(job.timer);
          if (job.error) job.reject(new Error('tmux command failed'));
          else job.resolve(job.results);
        }
      } else {
        this.block.bytes += line.length + 1;
        if (this.block.bytes > LIMIT) return this.close(1013, 'Terminal history is too large');
        this.block.lines.push(line, Buffer.from('\n'));
      }
      return;
    }
    const begin = /^%begin (\d+ \d+ (\d+))$/.exec(text);
    if (begin) {
      this.block = { id: begin[1], command: Boolean(Number(begin[2]) & 1), lines: [], bytes: 0 };
    } else if (/^%(layout-change|window-pane-changed|session-window-changed) /.test(text)) {
      if (this.ready) this.scheduleSnapshot();
    } else if (text.startsWith('%exit')) this.close(1000, 'Terminal exited');
  }

  scheduleSnapshot() {
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this.snapshot().catch(() => this.close(1011, 'Unable to restore terminal')), 40);
  }

  async snapshot() {
    if (this.closed) return;
    // Bind the read receipt to the completion known before capture. A task
    // finishing while tmux is capturing must never stamp its newer token onto
    // output that may predate the final reply.
    const activity = this.manager.getSession(this.name).activity;
    const completed = activity?.completed || null, contentRevision = activity?.contentRevision || null;
    // The commands run together in tmux's event loop. Output before the last
    // reply is covered by this snapshot; subsequent output belongs to the live
    // stream. Deliver/reset at the final reply, not a later event-loop tick.
    this.snapshotting = true;
    const target = `=${this.name}:`;
    const capture = `capture-pane -p -e -C -J -t ${target}`;
    const job = this.command([
      `display-message -p -t ${target} '${fields.map(f => `#{${f}}`).join('|')}'`,
      `${capture} -S -20000`, `${capture} -a -q`,
      `${capture} -S -20000 -E -1`, `${capture} -S 0`,
      `capture-pane -p -C -P -t ${target}`,
    ]);
    // The parser must execute the barrier synchronously: stdout can contain the
    // last reply AND new output in one chunk (Promises alone would drop it).
    const pending = this.pending.at(-1);
    const resolve = pending.resolve;
    pending.resolve = replies => {
      const values = replies[0].toString().trimEnd().split('|');
      const meta = Object.fromEntries(fields.map((f, i) => [f, f === 'pane_id' || f === 'pane_tabs' ? values[i] : Number(values[i])]));
      if (!/^%\d+$/.test(meta.pane_id) || !meta.pane_width || !meta.pane_height) {
        pending.reject(new Error('Invalid terminal snapshot')); return;
      }
      this.pane = meta.pane_id;
      const decode = b => unescape(b.subarray(0, Math.max(0, b.length - 1))).toString('utf8');
      const snapshot = { type: 'snapshot', generation: this.generation, completed, contentRevision, meta, screen: decode(replies[1]),
        normal: meta.alternate_on ? decode(replies[2]) : '',
        history: meta.alternate_on && meta.history_size ? decode(replies[3]) : '',
        alternate: meta.alternate_on ? decode(replies[4]) : '',
        pending: unescape(replies[5].subarray(0, Math.max(0, replies[5].length - 1))).toString('base64') };
      const response = this.cache.response(this.cacheScope, snapshot, this.cacheEnabled ? this.cacheDigest : null);
      this.send(response);
      this.cacheDigest = snapshot.digest;
      this.snapshotting = false;
      this.ready = true;
      clearTimeout(this.startTimer);
      resolve(replies);
    };
    await job;
  }

  message(data, binary) {
    if (binary || data.length > 1024 * 1024) return this.close(1009, 'Invalid terminal input');
    let msg;
    try { msg = JSON.parse(data); } catch { return this.close(1008, 'Invalid terminal message'); }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.close(1008, 'Invalid terminal message');
    if (msg.type === 'resize') {
      if (!Number.isInteger(msg.cols) || !Number.isInteger(msg.rows) || msg.cols < 2 || msg.cols > 500 || msg.rows < 2 || msg.rows > 300) return this.close(1008, 'Invalid terminal size');
      this.size = { cols: msg.cols, rows: msg.rows };
      if (!this.initialized) {
        if (msg.generation !== undefined && msg.generation !== this.generation) return this.close(1008, 'Session was replaced');
        this.cacheEnabled = msg.cache === 'splice-v1';
        this.cacheDigest = this.cacheEnabled && /^[a-f0-9]{64}$/.test(msg.digest || '') ? msg.digest : null;
        this.initialized = true;
        this.start().catch(() => this.close(1011, 'Unable to open terminal'));
      } else if (this.proc) {
        clearTimeout(this.resizeTimer);
        this.resizeTimer = setTimeout(() => {
          this.command([`refresh-client -C ${this.size.cols},${this.size.rows}`])
            .then(() => this.scheduleSnapshot()).catch(() => this.close(1011, 'Unable to resize terminal'));
        }, 60);
      }
      return;
    }
    if (msg.type === 'checkpoint' && this.ready && this.cacheEnabled) {
      this.scheduleSnapshot(); return;
    }
    if (!this.ready || !['input', 'paste', 'binary'].includes(msg.type) || typeof msg.data !== 'string') return this.close(1008, 'Terminal is not ready');
    const bytes = Buffer.from(msg.data, msg.type === 'binary' ? 'latin1' : 'utf8');
    if (!bytes.length) return;
    this.inputBytes += bytes.length;
    if (this.inputBytes > 1024 * 1024) return this.close(1009, 'Too much pending input');
    this.inputQueue = this.inputQueue.then(async () => {
      const commands = [];
      // Mark a single IME commit as a complete text block. Otherwise Codex's
      // paste detector can absorb the next Enter as another line of the draft.
      const textBlock = this.codex && msg.type === 'input' && msg.data.length > 1 &&
        !/[\x00-\x1f\x7f]/.test(msg.data);
      if (msg.type === 'paste' || textBlock) {
        for (let i = 0; i < bytes.length; i += 2048) {
          commands.push(`set-buffer ${i ? '-a ' : ''}-b ${this.pasteBuffer} -- ${quoteBytes(bytes.subarray(i, i + 2048))}`);
        }
        // tmux knows the application's bracketed-paste mode even on reconnect.
        commands.push(`paste-buffer -p -d -b ${this.pasteBuffer} -t ${this.pane}`);
      } else {
        for (let i = 0; i < bytes.length; i += 2048) {
          commands.push(`send-keys -t ${this.pane} -H ${Array.from(bytes.subarray(i, i + 2048), byte => byte.toString(16).padStart(2, '0')).join(' ')}`);
        }
      }
      await this.command(commands);
    }).catch(() => this.close(1011, 'Unable to send terminal input'))
      .finally(() => { this.inputBytes -= bytes.length; });
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.startTimer); clearTimeout(this.snapshotTimer); clearTimeout(this.resizeTimer);
    for (const job of this.pending) { clearTimeout(job.timer); job.reject(new Error('Terminal closed')); }
    this.pending = [];
    if (this.proc) {
      // Detach this observer only. Never kill the session or the pane's process.
      this.proc.stdin.end(`delete-buffer -b ${this.pasteBuffer}\n`);
      const timer = setTimeout(() => this.proc.kill('SIGTERM'), 1000);
      timer.unref(); this.proc.once('exit', () => clearTimeout(timer));
    }
    if (this.ws.readyState < 2) this.ws.close(code, reason);
  }
}

function setupTerminalStreams(server, manager) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const streams = new Set();
  const cache = new SnapshotCache();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.alive === false) ws.terminate();
      else { ws.alive = false; ws.ping(); }
    }
  }, 30000);
  heartbeat.unref();
  server.on('upgrade', (req, socket, head) => {
    if (socket.destroyed) return;
    const match = /^\/ws\/terminal\/([a-zA-Z0-9_-]+)$/.exec((req.url || '').split('?')[0]);
    if (!match) return;
    let valid = false;
    try {
      valid = manager.getSession(match[1]).status === 'running';
      // Caddy preserves Host; accepting no Origin also supports CLI clients.
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) valid = false;
    } catch {}
    if (!valid) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      ws.alive = true;
      ws.on('pong', () => { ws.alive = true; });
      const stream = new TerminalStream(ws, match[1], manager, cache);
      streams.add(stream);
      ws.on('close', () => streams.delete(stream));
    });
  });
  for (const event of ['session:stopped', 'session:deleted', 'session:exited']) {
    manager.on(event, session => {
      for (const stream of streams) if (stream.name === session.name) stream.close(1000, 'Session stopped');
    });
  }
  return { close() { clearInterval(heartbeat); for (const stream of streams) stream.close(1001, 'Server restarting'); wss.close(); } };
}

module.exports = { setupTerminalStreams, unescape, quoteBytes, SnapshotCache, TerminalStream };
