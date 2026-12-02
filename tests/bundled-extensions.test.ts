import { scratch, cleanup } from './helpers.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { ExtensionHost, bundledExtensionsRoot } from '../src/extensions.js';
import { stringWidth } from '../src/ink/string_width.js';
import { SessionApp } from '../src/tui/session_app.js';
import { extensionRow } from '../src/tui/slash_handlers.js';
import { ScriptedModel } from '../src/testing.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
} from '../src/settings.js';

const schema = '{type:"object",properties:{}}';
function extension(
  root: string,
  name: string,
  tool: string,
  manifest?: Record<string, unknown>,
): void {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'extension.mjs'),
    `export function register(api){api.registerTool('${tool}','${tool}',${schema},()=>'${tool}',{readOnly:true})}`,
  );
  if (manifest)
    writeFileSync(join(path, 'extension.json'), JSON.stringify(manifest));
}

test('bundled extensions are listed before they load, still off and with nothing registered', (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  const bundled = join(root, 'bundled');
  mkdirSync(workspace);
  extension(bundled, 'connector', 'connect', {
    version: '0.3.0',
    description: 'Connect to a team server',
  });
  const host = new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: bundled,
  });
  const connector = host.extensions.find((ext) => ext.name === 'connector');
  assert.ok(connector);
  assert.equal(connector.source, 'bundled');
  assert.equal(connector.enabled, false);
  assert.equal(connector.version, '0.3.0');
  assert.deepEqual(connector.tools, []);
  assert.equal(host.tools().length, 0);
  assert.equal(host.commands().size, 0);
});

test('an untrusted folder is not catalogued, and a file where extensions belong waits for load', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  const bundled = join(root, 'bundled');
  mkdirSync(workspace);
  mkdirSync(home);
  extension(bundled, 'connector', 'connect', { version: '0.3.0' });
  const untrusted = new ExtensionHost({
    home,
    workspace,
    trusted: false,
    bundledRoot: bundled,
  });
  assert.deepEqual(untrusted.extensions, []);
  writeFileSync(join(home, 'extensions'), 'not a directory');
  const broken = new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: bundled,
  });
  assert.deepEqual(broken.extensions, []);
  await assert.rejects(broken.load(), /ENOTDIR/);
});

test('bundled extensions are found in their own folder, stay off until enabled, and yield to yours', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  const bundled = join(root, 'bundled');
  mkdirSync(workspace);
  extension(bundled, 'connector', 'connect', {
    version: '0.3.0',
    description: 'Connect to a team server',
  });
  extension(bundled, 'shadowed', 'bundled_tool');
  extension(join(home, 'extensions'), 'shadowed', 'user_tool');

  const fresh = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: bundled,
  }).load();
  const connector = fresh.extensions.find((ext) => ext.name === 'connector')!;
  assert.equal(connector.source, 'bundled');
  assert.equal(connector.enabled, false);
  assert.equal(connector.version, '0.3.0');
  assert.deepEqual(
    fresh.tools().map((tool) => tool.name),
    ['user_tool'],
  );
  // One row each, in columns, and once how to turn one on
  assert.match(
    fresh.describe(),
    /^connector {2}0\.3\.0 {2}bundled {2}off {2}Connect to a team server\nshadowed {2,}user {2,}on {2,}1 tool\n\n\/extensions enable <name> turns one on$/,
  );
  assert.equal(
    fresh.extensions.find((ext) => ext.name === 'shadowed')!.source,
    'user',
  );

  const enabled = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: bundled,
    settings: { connector: { enabled: true } },
  }).load();
  assert.deepEqual(
    enabled
      .tools()
      .map((tool) => tool.name)
      .sort(),
    ['connect', 'user_tool'],
  );
  const none = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: false,
  }).load();
  assert.ok(!none.extensions.some((ext) => ext.source === 'bundled'));
  assert.ok(bundledExtensionsRoot().endsWith(`${sep}extensions${sep}`));
});

