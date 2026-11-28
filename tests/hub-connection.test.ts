// The Hub extension's address handling: what a person may type, how the Hub's MCP endpoint is found from it, the
// settings entry it keeps, and signing out of a server. A scripted fetch stands in for the Hub.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  HUB_SERVER,
  HubAddressError,
  MAX_HUB_COMPONENTS,
  addHub,
  findHub,
  findHubWithDiscovery,
  hubCandidates,
  hubComponentsAt,
  hubEndpoint,
  hubEntryFor,
  keepHubPlaceholders,
  parseHubComponents,
  removeHub,
} from '../src/hub_connection.js';
import { keptFor, revokeAuthorization } from '../src/mcp_auth.js';
import { parseDiscovery } from '../src/server_resolution.js';
import { defaultSettings } from '../src/settings.js';
import { writePrivateJson } from '../src/settings.js';
import { join } from 'node:path';
import { scratch } from './helpers.js';

test('an address is taken with or without its scheme, as the Hub itself, and nothing else', () => {
  assert.deepEqual(
    hubCandidates(' hub.example.test:7420 ').map((url) => url.href),
    ['https://hub.example.test:7420/', 'http://hub.example.test:7420/'],
  );
  assert.deepEqual(
    hubCandidates('http://192.0.2.10:7420/mcp').map((url) => url.href),
    ['http://192.0.2.10:7420/'],
  );
  // The Hub's IP address alone: its scheme's own port, then the Hub's
  assert.deepEqual(
    hubCandidates('192.0.2.10').map((url) => url.href),
    [
      'https://192.0.2.10/',
      'http://192.0.2.10/',
      'https://192.0.2.10:7420/',
      'http://192.0.2.10:7420/',
    ],
  );
  assert.deepEqual(
    hubCandidates('http://192.0.2.10').map((url) => url.href),
    ['http://192.0.2.10/', 'http://192.0.2.10:7420/'],
  );
  // A port typed is the one tried, also a scheme's own
  assert.deepEqual(
    hubCandidates('192.0.2.10:80').map((url) => url.href),
    ['https://192.0.2.10:80/', 'http://192.0.2.10/'],
  );
  for (const typed of [
    '',
    'ftp://hub.example.test',
    'https://user:secret@hub.example.test',
    'https://hub.example.test/console',
    'https://hub.example.test/?a=1',
    'https://hub example.test',
  ])
    assert.throws(() => hubCandidates(typed), HubAddressError, typed);
});

function hub(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const fetcher = (async (url: string | URL) => {
    asked.push(String(url));
    const body = answers[String(url)];
    return body === undefined
      ? new Response('', { status: 404 })
      : new Response(JSON.stringify(body), {
          headers: { 'content-type': 'application/json' },
        });
  }) as typeof fetch;
  return { asked, fetcher };
}

test('the Hub is found by its knowledge-sync discovery, else by its protected-resource metadata, on its own origin', async () => {
  const discovered = hub({
    'http://hub.example.test/.well-known/knowledge-sync': {
      schema: 'knowledge-sync-discovery@1',
      mcp: { endpoint: 'http://hub.example.test/mcp' },
    },
  });
  // https answers nothing, so http is tried next
  assert.equal(
    await findHub('hub.example.test', discovered.fetcher),
    'http://hub.example.test/mcp',
  );
  assert.equal(
    discovered.asked[0],
    'https://hub.example.test/.well-known/knowledge-sync',
  );

  const resource = hub({
    'https://hub.example.test/.well-known/oauth-protected-resource/mcp': {
      resource: 'https://hub.example.test/mcp',
    },
  });
  assert.equal(
    await findHub('https://hub.example.test', resource.fetcher),
    'https://hub.example.test/mcp',
  );

  // An endpoint on another origin is not this Hub's
  const elsewhere = hub({
    'https://hub.example.test/.well-known/knowledge-sync': {
      schema: 'knowledge-sync-discovery@1',
      mcp: { endpoint: 'https://other.example.test/mcp' },
    },
  });
  await assert.rejects(
    findHub('https://hub.example.test', elsewhere.fetcher),
    /no Circle Hub answers at https:\/\/hub\.example\.test/,
  );
  await assert.rejects(
    findHub('hub.example.test', hub({}).fetcher),
    (error) =>
      error instanceof HubAddressError &&
      error.message ===
        'no Circle Hub answers at https://hub.example.test, http://hub.example.test, https://hub.example.test:7420 or http://hub.example.test:7420',
  );
  await assert.rejects(
    findHub('http://hub.example.test:8000', hub({}).fetcher),
    (error) =>
      error instanceof HubAddressError &&
      error.message === 'no Circle Hub answers at http://hub.example.test:8000',
  );
});

