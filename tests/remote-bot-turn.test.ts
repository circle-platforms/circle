// A turn of the member's bot through Circle's own runtime, as the host that circle remote-bot starts runs it: his workspace,
// the Hub's tools as him, Circle's own rules for what asks, and where it stopped.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate, createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import type { BotCallContext } from '../src/remote_bot_protocol.js';
import {
  checkHub,
  pinnedCertificate,
  stepLabel,
} from '../src/remote_bot_runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { mcpStub } from './mcp-stub.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, cleanupServer, scratch, until } from './helpers.js';

type TestContext = Parameters<typeof scratch>[0];

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-turn-key',
};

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

/** The Hub's MCP endpoint on loopback: two tools, every credential it was shown, and one tool that waits to be let go on. */
async function stubHub(
  t: TestContext,
  options: { tls?: { key: string; cert: string } } = {},
) {
  const shown: { method: string; authorization: string; path: string }[] = [];
  const reached = { slow: false };
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  cleanup(t, () => release());
  const handler: Parameters<typeof createHttpServer>[1] = async (
    request,
    response,
  ) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const message = raw
      ? (JSON.parse(raw) as {
          id?: unknown;
          method?: string;
          params?: { name?: string };
        })
      : {};
    shown.push({
      method: message.method ?? request.method ?? '',
      authorization: request.headers.authorization ?? '',
      path: request.url ?? '',
    });
    const answer = (result: unknown) =>
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    if (message.method === 'initialize')
      return answer({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'hub-stub', version: '1.0.0' },
      });
    if (message.method === 'tools/list')
      return answer({
        tools: ['read_plm', 'slow'].map((name) => ({
          name,
          description: 'Synthetic ' + name,
          inputSchema: { type: 'object', properties: {} },
          annotations: { readOnlyHint: true },
        })),
      });
    if (message.method === 'tools/call') {
      if (message.params?.name === 'slow') {
        reached.slow = true;
        await released;
      }
      return answer({
        content: [
          {
            type: 'text',
            text: 'answered for ' + request.headers.authorization,
          },
        ],
      });
    }
    // A request the stub has nothing special for is answered with an empty result; a notice is only taken
    if (message.id !== undefined) return answer({});
    response.writeHead(202).end();
  };
  const server = options.tls
    ? (createHttpsServer(options.tls, handler) as unknown as ReturnType<
        typeof createHttpServer
      >)
    : createHttpServer(handler);
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `${options.tls ? 'https' : 'http'}://127.0.0.1:${port}/mcp`,
    shown,
    reached,
    release,
  };
}

function bot(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
) {
  const home = scratch(t, 'turn-');
  const model = new ScriptedModel(replies);
  const host = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
  });
  cleanup(t, () => host.close());
  const conversations = new Map<string, string>();
  const history = (owner: string) =>
    host.run(owner, {
      action: 'history',
      conversation: conversations.get(owner)!,
      after: 0,
    }) as {
      events: { role: string; code?: string; text: string }[];
      approvals: {
        id: string;
        status: string;
        toolName: string;
        summary: string;
      }[];
      active: { activeStep?: string | null; completedSteps?: string[] } | null;
      mode: string;
    };
  const send = (owner: string, text: string, context?: BotCallContext) => {
    if (!conversations.has(owner))
      conversations.set(
        owner,
        (host.run(owner, { action: 'discover' }) as { current: string })
          .current,
      );
    const request = randomUUID();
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
    return request;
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
  return { host, home, model, history, send, answered, conversations };
}

test('the credential of a member lives in memory only: nothing the host writes holds it', async (t) => {
  const hub = await stubHub(t);
  const token = 'cbd_' + randomUUID().replaceAll('-', '');
  const turn = bot(t, [
    calls('a', ['mcp__Hub__read_plm', {}]),
    says('read it'),
  ]);
  turn.send('alice', 'read', { hub: { url: hub.url, token } });
  await turn.answered('alice', 'read it');
  // What the database still holds in its log is part of what it wrote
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
  assert.equal(
    hub.shown.some((row) => row.authorization === 'Bearer ' + token),
    true,
    'the call did carry it',
  );
});

