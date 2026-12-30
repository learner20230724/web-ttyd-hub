import { shallowRef } from 'vue'
import { hubUrl } from './base.mjs'

// One document always represents one device. Do not persist its catalog in
// browser storage or share it between device routes.
export const directory = shallowRef([])
let pending
export function loadDirectory() {
  if (pending) return pending
  pending = fetch(hubUrl('/api/sessions/projects?view=tree'), {
    cache: 'no-store', signal: AbortSignal.timeout(20000)
  }).then(async response => {
    if (!response.ok) throw new Error('项目列表读取失败，请刷新')
    const data = await response.json()
    if (data.error) throw new Error(data.error)
    if (Array.isArray(data.sections)) return directory.value = data.sections
    // Some devices can still be running the previous version during a rolling update.
    const items = (data.projects || []).map(p => ({ ...p, id: p.path, roots: [p.path], legacy: true }))
    return directory.value = items.length ? [{ id: 'projects', name: '项目', items }] : []
  }).finally(() => { pending = null })
  return pending
}

// Ordered by desktop section and project. Keep Hub pins first, and keep the
// existing manual session order within each project.
export function sessionGroups(sections, sessions, pinned) {
  if (!sections.length) return []
  const taken = new Set()
  const groups = []
  function take(names) {
    const wanted = new Set(names)
    const rows = sessions.filter(s => wanted.has(s.name) && !taken.has(s.name))
    for (const s of rows) taken.add(s.name)
    return rows
  }
  const dock = take(sessions.filter(s => pinned(s.name)).map(s => s.name))
  if (dock.length) groups.push({ id: 'hub-pinned', name: 'Hub 置顶', items: [{ id: 'pins', rows: dock }] })
  for (const section of sections) {
    const items = []
    for (const item of section.items) {
      const rows = take(item.sessions || (item.legacy ? sessions.filter(s => s.cwd === item.path).map(s => s.name) : []))
      if (rows.length) items.push({ id: item.id, name: item.name, rows })
    }
    if (items.length) groups.push({ id: section.id, name: section.name, items })
  }
  if (!groups.some(g => g.id !== 'hub-pinned')) return []
  const rest = sessions.filter(s => !taken.has(s.name))
  if (rest.length) groups.push({ id: 'rest', name: '其他会话', items: [{ id: 'unsorted', rows: rest }] })
  return groups
}