test("the Hub's IP address alone finds it at the Hub's port, the first address in order wins, and one that never answers hides none", async () => {
  const discovery = (origin: string) => ({
    schema: 'knowledge-sync-discovery@1',
    mcp: { endpoint: origin + '/mcp' },
  });
  // Nothing on the usual ports (a web server's 404 on port 80): the Hub's own port
  const ip = hub({
    'http://192.0.2.10:7420/.well-known/knowledge-sync': discovery(
      'http://192.0.2.10:7420',
    ),
  });
  assert.equal(
    await findHub('192.0.2.10', ip.fetcher),
    'http://192.0.2.10:7420/mcp',
  );
  // Every address is asked at once
  assert.deepEqual(ip.asked.slice(0, 4), [
    'https://192.0.2.10/.well-known/knowledge-sync',
    'http://192.0.2.10/.well-known/knowledge-sync',
    'https://192.0.2.10:7420/.well-known/knowledge-sync',
    'http://192.0.2.10:7420/.well-known/knowledge-sync',
  ]);
  // Two Hubs answer: the first in order is taken
  const both = hub({
    'http://192.0.2.10/.well-known/knowledge-sync':
      discovery('http://192.0.2.10'),
    'http://192.0.2.10:7420/.well-known/knowledge-sync': discovery(
      'http://192.0.2.10:7420',
    ),
  });
  assert.equal(
    await findHub('192.0.2.10', both.fetcher),
    'http://192.0.2.10/mcp',
  );
  // An address that never answers holds its place until the wait ends; the Hub's port that answered is then taken
  const silent = (async (url: string | URL, init?: RequestInit) => {
    // As fetch does: a request on a wait that has ended fails at once, and one under way fails when it ends
    init?.signal?.throwIfAborted();
    if (String(url).startsWith('https://192.0.2.10/'))
      return await new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal!.reason),
        ),
      );
    return String(url) === 'http://192.0.2.10:7420/.well-known/knowledge-sync'
      ? new Response(JSON.stringify(discovery('http://192.0.2.10:7420')))
      : new Response('', { status: 404 });
  }) as typeof fetch;
  const wait = new AbortController();
  const found = findHub('192.0.2.10', silent, wait.signal);
  wait.abort();
  assert.equal(await found, 'http://192.0.2.10:7420/mcp');
});

test('the Hub entry is added under its name in mcpServers with the extension on, replaces the one before, and is removed alone', () => {
  const settings = defaultSettings();
  settings.mcpServers = {
    other: { type: 'stdio', command: 'synthetic' },
    [HUB_SERVER]: { type: 'sse', url: 'http://old.example.test/mcp' },
  };
  addHub(settings, 'https://hub.example.test/mcp');
  assert.deepEqual(settings.mcpServers, {
    other: { type: 'stdio', command: 'synthetic' },
    [HUB_SERVER]: {
      type: 'http',
      url: 'https://hub.example.test/mcp',
      enabled: true,
      // The names a Hub's skills write for the Hub's endpoint and token
      placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
    },
  });
  assert.equal(settings.extensions.hub?.enabled, true);
  assert.equal(hubEndpoint(settings), 'https://hub.example.test/mcp');
  removeHub(settings);
  assert.deepEqual(settings.mcpServers, {
    other: { type: 'stdio', command: 'synthetic' },
  });
  assert.equal(hubEndpoint(settings), undefined);
});

