// The app returns a private message port only after handling the user's link.
// Fetch through the page so saved photos use the same cache and login as the preview.
export function prepareGallerySave(event, imageUrl, id) {
  const random = new Uint8Array(16)
  crypto.getRandomValues(random)
  const ticket = Array.from(random, n => n.toString(16).padStart(2, '0')).join('')
  const action = 'ttydhub-gallery://save/' + id + '/' + ticket
  event.currentTarget.href = action
  const cancel = () => window.removeEventListener('message', receive)
  const timer = setTimeout(cancel, 120000)
  async function receive(message) {
    if (message.data !== action || message.ports.length !== 1) return
    clearTimeout(timer)
    cancel()
    const port = message.ports[0]
    try {
      const response = await fetch(imageUrl, { cache: 'force-cache', mode: 'same-origin', redirect: 'error' })
      if (!response.ok) throw Error()
      const blob = await response.blob()
      if (!blob.size || blob.size > 20 * 1024 * 1024) throw Error()
      let offset = 0
      port.onmessage = async ({ data }) => {
        if (data !== 'next') { port.close(); return }
        if (offset === blob.size) { port.postMessage('end'); port.close(); return }
        try {
          const bytes = new Uint8Array(await blob.slice(offset, offset + 48 * 1024).arrayBuffer())
          offset += bytes.length
          port.postMessage(btoa(String.fromCharCode(...bytes)))
        } catch { port.postMessage('error'); port.close() }
      }
    } catch { port.postMessage('error'); port.close() }
  }
  window.addEventListener('message', receive)
}
