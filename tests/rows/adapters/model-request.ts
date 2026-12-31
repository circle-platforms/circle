// Shared adapter for model-gateway and web-network rows that need loopback
// HTTP/SSE servers, fetch stubs, real Error/DOMException instances, or scratch homes.
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';
import Anthropic from '@anthropic-ai/sdk';
import { build } from 'esbuild';
import OpenAI from 'openai';
import {
  chatgptAccessToken,
  ChatGPTSignInError,
  signInWithChatGPT,
  signOutOfChatGPT,
} from '../../../src/chatgpt_plan.js';
import { emptyContextState } from '../../../src/checkpoint_store.js';
import {
  availableModels,
  connectionModels,
} from '../../../src/connection_models.js';
import {
  followHubComponents,
  hubComponentEntries,
  HUB_SERVER,
  removeHub,
} from '../../../src/hub_connection.js';
import {
  nextPruneState,
  pruneMessages,
} from '../../../src/middleware/tool_result_prune.js';
import { GatewayModel } from '../../../src/model.js';
import { ModelCatalog, slimCatalog } from '../../../src/model_catalog.js';
import { ModelCompletionFailure } from '../../../src/model_completion.js';
import {
  errorKind,
  httpStatus,
  ModelGuard,
  PlanLimitReached,
  RetriesExhausted,
} from '../../../src/model_guard.js';
import { classifyRecoverableModelPause } from '../../../src/model_pause.js';
import {
  nativeWebSearch,
  type NativeSearchConnection,
} from '../../../src/native_websearch.js';
import { networkError } from '../../../src/net.js';
import { passesAt } from '../../../src/passing_failure.js';
import { resolveEndpoint } from '../../../src/probe.js';
import { isModelStudio, PROVIDER_PRESETS } from '../../../src/providers.js';
import { RecoveryBudget } from '../../../src/request_budget.js';
import { commandExecutionModelContent } from '../../../src/command_process.js';
import {
  defaultSettings,
  saveCredentials,
  type ModelAuth,
} from '../../../src/settings.js';
import type {
  Message,
  ModelRequest,
  ModelResponse,
} from '../../../src/types.js';
import { VERSION } from '../../../src/version.js';
import { webSearch } from '../../../src/websearch.js';
import { WebSearchService } from '../../../src/websearch_service.js';

type RowMeta = { repo: string };
type JsonRecord = Record<string, unknown>;
type SeenRequest = {
  method: string;
  url: string;
  path: string;
  headers: IncomingHttpHeaders;
  raw: string;
  json: JsonRecord;
};

const header = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;

function withScratch<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  let asyncResult = false;
  try {
    const result = fn(dir);
    if (result instanceof Promise) {
      asyncResult = true;
      return result.finally(() =>
        rmSync(dir, { recursive: true, force: true }),
      ) as T;
    }
    return result;
  } finally {
    if (!asyncResult) rmSync(dir, { recursive: true, force: true });
  }
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function withServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  fn: (base: string) => Promise<T>,
): Promise<T> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const addr = server.address() as { port: number };
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await closeServer(server);
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req)
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function withJsonServer<T>(
  handler: (seen: SeenRequest, res: ServerResponse) => void | Promise<void>,
  fn: (base: string, seen: SeenRequest[]) => Promise<T>,
): Promise<T> {
  const seen: SeenRequest[] = [];
  return withServer(
    async (req, res) => {
      const buf = await readBody(req);
      const raw =
        req.headers['content-encoding'] === 'zstd'
          ? zstdDecompressSync(buf).toString('utf8')
          : buf.toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let json: JsonRecord = {};
      if (raw && (req.headers['content-type'] ?? '').includes('json')) {
        json = JSON.parse(raw) as JsonRecord;
      } else if (raw) {
        try {
          json = JSON.parse(raw) as JsonRecord;
        } catch {
          json = {};
        }
      }
      const entry: SeenRequest = {
        method: req.method ?? '',
        url: req.url ?? '/',
        path: url.pathname,
        headers: req.headers,
        raw,
        json,
      };
      seen.push(entry);
      await handler(entry, res);
    },
    (base) => fn(base, seen),
  );
}

function sse(res: ServerResponse, data: unknown, event?: string): void {
  res.write(
    (event ? `event: ${event}\n` : '') + `data: ${JSON.stringify(data)}\n\n`,
  );
}

function openaiOk(res: ServerResponse, content = 'ok'): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  sse(res, {
    choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
  });
  res.end('data: [DONE]\n\n');
}

function anthropicOk(res: ServerResponse, text = 'ok'): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  sse(
    res,
    {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'gateway',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    'message_start',
  );
  sse(
    res,
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    },
    'content_block_start',
  );
  sse(
    res,
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    },
    'content_block_delta',
  );
  sse(res, { type: 'content_block_stop', index: 0 }, 'content_block_stop');
  sse(
    res,
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    'message_delta',
  );
  sse(res, { type: 'message_stop' }, 'message_stop');
  res.end();
}

function responsesStream(
  res: ServerResponse,
  events: JsonRecord[],
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    ...extraHeaders,
  });
  for (const event of events) sse(res, event, String(event.type));
  res.end();
}

const responsesCompleted = (
  usage = { input_tokens: 10, output_tokens: 4 },
) => ({
  type: 'response.completed',
  response: { id: 'resp_1', model: 'gpt-test', status: 'completed', usage },
});

const responsesText = (words: string) => [
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] },
  },
  {
    type: 'response.output_text.delta',
    output_index: 0,
    item_id: 'msg_1',
    content_index: 0,
    delta: words,
  },
  {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'output_text', text: words, annotations: [] }],
    },
  },
  responsesCompleted(),
];

const ask = (
  messages: Message[],
  extra: Partial<ModelRequest> = {},
): ModelRequest => ({
  system: 'you are circle',
  messages,
  tools: [],
  signal: new AbortController().signal,
  token: () => {},
  ...extra,
});

function gatewayModel(
  home: string,
  baseUrl: string,
  protocol: 'openai' | 'anthropic' | 'responses' | 'chatgpt' | 'opencode',
  model: string,
  guardOptions: { wait?: () => Promise<void>; stallMs?: number } = {
    wait: async () => {},
  },
  suppliedKey?: string,
  provider?: string,
): GatewayModel {
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth = {
    ...settings.auth,
    protocol,
    base_url: baseUrl,
    model,
    ...(provider ? { provider } : {}),
  };
  if (protocol !== 'chatgpt' && suppliedKey === undefined)
    saveCredentials({ api_key: 'test-key' }, home);
  return new GatewayModel(
    settings,
    home,
    undefined,
    guardOptions,
    undefined,
    suppliedKey,
  );
}

const b64 = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function jwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  claims: JsonRecord,
) {
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = b64(claims);
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString('base64url')}`;
}

async function withChatGPTStandIn<T>(
  respond: (seen: SeenRequest, res: ServerResponse) => boolean,
  fn: (
    base: string,
    seen: SeenRequest[],
    browser: (url: string) => Promise<void>,
    refreshSet: Set<string>,
  ) => Promise<T>,
): Promise<T> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: 'k1',
    alg: 'RS256',
  };
  const codes = new Map<
    string,
    { challenge: string; nonce: string; client: string; redirect: string }
  >();
  const refresh = new Set<string>();
  let issued = 0;
  let base = '';
  const server = createServer(async (req, res) => {
    const buf = await readBody(req);
    const url = new URL(req.url ?? '/', base);
    const text =
      req.headers['content-encoding'] === 'zstd'
        ? zstdDecompressSync(buf).toString('utf8')
        : buf.toString('utf8');
    const seenEntry: SeenRequest = {
      method: req.method ?? '',
      url: req.url ?? '/',
      path: url.pathname,
      headers: req.headers,
      raw: text,
      json:
        text && (req.headers['content-type'] ?? '').includes('json')
          ? (JSON.parse(text) as JsonRecord)
          : {},
    };
    seen.push(seenEntry);
    if (respond(seenEntry, res)) return;
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const tokens = (client: string, nonce?: string) => {
      const n = ++issued;
      const access_token = `access-${n}`;
      const refresh_token = `refresh-${n}`;
      refresh.add(refresh_token);
      return {
        access_token,
        refresh_token,
        token_type: 'Bearer',
        expires_in: 3600,
        scope:
          'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        ...(nonce !== undefined
          ? {
              id_token: jwt(privateKey, {
                iss: base,
                aud: client,
                sub: 'user-1',
                email: 'person@example.com',
                nonce,
                exp: Math.floor(Date.now() / 1000) + 3600,
              }),
            }
          : {}),
      };
    };
    if (url.pathname === '/.well-known/openid-configuration')
      return json(200, {
        issuer: base,
        jwks_uri: `${base}/jwks`,
        revocation_endpoint: `${base}/revoke`,
      });
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/api/accounts/authorize') {
      const q = url.searchParams;
      const redirect = new URL(q.get('redirect_uri')!);
      const fresh = q.get('client_id') === 'dynamic_agent_client';
      const client = fresh ? 'oaiapp_issued' : q.get('client_id')!;
      const code = `code-${seen.length}`;
      codes.set(code, {
        challenge: q.get('code_challenge')!,
        nonce: q.get('nonce')!,
        client,
        redirect: q.get('redirect_uri')!,
      });
      redirect.searchParams.set('code', code);
      if (fresh) redirect.searchParams.set('client_id', client);
      redirect.searchParams.set('state', q.get('state')!);
      res.writeHead(302, { Location: redirect.href });
      res.end();
      return;
    }
    if (url.pathname === '/api/accounts/oauth/token') {
      const form = new URLSearchParams(text);
      if (form.get('grant_type') === 'authorization_code') {
        const grant = codes.get(form.get('code')!);
        codes.delete(form.get('code')!);
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url');
        if (!grant || grant.challenge !== challenge)
          return json(400, { error: 'invalid_grant' });
        return json(200, tokens(grant.client, grant.nonce));
      }
      if (form.get('grant_type') === 'refresh_token') {
        const presented = form.get('refresh_token')!;
        if (!refresh.has(presented))
          return json(400, { error: 'refresh_token_reused' });
        refresh.delete(presented);
        return json(200, tokens(form.get('client_id')!));
      }
    }
    if (url.pathname === '/revoke') {
      refresh.delete(new URLSearchParams(text).get('token')!);
      res.writeHead(200);
      res.end();
      return;
    }
    if (url.pathname === '/v1/responses') {
      return responsesStream(res, responsesText('hello'));
    }
    json(404, { error: 'not_found' });
  });
  const seen: SeenRequest[] = [];
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = async (url: string) => {
    const response = await fetch(url, { redirect: 'manual' });
    const location = response.headers.get('location');
    if (location) await fetch(location);
  };
  try {
    return await fn(base, seen, browser, refresh);
  } finally {
    await closeServer(server);
  }
}

async function withEnv<T>(
  patch: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withFetch<T>(
  impl: typeof fetch,
  fn: () => Promise<T>,
): Promise<T> {
  const saved = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
}

const makeHttpError = (
  status: number,
  message: string,
  extra: JsonRecord = {},
): Error => Object.assign(new Error(message), { status, ...extra });

const answer = (content: string): ModelResponse => ({
  message: { id: 'a-1', role: 'assistant', content },
  usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
});

const streamingFetch =
  (events: unknown[]): typeof fetch =>
  async () =>
    new Response(
      events
        .map(
          (event) =>
            `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
        )
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    );

