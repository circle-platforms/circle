// The OpenCode Go plan in the terminal and in the line setup, against a local stand-in of the service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import { cardRows } from '../src/ink/components/dialog_card.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../src/ink/theme.js';
import type { CircleEvent } from '../src/events.js';
import { HeadlessProgress } from '../src/headless.js';
import { runLineInit, type LinePrompter } from '../src/line_setup.js';
import { OpenCodeLists } from '../src/opencode.js';
import { planUsageLine } from '../src/plan_usage.js';
import { openCodeProvider, PROVIDER_PRESETS } from '../src/providers.js';
import { runRpc } from '../src/rpc.js';
import {
  defaultSettings,
  loadCredentials,
  loadSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
  type CircleSettings,
} from '../src/settings.js';
import { SessionApp } from '../src/tui/session_app.js';
import { SetupCard, SetupFlow } from '../src/tui/setup_flow.js';
import { cleanup, scratch, until } from './helpers.js';
import { openCodeService } from './opencode-fixture.js';

// The catalog of models.dev stays the shipped one, and no list is read in the background
process.env.CIRCLE_NO_MODELS_REFRESH = '1';

type Service = Awaited<ReturnType<typeof openCodeService>>;
const USED = '5 hours 11% · week 4% · month 2%';
const NO_KEY =
  'OpenCode did not accept this key: make one at https://opencode.ai/console, under API keys.';
const NO_PLAN =
  'This key has no OpenCode Go plan: subscribe at https://opencode.ai/console, or connect with OpenCode pay as you go.';
/** The stand-in, one of whose models has a name that its id does not have in it. */
async function service(t: TestContext, options = {}): Promise<Service> {
  const made = await openCodeService(t, options);
  made.state.rows.find((row) => row.id === 'minimax-m4')!.name = 'Zenith Four';
  return made;
}
function settingsFor(made: Service, model = 'glm-5.4'): CircleSettings {
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth = {
    ...settings.auth,
    provider: 'opencode-go',
    protocol: 'opencode',
    base_url: made.root,
    model,
  };
  return settings;
}
/** A data folder that has signed in to the stand-in, its list kept. */
async function signedIn(t: TestContext, made: Service, model?: string) {
  const home = scratch(t);
  const settings = settingsFor(made, model);
  saveSettings(settings, home);
  saveCredentials({ api_key: made.state.key }, home);
  await new OpenCodeLists(home).read(made.root, made.state.key);
  return { home, settings };
}
const listFile = (home: string): string =>
  join(home, 'cache', 'opencode-models.json');

function screen(t: TestContext, home: string, settings: CircleSettings) {
  const workspace = scratch(t);
  const app = new SessionApp(workspace, home, trustFolder(settings, workspace));
  const ui = app as any;
  const drawn: string[] = [];
  ui.screen.render = (rows: string[]) => {
    drawn.push(rows.map(stripAnsi).join('\n'));
  };
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    if (ui.renderTimer) clearTimeout(ui.renderTimer);
    ui.input.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
  });
  const key = async (name: string): Promise<void> => {
    ui.handle({
      type: 'key',
      key: name,
      char: Array.from(name).length === 1 ? name : '',
    });
    await delay(5);
  };
  const paste = (text: string): void => ui.handle({ type: 'paste', text });
  const list = (): string =>
    app.state.picker?.rows(200, 40).map(stripAnsi).join('\n') ?? '';
  return { app, ui, workspace, drawn, key, paste, list };
}
/** An open conversation. */
async function terminal(
  t: TestContext,
  home: string,
  settings: CircleSettings,
) {
  const made = screen(t, home, settings);
  await made.app.attach({
    workspace: made.workspace,
    home,
    settings: made.app.settings,
    headless: true,
  });
  return { ...made, runtime: made.app.runtime! };
}
const shown = (app: SessionApp, words: string | RegExp): Promise<void> =>
  until(
    () =>
      app.state.notices.some((note) =>
        typeof words === 'string' ? note.includes(words) : words.test(note),
      ),
    { label: () => `${words} among\n${app.state.notices.join('\n')}` },
  );

