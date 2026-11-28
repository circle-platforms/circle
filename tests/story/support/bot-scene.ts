// The scene of the story tests of steps 16 to 19 that go through the Hub as it is built: a Hub stand-in with the bot's side
// (support/fake-hub.ts, written from the Hub's own sources), the bot host the way 'circle remote-bot' starts it
// (serveRemoteBot over a private socket directory, which the Hub reaches with the frames of its callBot), a model service on
// loopback that speaks the OpenAI-compatible API (the bot's model connection points at it), and the members' computers: each
// is a Circle home of its own, signed in to the Hub with a token of its own, that sends the bot's operations with the
// desktop's own function (remoteBotRequest) and its file functions. No real Hub, model or WeCom is reached; every name is
// synthetic.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { remoteBotPort } from '../../../apps/desktop/src/remote-bot.js';
import { HUB_SERVER } from '../../../src/hub_connection.js';
import type { McpBearerConnection } from '../../../src/mcp_loader.js';
import { serveRemoteBot } from '../../../src/remote_bot_service.js';
import { defaultSettings, saveSettings } from '../../../src/settings.js';
import { cleanup, cleanupServer, scratch, until } from '../../helpers.js';
import {
  BOT_KEY,
  computerOver,
  untilHistory,
  type BotHistory,
  type Computer,
} from './bot-fake-hub.js';
import {
  fakeHub,
  type BotModelProfile,
  type FakeHub,
  type FakeHubBot,
} from './fake-hub.js';

type TestContext = Parameters<typeof scratch>[0];

// ---- the bot's model: a service on loopback -----------------------------------------------------------------------------

/** What the model service answers one request with. */
export type ModelStep =
  | { text: string }
  | { tool: { name: string; args?: Record<string, unknown> }; text?: string }
  | { status: number; message?: string; type?: string };

export interface ModelSeen {
  authorization: string | undefined;
  model: unknown;
  messages: { role: string; content: unknown; tool_calls?: unknown }[];
  /** The names of the tools the model was offered with this request. */
  tools: string[];
}

/** The name the model was offered a tool under, when its name ends with this one (a tool of the Hub carries its server's name). */
export function offered(call: ModelSeen, name: string): string | undefined {
  return call.tools.find(
    (tool) =>
      tool === name || tool.endsWith('__' + name) || tool.endsWith('_' + name),
  );
}

/** The text of the last tool result the model was given. */
export function lastToolResult(call: ModelSeen): string | undefined {
  const result = [...call.messages]
    .reverse()
    .find((message) => message.role === 'tool');
  if (!result) return undefined;
  return typeof result.content === 'string'
    ? result.content
    : JSON.stringify(result.content);
}

export interface ModelService {
  /** The address a model connection is given: the base of the API. */
  endpoint: string;
  calls: ModelSeen[];
  /** Ends every request that is still open, as when the model service goes away. */
  drop(): void;
}

/**
 * A model service on loopback that speaks the OpenAI-compatible chat API (streaming, tool calls included). `respond` is
 * given each request and the number of requests before it; it may wait, and an answer for a request that was given up
 * (the reply was stopped) is dropped.
 */
