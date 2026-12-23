<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { deviceId, devicePath, gatewayPath, remotePage } from '../utils/base.mjs'
import { pageHidden, receiveVisibility } from '../utils/page-visibility.mjs'
import { untilAbort } from '../utils/request-deadline.mjs'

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

const issue = ref(''), busy = ref(false), login = ref(false)
const offline = ref(navigator.onLine === false)
const secureEntry = ref(''), expanded = ref(false), address = ref(null), copyResult = ref('')
const inApp = /\bTTYdHub\b/.test(navigator.userAgent)

// The legacy proxy can advertise its public entry without granting access to
// the device API. Never forward a session, credentials or draft to another origin.
function advertisedEntry(response) {
  const value = response.headers.get('X-Hub-Secure-Entry')
  if (!value || location.protocol !== 'http:' || remotePage) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin + '/' === value ? value : ''
  } catch { return '' }
}
function copyAddress() {
  // The old HTTP WebView doesn't provide navigator.clipboard.
  const selection = window.getSelection()
  selection?.selectAllChildren(address.value)
  let copied = false
  try { copied = document.execCommand('copy') } catch {}
  if (copied) selection?.removeAllRanges()
  copyResult.value = copied ? '地址已复制' : '请长按地址复制'
}

let request, timer, retryDelay = 3000, transient = false, hidden = pageHidden()
function resume(event) {
  const wasHidden = hidden
  receiveVisibility(event)
  hidden = pageHidden()
  offline.value = navigator.onLine === false
  if (hidden || offline.value) clearTimeout(timer)
  else if (transient && (wasHidden || event.persisted || event.type === 'online')) refresh()
}
async function refresh() {
  if (busy.value) return
  clearTimeout(timer)
  busy.value = true
  transient = false
  const controller = request = new AbortController()
  const { signal } = controller
  const deadline = setTimeout(() => controller.abort(), 10000)
  try {
    const response = await untilAbort(fetch(gatewayPath + '/api/devices', {
      cache:'no-store', signal, redirect:'manual', headers:{ Accept:'application/json' }
    }), signal)
    if (request !== controller) return
    login.value = response.status === 401 || response.type === 'opaqueredirect'
    if (login.value) { issue.value = '登录已失效'; return }
    if (response.status === 403) {
      secureEntry.value = advertisedEntry(response)
      issue.value = secureEntry.value ? '' : '当前入口无权读取设备列表'
      return
    }
    if (response.status === 404 && !remotePage) { issue.value = ''; return }
    if (!response.ok) throw new Error()
    const { devices: rows } = await untilAbort(response.json(), signal)
    if (request !== controller) return
    if (!Array.isArray(rows) || rows.length > 64 || rows.filter(d => d.local).length !== 1 ||
        rows.some(d => typeof d.id !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(d.id) ||
          typeof d.label !== 'string' || !d.label.trim() || typeof d.local !== 'boolean' || typeof d.available !== 'boolean') ||
        new Set(rows.map(d => d.id)).size !== rows.length) throw new Error()
    issue.value = ''
    retryDelay = 3000
    if (rows.length === 1 && !remotePage) return
    devices.value = rows
    nextTick(() => nav.value?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block:'nearest', inline:'nearest' }))
    if (selected.value) document.title = selected.value.label + ' · TTYd Hub'
    if (!remotePage) return
    if (!selected.value) issue.value = '设备不在授权名单中'
    else if (!selected.value.available) issue.value = '设备尚未接入'
    else emit('activate')
  } catch {
    if (request !== controller) return
    issue.value = signal.aborted ? '设备列表读取超时' : '设备列表暂时不可用'
    transient = true
  } finally {
    clearTimeout(deadline)
    busy.value = false
    if (request === controller && transient && !pageHidden() && !offline.value) {
      timer = setTimeout(refresh, retryDelay)
      retryDelay = Math.min(30000, retryDelay * 2)
    }
  }
}
function choose(device) {
  if (device === selected.value) return
  // Full navigation gives each Hub an independent store, socket and draft lifecycle.
  location.assign(device.local ? gatewayPath + '/' : devicePath(device.id) + '/')
}
function retry() {
  if (login.value) location.reload()
  else if (issue.value) refresh()
  else emit('retry')
}
const events = ['online', 'offline', 'hub:visibility', 'pageshow']
onMounted(() => {
  for (const event of events) window.addEventListener(event, resume)
  document.addEventListener('visibilitychange', resume)
  refresh()
})
onBeforeUnmount(() => {
  for (const event of events) window.removeEventListener(event, resume)
  document.removeEventListener('visibilitychange', resume)
  clearTimeout(timer)
  request?.abort()
  request = null
})
</script>

