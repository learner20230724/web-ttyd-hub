// Read-only saved records. Use the writer's boundaries, never infer headings
// or generate terminal status lines from text inside a tool result.
export function blocksFor(page) {
  if (!page.text) return []
  const records = page.records?.length ? page.records : [{ offset: 0, kind: 'plain' }]
  return records.map(({ offset, kind }, i) => {
    const end = i + 1 < records.length ? records[i + 1].offset - 2 : page.text.length
    const raw = page.text.slice(offset, end)
    const split = kind === 'plain' ? -1 : raw.indexOf('\n')
    return { start: page.start, key: page.start + ':' + offset, offset, end, kind, title: split < 0 ? '' : raw.slice(0, split), body: raw.slice(split + 1) }
  })
}

// A tool request, the command(s) that it ran and its response are distinct
// records. Keep them all searchable, but count the requests exactly once.
const toolKinds = new Set(['tool', 'output', 'command', 'edit', 'failed'])
export function transcriptEntries(pages) {
  const result = []
  let group
  for (const page of pages) {
    for (const item of blocksFor(page)) {
      if (toolKinds.has(item.kind)) {
        if (!group) {
          group = { kind: 'tools', key: item.key, start: item.start, items: [], count: 0, failed: 0 }
          result.push(group)
        }
        group.items.push(item)
        if (item.kind === 'tool') group.count++
        if (item.kind === 'failed') group.failed++
      } else {
        group = null
        // The completion event follows the final message on disk. Put the
        // timestamp immediately above that message, even across network ranges.
        if (item.kind === 'completed' && result.at(-1)?.kind === 'answer') {
          const answer = result.pop()
          result.push(item, answer)
        } else result.push(item)
      }
    }
  }
  return result
}

// Compact per-page counts keep memory bounded even for very common terms.
export function findMatches(text, pattern, target = -1) {
  pattern.lastIndex = 0
  let count = 0, match
  while ((match = pattern.exec(text))) {
    if (count === target) return match.index
    count++
  }
  return target < 0 ? count : -1
}
export const searchPattern = query => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')

// Match the visible passage against dialogue only. Full-screen Codex can
// pin a (truncated) prompt above the middle of an answer. Normal scrollback
// can instead start with the CLI welcome banner. Neither is the cut point.
const clean = value => value.replace(/[\s*`_#>|•›─━│]/gu, '')
export function beforeScreen(entries, screen) {
  if (!screen) return { entries }
  const lines = screen.lines
  let first = lines.findIndex(line => clean(line))
  if (first < 0) return { entries }
  if (lines[first].includes('OpenAI Codex')) {
    first = lines.findIndex(line => line.startsWith('›'))
    if (first < 0) return { entries }
  }
  const pinned = screen.alternate && first === 0 && lines[0].startsWith('›') && lines[1]
  const sample = lines.slice(pinned ? 1 : first).map(clean).filter(Boolean).slice(0, 3)
  if (!sample.length) return { entries }
  const needles = sample.map((_, i) => sample.slice(0, i + 1).join('')).reverse().filter(s => s.length >= 8)
  if (!needles.length) return { entries }
  let best = -1, anchor
  for (let i = entries.length - 1; i >= 0; i--) {
    const b = entries[i]
    if (!['user', 'progress', 'answer'].includes(b.kind) || (pinned && b.kind === 'user')) continue
    const text = clean(b.body)
    for (const needle of needles) {
      if (needle.length < best) break
      const at = text.indexOf(needle)
      if (at < 0) continue
      anchor = best === needle.length || text.indexOf(needle, at + 1) >= 0 ? null : { index: i, at }
      best = needle.length
      break
    }
  }
  if (!anchor) return { entries }
  const { index, at } = anchor
  const body = entries[index].body
  let pos = 0, remaining = at
  for (const char of body) {
    if (!remaining) break
    remaining -= clean(char).length
    pos += char.length
  }
  const prefix = body.slice(0, pos).trimEnd()
  const result = entries.slice(0, index)
  if (prefix) result.push({ ...entries[index], body: prefix })
  return { entries: result, continued: Boolean(prefix), inset: pinned ? screen.rowHeight : 0 }
}
