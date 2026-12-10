<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { hubUrl } from '../utils/base.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'
import { transcriptKey, transcriptGroups, pageGroup, loadTranscript, loadGroup, storeTranscript } from '../utils/transcript-cache.mjs'
import { pageHidden } from '../utils/page-visibility.mjs'

const props = defineProps({ session: { type: Object, required: true }, archival: Boolean,
  online: { type: Boolean, default: true }, positions: Map })
const emit = defineEmits(['read'])
// The parent keys this component by thread. Disk state and responses belong to that mount alone.
const key = transcriptKey(props.session)
const pane = ref(null), head = shallowRef(null), pages = shallowRef([]), backfill = shallowRef(null)
const notice = ref(''), verified = ref(false), cacheFailed = ref(false)
const follow = ref(true), section = ref(null)
let stopped = false, revision = 0, reading, controller, olderController, retryTimer
let storageQueue = Promise.resolve()
const saved = props.positions?.get(key)
const groups = computed(() => transcriptGroups(pages.value))
const openingGroup = ref(false)
const groupIndex = computed(() => section.value === null ? groups.value.length - 1 : Math.max(0, groups.value.indexOf(section.value)))
const visible = computed(() => groups.value.length ? pages.value.filter(p => pageGroup(p) === groups.value[groupIndex.value]) : pages.value)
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
  if (head.value && pane.value) props.positions?.set(key, { top: pane.value.scrollTop, follow: follow.value, section: section.value })
}
async function bottom() {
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
    if (page.onDisk && pageGroup(page) !== current) page.text = undefined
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
  const byStart = new Map(restored.map(p => [p.start, p.text]))
  for (const page of items) if (page.text === undefined) page.text = byStart.get(page.start)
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
  const anchor = !follow.value && !groups.value.length && box && document.elementFromPoint(box.left + 20, box.top + 16)?.closest('pre[data-start]')
  const reset = direction === 'initial'
  const next = { source: page.source, before: direction === 'after' ? previous.before : page.before,
    after: direction === 'before' ? previous.after : page.after,
    etag: direction === 'before' ? previous.etag : page.etag,
    completed: direction === 'before' ? previous.completed : page.completed,
    contentRevision: direction === 'before' ? previous.contentRevision : page.contentRevision }
  const changedHead = !previous || Object.keys(next).some(k => next[k] !== previous[k])
  // Old Hub versions can still serve a single text document during a rolling update.
  if (reset && !page.after && pages.value.length === 1 && pages.value[0].text === page.text && !changedHead) return
  const item = { start: page.start || 0, text: page.text, chars: page.text.length, rows: (page.text.match(/\n/g)?.length || 0) + 1 }
  if (reset) pages.value = item.text ? [item] : []
  else if (item.text) pages.value = direction === 'before' ? [item, ...pages.value] : [...pages.value, item]
  head.value = next
  if (anchor && groups.value.length) section.value = pageGroup({ start: Number(anchor.dataset.start) })
  if (reset || changedHead || item.text) persist(previous, next, item, direction)
  await nextTick()
  if (!pane.value) return
  if (follow.value && !window.getSelection()?.toString()) pane.value.scrollTop = pane.value.scrollHeight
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
  if (props.archival && !stopped) { clearTimeout(retryTimer); retryTimer = setTimeout(() => refresh(), 5000) }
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
  if (pane.value) pane.value.scrollTop = follow.value ? pane.value.scrollHeight : saved.top
}).catch(() => {})
onMounted(() => {
  if (props.archival) void refresh()
})
watch(() => props.online, online => {
  if (online) void refresh()
  else { controller?.abort(); olderController?.abort(); verified.value = false }
})
function resume() { if (props.archival && !pageHidden()) void refresh() }
window.addEventListener('online', resume)
document.addEventListener('visibilitychange', resume)
onBeforeUnmount(() => {
  remember(); stopped = true; revision++; controller?.abort(); olderController?.abort(); clearTimeout(retryTimer)
  window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', resume)
})
defineExpose({ refresh, bottom, hasRead, head })
</script>

<template>
  <div v-if="groups.length > 1" class="sections">
    <button type="button" :disabled="groupIndex === 0" @click="turn(groupIndex - 1)">上一段</button>
    <span>{{ groupIndex + 1 }} / {{ groups.length }}</span>
    <button type="button" :disabled="groupIndex === groups.length - 1" @click="turn(groupIndex + 1)">下一段</button>
  </div>
  <div class="mobile-reading transcript" ref="pane" data-view="full" role="region" aria-label="会话全文" tabindex="0"
    :data-content-revision="head?.contentRevision" :data-content-completed="head?.completed" @scroll.passive="scrolled">
    <p v-if="head?.before || backfill" class="hint" role="status">{{ online ? '正在载入更早的记录…' : '联网后继续载入更早的记录。' }}</p>
    <p v-if="openingGroup" class="hint" role="status">正在打开本地文字…</p>
    <pre v-for="page in visible" :key="page.start" :data-start="page.start" class="mobile-output">{{ page.text }}</pre>
    <p v-if="!pages.length && !notice" class="hint" role="status">{{ head && !head.before ? '还没有文字记录。' : online ? '正在读取全文…' : '此会话暂无本地全文，联网后自动加载。' }}</p>
    <slot />
  </div>
  <button v-if="!follow" class="latest" type="button" @click="bottom">↓ 回到最新</button>
  <p v-if="notice || cacheFailed" class="hint" role="status">{{ notice || '浏览器未能保存本地副本，当前页仍可阅读。' }}</p>
</template>

<style scoped>
.transcript { flex:1; min-width:0; min-height:0; overflow:auto; overflow-anchor:none; overscroll-behavior:contain; padding:16px; touch-action:pan-x pan-y pinch-zoom; }
.mobile-output { white-space:pre-wrap; overflow-wrap:anywhere; margin:0 0 1.5em; font:var(--reading-size, 16px)/1.6 ui-monospace, monospace; color:var(--text-primary); user-select:text; }
.hint, .sections { font-size:13px; color:var(--text-secondary); padding:6px 12px; }
.sections { display:flex; align-items:center; justify-content:center; gap:12px; }
.latest { position:absolute; right:16px; bottom:100px; background:#233650; color:#d9eeff; border:1px solid #405b76; border-radius:8px; padding:7px 12px; cursor:pointer; }
</style>