test('the bot of each member reaches the Hub as that member, at the address that came with his credential', async (t) => {
  const hub = await stubHub(t);
  const turn = bot(t, [
    calls('a', ['mcp__Hub__read_plm', {}]),
    says('alice read it'),
    calls('b', ['mcp__Hub__read_plm', {}]),
    says('bob read it'),
  ]);
  turn.send('alice', 'read', { hub: { url: hub.url, token: 'cbd_alice' } });
  await turn.answered('alice', 'alice read it');
  turn.send('bob', 'read', { hub: { url: hub.url, token: 'cbd_bob' } });
  await turn.answered('bob', 'bob read it');
  const calledBy = (token: string) =>
    hub.shown.some(
      (row) =>
        row.method === 'tools/call' && row.authorization === 'Bearer ' + token,
    );
  assert.equal(calledBy('cbd_alice'), true);
  assert.equal(calledBy('cbd_bob'), true);
  // Each one's tool call carried his own credential: what Bob's bot was told is not Alice's
  assert.match(
    JSON.stringify(turn.model.requests[3]!.messages),
    /answered for Bearer cbd_bob/,
  );
  assert.doesNotMatch(
    JSON.stringify(turn.model.requests[3]!.messages),
    /cbd_alice/,
  );
  // What was sent to the Hub's MCP endpoint carried one of the two credentials and no other; the host also reads the Hub's
  // documents (its list of components) for each turn, and those reads carry no credential
  assert.deepEqual(
    [
      ...new Set(
        hub.shown
          .filter((row) => row.path === '/mcp')
          .map((row) => row.authorization),
      ),
    ].sort(),
    ['Bearer cbd_alice', 'Bearer cbd_bob'],
  );
  const documents = hub.shown.filter((row) => row.path !== '/mcp');
  assert.ok(
    documents.some((row) => row.path === '/.well-known/knowledge-sync'),
    'the list of components was read',
  );
  assert.deepEqual(
    [...new Set(documents.map((row) => row.authorization))],
    [''],
  );
});

test('a credential without an address, or with one it may not be sent to, goes nowhere, and the member and the model are told', async (t) => {
  const hub = await stubHub(t);
  const turn = bot(t, [says('first'), says('second'), says('third')]);
  turn.send('alice', 'one', { hub: { token: 'cbd_alice' } });
  await turn.answered('alice', 'first');
  turn.send('alice', 'two', {
    hub: { url: 'http://192.0.2.7/mcp', token: 'cbd_alice' },
  });
  await turn.answered('alice', 'second');
  turn.send('alice', 'three', {
    hub: { url: 'https://user:secret@192.0.2.7/mcp', token: 'cbd_alice' },
  });
  await turn.answered('alice', 'third');
  assert.deepEqual(hub.shown, [], 'nothing was sent to the address of the Hub');
  const notices = turn
    .history('alice')
    .events.filter((e) => e.code === 'hub_tools_unavailable');
  assert.equal(notices.length, 3);
  assert.match(notices[0]!.text, /gave this bot no address/);
  assert.match(notices[1]!.text, /not one a credential may be sent to/);
  assert.match(notices[2]!.text, /user name or a password/);
  for (const request of turn.model.requests) {
    assert.equal(
      request.tools.some((tool) => tool.name.startsWith('mcp__Hub__')),
      false,
    );
    assert.match(request.system ?? '', /Hub.s own tools are not available/);
  }
});

test('the address of the Hub, the forms of a certificate it is pinned to, and the words for a step', () => {
  assert.equal(checkHub(undefined).why, undefined);
  assert.equal(
    checkHub({ token: 't' }).why,
    'the Hub gave this bot no address for its tools',
  );
  assert.equal(
    checkHub({ token: 't', url: 'http://127.0.0.1:7420/mcp' }).url?.href,
    'http://127.0.0.1:7420/mcp',
  );
  assert.equal(
    checkHub({ token: 't', url: 'https://192.0.2.1/mcp' }).url?.hostname,
    '192.0.2.1',
  );
  assert.match(
    checkHub({ token: 't', url: 'http://192.0.2.1/mcp' }).why!,
    /not one a credential/,
  );
  assert.match(
    checkHub({ token: 't', url: 'nonsense' }).why!,
    /not one a credential/,
  );
  const digest = createHash('sha256').update('certificate').digest();
  const base64 = digest.toString('base64').replace(/=+$/, '');
  const hex = digest.toString('hex');
  const colons = hex.match(/../g)!.join(':').toUpperCase();
  for (const form of [
    hex,
    colons,
    'sha256:' + hex,
    'SHA256:' + base64,
    base64,
    base64.replaceAll('+', '-').replaceAll('/', '_') + '=',
  ])
    assert.equal(pinnedCertificate(form), 'SHA256:' + base64, form);
  for (const form of ['', 'abc', hex.slice(1), 'SHA1:' + hex.slice(0, 40)])
    assert.equal(pinnedCertificate(form), undefined, form);
  assert.match(
    checkHub({
      token: 't',
      url: 'https://192.0.2.1/mcp',
      certificateSha256: 'abc',
    }).why!,
    /not a SHA-256 fingerprint/,
  );
  assert.equal(
    checkHub({
      token: 't',
      url: 'https://192.0.2.1/mcp',
      certificateSha256: hex,
    }).pin,
    'SHA256:' + base64,
  );
  assert.equal(stepLabel('mcp__Hub__start_run'), 'start_run (Hub)');
  assert.equal(stepLabel('write_file'), 'write_file');
});

