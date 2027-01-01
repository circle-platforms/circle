import { createInterface } from 'node:readline';
import type { AgentRuntime } from './runtime.js';
import type { CircleEvent } from './events.js';
import { setTimeout as delay } from 'node:timers/promises';
import { rpcJob } from './rpc_codec.js';
import type { Message, Usage } from './types.js';
import { NotListedError } from './opencode.js';
import { answerJobsBeforeLeaving, jobWaitMs } from './job_wake.js';
import {
  automationText,
  type AutomationNotice,
} from './session_automation_text.js';
import { isGoalPrompt } from './session_goal.js';
import { spacedCommand } from './tui/slash_commands.js';
import { ModelCompletionFailure } from './model_completion.js';
import { UsageError } from './usage_error.js';
import { mcpNotConnected } from './mcp_loader.js';
/** What a goal's line in the conversation tells, for a program: how it stands after the event. */
function goalRecord(
  notice: AutomationNotice,
): Record<string, unknown> | undefined {
  if (notice.kind !== 'goal') return undefined;
  const { event, by, was, goal, unreadable } = notice;
  return {
    type: 'goal',
    event,
    ...(by ? { by } : {}),
    ...(was === undefined ? {} : { was }),
    ...(unreadable ? { unreadable } : {}),
    ...goal,
  };
}
export function jsonEvent(
  event: CircleEvent,
): Record<string, unknown> | undefined {
  const data = event.payload;
  if (event.kind === 'compaction') return { type: 'compaction', ...data };
  if (['job_started', 'job_updated', 'job_ended'].includes(event.kind))
    return {
      type: 'job',
      event: event.kind.slice(4),
      job: rpcJob(data.job as import('./jobs.js').Job),
    };
  if (event.tags.subagent)
    return {
      type: 'subagent_event',
      event: event.kind,
      ...data,
      tags: event.tags,
      usage: event.usage,
    };
  if (event.kind === 'run_start')
    return { type: 'turn_start', message: data.message };
  if (event.kind === 'llm_end') {
    const message = data.message as Message;
    return {
      type: 'assistant',
      id: message.id,
      text: message.content,
      tool_calls: message.tool_calls ?? [],
      usage: event.usage,
      ...(message.completion ? { completion: message.completion } : {}),
      ...(message.truncated !== undefined
        ? { truncated: message.truncated }
        : {}),
    };
  }
  if (event.kind === 'tool_result') return { type: 'tool_result', ...data };
  if (event.kind === 'tool_waiting')
    return {
      type: 'not_run',
      name: data.name,
      args: data.args,
      reason: data.reason,
    };
  if (event.kind === 'run_end')
    return { type: 'turn_end', answer: data.answer, usage: event.usage };
  if (event.kind === 'run_error')
    return {
      type: 'error',
      message: data.message,
      ...(data.completion_failure
        ? { completion_failure: data.completion_failure }
        : {}),
      ...(data.completion_message_id
        ? { completion_message_id: data.completion_message_id }
        : {}),
    };
  if (event.kind === 'steer') return { type: 'steer', message: data.message };
  if (event.kind === 'info' && data.automation_notice)
    return goalRecord(data.automation_notice as AutomationNotice);
  if (event.kind === 'tool_progress')
    return { type: 'tool_progress', id: data.id, text: data.text };
  return undefined;
}
// Tool rows for --verbose: a short name and one phrase.
const SHORT_NAMES: Record<string, string> = {
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  apply_patch: 'Patch',
  delete: 'Delete',
  ls: 'Ls',
  glob: 'Glob',
  grep: 'Grep',
  execute: 'Bash',
  task: 'Agent',
  write_todos: 'TodoWrite',
  goal: 'Goal',
  webfetch: 'Fetch',
  websearch: 'Search',
  question: 'Question',
  skill: 'Skill',
  lsp: 'Lsp',
  compact_conversation: 'Compact',
  list_jobs: 'Jobs',
  stop_job: 'StopJob',
  wait_jobs: 'WaitJobs',
  screenshot: 'Screenshot',
};
type Style = 'path_tail' | 'first_line' | 'patch_target' | 'text';
const ARG_SUMMARY: Record<string, [string, Style][]> = {
  read_file: [
    ['file_path', 'path_tail'],
    ['path', 'path_tail'],
  ],
  write_file: [
    ['file_path', 'path_tail'],
    ['path', 'path_tail'],
  ],
  edit_file: [
    ['file_path', 'path_tail'],
    ['path', 'path_tail'],
  ],
  delete: [
    ['file_path', 'path_tail'],
    ['path', 'path_tail'],
  ],
  apply_patch: [['patchText', 'patch_target']],
  ls: [['path', 'path_tail']],
  glob: [['pattern', 'text']],
  grep: [['pattern', 'text']],
  execute: [['command', 'first_line']],
  task: [
    ['description', 'first_line'],
    ['subagent_type', 'text'],
  ],
  webfetch: [['url', 'text']],
  websearch: [['query', 'text']],
  screenshot: [['app', 'text']],
  question: [['questions', 'first_line']],
  skill: [
    ['name', 'text'],
    ['skill', 'text'],
  ],
  lsp: [
    ['operation', 'text'],
    ['file_path', 'path_tail'],
  ],
  goal: [['action', 'text']],
  stop_job: [['job_id', 'text']],
};
function clip(text: string, width = 60): string {
  const chars = Array.from(text.split(/\s+/).filter(Boolean).join(' '));
  return chars.length > width
    ? chars.slice(0, width - 1).join('') + '…'
    : chars.join('');
}
function summarize(style: Style, value: unknown): string {
  if (value === null || value === undefined || typeof value === 'object')
    return '';
  const text = String(value).trim();
  if (!text) return '';
  if (style === 'path_tail') {
    const parts = text.replaceAll('\\', '/').split('/').filter(Boolean);
    const tail = parts.length > 2 ? parts.slice(-2).join('/') : text;
    return clip(tail === text ? tail : `…/${tail}`);
  }
  if (style === 'first_line') return clip(text.split(/\r?\n/)[0] ?? '');
  if (style === 'patch_target') {
    const match = text.match(/\*\*\* (?:Add|Update|Delete) File:\s*(\S+)/);
    return match ? summarize('path_tail', match[1]) : '';
  }
  return clip(text);
}
export function toolCallLine(name: string, args: unknown): string {
  const values = (
    args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  ) as Record<string, unknown>;
  const short = SHORT_NAMES[name] ?? name;
  return `${short}(${argSummary(name, values)})`;
}
function argSummary(name: string, values: Record<string, unknown>): string {
  if (name === 'execute') {
    const command = typeof values.command === 'string' ? values.command : '';
    const lines = command.split(/\r?\n/);
    const first = lines[0] ?? '';
    if (first.includes('<<')) {
      const head = first.split('<<')[0]!.trim();
      const comment = lines
        .slice(1)
        .map((line) => line.trim())
        .find((line) => line.startsWith('#'));
      return clip(
        `${head} · ${comment?.replace(/^#+/, '').trim() || 'multiline script'}`,
      );
    }
    return clip(first);
  }
  if (name === 'question') {
    const asked = values.questions;
    return Array.isArray(asked) && asked[0] && typeof asked[0] === 'object'
      ? summarize('first_line', (asked[0] as { question?: unknown }).question)
      : '';
  }
  const table = ARG_SUMMARY[name];
  if (table) {
    for (const [key, style] of table) {
      const shown = summarize(style, values[key]);
      if (shown) return shown;
    }
    return '';
  }
  const { kind, name: named, batch, item_id } = values;
  if (typeof kind === 'string' && kind && typeof named === 'string' && named)
    return clip(`kind=${kind}, name='${named}'`);
  if (
    typeof batch === 'string' &&
    batch &&
    item_id !== undefined &&
    item_id !== null &&
    item_id !== ''
  )
    return clip(`${batch} · ${String(item_id)}`);
  for (const key of [
    'file_path',
    'path',
    'name',
    'batch',
    'item_id',
    'query',
    'pattern',
  ]) {
    const value = values[key];
    if (typeof value === 'string' && value)
      return summarize(
        key === 'file_path' || key === 'path' ? 'path_tail' : 'text',
        value,
      );
  }
  for (const value of Object.values(values)) {
    const shown = summarize('text', value);
    if (shown) return shown;
  }
  return '';
}
const short = (count: number): string =>
  count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count);
