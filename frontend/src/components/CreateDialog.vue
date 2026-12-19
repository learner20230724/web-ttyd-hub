<script setup>
import { ref, computed, nextTick, onMounted, onBeforeUnmount, watch } from "vue";
import { hubUrl } from '../utils/base.mjs';
import { scopedStorageKey } from '../utils/session-metadata.mjs';
const lastProjectKey = scopedStorageKey('home-terminal.last-project');
import { useSessionStore } from "../stores/sessions";

import TranscriptReader from './TranscriptReader.vue';
const props = defineProps({ historyOnly: Boolean });
const reading = ref(null);
const emit = defineEmits(["close"]);
const store = useSessionStore();

const form = ref({
  name: "",
  command: "codex",
  cwd: "",
  resumeThreadId: "",
});

const loading = ref(false);
const error = ref("");
const unrestricted = ref(false);
const projects = ref([]), projectsLoading = ref(false), projectsError = ref('');
const needsProject = computed(() => form.value.command === 'codex');
const historyRows = ref([]), historyLoading = ref(false), historyError = ref('');
const query = ref(''), total = ref(0), nextOffset = ref(null);
const searching = ref(false), searchInput = ref(null), historyList = ref(null);
async function toggleSearch() {
  searching.value = !searching.value;
  if (!searching.value) { query.value = ''; return; }
  await nextTick();
  searchInput.value?.focus();
}
const preview = ref(null), previewLoading = ref(false), previewError = ref('');
let projectsController, historyController, previewController, searchTimer;
let historyRevision = 0, previewRevision = 0, closed = false;
const selectedThread = computed(() => historyRows.value.find(x => x.id === form.value.resumeThreadId));
const canSubmit = computed(() => !loading.value && (!needsProject.value ||
  (!projectsLoading.value && !historyLoading.value && !!form.value.cwd && (!form.value.resumeThreadId || !!selectedThread.value))));
