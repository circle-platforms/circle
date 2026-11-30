// What the tests of a turn that stops and is picked up again need on top of a session (step 12): a model service on
// loopback that speaks the chat completions protocol and answers the requests of a conversation as a plan says (a tool call,
// a refusal for the quota or the key, an answer that only one key may get), the settings of a Circle that signed in to it,
// the person signing in again with /login, a model whose answer never comes, and a job on a device that is cut short.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GatewayModel } from '../../../src/model.js';
import { saveSecret } from '../../../src/secrets.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  type CircleSettings,
} from '../../../src/settings.js';
import type { ModelRequest, ModelResponse } from '../../../src/types.js';
import { cleanupServer, scratch, until } from '../../helpers.js';
import { openStory, type OpenStory } from './reopen-session.js';
import { PASSWORD, startDevice } from './terminal-device.js';
import {
  saveDeviceProfiles,
  sshProfile,
  step,
  toolResults,
} from './terminal-steps.js';

type TestContext = Parameters<typeof scratch>[0];

const MODEL = 'test-model';

/** What the service does with the next request of the conversation; the last step answers every request after it. */
export type ServiceStep =
  | { tool: string; args: Record<string, unknown> }
  | { status: number; message: string }
  | {
      text: string;
      /** Only this key gets the answer; a request with any other key is told that its key is not valid. */
      key?: string;
    };

/** A request of the conversation as the service got it. */
export interface Asked {
  authorization: string | undefined;
  body: Record<string, unknown>;
}

/**
 * The service of a model, in the shape the chat completions protocol has: the list of its models, and the answer to a request
 * as a stream. What the conversation asked is counted; the side request that names the session offers no tools, is answered
 * at once, and is not one of the plan's.
 */
export async function modelService(t: TestContext, steps: ServiceStep[]) {
  const asked: Asked[] = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const url = request.url ?? '';
    const json = (status: number, value: unknown): void => {
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(value));
    };
    const stream = (delta: Record<string, unknown>, finish: string): void => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
            usage: { prompt_tokens: 4, completion_tokens: 3 },
          }) +
          '\n\n',
      );
      response.end('data: [DONE]\n\n');
    };
    if (request.method === 'GET' && url.endsWith('/models'))
      return json(200, { data: [{ id: MODEL }] });
    if (request.method !== 'POST' || !url.endsWith('/chat/completions'))
      return json(404, { error: { message: 'not here' } });
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (!Array.isArray(body.tools) || body.tools.length === 0)
      return stream({ content: 'a title' }, 'stop');
    asked.push({ authorization: request.headers.authorization, body });
    const plan = steps[Math.min(asked.length - 1, steps.length - 1)]!;
    if ('status' in plan)
      return json(plan.status, {
        error: {
          message: plan.message,
          type: plan.status === 402 ? 'insufficient_quota' : 'invalid_api_key',
        },
      });
    if ('tool' in plan)
      return stream(
        {
          tool_calls: [
            {
              index: 0,
              id: 'call-' + asked.length,
              type: 'function',
              function: {
                name: plan.tool,
                arguments: JSON.stringify(plan.args),
              },
            },
          ],
        },
        'tool_calls',
      );
    if (
      plan.key !== undefined &&
      request.headers.authorization !== 'Bearer ' + plan.key
    )
      return json(401, { error: { message: 'Incorrect API key provided' } });
    return stream({ content: plan.text }, 'stop');
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: 'http://127.0.0.1:' + port + '/v1',
    /** The requests the conversation made, in order. */
    asked: (): Asked[] => asked,
  };
}

/** A Circle that signed in to the service with this key: its settings and key in its data folder, and a model that talks to it. */
export function signedInTo(
  t: TestContext,
  base: string,
  key: string,
  home = scratch(t),
) {
  const settings: CircleSettings = defaultSettings();
  settings.initialized = true;
  settings.auth.protocol = 'openai';
  settings.auth.base_url = base;
  settings.auth.model = MODEL;
  saveSettings(settings, home);
  saveCredentials({ api_key: key }, home);
  return {
    home,
    settings,
    model: new GatewayModel(settings, home, undefined, {
      wait: async () => {},
    }),
  };
}

/**
 * The person signs in again with /login, as he does when a key no longer works: the service's address, the new key, and the model
 * the service lists. He types nothing to the model.
 */
export async function signInAgain(
  story: OpenStory,
  base: string,
  key: string,
): Promise<void> {
  await story.app.submit('/login');
  // The custom endpoint is the first choice
  await story.key('enter');
  await story.key('ctrl+u');
  story.ui.handle({ type: 'paste', text: base });
  await story.key('enter');
  story.ui.handle({ type: 'paste', text: key });
  await story.key('enter');
  await until(() => Boolean(story.app.state.picker?.items.length), {
    label: 'the models of the service to be listed',
  });
  await story.key('enter');
}

/** A model whose answer does not come until the conversation is stopped: the computer sleeps, or Circle is closed. */
export const neverAnswers = (request: ModelRequest): Promise<ModelResponse> =>
  new Promise((_resolve, reject) => {
    request.signal.addEventListener('abort', () =>
      reject(request.signal.reason ?? new Error('stopped')),
    );
  });

/** What he typed to the model in this conversation, in order: not what Circle or a slash command added. */
export const typedByHim = (story: OpenStory): string[] =>
  story.app.state.messages
    .filter((message) => message.role === 'user' && !message.internal)
    .map((message) => String(message.content));

/** The messages of a request to a model, as the model service got them or the scripted model kept them, of one role, in order. */
const ofRole = (request: { messages?: unknown }, role: string): string[] =>
  (Array.isArray(request.messages) ? request.messages : [])
    .filter((message: { role?: string }) => message.role === role)
    .map((message: { content?: unknown }) => String(message.content));

/** What the model was told by the tools in this request, in order. */
export const toldByTools = (request: { messages?: unknown }): string[] =>
  ofRole(request, 'tool');

/** What the person is said to have written in this request, in order: the prompt, once, and not a second copy of it. */
export const userTexts = (request: { messages?: unknown }): string[] =>
  ofRole(request, 'user');

/**
 * A job started on a device and on this computer, and cut short: either Circle is closed while the model is being asked for
 * what comes next ('closed'), or the model's answer does not come because the network went, and Circle is closed after it
 * stopped with its red line ('network'). What was done by then, and what he had typed, are given back, with the folders the
 * conversation lives in.
 */
export async function jobCutShort(t: TestContext, how: 'closed' | 'network') {
  const home = scratch(t);
  const workspace = scratch(t);
  const device = await startDevice(t, { name: 'DEVICE' });
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  saveDeviceProfiles(home, [sshProfile('device-a', device.port)]);
  const first = await openStory(t, {
    home,
    workspace,
    auto: true,
    replies: [
      step('c1', 'terminal_connect', { profile: 'device-a' }),
      step('s1', 'terminal_send', {
        session: 't1',
        text: 'start-job',
        enter: true,
      }),
      step('e1', 'execute', {
        command: 'echo sent-to-device >> progress.log',
      }),
      how === 'closed'
        ? neverAnswers
        : async () => {
            throw new TypeError('fetch failed');
          },
    ],
  });
  const running = first.app.submit('start the job on the device');
  if (how === 'closed')
    await until(() => first.model.requests.length === 4, {
      label: 'the model to be asked what comes after the three steps',
    });
  else await running;
  const sessionId = first.app.runtime!.session.id;
  const done = toolResults(first).map((message) => String(message.content));
  const typed = typedByHim(first);
  await first.close();
  await running;
  return { home, workspace, device, sessionId, done, typed };
}
