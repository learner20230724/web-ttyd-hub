<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import TranscriptPage from './TranscriptPage.vue'
import { findMatches, searchPattern } from '../utils/transcript-blocks.mjs'
import { hubUrl } from '../utils/base.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'
import { transcriptKey, transcriptGroups, pageGroup, loadTranscript, loadGroup, storeTranscript } from '../utils/transcript-cache.mjs'
import { pageHidden } from '../utils/page-visibility.mjs'

const props = defineProps({ session: { type: Object, required: true }, archival: Boolean, joined: Boolean, terminal: Object, active: { type: Boolean, default: true },
  online: { type: Boolean, default: true }, positions: Map })
const emit = defineEmits(['read', 'close', 'live-match'])
// The parent keys this component by thread. Disk state and responses belong to that mount alone.
const key = transcriptKey(props.session)
const pane = ref(null), head = shallowRef(null), pages = shallowRef([]), backfill = shallowRef(null)
const notice = ref(''), verified = ref(false), cacheFailed = ref(false)
const follow = ref(true), section = ref(null)
let stopped = false, revision = 0, reading, controller, olderController, retryTimer
let storageQueue = Promise.resolve()
const saved = props.positions?.get(key)
// Appends and replacement snapshots continue to sync for search. During a
// scroll, keep the same end of the document against the captured xterm rows.
const joinedPages = shallowRef(null)
const documentPages = computed(() => joinedPages.value || pages.value)
const groups = computed(() => transcriptGroups(documentPages.value))
const openingGroup = ref(false)
const groupIndex = computed(() => section.value === null ? groups.value.length - 1 : Math.max(0, groups.value.indexOf(section.value)))
const visible = computed(() => groups.value.length ? documentPages.value.filter(p => pageGroup(p) === groups.value[groupIndex.value]) : documentPages.value)
const query = ref(''), field = ref(null), total = ref(0), index = ref(0), searching = ref(false)
const match = shallowRef(null), incomplete = ref(false)
const onTerminal = computed(() => Boolean(match.value?.revealed))
const guiding = ref(false)
const guideText = computed(() => {
  if (!query.value) return '输入一段记得的文字，折叠的工具结果也能找到。'
  if (searching.value) return '正在查找…'
  if (!total.value) return '换一个短词，或等更早的记录加载完。'
  return total.value > 1 ? '点箭头切换匹配处。看完点「回到终端」继续输入。'
    : '已定位。点「回到终端」继续输入。'
})
watch(onTerminal, value => emit('live-match', value))
const hasPages = computed(() => pages.value.length > 0)
let results = [], sequence = 0, debounce
async function locate(number, token = ++sequence) {
  if (!total.value) return
  index.value = (number + total.value) % total.value
  const result = results.find(r => r.base + r.count > index.value)
  if (!result) return
  const { page, base } = result
  let text = page.text
  if (text === undefined) {
    const group = await loadGroup(key, head.value.source, pageGroup(page))
    if (token !== sequence || stopped) return
    text = group.find(p => p.start === page.start)?.text
  }
  if (!text) { incomplete.value = true; return }
  const offset = findMatches(text, searchPattern(query.value), index.value - base)
  if (offset < 0) return
  if (page.start === -1) {
    match.value = { start: -1, offset, revealed: page.reveal(offset, query.value.length), prefix: text.slice(Math.max(0, offset - 55), offset),
      hit: text.slice(offset, offset + query.value.length), suffix: text.slice(offset + query.value.length, offset + query.value.length + 55) }
    return
  }
  follow.value = false
  if (groups.value.length) section.value = pageGroup(page)
  match.value = { start: page.start, offset, length: query.value.length }
}
async function search(token, previous) {
  const pattern = searchPattern(query.value)
  const rows = []
  let count = 0, loaded, group, selected
  const live = props.terminal?.page()
  const sources = live?.text ? [...pages.value, live] : pages.value
  for (const page of sources) {
    if (page.text === undefined && group !== pageGroup(page)) {
      group = pageGroup(page)
      loaded = new Map((await loadGroup(key, head.value.source, group)).map(p => [p.start, p.text]))
    }
    if (stopped || token !== sequence) return
    const text = page.text ?? loaded?.get(page.start)
    if (!text) { incomplete.value = true; continue }
    const n = findMatches(text, pattern)
    if (n) {
      if (previous?.start === page.start && text.slice(previous.offset, previous.offset + query.value.length).toLowerCase() === query.value.toLowerCase()) selected = count + findMatches(text.slice(0, previous.offset), pattern)
      rows.push({ page, base: count, count: n })
      count += n
    }
    if (page.chars > 64000) await new Promise(resolve => setTimeout(resolve, 0))
  }
  if (stopped || token !== sequence) return
  results = rows; total.value = count; searching.value = false
  if (selected !== undefined) index.value = selected
  else if (count) await locate(count - 1, token)
  else match.value = null
}
watch([query, pages, () => props.terminal], ([value], [old]) => {
  clearTimeout(debounce)
  const token = ++sequence
  if (old !== value || match.value?.start === -1) match.value = null
  results = []; total.value = 0; incomplete.value = false
  searching.value = Boolean(value)
  if (value) debounce = setTimeout(() => search(token, match.value), 140)
})
function shortcut(e) {
  if (props.terminal || pane.value?.closest('[inert]') || e.key.toLowerCase() !== 'f' || !(e.ctrlKey || e.metaKey) || e.altKey ||
      (!props.archival && document.querySelector('.modal-overlay'))) return
  e.preventDefault()
  field.value?.focus()
  field.value?.select()
}
window.addEventListener('keydown', shortcut)
const screen = shallowRef(null)
function join(seam) {
  section.value = null
  screen.value = seam
  joinedPages.value = pages.value
  if (props.session.activity?.contentRevision !== head.value?.contentRevision) void refresh()
}
watch(() => props.joined, joined => {
  if (!joined) joinedPages.value = screen.value = null
})
async function open(find) {
  await nextTick()
  if (stopped || !props.active) return
  if (find) { field.value?.focus(); field.value?.select() }
  else pane.value?.focus({ preventScroll: true })
  if (pane.value) pane.value.scrollTop = follow.value ? pane.value.scrollHeight : props.positions?.get(key)?.top || 0
  const activity = props.session.activity
  if (!verified.value || activity?.busy || activity?.contentRevision && head.value?.contentRevision !== activity.contentRevision) void refresh()
}
function close() {
  remember()
  guiding.value = false
  query.value = ''
  match.value = null
}
function continueToTerminal(event) {
  if (props.terminal && !query.value && event.deltaY > 0 && latest()) {
    event.preventDefault()
    emit('close')
  }
}
function latest() {
  const el = pane.value
  return el && el.scrollHeight - el.scrollTop - el.clientHeight <= 2 && groupIndex.value >= groups.value.length - 1
}
function scrolled() {
  follow.value = Boolean(latest())
  if (!follow.value && groups.value.length && section.value === null) section.value = groups.value[groupIndex.value]
  if (follow.value) emit('read')
}
function remember() {
  if (props.active && !props.joined && head.value && pane.value) props.positions?.set(key, { top: pane.value.scrollTop, follow: follow.value, section: section.value })
}
async function bottom() {
  query.value = ''
  section.value = null
  follow.value = true
  await nextTick()
  if (pane.value) pane.value.scrollTop = pane.value.scrollHeight
  emit('read')
}
function trimPages() {
  if (!groups.value.length) return
  const current = groups.value[groupIndex.value]
  for (const page of pages.value) {
    if (page.onDisk && pageGroup(page) !== current) { page.text = undefined; page.records = undefined }
  }
}
watch(visible, async (items, _, onCleanup) => {
  trimPages()
  if (!items.some(p => p.text === undefined)) { openingGroup.value = false; return }
  let current = true
  onCleanup(() => { current = false })
  openingGroup.value = true
  const restored = await loadGroup(key, head.value.source, groups.value[groupIndex.value])
  if (!current || stopped) return
  const byStart = new Map(restored.map(p => [p.start, p]))
  for (const page of items) if (page.text === undefined) Object.assign(page, byStart.get(page.start))
  openingGroup.value = false
  if (items.some(p => p.text === undefined)) void refresh(true, true)
  else pages.value = pages.value.slice()
})
async function turn(index) {
  section.value = groups.value[index]
  follow.value = false
  await nextTick()
  if (pane.value) pane.value.scrollTop = 0
}
function hasRead(activity) {
  return props.online && verified.value && head.value && follow.value && latest() &&
    head.value.completed === activity?.completed &&
    (!activity?.contentRevision || activity.contentRevision === head.value.contentRevision)
}
function persist(previous, next, page, direction) {
  storageQueue = storageQueue.then(async () => {
    if (await storeTranscript(key, previous, next, page, direction)) { page.onDisk = true; trimPages() }
  }).catch(() => { cacheFailed.value = true })
}
async function display(page, direction) {
  const previous = head.value, oldHeight = pane.value?.scrollHeight || 0, oldTop = pane.value?.scrollTop || 0
  const box = pane.value?.getBoundingClientRect()
  const anchor = !follow.value && !groups.value.length && box && document.elementFromPoint(box.left + 20, box.top + 16)?.closest('[data-start]')
  const reset = direction === 'initial'
  const model = direction === 'before' ? previous?.model || page.model : page.model || (reset ? undefined : previous?.model)
  const next = { source: page.source, model, before: direction === 'after' ? previous.before : page.before,
    after: direction === 'before' ? previous.after : page.after,
    etag: direction === 'before' ? previous.etag : page.etag,
    completed: direction === 'before' ? previous.completed : page.completed,
    contentRevision: direction === 'before' ? previous.contentRevision : page.contentRevision }
  const changedHead = !previous || Object.keys(next).some(k => next[k] !== previous[k])
  // Old Hub versions can still serve a single text document during a rolling update.
  if (reset && !page.after && pages.value.length === 1 && pages.value[0].text === page.text && !changedHead) return
  const item = { start: page.start || 0, text: page.text, records: page.records, chars: page.text.length, rows: (page.text.match(/\n/g)?.length || 0) + 1 }
  if (direction === 'before' && item.text && joinedPages.value?.[0] === pages.value[0] && pages.value.length) {
    joinedPages.value = [item, ...joinedPages.value]
  }
  if (reset) pages.value = item.text ? [item] : []
  else if (item.text) pages.value = direction === 'before' ? [item, ...pages.value] : [...pages.value, item]
  head.value = next
  if (anchor && groups.value.length) section.value = pageGroup({ start: Number(anchor.dataset.start) })
  if (reset || changedHead || item.text) persist(previous, next, item, direction)
  await nextTick()
  if (!pane.value || props.joined) return
  if (!query.value && follow.value && !window.getSelection()?.toString()) pane.value.scrollTop = pane.value.scrollHeight
  else if (direction === 'before') pane.value.scrollTop = oldTop + pane.value.scrollHeight - oldHeight
  emit('read')
}
async function request(direction, signal) {
  const s = props.session
  const params = new URLSearchParams(props.archival ? { cwd: s.cwd } : { view: 'full' })
  if (direction !== 'initial') params.set(direction, head.value[direction])
  const path = props.archival ? 'codex-history/' + encodeURIComponent(s.id) + '/transcript' : encodeURIComponent(s.name) + '/mobile'
  const headers = props.archival ? {} : { 'X-TTYD-Generation': s.createdAt || '', 'X-TTYD-Thread': s.codexThreadId || s.resumeThreadId || '' }
  if (direction === 'after' && head.value.etag) headers['If-None-Match'] = head.value.etag
  const response = await untilAbort(fetch(hubUrl('/api/sessions/' + path + '?' + params), { headers, signal, cache: 'no-store' }), signal)
  if (response.status === 304 && direction === 'after') return null
  const data = await untilAbort(response.json(), signal)
  if (!response.ok) throw Object.assign(new Error(data.error || '暂时无法读取全文'), { status: response.status })
  if (data.sourceState === 'unavailable') throw new Error('正在等待这段会话的文字记录…')
  if (typeof data.text !== 'string') throw new Error('暂时无法读取全文')
  return { ...data, etag: response.headers.get('etag') }
}
async function fetchPage(direction, token, abort) {
  const timer = setTimeout(() => abort.abort(), 15000)
  try {
    const page = await request(direction, abort.signal)
    if (stopped || token !== revision || abort.signal.aborted) return null
    notice.value = ''
    if (!page) { verified.value = true; emit('read'); return { more: false } }
    if (direction !== 'before') verified.value = !page.more
    await display(page, direction)
    return page
  } finally { clearTimeout(timer) }
}
function failed(error) {
  verified.value = false
  notice.value = pages.value.length ? '暂时无法更新，已加载的文字可以继续翻阅。' : error.message
}
function syncOlder(token) {
  if (backfill.value || !head.value?.before || !props.online || pageHidden()) return
  const abort = olderController = new AbortController()
  const job = backfill.value = (async () => {
    while (!stopped && token === revision && props.online && !pageHidden() && head.value?.before) {
      const previous = head.value.before
      const page = await fetchPage('before', token, abort)
      // Finish storing this range before fetching another or marking history complete.
      await storageQueue
      if (!page || head.value.before === previous) break
    }
  })().catch(error => {
    if (!stopped && token === revision) {
      if (error.status === 409) void refresh(true, true)
      else { failed(error); scheduleRetry() }
    }
  }).finally(() => { if (backfill.value === job) backfill.value = null })
}
function scheduleRetry() {
  if ((props.archival || props.terminal && props.active) && !stopped) { clearTimeout(retryTimer); retryTimer = setTimeout(() => refresh(), 5000) }
}
async function refresh(fresh = false, reset = false) {
  await restore
  if (stopped || !props.online || pageHidden()) return
  if (reading && !fresh) return reading
  controller?.abort()
  if (reset) { revision++; olderController?.abort(); backfill.value = null; verified.value = false }
  const token = revision, abort = controller = new AbortController()
  const job = reading = (async () => {
    let page
    do {
      const direction = !reset && head.value?.after ? 'after' : 'initial'
      try { page = await fetchPage(direction, token, abort) }
      catch (e) {
        if (e.status !== 409 || direction === 'initial' || stopped || token !== revision || abort.signal.aborted) throw e
        return refresh(true, true)
      }
      reset = false
    } while (page?.more && token === revision && !stopped)
    if (page && token === revision) syncOlder(token)
  })().catch(e => {
    if (!stopped && token === revision && controller === abort) { failed(e); scheduleRetry() }
  }).finally(() => { if (reading === job) reading = null })
  return job
}
// Establish the saved reading position and both cursors before choosing a network
// range. The database open already has a deadline for unavailable storage.
const restore = loadTranscript(key, saved?.section).then(async cached => {
  if (stopped || !cached) return
  pages.value = cached.pages; head.value = cached.head
  section.value = saved?.section ?? null; follow.value = saved?.follow ?? true
  await nextTick()
  if (pane.value && !props.joined) pane.value.scrollTop = follow.value ? pane.value.scrollHeight : saved.top
}).catch(() => {})
onMounted(() => {
  if (props.archival || props.terminal) void refresh()
})
watch(() => props.online, online => {
  if (online) void refresh()
  else { controller?.abort(); olderController?.abort(); verified.value = false }
})
// The terminal owns live output. Sync the saved text on completion and on
// opening search, without polling or rendering another copy of the screen.
watch(() => props.session.activity?.completed, () => { if (props.terminal) void refresh(true) })
watch(() => props.session.activity?.contentRevision, () => { if (props.terminal && props.active) void refresh() })
function resume() { if ((props.archival || props.terminal) && !pageHidden()) void refresh() }
window.addEventListener('online', resume)
document.addEventListener('visibilitychange', resume)
onBeforeUnmount(() => {
  window.removeEventListener('keydown', shortcut)
  clearTimeout(debounce); sequence++
  remember(); stopped = true; revision++; controller?.abort(); olderController?.abort(); clearTimeout(retryTimer)
  window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume)
})
defineExpose({ refresh, join, bottom, hasRead, head, open, close, hasPages })
</script>

