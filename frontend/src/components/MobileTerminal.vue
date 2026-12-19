<script setup>
import { pageHidden, receiveVisibility } from '../utils/page-visibility.mjs'
import fileLimits from '../../../shared/file-limits.json'
import { pageOwnsPaste } from '../utils/page-paste.mjs'
import { draftKey, sameDraft, loadDrafts, persistDrafts } from '../utils/session-drafts.mjs'
import { scopedStorageKey } from '../utils/session-metadata.mjs'
import { hubUrl } from '../utils/base.mjs'

import { ref, shallowRef, markRaw, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { contentKey, peekContent, loadContent, fetchContent } from '../utils/session-content.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'
import { inputKind, receiptCandidates, reconcileInputs } from '../utils/input-receipts.mjs'
import { renderMarkdown, vAnswerMarkdown } from '../utils/markdown.mjs'
import { extendReply, reconcileReply } from '../utils/answer-stream.mjs'
import { terminalSegments } from '../utils/terminal-tables.mjs'
import { ansiToRuns } from '../utils/ansi.mjs'
import { useSessionStore } from '../stores/sessions'
import ActivityBadge from './ActivityBadge.vue'
import CodexQuestions from './CodexQuestions.vue'
import FilePicker from './FilePicker.vue'
import ImageAttachments from './ImageAttachments.vue'
import MessageImages from './MessageImages.vue'
import PendingMessages from './PendingMessages.vue'
import TranscriptReader from './TranscriptReader.vue'
import { transcriptKey } from '../utils/transcript-cache.mjs'
const emit = defineEmits(['show-execution', 'show-terminal'])
const props = defineProps({ active: Boolean, desktop: Boolean, positions: { type: Map, required: true }, navigationOpen: Boolean, showExecution: Boolean, suspended: Boolean, refreshTrigger: Number, readingVisible: { type: Boolean, default: true }, fontSize: { type: Number, default: 16 } })
const store = useSessionStore()
const session = computed(() => store.sessions.find(s => s.name === store.current))
const status = computed(() => session.value ? store.activityStatus(session.value) : null)
const now = ref(Date.now())
let lastHidden = pageHidden()
const elapsedTimer = setInterval(() => {
  if (!props.active) return
  now.value = Date.now()
  // Some WebViews change visibility after the initial read was skipped without
  // delivering visibilitychange. Reuse the clock to recover that missed read.
  if (pageHidden() !== lastHidden) {
    // Replace a list request suspended during startup too; otherwise cached
    // metadata can keep the reader gated until that old request times out.
    if (!pageHidden()) void store.fetchSessions().catch(() => {})
    resumeReading()
  }
  // WebViews can lose a one-shot timer across suspension. The existing clock
  // independently checks the read deadline; new input must never be the retry.
  if (!pageHidden() && !store.cachedSnapshot && session.value && !readingInFlight &&
      Date.now() >= nextReadAt) void refresh()
}, 1000)
const elapsed = computed(() => {
  if (!session.value?.activity?.busy || store.connectionIssue) return ''
  const start = Date.parse(session.value.activity.startedAt)
  if (!Number.isFinite(start)) return ''
  const seconds = Math.max(0, Math.floor((now.value - start) / 1000))
  return seconds < 60 ? `${seconds} 秒` : seconds < 3600 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`
})
const content = shallowRef({}), error = ref(''), draft = ref(''), sending = ref(false), more = ref(false)
const answerStartedAt = ref(Date.now())
const codex = computed(() => session.value?.shell === 'codex' || session.value?.activity?.detected || Boolean(session.value?.codexThreadId))
const codexAnswer = computed(() => !props.showExecution && codex.value)
const showTranscript = computed(() => props.showExecution && codex.value && session.value?.status === 'stopped')
const readerView = computed(() => props.showExecution ? 'full' : 'answer')
const transcript = ref(null)
const answerData = computed(() => Array.isArray(content.value.messages) ? content.value : null)
const answerUnavailable = computed(() => codexAnswer.value && (content.value.sourceState === 'unavailable' || !Array.isArray(answerData.value?.messages)))
const answerPlaceholder = computed(() => !answerUnavailable.value ? '此会话还没有回答。' : store.cachedSnapshot
  ? '此视图暂无本地缓存，联网后自动加载。' :
  error.value ? '暂时无法读取回答，正在自动重试。' : Object.keys(content.value).length
    ? '正在同步…' : now.value - answerStartedAt.value >= 10000
      ? '正在同步…' : '正在读取回答…')
const questionPending = ref(false)
const pane = ref(null), composerInput = ref(null), follow = ref(true)
const imagePicker = ref(null), imageUploading = ref(false), imageDrafts = ref({})
const fileDrafts = ref({})
const uploadingName = ref('')
let uploadRequest = null
const attachmentKey = computed(() => draftKey(session.value))
const attachments = computed({ get: () => imageDrafts.value[attachmentKey.value] || [], set: value => { imageDrafts.value[attachmentKey.value] = value } })
const files = computed(() => fileDrafts.value[attachmentKey.value] || [])
const pickerGeneration = ref(0)
watch(attachmentKey, (key, previous) => {
  if (sameDraft(previous, key)) return
  pickerGeneration.value++
  imageUploading.value = false
  uploadRequest?.abort()
  uploadRequest = null
  uploadingName.value = ''
}, { flush: 'sync' })
async function uploadFiles(selected) {
  const current = session.value, identity = attachmentKey.value
  if (!current || !canAttach.value || current.status !== 'running' || store.cachedSnapshot || sending.value) return false
  const name = current.name
  if (uploadRequest) { inputErrors.value[name] = '文件正在上传，请稍后再添加'; return false }
  if (files.value.length + selected.length > fileLimits.maxFiles) { inputErrors.value[name] = `一次最多添加 ${fileLimits.maxFiles} 个文件`; return false }
  if (selected.some(file => file.size > fileLimits.maxSizeMiB * 1024 * 1024)) { inputErrors.value[name] = `单个文件最大 ${fileLimits.maxSizeMiB} MB`; return false }
  const request = new AbortController()
  uploadRequest = request
  delete inputErrors.value[name]
  try {
    for (const file of selected) {
      uploadingName.value = file.name
      const timer = setTimeout(() => request.abort(), 300000)
      try {
        const query = new URLSearchParams({ name: file.name })
        const response = await untilAbort(fetch(hubUrl(`/api/sessions/${encodeURIComponent(name)}/files?${query}`), {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-TTYD-Generation': current.createdAt || '',
            'X-TTYD-Thread': current.codexThreadId || current.resumeThreadId || '' }, body: file, signal: request.signal
        }), request.signal)
        const result = await untilAbort(response.json(), request.signal)
        if (!response.ok) throw new Error(result.error || '文件上传失败')
        if (uploadRequest !== request || !sameDraft(identity, attachmentKey.value)) return
        fileDrafts.value[attachmentKey.value] = [...files.value, result]
      } finally { clearTimeout(timer) }
    }
    return true
  } catch (error) {
    if (!disposed && uploadRequest === request) inputErrors.value[name] = request.signal.aborted ? '文件上传超时，请重选文件' : error.message
  } finally {
    if (uploadRequest === request) { uploadingName.value = ''; uploadRequest = null }
  }
}
async function composeFiles(documents, images = []) {
  const identity = attachmentKey.value
  if (await uploadFiles(documents) && images.length && !disposed && sameDraft(identity, attachmentKey.value)) {
    await imagePicker.value?.addFiles(images)
  }
}
defineExpose({ composeFiles })
const canAttach = computed(() => session.value?.shell === 'codex' || session.value?.activity?.detected)
const menuInput = ref(null)
function preparePasteMenu(event) {
  const target = menuInput.value
  if (!target || !composerInput.value || store.cachedSnapshot || sending.value ||
      window.getSelection()?.toString() || event.target.closest('button, a, img, input, textarea, [contenteditable]')) return
  // The browser offers its native Paste menu only over an editable hit target.
  target.style.left = Math.max(0, Math.min(event.clientX - 5, document.documentElement.clientWidth - 10)) + 'px'
  target.style.top = Math.max(0, Math.min(event.clientY - 5, document.documentElement.clientHeight - 10)) + 'px'
  target.hidden = false
  target.focus({ preventScroll: true })
}
function insertDraftText(text) {
  const input = composerInput.value
  if (!input) return
  input.setRangeText(text.replace(/\r\n?/g, '\n'), input.selectionStart, input.selectionEnd, 'end')
  draft.value = input.value
  input.focus({ preventScroll: true })
}
// Native paste also arrives on the document when focus stays on a reply or the sidebar.
function pasteIntoComposer(event) {
  const input = composerInput.value
  if (!input || !props.readingVisible || store.cachedSnapshot || sending.value ||
      !pageOwnsPaste(event, input, menuInput.value)) return
  if (imagePicker.value?.paste(event)) { input.focus({ preventScroll: true }); return }
  if (event.target === input) return // Let the browser insert text at the caret, with native undo.
  const text = event.clipboardData?.getData('text/plain')
  if (!text) return
  event.preventDefault()
  insertDraftText(text)
}
window.addEventListener('paste', pasteIntoComposer)
const drafts = loadDrafts()
let activeDraftKey = ''
function saveDraft() {
  if (!activeDraftKey) return
  const images = imageDrafts.value[activeDraftKey] || []
  const files = fileDrafts.value[activeDraftKey] || []
  if (draft.value || images.length || files.length) drafts.set(activeDraftKey, { text: draft.value, images, files })
  else drafts.delete(activeDraftKey)
  persistDrafts(drafts)
}
watch([draft, imageDrafts, fileDrafts], saveDraft, { deep: true, flush: 'sync' })
watch(attachmentKey, key => {
  saveDraft()
  // Codex may publish its first thread ID while the user is already typing.
  const current = session.value
  const unbound = current && JSON.stringify([current.name, current.createdAt || '', ''])
  if (current?.codexThreadId && drafts.has(unbound) && !drafts.has(key)) {
    drafts.set(key, drafts.get(unbound))
    drafts.delete(unbound)
    persistDrafts(drafts)
  }
  activeDraftKey = ''
  draft.value = drafts.get(key)?.text || ''
  imageDrafts.value[key] = drafts.get(key)?.images || []
  fileDrafts.value[key] = drafts.get(key)?.files || []
  activeDraftKey = key; more.value = false
}, { immediate: true, flush: 'sync' })
window.addEventListener('pagehide', saveDraft)
const pendingBySession = ref({})
const inputNotices = ref({})
const inputErrors = ref({})
let inputRequest = null
const transcriptIds = new Map()
let inputGenerations = new Map()
// Once the terminal accepts a prompt the text leaves the draft. Keep that
// receipt in this tab until the conversation catches up, including a reload.
const receiptsKey = scopedStorageKey('web-ttyd-hub.pending.v1')
function savePending() {
  const rows = []
  for (const [name, key] of inputGenerations) {
    const delivered = pendingBySession.value[name]?.filter(item => item.status === 'delivered')
    if (delivered?.length) rows.push([name, key, delivered])
  }
  try {
    if (rows.length) sessionStorage.setItem(receiptsKey, JSON.stringify(rows))
    else sessionStorage.removeItem(receiptsKey)
  } catch { /* Storage is optional. Keep the active tab's in-memory receipts. */ }
}
watch(() => store.sessions.map(s => [s.name, draftKey(s)]), entries => {
  const next = new Map(entries)
  if (!inputGenerations.size && next.size) {
    try {
      for (const [name, key, items] of JSON.parse(sessionStorage.getItem(receiptsKey) || '[]')) {
        if (sameDraft(key, next.get(name)) && Array.isArray(items)) pendingBySession.value[name] = items
      }
    } catch { /* Missing or expired tab data. */ }
  }
  let changed = false
  for (const [name, generation] of inputGenerations) {
    if (generation !== next.get(name) && pendingBySession.value[name]?.length) changed = true
    if (sameDraft(generation, next.get(name))) continue
    transcriptIds.delete(name)
    delete pendingBySession.value[name]; delete inputNotices.value[name]; delete inputErrors.value[name]
    // Drafts are restored separately using the full conversation identity.
  }
  inputGenerations = next
  if (changed) savePending()
}, { immediate: true, flush: 'sync' })
const pendingMessages = computed(() => pendingBySession.value[store.current] || [])
const inputError = computed(() => inputErrors.value[store.current] || '')
const inputNotice = computed(() => {
  const notice = inputNotices.value[store.current]
  return notice?.expiresAt > now.value ? notice.text : ''
})
function reconcilePending(name, data) {
  const pending = pendingBySession.value[name]
  if (pending?.length) {
    pendingBySession.value[name] = reconcileInputs(pending, data)
    if (pendingBySession.value[name].length !== pending.length) savePending()
  }
  const receipts = receiptCandidates(data)
  transcriptIds.set(name, receipts.map(m => m.id))
  // A second device may have submitted this shared terminal draft.
  if (session.value?.name === name && attachments.value.some(item => item.inTerminal)) {
    const remaining = attachments.value.filter(item => !item.inTerminal || !receipts.some(message =>
      Date.parse(message.timestamp) >= Date.parse(item.insertedAt) && message.images?.some(image => image.id === item.id)))
    if (remaining.length !== attachments.value.length) attachments.value = remaining
  }
}
function dismissPending(id) {
  pendingBySession.value[store.current] = pendingMessages.value.filter(item => item.id !== id)
  savePending()
}
const renderedMessages = new Map(), renderedOutput = new WeakMap()
const earlierMessages = shallowRef([]), earlierAvailable = ref(null), loadingEarlier = ref(false)
async function loadEarlier() {
  if (loadingEarlier.value || !session.value) return
  const selected = session.value, key = visibleKey, token = epoch
  const before = (earlierMessages.value[0] || answerData.value?.messages?.[0])?.id
  if (!before) return
  const request = new AbortController(), timeout = setTimeout(() => request.abort(), 15000)
  loadingEarlier.value = true
  try {
    const res = await untilAbort(fetch(hubUrl(`/api/sessions/${encodeURIComponent(selected.name)}/mobile?before=${encodeURIComponent(before)}`), {
      signal: request.signal, cache: 'no-store', headers: { 'X-TTYD-Generation': selected.createdAt || '', 'X-TTYD-Thread': selected.codexThreadId || selected.resumeThreadId || '' }
    }), request.signal)
    const data = await untilAbort(res.json(), request.signal)
    if (!res.ok) throw new Error(data.error)
    if (key !== visibleKey || token !== epoch) return
    const height = pane.value?.scrollHeight || 0, top = pane.value?.scrollTop || 0
    const stayAtLatest = follow.value && atLatest() && top > 64
    follow.value = stayAtLatest
    earlierMessages.value = [...data.messages, ...earlierMessages.value]
    earlierAvailable.value = data.hasEarlier
    await nextTick()
    if (token === epoch && pane.value) {
      pane.value.scrollTop = stayAtLatest ? pane.value.scrollHeight : top + pane.value.scrollHeight - height
      savePosition()
    }
  } catch (e) { if (key === visibleKey && token === epoch) error.value = e.message }
  finally { clearTimeout(timeout); loadingEarlier.value = false }
}
const recordedMessages = computed(() => [...new Map([...earlierMessages.value, ...(answerData.value?.messages || [])].map(m => [m.id, m])).values()].map(m => {
  const key = `${m.role}:${m.id}`
  const old = renderedMessages.get(key)
  if (old?.text === m.text && old?.phase === m.phase && old?.completion === m.completion && JSON.stringify(old?.images) === JSON.stringify(m.images)) return old
  const rendered = markRaw({ ...m, html: renderMarkdown(m.text) })
  renderedMessages.set(key, rendered)
  if (renderedMessages.size > 1200) renderedMessages.delete(renderedMessages.keys().next().value)
  return rendered
}))
const liveReply = shallowRef(null)
const preview = computed(() => {
  const reply = liveReply.value
  if (!reply?.text) return null
  return { id: reply.key, replyKey: reply.key, role: 'assistant', phase: 'final_answer',
    live: true, interrupted: reply.interrupted, text: reply.text }
})
const messages = computed(() => preview.value ? [...recordedMessages.value, preview.value] : recordedMessages.value)
watch([() => props.active, codexAnswer, () => session.value?.name, () => session.value?.createdAt,
  () => session.value?.codexThreadId, () => store.cachedSnapshot, () => props.suspended], (_, __, cleanup) => {
  if (!props.active || !codexAnswer.value || !session.value?.codexThreadId || store.cachedSnapshot || props.suspended) return
  cleanup(store.watchAnswer(session.value, frame => {
    liveReply.value = extendReply(liveReply.value, frame, answerData.value)
  }))
}, { immediate: true })
watch(liveReply, async () => {
  // The Markdown directive reconciles its children in Vue's updated hook.
  await nextTick()
  if (liveReply.value && follow.value && pane.value && !window.getSelection()?.toString()) {
    pane.value.scrollTop = pane.value.scrollHeight
  }
})
const outputSegments = computed(() => {
  const data = content.value
  if (!renderedOutput.has(data)) renderedOutput.set(data, markRaw(terminalSegments(data.ansi || data.text || '').map(s => s.type === 'text' ? { ...s, runs: ansiToRuns(s.text) } : s)))
  return renderedOutput.get(data)
})
let readingInFlight = false, nextReadAt = Infinity
let timer, disposed = false, epoch = 0, refreshSequence = 0, visibleKey = null, switching = false, quickRefreshUntil = 0
let measuredPane = null, measuredWidth = 0, measuredHeight = 0
function rememberReadingSize(element) {
  measuredPane = element; measuredWidth = element.clientWidth; measuredHeight = element.clientHeight
}
function atLatest() {
  const element = pane.value
  // DOM heights are integers but trackpad scrollTop can be fractional.
  // Once the reader moves up, an incoming reply must not pull them back.
  return element && element.scrollHeight - element.scrollTop - element.clientHeight <= 1
}
function alignReading() {
  const element = pane.value
  if (!props.active || !element || disposed) return
  rememberReadingSize(element)
  if (follow.value && !window.getSelection()?.toString()) element.scrollTop = element.scrollHeight
  store.markRead()
}
const readingResize = typeof ResizeObserver === 'function' ? new ResizeObserver(alignReading) : null
watch(pane, (element, previous) => {
  if (previous) readingResize?.unobserve(previous)
  if (element) { rememberReadingSize(element); readingResize?.observe(element) }
}, { flush: 'post' })
function contentBehind(displayed, activity = {}) {
  return Boolean(activity.completed && displayed?.completed !== activity.completed ||
    activity.contentRevision && displayed?.contentRevision !== activity.contentRevision)
}
// Selection and a completion notification are not proof that the reply was seen.
// The content snapshot carries the completion it actually includes.
const canMarkRead = selected => props.readingVisible && (showTranscript.value
  ? transcript.value?.hasRead(selected.activity)
  : !liveReply.value && follow.value && atLatest() &&
  (!codexAnswer.value || Array.isArray(answerData.value?.messages)) &&
  visibleKey === contentKey(selected, readerView.value) &&
  (codexAnswer.value ? answerData.value?.completed : content.value.completed) === selected.activity?.completed &&
  !contentBehind(codexAnswer.value ? answerData.value : content.value, selected.activity))
watch(() => props.active, (active, _, cleanup) => {
  if (active) cleanup(store.setReadGuard(canMarkRead))
}, { immediate: true, flush: 'sync' })
watch(() => props.suspended, paused => { if (!paused) void refresh(epoch, true) })
watch(() => props.readingVisible, () => store.markRead(), { flush: 'post' })
function nearHistoryStart() {
  if (props.desktop && !switching && !props.showExecution && pane.value?.scrollTop <= 64 &&
      (earlierAvailable.value ?? answerData.value?.hasEarlier)) void loadEarlier()
}
function savePosition() {
  if (!visibleKey || !pane.value) return
  props.positions.set(visibleKey, { top: pane.value.scrollTop, follow: follow.value,
    history: props.desktop && !follow.value && earlierMessages.value.length ? earlierMessages.value : undefined,
    hasEarlier: earlierAvailable.value })
}
function scrolled() {
  const p = pane.value
  if (!props.active || !p || switching) return
  const resized = measuredPane !== p || measuredWidth !== p.clientWidth || measuredHeight !== p.clientHeight
  if (resized) rememberReadingSize(p)
  // A viewport/keyboard resize is not an instruction to stop following the
  // latest reply. Keep deliberate history reading separate from layout shifts.
  if (resized && follow.value) { alignReading(); return }
  follow.value = Boolean(atLatest())
  savePosition()
  if (!follow.value) nearHistoryStart()
  if (follow.value) store.markRead()
}
function selectedText() {
  const selection = window.getSelection()
  if (follow.value && selection?.toString() && pane.value?.contains(selection.anchorNode)) {
    follow.value = false
    savePosition()
  }
}
document.addEventListener('selectionchange', selectedText)
async function bottom() {
  const selection = window.getSelection()
  if (selection && pane.value?.contains(selection.anchorNode)) selection.removeAllRanges()
  follow.value = true; await nextTick(); if (pane.value) pane.value.scrollTop = pane.value.scrollHeight; store.markRead()
}
async function display(entry, first = false) {
  if (!entry || entry.key !== visibleKey) return
  if (entry.data === content.value) return
  // When the server's recent window advances, keep its displaced rows under a reader
  // who has scrolled up. The older-page cursor must stay contiguous with the live tail.
  const previous = answerData.value?.messages
  if (props.desktop && previous?.length && entry.data.messages?.length &&
      (!follow.value || earlierMessages.value.length)) {
    const overlap = previous.findIndex(message => message.id === entry.data.messages[0].id)
    if (overlap > 0 && !follow.value) earlierMessages.value = [...earlierMessages.value, ...previous.slice(0, overlap)]
    if (overlap < 0 || (overlap > 0 && follow.value)) { earlierMessages.value = []; earlierAvailable.value = null }
  }
  liveReply.value = codexAnswer.value ? reconcileReply(liveReply.value, entry.data) : null
  content.value = markRaw(entry.data)
  const key = visibleKey
  await nextTick()
  if (key !== visibleKey || !pane.value) return
  const position = props.positions.get(key)
  if (first && position && !position.follow) pane.value.scrollTop = position.top
  else if (follow.value && !window.getSelection()?.toString()) pane.value.scrollTop = pane.value.scrollHeight
  store.markRead()
}
function refreshDelay() {
  const activity = session.value?.activity || {}
  // Readable cache can still be an earlier turn or a partial reply. A completed
  // lamp is not proof that the answer displayed has reached that snapshot.
  const displayed = showTranscript.value ? transcript.value?.head : codexAnswer.value ? answerData.value : content.value
  return activity.busy || activity.available === false || activity.phase === 'unknown' || answerUnavailable.value ||
    contentBehind(displayed, activity) || error.value || pendingMessages.value.length || sending.value || questionPending.value || Date.now() < quickRefreshUntil ? 1200 : 5000
}
async function refresh(token = epoch, fresh = false) {
  if (!props.active || disposed || token !== epoch || props.suspended) return
  clearTimeout(timer)
  const selected = session.value, view = readerView.value
  // A cached name may now belong to a replacement session on the server. Keep
  // disk readable, but wait for the authoritative list before requesting data.
  if (!selected || pageHidden() || store.cachedSnapshot) return
  const sequence = ++refreshSequence
  readingInFlight = true
  const current = () => !disposed && token === epoch && sequence === refreshSequence
  try {
    if (showTranscript.value) {
      await nextTick()
      if (!current()) return
      await transcript.value?.refresh(fresh)
    } else {
      const entry = await fetchContent(selected, view, { fresh })
      if (!current()) return
      if (view === 'answer') reconcilePending(selected.name, entry.data)
      await display(entry)
    }
    if (!current()) return
    error.value = ''
    if (view !== 'answer' && pendingMessages.value.length) {
      void fetchContent(selected, 'answer').then(answer => { if (token === epoch) reconcilePending(selected.name, answer.data) }).catch(() => {})
    }
  } catch (e) {
    if (current()) error.value = Object.keys(content.value).length ? '正在显示缓存，暂时无法更新。' : e.message
  } finally {
    if (current()) {
      readingInFlight = false
      nextReadAt = Date.now() + refreshDelay()
      if (!pageHidden() && !store.cachedSnapshot) { clearTimeout(timer); timer = setTimeout(() => refresh(token), refreshDelay()) }
    }
  }
}
function resumeReading(event) {
  receiveVisibility(event)
  lastHidden = pageHidden()
  if (!lastHidden) { alignReading(); void refresh(epoch, true) }
  else clearTimeout(timer)
}
function restoredPage(event) { if (event.persisted) resumeReading() }
document.addEventListener('visibilitychange', resumeReading)
window.addEventListener('online', resumeReading)
window.addEventListener('focus', resumeReading)
window.addEventListener('hub:visibility', resumeReading)
window.addEventListener('pageshow', restoredPage)
watch(() => [store.current, session.value?.activity?.phase, session.value?.activity?.busy,
  session.value?.activity?.completed, session.value?.activity?.available, session.value?.activity?.contentRevision], (value, previous) => {
  // Progress notifications share the active read so a slow response can render.
  // A newly completed turn still replaces an older in-flight progress request.
  if (value[0] === previous?.[0] && value.slice(1).some((item, index) => item !== previous[index + 1])) void refresh(epoch, Boolean(value[3] && value[3] !== previous[3]))
})
watch([() => store.current, readerView, () => props.active, () => session.value?.createdAt, () => store.cachedSnapshot, () => props.refreshTrigger, () => session.value?.codexThreadId || session.value?.resumeThreadId], async ([name, view]) => {
  savePosition()
  const token = ++epoch, selected = session.value
  liveReply.value = null
  clearTimeout(timer); readingInFlight = false; nextReadAt = Date.now(); error.value = ''; answerStartedAt.value = Date.now(); switching = true
  if (!props.active) {
    visibleKey = null
    content.value = {}
    switching = false
    return
  }
  const nextKey = selected ? contentKey(selected, view) : null
  if (visibleKey !== nextKey) {
    const saved = props.positions.get(nextKey)
    earlierMessages.value = saved?.history || []
    earlierAvailable.value = saved?.history ? saved.hasEarlier : null
  }
  visibleKey = nextKey
  follow.value = props.positions.get(visibleKey)?.follow ?? true
  const cached = selected && !showTranscript.value ? peekContent(selected, view) : null
  content.value = {} // A different session must never display the previous session's text.
  if (cached) {
    if (view === 'answer') reconcilePending(name, cached.data)
    await display(cached, true)
  }
  if (disposed || token !== epoch) return
  if (!selected) { switching = false; return }
  // Disk reads run independently of the network, so unavailable browser storage
  // cannot hold up a fresh response. The unseen view only warms from local disk;
  // downloading full terminal logs waits until the user actually opens them.
  if (!cached && !showTranscript.value) void loadContent(selected, view).then(stored => {
    if (!stored || token !== epoch) return
    if (view === 'answer') reconcilePending(name, stored.data)
    return display(stored, true)
  })
  const other = view === 'answer' ? 'full' : 'answer'
  if ((other === 'answer' || !codex.value) && !peekContent(selected, other)) void loadContent(selected, other).then(entry => {
    if (entry && token === epoch && other === 'answer') reconcilePending(name, entry.data)
  }).catch(() => {})
  if (!store.cachedSnapshot) void refresh(token, true)
  if (token === epoch) { await nextTick(); switching = false }
}, { immediate: true })
watch(() => props.fontSize, async () => { if (follow.value && !showTranscript.value) await bottom() })
function composerEnter(event) {
  if (event.shiftKey || event.isComposing || event.target.composing || event.keyCode === 229) return
  // Touchscreen laptops and phones with a keyboard also report a physical Enter key.
  if (!props.desktop && event.code !== 'Enter' && event.code !== 'NumpadEnter') return
  event.preventDefault()
  if (event.repeat) return
  const input = event.target, text = input.value, view = props.showExecution, identity = attachmentKey.value
  if (imagePicker.value?.deferEnter(() => {
    if (input === composerInput.value && input.value === text && sameDraft(identity, attachmentKey.value) &&
        props.showExecution === view && (props.readingVisible || !props.active) && session.value?.status === 'running') void send()
  })) return
  void send()
}
async function send(key = 'Enter', withText = true) {
  if (props.suspended || sending.value || imageUploading.value || uploadRequest || !session.value || store.cachedSnapshot) return
  // Vue postpones v-model updates during IME composition; send the visible text.
  const name = session.value.name, text = withText ? (composerInput.value?.value ?? draft.value) : ''
  const generation = session.value.createdAt || '', identity = draftKey(session.value), threadId = session.value.codexThreadId || session.value.resumeThreadId || null
  const sentImages = withText ? attachments.value.slice() : []
  const sentFiles = withText ? files.value.slice() : []
  const receiptText = [text, ...sentFiles.map(file => '附件：' + file.name)].filter(Boolean).join('\n')
  const uninserted = sentImages.filter(image => !image.inTerminal)
  const sameSession = () => sameDraft(identity, inputGenerations.get(name))
  const kind = sentFiles.length ? 'prompt' : inputKind(text, session.value)
  if (withText) draft.value = text
  sending.value = true; error.value = ''
  quickRefreshUntil = Date.now() + 10000
  delete inputNotices.value[name]
  delete inputErrors.value[name]
  const pending = (receiptText || sentImages.length) && key === 'Enter' && kind === 'prompt' ? { id: `${Date.now()}-${Math.random()}`, text: receiptText, images: sentImages, codex: true, threadId, sentAt: Date.now(), status: 'sending', before: transcriptIds.get(name) || [] } : null
  if (pending) {
    pendingBySession.value[name] = [...(pendingBySession.value[name] || []), pending]
    await bottom()
  }
  if (disposed || !sameSession()) { sending.value = false; return }
  const request = new AbortController()
  inputRequest = request
  let timedOut = false
  const confirmationTimeout = setTimeout(() => { timedOut = true; request.abort() }, 10000)
  try {
    const res = await untilAbort(fetch(hubUrl(`/api/sessions/${encodeURIComponent(name)}/input`), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TTYD-Generation': generation, 'X-TTYD-Thread': threadId || '' }, body: JSON.stringify({ text, key, ...(sentFiles.length ? { files: sentFiles.map(file => file.id) } : {}), ...(uninserted.length ? { images: uninserted.map(image => image.id) } : {}) }), signal: request.signal }), request.signal)
    const data = await untilAbort(res.json(), request.signal); if (!res.ok) throw new Error(data.error)
    if (disposed || !sameSession()) return
    if (pending) {
      const item = pendingBySession.value[name]?.find(item => item.id === pending.id)
      if (item) {
        item.status = 'delivered'
        item.receivedAfter = data.receivedAfter
        item.threadId = data.threadId || threadId
        savePending()
      }
    } else if (receiptText) inputNotices.value[name] = { text: key ? '已发送到终端' : '已输入终端，尚未按回车', expiresAt: Date.now() + 4000 }
    if (withText) {
      const imageKey = inputGenerations.get(name)
      delete fileDrafts.value[imageKey]
      delete imageDrafts.value[imageKey]
      drafts.delete(imageKey)
      if (draft.value && draft.value !== text && store.current === name) drafts.set(imageKey, { text: draft.value, images: [], files: [] })
      persistDrafts(drafts)
      if (store.current === name && draft.value === text) {
        draft.value = ''
        // Vue intentionally skips DOM writes during composition. Clear only
        // the submitted value so a later compositionend cannot restore it.
        if (composerInput.value?.value === text) composerInput.value.value = ''
      }
    }
    if (props.active && store.current === name) {
      if (text && kind === 'command' && codex.value) emit('show-terminal')
      else if (text && kind === 'command') emit('show-execution', true)
      else { await bottom(); refresh() }
    }
  } catch (e) {
    if (disposed || !sameSession()) return
    const item = pending && pendingBySession.value[name]?.find(item => item.id === pending.id)
    const message = timedOut
      ? '发送确认超时，终端可能已收到。请先查看全文，确认后再决定是否重发。'
      : `未确认发送成功，请先查看全文，再决定是否重发：${e.message}`
    if (item) { item.status = 'uncertain'; item.error = message }
    else inputErrors.value[name] = message
  }
  finally {
    clearTimeout(confirmationTimeout)
    if (inputRequest === request) inputRequest = null
    sending.value = false
  }
}
onBeforeUnmount(() => {
  document.removeEventListener('selectionchange', selectedText)
  window.removeEventListener('paste', pasteIntoComposer)
  uploadRequest?.abort()
  savePosition()
  saveDraft(); window.removeEventListener('pagehide', saveDraft)
  disposed = true; epoch++; clearTimeout(timer); clearInterval(elapsedTimer)
  readingResize?.disconnect()
  inputRequest?.abort()
  document.removeEventListener('visibilitychange', resumeReading); window.removeEventListener('online', resumeReading)
  window.removeEventListener('focus', resumeReading); window.removeEventListener('hub:visibility', resumeReading); window.removeEventListener('pageshow', restoredPage)
})
</script>
<template>
  <section v-if="active || imageUploading || uploadingName" v-show="active" class="mobile-terminal" :class="{ 'desktop-reader': desktop }" :style="{ '--reading-size': `${fontSize}px` }">
    <div v-if="navigationOpen" id="mobile-navigation" class="mobile-navigation" role="group" aria-label="终端方向键、回车、组合键和 ESC">
      <button v-for="key in ['Up', 'Down', 'Left', 'Right', 'Enter', 'S-Left', 'Escape']" :key="key" type="button" :class="{ 'wide-key': ['Enter', 'S-Left', 'Escape'].includes(key) }"
        :aria-label="{Up:'方向键上', Down:'方向键下', Left:'方向键左', Right:'方向键右', Enter:'终端回车', 'S-Left':'Shift 加左方向键', Escape:'终端 ESC'}[key]"
        :disabled="sending || store.cachedSnapshot || session?.status !== 'running'" @click="send(key, false)">{{ {Up:'↑', Down:'↓', Left:'←', Right:'→', Enter:'↵ 回车', 'S-Left':'Shift+←', Escape:'ESC'}[key] }}</button>
    </div>
    <template v-if="session">
      <div class="mobile-session-header" :data-activity-state="status.state">
        <div class="mobile-title-row">
          <div class="mobile-session-title" :title="session.displayName || session.name">{{ session.displayName || session.name }}</div>
          <ActivityBadge  class="inline-status" :status="status" :title="elapsed ? `${status.detail}（本轮已运行 ${elapsed}）` : status.detail" />
          <span v-if="elapsed" class="elapsed">已运行 {{ elapsed }}</span>
          <button v-if="!desktop && codex && session.status === 'running'" class="mobile-live" type="button" aria-label="实时终端"
            @click="emit('show-terminal')">实时终端</button>
          <FilePicker v-if="canAttach && session.status === 'running'" :key="'files' + attachmentKey" compact :session="session" :busy="Boolean(uploadingName)" :disabled="sending || store.cachedSnapshot" @select="uploadFiles" />
          <ImageAttachments v-if="canAttach && session.status === 'running'" compact insert-into-terminal :paste-documents="uploadFiles" preview-target=".mobile-image-drafts" ref="imagePicker" :key="pickerGeneration" v-model="attachments" :session="session" :disabled="sending || store.cachedSnapshot" @busy="imageUploading = $event" @error="inputErrors[session.name] = $event" />
        </div>
        <!-- Unavailable status stays in the title row; it needs no separate action or reading space. -->
        <div v-if="['waiting', 'error', 'interrupted'].includes(status.state) && !(status.state === 'waiting' && questionPending)" class="status-guidance" :class="status.state">
          <p>{{ status.state === 'waiting' ? '按 Codex 提示选择或跳过。' : status.detail }}</p>
          <button v-if="status.state === 'waiting'" type="button" @click="emit('show-terminal')">进入实时终端</button>
          <button v-else-if="!showExecution" type="button" @click="emit('show-execution', false)">查看全文 <span aria-hidden="true">↗</span></button>
        </div>
      </div>
      <textarea v-if="desktop && !showExecution && session.status === 'running'" ref="menuInput" hidden
        class="native-paste-target" tabindex="-1" aria-label="粘贴到消息输入框"
        @blur="$event.target.hidden = true" @keydown.esc.prevent="composerInput?.focus({preventScroll:true})"
        @input="insertDraftText($event.target.value); $event.target.value = ''"></textarea>
      <TranscriptReader v-if="showTranscript" :key="transcriptKey(session)" ref="transcript" :session="session"
        :positions="positions" :online="!store.cachedSnapshot && !suspended" @read="store.markRead()">
        <PendingMessages :pending-messages="pendingMessages" :session="session" @dismiss="dismissPending" @loaded="alignReading" />
      </TranscriptReader>
      <div v-else ref="pane" @mousedown.right="preparePasteMenu" @contextmenu="preparePasteMenu" :data-view="readerView" class="mobile-reading" @scroll.passive="scrolled" @wheel.passive="$event.deltaY < 0 && nearHistoryStart()"
        :data-content-revision="(codexAnswer ? answerData : content)?.contentRevision || null"
        :data-content-completed="(codexAnswer ? answerData : content)?.completed || null">
        <template v-if="!showExecution && messages.length">
          <button v-if="earlierAvailable ?? answerData?.hasEarlier" type="button" :disabled="loadingEarlier" @click="loadEarlier">{{ loadingEarlier ? '加载中…' : '加载更早消息' }}</button>
          <article v-for="message in messages" :key="message.replyKey || message.id" :class="['message', message.role]" :data-message-id="message.id">
            <div class="speaker">{{ message.role === 'user' ? '你' : message.phase === 'image' ? 'Codex · 图片' : message.phase === 'commentary' ? 'Codex · 工作进展' : message.interrupted ? 'Codex · 回复中断' : message.live ? 'Codex · 正在回复' : 'Codex · 回复' }}<span v-if="message.completion" class="completed-at">{{ message.completion }}</span></div>
            <div class="markdown" v-answer-markdown="message"></div>
            <MessageImages v-if="message.images?.length" :images="message.images" :session-name="session.name" :generation="session.createdAt" @loaded="alignReading" />
          </article>
        </template>
        <div v-else-if="showExecution || !codexAnswer" class="terminal-segments">
          <div v-if="content.truncated" class="speaker">最近 {{ content.historyLimit }} 行</div>
          <template v-for="(segment, index) in outputSegments" :key="index">
            <div v-if="segment.type === 'table'" class="terminal-table" role="region" aria-label="终端表格，可左右滑动" tabindex="0">
              <table><tbody><tr v-for="(row, r) in segment.rows" :key="r"><td v-for="(cell, c) in row" :key="c">{{ cell }}</td></tr></tbody></table>
            </div>
            <pre v-else class="mobile-output"><span v-for="(run, i) in segment.runs" :key="i" :style="run.style">{{ run.text }}</span></pre>
          </template>
        </div>
        <div v-if="codexAnswer && !messages.length" class="reading-placeholder answer-placeholder" role="status">
          <p>{{ answerPlaceholder }}</p>
        </div>

        <PendingMessages :pending-messages="pendingMessages" :session="session" @dismiss="dismissPending" @loaded="alignReading" />
        <div v-if="!codexAnswer && !Object.keys(content).length && !error" class="reading-placeholder" role="status">{{ store.cachedSnapshot ? '此视图暂无本地缓存，联网后自动加载。' : '正在加载会话…' }}</div>
      </div>

      <button v-if="!showTranscript && !follow" class="latest" @click="bottom">↓ 回到最新</button>
      <p v-if="inputError || (error && !answerUnavailable)" class="mobile-error" role="alert">{{ inputError || error }}</p>
      <CodexQuestions v-if="active && !store.cachedSnapshot && session.status === 'running' && session.activity?.detected" :session-name="session.name" @handled="refresh()" @pending="questionPending = $event" />
      <form v-if="session.status === 'running'" class="composer" @submit.prevent="send()">
        <div class="mobile-image-drafts"></div>
        <div v-if="files.length || uploadingName" class="file-drafts">
          <span v-for="file in files" :key="file.id" class="draft-file"><span :title="file.name">{{ file.name }}</span><button type="button" :aria-label="'移除文件 ' + file.name" :disabled="sending" @click="fileDrafts[attachmentKey] = files.filter(item => item.id !== file.id)">×</button></span>
          <span v-if="uploadingName" class="file-progress" role="status">正在上传 {{ uploadingName }}</span>
        </div>
        <p v-if="inputNotice" class="input-notice" role="status">{{ inputNotice }}</p>
        <div v-if="more" class="keys"><button v-for="key in ['Escape', 'Tab', 'C-c']" :key="key" type="button" :disabled="sending || store.cachedSnapshot" @click="send(key, false)">{{ {Escape:'Esc', Up:'↑', Down:'↓', Left:'←', Right:'→', Tab:'Tab', 'C-c':'中断'}[key] }}</button><button type="button" :disabled="sending || store.cachedSnapshot || uploadingName || (!draft && !files.length)" @click="send(null)">仅输入</button></div>
        <div class="compose-row"><button v-if="!desktop" type="button" class="extra" :aria-expanded="more" aria-label="终端按键" @click="more = !more">＋</button>
          <textarea ref="composerInput" v-model="draft" @keydown.enter="composerEnter" aria-label="消息输入" :placeholder="status.state === 'waiting' ? '输入回答或补充说明…' : session.activity?.busy ? '补充要求，或输入下一条消息…' : '输入消息，继续工作…'" rows="2" enterkeyhint="enter"></textarea>
          <button class="send" :disabled="sending || imageUploading || Boolean(uploadingName) || store.cachedSnapshot" type="submit">{{ sending ? '…' : draft || files.length || attachments.some(image => !image.inTerminal) ? '发送' : '回车' }}</button></div>
      </form>
    </template>
    <div v-else class="mobile-empty">从左上角选择会话，继续你的工作。</div>
  </section>
</template>
<style scoped>
.mobile-terminal { flex:1; min-width:0; min-height:0; display:flex; flex-direction:column; position:relative; background:#0e1420; color:#e5eaf2 }
.native-paste-target { position:fixed; width:10px; height:10px; padding:0; border:0; opacity:0; z-index:2; }
.desktop-reader .mobile-reading, .desktop-reader .composer {
  padding-inline: 16px;
}
.desktop-reader .mobile-reading { padding-block:24px; }
.desktop-reader .mobile-session-header { padding:8px 20px; }
.desktop-reader .composer { padding-block:12px; }
.desktop-reader .compose-row { align-items:stretch; }
.mobile-navigation { display:flex; gap:4px; padding:8px; border-bottom:1px solid #263143; flex-shrink:0; background:#131c2a; }
.mobile-navigation button { flex:1; min-width:0; padding:6px 4px; font-size:20px; }
.mobile-navigation button.wide-key { flex:1.6; font-size:13px; white-space:nowrap; }
@media (max-width:359px) {
  .mobile-navigation { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); }
  .mobile-navigation button:nth-child(6) { grid-column:span 2; }
}
.mobile-session-header { padding:5px 12px; border-bottom:1px solid #263143; background:#111a28; flex-shrink:0; }
.mobile-title-row { display:flex; align-items:center; gap:8px; min-width:0; }
.mobile-session-title { min-width:0; font-size:15px; font-weight:600; line-height:1.5; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.mobile-live { flex:none; min-height:32px; color:#9ad7ff; border:0; background:transparent; padding:4px; font-size:12px; cursor:pointer; }
.mobile-live[aria-current] { background:#19344b; }
.mobile-title-row > .file-picker { margin-left:auto; }
.file-drafts { display:flex; flex-wrap:wrap; align-items:center; gap:4px 8px; padding-bottom:6px; max-height:24vh; overflow:auto; }
.draft-file { display:inline-flex; align-items:center; gap:4px; max-width:100%; min-width:0; padding-left:8px; background:#25364b; border-radius:6px; font-size:13px; }
.draft-file > span, .file-progress { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.draft-file button { flex:none; min-width:32px; min-height:32px; padding:0; background:transparent; }
.file-progress { color:#a8bdd3; font-size:13px; }
.mobile-title-row > :deep(.image-attachments) { margin:0; flex-shrink:0; }
.mobile-image-drafts:empty { display:none; }
.inline-status { flex-shrink:0; white-space:nowrap; }
.inline-status.busy :deep(.activity-dot) { display:none; }
.elapsed { display:none; color:#98a9c0; font-size:11px; font-variant-numeric:tabular-nums; flex-shrink:0; white-space:nowrap; }
@media (min-width:600px) { .elapsed { display:inline; margin-left:auto; } }
.status-guidance { display:flex; align-items:center; gap:8px; margin-top:10px; padding:10px 12px; background:#1b2739; border-radius:10px; font-size:12px; line-height:1.6; color:#c1cede; }
.status-guidance.waiting { background:#342b19; color:#fde68a; }.status-guidance.error { background:#34202a; color:#fecdd3; }
.status-guidance p { flex:1; min-width:0; }.status-guidance button { flex-shrink:0; padding:6px 8px; font-size:12px; background:transparent; color:inherit; text-decoration:underline; }
.mobile-reading { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; padding:18px 16px; touch-action:pan-x pan-y pinch-zoom; }
.reading-placeholder { color:#98a9c0; font-size:14px; text-align:center; padding:24px 0; }
.answer-placeholder p { margin:0 0 12px; }.answer-placeholder button { color:#a9d7ff; background:transparent; text-decoration:underline; }
.message { margin:0 0 24px; line-height:1.75; font-size:var(--reading-size); overflow-wrap:anywhere; user-select:text }
.message.user { background:#1c2a40; border-radius:14px; padding:12px 14px; }
.speaker { color:#7dd3fc; font-size:12px; font-weight:600; margin-bottom:8px }
.completed-at { display:inline-block; margin-left:1em; font-weight:400; color:#aab8cb; font-variant-numeric:tabular-nums; }
.user .speaker { color:#c4b5fd }
.markdown :deep(p) { margin:0 0 12px; white-space:pre-wrap }
.markdown :deep(pre) { background:#060b13; padding:12px; border-radius:8px; overflow-x:auto; white-space:pre; font:calc(var(--reading-size) * .85)/1.6 monospace; margin:12px 0 }
.markdown :deep(code) { color:#a5e7d4; font-family:monospace }
.markdown :deep(strong) { color:#f8d58b }
.markdown :deep(a) { color:#7dd3fc; text-decoration:underline }
.markdown :deep(ul), .markdown :deep(ol) { padding-left:24px; margin:10px 0 }
.markdown :deep(h1), .markdown :deep(h2), .markdown :deep(h3) { font-size:calc(var(--reading-size) * 1.125); margin:18px 0 10px }
.markdown :deep(table) { display:block; max-width:100%; overflow-x:auto; border-collapse:collapse; touch-action:pan-x pan-y; margin:12px 0; }
.markdown :deep(td), .markdown :deep(th) { padding:8px 10px; border:1px solid #344259; min-width:5em; white-space:nowrap }
.desktop-reader .markdown :deep(table) { display:table; width:100%; overflow:visible; }
.desktop-reader .markdown :deep(th), .desktop-reader .markdown :deep(td) {
  min-width:0; white-space:normal; overflow-wrap:anywhere;
}
.terminal-table { max-width:100%; overflow-x:auto; margin:12px 0; touch-action:pan-x pan-y; font-size:var(--reading-size); }
.terminal-table table { border-collapse:collapse; min-width:100%; }
.terminal-table td { padding:8px 10px; border:1px solid #344259; white-space:nowrap; line-height:1.6; }
.terminal-table tr:first-child { background:#1c2a40; color:#7dd3fc; }
.mobile-output { margin:0; font:var(--reading-size)/1.65 monospace; white-space:pre-wrap; overflow-wrap:anywhere; user-select:text }
.composer { padding:10px 12px; padding-bottom:max(10px, env(safe-area-inset-bottom)); border-top:1px solid #263143; background:#131c2a; }
.compose-row { display:flex; gap:8px; align-items:center }
textarea { flex:1; min-width:0; resize:none; max-height:160px; font:16px/1.5 sans-serif; background:#1d293b; color:#f1f5f9; border:1px solid #40516b; border-radius:12px; padding:10px; }
button { min-height:44px; border:0; border-radius:10px; padding:8px 12px; background:#25364b; color:#e2e8f0; font-size:14px }
.send { background:#2563eb; color:white; } button:disabled { opacity:.55 }
.extra { padding:8px; font-size:22px }
.keys { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px }
.latest { position:absolute; right:16px; bottom:110px; box-shadow:0 3px 15px #0008 }
.mobile-error { padding:8px 16px; color:#fda4af; font-size:13px }
.input-notice { margin:0 0 6px; color:#98a9c0; font-size:12px; }
.mobile-empty { margin:auto; padding:20px; color:#94a3b8 }
@media (max-height: 550px) {
  .mobile-session-header { padding:4px 12px; }.status-guidance { padding:4px 8px; margin-top:4px; }
  .mobile-reading { padding:12px; }.composer { padding-top:6px; }
}
</style>