<template>
  <div v-if="secureEntry" class="device-switcher">
    <div class="device-guide device-notice">
      <span>当前为单机入口</span>
      <button v-if="inApp" type="button" :aria-expanded="expanded" aria-controls="device-entry"
        @click="expanded = !expanded; copyResult = ''">{{ expanded ? '收起' : '切换到多机版' }}</button>
      <a v-else :href="secureEntry" rel="noreferrer" target="_blank">打开多机版</a>
    </div>
    <div v-if="expanded" id="device-entry">
      <div class="device-address">
        <span ref="address">{{ secureEntry }}</span>
        <button type="button" @click="copyAddress">复制地址</button>
      </div>
      <span role="status" v-if="copyResult">{{ copyResult }}。</span>按返回键，选「添加服务器」，粘贴地址并登录。未发送的草稿留在原入口。
    </div>
  </div>
  <div v-else-if="issue && !waiting" class="device-guide device-notice" role="status">
    <span>{{ busy ? '正在读取设备列表…' : issue }}</span>
    <button type="button" :disabled="busy" @click="retry">{{ login ? '重新登录' : '重新检查' }}</button>
  </div>
  <div v-if="devices.length" class="device-switcher">
    <nav ref="nav" class="device-nav" :class="{ compact: devices.length >= 4 && devices.length <= 6 }" aria-label="终端设备">
      <button v-for="device of devices" :key="device.id" type="button"
        :data-device="device.id" :aria-pressed="selected === device" :disabled="offline"
        :class="{ pending: !device.local && !device.available }"
        :title="device.local || device.available ? device.label : device.label + ' · 未接入'"
        @click="choose(device)">
        <span>{{ device.label }}</span>
        <small v-if="!device.local && !device.available">未接入</small>
      </button>
    </nav>
    <div v-if="offline" class="device-guide" role="status">网络已断开，联网后可切换设备</div>
    <div v-else-if="guide && !waiting" class="device-guide" role="status">
      <span>{{ !remotePage ? '选择一台设备，打开它的会话列表。' :
        '点击会话列表，继续已有会话或新建终端。' }}</span>
      <button type="button" @click="finish">跳过</button>
    </div>
  </div>
  <div v-if="waiting" class="device-offline" role="status">
    <strong v-if="selected">{{ selected.label }}</strong>
    <span>{{ busy ? '正在读取设备列表…' : issue || (failed ? '设备连接中断，正在重试…' : '正在连接…') }}</span>
    <div>
      <button v-if="issue || failed" type="button" :disabled="busy" @click="retry">{{ login ? '重新登录' : '重新检查' }}</button>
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
.device-guide button, .device-guide a, .device-address button { color:#9cdefd; min-height:36px; padding:0 8px; white-space:nowrap; text-decoration:underline; display:inline-flex; align-items:center; }
.device-notice { flex:none; }
#device-entry { font-size:13px; line-height:1.5; padding:0 12px 10px; color:#c3cfde; max-height:40dvh; overflow:auto; }
.device-address { display:flex; align-items:center; justify-content:space-between; gap:6px; }
.device-address span { user-select:all; -webkit-user-select:all; overflow-wrap:anywhere; color:#eef6ff; }
#device-entry [role=status] { color:#9cdefd; }
.device-offline { flex:1; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:10px; color:#b8c8db; }
.device-offline strong { font-size:16px; color:#eef6ff; }
.device-offline a, .device-offline button { display:inline-block; padding:10px 16px; line-height:24px; color:#9cdefd; }
.device-offline button { border-radius:6px; background:#19344b; }
button:disabled { opacity:.6; cursor:default; }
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
