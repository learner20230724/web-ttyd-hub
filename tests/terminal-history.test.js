const test = require('node:test');
const assert = require('node:assert/strict');
const { Terminal } = require('@xterm/headless');

test('terminal search joins wrapped rows and locates wide cells without leaving the active screen', async () => {
  const { terminalPage } = await import('../frontend/src/utils/terminal-history.mjs');
  const term = new Terminal({ cols: 10, rows: 3, allowProposedApi: true });
  let selection;
  term.select = (...args) => { selection = args; };
  const write = data => new Promise(resolve => term.write(data, resolve));
  try {
    await write('中文abcdefghi');
    let page = terminalPage(term);
    assert(page.text.includes('中文abcdefghi'));
    assert(page.reveal(page.text.indexOf('文abc'), 4));
    assert.deepEqual(selection, [2, 0, 5]);
    assert(page.reveal(page.text.indexOf('efgh'), 4));
    assert.deepEqual(selection, [8, 0, 4]);
    await write('\x1b[?1049h\x1b[H/model');
    page = terminalPage(term);
    assert(page.text.includes('中文abcdefghi'));
    assert.equal(page.reveal(page.text.indexOf('中文'), 2), false);
    assert(page.reveal(page.text.indexOf('/model'), 6));
    assert.deepEqual(selection, [0, 0, 6]);
    assert.equal(term.buffer.active.type, 'alternate');
    await write('\x1b[H/status');
    assert.equal(page.reveal(page.text.indexOf('/model'), 6), false, 'a rewritten row must not highlight unrelated text');
  } finally { term.dispose(); }
});
