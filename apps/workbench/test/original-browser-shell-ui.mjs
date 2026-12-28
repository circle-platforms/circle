// The browser mode of the full application, against a synthetic desktop host: the page
// fills the drawer to its edges at every width (beside the conversation, or over it in a
// narrow window), the ring says who has the browser without moving the page, and a page
// screenshot you take lands in the message box only while it still shows the page it was
// taken of. The appearance baselines are this suite's screenshots.
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { settledLayout } from './helpers/settled-layout.mjs';
import { BROWSER_PARTS } from 'circle-design/components/browser';
import { FILE_PARTS } from 'circle-design/components/file-chip';
import { iconBtnClass } from 'circle-design/components/icon-button';
import { SPLIT_PARTS } from 'circle-design/components/split-pane';
import { tooltipClass } from 'circle-design/components/tooltip';
import { WB_PARTS, wbClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbSel = sel(wbClass());
const wbDrawer = sel(WB_PARTS.drawer);
const wbMain = sel(WB_PARTS.main);
const wbNav = sel(WB_PARTS.nav);
const wbHome = sel(WB_PARTS.home);
const wbTitle = sel(WB_PARTS.title);
const splitRow = sel(SPLIT_PARTS.row);
const browserPage = sel(BROWSER_PARTS.page);
const iconBtn = sel(iconBtnClass());
const tooltipSel = sel(tooltipClass());
const fileName = sel(FILE_PARTS.name);
const root = fileURLToPath(new URL('..', import.meta.url));
const out =
  process.env.CIRCLE_BROWSER_SHELL_EVIDENCE ||
  '/tmp/circle-original-browser-shell-ui';
await mkdir(out, { recursive: true });
// One-pixel pictures of different colours. Each capture the host answers gets its own,
// so the attachment that lands says which capture it came from.
const png = (red, green, blue) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return (
    'data:image/png;base64,' +
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.from([0, red, green, blue]))),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64')
  );
};
const pictures = Array.from({ length: 8 }, (_, index) =>
  png(index * 30, 90, 240 - index * 30),
);
assert.equal(new Set(pictures).size, pictures.length);
const server = await createServer({
  root,
  server: { host: '127.0.0.1', port: 0 },
  logLevel: 'error',
});
await server.listen();
const browser = await launchTestBrowser({
  headless: true,
  ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
    ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
    : {}),
});
const page = await browser.newPage({ viewport: { width: 1400, height: 684 } });
page.setDefaultTimeout(5000);
const errors = [],
  checks = [];
