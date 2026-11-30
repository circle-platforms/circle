// The components a Hub hosts, in a turn of a member's bot: the host reads the Hub's discovery document at the address the frame
// gave (within a time and a size, under the certificate the Hub's own entry is pinned to) and gives the turn one ordinary MCP
// entry for each component it lists, sent the credential the Hub gave the host for the member, renewed as the Hub's own
// entry's is. A stand-in Hub on loopback (hub-components-stub.ts) lists the components and shows every request with the
// credential it carried; the turns run through the host's own runtime with a scripted model.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate, createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  MAX_HUB_DOCUMENT_BYTES,
  hubComponentsAt,
} from '../src/hub_connection.js';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import type {
  BotCallContext,
  BotMemberMcpServer,
} from '../src/remote_bot_protocol.js';
import { ScriptedModel } from '../src/testing.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, scratch, until } from './helpers.js';
import { hubStub, type HubStub } from './hub-components-stub.js';
import { mcpStub } from './mcp-stub.js';

type TestContext = Parameters<typeof scratch>[0];

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-components-key',
};
const BED = { id: 'bed-manager', title: 'Test environments' };
const BED_LIST = 'mcp__Hub-bed-manager__bed_list';

const calls = (id: string, ...tools: [string, Record<string, unknown>][]) => ({
  message: {
    id,
    role: 'assistant' as const,
    content: '',
    tool_calls: tools.map(([name, args], index) => ({
      id: id + '-' + index,
      name,
      args,
    })),
  },
  usage: emptyUsage(),
});
const says = (text: string) => ({
  message: { id: randomUUID(), role: 'assistant' as const, content: text },
  usage: emptyUsage(),
});

function bot(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  options: {
    hubReadMs?: number;
    resolveMemberMcp?: (owner: string) => Record<string, BotMemberMcpServer>;
  } = {},
) {
  const home = scratch(t, 'components-');
  const model = new ScriptedModel(replies);
  const host = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
    ...options,
  });
  cleanup(t, () => host.close());
  const conversations = new Map<string, string>();
  const requests: string[] = [];
  const history = (owner: string) =>
    host.run(owner, {
      action: 'history',
      conversation: conversations.get(owner)!,
      after: 0,
    }) as { events: { role: string; code?: string; text: string }[] };
  const send = (owner: string, text: string, context?: BotCallContext) => {
    if (!conversations.has(owner))
      conversations.set(
        owner,
        (host.run(owner, { action: 'discover' }) as { current: string })
          .current,
      );
    const request = randomUUID();
    requests.push(request);
    host.run(
      owner,
      {
        action: 'send',
        conversation: conversations.get(owner)!,
        request,
        text,
      },
      config,
      undefined,
      false,
      1,
      context,
    );
  };
  const answered = (owner: string, text: string) =>
    until(() => history(owner).events.some((e) => e.text === text), {
      timeout: 20_000,
      label: () =>
        'the reply ' +
        text +
        ' of ' +
        owner +
        '; the conversation says ' +
        JSON.stringify(
          history(owner).events.map((e) => [e.role, e.code, e.text]),
        ),
    });
  const tools = (request: number) =>
    model.requests[request]!.tools.map((tool) => tool.name);
  return {
    host,
    home,
    model,
    history,
    send,
    answered,
    tools,
    conversations,
    requests,
  };
}

/** The requests that reached the component of this id, and the credential each carried. */
const atComponent = (hub: HubStub, id: string) =>
  hub.requests.filter((request) => request.path === `/components/${id}/mcp`);
const credentialsAt = (hub: HubStub, id: string) => [
  ...new Set(atComponent(hub, id).map((request) => request.authorization)),
];

