// Only provisional, visible answer text lives here. The rollout remains the
// source of ordering, completion, receipts, history and read acknowledgements.
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;
const replyKey = (turn, item) => validId(turn) && validId(item) ? JSON.stringify([turn, item]) : null;
const maxLength = 2 * 1024 * 1024;
const hidden = ['<environment_context>', '# AGENTS.md instructions', '<subagent_notification>', '<turn_aborted>',
  'Another language model started to solve this problem and produced a summary of its thinking process.'];
function internalText(text, partial = false) {
  return hidden.some(tag => text.startsWith(tag) || partial && tag.startsWith(text));
}

class CodexReplies {
  constructor(activity) {
    this.activity = activity;
    this.current = new Map();
  }
  receive(socket, { method, params: p }) {
    if (!validId(p?.threadId) || p.channel || p.phase === 'analysis' || p.phase === 'summary') return;
    const id = p.threadId;
    const previous = this.current.get(id);
    if (method === 'item/started') {
      const item = p.item;
      if (item?.type !== 'agentMessage' || item.phase !== 'final_answer' || item.delivery ||
          item.questions?.length || item.moderation || item.channel || !replyKey(p.turnId, item.id)) return;
      if (previous) clearTimeout(previous.timer);
      this.current.set(id, { socket, turn: p.turnId, item: item.id, key: replyKey(p.turnId, item.id),
        text: '', offset: 0, version: 0, started: Date.now() });
      if (item.text) this.append(id, item.text);
      return;
    }
    if (!previous || previous.socket !== socket) return;
    if (method === 'thread/closed' || method === 'thread/archived' ||
        method === 'turn/started' && previous.turn !== p.turn?.id) {
      this.forget(id);
      return;
    }
    if (p.turnId !== previous.turn || previous.finished) return;
    if (method === 'item/agentMessage/delta' && p.itemId === previous.item) this.append(id, p.delta);
    if (method === 'item/completed' && p.item?.id === previous.item) {
      previous.finished = true;
      // Don't guess completion or publish the same answer twice. The
      // immutable message will replace this preview on the next file read.
      void this.activity.poll();
    }
  }
  append(id, delta) {
    const reply = this.current.get(id);
    if (!delta || typeof delta !== 'string') return;
    if (reply.text.length + delta.length > maxLength) { reply.finished = true; return; }
    reply.text += delta;
    if (internalText(reply.text, true)) {
      if (internalText(reply.text)) this.forget(id);
      return;
    }
    reply.version++;
    if (reply.timer) return;
    reply.timer = setTimeout(() => {
      reply.timer = null;
      for (const [name, snapshot] of this.activity.snapshots) {
        if (snapshot.threadId !== id || !this.preview(name, snapshot)) continue;
        this.activity.manager.emit('answer:delta', {
          name, generation: snapshot.generation, threadId: id, turn: reply.turn, key: reply.key,
          version: reply.version, offset: reply.offset, text: reply.text.slice(reply.offset),
        });
      }
      reply.offset = reply.text.length;
    }, 80);
    reply.timer.unref();
  }
  preview(name, snapshot) {
    const reply = this.current.get(snapshot?.threadId);
    if (!reply?.version || snapshot.turn !== reply.turn || snapshot.completed ||
        this.activity.binding(name)?.socket !== reply.socket ||
        snapshot.lastAnswer === reply.key || snapshot.lastAnswer === true) return null;
    const phase = snapshot.activity.phase;
    return { key: reply.key, turn: reply.turn, version: reply.version, text: reply.text,
      interrupted: phase === 'interrupted' || phase === 'error' };
  }
  forget(id) {
    clearTimeout(this.current.get(id)?.timer);
    this.current.delete(id);
  }
  prune() {
    const active = new Set();
    for (const state of this.activity.states.values()) {
      const id = state.binding?.threadId, reply = this.current.get(id);
      if (reply && state.binding.socket === reply.socket && !state.completed &&
          state.lastAnswer !== reply.key && state.lastAnswer !== true) active.add(id);
    }
    for (const [id, reply] of this.current) {
      // An idle observation may finish while a first turn is being verified.
      // Keep the prefix private through that race, bounded by the binding TTL.
      if (!active.has(id) && Date.now() - reply.started >= 5000) this.forget(id);
    }
  }
  close() { for (const id of this.current.keys()) this.forget(id); }
}
module.exports = { CodexReplies, replyKey, internalText };
