const test = require('node:test');
const assert = require('node:assert/strict');

test('local scrolling preserves fractional pixels, line and page units and leaves zoom and remote wheels alone', async t => {
  const { localScroll } = await import('../frontend/src/utils/terminal-history.mjs');
  const target = new EventTarget();
  target.clientHeight = 600;
  const deltas = [];
  let local = true;
  global.cancelAnimationFrame = () => {};
  t.after(() => { delete global.cancelAnimationFrame; });
  const binding = localScroll(target, { rows: 30 }, () => local, delta => deltas.push(delta));
  const wheel = (deltaY, deltaMode, ctrlKey = false) => {
    const event = Object.assign(new Event('wheel', { cancelable: true }), { deltaY, deltaMode, ctrlKey });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  assert(wheel(-.25, 0));
  assert(wheel(2, 1));
  assert(wheel(-1, 2));
  assert(!wheel(1, 0, true));
  local = false;
  assert(!wheel(-40, 0));
  binding.dispose();
  local = true;
  assert(!wheel(-40, 0));
  assert.deepEqual(deltas, [-.25, 40, -600]);
});
