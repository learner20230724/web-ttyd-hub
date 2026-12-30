<script setup>
import { ref, computed, watch, onBeforeUnmount } from "vue";
import { useSessionStore } from "../stores/sessions";
import SessionCard from "./SessionCard.vue";
import CodexUsageCard from "./CodexUsageCard.vue";

import { directory, loadDirectory, sessionGroups } from '../utils/project-directory.mjs'
import Icon from './DirectoryIcon.vue'

const props = defineProps({
  collapsed: Boolean,
  mobile: Boolean, // New prop to detect if we are in mobile mode (optional, or just use css media queries)
});

const emit = defineEmits(["create", "select", "history"]);
const store = useSessionStore();
// Refresh on open or a changed session identity, never for activity polling.
const signature = computed(() => props.collapsed || store.cachedSnapshot ? '' :
  JSON.stringify(store.sortedSessions.filter(s => s.cwd).map(s => [s.name, s.createdAt, s.codexThreadId || s.resumeThreadId]).sort()))
watch(signature, value => {
  if (value && value !== '[]') loadDirectory().catch(() => { /* keep the working session list offline */ })
}, { immediate: true })
const folded = ref(new Set())
function toggle(id) { if (!folded.value.delete(id)) folded.value.add(id) }
const groups = computed(() => props.collapsed ? [] : sessionGroups(directory.value, store.sortedSessions, store.isPinned))
const headings = computed(() => {
  const flat = []
  if (!groups.value.length) return store.sortedSessions.map(s => ({ session:s, key:'s:' + s.name }))
  for (const g of groups.value) {
    flat.push({ key:g.id, label:g.name, count:g.items.reduce((n,p)=>n+p.rows.length,0) })
    if (folded.value.has(g.id)) continue
    for (const p of g.items) {
      if (p.name) {
        flat.push({ key:p.id, label:p.name, project:true, count:p.rows.length })
        if (folded.value.has(p.id)) continue
      }
      for (const s of p.rows) flat.push({ key:'s:' + s.name, session:s, group:p.id, peers:p.rows })
    }
  }
  return flat
})
watch(() => store.current, name => {
  for (const g of groups.value) for (const p of g.items)
    if (p.rows.some(s => s.name === name)) { folded.value.delete(g.id); folded.value.delete(p.id) }
})
function select(name) { store.select(name); emit('select'); }
const list = ref(null);
const dragging = ref(null);
const dropTarget = ref(null);
const dropAfter = ref(false);
let pointerId = null;
let pointerY = 0;
let pointerX = 0;
let startY = 0;
let frame = null;
let moved = false;

function updateTarget() {
  const card = document.elementFromPoint(pointerX, pointerY)?.closest('[data-session-id]');
  const name = card?.dataset.sessionId;
  if (!card || !list.value?.contains(card) || name === dragging.value ||
      headings.value.find(x => x.session?.name === name)?.group !== headings.value.find(x => x.session?.name === dragging.value)?.group ||
      store.isPinned(name) !== store.isPinned(dragging.value)) {
    dropTarget.value = null;
    return;
  }
  dropTarget.value = name;
  const rect = card.getBoundingClientRect();
  dropAfter.value = pointerY > rect.top + rect.height / 2;
}
function autoScroll() {
  if (!dragging.value) return;
  const rect = list.value.getBoundingClientRect();
  if (moved && pointerX >= rect.left && pointerX <= rect.right) {
    const speed = pointerY < rect.top + 40 ? -10 : pointerY > rect.bottom - 40 ? 10 : 0;
    if (speed) { list.value.scrollTop += speed; updateTarget(); }
  }
  frame = requestAnimationFrame(autoScroll);
}
function dragMove(event) {
  if (event.pointerId !== pointerId) return;
  pointerX = event.clientX;
  pointerY = event.clientY;
  moved ||= Math.abs(pointerY - startY) > 5;
  if (moved) { event.preventDefault(); updateTarget(); }
}
function finishDrag(event) {
  if (event && event.pointerId !== pointerId) return;
  if (event?.type === 'pointerup' && moved && dropTarget.value) {
    store.reorderSession(dragging.value, dropTarget.value, dropAfter.value);
  }
  dragging.value = null;
  dropTarget.value = null;
  cancelAnimationFrame(frame);
  document.removeEventListener('pointermove', dragMove);
  document.removeEventListener('pointerup', finishDrag);
  document.removeEventListener('pointercancel', finishDrag);
  document.removeEventListener('keydown', cancelDrag);
}
function cancelDrag(event) { if (event.key === 'Escape') finishDrag(); }
function startDrag(event, name) {
  if (event.button !== 0) return;
  finishDrag();
  event.preventDefault();
  dragging.value = name;
  pointerId = event.pointerId;
  pointerX = event.clientX;
  pointerY = startY = event.clientY;
  moved = false;
  event.target.setPointerCapture(event.pointerId);
  document.addEventListener('pointermove', dragMove, { passive: false });
  document.addEventListener('pointerup', finishDrag);
  document.addEventListener('pointercancel', finishDrag);
  document.addEventListener('keydown', cancelDrag);
  frame = requestAnimationFrame(autoScroll);
}
onBeforeUnmount(() => finishDrag());
</script>