test('a turn of the bot has the tools of each component the Hub lists, which are reached with the credential the Hub gave for that member, at the address the Hub gave, and for him alone', async (t) => {
  const hub = await hubStub(t, {
    components: [BED, { id: 'version-server', title: 'Versions' }],
    tools: {
      '': [{ name: 'list_task_packs', inputSchema: { type: 'object' } }],
      'bed-manager': [
        {
          name: 'bed_list',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
        { name: 'bed_acquire', inputSchema: { type: 'object' } },
      ],
      'version-server': [
        {
          name: 'version_list',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
      ],
    },
  });
  hub.valid.add('cbd_alice').add('cbd_bob');
  const turn = bot(t, [
    calls('a', [BED_LIST, {}]),
    says('alice listed'),
    calls('b', [BED_LIST, {}], ['mcp__Hub-version-server__version_list', {}]),
    says('bob listed'),
  ]);
  turn.send('alice', 'list', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
  await turn.answered('alice', 'alice listed');
  // The model is offered the Hub's own tools and each component's, side by side
  for (const name of [
    'mcp__Hub__list_task_packs',
    BED_LIST,
    'mcp__Hub-bed-manager__bed_acquire',
    'mcp__Hub-version-server__version_list',
  ])
    assert.ok(turn.tools(0).includes(name), name + ' is offered');
  // Her call reached the component at the address its listing gave, with her credential and no other
  assert.deepEqual(credentialsAt(hub, 'bed-manager'), ['Bearer cbd_alice']);
  assert.ok(
    atComponent(hub, 'bed-manager').some(
      (request) =>
        request.method === 'tools/call' && request.tool === 'bed_list',
    ),
  );
  assert.match(
    JSON.stringify(turn.model.requests[1]!.messages),
    /ran bed_list on bed-manager/,
  );

  turn.send('bob', 'list', { hub: { url: hub.mcpUrl, token: 'cbd_bob' } });
  await turn.answered('bob', 'bob listed');
  // Each member's calls carried his own credential: the component was never reached with hers while he was served
  assert.deepEqual(credentialsAt(hub, 'bed-manager').sort(), [
    'Bearer cbd_alice',
    'Bearer cbd_bob',
  ]);
  assert.deepEqual(
    hub
      .carrying('cbd_bob')
      .map((request) => request.path)
      .sort()
      .filter((path, at, all) => all.indexOf(path) === at),
    ['/components/bed-manager/mcp', '/components/version-server/mcp', '/mcp'],
  );
  // The credential went to the Hub's own endpoints and to no request for the discovery document
  assert.equal(
    hub.discoveries,
    2,
    'one read of the discovery document for each turn',
  );
  assert.deepEqual(hub.discoveryAuthorizations, [undefined, undefined]);
  // The tools of a component are not the Hub's: the Hub's own endpoint was asked for none of them
  assert.equal(
    hub.requests.some(
      (request) => request.path === '/mcp' && request.tool === 'bed_list',
    ),
    false,
  );
});

test('the credential the Hub renews while a request runs goes to the components as it goes to the Hub itself, with the next request', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  hub.valid.add('cbd_first').add('cbd_renewed');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  cleanup(t, () => release());
  let held = 0;
  hub.hold = (request) =>
    request.path === '/components/bed-manager/mcp' &&
    request.tool === 'bed_list' &&
    held++ === 0
      ? gate
      : undefined;
  const turn = bot(t, [
    calls('a', [BED_LIST, {}]),
    calls('b', [BED_LIST, {}]),
    calls('c', ['mcp__Hub__list_task_packs', {}]),
    says('done'),
  ]);
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_first' } });
  await until(() => held === 1, {
    timeout: 20_000,
    label: 'the first call of the component to be held',
  });
  assert.equal(turn.host.renew('alice', 'cbd_renewed'), true);
  release();
  await turn.answered('alice', 'done');
  assert.deepEqual(
    atComponent(hub, 'bed-manager')
      .filter((request) => request.method === 'tools/call')
      .map((request) => request.authorization),
    ['Bearer cbd_first', 'Bearer cbd_renewed'],
    'a call under way keeps what it was sent with; the next carries the renewed credential',
  );
  assert.equal(
    hub.requests.findLast(
      (request) =>
        request.path === '/mcp' && request.tool === 'list_task_packs',
    )?.authorization,
    'Bearer cbd_renewed',
    'and so does the Hub itself',
  );
});

test("a Hub whose list of components cannot be read in time or in size, or is not there, leaves the turn without them, says so to the model, and keeps the Hub's own tools", async (t) => {
  const refusals: [string, (hub: HubStub) => void, { hubReadMs?: number }][] = [
    [
      'an answer that is a redirect',
      (hub) =>
        void (hub.redirect = (path) =>
          path === '/.well-known/knowledge-sync'
            ? { status: 302, location: hub.mcpUrl }
            : undefined),
      {},
    ],
    [
      'an answer over the size a document may have',
      (hub) =>
        void (hub.rawComponents = Array.from({ length: 5000 }, (_, index) => ({
          id: 'c' + index,
          title: 'x'.repeat(48),
          endpoint: `${hub.origin}/components/c${index}/mcp`,
        }))),
      {},
    ],
    [
      'an answer that does not come',
      (hub) => {
        let release!: () => void;
        const stuck = new Promise<void>((resolve) => (release = resolve));
        cleanup(t, () => release());
        hub.holdDiscovery = () => stuck;
      },
      { hubReadMs: 50 },
    ],
  ];
  for (const [why, spoil, options] of refusals) {
    const hub = await hubStub(t, { components: [BED] });
    hub.valid.add('cbd_alice');
    spoil(hub);
    const turn = bot(
      t,
      [calls('a', ['mcp__Hub__list_task_packs', {}]), says('went on')],
      options,
    );
    turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
    await turn.answered('alice', 'went on');
    assert.ok(
      turn.tools(0).includes('mcp__Hub__list_task_packs'),
      why + ": the Hub's own tools are offered",
    );
    assert.equal(
      turn.tools(0).some((name) => name.startsWith('mcp__Hub-')),
      false,
      why + ': no component is',
    );
    assert.match(
      turn.model.requests[0]!.system ?? '',
      /The Hub's components \(the services it hosts itself\) are not available in this request/,
      why,
    );
    assert.deepEqual(
      atComponent(hub, 'bed-manager'),
      [],
      why + ': nothing was sent to the component',
    );
    assert.equal(
      hub.requests.some(
        (request) =>
          request.path === '/mcp' &&
          request.authorization === 'Bearer cbd_alice' &&
          request.tool === 'list_task_packs',
      ),
      true,
      why + ": the Hub's own tool ran as him",
    );
  }
});

test('a Hub whose list of components cannot be read is told to him too, once for the request, with a code of its own: the tools of the components are not in this request and the request sent again later may bring them back', async (t) => {
  const NOTICE =
    "the tools of the Hub's components are not available for this request; sending the request again later may bring them back";
  const unreadable = async (kind: 'redirect' | 'oversize' | 'stuck') => {
    const hub = await hubStub(t, { components: [BED] });
    hub.valid.add('cbd_alice');
    if (kind === 'redirect')
      hub.redirect = (path) =>
        path === '/.well-known/knowledge-sync'
          ? { status: 302, location: hub.mcpUrl }
          : undefined;
    else if (kind === 'oversize')
      hub.rawComponents = Array.from({ length: 5000 }, (_, index) => ({
        id: 'c' + index,
        title: 'x'.repeat(48),
        endpoint: `${hub.origin}/components/c${index}/mcp`,
      }));
    else {
      let release!: () => void;
      const stuck = new Promise<void>((resolve) => (release = resolve));
      cleanup(t, () => release());
      hub.holdDiscovery = () => stuck;
    }
    return hub;
  };
  for (const kind of ['redirect', 'oversize', 'stuck'] as const) {
    const hub = await unreadable(kind);
    const turn = bot(t, [says('went on'), says('and on')], {
      hubReadMs: kind === 'stuck' ? 50 : undefined,
    });
    turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
    await turn.answered('alice', 'went on');
    const told = () =>
      turn
        .history('alice')
        .events.filter((e) => e.code === 'hub_components_unavailable');
    assert.deepEqual(
      told().map((e) => [e.role, e.text]),
      [['notice', NOTICE]],
      kind + ': he is told, once',
    );
    // The model was told as before, and the notice has no credential or address in it
    assert.match(
      turn.model.requests[0]!.system ?? '',
      /The Hub's components \(the services it hosts itself\) are not available in this request/,
    );
    assert.equal(told()[0]!.text.includes(hub.origin), false);
    // The next request that cannot read the list is told on its own
    turn.send('alice', 'again', {
      hub: { url: hub.mcpUrl, token: 'cbd_alice' },
    });
    await turn.answered('alice', 'and on');
    assert.equal(told().length, 2, kind + ': once for each request');
  }
  // Nothing to tell where the list was read: with components, and with none
  for (const components of [[BED], []]) {
    const hub = await hubStub(t, { components });
    hub.valid.add('cbd_alice');
    const turn = bot(t, [says('read fine')]);
    turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
    await turn.answered('alice', 'read fine');
    assert.deepEqual(
      turn
        .history('alice')
        .events.filter((e) => e.code === 'hub_components_unavailable'),
      [],
    );
  }
  // No Hub at all is no list that could not be read
  const alone = bot(t, [says('no hub')]);
  alone.send('alice', 'go');
  await alone.answered('alice', 'no hub');
  assert.equal(
    alone
      .history('alice')
      .events.some((e) => e.code === 'hub_components_unavailable'),
    false,
  );
});

test("a stop that comes while the Hub's list of components is being read ends the turn there: the model is never asked", async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  hub.valid.add('cbd_alice');
  let release!: () => void;
  const stuck = new Promise<void>((resolve) => (release = resolve));
  cleanup(t, () => release());
  hub.holdDiscovery = () => stuck;
  const turn = bot(t, [says('unreachable')]);
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
  await until(() => hub.discoveries === 1, {
    timeout: 20_000,
    label: "the Hub's list to be asked for",
  });
  const conversation = turn.conversations.get('alice')!;
  const request = turn.requests.at(-1)!;
  assert.deepEqual(
    turn.host.run('alice', { action: 'stop', conversation, request }),
    { stopping: true },
  );
  await until(
    () => turn.history('alice').events.some((e) => e.code === 'reply_stopped'),
    { timeout: 20_000, label: 'the stop to show' },
  );
  assert.equal(turn.model.requests.length, 0, 'the model was not asked');
  assert.deepEqual(
    hub.requests,
    [],
    'and nothing was sent to the Hub with his credential',
  );
});

test('a Hub that lists no components, or lists them with nothing left out, says nothing of them to the model', async (t) => {
  const hub = await hubStub(t, { components: [] });
  hub.valid.add('cbd_alice');
  const turn = bot(t, [says('plain')]);
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
  await turn.answered('alice', 'plain');
  assert.equal(hub.discoveries, 1);
  assert.doesNotMatch(
    turn.model.requests[0]!.system ?? '',
    /The Hub's components|The Hub lists components/,
  );
  assert.equal(
    turn.tools(0).some((name) => name.startsWith('mcp__Hub-')),
    false,
  );
});

test('a component the Hub lists at an address that is not its own origin is left out: the credential goes nowhere else, and the model is told which', async (t) => {
  const elsewhere = await hubStub(t, {
    components: [],
    tools: { other: [{ name: 'other_tool', inputSchema: { type: 'object' } }] },
  });
  elsewhere.valid.add('cbd_alice');
  const hub = await hubStub(t, {
    components: [
      BED,
      {
        id: 'other',
        title: 'Another place',
        endpoint: elsewhere.componentUrl('other'),
      },
    ],
  });
  hub.valid.add('cbd_alice');
  const turn = bot(t, [calls('a', [BED_LIST, {}]), says('listed')]);
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
  await turn.answered('alice', 'listed');
  assert.ok(turn.tools(0).includes(BED_LIST));
  assert.equal(
    turn.tools(0).some((name) => name.startsWith('mcp__Hub-other__')),
    false,
  );
  assert.match(
    turn.model.requests[0]!.system ?? '',
    /leaves out: other: its address is not on the Hub's own origin/,
  );
  assert.deepEqual(
    elsewhere.requests,
    [],
    'nothing was sent to the other origin',
  );
});

test("an entry of his own that has the name of a component is not overwritten, and the credential does not reach the Hub's component for it", async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  hub.valid.add('cbd_alice');
  const own = await mcpStub(t, {
    tools: [
      {
        name: 'own_tool',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
    ],
  });
  const turn = bot(
    t,
    [calls('a', ['mcp__Hub-bed-manager__own_tool', {}]), says('own listed')],
    {
      resolveMemberMcp: () => ({
        'Hub-bed-manager': { url: own.url, token: 'own-token' },
      }),
    },
  );
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token: 'cbd_alice' } });
  await turn.answered('alice', 'own listed');
  assert.ok(turn.tools(0).includes('mcp__Hub-bed-manager__own_tool'));
  assert.equal(turn.tools(0).includes(BED_LIST), false);
  assert.deepEqual(
    [...new Set(own.requests.map((request) => request.headers.authorization))],
    ['Bearer own-token'],
    'his own entry keeps its own credential',
  );
  assert.deepEqual(
    atComponent(hub, 'bed-manager'),
    [],
    "the Hub's component was not connected under that name",
  );
});

