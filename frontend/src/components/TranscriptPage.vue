<script setup>
import { computed, ref, watch, nextTick } from 'vue'
import { blocksFor } from '../utils/transcript-blocks.mjs'
const props = defineProps({ page: Object, text: String, match: Object })
const el = ref(null)
const blocks = computed(() => props.text ? blocksFor(props.page) : [])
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
  const pane = el.value.closest('.transcript')
  pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 2
}, { immediate: true })
</script>
<template>
  <div class="sheet" :data-start="page.start" ref="el">
    <div v-for="b in blocks" :key="b.offset" class="entry" :class="b.kind">
      <pre v-if="hit?.block === b">{{ hit.left }}<mark>{{ hit.word }}</mark>{{ hit.right }}</pre>
      <details v-else-if="b.fold">
        <summary>{{ b.title }}</summary>
        <pre>{{ b.body }}</pre>
      </details>
      <template v-else>
        <strong v-if="b.title">{{ b.title }}</strong>
        <pre class="mobile-output">{{ b.body }}</pre>
      </template>
    </div>
  </div>
</template>
<style scoped>
.sheet { color:#f1f5f9; overflow-wrap:anywhere; }
.entry { margin-block: .85em; }
.entry:has(details) { margin-block:.2em; }
strong { color:#9acff2; }
summary { cursor:pointer; color:#a6b1c0; }
.failed summary,.error strong { color:#ff9898; }
pre { margin:0; font:inherit; white-space:pre-wrap; overflow-wrap:anywhere; }
details pre { color:#ced5df; padding:.4em 1ch; border-left:1px solid #475569; }
mark { background:#ffdf83; color:#141414; }
</style>
