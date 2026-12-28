import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { sel } from './helpers/design.mjs';

const dialogBody = sel(DIALOG_PARTS.body);
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_TERMINAL_PREVIEW_EVIDENCE ??
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-terminal-preview-')));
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
    for (const theme of ['light', 'dark'])
      for (const width of [1000, 375]) {
        const page = await browser.newPage({
          viewport: { width, height: 800 },
        });
        await page.goto(
          `${server.resolvedUrls.local[0]}test/terminal-selection-preview-ui.html?language=${language}&theme=${theme}`,
        );
        await page.locator('.terminal-selection-text').waitFor();
        const expected = await page.evaluate(() => window.previewFixture);
        assert.equal(
          await page.locator('.terminal-selection-text').textContent(),
          expected.text,
        );
        assert.equal(expected.text.split('\n').length, 600);
        assert.ok(expected.checks.every(Boolean));
        const raw = page.locator('.terminal-selection-original');
        assert.equal(await raw.evaluate((el) => el.open), false);
        assert.equal(await raw.locator('pre').isVisible(), false);
        await page
          .getByRole('button', {
            name: language === 'en' ? 'copy selected text' : '复制选中文字',
            exact: true,
          })
          .click();
        await raw.locator('summary').click();
        assert.equal(
          await raw.locator('pre').textContent(),
          expected.file.content,
        );
        await page
          .getByRole('button', {
            name: language === 'en' ? 'copy original attachment' : '复制原附件',
            exact: true,
          })
          .click();
        assert.deepEqual(
          await page.evaluate(() => window.previewFixture.copies),
          [expected.text, expected.file.content],
        );
        await raw.locator('summary').click();
        // The selection is one part of the attachment dialog's body: where it came from stays with
        // its text at the note's own margin, and the dialog's gap between parts adds nothing to it
        const spacing = await page.locator(dialogBody).evaluate((body) => {
          const caption = body.querySelector('.panel-note');
          const text = body
            .querySelector('.terminal-selection-text')
            .closest('figure');
          return {
            parts: body.children.length,
            between: text.offsetTop - caption.offsetTop - caption.offsetHeight,
            margin: Number.parseFloat(getComputedStyle(caption).marginBottom),
          };
        });
        assert.equal(spacing.parts, 1, JSON.stringify(spacing));
        assert.ok(
          Math.abs(spacing.between - spacing.margin) <= 1,
          JSON.stringify(spacing),
        );
        await page
          .locator('.terminal-selection-text')
          .evaluate((el) => (el.scrollTop = 0));
        // The picture starts where the dialog does: where the selection came from, over its text
        await page.locator(dialogBody).evaluate((el) => (el.scrollTop = 0));
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({
          path: `${output}/${language}-${theme}-${width}.png`,
        });
        cases.push({
          language,
          theme,
          width,
          selectedLines: 600,
          metadataInitiallyFolded: true,
          exactCopies: true,
        });
        await page.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        scope:
          'headless original-theme component display; no terminal or model authority inferred',
        cases,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server.close();
}
