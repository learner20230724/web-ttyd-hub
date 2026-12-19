// Observe only a rollout bound to this pane, including shared-daemon Codex.
// Never guess completion from silence; no hooks/config changes or transcript copies.
const { displayPrompt } = require('./session-files');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { createHash } = require('node:crypto');
const { CodexReplies, replyKey, internalText } = require('./codex-replies');
const { LinuxCodexObserver, MacCodexObserver, resolveRollout, terminalStatus } = require('./codex-observer');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const isMac = process.platform === 'darwin';
const paneFormat = isMac
  ? '#{pane_pid}\t#{pane_id}\t#{@ttyd_codex_dir}\t#{pane_current_command}\t#{pane_title}'
  : '#{pane_pid}\t#{pane_id}\t#{pane_title}';
function parsePane(row) {
  const [pid, id, ...parts] = row.split('\t');
  const token = isMac ? parts.shift() : '', command = isMac ? parts.shift() : '';
  return { pid, id, token, command, title: parts.join('\t') };
}

function setPhase(state, phase, timestamp) {
  state.phase = phase;
  state.busy = ['working', 'thinking', 'responding', 'executing', 'waiting', 'retrying'].includes(phase);
  if (timestamp) state.updatedAt = timestamp;
}
function message(state, value) {
  state.messages ||= [];
  state.sequence ||= 0;
  state.messages.push({ ...value, id: `${value.timestamp || ''}:${state.sequence++}` });
  if (state.messages.length > 300) state.messages.shift();
}

function dialogueText(text, role) {
  if (typeof text !== 'string' || internalText(text)) return '';
  // The CLI persists asynchronous question replies in a transport envelope.
  // Its question IDs and JSON are not part of what the user wrote.
  const envelope = role === 'user' && /^<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>$/.exec(text.trim());
  if (envelope) try {
    const replies = JSON.parse(envelope[1]);
    if (Array.isArray(replies) && replies.length && replies.every(reply => typeof reply?.answer === 'string')) {
      return replies.map(reply => reply.answer).join('\n\n');
    }
  } catch { /* Preserve ordinary or malformed user text instead of losing it. */ }
  return text;
}

// Some CLI versions write a synthetic final_answer immediately before the
// compaction record. Match the actual replacement text, never its subject.
function isCompaction(event, text) {
  return event.type === 'compacted' && typeof event.payload?.message === 'string' &&
    Boolean(text?.trim()) && event.payload.message.trimEnd().endsWith(text.trim());
}

const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23',
  hour: '2-digit', minute: '2-digit', second: '2-digit' });
function completionLabel(event, startedAt) {
  const p = event.payload, at = Date.parse(event.timestamp);
  if (!Number.isFinite(at) || p.error || ['failed', 'interrupted', 'cancelled'].includes(p.status)) return '';
  const start = Number.isFinite(p.started_at) ? p.started_at * 1000 : Date.parse(startedAt);
  const elapsed = Number.isFinite(p.duration_ms) ? p.duration_ms : at - start;
  const time = beijing.format(at) + ' 完成';
  if (!(elapsed >= 0)) return time;
  const seconds = Math.floor(elapsed / 1000);
  const parts = [seconds >= 3600 && Math.floor(seconds / 3600) + ' 小时',
    seconds >= 60 && Math.floor(seconds / 60) % 60 + ' 分', seconds % 60 + ' 秒'];
  return time + ' · 用时 ' + parts.filter(Boolean).join(' ');
}

