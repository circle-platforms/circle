import { launchTestBrowser } from './helpers/browser.mjs';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { countClass } from 'circle-design/components/count';
import { DRAWER_PARTS } from 'circle-design/components/drawer';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { WB_PARTS, wbClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const wbSel = sel(wbClass());
const wbHead = sel(WB_PARTS.head);
const wbHeadEnd = sel(WB_PARTS.headEnd);
const wbTitle = sel(WB_PARTS.title);
const wbTitleText = sel(WB_PARTS.titleText);
const wbDrawer = sel(WB_PARTS.drawer);
const wbOverview = sel(WB_PARTS.overview);
const wbModes = sel(WB_PARTS.modes);
const drawerView = sel(DRAWER_PARTS.view);
const overviewSep = sel(OVERVIEW_PARTS.sep);
const countSel = sel(countClass());

// The window as a whole in the preview: the top bar's icons, the overview beside the
// conversation and each mode of the drawer, in both themes, both languages and three window
// widths, with the conversation's draft kept through all of it. The screenshots are the
// appearance baselines' source.
const output =
  process.env.CIRCLE_UI_EVIDENCE || '/tmp/circle-workspace-shell-ui';
await mkdir(output, { recursive: true });
const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
  logLevel: 'error',
});
await server.listen();
let browser;
const receipts = [];
const layouts = [];
const MODES = [
  ['overview', '概览'],
  ['files', '文件'],
  ['changes', '改动'],
  ['browser', '浏览器'],
  ['subagents', '子代理'],
  ['terminal', '终端'],
];
// A mode's button by its name; a running count may follow it, after a comma.
const button = (page, kind, zh) =>
  page.getByRole('button', {
    name: new RegExp(
      zh
        ? `^${MODES.find(([name]) => name === kind)[1]} 面板(，|$)`
        : `^${kind} panel(, |$)`,
    ),
  });
