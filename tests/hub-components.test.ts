// The Hub extension and the components a Hub hosts: connecting a Hub by its address also gives Circle an ordinary MCP
// entry for each component its discovery document lists, on the member's one sign-in. A stand-in Hub on loopback
// (hub-components-stub.ts) lists them and takes the Bearer token of a signed-in person at its own endpoint and at each
// component's. Real effects are checked: the entries in settings.json, what is kept in the Circle home, which request
// carried which token, and the tools the model is offered and what runs without asking.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  HUB_SERVER,
  followHubComponents,
  hubComponentEntries,
  removeHub,
} from '../src/hub_connection.js';
import { keptFor, savePluginLoginTokens } from '../src/mcp_auth.js';
import { AgentRuntime } from '../src/runtime.js';
import { submitAnswer } from '../src/secret_prompt.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  saveSettingsChange,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { ToolCall } from '../src/types.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';
import { hubStub, type HubStub } from './hub-components-stub.js';
import { fakeHub } from './story/support/fake-hub.js';

type TestContext = Parameters<typeof scratch>[0];
type Settings = ReturnType<typeof defaultSettings>;
const BED = { id: 'bed-manager', title: 'Test environments' };
const VERSIONS = { id: 'version-server', title: 'Versions' };

/** A browser that opens the sign-in page and follows its redirect to Circle's loopback address. */
const browser = (opened: string[]) => async (url: string) => {
  opened.push(url);
  const page = await fetch(url, { redirect: 'manual' });
  const location = page.headers.get('location');
  if (location) await fetch(location);
};

/** Circle with the Hub extension on, started as it is when a person opens it. */
async function circle(
  t: TestContext,
  options: {
    /** Settings, and what is kept in the home, written before it starts: a Hub connected earlier. */
    before?: (settings: Settings, home: string) => void;
    /** What a person types when asked for a user name or a password. */
    answers?: string[];
    model?: ConstructorParameters<typeof ScriptedModel>[0];
    approve?: (call: ToolCall) => void;
    /** Called with the home once settings.json is written, before Circle starts. */
    saved?: (home: string) => void;
    /** The interface the command runs in shows a sign-in that waits, as the terminal does. */
    showsSignIns?: boolean;
  } = {},
) {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  options.before?.(settings, home);
  saveSettings(settings, home);
  options.saved?.(home);
  const opened: string[] = [];
  const answers = [...(options.answers ?? [])];
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model: new ScriptedModel(options.model ?? []),
      openUrl: browser(opened),
      approve: async (call) => {
        options.approve?.(call);
        return 'approve';
      },
      secret: async (request) => {
        const next = answers.shift();
        assert.ok(next !== undefined, `unexpected prompt: ${request.question}`);
        await submitAnswer(home, request.id, next);
      },
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  const notices: string[] = [];
  const run = (args: string) =>
    runtime.extensions
      .commands()
      .get('hub')!
      .handler(args, {
        workspace,
        toast: (message) => notices.push(message),
        append: (message) => notices.push(message),
        sendUserMessage: () => {},
        ...(options.showsSignIns ? { showsSignIns: true } : {}),
      });
  const servers = () => loadSettings(home).mcpServers;
  const connected = (name: string) => runtime.mcp.isConnected(name);
  const tools = () => runtime.harness.tools.map((tool) => tool.name);
  return { runtime, home, opened, notices, run, servers, connected, tools };
}
const toComponents = (hub: HubStub) =>
  hub.requests.filter((request) => request.path.startsWith('/components/'));
const entryOf = (hub: HubStub, component: { id: string; title: string }) => ({
  type: 'http',
  url: hub.componentUrl(component.id),
  enabled: true,
  trust_annotations: true,
  sign_in_of: 'Hub',
  title: component.title,
  hub_component: component.id,
});

test('in an interface that shows a sign-in that waits, the command says nothing of the Hub or of its component while they wait', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const c = await circle(t, { showsSignIns: true });
  await c.run(hub.address);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  assert.deepEqual(c.notices, []);
  await until(() => c.connected(HUB_SERVER) && c.connected('Hub-bed-manager'), {
    label: () => `both connected: ${c.runtime.mcp.describe()}`,
  });
});

