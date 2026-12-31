import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { memoryFileText } from '../../../src/auto_memory.js';
import { CheckpointStore } from '../../../src/checkpoint_store.js';
import {
  skillsWithin,
  type LoadedSkill,
} from '../../../src/compaction_restore.js';
import { runEnvPrecheck } from '../../../src/env_precheck.js';
import { ExtensionHost } from '../../../src/extensions.js';
import { InputParser } from '../../../src/ink/parse_keypress.js';
import { stripAnsi } from '../../../src/ink/string_width.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../../../src/ink/theme.js';
import { JobRegistry } from '../../../src/jobs.js';
import { GatewayModel } from '../../../src/model.js';
import { ModelCatalog } from '../../../src/model_catalog.js';
import { packTool } from '../../../src/pack_tools.js';
import { AgentRuntime, type RuntimeOptions } from '../../../src/runtime.js';
import { Sandbox } from '../../../src/sandbox.js';
import { saveSecret } from '../../../src/secrets.js';
import type { AutomationView } from '../../../src/session_automation.js';
import {
  defaultSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
  type CircleSettings,
} from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import {
  automationStatus,
  automationWords,
} from '../../../src/tui/automation_line.js';
import { SessionApp } from '../../../src/tui/session_app.js';
import {
  workflowPage,
  workflowPageState,
} from '../../../src/tui/workflow_page.js';
import type { ModelRequest, ModelResponse } from '../../../src/types.js';
import { VERSION } from '../../../src/version.js';
import { pendingWhatsNew } from '../../../src/whats_new_state.js';
import {
  readRunRecord,
  type WorkflowAgentView,
  type WorkflowRunView,
} from '../../../src/workflows.js';
import { openCodeService } from '../../opencode-fixture.js';

type RowContext = {
  repo: string;
  module: string;
  export: string;
};

type CleanupFn = () => void | Promise<void>;

class Scope {
  private readonly cleanups: CleanupFn[] = [];
  private readonly roots: string[] = [];

  defer(fn: CleanupFn): void {
    this.cleanups.push(fn);
  }

  dir(prefix = 'circle-cp-'): string {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
    this.roots.push(root);
    return root;
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    for (const fn of this.cleanups.reverse()) {
      try {
        await fn();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const root of this.roots.reverse()) {
      try {
        rmSync(root, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 100,
        });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      throw new AggregateError(
        errors,
        'compile-problems adapter cleanup failed',
      );
    }
  }
}

async function withScope<T>(fn: (scope: Scope) => Promise<T>): Promise<T> {
  const scope = new Scope();
  try {
    return await fn(scope);
  } finally {
    await scope.close();
  }
}

function makeRuntime(
  scope: Scope,
  model: ScriptedModel,
  extra?: Partial<RuntimeOptions>,
): { root: string; home: string; workspace: string; runtime: AgentRuntime } {
  const root = scope.dir('circle-cp-rt-');
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.initialized = true;
  settings.update_check = false;
  settings.approval_mode = 'auto';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'synthetic-key' }, home);
  const runtime = new AgentRuntime({
    home,
    workspace,
    settings,
    model,
    userHome,
    instructionCeiling: root,
    localContext: false,
    bundledExtensions: false,
    approve: async () => 'approve',
    ...extra,
  });
  scope.defer(() => runtime.close());
  runtime.policy.setYolo(runtime.session.id, true);
  return { root, home, workspace, runtime };
}

async function waitForJobDone(
  runtime: AgentRuntime,
  jobId: string,
): Promise<string> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = runtime.jobs.get(jobId)?.status;
    if (status && status !== 'running') return status;
    await new Promise((r) => setTimeout(r, 15));
  }
  return runtime.jobs.get(jobId)?.status ?? 'missing';
}

