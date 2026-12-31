// Shared CLI adapter for tests/rows/*.json rows with `export: "cli"`.
// Drives the real `src/cli.ts` inside isolated scratch dirs with optional
// loopback OpenAI gateway and loopback streamable HTTP MCP stub.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
  type CircleSettings,
} from '../../../src/settings.js';
import { saveSecret } from '../../../src/secrets.js';
import { TITLE_MAX_TOKENS } from '../../../src/session_title.js';

interface CliRunSpec {
  argv: string[];
  stdin?: string;
  cwd?: 'workspace' | 'home' | 'root';
  env?: Record<string, string>;
}

interface GatewayReply {
  content?: string;
  tool_calls?: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

interface McpStubSpec {
  name?: string;
  tools?: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  }>;
  callError?: string;
  callText?: string;
  mode?: 'files-server' | 'pack-error';
}

interface CliRowInput {
  argv?: string[];
  runs?: CliRunSpec[];
  files?: Record<string, Buffer>;
  fileRepeats?: Record<string, { text: string; count: number }>;
  extraFiles?: Record<string, string>;
  stdin?: string;
  stdinRepeat?: { text: string; count: number };
  cwd?: 'workspace' | 'home' | 'root';
  env?: Record<string, string>;
  settings?: Record<string, unknown>;
  secrets?: Record<string, string>;
  credentials?: Record<string, string>;
  approvals?: Record<string, unknown>;
  extensions?: Record<string, string>;
  gateway?: {
    replies?: GatewayReply[];
    models?: string[];
    usage?: { prompt_tokens: number; completion_tokens: number };
    mode?: 'default' | 'files-server';
  };
  mcp?: McpStubSpec;
  cwdDeleted?: boolean;
  argvs?: string[][];
}

const NETWORK_VARIABLES = new Set([
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_USE_ENV_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'CIRCLE_TRUST_CERTS',
]);

function inheritedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !NETWORK_VARIABLES.has(key)) env[key] = value;
  }
  return env;
}

function userText(body: Record<string, unknown>): string {
  const messages = (body.messages as Array<Record<string, unknown>>) ?? [];
  const last = [...messages].reverse().find((m) => m.role === 'user');
  const content = last?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object'
          ? String((part as Record<string, unknown>).text ?? '')
          : '',
      )
      .join('');
  }
  return '';
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startGateway(
  spec: NonNullable<CliRowInput['gateway']>,
): Promise<{
  base: string;
  bodies: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const bodies: Record<string, unknown>[] = [];
  const models = spec.models ?? ['gateway'];
  const replies = spec.replies ?? [{ content: 'ok' }];
  const usage = spec.usage ?? { prompt_tokens: 1200, completion_tokens: 34 };
  let count = 0;

  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      let text = '';
      for await (const chunk of request) text += chunk;
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ data: models.map((id) => ({ id })) }));
        return;
      }
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      bodies.push(body);
      let delta: Record<string, unknown>;
      let finishReason = 'stop';
      let replyUsage = usage;

      if (spec.mode === 'files-server') {
        const tools: string[] = (
          (body.tools as Array<{ function: { name: string } }>) ?? []
        ).map((t) => t.function.name);
        const results = (
          (body.messages as Array<{ role: string }>) ?? []
        ).filter((m) => m.role === 'tool').length;
        const offered =
          tools.includes('mcp__files-server__list_docs') &&
          tools.includes('notes_count');
        if (!offered) {
          delta = { content: 'no integration tools' };
        } else if (results === 0) {
          delta = {
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                type: 'function',
                function: {
                  name: 'mcp__files-server__list_docs',
                  arguments: JSON.stringify({ folder: 'manuals' }),
                },
              },
            ],
          };
          finishReason = 'tool_calls';
        } else if (results === 1) {
          delta = {
            tool_calls: [
              {
                index: 0,
                id: 'call-2',
                type: 'function',
                function: { name: 'notes_count', arguments: '{}' },
              },
            ],
          };
          finishReason = 'tool_calls';
        } else {
          delta = { content: 'listed the manuals and counted the notes' };
        }
        replyUsage = { prompt_tokens: 10, completion_tokens: 2 };
      } else {
        const reply = replies[Math.min(count++, replies.length - 1)]!;
        replyUsage = reply.usage ?? usage;
        if (reply.tool_calls?.length) {
          delta = {
            tool_calls: reply.tool_calls.map((tc, index) => ({
              index,
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.args),
              },
            })),
          };
          finishReason = 'tool_calls';
        } else {
          delta = { content: reply.content ?? '' };
        }
      }

      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        'data: ' +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: finishReason }],
            usage: replyUsage,
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('gateway failed to bind');
  }
  return {
    base: `http://127.0.0.1:${address.port}`,
    bodies,
    close: () => closeServer(server),
  };
}