test('connecting a Hub that hosts a component by its address also gives Circle the component, on the one sign-in', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const c = await circle(t);
  await c.run(hub.address);
  // The Hub's entry and one for the component are saved, the second signing in as the first
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  assert.deepEqual(c.servers()['Hub-bed-manager'], entryOf(hub, BED));
  // The Hub waits for its sign-in on the page; the component says nothing of one of its own
  const said = c.notices.join('\n');
  assert.match(
    said,
    /Sign in on this page: http:\/\/127\.0\.0\.1:\d+\/authorize/,
  );
  assert.match(
    said,
    /Hub component Test environments saved as Hub-bed-manager; it connects once you have signed in to the Hub\./,
  );
  // The model is offered the tools of both once they are connected, a moment after the sign-in
  await until(
    () =>
      c.connected(HUB_SERVER) &&
      c.connected('Hub-bed-manager') &&
      c.tools().includes('mcp__Hub__list_task_packs') &&
      c.tools().includes('mcp__Hub-bed-manager__bed_list'),
    {
      label: () =>
        `both connected after the one sign-in: ${c.runtime.mcp.describe()}`,
    },
  );
  assert.equal(c.opened.length, 1, 'one sign-in page');
  assert.equal(hub.authorizations.length, 1);
  assert.equal(hub.clients.length, 1);
  // What the model is offered: the Hub's tools and the component's
  assert.ok(c.tools().includes('mcp__Hub__list_task_packs'));
  assert.ok(c.tools().includes('mcp__Hub-bed-manager__bed_list'));
  // One sign-in is kept, under the Hub's address; every request of the component carried its token
  const token = keptFor(c.home, hub.mcpUrl).tokens?.access_token;
  assert.ok(token);
  assert.deepEqual(keptFor(c.home, hub.componentUrl('bed-manager')), {});
  assert.ok(toComponents(hub).length > 0);
  assert.ok(
    toComponents(hub).every(
      (request) => request.authorization === `Bearer ${token}`,
    ),
  );
  // Connecting again asks for no second sign-in and leaves the component as it is
  const starts = toComponents(hub).filter(
    (request) => request.method === 'initialize',
  ).length;
  c.notices.length = 0;
  await c.run(hub.address);
  assert.equal(c.opened.length, 1);
  assert.equal(
    toComponents(hub).filter((request) => request.method === 'initialize')
      .length,
    starts,
  );
  assert.ok(c.connected('Hub-bed-manager'));
});

test('signing in with a user name and a password gives the component the same sign-in', async (t) => {
  const hub = await hubStub(t, { components: [BED, VERSIONS] });
  hub.tools['version-server'] = [
    {
      name: 'list_builds',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
  ];
  hub.accounts.set('synthetic-member', 'synthetic-password-never-kept');
  const c = await circle(t, {
    answers: ['synthetic-member', 'synthetic-password-never-kept'],
  });
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [
    HUB_SERVER,
    'Hub-bed-manager',
    'Hub-version-server',
  ]);
  await until(
    () =>
      c.connected(HUB_SERVER) &&
      c.connected('Hub-bed-manager') &&
      c.connected('Hub-version-server'),
    { label: () => c.runtime.mcp.describe() },
  );
  assert.deepEqual(c.opened, [], 'no page was opened');
  const said = c.notices.join('\n');
  assert.match(
    said,
    /Hub connected: http:\/\/127\.0\.0\.1:\d+\/mcp · 1 tools\./,
  );
  assert.match(
    said,
    /Hub component Test environments connected as Hub-bed-manager · 3 tools\./,
  );
  assert.match(
    said,
    /Hub component Versions connected as Hub-version-server · 1 tools\./,
  );
  // The one token the Hub gave is the one all three carried
  const token = keptFor(c.home, hub.mcpUrl).tokens?.access_token;
  assert.ok(token);
  assert.equal(
    hub.requests.every(
      (request) => request.authorization === `Bearer ${token}`,
    ),
    true,
  );
  assert.equal(new Set(hub.requests.map((request) => request.path)).size, 3);
  assert.equal(
    JSON.stringify(c.notices).includes('synthetic-password-never-kept'),
    false,
  );
});