test('setup asks for the key of the plan and nothing else, shows the models by name, and saves the connection', async (t) => {
  const made = await service(t);
  const home = scratch(t);
  const { app, drawn, key, paste } = screen(t, home, defaultSettings());
  const done = app.initialize(true, true);
  const card = (): string[] =>
    cardRows(app.state.dialog!, 78).map((row) => stripAnsi(row).trimEnd());
  await until(() => app.state.dialog?.title === 'which provider?');
  for (const { id } of PROVIDER_PRESETS) {
    if (id === 'opencode-go') break;
    await key('down');
  }
  await key('enter');
  // The key at once: whose address it is for, and where it comes from
  assert.equal(app.state.dialog!.title, 'What is the API key?');
  const asks = app.state.dialog!.lines!;
  assert.deepEqual(card().slice(1, 3), [
    '   for https://opencode.ai/inference/go',
    '   Make one at https://opencode.ai/console, under API keys.',
  ]);
  assert.match(asks[2]!.text, /credentials\.json, readable only by you\.$/);
  assert.equal(asks[3]!.text, 'To use another address, type it here.');
  // An address in its place is for the same question again; it is no secret, so it is readable
  paste(made.root + '/');
  assert.ok(card().at(-1)!.includes(made.root), card().join('\n'));
  await key('enter');
  assert.equal(app.state.dialog!.title, 'What is the API key?');
  assert.equal(card()[1], `   for ${made.root}`);
  assert.equal(made.seen.length, 0);
  paste(made.state.key);
  assert.equal(card().at(-1), ' › ' + '•'.repeat(made.state.key.length) + '▏');
  await key('enter');
  await until(() => app.state.dialog?.title === 'Which model?');
  // Asked: the usage, which checks the key, and the list. No model call.
  assert.deepEqual(
    made.seen.map(({ path }) => path),
    ['/v1/usage', '/v1/models'],
  );
  const rows = card();
  assert.deepEqual(rows.slice(1, 3), [
    '   9 models at 127.0.0.1',
    `   ${USED}`,
  ]);
  assert.match(rows[4]!, /^ {3}GLM-5\.4 +glm-5\.4$/);
  assert.match(rows[10]!, /^ {3}Zenith Four +minimax-m4$/);
  assert.equal(app.state.dialog!.focus, 0);
  // Its name and its id both find a model; one that trains stands last and says so
  for (const words of ['zenith', 'minimax-m4']) {
    for (const char of words) await key(char);
    assert.deepEqual(app.state.dialog!.options, ['Zenith Four']);
    await key('ctrl+u');
  }
  await key('up');
  assert.equal(app.state.dialog!.options.at(-1), 'BEAM-CONTRIBUTOR');
  assert.equal(
    app.state.dialog!.optionNotes!.at(-1),
    'trains on what it is sent · not in every region · beam-contributor',
  );
  // The long note leaves the names whole
  assert.match(card().join('\n'), /SUBQ-SAVANT-1\.5 /);
  assert.ok(card().every((row) => stringWidth(row) <= 78));
  // Only what the list has can be used
  for (const [typed, sentence] of [
    [
      'nosuch',
      // As it was typed, and without a way to a list that is open already
      "nosuch is not in OpenCode Go's model list",
    ],
    ['nova-free', "Only OpenCode's own client may use nova-free"],
  ] as const) {
    for (const char of typed) await key(char);
    assert.deepEqual(app.state.dialog!.options, []);
    await key('enter');
    assert.equal(app.state.dialog!.title, 'Which model?');
    assert.equal(card()[1], '   ✖ ' + sentence);
    await key('ctrl+u');
  }
  assert.ok(!existsSync(join(home, 'settings.json')));
  assert.ok(!existsSync(join(home, 'credentials.json')));
  for (const char of 'zenith') await key(char);
  await key('enter');
  assert.equal(await done, true);
  const { auth, initialized } = loadSettings(home);
  assert.equal(initialized, true);
  assert.deepEqual(
    [auth.provider, auth.protocol, auth.base_url, auth.model],
    ['opencode-go', 'opencode', made.root, 'minimax-m4'],
  );
  assert.equal(loadCredentials(home).api_key, made.state.key);
  if (process.platform !== 'win32')
    assert.equal(statSync(join(home, 'credentials.json')).mode & 0o777, 0o600);
  // The key never reached the screen
  assert.ok(drawn.length > 10);
  assert.ok(!drawn.join('\n').includes(made.state.key));
  assert.ok(
    !readFileSync(join(home, 'settings.json'), 'utf8').includes(made.state.key),
  );
});

test('setup says in one sentence why a key is not taken, asks for it again and saves nothing', async (t) => {
  const made = await service(t);
  const home = scratch(t);
  const { app, key, paste, drawn } = screen(t, home, defaultSettings());
  const done = app.initialize(true, true);
  await until(() => app.state.dialog?.title === 'which provider?');
  for (const { id } of PROVIDER_PRESETS) {
    if (id === 'opencode-go') break;
    await key('down');
  }
  await key('enter');
  paste(made.root);
  await key('enter');
  const refused = async (typed: string): Promise<string> => {
    paste(typed);
    await key('enter');
    await until(
      () =>
        app.state.dialog?.title === 'What is the API key?' &&
        app.state.dialog.lines![0]!.mark?.[0] === '✖ ',
    );
    // Whole, over the rows it takes
    const text = cardRows(app.state.dialog!, 60).map(stripAnsi).join(' ');
    return text.replace(/\s+/g, ' ');
  };
  assert.ok((await refused('oc_sk_wrong')).includes('✖ ' + NO_KEY));
  assert.ok(!drawn.join('\n').includes('oc_sk_wrong'));
  // The mark is the yellow of a warning, on both palettes; the sentence stands beside it on every row
  const original = palette();
  t.after(() => setPalette(original));
  for (const colours of [DEFAULT_DARK, DEFAULT_LIGHT]) {
    setPalette(buildPalette(...colours));
    const [, first, second] = cardRows(app.state.dialog!, 60);
    assert.ok(
      first!.includes(`${palette().yellow}✖ ${palette().text}OpenCode did`),
      first,
    );
    assert.match(stripAnsi(second!), /^ {5}\S/);
    assert.ok(second!.includes(palette().text), second);
  }
  setPalette(original);
  await key('enter');
  assert.equal(app.state.dialog!.lines![0]!.text, 'Enter a key');
  made.state.subscribed = false;
  assert.ok((await refused(made.state.key)).includes('✖ ' + NO_PLAN));
  made.state.subscribed = true;
  made.state.listStatus = 503;
  assert.ok(
    (await refused(made.state.key)).includes(
      '✖ OpenCode did not list its models (http 503).',
    ),
  );
  await key('escape');
  assert.equal(await done, false);
  assert.ok(!existsSync(join(home, 'settings.json')));
  assert.ok(!existsSync(join(home, 'credentials.json')));
  assert.equal(made.calls().length, 0);
});