<template>
  <template v-if="active">
  <div v-if="!joined" class="find">
    <input ref="field" type="search" aria-label="搜索全文" placeholder="搜索全文" v-model="query" :class="{ target: guiding && !total }"
      @keydown.enter.prevent="!$event.isComposing && locate(index + ($event.shiftKey ? -1 : 1))"
      @keydown.esc.stop.prevent="query = ''" />
    <template v-if="query">
      <button type="button" aria-label="清空搜索" @click="query = ''">×</button>
      <span aria-live="polite">{{ searching ? '搜索中…' : total ? (index+1) + '/' + total : '无匹配' }}{{ incomplete || head?.before ? ' · 部分记录' : '' }}</span>
      <button type="button" aria-label="上一个匹配" :class="{ target: guiding && total > 1 }" :disabled="!total" @click="locate(index-1)">↑</button>
      <button type="button" aria-label="下一个匹配" :class="{ target: guiding && total > 1 }" :disabled="!total" @click="locate(index+1)">↓</button>
    </template>
    <button v-else-if="terminal && !guiding" type="button" @click="guiding = true; field?.focus()">搜索引导</button>
    <button v-if="terminal" type="button" aria-label="回到终端" :class="{ target: guiding && total === 1 }" @click="emit('close')">回到终端</button>
  </div>
  <div v-if="guiding && !joined" class="find guide">
    <span role="status">{{ guideText }}</span>
    <button type="button" @click="guiding = false; field?.focus()">退出引导</button>
  </div>
  <template v-if="!onTerminal">
  <div class="live-hit" v-if="match?.start === -1">终端 · {{ match.prefix }}<mark>{{ match.hit }}</mark>{{ match.suffix }}</div>
  <div v-if="groups.length > 1" class="sections">
    <button type="button" :disabled="groupIndex === 0" @click="turn(groupIndex - 1)">上一段</button>
    <span>{{ groupIndex + 1 }} / {{ groups.length }}</span>
    <button type="button" :disabled="groupIndex === groups.length - 1" @click="turn(groupIndex + 1)">下一段</button>
  </div>
  <div class="mobile-reading transcript" :class="{ joined }" ref="pane" @wheel="continueToTerminal" data-view="full" role="region" aria-label="会话全文" tabindex="0"
    :data-content-revision="head?.contentRevision" :data-content-completed="head?.completed" @scroll.passive="scrolled">
    <p v-if="head?.before || backfill" class="hint" role="status">{{ online ? '正在载入更早的记录…' : '联网后继续载入更早的记录。' }}</p>
    <p v-if="openingGroup" class="hint" role="status">正在打开本地文字…</p>
    <TranscriptPage :key="head?.source" :pages="visible" :match="match" :screen="joined ? screen : null" />
    <p v-if="!pages.length && !notice" class="hint" role="status">{{ head && !head.before ? '还没有文字记录。' : online ? '正在读取全文…' : '此会话暂无本地全文，联网后自动加载。' }}</p>
    <slot />
  </div>
  <button v-if="!joined && !follow" class="latest" type="button" @click="bottom">↓ 回到最新</button>
  <p v-if="notice || cacheFailed" class="hint" role="status">{{ notice || '浏览器未能保存本地副本，当前页仍可阅读。' }}</p>
  </template>
  </template>
