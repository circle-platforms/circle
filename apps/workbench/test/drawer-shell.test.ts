import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RuntimeProvider } from '../src/app/context.tsx';
import { PreviewRuntime } from '../src/model/state.ts';
import { Overview } from '../src/features/Overview.tsx';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'vite';
import { warmModules, workbenchCleanup } from './helpers/workbench-server.ts';
import { chromium } from 'playwright';
import { launchTestBrowser } from './helpers/browser.mjs';
import { fileURLToPath } from 'node:url';
import { testBrowserOptions } from './helpers/test-browser.ts';
import { DRAWER_PARTS } from 'circle-design/components/drawer';
import { splitSideClass } from 'circle-design/components/split-pane';
import { TREE_PARTS } from 'circle-design/components/tree-view';
import { wbClass } from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const drawerView = sel(DRAWER_PARTS.view);
const drawerSplit = sel(DRAWER_PARTS.split);
const drawerFile = sel(DRAWER_PARTS.file);
const drawerFileIndex = sel(DRAWER_PARTS.fileIndex);
const splitSideAlone = sel(splitSideClass({ alone: true }));
const treeName = sel(TREE_PARTS.name);
const treeDir = sel(TREE_PARTS.dir);
const wbSel = sel(wbClass());

const browserOptions = testBrowserOptions(chromium.executablePath());
test(
  'drawer modes retain the actual document, local index and conversation draft',
  {
    skip: browserOptions ? false : 'no supported test browser is installed',
  },
  async (t) => {
    const cleanup = workbenchCleanup(t);
    const server = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
      logLevel: 'error',
    });
    cleanup(() => server.close());
    await server.listen();
    // The 10 s limits below are for the interface, not Vite's first compile.
    await warmModules(server);
    const browser = await launchTestBrowser({
      ...browserOptions,
      headless: true,
    });
    cleanup(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1520, height: 980 },
      locale: 'en-US',
    });
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    // Loading the window's 200 modules is setup too: on a busy Intel runner it
    // passed 10 s with nothing left to compile (#185). The composer appearing is
    // the interface's first step.
    await page.goto(server.resolvedUrls!.local[0]!, { timeout: 0 });
    const composer = page.locator('.composer textarea');
    await composer.waitFor({ timeout: 0 });
    await composer.fill('draft retained while reading a source document');
    await page
      .getByRole('button', { name: 'files panel', exact: true })
      .click();
    const index = page.locator('[data-context-index-resource="files"]');
    const filter = index.getByRole('textbox');
    // With no file open the tree is the whole drawer, and there is no title above it.
    assert.equal(
      await page
        .locator(`[data-drawer-mode="files"] ${splitSideAlone}`)
        .count(),
      1,
    );
    assert.equal(await page.locator('.inspector-title').count(), 0);
    await filter.fill('connection');
    await index.getByRole('treeitem', { name: /connection.ts/ }).click();
    const editor = page.locator(
      `[data-drawer-mode="files"] ${drawerFile} .native-code-editor`,
    );
    // The first document opens the lazy FileViewer and Monaco's 129 modules (~22 MB)
    // plus its worker: like page.goto, that first cold evaluation is setup (#185, #413).
    await editor.waitFor({ timeout: 0 });
    const editorNode = await editor.elementHandle();
    assert.equal(
      await composer.inputValue(),
      'draft retained while reading a source document',
    );
    // The file opens beside the tree, which keeps its filter.
    assert.equal(
      await page
        .locator(`[data-drawer-mode="files"] ${drawerFileIndex}`)
        .count(),
      1,
    );
    // The drawer widens for the file, and there is room for both.
    await index.waitFor({ state: 'visible' });
    assert.equal(await filter.inputValue(), 'connection');
    assert.equal(
      await page.locator('.drawer-document-header').count(),
      0,
      'the file title is not repeated above the document',
    );
    assert.equal(
      await index.locator('.panel-header-name').count(),
      0,
      'there is no index heading to overlay the document',
    );
    assert.equal(
      await index.locator('.panel-header-actions').count(),
      0,
      'the filter is the only search in the index',
    );

    // Another mode and back: the same editor, the same filter, the same draft.
    await page
      .getByRole('button', { name: 'changes panel', exact: true })
      .click();
    assert.equal(
      await page.locator('[data-drawer-mode="changes"]').isVisible(),
      true,
    );
    // All uncommitted, in an 800px window: the diff fills the drawer, not a short band.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page
      .getByRole('button', { name: 'all uncommitted', exact: true })
      .click();
    await page.locator(drawerView).waitFor();
    const filled = await page.evaluate((viewSel) => {
      const diff = document.querySelector(viewSel);
      const drawer = document.querySelector('.work-drawer');
      const pre = diff?.querySelector('pre');
      if (!(diff instanceof HTMLElement) || !(drawer instanceof HTMLElement))
        return null;
      const diffBox = diff.getBoundingClientRect();
      const drawerBox = drawer.getBoundingClientRect();
      return {
        gap: drawerBox.bottom - diffBox.bottom,
        diffHeight: diffBox.height,
        maxHeight: pre ? getComputedStyle(pre).maxHeight : 'none',
      };
    }, drawerView);
    assert.ok(filled, 'the changes diff is on screen');
    assert.ok(
      filled.gap < 32,
      `the diff stopped ${filled.gap}px above the drawer`,
    );
    assert.ok(
      filled.diffHeight > 300,
      `the diff area is only ${filled.diffHeight}px`,
    );
    assert.equal(filled.maxHeight, 'none');
    // The design library's split: the list over the difference in a drawer narrower than
    // 560 pixels, and beside it, as tall as it, in one as wide or wider.
    const split = () =>
      page.evaluate(
        ({ viewSel, splitSel }) => {
          const list = document
            .querySelector('.changes-list')!
            .getBoundingClientRect();
          const view = document.querySelector(viewSel)!.getBoundingClientRect();
          return {
            mode: document
              .querySelector(splitSel)!
              .parentElement!.getBoundingClientRect().width,
            beside:
              list.right <= view.left + 1 && Math.abs(list.top - view.top) < 1,
            over: list.bottom <= view.top + 1,
            width: list.width,
            height: list.height,
            viewHeight: view.height,
          };
        },
        { viewSel: drawerView, splitSel: drawerSplit },
      );
    const stacked = await split();
    assert.ok(stacked.mode < 560, `the drawer opens ${stacked.mode}px wide`);
    assert.equal(stacked.over, true, 'a narrow drawer has the list over it');
    // A changed file's folder after its name (the library's tree dir) is in the row's own
    // type, as the name is: the library sets no size of its own on it
    const folders = await page.evaluate(
      ({ nameSel, dirSel }) =>
        [...document.querySelectorAll('.changes-row')].flatMap((row) => {
          const name = row.querySelector(nameSel);
          const folder = row.querySelector(dirSel);
          if (!name || !folder) return [];
          const [a, b] = [getComputedStyle(name), getComputedStyle(folder)];
          return [
            {
              folder: folder.textContent,
              name: `${a.fontSize}/${a.lineHeight}`,
              dir: `${b.fontSize}/${b.lineHeight}`,
            },
          ];
        }),
      { nameSel: treeName, dirSel: treeDir },
    );
    assert.ok(folders.length > 0, 'a changed file is listed with its folder');
    for (const { folder, name, dir } of folders)
      assert.equal(dir, name, `the folder ${folder} is in the name's type`);
    const handle = page.getByRole('separator', { name: 'resize drawer' });
    await handle.focus();
    await page.keyboard.press('End');
    await page.waitForFunction(
      (splitSel) =>
        document.querySelector(splitSel)!.parentElement!.getBoundingClientRect()
          .width >= 560,
      drawerSplit,
    );
    const beside = await split();
    assert.equal(beside.beside, true, `the list beside it at ${beside.mode}px`);
    assert.ok(
      Math.abs(beside.width - Math.min(240, beside.mode * 0.38)) < 1,
      `the list is ${beside.width}px wide in a ${beside.mode}px drawer`,
    );
    assert.ok(
      Math.abs(beside.height - beside.viewHeight) < 1,
      'the list is as tall as the difference beside it',
    );
    // Only the split turns: the mode's bar stays over it in whatever container holds the
    // mode, as the library's window frame (ch-wb) is one
    const barOver = await page.evaluate((splitSel) => {
      const drawer = document.querySelector<HTMLElement>('.work-drawer')!;
      drawer.style.containerType = 'inline-size';
      const bar = document
        .querySelector('[data-drawer-mode="changes"] > header')!
        .getBoundingClientRect();
      const split = document.querySelector(splitSel)!.getBoundingClientRect();
      drawer.style.containerType = '';
      return bar.bottom <= split.top + 1 && bar.width > split.width - 1;
    }, drawerSplit);
    assert.equal(barOver, true, 'the bar stays over the list and difference');
    await page.keyboard.press('Home');
    await page.setViewportSize({ width: 1520, height: 980 });
    await page
      .getByRole('button', { name: 'files panel', exact: true })
      .click();
    assert.equal(
      await editor.evaluate((node, previous) => node === previous, editorNode),
      true,
    );
    assert.equal(await filter.inputValue(), 'connection');
    assert.equal(
      await composer.inputValue(),
      'draft retained while reading a source document',
    );
    await filter.fill('');
    const selectedFile = index.getByRole('treeitem', {
      name: /connection.ts/,
    });
    await selectedFile.waitFor({ state: 'visible' });
    assert.equal(
      await selectedFile.getAttribute('aria-selected'),
      'true',
      'clearing the filter reveals the actual open file',
    );
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate(async (theme) => {
        const themeModule = '/src/theme.ts';
        const { applyTheme } = await import(themeModule);
        applyTheme(theme);
      }, theme);
      await page.setViewportSize({ width: 1000, height: 720 });
      const box = await composer.boundingBox();
      assert.ok(
        box && box.y >= 0 && box.y + box.height <= 720,
        `${theme} composer remains in bounds`,
      );
      assert.equal(
        await editor.evaluate(
          (node, previous) => node === previous,
          editorNode,
        ),
        true,
      );
      assert.equal(
        await composer.inputValue(),
        'draft retained while reading a source document',
      );
    }
    await page.setViewportSize({ width: 500, height: 720 });
    await page.waitForFunction(
      (rootSel) =>
        document.querySelector<HTMLElement>(rootSel)?.dataset.inspectorMode ===
        'closed',
      wbSel,
    );
    if (!(await page.locator('.work-drawer').isVisible()))
      await page
        .getByRole('button', { name: 'files panel', exact: true })
        .click();
    await page.getByRole('button', { name: 'close file', exact: true }).click();
    assert.equal(await page.locator('.work-drawer').isVisible(), false);
    assert.equal(await composer.isVisible(), true);
    assert.equal(
      await composer.inputValue(),
      'draft retained while reading a source document',
    );
    assert.deepEqual(errors, []);
  },
);

