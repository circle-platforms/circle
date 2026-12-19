// The desktop's Hub connection and the components a Hub hosts: connecting by address or signing in with a user name and a
// password gives the desktop an MCP entry for each component the Hub lists, on the same sign-in; signing in again
// follows what the Hub lists; removing the Hub removes them. In-process controller, scripted model, isolated home, and a
// stand-in Hub on loopback (tests/hub-components-stub.ts).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { RuntimeController } from '../src/runtime-controller.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import { keptFor, savePluginLoginTokens } from '../../../src/mcp_auth.ts';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  saveSettingsChange,
  trustFolder,
} from '../../../src/settings.ts';
import type { RuntimeCommandName } from '../src/runtime-protocol.ts';
import { hubStub, type HubStub } from '../../../tests/hub-components-stub.ts';

const BED = { id: 'bed-manager', title: 'Test environments' };
const VERSIONS = { id: 'version-server', title: 'Versions' };

async function start(t: TestContext, hub: HubStub, signedIn = false) {
  const root = realpathSync.native(
    await mkdtemp(join(tmpdir(), 'circle-desktop-hub-components-')),
  );
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  const settings = trustFolder(defaultSettings(), workspace);
  saveSettings(settings, home);
  if (signedIn) {
    // A sign-in made earlier on this computer: the Hub's token, kept under its address
    hub.valid.add('login-token-earlier');
    savePluginLoginTokens(home, hub.mcpUrl, {
      token: 'login-token-earlier',
      username: 'synthetic-member',
    });
  }
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model: new ScriptedModel([]),
    emit: () => {},
  });
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  await controller.initialize();
  const call = async (
    name: RuntimeCommandName,
    payload: Record<string, unknown>,
  ) => {
    const reply = await controller.dispatch({
      id: randomUUID(),
      name,
      payload,
      sessionId: controller.snapshot().activeSessionId,
    });
    assert.equal(reply.ok, true, reply.error);
    return reply.data as Record<string, unknown> | undefined;
  };
  const servers = () => loadSettings(home).mcpServers;
  const row = (name: string) =>
    controller.snapshot().mcp.find((item) => item.name === name);
  /** Waits, as a turn does, for the syncs of local tools still going in the background. */
  const synced = () =>
    (
      controller as unknown as {
        runtime(workspace: string): {
          waitForExtensionChanges(signal: AbortSignal): Promise<void>;
        };
      }
    )
      .runtime(workspace)
      .waitForExtensionChanges(AbortSignal.timeout(10_000));
  return { controller, home, call, servers, row, synced };
}
const entryOf = (hub: HubStub, component: { id: string; title: string }) => ({
  type: 'http',
  url: hub.componentUrl(component.id),
  enabled: true,
  trust_annotations: true,
  sign_in_of: 'Hub',
  title: component.title,
  hub_component: component.id,
});
const toComponents = (hub: HubStub) =>
  hub.requests.filter((request) => request.path.startsWith('/components/'));

test('connecting a Hub by its address gives the desktop its components on the sign-in kept for the Hub, and says what it left out', async (t) => {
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
  const d = await start(t, hub, true);
  const reply = await d.call('hub-connect', { address: hub.address });
  assert.equal(reply?.endpoint, hub.mcpUrl);
  assert.deepEqual(reply?.componentsLeftOut, [
    "elsewhere: its address is not on the Hub's own origin",
  ]);
  assert.deepEqual(Object.keys(d.servers()), ['Hub', 'Hub-bed-manager']);
  assert.equal(d.servers()['Hub-bed-manager']!.sign_in_of, 'Hub');
  // Both are connected, the component's tools among the desktop's rows, and nothing was asked for a second time
  assert.equal(d.row('Hub')?.status, 'connected');
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  assert.deepEqual(
    d
      .row('Hub-bed-manager')
      ?.tools.map((tool) => tool.name)
      .sort(),
    [
      'mcp__Hub-bed-manager__bed_acquire',
      'mcp__Hub-bed-manager__bed_force_release',
      'mcp__Hub-bed-manager__bed_list',
    ],
  );
  assert.ok(toComponents(hub).length > 0);
  assert.ok(
    toComponents(hub).every(
      (request) => request.authorization === 'Bearer login-token-earlier',
    ),
  );
  assert.deepEqual(keptFor(d.home, hub.componentUrl('bed-manager')), {});
  assert.equal(JSON.stringify(d.servers()).includes('192.0.2.99'), false);
});

