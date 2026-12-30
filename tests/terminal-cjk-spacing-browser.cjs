// The fixture font only supplies synthetic punctuation with the OpenType halt
// feature (1000-unit full advance, 500-unit half advance). This makes the
// repeated-punctuation measurement differ from prose even without Mac fonts.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const { fixture } = require('./terminal-fixture.cjs');

const { once } = require('node:events');
const express = require('express');

// A separate document with the same xterm + fit setup as the Windows worker.
// Only the parent application can supply the production typography fix.
async function windowsFixture() {
  const app = express();
  const session = { name:'demo', createdAt:'2026-10-01', shell:'codex', status:'running' };
  app.get('/api/sessions', (_, res) => res.json({ sessions:[session] }));
  app.get('/api/sessions/shells', (_, res) => res.json({ platform:'win32', shells:[] }));
  app.get('/api/sessions/demo/mobile', (_, res) => res.json({ messages:[], text:'示例' }));
  app.get('/api/sessions/demo/questions', (_, res) => res.json({ requests:[], supported:false }));
  app.get('/xterm.js', (_, res) => res.sendFile(require.resolve('@xterm/xterm')));
  app.get('/fit.js', (_, res) => res.sendFile(require.resolve('@xterm/addon-fit')));
  app.get('/xterm.css', (_, res) => res.sendFile(path.join(path.dirname(require.resolve('@xterm/xterm')), '../css/xterm.css')));
  app.get('/terminal/demo', (_, res) => res.type('html').send(`<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="/xterm.css"><style>html,body,#terminal{margin:0;width:100%;height:100%;background:black;overflow:hidden}</style>
    <div id="terminal"></div><script src="/xterm.js"></script><script src="/fit.js"></script><script>
      const term = window.term = new Terminal({ scrollback:10000, fontSize:14, theme:{background:'#000000'} });
      const fit = new FitAddon.FitAddon();
      term.loadAddon(fit); term.open(document.getElementById('terminal'));
      function resize() { fit.fit(); }
      new ResizeObserver(resize).observe(document.body);
    </script>`));
  app.use(express.static(process.env.HUB_PUBLIC_DIR || path.join(__dirname, '../server/public')));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  return { base:'http://127.0.0.1:' + server.address().port, cleanup:() => server.close() };
}

