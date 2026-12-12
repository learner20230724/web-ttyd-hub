<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { beforeScreen, findMatches, searchPattern, transcriptEntries } from '../utils/transcript-blocks.mjs'
import { renderMarkdown } from '../utils/markdown.mjs'

const props = defineProps({ pages: Array, screen: Object, match: Object })
const el = ref(null)
const expanded = ref(new Set())
const passage = computed(() => beforeScreen(transcriptEntries(props.pages), props.screen))
const entries = computed(() => passage.value.entries)
const hit = computed(() => {
  const m = props.match
  if (!m) return null
  const page = props.pages.find(p => p.start === m.start)
  if (!page?.text) return null
  const contains = b => b.start === m.start && b.offset <= m.offset && b.end > m.offset
  for (const entry of entries.value) {
    const block = entry.items ? entry.items.find(contains) : contains(entry) && entry
    if (!block) continue
    return { entry, block, left: page.text.slice(block.offset, m.offset),
      word: page.text.slice(m.offset, m.offset + m.length), right: page.text.slice(m.offset + m.length, block.end) }
  }
  return null
})
watch(hit, async (value, previous) => {
  if (!value && !previous?.entry.items) return
  await nextTick()
  // Collapsing a long search result must keep the matching group in view.
  const mark = el.value?.querySelector(value ? 'mark[data-hit]' : '[data-entry="' + previous.entry.key + '"] summary')
  if (!mark) return
  const pane = el.value.closest('.transcript')
  pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2
  const table = mark.closest('table, pre')
  if (table) table.scrollLeft += mark.getBoundingClientRect().left - table.getBoundingClientRect().left - table.clientWidth / 2
}, { immediate: true })

function toggle(entry) {
  const open = expanded.value
  if (open.has(entry.key)) open.delete(entry.key)
  else open.add(entry.key)
}
// Cache only the formatted dialogue, never megabytes of tool output.
const html = new Map()
watch(entries, rows => {
  const keys = new Set(rows.map(row => row.key))
  for (const key of html.keys()) if (!keys.has(key)) html.delete(key)
})
function format(text, highlight) {
  return renderMarkdown(text, root => {
    // A wide character spans two cells in the TUI. Reserve the same columns
    // for mixed CJK / Latin tables when a row crosses the top of the screen.
    for (const cell of root.querySelectorAll('td,th')) {
      const value = cell.textContent
      const columns = value.length + (value.match(/[\p{sc=Han}\p{sc=Katakana}\p{sc=Hiragana}\p{sc=Hangul}，。！？：、]/gu)?.length || 0)
      cell.style.minWidth = columns + 2 + 'ch'
    }
    highlight?.(root)
  })
}
function markdown(b) {
  const h = hit.value
  if (h?.block !== b) {
    const cached = html.get(b.key)
    if (cached?.body === b.body) return cached.html
    const result = format(b.body)
    html.set(b.key, { body: b.body, html: result })
    return result
  }
  const pattern = searchPattern(h.word)
  const prefix = h.left.slice(b.title.length + 1)
  let n = findMatches(prefix, pattern)
  return format(b.body, root => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      const node = walker.currentNode
      const count = findMatches(node.data, pattern)
      if (count <= n) { n -= count; continue }
      const target = node.splitText(findMatches(node.data, pattern, n))
      target.splitText(h.word.length)
      const mark = document.createElement('mark')
      mark.dataset.hit = ''
      target.replaceWith(mark)
      mark.append(target)
      return
    }
    // Link targets and Markdown punctuation can be absent from rendered text.
    const mark = document.createElement('mark')
    mark.dataset.hit = ''
    mark.textContent = h.word
    root.append(mark)
  })
}
</script>
<template>
  <div class="sheet" ref="el" :class="{ continued: passage.continued }"
    :style="passage.inset || passage.continued ? { top: (8 + passage.inset) + 'px' } : null">
    <div v-for="b in entries" :key="b.key" class="entry" :class="b.kind" :data-start="b.start" :data-entry="b.key">
      <details v-if="b.items" :open="expanded.has(b.key) || hit?.entry === b">
        <summary @click.prevent="toggle(b)">{{ b.count ? '调用了 ' + b.count + ' 次工具' : b.items.length + ' 条执行记录' }}<span v-if="b.failed" class="failure"> · {{ b.failed }} 项失败</span></summary>
        <div v-if="expanded.has(b.key) || hit?.entry === b" class="results">
          <template v-for="item in b.items" :key="item.key">
            <pre v-if="hit?.block === item">{{ hit.left }}<mark data-hit>{{ hit.word }}</mark>{{ hit.right }}</pre>
            <pre v-else :class="item.kind"><b>{{ item.title }}</b>{{ item.title && item.body ? '\n' : '' }}{{ item.body }}</pre>
          </template>
        </div>
      </details>
      <template v-else-if="b.kind === 'answer' || b.kind === 'progress'">
        <span class="bullet" :aria-label="b.title">•</span>
        <div class="prose" v-html="markdown(b)"></div>
      </template>
      <template v-else>
        <span v-if="b.kind === 'user'" class="bullet" aria-label="你">›</span>
        <pre v-if="hit?.block === b">{{ hit.left }}<mark data-hit>{{ hit.word }}</mark>{{ hit.right }}</pre>
        <pre v-else class="mobile-output">{{ b.body }}</pre>
      </template>
    </div>
  </div>
