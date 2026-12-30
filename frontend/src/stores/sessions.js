import { createStateOrder } from '../utils/state-order.mjs'
import { pageHidden, receiveVisibility } from '../utils/page-visibility.mjs'
import { hubUrl, remotePage } from '../utils/base.mjs'
import { pruneContent } from '../utils/session-content.mjs'
import { defineStore } from 'pinia'
import { ref, computed, onScopeDispose, watch } from 'vue'
import { LAYOUT_KEY, normalizeLayout, orderedSessions, moveSession } from '../utils/session-layout.mjs'
import { activityState as classifyActivity, activityPresentation } from '../utils/activity.mjs'
import { createSessionSync } from '../utils/session-sync.mjs'
import { loadMetadata, saveMetadata, scopedStorageKey } from '../utils/session-metadata.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'

export const useSessionStore = defineStore('sessions', () => {
  const order = createStateOrder()
  const diagnostics = []
  const record = (event, detail = {}) => { diagnostics.push({ at: Date.now(), event, ...detail }); if (diagnostics.length > 200) diagnostics.shift() }
  const diagnosticView = () => ({ build: typeof __HUB_BUILD__ === 'undefined' ? 'test' : __HUB_BUILD__, epoch: order.epoch, events: diagnostics.slice() })
  window.ttydDiagnostics = diagnosticView
  onScopeDispose(() => { if (window.ttydDiagnostics === diagnosticView) delete window.ttydDiagnostics })
  const updateAvailable = ref(false)
  // Signed web assets may be live while a busy Hub still reports the previous
  // server revision. Check the actual entry once before offering a reload.
  let checkedBuild
  async function checkUpdate(build) {
    if (remotePage || !build || build === 'unknown' || typeof __HUB_BUILD__ === 'undefined' || checkedBuild === build) return
    checkedBuild = build
    updateAvailable.value = false
    if (build === __HUB_BUILD__) return
    const script = document.querySelector('script[type="module"][src]')?.getAttribute('src')
    if (!script) return
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    try {
      const response = await fetch(hubUrl('/'), { cache: 'no-store', redirect: 'error', signal: controller.signal })
      if (!response.ok) return
      const entry = (await response.text()).match(/<script[^>]*type="module"[^>]*src="([^"]+)"/)?.[1]
      if (checkedBuild === build && entry) updateAvailable.value = entry !== script
    } catch { /* Keep the current workspace usable if the page cannot be verified. */ }
    finally { clearTimeout(timer) }
  }
  const clock = ref(Date.now())
  const checked = new Map()
  const stale = session => cachedSnapshot.value || (checked.has(session.name) && clock.value - checked.get(session.name) > 20000)
  const cached = loadMetadata()
  const sessions = ref(cached?.sessions || [])
  const cachedSnapshot = ref(Boolean(cached))
  const connectionIssue = ref(Boolean(cached))
  const readKey = scopedStorageKey('web-ttyd-hub.read.v1')
  const readRevisionKey = scopedStorageKey('web-ttyd-hub.read-revisions.v1')
  const layoutKey = scopedStorageKey(LAYOUT_KEY)
  const read = ref(cached?.read || {})
  const readRevisions = ref(cached?.readRevisions || {})
  if (!cached) try { read.value = JSON.parse(localStorage.getItem(readKey)) || {} } catch {}
  if (!cached) try { readRevisions.value = JSON.parse(localStorage.getItem(readRevisionKey)) || {} } catch {}
  let readGuard = null
  function setReadGuard(guard) {
    readGuard = guard
    return () => { if (readGuard === guard) readGuard = null }
  }
  function markRead() {
    if (pageHidden() || !document.hasFocus() || connectionIssue.value) return
    const session = sessions.value.find(s => s.name === current.value)
    if (session && stale(session)) return
    const state = session && classifyActivity(session, read.value, readRevisions.value)
    // Keep old history read on upgrade. Once its current version really reaches
    // the reader, replace the legacy wildcard so a later final can be unread.
    const bindRenderedLegacy = state === 'idle' && session.status === 'running' && session.activity?.available !== false &&
      !session.activity?.error && session.activity?.completed && session.activity.contentRevision &&
      read.value[session.name] === session.activity.completed && !readRevisions.value[session.name]
    if (session && !session.archivedAt && (state === 'unread' || bindRenderedLegacy) && readGuard?.(session)) {
      if (sync.enabled) {
        sync.enqueue({ type: 'read', name: session.name, createdAt: session.createdAt, completed: session.activity.completed,
          ...(session.activity.contentRevision ? { contentRevision: session.activity.contentRevision } : {}) })
        return
      }
      read.value[session.name] = session.activity.completed
      if (session.activity.contentRevision) readRevisions.value[session.name] = session.activity.contentRevision
      else delete readRevisions.value[session.name]
      try {
        localStorage.setItem(readKey, JSON.stringify(read.value))
        localStorage.setItem(readRevisionKey, JSON.stringify(readRevisions.value))
      } catch {}
      // Promote once per newly read completion. Status and pin groups still take
      // priority, and later refreshes must not undo the user's manual ordering.
      if (!bindRenderedLegacy && !layout.value.manual) saveLayout({ ...layout.value, order: [session.name, ...layout.value.order.filter(name => name !== session.name)] })
    }
  }
  function activityState(session) {
    const display = session.activity?.available === false && session.lastKnownActivity ? { ...session, activity: session.lastKnownActivity } : session
    return classifyActivity(display, read.value, readRevisions.value)
  }
  const activityStatus = session => {
    const display = session.activity?.available === false && session.lastKnownActivity ? { ...session, activity: session.lastKnownActivity } : session
    const status = activityPresentation(display, read.value, false, readRevisions.value)
    return stale(session) || connectionIssue.value || session.activity?.available === false ? { ...status, ...(session.activity?.available === false ? { state: 'unknown' } : {}), stale: true, label: `${status.label} · 待同步` } : status
  }
  document.addEventListener('visibilitychange', markRead)
  window.addEventListener('focus', markRead)
  onScopeDispose(() => { document.removeEventListener('visibilitychange', markRead); window.removeEventListener('focus', markRead) })
  const shells = ref(cached?.shells || [])
  const platform = ref(cached?.platform || '')
  const selectionKey = scopedStorageKey('web-ttyd-hub.last-session.v1')
  let savedSelection = cached?.selection
  try { savedSelection = JSON.parse(localStorage.getItem(selectionKey)) || savedSelection } catch {}
  const current = ref(cached?.sessions.find(s => s.name === savedSelection?.name &&
    s.createdAt === savedSelection?.createdAt && !s.archivedAt)?.name || null)
  const loaded = ref(Boolean(cached))
  let restoreSelection = true
  let metadataTimer = null, lastShared = null, hasConfirmedList = Boolean(cached)
  function persistMetadata() {
    clearTimeout(metadataTimer); metadataTimer = null
    if (!hasConfirmedList) return
    const confirmedRead = lastShared ? Object.fromEntries(sessions.value.filter(s => lastShared.read?.[s.name]?.createdAt === s.createdAt)
      .map(s => [s.name, lastShared.read[s.name].completed])) : cachedSnapshot.value && cached ? cached.read : read.value
    const confirmedReadRevisions = lastShared ? Object.fromEntries(sessions.value.filter(s => lastShared.read?.[s.name]?.createdAt === s.createdAt && lastShared.read[s.name].contentRevision)
      .map(s => [s.name, lastShared.read[s.name].contentRevision])) : cachedSnapshot.value && cached ? cached.readRevisions : readRevisions.value
    const confirmedLayout = lastShared ? normalizeLayout(lastShared.layout) : cachedSnapshot.value && cached ? cached.layout : layout.value
    const selected = sessions.value.find(s => s.name === current.value && !s.archivedAt)
    saveMetadata({ sessions: sessions.value, read: confirmedRead, readRevisions: confirmedReadRevisions, layout: confirmedLayout,
      shells: shells.value, platform: platform.value,
      selection: selected ? { name: selected.name, createdAt: selected.createdAt } : null })
  }
  function scheduleMetadata() {
    if (!metadataTimer) metadataTimer = setTimeout(persistMetadata, 500)
  }
  function rememberSelection(session) {
    savedSelection = session && !session.archivedAt ? { name: session.name, createdAt: session.createdAt || null } : null
    try {
      if (session && !session.archivedAt) {
        localStorage.setItem(selectionKey, JSON.stringify(savedSelection))
      } else localStorage.removeItem(selectionKey)
    } catch {} // Storage restrictions must not prevent opening a terminal.
    scheduleMetadata()
  }
  watch([current, sessions], markRead)
  const layout = ref(normalizeLayout(cached?.layout))
  const layoutError = ref('')
  if (!cached) try { layout.value = normalizeLayout(JSON.parse(localStorage.getItem(layoutKey))) } catch {}
  const sync = createSessionSync({
    sessions: () => sessions.value, legacyRead: cached ? {} : { ...read.value }, legacyReadRevisions: cached ? {} : { ...readRevisions.value }, legacyLayout: layout.value,
    preview: cached ? { layout: cached.layout, read: Object.fromEntries(cached.sessions.filter(s => cached.read[s.name])
      .map(s => [s.name, { createdAt: s.createdAt, completed: cached.read[s.name],
        ...(cached.readRevisions?.[s.name] ? { contentRevision: cached.readRevisions[s.name] } : {}) }])) } : null,
    confirmed: value => { lastShared = value; scheduleMetadata() },
    apply: value => {
      read.value = value.read; readRevisions.value = value.readRevisions || {}; layout.value = value.layout
      try {
        localStorage.setItem(readKey, JSON.stringify(value.read))
        localStorage.setItem(readRevisionKey, JSON.stringify(readRevisions.value))
        localStorage.setItem(layoutKey, JSON.stringify(value.layout))
      } catch {} // Confirmed shared state is durable even when local storage is unavailable.
      scheduleMetadata()
    },
    error: message => { layoutError.value = message },
    refresh: () => refreshVisible(),
  })
  onScopeDispose(() => sync.dispose())
  const sortedSessions = computed(() => orderedSessions(sessions.value.filter(s => !s.archivedAt), layout.value, activityState))
  const archivedSessions = computed(() => sessions.value.filter(s => s.archivedAt).sort((a,b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt)))
  const otherSessions = computed(() => sortedSessions.value.filter(s => s.name !== current.value))
  const countsStale = computed(() => connectionIssue.value || otherSessions.value.some(s => stale(s) || s.activity?.available === false))
  const unreadSessions = computed(() => otherSessions.value.filter(s => activityState(s) === 'unread'))
  const unreadCount = computed(() => unreadSessions.value.length)
  const otherWorkers = computed(() => otherSessions.value.filter(s => activityState(s) === 'busy'))
  const workingCount = computed(() => otherWorkers.value.length)
  const hasLiveWorker = computed(() => !connectionIssue.value && otherWorkers.value.some(s => !stale(s) && s.activity?.available !== false))
  const isPinned = name => layout.value.pinned.includes(name)
  function saveLayout(value) {
    layout.value = value
    try {
      localStorage.setItem(layoutKey, JSON.stringify(value))
      layoutError.value = ''
    } catch {
      layoutError.value = '无法保存排列，刷新后可能丢失。请允许浏览器存储。'
    }
    scheduleMetadata()
  }
  function togglePin(name) {
    const session = sessions.value.find(s => s.name === name)
    if ((sync.enabled || cachedSnapshot.value) && session) {
      sync.enqueue({ type: 'pin', name, createdAt: session.createdAt, pinned: !isPinned(name) })
      return
    }
    const pinned = isPinned(name) ? layout.value.pinned.filter(x => x !== name) : [...layout.value.pinned, name]
    saveLayout({ ...layout.value, order: [name, ...sortedSessions.value.map(s => s.name).filter(x => x !== name)], pinned })
  }
  function reorderSession(name, target, after) {
    if (sync.enabled || cachedSnapshot.value) {
      const session = sessions.value.find(s => s.name === name), other = sessions.value.find(s => s.name === target)
      if (session && other) sync.enqueue({ type: 'move', name, createdAt: session.createdAt,
        target, targetCreatedAt: other.createdAt, after: !!after })
      return
    }
    saveLayout(moveSession(sessions.value, layout.value, name, target, after, activityState))
  }
  function moveByKeyboard(name, direction, peers = sortedSessions.value) {
    const group = peers.filter(s => isPinned(s.name) === isPinned(name))
    const target = group[group.findIndex(s => s.name === name) + direction]
    if (target) reorderSession(name, target.name, direction > 0)
  }
  function syncLayout(event) {
    if (sync.enabled) return
    if (event.key !== layoutKey && event.key !== null) return
    try { layout.value = normalizeLayout(JSON.parse(event.newValue)) } catch {}
    scheduleMetadata()
  }
  window.addEventListener('storage', syncLayout)
  onScopeDispose(() => window.removeEventListener('storage', syncLayout))
  let lastNotification = Date.now(), probeAt = 0
  let ws = null
  let reconnectTimer = null
  let reconnectDelay = 1000

  let listRequest = null, refreshPending = false, activitySequence = 0
  const liveActivity = new Map()
  function receiveShared(value) {
    const accepted = sync.receive(value)
    if (accepted) scheduleMetadata()
    return accepted
  }
  function receiveActivity(value) {
    const session = sessions.value.find(s => s.name === value?.name && s.createdAt === value.createdAt)
    if (!session || !value.activity || typeof value.activity !== 'object') return false
    if (!order.accepts(value, session)) { record('state-rejected'); return false }
    const threadId = Object.hasOwn(value, 'codexThreadId') ? value.codexThreadId : session.codexThreadId
    const identityChanged = threadId !== session.codexThreadId
    checked.set(value.name, Date.now()); record('state', { revision: value.activityRevision })
    liveActivity.set(value.name, { sequence: ++activitySequence, createdAt: value.createdAt, codexThreadId: threadId, activity: value.activity, stateEpoch: value.stateEpoch, activityRevision: value.activityRevision })
    // The notification already contains the authoritative state. A second HTTP
    // round trip adds latency and can stall behind an unrelated list request.
    sessions.value = sessions.value.map(s => s === session ? { ...s, codexThreadId: threadId, lastKnownActivity: value.activity.available === false ? identityChanged ? null : s.lastKnownActivity || s.activity : value.activity, activity: value.activity, stateEpoch: value.stateEpoch || s.stateEpoch, activityRevision: value.activityRevision ?? s.activityRevision, verifiedAt: value.verifiedAt || Date.now() } : s)
    // One fresh event cannot validate every other session restored from disk.
    if (!remotePage && !cachedSnapshot.value) connectionIssue.value = false
    scheduleMetadata()
    return true
  }
  const receiveBodyState = event => receiveActivity(event.detail)
  window.addEventListener('hub:state', receiveBodyState)
  onScopeDispose(() => window.removeEventListener('hub:state', receiveBodyState))
  function receiveList(data) {
    const nextEpoch = data.stateEpoch || data.sessions.find(s => s.stateEpoch)?.stateEpoch
    if (!order.confirm(nextEpoch)) { record('retired-snapshot'); return false }
    checkUpdate(data.build)
    record('snapshot', { epoch: nextEpoch })
    data.sessions = data.sessions.map(s => {
      const current = sessions.value.find(x => x.name === s.name && x.createdAt === s.createdAt && (x.codexThreadId || x.resumeThreadId || '') === (s.codexThreadId || s.resumeThreadId || ''))
      s = { ...s, lastKnownActivity: s.activity?.available === false ? current?.lastKnownActivity || current?.activity : s.activity }
      return current?.stateEpoch && current.stateEpoch === s.stateEpoch && current.activityRevision > s.activityRevision ? { ...s, activity: current.activity, activityRevision: current.activityRevision } : s
    })
    for (const s of data.sessions) checked.set(s.name, Date.now())
    const selected = sessions.value.find(s => s.name === current.value)
    cachedSnapshot.value = false
    connectionIssue.value = false
    hasConfirmedList = true
    void pruneContent(data.sessions)
    sessions.value = data.sessions
    receiveShared(data.shared)
    if (restoreSelection) {
      let saved = savedSelection
      try { saved = JSON.parse(localStorage.getItem(selectionKey)) } catch {}
      // A failed request must not discard selection or attach to a replacement.
      const previous = data.sessions.find(s => s.name === saved?.name &&
        (s.createdAt || null) === saved?.createdAt && !s.archivedAt)
      select(previous?.name || null)
    } else if (current.value && !data.sessions.some(s => s.name === current.value && !s.archivedAt &&
      (!selected || (s.createdAt || null) === (selected.createdAt || null)))) select(null)
    loaded.value = true
    if (remotePage && !receivedShells) fetchShells().catch(() => {})
    scheduleMetadata()
  }
  function receiveSnapshot(data) {
    if (!Array.isArray(data?.sessions)) return false
    if (!order.confirm(data.stateEpoch || data.sessions.find(s => s.stateEpoch)?.stateEpoch)) return false
    // The opening snapshot supersedes all HTTP work issued before reconnecting.
    // It also recovers events sent while the new socket was being established.
    listRequest?.abort(); listRequest = null; refreshPending = false
    liveActivity.clear(); activitySequence++
    receiveList(data)
    return true
  }
  async function fetchSessions() {
    listRequest?.abort()
    const request = new AbortController()
    listRequest = request
    const timeout = setTimeout(() => request.abort(), 10000)
    const activityAtStart = activitySequence
    try {
      const res = await untilAbort(fetch(hubUrl('/api/sessions'), { signal: request.signal, cache: 'no-store' }), request.signal)
      if (!res.ok) throw new Error('无法读取会话列表')
      const data = await untilAbort(res.json(), request.signal)
      if (!Array.isArray(data.sessions)) throw new Error('会话列表格式无效')
      if (listRequest !== request || request.signal.aborted) return
      data.sessions = data.sessions.map(session => {
        const event = liveActivity.get(session.name)
        return event && event.sequence > activityAtStart && event.createdAt === session.createdAt && (!event.stateEpoch || event.stateEpoch === session.stateEpoch)
          ? { ...session, codexThreadId: event.codexThreadId, activity: event.activity, stateEpoch: event.stateEpoch || session.stateEpoch, activityRevision: event.activityRevision ?? session.activityRevision } : session
      })
      for (const [name, event] of liveActivity) if (event.sequence <= activityAtStart ||
        !data.sessions.some(s => s.name === name && s.createdAt === event.createdAt)) liveActivity.delete(name)
      receiveList(data)
    } catch (error) {
      // Reconnect/snapshot intentionally replaces this read; callers of a
      // successful rename/create must not receive a spurious cancellation error.
      if (listRequest !== request) return
      // A failed HTTP read cannot invalidate states from an open notification
      // connection. Mark disconnected only when both transports are unavailable.
      record('list-failed')
      if (remotePage || (activitySequence === activityAtStart && (ws?.readyState !== 1 || Date.now() - lastNotification > 20000))) connectionIssue.value = true
      throw error
    } finally {
      clearTimeout(timeout)
      if (listRequest === request) {
        listRequest = null
        if (refreshPending) { refreshPending = false; refreshVisible() }
      }
    }
  }

  let loadingShells = false, receivedShells = false
  async function fetchShells() {
    if (loadingShells) return
    loadingShells = true
    try { await loadShells() } finally { loadingShells = false }
  }
  async function loadShells() {
    const res = await fetch(hubUrl('/api/sessions/shells'))
    if (!res.ok) throw new Error('无法读取终端类型')
    const data = await res.json()
    if (!Array.isArray(data.shells)) throw new Error('终端类型格式无效')
    receivedShells = true
    shells.value = data.shells
    platform.value = data.platform || ''
    scheduleMetadata()
  }

  async function mutation(path, method, body, name) {
    const selected = name && sessions.value.find(s => s.name === name)
    if (name && !selected) throw new Error('会话已更换，请重新读取')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const res = await untilAbort(fetch(hubUrl('/api/sessions' + path), { method, signal: controller.signal,
        headers: { 'Content-Type': 'application/json', ...(selected ? { 'X-TTYD-Generation': selected.createdAt || '', 'X-TTYD-Thread': selected.codexThreadId || selected.resumeThreadId || '' } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), controller.signal)
      const data = await untilAbort(res.json(), controller.signal)
      if (!res.ok) throw new Error(data.error || '操作失败')
      return data
    } catch (error) {
      if (controller.signal.aborted) throw new Error('操作确认超时，请刷新确认结果')
      throw error
    } finally { clearTimeout(timer) }
  }
  async function createSession(name, shell, cwd, resumeThreadId) {
    const session = await mutation('', 'POST', { name, shell, ...(cwd ? { cwd } : {}), ...(resumeThreadId ? { resumeThreadId } : {}) })
    restoreSelection = false; current.value = session.name; rememberSelection(session)
    await fetchSessions()
  }
  async function renameSession(name, displayName) {
    await mutation('/' + encodeURIComponent(name), 'PATCH', { name: displayName }, name); await fetchSessions()
  }
  async function stopSession(name) {
    await mutation('/' + encodeURIComponent(name) + '/stop', 'POST', undefined, name); await fetchSessions()
  }
  async function restartSession(name) {
    await mutation('/' + encodeURIComponent(name) + '/restart', 'POST', undefined, name); await fetchSessions()
  }
  async function removeSession(name, permanent = false) {
    await mutation('/' + encodeURIComponent(name) + (permanent ? '/permanent' : ''), 'DELETE', undefined, name)
    if (current.value === name) select(null)
    await fetchSessions()
  }
  async function restoreSession(name) {
    await mutation('/' + encodeURIComponent(name) + '/restore', 'POST', undefined, name); await fetchSessions()
  }

  function select(name) {
    restoreSelection = false
    current.value = name
    rememberSelection(sessions.value.find(s => s.name === name))
    markRead()
  }

  function selectNextUnread() {
    if (connectionIssue.value) return
    const next = unreadSessions.value[0]
    if (next) select(next.name)
  }

  function selectNextWorking() {
    if (connectionIssue.value) return
    // Advance from the current worker before wrapping; choosing the first
    // other worker each time would bounce between two and miss later ones.
    const working = sortedSessions.value.filter(s => activityState(s) === 'busy')
    const index = working.findIndex(s => s.name === current.value)
    const next = working[index + 1] || working[0]
    if (next && next.name !== current.value) select(next.name)
  }

  let reader
  function watchAnswer(session, receive) {
    const active = { name: session.name, generation: session.createdAt, threadId: session.codexThreadId, receive }
    reader = active
    sendReader()
    return () => {
      if (reader === active) { reader = null; sendReader() }
    }
  }
  function sendReader() {
    if (ws?.readyState === 1) ws.send(JSON.stringify({ event: 'answer:watch', data: reader || null }))
  }
  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    try { ws = new WebSocket(`${proto}://${location.host}${hubUrl('/ws')}`) }
    catch {
      // WebViews may reject a socket before any close event can be delivered.
      // Keep the HTTP startup/reconciliation path and the page usable.
      scheduleReconnect()
      return
    }

    ws.onmessage = event => {
      lastNotification = Date.now(); probeAt = 0
      try {
        const message = JSON.parse(event.data)
        if (message.event === 'pong') return
        if (message.event === 'answer:delta') {
          const d = message.data
          if (reader && reader.name === d.name && reader.generation === d.generation &&
              reader.threadId === d.threadId) reader.receive(d)
          return
        }
        if (message.event === 'session:snapshot' && receiveSnapshot(message.data)) return
        if (message.event === 'session:activity' && receiveActivity(message.data)) return
        if (message.event === 'session:sync' && receiveShared(message.data)) return
      } catch { /* A malformed notification falls back to a full reconciliation. */ }
      refreshVisible(true)
    }

    ws.onopen = () => {
      if (reader) sendReader()
      reconnectDelay = 1000
      lastNotification = Date.now(); probeAt = 0
      // Recover completions that happened while a phone's connection was asleep.
      // Reuse the HTTP read already in progress: flapping notification sockets
      // must not repeatedly abort a slow initial list and starve its first load.
      refreshVisible()
    }

    ws.onclose = () => {
      // A failed notification channel does not invalidate a successful HTTP
      // snapshot. Let that independent authoritative read decide freshness.
      refreshVisible()
      scheduleReconnect()
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectWs()
      reconnectDelay = Math.min(reconnectDelay * 2, 30000)
    }, reconnectDelay)
  }

  const offline = () => { connectionIssue.value = true }
  function init() {
    if (refreshTimer) return
    fetchSessions().catch(() => {})
    fetchShells().catch(() => {})
    connectWs()
    refreshTimer = setInterval(refreshVisible, 5000)
    if (remotePage) window.addEventListener('offline', offline)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    window.addEventListener('focus', resume)
    window.addEventListener('hub:visibility', resume)
    window.addEventListener('pageshow', resumePage)
  }

  // Phones can suspend a WebSocket without delivering close. Refresh on return
  // and periodically reconcile, even when no activity notification arrives.
  const refreshVisible = (fresh = false) => {
    clock.value = Date.now()
    if (pageHidden()) return
    if (ws?.readyState === 1) {
      if (probeAt && Date.now() - probeAt >= 5000) { record('notification-timeout'); ws.close(); probeAt = 0 }
      else if (!probeAt && Date.now() - lastNotification >= 15000) { probeAt = Date.now(); ws.send(JSON.stringify({ event: 'ping', data: probeAt })) }
    }
    if (listRequest && !fresh) { refreshPending = true; return }
    refreshPending = false
    fetchSessions().catch(() => {})
  }
  const resume = event => {
    receiveVisibility(event)
    if (pageHidden()) { persistMetadata(); return }
    refreshVisible(true)
    sync.retry()
    // WebViews can keep an OPEN socket whose network connection died in the
    // background. A fresh connection must not depend on its missing close event.
    clearTimeout(reconnectTimer); reconnectTimer = null
    if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; ws.close() }
    connectWs()
  }
  // A restored browser page or Android WebView can return to the foreground
  // without changing pageHidden(). Neither path should need a terminal input.
  const resumePage = event => { if (event.persisted) resume(event) }
  let refreshTimer
  onScopeDispose(() => {
    persistMetadata()
    clearInterval(refreshTimer); clearTimeout(reconnectTimer)
    listRequest?.abort(); listRequest = null
    if (ws) { ws.onclose = null; ws.close() }
    if (remotePage) window.removeEventListener('offline', offline)
    document.removeEventListener('visibilitychange', resume)
    window.removeEventListener('online', resume)
    window.removeEventListener('focus', resume); window.removeEventListener('hub:visibility', resume)
    window.removeEventListener('pageshow', resumePage)
  })
  window.addEventListener('pagehide', persistMetadata)
  onScopeDispose(() => window.removeEventListener('pagehide', persistMetadata))

  async function create({ command, name, cwd, resumeThreadId }) {
    return createSession(name || null, command || null, cwd, resumeThreadId)
  }

  return {
    sessions,
    updateAvailable,
    readRevisions,
    activityState,
    activityStatus,
    setReadGuard,
    watchAnswer,
    markRead,
    connectionIssue,
    cachedSnapshot,
    sortedSessions,
    archivedSessions,
    unreadCount,
    countsStale,
    hasLiveWorker,
    workingCount,
    selectNextUnread,
    selectNextWorking,
    restoreSession,
    layoutError,
    isPinned,
    togglePin,
    reorderSession,
    moveByKeyboard,
    shells,
    platform,
    current,
    loaded,
    init,
    fetchSessions,
    createSession,
    create,
    renameSession,
    stopSession,
    restartSession,
    removeSession,
    select
  }
})