async function verify(engine, windows) {
  const f = await (windows ? windowsFixture() : fixture());
  let browser;
  try {
    browser = await engine.launch();
    const page = await browser.newPage({ viewport:{ width:1707, height:985 }, deviceScaleFactor:1.5 });
    page.setDefaultTimeout(8000);
    // The DOM renderer measures punctuation. The GPU atlas has no DOM rows.
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type, ...args) {
        return type === 'webgl2' ? null : original.call(this, type, ...args);
      };
    });
    await page.goto(f.base);
    await page.locator('.session-card').click();
    let frame = page.mainFrame();
    if (windows) {
      await page.getByRole('button', { name:'实时终端', exact:true }).click();
      frame = await (await page.locator('iframe.windows-terminal').elementHandle()).contentFrame();
      await frame.waitForFunction(() => window.term?.options.fontSize === 15);
    } else {
      await page.waitForFunction(() => document.querySelector('.terminal-host')?.terminal?.options.disableStdin === false);
    }
    const font = process.env.HUB_CJK_TEST_FONT || path.join(__dirname, 'fixtures/cjk-spacing.ttf');
    await page.route('**/fixture-font', route => route.fulfill({ path:font, contentType:'application/octet-stream' }));
    await frame.addStyleTag({ content:"@font-face {font-family: FixtureCJK; src: url('/fixture-font')}" });
    const metrics = await frame.evaluate(async () => {
      const fonts = await document.fonts.load('15px FixtureCJK', '，。');
      if (!fonts.length) throw Error('Test font failed to load');
      const host = document.querySelector('.terminal-host');
      const t = window.term || host.terminal;
      t.options.fontFamily = '"Liberation Mono", FixtureCJK, monospace';
      window.resize?.();
      const width = t.element.querySelector('.xterm-screen').getBoundingClientRect().width;
      return { chrome:host ? innerWidth - host.clientWidth + 12 + 14 : 0, cell:width / t.cols };
    });
    for (const width of windows ? [1707, 1200, 412, 1707] : [158, 101, 157].map(n => Math.round(metrics.chrome + (n + .5) * metrics.cell))) {
      await page.setViewportSize({ width, height:985 });
      if (windows) {
        await page.waitForFunction(w => innerWidth === w, width);
        const drawer = page.getByRole('button', { name:'会话列表', exact:true });
        if (width === 412 && await drawer.getAttribute('aria-expanded') === 'true') {
          await drawer.click();
          await page.waitForFunction(() => document.querySelector('.sidebar')?.getBoundingClientRect().right <= 0);
        }
        await page.evaluate(async () => {
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await Promise.all(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
        });
        await frame.evaluate(() => window.resize());
      } else {
        await page.waitForFunction(n => document.querySelector('.terminal-host').terminal.cols === n,
          Math.floor((width - metrics.chrome) / metrics.cell));
      }
      const cols = await frame.evaluate(() => (window.term || document.querySelector('.terminal-host').terminal).cols);
      const sample = '窗口，宽度。'.repeat(Math.min(3, Math.floor((cols - 2) / 12))) +
        '观测情况'.repeat(Math.floor(Math.max(0, cols - 48) / 8));
      const line = sample + 'A'.repeat(cols - 2 - sample.length * 2) + '从';
      const body = '\x1b[?1049h\x1b[2J\x1b[H' + line.slice(0, -1) + '\x1b[92m从\x1b[0m\r\n下一行\x1b[3;5H\x1b[92m从\x1b[0m\x1b[4;1H';
      if (windows) await frame.evaluate(data => new Promise(done => window.term.write(data, done)), body);
      else f.output(body);
      const label = engine.name() + (windows ? ' Windows' : ' tmux');
      const row = frame.locator('.xterm-rows > div').first();
      await frame.waitForFunction(s => document.querySelector('.xterm-rows > div')?.textContent === s, line);
      const edge = await row.evaluate(el => {
        const range = document.createRange();
        range.selectNodeContents(el.lastElementChild);
        return { glyph: range.toString(), remaining: el.getBoundingClientRect().right - range.getBoundingClientRect().right,
          pageFits: document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight };
      });
      assert.equal(edge.glyph, '从');
      assert(Math.abs(edge.remaining) <= 0.5, label + ': end glyph offset ' + (-edge.remaining) + ' CSS px at ' + cols + ' columns');
      assert(edge.pageFits);

      // Compare the painted glyph with the same glyph on an otherwise empty
      // reference row. DOM text alone still contains a clipped character.
      await frame.waitForFunction(() => document.querySelectorAll('.xterm-rows > div')[2]?.textContent.includes('从'));
      const rows = frame.locator('.xterm-rows > div');
      async function greenPixels(index) {
        const png = await rows.nth(index).screenshot({ scale: 'css' });
        return frame.evaluate(async encoded => {
          const image = new Image(); image.src = 'data:image/png;base64,' + encoded;
          await image.decode();
          const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
          const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          let count = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i+1] > pixels[i]+32 && pixels[i+1] > pixels[i+2]+32) count++;
          }
          return count;
        }, png.toString('base64'));
      }
      const painted = await greenPixels(0), reference = await greenPixels(2);
      assert(reference > 8 && painted >= reference * 0.85, JSON.stringify({ painted, reference, cols }));
      console.log(label, cols, 'columns, trailing glyph margin', edge.remaining.toFixed(2), 'CSS px, painted pixels', painted, '/', reference);
    }
  } finally { await browser?.close(); await f.cleanup(); }
}

(async () => {
  for (const engine of process.argv.includes('--chromium') ? [chromium] : [chromium, webkit]) {
    await verify(engine, true);
    await verify(engine, false);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
