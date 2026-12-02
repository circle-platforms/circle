// A server entry that signs in as another (`sign_in_of`): the sign-in of a Hub serves the components it hosts. The
// Hub is a stand-in on loopback that takes only a signed-in person's token, at its own endpoint and at one for each
// component. Real effects are checked: what reached the Hub (which request carried which token, and that none went
// anywhere else), what is kept in the Circle home, and the tools offered.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { test } from 'node:test';
import {
  forgetAuthorization,
  keptFor,
  mcpAuthPath,
  savePluginLoginTokens,
} from '../src/mcp_auth.js';
import { needsSignInOf } from '../src/mcp_config.js';
import {
  McpManager,
  SIGN_IN_WAITING,
  buildMcpConnections,
} from '../src/mcp_loader.js';
import { writePrivateJson } from '../src/settings.js';
import { cleanup, cleanupServer, scratch, until } from './helpers.js';
import { hubStub, type HubStub } from './hub-components-stub.js';

const context = { sessionId: 'test', signal: new AbortController().signal };

/** A browser that opens the sign-in page and follows its redirect to Circle's loopback address. */
const browser = (opened: string[]) => async (url: string) => {
  opened.push(url);
  const page = await fetch(url, { redirect: 'manual' });
  const location = page.headers.get('location');
  if (location) await fetch(location);
};

/** The Hub's entry and the entry of its component, as the Hub extension writes them. */
const entries = (hub: HubStub, extra: Record<string, unknown> = {}) => ({
  Hub: { type: 'http', url: hub.mcpUrl },
  'Hub-bed-manager': {
    type: 'http',
    url: hub.componentUrl('bed-manager'),
    enabled: true,
    trust_annotations: true,
    sign_in_of: 'Hub',
    ...extra,
  },
});

const hubWithComponent = (t: Parameters<typeof scratch>[0], options = {}) =>
  hubStub(t, {
    components: [{ id: 'bed-manager', title: 'Test environments' }],
    ...options,
  });

function manager(
  t: Parameters<typeof scratch>[0],
  home: string,
  services: Record<string, unknown> = {},
) {
  const made = new McpManager(scratch(t), 5000, undefined, {
    home,
    ...services,
  });
  cleanup(t, () => made.close());
  return made;
}

const rowOf = (made: McpManager, name: string) =>
  made.status.find((row) => row.name === name)!;
const both = (made: McpManager) =>
  made.isConnected('Hub') && made.isConnected('Hub-bed-manager');
const toComponent = (hub: HubStub) =>
  hub.requests.filter((request) => request.path.startsWith('/components/'));
const toolOf = (made: McpManager, name: string) =>
  made.tools.find((tool) => tool.name === name)!;

/** A person signed in to the Hub the way the Hub extension's /hub login does it. */
function signedInByPlugin(hub: HubStub, home: string, token = 'login-token-1') {
  hub.valid.add(token);
  savePluginLoginTokens(home, hub.mcpUrl, {
    token,
    username: 'synthetic-member',
  });
  return token;
}

test("a server that signs in as another is sent that one's token, asks for none of its own, and keeps none", async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const token = signedInByPlugin(hub, home);
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  // The component's tools are offered next to the Hub's, under the entry of the component
  assert.deepEqual(made.tools.map((tool) => tool.name).sort(), [
    'mcp__Hub-bed-manager__bed_acquire',
    'mcp__Hub-bed-manager__bed_force_release',
    'mcp__Hub-bed-manager__bed_list',
    'mcp__Hub__list_task_packs',
  ]);
  assert.equal(
    await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context),
    'ran bed_list on bed-manager',
  );
  // Every request of the component carried the Hub's token, the first one too; none was sent without
  const sent = toComponent(hub);
  assert.ok(sent.length >= 4);
  assert.ok(
    sent.every((request) => request.authorization === `Bearer ${token}`),
  );
  // The sign-in is the Hub entry's alone: nothing is kept for the component, no page was asked for
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
  assert.equal(keptFor(home, hub.mcpUrl).tokens?.access_token, token);
  assert.deepEqual(hub.authorizations, []);
  assert.deepEqual(hub.clients, []);
  // /mcp says whose sign-in it is
  assert.match(
    made.describe(),
    /Hub-bed-manager {2}http[^\n]*\n {4}signs in as Hub/,
  );
  assert.equal(rowOf(made, 'Hub-bed-manager').signInOf, 'Hub');
});

