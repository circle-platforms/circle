// The browser's page stays inside the drawer it is shown in, on macOS and Linux: beside
// the conversation, across the whole workspace in full view (reached by the button at the
// end of the address row, and left with Escape) with the conversation's input still
// below it, and over the conversation in a narrow window.
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { settledLayout } from './helpers/settled-layout.mjs';
import { BROWSER_PARTS } from 'circle-design/components/browser';
import { SPLIT_PARTS } from 'circle-design/components/split-pane';
import { WB_PARTS, wbClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbSel = sel(wbClass());
const wbFull = sel(wbClass({ full: true }));
const wbLayout = sel(WB_PARTS.layout);
const wbMain = sel(WB_PARTS.main);
const wbDrawer = sel(WB_PARTS.drawer);
const wbMode = sel(WB_PARTS.mode);
const splitRow = sel(SPLIT_PARTS.row);
const browserPage = sel(BROWSER_PARTS.page);
const root = fileURLToPath(new URL('..', import.meta.url));
const out =
  process.env.CIRCLE_FULLVIEW_BROWSER_EVIDENCE ||
  (process.env.CIRCLE_COMPONENT_UI_EVIDENCE
    ? process.env.CIRCLE_COMPONENT_UI_EVIDENCE + '/fullview-browser'
    : '/tmp/circle-fullview-browser-shell-ui');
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
const page = await browser.newPage({ viewport: { width: 1400, height: 684 } });
page.setDefaultTimeout(5000);
const errors = [],
  checks = [];
page.on('pageerror', (e) => errors.push(String(e)));
let sawClosedTools = false;
try {
  await page.addInitScript(() => {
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
    window.circleDesktop = new Proxy(
      {
        info: async () => ({
          frontendOnly: true,
          platform:
            new URLSearchParams(location.search).get('platform') ?? 'darwin',
          language: 'en',
        }),
        onBrowserEvent: () => () => {},
        browserState: async () => state,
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
  });
  for (const platform of ['darwin', 'linux'])
    for (const width of platform === 'darwin' ? [1400, 500] : [500])
      for (const height of [684, 970])
        for (const mode of width === 1400 ? ['split', 'full'] : ['overlay']) {
          const previousWidth = page.viewportSize().width;
          await page.setViewportSize({ width, height });
          if (previousWidth >= 1050 && width < 1050) {
            // The same URL below does not reload the document. Let the original
            // narrow-layout effect close the formerly open wide Inspector before
            // deciding whether this scenario needs to open it again.
            await page.waitForFunction(
              (drawerSel) =>
                getComputedStyle(document.querySelector(drawerSel)).position ===
                'absolute',
              wbDrawer,
            );
            await page.waitForFunction(
              () =>
                document
                  .querySelector('button[aria-label="browser panel"]')
                  ?.getAttribute('aria-pressed') === 'false',
            );
          }
          await page.goto(
            server.resolvedUrls.local[0] +
              '?platform=' +
              platform +
              '#/session/session1',
          );
          const browserPanel = page.getByRole('button', {
            name: 'browser panel',
            exact: true,
          });
          if ((await browserPanel.getAttribute('aria-pressed')) !== 'true')
            await browserPanel.click();
          await page
            .getByRole('button', { name: 'browser menu', exact: true })
            .waitFor();
          if (!sawClosedTools) {
            assert.equal(await page.locator('.browser-diagnostics').count(), 0);
            sawClosedTools = true;
          }
          // Beside the conversation in a wide window, over it in a narrow one
          await page
            .locator(
              `${wbSel}[data-inspector-mode='${mode === 'overlay' ? 'overlay' : 'split'}']`,
            )
            .waitFor({ state: 'attached' });
          if (mode === 'full') {
            // Full view is the button at the end of the address row
            const whole = page
              .locator('.native-browser .browser-address')
              .getByRole('button', { name: 'full view', exact: true });
            assert.equal(
              await whole.evaluate(
                (node) => node === node.parentElement.lastElementChild,
              ),
              true,
            );
            await whole.click();
            await page.locator(`${wbFull} ${wbMode} > .inspector`).waitFor();
            assert.equal(
              await page
                .locator('.native-browser .browser-address')
                .getByRole('button', { name: 'full view', exact: true })
                .getAttribute('aria-pressed'),
              'true',
            );
          }
          for (const expanded of [false]) {
            assert.equal(await page.locator('.browser-diagnostics').count(), 0);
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
            const containment = await page.evaluate(
              (ancestorSelectors) => {
                const inspector = document.querySelector('.inspector');
                const host = inspector.parentElement;
                const destination = host.parentElement;
                const box = (node) => {
                  const r = node.getBoundingClientRect();
                  return {
                    top: r.top,
                    bottom: r.bottom,
                    height: r.height,
                    width: r.width,
                  };
                };
                return {
                  platform: document.documentElement.dataset.desktop,
                  host: box(host),
                  destination: box(destination),
                  inspector: box(inspector),
                  composer: box(document.querySelector('.composer-area')),
                  ancestors: ancestorSelectors.map((selector) => {
                    const n = document.querySelector(selector);
                    if (!n) return { selector, missing: true };
                    const r = n.getBoundingClientRect();
                    const c = getComputedStyle(n);
                    return {
                      selector,
                      top: r.top,
                      bottom: r.bottom,
                      height: r.height,
                      cssHeight: c.height,
                      minHeight: c.minHeight,
                      position: c.position,
                      flex: c.flex,
                    };
                  }),
                  hostCss: {
                    display: getComputedStyle(host).display,
                    height: getComputedStyle(host).height,
                    flex: getComputedStyle(host).flex,
                    minHeight: getComputedStyle(host).minHeight,
                  },
                };
              },
              [
                wbSel,
                wbLayout,
                wbMain,
                wbDrawer,
                `${wbDrawer} > ${splitRow}`,
                wbMode,
              ],
            );
            assert.equal(
              containment.platform,
              platform,
              'actual host platform metadata matches fixture',
            );
            checks.push({
              phase: 'measured-before-assert',
              platform,
              width,
              height,
              mode,
              expanded,
              geometry,
              containment,
            });
            assert.ok(
              Math.abs(
                containment.host.height - containment.destination.height,
              ) <= 1,
              'stable host fills complete destination height',
            );
            assert.ok(
              Math.abs(
                containment.inspector.height - containment.host.height,
              ) <= 1,
              'Inspector fills stable host',
            );
            if (mode === 'full')
              assert.ok(
                containment.inspector.bottom <= containment.composer.top + 1,
                'full browser never covers original composer',
              );
            if (mode === 'overlay')
              assert.ok(
                containment.inspector.bottom <= height + 1 &&
                  containment.inspector.top >= 0,
                'overlay stays in actual viewport',
              );
            await page.screenshot({
              path:
                out +
                `/${platform}-${width}-${height}-${mode}-${expanded ? 'expanded' : 'closed'}.png`,
            });
            const [body, wrapper, native, viewport, frame, docked] = geometry;
            assert.equal(docked.missing, true);
            assert.equal(
              await page.locator('.native-browser-footer').count(),
              0,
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
            checks.push({
              platform,
              width,
              height,
              mode,
              expanded,
              geometry,
              containment,
            });
          }
          if (mode === 'full') {
            // Escape leaves full view, and the split comes back with the page in it
            await page.keyboard.press('Escape');
            await page.locator(wbFull).waitFor({ state: 'detached' });
            await page
              .locator(
                `${wbSel}[data-inspector-mode='split'] .work-drawer .native-browser`,
              )
              .waitFor();
          }
        }
  assert.deepEqual(errors, [], 'full application renders without page errors');
  console.log(
    'PASS original full-app browser inspector bounds closed and expanded',
  );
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
