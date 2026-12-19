<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { hubUrl } from '../utils/base.mjs'

const props = defineProps({ device: { type: Object, required: true } })
const emit = defineEmits(['return', 'interact', 'refresh'])
const host = ref(null), stage = ref(null)
const phase = ref('connecting'), message = ref('')
const ready = computed(() => phase.value === 'ready')
const keys = [['Esc','\x1b'], ['Tab','\t'], ['←','D'], ['↑','A'], ['↓','B'], ['→','C'], ['^C','\x03'], ['回车','\r']]
let terminal, fit, socket, timer, observer
function send(packet) {
  if (socket?.readyState !== WebSocket.OPEN || (!ready.value && packet.type !== 'resize')) return
  socket.send(JSON.stringify(packet))
}
function input(data) {
  if (!ready.value || socket?.readyState !== WebSocket.OPEN) return
  if (data.length > 1024 * 1024 || socket.bufferedAmount > 1024 * 1024) {
    message.value = '本次输入未发送，请稍后分段粘贴'
    return
  }
  message.value = ''
  // 16k UTF-16 code units stay within the 64 KiB server frame limit.
  for (let i = 0; i < data.length;) {
    let end = Math.min(data.length, i + 16384)
    if (end < data.length && /[\uD800-\uDBFF]/.test(data[end-1])) end--
    send({ type:'input', data:data.slice(i, end) })
    i = end
  }
}
function press(data) {
  if (!ready.value) return
  emit('interact')
  terminal.focus()
  terminal.input(/^[ABCD]$/.test(data) ? '\x1b' + (terminal.modes.applicationCursorKeysMode ? 'O' : '[') + data : data, true)
}
function resize() {
  if (!terminal || !host.value?.clientWidth || !host.value.clientHeight) return
  const size = fit.proposeDimensions()
  if (size) terminal.resize(Math.min(400, size.cols), Math.min(150, size.rows))
}
function viewport() {
  const outer = stage.value?.parentElement
  if (outer && window.visualViewport) outer.style.maxHeight = Math.ceil(window.visualViewport.height) + 'px'
}
function stop(status = '已断开', detail = '') {
  clearTimeout(timer)
  phase.value = status
  message.value = detail
  const previous = socket
  socket = null
  previous?.close()
  if (terminal) {
    terminal.options.disableStdin = true
    terminal.blur()
  }
}
function connect() {
  if (!props.device.available || socket) return
  if (!navigator.onLine) { stop('网络已断开'); return }
  message.value = ''
  phase.value = 'connecting'
  terminal?.dispose()
  const term = terminal = new Terminal({
    disableStdin:true, cursorBlink:true, scrollback:10000, fontSize:window.innerWidth < 600 ? 14 : 15,
    fontFamily:'Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    scrollOnUserInput:true, theme:{background:'#080f1b', foreground:'#edf3fb',cursor:'#7dd3fc'}
  })
  fit = new FitAddon()
  term.loadAddon(fit)
  term.open(host.value)
  host.value.terminal = term
  resize()
  const url = new URL(hubUrl('/ws/devices/' + encodeURIComponent(props.device.id)), location.href)
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const current = socket = new WebSocket(url)
  timer = setTimeout(() => { if (current === socket) stop('连接超时', '请检查设备和网络') }, 30000)
  term.onResize(({cols,rows}) => { if (current === socket) send({ type:'resize', cols, rows }) })
  term.onData(data => { if (current === socket) input(data) })
  term.attachCustomKeyEventHandler(e => {
    if (e.type !== 'keydown' || (!e.ctrlKey && !e.metaKey)) return true
    if (e.key.toLowerCase() === 'v') return false
    if (e.key.toLowerCase() === 'c' && term.hasSelection()) {
      document.execCommand('copy')
      e.preventDefault()
      return false
    }
    return true
  })
  current.onopen = () => {
    if (current === socket) send({type:'resize', cols:term.cols, rows:term.rows})
  }
  current.onmessage = event => {
    if (socket !== current) return
    let packet
    try { packet = JSON.parse(event.data) } catch { stop('连接异常'); return }
    if (packet.type === 'ready') {
      clearTimeout(timer)
      phase.value = 'ready'
      term.options.disableStdin = false
      if (!matchMedia('(pointer: coarse)').matches && document.hasFocus()) term.focus()
    } else if (packet.type === 'output' && typeof packet.data === 'string') {
      term.write(packet.data)
    } else if (packet.type === 'error') {
      stop('连接失败', packet.message || '请检查设备和网络')
    } else if (packet.type === 'exit') stop('终端已退出')
  }
  current.onclose = current.onerror = () => {
    if (socket === current) stop('连接已断开', '请检查网络和登录状态')
  }
}
function offline() { if (socket) stop('网络已断开') }
function interact() {
  if (ready.value) {
    emit('interact')
    terminal.focus()
  }
}
onMounted(() => {
  viewport()
  window.visualViewport?.addEventListener('resize', viewport)
  window.addEventListener('offline', offline)
  observer = new ResizeObserver(resize)
  observer.observe(host.value)
  connect()
})
watch(() => props.device.available, allowed => {
  if (allowed) connect()
  else stop()
}, { flush:'post' })
onBeforeUnmount(() => {
  stop()
  observer?.disconnect()
  window.removeEventListener('offline', offline)
  window.visualViewport?.removeEventListener('resize', viewport)
  stage.value.parentElement.style.removeProperty('max-height')
  terminal?.dispose()
})
</script>

