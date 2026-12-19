const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { CodexHistory } = require('../server/services/codex-history');
const { readTranscript } = require('../server/services/codex-transcript');
const { zstdCompressSync } = require('node:zlib');
const { getProjects, resolveProject } = require('../server/services/codex-projects');
const { codexArgs, launchOptions } = require('../server/services/codex-launch');
const SessionState = require('../server/services/session-state');
const id = n => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-history-'));
  const home = path.join(tmp, 'codex'), a = path.join(tmp, "中文 project's A"), b = path.join(tmp, 'B');
  for (const dir of [home, a, b]) fs.mkdirSync(dir);
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old; fs.rmSync(tmp, { recursive: true, force: true }); });
  function rollout(n, cwd = a, extra = {}, events = [], folder = 'sessions') {
    const dir = path.join(home, folder, '2026', '10', '03'); fs.mkdirSync(dir, { recursive: true });
    const filename = path.join(dir, `rollout-2026-10-03-${id(n)}.jsonl`);
    const meta = { type: 'session_meta', payload: { id: id(n), cwd, timestamp: '2026-10-03T00:00:00Z', source: 'cli', ...extra } };
    fs.writeFileSync(filename, [meta, ...events].map(JSON.stringify).join('\n') + '\n');
    return filename;
  }
  return { tmp, home, a, b, rollout };
}
const message = (role, text, channel) => ({ type: 'response_item', payload: {
  type: 'message', role, ...(channel ? { channel } : {}), content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
} });

test('CLI-only project discovery and fallback history work without Windows desktop metadata', async t => {
  const f = fixture(t);
  f.rollout(1); f.rollout(2, f.b); f.rollout(3, f.a, { source: { subagent: 'spawn' } });
  f.rollout(4, f.a, {}, [], 'archived_sessions');
  fs.writeFileSync(path.join(f.home, 'session_index.jsonl'), [
    JSON.stringify({ id: id(1), thread_name: '旧标题' }), 'partial invalid JSON',
    JSON.stringify({ id: id(1), thread_name: '修复项目 A' }),
  ].join('\n'));
  const history = new CodexHistory(f.home, { sqlite: false });
  const rows = await history.load();
  assert.equal(rows.length, 2); assert.equal(rows.find(x => x.id === id(1)).title, '修复项目 A');
  const projects = (await getProjects()).projects;
  assert.equal(projects.find(x => x.path === f.a).sessionCount, 1);
  assert.ok(projects.some(x => x.path === f.b));
  assert.equal(await resolveProject(f.a), f.a);
  await assert.rejects(resolveProject(path.join(f.tmp, 'unknown')), /请选择/);
  await assert.rejects(resolveProject('relative'), /请选择/);
  assert.equal((await launchOptions('codex', f.a, id(1))).resumeThreadId, id(1));
  await assert.rejects(launchOptions('codex', f.b, id(1)), /不属于/);
  await assert.rejects(launchOptions('bash', f.a, id(1)), /只有 Codex/);
  await assert.rejects(launchOptions('codex', undefined, id(1)), /必须选择项目/);
});

test('History preview exposes only user and final assistant text, never tools or metadata', async t => {
  const f = fixture(t);
  f.rollout(1, f.a, {}, [message('developer', 'SECRET'), message('user', '# AGENTS.md instructions\nSECRET'),
    message('user', '<environment_context>SECRET'), message('assistant', 'SECRET', 'analysis'),
    message('assistant', 'SECRET', 'summary'), message('tool', 'SECRET'),
    message('user', '问题 <script>alert(1)</script>'), message('assistant', '答案', 'final')]);
  const result = await new CodexHistory(f.home, { sqlite: false }).preview(f.a, id(1));
  assert.deepEqual(result.messages.map(x => x.role), ['user', 'assistant']);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|rolloutPath/);
  assert.match(result.messages[0].text, /<script>/); // UI must render as text, not HTML.
});

test('Selected thread rejects mismatched projects, missing files and malformed IDs', async t => {
  const f = fixture(t), file = f.rollout(1);
  const history = new CodexHistory(f.home, { sqlite: false });
  await history.load();
  await assert.rejects(history.thread(f.b, id(1)), /不属于/);
  for (const bad of ['../../auth.json', "'; exit; '", {}, [id(1)]]) await assert.rejects(history.thread(f.a, bad), /无效/);
  fs.unlinkSync(file);
  await assert.rejects(history.thread(f.a, id(1)), /已移除/);
});

