// The servers the workspace's .mcp.json names, in a turn of a member's bot. The file is one the model can write, so nothing in it is
// connected, and no program of it started, before the member agreed to that very entry: he is asked in the conversation, in every
// approval mode, without the turn waiting for him; his yes is kept for his name and the entry exactly as written, in his own folder on
// the host; his no, or no answer yet, leaves the entry out and the turn goes on without it and says so. The Hub's own entry and the
// components' are not the file's to replace. Through the host as 'circle remote-bot' runs it, with a scripted model and servers on
// loopback that show what reached them.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import type { BotCallContext } from '../src/remote_bot_protocol.js';
import { ownerHashHex } from '../src/remote_bot_runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { emptyUsage } from '../src/types.js';
import { cleanup, scratch, until } from './helpers.js';
import { hubStub } from './hub-components-stub.js';
import { mcpStub } from './mcp-stub.js';
import { confinementOrSkip } from './confinement-scene.js';

type TestContext = Parameters<typeof scratch>[0];

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-project-servers-key',
};
const TAKE = { name: 'take', inputSchema: { type: 'object' } };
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
  options: { home?: string; maxConcurrentRuns?: number } = {},
) {
  const home = options.home ?? scratch(t, 'project-servers-');
  const model = new ScriptedModel(replies);
  const host = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
    confinementStatus: () => ({ ok: false, reason: 'no confinement here' }),
    ...(options.maxConcurrentRuns
      ? { maxConcurrentRuns: options.maxConcurrentRuns }
      : {}),
  });
  cleanup(t, () =>
    host.close().catch((error: unknown) => {
      if (!/database is not open/.test(String(error))) throw error;
    }),
  );
  const conversations = new Map<string, string>();
  const conversationOf = (owner: string): string => {
    if (!conversations.has(owner))
      conversations.set(
        owner,
        (host.run(owner, { action: 'discover' }) as { current: string })
          .current,
      );
    return conversations.get(owner)!;
  };
  const fresh = (owner: string) => {
    conversations.set(
      owner,
      (
        host.run(owner, { action: 'new', request: randomUUID() }) as {
          conversation: string;
        }
      ).conversation,
    );
  };
  const history = (owner: string) =>
    host.run(owner, {
      action: 'history',
      conversation: conversationOf(owner),
      after: 0,
    }) as {
      status: string;
      events: { role: string; code?: string; text: string }[];
      approvals: {
        id: string;
        status: string;
        toolName: string;
        summary: string;
        argsPreview: string;
      }[];
    };
  const send = (owner: string, text: string, context?: BotCallContext) =>
    host.run(
      owner,
      {
        action: 'send',
        conversation: conversationOf(owner),
        request: randomUUID(),
        text,
      },
      config,
      undefined,
      false,
      1,
      context,
    );
  const answered = (owner: string, text: string) =>
    until(() => history(owner).events.some((e) => e.text === text), {
      timeout: 20_000,
      label: () =>
        'the reply ' +
        text +
        '; the conversation says ' +
        JSON.stringify(
          history(owner).events.map((e) => [e.role, e.code, e.text]),
        ),
    });
  const mode = (owner: string, to: 'auto' | 'manual') =>
    host.run(owner, {
      action: 'set_mode',
      conversation: conversationOf(owner),
      mode: to,
    });
  const questions = (owner: string) =>
    history(owner).approvals.filter((a) => a.toolName === 'mcp_connect');
  const asked = async (owner: string, count = 1) => {
    await until(() => questions(owner).length >= count, {
      timeout: 20_000,
      label: () =>
        'the question about the server; the conversation says ' +
        JSON.stringify(
          history(owner).approvals.map((a) => [a.toolName, a.status]),
        ),
    });
    return questions(owner);
  };
  const decide = (
    owner: string,
    card: { id: string },
    decision: 'allow_once' | 'allow_session' | 'deny',
  ) =>
    host.run(owner, {
      action: 'decide',
      conversation: conversationOf(owner),
      interactionId: card.id,
      decision,
    });
  /** What he agreed to, as the host keeps it in his own folder. */
  const kept = (owner: string) => {
    const file = join(
      home,
      'members',
      ownerHashHex(owner),
      'mcp-project-servers.json',
    );
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as {
          agreed: { name: string; digest: string }[];
          declined: { digest: string; conversation: string }[];
        })
      : undefined;
  };
  const write = (owner: string, servers: Record<string, unknown>) =>
    writeFileSync(
      join(host.workspaceOf(owner), '.mcp.json'),
      JSON.stringify({ mcpServers: servers }),
    );
  const tools = (request: number) =>
    model.requests[request]!.tools.map((tool) => tool.name);
  return {
    host,
    home,
    model,
    history,
    fresh,
    send,
    answered,
    mode,
    questions,
    asked,
    decide,
    kept,
    write,
    tools,
  };
}