<template>
  <section ref="stage" class="remote-terminal" :aria-label="device.label + ' 终端'">
    <div class="remote-bar">
      <button type="button" class="back" @click="emit('return')">返回</button>
      <strong :title="device.label">{{ device.label }}</strong>
      <span role="status" :class="{ ready }">{{ !device.available ? '未接入' : ready ? '已连接' : phase === 'connecting' ? '正在连接' : phase }}</span>
      <button v-if="!device.available" type="button" @click="emit('refresh')">重新检查</button>
      <button v-else-if="ready || phase === 'connecting'" type="button" @click="stop()">{{ ready ? '断开连接' : '取消' }}</button>
      <button v-else type="button" class="retry" @click="connect">重新连接</button>
    </div>
    <div v-if="message" role="alert" class="remote-note">{{ message }}</div>
    <div v-if="!device.available" class="remote-unavailable">此设备还未配置远程终端</div>
    <div ref="host" v-show="device.available" class="remote-host" :aria-label="device.label + ' 终端输入区'"
      @pointerdown="interact" @keydown="emit('interact')"></div>
    <div v-if="device.available" class="remote-keys" role="group" aria-label="终端辅助键">
      <button v-for="[label,data] of keys" :key="label" type="button" :disabled="!ready"
        @mousedown.prevent @click="press(data)">{{ label }}</button>
    </div>
  </section>
</template>

<style scoped>
.remote-terminal { flex:1; min-height:0; display:flex; flex-direction:column; background:#080f1b; }
.remote-bar { display:flex; align-items:center; gap:12px; font-size:13px; border-bottom:1px solid #233249; background:#0f172a; padding:0 10px; }
.remote-bar strong { font-size:14px; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.remote-bar span { flex:none; margin-right:auto; color:#bec9da; }
.remote-bar .ready { color:#6ee7b7; }
.remote-note { padding:6px 16px; color:#fcd79d; font-size:13px; background:#2f2418; }
.remote-unavailable { margin:auto; text-align:center; color:#b8c8db; }
button { flex:none; min-height:42px; padding:0 10px; border:none; font:inherit; color:#b8c8db; background:transparent; cursor:pointer; }
button:hover, button:focus-visible { color:#eef6ff; background:#1a2c42; }
button.retry { color:#7dd3fc; }
.remote-host { flex:1; min-height:0; overflow:hidden; padding:8px 0 6px 10px; }
.remote-host :deep(.xterm) { height:100%; }
.remote-keys { display:none; }
@media (pointer:coarse), (max-width:768px) {
  .remote-bar { gap:7px; padding:0 4px; }
  .remote-bar button { padding:0 7px; }
  .remote-host { padding:6px 0 2px 4px; }
  .remote-keys { display:flex; background:#101a2d; padding:2px 3px calc(2px + env(safe-area-inset-bottom)); }
  .remote-keys button { padding:0; font-size:13px; flex:1; }
  .remote-keys button:disabled { opacity:.45; }
  .remote-keys button:active { background:#253955; }
}
</style>
