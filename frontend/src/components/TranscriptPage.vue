<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { blocksFor } from '../utils/transcript-blocks.mjs'
const props = defineProps({ page: Object, text: String, match: Object })
const el = ref(null)
// A terminal reserves two monospace cells for each wide character. Browser
// fallback fonts usually give CJK just one em, making Chinese lines too long.
const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]+/gu
function terminalText(text, markdown) {
  const root = document.createElement('div')
  if (markdown) {
    root.append(DOMPurify.sanitize(marked.parse(text, { breaks: true }), {
      RETURN_DOM_FRAGMENT: true,
      ALLOWED_TAGS: ['p','br','em','strong','del','code','pre','ul','ol','li','blockquote','table','thead','tbody','tr','th','td','h1','h2','h3','h4','h5','h6','hr','a'],
      ALLOWED_ATTR: ['href','start']
    }))
    for (const link of root.querySelectorAll('a')) {
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
    }
  } else root.textContent = text
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walk.nextNode()) nodes.push(walk.currentNode)
  for (const node of nodes) {
    const value = node.data
    let from = 0
    for (const part of value.matchAll(wide)) {
      const span = document.createElement('span')
      span.className = 'wide'
      span.textContent = part[0]
      node.before(value.slice(from, part.index), span)
      from = part.index + part[0].length
    }
    if (from) node.data = value.slice(from)
  }
  return root.innerHTML
}
const blocks = computed(() => props.text ? blocksFor(props.page).map(b => {
  if (['progress', 'answer', 'user'].includes(b.kind)) b.html = terminalText(b.body, b.kind !== 'user')
  return b
}) : [])
const hit = computed(() => {
  const m = props.match
  if (!m) return null
  const block = blocks.value.find(b => b.offset <= m.offset && b.end > m.offset)
  if (!block) return null
  return { block, left: props.text.slice(block.offset, m.offset), word: props.text.slice(m.offset, m.offset + m.length),
    right: props.text.slice(m.offset + m.length, block.end) }
})
watch(hit, async value => {
  if (!value) return
  await nextTick()
  const mark = el.value?.querySelector('mark')
  if (!mark) return
  const fold = mark.closest('details')
  if (fold) fold.open = true
  const pane = el.value.closest('.transcript')
  pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2
}, { immediate: true })
</script>
<template>
  <div class="sheet" :data-start="page.start" ref="el">
    <div v-for="b in blocks" :key="b.offset" class="entry" :class="b.kind">
      <details v-if="b.fold">
        <summary><span>{{ b.label }}</span><small v-if="b.count > 1">{{ b.count }} 条</small></summary>
        <pre v-if="hit?.block === b">{{ hit.left }}<mark>{{ hit.word }}</mark>{{ hit.right }}</pre>
        <template v-else-if="b.files?.length">
          <div v-for="file in b.files" :key="file.path">
            <strong>{{ file.path }}</strong>
            <pre><span v-for="(line, n) in file.lines" :key="n" :class="{added:line.startsWith('+'), removed:line.startsWith('-')}">{{ line + '\n' }}</span></pre>
          </div>
          <details><summary>原始记录</summary><pre>{{ b.body }}</pre></details>
        </template>
        <pre v-else>{{ b.body }}</pre>
      </details>
      <pre v-else-if="hit?.block === b">{{ hit.left }}<mark>{{ hit.word }}</mark>{{ hit.right }}</pre>
      <div v-else-if="b.html" class="prose" v-html="b.html"></div>
      <pre v-else class="mobile-output">{{ b.body }}</pre>
    </div>
  </div>
</template>
<style scoped>
.sheet { color:#fff; overflow-wrap:anywhere; }
.entry { padding-left:2ch; position:relative; margin-block:1em; }
.entry::before { content:'•'; color:#88d594; position:absolute; left:0 }
.user { background:#242424; padding-block:.45em; }
.user .prose { white-space:pre-wrap }
.prose :deep(.wide) { letter-spacing:calc(2ch - 1em) }
.user::before { content:'›'; color:#fff; font-weight:bold }
.progress::before,.answer::before { color:#fff }
.progress { color:#dedede }
.failed,.error,.failed::before,.error::before { color:#ff8585 }
.tool,.output,.command,.failed,.edit { margin-block:.25em }
.added { color:#93dfa1 }
.removed { color:#ff9494 }
.edit { color:#a3e0ad }
summary { cursor:pointer; display:flex; align-items:baseline; gap:1ch; list-style:none }
summary::-webkit-details-marker { display:none }
summary span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
summary::after { content:'›'; color:#a1a1aa }
details[open] summary::after { content:'⌄' }
summary small { color:#aaa; white-space:nowrap }
pre,.prose :deep(pre) { margin:0; font:inherit; white-space:pre-wrap; overflow-wrap:anywhere }
details pre { color:#b8bbc0; padding: .35em 0 .4em 1ch; border-left:1px solid #444 }
mark { background:#ffdf83; color:#141414 }
.prose :deep(:is(h1,h2,h3,h4,h5,h6)) { font-size:1em; font-weight:bold; margin:1em 0 0; color:#fff }
.prose :deep(:is(h1,h2)) { text-decoration:underline }
.prose :deep(p) { margin:1em 0; white-space:pre-wrap }
.prose :deep(:first-child) { margin-top:0 }
.prose :deep(:last-child) { margin-bottom:0 }
.prose :deep(code) { color:#68dce2; font:inherit }
.prose :deep(a) { color:#76c8ff; text-decoration:underline }
.prose :deep(:is(ul,ol)) { padding-left:3ch }
.prose :deep(blockquote) { color:#aaa; padding-left:1ch; border-left:2px solid #777 }
.prose :deep(table) { display:block; overflow:auto; border-collapse:collapse; }
.prose :deep(:is(td,th)) { text-align:left; padding:0 1ch; border:1px solid #555; white-space:nowrap }
</style>