test('nothing the host writes holds the credential, the one the components were reached with included', async (t) => {
  const hub = await hubStub(t, { components: [BED] });
  const token = 'cbd_' + randomUUID().replaceAll('-', '');
  hub.valid.add(token);
  const turn = bot(t, [calls('a', [BED_LIST, {}]), says('listed')]);
  turn.send('alice', 'go', { hub: { url: hub.mcpUrl, token } });
  await turn.answered('alice', 'listed');
  assert.deepEqual(credentialsAt(hub, 'bed-manager'), ['Bearer ' + token]);
  turn.host.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const holding: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path).includes(token))
        holding.push(path);
    }
  };
  walk(turn.home);
  assert.deepEqual(holding, []);
  // And what a component says is not shown to the model with the credential in it: the answer of the stand-in names it
  hub.answer = (_request, bearer) => 'answered for ' + bearer;
});

const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' });
test(
  "the list of components is read, and the components are reached, under the certificate the Hub's own entry is pinned to, and not otherwise",
  {
    skip:
      OPENSSL.status === 0
        ? false
        : 'openssl is not on PATH to make a test cert',
  },
  async (t) => {
    const folder = scratch(t, 'components-cert-');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(folder, 'key.pem'),
        '-out',
        join(folder, 'cert.pem'),
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1/O=Circle Synthetic Test',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    const key = readFileSync(join(folder, 'key.pem'), 'utf8');
    const cert = readFileSync(join(folder, 'cert.pem'), 'utf8');
    const hex = new X509Certificate(cert).fingerprint256
      .replaceAll(':', '')
      .toLowerCase();
    const hub = await hubStub(t, { tls: { key, cert }, components: [BED] });
    hub.valid.add('cbd_pinned').add('cbd_other');
    const turn = bot(t, [
      calls('a', [BED_LIST, {}]),
      says('pinned'),
      says('not pinned'),
    ]);
    turn.send('alice', 'one', {
      hub: { url: hub.mcpUrl, token: 'cbd_pinned', certificateSha256: hex },
    });
    await turn.answered('alice', 'pinned');
    assert.ok(turn.tools(0).includes(BED_LIST));
    assert.deepEqual(credentialsAt(hub, 'bed-manager'), ['Bearer cbd_pinned']);
    assert.equal(hub.discoveries, 1);
    // Another certificate than the Hub's: not the Hub's list, and not the Hub's tools, and no credential goes there
    const before = hub.requests.length;
    turn.send('bob', 'two', {
      hub: {
        url: hub.mcpUrl,
        token: 'cbd_other',
        certificateSha256: createHash('sha256').update('another').digest('hex'),
      },
    });
    await turn.answered('bob', 'not pinned');
    // Her turn took two requests of the model, his is the third
    assert.equal(
      turn.tools(2).some((name) => name.startsWith('mcp__Hub')),
      false,
    );
    assert.match(
      turn.model.requests[2]!.system ?? '',
      /components .* are not available/,
    );
    assert.equal(
      hub.discoveries,
      1,
      'the second turn read no list from a server that is not the pinned one',
    );
    assert.deepEqual(
      hub.requests
        .slice(before)
        .filter((request) => request.authorization?.includes('cbd_other')),
      [],
    );
  },
);

