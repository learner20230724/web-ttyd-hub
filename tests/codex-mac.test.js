const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MacCodexObserver, macPaneSocket } = require('../server/services/codex-observer');
const { CodexActivity } = require('../server/services/codex-activity');

const id = '01234567-0123-7123-8123-abcdefabcdef';
const pane = { pid: '101', id: '%3', command: 'codex', token: '0123456789', title: id.slice(0, 29) + '...' };

test('Mac socket requires private ownership and both process parent relationships', async () => {
  const dir = '/tmp/ttyd-codex.' + pane.token;
  let record = '%3 101 102 103\n', owner = 501, mode = 0o700;
  let ps = '  102 101 501\n103   102  501\n', calls = 0;
  const files = {
    async lstat(file) { assert.equal(file, dir); return { uid: owner, mode, isDirectory: () => true }; },
    async readFile(file) { assert.equal(file, dir + '/pane'); return record; },
    async realpath(file) { assert.equal(file, dir + '/app.sock'); return '/private' + file; },
    async stat() { return { uid: 501, isSocket: () => true }; },
  };
  async function exec(file, args) {
    calls++;
    assert.equal(file, '/bin/ps');
    assert.deepEqual(args, ['-p', '102,103', '-o', 'pid=,ppid=,uid=']);
    return { stdout: ps };
  }
  const check = (p = pane) => macPaneSocket(p, { files, exec, uid: 501 });
  assert.equal(await check(), '/private' + dir + '/app.sock');
  assert.equal(await check({ ...pane, token: '../outside' }), null);
  assert.equal(await check({ ...pane, id: '%4' }), null);
  assert.equal(await check({ ...pane, pid: '104' }), null);
  owner = 502; assert.equal(await check(), null);
  owner = 501; mode = 0o755; assert.equal(await check(), null);
  assert.equal(calls, 1);
  mode = 0o700;
  ps = '102 100 501\n103 102 501'; assert.equal(await check(), null);
  ps = '102 101 501\n103 101 501'; assert.equal(await check(), null);
  ps = '102 101 501\n103 102 502'; assert.equal(await check(), null);
  record = '%3 101 malformed'; assert.equal(await check(), null);
});

test('Mac Hub restart binds the current loaded thread, rejects stale or conflicting identities', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-hub-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'sessions', 'fixture');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'rollout-' + id + '.jsonl');
  const row = { id, cwd: home, path: file, source: 'cli' };
  const rows = [row];
  const socket = '/test/example.sock';
  let closed = 0, verified = true;
  const observer = new MacCodexObserver({
    socket: async () => verified ? socket : null,
    rpc: () => ({
      codexHome: home,
      async connect(value) { assert.equal(value, socket); },
      async call(method, params) {
        if (method === 'thread/loaded/list') return { data: [...rows.map(x => x.id), 'unrelated'] };
        assert.equal(method, 'thread/read');
        assert.equal(params.includeTurns, false);
        assert.notEqual(params.threadId, 'unrelated');
        return { thread: rows.find(x => x.id === params.threadId) };
      },
      close() { closed++; },
    }),
  });
  assert.equal((await observer.observe(pane.pid, pane.title, pane)).pendingThread, id);
  const initial = { type: 'session_meta', payload: row };
  const answer = { type: 'response_item', payload: { type: 'message', role: 'assistant',
    phase: 'final_answer', content: [{ type: 'output_text', text: '模拟会话完成' }] } };
  await fs.writeFile(file, [initial, answer].map(x => JSON.stringify(x)).join('\n') + '\n');
  const session = { name: 'demo', status: 'running', createdAt: 'test', codexThreadId: 'old' };
  const manager = { sessions: new Map([[session.name, session]]), getSession: () => session,
    emit() {}, serialize: s => s };
  const activity = new CodexActivity(manager, { observer, interval: 60000 });
  t.after(() => activity.close());
  const watched = [];
  activity.questions.watch = async (...args) => watched.push(args);
  await activity.update(session, pane);
  assert.equal(session.codexThreadId, id);
  assert.equal(activity.messages(session.name).at(-1).text, '模拟会话完成');
  assert.equal(activity.binding(session.name).socket, socket);
  assert.deepEqual(watched[0].slice(0, 3), ['demo', socket, id]);
  rows.push({ ...row, id: id.slice(0, 29) + '0000000' });
  await activity.update(session, pane);
  assert.equal(activity.messages(session.name), null);
  assert.equal(activity.binding(session.name), null);
  rows.pop();
  verified = false;
  await activity.update(session, pane);
  assert.equal(activity.binding(session.name), null);
  assert.equal(closed, 3);
});

test('legacy Mac requires live foreground CLI and unambiguous revalidated thread metadata', async () => {
  const matches = [{ id, cwd: '/example' }];
  let lookedUp = 0;
  const history = {
    load: async () => matches,
    async thread(cwd, threadId) {
      assert.equal(cwd, '/example'); assert.equal(threadId, id); lookedUp++;
      return { id, rolloutPath: '/example/sessions/day/rollout-' + id + '.jsonl' };
    },
  };
  const observer = new MacCodexObserver({ history: () => history });
  const check = (command, title) => observer.observe(pane.pid, title, { command });
  assert.equal((await check('bash', pane.title)).path, null);
  assert.equal((await check('codex', 'ordinary title')).path, null);
  assert.equal((await check('codex', pane.title)).path, '/example/sessions/day/rollout-' + id + '.jsonl');
  matches.push({ ...matches[0], id: id.slice(0, 29) + '9999999' });
  assert.equal((await check('codex', pane.title)).path, null);
  assert.equal(lookedUp, 1);
});