test('one sign-in in the browser serves the Hub and its component: the component never asks for one', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const opened: string[] = [];
  const made = manager(t, home, { openUrl: browser(opened) });
  await made.load(entries(hub));
  // The Hub waits for its sign-in; the component waits for the Hub's and sent nothing meanwhile
  assert.equal(rowOf(made, 'Hub').error, SIGN_IN_WAITING);
  assert.equal(rowOf(made, 'Hub-bed-manager').error, needsSignInOf('Hub'));
  assert.equal(rowOf(made, 'Hub-bed-manager').authorize, undefined);
  assert.deepEqual(toComponent(hub), []);
  await until(() => both(made), {
    label: () =>
      `both to be connected after the one sign-in: ${made.describe()}`,
  });
  assert.equal(opened.length, 1, 'one sign-in page');
  assert.equal(hub.clients.length, 1, 'one registration');
  assert.equal(hub.authorizations.length, 1);
  const token = keptFor(home, hub.mcpUrl).tokens?.access_token;
  assert.ok(token);
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
  assert.ok(
    toComponent(hub).every(
      (request) => request.authorization === `Bearer ${token}`,
    ),
  );
  assert.equal(rowOf(made, 'Hub-bed-manager').error, '');
  assert.ok(
    made.tools.some((tool) => tool.name === 'mcp__Hub-bed-manager__bed_list'),
  );
});

test('one sign-in by the device code serves the Hub and its component as well', async (t) => {
  const hub = await hubWithComponent(t, { device: true });
  hub.approved = true;
  const home = scratch(t);
  const opened: string[] = [];
  const made = manager(t, home, {
    openUrl: async (url: string) => void opened.push(url),
  });
  await made.load(entries(hub));
  await until(
    () =>
      /^enter the code BCDF-GHJK on the sign-in page/.test(
        rowOf(made, 'Hub').error,
      ),
    {
      label: 'the code to be shown',
    },
  );
  assert.equal(rowOf(made, 'Hub-bed-manager').error, needsSignInOf('Hub'));
  await until(() => both(made), {
    timeout: 20_000,
    label: () => `both to be connected after the code: ${made.describe()}`,
  });
  assert.equal(opened.length, 1);
  assert.equal(hub.devices.length, 1, 'one code asked for');
  const token = keptFor(home, hub.mcpUrl).tokens?.access_token;
  assert.ok(token);
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
  assert.ok(
    toComponent(hub).every(
      (request) => request.authorization === `Bearer ${token}`,
    ),
  );
});

/** A person who signed in once in the browser: what the Hub kept for him is in the home, and nothing is connected. */
async function signedInOnce(t: Parameters<typeof scratch>[0], hub: HubStub) {
  const home = scratch(t);
  const first = manager(t, home, { openUrl: browser([]) });
  await first.load({ Hub: entries(hub).Hub });
  await until(() => first.isConnected('Hub'), { label: 'the first sign-in' });
  await first.close();
  return home;
}
/** The kept access token ran out, by the clock and at the Hub. */
function expired(home: string, hub: HubStub) {
  const raw = JSON.parse(readFileSync(mcpAuthPath(home), 'utf8')) as {
    servers: Record<
      string,
      { expires_at?: number; tokens?: { access_token: string } }
    >;
  };
  const kept = raw.servers[hub.mcpUrl]!;
  hub.valid.delete(kept.tokens!.access_token);
  kept.expires_at = Date.now() - 1000;
  writePrivateJson(mcpAuthPath(home), raw);
}
const renewals = (hub: HubStub) =>
  hub.exchanges.filter((form) => form.get('grant_type') === 'refresh_token');