// What print and line mode write to standard error: with --verbose each tool call, calls not
// run, failed tool results and retries; at the end the tokens used, which is also written
// when calls were not run.
export class HeadlessProgress {
  tokensIn = 0;
  tokensOut = 0;
  notRun = 0;
  private needsYolo = false;
  private calls = new Map<string, { name: string; args: unknown }>();
  constructor(
    readonly verbose = false,
    readonly yolo = false,
    private write: (line: string) => void = (line) =>
      process.stderr.write(line + '\n'),
  ) {}
  private say(line: string): void {
    if (this.verbose) this.write(line);
  }
  event(event: CircleEvent): void {
    const data = event.payload;
    const subagent = event.tags.subagent ? String(event.tags.subagent) : '';
    const key = `${subagent}:${String(data.id ?? '')}`;
    if (event.kind === 'llm_end') {
      if (!subagent) {
        this.tokensIn += Number(event.usage?.input_tokens ?? 0) || 0;
        this.tokensOut += Number(event.usage?.output_tokens ?? 0) || 0;
      }
      // Incomplete responses block calls before tool_call. Their saved message
      // still provides the name and arguments for the eventual failed result.
      for (const call of (data.message as Message | undefined)?.tool_calls ??
        [])
        this.calls.set(`${subagent}:${call.id}`, call);
    } else if (event.kind === 'tool_call') {
      const call = { name: String(data.name ?? ''), args: data.args };
      this.calls.set(key, call);
      if (!subagent) this.say(`● ${toolCallLine(call.name, call.args)}`);
    } else if (event.kind === 'tool_result' && data.status === 'error') {
      const output = String(data.output ?? '').trim();
      const call = this.calls.get(key) ?? {
        name: String(data.name ?? ''),
        args: {},
      };
      if (output.startsWith('not run: ')) {
        this.notRun++;
        const job = event.tags.job_id ? `${String(event.tags.job_id)} · ` : '';
        const reason =
          output === 'not run: this operation always asks'
            ? 'always asks'
            : output === 'not run: needs --yolo or approval'
              ? 'needs --yolo'
              : output.slice('not run: '.length).split('\n')[0];
        if (reason === 'needs --yolo') this.needsYolo = true;
        this.say(
          `  ⎿ ${job}${toolCallLine(call.name, call.args)} not run · ${reason}`,
        );
      } else if (!subagent) {
        const first = output.split('\n')[0];
        this.say(`  ⎿ ${first || 'failed'}`);
      }
    } else if (
      event.kind === 'info' &&
      !subagent &&
      typeof data.folder_notice === 'string'
    ) {
      // Always: what the run was started for is gone, or back
      this.write(data.folder_notice);
    } else if (
      event.kind === 'info' &&
      (data.model_notice as Record<string, unknown> | undefined)?.event ===
        'model_api_changed'
    ) {
      // Always, a subagent's too: it is told once, and no later run says it again
      const notice = data.model_notice as Record<string, unknown>;
      this.write(
        `  … OpenCode now serves ${String(notice.model)} over ${String(notice.api)} (${String(notice.was)} before) · reasoning of earlier answers is not sent back`,
      );
    } else if (event.kind === 'info' && !subagent && data.automation_notice) {
      const text = automationText(data.automation_notice as AutomationNotice);
      this.say(`  … ${text.replaceAll('\n', ' · ')}`);
    } else if (event.kind === 'info' && !subagent && data.model_notice) {
      const notice = data.model_notice as Record<string, unknown>;
      if (notice.event === 'retry')
        this.say(
          `  … ${String(notice.kind)} error, retry ${String(notice.attempt)}/${String(notice.max)} in ${(Math.round(Number(notice.wait_ms) / 100) / 10).toFixed(1)}s`,
        );
      else if (notice.event === 'param_dropped')
        this.say(
          `  … the endpoint rejected ${String(notice.param)}; sent again without it`,
        );
      else if (notice.event === 'images_left_out')
        this.say(
          `  … ${String(notice.model)} does not read images; sent their paths only`,
        );
      else if (notice.event === 'files_left_out')
        this.say(
          `  … not attached: ${(notice.problems as string[]).join('; ')}`,
        );
    }
  }
  summary(): string {
    const parts = [`↑ ${short(this.tokensIn)} · ↓ ${short(this.tokensOut)}`];
    if (this.notRun)
      parts.push(
        `${this.notRun} ${this.notRun === 1 ? 'call' : 'calls'} not run${!this.yolo && this.needsYolo ? ' (use --yolo to allow commands and edits)' : ''}`,
      );
    return parts.join(' · ');
  }
  /** What requests beside the turns cost, such as the reviews of a goal. */
  beside(calls: readonly { usage: Usage }[]): void {
    for (const { usage } of calls) {
      this.tokensIn += usage.input_tokens;
      this.tokensOut += usage.output_tokens;
    }
  }
  finish(): void {
    if (this.verbose || this.notRun) this.write(this.summary());
  }
}
export interface HeadlessOptions {
  json?: boolean;
  verbose?: boolean;
  yolo?: boolean;
  waitJobs?: boolean;
  progress?: HeadlessProgress;
  /** What was piped in beside a goal. */
  beside?: string;
}
/** Circle's own commands that a prompt can be, as typed in the full-screen interface. */
const COMMAND = /^\/(goal|loop)(?:\s+([\s\S]*))?$/;
/**
 * Waits until the goal ends or pauses. Nobody is there to ask, so once no turn looks at the
 * background jobs it waits for any more, they get as long as after a prompt; then it pauses.
 */
