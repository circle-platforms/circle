import { countClass } from 'circle-design/components/count';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { menuClass } from 'circle-design/components/dropdown-menu';
import { sel } from './helpers/design.mjs';
import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import {
  TERMINAL_MODE,
  chooseTerminalMenu,
  openTerminalMode,
  terminalMenuItemEnabled,
} from './helpers/terminal-mode.mjs';
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
const output =
  process.env.CIRCLE_TERMINAL_TABS_EVIDENCE ??
  process.env.CIRCLE_COMPONENT_UI_EVIDENCE ??
  (await mkdtemp(join(tmpdir(), 'circle-terminal-tabs-')));
await mkdir(output, { recursive: true });
let browser, currentPage;
const cases = [];
const serviceCases = [];
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const theme of ['dark', 'light'])
    for (const locale of ['en', 'zh-CN'])
      for (const viewport of [
        { width: 760, height: 720 },
        { width: 500, height: 520 },
        // The narrowest window the shell is checked at: an argument's row is 214 px
        { width: 290, height: 720 },
      ]) {
        const page = await browser.newPage({ viewport });
        currentPage = page;
        page.setDefaultTimeout(5000);
        const errors = [];
        page.on('pageerror', (error) => errors.push(String(error)));
        await page.goto(
          `${server.resolvedUrls.local[0]}test/native-terminal-tabs-ui.html?theme=${theme}`,
        );
        await openTerminalMode(page);
        await page.evaluate(async (locale) => {
          const { setLanguage } = await import('/src/i18n/index.ts');
          setLanguage(locale);
          const actual = window.circleDesktop.runtimeCommand;
          window.serviceFormCalls = [];
          window.circleDesktop.runtimeCommand = async (command) => {
            window.serviceFormCalls.push(command);
            return actual(command);
          };
        }, locale);
        const text =
          locale === 'zh-CN'
            ? {
                menu: '终端菜单',
                start: '启动服务',
                cancel: '取消',
                add: '添加启动参数',
                argument: /^第 \d+ 个启动参数$/,
                port: '就绪端口',
                log: '就绪日志文字',
              }
            : {
                menu: 'terminal menu',
                start: 'start service',
                cancel: 'cancel',
                add: 'add service argument',
                argument: /^service argument \d+$/,
                port: 'ready port',
                log: 'ready log text',
              };
        // Start service is an item of the ⋮ menu; its dialog is the one it always was.
        await chooseTerminalMenu(page, text.start, { name: text.menu });
        const dialog = page.getByRole('dialog');
        const footerGeometry = () =>
          dialog.evaluate(
            (element, { bodySel, footSel }) => {
              const box = element.getBoundingClientRect();
              const fields = element.querySelector(bodySel);
              return {
                viewport: { width: innerWidth, height: innerHeight },
                dialog: box.toJSON(),
                fields: {
                  height: fields.clientHeight,
                  scrollHeight: fields.scrollHeight,
                },
                buttons: [...element.querySelectorAll(`${footSel} button`)].map(
                  (button) => ({
                    text: button.textContent,
                    rect: button.getBoundingClientRect().toJSON(),
                  }),
                ),
              };
            },
            {
              bodySel: sel(DIALOG_PARTS.body),
              footSel: sel(DIALOG_PARTS.foot),
            },
          );
        const verifyFooter = (geometry) => {
          assert.equal(geometry.buttons.length, 2);
          for (const button of geometry.buttons) {
            assert.ok(button.rect.top >= geometry.dialog.top);
            assert.ok(button.rect.bottom <= geometry.dialog.bottom);
            assert.ok(button.rect.bottom <= geometry.viewport.height);
            assert.ok(
              button.rect.left >= 0 &&
                button.rect.right <= geometry.viewport.width,
            );
          }
        };
        const initial = await footerGeometry();
        verifyFooter(initial);
        // A short window is too low for the form even before arguments are added: its
        // fields scroll inside the dialog. A taller one may fit it whole.
        if (viewport.height <= 520)
          assert.ok(
            initial.fields.scrollHeight > initial.fields.height,
            'short service form scrolls inside the original dialog',
          );
        await page.screenshot({
          path: `${output}/${locale}-${theme}-${viewport.width}x${viewport.height}-service.png`,
        });
        for (let index = 0; index < 8; index++)
          await dialog
            .getByRole('button', { name: text.add, exact: true })
            .click();
        await dialog
          .getByRole('textbox', { name: text.argument })
          .last()
          .fill('tail argument 中文');
        await dialog.getByLabel(text.port, { exact: true }).fill('43127');
        await dialog
          .getByLabel(text.log, { exact: true })
          .fill('SERVICE_READY');
        const expanded = await footerGeometry();
        verifyFooter(expanded);
        assert.ok(expanded.fields.scrollHeight > expanded.fields.height);
        // An argument's remove button stands at the end of its own field's line, however
        // narrow the window: under the field it would read as the next argument's.
        const argumentRows = await dialog
          .getByRole('textbox', { name: text.argument })
          .evaluateAll((inputs) =>
            inputs.map((input) => {
              const field = input.getBoundingClientRect();
              const remove = input.parentElement
                .querySelector('button')
                .getBoundingClientRect();
              return {
                field: {
                  top: field.top,
                  right: field.right,
                  bottom: field.bottom,
                },
                remove: {
                  top: remove.top,
                  left: remove.left,
                  bottom: remove.bottom,
                },
              };
            }),
          );
        assert.equal(argumentRows.length, 10);
        for (const { field, remove } of argumentRows)
          assert.ok(
            remove.left >= field.right &&
              remove.top >= field.top &&
              remove.bottom <= field.bottom,
            `an argument's remove button stands beside its field at ${viewport.width} px: ${JSON.stringify({ field, remove })}`,
          );
        await page.screenshot({
          path: `${output}/${locale}-${theme}-${viewport.width}x${viewport.height}-service-scrolled.png`,
        });
        await dialog
          .getByRole('button', { name: text.start, exact: true })
          .click();
        await dialog.waitFor({ state: 'hidden' });
        const creates = await page.evaluate(() =>
          window.serviceFormCalls.filter(
            (command) => command.payload?.method === 'create',
          ),
        );
        assert.equal(creates.length, 1);
        assert.equal(creates[0].payload.params.command.file, 'npm');
        assert.deepEqual(creates[0].payload.params.command.args, [
          'run',
          'dev',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          'tail argument 中文',
        ]);
        assert.deepEqual(creates[0].payload.params.readiness, {
          port: 43127,
          pattern: 'SERVICE_READY',
        });
        assert.deepEqual(errors, []);
        serviceCases.push({
          theme,
          locale,
          viewport,
          initial,
          expanded,
          submitted: creates[0].payload.params,
        });
        await page.close();
      }
  for (const theme of ['dark', 'light']) {
    for (const connectionError of [
      'native workspace services are not connected',
      "Error invoking remote method 'circle:runtime-command': Error: runtime not enabled",
    ]) {
      const page = await browser.newPage({
        viewport: { width: 500, height: 720 },
      });
      currentPage = page;
      await page.addInitScript((connectionError) => {
        let host;
        Object.defineProperty(window, 'circleDesktop', {
          configurable: true,
          get: () => host,
          set: (value) => {
            host = value;
            host.runtimeCommand = async () => ({
              ok: false,
              error: connectionError,
            });
          },
        });
      }, connectionError);
      await page.goto(
        `${server.resolvedUrls.local[0]}test/native-terminal-tabs-ui.html?theme=${theme}`,
      );
      await openTerminalMode(page);
      await page.evaluate(async () =>
        (await import('/src/i18n/index.ts')).setLanguage('zh-CN'),
      );
      const alert = page.locator('.native-terminal-error[role="alert"]');
      await alert
        .locator(':scope > span')
        .getByText('未连接', { exact: true })
        .waitFor();
      assert.equal(await alert.locator('details').getAttribute('open'), null);
      await alert.getByText('错误详情', { exact: true }).click();
      assert.equal(await alert.locator('pre').textContent(), connectionError);
      await page.screenshot({
        path: `${output}/zh-CN-${theme}-${connectionError.startsWith('Error') ? 'native' : 'disconnected'}-details.png`,
      });
      serviceCases.push({
        theme,
        locale: 'zh-CN',
        disconnectedSummary: '未连接',
        rawErrorRetained: true,
      });
      await page.close();
    }
  }
  await writeFile(
    `${output}/service-receipt.json`,
    JSON.stringify(
      {
        scope: 'existing terminal component fixture, headless browser only',
        cases: serviceCases,
      },
      null,
      2,
    ),
  );
  for (const theme of ['dark', 'light'])
    for (const width of [375, 760, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      currentPage = page;
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.goto(
        `${server.resolvedUrls.local[0]}test/native-terminal-tabs-ui.html?theme=${theme}`,
      );
      const toggle = page.getByRole('button', {
        name: 'terminal panel',
        exact: true,
      });
      await openTerminalMode(page);
      // What the row asks of the terminal service, in order.
      await page.evaluate(() => {
        const actual = window.circleDesktop.runtimeCommand;
        window.terminalCalls = [];
        window.circleDesktop.runtimeCommand = async (command) => {
          window.terminalCalls.push(command);
          return actual(command);
        };
      });
      const sent = (method) =>
        page.evaluate(
          (method) =>
            window.terminalCalls
              .filter(
                (command) =>
                  command.payload?.service === 'terminal' &&
                  command.payload.method === method,
              )
              .map((command) => command.payload.params),
          method,
        );
      const strip = page.locator('.term-tabs');
      await strip
        .getByRole('tab', { name: 'terminal 9', exact: true })
        .waitFor();
      const names = () =>
        strip
          .locator('.term-tab > [role="tab"]')
          .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
      const geometry = () =>
        strip.evaluate((el) => {
          const selected = el.querySelector('[aria-selected="true"]');
          // A tab is its name and its ×: the row keeps both in view.
          const box = el.getBoundingClientRect(),
            tab = selected.closest('.term-tab').getBoundingClientRect();
          return {
            label: selected.textContent.trim(),
            selected: selected.getAttribute('aria-controls'),
            title: selected.getAttribute('title'),
            left: tab.left,
            right: tab.right,
            viewportLeft: box.left + el.clientLeft,
            viewportRight: box.left + el.clientLeft + el.clientWidth,
            scrollLeft: el.scrollLeft,
            pageX: window.scrollX,
            pageY: window.scrollY,
          };
        });
      const visible = async () => {
        await page.waitForFunction(() => {
          const el = document.querySelector('.term-tabs'),
            main = el?.querySelector('[aria-selected="true"]'),
            tab = main?.closest('.term-tab');
          if (!el || !tab || !el.clientWidth) return false;
          const e = el.getBoundingClientRect(),
            t = tab.getBoundingClientRect();
          const left = e.left + el.clientLeft,
            right = left + el.clientWidth;
          if (t.width <= el.clientWidth)
            return t.left >= left - 1 && t.right <= right + 1;
          // A narrow drawer can be narrower than a whole tab. Require every actual
          // character of its name, not off-screen padding, to fit in that case.
          const range = document.createRange();
          range.selectNodeContents(main.querySelector('.term-tab-label'));
          const label = range.getBoundingClientRect();
          return (
            label.width > 0 &&
            label.left >= left - 1 &&
            label.right <= right + 1
          );
        });
        return geometry();
      };
      const initial = await visible();
      assert.equal(initial.label, 'terminal 9');
      // Process ids are for developers: a running shell shows none. Its tooltip says
      // where it runs and how it is, and a shell at rest has no dot.
      assert.equal(initial.title, '/synthetic/workspace · running');
      assert.doesNotMatch(await page.locator(TERMINAL_MODE).innerText(), /pid/);
      assert.equal(await page.locator('.term-tab.on .term-dot').count(), 0);
      await page
        .getByRole('button', { name: 'new terminal or device', exact: true })
        .click();
      await page.getByRole('menuitem', { name: /^new local terminal/ }).click();
      await strip
        .getByRole('tab', { name: 'terminal 10', exact: true })
        .waitFor();
      const created = await visible();
      assert.equal(created.label, 'terminal 10');
      assert.equal(created.selected, 'terminal-terminal-10');
      assert.equal(
        (await sent('create')).length,
        1,
        'one new terminal makes one shell',
      );
      // Ten tabs do not fit: the row scrolls, and every tab keeps its whole name.
      assert.deepEqual(
        await strip
          .locator('.term-tab-label')
          .evaluateAll((labels) =>
            labels
              .filter((label) => label.scrollWidth > label.clientWidth)
              .map((label) => label.textContent),
          ),
        [],
        'no tab name is cut',
      );
      await page.screenshot({
        path: `${output}/${theme}-${width}-terminal10.png`,
      });
      await page
        .locator('#terminal-terminal-10 .xterm-helper-textarea')
        .focus();
      await page.keyboard.type('TAB_SELECTED_INPUT');
      await page.waitForFunction(() =>
        window.terminalTabsFixture.writes
          .map((item) => item.data)
          .join('')
          .includes('TAB_SELECTED_INPUT'),
      );
      const writes = await page.evaluate(
        () => window.terminalTabsFixture.writes,
      );
      assert.ok(writes.every((item) => item.id === 'terminal-10'));
      assert.match(
        writes.map((item) => item.data).join(''),
        /TAB_SELECTED_INPUT/,
      );
      await page.evaluate(() => window.terminalTabsFixture.deferPaste());
      await page
        .locator('#terminal-terminal-10 .xterm-helper-textarea')
        .evaluate((node) => {
          const data = new DataTransfer();
          data.setData('text/plain', '  preserved paste 中文  ');
          node.dispatchEvent(
            new ClipboardEvent('paste', {
              clipboardData: data,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
      await page.keyboard.press('Enter');
      await page.waitForFunction(() =>
        window.terminalTabsFixture.pastePending(),
      );
      assert.equal(
        await page.evaluate(() => window.terminalTabsFixture.writes.length),
        writes.length,
      );
      await page.evaluate(() => window.terminalTabsFixture.releasePaste());
      await page.waitForFunction(
        (start) =>
          window.terminalTabsFixture.writes
            .slice(start)
            .map((row) => row.data)
            .join('') === '\x1b[200~  preserved paste 中文  \x1b[201~\r',
        writes.length,
      );
      // Issue #499: a burst of typed characters while one write RPC is still in flight
      // coalesces the remaining keys and Enter into one write without losing a character.
      const beforeBurst = await page.evaluate(
        () => window.terminalTabsFixture.writes.length,
      );
      const burst =
        '"C:\\Users\\runneradmin\\AppData\\Local\\Temp\\circle-native-journey\\node.exe" ' +
        '"C:\\Users\\runneradmin\\AppData\\Local\\Temp\\circle-native-journey\\data\\runtime-home\\workspace\\native-terminal-shortcuts.cjs"';
      await page.evaluate(() => window.terminalTabsFixture.deferWrite());
      await page.keyboard.type(burst);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() =>
        window.terminalTabsFixture.writePending(),
      );
      await page.evaluate(() => window.terminalTabsFixture.releaseWrite());
      await page.waitForFunction(
        ({ start, expected }) =>
          window.terminalTabsFixture.writes
            .slice(start)
            .map((row) => row.data)
            .join('') === expected,
        { start: beforeBurst, expected: `${burst}\r` },
      );
      assert.equal(
        await page.evaluate(
          (start) => window.terminalTabsFixture.writes.slice(start).length,
          beforeBurst,
        ),
        2,
        'in-flight keystroke burst coalesces into the initial write plus one batched write',
      );
      // Clicking the tab already in front returns keyboard focus to xterm.
      await page.evaluate(() => document.body.focus());
      await strip
        .getByRole('tab', { name: 'terminal 10', exact: true })
        .click();
      assert.equal(
        await page
          .locator('#terminal-terminal-10 .xterm-helper-textarea')
          .evaluate((node) => document.activeElement === node),
        true,
        'clicking the selected tab restores xterm focus',
      );
      // Issue #500: when tabs overflow the row, the all terminals menu lists every tab,
      // re-mounts and scrolls to a clipped or evicted tab, and vertical wheel scrolls sideways.
      const allTerminals = page.getByRole('button', {
        name: 'all terminals',
        exact: true,
      });
      await allTerminals.waitFor();
      await allTerminals.click();
      const termTabsMenu = `${sel(menuClass())}.term-tabs-menu`;
      const overflowItems = page.locator(`${termTabsMenu} [role="menuitem"]`);
      assert.equal(await overflowItems.count(), 10);
      await overflowItems.filter({ hasText: /^terminal 1$/ }).click();
      const expandedFirst = await visible();
      assert.equal(expandedFirst.selected, 'terminal-terminal-1');
      assert.equal(expandedFirst.label, 'terminal 1');
      await page
        .locator('#terminal-terminal-1:not([hidden]) .xterm-helper-textarea')
        .waitFor();
      await page.waitForFunction((menuSel) => {
        const active = document.activeElement;
        return (
          active?.closest('#terminal-terminal-1') &&
          !document.querySelector(menuSel)
        );
      }, termTabsMenu);
      // Also verify picking an already-mounted (non-evicted) tab from all terminals keeps focus
      // across Radix FocusScope's deferred unmount return-focus timer.
      await allTerminals.click();
      await overflowItems.filter({ hasText: /^terminal 9$/ }).click();
      await page.waitForFunction(
        (menuSel) => !document.querySelector(menuSel),
        termTabsMenu,
      );
      await page.evaluate(
        () => new Promise((done) => setTimeout(() => setTimeout(done, 0), 0)),
      );
      assert.equal(
        await page
          .locator('#terminal-terminal-9 .xterm-helper-textarea')
          .evaluate((node) => document.activeElement === node),
        true,
        'picking a mounted tab in all terminals keeps xterm focus past menu close',
      );
      await allTerminals.click();
      await overflowItems.filter({ hasText: /^terminal 1$/ }).click();
      await page.waitForFunction(
        (menuSel) => !document.querySelector(menuSel),
        termTabsMenu,
      );
      await page.evaluate(
        () => new Promise((done) => setTimeout(() => setTimeout(done, 0), 0)),
      );
      assert.equal(
        await page
          .locator('#terminal-terminal-1 .xterm-helper-textarea')
          .evaluate((node) => document.activeElement === node),
        true,
        'picking an overflowed tab mounts and focuses its terminal',
      );
      await strip.evaluate((el) => {
        el.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: 140,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      assert.ok(
        (await strip.evaluate((el) => el.scrollLeft)) > 0,
        'vertical wheel scrolls the overflowing tab strip horizontally',
      );
      // Clicking the 6px left stub of a tab clipped at the right edge selects and reveals it.
      const stubTarget = await strip.evaluate((el) => {
        const target = el
          .querySelector('[aria-controls="terminal-terminal-8"]')
          ?.closest('.term-tab');
        const box = el.getBoundingClientRect();
        const right = box.left + el.clientLeft + el.clientWidth;
        const initialRect = target.getBoundingClientRect();
        el.scrollLeft += initialRect.left - right + 6;
        const rect = target.getBoundingClientRect();
        return {
          x:
            (Math.max(rect.left, box.left + el.clientLeft) +
              Math.min(rect.right, right)) /
            2,
          y: rect.top + rect.height / 2,
        };
      });
      await page.mouse.click(stubTarget.x, stubTarget.y);
      assert.equal(
        (await visible()).selected,
        'terminal-terminal-8',
        'clicking the clipped edge stub of an overflowed tab selects and reveals it',
      );
      await allTerminals.click();
      await overflowItems.filter({ hasText: /^terminal 10$/ }).click();
      assert.equal((await visible()).selected, created.selected);
      // Manual history browsing must survive unrelated live output and status renders.
      await strip.evaluate((el) => {
        el.scrollLeft = 0;
      });
      const manual = await geometry();
      await page.evaluate(() => window.terminalTabsFixture.log());
      await strip
        .locator('.term-tab > [role="tab"][title^="/synthetic/log-update"]')
        .waitFor();
      const afterLog = await geometry();
      assert.equal(afterLog.scrollLeft, manual.scrollLeft);
      assert.equal(afterLog.selected, created.selected);
      await toggle.click();
      await toggle.click();
      const reopened = await visible();
      assert.equal(reopened.selected, created.selected);
      await page.setViewportSize({
        width: width === 1280 ? 760 : 1280,
        height: 900,
      });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      if ((await toggle.getAttribute('aria-pressed')) !== 'true')
        await toggle.click();
      const resized = await visible();
      assert.equal(resized.selected, created.selected);
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      if ((await toggle.getAttribute('aria-pressed')) !== 'true')
        await toggle.click();
      await visible();
      // Real tab keyboard changes. The shell the service labels debug is a shell like any
      // other: its place among the conversation's shells names it. Each key leaves the
      // keyboard on the tab row, once the shell it shows has its screen, and sends the
      // shells nothing.
      const keyed = (
        await page.evaluate(() => window.terminalTabsFixture.writes)
      ).length;
      const settle = async (id) => {
        await page.waitForFunction(
          (id) =>
            document
              .querySelector('.term-tabs [aria-selected="true"]')
              ?.getAttribute('aria-controls') === `terminal-${id}`,
          id,
        );
        await page
          .locator(`#terminal-${id} .xterm-helper-textarea`)
          .waitFor({ state: 'attached' });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        assert.deepEqual(
          await page.evaluate(() => ({
            role: document.activeElement?.getAttribute('role'),
            controls: document.activeElement?.getAttribute('aria-controls'),
          })),
          { role: 'tab', controls: `terminal-${id}` },
          'the keyboard stays on the tab row',
        );
        assert.equal(
          (await page.evaluate(() => window.terminalTabsFixture.writes)).length,
          keyed,
          'keys that move between tabs never reach a shell',
        );
        return visible();
      };
      await strip
        .getByRole('tab', { name: 'terminal 10', exact: true })
        .focus();
      await page.keyboard.press('Home');
      const first = await settle('terminal-1');
      assert.equal(first.label, 'terminal 1');
      await page.keyboard.press('ArrowRight');
      const debug = await settle('terminal-2');
      assert.equal(debug.label, 'terminal 2');
      await page.keyboard.press('End');
      const last = await settle('terminal-10');
      assert.equal(last.label, 'terminal 10');
      // A shell's × stops it and takes its tab out of the row; the tab in front stays
      // in front and every other shell keeps its name.
      await page
        .getByRole('button', { name: 'stop terminal 1', exact: true })
        .click();
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll('.term-tab > [role="tab"]')].some(
            (node) => node.textContent.trim() === 'terminal 1',
          ),
      );
      assert.deepEqual(await sent('close'), [{ id: 'terminal-1' }]);
      assert.equal((await geometry()).selected, created.selected);
      assert.deepEqual(
        await names(),
        Array.from({ length: 9 }, (_, index) => `terminal ${index + 2}`),
      );
      assert.deepEqual(
        await page.evaluate(() =>
          JSON.parse(localStorage.getItem('circle.workbench.terminal-closed')),
        ),
        ['terminal-1'],
        'the closed tab is remembered',
      );
      // Reload the session list after a real session switch, preserving selected id
      // even when the backend list order changes.
      await page.evaluate(() => window.terminalTabsFixture.reorder());
      if ((await toggle.getAttribute('aria-pressed')) === 'true')
        await toggle.click();
      const chooseSession = async (id) => {
        const link = page.locator(
          `.sidebar:visible [data-row-key="recent:${id}"] .session-link`,
        );
        if (!(await link.isVisible()))
          await page
            .getByRole('button', {
              name: 'show or hide the sidebar',
              exact: true,
            })
            .click();
        await link.click();
        await page.waitForFunction(
          (id) => location.hash === `#/session/${id}`,
          id,
        );
        // At narrow widths navigation closes its dialog. A visible exiting sidebar
        // is not the next session's navigation surface; wait for actual unmount.
        await page
          .locator('[role="dialog"]:has(.sidebar)')
          .waitFor({ state: 'detached' });
      };
      // The row reads A's list again when A is shown again.
      const listsOfA = () =>
        page.evaluate(
          () =>
            window.terminalCalls.filter(
              (command) =>
                command.sessionId === 'A' &&
                command.payload?.service === 'terminal' &&
                command.payload.method === 'list',
            ).length,
        );
      const lists = await listsOfA();
      await chooseSession('B');
      await chooseSession('A');
      await openTerminalMode(page);
      await page.waitForFunction(
        (lists) =>
          window.terminalCalls.filter(
            (command) =>
              command.sessionId === 'A' &&
              command.payload?.service === 'terminal' &&
              command.payload.method === 'list',
          ).length > lists,
        lists,
      );
      const reordered = await visible();
      assert.equal(reordered.selected, created.selected);
      // A shell keeps its name whatever order the service lists it in.
      assert.equal(reordered.label, 'terminal 10');
      // And the row does not follow that list order either: a tab stands where
      // it came to be, so re-reading the list never moves one under the pointer.
      assert.equal(
        await strip
          .locator('.term-tab > [role="tab"]')
          .first()
          .getAttribute('aria-controls'),
        'terminal-terminal-2',
        'the row keeps the order the tabs came to be in',
      );
      assert.equal(
        await strip
          .locator('.term-tab > [role="tab"]')
          .last()
          .getAttribute('aria-controls'),
        'terminal-terminal-10',
      );
      await page.screenshot({ path: `${output}/${theme}-${width}.png` });
      assert.equal(reordered.pageX, initial.pageX);
      assert.equal(reordered.pageY, initial.pageY);
      assert.deepEqual(errors, []);
      // A command Circle runs in the background is a row of the background jobs mode. It
      // has no tab here: the same thing is not shown twice.
      await page.evaluate(() =>
        window.terminalTabsFixture.showManagedProcess(),
      );
      // The count on the background jobs button is read after its name.
      const jobsBadge = page
        .getByRole('button', {
          name: 'background jobs panel, 1 job running',
          exact: true,
        })
        .locator(sel(countClass()));
      await jobsBadge.waitFor();
      assert.equal(await jobsBadge.textContent(), '1');
      assert.equal(await toggle.locator(sel(countClass())).count(), 0);
      assert.equal(
        await strip
          .getByRole('tab', { name: 'node managed-display.cjs', exact: true })
          .count(),
        0,
      );
      await page.reload();
      await openTerminalMode(page);
      const reloaded = await visible();
      assert.equal(reloaded.selected, 'terminal-terminal-9');
      assert.equal(
        (await names()).includes('terminal 1'),
        false,
        'a closed tab stays closed after a reload',
      );
      assert.equal(reloaded.label, 'terminal 9');
      assert.deepEqual(errors, []);
      cases.push({
        theme,
        width,
        initial,
        created,
        manual,
        afterLog,
        reopened,
        resized,
        first,
        debug,
        last,
        reordered,
        reloaded,
      });
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify(
      {
        scope:
          'headless whole CircleWorkbench with actual xterm and controlled terminal bridge; no native desktop operation',
        cases,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(error);
  if (currentPage && !currentPage.isClosed()) {
    await currentPage
      .screenshot({ path: `${output}/failure.png` })
      .catch(console.error);
    const geometry = await currentPage
      .evaluate(() => {
        const el = document.querySelector('.term-tabs');
        return {
          tabs: el
            ? {
                scrollLeft: el.scrollLeft,
                width: el.clientWidth,
                tabs: [...el.children].map((tab) => ({
                  selected: tab
                    .querySelector('[role="tab"]')
                    ?.getAttribute('aria-selected'),
                  label: tab.textContent,
                  rect: tab.getBoundingClientRect().toJSON(),
                })),
              }
            : null,
          active: {
            tag: document.activeElement?.tagName,
            role: document.activeElement?.getAttribute('role'),
          },
          text: document.body.innerText,
        };
      })
      .catch((reason) => ({ captureError: String(reason) }));
    await writeFile(
      `${output}/failure.json`,
      JSON.stringify({ error: String(error), geometry }, null, 2),
    ).catch(console.error);
  }
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
