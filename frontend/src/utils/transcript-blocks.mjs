// Read-only saved records. Use the writer's boundaries, never infer headings
// or generate terminal status lines from text inside a tool result.
export function blocksFor(page) {
  if (!page.text) return []
  const records = page.records?.length ? page.records : [{ offset: 0, kind: 'plain' }]
  return records.map(({ offset, kind }, i) => {
    const end = i + 1 < records.length ? records[i + 1].offset - 2 : page.text.length
    const raw = page.text.slice(offset, end)
    const split = kind === 'plain' ? -1 : raw.indexOf('\n')
    const fold = ['tool', 'output', 'command', 'edit', 'failed'].includes(kind) && split >= 0 &&
      (raw.length > 120 || raw.includes('\n', split + 1))
    return { offset, end, kind, fold, title: split < 0 ? '' : raw.slice(0, split), body: raw.slice(split + 1) }
  })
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
