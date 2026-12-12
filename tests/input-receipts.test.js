const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyEvent } = require('../server/services/codex-activity');

test('Codex commands use terminal delivery; paths, prose and multiline prompts still require model receipts', async () => {
  const { inputKind } = await import('../frontend/src/utils/input-receipts.mjs');
  const codex = { shell: 'codex', activity: { available: false } };
  for (const text of ['/', '/model', '/status', '/new', '/resume', '/review', '/prompts:custom extra arguments', '/unknown-command']) {
    assert.equal(inputKind(text, codex), 'command', text);
  }
  for (const text of ['/home/ubuntu/project', '/tmp/file.md 请检查', '/model\n这是一个例子', '解释 /model 的含义', '普通中文消息']) {
    assert.equal(inputKind(text, codex), 'prompt', text);
  }
  assert.equal(inputKind('/status', { shell: 'bash', activity: { detected: true } }), 'command', 'Codex can be launched in a shell session');
  assert.equal(inputKind('/status', { shell: 'bash' }), 'terminal');
  assert.equal(inputKind('ls -al', { shell: 'bash' }), 'terminal');
});

test('question tool acknowledgement clears the pending mobile input although chat history stays unchanged', async () => {
  const { reconcileInputs, receiptCandidates } = await import('../frontend/src/utils/input-receipts.mjs');
  const state = { messages: [], sequence: 0 };
  const messages = [{ id: 'old', role: 'user', text: '之前的提问' }];
  const pending = [{ id: 'pending', text: '我的补充\r\n第二行', before: ['old'], status: 'delivered' }];
  assert.equal(reconcileInputs(pending, { messages }).length, 1, 'Sending to the terminal alone is not a Codex receipt');
  applyEvent(state, { type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'question' } });
  applyEvent(state, { type: 'response_item', payload: { type: 'function_call_output', call_id: 'question', output: JSON.stringify({ answers: { choice: { answers: ['Option A', 'user_note: 我的补充\n第二行'] } } }) } });
  const data = { messages, inputReceipts: state.inputReceipts };
  assert.equal(reconcileInputs(pending, data).length, 0);
  assert.equal(reconcileInputs([{ ...pending[0], before: receiptCandidates(data).map(r => r.id) }], data).length, 1, 'An older identical answer cannot confirm a new send');
});

test('ordinary, duplicate, delayed and failed sends require their own matching receipt', async () => {
  const { reconcileInputs } = await import('../frontend/src/utils/input-receipts.mjs');
  let pending = ['a', 'b'].map(id => ({ id, text: '重复文字', before: [], receivedAfter: '2026-11-08T00:00:00Z', status: 'uncertain' }));
  pending = reconcileInputs(pending, { messages: [{ id: 'assistant', role: 'assistant', text: '重复文字' }] });
  assert.equal(pending.length, 2);
  const first = { timestamp: '2026-11-08T00:00:01Z', id: 'one', role: 'user', text: '重复文字' };
  pending = reconcileInputs(pending, { messages: [first] }); assert.equal(pending.length, 1);
  pending = reconcileInputs(pending, { messages: [first] }); assert.equal(pending.length, 1);
  pending = reconcileInputs(pending, { messages: [first, { ...first, id: 'two' }] }); assert.equal(pending.length, 0);
  const none = [{ text: 'not received', before: [], receivedAfter: '2026-11-08T00:00:00Z', status: 'uncertain' }];
  assert.equal(reconcileInputs(none, { text: 'terminal screen', activity: { busy: false } }).length, 1);
});

test('only binding the first thread keeps the unfinished draft on this pane', async () => {
  const { draftKey, sameDraft } = await import('../frontend/src/utils/session-drafts.mjs');
  const pane = { name: 'sample', createdAt: '2026-10-07T08:30:00Z' };
  const key = draftKey(pane), bound = draftKey({ ...pane, codexThreadId:'first' });
  assert(sameDraft(key, key));
  assert(sameDraft(key, bound));
  assert(!sameDraft(bound, key));
  assert(!sameDraft(bound, draftKey({ ...pane, codexThreadId:'second' })));
  assert(!sameDraft(key, draftKey({ ...pane, createdAt:'2026-10-07T08:30:01Z', codexThreadId:'first' })));
  assert(!sameDraft(key, draftKey({ ...pane, name:'other', codexThreadId:'first' })));
  assert(!sameDraft(bound, undefined));
});