test('signing in with a user name and a password follows what the Hub lists: one listed later is added, one it stops listing is removed, one switched off stays off', async (t) => {
  const hub = await hubStub(t);
  hub.tools['version-server'] = [
    {
      name: 'list_builds',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
  ];
  hub.accounts.set('synthetic-member', 'synthetic-password');
  const d = await start(t, hub);
  const login = () =>
    d.call('hub-login', {
      address: hub.address,
      username: 'synthetic-member',
      password: 'synthetic-password',
    });
  // A Hub that hosts nothing: its entry, as always
  assert.equal((await login())?.username, 'synthetic-member');
  assert.deepEqual(Object.keys(d.servers()), ['Hub']);
  assert.equal(d.row('Hub')?.status, 'connected');
  // It hosts one later: signing in again brings it in
  hub.listed = [BED];
  await login();
  assert.deepEqual(Object.keys(d.servers()), ['Hub', 'Hub-bed-manager']);
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  // He switches it off; the Hub lists another one: the first stays off, the other is on
  saveSettingsChange(d.home, (settings) => {
    settings.mcpServers['Hub-bed-manager'] = {
      ...settings.mcpServers['Hub-bed-manager'],
      enabled: false,
    };
  });
  hub.listed = [BED, VERSIONS];
  await login();
  assert.equal(d.servers()['Hub-bed-manager']!.enabled, false);
  assert.equal(d.row('Hub-bed-manager')?.status, 'not connected');
  assert.equal(d.servers()['Hub-version-server']!.enabled, true);
  assert.equal(d.row('Hub-version-server')?.status, 'connected');
  // It stops listing the one: its entry goes with its connection
  hub.listed = [BED];
  await login();
  assert.deepEqual(Object.keys(d.servers()), ['Hub', 'Hub-bed-manager']);
  assert.equal(d.row('Hub-version-server'), undefined);
  assert.equal(d.row('Hub')?.status, 'connected');
});

test('removing the Hub removes its components with it and leaves what the person added', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const d = await start(t, hub, true);
  saveSettingsChange(d.home, (settings) => {
    settings.mcpServers = {
      mine: { type: 'stdio', command: 'synthetic-command-that-is-not-there' },
    };
  });
  await d.call('hub-connect', { address: hub.address });
  assert.deepEqual(Object.keys(d.servers()), [
    'mine',
    'Hub',
    'Hub-bed-manager',
  ]);
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  await d.call('hub-disconnect', {});
  assert.deepEqual(Object.keys(d.servers()), ['mine']);
  assert.equal(d.row('Hub'), undefined);
  assert.equal(d.row('Hub-bed-manager'), undefined);
  // And its sign-in is forgotten: nothing of it is kept for the Hub or for the component
  assert.equal(keptFor(d.home, hub.mcpUrl).tokens, undefined);
  const mark = hub.requests.length;
  await d.call('reload', {});
  assert.equal(hub.requests.length, mark, 'the Hub is not reached again');
});

test("the MCP servers page saves the rows of the components as they are, a row switched off there stays off, and the Hub's entry is not lost", async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const d = await start(t, hub, true);
  await d.call('hub-connect', { address: hub.address });
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  // The page lists the servers but the Hub, and saves what it lists; he switches the component off
  const rows = d.controller
    .snapshot()
    .mcp.filter((row) => row.name !== 'Hub')
    .map((row) => ({
      id: row.id,
      name: row.name,
      transport: row.transport,
      command: row.command,
      args: row.args,
      url: row.url,
      enabled: row.name === 'Hub-bed-manager' ? false : row.enabled,
    }));
  assert.deepEqual(
    rows.map((row) => row.name),
    ['Hub-bed-manager'],
  );
  await d.call('save-settings', { settings: {}, mcp: rows });
  assert.deepEqual(Object.keys(d.servers()).sort(), ['Hub', 'Hub-bed-manager']);
  assert.deepEqual(d.servers()['Hub-bed-manager'], {
    ...entryOf(hub, BED),
    enabled: false,
  });
  // It stays off when he signs in again, and the Hub stays connected
  hub.accounts.set('synthetic-member', 'synthetic-password');
  await d.call('hub-login', {
    address: hub.address,
    username: 'synthetic-member',
    password: 'synthetic-password',
  });
  assert.equal(d.servers()['Hub-bed-manager']!.enabled, false);
  assert.equal(d.row('Hub-bed-manager')?.status, 'not connected');
  assert.equal(d.row('Hub')?.status, 'connected');
});