test('F14: addHub preserves headers on same-URL reconnect and drops them when connecting to a different Hub URL', () => {
  const settings = defaultSettings();
  settings.mcpServers = {
    [HUB_SERVER]: {
      type: 'http',
      url: 'https://hub.example.test/mcp',
      enabled: true,
      placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
      headers: { Authorization: 'Bearer ${HUB_TOKEN}', 'X-Custom': 'keep' },
    },
  };
  addHub(settings, 'HTTPS://HUB.EXAMPLE.TEST:443/mcp');
  assert.deepEqual(settings.mcpServers[HUB_SERVER], {
    type: 'http',
    url: 'HTTPS://HUB.EXAMPLE.TEST:443/mcp',
    enabled: true,
    placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
    headers: { Authorization: 'Bearer ${HUB_TOKEN}', 'X-Custom': 'keep' },
  });

  addHub(settings, 'https://other.example.test/mcp');
  assert.deepEqual(settings.mcpServers[HUB_SERVER], {
    type: 'http',
    url: 'https://other.example.test/mcp',
    enabled: true,
    placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
  });
  assert.equal('headers' in settings.mcpServers[HUB_SERVER]!, false);

  settings.mcpServers[HUB_SERVER] = {
    type: 'http',
    url: 'https://other.example.test/mcp',
    headers: ['not-an-object'],
  };
  addHub(settings, 'https://other.example.test/mcp');
  assert.equal('headers' in settings.mcpServers[HUB_SERVER]!, false);

  settings.mcpServers[HUB_SERVER] = {
    type: 'http',
    url: 'https://hub.example.test/mcp',
    headers: { Authorization: 'Bearer direct-tok' },
  };
  assert.deepEqual(hubEntryFor(settings, 'https://hub.example.test/mcp'), {
    type: 'http',
    url: 'https://hub.example.test/mcp',
    enabled: true,
    placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
    headers: { Authorization: 'Bearer direct-tok' },
  });
  assert.equal(
    'headers' in hubEntryFor(settings, 'https://different.example.test/mcp'),
    false,
  );
});

test('signing out revokes the tokens at the revocation endpoint and forgets them, also when revoking fails', async (t) => {
  const home = scratch(t);
  const server = 'https://hub.example.test/mcp';
  const keep = () =>
    writePrivateJson(join(home, 'mcp-auth.json'), {
      servers: {
        [server]: {
          client: { client_id: 'client-1' },
          tokens: {
            access_token: 'access',
            refresh_token: 'refresh',
            token_type: 'Bearer',
          },
          discovery: {
            authorizationServerUrl: 'https://hub.example.test',
            authorizationServerMetadata: {
              revocation_endpoint: 'https://hub.example.test/oauth/revoke',
            },
          },
        },
      },
    });
  keep();
  const sent: URLSearchParams[] = [];
  const revoked = await revokeAuthorization(home, server, async (url, init) => {
    assert.equal(String(url), 'https://hub.example.test/oauth/revoke');
    sent.push(new URLSearchParams(String(init?.body)));
    return new Response(null, { status: 200 });
  });
  assert.equal(revoked, true);
  assert.deepEqual(
    sent.map((form) => [
      form.get('token'),
      form.get('token_type_hint'),
      form.get('client_id'),
    ]),
    [
      ['refresh', 'refresh_token', 'client-1'],
      ['access', 'access_token', 'client-1'],
    ],
  );
  assert.deepEqual(keptFor(home, server), {});

  keep();
  assert.equal(
    await revokeAuthorization(home, server, async () => {
      throw new Error('unreachable');
    }),
    false,
  );
  assert.deepEqual(keptFor(home, server), {}, 'forgotten all the same');
});

