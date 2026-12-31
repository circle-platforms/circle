// Shared runtime/harness adapter for tests/rows/*.json rows that need
// ScriptedModel, AgentRuntime, Harness, SessionApp, SessionAutomation,
// ContextManager, ExtensionHost, secret_prompt, or isolated temp dirs.
import { randomUUID } from 'node:crypto';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { mock } from 'node:test';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { ApprovalPolicy, ApprovalStore } from '../../../src/approvals.js';
import { askVerdict, UnusableReply } from '../../../src/automation_review.js';
import { CheckpointStore } from '../../../src/checkpoint_store.js';
import { fileBlocks, fileMentions } from '../../../src/cli.js';
import { ContextManager } from '../../../src/context_middleware.js';
import type { CircleEvent } from '../../../src/events.js';
import { ExtensionHost } from '../../../src/extensions.js';
import { Harness } from '../../../src/harness.js';
import { HeadlessProgress, runPrint } from '../../../src/headless.js';
import { stripAnsi } from '../../../src/ink/string_width.js';
import { GatewayModel } from '../../../src/model.js';
import { formatCosts, messageCosts } from '../../../src/pricing.js';
import { providerInputEstimate } from '../../../src/request_budget.js';
import { AgentRuntime, type RuntimeOptions } from '../../../src/runtime.js';
import {
  createRequest,
  pollAnswer,
  requestsDir,
  SecretPromptTimeout,
  submitAnswer,
} from '../../../src/secret_prompt.js';
import { saveSecret } from '../../../src/secrets.js';
import { SessionAutomation } from '../../../src/session_automation.js';
import {
  fallbackTitle,
  titleConversation,
} from '../../../src/session_title.js';
import {
  defaultSettings,
  isFolderTrusted,
  loadSettings,
  saveCredentials,
  saveSettings,
  settingsForRun,
  trustFolder,
  untrustFolder,
  withPrivateJsonLock,
} from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import { SessionApp } from '../../../src/tui/session_app.js';
import { footerRow } from '../../../src/tui/status_rows.js';
import { TurnStatus } from '../../../src/tui/turn_status.js';
import {
  emptyUsage,
  type ChatModel,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.js';
import { Watch } from '../../../src/watch.js';

const LONG_PROMPT =
  'please help me fix the login bug in the authentication service that returns 500 when the session cookie is missing';
const permissionsHold =
  process.platform !== 'win32' && process.getuid?.() !== 0;

function makeRoot(prefix = 'circle-row-rt-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function instructionCeilingFor(workspace: string): string {
  const target = resolve(workspace);
  const root = realpathSync.native(tmpdir());
  const rel = relative(root, target);
  if (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  ) {
    const first = rel.split(sep)[0];
    if (first && first !== '..') return join(root, first);
  }
  return target;
}

function makeFolders(root: string) {
  const paths = {
    root,
    home: join(root, 'home'),
    workspace: join(root, 'workspace'),
    userHome: join(root, 'user'),
    packs: join(root, 'packs'),
  };
  for (const p of [paths.home, paths.workspace, paths.userHome, paths.packs])
    mkdirSync(p, { recursive: true });
  return paths;
}

function isolatedRuntime(
  paths: ReturnType<typeof makeFolders>,
  model: ChatModel,
  extra: Partial<RuntimeOptions> = {},
): AgentRuntime {
  return new AgentRuntime({
    home: paths.home,
    workspace: paths.workspace,
    userHome: paths.userHome,
    instructionCeiling: instructionCeilingFor(paths.workspace),
    settings: trustFolder(defaultSettings(), paths.workspace),
    model,
    headless: true,
    bundledExtensions: false,
    screenshot: false,
    ...extra,
  });
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  timeout = 10_000,
  label = 'expected state',
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
    await new Promise((done) => setTimeout(done, 15));
  }
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const msgReply = (
  content: string,
  calls: Message['tool_calls'] = [],
  tokens = 2,
): ModelResponse => ({
  message: {
    id: randomUUID(),
    role: 'assistant',
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
  },
  usage: { ...emptyUsage(), input_tokens: tokens, output_tokens: 1 },
});

const verdictReply = (status: string, reason: string) =>
  msgReply(JSON.stringify({ status, reason }));

const workflowCall = (id: string, args: Record<string, unknown>) =>
  msgReply('', [{ id, name: 'workflow', args }]);

const structuredCall = (id: string, args: Record<string, unknown>) =>
  msgReply('', [{ id, name: 'structured_output', args }]);

const META = (name: string, phases: string[] = []) =>
  `export const meta = { name: '${name}', description: 'Run ${name}', phases: ${JSON.stringify(phases.map((title) => ({ title })))} }\n`;

type AskerReply =
  | ModelResponse
  | ((request: ModelRequest) => ModelResponse | Promise<ModelResponse>);

function modelByAsker(scripts: Record<string, AskerReply[]>): ScriptedModel {
  const counts = new Map<string, number>();
  const requests: ModelRequest[] = [];
  const model = new ScriptedModel();
  model.requests = requests;
  model.complete = async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const key = request.messages.find((m) => m.role === 'user')?.content ?? '';
    const match = Object.keys(scripts).find(
      (k) => key === k || key.includes(k),
    );
    if (!match) throw new Error(`no script for asker: ${key.slice(0, 120)}`);
    const index = counts.get(match) ?? 0;
    counts.set(match, index + 1);
    const list = scripts[match]!;
    const item = list[index] ?? list.at(-1)!;
    return typeof item === 'function' ? await item(request) : item;
  };
  return model;
}

function requestsOf(
  model: ScriptedModel,
  key: string,
): Omit<ModelRequest, 'signal' | 'token'>[] {
  return model.requests.filter((r) =>
    (r.messages.find((m) => m.role === 'user')?.content ?? '').includes(key),
  );
}

function follow(runtime: AgentRuntime, model: ScriptedModel) {
  let wake = () => {};
  let ready = new Promise<void>((resolve) => (wake = resolve));
  const notify = () => {
    wake();
    ready = new Promise<void>((resolve) => (wake = resolve));
  };
  const off = runtime.bus.subscribe(notify);
  const complete = model.complete.bind(model);
  model.complete = async (...args) => {
    notify();
    const out = await complete(...args);
    notify();
    return out;
  };
  const when = async (check: () => boolean, timeout = 10_000) => {
    const deadline = Date.now() + timeout;
    while (!check()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for automation state');
      await Promise.race([ready, delay(left)]);
    }
  };
  return { when, off };
}

function addManualJob(runtime: AgentRuntime, title: string): () => void {
  let done = () => {};
  runtime.jobs.startWatch(new Watch(title, () => null, { interval_s: 60 }), {
    sessionId: runtime.session.id,
    startedBy: 'model',
  });
  const job = runtime.jobs.list(runtime.session.id).at(-1)!;
  done = () => {
    void runtime.jobs.stop(job.id, 'finished');
  };
  return done;
}