test('a Hub that lists no component is connected as it always was: its entry, and not a line more', async (t) => {
  const hub = await hubStub(t);
  hub.accounts.set('synthetic-member', 'synthetic-password');
  const c = await circle(t, {
    answers: ['synthetic-member', 'synthetic-password'],
  });
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER]);
  assert.deepEqual(c.notices, [`Hub connected: ${hub.mcpUrl} · 1 tools.`]);
  assert.deepEqual(
    hub.requests.filter((request) => request.path !== '/mcp'),
    [],
  );
});

test('the components follow what the Hub lists at the next connection: one listed later is added, one it stops listing is taken away, and one he switched off stays off', async (t) => {
  const hub = await hubStub(t);
  hub.tools['version-server'] = [
    { name: 'list_builds', inputSchema: { type: 'object', properties: {} } },
  ];
  hub.accounts.set('synthetic-member', 'synthetic-password');
  // The user name is asked for once; it is remembered, and each sign-in asks for the password
  const c = await circle(t, {
    answers: ['synthetic-member', ...Array(5).fill('synthetic-password')],
  });
  // The Hub hosts none
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER]);
  // It starts to host one (an upgrade), and he connects again: the entry is there, connected, with its tools
  hub.listed = [BED];
  c.notices.length = 0;
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  await until(
    () =>
      c.connected('Hub-bed-manager') &&
      c.tools().includes('mcp__Hub-bed-manager__bed_list'),
    { label: () => c.runtime.mcp.describe() },
  );
  assert.match(
    c.notices.join('\n'),
    /Hub component Test environments connected as Hub-bed-manager/,
  );
  // He switches it off, and the Hub lists one more: the first stays off, the other is on
  saveSettingsChange(c.home, (settings) => {
    settings.mcpServers['Hub-bed-manager'] = {
      ...settings.mcpServers['Hub-bed-manager'],
      enabled: false,
    };
  });
  hub.listed = [BED, VERSIONS];
  await c.run(`login ${hub.address}`);
  assert.equal(c.servers()['Hub-bed-manager']!.enabled, false);
  assert.equal(c.servers()['Hub-version-server']!.enabled, true);
  await until(() => c.connected('Hub-version-server'), {
    label: () => c.runtime.mcp.describe(),
  });
  assert.equal(c.connected('Hub-bed-manager'), false);
  assert.ok(
    !c.tools().some((name) => name.startsWith('mcp__Hub-bed-manager__')),
  );
  // It stops listing one: its entry goes with its connection and its tools, and the Hub stays connected
  hub.listed = [BED];
  c.notices.length = 0;
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  assert.equal(c.connected('Hub-version-server'), false);
  assert.ok(
    !c.tools().some((name) => name.startsWith('mcp__Hub-version-server__')),
  );
  assert.ok(c.connected(HUB_SERVER));
  assert.match(
    c.notices.join('\n'),
    /The Hub no longer lists Hub-version-server; removed\./,
  );
  // And none at all
  hub.listed = [];
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER]);
  assert.deepEqual(
    c.runtime.mcp.status.map((row) => row.name),
    [HUB_SERVER],
  );
});

test("a component that is not on the Hub's own origin, and a list that is wrong, are left out and said once; the others are still taken", async (t) => {
  const hub = await hubStub(t, {
    components: [
      BED,
      {
        id: 'elsewhere',
        title: 'Elsewhere',
        endpoint: 'https://192.0.2.99/components/elsewhere/mcp',
      },
    ],
  });
  hub.accounts.set('synthetic-member', 'synthetic-password');
  const c = await circle(t, {
    answers: ['synthetic-member', 'synthetic-password', 'synthetic-password'],
  });
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  const left = c.notices.filter((line) =>
    line.startsWith('Hub components left out'),
  );
  assert.deepEqual(left, [
    "Hub components left out: elsewhere: its address is not on the Hub's own origin.",
  ]);
  assert.equal(JSON.stringify(c.servers()).includes('192.0.2.99'), false);
  // A list that is not a list: nothing is taken, the Hub is connected as before, and it is said
  hub.rawComponents = 'bed-manager';
  c.notices.length = 0;
  await c.run(`login ${hub.address}`);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER]);
  assert.ok(c.connected(HUB_SERVER));
  assert.match(
    c.notices.join('\n'),
    /Hub components left out: its list of components is not a list\./,
  );
});