interface RecordedMcpRequest {
  headers: IncomingHttpHeaders;
  method?: string;
  toolName?: string;
}

async function startMcpStub(spec: McpStubSpec): Promise<{
  url: string;
  requests: RecordedMcpRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedMcpRequest[] = [];
  const tools =
    spec.tools ??
    (spec.mode === 'files-server'
      ? [
          {
            name: 'list_docs',
            description: 'List docs in folder',
            inputSchema: {
              type: 'object',
              properties: { folder: { type: 'string' } },
            },
            annotations: { readOnlyHint: true },
          },
        ]
      : [
          {
            name: 'list_packs',
            inputSchema: {
              type: 'object',
              properties: {
                cursor: { type: 'string' },
                limit: { type: 'integer' },
              },
            },
            annotations: { readOnlyHint: true },
          },
        ]);

  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (request.method === 'GET') {
        response.writeHead(405).end();
        return;
      }
      if (request.method === 'DELETE') {
        response.writeHead(200).end();
        return;
      }
      const message = body
        ? (JSON.parse(body) as {
            id?: number | string;
            method?: string;
            params?: Record<string, unknown>;
          })
        : {};
      requests.push({
        headers: request.headers,
        method: message.method,
        toolName:
          message.method === 'tools/call'
            ? String(message.params?.name ?? '')
            : undefined,
      });
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (message.method === 'initialize') {
        result = {
          protocolVersion:
            (message.params?.protocolVersion as string) ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: {
            name: spec.name ?? (spec.mode === 'files-server' ? 'files' : 'hub'),
            version: '1.0.0',
          },
        };
      } else if (message.method === 'tools/list') {
        result = { tools };
      } else if (message.method === 'tools/call') {
        if (spec.callError !== undefined) {
          result = {
            content: [{ type: 'text', text: spec.callError }],
            isError: true,
          };
        } else {
          result = {
            content: [
              {
                type: 'text',
                text:
                  spec.callText ??
                  `ok:${String(message.params?.name ?? '')}:${randomUUID()}`,
              },
            ],
          };
        }
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('mcp stub failed to bind');
  }
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests,
    close: () => closeServer(server),
  };
}

function replaceTokens(
  value: unknown,
  tokens: Record<string, string>,
): unknown {
  if (typeof value === 'string') {
    let out = value;
    for (const [k, v] of Object.entries(tokens)) out = out.replaceAll(k, v);
    return out;
  }
  if (Array.isArray(value))
    return value.map((item) => replaceTokens(item, tokens));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, replaceTokens(v, tokens)]),
    );
  }
  return value;
}

function collectFiles(folder: string, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(folder)) return out;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(folder, entry.name);
    if (entry.isDirectory()) Object.assign(out, collectFiles(full, rel));
    else if (entry.isFile()) out[rel] = readFileSync(full, 'utf8');
  }
  return out;
}

function spawnCommand(
  args: string[],
  options: { cwd: string; env: Record<string, string>; stdin: string },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`cli timed out: ${args.join(' ')}`));
    }, 60_000);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    child.stdin.end(options.stdin);
  });
}