export async function goalStops(
  runtime: AgentRuntime,
  signal?: AbortSignal,
): Promise<void> {
  let since: number | undefined;
  runtime.leaveGoalAlone();
  while (runtime.hasSessionAutomation || runtime.busy) {
    await delay(50, undefined, { signal });
    const waits = runtime.automationView().goal?.waits;
    // As after a prompt, a workflow has all the time it takes, unless the wait is set
    const workflow =
      process.env.CIRCLE_JOB_WAIT === undefined &&
      runtime.jobs
        .list(runtime.session.id)
        .some((job) => job.workflow && job.status === 'running');
    if (!waits || waits.next !== undefined || workflow) since = undefined;
    else if (Date.now() - (since ??= Date.now()) >= jobWaitMs())
      runtime.giveUpGoal('its background jobs did not end');
  }
}
// `circle -p`: one turn for each prompt; only the last answer goes to standard output. A
// `/goal` that sets or resumes one takes as many turns as it needs.
export async function runPrint(
  runtime: AgentRuntime,
  prompts: string[],
  options: HeadlessOptions = {},
): Promise<number> {
  const progress =
    options.progress ?? new HeadlessProgress(options.verbose, options.yolo);
  const errorLine = (code: string | undefined, text: string) => {
    const lookup =
      options.verbose || options.json || !code ? undefined : runtime.messages;
    const indexed = lookup?.('circle.' + code);
    process.stderr.write(
      (indexed ? `${indexed}\n✖ ${text}` : '✖ ' + text) + '\n',
    );
  };
  let answer = '';
  /** Set by a goal: whether it ended as it should counts, not whether there is an answer. */
  let code: number | undefined;
  const record = (value: Record<string, unknown> | undefined): void => {
    if (options.json && value)
      process.stdout.write(JSON.stringify(value) + '\n');
  };
  const off = runtime.bus.subscribe((event) => {
    record(jsonEvent(event));
    progress.event(event);
    if (event.kind === 'run_end' && !event.tags.subagent)
      answer = String(event.payload.answer ?? '');
  });
  const { id } = runtime.session;
  const calls = () => runtime.store.calls(id);
  const callsBefore = calls().length;
  const waiting = new AbortController();
  const cancel = (): void => {
    waiting.abort(new Error('Interrupted'));
    void runtime.cancel();
  };
  process.on('SIGINT', cancel);
  record({
    type: 'session',
    id: runtime.session.id,
    workspace: runtime.session.workspace,
    model: runtime.harness.model.model,
  });
  if (options.json)
    for (const { name, error } of mcpNotConnected(runtime.mcp.status))
      record({
        type: 'error',
        message: `MCP server "${name}" is not connected: ${error}`,
      });
  try {
    for (const [at, prompt] of prompts.entries()) {
      const [, command, args = ''] = COMMAND.exec(spacedCommand(prompt)) ?? [];
      code = undefined;
      if (command === 'loop')
        throw new UsageError(
          '/loop runs in an open conversation · circle schedule runs a prompt on a clock',
        );
      if (command) {
        const notice = runtime.sessionAutomation(
          'goal',
          args,
          options.beside && at === 0
            ? {
                files: `\n<piped_input>\n${options.beside}\n</piped_input>`,
                media: [],
              }
            : undefined,
        );
        record(goalRecord(notice));
        answer = automationText(notice);
      } else answer = (await runtime.harness.run(prompt)).answer;
      // Set or resumed, also by the model at the prompt's request
      if (!runtime.hasSessionAutomation) continue;
      if (command) answer = '';
      await goalStops(runtime, waiting.signal);
      const goal = runtime.goal;
      code = goal?.status === 'complete' ? 0 : 1;
      // Where only a review was left, the last answer came before this call
      if (!code)
        answer ||=
          runtime.harness.messages.findLast(
            ({ role, content }) => role === 'assistant' && content.trim(),
          )?.content ?? '';
      if (code) {
        const why = goal?.pause?.reason ?? goal?.review?.reason;
        errorLine(
          goal ? 'goal_not_completed' : undefined,
          `goal ${goal?.status ?? 'status unknown'}${why ? ` · ${why}` : ''}`,
        );
        break;
      }
    }
    if (options.waitJobs !== false && !code) {
      await answerJobsBeforeLeaving(runtime, {
        delay: (ms) => delay(ms, undefined, { signal: waiting.signal }),
        carryOn: () => {
          waiting.signal.throwIfAborted();
          return true;
        },
        wake: async () => {
          const later = await runtime.runJobNotices();
          if (later !== undefined) answer = later;
        },
      });
    }
  } catch (error) {
    const stopped = waiting.signal.aborted;
    const message = stopped
      ? 'Interrupted'
      : error instanceof NotListedError
        ? error.outside
        : error instanceof Error
          ? error.message
          : String(error);
    errorLine(
      stopped
        ? 'turn_interrupted'
        : error instanceof UsageError
          ? 'invalid_command'
          : error instanceof ModelCompletionFailure
            ? 'turn_failed'
            : undefined,
      message,
    );
    if (error instanceof UsageError) return 2;
    return message === 'Interrupted' ? 130 : 1;
  } finally {
    off();
    process.off('SIGINT', cancel);
  }
  if (answer && !options.json) process.stdout.write(answer + '\n');
  progress.beside(calls().slice(callsBefore));
  if (!options.progress) progress.finish();
  return code ?? (answer ? 0 : 1);
}
// Line mode: one prompt per line of standard input, all in one conversation.
export async function runLine(
  runtime: AgentRuntime,
  options: { verbose?: boolean; yolo?: boolean } = {},
): Promise<number> {
  const progress = new HeadlessProgress(options.verbose, options.yolo);
  const input = createInterface({ input: process.stdin, terminal: false });
  let code = 0;
  const interrupt = (): void => {
    code = 130;
    input.close();
    void runtime.cancel();
  };
  process.on('SIGINT', interrupt);
  const off = runtime.bus.subscribe((event) => {
    if (event.kind === 'job_ended')
      process.stderr.write(
        `Background job ${String((event.payload.job as { id: string }).id)} ended.\n`,
      );
  });
  try {
    for await (const line of input) {
      if (['/exit', '/quit', '/q'].includes(line.trim())) break;
      if (line.trim() === '/help') {
        process.stdout.write('/help · /exit\n');
        continue;
      }
      if (/^\/[A-Za-z-]+(?:\s|$)/.test(spacedCommand(line))) {
        process.stderr.write(
          isGoalPrompt(line)
            ? 'A goal works in the full-screen interface, or without one as circle -p "/goal OBJECTIVE".\n'
            : 'This command works in the full-screen interface only.\n',
        );
        continue;
      }
      if (line.trim())
        code = await runPrint(runtime, [line], { waitJobs: false, progress });
    }
  } finally {
    off();
    input.close();
    process.off('SIGINT', interrupt);
  }
  progress.finish();
  return code;
}