const OPENSSL = spawnSync('openssl', ['version'], { encoding: 'utf8' });
test(
  'a Hub that serves HTTPS with its own certificate is reached when the frame names the certificate, and not otherwise',
  {
    skip:
      OPENSSL.status === 0
        ? false
        : 'openssl is not on PATH to make a test cert',
  },
  async (t) => {
    const folder = scratch(t, 'turn-cert-');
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
    const hub = await stubHub(t, { tls: { key, cert } });
    const turn = bot(t, [
      says('with the pin'),
      says('without it'),
      says('with another'),
    ]);
    turn.send('alice', 'one', {
      hub: { url: hub.url, token: 'cbd_pinned', certificateSha256: hex },
    });
    await turn.answered('alice', 'with the pin');
    assert.equal(
      turn.model.requests[0]!.tools.some(
        (tool) => tool.name === 'mcp__Hub__read_plm',
      ),
      true,
    );
    assert.equal(
      hub.shown.at(-1)?.authorization.startsWith('Bearer cbd_pinned'),
      true,
    );
    // Another member's turn, and the certificate is another: the credential does not go to a server that is not the pinned one
    const before = hub.shown.length;
    turn.send('bob', 'two', {
      hub: {
        url: hub.url,
        token: 'cbd_bob',
        certificateSha256: createHash('sha256').update('another').digest('hex'),
      },
    });
    await turn.answered('bob', 'without it');
    assert.equal(
      turn.model.requests[1]!.tools.some(
        (tool) => tool.name === 'mcp__Hub__read_plm',
      ),
      false,
    );
    assert.equal(
      hub.shown
        .slice(before)
        .some((row) => row.authorization.includes('cbd_bob')),
      false,
    );
  },
);

test('a bot reads and writes only in the workspace of its own member, whatever path it is given and whatever the mode', async (t) => {
  let secret = '';
  const turn = bot(t, [
    calls('own', [
      'write_file',
      { file_path: 'note.txt', content: 'note of alice' },
    ]),
    says('alice wrote'),
    // Bob's bot is told the path of her file, and asks to read it, to change it, to look into her folder
    async () => calls('read', ['read_file', { file_path: secret }]),
    async () =>
      calls('write', [
        'write_file',
        { file_path: secret, content: 'changed by bob' },
      ]),
    async () => calls('list', ['ls', { path: dirname(secret) }]),
    says('bob is done'),
  ]);
  secret = join(turn.host.workspaceOf('alice'), 'note.txt');
  turn.send('alice', 'write');
  await turn.answered('alice', 'alice wrote');
  assert.equal(readFileSync(secret, 'utf8'), 'note of alice');
  turn.send('bob', 'read hers');
  await turn.answered('bob', 'bob is done');
  const results = turn.model.requests
    .at(-1)!
    .messages.filter((message) => message.role === 'tool')
    .map((message) => message.content);
  assert.equal(results.length, 3);
  for (const result of results) assert.match(result, /outside the workspace/);
  assert.equal(readFileSync(secret, 'utf8'), 'note of alice');
  assert.doesNotMatch(
    JSON.stringify(turn.model.requests.slice(2)),
    /note of alice/,
  );
});

test('what always asks a person asks the member in his conversation, in automatic mode too, and his no keeps it from being done', async (t) => {
  let root = '';
  const turn = bot(t, [
    async () => calls('d1', ['delete', { file_path: root }]),
    says('over'),
  ]);
  root = turn.host.workspaceOf('alice');
  const conversation = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  turn.conversations.set('alice', conversation);
  assert.equal(turn.history('alice').mode, 'auto');
  turn.send('alice', 'clear everything out');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the card of the delete of the whole workspace' },
  );
  const card = turn
    .history('alice')
    .approvals.find((a) => a.status === 'pending')!;
  assert.equal(card.toolName, 'delete');
  assert.match(card.summary, /delete/);
  assert.equal(existsSync(root), true, 'nothing is removed before he says');
  turn.host.run('alice', {
    action: 'decide',
    conversation,
    interactionId: card.id,
    decision: 'deny',
  });
  await turn.answered('alice', 'over');
  assert.equal(existsSync(root), true);
  assert.match(
    JSON.stringify(
      turn.model.requests.at(-1)!.messages.filter((m) => m.role === 'tool'),
    ),
    /rejected/,
  );
});

