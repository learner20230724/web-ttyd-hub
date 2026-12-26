<script setup>
import { computed, ref, provide, nextTick, watch, defineAsyncComponent, onBeforeUnmount } from "vue";
import { draftKey } from './utils/session-drafts.mjs';
import { scopedStorageKey } from './utils/session-metadata.mjs';
import DeviceNav from "./components/DeviceNav.vue";
import { remotePage } from './utils/base.mjs';
import Sidebar from "./components/Sidebar.vue";
import MobileTerminal from "./components/MobileTerminal.vue";
const TerminalView = defineAsyncComponent(() => import("./components/TerminalView.vue"));
import CreateDialog from "./components/CreateDialog.vue";
import Toast from "./components/Toast.vue";
import { useSessionStore } from "./stores/sessions";
import ttydIcon from "./assets/ttyd-hub-icon.png";

const store = useSessionStore();
const devices = ref(null);
const admitted = ref(!remotePage);
const waiting = computed(() => remotePage && (!admitted.value || !store.loaded || store.cachedSnapshot || store.connectionIssue));
function activate() {
  if (admitted.value) return;
  admitted.value = true;
  store.init();
}
function retryDevice() {
  if (admitted.value) store.fetchSessions().catch(() => {});
}
const sidebarCollapsed = ref(window.innerWidth <= 768);
const showCreateDialog = ref(false);
const historyOnly = ref(false);
function openDialog(history = false) { historyOnly.value = history; showCreateDialog.value = true; }
const toastRef = ref(null);
const readingKey = scopedStorageKey('web-ttyd-hub.mobile-reading.v1');
let savedReading = {};
try { savedReading = JSON.parse(localStorage.getItem(readingKey)) || {}; } catch {}
const navigationOpen = ref(false);
const isMobile = window.matchMedia('(pointer: coarse)').matches;
const mobileDevice = computed(() => isMobile && devices.value?.selected);
const selected = computed(() => store.sessions.find(s => s.name === store.current));
const codexSelected = computed(() => selected.value?.shell === 'codex' || selected.value?.activity?.detected || Boolean(selected.value?.codexThreadId));
const viewPrefix = scopedStorageKey('web-ttyd-hub.session-view.v1');
const viewKey = computed(() => {
  const session = selected.value;
  return session?.createdAt ? viewPrefix + ':' + JSON.stringify([session.name, session.createdAt]) : '';
});
const unsavedChoices = new Map();
const sessionChoice = ref(null);
watch(viewKey, key => {
  sessionChoice.value = unsavedChoices.get(key) || null;
  if (key && !sessionChoice.value) {
    try { sessionChoice.value = localStorage.getItem(key); } catch {}
  }
}, { immediate: true, flush: 'sync' });
const readingPositions = new Map();
const readingRefresh = ref(0);
// The thread can be discovered after launch. Only a different Hub session
// (name + creation time) has its own view preference.
const liveTerminal = computed(() => sessionChoice.value === 'terminal' && selected.value?.status === 'running');
const view = computed(() => {
  if (liveTerminal.value) return 'terminal';
  if (!isMobile && !codexSelected.value) return 'full';
  const choice = sessionChoice.value;
  if (choice === 'full' || choice === 'answer') return choice;
  return isMobile && savedReading.showExecution === true ? 'full' : 'answer';
});
const runningCodex = computed(() => codexSelected.value && selected.value?.status === 'running');
const useReader = computed(() => runningCodex.value ? view.value === 'answer' : isMobile || selected.value?.status === 'stopped');
const terminal = ref(null);
// Cover the first keystrokes between an explicit click and the first verified
// screen, including the lazy import. Never queue an Enter or replay a reconnect.
let opening;
function cancelOpening() {
  if (!opening) return;
  clearTimeout(opening.timer);
  opening = null;
  window.removeEventListener('keydown', rememberKey, true);
  window.removeEventListener('blur', cancelOpening);
}
function rememberKey(event) {
  if (event.target !== document.body && !event.target.closest?.('.reading-controls, .terminal-host')) {
    cancelOpening();
    return;
  }
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
  if (event.key === 'Backspace') opening.keys.pop();
  else if (event.key === 'Tab' && opening.keys.length) opening.keys.push('\t');
  else if (event.key.length === 1) opening.keys.push(event.key);
  else { if (event.key === 'Escape') cancelOpening(); return; }
  event.preventDefault();
  event.stopImmediatePropagation();
}
function terminalReady(term) {
  const queued = opening;
  cancelOpening();
  if (queued?.key !== viewKey.value || store.cachedSnapshot || document.hidden) return;
  for (const key of queued.keys) term.input(key, true);
}
watch([viewKey, useReader, showCreateDialog, () => store.cachedSnapshot], cancelOpening, { flush: 'sync' });
onBeforeUnmount(cancelOpening);
function selectView(next) {
  const key = viewKey.value;
  if (!key) return;
  const entering = useReader.value && runningCodex.value && next !== 'answer';
  sessionChoice.value = next;
  if (entering && !store.cachedSnapshot && store.platform !== 'win32') {
    opening = { key, keys: [], timer: setTimeout(cancelOpening, 1500) };
    window.addEventListener('keydown', rememberKey, true);
    window.addEventListener('blur', cancelOpening);
  }
  try {
    localStorage.setItem(key, next);
    unsavedChoices.delete(key);
  } catch { unsavedChoices.set(key, next); }
  if (!useReader.value) nextTick(() => terminal.value?.focus());
  else if (isMobile) readingRefresh.value++;
}
const reader = ref(null);
async function composeFiles(files, images) {
  const identity = draftKey(selected.value);
  selectView('answer');
  await nextTick();
  if (draftKey(selected.value) === identity) reader.value?.composeFiles(files, images);
}
const fullSize = ref(Math.min(24, Math.max(8, Number(savedReading.fullSize) || 15)));
const readingSize = ref(Number.isFinite(savedReading.fontSize) ? Math.max(4, Math.min(24, savedReading.fontSize)) : 16);
const terminalSize = computed(() => codexSelected.value && view.value !== 'answer');
const currentSize = computed({
  get: () => terminalSize.value ? fullSize.value : readingSize.value,
  set: size => { if (terminalSize.value) fullSize.value = Math.max(8, size); else readingSize.value = size; }
});
watch([readingSize, fullSize], ([fontSize, fullSize]) => {
  try { localStorage.setItem(readingKey, JSON.stringify({ ...savedReading, fontSize, fullSize })); } catch {}
});

