import { EFFORT_LEVELS } from './effort.js';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import type { GitHubConnectionBackend } from './github_connection.js';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  ChatModel,
  ModelRequest,
  ModelResponse,
  Tool,
  ToolContext,
} from './types.js';
import {
  isRecord,
  saveSettingsChange,
  type CircleSettings,
} from './settings.js';
import { Watch, waitWatch, abortable } from './watch.js';
import { JobRegistry, jobLine, type JobOwner } from './jobs.js';
import { ExtensionSecrets, SecretMask } from './extension_secrets.js';
import { checkedUrl } from './open_url.js';
import { ExtensionError } from './extension_error.js';
import {
  SecretPromptError,
  cancelRequest,
  createExtensionRequest,
  pollAnswer,
  type SecretRequest,
} from './secret_prompt.js';
import type { CircleVersionRequirement } from './circle_version_gate.js';
import {
  forgetAuthorization,
  pluginLoginAccount,
  revokeAuthorization,
  savePluginLoginTokens,
  type PluginLoginAccount,
} from './mcp_auth.js';
import {
  tlsAwareFetch,
  type UntrustedCertificateChallenge,
} from './tls_trust.js';

export class ToolError extends Error {}
export { ExtensionError };
export interface CommandContext {
  workspace: string;
  toast(message: string): void;
  append(message: string): void;
  sendUserMessage(message: string): void;
  /**
   * True in an interface that itself shows a server that waits for its sign-in, and how the wait ended, as the
   * terminal's conversation does: a command then need not say where to sign in.
   */
  showsSignIns?: boolean;
  confirmCertificate?(
    challenge: UntrustedCertificateChallenge,
    signal?: AbortSignal,
  ): Promise<'once' | 'always' | 'reject'>;
}
export interface ExtensionCommand {
  name: string;
  description: string;
  handler(args: string, context: CommandContext): void | Promise<void>;
}
export interface SubagentSpec {
  name: string;
  description: string;
  system_prompt: string;
  model?: string;
  /** Thinking depth for this agent's requests (`EFFORT_LEVELS`). Unset, it follows the conversation's. */
  effort?: string;
}
export interface ToolInvocation {
  tool: Tool;
  args: Record<string, unknown>;
  context: ToolContext;
}
export type ModelMiddleware = (
  request: ModelRequest,
  next: (request: ModelRequest) => Promise<ModelResponse>,
) => Promise<ModelResponse>;
export type ToolMiddleware = (
  request: ToolInvocation,
  next: (request: ToolInvocation) => Promise<string>,
) => Promise<string>;
export type AfterModelMiddleware = (
  response: ModelResponse,
  request: ModelRequest,
) => ModelResponse | void | Promise<ModelResponse | void>;
export type ExtensionMiddleware =
  | { slot: 'model_call'; handler: ModelMiddleware }
  | { slot: 'tool_boundary'; handler: ToolMiddleware }
  | { slot: 'after_model'; handler: AfterModelMiddleware };
type ExtensionEvent =
  'session_start' | 'turn_start' | 'turn_end' | 'tool_result';
