const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { recordText, readTranscript, PAGE_BYTES } = require('../server/services/codex-transcript');

const row = payload => JSON.stringify({ type: 'response_item', payload }) + '\n';
const message = text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
test('projects only visible text, including tool calls, output blocks and attachment labels', () => {
  const record = p => recordText({ type: 'response_item', payload: p });
  assert.match(record(message('正文')), /正文/);
  for (const p of [
    { ...message('hidden'), role: 'system' }, { ...message('hidden'), role: 'developer' },
    { ...message('hidden'), role: 'assistant', channel: 'analysis' },
    { ...message('hidden'), channel: 'summary' }, message('<environment_context>private'),
    message('# AGENTS.md instructions for /workspace'), { type: 'reasoning', summary: ['hidden'] },
    { type: 'function_call_output', channel: 'analysis', output: 'hidden' },
  ]) assert.equal(record(p), '');
  const args = record({ type: 'function_call', name: 'inspect', arguments: '{"cmd":"read sample","image_url":"secret"}' });
  assert.match(args, /read sample/); assert.doesNotMatch(args, /secret/);
  const result = record({ type: 'function_call_output', output: [{ type: 'text', text: 'line 1\nline 2' }, { type: 'image', data: 'binary' }] });
  assert.match(result, /line 1\nline 2/); assert.doesNotMatch(result, /binary/);
  assert.match(recordText({ type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'CommandExecution', command: 'list sample', aggregated_output: 'saved output', exit_code: 0,
  } } }), /list sample\nsaved output/);
  assert.doesNotMatch(record({ type: 'custom_tool_call_output', output: 'data:image/png;base64,YWJjZA==' }), /YWJjZA/);
});
test('pages back to byte zero, resumes past a split multibyte record and rejects changed cursors', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-range-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'saved.jsonl');
  const lines = Array.from({ length: 1250 }, (_, i) => row(message('ENTRY_' + i + ' ' + '文'.repeat(380))));
  const large = 'start-large' + 'x'.repeat(PAGE_BYTES + 33) + 'end-large';
  const ending = Buffer.from(row(message('last 🐈')).trimEnd());
  await fs.writeFile(filename, lines.slice(0, 500).join('') + row({ type: 'function_call_output', output: large }) + lines.slice(500).join(''));
  await fs.appendFile(filename, ending.subarray(0, -6));
  const tail = await readTranscript(filename, 'a');
  let page = tail;
  const earlier = [page.text];
  while (page.before) {
    const oldStart = page.start;
    page = await readTranscript(filename, 'a', { before: page.before });
    assert.equal(page.end, oldStart);
    earlier.unshift(page.text);
  }
  const text = earlier.join('\n\n');
  assert(earlier.length > 2);
  assert.deepEqual([...text.matchAll(/ENTRY_(\d+)/g)].map(x => +x[1]), lines.map((_, i) => i));
  assert(text.includes(large)); assert(!text.includes('last 🐈'));
  let after = await readTranscript(filename, 'a', { after: tail.after });
  assert.equal(after.text, ''); assert.equal(after.after, tail.after);
  await fs.appendFile(filename, ending.subarray(-6));
  after = await readTranscript(filename, 'a', { after: tail.after });
  assert.match(after.text, /last 🐈/);
  await fs.appendFile(filename, '\n' + lines.slice(0, 700).join(''));
  let appended = '';
  do {
    after = await readTranscript(filename, 'a', { after: after.after });
    appended += after.text;
  } while (after.more);
  assert.equal([...appended.matchAll(/ENTRY_\d+/g)].length, 700);
  assert(!appended.includes('last 🐈'));
  await assert.rejects(readTranscript(filename, 'b', { after: after.after }), { status: 409 });
  await fs.rename(filename, filename + '.old');
  await fs.writeFile(filename, lines.join(''));
  await assert.rejects(readTranscript(filename, 'a', { before: tail.before }), { status: 409 });
  const newPage = await readTranscript(filename, 'a');
  await fs.writeFile(filename, lines[0]);
  await assert.rejects(readTranscript(filename, 'a', { after: newPage.after }), { status: 409 });
  await assert.rejects(readTranscript(filename, 'a', { after: '-1' }), /无效/);
});

