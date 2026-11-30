import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.js';
import type { RuntimeCommand } from '../src/runtime-protocol.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../../../src/settings.js';
import { cleanup, scratch, until } from '../../../tests/helpers.js';

function sse(
  chunks: Array<{ delta: Record<string, unknown>; finish?: string | null }>,
): string {
  return (
    chunks
      .map(
        ({ delta, finish = null }) =>
          'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 3, completion_tokens: 2 } }
              : {}),
          }) +
          '\n\n',
      )
      .join('') + 'data: [DONE]\n\n'
  );
}

test('Desktop RuntimeController auto-resumes recoverable model pauses on configure and set-model without re-running completed tools', async (t: TestContext) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'project');
  mkdirSync(home);
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'artifact.txt'), 'desktop artifact\n');

  const hits: Array<{
    headers: IncomingHttpHeaders;
    body: Record<string, unknown>;
  }> = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (request.url?.endsWith('/models')) {
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
      return;
    }
    hits.push({ headers: request.headers, body });
    if (request.headers.authorization === 'Bearer stale-key') {
      const messages = (body.messages as Array<{ role: string }>) ?? [];
      if (!messages.some((m) => m.role === 'tool')) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(
          sse([
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_desktop_1',
                    type: 'function',
                    function: {
                      name: 'read_file',
                      arguments: JSON.stringify({ path: 'artifact.txt' }),
                    },
                  },
                ],
              },
              finish: 'tool_calls',
            },
          ]),
        );
        return;
      }
      response
        .writeHead(401, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (body.model === 'model-a') {
      response
        .writeHead(402, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'insufficient_quota' } }));
      return;
    }
    response
      .writeHead(200, { 'Content-Type': 'text/event-stream' })
      .end(sse([{ delta: { content: 'desktop recovered' }, finish: 'stop' }]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;

  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = 'model-a';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'stale-key' }, home);

  let toolCount = 0;
  const controller = new RuntimeController({
    home,
    userHome: home,
    workspace,
    emit(update) {
      if (update.event?.kind === 'tool_start') toolCount++;
    },
  });
  cleanup(t, () => controller.close());

  const call = (
    name: RuntimeCommand['name'],
    payload: Record<string, unknown>,
  ) =>
    controller.dispatch({
      id: randomUUID(),
      name,
      sessionId: controller.snapshot().activeSessionId,
      payload,
    });

  const sent = await call('prompt', { text: 'read artifact' });
  assert.equal(sent.ok, true, sent.error);
  await until(() => hits.length === 2, {
    label: 'initial tool call plus 401 failure',
  });
  await until(() => controller.snapshot().sessions[0]?.state === 'idle');
  assert.equal(toolCount, 1);

  // Step 1: configure updates key -> resumes paused turn -> hits model-a 402 quota.
  const configured = await call('configure', {
    protocol: 'openai',
    endpoint: base,
    apiKey: 'good-key',
    model: 'model-a',
  });
  assert.equal(configured.ok, true, configured.error);
  await until(
    () =>
      hits.length >= 3 && controller.snapshot().sessions[0]?.state === 'idle',
    {
      label: 'configure auto-resume hitting model-a quota',
    },
  );
  assert.equal(toolCount, 1);

  // Step 2: set-model switches to model-b -> auto-resumes again and completes.
  const switched = await call('set-model', { modelId: 'model-b' });
  assert.equal(switched.ok, true, switched.error);
  await until(
    () =>
      controller.snapshot().sessions[0]?.state === 'idle' &&
      controller
        .snapshot()
        .sessions[0]?.messages.some(
          (message) =>
            message.role === 'assistant' &&
            message.text === 'desktop recovered',
        ),
    { label: 'set-model auto-resume completion' },
  );
  assert.equal(toolCount, 1, 'tool must only run once across multiple pauses');
});