test("the Hub extension's switch turns its components off with the Hub and on again with it, and leaves their own switches as they were", async (t) => {
  const hub = await hubStub(t, { components: [BED, VERSIONS] });
  hub.tools['version-server'] = [
    { name: 'list_builds', inputSchema: { type: 'object', properties: {} } },
  ];
  const d = await start(t, hub, true);
  await d.call('hub-connect', { address: hub.address });
  // One of the two he switched off himself
  saveSettingsChange(d.home, (settings) => {
    settings.mcpServers['Hub-version-server'] = {
      ...settings.mcpServers['Hub-version-server'],
      enabled: false,
    };
  });
  await d.call('reload', {});
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  assert.equal(d.row('Hub-version-server')?.status, 'not connected');
  const mark = hub.requests.length;
  // The extension off: the Hub is not connected anywhere, and neither is what signs in as it
  await d.call('save-settings', {
    settings: {},
    extensions: [{ name: 'hub', enabled: false }],
  });
  assert.equal(d.servers().Hub!.enabled, false);
  assert.equal(d.row('Hub')?.status, 'not connected');
  assert.equal(d.row('Hub-bed-manager')?.status, 'error');
  assert.equal(d.servers()['Hub-bed-manager']!.enabled, true);
  assert.equal(hub.requests.length, mark, 'nothing reached the Hub meanwhile');
  // On again: the Hub and the component are back, the one he switched off is not
  await d.call('save-settings', {
    settings: {},
    extensions: [{ name: 'hub', enabled: true }],
  });
  assert.equal(d.row('Hub')?.status, 'connected');
  assert.equal(d.row('Hub-bed-manager')?.status, 'connected');
  assert.equal(d.row('Hub-version-server')?.status, 'not connected');
  assert.equal(d.servers()['Hub-version-server']!.enabled, false);
});

test("what a Hub's local tools could not be installed for is said in the conversation, once, and the Hub's tools are offered all the same", async (t) => {
  const hub = await hubStub(t);
  // The Hub lists a pack with local tools that it then does not serve
  hub.answer = (request) =>
    request.tool === 'list_task_packs'
      ? JSON.stringify({
          call_result: 'ok',
          index: [{ pack: 'demo@1.0.0', title: 'Demo', kind: 'workflow' }],
          packs: [
            {
              pack: 'demo@1.0.0',
              digest: 'a'.repeat(64),
              local_tools: { count: 1 },
            },
          ],
        })
      : `ran ${request.tool}`;
  const d = await start(t, hub, true);
  await d.call('hub-connect', { address: hub.address });
  assert.equal(d.row('Hub')?.status, 'connected');
  await d.synced();
  const said = () =>
    d.controller
      .snapshot()
      .sessions.find(
        (row) => row.id === d.controller.snapshot().activeSessionId,
      )!
      .messages.filter((message) =>
        message.text.startsWith('Local tools of the MCP server "Hub"'),
      );
  assert.equal(said().length, 1);
  assert.equal(said()[0]!.role, 'notice');
  assert.match(said()[0]!.text, /were not installed: demo@1\.0\.0 \(/);
  // Connecting again finds the same, and says nothing more
  await d.call('hub-connect', { address: hub.address });
  await d.synced();
  assert.equal(said().length, 1);
});

test("the hub command in the desktop's conversation says where to sign in and that a component waits for it: the conversation there has no row for a sign-in that waits", async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const root = realpathSync.native(
    await mkdtemp(join(tmpdir(), 'circle-desktop-hub-command-')),
  );
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home);
  await mkdir(workspace);
  const settings = trustFolder(defaultSettings(), workspace);
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  saveSettings(settings, home);
  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model: new ScriptedModel([]),
    emit: () => {},
  });
  t.after(async () => {
    await controller.close();
    await rm(root, { recursive: true, force: true });
  });
  await controller.initialize();
  const id = controller.snapshot().activeSessionId;
  const reply = await controller.dispatch({
    id: randomUUID(),
    name: 'custom-command',
    sessionId: id,
    payload: { name: 'hub', args: hub.address },
  });
  assert.equal(reply.ok, true, reply.error);
  const said = controller
    .snapshot()
    .sessions.find((session) => session.id === id)!
    .messages.filter((message) => message.role === 'notice')
    .map((message) => message.text)
    .join('\n');
  assert.match(
    said,
    /Hub saved: http:\/\/127\.0\.0\.1:\d+\/mcp\. Sign in on this page: http:\/\/127\.0\.0\.1:\d+\/authorize/,
  );
  assert.match(
    said,
    /Hub component Test environments saved as Hub-bed-manager; it connects once you have signed in to the Hub\./,
  );
});
