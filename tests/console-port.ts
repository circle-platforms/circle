// A device console behind the shape of the terminal port, for the tests of what Circle does with consoles: it keeps its consoles
// by conversation as the real manager does (a name where the conversation belongs finds none), answers send, read and wait in
// the manager's own text, and shows what a device shows: a prompt, the line typed where it echoes, and what the line printed.
import type {
  TerminalAction,
  TerminalResult,
} from '../src/terminal/protocol.js';
import type { TerminalPort } from '../src/terminal/tools.js';

export interface ConsoleSpec {
  /** The conversation the console belongs to. */
  conversation: string;
  /** Its id in the conversation, such as t1, and the name it was opened under. */
  id: string;
  name: string;
  /** Where it sits, as host:port. */
  host: string;
  /** What the device waits at; the name and "# " by default. */
  prompt?: string;
  /** Whether the device shows the line typed behind its prompt; it does by default. */
  echo?: boolean;
  /** What a line printed, line by line; nothing for undefined. */
  respond?: (line: string) => string[] | undefined;
  /** A line that leaves the device at a pager instead of its prompt. */
  pager?: (line: string) => boolean;
  /** A line that clears the screen and its memory before the device answers. */
  clears?: (line: string) => boolean;
  /** Lines the screen shows before anything is typed. */
  screen?: string[];
  /** The person holds the console: nothing is read from it or typed to it. */
  held?: boolean;
  /** A line the console cannot take: sending it fails, as when the wire has dropped. */
  breaks?: (line: string) => boolean;
}

export class FakeConsole {
  /** The rows of the screen; the last one is where the cursor sits. */
  lines: string[];
  /** Every line typed to it, in order. */
  input: string[] = [];
  held: boolean;
  private readonly prompt: string;
  constructor(readonly spec: ConsoleSpec) {
    this.prompt = spec.prompt ?? spec.name + '# ';
    this.held = spec.held ?? false;
    this.lines = [...(spec.screen ?? []), this.prompt];
  }
  get header(): string {
    return (
      this.spec.id +
      ' · ' +
      this.spec.name +
      ' · ssh ' +
      this.spec.host +
      ' · quiet 1s'
    );
  }
  type(line: string): void {
    this.input.push(line);
    if (this.spec.clears?.(line)) this.lines = [this.prompt];
    const answer = this.spec.respond?.(line) ?? [];
    const at = this.lines.length - 1;
    if (this.spec.echo ?? true) {
      this.lines[at] = this.prompt + line;
      this.lines.push(...answer);
    } else {
      // A device that echoes nothing prints its answer where the prompt was
      this.lines[at] = this.prompt + (answer[0] ?? '');
      this.lines.push(...answer.slice(1));
    }
    this.lines.push(this.spec.pager?.(line) ? '--More--' : this.prompt);
  }
  /** The last lines of the screen, the way the manager shows them: trailing blank rows are not lines. */
  tail(count: number): string[] {
    const out: string[] = [];
    for (let at = this.lines.length - 1; at >= 0; at--) {
      const text = this.lines[at]!;
      if (!text.trim() && out.length === 0) continue;
      out.unshift(text);
      if (out.length >= count) break;
    }
    return out;
  }
  /** The line the cursor sits on. */
  get cursor(): string {
    return this.lines.at(-1)!.trimEnd();
  }
}

export interface ConsoleRequest {
  conversation: string;
  action: TerminalAction;
  args: Record<string, unknown>;
}

export class FakeConsoles implements TerminalPort {
  readonly consoles: FakeConsole[] = [];
  /** Every request the port got, in order. */
  readonly requests: ConsoleRequest[] = [];
  open(spec: ConsoleSpec): FakeConsole {
    const console_ = new FakeConsole(spec);
    this.consoles.push(console_);
    return console_;
  }
  /** Every line typed to any console. */
  get typed(): string[] {
    return this.consoles.flatMap((one) => one.input);
  }
  /** The conversation's consoles, as the manager lists them to the strip and to /terminals. */
  views(conversation: string) {
    return this.consoles
      .filter((one) => one.spec.conversation === conversation)
      .map((one) => ({
        id: one.spec.id,
        name: one.spec.name,
        target: one.spec.host,
        transport: 'ssh' as const,
        state: 'ready' as const,
        detail: '',
        held: one.held ? ('attach' as const) : undefined,
        quiet: 1000,
        cols: 80,
        rows: 24,
        last: '',
      }));
  }
  /** Nothing is open for good: the person leaving Circle closes what a conversation holds. */
  close(): void {}
  async request(
    conversation: string,
    action: TerminalAction,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<TerminalResult> {
    this.requests.push({ conversation, action, args: structuredClone(args) });
    signal.throwIfAborted();
    const own = this.consoles.filter(
      (one) => one.spec.conversation === conversation,
    );
    // What the manager lists for terminal_sessions: the conversation's consoles, then the saved profiles
    if (action === 'sessions')
      return {
        text:
          '### Terminals\n' +
          (own.length
            ? own.map((one) => '- ' + one.header).join('\n')
            : '- none') +
          '\n### Profiles\n- none',
      };
    const name = String(args.session ?? '');
    const console_ = own.find(
      (one) => one.spec.id === name || one.spec.name === name,
    );
    if (!console_)
      throw Error(
        own.length
          ? 'no terminal ' +
              (name || '(none given)') +
              ' in this conversation; see terminal_sessions'
          : 'this conversation has no terminal yet; connect one with terminal_connect',
      );
    const shown = {
      host: console_.spec.host,
      session: console_.spec.id,
    };
    if (console_.held)
      return {
        text:
          console_.header +
          '\nThe user has ' +
          console_.spec.name +
          ' now, until they hand it back; nothing was read or typed.',
        ...shown,
      };
    if (action === 'send') {
      if (console_.spec.breaks?.(String(args.text ?? '')))
        throw Error('the console closed');
      if (args.enter === true) console_.type(String(args.text ?? ''));
      return {
        text: console_.header + '\n### Output\n' + console_.tail(20).join('\n'),
        ...shown,
      };
    }
    if (action === 'wait')
      return {
        text:
          console_.header +
          ' · quiet for 0.8s\n### Output\n' +
          console_.tail(20).join('\n'),
        ...shown,
      };
    if (action === 'read') {
      const lines = Math.min(2000, Math.max(1, Number(args.lines ?? 50)));
      const tail = console_.tail(lines);
      return {
        text:
          console_.header +
          '\n### Output\n' +
          (tail.length ? tail.join('\n') : '(nothing on the screen yet)') +
          '\n### Prompt\n' +
          (console_.cursor || '(no text at the cursor)'),
        ...shown,
      };
    }
    throw Error('no such terminal action: ' + action);
  }
}
