<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { deviceId, devicePath, gatewayPath, remotePage } from '../utils/base.mjs'

const props = defineProps({ waiting:Boolean, failed:Boolean })
const emit = defineEmits(['activate', 'retry'])
const devices = ref([]), nav = ref(null)
const selected = computed(() => devices.value.find(d => remotePage ? !d.local && deviceId === d.id : d.local))
const guideKey = 'web-ttyd-hub.device-tour.v2' + gatewayPath
const guide = ref(true)
try { guide.value = !localStorage.getItem(guideKey) } catch {}
function finish() {
  if (!guide.value) return
  guide.value = false
  try { localStorage.setItem(guideKey, '1') } catch {}
}
function interact(event) {
  if (remotePage && guide.value && event.target.closest('button, textarea, .session-card, .terminal-host')) finish()
}
defineExpose({ interact })

const issue = ref(''), busy = ref(false)
let request, timer
async function refresh() {
  if (busy.value) return
  clearTimeout(timer)
  busy.value = true
  issue.value = ''
  const controller = request = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 10000)
  try {
    const response = await fetch(gatewayPath + '/api/devices', { cache:'no-store', signal:controller.signal })
    if (!response.ok) throw new Error()
    const { devices: rows } = await response.json()
    if (request !== controller) return
    if (!Array.isArray(rows) || rows.length < 2 || rows.filter(d => d.local).length !== 1 ||
        rows.some(d => typeof d.id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(d.id) ||
          typeof d.label !== 'string' || typeof d.local !== 'boolean' || typeof d.available !== 'boolean') ||
        new Set(rows.map(d => d.id)).size !== rows.length) throw new Error()
    devices.value = rows
    nextTick(() => nav.value?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block:'nearest', inline:'nearest' }))
    if (selected.value) document.title = selected.value.label + ' · TTYd Hub'
    if (!remotePage) return
    if (!selected.value) issue.value = '设备不在授权名单中'
    else if (!selected.value.available) issue.value = '设备尚未接入'
    else emit('activate')
  } catch {
    if (remotePage) issue.value = '无法读取设备列表，请检查网络和登录状态'
  } finally {
    clearTimeout(deadline)
    busy.value = false
    if (request === controller && remotePage && issue.value && deviceId) {
      timer = setTimeout(refresh, 10000)
    }
  }
}
function choose(device) {
  if (device === selected.value) return
  // Full navigation gives each Hub an independent store, socket and draft lifecycle.
  location.assign(device.local ? gatewayPath + '/' : devicePath(device.id) + '/')
}
function retry() {
  if (issue.value) refresh()
  else emit('retry')
}
onMounted(refresh)
onBeforeUnmount(() => { clearTimeout(timer); request?.abort(); request = null })
</script>

<template>
  <div v-if="devices.length" class="device-switcher">
    <nav ref="nav" class="device-nav" :class="{ compact: devices.length >= 4 && devices.length <= 6 }" aria-label="终端设备">
      <button v-for="device of devices" :key="device.id" type="button"
        :data-device="device.id" :aria-pressed="selected === device"
        :class="{ pending: !device.local && !device.available }"
        :title="device.local || device.available ? device.label : device.label + ' · 未接入'"
        @click="choose(device)">
        <span>{{ device.label }}</span>
        <small v-if="!device.local && !device.available">未接入</small>
      </button>
    </nav>
    <div v-if="guide && !waiting" class="device-guide" role="status">
      <span>{{ !remotePage ? '选择一台设备，打开它的会话列表。' :
        '点击会话列表，继续已有会话或新建终端。' }}</span>
      <button type="button" @click="finish">跳过</button>
    </div>
  </div>
  <div v-if="waiting" class="device-offline" role="status">
    <strong v-if="selected">{{ selected.label }}</strong>
    <span>{{ issue || (failed ? '设备连接中断，正在重试…' : '正在连接…') }}</span>
    <div>
      <button v-if="issue || failed" type="button" :disabled="busy" @click="retry">重新检查</button>
      <a v-if="!devices.length" :href="gatewayPath + '/'">返回主机</a>
    </div>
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
.device-guide { display:flex; align-items:center; gap:10px; background:#132b40; font-size:13px; color:#c3e6fd; padding:0 16px; }
.device-guide button { color:#9cdefd; min-height:36px; padding:0 8px; white-space:nowrap; text-decoration:underline; }
.device-offline { flex:1; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:10px; color:#b8c8db; }
.device-offline strong { font-size:16px; color:#eef6ff; }
.device-offline a, .device-offline button { display:inline-block; padding:10px 16px; line-height:24px; color:#9cdefd; }
.device-offline button { border-radius:6px; background:#19344b; }
.device-offline button:disabled { opacity:.6; }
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
