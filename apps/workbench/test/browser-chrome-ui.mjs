// The browser panel looks and behaves as Chrome does: tabs with icons and a close
// button each once there are several, back/forward/reload-or-stop, an address bar that
// shows the host and selects on focus, the ⋮ menu with zoom, find in page, a page
// screenshot that goes into the message box, and Chrome's shortcuts. The full
// application runs against a synthetic desktop host; what each control asks the main
// process for is recorded and checked.
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { settledLayout } from './helpers/settled-layout.mjs';
import { BROWSER_PARTS } from 'circle-design/components/browser';
import { WB_PARTS, wbClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbSel = sel(wbClass());
const wbFull = sel(wbClass({ full: true }));
const wbDrawer = sel(WB_PARTS.drawer);
const browserPage = sel(BROWSER_PARTS.page);
const browserStill = sel(BROWSER_PARTS.still);
const root = fileURLToPath(new URL('..', import.meta.url));
const out =
  process.env.CIRCLE_BROWSER_CHROME_EVIDENCE ||
  (process.env.CIRCLE_COMPONENT_UI_EVIDENCE
    ? process.env.CIRCLE_COMPONENT_UI_EVIDENCE + '/browser-chrome'
    : '/tmp/circle-browser-chrome-ui');
await mkdir(out, { recursive: true });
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
const page = await browser.newPage({ viewport: { width: 1400, height: 820 } });
page.setDefaultTimeout(5000);
const errors = [];
const checks = [];
page.on('pageerror', (e) => errors.push(String(e)));
const ICON =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhJkAAAAASUVORK5CYII=';
const PAGE_URL = 'https://docs.example.test/guide/start?lang=en';
try {
  await page.addInitScript(
    ({ ICON, PAGE_URL }) => {
      localStorage.setItem('circle.workbench.language', 'en');
      const state = {
        sessionId: 'browser:session1',
        url: PAGE_URL,
        title: 'Getting started with the example documentation site',
        loading: false,
        canGoBack: true,
        canGoForward: false,
        zoom: 100,
        // The window the pages are in, as the main process counts its moves
        host: 1,
        tab: 't1',
        tabs: [
          {
            id: 't1',
            url: PAGE_URL,
            title: 'Getting started with the example documentation site',
            favicon: ICON,
            active: true,
            loading: false,
          },
          {
            id: 't2',
            url: 'http://slow.example.test/',
            title: 'slow page',
            active: false,
            loading: true,
          },
        ],
      };
      const listeners = new Set();
      const keyListeners = new Set();
      const calls = [];
      const placements = [];
      // Where the page was placed each time, as the panel measured its box
      const rects = [];
      const emit = () => {
        for (const listener of listeners)
          listener(JSON.parse(JSON.stringify(state)));
      };
      window.__browser = {
        calls,
        placements,
        rects,
        state,
        emit,
        set: (values) => {
          Object.assign(state, values);
          emit();
        },
        key: (action, tab) => {
          for (const listener of keyListeners)
            listener({ sessionId: 'browser:session1', action, tab });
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
          onBrowserKey: (listener) => {
            keyListeners.add(listener);
            return () => keyListeners.delete(listener);
          },
          browserState: async (id) => {
            state.sessionId = 'browser:' + id;
            return JSON.parse(JSON.stringify(state));
          },
          browserNavigate: async (id, url) => {
            calls.push(['navigate', url]);
            if (!['back', 'forward', 'reload'].includes(url)) state.url = url;
            emit();
          },
          browserTabs: async (id, action, tab) => {
            calls.push(['tabs', action, tab ?? null]);
            emit();
          },
          // The page as it is, and its picture, taken at 09:30 on this machine's clock
          browserCapture: async () => {
            calls.push(['capture']);
            return {
              ...JSON.parse(JSON.stringify(state)),
              dataUrl: ICON,
              screenshot: { id: 'shot-1', width: 1200, height: 700 },
              sha256: 'capture-hash',
              observedAt: new Date(2026, 9, 17, 9, 30).toISOString(),
              attempts: 1,
              retryErrors: [],
            };
          },
          // The desktop hands the keyboard over on its own channel; record it as
          // the page action it replaced.
          browserKeys: (id, focused) => {
            calls.push(['page', 'keys', focused]);
          },
          // No mode of this window is in a window of its own.
          popouts: async () => [],
          // The main process places the page where the panel measured it, and says so
          browserBounds: async (id, rect, visible, host) => {
            placements.push(visible);
            rects.push([rect.x, rect.y, rect.width, rect.height]);
            return {
              ...JSON.parse(JSON.stringify(state)),
              applied: host === state.host,
            };
          },
          browserPage: async (id, action, value) => {
            calls.push(['page', action, value ?? null]);
            if (action === 'snapshot') return ICON;
            // The page's answer to a point: a look names what is there and claims no
            // ref; the click that commits takes the ref the snapshot map holds.
            if (action === 'pick') {
              const commit = value?.preview !== true;
              return {
                ref: commit ? 'e7' : null,
                role: 'button',
                name: 'Apply changes',
                known: true,
                tag: 'button',
                text: 'Apply changes',
                disabled: false,
                box: { left: 100, top: 100, width: 220, height: 60 },
                framed: false,
                origin: 'https://docs.example.test',
                x: value.x,
                y: value.y,
                preview: !commit,
                ...(commit ? { screenshotId: value.screenshotId } : {}),
              };
            }
            if (action === 'find')
              state.find = value.text
                ? {
                    text: value.text,
                    active: value.forward ? 2 : 1,
                    matches: 3,
                  }
                : undefined;
            if (action === 'find-stop') state.find = undefined;
            if (action === 'zoom')
              state.zoom =
                value === 'reset'
                  ? 100
                  : state.zoom + (value === 'in' ? 25 : -25);
            if (action === 'devtools' || action === 'inspect')
              state.devTools = !state.devTools;
            if (action !== 'keys') emit();
            return null;
          },
        },
        {
          get: (target, key) =>
            key in target
              ? target[key]
              : () =>
                  key.toString().startsWith('on')
                    ? () => {}
                    : Promise.resolve(),
        },
      );
    },
    { ICON, PAGE_URL },
  );
  await page.clock.setFixedTime(new Date('2026-10-17T00:00:00Z'));
  const calls = () => page.evaluate(() => window.__browser.calls.slice());
  const clearCalls = () =>
    page.evaluate(() => window.__browser.calls.splice(0));
  const setState = (values) =>
    page.evaluate((values) => window.__browser.set(values), values);
  const settle = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  const without = (list, kind) =>
    list.filter((call) => !(call[0] === 'page' && call[1] === kind));
  const pageCalls = async () =>
    without(without(await calls(), 'keys'), 'snapshot');
  const viewportRect = () =>
    page.evaluate((pageSel) => {
      const r = document.querySelector(pageSel).getBoundingClientRect();
      return [r.x, r.y, r.width, r.height];
    }, browserPage);
  const openBrowser = async (language = 'en') => {
    const toggle = page.getByRole('button', {
      name: language === 'en' ? 'browser panel' : '浏览器 面板',
      exact: true,
    });
    if ((await toggle.getAttribute('aria-pressed')) !== 'true')
      await toggle.click();
    await page.locator('.native-browser .browser-tab').first().waitFor();
  };
  await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
  await page.locator(wbSel).waitFor();
  await openBrowser();
  const address = page.getByRole('textbox', {
    name: 'browser address',
    exact: true,
  });

  // Placing the page needs no paint. While no frames come, as when a busy machine holds
  // up the window's drawing, a dialog that closes still brings the page back (#464).
  const placedLast = (visible) =>
    page.waitForFunction(
      (visible) => window.__browser.placements.at(-1) === visible,
      visible,
      { polling: 50 },
    );
  await placedLast(true);
  await page
    .locator('.sidebar')
    .getByRole('button', { name: 'settings', exact: true })
    .click();
  const overPage = page.getByRole('dialog', { name: 'settings', exact: true });
  await overPage.waitFor();
  await placedLast(false);
  await page.evaluate(() => {
    window.__browser.frame = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 0;
  });
  await overPage
    .getByRole('button', { name: 'close dialog', exact: true })
    .click();
  await overPage.waitFor({ state: 'detached' });
  await placedLast(true);
  // A window that comes back places the page again, since a placement made while it
  // was hidden was dropped
  const placedBefore = await page.evaluate(
    () => window.__browser.placements.length,
  );
  await page.evaluate(() =>
    document.dispatchEvent(new Event('visibilitychange')),
  );
  await page.waitForFunction(
    (before) => window.__browser.placements.length > before,
    placedBefore,
    { polling: 50 },
  );
  await page.evaluate(() => {
    window.requestAnimationFrame = window.__browser.frame;
  });
  checks.push(
    'a dialog that closes, or a window that comes back, places the page with no frames coming',
  );

  // In a narrow window the drawer opens over the conversation, at the page's last place or
  // another with the same size: the page is placed in the box it has there.
  await page.setViewportSize({ width: 900, height: 820 });
  await page.locator(`${wbSel}[data-inspector-mode='closed']`).waitFor({
    state: 'attached',
  });
  await openBrowser();
  await page.locator(`${wbSel}[data-inspector-mode='overlay']`).waitFor({
    state: 'attached',
  });
  await settledLayout(page);
  await page.waitForFunction(
    (pageSel) => {
      const r = document.querySelector(pageSel).getBoundingClientRect();
      const last = window.__browser.rects.at(-1);
      return (
        window.__browser.placements.at(-1) === true &&
        JSON.stringify(last) === JSON.stringify([r.x, r.y, r.width, r.height])
      );
    },
    browserPage,
    { timeout: 3000, polling: 100 },
  );
  const over = await viewportRect();
  assert.ok(over[0] + over[2] <= 901, JSON.stringify(over));
  await page.setViewportSize({ width: 1400, height: 820 });
  await page
    .locator(
      `${wbSel}[data-inspector-mode='closed'], ${wbSel}[data-inspector-mode='split']`,
    )
    .first()
    .waitFor({ state: 'attached' });
  await openBrowser();
  await placedLast(true);
  checks.push(
    'the page is placed in the drawer that opens over a narrow conversation',
  );

  // Tabs: an icon or a spinner, the title cut short with all of it as the tooltip,
  // and a close button on every tab
  const tabs = page.locator('.native-browser .browser-tab');
  assert.equal(await tabs.count(), 2);
  assert.equal(
    await page.getByRole('button', { name: 'close tab', exact: true }).count(),
    2,
  );
  assert.equal(
    await tabs.nth(0).getAttribute('title'),
    'Getting started with the example documentation site',
  );
  assert.equal(
    await tabs.nth(0).locator('.browser-tab-icon img').getAttribute('src'),
    ICON,
  );
  assert.equal(await tabs.nth(1).locator('.browser-tab-spinner').count(), 1);
  const titleOverflow = await tabs
    .nth(0)
    .locator('.browser-tab-text')
    .evaluate((node) => ({
      ellipsis: getComputedStyle(node).textOverflow,
      cut: node.scrollWidth > node.clientWidth,
    }));
  assert.deepEqual(titleOverflow, { ellipsis: 'ellipsis', cut: true });
  checks.push(
    'tabs show their icon or a spinner, a tooltip and a close button',
  );
  // With one tab there is no row of tabs: the toolbar is the panel's first row, and a
  // new tab comes from the ⋮ menu or ⌘T
  const twoTabs = await page.evaluate(() => window.__browser.state.tabs);
  await setState({ tabs: twoTabs.slice(0, 1) });
  await page
    .locator('.native-browser .browser-tabs')
    .waitFor({ state: 'detached' });
  assert.equal(
    await page
      .locator('.native-browser')
      .evaluate((node) =>
        node.firstElementChild.classList.contains('browser-address'),
      ),
    true,
  );
  await setState({ tabs: twoTabs });
  await tabs.nth(1).waitFor();
  checks.push('one tab has no row of tabs');

  // The address bar: the host emphasised while not typing, the lock for https, and no
  // extra go button
  assert.equal(
    await page.locator('.browser-url-display b').innerText(),
    'docs.example.test',
  );
  assert.equal(await address.inputValue(), PAGE_URL);
  await page.getByTestId('browser-secure').waitFor();
  assert.equal(
    await page
      .getByRole('button', { name: 'navigate browser', exact: true })
      .count(),
    0,
  );
  await address.click();
  assert.deepEqual(
    await address.evaluate((input) => [
      input.selectionStart,
      input.selectionEnd,
      document.activeElement === input,
    ]),
    [0, PAGE_URL.length, true],
  );
  assert.equal(await page.locator('.browser-url-display').count(), 0);
  await address.press('Backspace');
  await address.pressSequentially('typed draft');
  assert.equal(await address.inputValue(), 'typed draft');
  await address.press('Escape');
  assert.equal(await address.inputValue(), PAGE_URL);
  assert.equal(
    await address.evaluate((input) => document.activeElement === input),
    false,
  );
  // Escape in the address bar never reaches the conversation's stop key: the host is
  // asked for nothing, and the conversation records no stop
  assert.deepEqual(
    (await calls()).filter((call) => call[0] !== 'page'),
    [],
  );
  assert.deepEqual(
    await page.evaluate(() =>
      (
        JSON.parse(localStorage.getItem('circle.workbench.preview.v1'))
          ?.requests ?? []
      ).filter((request) => request.kind === 'abort'),
    ),
    [],
  );
  await clearCalls();
  await address.fill('example.test/next');
  await address.press('Enter');
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[0] === 'navigate'),
  );
  assert.deepEqual(
    (await calls()).find((call) => call[0] === 'navigate'),
    ['navigate', 'example.test/next'],
  );
  await setState({ url: PAGE_URL });
  checks.push(
    'the address shows the host, selects all on focus, Escape restores it and Enter navigates',
  );

  // http is not secure, as Chrome says
  await setState({ url: 'http://plain.example.test/' });
  await page.getByTestId('browser-http').waitFor();
  await setState({ url: PAGE_URL });
  await page.getByTestId('browser-secure').waitFor();

  // Middle-click closes a tab; the close button closes it too
  await clearCalls();
  await tabs.nth(1).locator('[role="tab"]').click({ button: 'middle' });
  await page.waitForFunction(() => window.__browser.calls.length > 0);
  assert.deepEqual(
    (await pageCalls()).filter((call) => call[0] === 'tabs'),
    [['tabs', 'close', 't2']],
  );
  checks.push('middle-click closes a tab');

  // Reload turns into stop while the page loads
  await setState({ loading: true });
  const stop = page.getByRole('button', { name: 'stop loading', exact: true });
  await stop.waitFor();
  assert.equal(
    await page
      .getByRole('button', { name: 'reload page', exact: true })
      .count(),
    0,
  );
  await clearCalls();
  await stop.click();
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[1] === 'stop'),
  );
  await setState({ loading: false });
  await page
    .getByRole('button', { name: 'reload page', exact: true })
    .waitFor();
  checks.push('reload becomes stop while loading');

  // The ⋮ menu, over a picture of the page: the page keeps its size
  const before = await viewportRect();
  await clearCalls();
  await page.getByRole('button', { name: 'browser menu', exact: true }).click();
  const menu = page.getByRole('menu');
  await menu.waitFor();
  const items = await menu
    .getByRole('menuitem')
    .evaluateAll((nodes) =>
      nodes.map(
        (node) => node.getAttribute('aria-label') || node.textContent.trim(),
      ),
    );
  // Full view is the button at the end of the address row, not an item here
  assert.deepEqual(items, [
    'new tab⌘+T',
    'zoom out',
    'reset zoom',
    'zoom in',
    'find…⌘+F',
    'take page screenshot',
    'pick element',
    'developer tools⌥+⌘+I',
    'close tab⌘+W',
  ]);
  assert.equal(await menu.getByText('100%', { exact: true }).count(), 1);
  assert.ok(
    (await calls()).some(
      (call) => call[0] === 'page' && call[1] === 'snapshot',
    ),
    'the page is pictured before the menu covers it',
  );
  await page.locator(`${browserPage} > ${browserStill}`).waitFor();
  assert.deepEqual(await viewportRect(), before);
  await page.screenshot({ path: out + '/menu-en-light-1400.png' });
  await menu.getByRole('menuitem', { name: 'zoom in', exact: true }).click();
  await menu.getByText('125%', { exact: true }).waitFor();
  assert.equal(await menu.isVisible(), true, 'zoom keeps the menu open');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await page
    .locator(`${browserPage} > ${browserStill}`)
    .waitFor({ state: 'detached' });
  // The zoom shows in the address bar while it is not 100%, as in Chrome
  const indicator = page.getByRole('button', {
    name: 'zoom 125%',
    exact: true,
  });
  await indicator.waitFor();
  await page.screenshot({ path: out + '/zoom-indicator-en-light-1400.png' });
  await indicator.click();
  await page.getByRole('menuitem', { name: 'reset zoom', exact: true }).click();
  await indicator.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await page.getByRole('menu').waitFor({ state: 'detached' });
  assert.deepEqual(
    (await pageCalls()).filter((call) => call[1] === 'zoom'),
    [
      ['page', 'zoom', 'in'],
      ['page', 'zoom', 'reset'],
    ],
  );
  // Take page screenshot is in the menu: what the desktop captured goes into the message
  // box as an image attachment named for the site and the time. Developer tools are
  // Chromium's, so the page keeps its size and the menu asks the browser to open them.
  await clearCalls();
  await page.getByRole('button', { name: 'browser menu', exact: true }).click();
  await page
    .getByRole('menuitem', { name: 'take page screenshot', exact: true })
    .click();
  const shotName = 'docs.example.test 09:30.png';
  await page
    .locator('.composer .attachment-strip .file-chip', { hasText: shotName })
    .waitFor();
  assert.deepEqual(
    (await calls()).filter((call) => call[0] === 'capture'),
    [['capture']],
  );
  assert.deepEqual(
    await page.evaluate(() =>
      JSON.parse(
        localStorage.getItem('circle.workbench.preview.v1'),
      ).sessions.flatMap((session) =>
        session.attachments.map((file) => [
          session.id,
          file.name,
          file.kind,
          file.mime,
          file.content,
        ]),
      ),
    ),
    [['session1', shotName, 'image', 'image/png', ICON]],
  );
  assert.equal(await page.locator('.browser-diagnostics').count(), 0);
  // Pointing at an element: the page gives its place to a picture of itself, the cursor
  // names what it is over and rings it, escape adds nothing, and the click that commits
  // puts the page's own ref where the message is typed.
  const chips = () => page.locator('.composer .attachment-strip .file-chip');
  await clearCalls();
  const openPick = async () => {
    await page
      .getByRole('button', { name: 'browser menu', exact: true })
      .click();
    await page
      .getByRole('menuitem', { name: 'pick element', exact: true })
      .click();
    const layer = page.getByTestId('browser-pick');
    await layer.waitFor();
    return layer;
  };
  const layer = await openPick();
  const picture = await layer.boundingBox();
  const atCss = (x, y) => [
    picture.x + (x / 1200) * picture.width,
    picture.y + (y / 700) * picture.height,
  ];
  const [overX, overY] = atCss(210, 130);
  const label = page.getByTestId('browser-pick-label');
  // The first move may land before the picture's handlers are attached: point again
  // until the overlay names what is under the cursor.
  const pointUntilNamed = async (wanted) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      await page.mouse.move(overX, overY);
      await page.mouse.move(overX + 1, overY + 1);
      try {
        await label
          .getByText(wanted, { exact: true })
          .waitFor({ timeout: 400 });
        return;
      } catch {
        if (Date.now() > deadline)
          throw Error(`the overlay never says ${wanted}`);
      }
    }
  };
  await pointUntilNamed('button “Apply changes”');
  const ring = await page.getByTestId('browser-pick-box').boundingBox();
  const [ringLeft, ringTop] = atCss(100, 100);
  const [ringRight, ringBottom] = atCss(320, 160);
  assert.ok(
    Math.abs(ring.x - ringLeft) <= 2 &&
      Math.abs(ring.y - ringTop) <= 2 &&
      Math.abs(ring.x + ring.width - ringRight) <= 2 &&
      Math.abs(ring.y + ring.height - ringBottom) <= 2,
    `the ring is the element's own box: ${JSON.stringify(ring)} at ${ringLeft},${ringTop}`,
  );
  // The panel is narrower than the page, so a cursor pixel is a few CSS pixels: the
  // point must still land on the element it was taken from.
  const looked = (await calls()).filter(
    (call) =>
      call[0] === 'page' && call[1] === 'pick' && call[2].preview === true,
  );
  assert.ok(looked.length, 'the cursor asks the page what is under it');
  const asked = looked.at(-1)[2];
  assert.ok(
    Math.abs(asked.x - 210) <= 3 && Math.abs(asked.y - 130) <= 3,
    `the point is in the page's own CSS pixels: ${JSON.stringify(asked)}`,
  );
  assert.equal(
    asked.screenshotId,
    undefined,
    'a look claims nothing about the picture',
  );
  await page.screenshot({ path: out + '/pick-en-light-1400.png' });
  const chipsBefore = await chips().count();
  await page.keyboard.press('Escape');
  await layer.waitFor({ state: 'detached' });
  assert.equal(
    await chips().count(),
    chipsBefore,
    'a look at the page adds nothing until it is clicked',
  );
  await openPick();
  await pointUntilNamed('button “Apply changes”');
  await page.mouse.click(overX, overY);
  await layer.waitFor({ state: 'detached' });
  await chips().filter({ hasText: 'docs.example.test · element' }).waitFor();
  assert.deepEqual(
    (await calls())
      .filter(
        (call) =>
          call[0] === 'page' && call[1] === 'pick' && call[2].preview !== true,
      )
      .map((call) => [
        call[2].screenshotId,
        Math.abs(call[2].x - 210) <= 3 && Math.abs(call[2].y - 130) <= 3,
      ]),
    [['shot-1', true]],
    'the click is checked against the picture it was made on',
  );
  const stored = await page.evaluate(() =>
    JSON.parse(
      localStorage.getItem('circle.workbench.preview.v1'),
    ).sessions.flatMap((session) =>
      session.attachments.map((file) => [
        file.name,
        file.kind,
        file.mime,
        file.content,
      ]),
    ),
  );
  const picked = stored.find(
    ([name]) => name === 'docs.example.test · element',
  );
  assert.ok(
    picked,
    'the element is kept with the draft: ' + JSON.stringify(stored),
  );
  assert.deepEqual(picked.slice(0, 3), [
    'docs.example.test · element',
    'file',
    'text/plain',
  ]);
  assert.match(picked[3], /circle\.browser-element/);
  assert.match(picked[3], /element: \[e7\] button "Apply changes"/);
  assert.match(picked[3], /tag: <button>/);
  // The panel is narrower than the page, so the point is recorded within a few of them.
  const point = /^point: (\d+), (\d+) of 1200 × 700 CSS pixels$/m.exec(
    picked[3],
  );
  assert.ok(point, 'the point is in the page’s own pixels: ' + picked[3]);
  assert.ok(
    Math.abs(Number(point[1]) - 210) <= 3 &&
      Math.abs(Number(point[2]) - 130) <= 3,
    JSON.stringify(point.slice(1)),
  );
  assert.match(picked[3], /"screenshotId": "shot-1"/);
  checks.push(
    'pointing at an element names it, rings its box, adds it to the message box, and escape adds nothing',
  );
  const closedTools = await viewportRect();
  await page.getByRole('button', { name: 'browser menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'developer tools' }).click();
  await page.waitForFunction(() =>
    window.__browser.calls.some(
      (call) => call[0] === 'page' && call[1] === 'devtools',
    ),
  );
  await settle();
  assert.deepEqual(await viewportRect(), closedTools);
  assert.equal(await page.locator('.browser-diagnostics').count(), 0);
  await page.getByRole('button', { name: 'browser menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'close developer tools' }).click();
  await page.getByRole('button', { name: 'go back', exact: true }).focus();
  await page.keyboard.press('Meta+Alt+KeyI');
  await page.getByRole('button', { name: 'go back', exact: true }).focus();
  await page.keyboard.press('F12');
  await page.evaluate(() => window.__browser.key('inspect'));
  await page.evaluate(() => window.__browser.key('devtools'));
  assert.deepEqual(await viewportRect(), closedTools);
  assert.equal(
    (await pageCalls()).filter(
      (call) => call[0] === 'page' && ['devtools', 'inspect'].includes(call[1]),
    ).length,
    6,
  );
  assert.equal(
    await page
      .getByRole('button', { name: 'capture browser', exact: true })
      .count(),
    0,
    'the capture button moved into the menu',
  );
  checks.push(
    'the ⋮ menu zooms, captures into the message box and opens developer tools over a still of the page',
  );

  // Find in page: ⌘F, n of m, Enter and shift+Enter, Escape; the page keeps its size
  await address.focus();
  await clearCalls();
  const beforeFind = await viewportRect();
  await page.keyboard.press('Meta+f');
  const find = page.getByRole('textbox', { name: 'find in page', exact: true });
  await find.waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'find in page',
  );
  assert.deepEqual(await viewportRect(), beforeFind);
  await find.pressSequentially('needle');
  await page.getByTestId('browser-find-count').getByText('2/3').waitFor();
  await find.press('Shift+Enter');
  await page.getByTestId('browser-find-count').getByText('1/3').waitFor();
  await find.press('Enter');
  await page.getByTestId('browser-find-count').getByText('2/3').waitFor();
  const findBox = await page.locator('.browser-find').boundingBox();
  const toolbar = await page.locator('.browser-address').boundingBox();
  assert.ok(
    findBox.y >= toolbar.y &&
      findBox.y + findBox.height <= toolbar.y + toolbar.height,
    'the find bar stays in the toolbar row, off the page',
  );
  // The address gives find its room rather than lying under it (#696). The drawer's
  // address bar is too narrow for both: find has it to itself, as wide as the bar.
  const urlBox = await page.locator('.browser-url').boundingBox();
  assert.equal(await page.locator('.browser-url-field').isVisible(), false);
  assert.ok(
    Math.abs(findBox.x - urlBox.x) <= 0.5 &&
      Math.abs(findBox.width - urlBox.width) <= 0.5,
    'find takes the whole address bar: ' +
      JSON.stringify({ url: urlBox, find: findBox }),
  );
  await page.screenshot({ path: out + '/find-en-light-1400.png' });
  await find.press('Escape');
  await find.waitFor({ state: 'detached' });
  const finds = (await pageCalls()).filter((call) =>
    ['find', 'find-stop'].includes(call[1]),
  );
  assert.deepEqual(finds.at(-1), ['page', 'find-stop', null]);
  assert.deepEqual(finds.filter((call) => call[1] === 'find').slice(-2), [
    ['page', 'find', { text: 'needle', forward: false }],
    ['page', 'find', { text: 'needle', forward: true }],
  ]);
  checks.push(
    'find in page counts matches, steps both ways and closes on Escape',
  );
  // Where find has the address bar to itself, ⌘L closes it to give the address back
  // with the keyboard in it.
  await address.focus();
  await page.keyboard.press('Meta+f');
  await find.waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'find in page',
  );
  assert.equal(await address.isVisible(), false);
  await find.press('Meta+l');
  await find.waitFor({ state: 'detached' });
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute('aria-label') === 'browser address',
  );
  assert.deepEqual((await pageCalls()).at(-1), ['page', 'find-stop', null]);
  checks.push('the address shortcut takes the address bar back from find');

  // Chrome's shortcuts while the panel has the keyboard
  await page.getByRole('button', { name: 'go back', exact: true }).focus();
  await clearCalls();
  for (const key of [
    'Meta+r',
    'Meta+[',
    'Control+Tab',
    'Control+Shift+Tab',
    'Meta+=',
    'Meta+-',
    'Meta+0',
    'Meta+t',
  ])
    await page.keyboard.press(key);
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[1] === 'new'),
  );
  await settle();
  assert.deepEqual(
    (await pageCalls()).filter((call) => call[0] !== 'devtools'),
    [
      ['navigate', 'reload'],
      ['navigate', 'back'],
      ['page', 'tab', 'next'],
      ['page', 'tab', 'previous'],
      ['page', 'zoom', 'in'],
      ['page', 'zoom', 'out'],
      ['page', 'zoom', 'reset'],
      ['tabs', 'new', null],
    ],
  );
  // A new tab puts the keyboard in its address bar, as Chrome does
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute('aria-label') === 'browser address',
  );
  await page.getByRole('button', { name: 'go back', exact: true }).focus();
  await page.keyboard.press('Meta+l');
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute('aria-label') === 'browser address',
  );
  await clearCalls();
  await page.keyboard.press('Meta+w');
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[1] === 'close'),
  );
  assert.deepEqual(
    (await pageCalls()).filter((call) => call[0] === 'tabs'),
    [['tabs', 'close', null]],
  );
  // A key from a page names that page's tab even if the renderer's state is stale.
  await clearCalls();
  await page.evaluate(() => window.__browser.key('close-tab', 't2'));
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[1] === 'close'),
  );
  assert.deepEqual(
    (await pageCalls()).filter((call) => call[0] === 'tabs'),
    [['tabs', 'close', 't2']],
  );
  // The panel tells the main process it has the keyboard, and when it loses it
  const composer = page.getByRole('textbox', { name: 'message', exact: true });
  await clearCalls();
  await composer.focus();
  await page.waitForFunction(() =>
    window.__browser.calls.some(
      (call) => call[1] === 'keys' && call[2] === false,
    ),
  );
  // Outside the panel the keys stay the app's
  await clearCalls();
  await page.keyboard.press('Meta+l');
  await page.keyboard.press('Meta+w');
  await settle();
  assert.deepEqual(await pageCalls(), []);
  assert.notEqual(
    await page.evaluate(() =>
      document.activeElement?.getAttribute('aria-label'),
    ),
    'browser address',
  );
  checks.push(
    "Chrome's shortcuts work in the panel and leave the rest of the app alone",
  );

  // Keys pressed in the page arrive from the main process
  await page.evaluate(() => window.__browser.key('find'));
  await find.waitFor();
  await find.press('Escape');
  await page.evaluate(() => window.__browser.key('address'));
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute('aria-label') === 'browser address',
  );
  await clearCalls();
  await page.evaluate(() => window.__browser.key('zoom-in'));
  await page.waitForFunction(() =>
    window.__browser.calls.some((call) => call[1] === 'zoom'),
  );
  await page.evaluate(() => window.__browser.set({ zoom: 100 }));
  checks.push('shortcuts from the page run as the panel buttons do');

  // Appearance: light and dark, English and Chinese, a wide and a narrow panel
  const shots = [];
  for (const language of ['en', 'zh-CN'])
    for (const theme of ['light', 'dark'])
      // The split panel beside the conversation, and the panel in full view
      for (const mode of ['split', 'full']) {
        await page.setViewportSize({
          width: mode === 'split' ? 1500 : 1280,
          height: 820,
        });
        // Full view is a wide-window action; below 1180 the drawer is already an overlay.
        await settledLayout(page);
        await page.evaluate(
          async ({ language, theme }) => {
            (await import('/src/i18n/index.ts')).setLanguage(language);
            (await import('/src/theme.ts')).applyTheme(theme);
          },
          { language, theme },
        );
        await page.evaluate(() => document.fonts.ready);
        await openBrowser(language);
        // Full view is the button at the end of the address row
        const toolbar = page.locator('.native-browser .browser-address');
        const wholeButton = toolbar.getByRole('button', {
          name: language === 'en' ? 'full view' : '完整视图',
          exact: true,
        });
        assert.equal(
          await wholeButton.evaluate(
            (node) => node === node.parentElement.lastElementChild,
          ),
          true,
        );
        if (mode === 'full') {
          await wholeButton.click();
          await page.locator(`${wbFull} ${wbDrawer} .native-browser`).waitFor();
        }
        await settledLayout(page);
        const panel = await page.locator('.inspector').boundingBox();
        const name = `${language}-${theme}-${Math.round(panel.width)}`;
        await page.locator('.inspector').screenshot({
          path: `${out}/panel-${name}.png`,
        });
        await page
          .getByRole('button', {
            name: language === 'en' ? 'browser menu' : '浏览器菜单',
            exact: true,
          })
          .click();
        await page.getByRole('menu').waitFor();
        await page.screenshot({ path: `${out}/panel-${name}-menu.png` });
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'detached' });
        await page.evaluate(() => window.__browser.key('find'));
        await page.locator('.browser-find input').waitFor();
        await page.locator('.browser-find input').fill('needle');
        await page.getByTestId('browser-find-count').getByText('2/3').waitFor();
        await page.locator('.inspector').screenshot({
          path: `${out}/panel-${name}-find.png`,
        });
        // Nothing in the toolbar overlaps anything else, nor leaves the panel, with find
        // open. Find lies in the address box, which a containment would let through: the
        // address field ends where find begins, or is not there at all (#696).
        const overlap = await page.evaluate(() => {
          const field = document
            .querySelector('.native-browser .browser-url-field')
            .getBoundingClientRect();
          const find = document
            .querySelector('.native-browser .browser-find')
            .getBoundingClientRect();
          const boxes = [
            ...document.querySelectorAll(
              '.native-browser .browser-address > *, .native-browser .browser-url > *',
            ),
          ]
            // What find hides is not drawn, and has no place to leave the panel from
            .filter(
              (node) =>
                !node.classList.contains('browser-url') &&
                node.getClientRects().length,
            )
            .map((node) => node.getBoundingClientRect());
          const panel = document
            .querySelector('.native-browser')
            .getBoundingClientRect();
          const out = boxes.some(
            (box) =>
              box.left < panel.left - 0.5 || box.right > panel.right + 0.5,
          );
          let crossing = false;
          for (const [i, a] of boxes.entries())
            for (const b of boxes.slice(i + 1))
              if (
                a.width &&
                b.width &&
                a.left < b.right - 0.5 &&
                b.left < a.right - 0.5 &&
                a.top < b.bottom - 0.5 &&
                b.top < a.bottom - 0.5 &&
                !(
                  (a.left >= b.left && a.right <= b.right) ||
                  (b.left >= a.left && b.right <= a.right)
                )
              )
                crossing = true;
          return {
            out,
            crossing,
            under: field.width > 0 && field.right > find.left + 0.5,
            beside: field.width > 0,
          };
        });
        // The drawer's address bar is find's alone; the workspace's is wide enough for both.
        assert.deepEqual(
          overlap,
          {
            out: false,
            crossing: false,
            under: false,
            beside: mode === 'full',
          },
          name,
        );
        await page.locator('.browser-find input').press('Escape');
        if (mode === 'full') {
          // One name in both states; pressed while the mode is whole.
          const exit = toolbar.getByRole('button', {
            name: language === 'en' ? 'full view' : '完整视图',
            pressed: true,
            exact: true,
          });
          assert.equal(await exit.getAttribute('aria-pressed'), 'true');
          await exit.click();
          await page.locator(wbFull).waitFor({ state: 'detached' });
        }
        shots.push({ name, width: Math.round(panel.width) });
      }
  checks.push({ appearance: shots });
  assert.deepEqual(errors, []);
  console.log('PASS browser panel behaves as Chrome does');
} catch (error) {
  await page.screenshot({ path: out + '/failure.png' }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  await server.close();
  await writeFile(
    out + '/receipt.json',
    JSON.stringify(
      {
        kind: 'full App with a synthetic native browser host',
        checks,
        errors,
      },
      null,
      2,
    ),
  );
}
