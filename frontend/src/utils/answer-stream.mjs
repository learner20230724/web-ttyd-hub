// HTTP gives the authoritative prefix on entry, gaps and reconnects. A poll
// that left before a socket frame must not overwrite a longer prefix.
export function reconcileReply(current, data) {
  const incoming = data.liveReply
  if (data.completed || data.messages?.some(m => m.replyKey && m.replyKey === current?.key)) return null
  if (incoming) {
    return current?.key === incoming.key && current.version > incoming.version
      ? current : incoming
  }
  if (current && (data.sourceState === 'unavailable' || data.activeTurn === current.turn)) return current
  return null
}

export function extendReply(current, frame, data) {
  if (!data || data.completed || frame.turn !== data.activeTurn || typeof frame.text !== 'string' ||
      data.messages.some(m => m.replyKey === frame.key)) return current
  const previous = current?.key === frame.key ? current : null
  if (previous && frame.version <= previous.version) return current
  const prefix = previous?.text || ''
  // A poll may have delivered part of a batch while the server coalesced it.
  const overlap = prefix.length - frame.offset
  if (overlap < 0 || overlap > frame.text.length ||
      prefix.slice(frame.offset) !== frame.text.slice(0, overlap)) return current
  return { key: frame.key, turn: frame.turn, version: frame.version, text: prefix + frame.text.slice(overlap) }
}