test(
  'the files, changes and subagents modes keep one grid, and the files mode offers only its tree',
  {
    skip: browserOptions ? false : 'no supported test browser is installed',
  },
  async (t) => {
    const cleanup = workbenchCleanup(t);
    const server = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
      logLevel: 'error',
    });
    cleanup(() => server.close());
    await server.listen();
    await warmModules(server);
    const browser = await launchTestBrowser({
      ...browserOptions,
      headless: true,
    });
    cleanup(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1520, height: 980 },
      locale: 'en-US',
    });
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(server.resolvedUrls!.local[0]!, { timeout: 0 });
    await page.locator('.composer textarea').waitFor({ timeout: 0 });
    // Where things sit in the open mode, in pixels from the drawer's left edge.
    const grid = (spec: {
      bar?: string;
      control?: string;
      row: string;
      content: string;
    }) =>
      // A script as text: the test runner's transform adds helpers to functions that a
      // browser page does not have.
      page.evaluate(`(() => {
        const spec = ${JSON.stringify(spec)};
        const shown = (selector) =>
          [...document.querySelectorAll(selector)].find(
            (node) => node.getClientRects().length > 0,
          );
        const drawer = shown('.work-drawer');
        const row = shown(spec.row);
        if (!drawer || !row) return null;
        const edge = drawer.getBoundingClientRect().left;
        const left = (node) =>
          node ? Math.round(node.getBoundingClientRect().left - edge) : null;
        return {
          bar: spec.bar
            ? Math.round(shown(spec.bar)?.getBoundingClientRect().height ?? 0)
            : undefined,
          control: spec.control ? left(shown(spec.control)) : undefined,
          row: left(row),
          content: left(row.querySelector(spec.content)),
        };
      })()`);
    // A toolbar row of 44px; what is in it and the row's own content 16px in; a row's
    // background 8px in. The same in each mode, so the eye keeps its place between them.
    const expected = { bar: 44, control: 16, row: 8, content: 16 };

    await page
      .getByRole('button', { name: 'files panel', exact: true })
      .click();
    const files = await grid({
      bar: '[data-files-index] > .mode-toolbar',
      control: '[data-files-index] .search-field',
      row: '[data-files-index] [role="treeitem"]',
      content: 'svg',
    });
    assert.deepEqual(files, expected, 'files');
    // The tree starts under the toolbar, and its filter is the only search in the mode.
    assert.equal(
      await page.evaluate(`(() => {
        const panel = document.querySelector('[data-context-index-resource="files"]');
        const tree = document.querySelector('[data-files-index] > .virtual-file-tree');
        return Math.round(
          tree.getBoundingClientRect().top - panel.getBoundingClientRect().top,
        );
      })()`),
      44,
    );
    const filesPanel = page.locator('[data-files-index]');
    assert.equal(
      await filesPanel
        .getByRole('button', { name: 'external files', includeHidden: true })
        .count(),
      0,
      'external files are a setting now, not an entry of the tree',
    );
    assert.equal(
      await filesPanel
        .locator(
          '.panel-header-name, .panel-header-actions, .file-index-footer',
        )
        .count(),
      0,
    );

    await page
      .getByRole('button', { name: 'changes panel', exact: true })
      .click();
    const changes = await grid({
      bar: '[data-drawer-mode="changes"] > .mode-toolbar',
      control: '[data-drawer-mode="changes"] > .mode-toolbar [role="group"]',
      row: '.changes-row',
      content: '.overview-letter',
    });
    assert.deepEqual(changes, expected, 'changes');

    await page
      .getByRole('button', {
        name: 'subagents panel, running a subagent',
        exact: true,
      })
      .click();
    const agents = await grid({
      row: '.agent-row',
      content: '.overview-dot',
    });
    assert.deepEqual(
      agents,
      { bar: undefined, control: undefined, row: 8, content: 16 },
      'subagents',
    );
    // An open subagent stands beside the list, its head as tall as every mode's first row.
    await page.locator('.agent-row').first().click();
    await page.locator('.agent-detail').waitFor();
    const open = await page.evaluate(() => {
      const [mode, detail, list, head] = [
        '[data-drawer-mode="subagents"]',
        '.agent-detail',
        '.agent-list',
        '.agent-detail > header',
      ].map((selector) =>
        document.querySelector(selector)!.getBoundingClientRect(),
      );
      return {
        mode: mode!.width,
        top: list!.top - detail!.top,
        gap: list!.left - detail!.right,
        list: list!.width,
        heights: [mode!.height, detail!.height, list!.height],
        head: head!.height,
      };
    });
    assert.ok(open.mode >= 620, `the mode is ${open.mode}px wide`);
    assert.deepEqual(
      { top: open.top, gap: Math.round(open.gap), list: open.list },
      { top: 0, gap: 0, list: 300 },
      'the list is beside the open subagent',
    );
    assert.ok(open.heights.every((height) => height === open.heights[0]));
    assert.equal(open.head, 44);
    assert.deepEqual(errors, []);
  },
);

