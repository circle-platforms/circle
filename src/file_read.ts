import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { decodeOutput } from './output_encoding.js';
import { shownPart } from './secrets.js';

async function* outputText(input: Readable): AsyncGenerator<string> {
  let pending = Buffer.alloc(0);
  for await (const chunk of input as AsyncIterable<Buffer>) {
    const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    const end =
      bytes.length > 1_048_576
        ? bytes.length
        : Math.max(bytes.lastIndexOf(0x0a), bytes.lastIndexOf(0x0d)) + 1;
    pending = Buffer.from(bytes.subarray(end));
    if (end) yield decodeOutput(bytes.subarray(0, end));
  }
  if (pending.length) yield decodeOutput(pending);
}

export const MAX_LINE_CHARS = 2000;
/** The lines a read gives when the call does not say how many. */
export const DEFAULT_LINES = 2000;
/**
 * What the lines of one read may come to. A tool's answer over 80,000 characters does not go to the model, which gets
 * its start and the path of a copy: a read stops short of that, with room for the notes after its lines.
 */
export const MAX_WINDOW_CHARS = 75_000;

interface TruncatedLine {
  lineNumber: number;
  start: number;
  end: number;
  total: number;
}

function windowBoundaryError(
  offset: number,
  limit: number,
  total: number,
  blank: boolean,
): string | undefined {
  if (blank) return 'System reminder: File exists but has empty contents';
  if (limit === 0)
    return 'System reminder: no lines were read because `limit` was 0. The file was not inspected and may have contents; retry with `limit` >= 1 to read it.';
  if (offset >= total)
    return `System reminder: no lines were read because offset ${offset} is at or past the end of the file (${total} lines). Valid zero-based offsets are 0..${total - 1}; retry from a valid offset.`;
  return undefined;
}

/** The lines of one read, taken in order, and what it says after them. */
class LineWindow {
  private readonly lines: string[] = [];
  private readonly truncated: TruncatedLine[] = [];
  private readonly limit: number;
  private readonly charLimit: number;
  private maxLineChars = 0;
  private size = 0;
  /** The lines have come to as much as an answer holds: the rest of the window is left out. */
  private full = false;
  constructor(
    private readonly offset: number,
    /** Undefined when the call did not say: an answer that ends before the file does then says so. */
    private readonly asked: number | undefined,
    private readonly charOffset: number,
    charLimit: number,
    /** A text as the model may read it, for a line of which it gets a part. */
    private readonly shown: (text: string) => string = (text) => text,
  ) {
    this.limit = asked ?? DEFAULT_LINES;
    this.charLimit = Math.min(charLimit, MAX_WINDOW_CHARS);
  }
  /** The next line of the file, by its zero-based index. */
  add(index: number, line: string): void {
    if (this.full || index < this.offset || index - this.offset >= this.limit)
      return;
    const cut: TruncatedLine[] = [];
    const { text, length } = this.format(index + 1, line, cut);
    if (this.lines.length && this.size + text.length > MAX_WINDOW_CHARS) {
      this.full = true;
      return;
    }
    this.size += text.length + 1;
    this.lines.push(text);
    this.truncated.push(...cut);
    this.maxLineChars = Math.max(this.maxLineChars, length);
  }
  /** A tab parts the number from the line, as `cat -n` does: a blank would read as the line's own indentation. */
  private format(
    lineNumber: number,
    line: string,
    truncated: TruncatedLine[],
  ): { text: string; length: number } {
    const { charOffset, charLimit } = this;
    if (charOffset === 0 && line.length <= charLimit)
      return { text: `${lineNumber}\t${line}`, length: line.length };
    const chars = Array.from(line);
    const total = chars.length;
    if (charOffset === 0 && total <= charLimit)
      return { text: `${lineNumber}\t${line}`, length: total };
    const start = Math.min(charOffset, total);
    const end = Math.min(total, start + charLimit);
    const at = chars.slice(0, start).join('').length;
    const slice = shownPart(
      line,
      at,
      at + chars.slice(start, end).join('').length,
      this.shown,
    );
    const prefix = start > 0 && start < total ? '…' : '';
    const suffix = end < total ? '…' : '';
    if (start > 0 || end < total)
      truncated.push({ lineNumber, start, end, total });
    return {
      text: `${lineNumber}\t${prefix}${slice}${suffix}`,
      length: total,
    };
  }
  /** Leaves out the last lines of an answer that is too long as the model reads it: a name can be longer than its value. */
  private fit(): void {
    const fits = (count: number): boolean =>
      this.shown(this.lines.slice(0, count).join('\n')).length <=
      MAX_WINDOW_CHARS;
    if (fits(this.lines.length)) return;
    let [fitting, over] = [1, this.lines.length];
    while (over - fitting > 1) {
      const count = Math.floor((fitting + over) / 2);
      if (fits(count)) fitting = count;
      else over = count;
    }
    this.full ||= fitting < this.lines.length;
    this.lines.length = fitting;
  }
  /** The answer, once the file's lines are counted. */
  finish(total: number, blank: boolean): string {
    const boundary = windowBoundaryError(this.offset, this.limit, total, blank);
    if (boundary) return boundary;
    this.fit();
    const { charOffset, charLimit } = this;
    const truncated = this.truncated.filter(
      ({ lineNumber }) => lineNumber <= this.offset + this.lines.length,
    );
    if (charOffset > 0 && this.maxLineChars <= charOffset)
      return `System reminder: no characters were read because char_offset ${charOffset} is at or past the end of the selected lines (longest line is ${this.maxLineChars} characters). Valid zero-based char_offset values are 0..${Math.max(0, this.maxLineChars - 1)}; retry from a smaller char_offset.`;
    const answer = [...this.lines];
    if (truncated.length) {
      const details = truncated.slice(0, 5).map((entry) => {
        const more =
          entry.end < entry.total
            ? `; pass char_offset=${entry.end} (with char_limit=${charLimit}) to continue`
            : '';
        return `line ${entry.lineNumber} chars ${entry.start}..${entry.end} of ${entry.total}${more}`;
      });
      const rest =
        truncated.length > 5
          ? ` (+${truncated.length - 5} more sliced/truncated lines)`
          : '';
      answer.push(
        `System reminder: long line window (${details.join('; ')}${rest}).`,
      );
    }
    // A window the call asked for ends where it said. Any other end is a limit of the tool's.
    const end = this.offset + this.lines.length;
    if (end < total && (this.full || this.asked === undefined))
      answer.push(
        `System reminder: lines ${this.offset + 1}-${end} of ${total}${this.full ? ', as many as one answer holds' : ''}. Pass offset=${end} to read on.`,
      );
    return answer.join('\n');
  }
}