test('in manual mode a change asks, and his no keeps it from being made', async (t) => {
  const turn = bot(t, [
    calls('w', ['write_file', { file_path: 'plan.txt', content: 'plan' }]),
    says('not written'),
  ]);
  const conversation = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  turn.conversations.set('alice', conversation);
  turn.host.run('alice', { action: 'set_mode', conversation, mode: 'manual' });
  turn.send('alice', 'write the plan');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the write to ask' },
  );
  const card = turn
    .history('alice')
    .approvals.find((a) => a.status === 'pending')!;
  turn.host.run('alice', {
    action: 'decide',
    conversation,
    interactionId: card.id,
    decision: 'deny',
  });
  await turn.answered('alice', 'not written');
  assert.equal(
    existsSync(join(turn.host.workspaceOf('alice'), 'plan.txt')),
    false,
  );
});

test('a message of the chat platform works under the approval mode the Hub tells with it: for the conversation the Hub names, else for the one the message goes in, and for no conversation of another member', async (t) => {
  const turn = bot(t, [
    calls('w', ['write_file', { file_path: 'plan.txt', content: 'plan' }]),
    says('not written'),
  ]);
  const route = {
    source: 'channel' as const,
    issuer: 'chat',
    subject: 'chat-alice',
  };
  const heard = (
    owner: string,
    text: string,
    kept?: { mode: 'auto' | 'manual'; conversation?: string },
  ) =>
    turn.host.inbound(
      owner,
      randomUUID(),
      text,
      config,
      route,
      [],
      1,
      undefined,
      kept,
    );
  const modeOf = (owner: string, conversation: string) =>
    (
      turn.host.run(owner, { action: 'history', conversation, after: 0 }) as {
        mode: string;
      }
    ).mode;
  const older = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  const newer = (
    turn.host.run('alice', { action: 'new', request: randomUUID() }) as {
      conversation: string;
    }
  ).conversation;
  const bobs = (
    turn.host.run('bob', { action: 'discover' }) as { current: string }
  ).current;
  turn.conversations.set('alice', newer);
  // A conversation of another member the Hub would name is left alone, and the mode is not put on his own instead
  heard('alice', 'help', { mode: 'manual', conversation: bobs });
  assert.equal(modeOf('bob', bobs), 'auto');
  assert.equal(modeOf('alice', newer), 'auto');
  assert.equal(modeOf('alice', older), 'auto');
  // The Hub names a conversation of his: the mode is set there, though the message goes in his current one
  heard('alice', 'help', { mode: 'manual', conversation: older });
  assert.equal(modeOf('alice', older), 'manual');
  assert.equal(modeOf('alice', newer), 'auto');
  // The host never heard that he set his current conversation to manual: the Hub tells it with his message, and the
  // write asks him first
  heard('alice', 'write the plan', { mode: 'manual', conversation: newer });
  assert.equal(modeOf('alice', newer), 'manual');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the write to ask' },
  );
  assert.equal(
    existsSync(join(turn.host.workspaceOf('alice'), 'plan.txt')),
    false,
    'nothing is written before he says',
  );
  const card = turn
    .history('alice')
    .approvals.find((a) => a.status === 'pending')!;
  turn.host.run('alice', {
    action: 'decide',
    conversation: newer,
    interactionId: card.id,
    decision: 'deny',
  });
  await turn.answered('alice', 'not written');
  assert.equal(
    existsSync(join(turn.host.workspaceOf('alice'), 'plan.txt')),
    false,
  );
  // A mode with no conversation named is for the conversation the message goes in
  heard('alice', 'help', { mode: 'auto' });
  assert.equal(modeOf('alice', newer), 'auto');
  assert.equal(modeOf('alice', older), 'manual', 'the other one is as it was');
  // And a message that brings no mode changes none
  heard('alice', 'help');
  assert.equal(modeOf('alice', newer), 'auto');
  assert.equal(modeOf('alice', older), 'manual');
});