test('a Hub entry from before the entry named its placeholders gets them while the extension is on, and one that names its own keeps them', () => {
  const settings = defaultSettings();
  const legacy = { type: 'http', url: 'http://192.0.2.10:7420/mcp' };
  settings.mcpServers = {
    other: { type: 'sse', url: 'http://192.0.2.20/mcp' },
    [HUB_SERVER]: { ...legacy },
  };
  // The extension off: the entry is not the extension's to change
  assert.equal(keepHubPlaceholders(settings), false);
  assert.deepEqual(settings.mcpServers[HUB_SERVER], legacy);
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  assert.equal(keepHubPlaceholders(settings), true);
  assert.deepEqual(settings.mcpServers, {
    other: { type: 'sse', url: 'http://192.0.2.20/mcp' },
    [HUB_SERVER]: {
      ...legacy,
      placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
    },
  });
  // Done once: nothing more to change
  assert.equal(keepHubPlaceholders(settings), false);
  (settings.mcpServers as Record<string, Record<string, unknown>>)[HUB_SERVER] =
    { ...legacy, placeholders: { url: 'MY_HUB' } };
  assert.equal(keepHubPlaceholders(settings), false);
  assert.deepEqual(settings.mcpServers[HUB_SERVER]?.placeholders, {
    url: 'MY_HUB',
  });
});

// ---- The components a Hub hosts: its discovery document lists them -----------------------------------------------------