export async function modelServiceWithTools(
  t: TestContext,
  respond: (call: ModelSeen, before: number) => ModelStep | Promise<ModelStep>,
): Promise<ModelService> {
  const calls: ModelSeen[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
    const tools = (
      (parsed.tools ?? []) as { function?: { name?: string }; name?: string }[]
    )
      .map((tool) => tool.function?.name ?? tool.name ?? '')
      .filter(Boolean);
    const call: ModelSeen = {
      authorization: request.headers.authorization,
      model: parsed.model,
      messages: (parsed.messages ?? []) as ModelSeen['messages'],
      tools,
    };
    const before = calls.length;
    calls.push(call);
    let step: ModelStep;
    try {
      step = await respond(call, before);
    } catch (error) {
      step = {
        status: 500,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (response.destroyed || response.writableEnded) return;
    if ('status' in step && step.status !== 200) {
      response
        .writeHead(step.status, { 'content-type': 'application/json' })
        .end(
          JSON.stringify({
            error: { message: step.message ?? 'refused', type: step.type },
          }),
        );
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta: Record<string, unknown>, finish: string | null) =>
      response.write(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          '\n\n',
      );
    if ('tool' in step) {
      if (step.text) send({ content: step.text }, null);
      send(
        {
          tool_calls: [
            {
              index: 0,
              id: 'call-' + before,
              type: 'function',
              function: {
                name: step.tool.name,
                arguments: JSON.stringify(step.tool.args ?? {}),
              },
            },
          ],
        },
        null,
      );
      send({}, 'tool_calls');
    } else if ('text' in step) {
      send({ content: step.text }, null);
      send({}, 'stop');
    }
    response.end('data: [DONE]\n\n');
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    endpoint:
      'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    calls,
    drop: () => server.closeAllConnections(),
  };
}

// ---- the scene ----------------------------------------------------------------------------------------------------------

/** A computer of a member, with what the desktop's window is given of his bot beyond the plain conversation. */
export interface SceneComputer extends Computer {
  /** The Circle home of this computer. */
  home: string;
  list(): Promise<{ current: string; conversations: BotConversation[] }>;
  search(query: {
    query?: string;
    after?: string;
    before?: string;
    mindmap?: string;
  }): Promise<{ conversations: BotConversation[] }>;
  switchTo(conversation: string): Promise<{ current: string }>;
  setMode(
    conversation: string,
    mode: 'auto' | 'manual',
  ): Promise<{ mode: string }>;
  approve(
    conversation: string,
    approval: string,
    decision: 'approve' | 'reject' | 'always',
  ): Promise<{ status: string }>;
  deliverables(
    conversation?: string,
  ): Promise<{ deliverables: BotDeliverable[] }>;
  readDeliverable(
    sha256: string,
  ): Promise<{ name: string; size: number; contentBase64: string }>;
  /** Puts a file of this computer into his area on the Hub, as the desktop does; the receipt goes in a message. */
  upload(path: string): Promise<{ name: string; size: number; sha256: string }>;
  /** Takes a file of his area to a path of this computer, as the desktop does. */
  download(
    file: { name: string; size: number; sha256: string },
    path: string,
  ): Promise<void>;
}

export interface BotConversation {
  id: string;
  title?: string;
  updatedAt?: string;
  mindmapNames?: string[];
}

export interface BotDeliverable {
  name: string;
  size: number;
  sha256: string;
  conversation?: string;
}

export interface BotSceneOptions {
  /** What the bot's model does with each request. */
  model?: (call: ModelSeen, before: number) => ModelStep | Promise<ModelStep>;
  scope?: 'all' | 'selected';
  concurrencyLimit?: number;
  /** How long the credential the Hub gives the bot host for a member lives, in milliseconds (the Hub's ttlMs); fifteen minutes by default. */
  ttlMs?: number;
  /** Starts the bot host on this directory and returns how to stop it: by default what 'circle remote-bot' starts. */
  startHost?: (directory: string) => Promise<() => Promise<void>>;
}

export interface BotScene {
  hub: FakeHub;
  bot: FakeHubBot;
  model: ModelService;
  /** The Hub's data root, and the folder the bot host serves. */
  dir: string;
  hostDir: string;
  /** A computer of this member, signed in as a new one: a Circle home and a token of its own. */
  computer(member: string, label?: string): SceneComputer;
  /** The Hub's machine goes down: the bot host stops. */
  stopHost(): Promise<void>;
  /** The Hub's machine is back: the bot host starts again on the same folder, and the Hub tells it its configuration. */
  startHost(): Promise<void>;
  /** Every file under this member's workspace on the Hub's machine. */
  workspaceFiles(member: string): { path: string; bytes: Buffer }[];
}

function filesUnder(root: string): { path: string; bytes: Buffer }[] {
  const found: { path: string; bytes: Buffer }[] = [];
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (info.isFile())
        found.push({ path: relative(root, full), bytes: readFileSync(full) });
    }
  };
  walk(root);
  return found;
}