test('overview is scoped to this session, shows nothing it was not given, and only reads', () => {
  const runtime = new PreviewRuntime();
  runtime.change((state) => {
    const session = state.sessions.find(
      (row) => row.id === state.activeSessionId,
    )!;
    session.messages = [
      {
        id: 'input',
        parentId: null,
        role: 'user',
        at: '',
        text: '',
        attachments: [
          {
            id: 'input-file',
            name: 'private-input.md',
            kind: 'file',
            content: 'attached input',
          },
        ],
      },
    ];
    // A session with no plan, no files changed and nobody working.
    session.todos = [];
    session.changes = [];
    state.agents = [];
    state.jobs = [
      {
        id: 'other',
        sessionId: 'other-session',
        kind: 'command',
        title: 'other session job',
        state: 'running',
        elapsed: '',
        output: '',
        outputPath: '',
        stopRequested: false,
      },
    ];
    session.meters = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cost: 'N/A',
      contextInput: null,
      contextWindow: null,
    };
  });
  const before = JSON.stringify(runtime.getSnapshot());
  const html = renderToStaticMarkup(
    createElement(RuntimeProvider, {
      runtime,
      children: createElement(Overview, {
        onPanel() {},
        onSession() {},
        onStartPullRequest() {},
      }),
    }),
  );
  assert.doesNotMatch(html, /private-input.md|other session job|NaN|0%/);
  // A card with nothing in it is not drawn: only the environment, the context and the
  // changes (the preview has a branch) remain.
  assert.doesNotMatch(html, />in progress</);
  assert.doesNotMatch(html, />outputs</);
  assert.match(html, />environment</);
  assert.match(html, />context</);
  assert.equal(JSON.stringify(runtime.getSnapshot()), before);
});