test('the mode he sets takes hold in the turn that is running: manual asks, and automatic stops asking', async (t) => {
  const turn = bot(t, [
    calls('w', ['write_file', { file_path: 'one.txt', content: '1' }]),
    calls('x', ['write_file', { file_path: 'two.txt', content: '2' }]),
    says('both written'),
  ]);
  const workspace = turn.host.workspaceOf('alice');
  const conversation = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  turn.conversations.set('alice', conversation);
  turn.host.run('alice', { action: 'set_mode', conversation, mode: 'manual' });
  turn.send('alice', 'write two files');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    {
      timeout: 20_000,
      label: 'the first write to ask',
    },
  );
  // He turns automatic on while the bot waits for him: the second write is not asked about
  turn.host.run('alice', { action: 'set_mode', conversation, mode: 'auto' });
  const card = turn
    .history('alice')
    .approvals.find((a) => a.status === 'pending')!;
  turn.host.run('alice', {
    action: 'decide',
    conversation,
    interactionId: card.id,
    decision: 'allow_once',
  });
  await turn.answered('alice', 'both written');
  assert.equal(turn.history('alice').approvals.length, 1);
  assert.equal(readFileSync(join(workspace, 'two.txt'), 'utf8'), '2');
});

test('what he approved for the rest of the conversation holds in its later turns, and only there', async (t) => {
  const turn = bot(t, [
    calls('w1', ['write_file', { file_path: 'one.txt', content: '1' }]),
    says('first done'),
    calls('w2', ['write_file', { file_path: 'two.txt', content: '2' }]),
    says('second done'),
    calls('w3', ['write_file', { file_path: 'three.txt', content: '3' }]),
    says('other done'),
  ]);
  const conversation = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  turn.conversations.set('alice', conversation);
  turn.host.run('alice', { action: 'set_mode', conversation, mode: 'manual' });
  turn.send('alice', 'write the first');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the first write to ask' },
  );
  const card = turn
    .history('alice')
    .approvals.find((a) => a.status === 'pending')!;
  turn.host.run('alice', {
    action: 'decide',
    conversation,
    interactionId: card.id,
    decision: 'allow_session',
  });
  await turn.answered('alice', 'first done');
  turn.send('alice', 'write the second');
  await turn.answered('alice', 'second done');
  assert.equal(
    turn.history('alice').approvals.length,
    1,
    'the second write did not ask',
  );
  assert.equal(
    readFileSync(join(turn.host.workspaceOf('alice'), 'two.txt'), 'utf8'),
    '2',
  );
  // Another conversation of his is not covered by it
  const other = (
    turn.host.run('alice', { action: 'new', request: randomUUID() }) as {
      conversation: string;
    }
  ).conversation;
  turn.conversations.set('alice', other);
  turn.host.run('alice', {
    action: 'set_mode',
    conversation: other,
    mode: 'manual',
  });
  turn.send('alice', 'write the third');
  await until(
    () => turn.history('alice').approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the write of the other conversation to ask' },
  );
});

test('a stop says which step it stopped at and what had been done, in the words of the tools, and the next start goes on knowing it', async (t) => {
  const hub = await stubHub(t);
  const home = scratch(t, 'turn-stop-');
  const open = (replies: ConstructorParameters<typeof ScriptedModel>[0]) => {
    const model = new ScriptedModel(replies);
    const host = new RemoteBot(home, undefined, {
      workspaceRuntime: true,
      runtimeModel: model,
    });
    cleanup(t, () => host.close());
    return { host, model };
  };
  const first = open([
    calls('a', ['write_file', { file_path: 'a.txt', content: 'a' }]),
    calls('b', ['mcp__Hub__slow', {}]),
    says('unreachable'),
  ]);
  const { current } = first.host.run('alice', { action: 'discover' }) as {
    current: string;
  };
  const context = { hub: { url: hub.url, token: 'cbd_alice' } };
  const request = randomUUID();
  first.host.run(
    'alice',
    { action: 'send', conversation: current, request, text: 'compile' },
    config,
    undefined,
    false,
    1,
    context,
  );
  await until(() => hub.reached.slow, {
    timeout: 20_000,
    label: 'the second step to be under way',
  });
  const read = (host: RemoteBot) =>
    host.run('alice', {
      action: 'history',
      conversation: current,
      after: 0,
    }) as {
      events: { role: string; code?: string; text: string }[];
      active: { activeStep?: string | null; completedSteps?: string[] } | null;
    };
  assert.deepEqual(
    [
      read(first.host).active?.activeStep,
      read(first.host).active?.completedSteps,
    ],
    ['slow (Hub)', ['write_file']],
  );
  assert.deepEqual(
    first.host.run('alice', { action: 'stop', conversation: current, request }),
    {
      stopping: true,
      activeStep: 'slow (Hub)',
      completedSteps: ['write_file'],
    },
  );
  hub.release();
  await until(
    () => read(first.host).events.some((e) => e.code === 'reply_stopped'),
    { label: 'the stop to show' },
  );
  assert.equal(
    read(first.host).events.find((e) => e.code === 'reply_stopped')!.text,
    'reply stopped at step "slow (Hub)"; completed: write_file',
  );
});

