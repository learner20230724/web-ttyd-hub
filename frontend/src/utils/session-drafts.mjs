import { scopedStorageKey } from './session-metadata.mjs'
const storageKey = scopedStorageKey('web-ttyd-hub.drafts.v1')
export const draftKey = s => s ? JSON.stringify([s.name, s.createdAt || '', s.codexThreadId || s.resumeThreadId || '']) : ''
// A running pane can acquire its first thread while an upload or send is pending.
// Never carry work between two distinct threads or two incarnations of a pane.
export function sameDraft(previous, next) {
  if (previous === next) return true
  if (!previous || !next) return false
  const [name, created, thread] = JSON.parse(previous)
  const [newName, newCreated, newThread] = JSON.parse(next)
  return !thread && !!newThread && name === newName && created === newCreated
}
export function loadDrafts() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey))
    return new Map(Array.isArray(data) ? data.filter(([key, value]) => typeof key === 'string' && typeof value?.text === 'string' && Array.isArray(value.images)).slice(-100) : [])
  } catch { return new Map() }
}
export function persistDrafts(drafts) {
  try { localStorage.setItem(storageKey, JSON.stringify([...drafts].slice(-100))); return true } catch { return false }
}
