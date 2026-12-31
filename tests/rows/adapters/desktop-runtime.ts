import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsPromises, {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { mock } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Row } from '../../rows.test.js';

const execAsync = promisify(execFile);
const unix = process.platform !== 'win32';
const permissionsHold = unix && process.getuid?.() !== 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMod = Record<string, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyVal = any;

async function load(repo: string, rel: string): Promise<AnyMod> {
  return (await import(pathToFileURL(join(repo, rel)).href)) as AnyMod;
}

async function withTemp(
  prefix: string,
  fn: (root: string) => Promise<unknown>,
  onCleanup?: () => void | Promise<void>,
): Promise<unknown> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  try {
    return await fn(root);
  } finally {
    try {
      await onCleanup?.();
    } finally {
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 50,
      });
    }
  }
}

async function until(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await delay(10);
  }
}

const emptyUsage = () => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
});

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

class FakeTerminals {
  snapshots: AnyVal[] = [];
  writes: { id: string; data: string }[] = [];
  private listeners = new Set<(event: AnyVal) => void>();
  private output = new Map<string, { data: string; at: string }[]>();
  private clock = Date.parse('2026-10-19T08:00:00.000Z');
  private sequence = 0;
  restart?: (owner: string, id: string) => Promise<AnyVal>;
  foreground?: (owner: string, id: string) => Promise<boolean | undefined>;
  prompt = '$ ';

  open(
    owner: string,
    extra: Record<string, unknown> = {},
    screen = '$ ',
  ): AnyVal {
    const snapshot: AnyVal = {
      id: randomUUID(),
      owner,
      sessionId: owner,
      epoch: randomUUID(),
      cwd: '/work/project',
      shell: '/bin/zsh',
      args: [],
      label: 'zsh',
      cols: 80,
      rows: 24,
      status: 'running',
      startedAt: new Date((this.clock += 1000)).toISOString(),
      lastSequence: 0,
      kind: 'shell',
      ...extra,
    };
    this.snapshots.push(snapshot);
    this.emit(snapshot, 'created');
    if (screen) this.print(snapshot.id, screen);
    return snapshot;
  }

  print(id: string, data: string): void {
    const snapshot = this.get(id);
    const at = new Date().toISOString();
    this.output.set(id, [...(this.output.get(id) ?? []), { data, at }]);
    this.emit(snapshot, 'data', data);
  }

  typed(id: string): string {
    return this.writes
      .filter((write) => write.id === id)
      .map((write) => write.data)
      .join('');
  }

  listNow(owner: string): AnyVal[] {
    return this.snapshots
      .filter((snapshot) => snapshot.owner === owner)
      .map((snapshot) => structuredClone(snapshot));
  }

  recentOutput(owner: string, id: string) {
    const snapshot = this.snapshots.find((one) => one.id === id);
    if (!snapshot || snapshot.owner !== owner) return undefined;
    const parts = this.output.get(id) ?? [];
    return {
      data: parts.map((part) => part.data).join(''),
      sequence: snapshot.lastSequence,
      at: parts.at(-1)?.at,
    };
  }