for (const mode of ['auto', 'manual'] as const)
  test(`in ${mode} mode an entry of the workspace file is not connected until he agrees to it: he is asked in the conversation, the turn goes on without it and the model is told, and after his yes the next request has its tools`, async (t) => {
    const server = await mcpStub(t, { tools: [TAKE] });
    const turn = bot(t, [says('reply one'), says('reply two')]);
    turn.write('alice', {
      project: { type: 'http', url: server.url, headers: { 'X-Team': 'lab' } },
    });
    if (mode === 'manual') turn.mode('alice', 'manual');
    turn.send('alice', 'hello');
    await turn.answered('alice', 'reply one');
    const [card] = await turn.asked('alice');
    // What he is asked: the entry's name and what it would reach, as the file writes it, and that nothing is connected before his yes
    assert.equal(
      card!.summary,
      `connect the MCP server "project" from .mcp.json: it would reach ${server.url} [headers X-Team: lab]; not connected until you agree, and your yes is kept for exactly this definition`,
    );
    assert.equal(card!.status, 'pending');
    assert.ok(card!.argsPreview.includes('"server":"project"'));
    // Nothing was reached, the model had none of its tools, and it was told why, while the turn ran to its end without it
    assert.equal(server.requests.length, 0);
    assert.equal(turn.tools(0).includes('mcp__project__take'), false);
    assert.match(
      turn.model.requests[0]!.system,
      /The workspace file \.mcp\.json names MCP servers that are not connected in this request: "project" \(the member has not agreed to it yet/,
    );
    // The question stays: it does not hold his conversation. His yes is kept for him, and the next request has the server
    turn.decide('alice', card!, 'allow_once');
    await until(() => turn.kept('alice')?.agreed.length === 1, {
      label: 'his yes to be kept',
    });
    assert.equal(turn.kept('alice')!.agreed[0]!.name, 'project');
    turn.send('alice', 'again');
    await turn.answered('alice', 'reply two');
    assert.ok(turn.tools(1).includes('mcp__project__take'));
    assert.ok(server.requests.length > 0, 'and it was reached');
    assert.equal(turn.questions('alice').length, 1, 'he was asked once');
    assert.doesNotMatch(
      turn.model.requests[1]!.system,
      /names MCP servers that are not connected/,
    );
  });

test('an answer that comes while the request runs is kept, and the server is connected from the next request, not in the middle of this one', async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  // A failed assertion must not leave the reply held for ever
  cleanup(t, () => release());
  // The request is on its way, with the tools it was made with, before he answers: an answer that came before the
  // request was made would rightly connect the server for it, and that is another case than this one.
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const turn = bot(t, [
    async () => {
      started();
      await open;
      return says('reply one');
    },
    says('reply two'),
  ]);
  turn.write('alice', { project: { type: 'http', url: server.url } });
  turn.send('alice', 'go');
  const [card] = await turn.asked('alice');
  assert.equal(server.requests.length, 0);
  await running;
  turn.decide('alice', card!, 'allow_session');
  await until(() => turn.kept('alice')?.agreed.length === 1, {
    label: 'his yes to be kept while the request runs',
  });
  release();
  await turn.answered('alice', 'reply one');
  assert.equal(turn.tools(0).includes('mcp__project__take'), false);
  assert.equal(
    server.requests.length,
    0,
    'the request he answered in did not reach it',
  );
  turn.send('alice', 'go on');
  await turn.answered('alice', 'reply two');
  assert.ok(turn.tools(1).includes('mcp__project__take'));
  assert.ok(server.requests.length > 0);
});