/**
 * The desktop's file functions. They are reached at run time: the desktop has a type-check of its own, and Circle's root one
 * should not walk into it.
 */
interface DesktopFiles {
  uploadSelected(
    port: McpBearerConnection,
    path: string,
  ): Promise<{ name: string; size: number; sha256: string }>;
  saveRemoteFile(
    port: McpBearerConnection,
    file: { name: string; size: number; sha256: string },
    path: string,
  ): Promise<void>;
}
let desktopFiles: Promise<DesktopFiles> | undefined;
const loadDesktopFiles = (): Promise<DesktopFiles> =>
  (desktopFiles ??= import(
    new URL('../../../apps/desktop/src/remote-bot-files.ts', import.meta.url)
      .href
  ) as Promise<DesktopFiles>);

/** An operation the member's computer cannot send at all, said in words. */
async function sentOrLacking<T>(
  operation: string,
  send: () => Promise<T>,
): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'unknown remote bot operation'
    )
      throw new Error(
        '这个提交里 Circle 的客户端没有「' +
          operation +
          '」这个操作，成员的电脑发不出它',
      );
    throw error;
  }
}

/** The shipped bot host: what 'circle remote-bot <folder>' runs. */
const shippedHost = (directory: string) => serveRemoteBot(directory);

export async function botScene(
  t: TestContext,
  options: BotSceneOptions = {},
): Promise<BotScene> {
  // A short folder name: a Unix socket path is limited to 103 bytes on macOS
  const dir = scratch(t, 'c-bot-');
  const hostDir = join(dir, 'bot-runtime');
  mkdirSync(hostDir, { recursive: true, mode: 0o700 });
  const model = await modelServiceWithTools(
    t,
    options.model ?? (() => ({ text: 'ok' })),
  );
  const profile: BotModelProfile = {
    name: 'Synthetic bot model',
    protocol: 'openai',
    model: 'synthetic-bot-model',
    endpoint: model.endpoint,
    key: BOT_KEY,
  };
  const hub = await fakeHub(t, {
    bot: {
      dataDir: dir,
      model: profile,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.concurrencyLimit
        ? { concurrencyLimit: options.concurrencyLimit }
        : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    },
  });
  const bot = hub.bot!;
  let stop: (() => Promise<void>) | undefined;
  const start = async () => {
    stop = await (options.startHost ?? shippedHost)(hostDir);
    await bot.syncHost();
  };
  const halt = async () => {
    const running = stop;
    stop = undefined;
    await running?.();
  };
  cleanup(t, halt);
  // Run before the host is stopped: a bot host that waits for the Hub or the model must not hold the end of a test
  cleanup(t, () => {
    bot.releaseHolds();
    model.drop();
  });
  await start();

  const computer = (member: string, label?: string): SceneComputer => {
    const token = bot.signIn(member, label);
    const home = scratch(t, 'c-mem-');
    const settings = defaultSettings();
    settings.mcpServers = {
      [HUB_SERVER]: {
        type: 'http',
        url: hub.mcpUrl,
        headers: { Authorization: 'Bearer ' + token },
      },
    } as typeof settings.mcpServers;
    saveSettings(settings, home);
    const port = remoteBotPort(home);
    const base = computerOver(member, token, port);
    const call = <T>(operation: string, op: Record<string, unknown>) =>
      sentOrLacking(operation, () => base.call<T>(op));
    return {
      ...base,
      home,
      list: () => call('list', { action: 'list' }),
      search: (query) => call('search', { action: 'search', ...query }),
      switchTo: (conversation) =>
        call('switch', { action: 'switch', conversation }),
      setMode: (conversation, mode) =>
        call('set_mode', { action: 'set_mode', conversation, mode }),
      approve: (conversation, approval, decision) =>
        call('approve', {
          action: 'approve',
          conversation,
          approval_id: approval,
          decision,
        }),
      deliverables: (conversation) =>
        call('deliverables', {
          action: 'deliverables',
          ...(conversation ? { conversation } : {}),
        }),
      readDeliverable: (sha256) =>
        call('read_deliverable', { action: 'read_deliverable', sha256 }),
      upload: async (path) =>
        (await loadDesktopFiles()).uploadSelected(port, path),
      download: async (file, path) =>
        (await loadDesktopFiles()).saveRemoteFile(port, file, path),
    };
  };

  return {
    hub,
    bot,
    model,
    dir,
    hostDir,
    computer,
    stopHost: halt,
    startHost: start,
    workspaceFiles: (member) => filesUnder(bot.workspaceDir(member)),
  };
}