/** The line setup with these answers; what it asked for a secret is marked. */
async function lineSetup(home: string, answers: string[]) {
  const said: string[] = [];
  const asked: string[] = [];
  const io: LinePrompter = {
    ask: async (question, secret) => {
      asked.push(question + (secret ? ' (hidden)' : ''));
      return answers.shift();
    },
    say: (text) => said.push(...text.split('\n')),
    close: () => {},
  };
  return { settings: await runLineInit(home, io), said, asked };
}

test('the line setup asks for the key alone, takes another address in its place, and only a model of the list', async (t) => {
  const made = await service(t);
  const provider = String(
    PROVIDER_PRESETS.findIndex(({ id }) => id === 'opencode-go') + 1,
  );
  const home = scratch(t);
  const first = await lineSetup(home, [
    provider,
    'http://no address',
    made.root + '/',
    '',
    made.state.key,
    'nosuch',
    '6',
  ]);
  assert.deepEqual(first.asked, [
    'number: ',
    'API KEY:  (hidden)',
    'API KEY:  (hidden)',
    'API KEY:  (hidden)',
    'API KEY:  (hidden)',
    'model: ',
    'model: ',
  ]);
  const told = first.said.join('\n');
  assert.match(
    told,
    /Make a key at https:\/\/opencode\.ai\/console, under API keys\.\nThe key is for https:\/\/opencode\.ai\/inference\/go\. To use another address, type it here\.\nEnter the address alone, then the key\.\n/,
  );
  assert.ok(told.includes(`The key is for ${made.root}. To use`));
  assert.ok(first.said.includes(USED));
  assert.ok(first.said.includes('  [1] GLM-5.4 · glm-5.4'));
  assert.ok(first.said.includes('  [7] Zenith Four · minimax-m4'));
  assert.ok(
    first.said.includes(
      '  [9] BEAM-CONTRIBUTOR · trains on what it is sent · not in every region · beam-contributor',
    ),
  );
  assert.ok(first.said.includes("nosuch is not in OpenCode Go's model list"));
  assert.ok(!told.includes(made.state.key));
  assert.ok(first.settings, told);
  const { auth } = loadSettings(home);
  assert.deepEqual(
    [auth.provider, auth.protocol, auth.base_url, auth.model],
    ['opencode-go', 'opencode', made.root, 'minimax-m3'],
  );
  assert.equal(loadCredentials(home).api_key, made.state.key);
  // Again on the same address: an empty enter keeps the key
  const again = await lineSetup(home, [provider, made.root, '', 'minimax-m4']);
  assert.equal(
    again.asked[2],
    'API KEY (enter keeps the saved one):  (hidden)',
  );
  assert.equal(again.settings?.auth.model, 'minimax-m4');
  // A refusal ends it, and nothing is saved
  for (const [key, subscribed, sentence] of [
    ['oc_sk_wrong', true, NO_KEY],
    [made.state.key, false, NO_PLAN],
  ] as const) {
    made.state.subscribed = subscribed;
    const empty = scratch(t);
    const { settings, said } = await lineSetup(empty, [
      provider,
      made.root,
      key,
    ]);
    assert.equal(settings, undefined);
    assert.deepEqual(said.slice(-2), [sentence, 'Setup was not finished.']);
    assert.ok(!existsSync(join(empty, 'settings.json')));
    assert.ok(!existsSync(join(empty, 'credentials.json')));
  }
});

test('/login connects the plan: the key first, esc for the address, a refusal in the list, and the usage beside what is in use', async (t) => {
  const made = await service(t);
  const home = scratch(t);
  const before = defaultSettings();
  before.initialized = true;
  before.auth.base_url = made.base + '/v1';
  before.auth.model = 'earlier';
  saveSettings(before, home);
  saveCredentials({ api_key: 'earlier-key' }, home);
  const { app, runtime, key, paste, list, drawn } = await terminal(
    t,
    home,
    before,
  );
  const choose = async (): Promise<void> => {
    await app.submit('/login');
    for (const char of 'opencode go') await key(char);
    await key('enter');
  };
  await choose();
  assert.equal(app.state.picker!.title, 'Sign in to opencode.ai/inference/go');
  assert.match(
    list(),
    /Make one at https:\/\/opencode\.ai\/console, under API keys\. To use another address, type it here\.[^\n]*\n {3}api key: ▏ {2}enter continues · esc goes back/,
  );
  assert.match(list(), /now 127\.0\.0\.1:\d+\/v1 · earlier/);
  assert.equal(made.seen.length, 0, 'the connection before has no plan to ask');
  // esc goes to the address, which is filled in; there esc closes
  await key('escape');
  assert.match(list(), /base url: https:\/\/opencode\.ai\/inference\/go▏/);
  await key('ctrl+u');
  paste(made.root);
  await key('enter');
  assert.match(app.state.picker!.title, /^Sign in to 127\.0\.0\.1:\d+\/infer/);
  paste('oc_sk_wrong');
  await key('enter');
  await until(() => list().includes('✖'));
  assert.ok(list().includes('✖ ' + NO_KEY), list());
  // Whole in a narrow window too, over the rows it takes
  const narrow = app.state.picker!.rows(60).map(stripAnsi);
  assert.ok(
    narrow
      .map((row) => row.trim())
      .join(' ')
      .includes('✖ ' + NO_KEY),
    narrow.join('\n'),
  );
  assert.equal(loadSettings(home).auth.model, 'earlier');
  assert.equal(loadCredentials(home).api_key, 'earlier-key');
  paste(made.state.key);
  await key('enter');
  await until(() => app.state.picker?.items.length === 9);
  assert.ok(list().includes(USED), list());
  assert.match(list(), /> GLM-5\.4 +glm-5\.4/);
  assert.match(list(), /Zenith Four +minimax-m4/);
  for (const char of 'nosuch') await key(char);
  await key('enter');
  await until(() =>
    list().includes("✖ nosuch is not in OpenCode Go's model list"),
  );
  assert.equal(loadSettings(home).auth.model, 'earlier');
  for (const char of 'zenith') await key(char);
  await key('enter');
  await shown(
    app,
    /^Signed in to 127\.0\.0\.1:\d+\/inference\/go · model minimax-m4$/,
  );
  const { auth } = loadSettings(home);
  assert.deepEqual(
    [auth.provider, auth.protocol, auth.base_url, auth.model],
    ['opencode-go', 'opencode', made.root, 'minimax-m4'],
  );
  assert.equal(loadCredentials(home).api_key, made.state.key);
  // The next turn goes to the model's own path
  await app.submit('ping');
  assert.equal(made.calls().at(-1)!.path, '/anthropic/v1/messages');
  assert.equal(runtime.harness.model.model, 'minimax-m4');
  // Now there is a plan: the lists open first and get its usage once it is read
  const asked = made.seen.length;
  await app.submit('/login');
  assert.ok(app.state.picker);
  await until(() => list().includes(USED));
  assert.match(
    list(),
    /now 127\.0\.0\.1:\d+\/inference\/go · minimax-m4 · 5 hours 11%/,
  );
  await key('escape');
  await choose();
  assert.match(list(), /go · minimax-m4 · 5 hours 11%/);
  assert.equal(made.seen.length, asked + 1, 'both lists share a reading');
  assert.ok(!drawn.join('\n').includes(made.state.key));
  assert.ok(!drawn.join('\n').includes('oc_sk_wrong'));
});

