// A Hub as far as a member's Circle can see his bot, written for the story tests: the one address the desktop sends the
// bot's operations to (/api/bot/v1, with the member's Bearer token), in front of the real bot host of Circle (RemoteBot,
// what 'circle remote-bot' runs on the Hub's machine). Each computer of a member is a port with a token of its own, and
// sends operations with the function the desktop itself uses (remoteBotRequest). The Hub keeps the bot's model
// connection, key included, and hands it to the host with each call, as the real Hub does. Everything is on loopback
// or in this process; every name is synthetic.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { remoteBotRequest } from '../../../apps/desktop/src/remote-bot.js';
import type { McpBearerConnection } from '../../../src/mcp_loader.js';
import {
  BotError,
  RemoteBot,
  type RemoteModel,
  type remoteCompletion,
} from '../../../src/remote_bot.js';
import { cleanup, cleanupServer, scratch, until } from '../../helpers.js';

type TestContext = Parameters<typeof scratch>[0];

/** The key of the bot's model: it lives on the Hub's machine, and no client may ever be sent it. */
export const BOT_KEY = 'synthetic-bot-model-key-0001';

export interface BotEvent {
  cursor: number;
  id: string;
  request: string;
  role: string;
  code?: string;
  text: string;
  at: string;
  files: unknown[];
  delivery: string | null;
}

export interface BotHistory {
  events: BotEvent[];
  /** The reply being written now, with what it says so far. */
  active: { request: string; draft: string } | null;
  /** The id of the message that asks the member something and is not answered yet. */
  question: string | null;
  queued: { request: string; at: string; text: string }[];
}

/** One computer of a member: the desktop's own way of sending the bot an operation, with this computer's token. */
export interface Computer {
  owner: string;
  token: string;
  port: McpBearerConnection;
  call<T = Record<string, unknown>>(op: Record<string, unknown>): Promise<T>;
  discover(): Promise<{ id: string; current: string; version: string }>;
  history(conversation: string, after?: number): Promise<BotHistory>;
  say(
    conversation: string,
    text: string,
    extra?: Record<string, unknown>,
  ): Promise<{ request: string; queued?: boolean }>;
  stop(conversation: string, request: string): Promise<{ stopping: boolean }>;
  newConversation(): Promise<{ conversation: string }>;
}

/** A computer of a member that sends over this connection: the same operations, however the port came to be. */
export function computerOver(
  owner: string,
  token: string,
  port: McpBearerConnection,
): Computer {
  const call = async <T>(op: Record<string, unknown>): Promise<T> =>
    (await remoteBotRequest(port, {
      ...op,
      binding: port.binding,
    })) as T;
  return {
    owner,
    token,
    port,
    call,
    discover: () => call({ action: 'discover' }),
    history: (conversation, after = 0) =>
      call({ action: 'history', conversation, after }),
    async say(conversation, text, extra = {}) {
      const request = randomUUID();
      const result = await call<{ request: string; queued?: boolean }>({
        action: 'send',
        conversation,
        request,
        text,
        ...extra,
      });
      return { ...result, request };
    },
    stop: (conversation, request) =>
      call({ action: 'stop', conversation, request }),
    newConversation: () => call({ action: 'new', request: randomUUID() }),
  };
}

export interface BotHubOptions {
  /** What the bot's model does, in place of a call to the model service: given the conversation so far. */
  complete?: typeof remoteCompletion;
  /** The bot's model connection as the administrator saved it; the key is BOT_KEY. */
  model?: Partial<RemoteModel>;
  /** A bot the administrator has not enabled: the Hub hands the host no connection. */
  enabled?: boolean;
}

export interface BotHub {
  origin: string;
  /** The bot host, as it runs on the Hub's machine. */
  host: RemoteBot;
  /** Where the host keeps its data: the chat database, the members' files and folders. */
  home: string;
  /** A computer of this member, signed in as a new one: its own token. */
  computer(owner: string, label?: string): Computer;
  /** The Hub ends this computer's sign-in. */
  revoke(token: string): void;
  /** The administrator changes the bot's model connection: a new version of it reaches the host. */
  setModel(model: Partial<RemoteModel> | null): void;
  /** Every body the Hub sent to any client, as text. */
  sent: string[];
  /** Every operation any client sent, with the member it came from. */
  calls: { owner: string; action: string }[];
}