/** The lamps of the interface: running (yellow), ok (green), error (red), wait (cyan), none. */
export type ExtensionLamp = 'running' | 'ok' | 'error' | 'wait' | 'none';
export interface ExtensionStatus {
  extension: string;
  text: string;
  lamp: ExtensionLamp;
}
/** bundled: shipped with Circle and off until enabled; user and project: on until disabled. */
export type ExtensionSource = 'bundled' | 'user' | 'project';
// The folder of extensions that ship with Circle: src/extensions in a checkout, dist/extensions
// in a release, beside the bundled runtime in the desktop application.
export function bundledExtensionsRoot(): string {
  return fileURLToPath(new URL('./extensions/', import.meta.url));
}
export interface Extension {
  name: string;
  source: ExtensionSource;
  path: string;
  /** From an optional extension.json beside the entry file. */
  version: string;
  description: string;
  /** Slash commands named in extension.json, even while the extension is off. */
  declaredCommands: string[];
  enabled: boolean;
  error: string;
  warnings: string[];
  tools: Tool[];
  commands: ExtensionCommand[];
  middleware: ExtensionMiddleware[];
  subagents: { spec: SubagentSpec; tools: string[] }[];
  renderers: Map<string, (update: Record<string, unknown>) => string[]>;
  handlers: Map<
    ExtensionEvent,
    ((event: Record<string, unknown>) => void | Promise<void>)[]
  >;
  /** Values from api.secrets and api.askSecret, masked in what the extension shows or returns. */
  mask: SecretMask;
  /** What it last set with api.setStatus. */
  status?: { text: string; lamp: ExtensionLamp };
  /** What it last published with api.setView, for an interface of its own to show. */
  view?: unknown;
}
// What the interface lends an extension: the Circle home, and a way to ask the user for a
// value without it passing through the conversation.
export interface ExtensionServices {
  home: string;
  /** The folder Circle works in. */
  workspace?: string;
  secret?: (request: SecretRequest, signal: AbortSignal) => Promise<void>;
  secretTimeoutMs?: number;
  /** The extension's own entry under `extensions` in settings.json. */
  settings?: Record<string, unknown>;
  /** Called when a status changes, so the interface can redraw. */
  onStatus?: () => void;
  /** Opens a checked http(s) link where this interface opens links. */
  openUrl?: (url: string) => Promise<void>;
  /** Fires when the host closes: what the extension sees as api.signal. */
  signal?: AbortSignal;
  /** Work of the extension that the host waits for when it closes. */
  track?: (work: Promise<unknown>) => void;
  /** Called when an extension adds or removes a tool after it loaded. */
  onTools?: () => void;
  githubConnection?: GitHubConnectionBackend;
  /** Saves an MCP server entry and connects that server alone again; without it saveMcpServer fails. */
  saveMcpServer?: ExtensionHostOptions['saveMcpServer'];
  /** Changes MCP server entries in one step and connects again what changed; without it changeMcpServers fails. */
  changeMcpServers?: ExtensionHostOptions['changeMcpServers'];
  /** Disconnects one MCP server without removing its entry; without it disconnectMcpServer fails. */
  disconnectMcpServer?: ExtensionHostOptions['disconnectMcpServer'];
  clientVersion?: string;
  reportVersionRequirement?: ExtensionHostOptions['reportVersionRequirement'];
  mcpServerUrl?: (name: string) => string | undefined;
}
/** Where an MCP server saved by an extension stands once Circle connected it again. */
export interface McpServerState {
  name: string;
  /** Connected, with tools; waiting for a sign-in in the browser; or why it could not connect. */
  state: 'connected' | 'signing-in' | 'failed';
  tools: number;
  error?: string;
  /** The page to sign in on, while it waits for one. */
  signIn?: string;
  /** The code to type on that page, for a sign-in by code. */
  code?: string;
}
const live = new WeakSet<ExtensionAPI>();
const settled = (): void => undefined;
export class ExtensionAPI {
  readonly ToolError = ToolError;
  readonly Watch = Watch;
  /** Values this extension keeps between runs, in a private file of its own. */
  readonly secrets: ExtensionSecrets;
  readonly githubConnection?: GitHubConnectionBackend;
  readonly clientVersion?: string;
  /**
   * Fires when Circle closes the extension: when it leaves, and before extensions are loaded
   * again. Pass it to requests and timers, and end loops on it.
   */
  readonly signal: AbortSignal;
  /** HTTP/HTTPS fetch honoring Circle's trusted TLS certificate store for this home. */
  readonly tlsFetch: typeof fetch;
  constructor(
    private ext: Extension,
    private reservedTools: Set<string>,
    private reservedCommands: Set<string>,
    private jobs?: JobRegistry,
    private owner?: (context: ToolContext) => JobOwner,
    private services?: ExtensionServices,
  ) {
    this.secrets = new ExtensionSecrets(
      services?.home ?? '',
      ext.name,
      (value) => ext.mask.remember(value),
    );
    this.signal = services?.signal ?? new AbortController().signal;
    this.githubConnection = services?.githubConnection;
    this.clientVersion = services?.clientVersion;
    this.tlsFetch = tlsAwareFetch({ home: services?.home });
  }
  /**
   * Work that goes on after a tool or command returned, such as following something until it
   * ends. Circle waits for it when it closes the extension, once api.signal has fired, so
   * nothing of the extension runs after Circle has left or loaded extensions again. An error
   * in it is shown under the extension in /extensions.
   */
  background(work: Promise<unknown>): void {
    if (!work || typeof work.then !== 'function')
      throw new ExtensionError('background needs a promise');
    const done = Promise.resolve(work).catch((error: unknown) => {
      const note = `background work failed: ${this.ext.mask.text(error instanceof Error ? error.message : String(error))}`;
      if (!this.ext.warnings.includes(note)) this.ext.warnings.push(note);
    });
    this.services?.track?.(done);
  }
  // A tool call or command in flight is work the host waits for when it closes.
  private tracked<T>(work: Promise<T>): Promise<T> {
    this.services?.track?.(work.then(settled, settled));
    return work;
  }
  get name(): string {
    return this.ext.name;
  }
  /** The folder Circle works in, where a tool would read or save the user's files. */
  get workspace(): string {
    return this.services?.workspace ?? '';
  }
  /** A folder of the extension's own for what it keeps that is not secret; made on first use.
   * Closing cleanup may still locate it, but cannot create it after the signal fires. */
  get dataDir(): string {
    if (!this.services?.home)
      throw new ExtensionError('this interface has no data folder');
    const path = join(this.services.home, 'extension_data', this.ext.name);
    if (!this.signal.aborted) mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }
  /**
   * One short line that stays at the right of the footer while it holds, with a lamp: what
   * the extension is connected to, or what it is doing. null (or '') removes it.
   */
  setStatus(text: string | null, lamp: ExtensionLamp = 'none'): void {
    if (!['running', 'ok', 'error', 'wait', 'none'].includes(lamp))
      throw new ExtensionError(`unknown lamp '${String(lamp)}'`);
    const line = this.ext.mask
      .text(String(text ?? ''))
      .replace(/[\x00-\x1f\x7f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const next = line ? { text: line, lamp } : undefined;
    if (
      next?.text === this.ext.status?.text &&
      next?.lamp === this.ext.status?.lamp
    )
      return;
    this.ext.status = next;
    this.services?.onStatus?.();
  }
  /**
   * Publish data for the extension's own part of an interface, such as a page of the desktop
   * application paired with it. JSON only, with secrets masked; null removes it.
   */
  setView(data: unknown): void {
    if (data === null || data === undefined) {
      if (this.ext.view === undefined) return;
      this.ext.view = undefined;
      this.services?.onStatus?.();
      return;
    }
    let json: string | undefined;
    try {
      json = JSON.stringify(data);
    } catch {
      json = undefined;
    }
    if (json === undefined)
      throw new ExtensionError('a view must be data that JSON can hold');
    const masked = this.ext.mask.value(JSON.parse(json));
    if (JSON.stringify(masked) === JSON.stringify(this.ext.view)) return;
    this.ext.view = masked;
    this.services?.onStatus?.();
  }
  /**
   * Saves an MCP server under `name` in your settings.json's `mcpServers`, in the documented format (`type`, `url` or
   * `command`, …), replacing the entry of that name, and connects that server alone again, as `/mcp reconnect <name>`
   * does; the other servers are left as they are. Any extension may offer one. Between turns, as from a command.
   */
  async saveMcpServer(
    name: string,
    entry:
      | Record<string, unknown>
      | ((settings: CircleSettings) => Record<string, unknown>),
  ): Promise<McpServerState> {
    const save = this.services?.saveMcpServer;
    if (!save)
      throw new ExtensionError('this interface cannot save MCP servers');
    const validEntry = (value: unknown): value is Record<string, unknown> =>
      isRecord(value) &&
      (typeof value.url === 'string' || typeof value.command === 'string');
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      name === '__proto__' ||
      (typeof entry !== 'function' && !validEntry(entry))
    )
      throw new ExtensionError(
        'an MCP server needs a name, and an entry with a url or a command',
      );
    const resolvedEntry =
      typeof entry === 'function'
        ? (settings: CircleSettings) => {
            const next = entry(settings);
            if (!validEntry(next))
              throw new ExtensionError(
                'an MCP server needs a name, and an entry with a url or a command',
              );
            return structuredClone(next);
          }
        : structuredClone(entry);
    return save(name, resolvedEntry);
  }
  /**
   * Changes your settings.json's `mcpServers` in one step, as `change` says: it gets the settings and may add, replace or
   * take out servers in `settings.mcpServers`. Each server it added or replaced is connected again and each it took out
   * is closed, as `saveMcpServer` does for one; the other servers are left as they are, and when it changes no server
   * nothing is saved or reconnected. `change` is first asked on a copy of the settings, so it may run twice and should look
   * at the settings it is given only. Resolves to where each server it added or replaced stands. Between turns, as from a
   * command.
   */
  async changeMcpServers(
    change: (settings: CircleSettings) => void,
  ): Promise<McpServerState[]> {
    const apply = this.services?.changeMcpServers;
    if (!apply)
      throw new ExtensionError('this interface cannot change MCP servers');
    if (typeof change !== 'function')
      throw new ExtensionError('changeMcpServers takes a function');
    return apply(change);
  }
  async reportVersionRequirement(req: CircleVersionRequirement): Promise<void> {
    await this.services?.reportVersionRequirement?.(req);
  }
  pluginLoginAccount(serverUrl: string): PluginLoginAccount | undefined {
    const home = this.services?.home;
    return home ? pluginLoginAccount(home, serverUrl) : undefined;
  }
  savePluginLoginGrant(
    serverUrl: string,
    grant: {
      token: string;
      username: string;
      userId?: string;
      tokenId?: string;
      expiresAt?: string;
      label?: string;
    },
  ): void {
    const home = this.services?.home;
    if (!home) throw new ExtensionError('this interface has no home folder');
    savePluginLoginTokens(home, serverUrl, grant);
  }
  clearPluginLoginGrant(serverUrl: string): void {
    const home = this.services?.home;
    if (!home) return;
    forgetAuthorization(home, new URL(serverUrl).href);
  }
  /** Signs out of a server: true when it confirmed the revocation, why it did not otherwise, false when no sign-in was saved. */
  async revokePluginLoginGrant(serverUrl: string): Promise<boolean | string> {
    const home = this.services?.home;
    if (!home) throw new ExtensionError('this interface has no home folder');
    return revokeAuthorization(home, new URL(serverUrl).href, this.tlsFetch);
  }
  /** Disconnects an MCP server, and those that sign in as it, until it is reconnected. Returns the names of those it disconnected. */
  async disconnectMcpServer(name: string): Promise<string[]> {
    const disconnect = this.services?.disconnectMcpServer;
    if (!disconnect)
      throw new ExtensionError('this interface cannot disconnect MCP servers');
    return disconnect(name);
  }
  mcpServerUrl(name: string): string | undefined {
    return this.services?.mcpServerUrl?.(name);
  }
  /** Open a web address in the browser: the system's, from the terminal or the application. */
  async openUrl(url: string): Promise<void> {
    const open = this.services?.openUrl;
    if (!open) throw new ExtensionError('this interface cannot open links');
    await open(checkedUrl(url));
  }
  /** Its entry under `extensions` in settings.json, read when it loaded. Changing it saves nothing. */
  get settings(): Record<string, unknown> {
    return structuredClone(this.services?.settings ?? {});
  }
  /**
   * Merge keys into this extension's entry in settings.json. `enabled` stays as
   * it is unless the patch sets it. The running copy is updated too.
   */
  saveSettings(patch: Record<string, unknown>): void {
    if (!this.services?.home)
      throw new ExtensionError('this interface has no settings file');
    if (!isRecord(patch)) throw new ExtensionError('settings are an object');
    const name = this.ext.name;
    const running = { ...(this.services.settings ?? {}) };
    saveSettingsChange(this.services.home, (settings) => {
      // The file wins where it already has a value. The running copy fills a
      // key the file does not have yet, so remembering a URL does not turn the
      // extension off.
      settings.extensions[name] = {
        ...running,
        ...(settings.extensions[name] ?? {}),
        ...patch,
      };
    });
    if (!this.services.settings) this.services.settings = {};
    Object.assign(this.services.settings, structuredClone(patch));
  }
  /** Hide a value in status and views, the way a secret from askSecret is hidden. */
  conceal(value: string): void {
    if (typeof value === 'string' && value) this.ext.mask.remember(value);
  }
  /**
   * Ask the user for a value on a masked card. It goes back to the extension only: not into
   * the conversation, the session or a file. null when the user cancels or does not answer.
   */
  async askSecret(
    question: string,
    options: { mask?: boolean; conceal?: boolean; signal?: AbortSignal } = {},
  ): Promise<string | null> {
    if (typeof question !== 'string' || !question.trim())
      throw new ExtensionError('askSecret needs a question');
    const present = this.services?.secret;
    if (!present || !this.services?.home)
      throw new ExtensionError('this interface cannot ask for a secret');
    const home = this.services.home;
    const request = createExtensionRequest(home, {
      question,
      extension: this.ext.name,
      mask: options.mask,
    });
    const controller = new AbortController();
    // The card also goes when the extension is closed.
    const signal = AbortSignal.any([
      controller.signal,
      this.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    const answering = pollAnswer(
      home,
      request.id,
      signal,
      this.services.secretTimeoutMs,
    );
    const presenting = present(request, signal).catch((error: unknown) => {
      controller.abort(error);
      throw error;
    });
    try {
      const [value] = await Promise.all([answering, presenting]);
      // A user name is asked on the same card and must stay visible afterwards.
      if (options.conceal !== false) this.ext.mask.remember(value);
      return value;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof SecretPromptError) return null;
      throw error;
    } finally {
      controller.abort();
      await Promise.allSettled([answering, presenting]);
      await cancelRequest(home, request.id);
    }
  }
  private masked(error: unknown): unknown {
    if (error instanceof Error && this.ext.mask.size)
      error.message = this.ext.mask.text(error.message);
    return error;
  }
  registerTool(
    name: string,
    description: string,
    parameters: Record<string, unknown>,
    execute: (
      args: Record<string, unknown>,
      context: ToolContext,
    ) => unknown | Promise<unknown>,
    options: { readOnly?: boolean; approval?: boolean } = {},
  ): void {
    if (!/^[A-Za-z0-9_-]+$/.test(name))
      throw new ExtensionError(`invalid tool name '${name}'`);
    if (
      this.reservedTools.has(name) ||
      this.ext.tools.some((tool) => tool.name === name)
    )
      throw new ExtensionError(`tool '${name}' already exists`);
    if (!isRecord(parameters) || parameters.type !== 'object')
      throw new ExtensionError(
        `tool '${name}': parameters must be a JSON Schema object`,
      );
    if (typeof execute !== 'function')
      throw new ExtensionError(`tool '${name}': execute must be callable`);
    this.reservedTools.add(name);
    this.ext.tools.push({
      name,
      description: description || name,
      parameters,
      effect: options.readOnly ? 'read' : 'unknown',
      approval: options.approval ?? !options.readOnly,
      run: (args, context) =>
        this.tracked(this.runTool(execute, args, context)),
    });
    if (live.has(this)) this.services?.onTools?.();
  }
  /** Removes a tool this extension registered. A running session sees it gone from its next turn. */
  unregisterTool(name: string): boolean {
    const index = this.ext.tools.findIndex((tool) => tool.name === name);
    if (index < 0) return false;
    this.ext.tools.splice(index, 1);
    this.reservedTools.delete(name);
    if (live.has(this)) this.services?.onTools?.();
    return true;
  }
  private async runTool(
    execute: (
      args: Record<string, unknown>,
      context: ToolContext,
    ) => unknown | Promise<unknown>,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<string> {
    let result: unknown;
    try {
      result = await execute(args, context);
    } catch (error) {
      throw this.masked(error);
    }
    if (result instanceof Watch) result = this.maskWatch(result);
    else result = this.ext.mask.value(result);
    if (result instanceof Watch) {
      if (!this.jobs) {
        const complete = await waitWatch(result, context.signal);
        return typeof complete === 'string'
          ? complete
          : JSON.stringify(complete);
      }
      context.signal.throwIfAborted();
      const job = this.jobs.startWatch(
        result,
        this.owner?.(context) ?? {
          sessionId: context.sessionId,
          startedBy: 'model',
        },
        this.ext.name,
      );
      const initial = result.options.result;
      return (
        (initial === undefined
          ? ''
          : typeof initial === 'string'
            ? initial + '\n'
            : JSON.stringify(initial) + '\n') +
        `Watching in background: ${jobLine(job)}. A notice arrives when it ends; do not poll or sleep.`
      );
    }
    return typeof result === 'string' ? result : JSON.stringify(result ?? null);
  }
  registerCommand(
    name: string,
    description: string,
    handler: ExtensionCommand['handler'],
  ): void {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name))
      throw new ExtensionError(`invalid command name '${name}'`);
    if (
      this.reservedCommands.has(name) ||
      this.ext.commands.some((command) => command.name === name)
    )
      throw new ExtensionError(`command /${name} already exists`);
    if (typeof handler !== 'function')
      throw new ExtensionError('command handler must be callable');
    this.reservedCommands.add(name);
    const mask = this.ext.mask;
    this.ext.commands.push({
      name,
      description,
      handler: (args, context) =>
        this.tracked(
          (async () => {
            try {
              await handler(args, {
                workspace: context.workspace,
                toast: (message) => context.toast(mask.text(String(message))),
                append: (message) => context.append(mask.text(String(message))),
                sendUserMessage: (message) =>
                  context.sendUserMessage(mask.text(String(message))),
                ...(context.showsSignIns ? { showsSignIns: true } : {}),
                ...(context.confirmCertificate
                  ? { confirmCertificate: context.confirmCertificate }
                  : {}),
              });
            } catch (error) {
              throw this.masked(error);
            }
          })(),
        ),
    });
  }
  // A watch whose results pass through the mask, read when each one arrives.
  private maskWatch(watch: Watch): Watch {
    const mask = this.ext.mask;
    return new Watch(
      mask.text(watch.title),
      async (signal) => mask.value(await watch.poll(signal)),
      { ...watch.options, result: mask.value(watch.options.result) },
    );
  }
  registerMiddleware(
    handler: ModelMiddleware | ToolMiddleware | AfterModelMiddleware,
    slot: ExtensionMiddleware['slot'] = 'tool_boundary',
  ): void {
    if (!['model_call', 'tool_boundary', 'after_model'].includes(slot))
      throw new ExtensionError(`unknown middleware slot '${slot}'`);
    if (typeof handler !== 'function')
      throw new ExtensionError('middleware must be callable');
    this.ext.middleware.push({ slot, handler } as ExtensionMiddleware);
  }
  registerSubagent(spec: SubagentSpec, tools: string[] = []): void {
    if (
      !isRecord(spec) ||
      !['name', 'description', 'system_prompt'].every(
        (key) => typeof spec[key] === 'string' && String(spec[key]).trim(),
      )
    )
      throw new ExtensionError(
        'subagent spec needs name, description and system_prompt',
      );
    if (!/^[A-Za-z0-9_-]+$/.test(spec.name))
      throw new ExtensionError('invalid subagent name');
    if (
      spec.effort !== undefined &&
      !(EFFORT_LEVELS as readonly unknown[]).includes(spec.effort)
    )
      throw new ExtensionError(
        `subagent effort must be one of ${EFFORT_LEVELS.join(', ')}`,
      );
    if (
      !Array.isArray(tools) ||
      !tools.every((tool) => typeof tool === 'string')
    )
      throw new ExtensionError('subagent tools must be names');
    this.ext.subagents.push({ spec: { ...spec }, tools: [...tools] });
  }
  registerRenderer(
    kind: string,
    renderer: (update: Record<string, unknown>) => string[],
  ): void {
    if (!/^tool_result:.+/.test(kind) || typeof renderer !== 'function')
      throw new ExtensionError('renderer kind must be tool_result:<tool name>');
    this.ext.renderers.set(kind, renderer);
  }
  on(
    event: ExtensionEvent,
    handler: (event: Record<string, unknown>) => void | Promise<void>,
  ): void {
    if (
      !['session_start', 'turn_start', 'turn_end', 'tool_result'].includes(
        event,
      ) ||
      typeof handler !== 'function'
    )
      throw new ExtensionError(`unknown event '${event}'`);
    this.ext.handlers.set(event, [
      ...(this.ext.handlers.get(event) ?? []),
      handler,
    ]);
  }
}
export interface ExtensionHostOptions {
  home: string;
  workspace: string;
  trusted: boolean;
  /** Where bundled extensions are; false for none. Defaults to bundledExtensionsRoot(). */
  bundledRoot?: string | false;
  /** Called when an extension's status changes. */
  onStatus?: () => void;
  /** Where api.openUrl opens a link; without it openUrl fails. */
  openUrl?: (url: string) => Promise<void>;
  /** Called when a loaded extension adds or removes a tool. */
  onTools?: () => void;
  /** Shows a masked card for api.askSecret; without it askSecret fails. */
  secret?: ExtensionServices['secret'];
  secretTimeoutMs?: number;
  githubConnection?: GitHubConnectionBackend;
  settings?: Record<string, Record<string, unknown>>;
  reservedTools?: Set<string>;
  reservedCommands?: Set<string>;
  jobs?: JobRegistry;
  jobOwner?: (context: ToolContext) => JobOwner;
  /** Writes an MCP server entry into settings.json, by its name, and connects that one server again (#548). */
  saveMcpServer?: (
    name: string,
    entry:
      | Record<string, unknown>
      | ((settings: CircleSettings) => Record<string, unknown>),
  ) => Promise<McpServerState>;
  /** Changes the MCP server entries in settings.json in one step and connects again what changed. */
  changeMcpServers?: (
    change: (settings: CircleSettings) => void,
  ) => Promise<McpServerState[]>;
  disconnectMcpServer?: (name: string) => Promise<string[]>;
  clientVersion?: string;
  reportVersionRequirement?: (
    req: CircleVersionRequirement,
  ) => void | Promise<void>;
  mcpServerUrl?: (name: string) => string | undefined;
}
/**
 * The entry Circle shipped for a bundled extension, not a link to something else. The
 * terminal ships extension.ts; the desktop build compiles it to extension.js.
 */
function bundledEntry(path: string, root: string, name: string): boolean {
  if (lstatSync(path).isSymbolicLink()) return false;
  const actual = realpathSync.native(path);
  return ['extension.ts', 'extension.mjs', 'extension.js'].some(
    (entry) => actual === join(realpathSync.native(root), name, entry),
  );
}
function isEnotdir(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code: unknown }).code === 'ENOTDIR'
  );
}