function sseChunk(
  res: ServerResponse,
  delta: Record<string, unknown>,
  finish: string | null = null,
): void {
  res.write(
    'data: ' +
      JSON.stringify({
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) +
      '\n\n',
  );
}

async function startHttpServer(
  scope: Scope,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  scope.defer(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address !== 'object') {
    throw new Error('failed to bind loopback HTTP server');
  }
  return `http://127.0.0.1:${address.port}`;
}

type DesktopErrorModule = {
  DesktopError: new (
    errorNumber: number,
    message: string,
  ) => Error & { errorNumber: number; errorLevel: 'error' | 'warning' };
  encodeDesktopErrorEnvelope: (error: unknown) => unknown;
  unwrapDesktopErrorEnvelope: (envelope: unknown) => never;
  readDesktopErrorMeta: (
    error: unknown,
  ) => { errorNumber?: number; errorLevel?: string } | undefined;
};

type I18nModule = {
  setLanguage: (lang: string) => void;
};

type ActionErrorModule = {
  SessionActionError: new (
    message: string,
    sessionId: string,
    cause?: unknown,
  ) => Error & {
    errorNumber?: number;
    errorLevel?: string;
    rawError?: string;
  };
};

type DesktopErrorTextModule = {
  formatDesktopError: (error: unknown) => {
    headline: string;
    detail?: string;
    inline: string;
    number?: number;
    level?: string;
  };
};

type WorkspaceClientModule = {
  workspaceCall: (
    sessionId: string,
    service: string,
    method: string,
  ) => Promise<unknown>;
};

type ReasonsModule = {
  requestReason: (reason: string) => string;
};

type UpdaterModule = {
  Updater: new (options: {
    version: string;
    home: string;
    folder: string;
    releases: string;
    installation: {
      kind: 'msi';
      target: string;
      executable: string;
      asset: () => string;
    };
    launch: () => never;
    quit: () => never;
  }) => {
    check: (manual?: boolean) => Promise<{ phase: string }>;
    download: () => Promise<{
      phase: string;
      errorNumber?: number;
      errorLevel?: string;
      error?: string;
    }>;
  };
};

type PullsModule = {
  PullRequestReader: new (
    directory: string,
    options: { ghPath: string },
  ) => {
    gh: (args: string[]) => Promise<string>;
  };
};

async function importFromRepo<T>(repo: string, relPath: string): Promise<T> {
  return (await import(pathToFileURL(join(repo, relPath)).href)) as T;
}

const CASES: Record<
  string,
  (arg: Record<string, unknown>, row: RowContext) => Promise<unknown>
> = {
  async pendingWhatsNewCredsOnly() {
    return withScope(async (scope) => {
      const home = scope.dir('circle-m126-');
      saveCredentials({ api_key: 'only-creds' }, home);
      const notice = pendingWhatsNew(home, VERSION);
      const saved = JSON.parse(
        readFileSync(join(home, 'whats-new.json'), 'utf8'),
      ) as { seen?: string };
      return {
        notice: notice ?? null,
        seenMatchesVersion: saved.seen === VERSION,
      };
    });
  },

  async workflowContinueAcrossRuns() {
    return withScope(async (scope) => {
      const seenRequests: Array<{
        messages: Array<{ role: string; content: unknown }>;
      }> = [];
      let wfStarted = 0;
      const script1 = `export const meta = { name: 'w-first', description: 'first run', phases: [{ title: 'Write' }] };
phase('Write');
return await agent('FIRST_WRITER_PROMPT', { continue: 'writer-case-1' });`;
      const script2 = `export const meta = { name: 'w-second', description: 'second run', phases: [{ title: 'Rewrite' }] };
phase('Rewrite');
return await agent('SECOND_WRITER_PROMPT', { continue: 'writer-case-1' });`;
      const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 };
      const handler = async (request: ModelRequest): Promise<ModelResponse> => {
        const isUserPrompt = (needle: string) =>
          request.messages.some(
            (m) => m.role === 'user' && m.content === needle,
          );
        if (isUserPrompt('SECOND_WRITER_PROMPT')) {
          seenRequests.push({
            messages: request.messages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
          });
          return {
            message: {
              id: 'wa-2',
              role: 'assistant',
              content: 'SECOND_WRITER_ANSWER',
            },
            usage,
          };
        }
        if (isUserPrompt('FIRST_WRITER_PROMPT')) {
          seenRequests.push({
            messages: request.messages.map((m) => ({
              role: m.role,
              content: m.content,
            })),
          });
          return {
            message: {
              id: 'wa-1',
              role: 'assistant',
              content: 'FIRST_WRITER_ANSWER',
            },
            usage,
          };
        }
        if (isUserPrompt('go 1') && wfStarted === 0) {
          wfStarted = 1;
          return {
            message: {
              id: 'm1',
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'tc1', name: 'workflow', args: { script: script1 } },
              ],
            },
            usage,
          };
        }
        if (isUserPrompt('go 2') && wfStarted === 1) {
          wfStarted = 2;
          return {
            message: {
              id: 'm3',
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'tc2', name: 'workflow', args: { script: script2 } },
              ],
            },
            usage,
          };
        }
        return {
          message: {
            id: `m-ack-${wfStarted}`,
            role: 'assistant',
            content: 'ok',
          },
          usage,
        };
      };
      const model = new ScriptedModel(
        Array.from({ length: 12 }, () => handler),
      );
      const { runtime } = makeRuntime(scope, model);
      await runtime.initialize();
      await runtime.harness.run('go 1');
      const job1 = runtime.jobs
        .list(runtime.session.id)
        .find((j) => j.workflow?.name === 'w-first');
      const status1 = job1 ? await waitForJobDone(runtime, job1.id) : 'missing';
      await runtime.harness.run('go 2');
      const job2 = runtime.jobs
        .list(runtime.session.id)
        .find((j) => j.workflow?.name === 'w-second');
      const status2 = job2 ? await waitForJobDone(runtime, job2.id) : 'missing';
      const secondBlob = JSON.stringify(seenRequests[1]?.messages ?? []);
      return {
        statuses: [status1, status2],
        requestCount: seenRequests.length,
        hasFirstPrompt: secondBlob.includes('FIRST_WRITER_PROMPT'),
        hasFirstAnswer: secondBlob.includes('FIRST_WRITER_ANSWER'),
        hasSecondPrompt: secondBlob.includes('SECOND_WRITER_PROMPT'),
      };
    });
  },

  async workflowContinueParallel() {
    return withScope(async (scope) => {
      const seenPrompts: Array<{ prompt: string; history: string }> = [];
      let wfStarted = false;
      const script = `export const meta = { name: 'w-par-continue', description: 'parallel continue', phases: [{ title: 'Par' }] };
phase('Par');
return await parallel([
  () => agent('PAR_FIRST', { continue: 'shared-writer' }),
  () => agent('PAR_SECOND', { continue: 'shared-writer' }),
]);`;
      const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 };
      const handler = async (request: ModelRequest): Promise<ModelResponse> => {
        const lastUser = [...request.messages]
          .reverse()
          .find((m) => m.role === 'user');
        const text = String(lastUser?.content ?? '');
        if (text === 'PAR_FIRST') {
          await new Promise((r) => setTimeout(r, 40));
          seenPrompts.push({
            prompt: text,
            history: JSON.stringify(request.messages),
          });
          return {
            message: {
              id: 'pf-1',
              role: 'assistant',
              content: 'PAR_FIRST_ANS',
            },
            usage,
          };
        }
        if (text === 'PAR_SECOND') {
          seenPrompts.push({
            prompt: text,
            history: JSON.stringify(request.messages),
          });
          return {
            message: {
              id: 'ps-1',
              role: 'assistant',
              content: 'PAR_SECOND_ANS',
            },
            usage,
          };
        }
        if (text === 'go parallel' && !wfStarted) {
          wfStarted = true;
          return {
            message: {
              id: 'w1',
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'tc-par', name: 'workflow', args: { script } },
              ],
            },
            usage,
          };
        }
        return {
          message: { id: 'w-ack', role: 'assistant', content: 'ok' },
          usage,
        };
      };
      const model = new ScriptedModel(
        Array.from({ length: 10 }, () => handler),
      );
      const { runtime } = makeRuntime(scope, model);
      await runtime.initialize();
      await runtime.harness.run('go parallel');
      const job = runtime.jobs
        .list(runtime.session.id)
        .find((j) => j.workflow?.name === 'w-par-continue');
      const status = job ? await waitForJobDone(runtime, job.id) : 'missing';
      const result = job?.workflow?.result
        ? JSON.parse(readFileSync(job.workflow.result, 'utf8'))
        : null;
      return {
        status,
        result,
        requestCount: seenPrompts.length,
        secondHasFirstAnswer:
          seenPrompts[1]?.history.includes('PAR_FIRST_ANS') ?? false,
      };
    });
  },

  async workflowContinueLockAbort() {
    return withScope(async (scope) => {
      const { runtime } = makeRuntime(scope, new ScriptedModel([]));
      const priv = runtime as unknown as {
        withContinueLock: <T>(
          key: string,
          signal: AbortSignal,
          fn: () => Promise<T>,
        ) => Promise<T>;
      };
      const key = 's1\0worker\0k1';
      let inFlight = 0;
      let maxInFlight = 0;
      let release1!: () => void;
      const started1 = new Promise<void>((resolve) => {
        void priv.withContinueLock(
          key,
          new AbortController().signal,
          async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            resolve();
            await new Promise<void>((done) => {
              release1 = done;
            });
            inFlight--;
            return 'w1';
          },
        );
      });
      await started1;
      const ac2 = new AbortController();
      const w2 = priv.withContinueLock(key, ac2.signal, async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        inFlight--;
        return 'w2';
      });
      ac2.abort(new Error('w2 aborted'));
      let waiter2Error = '';
      try {
        await w2;
      } catch (error) {
        waiter2Error = error instanceof Error ? error.message : String(error);
      }
      let w3Started = false;
      const w3 = priv.withContinueLock(
        key,
        new AbortController().signal,
        async () => {
          w3Started = true;
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          inFlight--;
          return 'w3';
        },
      );
      await new Promise((r) => setTimeout(r, 30));
      const waiter3StartedWhileWaiter1Held = w3Started;
      release1();
      const waiter3Result = await w3;
      return {
        waiter2Error,
        waiter3StartedWhileWaiter1Held,
        waiter3Result,
        maxInFlight,
      };
    });
  },

  async gatewayRequestEffort() {
    return withScope(async (scope) => {
      const bodies: Record<string, unknown>[] = [];
      const base = await startHttpServer(scope, async (req, res) => {
        let raw = '';
        for await (const part of req) raw += part;
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        bodies.push(body);
        if (bodies.length === 1) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          sseChunk(res, { content: 'with effort' }, 'stop');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (body.reasoning_effort) {
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              error: {
                message:
                  'Unsupported value: the reasoning_effort parameter is invalid',
                param: 'reasoning_effort',
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sseChunk(res, { content: 'done' }, 'stop');
        res.end('data: [DONE]\n\n');
      });
      const home = scope.dir('circle-m389-');
      const settings = defaultSettings();
      settings.auth.base_url = `${base}/v1`;
      settings.auth.model = 'test-model';
      settings.default_thinking = 'high';
      saveCredentials({ api_key: 'fake-key' }, home);
      const instance = new GatewayModel(settings, home, undefined, {
        wait: async () => {},
      });
      const makeReq = (): ModelRequest => ({
        system: 'system',
        messages: [{ id: 'u', role: 'user', content: 'hello' }],
        tools: [],
        signal: new AbortController().signal,
        token: () => {},
      });
      const first = await instance.complete(makeReq());
      const second = await instance.complete(makeReq());
      return {
        firstEffort: first.message.request_effort ?? null,
        secondEffort: second.message.request_effort ?? null,
        downgradeNote: instance.downgrades.reasoning_effort ?? null,
        requestCount: bodies.length,
        droppedAfter400: !('reasoning_effort' in (bodies[2] ?? {})),
      };
    });
  },

  async pasteClosesWorkflowAndJobPages(arg) {
    return withScope(async (scope) => {
      const root = scope.dir('circle-m553-');
      const settings = trustFolder(defaultSettings(), root);
      const app = new SessionApp(root, root, settings);
      const ui = app as unknown as Record<string, any>;
      ui.screen.render = () => {};
      await app.attach({
        workspace: root,
        home: root,
        settings,
        model: new ScriptedModel([]),
        headless: true,
      });
      scope.defer(async () => {
        ui.off?.();
        ui.offSignals?.();
        if (ui.flashTimer) clearTimeout(ui.flashTimer);
        ui.input.close();
        await app.runtime?.close();
      });
      app.state.workflowPage = workflowPageState('w0000000a');
      app.state.jobDetail = { id: 'j1' } as never;
      ui.handle({ type: 'paste', text: String(arg.text) });
      return {
        workflowPageOpen: app.state.workflowPage !== undefined,
        jobDetailOpen: app.state.jobDetail !== undefined,
        draft: app.state.draft,
      };
    });
  },

  async modelStudioKimiEnableThinking() {
    return withScope(async (scope) => {
      const bodies: Record<string, unknown>[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        const event = (delta: unknown, finish: string | null = null) =>
          `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        return new Response(
          event({ content: 'ok' }) + event({}, 'stop') + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        );
      }) as typeof fetch;
      scope.defer(() => {
        globalThis.fetch = origFetch;
      });
      const home = scope.dir('circle-m769-');
      const make = (
        modelId: string,
        defaultThinking?: '' | 'low' | 'medium' | 'high',
      ) => {
        const settings = defaultSettings();
        settings.auth.base_url =
          'https://dashscope.aliyuncs.com/compatible-mode/v1';
        settings.auth.model = modelId;
        if (defaultThinking !== undefined) {
          settings.default_thinking = defaultThinking;
        }
        return new GatewayModel(
          settings,
          home,
          undefined,
          { wait: async () => {} },
          undefined,
          'synthetic-key',
        );
      };
      await make('kimi-k2.6').complete({
        system: 'sys',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
        token: () => {},
      });
      await make('kimi-k2.5').complete({
        system: 'sys',
        messages: [{ id: 'u2', role: 'user', content: 'hi' }],
        tools: [],
        effort: '',
        signal: new AbortController().signal,
        token: () => {},
      });
      await make('kimi-k2.6', '').complete({
        system: 'sys',
        messages: [{ id: 'u3', role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
        token: () => {},
      });
      return {
        kimi26Default: bodies[0]?.enable_thinking,
        kimi25EffortOff: bodies[1]?.enable_thinking,
        kimi26EmptyDefaultThinking: bodies[2]?.enable_thinking,
      };
    });
  },

  async workflowExecuteTimeout() {
    return withScope(async (scope) => {
      const script = `export const meta = { name: 'w-timeout', description: 'timeout field', phases: [{ title: 'Cmd' }] };
phase('Cmd');
return await execute('node -e "setTimeout(() => {}, 10000)"', { timeout: 1 });`;
      const model = new ScriptedModel([
        {
          message: {
            id: 't1',
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc-to', name: 'workflow', args: { script } }],
          },
        },
        { message: { id: 't2', role: 'assistant', content: 'started' } },
      ]);
      const { runtime } = makeRuntime(scope, model);
      await runtime.initialize();
      await runtime.harness.run('run timeout cmd');
      const job = runtime.jobs
        .list(runtime.session.id)
        .find((j) => j.workflow?.name === 'w-timeout');
      const status = job ? await waitForJobDone(runtime, job.id) : 'missing';
      const parsed = job?.workflow?.result
        ? (JSON.parse(readFileSync(job.workflow.result, 'utf8')) as {
            code: number | null;
            timedOut?: boolean;
          })
        : null;
      return {
        status,
        timedOut: parsed?.timedOut ?? false,
        nonZeroCode: parsed !== null && parsed.code !== 0,
      };
    });
  },

  async workflowPageRunningCommand() {
    return withScope(async (scope) => {
      const prevPalette = palette();
      scope.defer(() => setPalette(prevPalette));
      const now = 1_800_000_000_000;
      const first: WorkflowAgentView = {
        index: 0,
        phase: 'Work',
        label: 'step 5',
        state: 'running',
        attempt: 1,
        endings: [],
        tokens: 0,
        started: now - 600_000,
        command: true,
        commandPreview: 'collect.ts --source … --batch 1',
        commandTimeout: 600,
      };
      const run: WorkflowRunView = {
        id: 'w0000000a',
        sessionId: 'conversation',
        name: 'compile',
        description: 'Compile cases',
        status: 'running',
        phases: [{ title: 'Work' }],
        agents: [
          first,
          {
            index: 1,
            phase: 'Work',
            label: 'next',
            state: 'running',
            attempt: 1,
            endings: [],
            tokens: 0,
            started: now - 590_000,
            command: true,
            commandPreview: 'lint --all',
          },
        ],
        logs: ['started'],
        started: now - 900_000,
        script: 'compile.js',
        job: 'j1',
      };
      const results: Array<Record<string, unknown>> = [];
      for (const [name, colors] of [
        ['dark', DEFAULT_DARK],
        ['light', DEFAULT_LIGHT],
      ] as const) {
        setPalette(buildPalette(...colors));
        let reads = 0;
        const opts = {
          width: 124,
          height: 10,
          now,
          commandActivity: (current: WorkflowRunView, index: number) => {
            if (current === run && index === 0) reads++;
            return {
              bytes: 321,
              pid: 197,
              output: 'processing rows\nlast complete line',
            };
          },
        };
        const state = workflowPageState(run.id);
        const phases = workflowPage(run, state, opts);
        const readsOnPhases = reads;
        const detail = workflowPage(
          run,
          { ...state, view: 'agents', agent: 0, query: 'collect.ts' },
          opts,
        );
        const bandText = detail.band.map(stripAnsi).join('\n');
        const bodyText = detail.rows.map(stripAnsi).join('\n');
        results.push({
          theme: name,
          readsOnPhases,
          readsAfterDetail: reads,
          phasesHasPreview: phases.rows
            .map(stripAnsi)
            .join('\n')
            .includes('collect.ts --source … --batch 1'),
          order: detail.order,
          stoppable: detail.stoppable,
          bandHidesZeroTokens: !bandText.includes('↑0'),
          hasInvocation: bodyText.includes('$ collect.ts --source … --batch 1'),
          hasPidTimeoutBytes: /pid 197.*timeout.*321 bytes/.test(bodyText),
          hasOutputTail: bodyText.includes('last complete line'),
        });
      }
      return results;
    });
  },

  async desktopErrorEnvelopeAndAction(_arg, row) {
    return withScope(async (scope) => {
      const {
        DesktopError,
        encodeDesktopErrorEnvelope,
        unwrapDesktopErrorEnvelope,
        readDesktopErrorMeta,
      } = await importFromRepo<DesktopErrorModule>(
        row.repo,
        'apps/desktop/src/desktop-error.ts',
      );
      const { setLanguage } = await importFromRepo<I18nModule>(
        row.repo,
        'apps/workbench/src/i18n/index.ts',
      );
      const { SessionActionError } = await importFromRepo<ActionErrorModule>(
        row.repo,
        'apps/workbench/src/model/action-error.ts',
      );
      const { formatDesktopError } =
        await importFromRepo<DesktopErrorTextModule>(
          row.repo,
          'apps/workbench/src/model/desktop-error-text.ts',
        );
      scope.defer(() => setLanguage('en'));
      setLanguage('zh-CN');
      const cases = (
        [
          [
            1001,
            'runtime command timed out; execution state must be checked · prompt (120s)',
          ],
          [1002, 'runtime disconnected'],
          [2001, 'file identity changed'],
        ] as const
      ).map(([num, raw]) => {
        const cloned = structuredClone(
          encodeDesktopErrorEnvelope(new DesktopError(num, raw)),
        );
        let caught: unknown;
        try {
          unwrapDesktopErrorEnvelope(cloned);
        } catch (error) {
          caught = error;
        }
        const actionErr = new SessionActionError(
          (caught as { message: string }).message,
          's-ipc',
          caught,
        );
        const formatted = formatDesktopError(actionErr);
        return {
          number: formatted.number,
          level: formatted.level,
          headline: formatted.headline,
          detail: formatted.detail,
        };
      });
      const nested = new Error('outer', {
        cause: new DesktopError(
          1001,
          'runtime command timed out · prompt (120s)',
        ),
      });
      const plainFormatted = formatDesktopError(
        new Error('file identity changed'),
      );
      return {
        cases,
        nestedCause: readDesktopErrorMeta(nested),
        plainUnnumbered: {
          headline: plainFormatted.headline,
          number: plainFormatted.number ?? null,
        },
      };
    });
  },

  async workspaceCallPlainIpcError(_arg, row) {
    return withScope(async (scope) => {
      const {
        DesktopError,
        encodeDesktopErrorEnvelope,
        unwrapDesktopErrorEnvelope,
        readDesktopErrorMeta,
      } = await importFromRepo<DesktopErrorModule>(
        row.repo,
        'apps/desktop/src/desktop-error.ts',
      );
      const { setLanguage } = await importFromRepo<I18nModule>(
        row.repo,
        'apps/workbench/src/i18n/index.ts',
      );
      const { workspaceCall } = await importFromRepo<WorkspaceClientModule>(
        row.repo,
        'apps/workbench/src/model/workspace-client.ts',
      );
      const prevWindow = (globalThis as { window?: unknown }).window;
      scope.defer(() => {
        setLanguage('en');
        if (prevWindow === undefined) {
          delete (globalThis as { window?: unknown }).window;
        } else {
          (globalThis as { window?: unknown }).window = prevWindow;
        }
      });
      setLanguage('zh-CN');
      const raw =
        'runtime command timed out; execution state must be checked · workspace-service git.changes (120s)';
      const envelope = structuredClone(
        encodeDesktopErrorEnvelope(new DesktopError(1001, raw)),
      );
      (globalThis as { window?: unknown }).window = {
        circleDesktop: {
          runtimeCommand: async () => unwrapDesktopErrorEnvelope(envelope),
        },
      };
      let caught: unknown;
      try {
        await workspaceCall('s-ws', 'git', 'changes');
      } catch (error) {
        caught = error;
      }
      return {
        isError: caught instanceof Error,
        notObjectString: String(caught) !== '[object Object]',
        message: caught instanceof Error ? caught.message : String(caught),
        errorNumber: readDesktopErrorMeta(caught)?.errorNumber ?? null,
        detail: (caught as { detail?: unknown })?.detail ?? null,
      };
    });
  },

  async updaterChecksum4001(_arg, row) {
    return withScope(async (scope) => {
      const { Updater } = await importFromRepo<UpdaterModule>(
        row.repo,
        'apps/desktop/src/updater.ts',
      );
      const { setLanguage } = await importFromRepo<I18nModule>(
        row.repo,
        'apps/workbench/src/i18n/index.ts',
      );
      const { formatDesktopError } =
        await importFromRepo<DesktopErrorTextModule>(
          row.repo,
          'apps/workbench/src/model/desktop-error-text.ts',
        );
      scope.defer(() => setLanguage('en'));
      setLanguage('zh-CN');
      const dir = scope.dir('circle-m582-upd-');
      const body = Buffer.from('corrupt-msi-bytes');
      const wrongHash = createHash('sha256')
        .update('expected-bytes')
        .digest('hex');
      const asset = 'circle-desktop-9.9.9-windows-x64.msi';
      const base = await startHttpServer(scope, (req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname === '/releases/latest') {
          res.writeHead(302, { Location: '/releases/tag/v9.9.9' }).end();
          return;
        }
        if (pathname === '/releases/tag/v9.9.9') {
          res.writeHead(200).end();
          return;
        }
        if (pathname === `/releases/download/v9.9.9/${asset}.sha256`) {
          const shaText = `${wrongHash}  ${asset}\n`;
          res
            .writeHead(200, {
              'content-type': 'text/plain',
              'content-length': Buffer.byteLength(shaText),
            })
            .end(shaText);
          return;
        }
        if (pathname === `/releases/download/v9.9.9/${asset}`) {
          res
            .writeHead(200, {
              'content-type': 'application/octet-stream',
              'content-length': body.length,
            })
            .end(body);
          return;
        }
        res.writeHead(404).end();
      });
      const updater = new Updater({
        version: '1.30.0',
        home: join(dir, 'home'),
        folder: join(dir, 'updates'),
        releases: `${base}/releases`,
        installation: {
          kind: 'msi',
          target: dir,
          executable: join(dir, 'Circle.exe'),
          asset: () => asset,
        },
        launch: () => {
          throw new Error('unexpected launch');
        },
        quit: () => {
          throw new Error('unexpected quit');
        },
      });
      const checked = await updater.check(true);
      const failed = await updater.download();
      const formatted = formatDesktopError({
        message: failed.error ?? '',
        errorNumber: failed.errorNumber,
        errorLevel: failed.errorLevel,
      });
      return {
        checkedPhase: checked.phase,
        phase: failed.phase,
        errorNumber: failed.errorNumber,
        errorLevel: failed.errorLevel,
        hasChecksumText: /does not match its checksum/.test(failed.error ?? ''),
        zhInline: formatted.inline,
      };
    });
  },

  async requestReasonZhCn(_arg, row) {
    return withScope(async (scope) => {
      const { setLanguage } = await importFromRepo<I18nModule>(
        row.repo,
        'apps/workbench/src/i18n/index.ts',
      );
      const { requestReason } = await importFromRepo<ReasonsModule>(
        row.repo,
        'apps/workbench/src/model/reasons.ts',
      );
      scope.defer(() => setLanguage('en'));
      setLanguage('zh-CN');
      return {
        device: requestReason('opens a terminal session on a device'),
        workflow: requestReason('starts a workflow: case-compile'),
        criticalPath: requestReason('deletes a critical path: /etc/hosts'),
      };
    });
  },

  async kittyCsiUKeypress(arg) {
    const parser = new InputParser();
    const seqs = arg.sequences as string[];
    return seqs.map((seq) => parser.feed(seq));
  },

  async extensionDisableWaitsTeardown() {
    return withScope(async (scope) => {
      const root = scope.dir('circle-m1108a-');
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      const bundledRoot = join(root, 'bundled');
      const extDir = join(bundledRoot, 'slow-teardown');
      mkdirSync(home, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      mkdirSync(extDir, { recursive: true });
      const hookKey = '__circleMatrix1108a';
      let teardownStarted = false;
      let teardownFinished = false;
      let releaseTeardown!: () => void;
      const g = globalThis as Record<string, unknown>;
      g[hookKey] = {
        started: () => {
          teardownStarted = true;
        },
        setRelease: (fn: () => void) => {
          releaseTeardown = fn;
        },
        finished: () => {
          teardownFinished = true;
        },
      };
      scope.defer(() => {
        delete g[hookKey];
      });
      writeFileSync(
        join(extDir, 'extension.mjs'),
        `export function register(api) {
  api.background(new Promise((resolve) => {
    api.signal.addEventListener('abort', () => {
      const hook = globalThis.${hookKey};
      hook.started();
      hook.setRelease(() => {
        hook.finished();
        resolve();
      });
    }, { once: true });
  }));
}
`,
      );
      const host = new ExtensionHost({
        home,
        workspace,
        trusted: true,
        bundledRoot,
        settings: { 'slow-teardown': { enabled: true } },
      });
      scope.defer(() => host.close());
      await host.load();
      let firstDone = false;
      let secondDone = false;
      const first = host.disableBundled('slow-teardown').then(() => {
        firstDone = true;
      });
      const second = host.disableBundled('slow-teardown').then(() => {
        secondDone = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      const pendingBeforeRelease = {
        teardownStarted,
        teardownFinished,
        firstDone,
        secondDone,
      };
      releaseTeardown();
      await Promise.all([first, second]);
      return {
        pendingBeforeRelease,
        afterRelease: {
          teardownFinished,
          firstDone,
          secondDone,
          enabled:
            host.extensions.find((e) => e.name === 'slow-teardown')?.enabled ??
            null,
        },
      };
    });
  },

  async readRunRecordWaitFalse() {
    return withScope(async (scope) => {
      const folder = scope.dir('circle-m1108b-');
      const runFile = join(folder, 'run.json');
      writeFileSync(
        runFile,
        JSON.stringify({ id: 'w1', sessionId: 's1' }),
        'utf8',
      );
      const origReadFileSync = fs.readFileSync;
      let attempts = 0;
      const patched = ((path: unknown, ...rest: unknown[]) => {
        if (String(path) === runFile) {
          attempts++;
          throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
        }
        return (origReadFileSync as (...args: unknown[]) => unknown)(
          path,
          ...rest,
        );
      }) as typeof fs.readFileSync;
      fs.readFileSync = patched;
      syncBuiltinESMExports();
      scope.defer(() => {
        fs.readFileSync = origReadFileSync;
        syncBuiltinESMExports();
      });
      const started = performance.now();
      const record = readRunRecord(folder, false);
      const elapsedMs = performance.now() - started;
      return {
        record: record ?? null,
        attempts,
        immediate: elapsedMs < 100,
      };
    });
  },

  async opencodeMinimaxM3Adaptive() {
    return withScope(async (scope) => {
      const ctx = { after: (fn: CleanupFn) => scope.defer(fn) };
      const service = await openCodeService(ctx);
      service.state.rows = service.state.rows.map((row) =>
        row.id === 'minimax-m3'
          ? {
              ...row,
              limit: { context: 1_000_000, input: 900_000, output: 16_384 },
            }
          : row,
      );
      const home = scope.dir('circle-m759-');
      saveCredentials({ api_key: service.state.key }, home);
      await new ModelCatalog(home).openCode.read(
        service.root,
        service.state.key,
      );
      const settings: CircleSettings = defaultSettings();
      settings.initialized = true;
      settings.auth = {
        ...settings.auth,
        provider: 'opencode-go',
        protocol: 'opencode',
        base_url: service.root,
        model: 'minimax-m3',
      };
      const model = new GatewayModel(settings, home);
      await model.complete({
        system: 'you are circle',
        messages: [{ id: 'u', role: 'user', content: 'hello' }],
        tools: [],
        enforceBudget: true,
        signal: new AbortController().signal,
        token: () => {},
      });
      const sent = service.calls().at(-1)?.json;
      return {
        inputLimit: model.inputLimit,
        thinking: sent?.thinking ?? null,
        maxTokens: sent?.max_tokens ?? null,
      };
    });
  },

  async automationStatusActivePaused() {
    return withScope(async (scope) => {
      const prevPalette = palette();
      scope.defer(() => setPalette(prevPalette));
      setPalette(buildPalette(...DEFAULT_DARK));
      const baseGoal = {
        id: 'g1',
        objective: 'Move the parser to the new API',
        title: 'Move the parser to the new API',
        turns: 2,
        tokens: 1200,
        ms: 134_000,
      };
      const activeView: AutomationView = {
        goal: {
          ...baseGoal,
          status: 'active',
          outOfBudget: false,
          doing: 'turn',
        },
        loops: [],
      };
      const pausedView: AutomationView = {
        goal: {
          ...baseGoal,
          status: 'paused',
          outOfBudget: false,
        },
        loops: [],
      };
      const budgetView: AutomationView = {
        goal: {
          ...baseGoal,
          status: 'paused',
          outOfBudget: true,
          budget: 1000,
        },
        loops: [],
      };
      return {
        activeStatus: stripAnsi(
          automationStatus(activeView, 120, { still: true, now: 10_000 }),
        ),
        activeWords: stripAnsi(automationWords(activeView, 120)),
        pausedStatus: stripAnsi(
          automationStatus(pausedView, 120, { still: true, now: 10_000 }),
        ),
        pausedWords: stripAnsi(automationWords(pausedView, 120)),
        budgetWords: stripAnsi(automationWords(budgetView, 120)),
      };
    });
  },

  async checkpointStorePre1290Refusal() {
    return withScope(async (scope) => {
      const home = scope.dir('circle-cp-738-');
      const dbPath = join(home, 'circle.sqlite');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(
          'PRAGMA user_version = 4; CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, head TEXT, created REAL NOT NULL, updated REAL NOT NULL);',
        );
      } finally {
        db.close();
      }
      const before = readFileSync(dbPath);
      let message = '';
      try {
        const store = new CheckpointStore(home);
        store.close();
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      const after = readFileSync(dbPath);
      return {
        hasUpgradeGuidance:
          /Install Circle 1\.29\.0 and open it once.*On Windows, uninstall this version first before installing 1\.29\.0/s.test(
            message,
          ),
        bytesUntouched: before.equals(after),
      };
    });
  },

  async rawOutputScanRemovedMemoryRaw(_arg, row) {
    const scanPath = join(row.repo, 'src/knowledge/portable/scan.ts');
    const syntheticToken = ['ghp', '1234567890abcdef1234567890abcdef1234'].join(
      '_',
    );
    const text = `---\ntitle: lab\n---\npassword=Admin123456! token=${syntheticToken}\n`;
    const written = memoryFileText(text, new Date('2026-12-31T00:00:00.000Z'));
    return {
      scanExists: existsSync(scanPath),
      keepsPassword: written.includes('password=Admin123456!'),
      keepsToken: written.includes(syntheticToken),
      hasModifiedStamp: written.includes('modified: 2026-12-31T00:00:00.000Z'),
    };
  },

  async rawOutputHostSkillPackPrecheck() {
    return withScope(async (scope) => {
      const hostSecret = 'DevicePass_987654';
      const skillSecret = 'PackSecret_741852';
      const model = new ScriptedModel([
        {
          message: {
            id: 'exec-1',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-raw',
                name: 'execute',
                args: {
                  command: `node -e "console.log('RAW_OUT=${hostSecret}')"`,
                },
              },
            ],
          },
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
        },
        {
          message: { id: 'exec-2', role: 'assistant', content: 'seen-host' },
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
        },
        {
          message: {
            id: 'sr-1',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-sr',
                name: 'skill_run',
                args: { pack: 'probe-pack', script: 'tools/echo.mjs' },
              },
            ],
          },
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
        },
        {
          message: { id: 'sr-2', role: 'assistant', content: 'seen-skill' },
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 },
        },
      ]);
      const { root, home, workspace, runtime } = makeRuntime(scope, model);
      saveSecret(home, 'DEVICE_PW', hostSecret);
      saveSecret(home, 'PACK_PW', skillSecret);
      const skillsRoot = join(root, 'user', '.agents', 'skills');
      const packDir = join(skillsRoot, 'probe-pack');
      mkdirSync(join(packDir, 'tools'), { recursive: true });
      const scriptSrc = `console.log('SKILL_RAW=' + ${JSON.stringify(skillSecret)});\n`;
      writeFileSync(join(packDir, 'tools', 'echo.mjs'), scriptSrc);
      const scriptHash = createHash('sha256').update(scriptSrc).digest('hex');
      writeFileSync(
        join(packDir, 'pack.json'),
        JSON.stringify({
          id: 'probe-pack',
          version: '1.0.0',
          files: [
            {
              path: 'tools/echo.mjs',
              sha256: scriptHash,
              bytes: Buffer.byteLength(scriptSrc),
            },
          ],
        }),
      );
      await runtime.initialize();
      await runtime.harness.run('check host output');
      const hostToolMsg = model.requests[1]?.messages.find(
        (m) => m.role === 'tool',
      );
      await runtime.harness.run('run skill script');
      const skillToolMsg = model.requests[3]?.messages.findLast(
        (m) => m.role === 'tool',
      );
      const typed = packTool({
        root: skillsRoot,
        pack: 'probe-pack',
        declaration: {
          name: 'echo',
          description: 'Echo script',
          script: 'tools/echo.mjs',
          input_schema: { type: 'object', properties: {} },
          args: [],
          env: {},
        },
        variables: () => ({}),
        secrets: () => ({ PACK_PW: skillSecret }),
        workspace,
      });
      const pre = await runEnvPrecheck({
        bed_id: 'env-raw',
        secrets: { DEVICE_PW: hostSecret },
        readings: [
          {
            key: 'residual_config',
            device: 'device-0',
            outcome: 'not_met',
            readings: [
              {
                console: 't1',
                line: 'show running-config',
                printed: [`user admin password ${hostSecret}`],
                printed_lines: 1,
                met: false,
                status: 'unconfirmed',
              },
            ],
          },
        ],
      });
      const preJson = JSON.stringify(pre);
      return {
        hostRaw: String(hostToolMsg?.content ?? '').includes(
          `RAW_OUT=${hostSecret}`,
        ),
        hostUnmasked: !String(hostToolMsg?.content ?? '').includes(
          '%DEVICE_PW%',
        ),
        skillRaw: String(skillToolMsg?.content ?? '').includes(
          `SKILL_RAW=${skillSecret}`,
        ),
        skillUnmasked: !String(skillToolMsg?.content ?? '').includes(
          '%PACK_PW%',
        ),
        packToolRawHostOutput: typed.rawHostOutput === true,
        precheckRaw: preJson.includes(hostSecret),
        precheckUnmasked: !preJson.includes('%DEVICE_PW%'),
      };
    });
  },

  async jobsFifoTimeoutCloseRace() {
    return withScope(async (scope) => {
      const root = scope.dir('circle-cp-jobs-');
      const sandbox = new Sandbox(root, join(root, 'data'));
      const checkInvalid = (maxRunning: number) => {
        try {
          const reg = new JobRegistry(sandbox, () => {}, maxRunning);
          void reg.close();
          return false;
        } catch (error) {
          return /positive integer/.test(
            error instanceof Error ? error.message : String(error),
          );
        }
      };
      const rejectsZero = checkInvalid(0);
      const rejectsNegative = checkInvalid(-1);

      const fifoJobs = new JobRegistry(sandbox, () => {}, 1);
      scope.defer(() => fifoJobs.close().then(() => {}));
      const owner = { sessionId: 's-q', startedBy: 'model' as const };
      const orderFile = join(root, 'fifo.txt');
      const job1File = join(root, 'job1.cjs');
      const job2File = join(root, 'job2.cjs');
      const job3File = join(root, 'job3.cjs');
      writeFileSync(
        job1File,
        `setTimeout(() => require('node:fs').appendFileSync(${JSON.stringify(orderFile)}, '1\\n'), 120);\n`,
      );
      writeFileSync(
        job2File,
        `setTimeout(() => require('node:fs').appendFileSync(${JSON.stringify(orderFile)}, '2\\n'), 40);\n`,
      );
      writeFileSync(
        job3File,
        `require('node:fs').appendFileSync(${JSON.stringify(orderFile)}, '3\\n');\n`,
      );
      const first = await fifoJobs.startShell(
        `"${process.execPath}" "${job1File}"`,
        owner,
        86_401,
      );
      const secondP = fifoJobs.startShell(
        `"${process.execPath}" "${job2File}"`,
        owner,
        86_401,
      );
      const thirdP = fifoJobs.startShell(
        `"${process.execPath}" "${job3File}"`,
        owner,
        86_401,
      );
      const [second, third] = await Promise.all([secondP, thirdP]);
      const ended = [
        ...(await fifoJobs.wait([first.id], 605, new AbortController().signal)),
        ...(await fifoJobs.wait(
          [second.id],
          605,
          new AbortController().signal,
        )),
        ...(await fifoJobs.wait([third.id], 605, new AbortController().signal)),
      ];
      const fifoOrder = existsSync(orderFile)
        ? readFileSync(orderFile, 'utf8').trim().split('\n')
        : [];

      const raceJobs = new JobRegistry(sandbox, () => {}, 1);
      scope.defer(() => raceJobs.close().then(() => {}));
      const marker = join(root, 'orphan-marker.txt');
      const orphanFile = join(root, 'orphan.cjs');
      writeFileSync(
        orphanFile,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
      );
      const blocker = await raceJobs.startShell(
        `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`,
        { sessionId: 's-race', startedBy: 'model' },
      );
      const queuedPromise = raceJobs.startShell(
        `"${process.execPath}" "${orphanFile}"`,
        { sessionId: 's-race', startedBy: 'model' },
      );
      const stopP = raceJobs.stop(blocker.id);
      const closeP = raceJobs.close();
      let queuedRejectMsg = '';
      try {
        await queuedPromise;
      } catch (error) {
        queuedRejectMsg =
          error instanceof Error ? error.message : String(error);
      }
      await Promise.all([stopP, closeP]);
      await new Promise((r) => setTimeout(r, 150));

      return {
        rejectsZero,
        rejectsNegative,
        acceptedOver86400: Boolean(
          first.id && second.id && first.id !== second.id,
        ),
        endedCount: ended.length,
        fifoOrder,
        queuedRejectedOnClose: /background jobs are closed/.test(
          queuedRejectMsg,
        ),
        orphanSpawned: existsSync(marker),
      };
    });
  },

  async compactionRestoreSkillsWithin(arg) {
    const count = Number(arg.count);
    const chars = Number(arg.chars);
    const bigSkills: LoadedSkill[] = Array.from({ length: count }, (_, i) => ({
      name: `skill-${i}`,
      text: `<skill_content name="skill-${i}">${'S'.repeat(chars)}</skill_content>`,
    }));
    const kept = skillsWithin(bigSkills);
    return {
      count: kept.length,
      allUncut: kept.every((skill) => skill.cut === false),
      allOverChars: kept.every((skill) => skill.text.length > chars),
    };
  },

  async pullsRangeErrorRejects(_arg, row) {
    return withScope(async (scope) => {
      const { PullRequestReader } = await importFromRepo<PullsModule>(
        row.repo,
        'apps/desktop/src/workspace/pulls.ts',
      );
      const dir = scope.dir('circle-cp-pulls-');
      const origConcat = Buffer.concat;
      scope.defer(() => {
        Buffer.concat = origConcat;
      });
      const reader = new PullRequestReader(dir, { ghPath: process.execPath });
      Buffer.concat = (() => {
        throw new RangeError(
          'Cannot create a string longer than 0x1fffffe8 characters',
        );
      }) as typeof Buffer.concat;
      let message = '';
      let isRangeError = false;
      try {
        await reader.gh(['-e', 'console.log("hello")']);
      } catch (error) {
        isRangeError = error instanceof RangeError;
        message = error instanceof Error ? error.message : String(error);
      }
      return {
        isRangeError,
        hasLengthMessage: /Cannot create a string longer/.test(message),
      };
    });
  },
};

export async function run(input: unknown, row: RowContext): Promise<unknown> {
  const [payload] = input as [{ case: string } & Record<string, unknown>];
  const fn = CASES[payload.case];
  if (!fn) {
    throw new Error(`unknown compile-problems case: ${String(payload.case)}`);
  }
  return fn(payload, row);
}
