<script setup>
import { ref, onBeforeUnmount } from 'vue'
import { pastedFiles, splitPastedFiles } from '../utils/clipboard-files.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'
import { insertTerminalImages } from '../utils/terminal-images.mjs'
import { draftKey, sameDraft } from '../utils/session-drafts.mjs'
import { hubUrl } from '../utils/base.mjs'
const props = defineProps({ session: Object, modelValue: { type: Array, default: () => [] }, disabled: Boolean, compact: Boolean, insertIntoTerminal: Boolean, attachUploaded: Function, pasteDocuments: Function, previewTarget: String })
const emit = defineEmits(['update:modelValue', 'busy', 'error'])
const picker = ref(null), uploading = ref(false)
const pendingPreviews = ref([])
function clearPreviews() {
  for (const preview of pendingPreviews.value) URL.revokeObjectURL(preview.url)
  pendingPreviews.value = []
}
let disposed = false
let request = new AbortController()
let addition = null
// Only a successful batch can release its one pending Enter. Other terminal
// input can clear it, and removal or a later upload never inherits it.
function deferEnter(submit) {
  if (!addition) return false
  addition.submit = submit
  return true
}
onBeforeUnmount(() => { disposed = true; request.abort(); clearPreviews() })
async function addFiles(files, fromClipboard = false) {
  let selected = Array.from(files || [])
  if (picker.value) picker.value.value = ''
  if (!selected.length) return
  if (props.disabled || uploading.value) { emit('error', fromClipboard ? '正在处理附件，请稍后再粘贴' : '当前无法添加图片，请稍后重选'); return }
  const session = props.session
  const identity = draftKey(session)
  const batch = { submit: null }
  addition = batch
  request = new AbortController()
  let timeout
  uploading.value = true; emit('busy', true); emit('error', '')
  try {
    let documents = []
    if (fromClipboard) {
      const groups = await splitPastedFiles(selected)
      if (disposed || !sameDraft(identity, draftKey(props.session))) return
      selected = groups.images
      documents = groups.documents
    }
    if (selected.length + props.modelValue.length > 8) throw new Error('一次最多添加 8 张图片')
    if (selected.some(file => file.size > 20 * 1024 * 1024)) throw new Error('每张图片最大 20 MB')
    if (selected.some(file => !file.size)) throw new Error('无法读取空图片，请重新选择')
    if (documents.length) {
      if (!(await props.pasteDocuments(documents, selected)) || disposed || !sameDraft(identity, draftKey(props.session))) return
    }
    timeout = setTimeout(() => request.abort(), 60000)
    if (props.compact) pendingPreviews.value = selected.map(file => ({ url: URL.createObjectURL(file), name: file.name || '图片' }))
    for (const file of selected) {
      const res = await untilAbort(fetch(hubUrl(`/api/sessions/${encodeURIComponent(session.name)}/images`), {
        method: 'POST', headers: { 'Content-Type': file.type.startsWith('image/') ? file.type : 'application/octet-stream', 'X-TTYD-Generation': session.createdAt || '', 'X-TTYD-Thread': session.codexThreadId || session.resumeThreadId || '' }, body: file, signal: request.signal,
      }), request.signal)
      const data = await untilAbort(res.json(), request.signal)
      if (!res.ok) throw new Error(data.error || '图片上传失败')
      if (disposed || !sameDraft(identity, draftKey(props.session))) return
      if (!props.modelValue.some(item => item.id === data.id)) {
        const item = { id: data.id, name: file.name || '截图' }
        if (props.insertIntoTerminal) {
          try {
            const receipt = await insertTerminalImages(props.session, [item], request.signal)
            item.inTerminal = true
            item.insertedAt = receipt.receivedAfter
            item.slot = receipt.imagePosition?.slot
            item.count = receipt.imagePosition?.count
            item.handle = receipt.imagePosition?.handle
          } catch {
            if (!disposed) emit('error', '未确认图片已加入终端，请先查看实时终端')
            return
          }
          if (disposed || !sameDraft(identity, draftKey(props.session))) return
        }
        emit('update:modelValue', [...props.modelValue, item])
      }
      const preview = pendingPreviews.value.shift()
      if (preview) URL.revokeObjectURL(preview.url)
    }
    if (props.attachUploaded && !(await props.attachUploaded())) return
  } catch (error) {
    if (!disposed) emit('error', request.signal.aborted ? '添加图片超时，请重新选择' : error.message)
    return
  } finally {
    addition = null
    clearTimeout(timeout)
    clearPreviews()
    uploading.value = false
    if (!disposed) emit('busy', false)
  }
  if (!disposed && sameDraft(identity, draftKey(props.session))) batch.submit?.()
}
async function remove(item) {
  if (uploading.value || props.disabled) return
  if (!item.inTerminal) {
    emit('update:modelValue', props.modelValue.filter(image => image.id !== item.id))
    return
  }
  const session = props.session
  const attached = props.modelValue.filter(image => image.inTerminal)
  // Older mobile drafts only stored insertion order.
  const slot = item.slot ?? attached.indexOf(item) + 1
  const count = attached.at(-1)?.count ?? attached.length
  request = new AbortController()
  const timeout = setTimeout(() => request.abort(), 10000)
  uploading.value = true; emit('busy', true); emit('error', '')
  try {
    const response = await untilAbort(fetch(hubUrl(`/api/sessions/${encodeURIComponent(session.name)}/images/${item.id}/remove-from-input`), {
      method: 'POST', signal: request.signal, headers: {
        'Content-Type': 'application/json', 'X-TTYD-Generation': session.createdAt || '',
        'X-TTYD-Thread': session.codexThreadId || session.resumeThreadId || '',
      }, body: JSON.stringify({ slot, count, insertedAt: item.insertedAt, handle: item.handle }),
    }), request.signal)
    const data = await untilAbort(response.json(), request.signal)
    if (!response.ok) throw new Error(data.error?.replace('请查看全文', '请查看实时终端') || '图片移除失败')
    if (disposed || draftKey(props.session) !== draftKey(session)) return
    emit('update:modelValue', props.modelValue.filter(image => image.id !== item.id).map(image => {
      if (!image.inTerminal) return image
      const previous = image.slot ?? attached.indexOf(image) + 1
      return { ...image, slot: previous > slot ? previous-1 : previous, count: count-1 }
    }))
  } catch (error) { if (!disposed) emit('error', request.signal.aborted ? '未确认移除，请查看实时终端' : error.message) }
  finally { clearTimeout(timeout); uploading.value = false; if (!disposed) emit('busy', false) }
}
function paste(event) {
  const files = pastedFiles(event.clipboardData)
  if (!files.length) return false
  event.preventDefault()
  event.stopImmediatePropagation()
  void addFiles(files, true)
  return true
}
defineExpose({ addFiles, paste, deferEnter })
</script>
<template>
  <div class="image-attachments">
    <input ref="picker" class="image-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple @change="addFiles($event.target.files)">
    <button type="button" class="image-pick" :class="{ compact }" aria-label="添加图片" :title="uploading ? '上传中…' : '添加图片'" :disabled="disabled || uploading" @click="picker.click()"><span v-if="compact && uploading" aria-hidden="true">…</span><svg v-else-if="compact" aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.5"/><path d="m3 17 5-5 4 4 3-3 6 6"/></svg><span v-else>{{ uploading ? '上传中…' : '添加图片' }}</span></button>
    <Teleport :to="previewTarget || 'body'" :disabled="!previewTarget" defer>
    <div v-for="preview in pendingPreviews" :key="preview.url" class="attachment pending-attachment" aria-busy="true">
      <img :src="preview.url" :alt="preview.name">
    </div>
    <div v-for="(item, index) in modelValue" :key="`${item.id}:${index}`" class="attachment">
      <img :src="hubUrl(`/api/sessions/${encodeURIComponent(session.name)}/images/${item.id}`)" :alt="item.name">
      <button type="button" :disabled="disabled || uploading" :aria-label="`移除图片 ${item.name}`" @click="remove(item)">×</button>
    </div>
    </Teleport>
  </div>
</template>
<style scoped>
.image-attachments { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:8px; }
.image-file-input { display:none; }
button { min-height:36px; border:1px solid #40516b; border-radius:8px; background:#25364b; color:#e2e8f0; padding:6px 10px; cursor:pointer; }
button:disabled { opacity:.55; cursor:default; }
.image-pick.compact { min-height:36px; min-width:36px; font-size:23px; padding:0 6px; background:transparent; border:0; }
.attachment { display:inline-block; margin:0 8px 8px 0; position:relative; width:64px; height:56px; }
.attachment img { width:100%; height:100%; object-fit:cover; border-radius:6px; }
.attachment button { position:absolute; top:-5px; right:-5px; min-height:30px; width:30px; padding:0; border-radius:50%; background:#131c2a; }
</style>