const ORIGIN = 'https://hub.example.test';
const component = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Component ${id}`,
  endpoint: `${ORIGIN}/components/${id}/mcp`,
  ...extra,
});
/** A Hub whose discovery document lists these components (as written, so a list may be wrong in any way). */
const hubListing = (components?: unknown) =>
  hub({
    [`${ORIGIN}/.well-known/knowledge-sync`]: {
      schema: 'knowledge-sync-discovery@1',
      mcp: { endpoint: `${ORIGIN}/mcp`, capabilities: {} },
      ...(components === undefined ? {} : { components }),
    },
  });

test('a Hub that lists no components is found exactly as before: nothing of components is in what it answers', async () => {
  const none = hubListing();
  assert.deepEqual(await findHubWithDiscovery(ORIGIN, none.fetcher), {
    endpoint: `${ORIGIN}/mcp`,
  });
  // The same for a list with nothing in it, and for a Hub that gives a minimum Circle
  assert.deepEqual(await findHubWithDiscovery(ORIGIN, hubListing([]).fetcher), {
    endpoint: `${ORIGIN}/mcp`,
  });
  assert.deepEqual(
    await findHub(ORIGIN, hubListing([component('bed-manager')]).fetcher),
    `${ORIGIN}/mcp`,
  );
  // A server that answers only the protected-resource metadata of its /mcp has no components to list
  const resource = hub({
    [`${ORIGIN}/.well-known/oauth-protected-resource/mcp`]: {
      resource: `${ORIGIN}/mcp`,
    },
  });
  assert.deepEqual(await findHubWithDiscovery(ORIGIN, resource.fetcher), {
    endpoint: `${ORIGIN}/mcp`,
  });
});

test('the components a Hub lists are taken as they are: id, title and the address of the endpoint, in the order listed', async () => {
  const found = await findHubWithDiscovery(
    ORIGIN,
    hubListing([
      component('bed-manager', { title: '  Test environments ' }),
      component('version-server'),
    ]).fetcher,
  );
  assert.deepEqual(found, {
    endpoint: `${ORIGIN}/mcp`,
    components: [
      {
        id: 'bed-manager',
        title: 'Test environments',
        endpoint: `${ORIGIN}/components/bed-manager/mcp`,
      },
      {
        id: 'version-server',
        title: 'Component version-server',
        endpoint: `${ORIGIN}/components/version-server/mcp`,
      },
    ],
  });
  // An id of 64 characters and a title of 120 are the longest there are
  const longest = parseHubComponents(
    [
      {
        id: 'a'.repeat(64),
        title: 't'.repeat(120),
        endpoint: `${ORIGIN}/components/x/mcp`,
      },
    ],
    new URL(ORIGIN),
    `${ORIGIN}/mcp`,
  );
  assert.equal(longest.components.length, 1);
  assert.deepEqual(longest.leftOut, []);
});

test("a component whose endpoint is not on the Hub's own origin is left out, and said once; the others are taken", async () => {
  const found = await findHubWithDiscovery(
    ORIGIN,
    hubListing([
      component('elsewhere', {
        endpoint: 'https://other.example.test/components/elsewhere/mcp',
      }),
      component('other-port', {
        endpoint: `${ORIGIN}:8443/components/other-port/mcp`,
      }),
      component('other-scheme', {
        endpoint: 'http://hub.example.test/components/other-scheme/mcp',
      }),
      component('bed-manager'),
    ]).fetcher,
  );
  assert.deepEqual(
    found.components?.map((item) => item.id),
    ['bed-manager'],
  );
  assert.deepEqual(found.componentsLeftOut, [
    "elsewhere: its address is not on the Hub's own origin",
    "other-port: its address is not on the Hub's own origin",
    "other-scheme: its address is not on the Hub's own origin",
  ]);
  // Not one of them is kept under another name
  assert.equal(JSON.stringify(found).includes('other.example.test'), false);
});

test('a list that is wrong leaves out what is wrong and nothing else: not a list, not a component, bad id, title or address, a repeat, the Hub itself, too many', () => {
  const parse = (raw: unknown) =>
    parseHubComponents(raw, new URL(ORIGIN), `${ORIGIN}/mcp`);
  assert.deepEqual(parse(undefined), { components: [], leftOut: [] });
  assert.deepEqual(parse({ id: 'bed-manager' }), {
    components: [],
    leftOut: ['its list of components is not a list'],
  });
  assert.deepEqual(parse('bed-manager').components, []);
  const wrong = parse([
    null,
    'bed-manager',
    component('Upper'),
    component('has space'),
    component(''),
    component('a'.repeat(65)),
    { ...component('no-title'), title: undefined },
    component('blank-title', { title: '   ' }),
    component('long-title', { title: 't'.repeat(121) }),
    component('control-title', { title: 'two\nlines' }),
    component('escape-title', { title: '\u001b[31mred' }),
    component('no-address', { endpoint: undefined }),
    component('no-url', { endpoint: 'bed-manager/mcp' }),
    component('ftp', { endpoint: 'ftp://hub.example.test/mcp' }),
    component('user', {
      endpoint: 'https://user:secret@hub.example.test/components/user/mcp',
    }),
    component('fragment', {
      endpoint: `${ORIGIN}/components/fragment/mcp#top`,
    }),
    component('the-hub', { endpoint: `${ORIGIN}/mcp` }),
    component('good'),
    component('good'),
    component('same-address', {
      endpoint: `${ORIGIN}/components/good/mcp`,
    }),
  ]);
  assert.deepEqual(
    wrong.components.map((item) => item.id),
    ['good'],
  );
  assert.deepEqual(wrong.leftOut.slice(0, 7), [
    'component 1: it is not a component',
    'component 2: it is not a component',
    'component 3: its id is not 1 to 64 lowercase letters, digits and hyphens',
    'component 4: its id is not 1 to 64 lowercase letters, digits and hyphens',
    'component 5: its id is not 1 to 64 lowercase letters, digits and hyphens',
    'component 6: its id is not 1 to 64 lowercase letters, digits and hyphens',
    'no-title: its title is not a short text of 120 characters at most',
  ]);
  // Only a few lines are said; the rest are counted
  assert.equal(wrong.leftOut.length, 9);
  assert.match(wrong.leftOut.at(-1)!, /^and \d+ more$/);
  // Each of them, one by one
  const why = (item: unknown) => parse([item]).leftOut.join();
  assert.match(why(component('blank-title', { title: '   ' })), /title/);
  assert.match(
    why(component('long-title', { title: 't'.repeat(121) })),
    /title/,
  );
  assert.match(why(component('control-title', { title: 'a\nb' })), /title/);
  assert.match(
    why(component('no-address', { endpoint: undefined })),
    /not a web address/,
  );
  assert.match(
    why(component('no-url', { endpoint: 'bed-manager/mcp' })),
    /not a web address/,
  );
  assert.match(
    why(component('ftp', { endpoint: 'ftp://hub.example.test/mcp' })),
    /plain http or https/,
  );
  assert.match(
    why(
      component('user', {
        endpoint: 'https://user:secret@hub.example.test/c/mcp',
      }),
    ),
    /plain http or https/,
  );
  assert.equal(
    why(
      component('user', {
        endpoint: 'https://user:secret@hub.example.test/c/mcp',
      }),
    ).includes('secret'),
    false,
  );
  assert.match(
    why(component('fragment', { endpoint: `${ORIGIN}/c/mcp#top` })),
    /plain http or https/,
  );
  assert.match(
    why(component('the-hub', { endpoint: `${ORIGIN}/mcp` })),
    /the Hub's own endpoint/,
  );
  const twice = parse([component('good'), component('good')]);
  assert.deepEqual(twice.leftOut, ['good: it is listed twice']);
  const shared = parse([
    component('good'),
    component('other', { endpoint: `${ORIGIN}/components/good/mcp` }),
  ]);
  assert.deepEqual(shared.leftOut, ['other: its address is the one of good']);
  assert.deepEqual(
    shared.components.map((item) => item.id),
    ['good'],
  );
  // A Hub lists at most so many
  const many = parse(
    Array.from({ length: MAX_HUB_COMPONENTS + 2 }, (_, index) =>
      component(`c${index}`),
    ),
  );
  assert.equal(many.components.length, MAX_HUB_COMPONENTS);
  assert.deepEqual(many.leftOut, [
    `c${MAX_HUB_COMPONENTS}: more than ${MAX_HUB_COMPONENTS} components are listed`,
    `c${MAX_HUB_COMPONENTS + 1}: more than ${MAX_HUB_COMPONENTS} components are listed`,
  ]);
});

