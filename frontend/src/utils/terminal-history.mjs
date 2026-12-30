// Capture before xterm's mouse protocol can turn a local gesture into remote
// wheel/arrow reports. Keep fractional trackpad and touchscreen travel.
export function localScroll(element, term, enabled, scroll) {
  let x, y, time, speed = 0, frame
  function wheel(event) {
    if (!enabled() || event.ctrlKey || !event.deltaY) return
    event.preventDefault()
    event.stopImmediatePropagation()
    cancel()
    if (event.deltaMode === 0) scroll(event.deltaY)
    else scroll(event.deltaY * (event.deltaMode === 1 ? element.clientHeight / term.rows : element.clientHeight))
  }
  function start(event) {
    cancelAnimationFrame(frame)
    x = event.touches[0]?.clientX
    y = event.touches.length === 1 && enabled() ? event.touches[0].clientY : undefined
    time = event.timeStamp
    speed = 0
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
    if (y === undefined) return
    y = undefined
    if (event.timeStamp - time > 80) return
    time = performance.now()
    function glide(now) {
      if (!enabled() || Math.abs(speed) < .05) return
      const elapsed = Math.max(0, now - time)
      time = now
      speed *= Math.exp(-elapsed / 185)
      if (scroll(speed * elapsed)) frame = requestAnimationFrame(glide)
    }
    frame = requestAnimationFrame(glide)
  }
  const cancel = () => { cancelAnimationFrame(frame); y = undefined }
  const handlers = { wheel, touchstart:start, touchmove:move, touchend:end, touchcancel:cancel, keydown:cancel }
  for (const [type, handler] of Object.entries(handlers)) element.addEventListener(type, handler, { capture:true, passive:false })
  function dispose() {
    cancel()
    for (const [type, handler] of Object.entries(handlers)) element.removeEventListener(type, handler, { capture:true })
  }
  return { cancel, dispose }
}
