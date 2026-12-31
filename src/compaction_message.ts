// The message that stands in a request for what a compaction replaced: the user's messages word
// for word, the summary of the rest, where the whole of it can be read, and how to go on.
import { SKILL_ARGUMENTS } from './conversation_files.js';
import { tokenLen } from './middleware/tool_result_prune.js';
import type { MediaAttachment, Message } from './types.js';

/** The least a message is quoted in: fewer tokens would say nothing of it. */
const LEAST_QUOTE = 100;
const QUESTION_PANEL_HEADER =
  'The user answered in the question panel (an empty answer means the user left it unanswered):\n';
const SECRET_QUESTIONS_HEADER = '\n\nSECRET_QUESTIONS — ';
const REFUSAL_REASON =
  /The user rejected this tool call\.[\s\S]*? The user said: ([\s\S]+)$/;

type QuoteKind =
  | 'user message'
  | 'goal text'
  | '/skill arguments'
  | 'question-panel answer'
  | 'refusal reason';
interface QuoteItem {
  kind: QuoteKind;
  text: string;
}

/** What a session keeps of its last summary for that message, beside where the summary ends. */
export interface SummaryText {
  text: string;
  historyPath?: string;
  /**
   * Whether it was written in the middle of a turn, which goes on after it. Absent in a summary
   * of 1.26.7 or earlier, whose message stays as it was sent.
   */
  resumes?: boolean;
  /** What the user's messages that it replaced may take, given before it. */
  quoteTokens?: number;
  /** Whether the pictures and PDFs of the turn under way come with it. */
  media?: boolean;
}

/** Whether a message is the user's own, or the prompt that their goal or loop sends for them. */
export const isPrompt = (message: Message): boolean =>
  message.role === 'user' &&
  (!message.internal ||
    message.internal === 'goal' ||
    message.internal === 'loop');
/** Whether an answer ended its turn: it calls nothing. */
const endsTurn = (message: Message): boolean =>
  message.role === 'assistant' && !message.tool_calls?.length;

/** The start and the end of a text, so that it costs `tokens` at most, with what is missing. */
function withoutMiddle(
  text: string,
  tokens: number,
  historyPath?: string,
): string {
  // A token holds eight units of a text at most: what is further from both ends is not kept
  const reach = tokens * 8;
  const characters = Array.from(
    text.length > reach * 2 ? text.slice(0, reach) + text.slice(-reach) : text,
  );
  const where = historyPath ? `; full history: ${historyPath}` : '';
  let keep = Math.min(characters.length - 1, tokens * 4);
  for (;;) {
    const ahead = Math.ceil(keep * 0.6);
    const start = characters.slice(0, ahead).join('');
    const end = characters.slice(characters.length - (keep - ahead)).join('');
    const cut = `${start}\n[… ${text.length - start.length - end.length} characters left out${where} …]\n${end}`;
    const cost = tokenLen(cut);
    if (keep < 1 || cost <= tokens) return cut;
    keep = Math.floor(Math.min(keep * 0.98, (keep * tokens) / cost));
  }
}

/**
 * Where the turn under way began: with the first prompt after the answer that ended the turn
 * before it. An answer that a hook sent back to work ends none. The end when no turn goes on.
 */
function turnStart(messages: readonly Message[]): number {
  let start = messages.length;
  let done: Message | undefined;
  let prompted = false;
  for (const [at, message] of messages.entries()) {
    if (message.role !== 'user') {
      done = message;
      prompted = false;
    } else if (isPrompt(message) && !prompted) {
      if (!done || endsTurn(done)) start = at;
      prompted = true;
    }
  }
  return done && endsTurn(done) && !prompted ? messages.length : start;
}

/** What the user wrote of a message. A file that it names with `@`, whose text went with it then, is named alone. */
function written(message: Message, media: readonly MediaAttachment[]): string {
  const { content, inlined, attachments = [] } = message;
  const names = [
    ...(inlined?.paths ?? []),
    ...attachments
      .filter((item) => !media.includes(item))
      .map((item) => item.filename),
  ];
  const sent = attachments.filter((item) => media.includes(item));
  return [
    inlined
      ? content.slice(0, inlined.start) + content.slice(inlined.end)
      : content,
    ...(sent.length
      ? [`[attached: ${sent.map((item) => item.filename).join(', ')}]`]
      : []),
    ...(names.length
      ? [`[attached, not shown again: ${names.join(', ')}]`]
      : []),
  ].join('\n');
}
function quoteItem(
  message: Message,
  at: number,
  turn: number,
  media: readonly MediaAttachment[],
): QuoteItem | undefined {
  if (
    isPrompt(message) &&
    !message.shell &&
    (!message.internal || message.internal === 'goal' || at >= turn)
  ) {
    const text = written(message, media);
    return text.trim()
      ? {
          kind: message.internal === 'goal' ? 'goal text' : 'user message',
          text,
        }
      : undefined;
  }
  if (message.role === 'user' && message.internal === 'skill') {
    const args = SKILL_ARGUMENTS.exec(message.content)?.[1];
    return args?.trim()
      ? { kind: '/skill arguments', text: `User arguments: ${args}` }
      : undefined;
  }
  if (message.role === 'tool' && message.name === 'question') {
    const start = message.content.indexOf(QUESTION_PANEL_HEADER);
    if (start < 0) return undefined;
    const stop = message.content.indexOf(SECRET_QUESTIONS_HEADER, start);
    const text = message.content
      .slice(start, stop < 0 ? undefined : stop)
      .trim();
    return text ? { kind: 'question-panel answer', text } : undefined;
  }
  if (message.role === 'tool' && message.status === 'error') {
    const reason = REFUSAL_REASON.exec(message.content)?.[1];
    return reason?.trim()
      ? {
          kind: 'refusal reason',
          text: `The user rejected ${message.name ?? 'tool call'}. The user said: ${reason}`,
        }
      : undefined;
  }
  return undefined;
}
function describeKinds(items: readonly QuoteItem[]): string {
  const counts = new Map<QuoteKind, number>();
  for (const item of items)
    counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return [...counts.entries()].map(([kind, n]) => `${n} ${kind}`).join(', ');
}
const row = (text: string): string =>
  `<user_message>\n${text}\n</user_message>`;