export async function run(
  rawInput: unknown,
  row: { repo: string },
): Promise<unknown> {
  const input = rawInput as CliRowInput;
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'circle-row-cli-')),
  );
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const elsewhere = join(root, 'elsewhere');
  const machineHome = join(root, 'machine-home');
  for (const dir of [home, workspace, elsewhere, machineHome])
    mkdirSync(dir, { recursive: true });

  const tsx = pathToFileURL(
    join(row.repo, 'node_modules', 'tsx', 'dist', 'loader.mjs'),
  ).href;
  const cliPath = join(row.repo, 'src', 'cli.ts');
  const closers: Array<() => Promise<void> | void> = [];

  try {
    if (input.cwdDeleted) {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const stands = join(root, 'stands here');
      mkdirSync(stands);
      const argvs = (input.argvs ?? []).map((list) =>
        list.map((a) => a.replaceAll('{{workspace}}', workspace)),
      );
      const cliUrl = pathToFileURL(cliPath).href;
      const script = `import { rmdirSync } from 'node:fs';
const { main } = await import(${JSON.stringify(cliUrl)});
process.chdir(${JSON.stringify(stands)});
rmdirSync(${JSON.stringify(stands)});
for (const argv of ${JSON.stringify(argvs)}) console.log('exit', await main(argv));`;
      const result = await spawnCommand(
        ['--import', tsx, '--input-type=module', '-e', script],
        {
          cwd: root,
          env: {
            ...inheritedEnv(),
            HOME: machineHome,
            USERPROFILE: machineHome,
            CIRCLE_HOME: home,
            CIRCLE_NO_TUI: '1',
            CIRCLE_NO_MODELS_REFRESH: '1',
            CIRCLE_JOB_WAIT: '0',
          },
          stdin: '',
        },
      );
      return {
        code: result.code,
        exits: result.stdout.match(/exit \d+/g) ?? [],
        stdout: result.stdout,
        stderr: result.stderr,
        noLongerExistsCount:
          result.stderr.match(/no longer exists/g)?.length ?? 0,
        files: collectFiles(workspace),
        unanswered: [],
      };
    }

    const tokens: Record<string, string> = {
      '{{workspace}}': workspace,
      '{{home}}': home,
      '{{elsewhere}}': elsewhere,
    };

    for (const [name, content] of Object.entries(input.extraFiles ?? {})) {
      const dest = join(elsewhere, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
      tokens[`{{extra:${name}}}`] = dest;
    }

    for (const [rel, spec] of Object.entries(input.fileRepeats ?? {})) {
      const dest = join(workspace, rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, spec.text.repeat(spec.count), 'utf8');
    }

    for (const [rel, content] of Object.entries(input.files ?? {})) {
      const baseDir = rel.startsWith('$home/') ? home : workspace;
      const cleanRel = rel.startsWith('$home/') ? rel.slice(6) : rel;
      const dest = join(baseDir, cleanRel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }

    for (const [rel, content] of Object.entries(input.extensions ?? {})) {
      const dest = join(home, 'extensions', rel);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content, 'utf8');
    }

    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    if (input.gateway) {
      gateway = await startGateway(input.gateway);
      closers.push(() => gateway!.close());
      tokens['{{gateway_url}}'] = gateway.base;
    }

    let mcp: Awaited<ReturnType<typeof startMcpStub>> | undefined;
    if (input.mcp) {
      mcp = await startMcpStub(input.mcp);
      closers.push(() => mcp!.close());
      tokens['{{mcp_url}}'] = mcp.url;
    }

    if (input.settings || gateway || mcp) {
      let settings: CircleSettings = trustFolder(defaultSettings(), workspace);
      settings.initialized = true;
      if (gateway) {
        settings.auth.base_url = gateway.base + '/v1';
        settings.auth.model = input.gateway?.models?.[0] ?? 'gateway';
      }
      if (input.settings) {
        const merged = replaceTokens(input.settings, tokens) as Record<
          string,
          unknown
        >;
        settings = {
          ...settings,
          ...merged,
          auth: {
            ...settings.auth,
            ...((merged.auth as Record<string, unknown>) ?? {}),
          },
        } as CircleSettings;
      }
      saveSettings(settings, home);
      saveCredentials(input.credentials ?? { api_key: 'test-key' }, home);
    }

    if (input.secrets) {
      for (const [name, value] of Object.entries(input.secrets))
        saveSecret(home, name, value);
    }

    if (input.approvals) {
      writeFileSync(
        join(home, 'approvals.json'),
        JSON.stringify(input.approvals),
        'utf8',
      );
    }

    const runs: CliRunSpec[] = input.runs ?? [
      {
        argv: input.argv ?? [],
        stdin: input.stdin,
        cwd: input.cwd,
        env: input.env,
      },
    ];
    const results: Array<{
      code: number | null;
      stdout: string;
      stderr: string;
    }> = [];
    for (const one of runs) {
      const cwd =
        one.cwd === 'home' ? home : one.cwd === 'root' ? root : workspace;
      const argv = one.argv.map((arg) => String(replaceTokens(arg, tokens)));
      const env = {
        ...inheritedEnv(),
        HOME: machineHome,
        USERPROFILE: machineHome,
        CIRCLE_HOME: home,
        CIRCLE_NO_MODELS_REFRESH: '1',
        CIRCLE_JOB_WAIT: '0',
        ...(replaceTokens(one.env ?? {}, tokens) as Record<string, string>),
      };
      results.push(
        await spawnCommand(['--import', tsx, cliPath, ...argv], {
          cwd,
          env,
          stdin: input.stdinRepeat
            ? input.stdinRepeat.text.repeat(input.stdinRepeat.count)
            : String(replaceTokens(one.stdin ?? '', tokens)),
        }),
      );
    }

    const nonTitleBodies =
      gateway?.bodies.filter((b) => b.max_tokens !== TITLE_MAX_TOKENS) ?? [];
    const modelUserTexts = nonTitleBodies.map(userText);

    let mcpSummary: Record<string, unknown> | undefined;
    if (mcp) {
      const sqlitePath = join(home, 'circle.sqlite');
      let sessionIds: string[] = [];
      if (existsSync(sqlitePath)) {
        const db = new DatabaseSync(sqlitePath);
        try {
          sessionIds = (
            db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>
          ).map((r) => r.id);
        } finally {
          db.close();
        }
      }
      const seenSessionHeaders = [
        ...new Set(
          mcp.requests.map((r) => String(r.headers['circle-session-id'] ?? '')),
        ),
      ];
      const calls = mcp.requests.filter((r) => r.method === 'tools/call');
      const traced = mcp.requests.filter((r) => Boolean(r.headers.traceparent));
      const traceRe = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
      const traceValues = traced.map((r) => String(r.headers.traceparent));
      mcpSummary = {
        sessionCount: sessionIds.length,
        hasRequests: mcp.requests.length > 0,
        matchedSessionId:
          sessionIds.length === 1 &&
          seenSessionHeaders.length === 1 &&
          seenSessionHeaders[0] === sessionIds[0],
        toolCallCount: calls.length,
        tracedEqualsCalls:
          traced.length === calls.length &&
          traced.every((r) => r.method === 'tools/call'),
        allTraceparentValid: traceValues.every((v) => traceRe.test(v)),
        uniqueTraceparents: new Set(traceValues).size === traceValues.length,
      };
    }

    const last = results.at(-1)!;
    return {
      code: last.code,
      stdout: last.stdout,
      stderr: last.stderr,
      codes: results.map((r) => r.code),
      lastStderrLine: last.stderr.trimEnd().split('\n').at(-1) ?? '',
      localToolsLines: last.stderr
        .split('\n')
        .filter((line) => line.startsWith('Local tools')),
      modelUserTexts,
      goalReviewBodies: modelUserTexts.filter((t) =>
        t.includes('circle-goal-review'),
      ),
      goalWorkBodies: modelUserTexts.filter((t) =>
        t.startsWith('Work toward this goal'),
      ),
      ...(mcpSummary ? { mcpSummary } : {}),
      files: collectFiles(workspace),
      unanswered: [],
    };
  } finally {
    for (const close of closers.reverse()) {
      await Promise.resolve(close()).catch(() => {});
    }
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  }
}
