const fs = require('node:fs');
const path = require('node:path');
const { history, isProjectPath, pathKey } = require('./codex-history');

const { matchesThread } = require('./session-identity');
const { readDesktop, organize } = require('./codex-layout');

// Read desktop project metadata only; CLI history is supplied by codex-history.
function listProjects(filename) {
  let state;
  try { state = filename ? JSON.parse(fs.readFileSync(filename, 'utf8')) : readDesktop(history().home).state; }
  catch { return { projects: [], error: '无法读取 Codex 项目列表，请先在本机 Codex 中打开项目后刷新。' }; }
  return localPaths(state);
}
function localPaths(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return { projects: [] };
  const projects = [], seen = new Set();
  const selected = state['selected-project'];
  function add(root, name, active = false) {
    if (!isProjectPath(root) || root.split(/[\\/]/).includes('.chatgpt-projects')) return;
    const key = pathKey(root);
    if (seen.has(key)) return;
    try {
      if (!fs.statSync(root).isDirectory()) return;
      fs.accessSync(root, fs.constants.R_OK);
      const full = path.resolve(root);
      seen.add(key); projects.push({ name: typeof name === 'string' && name ? name : path.basename(full) || full, path: full, active });
    } catch { /* Removed/unmounted workspaces are not launch targets. */ }
  }
  const locals = state['local-projects'] || {};
  const order = [...new Set([...(Array.isArray(state['project-order']) ? state['project-order'] : []), ...Object.keys(locals)])];
  for (const id of order) {
    const project = locals[id];
    if (!project || !Array.isArray(project.rootPaths)) continue;
    for (const root of project.rootPaths) add(root, project.name, selected?.type === 'local' && selected.projectId === id);
  }
  for (const root of Array.isArray(state['electron-saved-workspace-roots']) ? state['electron-saved-workspace-roots'] : []) add(root);
  return { projects };
}
function availablePaths(desktop, rows) {
  const { projects } = localPaths(desktop.state);
  const seen = new Set(projects.map(x => pathKey(x.path)));
  const roots = [...rows.map(x => x.cwd), process.env.HUB_CWD || process.cwd()];
  for (const root of roots) {
    if (!isProjectPath(root) || seen.has(pathKey(root))) continue;
    try {
      if (!fs.statSync(root).isDirectory()) continue;
      fs.accessSync(root, fs.constants.R_OK);
      projects.push({ name: path.basename(root) || root, path: path.resolve(root), active: false });
      seen.add(pathKey(root));
    } catch {}
  }
  return projects;
}

async function getCatalog(sessions = [], paths) {
  const rows = await history().load();
  const desktop = readDesktop(history().home);
  return organize(desktop, paths || availablePaths(desktop, rows), rows, sessions);
}

async function getProjects() {
  const rows = await history().load();
  const projects = availablePaths(readDesktop(history().home), rows);
  const counts = new Map();
  for (const row of rows) counts.set(pathKey(row.cwd), (counts.get(pathKey(row.cwd)) || 0) + 1);
  return { projects: projects.map(x => ({ ...x, sessionCount: counts.get(pathKey(x.path)) || 0 })) };
}
async function resolveProject(cwd) {
  const { projects } = await getProjects();
  const project = isProjectPath(cwd) && projects.find(x => pathKey(x.path) === pathKey(cwd));
  if (!project) throw new Error('请选择当前 Codex 项目列表中仍然存在的项目目录');
  return project.path;
}

async function historyPage(query, live, paths) {
  const q = typeof query.q === 'string' ? query.q.slice(0, 200).toLowerCase() : '';
  const offset = Number(query.offset || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的分页位置');
  let source;
  if (query.project !== undefined) {
    source = (await getCatalog([], paths)).buckets.get(query.project);
    if (!source) throw new Error('项目已变更，请刷新目录');
  } else {
    const cwd = await resolveProject(query.cwd);
    source = (await history().load()).filter(x => pathKey(x.cwd) === pathKey(cwd));
  }
  const rows = q ? source.filter(x => `${x.title} ${x.id}`.toLowerCase().includes(q)) : source;
  const sessions = rows.slice(offset, offset + 50).map(({ rolloutPath, ...row }) => {
    const linked = live.find(x => x.shell === 'codex' && x.cwd && pathKey(x.cwd) === pathKey(row.cwd) &&
      matchesThread(x, row.id) && (!x.expiresAt || Date.parse(x.expiresAt) > Date.now()));
    return { ...row, hubSession: linked ? { name: linked.name, status: linked.status, archived: !!linked.archivedAt } : null };
  });
  return { sessions, total: rows.length, nextOffset: offset + sessions.length < rows.length ? offset + sessions.length : null };
}
module.exports = { historyPage, getCatalog, listProjects, getProjects, resolveProject };