/**
 * The user's words among those a summary replaced, word for word, including `/skill` arguments,
 * question-panel answers, refusal reasons and goal text, so that no summary, and no summary of a
 * summary, changes what was asked for. When they come to more than `tokens`, the last one,
 * which the work under way answers, and the first, which often says what all of it is for, go
 * before the others, and of these the latest; none takes more than half of what is left while
 * others wait for it, and one that is given in part gives its start and its end. Whatever does
 * not fit is listed explicitly with `historyPath`, also when nothing fits.
 */
export function quotedMessages(
  replaced: readonly Message[],
  tokens: number,
  media: readonly MediaAttachment[] = [],
  historyPath?: string,
): string {
  const budget = Math.max(0, tokens);
  const turn = turnStart(replaced);
  const items = replaced.flatMap((message, at) => {
    const item = quoteItem(message, at, turn, media);
    return item ? [item] : [];
  });
  if (!items.length) return '';
  const last = items.length - 1;
  const order = [...new Set([last, 0, ...[...items.keys()].reverse()])];
  // No more than is asked for has to be counted of a text that is longer
  const cost = items.map((item) =>
    item.text.length > budget * 8 ? budget + 1 : tokenLen(row(item.text)),
  );
  const share = items.map(() => 0);
  let left = budget;
  for (const half of [2, 1])
    for (const at of order) {
      const more = Math.min(cost[at]! - share[at]!, Math.floor(left / half));
      share[at]! += more;
      left -= more;
    }
  const rows: string[] = [];
  let missing: QuoteItem[] = [];
  const sayMissing = () => {
    if (missing.length)
      rows.push(
        `[${missing.length} user ${missing.length === 1 ? 'item' : 'items'} left out (${describeKinds(missing)}) because there is no room in the request${historyPath ? `; full history: ${historyPath}` : ''}]`,
      );
    missing = [];
  };
  for (const [at, item] of items.entries()) {
    const whole = share[at]! >= cost[at]!;
    if (!whole && share[at]! < LEAST_QUOTE) {
      missing.push(item);
      continue;
    }
    sayMissing();
    rows.push(
      row(
        whole
          ? item.text
          : withoutMiddle(
              item.text,
              share[at]! - tokenLen(row('')),
              historyPath,
            ),
      ),
    );
  }
  sayMissing();
  return rows.join('\n');
}

/** The pictures and PDFs of the turn under way, which the work may still be about: those of the last prompt that has some. */
export const mediaUnderWay = (
  replaced: readonly Message[],
): MediaAttachment[] =>
  replaced
    .slice(turnStart(replaced))
    .findLast((message) => isPrompt(message) && message.attachments?.length)
    ?.attachments ?? [];

/**
 * The message itself, for the summary that ends at `cutoffId`. What came since then follows it
 * in the request, so it says nothing that a later step would make untrue: an endpoint finds the
 * same text in its cache every time.
 */
export function summaryMessage(
  cutoffId: string,
  summary: SummaryText,
  replaced: readonly Message[],
): Message {
  const message: Message = {
    id: 'summary-' + cutoffId,
    role: 'user',
    internal: 'summary',
    content: `Earlier conversation summary:\n${summary.text}`,
  };
  if (summary.resumes === undefined) {
    if (summary.historyPath)
      message.content += '\nFull earlier history: ' + summary.historyPath;
    return message;
  }
  const media = summary.media ? mediaUnderWay(replaced) : [];
  const quotes = quotedMessages(
    replaced,
    summary.quoteTokens ?? 0,
    media,
    summary.historyPath,
  );
  message.content = [
    ...(quotes
      ? [
          quotes.includes('<user_message>')
            ? `The user's messages so far, word for word:\n${quotes}`
            : quotes,
        ]
      : []),
    message.content,
    ...(summary.historyPath
      ? [
          `Full earlier history: ${summary.historyPath}\nRead it when you need an exact detail from before, such as code, an error message or an output.`,
        ]
      : []),
    'The messages after this one, if any, are the latest of the conversation, word for word.' +
      (summary.resumes
        ? ' Go on with the work from where it stopped, as if nothing had been cut: do not start it over, do not repeat what is done, do not speak of the summary, and do not ask whether to go on.'
        : ''),
  ].join('\n\n');
  if (media.length) message.attachments = media;
  return message;
}