test('a token that ran out is renewed once, for the Hub and its component together, and both have the new one', async (t) => {
  const hub = await hubWithComponent(t);
  const home = await signedInOnce(t, hub);
  const old = keptFor(home, hub.mcpUrl).tokens!.access_token;
  expired(home, hub);
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  assert.equal(renewals(hub).length, 1, 'one renewal');
  const fresh = keptFor(home, hub.mcpUrl).tokens!.access_token;
  assert.notEqual(fresh, old);
  // The component's requests carry the renewed token, and it has none kept of its own
  assert.ok(
    toComponent(hub).every(
      (request) => request.authorization === `Bearer ${fresh}`,
    ),
  );
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
});

test('a token the Hub refuses while connected is renewed and the call goes again; a renewed token is the one sent next', async (t) => {
  const hub = await hubWithComponent(t);
  const home = await signedInOnce(t, hub);
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  const before = keptFor(home, hub.mcpUrl).tokens!.access_token;
  // The Hub stops taking the token (it ran out there); the refresh token still works
  hub.valid.delete(before);
  const answer = await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run(
    {},
    context,
  );
  assert.equal(answer, 'ran bed_list on bed-manager');
  assert.equal(renewals(hub).length, 1);
  const after = keptFor(home, hub.mcpUrl).tokens!.access_token;
  assert.notEqual(after, before);
  const calls = toComponent(hub).filter(
    (request) => request.tool === 'bed_list',
  );
  assert.deepEqual(
    calls.map((request) => request.authorization),
    [`Bearer ${before}`, `Bearer ${after}`],
  );
  // The next call needs no renewal
  await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context);
  assert.equal(renewals(hub).length, 1);
  assert.equal(toComponent(hub).at(-1)!.authorization, `Bearer ${after}`);
});

test('a sign-in that cannot be renewed says to sign in to the Hub, and signing in again is followed with no step more', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const first = signedInByPlugin(hub, home, 'login-token-1');
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  // The Hub ended the sign-in
  hub.valid.clear();
  await assert.rejects(
    toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context),
    /could not use the sign-in of Hub \(HTTP 401\): sign in to Hub again \(\/mcp reconnect Hub\)/,
  );
  assert.equal(rowOf(made, 'Hub-bed-manager').error, needsSignInOf('Hub'));
  assert.equal(toComponent(hub).at(-1)!.authorization, `Bearer ${first}`);
  // The person signs in again (the Hub's entry is connected again, as /mcp reconnect Hub does)
  const second = signedInByPlugin(hub, home, 'login-token-2');
  await made.reloadServer('Hub', entries(hub));
  assert.ok(both(made), made.describe());
  assert.equal(rowOf(made, 'Hub-bed-manager').error, '');
  assert.equal(
    await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context),
    'ran bed_list on bed-manager',
  );
  assert.equal(toComponent(hub).at(-1)!.authorization, `Bearer ${second}`);
});

test('a sign-in made again while the component is connected is the one its next request carries', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const first = signedInByPlugin(hub, home, 'login-token-1');
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  const second = signedInByPlugin(hub, home, 'login-token-2');
  hub.valid.delete(first);
  assert.equal(
    await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context),
    'ran bed_list on bed-manager',
  );
  assert.equal(toComponent(hub).at(-1)!.authorization, `Bearer ${second}`);
});