</template>
<style scoped>
.sheet { display:flow-root; position:relative; background:#000; color:#fff; overflow-wrap:anywhere; user-select:text; }
.entry { margin-block:1lh; position:relative; }
.continued .entry:last-child { margin-bottom:0; }
.continued .entry:last-child :deep(table:last-child tbody tr:last-child td) { border-bottom:0; padding-bottom:0; }
.answer,.progress,.user { padding-inline:2ch 0; }
.bullet { position:absolute; left:0; font-weight:bold; }
.progress .bullet, .tools, .completed { color:#a3aab2; }
.user { background:#262626; padding-block:.5lh; color:#fff; }
.user .bullet { color:#7dd3fc; }
.tools { margin-block:.45lh; padding-left:2ch; }
summary { cursor:pointer; width:fit-content; padding:.2lh 0; }
summary:hover,summary:focus-visible { color:white; }
.failure,.failed,.error { color:#ff9595; }
.results { border-left:1px solid #545961; padding-left:1ch; margin-top:.5lh; }
.results pre { padding-bottom:.75lh; }
.results .tool,.results .edit { color:#d9e8f7; }
.completed { display:flex; align-items:center; gap:1ch; font-variant-numeric:tabular-nums; }
.completed::before,.completed::after { content:''; height:1px; background:#555b62; }
.completed::before { width:2ch; }
.completed::after { flex:1; }
pre { margin:0; font:inherit; white-space:pre-wrap; overflow-wrap:anywhere; }
.sheet :deep(mark) { background:#ffdf83; color:#141414; }
.prose :deep(:is(h1,h2,h3,h4,h5,h6)) { font:inherit; font-weight:bold; margin:1lh 0 .5lh; }
.prose :deep(:is(p,ol,ul,blockquote,pre,table)) { margin:.65lh 0; }
.prose :deep(:first-child) { margin-top:0; }
.prose :deep(:last-child) { margin-bottom:0; }
.prose :deep(p) { white-space:pre-wrap; }
.prose :deep(:is(ul,ol)) { padding-left:3ch; }
.prose :deep(li + li) { margin-top:.25lh; }
.prose :deep(blockquote) { color:#c4cbd3; border-left:2px solid #70747d; padding-left:1ch; }
.prose :deep(code) { font:inherit; color:#6adbd4; }
.prose :deep(pre) { font:inherit; color:#b7ddfc; padding-inline:1ch; overflow:auto; white-space:pre; }
.prose :deep(pre code) { color:inherit; }
.prose :deep(strong) { font-weight:bold; color:#ffdc85; }
.prose :deep(a) { text-decoration:underline; color:#75cfff; }
.prose :deep(table) { border-collapse:separate; border-spacing:2ch 0; margin-left:-2ch; display:block; max-width:100%; overflow-x:auto; }
.prose :deep(:is(td,th)) { box-sizing:border-box; border-bottom:1px solid #626262; padding:calc(.5lh - .5px) 1ch; white-space:nowrap; text-align:left; }
.prose :deep(th) { color:#dceefa; }
@media (max-width:600px) {
  summary { padding-block:.5lh; }
}
</style>