test('/models lists the plan by name with the ids beside, and switches only to what the list has', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app, runtime, key, list } = await terminal(t, home, settings);
  const now = (): string => runtime.harness.model.model;
  await app.submit('/models');
  await until(() => list().includes(USED));
  const rows = list().split('\n');
  const at = (words: RegExp): number =>
    rows.findIndex((row) => words.test(row));
  assert.ok(at(/> ● GLM-5\.4 · current +glm-5\.4 · default/) > 0, list());
  assert.ok(at(/Zenith Four +minimax-m4 *$/) > 0, list());
  assert.ok(at(/SUBQ-SAVANT-1\.5 +subq-savant-1\.5 · beta *$/) > 0);
  assert.equal(
    at(
      /BEAM-CONTRIBUTOR +trains on what it is sent · not in every region · beam-contributor/,
    ),
    rows.length - 1,
  );
  assert.ok(!list().includes('nova-free'));
  // The name finds it, the id is what is used
  for (const char of 'zenith') await key(char);
  await key('enter');
  await until(() => now() === 'minimax-m4');
  await shown(app, 'model set to minimax-m4 · this session');
  await app.submit('ping');
  assert.equal(made.calls().at(-1)!.path, '/anthropic/v1/messages');
  // An id in neither the kept list nor the service's: refused, nothing changes
  const lists = (): number =>
    made.seen.filter(({ path }) => path === '/v1/models').length;
  let read = lists();
  await app.submit('/models nosuch');
  await shown(
    app,
    "✖ /models failed: nosuch is not in OpenCode Go's model list · /models lists what it offers",
  );
  assert.equal(lists(), read + 1);
  await app.submit('/models');
  for (const char of 'nosuch') await key(char);
  await key('enter');
  await shown(app, /^✖ nosuch is not in OpenCode Go's model list/);
  assert.equal(now(), 'minimax-m4');
  // One that the service has had since is found by reading the list again
  made.state.rows.push({
    ...made.state.rows.find((row) => row.id === 'glm-5.4')!,
    id: 'glm-6',
    name: 'GLM-6',
  });
  read = lists();
  await app.submit('/models glm-6');
  assert.equal(now(), 'glm-6');
  assert.equal(lists(), read + 1);
  // One that trains can be chosen, and the line says it
  await app.submit('/models beam-contributor');
  await shown(
    app,
    'model set to beam-contributor · trains on what it is sent · not in every region · this session',
  );
  // alt+d saves, once the list has it, and says the same of it
  await app.submit('/models');
  for (const char of 'beam') await key(char);
  await key('alt+d');
  await shown(
    app,
    'Model → beam-contributor · trains on what it is sent · not in every region · saved as the default',
  );
  await app.submit('/models');
  for (const char of 'mimo') await key(char);
  await key('alt+d');
  await until(() => loadSettings(home).auth.model === 'mimo-v2.6-pro');
  assert.equal(now(), 'mimo-v2.6-pro');
  assert.equal(app.state.picker, undefined);
  // alt+m goes to the next of the list
  await key('alt+m');
  await until(() => now() === 'kimi-k3.2-flash');
  // and from the last of them back to the first, past the one that trains, unless it was put in the scope
  await app.submit('/models glm-6');
  await until(() => now() === 'glm-6');
  await key('alt+m');
  await until(() => now() === 'glm-5.4');
  app.settings.enabled_models = ['glm-5.4', 'beam-contributor'];
  await key('alt+m');
  await until(() => now() === 'beam-contributor');
  app.settings.enabled_models = [];
  // /settings names the plan and its address
  await app.submit('/settings');
  assert.ok(list().includes(`OpenCode Go · ${made.root}`), list());
});