test('SQLite metadata is read-only; archived/agent sessions and outside rollout paths are rejected', async t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { t.skip('node:sqlite unavailable; fallback covered separately'); return; }
  const f = fixture(t), file = f.rollout(1);
  const database = path.join(f.home, 'state_5.sqlite');
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, rollout_path TEXT, title TEXT, archived INTEGER, source TEXT, updated_at INTEGER)');
  const insert = db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run(id(1), f.a, path.toNamespacedPath(file), 'SQLite title', 0, 'cli', 1700000000);
  insert.run(id(2), f.a, file, 'Hidden archive', 1, 'cli', 1700000000);
  insert.run(id(3), f.a, file, 'Hidden subagent', 0, '{"subagent":{}}', 1700000000);
  const outside = path.join(f.tmp, 'outside.jsonl'); fs.copyFileSync(file, outside);
  insert.run(id(4), f.a, outside, 'Unsafe file', 0, 'cli', 1700000000);
  const missing = f.rollout(5);
  fs.unlinkSync(missing);
  insert.run(id(5), f.a, missing, 'Stale index', 0, 'cli', 1710000000);
  const directory = path.join(path.dirname(file), 'not-a-file.jsonl');
  fs.mkdirSync(directory);
  insert.run(id(6), f.a, directory, 'Not a file', 0, 'cli', 1700000000);
  const archive = f.rollout(7, f.a, {}, [], 'archived_sessions');
  insert.run(id(7), f.a, archive, 'Archived outside live directory', 0, 'cli', 1700000000);
  const link = path.join(f.home, 'sessions', 'elsewhere');
  fs.symlinkSync(path.dirname(archive), link, process.platform === 'win32' ? 'junction' : 'dir');
  insert.run(id(8), f.a, path.join(link, path.basename(archive)), 'Redirect', 0, 'cli', 1700000000);
  db.close();
  const before = fs.readFileSync(database);
  const history = new CodexHistory(f.home);
  assert.deepEqual((await history.load()).map(row => row.id), [id(1)]);
  assert.equal((await getProjects()).projects.find(project => project.path === f.a).sessionCount, 1);
  assert.equal((await history.thread(f.a, id(1))).title, 'SQLite title');
  for (const n of [4, 5, 6, 7, 8]) await assert.rejects(history.thread(f.a, id(n)), /不存在/);
  // The cache is only a list. Revalidate metadata and containment on each open.
  f.rollout(1, f.b);
  await assert.rejects(history.thread(f.a, id(1)), /元数据/);
  f.rollout(1, f.a, { id: id(9) });
  await assert.rejects(history.thread(f.a, id(1)), /元数据/);
  fs.renameSync(path.dirname(file), path.dirname(file) + '-old');
  fs.symlinkSync(path.dirname(archive), path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  fs.copyFileSync(archive, file);
  await assert.rejects(history.thread(f.a, id(1)), /历史目录/);
  assert.deepEqual(fs.readFileSync(database), before);
});

test('Compressed rollouts keep indexed projects, filtered previews and transcript paging without disk copies',
  { skip: !zstdCompressSync }, async t => {
    const f = fixture(t);
    const events = [message('user', '开头'), message('assistant', 'private', 'analysis'),
      ...Array.from({ length: 650 }, (_, i) => message('assistant', 'answer ' + i + ' ' + 'x'.repeat(18000))),
      message('assistant', '结尾', 'final')];
    const original = f.rollout(1, f.a, {}, events), compressed = original + '.zst';
    const raw = fs.readFileSync(original);
    const frames = Buffer.concat([zstdCompressSync(raw.subarray(0, 350000)), zstdCompressSync(raw.subarray(350000))]);
    fs.writeFileSync(compressed, frames);
    fs.unlinkSync(original);
    const indexed = new CodexHistory(f.home);
    indexed.database = async () => [{ id: id(1), cwd: f.a, rollout_path: path.toNamespacedPath(original) }];
    const [row] = await indexed.load();
    assert.equal(row.id, id(1));
    assert.ok(row.rolloutPath.endsWith('.jsonl.zst'));
    assert.equal((await indexed.preview(f.a, id(1))).messages.at(-1).text, '结尾');
    const thread = await indexed.thread(f.a, id(1));
    await assert.rejects(indexed.thread(f.b, id(1)), /不属于/);
    const read = query => readTranscript(thread.rolloutPath, id(1), query, thread.fileIdentity);
    const last = await read({});
    assert.match(last.text, /结尾/);
    assert.ok(last.before);
    assert.equal((await read({ after: last.after })).text, '');
    const previous = await read({ before: last.before });
    assert.equal(previous.end, last.start);
    assert.equal((await read({ after: previous.after })).start, last.start);
    await assert.rejects(readTranscript(thread.rolloutPath, id(1), {}, 'wrong'), { status: 409 });
    assert.equal(fs.existsSync(original), false);
    assert.deepEqual(fs.readFileSync(compressed), frames);
    const fallback = new CodexHistory(f.home, { sqlite: false });
    assert.equal((await fallback.load())[0].title, '开头');
    f.rollout(1, f.a, {}, [message('user', '继续')]);
    indexed.expires = 0;
    assert.equal((await indexed.preview(f.a, id(1))).messages.at(-1).text, '继续');
    const live = new CodexHistory(f.home, { sqlite: false });
    assert.equal((await live.load()).length, 1);
    assert.equal((await live.preview(f.a, id(1))).messages.at(-1).text, '继续');
  });

