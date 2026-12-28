import assert from 'node:assert/strict';
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';
import { STREAM_PARTS } from 'circle-design/components/streaming';
import { wbComposeClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

// A command the runtime has kept must be said while it lasts, and one it never
// answered must leave a card the person can act on. (#216)
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE || '/tmp/circle-runtime-wait-ui';
await mkdir(output, { recursive: true });
let browser;
const cases = [];
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const language of ['en', 'zh-CN'])
    for (const theme of ['dark', 'light'])
      for (const width of [1000, 375]) {
        const page = await browser.newPage({
          viewport: { width, height: 800 },
        });
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', (error) => errors.push(String(error)));
        await page.goto(
          `${server.resolvedUrls.local[0]}test/runtime-wait-ui.html?language=${language}&theme=${theme}`,
        );
        const word = (en, zh) => (language === 'en' ? en : zh);
        const waitRow = page.locator('[data-testid="runtime-wait"]');
        await waitRow.waitFor();
        const row = (await waitRow.textContent()) ?? '';
        assert.match(
          row,
          word(
            /Circle is still working on custom-command/,
            /Circle 正在处理 custom-command/,
          ),
          'the wait says what the runtime holds',
        );
        assert.match(row, word(/9s/, /9 秒/), 'and how long it has held it');
        const alert = page.getByRole('alert', {
          name: word('action failed', '操作失败'),
          exact: true,
        });
        assert.equal(await alert.count(), 1, 'the card is one alert');
        // A line of the conversation: what failed, what to check and what can be done. Only the
        // runtime's own words are folded, with their copy at the line's end
        const cause =
          (await alert.locator('.runtime-failure-cause').textContent()) ?? '';
        assert.equal(
          cause.trim(),
          `✖ ${await page.evaluate(() => window.waitFixture.failure.message)}`,
          'the cause once, not a heading and then the cause again',
        );
        assert.equal(
          await alert
            .locator(sel(STREAM_PARTS.copy))
            .getByRole('button', {
              name: word('copy error details', '复制错误详情'),
              exact: true,
            })
            .count(),
          1,
        );
        assert.equal(
          await alert
            .getByText(
              word(
                'check whether it ran before sending it again',
                '先确认它是否已经执行，再重新发送',
              ),
              { exact: true },
            )
            .isVisible(),
          true,
        );
        assert.equal(await alert.locator('pre').count(), 0);
        await alert
          .getByRole('button', {
            name: word('error details', '错误详情'),
            exact: true,
            expanded: false,
          })
          .click();
        assert.equal(
          (await alert.locator('pre').textContent()) ?? '',
          await page.evaluate(() => window.waitFixture.failure.detail),
          'the runtime words stay for a diagnosis',
        );
        await page.screenshot({
          path: `${output}/${language}-${theme}-${width}-card.png`,
        });
        assert.equal(
          await alert
            .getByRole('button', { name: word('retry', '重试'), exact: true })
            .count(),
          0,
          'a command that timed out may still run: the card offers no retry',
        );
        await alert
          .getByRole('button', {
            name: word('copy error details', '复制错误详情'),
            exact: true,
          })
          .click();
        assert.deepEqual(await page.evaluate(() => window.waitFixture.copied), [
          await page.evaluate(() => window.waitFixture.failure.detail),
        ]);
        await alert
          .getByRole('button', { name: word('dismiss', '关闭'), exact: true })
          .click();
        assert.deepEqual(await page.evaluate(() => window.waitFixture.calls), [
          'dismiss session1',
        ]);
        assert.equal(
          await page.locator('[data-testid="command-failure"]').count(),
          0,
          'dismissing takes the card away',
        );
        assert.equal(
          await waitRow.getByRole('button').count(),
          0,
          'the wait row only says what is held: nothing can stop it from here',
        );
        // The first message of a conversation is asked from the home page: a
        // frozen channel must be said there too, not only in a conversation.
        await page.evaluate(() => {
          const fixture = window.waitFixture;
          fixture.runtime.change((state) => {
            const row = state.sessions.find(
              (item) => item.id === state.activeSessionId,
            );
            if (row) row.actionFailure = fixture.failure;
          });
        });
        await page.goto(
          `${server.resolvedUrls.local[0]}test/runtime-wait-ui.html?language=${language}&theme=${theme}#/home`,
        );
        assert.equal(
          await page.locator('[data-testid="runtime-wait"]').count(),
          1,
          'the home page says the wait as well',
        );
        assert.equal(
          await page.locator('[data-testid="command-failure"]').count(),
          1,
          'and shows the card under its own composer',
        );
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
          'nothing runs past the window',
        );
        // The home page's bar wraps where its row runs out of room: no two of its
        // buttons cover each other (#700), and its model stays at the end.
        const bar = await page
          .locator(`${sel(wbComposeClass({ home: true }))} .composer-footbar`)
          .evaluate((node) => {
            const boxes = [...node.querySelectorAll('button')]
              .filter((button) => button.getClientRects().length)
              .map((button) => {
                const box = button.getBoundingClientRect();
                return {
                  name: button.getAttribute('aria-label') ?? button.textContent,
                  left: box.left,
                  right: box.right,
                  top: box.top,
                  bottom: box.bottom,
                };
              });
            const covered = [];
            for (const [i, a] of boxes.entries())
              for (const b of boxes.slice(i + 1))
                if (
                  a.left < b.right - 0.5 &&
                  b.left < a.right - 0.5 &&
                  a.top < b.bottom - 0.5 &&
                  b.top < a.bottom - 0.5
                )
                  covered.push([a.name, b.name]);
            const end = node.lastElementChild.getBoundingClientRect().right;
            const right = node.getBoundingClientRect().right;
            const padding = parseFloat(getComputedStyle(node).paddingRight);
            return { covered, atEnd: Math.abs(right - padding - end) <= 1 };
          });
        assert.deepEqual(bar, { covered: [], atEnd: true });
        await page.screenshot({
          path: `${output}/${language}-${theme}-${width}.png`,
        });
        assert.deepEqual(errors, []);
        cases.push({ language, theme, width, passed: true });
        await page.close();
      }
} finally {
  await browser?.close();
  await server.close();
}
console.log(JSON.stringify({ passed: true, cases, output }));