test('while the service is away /models shows the list from before, says so, and changes nothing it cannot check', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app, runtime, key, list } = await terminal(t, home, settings);
  made.state.listStatus = made.state.usageStatus = 503;
  await app.submit('/models');
  await until(() =>
    /the list of \d{4}-\d\d-\d\d \d\d:\d\d · OpenCode did not list its models \(http 503\)\./.test(
      list(),
    ),
  );
  await until(() => made.seen.some(({ path }) => path === '/v1/usage'));
  await delay(30);
  // Its usage was never read: nothing is said of it
  assert.doesNotMatch(list(), /5 hours|unavailable/);
  for (const char of 'gpt') await key(char);
  await key('enter');
  await until(() => runtime.harness.model.model === 'gpt-6-luna');
  await app.submit('/models nosuch');
  await shown(app, '✖ /models failed: OpenCode did not list its models');
  assert.equal(runtime.harness.model.model, 'gpt-6-luna');
});

test('/logout takes the kept model lists with the key', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app } = await terminal(t, home, settings);
  assert.ok(existsSync(listFile(home)));
  await app.submit('/logout');
  await shown(app, 'Signed out');
  assert.ok(!existsSync(listFile(home)));
  assert.equal(loadCredentials(home).api_key, undefined);
  assert.equal(loadSettings(home).initialized, false);
});

test('/usage shows the limits of the plan with when they reset, then what this session used, and no cost', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app, drawn } = await terminal(t, home, settings);
  await app.submit('ping');
  const today = new Date();
  today.setHours(23, 59, 0, 0);
  const later = new Date(today.getFullYear() + 1, 0, 5, 9, 0);
  made.state.usage = {
    rolling: { status: 'ok', percent: 51.4, resetsAt: today.toISOString() },
    weekly: {
      status: 'rate-limited',
      percent: 100,
      resetsAt: later.toISOString(),
    },
    monthly: { status: 'ok', percent: 2 },
  };
  const session = [
    'this session',
    '  requests  1',
    '  tokens    ↑ 10 · ↓ 5',
    '  cache     N/A',
  ];
  await app.submit('/usage');
  assert.deepEqual(app.state.notices.slice(-2), [
    '› /usage',
    [
      'OpenCode Go',
      '  5 hours  ██████░░░░░░   51% · resets 23:59',
      '  week     ████████████  used up · resets Jan 5 09:00',
      '  month    ░░░░░░░░░░░░    2%',
      '',
      ...session,
    ].join('\n'),
  ]);
  assert.match(drawn.at(-1)!, /week {5}█{12} {2}used up · resets Jan 5 09:00/);
  // Nothing newer can be read: the numbers stand, with the time they are of
  made.state.usageStatus = 503;
  await app.submit('/usage');
  assert.match(
    app.state.notices.at(-1)!,
    /51% · resets 23:59\n[^]*\n {2}as of \d\d:\d\d\n\nthis session/,
  );
  // The footer names no cost either
  assert.doesNotMatch(drawn.at(-1)!, /\$\d/);
});

test('/usage does not wait for a slow service: the session stands at once, and the plan takes its place when it is read', async (t) => {
  let answer: (() => void) | undefined;
  const made = await service(t, {
    respond: (
      seen: { path: string },
      res: import('node:http').ServerResponse,
    ) => {
      // A turn that goes on until it is stopped
      if (!seen.path.startsWith('/v1/')) return true;
      if (seen.path !== '/v1/usage') return false;
      answer = () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ usage: made.state.usage }));
      };
      return true;
    },
  });
  const { home, settings } = await signedIn(t, made);
  const { app, key, runtime } = await terminal(t, home, settings);
  // While a turn runs, too
  const turn = app.submit('ping');
  await until(() => made.calls().length === 1);
  await app.submit('/usage');
  assert.ok(runtime.busy);
  assert.match(
    app.state.notices.at(-1)!,
    /^OpenCode Go · reading…\n\nthis session\n {2}requests {2}0\n/,
  );
  const count = app.state.notices.length;
  await key('h');
  assert.equal(app.state.draft, 'h');
  answer!();
  await shown(app, /^OpenCode Go\n {2}5 hours {2}█░{11} {3}11% · resets /);
  assert.equal(app.state.notices.length, count);
  assert.ok(!app.state.notices.some((note) => note.includes('reading…')));
  await runtime.cancel();
  await turn;
});

test('/usage says what it cannot know: a service away, a plan its vendor shows elsewhere, a connection without one', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app } = await terminal(t, home, settings);
  made.state.usageStatus = 503;
  await app.submit('/usage');
  assert.match(
    app.state.notices.at(-1)!,
    /^OpenCode Go · unavailable\n {2}OpenCode did not say what is used \(http 503\)\.\n\nthis session\n/,
  );
  // Pay as you go has no limits, and no price per call that Circle could show
  const payg = await service(t, { root: '/inference' });
  const other = await signedIn(t, payg);
  const paid = await terminal(t, other.home, other.settings);
  await paid.app.submit('/usage');
  assert.match(paid.app.state.notices.at(-1)!, /^this session\n/);
  assert.doesNotMatch(paid.app.state.notices.at(-1)!, /cost/);
  // An ordinary connection
  const plain = defaultSettings();
  plain.initialized = true;
  plain.auth.base_url = made.base + '/v1';
  plain.auth.model = 'some-model';
  const plainHome = scratch(t);
  saveCredentials({ api_key: 'fixture' }, plainHome);
  const third = await terminal(t, plainHome, plain);
  const asked = made.seen.length;
  await third.app.submit('/usage');
  assert.equal(
    third.app.state.notices.at(-1),
    'this session\n  requests  0\n  tokens    ↑ 0 · ↓ 0\n  cost      N/A',
  );
  // ChatGPT: OpenAI has no way to ask
  third.runtime.options.settings.auth.protocol = 'chatgpt';
  await third.app.submit('/usage');
  assert.match(
    third.app.state.notices.at(-1)!,
    /^ChatGPT plan\n {2}OpenAI offers no way to ask how much is left · https:\/\/chatgpt\.com\/settings\/usage shows it\n\nthis session\n/,
  );
  assert.doesNotMatch(third.app.state.notices.at(-1)!, /cost/);
  assert.equal(made.seen.length, asked);
});

