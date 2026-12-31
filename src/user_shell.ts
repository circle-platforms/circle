import { randomUUID } from 'node:crypto';
import type { JobRegistry, Job, ExecuteResult } from './jobs.js';
import { outputTail, shownEnd } from './jobs.js';
import type { Message } from './types.js';
import type { CheckpointStore } from './checkpoint_store.js';
import {
  SECRET_BOUNDARY_LOOKAHEAD,
  maxSecretByteLength,
  maxSecretValueLength,
  restoreSecrets,
  secretByteLookaheadOf,
  secretLookahead,
  withSecretLookahead,
} from './secrets.js';
import { titleSource } from './session_title.js';
import {
  commandExecutionReceipt,
  type CommandExecution,
} from './command_process.js';
const preflightMessages = {
  USER_SHELL_BUSY: 'Busy · run it when the turn has finished',
  USER_SHELL_PLAN_MODE:
    'Plan mode is active: shell execute is blocked. Use /plan off.',
  USER_SHELL_EMPTY: '!command shares output · !!command keeps it to you',
} as const;
/** Only guards before view creation or process allocation may raise this error. */
export class UserShellPreflightError extends Error {
  constructor(readonly code: keyof typeof preflightMessages) {
    super(preflightMessages[code]);
    this.name = 'UserShellPreflightError';
  }
  static fromCode(code: unknown): UserShellPreflightError | undefined {
    if (typeof code === 'string' && Object.hasOwn(preflightMessages, code))
      return new UserShellPreflightError(
        code as keyof typeof preflightMessages,
      );
    return undefined;
  }
}
export interface UserShellView {
  id: string;
  sessionId: string;
  anchor?: string;
  persistedMessageId?: string;
  command: string;
  quiet: boolean;
  output: string;
  status: 'running' | 'done' | 'error' | 'stopped' | 'background';
  exitCode?: number;
  jobId?: string;
  /** Actual Registry execution; a quiet command keeps this local to its owner. */
  execution?: CommandExecution;
  startedAt?: number;
}
export class UserShells {
  readonly views: UserShellView[] = [];
  private active?: Promise<ExecuteResult>;
  private controller?: AbortController;
  private jobs = new Map<string, UserShellView>();
  /** What the person typed, for as long as the view lives; never shown or stored. */
  private typed = new WeakMap<UserShellView, string>();
  private pending: { sessionId: string; message: Message }[] = [];
  constructor(
    private registry: JobRegistry,
    private store: CheckpointStore,
    private hooks: {
      secrets(): Record<string, string>;
      sessionId(): string;
      busy(): boolean;
      modelBusy(): boolean;
      planMode(): boolean;
      changed(): void;
    },
  ) {}
  get busy(): boolean {
    return Boolean(this.active);
  }
  executionChanged(execution: CommandExecution): void {
    const view = this.views.find(
      (view) =>
        view.id === execution.userShellId &&
        view.sessionId === execution.executionSessionId,
    );
    if (
      !view ||
      (view.execution &&
        (view.execution.executionId !== execution.executionId ||
          view.execution.epoch !== execution.epoch))
    )
      return;
    view.execution = structuredClone(execution);
    this.hooks.changed();
  }
  /**
   * A command and what it printed as the conversation has them, on screen and for the model:
   * the values of saved secrets read as their names. `!!` is for the person alone and stays.
   */
  private shown(
    view: Pick<UserShellView, 'quiet' | 'sessionId'>,
    text: string,
  ): string {
    return view.quiet ? text : this.registry.redact(text, view.sessionId);
  }
  private share(view: UserShellView): void {
    if (
      view.quiet ||
      view.status === 'stopped' ||
      !this.store.get(view.sessionId)
    )
      return;
    // A secret saved since the command started reads as its name too
    view.command = this.shown(view, this.typed.get(view)!);
    const receipt = commandExecutionReceipt(view.execution);
    const message: Message = {
      id: 'user-shell-' + view.id,
      role: 'user',
      content: `I ran this command myself:\n$ ${view.command}\n${view.output}`,
      display: '!' + view.command,
      shell: {
        id: view.id,
        command: view.command,
        output: view.output,
        exit_code: view.exitCode ?? 130,
      },
      ...(receipt ? { commandExecutions: [receipt] } : {}),
    };
    view.persistedMessageId = message.id;
    this.pending.push({ sessionId: view.sessionId, message });
    if (!this.hooks.modelBusy()) this.flush();
  }
  flush(): void {
    for (const item of this.pending.splice(0))
      if (this.store.get(item.sessionId)) {
        this.store.append(item.sessionId, [item.message]);
        // A conversation that was started with a message waits for a title of that one
        if (
          !this.store.get(item.sessionId)!.title &&
          !titleSource(this.store.messages(item.sessionId))
        )
          this.store.rename(item.sessionId, item.message.display!.slice(0, 60));
      }
  }
  /**
   * A line the person typed after `!`: `%NAME%` takes the secret's value. A line taken back
   * from the conversation runs as it did, with what was typed where it shows a name: that can be
   * the value without the blanks at its ends, or with a quote in it escaped. Once Circle was
   * closed that is not known any more. A snippet of a custom command takes no value: a
   * repository can bring it, and it runs without a card.
   */
  runLine(
    line: string,
    quiet = false,
    onStarted?: () => void,
  ): Promise<ExecuteResult> {
    const shown = line.trim();
    const before = this.views.findLast(
      (view) => view.command === shown && this.typed.get(view) !== shown,
    );
    return this.run(
      line,
      quiet,
      onStarted,
      this.hooks.secrets(),
      before && this.typed.get(before),
    );
  }
  async run(
    command: string,
    quiet = false,
    onStarted?: () => void,
    secrets: Record<string, string> = {},
    /** What was typed, where the command is a line taken back that shows a name in it. */
    before?: string,
  ): Promise<ExecuteResult> {
    if (this.hooks.busy() || this.busy)
      throw new UserShellPreflightError('USER_SHELL_BUSY');
    if (this.hooks.planMode())
      throw new UserShellPreflightError('USER_SHELL_PLAN_MODE');
    const typed = command.trim();
    if (!typed) throw new UserShellPreflightError('USER_SHELL_EMPTY');
    const sessionId = this.hooks.sessionId();
    const view: UserShellView = {
      id: randomUUID(),
      sessionId,
      anchor: this.store
        .messages(sessionId)
        .filter(
          (message) => !message.internal || message.internal === 'job_notice',
        )
        .at(-1)?.id,
      command: this.shown({ quiet, sessionId }, typed),
      quiet,
      output: '',
      status: 'running',
      startedAt: Date.now(),
    };
    this.views.push(view);
    this.typed.set(view, typed);
    const controller = (this.controller = new AbortController());
    const secretNames = Object.keys(secrets).filter((name) =>
      typed.includes(`%${name}%`),
    );
    // Defer launch until active ownership is visible to cancellation and model guards.
    const active = (this.active = Promise.resolve().then(() =>
      this.registry.execute(
        restoreSecrets(before ?? typed, secrets),
        {
          sessionId,
          startedBy: 'user',
          origin: {
            executionSessionId: sessionId,
            userShellId: view.id,
            displayCommand: this.registry.redact(typed, sessionId),
            ...(secretNames.length ? { secretNames } : {}),
          },
        },
        controller.signal,
      ),
    ));
    this.hooks.changed();
    try {
      onStarted?.();
      const printed = await active;
      const result = {
        ...printed,
        output: this.shown(view, printed.output),
      };
      if (result.execution) view.execution = result.execution;
      view.output = result.output;
      view.exitCode = result.exit_code;
      if (result.job && result.exit_code === undefined) {
        view.status = 'background';
        view.jobId = result.job.id;
        this.jobs.set(result.job.id, view);
        const latest = this.registry.get(result.job.id);
        if (latest && latest.status !== 'running') this.ended(latest);
      } else {
        view.status =
          result.execution?.status === 'stopped'
            ? 'stopped'
            : result.exit_code === 0
              ? 'done'
              : 'error';
        if (!controller.signal.aborted) this.share(view);
      }
      return result;
    } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      view.status = controller.signal.aborted ? 'stopped' : 'error';
      view.output = this.shown(view, said);
      // The interface says it once more beside the conversation, where /share takes it along
      if (error instanceof Error)
        error.message = this.registry.redact(said, sessionId);
      throw error;
    } finally {
      this.active = undefined;
      this.controller = undefined;
      this.hooks.changed();
    }
  }
  ended(job: Job): void {
    const view = this.jobs.get(job.id);
    if (!view) return;
    this.jobs.delete(job.id);
    if (job.execution) view.execution = structuredClone(job.execution);
    // User jobs do not wake a model turn. Quiet output must not become a later notice.
    this.registry.takeNotices(job.sessionId, [job.id]);
    view.status =
      job.status === 'done'
        ? 'done'
        : job.status === 'stopped'
          ? 'stopped'
          : 'error';
    view.exitCode = job.exitCode;
    try {
      const secrets = this.hooks.secrets();
      const byteLookahead = view.quiet
        ? 0
        : secretByteLookaheadOf(this.registry.redact);
      const extra = view.quiet
        ? 0
        : byteLookahead === undefined
          ? Infinity
          : Math.max(
              SECRET_BOUNDARY_LOOKAHEAD,
              byteLookahead,
              maxSecretByteLength(secrets),
            );
      view.output = shownEnd(
        outputTail(job.outputPath, 80_000 + extra, 2000),
        80_000,
        withSecretLookahead(
          (text: string) => this.shown(view, text),
          () => {
            if (view.quiet) return 0;
            const look = secretLookahead(this.registry.redact);
            return look === undefined
              ? undefined
              : Math.max(look, maxSecretValueLength(secrets));
          },
          () => {
            if (view.quiet) return 0;
            const byteLook = secretByteLookaheadOf(this.registry.redact);
            return byteLook === undefined
              ? undefined
              : Math.max(byteLook, maxSecretByteLength(secrets));
          },
        ),
      );
      view.output += '\nFull output: ' + job.virtualPath;
    } catch {
      view.output = 'Output is unavailable.';
    }
    this.share(view);
    this.hooks.changed();
  }
  async cancel(): Promise<void> {
    this.controller?.abort(new Error('Interrupted'));
    await this.active?.catch(() => {});
  }
}