// Raised for every set of renderers that a host comes to have, so no two share a number.
let rendererSets = 0;

export class ExtensionHost {
  extensions: Extension[] = [];
  // Fired by close(); every extension's api.signal.
  private readonly controller = new AbortController();
  // Work of the extensions that close() waits for: tool calls and commands in flight, event
  // handlers, and what they gave api.background.
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private toolReservations = new Set<string>();
  private commandReservations = new Set<string>();
  private readonly scopes = new Map<
    Extension,
    {
      controller: AbortController;
      pending: Set<Promise<unknown>>;
      trustedBundled: boolean;
    }
  >();
  constructor(readonly options: ExtensionHostOptions) {
    // Listed before load, still with nothing registered, once the folder is
    // trusted. The desktop publishes a snapshot before integrations finish;
    // the bundled extensions are on that first frame instead of a list that
    // fills in later. An untrusted workspace is not scanned. A root that is
    // not a directory fails the same way from load(), which is what
    // initialize() reports.
    if (!options.trusted) return;
    try {
      this.extensions = this.discover().map((found) => this.unloaded(found));
    } catch (error) {
      if (!isEnotdir(error)) throw error;
    }
  }
  private unloaded(
    discovered: ReturnType<ExtensionHost['discover']>[number],
  ): Extension {
    const setting = this.options.settings?.[discovered.name]?.enabled;
    return {
      ...discovered,
      enabled:
        discovered.source === 'bundled' ? setting === true : setting !== false,
      error: '',
      warnings: [],
      tools: [],
      commands: [],
      middleware: [],
      subagents: [],
      renderers: new Map(),
      handlers: new Map(),
      mask: new SecretMask(),
    };
  }
  discover(): Pick<
    Extension,
    'name' | 'source' | 'path' | 'version' | 'description' | 'declaredCommands'
  >[] {
    const found = new Map<
      string,
      Pick<
        Extension,
        | 'name'
        | 'source'
        | 'path'
        | 'version'
        | 'description'
        | 'declaredCommands'
      >
    >();
    // Later roots replace earlier ones of the same name: yours over Circle's, the project's
    // over yours.
    const roots: [ExtensionSource, string][] = [];
    const bundled = this.options.bundledRoot ?? bundledExtensionsRoot();
    if (bundled) roots.push(['bundled', bundled]);
    roots.push(['user', join(this.options.home, 'extensions')]);
    if (this.options.trusted)
      roots.push([
        'project',
        join(this.options.workspace, '.circle', 'extensions'),
      ]);
    for (const [source, root] of roots) {
      if (!existsSync(root)) continue;
      for (const directory of readdirSync(root, { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        if (
          !directory.isDirectory() ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(directory.name)
        )
          continue;
        // 1.9.1 removed the bundled developer extension. A leftover folder of it
        // among Circle's own is not an extension; one of yours of that name is yours.
        if (source === 'bundled' && directory.name === 'developer') continue;
        const entry = ['extension.ts', 'extension.mjs', 'extension.js']
          .map((file) => join(root, directory.name, file))
          .find((path) => existsSync(path));
        if (entry)
          found.set(directory.name, {
            name: directory.name,
            source,
            path: entry,
            ...manifest(join(root, directory.name, 'extension.json')),
          });
      }
    }
    return [...found.values()];
  }
  async load(): Promise<this> {
    this.controller.signal.throwIfAborted();
    const loaded: Extension[] = [];
    const tools = (this.toolReservations = new Set(this.options.reservedTools));
    const commands = (this.commandReservations = new Set(
      this.options.reservedCommands,
    ));
    for (const discovered of this.discover()) {
      this.controller.signal.throwIfAborted();
      const ext: Extension = this.unloaded(discovered);
      loaded.push(ext);
      if (!ext.enabled) continue;
      await this.activate(ext, tools, commands);
      this.controller.signal.throwIfAborted();
    }
    this.extensions = loaded;
    return this;
  }
  private async activate(
    ext: Extension,
    tools: Set<string>,
    commands: Set<string>,
    notify = false,
  ): Promise<void> {
    const scope = {
      controller: new AbortController(),
      pending: new Set<Promise<unknown>>(),
      trustedBundled: false,
    };
    this.scopes.set(ext, scope);
    try {
      const bundledRoot = this.options.bundledRoot ?? bundledExtensionsRoot();
      scope.trustedBundled =
        ext.source === 'bundled' &&
        !!bundledRoot &&
        bundledEntry(ext.path, bundledRoot, ext.name);
      const module: unknown = await import(
        pathToFileURL(ext.path).href + '?reload=' + randomUUID()
      );
      this.controller.signal.throwIfAborted();
      scope.controller.signal.throwIfAborted();
      if (!isRecord(module) || typeof module.register !== 'function')
        throw new ExtensionError('extension defines no register(api)');
      const api = new ExtensionAPI(
        ext,
        tools,
        commands,
        this.options.jobs,
        this.options.jobOwner,
        {
          home: this.options.home,
          workspace: this.options.workspace,
          githubConnection:
            ext.source === 'bundled' &&
            ext.name === 'github' &&
            this.options.bundledRoot !== false &&
            !!bundledRoot &&
            bundledEntry(ext.path, bundledRoot, 'github')
              ? this.options.githubConnection
              : undefined,
          secret: this.options.secret,
          secretTimeoutMs: this.options.secretTimeoutMs,
          settings: this.options.settings?.[ext.name],
          onStatus: this.options.onStatus,
          openUrl: this.options.openUrl,
          onTools: this.options.onTools,
          saveMcpServer: this.options.saveMcpServer,
          changeMcpServers: this.options.changeMcpServers,
          disconnectMcpServer: this.options.disconnectMcpServer,
          clientVersion: this.options.clientVersion,
          reportVersionRequirement: this.options.reportVersionRequirement,
          mcpServerUrl: this.options.mcpServerUrl,
          signal: AbortSignal.any([
            this.controller.signal,
            scope.controller.signal,
          ]),
          track: (work) => this.track(work, ext),
        },
      );
      scope.controller.signal.throwIfAborted();
      this.controller.signal.throwIfAborted();
      await abortable(
        Promise.resolve(module.register(api)),
        AbortSignal.any([this.controller.signal, scope.controller.signal]),
      );
      scope.controller.signal.throwIfAborted();
      this.controller.signal.throwIfAborted();
      for (const tool of ext.tools) tools.add(tool.name);
      live.add(api);
      for (const command of ext.commands) commands.add(command.name);
    } catch (error) {
      scope.controller.abort(error);
      ext.error = !ext.enabled
        ? ''
        : error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error);
      for (const tool of ext.tools) tools.delete(tool.name);
      for (const command of ext.commands) commands.delete(command.name);
      ext.tools = [];
      ext.commands = [];
      ext.middleware = [];
      ext.subagents = [];
      ext.renderers.clear();
      ext.handlers.clear();
    }
    if (notify) {
      this.options.onTools?.();
      this.options.onStatus?.();
    }
  }
  private activating = new Map<string, Promise<void>>();
  /** Load only the selected bundled extension, preserving every unrelated live scope. */
  async enableBundled(name: string): Promise<void> {
    this.controller.signal.throwIfAborted();
    const previous = this.extensions.find((ext) => ext.name === name);
    const pending = this.activating.get(name);
    if (pending && previous?.enabled) return pending;
    if (previous?.enabled && !previous.error) return;
    const discovered = this.discover().find(
      (ext) => ext.name === name && ext.source === 'bundled',
    );
    const root = this.options.bundledRoot ?? bundledExtensionsRoot();
    if (!discovered || !root || !bundledEntry(discovered.path, root, name))
      throw new ExtensionError('bundled extension is unavailable');
    const ext: Extension = {
      ...discovered,
      enabled: true,
      error: '',
      warnings: [],
      tools: [],
      commands: [],
      middleware: [],
      subagents: [],
      renderers: new Map(),
      handlers: new Map(),
      mask: new SecretMask(),
    };
    const index = this.extensions.findIndex((item) => item.name === name);
    if (index < 0) this.extensions.push(ext);
    else this.extensions[index] = ext;
    const tools = this.toolReservations;
    const commands = this.commandReservations;
    const work = this.activate(ext, tools, commands, true);
    this.track(work, ext);
    this.activating.set(name, work);
    try {
      await work;
    } finally {
      if (this.activating.get(name) === work) this.activating.delete(name);
    }
  }
  /** Stop only the actual bundled provider; unrelated extensions and MCP stay alive. */
  async disableBundled(name: string): Promise<void> {
    const root = this.options.bundledRoot ?? bundledExtensionsRoot();
    const ext = this.extensions.find((item) => {
      if (item.name !== name) return false;
      const scope = this.scopes.get(item);
      if (scope) return scope.trustedBundled;
      return (
        item.source === 'bundled' &&
        !!root &&
        bundledEntry(item.path, root, name)
      );
    });
    if (!ext) return;
    const scope = this.scopes.get(ext);
    if (!ext.enabled) {
      // Asked again meanwhile: over when the first is
      while (scope?.pending.size) await Promise.allSettled([...scope.pending]);
      return;
    }
    ext.enabled = false;
    if (!scope) {
      this.options.onStatus?.();
      return;
    }
    scope.controller.abort(new ExtensionError('the extension was disabled'));
    for (const tool of ext.tools) this.toolReservations.delete(tool.name);
    for (const command of ext.commands)
      this.commandReservations.delete(command.name);
    ext.tools = [];
    ext.commands = [];
    ext.handlers.clear();
    ext.middleware = [];
    ext.subagents = [];
    ext.renderers.clear();
    ext.view = undefined;
    ext.status = undefined;
    this.options.onTools?.();
    this.options.onStatus?.();
    while (scope.pending.size) await Promise.allSettled([...scope.pending]);
    this.scopes.delete(ext);
  }
  private loaded(): Extension[] {
    return this.extensions.filter((ext) => ext.enabled && !ext.error);
  }
  tools(): Tool[] {
    return this.loaded().flatMap((ext) => ext.tools);
  }
  /** The status lines set by loaded extensions, in load order. */
  statuses(): ExtensionStatus[] {
    return this.loaded().flatMap((ext) =>
      ext.status ? [{ extension: ext.name, ...ext.status }] : [],
    );
  }
  /** Identity is assigned by this host, not by an extension's name or published view. */
  isTrustedBundledCommand(command: ExtensionCommand, name: string): boolean {
    return this.loaded().some(
      (ext) =>
        ext.name === name &&
        ext.source === 'bundled' &&
        this.scopes.get(ext)?.trustedBundled === true &&
        ext.commands.includes(command),
    );
  }
  commands(): Map<string, ExtensionCommand> {
    return new Map(
      this.loaded()
        .flatMap((ext) => ext.commands)
        .map((command) => [command.name, command]),
    );
  }
  /**
   * A bundled extension that names this slash command in extension.json and is
   * turned off. The command itself is not registered until `/extensions enable`.
   */
  offCommand(name: string): string | undefined {
    return this.extensions.find(
      (ext) =>
        ext.source === 'bundled' &&
        !ext.enabled &&
        ext.declaredCommands.includes(name),
    )?.name;
  }
  subagents(available: Tool[]): { spec: SubagentSpec; tools: Tool[] }[] {
    const byName = new Map(available.map((tool) => [tool.name, tool]));
    const agents = new Map<string, { spec: SubagentSpec; tools: Tool[] }>();
    for (const ext of this.loaded())
      for (const agent of ext.subagents) {
        const missing = agent.tools.filter((name) => !byName.has(name));
        if (missing.length) {
          const warning = `subagent ${agent.spec.name} names tools that do not exist ${missing.join(', ')}; skipped`;
          if (!ext.warnings.includes(warning)) ext.warnings.push(warning);
          continue;
        }
        agents.set(agent.spec.name, {
          spec: agent.spec,
          tools: agent.tools.map((name) => byName.get(name)!),
        });
      }
    return [...agents.values()];
  }
  model(base: ChatModel): ChatModel {
    const middleware = this.loaded().flatMap((ext) => ext.middleware);
    return {
      model: base.model,
      // A session title is a second complete() beside the turn. Dropping this made every
      // terminal session keep the fallback: the wrapper was what the harness called.
      sideRequests: base.sideRequests,
      get ready() {
        return base.ready?.bind(base);
      },
      get contextWindow() {
        return base.contextWindow;
      },
      get outputBudget() {
        return base.outputBudget;
      },
      get thinkingBudget() {
        return base.thinkingBudget;
      },
      get modelFacts() {
        return base.modelFacts;
      },
      get imageInput() {
        return base.imageInput;
      },
      // The request budget as the model itself measures it. Without these, compaction and the
      // context notice judged a request by the bare window and a generic estimate, while the
      // model refused it by its input limit and its own estimate.
      get inputLimit() {
        return base.inputLimit;
      },
      get outputLimit() {
        return base.outputLimit;
      },
      get budgetIdentity() {
        return base.budgetIdentity;
      },
      get inputEstimateFactor() {
        return base.inputEstimateFactor;
      },
      get estimateFactorFor() {
        return base.estimateFactorFor?.bind(base);
      },
      get noteInputReceipt() {
        return base.noteInputReceipt?.bind(base);
      },
      // A model that reports each attempt itself: without this a compaction recorded one of
      // its own beside the model's, a failed attempt that never was and an unknown call.
      get reportsAttempts() {
        return base.reportsAttempts;
      },
      get estimateInput() {
        return base.estimateInput?.bind(base);
      },
      // What the endpoint's refusal taught reaches the model itself, which every
      // measure above reads from
      get noteContextRefusal() {
        return base.noteContextRefusal?.bind(base);
      },
      complete: async (request) => {
        let next = (request: ModelRequest) => base.complete(request);
        for (const item of middleware
          .filter((item) => item.slot === 'model_call')
          .reverse()) {
          const downstream = next;
          next = (request) => item.handler(request, downstream);
        }
        let response = await next(request);
        for (const item of middleware)
          if (item.slot === 'after_model')
            response = (await item.handler(response, request)) ?? response;
        return response;
      },
    };
  }
  async toolBoundary(
    request: ToolInvocation,
    run: (request: ToolInvocation) => Promise<string>,
  ): Promise<string> {
    let next = run;
    for (const item of this.loaded()
      .flatMap((ext) => ext.middleware)
      .filter((item) => item.slot === 'tool_boundary')
      .reverse()) {
      const downstream = next;
      next = (request) => item.handler(request, downstream);
    }
    return next(request);
  }
  renderer(
    name: string,
  ): ((update: Record<string, unknown>) => string[]) | undefined {
    return this.loaded()
      .map((ext) => ext.renderers.get('tool_result:' + name))
      .find((renderer) => renderer !== undefined);
  }
  private renderers: { all: unknown[]; rev: number } = { all: [], rev: 0 };
  /**
   * What `renderer()` gives stays the same while this number does; 0 until there is a renderer.
   * Read from the extensions themselves: one can load, fail or be turned off at any time.
   */
  rendererRev(): number {
    const all = this.loaded().flatMap((ext) => [...ext.renderers].flat());
    const before = this.renderers.all;
    if (
      all.length !== before.length ||
      all.some((part, index) => part !== before[index])
    )
      this.renderers = { all, rev: ++rendererSets };
    return this.renderers.rev;
  }
  emit(event: ExtensionEvent, payload: Record<string, unknown>): void {
    if (this.closing) return;
    for (const ext of this.loaded())
      for (const handler of ext.handlers.get(event) ?? []) {
        try {
          this.track(
            Promise.resolve(handler({ ...payload })).catch((error) =>
              this.warn(ext, event, error),
            ),
            ext,
          );
        } catch (error) {
          this.warn(ext, event, error);
        }
      }
  }
  private track(work: Promise<unknown>, ext?: Extension): void {
    const scoped = ext && this.scopes.get(ext)?.pending;
    const tracked: Promise<void> = work.then(
      () => {
        this.pending.delete(tracked);
        scoped?.delete(tracked);
      },
      () => {
        this.pending.delete(tracked);
        scoped?.delete(tracked);
      },
    );
    this.pending.add(tracked);
    scoped?.add(tracked);
  }
  /**
   * End the extensions: their api.signal fires, then nothing of them runs any more, once the
   * tool calls and commands in flight, the event handlers and the work they gave
   * api.background have ended. With a bound in milliseconds the wait stops when the time is
   * up; the signal has fired either way. Closing again waits for the same end.
   */
  async close(
    timeoutMs = Infinity,
    options: { requireSettled?: boolean } = {},
  ): Promise<void> {
    // Deletion must not release history ownership while extension work remains. A
    // strict retry drains the live pending set again, rather than reusing an earlier
    // bounded close which may have returned before cleanup finished.
    if (options.requireSettled) return this.drain(timeoutMs, true);
    this.closing ??= this.drain(timeoutMs);
    return this.closing;
  }
  private async drain(
    timeoutMs: number,
    requireSettled = false,
  ): Promise<void> {
    this.controller.abort(new ExtensionError('the extension was closed'));
    const timer = new AbortController();
    const expired: Promise<'expired'> = Number.isFinite(timeoutMs)
      ? delay(timeoutMs, 'expired' as const, { signal: timer.signal }).catch(
          () => 'expired' as const,
        )
      : new Promise<never>(() => {});
    try {
      // Work that ends may start more: wait until nothing is left, or the time is up.
      while (this.pending.size) {
        const outcome = await Promise.race([
          Promise.allSettled([...this.pending]).then(() => 'settled' as const),
          expired,
        ]);
        if (outcome === 'expired') {
          if (requireSettled && this.pending.size)
            throw new ExtensionError(
              'extension cleanup is still running; retry after it finishes',
            );
          return;
        }
      }
    } finally {
      timer.abort();
    }
  }
  private warn(ext: Extension, event: string, error: unknown): void {
    const note = `${event} handler failed: ${error instanceof Error ? error.message : String(error)}`;
    if (!ext.warnings.includes(note)) ext.warnings.push(note);
  }
  /**
   * One row for each extension, or for the one named: its name, its version, where it is from and whether it is on, in
   * columns, then the tools and commands it adds while it is on and what it says of itself. Why one failed to load and
   * what its handlers warned of follow under its row. `hang` joins a row's columns to its text, for an interface that
   * folds long rows under the text, and `width` is how many columns a text takes there, where a character may take two.
   */
  describe(
    only?: string,
    hang: (head: string, body: string) => string = (head, body) => head + body,
    width: (text: string) => number = (text) => text.length,
  ): string {
    const shown = this.extensions.filter(
      (ext) => only === undefined || ext.name === only,
    );
    if (!shown.length)
      return 'No extensions. Put an extension.ts or extension.js in each extension folder.';
    const cells = shown.map((ext) => [
      ext.name,
      ext.version,
      ext.source,
      !ext.enabled ? 'off' : ext.error ? 'failed' : 'on',
    ]);
    const widths = [0, 1, 2, 3].map((column) =>
      Math.max(...cells.map((row) => width(row[column]!))),
    );
    const lines = shown.flatMap((ext, index) => {
      const head = cells[index]!.map((cell, column) =>
        widths[column]
          ? cell + ' '.repeat(widths[column]! - width(cell) + 2)
          : '',
      ).join('');
      const said = [
        [
          ...(ext.tools.length
            ? [
                `${ext.tools.length} ${ext.tools.length === 1 ? 'tool' : 'tools'}`,
              ]
            : []),
          ...ext.commands.map((command) => '/' + command.name),
          ext.description,
        ]
          .filter(Boolean)
          .join(' · '),
        ...(ext.enabled && ext.error ? ['failed to load: ' + ext.error] : []),
        ...ext.warnings,
      ].filter(Boolean);
      return said.length
        ? said.map((text, at) =>
            hang(at ? ' '.repeat(width(head)) : head, text),
          )
        : [head.trimEnd()];
    });
    if (only === undefined && shown.some((ext) => !ext.enabled))
      lines.push('', '/extensions enable <name> turns one on');
    return lines.join('\n');
  }
}
// extension.json is optional: { "version": "1.2.0", "description": "...", "commands": ["hello"] }.
function manifest(path: string): {
  version: string;
  description: string;
  declaredCommands: string[];
} {
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (isRecord(value))
      return {
        version: typeof value.version === 'string' ? value.version : '',
        description:
          typeof value.description === 'string' ? value.description : '',
        declaredCommands: Array.isArray(value.commands)
          ? value.commands.filter(
              (name): name is string =>
                typeof name === 'string' && /^[a-z][a-z0-9_-]*$/.test(name),
            )
          : [],
      };
  } catch {
    /* No manifest, or one that cannot be read: the extension still loads. */
  }
  return { version: '', description: '', declaredCommands: [] };
}
