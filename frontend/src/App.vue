<script setup>
import { computed, ref, provide, nextTick, watch, defineAsyncComponent } from "vue";
import { draftKey } from './utils/session-drafts.mjs';
import { scopedStorageKey } from './utils/session-metadata.mjs';
import Sidebar from "./components/Sidebar.vue";
import MobileTerminal from "./components/MobileTerminal.vue";
const TerminalView = defineAsyncComponent(() => import("./components/TerminalView.vue"));
import CreateDialog from "./components/CreateDialog.vue";
import Toast from "./components/Toast.vue";
import { useSessionStore } from "./stores/sessions";

const store = useSessionStore();
const sidebarCollapsed = ref(window.innerWidth <= 768);
const showCreateDialog = ref(false);
const toastRef = ref(null);
const readingKey = 'web-ttyd-hub.mobile-reading.v1';
let savedReading = {};
try { savedReading = JSON.parse(localStorage.getItem(readingKey)) || {}; } catch {}
const navigationOpen = ref(false);
const isMobile = window.matchMedia('(pointer: coarse)').matches;
const selected = computed(() => store.sessions.find(s => s.name === store.current));
const codexSelected = computed(() => selected.value?.shell === 'codex' || selected.value?.activity?.detected);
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
const view = computed(() => {
  if (!isMobile && !codexSelected.value) return 'full';
  const choice = sessionChoice.value;
  if (choice === 'full' || choice === 'answer') return choice;
  return isMobile && savedReading.showExecution === true ? 'full' : 'answer';
});
// A running desktop session owns a VT grid. Only stopped sessions need the read-only history fallback.
const useReader = computed(() => isMobile || view.value === 'answer' || (selected.value && selected.value.status !== 'running'));
function selectView(next) {
  const key = viewKey.value;
  if (!key) return;
  sessionChoice.value = next;
  try {
    localStorage.setItem(key, next);
    unsavedChoices.delete(key);
  } catch { unsavedChoices.set(key, next); }
  if (isMobile) readingRefresh.value++;
}
const reader = ref(null);
async function composeFiles(files, images) {
  const identity = draftKey(selected.value);
  selectView('answer');
  await nextTick();
  if (draftKey(selected.value) === identity) reader.value?.composeFiles(files, images);
}
const readingSize = ref(Number.isFinite(savedReading.fontSize) ? Math.max(4, Math.min(24, savedReading.fontSize)) : 16);
watch(readingSize, fontSize => {
  try { localStorage.setItem(readingKey, JSON.stringify({ ...savedReading, fontSize })); } catch {}
});

if (isMobile) sidebarCollapsed.value = true;
watch([() => store.current, () => store.loaded], ([name, loaded]) => {
  if (isMobile && loaded) sidebarCollapsed.value = Boolean(name);
}, { immediate: true });

provide("toast", toastRef);
store.init();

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
    <header class="toolbar glass">
      <button v-if="store.updateAvailable" class="icon-btn" @click="updatePage">更新</button>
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
        <div class="logo-wrapper">
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" class="brand-logo">
            <rect x="2" y="3" width="20" height="14" rx="2" stroke="currentColor" stroke-width="2"/>
            <path d="M8 21h8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            <path d="M12 17v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
            <path d="M6 8l4 4-4 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M13 16h5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
          </svg>
        </div>
        <h1 class="toolbar-title"><template v-if="isMobile">TTYD<span class="brand-suffix"> Hub</span></template><template v-else>Web TTYd Hub</template></h1>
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
        <button v-if="isMobile" type="button" class="reading-control navigation-toggle" :class="{ selected: navigationOpen }"
          aria-label="方向键与回车" :aria-expanded="navigationOpen" aria-controls="mobile-navigation"
          @click="navigationOpen = !navigationOpen">✥</button>
        <div class="reading-views" role="group" aria-label="阅读视图">
          <button v-if="isMobile || codexSelected" type="button" class="reading-control" :class="{ selected: view === 'answer' }"
            :aria-pressed="view === 'answer'" :aria-label="isMobile ? '隐藏执行过程' : '回答'" title="回答"
            @click="selectView('answer')">回答</button>
          <button type="button" class="reading-control" :class="{ selected: view === 'full' }"
            :aria-pressed="view === 'full'" :aria-label="isMobile ? '显示执行过程' : '全文'" :title="isMobile ? '全文' : '全文 · 交互终端'"
            @click="selectView('full')">全文</button>
        </div>
        <template v-if="isMobile || view === 'answer'">
          <button type="button" class="reading-control" aria-label="缩小字体" :disabled="readingSize <= 4" @click="readingSize = Math.max(4, readingSize - 1)">A−</button>
          <button type="button" class="reading-control" aria-label="放大字体" :disabled="readingSize >= 24" @click="readingSize = Math.min(24, readingSize + 1)">A+</button>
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
        @create="showCreateDialog = true"
        @select="closeOverlayAfterSelection"
      />

      <MobileTerminal v-if="useReader" ref="reader" :positions="readingPositions" :desktop="!isMobile" :show-execution="view === 'full'" :refresh-trigger="readingRefresh" :font-size="readingSize" :navigation-open="isMobile && navigationOpen" :reading-visible="!isMobile || sidebarCollapsed"
        @show-execution="selectView('full'); navigationOpen ||= $event" />
      <TerminalView v-else @compose-files="composeFiles" @create="showCreateDialog = true" />
    </div>

    <CreateDialog v-if="showCreateDialog" @close="showCreateDialog = false" />
    <Toast ref="toastRef" />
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
  .logo-wrapper { display:none !important; }
}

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
  width: 20px;
  height: 20px;
  color: var(--accent-cyan);
}

.logo-wrapper {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  background: linear-gradient(135deg, rgba(0, 255, 213, 0.1), rgba(180, 74, 255, 0.1));
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.05);
}

.toolbar-title {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  letter-spacing: -0.5px;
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
