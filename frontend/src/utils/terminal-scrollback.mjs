import { computed, nextTick, ref, shallowRef } from 'vue'
import { localScroll } from './terminal-history.mjs'
import { captureLines, terminalLayout } from './terminal-lines.mjs'

// The origin is the first buffered line. Negative offsets show xterm rows,
// positive offsets reveal the saved transcript directly above that line.
export function useScrollback(stage, history, enabled, markRead) {
  const records = ref(null), joined = ref(false), showRecords = ref(false)
  const snapshot = shallowRef(null), y = ref(0), height = ref(0)
  const visible = computed(() => snapshot.value?.visible(y.value, height.value))
  let cancelGesture, waiting

  function leave() {
    cancelGesture?.()
    joined.value = showRecords.value = false
    snapshot.value = waiting = null
    y.value = 0
  }
  function resize(layout) {
    height.value = Math.min(stage.value.clientHeight, layout.top + layout.end * layout.rowHeight)
  }
  function keepSummary(event) {
    const summary = event.target.closest('summary')
    if (!joined.value || !summary) return
    const top = summary.getBoundingClientRect().top
    requestAnimationFrame(() => {
      if (!joined.value || !summary.isConnected) return
      // The saved records grow upward from the join. Keep the disclosure
      // where it was clicked when its content expands below it.
      y.value += top - summary.getBoundingClientRect().top
    })
  }
  function scroll(term, delta) {
    if (!joined.value) {
      const b = term.buffer.active
      if (!stage.value || (delta >= 0 && b.viewportY === b.baseY)) return false
      if (!b.baseY && !history.value?.hasPages) return false
      const layout = terminalLayout(term, stage.value)
      if (!layout.rowHeight) return false
      resize(layout)
      snapshot.value = captureLines(term, layout)
      y.value = -b.viewportY * layout.rowHeight
      joined.value = true
      term.scrollToBottom()
    }
    const next = y.value - delta
    if (next <= snapshot.value.start && delta > 0) {
      // A disclosure can own focus just before its row leaves the DOM.
      if (records.value?.contains(document.activeElement)) term.focus()
      leave()
      markRead()
      return false
    }
    if (next > 0 && !showRecords.value && (history.value?.hasPages || history.value?.notice)) {
      history.value.join(snapshot.value.seam)
      showRecords.value = true
      const pending = waiting = snapshot.value
      nextTick(() => {
        if (pending !== waiting) return
        waiting = null
        y.value = Math.min(y.value, records.value.offsetHeight)
        if (y.value <= snapshot.value.start) leave()
      })
    }
    y.value = waiting || next <= 0 ? next : Math.min(next, records.value?.offsetHeight || 0)
    return true
  }
  function bind(term, frame) {
    const sources = [stage.value]
    if (frame) sources.push(frame.contentDocument.body)
    const gestures = sources.map(el => localScroll(el, term, enabled, delta => scroll(term, delta)))
    cancelGesture = () => gestures.forEach(g => g.cancel())
    // A scrollbar drag or Shift+PageUp can scroll xterm without a wheel event.
    const position = term.onScroll(() => {
      const b = term.buffer.active
      if (!enabled() || b.viewportY === b.baseY) return
      if (!joined.value) scroll(term, 0)
      else term.scrollToBottom()
    })
    // Keep the composer live even when the PTY redraws or a draft wraps.
    const render = term.onRender(() => {
      if (joined.value && stage.value) resize(terminalLayout(term, stage.value))
    })
    // onData also carries mouse/focus reports. Only an explicit submit or
    // interrupt returns to live output. Editing stays beside the passage.
    const input = term.onData(data => {
      if (joined.value && (data === '\r' || data === '\x03')) leave()
    })
    return () => {
      gestures.forEach(g => g.dispose())
      position.dispose()
      render.dispose()
      input.dispose()
      cancelGesture = null
    }
  }
  return { records, joined, showRecords, snapshot, y, height, visible, leave, bind, keepSummary }
}
