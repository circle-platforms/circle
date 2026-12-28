import assert from 'node:assert/strict';
import { DRAWER_PARTS } from 'circle-design/components/drawer';
import { createServer } from 'vite';
import { launchTestBrowser } from './helpers/browser.mjs';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertRenderedTerminalMatch } from '../../desktop/test/helpers/native-terminal-rendered-match.mjs';
import {
  chooseTerminalMenu,
  openTerminalFind,
  openTerminalMode,
} from './helpers/terminal-mode.mjs';
const output = process.env.CIRCLE_TERMINAL_SEARCH_EVIDENCE;
if (output) await mkdir(output, { recursive: true });
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0 },
});
const checks = [];
const until = async (condition, description) => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error('timed out: ' + description);
};
let browser;
try {
  await server.listen();
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  const page = await browser.newPage({
    viewport: { width: 1200, height: 800 },
  });
  // Every wait here is for a condition; a loaded machine needs more than 3 s.
  page.setDefaultTimeout(10_000);
  const errors = [];
  await page.addInitScript(() => {
    window.__terminalErrors = [];
    window.addEventListener('error', (event) =>
      window.__terminalErrors.push(event.message),
    );
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  for (const profile of [
    { name: 'standalone-light', embedded: false, theme: 'light', width: 1200 },
    { name: 'drawer-light', embedded: true, theme: 'light', width: 420 },
    { name: 'drawer-dark', embedded: true, theme: 'dark', width: 420 },
  ])
    for (const scenario of [
      'search waits for real xterm parsed output',
      'new query supersedes pending search',
      'session switch rejects old search',
      'unmount safely discards pending search',
    ]) {
      try {
        await page.setViewportSize({ width: profile.width, height: 800 });
        await page.goto(
          server.resolvedUrls.local[0] +
            'test/native-terminal-search-ui.html?' +
            new URLSearchParams({
              embedded: String(profile.embedded),
              theme: profile.theme,
              timing: !profile.embedded
                ? 'off'
                : profile.theme === 'dark'
                  ? 'throw'
                  : 'record',
            }),
        );
        if (profile.embedded) {
          await openTerminalMode(page);
          // A repeated request must not close the toggle-based drawer mode.
          await openTerminalMode(page);
          assert.equal(
            await page
              .getByRole('button', { name: 'terminal panel', exact: true })
              .getAttribute('aria-pressed'),
            'true',
          );
        }
        // Find opens on demand from the terminal's ⋮ menu.
        const find = await openTerminalFind(page, page);
        await page.waitForFunction(
          () => window.__terminalFixture.requests() > 0,
        );
        await find.fill('CIRCLE_TERMINAL_LINE_0001_中文');
        await find.press('Enter');
        if (scenario.startsWith('new query')) {
          await find.fill('NO_SUCH_MATCH');
          await find.press('Enter');
        } else if (scenario.startsWith('session')) {
          await page.evaluate(() => window.__terminalFixture.switchSession());
          // Both sessions name their terminal alike: wait for session B's own,
          // and for the render that shows it to settle, so the search below
          // targets it rather than being discarded with A's.
          await page.locator('#terminal-B-terminal:not([hidden])').waitFor();
          await page.evaluate(
            () =>
              new Promise((done) =>
                requestAnimationFrame(() => setTimeout(done, 0)),
              ),
          );
          await find.fill('NO_SUCH_MATCH');
          await find.press('Enter');
        } else if (scenario.startsWith('unmount'))
          await page.evaluate(() => window.__terminalFixture.unmount());
        await page.evaluate(() => window.__terminalFixture.release());
        if (scenario.startsWith('search waits')) {
          await page.waitForFunction(
            () =>
              document.querySelector('.xterm-selection')?.children.length > 0,
          );
          await find.press('Escape');
          await page.keyboard.press('Meta+c');
          await page.waitForFunction(
            () =>
              window.__terminalFixture.copied() ===
              window.__terminalFixture.lines[0],
          );
          assert.equal(
            await page.getByText('no matches', { exact: true }).isVisible(),
            false,
          );
          await chooseTerminalMenu(page, 'copy complete output');
          await page.waitForFunction(() =>
            window.__terminalFixture
              .copied()
              .includes(window.__terminalFixture.lines[599]),
          );
          assert.deepEqual(
            (await page.evaluate(() => window.__terminalFixture.copied()))
              .trim()
              .split(/\r?\n/),
            await page.evaluate(() => window.__terminalFixture.lines),
          );
          if (profile.embedded) {
            const input = await page
              .locator('.xterm-helper-textarea')
              .elementHandle();
            await page
              .getByRole('button', { name: 'terminal panel', exact: true })
              .click();
            await openTerminalMode(page);
            assert.equal(
              await input.evaluate(
                (element) =>
                  element.isConnected &&
                  element === document.querySelector('.xterm-helper-textarea'),
              ),
              true,
              'closing the drawer mode must preserve the mounted terminal',
            );
            assert.equal(
              await page
                .locator('.native-terminal')
                .evaluate(
                  (element, modeClass) => element.classList.contains(modeClass),
                  DRAWER_PARTS.mode,
                ),
              true,
              'the terminal fills the drawer as every mode does',
            );
            assert.equal(
              await page
                .locator('.native-terminal')
                .getByRole('heading')
                .count(),
              0,
              'the drawer mode has no title of its own',
            );
            assert.equal(
              await page
                .locator('.native-terminal')
                .evaluate(
                  (element) => element.scrollWidth <= element.clientWidth,
                ),
              true,
              'a narrow drawer must not introduce horizontal page overflow',
            );
            // The terminals are tabs of one row; the one in front is selected.
            const tab = page.locator(
              '.native-terminal .term-tabs[role="tablist"] .term-tab.on [role="tab"][aria-selected="true"]',
            );
            assert.equal(await tab.count(), 1);
            assert.equal((await tab.textContent()).trim(), 'terminal 1');
            // A shell at rest has no dot; its state is in its tooltip.
            assert.equal(await tab.getAttribute('title'), '/fixture · running');
            assert.equal(await tab.locator('.term-dot').count(), 0);
            await page.waitForFunction(() =>
              window.__terminalTimings.some(
                (record) => record.phase === 'write-frame',
              ),
            );
            const timings = await page.evaluate(() => window.__terminalTimings);
            for (const record of timings) {
              assert.ok(
                Object.keys(record).every((key) =>
                  [
                    'terminalId',
                    'phase',
                    'at',
                    'cursor',
                    'afterSequence',
                    'eventSequence',
                    'viewInstanceId',
                    'visibilityEpoch',
                  ].includes(key),
                ),
                'timing records must never include terminal text',
              );
              assert.ok(Number.isSafeInteger(record.at));
            }
            for (const phase of [
              'replay-request',
              'replay-response',
              'write-enqueued',
              'write-parsed',
              'write-frame',
            ])
              assert.ok(
                timings.some((record) => record.phase === phase),
                'actual replay/parser/frame timing: ' + phase,
              );
            const response = timings.find(
              (record) =>
                record.phase === 'replay-response' &&
                record.afterSequence === 0,
            );
            assert.equal(
              response.cursor,
              1,
              'product replay timing carries the exact returned cursor',
            );
            assert.ok(
              timings.find((record) => record.phase === 'write-frame').at >=
                timings.find((record) => record.phase === 'write-parsed').at,
            );
          } else {
            assert.deepEqual(
              await page.evaluate(() => window.__terminalTimings),
              [],
              'ordinary terminal use installs no timing observer',
            );
          }
          if (output)
            await page.screenshot({
              path: join(output, profile.name + '.png'),
            });
        } else if (!scenario.startsWith('unmount')) {
          await page.waitForFunction(() =>
            [...document.querySelectorAll('.xterm-accessibility-tree')].some(
              (node) => node.textContent.includes('0600_中文'),
            ),
          );
          await page.getByText('no matches', { exact: true }).waitFor();
        } else
          await page
            .getByRole('region', { name: 'interactive terminal' })
            .waitFor({ state: 'detached' });
        assert.deepEqual(
          errors,
          [],
          'pending search must not throw after identity changes',
        );
        assert.deepEqual(
          await page.evaluate(() => window.__terminalErrors),
          [],
          'terminal resizing must not produce unhandled browser errors',
        );
        checks.push({ profile: profile.name, scenario, status: 'passed' });
      } catch (error) {
        checks.push({
          profile: profile.name,
          scenario,
          status: 'failed',
          error: String(error),
        });
        if (output)
          await page.screenshot({
            path: join(output, `failure-${checks.length}.png`),
          });
      }
    }
  // A search pins the current log end: output produced later does not change
  // that result. Reproduce the ordering that can make a one-shot test stale.
  await page.goto(
    server.resolvedUrls.local[0] +
      'test/native-terminal-search-ui.html?embedded=true&late=true&timing=record',
  );
  await openTerminalMode(page);
  const lateFind = await openTerminalFind(page, page);
  await page.waitForFunction(() => window.__terminalFixture.requests() > 0);
  await lateFind.fill('CIRCLE_TERMINAL_LINE_0001_中文');
  await lateFind.press('Enter');
  await page.getByText('no matches', { exact: true }).waitFor();
  await page.evaluate(() => window.__terminalFixture.release());
  // Reopening the same mounted drawer wakes its replay after the late output.
  await page
    .getByRole('button', { name: 'terminal panel', exact: true })
    .click();
  await openTerminalMode(page);
  await page.waitForFunction(() =>
    window.__terminalTimings.some(
      (record) => record.phase === 'write-parsed' && record.eventSequence === 2,
    ),
  );
  assert.equal(
    await page.getByText('no matches', { exact: true }).isVisible(),
    true,
  );
  await lateFind.press('Enter');
  await page.waitForFunction(
    () => document.querySelector('.xterm-selection')?.children.length > 0,
  );
  checks.push({
    profile: 'drawer',
    scenario: 'late output after search',
    status: 'passed',
  });

  // What one replay brings is written in one go: a wait after each piece would leave the
  // screen behind a program that prints fast. And what is on it is not written again, also
  // when the log misses an event after that.
  await page.goto(
    server.resolvedUrls.local[0] +
      'test/native-terminal-search-ui.html?embedded=true&late=true&gap=true&timing=record',
  );
  await page.evaluate(() => window.__terminalFixture.release());
  await openTerminalMode(page);
  const missing = page.getByText('terminal output has a sequence gap');
  await missing.waitFor();
  const written = () =>
    page.evaluate(() =>
      window.__terminalTimings
        .filter((record) => /^write-(enqueued|parsed)$/.test(record.phase))
        .map((record) => `${record.phase} ${record.eventSequence}`),
    );
  const once = [
    'write-enqueued 1',
    'write-enqueued 2',
    'write-parsed 1',
    'write-parsed 2',
  ];
  assert.deepEqual(await written(), once);
  for (let i = 0; i < 2; i++) {
    const before = await page.evaluate(() =>
      window.__terminalFixture.requests(),
    );
    await page
      .getByRole('button', { name: 'terminal panel', exact: true })
      .click();
    await openTerminalMode(page);
    await page.waitForFunction(
      (before) => window.__terminalFixture.requests() > before,
      before,
    );
  }
  await missing.waitFor();
  assert.deepEqual(await written(), once);
  checks.push({
    profile: 'drawer',
    scenario: 'a page of the log is written in one go and once',
    status: 'passed',
  });

  // The journey helper must wait for the same terminal's durable output before
  // searching. Split the match across colored, paginated replay events.
  await page.goto(
    server.resolvedUrls.local[0] +
      'test/native-terminal-search-ui.html?embedded=true&late=true&timing=record',
  );
  await openTerminalMode(page);
  const panel = page.locator('.native-terminal:visible');
  const surface = panel.locator('#terminal-A-terminal:visible');
  await surface.waitFor();
  const cursors = [];
  let completed = false;
  const match = assertRenderedTerminalMatch({
    panel,
    surface,
    text: 'CIRCLE_TERMINAL_LINE_0001_中文',
    until,
    terminalId: 'A-terminal',
    replay: async (afterSequence) => {
      cursors.push(afterSequence);
      const reply = await page.evaluate(
        (afterSequence) =>
          window.circleDesktop.runtimeCommand({
            id: crypto.randomUUID(),
            name: 'workspace-service',
            sessionId: 'A',
            payload: {
              service: 'terminal',
              method: 'replay',
              params: { id: 'A-terminal', afterSequence, limit: 1 },
            },
          }),
        afterSequence,
      );
      assert.equal(reply.ok, true);
      return reply.data;
    },
  }).then((value) => {
    completed = true;
    return value;
  });
  await until(() => cursors.length > 0, 'the empty terminal log is observed');
  assert.equal(completed, false);
  assert.equal(
    await panel
      .getByRole('textbox', { name: 'find in terminal', exact: true })
      .isVisible(),
    false,
    'the rendered search must not start before the echo reaches the log',
  );
  await page.evaluate(() => window.__terminalFixture.release());
  const matchEvidence = await match;
  assert.equal(matchEvidence.missingTextRejected, true);
  assert.ok(matchEvidence.selectionRectangles.length > 0);
  assert.ok(cursors.includes(1), 'the original log is followed across pages');
  checks.push({
    profile: 'drawer',
    scenario: 'wait for paginated late echo',
    status: 'passed',
  });

  for (const reason of ['exit 1', 'kernel rejected termination']) {
    await page.goto(
      server.resolvedUrls.local[0] +
        'test/native-terminal-search-ui.html?' +
        new URLSearchParams({ status: 'exited', reason, timing: 'off' }),
    );
    // An ended terminal says so in a quiet line under its tabs.
    const footer = page.locator('.native-terminal-exit[role="status"]');
    await footer.waitFor();
    assert.equal(
      await footer.textContent(),
      reason === 'exit 1' ? 'exited (code 1)' : 'exited (code 1) · ' + reason,
      'identical terminal exit reasons appear once while distinct details remain visible',
    );
    // Its tooltip says where it ran and, when known, its process ids.
    assert.equal(await footer.getAttribute('title'), '/fixture');
    // A shell that ended can be started again from its screen as well.
    await page.getByText('press enter to restart', { exact: true }).waitFor();
    checks.push({
      profile: 'footer',
      scenario: 'exit reason ' + reason,
      status: 'passed',
    });
  }
  // A shell whose terminal failed keeps the failure in view, beside the restart.
  await page.goto(
    server.resolvedUrls.local[0] +
      'test/native-terminal-search-ui.html?' +
      new URLSearchParams({
        error: 'terminal transport failed (EIO): read EIO',
        reason: 'terminal transport failed (EIO): read EIO',
        timing: 'off',
      }),
  );
  await page.locator('.native-terminal-exit[role="status"]').waitFor();
  assert.equal(
    await page.locator('.native-terminal-error[role="alert"]').textContent(),
    'terminal transport failed (EIO): read EIO',
  );
  await page.getByRole('button', { name: 'restart', exact: true }).waitFor();
  checks.push({ profile: 'footer', scenario: 'failure', status: 'passed' });
  await page.goto(
    server.resolvedUrls.local[0] +
      'test/native-terminal-search-ui.html?embedded=true&timing=record',
  );
  await openTerminalMode(page);
  await page.waitForFunction(() => window.__terminalFixture.requests() > 0);
  await page
    .getByRole('button', { name: 'terminal panel', exact: true })
    .click();
  await page.waitForFunction(
    () => window.__terminalTimings.at(-1)?.phase === 'view-inactive',
  );
  await page.evaluate(() => window.__terminalFixture.release());
  await page.waitForFunction(() =>
    window.__terminalTimings.some((record) => record.phase === 'write-parsed'),
  );
  const hiddenParse = await page.evaluate(() =>
    window.__terminalTimings.find((record) => record.phase === 'write-parsed'),
  );
  const inactive = await page.evaluate(() =>
    window.__terminalTimings.findLast(
      (record) => record.phase === 'view-inactive',
    ),
  );
  assert.equal(
    hiddenParse.visibilityEpoch,
    inactive.visibilityEpoch,
    'an already requested replay may finish while its actual view is hidden',
  );
  await openTerminalMode(page);
  // Find opens on demand with the find shortcut from inside the terminal.
  await page.locator('.xterm-helper-textarea:visible').first().focus();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+f' : 'Control+f',
  );
  const find = page.getByRole('textbox', {
    name: 'find in terminal',
    exact: true,
  });
  await page.waitForFunction(
    () =>
      document.activeElement?.getAttribute('aria-label') === 'find in terminal',
  );
  await find.fill('CIRCLE_TERMINAL_LINE_0001_中文');
  await find.press('Enter');
  await page.waitForFunction(
    () => document.querySelector('.xterm-selection')?.children.length > 0,
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const revealed = await page.evaluate(() => window.__terminalTimings);
  const active = revealed.findLast((record) => record.phase === 'view-active');
  assert.equal(
    active.viewInstanceId,
    hiddenParse.viewInstanceId,
    'hide/reveal retains the same view instance',
  );
  assert.ok(active.visibilityEpoch > hiddenParse.visibilityEpoch);
  assert.equal(
    revealed.some(
      (record) =>
        record.phase === 'write-frame' &&
        record.eventSequence === hiddenParse.eventSequence,
    ),
    false,
    'hidden parser completion must not masquerade as a visible frame after reveal',
  );
  await chooseTerminalMenu(page, 'copy complete output');
  await page.waitForFunction(() =>
    window.__terminalFixture.copied().includes('0600_中文'),
  );
  assert.deepEqual(
    (await page.evaluate(() => window.__terminalFixture.copied()))
      .trim()
      .split(/\r?\n/),
    await page.evaluate(() => window.__terminalFixture.lines),
    'qualifying timing metadata never drops actual hidden terminal output',
  );
  await page.evaluate(() => window.__terminalFixture.unmount());
  await page
    .getByRole('region', { name: 'interactive terminal' })
    .waitFor({ state: 'detached' });
  await page.evaluate(() => window.__terminalFixture.remount());
  await page.waitForFunction(() =>
    window.__terminalTimings.some(
      (record) =>
        record.phase === 'view-active' &&
        record.viewInstanceId !==
          window.__terminalTimings.find((item) => item.phase === 'view-active')
            .viewInstanceId,
    ),
  );
  const instances = await page.evaluate(() => [
    ...new Set(
      window.__terminalTimings
        .filter((record) => record.phase === 'view-active')
        .map((record) => record.viewInstanceId),
    ),
  ]);
  assert.equal(
    instances.length,
    2,
    'remounting the same terminal identity must not reuse a visibility epoch namespace',
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__terminalErrors), []);
  checks.push({
    profile: 'visibility',
    scenario:
      'hidden parse, real reveal, complete copy and remount retain honest frame attribution',
    status: 'passed',
  });
} finally {
  await browser?.close();
  await server.close();
  if (output)
    await writeFile(
      join(output, 'receipt.json'),
      JSON.stringify(
        {
          kind: 'actual React NativeTerminal and xterm SearchAddon with controlled replay transport',
          checks,
        },
        null,
        2,
      ),
    );
}
assert.equal(
  checks.filter((item) => item.status === 'failed').length,
  0,
  JSON.stringify(checks),
);
console.log('PASS native terminal search UI scenarios');