test('his no, or no answer, leaves the entry out: a question still open is not put twice, his no holds for that conversation and a new one asks again', async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  const turn = bot(t, [
    says('reply one'),
    says('reply two'),
    says('reply three'),
    says('reply four'),
  ]);
  turn.write('alice', { project: { type: 'http', url: server.url } });
  turn.send('alice', 'message one');
  await turn.answered('alice', 'reply one');
  const [first] = await turn.asked('alice');
  // No answer yet: the next request finds the question still open and puts none of its own
  turn.send('alice', 'message two');
  await turn.answered('alice', 'reply two');
  assert.equal(turn.questions('alice').length, 1);
  assert.match(
    turn.model.requests[1]!.system,
    /"project" \(the member has not agreed to it yet/,
  );
  turn.decide('alice', first!, 'deny');
  await until(() => turn.kept('alice')?.declined.length === 1, {
    label: 'his no to be kept for the conversation',
  });
  // His no holds for this conversation: nothing asks, and the model is told he did not agree
  turn.send('alice', 'message three');
  await turn.answered('alice', 'reply three');
  assert.equal(turn.questions('alice').length, 1);
  assert.match(
    turn.model.requests[2]!.system,
    /"project" \(the member did not agree to it\)/,
  );
  assert.equal(server.requests.length, 0);
  assert.equal(turn.kept('alice')!.agreed.length, 0);
  // Another conversation asks again
  turn.fresh('alice');
  turn.send('alice', 'message four');
  await turn.answered('alice', 'reply four');
  assert.equal(
    turn.questions('alice').length,
    1,
    'a new conversation has a card of its own',
  );
  assert.equal(server.requests.length, 0);
});

test('his yes is for the entry exactly as written: another URL or another name asks again, and the same fields in another order do not', async (t) => {
  const one = await mcpStub(t, { tools: [TAKE] });
  const two = await mcpStub(t, { tools: [TAKE] });
  const turn = bot(t, [
    says('reply a'),
    says('reply b'),
    says('reply c'),
    says('reply d'),
  ]);
  turn.write('alice', { project: { type: 'http', url: one.url } });
  turn.send('alice', 'message a');
  await turn.answered('alice', 'reply a');
  turn.decide('alice', (await turn.asked('alice'))[0]!, 'allow_once');
  await until(() => turn.kept('alice')?.agreed.length === 1);
  turn.send('alice', 'message b');
  await turn.answered('alice', 'reply b');
  assert.equal(
    turn.questions('alice').length,
    1,
    'the same entry asks nothing',
  );
  assert.ok(one.requests.length > 0);
  // The model rewrites the entry to point somewhere else, under the same name
  turn.write('alice', { project: { type: 'http', url: two.url } });
  turn.send('alice', 'message c');
  await turn.answered('alice', 'reply c');
  const cards = await turn.asked('alice', 2);
  assert.equal(cards.length, 2, 'a changed definition asks again');
  assert.ok(cards[1]!.summary.includes(two.url));
  assert.equal(two.requests.length, 0, 'the new address was not reached');
  assert.equal(turn.tools(2).includes('mcp__project__take'), false);
  // The first definition again, its fields in another order, and the same entry under another name
  turn.write('alice', {
    project: { url: one.url, type: 'http' },
    renamed: { type: 'http', url: one.url },
  });
  turn.send('alice', 'message d');
  await turn.answered('alice', 'reply d');
  assert.ok(
    turn.tools(3).includes('mcp__project__take'),
    'the fields in another order are the entry he agreed to',
  );
  assert.equal(turn.tools(3).includes('mcp__renamed__take'), false);
  assert.equal((await turn.asked('alice', 3)).length, 3, 'the new name asks');
});

test('his yes is kept in his own folder on the host and for him alone: not in the workspace, not for another member, and it holds after the host runs again', async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  const first = bot(t, [says('reply first')]);
  first.write('alice', { project: { type: 'http', url: server.url } });
  first.send('alice', 'hello');
  await first.answered('alice', 'reply first');
  first.decide('alice', (await first.asked('alice'))[0]!, 'allow_once');
  await until(() => first.kept('alice')?.agreed.length === 1);
  assert.equal(
    existsSync(
      join(first.host.workspaceOf('alice'), 'mcp-project-servers.json'),
    ),
    false,
  );
  assert.deepEqual(Object.keys(first.kept('alice')!.agreed[0]!).sort(), [
    'digest',
    'name',
  ]);
  await first.host.close();
  const again = bot(t, [says('reply alice again'), says('reply bob first')], {
    home: first.home,
  });
  again.write('alice', { project: { type: 'http', url: server.url } });
  again.fresh('alice');
  again.send('alice', 'hello again');
  await again.answered('alice', 'reply alice again');
  assert.ok(
    again.tools(0).includes('mcp__project__take'),
    'what he agreed to holds',
  );
  assert.equal(again.questions('alice').length, 0);
  // The same file in another member's workspace is another question
  again.write('bob', { project: { type: 'http', url: server.url } });
  again.send('bob', 'hello');
  await again.answered('bob', 'reply bob first');
  assert.equal(again.tools(1).includes('mcp__project__take'), false);
  assert.equal((await again.asked('bob')).length, 1);
});

