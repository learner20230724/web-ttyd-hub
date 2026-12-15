const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');
const { CodexReplies, replyKey } = require('../server/services/codex-replies');
const { applyEvent } = require('../server/services/codex-activity');

function fixture(t) {
  const snapshot = { generation:'g1', threadId:'thread', turn:'turn', activity:{phase:'working'} };
  const activity = { manager:new EventEmitter(), snapshots:new Map([['pane', snapshot]]),
    states:new Map([['pane', { binding:{ socket:'local', threadId:'thread' } }]]), binding:() => ({socket:'local'}), poll() {} };
  const replies = new CodexReplies(activity);
  t.after(() => replies.close());
  const send = (method, fields, socket = 'local') => replies.receive(socket,
    { method, params: { threadId: 'thread', turnId: 'turn', ...fields } });
  const start = (fields = {}) => send('item/started', {item:{ type:'agentMessage', id:'item', phase:'final_answer', ...fields }});
  const append = (delta, extra = {}, socket) => send('item/agentMessage/delta', { itemId:'item', delta, ...extra }, socket);
  return { replies, activity, snapshot, send, start, append, read:() => replies.preview('pane', snapshot) };
}

test('only explicitly started public answers can supply an incremental body', t => {
  const { start, append, read, send } = fixture(t);
  for (const fields of [{phase:'commentary'}, {phase:'analysis'}, {phase:'summary'}, {phase:null},
    {delivery:'async'}, {type:'reasoning'}, {type:'commandExecution'}, {moderation:{display:{mode:'hide'}}}]) {
    start(fields); append('hidden'); assert.equal(read(), null);
  }
  start(); append('<environment_'); assert.equal(read(), null);
  append('context>private'); assert.equal(read(), null);
  start(); append('Another language model started to solve'); assert.equal(read(), null);
  append(' this problem and produced a summary of its thinking process.'); assert.equal(read(), null);
  start();
  send('item/reasoning/textDelta', {itemId:'item',delta:'private'});
  for (const other of [{threadId:'other'}, {turnId:'other'}, {itemId:'other'}, {channel:'analysis'}]) append('private', other);
  append('private', {}, 'other');
  assert.equal(read(), null);
  append('公开正文'); assert.equal(read().text, '公开正文');
});

test('incremental text is coalesced, scoped to a verified pane and never marks a reply finished', async t => {
  const { activity, snapshot, start, append, send, read, replies } = fixture(t);
  const frames = [];
  activity.manager.on('answer:delta', f => frames.push(f));
  start(); append('**测试'); append('** 🌙');
  const copy = read();
  await pause(110);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].text, copy.text);
  assert.equal(frames[0].generation, 'g1');
  append('第二行'); await pause(110);
  assert.equal(copy.text, '**测试** 🌙');
  assert.equal(frames[1].offset, copy.text.length);
  assert.equal(read().text, copy.text + '第二行');
  snapshot.turn = 'other'; assert.equal(read(), null); snapshot.turn = 'turn';
  activity.binding = () => null; assert.equal(read(), null); activity.binding = () => ({socket:'local'});
  send('item/completed', {item:{id:'item'}}); append('stale');
  assert.equal(read().text, copy.text + '第二行');
  assert.equal(read().completion, undefined);
  snapshot.activity.phase = 'interrupted'; assert.equal(read().interrupted, true);
  snapshot.lastAnswer = replyKey('turn', 'item'); assert.equal(read(), null);
  activity.states.clear(); replies.prune(); assert.equal(replies.current.size, 1);
  replies.current.get('thread').started -= 5001;
  replies.prune(); assert.equal(replies.current.size, 0);
});

test('same item IDs across turns map to different rows, with completion only from the rollout', () => {
  const state = { messages:[], sequence:0 };
  const log = (type, payload) => applyEvent(state, { timestamp:'2026-12-01T00:01:02Z', type, payload });
  for (const turn_id of ['one','two']) {
    log('event_msg',{type:'task_started',turn_id});
    log('response_item',{type:'message',role:'assistant',phase:'final_answer',id:'item',content:[{type:'output_text',text:'final'}]});
    assert.equal(state.messages.at(-1).replyKey,replyKey(turn_id, 'item'));
    assert.equal(state.messages.at(-1).completion,undefined);
    log('event_msg',{type:'task_complete',turn_id});
    assert.match(state.messages.at(-1).completion,/完成/);
  }
  assert.notEqual(state.messages[0].replyKey,state.messages[1].replyKey);
});

test('HTTP and socket overlap, out of order replies, gaps and completion converge without duplicating text', async () => {
  const { extendReply, reconcileReply } = await import('../frontend/src/utils/answer-stream.mjs');
  const data = { activeTurn:'turn', messages:[] };
  const first = { key:'key', turn:'turn', text:'中文', version:1 };
  const frame = { ...first, text:'中文**测试**', offset:0, version:2 };
  const second = extendReply(first,frame,data);
  assert.equal(second.text, frame.text);
  assert.equal(extendReply(second,frame,data), second);
  assert.equal(reconcileReply(second,{...data,liveReply:first}),second);
  assert.equal(extendReply(second,{...frame,offset:900,version:5},data),second);
  assert.equal(extendReply(second,{...frame,turn:'later',version:3},data),second);
  const corrected = { ...first, version:6, text:'中文**测试**以及更多' };
  assert.equal(reconcileReply(second,{...data,liveReply:corrected}),corrected);
  assert.equal(reconcileReply(second,{...data,messages:[{replyKey:'key'}]}),null);
  assert.equal(reconcileReply(second,{...data,completed:'done'}),null);
  assert.equal(reconcileReply(second,{...data,activeTurn:'new'}),null);
});

test('only the subscribed socket with the exact session generation and thread receives a body', async t => {
  const server = require('node:http').createServer(), WebSocket = require('ws');
  const manager = new EventEmitter();
  manager.sessions = new Map([['pane',{ status:'running', createdAt:'g', codexThreadId:'t' }]]);
  const wss = require('../server/ws')(server,manager);
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const url = 'ws://127.0.0.1:' + server.address().port + '/ws';
  const readers = [new WebSocket(url),new WebSocket(url),new WebSocket(url)];
  t.after(() => { readers.forEach(ws => ws.terminate()); wss.close(); server.close() });
  const received = [[],[],[]], scope = {name:'pane',generation:'g',threadId:'t'};
  await Promise.all(readers.map(async (ws,i) => {
    await once(ws,'open');
    ws.on('message', data => { const m = JSON.parse(data); if (m.event === 'answer:delta') received[i].push(m.data.text) });
    ws.send(JSON.stringify({event:'answer:watch',data:{...scope,...[{}, {generation:'old'}, {threadId:'other'}][i]}}));
    ws.send('{"event":"ping"}'); await once(ws,'message');
  }));
  manager.emit('answer:delta',{...scope,threadId:'other',text:'unrelated'});
  manager.emit('answer:delta',{...scope,text:'body'});
  await Promise.all(readers.map(ws => new Promise(resolve => {
    ws.on('message', data => { if (JSON.parse(data).event === 'pong') resolve() });
    ws.send('{"event":"ping"}');
  })));
  assert.deepEqual(received,[['body'],[],[]]);
});