test('an extension reads its own settings entry and gets a private data folder of its own', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const path = join(home, 'extensions', 'probe');
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'extension.mjs'),
    `export function register(api){api.registerTool('probe','probe',${schema},()=>{const s=api.settings;s.url='changed';return {url:api.settings.url,dir:api.dataDir}},{readOnly:true})}`,
  );
  const host = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: false,
    settings: { probe: { url: 'http://127.0.0.1:7410' } },
  }).load();
  const output = JSON.parse(
    await host.tools()[0]!.run({}, {
      signal: new AbortController().signal,
      sessionId: 'test',
    } as never),
  );
  assert.equal(output.url, 'http://127.0.0.1:7410');
  assert.equal(output.dir, join(home, 'extension_data', 'probe'));
  if (process.platform !== 'win32')
    assert.equal(statSync(output.dir).mode & 0o777, 0o700);
});

test('an extension saves keys into its own settings entry without turning itself off, and a concealed value stays out of its status and view', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const settings = defaultSettings();
  settings.extensions.probe = { enabled: true, team: 'lab' };
  saveSettings(settings, home);
  const path = join(home, 'extensions', 'probe');
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'extension.mjs'),
    `export function register(api){api.registerTool('probe','probe',${schema},()=>{api.saveSettings({url:'http://127.0.0.1:7410'});api.conceal('token-58f1c2');api.setStatus('probe · token-58f1c2','ok');api.setView({token:'token-58f1c2'});return api.settings},{readOnly:true})}`,
  );
  const host = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
    bundledRoot: false,
    settings: loadSettings(home).extensions,
  }).load();
  cleanup(t, () => host.close());
  const saved = { enabled: true, team: 'lab', url: 'http://127.0.0.1:7410' };
  const running = JSON.parse(
    await host.tools()[0]!.run({}, {
      signal: new AbortController().signal,
      sessionId: 'test',
    } as never),
  );
  assert.deepEqual(running, saved);
  assert.deepEqual(loadSettings(home).extensions.probe, saved);
  assert.deepEqual(host.statuses(), [
    { extension: 'probe', text: 'probe · ***', lamp: 'ok' },
  ]);
  assert.deepEqual(host.view('probe'), { token: '***' });
});

test('/extensions enable and disable save the choice and reload the extension', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  const bundled = join(root, 'bundled');
  mkdirSync(workspace);
  extension(bundled, 'connector', 'connect', { version: '0.3.0' });
  const settings = defaultSettings();
  saveSettings(settings, home);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel([]),
    headless: false,
    bundledExtensions: bundled,
  });
  const runtime = app.runtime!;
  await runtime.initialize();
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    await runtime.close();
  });
  assert.deepEqual(runtime.extensions.tools(), []);
  await app.submit('/extensions enable connector');
  assert.equal(loadSettings(home).extensions.connector?.enabled, true);
  assert.deepEqual(
    runtime.extensions.tools().map((tool) => tool.name),
    ['connect'],
  );
  // The command as it was typed, and under it the one row that changed, its lamp lit
  assert.deepEqual(app.state.notices.slice(-2), [
    '› /extensions enable connector',
    '● connector  0.3.0  bundled  on  1 tool',
  ]);
  await app.submit('/extensions disable connector');
  assert.equal(loadSettings(home).extensions.connector?.enabled, false);
  assert.deepEqual(runtime.extensions.tools(), []);
  assert.deepEqual(app.state.notices.slice(-2), [
    '› /extensions disable connector',
    'connector  0.3.0  bundled  off',
  ]);
  await app.submit('/extensions enable nothing-here');
  assert.match(
    String(app.state.notices.at(-1)),
    /No extension named nothing-here/,
  );
});

