import { countClass } from 'circle-design/components/count';
import { menuClass } from 'circle-design/components/dropdown-menu';
import { sel } from './helpers/design.mjs';
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import {
  assertNoMenuExit,
  holdMenuExit,
} from '../../desktop/test/helpers/menu-exit.mjs';

// The terminal mode: shells, a command Circle runs and device consoles are tabs of one
// row, with a menu to make a terminal or reach a device, and what the tab in front can be
// told to do at the end of the row.
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-terminal-mode-')));
await mkdir(output, { recursive: true });
const open = async (browser, theme, locale, more = '') => {
  console.log(`terminal mode: open ${theme} ${locale}${more}`);
  const page = await browser.newPage({
    viewport: { width: 1680, height: 900 },
  });
  page.setDefaultTimeout(8000);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(
    `${server.resolvedUrls.local[0]}test/terminal-mode-ui.html?theme=${theme}&locale=${locale}${more}`,
  );
  await page
    .getByRole('button', {
      name: locale === 'zh-CN' ? '终端 面板' : 'terminal panel',
      exact: true,
    })
    .click();
  await page.locator('.term-tabs').waitFor();
  return { page, errors };
};
const names = (page) =>
  page
    .locator('.term-tab > [role="tab"]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
const calls = (page, kind) =>
  page.evaluate(
    (kind) =>
      window.terminalModeFixture.calls
        .filter((entry) => entry.call === kind)
        .map((entry) => entry.args),
    kind,
  );
let browser;
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  {
    const { page, errors } = await open(browser, 'light', 'en');
    await page.waitForFunction(
      () => document.querySelectorAll('.term-tab > [role="tab"]').length === 4,
    );
    // The row follows when each tab came to be, not what kind of tab it is: a
    // console opened after a shell stands after it, not in front of it.
    assert.deepEqual(await names(page), [
      'terminal 1',
      'terminal 2',
      'core-switch · SSH',
      'rack-pdu · Telnet',
    ]);
    // A command Circle runs has a terminal and no tab, in the foreground or in the
    // background: the background jobs button counts the ones in the background, the
    // mode lists them, and the terminal button carries no count.
    assert.equal((await names(page)).includes('ls -la'), false);
    assert.equal(
      (await names(page)).includes('npm run test -- reconnect'),
      false,
      'a background command is not shown twice',
    );
    assert.equal(
      await page
        .getByRole('button', {
          name: 'background jobs panel, 1 job running',
          exact: true,
        })
        .locator(sel(countClass()))
        .textContent(),
      '1',
    );
    assert.equal(
      await page
        .getByRole('button', { name: 'terminal panel', exact: true })
        .locator(sel(countClass()))
        .count(),
      0,
    );
    // A shell of yours: no ring, no dot, a close; its menu has the terminal's own actions.
    await page.getByRole('tab', { name: 'terminal 1' }).click();
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      '',
    );
    assert.equal(
      await page.getByRole('button', { name: 'stop', exact: true }).count(),
      0,
    );
    assert.equal(
      (await page.getByRole('button', { name: 'stop terminal' }).count()) > 0,
      true,
    );
    await page
      .getByRole('button', { name: 'terminal menu', exact: true })
      .click();
    for (const item of [
      'find in terminal',
      'copy complete output',
      'restart terminal',
      'interrupt command',
      'start service',
    ])
      await page.getByRole('menuitem', { name: item }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(
      await page
        .getByRole('button', { name: 'terminal panel', exact: true })
        .getAttribute('aria-pressed'),
      'true',
      'closing the terminal menu keeps its drawer open',
    );

    // + : a local terminal, a saved device, a new device.
    await page.getByRole('button', { name: 'new terminal or device' }).click();
    await page.getByRole('menuitem', { name: /new local terminal/ }).waitFor();
    await page.getByRole('menuitem', { name: /edge-router/ }).waitFor();
    await page.screenshot({ path: `${output}/plus-light-en.png` });
    const finishExit = await holdMenuExit(
      page,
      '.term-menu[data-state="open"]',
    );
    await page.getByRole('menuitem', { name: /new local terminal/ }).click();
    // The exiting modal menu still aria-hides the background; the tab itself is already drawn.
    const created = page.getByRole('tab', {
      name: 'terminal 3',
      includeHidden: true,
    });
    await created.waitFor();
    assert.equal(
      (await calls(page, 'terminal.create')).length,
      1,
      'one shell was made',
    );
    const target = await created.getAttribute('aria-controls');
    // The new terminal takes the keyboard by itself; nothing here gives it (#702).
    await page.waitForFunction(
      (target) => !!document.activeElement?.closest(`#${target}`),
      target,
    );
    await page.keyboard.type('MENU_EXIT_');
    const closed = await finishExit();
    assertNoMenuExit(closed, 'the + menu');
    assert.equal(
      closed.terminal,
      target,
      'menu exit keeps the new terminal focused',
    );
    await page.getByRole('tab', { name: 'terminal 3' }).waitFor();
    await page.keyboard.type('RETAIN');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      ({ id, expected }) =>
        window.terminalModeFixture.calls
          .filter((entry) => entry.call === 'terminal.write')
          .flatMap((entry) => entry.args)
          .filter((args) => args.id === id)
          .map((args) => args.data)
          .join('') === expected,
      { id: target.slice('terminal-'.length), expected: 'MENU_EXIT_RETAIN\r' },
    );

    // A menu can open a service form before its exit finishes. A late dialog
    // fallback must not select the first field after the person chose another.
    await page
      .getByRole('button', { name: 'terminal menu', exact: true })
      .click();
    const finishServiceExit = await holdMenuExit(
      page,
      '.term-menu[data-state="open"]',
    );
    await page
      .getByRole('menuitem', { name: 'start service', exact: true })
      .click();
    const serviceDialog = page.getByRole('dialog', {
      name: 'start service',
      exact: true,
    });
    const serviceName = serviceDialog.getByLabel('service name', {
      exact: true,
    });
    const executable = serviceDialog.getByLabel('service executable', {
      exact: true,
    });
    await serviceName.fill('retained service name');
    // With no interaction, an initial rename/name field still selects its value.
    await page.evaluate(async () => {
      const { focusDialogField } = await import('/src/model/dialog-focus.ts');
      focusDialogField(
        document.querySelector('[role="dialog"][data-state="open"]'),
      );
    });
    assert.deepEqual(
      await serviceName.evaluate((node) => [
        node.selectionStart,
        node.selectionEnd,
      ]),
      [0, 'retained service name'.length],
    );
    await executable.fill('/synthetic/bin/node');
    await executable.evaluate((node) =>
      node.setSelectionRange(node.value.length, node.value.length),
    );
    await page.evaluate(async () => {
      const { focusDialogField } = await import('/src/model/dialog-focus.ts');
      focusDialogField(
        document.querySelector('[role="dialog"][data-state="open"]'),
      );
    });
    assert.equal(
      await executable.evaluate((node) => node === document.activeElement),
      true,
      'late dialog focus keeps the chosen executable field',
    );
    assertNoMenuExit(await finishServiceExit(), 'the terminal menu');
    assert.equal(
      await executable.evaluate((node) => node === document.activeElement),
      true,
      'menu exit keeps input in the service form',
    );
    await page.keyboard.type(' --kept');
    assert.equal(await executable.inputValue(), '/synthetic/bin/node --kept');
    assert.equal(await serviceName.inputValue(), 'retained service name');
    await serviceDialog
      .getByRole('button', { name: 'cancel', exact: true })
      .click();
    await serviceDialog.waitFor({ state: 'detached' });

    // A new device, by address: nothing is saved, and a failure is said in the form.
    await page.getByRole('button', { name: 'new terminal or device' }).click();
    await page.getByRole('menuitem', { name: /connect new device/ }).click();
    const form = page.locator('.term-connect');
    await form.waitFor();
    // The form opens under the + that opened the menu, the button its anchor (moved
    // left as far as it must to stay in the window).
    const [plus, placed] = await page.evaluate(() =>
      [
        document.querySelector('button[aria-label="new terminal or device"]'),
        document
          .querySelector('.term-connect')
          ?.closest('[data-radix-popper-content-wrapper]'),
      ].map((node) => {
        const box = node.getBoundingClientRect();
        return {
          left: box.left,
          right: box.right,
          top: box.top,
          bottom: box.bottom,
        };
      }),
    );
    assert.ok(
      placed.left <= plus.left &&
        placed.right >= plus.right &&
        Math.abs(placed.top - (plus.bottom + 6)) < 1,
      `the device form opens at the + button: ${JSON.stringify({ plus, placed })}`,
    );
    await form.getByLabel('address').fill('unreachable.invalid');
    await form.getByRole('button', { name: 'connect', exact: true }).click();
    await form.getByText('could not reach unreachable.invalid').waitFor();
    await form.getByLabel('address').fill('10.0.0.7');
    await form.getByLabel('user name').fill('admin');
    await page.screenshot({ path: `${output}/connect-light-en.png` });
    await form.getByRole('button', { name: 'connect', exact: true }).click();
    await page.getByRole('tab', { name: '10.0.0.7 · SSH' }).waitFor();
    assert.deepEqual((await calls(page, 'terminalConnectTarget')).at(-1), [
      { transport: 'ssh', host: '10.0.0.7', user: 'admin' },
    ]);
    await form.waitFor({ state: 'detached' });
    assert.equal(await form.count(), 0, 'the form closes once connected');

    // A device console: take it, give it back, disconnect it.
    await page.getByRole('tab', { name: 'core-switch · SSH' }).click();
    await page.getByRole('button', { name: 'take over', exact: true }).click();
    await page
      .getByRole('button', { name: 'give back', exact: true })
      .waitFor();
    assert.deepEqual(await calls(page, 'terminalAttach'), [['t1']]);
    await page.getByRole('button', { name: 'give back', exact: true }).click();
    await page
      .getByRole('button', { name: 'take over', exact: true })
      .waitFor();
    assert.deepEqual(await calls(page, 'terminalDetach'), [['t1']]);
    await page.screenshot({ path: `${output}/device-light-en.png` });
    // Closing a console to another machine asks first: cutting that wire is not
    // something to do by accident, and cancelling changes nothing at all.
    const closeCore = page.getByRole('button', {
      name: 'disconnect core-switch',
      exact: true,
    });
    const confirm = page.getByRole('dialog', {
      name: 'disconnect core-switch?',
      exact: true,
    });
    await closeCore.click();
    await confirm.waitFor();
    await page.screenshot({
      path: `${output}/disconnect-light-en.png`,
    });
    await confirm.getByRole('button', { name: 'cancel' }).click();
    await confirm.waitFor({ state: 'detached' });
    assert.equal((await calls(page, 'terminalDisconnect')).length, 0);
    await closeCore.click();
    await confirm.waitFor();
    await confirm.getByRole('button', { name: 'disconnect' }).click();
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('.term-tab > [role="tab"]')].some(
          (node) => node.textContent.includes('core-switch'),
        ),
    );
    assert.deepEqual(await calls(page, 'terminalDisconnect'), [['t1']]);

    // A device whose key nobody has trusted: the panel asks, and the answer
    // opens the console it was for and puts it in front. A connect that
    // stopped at a key used to leave the tab already showing on screen.
    const ask = page.locator('.terminal-ask');
    const connectDevice = async (host) => {
      await page
        .getByRole('button', { name: 'new terminal or device' })
        .click();
      await page.getByRole('menuitem', { name: /connect new device/ }).click();
      const keyForm = page.locator('.term-connect');
      await keyForm.waitFor();
      await keyForm.getByLabel('address').fill(host);
      await keyForm.getByRole('button', { name: 'connect' }).click();
      await ask.waitFor();
    };
    await connectDevice('newkey.invalid');
    assert.match(await ask.innerText(), /newkey\.invalid:22/);
    await page.screenshot({ path: `${output}/host-key-light-en.png` });
    await ask.getByRole('button', { name: 'connect once' }).click();
    await ask.waitFor({ state: 'detached' });
    assert.deepEqual(await calls(page, 'terminalHostKey'), [['once']]);
    const openedConsole = page.getByRole('tab', {
      name: 'newkey.invalid · SSH',
    });
    await openedConsole.waitFor();
    assert.equal(
      await openedConsole.getAttribute('aria-selected'),
      'true',
      'the console the answer opened is the one in front',
    );
    await page.locator('#device-t4').waitFor();
    // An answer whose login stops again says why, and keeps its question: a
    // button that did nothing is the one fault nobody can see for themselves.
    await connectDevice('refused.invalid');
    await ask.getByRole('button', { name: 'connect once' }).click();
    await page
      .locator('.toast')
      .filter({ hasText: 'could not sign in to refused.invalid:22' })
      .waitFor();
    assert.equal(
      await ask.count(),
      1,
      'the question stays where it can be answered again',
    );

    // Circle in your shells. Its question about the shell is an orange dot on the tab, an
    // orange ring and a card in the conversation headed by the tab; its work is blue and
    // puts take over and stop at the end of the row; a shell you hold gives back.
    const card = page.locator('.inline-request[data-kind="approval"]');
    assert.equal(
      await card.locator('header strong').textContent(),
      'terminal 1',
    );
    assert.match(
      await card.locator('header span').first().textContent(),
      /runs a shell command/,
    );
    assert.equal(
      await card.locator('.approval-command').textContent(),
      'npm run test -- reconnect',
    );
    const shellOne = page.getByRole('tab', { name: 'terminal 1' });
    await shellOne.click();
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, { state: 'waiting' }),
    );
    await shellOne.locator('.term-dot[data-state="wait"]').waitFor();
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      'wait',
    );
    for (const name of ['take over', 'give back'])
      assert.equal(
        await page.getByRole('button', { name, exact: true }).count(),
        0,
        `no ${name} while Circle waits for your answer`,
      );
    await page.screenshot({ path: `${output}/tab-waiting-light-en.png` });
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, { state: 'operating' }),
    );
    await shellOne.locator('.term-dot[data-state="run"]').waitFor();
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      'run',
    );
    await page.screenshot({ path: `${output}/tab-operating-light-en.png` });
    await page
      .getByRole('button', { name: 'stop Circle in terminal 1' })
      .click();
    assert.deepEqual(await calls(page, 'terminalStop'), [['local:terminal-1']]);
    await page.waitForFunction(
      () => !document.querySelector('.term-tab.on .term-dot'),
    );
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      '',
    );
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, { state: 'operating' }),
    );
    await page.getByRole('button', { name: 'take over', exact: true }).click();
    await page
      .getByRole('button', { name: 'give back', exact: true })
      .waitFor();
    assert.deepEqual((await calls(page, 'terminalAttach')).at(-1), [
      'local:terminal-1',
    ]);
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      '',
    );
    await page.getByRole('button', { name: 'give back', exact: true }).click();
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('button')].some(
          (node) => node.textContent.trim() === 'give back',
        ),
    );
    assert.deepEqual((await calls(page, 'terminalDetach')).at(-1), [
      'local:terminal-1',
    ]);
    // A shell Circle handed to you says why.
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, {
        state: 'held',
        held: 'handoff',
        reason: 'the build asks for your password',
      }),
    );
    await page
      .getByText(
        'Circle hands you terminal 1: the build asks for your password',
      )
      .waitFor();
    await page
      .getByRole('button', { name: 'give back', exact: true })
      .waitFor();
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, {
        state: 'idle',
        held: undefined,
        reason: undefined,
      }),
    );

    // The conversation already shows Circle waiting in the shell, and the row has
    // not caught up: the dot, the ring and the row's buttons are there anyway.
    await page.getByRole('tab', { name: 'terminal 1' }).click();
    await page.evaluate(() => window.terminalModeFixture.working('running'));
    await shellOne.locator('.term-dot[data-state="run"]').waitFor();
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      'run',
    );
    await page
      .getByRole('button', { name: 'take over', exact: true })
      .waitFor();
    await page
      .getByRole('button', { name: 'stop Circle in terminal 1' })
      .waitFor();
    await page.evaluate(() => window.terminalModeFixture.working(''));
    await page.waitForFunction(
      () => !document.querySelector('.term-tab.on .term-dot'),
    );

    // Closing a shell stops it and takes its tab out of the row.
    await page.getByRole('tab', { name: 'terminal 2' }).click();
    await page.getByRole('button', { name: 'stop terminal 2' }).click();
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('.term-tab > [role="tab"]')].some(
          (node) => node.textContent.trim() === 'terminal 2',
        ),
    );
    assert.equal((await calls(page, 'terminal.close')).length, 1);

    // A bulk close from a tab's menu is the person's choice already: it closes
    // every console on the row without asking once per machine.
    await page
      .getByRole('tab', { name: 'rack-pdu · Telnet' })
      .click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'close all' }).click();
    assert.equal(
      await page
        .getByRole('dialog')
        .filter({ hasText: /closes this console/ })
        .count(),
      0,
      'a bulk close asks nothing',
    );
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll('.term-tab > [role="tab"]')].some(
          (node) => node.textContent.includes('rack-pdu'),
        ),
    );
    assert.equal(
      (await calls(page, 'terminalDisconnect')).length,
      4,
      'every console left on the row was closed with it',
    );
    assert.deepEqual(errors, []);
    await page.close();
  }
  {
    // A restarted shell stands where its tab was opened, also when the record of the
    // terminal it replaced has been removed.
    const { page, errors } = await open(browser, 'light', 'en', '&restarted=1');
    await page.waitForFunction(
      () => document.querySelectorAll('.term-tab > [role="tab"]').length === 4,
    );
    assert.deepEqual(await names(page), [
      'terminal 1',
      'terminal 2',
      'core-switch · SSH',
      'rack-pdu · Telnet',
    ]);
    assert.deepEqual(errors, []);
    await page.close();
  }
  for (const [theme, locale] of [
    ['dark', 'en'],
    ['light', 'zh-CN'],
  ]) {
    const { page, errors } = await open(browser, theme, locale);
    await page.waitForFunction(
      () => document.querySelectorAll('.term-tab > [role="tab"]').length === 4,
    );
    const zh = locale === 'zh-CN';
    assert.deepEqual(await names(page), [
      zh ? '终端 1' : 'terminal 1',
      zh ? '终端 2' : 'terminal 2',
      'core-switch · SSH',
      'rack-pdu · Telnet',
    ]);
    await page.getByRole('tab', { name: /rack-pdu/ }).click();
    await page
      .getByRole('button', { name: zh ? '接管' : 'take over', exact: true })
      .waitFor();
    await page.screenshot({ path: `${output}/device-${theme}-${locale}.png` });
    // The card for Circle's first command in a shell is headed by the shell's tab, and
    // while Circle works in it the row offers to take it over or stop Circle.
    assert.equal(
      await page
        .locator('.inline-request[data-kind="approval"] header strong')
        .textContent(),
      zh ? '终端 1' : 'terminal 1',
    );
    // Switching back from a device console via the overflow menu expands and focuses the shell.
    const allTerminals = page.getByRole('button', {
      name: zh ? '所有终端' : 'all terminals',
      exact: true,
    });
    await allTerminals.waitFor();
    await allTerminals.click();
    await page
      .locator(`${sel(menuClass())}.term-tabs-menu [role="menuitem"]`)
      .filter({ hasText: zh ? /^终端 1$/ : /^terminal 1$/ })
      .click();
    await page
      .locator(
        '[data-testid="terminal-screen"]:not([hidden]) .xterm-helper-textarea',
      )
      .waitFor();
    assert.equal(
      await page
        .locator(
          '[data-testid="terminal-screen"]:not([hidden]) .xterm-helper-textarea',
        )
        .evaluate((node) => document.activeElement === node),
      true,
      'switching from a device console back to a local shell focuses xterm',
    );
    await page.evaluate(() =>
      window.terminalModeFixture.circle(1, { state: 'operating' }),
    );
    await page
      .getByRole('button', { name: zh ? '接管' : 'take over', exact: true })
      .waitFor();
    await page
      .getByRole('button', {
        name: zh
          ? '停止 Circle 在 终端 1 里的操作'
          : 'stop Circle in terminal 1',
      })
      .waitFor();
    assert.equal(
      await page.locator('.term-frame').getAttribute('data-frame'),
      'run',
    );
    await page.screenshot({
      path: `${output}/tab-operating-${theme}-${locale}.png`,
    });
    // Creating a new local shell while a device console is in front clears deviceChosen
    // and brings the new shell to the front.
    await allTerminals.click();
    await page
      .locator(`${sel(menuClass())}.term-tabs-menu [role="menuitem"]`)
      .filter({ hasText: /rack-pdu/ })
      .click();
    await page
      .getByRole('button', {
        name: zh ? '新建终端或连接设备' : 'new terminal or device',
        exact: true,
      })
      .click();
    await page
      .getByRole('menuitem', {
        name: zh ? /新建本地终端/ : /new local terminal/,
      })
      .click();
    const thirdTab = page.getByRole('tab', {
      name: zh ? '终端 3' : 'terminal 3',
      exact: true,
    });
    await thirdTab.waitFor();
    assert.equal(await thirdTab.getAttribute('aria-selected'), 'true');
    assert.deepEqual(errors, []);
    await page.close();
  }

  // A new local terminal takes the keyboard by itself (#702): its menu has gone at once,
  // and nothing else has the focus. Keys typed before its reply wait for it and reach
  // its shell first, whichever of the creation event and the reply comes first, in a
  // conversation with or without a shell in front, with the screen reader on (as on
  // Linux) or off. The check never focuses the terminal itself.
  const cases = [];
  for (const empty of [true, false])
    for (const order of ['event', 'reply'])
      for (const release of ['after', 'before'])
        for (const sr of ['on', 'off'])
          if (empty || (order === 'event' && release === 'after'))
            cases.push({ empty, order, release, sr });
  for (const { empty, order, release, sr } of cases) {
    const label = `new terminal keys ${JSON.stringify({ empty, order, release, sr })}`;
    console.log(`terminal mode: ${label}`);
    const page = await browser.newPage({
      viewport: { width: 1680, height: 900 },
    });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(
      `${server.resolvedUrls.local[0]}test/terminal-mode-ui.html?theme=light&locale=en&order=${order}&sr=${sr}${empty ? '&empty=1' : ''}`,
    );
    await page
      .getByRole('button', { name: 'terminal panel', exact: true })
      .click();
    await page.locator('.term-tabs').waitFor();
    if (!empty) {
      await page.getByRole('tab', { name: 'terminal 1' }).click();
      await page.locator('#terminal-terminal-1 .xterm').waitFor();
    }
    await page.getByRole('button', { name: 'new terminal or device' }).click();
    await page.evaluate(() => window.terminalModeFixture.holdCreate());
    await page.getByRole('menuitem', { name: /new local terminal/ }).click();
    await page.waitForFunction(
      () => window.terminalModeFixture.created.length === 1,
    );
    const id = await page.evaluate(() => window.terminalModeFixture.created[0]);
    const written = () =>
      page.evaluate(
        (id) =>
          window.terminalModeFixture.calls
            .filter((entry) => entry.call === 'terminal.write')
            .flatMap((entry) => entry.args)
            .filter((args) => args.id === id)
            .map((args) => args.data)
            .join(''),
        id,
      );
    if (release === 'before')
      await page.evaluate(() => window.terminalModeFixture.releaseCreate());
    await page.keyboard.type('echo A');
    if (release === 'after')
      await page.evaluate(() => window.terminalModeFixture.releaseCreate());
    await page
      .waitForFunction(
        (id) => !!document.activeElement?.closest(`#terminal-${id}`),
        id,
      )
      .catch(async () => {
        const active = await page.evaluate(() => ({
          tag: document.activeElement?.tagName,
          label: document.activeElement?.getAttribute('aria-label'),
          menu: document.querySelectorAll('[role="menu"]').length,
        }));
        throw Error(
          `${label}: the new terminal never took the keyboard: ${JSON.stringify(active)}; written ${JSON.stringify(await written())}`,
        );
      });
    await page.keyboard.press('Enter');
    await page.keyboard.type('native-input');
    await page.keyboard.press('Enter');
    const expected = 'echo A\rnative-input\r';
    await page
      .waitForFunction(
        ({ id, expected }) =>
          window.terminalModeFixture.calls
            .filter((entry) => entry.call === 'terminal.write')
            .flatMap((entry) => entry.args)
            .filter((args) => args.id === id)
            .map((args) => args.data)
            .join('').length >= expected.length,
        { id, expected },
      )
      .catch(() => {});
    assert.equal(
      await written(),
      expected,
      `${label}: what the shell received`,
    );
    assert.equal(
      (await calls(page, 'terminal.create')).length,
      1,
      `${label}: one shell was made`,
    );
    assert.equal(
      await page.locator('[role="menu"]').count(),
      0,
      `${label}: no menu opened again`,
    );
    assert.equal(
      await page.evaluate(
        (id) => !!document.activeElement?.closest(`#terminal-${id}`),
        id,
      ),
      true,
      `${label}: the keyboard is in the new terminal`,
    );
    assert.equal(
      (await page.locator(`#terminal-${id} .xterm-accessibility`).count()) > 0,
      sr === 'on',
      `${label}: screen reader mode`,
    );
    assert.deepEqual(errors, [], label);
    await page.close();
  }

  // What is typed while a terminal is being made goes only to that terminal, in the
  // order typed, or is dropped with a record and a notice: never written later (#702).
  // Every case runs, and the check lists each that failed.
  const failures = [];
  const NOT_SENT = 'what you typed for the new terminal was not sent';
  const holdCase = async (name, query, act) => {
    console.log(`terminal mode: ${name}`);
    const page = await browser.newPage({
      viewport: { width: 1680, height: 900 },
    });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    try {
      await page.goto(
        `${server.resolvedUrls.local[0]}test/terminal-mode-ui.html?theme=light&locale=en&sr=off&${query}`,
      );
      await page.evaluate(() => {
        window.__inputRecords = [];
        window.__circleNativeTerminalInput = (record) =>
          window.__inputRecords.push(record);
      });
      await page
        .getByRole('button', { name: 'terminal panel', exact: true })
        .click();
      await page.locator('.term-tabs').waitFor();
      const fixture = {
        page,
        written: (id) =>
          page.evaluate(
            (id) =>
              window.terminalModeFixture.calls
                .filter((entry) => entry.call === 'terminal.write')
                .flatMap((entry) => entry.args)
                .filter((args) => args.id === id)
                .map((args) => args.data)
                .join(''),
            id,
          ),
        // Waits until the writes to a terminal are as long as expected, then says them.
        writtenAtLeast: async (id, length) => {
          await page
            .waitForFunction(
              ({ id, length }) =>
                window.terminalModeFixture.calls
                  .filter((entry) => entry.call === 'terminal.write')
                  .flatMap((entry) => entry.args)
                  .filter((args) => args.id === id)
                  .map((args) => args.data)
                  .join('').length >= length,
              { id, length },
            )
            .catch(() => {});
          return fixture.written(id);
        },
        dropped: () =>
          page.evaluate(() =>
            window.__inputRecords
              .filter((record) => record.phase === 'dropped')
              .map(({ bytes, reason }) => ({ bytes, reason })),
          ),
        notice: () =>
          page
            .locator('.native-terminal-input-notice')
            .allTextContents()
            .then((texts) => texts.join(' | ')),
        focusIn: (id) =>
          page.waitForFunction(
            (id) => !!document.activeElement?.closest(`#terminal-${id}`),
            id,
          ),
        // A new local terminal from the + menu, its reply held: its id.
        makeHeld: async () => {
          await page
            .getByRole('button', { name: 'new terminal or device' })
            .click();
          const before = await page.evaluate(
            () => window.terminalModeFixture.created.length,
          );
          await page.evaluate(() => window.terminalModeFixture.holdCreate());
          await page
            .getByRole('menuitem', { name: /new local terminal/ })
            .click();
          await page.waitForFunction(
            (before) => window.terminalModeFixture.created.length > before,
            before,
          );
          return page.evaluate(() => window.terminalModeFixture.created.at(-1));
        },
        release: (index) =>
          page.evaluate(
            (index) => window.terminalModeFixture.releaseCreate(index),
            index,
          ),
      };
      await act(fixture);
      assert.deepEqual(errors, []);
    } catch (error) {
      failures.push(
        `${name}: ${String(error?.message ?? error).split('\n')[0]}`,
      );
    } finally {
      await page.close();
    }
  };

  // Keys queued behind a write when the shell exits are dropped, and the screen says so:
  // the exited state is no reason to stay quiet about input that was typed.
  await holdCase('exited shell notice', 'order=event', async (f) => {
    const { page } = f;
    await page.getByRole('tab', { name: 'terminal 1' }).click();
    await f.focusIn('terminal-1');
    await page.evaluate(() => window.terminalModeFixture.holdWrite());
    await page.keyboard.type('a');
    await page.waitForFunction(() =>
      window.terminalModeFixture.calls.some(
        (entry) => entry.call === 'terminal.write',
      ),
    );
    await page.keyboard.type('b');
    await page.evaluate(() =>
      window.circleDesktop.runtimeCommand({
        id: 'exit-1',
        name: 'workspace-service',
        sessionId: 'A',
        payload: {
          service: 'terminal',
          method: 'close',
          params: { id: 'terminal-1' },
        },
      }),
    );
    await page.locator('.native-terminal-dead').waitFor();
    await page.evaluate(() => window.terminalModeFixture.releaseWrite());
    const notice = page.locator('.native-terminal-error').filter({
      hasText: 'the terminal has exited; what you typed was not sent',
    });
    await notice.waitFor();
    // The write on its way fails there; the key behind it is not tried.
    assert.equal(await f.written('terminal-1'), 'a');
    assert.deepEqual(await f.dropped(), [
      { bytes: 1, reason: 'terminal is not running' },
      { bytes: 1, reason: 'terminal is not running' },
    ]);
  });

  // The new terminal's own tab, picked before its reply: the keys typed before the pick
  // go there first, then those typed after it.
  await holdCase(
    'pick the new tab before its reply',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page
        .locator(`[role="tab"][aria-controls="terminal-${id}"]`)
        .click();
      await f.focusIn(id);
      await page.keyboard.type('cd');
      await f.release();
      assert.equal(await f.writtenAtLeast(id, 4), 'abcd');
      assert.deepEqual(await f.dropped(), []);
    },
  );

  // Its screen, clicked before the reply: what was held goes before what is typed there.
  await holdCase(
    'click the new screen before its reply',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page.locator(`#terminal-${id}`).click();
      await f.focusIn(id);
      // A click keeps the keyboard from a render that hands it to the message box.
      const message = page.getByRole('textbox', {
        name: 'message',
        exact: true,
      });
      await message.evaluate((node) => node.focus());
      await page.keyboard.type('cd');
      await f.release();
      assert.equal(await f.writtenAtLeast(id, 4), 'abcd');
      assert.equal(await message.inputValue(), '');
    },
  );

  // Keys the hold cannot keep as typed end it: Control+V, which pastes nothing on a Mac,
  // and the first key of an input method, whose text arrives on its own.
  for (const [name, act] of [
    [
      'Control+V on a Mac during the hold',
      async (page) => {
        await page.evaluate(() => {
          document.documentElement.dataset.desktop = 'darwin';
        });
        await page.keyboard.press('Control+v');
        return 'another key';
      },
    ],
    [
      'an input method during the hold',
      async (page) => {
        await page.evaluate(() =>
          document.body.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'n',
              keyCode: 229,
              bubbles: true,
              cancelable: true,
            }),
          ),
        );
        return 'another input';
      },
    ],
  ])
    await holdCase(name, 'empty=1&order=event', async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      const reason = await act(page);
      await page.keyboard.press('Enter');
      await f.release();
      await f.focusIn(id);
      assert.deepEqual(await f.dropped(), [{ bytes: 2, reason }]);
      assert.equal(await f.notice(), NOT_SENT);
      assert.equal(await f.written(id), '');
    });

  // A write that does not finish keeps nothing behind it, and the screen says so.
  await holdCase('a write that does not finish', 'order=event', async (f) => {
    const { page } = f;
    await page.getByRole('tab', { name: 'terminal 1' }).click();
    await f.focusIn('terminal-1');
    await page.clock.install();
    await page.evaluate(() => window.terminalModeFixture.holdWrite());
    await page.keyboard.type('a');
    assert.equal(await f.writtenAtLeast('terminal-1', 1), 'a');
    await page.keyboard.type('bc');
    await page.clock.fastForward(5000);
    await page
      .getByText('the terminal stopped responding; what you typed was not sent')
      .waitFor();
    await page.evaluate(() => window.terminalModeFixture.releaseWrite());
    assert.deepEqual(await f.dropped(), [
      { bytes: 2, reason: 'the write before did not finish' },
    ]);
    assert.equal(await f.written('terminal-1'), 'a');
  });

  // Another tab picked before the reply: the keys held for the new terminal are dropped,
  // recorded and said; the keys typed after go to the tab picked.
  await holdCase(
    'pick another tab before the reply',
    'order=event',
    async (f) => {
      const { page } = f;
      await page.getByRole('tab', { name: 'terminal 1' }).click();
      await f.focusIn('terminal-1');
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page.getByRole('tab', { name: 'terminal 2' }).click();
      await f.focusIn('terminal-2');
      await page.keyboard.type('cd');
      await f.release();
      assert.equal(await f.writtenAtLeast('terminal-2', 2), 'cd');
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'another terminal' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // A paste during the hold waits in its place among the keys: `cd ` ⌘V Enter is one
  // command, not `cd`.
  await holdCase('paste during the hold', 'empty=1&order=event', async (f) => {
    const { page } = f;
    const id = await f.makeHeld();
    await page.keyboard.type('cd ');
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', '/synthetic/project');
      (document.activeElement ?? document.body).dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page.keyboard.press('Enter');
    await f.release();
    await f.focusIn(id);
    const expected = 'cd /synthetic/project\r';
    assert.equal(await f.writtenAtLeast(id, expected.length), expected);
  });

  // Option on a Mac and AltGr are not encoded during the hold: such a key ends it, and
  // what was held is dropped and said rather than sent as the wrong bytes.
  await holdCase(
    'Option and AltGr during the hold',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      const cdp = await page.context().newCDPSession(page);
      const key = async (modifiers, key, code, keyCode) => {
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          modifiers,
          key,
          code,
          text: key,
          windowsVirtualKeyCode: keyCode,
        });
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          modifiers,
          key,
          code,
          windowsVirtualKeyCode: keyCode,
        });
      };
      await page.keyboard.type('u');
      // ⌥L on a German Mac layout types @; Control+Alt+E is AltGr+E (€) on Windows.
      await key(1, '@', 'KeyL', 76);
      await key(3, '€', 'KeyE', 69);
      await page.keyboard.type('h');
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 1, reason: 'another key' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // The panel hidden before the keyboard lands: the hold ends, the keys are dropped and
  // said, and nothing is written when the panel is shown again.
  await holdCase(
    'panel hidden before the keyboard lands',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      // Another mode takes the drawer without the person's pointer, as Circle can.
      await page.evaluate(() =>
        document
          .querySelector('button[aria-label^="background jobs panel"]')
          .click(),
      );
      await page.locator('.native-terminal').waitFor({ state: 'hidden' });
      await f.release();
      await page.keyboard.type('later');
      await page.keyboard.press('Enter');
      await page
        .getByRole('button', { name: 'terminal panel', exact: true })
        .click();
      await page.locator('.native-terminal-input-notice').waitFor();
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'panel hidden' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // Escape always ends a hold; what it held is dropped and said.
  await holdCase('Escape ends the hold', 'empty=1&order=event', async (f) => {
    const { page } = f;
    const id = await f.makeHeld();
    await page.keyboard.type('ab');
    await page.keyboard.press('Escape');
    await page.keyboard.type('cd');
    await f.release();
    await f.focusIn(id);
    assert.equal(await f.written(id), '');
    assert.deepEqual(await f.dropped(), [{ bytes: 2, reason: 'escape' }]);
    assert.equal(await f.notice(), NOT_SENT);
  });

  // A new conversation (⌘N) takes the keyboard for its composer: the hold ends, and the
  // keys typed after it are the composer's, not the terminal's.
  await holdCase(
    'new session during the hold',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page.evaluate(async () => {
        const { armComposerFocus } =
          await import('/src/model/composer-focus.ts');
        armComposerFocus();
      });
      await page.keyboard.type('cd');
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'new session' },
      ]);
    },
  );

  // A service started from its form: the keyboard goes to it once the form has closed,
  // and moving within the form does not end the hold.
  await holdCase('service from its form', 'order=event', async (f) => {
    const { page } = f;
    await page
      .getByRole('button', { name: 'terminal menu', exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: 'start service', exact: true })
      .click();
    const dialog = page.getByRole('dialog', {
      name: 'start service',
      exact: true,
    });
    await dialog.waitFor();
    await page.evaluate(() => window.terminalModeFixture.holdCreate());
    await dialog.getByLabel('service executable', { exact: true }).click();
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => window.terminalModeFixture.created.length === 1,
    );
    const id = await page.evaluate(() => window.terminalModeFixture.created[0]);
    await dialog.getByLabel('service name', { exact: true }).focus();
    await f.release();
    await dialog.waitFor({ state: 'detached' });
    await f.focusIn(id);
    await page.keyboard.type('xy');
    assert.equal(await f.writtenAtLeast(id, 2), 'xy');
    assert.deepEqual(await f.dropped(), []);
  });

  // Enter in an exited shell's screen restarts it; keys typed there before the new
  // shell is on screen are the new shell's, first.
  await holdCase(
    'restart with Enter in the exited screen',
    // The reply before the creation event: the old screen is still there, and keeps
    // the keyboard, until the reply replaces its tab.
    'order=reply',
    async (f) => {
      const { page } = f;
      await page.getByRole('tab', { name: 'terminal 1' }).click();
      await f.focusIn('terminal-1');
      await page.evaluate(() =>
        window.circleDesktop.runtimeCommand({
          id: 'exit-1',
          name: 'workspace-service',
          sessionId: 'A',
          payload: {
            service: 'terminal',
            method: 'close',
            params: { id: 'terminal-1' },
          },
        }),
      );
      await page.locator('.native-terminal-dead').waitFor();
      await page.locator('#terminal-terminal-1').click();
      await f.focusIn('terminal-1');
      await page.evaluate(() => window.terminalModeFixture.holdCreate());
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () => window.terminalModeFixture.created.length === 1,
      );
      const id = await page.evaluate(
        () => window.terminalModeFixture.created[0],
      );
      await page.keyboard.type('ab');
      await f.release();
      await f.focusIn(id);
      await page.keyboard.type('cd');
      assert.equal(await f.writtenAtLeast(id, 4), 'abcd');
      assert.equal(await f.written('terminal-1'), '');
    },
  );

  // Text that reaches the old screen without a key (an input method, dictation) cannot be
  // kept: what was typed around it is dropped too, not sent without it.
  await holdCase(
    'text without a key during a restart',
    'order=reply',
    async (f) => {
      const { page } = f;
      await page.getByRole('tab', { name: 'terminal 1' }).click();
      await f.focusIn('terminal-1');
      await page.evaluate(() =>
        window.circleDesktop.runtimeCommand({
          id: 'exit-1',
          name: 'workspace-service',
          sessionId: 'A',
          payload: {
            service: 'terminal',
            method: 'close',
            params: { id: 'terminal-1' },
          },
        }),
      );
      await page.locator('.native-terminal-dead').waitFor();
      await page.locator('#terminal-terminal-1').click();
      await f.focusIn('terminal-1');
      await page.evaluate(() => window.terminalModeFixture.holdCreate());
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        () => window.terminalModeFixture.created.length === 1,
      );
      const id = await page.evaluate(
        () => window.terminalModeFixture.created[0],
      );
      await page.keyboard.type('echo ');
      await page.keyboard.insertText('你好');
      await page.keyboard.type(' ok');
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.written(id), '');
      assert.deepEqual((await f.dropped())[0], {
        bytes: 5,
        reason: 'another input',
      });
    },
  );

  // A late reply from a create in another conversation ends only its own hold: the
  // keys typed for the shell being made here still reach it.
  await holdCase(
    'a late reply from another conversation',
    'empty=1&order=reply',
    async (f) => {
      const { page } = f;
      const first = await f.makeHeld();
      await page.evaluate(() => {
        location.hash = '/session/B';
      });
      await page.waitForFunction(
        () =>
          window.terminalModeFixture.calls.filter(
            (entry) => entry.call === 'terminal.list',
          ).length >= 2,
      );
      await page
        .getByRole('button', { name: 'new terminal or device' })
        .waitFor();
      const second = await f.makeHeld();
      await page.keyboard.type('ab');
      await f.release(0);
      // The reply's continuation runs in the task that lets it go: one turn after it,
      // the panel has handled it.
      await page.evaluate(
        () => new Promise((resolve) => setTimeout(resolve, 0)),
      );
      await page.keyboard.type('cd');
      await f.release(1);
      await f.focusIn(second);
      assert.equal(await f.writtenAtLeast(second, 4), 'abcd');
      assert.equal(await f.written(first), '');
    },
  );

  // Editing keys are not encoded during the hold: an arrow or a Control chord ends it,
  // and nothing from the hold or typed after it reaches the shell.
  for (const [name, keys, held] of [
    [
      'an arrow during the hold',
      async (page) => {
        await page.keyboard.type('ac');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.type('b');
        await page.keyboard.press('Enter');
      },
      2,
    ],
    [
      'Control+U during the hold',
      async (page) => {
        await page.keyboard.type('rm -rf build');
        await page.keyboard.press('Control+u');
        await page.keyboard.type('ls');
        await page.keyboard.press('Enter');
      },
      12,
    ],
  ])
    await holdCase(name, 'empty=1&order=event', async (f) => {
      const id = await f.makeHeld();
      await keys(f.page);
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: held, reason: 'another key' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    });

  // A Circle shortcut during the hold ends it and still does its work: Alt+T changes
  // the thinking depth.
  await holdCase(
    'a Circle shortcut during the hold',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const depth = page.getByRole('button', { name: 'thinking depth' });
      const before = (await depth.textContent()).trim();
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page.keyboard.press('Alt+t');
      await page.waitForFunction(
        (before) =>
          [...document.querySelectorAll('button[aria-label="thinking depth"]')]
            .map((button) => button.textContent.trim())
            .some((text) => text !== before),
        before,
      );
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'another key' },
      ]);
    },
  );

  // A dialog that is mounted but hidden (a certificate choice in a hidden drawer) does
  // not keep the new terminal from the keyboard.
  await holdCase('a hidden dialog', 'empty=1&order=event', async (f) => {
    const { page } = f;
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.hidden = true;
      host.innerHTML =
        '<div role="dialog" aria-modal="true" data-state="open" aria-label="select a certificate"></div>';
      document.body.append(host);
    });
    const id = await f.makeHeld();
    await page.keyboard.type('ls');
    await page.keyboard.press('Enter');
    await f.release();
    await f.focusIn(id);
    assert.equal(await f.writtenAtLeast(id, 3), 'ls\r');
  });

  // An open dialog keeps the new terminal from the keyboard for a second at most; then
  // the hold ends and what it held is dropped and said, not written when it closes.
  await holdCase(
    'an open dialog that stays',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page.evaluate(() => {
        const dialog = document.createElement('div');
        dialog.id = 'staying-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.textContent = 'a dialog that stays';
        document.body.append(dialog);
      });
      await f.release();
      await page.waitForFunction(() =>
        window.__inputRecords.some(
          (record) =>
            record.phase === 'dropped' &&
            record.reason === 'a dialog kept the keyboard',
        ),
      );
      await page.evaluate(() =>
        document.getElementById('staying-dialog').remove(),
      );
      await page.keyboard.type('cd');
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'a dialog kept the keyboard' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // The arrows reach the new terminal's tab before its reply: they end the hold, the
  // keyboard stays on the tab row, and no arrow is written to the shell.
  await holdCase(
    'arrows onto the new tab before its reply',
    'order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      const tab = page.locator(`[role="tab"][aria-controls="terminal-${id}"]`);
      await tab.waitFor();
      await page.getByRole('tab', { name: 'terminal 2' }).focus();
      await page.keyboard.type('ab');
      for (let step = 0; step < 6; step++) {
        if (await tab.evaluate((node) => node === document.activeElement))
          break;
        // The row moves the focus in the frame after the key: the next arrow waits for
        // it, or it would be pressed on the tab before and pass the new one.
        const from = await page.evaluateHandle(() => document.activeElement);
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          (from) =>
            document.activeElement !== from &&
            document.activeElement?.getAttribute('role') === 'tab',
          from,
        );
      }
      assert.equal(
        await tab.evaluate((node) => node === document.activeElement),
        true,
        'the arrows reached the new tab',
      );
      await f.release();
      await page.keyboard.press('ArrowLeft');
      assert.equal(
        await page.evaluate(
          () => document.activeElement?.getAttribute('role') ?? '',
        ),
        'tab',
        'the keyboard stays on the tab row',
      );
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [
        { bytes: 2, reason: 'another key' },
      ]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // Keys on their way to a shell that is restarted: the write fails, the keys behind it
  // are not tried, and the loss is said in the panel, where it is seen.
  await holdCase('keys lost to a restart', 'order=event', async (f) => {
    const { page } = f;
    await page.getByRole('tab', { name: 'terminal 1' }).click();
    await f.focusIn('terminal-1');
    await page.evaluate(() => window.terminalModeFixture.holdWrite());
    await page.keyboard.type('a');
    await page.waitForFunction(() =>
      window.terminalModeFixture.calls.some(
        (entry) => entry.call === 'terminal.write',
      ),
    );
    await page.keyboard.type('bc');
    await page
      .getByRole('button', { name: 'terminal menu', exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: 'restart terminal', exact: true })
      .click();
    await page.locator('#terminal-terminal-1').waitFor({ state: 'hidden' });
    await page.evaluate(() => window.terminalModeFixture.releaseWrite());
    await page
      .locator('.native-terminal-input-notice')
      .filter({
        hasText: 'the terminal has exited; what you typed was not sent',
      })
      .waitFor();
    assert.equal(await f.written('terminal-1'), 'a');
    assert.deepEqual(await f.dropped(), [
      { bytes: 1, reason: 'terminal is not running' },
      { bytes: 2, reason: 'terminal is not running' },
    ]);
  });

  // The new terminal's own tab closed before its reply: the hold ends with it, and what
  // it held is dropped and said.
  await holdCase(
    'close the new tab before its reply',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      await page.keyboard.type('ab');
      await page
        .locator(`[role="tab"][aria-controls="terminal-${id}"]`)
        .locator('xpath=ancestor::*[contains(@class,"term-tab")][1]')
        .locator('.term-tab-x')
        .click();
      await f.release();
      const taken = await page.evaluate(() => {
        const key = new KeyboardEvent('keydown', {
          key: 'q',
          bubbles: true,
          cancelable: true,
        });
        document.body.dispatchEvent(key);
        return key.defaultPrevented;
      });
      assert.equal(taken, false, 'nothing holds the keyboard after the close');
      assert.equal(await f.written(id), '');
      assert.deepEqual(await f.dropped(), [{ bytes: 2, reason: 'tab closed' }]);
      assert.equal(await f.notice(), NOT_SENT);
    },
  );

  // A paste with no text (an image, files) during the hold is not the shell's: it is
  // not cancelled, and the hold goes on.
  await holdCase(
    'a paste with no text during the hold',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      const id = await f.makeHeld();
      const cancelled = await page.evaluate(() => {
        const data = new DataTransfer();
        data.items.add(new File(['png'], 'picture.png', { type: 'image/png' }));
        const paste = new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        });
        (document.activeElement ?? document.body).dispatchEvent(paste);
        return paste.defaultPrevented;
      });
      assert.equal(cancelled, false);
      await page.keyboard.type('ls');
      await f.release();
      await f.focusIn(id);
      assert.equal(await f.writtenAtLeast(id, 2), 'ls');
    },
  );

  // Once the new terminal has the keyboard, the message box is the person's again at
  // once: text put there is kept, and the focus stays (desktop popout check, #708).
  await holdCase(
    'the message box right after the terminal lands',
    'empty=1&order=event',
    async (f) => {
      const { page } = f;
      await page
        .getByRole('button', { name: 'new terminal or device' })
        .click();
      await page.getByRole('menuitem', { name: /new local terminal/ }).click();
      await page.waitForFunction(
        () => window.terminalModeFixture.created.length === 1,
      );
      const id = await page.evaluate(
        () => window.terminalModeFixture.created[0],
      );
      await f.focusIn(id);
      const message = page.getByRole('textbox', {
        name: 'message',
        exact: true,
      });
      await message.fill('stays in the composer');
      assert.equal(await message.inputValue(), 'stays in the composer');
      assert.equal(
        await message.evaluate((node) => node === document.activeElement),
        true,
      );
      assert.equal(await f.written(id), '');
    },
  );

  assert.deepEqual(failures, [], failures.join('\n'));
} finally {
  await browser?.close();
  await server.close();
}
console.log('terminal mode: ok');