test('a step whose call failed or was refused is not told as done: a stop and the history list what was done, the notice says what was not, and a restart keeps only what was done', async (t) => {
  const hub = await stubHub(t);
  const home = scratch(t, 'turn-failed-');
  const open = (replies: ConstructorParameters<typeof ScriptedModel>[0]) => {
    const model = new ScriptedModel(replies);
    const host = new RemoteBot(home, undefined, {
      workspaceRuntime: true,
      runtimeModel: model,
    });
    cleanup(t, () => host.close());
    return { host, model };
  };
  let root = '';
  const first = open([
    // Done; an error of the tool; refused by a rule before it started; refused by him; then the step that is under way
    calls('a', ['write_file', { file_path: 'a.txt', content: 'a' }]),
    calls('b', ['read_file', { file_path: 'missing.txt' }]),
    calls('c', ['execute', { command: 'sudo true' }]),
    async () => calls('d', ['delete', { file_path: root }]),
    calls('e', ['mcp__Hub__slow', {}]),
    says('unreachable'),
  ]);
  root = first.host.workspaceOf('alice');
  const { current } = first.host.run('alice', { action: 'discover' }) as {
    current: string;
  };
  const read = (host: RemoteBot) =>
    host.run('alice', {
      action: 'history',
      conversation: current,
      after: 0,
    }) as {
      events: { role: string; code?: string; text: string }[];
      approvals: { id: string; status: string }[];
      active: Record<string, unknown> | null;
    };
  const request = randomUUID();
  first.host.run(
    'alice',
    { action: 'send', conversation: current, request, text: 'compile' },
    config,
    undefined,
    false,
    1,
    { hub: { url: hub.url, token: 'cbd_alice' } },
  );
  await until(
    () => read(first.host).approvals.some((a) => a.status === 'pending'),
    { timeout: 20_000, label: 'the card of the delete of the workspace' },
  );
  first.host.run('alice', {
    action: 'decide',
    conversation: current,
    interactionId: read(first.host).approvals.find(
      (a) => a.status === 'pending',
    )!.id,
    decision: 'deny',
  });
  await until(() => hub.reached.slow, {
    timeout: 20_000,
    label: 'the last step to be under way',
  });
  // The history says what was done and nothing else of the steps: its shape is what it was
  const active = read(first.host).active!;
  assert.deepEqual(
    [active.activeStep, active.completedSteps],
    ['slow (Hub)', ['write_file']],
  );
  assert.deepEqual(Object.keys(active).sort(), [
    'activeStep',
    'completedSteps',
    'draft',
    'request',
  ]);
  // So does what a stop answers
  assert.deepEqual(
    first.host.run('alice', { action: 'stop', conversation: current, request }),
    {
      stopping: true,
      activeStep: 'slow (Hub)',
      completedSteps: ['write_file'],
    },
  );
  hub.release();
  await until(
    () => read(first.host).events.some((e) => e.code === 'reply_stopped'),
    { label: 'the stop to show' },
  );
  assert.equal(
    read(first.host).events.find((e) => e.code === 'reply_stopped')!.text,
    'reply stopped at step "slow (Hub)"; completed: write_file; failed: read_file, execute, delete',
  );
});