/** A fetch that answers the discovery document the way a Hub does, with the body the test gives. */
const document = (components: unknown[]) =>
  JSON.stringify({
    schema: 'knowledge-sync-discovery@1',
    mcp: { endpoint: 'http://127.0.0.1:1/mcp' },
    components,
  });
const listed = [
  {
    id: 'bed-manager',
    title: 'Beds',
    endpoint: 'http://127.0.0.1:1/components/bed-manager/mcp',
  },
];

test("the Hub's list of components is read within a size: a document over it, declared or not, is dropped without being read on, and one under it is read", async () => {
  const at = 'http://127.0.0.1:1/mcp';
  // Under the size: read as it is
  assert.deepEqual(
    (
      await hubComponentsAt(at, async () => new Response(document(listed)))
    )?.components.map((c) => c.id),
    ['bed-manager'],
  );
  // The size it declares is over: refused before a byte is read
  let cancelled = false;
  const declared = new Response(
    new ReadableStream({ cancel: () => void (cancelled = true) }),
    { headers: { 'content-length': String(MAX_HUB_DOCUMENT_BYTES + 1) } },
  );
  assert.equal(await hubComponentsAt(at, async () => declared), undefined);
  assert.equal(cancelled, true, 'and the rest of it is not read');
  // No size declared, and more comes than a document may be: stopped at the size, whatever the Hub keeps sending
  let pulled = 0;
  let stopped = false;
  const endless = new Response(
    new ReadableStream({
      pull(controller) {
        pulled++;
        controller.enqueue(new TextEncoder().encode(' '.repeat(64 * 1024)));
      },
      cancel: () => void (stopped = true),
    }),
  );
  assert.equal(await hubComponentsAt(at, async () => endless), undefined);
  assert.equal(stopped, true);
  assert.ok(
    pulled <= MAX_HUB_DOCUMENT_BYTES / (64 * 1024) + 4,
    'it read only as far as the size, not on without end',
  );
});

test("the Hub's list of components is read within a time: an answer that stops coming ends with the signal it was read under, and says nothing", async () => {
  const controller = new AbortController();
  let reading!: () => void;
  const started = new Promise<void>((resolve) => (reading = resolve));
  const fetcher: typeof fetch = async (_url, init) => {
    // As fetch does: a signal that has ended already ends the request
    init?.signal?.throwIfAborted();
    const body = new ReadableStream({
      start(stream) {
        init?.signal?.addEventListener(
          'abort',
          () => stream.error(new DOMException('aborted', 'AbortError')),
          { once: true },
        );
      },
      pull: () => reading(),
    });
    return new Response(body);
  };
  const read = hubComponentsAt(
    'http://127.0.0.1:1/mcp',
    fetcher,
    controller.signal,
  );
  await started;
  controller.abort();
  assert.equal(await read, undefined);
});
