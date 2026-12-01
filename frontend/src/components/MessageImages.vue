<script setup>
import { ref } from 'vue'
import { prepareGallerySave } from '../utils/gallery-save.mjs'
import { hubUrl } from '../utils/base.mjs'
const props = defineProps({ images: Array, sessionName: String, generation: String })
const emit = defineEmits(['loaded'])
const expanded = ref(null), viewer = ref(null)
const nativeGallery = /\bTTYdHubGallery\/1\b/.test(navigator.userAgent)
const failures = ref({}), attempts = ref({})
function url(id) {
  const params = new URLSearchParams()
  if (props.generation) params.set('generation', props.generation)
  if (attempts.value[id]) params.set('retry', attempts.value[id])
  const query = params.toString()
  return hubUrl(`/api/sessions/${encodeURIComponent(props.sessionName)}/images/${encodeURIComponent(id)}${query ? '?' + query : ''}`)
}
let backdropPress = null
function startBackdropPress(event) {
  backdropPress = event.isPrimary && event.target === viewer.value ? { x: event.clientX, y: event.clientY } : null
}
function closeBackdrop(event) {
  if (backdropPress && Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y) < 10)
    viewer.value.close()
  backdropPress = null
}
function open(id) {
  backdropPress = null
  if (failures.value[id]) {
    delete failures.value[id]
    attempts.value[id] = (attempts.value[id] || 0) + 1
    return
  }
  expanded.value = id
  viewer.value.showModal()
}
</script>
<template>
  <div class="message-images">
    <button v-for="image in images" :key="image.id" type="button" class="image-preview"
      :aria-label="failures[image.id] ? '重新加载图片' : '放大图片'" @click="open(image.id)">
      <span v-if="failures[image.id]">重试图片</span>
      <img v-else :src="url(image.id)" alt="会话图片" loading="lazy" @error="failures[image.id] = true" @load="emit('loaded')">
    </button>
    <dialog ref="viewer" class="image-viewer" aria-label="回复图片" @close="expanded = null" @pointerdown="startBackdropPress" @pointercancel="backdropPress = null" @click.self="closeBackdrop">
      <div class="viewer-actions">
        <a v-if="expanded && nativeGallery" href="ttydhub-gallery://save/" @click="prepareGallerySave($event, url(expanded), expanded)">保存到相册</a>
        <a v-else-if="expanded" :href="url(expanded)" :download="'TTYd-' + expanded">下载图片</a>
        <button type="button" @click="viewer.close()">关闭图片 ×</button>
      </div>
      <img v-if="expanded" :src="url(expanded)" alt="放大的会话图片">
    </dialog>
  </div>
</template>
<style scoped>
.message-images { display:flex; gap:12px; flex-wrap:wrap; margin-top:8px; }
.image-preview { display:block; max-width:100%; padding:0; border:1px solid #40516b; border-radius:10px; overflow:hidden; background:#101827; cursor:zoom-in; }
.image-preview img { display:block; max-width:100%; max-height:420px; min-height:48px; object-fit:contain; }
.image-preview > span { display:block; color:#ced8e6; padding:6px; }
.image-viewer[open] { position:fixed; inset:0; margin:0; width:100%; height:100%; max-width:none; max-height:none; box-sizing:border-box; z-index:100; background:#080d16f5; border:0; padding:max(8px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(12px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left)); display:grid; grid-template-rows:auto minmax(0, 1fr); row-gap:8px; }
.image-viewer img { place-self:center; width:auto; height:auto; max-width:100%; max-height:100%; touch-action:pan-x pan-y pinch-zoom; }
.viewer-actions { display:flex; justify-content:flex-end; gap:8px; pointer-events:none; }
.viewer-actions > * { display:inline-flex; align-items:center; min-height:44px; box-sizing:border-box; border:0; border-radius:8px; padding:8px 14px; color:white; background:#25364b; font:inherit; text-decoration:none; cursor:pointer; pointer-events:auto; }
</style>