if (isMobile) sidebarCollapsed.value = true;
watch([() => store.current, () => store.loaded], ([name, loaded]) => {
  if (isMobile && loaded) sidebarCollapsed.value = Boolean(name);
}, { immediate: true });

provide("toast", toastRef);
if (admitted.value) store.init();
watch(waiting, paused => { if (paused) cancelOpening(); }, { flush: 'sync' });

function updatePage() { window.dispatchEvent(new Event('pagehide')); location.reload(); }

function toggleSidebar() {
  sidebarCollapsed.value = !sidebarCollapsed.value;
}

function closeOverlayAfterSelection() {
  if (isMobile || window.innerWidth <= 768) sidebarCollapsed.value = true;
}

function handleMobileOverlayClick() {
  sidebarCollapsed.value = true;
}
</script>

<template>
  <div class="app-layout">
    <DeviceNav ref="devices" :mobile="isMobile" :waiting="waiting" :failed="store.connectionIssue" @activate="activate" @retry="retryDevice" />
    <div v-if="admitted" class="hub-workspace" :inert="waiting" v-show="!waiting"
      @click.capture="devices?.interact($event)">
    <header class="toolbar glass" :class="{ 'device-toolbar': mobileDevice }">
      <button v-if="store.updateAvailable" class="icon-btn update-btn" @click="updatePage">更新</button>
      <div class="toolbar-left">
        <button
          class="icon-btn toggle-btn"
          @click="toggleSidebar"
          aria-label="会话列表"
          :aria-expanded="!sidebarCollapsed"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <line x1="3" y1="12" x2="21" y2="12"></line>
            <line x1="3" y1="6" x2="21" y2="6"></line>
            <line x1="3" y1="18" x2="21" y2="18"></line>
          </svg>
        </button>
        <button v-if="mobileDevice" type="button" class="device-trigger" aria-haspopup="dialog"
          :aria-label="`切换设备，当前为${mobileDevice.label}`" :aria-expanded="devices.pickerOpen"
          aria-controls="device-picker" @click="devices.showPicker()">
          <span>{{ mobileDevice.label }}</span>
          <svg width="12" height="8" viewBox="0 0 12 8" aria-hidden="true">
            <path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <template v-else>
          <img :src="ttydIcon" class="brand-logo" width="32" height="32" alt="" />
          <h1 class="toolbar-title"><template v-if="isMobile">TTYD<span class="brand-suffix"> Hub</span></template><template v-else>Web TTYd Hub</template></h1>
        </template>
        <div v-if="isMobile && (store.unreadCount || store.workingCount)" :class="['activity-counters', { stale: store.countsStale }]">
          <button v-if="store.unreadCount > 0" type="button" class="unread-shortcut"
            :aria-label="`查看下一个未读会话，共 ${store.unreadCount} 个`"
            title="打开列表中最上方的未读会话" @click="store.selectNextUnread()">
            <span class="unread-badge" aria-live="polite" aria-atomic="true">{{ store.unreadCount }}</span>
          </button>
          <button v-if="store.workingCount > 0" type="button" class="working-shortcut"
            :aria-label="`查看下一个工作中的会话，共 ${store.workingCount} 个，不含当前会话`"
            title="按列表顺序循环查看其他工作中的会话" @click="store.selectNextWorking()">
            <span class="working-badge" :class="{ spinning: store.hasLiveWorker }" aria-live="polite" aria-atomic="true">{{ store.workingCount }}</span>
          </button>
        </div>
      </div>

      <div v-if="isMobile || codexSelected" class="reading-controls" aria-label="会话视图">
        <button v-if="isMobile && useReader" type="button" class="reading-control navigation-toggle" :class="{ selected: navigationOpen }"
          aria-label="方向键与回车" :aria-expanded="navigationOpen" aria-controls="mobile-navigation"
          @click="navigationOpen = !navigationOpen">✥</button>
        <div class="reading-views" role="group" aria-label="阅读视图">
          <button v-if="isMobile || codexSelected" type="button" class="reading-control" :class="{ selected: view === 'answer' }"
            :aria-pressed="view === 'answer'" :aria-label="isMobile ? '隐藏执行过程' : '回答'" title="回答"
            @click="selectView('answer')">回答</button>
          <button type="button" class="reading-control" :class="{ selected: view === 'full' }"
            :aria-pressed="view === 'full'" :aria-label="isMobile ? '显示执行过程' : '全文'" :title="runningCodex ? '直接操作 Codex，滚动并搜索全文' : '阅读保存的会话文字'"
            @click="selectView('full')">全文</button>
        </div>
        <button v-if="runningCodex && (!isMobile || !useReader)" type="button" class="reading-control terminal-choice"
          :class="{ selected: liveTerminal }" aria-label="实时终端" :aria-current="liveTerminal ? 'true' : undefined" title="打开实时终端" @click="selectView('terminal')">实时终端</button>
        <template v-if="useReader || runningCodex">
          <button type="button" class="reading-control" aria-label="缩小字体" :disabled="currentSize <= (terminalSize ? 8 : 4)" @click="currentSize = Math.max(4, currentSize - 1)">A−</button>
          <button type="button" class="reading-control" aria-label="放大字体" :disabled="currentSize >= 24" @click="currentSize = Math.min(24, currentSize + 1)">A+</button>
        </template>
      </div>
    </header>

    <div class="main-area">
      <!-- Mobile Overlay -->
      <div
        class="sidebar-overlay"
        :class="{ show: !sidebarCollapsed }"
        @click="handleMobileOverlayClick"
      ></div>

      <Sidebar
        :collapsed="sidebarCollapsed"
        @create="openDialog()"
        @history="openDialog(true)"
        @select="closeOverlayAfterSelection"
      />

      <!-- A view switch removes the reader DOM, not the session's in-flight work. -->
      <MobileTerminal :active="useReader" ref="reader" :positions="readingPositions" :desktop="!isMobile" :show-execution="useReader && view !== 'answer'" :suspended="showCreateDialog || waiting" :refresh-trigger="readingRefresh" :font-size="useReader ? currentSize : readingSize" :navigation-open="isMobile && navigationOpen" :reading-visible="!waiting && useReader && !showCreateDialog && (!isMobile || sidebarCollapsed)"
        @show-execution="selectView('full'); navigationOpen ||= $event" @show-terminal="selectView('terminal')" />
      <TerminalView v-if="!useReader && !showCreateDialog" ref="terminal" :full="runningCodex && view === 'full'" :mobile="isMobile"
        :positions="readingPositions" :font-size="runningCodex ? fullSize : 15" :visible="!waiting && (!isMobile || sidebarCollapsed)"
        @ready="terminalReady" @offline="cancelOpening" @compose-files="composeFiles" @create="openDialog()" />
    </div>

    <CreateDialog v-if="showCreateDialog" :history-only="historyOnly" @close="showCreateDialog = false" />
    <Toast ref="toastRef" />
    </div>
  </div>