page.on('pageerror', (e) => errors.push(String(e)));
let sawClosedTools = false;
try {
  await page.addInitScript((pictures) => {
    localStorage.setItem('circle.workbench.language', 'en');
    const state = {
      sessionId: 'browser:session1',
      url: 'http://localhost/fixture',
      title: 'synthetic page',
      tab: 't1',
      tabs: [
        { id: 't1', url: 'http://localhost/fixture', title: 'synthetic page' },
      ],
    };
    const listeners = new Set();
    const captures = [];
    const calls = [];
    const emit = () => {
      for (const listener of listeners) listener({ ...state });
    };
    window.__browserCaptureFixture = {
      calls,
      count: () => captures.length,
      // The desktop answers with the page as it was when the picture was asked for, and
      // the picture. The time is this machine's, as the attachment's name shows it.
      resolve: (index, hours, minutes) =>
        captures[index].resolve({
          ...captures[index].page,
          dataUrl: pictures[index],
          sha256: 'capture-' + index,
          observedAt: new Date(2026, 9, 16, hours, minutes).toISOString(),
          attempts: 1,
          retryErrors: [],
        }),
      reject: (index) => captures[index].reject(Error('old capture failed')),
      tabs: () => {
        state.tabs = [
          {
            id: 't1',
            title: 'synthetic page',
            url: 'http://localhost/fixture',
          },
          { id: 't2', title: 'other fixture', url: 'http://localhost/other' },
        ];
        emit();
      },
      drive: (driving) => {
        state.operating = driving;
        state.control = driving ? 'agent' : 'shared';
        emit();
      },
    };
    window.circleDesktop = new Proxy(
      {
        info: async () => ({
          frontendOnly: true,
          platform: 'darwin',
          language: 'en',
        }),
        onBrowserEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        browserState: async (id) => {
          state.sessionId = 'browser:' + id;
          return { ...state };
        },
        browserCapture: () =>
          new Promise((resolve, reject) =>
            captures.push({
              resolve,
              reject,
              page: JSON.parse(JSON.stringify(state)),
            }),
          ),
        browserControl: async (id, action) => {
          calls.push(['control', id, action]);
        },
        browserNavigate: async (id, url) => {
          state.url = url;
          emit();
        },
        browserTabs: async (id, action, tab) => {
          state.tab = tab;
          state.url = state.tabs.find((item) => item.id === tab).url;
          emit();
        },
        browserDiagnostics: async () => ({
          state: {
            owner: 'circle',
            console: [],
            network: [],
            debugger: {
              paused: false,
              pauseEpoch: 1,
              breakpoints: [],
              stackFrames: [],
            },
          },
          stream: { epoch: 'e', sequence: 0 },
        }),
        onBrowserDiagnosticEvent: () => () => {},
        // No mode of this window is in a window of its own.
        popouts: async () => [],
      },
      {
        get: (target, key) =>
          key in target
            ? target[key]
            : (...args) =>
                key.toString().startsWith('on') ? () => {} : Promise.resolve(),
      },
    );
  }, pictures);
  await page.clock.setFixedTime(new Date('2026-10-16T00:00:00Z'));
  // The page opens 1400 px wide.
  let previousWidth = 1400;
  for (const language of ['en', 'zh-CN'])
    for (const theme of ['dark', 'light'])
      for (const width of [1400, 760, 290])
        for (const height of [684, 970]) {
          await page.setViewportSize({ width, height });
          await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
          await page.locator(wbSel).waitFor();
          await page.evaluate(
            () =>
              new Promise((resolve) =>
                requestAnimationFrame(() => requestAnimationFrame(resolve)),
              ),
          );
          await page.evaluate(
            async ({ language, theme }) => {
              (await import('/src/i18n/index.ts')).setLanguage(language);
              (await import('/src/theme.ts')).applyTheme(theme);
            },
            { language, theme },
          );
          await page.evaluate(() => document.fonts.ready);
          // Under 1050 px the app closes the drawer (useWidth in App.tsx), and the
          // drawer and the overview then lie over the conversation. The close is a
          // render after the narrow layout's, and a slow runner reports the new width
          // to the page late, so the drawer can read as open here and close a moment
          // later. Wait for this width's layout (the frame lays the drawer over the
          // conversation) and, after crossing into narrow, for that close, before
          // reading or opening the drawer.
          const narrow = width < 1050;
          await page.waitForFunction(
            ({ narrow, drawerSel }) =>
              getComputedStyle(document.querySelector(drawerSel)).position ===
              (narrow ? 'absolute' : 'static'),
            { narrow, drawerSel: wbDrawer },
          );
          if (narrow && previousWidth >= 1050)
            await page
              .locator(`${wbSel}[data-inspector-mode='closed']`)
              .waitFor({ state: 'attached' });
          previousWidth = width;
          const browserPanel = page.getByRole('button', {
            name: language === 'en' ? 'browser panel' : '浏览器 面板',
            exact: true,
          });
          if ((await browserPanel.getAttribute('aria-pressed')) !== 'true')
            await browserPanel.click();
          await page
            .getByRole('button', {
              name: language === 'en' ? 'browser menu' : '浏览器菜单',
              exact: true,
            })
            .waitFor();
          // Beside the conversation in a wide window, over it in a narrow one
          await page
            .locator(
              `${wbSel}[data-inspector-mode='${narrow ? 'overlay' : 'split'}']`,
            )
            .waitFor({ state: 'attached' });
          // What a narrow mode lies over is inert: out of reach of the keyboard and of the
          // accessibility tree (#692).
          assert.equal(
            await page.locator(wbMain).evaluate((node) => node.inert),
            narrow,
          );
          // Circle does not dock its own developer tools under the page.
          if (!sawClosedTools) {
            assert.equal(await page.locator('.browser-diagnostics').count(), 0);
            sawClosedTools = true;
          }
          const iconSizes = await page
            .locator(`.native-browser ${iconBtn}`)
            .evaluateAll((buttons) =>
              buttons
                .filter((button) => button.getClientRects().length)
                .map((button) => {
                  const box = button.getBoundingClientRect();
                  const style = getComputedStyle(button);
                  return {
                    width: box.width,
                    height: box.height,
                    css: [style.width, style.height, style.borderRadius],
                  };
                }),
            );
          for (const size of iconSizes) {
            assert.deepEqual(size.css, ['26px', '26px', '6px']);
            // Transformed DOMRects can differ by a few float ULPs at fractional coordinates.
            assert.ok(Math.abs(size.width - 26) < 0.001, JSON.stringify(size));
            assert.ok(Math.abs(size.height - 26) < 0.001, JSON.stringify(size));
          }
          // However narrow the field, the address fits it: the path gives way, then the
          // host with an ellipsis, and nothing runs past the field's edge.
          const address = await page
            .locator('.browser-url-display')
            .evaluate((node) => {
              const host = node.querySelector('b');
              return {
                fits: node.scrollWidth <= node.clientWidth + 1,
                host: host && getComputedStyle(host).textOverflow,
              };
            });
          assert.ok(address.fits, `the address fits its field at ${width}px`);
          assert.equal(address.host, 'ellipsis');
          // Take over shows only while Circle operates the page.
          assert.equal(
            await page
              .locator('.native-browser .browser-address')
              .getByRole('button', {
                name: language === 'en' ? 'take over' : '接管',
                exact: true,
              })
              .count(),
            0,
          );
          for (const expanded of [false]) {
            assert.equal(await page.locator('.browser-diagnostics').count(), 0);
            // Locale changes may load CJK fonts after React commits. Capture the
            // browser beside a settled conversation at its explicit end position.
            await page.evaluate(async () => {
              await document.fonts.ready;
              const transcript = document.querySelector('.transcript');
              if (transcript) transcript.scrollTop = transcript.scrollHeight;
            });
            await page.mouse.move(0, 0);
            await settledLayout(page);
            const geometry = await page.evaluate((pageSel) => {
              const selectors = [
                '.inspector',
                '[data-inspector-resource=browser]:not([hidden])',
                '.native-browser',
                pageSel,
                '.native-browser-frame',
                '.browser-diagnostics',
              ];
              return selectors.map((selector) => {
                const node = document.querySelector(selector);
                if (!node) return { selector, missing: true };
                const r = node.getBoundingClientRect(),
                  s = getComputedStyle(node);
                return {
                  selector,
                  top: r.top,
                  bottom: r.bottom,
                  height: r.height,
                  paddingBottom: Number.parseFloat(s.paddingBottom),
                  cssheight: s.height,
                  display: s.display,
                  flex: s.flex,
                };
              });
            }, browserPage);
            assert.equal(
              await page.locator('html').getAttribute('data-theme'),
              theme,
            );
            await page.screenshot({
              animations: 'disabled',
              path:
                out +
                `/${language}-${theme}-${width}-${height}-${expanded ? 'expanded' : 'closed'}.png`,
            });
            const [body, wrapper, native, viewport, frame, docked] = geometry;
            assert.equal(docked.missing, true);
            assert.equal(
              await page.locator('.native-browser-footer').count(),
              0,
              'the status line under the page is gone',
            );
            assert.equal(
              body.paddingBottom,
              0,
              'the browser fills the inspector to its edges, as in Claude',
            );
            assert(
              Math.abs(wrapper.bottom - (body.bottom - body.paddingBottom)) <=
                1,
              'browser wrapper fills original inspector content box',
            );
            assert(
              Math.abs(native.bottom - wrapper.bottom) <= 1,
              'native browser fills its bounded parent',
            );
            assert(
              Math.abs(frame.bottom - native.bottom) <= 1,
              'the page frame ends at the browser bottom',
            );
            assert(
              viewport.top >= frame.top && viewport.bottom <= frame.bottom + 1,
              'the page sits inside its frame',
            );
            const ring = await page.evaluate(() => {
              const node = document.querySelector('.native-browser-frame');
              const style = getComputedStyle(node);
              return {
                driving: node.classList.contains('driving'),
                border: style.borderTopWidth,
                label: node.getAttribute('aria-label'),
              };
            });
            assert.equal(ring.driving, false);
            assert.equal(ring.border, '1px');
            assert.equal(ring.label, null);
            assert(
              viewport.height >= 80,
              'guest retains usable actual viewport',
            );
            assert(frame.bottom <= body.bottom, 'the page frame stays visible');
            assert(
              frame.bottom <= body.bottom,
              'the page frame stays inside the inspector',
            );
            assert(
              body.bottom - frame.bottom <= 32,
              'do not weaken native blank-under-panel acceptance',
            );
            checks.push({ width, height, expanded, geometry });
          }
        }
  // A column that folds is hidden in the same frame: the keyboard does not stay in it.
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
  await page.locator(wbSel).waitFor();
  await page.evaluate(async () =>
    (await import('/src/i18n/index.ts')).setLanguage('en'),
  );
  {
    // The overview alone holds the right-hand column, so its button folds it
    const browserButton = page.getByRole('button', {
      name: 'browser panel',
      exact: true,
    });
    if ((await browserButton.getAttribute('aria-pressed')) === 'true')
      await browserButton.click();
    const overviewButton = page.getByRole('button', {
      name: 'overview panel',
      exact: true,
    });
    if ((await overviewButton.getAttribute('aria-pressed')) !== 'true')
      await overviewButton.click();
    await page
      .locator(`${wbSel}[data-inspector-mode='split']`)
      .waitFor({ state: 'attached' });
    for (const [button, column] of [
      [
        page.getByRole('button', {
          name: 'show or hide the sidebar',
          exact: true,
        }),
        wbNav,
      ],
      [overviewButton, wbDrawer],
    ]) {
      const shown = (name) => ({
        column: name,
        visibility: getComputedStyle(document.querySelector(name)).visibility,
      });
      assert.equal(
        (await page.evaluate(shown, column)).visibility,
        'visible',
        column,
      );
      await button.evaluate((node) => node.click());
      const folded = await page.evaluate(
        ({ name, rootSel }) => ({
          visibility: getComputedStyle(document.querySelector(name)).visibility,
          frame: document.querySelector(rootSel).className,
        }),
        { name: column, rootSel: wbSel },
      );
      assert.ok(
        folded.frame.includes(
          column === wbNav ? 'is-nav-folded' : 'is-drawer-folded',
        ),
        `${column} folds: ${folded.frame}`,
      );
      assert.equal(folded.visibility, 'hidden', `${column}: ${folded.frame}`);
    }
    // Pressed without the pointer, which would stay on the button: its tip opens after a
    // moment, and an open tip takes the next escape for itself, before the mode below.
    await page
      .getByRole('button', { name: 'show or hide the sidebar', exact: true })
      .evaluate((node) => node.click());
    checks.push({ scenario: 'a folded column is hidden at once' });
  }
  // A mode lying over the conversation in a narrow window leaves nothing of it in reach of
  // the keyboard (#692): the focus moves over to the mode, where esc is heard, tab never
  // lands in the conversation, and closing gives the conversation back as it was, with its
  // draft and, when the focus was there, the focus.
  for (const width of [760, 290]) {
    await page.setViewportSize({ width, height: 684 });
    await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
    await page.locator(wbSel).waitFor();
    await page.evaluate(async () =>
      (await import('/src/i18n/index.ts')).setLanguage('en'),
    );
    const covered = () => page.locator(wbMain).evaluate((node) => node.inert);
    const mode = (state) =>
      page
        .locator(`${wbSel}[data-inspector-mode='${state}']`)
        .waitFor({ state: 'attached' });
    const browserButton = page.getByRole('button', {
      name: 'browser panel',
      exact: true,
    });
    // The same page from the pictures above, with the browser they left open.
    if ((await browserButton.getAttribute('aria-pressed')) === 'true')
      await browserButton.click();
    await mode('closed');
    const composer = page.getByRole('textbox', {
      name: 'message',
      exact: true,
    });
    // Nor does one from the pictures above: the pointer rests where nothing has a tip
    await page.mouse.move(width / 2, 300);
    await page.locator(tooltipSel).waitFor({ state: 'detached' });
    const draft = `draft under the browser at ${width}px`;
    await composer.fill(draft);
    await composer.focus();
    // Opened from inside the conversation: a click that leaves the focus where it was.
    await browserButton.evaluate((button) => button.click());
    await mode('overlay');
    assert.equal(await covered(), true);
    assert.equal(
      await page.evaluate(
        (selector) => document.activeElement?.matches(selector),
        `${wbDrawer} > ${splitRow}`,
      ),
      true,
      `the focus moves over to the mode at ${width}px`,
    );
    // It covers the window from edge to edge under the top bar: no strip of the
    // conversation beside it, and no sidebar at the app's least width (760) or under it.
    // It is there at once, not sliding in, so a page or a measurement is never part way.
    assert.deepEqual(
      await page.evaluate((drawerSel) => {
        const drawer = document.querySelector(drawerSel);
        const { left, right } = drawer.getBoundingClientRect();
        return { left, right, moving: drawer.getAnimations().length };
      }, wbDrawer),
      { left: 0, right: width, moving: 0 },
      `the mode covers the conversation as it opens at ${width}px`,
    );
    assert.equal(
      await page.evaluate((navSel) => {
        const nav = document.querySelector(navSel);
        const box = nav.getBoundingClientRect();
        return getComputedStyle(nav).visibility === 'visible' && box.width > 0;
      }, wbNav),
      false,
      `no sidebar at ${width}px`,
    );
    await page.keyboard.press('Escape');
    await mode('closed');
    assert.equal(await covered(), false);
    assert.equal(
      await composer.evaluate((node) => document.activeElement === node),
      true,
      `closing gives the composer its focus back at ${width}px`,
    );
    await browserButton.click();
    await mode('overlay');
    await page.locator('.browser-url-field input').focus();
    let round = false;
    for (let step = 0; step < 120 && !round; step++) {
      await page.keyboard.press('Tab');
      const where = await page.evaluate(
        (mainSel) => ({
          covered: !!document.activeElement?.closest(mainSel),
          address: !!document.activeElement?.matches(
            '.browser-url-field input',
          ),
        }),
        wbMain,
      );
      assert.equal(
        where.covered,
        false,
        `tab reached the covered conversation at ${width}px`,
      );
      round = where.address;
    }
    assert(round, `tab went round the window at ${width}px`);
    await browserButton.click();
    await mode('closed');
    assert.equal(await covered(), false);
    assert.equal(await composer.inputValue(), draft);
    await composer.fill('');
    // The home page has no mode buttons to close a mode with: in a narrow window it does
    // not draw the one left open, so its message box takes typing, and the conversation
    // brings the mode back.
    await browserButton.click();
    await mode('overlay');
    await page.evaluate(() => {
      location.hash = '/home';
    });
    await page.locator(wbHome).waitFor();
    await mode('closed');
    assert.equal(
      await covered(),
      false,
      `the home page is in reach at ${width}px`,
    );
    const homeBox = page.locator(wbHome).getByRole('textbox', {
      name: 'message',
      exact: true,
    });
    await homeBox.click();
    await page.keyboard.type('home');
    assert.equal(await homeBox.inputValue(), 'home');
    await homeBox.fill('');
    await page.evaluate(() => {
      location.hash = '/session/session1';
    });
    await page.locator(wbHome).waitFor({ state: 'detached' });
    await mode('overlay');
    assert.equal(await browserButton.getAttribute('aria-pressed'), 'true');
    await browserButton.click();
    await mode('closed');
    checks.push({
      scenario: 'a narrow mode keeps the keyboard out of the conversation',
      width,
    });
  }
  // Circle driving the page is a ring, in both languages and both themes, with take over
  // in the address row while it lasts.
  for (const language of ['en', 'zh-CN'])
    for (const theme of ['dark', 'light']) {
      await page.setViewportSize({ width: 1400, height: 684 });
      await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
      await page.locator(wbSel).waitFor();
      await page.evaluate(
        async ({ language, theme }) => {
          (await import('/src/i18n/index.ts')).setLanguage(language);
          (await import('/src/theme.ts')).applyTheme(theme);
          window.__browserCaptureFixture.drive(true);
        },
        { language, theme },
      );
      const toggle = page.getByRole('button', {
        name: language === 'en' ? 'browser panel' : '浏览器 面板',
        exact: true,
      });
      if ((await toggle.getAttribute('aria-pressed')) !== 'true')
        await toggle.click();
      await page.evaluate(() => window.__browserCaptureFixture.drive(true));
      const frame = page.getByTestId('browser-operating');
      await frame.waitFor();
      const expected =
        language === 'en' ? 'Circle is operating' : 'Circle 正在操作';
      assert.equal(await frame.getAttribute('aria-label'), expected);
      assert.equal(await frame.getAttribute('title'), expected);
      const ring = await frame.evaluate((node, pageSel) => {
        const view = document.querySelector(pageSel).getBoundingClientRect();
        const box = node.getBoundingClientRect();
        // The accent the theme gives, as the ring would paint it
        const probe = document.createElement('i');
        probe.style.color = 'var(--accent)';
        node.append(probe);
        const accent = getComputedStyle(probe).color;
        probe.remove();
        return {
          driving: node.classList.contains('driving'),
          border: getComputedStyle(node).borderTopWidth,
          padding: getComputedStyle(node).paddingTop,
          shadow: getComputedStyle(node).boxShadow,
          color: getComputedStyle(node).borderTopColor,
          accent,
          inset: view.top - box.top,
        };
      }, browserPage);
      assert.equal(ring.driving, true);
      assert.equal(ring.border, '1px');
      assert.equal(ring.padding, '3px');
      assert.notEqual(ring.shadow, 'none');
      assert.equal(ring.color, ring.accent, 'the driving ring is the accent');
      assert(
        ring.inset >= 3,
        'the page covers the driving ring: ' + JSON.stringify(ring),
      );
      const takeOver = page
        .locator('.native-browser .browser-address')
        .getByRole('button', {
          name: language === 'en' ? 'take over' : '接管',
          exact: true,
        });
      await takeOver.waitFor();
      await page.mouse.move(0, 0);
      await settledLayout(page);
      await page.screenshot({
        animations: 'disabled',
        path: out + `/${language}-${theme}-1400-684-driving.png`,
      });
      // After the last picture: take over asks the desktop for the browser
      if (language === 'zh-CN' && theme === 'light') {
        await takeOver.click();
        await page.waitForFunction(() =>
          window.__browserCaptureFixture.calls.some(
            (call) => call[0] === 'control',
          ),
        );
        assert.deepEqual(
          await page.evaluate(() => window.__browserCaptureFixture.calls),
          [['control', 'session1', 'take']],
        );
        checks.push({ scenario: 'take over asks for the browser' });
      }
    }
  await page.setViewportSize({ width: 1400, height: 970 });
  await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
  await page.evaluate(async () =>
    (await import('/src/i18n/index.ts')).setLanguage('en'),
  );
  const openBrowser = async () => {
    const toggle = page.getByRole('button', {
      name: 'browser panel',
      exact: true,
    });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true')
      await toggle.click();
    await page
      .getByRole('button', { name: 'browser menu', exact: true })
      .waitFor();
  };
  await openBrowser();
  // Take page screenshot lives in the browser's ⋮ menu, as Chrome keeps its tools there.
  // The picture goes into the message box as an attachment; the panel shows nothing of it.
  const capture = {
    click: async () => {
      await page
        .getByRole('button', { name: 'browser menu', exact: true })
        .click();
      await page
        .getByRole('menuitem', { name: 'take page screenshot', exact: true })
        .click();
      await page.getByRole('menu').waitFor({ state: 'detached' });
    },
  };
  const waitCaptureCount = async (count) =>
    page.waitForFunction(
      (count) => window.__browserCaptureFixture.count() === count,
      count,
    );
  const settle = async () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  // What the conversations keep: every attachment of every session, as stored
  const stored = () =>
    page.evaluate(() => {
      const raw = localStorage.getItem('circle.workbench.preview.v1');
      return (raw ? JSON.parse(raw).sessions : []).flatMap((session) =>
        session.attachments.map((file) => ({
          session: session.id,
          name: file.name,
          kind: file.kind,
          mime: file.mime,
          content: file.content,
        })),
      );
    });
  // What the message box shows
  const chips = () =>
    page
      .locator(`.composer .attachment-strip .file-chip ${fileName}`)
      .allTextContents();
  const address = page.getByRole('textbox', {
    name: 'browser address',
    exact: true,
  });
  await capture.click();
  await waitCaptureCount(1);
  await address.fill('http://localhost/new-page');
  await address.press('Enter');
  await page.evaluate(() => window.__browserCaptureFixture.resolve(0, 12, 0));
  await settle();
  assert.deepEqual(
    await stored(),
    [],
    'late pre-navigation capture cannot reappear on another page',
  );
  assert.deepEqual(await chips(), []);
  checks.push({
    scenario: 'late navigation capture rejected',
    status: 'passed',
  });
  await page.evaluate(() => window.__browserCaptureFixture.tabs());
  await capture.click();
  await waitCaptureCount(2);
  await page.getByRole('tab', { name: 'other fixture', exact: true }).click();
  await page.evaluate(() => window.__browserCaptureFixture.resolve(1, 12, 1));
  await settle();
  assert.deepEqual(await stored(), [], 'late old-tab capture cannot reappear');
  assert.deepEqual(await chips(), []);
  checks.push({ scenario: 'late tab capture rejected', status: 'passed' });
  await capture.click();
  await waitCaptureCount(3);
  await page
    .locator('.sidebar [data-row-key="recent:session2"] a.session-link')
    .click();
  // The top bar and the browser render the same conversation
  await page
    .locator(wbTitle, { hasText: 'Review the request lifecycle' })
    .waitFor();
  await openBrowser();
  await page.evaluate(() => window.__browserCaptureFixture.resolve(2, 12, 2));
  await settle();
  assert.deepEqual(
    await stored(),
    [],
    'late old-session capture cannot reappear',
  );
  assert.deepEqual(await chips(), []);
  checks.push({ scenario: 'late session capture rejected', status: 'passed' });
  await capture.click();
  await capture.click();
  await waitCaptureCount(5);
  await page.evaluate(() => window.__browserCaptureFixture.resolve(4, 12, 4));
  // What the desktop returned is what lands, named for the site and the time
  const latest = {
    session: 'session2',
    name: 'localhost 12:04.png',
    kind: 'image',
    mime: 'image/png',
    content: pictures[4],
  };
  await page
    .locator('.composer .attachment-strip .file-chip', {
      hasText: latest.name,
    })
    .waitFor();
  assert.deepEqual(await stored(), [latest]);
  await page.evaluate(() => window.__browserCaptureFixture.resolve(3, 12, 3));
  await settle();
  assert.deepEqual(
    await stored(),
    [latest],
    'earlier capture cannot replace latest result',
  );
  assert.deepEqual(await chips(), [latest.name]);
  checks.push({
    scenario: 'capture generation preserves latest response',
    status: 'passed',
  });
  await capture.click();
  await waitCaptureCount(6);
  await address.fill('http://localhost/last');
  await address.press('Enter');
  await page.evaluate(() => window.__browserCaptureFixture.reject(5));
  await settle();
  assert.equal(
    await page.getByText('browser capture failed', { exact: true }).count(),
    0,
    'obsolete capture failure cannot notify a new page',
  );
  // A capture that fails while its page still shows does say so
  await capture.click();
  await waitCaptureCount(7);
  await page.evaluate(() => window.__browserCaptureFixture.reject(6));
  await page
    .getByRole('status')
    .filter({ hasText: 'browser capture failed' })
    .waitFor();
  assert.deepEqual(await stored(), [latest]);
  checks.push({ scenario: 'obsolete capture error ignored', status: 'passed' });
  // Thickening the ring must not move or resize the page, nor may what shows with it. A
  // screenshot's coordinates are taken before Circle clicks.
  await page.setViewportSize({ width: 1400, height: 684 });
  await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
  await page.locator(wbSel).waitFor();
  await page.evaluate(async () => {
    await (await import('/src/i18n/index.ts')).setLanguage('en');
    window.__browserCaptureFixture.drive(false);
  });
  await openBrowser();
  await page.getByTestId('browser-frame').waitFor();
  await settledLayout(page);
  const pageBox = () =>
    page.evaluate((pageSel) => {
      const frame = document
        .querySelector('.native-browser-frame')
        .getBoundingClientRect();
      const view = document.querySelector(pageSel).getBoundingClientRect();
      const round = (value) => Math.round(value);
      return {
        x: round(view.x),
        y: round(view.y),
        w: round(view.width),
        h: round(view.height),
        inset: round(view.x - frame.x),
      };
    }, browserPage);
  const idlePage = await pageBox();
  assert.ok(idlePage.w > 50 && idlePage.h > 50, 'the page has a box');
  await page.evaluate(() => window.__browserCaptureFixture.drive(true));
  await page.getByTestId('browser-operating').waitFor();
  await settledLayout(page);
  const drivingPage = await pageBox();
  assert.deepEqual(
    drivingPage,
    idlePage,
    'the control ring resized the page: ' +
      JSON.stringify({ idle: idlePage, driving: drivingPage }),
  );
  await page.evaluate(() => window.__browserCaptureFixture.drive(false));
  await page.getByTestId('browser-frame').waitFor();
  await settledLayout(page);
  const restoredPage = await pageBox();
  assert.deepEqual(
    restoredPage,
    idlePage,
    'giving the browser back resized the page: ' +
      JSON.stringify({ idle: idlePage, restored: restoredPage }),
  );
  checks.push({
    scenario: 'the control ring does not resize the page',
    status: 'passed',
  });
  assert.deepEqual(errors, [], 'full application renders without page errors');
  console.log(
    'PASS original full-app browser inspector bounds closed and expanded',
  );
} catch (error) {
  await page.screenshot({ path: out + '/failure.png' });
  throw error;
} finally {
  await browser.close();
  await server.close();
  await writeFile(
    out + '/receipt.json',
    JSON.stringify(
      {
        kind: 'actual full App with synthetic native browser host; no Electron foreground',
        checks,
        errors,
      },
      null,
      2,
    ),
  );
}
