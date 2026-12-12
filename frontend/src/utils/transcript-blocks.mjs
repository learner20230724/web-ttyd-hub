// Older caches are still searchable offline. New pages use server offsets so
// headings and fake role labels in command output can never split a record.
const legacy = /(?:^|\n\n)(你|Codex · 工作进展|Codex|调用 [^\n]+|执行结果|文件改动|命令[^\n]*|执行出错)\n/g
function legacyRecords(text) {
  const rows = []
  for (const m of text.matchAll(legacy)) {
    const kind = ({ '你': 'user', Codex: 'answer', 'Codex · 工作进展': 'progress', '执行结果': 'output',
      '文件改动': 'edit', '执行出错': 'error' })[m[1]] || (m[1].startsWith('命令') ? 'command' : 'tool')
    rows.push({ offset: m.index + (m[0].startsWith('\n') ? 2 : 0), kind })
  }
  if (rows[0]?.offset !== 0) rows.unshift({ offset: 0, kind: 'plain' })
  return rows
}
function describe(text, kind) {
  const [title, line = ''] = text.split('\n', 2)
  if (kind === 'edit') {
    const name = text.match(/\n\s*"([^"\n]+)"\s*:/)?.[1]
    return name ? 'Edited ' + name : title
  }
  if (kind === 'command' || kind === 'failed') {
    const command = line.replace(/^(?:\S*\/)?(?:ba|z)?sh -l?c /, '')
    return (kind === 'failed' ? title + ' · ' : 'Ran ') + command.slice(0, 150)
  }
  if (kind === 'tool' && /^调用 (?:exec|exec_command|shell)$/.test(title)) {
    let command = line
    if (line === '{') {
      try { command = JSON.parse(text.slice(title.length + 1)).cmd } catch { command = '' }
    }
    if (typeof command === 'string' && command) return 'Ran ' + command.slice(0, 150)
  }
  if (kind === 'tool') return title.replace(/^调用 /, 'Called ').slice(0, 120)
  return title.slice(0, 100)
}
function diffFor(text) {
  const begin = text.indexOf('{'), end = text.lastIndexOf('}')
  if (begin < 0 || end < begin) return []
  let changes
  try { changes = JSON.parse(text.slice(begin, end + 1)) } catch { return [] }
  const files = []
  for (const [path, change] of Object.entries(changes)) {
    const patch = change?.unified_diff ?? change?.content
    if (typeof patch !== 'string') continue
    const lines = patch.split('\n').map(line => change.type === 'add' ? '+' + line : change.type === 'delete' ? '-' + line : line)
    const added = lines.filter(l => l.startsWith('+') && !l.startsWith('+++ ')).length
    const removed = lines.filter(l => l.startsWith('-') && !l.startsWith('--- ')).length
    files.push({ path, lines, added, removed })
  }
  return files
}
export function blocksFor(page) {
  const text = page.text
  if (!text) return []
  const records = page.records?.length ? page.records : legacyRecords(text)
  const blocks = []
  for (let i = 0; i < records.length; i++) {
    const { offset, kind } = records[i]
    const end = i + 1 < records.length ? records[i + 1].offset - 2 : text.length
    const raw = text.slice(offset, end)
    const previous = blocks.at(-1)
    const shortResult = kind === 'output' && raw.length < 120 && !raw.includes('\n', raw.indexOf('\n') + 1)
    const fold = !shortResult && ['tool', 'output', 'command', 'edit', 'failed'].includes(kind)
    // Keep related calls, command events and their results in one disclosure.
    // Errors and edits always get their own visible summary.
    const together = previous?.fold && (kind === 'output' || (['command','tool'].includes(kind) &&
      !['edit','failed'].includes(previous.kind))) && previous.count < 12
    if (together) {
      previous.count++
      previous.end = end
      if (kind === 'command') previous.label = describe(raw, kind)
    } else {
      const title = fold ? describe(raw, kind) : ''
      const skip = shortResult || ['user','progress','answer'].includes(kind) ? raw.indexOf('\n') + 1 : 0
      blocks.push({ offset, end, kind, fold, label: title, count: 1, skip })
    }
  }
  for (const block of blocks) {
    block.body = text.slice(block.offset + block.skip, block.end)
    if (block.kind === 'edit') {
      block.files = diffFor(block.body)
      if (block.files.length) block.label = 'Edited ' + block.files.map(f => f.path + ' (+' + f.added + ' -' + f.removed + ')').join(', ')
    }
  }
  return blocks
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