  observe(listener: (event: AnyVal) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async write(owner: string, id: string, data: string): Promise<unknown> {
    const snapshot = this.get(id);
    if (snapshot.owner !== owner || snapshot.status !== 'running')
      throw new Error('terminal is not running');
    this.writes.push({ id, data });
    this.print(id, data.replace(/\r/g, '\r\n' + this.prompt));
    return snapshot;
  }

  private get(id: string): AnyVal {
    const snapshot = this.snapshots.find((one) => one.id === id);
    if (!snapshot) throw new Error('terminal not found');
    return snapshot;
  }

  private emit(snapshot: AnyVal, kind: string, data?: string): void {
    const event: AnyVal = {
      terminalId: snapshot.id,
      owner: snapshot.owner,
      sessionId: snapshot.sessionId,
      epoch: snapshot.epoch,
      sequence: ++this.sequence,
      at: new Date().toISOString(),
      kind,
      ...(data !== undefined ? { data } : {}),
      ...(kind !== 'data' ? { snapshot: structuredClone(snapshot) } : {}),
    };
    snapshot.lastSequence = event.sequence;
    for (const listener of this.listeners) listener(event);
  }
}

async function createConsoleServer(chatter = false) {
  const typed: string[] = [];
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let negotiation = Buffer.alloc(0);
    let input = '';
    const strip = (chunk: Buffer): number[] => {
      const bytes = Buffer.concat([negotiation, chunk]);
      const out: number[] = [];
      let at = 0;
      while (at < bytes.length) {
        const byte = bytes[at]!;
        if (byte !== 255) {
          out.push(byte);
          at += 1;
          continue;
        }
        const start = at;
        const command = bytes[at + 1];
        if (command === undefined) break;
        at += 2;
        if (command === 255) {
          out.push(255);
          continue;
        }
        if (command === 250) {
          let end = -1;
          for (let scan = at; scan < bytes.length - 1; scan++) {
            if (bytes[scan] === 255 && bytes[scan + 1] === 240) {
              end = scan + 2;
              break;
            }
          }
          if (end === -1) {
            at = start;
            break;
          }
          at = end;
          continue;
        }
        if (bytes[at] === undefined) {
          at = start;
          break;
        }
        at += 1;
      }
      negotiation =
        at < bytes.length ? Buffer.from(bytes.subarray(at)) : Buffer.alloc(0);
      return out;
    };
    socket.on('data', (raw: Buffer) => {
      input += Buffer.from(strip(raw)).toString('utf8');
      let cut = input.search(/[\r\n]/);
      while (cut !== -1) {
        typed.push(input.slice(0, cut).trim());
        input = input.slice(cut + 1);
        cut = input.search(/[\r\n]/);
      }
    });
    socket.write(Buffer.from('TELNET banner\r\ncon> ', 'utf8'));
    if (chatter) {
      let line = 0;
      const timer = setInterval(() => {
        if (line >= 10) return clearInterval(timer);
        line += 1;
        socket.write(Buffer.from(`chatter ${line}\r\n`, 'utf8'));
      }, 100);
      timers.add(timer);
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw new Error('no fixture address');
  return {
    port: address.port,
    typed,
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function createSshDevice(password: string) {
  const ssh2Mod = (await import('ssh2')).default as AnyVal;
  const authed: string[] = [];
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
  const server = new ssh2Mod.Server(
    { hostKeys: [hostKey] },
    (client: AnyVal) => {
      client.on('error', () => {});
      client.on('authentication', (ctx: AnyVal) => {
        if (ctx.method === 'password' && ctx.password === password) {
          authed.push(ctx.username);
          return ctx.accept();
        }
        ctx.reject(['password']);
      });
      client.on('session', (accept: () => AnyVal) => {
        const session = accept();
        session.on('pty', (acceptPty: () => void) => acceptPty());
        session.on('window-change', (acceptChange?: () => void) => {
          if (typeof acceptChange === 'function') acceptChange();
        });
        session.on('shell', (acceptShell: () => AnyVal) =>
          acceptShell().write('sh> '),
        );
      });
    },
  );
  const sockets = new Set<Socket>();
  server._srv.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw new Error('no fixture address');
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return { port: address.port, authed, stop };
}

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  sent: Record<string, unknown>[] = [];
  postMessage(value: Record<string, unknown>) {
    this.sent.push(structuredClone(value));
    if (value.name === 'close') {
      queueMicrotask(() =>
        this.emit('message', {
          type: 'reply',
          reply: { id: value.id, ok: true },
        }),
      );
    } else if (value.name === 'reload') {
      setTimeout(() => {
        this.emit('message', {
          type: 'reply',
          reply: { id: value.id, ok: true, data: { reloaded: true } },
        });
      }, 100);
    }
  }
  kill() {
    this.emit('exit', 0);
  }
}

export async function run(
  input: unknown,
  row: Row & { repo: string },
): Promise<unknown> {
  const { repo } = row;
  const spec = input as Record<string, unknown>;
  const scenario = String(spec.case ?? '');

  switch (scenario) {
    case 'attention-goal': {
      const { attention } = await load(repo, 'apps/desktop/src/attention.ts');
      const { nativeText } = await load(
        repo,
        'apps/desktop/src/native-text.ts',
      );
      const told = (event: Record<string, unknown>, locale = 'en') =>
        (
          attention(
            {
              seq: 1,
              connected: true,
              snapshot: {
                sessions: [{ id: 's1', title: 'fix add', state: 'idle' }],
                interactions: [],
              },
              event: { sessionId: 's1', payload: {}, ...event },
            },
            new Set(),
            nativeText(locale),
          ).notices as { title: string; body: string }[]
        ).map(({ title, body }) => [title, body]);
      const goal = (
        event: string,
        more: Record<string, unknown>,
        locale?: string,
      ) =>
        told(
          {
            kind: 'info',
            payload: {
              automation_notice: {
                kind: 'goal',
                event,
                goal: {
                  objective: 'port the parser',
                  status: 'active',
                  ...more,
                },
              },
            },
          },
          locale,
        );
      const paused = (by: string, reason: string, locale?: string) =>
        goal('paused', { status: 'paused', pause: { by, reason } }, locale);
      const review = { verdict: 'complete', reason: 'the tests pass' };
      return {
        runEndGoalTells: told({ kind: 'run_end', goalTells: true }),
        runErrorGoalTells: told({ kind: 'run_error', goalTells: true }),
        reviewed: goal('reviewed', { review }),
        endedComplete: goal('ended', { status: 'complete', review }),
        endedImpossibleZh: goal(
          'ended',
          { status: 'impossible', review },
          'zh-CN',
        ),
        pausedError: paused('error', '429 quota'),
        pausedBudgetZh: paused('budget', 'token budget reached', 'zh-CN'),
        pausedByPerson: [
          'user',
          'model',
          'interrupt',
          'closed',
          'switched',
        ].map((by) => paused(by, 'you paused it')),
      };
    }

    case 'collaboration-lease': {
      const { CollaborationScheduler } = await load(
        repo,
        'apps/desktop/src/workspace/collaboration.ts',
      );
      return withTemp('circle-row-collab-', async (data) => {
        const lock = join(data, 'collaboration.lock');
        const open = () =>
          new CollaborationScheduler({
            dataDir: data,
            executor: async () => ({ passed: true }),
          });
        const first = open();
        let liveError = '';
        try {
          try {
            open();
          } catch (error) {
            liveError = String(error);
          }
        } finally {
          await first.close();
        }
        await writeFile(
          lock,
          JSON.stringify({
            pid: process.pid,
            token: randomUUID(),
            at: Date.now() - 31_000,
          }),
        );
        const second = open();
        let staleOpened = false;
        try {
          staleOpened = true;
        } finally {
          await second.close();
        }
        return { liveError, staleOpened };
      });
    }

    case 'github-busy-command': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const getRuntime = (controller: AnyVal) =>
        [...controller.runtimes.values()][0] as AnyVal;
      const untilBusy = async (runtime: AnyVal) => {
        await until(() => Boolean(runtime.busy), 'turn becomes busy', 5000);
      };

      const bundled = await withTemp('circle-row-gh-bundled-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        const settings = trustFolder(defaultSettings(), workspace);
        settings.extensions.github = { enabled: true };
        saveSettings(settings, home);
        const calls: string[] = [];
        const backend = {
          call: async (method: string) => {
            calls.push(method);
            return {
              provider: 'github',
              client: 'GitHub CLI',
              epoch: 1,
              state: method === 'connect' ? 'authorizing' : 'disconnected',
              accessPolicy: 'github-account',
              remoteRevocation: 'not-requested',
            };
          },
          subscribe: () => () => {},
        };
        let releaseTurn!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        const model = new ScriptedModel([
          async () => {
            await held;
            return {
              message: { id: 'held-done', role: 'assistant', content: 'done' },
              usage: emptyUsage(),
            };
          },
        ]);
        const controller = new RuntimeController({
          home,
          userHome: home,
          workspace,
          model,
          emit: () => {},
        });
        let turn: Promise<unknown> | undefined;
        try {
          const runtime = getRuntime(controller);
          runtime.options.githubConnection = backend;
          runtime.extensions.options.githubConnection = backend;
          await runtime.initialize();
          turn = runtime.harness.run('hold the turn');
          await untilBusy(runtime);
          const status = await controller.dispatch({
            id: 'github-status-busy',
            name: 'custom-command',
            sessionId: runtime.session.id,
            payload: { name: 'github', args: 'status' },
          });
          const connect = await controller.dispatch({
            id: 'github-connect-busy',
            name: 'custom-command',
            sessionId: runtime.session.id,
            payload: {
              name: 'github',
              args: 'connect {"storage":"session","repositories":[]}',
            },
          });
          return {
            statusOk: status.ok,
            connectOk: connect.ok,
            calls,
            stillBusy: Boolean(runtime.busy),
          };
        } finally {
          releaseTurn();
          await turn?.catch(() => undefined);
          await controller.close();
        }
      });

      const userExt = await withTemp('circle-row-gh-user-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(workspace);
        await mkdir(join(home, 'extensions', 'github'), { recursive: true });
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        await writeFile(
          join(home, 'extensions', 'github', 'extension.mjs'),
          "export function register(api){api.registerCommand('github','user',()=>{});}",
        );
        let releaseTurn!: () => void;
        const held = new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        const model = new ScriptedModel([
          async () => {
            await held;
            return {
              message: { id: 'user-held', role: 'assistant', content: 'done' },
              usage: emptyUsage(),
            };
          },
        ]);
        const controller = new RuntimeController({
          home,
          userHome: home,
          workspace,
          model,
          emit: () => {},
        });
        let turn: Promise<unknown> | undefined;
        try {
          const runtime = getRuntime(controller);
          await runtime.initialize();
          turn = runtime.harness.run('hold the turn');
          await untilBusy(runtime);
          const reply = await controller.dispatch({
            id: 'user-github-busy',
            name: 'custom-command',
            sessionId: runtime.session.id,
            payload: { name: 'github', args: 'status' },
          });
          return { ok: reply.ok, error: String(reply.error ?? '') };
        } finally {
          releaseTurn();
          await turn?.catch(() => undefined);
          await controller.close();
        }
      });

      return { bundled, userExt };
    }

    case 'hub-extension-disable-before-init': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      return withTemp('circle-row-hub-ext-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        const settings = trustFolder(defaultSettings(), workspace);
        settings.mcpServers = {
          Hub: {
            type: 'http',
            url: 'http://127.0.0.1:9/mcp',
            enabled: true,
          },
        };
        settings.extensions = {
          ...settings.extensions,
          hub: { enabled: true },
        };
        saveSettings(settings, home);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model: new ScriptedModel([
            { message: { id: 'idle', role: 'assistant', content: 'idle' } },
          ]),
          emit: () => {},
        });
        try {
          const before = controller
            .snapshot()
            .extensions.find((e: AnyVal) => e.name === 'hub')?.enabled;
          const reply = await controller.dispatch({
            id: randomUUID(),
            name: 'save-settings',
            payload: {
              settings: {},
              extensions: [{ name: 'hub', enabled: false }],
            },
            sessionId: controller.snapshot().activeSessionId,
          });
          const after = controller
            .snapshot()
            .extensions.find((e: AnyVal) => e.name === 'hub')?.enabled;
          return { ok: reply.ok, before, after };
        } finally {
          await controller.close();
        }
      });
    }

    case 'local-terminal-wait-prompt': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const { LocalTerminals } = await load(
        repo,
        'apps/desktop/src/local-terminals.ts',
      );
      const prompt = String(spec.prompt);
      return withTemp('circle-row-local-prompt-', async (root) => {
        const workspace = join(root, 'workspace');
        const shellHome = join(root, 'home');
        await Promise.all([mkdir(workspace), mkdir(shellHome)]);
        const manager = new TerminalManager(
          {
            workspaceRoot: workspace,
            logRoot: join(root, 'logs'),
            shellAllowlist: ['/bin/sh'],
            env: {
              HOME: shellHome,
              PS1: prompt,
              HISTFILE: '/dev/null',
              ENV: '/dev/null',
            },
            stopGraceMs: 150,
          },
          () => {},
        );
        const local = new LocalTerminals({
          host: () => manager,
          changed: () => {},
          mode: () => 'manual',
          waiting: () => new Set(),
        });
        try {
          const owner = 'conversation-prompt';
          const shell = await manager.create({ owner, sessionId: owner });
          const screen = async () =>
            (await manager.replay(owner, shell.id)).events
              .map((event: AnyVal) => event.data ?? '')
              .join('');
          await until(
            async () => (await screen()).includes(prompt.trim()),
            'the shell prompt',
            10_000,
          );
          const port = local.port();
          const signal = new AbortController().signal;
          const waitReq = (timeout_ms: number) =>
            port.request(
              owner,
              'wait',
              { session: `local:${shell.id}`, idle_ms: 300, timeout_ms },
              signal,
            );
          const atPrompt = (await waitReq(20_000)).text;
          await manager.write(owner, shell.id, 'sleep 30\r');
          await until(
            async () => (await screen()).includes('sleep 30'),
            'sleep on screen',
            10_000,
          );
          const whileSleeping = (await waitReq(2000)).text;
          await manager.write(owner, shell.id, '\x03');
          const afterInterrupt = (await waitReq(20_000)).text;
          return { atPrompt, whileSleeping, afterInterrupt };
        } finally {
          local.close();
          await manager.dispose();
        }
      });
    }

    case 'shell-in-foreground': {
      const { shellInForeground } = await load(
        repo,
        'apps/desktop/src/workspace/foreground.ts',
      );
      const statLine = (front: number) =>
        `4242 (zsh (login) x) S 1 4242 4242 34816 ${front} 4194560 0 0`;
      return {
        linuxSame: await shellInForeground(4242, 'linux', async () =>
          statLine(4242),
        ),
        linuxOther: await shellInForeground(4242, 'linux', async () =>
          statLine(5151),
        ),
        linuxError:
          (await shellInForeground(4242, 'linux', async () => {
            throw new Error('ENOENT');
          })) ?? null,
        darwinSame: await shellInForeground(
          4242,
          'darwin',
          undefined,
          async () => ' 4242  4242\n',
        ),
        darwinOther: await shellInForeground(
          4242,
          'darwin',
          undefined,
          async () => ' 4242  5151\n',
        ),
        darwinZero:
          (await shellInForeground(
            4242,
            'darwin',
            undefined,
            async () => ' 4242     0\n',
          )) ?? null,
        win32: (await shellInForeground(4242, 'win32')) ?? null,
        zeroPid: (await shellInForeground(0, 'linux')) ?? null,
      };
    }

    case 'local-terminal-typed-during-wait': {
      const { LocalTerminals } = await load(
        repo,
        'apps/desktop/src/local-terminals.ts',
      );
      const host = new FakeTerminals();
      const local = new LocalTerminals({
        host: () => host,
        changed: () => {},
        mode: () => 'manual',
        waiting: () => new Set(),
      });
      try {
        const id = randomUUID();
        const shell = host.open(id);
        const session = `local:${shell.id}`;
        const port = local.port();
        const signal = new AbortController().signal;
        host.print(shell.id, '\r\nsleep 45\r\n');
        await until(
          () =>
            (host.recentOutput(id, shell.id)?.data ?? '').includes('sleep 45'),
          'sleep 45 on screen',
        );
        const waiting = port.request(
          id,
          'wait',
          { session, idle_ms: 100, timeout_ms: 30_000 },
          signal,
        );
        await until(
          () => local.rows(id)[0]?.state === 'operating',
          'operating state',
        );
        await delay(400);
        local.typed('someone-else', shell.id, 'x');
        const taken = await waiting;
        return {
          text: taken.text,
          held: local.rows(id)[0]?.held,
          otherRows: local.rows('someone-else').length,
        };
      } finally {
        local.close();
      }
    }

    case 'local-terminal-send-exited': {
      const { LocalTerminals } = await load(
        repo,
        'apps/desktop/src/local-terminals.ts',
      );
      const host = new FakeTerminals();
      const restarted: string[] = [];
      host.restart = async (owner: string, id: string) => {
        const old = host.snapshots.find((one) => one.id === id);
        if (!old) throw new Error('terminal not found');
        old.status = 'exited';
        old.hidden = true;
        old.exitCode = 0;
        const next = host.open(owner);
        restarted.push(next.id);
        return next;
      };
      const local = new LocalTerminals({
        host: () => host,
        changed: () => {},
        mode: () => 'manual',
        waiting: () => new Set(),
      });
      try {
        const id = randomUUID();
        const shell = host.open(id);
        shell.status = 'exited';
        shell.exitCode = 0;
        const session = `local:${shell.id}`;
        const port = local.port();
        const signal = new AbortController().signal;
        const args = { session, text: 'echo hi', enter: true };
        const facts = local.facts(id, 'send', args, args);
        await port.request(id, 'send', { ...args, ...facts }, signal);
        const after = await port.request(id, 'sessions', {}, signal);
        return {
          exited: facts.exited,
          command: facts.command,
          restartedMatchesLastWrite:
            restarted.length === 1 && restarted[0] === host.writes.at(-1)?.id,
          newTyped: restarted[0] ? host.typed(restarted[0]) : '',
          oldTyped: host.typed(shell.id),
          afterHasOld: after.text.includes(shell.id),
          afterText: after.text,
        };
      } finally {
        local.close();
      }
    }

    case 'local-terminal-control-return': {
      const { LocalTerminals } = await load(
        repo,
        'apps/desktop/src/local-terminals.ts',
      );
      const host = new FakeTerminals();
      const notes: { name: string; resume: boolean }[] = [];
      const local = new LocalTerminals({
        host: () => host,
        changed: () => {},
        mode: () => 'manual',
        waiting: () => new Set(),
        handedBack: (
          _conversation: string,
          detail: { name: string; resume: boolean },
        ) => {
          notes.push(detail);
        },
      });
      try {
        const id = randomUUID();
        const shell = host.open(id);
        const session = `local:${shell.id}`;
        const port = local.port();
        const signal = new AbortController().signal;
        const waiting = port.request(
          id,
          'wait',
          {
            session,
            pattern: 'NEVER_PRINTED',
            idle_ms: 30_000,
            timeout_ms: 300_000,
          },
          signal,
        );
        await until(
          () => local.rows(id)[0]?.state === 'operating',
          'operating',
        );
        await local.control(id, session, 'take');
        const waitResult = await waiting;
        const back1 = await local.control(id, session, 'return');
        const notes1 = structuredClone(notes);
        local.settleResuming(id);
        const settled1 = local.rows(id)[0]?.state;
        notes.length = 0;
        const back2 = await local.control(id, session, 'return');
        const notes2 = structuredClone(notes);
        local.settleResuming(id);
        const settled2 = local.rows(id)[0]?.state;
        return {
          waitText: waitResult.text,
          stateAfterReturn1: back1[0]?.state,
          notes1,
          settled1,
          stateAfterReturn2: back2[0]?.state,
          notes2,
          settled2,
        };
      } finally {
        local.close();
      }
    }

    case 'workspace-grants-unreadable-subdir': {
      const { WorkspaceGrants } = await load(repo, 'apps/desktop/src/files.ts');
      let hidden = '';
      return withTemp(
        'circle-row-grant-',
        async (root) => {
          const selected = join(root, 'selected');
          hidden = join(selected, 'hidden');
          await mkdir(hidden, { recursive: true });
          await writeFile(join(selected, 'note.md'), 'yes');
          await writeFile(join(hidden, 'secret.txt'), 'nope');
          await chmod(hidden, 0);
          const workspace = await new WorkspaceGrants().open(selected);
          const paths = workspace.files.map((f: AnyVal) => f.path as string);
          return {
            hasNote: paths.includes('note.md'),
            hasSecretWhenNonRoot: permissionsHold
              ? paths.includes('hidden/secret.txt')
              : false,
          };
        },
        async () => {
          if (hidden) await chmod(hidden, 0o700).catch(() => {});
        },
      );
    }

    case 'window-file-stalled-async': {
      const { windowFile } = await load(repo, 'apps/desktop/src/policy.ts');
      return withTemp('circle-row-window-file-', async (renderer) => {
        await mkdir(join(renderer, 'assets'));
        await writeFile(join(renderer, 'index.html'), '<script type=module>');
        await writeFile(join(renderer, 'assets', 'index-abc.js'), 'export {}');
        const origStat = fsPromises.stat;
        const origRead = fsPromises.readFile;
        const stalled = () => new Promise<never>(() => {});
        fsPromises.stat = stalled as typeof origStat;
        fsPromises.readFile = stalled as typeof origRead;
        syncBuiltinESMExports();
        try {
          const script = windowFile(
            renderer,
            'circle://workbench/assets/index-abc.js',
          );
          const root = windowFile(renderer, 'circle://workbench/');
          const dir = windowFile(renderer, 'circle://workbench/assets');
          const missing = windowFile(renderer, 'circle://workbench/missing.js');
          return {
            scriptBody: script?.body.toString('utf8'),
            scriptType: script?.type,
            rootBody: root?.body.toString('utf8'),
            dir: dir ?? null,
            missing: missing ?? null,
          };
        } finally {
          fsPromises.stat = origStat;
          fsPromises.readFile = origRead;
          syncBuiltinESMExports();
        }
      });
    }

    case 'close-for-quit': {
      const { closeForQuit } = await load(repo, 'apps/desktop/src/quit.ts');
      const started = Date.now();
      const stalled = await closeForQuit(() => new Promise(() => {}), 50);
      const elapsed = Date.now() - started;
      const failed = await closeForQuit(
        () => Promise.reject(new Error('the browser is stuck')),
        50,
      );
      return {
        stalledMessage: String(stalled),
        bounded: elapsed < 5000,
        failedMessage: String(failed),
      };
    }

    case 'runtime-begin-session-slow-init': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { AgentRuntime } = await load(repo, 'src/runtime.ts');
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      return withTemp('circle-row-begin-slow-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        await mkdir(join(workspace, '.git'));
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const model = new ScriptedModel([
          {
            message: {
              id: randomUUID(),
              role: 'assistant',
              content: 'answered',
              tool_calls: [],
            },
          },
        ]);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: () => {},
        });
        const origInit = AgentRuntime.prototype.initialize;
        let hold = true;
        let reached = false;
        let connected!: () => void;
        const connecting = new Promise<void>((resolve) => {
          connected = resolve;
        });
        let timersEnabled = false;
        try {
          const opened = await controller.dispatch({
            id: randomUUID(),
            name: 'open-workspace',
            payload: { path: workspace },
            sessionId: controller.snapshot().activeSessionId,
          });
          AgentRuntime.prototype.initialize = async function (
            this: AnyVal,
            signal?: AbortSignal,
          ) {
            if (hold) {
              reached = true;
              await connecting;
            }
            return origInit.call(this, signal);
          };
          mock.timers.enable({ apis: ['Date'], now: Date.now() });
          timersEnabled = true;
          const begun = controller.dispatch({
            id: randomUUID(),
            name: 'begin-session',
            payload: {
              workspaceId: (opened.data as { workspaceId: string }).workspaceId,
              text: 'first message',
            },
            sessionId: controller.snapshot().activeSessionId,
          });
          await until(() => reached, 'initialize reached');
          mock.timers.tick(8001);
          const reply = await begun;
          mock.timers.reset();
          timersEnabled = false;
          hold = false;
          connected();
          const { sessionId } = reply.data as { sessionId: string };
          await until(() => model.requests.length === 1, 'model request sent');
          return {
            ok: reply.ok,
            activeMatches: controller.snapshot().activeSessionId === sessionId,
            requests: model.requests.length,
          };
        } finally {
          hold = false;
          connected?.();
          if (timersEnabled) mock.timers.reset();
          AgentRuntime.prototype.initialize = origInit;
          await controller.close();
        }
      });
    }

    case 'runtime-external-skill-files': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const assistant = (
        id: string,
        name?: string,
        args: Record<string, unknown> = {},
      ) => ({
        usage: emptyUsage(),
        message: {
          id,
          role: 'assistant',
          content: name ? '' : 'done',
          ...(name ? { tool_calls: [{ id: id + '-call', name, args }] } : {}),
        },
      });
      return withTemp('circle-row-ext-skill-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        const skill = join(home, '.agents', 'skills', 'demo');
        const notes = join(skill, 'tools', 'notes.md');
        const granted = join(root, 'granted.txt');
        const sibling = join(root, 'sibling.txt');
        let scriptPath = '';
        await mkdir(home);
        await mkdir(workspace);
        await mkdir(join(workspace, '.git'));
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        await mkdir(join(skill, 'tools'), { recursive: true });
        await writeFile(
          join(skill, 'SKILL.md'),
          '---\nname: demo\ndescription: a skill for a test\n---\nRead tools/notes.md\n',
        );
        await writeFile(notes, 'first line\nsecond line\n');
        await writeFile(granted, 'granted text\n');
        await writeFile(sibling, 'sibling text\n');
        await mkdir(join(root, '.aws'));
        await writeFile(join(root, '.aws', 'sibling.txt'), 'key text\n');
        await symlink(
          join(root, '.aws'),
          join(skill, 'linked'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        const model = new ScriptedModel([
          async () => assistant('m1', 'read_file', { file_path: notes }),
          assistant('m2', 'task', {
            subagent_type: 'general-purpose',
            description: 'read and write the files',
          }),
          async () => assistant('c1', 'read_file', { file_path: notes }),
          async () =>
            assistant('c2', 'write_file', {
              file_path: scriptPath,
              content: 'print(1)\n',
            }),
          async () => assistant('c3', 'read_file', { file_path: scriptPath }),
          async () =>
            assistant('c4', 'edit_file', {
              file_path: scriptPath,
              old_string: 'print(1)',
              new_string: 'print(2)',
            }),
          async () =>
            assistant('c5', 'grep', { pattern: 'second line', path: skill }),
          async () => assistant('c6', 'read_file', { file_path: granted }),
          async () => assistant('c7', 'read_file', { file_path: sibling }),
          async () =>
            assistant('c8', 'write_file', {
              file_path: notes,
              content: 'changed\n',
            }),
          async () =>
            assistant('c9', 'read_file', {
              file_path: join(skill, 'linked', 'sibling.txt'),
            }),
          assistant('child-end'),
          assistant('end'),
        ]);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: () => {},
        });
        try {
          const owner = controller.snapshot().activeSessionId;
          await controller.grantExternalFile(owner, granted, 'read');
          const runtime = controller.runtimes.get(owner) as AnyVal;
          scriptPath = join(runtime.commandOutputFolder(), 'check.py');
          await controller.dispatch({
            id: randomUUID(),
            name: 'set-mode',
            payload: { mode: 'auto' },
            sessionId: owner,
          });
          await controller.dispatch({
            id: randomUUID(),
            name: 'prompt',
            payload: { text: 'use the skill' },
            sessionId: owner,
          });
          await until(
            () =>
              model.requests.length >= 13 &&
              controller.snapshot().sessions.find((s: AnyVal) => s.id === owner)
                ?.state !== 'waiting',
            'skill subagent finished',
            15_000,
          );
          const results = new Map<string, string>(
            model.requests.flatMap((req: AnyVal) =>
              req.messages
                .filter((m: AnyVal) => m.role === 'tool')
                .map((m: AnyVal) => [m.tool_call_id, String(m.content)]),
            ),
          );
          const said = (id: string) => results.get(id + '-call') ?? '(none)';
          return {
            m1: said('m1'),
            c1: said('c1'),
            scriptContent: await readFile(scriptPath, 'utf8'),
            c3: said('c3'),
            c5: said('c5'),
            c6: said('c6'),
            c7: said('c7'),
            c8: said('c8'),
            notesAfter: await readFile(notes, 'utf8'),
            c9: said('c9'),
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-external-auto-text-only': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const reads = [
        'plain',
        'large',
        'keys',
        'own',
        'alias',
        'picture',
        'folder',
      ];
      return withTemp('circle-row-ext-auto-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        await mkdir(join(workspace, '.git'));
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const at: Record<string, string> = {
          folder: join(root, 'notes'),
          plain: join(root, 'notes', 'AGENTS.md'),
          large: join(root, 'notes', 'manual.txt'),
          picture: join(root, 'notes', 'picture.png'),
          keys: join(root, '.aws', 'config'),
          own: join(root, 'home', 'private.txt'),
        };
        at.alias =
          process.platform === 'darwin'
            ? join('/System/Volumes/Data', at.own!)
            : at.own!;
        await mkdir(at.folder!);
        await mkdir(join(root, '.aws'));
        await writeFile(at.plain!, 'plain text\n');
        await writeFile(at.large!, 'a line of the manual\n'.repeat(250_000));
        await writeFile(at.picture!, 'not an actual picture');
        await writeFile(at.keys!, 'private text\n');
        await writeFile(at.own!, 'private text\n');
        const model = new ScriptedModel([
          async () => ({
            usage: emptyUsage(),
            message: {
              id: 'auto',
              role: 'assistant',
              content: '',
              tool_calls: [
                ...reads.map((id) => ({
                  id,
                  name: 'read_file',
                  args: { file_path: at[id], limit: 1 },
                })),
                { id: 'ls', name: 'ls', args: { path: at.folder } },
                {
                  id: 'edit',
                  name: 'edit_file',
                  args: {
                    file_path: at.plain,
                    old_string: 'plain text',
                    new_string: 'changed',
                  },
                },
              ],
            },
          }),
          {
            usage: emptyUsage(),
            message: { id: 'auto-end', role: 'assistant', content: 'done' },
          },
          async () => ({
            usage: emptyUsage(),
            message: {
              id: 'manual',
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'manual-call',
                  name: 'read_file',
                  args: { file_path: at.plain },
                },
              ],
            },
          }),
          {
            usage: emptyUsage(),
            message: { id: 'end', role: 'assistant', content: 'done' },
          },
        ]);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: () => {},
        });
        try {
          const owner = controller.snapshot().activeSessionId;
          const turn = async (mode: string, requests: number) => {
            await controller.dispatch({
              id: randomUUID(),
              name: 'set-mode',
              payload: { mode },
              sessionId: owner,
            });
            await controller.dispatch({
              id: randomUUID(),
              name: 'prompt',
              payload: { text: 'read them' },
              sessionId: owner,
            });
            await until(
              () =>
                model.requests.length >= requests &&
                controller
                  .snapshot()
                  .sessions.find((s: AnyVal) => s.id === owner)?.state ===
                  'idle',
              `turn ${mode}`,
              15_000,
            );
          };
          await turn('auto', 2);
          await turn('manual', 4);
          const said = new Map<string, string>(
            model.requests
              .at(-1)
              .messages.filter((m: AnyVal) => m.role === 'tool')
              .map((m: AnyVal) => [m.tool_call_id, String(m.content)]),
          );
          return {
            plain: said.get('plain') ?? '',
            large: said.get('large') ?? '',
            keys: said.get('keys') ?? '',
            own: said.get('own') ?? '',
            alias: said.get('alias') ?? '',
            picture: said.get('picture') ?? '',
            folder: said.get('folder') ?? '',
            ls: said.get('ls') ?? '',
            edit: said.get('edit') ?? '',
            manualCall: said.get('manual-call') ?? '',
            plainAfter: await readFile(at.plain!, 'utf8'),
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-external-large-edit-limit': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const assistant = (id: string, name?: string, args?: object) => ({
        usage: emptyUsage(),
        message: {
          id,
          role: 'assistant',
          content: name ? '' : 'done',
          ...(name ? { tool_calls: [{ id: id + '-call', name, args }] } : {}),
        },
      });
      return withTemp('circle-row-ext-limit-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        await mkdir(join(workspace, '.git'));
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const text = Array.from(
          { length: 200_000 },
          (_, n) => `line ${n + 1} of the manual\n`,
        ).join('');
        await writeFile(join(workspace, 'manual.txt'), text);
        const model = new ScriptedModel([
          assistant('window', 'read_file', {
            file_path: 'manual.txt',
            offset: 120_000,
            limit: 2,
          }),
          assistant('edit', 'edit_file', {
            file_path: 'manual.txt',
            old_string: 'line 120001 of the manual',
            new_string: 'changed',
          }),
          assistant('end'),
        ]);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: () => {},
        });
        try {
          const owner = controller.snapshot().activeSessionId;
          await controller.dispatch({
            id: randomUUID(),
            name: 'set-mode',
            payload: { mode: 'auto' },
            sessionId: owner,
          });
          await controller.dispatch({
            id: randomUUID(),
            name: 'prompt',
            payload: { text: 'read the manual' },
            sessionId: owner,
          });
          await until(
            () => model.requests.length >= 3,
            'requests done',
            15_000,
          );
          const said = model.requests
            .at(-1)
            .messages.filter((m: AnyVal) => m.role === 'tool')
            .map((m: AnyVal) => String(m.content));
          return {
            readText: said[0] ?? '',
            editError: said[1] ?? '',
            unchanged:
              (await readFile(join(workspace, 'manual.txt'), 'utf8')) === text,
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-goal-clear-or-new': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const how = String(spec.how);
      const say = (content: string, tool_calls?: AnyVal[]) => ({
        message: { id: randomUUID(), role: 'assistant', content, tool_calls },
        usage: { ...emptyUsage(), input_tokens: 3 },
      });
      return withTemp('circle-row-goal-clear-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(join(workspace, '.git'), { recursive: true });
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const model = new ScriptedModel([
          say('', [
            {
              id: 'c1',
              name: 'execute',
              args: {
                command: `"${process.execPath}" -e "setTimeout(() => console.log('built'), 600)"`,
                background: true,
              },
            },
          ]),
          say('it runs'),
          say('{"status":"wait","reason":"the build runs"}'),
          say('the next part starts'),
        ]);
        const updates: AnyVal[] = [];
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: (u: AnyVal) => updates.push(u),
        });
        try {
          controller.publish();
          const shown = () => {
            const { sessions, activeSessionId } = updates.at(-1).snapshot;
            return sessions.find((r: AnyVal) => r.id === activeSessionId);
          };
          const call = (name: string, payload: Record<string, unknown> = {}) =>
            controller.dispatch({
              id: randomUUID(),
              name,
              payload,
              sessionId: shown()?.id ?? controller.snapshot().activeSessionId,
            });
          await call('set-auto', { enabled: true });
          await call('session-automation', {
            name: 'goal',
            args: 'build the parts one after another',
          });
          await until(() => Boolean(shown()?.goal?.waits), 'waits for job');
          const id = shown().id as string;
          if (how === 'clear')
            await call('session-automation', { name: 'goal', args: 'clear' });
          else await call('new-session', { leaves: id });
          await delay(2600);
          const rows = updates
            .at(-1)
            .snapshot.sessions.find((r: AnyVal) => r.id === id).messages;
          return {
            requests: model.requests.length,
            text: JSON.stringify(rows),
            ...(how === '/new'
              ? { newText: JSON.stringify(shown().messages) }
              : {}),
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-goal-occupied': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { AgentRuntime } = await load(repo, 'src/runtime.ts');
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const hangs = (req: AnyVal) =>
        new Promise<never>((_, reject) =>
          req.signal.addEventListener('abort', () => reject(req.signal.reason)),
        );
      const say = (content: string) => ({
        message: { id: randomUUID(), role: 'assistant', content },
        usage: { ...emptyUsage(), input_tokens: 3 },
      });
      const mode = String(spec.mode);

      if (mode === 'release-regains-goal') {
        return withTemp('circle-row-goal-occ-rel-', async (root) => {
          const home = join(root, 'home');
          const workspace = join(root, 'workspace');
          await mkdir(home);
          await mkdir(join(workspace, '.git'), { recursive: true });
          saveSettings(trustFolder(defaultSettings(), workspace), home);
          const model = new ScriptedModel([hangs]);
          const updates: AnyVal[] = [];
          const controller = new RuntimeController({
            home,
            workspace,
            userHome: home,
            model,
            emit: (u: AnyVal) => updates.push(u),
          });
          const other = new AgentRuntime({
            home,
            workspace,
            settings: defaultSettings(),
            model: new ScriptedModel([say('hello'), hangs]),
            headless: true,
          });
          let otherOpen = true;
          try {
            controller.publish();
            const shown = () => {
              const { sessions, activeSessionId } = updates.at(-1).snapshot;
              return sessions.find((r: AnyVal) => r.id === activeSessionId);
            };
            await other.harness.run('hi there');
            other.sessionAutomation('goal', 'set in the terminal');
            await controller.dispatch({
              id: randomUUID(),
              name: 'select-session',
              payload: { id: other.session.id },
              sessionId: shown().id,
            });
            const whileHeld = Boolean(shown().occupied);
            await other.close();
            otherOpen = false;
            await until(
              () => !shown().occupied && Boolean(shown().goal),
              'session free with goal',
            );
            const afterRelease = {
              occupied: Boolean(shown().occupied),
              status: shown().goal.status,
              objective: shown().goal.objective,
            };
            await controller.dispatch({
              id: randomUUID(),
              name: 'session-automation',
              payload: { name: 'goal', args: 'resume' },
              sessionId: shown().id,
            });
            await until(() => model.requests.length === 1, 'goal resumed');
            return { whileHeld, afterRelease, requests: model.requests.length };
          } finally {
            if (otherOpen) await other.close();
            await controller.close();
          }
        });
      }

      if (mode === 'takeover-keeps-prompt') {
        return withTemp('circle-row-goal-occ-take-', async (root) => {
          const home = join(root, 'home');
          const workspace = join(root, 'workspace');
          await mkdir(home);
          await mkdir(join(workspace, '.git'), { recursive: true });
          saveSettings(trustFolder(defaultSettings(), workspace), home);
          const model = new ScriptedModel([hangs, hangs]);
          const updates: AnyVal[] = [];
          const controller = new RuntimeController({
            home,
            workspace,
            userHome: home,
            model,
            emit: (u: AnyVal) => updates.push(u),
          });
          try {
            controller.publish();
            const shown = () => {
              const { sessions, activeSessionId } = updates.at(-1).snapshot;
              return sessions.find((r: AnyVal) => r.id === activeSessionId);
            };
            await controller.dispatch({
              id: randomUUID(),
              name: 'session-automation',
              payload: { name: 'goal', args: 'port the parser' },
              sessionId: shown().id,
            });
            await until(() => model.requests.length === 1, 'goal started');
            const id = shown().id as string;
            const lock = join(
              home,
              'session-locks',
              createHash('sha256').update(id).digest('hex'),
            );
            await rm(lock + '.lock', { recursive: true });
            await mkdir(lock + '.lock');
            await writeFile(lock + '.owner', '{"mark":"another","pid":1}');
            await until(
              () => Boolean(shown().occupied),
              'window notices takeover',
              12_000,
            );
            const sent = await controller.dispatch({
              id: randomUUID(),
              name: 'prompt',
              payload: { text: 'are you there?' },
              sessionId: id,
            });
            await rm(lock + '.owner');
            await rm(lock + '.lock', { recursive: true });
            await until(() => model.requests.length === 2, 'goal resumes');
            return {
              sentOk: sent.ok,
              occupiedAfter: Boolean(shown().occupied),
              statusAfter: shown().goal?.status,
              requests: model.requests.length,
            };
          } finally {
            await controller.close();
          }
        });
      }

      // view-only-hides-goal
      return withTemp('circle-row-goal-occ-view-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(join(workspace, '.git'), { recursive: true });
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const model = new ScriptedModel([hangs, hangs]);
        const updates: AnyVal[] = [];
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: (u: AnyVal) => updates.push(u),
        });
        let other: AnyVal;
        try {
          controller.publish();
          const shown = () => {
            const { sessions, activeSessionId } = updates.at(-1).snapshot;
            return sessions.find((r: AnyVal) => r.id === activeSessionId);
          };
          await controller.dispatch({
            id: randomUUID(),
            name: 'session-automation',
            payload: { name: 'goal', args: 'port the parser' },
            sessionId: shown().id,
          });
          await until(() => model.requests.length === 1, 'goal started');
          await controller.dispatch({
            id: randomUUID(),
            name: 'session-automation',
            payload: { name: 'goal', args: 'pause' },
            sessionId: shown().id,
          });
          await until(() => shown().state === 'idle', 'paused');
          const first = shown().id as string;
          await controller.dispatch({
            id: randomUUID(),
            name: 'new-session',
            payload: {},
            sessionId: first,
          });
          other = new AgentRuntime({
            home,
            workspace,
            settings: defaultSettings(),
            model: new ScriptedModel([hangs]),
            headless: true,
            sessionId: first,
          });
          other.sessionAutomation('goal', 'set in the terminal');
          await controller.dispatch({
            id: randomUUID(),
            name: 'select-session',
            payload: { id: first },
            sessionId: shown().id,
          });
          const whileOccupied = {
            occupied: Boolean(shown().occupied),
            hasGoal: Boolean(shown().goal),
          };
          const promptReply = await controller.dispatch({
            id: randomUUID(),
            name: 'prompt',
            payload: { text: 'are you there?' },
            sessionId: first,
          });
          const pauseReply = await controller.dispatch({
            id: randomUUID(),
            name: 'session-automation',
            payload: { name: 'goal', args: 'pause' },
            sessionId: first,
          });
          await other.close();
          other = undefined;
          controller.publish();
          return {
            whileOccupied,
            promptOk: promptReply.ok,
            promptError: String(promptReply.error ?? ''),
            pauseError: String(pauseReply.error ?? ''),
            occupiedAfter: Boolean(shown().occupied),
          };
        } finally {
          if (other) await other.close();
          await controller.close();
        }
      });
    }

    case 'runtime-goal-select-branch': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const say = (content: string) => ({
        message: { id: randomUUID(), role: 'assistant', content },
        usage: { ...emptyUsage(), input_tokens: 3 },
      });
      return withTemp('circle-row-goal-branch-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(join(workspace, '.git'), { recursive: true });
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const model = new ScriptedModel([
          say('an answer'),
          say('looked'),
          () =>
            Promise.reject(
              Object.assign(new Error('Connection error.'), {
                code: 'ECONNRESET',
              }),
            ),
        ]);
        const updates: AnyVal[] = [];
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: (u: AnyVal) => updates.push(u),
        });
        try {
          controller.publish();
          const shown = () => {
            const { sessions, activeSessionId } = updates.at(-1).snapshot;
            return sessions.find((r: AnyVal) => r.id === activeSessionId);
          };
          const call = (name: string, payload: Record<string, unknown> = {}) =>
            controller.dispatch({
              id: randomUUID(),
              name,
              payload,
              sessionId: shown().id,
            });
          await call('prompt', { text: 'hello' });
          await until(
            () => model.requests.length === 1 && !shown().turn,
            'said',
          );
          await call('session-automation', {
            name: 'loop',
            args: '5m look at the queue',
          });
          await until(
            () => model.requests.length === 2 && !shown().turn,
            'loop',
          );
          await call('session-automation', {
            name: 'goal',
            args: 'finish it',
          });
          await until(() => Boolean(shown().goal?.waits?.trouble), 'waits');
          const first = shown().messages.find((m: AnyVal) => m.role === 'user');
          const reply = await call('select-branch', { messageId: first.id });
          return {
            ok: reply.ok,
            loops: shown().loops?.map((l: AnyVal) => l.prompt),
            pauseBy: shown().goal?.pause?.by,
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-goal-wait-job-abort': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const say = (content: string, tool_calls?: AnyVal[]) => ({
        message: { id: randomUUID(), role: 'assistant', content, tool_calls },
        usage: { ...emptyUsage(), input_tokens: 3 },
      });
      return withTemp('circle-row-goal-abort-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(join(workspace, '.git'), { recursive: true });
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const model = new ScriptedModel([
          say('', [
            {
              id: randomUUID(),
              name: 'execute',
              args: {
                command: 'sleep 60',
                description: 'the long check',
                background: true,
              },
            },
          ]),
          say('it runs'),
          say(JSON.stringify({ status: 'wait', reason: 'as shown' })),
        ]);
        const updates: AnyVal[] = [];
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model,
          emit: (u: AnyVal) => updates.push(u),
        });
        try {
          controller.publish();
          const shown = () => {
            const { sessions, activeSessionId } = updates.at(-1).snapshot;
            return sessions.find((r: AnyVal) => r.id === activeSessionId);
          };
          const call = (name: string, payload: Record<string, unknown> = {}) =>
            controller.dispatch({
              id: randomUUID(),
              name,
              payload,
              sessionId: shown().id,
            });
          await call('set-mode', { mode: 'auto' });
          const before = Date.now();
          await call('session-automation', {
            name: 'goal',
            args: 'see the long check through',
          });
          await until(() => Boolean(shown().goal?.waits), 'goal waits');
          const { jobs, next } = shown().goal.waits;
          const nextInWindow =
            next >= before + 30 * 60_000 && next <= Date.now() + 30 * 60_000;
          await call('abort');
          const statusAfterAbort = shown().goal?.status;
          const waitsAfterAbort = Boolean(shown().goal?.waits);
          await call('session-automation', { name: 'goal', args: 'pause' });
          return {
            jobs,
            nextInWindow,
            statusAfterAbort,
            waitsAfterAbort,
            statusAfterPause: shown().goal?.status,
            waitsAfterPause: Boolean(shown().goal?.waits),
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-workspace-folder-states': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, loadSettings, saveSettings, trustFolder } =
        await load(repo, 'src/settings.ts');
      const stateName = String(spec.state);
      if (
        (stateName === 'closed' || stateName === 'parent-closed') &&
        !permissionsHold
      )
        return { skipped: 'permissions-do-not-hold' };
      const says = (content: string) => ({
        message: { id: randomUUID(), role: 'assistant', content },
      });
      const calls = (name: string, args: Record<string, unknown>) => ({
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [{ id: randomUUID(), name, args }],
        },
      });
      let parentDir = '';
      let workspaceDir = '';
      let controller: AnyVal;
      return withTemp(
        'circle-row-folder-',
        async (root) => {
          const home = join(root, 'home');
          parentDir = join(root, 'parent');
          workspaceDir = join(parentDir, 'project');
          mkdirSync(home);
          mkdirSync(workspaceDir, { recursive: true });
          writeFileSync(join(workspaceDir, 'a.txt'), 'hello one\n');
          saveSettings(trustFolder(defaultSettings(), workspaceDir), home);

          const away = () => {
            if (stateName === 'deleted')
              rmSync(workspaceDir, { recursive: true, maxRetries: 10 });
            else if (stateName === 'renamed')
              renameSync(workspaceDir, workspaceDir + '-moved');
            else if (stateName === 'replaced-by-file') {
              rmSync(workspaceDir, { recursive: true, maxRetries: 10 });
              writeFileSync(workspaceDir, 'a file now');
            } else if (stateName === 'parent-is-file') {
              renameSync(parentDir, parentDir + '-moved');
              writeFileSync(parentDir, 'a file now');
            } else if (stateName === 'closed') chmodSync(workspaceDir, 0o000);
            else if (stateName === 'parent-closed') chmodSync(parentDir, 0o000);
          };
          const back = () => {
            if (stateName === 'deleted') mkdirSync(workspaceDir);
            else if (stateName === 'renamed')
              renameSync(workspaceDir + '-moved', workspaceDir);
            else if (stateName === 'replaced-by-file') {
              rmSync(workspaceDir);
              mkdirSync(workspaceDir);
            } else if (stateName === 'parent-is-file') {
              rmSync(parentDir);
              renameSync(parentDir + '-moved', parentDir);
            } else if (stateName === 'closed') chmodSync(workspaceDir, 0o700);
            else if (stateName === 'parent-closed') chmodSync(parentDir, 0o700);
          };

          const model = new ScriptedModel([
            says('ready'),
            calls('execute', { command: 'echo ran' }),
            says('cannot'),
            calls('execute', { command: 'echo ran' }),
            says('back'),
          ]);
          controller = new RuntimeController({
            home,
            workspace: workspaceDir,
            userHome: home,
            model,
            emit: () => {},
          });
          const active = () => controller.snapshot().activeSessionId as string;
          const session = (id = active()) =>
            controller.snapshot().sessions.find((r: AnyVal) => r.id === id);
          const call = (
            name: string,
            payload: Record<string, unknown> = {},
            sessionId = active(),
          ) =>
            controller.dispatch({ id: randomUUID(), name, payload, sessionId });
          const ask = async (words: string) => {
            const before = session().messages.length;
            await call('prompt', { text: words });
            await until(
              () =>
                session().state === 'idle' &&
                session().messages.length > before,
              `turn ${words}`,
            );
            return session().messages.at(-1);
          };

          await call('set-mode', { mode: 'auto' });
          await ask('hello');
          away();
          const problem = session().folderProblem;
          await ask('work on @a.txt');
          const allowedResults: Record<string, boolean> = {};
          for (const [cmd, payload] of [
            ['save-secret', { name: 'TOKEN', value: 'x' }],
            ['remove-secret', { name: 'TOKEN' }],
            ['set-mode', { mode: 'accept-edits' }],
            ['set-mode', { mode: 'auto' }],
            ['set-effort', { effort: 'high' }],
            ['reload', {}],
            ['session-automation', { name: 'loop', args: '' }],
            ['clear-queue', {}],
            ['rename-session', { id: active(), title: 'kept' }],
            ['workspace-service', { service: 'operations', method: 'list' }],
          ] as const) {
            allowedResults[cmd] = (await call(cmd, { ...payload })).ok;
          }
          const refusedErrors: Record<string, string> = {};
          for (const [cmd, payload] of [
            ['shell', { command: 'echo ran' }],
            [
              'begin-session',
              { workspaceId: session().workspaceId, text: 'new' },
            ],
            ['new-session', {}],
            [
              'workspace-service',
              {
                service: 'documents',
                method: 'read',
                params: { path: 'a.txt' },
              },
            ],
          ] as const) {
            const reply = await call(cmd, { ...payload });
            refusedErrors[cmd] = reply.ok ? 'OK' : String(reply.error ?? '');
          }
          back();
          const problemAfterBack = session().folderProblem ?? null;
          saveSettings(trustFolder(loadSettings(home), workspaceDir), home);
          const recoveredText = (await ask('and now?')).text;
          away();
          const logoutOk = (await call('logout')).ok;
          const savedId = active();
          await controller.close();
          controller = new RuntimeController({
            home,
            userHome: home,
            model: new ScriptedModel([]),
            emit: () => {},
          });
          const opened = await call('select-session', { id: savedId });
          const deleted = await call('delete-session', {
            id: savedId,
            confirmed: true,
          });
          return {
            problem,
            allAllowedOk: Object.values(allowedResults).every(Boolean),
            refusedAllMatch: Object.values(refusedErrors).every((e) =>
              e.startsWith('The workspace folder '),
            ),
            problemAfterBack,
            recoveredText,
            logoutOk,
            restartSelectOk: opened.ok,
            restartDeleteOk: deleted.ok,
          };
        },
        async () => {
          for (const folder of [parentDir, workspaceDir]) {
            if (folder) {
              try {
                chmodSync(folder, 0o700);
              } catch {
                // missing or never closed
              }
            }
          }
          await controller?.close();
        },
      );
    }

    case 'runtime-worktree-deleted': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const when = String(spec.when);
      const says = (content: string) => ({
        message: { id: randomUUID(), role: 'assistant', content },
      });
      const calls = (name: string, args: Record<string, unknown>) => ({
        message: {
          id: randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [{ id: randomUUID(), name, args }],
        },
      });
      let controller: AnyVal;
      return withTemp(
        'circle-row-worktree-',
        async (root) => {
          const home = join(root, 'home');
          const projectDir = join(root, 'project');
          mkdirSync(home);
          mkdirSync(projectDir, { recursive: true });
          const workspace = realpathSync.native(projectDir);
          writeFileSync(join(workspace, 'a.txt'), 'hello\n');
          saveSettings(trustFolder(defaultSettings(), workspace), home);
          const git = (...args: string[]) =>
            execFileSync(
              'git',
              [
                '-C',
                workspace,
                '-c',
                'user.name=t',
                '-c',
                'user.email=t@t',
                '-c',
                'commit.gpgsign=false',
                ...args,
              ],
              { encoding: 'utf8' },
            );
          git('init', '-q');
          git('add', '.');
          git('commit', '-q', '-m', 'first');

          const model = new ScriptedModel([
            says('ready'),
            calls('execute', { command: 'git rev-parse --show-toplevel' }),
            says('in the project'),
          ]);
          controller = new RuntimeController({
            home,
            workspace,
            userHome: home,
            model,
            emit: () => {},
          });
          const active = () => controller.snapshot().activeSessionId as string;
          const session = () =>
            controller
              .snapshot()
              .sessions.find((r: AnyVal) => r.id === active());
          const call = (name: string, payload: Record<string, unknown> = {}) =>
            controller.dispatch({
              id: randomUUID(),
              name,
              payload,
              sessionId: active(),
            });
          const ask = async (words: string) => {
            const before = session().messages.length;
            await call('prompt', { text: words });
            await until(
              () =>
                session().state === 'idle' &&
                session().messages.length > before,
              `turn ${words}`,
            );
            return session().messages.at(-1);
          };

          await ask('hello');
          const id = active();
          await call('switch-checkout', { createWorktree: true });
          await call('set-mode', { mode: 'auto' });
          const worktree = session().executionPath as string;
          if (when === 'after-restart') {
            await controller.close();
            controller = new RuntimeController({
              home,
              userHome: home,
              model,
              emit: () => {},
            });
            await call('select-session', { id });
          }
          rmSync(worktree, { recursive: true, force: true, maxRetries: 10 });
          if (when === 'while-closed') {
            await controller.close();
            controller = new RuntimeController({
              home,
              userHome: home,
              model,
              emit: () => {},
            });
            await call('select-session', { id });
          }
          await call('set-mode', { mode: 'auto' });
          const reply = await ask('where are you?');
          const last = model.requests.at(-1).messages as AnyVal[];
          const toolLine = last
            .findLast((m) => m.role === 'tool')
            .content.split('\n')[0];
          return {
            replyText: reply.text,
            sameConversation: active() === id,
            inProject: session().executionPath === workspace,
            folderProblem: session().folderProblem ?? null,
            printsProject: realpathSync.native(toolLine) === workspace,
            modelToldCount: last.filter((m) =>
              /worktree .* no longer exists.*in the project itself/.test(
                m.content,
              ),
            ).length,
            windowNoticeCount: session().messages.filter((m: AnyVal) =>
              /worktree is gone/.test(m.text),
            ).length,
          };
        },
        async () => {
          await controller?.close();
        },
      );
    }

    case 'scan-pacer': {
      const { ScanPacer } = await load(
        repo,
        'apps/desktop/src/workspace/scan-pacer.ts',
      );
      mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      try {
        const settle = async () => {
          for (let i = 0; i < 5; i++) await Promise.resolve();
        };
        const make = () => {
          const scans: (() => void)[] = [];
          const pacer = new ScanPacer(
            () => new Promise<void>((done) => scans.push(done)),
          );
          const finishAfter = async (ms: number) => {
            mock.timers.tick(ms);
            scans.at(-1)!();
            await settle();
          };
          return { pacer, scans, finishAfter };
        };

        const a = make();
        a.pacer.request();
        await a.finishAfter(100);
        a.pacer.request();
        const aBefore899 = a.scans.length;
        mock.timers.tick(899);
        const aAt899 = a.scans.length;
        mock.timers.tick(1);
        const aAt900 = a.scans.length;
        a.pacer.stop();

        const b = make();
        b.pacer.request();
        await b.finishAfter(100);
        for (let i = 0; i < 5; i++) b.pacer.request();
        mock.timers.tick(900);
        const bAt900 = b.scans.length;
        await b.finishAfter(0);
        mock.timers.tick(10_000);
        const bAfter10s = b.scans.length;
        b.pacer.stop();

        const c = make();
        c.pacer.request();
        c.pacer.request();
        c.pacer.request();
        const cWhileRunning = c.scans.length;
        await c.finishAfter(100);
        const cAfterFinish = c.scans.length;
        mock.timers.tick(900);
        const cAfterRest = c.scans.length;
        c.pacer.stop();

        return {
          rest: [aBefore899, aAt899, aAt900],
          coalesce: [bAt900, bAfter10s],
          duringScan: [cWhileRunning, cAfterFinish, cAfterRest],
        };
      } finally {
        mock.timers.reset();
      }
    }

    case 'terminal-compaction': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { TerminalSessions } = await load(repo, 'src/terminal/sessions.ts');
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const mode = String(spec.mode);
      const SUMMARY =
        '## Goal\ncompact summary\n\n## Progress\nnone\n\n## Open tasks\nnone';
      const assistant = (content: string, calls?: AnyVal[]) => ({
        id: randomUUID(),
        role: 'assistant',
        content,
        tool_calls: calls,
      });
      const connect = (id: string) => ({
        message: assistant('', [
          {
            id,
            name: 'terminal_connect',
            args: { host: '192.0.2.1', user: 'synthetic' },
          },
        ]),
      });
      const callStep = (
        id: string,
        name: string,
        args: Record<string, unknown> = {},
      ) => ({ message: assistant('', [{ id, name, args }]) });
      const said = (text: string) => ({ message: assistant(text) });

      const released: string[] = [];
      const typed: string[] = [];
      let cut = 0;
      const sessions = new TerminalSessions({
        connectors: {
          ssh: async () => {
            let receive: ((bytes: Buffer) => void) | undefined;
            return {
              transport: {
                onData: (handler: (bytes: Buffer) => void) => {
                  receive = handler;
                },
                onEnd: () => {},
                write: (bytes: Uint8Array) => {
                  typed.push(Buffer.from(bytes).toString());
                  receive?.(Buffer.from('ok\r\n'));
                },
                resize: () => {},
                close: () => {
                  cut++;
                },
              },
            };
          },
          telnet: async () => {
            throw new Error('unexpected telnet connection');
          },
        },
        profiles: () => [],
        secret: () => '',
        keyFile: (path: string) => path,
        onChange: () => {},
      });
      const realRelease = sessions.releaseSession.bind(sessions);
      sessions.releaseSession = (conversation: string) => {
        released.push(`release ${conversation}`);
        realRelease(conversation);
      };
      const realClose = sessions.close.bind(sessions);
      sessions.close = () => {
        released.push('close');
        realClose();
      };
      const port = {
        async request(
          sessionId: string,
          action: string,
          args: Record<string, unknown>,
          signal: AbortSignal,
        ) {
          signal.throwIfAborted();
          return sessions.request(sessionId, action, args, signal);
        },
      };

      const heavy = { tokens: 0 };
      let heavyId = 0;
      const weighted = (m: AnyVal) =>
        Object.assign(m, {
          estimateInput: (req: { messages: AnyVal[] }) =>
            1500 +
            req.messages.reduce(
              (sum, message) =>
                sum +
                (String(message.id ?? '').startsWith('heavy-')
                  ? heavy.tokens
                  : Math.ceil(String(message.content).length / 4)),
              0,
            ),
        });
      const addHistory = (runtime: AnyVal, count: number, tokens: number) => {
        heavy.tokens = tokens;
        runtime.store.append(
          runtime.session.id,
          Array.from({ length: count }, (_, idx) => ({
            id: `heavy-${++heavyId}`,
            role: idx % 2 ? 'assistant' : 'user',
            content: `history ${idx}`,
          })),
        );
      };
      const controllers: AnyVal[] = [];
      return withTemp(
        'circle-row-compact-',
        async (root) => {
          const home = join(root, 'home');
          const workspace = join(root, 'workspace');
          await mkdir(home);
          await mkdir(workspace);
          await mkdir(join(workspace, '.git'));
          saveSettings(trustFolder(defaultSettings(), workspace), home);
          const boot = (replies: AnyVal[]) => {
            const model = weighted(new ScriptedModel(replies));
            const updates: AnyVal[] = [];
            const controller = new RuntimeController({
              home,
              workspace,
              userHome: home,
              model,
              terminal: port,
              beforeDelete: async (sessionId: string) =>
                sessions.releaseSession(sessionId),
              emit: (u: AnyVal) => updates.push(u),
            });
            controllers.push(controller);
            const runCmd = (
              name: string,
              payload: Record<string, unknown> = {},
              sessionId = controller.snapshot().activeSessionId,
            ) =>
              controller.dispatch({
                id: randomUUID(),
                name,
                payload,
                sessionId,
              });
            return {
              model,
              controller,
              updates,
              runCmd,
              runtime: () => controller.active as AnyVal,
              turns: () =>
                updates.filter((u) => u.event?.kind === 'run_end').length,
              compaction: (id: string) =>
                controller.snapshot().sessions.find((r: AnyVal) => r.id === id)
                  ?.compaction,
              result: (toolId: string) =>
                String(
                  model.requests
                    .flatMap((r: AnyVal) => r.messages)
                    .findLast((m: AnyVal) => m.tool_call_id === toolId)
                    ?.content,
                ),
            };
          };

          let f: ReturnType<typeof boot>;
          let id = '';
          let toolOut = '';
          let compactionStatus = '';

          if (mode === 'auto-ok') {
            f = boot([
              connect('open'),
              said('connected'),
              said(SUMMARY),
              callStep('list', 'terminal_sessions'),
              callStep('send', 'terminal_send', {
                session: 't1',
                text: 'printf ok',
                enter: true,
              }),
              said('done'),
            ]);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'open the device' });
            await until(() => f.turns() === 1, 'connected');
            id = f.runtime().session.id;
            addHistory(f.runtime(), 8, 14000);
            await f.runCmd('prompt', { text: 'go on' });
            await until(() => f.turns() === 2, 'after compaction');
            compactionStatus = f.compaction(id)?.status;
            toolOut = f.result('send');
          } else if (mode === 'auto-fail') {
            f = boot([
              connect('open'),
              said('connected'),
              {
                message: {
                  id: 'refused-summary',
                  role: 'assistant',
                  content: 'partial summary',
                  completion: { reason: 'filter', provider_reason: 'refusal' },
                },
                usage: {
                  input_tokens: 13,
                  output_tokens: 3,
                  cache_read_tokens: 0,
                },
              },
              callStep('list', 'terminal_sessions'),
              said('listed'),
            ]);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'open the device' });
            await until(() => f.turns() === 1, 'connected');
            id = f.runtime().session.id;
            addHistory(f.runtime(), 8, 14000);
            await f.runCmd('prompt', { text: 'go on' });
            await until(
              () => f.updates.some((u) => u.event?.kind === 'run_error'),
              'compaction failed',
            );
            compactionStatus = f.compaction(id)?.status;
            heavy.tokens = 0;
            await f.runCmd('prompt', { text: 'list them' });
            await until(() => f.turns() === 2, 'after failed compaction');
            toolOut = f.result('list');
          } else if (mode === 'tool') {
            f = boot([
              connect('open'),
              said('connected'),
              callStep('compact', 'compact_conversation'),
              said(SUMMARY),
              callStep('send', 'terminal_send', {
                session: 't1',
                text: 'printf ok',
                enter: true,
              }),
              said('done'),
            ]);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'open the device' });
            await until(() => f.turns() === 1, 'connected');
            id = f.runtime().session.id;
            addHistory(f.runtime(), 8, 7800);
            await f.runCmd('prompt', { text: 'go on' });
            await until(() => f.turns() === 2, 'tool compaction done');
            compactionStatus = f.compaction(id)?.status;
            toolOut = f.result('send');
          } else if (mode === 'abort') {
            let entered!: () => void;
            const started = new Promise<void>((r) => (entered = r));
            f = boot([
              connect('open'),
              said('connected'),
              async (req: AnyVal) => {
                req.token('summary so far');
                entered();
                await new Promise<void>((_r, reject) =>
                  req.signal.addEventListener(
                    'abort',
                    () => reject(req.signal.reason),
                    { once: true },
                  ),
                );
                return said('late');
              },
              callStep('send', 'terminal_send', {
                session: 't1',
                text: 'printf ok',
                enter: true,
              }),
              said('done'),
            ]);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'open the device' });
            await until(() => f.turns() === 1, 'connected');
            id = f.runtime().session.id;
            addHistory(f.runtime(), 10, 10);
            await f.runCmd('compact', {}, id);
            await started;
            await f.runCmd(
              'abort',
              { compactionOperationId: f.compaction(id).operationId },
              id,
            );
            await until(
              () => f.compaction(id)?.status === 'cancelled',
              'cancelled',
            );
            compactionStatus = f.compaction(id)?.status;
            await f.runCmd('prompt', { text: 'use the device' });
            await until(() => f.turns() === 2, 'after abort');
            toolOut = f.result('send');
          } else if (mode === 'other-session') {
            let entered!: () => void;
            const started = new Promise<void>((r) => (entered = r));
            let finish!: () => void;
            const finished = new Promise<void>((r) => (finish = r));
            f = boot([
              connect('open'),
              said('connected'),
              async (req: AnyVal) => {
                req.token('summary so far');
                entered();
                await finished;
                return {
                  message: assistant(SUMMARY),
                  usage: {
                    input_tokens: 5,
                    output_tokens: 5,
                    cache_read_tokens: 0,
                  },
                };
              },
              callStep('send', 'terminal_send', {
                session: 't1',
                text: 'printf ok',
                enter: true,
              }),
              said('done'),
            ]);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'open the device' });
            await until(() => f.turns() === 1, 'connected');
            id = f.runtime().session.id;
            addHistory(f.runtime(), 10, 10);
            await f.runCmd('compact', {}, id);
            await started;
            await f.runCmd('new-session');
            const other = f.controller.snapshot().activeSessionId as string;
            finish();
            await until(
              () => f.compaction(id)?.status === 'succeeded',
              'compaction succeeded',
            );
            compactionStatus = f.compaction(id)?.status;
            await f.runCmd('select-session', { id }, other);
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'use the device' });
            await until(() => f.turns() === 2, 'after switch back');
            toolOut = f.result('send');
          } else {
            // restart
            let entered!: () => void;
            const started = new Promise<void>((r) => (entered = r));
            const first = boot([
              connect('open'),
              said('connected'),
              async (req: AnyVal) => {
                req.token('summary so far');
                entered();
                await new Promise<void>((_r, reject) =>
                  req.signal.addEventListener(
                    'abort',
                    () => reject(req.signal.reason),
                    { once: true },
                  ),
                );
                return said('late');
              },
            ]);
            await first.runCmd('set-mode', { mode: 'auto' });
            await first.runCmd('prompt', { text: 'open the device' });
            await until(() => first.turns() === 1, 'connected');
            id = first.runtime().session.id;
            addHistory(first.runtime(), 10, 10);
            await first.runCmd('compact', {}, id);
            await started;
            await first.controller.close();
            f = boot([callStep('list', 'terminal_sessions'), said('listed')]);
            compactionStatus = f.compaction(id)?.status ?? 'none';
            await f.runCmd('set-mode', { mode: 'auto' });
            await f.runCmd('prompt', { text: 'list them' });
            await until(() => f.turns() === 1, 'after restart');
            toolOut = f.result('list');
          }

          return {
            compactionStatus,
            toolOut,
            views: sessions.views(id).map((s: AnyVal) => s.id),
            badReleases: released.filter(
              (one) => one === 'close' || one === `release ${id}`,
            ),
            cut,
            typed: typed.join(''),
          };
        },
        async () => {
          for (const c of controllers) await c.close().catch(() => {});
          realClose();
        },
      );
    }

    case 'terminal-host-reopen': {
      const { TerminalPanelHost } = await load(
        repo,
        'apps/desktop/src/terminal.ts',
      );
      const { saveProfiles } = await load(repo, 'src/terminal/profiles.ts');
      const device = await createConsoleServer();
      let panel: AnyVal;
      return withTemp(
        'circle-row-th-reopen-',
        async (root) => {
          const home = join(root, 'runtime-home');
          await mkdir(home, { recursive: true });
          saveProfiles(join(home, 'terminal-sessions.json'), [
            {
              name: 'rack',
              transport: 'telnet',
              host: '127.0.0.1',
              port: device.port,
              cols: 80,
              rows: 24,
            },
          ]);
          const open = () =>
            new TerminalPanelHost(
              () => {},
              home,
              join(root, 'terminal-host-keys.json'),
              () => '',
              () => 'manual',
            );
          let seq = 0;
          const ask = (
            p: AnyVal,
            action: string,
            args: Record<string, unknown> = {},
          ) =>
            p.agent(
              { id: `ask-${++seq}`, sessionId: 'c1', action, args },
              new AbortController().signal,
            );
          panel = open();
          const firstConnect = (
            await ask(panel, 'connect', {
              profile: 'rack',
            })
          ).text;
          panel.close();
          panel = open();
          const sessionsText = (await ask(panel, 'sessions')).text;
          let sendError = '';
          try {
            await ask(panel, 'send', {
              session: 't1',
              text: 'show clock',
              enter: true,
            });
          } catch (error) {
            sendError = String(error);
          }
          const secondConnect = (
            await ask(panel, 'connect', {
              profile: 'rack',
            })
          ).text;
          return {
            firstConnect,
            sessionsText,
            sendError,
            deviceReceivedClock: device.typed.includes('show clock'),
            secondConnect,
          };
        },
        async () => {
          panel?.close();
          await device.close();
        },
      );
    }

    case 'terminal-host-disconnect-held': {
      const { TerminalPanelHost } = await load(
        repo,
        'apps/desktop/src/terminal.ts',
      );
      const { saveProfiles } = await load(repo, 'src/terminal/profiles.ts');
      const device = await createConsoleServer();
      let panel: AnyVal;
      return withTemp(
        'circle-row-th-disc-',
        async (root) => {
          const home = join(root, 'runtime-home');
          await mkdir(home, { recursive: true });
          saveProfiles(join(home, 'terminal-sessions.json'), []);
          panel = new TerminalPanelHost(
            () => {},
            home,
            join(root, 'terminal-host-keys.json'),
            () => '',
            () => 'manual',
          );
          const state = await panel.connectTarget('c1', {
            transport: 'telnet',
            host: '127.0.0.1',
            port: device.port,
          });
          const rowItem = state.sessions.at(-1);
          const parked = panel.agent(
            {
              id: 'm1',
              sessionId: 'c1',
              action: 'send',
              args: {
                session: rowItem.id,
                text: 'show running-config',
                enter: true,
              },
            },
            new AbortController().signal,
          );
          const after = panel.disconnect('c1', rowItem.id);
          const closed = after.sessions.find(
            (s: AnyVal) => s.id === rowItem.id,
          );
          let parkedError = '';
          try {
            await parked;
          } catch (error) {
            parkedError = String(error);
          }
          const read = await panel.agent(
            {
              id: 'm2',
              sessionId: 'c1',
              action: 'read',
              args: { session: rowItem.id },
            },
            new AbortController().signal,
          );
          return {
            state: closed?.state,
            held: closed?.held ?? null,
            parkedError,
            reachedDevice: device.typed.includes('show running-config'),
            readText: read.text,
          };
        },
        async () => {
          panel?.close();
          await device.close();
        },
      );
    }

    case 'terminal-host-profile-names': {
      const { TerminalPanelHost } = await load(
        repo,
        'apps/desktop/src/terminal.ts',
      );
      const { saveProfiles } = await load(repo, 'src/terminal/profiles.ts');
      const device = await createConsoleServer();
      let panel: AnyVal;
      return withTemp(
        'circle-row-th-names-',
        async (root) => {
          const valid = [
            'a synthetic console with a long display name',
            '本地 console',
            'x'.repeat(100),
          ];
          const home = join(root, 'runtime-home');
          await mkdir(home, { recursive: true });
          saveProfiles(
            join(home, 'terminal-sessions.json'),
            valid.map((name) => ({
              name,
              transport: 'telnet',
              host: '127.0.0.1',
              port: device.port,
              cols: 80,
              rows: 24,
            })),
          );
          panel = new TerminalPanelHost(
            () => {},
            home,
            join(root, 'terminal-host-keys.json'),
            () => '',
            () => 'manual',
          );
          const connected: string[] = [];
          for (const [index, name] of valid.entries()) {
            const state = await panel.connect('c1', name);
            const rowItem = state.sessions.at(-1);
            panel.attach('c1', rowItem.id);
            const mark = `profile-${index}`;
            panel.input('c1', rowItem.id, mark + '\r');
            await until(
              () => device.typed.includes(mark),
              `profile ${index} input`,
            );
            connected.push(rowItem.state);
          }
          const invalidErrors: string[] = [];
          for (const bad of [
            '',
            ' leading',
            'bad\nname',
            'x'.repeat(101),
            null,
          ]) {
            try {
              await panel.connect('c1', bad);
              invalidErrors.push('OK');
            } catch (error) {
              invalidErrors.push(String(error));
            }
          }
          return { connected, invalidErrors };
        },
        async () => {
          panel?.close();
          await device.close();
        },
      );
    }

    case 'terminal-host-ssh-host-key': {
      const { TerminalPanelHost } = await load(
        repo,
        'apps/desktop/src/terminal.ts',
      );
      const { saveProfiles } = await load(repo, 'src/terminal/profiles.ts');
      const password = 'quick-connect-pass-never-in-a-window';
      const device = await createSshDevice(password);
      let panel: AnyVal;
      return withTemp(
        'circle-row-th-ssh-',
        async (root) => {
          const home = join(root, 'runtime-home');
          await mkdir(home, { recursive: true });
          saveProfiles(join(home, 'terminal-sessions.json'), []);
          const events: AnyVal[] = [];
          panel = new TerminalPanelHost(
            (event: AnyVal) => events.push(event),
            home,
            join(root, 'terminal-host-keys.json'),
            () => '',
            () => 'manual',
          );
          const asked = await panel.connectTarget('c1', {
            transport: 'ssh',
            host: '127.0.0.1',
            port: device.port,
            user: 'operator',
            password,
          });
          if (spec.mode === 'stopped-keeps-question') {
            await device.stop();
            let onceError = '';
            try {
              await panel.hostKey('c1', 'once');
            } catch (error) {
              onceError = String(error);
            }
            const keptHost = panel.state('c1').pendingKey?.host ?? null;
            const rejected = await panel.hostKey('c1', 'reject');
            return {
              hasOnceError: onceError.length > 0,
              keptHostMatches: keptHost === `127.0.0.1:${device.port}`,
              afterReject: rejected.pendingKey ?? null,
            };
          }
          const authedBefore = [...device.authed];
          const done = await panel.hostKey('c1', 'once');
          let secondError = '';
          try {
            await panel.hostKey('c1', 'once');
          } catch (error) {
            secondError = String(error);
          }
          const leaked = JSON.stringify([asked, done, events]).includes(
            password,
          );
          return {
            authedBefore,
            openedMatches: done.opened === done.sessions[0]?.id,
            secondError,
            authedAfter: device.authed,
            leaked,
          };
        },
        async () => {
          panel?.close();
          await device.stop();
        },
      );
    }

    case 'terminal-host-connect-timing': {
      const { TerminalPanelHost } = await load(
        repo,
        'apps/desktop/src/terminal.ts',
      );
      const { saveProfiles } = await load(repo, 'src/terminal/profiles.ts');
      const device = await createConsoleServer(true);
      let panel: AnyVal;
      return withTemp(
        'circle-row-th-timing-',
        async (root) => {
          const home = join(root, 'runtime-home');
          await mkdir(home, { recursive: true });
          saveProfiles(join(home, 'terminal-sessions.json'), [
            {
              name: 'rack',
              transport: 'telnet',
              host: '127.0.0.1',
              port: device.port,
              cols: 80,
              rows: 24,
            },
          ]);
          panel = new TerminalPanelHost(
            () => {},
            home,
            join(root, 'terminal-host-keys.json'),
            () => '',
            () => 'manual',
          );
          const person = await panel.connect('c1', 'rack');
          const atFirst = Buffer.from(
            panel.snapshot('c1', 't1'),
            'base64',
          ).toString('utf8');
          const model = await panel.agent(
            {
              id: 'a1',
              sessionId: 'c2',
              action: 'connect',
              args: {
                host: '127.0.0.1',
                transport: 'telnet',
                port: device.port,
              },
            },
            new AbortController().signal,
          );
          return {
            opened: person.opened,
            state: person.sessions[0]?.state,
            panelHasChatter10: atFirst.includes('chatter 10'),
            modelHasChatter10: model.text.includes('chatter 10'),
          };
        },
        async () => {
          panel?.close();
          await device.close();
        },
      );
    }

    case 'upgrade-notice-interrupted': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { CheckpointStore } = await load(repo, 'src/checkpoint_store.ts');
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      return withTemp('circle-row-interrupted-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home, { recursive: true });
        await mkdir(workspace, { recursive: true });
        const store = new CheckpointStore(home);
        const stopped = store.create(workspace, 'model', 'stopped');
        store.append(stopped.id, [
          { id: 'u', role: 'user', content: 'hello' },
          {
            id: 'a',
            role: 'assistant',
            content: 'partial answer',
            interrupted: true,
          },
        ]);
        const crashed = store.create(workspace, 'model', 'crashed');
        store.append(crashed.id, [
          { id: 'u2', role: 'user', content: 'hi' },
          {
            id: 'm',
            role: 'user',
            content:
              'The previous turn was interrupted before a reply was saved. Continue from the last user message if they ask again.',
            display: 'Interrupted',
            internal: 'interrupted',
          },
        ]);
        const clean = store.create(workspace, 'model', 'clean');
        store.append(clean.id, [
          { id: 'u3', role: 'user', content: 'done' },
          { id: 'a3', role: 'assistant', content: 'all of it' },
        ]);
        store.close();
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model: new ScriptedModel([]),
          emit: () => {},
        });
        try {
          const messages = (id: string) =>
            controller.snapshot().sessions.find((s: AnyVal) => s.id === id)
              .messages as AnyVal[];
          const stoppedMsgs = messages(stopped.id);
          const crashedMsgs = messages(crashed.id);
          const cleanMsgs = messages(clean.id);
          return {
            stoppedMarked: stoppedMsgs.some(
              (m) => m.interrupted && m.text === 'partial answer',
            ),
            stoppedHasNotice: stoppedMsgs.some((m) => m.role === 'notice'),
            crashedHasMarker: crashedMsgs.some(
              (m) => m.interrupted && m.text === '✖ Interrupted',
            ),
            crashedLeaksInternal: crashedMsgs.some((m) =>
              String(m.text).includes('reply was not saved'),
            ),
            cleanInterrupted: cleanMsgs.some((m) => Boolean(m.interrupted)),
          };
        } finally {
          await controller.close();
        }
      });
    }

    case 'runtime-supervisor-reload-timeout': {
      const { build } = await import('esbuild');
      const g = globalThis as typeof globalThis & {
        __circleRowReloadFork?: () => FakeChild;
      };
      return withTemp('circle-row-sup-reload-', async (dir) => {
        let child: FakeChild | undefined;
        g.__circleRowReloadFork = () => {
          child = new FakeChild();
          queueMicrotask(() =>
            child!.emit('message', {
              type: 'update',
              update: {
                seq: 1,
                connected: true,
                tokenStream: { epoch: 'e0', seq: 0 },
                snapshot: { sessions: [], runtime: { connected: true } },
              },
            }),
          );
          return child;
        };
        const bundled = await build({
          entryPoints: [join(repo, 'apps/desktop/src/runtime-supervisor.ts')],
          bundle: true,
          platform: 'node',
          format: 'esm',
          write: false,
          plugins: [
            {
              name: 'isolated-utility-process',
              setup(plugin) {
                plugin.onResolve({ filter: /^electron$/ }, () => ({
                  path: 'electron',
                  namespace: 'test',
                }));
                plugin.onLoad({ filter: /.*/, namespace: 'test' }, () => ({
                  contents:
                    'export const utilityProcess={fork(){return globalThis.__circleRowReloadFork()}}',
                  loader: 'js',
                }));
              },
            },
          ],
        });
        const outputFile = bundled.outputFiles[0];
        if (!outputFile) throw new Error('missing esbuild output');
        const mod = (await import(
          `data:text/javascript;base64,${Buffer.from(outputFile.text).toString('base64')}#${randomUUID()}`
        )) as AnyMod;
        const supervisor = new mod.RuntimeSupervisor(dir, dir, undefined, {
          commandTimeoutMs: 40,
        });
        try {
          await supervisor.start();
          const reply = await supervisor.command({
            id: 'reload-slow',
            name: 'reload',
            payload: {},
          });
          return {
            ok: reply.ok,
            sawReload: Boolean(child?.sent.some((m) => m.name === 'reload')),
          };
        } finally {
          await supervisor.close().catch(() => {});
          delete g.__circleRowReloadFork;
        }
      });
    }

    case 'workflow-projection-since': {
      const { RuntimeController } = await load(
        repo,
        'apps/desktop/src/runtime-controller.ts',
      );
      const { ScriptedModel } = await load(repo, 'src/testing.ts');
      const { defaultSettings, saveSettings, trustFolder } = await load(
        repo,
        'src/settings.ts',
      );
      const assistant = (content: string, calls?: AnyVal[]) => ({
        id: randomUUID(),
        role: 'assistant',
        content,
        tool_calls: calls,
      });
      const script = `export const meta = { name: 'pair', description: 'Two agents', phases: [{ title: 'Work' }] }
phase('Work', { total: 3 })
const both = await parallel([() => agent('quick task', { label: 'quick one' }), () => agent('slow task', { label: 'slow one' })])
return both
`;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let turns = 0;
      const asked = (req: AnyVal, text: string) =>
        req.messages.some(
          (m: AnyVal) => m.role === 'user' && m.content === text,
        );
      const route = async (req: AnyVal) => {
        if (asked(req, 'quick task'))
          return { message: assistant('quick done'), usage: emptyUsage() };
        if (asked(req, 'slow task')) {
          await Promise.race([
            held,
            new Promise((_, reject) =>
              req.signal.addEventListener(
                'abort',
                () => reject(new Error('stopped')),
                { once: true },
              ),
            ),
          ]);
          return { message: assistant('slow done'), usage: emptyUsage() };
        }
        turns++;
        return {
          message:
            turns === 1
              ? assistant('', [
                  { id: 'wf', name: 'workflow', args: { script } },
                ])
              : assistant('it runs'),
          usage: emptyUsage(),
        };
      };
      return withTemp('circle-row-wf-proj-', async (root) => {
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        await mkdir(home);
        await mkdir(workspace);
        await mkdir(join(workspace, '.git'));
        saveSettings(trustFolder(defaultSettings(), workspace), home);
        await writeFile(
          join(home, 'approvals.json'),
          JSON.stringify({
            rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
          }),
        );
        const controller = new RuntimeController({
          home,
          workspace,
          userHome: home,
          model: new ScriptedModel(Array.from({ length: 8 }, () => route)),
          emit: () => {},
        });
        try {
          const sessionId = controller.snapshot().activeSessionId;
          await controller.dispatch({
            id: randomUUID(),
            name: 'prompt',
            payload: { text: 'go' },
            sessionId,
          });
          const runRecord = () => controller.snapshot().workflows?.[0];
          await until(
            () =>
              runRecord()?.agents.some((a: AnyVal) => a.state === 'done') &&
              runRecord()?.agents.some((a: AnyVal) => a.state === 'running'),
            'one done one running',
            15_000,
          );
          const snapshot = controller.snapshot();
          const record = snapshot.workflows[0];
          const job = snapshot.jobs.find(
            (j: AnyVal) => j.workflow === record.id,
          );
          return {
            jobHasNumericSince: typeof job?.since === 'number',
            agentsSinceMatchesRunning: record.agents.every(
              (a: AnyVal) =>
                (a.since !== undefined) === (a.state === 'running'),
            ),
          };
        } finally {
          release();
          await controller.close();
        }
      });
    }

    case 'command-terminal-secret-argv': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const { createTerminalCommandLauncher } = await load(
        repo,
        'apps/desktop/src/workspace/command-terminal.ts',
      );
      const { JobRegistry } = await load(repo, 'src/jobs.js');
      const { Sandbox } = await load(repo, 'src/sandbox.js');
      const supervisorPath = join(
        repo,
        'apps/desktop/src/workspace/command-supervisor.mjs',
      );
      const secret = 'managed-private-heredoc-value';
      return withTemp('circle-row-cmd-secret-', async (root) => {
        const workspace = join(root, 'workspace');
        const home = join(root, 'home');
        await mkdir(workspace);
        await mkdir(home);
        const terminals = new TerminalManager(
          {
            workspaceRoot: workspace,
            logRoot: join(root, 'terminal'),
            shellAllowlist: ['/bin/sh'],
            env: { HOME: home, HISTFILE: '/dev/null' },
            stopGraceMs: 150,
          },
          () => {},
        );
        let jobs!: AnyVal;
        const launcher = createTerminalCommandLauncher({
          terminals,
          runtimeExecutable: process.execPath,
          supervisorPath,
          stopExecution: (owner: string, id: string, reason: string) =>
            jobs.stopExecution(owner, id, reason),
        });
        jobs = new JobRegistry(
          new Sandbox(workspace, join(root, 'data')),
          () => {},
          16,
          undefined,
          { commandLauncher: launcher },
        );
        try {
          const cmd = `ps -ww -o args= -p $$ > arguments; [ -t 0 ] && echo terminal; cat > received <<'EOF'\n${secret}\nEOF\nexit 4`;
          const result = await jobs.execute(
            cmd,
            {
              sessionId: 'owner',
              origin: {
                executionSessionId: 'owner',
                secretNames: ['MANAGED_SECRET'],
              },
            },
            new AbortController().signal,
          );
          const received = await readFile(join(workspace, 'received'), 'utf8');
          const shown = await readFile(join(workspace, 'arguments'), 'utf8');
          return {
            exitCode: result.exit_code,
            output: result.output.trim(),
            receivedMatches: received === secret + '\n',
            argsHasSh: shown.includes('/bin/sh'),
            argsLeaksSecret: shown.includes(secret),
          };
        } finally {
          await jobs.close();
          await terminals.dispose();
        }
      });
    }

    case 'command-terminal-private-argv': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const { createTerminalCommandLauncher } = await load(
        repo,
        'apps/desktop/src/workspace/command-terminal.ts',
      );
      const { AgentRuntime } = await load(repo, 'src/runtime.js');
      const { ScriptedModel } = await load(repo, 'src/testing.js');
      const { defaultSettings } = await load(repo, 'src/settings.js');
      const { saveSecret } = await load(repo, 'src/secrets.js');
      const supervisorPath = join(
        repo,
        'apps/desktop/src/workspace/command-supervisor.mjs',
      );
      const secret = 'managed-private-expanded-value';
      return withTemp('circle-row-cmd-priv-', async (root) => {
        const workspace = join(root, 'workspace');
        const home = join(root, 'home');
        await mkdir(workspace);
        await mkdir(home);
        saveSecret(home, 'MANAGED_SECRET', secret);
        const scriptPath = join(workspace, 'program.cjs');
        await writeFile(
          scriptPath,
          "require('fs').writeFileSync('received-secret',process.argv[2]);console.log('complete');",
        );
        const command = `${quote(process.execPath)} ${quote(scriptPath)} "%MANAGED_SECRET%"`;
        const model = new ScriptedModel([
          {
            message: {
              id: 'invoke',
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'native-secret', name: 'execute', args: { command } },
              ],
            },
          },
          { message: { id: 'done', role: 'assistant', content: 'done' } },
        ]);
        const terminals = new TerminalManager(
          {
            workspaceRoot: workspace,
            logRoot: join(root, 'terminal'),
            shellAllowlist: ['/bin/sh'],
            env: { HOME: home, HISTFILE: '/dev/null' },
            stopGraceMs: 150,
          },
          () => {},
        );
        let runtime!: AnyVal;
        const states: AnyVal[] = [];
        const launcher = createTerminalCommandLauncher({
          terminals,
          runtimeExecutable: process.execPath,
          supervisorPath,
          stopExecution: (owner: string, id: string, reason: string) =>
            runtime.jobs.stopExecution(owner, id, reason),
        });
        runtime = new AgentRuntime({
          workspace,
          home,
          settings: defaultSettings(),
          model,
          headless: true,
          commandLauncher: launcher,
          onCommandExecution: (s: AnyVal) => states.push(s),
        });
        try {
          runtime.policy.setYolo(runtime.session.id, true);
          await runtime.harness.run('run approved private argv');
          const received = await readFile(
            join(workspace, 'received-secret'),
            'utf8',
          );
          const native = (await terminals.list(runtime.session.id))[0];
          const meta = await readFile(
            join(root, 'terminal', native.id, 'metadata.json'),
            'utf8',
          );
          const evts = await readFile(
            join(root, 'terminal', native.id, 'events.jsonl'),
            'utf8',
          );
          return {
            receivedMatches: received === secret,
            displayKeepsPlaceholder: states.some((s) =>
              String(s.displayCommand ?? '').includes('%MANAGED_SECRET%'),
            ),
            leaksInStates: JSON.stringify(states).includes(secret),
            leaksInModel: JSON.stringify(model.requests).includes(secret),
            leaksInMessages: JSON.stringify(
              runtime.store.messages(runtime.session.id),
            ).includes(secret),
            leaksInTerminal: JSON.stringify(native).includes(secret),
            leaksInMeta: meta.includes(secret),
            leaksInEvents: evts.includes(secret),
          };
        } finally {
          await runtime.close();
          await terminals.dispose();
        }
      });
    }

    case 'documents-read-large': {
      const { WorkspaceDocuments, DocumentPathError } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      return withTemp('circle-row-docs-large-', async (scratch) => {
        const root = join(scratch, 'workspace');
        await mkdir(root);
        const docs = new WorkspaceDocuments(root, { maxBytes: 8 });
        try {
          const whole = async (pieces: AsyncIterable<string>) => {
            let text = '';
            for await (const piece of pieces) text += piece;
            return text;
          };
          const long = 'é'.repeat(200_000) + '\nend\n';
          await writeFile(join(root, 'long.txt'), long);
          await writeFile(join(root, 'short.txt'), 'short');
          await writeFile(join(root, 'binary.txt'), Buffer.alloc(100, 0xff));
          await writeFile(join(root, 'zero.txt'), 'text\0'.repeat(10));
          await writeFile(join(scratch, 'outside.txt'), 'outside');
          await symlink(join(scratch, 'outside.txt'), join(root, 'link.txt'));
          await writeFile(join(root, '.env'), 'SECRET=synthetic');
          const readAll = await docs.readLarge('long.txt', whole);
          let readErr = '';
          try {
            await docs.read('long.txt');
          } catch (e) {
            readErr = String(e);
          }
          const readGrowing = await docs.readLarge(
            'long.txt',
            async (pieces: AsyncIterable<string>) => {
              await writeFile(join(root, 'long.txt'), 'more', { flag: 'a' });
              return whole(pieces);
            },
          );
          await link(join(root, 'long.txt'), join(root, 'second-name.txt'));
          const badChecks: Record<string, boolean> = {};
          for (const p of ['binary.txt', 'zero.txt']) {
            try {
              await docs.readLarge(p, whole);
              badChecks[p] = false;
            } catch (e) {
              badChecks[p] = /binary files/.test(String(e));
            }
          }
          for (const p of [
            'link.txt',
            'second-name.txt',
            '.env',
            '../outside.txt',
          ]) {
            try {
              await docs.readLarge(p, whole);
              badChecks[p] = false;
            } catch (e) {
              badChecks[p] = e instanceof DocumentPathError;
            }
          }
          return {
            readWholeMatches: readAll?.value === long,
            readGrowingMatches: readGrowing?.value === long,
            short: (await docs.readLarge('short.txt', whole)) ?? null,
            missing: (await docs.readLarge('missing.txt', whole)) ?? null,
            readErr,
            badChecks,
          };
        } finally {
          docs.close();
        }
      });
    }

    case 'documents-symlink-swap': {
      const { WorkspaceDocuments, DocumentPathError } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      return withTemp('circle-row-docs-swap-', async (scratch) => {
        const root = join(scratch, 'workspace');
        const external = join(scratch, 'external');
        const folder = join(root, 'folder');
        const aside = join(scratch, 'aside');
        await mkdir(external);
        await mkdir(folder, { recursive: true });
        const pic = (last: number) =>
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, last]);
        await writeFile(join(external, 'a.txt'), 'outside');
        await writeFile(join(folder, 'a.txt'), 'inside');
        await writeFile(join(external, 'a.png'), pic(1));
        await writeFile(join(folder, 'a.png'), pic(2));
        const docs = new WorkspaceDocuments(root);
        const origOpen = fsPromises.open;
        let back = true;
        fsPromises.open = (async (...args: Parameters<typeof origOpen>) => {
          await rename(folder, aside);
          await symlink(external, folder, 'dir');
          try {
            return await origOpen(...args);
          } finally {
            if (back) {
              await unlink(folder);
              await rename(aside, folder);
            }
          }
        }) as typeof origOpen;
        syncBuiltinESMExports();
        try {
          const capture = async (fn: () => Promise<unknown>) => {
            try {
              await fn();
              return { message: 'OK', isPathError: false };
            } catch (e) {
              return {
                message: String(e),
                isPathError: e instanceof DocumentPathError,
              };
            }
          };
          const textRestored = await capture(() => docs.read('folder/a.txt'));
          const imgRestored = await capture(() =>
            docs.readImage('folder/a.png'),
          );
          back = false;
          const textLeft = await capture(() => docs.read('folder/a.txt'));
          return { textRestored, imgRestored, textLeft };
        } finally {
          fsPromises.open = origOpen;
          syncBuiltinESMExports();
          docs.close();
        }
      });
    }

    case 'documents-torn-read': {
      const { WorkspaceDocuments, TornReadError } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      return withTemp('circle-row-docs-torn-', async (scratch) => {
        const root = join(scratch, 'workspace');
        await mkdir(root);
        await writeFile(join(root, 'main.ts'), 'whole new file\n');
        const docs = new WorkspaceDocuments(root);
        try {
          const origOnce = docs.readTargetOnce.bind(docs);
          let torn = 2;
          let reads = 0;
          docs.readTargetOnce = async (...args: unknown[]) => {
            reads++;
            if (torn-- > 0)
              throw new TornReadError(
                'file changed while reading: main.ts; read it again',
              );
            return origOnce(...args);
          };
          const doc = await docs.read('main.ts');
          const okReads = reads;
          torn = Infinity;
          reads = 0;
          let err = '';
          try {
            await docs.read('main.ts');
          } catch (e) {
            err = String(e);
          }
          return { content: doc.content, okReads, failReads: reads, err };
        } finally {
          docs.close();
        }
      });
    }

    case 'documents-save-after-external-write': {
      const { WorkspaceDocuments, DocumentConflictError } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      return withTemp('circle-row-docs-race-', async (scratch) => {
        const root = join(scratch, 'workspace');
        await mkdir(root);
        await writeFile(join(root, 'main.ts'), 'original\n');
        const docs = new WorkspaceDocuments(root);
        try {
          const first = await docs.read('main.ts');
          const origReadTarget = docs.readTarget.bind(docs);
          let interfere = true;
          docs.readTarget = async (...args: unknown[]) => {
            if (
              interfere &&
              (await readFile(join(root, 'main.ts'), 'utf8')) === 'ours\n'
            ) {
              interfere = false;
              await writeFile(join(root, 'main.ts'), 'external\n');
            }
            return origReadTarget(...args);
          };
          const saved = await docs.save('main.ts', 'ours\n', first.revision);
          const disk = await docs.read('main.ts');
          let conflict = false;
          try {
            await docs.save('main.ts', 'ours again\n', saved.revision);
          } catch (e) {
            conflict = e instanceof DocumentConflictError;
          }
          return {
            savedContent: saved.content,
            revisionsDiffer: saved.revision !== disk.revision,
            conflict,
            diskContent: await readFile(join(root, 'main.ts'), 'utf8'),
          };
        } finally {
          docs.close();
        }
      });
    }

    case 'documents-windows-held-save': {
      const { WorkspaceDocuments, DocumentConflictError } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      const makeDocs = async (scratch: string, platform: 'win32' | 'linux') => {
        const root = join(scratch, platform + '-' + randomUUID());
        await mkdir(root);
        await writeFile(join(root, 'main.ts'), 'original\n');
        return { root, docs: new WorkspaceDocuments(root, { platform }) };
      };
      const hold = (
        docs: AnyVal,
        refuse: (attempt: number) => Promise<string | undefined>,
      ) => {
        const origCommit = docs.commit.bind(docs);
        let attempts = 0;
        docs.commit = async (...args: unknown[]) => {
          const code = await refuse(++attempts);
          if (code)
            throw Object.assign(new Error(`${code}: the file is held`), {
              code,
            });
          return origCommit(...args);
        };
        return () => attempts;
      };
      return withTemp('circle-row-docs-win-', async (scratch) => {
        // 1. retry EBUSY, EPERM, EACCES on save & applyChanges
        const retry = await makeDocs(scratch, 'win32');
        let retryResult: unknown;
        try {
          const first = await retry.docs.read('main.ts');
          const refusals = ['EBUSY', 'EPERM', 'EACCES'];
          const attempts = hold(retry.docs, async () => refusals.shift());
          const saved = await retry.docs.save(
            'main.ts',
            'ours\n',
            first.revision,
          );
          refusals.push('EBUSY');
          const batch = await retry.docs.applyChanges([
            {
              path: 'main.ts',
              content: 'batch\n',
              expectedRevision: saved.revision,
            },
          ]);
          retryResult = {
            saveContent: saved.content,
            batchStatus: batch.status,
            attempts: attempts(),
            files: await readdir(retry.root),
          };
        } finally {
          retry.docs.close();
        }

        // 2. external write during refusal -> DocumentConflictError after 1 attempt
        const ext = await makeDocs(scratch, 'win32');
        let extResult: unknown;
        try {
          const first = await ext.docs.read('main.ts');
          const attempts = hold(ext.docs, async (attempt) => {
            if (attempt > 1) return undefined;
            await writeFile(join(ext.root, 'main.ts'), 'external\n');
            return 'EPERM';
          });
          let conflict = false;
          try {
            await ext.docs.save('main.ts', 'ours\n', first.revision);
          } catch (e) {
            conflict = e instanceof DocumentConflictError;
          }
          extResult = {
            conflict,
            attempts: attempts(),
            disk: await readFile(join(ext.root, 'main.ts'), 'utf8'),
            files: await readdir(ext.root),
          };
        } finally {
          ext.docs.close();
        }

        // 3. held forever: win32 retries, linux fails immediately
        const heldResults: Record<string, unknown> = {};
        for (const platform of ['win32', 'linux'] as const) {
          const h = await makeDocs(scratch, platform);
          try {
            const first = await h.docs.read('main.ts');
            const attempts = hold(h.docs, async () => 'EBUSY');
            let code = '';
            try {
              await h.docs.save('main.ts', 'ours\n', first.revision);
            } catch (e) {
              code = String((e as NodeJS.ErrnoException).code ?? '');
            }
            heldResults[platform] =
              platform === 'win32'
                ? {
                    code,
                    retried: attempts() > 1,
                    disk: await readFile(join(h.root, 'main.ts'), 'utf8'),
                  }
                : {
                    code,
                    attempts: attempts(),
                    disk: await readFile(join(h.root, 'main.ts'), 'utf8'),
                  };
          } finally {
            h.docs.close();
          }
        }

        // 4. UNKNOWN (-4094) rename retried only on win32
        const unknownResults: Record<string, unknown> = {};
        for (const platform of ['win32', 'linux'] as const) {
          const u = await makeDocs(scratch, platform);
          const realRename = fsPromises.rename.bind(fsPromises);
          let attempts = 0;
          fsPromises.rename = (async (
            from: Parameters<typeof realRename>[0],
            to: Parameters<typeof realRename>[1],
          ) => {
            if (basename(String(to)) === 'main.ts' && ++attempts <= 2) {
              throw Object.assign(
                new Error(
                  `UNKNOWN: unknown error, rename '${from}' -> '${to}'`,
                ),
                {
                  errno: -4094,
                  code: 'UNKNOWN',
                  syscall: 'rename',
                  path: String(from),
                  dest: String(to),
                },
              );
            }
            return realRename(from, to);
          }) as typeof fsPromises.rename;
          syncBuiltinESMExports();
          try {
            const first = await u.docs.read('main.ts');
            let code = 'OK';
            try {
              await u.docs.save('main.ts', 'ours\n', first.revision);
            } catch (e) {
              code = String((e as NodeJS.ErrnoException).code ?? '');
            }
            unknownResults[platform] = {
              code,
              attempts,
              disk: await readFile(join(u.root, 'main.ts'), 'utf8'),
              files: await readdir(u.root),
            };
          } finally {
            fsPromises.rename = realRename;
            syncBuiltinESMExports();
            u.docs.close();
          }
        }

        return { retryResult, extResult, heldResults, unknownResults };
      });
    }

    case 'documents-linked-worktree-filter': {
      const { WorkspaceDocuments } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      return withTemp('circle-row-docs-wt-', async (scratch) => {
        const root = join(scratch, 'workspace');
        await mkdir(root);
        const docs = new WorkspaceDocuments(root);
        try {
          await mkdir(join(root, '.worktrees', 'topic'), { recursive: true });
          await writeFile(
            join(root, '.worktrees', 'topic', '.git'),
            'gitdir: /somewhere/repo/.git/worktrees/topic\n',
          );
          await writeFile(
            join(root, '.worktrees', 'topic', 'copy.txt'),
            'copy',
          );
          await mkdir(join(root, 'vendor', 'module'), { recursive: true });
          await writeFile(
            join(root, 'vendor', 'module', '.git'),
            'gitdir: ../../.git/modules/module\n',
          );
          await writeFile(join(root, 'vendor', 'module', 'kept.txt'), 'kept');
          const { files } = await docs.refresh();
          const paths = files.map((f: AnyVal) => f.path as string);
          return {
            hasWorktree: paths.some((p: string) => p.startsWith('.worktrees/')),
            hasSubmoduleFile: paths.includes('vendor/module/kept.txt'),
          };
        } finally {
          docs.close();
        }
      });
    }

    case 'event-stream-cross-process-lease': {
      const { WorkspaceEventStream } = await load(
        repo,
        'apps/desktop/src/workspace/event-stream.ts',
      );
      const moduleUrl = pathToFileURL(
        join(repo, 'apps/desktop/src/workspace/event-stream.ts'),
      ).href;
      const loaderUrl = pathToFileURL(
        join(repo, 'node_modules/tsx/dist/loader.mjs'),
      ).href;
      const tempPrefix =
        process.platform === 'win32'
          ? 'circle stream 中文 #1 100% -'
          : 'circle stream 中文 #1 100% ?-';
      return withTemp(tempPrefix, async (dir) => {
        const journalPath = join(dir, 'events.jsonl');
        const evt = (text: string) => ({
          workspaceId: 'w',
          sessionId: 's',
          service: 'terminal',
          resourceId: 'pty1',
          data: { text },
        });
        const script = `
          const { WorkspaceEventStream } = await import(${JSON.stringify(moduleUrl)});
          const path = ${JSON.stringify(journalPath)};
          const stream = await WorkspaceEventStream.open(path);
          await stream.append(${JSON.stringify(evt('crash survivor'))});
          process.send({ phase: 'ready' });
          process.on('message', () => {});
        `;
        const child = spawn(
          process.execPath,
          ['--import', loaderUrl, '--input-type=module', '-e', script],
          { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
        );
        const exited = once(child, 'close');
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('lease child timed out')),
              10_000,
            );
            child.on('message', (msg: AnyVal) => {
              if (msg?.phase === 'ready') {
                clearTimeout(timer);
                resolve();
              }
            });
            child.once('close', () => {
              clearTimeout(timer);
              reject(new Error('lease child exited early'));
            });
          });
          let secondErr = '';
          try {
            const dup = await WorkspaceEventStream.open(journalPath);
            await dup.close();
          } catch (e) {
            secondErr = String(e);
          }
          child.kill('SIGKILL');
          await exited;
          const recovered = await WorkspaceEventStream.open(journalPath);
          try {
            const firstText = (await recovered.replay()).events[0].data.text;
            const secondSeq = (await recovered.append(evt('after crash'))).seq;
            return { secondErr, firstText, secondSeq };
          } finally {
            await recovered.close();
          }
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
            await exited;
          }
        }
      });
    }

    case 'documents-picture-and-binary': {
      const { WorkspaceDocuments, NOT_TEXT } = await load(
        repo,
        'apps/desktop/src/workspace/documents.ts',
      );
      const PNG = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8AAQv8BD/kD/YURmXYAAAAASUVORK5CYII=',
        'base64',
      );
      return withTemp('circle-row-docs-pic-', async (scratch) => {
        const root = join(scratch, 'workspace');
        await mkdir(join(root, 'designs'), { recursive: true });
        await writeFile(join(root, 'designs', 'a-light.png'), PNG);
        await writeFile(join(root, 'designs', 'fake.png'), 'not a picture\n');
        await writeFile(
          join(root, 'designs', 'blob.bin'),
          Buffer.from([0xff, 0xfe, 0x00, 0x81]),
        );
        const docs = new WorkspaceDocuments(root, { maxPictureBytes: 100 });
        try {
          const img = await docs.readImage('designs/a-light.png');
          const fakeErr = await docs.readImage('designs/fake.png').then(
            () => 'OK',
            (e: Error) => e.message,
          );
          const blobReadErr = await docs.read('designs/blob.bin').then(
            () => 'OK',
            (e: Error) => e.message,
          );
          const pngReadErr = await docs.read('designs/a-light.png').then(
            () => 'OK',
            (e: Error) => e.message,
          );
          const located = await docs.locate('designs/a-light.png');
          return {
            img: {
              path: img.path,
              mime: img.mime,
              dataMatches: img.data === PNG.toString('base64'),
              size: img.size,
            },
            fakeErr,
            blobIsNotText: blobReadErr === NOT_TEXT,
            pngIsNotText: pngReadErr === NOT_TEXT,
            located,
          };
        } finally {
          docs.close();
        }
      });
    }

    case 'git-changes-mtime-only': {
      const { GitWorkspaceService } = await load(
        repo,
        'apps/desktop/src/workspace/git.ts',
      );
      return withTemp('circle-row-git-mtime-', async (root) => {
        const git = async (...args: string[]) =>
          (
            await execAsync(
              'git',
              [
                '-C',
                root,
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@example.invalid',
                '-c',
                'commit.gpgsign=false',
                ...args,
              ],
              { encoding: 'utf8' },
            )
          ).stdout.trim();
        await git('init', '--initial-branch=main');
        await writeFile(join(root, 'a.txt'), 'one\ntwo\nthree\n');
        await writeFile(join(root, 'b.txt'), 'keep\n');
        await writeFile(join(root, 'gone.txt'), 'bye\nbye\n');
        await writeFile(join(root, 'image.bin'), Buffer.from([0, 1, 2, 0]));
        await git('add', '.');
        await git('commit', '-m', 'Base');
        const before = new Date('2020-01-01T00:00:00Z');
        await writeFile(join(root, 'a.txt'), 'one\ntwo\nthree\n');
        await writeFile(join(root, 'image.bin'), Buffer.from([0, 1, 2, 0]));
        await utimes(join(root, 'a.txt'), before, before);
        await utimes(join(root, 'image.bin'), before, before);
        await writeFile(join(root, 'b.txt'), 'keep\nmore\n');
        if (unix) await chmod(join(root, 'gone.txt'), 0o755);
        else await writeFile(join(root, 'gone.txt'), 'bye\nbye\nchanged\n');
        const indexBefore = await readFile(join(root, '.git', 'index'));
        const service = new GitWorkspaceService(root);
        const changes = await service.call('changes');
        const letters = Object.fromEntries(
          (changes.files as { path: string; status: string }[]).map((f) => [
            f.path,
            f.status,
          ]),
        );
        const diffsEmpty = [];
        for (const scope of ['head', 'working']) {
          for (const path of ['a.txt', 'image.bin']) {
            const diff = await service.call('diff', { scope, paths: [path] });
            diffsEmpty.push(diff.entries.length === 0 && diff.text === '');
          }
        }
        const indexAfter = await readFile(join(root, '.git', 'index'));
        return {
          letters,
          allEmptyDiffs: diffsEmpty.every(Boolean),
          indexUnchanged: indexBefore.equals(indexAfter),
        };
      });
    }

    case 'terminal-manager-replay-unicode-and-truncated': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const owner = 'human:test-workspace';
      return withTemp('circle-row-tm-replay-', async (root) => {
        const workspace = join(root, 'workspace');
        const logRoot = join(root, 'logs');
        const home = join(root, 'home');
        await mkdir(workspace);
        await mkdir(home);
        const options = {
          workspaceRoot: workspace,
          logRoot,
          shellAllowlist: ['/bin/sh'],
          env: {
            HOME: home,
            PS1: 'CIRCLE_TEST> ',
            HISTFILE: '/dev/null',
            ENV: '/dev/null',
          },
          stopGraceMs: 150,
        };
        const events: AnyVal[] = [];
        const manager = new TerminalManager(options, (e: AnyVal) =>
          events.push(e),
        );
        let next: AnyVal;
        try {
          const term = await manager.create({ owner, sessionId: 'session-a' });
          await manager.write(
            owner,
            term.id,
            "stty -echo; printf '__ECHO_OFF__\\n'\r",
          );
          await until(
            () => events.some((e) => e.data?.includes('__ECHO_OFF__\r\n')),
            'echo off',
            20_000,
          );
          const text = 'one\u2028two\u2029three\u0085four';
          await writeFile(join(workspace, 'text'), text);
          for (const part of ['BEFORE', 'AFTER']) {
            await manager.write(
              owner,
              term.id,
              `cat text; echo; echo ${part}\r`,
            );
          }
          await until(
            () => events.some((e) => e.data?.includes('AFTER')),
            'AFTER printed',
            10_000,
          );
          await manager.dispose();
          next = new TerminalManager(options, () => undefined);
          const page = await next.replay(owner, term.id);
          const contiguous = page.events.every(
            (ev: AnyVal, idx: number) => ev.sequence === idx + 1,
          );
          const printed = page.events
            .filter((ev: AnyVal) => ev.terminalId === term.id)
            .map((ev: AnyVal) => ev.data ?? '')
            .join('');
          const fullMatches =
            contiguous &&
            page.nextSequence === page.snapshot.lastSequence &&
            printed.split(text).length === 3;
          await next.dispose();
          next = undefined;

          const logPath = join(logRoot, term.id, 'events.jsonl');
          const { length } = await readFile(logPath);
          const truncatedChecks: boolean[] = [];
          for (const cut of [1, 20]) {
            await truncate(logPath, length - cut);
            next = new TerminalManager(options, () => undefined);
            const tPage = await next.replay(owner, term.id);
            truncatedChecks.push(
              tPage.nextSequence > 0 &&
                tPage.snapshot.lastSequence === tPage.nextSequence,
            );
            await next.dispose();
            next = undefined;
          }
          return { fullMatches, truncatedChecks };
        } finally {
          await next?.dispose().catch(() => {});
          await manager.dispose().catch(() => {});
        }
      });
    }

    case 'terminal-manager-tab-numbers': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const { terminalTabNumbers } = await load(
        repo,
        'apps/desktop/src/terminal-tabs.ts',
      );
      const owner = 'human:test-workspace';
      return withTemp('circle-row-tm-tabs-', async (root) => {
        const workspace = join(root, 'workspace');
        const logRoot = join(root, 'logs');
        const home = join(root, 'home');
        await mkdir(workspace);
        await mkdir(home);
        const manager = new TerminalManager(
          {
            workspaceRoot: workspace,
            logRoot,
            shellAllowlist: ['/bin/sh'],
            env: { HOME: home, HISTFILE: '/dev/null', ENV: '/dev/null' },
            stopGraceMs: 150,
          },
          () => {},
        );
        try {
          const waitExit = (id: string) =>
            until(
              async () =>
                (await manager.list(owner)).find((i: AnyVal) => i.id === id)
                  ?.status === 'exited',
              'shell exited',
            );
          const only = await manager.create({ owner, sessionId: 'session-a' });
          await manager.signal(owner, only.id, 'SIGKILL');
          await waitExit(only.id);
          const r1 = await manager.restart(owner, only.id);
          const second = await manager.create({
            owner,
            sessionId: 'session-a',
          });
          await manager.signal(owner, second.id, 'SIGKILL');
          await waitExit(second.id);
          const r2 = await manager.restart(owner, second.id);
          const listAfterRestart = await manager.list(owner);
          const nums = terminalTabNumbers(listAfterRestart);
          const restartCheck = {
            r1Num: r1.tabNumber,
            r2Num: r2.tabNumber,
            oldHidden: Boolean(
              listAfterRestart.find((i: AnyVal) => i.id === only.id)?.hidden,
            ),
            mapR1: nums.get(r1.id),
            mapR2: nums.get(r2.id),
            hasOld1: nums.has(only.id),
            hasOld2: nums.has(second.id),
          };
          await manager.hide(owner, r1.id);
          const afterHide1 = terminalTabNumbers(await manager.list(owner)).get(
            r2.id,
          );
          await manager.hide(owner, r2.id);
          const freed = await manager.create({ owner, sessionId: 'session-a' });
          return {
            restartCheck,
            afterHide1,
            freedNum: freed.tabNumber,
          };
        } finally {
          await manager.dispose();
        }
      });
    }

    case 'terminal-manager-resize-exited': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const { TerminalManager } = await load(
        repo,
        'apps/desktop/src/workspace/terminal.ts',
      );
      const owner = 'human:test-workspace';
      return withTemp('circle-row-tm-resize-', async (root) => {
        const workspace = join(root, 'workspace');
        const logRoot = join(root, 'logs');
        const home = join(root, 'home');
        await mkdir(workspace);
        await mkdir(home);
        const manager = new TerminalManager(
          {
            workspaceRoot: workspace,
            logRoot,
            shellAllowlist: ['/bin/sh'],
            env: { HOME: home, HISTFILE: '/dev/null', ENV: '/dev/null' },
            stopGraceMs: 150,
          },
          () => {},
        );
        try {
          const shell = await manager.create({ owner, sessionId: 'session-a' });
          await manager.signal(owner, shell.id, 'SIGKILL');
          await until(
            async () =>
              (await manager.list(owner)).find((i: AnyVal) => i.id === shell.id)
                ?.status === 'exited',
            'shell exited',
          );
          const resized = await manager.resize(owner, shell.id, 100, 40);
          let writeErr = '';
          try {
            await manager.write(owner, shell.id, 'exit\r');
          } catch (e) {
            writeErr = String(e);
          }
          return {
            status: resized.status,
            colsUnchanged: resized.cols === shell.cols,
            writeErr,
          };
        } finally {
          await manager.dispose();
        }
      });
    }

    default:
      throw new Error(`unknown desktop-runtime adapter case: ${scenario}`);
  }
}
