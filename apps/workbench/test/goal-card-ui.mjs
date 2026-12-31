import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbModes = sel(WB_PARTS.modes);

// The keys beside a goal in the window: Shift+Tab on its buttons, and Esc, which stops the work of
// the goal only where it closes nothing and belongs to no input method.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 900, height: 700 };
const OBJECTIVE =
  'Fix the response that is lost on reconnect: closing a session and connecting again must keep what is pending';
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const [theme, locale] of [
    ['light', 'en'],
    ['dark', 'zh-CN'],
  ]) {
    const w = (en, cn) => (locale === 'zh-CN' ? cn : en);
    const page = await browser.newPage({ viewport: WIDE });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(
      `${server.resolvedUrls.local[0]}test/goal-card-ui.html?theme=${theme}&locale=${locale}`,
    );
    const overview = page.locator('aside.overview');
    await overview.waitFor();
    const fixture = (method, ...args) =>
      page.evaluate(
        ([name, given]) => window.goalFixture[name](...given),
        [method, args],
      );
    const card = page.locator(
      'section.overview-card[aria-labelledby="overview-goal"]',
    );
    const composer = page.getByRole('textbox', {
      name: w('message', '消息'),
      exact: true,
    });
    const button = (place, en, cn) =>
      place.getByRole('button', { name: w(en, cn), exact: true });
    const toggleOverview = page
      .locator(`${wbModes} > [data-mode="overview"]`)
      .first();
    const focused = (locator) =>
      locator.evaluate((node) => node === document.activeElement);
    const until = async (check, what) => {
      const end = Date.now() + 8000;
      while (!(await check())) {
        if (Date.now() > end) throw Error(`timed out: ${what}`);
        await page.waitForTimeout(15);
      }
    };
    await fixture(
      'set',
      { objective: OBJECTIVE },
      { by: 'user', reason: 'you paused it' },
    );
    await card.waitFor();

    // Shift+Tab goes back to the button before. In the message box, and where no control has the
    // keyboard, it is the next approval mode
    const mode = () =>
      page.evaluate(() => {
        const { sessions, activeSessionId } =
          window.goalFixture.runtime.getSnapshot();
        return sessions.find((one) => one.id === activeSessionId).mode;
      });
    const changed = async (from, where) => {
      await until(async () => (await mode()) !== from, where);
      return mode();
    };
    await button(card, 'clear', '清除').focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button(card, 'edit', '修改')));
    const atFirst = await mode();
    await composer.press('Shift+Tab');
    const second = await changed(
      atFirst,
      'the mode changes in the message box',
    );
    await button(card, 'clear', '清除').focus();
    await page.keyboard.press('Shift+Tab');
    assert.ok(await focused(button(card, 'edit', '修改')));
    await page.evaluate(() => document.activeElement?.blur());
    assert.equal(await mode(), second, 'a button only moves the keyboard');
    await page.keyboard.press('Shift+Tab');
    await changed(second, 'the mode changes with nothing focused');

    // Esc stops the goal's work. An Esc that closes something does that alone, also while a turn
    // runs, and while the goal waits for a background job Esc pauses it.
    await fixture('set', { objective: OBJECTIVE });
    const jobs = page.locator(`${wbModes} > [data-mode="jobs"]`).first();
    const pressed = (on) =>
      jobs.getAttribute('aria-pressed').then((v) => v === String(on));
    const stopsBefore = await fixture('stops');
    const stopped = async (times, what) => {
      await page.waitForTimeout(60);
      assert.equal((await fixture('stops')) - stopsBefore, times, what);
    };
    const find = page.locator('.find-bar input');
    const openFind = async () => {
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('ControlOrMeta+f');
      await find.waitFor();
    };
    for (const state of ['idle', 'waiting']) {
      await fixture('state', state, state === 'idle' ? ['j1 sleep 60'] : null);
      await jobs.click();
      await until(() => pressed(true), 'the panel is open');
      await page
        .locator('.work-drawer')
        .evaluate((node) => node.closest('[tabindex="-1"]').focus());
      await page.keyboard.press('Escape');
      await until(() => pressed(false), 'Esc closes the panel');
      await stopped(0, state + ': closing a panel stops nothing');
      await openFind();
      await page.keyboard.press('Escape');
      await find.waitFor({ state: 'detached' });
      await stopped(0, state + ': closing find stops nothing');
      await composer.fill('/go');
      await page.getByRole('option').first().waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('option').first().waitFor({ state: 'detached' });
      await stopped(0, state + ': closing the list stops nothing');
      // An input method takes Esc to drop what it was composing, also with a panel open
      await jobs.click();
      await until(() => pressed(true), 'the panel is open');
      await composer.focus();
      await composer.evaluate((node) =>
        node.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            keyCode: 229,
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await stopped(0, state + ': an input method keeps its Esc');
      assert.ok(await pressed(true), 'and the panel stays open');
      await jobs.click();
      if (state === 'waiting') break;
      await composer.fill('a draft');
      await page.keyboard.press('Escape');
      assert.equal(await composer.inputValue(), '');
      await stopped(0, 'clearing a draft stops nothing');
      await page.evaluate(() => document.activeElement?.blur());
      await page.keyboard.press('Escape');
      await until(
        async () => (await fixture('goal'))?.status === 'paused',
        'Esc pauses the waiting goal',
      );
      await stopped(0, 'pausing a waiting goal sends no abort');
      await fixture('set', { objective: OBJECTIVE });
      await page.setViewportSize(NARROW);
      await toggleOverview.click();
      await card.waitFor();
      await page.keyboard.press('Escape');
      await card.waitFor({ state: 'detached' });
      await stopped(0, 'closing the overview stops nothing');
      await page.setViewportSize(WIDE);
      await card.waitFor();
    }
    // With nothing left to close it stops the turn, from the message box and from anywhere else
    await composer.fill('');
    await composer.press('Escape');
    await stopped(1, 'Esc in the message box stops the turn, once');
    await fixture('state', 'waiting');
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Escape');
    await stopped(2, 'and so does Esc in the conversation');
    // Between two turns, as during a review, the goal is at work without a turn: a draft goes first
    await fixture('state', 'idle');
    await composer.fill('a draft');
    await composer.press('Escape');
    assert.equal(await composer.inputValue(), '');
    await stopped(2, 'the draft is cleared');
    await composer.press('Escape');
    await stopped(3, 'then the review is stopped');
    await fixture('state', 'idle');

    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
console.log('keys beside a goal: ok');