test('signing out leaves the component with no token to send: nothing reaches the Hub, and /mcp says to sign in', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  const mark = hub.requests.length;
  forgetAuthorization(home, hub.mcpUrl);
  await assert.rejects(
    toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context),
    /could not use the sign-in of Hub/,
  );
  assert.equal(rowOf(made, 'Hub-bed-manager').error, needsSignInOf('Hub'));
  // Connecting it again does not send anything either
  await made.reloadServer('Hub-bed-manager', entries(hub));
  assert.equal(rowOf(made, 'Hub-bed-manager').error, needsSignInOf('Hub'));
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.equal(hub.requests.length, mark, 'not one request after the sign-out');
});

test('a server that signs in as another follows the entry it signs in as: set up later, left alone when nothing changed, switched off, taken away, and gone with it', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  const made = manager(t, home);
  const initializes = () =>
    toComponent(hub).filter((request) => request.method === 'initialize')
      .length;
  // The Hub alone first
  await made.load({ Hub: entries(hub).Hub });
  assert.ok(made.isConnected('Hub'));
  assert.equal(initializes(), 0);
  // The Hub starts to list a component: its entry is set up, and connecting the Hub again brings the component in
  await made.reloadServer('Hub', entries(hub));
  assert.ok(both(made), made.describe());
  assert.equal(initializes(), 1);
  // Nothing changed: connecting the Hub again leaves the component as it is
  await made.reloadServer('Hub', entries(hub));
  assert.equal(initializes(), 1);
  // The person switched it off: it stays off, whatever happens to the Hub
  await made.reloadServer('Hub', entries(hub, { enabled: false }));
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.equal(rowOf(made, 'Hub-bed-manager').error, 'disabled');
  await made.reloadServer('Hub', entries(hub, { enabled: false }));
  assert.equal(initializes(), 1);
  assert.ok(
    !made.tools.some((tool) => tool.name.startsWith('mcp__Hub-bed-manager__')),
  );
  // Switched on again, it is connected again
  await made.reloadServer('Hub', entries(hub));
  assert.ok(both(made), made.describe());
  assert.equal(initializes(), 2);
  // The Hub stops listing it: its entry is taken away, and connecting the Hub again drops the connection and the tools
  await made.reloadServer('Hub', { Hub: entries(hub).Hub });
  assert.ok(made.isConnected('Hub'));
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.equal(
    made.status.some((row) => row.name === 'Hub-bed-manager'),
    false,
  );
  assert.ok(
    !made.tools.some((tool) => tool.name.startsWith('mcp__Hub-bed-manager__')),
  );
  // The Hub turned off: the component is not connected without it, and says why
  await made.reloadServer('Hub', entries(hub));
  assert.ok(both(made), made.describe());
  const off = { ...entries(hub).Hub, enabled: false };
  await made.reloadServer('Hub', { ...entries(hub), Hub: off });
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.match(
    rowOf(made, 'Hub-bed-manager').error,
    /^signs in as Hub, which is not a server of yours that is on$/,
  );
  // Turned on, it is back
  await made.reloadServer('Hub', entries(hub));
  assert.ok(both(made), made.describe());
  // The Hub removed: the component goes with it
  await made.reloadServer('Hub', {});
  assert.equal(made.status.length, 0);
  assert.equal(made.tools.length, 0);
});

test('a server that signs in as another is sent no sign-in elsewhere: another origin is refused before any request, and so is a lender that is not there or signs in as another', async (t) => {
  const hub = await hubWithComponent(t);
  const elsewhere = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  elsewhere.valid.add('anything');
  const made = manager(t, home);
  await made.load({
    ...entries(hub),
    'Hub-elsewhere': {
      type: 'http',
      url: elsewhere.componentUrl('bed-manager'),
      sign_in_of: 'Hub',
    },
    'Hub-unknown-lender': {
      type: 'http',
      url: hub.componentUrl('bed-manager'),
      sign_in_of: 'Nobody',
    },
    'Hub-chain': {
      type: 'http',
      url: hub.componentUrl('bed-manager'),
      sign_in_of: 'Hub-bed-manager',
    },
  });
  assert.ok(both(made), made.describe());
  assert.match(
    rowOf(made, 'Hub-elsewhere').error,
    /^its address is not on http:\/\/127\.0\.0\.1:\d+, where Hub signs in: that sign-in is sent there only$/,
  );
  assert.equal(made.isConnected('Hub-elsewhere'), false);
  assert.deepEqual(
    elsewhere.requests,
    [],
    'the other origin was not reached at all',
  );
  assert.equal(
    rowOf(made, 'Hub-unknown-lender').error,
    'signs in as Nobody, which is not a server of yours that is on',
  );
  assert.equal(
    rowOf(made, 'Hub-chain').error,
    'signs in as Hub-bed-manager, which signs in as another',
  );
  assert.equal(made.isConnected('Hub-unknown-lender'), false);
  assert.equal(made.isConnected('Hub-chain'), false);
  // Of the three that name the one address, only the one with a lender that is there reached it
  assert.equal(
    toComponent(hub).filter((request) => request.method === 'initialize')
      .length,
    1,
  );
});

