import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  isWorkbench,
  knownEntry,
  type KnownFinding,
} from './helpers/conformance.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));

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

test('every known finding names its rule, key and issue', () => {
  const { known } = JSON.parse(
    readFileSync(join(here, 'conformance-known.json'), 'utf8'),
  );
  for (const entry of known) {
    // An empty key is the page itself: what the audit finds on the body has no path to it
    assert.ok(
      entry.rule && typeof entry.key === 'string',
      JSON.stringify(entry),
    );
    assert.ok(
      Number.isInteger(entry.issue) && entry.issue > 0,
      `${entry.rule} ${entry.key} needs its issue`,
    );
  }
});

test('every component check starts its browser through launchTestBrowser (#688)', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'visual' && entry.name !== 'node_modules')
          walk(path);
      } else if (/\.(mjs|ts|tsx)$/.test(entry.name)) files.push(path);
    }
  };
  walk(here);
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