</template>

<style scoped>
.activity-counters { display:flex; align-items:center; gap:2px; flex-shrink:0; }
.unread-shortcut, .working-shortcut { display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; width:28px; min-height:40px; padding:2px; border:0; border-radius:6px; background:transparent; cursor:pointer; }
.unread-shortcut:focus-visible { outline:2px solid var(--success); outline-offset:2px; }
.working-shortcut:focus-visible { outline:2px solid #bbc2cc; outline-offset:2px; }
.unread-badge { display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; width:24px; height:24px; border-radius:50%; background:var(--success); color:#03291e; font-size:11px; font-weight:700; font-variant-numeric:tabular-nums; line-height:1; }
.working-badge { display:inline-flex; position:relative; align-items:center; justify-content:center; width:24px; height:24px; color:#bbc2cc; font-size:11px; font-weight:700; font-variant-numeric:tabular-nums; line-height:1; }
.working-badge::before { content:''; position:absolute; inset:0; border:2px solid #bbc2cc40; border-top-color:#bbc2cc; border-radius:50%; }
.activity-counters.stale { opacity:.65; } .working-badge.spinning::before { animation:working-spin 1.2s steps(12) infinite; }
@keyframes working-spin { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .working-badge.spinning::before { animation-duration:4s; animation-timing-function:steps(4); } }
.reading-views { display:flex; border-radius:8px; background:#101c2b; }
.reading-controls { display:flex; align-items:center; gap:2px; flex-shrink:0; }
.reading-control { min-width:40px; min-height:44px; padding:4px 6px; border:0; border-radius:7px; background:transparent; color:#a8b6ca; font-size:13px; cursor:pointer; }
.navigation-toggle { font-size:20px; }
.reading-control.selected { color:#7dd3fc; background:#19344b; }
.reading-control:disabled { opacity:.35; cursor:default; }
@media (max-width: 767px) {
  .toolbar { padding:0 8px !important; gap:6px; }
  .toolbar-left { gap:6px !important; min-width:0; }
  .toolbar-title { font-size:14px !important; white-space:nowrap; min-width:0; overflow:hidden; text-overflow:ellipsis; }
  .brand-logo { display:none; }
}

.hub-workspace { display: contents; }
.app-layout {
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  display: flex;
  flex-direction: column;
  padding-top:env(safe-area-inset-top);
  padding-left:env(safe-area-inset-left);
  padding-right:env(safe-area-inset-right);
}

.toolbar {
  height: var(--toolbar-height);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 16px;
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  z-index: 30; /* Desktop z-index */
  background: var(--bg-primary); /* Ensure background is opaque or semi-opaque */
}

.toolbar-left {
  display: flex;
  align-items: center;
  gap: 12px;
}

.toggle-btn {
  min-width:40px;
  min-height:44px;
  background: transparent;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 4px;
  border-radius: var(--radius-sm);
  display: flex;
  align-items: center;
  justify-content: center;
}

@media (max-width:359px) { .toolbar-title { font-size:12px !important; }.brand-suffix { display:none; }.toolbar-left { gap:4px !important; }.reading-views { display:flex; border-radius:8px; background:#101c2b; }
.reading-controls { gap:0; }.reading-control { min-width:38px; } }
.toggle-btn:hover {
  color: var(--text-primary);
  background: var(--bg-tertiary);
}

.brand-logo {
  flex-shrink: 0;
}

.toolbar-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.5px;
}

.device-toolbar .toolbar-left { min-width:0; }
.device-trigger {
  display:flex; align-items:center; gap:4px; min-width:0; min-height:44px; padding:0 2px;
  border:0; background:transparent; color:var(--text-primary); font:inherit; font-weight:600; cursor:pointer;
}
.device-trigger span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.device-trigger svg { flex:none; color:#7dd3fc; }
.device-toolbar .update-btn { flex:none; min-height:40px; border:0; background:transparent; color:#7dd3fc; }
@media (max-width:440px) {
  .device-toolbar { padding:0 4px !important; gap:2px; }
  .device-toolbar .toolbar-left { gap:2px !important; }
  .device-toolbar .reading-controls { gap:0; }
  .device-toolbar .reading-control { min-width:36px; padding:3px; }
  .device-toolbar .terminal-choice { width:36px; line-height:1.15; }
}
@media (max-width:389px) {
  .device-toolbar .activity-counters { flex-direction:column; gap:0; }
  .device-toolbar .activity-counters button:not(:only-child) { min-height:26px; padding:1px; }
}
@media (max-width:349px) {
  .device-toolbar .toggle-btn, .device-toolbar .reading-control { min-width:34px; }
  .device-toolbar .device-trigger { font-size:13px; gap:2px; padding:0; }
}

.main-area {
  min-height: 0;
  flex: 1;
  display: flex;
  overflow: hidden;
  position: relative;
}

/* Mobile Overlay */
.sidebar-overlay {
  display: none;
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(2px);
  z-index: 15; /* Below sidebar (20) */
  opacity: 0;
  transition: opacity 0.3s ease;
  pointer-events: none;
}

@media (max-width: 768px) {
  .sidebar-overlay {
    display: block;
  }
  .sidebar-overlay.show {
    opacity: 1;
    pointer-events: auto;
  }
}
</style>