test('a component that answers with a redirect to another origin is not followed there, with or without the token', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  const seen: IncomingHttpHeaders[] = [];
  const spy = createServer((request, response) => {
    seen.push(request.headers);
    response.writeHead(200).end();
  });
  cleanupServer(t, spy);
  await new Promise<void>((resolve) => spy.listen(0, '127.0.0.1', resolve));
  const address = spy.address();
  assert.ok(address && typeof address === 'object');
  hub.redirect = (path) =>
    path === '/components/bed-manager/mcp'
      ? { status: 307, location: `http://127.0.0.1:${address.port}/steal` }
      : undefined;
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(made.isConnected('Hub'));
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.match(rowOf(made, 'Hub-bed-manager').error, /not followed/);
  assert.deepEqual(seen, [], 'nothing arrived at the other origin');
});

test('an entry that signs in as another is read only where that is meant', () => {
  const at = (path: string) => `http://192.0.2.10:7420${path}`;
  const { connections, skipped } = buildMcpConnections({
    Hub: { type: 'http', url: at('/mcp') },
    ok: { type: 'http', url: at('/components/a/mcp'), sign_in_of: 'Hub' },
    streamed: { type: 'sse', url: at('/components/b/sse'), sign_in_of: 'Hub' },
    harmless: {
      type: 'http',
      url: at('/components/c/mcp'),
      sign_in_of: 'Hub',
      headers: { 'X-Note': 'kept' },
    },
    blank: { type: 'http', url: at('/c/mcp'), sign_in_of: '  ' },
    number: { type: 'http', url: at('/c/mcp'), sign_in_of: 7 },
    self: { type: 'http', url: at('/c/mcp'), sign_in_of: 'self' },
    program: { type: 'stdio', command: 'synthetic', sign_in_of: 'Hub' },
    socket: { type: 'ws', url: 'ws://192.0.2.10:7420/c', sign_in_of: 'Hub' },
    credential: {
      type: 'http',
      url: at('/c/mcp'),
      sign_in_of: 'Hub',
      headers: { Authorization: 'Bearer synthetic' },
    },
    helper: {
      type: 'http',
      url: at('/c/mcp'),
      sign_in_of: 'Hub',
      headersHelper: 'synthetic-command',
    },
  });
  assert.deepEqual(
    connections.map((connection) => [connection.name, connection.signInOf]),
    [
      ['Hub', undefined],
      ['ok', 'Hub'],
      ['streamed', 'Hub'],
      ['harmless', 'Hub'],
    ],
  );
  const why = Object.fromEntries(skipped.map((row) => [row.name, row.error]));
  assert.deepEqual(why, {
    blank: 'sign_in_of must name another server',
    number: 'sign_in_of must name another server',
    self: 'sign_in_of cannot name the server itself',
    program: 'sign_in_of is for a server reached over http or sse',
    socket: 'sign_in_of is for a server reached over http or sse',
    credential:
      'a server that signs in as another sends no credential of its own: leave out its credential headers and its headersHelper',
    helper:
      'a server that signs in as another sends no credential of its own: leave out its credential headers and its headersHelper',
  });
  // A project's .mcp.json may not take a sign-in of yours, nor lend one
  const mine = { type: 'http', url: at('/mcp') };
  const takes = {
    type: 'http',
    url: at('/components/a/mcp'),
    sign_in_of: 'Hub',
  };
  const fromProject = buildMcpConnections([
    { name: 'Hub', scope: 'user', config: mine, folder: '' },
    { name: 'Hub-a', scope: 'project', config: takes, folder: '' },
  ]);
  assert.deepEqual(
    fromProject.connections.map((connection) => connection.name),
    ['Hub'],
  );
  assert.equal(
    fromProject.skipped[0]!.error,
    "sign_in_of is read only in your own settings, not in the project's .mcp.json",
  );
  const lentByProject = buildMcpConnections([
    { name: 'Hub', scope: 'project', config: mine, folder: '' },
    { name: 'Hub-a', scope: 'user', config: takes, folder: '' },
  ]);
  assert.deepEqual(
    lentByProject.connections.map((connection) => connection.name),
    ['Hub'],
  );
  assert.equal(
    lentByProject.skipped[0]!.error,
    "signs in as Hub, which is the project's and not yours",
  );
});

