// The dialog that deletes a conversation, on the real workbench and LiveRuntime: it asks about the
// conversation it was opened for and no other one, also while its deletion runs and once it is gone.
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { btnClass } from 'circle-design/components/button';
import { sel } from './helpers/design.mjs';

const dangerBtn = sel(btnClass({ variant: 'danger' }));

const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const [language, remove, tasks] of [
    ['en', /^(stop work and )?delete/, 'Its tasks go too, except'],
    ['zh-CN', /删除/, '它的任务会一起删除'],
  ]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(
      `${server.resolvedUrls.local[0]}test/delete-session-ui.html?language=${language}`,
    );
    const does = (name, ...args) =>
      page.evaluate(
        ([name, args]) => window.deletionFixture[name](...args),
        [name, args],
      );
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'));
    const button = dialog.getByRole('button', { name: remove });
    const open = async (title) => {
      await page
        .getByRole('main')
        .getByRole('button', { name: new RegExp(`^(delete|删除).*${title}`) })
        .click();
      await dialog.waitFor();
      assert.match(await dialog.innerText(), new RegExp(title));
    };

    // One that cannot be deleted at first stays asked about, and can be tried again
    await open('without tasks');
    assert.doesNotMatch(await dialog.innerText(), new RegExp(tasks));
    await button.click();
    await does('begun', 'session3');
    await does('failed', 'session3', 'a server would not end');
    await does('answer', 0, 'a server would not end');
    await page.getByText('a server would not end').first().waitFor();
    assert.match(await dialog.innerText(), /without tasks/);
    assert.equal(await button.isEnabled(), true);
    await button.click();
    assert.deepEqual(await does('deletions'), ['session3', 'session3']);
    await does('begun', 'session3');
    await page.waitForFunction(
      (selector) =>
        document.querySelector(`[role$=dialog] ${selector}`)?.disabled,
      dangerBtn,
    );

    // It is gone before the runtime has answered: the dialog asks about no other one
    await does('gone', 'session3');
    await dialog.waitFor({ state: 'detached' });
    await does('answer', 1);
    await page.waitForTimeout(100);
    assert.equal(await dialog.count(), 0);
    assert.deepEqual(await does('deletions'), ['session3', 'session3']);

    await page.evaluate(() => {
      location.hash = '/page/sessions';
    });
    await open('has used tasks');
    assert.match(await dialog.innerText(), new RegExp(tasks));
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