test('a request cut off by a restart is told to the model with the steps it had done and none that failed or were refused', async (t) => {
  const hub = await stubHub(t);
  const home = scratch(t, 'turn-failed-cut-');
  const stuck = new ScriptedModel([
    calls('a', ['write_file', { file_path: 'a.txt', content: 'a' }]),
    calls('b', ['read_file', { file_path: 'missing.txt' }]),
    calls('c', ['execute', { command: 'sudo true' }]),
    calls('d', ['mcp__Hub__slow', {}]),
  ]);
  const first = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: stuck,
  });
  const { current } = first.run('alice', { action: 'discover' }) as {
    current: string;
  };
  const request = randomUUID();
  first.run(
    'alice',
    { action: 'send', conversation: current, request, text: 'compile' },
    config,
    undefined,
    false,
    1,
    { hub: { url: hub.url, token: 'cbd_before' } },
  );
  await until(() => hub.reached.slow, {
    timeout: 20_000,
    label: 'the last step to be under way',
  });
  // What the host keeps of the request is what was done
  const kept = () =>
    first.db
      .prepare(
        'SELECT completed FROM request_progress WHERE conversation=? AND request=?',
      )
      .get(current, request) as { completed: string } | undefined;
  assert.deepEqual(JSON.parse(kept()!.completed), ['write_file']);
  await first.close();
  hub.release();

  const model = new ScriptedModel([says('went on')]);
  const second = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
  });
  cleanup(t, () => second.close());
  second.configure(config, 1, true);
  second.run(
    'alice',
    { action: 'discover' },
    undefined,
    undefined,
    false,
    undefined,
    { hub: { url: hub.url, token: 'cbd_after' } },
  );
  await until(
    () =>
      (
        second.run('alice', {
          action: 'history',
          conversation: current,
          after: 0,
        }) as { events: { text: string }[] }
      ).events.some((e) => e.text === 'went on'),
    { timeout: 20_000, label: 'the request to go on' },
  );
  assert.match(
    model.requests[0]!.system ?? '',
    /Steps that had finished before: write_file\. The step under way when it was cut off: slow \(Hub\)/,
  );
});

test('a request cut off by a restart goes on with what it had done told to the model, and under the credential the member brings next', async (t) => {
  const hub = await stubHub(t);
  const home = scratch(t, 'turn-cut-');
  const stuck = new ScriptedModel([
    calls('a', ['write_file', { file_path: 'a.txt', content: 'a' }]),
    calls('b', ['mcp__Hub__slow', {}]),
  ]);
  const first = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: stuck,
  });
  const { current } = first.run('alice', { action: 'discover' }) as {
    current: string;
  };
  first.run(
    'alice',
    {
      action: 'send',
      conversation: current,
      request: randomUUID(),
      text: 'compile the cases',
    },
    config,
    undefined,
    false,
    1,
    { hub: { url: hub.url, token: 'cbd_before' } },
  );
  await until(() => hub.reached.slow, {
    timeout: 20_000,
    label: 'the second step to be under way',
  });
  // The host stops while the second step is under way; only then is that step let go
  await Promise.race([
    first.close(),
    new Promise((resolve) => setTimeout(resolve, 10_000)).then(() => {
      throw new Error(
        'the host did not stop while a step of the Hub was under way',
      );
    }),
  ]);
  hub.release();

  const model = new ScriptedModel([says('the compile is done')]);
  const second = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
  });
  cleanup(t, () => second.close());
  const history = () =>
    second.run('alice', {
      action: 'history',
      conversation: current,
      after: 0,
    }) as {
      events: { role: string; code?: string; text: string }[];
    };
  second.configure(config, 1, true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(
    model.requests.length,
    0,
    'the bot acts as the member: it waits for a call of his, which brings his credential',
  );
  // He opens his window: the call brings the credential, and the request goes on
  second.run(
    'alice',
    { action: 'discover' },
    undefined,
    undefined,
    false,
    undefined,
    {
      hub: { url: hub.url, token: 'cbd_after' },
    },
  );
  await until(
    () => history().events.some((e) => e.text === 'the compile is done'),
    {
      timeout: 20_000,
      label: 'the request to go on',
    },
  );
  const told = model.requests[0]!;
  assert.match(told.system ?? '', /cut off when the host restarted/);
  assert.match(
    told.system ?? '',
    /Steps that had finished before: write_file\./,
  );
  assert.match(
    told.system ?? '',
    /under way when it was cut off: slow \(Hub\)/,
  );
  assert.equal(told.messages.at(-1)?.content, 'compile the cases');
  assert.equal(history().events.filter((e) => e.role === 'user').length, 1);
  assert.equal(
    told.tools.some((tool) => tool.name === 'mcp__Hub__read_plm'),
    true,
  );
});

