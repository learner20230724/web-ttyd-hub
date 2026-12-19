<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { hubUrl } from '../utils/base.mjs'
import { scopedStorageKey } from '../utils/session-metadata.mjs'

const props = defineProps({ target: Object })
const emit = defineEmits(['select'])
const devices = ref([]), nav = ref(null)
const guideKey = scopedStorageKey('web-ttyd-hub.device-tour.v1')
const guide = ref(true)
try { guide.value = !localStorage.getItem(guideKey) } catch {}
function finish() {
  if (!guide.value) return
  guide.value = false
  try { localStorage.setItem(guideKey, '1') } catch {}
}

const busy = ref(false), issue = ref('')
let request
async function refresh() {
  if (busy.value) return
  busy.value = true
  issue.value = ''
  const controller = request = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 10000)
  try {
    const response = await fetch(hubUrl('/api/devices'), { cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw new Error()
    const { devices: rows } = await response.json()
    if (request !== controller) return
    if (!Array.isArray(rows) || rows.length < 2 || rows.filter(d => d.local).length !== 1 ||
        rows.some(d => typeof d.id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(d.id) ||
          typeof d.label !== 'string' || typeof d.local !== 'boolean' || typeof d.available !== 'boolean') ||
        new Set(rows.map(d => d.id)).size !== rows.length) throw new Error()
    devices.value = rows
    // A newly removed target must never resolve to the local machine.
    if (props.target) {
      const match = rows.find(d => !d.local && d.id === props.target.id)
      emit('select', match || { ...props.target, available: false })
      if (!match?.available) issue.value = match ? '这台设备还未接入' : '设备已移出名单'
    }
  } catch {
    if (props.target) issue.value = '无法更新设备列表，请检查网络和登录状态'
  } finally {
    clearTimeout(deadline)
    busy.value = false
  }
}
function home() {
  issue.value = ''
  emit('select', null)
  nextTick(() => nav.value?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block:'nearest', inline:'nearest' }))
}
function choose(device, event) {
  event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (device.local) return home()
  issue.value = ''
  emit('select', device)
}
onMounted(refresh)
onBeforeUnmount(() => { request?.abort(); request = null })
defineExpose({ home, finish, refresh })
</script>

<template>
  <div v-if="devices.length" class="device-switcher">
    <nav ref="nav" class="device-nav" :class="{ compact: devices.length >= 4 && devices.length <= 6 }" aria-label="终端设备">
      <button v-for="device of devices" :key="device.id" type="button"
        :data-device="device.id" :aria-pressed="target ? target.id === device.id : device.local"
        :class="{ pending: !device.local && !device.available }"
        :title="device.local || device.available ? device.label : device.label + ' · 未接入'"
        @click="choose(device, $event)">
        <span>{{ device.label }}</span>
        <small v-if="!device.local && !device.available">未接入</small>
      </button>
    </nav>
    <div v-if="guide" class="device-guide" role="status">
      <span>{{ !target ? '选择设备打开终端，切回时可以继续原会话。' :
        target.available ? '点终端输入命令，顶部高亮的是当前设备。' : '请选择已接入的设备。' }}</span>
      <button type="button" @click="finish">跳过</button>
    </div>
    <span v-if="issue || busy" role="status" class="device-notice">{{ busy ? '正在核对设备…' : issue }}</span>
  </div>
</template>

<style scoped>
.device-switcher { flex:none; min-width:0; border-bottom:1px solid var(--border-color); background:#0c1525; }
.device-nav { display:flex; align-items:stretch; gap:4px; padding:0 12px; overflow-x:auto; scrollbar-width:thin; }
button { font:inherit; background:none; border:none; color:inherit; cursor:pointer; }
button:focus-visible { outline:2px solid #7dd3fc; outline-offset:-3px; }
.device-nav button {
  flex:none; display:inline-flex; align-items:center; justify-content:center; gap:6px;
  min-height:42px; padding:0 14px; color:#c3cfde; font-size:14px; white-space:nowrap;
  border-top:2px solid transparent; border-bottom:2px solid transparent;
}
.device-nav small { font-size:11px; color:#a3b3c6; }
.device-nav button.pending { color:#a3b3c6; }
.device-nav button:hover { background:#15263a; }
.device-nav button[aria-pressed=true] { color:#9cdefd; background:#132b40; border-bottom-color:#4ec4fc; font-weight:600; }
.device-guide, .device-notice { display:flex; align-items:center; gap:10px; background:#132b40; font-size:13px; color:#c3e6fd; padding:0 16px; }
.device-guide button { color:#9cdefd; min-height:36px; padding:0 8px; white-space:nowrap; text-decoration:underline; }
.device-notice { padding-block:6px; }
@media (max-width:768px) {
  .device-nav { padding:0 4px; gap:0; scrollbar-width:none; }
  .device-nav button { padding:0 10px; min-height:40px; font-size:13px; }
  .device-guide { justify-content:space-between; gap:4px; padding:2px 8px 2px 12px; font-size:12px; }
}
@media (max-width:640px) and (min-height:480px) {
  .device-nav.compact { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); }
  .device-nav.compact button { padding:0 3px; flex-direction:column; gap:0; line-height:1.25; }
  .device-nav.compact span { max-width:100%; overflow:hidden; text-overflow:ellipsis; }
}
</style>
