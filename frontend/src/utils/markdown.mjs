import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { tableMarkdown } from './terminal-tables.mjs'

// Older Android shells block new windows. Preserve their existing link handling.
const opensNewTabs = !navigator.userAgent.includes('; wv)') || navigator.userAgent.includes(' TTYdHub');
export function renderMarkdown(text, highlight) {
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
  if (highlight) highlight(body)
  return body.innerHTML
}
