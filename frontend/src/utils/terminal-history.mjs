// Keep the xterm rows as the source of truth. Index characters, not UTF-16
// offsets as columns: CJK, emoji and combining marks occupy different widths.
export function terminalPage(term) {
  const buffer = term?.buffer.active
  if (!buffer) return null
  const rows = [], parts = []
  // While an alternate screen is active its saved normal buffer still
  // belongs to this terminal. Report its matches without changing TUI mode.
  if (buffer.type === 'alternate') {
    const normal = term.buffer.normal
    for (let n = 0; n < normal.length; n++) {
      const line = normal.getLine(n)
      if (!line) continue
      if (n && !line.isWrapped) parts.push('\n')
      parts.push(line.translateToString(true))
    }
    parts.push('\n')
  }
  let length = parts.reduce((total, part) => total + part.length, 0)
  for (let n = 0; n < buffer.length; n++) {
    const line = buffer.getLine(n)
    if (!line) continue
    if (n && !line.isWrapped) { parts.push('\n'); length++ }
    const text = line.translateToString(true)
    rows.push({ start: length, n, text })
    length += text.length
    parts.push(text)
  }
  function cell(at) {
    const row = rows.findLast(r => r.start <= at)
    const line = row && buffer.getLine(row.n)
    if (!line || line.translateToString(true) !== row.text) return null
    let offset = row.start, x = 0
    while (offset < at && x < term.cols) {
      const c = line.getCell(x)
      offset += c.getChars().length || 1
      x += c.getWidth() || 1
    }
    return row.n * term.cols + x
  }
  return {
    start: -1, text: parts.join(''),
    reveal(offset, size) {
      if (term.buffer.active !== buffer) return false
      const begin = cell(offset), end = cell(offset + size)
      if (begin === null || end === null || end <= begin) return false
      const row = Math.floor(begin / term.cols)
      if (row < buffer.viewportY || row >= buffer.viewportY + term.rows) {
        term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)))
      }
      term.select(begin % term.cols, row, end - begin)
      return true
    }
  }
}

// Capture before xterm's mouse protocol can turn a local gesture into remote
// wheel/arrow reports. Keep fractional trackpad and touchscreen travel.
export function localScroll(element, term, enabled, earlier) {
  let remainder = 0, x, y, time, speed = 0, frame
  function scroll(pixels) {
    const height = term.element?.querySelector('.xterm-screen')?.clientHeight / term.rows
    if (!height) return
    if (pixels > 0) pixels = earlier(pixels)
    if (!pixels) return
    const top = term.buffer.active.viewportY
    const distance = pixels + remainder
    // The portion above the first terminal row belongs to the document.
    // Do not drop even a fractional trackpad delta at this boundary.
    if (distance < -top * height) {
      if (top) term.scrollToTop()
      remainder = 0
      earlier(distance + top * height)
      return
    }
    const lines = Math.trunc(distance / height)
    remainder = distance - lines * height
    if (lines) term.scrollLines(lines)
  }
  function wheel(event) {
    if (!enabled() || event.ctrlKey || !event.deltaY) return
    event.preventDefault()
    event.stopImmediatePropagation()
    if (event.deltaMode === 0) scroll(event.deltaY)
    else scroll(event.deltaY * (event.deltaMode === 1 ? element.clientHeight / term.rows : element.clientHeight))
  }
  function start(event) {
    cancelAnimationFrame(frame)
    x = event.touches[0]?.clientX
    y = event.touches.length === 1 && enabled() ? event.touches[0].clientY : undefined
    time = event.timeStamp
    speed = remainder = 0
  }
  function move(event) {
    if (event.touches.length !== 1 || !enabled()) y = undefined
    if (y === undefined) return
    if (!speed && Math.abs(event.touches[0].clientX - x) > Math.abs(event.touches[0].clientY - y)) {
      y = undefined
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    const next = event.touches[0].clientY
    speed = (y - next) / Math.max(8, event.timeStamp - time)
    scroll(y - next)
    y = next
    time = event.timeStamp
  }
  function end(event) {
    if (y === undefined || event.timeStamp - time > 80) return
    y = undefined
    time = performance.now()
    function glide(now) {
      if (!enabled() || Math.abs(speed) < .05) return
      const elapsed = Math.max(0, now - time)
      time = now
      speed *= Math.exp(-elapsed / 185)
      scroll(speed * elapsed)
      frame = requestAnimationFrame(glide)
    }
    frame = requestAnimationFrame(glide)
  }
  const cancel = () => { cancelAnimationFrame(frame); y = undefined }
  const handlers = { wheel, touchstart:start, touchmove:move, touchend:end, touchcancel:cancel, keydown:cancel }
  for (const [type, handler] of Object.entries(handlers)) element.addEventListener(type, handler, { capture:true, passive:false })
  return () => {
    cancelAnimationFrame(frame)
    for (const [type, handler] of Object.entries(handlers)) element.removeEventListener(type, handler, true)
  }
}
