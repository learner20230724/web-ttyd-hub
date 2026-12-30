'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathKey, isProjectPath, THREAD_ID } = require('./codex-history');
const { currentThread } = require('./session-identity');

const PROJECT = 'codex:project:';
const THREAD = 'codex:thread:local:';
const list = v => Array.isArray(v) ? v : [];
const idFor = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const title = (v, fallback) => typeof v === 'string' && v.trim() && !isProjectPath(v)
  ? v.trim().slice(0, 180) : fallback;
const object = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {};

function jsonFile(file) {
  try { return object(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch { return {}; }
}

// Never join account-specific sidebars. Without a shared local layout only
// use a single, unambiguous desktop view. Ignore cloud-only memberships.
function nativeLayout(sidebars, pins) {
  if (sidebars.length !== 1) return { pinOrder: pins };
  const view = sidebars[0], groups = {}, itemLists = {};
  for (const s of list(view.sections)) {
    if (!s || typeof s.id !== 'string' || !Array.isArray(s.itemKeys)) continue;
    if (!s.itemKeys.some(k => typeof k === 'string' && (k.startsWith(PROJECT) || k.startsWith(THREAD)))) continue;
    groups[s.id] = { name: s.name };
    itemLists[s.id] = s.itemKeys;
  }
  return { groups, itemLists, order: view.sectionOrder, pinOrder: pins };
}

// A Mac's local sync worker translates the shared project IDs before publishing
// this file. Take only the section order and membership. Paths, names of
// projects, pins and threads always belong to the target desktop.
function macLayout(doc, state) {
  const layout = object(doc.layout);
  if (doc.schemaVersion !== 1 || doc.source !== 'Windows' ||
      !Array.isArray(layout.order) || !Array.isArray(layout.projectOrder)) return;
  const locals = object(state['local-projects']);
  const managed = new Set(layout.projectOrder.filter(k => typeof k === 'string' &&
    k.startsWith(PROJECT) && Object.hasOwn(locals, k.slice(PROJECT.length))));
  const groups = new Map(), owner = new Map();
  for (const key of layout.order) {
    if (typeof key !== 'string' || !key.startsWith('custom:')) continue;
    const id = key.slice(7), items = layout.itemLists?.[id];
    const name = title(layout.groups?.[id]?.name);
    if (!id || groups.has(id) || !name || path.win32.isAbsolute(name) || !Array.isArray(items)) return;
    groups.set(id, { name });
    // A project claimed by multiple sections stays in the Mac's own list.
    for (const k of new Set(items)) if (managed.has(k)) owner.set(k, owner.has(k) ? null : id);
  }
  if (![...owner.values()].some(Boolean)) return;
  const itemLists = Object.fromEntries([...groups.keys()].map(id =>
    [id, layout.itemLists[id].filter(k => owner.get(k) === id)]));
  return { groups: Object.fromEntries(groups), order: layout.order, itemLists, pinOrder: state['pinned-thread-ids'] };
}

function readDesktop(home) {
  const file = path.join(home, '.codex-global-state.sqlite');
  const values = {}, sidebars = [];
  if (fs.existsSync(file)) {
    let db;
    try {
      const { DatabaseSync } = require('node:sqlite');
      db = new DatabaseSync(file, { readOnly: true });
      const get = db.prepare("SELECT value FROM settings WHERE scope='global' AND key=?");
      for (const key of ['local-projects', 'project-order', 'selected-project', 'pinned-thread-ids',
        'thread-project-assignments', 'projectless-thread-ids', 'electron-saved-workspace-roots']) {
        const row = get.get(key);
        if (row) values[key] = JSON.parse(row.value);
      }
      for (const { value } of db.prepare("SELECT value FROM settings WHERE key='sidebar-custom-sections-v3'").all()) {
        sidebars.push(...Object.values(object(JSON.parse(value))).filter(s => Array.isArray(s?.sections)));
      }
    } catch { /* Older desktops only have the JSON settings file. */ }
    finally { db?.close(); }
  }
  const state = values['local-projects'] ? values : { ...jsonFile(path.join(home, '.codex-global-state.json')), ...values };
  if (!sidebars.length) sidebars.push(...Object.values(object(state['sidebar-custom-sections-v3'])).filter(s => s?.sections));
  const standard = pathKey(home) === pathKey(path.join(os.homedir(), '.codex'));
  if (standard && process.platform === 'darwin') {
    const file = path.join(os.homedir(), '.local/share/codex-project-layout/layout.json');
    const layout = macLayout(jsonFile(file), state);
    if (layout) return { state, layout, projectsLabel: '项目' };
  }
  const shared = standard && process.platform === 'win32' && process.env.LOCALAPPDATA
    ? jsonFile(path.join(process.env.LOCALAPPDATA, 'HyperCodex', 'ProjectLayout', 'layout.json')).layout : null;
  const layout = shared?.groups && shared.itemLists && list(shared.projectOrder).some(k =>
    typeof k === 'string' && k.startsWith(PROJECT) && Object.hasOwn(object(state['local-projects']), k.slice(PROJECT.length)))
    ? shared : nativeLayout(sidebars, state['pinned-thread-ids']);
  return { state, layout };
}

// Keep the validated working directory on each thread. A project can have
// several roots, and an explicit desktop assignment can override its cwd.
function organize({ state, layout, projectsLabel }, paths, rows, sessions = []) {
  const available = new Map(paths.map(p => [pathKey(p.path), p]));
  const locals = object(state['local-projects']);
  const assignment = object(state['thread-project-assignments']);
  const loose = new Set(list(state['projectless-thread-ids']));
  const projects = new Map(), owners = new Map(), buckets = new Map();
  const ordered = new Set([...list(layout.projectOrder), ...list(state['project-order']).map(k => PROJECT + k),
    ...Object.keys(locals).map(k => PROJECT + k)]);
  for (const key of ordered) {
    if (typeof key !== 'string' || !key.startsWith(PROJECT)) continue;
    const id = key.slice(PROJECT.length);
    if (!Object.hasOwn(locals, id)) continue;
    const p = locals[id];
    const keys = new Set(list(p?.rootPaths).filter(r => isProjectPath(r) && !r.split(/[\\/]/).includes('.chatgpt-projects')).map(pathKey));
    if (!keys.size) continue;
    const roots = [...keys].map(k => available.get(k)?.path).filter(Boolean);
    const item = { id: idFor(key), name: title(p.name, path.basename(roots[0] || '') || '未命名项目'),
      roots, active: state['selected-project']?.projectId === id, sessionCount: 0 };
    projects.set(key, item);
    for (const k of keys) owners.set(k, owners.has(k) ? null : item);
  }
  const sections = [], used = new Set(), direct = new Set(), directItems = new Map();
  const byThread = new Map(rows.map(r => [r.id, r]));
  const bySession = new Map();
  for (const s of sessions) {
    const id = currentThread(s);
    if (s.shell === 'codex' && id && (!s.expiresAt || Date.parse(s.expiresAt) > Date.now())) bySession.set(id, s);
  }
  function section(id, name, keys) {
    const items = [];
    for (const k of list(keys)) {
      if (typeof k !== 'string' || used.has(k)) continue;
      if (projects.has(k)) items.push(projects.get(k));
      else if (k.startsWith(THREAD)) {
        const tid = k.slice(THREAD.length);
        const r = byThread.get(tid);
        if (!THREAD_ID.test(tid) || !r || !available.has(pathKey(r.cwd))) continue;
        const s = bySession.get(tid);
        const entry = { id: tid, title: r.title, updatedAt: r.updatedAt, cwd: r.cwd,
          hubSession: s && isProjectPath(s.cwd) && pathKey(s.cwd) === pathKey(r.cwd) ? { name: s.name } : null };
        direct.add(tid);
        directItems.set(tid, entry);
        items.push(entry);
      } else continue;
      used.add(k);
    }
    if (items.length) sections.push({ id, name, items });
  }
  const groups = object(layout.groups);
  const sectionOrder = new Set([...list(layout.order), ...Object.keys(groups).map(k => 'custom:' + k)]);
  const pins = [...list(layout.mixed), ...list(layout.pinOrder).map(k => THREAD + k), ...list(layout.pinProjects)];
  if (!sectionOrder.has('pinned')) section('pinned', '置顶', pins);
  for (const k of sectionOrder) {
    if (k === 'pinned') section('pinned', '置顶', pins);
    if (typeof k !== 'string' || !k.startsWith('custom:')) continue;
    const h = k.slice(7);
    if (Object.hasOwn(groups, h)) section(idFor(k), title(groups[h]?.name, '未命名分区'), layout.itemLists?.[h]);
  }
  section('projects', projectsLabel || (sections.length ? '未分组项目' : '项目'), [...projects.keys()]);
  const other = new Map();
  function fallback(k) {
    const p = available.get(k);
    if (!p) return;
    if (!other.has(k)) other.set(k, { id: idFor('path:' + k), name: title(p.name, path.basename(p.path) || '工作目录'),
      roots: [p.path], active: !!p.active, sessionCount: 0 });
    return other.get(k);
  }
  function locate(id, cwd) {
    const v = assignment[id];
    if (v?.projectKind === 'local' && projects.has(PROJECT + v.projectId)) return projects.get(PROJECT + v.projectId);
    const k = pathKey(cwd);
    return (!loose.has(id) && owners.get(k)) || fallback(k);
  }
  for (const p of paths) if (!owners.has(pathKey(p.path))) fallback(pathKey(p.path));
  for (const row of rows) {
    if (direct.has(row.id) || !available.has(pathKey(row.cwd))) continue;
    const item = locate(row.id, row.cwd);
    if (!buckets.has(item.id)) buckets.set(item.id, []);
    buckets.get(item.id).push(row);
    item.sessionCount++;
  }
  for (const s of sessions) {
    if (s.archivedAt || !isProjectPath(s.cwd)) continue;
    const id = currentThread(s);
    const item = directItems.get(id) || locate(id, s.cwd);
    if (item) (item.sessions ??= []).push(s.name);
  }
  if (other.size) sections.push({ id: 'other', name: sections.length ? '其他历史目录' : '项目', items: [...other.values()] });
  for (const group of sections) {
    const names = new Map();
    for (const p of group.items) {
      if (!p.roots) continue;
      if (!buckets.has(p.id)) buckets.set(p.id, []);
      if (!names.has(p.name)) names.set(p.name, []);
      names.get(p.name).push(p);
    }
    for (const dup of names.values()) if (dup.length > 1) dup.forEach((p,i) => { p.name += ' · ' + (i + 1); });
  }
  return { sections, buckets };
}
module.exports = { readDesktop, organize };