export async function botHub(
  t: TestContext,
  options: BotHubOptions = {},
): Promise<BotHub> {
  const home = scratch(t, 'circle-story-bot-');
  const host = new RemoteBot(home, options.complete);
  cleanup(t, () => host.close());
  const modelOf = (model: Partial<RemoteModel>): RemoteModel => ({
    name: 'Synthetic bot model',
    protocol: 'openai',
    endpoint: 'http://127.0.0.1:9/v1',
    model: 'synthetic-bot-model',
    key: BOT_KEY,
    ...model,
  });
  let config: RemoteModel | null =
    options.enabled === false ? null : modelOf(options.model ?? {});
  let configVersion = 1;
  const tokens = new Map<string, string>();
  const hub = {
    origin: '',
    host,
    home,
    sent: [] as string[],
    calls: [] as { owner: string; action: string }[],
  } as BotHub;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const reply = (status: number, value: unknown, headers = {}) => {
      const text = JSON.stringify(value);
      hub.sent.push(text);
      response
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(text);
    };
    if (request.url !== '/api/bot/v1' || request.method !== 'POST')
      return reply(404, {});
    const token = /^Bearer (.+)$/.exec(
      request.headers.authorization ?? '',
    )?.[1];
    const owner = token ? tokens.get(token) : undefined;
    if (!owner)
      return reply(
        401,
        { code: 'BOT_UNAUTHENTICATED', message: 'sign in again' },
        { 'www-authenticate': 'Bearer error="invalid_token"' },
      );
    try {
      const op = JSON.parse(body) as { action: string };
      hub.calls.push({ owner, action: op.action });
      return reply(
        200,
        host.run(
          owner,
          op as Parameters<RemoteBot['run']>[1],
          config,
          undefined,
          false,
          configVersion,
        ),
      );
    } catch (error) {
      if (error instanceof BotError)
        return reply(error.status, {
          code: error.code,
          message: error.message,
        });
      return reply(500, {
        code: 'host_internal_error',
        message: 'bot host failed to complete request',
      });
    }
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  hub.origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  hub.revoke = (token) => void tokens.delete(token);
  hub.setModel = (model) => {
    config = model === null ? null : modelOf(model);
    configVersion++;
    if (config === null) host.disable(configVersion);
    else host.configure(config, configVersion);
  };
  hub.computer = (owner, label = randomUUID().slice(0, 8)) => {
    const token = 'token-' + label + '-' + randomUUID().slice(0, 8);
    tokens.set(token, owner);
    const port: McpBearerConnection = {
      server: hub.origin + '/mcp',
      binding: 'binding-' + label,
      assertActive() {},
      async token() {
        return token;
      },
    };
    return computerOver(owner, token, port);
  };
  return hub;
}

/** Wait until what a member's computer reads of a conversation is what the test expects. */
export async function untilHistory(
  computer: Computer,
  conversation: string,
  expected: (history: BotHistory) => boolean,
  label: string,
  timeout = 10_000,
): Promise<BotHistory> {
  let last: BotHistory | undefined;
  await until(
    async () => {
      last = await computer.history(conversation);
      return expected(last);
    },
    {
      timeout,
      label: () => label + '; the last history was ' + JSON.stringify(last),
    },
  );
  return last!;
}

/** What the person reads of a conversation: the words of its events, in order, whoever said them. */
export const said = (history: BotHistory): string[] =>
  history.events.map((event) => event.text);

export interface ModelCall {
  authorization: string | undefined;
  model: unknown;
  messages: { role: string; content: unknown }[];
}

/** What the model service answers one request. */
export interface ModelAnswer {
  /** An error status; the body says `message` and `type` as an OpenAI-compatible service does. */
  status?: number;
  message?: string;
  type?: string;
  /** The text of the reply, for a request that is answered. */
  content?: string;
}

/**
 * A model service on loopback that speaks the OpenAI-compatible API, as the bot's model connection and a member's own
 * one may. `answer` is given each request and the number of requests before it.
 */
export async function modelService(
  t: TestContext,
  answer: (call: ModelCall, before: number) => ModelAnswer,
) {
  const calls: ModelCall[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    const call: ModelCall = {
      authorization: request.headers.authorization,
      model: parsed.model,
      messages: (parsed.messages ?? []) as ModelCall['messages'],
    };
    const given = answer(call, calls.length);
    calls.push(call);
    if (given.status && given.status !== 200) {
      response
        .writeHead(given.status, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            error: { message: given.message ?? 'refused', type: given.type },
          }),
        );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const delta of [{ content: given.content ?? 'ok' }, {}])
      response.write(
        'data: ' +
          JSON.stringify({
            choices: [
              {
                index: 0,
                delta,
                finish_reason: Object.keys(delta).length ? null : 'stop',
              },
            ],
          }) +
          '\n\n',
      );
    response.end('data: [DONE]\n\n');
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    /** The address a model connection is given: the base of the API. */
    endpoint:
      'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    calls,
  };
}
