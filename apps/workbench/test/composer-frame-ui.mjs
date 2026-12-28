import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { composerClass } from 'circle-design/components/composer';
import { MODEL_PARTS } from 'circle-design/components/model-picker';
import { sel } from './helpers/design.mjs';

const composerSel = `.composer-area ${sel(composerClass())}`;

// The message box while a turn works, and the model's name under it: one ring
// of the brand colours round the box in every approval mode, the mode's colour
// once the turn ends, and a name whose letters are whole, g and y included, at
// every text size.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const MODEL = 'gpt-6-luna';
const frameOf = (node) => {
  const style = getComputedStyle(node);
  const ring = getComputedStyle(node, '::before');
  return {
    border: style.borderTopWidth,
    edge: style.borderTopColor,
    clear: /rgba\(0, 0, 0, 0\)|transparent/.test(style.borderTopColor),
    ring: ring.opacity,
    inset: ring.top,
    image: ring.backgroundImage.startsWith('conic-gradient'),
    outline: style.outlineStyle,
  };
};
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() =>
    localStorage.setItem('circle.workbench.language', 'en'),
  );
  await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
  const message = page.getByRole('textbox', { name: 'message', exact: true });
  await message.waitFor();

  // Each approval mode and each text size, in both themes.
  for (const theme of ['light', 'dark'])
    for (const [textSize, mode] of [
      ['small', 'manual'],
      ['default', 'accept-edits'],
      ['larger', 'plan'],
      ['default', 'auto'],
    ]) {
      const where = `${theme} ${textSize} ${mode}`;
      // The preview runtime keeps the session in local storage; the next
      // document reads it before the application mounts.
      const seed = await page.evaluate(
        async ({ theme, textSize, mode, model }) => {
          const { PreviewRuntime } = await import('/src/model/state.ts');
          const runtime = new PreviewRuntime(localStorage);
          runtime.change((snapshot) => {
            snapshot.settings.theme = theme;
            snapshot.settings.textSize = textSize;
            const session = snapshot.sessions.find(
              (row) => row.id === 'session1',
            );
            session.model = model;
            session.mode = mode;
            session.state = 'running';
            // A request the person has not answered makes the turn wait;
            // this one works.
            snapshot.interactions = snapshot.interactions.filter(
              (row) => row.sessionId !== 'session1',
            );
            session.turn = {
              verb: 'working',
              startedAt: Date.now(),
              waited: 0,
              tokens: 0,
            };
          });
          return localStorage.getItem('circle.workbench.preview.v1');
        },
        { theme, textSize, mode, model: MODEL },
      );
      await page.addInitScript((seed) => {
        localStorage.setItem('circle.workbench.preview.v1', seed);
      }, seed);
      await page.reload();
      await message.waitFor();
      const composer = page.locator(composerSel);
      await page.waitForFunction(
        (selector) =>
          document.querySelector(selector)?.dataset.state === 'working',
        composerSel,
      );
      // Focus is on the box while a turn works, as it is when a person writes.
      await message.focus();

      const name = page.locator(`.composer-area ${sel(MODEL_PARTS.name)}`);
      assert.equal(await name.textContent(), MODEL, where);
      const fit = await name.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const text = range.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return {
          textTop: text.top,
          textBottom: text.bottom,
          top: box.top,
          bottom: box.bottom,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
        };
      });
      assert.ok(
        fit.scrollHeight <= fit.clientHeight &&
          fit.textBottom <= fit.bottom + 0.5 &&
          fit.textTop >= fit.top - 0.5,
        `${where}: the model's name is not cut off: ${JSON.stringify(fit)}`,
      );

      // The frame: while the turn works the ring of the brand colours is the
      // box's only frame, in every approval mode.
      const frame = await composer.evaluate(frameOf);
      const where_ = `${where}: ${JSON.stringify(frame)}`;
      assert.equal(frame.border, '2px', where_);
      assert.ok(frame.clear, `${where_}: no second frame round the ring`);
      assert.equal(frame.ring, '1', where_);
      assert.ok(frame.image, where_);
      assert.equal(frame.inset, '-2px', `${where_}: the ring is the frame`);
      assert.equal(frame.outline, 'none', where_);

      // When the turn ends, the mode's colour is the frame again and the
      // ring goes; manual keeps the plain control line.
      await page.evaluate(async () => {
        const { PreviewRuntime } = await import('/src/model/state.ts');
        const runtime = new PreviewRuntime(localStorage);
        runtime.change((snapshot) => {
          const session = snapshot.sessions.find(
            (row) => row.id === 'session1',
          );
          session.state = 'idle';
          delete session.turn;
        });
        const seed = localStorage.getItem('circle.workbench.preview.v1');
        sessionStorage.setItem('composer-frame-seed', seed);
      });
      await page.addInitScript(() => {
        const seed = sessionStorage.getItem('composer-frame-seed');
        if (seed) localStorage.setItem('circle.workbench.preview.v1', seed);
      });
      await page.reload();
      await message.waitFor();
      await page.waitForFunction(
        (selector) => !document.querySelector(selector)?.dataset.state,
        composerSel,
      );
      const rest = await composer.evaluate(frameOf);
      const rest_ = `${where} at rest: ${JSON.stringify(rest)}`;
      assert.ok(!rest.clear, rest_);
      assert.equal(rest.border, mode === 'manual' ? '1px' : '2px', rest_);
      assert.equal(rest.ring, '0', rest_);
      await page.evaluate(() =>
        sessionStorage.removeItem('composer-frame-seed'),
      );
    }
  assert.deepEqual(errors, []);
  console.log(
    "the message box at work has one ring in every mode and its mode's colour at rest, and the model's name is whole at every text size",
  );
} finally {
  await browser?.close();
  await server.close();
}