test("one of the person's own entries that has the name of a component is left as it is, and said", async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  hub.accounts.set('synthetic-member', 'synthetic-password');
  const own = { type: 'stdio', command: 'synthetic-command-that-is-not-there' };
  const c = await circle(t, {
    before: (settings) => {
      settings.mcpServers = { 'Hub-bed-manager': own };
    },
    answers: ['synthetic-member', 'synthetic-password'],
  });
  await c.run(`login ${hub.address}`);
  assert.deepEqual(c.servers()['Hub-bed-manager'], own);
  assert.match(
    c.notices.join('\n'),
    /Hub components not added, since you have servers of these names: Hub-bed-manager\./,
  );
});

/** Circle started with a Hub connected earlier: its entry and its sign-in are kept, and the extension loads. */
const startedWithHub =
  (hub: HubStub, also: Record<string, unknown> = {}) =>
  (settings: Settings, home: string) => {
    hub.valid.add('login-token-earlier');
    savePluginLoginTokens(home, hub.mcpUrl, {
      token: 'login-token-earlier',
      username: 'synthetic-member',
    });
    settings.mcpServers = {
      [HUB_SERVER]: {
        type: 'http',
        url: hub.mcpUrl,
        enabled: true,
        placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
      },
      ...also,
    };
  };

test('a Circle that starts with a Hub connected earlier follows what the Hub lists now, with no command', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const c = await circle(t, { before: startedWithHub(hub) });
  await until(() => c.connected('Hub-bed-manager'), {
    label: () =>
      `the component the Hub lists since: ${c.runtime.mcp.describe()}`,
  });
  assert.deepEqual(c.servers()['Hub-bed-manager'], entryOf(hub, BED));
  assert.deepEqual(c.notices, [], 'nothing was said');
  assert.equal(c.opened.length, 0);
  // The Hub stops listing it: the next start has none
  hub.listed = [];
  const again = await circle(t, {
    before: (settings, home) => {
      startedWithHub(hub, { 'Hub-bed-manager': entryOf(hub, BED) })(
        settings,
        home,
      );
    },
  });
  await until(() => !('Hub-bed-manager' in again.servers()), {
    label: () => JSON.stringify(Object.keys(again.servers())),
  });
  assert.equal(again.connected('Hub-bed-manager'), false);
  assert.ok(again.connected(HUB_SERVER));
});

test('a Circle that starts with the components the Hub lists leaves settings.json as it was, and still asks the Hub', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  // Writing a file puts a new one in its place: the file is the same one when nothing wrote it
  let written: { bytes: Buffer; file: number } | undefined;
  const c = await circle(t, {
    before: startedWithHub(hub, {
      'Hub-bed-manager': entryOf(hub, BED),
    }),
    saved: (home) => {
      const path = join(home, 'settings.json');
      written = { bytes: readFileSync(path), file: statSync(path).ino };
    },
  });
  await until(() => hub.discoveries > 0, { label: 'the Hub to be asked' });
  // Closing waits for what the extension still does in the background
  await c.runtime.close();
  const path = join(c.home, 'settings.json');
  assert.deepEqual(readFileSync(path), written?.bytes);
  assert.equal(statSync(path).ino, written?.file);
});

test('a Hub that does not answer when Circle starts changes nothing: its components stay', async (t) => {
  // Something at the Hub's address that answers nothing a Hub does
  const silent = createServer((request, response) => {
    request.resume();
    response.writeHead(404).end();
  });
  cleanupServer(t, silent);
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const address = silent.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;
  const entry = {
    type: 'http',
    url: `${origin}/components/bed-manager/mcp`,
    enabled: true,
    trust_annotations: true,
    sign_in_of: 'Hub',
    hub_component: 'bed-manager',
  };
  const c = await circle(t, {
    before: (settings) => {
      settings.mcpServers = {
        [HUB_SERVER]: { type: 'http', url: `${origin}/mcp`, enabled: true },
        'Hub-bed-manager': entry,
      };
    },
  });
  // Closing waits for what the extension still does in the background: whatever it was going to change, it has
  await c.runtime.close();
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  assert.deepEqual(c.servers()['Hub-bed-manager'], entry);
});

