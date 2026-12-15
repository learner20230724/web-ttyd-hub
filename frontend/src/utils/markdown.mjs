import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { tableMarkdown } from './terminal-tables.mjs'

// Older Android shells block new windows. Preserve their existing link handling.
const opensNewTabs = !navigator.userAgent.includes('; wv)') || navigator.userAgent.includes(' TTYdHub');
function markdownBody(text) {
  const body = DOMPurify.sanitize(marked.parse(tableMarkdown(text)), {
    FORBID_TAGS: ['img'], FORBID_ATTR: ['style'], RETURN_DOM: true,
  })
  if (opensNewTabs) {
    for (const link of body.querySelectorAll('a[href], area[href]')) {
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      link.removeAttribute('download')
    }
  }
  return body
}
export function renderMarkdown(text, highlight) {
  const body = markdownBody(text)
  if (highlight) highlight(body)
  return body.innerHTML
}

// Reconcile sanitized output in place. Keep completed paragraphs and table
// rows, horizontal scroll in code blocks and existing text selection intact.
function patchChildren(parent, next, start = 0) {
  let old = parent.childNodes[start]
  for (const node of Array.from(next.childNodes)) {
    if (!old) { parent.append(node); continue }
    const following = old.nextSibling
    if (!old.isEqualNode(node)) {
      if (node.nodeType === Node.TEXT_NODE && old.nodeType === Node.TEXT_NODE && node.data.startsWith(old.data)) {
        old.appendData(node.data.slice(old.length))
      } else if (node.nodeType === Node.ELEMENT_NODE && node.localName === old.localName &&
          node.namespaceURI === old.namespaceURI && node.attributes.length === old.attributes.length &&
          Array.from(node.attributes).every(a => a.isEqualNode(old.getAttributeNode(a.name)))) {
        patchChildren(old, node)
      } else old.replaceWith(node)
    }
    old = following
  }
  while (old) { const following = old.nextSibling; old.remove(); old = following }
}
// Only seal complete top-level blocks. Blank lines inside a list, quote,
// table or unfinished fence are not block boundaries. The final render still
// reconciles the entire answer, including late reference definitions.
function stableLength(text) {
  if (text.length < 2048 || !text.includes('\n\n') || text.includes('\r')) return 0
  let offset = 0, stable = 0
  for (const token of marked.lexer(text)) {
    if (!text.startsWith(token.raw, offset)) break
    offset += token.raw.length
    if (token.type === 'space' && offset < text.length) stable = offset
  }
  return stable
}
const prefixes = new WeakMap()
function displayMarkdown(element, { value, oldValue }) {
  if (value === oldValue) return
  if (!value.live) {
    prefixes.delete(element)
    if (!oldValue) element.innerHTML = value.html
    else if (oldValue.html !== value.html) {
      const template = document.createElement('template')
      template.innerHTML = value.html
      patchChildren(element, template.content)
    }
    return
  }
  const previous = prefixes.get(element)
  const { prefix, count } = previous && value.text.startsWith(previous.prefix)
    ? previous : { prefix: '', count: 0 }
  const tail = value.text.slice(prefix.length)
  const cut = stableLength(tail)
  const body = markdownBody(cut ? tail.slice(0, cut) : tail)
  if (cut) {
    prefixes.set(element, { prefix: value.text.slice(0, prefix.length + cut), count: count + body.childNodes.length })
    body.append(...Array.from(markdownBody(tail.slice(cut)).childNodes))
  } else if (!prefix) prefixes.delete(element)
  patchChildren(element, body, count)
}
export const vAnswerMarkdown = { mounted: displayMarkdown, updated: displayMarkdown }
