<script setup>
import { ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import { hubUrl } from '../utils/base.mjs'
import { scopedStorageKey } from '../utils/session-metadata.mjs'
import { loadDirectory } from '../utils/project-directory.mjs'
import { useSessionStore } from '../stores/sessions'
import TranscriptReader from './TranscriptReader.vue'
import Icon from './DirectoryIcon.vue'

const props = defineProps({ historyOnly: Boolean })
const emit = defineEmits(['close'])
const store = useSessionStore()
const lastKey = scopedStorageKey('home-terminal.last-project')
const guideKey = scopedStorageKey('hub.directory-intro')
const command = ref('codex'), name = ref(''), loading = ref(false), error = ref('')
const codex = computed(() => command.value === 'codex')
const reading = ref(null), tree = ref(), dialog = ref(), guide = ref(false)
const sections = ref([]), open = ref(new Set()), project = ref(null), root = ref('')
const listLoading = ref(false), listError = ref(''), filter = ref('')
const rows = ref([]), more = ref(null), total = ref(0), searching = ref(false)
const query = ref(''), searchInput = ref(), busy = ref(false), historyError = ref('')
const selected = ref(null), preview = ref(null), previewError = ref(''), previewLoading = ref(false)
let closed = false, historyCall, previewCall, timer
const ready = computed(() => !loading.value && (!codex.value || (!listLoading.value && !busy.value &&
  !!(selected.value?.cwd || root.value) && !filter.value.trim())))
const visible = computed(() => {
  const q = filter.value.trim().toLowerCase()
  if (!q) return sections.value
  return sections.value.map(g => g.name.toLowerCase().includes(q) ? g : {
    ...g, items: g.items.filter(p => (p.name || p.title || '').toLowerCase().includes(q))
  }).filter(g => g.items.length)
})
const opened = g => !!filter.value.trim() || open.value.has(g.id)
const selectedItem = computed(() => project.value?.id || selected.value?.id)
const sectionOf = id => sections.value.find(g => g.items.some(p => p.id === id))
const rootName = (v,i) => (v.split(/[\\/]/).filter(Boolean).pop() || '工作目录') + ' · ' + (i+1)
function dateLabel(value) {
  if (!value) return '时间未知'
  const date = new Date(value)
  const opts = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
  if (date.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric'
  return date.toLocaleString('zh-CN', opts)
}
function endGuide() {
  guide.value = false
  try { localStorage.setItem(guideKey, 'done') } catch {}
}
function dismiss() {
  if (reading.value) {
    reading.value = null
    nextTick(keepVisible)
  } else emit('close')
}
function back() {
  if (reading.value) dismiss()
  else if (filter.value) filter.value = ''
  else if (selected.value) choose(null)
  else if (searching.value) toggleSearch()
  else dismiss()
}
function keepVisible() {
  const active = tree.value?.querySelector('.history-row.selected, .direct[aria-pressed=true]')
  if (!active || window.innerHeight <= 610 || !tree.value) return
  const box = active.getBoundingClientRect(), pane = tree.value.getBoundingClientRect()
  const header = tree.value.querySelector('.branch.current > .project')?.offsetHeight || 0
  if (box.bottom > pane.bottom-6) tree.value.scrollTop += box.bottom - pane.bottom + 6
  else if (box.top < pane.top + header) tree.value.scrollTop += box.top - pane.top - header
}
function choose(thread) {
  if (loading.value) return
  selected.value = thread
  if (guide.value) endGuide()
  if (thread) nextTick(keepVisible)
}
watch(selected, async thread => {
  previewCall?.abort()
  preview.value = null; previewError.value = ''; previewLoading.value = !!thread
  if (!thread) return
  const request = previewCall = new AbortController()
  try {
    const params = new URLSearchParams({ cwd: thread.cwd })
    const r = await fetch(hubUrl('/api/sessions/codex-history/' + encodeURIComponent(thread.id) + '?' + params),
      { signal: request.signal, cache: 'no-store' })
    const data = await r.json()
    if (!r.ok) throw new Error(data.error || '预览读取失败')
    if (!request.signal.aborted) preview.value = data
  } catch (e) {
    if (!request.signal.aborted) previewError.value = e.message
  } finally {
    if (!request.signal.aborted) {
      previewLoading.value = false
      await nextTick()
      if (!request.signal.aborted) keepVisible()
    }
  }
}, { flush: 'sync' })

function clearHistory() {
  clearTimeout(timer)
  historyCall?.abort()
  rows.value = []; more.value = null; total.value = 0
  busy.value = false; historyError.value = ''; selected.value = null
}
function reset() {
  clearHistory()
  project.value = null; root.value = ''; searching.value = false; query.value = ''
}
async function historyPage(append = false, keepId) {
  const p = project.value
  if (!p || !codex.value) return
  clearTimeout(timer); historyCall?.abort()
  const request = historyCall = new AbortController()
  busy.value = true; historyError.value = ''
  try {
    const params = new URLSearchParams({ ...(p.legacy ? { cwd: p.roots[0] } : { project: p.id }),
      offset: String(append ? more.value : 0), q: query.value })
    const r = await fetch(hubUrl('/api/sessions/codex-history?' + params), { signal: request.signal, cache: 'no-store' })
    const data = await r.json()
    if (!r.ok) throw new Error(data.error || '历史会话读取失败')
    if (request.signal.aborted) return
    const page = data.sessions.map(row => ({ ...row, cwd: row.cwd || p.roots[0] }))
    rows.value = append ? [...rows.value, ...page] : page
    more.value = data.nextOffset ?? null; total.value = data.total
    if (keepId) {
      const kept = rows.value.find(t => t.id === keepId)
      if (!kept) { reset(); listError.value = '列表已更新，请重新选择会话' }
      else selected.value = kept
    }
  } catch (e) {
    if (!request.signal.aborted) historyError.value = e.message
  } finally { if (!request.signal.aborted) busy.value = false }
}
function searchHistory(value) {
  query.value = value
  clearHistory()
  busy.value = true
  timer = setTimeout(() => historyPage(), 220)
}
async function toggleSearch() {
  searching.value = !searching.value
  if (searching.value) { await nextTick(); searchInput.value?.focus() }
  else if (query.value) searchHistory('')
}
function toggleGroup(group) {
  if (loading.value) return
  if (filter.value) { filter.value = ''; open.value.add(group.id); return }
  if (open.value.delete(group.id)) {
    if (group.items.some(p => p.id === selectedItem.value)) reset()
  } else open.value.add(group.id)
}
async function reveal() {
  await nextTick()
  const el = tree.value?.querySelector('.branch.current')
  if (!el) return
  const parent = el.closest('.partition')
  const top = tree.value.getBoundingClientRect().top
  const offset = el.getBoundingClientRect().top - top
  const y = parent.getBoundingClientRect().top - top
  if (offset < 0 || offset > tree.value.clientHeight * .35)
    tree.value.scrollTop += offset - y < 105 ? y : offset - 6
}
function pick(group, item, auto = false) {
  if (loading.value) return
  const same = selectedItem.value === item.id && !filter.value
  reset()
  filter.value = ''
  open.value.add(group.id)
  if (same && !auto) return
  if (item.roots) {
    project.value = item; root.value = item.roots[0] || ''
    historyPage()
  } else choose(item)
  reveal()
}
async function refresh(first = false) {
  if (listLoading.value || loading.value) return
  listLoading.value = true; listError.value = ''
  const old = selectedItem.value, id = selected.value?.id
  try {
    const data = await loadDirectory()
    if (closed || !codex.value) return
    sections.value = data
    if (first) {
      let previous
      try { previous = localStorage.getItem(lastKey); guide.value = data.length > 1 && !localStorage.getItem(guideKey) } catch {}
      const all = data.flatMap(g => g.items)
      const item = all.find(p => p.id === previous || p.roots?.includes(previous)) ||
        all.find(p => p.sessions?.includes(store.current) && p.roots) ||
        all.find(p => p.active) || (data.length === 1 ? all.find(p => p.roots?.length) : null)
      if (item) pick(sectionOf(item.id), item, true)
      else if (data.length === 1) open.value.add(data[0].id)
    } else if (old) {
      const group = sectionOf(old), item = group?.items.find(p => p.id === old)
      if (!item) { reset(); return }
      open.value.add(group.id)
      if (!item.roots) { selected.value = item; return }
      project.value = item
      if (!item.roots.includes(root.value)) root.value = item.roots[0] || ''
      await historyPage(false, id)
    }
  } catch (e) { listError.value = e.message }
  finally { listLoading.value = false }
}
watch(command, () => {
  reset(); filter.value = ''
  if (codex.value && !listLoading.value) refresh(true)
})
onMounted(() => { dialog.value?.focus(); refresh(true) })
onBeforeUnmount(() => { closed = true; clearTimeout(timer); historyCall?.abort(); previewCall?.abort() })

async function submit() {
  if (!ready.value || props.historyOnly) return
  const cwd = selected.value?.cwd || root.value
  loading.value = true; error.value = ''
  try {
    await store.create({ name: name.value, command: command.value, cwd: codex.value ? cwd : undefined,
      resumeThreadId: codex.value ? selected.value?.id : undefined })
    if (codex.value) {
      try { localStorage.setItem(lastKey, project.value?.id || cwd) } catch {}
      endGuide()
    }
    emit('close')
  } catch (e) { error.value = e.message }
  finally { loading.value = false }
}
</script>

<template>
  <div class="modal-overlay" @click.self="dismiss">
    <div ref="dialog" class="modal-content" :class="{ 'reading-history': reading, compact: !codex }"
      role="dialog" tabindex="-1" aria-modal="true" :aria-label="reading?.title || (historyOnly ? '历史全文' : '新建 / 恢复会话')" @keydown.esc.stop="back">
      <header class="modal-header">
        <button v-if="reading || filter || selected || searching" class="tool" data-action="close-history" aria-label="返回上一级" @click="back"><Icon name="back" /></button>
        <Icon v-else class="mark" name="terminal" />
        <h3>{{ reading?.title || (historyOnly ? '历史全文' : '新建 / 恢复会话') }}</h3>
        <button v-if="!reading && codex" class="tool" aria-label="目录使用引导" :aria-pressed="guide" @click="guide ? endGuide() : guide = true"><Icon name="help" /></button>
        <button class="tool" :data-action="!reading && !filter && !selected && !searching ? 'close-history' : undefined" :aria-label="reading ? '返回历史列表' : '关闭'" @click="dismiss"><Icon name="close" /></button>
      </header>
      <template v-if="reading">
        <TranscriptReader :key="reading.id" :session="reading" archival />
        <footer class="modal-footer"><button class="btn" @click="dismiss"><Icon name="back" />返回历史列表</button></footer>
      </template>
      <div v-show="!reading" class="modal-body">
        <div v-if="!historyOnly" class="session-fields">
          <label>终端类型
            <select v-model="command" :disabled="loading">
              <option value="codex">Codex</option>
              <option v-for="s in store.shells.filter(s => s.id !== 'codex')" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
          </label>
          <label>会话名称 <span>（可选）</span>
            <input v-model="name" :disabled="loading" maxlength="80" placeholder="自动命名"
              @keydown.enter="!$event.isComposing && $event.keyCode !== 229 && submit()" />
          </label>
        </div>
        <template v-if="codex">
          <div class="directory-controls">
            <label class="filter">
              <Icon name="search" />
              <input type="search" v-model="filter" :disabled="loading" maxlength="140" placeholder="搜索分区或项目" aria-label="搜索分区或项目" />
            </label>
            <button class="tool" :disabled="listLoading || loading" aria-label="刷新项目列表" title="刷新项目列表" @click="refresh()"><Icon name="refresh" :class="{ spin:listLoading }" /></button>
          </div>
          <div class="guide" v-if="guide">
            <span>{{ project ? (historyOnly ? '点会话预览，再查看全文' : '点旧会话预览，或直接新建') : open.size ? '点项目展开会话' : '先点分区，展开其中的项目' }}</span>
            <button @click="endGuide">跳过引导</button>
          </div>
          <p v-if="listError" role="alert">{{ listError }}</p>
          <div class="directory" ref="tree" aria-label="Codex 项目目录" :aria-busy="listLoading">
            <p v-if="!visible.length" class="message" role="status">{{ listLoading ? '正在读取项目…' : filter ? '没有匹配的分区或项目' : '暂无可用项目' }}</p>
            <section v-for="group in visible" :key="group.id" class="partition">
              <button class="section-head" :class="{ target:guide && !open.size }" :disabled="loading || listLoading"
                :aria-expanded="opened(group)" @click="toggleGroup(group)">
                <Icon name="fold" class="arrow" /><Icon v-if="group.id==='pinned'" name="pin" class="pin" />
                <span>{{ group.name }}</span><small>{{ group.items.length }}</small>
              </button>
              <div v-if="opened(group)" class="branches">
                <div v-for="item in group.items" :key="item.id" class="branch" :class="{ current:selectedItem === item.id }">
                  <button v-if="item.roots" class="project" :class="{ target:guide && !project }"
                    :disabled="loading || listLoading" :aria-expanded="project?.id===item.id" @click="pick(group,item)">
                    <Icon name="folder" /><span>{{ item.name }}</span><small>{{ item.sessionCount }}</small><Icon name="fold" class="arrow" />
                  </button>
                  <button v-else class="direct" :disabled="loading || listLoading" :aria-pressed="selected?.id===item.id" @click="pick(group,item)">
                    <Icon name="chat" /><span>{{ item.title }}</span><Icon v-if="selected?.id===item.id" name="tick" />
                  </button>
                  <section v-if="project?.id===item.id && !filter.trim()" class="history" aria-label="Codex 历史会话">
                    <div class="history-head">
                      <span id="history-heading">{{ query ? '匹配会话' : '历史会话' }}<template v-if="!busy && !historyError"> · {{ total }}</template></span>
                      <button class="tool" :disabled="loading" :aria-expanded="searching" :aria-label="searching ? '收起搜索' : '搜索会话'" title="搜索会话" @click="toggleSearch"><Icon :name="searching ? 'close' : 'search'" /></button>
                      <button class="tool" :disabled="loading || busy" aria-label="刷新会话" title="刷新会话" @click="historyPage(false, selected?.id)"><Icon name="refresh" :class="{spin:busy}" /></button>
                    </div>
                    <input v-if="searching" id="history-search" :ref="el => searchInput = el" :value="query" @input="searchHistory($event.target.value)" type="search" :disabled="loading"
                      maxlength="200" aria-label="筛选历史会话" placeholder="按会话标题或编号搜索" />
                    <div class="history-list" role="radiogroup" aria-labelledby="history-heading" :aria-busy="busy">
                      <label v-if="!historyOnly && item.roots.length" class="history-row blank" :class="{ selected: !selected }">
                        <input type="radio" name="codex-history" value="" :checked="!selected" :disabled="loading" @click="choose(null)" />
                        <Icon name="plus" /><span>新建空白会话</span><Icon v-if="!selected" name="tick" class="tick" />
                      </label>
                      <select v-if="!historyOnly && !selected && item.roots.length>1" v-model="root" :disabled="loading" aria-label="新建会话的工作目录">
                        <option v-for="(dir,i) in item.roots" :key="i" :value="dir">{{ rootName(dir,i) }}</option>
                      </select>
                      <label v-for="thread in rows" :key="thread.id" class="history-row" :class="{ selected: selected?.id===thread.id, target:guide }">
                        <input type="radio" name="codex-history" :checked="selected?.id === thread.id" :value="thread.id" :disabled="loading" @change="choose(thread)" />
                        <Icon name="chat" />
                        <span class="history-info">
                          <span class="history-title">{{ thread.title || '未命名会话' }}</span>
                          <span class="history-meta"><time :datetime="thread.updatedAt">{{ dateLabel(thread.updatedAt) }}</time>
                            <span v-if="thread.hubSession">已在 Hub 中</span>
                          </span>
                        </span>
                        <Icon v-if="selected?.id===thread.id" class="tick" name="tick" />
                      </label>
                      <p v-if="busy" class="message" role="status">正在加载历史会话…</p>
                      <p v-else-if="historyError" class="message" role="alert">{{ historyError }}</p>
                      <p v-else-if="!rows.length" class="message" role="status">{{ query ? '没有匹配的会话' : !item.roots.length ? '当前设备无法打开这个项目目录' : '这个项目还没有历史会话' }}</p>
                      <button v-if="more !== null" class="load-more" :disabled="busy || loading" @click="historyPage(true)">加载更多（{{ rows.length }} / {{ total }}）</button>
                    </div>
                  </section>
                </div>
              </div>
            </section>
          </div>
          <div v-if="selected && !filter.trim()" class="history-preview" aria-label="历史对话预览">
            <div class="preview-head"><strong>{{ selected.title }}</strong><button class="tool" aria-label="收起预览" @click="choose(null)"><Icon name="close" /></button></div>
            <p v-if="previewLoading" role="status">正在读取预览…</p>
            <p v-else-if="previewError" role="alert">{{ previewError }}</p>
            <div v-else-if="preview" :key="selected.id" class="messages">
              <p v-if="!preview.messages.length">暂无可预览的对话内容。</p>
              <article v-for="(message, i) in preview.messages" :key="i">
                <strong>{{ message.role === 'user' ? '你' : 'Codex' }}</strong><p>{{ message.text }}</p>
              </article>
            </div>
          </div>
        </template>
      </div>
      <footer v-if="!reading" class="modal-footer">
        <p v-if="error" role="alert">{{ error }}</p>
        <button v-if="selected && !filter.trim()" class="btn" @click="reading=selected" :disabled="loading">只读查看全文</button>
        <button v-else-if="historyOnly" class="btn" @click="dismiss">关闭</button>
        <button v-if="!historyOnly" class="btn btn-primary" @click="submit" :disabled="!ready">
          {{ loading ? '正在打开…' : !codex ? '新建会话' : selected && !filter.trim() ? '恢复 / 打开会话' : !root || filter.trim() ? '请选择项目' : '新建会话' }}
        </button>
      </footer>
    </div>
  </div>
</template>
<style scoped src="./directory.css"></style>