const bailianError = (status: number, code: string, message: string) =>
  new Response(
    `event:error\ndata:${JSON.stringify({ request_id: 'synthetic', code, message })}\n\n`,
    {
      status,
      headers: { 'content-type': 'text/event-stream;charset=utf-8' },
    },
  );

const searchHtml = () =>
  new Response(
    '<a class="result-link" href="https://fallback.example/">Fallback source</a>',
  );

const ddgRefused = () =>
  new Response('<div class="anomaly-modal">Select the ducks</div>', {
    status: 202,
  });

const searchJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const nativeSearchOk = (
  sources: unknown[] = [
    { url: 'https://source.example/docs', title: 'Source' },
  ],
) => ({
  model: 'served-model',
  output: [
    {
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', sources },
    },
  ],
  usage: { input_tokens: 11, output_tokens: 7 },
});

export async function run(input: unknown, row: RowMeta): Promise<unknown> {
  const spec = input as { scenario: string } & JsonRecord;

  switch (spec.scenario) {
    case 'bundle_error_kind':
      return withScratch('circle-row-bundle-', async (dir) => {
        const outfile = join(dir, 'guard.mjs');
        await build({
          stdin: {
            contents: [
              "export { errorKind } from './src/model_guard.ts';",
              "export { default as OpenAI } from 'openai';",
              "export { default as Anthropic } from '@anthropic-ai/sdk';",
            ].join('\n'),
            resolveDir: row.repo,
            loader: 'ts',
          },
          outfile,
          bundle: true,
          platform: 'node',
          target: 'node24',
          format: 'esm',
          banner: {
            js: "import { createRequire as circleCreateRequire } from 'node:module'; const require = circleCreateRequire(import.meta.url);",
          },
          logLevel: 'silent',
        });
        const mod = (await import(pathToFileURL(outfile).href)) as {
          errorKind: (e: unknown) => string | undefined;
          OpenAI: typeof OpenAI;
          Anthropic: typeof Anthropic;
        };
        const out: Record<string, (string | null)[]> = {};
        for (const [name, sdk] of [
          ['openai', mod.OpenAI],
          ['anthropic', mod.Anthropic],
        ] as const) {
          out[name] = [
            mod.errorKind(new sdk.APIConnectionTimeoutError()) ?? null,
            mod.errorKind(new sdk.APIConnectionError({})) ?? null,
            mod.errorKind(
              new sdk.APIError(undefined, {}, 'overloaded', new Headers()),
            ) ?? null,
            mod.errorKind(new sdk.APIUserAbortError()) ?? null,
          ];
        }
        return out;
      });

    case 'chatgpt_plan_request':
      return withScratch('circle-row-chatgpt-', (home) => {
        let turn = 0;
        return withChatGPTStandIn(
          (seen, res) => {
            if (seen.path !== '/v1/responses' || turn++ > 0) return false;
            responsesStream(res, [
              {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                  type: 'function_call',
                  id: 'fc',
                  call_id: 'call_1',
                  namespace: 'circle',
                  name: 'read_file',
                  arguments: '{"file_path":"a"}',
                },
              },
              {
                type: 'response.completed',
                response: {
                  id: 'r',
                  status: 'completed',
                  usage: { input_tokens: 2, output_tokens: 1 },
                },
              },
            ]);
            return true;
          },
          async (base, seen, browser) => {
            await signInWithChatGPT({
              home,
              open: browser,
              env: {
                CIRCLE_CHATGPT_ISSUER: base,
                CIRCLE_AGENT_HOST_FILE: join(home, 'host-id'),
              },
            });
            const model = gatewayModel(
              home,
              base + '/v1',
              'chatgpt',
              'gpt-6.1-sol',
            );
            const tool = {
              name: 'read_file',
              description: 'read a file',
              parameters: { type: 'object', properties: {} },
            } as unknown as ModelRequest['tools'][number];
            const user: Message = { id: 'u', role: 'user', content: 'read a' };
            const first = await model.complete(
              ask([user], { tools: [tool], maxTokens: 500 }),
            );
            await model.complete(
              ask(
                [
                  user,
                  first.message,
                  {
                    id: 't',
                    role: 'tool',
                    tool_call_id: 'call_1',
                    content: 'text',
                  },
                ],
                { tools: [tool] },
              ),
            );
            const reqs = seen.filter((s) => s.path === '/v1/responses');
            const body0 = reqs[0]!.json;
            const body1 = reqs[1]!.json;
            return {
              contentEncoding: reqs[0]!.headers['content-encoding'],
              authorization: reqs[0]!.headers.authorization,
              hasMaxOutputTokens: 'max_output_tokens' in body0,
              hasInstructions: 'instructions' in body0,
              opening: (body0.input as JsonRecord[]).slice(0, 2),
              tools: body0.tools,
              replayStartsSame:
                JSON.stringify((body1.input as JsonRecord[]).slice(0, 2)) ===
                JSON.stringify((body0.input as JsonRecord[]).slice(0, 2)),
            };
          },
        );
      });

    case 'chatgpt_signed_out':
      return withScratch('circle-row-chatgpt-out-', (home) =>
        withChatGPTStandIn(
          () => false,
          async (base, seen, browser) => {
            const env = {
              CIRCLE_CHATGPT_ISSUER: base,
              CIRCLE_AGENT_HOST_FILE: join(home, 'host-id'),
            };
            await signInWithChatGPT({ home, open: browser, env });
            const scopeBefore = (
              await gatewayModel(
                home,
                base + '/v1',
                'chatgpt',
                'gpt-6.1-sol',
              ).complete(ask([{ id: 'u', role: 'user', content: 'hi' }]))
            ).message.thinking_scope;
            await chatgptAccessToken(home, env, () => Date.now() + 3600_000);
            const scopeAfter = (
              await gatewayModel(
                home,
                base + '/v1',
                'chatgpt',
                'gpt-6.1-sol',
              ).complete(ask([{ id: 'u', role: 'user', content: 'hi' }]))
            ).message.thinking_scope;
            await signOutOfChatGPT(home, env);
            const signedOut = gatewayModel(
              home,
              base + '/v1',
              'chatgpt',
              'gpt-6.1-sol',
            );
            const sentBefore = seen.filter(
              (s) => s.path === '/v1/responses',
            ).length;
            let errorName = '';
            let errorMessage = '';
            try {
              await signedOut.complete(
                ask([{ id: 'u', role: 'user', content: 'hi' }]),
              );
            } catch (err) {
              errorName =
                err instanceof ChatGPTSignInError
                  ? 'ChatGPTSignInError'
                  : 'other';
              errorMessage = err instanceof Error ? err.message : String(err);
            }
            const sentAfter = seen.filter(
              (s) => s.path === '/v1/responses',
            ).length;
            return {
              scopeStable: Boolean(scopeBefore) && scopeBefore === scopeAfter,
              errorName,
              errorMessage,
              extraRequests: sentAfter - sentBefore,
            };
          },
        ),
      );

    case 'chatgpt_plan_errors':
      return withScratch('circle-row-chatgpt-err-', (home) => {
        const plan: string[] = [];
        return withChatGPTStandIn(
          (seen, res) => {
            if (seen.path !== '/v1/responses') return false;
            const next = plan.shift();
            if (next === 'limit') {
              res.writeHead(429, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: {
                    code: 'subscription_sharing_usage_limit_exceeded',
                    message: 'limit',
                  },
                }),
              );
              return true;
            }
            if (next === 'failed-limit') {
              responsesStream(res, [
                {
                  type: 'response.failed',
                  response: {
                    id: 'r',
                    status: 'failed',
                    error: {
                      code: 'subscription_sharing_usage_limit_exceeded',
                      message: 'limit',
                    },
                  },
                },
              ]);
              return true;
            }
            if (next === 'unavailable') {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: {
                    code: 'subscription_sharing_usage_unavailable',
                    message: 'later',
                  },
                }),
              );
              return true;
            }
            if (next === 'admission') {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ detail: 'direct permission missing' }));
              return true;
            }
            return false;
          },
          async (base, seen, browser) => {
            await signInWithChatGPT({
              home,
              open: browser,
              env: {
                CIRCLE_CHATGPT_ISSUER: base,
                CIRCLE_AGENT_HOST_FILE: join(home, 'host-id'),
              },
            });
            const count = () =>
              seen.filter((s) => s.path === '/v1/responses').length;
            const user: Message = { id: 'u', role: 'user', content: 'hi' };
            const checkError = async (kind: string) => {
              const before = count();
              plan.push(kind);
              try {
                await gatewayModel(
                  home,
                  base + '/v1',
                  'chatgpt',
                  'gpt-6.1-sol',
                ).complete(ask([user]));
                return {
                  requests: count() - before,
                  message: '',
                  reason: null,
                };
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                  requests: count() - before,
                  message: msg,
                  reason:
                    classifyRecoverableModelPause(msg, httpStatus(err))
                      ?.reason ?? null,
                };
              }
            };
            const http429 = await checkError('limit');
            const streamFailed = await checkError('failed-limit');
            const admission = await checkError('admission');
            const beforeAvail = count();
            plan.push('unavailable');
            const recovered = await gatewayModel(
              home,
              base + '/v1',
              'chatgpt',
              'gpt-6.1-sol',
            ).complete(ask([user]));
            return {
              http429,
              streamFailed,
              admission,
              unavailable: {
                requests: count() - beforeAvail,
                content: recovered.message.content,
              },
            };
          },
        );
      });

    case 'recovery_budget_exhausted':
      return withScratch('circle-row-recovery-', (home) =>
        withJsonServer(
          (_seen, res) => {
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                error: { message: 'synthetic temporary failure' },
              }),
            );
          },
          async (base, seen) => {
            const recovery = new RecoveryBudget(2);
            const model = gatewayModel(home, base + '/v1', 'openai', 'gateway');
            try {
              await model.complete(
                ask([{ id: 'u', role: 'user', content: 'hi' }], { recovery }),
              );
              return { rejected: false };
            } catch (err) {
              return {
                rejected: err instanceof RetriesExhausted,
                retries: err instanceof RetriesExhausted ? err.retries : null,
                message: err instanceof Error ? err.message : String(err),
                passesAtDefined: passesAt(err) !== undefined,
                requests: seen.length,
                recoveryUsed: recovery.used,
              };
            }
          },
        ),
      );

    case 'fold_reminders': {
      const protocol = spec.protocol as 'anthropic' | 'openai';
      return withScratch('circle-row-fold-', (home) =>
        withJsonServer(
          (_seen, res) => {
            if (protocol === 'anthropic') anthropicOk(res);
            else openaiOk(res);
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              protocol === 'anthropic' ? base : base + '/v1',
              protocol,
              'gateway',
            );
            const messages: Message[] =
              protocol === 'anthropic'
                ? [
                    { id: 'u1', role: 'user', content: 'fix bug' },
                    {
                      id: 'hc',
                      role: 'user',
                      content:
                        '<system-reminder data-source="circle-hooks">context</system-reminder>',
                      internal: 'hook_context',
                    },
                    {
                      id: 'a1',
                      role: 'assistant',
                      content: '',
                      tool_calls: [
                        {
                          id: 'c1',
                          name: 'read_file',
                          args: { file_path: 'a.ts' },
                        },
                        {
                          id: 'c2',
                          name: 'read_file',
                          args: { file_path: 'b.ts' },
                        },
                      ],
                    },
                    {
                      id: 't1',
                      role: 'tool',
                      tool_call_id: 'c1',
                      content: 'const x = 1;',
                    },
                    {
                      id: 't2',
                      role: 'tool',
                      tool_call_id: 'c2',
                      content: 'const y = 2;',
                      status: 'error',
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
                  ]
                : [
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
                        {
                          id: 'c1',
                          name: 'read_file',
                          args: { file_path: 'a.ts' },
                        },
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
                      content:
                        '<system-reminder>\nstop repeating\n</system-reminder>',
                      internal: 'model-retry',
                    },
                  ];
            await model.complete(ask(messages));
            const sent = seen[0]!.json.messages as {
              role: string;
              content: unknown;
            }[];
            if (protocol === 'anthropic') {
              const last = sent[2]!.content as {
                type: string;
                content?: string;
                is_error?: boolean;
              }[];
              return {
                roles: sent.map((m) => m.role),
                firstTexts: (sent[0]!.content as { text?: string }[]).map(
                  (b) => b.text,
                ),
                lastTypes: last.map((b) => b.type),
                lastContents: last.map((b) => b.content),
                lastError: last[1]!.is_error ?? false,
              };
            }
            const users = sent.filter((m) => m.role === 'user');
            const tool = sent.find((m) => m.role === 'tool');
            return {
              userCount: users.length,
              userContent: users[0]!.content,
              toolContent: tool?.content,
            };
          },
        ),
      );
    }

    case 'job_notice_folding': {
      const protocol = spec.protocol as 'anthropic' | 'openai';
      return withScratch('circle-row-job-', (home) =>
        withJsonServer(
          (_seen, res) => {
            if (protocol === 'anthropic') anthropicOk(res);
            else openaiOk(res);
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              protocol === 'anthropic' ? base : base + '/v1',
              protocol,
              'gateway',
            );
            const notice =
              '<system-reminder data-source="circle-jobs">\nj1 · shell · done, exit 0\n\nThis is a background-job notice.\n</system-reminder>';
            const loop =
              '<system-reminder data-source="loop-guard">note</system-reminder>';
            const jn: Message = {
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
            const worked: Message[] = [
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
              {
                id: 't1',
                role: 'tool',
                tool_call_id: 'c1',
                content: 'const x = 1;',
              },
              {
                id: 't2',
                role: 'tool',
                tool_call_id: 'c2',
                content: 'const y = 2;',
              },
            ];
            await model.complete(
              ask([
                ...worked,
                jn,
                {
                  id: 'lg',
                  role: 'user',
                  content: loop,
                  internal: 'loop-guard',
                },
              ]),
            );
            const withReceipt = commandExecutionModelContent(jn);
            const afterTool = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            await model.complete(
              ask([
                ...worked,
                { id: 'a2', role: 'assistant', content: 'fixed' },
                { ...jn, commandExecutions: undefined },
              ]),
            );
            const afterAssistant = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            if (protocol === 'anthropic') {
              const toolBlocks = afterTool[2]!.content as {
                content?: string;
              }[];
              return {
                afterToolRoles: afterTool.map((m) => m.role),
                secondToolExact:
                  toolBlocks[1]!.content ===
                  ['const y = 2;', withReceipt, loop].join('\n\n'),
                afterAssistantLastRole: afterAssistant.at(-1)!.role,
              };
            }
            const img = 'iVBORw0KGgo=';
            await model.complete(
              ask([
                ...worked.slice(0, 3),
                {
                  ...worked[3]!,
                  content: 'a picture',
                  attachments: [
                    {
                      kind: 'image',
                      mime_type: 'image/png',
                      filename: 'a.png',
                      data: img,
                      sha256: createHash('sha256')
                        .update(Buffer.from(img, 'base64'))
                        .digest('hex'),
                    },
                  ],
                },
                { ...jn, commandExecutions: undefined },
              ]),
            );
            const withPic = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            return {
              afterToolRoles: afterTool.map((m) => m.role),
              secondToolExact:
                afterTool[4]!.content ===
                ['const y = 2;', withReceipt, loop].join('\n\n'),
              picRoles: withPic.map((m) => m.role),
              picToolExact:
                withPic[4]!.content === ['a picture', notice].join('\n\n'),
              afterAssistantLastRole: afterAssistant.at(-1)!.role,
              afterAssistantLastContent: afterAssistant.at(-1)!.content,
            };
          },
        ),
      );
    }

    case 'failed_tool_prefix':
      return withScratch('circle-row-fail-prefix-', (home) =>
        withJsonServer(
          (seen, res) => {
            if (seen.url !== '/v1/chat/completions') anthropicOk(res);
            else openaiOk(res);
          },
          async (base, seen) => {
            const failed: [string, string][] = [
              ['two tests failed\nExit code: 1', 'Failed (exit code 1)\n'],
              ['not run: needs --yolo or approval', 'Failed\n'],
              [
                'Exit code: 3\nCommand ended: timeout\nExit code: none',
                'Failed\n',
              ],
              [
                'crashed\nExit code: -1073741819\n\nHook output (lint):\nlook again',
                'Failed (exit code -1073741819)\n',
              ],
              ['Failed (exit code 2)\nno such file\nExit code: 2', ''],
              ['Failed\r\nno such file', ''],
              ['Failed', ''],
              ['Failed to connect', 'Failed\n'],
            ];
            const passed = 'Failed: 0, passed: 12\nExit code: 0';
            const messages: Message[] = [
              { id: 'u1', role: 'user', content: 'check it' },
              {
                id: 'a1',
                role: 'assistant',
                content: '',
                tool_calls: [...failed, passed].map((_, i) => ({
                  id: `c${i}`,
                  name: 'execute',
                  args: { command: 'npm test' },
                })),
              },
              ...[...failed.map(([stored]) => stored), passed].map(
                (content, i): Message => ({
                  id: `t${i}`,
                  role: 'tool',
                  tool_call_id: `c${i}`,
                  content,
                  status: i < failed.length ? 'error' : 'success',
                }),
              ),
            ];
            const kept = structuredClone(messages);
            const chat = gatewayModel(home, base + '/v1', 'openai', 'gateway');
            await chat.complete(ask(messages));
            const sent0 = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            await chat.complete(
              ask([
                ...messages,
                { id: 'a2', role: 'assistant', content: 'fixed' },
                { id: 'u2', role: 'user', content: 'check it again' },
              ]),
            );
            const sent1 = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            await chat.complete(
              ask([...messages.slice(0, 2), { ...messages[2]!, content: '' }]),
            );
            const silent = seen.at(-1)!.json.messages as {
              role: string;
              content: unknown;
            }[];
            const anth = gatewayModel(home, base, 'anthropic', 'gateway');
            await anth.complete(ask(messages));
            const marked = (
              seen.at(-1)!.json.messages as {
                content: { content: string; is_error: boolean }[];
              }[]
            )[2]!.content;
            return {
              chatContentsExact:
                JSON.stringify(
                  sent0.filter((m) => m.role === 'tool').map((m) => m.content),
                ) ===
                JSON.stringify([
                  ...failed.map(([stored, line]) => line + stored),
                  passed,
                ]),
              laterStartsSame:
                JSON.stringify(sent1.slice(0, sent0.length)) ===
                JSON.stringify(sent0),
              emptyErrorContent: silent.at(-1)!.content,
              anthropicUnchangedAndMarked:
                JSON.stringify(marked.map((r) => [r.content, r.is_error])) ===
                JSON.stringify([
                  ...failed.map(([stored]) => [stored, true]),
                  [passed, false],
                ]),
              historyUnchanged:
                JSON.stringify(messages) === JSON.stringify(kept),
            };
          },
        ),
      );

    case 'gemini_thought_signature':
      return withScratch('circle-row-gem-sig-', (home) =>
        withJsonServer(
          (seen, res) => {
            if (seen.json.model === 'first-step') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              sse(res, {
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: 'assistant',
                      tool_calls: [
                        {
                          extra_content: {
                            google: { thought_signature: 'SIG_A' },
                          },
                          function: {
                            name: 'read_file',
                            arguments: '{"file_path":"one.txt"}',
                          },
                          id: 'call_one',
                          type: 'function',
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              });
              res.end('data: [DONE]\n\n');
              return;
            }
            openaiOk(res);
          },
          async (base, seen) => {
            const firstModel = gatewayModel(
              home,
              base + '/v1',
              'openai',
              'first-step',
            );
            const user: Message = { id: 'u', role: 'user', content: 'read' };
            const step = (await firstModel.complete(ask([user]))).message;
            const history: Message[] = [
              user,
              step,
              {
                id: 'r',
                role: 'tool',
                tool_call_id: 'call_one',
                content: 'first',
              },
              { id: 'again', role: 'user', content: 'again' },
            ];
            const callOf = (body: JsonRecord) =>
              (
                (body.messages as JsonRecord[]).find(
                  (m) => m.role === 'assistant',
                )?.tool_calls as JsonRecord[] | undefined
              )?.[0];
            // Same endpoint + same model
            await firstModel.complete(ask(history));
            const same = callOf(seen.at(-1)!.json);
            // Same endpoint + different model
            await gatewayModel(
              home,
              base + '/v1',
              'openai',
              'gemini-3.5-flash',
            ).complete(ask(history));
            const otherModel = callOf(seen.at(-1)!.json);
            // Different endpoint + same model
            let otherBaseCall: JsonRecord | undefined;
            await withJsonServer(
              (_s, res) => openaiOk(res),
              async (otherBase, otherSeen) => {
                await gatewayModel(
                  home,
                  otherBase + '/v1',
                  'openai',
                  'first-step',
                ).complete(ask(history));
                otherBaseCall = callOf(otherSeen[0]!.json);
              },
            );
            return {
              storedSig:
                (
                  step.tool_calls?.[0]?.extra_content as {
                    google?: { thought_signature?: string };
                  }
                )?.google?.thought_signature ?? null,
              sameHasSig:
                (
                  same?.extra_content as {
                    google?: { thought_signature?: string };
                  }
                )?.google?.thought_signature ?? null,
              otherModelHasExtra: 'extra_content' in (otherModel ?? {}),
              otherBaseHasExtra: 'extra_content' in (otherBaseCall ?? {}),
            };
          },
        ),
      );

    case 'gemini_unsigned_retry':
      return withScratch('circle-row-gem-unsigned-', (home) =>
        withJsonServer(
          (seen, res) => {
            const msgs = seen.json.messages as {
              tool_calls?: {
                extra_content?: { google?: { thought_signature?: string } };
              }[];
            }[];
            const missing = msgs.some(
              (m) =>
                m.tool_calls?.length &&
                !m.tool_calls[0]?.extra_content?.google?.thought_signature,
            );
            if (missing) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: {
                    message: 'Function call is missing a thought_signature',
                  },
                }),
              );
              return;
            }
            openaiOk(res);
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              base + '/v1',
              'openai',
              'gemini-3-pro',
            );
            const messages: Message[] = [
              { id: 'u', role: 'user', content: 'read' },
              {
                id: 'a',
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'one',
                    name: 'read_file',
                    args: { file_path: 'one.txt' },
                  },
                  {
                    id: 'two',
                    name: 'read_file',
                    args: { file_path: 'two.txt' },
                  },
                ],
              },
              { id: 'r1', role: 'tool', tool_call_id: 'one', content: 'first' },
              {
                id: 'r2',
                role: 'tool',
                tool_call_id: 'two',
                content: 'second',
              },
            ];
            const notices: string[] = [];
            const first = await model.complete(
              ask(messages, {
                notice: (ev) => notices.push(String(ev.event)),
              }),
            );
            await model.complete(ask(messages));
            const callsAt = (i: number) =>
              (seen[i]!.json.messages as JsonRecord[]).find(
                (m) => m.tool_calls,
              )!.tool_calls as JsonRecord[];
            return {
              content: first.message.content,
              requests: seen.length,
              notices,
              firstAttemptHasExtra: 'extra_content' in callsAt(0)[0]!,
              retrySig:
                (
                  callsAt(1)[0]!.extra_content as {
                    google?: { thought_signature?: string };
                  }
                )?.google?.thought_signature ?? null,
              secondCallHasExtra: 'extra_content' in callsAt(1)[1]!,
            };
          },
        ),
      );

    case 'gemini_refuse_extra_content': {
      let count = 0;
      return withScratch('circle-row-gem-extra-', (home) =>
        withJsonServer(
          (seen, res) => {
            count++;
            const msgs = seen.json.messages as {
              tool_calls?: JsonRecord[];
            }[];
            if (
              msgs.some((m) => m.tool_calls?.some((c) => 'extra_content' in c))
            ) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: {
                    message:
                      'Invalid JSON payload received. Unknown name "extra_content" at \'messages[2].tool_calls[0]\': Cannot find field.',
                  },
                }),
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            sse(res, {
              choices: [
                {
                  index: 0,
                  delta:
                    count === 1
                      ? {
                          tool_calls: [
                            {
                              extra_content: { relay: { trace: 'T' } },
                              function: {
                                name: 'read_file',
                                arguments: '{"file_path":"one.txt"}',
                              },
                              id: 'one',
                              type: 'function',
                            },
                          ],
                        }
                      : { content: 'ok' },
                  finish_reason: count === 1 ? 'tool_calls' : 'stop',
                },
              ],
            });
            res.end('data: [DONE]\n\n');
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              base + '/v1',
              'openai',
              'gemini-3-pro',
            );
            const user: Message = { id: 'u', role: 'user', content: 'read' };
            const step = (await model.complete(ask([user]))).message;
            const history: Message[] = [
              user,
              step,
              { id: 'r', role: 'tool', tool_call_id: 'one', content: 'first' },
            ];
            const r1 = await model.complete(ask(history));
            const r2 = await model.complete(ask(history));
            return {
              storedExtra: step.tool_calls?.[0]?.extra_content,
              answers: [r1.message.content, r2.message.content],
              requests: seen.length,
            };
          },
        ),
      );
    }

    case 'gemini_refuse_both':
      return withScratch('circle-row-gem-both-', (home) =>
        withJsonServer(
          (seen, res) => {
            const sent = JSON.stringify(seen.json.messages);
            const refused = ['extra_content', 'reasoning_content'].find((n) =>
              sent.includes(n),
            );
            if (refused) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  error: { message: `unknown field ${refused}` },
                }),
              );
              return;
            }
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            sse(res, {
              choices: [
                {
                  index: 0,
                  delta: {
                    reasoning_content: 'read it first',
                    tool_calls: [
                      {
                        extra_content: { relay: { trace: 'T' } },
                        function: { name: 'read_file', arguments: '{}' },
                        id: 'one',
                        type: 'function',
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            });
            res.end('data: [DONE]\n\n');
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              base + '/v1',
              'openai',
              'gemini-3-pro',
            );
            const user: Message = { id: 'u', role: 'user', content: 'read' };
            const { message } = await model.complete(ask([user]));
            const history: Message[] = [
              user,
              message,
              { id: 'r', role: 'tool', tool_call_id: 'one', content: 'first' },
            ];
            await model.complete(ask(history));
            const afterFirst = seen.length;
            await model.complete(ask(history));
            return { afterFirst, afterSecond: seen.length };
          },
        ),
      );

    case 'gemini_indexless_streams':
      return withScratch('circle-row-gem-idx-', (home) => {
        const streams: unknown[][] = [
          [
            {
              tool_calls: [
                {
                  id: '',
                  function: {
                    name: 'read_file',
                    arguments: '{"file_path":"a"}',
                  },
                },
              ],
            },
            {
              tool_calls: [
                {
                  id: '',
                  function: {
                    name: 'read_file',
                    arguments: '{"file_path":"b"}',
                  },
                },
              ],
            },
          ],
          [
            {
              tool_calls: [
                {
                  index: 0,
                  id: 'a',
                  function: { name: 'read_file', arguments: '{"file_p' },
                },
              ],
            },
            { tool_calls: [{ function: { arguments: 'ath":"x"}' } }] },
          ],
          [
            {
              tool_calls: [
                {
                  id: 's',
                  extra_content: { google: { thought_signature: 'S' } },
                  function: { name: 'read_file', arguments: '{"file_path":' },
                },
              ],
            },
            {
              tool_calls: [
                {
                  id: 's',
                  extra_content: { google: {}, other: 1 },
                  function: { arguments: '"x"}' },
                },
              ],
            },
          ],
          [
            {
              tool_calls: [
                {
                  extra_content: { google: { thought_signature: 'SIG_B' } },
                  function: { arguments: '{"file_path":' },
                },
              ],
            },
            {
              tool_calls: [
                {
                  function: { name: 'read_file', arguments: '"one.txt"}' },
                  id: 'call_one',
                  type: 'function',
                },
              ],
            },
            {
              tool_calls: [{ function: { arguments: '{"file_path":' } }],
            },
            {
              tool_calls: [
                {
                  function: { name: 'read_file', arguments: '"two.txt"}' },
                  id: 'call_two',
                  type: 'function',
                },
              ],
            },
          ],
        ];
        let next = 0;
        return withJsonServer(
          (_seen, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (const delta of streams[next++]!)
              sse(res, { choices: [{ index: 0, delta }] });
            sse(res, {
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            });
            res.end('data: [DONE]\n\n');
          },
          async (base) => {
            const model = gatewayModel(
              home,
              base + '/v1',
              'openai',
              'gemini-3-pro',
            );
            const calls = async () =>
              (
                await model.complete(
                  ask([{ id: 'u', role: 'user', content: 'read' }]),
                )
              ).message.tool_calls!;
            const emptyIds = (await calls()).map((c) => [c.name, c.raw_args]);
            const continued = await calls();
            const merged = await calls();
            const sigFirst = (await calls()).map((c) => ({
              id: c.id,
              args: c.args,
              hasExtra: 'extra_content' in c,
            }));
            return { emptyIds, continued, merged, sigFirst };
          },
        );
      });

    case 'empty_history_content':
      return withScratch('circle-row-empty-', (home) =>
        withJsonServer(
          (seen, res) => {
            if (seen.path === '/v1/chat/completions') openaiOk(res);
            else anthropicOk(res);
          },
          async (base, seen) => {
            const messages: Message[] = [
              {
                id: 'u1',
                role: 'user',
                content: 'inspect synthetic workspace',
              },
              {
                id: 'a1',
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'call1', name: 'synthetic_tool', args: {} }],
              },
              { id: 't1', role: 'tool', content: '', tool_call_id: 'call1' },
              { id: 'u-empty', role: 'user', content: '' },
              {
                id: 'a2',
                role: 'assistant',
                content: ' \n',
                thinking: 'stopped private reasoning',
                interrupted: true,
              },
              { id: 'u2', role: 'user', content: 'continue' },
            ];
            const original = structuredClone(messages);
            await gatewayModel(
              home,
              base + '/v1',
              'openai',
              'qwen-max',
            ).complete(ask(messages));
            const openaiBody = seen.at(-1)!.json;
            await gatewayModel(home, base, 'anthropic', 'gateway').complete(
              ask(messages),
            );
            const anthropicBody = seen.at(-1)!.json;
            const anthMsgs = anthropicBody.messages as {
              role: string;
              content: { type: string }[];
            }[];
            return {
              openaiRows: (
                openaiBody.messages as { role: string; content: unknown }[]
              ).map((m) => [m.role, m.content]),
              anthropicRoles: anthMsgs.map((m) => m.role),
              anthropicLastTypes: anthMsgs[2]!.content.map((b) => b.type),
              noPrivateReasoning:
                !JSON.stringify(openaiBody).includes(
                  'stopped private reasoning',
                ) &&
                !JSON.stringify(anthropicBody).includes(
                  'stopped private reasoning',
                ),
              historyUnchanged:
                JSON.stringify(messages) === JSON.stringify(original),
            };
          },
        ),
      );

    case 'inband_retry_after_20m': {
      let now = 0;
      let attempts = 0;
      const guard = new ModelGuard(() => false, {
        wait: async (ms) => {
          now += ms;
        },
        now: () => now,
      });
      const result = await guard.execute(
        ask([{ id: 'user', role: 'user', content: 'hello' }]),
        async (current) => {
          if (++attempts > 2) return answer('whole');
          current.token('half an ans');
          now += 20 * 60_000;
          throw new OpenAI.APIError(
            undefined,
            {
              code: 'INTERNAL',
              message:
                'h2 protocol error: error reading a body from connection',
            },
            undefined,
            undefined,
          );
        },
      );
      return { content: result.message.content, attempts };
    }

    case 'network_error_codes': {
      const codes = spec.codes as string[];
      return Object.fromEntries(
        codes.map((code) => [
          code,
          errorKind(
            new TypeError('terminated', {
              cause: Object.assign(new Error('net'), { code }),
            }),
          ) ?? null,
        ]),
      );
    }

    case 'workflow_outage_patience': {
      const minutes = (n: number) => n * 60_000;
      const lostNetwork = () =>
        new OpenAI.APIConnectionError({
          cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
        });
      const outage = async (
        failure: () => Error,
        upAt: number,
        options: {
          unattended?: boolean;
          patienceMs?: number;
          answersOthers?: boolean;
          begins?: boolean;
          recovery?: RecoveryBudget;
        } = {},
      ) => {
        let clock = 0;
        const sends: number[] = [];
        const service = `svc-${Math.random()}`;
        const opts = {
          service,
          now: () => clock,
          random: () => 0.5,
          patienceMs: options.patienceMs,
          wait: async (ms: number) => {
            clock += ms;
          },
        };
        const other = new ModelGuard(() => false, opts);
        const outcome = await new ModelGuard(() => false, opts)
          .execute(
            {
              ...ask([{ id: 'user', role: 'user', content: 'hello' }]),
              unattended: options.unattended ?? true,
              recovery: options.recovery,
            },
            async (sent) => {
              sends.push(clock);
              if (clock >= upAt) return answer('answered');
              if (options.answersOthers) {
                clock++;
                await other.execute(
                  ask([{ id: 'o', role: 'user', content: 'hi' }]),
                  async () => answer('another'),
                );
              }
              if (options.begins) sent.token('The answer be');
              throw failure();
            },
          )
          .then(
            (r) => String(r.message.content),
            (err: unknown) =>
              err instanceof RetriesExhausted
                ? 'gave up'
                : err instanceof Error
                  ? err.message
                  : 'error',
          );
        return { outcome, sends: sends.length, last: sends.at(-1)! };
      };
      const transient = await Promise.all(
        [
          () => makeHttpError(429, 'too many requests'),
          () => makeHttpError(503, 'the service is overloaded'),
          () => makeHttpError(529, 'overloaded'),
          () => makeHttpError(500, 'internal error'),
          lostNetwork,
        ].map(async (f) => {
          const w = await outage(f, minutes(90));
          const u = await outage(f, minutes(90), { unattended: false });
          return {
            waitedOk: w.outcome === 'answered' && w.sends < 220,
            usualGaveUpFast: u.outcome === 'gave up' && u.last <= minutes(10),
          };
        }),
      );
      const overPatience = await outage(lostNetwork, minutes(180));
      const nonRetrySends = await Promise.all(
        [
          () => makeHttpError(402, 'payment required'),
          () => makeHttpError(429, 'You exceeded your current quota'),
          () => makeHttpError(401, 'incorrect API key'),
        ].map(async (f) => (await outage(f, minutes(180))).sends),
      );
      const alone500 = await outage(
        () => makeHttpError(500, 'internal error'),
        minutes(90),
        { answersOthers: true },
      );
      const recovery = new RecoveryBudget(2);
      const recovered = await outage(lostNetwork, minutes(60), { recovery });
      return {
        allTransientWaitedAndUsualGaveUp: transient.every(
          (r) => r.waitedOk && r.usualGaveUpFast,
        ),
        defaultPatienceAround120m:
          overPatience.outcome === 'gave up' &&
          overPatience.last > minutes(115) &&
          overPatience.last <= minutes(125),
        nonRetrySends,
        alone500GaveUp:
          alone500.outcome === 'gave up' && alone500.last <= minutes(10),
        recoveryOutcome: recovered.outcome,
        recoveryUsed: recovery.used,
      };
    }

    case 'anthropic_streaming_stall': {
      let calls = 0;
      const timers = new Set<ReturnType<typeof setInterval>>();
      try {
        return await withScratch('circle-row-stall-', (home) =>
          withServer(
            (_req, res) => {
              calls++;
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              sse(
                res,
                {
                  type: 'message_start',
                  message: {
                    id: 'msg',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude-test',
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 0 },
                  },
                },
                'message_start',
              );
              sse(
                res,
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: {
                    type: 'tool_use',
                    id: 'call',
                    name: 'write_file',
                    input: {},
                  },
                },
                'content_block_start',
              );
              const pieces = [
                '{"file_path": "a.txt", "content": "',
                ...Array<string>(10).fill('x'),
                '"}',
              ];
              let at = 0;
              const timer = setInterval(() => {
                if (res.writableEnded || res.destroyed) {
                  clearInterval(timer);
                  timers.delete(timer);
                  return;
                }
                sse(
                  res,
                  {
                    type: 'content_block_delta',
                    index: 0,
                    delta: {
                      type: 'input_json_delta',
                      partial_json: pieces[at++],
                    },
                  },
                  'content_block_delta',
                );
                if (at < pieces.length) return;
                clearInterval(timer);
                timers.delete(timer);
                sse(
                  res,
                  { type: 'content_block_stop', index: 0 },
                  'content_block_stop',
                );
                sse(
                  res,
                  {
                    type: 'message_delta',
                    delta: { stop_reason: 'tool_use', stop_sequence: null },
                    usage: { output_tokens: 20 },
                  },
                  'message_delta',
                );
                sse(res, { type: 'message_stop' }, 'message_stop');
                res.end();
              }, 50);
              timers.add(timer);
              res.on('close', () => {
                clearInterval(timer);
                timers.delete(timer);
              });
            },
            async (base) => {
              const model = gatewayModel(
                home,
                base,
                'anthropic',
                'claude-test',
                { wait: async () => {}, stallMs: 300 },
                'fake-key',
              );
              const result = await model.complete(
                ask([{ id: 'u', role: 'user', content: 'write' }]),
              );
              return { requests: calls, toolCalls: result.message.tool_calls };
            },
          ),
        );
      } finally {
        for (const t of timers) clearInterval(t);
      }
    }

    case 'bailian_stream_thinking_search': {
      const source = {
        url: 'https://example.org/news',
        title: 'News',
        snippet: 'A verified search snippet.',
      };
      const block = (index: number, content_block: unknown, text?: string) => [
        { type: 'content_block_start', index, content_block },
        ...(text
          ? [
              {
                type: 'content_block_delta',
                index,
                delta: { type: 'text_delta', text },
              },
            ]
          : []),
        { type: 'content_block_stop', index },
      ];
      const empty = { type: 'text', text: '' };
      const events = [
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        ...block(0, empty, 'The user wants me to search.'),
        ...block(1, { type: 'server_tool_use', name: 'web_search', id: 'one' }),
        ...block(2, {
          type: 'web_search_tool_result',
          tool_use_id: 'one',
          content: [{ type: 'web_search_result', ...source }],
        }),
        ...block(3, empty, 'Now I have it.'),
        ...block(4, empty, 'The answer.'),
        { type: 'message_stop' },
      ];
      const conn = (
        baseUrl: string,
        model: string,
      ): NativeSearchConnection => ({
        baseUrl,
        model,
        protocol: 'anthropic',
        apiKey: 'synthetic-test-key',
      });
      const streamed = await nativeWebSearch(
        conn('https://dashscope.aliyuncs.com/apps/anthropic', 'qwen3.8-flash'),
        'query',
        2,
        AbortSignal.timeout(5000),
        streamingFetch(events),
      );
      const answerJson = {
        content: [
          { type: 'server_tool_use', name: 'web_search', id: 'one' },
          {
            type: 'web_search_tool_result',
            tool_use_id: 'one',
            content: [{ type: 'web_search_result', ...source }],
          },
        ],
      };
      const thinkingSent: unknown[] = [];
      const retried = await nativeWebSearch(
        conn('https://dashscope.aliyuncs.com/apps/anthropic', 'must-think'),
        'query',
        2,
        AbortSignal.timeout(5000),
        async (_url, init) => {
          const { thinking } = JSON.parse(String(init?.body)) as {
            thinking?: unknown;
          };
          thinkingSent.push(thinking ?? null);
          return thinking
            ? bailianError(
                400,
                'InvalidParameter',
                '<400> InternalError.Algo.InvalidParameter: The value of the enable_thinking parameter is restricted to True.',
              )
            : Response.json(answerJson);
        },
      );
      return {
        executed: streamed.executed,
        summary: streamed.summary,
        retriedExecuted: retried.executed,
        thinkingSent,
      };
    }

    case 'opencode_routing':
      return withScratch('circle-row-opencode-', (home) => {
        const key = 'oc-synthetic-key';
        const rows = [
          ['glm-5.4', 'chat-completions', '/openai/v1'],
          ['gpt-6-luna', 'responses', '/openai/v1'],
          ['gemini-4-argon', 'interactions', '/google/v1beta'],
          ['minimax-m4', 'messages', '/anthropic/v1'],
        ].map(([id, api, sub]) => ({
          id,
          object: 'model',
          name: id!.toUpperCase(),
          type: 'chat',
          modalities: { input: ['text'], output: ['text'] },
          capabilities: {
            tools: { supported: true },
            reasoning: { supported: true },
          },
          limit: { context: 1_000_000, output: 131_072 },
          cost: { text: { input: { price: 1 }, output: { price: 2 } } },
          api: {
            [api!]: { base_url: `https://opencode.ai/inference/go${sub}` },
          },
          recommended_api: api,
          go: { training: false, limited_regions: false },
        }));
        return withJsonServer(
          (seen, res) => {
            if (seen.method === 'GET' && seen.path === '/v1/models') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ data: rows }));
              return;
            }
            if (seen.path === '/anthropic/v1/messages') anthropicOk(res, 'hi');
            else if (seen.path === '/openai/v1/responses')
              responsesStream(res, responsesText('hi'));
            else openaiOk(res, 'hi');
          },
          async (base, seen) => {
            saveCredentials({ api_key: key }, home);
            const catalog = new ModelCatalog(home);
            await catalog.openCode.read(base, key);
            const out: Record<string, JsonRecord> = {};
            for (const id of [
              'glm-5.4',
              'gpt-6-luna',
              'gemini-4-argon',
              'minimax-m4',
            ]) {
              const settings = defaultSettings();
              settings.initialized = true;
              settings.auth = {
                ...settings.auth,
                provider: 'opencode-go',
                protocol: 'opencode',
                base_url: base,
                model: id,
              };
              const model = new GatewayModel(
                settings,
                home,
                undefined,
                { wait: async () => {} },
                catalog,
              );
              await model.complete(
                ask([{ id: 'u', role: 'user', content: 'hello' }], {
                  cacheKey: 'circle-1',
                }),
              );
              const call = seen.at(-1)!;
              out[id] = {
                path: call.path,
                session: header(call.headers['x-opencode-session']),
                userAgentMatches:
                  header(call.headers['user-agent']) === `circle/${VERSION}`,
                authorization: header(call.headers.authorization),
                hasApiKeyHeader: 'x-api-key' in call.headers,
              };
            }
            return out;
          },
        );
      });

    case 'minimax_thinking_switch':
      return withScratch('circle-row-minimax-', (home) => {
        const catalog = new ModelCatalog(home);
        const factsFor = (
          protocol: 'anthropic' | 'openai',
          base_url: string,
          model: string,
        ) => {
          const settings = defaultSettings();
          settings.auth = { ...settings.auth, protocol, base_url };
          const facts = catalog.facts(model, settings);
          return {
            thinkingSwitch: facts.thinkingSwitch ?? null,
            effortLevels: facts.effortLevels ?? null,
            canDisableThinking: facts.canDisableThinking ?? null,
          };
        };
        return {
          cn: factsFor(
            'anthropic',
            'https://api.minimax.cn/anthropic',
            'MiniMax-M3',
          ),
          io: factsFor(
            'anthropic',
            'https://api.minimax.io/anthropic',
            'MiniMax-M3',
          ),
          openai: factsFor('openai', 'https://api.minimax.cn/v1', 'MiniMax-M3'),
          dashscope: factsFor(
            'anthropic',
            'https://dashscope.aliyuncs.com/apps/anthropic',
            'qwen3.7-plus',
          ),
        };
      });

    case 'missing_reasoning_retry': {
      const protocol = spec.protocol as 'openai' | 'responses' | 'anthropic';
      const theirs = 'another models private thought';
      const refusal =
        protocol === 'openai'
          ? 'The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 1)'
          : protocol === 'anthropic'
            ? 'The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: 1)'
            : 'The `reasoning_text` in the thinking mode must be passed back to the API. (request_id: 1)';
      const extractSteps = (body: JsonRecord): (string | null)[] => {
        if (protocol === 'openai')
          return (body.messages as JsonRecord[])
            .filter((m) => m.role === 'assistant' && m.tool_calls)
            .map((m) =>
              typeof m.reasoning_content === 'string'
                ? m.reasoning_content
                : null,
            );
        if (protocol === 'anthropic')
          return (body.messages as JsonRecord[])
            .filter(
              (m) =>
                m.role === 'assistant' &&
                (m.content as JsonRecord[]).some((b) => b.type === 'tool_use'),
            )
            .map((m) => {
              const block = (m.content as JsonRecord[]).find(
                (b) => b.type === 'thinking',
              );
              return typeof block?.thinking === 'string'
                ? block.thinking
                : null;
            });
        const inputItems = body.input as JsonRecord[];
        return inputItems.flatMap((item, i) => {
          const prev = inputItems[i - 1];
          return item.type !== 'function_call'
            ? []
            : [
                prev?.type === 'reasoning'
                  ? String((prev.content as { text?: string }[])[0]?.text ?? '')
                  : null,
              ];
        });
      };
      return withScratch('circle-row-miss-reason-', (home) =>
        withJsonServer(
          (seen, res) => {
            if (extractSteps(seen.json).some((t) => !t)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: { message: refusal } }));
              return;
            }
            if (protocol === 'openai') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              sse(res, {
                choices: [
                  {
                    index: 0,
                    delta: { reasoning_content: 'thought 2' },
                    finish_reason: null,
                  },
                ],
              });
              sse(res, {
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_2',
                          type: 'function',
                          function: { name: 'read_file', arguments: '{}' },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              });
              res.end('data: [DONE]\n\n');
              return;
            }
            if (protocol === 'anthropic') {
              res.writeHead(200, { 'Content-Type': 'text/event-stream' });
              sse(
                res,
                {
                  type: 'message_start',
                  message: {
                    id: 'm',
                    type: 'message',
                    role: 'assistant',
                    model: 'gateway',
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 0 },
                  },
                },
                'message_start',
              );
              sse(
                res,
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: {
                    type: 'thinking',
                    thinking: '',
                    signature: 'sig',
                  },
                },
                'content_block_start',
              );
              sse(
                res,
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'thinking_delta', thinking: 'thought 2' },
                },
                'content_block_delta',
              );
              sse(
                res,
                { type: 'content_block_stop', index: 0 },
                'content_block_stop',
              );
              sse(
                res,
                {
                  type: 'content_block_start',
                  index: 1,
                  content_block: {
                    type: 'tool_use',
                    id: 'call_2',
                    name: 'read_file',
                    input: {},
                  },
                },
                'content_block_start',
              );
              sse(
                res,
                { type: 'content_block_stop', index: 1 },
                'content_block_stop',
              );
              sse(
                res,
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'tool_use', stop_sequence: null },
                  usage: { output_tokens: 1 },
                },
                'message_delta',
              );
              sse(res, { type: 'message_stop' }, 'message_stop');
              res.end();
              return;
            }
            responsesStream(res, [
              {
                type: 'response.output_item.done',
                output_index: 0,
                item: {
                  type: 'function_call',
                  id: 'fc_2',
                  call_id: 'call_2',
                  name: 'read_file',
                  arguments: '{}',
                },
              },
              responsesCompleted(),
            ]);
          },
          async (base, seen) => {
            const model = gatewayModel(
              home,
              protocol === 'anthropic' ? base : base + '/v1',
              protocol,
              'gateway',
            );
            const history: Message[] = [
              { id: 'u', role: 'user', content: 'hi' },
              {
                id: 'a1',
                role: 'assistant',
                content: '',
                thinking: theirs,
                thinking_scope: 'other-model-scope',
                tool_calls: [{ id: 'call_1', name: 'read_file', args: {} }],
              },
              { id: 't1', role: 'tool', tool_call_id: 'call_1', content: 'ok' },
            ];
            await model.complete(ask(history));
            return {
              requests: seen.length,
              firstAttempt: extractSteps(seen[0]!.json),
              retryAttempt: extractSteps(seen[1]!.json),
              theirsLeaked: JSON.stringify(seen.map((s) => s.json)).includes(
                theirs,
              ),
            };
          },
        ),
      );
    }

    case 'model_studio_reasoning_replay': {
      const bodies: JsonRecord[] = [];
      const stubFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as JsonRecord;
        bodies.push(body);
        if (body.model === 'qwen3.6-flash' && 'preserve_thinking' in body) {
          return new Response(
            JSON.stringify({
              error: { message: 'Unknown parameter: preserve_thinking' },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const idx = bodies.length;
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thought ${idx}` }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `answer ${idx}` }, finish_reason: 'stop' }] })}\n\n` +
            `data: [DONE]\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      };
      const replayedOf = (body: JsonRecord) =>
        (body.messages as JsonRecord[])
          .filter((m) => m.role === 'assistant')
          .map((m) => m.reasoning_content ?? null);
      return withFetch(stubFetch, () =>
        withScratch('circle-row-studio-', async (home) => {
          const runPair = async (base: string, modelName: string) => {
            const model = gatewayModel(
              home,
              base,
              'openai',
              modelName,
              { wait: async () => {} },
              'fixture',
            );
            const first = await model.complete(
              ask([{ id: 'u', role: 'user', content: 'hello' }]),
            );
            await model.complete(
              ask([
                { id: 'u', role: 'user', content: 'hello' },
                first.message,
                { id: 'n', role: 'user', content: 'and then?' },
              ]),
            );
            return { model, body: bodies.at(-1)! };
          };
          const studio = await runPair(
            'https://dashscope.aliyuncs.com/compatible-mode/v1',
            'qwen3.7-plus',
          );
          const relay = await runPair(
            'https://relay.example.com/compatible-mode/v1',
            'qwen3.7-plus',
          );
          const refused = await runPair(
            'https://dashscope.aliyuncs.com/compatible-mode/v1',
            'qwen3.6-flash',
          );
          return {
            studioReplayed: replayedOf(studio.body),
            studioPreserve: studio.body.preserve_thinking ?? null,
            relayIsModelStudio: isModelStudio(
              'https://relay.example.com/compatible-mode/v1',
            ),
            relayReplayed: replayedOf(relay.body),
            relayHasPreserve: 'preserve_thinking' in relay.body,
            refusedHasPreserve: 'preserve_thinking' in refused.body,
            refusedReplayed: replayedOf(refused.body),
            refusedDowngrades: Object.keys(refused.model.downgrades),
          };
        }),
      );
    }

    case 'prune_keeps_text_reasoning': {
      const bodies: JsonRecord[] = [];
      const stubFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as JsonRecord;
        bodies.push(body);
        const idx = bodies.length;
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: `thought ${idx}` }, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `answer ${idx}` }, finish_reason: 'stop' }] })}\n\n` +
            `data: [DONE]\n\n`,
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      };
      return withFetch(stubFetch, () =>
        withScratch('circle-row-prune-', async (home) => {
          const model = gatewayModel(
            home,
            'https://dashscope.aliyuncs.com/compatible-mode/v1',
            'openai',
            'qwen3.8-flash',
            { wait: async () => {} },
            'fixture',
          );
          const messages: Message[] = [];
          for (let step = 0; step < 3; step++) {
            const { message } = await model.complete(
              ask([{ id: 'u', role: 'user', content: 'hello' }, ...messages]),
            );
            const call = {
              id: `call-${step}`,
              name: 'read_file',
              args: { step },
            };
            messages.push(
              { ...message, tool_calls: [call] },
              {
                id: `result-${step}`,
                role: 'tool',
                content: 'x'.repeat(40000),
                tool_call_id: call.id,
                name: call.name,
                status: 'success',
              },
            );
          }
          const state = nextPruneState(messages, emptyContextState(), {
            protectTokens: 10000,
          });
          await model.complete(
            ask([
              { id: 'u', role: 'user', content: 'hello' },
              ...pruneMessages(messages, state),
            ]),
          );
          const lastBody = bodies.at(-1)!;
          return {
            prunedIds: state.prunedIds,
            hasPruneMarker: JSON.stringify(lastBody.messages).includes(
              'older tool output pruned to free context',
            ),
            replayed: (lastBody.messages as JsonRecord[])
              .filter((m) => m.role === 'assistant')
              .map((m) => m.reasoning_content ?? null),
          };
        }),
      );
    }

    case 'responses_affinity':
      return withScratch('circle-row-resp-aff-', (home) => {
        const seenHeaders: {
          session: string | null;
          requestId: string | null;
          turnState: string | null;
          cacheKey: unknown;
        }[] = [];
        return withJsonServer(
          (seen, res) => {
            const given = 'token-' + (seenHeaders.length + 1);
            seenHeaders.push({
              session: header(seen.headers.session_id) ?? null,
              requestId: header(seen.headers['x-client-request-id']) ?? null,
              turnState: header(seen.headers['x-codex-turn-state']) ?? null,
              cacheKey: seen.json.prompt_cache_key ?? null,
            });
            responsesStream(res, responsesText('done'), {
              'x-codex-turn-state': given,
            });
          },
          async (base) => {
            const model = gatewayModel(
              home,
              base + '/v1',
              'responses',
              'gpt-test',
            );
            const send = (cacheKey?: string, turn?: string) =>
              model.complete(
                ask([{ id: 'u', role: 'user', content: 'hello' }], {
                  ...(cacheKey ? { cacheKey } : {}),
                  ...(turn ? { turn } : {}),
                }),
              );
            await send('circle-one', 'turn-1');
            await send('circle-one', 'turn-1');
            await send('circle-one', 'turn-1');
            await send('circle-two', 'turn-1');
            await send('circle-two', 'turn-1');
            await send('circle-one', 'turn-2');
            await send('circle-one', 'turn-2');
            await send('circle-one');
            await send('circle-one', 'turn-2');
            await send('circle-two', 'turn-1');
            await send();
            return seenHeaders;
          },
        );
      });

    case 'responses_failed_tool_prefix':
      return withScratch('circle-row-resp-fail-', (home) =>
        withJsonServer(
          (_seen, res) => responsesStream(res, [responsesCompleted()]),
          async (base, seen) => {
            const results: [string, Message['status']][] = [
              ['two tests failed\nExit code: 1', 'error'],
              ['no such file: a.ts', 'error'],
              ['all passed\nExit code: 0', 'success'],
            ];
            await gatewayModel(
              home,
              base + '/v1',
              'responses',
              'gpt-test',
            ).complete(
              ask([
                { id: 'u1', role: 'user', content: 'check it' },
                {
                  id: 'a1',
                  role: 'assistant',
                  content: '',
                  tool_calls: results.map((_, i) => ({
                    id: `c${i}`,
                    name: 'execute',
                    args: { command: 'npm test' },
                  })),
                },
                ...results.map(([content, status], i): Message => ({
                  id: `t${i}`,
                  role: 'tool',
                  tool_call_id: `c${i}`,
                  content,
                  status,
                })),
              ]),
            );
            return (seen[0]!.json.input as { type?: string; output?: string }[])
              .filter((item) => item.type === 'function_call_output')
              .map((item) => item.output);
          },
        ),
      );

    case 'passes_at': {
      const T = 1_700_000_000_000;
      const lifts = T + 5 * 60 * 60_000;
      const at = (err: unknown) => passesAt(err, T) ?? null;
      return {
        empty_response: at(new ModelCompletionFailure('empty_response')) === T,
        missing_finish: at(new ModelCompletionFailure('missing_finish')) === T,
        output_limit: at(new ModelCompletionFailure('output_limit')) === T,
        http_503: at(makeHttpError(503, 'overloaded')) === T,
        retry_15m:
          at(
            makeHttpError(429, 'too many requests, try again in 15 minutes'),
          ) ===
          T + 900_000,
        plan_with_reset:
          at(new PlanLimitReached('usage limit reached', undefined, lifts)) ===
          lifts,
        network_retries:
          at(
            new RetriesExhausted(
              Object.assign(new Error('Connection error.'), {
                code: 'ECONNRESET',
              }),
              10,
            ),
          ) === T,
        http_401: at(makeHttpError(401, 'invalid api key')),
        http_402: at(makeHttpError(402, 'payment required')),
        http_400: at(makeHttpError(400, 'unknown parameter')),
        plan_no_reset: at(
          new PlanLimitReached('usage limit reached', undefined),
        ),
        filtered: at(new ModelCompletionFailure('filtered')),
        folder_gone: at(new Error('the folder is gone')),
      };
    }

    case 'probe_anthropic_partial_pages':
      return withServer(
        (req, res) => {
          res.setHeader('Content-Type', 'application/json');
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (url.searchParams.has('after_id')) {
            if (url.pathname.startsWith('/failed/')) {
              res.writeHead(503);
              res.end('{"error":"second page unavailable"}');
            } else {
              res.end(
                JSON.stringify({
                  data: [{ id: 'partial-21' }],
                  has_more: true,
                  last_id: 'partial-20',
                }),
              );
            }
            return;
          }
          res.end(
            JSON.stringify({
              data: Array.from({ length: 20 }, (_, i) => ({
                id: `partial-${i + 1}`,
              })),
              has_more: true,
              last_id: 'partial-20',
            }),
          );
        },
        async (base) => {
          const failed = await resolveEndpoint(
            base + '/failed/anthropic',
            'k',
            {
              protocol: 'anthropic',
            },
          );
          const cyclic = await resolveEndpoint(base + '/cycle/anthropic', 'k', {
            protocol: 'anthropic',
          });
          return {
            failed: {
              status: failed.status,
              models: failed.models,
              detail: failed.detail,
            },
            cyclic: {
              status: cyclic.status,
              models: cyclic.models,
              detail: cyclic.detail,
            },
          };
        },
      );

    case 'follow_hub_components': {
      const endpoint = 'http://192.0.2.10:7420/mcp';
      const listed = [
        {
          id: 'bed-manager',
          title: 'Bed manager',
          endpoint: 'http://192.0.2.10:7420/components/bed-manager/mcp',
        },
      ];
      const make = () => {
        const settings = defaultSettings();
        settings.mcpServers = {
          mine: { type: 'stdio', command: 'synthetic-command' },
          [HUB_SERVER]: { type: 'http', url: endpoint },
        };
        return settings;
      };
      const kept = make();
      const added = followHubComponents(kept, endpoint, listed)?.added ?? null;
      const removed = make();
      removeHub(removed);
      const afterRemove =
        followHubComponents(removed, endpoint, listed) ?? null;
      const moved = make();
      moved.mcpServers = {
        ...moved.mcpServers,
        [HUB_SERVER]: { type: 'http', url: 'http://192.0.2.20:7420/mcp' },
      };
      const afterMove = followHubComponents(moved, endpoint, listed) ?? null;
      return {
        keptAdded: added,
        keptComponentKeys: Object.keys(hubComponentEntries(kept)),
        afterRemoveResult: afterRemove,
        afterRemoveKeys: Object.keys(removed.mcpServers),
        afterMoveResult: afterMove,
        afterMoveComponentKeys: Object.keys(hubComponentEntries(moved)),
      };
    }

    case 'probe_discovery_pagination': {
      const openaiArr = await withServer(
        (req, res) => {
          res.setHeader('Content-Type', 'application/json');
          if (req.url === '/models')
            res.end(
              JSON.stringify([{ id: 'one' }, { id: 'two' }, { id: 'one' }]),
            );
          else {
            res.writeHead(404);
            res.end();
          }
        },
        (base) => resolveEndpoint(base, 'test-key', { protocol: 'openai' }),
      );
      const seenAfterIds: (string | null)[] = [];
      const first20 = Array.from({ length: 20 }, (_, i) => ({
        id: `model-${i}`,
      }));
      const anthPaged = await withServer(
        (req, res) => {
          const u = new URL(req.url ?? '/', 'http://127.0.0.1');
          seenAfterIds.push(u.searchParams.get('after_id'));
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify(
              !u.search
                ? { data: first20, has_more: true, last_id: 'cursor /&?' }
                : {
                    data: [{ id: 'model-20' }, first20[0]],
                    has_more: false,
                    last_id: 'model-20',
                  },
            ),
          );
        },
        (base) =>
          resolveEndpoint(base + '/anthropic/v1/', 'key', {
            protocol: 'anthropic',
          }),
      );
      const badModes: Record<string, { status: string; models: string[] }> = {};
      for (const mode of ['http', 'invalid', 'cycle', 'empty', 'missing']) {
        const res = await withServer(
          (req, response) => {
            if (!req.url?.includes('?')) {
              response.setHeader('Content-Type', 'application/json');
              response.end(
                JSON.stringify({
                  data: [{ id: 'first' }],
                  has_more: true,
                  last_id: mode === 'missing' ? undefined : 'first',
                }),
              );
              return;
            }
            if (mode === 'http') {
              response.writeHead(404);
              response.end();
              return;
            }
            response.setHeader('Content-Type', 'application/json');
            if (mode === 'invalid')
              response.end(JSON.stringify({ data: [{ id: 3 }] }));
            else
              response.end(
                JSON.stringify({
                  data: mode === 'empty' ? [] : [{ id: 'first' }],
                  has_more: true,
                  last_id: 'first',
                }),
              );
          },
          (base) => resolveEndpoint(base, 'key', { protocol: 'anthropic' }),
        );
        badModes[mode] = { status: res.status, models: res.models };
      }
      return {
        openaiStatus: openaiArr.status,
        openaiModels: openaiArr.models,
        anthCount: anthPaged.models.length,
        anthLast: anthPaged.models.at(-1),
        anthCursor: seenAfterIds[1] ?? null,
        badModes,
      };
    }

    case 'probe_slow_and_timeout': {
      const slow = await withServer(
        (_req, res) => {
          const timer = setTimeout(() => {
            if (!res.destroyed) {
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ data: [{ id: 'kimi-for-coding' }] }));
            }
          }, 3000);
          res.on('close', () => clearTimeout(timer));
        },
        (base) => resolveEndpoint(base + '/coding/v1', 'key'),
      );
      const seen: string[] = [];
      const silent = await withServer(
        (req) => {
          seen.push(req.url ?? '');
        },
        (base) => resolveEndpoint(base, 'key', { timeout: 200 }),
      );
      return {
        slowStatus: slow.status,
        slowModels: slow.models,
        silentStatus: silent.status,
        silentIsTimeout: /^timeout failure on 127\.0\.0\.1:\d+:/.test(
          silent.detail,
        ),
        silentSeen: seen,
      };
    }

    case 'connection_models_sources':
      return withScratch('circle-row-conn-models-', async (home) => {
        const catalog = new ModelCatalog(home, {
          data: slimCatalog(
            Object.fromEntries(
              PROVIDER_PRESETS.filter((p) => p.catalogId).map((p) => [
                p.catalogId!,
                {
                  api: p.baseUrl,
                  npm: '@ai-sdk/openai-compatible',
                  models: {
                    'catalog-model': {
                      modalities: { input: ['text'], output: ['text'] },
                      limit: { context: 1000 },
                    },
                  },
                },
              ]),
            ),
          ),
        });
        let mismatches = 0;
        for (const provider of PROVIDER_PRESETS) {
          const protocol = provider.protocol ?? 'openai';
          if (protocol === 'opencode') continue;
          const auth: ModelAuth = {
            provider: provider.id,
            protocol,
            base_url:
              provider.baseUrl ||
              (provider.id === 'azure'
                ? 'https://account.example/openai/v1'
                : provider.id === 'foundry-anthropic'
                  ? 'https://account.example/anthropic'
                  : 'http://127.0.0.1:18999/custom'),
            model: 'current',
            api_key_ref: 'api_key',
          };
          const calls: { url: string; protocol?: string }[] = [];
          const found = await availableModels(
            auth,
            'key',
            async (url, _key, options) => {
              calls.push({ url, protocol: options?.protocol });
              return {
                protocol: options?.protocol ?? 'openai',
                models: ['online-model'],
                inferred: false,
                base_url: url,
                status: 'discovered',
                detail: '',
              };
            },
            catalog,
          );
          if (provider.source === 'preset') {
            if (calls.length !== 0 || found.status !== 'preset') mismatches++;
          } else {
            if (
              calls.length !== 1 ||
              calls[0]!.protocol !== protocol ||
              found.status !== 'discovered'
            )
              mismatches++;
          }
        }
        const editedCalls: string[] = [];
        const editedProbe = async (url: string) => {
          editedCalls.push(url);
          return {
            protocol: 'openai',
            base_url: url,
            models: ['key-model'],
            status: 'discovered' as const,
            inferred: false,
            detail: '',
          };
        };
        const editedBase = 'https://api.deepseek.com';
        const viaConnection = await connectionModels(
          editedBase,
          'fixture',
          'zhipu',
          editedProbe,
          home,
        );
        const viaAvailable = await availableModels(
          {
            provider: 'zhipu',
            protocol: 'openai',
            base_url: editedBase,
            model: 'key-model',
            api_key_ref: 'api_key',
          },
          'fixture',
          editedProbe,
          home,
        );
        return {
          mismatches,
          editedModels: viaConnection.models,
          editedAvailableModels: viaAvailable.models,
          editedCalls,
        };
      });

    case 'network_error_aggregate': {
      const timeout = Object.assign(new Error('connect timed out'), {
        code: 'UND_ERR_CONNECT_TIMEOUT',
      });
      const refused = Object.assign(
        new Error(
          'relay https://user:synthetic-password@[2001:db8::1]/route?q=synthetic-query Authorization: Bearer synthetic-token',
        ),
        { code: 'ECONNREFUSED' },
      );
      const original = new TypeError('fetch failed', {
        cause: new AggregateError([timeout, refused], 'both addresses failed'),
      });
      const err = networkError(
        original,
        'https://user:synthetic-host-secret@fixture.invalid/path?q=synthetic-target-query',
      );
      const cyclic = new Error('cyclic connection error');
      cyclic.cause = cyclic;
      return {
        message: err.message,
        code: (err as NodeJS.ErrnoException).code ?? null,
        causeSame: err.cause === original,
        cyclicCauseSame:
          networkError(cyclic, 'fixture.invalid').cause === cyclic,
      };
    }

    case 'network_error_proxy_vs_conn': {
      const kind = (error: unknown) =>
        /^(\S+(?: response)?) failure on/.exec(
          networkError(error, 'fixture.invalid').message,
        )?.[1] ?? null;
      const refused = (addr: string) =>
        new TypeError('fetch failed', {
          cause: Object.assign(new Error(`connect ECONNREFUSED ${addr}`), {
            code: 'ECONNREFUSED',
          }),
        });
      const tunnel = (status: number) =>
        new TypeError('fetch failed', {
          cause: Object.assign(
            new Error(`Proxy response (${status}) !== 200 when HTTP Tunneling`),
            { code: 'UND_ERR_ABORTED' },
          ),
        });
      return {
        port4071: kind(refused('10.0.0.4:4071')),
        port8407: kind(refused('192.0.2.1:8407')),
        tunnel407: kind(tunnel(407)),
        tunnel502: kind(tunnel(502)),
        status407: kind(Object.assign(new Error('HTTP 407'), { status: 407 })),
      };
    }

    case 'network_error_dom_timeout': {
      const timeout = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
      const err = networkError(timeout, 'fixture.invalid');
      return {
        message: err.message,
        code: (err as NodeJS.ErrnoException).code ?? null,
      };
    }

    case 'websearch_network_vs_http': {
      let msgNet = '';
      try {
        await webSearch('q', new AbortController().signal, 5, async () => {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('connect'), {
              code: 'ECONNREFUSED',
            }),
          });
        });
      } catch (err) {
        msgNet = err instanceof Error ? err.message : String(err);
      }
      let msg500 = '';
      try {
        await webSearch(
          'q',
          new AbortController().signal,
          5,
          async () => new Response('nope', { status: 500 }),
        );
      } catch (err) {
        msg500 = err instanceof Error ? err.message : String(err);
      }
      return { msgNet, msg500 };
    }

    case 'websearch_bot_challenge': {
      const runChallenge = async (status: number) => {
        let calls = 0;
        try {
          await webSearch(
            'query',
            new AbortController().signal,
            5,
            async () => {
              calls++;
              return new Response(
                '<html><form id="challenge-form" action="//duckduckgo.com/anomaly.js?token=hidden">Please verify you are human</form></html>',
                { status },
              );
            },
          );
          return { calls, message: '' };
        } catch (err) {
          return {
            calls,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      };
      let seqCalls = 0;
      let seqMsg = '';
      try {
        await webSearch('query', new AbortController().signal, 5, async () =>
          ++seqCalls === 1
            ? new Response('unavailable', { status: 503 })
            : ddgRefused(),
        );
      } catch (err) {
        seqMsg = err instanceof Error ? err.message : String(err);
      }
      return {
        status200: await runChallenge(200),
        status202: await runChallenge(202),
        after503: { calls: seqCalls, message: seqMsg },
      };
    }

    case 'websearch_body_timeout': {
      const savedTimeout = AbortSignal.timeout;
      const budgets: number[] = [];
      const timeouts: AbortController[] = [];
      AbortSignal.timeout = (ms: number) => {
        budgets.push(ms);
        const controller = new AbortController();
        timeouts.push(controller);
        return controller.signal;
      };
      try {
        let calls = 0;
        let message = '';
        try {
          await webSearch(
            'query',
            new AbortController().signal,
            5,
            async (_url, init) => {
              calls++;
              return new Response(
                new ReadableStream({
                  start(body) {
                    init!.signal!.addEventListener(
                      'abort',
                      () => {
                        body.error(
                          new DOMException(
                            'The operation was aborted.',
                            'AbortError',
                          ),
                        );
                      },
                      { once: true },
                    );
                    queueMicrotask(() =>
                      timeouts
                        .at(-1)!
                        .abort(
                          new DOMException(
                            'Search endpoint timed out',
                            'TimeoutError',
                          ),
                        ),
                    );
                  },
                }),
              );
            },
          );
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        return { calls, budgets, message };
      } finally {
        AbortSignal.timeout = savedTimeout;
      }
    }

    case 'websearch_service_ignored_param': {
      let time = 1000;
      let native = 0;
      const conn: NativeSearchConnection = {
        baseUrl: 'https://gateway.example/v1',
        protocol: 'openai',
        model: 'chosen-model',
        apiKey: 'synthetic-key',
      };
      const service = new WebSearchService({
        now: () => time,
        request: async (url) => {
          if (String(url).endsWith('/responses')) {
            native++;
            return searchJson({
              output: [
                {
                  type: 'message',
                  content: [
                    {
                      type: 'output_text',
                      text: 'I searched https://fake.example',
                    },
                  ],
                },
              ],
            });
          }
          return searchHtml();
        },
      });
      const first = await service.search(
        conn,
        'query',
        5,
        new AbortController().signal,
      );
      await service.search(conn, 'again', 5, new AbortController().signal);
      const nativeDuringCooldown = native;
      time += 30001;
      await service.search(conn, 'retry', 5, new AbortController().signal);
      return { first, nativeDuringCooldown, nativeAfterCooldown: native };
    }

    case 'websearch_service_wait_budget': {
      let native = 0;
      const conn: NativeSearchConnection = {
        baseUrl: 'https://gateway.example/v1',
        protocol: 'openai',
        model: 'chosen-model',
        apiKey: 'synthetic-key',
      };
      const service = new WebSearchService({
        totalTimeout: 200,
        nativeTimeout: 190,
        request: async (_url, init) => {
          native++;
          await delay(120, undefined, { signal: init!.signal! });
          return searchJson(nativeSearchOk());
        },
      });
      const results = await Promise.all([
        service.search(conn, 'first', 1, new AbortController().signal),
        service.search(conn, 'second', 1, new AbortController().signal),
      ]);
      return { results, native };
    }

    case 'websearch_service_ddg_cooldown_and_gap': {
      let time = 1000;
      let sent = 0;
      let limited = true;
      const service = new WebSearchService({
        now: () => time,
        request: async () => {
          sent++;
          return limited ? ddgRefused() : searchHtml();
        },
      });
      const failText = async () => {
        try {
          return await service.search(
            undefined,
            'q',
            1,
            new AbortController().signal,
          );
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };
      const msg1 = await failText();
      const sent1 = sent;
      time += 3.5 * 60_000;
      const msg2 = await failText();
      const sent2 = sent;
      time += 1.5 * 60_000;
      limited = false;
      const msg3 = await failText();
      const sent3 = sent;
      const started: number[] = [];
      const spaced = new WebSearchService({
        gap: () => 40,
        request: async () => {
          started.push(performance.now());
          return searchHtml();
        },
      });
      await Promise.all(
        ['a', 'b', 'c'].map((q) =>
          spaced.search(undefined, q, 1, new AbortController().signal),
        ),
      );
      return {
        msg1,
        sent1,
        msg2,
        sent2,
        msg3,
        sent3,
        gapsOver30:
          started.length === 3 &&
          started[1]! - started[0]! > 30 &&
          started[2]! - started[1]! > 30,
      };
    }

    case 'websearch_service_kimi_and_bailian': {
      const baseConn: NativeSearchConnection = {
        baseUrl: 'https://api.kimi.com/coding/v1',
        protocol: 'openai',
        model: 'chosen-model',
        apiKey: 'synthetic-key',
      };
      const runKimi = async (
        protocol: 'openai' | 'anthropic',
        baseUrl: string,
        limited: boolean,
      ) => {
        const seen: string[] = [];
        const service = new WebSearchService({
          request: async (url, init) => {
            seen.push(String(url));
            if (String(url).includes('duckduckgo'))
              return limited ? ddgRefused() : searchHtml();
            const body = JSON.parse(String(init?.body)) as JsonRecord;
            if (body.search_mode !== 'links')
              throw new Error('wrong search_mode');
            return searchJson({
              search_results: ['one', 'two', 'three'].map((name) => ({
                title: name,
                url: 'https://kimi.example/' + name,
                snippet: 'About ' + name,
              })),
            });
          },
        });
        const result = await service.search(
          { ...baseConn, protocol, baseUrl },
          'q',
          2,
          new AbortController().signal,
        );
        return { seen, result };
      };
      // Unreachable cooldown for Kimi Coding
      let time = 1000;
      let reachable = false;
      const hosts: string[] = [];
      const kimiDown = new WebSearchService({
        now: () => time,
        request: async (url) => {
          const { host } = new URL(String(url));
          hosts.push(host);
          if (host === 'api.kimi.com')
            return searchJson({
              search_results: [{ url: 'https://kimi.example/' }],
            });
          if (reachable) return searchHtml();
          throw new DOMException('timed out', 'TimeoutError');
        },
      });
      const hitHosts = async () => {
        hosts.length = 0;
        await kimiDown.search(baseConn, 'q', 1, new AbortController().signal);
        return [...hosts];
      };
      const firstHosts = await hitHosts();
      const cachedHosts = await hitHosts();
      time += 5 * 60_000;
      reachable = true;
      const afterHosts = await hitHosts();
      // Bailian retries once without a search
      const bailianRun = async (succeedOn: number) => {
        let native = 0;
        const service = new WebSearchService({
          request: async (url) => {
            if (String(url).includes('duckduckgo')) return searchHtml();
            return searchJson(
              nativeSearchOk(++native < succeedOn ? [] : undefined),
            );
          },
        });
        const result = await service.search(
          {
            ...baseConn,
            baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            model: 'qwen3.8-max',
          },
          'q',
          1,
          new AbortController().signal,
        );
        return { native, result };
      };
      return {
        kimiOpenaiOk: await runKimi(
          'openai',
          'https://api.kimi.com/coding/v1',
          false,
        ),
        kimiAnthropicLimited: await runKimi(
          'anthropic',
          'https://api.kimi.com/coding',
          true,
        ),
        kimiCooldown: { firstHosts, cachedHosts, afterHosts },
        bailianSecondOk: await bailianRun(2),
        bailianFallback: await bailianRun(3),
      };
    }

    default:
      throw new Error(`unknown model-request scenario: ${spec.scenario}`);
  }
}
