// Scroll through the terminal buffer into the saved transcript. The two
// sources can arrive in either order, including from an offline cache.
module.exports = async function readTerminalRecords(page) {
  await page.waitForFunction(() => {
    if (document.querySelector('.history .transcript')) return true;
    const host = document.querySelector('.terminal-host');
    if (!host?.terminal) return false;
    host.dispatchEvent(new WheelEvent('wheel', { deltaY: -100000, bubbles: true, cancelable: true }));
    return false;
  }, null, { polling: 70, timeout: 5500 });
};
