<script setup>
import { computed, ref, watch, nextTick, onBeforeUnmount } from 'vue';
import { accelerateTerminal } from '../utils/terminal-renderer.mjs';
import { Terminal } from '@xterm/xterm';
import { ImageAddon } from '@xterm/addon-image';
import TranscriptReader from './TranscriptReader.vue';
import { transcriptKey } from '../utils/transcript-cache.mjs';
import { terminalPage } from '../utils/terminal-history.mjs';
import { useScrollback } from '../utils/terminal-scrollback.mjs';
import FilePicker from './FilePicker.vue';
import ImageAttachments from './ImageAttachments.vue';
import '@xterm/xterm/css/xterm.css';
import { useSessionStore } from '../stores/sessions';
import { snapshotSequence, pendingWrapSequence, suppressQueryReplies } from '../utils/terminal-snapshot.mjs';
import { insertTerminalImages } from '../utils/terminal-images.mjs';
import { draftKey } from '../utils/session-drafts.mjs';
import { hubUrl } from '../utils/base.mjs';
import { pageOwnsPaste } from '../utils/page-paste.mjs';
import { loadContent, peekContent, saveContent } from '../utils/session-content.mjs';
import { terminalCache, validSnapshot, applyTerminalDelta, encodeTerminalBytes, decodeTerminalBytes } from '../utils/terminal-cache.mjs';

const props = defineProps({ full: Boolean, mobile: Boolean, positions: Map, visible: Boolean, fontSize: Number })
const store = useSessionStore();
const emit = defineEmits(['create', 'compose-files', 'ready', 'offline']);
const currentSession = computed(() => store.sessions.find(s => s.name === store.current));
const runningName = computed(() => currentSession.value?.status === 'running' ? currentSession.value.name : null);
// Windows workers own their ConPTY renderer; the native stream below uses tmux.
const nativeName = computed(() => store.platform && store.platform !== 'win32' ? runningName.value : null);
const nativeKey = computed(() => nativeName.value ? JSON.stringify([nativeName.value, currentSession.value.createdAt || '']) : null);
const windowsSrc = computed(() => store.platform === 'win32' && runningName.value && !store.cachedSnapshot
  ? hubUrl(`/terminal/${encodeURIComponent(runningName.value)}`) : null);
const host = ref(null);
const windowsFrame = ref(null);
const history = ref(null), browsing = ref(false), liveMatch = ref(false);
const terminal = () => host.value?.terminal || windowsFrame.value?.contentWindow?.term;
const source = { page: () => terminalPage(terminal()) };
const local = () => props.full && !browsing.value;
const keys = [
  ['Esc', '\x1b'], ['Tab', '\t'], ['←', 'D'], ['↑', 'A'], ['↓', 'B'], ['→', 'C'],
  ['⇧←', '\x1b[1;2D'], ['^C', '\x03'], ['回车', '\r']
];
function press(data) {
  if (data === '\x1b' && joined.value) { focus(); return; }
  const term = terminal();
  if (!term || term.options.disableStdin || browsing.value) return;
  term.focus();
  term.input(/^[ABCD]$/.test(data) ? '\x1b' + (term.modes.applicationCursorKeysMode ? 'O' : '[') + data : data, true);
}
function focus() {
  if (joined.value) {
    leaveHistory()
    terminal()?.scrollToBottom()
  }
  if (browsing.value) {
    history.value?.close();
    browsing.value = liveMatch.value = false;
    terminal()?.clearSelection();
    terminal()?.scrollToBottom();
    // Vue removes inert from the terminal on its next DOM update.
    nextTick(() => { terminal()?.focus(); store.markRead(); });
    return;
  }
  terminal()?.focus();
  store.markRead();
}
function openHistory(find = true) {
  if (!props.full || !history.value) return;
  if (joined.value) leaveHistory();
  browsing.value = true;
  terminal()?.blur();
  history.value.open(find);
}
const stage = ref(null)
const { records, joined, showRecords, snapshot, y, height, visible: lines, leave: leaveHistory, bind: bindScroll, keepSummary } =
  useScrollback(stage, history, local, () => store.markRead())
