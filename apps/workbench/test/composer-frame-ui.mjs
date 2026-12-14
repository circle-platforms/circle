import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// The message box while a turn works, and the model's name under it, as the
// design library draws them: one ring round the box, and a name whose letters
// are whole, g and y included, at every text size.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const MODEL = 'gpt-6-luna';
let browser;
try {
  browser = await chromium.launch({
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

  for (const theme of ['light', 'dark'])
    for (const textSize of ['small', 'default', 'larger'])
      for (const mode of ['manual', 'accept-edits', 'plan', 'auto']) {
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
        const composer = page.locator('.composer-area .ch-composer');
        await page.waitForFunction(
          () =>
            document.querySelector('.composer-area .ch-composer')?.dataset
              .state === 'working',
        );
        // Focus is on the box while a turn works, as it is when a person writes.
        await message.focus();

        const name = page.locator('.composer-area .ch-model-name');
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

        // The frame: while the turn works the box has one ring of the brand
        // colours. In manual mode it stands where the border is; with a mode,
        // the mode's colour stays round the frame and the ring runs inside it,
        // which is circle-design's own drawing of a mode at work.
        const frame = await composer.evaluate((node) => {
          const style = getComputedStyle(node);
          const ring = getComputedStyle(node, '::before');
          return {
            border: style.borderTopWidth,
            edge: style.borderTopColor,
            ring: ring.opacity,
            inset: ring.top,
            image: ring.backgroundImage.startsWith('conic-gradient'),
            outline: style.outlineStyle,
          };
        });
        assert.equal(frame.border, '2px', `${where}: ${JSON.stringify(frame)}`);
        assert.equal(frame.ring, '1', `${where}: ${JSON.stringify(frame)}`);
        assert.ok(frame.image, `${where}: ${JSON.stringify(frame)}`);
        assert.equal(
          frame.outline,
          'none',
          `${where}: ${JSON.stringify(frame)}`,
        );
        const clear = /rgba\(0, 0, 0, 0\)|transparent/.test(frame.edge);
        if (mode === 'manual') {
          assert.ok(
            clear,
            `${where}: no second frame: ${JSON.stringify(frame)}`,
          );
          assert.equal(frame.inset, '-2px', `${where}: the ring is the frame`);
        } else {
          assert.ok(
            !clear,
            `${where}: the mode's colour: ${JSON.stringify(frame)}`,
          );
          assert.equal(frame.inset, '1px', `${where}: the ring runs inside`);
        }
      }
  assert.deepEqual(errors, []);
  console.log(
    "the message box at work has one ring as circle-design draws it, and the model's name is whole at every text size",
  );
} finally {
  await browser?.close();
  await server.close();
}