<template>
  <aside class="sidebar" :class="{ collapsed }">
    <div class="sidebar-header">
      <h2 class="sidebar-title" v-show="!collapsed">会话列表</h2>
      <button
        class="icon-btn new-session-btn"
        @click="emit('create')"
        title="新建会话"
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
          <line x1="12" y1="5" x2="12" y2="19"></line>
          <line x1="5" y1="12" x2="19" y2="12"></line>
        </svg>
        <span v-show="!collapsed">新建会话</span>
      </button>
    </div>

    <p v-if="store.layoutError" class="sort-hint" role="alert">{{ store.layoutError }}</p>
    <div ref="list" class="session-list" :class="{ sorting: dragging }">
      <template v-for="entry in headings" :key="entry.key">
        <button v-if="!entry.session" class="directory-heading" :class="{ project:entry.project }"
          :aria-expanded="!folded.has(entry.key)" @click="toggle(entry.key)">
          <Icon :name="entry.project ? 'folder' : 'fold'" /><span>{{ entry.label }}</span><small>{{ entry.count }}</small>
        </button>
        <SessionCard v-else
          :session="entry.session" :peers="entry.peers"
          :active="store.current === entry.session.name"
          :collapsed="collapsed"
          :class="{ dragging: dragging === entry.session.name, 'drop-before': dropTarget === entry.session.name && !dropAfter, 'drop-after': dropTarget === entry.session.name && dropAfter }"
          @drag-start="startDrag"
          @click="select(entry.session.name)"
          @select="select"
        />
      </template>

      <div v-if="!store.sortedSessions.length" class="empty-hint" v-show="!collapsed">
        <p>还没有会话</p>
        <p class="sub-hint">新建一个会话，开始工作</p>
      </div>
    </div>
    <CodexUsageCard :menu-open="!collapsed" />
    <details v-if="!collapsed" class="archive-section">
      <summary>归档（{{ store.archivedSessions.length }}）</summary>
      <p class="sort-hint">进程保留 30 分钟，到期自动终止</p>
      <button class="archive-history" type="button" @click="emit('history')">查看历史全文</button>
      <div class="archive-list">
        <SessionCard v-for="s in store.archivedSessions" :key="s.name" :session="s" :collapsed="false" />
        <p v-if="!store.archivedSessions.length" class="sort-hint">暂无归档会话</p>
      </div>
    </details>
  </aside>
</template>

<style scoped>
.directory-heading {
  border:0; background:none; color:var(--text-primary); cursor:pointer;
  display:flex; flex:none; align-items:center; text-align:left; padding:6px 4px; gap:8px;
  min-height:38px; font-size:14px; font-weight:600; overflow-wrap:anywhere;
}
.directory-heading small { margin-left:auto; font-variant-numeric:tabular-nums; color:var(--text-secondary); }
.directory-heading svg { flex:none; width:16px; color:var(--text-secondary); }
.directory-heading[aria-expanded=true] svg { color:#c8f542; }
.directory-heading:not(.project)[aria-expanded=true] svg { transform:rotate(90deg); }
.directory-heading.project { padding-left:15px; color:var(--text-secondary); font-weight:500; }
.directory-heading:hover { color:var(--text-primary); }
@media (pointer:coarse) { .directory-heading { min-height:48px; } }
.archive-section { flex-shrink:0; max-height:40%; overflow:auto; border-top:1px solid var(--border-color); padding:8px; }
.archive-section summary { cursor:pointer; font-size:12px; color:var(--text-secondary); padding:8px; }
.archive-history { margin:0 8px 8px; color:#aad9ff; background:transparent; padding:6px 8px; border:0; cursor:pointer; }
.archive-list { display:flex; flex-direction:column; gap:4px; }

.sort-hint { margin: 0; padding: 4px 16px 8px; color: var(--text-tertiary); font-size: 11px; line-height: 1.5; }
.sorting { user-select: none; }
.session-card.dragging { opacity: 0.45; }
.session-card.drop-before { box-shadow: 0 -3px 0 var(--accent-primary); }
.session-card.drop-after { box-shadow: 0 3px 0 var(--accent-primary); }

.sidebar {
  width: var(--sidebar-width);
  border-right: 1px solid var(--border-color);
  background: var(--bg-secondary);
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
  overflow: hidden;
  height: 100%;
  z-index: 20;
}

.sidebar.collapsed {
  width: 72px; /* collapsed width for icons */
}

.sidebar-header {
  padding: 16px;
  border-bottom: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.sidebar-title {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--text-tertiary);
  font-weight: 600;
}

.new-session-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  background: var(--accent-primary);
  color: white;
  border: none;
  border-radius: var(--radius-md);
  padding: 10px;
  cursor: pointer;
  font-weight: 500;
  transition: all 0.2s;
}

.new-session-btn:hover {
  background: var(--accent-hover);
}

.sidebar.collapsed .new-session-btn {
  padding: 10px 0;
}

.session-list {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.empty-hint {
  text-align: center;
  padding: 40px 10px;
  color: var(--text-tertiary);
}
.empty-hint p {
  font-size: 14px;
  margin-bottom: 4px;
}
.empty-hint .sub-hint {
  font-size: 12px;
  opacity: 0.7;
}

/* Mobile Responsive */
@media (max-width: 768px) {
  .sidebar {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    width: var(--sidebar-width);
    transform: translateX(0);
    box-shadow: var(--shadow-md);
    z-index: 20; /* Above the workspace overlay, below device tabs. */
  }

  .sidebar.collapsed {
    transform: translateX(-100%);
    width: var(--sidebar-width); /* maintain width when hidden */
  }
  .sidebar.collapsed :deep(.activity-dot) { animation-play-state: paused; }
}
</style>