function dateLabel(value) {
  return value ? new Date(value).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  }) : '时间未知';
}
async function loadHistory(append = false) {
  clearTimeout(searchTimer);
  const revision = ++historyRevision;
  historyController?.abort(); historyController = new AbortController();
  historyError.value = '';
  if (!append) {
    historyRows.value = []; total.value = 0; nextOffset.value = null; form.value.resumeThreadId = '';
    if (historyList.value) historyList.value.scrollTop = 0;
  }
  if (!needsProject.value || !form.value.cwd) { historyLoading.value = false; return; }
  historyLoading.value = true;
  try {
    const params = new URLSearchParams({ cwd: form.value.cwd, q: query.value, offset: String(append ? nextOffset.value || 0 : 0) });
    const response = await fetch(hubUrl('/api/sessions/codex-history?' + params), { signal: historyController.signal, cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '历史会话读取失败');
    if (closed || revision !== historyRevision) return;
    historyRows.value = append ? [...historyRows.value, ...data.sessions] : data.sessions;
    total.value = data.total; nextOffset.value = data.nextOffset;
  } catch (e) {
    if (!closed && revision === historyRevision && e.name !== 'AbortError') historyError.value = e.message;
  } finally { if (!closed && revision === historyRevision) historyLoading.value = false; }
}
watch(() => [form.value.cwd, form.value.command], () => {
  searching.value = false;
  query.value = '';
  loadHistory();
}, { flush: 'sync' });
watch(query, () => {
  clearTimeout(searchTimer); historyController?.abort(); historyRevision++;
  historyRows.value = []; form.value.resumeThreadId = ''; nextOffset.value = null;
  historyLoading.value = true;
  searchTimer = setTimeout(() => loadHistory(), 250);
}, { flush: 'sync' });
watch(() => form.value.resumeThreadId, async id => {
  const revision = ++previewRevision;
  previewController?.abort(); preview.value = null; previewError.value = ''; previewLoading.value = false;
  if (!id) return;
  previewController = new AbortController(); previewLoading.value = true;
  try {
    const response = await fetch(hubUrl(`/api/sessions/codex-history/${encodeURIComponent(id)}?` + new URLSearchParams({ cwd: form.value.cwd })), { signal: previewController.signal, cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '会话预览读取失败');
    if (!closed && revision === previewRevision) preview.value = data;
  } catch (e) {
    if (!closed && revision === previewRevision && e.name !== 'AbortError') previewError.value = e.message;
  } finally { if (!closed && revision === previewRevision) previewLoading.value = false; }
}, { flush: 'sync' });
async function refreshProjects() {
  projectsController?.abort();
  const controller = projectsController = new AbortController();
  projectsLoading.value = true; projectsError.value = '';
  try {
    const response = await fetch(hubUrl('/api/sessions/projects'), { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) throw new Error('项目列表读取失败');
    const data = await response.json();
    if (closed || controller !== projectsController) return;
    unrestricted.value = data.unrestricted === true;
    projects.value = data.projects || [];
    if (data.error) projectsError.value = data.error;
    if (!projects.value.some(p => p.path === form.value.cwd)) {
      let previous; try { previous = localStorage.getItem(lastProjectKey); } catch {}
      form.value.cwd = projects.value.find(p => p.path === previous)?.path || projects.value.find(p => p.active)?.path || projects.value[0]?.path || '';
    }
    else await loadHistory();
  } catch (e) {
    if (!closed && controller === projectsController && e.name !== 'AbortError') { projectsError.value = e.message; projects.value = []; form.value.cwd = ''; }
  }
  finally { if (!closed && controller === projectsController) projectsLoading.value = false; }
}
onMounted(refreshProjects);
onBeforeUnmount(() => { closed = true; clearTimeout(searchTimer); projectsController?.abort(); historyController?.abort(); previewController?.abort(); });

const nameHint = computed(() => {
  return form.value.name ? form.value.name : `${form.value.command}-auto`;
});

async function handleSubmit() {
  if (!canSubmit.value || props.historyOnly) return;
  if (needsProject.value && !form.value.cwd) { error.value = '请先选择 Codex 项目目录'; return; }
  loading.value = true;
  error.value = "";
  try {
    await store.create({ ...form.value, cwd: needsProject.value ? form.value.cwd : undefined,
      resumeThreadId: needsProject.value ? form.value.resumeThreadId || undefined : undefined });
    if (needsProject.value) { try { localStorage.setItem(lastProjectKey, form.value.cwd); } catch {} }
    emit("close");
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="modal-overlay" @click.self="emit('close')">
    <div class="modal-content glass" :class="{ 'reading-history': reading }" role="dialog" aria-modal="true" :aria-label="reading?.title || (historyOnly ? '历史全文' : '新建 / 恢复会话')" @keydown.esc="reading ? reading = null : emit('close')">
      <div class="modal-header">
        <h3>{{ reading?.title || (historyOnly ? '历史全文' : '新建 / 恢复会话') }}</h3>
        <button class="close-btn" aria-label="关闭" @click="emit('close')">✕</button>
      </div>

      <template v-if="reading">
        <TranscriptReader :key="reading.id" :session="reading" archival />
        <div class="modal-footer"><button type="button" class="btn" @click="reading = null">返回历史列表</button></div>
      </template>
      <div v-else class="modal-body">
        <p v-if="error" role="alert">{{ error }}</p>
        <div v-if="!historyOnly" class="session-fields">
          <label class="form-group">
            <span class="label-text">终端类型</span>
            <select v-model="form.command" :disabled="loading">
              <option value="codex">Codex</option>
              <option v-for="s in store.shells.filter(s => s.id !== 'codex')" :key="s.id" :value="s.id">
                {{ s.name }}
              </option>
            </select>
          </label>
          <label class="form-group">
            <span class="label-text">会话名称（可选）</span>
            <input v-model="form.name" type="text" maxlength="80" :placeholder="nameHint"
              @keydown.enter="!$event.isComposing && $event.keyCode !== 229 && handleSubmit()" />
          </label>
          <p v-if="needsProject && unrestricted" class="warning">此设备的 Codex 已关闭沙箱和操作审批，仅限可信用户使用</p>
        </div>
        <div v-if="needsProject" class="form-group">
          <div class="field-heading">
            <label for="codex-project">项目目录</label>
            <button type="button" class="action" :disabled="projectsLoading || loading" @click="refreshProjects">刷新项目列表</button>
          </div>
          <select id="codex-project" v-model="form.cwd" :disabled="projectsLoading || loading" aria-label="Codex 项目目录">
            <option disabled value="">{{ projectsLoading ? '正在读取本机 Codex 项目…' : '请选择项目' }}</option>
            <option v-for="project in projects" :key="project.path" :value="project.path">{{ project.name }}{{ project.active ? '（当前项目）' : '' }} · {{ project.sessionCount || 0 }} 个会话</option>
          </select>
          <span class="label-text project-path">{{ form.cwd }}</span>
          <span v-if="projectsError" role="alert">{{ projectsError }}</span>
          <span v-else-if="!projectsLoading && !projects.length" class="label-text">暂无可用项目，请在服务器上使用 Codex，或设置 HUB_CWD。</span>
        </div>
        <section v-if="needsProject && form.cwd" class="form-group" aria-label="Codex 历史会话">
          <div class="field-heading">
            <span id="history-heading">{{ query ? '匹配会话' : '历史会话' }}<span v-if="!historyLoading && !historyError"> · {{ total }}</span></span>
            <button type="button" class="action" :aria-expanded="searching" @click="toggleSearch">{{ searching ? '收起搜索' : '搜索会话' }}</button>
            <button type="button" class="action" :disabled="historyLoading || loading" @click="loadHistory()">刷新会话</button>
          </div>
          <input v-if="searching" id="history-search" ref="searchInput" v-model="query" type="search"
            autocomplete="off" maxlength="200" aria-label="筛选历史会话" placeholder="按标题或会话编号筛选" />
          <div ref="historyList" class="history-list" role="radiogroup" aria-labelledby="history-heading" :aria-busy="historyLoading">
            <label v-if="!historyOnly" class="history-row blank" :class="{ selected: !form.resumeThreadId }">
              <input v-model="form.resumeThreadId" type="radio" name="codex-history" value="" :disabled="loading" />
              <span>＋ 新建空白会话</span>
            </label>
            <label v-for="thread in historyRows" :key="thread.id" class="history-row"
              :class="{ selected: form.resumeThreadId === thread.id }">
              <input v-model="form.resumeThreadId" type="radio" name="codex-history" :value="thread.id" :disabled="loading" />
              <span class="history-info">
                <span class="history-title" :title="thread.title">{{ thread.title || '未命名会话' }}</span>
                <span class="history-meta"><time :datetime="thread.updatedAt">{{ dateLabel(thread.updatedAt) }}</time>
                  <span v-if="thread.hubSession">已在 Hub 中</span>
                </span>
              </span>
            </label>
            <p v-if="historyLoading" class="history-status" role="status">正在加载历史会话…</p>
            <p v-else-if="historyError" class="history-status" role="alert">{{ historyError }}</p>
            <p v-else-if="!historyRows.length" class="history-status" role="status">{{ query ? '没有匹配的会话' : '这个项目还没有历史会话' }}</p>
            <button v-if="nextOffset !== null" type="button" class="action load-more" :disabled="historyLoading" @click="loadHistory(true)">加载更多（{{ historyRows.length }} / {{ total }}）</button>
          </div>
          <span v-if="previewLoading" role="status">正在读取预览…</span>
          <span v-if="previewError" role="alert">{{ previewError }}</span>
          <div v-if="preview" class="history-preview" aria-label="历史对话预览">
            <p v-if="!preview.messages.length">暂无可预览的对话内容。</p>
            <article v-for="(message, index) in preview.messages" :key="index">
              <strong>{{ message.role === 'user' ? '你' : 'Codex' }}</strong>
              <p>{{ message.text }}</p>
            </article>
            <small>最近的对话 · {{ selectedThread?.id }}</small>
          </div>
        </section>
      </div>

      <div v-if="!reading" class="modal-footer">
        <button class="btn" @click="emit('close')">关闭</button>
        <button v-if="selectedThread" type="button" class="btn" @click="reading = selectedThread">只读查看全文</button>
        <button
          v-if="!historyOnly" class="btn btn-primary"
          @click="handleSubmit"
          :disabled="!canSubmit"
        >
          {{ loading ? "正在打开…" : form.resumeThreadId && needsProject ? "恢复 / 打开会话" : "新建会话" }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  animation: fadeIn 0.2s ease;
}

.modal-content {
  width: 100%;
  max-width: 620px;
  min-width: 0;
  max-height: calc(100dvh - 32px);
  display: flex;
  flex-direction: column;
  background: var(--bg-secondary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-md);
  margin: 16px;
  overflow: hidden;
  animation: slideUp 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}

.modal-content.reading-history { position:relative; max-width:1100px; height:min(90dvh, 1800px); display:flex; flex-direction:column; color:var(--text-primary); }
.modal-header {
  padding: 16px 20px;
  border-bottom: 1px solid var(--border-color);
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.modal-header h3 {
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
}

.close-btn {
  background: none;
  border: none;
  color: var(--text-tertiary);
  cursor: pointer;
  font-size: 18px;
  padding: 4px;
  border-radius: 4px;
}
.close-btn:hover {
  background: var(--bg-tertiary);
  color: var(--text-primary);
}

.modal-body {
  min-height: 0;
  overflow-y: auto;
  padding: 14px 20px 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.modal-body > * { flex-shrink: 0; }
.session-fields { display: grid; grid-template-columns: 2fr 3fr; gap: 6px 12px; }
.warning { grid-column: 1 / -1; color: #fcd089; font-size: 12px; }
.form-group {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.label-text {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
}
.project-path { overflow-wrap: anywhere; font-size: 12px; }
.field-heading { display: flex; align-items: center; gap: 10px; font-weight: 600; }
.field-heading > :first-child { margin-right: auto; }
.action { background: none; border: none; color: #93c5fd; padding: 5px 0; cursor: pointer; font-size: 13px; }
.action:hover { color: #dbeafe; }
.action:disabled, .btn:disabled { cursor: default; opacity: .6; }
.history-list {
  max-height: min(42dvh, 370px);
  scroll-padding-top: 46px;
  overflow-y: auto;
  background: var(--bg-primary);
  border: 1px solid var(--border-color-hover);
  border-radius: 9px;
}
.history-row {
  display: flex;
  gap: 11px;
  align-items: center;
  cursor: pointer;
  padding: 9px 13px;
  min-height: 46px;
  background: var(--bg-primary);
  color: var(--text-primary);
}
.history-row + .history-row { border-top: 1px solid var(--border-color); }
.history-row.blank { position: sticky; top: 0; z-index: 1; box-shadow: 0 1px var(--border-color-hover); }
.history-row:hover { background: #1c2c45; }
.history-row.selected { background: #19345a; box-shadow: inset 3px 0 #60a5fa; }
.history-row:has(:focus-visible) { outline: 2px solid #93c5fd; outline-offset: -2px; }
.history-row input[type=radio] { flex: none; width: 17px; height: 17px; accent-color: #60a5fa; cursor: pointer; }
.history-info { display: flex; flex: 1; min-width: 0; align-items: baseline; gap: 2px 12px; }
.history-title { overflow-wrap: anywhere; font-weight: 500; }
.history-row:not(.selected) .history-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.history-meta { margin-left: auto; display: flex; flex-direction: column; text-align: right; color: #abbcd4; font-size: 12px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.history-meta span { color: #93c5fd; }
.history-status, .load-more { padding: 11px 14px; text-align: center; font-size: 13px; width: 100%; }
.history-status { color: var(--text-secondary); }
[role=alert] { color: #fca5a5; overflow-wrap: anywhere; }
.history-preview { max-height: 240px; overflow-y: auto; border: 1px solid var(--border-color); border-radius: 8px; padding: 12px; }
.history-preview article + article { margin-top: 14px; }
.history-preview p { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0; font-size: 13px; }
.history-preview small { color: var(--text-secondary); overflow-wrap: anywhere; }

select,
input:not([type=radio]) {
  width: 100%;
  background: var(--bg-primary);
  border: 1px solid var(--border-color);
  color: var(--text-primary);
  padding: 10px;
  border-radius: var(--radius-md);
  outline: none;
  font-size: 14px;
}
select { cursor: pointer; color-scheme: dark; text-overflow: ellipsis; }

select:focus,
input:not([type=radio]):focus {
  border-color: var(--accent-primary);
  box-shadow: 0 0 0 2px var(--accent-dim);
}

.modal-footer {
  padding: 16px 20px;
  background: var(--bg-primary);
  border-top: 1px solid var(--border-color);
  display: flex;
  justify-content: flex-end;
  gap: 12px;
}
.modal-footer .btn:not(.btn-primary) { background: var(--bg-secondary); color: var(--text-primary); border-color: var(--border-color-hover); }
.modal-footer .btn-primary { background: #2563eb; }
.modal-footer .btn:hover:not(:disabled) { filter: brightness(1.15); }
.modal-footer .btn:focus-visible { outline: 2px solid #93c5fd; }
@media (max-width: 560px) {
  .modal-content { margin: 8px; max-height: calc(100dvh - 16px); }
  .modal-header, .modal-body, .modal-footer { padding: 10px 12px; gap: 9px; }
  .modal-footer { gap: 6px; flex-wrap: wrap; }
  .modal-footer .btn { min-height: 40px; padding: 7px 9px; font-size: 13px; }
  .history-info { flex-direction: column; }
  .history-meta { flex-direction: row; gap: 9px; margin-left: 0; }
  .history-row { padding: 7px 10px; }
  .field-heading { gap: 8px; font-size: 13px; }
  .action { min-height: 34px; }
  .session-fields { gap: 6px 8px; }
  select, input:not([type=radio]) { font-size: 16px; padding: 8px; }
}

@keyframes fadeIn {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes slideUp {
  from {
    transform: translateY(20px);
    opacity: 0;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}
</style>
