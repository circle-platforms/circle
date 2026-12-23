// Workflow commands are scripts, not conversations. Only their invocation and
// complete, masked output lines belong in the live view. Never expand variables.
import { commandTokens } from './approvals.js';
import { redact } from './redact.js';
import stripAnsi from 'strip-ansi';

export interface WorkflowCommandActivity {
  pid?: number;
  bytes?: number;
  output?: string;
  line?: string;
}

const leaf = (s: string): string => s.split(/[\\/]/).at(-1) ?? '';
const control = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const sensitive =
  /(?:passw(?:or)?d|pwd|secret|token|auth|cookie|credential|bearer|key|header|signature|pin\b)/i;
const interpreter =
  /^(?:node(?:js)?|tsx|bun|deno|python[\d.]*|ruby|perl|(?:ba|da|z|k|fi|pw)?sh)(?:\.exe)?$/i;
const subcommands =
  /^(?:git|npm|pnpm|yarn|cargo|go|make|docker|podman|uv|pip|brew)$/;

// Find the last pipeline stage on the first command line, before redirects.
// commandTokens removes quotes, so it cannot distinguish '|' from a pipe.
function invocation(raw: string): string {
  const line = stripAnsi(raw.trimStart().split(/[\r\n]/, 1)[0] ?? '').replace(
    control,
    ' ',
  );
  let quote = '',
    start = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (c === '\\' && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '|' && line[i + 1] !== '|') {
      start = i + 1;
      continue;
    }
    if (
      /[<>;|&\x60]/.test(c) ||
      (c === '#' && (i === 0 || /\s/.test(line[i - 1]!)))
    )
      return line.slice(start, i);
  }
  return quote ? '' : line.slice(start);
}

// Only a display summary. Do not send it back to the shell, hooks or approval.
export function workflowCommandPreview(raw: string): string {
  const args = commandTokens(redact(invocation(raw)));
  if (!args) return '…';
  let i = 0;
  while (/^[a-zA-Z_]\w*=/.test(args[i] ?? '') || args[i] === 'env') i++;
  let name = leaf(args[i++] ?? '');
  let script = false;
  if (interpreter.test(name)) {
    if (args[i] === '-m' && /^[a-zA-Z_][.\w]*$/.test(args[i + 1] ?? '')) {
      name = args[i + 1]!;
      i += 2;
    } else {
      let at = i;
      while (
        /^--[a-z][a-z-]*$/.test(args[at] ?? '') &&
        !sensitive.test(args[at]!) &&
        !['--eval', '--command', '--execute'].includes(args[at]!)
      )
        at++;
      if (
        args[at] &&
        !args[at]!.startsWith('-') &&
        /\.[\w-]+$/.test(args[at]!)
      ) {
        name = leaf(args[at]!);
        i = at + 1;
        script = true;
      }
    }
  }
  if (!name || !/^[\p{L}\d_.@+-]+$/u.test(name)) return '…';
  const parts = [name];
  const first = i;
  let hide = false;
  for (; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      parts.push('-- …');
      break;
    }
    const option = /^(--[a-zA-Z][a-zA-Z0-9_-]*|-[a-zA-Z])(?:=(.*))?$/.exec(
      token,
    );
    if (option) {
      const flag = option[1]!;
      hide = sensitive.test(flag) || /^-[Hupke]$/.test(flag);
      const value = option[2];
      parts.push(
        value === undefined
          ? flag
          : flag + '=' + (!hide && /^\d{1,3}$/.test(value) ? value : '…'),
      );
      if (/^(-c|-e|--eval|--command|--execute)$/.test(flag)) {
        if (value === undefined) parts.push('…');
        break;
      }
    } else if (
      !hide &&
      ((i > first && args[i - 1]!.startsWith('-') && /^\d{1,3}$/.test(token)) ||
        (i === first &&
          subcommands.test(name) &&
          /^[a-z][a-z-]*$/.test(token)) ||
        // One script may hold several tools: `tasks.ts next --label …`. A word on
        // its own, or before another value, may be data and stays hidden.
        (i === first &&
          script &&
          /^[a-z][a-z-]{1,23}$/.test(token) &&
          !sensitive.test(token) &&
          /^--?[a-zA-Z]/.test(args[i + 1] ?? '')))
    ) {
      parts.push(token);
    } else if (parts.at(-1) !== '…') parts.push('…');
  }
  const line = parts.join(' ');
  return line.length > 1024
    ? line.slice(0, 768) + ' … ' + line.slice(-248)
    : line;
}

export function workflowLabelText(value: string): string {
  return redact(
    stripAnsi(value)
      .replace(control, ' ')
      .replace(
        /(--[\w-]*(?:key|token|password|secret|credential|auth)\S*)\s+(?:"[^"]*"|'[^']*'|\S+)/gi,
        '$1 …',
      ),
  );
}
// Unlabelled commands supply a label to the journal. Keep simple labels
// readable without repeating a payload that the summary deliberately hides.
export function workflowCommandLabel(command: string): string {
  const head = stripAnsi(
    command.trimStart().split(/[\r\n]/, 1)[0] ?? '',
  ).replace(control, ' ');
  return sensitive.test(head) ||
    /[|<>;&`]|(?:^|\s)-(?:[Hupkce]|-(?:eval|command|execute))(?:\s|=)|:\/\//.test(
      head,
    )
    ? workflowCommandPreview(command)
    : redact(head);
}

export function workflowOutputPreview(output: string, command = ''): string {
  const stdin = command.includes('\n')
    ? command.split(/\r?\n/).slice(1).filter(Boolean)
    : [];
  return redact(output)
    .split('\n')
    .slice(-16)
    .map((line) => {
      const plain = line.replace(control, ' ');
      // Credentials can also occur in quoted JSON attributes and CLI flags.
      return sensitive.test(plain) || stdin.some((part) => plain.includes(part))
        ? '…'
        : plain;
    })
    .join('\n');
}
