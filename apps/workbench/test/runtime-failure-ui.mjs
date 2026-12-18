import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_FAILURE_UI_EVIDENCE || '/tmp/circle-runtime-failure-ui';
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
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(String(e)));
        await page.goto(
          `${server.resolvedUrls.local[0]}test/runtime-failure-ui.html?language=${language}&theme=${theme}`,
        );
        const alert = page.getByRole('alert', {
          name: language === 'en' ? 'action failed' : '操作失败',
          exact: true,
        });
        await alert.waitFor();
        assert.equal(await alert.count(), 1);
        const word = (english, chinese) =>
          language === 'en' ? english : chinese;
        const button = (english, chinese) =>
          alert.getByRole('button', {
            name: word(english, chinese),
            exact: true,
          });
        const more = button('error details', '错误详情');
        const resume = button('resume conversation', '继续对话');
        const connection = button('review connection', '检查连接配置');
        const composer = page.locator('.composer textarea');
        const focused = () =>
          composer.evaluate((el) => el === document.activeElement);
        const show = (name, stopped) =>
          page.evaluate(
            ([name, stopped]) => window.failureFixture.show(name, stopped),
            [name, stopped],
          );
        /** The buttons of a failure's line: resume conversation, review connection. */
        const buttons = async (name, stopped) => {
          await show(name, stopped);
          await page.locator(`[data-message-id="failure-${name}"]`).waitFor();
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(done)),
          );
          return [await resume.count(), await connection.count()];
        };
        /** The cause is on screen to its last character: nothing of it is cut or ends in an ellipsis. */
        const whole = async (text) => {
          const cause = alert.locator('.runtime-failure-cause');
          assert.equal((await cause.textContent()).trim(), text);
          assert.deepEqual(
            await cause.evaluate((el) => ({
              across: el.scrollWidth <= el.clientWidth,
              down: el.scrollHeight <= el.clientHeight,
              inside:
                el.getBoundingClientRect().right <=
                document.querySelector('.transcript').getBoundingClientRect()
                  .right,
            })),
            { across: true, down: true, inside: true },
          );
        };
        const shot = (name) =>
          page.screenshot({
            path: `${output}/${language}-${theme}-${width}-${name}.png`,
          });

        // A request the endpoint refused: its cause, and the arrow for what else it said.
        // Neither the settings nor sending it again would cure it
        await whole('✖ 404 status code (no body)');
        assert.equal(await alert.locator('pre').count(), 0);
        assert.equal(await resume.count(), 0);
        assert.equal(await connection.count(), 0);
        await more.click();
        assert.equal(await more.getAttribute('aria-expanded'), 'true');
        // Opened, what was said under the cause, without the cause again
        const error = await page.evaluate(() => window.failureFixture.error);
        assert.equal(
          await alert.locator('pre').textContent(),
          error.split('\n').slice(1).join('\n').trim(),
        );
        await button('copy error details', '复制错误详情').click();
        assert.deepEqual(
          await page.evaluate(() => window.failureFixture.copied),
          [error],
        );
        await shot('refused');
        await more.click();
        assert.equal(await alert.locator('pre').count(), 0);

        // A plan's limit: the whole line with its address, nothing folded, and the kept turn to go on from
        await show('limit');
        const limit = await page.evaluate(
          () => window.failureFixture.failures.limit.text,
        );
        await whole(limit);
        assert.equal(await more.count(), 0, 'no arrow with nothing behind it');
        assert.equal(await connection.count(), 0);
        await alert
          .getByRole('link', {
            name: 'https://chatgpt.com/settings/usage',
            exact: true,
          })
          .click();
        assert.deepEqual(
          await page.evaluate(() => window.failureFixture.opened),
          ['https://chatgpt.com/settings/usage'],
        );
        await shot('limit');
        await resume.click();
        const asked = await page.evaluate(() =>
          window.failureFixture.runtime
            .getSnapshot()
            .requests.map(({ kind, payload }) => ({ kind, payload })),
        );
        assert.deepEqual(asked, [{ kind: 'resume-paused-turn', payload: {} }]);
        assert.equal(
          await composer.inputValue(),
          'preserve draft and never automatically resend',
          'going on sends nothing of the draft',
        );
        assert.equal(await focused(), true, 'the keyboard is not left nowhere');

        // The conversation went on: the line is a record and offers nothing
        for (const name of ['limit', 'quota', 'network', 'auth'])
          assert.deepEqual(await buttons(name, false), [0, 0], name);

        // Asked and not started yet: that line waits, and no other. Refused, it can be asked again
        for (const refusal of [undefined, 'saved connection changed']) {
          await show('limit');
          await page.evaluate(() => window.failureFixture.hold());
          await resume.click();
          assert.equal(await resume.isDisabled(), true);
          await show('network');
          assert.equal(await resume.isDisabled(), false);
          await show('limit');
          assert.equal(await resume.isDisabled(), true);
          await page.evaluate(
            (refusal) => window.releaseRequests(refusal),
            refusal,
          );
          await page.waitForFunction(
            () =>
              !document.querySelector('.runtime-failure-actions button')
                .disabled,
          );
        }

        // What to check is read without opening anything; the arrow holds the endpoint's own words
        await show('quota');
        await whole(
          word('✖ quota or credit balance exhausted', '✖ 模型额度或余额已用尽'),
        );
        assert.match(
          await alert.locator('.failure-row-body').innerText(),
          word(/^Top up your account balance/, /^请为账户充值/),
        );
        assert.equal(await resume.count(), 1);
        assert.equal(await connection.count(), 1);
        await more.click();
        assert.match(
          await alert.locator('pre').textContent(),
          /^429 \{"error"/,
        );
        assert.equal(
          await alert.locator('pre a').getAttribute('href'),
          'https://example.com/billing',
        );
        await shot('quota');

        await show('network');
        await whole(
          word('✖ could not connect to model endpoint', '✖ 无法连接到模型端点'),
        );
        assert.equal(await resume.count(), 1);
        assert.equal(await connection.count(), 1);

        // A rejected key is rejected again as it is: only the settings
        await show('auth');
        await whole(
          word(
            '✖ endpoint rejected the API key or permission',
            '✖ 模型端点拒绝了当前 API 密钥或权限',
          ),
        );
        assert.equal(await resume.count(), 0);
        await connection.click();
        await page
          .getByRole('dialog', {
            name: word('connection', '连接'),
            exact: true,
          })
          .waitFor();
        await page.keyboard.press('Escape');
        await page
          .getByRole('dialog', {
            name: word('connection', '连接'),
            exact: true,
          })
          .waitFor({ state: 'hidden' });
        const snapshot = await page.evaluate(() =>
          window.failureFixture.runtime.getSnapshot(),
        );
        assert.equal(snapshot.sessions[0].messages.length, 2);
        assert.equal(snapshot.sessions[0].state, 'idle');
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          true,
        );
        await shot('auth');
        assert.deepEqual(pageErrors, []);
        cases.push({ language, theme, width, native: false, passed: true });
        await page.close();
      }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        native: false,
        scope:
          'Full original CircleWorkbench renderer; controlled runtime failure notices and isolated clipboard-port spy; no model or OS clipboard',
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