test('a limit that is reached stops the turn, and the screen says which one and until when', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app } = await terminal(t, home, settings);
  made.state.limited = true;
  made.state.usage.weekly = {
    status: 'rate-limited',
    percent: 100,
    resetsAt: new Date(2027, 0, 5, 9, 0).toISOString(),
  };
  await app.submit('ping');
  await shown(app, 'the weekly limit of your OpenCode Go plan');
  assert.match(app.state.notices.at(-1)!, /resets 2027-01-05 09:00/);
  assert.equal(made.calls().length, 1);
  // Each other refusal in its own words too, not as a rejected key
  made.state.limited = false;
  made.state.forbidden.add('glm-5.4');
  await app.submit('again');
  await shown(
    app,
    /^✖ OpenCode does not let this key use glm-5\.4: Only for OpenCode\./,
  );
  made.state.forbidden.clear();
  made.state.subscribed = false;
  await app.submit('and again');
  await shown(app, /^✖ This key has no OpenCode Go plan: subscribe at/);
});

test('a model that the list now gives another API is said once, in the terminal and in a run without one', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { app, runtime } = await terminal(t, home, settings);
  made.state.answers.push({ thinking: 'hm', text: 'pong' });
  await app.submit('first');
  const row = made.state.rows.find(({ id }) => id === 'glm-5.4')!;
  row.recommended_api = 'messages';
  row.api = { messages: { base_url: '' } };
  await new OpenCodeLists(home).read(made.root, made.state.key);
  // The change of model makes a client by the list of now
  runtime.setModel('glm-5.4');
  const lines: string[] = [];
  // Without --verbose too: what is said once is not said again by the next run
  const progress = new HeadlessProgress(false, false, (line) => {
    lines.push(line);
  });
  runtime.bus.subscribe((event) => progress.event(event));
  await app.submit('ping');
  await app.submit('ping again');
  const said =
    'OpenCode now serves glm-5.4 over Messages (Chat Completions before) · reasoning of earlier answers is not sent back';
  assert.deepEqual(
    app.state.notices.filter((note) => note.includes('now serves')),
    [said],
  );
  assert.deepEqual(lines, ['  … ' + said]);
  // Nor is it kept back when a subagent's request was the first
  progress.event({
    kind: 'info',
    tags: { subagent: 'helper' },
    payload: {
      model_notice: {
        event: 'model_api_changed',
        model: 'glm-5.4',
        api: 'Messages',
        was: 'Chat Completions',
      },
    },
  } as unknown as CircleEvent);
  assert.deepEqual(lines, ['  … ' + said, '  … ' + said]);
});

test('set_model over RPC refuses a model that the plan does not list', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const { runtime } = await terminal(t, home, settings);
  const input = new PassThrough();
  const output: Record<string, any>[] = [];
  const running = runRpc(runtime, {
    input,
    write: (text) => {
      output.push(JSON.parse(text));
    },
  });
  for (const [id, modelId] of [
    ['a', 'nosuch'],
    ['b', 'gpt-6-luna'],
  ])
    input.write(JSON.stringify({ id, type: 'set_model', modelId }) + '\n');
  await until(() => output.some(({ id }) => id === 'b'));
  input.end();
  await running;
  const answer = (id: string) => output.find((record) => record.id === id)!;
  assert.equal(answer('a').success, false);
  assert.match(answer('a').error, /^nosuch is not in OpenCode Go's model list/);
  assert.equal(answer('b').success, true);
  assert.equal(runtime.harness.model.model, 'gpt-6-luna');
});

/** The program itself, on a data folder of the test. */
const circle = (home: string, ...args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', ...args],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            CIRCLE_HOME: home,
            CIRCLE_NO_MODELS_REFRESH: '1',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (data) => (out += data));
      child.stderr.on('data', (data) => (err += data));
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, out, err }));
    },
  );
test('--list-models prints an id a line with its name after it and what to know before choosing it, and searches both', async (t) => {
  const made = await service(t);
  const { home } = await signedIn(t, made);
  const run = (search: string) => circle(home, '--list-models', search);
  const [named, current] = await Promise.all([run('zenith'), run('glm')]);
  assert.deepEqual([named.code, named.out], [0, 'minimax-m4  Zenith Four\n']);
  assert.doesNotMatch(named.err, /the list of/);
  assert.equal(current.out, 'glm-5.4  GLM-5.4  (current)\n');
  assert.equal(
    (await run('beam')).out,
    'beam-contributor  BEAM-CONTRIBUTOR  trains on what it is sent · not in every region\n',
  );
  made.state.listStatus = 503;
  const kept = await run('zenith');
  assert.equal(kept.out, 'minimax-m4  Zenith Four\n');
  assert.match(kept.err, /^circle: the list of .* \(http 503\)\.$/m);
});

