// Unlike a terminal snapshot, a transcript is append-only and can outlive its Hub
// card. Store its text in ranges, atomically committing both ends with each write.
import { scopedStorageKey } from './session-metadata.mjs'

const databaseName = scopedStorageKey('ttyd-hub-transcripts-v1')
const GROUP_BYTES = 8 * 1024 * 1024
export const pageGroup = page => Math.floor(page.start / GROUP_BYTES)
export function transcriptGroups(pages) {
  let chars = 0, rows = 0
  for (const page of pages) { chars += page.chars; rows += page.rows }
  // Ordinary transcripts get one native scrollbar. Exceptionally long documents
  // page locally to stay within browser layout and mobile memory limits.
  return chars > 24 * 1024 * 1024 || rows > 200000 ? [...new Set(pages.map(pageGroup))] : []
}
let connection
function open() {
  if (!connection) connection = new Promise(resolve => {
    let request, expired = false
    const timer = setTimeout(() => { expired = true; resolve(null) }, 1500)
    function finish(db) { clearTimeout(timer); resolve(db) }
    try { request = indexedDB.open(databaseName, 1) } catch { finish(null); return }
    request.onupgradeneeded = () => {
      for (const name of ['heads', 'pages', 'sizes']) request.result.createObjectStore(name)
    }
    request.onsuccess = () => expired ? request.result.close() : finish(request.result)
    request.onblocked = request.onerror = () => finish(null)
  })
  return connection
}
const range = (key, group = null) => group == null ? IDBKeyRange.bound([key, 0], [key, Number.MAX_SAFE_INTEGER])
  : IDBKeyRange.bound([key, group * GROUP_BYTES], [key, (group + 1) * GROUP_BYTES], false, true)
export function transcriptKey(session) {
  const id = session.codexThreadId || session.resumeThreadId || session.id
  return JSON.stringify(id ? ['thread', session.cwd || '', id] : ['session', session.name, session.createdAt])
}
async function openSavedDatabase() {
  if (typeof indexedDB === 'undefined') return null
  let knownDatabase = false, timer
  const lookup = (async () => {
    try {
      const databases = await indexedDB.databases?.()
      if (databases) {
        knownDatabase = databases.some(db => db.name === databaseName)
        if (!knownDatabase) return null
      }
    } catch { /* Some browsers allow reading a database but not listing databases. */ }
    return open()
  })()
  // Wait for known local history. An unavailable catalog or an unresponsive
  // first open must still let a new reader get the current text promptly.
  const fallback = new Promise(resolve => { timer = setTimeout(() => resolve(knownDatabase ? lookup : null), 350) })
  return Promise.race([lookup, fallback]).finally(() => clearTimeout(timer))
}
export async function loadTranscript(key, section) {
  const db = await openSavedDatabase()
  if (!db) return null
  return new Promise(resolve => {
    const tx = db.transaction(['heads', 'sizes', 'pages'])
    const head = tx.objectStore('heads').get(key), sizes = tx.objectStore('sizes').getAll(range(key))
    let bodies
    sizes.onsuccess = () => {
      const groups = transcriptGroups(sizes.result)
      const group = groups.includes(section) ? section : groups.at(-1)
      bodies = tx.objectStore('pages').getAll(range(key, group))
    }
    tx.oncomplete = () => {
      if (!head.result) return resolve(null)
      const bodiesByStart = new Map(bodies.result.map(p => [p.start, p]))
      resolve({ head: head.result, pages: sizes.result.map(p => ({ ...p, ...bodiesByStart.get(p.start), onDisk: true })) })
    }
    tx.onabort = tx.onerror = () => resolve(null)
  })
}
export async function loadGroup(key, source, group) {
  const db = await open()
  if (!db) return []
  return new Promise(resolve => {
    const tx = db.transaction(['heads', 'pages'])
    const head = tx.objectStore('heads').get(key), pages = tx.objectStore('pages').getAll(range(key, group))
    tx.oncomplete = () => resolve(head.result?.source === source ? pages.result : [])
    tx.onerror = tx.onabort = () => resolve([])
  })
}
export async function storeTranscript(key, previous, head, page, direction) {
  const db = await open()
  if (!db) throw Error('Browser storage unavailable')
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['heads', 'pages', 'sizes'], 'readwrite')
    const heads = tx.objectStore('heads'), pages = tx.objectStore('pages'), sizes = tx.objectStore('sizes')
    const current = heads.get(key)
    let stored = false
    current.onsuccess = () => {
      const saved = current.result
      // Independent tabs can fill opposite ends; a stale same-end write cannot
      // roll a newer cursor back or attach a range to a different generation.
      if (saved && (saved.source !== previous?.source ||
          (direction !== 'after' && saved.before !== previous?.before) ||
          (direction !== 'before' && saved.after !== previous?.after))) return
      if (direction === 'initial') { pages.delete(range(key)); sizes.delete(range(key)) }
      if (page?.text) {
        const { start, text, records, chars, rows } = page
        pages.put({ start, text, records }, [key, start])
        sizes.put({ start, chars, rows }, [key, start])
      }
      const merged = direction === 'before' && saved ? { ...saved, before: head.before }
        : direction === 'after' && saved ? { ...head, before: saved.before } : head
      heads.put(merged, key)
      stored = true
    }
    tx.oncomplete = () => resolve(stored)
    tx.onerror = tx.onabort = () => reject(tx.error)
  })
}
