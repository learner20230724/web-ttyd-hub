import { ansiStyle } from './ansi.mjs'

// The cursor may be in the middle of a wrapped draft. Keep its prompt, the
// padding above it and any native command/file picker on the live side.
export function terminalLayout(term, stage) {
  const screen = term.element.querySelector('.xterm-screen')
  const buffer = term.buffer.active
  const line = i => buffer.getLine(buffer.baseY + i)
  const text = i => line(i)?.translateToString(true).trimEnd() || ''
  let prompt = buffer.cursorY
  while (prompt > 0 && !text(prompt).startsWith('›')) prompt--
  const hasPrompt = prompt > 0 && !line(prompt).getCell(0).isInverse()
  let end = hasPrompt ? prompt : buffer.cursorY || term.rows
  if (hasPrompt) {
    if (!text(end - 1)) end--
    // Slash commands wrap on narrow screens. Codex uses reverse video for
    // the selected item and indents the continuation of each description.
    if (/^›\s*\//u.test(text(prompt))) {
      for (let i = end - 1; i > 0 && /^(?:[› ] \/| {4,}\S)/u.test(text(i)); i--) {
        if (text(i).startsWith('›') && !line(i).getCell(0).isInverse()) break
        if (/^[› ] \//u.test(text(i))) end = i
      }
    } else if (/enter\/tab insert|esc close/i.test(text(end - 1))) {
      // The file picker keeps its filter tabs even with no matches.
      for (let i = end - 2; i > 0; i--) {
        if (text(i).trim() === 'Mentions') { end = i; break }
      }
    }
  }
  const rect = screen.getBoundingClientRect()
  const origin = stage.ownerDocument === screen.ownerDocument ? stage.getBoundingClientRect() : {top:0, left:0}
  const top = rect.top - origin.top
  const left = rect.left - origin.left
  const rowHeight = screen.clientHeight / term.rows
  return { top, left, rowHeight, cellWidth:screen.clientWidth / term.cols, end }
}

function color(value, rgb) {
  if (value < 0) return undefined
  return rgb ? '#' + value.toString(16).padStart(6, '0') : value
}
function style(cell) {
  return ansiStyle({
    fg:color(cell.getFgColor(), cell.isFgRGB()), bg:color(cell.getBgColor(), cell.isBgRGB()),
    inverse:cell.isInverse(), bold:cell.isBold(), dim:cell.isDim(), italic:cell.isItalic(),
    underline:cell.isUnderline(), strike:cell.isStrikethrough(), overline:cell.isOverline(),
  })
}

// Retain xterm cell widths (including combining and wide characters). Vue
// inserts plain text, so terminal output never passes through an HTML parser.
function runs(line, cell, width) {
  const spans = []
  let run, key
  for (let x = 0; x < line.length; x++) {
    line.getCell(x, cell)
    const size = cell.getWidth()
    if (!size) continue
    const text = cell.isInvisible() ? ' ' : cell.getChars() || ' '
    const advance = size === 1 && /^[ -~]$/.test(text) ? '1ch' :
      size === 2 && /^\p{sc=Han}$/u.test(text) ? '1em' : ''
    const next = advance && [advance, cell.isBold(), cell.isItalic(), cell.isDim(), cell.isInverse(), cell.isStrikethrough(),
      cell.isUnderline(), cell.isOverline(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor()].join(',')
    if (next && key === next) {
      run.text += text
      run.cols += size
    } else {
      key = next
      run = {text, cols:size, style:style(cell)}
      if (advance) run.style.letterSpacing = 'calc(' + (width * size) + 'px - ' + advance + ')'
      spans.push(run)
    }
  }
  for (const span of spans) span.style.width = span.cols * width + 'px'
  return spans
}

// Only the current screen can be repainted in place. Freeze it now, retain
// handles to earlier lines, and format those only as they enter the viewport.
export function captureLines(term, layout) {
  const b = term.buffer.active, cell = b.getNullCell()
  const base = b.baseY
  const lines = Array.from({ length:base + layout.end }, (_, i) => b.getLine(i))
  const cache = new Map()
  let range
  const get = i => {
    if (!cache.has(i)) cache.set(i, { i, spans:runs(lines[i], cell, layout.cellWidth) })
    return cache.get(i)
  }
  for (let i = base; i < lines.length; i++) get(i)
  return {
    start:-base * layout.rowHeight,
    seam: { alternate:b.type === 'alternate', rowHeight:layout.rowHeight,
      lines:lines.slice(0, 24).map(line => line.translateToString(true).trim()) },
    style:{ paddingTop:layout.top + 'px', paddingLeft:layout.left + 'px', fontFamily:term.options.fontFamily,
      fontSize:term.options.fontSize + 'px', lineHeight:layout.rowHeight + 'px' },
    visible(y, height) {
      const top = Math.max(0, Math.floor((-y - layout.top) / layout.rowHeight))
      const bottom = Math.min(lines.length, Math.ceil((height - y) / layout.rowHeight))
      // Most trackpad events only change the translation. Keep Vue and
      // text selection on the same nodes until we exhaust the overscan.
      if (range && top >= range.first && bottom <= range.last) return range
      const first = Math.max(0, top - 8)
      const last = Math.min(lines.length, bottom + 8)
      const rows = []
      for (let i = first; i < last; i++) rows.push(get(i))
      for (const i of cache.keys()) if (i < base && (i < first || i >= last)) cache.delete(i)
      range = { rows, first, last, offset:first * layout.rowHeight }
      return range
    }
  }
}