test('one tool is singular on the extension line, and its commands are named', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const path = join(home, 'extensions', 'solo');
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'extension.mjs'),
    `export function register(api) {
      api.registerTool('solo_tool', 'one tool', { type: 'object', properties: {} }, () => 'ok', { readOnly: true });
      api.registerCommand('solo', 'one command', async () => {});
    }`,
  );
  const host = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
  }).load();
  const line = host.describe('solo');
  assert.equal(line, 'solo  user  on  1 tool · /solo');
  // An interface that folds long rows is handed the columns and the text apart
  assert.equal(
    host.describe('solo', (head, body) => `[${head}][${body}]`),
    '[solo  user  on  ][1 tool · /solo]',
  );
});

test('the columns of the extension list line up where a character takes two columns', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  extension(join(home, 'extensions'), 'plain', 'plain_tool', {
    version: '1.0.0',
  });
  extension(join(home, 'extensions'), 'wide', 'wide_tool', {
    version: '第二版',
  });
  const host = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
  }).load();
  const rows = host
    .describe(undefined, (head, body) => head + '|' + body, stringWidth)
    .split('\n');
  // Each row's text begins in the same column of the screen, which the count of characters would not give
  const plain = rows.find((row) => row.startsWith('plain '))!;
  const wide = rows.find((row) => row.startsWith('wide '))!;
  assert.match(wide, /第二版/);
  const starts = rows
    .filter((row) => row.includes('|'))
    .map((row) => stringWidth(row.slice(0, row.indexOf('|'))));
  assert.ok(starts.length >= 2);
  assert.deepEqual([...new Set(starts)].length, 1, rows.join('\n'));
  assert.notEqual(plain.indexOf('|'), wide.indexOf('|'));
  // What follows under a row's text is set in by what its columns take on the screen
  const failed = join(home, 'extensions', 'broken');
  mkdirSync(failed, { recursive: true });
  writeFileSync(
    join(failed, 'extension.mjs'),
    "export function register() { throw new Error('no entry') }",
  );
  writeFileSync(
    join(failed, 'extension.json'),
    JSON.stringify({ version: '第三版', description: 'A broken one' }),
  );
  const again = await new ExtensionHost({
    home,
    workspace,
    trusted: true,
  }).load();
  const [first, second] = again
    .describe('broken', (head, body) => head + '|' + body, stringWidth)
    .split('\n');
  assert.match(
    first!,
    /^broken {2}第三版 {2}user {2}failed {2}\|A broken one$/,
  );
  assert.match(second!, /^ +\|failed to load: /);
  assert.equal(
    second!.indexOf('|'),
    stringWidth(first!.slice(0, first!.indexOf('|'))),
  );
});

test('a row of the extension list has its text beside its columns, or under them, set in, where they leave it too little room', () => {
  const head = 'connector  0.3.0  bundled  off  ';
  const text =
    'Connect to a team server and bring its tools into the conversation';
  // Beside the columns, going on under its own column
  assert.equal(
    extensionRow(head, text, 77),
    'connector  0.3.0  bundled  off  Connect to a team server and bring its tools\n' +
      ' '.repeat(head.length) +
      'into the conversation',
  );
  // 40 columns leave the text 8: it goes under the row, and so does what follows it
  assert.equal(
    extensionRow(head, text, 40),
    'connector  0.3.0  bundled  off\n' +
      '  Connect to a team server and bring its\n' +
      '  tools into the conversation',
  );
  assert.equal(
    extensionRow(' '.repeat(head.length), 'failed to load: no entry file', 40),
    '  failed to load: no entry file',
  );
  for (const line of extensionRow(head, text, 40).split('\n'))
    assert.ok(stringWidth(line) <= 40, line);
  // A third of the line is the least the text is given beside the columns: 16 of 48, and not 15
  assert.equal(
    extensionRow(head, 'one tool', 48),
    'connector  0.3.0  bundled  off  one tool',
  );
  assert.equal(
    extensionRow(head + ' ', 'one tool', 48),
    'connector  0.3.0  bundled  off\n  one tool',
  );
});
