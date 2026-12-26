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

// What an option or an argument is given, for a screen. The value of a saved
// secret stands as %NAME% before it comes here. What may be one all the same is
// hidden: a text that calls itself one, and a long run of letters and digits.
// Files, models and numbers are shown: without them the line does not say what
// the command works on.
const namedSecret =
  /(?:passw(?:or)?d|pwd|secret|token|cookie|credential|bearer|authorization|api[-_]?key|signature)["']?\s*[:=\s]\s*\S/i;
const random = (part: string): boolean =>
  (part.length >= 20 && /[a-z]/i.test(part) && /\d/.test(part)) ||
  (part.length >= 32 && /[a-z]/.test(part) && /[A-Z]/.test(part));
function shownValue(value: string): string {
  let text = value.replace(/\s+/g, ' ').trim();
  // An address without who logs in there and without its query.
  const url =
    /^([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]*@)?([^\s?#]*)([?#].*)?$/i.exec(text);
  if (url) text = url[1]! + url[2]! + (url[3] ? url[3][0] + '…' : '');
  if (namedSecret.test(text)) return '…';
  if (text.split(/[^A-Za-z0-9+=]+/).some(random))
    return '… (' + value.length + ' characters)';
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
  const args = commandTokens(invocation(raw))?.map((word) =>
    redact(mask(word)),
  );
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
      }
    }
  }
  if (!name || !/^[\p{L}\d_.@+-]+$/u.test(name)) return '…';
  const parts = [name];
  let hide = false;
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
      hide =
        sensitive.test(flag) || /^(?:-[Hupke]|--(?:proxy-)?user)$/.test(flag);
      const value = option[2];
      parts.push(
        value === undefined
          ? flag
          : flag + '=' + (hide ? '…' : shownValue(value)),
      );
      if (/^(-c|-e|--eval|--command|--execute)$/.test(flag)) {
        if (value === undefined) parts.push('…');
        break;
      }
    } else if (/^-[Hupke]./.test(token)) parts.push(token.slice(0, 2) + '…');
    else if (!hide) parts.push(shownValue(token));
    else if (parts.at(-1) !== '…') parts.push('…');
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
export function workflowCommandLabel(
  command: string,
  mask?: (text: string) => string,
): string {
  const head = stripAnsi(
    command.trimStart().split(/[\r\n]/, 1)[0] ?? '',
  ).replace(control, ' ');
  return sensitive.test(head) ||
    /[|<>;&`]|(?:^|\s)-(?:[Hupkce]|-(?:eval|command|execute))(?:\s|=)|:\/\//.test(
      head,
    )
    ? workflowCommandPreview(command, mask)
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