test('Compressed rollout metadata, real location and original identifier must still agree',
  { skip: !zstdCompressSync }, async t => {
    const f = fixture(t);
    const file = f.rollout(2, f.b);
    fs.writeFileSync(file + '.zst', zstdCompressSync(fs.readFileSync(file)));
    fs.unlinkSync(file);
    const history = new CodexHistory(f.home);
    history.database = async () => [{ id: id(2), cwd: f.a, rollout_path: file + '.zst' }];
    await assert.rejects(history.preview(f.a, id(2)), /元数据/);
    const wrong = f.rollout(3);
    fs.writeFileSync(file + '.zst', zstdCompressSync(fs.readFileSync(wrong)));
    await assert.rejects(history.preview(f.a, id(2)), /元数据/);
    fs.writeFileSync(file + '.zst', 'invalid compressed content');
    await assert.rejects(history.preview(f.a, id(2)));
  });

test('Resume IDs round-trip in durable state and launch arguments are injection-safe', t => {
  const f = fixture(t);
  const state = new SessionState(path.join(f.tmp, 'state.json'));
  state.save([{ name: 'resume-test', displayName: 'Resume', shell: 'codex', cwd: f.a, resumeThreadId: id(1), codexThreadId: id(1), status: 'stopped', createdAt: new Date().toISOString() }]);
  assert.equal(state.read()[0].resumeThreadId, id(1));
  const prior = process.env.HUB_CODEX_YOLO;
  t.after(() => { if (prior === undefined) delete process.env.HUB_CODEX_YOLO; else process.env.HUB_CODEX_YOLO = prior; });
  delete process.env.HUB_CODEX_YOLO;
  assert.deepEqual(codexArgs(id(1)), ['resume', id(1)]);
  assert.deepEqual(codexArgs(), []);
  process.env.HUB_CODEX_YOLO = '0';
  assert.deepEqual(codexArgs(), []);
  process.env.HUB_CODEX_YOLO = '1';
  assert.deepEqual(codexArgs(id(1)), ['resume', id(1), '--yolo']);
  assert.deepEqual(codexArgs(), ['--yolo']);
  assert.throws(() => codexArgs('--last; touch /tmp/bad'));
  const invalid = JSON.parse(fs.readFileSync(state.filename)); invalid.sessions[0].resumeThreadId = [id(1)];
  fs.writeFileSync(state.filename, JSON.stringify(invalid));
  assert.throws(() => state.read(), /Invalid saved resume/);
});

test('Corrupt database and partial rollout lines do not prevent fallback or bounded previews', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.home, 'state_5.sqlite'), 'not sqlite');
  const events = [message('user', '首个真实问题'), ...Array.from({ length: 30 }, (_, i) => message('assistant', `answer ${i} ` + 'x'.repeat(20000)))];
  const file = f.rollout(1, f.a, {}, events);
  fs.appendFileSync(file, '{"partial":');
  const history = new CodexHistory(f.home);
  assert.equal((await history.load())[0].title, '首个真实问题');
  const result = await history.preview(f.a, id(1));
  assert.equal(result.truncated, true); assert.equal(result.messages.length, 12);
  assert.ok(result.messages.every(x => x.text.length <= 4000));
  assert.match(result.messages.at(-1).text, /^answer 29/);
});