function shortcut(event) {
  if (!props.full || !props.visible || document.querySelector('.modal-overlay') || event.isComposing) return;
  if (event.key.toLowerCase() === 'f' && (event.ctrlKey || event.metaKey) && !event.altKey) {
    event.preventDefault(); event.stopImmediatePropagation(); openHistory();
  } else if ((browsing.value || joined.value) && event.key === 'Escape') {
    event.preventDefault(); event.stopImmediatePropagation(); focus();
  }
}
window.addEventListener('keydown', shortcut, true);
watch(() => props.full, focus, { flush: 'post' });
watch(() => props.fontSize, size => {
  const term = terminal();
  if (term) {
    term.options.fontSize = size;
    windowsFrame.value?.contentWindow?.resize?.();
    if (!browsing.value) term.focus();
  }
});
watch(() => props.visible, visible => { if (visible && !browsing.value) store.markRead(); });
watch([runningName, () => currentSession.value?.createdAt], () => { leaveHistory(); browsing.value = liveMatch.value = false; });
watch(() => currentSession.value?.codexThreadId, (id, previous) => {
  if (previous && id !== previous && (browsing.value || joined.value)) focus();
});
defineExpose({ focus });
const imagePicker = ref(null), attachments = ref([]), imageUploading = ref(false), attaching = ref(false), imageError = ref('');
const canAttach = computed(() => currentSession.value?.shell === 'codex' || currentSession.value?.activity?.detected || Boolean(currentSession.value?.codexThreadId));
watch(() => draftKey(currentSession.value), () => { attachments.value = []; imageError.value = ''; imageUploading.value = false; });
// Upload completion is the only intermediate step; paste/file selection already
// expresses the intention to attach. Never auto-retry an uncertain terminal write.
async function attachImages() {
  const selected = currentSession.value, images = attachments.value.slice();
  if (!selected || !images.length || attaching.value) return false;
  const identity = draftKey(selected);
  attaching.value = true; imageError.value = '';
  const request = new AbortController(), timeout = setTimeout(() => request.abort(), 15000);
  try {
    await insertTerminalImages(selected, images, request.signal);
    if (draftKey(currentSession.value) !== identity) return false;
    attachments.value = []; host.value?.terminal?.focus(); return true;
  } catch (error) {
    if (draftKey(currentSession.value) === identity) imageError.value = `未确认加入终端，请先查看输入区：${error.message}`;
    return false;
  }
  finally { clearTimeout(timeout); attaching.value = false; }
}
function pasteDocuments(documents, images) {
  // The reader owns the removable file draft, including mixed clipboard batches.
  emit('compose-files', documents, images);
  return false;
}
const connection = ref('');
let nativeReadGuard = () => false;
const releaseReadGuard = store.setReadGuard(selected => store.platform === 'win32'
  ? false // An iframe load cannot prove which completion reached its renderer.
  : nativeReadGuard(selected));
let stopWindowsScroll;
watch(windowsSrc, () => stopWindowsScroll?.());
function windowsLoaded(event) {
  store.markRead();
  const frame = event.currentTarget, identity = draftKey(currentSession.value);
  const term = frame.contentWindow?.term;
  if (term) {
    term.options.fontSize = props.fontSize;
    frame.contentWindow.resize?.();
    frame.contentWindow.addEventListener('keydown', shortcut, true);
    const stop = bindScroll(term, frame);
    stopWindowsScroll = () => {
      frame.contentWindow?.removeEventListener('keydown', shortcut, true);
      stop();
    };
    term.focus();
  }
  frame.contentDocument?.addEventListener('paste', event => {
    if (frame.isConnected && canAttach.value && !store.cachedSnapshot && draftKey(currentSession.value) === identity) {
      imagePicker.value?.paste(event);
    }
  }, true);
}
let dispose = () => {};
let revision = 0;