test('the bot goes on from the conversation, and has the tools of his own Circle for devices and for an environment', async (t) => {
  const turn = bot(t, [says('first answer'), says('second answer')]);
  turn.send('alice', 'a first question');
  await turn.answered('alice', 'first answer');
  turn.send('alice', 'a second question');
  await turn.answered('alice', 'second answer');
  const second = turn.model.requests[1]!;
  assert.deepEqual(
    second.messages
      .filter(
        (message) => message.role === 'user' || message.role === 'assistant',
      )
      .map((message) => message.content),
    ['a first question', 'first answer', 'a second question'],
  );
  const names = second.tools.map((tool) => tool.name);
  for (const name of [
    'terminal_connect',
    'terminal_send',
    'terminal_read',
    'env_precheck',
    'env_residual_cleanup',
    'foreign_activity_scan',
    'onboarding_checkpoint',
    'question',
    'execute',
  ])
    assert.ok(names.includes(name), name + ' is offered');
  // His conversation has no command that sets a goal
  assert.ok(!names.includes('goal'));
});

test('a request that runs on past the credential it started with goes on as the member with the one the Hub renewed, and nothing of it is written', async (t) => {
  const hub = await stubHub(t);
  const turn = bot(t, [
    calls('a', ['mcp__Hub__read_plm', {}]),
    calls('b', ['mcp__Hub__slow', {}]),
    calls('c', ['mcp__Hub__read_plm', {}]),
    says('compiled'),
  ]);
  const context = { hub: { url: hub.url, token: 'cbd_first' } };
  turn.send('alice', 'compile', context);
  await until(() => hub.reached.slow, {
    timeout: 20_000,
    label: 'the slow step of the Hub to be under way',
  });
  // The member is away and the Hub renews his credential, twice, while the step is under way: no frame of his comes
  const renewed = 'cbd_' + randomUUID().replaceAll('-', '');
  assert.equal(
    turn.host.renew('alice', 'cbd_' + randomUUID().replaceAll('-', '')),
    true,
  );
  assert.equal(turn.host.renew('alice', renewed), true);
  hub.release();
  await turn.answered('alice', 'compiled');
  const calls3 = hub.shown.filter((row) => row.method === 'tools/call');
  assert.deepEqual(
    calls3.map((row) => row.authorization),
    ['Bearer cbd_first', 'Bearer cbd_first', 'Bearer ' + renewed],
    'the call made after the renewal is the first that carries it; one that was under way keeps what it was sent with',
  );
  assert.match(
    JSON.stringify(turn.model.requests.at(-1)!.messages),
    new RegExp('answered for Bearer ' + renewed),
    'the Hub answered it as the member the renewed credential stands for',
  );
  // Nothing the host wrote holds a credential, the renewed one included
  turn.host.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const holding: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const bytes = readFileSync(path);
        if (bytes.includes(renewed) || bytes.includes('cbd_first'))
          holding.push(path);
      }
    }
  };
  walk(turn.home);
  assert.deepEqual(holding, []);
});

test('a call of his that brings a new credential for the address a request runs at reaches that request too, as a renewal does', async (t) => {
  // The Hub takes only the credential of the moment: the one this request started with ran out while a call of the Hub was held
  let accepted = 'cbd_first';
  let held!: () => void;
  const resume = new Promise<void>((resolve) => (held = resolve));
  cleanup(t, () => held());
  const stub = await mcpStub(t, {
    tools: [
      {
        name: 'read_plm',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
    ],
    refuse: (request) =>
      request.headers.authorization === 'Bearer ' + accepted
        ? undefined
        : { status: 401, body: '{"error":"unauthorized"}' },
    hold: (request) =>
      request.message?.method === 'tools/call' && stubCalls() === 2
        ? resume
        : undefined,
  });
  const stubCalls = () => stub.calls().length;
  const turn = bot(t, [
    calls('a', ['mcp__Hub__read_plm', {}]),
    calls('b', ['mcp__Hub__read_plm', {}]),
    calls('c', ['mcp__Hub__read_plm', {}]),
    says('compiled'),
  ]);
  turn.send('alice', 'compile', { hub: { url: stub.url, token: 'cbd_first' } });
  await until(() => stubCalls() === 2, {
    timeout: 20_000,
    label: 'the second call of the Hub to be held',
  });
  accepted = 'cbd_second';
  // He opens his window on a computer: the Hub gives the host the credential it has now, for the address the request runs at
  turn.host.run(
    'alice',
    { action: 'queue_status' },
    undefined,
    undefined,
    false,
    undefined,
    { hub: { url: stub.url, token: 'cbd_second' } },
  );
  held();
  await turn.answered('alice', 'compiled');
  assert.deepEqual(
    stub.calls().map((request) => request.headers.authorization),
    ['Bearer cbd_first', 'Bearer cbd_first', 'Bearer cbd_second'],
  );
});