// ---- scripting the bot's model and reading what a computer is given ------------------------------------------------------

/** What the member said in the last message the model was given. */
export function lastUserText(call: ModelSeen): string {
  const last = [...call.messages]
    .reverse()
    .find((message) => message.role === 'user');
  const content = last?.content;
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

export interface PlanStep {
  tool: string;
  /** The arguments of the call; a function is read when the call is made. */
  args?: Record<string, unknown> | (() => Record<string, unknown>);
}

/**
 * A model that makes these tool calls one after the other, each only when it is offered the tool, then says the final words.
 * When the tool is not offered it says so in words, naming what it was offered, so that a test can print it.
 */
export function doesThen(
  plan: PlanStep[],
  final: string | ((call: ModelSeen) => string),
): (call: ModelSeen) => ModelStep {
  return (call) => {
    const lastUser = call.messages
      .map((message) => message.role)
      .lastIndexOf('user');
    const done = call.messages
      .slice(lastUser + 1)
      .filter((message) => message.role === 'tool').length;
    const next = plan[done];
    if (!next)
      return { text: typeof final === 'function' ? final(call) : final };
    const name = offered(call, next.tool);
    if (!name)
      return {
        text:
          'no tool named ' +
          next.tool +
          ' was offered to the model; it was offered: ' +
          call.tools.join(', '),
      };
    return {
      tool: {
        name,
        args: typeof next.args === 'function' ? next.args() : (next.args ?? {}),
      },
    };
  };
}

/** The tools the bot's model was offered, as one line a failing test can print. */
export const offeredLine = (scene: BotScene): string =>
  'the bot model was offered: ' +
  (scene.model.calls.at(-1)?.tools.join(', ') || '(it was not asked yet)');

/** The approvals a conversation holds for the member, as the window is given them. */
export function approvalsOf(
  history: BotHistory,
): { id: string; status: string; toolName?: string; summary?: string }[] {
  return (
    (
      history as unknown as {
        approvals?: {
          id: string;
          status: string;
          toolName?: string;
          summary?: string;
        }[];
      }
    ).approvals ?? []
  );
}

/** The files a conversation lists as handed over to the member, as the window is given them. */
export function deliverablesOf(
  history: BotHistory,
): { name: string; size: number; sha256: string }[] {
  return (
    (
      history as unknown as {
        deliverables?: { name: string; size: number; sha256: string }[];
      }
    ).deliverables ?? []
  );
}

/** The place in the queue a computer was told for a message that waits, if any. */
export function queuePlaceOf(answer: unknown): number | undefined {
  const place = (answer as { queue_position?: unknown } | undefined)
    ?.queue_position;
  return typeof place === 'number' ? place : undefined;
}

/** Wait until the bot has finished the request: nothing is being written and it has said something or a notice. */
export function finishedRequest(
  computer: Computer,
  conversation: string,
  request: string,
  label = 'the bot to finish the request',
): Promise<BotHistory> {
  return untilHistory(
    computer,
    conversation,
    (history) =>
      history.active === null &&
      history.events.some(
        (event) => event.request === request && event.role !== 'user',
      ),
    label,
  );
}

/** The approval mode a conversation is in, as the window is given it. */
export const modeOf = (history: BotHistory): string | undefined =>
  (history as unknown as { mode?: string }).mode;

/** A wait whose failure also says which tools the bot's model was offered. */
export async function withOffered<T>(
  scene: BotScene,
  waiting: Promise<T>,
): Promise<T> {
  try {
    return await waiting;
  } catch (error) {
    if (error instanceof Error) error.message += '; ' + offeredLine(scene);
    throw error;
  }
}

/**
 * Waits until the bot's model has made the call a test holds (a call of a tool of the Hub), without any computer of the
 * member asking anything meanwhile; when it does not within the time, fails and says which tools its model was offered.
 */
export async function reachedOrExplain(
  scene: BotScene,
  hold: { reached: Promise<void> },
  what: string,
  within = 8000,
): Promise<void> {
  const outcome = await Promise.race([
    hold.reached.then(() => 'reached' as const),
    delay(within).then(() => 'late' as const),
  ]);
  if (outcome === 'late')
    throw new Error(
      what + ' did not happen within ' + within + ' ms; ' + offeredLine(scene),
    );
}

/**
 * The member decides, on a computer of his, the approval that waits in his conversation for this tool: waits until one is there, and
 * says yes (or what he decides). The device console of a bot asks for the host key before it signs in; the page's approval is his.
 */
export async function decidesWhenAsked(
  scene: BotScene,
  computer: SceneComputer,
  conversation: string,
  toolName: string,
  decision: 'approve' | 'reject' | 'always' = 'approve',
  timeout = 20_000,
): Promise<void> {
  let waiting: { id: string } | undefined;
  await until(
    async () => {
      waiting = approvalsOf(await computer.history(conversation)).find(
        (card) => card.status === 'pending' && card.toolName === toolName,
      );
      return waiting !== undefined;
    },
    {
      timeout,
      label: () =>
        'the bot to ask him about ' + toolName + '; ' + offeredLine(scene),
    },
  );
  await computer.approve(conversation, waiting!.id, decision);
}

/**
 * A model that finds a file the member sent (by the end of its name) in his workspace, reads it there and starts a compile of the
 * Hub from what it read, then says what it read and what the Hub answered. Each step only when it is offered the tool; when it
 * is not, it says so in words, naming what it was offered.
 */
export function compilesTheFileSent(name: string) {
  return (call: ModelSeen): ModelStep => {
    const lastUser = call.messages
      .map((message) => message.role)
      .lastIndexOf('user');
    const results = call.messages
      .slice(lastUser + 1)
      .filter((message) => message.role === 'tool')
      .map((message) =>
        typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content),
      );
    const use = (tool: string, args: Record<string, unknown>): ModelStep => {
      const offeredAs = offered(call, tool);
      return offeredAs
        ? { tool: { name: offeredAs, args } }
        : {
            text:
              'no tool named ' +
              tool +
              ' was offered to the model; it was offered: ' +
              call.tools.join(', '),
          };
    };
    if (results.length === 0) return use('glob', { pattern: '**/*' + name });
    if (results.length === 1) {
      const path = results[0]!.split('\n').find((line) => line.endsWith(name));
      return path
        ? use('read_file', { file_path: path })
        : {
            text:
              'the file ' + name + ' is not in the workspace: ' + results[0],
          };
    }
    if (results.length === 2) return use('start_run', {});
    return {
      text:
        'compiled from what the file says: ' + results[1] + ' | ' + results[2],
    };
  };
}

/**
 * Fails, in words, when the bot's model was not offered these tools in any of its requests: a commit whose bot host does not
 * give its model such tools cannot do what the test asks, and the test says so instead of failing on what the model then said.
 */
export function needOffered(
  scene: BotScene,
  what: string,
  ...names: string[]
): void {
  const lacking = names.filter(
    (name) => !scene.model.calls.some((call) => offered(call, name)),
  );
  const widest = [...scene.model.calls].sort(
    (a, b) => b.tools.length - a.tools.length,
  )[0];
  if (lacking.length)
    assert.fail(
      '这个提交里机器人的宿主没有给它的大模型提供' +
        what +
        '：没有 ' +
        lacking.join('、') +
        '；它拿到的最多是 ' +
        (widest?.tools.join('、') ||
          '（没有任何工具，或者大模型还没有被问过）') +
        '，这个测试没法做',
    );
}