watch(nativeKey, async key => {
  const version = ++revision;
  dispose();
  nativeReadGuard = () => false;
  if (!key) return;
  const [name, createdAt] = JSON.parse(key);
  // A newly discovered thread changes the disk key, not the running pane.
  const session = { name, createdAt, codexThreadId: currentSession.value.codexThreadId || currentSession.value.resumeThreadId };
  await nextTick();
  if (version !== revision || !host.value) return;
  const element = host.value;
  const term = new Terminal({
    cursorBlink: false, fontSize: props.fontSize, scrollback: 20000,
    fontFamily: 'Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    theme: { background: '#000000', foreground: '#ffffff' },
    scrollOnUserInput: true, smoothScrollDuration: 0, disableStdin: true,
    macOptionClickForcesSelection: true,
    allowProposedApi: true,
  });
  term.open(element);
  const images = new ImageAddon({ enableSizeReports:false, iipSupport:false, storageLimit:64 });
  term.loadAddon(images);
  element.imageAddon = images;
  suppressQueryReplies(term);
  // Keep the terminal API available for local diagnostics and accessibility.
  element.terminal = term;
  let ws, timer, cacheTimer, initialTimer, stopped = false, ready = false, initializedSocket = false, attempt = 0, lastSize = '';
  void accelerateTerminal(term, () => stopped);
  let rendering = false, queuedBytes = 0;
  let cacheState = null, tailBytes = 0, liveSnapshot = false, checkpointPending = false;
  let checkpointTimer, snapshotDeadline;
  let renderedCompleted = null, renderedContentRevision = null, renderedSnapshot = false;
  const renderQueue = [];
  const confirmedSession = () => !store.cachedSnapshot && nativeKey.value === key;
  nativeReadGuard = selected => props.visible && !browsing.value && !joined.value && !stopped && ready && renderedSnapshot && confirmedSession() &&
    selected.name === name && (selected.createdAt || '') === createdAt &&
    selected.activity?.completed === renderedCompleted &&
    (!selected.activity?.contentRevision || selected.activity.contentRevision === renderedContentRevision) &&
    !rendering && !renderQueue.length &&
    term.buffer.active.viewportY === term.buffer.active.baseY;
  const persistCache = () => {
    clearTimeout(cacheTimer); cacheTimer = null;
    try {
      if (cacheState) saveContent(session, 'terminal', { ...cacheState, updates: cacheState.updates.slice() });
    } catch {} // A failed optional cache must never interrupt a terminal.
  };
  const scheduleCache = () => {
    if (!cacheTimer) cacheTimer = setTimeout(persistCache, 1200);
  };
  const stopThreadWatch = watch(() => currentSession.value?.codexThreadId, id => {
    if (nativeKey.value === key && id) {
      session.codexThreadId = id;
      scheduleCache();
    }
  });
  const forceReconnect = (socket = ws) => {
    if (!socket || stopped || socket !== ws) return;
    // A blackholed connection may never finish the WebSocket close handshake.
    const closed = socket.onclose; socket.onclose = null;
    try { socket.close(); } finally { closed?.(); }
  };
  const send = message => {
    if (ws?.readyState !== WebSocket.OPEN || (!ready && message.type !== 'resize')) return false;
    if (message.type === 'resize' && !initializedSocket) return false;
    ws.send(JSON.stringify(message));
    if (message.type === 'checkpoint') { const target = ws; clearTimeout(checkpointTimer); checkpointTimer = setTimeout(() => { if (ws === target) { checkpointPending = false; forceReconnect(target); } }, 5000); }
    return true;
  };
  const screenElement = element.querySelector('.xterm-screen');
  let wheelCellHeight = 0;
  const measure = () => {
    // Measure the visible host, not the potentially wider remote terminal.
    // client sizes exclude native scrollbars; padding is not usable cell space.
    const screen = screenElement.getBoundingClientRect();
    if (!screen?.width || !screen.height) return;
    wheelCellHeight = screen.height / term.rows;
    const style = getComputedStyle(element);
    const width = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 14;
    const height = element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    const cols = Math.max(2, Math.min(500, Math.floor(width / (screen.width / term.cols))));
    const rows = Math.max(2, Math.min(300, Math.floor(height / (screen.height / term.rows))));
    const key = `${cols},${rows}`;
    if (key !== lastSize && send({ type: 'resize', cols, rows, cache: 'splice-v1', generation: createdAt, digest: cacheState?.snapshot.digest })) lastSize = key;
  };
  const refreshRead = () => {
    const completed = currentSession.value?.activity?.completed;
    const contentRevision = currentSession.value?.activity?.contentRevision;
    // A later completion on the metadata socket does not prove its terminal
    // output was rendered. Obtain a cheap authoritative snapshot/checkpoint.
    if (ready && confirmedSession() && completed &&
        (completed !== renderedCompleted || contentRevision && contentRevision !== renderedContentRevision) &&
        (cacheState?.snapshot.completed !== completed || contentRevision && cacheState?.snapshot.contentRevision !== contentRevision) && !checkpointPending) {
      checkpointPending = send({ type: 'checkpoint' });
    }
    store.markRead();
  };
  const stopCompletionWatch = watch(() => [currentSession.value?.activity?.completed, currentSession.value?.activity?.contentRevision], refreshRead, { flush: 'post' });
  term.onScroll(() => store.markRead());
  const input = (type, data) => {
    if (element.closest('[inert]')) return;
    resetWheel();
    if (send({ type, data }) && !joined.value) term.scrollToBottom();
  };
  term.onData(data => {
    if (data === '\r') {
      const socket = ws;
      if (imagePicker.value?.deferEnter(() => {
        if (!stopped && ready && ws === socket && confirmedSession()) input('input', data);
      })) return;
    } else imagePicker.value?.deferEnter(null);
    input('input', data);
  });
  term.onBinary(data => input('binary', data));
  // Older fullscreen Codex versions accept SGR wheel reports even without mouse capture.
  // Active mouse protocols use xterm's native reports, and normal scrollback stays local.
  let wheelDirection = 0, wheelDistance = 0, wheelSteps = 0, wheelFrame = 0;
  let wheelTime = -Infinity, pointerX = 0, pointerY = 0;
  function resetWheel() {
    cancelAnimationFrame(wheelFrame);
    wheelFrame = wheelSteps = wheelDirection = wheelDistance = 0;
  }
  function ownsWheel() {
    return !props.full && ready && confirmedSession() && canAttach.value &&
      term.buffer.active.type === 'alternate' && term.modes.mouseTrackingMode === 'none';
  }
  function flushWheel() {
    wheelFrame = 0;
    const steps = wheelSteps;
    wheelSteps = 0;
    if (!steps || !ownsWheel()) return;
    const box = screenElement.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = Math.max(1, Math.min(term.cols, Math.floor((pointerX - box.left) * term.cols / box.width) + 1));
    const y = Math.max(1, Math.min(term.rows, Math.floor((pointerY - box.top) * term.rows / box.height) + 1));
    send({ type:'input', data:`\x1b[<${wheelDirection < 0 ? 64 : 65};${x};${y}M`.repeat(steps) });
  }
  function codexWheel(event) {
    if (event.ctrlKey || event.shiftKey || !event.deltaY || !wheelCellHeight || !ownsWheel()) return;
    event.preventDefault();
    event.stopPropagation();
    const direction = Math.sign(event.deltaY);
    const start = direction !== wheelDirection || event.timeStamp - wheelTime > 180;
    if (start) resetWheel();
    wheelDirection = direction;
    wheelTime = event.timeStamp;
    pointerX = event.clientX; pointerY = event.clientY;
    // Codex moves several rows per report. Preserve OS acceleration and
    // fractional travel, with one immediate step on first contact or reversal.
    const scale = event.deltaMode === 1 ? wheelCellHeight : event.deltaMode === 2 ? wheelCellHeight * term.rows : 1;
    wheelDistance += Math.abs(event.deltaY) * scale / (3 * wheelCellHeight);
    const whole = Math.max(start ? 1 : 0, Math.floor(wheelDistance));
    wheelDistance -= whole;
    wheelSteps = Math.min(Math.max(30, term.rows), wheelSteps + whole);
    if (start) flushWheel();
    else if (wheelSteps && !wheelFrame) wheelFrame = requestAnimationFrame(flushWheel);
  }
  const stopLocalScroll = bindScroll(term);
  element.addEventListener('wheel', codexWheel, { capture: true, passive: false });
  // Preserve application mouse protocols and normal scrollback. In an
  // unrelated fullscreen program without mouse mode, never inject arrow keys.
  term.attachCustomWheelEventHandler(event => !event.ctrlKey && !event.shiftKey && !!event.deltaY &&
    (term.buffer.active.type !== 'alternate' || term.modes.mouseTrackingMode !== 'none'));
  term.attachCustomKeyEventHandler(event => {
    // Let the browser deliver clipboard bytes through paste. Forwarding Ctrl+V
    // would make the remote CLI read its unrelated X11 clipboard instead.
    if (event.type === 'keydown' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') return false;
    if (event.type === 'keydown' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && term.hasSelection()) {
      document.execCommand('copy');
      event.preventDefault(); return false;
    }
    return true;
  });
  const paste = event => {
    if (element.closest('[inert]') || browsing.value || !ready || !confirmedSession()) return;
    if (canAttach.value && imagePicker.value?.paste(event)) { term.focus(); return; }
    const text = event.clipboardData?.getData('text/plain');
    if (text === undefined) return;
    event.preventDefault(); event.stopImmediatePropagation();
    imagePicker.value?.deferEnter(null);
    input('paste', text); term.focus();
  };
  const pasteFromPage = event => {
    if (!element.contains(event.target) && canAttach.value && pageOwnsPaste(event)) paste(event);
  };
  element.addEventListener('paste', paste, true);
  window.addEventListener('paste', pasteFromPage);
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  // Font loading, zoom and display changes can alter the cell size even when
  // the layout width in CSS pixels stays the same.
  observer.observe(screenElement);
  const renderNext = () => {
    if (rendering || stopped || !renderQueue.length) return;
    const { data, socket, bytes, cached = false, updates = [] } = renderQueue.shift();
    queuedBytes -= bytes;
    if (!cached && socket !== ws) { renderNext(); return; }
    rendering = true;
    const done = () => {
      if (stopped) return;
      rendering = false;
      if (renderQueue.length) renderNext();
      else refreshRead();
    };
    if (data instanceof ArrayBuffer) { term.write(new Uint8Array(data), done); return; }
    const message = data;
    const buffer = term.buffer.active;
    const distance = joined.value ? 0 : buffer.baseY - buffer.viewportY;
    // Serialize resets with writes. A resize/reconnect during a large write must
    // not let the old snapshot append itself to the freshly reset terminal.
    term.reset();
    term.resize(message.meta.pane_width, message.meta.pane_height);
    term.write(snapshotSequence(message), () => {
      if (stopped) return;
      term.write(pendingWrapSequence(term, message.meta));
      term.write(decodeTerminalBytes(message.pending), () => {
        const finish = () => {
          if (!cached && !stopped && socket === ws && socket.readyState === WebSocket.OPEN) {
            if (distance > 0) {
              term.scrollToLine(Math.max(0, term.buffer.active.baseY - distance));
            }
            ready = true; attempt = 0; connection.value = '';
            term.options.disableStdin = false;
            if (!renderedSnapshot && !browsing.value && confirmedSession()) emit('ready', term);
            renderedSnapshot = true; renderedCompleted = message.completed; renderedContentRevision = message.contentRevision;
          }
          done();
        };
        let index = 0;
        const replay = () => {
          if (stopped) return;
          if (index === updates.length) { finish(); return; }
          term.write(decodeTerminalBytes(updates[index++]), replay);
        };
        replay();
      });
    });
  };
  const restoreCache = entry => {
    if (stopped || liveSnapshot || cacheState) return;
    const data = terminalCache(entry?.data);
    if (!data) return;
    cacheState = data;
    tailBytes = data.updates.reduce((bytes, update) => bytes + update.length * 0.75, 0);
    connection.value = '本地缓存，正在连接终端…';
    renderQueue.push({ data: data.snapshot, updates: data.updates.slice(), cached: true, bytes: 0 });
    renderNext();
  };
  restoreCache(peekContent(session, 'terminal'));
  // Storage never delays opening the live socket. A late disk result cannot
  // replace a current server snapshot, including during a session switch.
  const cachedLoad = loadContent(session, 'terminal').then(restoreCache);
  const connect = () => {
    if (stopped || !confirmedSession()) return;
    clearTimeout(checkpointTimer); clearTimeout(snapshotDeadline); checkpointPending = false;
    ready = false; initializedSocket = false; term.options.disableStdin = true;
    connection.value = attempt ? '连接已断开，正在重连…' : '正在连接终端…';
    let socket;
    try {
      socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${hubUrl(`/ws/terminal/${encodeURIComponent(name)}`)}`);
    } catch {
      emit('offline');
      connection.value = '终端连接不可用，正在重试…';
      if (!attempt && !cacheState && props.full) openHistory(false);
      timer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 15000));
      return;
    }
    socket.binaryType = 'arraybuffer';
    ws = socket;
    clearTimeout(snapshotDeadline);
    snapshotDeadline = setTimeout(() => { if (!stopped && socket === ws && !ready) forceReconnect(socket); }, 10000);
    socket.onopen = () => {
      const begin = () => {
        if (stopped || socket !== ws || socket.readyState !== WebSocket.OPEN || initializedSocket) return;
        clearTimeout(initialTimer); initializedSocket = true; lastSize = ''; measure();
      };
      if (cacheState) begin();
      else {
        // Open the network immediately, with a brief bounded grace period for a
        // fast disk result to advertise its baseline. Blocked storage cannot
        // delay the live snapshot or keep the terminal waiting for IndexedDB.
        initialTimer = setTimeout(begin, 25);
        void cachedLoad.then(begin);
      }
    };
    socket.onmessage = event => {
      if (stopped || socket !== ws) return;
      clearTimeout(initialTimer);
      const bytes = typeof event.data === 'string' ? event.data.length * 2 : event.data.byteLength;
      queuedBytes += bytes;
      if (queuedBytes > 32 * 1024 * 1024) {
        renderQueue.length = 0; queuedBytes = 0; socket.close(); return;
      }
      let data = event.data;
      if (data instanceof ArrayBuffer) {
        if (cacheState && tailBytes < 8 * 1024 * 1024 && cacheState.updates.length < 8192) {
          cacheState.updates.push(encodeTerminalBytes(data)); tailBytes += data.byteLength;
          scheduleCache();
          if ((tailBytes > 4 * 1024 * 1024 || cacheState.updates.length > 4096) && !checkpointPending) {
            checkpointPending = send({ type: 'checkpoint' });
          }
        }
      } else {
        try {
          const message = JSON.parse(data);
          data = message.type === 'snapshot-delta' ? applyTerminalDelta(cacheState?.snapshot, message) : message;
          if (!validSnapshot(data) || data.generation !== createdAt || !Object.hasOwn(data, 'completed')) throw new Error('Invalid terminal snapshot');
        } catch {
          // An evicted or corrupted local baseline must retry without a hint;
          // never append a partial snapshot or enable input against cached data.
          cacheState = null; queuedBytes -= bytes; socket.close(); return;
        }
        clearTimeout(snapshotDeadline); clearTimeout(checkpointTimer);
        liveSnapshot = true;
        cacheState = { version: 1, snapshot: data, updates: [] };
        tailBytes = 0; checkpointPending = false; scheduleCache();
      }
      renderQueue.push({ data, socket, bytes });
      renderNext();
    };
    socket.onclose = () => {
      if (stopped || socket !== ws) return;
      emit('offline');
      clearTimeout(initialTimer);
      resetWheel(); ready = false; term.options.disableStdin = true;
      connection.value = '连接已断开，正在重连…';
      timer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 15000));
    };
    socket.onerror = () => socket.close();
  };
  // Cached metadata can refer to a deleted session whose name was reused.
  // Restore it for reading, but wait for the complete authoritative list before
  // opening a socket that could resize/attach to the replacement session.
  const stopNetworkWatch = watch([() => store.cachedSnapshot, nativeKey], () => {
    if (!ws && confirmedSession()) connect();
  }, { immediate: true, flush: 'post' });
  const resumeTerminal = () => { if (!document.hidden && ws && (!ready || checkpointPending)) forceReconnect(); else refreshRead(); };
  window.addEventListener('focus', resumeTerminal); window.addEventListener('online', resumeTerminal);
  document.addEventListener('visibilitychange', resumeTerminal);
  if (!browsing.value) term.focus();
  window.addEventListener('pagehide', persistCache);
  dispose = () => {
    persistCache(); window.removeEventListener('pagehide', persistCache);
    clearTimeout(checkpointTimer); clearTimeout(snapshotDeadline);
    window.removeEventListener('focus', resumeTerminal); window.removeEventListener('online', resumeTerminal);
    document.removeEventListener('visibilitychange', resumeTerminal);
    stopNetworkWatch();
    stopCompletionWatch(); stopThreadWatch(); stopLocalScroll();
    resetWheel(); stopped = true; clearTimeout(timer); clearTimeout(initialTimer); observer.disconnect();
    element.removeEventListener('wheel', codexWheel, true);
    element.removeEventListener('paste', paste, true);
    window.removeEventListener('paste', pasteFromPage);
    ws?.close(); term.dispose(); delete element.terminal; delete element.imageAddon;
  };
}, { immediate: true });
onBeforeUnmount(() => { window.removeEventListener('keydown', shortcut, true); stopWindowsScroll?.(); revision++; dispose(); releaseReadGuard(); });
</script>

<template>
  <div class="terminal-area">
    <div v-if="runningName && canAttach" :inert="browsing" class="terminal-images">
      <span class="session-name">{{ currentSession.displayName || runningName }}</span>
      <button v-if="full" type="button" class="history-search" title="搜索终端和保存的记录 (Ctrl+F)" @click="openHistory()">搜索全文</button>
      <FilePicker :compact="mobile" :key="'files' + draftKey(currentSession)" :session="currentSession" :disabled="store.cachedSnapshot || attaching || imageUploading" @select="emit('compose-files', $event)" />
      <ImageAttachments :compact="mobile" ref="imagePicker" :key="draftKey(currentSession)" v-model="attachments" :session="currentSession" :paste-documents="pasteDocuments" :attach-uploaded="attachImages" :disabled="store.cachedSnapshot || attaching" @busy="imageUploading = $event" @error="imageError = $event" />
      <button v-if="attachments.length && imageError" type="button" :disabled="imageUploading || attaching" @click="attachImages">{{ attaching ? '加入中…' : '加入终端输入区' }}</button>
      <p v-if="imageError" role="alert">{{ imageError }}</p>
    </div>
    <div v-if="runningName" ref="stage" class="terminal-stage">
      <div v-if="full && runningName" v-show="browsing || joined" class="history" :class="{ 'live-match': liveMatch, joined }"
        :style="{ '--reading-size': fontSize + 'px', height: joined ? height + 'px' : null }">
        <div class="paper" :style="joined ? { transform: 'translateY(' + y + 'px)' } : null">
          <div ref="records" class="records" @click.capture="keepSummary">
            <TranscriptReader ref="history" :key="transcriptKey(currentSession)" :session="currentSession" :terminal="source"
              :active="browsing || showRecords" :joined="joined" :online="!store.cachedSnapshot" :positions="positions" @live-match="liveMatch = $event" @close="focus" />
          </div>
          <div v-if="joined" class="terminal-lines" :style="snapshot.style">
            <div v-memo="[lines]" :style="{ paddingTop: lines.offset + 'px' }">
              <div v-for="row in lines.rows" :key="row.i" class="terminal-row">
                <span v-for="(run, i) in row.spans" :key="i" :style="run.style">{{ run.text }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
      <button v-if="joined" type="button" class="jump-live" :style="{ top: height + 'px' }" @mousedown.prevent @click="focus">↓ 回到底部 · Esc</button>
      <iframe v-if="windowsSrc" ref="windowsFrame" :inert="browsing" :key="currentSession.createdAt" :src="windowsSrc" class="windows-terminal" title="交互终端 / Interactive terminal" @load="windowsLoaded"></iframe>
      <div v-else-if="nativeName" ref="host" :inert="browsing" class="terminal-host" :data-view="full ? 'full' : 'terminal'" aria-label="交互终端 / Interactive terminal"></div>
    </div>
    <div v-if="nativeName && connection" class="connection-status" role="status">{{ connection }}</div>
    <div v-if="mobile && runningName" :inert="browsing" class="terminal-keys" role="group" aria-label="终端按键">
      <button v-for="[label,data] in keys" :key="label" type="button" :disabled="(!!connection || store.cachedSnapshot) && !(joined && data === '\x1b')"
        @mousedown.prevent @click="press(data)">{{ label }}</button>
    </div>
    <div v-if="!runningName" class="welcome__container">
      <div class="welcome__content">
        <div class="logo-text">TTYd Hub</div>
        <template v-if="!currentSession">
          <p class="welcome__text">No active session selected.</p>
          <button class="btn btn-primary" @click="emit('create')">Create First Session</button>
        </template>
        <template v-else>
          <p class="welcome__text">Session <span class="highlight">{{ currentSession.displayName || currentSession.name }}</span> is currently stopped.</p>
          <p class="sub-text">Restart the session to continue.</p>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.terminal-images { display:flex; flex-wrap:wrap; align-items:center; justify-content:flex-end; gap:8px; flex-shrink:0; background:#131c2a; padding:6px 12px; }
.terminal-images :deep(.image-attachments) { margin-bottom:0; }
.terminal-images > button:not(.history-search) { color:white; background:#2563eb; padding:8px; border:0; border-radius:6px; margin-top:8px; }
.session-name { flex:1; min-width:0; color:#c8d4e3; font-size:14px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.history-search { cursor:pointer; border:0; background:transparent; color:#b8dafa; font-size:14px; padding:6px; }
.terminal-keys { display:flex; gap:2px; background:#101924; padding:3px 3px max(3px,env(safe-area-inset-bottom)); }
.terminal-keys button { flex:1; min-width:0; min-height:40px; padding:0; color:#dbeafe; font-size:14px; border:0; border-radius:4px; background:#203047; }
.terminal-keys button:active { background:#31587f; }
.history { position:absolute; inset:0; z-index:2; display:flex; flex-direction:column; background:#000; }
.history.live-match { background:transparent; }
.terminal-stage { min-height:0; flex:1; position:relative; overflow:clip; }
.paper, .records { display:contents; }
.history.joined { bottom:auto; display:block; overflow:clip; }
.joined .paper { position:relative; display:block; }
.joined .records { position:absolute; bottom:100%; width:100%; display:flow-root; z-index:1; }
.terminal-lines { color:white; background:black; white-space:pre; user-select:text; overflow-x:auto; font-kerning:none;
  text-spacing-trim:space-all; text-autospace:no-autospace; font-feature-settings:"chws" 0, "halt" 0; }
.terminal-row { height:1lh; }
.terminal-row span { display:inline-block; vertical-align:top; }
.jump-live { position:absolute; transform:translateY(-100%); left:0; width:100%; z-index:3; cursor:pointer; color:#b4defe;
  font:14px/24px Menlo, Monaco, Consolas, "Liberation Mono", monospace; background:#000; border:0; padding:0; white-space:nowrap; }
@media (pointer:coarse) { .jump-live { line-height:36px; } }
.jump-live:is(:hover,:focus-visible) { color:white; text-decoration:underline; }
.terminal-images p { color:#fda4af; font-size:13px; margin-top:6px; }
.terminal-area { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction:column; overflow: hidden; background: #000; position: relative; }
.terminal-host { width: 100%; height:100%; min-width: 0; padding: 8px 4px 4px 8px; box-sizing: border-box; overflow: hidden; }
.terminal-host :deep(.xterm-rows) { contain: layout paint; }
/* xterm measures 32 copies of each glyph, then spaces the displayed text by
   that measurement. Contextual CJK punctuation spacing makes those copies
   narrower than punctuation in prose. Use full advances in both places. */
.terminal-host :deep(.xterm) {
  height: 100%;
  width: 100%;
  text-spacing-trim: space-all;
  text-autospace: no-autospace;
  font-feature-settings: "chws" 0, "halt" 0;
}
.windows-terminal { display:block; width: 100%; height:100%; min-height:0; border: 0; }
.connection-status { position: absolute; right: 12px; top: 52px; z-index: 1; background: var(--bg-secondary); color: var(--text-secondary); border-radius: 6px; padding: 6px 10px; font-size: 12px; pointer-events: none; }

.welcome__container {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--bg-primary);
  background-image: radial-gradient(
    circle at center,
    var(--bg-secondary) 0%,
    var(--bg-primary) 100%
  );
}

.welcome__content {
  text-align: center;
  max-width: 400px;
  padding: 40px;
}

.logo-text {
  font-size: 32px;
  font-weight: 700;
  margin-bottom: 24px;
  background: linear-gradient(
    135deg,
    var(--text-primary),
    var(--text-secondary)
  );
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  letter-spacing: -1px;
}

.welcome__text {
  color: var(--text-secondary);
  font-size: 16px;
  margin-bottom: 24px;
}

.highlight {
  color: var(--text-primary);
  font-weight: 600;
}

.sub-text {
  color: var(--text-tertiary);
  font-size: 14px;
}
</style>