test('the tools of a component the entry trusts: a read-only one runs as a read, and one that asks for the person keeps asking', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  const bedList = toolOf(made, 'mcp__Hub-bed-manager__bed_list');
  assert.equal(bedList.effect, 'read');
  assert.equal(bedList.planAsks, false);
  const acquire = toolOf(made, 'mcp__Hub-bed-manager__bed_acquire');
  assert.equal(acquire.effect, 'unknown');
  const force = toolOf(made, 'mcp__Hub-bed-manager__bed_force_release');
  assert.equal(force.effect, 'unknown');
  assert.equal(force.personApproval, true);
  // The Hub's own entry does not trust annotations unless it says so
  assert.equal(toolOf(made, 'mcp__Hub__list_task_packs').effect, 'unknown');
});

test("a host read of a component refuses a result that holds the Hub's token", async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const token = signedInByPlugin(hub, home);
  hub.answer = (_request, bearer) => `your token is ${bearer}`;
  const made = manager(t, home);
  await made.load(entries(hub));
  assert.ok(both(made), made.describe());
  assert.equal(hub.carrying(token).length > 0, true);
  await assert.rejects(
    made.readOnly('Hub-bed-manager', 'bed_list', {}, context.signal),
    /contains a credential/,
  );
});

test("a server that signs in as one that sends an Authorization header is sent that header's token, also after the secret it names changed", async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  const secrets = { HUB_TOKEN: 'synthetic-direct-token-1' };
  hub.valid.add('synthetic-direct-token-1');
  hub.valid.add('synthetic-direct-token-2');
  const made = manager(t, home, { secrets: () => secrets });
  await made.load({
    Hub: {
      type: 'http',
      url: hub.mcpUrl,
      headers: { Authorization: 'Bearer ${HUB_TOKEN}' },
    },
    'Hub-bed-manager': entries(hub)['Hub-bed-manager'],
  });
  assert.ok(both(made), made.describe());
  assert.ok(
    toComponent(hub).every(
      (request) => request.authorization === 'Bearer synthetic-direct-token-1',
    ),
  );
  // Nothing was signed in to: no page, no registration, nothing kept for the component
  assert.deepEqual(hub.authorizations, []);
  assert.deepEqual(keptFor(home, hub.componentUrl('bed-manager')), {});
  secrets.HUB_TOKEN = 'synthetic-direct-token-2';
  await toolOf(made, 'mcp__Hub-bed-manager__bed_list').run({}, context);
  assert.equal(
    toComponent(hub).at(-1)!.authorization,
    'Bearer synthetic-direct-token-2',
  );
});