class TitleModel implements ChatModel {
  model = 'title-model';
  sideRequests = true;
  requests: ModelRequest[] = [];
  failTitle = false;
  thinking?: string;
  scriptedTitles?: string[];
  private release!: () => void;
  private gate: Promise<void>;
  constructor(
    private answer: string,
    private title: string,
  ) {
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  releaseTitle(): void {
    this.release();
  }
  async complete(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const titleCall = request.maxTokens === Harness.titleOutputTokens;
    if (titleCall && this.failTitle) throw new Error('title exploded');
    if (titleCall) await this.gate;
    const content = titleCall
      ? (this.scriptedTitles?.shift() ?? this.title)
      : this.answer;
    if (content && !titleCall) request.token(content);
    return {
      message: {
        id: randomUUID(),
        role: 'assistant',
        content,
        ...(titleCall && this.thinking ? { thinking: this.thinking } : {}),
      },
      usage: emptyUsage(),
    };
  }
}

class AbortedTitleModel implements ChatModel {
  model = 'aborted-title-model';
  sideRequests = true;
  titleCalls = 0;
  async complete(request: ModelRequest): Promise<ModelResponse> {
    if (request.maxTokens === Harness.titleOutputTokens) {
      this.titleCalls++;
      throw Object.assign(
        new Error('The operation was aborted due to timeout'),
        { name: 'AbortError' },
      );
    }
    request.token('done');
    return {
      message: { id: randomUUID(), role: 'assistant', content: 'done' },
      usage: emptyUsage(),
    };
  }
}

function makeHarness(root: string, model: ChatModel, holdTitle = false) {
  const store = new CheckpointStore(root);
  const session = store.create(root, model.model);
  const policy = new ApprovalPolicy(
    new ApprovalStore(join(root, 'approvals')),
    root,
  );
  return {
    store,
    session,
    harness: new Harness({
      model,
      tools: [],
      store,
      session,
      policy,
      system: 'test',
      holdTitle,
    }),
  };
}

function closeSessionApp(app: SessionApp): void {
  const ui = app as unknown as {
    flashTimer?: ReturnType<typeof setTimeout>;
    input?: { close: () => void };
    interactions?: { close: () => void };
    off?: () => void;
    offSignals?: () => void;
  };
  ui.off?.();
  ui.offSignals?.();
  if (ui.flashTimer) clearTimeout(ui.flashTimer);
  ui.input?.close();
  ui.interactions?.close();
}

export async function run(rawInput: unknown): Promise<unknown> {
  const input = rawInput as Record<string, unknown>;
  const kind = String(input.kind ?? '');

  if (kind === 'session-app-file-blocks') {
    const root = makeRoot('circle-row-app-files-');
    const home = join(root, 'home');
    const here = join(root, 'here');
    const workspace = join(root, 'workspace');
    for (const d of [home, here, workspace]) mkdirSync(d, { recursive: true });
    const value = 'command-line-private-value';
    writeFileSync(
      join(here, 'notes.txt'),
      `remember this: ${value} of operator\n`,
    );
    saveSecret(home, 'API_TOKEN', value);
    saveSecret(home, 'OLD_PASSWORD', 'operator');
    let saved = trustFolder(defaultSettings(), workspace);
    saved.initialized = true;
    saved.auth.base_url = 'http://127.0.0.1:9/v1';
    saved.auth.model = 'saved-model';
    saveSettings(saved, home);
    const app = new SessionApp(workspace, home, loadSettings(home));
    const ui = app as unknown as {
      screen: { render: () => void };
      submit?: (message: string) => void;
    };
    ui.screen.render = () => {};
    const model = new ScriptedModel(
      ['seen', 'then'].map((content) => ({
        message: { id: content, role: 'assistant', content },
      })),
    );
    const runtime = new AgentRuntime({
      workspace,
      home,
      userHome: join(root, 'user'),
      instructionCeiling: instructionCeilingFor(workspace),
      settings: app.settings,
      model,
      headless: true,
      bundledExtensions: false,
    });
    try {
      app.runtime = runtime;
      await app.begin(
        ['review as operator', 'and then'],
        (shown) => fileBlocks(['notes.txt'], workspace, here, shown),
        ['review as operator @notes.txt'],
      );
      await until(() => model.requests.length === 2 && !runtime.busy);
      const [user, after] = runtime.store
        .messages(runtime.session.id)
        .filter((m) => m.role === 'user');
      const submitted: string[] = [];
      let sawGoalFlag = false;
      ui.submit = (message: string) => void submitted.push(message);
      await app.begin(['/goal follow the plan'], (_, goal) => {
        sawGoalFlag = Boolean(goal);
        return fileMentions(['notes.txt'], workspace, here);
      });
      return {
        display: user!.display,
        content: user!.content,
        modelReceived: model.requests[0]!.messages.at(-1)!.content,
        afterContent: after!.content,
        sawGoalFlag,
        goalSubmitted: submitted[0] ?? '',
      };
    } finally {
      closeSessionApp(app);
      await runtime.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'subagent-output-limit') {
    const mode = String(input.mode ?? 'continue');
    const paths = makeFolders(makeRoot('circle-row-sub-limit-'));
    const assistantMeta = (
      completion: Message['completion'],
      content = '',
    ): Message => ({
      id: randomUUID(),
      role: 'assistant',
      content,
      completion,
    });
    if (mode === 'continue') {
      const model = new ScriptedModel([
        {
          message: {
            ...assistantMeta({ reason: 'tool_calls' }),
            tool_calls: [
              {
                id: 'child-task',
                name: 'task',
                args: {
                  description: 'write it',
                  subagent_type: 'general-purpose',
                },
              },
            ],
          },
        },
        ...[1, 2, 3].map((part) => ({
          message: {
            ...assistantMeta(
              {
                reason: 'length',
                provider_reason: 'length',
                output_limit: 32000,
              },
              'Writing the script.',
            ),
            tool_calls: [
              {
                id: `child-write-${part}`,
                name: 'write_file',
                args: {},
                raw_args: `{"file_path":"script-${part}.txt","content":"line 1`,
                argument_error:
                  'tool arguments must be a JSON object; repair the call before retrying',
              },
            ],
          },
        })),
        {
          message: {
            ...assistantMeta({ reason: 'tool_calls' }),
            tool_calls: [{ id: 'child-look', name: 'ls', args: { path: '.' } }],
          },
        },
        { message: assistantMeta({ reason: 'stop' }, 'the report') },
        { message: assistantMeta({ reason: 'stop' }, 'done') },
      ]);
      const runtime = isolatedRuntime(paths, model);
      try {
        await runtime.initialize();
        const result = await runtime.harness.run('parent work');
        const report = runtime.harness.messages.find(
          (m) => m.tool_call_id === 'child-task',
        )!;
        const next = model.requests[2]!.messages;
        return {
          answer: result.answer,
          reportIsError: report.status === 'error',
          reportHasText: report.content.includes('the report'),
          nextLastInternal: next.at(-1)?.internal ?? null,
          prevToolCallId: next.at(-2)?.tool_call_id ?? null,
          prevStatus: next.at(-2)?.status ?? null,
          hasLoopGuard: model.requests[5]!.messages.some(
            (m) => m.internal === 'loop-guard',
          ),
        };
      } finally {
        await runtime.close();
        rmSync(paths.root, { recursive: true, force: true });
      }
    }

    const model = new ScriptedModel([
      {
        message: {
          ...assistantMeta({ reason: 'tool_calls' }),
          tool_calls: [
            {
              id: 'child-task',
              name: 'task',
              args: {
                description: 'child work',
                subagent_type: 'general-purpose',
              },
            },
          ],
        },
        usage: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0 },
      },
      ...[1, 2, 3, 4].map((time) => ({
        message: {
          ...assistantMeta(
            { reason: 'length', provider_reason: 'max_tokens' },
            'child partial',
          ),
          tool_calls: [
            {
              id: `child-write-${time}`,
              name: 'write_file',
              args: { file_path: 'child-effect', content: 'must not write' },
            },
          ],
        },
        usage: { input_tokens: 3, output_tokens: 4, cache_read_tokens: 0 },
      })),
      {
        message: assistantMeta({ reason: 'stop' }, 'child failed safely'),
        usage: { input_tokens: 5, output_tokens: 6, cache_read_tokens: 0 },
      },
    ]);
    const runtime = isolatedRuntime(paths, model);
    const events: CircleEvent[] = [];
    runtime.bus.subscribe((e) => events.push(e));
    try {
      await runtime.initialize();
      const result = await runtime.harness.run('parent work');
      const report = runtime.harness.messages.find(
        (m) => m.tool_call_id === 'child-task',
      )!;
      const childFailure = events.find(
        (e) => e.kind === 'run_error' && Boolean(e.tags.subagent),
      );
      return {
        answer: result.answer,
        requestCount: model.requests.length,
        childEffectExists: existsSync(join(paths.workspace, 'child-effect')),
        childToolStarts: events.filter(
          (e) => e.kind === 'tool_start' && Boolean(e.tags.subagent),
        ).length,
        failureKind: childFailure?.payload.completion_failure ?? null,
        reportStatus: report.status ?? null,
        reportMentionsOutputLimit: /output limit/i.test(report.content),
      };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'context-prepare-ends') {
    const root = makeRoot('circle-row-ctx-');
    const store = new CheckpointStore(root);
    try {
      const session = store.create(root, 'test');
      const ending = '\nCommand ended: timeout\nExit code: 3';
      store.append(session.id, [
        { id: 'user', role: 'user', content: 'go' },
        {
          id: 'a1',
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'long', name: 'execute', args: {} }],
        },
        {
          id: 't1',
          role: 'tool',
          tool_call_id: 'long',
          name: 'execute',
          content: 'first line\n' + 'x'.repeat(90000) + ending,
        },
      ]);
      const manager = new ContextManager(store, join(root, 'data'), {
        autoCompact: false,
        offloadChars: 1650,
      });
      const projected = await manager.prepare(
        session.id,
        new ScriptedModel(),
        '',
        [],
        new AbortController().signal,
      );
      const longMsg = projected.find((m) => m.role === 'tool')!.content;
      return {
        mentionsSavedPath: /Full output saved at \/large_tool_results\//.test(
          longMsg,
        ),
        hasFirstLine: longMsg.includes('\n\nfirst line\n'),
        endsWithExit: longMsg.endsWith(ending),
        lengthUnder2800: longMsg.length < 2800,
      };
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'extension-model-receipts') {
    const root = makeRoot('circle-row-ext-rcpt-');
    const server = createServer(async (req, res) => {
      let data = '';
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      const estimate = providerInputEstimate({
        system: body.system,
        messages: body.messages,
        tools: body.tools,
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({
            choices: [
              { index: 0, delta: { content: 'answer' }, finish_reason: 'stop' },
            ],
            usage: {
              prompt_tokens: Math.round(estimate * 0.5),
              completion_tokens: 5,
            },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
    try {
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const port = (server.address() as { port: number }).port;
      saveCredentials({ api_key: 'synthetic-only' }, root);
      const settings = defaultSettings();
      settings.auth = {
        ...settings.auth,
        protocol: 'openai',
        base_url: `http://127.0.0.1:${port}/v1`,
        model: 'fixture',
      };
      settings.models.fixture = {
        context_window: 32000,
        input_limit: 32000,
        output_limit: 4096,
      };
      const model = new GatewayModel(settings, root, undefined, {
        wait: async () => {},
      });
      const wrapper = new ExtensionHost({
        workspace: root,
        home: root,
        trusted: false,
      }).model(model);
      wrapper.noteInputReceipt!(1000, 500);
      const wrapperFactor = wrapper.estimateFactorFor!(1000)!;
      const modelFactor = model.inputEstimateFactor!;
      wrapper.noteInputReceipt!(1000, 500, false);
      return {
        reportsAttempts: wrapper.reportsAttempts,
        wrapperFactorCloseTo055: Math.abs(wrapperFactor - 0.55) < 0.001,
        modelFactorCloseTo055: Math.abs(modelFactor - 0.55) < 0.001,
        afterNoCacheFactor: wrapper.estimateFactorFor!(1000),
      };
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'extension-model-side-requests') {
    const root = makeRoot('circle-row-ext-side-');
    try {
      const baseModel = Object.assign(new ScriptedModel(), {
        sideRequests: true,
      });
      const wrapped = new ExtensionHost({
        workspace: root,
        home: root,
        trusted: false,
        bundledRoot: false,
      }).model(baseModel);
      return { sideRequests: Boolean(wrapped.sideRequests) };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'print-goal-stuck-jobs') {
    return await withEnv(
      { CIRCLE_GOAL_CHECKIN_MINUTES: '0', CIRCLE_JOB_WAIT: '0.2' },
      async () => {
        const paths = makeFolders(makeRoot('circle-row-print-goal-'));
        const model = new ScriptedModel();
        const runtime = isolatedRuntime(paths, model);
        const script: NonNullable<
          ConstructorParameters<typeof ScriptedModel>[0]
        > = [
          () => {
            runtime.jobs.startWatch(
              new Watch('dev server', () => null, { interval_s: 0.01 }),
              { sessionId: runtime.session.id, startedBy: 'model' },
            );
            return Promise.resolve(msgReply('the server runs'));
          },
          verdictReply('wait', 'the server has to answer first'),
        ];
        // Drive ScriptedModel via queued replies
        const patched = new ScriptedModel(script);
        Object.assign(runtime.harness, { model: patched });
        const out: string[] = [];
        const err: string[] = [];
        const realOut = process.stdout.write.bind(process.stdout);
        const realErr = process.stderr.write.bind(process.stderr);
        const outMock = mock.method(process.stdout, 'write', ((
          chunk: unknown,
          ...rest: never[]
        ) => {
          if (typeof chunk !== 'string')
            return realOut(chunk as never, ...rest);
          out.push(chunk);
          return true;
        }) as never);
        const errMock = mock.method(process.stderr, 'write', ((
          chunk: unknown,
          ...rest: never[]
        ) => {
          if (typeof chunk !== 'string')
            return realErr(chunk as never, ...rest);
          err.push(chunk);
          return true;
        }) as never);
        try {
          const code = await runPrint(runtime, ['/goal start the server'], {
            progress: new HeadlessProgress(false, false, (line) =>
              err.push(line + '\n'),
            ),
          });
          return {
            code,
            stdout: out.join(''),
            stderr: err.join(''),
            requests: patched.requests.length,
          };
        } finally {
          outMock.mock.restore();
          errMock.mock.restore();
          await runtime.close();
          rmSync(paths.root, { recursive: true, force: true });
        }
      },
    );
  }

  if (kind === 'private-json-lock') {
    const root = makeRoot('circle-row-lock-');
    try {
      const results: Record<string, unknown> = {};
      for (const code of ['EPERM', 'EBUSY']) {
        const pathA = join(root, `acq-${code}.json`);
        const origMkdir = fs.mkdirSync;
        let acqAttempts = 0;
        let acqOps = 0;
        const m1 = mock.method(fs, 'mkdirSync', ((
          folder: fs.PathLike,
          options: unknown,
        ) => {
          if (folder === `${pathA}.lock` && ++acqAttempts === 1)
            throw Object.assign(new Error('temporary sharing violation'), {
              code,
            });
          return origMkdir(folder, options as fs.MakeDirectoryOptions);
        }) as typeof fs.mkdirSync);
        try {
          withPrivateJsonLock(pathA, () => {
            acqOps++;
            writeFileSync(pathA, 'committed');
          });
        } finally {
          m1.mock.restore();
        }
        results[`acquire_${code}`] = {
          attempts: acqAttempts,
          ops: acqOps,
          file: readFileSync(pathA, 'utf8'),
          lockLeft: existsSync(`${pathA}.lock`),
        };

        const pathB = join(root, `rel-${code}.json`);
        const origRmdir = fs.rmdirSync;
        let relAttempts = 0;
        let relOps = 0;
        const m2 = mock.method(fs, 'rmdirSync', (folder: fs.PathLike) => {
          if (folder === `${pathB}.lock` && ++relAttempts === 1)
            throw Object.assign(new Error('temporary sharing violation'), {
              code,
            });
          return origRmdir(folder);
        });
        try {
          withPrivateJsonLock(pathB, () => {
            relOps++;
            writeFileSync(pathB, 'committed');
          });
        } finally {
          m2.mock.restore();
        }
        results[`release_${code}`] = {
          attempts: relAttempts,
          ops: relOps,
          file: readFileSync(pathB, 'utf8'),
          lockLeft: existsSync(`${pathB}.lock`),
        };
      }

      // Persistent EACCES acquire
      const pathAcqDeny = join(root, 'deny-acq.json');
      const acqDenied = Object.assign(new Error('denied'), { code: 'EACCES' });
      const origMkdir = fs.mkdirSync;
      let acqDenyAttempts = 0;
      let acqDenyOps = 0;
      let acqSameError = false;
      const m3 = mock.method(fs, 'mkdirSync', ((
        folder: fs.PathLike,
        options: unknown,
      ) => {
        if (folder === `${pathAcqDeny}.lock`) {
          acqDenyAttempts++;
          throw acqDenied;
        }
        return origMkdir(folder, options as fs.MakeDirectoryOptions);
      }) as typeof fs.mkdirSync);
      try {
        withPrivateJsonLock(pathAcqDeny, () => acqDenyOps++);
      } catch (error) {
        acqSameError = error === acqDenied;
      } finally {
        m3.mock.restore();
      }
      results.persistent_acquire_EACCES = {
        sameError: acqSameError,
        retried: acqDenyAttempts > 1,
        ops: acqDenyOps,
        lockLeft: existsSync(`${pathAcqDeny}.lock`),
      };

      // Persistent EACCES release
      const pathRelDeny = join(root, 'deny-rel.json');
      const relDenied = Object.assign(new Error('denied'), { code: 'EACCES' });
      const origRmdir = fs.rmdirSync;
      let relDenyAttempts = 0;
      let relDenyOps = 0;
      let relSameError = false;
      const m4 = mock.method(fs, 'rmdirSync', (folder: fs.PathLike) => {
        if (folder === `${pathRelDeny}.lock`) {
          relDenyAttempts++;
          throw relDenied;
        }
        return origRmdir(folder);
      });
      try {
        withPrivateJsonLock(pathRelDeny, () => {
          relDenyOps++;
          writeFileSync(pathRelDeny, 'committed');
        });
      } catch (error) {
        relSameError = error === relDenied;
      } finally {
        m4.mock.restore();
        rmSync(`${pathRelDeny}.lock`, { recursive: true, force: true });
      }
      results.persistent_release_EACCES = {
        sameError: relSameError,
        retried: relDenyAttempts > 1,
        ops: relDenyOps,
        file: readFileSync(pathRelDeny, 'utf8'),
      };
      return results;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'settings-home-in-workspace') {
    const workspace = makeRoot('circle-row-home-ws-');
    try {
      const home = join(workspace, '.circle');
      let saved = trustFolder(defaultSettings(), workspace);
      saved.initialized = true;
      saved.auth.base_url = 'http://127.0.0.1:9/v1';
      saved.auth.model = 'saved-model';
      saved.theme = 'dark';
      saveSettings(saved, home);
      const { settings, problems } = settingsForRun(home, workspace);
      return {
        problems,
        model: settings.auth.model,
        theme: settings.theme,
      };
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }

  if (kind === 'secret-prompt-lock-deadline') {
    const root = makeRoot('circle-row-secret-');
    try {
      // (a) answer written while lock held past deadline is cleaned
      const reqA = createRequest(root, {
        question: 'password',
        key: 'KEY',
        target_file: join(root, 'env'),
      });
      const releaseA = await lockfile.lock(requestsDir(root), {
        lockfilePath: join(requestsDir(root), '.node-lock'),
      });
      const waitA = pollAnswer(
        root,
        reqA.id,
        new AbortController().signal,
        30,
      ).then(
        () => 'ok',
        (err) => (err instanceof SecretPromptTimeout ? 'timeout' : String(err)),
      );
      await delay(60);
      writeFileSync(join(requestsDir(root), reqA.id + '.answer'), 'late', {
        mode: 0o600,
      });
      await releaseA();
      const resA = await waitA;
      const dirEmptyA = readdirSync(requestsDir(root)).length === 0;

      // (b) answer submitted before deadline is delivered even if checked after
      const reqB = createRequest(root, {
        question: 'password',
        key: 'KEY',
        target_file: join(root, 'env'),
      });
      await submitAnswer(root, reqB.id, 'accepted-in-time');
      const releaseB = await lockfile.lock(requestsDir(root), {
        lockfilePath: join(requestsDir(root), '.node-lock'),
      });
      const waitB = pollAnswer(root, reqB.id, new AbortController().signal, 50);
      await delay(150);
      await releaseB();
      const resB = await waitB;
      const dirEmptyB = readdirSync(requestsDir(root)).length === 0;

      // (c) value entered after deadline is refused
      const reqC = createRequest(root, {
        question: 'password',
        key: 'KEY',
        target_file: join(root, 'env'),
      });
      const releaseC = await lockfile.lock(requestsDir(root), {
        lockfilePath: join(requestsDir(root), '.node-lock'),
      });
      const waitC = pollAnswer(
        root,
        reqC.id,
        new AbortController().signal,
        30,
      ).then(
        () => 'ok',
        (err) => (err instanceof SecretPromptTimeout ? 'timeout' : String(err)),
      );
      await delay(80);
      const lateC = submitAnswer(root, reqC.id, 'too-late').then(
        () => 'accepted',
        (err) => String((err as Error).message),
      );
      await releaseC();
      const [resC, lateResC] = await Promise.all([waitC, lateC]);
      const dirEmptyC = readdirSync(requestsDir(root)).length === 0;

      return {
        lateFileOutcome: resA,
        dirEmptyA,
        acceptedInTime: resB,
        dirEmptyB,
        afterDeadlineOutcome: resC,
        lateSubmitGone: /gone/.test(lateResC),
        dirEmptyC,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'ask-verdict-replies') {
    const goal = {
      id: 'g1',
      objective: 'check evidence',
      status: 'active' as const,
      turns: 0,
      ms: 0,
      tokens: 0,
      reviews: [],
    };
    const one = async (replies: ModelResponse[], includeEfforts = false) => {
      const efforts: Array<string | undefined> = [];
      let i = 0;
      const answer = await askVerdict(goal, {
        ask: async (q) => {
          efforts.push(q.effort);
          return replies[i++] ?? replies.at(-1)!;
        },
      });
      return includeEfforts
        ? { verdict: answer.status, reason: answer.reason, efforts }
        : { verdict: answer.status, reason: answer.reason };
    };
    const cut: ModelResponse = {
      message: {
        id: 'cut',
        role: 'assistant',
        content: '',
        truncated: true,
        completion: { reason: 'length' },
      },
      usage: emptyUsage(),
    };
    let thrownName = '';
    let thrownMsg = '';
    let gAsks = 0;
    try {
      await askVerdict(goal, {
        ask: async () => {
          gAsks++;
          return msgReply(gAsks === 1 ? 'It is complete.' : '{"status":3}');
        },
      });
    } catch (error) {
      thrownName =
        error instanceof UnusableReply
          ? 'UnusableReply'
          : (error as Error).name;
      thrownMsg = (error as Error).message;
    }
    return {
      a: await one([
        msgReply('{"status": "continue", "reason": "还缺"HTTP/2"的结果"}'),
      ]),
      b: await one([msgReply('{"status":"continue","reason":"two\nlines"}')]),
      c: await one([
        msgReply('The set {a, b} is done.\n{"status":"Continue","reason":"c"}'),
      ]),
      d: await one([
        msgReply(
          '{"status":"blocked","reason":"x"}\n{"status":"continue","reason":"y"}',
        ),
      ]),
      e: await one([
        msgReply(
          'So:\n```json\n{"status":"complete","reason":"seen"}\n```\nDone.',
        ),
      ]),
      f: await one(
        [
          cut,
          msgReply('{"status":"complete","reason":"the evidence shows it"}'),
        ],
        true,
      ),
      g: { thrownName, thrownMsg, asks: gAsks },
    };
  }

  if (kind === 'session-automation-jobs-and-resume') {
    const root = makeRoot('circle-row-auto-');
    const store = new CheckpointStore(root);
    const makeDriver = (replies: ModelResponse[]) => {
      const id = store.create(root, 'scripted').id;
      const model = new ScriptedModel(replies);
      const state = { busy: false, message: false, jobs: ['J1 · dev server'] };
      const runs: unknown[] = [];
      const automation = new SessionAutomation({
        sessionId: id,
        store,
        model: () => model.model,
        context: () => [],
        ask: async ({ content, signal, effort, spend }) => {
          const response = await model.complete({
            system: '',
            messages: [{ id: 'q', role: 'user', content }],
            tools: [],
            signal,
            token: () => {},
            ...(effort === undefined ? {} : { effort }),
          });
          spend(response.usage);
          return response;
        },
        writable: () => true,
        messageWaits: () => state.message,
        busy: () => state.busy,
        jobs: () => state.jobs,
        jobNames: () => state.jobs.map((j) => j.split(' · ')[0]!),
        noticeWaits: () => false,
        sendWaiting: async () => {},
        run: async (turn) => {
          runs.push(turn);
          automation.turnStarted({ source: turn.source });
          automation.turnEnded();
        },
        stopTurn: () => {},
        notice: () => {},
        changed: () => {},
        redact: (text) => text,
      });
      return { automation, id, runs, model, goal: () => store.goal(id) };
    };
    const paths = makeFolders(join(root, 'rt'));
    let runtime: AgentRuntime | undefined;
    try {
      const met = makeDriver([verdictReply('complete', 'the page works')]);
      met.automation.goalCommand('mend the login page');
      await delay(0);
      await delay(0);
      const metOut = { status: met.goal()?.status, turns: met.goal()?.turns };
      met.automation.disarm();

      const needs = makeDriver([verdictReply('wait', 'deploy running')]);
      needs.automation.goalCommand('deploy it');
      await delay(0);
      await delay(0);
      const waitBefore = {
        status: needs.goal()?.status,
        jobs: needs.automation.view.goal?.waits?.jobs ?? [],
      };
      needs.automation.goalCommand('pause');
      needs.automation.goalCommand('resume');
      await delay(0);
      const waitAfter = {
        jobs: needs.automation.view.goal?.waits?.jobs ?? [],
        runs: needs.runs.length,
        requests: needs.model.requests.length,
      };
      needs.automation.disarm();

      const locked = makeDriver([verdictReply('blocked', 'password missing')]);
      locked.automation.goalCommand('mend the login page');
      await delay(0);
      await delay(0);
      const lockedPauseBy = locked.goal()?.pause?.by ?? null;
      locked.automation.disarm();

      // Resume goal-note via AgentRuntime
      const ends: Array<() => void> = [];
      const rtModel = new ScriptedModel([
        () => {
          ends.push(addManualJob(runtime!, 'device A'));
          return Promise.resolve(msgReply('it runs'));
        },
        verdictReply('wait', 'device A runs'),
        msgReply('half way'),
        msgReply('the next part'),
        verdictReply('complete', 'both parts ran'),
      ]);
      runtime = isolatedRuntime(paths, rtModel);
      const watcher = follow(runtime, rtModel);
      try {
        runtime.sessionAutomation('goal', 'run both parts');
        await watcher.when(
          () => runtime!.automationView().goal?.doing === 'jobs',
        );
        runtime.interruptGoal();
        await runtime.harness.run('how far are we?');
        ends[0]!();
        await watcher.when(() =>
          runtime!.jobs.hasNotices(runtime!.session.id, true),
        );
        runtime.sessionAutomation('goal', 'resume');
        await watcher.when(
          () => runtime!.store.goal(runtime!.session.id)?.status === 'complete',
        );
        const noticeMsgs = rtModel.requests[3]!.messages;
        const lastNote =
          noticeMsgs.filter((m) => m.internal === 'goal-note').at(-1)
            ?.content ?? '';
        return {
          metOut,
          waitBefore,
          waitAfter,
          lockedPauseBy,
          resumeHasGoalNote:
            /it is active again: that it is paused or over no longer holds/.test(
              lastNote,
            ),
        };
      } finally {
        watcher.off();
      }
    } finally {
      await runtime?.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'goal-end-notices') {
    const root = makeRoot('circle-row-goal-end-');
    const goalNotesOf = (model: ScriptedModel) =>
      model.requests
        .at(-1)!
        .messages.filter((m) => m.internal === 'goal-note')
        .map((m) => m.content);
    const out: Record<string, unknown> = {};
    for (const ends of ['clear', 'limit'] as const) {
      const paths = makeFolders(join(root, ends));
      const stops: Array<() => void> = [];
      let runtime: AgentRuntime | undefined;
      const model = new ScriptedModel([
        () => {
          stops.push(addManualJob(runtime!, 'part 1'));
          return Promise.resolve(msgReply('part 1 runs'));
        },
        ends === 'limit'
          ? verdictReply('limit', 'one turn')
          : verdictReply('wait', 'runs'),
        msgReply('part 1 is done'),
        msgReply('yes'),
      ]);
      runtime = isolatedRuntime(paths, model);
      const watcher = follow(runtime, model);
      try {
        runtime.sessionAutomation('goal', 'run the parts one after another');
        await watcher.when(() =>
          ends === 'limit'
            ? runtime!.store.goal(runtime!.session.id)?.status === 'complete'
            : runtime!.automationView().goal?.doing === 'jobs',
        );
        if (ends === 'clear') runtime.sessionAutomation('goal', 'clear');
        stops[0]!();
        await watcher.when(() =>
          runtime!.jobs.hasNotices(runtime!.session.id, true),
        );
        await runtime.runJobNotices();
        const notesAfterNotice = goalNotesOf(model);
        await runtime.harness.run('are you done?');
        const notesAfterChat = goalNotesOf(model);
        out[ends] = {
          countAfterNotice: notesAfterNotice.length,
          countAfterChat: notesAfterChat.length,
          matchesReason:
            ends === 'clear'
              ? /is no longer set: the user cleared it/.test(
                  notesAfterNotice[0] ?? '',
                )
              : /has ended: the limit written in it is reached/.test(
                  notesAfterNotice[0] ?? '',
                ),
          saysStartNothingMore: /start nothing more for it/.test(
            notesAfterNotice[0] ?? '',
          ),
        };
      } finally {
        watcher.off();
        await runtime.close();
      }
    }

    // Cleared goal still told after visiting another branch
    const branchPaths = makeFolders(join(root, 'branch'));
    const bModel = new ScriptedModel([
      msgReply('hi'),
      msgReply('worked'),
      verdictReply('blocked', 'a key is missing'),
      msgReply('noon'),
      msgReply('you are welcome'),
    ]);
    const bRt = isolatedRuntime(branchPaths, bModel);
    const bWatch = follow(bRt, bModel);
    try {
      await bRt.harness.run('hello');
      const before = bRt.store.get(bRt.session.id)!.head;
      bRt.sessionAutomation('goal', 'delete every log file of the server');
      await bWatch.when(
        () => bRt.store.goal(bRt.session.id)?.status === 'paused' && !bRt.busy,
      );
      bRt.sessionAutomation('goal', 'clear');
      const after = bRt.store.get(bRt.session.id)!.head;
      await bRt.selectBranch(before);
      await bRt.harness.run('what time is it');
      await bRt.selectBranch(after);
      await bRt.harness.run('thanks, what is next');
      const msgs = bModel.requests.at(-1)!.messages.map((m) => m.content);
      out.branchToldCleared = msgs.some((t) => /is no longer set/.test(t));
    } finally {
      bWatch.off();
      await bRt.close();
      rmSync(root, { recursive: true, force: true });
    }
    return out;
  }

  if (kind === 'title-failures-and-retry') {
    const root = makeRoot('circle-row-title-fail-');
    try {
      // Failure fallback (refusal, empty, error)
      const fallbacks: Record<
        string,
        { titleMatchesFallback: boolean; reason: string }
      > = {};
      for (const [label, reply, fail] of [
        ['refusal', 'Sorry, I cannot title this', false],
        ['empty', '', false],
        ['error', 'unused', true],
      ] as const) {
        const dir = join(root, label);
        mkdirSync(dir);
        const model = new TitleModel('done', reply);
        model.failTitle = fail;
        const { harness, store, session } = makeHarness(dir, model, true);
        const notes: string[] = [];
        harness.bus.subscribe((e) => {
          const n = e.payload.model_notice as
            { event?: string; message?: string } | undefined;
          if (n?.event === 'title_failed') notes.push(String(n.message));
        });
        try {
          await harness.run(LONG_PROMPT);
          model.releaseTitle();
          await harness.finishTitle();
          fallbacks[label] = {
            titleMatchesFallback:
              store.get(session.id)!.title === fallbackTitle(LONG_PROMPT),
            reason: notes[0] ?? '',
          };
        } finally {
          store.close();
        }
      }

      // Retry once on next turn about the first message (2 calls total)
      const retryDir = join(root, 'retry');
      mkdirSync(retryDir);
      const retryModel = new TitleModel('done', 'Login bug fix');
      retryModel.releaseTitle();
      retryModel.failTitle = true;
      const retryH = makeHarness(retryDir, retryModel, true);
      let retryTitle = '';
      let retryCalls = 0;
      let retryAboutFirst = false;
      try {
        await retryH.harness.run(LONG_PROMPT);
        await retryH.harness.finishTitle();
        retryModel.failTitle = false;
        await retryH.harness.run('now write the tests for the parser too');
        await retryH.harness.finishTitle();
        retryTitle = retryH.store.get(retryH.session.id)!.title;
        await retryH.harness.run('go on with the documentation of the parser');
        await retryH.harness.finishTitle();
        const asked = retryModel.requests.filter(
          (r) => r.maxTokens === Harness.titleOutputTokens,
        );
        retryCalls = asked.length;
        retryAboutFirst = asked.every((r) =>
          /fix the login bug/.test(r.messages[0]!.content),
        );
      } finally {
        retryH.store.close();
      }

      // Timeout not retried in same turn
      const timeoutDir = join(root, 'timeout');
      mkdirSync(timeoutDir);
      const abortModel = new AbortedTitleModel();
      const abortH = makeHarness(timeoutDir, abortModel, true);
      let abortTitleFallback = false;
      try {
        await abortH.harness.run(LONG_PROMPT);
        await abortH.harness.finishTitle();
        abortTitleFallback =
          abortH.store.get(abortH.session.id)!.title ===
          fallbackTitle(LONG_PROMPT);
      } finally {
        abortH.store.close();
      }

      // Rename while pending wins
      const renameDir = join(root, 'rename');
      mkdirSync(renameDir);
      const renameModel = new TitleModel('done', 'Generated');
      const renameH = makeHarness(renameDir, renameModel, false);
      let renameWinner = '';
      try {
        await renameH.harness.run(LONG_PROMPT);
        renameH.store.rename(renameH.session.id, 'Custom');
        renameModel.releaseTitle();
        await new Promise((done) => setImmediate(done));
        renameWinner = renameH.store.get(renameH.session.id)!.title;
      } finally {
        renameH.store.close();
      }

      // SessionApp discarded fragment keeps 1500 without 'title failed' notice
      const appDir = join(root, 'app');
      mkdirSync(appDir);
      const appSettings = defaultSettings();
      const appModel = new TitleModel('done', '150');
      const app = new SessionApp(appDir, appDir, appSettings);
      (app as unknown as { screen: { render: () => void } }).screen.render =
        () => {};
      let appTitleHas1500 = false;
      let appHasTitleFailed = false;
      try {
        await app.attach({
          workspace: appDir,
          home: appDir,
          settings: appSettings,
          model: appModel,
          headless: true,
        });
        const rt = app.runtime!;
        await rt.harness.run(
          'Prepare a 1500 word review of this project for contributors',
        );
        appModel.releaseTitle();
        await rt.harness.finishTitle();
        appTitleHas1500 = /1500/.test(rt.store.get(rt.session.id)!.title);
        appHasTitleFailed = /title failed/.test(
          [app.state.flash, ...app.state.notices].join('\n'),
        );
      } finally {
        closeSessionApp(app);
        await app.runtime?.close();
      }

      return {
        fallbacks,
        retryTitle,
        retryCalls,
        retryAboutFirst,
        timeoutCalls: abortModel.titleCalls,
        abortTitleFallback,
        renameWinner,
        appTitleHas1500,
        appHasTitleFailed,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'title-start-cases') {
    const root = makeRoot('circle-row-title-start-');
    try {
      // Picture alone -> titled after first words
      const picDir = join(root, 'pic');
      mkdirSync(picDir);
      const picModel = new TitleModel('done', 'Login bug fix');
      picModel.releaseTitle();
      const picH = makeHarness(picDir, picModel, true);
      let titleAfterPic = '';
      let titleAfterWords = '';
      try {
        await picH.harness.run('See the attached files.', '');
        titleAfterPic = picH.store.get(picH.session.id)!.title;
        await picH.harness.run(LONG_PROMPT);
        await picH.harness.finishTitle();
        titleAfterWords = picH.store.get(picH.session.id)!.title;
      } finally {
        picH.store.close();
      }

      // Unanswered [user LONG] -> fallbackTitle(LONG)
      const unansPaths = makeFolders(join(root, 'unans'));
      const unansStore = new CheckpointStore(unansPaths.home);
      const unansId = unansStore.create(unansPaths.workspace, 'title-model').id;
      unansStore.append(unansId, [
        { id: 'u', role: 'user', content: LONG_PROMPT },
      ]);
      unansStore.close();
      const unansRt = isolatedRuntime(
        unansPaths,
        new TitleModel('done', 'unused'),
        {
          session: unansId,
          holdTitle: true,
        },
      );
      let unansMatches = false;
      try {
        await unansRt.harness.finishTitle();
        unansMatches =
          unansRt.store.get(unansId)!.title === fallbackTitle(LONG_PROMPT);
      } finally {
        await unansRt.close();
      }

      // Two-word goal
      const twoPaths = makeFolders(join(root, 'twogoal'));
      const twoStore = new CheckpointStore(twoPaths.home);
      const twoId = twoStore.create(twoPaths.workspace, 'title-model').id;
      twoStore.append(twoId, [
        {
          id: 'g',
          role: 'user',
          internal: 'goal',
          content: 'Work toward this goal: fix tests',
        },
        { id: 'a', role: 'assistant', content: 'done' },
      ]);
      twoStore.close();
      const twoRt = isolatedRuntime(
        twoPaths,
        new TitleModel('done', 'unused'),
        {
          session: twoId,
          holdTitle: true,
        },
      );
      let twoGoalTitle = '';
      try {
        await twoRt.harness.finishTitle();
        twoGoalTitle = twoRt.store.get(twoId)!.title;
      } finally {
        await twoRt.close();
      }

      // Goal with refusing title model -> fallbackTitle(goal)
      const goal = 'fix every failing test of the login module';
      const refPaths = makeFolders(join(root, 'refgoal'));
      const refusing = new TitleModel('done', 'unused');
      refusing.failTitle = true;
      const refRt = isolatedRuntime(refPaths, refusing, { holdTitle: true });
      let refusingGoalMatches = false;
      try {
        await refRt.harness.run(
          'Work toward this goal: ' + goal,
          undefined,
          undefined,
          { source: 'goal' },
        );
        await refRt.harness.finishTitle();
        refusingGoalMatches =
          refRt.store.get(refRt.session.id)!.title === fallbackTitle(goal);
      } finally {
        await refRt.close();
      }

      // Shell command while pending does not replace title
      const shPaths = makeFolders(join(root, 'shell'));
      const shStore = new CheckpointStore(shPaths.home);
      const shId = shStore.create(shPaths.workspace, 'title-model').id;
      shStore.append(shId, [
        { id: 'u', role: 'user', content: LONG_PROMPT },
        { id: 'a', role: 'assistant', content: 'done' },
      ]);
      shStore.close();
      const shModel = new TitleModel('done', 'Login bug fix');
      const shRt = isolatedRuntime(shPaths, shModel, {
        session: shId,
        holdTitle: true,
      });
      let shellWhilePending = '';
      let shellAfterTitle = '';
      try {
        await shRt.harness.run('go on');
        await shRt.userShells.run('echo hi');
        shellWhilePending = shRt.store.get(shId)!.title;
        shModel.releaseTitle();
        await shRt.harness.finishTitle();
        shellAfterTitle = shRt.store.get(shId)!.title;
      } finally {
        await shRt.close();
      }

      return {
        titleAfterPic,
        titleAfterWords,
        unansMatches,
        twoGoalTitle,
        refusingGoalMatches,
        shellWhilePending,
        shellAfterTitle,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'title-anthropic-thinking-only') {
    const root = makeRoot('circle-row-title-think-');
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }));
        return;
      }
      let text = '';
      for await (const chunk of req) text += chunk;
      const body = JSON.parse(text) as Record<string, unknown>;
      bodies.push(body);
      const sys =
        typeof body.system === 'string'
          ? body.system
          : JSON.stringify(body.system ?? '');
      const titleCall = sys.includes('title generator');
      const events: Array<[string, unknown]> = [
        [
          'message_start',
          {
            type: 'message_start',
            message: {
              id: 'm1',
              type: 'message',
              role: 'assistant',
              model: 'glm-5.3',
              content: [],
              usage: { input_tokens: 20, output_tokens: 0 },
            },
          },
        ],
        [
          'content_block_start',
          {
            type: 'content_block_start',
            index: 0,
            content_block: titleCall
              ? { type: 'thinking', thinking: '', signature: '' }
              : { type: 'text', text: '' },
          },
        ],
        [
          'content_block_delta',
          {
            type: 'content_block_delta',
            index: 0,
            delta: titleCall
              ? {
                  type: 'thinking_delta',
                  thinking: 'The user wants me to generate a title',
                }
              : { type: 'text_delta', text: 'Here are the files.' },
          },
        ],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        [
          'message_delta',
          {
            type: 'message_delta',
            delta: {
              stop_reason: titleCall ? 'max_tokens' : 'end_turn',
              stop_sequence: null,
            },
            usage: { output_tokens: titleCall ? 512 : 4 },
          },
        ],
        ['message_stop', { type: 'message_stop' }],
      ];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        events
          .map(
            ([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`,
          )
          .join(''),
      );
    });
    try {
      // Pure TitleModel thinking-only check
      const tDir = join(root, 'direct');
      mkdirSync(tDir);
      const tModel = new TitleModel('done', '');
      tModel.thinking = 'The user wants me to generate a title for a conver';
      const th = makeHarness(tDir, tModel, false);
      const notes: string[] = [];
      th.harness.bus.subscribe((e) => {
        const n = e.payload.model_notice as
          { event?: string; message?: string } | undefined;
        if (n?.event === 'title_failed') notes.push(String(n.message));
      });
      let directMatchesFallback = false;
      let directHasThinking = false;
      try {
        await th.harness.run(LONG_PROMPT);
        tModel.releaseTitle();
        await new Promise((done) => setImmediate(done));
        const stored = th.store.get(th.session.id)!.title;
        directMatchesFallback = stored === fallbackTitle(LONG_PROMPT);
        directHasThinking = stored.includes('The user');
      } finally {
        th.store.close();
      }

      // Wire check over loopback Anthropic SSE
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const port = (server.address() as { port: number }).port;
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      mkdirSync(home);
      mkdirSync(workspace);
      const settings = defaultSettings();
      settings.initialized = true;
      settings.auth.base_url = `http://127.0.0.1:${port}`;
      settings.auth.protocol = 'anthropic';
      settings.auth.model = 'glm-5.3';
      saveCredentials({ api_key: 'fake-title-key' }, home);
      let wireTitleMatchesFallback = false;
      let wireThinkingDisabled = false;
      let wireHasOutputConfig = true;
      await withEnv({ CIRCLE_NO_MODELS_REFRESH: '1' }, async () => {
        const model = new GatewayModel(settings, home, undefined, {
          wait: async () => {},
        });
        const rt = new AgentRuntime({
          workspace,
          home,
          userHome: join(root, 'user'),
          instructionCeiling: instructionCeilingFor(workspace),
          settings,
          model,
          headless: true,
          bundledExtensions: false,
        });
        try {
          await rt.harness.run(LONG_PROMPT);
          await rt.harness.finishTitle();
          wireTitleMatchesFallback =
            rt.store.get(rt.session.id)!.title === fallbackTitle(LONG_PROMPT);
          const titleBody = bodies.find((b) =>
            JSON.stringify(b.system ?? '').includes('title generator'),
          );
          wireThinkingDisabled =
            (titleBody?.thinking as { type?: string } | undefined)?.type ===
            'disabled';
          wireHasOutputConfig = Boolean(
            titleBody && 'output_config' in titleBody,
          );
        } finally {
          await rt.close();
        }
      });
      return {
        directMatchesFallback,
        directHasThinking,
        reason: notes[0] ?? '',
        wireTitleMatchesFallback,
        wireThinkingDisabled,
        wireHasOutputConfig,
      };
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'partial-reply-footer') {
    const home = makeRoot('circle-row-partial-');
    const store = new CheckpointStore(home);
    try {
      const session = store.create(home, 'model');
      const thought = 'x'.repeat(944);
      const model: ChatModel = {
        model: 'scripted',
        async complete(request: ModelRequest) {
          request.token(thought, true);
          await new Promise((_resolve, reject) => {
            request.signal.addEventListener('abort', () =>
              reject(request.signal.reason),
            );
          });
          return {
            message: { id: 'unused', role: 'assistant', content: '' },
            usage: emptyUsage(),
          };
        },
      };
      const harness = new Harness({
        model,
        tools: [],
        store,
        session,
        policy: new ApprovalPolicy(
          new ApprovalStore(join(home, 'approvals')),
          home,
        ),
        system: 'test system prompt',
        priceUsage: () => ({
          model: 'glm-5.3',
          currency: 'USD',
          amount: 0.0035,
          tokens: {
            input_miss: 100,
            input_hit: 0,
            input_write: 0,
            input_write_1h: 0,
            output: 236,
          },
          rates: { input: 1, output: 2 },
          provider: 'test',
        }),
      });
      const events: CircleEvent[] = [];
      harness.bus.subscribe((e) => events.push(e));
      const pending = harness.run(
        'please explain roman citizenship across the empire in detail',
      );
      await delay(20);
      await harness.cancel();
      await pending.catch(() => {});
      const answer = store
        .messages(session.id)
        .find((m) => m.role === 'assistant')!;
      const status = new TurnStatus();
      for (const e of events) status.apply(e, () => answer.id);
      const footer = stripAnsi(
        footerRow(
          {
            usage: {
              ...answer.usage!,
              estimated_input_tokens: answer.usage!.input_tokens,
              estimated_output_tokens: answer.usage!.output_tokens,
            },
          },
          '',
          80,
        ),
      );
      return {
        interrupted: answer.interrupted,
        outputTokens: answer.usage?.output_tokens ?? 0,
        hasInputTokens: (answer.usage?.input_tokens ?? 0) > 0,
        statusOutput: status.usage[answer.id]?.output ?? 0,
        footerHasOutput: footer.includes('↓ 236'),
        footerHasCacheNA: footer.includes('cache N/A'),
        formattedCost: formatCosts([messageCosts([answer])]),
      };
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  }

  if (kind === 'vision-for-run-reload') {
    const paths = makeFolders(makeRoot('circle-row-vision-'));
    const settings = defaultSettings();
    settings.vision = {
      base_url: 'https://first.example/v1',
      model: 'one',
      api_key_ref: 'vision_key',
    };
    saveSettings(settings, paths.home);
    saveCredentials({ vision_key: 'key-of-first' }, paths.home);
    const runtime = isolatedRuntime(paths, new ScriptedModel(), {
      settings: structuredClone(settings),
    });
    try {
      const read = () =>
        (
          runtime as unknown as {
            visionForRun():
              { baseUrl: string; model: string; apiKey: string } | undefined;
          }
        ).visionForRun();
      const firstKey = read()?.apiKey ?? '';
      settings.vision.base_url = 'https://second.example/v1';
      saveSettings(settings, paths.home);
      saveCredentials({ vision_key: 'key-of-second' }, paths.home);
      const second = read();
      return { firstKey, second };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workflow-max-turns') {
    const paths = makeFolders(makeRoot('circle-row-wf-max-'));
    mkdirSync(join(paths.home, 'agents'), { recursive: true });
    writeFileSync(
      join(paths.home, 'agents', 'brief.md'),
      '---\nname: brief\ndescription: Works within three requests.\nmaxTurns: 3\n---\nCount files.\n',
    );
    const options = JSON.stringify({
      agentType: 'brief',
      schema: {
        type: 'object',
        required: ['count'],
        properties: { count: { type: 'integer' } },
      },
    });
    const script =
      META('spent') +
      `const missed = []\nfor (const prompt of ['look around', 'miss once', 'only talk'])\n  try { await agent(prompt, ${options}) } catch (error) { missed.push(error.message) }\nreturn missed\n`;
    const look = (id: string) =>
      msgReply('', [{ id, name: 'ls', args: { path: '.' } }]);
    const model = modelByAsker({
      go: [workflowCall('w1', { script }), msgReply('started')],
      'look around': [look('a1'), look('a2'), look('a3')],
      'miss once': [
        look('b1'),
        structuredCall('b2', { count: 'many' }),
        look('b3'),
      ],
      'only talk': [look('c1'), look('c2'), msgReply('There are two.')],
    });
    const runtime = isolatedRuntime(paths, model, {
      localSkillsRoot: paths.packs,
    });
    runtime.policy.setYolo(runtime.session.id, true);
    try {
      await runtime.initialize();
      await runtime.harness.run('go');
      const text =
        runtime.store
          .messages(runtime.session.id)
          .find((m) => m.tool_call_id === 'w1')?.content ?? '';
      const job = /In background: (j\d+) /.exec(text)![1]!;
      await until(
        () => runtime.jobs.get(job)?.status !== 'running',
        20_000,
        'workflow done',
      );
      const [view] = runtime.workflowRunViews();
      const missed = JSON.parse(
        readFileSync(
          join(runtime.workflowRunsFolder, view!.id, 'result.txt'),
          'utf8',
        ),
      ) as string[];
      return {
        missed0: missed[0],
        missed1HasMaxTurnsAndInvalid:
          /^the agent used all 3 model requests \(maxTurns\) and handed back no result after 1 try: structured_output was called with invalid arguments: \/count: must be integer/.test(
            missed[1] ?? '',
          ),
        missed2: missed[2],
      };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workflow-turn-limit-reminder') {
    const paths = makeFolders(makeRoot('circle-row-wf-rem-'));
    mkdirSync(join(paths.home, 'agents'), { recursive: true });
    writeFileSync(
      join(paths.home, 'agents', 'brief.md'),
      '---\nname: brief\ndescription: Works within ten requests.\nmaxTurns: 10\n---\nCount files.\n',
    );
    const schema = {
      type: 'object',
      required: ['count'],
      properties: { count: { type: 'integer' } },
    };
    const looks = (id: string, count: number) =>
      Array.from({ length: count }, (_, n) =>
        msgReply('', [{ id: `${id}${n}`, name: 'ls', args: { path: '.' } }]),
      );
    const model = modelByAsker({
      go: [
        workflowCall('w1', {
          script:
            META('told') +
            `await agent('count them', ${JSON.stringify({ agentType: 'brief', schema })})\nreturn await agent('look at them', { agentType: 'brief' })`,
        }),
        msgReply('started'),
      ],
      'count them': [...looks('a', 8), structuredCall('a9', { count: 2 })],
      'look at them': [...looks('b', 8), msgReply('There are two.')],
    });
    const runtime = isolatedRuntime(paths, model, {
      localSkillsRoot: paths.packs,
    });
    runtime.policy.setYolo(runtime.session.id, true);
    try {
      await runtime.initialize();
      await runtime.harness.run('go');
      const text =
        runtime.store
          .messages(runtime.session.id)
          .find((m) => m.tool_call_id === 'w1')?.content ?? '';
      const job = /In background: (j\d+) /.exec(text)![1]!;
      await until(
        () => runtime.jobs.get(job)?.status !== 'running',
        20_000,
        'workflow done',
      );
      const told = (key: string) =>
        requestsOf(model, key)
          .at(-1)!
          .messages.filter((m) => m.internal === 'turn_limit')
          .map((m) => String(m.content));
      const withSchema = told('count them');
      const withoutSchema = told('look at them');
      return {
        withSchemaCount: withSchema.length,
        withSchemaNamesStructured: /call of structured_output/.test(
          withSchema[0] ?? '',
        ),
        withoutSchemaCount: withoutSchema.length,
        withoutSchemaNamesStructured: /structured_output/.test(
          withoutSchema[0] ?? '',
        ),
      };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workflow-resume-live-view') {
    const paths = makeFolders(makeRoot('circle-row-wf-resume-'));
    const script =
      META('stale-record') +
      `const a = await agent('quick')\nconst b = await agent('stuck')\nreturn [a, b]\n`;
    let runId = '';
    const hang: AskerReply = (request) =>
      new Promise<ModelResponse>((_, reject) => {
        request.signal.addEventListener(
          'abort',
          () => reject(request.signal.reason ?? new Error('aborted')),
          { once: true },
        );
      });
    const model = modelByAsker({
      go: [
        workflowCall('r1', { script }),
        msgReply('started'),
        () => workflowCall('r2', { resume_from_run_id: runId }),
        msgReply('relaunched-missing'),
        () => workflowCall('r3', { resume_from_run_id: runId }),
        msgReply('relaunched-stale'),
      ],
      quick: [msgReply('Q')],
      stuck: [hang, msgReply('S1'), msgReply('S2')],
    });
    const runtime = isolatedRuntime(paths, model, {
      localSkillsRoot: paths.packs,
    });
    runtime.policy.setYolo(runtime.session.id, true);
    const info = (callId: string) => {
      const text =
        runtime.store
          .messages(runtime.session.id)
          .find((m) => m.tool_call_id === callId)?.content ?? '';
      return {
        run: /as run (w[0-9a-f]{8})/.exec(text)![1]!,
        job: /In background: (j\d+) /.exec(text)![1]!,
      };
    };
    try {
      await runtime.initialize();
      await runtime.harness.run('go');
      const first = info('r1');
      runId = first.run;
      await until(() => requestsOf(model, 'stuck').length === 1);
      await runtime.stopWorkflow(first.run);
      await until(() => runtime.jobs.get(first.job)?.status !== 'running');
      const liveView = runtime
        .workflowRunViews()
        .find((r) => r.id === first.run)!;
      const liveSession = liveView.agents[0]?.session;

      const recordPath = join(runtime.workflowRunsFolder, runId, 'run.json');
      rmSync(recordPath, { force: true });
      await runtime.harness.run('relaunch missing');
      const second = info('r2');
      await until(
        () => runtime.jobs.get(second.job)?.status !== 'running',
        20_000,
      );
      const missingResult = readFileSync(
        join(runtime.workflowRunsFolder, second.run, 'result.txt'),
        'utf8',
      );
      const missingSession = runtime
        .workflowRunViews()
        .find((r) => r.id === second.run)?.agents[0]?.session;

      writeFileSync(
        recordPath,
        JSON.stringify({
          ...liveView,
          status: 'running',
          ended: undefined,
          agents: liveView.agents.map(({ session: _s, ...agent }) => ({
            ...agent,
            state: 'running',
          })),
        }),
      );
      await runtime.harness.run('relaunch stale');
      const third = info('r3');
      await until(
        () => runtime.jobs.get(third.job)?.status !== 'running',
        20_000,
      );
      const staleResult = readFileSync(
        join(runtime.workflowRunsFolder, third.run, 'result.txt'),
        'utf8',
      );
      const staleSession = runtime
        .workflowRunViews()
        .find((r) => r.id === third.run)?.agents[0]?.session;
      return {
        missingResult,
        staleResult,
        quickRequests: requestsOf(model, 'quick').length,
        stuckRequests: requestsOf(model, 'stuck').length,
        missingSameSession: missingSession === liveSession,
        staleSameSession: staleSession === liveSession,
      };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workflow-unattended-flag') {
    const paths = makeFolders(makeRoot('circle-row-wf-unatt-'));
    const marks: Record<string, Array<boolean | null>> = {
      conversation: [],
      agent: [],
    };
    const seen =
      (who: string, res: ModelResponse): AskerReply =>
      (req) => {
        marks[who]!.push(req.unattended ?? null);
        return res;
      };
    const model = modelByAsker({
      go: [
        seen(
          'conversation',
          workflowCall('w1', {
            script: META('patient') + `return await agent('look twice')`,
          }),
        ),
        seen('conversation', msgReply('started')),
      ],
      'look twice': [
        seen('agent', msgReply('', [{ id: 'l1', name: 'ls', args: {} }])),
        seen('agent', msgReply('seen')),
      ],
    });
    const runtime = isolatedRuntime(paths, model, {
      localSkillsRoot: paths.packs,
    });
    runtime.policy.setYolo(runtime.session.id, true);
    try {
      await runtime.initialize();
      await runtime.harness.run('go');
      const text =
        runtime.store
          .messages(runtime.session.id)
          .find((m) => m.tool_call_id === 'w1')?.content ?? '';
      const job = /In background: (j\d+) /.exec(text)![1]!;
      await until(() => runtime.jobs.get(job)?.status !== 'running', 20_000);
      return marks;
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workflow-agent-titles') {
    const paths = makeFolders(makeRoot('circle-row-wf-titles-'));
    const task = 'Please check the default export in the test fixture';
    const step = 'Please compare the two address records from this example';
    const script =
      META('stable-title', ['Read']) +
      `phase('Read')\nreturn await agent(${JSON.stringify(step)}, { label: 'reader one' })\n`;
    const titleCalls: ModelRequest[] = [];
    const name =
      (summary: string): AskerReply =>
      async (req) => {
        titleCalls.push(req);
        return msgReply(summary);
      };
    const model = Object.assign(
      modelByAsker({
        go: [
          msgReply('', [
            {
              id: 'task1',
              name: 'task',
              args: { description: task, subagent_type: 'general-purpose' },
            },
          ]),
          workflowCall('flow1', { script }),
          msgReply('parent response'),
        ],
        [titleConversation(task)]: [name('Export verification')],
        [titleConversation(step)]: [name('Address comparison')],
        [task]: [msgReply('ordinary response')],
        [step]: [msgReply('workflow response')],
      }),
      { sideRequests: true },
    );
    const runtime = isolatedRuntime(paths, model, {
      localSkillsRoot: paths.packs,
      agentTitles: true,
    });
    runtime.policy.setYolo(runtime.session.id, true);
    try {
      await runtime.initialize();
      await runtime.harness.run('go');
      const text =
        runtime.store
          .messages(runtime.session.id)
          .find((m) => m.tool_call_id === 'flow1')?.content ?? '';
      const job = /In background: (j\d+) /.exec(text)![1]!;
      await until(() => runtime.jobs.get(job)?.status !== 'running', 20_000);
      await until(() =>
        runtime.store
          .children(runtime.session.id)
          .every((s) => s.agent_summary),
      );
      const children = runtime.store
        .children(runtime.session.id)
        .map((s) => [s.title, s.agent_summary])
        .sort();
      return {
        parentTitle: runtime.store.get(runtime.session.id)!.title,
        parentSummary: runtime.store.get(runtime.session.id)!.agent_summary,
        children,
        titleCallCount: titleCalls.length,
        parentMsgsLeakTitle: /Export verification|Address comparison/.test(
          JSON.stringify(runtime.store.messages(runtime.session.id)),
        ),
      };
    } finally {
      await runtime.close();
      rmSync(paths.root, { recursive: true, force: true });
    }
  }

  if (kind === 'workspace-folder-notices-and-loop') {
    const root = makeRoot('circle-row-ws-gone-');
    const home = join(root, 'home');
    const workspace = join(root, 'parent', 'project');
    const userHome = join(root, 'user');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    writeFileSync(join(workspace, 'a.txt'), 'hello one\n');
    const open = (replies: Message[], extra: Partial<RuntimeOptions> = {}) => {
      const model = new ScriptedModel(replies.map((message) => ({ message })));
      const rt = new AgentRuntime({
        workspace,
        home,
        userHome,
        instructionCeiling: instructionCeilingFor(workspace),
        settings: trustFolder(
          { ...defaultSettings(), mcpServers: {} },
          workspace,
        ),
        model,
        headless: true,
        bundledExtensions: false,
        ...extra,
      });
      return { rt, model };
    };
    const toldCounts = (reqs: Array<{ messages: Message[] }>) =>
      reqs.map(
        (r) =>
          r.messages.filter((m) => m.internal === 'workspace-folder').length,
      );
    try {
      const first = open([
        { id: '1', role: 'assistant', content: 'ready' },
        {
          id: '2',
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'e1', name: 'execute', args: { command: 'echo ran' } },
          ],
        },
        { id: '3', role: 'assistant', content: 'it is gone' },
        { id: '4', role: 'assistant', content: 'still gone' },
        {
          id: '5',
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'e2', name: 'execute', args: { command: 'echo ran' } },
          ],
        },
        { id: '6', role: 'assistant', content: 'it is back' },
      ]);
      const notices: string[] = [];
      first.rt.bus.subscribe((e) => {
        if (e.kind === 'info' && e.payload.folder_notice)
          notices.push(String(e.payload.folder_notice).split(' · ')[0]!);
      });
      let counts1: number[] = [];
      try {
        await first.rt.harness.run('hello');
        rmSync(workspace, { recursive: true });
        await first.rt.harness.run('work on @a.txt');
        await first.rt.harness.run('and now?');
        mkdirSync(workspace);
        await first.rt.harness.run('now?');
        counts1 = toldCounts(first.model.requests);
      } finally {
        await first.rt.close();
      }

      // Separate session left deleted before reopen remembers what it was told
      const beforeReopen = open([
        { id: 'r1', role: 'assistant', content: 'ready' },
        { id: 'r2', role: 'assistant', content: 'gone' },
      ]);
      let reopenSession = '';
      try {
        await beforeReopen.rt.harness.run('hello');
        rmSync(workspace, { recursive: true });
        await beforeReopen.rt.harness.run('and now?');
        reopenSession = beforeReopen.rt.session.id;
      } finally {
        await beforeReopen.rt.close();
      }
      const second = open(
        [
          { id: '7', role: 'assistant', content: 'still gone' },
          { id: '8', role: 'assistant', content: 'back' },
        ],
        { session: reopenSession },
      );
      let counts2: number[] = [];
      try {
        await second.rt.harness.run('still?');
        mkdirSync(workspace);
        await second.rt.harness.run('now?');
        counts2 = toldCounts(second.model.requests);
      } finally {
        await second.rt.close();
      }

      // Loop in a deleted folder stops with 'no longer exists'
      const loopRun = open([{ id: '9', role: 'assistant', content: 'ready' }]);
      let loopReason = '';
      let loopRequests = 0;
      let loopStillActive = true;
      try {
        await loopRun.rt.harness.run('hello');
        const stopped = new Promise<string>((resolveStop) => {
          loopRun.rt.bus.subscribe((e) => {
            const n = e.payload.automation_notice as
              { kind: string; reason?: string } | undefined;
            if (n?.kind === 'stopped') resolveStop(n.reason ?? '');
          });
        });
        rmSync(workspace, { recursive: true });
        loopRun.rt.sessionAutomation('loop', '5m check the build');
        loopReason = await stopped;
        loopRequests = loopRun.model.requests.length;
        loopStillActive = loopRun.rt.hasSessionAutomation;
      } finally {
        await loopRun.rt.close();
      }

      return {
        counts1,
        notices,
        counts2,
        loopHasNoLongerExists: /no longer exists/.test(loopReason),
        loopRequests,
        loopStillActive,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'folder-trust-inaccessible-parent') {
    const root = makeRoot('circle-row-trust-');
    const parent = join(root, 'parent');
    const workspace = join(parent, 'project');
    const other = join(root, 'other');
    mkdirSync(workspace, { recursive: true });
    mkdirSync(other, { recursive: true });
    try {
      const both = trustFolder(
        trustFolder(defaultSettings(), workspace),
        other,
      );
      let chmodTrusted: boolean | null = null;
      let chmodOtherUntrusted: boolean | null = null;
      if (permissionsHold) {
        chmodSync(parent, 0o000);
        try {
          chmodTrusted = isFolderTrusted(both, workspace);
          chmodOtherUntrusted = isFolderTrusted(
            untrustFolder(both, other),
            other,
          );
        } finally {
          chmodSync(parent, 0o700);
        }
      }
      renameSync(parent, parent + '-moved');
      writeFileSync(parent, 'a file now');
      const fileParentTrusted = isFolderTrusted(both, workspace);
      const fileParentOtherUntrusted = isFolderTrusted(
        untrustFolder(both, other),
        other,
      );
      if (!permissionsHold) {
        if (fileParentTrusted !== true || fileParentOtherUntrusted !== false)
          throw new Error(
            `unexpected file-parent trust result: ${JSON.stringify({ fileParentTrusted, fileParentOtherUntrusted })}`,
          );
        return { skipped: 'permissions-do-not-hold' };
      }
      return {
        chmodTrusted,
        chmodOtherUntrusted,
        fileParentTrusted,
        fileParentOtherUntrusted,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  throw new Error(`unknown runtime-turn kind: ${kind}`);
}
