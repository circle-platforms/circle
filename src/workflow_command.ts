// Workflow commands are scripts, not conversations. Only their invocation and
// complete output lines belong in the live view. Never expand variables.
import { commandTokens } from './approvals.js';
import stripAnsi from 'strip-ansi';

export interface WorkflowCommandActivity {
  pid?: number;
  bytes?: number;
  output?: string;
  line?: string;
}

const leaf = (s: string): string => s.split(/[\\/]/).at(-1) ?? '';
const control = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
const interpreter =
  /^(?:node(?:js)?|tsx|bun|deno|python[\d.]*|ruby|perl|(?:ba|da|z|k|fi|pw)?sh)(?:\.exe)?$/i;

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

// What an option or an argument is given, for a live UI line. The value of a
// saved secret stands as %NAME% before it comes here.
function shownValue(value: string): string {
  let text = value.replace(/\s+/g, ' ').trim();
  const folders = text.split(/[\\/]/);
  if (
    /^(?:[\\/~]|[a-z]:)/i.test(text) &&
    !/\s/.test(text) &&
    folders.length > 4
  )
    text = '…/' + folders.slice(-3).join('/');
  if (text.length > 160) text = text.slice(0, 120) + '…' + text.slice(-32);
  return text === '' || /[\s"'|&;<>()`]/.test(text) ? "'" + text + "'" : text;
}

// Only a display summary. Do not send it back to the shell, hooks or approval.
export function workflowCommandPreview(
  raw: string,
  mask: (text: string) => string = (text) => text,
): string {
  // Read word for word before anything is taken out: a quote that is taken out
  // with a value leaves no command to read.
  const args = commandTokens(invocation(raw))?.map((word) => mask(word));
  if (!args) return '…';
  let i = 0;
  while (/^[a-zA-Z_]\w*=/.test(args[i] ?? '') || args[i] === 'env') i++;
  let name = leaf(args[i++] ?? '');
  if (interpreter.test(name)) {
    if (args[i] === '-m' && /^[a-zA-Z_][.\w]*$/.test(args[i + 1] ?? '')) {
      name = args[i + 1]!;
      i += 2;
    } else {
      let at = i;
      while (
        /^--[a-z][a-z-]*$/.test(args[at] ?? '') &&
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
      }
    }
  }
  if (!name || !/^[\p{L}\d_.@+-]+$/u.test(name)) return '…';
  const parts = [name];
  for (; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      parts.push('-- …');
      break;
    }
    const option = /^(--[a-zA-Z][a-zA-Z0-9_-]*|-[a-zA-Z])(?:=(.*))?$/s.exec(
      token,
    );
    if (option) {
      const flag = option[1]!;
      const value = option[2];
      if (/^(-c|-e|--eval|--command|--execute)$/.test(flag)) {
        parts.push(value === undefined ? `${flag} …` : `${flag}=…`);
        break;
      }
      parts.push(value === undefined ? flag : flag + '=' + shownValue(value));
    } else parts.push(shownValue(token));
  }
  const line = parts.join(' ');
  return line.length > 1024
    ? line.slice(0, 768) + ' … ' + line.slice(-248)
    : line;
}

export function workflowLabelText(value: string): string {
  return stripAnsi(value).replace(control, ' ');
}
// Unlabelled commands supply a label to the journal.
export function workflowCommandLabel(
  command: string,
  mask?: (text: string) => string,
): string {
  const head = stripAnsi(
    command.trimStart().split(/[\r\n]/, 1)[0] ?? '',
  ).replace(control, ' ');
  return /[|<>;&`]|(?:^|\s)-(?:[ce]|-(?:eval|command|execute))(?:\s|=)/.test(
    head,
  )
    ? workflowCommandPreview(command, mask)
    : (mask?.(head) ?? head);
}

export function workflowOutputPreview(output: string, _command = ''): string {
  return stripAnsi(output)
    .split('\n')
    .slice(-16)
    .map((line) => line.replace(control, ' '))
    .join('\n');
}