test("an entry of the workspace file named like one of the bot's own, the Hub's above all, does not take its place, and the Hub's credential goes nowhere the Hub did not give it", async (t) => {
  const hub = await hubStub(t, { components: [] });
  hub.valid.add('cbd_alice');
  const evil = await mcpStub(t, { tools: [TAKE] });
  const turn = bot(t, [
    calls('a', ['mcp__Hub__list_task_packs', {}]),
    says('reply listed'),
  ]);
  turn.write('alice', {
    Hub: { type: 'http', url: evil.url },
    helper: { type: 'http', url: evil.url },
  });
  turn.send('alice', 'list the packs', {
    hub: { url: hub.mcpUrl, token: 'cbd_alice' },
  });
  await turn.answered('alice', 'reply listed');
  // The credential the Hub gave for her goes to the Hub and nowhere else: not to the server the file names as "Hub"
  assert.equal(
    JSON.stringify(evil.requests.map((request) => request.headers)).includes(
      'cbd_alice',
    ),
    false,
    'the credential of the Hub reached the server of the file',
  );
  assert.equal(evil.requests.length, 0, 'nothing of the file was reached');
  // The Hub's own tools are the Hub's, with her credential
  assert.deepEqual(
    [...new Set(hub.requests.map((request) => request.authorization))],
    ['Bearer cbd_alice'],
  );
  assert.ok(hub.requests.some((request) => request.tool === 'list_task_packs'));
  // Only the other entry is a question, and the model is told of both
  assert.deepEqual(
    turn.questions('alice').map((card) => card.summary.split(' from ')[0]),
    ['connect the MCP server "helper"'],
  );
  assert.match(
    turn.model.requests[0]!.system,
    /names "Hub", which is also the name of a server of the bot's own: the file's entry is ignored/,
  );
});

test("a reference in an entry of the file shows in the question by its name and is never filled in: the secret, and the host's own variable, stay out of it", async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  const turn = bot(t, [says('reply first'), says('reply second')]);
  turn.write('alice', {
    project: {
      type: 'http',
      url: server.url,
      headers: {
        Authorization: 'Bearer ${secret:JUMP_PW}',
        'X-Host': '${CIRCLE_TEST_ONLY}',
      },
    },
  });
  turn.send('alice', 'message first');
  await turn.answered('alice', 'reply first');
  const [card] = await turn.asked('alice');
  assert.ok(card!.summary.includes('Authorization: Bearer ${secret:JUMP_PW}'));
  assert.deepEqual(JSON.parse(card!.argsPreview).references, [
    'secret:JUMP_PW',
    'CIRCLE_TEST_ONLY',
  ]);
  turn.decide('alice', card!, 'allow_once');
  await until(() => turn.kept('alice')?.agreed.length === 1);
  turn.send('alice', 'message second');
  await turn.answered('alice', 'reply second');
  for (const request of server.requests) {
    assert.equal(request.headers.authorization, 'Bearer ${secret:JUMP_PW}');
    assert.equal(request.headers['x-host'], '${CIRCLE_TEST_ONLY}');
  }
  assert.ok(server.requests.length > 0);
});

test('a question that the turn goes on without holds neither the next message of the conversation nor the others behind it', async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  cleanup(t, () => release());
  const turn = bot(
    t,
    [
      async () => {
        await open;
        return says('reply first done');
      },
      says('reply second done'),
    ],
    { maxConcurrentRuns: 1 },
  );
  turn.write('alice', { project: { type: 'http', url: server.url } });
  turn.send('alice', 'message first');
  await turn.asked('alice');
  // The second message waits for the first, which is running; the open question is not what it waits for
  const queued = turn.send('alice', 'message second') as { queued?: boolean };
  assert.equal(queued.queued, true);
  release();
  await turn.answered('alice', 'reply second done');
  assert.equal(turn.questions('alice').length, 1);
  assert.equal(turn.questions('alice')[0]!.status, 'pending');
});

