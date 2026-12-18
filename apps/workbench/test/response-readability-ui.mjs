import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, realpath } from 'node:fs/promises';
import assert from 'node:assert/strict';
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: {
    host: '127.0.0.1',
    port: 0,
    // Acceptance must not reset App state when another editor writes a source file.
    hmr: false,
    watch: null,
    fs: {
      allow: [
        fileURLToPath(new URL('../../..', import.meta.url)),
        await realpath(
          fileURLToPath(new URL('../node_modules', import.meta.url)),
        ),
      ],
    },
  },
  logLevel: 'error',
});
await server.listen();
let browser;
const output =
  process.env.CIRCLE_RESPONSE_UI_EVIDENCE || '/tmp/circle-response-readability';
await mkdir(output, { recursive: true });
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
      for (const width of [1280, 375]) {
        const page = await browser.newPage({
          viewport: { width, height: 950 },
        });
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(
          `${server.resolvedUrls.local[0]}test/response-readability-ui.html?language=${language}&theme=${theme}#/session/session1`,
        );
        const table = page.getByRole('region', {
          name: language === 'en' ? 'response table' : '回答表格',
          exact: true,
        });
        await table.waitFor();
        // The table's columns are measured with the fonts they are drawn in.
        await page.evaluate(() => document.fonts.ready);
        const words = await table.evaluate((element) => {
          const walker = document.createTreeWalker(
            element,
            NodeFilter.SHOW_TEXT,
          );
          const words = [];
          let node;
          while ((node = walker.nextNode())) {
            for (const match of node.textContent.matchAll(/\bcompleted\b/gi)) {
              const range = document.createRange();
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              const rects = [...range.getClientRects()].filter(
                (rect) => rect.width > 0 && rect.height > 0,
              );
              words.push({
                word: match[0],
                fragments: rects.map((rect) => ({
                  top: rect.top,
                  left: rect.left,
                  width: rect.width,
                  height: rect.height,
                })),
              });
            }
          }
          return words;
        });
        assert.ok(words.length >= 3, 'representative Completed words exist');
        assert.ok(
          words.every((word) => word.fragments.length === 1),
          `English words must stay whole: ${JSON.stringify(words)}`,
        );
        const resultHeading = table.getByRole('columnheader', {
          name: '结果',
          exact: true,
        });
        // One line of words inside the cell's own padding.
        const heading = await resultHeading.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            whiteSpace: style.whiteSpace,
            height:
              el.getBoundingClientRect().height -
              parseFloat(style.paddingTop) -
              parseFloat(style.paddingBottom),
            lineHeight: parseFloat(style.lineHeight),
          };
        });
        assert.equal(heading.whiteSpace, 'nowrap');
        assert.ok(
          heading.height <= heading.lineHeight + 2,
          'short result header stays on one line',
        );
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
          'table must not stretch whole page',
        );
        const overflow = await table.evaluate((el) => ({
          client: el.clientWidth,
          scroll: el.scrollWidth,
        }));
        if (width === 375) {
          assert.ok(
            overflow.scroll > overflow.client,
            'representative wide table is contained in a scroll region',
          );
          await table.focus();
          for (let step = 0; step < 4; step++)
            await page.keyboard.press('ArrowRight');
          // The keys scroll smoothly: measure once the scroll has come to its end.
          await page.waitForFunction(() => {
            const el = document.querySelector('.markdown-table-scroll');
            return el.scrollLeft >= el.scrollWidth - el.clientWidth - 0.5;
          });
          const visibleResult = await resultHeading.evaluate((el) => {
            const bounds = el.getBoundingClientRect();
            const container = el
              .closest('.markdown-table-scroll')
              .getBoundingClientRect();
            return (
              bounds.left >= container.left - 1 &&
              bounds.right <= container.right + 1
            );
          });
          assert.equal(
            visibleResult,
            true,
            'keyboard can reveal the entire short result column',
          );
        }
        const summary = page.locator('.thinking summary');
        assert.equal(
          await page.locator('.thinking').evaluate((el) => el.open),
          false,
        );
        assert.equal(await summary.locator('.thinking-chevron').count(), 1);
        const before = await summary
          .locator('.thinking-chevron')
          .evaluate((el) => getComputedStyle(el).rotate);
        await summary.focus();
        await page.keyboard.press('Enter');
        assert.equal(
          await page.locator('.thinking').evaluate((el) => el.open),
          true,
        );
        assert.equal(
          await page.locator('.thinking p').textContent(),
          await page.evaluate(() => window.readabilityFixture.thinking),
        );
        const after = await summary
          .locator('.thinking-chevron')
          .evaluate((el) => getComputedStyle(el).rotate);
        assert.notEqual(after, before);
        await page.keyboard.press('Enter');
        assert.equal(
          await page.locator('.thinking').evaluate((el) => el.open),
          false,
        );
        const message = page.locator(
          '[data-message-id="response-readability"]',
        );
        await message.hover();
        await message
          .getByRole('button', {
            name: language === 'en' ? 'copy message' : '复制消息',
            exact: true,
          })
          .click();
        assert.deepEqual(
          await page.evaluate(() => window.readabilityFixture.copied),
          [await page.evaluate(() => window.readabilityFixture.text)],
        );
        const draft = page.getByRole('textbox', {
          name: language === 'en' ? 'message' : '消息',
          exact: true,
        });
        await draft.fill('source navigation retained draft');
        const draftOwner = await draft.elementHandle();
        await page.screenshot({
          path: `${output}/${language}-${theme}-${width}.png`,
        });
        await page
          .getByRole('link', { name: 'public/task-model.mjs:2', exact: true })
          .click();
        await page.locator('.file-view').waitFor();
        await page.waitForFunction(() =>
          document
            .querySelector('.file-view')
            ?.textContent.includes('visibleTasks'),
        );
        // The heading names the file and shows its folder beneath it.
        const fileText = await page.locator('.file-view').innerText();
        assert.ok(fileText.includes('task-model.mjs'), fileText);
        assert.ok(fileText.includes('public'), fileText);
        await page
          .getByRole('button', {
            name: language === 'en' ? 'close file' : '关闭文件',
            exact: true,
          })
          .click();
        await table.waitFor();
        assert.equal(
          await draft.inputValue(),
          'source navigation retained draft',
        );
        assert.equal(
          await draftOwner.evaluate((node) => node.isConnected),
          true,
          'source drawer must retain the conversation composer',
        );
        assert.deepEqual(errors, []);
        cases.push({
          language,
          theme,
          width,
          heading,
          words,
          overflow,
          before,
          after,
          native: false,
          passed: true,
        });
        await page.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        native: false,
        scope:
          'Full original CircleWorkbench with screenshot-representative model response; isolated clipboard-port spy; actual source route and native details keyboard interaction',
        cases,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: true, cases, output }));
} finally {
  await browser?.close();
  await server.close();
}
