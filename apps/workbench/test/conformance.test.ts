import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { launchTestBrowser } from './helpers/browser.mjs';
import {
  auditNow,
  isWorkbench,
  knownEntry,
  SCAFFOLD,
  type KnownFinding,
} from './helpers/conformance.mjs';
import { testBrowserOptions } from './helpers/test-browser.ts';

const here = fileURLToPath(new URL('.', import.meta.url));
const browserOptions = testBrowserOptions(chromium.executablePath());

/** Every source file under a folder, as paths. */
function sources(dir: string, files: string[] = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'visual' && entry.name !== 'node_modules')
        sources(path, files);
    } else if (/\.(mjs|ts|tsx)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test("only the workbench's own pages are judged", () => {
  assert.equal(isWorkbench('circle://workbench/index.html#/s/1'), true);
  assert.equal(isWorkbench('http://127.0.0.1:4200/test/composer.html'), true);
  assert.equal(isWorkbench('http://localhost:5173/'), true);
  for (const url of [
    'about:blank',
    'devtools://devtools/bundled/inspector.html',
    'https://example.com/',
    'data:text/html,x',
  ])
    assert.equal(isWorkbench(url), false, url);
});

test('a known finding holds for its check and systems only', () => {
  const finding = { rule: 'ownership', key: 'composer-area' };
  const list: KnownFinding[] = [
    { rule: 'ownership', key: 'composer-area', issue: 1 },
    {
      rule: 'cut-off',
      key: 'div.x',
      test: 'apps/workbench/test/a-ui.mjs',
      platforms: ['linux'],
      issue: 2,
    },
  ];
  assert.equal(knownEntry(finding, 'any', 'darwin', list)?.issue, 1);
  const cut = { rule: 'cut-off', key: 'div.x' };
  assert.equal(
    knownEntry(cut, 'apps/workbench/test/a-ui.mjs', 'linux', list)?.issue,
    2,
  );
  assert.equal(
    knownEntry(cut, 'apps/workbench/test/a-ui.mjs', 'darwin', list),
    undefined,
  );
  assert.equal(
    knownEntry(cut, 'apps/workbench/test/b-ui.mjs', 'linux', list),
    undefined,
  );
  assert.equal(
    knownEntry({ rule: 'overlap', key: 'composer-area' }, 'any', 'linux', list),
    undefined,
  );
});

test('a keyIncludes entry holds for every finding whose key contains it', () => {
  const list: KnownFinding[] = [
    {
      rule: 'overlap',
      keyIncludes: 'section.conversation > div.prompt',
      issue: 3,
    },
  ];
  for (const key of [
    'header.bar > input | section.conversation > div.prompt > button',
    'section.conversation > div.prompt > button | div.drawer > button',
  ])
    assert.equal(
      knownEntry({ rule: 'overlap', key }, 'any', 'win32', list)?.issue,
      3,
    );
  assert.equal(
    knownEntry({ rule: 'overlap', key: 'div.a | div.b' }, 'any', 'win32', list),
    undefined,
  );
  assert.equal(
    knownEntry(
      { rule: 'cut-off', key: 'section.conversation > div.prompt' },
      'any',
      'win32',
      list,
    ),
    undefined,
  );
});

test('every known finding names its rule, key and issue', () => {
  const { known } = JSON.parse(
    readFileSync(join(here, 'conformance-known.json'), 'utf8'),
  );
  for (const entry of known) {
    // An empty key is the page itself: what the audit finds on the body has no path to it
    assert.ok(
      entry.rule &&
        (typeof entry.key === 'string') !==
          (typeof entry.keyIncludes === 'string'),
      `${JSON.stringify(entry)} needs key or keyIncludes`,
    );
    assert.ok(
      Number.isInteger(entry.issue) && entry.issue > 0,
      `${entry.rule} ${entry.key} needs its issue`,
    );
  }
});

test(
  "a check's own scaffolding is left out of the audit, and nothing else (#699)",
  {
    skip: process.env.CIRCLE_CONFORMANCE_RECORD
      ? 'a recording run answers no findings'
      : browserOptions
        ? false
        : 'no supported test browser is installed',
  },
  async () => {
    const browser = await launchTestBrowser({
      ...browserOptions,
      headless: true,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 800, height: 600 },
      });
      // The audit judges only the workbench's own pages: a local address, answered here
      await page.route('http://127.0.0.1:9/**', (route) =>
        route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: `<!doctype html><html><body style="margin:0;font:14px sans-serif">
            <div class="ch-card" style="width:300px;padding:12px"><button class="ch-btn">save</button></div>
            <div data-check-scaffold><button>show drawer</button><div><textarea aria-label="draft"></textarea></div></div>
            <div><button>outside</button></div>
          </body></html>`,
        }),
      );
      await page.goto('http://127.0.0.1:9/check.html');
      // The page has none of the library's styles, so its colours and fonts are not tokens: that rule
      // has its own test below, and this one looks at the rest
      const notTokens = (findings: Awaited<ReturnType<typeof auditNow>>) =>
        findings.filter((f) => f.rule !== 'token');
      const findings = notTokens(await auditNow(page));
      assert.deepEqual(
        findings.map((f) => [f.rule, f.key, f.text, f.count ?? 1]),
        [['native-control', 'button', 'outside', 1]],
      );
      // Without the marker the same controls are bare controls like any other
      await page
        .locator(SCAFFOLD)
        .evaluate((node) => node.removeAttribute('data-check-scaffold'));
      assert.deepEqual(
        notTokens(await auditNow(page)).map((f) => [
          f.rule,
          f.key,
          f.count ?? 1,
        ]),
        [
          ['native-control', 'button', 2],
          ['native-control', 'textarea', 1],
        ],
      );
    } finally {
      await browser.close();
    }
  },
);

test(
  'a colour that is not a token fails the check like any other rule (#688)',
  {
    skip: process.env.CIRCLE_CONFORMANCE_RECORD
      ? 'a recording run answers no findings'
      : browserOptions
        ? false
        : 'no supported test browser is installed',
  },
  async () => {
    const browser = await launchTestBrowser({
      ...browserOptions,
      headless: true,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 800, height: 600 },
      });
      await page.route('http://127.0.0.1:9/**', (route) =>
        route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html><html><body style="margin:0"><div class="ch-card" style="color:#ff00ff">magenta</div></body></html>',
        }),
      );
      await page.goto('http://127.0.0.1:9/check.html');
      const tokens = (await auditNow(page)).filter((f) => f.rule === 'token');
      assert.ok(
        tokens.some((f) => f.key === 'color: rgb(255, 0, 255)'),
        JSON.stringify(tokens.map((f) => f.key)),
      );
    } finally {
      await browser.close();
    }
  },
);

test("the product's own markup never hides from the audit (#699)", () => {
  const product = [
    join(here, '../src'),
    join(here, '../../desktop/src'),
  ].flatMap((dir) => sources(dir));
  assert.ok(product.length > 0);
  const marked = product
    .filter((file) =>
      /data-check-scaffold|checkScaffold/.test(readFileSync(file, 'utf8')),
    )
    .map((file) => relative(join(here, '../..'), file));
  assert.deepEqual(marked, []);
});

test('every component check starts its browser through launchTestBrowser (#688)', () => {
  const files = sources(here);
  const direct = files
    .map((file) => relative(here, file).split(/[\\/]/).join('/'))
    .filter((file) => file !== 'helpers/browser.mjs')
    .filter((file) =>
      /\bchromium\s*\.\s*launch\s*\(/.test(
        readFileSync(join(here, file), 'utf8'),
      ),
    );
  assert.deepEqual(direct, []);
});
