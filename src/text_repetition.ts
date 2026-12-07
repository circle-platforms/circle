import type { Message } from './types.js';

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(
      /([\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef])/gu,
      ' $1 ',
    )
    .trim()
    .split(' ')
    .filter(Boolean);
}
function periodScore(
  tokens: string[],
  period: number,
  repeats: number,
  samples = 0,
): number {
  const need = period * repeats;
  if (period <= 0 || tokens.length < need) return 0;
  const tail = tokens.slice(-need);
  const span = need - period;
  const step = samples ? Math.max(1, Math.floor(span / samples)) : 1;
  let matches = 0;
  let total = 0;
  for (let index = 0; index < span; index += step) {
    total++;
    if (tail[index] === tail[index + period]) matches++;
  }
  return total ? matches / total : 0;
}
export function cycleNovelty(
  tokens: string[],
  period: number,
  repeats: number,
): number {
  const need = period * repeats;
  if (period <= 0 || tokens.length < need) return 1;
  const tail = tokens.slice(-need);
  const prior = new Set(tail.slice(0, -period));
  return (
    tail.slice(-period).filter((token) => !prior.has(token)).length / period
  );
}
export interface RepetitionOptions {
  minBlock?: number;
  repeats?: number;
  tolerance?: number;
  maxNovelty?: number;
  windowTokens?: number;
  checkEvery?: number;
}
export function periodicTailPeriod(
  tokens: string[],
  options: RepetitionOptions = {},
): number | undefined {
  const min = options.minBlock ?? 8;
  const repeats = options.repeats ?? 4;
  const tolerance = options.tolerance ?? 0.9;
  if (min <= 0 || repeats < 2 || tokens.length < min * repeats)
    return undefined;
  for (
    let period = min;
    period <= Math.floor(tokens.length / repeats);
    period++
  )
    if (
      periodScore(tokens, period, repeats, 64) >= tolerance &&
      periodScore(tokens, period, repeats) >= tolerance &&
      new Set(tokens.slice(-period)).size >= 3 &&
      cycleNovelty(tokens, period, repeats) <= (options.maxNovelty ?? 0)
    )
      return period;
  return undefined;
}
export class RepetitionMonitor {
  private tokens: string[] = [];
  private residual = '';
  private sinceCheck = 0;
  constructor(readonly options: RepetitionOptions = {}) {}
  feed(text: string): number | undefined {
    let buffer = this.residual + text;
    if (buffer && !/\s$/u.test(buffer)) {
      const cut = Math.max(
        buffer.lastIndexOf(' '),
        buffer.lastIndexOf('\n'),
        buffer.lastIndexOf('\t'),
      );
      if (cut < 0 && Array.from(buffer).length <= 256) {
        this.residual = buffer;
        return undefined;
      }
      this.residual = cut >= 0 ? buffer.slice(cut + 1) : '';
      if (cut >= 0) buffer = buffer.slice(0, cut + 1);
    } else this.residual = '';
    const fresh = tokenize(buffer);
    if (!fresh.length) return undefined;
    this.tokens.push(...fresh);
    this.tokens = this.tokens.slice(-(this.options.windowTokens ?? 4000));
    this.sinceCheck += fresh.length;
    if (this.sinceCheck < Math.max(1, this.options.checkEvery ?? 200))
      return undefined;
    this.sinceCheck = 0;
    return periodicTailPeriod(this.tokens, this.options);
  }
}

const TOKEN = /[、-〿㐀-䶿一-鿿豈-﫿＀-￯]|[^\s、-〿㐀-䶿一-鿿豈-﫿＀-￯]+/gu;

const CLOSING = /^[\p{P}\p{S}]+$/u;

/** The tokens of `tokenize`, each with where it ends in the text as written. */
export function tokenEnds(text: string): { token: string; end: number }[] {
  return Array.from(text.matchAll(TOKEN), (match) => ({
    token: match[0].toLowerCase(),
    end: match.index + match[0].length,
  }));
}

function blocksAgree(
  tokens: string[],
  start: number,
  period: number,
  tolerance: number,
): boolean {
  let matches = 0;
  for (let index = start; index < start + period; index++)
    if (tokens[index] === tokens[index + period]) matches++;
  return matches / period >= tolerance;
}

/**
 * The text without the repeats at its end: what came before them and the repeated block
 * once. Text that does not end in a loop, by the measure the monitor stops a response on,
 * comes back as it is. The answer depends on the text alone, so a stored response is cut
 * the same way on every request.
 */
export function withoutRepeatedTail(
  text: string,
  options: RepetitionOptions = {},
): string {
  const spans = tokenEnds(text);
  const window = options.windowTokens ?? 4000;
  const tolerance = options.tolerance ?? 0.9;
  // The monitor never read a word still being written, and a cut-off word is new to the
  // loop: the second try leaves it out.
  for (const drop of [0, 1]) {
    const tokens = spans
      .slice(0, spans.length - drop)
      .map((span) => span.token);
    const period = periodicTailPeriod(tokens.slice(-window), options);
    if (!period) continue;
    let start = tokens.length - period * (options.repeats ?? 4);
    while (
      start - period >= 0 &&
      blocksAgree(tokens, start - period, period, tolerance)
    )
      start -= period;
    // A block is taken at the tolerance, so the earliest one may begin with the last words
    // before the loop: the round starts at the first token the next round repeats.
    while (
      start + period < tokens.length &&
      tokens[start] !== tokens[start + period]
    )
      start++;
    while (start > 0 && tokens[start - 1] === tokens[start - 1 + period])
      start--;
    // Where the text before the loop ends as the loop does (a full stop, most often), the
    // round found starts that much early: the punctuation that closes it is kept with it.
    let last = start + period - 1;
    for (let more = 0; more < 3 && CLOSING.test(tokens[last + 1] ?? ''); more++)
      last++;
    return text.slice(0, spans[last]!.end);
  }
  return text;
}

const isBlock = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A response the monitor stopped, as a later request reads it: the repeats are left out of
 * its text and its thinking, and what it said before them stays. Its tool calls stay, to
 * answer the results stored for them, and so do signed thinking blocks, which an endpoint
 * takes back only whole. Stored history keeps the response as it was written.
 */
export function leaveOutRepetition(message: Message): Message {
  if (
    message.role !== 'assistant' ||
    message.completion?.client_stop !== 'repetition'
  )
    return message;
  const content = withoutRepeatedTail(message.content);
  const thinking =
    message.thinking === undefined
      ? undefined
      : withoutRepeatedTail(message.thinking);
  let provider = message.provider_content;
  const last = provider?.at(-1);
  if (
    provider &&
    isBlock(last) &&
    last.type === 'text' &&
    typeof last.text === 'string'
  ) {
    const removed = message.content.slice(content.length);
    const text =
      removed && last.text.endsWith(removed)
        ? last.text.slice(0, last.text.length - removed.length)
        : withoutRepeatedTail(last.text);
    if (text !== last.text)
      provider = text.trim()
        ? [...provider.slice(0, -1), { ...last, text }]
        : provider.slice(0, -1);
  }
  if (
    content === message.content &&
    thinking === message.thinking &&
    provider === message.provider_content
  )
    return message;
  return {
    ...message,
    content,
    ...(thinking === undefined ? {} : { thinking }),
    ...(provider ? { provider_content: provider } : {}),
  };
}