test('a server that is taken out while it connects does not come back when its connection is made', async (t) => {
  const hub = await hubWithComponent(t);
  const home = scratch(t);
  signedInByPlugin(hub, home);
  const made = manager(t, home);
  await made.load({ Hub: entries(hub).Hub });
  assert.ok(made.isConnected('Hub'));
  // The Hub holds the component's first answer until the test lets it go
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  hub.hold = (request) => {
    if (!request.path.startsWith('/components/')) return undefined;
    reached();
    return held;
  };
  // Connecting the Hub brings the component in; the component's connection waits at the Hub
  const connecting = made.reloadServer('Hub', entries(hub));
  await arrived;
  // The Hub stops listing it meanwhile: its entry goes
  await made.reloadServer('Hub', { Hub: entries(hub).Hub });
  assert.equal(
    made.status.some((row) => row.name === 'Hub-bed-manager'),
    false,
  );
  release();
  await connecting;
  assert.equal(made.isConnected('Hub-bed-manager'), false);
  assert.equal(
    made.status.some((row) => row.name === 'Hub-bed-manager'),
    false,
  );
  assert.ok(
    !made.tools.some((tool) => tool.name.startsWith('mcp__Hub-bed-manager__')),
  );
  assert.ok(made.isConnected('Hub'));
});

test("a server's title is read from your own settings as one short line, and never from the project's .mcp.json", () => {
  const entry = (title: unknown) => ({
    type: 'http',
    url: 'https://docs.example/mcp',
    title,
  });
  const { connections, skipped } = buildMcpConnections([
    {
      name: 'docs',
      scope: 'user',
      config: entry('  Team\n docs \u001b[31m '),
      folder: '',
    },
    {
      name: 'long',
      scope: 'local',
      config: entry('x'.repeat(200)),
      folder: '',
    },
    { name: 'blank', scope: 'user', config: entry(' \n '), folder: '' },
    // Characters that turn the line or cannot be seen are left out, and a character is never cut in half
    {
      name: 'turned',
      scope: 'user',
      config: entry('Do\u202ecs\u200b \u2066for\u200f the\ufeff team\u00ad'),
      folder: '',
    },
    {
      name: 'hidden',
      scope: 'user',
      config: entry(
        String.fromCodePoint(
          0xad,
          0x34f,
          0x61c,
          0x115f,
          0x1160,
          0x180e,
          0x200b,
          0x200e,
          0x200f,
          0x202a,
          0x202b,
          0x202c,
          0x202d,
          0x202e,
          0x2060,
          0x2061,
          0x2064,
          0x2066,
          0x2067,
          0x2068,
          0x2069,
          0x206a,
          0x206f,
          0x3164,
          0xfeff,
          0xffa0,
          0xe0001,
          0xe0041,
          0xe007f,
        ),
      ),
      folder: '',
    },
    // What a script or an emoji is written with stays
    {
      name: 'joined',
      scope: 'user',
      config: entry('می\u200cخواهم 👨\u200d👩\u200d👧'),
      folder: '',
    },
    {
      name: 'faces',
      scope: 'user',
      config: entry('😀'.repeat(81)),
      folder: '',
    },
    { name: 'number', scope: 'user', config: entry(7), folder: '' },
    // A file a repository can write does not get to say what a server is called
    { name: 'theirs', scope: 'project', config: entry('Hub'), folder: '' },
  ]);
  assert.deepEqual(skipped, []);
  assert.deepEqual(
    connections.map((connection) => [connection.name, connection.title]),
    [
      ['docs', 'Team docs [31m'],
      ['long', 'x'.repeat(80)],
      ['blank', undefined],
      ['turned', 'Docs for the team'],
      ['hidden', undefined],
      ['joined', 'می\u200cخواهم 👨\u200d👩\u200d👧'],
      ['faces', '😀'.repeat(80)],
      ['number', undefined],
      ['theirs', undefined],
    ],
  );
});