test('preserves true event boundaries, newest model and diff lines without copying the environment', async t => {
  const { blocksFor, findMatches, searchPattern, transcriptEntries } = await import('../frontend/src/utils/transcript-blocks.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-records-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'saved.jsonl');
  const event = (type, payload) => JSON.stringify({ type, payload }) + '\n';
  const tool = '日志📝\n\nCodex\n## 工具内的标题\n\n你\n[a].*';
  await fs.writeFile(file, event('turn_context', { model: 'initial', cwd: 'never project this' }) +
    row(message('示例')) + row({ type: 'function_call', name: 'exec', arguments: '{"cmd":"npm test"}' }) +
    row({ type: 'function_call_output', output: tool }) +
    event('event_msg', { type: 'item_completed', item: { type: 'FileChange',
      changes: { 'hello.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' } } } }) +
    event('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'demo', reasoning_effort: 'high', cwd: 'never project this' } }) +
    event('event_msg', { type: 'exec_command_end', command: 'check', exit_code: 1, stderr: 'bad file' }));
  const page = await readTranscript(file, 'example');
  assert.equal(page.model, 'demo · high');
  assert(!JSON.stringify(page).includes('never project this'));
  assert.deepEqual(page.records.map(r => r.kind), ['user', 'tool', 'output', 'edit', 'failed']);
  const blocks = blocksFor(page);
  assert.equal(blocks.length, 5);
  assert.equal(blocks[1].title, '调用 exec');
  assert(blocks[1].body.includes('npm test'));
  assert.equal(blocks[2].body, tool);
  const group = transcriptEntries([page])[1];
  assert.equal(group.count, 1);
  assert.equal(group.failed, 1);
  assert.deepEqual(group.items, blocks.slice(1));
  assert(blocks[3].body.includes('hello.txt'));
  assert.match(blocks[4].title, /退出码 1/);
  assert.equal(blocksFor({ text: tool })[0].body, tool, 'legacy records are preserved literally');
  assert.equal(findMatches(page.text, searchPattern('[A].*')), 1);
  assert.equal(findMatches(page.text, searchPattern('[a].*'), 0), page.text.indexOf('[a].*'));
});

test('a generated handoff is removed in both views even across appends and byte ranges', async t => {
  const { applyEvent } = require('../server/services/codex-activity');
  const { transcriptEntries } = await import('../frontend/src/utils/transcript-blocks.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-handoff-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'saved.jsonl');
  const start = { type: 'event_msg', timestamp: '2026-11-18T22:00:00Z', payload: { type: 'task_started', turn_id: 'one' } };
  const answer = text => ({ type: 'response_item', payload: { type: 'message', role: 'assistant',
    phase: 'final_answer', content: [{ type: 'output_text', text }] } });
  const generated = 'Temporary record used only for this sample.';
  const before = [start, JSON.parse(row(message('整理表格'))), answer(generated)];
  const after = [{ type: 'event_msg', payload: { type: 'token_count' } },
    { type: 'compacted', payload: { message: 'Context\n' + generated, replacement_history: ['x'.repeat(PAGE_BYTES)] } },
    answer('整理会话上下文是本轮讨论的主题。'),
    { type: 'event_msg', timestamp: '2026-11-18T22:01:23Z', payload: { type: 'task_complete', turn_id: 'one', duration_ms: 83100 } }];
  const lines = items => items.map(item => JSON.stringify(item) + '\n').join('');
  await fs.writeFile(file, lines(before));
  const old = await readTranscript(file, 'example');
  await fs.appendFile(file, lines(after));
  await assert.rejects(readTranscript(file, 'example', { after:old.after }), { status:409 });
  const state = {};
  for (const item of [...before, ...after]) applyEvent(state, item);
  assert.equal(state.sequence, 2);
  assert.deepEqual(state.messages.map(m => m.text), ['整理表格', '整理会话上下文是本轮讨论的主题。']);
  assert.equal(state.messages.at(-1).completion, '06:01:23 完成 · 用时 1 分 23 秒');
  const pages = [await readTranscript(file, 'example')];
  while (pages[0].before) pages.unshift(await readTranscript(file, 'example', { before:pages[0].before }));
  const entries = transcriptEntries(pages);
  assert.deepEqual(entries.map(b => b.kind), ['user', 'completed', 'answer']);
  assert.equal(entries[2].body, state.messages[1].text);
  assert.equal(entries[1].body, state.messages[1].completion);
  assert.equal(recordText({ ...after.at(-1), payload:{ type:'task_complete', status:'failed' } }), '');
  assert.equal(recordText({ ...after.at(-1), payload:{ type:'task_completed' } }, start.timestamp), state.messages[1].completion);
});

test('consecutive calls span pages, do not double count commands and keep failures and outputs', async () => {
  const { transcriptEntries } = await import('../frontend/src/utils/transcript-blocks.mjs');
  const pages = ['tool', 'command', 'command', 'output', 'tool', 'failed', 'output', 'progress', 'tool', 'answer', 'completed']
    .map((kind, start) => ({ start, records: [{ offset: 0, kind }], text: kind + '\n' + start }));
  const entries = transcriptEntries(pages);
  assert.deepEqual(entries.map(b => b.kind), ['tools','progress','tools','completed','answer']);
  assert.equal(entries[0].count, 2);
  assert.equal(entries[0].failed, 1);
  assert.equal(entries[0].items.length, 7);
  assert.equal(entries[2].count, 1);
  assert.equal(entries[2].failed, 0);
});

test('sticky prompts and welcome banners do not hide earlier rows or repeat visible dialogue', async () => {
  const { beforeScreen } = await import('../frontend/src/utils/transcript-blocks.mjs');
  const prompt = { kind:'user', body:'请列出所有月份的数量。' };
  const entries = [prompt, { kind:'answer', body:'| 月份 | 数量 |\n|---|---|\n| 一月 | 13 |\n| 二月 | 14 |\n| 三月 | 15 |' }];
  const lines = ['› 请列出所有月份…', ' ───── ───', ' 二月 14', ' ───── ───', ' 三月 15'];
  const cut = beforeScreen(entries, { lines, alternate:true, rowHeight:17 });
  assert.equal(cut.inset, 17);
  assert.equal(cut.entries[0], prompt);
  assert(cut.entries[1].body.endsWith('一月 | 13'));
  assert.deepEqual(beforeScreen(entries, { lines:['', ' >_ OpenAI Codex (v0)', '› ' + prompt.body] }).entries, []);
  const duplicate = [prompt, ...entries];
  assert.equal(beforeScreen(duplicate, { lines:['› ' + prompt.body] }).entries, duplicate);
  assert.equal(beforeScreen(entries, { lines:['短句'] }).entries, entries);
});
