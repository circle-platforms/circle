import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { GatewayModel } from '../src/model.js';
import { commandExecutionModelContent } from '../src/command_process.js';
import { until, isolatedRuntimeOptions } from './helpers.js';
import { AgentRuntime } from '../src/runtime.js';
import {
  defaultSettings,
  saveSettings,
  saveCredentials,
  trustFolder,
} from '../src/settings.js';
async function server(
  t: { after(fn: () => void | Promise<void>): void },
  handler: (
    request: IncomingMessage,
    response: ServerResponse,
    body: Record<string, unknown>,
  ) => void,
): Promise<string> {
  const instance = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    handler(request, response, text ? JSON.parse(text) : {});
  });
  await new Promise<void>((resolve) =>
    instance.listen(0, '127.0.0.1', resolve),
  );
  t.after(() => {
    instance.closeAllConnections();
    return new Promise<void>((resolve) => instance.close(() => resolve()));
  });
  const address = instance.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}
function scratch(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), 'circle-gateway-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function sse(response: ServerResponse, data: unknown): void {
  response.write('data: ' + JSON.stringify(data) + '\n\n');
}
test('OpenAI streaming joins split tool arguments and records usage from the final empty chunk', async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (request, response, body) => {
    assert.equal(request.url, '/v1/chat/completions');
    requestBody = body;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(response, {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call',
                function: { name: 'read_file', arguments: '{"file_' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    sse(response, {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, function: { arguments: 'path":"file.txt"}' } },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    });
    sse(response, {
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 2 },
      },
    });
    response.end('data: [DONE]\n\n');
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  const result = await model.complete({
    system: 'system',
    messages: [{ id: 'one', role: 'user', content: 'read' }],
    tools: [],
    signal: new AbortController().signal,
    token: () => {},
  });
  assert.deepEqual(result.message.tool_calls, [
    { id: 'call', name: 'read_file', args: { file_path: 'file.txt' } },
  ]);
  assert.deepEqual(result.usage, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 2,
  });
  assert.equal(result.message.cache_reported, undefined);
  assert.equal(requestBody.model, 'gateway');
});
test('a gateway that requires typed enums accepts the knowledge tools on the first request', async (t) => {
  const fields = [
    ['knowledge_search', 'status'],
    ['memory_write', 'state'],
  ] as const;
  const base = await server(t, (_request, response, body) => {
    const tools = body.tools as {
      function: {
        name: string;
        parameters: { properties: Record<string, { type?: string }> };
      };
    }[];
    const invalid = fields.filter(([name, property]) => {
      const tool = tools?.find((entry) => entry.function.name === name);
      return tool?.function.parameters.properties[property]?.type !== 'string';
    });
    if (invalid.length) {
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          error: {
            message: invalid
              .map(
                ([name, property]) =>
                  `${name}.properties.${property}: expected type string`,
              )
              .join(', '),
          },
        }),
      );
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(response, {
      choices: [
        { index: 0, delta: { content: 'accepted' }, finish_reason: 'stop' },
      ],
    });
    response.end('data: [DONE]\n\n');
  });
  const root = scratch(t);
  const home = join(root, 'home');
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      userHome: root,
      localContext: true,
      headless: true,
      model: new GatewayModel(settings, home),
      settings,
    }),
  );
  try {
    assert.equal((await runtime.harness.run('hello')).answer, 'accepted');
  } finally {
    await runtime.close();
  }
});
test('Anthropic streaming preserves thinking signatures and tool payloads for the next request', async (t) => {
  const base = await server(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type: string, body: unknown) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify(body)}\n\n`);
    event('message_start', {
      type: 'message_start',
      message: {
        id: 'msg',
        type: 'message',
        role: 'assistant',
        model: 'gateway',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 8, output_tokens: 0 },
      },
    });
    event('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'reason' },
    });
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'preserved-signature' },
    });
    event('content_block_stop', { type: 'content_block_stop', index: 0 });
    event('content_block_start', {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'text', text: '' },
    });
    event('content_block_delta', {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'text_delta', text: 'answer' },
    });
    event('content_block_stop', { type: 'content_block_stop', index: 1 });
    event('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 4 },
    });
    event('message_stop', { type: 'message_stop' });
    response.end();
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base,
    model: 'gateway',
    protocol: 'anthropic',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  const tokens: string[] = [];
  const result = await model.complete({
    system: 'system',
    messages: [{ id: 'one', role: 'user', content: 'question' }],
    tools: [],
    signal: new AbortController().signal,
    token: (text) => tokens.push(text),
  });
  assert.equal(result.message.content, 'answer');
  assert.equal(result.message.thinking, 'reason');
  assert.equal(result.message.cache_reported, false);
  assert.equal(
    (result.message.provider_content?.[0] as { signature: string }).signature,
    'preserved-signature',
  );
  assert.deepEqual(tokens, ['reason', 'answer']);
});
/** An Anthropic Messages stream that answers "ok". */
function anthropicOk(response: import('node:http').ServerResponse): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (name: string, data: unknown) =>
    response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  event('message_start', {
    type: 'message_start',
    message: {
      id: 'msg',
      type: 'message',
      role: 'assistant',
      model: 'gateway',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    },
  });
  event('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  event('content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'ok' },
  });
  event('content_block_stop', { type: 'content_block_stop', index: 0 });
  event('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  event('message_stop', { type: 'message_stop' });
  response.end();
}
test("Anthropic Messages puts Circle's reminders into the tool result they follow, and one that follows your message after it", async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (_request, response, body) => {
    requestBody = body;
    anthropicOk(response);
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base,
    model: 'gateway',
    protocol: 'anthropic',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  const loop =
    '<system-reminder data-source="loop-guard">note</system-reminder>';
  const plan =
    '<system-reminder data-source="circle-plan">todo</system-reminder>';
  const hook =
    '<system-reminder data-source="circle-hooks">context</system-reminder>';
  await model.complete({
    system: 'system',
    messages: [
      { id: 'u1', role: 'user', content: 'fix bug' },
      { id: 'hc', role: 'user', content: hook, internal: 'hook_context' },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', name: 'read_file', args: { file_path: 'a.ts' } },
          { id: 'c2', name: 'read_file', args: { file_path: 'b.ts' } },
        ],
      },
      { id: 't1', role: 'tool', tool_call_id: 'c1', content: 'const x = 1;' },
      {
        id: 't2',
        role: 'tool',
        tool_call_id: 'c2',
        content: 'const y = 2;',
        status: 'error',
      },
      { id: 'lg', role: 'user', content: loop, internal: 'loop-guard' },
      { id: 'pr', role: 'user', content: plan, internal: 'plan-reminder' },
    ],
    tools: [],
    signal: new AbortController().signal,
    token: () => {},
  });
  const sent = requestBody.messages as {
    role: string;
    content: { type: string; text?: string; content?: unknown }[];
  }[];
  assert.deepEqual(
    sent.map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  // What follows your message stays in your turn, after your words
  assert.deepEqual(
    sent[0]!.content.map((block) => block.text),
    ['fix bug', hook],
  );
  // What follows the results is part of the last result, and nothing stands beside them
  assert.deepEqual(
    sent[2]!.content.map((block) => block.type),
    ['tool_result', 'tool_result'],
  );
  assert.equal(sent[2]!.content[0]!.content, 'const x = 1;');
  assert.equal(
    sent[2]!.content[1]!.content,
    ['const y = 2;', loop, plan].join('\n\n'),
  );
  // A result that failed is still one that failed
  assert.equal((sent[2]!.content[1] as { is_error?: boolean }).is_error, true);
});
test('Anthropic Messages puts the notice of a background job into the tool result it follows, and keeps one that follows anything else a message of its own', async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (_request, response, body) => {
    requestBody = body;
    anthropicOk(response);
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base,
    model: 'gateway',
    protocol: 'anthropic',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  const notice =
    '<system-reminder data-source="circle-jobs">\nj1 · shell · done, exit 0\n\nThis is a background-job notice.\n</system-reminder>';
  const loop =
    '<system-reminder data-source="loop-guard">note</system-reminder>';
  const ask = (messages: import('../src/types.js').Message[]) =>
    model.complete({
      system: 'system',
      messages,
      tools: [],
      signal: new AbortController().signal,
      token: () => {},
    });
  const sent = () =>
    requestBody.messages as {
      role: string;
      content: { type: string; text?: string; content?: unknown }[];
    }[];
  const worked: import('../src/types.js').Message[] = [
    { id: 'u1', role: 'user', content: 'fix bug' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { file_path: 'a.ts' } },
        { id: 'c2', name: 'read_file', args: { file_path: 'b.ts' } },
      ],
    },
    { id: 't1', role: 'tool', tool_call_id: 'c1', content: 'const x = 1;' },
    { id: 't2', role: 'tool', tool_call_id: 'c2', content: 'const y = 2;' },
  ];
  // The job's own receipt travels with its notice, and names the job
  const jn: import('../src/types.js').Message = {
    id: 'jn',
    role: 'user',
    content: notice,
    internal: 'job_notice',
    commandExecutions: [
      {
        executionId: 'exec-1',
        epoch: 'epoch-1',
        ownerSessionId: 's1',
        executionSessionId: 's1',
        status: 'done',
        started: 1,
        jobId: 'j1',
        exitCode: 0,
        completion: {
          kind: 'pty-group',
          descendantCoverage: { state: 'unknown', observedAt: 2 },
        },
      },
    ],
  };
  const told = commandExecutionModelContent(jn);
  assert.match(told, /"jobId":"j1"/);
  await ask([
    ...worked,
    jn,
    { id: 'lg', role: 'user', content: loop, internal: 'loop-guard' },
  ]);
  assert.deepEqual(
    sent().map((message) => message.role),
    ['user', 'assistant', 'user'],
  );
  // The turn that carries the results carries nothing beside them, and the notice is in the last
  assert.deepEqual(
    sent()[2]!.content.map((block) => [block.type, block.content]),
    [
      ['tool_result', 'const x = 1;'],
      ['tool_result', ['const y = 2;', told, loop].join('\n\n')],
    ],
  );
  // After the turn that used the tools has ended, a notice wakes the conversation as after any other
  await ask([...worked, { id: 'a2', role: 'assistant', content: 'fixed' }, jn]);
  assert.deepEqual(
    sent().map((message) => message.role),
    ['user', 'assistant', 'user', 'assistant', 'user'],
  );
  assert.deepEqual(
    sent()[2]!.content.map((block) => block.content),
    ['const x = 1;', 'const y = 2;'],
  );
  assert.deepEqual(
    sent()[4]!.content.map((block) => [block.type, block.text]),
    [['text', told]],
  );
});
test('CLI runs two real HTTP requests with a file side effect and resumes persisted history in a new process', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  let requests = 0;
  const bodies: Record<string, unknown>[] = [];
  const base = await server(t, (_request, response, body) => {
    bodies.push(body);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const first = requests++ === 0;
    sse(response, {
      choices: [
        {
          index: 0,
          delta: first
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({
                        file_path: 'actual.txt',
                        content: 'actual side effect',
                      }),
                    },
                  },
                ],
              }
            : { content: 'done' },
          finish_reason: first ? 'tool_calls' : 'stop',
        },
      ],
    });
    response.end('data: [DONE]\n\n');
  });
  let settings = defaultSettings();
  settings.initialized = true;
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  settings = trustFolder(settings, workspace);
  saveSettings(settings, home);
  saveCredentials({ api_key: 'test-key' }, home);
  const run = (
    args: string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((resolveRun, reject) => {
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
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => {
        stdout += data;
      });
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.once('error', reject);
      child.once('close', (code) => resolveRun({ code, stdout, stderr }));
      child.stdin.end();
    });
  const first = await run(['-p', 'write', workspace, '--yolo']);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.stdout, 'done\n');
  assert.ok(existsSync(join(workspace, 'actual.txt')));
  assert.equal(
    readFileSync(join(workspace, 'actual.txt'), 'utf8'),
    'actual side effect',
  );
  const next = await run(['-p', 'next', workspace, '-c']);
  assert.equal(next.code, 0, next.stderr);
  assert.equal(next.stdout, 'done\n');
  const messages = bodies[2]!.messages as { role: string; content: string }[];
  assert.ok(
    messages.some(
      (message) => message.role === 'tool' && message.content.includes('Wrote'),
    ),
  );
  assert.equal(messages.at(-1)!.content, 'next');
});
test('OpenAI Chat Completions folds internal reminders instead of emitting synthetic user turns', async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (_request, response, body) => {
    requestBody = body;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(response, {
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
    });
    response.end('data: [DONE]\n\n');
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  await model.complete({
    system: 'system',
    messages: [
      {
        id: 'h0',
        role: 'user',
        content: '<session-hook>rules</session-hook>',
        internal: 'hook_context',
      },
      { id: 'u1', role: 'user', content: 'fix bug' },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', name: 'read_file', args: { file_path: 'a.ts' } },
        ],
      },
      {
        id: 't1',
        role: 'tool',
        tool_call_id: 'c1',
        content: 'const x = 1;',
      },
      {
        id: 'lg',
        role: 'user',
        content:
          '<system-reminder data-source="loop-guard">note</system-reminder>',
        internal: 'loop-guard',
      },
      {
        id: 'pr',
        role: 'user',
        content:
          '<system-reminder data-source="circle-plan">todo</system-reminder>',
        internal: 'plan-reminder',
      },
      {
        id: 'hn',
        role: 'user',
        content: '<hook-notice>allowed</hook-notice>',
        internal: 'hook_notice',
      },
      {
        id: 'mr',
        role: 'user',
        content: '<system-reminder>\nstop repeating\n</system-reminder>',
        internal: 'model-retry',
      },
    ],
    tools: [],
    signal: new AbortController().signal,
    token: () => {},
  });
  const sent = requestBody.messages as { role: string; content: string }[];
  const userMessages = sent.filter((message) => message.role === 'user');
  assert.equal(userMessages.length, 1);
  assert.match(userMessages[0]!.content, /<session-hook>rules<\/session-hook>/);
  assert.match(userMessages[0]!.content, /fix bug/);
  const toolMessage = sent.find((message) => message.role === 'tool');
  assert.ok(toolMessage);
  assert.match(toolMessage.content, /const x = 1;/);
  assert.match(toolMessage.content, /data-source="loop-guard"/);
  assert.match(toolMessage.content, /data-source="circle-plan"/);
  assert.match(toolMessage.content, /<hook-notice>allowed<\/hook-notice>/);
  assert.match(toolMessage.content, /stop repeating/);
});
test('OpenAI Chat Completions puts the notice of a background job into the tool result it follows, and keeps one that follows anything else a message of its own', async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (_request, response, body) => {
    requestBody = body;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(response, {
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
    });
    response.end('data: [DONE]\n\n');
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const model = new GatewayModel(settings, home);
  const notice =
    '<system-reminder data-source="circle-jobs">\nj1 · shell · done, exit 0\n\nThis is a background-job notice.\n</system-reminder>';
  const loop =
    '<system-reminder data-source="loop-guard">note</system-reminder>';
  const ask = (messages: import('../src/types.js').Message[]) =>
    model.complete({
      system: 'system',
      messages,
      tools: [],
      signal: new AbortController().signal,
      token: () => {},
    });
  const sent = () =>
    requestBody.messages as { role: string; content: unknown }[];
  const called: import('../src/types.js').Message[] = [
    { id: 'u1', role: 'user', content: 'fix bug' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'c1', name: 'read_file', args: { file_path: 'a.ts' } },
        { id: 'c2', name: 'read_file', args: { file_path: 'b.ts' } },
      ],
    },
    { id: 't1', role: 'tool', tool_call_id: 'c1', content: 'const x = 1;' },
  ];
  const second: import('../src/types.js').Message = {
    id: 't2',
    role: 'tool',
    tool_call_id: 'c2',
    content: 'const y = 2;',
  };
  // The job's own receipt travels with its notice, and names the job
  const jn: import('../src/types.js').Message = {
    id: 'jn',
    role: 'user',
    content: notice,
    internal: 'job_notice',
    commandExecutions: [
      {
        executionId: 'exec-1',
        epoch: 'epoch-1',
        ownerSessionId: 's1',
        executionSessionId: 's1',
        status: 'done',
        started: 1,
        jobId: 'j1',
        exitCode: 0,
        completion: {
          kind: 'pty-group',
          descendantCoverage: { state: 'unknown', observedAt: 2 },
        },
      },
    ],
  };
  await ask([
    ...called,
    second,
    jn,
    { id: 'lg', role: 'user', content: loop, internal: 'loop-guard' },
  ]);
  assert.deepEqual(
    sent().map((message) => message.role),
    ['system', 'user', 'assistant', 'tool', 'tool'],
  );
  assert.equal(sent()[1]!.content, 'fix bug');
  // In the last result of the batch, and in no other
  assert.equal(sent()[3]!.content, 'const x = 1;');
  const withReceipt = commandExecutionModelContent(jn);
  assert.match(
    withReceipt,
    /<\/system-reminder>\n\n<circle-command-execution-scope>\n.*"jobId":"j1"/,
  );
  assert.equal(
    sent()[4]!.content,
    ['const y = 2;', withReceipt, loop].join('\n\n'),
  );
  // A result with a picture: the notice is in the result, before the message that carries the picture
  await ask([
    ...called,
    {
      ...second,
      content: 'a picture',
      attachments: [
        {
          kind: 'image',
          mime_type: 'image/png',
          filename: 'a.png',
          data: 'iVBORw0KGgo=',
          sha256: createHash('sha256')
            .update(Buffer.from('iVBORw0KGgo=', 'base64'))
            .digest('hex'),
        },
      ],
    },
    { ...jn, commandExecutions: undefined },
  ]);
  assert.deepEqual(
    sent().map((message) => message.role),
    ['system', 'user', 'assistant', 'tool', 'tool', 'user'],
  );
  assert.equal(sent()[4]!.content, ['a picture', notice].join('\n\n'));
  assert.deepEqual(
    (sent()[5]!.content as { type: string }[]).map((part) => part.type),
    ['text', 'image_url'],
  );
  // After the turn that used the tools has ended, a notice wakes the conversation as after any other
  await ask([
    ...called,
    second,
    { id: 'a2', role: 'assistant', content: 'fixed' },
    { ...jn, commandExecutions: undefined },
  ]);
  assert.deepEqual(
    sent().map((message) => [message.role, message.content]),
    [
      ['system', 'system'],
      ['user', 'fix bug'],
      ['assistant', ''],
      ['tool', 'const x = 1;'],
      ['tool', 'const y = 2;'],
      ['assistant', 'fixed'],
      ['user', notice],
    ],
  );
});
test('a failed tool result starts with a line that says so on Chat Completions, which has no field for it, and not on Anthropic Messages, which has one', async (t) => {
  let requestBody: Record<string, unknown> = {};
  const base = await server(t, (request, response, body) => {
    requestBody = body;
    if (request.url !== '/v1/chat/completions') return anthropicOk(response);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    sse(response, {
      choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
    });
    response.end('data: [DONE]\n\n');
  });
  const home = scratch(t);
  saveCredentials({ api_key: 'test-key' }, home);
  const ask = async (
    connection: { base_url: string; protocol?: 'anthropic' },
    messages: import('../src/types.js').Message[],
  ) => {
    const settings = defaultSettings();
    settings.auth = { ...settings.auth, model: 'gateway', ...connection };
    await new GatewayModel(settings, home).complete({
      system: 'system',
      messages,
      tools: [],
      signal: new AbortController().signal,
      token: () => {},
    });
    return requestBody.messages as { role: string; content: unknown }[];
  };
  // What each failed call left in the history, and the line a request puts before it
  const failed: [stored: string, line: string][] = [
    ['two tests failed\nExit code: 1', 'Failed (exit code 1)\n'],
    ['not run: needs --yolo or approval', 'Failed\n'],
    // Its own exit code is the last: not one it printed, and a hook's words can follow it
    ['Exit code: 3\nCommand ended: timeout\nExit code: none', 'Failed\n'],
    [
      'crashed\nExit code: -1073741819\n\nHook output (lint):\nlook again',
      'Failed (exit code -1073741819)\n',
    ],
    // A text that begins with such a line is sent as it is
    ['Failed (exit code 2)\nno such file\nExit code: 2', ''],
    ['Failed\r\nno such file', ''],
    ['Failed', ''],
    // Other words are no such line
    ['Failed to connect', 'Failed\n'],
  ];
  const passed = 'Failed: 0, passed: 12\nExit code: 0';
  const messages: import('../src/types.js').Message[] = [
    { id: 'u1', role: 'user', content: 'check it' },
    {
      id: 'a1',
      role: 'assistant',
      content: '',
      tool_calls: [...failed, passed].map((_, index) => ({
        id: `c${index}`,
        name: 'execute',
        args: { command: 'npm test' },
      })),
    },
    ...[...failed.map(([stored]) => stored), passed].map(
      (content, index): import('../src/types.js').Message => ({
        id: `t${index}`,
        role: 'tool',
        tool_call_id: `c${index}`,
        content,
        status: index < failed.length ? 'error' : 'success',
      }),
    ),
  ];
  const kept = structuredClone(messages);
  const chat = { base_url: base + '/v1' };
  const sent = await ask(chat, messages);
  assert.deepEqual(
    sent
      .filter((message) => message.role === 'tool')
      .map((message) => message.content),
    [...failed.map(([stored, line]) => line + stored), passed],
  );
  // Each later request begins as this one did, which is what an endpoint's cache goes by
  const later = await ask(chat, [
    ...messages,
    { id: 'a2', role: 'assistant', content: 'fixed' },
    { id: 'u2', role: 'user', content: 'check it again' },
  ]);
  assert.deepEqual(later.slice(0, sent.length), sent);
  // Nothing a call returned is not the same as nothing went wrong
  const silent = await ask(chat, [
    ...messages.slice(0, 2),
    { ...messages[2]!, content: '' },
  ]);
  assert.equal(silent.at(-1)!.content, 'Failed\n(no output)');
  const marked = await ask({ base_url: base, protocol: 'anthropic' }, messages);
  assert.deepEqual(
    (marked[2]!.content as { content: string; is_error: boolean }[]).map(
      (result) => [result.content, result.is_error],
    ),
    [...failed.map(([stored]) => [stored, true]), [passed, false]],
  );
  assert.deepEqual(messages, kept);
});
test('the line that says a command failed is in the next request and not in the stored result', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const script = join(root, 'check.cjs');
  writeFileSync(script, "console.log('two tests failed'); process.exit(3);");
  const bodies: { messages: { role: string; content: unknown }[] }[] = [];
  const base = await server(t, (_request, response, body) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A request without tools is a side request (a title), no step of the turn
    const step = (body.tools as unknown[] | undefined)?.length;
    if (step) bodies.push(body as (typeof bodies)[number]);
    sse(response, {
      choices: [
        step && bodies.length === 1
          ? {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'c1',
                    type: 'function',
                    function: {
                      name: 'execute',
                      arguments: JSON.stringify({
                        command: `"${process.execPath}" "${script}"`,
                        description: 'run the tests',
                      }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            }
          : { index: 0, delta: { content: 'seen' }, finish_reason: 'stop' },
      ],
    });
    response.end('data: [DONE]\n\n');
  });
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      userHome: root,
      headless: true,
      model: new GatewayModel(settings, home),
      settings,
    }),
  );
  try {
    runtime.policy.setYolo(runtime.session.id, true);
    await runtime.harness.run('run the tests');
    await runtime.harness.run('and what now');
    const stored = runtime.store
      .messages(runtime.session.id)
      .find((message) => message.role === 'tool')!;
    assert.equal(stored.status, 'error');
    assert.match(stored.content, /^two tests failed\s+Exit code: 3$/);
    assert.equal(bodies.length, 3);
    const [, second, third] = bodies;
    assert.equal(
      second!.messages.at(-1)!.content,
      `Failed (exit code 3)\n${stored.content}`,
    );
    assert.deepEqual(
      third!.messages.slice(0, second!.messages.length),
      second!.messages,
    );
  } finally {
    await runtime.close();
  }
});
test('a background command that ends during a turn reaches the endpoint in the result of the step it followed', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const gate = join(root, 'gate');
  writeFileSync(join(root, 'a.txt'), 'file text\n');
  writeFileSync(
    join(root, 'job.cjs'),
    "const fs = require('fs'); const tick = () => fs.existsSync(process.argv[2]) ? (console.log('job-output'), process.exit(0)) : setTimeout(tick, 20); tick();",
  );
  const bodies: { messages: { role: string; content: unknown }[] }[] = [];
  let runtime: AgentRuntime | undefined;
  const call = (id: string, name: string, args: unknown) => ({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
  const says = (content: string) => ({
    choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
  });
  const base = await server(t, async (_request, response, body) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A request without tools is a side request (a title), no step of the turn
    if (!(body.tools as unknown[] | undefined)?.length) {
      sse(response, says('title'));
    } else {
      bodies.push(body as (typeof bodies)[number]);
      if (bodies.length === 1)
        sse(
          response,
          call('c1', 'execute', {
            command: `"${process.execPath}" "${join(root, 'job.cjs')}" "${gate}"`,
            description: 'print a line',
            background: true,
          }),
        );
      else if (bodies.length === 2) {
        // The job ends while the model is asked for its second step, and not before
        writeFileSync(gate, '');
        await until(() => runtime!.jobs.hasNotices(runtime!.session.id), {
          timeout: 20_000,
          label: 'the notice of the background command',
        });
        sse(response, call('c2', 'read_file', { file_path: 'a.txt' }));
      } else sse(response, says('done'));
    }
    response.end('data: [DONE]\n\n');
  });
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      userHome: root,
      localContext: true,
      headless: true,
      model: new GatewayModel(settings, home),
      settings,
    }),
  );
  try {
    runtime.policy.setYolo(runtime.session.id, true);
    assert.equal((await runtime.harness.run('start it')).answer, 'done');
    // Stored as it always was: a note of its own after the result
    const stored = runtime.store.messages(runtime.session.id);
    const at = stored.findIndex((message) => message.internal === 'job_notice');
    assert.equal(stored[at]!.role, 'user');
    assert.equal(stored[at - 1]!.tool_call_id, 'c2');
    // Sent in the result of the step it followed, and in no turn of the user
    assert.equal(bodies.length, 3);
    const last = bodies[2]!.messages;
    assert.equal(last.at(-1)!.role, 'tool');
    assert.match(
      String(last.at(-1)!.content),
      /^[^]*file text[^]*\n\n<system-reminder data-source="circle-jobs">\n[^]*job-output[^]*\n<\/system-reminder>/,
    );
    assert.deepEqual(
      last
        .filter((message) =>
          JSON.stringify(message.content).includes('circle-jobs'),
        )
        .map((message) => message.role),
      ['tool'],
    );
  } finally {
    await runtime.close();
  }
});
test('a reply the endpoint streams in a loop is stopped, and the next request of the turn reads it without its repeats and ends with the note', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const bodies: { messages: { role: string; content: unknown }[] }[] = [];
  const opening = '日志确认：导出按天分片，不会自动建目录。\n\n';
  const round =
    '`export settings split daily enable` 默认启用，需要先建目录。\n\n`export index rebuild all` 重建全部导出索引。\n\n';
  const delta = (content: string, finish: string | null = null) => ({
    choices: [{ index: 0, delta: { content }, finish_reason: finish }],
  });
  const base = await server(t, async (_request, response, body) => {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // A request without tools is a side request (a title), no step of the turn
    if (!(body.tools as unknown[] | undefined)?.length)
      sse(response, delta('title', 'stop'));
    else {
      bodies.push(body as (typeof bodies)[number]);
      if (bodies.length === 1) {
        sse(response, delta(opening));
        // The endpoint would go on for as long as it is read, and sends no finish
        for (let sent = 0; sent < 80 && !response.destroyed; sent++)
          sse(response, delta(round));
      } else sse(response, delta('证书已导入', 'stop'));
    }
    response.end('data: [DONE]\n\n');
  });
  const settings = defaultSettings();
  settings.auth = {
    ...settings.auth,
    base_url: base + '/v1',
    model: 'gateway',
  };
  saveCredentials({ api_key: 'test-key' }, home);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home,
      userHome: root,
      localContext: true,
      headless: true,
      model: new GatewayModel(settings, home),
      settings,
    }),
  );
  const times = (text: unknown) =>
    String(text).split('export index rebuild all').length - 1;
  try {
    assert.equal((await runtime.harness.run('log in')).answer, '证书已导入');
    assert.equal(bodies.length, 2);
    // History keeps what the endpoint wrote until it was stopped
    const stored = runtime.store
      .messages(runtime.session.id)
      .find((message) => message.role === 'assistant')!;
    assert.equal(stored.completion?.client_stop, 'repetition');
    assert.ok(times(stored.content) >= 4, String(times(stored.content)));
    // The request after it reads what came before the loop and one round of it
    const next = bodies[1]!.messages;
    const sent = next.find((message) => message.role === 'assistant')!;
    assert.ok(String(sent.content).startsWith(opening));
    assert.equal(times(sent.content), 1);
    // and ends with the note, a message of the user's turn
    assert.equal(next.at(-1)!.role, 'user');
    assert.match(
      String(next.at(-1)!.content),
      /^<system-reminder data-source="repetition-guard">\nYour previous response was stopped because it began repeating the same text\. The repeated part was not kept and is not part of this conversation\./,
    );
  } finally {
    await runtime.close();
  }
});