async function actualTheme(page, theme) {
  await page.waitForFunction(
    (theme) => {
      const root = document.documentElement;
      const style = getComputedStyle(root);
      const channels = style.backgroundColor.match(/[\d.]+/g)?.map(Number);
      if (!channels || channels.length < 3 || channels[3] === 0) return false;
      const brightness =
        channels.slice(0, 3).reduce((sum, n) => sum + n, 0) / 3;
      return (
        root.dataset.theme === theme &&
        (theme === 'dark' ? brightness < 128 : brightness > 128)
      );
    },
    theme,
    { timeout: 5000 },
  );
  return page.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    token: getComputedStyle(document.documentElement)
      .getPropertyValue('--bg')
      .trim(),
  }));
}
// The column takes its width over a frame or two after a mode opens: a picture waits for it.
async function settled(page) {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const width = await page.evaluate(
      () =>
        new Promise(
          (resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() =>
                resolve(
                  document.querySelector(drawerSel)?.getBoundingClientRect()
                    .width ?? 0,
                ),
              ),
            ),
          drawerSel,
        ),
    );
    if (width === last) return;
    last = width;
  }
}
// Each mode in turn, with what makes it that mode, and a picture of it.
// The faces the system really drew a node's text in, as the browser reports them.
async function platformFonts(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
    const { nodeId } = await cdp.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
    // A family name can be the system's localized one (蘋方-簡 for PingFang SC); the
    // PostScript name is the same in every language.
    return fonts.map((font) => `${font.familyName} (${font.postScriptName})`);
  } finally {
    await cdp.detach();
  }
}
// The library's faces, bundled with the app (owner, 2026-12-09): IBM Plex Sans for Latin text and
// IBM Plex Sans SC for Chinese, the same on every desktop. The PostScript names say which file drew it.
const FACES = { latin: /\(IBMPlexSans[-)]/, chinese: /\(IBMPlexSansSC[-)]/ };
async function checkFaces(page, zh) {
  await page.evaluate(() => document.fonts.ready);
  const latin = await platformFonts(page, wbTitleText);
  assert.ok(
    latin.some((name) => FACES.latin.test(name)),
    `the title is in IBM Plex Sans: ${latin}`,
  );
  if (!zh) return;
  await page.evaluate((rootSel) => {
    for (const element of document.querySelectorAll(`${rootSel} *`))
      if (
        [...element.childNodes].some(
          (node) =>
            node.nodeType === 3 && /[\u4e00-\u9fff]/.test(node.textContent),
        )
      ) {
        element.setAttribute('data-face-probe', '');
        break;
      }
  });
  await page.evaluate(() => document.fonts.ready);
  const chinese = await platformFonts(page, '[data-face-probe]');
  assert.ok(
    chinese.some((name) => FACES.chinese.test(name)),
    `Chinese is in IBM Plex Sans SC: ${chinese}`,
  );
}
// The pictures show the conversation at its end. Two loads of the same page on the same
// runner sometimes left it 44px short of the end, the room under its last card, and then the
// pictures differed by that much; a person reading there sees the end.
async function atEnd(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        const box = document.querySelector('.transcript');
        if (!box) return resolve();
        let still = 0,
          frames = 0;
        const step = () => {
          box.scrollTo({ top: box.scrollHeight, behavior: 'instant' });
          requestAnimationFrame(() => {
            const end =
              box.scrollHeight - box.scrollTop - box.clientHeight <= 1;
            still = end ? still + 1 : 0;
            if (still >= 2 || ++frames > 60) resolve();
            else step();
          });
        };
        step();
      }),
  );
}
async function captureModes(page, locale, theme, width) {
  const zh = locale === 'zh';
  await atEnd(page);
  if (width === 1280) await checkFaces(page, zh);
  const titleGeometry = await page.locator(wbHead).evaluate(
    (node, { titleSel, headEndSel }) => ({
      titleRight: node.querySelector(titleSel).getBoundingClientRect().right,
      actionsLeft: node.querySelector(headEndSel).getBoundingClientRect().left,
    }),
    { titleSel: wbTitle, headEndSel: wbHeadEnd },
  );
  assert.ok(
    titleGeometry.titleRight <= titleGeometry.actionsLeft + 1,
    `the session title does not run under the top bar's icons at ${width}px`,
  );
  // Where the bar has room, the title is whole, and its tooltip has it in any case.
  const title = await page.locator(wbTitle).evaluate((node) => ({
    whole:
      node.querySelector('span').scrollWidth <=
      node.querySelector('span').clientWidth,
    tooltip: node.getAttribute('title'),
    text: node.querySelector('span').textContent,
  }));
  assert.equal(title.tooltip, title.text);
  if (width >= 1280)
    assert.ok(title.whole, `the session title is whole at ${width}px`);
  for (const [kind] of MODES) {
    // The overview may be on already, as it is by default where there is room.
    if (kind !== 'overview' || !(await page.locator(wbOverview).isVisible()))
      await button(page, kind, zh).click();
    if (kind === 'overview') {
      await page.locator('.overview-card').first().waitFor();
      assert.ok(
        (await page.locator('.overview-card').count()) >= 3,
        'the overview shows its cards',
      );
      // Pinned to the conversation, the overview has the conversation's background.
      const grounds = await page.evaluate(() => {
        const ground = (node) => {
          for (; node; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor;
            if (!/^rgba\(.*,\s*0\)$|^transparent$/.test(color)) return color;
          }
          return null;
        };
        return {
          overview: ground(document.querySelector('.overview')),
          conversation: ground(document.querySelector('.transcript')),
          sidebar: ground(document.querySelector('.sidebar')),
        };
      });
      assert.ok(grounds.overview, 'the overview has a background');
      assert.equal(
        grounds.overview,
        grounds.conversation,
        `the overview has the conversation's background at ${width}px`,
      );
      // The light conversation is white; in both themes the shared palette sets the
      // sidebar a shade off it.
      if (theme === 'light')
        assert.equal(grounds.conversation, 'rgb(255, 255, 255)');
      assert.notEqual(
        grounds.sidebar,
        grounds.conversation,
        'the sidebar is set off from the conversation',
      );
      // A card too narrow for a subagent's name, its task and its state keeps the state
      // whole: the task gives way, then the name.
      const agentRow = await page
        .locator('.overview-agent')
        .first()
        .evaluate((node) => ({
          card: node.closest('.overview-card').clientWidth,
          detail: node.querySelector('.overview-detail')
            ? getComputedStyle(node.querySelector('.overview-detail')).display
            : 'none',
          state:
            node.querySelector('[data-end-text]').scrollWidth <=
            node.querySelector('[data-end-text]').clientWidth,
        }));
      assert.ok(agentRow.state, `the subagent's state is whole at ${width}px`);
      if (agentRow.card <= 300)
        assert.equal(
          agentRow.detail,
          'none',
          'a narrow card leaves out the task',
        );
    } else {
      await page.locator('.work-drawer').waitFor({ state: 'visible' });
      // The drawer is on the light theme's white as well: the right-hand column's ground,
      // which the mode's panel leaves showing.
      if (theme === 'light')
        assert.equal(
          await page
            .locator('.inspector')
            .first()
            .evaluate((node) => {
              for (let at = node; at; at = at.parentElement) {
                const ground = getComputedStyle(at).backgroundColor;
                if (ground !== 'rgba(0, 0, 0, 0)') return ground;
              }
              return '';
            }),
          'rgb(255, 255, 255)',
          `the ${kind} drawer is on the white`,
        );
      assert.equal(
        await page.locator('.inspector-title').count(),
        0,
        `${kind}: no title bar over the drawer`,
      );
      const inspector = await page.locator('.inspector').evaluate((node) => ({
        width: node.clientWidth,
        scrollWidth: node.scrollWidth,
      }));
      assert.ok(
        inspector.scrollWidth <= inspector.width + 1,
        `${kind}: no horizontal overflow at ${width}px`,
      );
      if (kind === 'browser')
        assert.equal(
          await page
            .getByText(zh ? '未连接浏览器' : 'no browser attached', {
              exact: true,
            })
            .count(),
          1,
        );
      if (kind === 'changes') {
        await page.locator('.changes-list').waitFor();
        // The frame of a short difference ends with its last line: the room left below
        // stays empty, not inside a frame drawn down to the bottom of the drawer
        await page
          .locator(`${drawerView} .diff-block pre span`)
          .last()
          .waitFor();
        const blank = await page.evaluate((viewSel) => {
          const block = document.querySelector(`${viewSel} .diff-block`);
          const last = block.querySelector('pre').lastElementChild;
          return (
            block.getBoundingClientRect().bottom -
            last.getBoundingClientRect().bottom
          );
        }, drawerView);
        assert.ok(
          blank < 16,
          `changes: the frame runs ${blank}px past its last line at ${width}px`,
        );
      }
      if (kind === 'subagents')
        assert.ok(
          (await page.locator('.agent-row').count()) >= 1,
          'the subagent list has its rows',
        );
      if (kind === 'terminal') await page.locator('.term-tabbar').waitFor();
    }
    await settled(page);
    // The pointer leaves the button it last pressed, so no button looks pressed in the
    // picture but the ones that are.
    await page.mouse.move(0, 0);
    // Where the conversation stands in its picture, for a comparison that differs
    if (width === 1280 && kind === 'overview')
      layouts.push({
        locale,
        theme,
        width,
        layout: await page.evaluate(() => {
          const box = document.querySelector('.transcript');
          const column = document.querySelector('.transcript-column');
          const area = document.querySelector('.composer-area');
          const rect = (node) => {
            const r = node.getBoundingClientRect();
            return [Math.round(r.top), Math.round(r.height)];
          };
          return {
            top: box.scrollTop,
            height: box.scrollHeight,
            viewport: box.clientHeight,
            composer: area && rect(area),
            composerChildren: area
              ? [...area.children].map((n) => [n.className, ...rect(n)])
              : [],
            tail: [...column.children]
              .slice(-8)
              .map((n) => [n.className, ...rect(n)]),
          };
        }),
      });
    await page.screenshot({
      animations: 'disabled',
      path: `${output}/${locale}-${theme}-${width}-${kind}.png`,
    });
    // After its picture: a long difference fills the height left under the list and
    // scrolls there, inside its frame
    if (kind === 'changes') {
      const long = await page.evaluate((viewSel) => {
        const block = document.querySelector(`${viewSel} .diff-block`);
        const pre = block.querySelector('pre');
        const row = pre.lastElementChild;
        const added = Array.from({ length: 200 }, () => row.cloneNode(true));
        pre.append(...added);
        const area = document.querySelector(viewSel).getBoundingClientRect();
        const frame = block.getBoundingClientRect();
        const result = {
          fills: Math.abs(frame.bottom - area.bottom) < 2,
          scrolls: pre.scrollHeight > pre.clientHeight,
        };
        // The mode stays mounted: the next picture has the difference as it was
        for (const node of added) node.remove();
        return result;
      }, drawerView);
      assert.deepEqual(
        long,
        { fills: true, scrolls: true },
        `changes: a long difference scrolls in the height left at ${width}px`,
      );
    }
    // Pressing the button again closes what it opened; the overview stays, as it does.
    if (kind !== 'overview') await button(page, kind, zh).click();
  }
}
try {
  browser = await launchTestBrowser({
    headless: true,
    ...(process.env.CIRCLE_TEST_BROWSER_CHANNEL
      ? { channel: process.env.CIRCLE_TEST_BROWSER_CHANNEL }
      : {}),
  });
  for (const width of [290, 500, 1280])
    for (const theme of ['dark', 'light']) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await page.clock.setFixedTime(new Date('2026-10-16T00:00:00Z'));
      await page.addInitScript(() =>
        localStorage.setItem('circle.workbench.language', 'en'),
      );
      await page.goto(server.resolvedUrls.local[0] + '#/page/settings');
      // Change the mounted owner's settings. A second PreviewRuntime followed
      // by reload races the original conversation's pagehide persistence.
      await page.getByRole('radio', { name: theme, exact: true }).click();
      await actualTheme(page, theme);
      await page.goto(server.resolvedUrls.local[0] + '#/session/session1');
      await page
        .getByRole('textbox', { name: 'message', exact: true })
        .waitFor();
      const themeBefore = await actualTheme(page, theme);
      assert.equal(
        await page
          .locator(
            '.developer-workbench,.layout-toggle,.developer-dock,.workbench-mobile-tabs',
          )
          .count(),
        0,
      );
      // The top bar: the overview, a divider, then the modes in their order, with the
      // number of subagents and of background commands at work on their buttons.
      const bar = await page.locator(wbModes).evaluate(
        (node, { sepSel, badgeSel }) => ({
          names: [...node.children].map((item) =>
            item.matches(sepSel) ? '|' : item.getAttribute('aria-label'),
          ),
          badges: [...node.querySelectorAll(badgeSel)].map(
            (item) => item.textContent,
          ),
          // What they look like: a thin line in the border colour, and the design library's
          // count on the corner of its icon, filled in the information colour.
          divider: (() => {
            const item = node.querySelector(sepSel);
            const style = getComputedStyle(item);
            const box = item.getBoundingClientRect();
            return {
              width: Math.round(box.width),
              height: Math.round(box.height),
              painted: style.backgroundColor,
            };
          })(),
          pill: (() => {
            const item = node.querySelector(badgeSel);
            // The count fades between colours; a theme set after the first paint may still be
            // fading it, so read it settled.
            for (const animation of item.getAnimations()) animation.finish();
            const style = getComputedStyle(item);
            const box = item.getBoundingClientRect();
            const owner = item.parentElement.getBoundingClientRect();
            return {
              painted: style.backgroundColor,
              italic: style.fontStyle === 'italic',
              onCorner:
                box.right <= owner.right + 1 &&
                box.top <= owner.top + owner.height / 2,
            };
          })(),
          tokens: (() => {
            const probe = document.createElement('i');
            document.body.append(probe);
            probe.style.color = 'var(--border)';
            const border = getComputedStyle(probe).color;
            probe.style.color = 'var(--status-info)';
            const info = getComputedStyle(probe).color;
            probe.remove();
            return { border, info };
          })(),
        }),
        { sepSel: overviewSep, badgeSel: countSel },
      );
      // A running count is read after the button's name, as the design library's icon
      // button says.
      assert.deepEqual(bar.names, [
        'overview panel',
        '|',
        'files panel',
        'changes panel',
        'browser panel',
        'subagents panel, running a subagent',
        'background jobs panel, 1 job running',
        'terminal panel',
      ]);
      assert.deepEqual(bar.badges, ['1', '1']);
      if (width === 290) {
        const clipped = await page.locator(wbModes).evaluate((node) => {
          const bounds = node.getBoundingClientRect();
          return [...node.querySelectorAll(':scope > button')]
            .filter((item) => {
              const rect = item.getBoundingClientRect();
              return (
                rect.left < bounds.left - 1 || rect.right > bounds.right + 1
              );
            })
            .map((item) => item.getAttribute('aria-label'));
        });
        assert.deepEqual(
          clipped,
          [],
          'all drawer buttons fit in the narrow top bar',
        );
      }
      assert.deepEqual(
        { width: bar.divider.width, height: bar.divider.height },
        // The design library's separator between the overview and the modes
        { width: 1, height: 18 },
      );
      assert.equal(bar.divider.painted, bar.tokens.border);
      assert.deepEqual(bar.pill, {
        painted: bar.tokens.info,
        italic: false,
        onCorner: true,
      });
      const composer = page.locator('textarea[aria-label="message"]');
      const composerOwner = await composer.elementHandle();
      await composer.fill('Workspace shell preserved draft');
      await composer.evaluate((el) => el.setSelectionRange(4, 12));
      // A mode opens and closes with its button, and keeps what it holds while closed.
      await button(page, 'terminal', false).click();
      await page.locator('.term-tabbar').waitFor({ state: 'visible' });
      await button(page, 'terminal', false).click();
      assert.equal(
        await page.locator('.work-drawer').isVisible(),
        false,
        'a closed drawer is hidden',
      );
      assert.equal(
        await page.locator('.term-tabbar').count(),
        1,
        'closing the drawer keeps the terminal',
      );
      await composer.focus();
      await page.keyboard.press('ControlOrMeta+p');
      const search = page.getByRole('textbox', {
        name: 'global search',
        exact: true,
      });
      await search.fill('README.md');
      await search.press('Enter');
      await page.locator('.file-view').waitFor({ state: 'visible' });
      assert.equal(
        await composer.isVisible(),
        true,
        'the conversation stays rendered while the drawer shows the source',
      );
      assert.equal(await composer.count(), 1, 'the draft owner stays mounted');
      assert.equal(
        await page.locator('.work-drawer .file-view').count(),
        1,
        'the source belongs to the drawer',
      );
      assert.equal(
        await page.locator(wbSel).getAttribute('data-inspector-mode'),
        width >= 1050 ? 'split' : 'overlay',
      );
      await page
        .getByRole('button', { name: 'close file', exact: true })
        .click();
      assert.equal(
        await composer.inputValue(),
        'Workspace shell preserved draft',
      );
      assert.deepEqual(
        await composer.evaluate((el) => [el.selectionStart, el.selectionEnd]),
        [4, 12],
      );
      await button(page, 'changes', false).click();
      await page
        .locator('[data-drawer-mode="changes"]')
        .waitFor({ state: 'visible' });
      await settled(page);
      const geometry = await page.locator(wbDrawer).evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, width: r.width, right: r.right };
      });
      assert.ok(
        geometry.width > 250 && geometry.right <= width + 1,
        JSON.stringify(geometry),
      );
      if (width < 1050)
        assert.equal(
          await page
            .locator(`${wbSel}[data-inspector-mode='overlay'] ${wbDrawer}`)
            .count(),
          1,
        );
      assert.equal(
        await composer.inputValue(),
        'Workspace shell preserved draft',
      );
      // The list the changes mode was left on stays while another mode is used: a
      // subagent opened in the meantime is not something to show here.
      const scope = (name) =>
        page
          .locator('[data-drawer-mode="changes"]')
          .getByRole('button', { name, exact: true });
      await scope('all uncommitted').click();
      await scope('this session').click();
      assert.equal(
        await scope('this session').getAttribute('aria-pressed'),
        'true',
      );
      await button(page, 'subagents', false).click();
      await page.locator('.agent-row').first().click();
      await page.locator('.agent-detail').waitFor();
      await page
        .getByRole('button', { name: 'close subagent', exact: true })
        .click();
      await page.locator('.agent-detail').waitFor({ state: 'detached' });
      await button(page, 'changes', false).click();
      await page
        .locator('[data-drawer-mode="changes"]')
        .waitFor({ state: 'visible' });
      assert.equal(
        await scope('this session').getAttribute('aria-pressed'),
        'true',
        `opening a subagent leaves the changes mode on this session (${width}px)`,
      );
      // What is meant for the changes mode still reaches it: a file of the overview's
      // outputs opens there, chosen, in the list that has it.
      if (width >= 1050) {
        await scope('all uncommitted').click();
        await button(page, 'changes', false).click();
        await page
          .locator('section.overview-card[aria-labelledby="overview-outputs"]')
          .locator('.overview-row')
          .filter({ hasText: 'connection.ts' })
          .click();
        await page
          .locator('[data-drawer-mode="changes"]')
          .waitFor({ state: 'visible' });
        assert.equal(
          await page
            .locator('.changes-row[aria-current="true"]')
            .getAttribute('title'),
          'src/connection.ts',
        );
        // The mode takes the file it was sent in an effect after it shows, so the list that
        // has it is waited for rather than read at once (the file may be the first row of
        // either list, so the row above can already be the chosen one).
        await page
          .locator('[data-drawer-mode="changes"]')
          .getByRole('button', {
            name: 'this session',
            exact: true,
            pressed: true,
          })
          .waitFor();
      }
      await button(page, 'changes', false).click();
      await captureModes(page, 'en', theme, width);
      await page.evaluate(async () => {
        const { setLanguage } = await import('/src/i18n/index.ts');
        setLanguage('zh-CN');
      });
      assert.equal(
        await page.locator('.composer textarea').inputValue(),
        'Workspace shell preserved draft',
      );
      const themeAfter = await actualTheme(page, theme);
      assert.equal(
        await composerOwner.evaluate((el) => el.isConnected),
        true,
        'a change of language keeps the composer',
      );
      assert.equal(
        themeAfter.token,
        themeBefore.token,
        'a change of language keeps the palette',
      );
      await captureModes(page, 'zh', theme, width);
      assert.deepEqual(errors, []);
      receipts.push({
        theme,
        width,
        geometry,
        themeVerified: true,
        passed: true,
      });
      await page.close();
    }
  await writeFile(
    `${output}/receipt.json`,
    JSON.stringify({ native: false, receipts, layouts }, null, 2),
  );
  console.log(JSON.stringify({ passed: true, receipts, output }));
} finally {
  await browser?.close();
  await server.close();
}