test("the plan's own address under custom goes on as the plan, in the card, in /login and in the line setup", async (t) => {
  for (const [address, saved, expected] of [
    ['https://opencode.ai/inference/go', undefined, 'opencode-go'],
    ['https://opencode.ai/inference/go/openai/v1/', undefined, 'opencode-go'],
    ['https://opencode.ai/inference', undefined, 'opencode'],
    ['https://opencode.ai/docs', undefined, undefined],
    ['https://opencode.ai.example.org/inference/go', undefined, undefined],
    ['http://127.0.0.1:9/go', undefined, undefined],
    ['http://127.0.0.1:9/go/v1', 'opencode-go', 'opencode-go'],
    ['http://127.0.0.1:9/going', 'opencode-go', undefined],
    ['not an address', undefined, undefined],
  ] as const)
    assert.equal(
      openCodeProvider(
        address,
        saved && {
          provider: saved,
          protocol: 'opencode',
          base_url: 'http://127.0.0.1:9/go',
        },
      ),
      expected,
      address,
    );
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  // Under custom the address in use is not offered: it answers nothing there. Typed, it is the plan's
  const { app, key, paste, list } = await terminal(t, home, settings);
  await app.submit('/login');
  for (const char of 'custom') await key(char);
  await key('enter');
  await until(() => /base url: ▏/.test(list()));
  await key('enter');
  assert.equal(app.state.picker!.title, 'Sign in · Enter a URL');
  paste(made.root);
  await key('enter');
  await until(() => /api key \(enter keeps the saved one\)/.test(list()));
  await key('enter');
  await until(() => /GLM-5\.4/.test(list()));
  // The last of the list is one to know of before it is used
  await key('up');
  await key('enter');
  await shown(
    app,
    /^Signed in to .* · model beam-contributor · trains on what it is sent · not in every region$/,
  );
  assert.deepEqual(loadSettings(home).auth, {
    ...settings.auth,
    model: 'beam-contributor',
  });
  // The line setup
  const {
    asked,
    said,
    settings: saved,
  } = await lineSetup(home, ['1', made.root, '', '1']);
  assert.equal(asked[1], 'API URL: ');
  assert.ok(said.includes('This is OpenCode Go plan.'));
  assert.deepEqual(saved?.auth, settings.auth);
});

test('enter on every question keeps the connection to the plan, at its own address, in the card, in /login and in the line setup', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made, 'minimax-m4');
  const same = (): void => {
    assert.deepEqual(loadSettings(home).auth, settings.auth);
    assert.equal(loadCredentials(home).api_key, made.state.key);
    made.seen.length = 0;
  };
  made.seen.length = 0;
  // circle --init
  const first = screen(t, home, settings);
  const done = first.app.initialize(true, true);
  await until(() => first.app.state.dialog?.title === 'which provider?');
  const { options, focus } = first.app.state.dialog!;
  assert.equal(options[focus], 'OpenCode Go plan');
  await first.key('enter');
  assert.equal(
    first.app.state.dialog!.placeholder,
    'enter keeps the saved key',
  );
  await first.key('enter');
  await until(() => first.app.state.dialog?.title === 'Which model?');
  await first.key('enter');
  assert.equal(await done, true);
  assert.equal(made.seen[0]?.path, '/v1/usage');
  same();
  // /login
  const { app, runtime, key, list } = await terminal(t, home, settings);
  await app.submit('/login');
  assert.match(list(), /> +OpenCode Go plan/);
  await key('enter');
  assert.match(app.state.picker!.title, /^Sign in to 127\.0\.0\.1:\d+\/infer/);
  await key('enter');
  await until(() => /> ● Zenith Four · current/.test(list()));
  await key('enter');
  await shown(app, /^Signed in to .* · model minimax-m4$/);
  same();
  await app.submit('ping');
  assert.equal(made.calls().at(-1)!.path, '/anthropic/v1/messages');
  assert.equal(runtime.harness.model.model, 'minimax-m4');
  // The line setup
  const { asked, settings: saved } = await lineSetup(home, ['', '', '']);
  assert.deepEqual(asked, [
    'number [3]: ',
    'API KEY (enter keeps the saved one):  (hidden)',
    'model [minimax-m4]: ',
  ]);
  assert.deepEqual(saved?.auth, settings.auth);
  same();
  // An ordinary connection is offered under custom, as ever
  const plain = structuredClone(settings);
  plain.auth = {
    ...plain.auth,
    provider: 'custom',
    protocol: 'openai',
    base_url: made.base + '/v1',
  };
  saveSettings(plain, home);
  const flow = new SetupFlow(home);
  assert.equal(flow.startsOn, undefined);
  flow.chooseProvider('opencode-go');
  assert.equal(flow.baseUrl, 'https://opencode.ai/inference/go');
  flow.chooseProvider('custom');
  assert.equal(flow.baseUrl, plain.auth.base_url);
  const ordinary = await lineSetup(home, ['', '1']);
  assert.deepEqual(ordinary.asked, [
    'number: ',
    'number: ',
    `API URL [${plain.auth.base_url}]: `,
  ]);
});

