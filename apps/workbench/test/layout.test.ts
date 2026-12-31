import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tableClass, TABLE_PARTS } from 'circle-design/components/data-table';
import {
  WB_PARTS,
  wbClass,
  wbComposeClass,
} from 'circle-design/components/workbench-shell';
import { sel } from './helpers/design.mjs';

const css = readFileSync(
  fileURLToPath(new URL('../src/styles/app.css', import.meta.url)),
  'utf8',
);
const sessionCss = readFileSync(
  fileURLToPath(
    new URL('../src/styles/session-management.css', import.meta.url),
  ),
  'utf8',
);

// The window's frame is the design library's (circle-design 0.23.0, owner 2026-12-18): the
// workbench writes its state with wbClass() and lays nothing out with rules of its own.
const library = readFileSync(
  fileURLToPath(import.meta.resolve('circle-design/workbench.css')),
  'utf8',
);
const app = readFileSync(
  fileURLToPath(new URL('../src/app/App.tsx', import.meta.url)),
  'utf8',
);
const text = (selector: string) =>
  `${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{[^}]*\\}`;
// Every top-level rule of the library's for a selector, as one text.
const rule = (selector: string) =>
  (library.match(new RegExp(`^${text(selector)}`, 'gm')) ?? []).join('\n');
// The first of them alone, where a later one must not stand in for it.
const firstRule = (selector: string) =>
  library.match(new RegExp(text(selector)))?.[0] ?? '';

test('the rename field keeps the menu slot beside the row highlight', () => {
  // The design library's rename field flexes beside the slot; the workbench gives it no
  // width of its own.
  assert.doesNotMatch(css, /\.session-rename\s*\{[^}]*width:\s*100%/);
  // The slot is as wide as the menu button, the library's small icon button.
  const gap = sessionCss.match(/\.session-menu-gap\s*\{[^}]*\}/)?.[0] ?? '';
  assert.match(gap, /flex:\s*0 0 var\(--control-height-xs\)/);
  assert.match(gap, /width:\s*var\(--control-height-xs\)/);
});

test('an empty variable or secret row does not highlight on hover', () => {
  // The design library's table lights a row's cells on hover; its empty row, which the
  // variables and secrets use, keeps its cells as they are.
  const table = readFileSync(
    fileURLToPath(
      new URL('../src/features/VariablesSettings.tsx', import.meta.url),
    ),
    'utf8',
  );
  assert.match(
    table,
    /<tr className=\{`\$\{TABLE_PARTS\.empty\} variable-empty-row`\}>/,
  );
  const library = readFileSync(
    fileURLToPath(import.meta.resolve('circle-design/workbench.css')),
    'utf8',
  );
  const rule = library.indexOf(
    `${sel(tableClass())} tbody tr${sel(TABLE_PARTS.empty)}:hover td`,
  );
  assert.ok(rule > 0);
  assert.match(
    library.slice(rule).match(/\{[^}]*\}/)?.[0] ?? '',
    /background:\s*transparent/,
  );
  assert.doesNotMatch(css, /variable-empty-row/);
});

test('a session column keeps the composer inside the window', () => {
  // One row under the top bar, and it cannot grow with the session list. A content-sized
  // row clips the composer at the bottom of the window, a little further each time a
  // session is added, and the page itself does not scroll.
  assert.match(
    rule(sel(WB_PARTS.layout)),
    /grid-template-rows:\s*var\(--wb-head-h\) minmax\(0, 1fr\)/,
  );
  assert.match(rule(sel(WB_PARTS.layout)), /overflow:\s*hidden/);
  assert.match(rule(sel(WB_PARTS.layout)), /height:\s*100%/);
  // The frame is as tall as its parent: 100dvh is taller than a maximized Linux window,
  // so the footer was clipped.
  assert.match(rule(sel(wbClass())), /--wb-h:\s*100%/);
  assert.match(rule(sel(wbClass())), /height:\s*var\(--wb-h\)/);
  assert.doesNotMatch(css, /--wb-h/);
  // The sidebar and the conversation may shrink: otherwise the session list grows with its
  // rows and the wheel has nothing to scroll.
  assert.match(rule(sel(WB_PARTS.nav)), /min-height:\s*0/);
  assert.match(rule(sel(WB_PARTS.nav)), /overflow:\s*hidden/);
  assert.match(rule(sel(WB_PARTS.main)), /min-height:\s*0/);
  assert.match(app, /className=\{WB_PARTS\.layout\}/);
  assert.match(app, /className=\{WB_PARTS\.main\}/);
  // The conversation adds no box of its own (#694): the library's ch-wb-convo scrolls in the
  // room left to it, and its ch-wb-compose keeps the message box's height.
  const conversation = readFileSync(
    fileURLToPath(new URL('../src/features/Conversation.tsx', import.meta.url)),
    'utf8',
  );
  assert.match(
    conversation,
    /className=\{`\$\{BASE\.contents\} conversation`\}/,
  );
  assert.match(
    conversation,
    /className=\{`\$\{WB_PARTS\.convo\} transcript`\}/,
  );
  assert.match(
    conversation,
    /className=\{`\$\{WB_PARTS\.compose\} composer-area`\}/,
  );
  assert.doesNotMatch(css, /^\.conversation \{/m);
  const convo = firstRule(sel(WB_PARTS.convo));
  assert.match(convo, /min-height:\s*0/);
  assert.match(convo, /overflow-y:\s*auto/);
  const compose = firstRule(sel(WB_PARTS.compose));
  assert.match(compose, /flex:\s*none/);
  // A message box dragged taller still leaves the transcript most of the window: the area's
  // share of it is the library's too, and no rule here hides that.
  const homeModifier = wbComposeClass({ home: true })
    .split(/\s+/)
    .find((name) => name !== WB_PARTS.compose)!;
  const share = firstRule(`${sel(WB_PARTS.compose)}:not(${sel(homeModifier)})`);
  assert.match(share, /display:\s*flex/);
  assert.match(share, /max-height:\s*58%/);
  assert.doesNotMatch(css, /\.composer-area|\.queue\b/);
});

test('the effort menu is not capped by the shared footbar menu', () => {
  const shared = css.indexOf('.footbar-menu {');
  const effort = css.indexOf('.footbar-menu.effort-menu');
  assert.ok(shared > 0 && effort > shared);
  const block = css.slice(effort).match(/\{[^}]*\}/)?.[0] ?? '';
  assert.match(block, /max-height:\s*none/);
  assert.match(block, /overflow:\s*visible/);
});