export function readTextContentWindow(
  content: string,
  offset: number,
  limit?: number,
  charOffset = 0,
  charLimit = MAX_LINE_CHARS,
  shown?: (text: string) => string,
): string {
  const lines = content.split(/\r\n|\n|\r/);
  if (!content || /[\r\n]$/.test(content)) lines.pop();
  const window = new LineWindow(offset, limit, charOffset, charLimit, shown);
  lines.forEach((line, index) => window.add(index, line));
  return window.finish(lines.length, !lines.some((line) => line.trim()));
}

/** The same from a text that comes in pieces, for a file too large to be held for an edit. */
export async function readTextPieces(
  pieces: AsyncIterable<string>,
  offset: number,
  limit?: number,
  charOffset = 0,
  charLimit = MAX_LINE_CHARS,
  shown?: (text: string) => string,
): Promise<string> {
  const window = new LineWindow(offset, limit, charOffset, charLimit, shown);
  let total = 0;
  let blank = true;
  // The line the pieces so far end in, and whether a \r ends it that a \n may still follow
  let rest: string[] = [];
  let returned = false;
  const take = (): void => {
    const line = rest.join('');
    rest = [];
    if (blank && line.trim()) blank = false;
    window.add(total++, line);
  };
  for await (const piece of pieces) {
    if (!piece) continue;
    let text: string = returned ? '\r' + piece : piece;
    returned = text.endsWith('\r');
    if (returned) text = text.slice(0, -1);
    const lines = text.split(/\r\n|\n|\r/);
    for (const [index, line] of lines.entries()) {
      if (line) rest.push(line);
      if (index < lines.length - 1) take();
    }
  }
  if (returned || rest.length) take();
  return window.finish(total, blank);
}

export async function readTextWindow(
  path: string,
  offset: number,
  limit: number | undefined,
  signal: AbortSignal,
  output = false,
  charOffset = 0,
  charLimit = MAX_LINE_CHARS,
  shown?: (text: string) => string,
): Promise<string> {
  signal.throwIfAborted();
  const input = output
    ? createReadStream(path, { signal })
    : createReadStream(path, { encoding: 'utf8', signal });
  const reader = createInterface({
    input: output ? Readable.from(outputText(input)) : input,
    crlfDelay: Infinity,
  });
  const window = new LineWindow(offset, limit, charOffset, charLimit, shown);
  let total = 0;
  let blank = true;
  try {
    for await (const line of reader) {
      signal.throwIfAborted();
      if (line.trim()) blank = false;
      window.add(total, line);
      total++;
    }
  } finally {
    reader.close();
    input.destroy();
  }
  signal.throwIfAborted();
  return window.finish(total, blank);
}