test('a key pasted behind an address, or while the service is asked, is not shown', async (t) => {
  const made = await service(t);
  const flow = new SetupFlow(scratch(t));
  flow.chooseProvider('opencode-go');
  const card = new SetupCard(flow);
  const drawn = (): string =>
    cardRows(card.state(), 100).map(stripAnsi).join('\n');
  card.paste(made.root);
  assert.ok(drawn().includes(made.root), 'an address alone can be read');
  card.paste('oc_sk_secret');
  assert.doesNotMatch(drawn(), /secret/);
  card.handle('enter', '');
  assert.equal(flow.error, 'Enter the address alone, then the key');
  assert.equal(flow.step, 'key');
  assert.doesNotMatch(drawn(), /secret/);
  // In /login while the answer is awaited
  let release = (): void => {};
  const slow = await service(t, {
    respond: ({ path }: { path: string }, res: ServerResponse) => {
      if (path !== '/v1/usage') return false;
      release = () => void res.writeHead(401).end('{}');
      return true;
    },
  });
  const { home, settings } = await signedIn(t, slow);
  const { app, key, paste, list } = await terminal(t, home, settings);
  await app.submit('/login');
  await key('enter');
  await until(() => /api key/.test(list()));
  paste(slow.root);
  await key('enter');
  paste(slow.state.key);
  await key('enter');
  await until(() => /asking /.test(list()));
  paste('oc_sk_secret');
  for (const char of 'oc_sk') await key(char);
  assert.doesNotMatch(list(), /oc_sk/);
  assert.equal(app.state.draft, '');
  release();
  await until(() => list().includes('did not accept this key'));
});

test('/models stands at once with the list it has, and a late answer moves neither a newer choice nor another conversation', async (t) => {
  const waiting: (() => void)[] = [];
  const held = { on: false };
  const made = await service(t, {
    respond: ({ path }: { path: string }, res: ServerResponse) => {
      if (path !== '/v1/models' || !held.on) return false;
      waiting.push(() =>
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ data: made.state.rows })),
      );
      return true;
    },
  });
  const { home, settings } = await signedIn(t, made);
  const { app, runtime, list } = await terminal(t, home, settings);
  made.state.rows.push({
    ...made.state.rows.find((row) => row.id === 'glm-5.4')!,
    id: 'glm-6',
    name: 'GLM-6',
  });
  held.on = true;
  await app.submit('/models');
  assert.ok(list().includes('Zenith Four'));
  assert.ok(!list().includes('GLM-6'));
  await until(() => waiting.length === 1);
  waiting.shift()!();
  await until(() => list().includes('GLM-6'));
  // Asked for first, answered last
  made.state.rows.push({ ...made.state.rows.at(-1)!, id: 'glm-7' });
  const first = app.submit('/models glm-7');
  await until(() => waiting.length === 1);
  await app.submit('/models minimax-m4');
  assert.equal(runtime.harness.model.model, 'minimax-m4');
  waiting.shift()!();
  await first;
  assert.equal(runtime.harness.model.model, 'minimax-m4');
  // The person has gone on to another conversation: what is said of the old one is not said there
  made.state.rows.push({ ...made.state.rows.at(-1)!, id: 'glm-8' });
  const late = app.submit('/models glm-8');
  await until(() => waiting.length === 1);
  await app.submit('/new');
  await until(() => app.runtime !== runtime);
  waiting.shift()!();
  await late;
  assert.equal(runtime.harness.model.model, 'glm-8');
  assert.ok(!app.state.notices.some((note) => note.includes('glm-8')));
  assert.notEqual(app.runtime!.harness.model.model, 'glm-8');
});

test('a login that was left writes no list after a logout, and a limit is used up only when it is reached', async (t) => {
  let answer: (() => void) | undefined;
  let held = false;
  const made = await service(t, {
    respond: ({ path }: { path: string }, res: ServerResponse) => {
      if (path !== '/v1/models' || !held) return false;
      answer = () =>
        void res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ data: made.state.rows }));
      return true;
    },
  });
  const { home, settings } = await signedIn(t, made);
  const { app, key, list } = await terminal(t, home, settings);
  held = true;
  await app.submit('/login');
  await key('enter');
  await until(() => /api key/.test(list()));
  await key('enter');
  await until(() => answer !== undefined);
  await key('escape');
  await app.submit('/logout');
  await shown(app, 'Signed out');
  answer!();
  await delay(100);
  assert.ok(!existsSync(listFile(home)));
  const line = (
    percent: number,
    reached: boolean,
    resetsAt?: string,
    more: { readAt?: string; problem?: string } = {},
  ) =>
    planUsageLine({
      state: 'read',
      plan: 'OpenCode Go',
      readAt: '',
      limits: [{ kind: 'rolling', status: '', percent, reached, resetsAt }],
      ...more,
    });
  assert.equal(line(99.6, false), '5 hours 99%');
  assert.equal(line(97, true), '5 hours used up');
  // The hour is enough for today, for another day the date stands before it
  const today = new Date();
  today.setHours(23, 59, 0, 0);
  const later = new Date(today.getFullYear() + 1, 0, 5, 9, 0);
  const used = (at: Date): string => line(100, true, at.toISOString());
  assert.equal(used(today), '5 hours used up until 23:59');
  assert.equal(used(later), '5 hours used up until Jan 5 09:00');
  const old = (at: Date): string =>
    line(4, false, undefined, { readAt: at.toISOString(), problem: 'away' });
  assert.equal(old(today), '5 hours 4% · as of 23:59');
  assert.equal(old(later), '5 hours 4% · as of Jan 5 09:00');
});

test('a print run says which command lists the models, for it takes none itself', async (t) => {
  const made = await service(t);
  const { home, settings } = await signedIn(t, made);
  const workspace = scratch(t);
  saveSettings(trustFolder(settings, workspace), home);
  const { code, out, err } = await circle(
    home,
    '-p',
    'ping',
    '-m',
    'nosuch',
    workspace,
  );
  assert.deepEqual([code, out], [1, '']);
  assert.equal(
    err.trimEnd().split('\n').at(-1),
    "✖ nosuch is not in OpenCode Go's model list · circle --list-models lists what it offers",
  );
  assert.equal(made.calls().length, 0);
});
