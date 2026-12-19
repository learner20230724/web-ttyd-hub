// Read contiguous ranges of complete JSONL records. Cursors bind a byte boundary
// to a particular file and its contents, so appends need no terminal or rescan.
const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { stripVTControlCharacters, promisify } = require('node:util');
const gzip = promisify(require('node:zlib').gzip);
const { O_RDONLY, O_NOFOLLOW = 0 } = require('node:fs').constants;
const { applyEvent, completionLabel, isCompaction } = require('./codex-activity');
const { history, THREAD_ID } = require('./codex-history');
const { zstdReader } = require('./codex-rollout');
const { currentThread } = require('./session-identity');

const PAGE_BYTES = 512 * 1024;
const stale = () => Object.assign(new Error('会话记录已变化，正在重新读取'), { status: 409 });
const binary = /data:(?:[\w.+-]+\/[\w.+-]+)?(?:;[\w=.-]+)*;base64,[A-Za-z0-9+/=_-]+/gi;
function plain(value) {
  return typeof value === 'string' ? stripVTControlCharacters(value.replace(binary, '〔附件〕')).replace(/\r\n/g, '\n') : '';
}
function toolText(value) {
  if (typeof value === 'string') return plain(value);
  if (Array.isArray(value)) return value.map(block => {
    if (typeof block === 'string') return plain(block);
    if (['text', 'input_text', 'output_text'].includes(block?.type)) return plain(block.text);
    if (['image', 'image_url', 'input_image', 'audio'].includes(block?.type)) return '〔附件〕';
    return '';
  }).filter(Boolean).join('\n');
  return '';
}
function recordText(event, startedAt) {
  const p = event?.payload;
  if (!p || [p.channel, p.phase, event.channel].some(channel => channel === 'analysis' || channel === 'summary')) return '';
  if (event.type === 'response_item') {
    if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      const content = Array.isArray(p.content) ? p.content.filter(block => block && typeof block === 'object') : [];
      const state = {};
      applyEvent(state, { type: event.type, payload: { type: p.type, role: p.role, content, phase: p.phase } });
      const text = plain(state.messages?.[0]?.text || '');
      const attachment = content.some(x => x.type === 'input_image');
      if (!text.trim() && !attachment) return '';
      const label = p.role === 'user' ? '你' : p.phase === 'commentary' || p.channel === 'commentary' ? 'Codex · 工作进展' : 'Codex';
      return label + '\n' + [text, attachment ? '〔图片〕' : ''].filter(Boolean).join('\n');
    }
    if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(p.type)) {
      let args = p.arguments ?? p.input ?? p.action;
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { /* Custom tools also accept plain text. */ }
      }
      const details = typeof args === 'string' ? args : JSON.stringify(args, (key, val) =>
        ['data', 'image_url', 'base64', 'encrypted_content'].includes(key) && typeof val === 'string' ? '〔附件〕' : val, 2);
      return ['调用 ' + (p.name || 'shell'), plain(details)].filter(Boolean).join('\n');
    }
    if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      const text = toolText(p.output);
      return text ? '执行结果\n' + text : '执行结束';
    }
    if (p.type === 'web_search_call') return '网页搜索\n' + plain(JSON.stringify(p.action || {}));
    if (p.type === 'image_generation_call') return '生成图片';
  }
  if (event.type === 'event_msg') {
    const item = p.type === 'item_completed' ? p.item : null;
    if (item?.type === 'CommandExecution' || p.type === 'exec_command_end') {
      const command = item || p;
      const name = Array.isArray(command.command) ? command.command.join(' ') : command.command;
      const status = Number.isInteger(command.exit_code) ? ' · 退出码 ' + command.exit_code : '';
      return ['命令' + status, plain(name), plain(command.aggregated_output || command.stdout), plain(!command.aggregated_output && command.stderr)].filter(Boolean).join('\n');
    }
    if (item?.type === 'FileChange' || p.type === 'patch_apply_end') {
      const change = item || p;
      return ['文件改动', plain(JSON.stringify(change.changes || {}, null, 2)), plain(change.stdout), plain(change.stderr)].filter(Boolean).join('\n');
    }
    if (['task_complete', 'task_completed'].includes(p.type)) return completionLabel(event, startedAt);
    if (['turn_failed', 'error', 'stream_error'].includes(p.type)) return '执行出错\n' + plain(p.message || p.error?.message || p.error);
    if (p.type === 'turn_aborted') return '本轮已中断';
  }
  return '';
}
// Offsets refer only to the existing, filtered public projection. Never
// serialize raw event payloads into the browser's offline history.
function recordKind(event) {
  const p = event.payload;
  if (p.type === 'message') return p.role === 'user' ? 'user'
    : [p.phase, p.channel].includes('commentary') ? 'progress' : 'answer';
  const item = p.item || p;
  switch (item.type) {
    case 'task_complete': case 'task_completed': return 'completed';
    case 'CommandExecution': case 'exec_command_end':
      return item.exit_code || item.status === 'failed' ? 'failed' : 'command';
    case 'FileChange': case 'patch_apply_end': return item.status === 'failed' ? 'failed' : 'edit';
    case 'turn_failed': case 'error': case 'stream_error': case 'turn_aborted': return 'error';
    case 'function_call_output': case 'custom_tool_call_output': return 'output';
    default: return 'tool';
  }
}
async function bytes(handle, start, end) {
  const buffer = Buffer.allocUnsafe(end - start);
  for (let n = 0; n < buffer.length;) {
    const { bytesRead } = await handle.read(buffer, n, buffer.length - n, start + n);
    if (!bytesRead) throw stale();
    n += bytesRead;
  }
  return buffer;
}
async function lineStart(handle, offset) {
  while (offset > 0) {
    const start = Math.max(0, offset - 65536);
    const i = (await bytes(handle, start, offset)).lastIndexOf(10);
    if (i >= 0) return start + i + 1;
    offset = start;
  }
  return 0;
}
async function forwardEnd(handle, start, size) {
  let offset = Math.min(size, start + PAGE_BYTES);
  if (offset < size) {
    const boundary = await lineStart(handle, offset);
    if (boundary > start) return boundary;
    // One record exceeds the target page size (usually an embedded image).
    while (offset < size) {
      const end = Math.min(size, offset + PAGE_BYTES);
      const i = (await bytes(handle, offset, end)).indexOf(10);
      if (i >= 0) return offset + i + 1;
      offset = end;
    }
  }
  return offset;
}
const digest = value => createHash('sha256').update(value).digest('base64url').slice(0, 22);
async function cursor(handle, source, offset, stamp) {
  const signature = digest(await bytes(handle, Math.max(0, offset - 128), offset));
  return [offset, source, signature, stamp].join('.');
}
// The JSONL remains the complete durable copy. Share compact projections of
// recently requested ranges between devices, with a fixed process-wide budget.
const ranges = new Map();
let cachedBytes = 0;
// A range can end between the generated summary and its compaction event.
// Look only past accounting events; a normal turn boundary ends the check.
async function followedByCompaction(handle, start, size, text) {
  while (start < size) {
    const end = await forwardEnd(handle, start, size);
    const chunk = await bytes(handle, start, end);
    for (let pos = 0; pos < chunk.length;) {
      const next = chunk.indexOf(10, pos);
      let row;
      try { row = JSON.parse(chunk.toString('utf8', pos, next < 0 ? chunk.length : next)); }
      catch { return false; }
      if (!['token_usage_record', 'token_count'].includes(row.payload?.type)) return isCompaction(row, text);
      if (next < 0) break;
      pos = next + 1;
    }
    start = end;
  }
  return false;
}
async function projectRange(handle, key, start, stop, size) {
  const cached = ranges.get(key);
  if (cached) { ranges.delete(key); ranges.set(key, cached); return cached; }
  const buffer = await bytes(handle, start, stop), rows = [], records = [];
  let length = 0, model, startedAt, candidate, leadingCompaction = false;
  function removeSummary() {
    length = records.pop().offset;
    rows.pop();
    candidate = null;
  }
  let end = stop;
  for (let at = 0; at < buffer.length;) {
    const newline = buffer.indexOf(10, at);
    const boundary = newline < 0 ? buffer.length : newline;
    if (boundary > at) {
      let event;
      try { event = JSON.parse(buffer.toString('utf8', at, boundary)); }
      catch { if (newline < 0) end = start + at; }
      if (event) {
        const settings = event.type === 'turn_context' ? event.payload :
          event.type === 'event_msg' && event.payload?.type === 'thread_settings_applied' ? event.payload.thread_settings : null;
        if (typeof settings?.model === 'string') {
          const effort = settings.reasoning_effort || settings.effort;
          model = [settings.model, typeof effort === 'string' ? effort : ''].filter(Boolean).join(' · ').slice(0, 120);
        }
        if (event.type === 'compacted') {
          if (!records.length) leadingCompaction = true;
          if (candidate && isCompaction(event, candidate)) removeSummary();
        }
        if (event.type === 'event_msg' && event.payload?.type === 'task_started') startedAt = event.timestamp;
        const text = recordText(event, startedAt);
        if (text) {
          const kind = recordKind(event);
          candidate = kind === 'answer' && event.payload.phase === 'final_answer' ? text.slice(text.indexOf('\n') + 1) : null;
          records.push({ offset: length, kind });
          rows.push(text);
          length += text.length + 2;
        }
      }
    }
    at = boundary + 1;
  }
  if (candidate && await followedByCompaction(handle, stop, size, candidate)) removeSummary();
  const value = { text: rows.join('\n\n'), records, end, model, leadingCompaction };
  value.bytes = value.text.length * 2 + records.length * 80 + 256;
  ranges.set(key, value); cachedBytes += value.bytes;
  while (cachedBytes > 16 * 1024 * 1024 || ranges.size > 2048) {
    const [oldest, entry] = ranges.entries().next().value;
    ranges.delete(oldest); cachedBytes -= entry.bytes;
  }
  return value;
}
async function readTranscript(filename, threadId, { before, after } = {}, expectedIdentity) {
  if (before !== undefined && after !== undefined) throw new Error('一次只能指定一个阅读位置');
  const token = before ?? after;
  if (token !== undefined && (typeof token !== 'string' || !/^\d{1,16}\.[\w-]{22}\.[\w-]{22}\.\d{1,16}-\d{1,16}$/.test(token))) throw new Error('无效的全文位置');
  const file = await fs.open(filename, O_RDONLY | O_NOFOLLOW);
  try {
    const physical = await file.stat();
    if (expectedIdentity && expectedIdentity !== `${physical.dev}:${physical.ino}`) throw stale();
    const handle = filename.endsWith('.zst') ? await zstdReader(file, token && Number(token.split('.')[0]), !!after) : file;
    const stat = handle === file ? physical : { ...physical, size: handle.size };
    const source = digest(['v2', threadId, stat.dev, stat.ino, stat.birthtimeMs].join(':'));
    const offset = token === undefined ? stat.size : Number(token.split('.')[0]);
    const stamp = stat.size + '-' + Math.round(stat.mtimeMs * 1000);
    if (token) {
      const previousStamp = token.split('.').at(-1), previousSize = Number(previousStamp.split('-')[0]);
      if (!Number.isSafeInteger(offset) || offset > stat.size || stat.size < previousSize ||
          (stat.size === previousSize && stamp !== previousStamp) ||
          token !== await cursor(handle, source, offset, previousStamp)) throw stale();
    }
    let start = offset, end = offset, position = offset, raw = 0, chars = 0, more = false;
    const parts = [], began = Date.now();
    // Image-heavy logs may contain megabytes between visible lines. Combine
    // adjacent ranges in the same response while bounding per-request work.
    while (after ? position < stat.size : position > 0) {
      const from = after ? position : await lineStart(handle, Math.max(0, position - PAGE_BYTES));
      const to = after ? await forwardEnd(handle, position, stat.size) : position;
      const part = await projectRange(handle, [source, stamp, from, to].join(':'), from, to, stat.size);
      if (after && !chars && part.leadingCompaction) throw stale();
      if (!raw || after) end = part.end;
      if (!raw || !after) start = from;
      if (part.text || part.model) parts.push(part);
      raw += to - from; chars += part.text.length;
      position = after ? part.end : from;
      more = Boolean(after && to < stat.size);
      if ((after && part.end < to) || chars >= 96 * 1024 || raw >= 8 * 1024 * 1024 || Date.now() - began >= 75) break;
    }
    if (!after) parts.reverse();
    const records = [];
    let offsetChars = 0, model;
    for (const part of parts) {
      if (part.model) model = part.model;
      if (!part.text) continue;
      for (const r of part.records) records.push({ kind: r.kind, offset: r.offset + offsetChars });
      offsetChars += part.text.length + 2;
    }
    const latest = await fs.stat(filename);
    if (latest.dev !== physical.dev || latest.ino !== physical.ino || latest.size < physical.size ||
        (latest.size === physical.size && latest.mtimeMs !== physical.mtimeMs) ||
        (handle !== file && latest.size !== physical.size)) throw stale();
    return { source, start, end, records, model, text: parts.filter(part => part.text).map(part => part.text).join('\n\n'), before: start ? await cursor(handle, source, start, stamp) : null,
      after: await cursor(handle, source, end, stamp), more };
  } finally { await file.close(); }
}
async function sessionTranscript(manager, session, query) {
  const id = currentThread(session);
  const observed = manager.activity.states?.get(session.name);
  const generation = session.createdAt || '';
  const source = observed?.generation === generation && (observed.threadId || null) === id && observed.path;
  const snapshot = manager.activity.contentSnapshot?.(session.name);
  let filename = source, identity = observed?.identity;
  if (!filename && id && session.cwd && THREAD_ID.test(id)) {
    const row = await history().thread(session.cwd, id);
    filename = row.rolloutPath;
    identity = row.fileIdentity;
  }
  if (!filename) return { sourceState: 'unavailable', text: '' };
  const page = await readTranscript(filename, id, query, identity);
  if (manager.getSession(session.name) !== session || currentThread(session) !== id ||
      (source && manager.activity.states.get(session.name) !== observed)) throw stale();
  return { ...page, completed: snapshot?.completed || null, contentRevision: snapshot?.contentRevision || null };
}
async function sendTranscript(req, res, page) {
  res.set('Cache-Control', 'no-store');
  // A validated tail cursor and unchanged completion need no response body.
  const etag = 'W/"' + digest(JSON.stringify([page.after, page.completed, page.contentRevision])) + '"';
  res.set('ETag', etag);
  if (req.query.after === page.after && req.headers['if-none-match'] === etag) return res.status(304).end();
  const json = JSON.stringify(page);
  res.type('json').vary('Accept-Encoding');
  if (json.length > 4096 && req.acceptsEncodings('gzip', 'identity') === 'gzip') {
    const body = await gzip(json);
    return res.set('Content-Encoding', 'gzip').send(body);
  }
  return res.send(json);
}
module.exports = { readTranscript, sendTranscript, sessionTranscript, recordText, PAGE_BYTES };