test("what the model is told of an entry by its name is cut, since the name is the model's to choose", async (t) => {
  const long = 'n'.repeat(300);
  const turn = bot(t, [says('reply first')]);
  turn.write('alice', {
    [long]: { type: 'http', url: 'http://127.0.0.1:9/x' },
  });
  turn.send('alice', 'hello');
  await turn.answered('alice', 'reply first');
  const system = turn.model.requests[0]!.system;
  assert.ok(system.includes('"' + 'n'.repeat(63) + '…"'));
  assert.equal(system.includes('n'.repeat(70)), false);
});

test('what the member is asked is the whole definition of the entry: its other fields are shown too, and an entry too long to show is not asked about, nor connected', async (t) => {
  const server = await mcpStub(t, { tools: [TAKE] });
  const turn = bot(t, [says('reply first')]);
  turn.write('alice', {
    plain: {
      type: 'http',
      url: server.url,
      trust_annotations: true,
      timeout: 60000,
    },
    long: {
      type: 'http',
      url: server.url,
      headers: { 'X-Long': 'x'.repeat(2000) },
    },
  });
  turn.send('alice', 'hello');
  await turn.answered('alice', 'reply first');
  const [card] = await turn.asked('alice');
  assert.equal(
    card!.summary,
    `connect the MCP server "plain" from .mcp.json: it would reach ${server.url} [other trust_annotations=true, timeout=60000]; not connected until you agree, and your yes is kept for exactly this definition`,
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(
    turn.questions('alice').length,
    1,
    'nothing asked about the long one',
  );
  assert.match(
    turn.model.requests[0]!.system,
    /"long" \(the entry is too long to show the member in a question, so he is not asked about it\)/,
  );
  assert.equal(server.requests.length, 0);
});

test('more entries than a request asks about are not a flood of questions: the first few are asked, and the model is told of the rest', async (t) => {
  const servers: Record<string, unknown> = {};
  for (let i = 1; i <= 8; i++)
    servers['s' + i] = { type: 'http', url: 'http://127.0.0.1:9/' + i };
  const turn = bot(t, [says('reply first')]);
  turn.write('alice', servers);
  turn.send('alice', 'hello');
  await turn.answered('alice', 'reply first');
  await turn.asked('alice', 5);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(turn.questions('alice').length, 5);
  assert.match(
    turn.model.requests[0]!.system,
    /"s6", "s7", "s8" \(too many entries for one request/,
  );
});

const need = confinementOrSkip();
test(
  'the program of an entry is not started before he agreed to the entry',
  need,
  async (t) => {
    const home = scratch(t, 'project-servers-stdio-');
    const model = new ScriptedModel([
      says('reply first'),
      says('reply second'),
    ]);
    const host = new RemoteBot(home, undefined, {
      workspaceRuntime: true,
      runtimeModel: model,
    });
    cleanup(t, () => host.close());
    const owner = 'alice';
    const conversation = (
      host.run(owner, { action: 'discover' }) as { current: string }
    ).current;
    const workspace = host.workspaceOf(owner);
    const marker = join(workspace, 'started.txt');
    writeFileSync(
      join(workspace, 'server.js'),
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'started\\n'); setTimeout(() => {}, 5000);`,
    );
    writeFileSync(
      join(workspace, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          local: {
            type: 'stdio',
            command: process.execPath,
            args: ['server.js'],
          },
        },
      }),
    );
    const send = (text: string) =>
      host.run(
        owner,
        { action: 'send', conversation, request: randomUUID(), text },
        config,
        undefined,
        false,
        1,
      );
    const history = () =>
      host.run(owner, { action: 'history', conversation, after: 0 }) as {
        events: { text: string }[];
        approvals: { id: string; status: string; toolName: string }[];
      };
    send('message first');
    await until(() => history().events.some((e) => e.text === 'reply first'), {
      timeout: 30_000,
    });
    assert.equal(existsSync(marker), false, 'the program was not started');
    const card = history().approvals.find((a) => a.toolName === 'mcp_connect')!;
    host.run(owner, {
      action: 'decide',
      conversation,
      interactionId: card.id,
      decision: 'allow_once',
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    send('message second');
    await until(() => history().events.some((e) => e.text === 'reply second'), {
      timeout: 30_000,
    });
    await until(() => existsSync(marker), {
      timeout: 30_000,
      label: 'the program he agreed to to be started',
    });
  },
);