</template>

<style scoped>
.live-hit { font:14px/1.3 monospace; padding:6px 10px; background:#151e2b; color:white; overflow-wrap:anywhere; }
.find { display:flex; align-items:center; gap:6px; background:#0b1019; padding:4px 10px; font-size:13px; color:#a8bfd8; }
.find input { flex:1; min-width:0; border:none; outline-offset:1px; background:transparent; color:white; font:inherit; padding:7px 3px; }
.find button { min-height:32px; max-width:48%; overflow:hidden; text-overflow:ellipsis; padding:6px 9px; font:inherit; color:#c6ddf5; background:#1c2b3f; border-radius:5px; border:0; cursor:pointer; white-space:nowrap; }
.find input::-webkit-search-cancel-button { display:none }
.find button:disabled { opacity:.5 }
.find .target { outline:2px solid #7dd3fc; }
.guide { color:#dceefa; justify-content:space-between; }
.guide button { flex:none; }
.transcript.mobile-reading { flex:1; min-width:0; min-height:0; background:black; overflow:auto; overflow-anchor:none; overscroll-behavior:contain; padding:8px 18px 4px 8px; touch-action:pan-x pan-y pinch-zoom; font:var(--reading-size, 15px)/1.13333333 Menlo, Monaco, Consolas, "Liberation Mono", monospace; text-spacing-trim:space-all; text-autospace:no-autospace; font-feature-settings:"chws" 0, "halt" 0; }
.transcript.mobile-reading.joined { flex:none; overflow:visible; display:flow-root; padding-bottom:0; }
.transcript.mobile-reading.joined:has(.sheet:empty) { padding:0; }
.hint, .sections { font-size:13px; color:var(--text-secondary); padding:6px 12px; }
.sections { display:flex; align-items:center; justify-content:center; gap:12px; }
.latest { position:absolute; right:16px; bottom:100px; background:#233650; color:#d9eeff; border:1px solid #405b76; border-radius:8px; padding:7px 12px; cursor:pointer; }
</style>