test('the tools of a component the model is offered: those that only read run without asking, those that ask for the person ask', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const asked: string[] = [];
  const call = (id: string, name: string): ToolCall => ({ id, name, args: {} });
  const c = await circle(t, {
    before: startedWithHub(hub, {
      'Hub-bed-manager': entryOf(hub, BED),
    }),
    approve: (request) => asked.push(request.name),
    model: [
      {
        message: {
          id: 'm1',
          role: 'assistant',
          content: '',
          tool_calls: [
            call('c1', 'mcp__Hub-bed-manager__bed_list'),
            call('c2', 'mcp__Hub-bed-manager__bed_acquire'),
            call('c3', 'mcp__Hub-bed-manager__bed_force_release'),
          ],
        },
      },
      { message: { id: 'm2', role: 'assistant', content: 'done' } },
    ],
  });
  await until(() => c.connected('Hub-bed-manager'), {
    label: () => c.runtime.mcp.describe(),
  });
  await c.runtime.harness.run('use the environments');
  assert.deepEqual(asked, [
    'mcp__Hub-bed-manager__bed_acquire',
    'mcp__Hub-bed-manager__bed_force_release',
  ]);
  const calls = toComponents(hub).filter((request) => request.tool);
  assert.deepEqual(
    calls.map((request) => request.tool),
    ['bed_list', 'bed_acquire', 'bed_force_release'],
  );
  // Each call carried the member's own Hub token
  assert.ok(
    calls.every(
      (request) => request.authorization === 'Bearer login-token-earlier',
    ),
  );
});

test('the stand-in Hub of the story tests lists components only when it is asked to, and the extension saves what it lists', async (t) => {
  const plain = await fakeHub(t);
  const discovery = async (hub: { origin: string }) =>
    (await (
      await fetch(`${hub.origin}/.well-known/knowledge-sync`)
    ).json()) as Record<string, unknown>;
  assert.equal('components' in (await discovery(plain)), false);
  const hub = await fakeHub(t, {
    components: [{ id: 'bed-manager', title: 'Test environments' }],
  });
  assert.deepEqual((await discovery(hub)).components, [
    {
      id: 'bed-manager',
      title: 'Test environments',
      endpoint: `${hub.origin}/components/bed-manager/mcp`,
    },
  ]);
  const c = await circle(t);
  await c.run(hub.address);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER, 'Hub-bed-manager']);
  assert.equal(
    c.servers()['Hub-bed-manager']!.url,
    `${hub.origin}/components/bed-manager/mcp`,
  );
  // What the Hub lists can change while it runs
  hub.components = [];
  await c.run(hub.address);
  assert.deepEqual(Object.keys(c.servers()), [HUB_SERVER]);
});

test('a listing read while the Hub was removed, or while its entry was pointed at another Hub, brings no component back', () => {
  const endpoint = 'http://192.0.2.10:7420/mcp';
  const listed = [
    {
      id: 'bed-manager',
      title: 'Bed manager',
      endpoint: 'http://192.0.2.10:7420/components/bed-manager/mcp',
    },
  ];
  const connected = () => {
    const settings = defaultSettings();
    settings.mcpServers = {
      mine: { type: 'stdio', command: 'synthetic-command' },
      [HUB_SERVER]: { type: 'http', url: endpoint },
    };
    return settings;
  };
  // While the Hub's entry is there, the listing is followed
  const kept = connected();
  assert.deepEqual(followHubComponents(kept, endpoint, listed)?.added, [
    'Hub-bed-manager',
  ]);
  assert.deepEqual(Object.keys(hubComponentEntries(kept)), ['Hub-bed-manager']);
  // He removed the Hub while the listing was on its way: its components went with it and do not come back
  removeHub(kept);
  assert.deepEqual(Object.keys(kept.mcpServers), ['mine']);
  assert.equal(followHubComponents(kept, endpoint, listed), undefined);
  assert.deepEqual(Object.keys(kept.mcpServers), ['mine']);
  // He connected another Hub meanwhile: the first one's listing is not brought into it
  const moved = connected();
  moved.mcpServers = {
    ...moved.mcpServers,
    [HUB_SERVER]: { type: 'http', url: 'http://192.0.2.20:7420/mcp' },
  };
  assert.equal(followHubComponents(moved, endpoint, listed), undefined);
  assert.deepEqual(Object.keys(hubComponentEntries(moved)), []);
});