test('what a Hub lists now is read again from its discovery, for the Hub the entry is, and for no other', async () => {
  const mcp = `${ORIGIN}/mcp`;
  const read = await hubComponentsAt(
    mcp,
    hubListing([
      component('bed-manager'),
      component('elsewhere', { endpoint: 'https://o.example.test/mcp' }),
    ]).fetcher,
  );
  assert.deepEqual(
    read?.components.map((item) => item.id),
    ['bed-manager'],
  );
  assert.equal(read?.leftOut.length, 1);
  // A Hub with nothing to list says so: this is not the same as not being read
  assert.deepEqual(await hubComponentsAt(mcp, hubListing().fetcher), {
    components: [],
    leftOut: [],
  });
  // Not read: nothing answers, the answer is not this Hub's endpoint, or it is no discovery document
  assert.equal(await hubComponentsAt(mcp, hub({}).fetcher), undefined);
  assert.equal(
    await hubComponentsAt(
      `${ORIGIN}/other/mcp`,
      hubListing([component('bed-manager')]).fetcher,
    ),
    undefined,
  );
  assert.equal(
    await hubComponentsAt(
      mcp,
      hub({
        [`${ORIGIN}/.well-known/oauth-protected-resource/mcp`]: {
          resource: mcp,
        },
      }).fetcher,
    ),
    undefined,
  );
  assert.equal(
    await hubComponentsAt('not an address', hubListing().fetcher),
    undefined,
  );
  const down = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.equal(await hubComponentsAt(mcp, down), undefined);
});

test('the knowledge-sync side of Circle still reads a discovery document that lists components', () => {
  const doc = JSON.parse(
    readFileSync(
      new URL(
        './fixtures/knowledge-sync/v1-capabilities/discovery.json',
        import.meta.url,
      ),
      'utf8',
    ),
  );
  doc.components = [
    {
      id: 'bed-manager',
      title: 'Test environments',
      endpoint: 'https://192.0.2.10/components/bed-manager/mcp',
    },
  ];
  const found = parseDiscovery(doc, 'https://192.0.2.10/mcp');
  assert.equal(found.source, 'document');
  assert.equal(found.syncBase, 'https://192.0.2.10/api/sync/v1');
});