function applyEvent(state, event) {
  const p = event.payload || {};
  const at = event.timestamp;
  if ([event.channel, p.channel, p.phase].some(v => v === 'analysis' || v === 'summary')) return;
  if (event.type === 'compacted') {
    const last = state.messages?.at(-1);
    if (last?.role === 'assistant' && last.phase === 'final_answer' && !last.completion &&
        isCompaction(event, last.text)) {
      state.messages.pop();
      state.sequence--;
    }
    return;
  }
  const matchesTurn = !p.turn_id || !state.turn || p.turn_id === state.turn;
  if (event.type === 'event_msg') {
    if (p.type === 'task_started' && !(state.busy && state.turn === p.turn_id)) {
      state.turn = p.turn_id; state.error = null; state.completed = null; state.lastAnswer = null;
      state.startedAt = at; state.pendingTools = new Map(); state.inputRequests = new Set();
      setPhase(state, 'working', at);
    }
    if (matchesTurn && ['task_complete', 'task_completed', 'turn_aborted', 'turn_failed'].includes(p.type)) {
      const failed = Boolean(p.error) || p.status === 'failed' || p.type === 'turn_failed' || state.phase === 'error';
      const interrupted = p.type === 'turn_aborted' || ['interrupted', 'cancelled'].includes(p.status);
      state.completed = null;
      state.pendingTools?.clear(); state.inputRequests?.clear();
      setPhase(state, failed ? 'error' : interrupted ? 'interrupted' : 'completed', at);
      if (failed) {
        state.error = typeof p.error === 'string' ? p.error : p.error?.message || state.error || 'Codex 调用失败，请查看全文';
        message(state, { role: 'assistant', text: 'Codex 调用失败：\n\n' + state.error, phase: 'error', timestamp: at });
      } else if (!interrupted) {
        state.completed = `${at}:${p.turn_id || ''}`;
        const last = state.messages?.at(-1);
        const completion = completionLabel(event, state.startedAt);
        if (completion && last?.role === 'assistant' && last.phase === 'final_answer' && !last.completion) {
          state.messages[state.messages.length - 1] = { ...last, completion };
        }
      }
    }
    if (matchesTurn && state.busy) {
      if (['exec_approval_request', 'apply_patch_approval_request', 'request_user_input', 'elicitation_request'].includes(p.type)) setPhase(state, 'waiting', at);
      if (p.type === 'stream_error') setPhase(state, 'retrying', at);
      if (p.type === 'error') {
        state.error = p.message || p.error?.message || 'Codex 调用失败，请查看全文';
        setPhase(state, p.will_retry ? 'retrying' : 'error', at);
      }
      if (p.type === 'item_completed') {
        const kind = p.item?.type;
        if (kind === 'Reasoning') setPhase(state, 'thinking', at);
        if (kind === 'AgentMessage') setPhase(state, 'responding', at);
      }
    }
  }
  if (event.type === 'response_item') {
    // Question replies are tool results, not ordinary user messages. Retain only
    // their accepted answer text for delivery receipts, never general tool output.
    if (p.type === 'function_call' && /^(?:functions\.)?request_user_input$/.test(p.name || '') && p.call_id) {
      state.inputRequests ||= new Set();
      state.inputRequests.add(p.call_id);
      if (state.inputRequests.size > 128) state.inputRequests.delete(state.inputRequests.values().next().value);
    }
    if (state.busy && ['function_call', 'custom_tool_call'].includes(p.type)) {
      state.pendingTools ||= new Map();
      const phase = state.inputRequests?.has(p.call_id) ? 'waiting' : 'executing';
      if (p.call_id) state.pendingTools.set(p.call_id, phase);
      setPhase(state, [...state.pendingTools.values()].includes('waiting') ? 'waiting' : phase, at);
    }
    if (p.type === 'function_call_output' && state.inputRequests?.delete(p.call_id)) {
      try {
        const result = typeof p.output === 'string' ? JSON.parse(p.output) : p.output;
        for (const [question, value] of Object.entries(result?.answers || {})) {
          if (!Array.isArray(value?.answers)) continue;
          value.answers.forEach((answer, index) => {
            if (typeof answer !== 'string') return;
            const text = answer.replace(/^user_note: ?/, '');
            if (!text.trim() || Buffer.byteLength(text) > 64000) return;
            state.inputReceipts ||= [];
            state.inputReceipts.push({ id: `answer:${p.call_id}:${question}:${index}`, text, timestamp: event.timestamp });
            if (state.inputReceipts.length > 300) state.inputReceipts.shift();
          });
        }
      } catch { /* Partial/malformed results cannot confirm delivery. */ }
    }
    if (state.busy && ['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      state.pendingTools?.delete(p.call_id);
      setPhase(state, [...(state.pendingTools?.values() || [])].includes('waiting') ? 'waiting' : state.pendingTools?.size ? 'executing' : 'working', at);
    }
    if (state.busy && !state.pendingTools?.size && p.type === 'reasoning') setPhase(state, 'thinking', at);
    if (state.busy && p.type === 'message' && p.role === 'assistant' && !['analysis', 'summary'].includes(p.channel)) setPhase(state, 'responding', at);
  }
  if (event.type === 'response_item' && p.type === 'message' && ['user', 'assistant'].includes(p.role) && !['analysis', 'summary'].includes(p.channel)) {
    let text = (p.content || []).filter(x => ['input_text', 'output_text'].includes(x.type)).map(x => dialogueText(x.text, p.role)).filter(Boolean).join('\n');
    if (p.role === 'user' && p.hubImages?.length) {
      // Codex wraps local attachments in path/number markers. The thumbnails
      // replace those transport labels; receipt text stays what the user typed.
      text = text.replace(/<image name=\[Image #\d+\] path="[^"\r\n]*">\s*<\/image>\s*/g, '').replace(/^(?:\[Image #\d+\]\s*)+/, '');
    }
    if (p.role === 'user') text = displayPrompt(text);
    if ((text || p.hubImages?.length) && !text.startsWith('<environment_context>')) {
      const final = p.role === 'assistant' && p.phase === 'final_answer';
      const key = final && replyKey(state.turn, p.id);
      if (final) state.lastAnswer = key || true;
      message(state, { role: p.role, text, timestamp: at, ...(key ? { replyKey: key } : {}),
        ...(p.hubImages?.length ? { images: p.hubImages } : {}), ...(p.phase ? { phase: p.phase } : {}) });
    }
  }
  if (p.hubImages?.length && p.type !== 'message') {
    state.imageCalls ||= new Set();
    const key = `${p.call_id || p.id || at}:${p.hubImages.map(x => x.id).join(',')}`;
    if (!state.imageCalls.has(key)) {
      state.imageCalls.add(key);
      message(state, { role: 'assistant', text: '', phase: 'image', timestamp: at, images: p.hubImages });
    }
  }
}

async function consumeRollout(state, size) {
  if (size <= state.offset) return;
  let pending = Buffer.alloc(0);
  for await (const chunk of createReadStream(state.path, { start: state.offset, end: size - 1 })) {
    pending = Buffer.concat([pending, chunk]);
    let start = 0, newline;
    while ((newline = pending.indexOf(10, start)) !== -1) {
      const line = pending.subarray(start, newline).toString('utf8');
      state.offset += newline - start + 1; start = newline + 1;
      try { const event = JSON.parse(line); if (state.projectImages) await state.projectImages(event); applyEvent(state, event); } catch { /* Ignore malformed records, not following valid lines. */ }
    }
    pending = pending.subarray(start);
  }
  // A writer can flush the final complete JSON object before its delimiter.
  // Do not make the reply/completion wait for a later user input to append a
  // newline. Only valid complete JSON advances; partial JSON/UTF-8 stays pending.
  if (pending.length) {
    let event;
    try { event = JSON.parse(pending.toString('utf8')); }
    catch { return; }
    state.offset += pending.length;
    try { if (state.projectImages) await state.projectImages(event); applyEvent(state, event); } catch { /* Match malformed-record handling above. */ }
  }
}
class CodexActivity {
  constructor(manager, { observer = isMac ? new MacCodexObserver() : new LinuxCodexObserver(), interval = 1500 } = {}) {
    this.epoch = require('node:crypto').randomUUID(); this.versions = new Map();
    this.manager = manager; this.states = new Map(); this.polling = null; this.updates = new Map();
    this.snapshots = new Map();
    this.readiness = new Map();
    this.images = new (require('./session-images').SessionImages)();
    this.replies = new CodexReplies(this);
    this.questions = new (require('./codex-questions').CodexQuestions)(this);
    this.usage = new (require('./codex-usage').CodexUsage)();
    this.observer = observer;
    this.timer = setInterval(() => this.poll(), interval); this.timer.unref();
  }
  publish(session, activity) {
    const state = this.states.get(session.name), generation = session.createdAt || '';
    if (activity.available && state && (state.generation === undefined || state.generation === generation)) {
      // Parsing a stream mutates state before its last chunk has arrived. Keep
      // an immutable published array and version together, so HTTP cannot join
      // in-flight messages to the previous completion/version. Message objects
      // and receipt objects are append-only; copying the arrays is sufficient.
      const completed = activity.completed || null;
      const previous = this.snapshots.get(session.name);
      // Each rollout state owns its file generation. Both lists append
      // immutable objects and may evict their oldest entry at 300 items.
      const changed = !previous || state.published !== previous ||
        previous.completed !== completed ||
        previous.messages.at(-1) !== state.messages?.at(-1) ||
        previous.inputReceipts.at(-1) !== state.inputReceipts?.at(-1);
      const messages = changed ? (state.messages || []).slice() : previous.messages;
      const inputReceipts = changed ? (state.inputReceipts || []).slice() : previous.inputReceipts;
      const contentRevision = changed ? createHash('sha256').update(JSON.stringify([
        generation, state.identity || '', state.path || '', messages, inputReceipts, completed,
      ])).digest('hex') : previous.contentRevision;
      activity = { ...activity, contentRevision };
      state.published = { generation, threadId: session.codexThreadId || session.resumeThreadId || null, turn: state.turn,
        lastAnswer: state.lastAnswer, messages, inputReceipts, completed, contentRevision, activity, hasEarlier: state.sequence > messages.length };
      this.snapshots.set(session.name, state.published);
    } else this.snapshots.delete(session.name);
    const changed = JSON.stringify(session.activity) !== JSON.stringify(activity);
    if (activity.available) session.lastKnownActivity = activity;
    session.activity = activity;
    const revision = (this.versions.get(session.name) || 0) + (changed ? 1 : 0);
    this.versions.set(session.name, revision);
    session.stateEpoch = this.epoch; session.activityRevision = revision;
    if (activity.available) session.verifiedAt = Date.now();
    session.observationReason = activity.available ? null : activity.detected ? 'source-unavailable' : 'observer-unavailable';
    this.readiness.get(session.name)?.check();
    if (changed) this.manager.emit('session:activity', this.manager.serialize(session));
  }
  async update(session, pane, windowsPaths) {
    const previous = this.updates.get(session.name) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => this.updateState(session, pane, windowsPaths));
    this.updates.set(session.name, task);
    try { await task; } finally { if (this.updates.get(session.name) === task) this.updates.delete(session.name); }
  }
  async updateState(session, pane, windowsPaths) {
    try {
      const observed = session.status !== 'running' || !pane ? { detected: false, path: null }
        : windowsPaths ? { detected: Boolean(windowsPaths[pane.pid]), path: await resolveRollout(windowsPaths[pane.pid] || [], '', false) }
        : await this.observer.observe(pane.pid, pane.title, pane);
      const filename = observed.path;
      let screenPhase = null;
      const readScreen = async () => {
        if (!observed.detected || process.platform === 'win32') return;
        // The footer supplements approval/retry status. A resize, detached pane
        // or capture timeout cannot invalidate a verified rollout or its replies.
        try {
          const { stdout } = await run('tmux', ['capture-pane', '-p', '-t', pane.id], { timeout: 1000, maxBuffer: 1024 * 1024 });
          screenPhase = terminalStatus(stdout);
        } catch { /* Structured task events and dialogue remain authoritative. */ }
      };
      if (!filename) {
        if (observed.socket && observed.pendingThread && !session.archivedAt) {
          void this.questions.watch(session.name, observed.socket, observed.pendingThread).catch(() => {});
        }
        await readScreen();
        this.states.delete(session.name);
        this.publish(session, { available: false, detected: observed.detected, busy: Boolean(screenPhase), phase: screenPhase || 'unknown', completed: null, source: screenPhase ? 'terminal' : null });
        return;
      }
      const threadId = filename.match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1];
      if (threadId && threadId !== session.codexThreadId) {
        session.codexThreadId = threadId;
        session.lastKnownActivity = null;
        this.snapshots.delete(session.name);
        this.manager.emit('session:identity', this.manager.serialize(session));
      }
      let state = this.states.get(session.name);
      const stat = await fs.stat(filename);
      const identity = `${stat.dev}:${stat.ino}`;
      if (!state || state.generation !== (session.createdAt || '') || state.path !== filename || state.identity !== identity || stat.size < state.offset) {
        state = { generation: session.createdAt || '', threadId: threadId || null, path: filename, identity, offset: 0, busy: false, phase: 'idle', completed: null, messages: [], sequence: 0 };
        this.states.set(session.name, state);
      }
      state.projectImages = event => this.images.project(session, event);
      await consumeRollout(state, stat.size);
      state.binding = threadId && observed.socket ? { threadId, socket: observed.socket, checkedAt: Date.now() } : null;
      if (state.binding && !session.archivedAt) {
        void this.questions.watch(session.name, observed.socket, threadId, state.busy).catch(() => {});
      }
      if (state.busy) await readScreen();
      // Approval dialogs aren't always persisted. Only a live footer can override
      // a working turn; it cannot turn an explicit completion into a new turn.
      const phase = this.questions.hasBlocking(threadId) ? 'waiting' : state.busy && ['waiting', 'retrying'].includes(screenPhase) ? screenPhase : state.phase;
      this.publish(session, { available: true, detected: true, busy: phase === 'waiting' || state.busy, phase, completed: phase === 'waiting' ? null : state.completed,
        source: 'rollout', startedAt: state.startedAt || null, updatedAt: state.updatedAt || null,
        ...(state.error ? { error: state.error } : {}) });
    } catch {
      // Isolate errors per pane. Never leave an old green/busy lamp looking live.
      this.states.delete(session.name);
      this.publish(session, { available: false, busy: false, phase: 'unknown', completed: null, source: null });
    }
  }
  poll() {
    if (!this.polling) this.polling = this.pollSessions().finally(() => { this.polling = null; });
    return this.polling;
  }
  ready(name, timeout = 4000) {
    const available = () => {
      const session = this.manager.sessions.get(name);
      return !session || session.status !== 'running' || session.activity?.available || this.contentSnapshot(name)?.messages.length;
    };
    if (available()) return Promise.resolve();
    if (this.readiness.has(name)) return this.readiness.get(name).promise;
    // Codex's daemon/title can take a few observations to initialize after
    // resume. Share the existing observer rather than returning a terminal
    // snapshot as an answer after its very first unavailable result.
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const entry = { promise, timer: null };
    entry.finish = () => {
      if (this.readiness.get(name) !== entry) return;
      clearTimeout(entry.timer); this.readiness.delete(name); resolve();
    };
    entry.check = () => { if (available()) entry.finish(); };
    this.readiness.set(name, entry);
    entry.timer = setTimeout(entry.finish, timeout);
    Promise.resolve().then(() => {
      entry.check();
      if (this.readiness.get(name) === entry) return this.poll();
    }).catch(() => {}).then(entry.check);
    return promise;
  }
  async pollSessions() {
    try {
      let panes, windowsPaths;
      if (process.platform === 'win32') {
        panes = new Map([...this.manager.sessions.values()].filter(s => s.status === 'running' && s.pid).map(s => [s.name, String(s.pid)]));
        panes = new Map([...panes].map(([name, pid]) => [name, { pid }]));
        const { stdout } = await run(process.env.HUB_PYTHON || 'python', [require('node:path').join(__dirname, '../../scripts/windows-rollouts.py'), ...[...panes.values()].map(p => p.pid)], { timeout: 8000, windowsHide: true, encoding: 'utf8' });
        windowsPaths = JSON.parse(stdout);
      } else {
        const { stdout } = await run('tmux', ['list-panes', '-a', '-F', '#{session_name}\t' + paneFormat], { timeout: 3000 });
        panes = new Map(stdout.trimEnd().split('\n').map(line => {
          const tab = line.indexOf('\t');
          return [line.slice(0, tab), parsePane(line.slice(tab + 1))];
        }));
        await this.observer.begin();
      }
      await Promise.all([...this.manager.sessions.values()].map(session => this.update(session, panes.get(session.name), windowsPaths)));
      for (const name of this.states.keys()) if (!this.manager.sessions.has(name)) {
        this.states.delete(name); this.snapshots.delete(name);
      }
      this.replies.prune();
    } catch {
      for (const session of this.manager.sessions.values()) this.publish(session, { available: false, busy: false, phase: 'unknown', completed: null, source: null });
    }
  }
  async earlier(name, before) {
    if (typeof before !== 'string' || before.length > 160) throw new Error('无效的历史位置');
    const session = this.manager.getSession(name), source = this.states.get(name);
    if (!source || !this.contentSnapshot(name)) throw new Error('对话尚未同步');
    const identity = source.identity, filename = source.path, end = source.offset;
    const state = { messages: [], sequence: 0 }, started = Date.now();
    const stream = createReadStream(filename, { end: end - 1 });
    const lines = require('node:readline').createInterface({ input: stream, crlfDelay: Infinity });
    let found = false, messages;
    try {
      for await (const line of lines) {
        if (Date.now() - started > 10000) throw new Error('历史读取超时，请重试');
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        const previous = state.messages.slice();
        await source.projectImages?.(event); applyEvent(state, event);
        const index = state.messages.findIndex(m => m.id === before);
        if (index !== -1) {
          messages = [...new Map([...previous, ...state.messages.slice(0, index)].map(m => [m.id, m])).values()].slice(-300);
          found = true; break;
        }
      }
    } finally { lines.close(); stream.destroy(); }
    const stat = await fs.stat(filename);
    if (!found || this.manager.getSession(name) !== session || this.states.get(name) !== source ||
        identity !== `${stat.dev}:${stat.ino}` || stat.size < end) throw new Error('历史已变化，请重新读取');
    return { messages, threadId: session.codexThreadId || session.resumeThreadId || null,
      hasEarlier: Boolean(messages.length && Number(messages[0].id.split(':').at(-1)) > 0) };
  }
  contentSnapshot(name) {
    const value = this.snapshots.get(name), session = this.manager.sessions.get(name);
    return session && value?.generation === (session.createdAt || '') && value.threadId === (session.codexThreadId || session.resumeThreadId || null) ? value : null;
  }
  messages(name) {
    const published = this.contentSnapshot(name);
    if (published) return published.messages;
    // Keep compatibility with injected legacy observers/tests, but never reuse
    // an old same-name session's parser state for its replacement.
    const state = this.states.get(name), session = this.manager.sessions.get(name);
    return state && (state.generation === undefined || state.generation === (session?.createdAt || '')) ? state.messages || null : null;
  }
  inputReceipts(name) {
    const published = this.contentSnapshot(name);
    if (published) return published.inputReceipts;
    const state = this.states.get(name), session = this.manager.sessions.get(name);
    return state && (state.generation === undefined || state.generation === (session?.createdAt || '')) ? state.inputReceipts || [] : [];
  }
  binding(name) {
    const session = this.manager.sessions.get(name), binding = this.states.get(name)?.binding;
    return session?.status === 'running' && !session.archivedAt && binding && Date.now() - binding.checkedAt < 5000 ? binding : null;
  }
  async verifyBinding(name) {
    if (process.platform === 'win32') return null;
    const session = this.manager.getSession(name);
    if (session.status !== 'running' || session.archivedAt) return null;
    const { stdout } = await run('tmux', ['list-panes', '-t', `=${name}`, '-F', paneFormat], { timeout: 3000 });
    const rows = stdout.trim().split('\n');
    if (rows.length !== 1) return null;
    await this.observer.begin();
    await this.update(session, parsePane(rows[0]));
    return this.binding(name);
  }
  close() {
    clearInterval(this.timer);
    for (const request of this.readiness.values()) request.finish();
    this.questions.close(); this.replies.close(); this.usage.close();
  }
}
module.exports = { CodexActivity, applyEvent, consumeRollout, isCompaction, completionLabel };
