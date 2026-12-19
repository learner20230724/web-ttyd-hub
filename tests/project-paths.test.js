const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isProjectPath, pathKey, history } = require('../server/services/codex-history');
const { getProjects, resolveProject } = require('../server/services/codex-projects');

test('working directories must be native and absolute; UNC comparisons do not touch the network', () => {
  for (const value of ['relative', 'C:folder', null, 'X:\n', {}, '/a\0b']) assert.equal(isProjectPath(value), false);
  if (process.platform !== 'win32') {
    assert.equal(isProjectPath('/Users/example/project'), true);
    assert.notEqual(pathKey('/Users/example/project'), pathKey('/Users/example/Project'));
    return;
  }
  assert.equal(isProjectPath('/Users/example/project'), false);
  assert.equal(isProjectPath('\\folder'), false);
  assert.equal(isProjectPath('D:\\folder'), true);
  assert.equal(isProjectPath('\\\\files\\demo'), true);
  assert.equal(pathKey('\\\\files\\demo'), pathKey('\\\\?\\UNC\\FILES\\demo'));
  assert.notEqual(pathKey('\\\\files\\demo'), pathKey('\\\\other\\demo'));
});

test('desktop and rollout aliases share one project, with a readable history', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-project-paths-'));
  const project = path.join(home, '示例 01');
  const alias = process.platform === 'win32' ? path.toNamespacedPath(project) : project + '/';
  const id = '01900000-0000-7000-8000-000000000001';
  const file = path.join(home, 'sessions', 'rollout-' + id + '.jsonl');
  const state = path.join(home, '.codex-global-state.json');
  const oldHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
    for (const item of [state, file]) fs.rmSync(item, { force: true });
    for (const dir of [project, path.dirname(file), home]) fs.rmdirSync(dir);
  });
  fs.mkdirSync(project);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(state, JSON.stringify({ 'electron-saved-workspace-roots': [project, alias] }));
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd: alias } }) + '\n');
  const projects = (await getProjects()).projects.filter(p => pathKey(p.path) === pathKey(project));
  assert.equal(projects.length, 1);
  assert.equal(projects[0].sessionCount, 1);
  assert.equal(await resolveProject(alias), project);
  assert.equal((await history().thread(project, id)).id, id);
});
